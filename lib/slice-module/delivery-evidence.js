/**
 * Read-only evidence collection for the delivery steps that do not produce an ordinary checked
 * snapshot: a check the user skipped (only the real current difference is collected, nothing runs)
 * and a check of a Slice without a baseline (the explicit baseline skip; the work tree is read inside
 * the restricted range and the source files that are available are fingerprinted).
 *
 * Nothing in this module runs a build or a test command, moves the user's `HEAD`, stages anything in
 * the user's repository, follows a link outside the work tree or claims a pass: every collected record
 * carries the mark that names what was not done, so the report and the review can say it.
 */

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePatchStats } from '../review-package.js'
import { inScope, isSafeRelative, toSlash, writeTextAtomic } from './fs-utils.js'
import { runGit } from './git.js'
import { p4Opened, p4Settings } from './p4.js'
import { orderPatch } from './patch-order.js'
import { diffCommits, snapshotCommit, snapshotOptions, workspaceStatus } from './snapshot-git.js'

const PREFIX = 'slice_module：'
/** How many untracked files one no-baseline patch may carry, and how big each may be. */
const UNTRACKED_FILES_LIMIT = 50
const UNTRACKED_BYTES_LIMIT = 512 * 1024

function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** SHA-256 of one latin1 patch buffer. */
function patchSha256Of(text) {
  return createHash('sha256').update(Buffer.from(String(text ?? ''), 'latin1')).digest('hex')
}

/**
 * Read one source file of the range without ever following a link.
 *
 * A link may point outside the work tree, and a record then describes bytes nobody approved. The
 * caller only gets the content of an ordinary file that really is this work-tree relative path: a
 * link, a directory and a missing name each report their own kind instead of a body.
 * @param root - work tree root
 * @param relative - work-tree relative path
 * @returns `{ kind: 'file', buffer }` / `{ kind: 'missing' | 'symlink' | 'other' }`
 */
async function readWorkTreeFile(root, relative) {
  if (!isSafeRelative(String(relative))) return { kind: 'other' }
  const absolute = join(String(root), String(relative))
  let info
  try {
    info = await lstat(absolute)
  } catch (error) {
    return { kind: error?.code === 'ENOENT' ? 'missing' : 'other' }
  }
  if (info.isSymbolicLink()) return { kind: 'symlink' }
  if (!info.isFile()) return { kind: 'other' }
  try {
    return { kind: 'file', buffer: await readFile(absolute) }
  } catch {
    return { kind: 'other' }
  }
}

/**
 * Work-tree relative paths the workspace reports as changed. A git workspace reads its real work tree
 * (read-only, `--no-optional-locks`); a P4 workspace reads the files opened in any changelist.
 * @param workspace - workspace record of the module
 * @param context - action context (`p4` is the test seam that replaces the p4 command line)
 * @returns {Promise<string[]>} work-tree relative paths
 */
export async function changedPathsOf(workspace, context = {}) {
  if (workspace?.vcs === 'p4') {
    const opened = await p4Opened(p4Settings(workspace, context?.p4), workspace)
    return opened
      .map((record) => record?.rel)
      .filter((rel) => typeof rel === 'string' && rel !== '')
  }
  return workspaceStatus(workspace.root)
}

/**
 * Write the patch of one collected check under its run-private name. The text is a latin1-byte string
 * (the same shape the normal check writes): every byte of the user's files survives, including the
 * bytes of a text file that was added but is not tracked yet.
 * @param options - `{ sliceDir, n, runId, patchText, notes }`
 * @returns `{ patchPath, patchSha256, patchStats, files, ordered }`; the fields are null / empty when
 *   the difference was empty
 */
async function writeCollectedPatch({ sliceDir, n, runId, patchText, notes }) {
  if (typeof patchText !== 'string' || patchText === '') {
    return { patchPath: null, patchSha256: null, patchStats: null, files: [], ordered: '' }
  }
  let ordered
  try {
    ordered = orderPatch(patchText).text
  } catch (error) {
    ordered = patchText
    notes.push(`这次 patch 没有按模块顺序重排（${String(error?.message ?? error)}），原样保存`)
  }
  const patchPath = join(sliceDir, `patch-${n}.${runId}.patch`)
  await writeTextAtomic(patchPath, ordered, 'latin1')
  const decoded = Buffer.from(ordered, 'latin1').toString('utf8')
  const patchStats = parsePatchStats(decoded)
  const files = [...new Set((Array.isArray(patchStats?.files) ? patchStats.files : [])
    .map((file) => String(file?.path ?? ''))
    .filter((path) => path !== ''))]
  return { patchPath, patchSha256: patchSha256Of(ordered), patchStats, files, ordered }
}

