/**
 * The two git operations the revert step needs and no other file owns: the real reverse apply onto
 * the user's work tree (the only plugin operation that changes their files) and the list of paths
 * that differ between two snapshots.
 *
 * `git apply` has two kinds of failure. Exit code 1 means the patch does not match the work tree:
 * git checked everything first and wrote nothing, so nothing has to be undone. Any other exit code
 * may mean a write failed halfway (Windows keeps a file locked by an editor or a compiler, the disk
 * is full, a permission is missing); earlier files may already be changed. For that case the caller
 * hands in the snapshot tree of the patch paths plus the slice baseline, and `applyReverse` puts the
 * paths back. It never overwrites a file that holds content of its own: only a path that is gone, or
 * that already holds the baseline content the reverse apply would produce, is rewritten.
 */

import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { runGit } from './git.js'
import { literalPath, verifySnapshotCommit } from './snapshot-git.js'

/** Same switches as the snapshot store, so reads, patches and writes agree byte for byte. */
const SNAPSHOT_CONFIG_ARGS = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.whitespace=cr-at-eol',
  '-c', 'core.fsmonitor=false'
]

/** Prefix of the throw-away index file the restore uses; it never is the user's own index. */
const RESTORE_INDEX_PREFIX = 'index-restore-'

function toSlash(value) {
  return String(value ?? '').replaceAll('\\', '/')
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少参数 ' + label)
  }
  return value.trim()
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

/** Snapshot command prefix: the bare snapshot repository plus the user's work tree. */
function snapshotArgs(gitDir, workTree) {
  return [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(gitDir), '--work-tree=' + toSlash(workTree)]
}

/**
 * Work-tree relative paths of a restore request, de-duplicated and checked.
 *
 * The caller is a tree difference taken from git, so every value is already a resolved file name:
 * it is passed through `literalPath` and never trimmed. A name with a trailing space or a `b/` of its
 * own is exactly the kind of path this list has to restore, and trimming it would address a file that
 * does not exist while the real one stays half-applied.
 * @param paths - work-tree relative paths
 * @returns the de-duplicated paths, unchanged except for separators
 */