/**
 * The untracked paths of a git work tree (read-only).
 * @param root - work tree root
 * @returns {Promise<string[]>} work-tree relative paths
 */
async function untrackedPathsOf(root) {
  const { stdout } = await runGit(
    ['--no-optional-locks', '-C', toSlash(root), 'ls-files', '--others', '--exclude-standard', '-z'],
    { cwd: root }
  )
  return String(stdout ?? '')
    .split('\0')
    .filter((path) => path !== '')
}

/**
 * Whether this git work tree has no HEAD commit yet (an unborn branch). Only that exact state allows a
 * no-baseline collection to read every work-tree file as a new file; a repository that cannot answer the
 * question, or any other read failure, is raised instead of being mistaken for an empty history.
 * @param root - work tree root
 * @returns {Promise<boolean>}
 */
async function headIsUnborn(root) {
  let outcome
  try {
    outcome = await runGit(
      ['--no-optional-locks', '-C', toSlash(root), 'rev-parse', '--verify', 'HEAD'],
      { cwd: root, allowExitCodes: [0, 1, 128] }
    )
  } catch (error) {
    throw new Error(`读不到仓库的 HEAD，无法判断改动范围：${String(error?.message ?? error)}`)
  }
  if (outcome.code === 0) return false
  const detail = String(outcome.stderr ?? '').trim()
  if (/Needed a single revision|unknown revision|bad revision/i.test(detail)) return true
  throw new Error(`读不到仓库的 HEAD，无法判断改动范围：${detail === '' ? `退出码 ${outcome.code}` : detail}`)
}

/**
 * The paths recorded in the repository index (read-only). Used only when there is no HEAD: those files
 * exist as content but no commit compares them, so they are material of the same check.
 * @param root - work tree root
 * @returns {Promise<string[]>} work-tree relative paths
 */
async function indexPathsOf(root) {
  try {
    const { stdout } = await runGit(
      ['--no-optional-locks', '-C', toSlash(root), 'ls-files', '--cached', '-z'],
      { cwd: root }
    )
    return String(stdout ?? '').split('\0').filter((path) => path !== '')
  } catch {
    return []
  }
}

/**
 * Spell one text file as a "new file" section of a unified diff. The no-baseline patch is read by a
 * person and by the review, never applied, so the only thing that must be exact is the content lines.
 * @param relativePath - work-tree relative path
 * @param content - the file's utf8 text
 * @returns the patch section
 */
function newFileSectionOf(relativePath, content) {
  const lines = String(content).split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const header = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`
  ]
  if (lines.length === 0) return `${header.join('\n')}\n`
  const marker = String(content).endsWith('\n') ? '' : '\\ No newline at end of file\n'
  return `${[...header, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n')}\n${marker}`
}

/**
 * The untracked files of the range as real diff sections, already encoded as a latin1-byte string so
 * appending them to the tracked diff never damages a non-ASCII byte. A no-baseline check has no commit
 * to take a patch from, so a brand new file would otherwise never reach the review as code; links,
 * binary and oversized files are left out with a sentence instead of being read or garbled.
 * @param options - `{ root, scope, notes }`
 * @returns {Promise<string>} the patch sections in the byte-string shape
 */
async function untrackedDiffOf({ root, scope, notes, paths = null }) {
  const untracked = (paths === null ? await untrackedPathsOf(root) : paths).filter((path) => inScope(path, scope))
  if (untracked.length === 0) return ''
  const sections = []
  let included = 0
  for (const path of untracked.sort()) {
    if (included >= UNTRACKED_FILES_LIMIT) {
      notes.push(`没有基线：未跟踪文件超过 ${UNTRACKED_FILES_LIMIT} 个，后面的没有放进 patch`)
      break
    }
    const read = await readWorkTreeFile(root, path)
    if (read.kind === 'symlink') {
      notes.push(`没有基线：${path} 是一个链接，没有读它指向的内容，也没有放进 patch`)
      continue
    }
    if (read.kind !== 'file') continue
    if (read.buffer.includes(0)) {
      notes.push(`没有基线：${path} 看起来是二进制文件，没有放进文本 patch`)
      continue
    }
    if (read.buffer.length > UNTRACKED_BYTES_LIMIT) {
      notes.push(`没有基线：${path} 超过 ${UNTRACKED_BYTES_LIMIT} 字节，没有放进 patch`)
      continue
    }
    const section = newFileSectionOf(path, read.buffer.toString('utf8'))
    sections.push(Buffer.from(section, 'utf8').toString('latin1'))
    included += 1
  }
  return sections.join('')
}

/**
 * Collect the real current difference without any baseline: a git workspace reads `HEAD` as the only
 * reference it has, a P4 workspace can only name the files that are opened (no diff can be produced
 * without a baseline). The source files that are still on disk are fingerprinted, so a later reader can
 * prove the material it sees is the material this check collected. Nothing is written here; the caller
 * writes one patch under the Slice directory, which is the only place evidence may live.
 * @param options - `{ workspace, root, scope, context, notes }`
 * @returns `{ patchText, files, fingerprints }`; `patchText` is a latin1-byte string
 */
async function collectUnbasedDifference({ workspace, root, scope, context, notes }) {
  const changed = await changedPathsOf(workspace, context)
  const inRange = changed.filter((path) => inScope(path, scope))
  const outOfScope = changed.filter((path) => !inScope(path, scope))
  let patchText = ''
  let untrackedExtra = null
  if (workspace.vcs === 'git') {
    try {
      const { stdout } = await runGit([
        '--no-optional-locks', '--literal-pathspecs', '-C', toSlash(root), 'diff', '--no-color',
        '--no-ext-diff', '--no-textconv', '--binary', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
        'HEAD', '--', ...scope
      ], { cwd: root, encoding: 'latin1' })
      patchText = String(stdout ?? '')
    } catch (error) {
      // Only a branch with no HEAD commit may fall back to "every work-tree file is new". Any other diff
      // failure (not a repository, a damaged object store, permissions) has to be reported, because
      // collecting the whole directory as new would describe a different change than the user has.
      if (!(await headIsUnborn(root))) {
        throw new Error(`收集工作区差异失败（git diff HEAD）：${String(error?.message ?? error)}。没有改成把整个目录当新增；请修好仓库后重新 check`)
      }
      patchText = ''
      notes.push(`没有基线，而且仓库还没有 HEAD（${String(error?.message ?? error)}）：这次把工作区文件按新增记录。`)
      const indexPaths = await indexPathsOf(root)
      untrackedExtra = [...new Set([...await untrackedPathsOf(root), ...indexPaths])]
    }
    const untrackedPatch = await untrackedDiffOf({ root, scope, notes, paths: untrackedExtra })
    if (untrackedPatch !== '') {
      patchText = `${patchText}${untrackedPatch}`
      notes.push('这次没有基线：新增的未跟踪文本文件以 new file 段落补进了 patch。')
    }
    notes.push('这次没有基线：patch 是当前工作区的差异，不能证明这些改动是 Tasker 做的，也不能反向应用。')
  } else {
    notes.push('这次没有基线，P4 工作区也没有可读的差异参照：只登记打开的变更文件，没有 patch。')
  }
  const fingerprints = {}
  const files = []
  // Every path the material saw is fingerprinted: a partial list would silently stop checking the rest,
  // and a later review would report the missing names as "the tree moved".
  for (const path of inRange) {
    const read = await readWorkTreeFile(root, path)
    if (read.kind === 'symlink') {
      notes.push(`没有基线：${path} 是一个链接，没有读它指向的内容，也没有登记指纹`)
      continue
    }
    if (read.kind === 'other') continue
    files.push(path)
    // A deleted path has no bytes now: it is registered as null so a later comparison knows the name
    // was part of this material, while null is never presented as a content fingerprint.
    fingerprints[path] = read.kind === 'missing'
      ? null
      : createHash('sha256').update(read.buffer).digest('hex')
  }
  if (outOfScope.length > 0) {
    notes.push(`工作区里还有范围外的改动：${outOfScope.join('、')}；没有基线分不清归属，这次没有算进检查材料。`)
  }
  return { patchText, files, fingerprints }
}

/**
 * Collect the read-only material of one check that did not run the normal machine check.
 *
 * Two shapes are produced and they mean different things:
 * - `skipped`: the user skipped the check stage; a real difference (private snapshot + patch when the
 *   Slice already has a baseline) is collected and the record says `passed: null` — nothing was verified.
 * - `unbased`: the user explicitly skipped the baseline stage; the material is read inside the
 *   restricted range and the source files are fingerprinted, the record says `unbased: true`, names no
 *   snapshot commit and `passed: null` as well.
 *
 * @param options - `{ moduleDir, slice, sliceId, gitDir, root, workspace, productRule, context, n,
 *   runId, previousCheck }`
 * @returns `{ kind, snapshot, patchPath, patchSha256, patchStats, files, fingerprints, ignored, hints,
 *   failures, emptyNote }`
 */
export async function collectReadOnlyCheckMaterial({
  moduleDir, slice, sliceId, gitDir, root, workspace, productRule, context = {}, n, runId, previousCheck = null
} = {}) {
  const scope = Array.isArray(slice?.scope) ? slice.scope : []
  if (scope.length === 0) fail(`${String(sliceId)} 没有范围，没法只读收集检查材料；先用 slice-start 带上 paths 或确认设计`)
  const sliceDir = join(moduleDir, sliceId)
  const notes = []
  const failures = []
  const base = typeof slice?.snapshots?.base === 'string' && slice.snapshots.base !== '' ? slice.snapshots.base : null
  if (base !== null) {
    const options = snapshotOptions(workspace, scope, { excludes: productRule?.excludes ?? [] })
    const parent = typeof previousCheck?.commit === 'string' && previousCheck.commit !== ''
      ? previousCheck.commit
      : base
    const snapshot = await snapshotCommit({
      gitDir,
      workTree: root,
      sliceId,
      paths: options.paths,
      ignoreRules: options.ignoreRules,
      excludes: options.excludes,
      base,
      parent,
      message: `${sliceId} 第 ${n} 次检查（用户跳过检查，只收集真实差异）`,
      vcs: workspace?.vcs,
      onLockWarning: (warning) => notes.push(String(warning))
    })
    const patchText = await diffCommits(gitDir, base, snapshot.commit)
    const written = await writeCollectedPatch({ sliceDir, n, runId, patchText, notes })
    if (written.patchPath === null) {
      failures.push('这次没有可收集的改动：范围里和工作区里都没有新内容')
    }
    return {
      kind: 'skipped',
      snapshot: snapshot.commit,
      ignored: snapshot.ignored,
      emptyNote: snapshot.emptyNote,
      patchPath: written.patchPath,
      patchSha256: written.patchSha256,
      patchStats: written.patchStats,
      files: written.files,
      fingerprints: null,
      hints: notes,
      failures
    }
  }
  const collected = await collectUnbasedDifference({ workspace, root, scope, context, notes })
  const written = await writeCollectedPatch({ sliceDir, n, runId, patchText: collected.patchText, notes })
  return {
    kind: 'unbased',
    snapshot: null,
    ignored: [],
    emptyNote: null,
    patchPath: written.patchPath,
    patchSha256: written.patchSha256,
    patchStats: written.patchStats,
    files: written.files.length > 0 ? written.files : collected.files,
    fingerprints: isPlainObject(collected.fingerprints) ? collected.fingerprints : null,
    hints: notes,
    failures
  }
}

/**
 * Compare the source material a no-baseline check recorded with the work tree now.
 *
 * The only tree comparison a record without a snapshot can honestly offer: it answers "are the files
 * the review saw still the same files", never "is the whole work tree unchanged". It deliberately does
 * not follow links and it does not fail forever on a name that had no bytes when the material was
 * taken: a recorded `null` only means the path was deleted then, so a still missing path is unchanged.
 * @param options - `{ root, fingerprints, workspace, scope, context }`; when `workspace` and `scope`
 *   are given, new changed paths inside the range are detected as well
 * @returns {Promise<{ changed: string[], missing: string[], added: string[], compared: number }>}
 */
export async function compareRecordedFingerprints({
  root, fingerprints, workspace = null, scope = null, context = {}
} = {}) {
  const entries = isPlainObject(fingerprints) ? Object.entries(fingerprints) : []
  const changed = []
  const missing = []
  for (const [relative, expected] of entries) {
    const read = await readWorkTreeFile(root, relative)
    if (expected === null) {
      // The path had no bytes when the material was taken; only a file that appeared since has changed it.
      if (read.kind === 'file') changed.push(String(relative))
      continue
    }
    if (read.kind === 'missing') {
      missing.push(String(relative))
      continue
    }
    if (read.kind !== 'file') {
      changed.push(String(relative))
      continue
    }
    const actual = createHash('sha256').update(read.buffer).digest('hex')
    if (typeof expected !== 'string' || actual !== expected) changed.push(String(relative))
  }
  const added = []
  if (workspace !== null && Array.isArray(scope)) {
    const known = new Set(entries.map(([relative]) => String(relative)))
    const current = await changedPathsOf(workspace, context)
    for (const path of current) {
      if (!inScope(path, scope) || known.has(path)) continue
      const read = await readWorkTreeFile(root, path)
      if (read.kind === 'file' || read.kind === 'missing') added.push(path)
    }
  }
  return { changed, missing, added, compared: entries.length }
}