function restorePathsOf(paths) {
  const result = []
  const seen = new Set()
  for (const raw of Array.isArray(paths) ? paths : []) {
    const value = literalPath(raw)
    if (value === '') continue
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

/**
 * Read one file of the work tree as raw bytes.
 * @param filePath - absolute path
 * @returns {Promise<{ exists: boolean, bytes: Buffer | null, error: Error | null }>} `exists` is
 *   false only for ENOENT; every other read problem keeps `exists: true` and sets `error`
 */
export async function readWorkTreeFile(filePath) {
  try {
    return { exists: true, bytes: await readFile(filePath), error: null }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, bytes: null, error: null }
    return { exists: true, bytes: null, error }
  }
}

/**
 * Blob id of one file as the snapshot store would record it, or null when it cannot be read.
 * @returns {Promise<string | null>}
 */
async function blobIdOf({ gitDir, workTree, path }) {
  try {
    const { stdout } = await runGit(
      [...snapshotArgs(gitDir, workTree), 'hash-object', '--no-filters', '--', path],
      { cwd: workTree }
    )
    return String(stdout ?? '').trim()
  } catch {
    return null
  }
}

/** Files of `paths` in an index, as `{ path, id }`; `id` is the blob the index holds for the path. */
async function indexEntriesOf({ gitDir, workTree, indexFile, paths }) {
  const { stdout } = await runGit(
    [...snapshotArgs(gitDir, workTree), 'ls-files', '-s', '-z', '--', ...paths],
    { cwd: workTree, env: { GIT_INDEX_FILE: toSlash(indexFile) } }
  )
  return parseTreeRecords(String(stdout ?? ''))
}

/** Files of `paths` in one commit or tree, as a `Map<path, blob id>`. */
async function baselineEntriesOf({ gitDir, baseline, paths }) {
  const { stdout } = await runGit([
    ...SNAPSHOT_CONFIG_ARGS,
    '--git-dir=' + toSlash(gitDir),
    'ls-tree', '-r', '-z', baseline, '--', ...paths
  ])
  return new Map(parseTreeRecords(String(stdout ?? '')).map((entry) => [entry.path, entry.id]))
}

/**
 * Parse `ls-files -s` / `ls-tree -r` records. Both are `<mode> SP <rest> TAB <path> NUL`, but
 * `ls-files -s` puts the blob id second while `ls-tree -r` puts the type second and the id third.
 */
function parseTreeRecords(text) {
  return text
    .split('\0')
    .filter((record) => record !== '')
    .map((record) => {
      const tab = record.indexOf('\t')
      if (tab === -1) return null
      const meta = record.slice(0, tab).split(' ')
      const id = meta[1] === 'blob' || meta[1] === 'tree' ? meta[2] : meta[1]
      return { path: record.slice(tab + 1), id }
    })
    .filter((entry) => entry !== null)
}

/**
 * Put the given work-tree relative paths back to the content recorded in a snapshot tree. A
 * temporary index inside the snapshot store is used, so the user's own index is never touched; the
 * index file is removed afterwards.
 *
 * Only two kinds of file are rewritten: a path that no longer exists (the failed apply deleted it)
 * and a path whose content is exactly what the reverse apply produces (`baseline`). A file with any
 * other content was changed after the tree was taken; it is left alone and reported in `changed`.
 * @param options - `{ gitDir, workTree, tree, baseline, paths }`: bare snapshot repository, work-tree
 *   root, the tree taken right before the apply, the Slice baseline (content after a successful
 *   reverse apply) and the paths the patch changes
 * @returns {Promise<{ restored: string[], failed: string[], changed: string[] }>} paths restored to
 *   the recorded content, paths that could not be written back, and paths left alone because their
 *   content is neither the recorded nor the reverse-applied one
 */
export async function restorePaths({ gitDir, workTree, tree, baseline, paths } = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const root = requireText(workTree, 'workTree')
  const revision = requireText(tree, 'restore.tree')
  const baselineRevision = requireText(baseline, 'restore.baseline')
  const wanted = restorePathsOf(paths)
  if (wanted.length === 0) return { restored: [], failed: [], changed: [] }

  const indexFile = join(dir, RESTORE_INDEX_PREFIX + randomBytes(6).toString('hex'))
  const env = { GIT_INDEX_FILE: toSlash(indexFile) }
  const args = snapshotArgs(dir, root)
  try {
    await runGit([...args, 'read-tree', revision], { cwd: root, env })
    const recorded = new Map((await indexEntriesOf({ gitDir: dir, workTree: root, indexFile, paths: wanted }))
      .map((entry) => [entry.path, entry.id]))
    const afterReverse = await baselineEntriesOf({ gitDir: dir, baseline: baselineRevision, paths: wanted })

    const restored = []
    const failed = []
    const changed = []
    const restoreOne = async (path, id) => {
      if (id === null) {
        await rm(join(root, path), { force: true })
        return
      }
      await runGit([...args, 'checkout-index', '-f', '--', path], { cwd: root, env })
    }
    for (const path of wanted) {
      const beforeId = recorded.get(path) ?? null
      const afterId = afterReverse.get(path) ?? null
      const current = await readWorkTreeFile(join(root, path))
      if (!current.exists) {
        // The failed apply deleted the file: a path that existed before has to come back.
        if (beforeId === null) continue
        try {
          await restoreOne(path, beforeId)
          restored.push(path)
        } catch {
          failed.push(path)
        }
        continue
      }
      if (current.error !== null) {
        // An unreadable file is never overwritten: its content is unknown.
        changed.push(path)
        continue
      }
      const currentId = await blobIdOf({ gitDir: dir, workTree: root, path })
      if (currentId === null) {
        changed.push(path)
        continue
      }
      if (currentId === beforeId) continue
      if (currentId !== afterId) {
        // Somebody changed this file after the tree was taken; leave it as it is.
        changed.push(path)
        continue
      }
      try {
        await restoreOne(path, beforeId)
        restored.push(path)
      } catch {
        failed.push(path)
      }
    }

    // Final check: every restored path really is back at the recorded content.
    for (const path of [...restored]) {
      const beforeId = recorded.get(path) ?? null
      const current = await readWorkTreeFile(join(root, path))
      if (beforeId === null) {
        if (current.exists) {
          restored.splice(restored.indexOf(path), 1)
          failed.push(path)
        }
        continue
      }
      const currentId = current.exists && current.error === null
        ? await blobIdOf({ gitDir: dir, workTree: root, path })
        : null
      if (currentId !== beforeId) {
        restored.splice(restored.indexOf(path), 1)
        failed.push(path)
      }
    }
    return { restored, failed, changed }
  } finally {
    await rm(indexFile, { force: true }).catch(() => {})
    await rm(indexFile + '.lock', { force: true }).catch(() => {})
  }
}

/** One line that tells the user where the content before the revert still is. */
function recoveryHintOf(request) {
  const list = request.paths.length === 0 ? '（没有）' : request.paths.join('、')
  const sample = request.paths.length === 0 ? '<文件>' : request.paths[0]
  const command = `git --git-dir=${toSlash(request.gitDir)} show ${request.tree}:${sample} > ${sample}`
  const check = request.p4 ? '请逐个核对这些文件' : '请用 git status 核对工作区'
  return `恢复清单：${list}；退回前的内容在快照库的树 ${request.tree} 里，单个文件可以用：${command}；${check}`
}

/** Validate and normalize the optional `restore` argument of `applyReverse`. */
function normalizedRestore(restore) {
  if (restore === null || restore === undefined) return null
  return {
    gitDir: requireText(restore.gitDir, 'restore.gitDir'),
    tree: requireText(restore.tree, 'restore.tree'),
    baseline: requireText(restore.baseline, 'restore.baseline'),
    paths: restorePathsOf(restore.paths),
    p4: restore.p4 === true
  }
}

/** Put the paths back after a failed write and describe the result. */
async function recoverAfterFailure(message, request, root) {
  let outcome
  try {
    outcome = await restorePaths({
      gitDir: request.gitDir,
      workTree: root,
      tree: request.tree,
      baseline: request.baseline,
      paths: request.paths
    })
  } catch (error) {
    return new Error(`${message}；想恢复工作区也没成功：${reasonOf(error)}；${recoveryHintOf(request)}`)
  }
  const parts = []
  if (outcome.restored.length > 0) parts.push(`已恢复到退回前的内容：${outcome.restored.join('、')}`)
  if (outcome.failed.length > 0) parts.push(`没能写回去：${outcome.failed.join('、')}`)
  if (outcome.changed.length > 0) {
    parts.push(`没有动（内容不是退回前的，也不是反向应用后的，可能是刚被别人改的）：${outcome.changed.join('、')}`)
  }
  if (parts.length === 0) parts.push('没有需要恢复的文件')
  return new Error(`${message}；${parts.join('；')}；${recoveryHintOf(request)}`)
}

/**
 * Reverse-apply one patch onto the user's work tree.
 * @param workTree - work-tree root of the user repository
 * @param patchPath - patch file path
 * @param restore - optional `{ gitDir, tree, baseline, paths, p4 }`; `tree` is taken right before
 *   the apply, `baseline` holds the content a successful reverse apply produces. When git fails
 *   while it may already have written files, these paths are put back and the error says what was
 *   restored, what was left alone and where the old content can be fetched from.
 * @returns {Promise<void>}
 * @throws when git cannot reverse-apply the patch. Exit code 1 (the patch does not match) writes no
 *   file at all; any other exit code is followed by a restore of the passed paths.
 */
export async function applyReverse(workTree, patchPath, restore = null) {
  const root = requireText(workTree, 'workTree')
  const file = requireText(patchPath, 'patchPath')
  const request = normalizedRestore(restore)
  let outcome
  try {
    outcome = await runGit(
      [...SNAPSHOT_CONFIG_ARGS, 'apply', '--reverse', '--whitespace=nowarn', toSlash(file)],
      { cwd: root, allowExitCodes: [0, 1] }
    )
  } catch (error) {
    if (request === null) throw error
    throw await recoverAfterFailure(reasonOf(error), request, root)
  }
  if (outcome.code === 0) return
  // Exit code 1: git checked the whole patch before writing and changed no file.
  const detail = (String(outcome.stdout ?? '') + String(outcome.stderr ?? '')).trim()
  throw new Error(`补丁对不上（退出码 1），工作区没有动${detail === '' ? '' : '：' + detail}`)
}

/**
 * Compare each work-tree file with the content one snapshot commit records for that path.
 *
 * This is the per-file evidence the strict revert records before the reverse apply (against the check
 * snapshot) and after it (against the baseline): a file that vanished when the snapshot has no entry, or
 * a file that holds the snapshot's exact blob bytes, is the only content the strict path accepts. The
 * comparison reads the file as raw bytes through `hash-object --no-filters`, exactly as the snapshot
 * store did, so line-ending conversion can never hide a difference.
 * @param options - `{ gitDir, workTree, commit, paths }`: bare snapshot repository, work-tree root,
 *   verified snapshot commit and the work-tree relative paths to compare
 * @returns `{ ok, problems, items }`; every item is `{ rel, expected, actual, exists, error, matches }`
 *   where `expected`/`actual` are blob ids or null for "no file"
 */
export async function verifyWorkTreeContent({ gitDir, workTree, commit, paths = [] } = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const root = requireText(workTree, 'workTree')
  const revision = requireText(commit, 'verify.commit')
  const wanted = restorePathsOf(paths)
  const verified = await verifySnapshotCommit(dir, revision)
  if (verified?.ok !== true) {
    return { ok: false, problems: [`快照 ${revision} 读不出来（${String(verified?.reason ?? '原因不明')}）`], items: [] }
  }
  // One listing of all wanted paths in the verified tree, instead of one git process per file.
  const listed = await runGit([
    ...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir), 'ls-tree', '-r', '-z', '--full-tree',
    verified.tree, '--', ...wanted
  ], { allowExitCodes: [0, 1, 128] })
  if (listed.code !== 0) {
    const why = String(listed.stderr ?? '').trim() || `退出码 ${String(listed.code)}`
    return {
      ok: false,
      problems: [`快照 ${revision} 的树列表读不出来（${why}）`],
      items: wanted.map((rel) => ({
        rel, expected: null, actual: null, exists: false, error: `树列表读不出来：${why}`, matches: false
      }))
    }
  }
  const expectedByPath = new Map(parseTreeRecords(String(listed.stdout ?? '')).map((entry) => [entry.path, entry.id]))
  const items = []
  const existing = []
  for (const rel of wanted) {
    const expected = expectedByPath.get(rel) ?? null
    const current = await readWorkTreeFile(join(root, rel))
    if (current.error !== null) {
      items.push({
        rel, expected, actual: null, exists: current.exists === true,
        error: `读不出 ${rel}（${reasonOf(current.error)}）`, matches: false
      })
      continue
    }
    if (!current.exists) {
      items.push({ rel, expected, actual: null, exists: false, error: null, matches: expected === null })
      continue
    }
    const entry = { rel, expected, actual: null, exists: true, error: null, matches: false }
    items.push(entry)
    existing.push(rel)
  }
  if (existing.length > 0) {
    let hashes = null
    try {
      const hashed = await runGit(
        [...snapshotArgs(dir, root), 'hash-object', '--no-filters', '--', ...existing],
        { cwd: root }
      )
      const lines = String(hashed.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
      if (lines.length === existing.length) hashes = lines
    } catch {
      hashes = null
    }
    const byRel = new Map(items.map((entry) => [entry.rel, entry]))
    for (let index = 0; index < existing.length; index += 1) {
      const rel = existing[index]
      const entry = byRel.get(rel)
      if (entry === undefined) continue
      const actual = hashes === null ? null : hashes[index]
      entry.actual = actual
      if (actual === null) entry.error = `算不出 ${rel} 的内容指纹`
      else entry.matches = entry.expected !== null && actual === entry.expected
    }
  }
  const problems = items
    .filter((item) => item.matches !== true)
    .map((item) => `${item.rel} 的工作区内容和快照 ${revision.slice(0, 12)} 对不上`)
  return { ok: problems.length === 0, problems, items }
}

/**
 * Paths that differ between two revisions of the snapshot store.
 * @param gitDir - bare snapshot repository
 * @param from - commit id, ref, or tree id of the old side
 * @param to - commit id, ref, or tree id of the new side
 * @returns {Promise<string[]>} work-tree relative paths with forward slashes; a rename shows both
 *   the old and the new path
 */
export async function diffNames(gitDir, from, to) {
  const dir = requireText(gitDir, 'gitDir')
  const older = requireText(from, 'from')
  const newer = requireText(to, 'to')
  const { stdout } = await runGit([
    ...SNAPSHOT_CONFIG_ARGS,
    '--git-dir=' + toSlash(dir),
    'diff', '--name-only', '-z', '--no-relative', '--no-renames', older, newer
  ])
  return String(stdout ?? '').split('\0').filter((item) => item !== '')
}
