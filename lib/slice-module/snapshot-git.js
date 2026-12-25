/**
 * Private snapshot store: every snapshot is a commit in a bare repository kept in the module
 * directory. The user's work tree is only read, and its own `.git` is never touched: the bare
 * repository gets its own object store, its own per-slice index file, and an explicit work tree.
 *
 * Every write to one store runs under the directory lock of `store.js` — the same lock protocol the
 * module document uses, keyed by the directory — so two sessions can create the store, snapshot and
 * move refs at the same time without fighting over git's own config and index locks. Read-only calls
 * (`treeOf`, `diffCommits`, `diffCheck`, `readSnapshotFile`, `blobId`, `workspaceStatus`,
 * `applyCheckReverse`) do not take it. No function here takes the module lock and no module update
 * holds this lock, so the two locks are never nested; only the store's own directory lock, and never
 * the user's `.git`, is written.
 *
 * Recovery boundaries. Our directory lock says something about the sessions that take it, not about a
 * git child process a killed session may have left behind: a `git` process can keep running after the
 * Node process that started it is gone, and it can leave one of its own `*.lock` files behind. So
 *
 * - the work index is never a fixed path. Every call stages into an index file of its own
 *   (`index-<slice>-<pid>-<n>`) and removes it, with any `<index>.lock` next to it, before returning.
 *   A `*.lock` left by a killed git can therefore never block a later snapshot;
 * - a ref update that reports a lock is retried once with that one private ref lock removed. Only a
 *   `*.lock` file inside this store, below `refs/`, is touched, and only after git itself said it was
 *   locked;
 * - everything else in the store (`objects/`, `packed-refs`, `gc.log`) is left alone: a store that git
 *   refuses to use is reported with its own error instead of being repaired by guesswork, and the
 *   user's repository is never part of any of this.
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readlink, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { writeTextAtomic } from './fs-utils.js'
import { gitEnv, runGit } from './git.js'
import { coversProtected, blocksProtected } from './module-layout.js'
import { withMetaCompanions } from './p4-rules.js'
import { withDirectoryLock } from './store.js'

/** Switches that keep a snapshot byte-for-byte equal to the work tree, whatever the user config. */
const SNAPSHOT_CONFIG_ARGS = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.whitespace=cr-at-eol',
  '-c', 'core.fsmonitor=false'
]

/** Diff drivers for the file types the later review steps render with `git diff -W`. */
/** How often a ref write waits for git to let go, and how long the wait grows. Never deletes a lock. */
const REF_ATTEMPTS = 9
const REF_RETRY_MS = 60

/** The settings that keep a snapshot byte-for-byte equal to the work tree, and their required value. */
const REQUIRED_CONFIG = [
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['gc.auto', '0']
]

const ATTRIBUTE_LINES = [
  '*.cpp diff=cpp',
  '*.cc diff=cpp',
  '*.c diff=cpp',
  '*.h diff=cpp',
  '*.hpp diff=cpp',
  '*.hh diff=cpp',
  '*.inl diff=cpp',
  '*.hlsl diff=cpp',
  '*.cginc diff=cpp',
  '*.compute diff=cpp',
  '*.shader diff=cpp',
  '*.cs diff=csharp',
  '*.meta -whitespace'
]

/** A slice id becomes part of an index file name, so it must not be able to escape the directory. */
const INDEX_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * How many characters of path names one git command may carry.
 *
 * Windows caps a whole command line at 32767 characters, and a legitimate parent range such as `AIOut/`
 * expands into hundreds of exact names - a real work tree measured 707 names and 33651 characters of
 * paths - which is past that cap before git is even started. The budget stays far below it so the rest
 * of the argument list, the quoting and the executable path always fit next to the names.
 */
const NAME_BATCH_CHARS = 4096

/** Git prints paths with forward slashes; keep the same shape everywhere in this module. */
function toSlash(value) {
  return String(value ?? '').replace(/\\/g, '/')
}

function stripTrailingSlashes(value) {
  return value.replace(/\/+$/, '')
}

function reasonOf(error) {
  return String(error?.message ?? error)
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少参数 ' + label)
  }
  return value
}

function requireIndexKey(sliceId) {
  const key = requireText(sliceId, 'sliceId').trim()
  if (!INDEX_KEY.test(key)) {
    throw new Error('sliceId 只能包含字母、数字、点、下划线和短横线：' + sliceId)
  }
  return key
}

function snapshotArgs(gitDir, workTree) {
  const args = [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(gitDir)]
  if (workTree !== undefined) args.push('--work-tree=' + toSlash(workTree))
  return args
}

/** Counter that makes the work index of every call a name no other call used before. */
let indexSequence = 0

/**
 * Path of a private work index that belongs to one call only. A fixed name would be a trap: a git
 * child process killed in the middle of a snapshot leaves `index-<slice>.lock` behind, and every later
 * snapshot of the same Slice would then be refused by git for as long as that file exists.
 * @param gitDir - bare snapshot repository
 * @param sliceId - Slice id the index belongs to
 * @param label - extra part of the name, for the callers that keep two indexes at once
 * @returns absolute path of the index file
 */
function freshIndexFile(gitDir, sliceId, label = '') {
  indexSequence += 1
  // A random part as well as the counter: a process id is handed out again after a reboot, and a
  // leftover index of an earlier run with the same pid would then be picked up as if it were ours.
  const random = randomBytes(8).toString('hex')
  return join(gitDir, `index-${requireIndexKey(sliceId)}-${process.pid}-${indexSequence}-${random}${label}`)
}

/**
 * Run `work` with a private work index, and remove that index and its lock again whatever happens.
 * @param gitDir - bare snapshot repository
 * @param sliceId - Slice id the index belongs to
 * @param work - async function receiving the index file path
 * @returns whatever `work` returned
 */
async function withFreshIndex(gitDir, sliceId, work) {
  const indexFile = freshIndexFile(gitDir, sliceId)
  try {
    return await work(indexFile)
  } finally {
    // Only the index of this very call is removed; nothing else in the store is touched.
    await rm(indexFile, { force: true }).catch(() => {})
    await rm(`${indexFile}.lock`, { force: true }).catch(() => {})
  }
}

/** Path of the bare repository that holds one workspace's snapshots. */
export function snapshotDir(moduleDir, workspaceName) {
  const root = requireText(moduleDir, 'moduleDir')
  const name = requireText(workspaceName, 'workspaceName').trim()
  if (!INDEX_KEY.test(name)) {
    throw new Error('工作区名只能包含字母、数字、点、下划线和短横线：' + workspaceName)
  }
  return join(root, '.snapshots', name + '.git')
}

/**
 * What is on one absolute path right now: `'file'`, `'directory'`, or null when nothing is there.
 * A caller that has to tell a file from a directory uses this instead of guessing from a read error:
 * several read errors look the same, and only the file system type is evidence.
 * @param absolutePath - absolute path inside the work tree
 * @returns `{Promise<'file' | 'directory' | null>}`
 * @throws when the path is there but its type cannot be read
 */
export async function pathKind(absolutePath) {
  try {
    const info = await stat(absolutePath)
    return info.isDirectory() ? 'directory' : 'file'
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null
    throw error
  }
}

function splitNul(text) {
  return String(text ?? '').split('\0').filter((item) => item !== '')
}

/**
 * Split a list of names into batches that fit one git command line.
 *
 * Every git call below that takes a list of file names hands them over one batch at a time, because a
 * command line that carries hundreds of names fails with `ENAMETOOLONG` before git starts (see
 * `NAME_BATCH_CHARS`). A single name is never split, so a name that is longer than the budget on its own
 * still reaches git as itself.
 * @param names - work-tree relative names
 * @returns the batches, in order; no batch is empty
 */
function batchesOf(names) {
  const batches = []
  let batch = []
  let size = 0
  for (const name of names) {
    const cost = String(name).length + 1
    if (batch.length > 0 && size + cost > NAME_BATCH_CHARS) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(name)
    size += cost
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

/**
 * One question about a set of names, asked for every batch of `entries` and put back together.
 *
 * Only questions whose answer is a set of names may be asked this way: then the batch boundaries cannot
 * change the answer. A question that is about the range as a whole - "does this path exist", "what does
 * this directory hold" - has to be asked per name instead.
 * @param entries - work-tree relative names of the range
 * @param run - async function receiving one batch of names; it returns the names that batch answered
 * @returns {Promise<string[]>} every name any batch answered, de-duplicated
 */
async function namesOverBatches(entries, run) {
  const found = new Set()
  for (const batch of batchesOf(entries)) {
    for (const name of await run(batch)) found.add(name)
  }
  return [...found]
}

/**
 * One work-tree relative path in the form git itself uses, without touching the name.
 *
 * A name that came out of git (a `diff --name-status -z` line, a tree listing) is already resolved:
 * it may end with a space, hold a `b/` of its own, or contain anything else the file system allows.
 * Trimming such a value would quietly turn it into another path - in a restore list that means the
 * real file is never put back. So only the separators are unified, one leading `./` is dropped, and
 * the escape checks run; nothing is trimmed or rewritten.
 * @param raw - one path as git reported it, or as the user wrote it
 * @returns the relative path, or '' when there is nothing left
 * @throws when the value is not a string or could leave the work tree
 */
export function literalPath(raw) {
  if (typeof raw !== 'string') throw new Error('路径列表里每一项都必须是字符串')
  const value = toSlash(raw).replace(/^\.\//, '')
  if (value === '') return ''
  if (value.startsWith('/') || isAbsolutePath(value) || value.split('/').includes('..')) {
    throw new Error('快照路径必须是工作区里的相对路径：' + raw)
  }
  return value
}

/**
 * Paths of one snapshot call, de-duplicated; rejects anything that could escape the work tree.
 * Input written by a person is trimmed first - a scope read out of the module document may carry
 * stray whitespace - while a list git itself produced is passed through `literalPath`, so a trailing
 * space that belongs to a real file name survives.
 * @param paths - relative paths
 * @param options - `{ literalPaths }`: true when the paths came from git and must be kept verbatim
 * @returns the de-duplicated paths
 */
function normalizePaths(paths, { literalPaths = false } = {}) {
  const source = Array.isArray(paths) ? paths : []
  const seen = new Set()
  const result = []
  for (const raw of source) {
    const value = literalPath(literalPaths ? raw : (typeof raw === 'string' ? raw.trim() : raw))
    if (value === '') continue
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function coveredByTracked(tracked, entry) {
  const prefix = stripTrailingSlashes(entry)
  if (prefix === '') return tracked.size > 0
  for (const trackedPath of tracked) {
    if (trackedPath === prefix || trackedPath.startsWith(prefix + '/')) return true
  }
  return false
}

/**
 * Which of the given paths `.gitignore` matches. Trailing slashes are removed from the result so a
 * directory compares equal to the path that was passed in.
 * @param gitDir - bare snapshot repository
 * @param workTree - work-tree root of the user repository
 * @param env - child environment that carries the snapshot index
 * @param entries - work-tree relative paths
 * @returns {Promise<Set<string>>} matched paths, trailing slashes removed
 */
async function ignoredEntries(gitDir, workTree, env, entries) {
  // `check-ignore` is the one git command that rejects literal pathspecs, so the environment switch
  // that protects every other command has to be off for this call.
  const answered = await namesOverBatches(entries, async (batch) => {
    const { stdout } = await runGit(
      [...snapshotArgs(gitDir, workTree), 'check-ignore', '--no-index', '--', ...batch],
      { cwd: workTree, env: { ...env, GIT_LITERAL_PATHSPECS: '0' }, allowExitCodes: [0, 1] }
    )
    return String(stdout ?? '').split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
  })
  return new Set(answered.map((line) => stripTrailingSlashes(line)))
}

function withTrailingSlash(value) {
  return value.endsWith('/') ? value : value + '/'
}

/**
 * Index entries of the exact names in `entries`, as `Map<comparison key, mode>`, read from the private
 * index that was seeded from the base. Only the mode is needed: it carries the file type of the entry the
 * base recorded (`100644`, `100755`, `120000`), so an exact write keeps a script executable and a
 * link a link instead of flattening everything to a regular file.
 *
 * The whole index is read in one call and filtered here, never by naming the entries on the command
 * line. A range that expands into hundreds of exact names would otherwise become a command line of tens
 * of thousands of characters, which fails with `ENAMETOOLONG` on Windows before git starts - a snapshot
 * that never wrote its tree, and a `design-confirm` / `scope-add` / `check` that stopped on it. The index
 * holds nothing but the entries this snapshot is built from, so reading it whole is the cheaper question
 * as well.
 * @param options - `{ args, workTree, env, wanted }`; `wanted` holds the comparison keys of the names
 *   whose mode is asked for
 * @returns `{Promise<Map<string, string>>}` mode per comparison key the index holds
 */
async function indexModesOf({ args, workTree, env, wanted }) {
  const modes = new Map()
  if (wanted.size === 0) return modes
  const { stdout } = await runGit([...args, 'ls-files', '-s', '-z'], { cwd: workTree, env })
  for (const record of String(stdout ?? '').split('\0')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const key = stagedKeyOf(record.slice(tab + 1))
    if (!wanted.has(key)) continue
    const mode = record.slice(0, record.indexOf(' '))
    if (mode !== '') modes.set(key, mode)
  }
  return modes
}

/**
 * Drop one exact index entry, and nothing else.
 *
 * This is how a restore tree says "there was no file on this name before the revert": for a name the
 * candidate has since turned into a directory, and for a name that is simply gone. Only the exact
 * entry is addressed - `update-index` takes a single name and never walks a directory - and a name the
 * index does not hold is not touched at all.
 * @param options - `{ args, workTree, env, entry, present }`; `present` says whether the index holds it
 * @returns {Promise<void>}
 */
async function removeExactIndexEntry({ args, workTree, env, entry, present }) {
  if (present !== true) return
  await runGit(
    [...args, 'update-index', '--force-remove', '--', entry],
    { cwd: workTree, env, allowExitCodes: [0, 1] }
  )
}

/**
 * Drop a list of index entries, and nothing else, one batch at a time.
 *
 * This is what makes the order of the staging batches safe. A `git add` batch that adds a file on a name
 * this index held as a directory takes every entry below that name with it, so a later batch that still
 * names one of those entries as a positive pathspec is refused by git ("pathspec ... did not match any
 * files") and the snapshot never gets its tree. Removing the confirmed deletions first - exactly those
 * entries, never by walking a name - leaves nothing behind that a later batch could still name.
 * @param options - `{ args, workTree, env, entries }`; `entries` are exact index names
 * @returns {Promise<void>}
 */
async function removeIndexEntries({ args, workTree, env, entries }) {
  const names = Array.isArray(entries) ? entries : []
  if (names.length === 0) return
  await namesOverBatches(names, async (batch) => {
    await runGit(
      [...args, 'update-index', '--force-remove', '--', ...batch],
      { cwd: workTree, env, allowExitCodes: [0, 1] }
    )
    return []
  })
}

/**
 * What one exact name holds right now, without following a link and without walking a directory.
 *
 * `executable` is the owner's execute bit - the one bit `git add` looks at when `core.filemode` is on
 * (`ce_permissions` reads `0100` only) - and it is read here so that a name never has to be looked at
 * twice for the mode and the content.
 * @param absolutePath - absolute path of the entry
 * @returns `{Promise<{ kind: 'file' | 'directory' | 'link' | null, executable: boolean }>}`
 * @throws when the file system refuses to answer
 */
async function exactKindOf(absolutePath) {
  try {
    const info = await lstat(absolutePath)
    if (info.isSymbolicLink()) return { kind: 'link', executable: false }
    if (info.isDirectory()) return { kind: 'directory', executable: false }
    return { kind: 'file', executable: (info.mode & 0o100) !== 0 }
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { kind: null, executable: false }
    }
    throw error
  }
}

/**
 * Whether git in this store takes the mode of an entry from the file system.
 *
 * This is `core.filemode`, asked with the same git directory and the same settings as every other call
 * of one snapshot, because that is the setting `git add` itself reads: with it on, a file is stored as
 * `100755` when it is executable on disk; with it off, the mode the index already holds is kept and a
 * new file becomes `100644`. A Windows work tree has it off, a POSIX one on.
 * @param options - `{ args, workTree, env }`
 * @returns {Promise<boolean>} the setting, or git's own default (true) when it is unset or unreadable
 */
async function takesModeFromDisk({ args, workTree, env }) {
  const outcome = await runGit([...args, 'config', '--bool', 'core.filemode'], {
    cwd: workTree, env, allowExitCodes: [0, 1, 128, 129]
  })
  return String(outcome.stdout ?? '').trim() !== 'false'
}

/**
 * The mode one exact entry gets, by the rule `git add` applies to a single name.
 * @param options - `{ kind, executable, indexMode, modeFromDisk }`; `kind` and `executable` come from
 *   the type read, `indexMode` is the mode the base index holds (null when it holds none), and
 *   `modeFromDisk` is `takesModeFromDisk`
 * @returns the tree mode for that entry
 */
function modeOfExactEntry({ kind, executable, indexMode, modeFromDisk }) {
  // A link is always a link: its mode is the file type, not a permission.
  if (kind === 'link') return '120000'
  if (modeFromDisk) return executable ? '100755' : '100644'
  return indexMode === '100755' ? '100755' : '100644'
}

/**
 * Blob id of one exact name, written into this snapshot store.
 *
 * A regular file is read by git itself, so the bytes that are stored are the bytes of that one file. A
 * link is stored the way git stores it - the bytes of the target as the content of a `120000` entry -
 * and `hash-object <path>` cannot deliver that: it follows the link and would store the bytes of
 * whatever the link points at. The target bytes are therefore written to a private file in the store
 * and hashed from there.
 *
 * `keepDiskBytes` decides the filters. Off, the blob is the one `git add` would store for this name: git
 * reads the file and applies the clean filter and the line-ending rules of `.gitattributes` exactly as a
 * commit applies them. On, the bytes are taken from the file as they are, which is what the restore tree
 * of a revert needs - a reverse apply has to put those very bytes back on disk.
 * @param options - `{ gitDir, args, workTree, env, entry, kind, keepDiskBytes }`; `kind` is `'file'` or
 *   `'link'`
 * @returns {Promise<string>} blob id
 * @throws when git cannot read the name as one file
 */
async function blobOfExactEntry({ gitDir, args, workTree, env, entry, kind, keepDiskBytes }) {
  if (kind !== 'link') {
    const filters = keepDiskBytes ? ['--no-filters'] : []
    const { stdout } = await runGit(
      [...args, 'hash-object', '-w', ...filters, '--', entry],
      { cwd: workTree, env }
    )
    return String(stdout ?? '').trim()
  }
  // A link's content is its target text, and git does not run a filter over it either: `git add` writes
  // the target bytes as they are, so this half never asks for filters whatever the caller wanted.
  const target = await readlink(join(workTree, entry), { encoding: 'buffer' })
  const scratch = join(gitDir, `exact-object-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(scratch, target)
    const { stdout } = await runGit(
      [...args, 'hash-object', '-w', '--no-filters', '--', scratch],
      { cwd: workTree, env }
    )
    return String(stdout ?? '').trim()
  } finally {
    await rm(scratch, { force: true }).catch(() => {})
  }
}

/**
 * Decide what this snapshot index has to say about one exact name, and do the half of the work that
 * settles it: a name that holds a file is read into a blob, a name that holds a directory or nothing
 * loses the entry the base seeded.
 *
 * No command here can expand a directory, so what a name holds when the type is read, and what it
 * holds a moment later, cannot change which files end up in the tree. Nothing is written into the
 * index either: the entry goes in later, once every removal is done, because the index cannot hold a
 * file and a directory of the same name at the same time.
 * @param options - `{ gitDir, args, workTree, env, entry, indexMode, keepDiskBytes, modeFromDisk,
 *   beforeRead }`; `indexMode` is the mode of the entry the base holds (null when it holds none),
 *   `keepDiskBytes` and `modeFromDisk` are the two halves of the storage rule described on
 *   `writeExactEntries`, and `beforeRead` is the test-only hook awaited right after the type read
 * @returns `{Promise<{ entry, mode, oid } | null>}` the entry to write later, or null when this tree
 *   says "there is no such file here"
 */
async function planExactEntry({
  gitDir, args, workTree, env, entry, indexMode, keepDiskBytes, modeFromDisk, beforeRead
}) {
  const absolute = join(workTree, entry)
  let kind
  let executable = false
  try {
    const found = await exactKindOf(absolute)
    kind = found.kind
    executable = found.executable
  } catch (error) {
    throw new Error(`快照时读不出 ${entry} 的类型：${reasonOf(error)}`)
  }
  if (typeof beforeRead === 'function') await beforeRead(entry)
  if (kind === null || kind === 'directory') {
    await removeExactIndexEntry({ args, workTree, env, entry, present: indexMode !== null })
    return null
  }
  let oid
  try {
    oid = await blobOfExactEntry({ gitDir, args, workTree, env, entry, kind, keepDiskBytes })
  } catch (error) {
    // git could not read that name as one file. The name may have become a directory, or gone, in the
    // moment between the type read and this read: both mean the same thing here - there is no file to
    // record - and only a name that still has an unreadable file is an error worth stopping for.
    let after = null
    try {
      after = (await exactKindOf(absolute)).kind
    } catch {
      after = 'unknown'
    }
    if (after === null || after === 'directory') {
      await removeExactIndexEntry({ args, workTree, env, entry, present: indexMode !== null })
      return null
    }
    throw new Error(`快照时读不出 ${entry} 的内容：${reasonOf(error)}`)
  }
  // A restore tree holds the very bytes a reverse apply puts back, so its mode stays the one the base
  // entry has - that is also how `revert-git.js` finds its blobs again. Every other tree asks the same
  // question `git add` would ask for this one name, so a new script is stored executable and a dropped
  // execute bit is recorded instead of being flattened to a plain file.
  const mode = keepDiskBytes
    ? (kind === 'link' ? '120000' : (indexMode === '100755' ? '100755' : '100644'))
    : modeOfExactEntry({ kind, executable, indexMode, modeFromDisk })
  return { entry, mode, oid }
}

/**
 * Write one planned entry into the index under its exact name.
 * @param options - `{ args, workTree, env, plan }`; `plan` is what `planExactEntry` returned
 * @returns {Promise<void>}
 */
async function writeExactIndexEntry({ args, workTree, env, plan }) {
  await runGit(
    [...args, 'update-index', '--add', '--cacheinfo', `${plan.mode},${plan.oid},${plan.entry}`],
    { cwd: workTree, env }
  )
}

/**
 * The protected directories of one call, as literal work-tree relative paths.
 *
 * They come from directory recognition, not from the user and not from any ignore rule, so they are
 * kept exactly as they were found: nothing is trimmed, no two names are folded into one, and a value
 * that could leave the work tree is refused instead of being repaired.
 * @param excludes - work-tree relative directories to keep out of the snapshot
 * @returns the directories, de-duplicated
 */
function protectedDirsOf(excludes) {
  const result = []
  for (const raw of Array.isArray(excludes) ? excludes : []) {
    const value = literalPath(raw)
    if (value === '') continue
    if (result.includes(value)) continue
    result.push(value)
  }
  return result
}

/** Paths of `names` that sit inside one of the protected directories. */
function protectedHitsOf(names, dirs) {
  const hits = []
  for (const name of names) {
    if (coversProtected(name, dirs) !== null) hits.push(name)
  }
  return hits
}

/** A short, countable list of paths for a user-facing sentence. */
function listedPaths(hits, limit = 5) {
  const shown = hits.slice(0, limit).join('、')
  return hits.length > limit ? `${shown} 等 ${hits.length} 个路径` : shown
}

/**
 * Whether one range entry could still reach a protected directory once git walked it.
 *
 * `coversProtected` answers the other direction - is the entry *inside* a protected directory - and the
 * caller refuses those names before any staging. This answers "does a protected directory sit below the
 * entry": `AIOut/` above `AIOut/Mod`, and `.` (the whole work tree) above every one of them. A
 * `git add -A` on such an entry recurses into the module directory, so the entry cannot be handed to git
 * as it is; the caller enumerates it name by name instead.
 * @param entry - one work-tree relative range entry
 * @param dirs - the protected directories of this call
 * @returns true when the entry is a parent of a protected directory
 */
function aboveGuarded(entry, dirs) {
  if (dirs.length === 0) return false
  const value = stripTrailingSlashes(entry)
  if (value === '' || value === '.') return true
  return blocksProtected(value, dirs) !== null
}

/**
 * Comparison key of one index entry. Git prints forward slashes everywhere, and on Windows two spellings
 * of a name are the same file, so a name read back from the index is compared that way.
 * @param value - work-tree relative path
 * @returns the comparison key
 */
function stagedKeyOf(value) {
  const text = toSlash(value)
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * One `git add` for the snapshot index, addressing literal names only.
 *
 * A protected directory is **never** turned into an exclude pathspec here. `:(top,exclude,literal)` next
 * to a positive pathspec that names a single file made git 2.54/2.55 on Windows stage **nothing at all**,
 * report exit code 0 and leave the index as it was, so the snapshot claimed the range had not changed;
 * the directory walk it starts on a large work tree also takes seconds. A caller that has to keep a
 * protected directory out splits its range itself (`stagePaths` does) and writes those names as exact
 * index entries, so no call may arrive here with a protected directory.
 * @param options - `{ args, workTree, env, flags, entries, guarded }`; `guarded` exists only to refuse
 *   such a call, never to build an exclude pathspec
 * @returns {Promise<void>}
 * @throws when `guarded` is not empty
 */
async function addPaths({ args, workTree, env, flags, entries, guarded = [] }) {
  if (entries.length === 0) return
  if (guarded.length > 0) {
    throw new Error('内部错误：不能把受保护目录当作负向 pathspec 交给 git add'
      + '（Git 会静默漏暂存并写出空树，范围因此看起来「没有改动」）；'
      + '请先把范围拆成普通路径和受保护目录的祖先两部分，祖先部分逐个文件写进快照索引')
  }
  // One add per batch: the names of a range may not fit into one command line (see `batchesOf`), and
  // every batch is the same staging call with a shorter list, so the index ends up the same.
  for (const batch of batchesOf(entries)) {
    await runGit([...args, 'add', ...flags, '--', ...batch], { cwd: workTree, env })
  }
}

/**
 * The exact work-tree names a guarded snapshot has to look at.
 *
 * Handing a directory to `git add -f` would also pull in the files the user ignores on purpose - a local
 * config, a generated file - because the force flag is not selective. So the product repository's own
 * ignore rules decide which names belong in the snapshot:
 *
 * - untracked files that are **not** ignored, asked of the **user's** repository. This is the only place
 *   where `.git/info/exclude` of the product repository is part of the answer; the private snapshot store
 *   has its own git directory and would never see that file;
 * - files that differ from the snapshot index, and files it still holds while the work tree no longer has
 *   them: asked of the snapshot index itself, because that is what the tree is built from.
 *
 * What each name holds is deliberately **not** decided here: the caller writes every name as one exact
 * entry, so a name whose type changes right after this read cannot widen the tree either way.
 *
 * `applyIgnoreRules` turns the ignore half off, for a caller whose range is not subject to any ignore rule
 * (`stagePaths` with `ignoreRules: 'none'`). `git ls-files -o` without `--exclude-standard` already
 * answers every untracked name, ignored ones included, which is exactly that range. That caller cannot
 * reuse the filtered answer: asking the product repository which names it ignores would drop files the
 * range names on purpose - an ignored local file of a P4 changelist is still part of the change - and the
 * snapshot would then be missing content the range explicitly asked for.
 *
 * `productIgnored` is the answer to the other error this filter can cause. A name this enumeration dropped
 * because the product repository ignores it was skipped **on purpose**, so it is not a name the staging
 * lost; the caller has to be able to say so (see `assertNamedFilesStaged`), because the private store
 * cannot work that out on its own - it never sees `.git/info/exclude`. A name that git still records for
 * this index (a modification or a deletion the base already knew) is never part of that list: an ignore
 * rule does not apply to an entry the index tracks, and such a name really does reach the tree.
 * @param options - `{ args, workTree, env, entries, applyIgnoreRules }`; `applyIgnoreRules: false` reads
 *   only the snapshot index and the work tree, never the ignore rules of the product repository
 * @returns {Promise<{ names: string[], deleted: string[], productIgnored: string[] }>} exact work-tree
 *   relative names, the ones among them this index records although the work tree no longer holds them,
 *   and the names the product repository's own ignore rules removed from the list
 */
async function exactAddList({ args, workTree, env, entries, applyIgnoreRules = true }) {
  // Every name this snapshot index does not know yet, ignored or not: the range as git sees it.
  const candidates = new Set(await namesOverBatches(entries, async (batch) => splitNul(
    (await runGit([...args, 'ls-files', '-z', '-o', '--', ...batch], { cwd: workTree, env })).stdout
  )))
  const dropped = []
  if (applyIgnoreRules) {
    // Which of those the **product** repository calls ignored. This is asked of the user's repository on
    // purpose: it is the only place where `.git/info/exclude` takes part, and the private snapshot store has
    // its own git directory that would never see that file.
    const ignored = await namesOverBatches(entries, async (batch) => splitNul((await runGit(
      ['--no-optional-locks', '-C', toSlash(workTree), 'ls-files', '-z', '-o', '-i', '--exclude-standard', '--', ...batch],
      { cwd: workTree }
    )).stdout))
    for (const name of ignored) {
      if (candidates.delete(name)) dropped.push(name)
    }
  }
  const deleted = new Set()
  for (const flags of [['-m'], ['-d']]) {
    const found = await namesOverBatches(entries, async (batch) => splitNul(
      (await runGit([...args, 'ls-files', '-z', ...flags, '--', ...batch], { cwd: workTree, env })).stdout
    ))
    for (const name of found) {
      candidates.add(name)
      // `-d` is an index entry the work tree no longer holds. That is the whole set of names that can
      // conflict with a file of the same name: if this index holds `a/b`, nothing can be on disk at `a`
      // below that entry, so an index entry that fights a work-tree file is always a deletion here.
      if (flags[0] === '-d') deleted.add(name)
    }
  }
  const names = [...candidates]
  // Only the names that really stayed out: one the index records as modified or deleted came back in the
  // loop above and is part of the tree.
  const staged = new Set(names)
  return { names, deleted: [...deleted], productIgnored: dropped.filter((name) => !staged.has(name)) }
}

/**
 * Refuse a snapshot index that already holds protected paths.
 *
 * This is the second half of the protection: an exclude pathspec says "do not touch this name", which
 * also means an entry the baseline already had stays there. Reading the index back before the tree is
 * written is therefore the only way to notice that a baseline was taken while module content was still
 * recorded as product content. Nothing is repaired here - no index entry is dropped, no ref is moved -
 * because a snapshot that quietly lost content would describe a product state that never existed.
 * @param options - `{ args, workTree, env, guarded, where }`
 * @returns {Promise<void>}
 * @throws when the index holds a path inside a protected directory
 */
async function assertIndexWithoutProtected({ args, workTree, env, guarded, where }) {
  if (guarded.length === 0) return
  const { stdout } = await runGit([...args, 'ls-files', '-z', '--cached'], { cwd: workTree, env })
  const hits = protectedHitsOf(splitNul(stdout), guarded)
  if (hits.length === 0) return
  throw new Error(`快照${where}的索引里已经混进了仓库内模块自己的路径：${listedPaths(hits)}。`
    + '插件没有把它悄悄删掉，也没有改写已有的快照或引用：请先由用户确认并处理'
    + '（恢复模块目录的忽略规则、取消只针对这些模块路径的暂存并保留磁盘文件，或把它们从产品跟踪里移出去），再重新取快照')
}

/**
 * Every file name a snapshot commit or tree holds, exactly as git stores the name.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id, ref, or tree id
 * @returns {Promise<string[]>} work-tree relative paths
 */
export async function listTreeFiles(gitDir, commit) {
  const dir = requireText(gitDir, 'gitDir')
  const revision = requireText(commit, 'commit')
  const { stdout } = await runGit([
    ...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir), 'ls-tree', '-r', '--name-only', '-z', revision
  ])
  return splitNul(stdout)
}

/**
 * Refuse a snapshot tree that holds protected paths, before anything is rendered from it.
 *
 * The check and the review steps compare tree ids and show file names; a tree that was taken while a
 * module directory was still part of the product would make either of them describe the wrong bytes.
 * @param options - `{ gitDir, commit, excludes, where }`
 * @returns {Promise<void>}
 * @throws when the tree holds a path inside a protected directory
 */
export async function assertTreeWithoutProtected({ gitDir, commit, excludes, where }) {
  const guarded = protectedDirsOf(excludes)
  if (guarded.length === 0) return
  const hits = protectedHitsOf(await listTreeFiles(gitDir, commit), guarded)
  if (hits.length === 0) return
  throw new Error(`「${where ?? '这份快照'}」里已经混进了仓库内模块自己的路径：${listedPaths(hits)}。`
    + '插件不会从材料里删掉几行把它藏起来，也不会替你改写已有的快照：请先由用户确认并处理'
    + '（恢复模块目录的忽略规则、取消只针对这些模块路径的暂存并保留磁盘文件，或把它们从产品跟踪里移出去），再重新取快照')
}

/**
 * Write a list of exact names into the snapshot index, each one as its own file identity.
 *
 * No `git add` takes part: it would answer a different question, because it recurses into whatever sits
 * on a name - a name that now holds a directory would copy that whole subtree, including the files the
 * user ignores, into this tree. Instead every name is read as one entry: a regular file is hashed by git
 * itself, a link is stored the way git stores one (its target text, mode `120000`) and its target is never
 * read, and a name that holds a directory or nothing loses the entry the base seeded.
 *
 * Two phases, in this order, because an index cannot hold a file and a directory of the same name: first
 * every candidate is classified and every entry this tree says is gone is taken out, then the names that
 * do hold a file or a link are written.
 *
 * The storage rule is the one `git add` follows for a single name, and that is not an accident: the same
 * work-tree content reaches this function or `git add` (`stagePaths`) depending only on how the range was
 * written down - a parent directory has its files enumerated and written here, the same files named one by
 * one go through `git add`. Two spellings of one range may not describe the same file two ways, so the
 * blob here is the blob a commit would store (the clean filter and the `.gitattributes` line endings) and
 * the mode is the mode `git add` would pick (`100755` from the file system when `core.filemode` is on, the
 * base entry otherwise). `keepDiskBytes` is the one exception, for the restore tree of a revert: that tree
 * holds what a reverse apply puts back byte for byte, so it takes the bytes off the disk unfiltered and the
 * mode from the base entry, which is also how `revert-git.js` finds its blobs again.
 * @param options - `{ gitDir, args, workTree, env, entries, keepDiskBytes, onExactEntryRead }`;
 *   `keepDiskBytes` stores every file exactly as it is on disk instead of the way `git add` would
 * @returns {Promise<void>}
 */
async function writeExactEntries({
  gitDir, args, workTree, env, entries, keepDiskBytes = false, onExactEntryRead = null
}) {
  const wanted = new Set(entries.map((entry) => stagedKeyOf(entry)))
  const modes = await indexModesOf({ args, workTree, env, wanted })
  // Asked once per call, and only when there is something to write: it is one store setting, and asking
  // it per entry would be one child process per name.
  const modeFromDisk = keepDiskBytes || entries.length === 0
    ? false
    : await takesModeFromDisk({ args, workTree, env })
  const writes = []
  for (const entry of entries) {
    const plan = await planExactEntry({
      gitDir,
      args,
      workTree,
      env,
      entry,
      indexMode: modes.get(stagedKeyOf(entry)) ?? null,
      keepDiskBytes,
      modeFromDisk,
      beforeRead: onExactEntryRead
    })
    if (plan !== null) writes.push(plan)
  }
  for (const plan of writes) await writeExactIndexEntry({ args, workTree, env, plan })
}

/**
 * Prove that the single-file names of the range really reached the snapshot index.
 *
 * `git add` can answer a range with exit code 0 and still write nothing at all - a negative pathspec next
 * to a file pathspec, a name git refuses to walk, a nested repository - and the tree then carries the base
 * content of that name, or nothing at all. Both read as "nothing changed" in the check that follows, which
 * is how work that really exists was reported as an untouched Slice. So the index is read back here and a
 * lost name stops the snapshot, with the names git dropped, instead of becoming a tree.
 *
 * Only a name whose own type was read as `'file'` is checked: git stores no directory of its own, and a
 * name that changed type was settled by removing its entry.
 *
 * `skipped` is every name the staging decided on purpose not to put in the tree, and it has to come from
 * the rule that really skipped it. That is not one list: the reported `ignored` of a snapshot holds the
 * range entries this store's own rules matched, while a guarded snapshot drops names through the **product**
 * repository's rules (`.git/info/exclude` among them), which the store never sees. A name from that second
 * list is not lost content, and treating it as such refused a perfectly good snapshot.
 *
 * An index without a single entry is not this check's question: that tree is empty, and the empty-tree
 * gate of the caller already refuses it, spelling out the range count, the vcs and what to do about it.
 * @param options - `{ args, workTree, env, entries, kinds, skipped }`; `kinds` is the file system type read
 *   of every entry, `skipped` holds every name the staging skipped on purpose
 * @returns {Promise<void>}
 * @throws when the index holds entries but not this named file
 */
async function assertNamedFilesStaged({ args, workTree, env, entries, kinds, skipped }) {
  const leftOut = new Set(skipped.map((item) => stagedKeyOf(item)))
  const expected = entries.filter((entry) => kinds.get(entry) === 'file'
    && !leftOut.has(stagedKeyOf(entry)))
  if (expected.length === 0) return
  const { stdout } = await runGit([...args, 'ls-files', '-z', '--cached'], { cwd: workTree, env })
  const staged = splitNul(stdout)
  if (staged.length === 0) return
  const present = new Set(staged.map((name) => stagedKeyOf(name)))
  const missing = expected.filter((entry) => !present.has(stagedKeyOf(entry)))
  if (missing.length === 0) return
  throw new Error(`快照索引里缺了范围点名的文件：${listedPaths(missing)}。`
    + 'Git 这次没有报错、也没有停下，但这些文件的内容没有进快照索引（暂存静默漏了文件）；'
    + '用它写出来的树会把它们的改动说成「没有改动」，所以插件不会继续往下走。'
    + '\n处置：先确认这些路径确实在这个工作区里、没有被 git 当成子仓库或别的规则跳过，'
    + '再重新取基线或重跑这个动作')
}

/**
 * Stage the listed paths into one index. Paths that no longer exist and are not tracked anywhere are
 * dropped (git would reject them). Paths that `.gitignore` matches are skipped and reported, except
 * the files the user tracks on purpose: those are force-added, because they are the user's own files
 * and their changes belong in the patch.
 * @param options - `{ gitDir, workTree, indexFile, paths, ignoreRules, literalPaths, exactFilesOnly,
 *   excludes, onExactEntryRead }`; `ignoreRules` is `'git'` (the default, the behavior above) or
 *   `'none'`, which snapshots every listed path as it is and reports nothing as ignored;
 *   `literalPaths` keeps the names verbatim, `exactFilesOnly` treats every entry as one exact file that
 *   may not be expanded into a subtree, `excludes` are the work-tree relative directories to keep out
 *   of the snapshot whatever `.gitignore` says, and `onExactEntryRead` is the test-only hook described
 *   on `planExactEntry`
 * @returns {Promise<{ ignored: string[], productIgnored: string[] }>} `ignored` holds the range entries
 *   that contributed nothing to the snapshot, and `productIgnored` the names the product repository's own
 *   ignore rules removed from the enumeration - the second list is what the staging skipped on purpose
 *   although this store's own rules know nothing about it
 * @remarks With `'git'` the work tree has to be a git repository: the user's own index is read to
 *   tell files the user tracks on purpose from files that are merely ignored. With `'none'` no index
 *   of the user's repository is read, so a workspace that is not a repository can be snapshotted.
 */
async function stagePaths({
  gitDir, workTree, indexFile, paths, ignoreRules = 'git', literalPaths = false, exactFilesOnly = false,
  excludes = [], onExactEntryRead = null
}) {
  const guarded = protectedDirsOf(excludes)
  const entries = normalizePaths(paths, { literalPaths })
  if (entries.length === 0) return { ignored: [], productIgnored: [] }
  if (guarded.length > 0) {
    // A range may name a parent directory of a module (`AIOut/`), and that parent keeps contributing the
    // real product files below it. It may not name the module itself or anything inside it: the exclude
    // pathspec would silently cut such a path out, and a range that quietly lost a named file is not the
    // range the person asked for.
    const named = protectedHitsOf(entries, guarded)
    if (named.length > 0) {
      throw new Error(`范围里点名了仓库内模块自己的路径：${listedPaths(named)}。`
        + '模块产物不进产品快照；要包含同一个父目录里的产品文件，请写父目录本身（例如 AIOut/）')
    }
  }
  const env = { GIT_INDEX_FILE: toSlash(indexFile) }
  const args = snapshotArgs(gitDir, workTree)

  const kinds = new Map()
  for (const entry of entries) kinds.set(entry, await pathKind(join(workTree, entry)))

  const tracked = new Set(await namesOverBatches(entries, async (batch) => splitNul(
    (await runGit([...args, 'ls-files', '-z', '--', ...batch], { cwd: workTree, env })).stdout
  )))
  const kept = entries.filter((entry) => kinds.get(entry) !== null || coveredByTracked(tracked, entry))
  if (kept.length === 0) return { ignored: [], productIgnored: [] }

  // Every way out of this function proves the same thing before it hands the index back: the single-file
  // names of the range really reached it (see `assertNamedFilesStaged`). `productIgnored` joins that proof
  // because an ignore rule of the product repository may have skipped a name on purpose, and only the
  // caller knows which names those were.
  const quietlySkipped = []
  const finish = async (ignored) => {
    await assertNamedFilesStaged({
      args, workTree, env, entries: kept, kinds, skipped: [...ignored, ...quietlySkipped]
    })
    return { ignored, productIgnored: quietlySkipped }
  }

  // A batched `git add -A` is not interchangeable with the same add in one command: a directory
  // pathspec removes every tracked name below it that is gone from the work tree, so a later batch
  // that still names one of those names fails as a pathspec that matches nothing. Stage gone
  // directories first (their explicit children are already covered), then the other non-directory
  // entries, and directories that still exist last.
  const trackedDirs = new Set()
  for (const name of tracked) {
    for (let at = name.indexOf('/'); at !== -1; at = name.indexOf('/', at + 1)) {
      trackedDirs.add(name.slice(0, at) + '/')
    }
  }
  const stageInOrder = async (entries, flags) => {
    const goneDirs = entries.filter((entry) => kinds.get(entry) === null
      && (entry.endsWith('/') || trackedDirs.has(stripTrailingSlashes(entry) + '/')))
    const goneRoots = goneDirs.filter((entry) => !goneDirs.some((other) => other !== entry
      && entry.startsWith(withTrailingSlash(other))))
    const gonePrefixes = goneRoots.map(withTrailingSlash)
    const coveredByGone = (entry) => gonePrefixes.some((prefix) => entry === prefix || entry.startsWith(prefix))
    const files = entries.filter((entry) => kinds.get(entry) !== 'directory'
      && !goneRoots.includes(entry) && !coveredByGone(entry))
    const dirs = entries.filter((entry) => kinds.get(entry) === 'directory')
    for (const group of [goneRoots, files, dirs]) {
      if (group.length > 0) await addPaths({ args, workTree, env, flags, entries: group })
    }
  }

  if (exactFilesOnly) {
    // Every entry is one exact file identity, and this tree states what is on that name before the
    // revert: `git add -A -- <path>` would answer a different question - it recurses into whatever
    // sits on the name, so a name that now holds a directory would copy that whole subtree, including
    // the files the user ignores, into this tree. So no add happens here at all: each name is read as
    // one file and written into one index entry, and a name that holds a directory or nothing loses
    // the entry the base seeded. A missing name is part of that: this tree is what the revert has to
    // put back, so a file that was already gone before the apply must not come back with the base
    // content a successful reverse apply would have produced.
    //
    // The type read above only decides which names are worth looking at (nothing on disk and nothing in
    // the base cannot matter). What goes into the tree is decided here, from the bytes git reads for
    // that one name, so a name that changes type between the two steps cannot widen the tree.
    //
    // Two phases, in this order, because an index cannot hold a file and a directory of the same name:
    // first every candidate is classified and every entry this tree says is gone is taken out (a name
    // that now holds a directory, a name that is simply gone), then the names that do hold a file are
    // written. Walking the tree difference as it comes would write `src/node` as a file while
    // `src/node/old.txt` - a candidate of the same difference - was still in the index, and git would
    // refuse the index update of a patch it had already accepted for reverse application.
    //
    // This is the one caller that keeps the bytes of the disk: the reverse apply writes these blobs back,
    // so a filter here would put converted line endings where the work tree had the original ones.
    await writeExactEntries({
      gitDir, args, workTree, env, entries: kept, keepDiskBytes: true, onExactEntryRead
    })
    return finish([])
  }
  if (ignoreRules === 'none') {
    // No ignore rules of the user's repository apply here: the range decides what enters the snapshot,
    // and nothing is reported as ignored. A protected directory still may not be walked, and an exclude
    // pathspec is no way to stop that: next to a positive pathspec that names a single file, `git add`
    // stages nothing at all and still exits 0 (git 2.54 and 2.55 on Windows), which is the empty diff
    // this branch used to produce in a P4 workspace. So the kept entries are split instead:
    //
    // - a name that can neither sit in nor cover a protected directory is force-added as it is, as literal
    //   names in one plain `git add -A -f`. The check above already refused every entry *inside* a
    //   protected directory, so `coversProtected` only repeats that refusal here, in the same expression
    //   that decides this half;
    // - a name that may be a parent of a protected directory (`AIOut/`, or `.` for the whole work tree) is
    //   enumerated file by file below it, every name inside a protected directory is dropped from that
    //   enumeration, and the rest is staged by the very same `addPaths` as the half above.
    const disjoint = kept.filter((entry) => coversProtected(entry, guarded) === null
      && !aboveGuarded(entry, guarded))
    const ancestors = kept.filter((entry) => aboveGuarded(entry, guarded))
    if (disjoint.length > 0) {
      await stageInOrder(disjoint, ['-A', '-f'])
    }
    if (ancestors.length > 0) {
      // One `git add` on such a parent would recurse into the module directory, and `-f` is not selective,
      // so the range is enumerated file by file first. The ignore filter of `exactAddList` is off on
      // purpose: this range reads no ignore rules, so a file the user's repository would ignore is still
      // part of the range and must not be dropped from the tree.
      const { names, deleted } = await exactAddList({
        args, workTree, env, entries: ancestors, applyIgnoreRules: false
      })
      // The entries this index still holds although the work tree no longer has them go out first, so no
      // later batch can name a path that the addition of a file on the same name already dropped.
      const goneNames = new Set(deleted)
      await removeIndexEntries({ args, workTree, env, entries: [...goneNames] })
      // The enumeration only answers which names to stage, and the staging is the plain batched
      // `git add -A -f` the half above uses: the same command on the same names, so the index ends up
      // exactly as it did when every one of them was written as an exact entry - without the two child
      // processes per file (`hash-object` and `update-index`) that made a 707-name parent range pay about
      // 1400 spawns before git even wrote the tree.
      await addPaths({
        args,
        workTree,
        env,
        flags: ['-A', '-f'],
        entries: names.filter((name) => coversProtected(name, guarded) === null && goneNames.has(name) === false)
      })
    }
    return finish([])
  }

  // Files the user tracks on purpose even though `.gitignore` matches them. The user's own index is
  // the only place that tells them apart from files that are merely ignored.
  const forced = await trackedIgnoredFiles(workTree, kept)
  const forcedSet = new Set(forced)

  // Every kept entry is checked, whether or not this index already holds files below it: `git add`
  // refuses an ignored path even when other files below it are tracked.
  const flagged = await ignoredEntries(gitDir, workTree, env, kept)

  const ignoredFiles = new Set()
  const ignoredDirs = []
  const toAdd = []
  for (const entry of kept) {
    // A path that is gone from the work tree stays in `kept` only because this index knows it, so
    // `add -A` has to record the removal. git does not apply ignore rules to a missing path.
    if (kinds.get(entry) === null) {
      toAdd.push(entry)
      continue
    }
    if (!flagged.has(stripTrailingSlashes(entry))) {
      toAdd.push(entry)
      continue
    }
    if (kinds.get(entry) === 'directory') {
      ignoredDirs.push(entry)
      continue
    }
    // An ignored entry this index already knows still goes through `add -A`: git does not apply
    // ignore rules to paths it already tracks, and that is what records an update or a deletion.
    if (tracked.has(entry)) {
      toAdd.push(entry)
      continue
    }
    // A file the user tracks on purpose is forced in below; one that is merely ignored is reported.
    if (!forcedSet.has(entry)) {
      ignoredFiles.add(entry)
    }
  }

  // Files the user tracks on purpose are written in as well. Ones that are gone from the work tree need no
  // action: the entries below already recorded their removal when this index knew them. `-f` must not be
  // allowed to walk over the protection: every name on this list is checked before it is added, and one
  // that sits inside a module directory stops the whole snapshot instead of being filtered out.
  const existing = []
  for (const file of forced) {
    if (guarded.length > 0 && coversProtected(file, guarded) !== null) {
      throw new Error(`「用户自己跟踪过、但被 .gitignore 忽略」的名单里有仓库内模块自己的路径：${file}。`
        + '快照不会用 -f 把它加进来；请先由用户把这条路径从产品跟踪里移出去，再重新取快照')
    }
    // A link is a file of this work tree too; what it points at is not read, so only "nothing there"
    // removes it from the list.
    if (await pathKind(join(workTree, file)) !== null) existing.push(file)
  }

  if (guarded.length > 0) {
    // A guarded snapshot writes the exact files it means, each one as its own identity. The product's own
    // ignore rules already decided which names belong in the snapshot, and no `git add` takes part at all:
    // a name can turn into a directory between being read and being written, and a recursive add on that
    // name would copy its whole subtree - including the files the user ignores - into this tree. A link is
    // stored as a link, from its target text, without ever reading what it points at.
    const exact = await exactAddList({ args, workTree, env, entries: kept })
    const written = [...new Set([...exact.names, ...existing])]
    await writeExactEntries({
      args,
      gitDir,
      workTree,
      env,
      entries: written,
      onExactEntryRead
    })
    // A name the product's ignore rules removed stays out of the tree, and a name the user's own index
    // tracks was written anyway (`existing`), so only the first kind may be reported as skipped.
    const staged = new Set(written)
    quietlySkipped.push(...exact.productIgnored.filter((name) => !staged.has(name)))
  } else {
    if (toAdd.length > 0) {
      await stageInOrder(toAdd, ['-A'])
    }
    // An ignored directory cannot go through `add -A`, but the entries this index already holds below
    // it still have to be updated or deleted.
    const refreshDirs = ignoredDirs.filter((entry) => coveredByTracked(tracked, entry))
    if (refreshDirs.length > 0) {
      await addPaths({
        args,
        workTree,
        env,
        flags: ['-u'],
        entries: refreshDirs.map((entry) => withTrailingSlash(entry))
      })
    }
    if (existing.length > 0) {
      await addPaths({ args, workTree, env, flags: ['-f'], entries: existing })
    }
  }

  // A skipped directory is only worth reporting when nothing below it entered the snapshot.
  const skippedDirs = new Set()
  if (ignoredDirs.length > 0) {
    const remaining = new Set(await namesOverBatches(ignoredDirs, async (batch) => splitNul(
      (await runGit([...args, 'ls-files', '-z', '--', ...batch], { cwd: workTree, env })).stdout
    )))
    ignoredDirs.forEach((entry) => {
      if (!coveredByTracked(remaining, entry)) skippedDirs.add(entry)
    })
  }
  return finish(kept.filter((entry) => ignoredFiles.has(entry) || skippedDirs.has(entry)))
}

/**
 * Files the user tracks even though `.gitignore` matches them, below the given paths. Read only:
 * this looks at the user's index, never at the snapshot index.
 * @param workTree - work-tree root of the user repository
 * @param entries - work-tree relative paths, files or directories
 * @returns {Promise<string[]>} work-tree relative file paths
 */
async function trackedIgnoredFiles(workTree, entries) {
  if (entries.length === 0) return []
  const query = ['--no-optional-locks', '-C', toSlash(workTree), 'ls-files', '-z', '-c', '-i', '--exclude-standard']
  return namesOverBatches(entries, async (batch) => splitNul(
    (await runGit([...query, '--', ...batch], { cwd: workTree })).stdout
  ))
}

async function writeTree(gitDir, workTree, env) {
  const { stdout } = await runGit([...snapshotArgs(gitDir, workTree), 'write-tree'], { cwd: workTree, env })
  return String(stdout).trim()
}

async function commitTree(gitDir, workTree, env, tree, parent, message) {
  const args = [...snapshotArgs(gitDir, workTree), 'commit-tree', tree]
  if (parent !== undefined && parent !== null && parent !== '') args.push('-p', String(parent))
  args.push('-m', String(message))
  const { stdout } = await runGit(args, { cwd: workTree, env })
  return String(stdout).trim()
}

/**
 * Build the index of one snapshot: start from a fixed tree, prove it holds nothing protected, stage the
 * range, prove again, and only then let the caller write the tree.
 *
 * The two proofs are deliberately around the staging. The first catches a base that was taken while
 * module content was still recorded as product content - an exclude pathspec does not remove such an
 * entry, it only says "do not touch this name". The second catches content that came in through the
 * staging itself, before any tree or commit exists.
 * @param options - `{ dir, root, indexFile, startsAt, paths, ignoreRules, literalPaths, exactFilesOnly,
 *   excludes, onExactEntryRead }`
 * @returns `{Promise<{ env: object, staged: { ignored: string[], productIgnored: string[] } }>}`
 */
async function stageFromBase({
  dir, root, indexFile, startsAt, paths, ignoreRules, literalPaths, exactFilesOnly, excludes, onExactEntryRead
}) {
  const env = { GIT_INDEX_FILE: toSlash(indexFile) }
  const args = snapshotArgs(dir, root)
  const guarded = protectedDirsOf(excludes)
  await runGit([...args, 'read-tree', startsAt], { cwd: root, env })
  await assertIndexWithoutProtected({ args, workTree: root, env, guarded, where: '（基线）' })
  const staged = await stagePaths({
    gitDir: dir, workTree: root, indexFile, paths, ignoreRules, literalPaths, exactFilesOnly, excludes,
    onExactEntryRead
  })
  await assertIndexWithoutProtected({ args, workTree: root, env, guarded, where: '（写树之前）' })
  return { env, staged }
}

/**
 * Create the bare snapshot repository when it is missing and make sure its config and attributes are
 * in place. Safe to call before every snapshot, and idempotent when an earlier attempt was cut short:
 * `HEAD` existing is not the same thing as the store being ready, because `git init`, the three
 * settings and the attributes file are separate writes. Each of them is therefore redone whenever it
 * is missing, so a store interrupted between them still ends up complete.
 * @param gitDir - absolute path of the bare repository
 * @returns the path it ensured
 */
export async function ensureSnapshotRepo(gitDir, { onLockWarning } = {}) {
  const dir = requireText(gitDir, 'gitDir')
  // Every write to one snapshot store runs under the same directory lock, so two sessions can create
  // the store, snapshot and move refs without fighting over git's own config and index locks. The
  // lock is created inside the store, so the store itself may still be missing here: the
  // initialisation below is what turns the directory into a repository, not the lock.
  await withDirectoryLock(dir, async () => {
    if (await pathKind(dir) === null || await pathKind(join(dir, 'HEAD')) === null) {
      await mkdir(dirname(dir), { recursive: true })
      await runGit(['init', '--bare', '-q', toSlash(dir)], { cwd: dirname(dir) })
    }
    // A store an interrupted first build left half configured is completed here, but a setting that is
    // already right is not written again: rewriting it is what would run into a leftover
    // `config.lock` and turn a perfectly good store into one that cannot be opened.
    const bare = ['--git-dir=' + toSlash(dir)]
    // One command reads every required setting. The per-key fallback stays for a config file the batch
    // call cannot shape plainly (a record that is not "key\nvalue" with no NUL inside it); a normal store
    // never pays for it.
    let currentConfig = await readRequiredConfig(dir)
    if (currentConfig === null) {
      currentConfig = new Map()
      for (const [key] of REQUIRED_CONFIG) currentConfig.set(key, await readGitConfig(dir, key))
    }
    for (const [key, value] of REQUIRED_CONFIG) {
      if (currentConfig.get(key) === value) continue
      try {
        await runGit([...bare, 'config', key, value])
      } catch (error) {
        throw new Error(`快照库 ${dir} 的 ${key} 没能写成 ${value}（${reasonOf(error)}）。`
          + `如果是上一次的 git 进程被强杀留下了 ${join(dir, 'config.lock')}，先确认没有 git 进程还在动这个库，`
          + '再人工删掉那个 lock 文件后重试；这个库是插件自己的，不涉及用户仓库')
      }
    }
    await mkdir(join(dir, 'info'), { recursive: true })
    await writeAttributesIfChanged(dir)
  })
  return dir
}

/**
 * Read one setting of the private store, or null when it is not set.
 * @param gitDir - bare snapshot repository
 * @param key - configuration key
 * @returns the value, or null
 */
async function readGitConfig(gitDir, key) {
  const outcome = await runGit(
    ['--git-dir=' + toSlash(gitDir), 'config', '--local', '--get', key],
    { allowExitCodes: [0, 1] }
  )
  const text = String(outcome.stdout ?? '').trim()
  return text === '' ? null : text
}

/** Escape one configuration key for the anchored batch pattern. */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Read every required setting of the private store with one git process.
 *
 * The output of `config --local -z --get-regexp` is NUL terminated with a newline between the key and
 * its value; a value may itself contain newlines, and a multi-valued key repeats its record. The last
 * record of a key wins, exactly like `git config --get` reads it. A record that does not have that shape
 * makes the whole answer null: the caller then reads the keys one by one, so an unusual config file is
 * never misread and a missing store still works.
 * @param gitDir - bare snapshot repository
 * @returns {Promise<Map<string, string>|null>} the settings, or null when the batch output is not plain
 */
async function readRequiredConfig(gitDir) {
  const keys = REQUIRED_CONFIG.map(([key]) => key)
  const pattern = `^(${keys.map(escapeRegExp).join('|')})$`
  const outcome = await runGit(
    ['--git-dir=' + toSlash(gitDir), 'config', '--local', '-z', '--get-regexp', pattern],
    { allowExitCodes: [0, 1] }
  )
  // Exit code 1 with nothing on stdout is the plain "no matching setting".
  if (outcome.code !== 0 && String(outcome.stdout ?? '') === '') return new Map()
  const known = new Set(keys)
  const values = new Map()
  for (const record of String(outcome.stdout ?? '').split('\0')) {
    if (record === '') continue
    const cut = record.indexOf('\n')
    if (cut <= 0) return null
    const key = record.slice(0, cut)
    if (!known.has(key)) continue
    // The single-key read always compared a trimmed value; a trailing blank in the stored setting must
    // not make a perfectly correct store look wrong and trigger a config write (and its lock).
    values.set(key, record.slice(cut + 1).trim())
  }
  return values
}

/**
 * Make the store's `info/attributes` file carry exactly the expected lines, without rewriting it when
 * it already does: a redundant write turns into a redundant fsync on every start.
 *
 * `lstat` is used on purpose instead of the exported `pathKind`: pathKind follows a link, and this file
 * must never be read through one. Only an ordinary file whose size already matches is read for the
 * comparison; a link or any other entry is replaced by the atomic write, never followed, so this can
 * never change a file outside the private store. A file that disappears between the type read and the
 * content read is rebuilt exactly like a missing one.
 * @param gitDir - bare snapshot repository
 * @returns {Promise<void>}
 */
async function writeAttributesIfChanged(gitDir) {
  const target = join(gitDir, 'info', 'attributes')
  const expected = `${ATTRIBUTE_LINES.join('\n')}\n`
  let info = null
  try {
    info = await lstat(target)
  } catch (error) {
    if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) throw error
  }
  if (info !== null && info.isFile() && info.size === Buffer.byteLength(expected, 'utf8')) {
    let current = null
    try {
      current = await readFile(target, 'utf8')
    } catch (error) {
      if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) throw error
    }
    if (current === expected) return
  }
  await writeTextAtomic(target, expected, 'utf8')
}

/**
 * Whether one named path is really in the work tree, as far as the file system will say.
 *
 * A name that is not there is not the same answer as a name nobody could read: only the two file
 * system errors that mean "nothing at this name" are read as absence, and everything else comes back
 * as unknown so the caller can refuse to treat it as absence.
 *
 * `lstat` is deliberate: a link is an entry of the work tree in its own right, so it counts as a file
 * whether or not anything sits behind it, and a directory is recognised without reading into it.
 * @param workTree - work-tree root
 * @param entry - work-tree relative path, file or directory
 * @param probe - `lstat` by default; the test-only replacement for it
 * @returns `{ state: 'present' | 'missing' | 'unknown', kind, reason }`; `kind` is `'file'` (a regular
 *   file or a link) or `'directory'` when present, `reason` says why a read failed
 */
async function entryPresence(workTree, entry, probe = lstat) {
  try {
    const info = await probe(join(workTree, entry))
    return { state: 'present', kind: info?.isDirectory?.() === true ? 'directory' : 'file', reason: null }
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { state: 'missing', kind: null, reason: null }
    }
    return { state: 'unknown', kind: null, reason: reasonOf(error) }
  }
}

/**
 * Name of the vcs a snapshot call belongs to, for the calls that were not given it.
 *
 * `snapshotOptions` picks `'none'` exactly for the workspaces whose vcs is P4, so the ignore rules are
 * already a reliable answer when a caller passes neither.
 * @param vcs - the vcs the caller named, or nothing
 * @param ignoreRules - rule set of the call (`'git'` or `'none'`)
 * @returns `'p4'` or `'git'`
 */
function vcsNameOf(vcs, ignoreRules) {
  if (vcs === 'p4' || vcs === 'git') return vcs
  return ignoreRules === 'none' ? 'p4' : 'git'
}

/** What a person has to check before the same snapshot can work, per vcs. */
function emptySnapshotAdvice(vcs) {
  const p4 = 'P4 工作区先确认这些文件已经 p4 sync、已经 p4 edit（或在未完成的 changelist 里），'
    + '并且确实在这个工作区里；修好之后重新取基线或重跑这个动作'
  const git = 'git 工作区先确认这些文件没有被 .gitignore、.git/info/exclude 忽略掉，也没有落在仓库外面；'
    + '修好之后重新取基线或重跑这个动作'
  if (vcs === 'p4') return p4
  if (vcs === 'git') return git
  return `${p4}；${git}`
}

/**
 * The canonical id of an empty tree for a standard object format, or null for an unknown one.
 * Git addresses an object by its header ("tree 0\0") plus its content, so the empty tree always has
 * this fixed id per algorithm. Only the two standard formats the snapshot store can be created with are
 * answered; any other id shape returns null and the caller keeps the listing check.
 * @param tree - tree id printed by `write-tree`
 * @returns the empty-tree id, or null when the format is not a standard SHA-1 / SHA-256 one
 */
function emptyTreeOidOf(tree) {
  const text = String(tree ?? '').trim()
  if (/^[0-9a-f]{40}$/.test(text)) return createHash('sha1').update('tree 0\0', 'utf8').digest('hex')
  if (/^[0-9a-f]{64}$/.test(text)) return createHash('sha256').update('tree 0\0', 'utf8').digest('hex')
  return null
}

/**
 * The verdict on a snapshot tree that came out empty.
 *
 * An empty tree is a normal answer for a range whose paths are all still missing: a baseline of a
 * Slice whose files do not exist yet really is empty, and a range whose last file was deleted is
 * empty too. An empty tree for a range that names one exact **file** which is on disk is a
 * contradiction instead - the snapshot lost the content that is there, and comparing it with another
 * snapshot would report "nothing changed" for work that exists. Only an exact file is a candidate:
 * git stores no directory of its own, so a directory name (a deleted file's parent shell, a folder
 * that was made ahead of time, a parent that only holds module directories) proves nothing either way.
 *
 * Two kinds of name are not candidates even when they are files: the ones the staging reported as
 * ignored (an ignore rule skipped them on purpose, so nothing was lost) and the ones below a protected
 * module directory (that content never belongs in a product snapshot).
 * @param options - `{ gitDir, workTree, tree, sliceId, message, vcs, ignoreRules, paths, literalPaths,
 *   ignored, excludes, probeEntry }`; `message` names the snapshot being taken, `ignored` is what the
 *   staging skipped - the reported range entries and the names the product repository's own ignore rules
 *   removed from the enumeration alike, because both are explained by a rule - `excludes` are the work-tree
 *   relative module directories that stay out of every snapshot, and `probeEntry` is the test-only
 *   replacement for `lstat`
 * @returns {Promise<{ emptyNote: string | null }>} the note to show when the empty tree is expected
 * @throws when an exact file is on disk and the tree is still empty, or when whether such a name is a
 *   file cannot be read at all
 */
async function snapshotContentOf({
  gitDir, workTree, tree, sliceId, message, vcs, ignoreRules = 'git', paths, literalPaths = false,
  ignored = [], excludes = [], probeEntry = null
}) {
  const entries = normalizePaths(paths, { literalPaths })
  if (entries.length === 0) return { emptyNote: null }
  // A tree id is fully determined by its content, so the canonical empty-tree id answers "is it empty"
  // without a second git process reading the object. An id in an unknown hash format keeps the old
  // listing check: the object store is never trusted to a guess about its hash algorithm.
  const emptyTree = emptyTreeOidOf(tree)
  if (emptyTree === null) {
    const listed = await runGit(
      [...snapshotArgs(gitDir, workTree), 'ls-tree', '-z', '--full-tree', tree],
      { cwd: workTree }
    )
    if (splitNul(listed.stdout).length > 0) return { emptyNote: null }
  } else if (String(tree).trim() !== emptyTree) {
    return { emptyNote: null }
  }
  const guarded = protectedDirsOf(excludes)
  const skippedNames = new Set(ignored.map((item) => stripTrailingSlashes(String(item))))
  const probe = probeEntry === null || probeEntry === undefined ? lstat : probeEntry
  const candidates = []
  const unknown = []
  for (const entry of entries) {
    // Explained by the staging or by the exclusion list: nothing was lost, so the name is not a
    // candidate at all - not even when its presence cannot be read, which these names never need.
    if (skippedNames.has(stripTrailingSlashes(entry))) continue
    if (guarded.length > 0 && coversProtected(entry, guarded) !== null) continue
    const presence = await entryPresence(workTree, entry, probe)
    if (presence.state === 'unknown') {
      unknown.push({ path: entry, reason: presence.reason })
      continue
    }
    if (presence.state === 'present' && presence.kind === 'file') candidates.push(entry)
  }
  const name = vcsNameOf(vcs, ignoreRules)
  const skipped = ignored.length > 0
    ? `\n被忽略规则跳过、没有进快照的路径：${listedPaths(ignored, 8)}。`
    : ''
  const counts = `范围里点名了 ${entries.length} 个路径，快照树（${tree}）里有 0 个条目`
  if (candidates.length > 0) {
    throw new Error(`${sliceId} 的快照「${String(message)}」对不上（vcs：${name}）：${counts}，`
      + `但磁盘上确实有其中 ${candidates.length} 个点名的文件。`
      + '这说明取快照的时候这些文件的内容没有进快照，继续拿它和另一份快照比只会得出「没有改动」；'
      + '这次直接停下，没有提交、没有写引用，也没有往下走。'
      + `\n磁盘上有、却没有进快照的文件：${listedPaths(candidates, 5)}。${skipped}`
      + `\n处置：${emptySnapshotAdvice(name)}。`)
  }
  if (unknown.length > 0) {
    throw new Error(`${sliceId} 的快照「${String(message)}」是空的（vcs：${name}）：${counts}，`
      + `而有点名的路径连在不在磁盘上都没读出来（${unknown[0].path}：${unknown[0].reason}），`
      + '无法确认它是普通文件还是目录。'
      + '读不出来不能当作「这些文件还没创建」放行：万一它其实是文件，这份空快照就会把有改动说成没有改动；'
      + '这次直接停下，没有提交、没有写引用，也没有往下走。'
      + `\n读不出来的路径：${listedPaths(unknown.map((item) => item.path), 5)}。${skipped}`
      + '\n处置：先修好这些路径的可读性（权限、网络盘、盘符映射），再重新取基线或重跑这个动作。')
  }
  return {
    emptyNote: `本次快照为空：范围里的 ${entries.length} 个路径（${listedPaths(entries, 5)}）在工作区里没有一个是普通文件，`
      + '快照树里没有条目。绿地 Slice 的基线、删掉范围内最后一个文件之后、以及只含空目录或只含被忽略 / '
      + '被排除内容的范围本来就是这样；如果这些文件应该已经存在，先确认它们真的写进了这个工作区。'
  }
}

/**
 * Stage the range, write its tree and judge it - everything a snapshot does except the commit.
 *
 * This is the one place the range is judged, so a read-only preflight and the snapshot that follows it
 * can never disagree about which range is refused: both go through here.
 * @param options - `{ dir, root, indexFile, sliceId, startsAt, paths, ignoreRules, literalPaths,
 *   exactFilesOnly, excludes, message, vcs, probeEntry, onExactEntryRead }`; the names mean what they
 *   mean on `snapshotCommit`, and `indexFile` is the private index of this call
 * @returns {Promise<{ env: object, tree: string, ignored: string[], emptyNote: string | null }>};
 *   `env` carries the index of the staged tree, so the caller can commit it without staging again
 * @throws when the tree is empty although the range names an exact file that is on disk
 */
async function stagedSnapshot({
  dir, root, indexFile, sliceId, startsAt, paths, ignoreRules, literalPaths, exactFilesOnly, excludes,
  message, vcs, probeEntry, onExactEntryRead = null
}) {
  const { env, staged } = await stageFromBase({
    dir, root, indexFile, startsAt, paths, ignoreRules, literalPaths, exactFilesOnly, excludes, onExactEntryRead
  })
  const tree = await writeTree(dir, root, env)
  // Before any commit exists: a snapshot that lost the content of its range must not become an object
  // anyone can point at. A name the product repository's own ignore rules skipped belongs on that list of
  // "explained" names as much as one this store's rules matched, or a range that is empty on purpose would
  // be refused as a range that lost a file.
  const { emptyNote } = await snapshotContentOf({
    gitDir: dir, workTree: root, tree, sliceId, message, vcs, ignoreRules, paths, literalPaths,
    ignored: [...staged.ignored, ...staged.productIgnored], excludes, probeEntry
  })
  return { env, tree, ignored: staged.ignored, emptyNote }
}

/**
 * Commit the current content of `paths` as one snapshot. Every call rebuilds the slice index from a
 * fixed starting point, so the result depends only on the arguments: a baseline starts from an empty
 * tree, a check snapshot starts from the baseline tree. Files outside `paths` therefore keep exactly
 * their baseline content and can never show up as changed in the patch.
 * @param options - `{ gitDir, workTree, sliceId, paths, parent, base, message, ignoreRules, excludes,
 *   vcs, probeEntry }`; `parent` is the commit this snapshot follows, `base` (required when `parent`
 *   is given) is the slice baseline, `ignoreRules` is passed to `stagePaths` (default `'git'`),
 *   `excludes` are the work-tree relative module directories that must stay out of the snapshot,
 *   `vcs` names the workspace vcs for a failure message (`'p4'` / `'git'`), and `probeEntry` is the
 *   test-only replacement for `lstat`
 * @returns {Promise<{ commit: string, tree: string, ignored: string[], emptyNote: string | null }>};
 *   `emptyNote` explains an empty tree that the range really justifies (none of its names is a file
 *   the snapshot should have kept), and the promise rejects when the tree is empty although the range
 *   names an exact file that is on disk
 * @remarks With the default ignore rules the work tree has to be a git repository: the user's own
 *   index is read to find files the user tracks even though `.gitignore` matches them.
 */
export async function snapshotCommit({
  gitDir, workTree, sliceId, paths, parent, base, message, ignoreRules = 'git', excludes = [], vcs,
  probeEntry = null, onLockWarning
} = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const root = requireText(workTree, 'workTree')
  const followed = parent !== undefined && parent !== null && parent !== ''
  const start = followed ? requireText(base, 'base') : '--empty'
  const label = message ?? 'snapshot'
  return withDirectoryLock(dir, () => withFreshIndex(dir, sliceId, async (indexFile) => {
    const { env, tree, ignored, emptyNote } = await stagedSnapshot({
      dir, root, indexFile, sliceId, startsAt: start, paths, ignoreRules, excludes, message: label, vcs,
      probeEntry
    })
    const commit = await commitTree(dir, root, env, tree, parent, label)
    return { commit, tree, ignored, emptyNote }
  }), { onLockWarning })
}

/**
 * Judge a range exactly like `snapshotCommit` would, without creating a commit and without moving any
 * ref or touching `module.json`.
 *
 * A caller that has to do something irreversible between "this range is good" and "the baseline
 * exists" - `design-confirm` creates a P4 changelist there - uses this first: a range the empty-tree
 * gate refuses must be refused before that irreversible step, not after it. The private snapshot index
 * is written (that is how a range is read at all), everything else is left alone.
 * @param options - `{ gitDir, workTree, sliceId, paths, parent, base, message, ignoreRules, excludes,
 *   vcs, probeEntry, onLockWarning }`; every field means what it means on `snapshotCommit`
 * @returns {Promise<{ tree: string, ignored: string[], emptyNote: string | null }>}
 * @throws the same error `snapshotCommit` would throw for this range
 */
export async function preflightSnapshot({
  gitDir, workTree, sliceId, paths, parent, base, message, ignoreRules = 'git', excludes = [], vcs,
  probeEntry = null, onLockWarning
} = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const root = requireText(workTree, 'workTree')
  const followed = parent !== undefined && parent !== null && parent !== ''
  const start = followed ? requireText(base, 'base') : '--empty'
  return withDirectoryLock(dir, () => withFreshIndex(dir, sliceId, async (indexFile) => {
    const { tree, ignored, emptyNote } = await stagedSnapshot({
      dir, root, indexFile, sliceId, startsAt: start, paths, ignoreRules, excludes,
      message: message ?? 'snapshot', vcs, probeEntry
    })
    return { tree, ignored, emptyNote }
  }), { onLockWarning })
}

/**
 * Commit the content of `paths` on top of an existing base without moving that base.
 * @param options - `{ gitDir, workTree, sliceId, base, paths, message, ignoreRules, excludes, vcs,
 *   probeEntry }`; `vcs` and `probeEntry` mean what they mean for `snapshotCommit`
 * @returns {Promise<{ commit: string, tree: string, ignored: string[], emptyNote: string | null }>}
 * @throws when the tree is empty although the range names an exact file that is on disk
 * @remarks With the default ignore rules the work tree has to be a git repository: the user's own
 *   index is read to find files the user tracks even though `.gitignore` matches them.
 */
export async function extendBase({
  gitDir, workTree, sliceId, base, paths, message, ignoreRules = 'git', excludes = [], vcs,
  probeEntry = null
} = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const root = requireText(workTree, 'workTree')
  const parent = requireText(base, 'base')
  const label = message ?? 'extend base'
  return withDirectoryLock(dir, () => withFreshIndex(dir, sliceId, async (indexFile) => {
    const { env, tree, ignored, emptyNote } = await stagedSnapshot({
      dir, root, indexFile, sliceId, startsAt: parent, paths, ignoreRules, excludes, message: label, vcs,
      probeEntry
    })
    const commit = await commitTree(dir, root, env, tree, parent, label)
    return { commit, tree, ignored, emptyNote }
  }))
}

/**
 * Snapshot range and ignore rules of one workspace, so every caller snapshots the same thing.
 *
 * A git workspace snapshots the listed paths under the user's own ignore rules. A P4 workspace
 * snapshots the whole range without ignore rules, together with the `.meta` companion of every file
 * and folder it names: P4 keeps a companion for each entry, and a snapshot that left them out would
 * report a change the check cannot see.
 *
 * A caller that is about to **restore** those paths passes `includeMetaCompanions: false`. Adding a
 * companion nobody changed turns the restore list into a set of files this Slice does not own, and
 * putting one back would undo a deletion the patch never described. A companion that really did
 * change is part of the tree difference by itself, so nothing is lost by leaving it out.
 * @param workspace - workspace record of the module (`{ vcs }` is what matters)
 * @param paths - paths of the range, workspace-relative
 * @param options - `{ includeMetaCompanions, excludes }`; `excludes` are the work-tree relative module
 *   directories that must stay out of every snapshot of this workspace
 * @returns `{ paths, ignoreRules, excludes }` to spread into `snapshotCommit`, `currentTree` or
 *   `extendBase`
 */
export function snapshotOptions(workspace, paths, { includeMetaCompanions = true, excludes = [] } = {}) {
  const list = Array.isArray(paths) ? paths : []
  const guarded = (Array.isArray(excludes) ? excludes : [])
    .filter((item) => typeof item === 'string' && item !== '')
  if (workspace === null || workspace === undefined || workspace.vcs !== 'p4') {
    return { paths: list, ignoreRules: 'git', excludes: guarded }
  }
  // A P4 workspace has no ignore rules to read, so the module directories cannot be found that way; the
  // caller names them, and `stagePaths` keeps each one out of the private index while the rest of the
  // range enters untouched.
  return {
    paths: includeMetaCompanions ? withMetaCompanions(list) : list,
    ignoreRules: 'none',
    excludes: guarded
  }
}

/**
 * Range and rules for the tree a failed revert is restored from.
 *
 * The check and its comparisons keep using `snapshotOptions` unchanged: a P4 range carries its `.meta`
 * companions. The restore tree is a different question. It holds the bytes that have to be put back
 * after a half-written reverse apply, so it must contain **exactly** the files the verified tree
 * difference named, and it must contain them whatever the user's ignore rules say at this moment:
 * a `.gitignore` entry added after the check cannot be allowed to decide that a file this patch owns
 * has no pre-revert content. Hence no ignore rules, no added companions, and literal paths.
 *
 * `exactFilesOnly` is part of that promise: the restore list names exact files, so a name that now
 * holds a directory may not be expanded into its subtree - that is how unrelated, deliberately
 * ignored files would end up in the snapshot store.
 * @param workspace - workspace record of the module
 * @param paths - the verified tree difference, workspace-relative
 * @returns `{ paths, ignoreRules, literalPaths, exactFilesOnly }` to spread into `currentTree`
 */
export function restoreSnapshotOptions(workspace, paths) {
  const base = snapshotOptions(workspace, paths, { includeMetaCompanions: false })
  return {
    paths: base.paths, ignoreRules: 'none', literalPaths: true, exactFilesOnly: true, excludes: []
  }
}

/**
 * Tree of the current work-tree content of `paths`, without creating a commit. Rebuilds the slice
 * index from `base` exactly like a check snapshot does, so the result is directly comparable with
 * the last check snapshot tree.
 * @param options - `{ gitDir, workTree, sliceId, paths, base, ignoreRules, literalPaths, exactFilesOnly,
 *   excludes, vcs, message, probeEntry, onEmptyNote, onExactEntryRead }`; `base` is the slice baseline
 *   commit, `ignoreRules` is passed to `stagePaths` (default `'git'`), `literalPaths` keeps paths git
 *   produced verbatim instead of trimming them, `exactFilesOnly` treats every path as one exact file
 *   identity that may not be expanded into a directory subtree, `excludes` are the work-tree relative
 *   module directories that must stay out of the tree, `vcs` and `message` are used by the failure
 *   message, `probeEntry` is the test-only replacement for `lstat`, `onEmptyNote` receives the note of
 *   an empty tree whose paths are all still missing (a tree id cannot carry one), and
 *   `onExactEntryRead` is the test-only hook of `planExactEntry` (it is awaited between the type read
 *   and the content read of one name, so a test can put a file-system change into exactly that window;
 *   production callers pass nothing)
 * @returns {Promise<string>} tree id
 * @throws when the tree is empty although the range names an exact file that is on disk
 * @remarks With the default ignore rules the work tree has to be a git repository: the user's own
 *   index is read to find files the user tracks even though `.gitignore` matches them.
 */
export async function currentTree({
  gitDir, workTree, sliceId, paths, base, ignoreRules = 'git', literalPaths = false, exactFilesOnly = false,
  excludes = [], vcs, message = '当前工作区快照', probeEntry = null, onEmptyNote = null,
  onExactEntryRead = null
} = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const root = requireText(workTree, 'workTree')
  const baseline = requireText(base, 'base')
  return withDirectoryLock(dir, () => withFreshIndex(dir, sliceId, async (indexFile) => {
    const { tree, emptyNote } = await stagedSnapshot({
      dir,
      root,
      indexFile,
      sliceId,
      startsAt: baseline,
      paths,
      ignoreRules,
      literalPaths,
      exactFilesOnly,
      excludes,
      onExactEntryRead,
      message,
      vcs,
      probeEntry
    })
    if (emptyNote !== null && typeof onEmptyNote === 'function') onEmptyNote(emptyNote)
    return tree
  }))
}

/**
 * Tree id of a commit.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id, ref, or anything `rev-parse` understands
 * @returns {Promise<string>} tree id
 */
export async function treeOf(gitDir, commit) {
  const dir = requireText(gitDir, 'gitDir')
  const revision = requireText(commit, 'commit')
  const { stdout } = await runGit(
    [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir), 'rev-parse', revision + '^{tree}']
  )
  return String(stdout).trim()
}

/**
 * Path of the private lock file git uses while it rewrites one ref. Only a ref below this store may
 * be named, so a caller can never point this at the user's repository.
 * @param gitDir - bare snapshot repository
 * @param ref - full ref name, e.g. `refs/slices/<id>/base`
 * @returns absolute path of git's own lock file for that ref
 */
function refLockPathOf(gitDir, ref) {
  const parts = String(ref).split('/')
  if (parts[0] !== 'refs' || parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('ref 必须是本快照库里的完整名字：' + String(ref))
  }
  return `${join(gitDir, ...parts)}.lock`
}

/**
 * Point a ref inside the snapshot repository at a commit, by that name.
 *
 * The name is published as itself: if it happens to be a symbolic ref right now, the link is replaced by a
 * direct ref of that name instead of the write going through to whatever it points at, so publishing one
 * Slice's anchor can never move another Slice's.
 *
 * A git child process killed while it rewrote this ref leaves the ref's own lock file behind, and git
 * then refuses to write that ref again. This function **does not delete git's lock files**: a Node
 * process that died says nothing about the git process it started, so a lock still held by a living
 * child looks exactly like a leftover one, and removing it would let two git processes write the same
 * ref. Instead it waits a bounded number of times for git to let go, and then reports the exact private
 * path to look at and what a person has to confirm before removing it.
 * @param gitDir - bare snapshot repository
 * @param ref - full ref name, e.g. `refs/slices/<id>/base`
 * @param commit - commit id
 * @returns `{ warning }` — null, or a Chinese note saying git needed a moment before it wrote the ref
 * @throws when git still refuses after the bounded wait, with the private lock path and the steps
 */
export async function setRef(gitDir, ref, commit) {
  const dir = requireText(gitDir, 'gitDir')
  const name = requireText(ref, 'ref')
  const revision = requireText(commit, 'commit')
  const lockPath = refLockPathOf(dir, name)
  let warning = null
  await withDirectoryLock(dir, async () => {
    // `--no-deref` is what makes this a publication of *this* name: without it, a name that is currently a
    // symbolic ref is followed, so the write would land on the ref it points at - another Slice's ref, which
    // nobody asked to publish - and the link itself would stay behind. With it, the name ends up as a direct
    // ref of its own pointing at the commit just published.
    const args = [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir), 'update-ref', '--no-deref', name, revision]
    let lastStderr = ''
    let lastCode = null
    for (let attempt = 0; attempt < REF_ATTEMPTS; attempt += 1) {
      // The command line and git's own stderr are kept apart on purpose: the argument list contains the
      // repository path and the ref name, and matching on the whole message is how a path that merely
      // contains the word "lock" used to look like a lock conflict.
      const outcome = await runGit(args, { allowExitCodes: [0, 1, 2, 128, 129] })
      if (outcome.code === 0) {
        if (attempt > 0) warning = `快照引用 ${name} 第一次写的时候 Git 说这个引用被锁着，等了一下之后写好了`
        return
      }
      lastStderr = String(outcome.stderr ?? '').trim()
      lastCode = outcome.code
      if (!isRefLockConflict(lastStderr, lockPath)) {
        const state = refLockState(lastStderr, lockPath)
        // A permission problem is its own answer, and it must not be dressed up as a lock somebody can
        // clear: waiting will never fix it and the person needs to see git's own words.
        const hint = state === 'permission'
          ? '；这是权限问题（不是锁），先看这个快照库目录和文件的属主/权限，不要删 lock 文件'
          : ''
        throw new Error(`快照引用 ${name} 没能写进去（git 退出码 ${outcome.code}）：${lastStderr === '' ? 'git 没有给出原因' : lastStderr}${hint}`)
      }
      // No sleep after the last attempt: there is nothing left to wait for.
      if (attempt < REF_ATTEMPTS - 1) await sleepMs(REF_RETRY_MS * (attempt + 1))
    }
    const lockKind = await pathKind(lockPath)
    throw new Error(`快照引用 ${name} 写不进去：Git 一直说这个引用被锁着（git 退出码 ${lastCode}）：${lastStderr}`
      + (lockKind === 'file'
        ? `。锁文件是 ${lockPath}。它可能是上一次被杀掉的 git 进程留下的，也可能那个进程还活着。`
        : `。按 Git 的说法应该有一个 ${lockPath}，但现在已经看不到了，可能换个时机重试就好。`)
      + '先确认没有 git 进程还在动这个库（它属于插件，不是用户仓库），确认之后再人工删掉上面那个 lock 文件重试；'
      + '插件不会自己删它，因为分不清是残留还是别人正握着')
  })
  return { warning }
}

/**
 * What git's own error output says about the lock file of this one ref.
 *
 * Only two answers justify waiting: the target `.lock` already exists (somebody else is writing that ref
 * right now), or it cannot be created because another process holds it. Everything else - a ref name that
 * conflicts with an existing ref or directory, a bad name, a permission problem, a missing object - is a
 * settled answer, and waiting would only delay the same message while looking like a lock problem.
 * @param stderr - git's stderr, without the argument list
 * @param lockPath - the lock file git would create for that ref
 * @returns `'occupied'`, `'busy'`, `'permission'` or `'other'`
 */
function refLockState(stderr, lockPath) {
  const text = String(stderr ?? '')
  if (text === '') return 'other'
  // git prints paths with forward slashes on every platform, and the caller's path may use backslashes:
  // both sides are normalised before they are compared.
  const lower = text.toLowerCase().split(String.fromCharCode(92)).join('/')
  const namesTarget = lower.includes(String(lockPath).toLowerCase().split(String.fromCharCode(92)).join('/'))
  if (!namesTarget) return 'other'
  // "File exists" is a lock file somebody left; "Is a directory" is something at the lock path, which on a
  // store being cleaned up can still be in the middle of going away. Both justify a short wait; after the
  // last attempt the message says the path is occupied and names it.
  if (/file exists/i.test(text) || /已经存在/i.test(text) || /is a directory/i.test(text) || /是一个目录/i.test(text)) {
    return 'occupied'
  }
  if (/permission denied|access is denied|拒绝访问/i.test(text)) return 'busy'
  return 'other'
}

/**
 * Whether this really is a temporary ref-lock conflict: the target lock file is there, or the system says
 * it is momentarily unusable.
 * @param stderr - git's stderr
 * @param lockPath - the lock file git would create
 * @returns true when waiting could help
 */
function isRefLockConflict(stderr, lockPath) {
  const state = refLockState(stderr, lockPath)
  return state === 'occupied' || state === 'busy'
}

/**
 * Wait a while without holding anything else.
 * @param ms - milliseconds
 */
function sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Raw patch text between two snapshots. Decoded as latin1 so every byte of the stored content
 * (CRLF, GBK, binary) survives the round trip unchanged.
 * @param gitDir - bare snapshot repository
 * @param from - commit id of the old side
 * @param to - commit id of the new side
 * @param options - `{ functionContext }`; true adds `--function-context` so every hunk carries the
 *   whole function it changes
 * @returns {Promise<string>} patch text
 */
export async function diffCommits(gitDir, from, to, options = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const older = requireText(from, 'from')
  const newer = requireText(to, 'to')
  const extra = options?.functionContext === true ? ['--function-context'] : []
  const { stdout } = await runGit([
    ...SNAPSHOT_CONFIG_ARGS,
    '--git-dir=' + toSlash(dir),
    'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative',
    '--binary', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
    ...extra,
    older, newer
  ], { encoding: 'latin1' })
  return String(stdout)
}

/**
 * Whitespace check for the same pair of snapshots.
 * @param gitDir - bare snapshot repository
 * @param from - commit id of the old side
 * @param to - commit id of the new side
 * @returns {Promise<{ ok: boolean, output: string }>} `ok` is true when git reported nothing
 */
export async function diffCheck(gitDir, from, to) {
  const dir = requireText(gitDir, 'gitDir')
  const older = requireText(from, 'from')
  const newer = requireText(to, 'to')
  const outcome = await runGit([
    ...SNAPSHOT_CONFIG_ARGS,
    '--git-dir=' + toSlash(dir),
    'diff', '--check', older, newer
  ], { allowExitCodes: [0, 1, 2] })
  return {
    ok: outcome.code === 0,
    output: (String(outcome.stdout ?? '') + String(outcome.stderr ?? '')).trim()
  }
}

/**
 * Changed and untracked paths of the user's work tree. Read-only: `--no-optional-locks` stops git
 * from refreshing the user's index as a side effect.
 * @param workTree - work-tree root of the user repository
 * @returns {Promise<string[]>} work-tree relative paths
 */
export async function workspaceStatus(workTree) {
  const root = requireText(workTree, 'workTree')
  const { stdout } = await runGit(
    ['--no-optional-locks', '-C', toSlash(root), 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { cwd: root }
  )
  const entries = String(stdout ?? '').split('\0')
  const paths = []
  let skipNext = false
  for (const entry of entries) {
    if (entry === '') continue
    if (skipNext) {
      // A rename/copy record is followed by the original path; only the current path is useful.
      skipNext = false
      continue
    }
    const status = entry.slice(0, 2)
    paths.push(entry.slice(3))
    if (status.startsWith('R') || status.startsWith('C')) skipNext = true
  }
  return paths
}

/**
 * Check whether a patch can be reversed on the user's work tree, i.e. whether it describes exactly
 * the change that is currently there. Read-only (`--check` never writes).
 * @param workTree - work-tree root of the user repository
 * @param patchPath - patch file path
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function applyCheckReverse(workTree, patchPath) {
  const root = requireText(workTree, 'workTree')
  const file = requireText(patchPath, 'patchPath')
  // The patch was taken with `core.autocrlf=false`, so the reversal has to match with the same rule.
  const outcome = await runGit(
    ['-c', 'core.autocrlf=false', 'apply', '--check', '--reverse', '--whitespace=nowarn', toSlash(file)],
    { cwd: root, allowExitCodes: [0, 1] }
  )
  return {
    ok: outcome.code === 0,
    output: (String(outcome.stdout ?? '') + String(outcome.stderr ?? '')).trim()
  }
}

/**
 * Changed paths between two snapshots, with the kind of change.
 * @param gitDir - bare snapshot repository
 * @param from - commit id of the old side
 * @param to - commit id of the new side
 * @returns `[{ status, path }]`; `status` is `A`, `M` or `D` (renames are reported as a delete plus
 *   an add, so one path never needs two records)
 */
export async function changedFiles(gitDir, from, to) {
  const dir = requireText(gitDir, 'gitDir')
  const older = requireText(from, 'from')
  const newer = requireText(to, 'to')
  const { stdout } = await runGit([
    ...SNAPSHOT_CONFIG_ARGS,
    '--git-dir=' + toSlash(dir),
    'diff', '--name-status', '-z', '--no-renames', '--no-color', '--no-ext-diff',
    older, newer
  ])
  const tokens = splitNul(stdout)
  const result = []
  let status = null
  for (const token of tokens) {
    if (status === null) {
      const letter = String(token).trim()
      if (/^[A-Z][0-9]*$/.test(letter)) status = letter.charAt(0)
      continue
    }
    result.push({ status, path: String(token) })
    status = null
  }
  return result
}

/**
 * Whether a ref name can be asked about as one exact name. Every name this module writes is built from a
 * Slice id, so anything else - a pattern, a name with `.` or `..` segments, a name git itself would refuse -
 * is an unusable parameter rather than a ref that is absent.
 * @param name - full ref name
 * @returns true when the name is a plain `refs/...` name of whole segments
 */
function isWholeRefName(name) {
  if (!/^refs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(name)) return false
  return name.split('/').every((part, index) => (
    part !== '' && (index === 0 || (part !== '.' && part !== '..' && !part.endsWith('.lock')))
  ))
}

/**
 * Whether one ref is really not in the store, asked as a question about that exact name only.
 *
 * `show-ref --verify` answering anything but a single complete id already says "the ref did not answer", and
 * that is not the same as "the ref is not there": a loose ref whose file was damaged makes git warn on stderr
 * and skip it, a ref whose object is gone fails the look-up, a symbolic ref whose target is gone is skipped in
 * silence, and a store git cannot read fails the command. So the absence only counts after three exact-name
 * answers agree: the listing shows no such name and says nothing, the name is not a symbolic ref, and - where
 * this git offers the question - `show-ref --exists` says the name does not exist. Every doubt comes back as
 * "cannot be verified", because a wrong "absent" is what lets a damaged ref pass for history.
 * @param base - git arguments that already point at the store
 * @param name - full ref name
 * @returns `{ ok, reason }`; `ok:true` means the name is proven not to be a ref of this store
 */
async function refAbsenceProven(base, name) {
  let listed
  try {
    listed = await runGit(
      [...base, 'for-each-ref', '--format=%(refname)', '--', name],
      { allowExitCodes: [0, 1, 128, 129] }
    )
  } catch (error) {
    return { ok: false, reason: `连引用列表都读不出来（${reasonOf(error)}）` }
  }
  if (listed.code !== 0) {
    return { ok: false, reason: stderrOf(listed) || `列引用时 git 退出码 ${listed.code}` }
  }
  const noise = stderrOf(listed)
  if (noise !== '') return { ok: false, reason: noise }
  // The pattern form also lists refs that merely start with this name, so only an exactly equal name counts:
  // `base/child` existing says nothing about `base` and must not be reported as it.
  const names = String(listed.stdout ?? '').split(String.fromCharCode(10))
    .map((line) => line.trim()).filter((line) => line !== '')
  if (names.includes(name)) return { ok: false, reason: `引用 ${name} 在库里，但读不出它指向的对象` }
  // A symbolic ref whose target is gone is a ref of that exact name, and yet the listing above neither shows
  // it nor warns about it: the ref store answers for the name and only the follow-up cannot find anything. So
  // the name is asked about on its own before anything is called absent.
  let link
  try {
    link = await runGit([...base, 'symbolic-ref', '-q', name], { allowExitCodes: [0, 1, 128, 129] })
  } catch (error) {
    return { ok: false, reason: `引用 ${name} 的符号引用探测没跑起来（${reasonOf(error)}）` }
  }
  if (link.code === 0) {
    const target = String(link.stdout ?? '').trim()
    return {
      ok: false,
      reason: `引用 ${name} 是一个符号引用，指向 ${target === '' ? '另一个读不出来的引用' : target}，`
        + '它指的提交读不出来'
    }
  }
  if (link.code !== 1) {
    return { ok: false, reason: `引用 ${name} 的符号引用探测失败（退出码 ${link.code}${stderrOf(link) === '' ? '' : `：${stderrOf(link)}`}）` }
  }
  // The listing and the symbolic probe carry the answer on every git, but neither is a question about
  // existence: what is left is to ask one that has a separate answer for "not there" where git offers it.
  let exists
  try {
    exists = await runGit([...base, 'show-ref', '--exists', name], { allowExitCodes: [0, 1, 2, 128, 129] })
  } catch (error) {
    return { ok: false, reason: `引用 ${name} 的存在探测没跑起来（${reasonOf(error)}）` }
  }
  if (exists.code === 0) return { ok: false, reason: `引用 ${name} 在库里，但解析不出它指向的对象` }
  if (exists.code === 2) return { ok: true, reason: null }
  // A git without `show-ref --exists` cannot be asked that question; there the two exact-name answers above
  // are the evidence, and anything else about this command is an answer this code may not act on.
  const detail = stderrOf(exists)
  if (exists.code === 129 || /unknown option|unrecognized option/i.test(detail)) {
    return { ok: true, reason: null }
  }
  return { ok: false, reason: `引用 ${name} 的存在探测失败（退出码 ${exists.code}${detail === '' ? '' : `：${detail}`}）` }
}

/**
 * The commit one ref of the store points at right now.
 *
 * A ref is the publication anchor of a snapshot: the module stores a commit id next to it, and the two
 * have to agree. Reading the ref is the independent half of that pair - a commit id written into
 * `module.json` can be replaced by hand with any readable commit, but the ref only moves when the store
 * itself published something else.
 *
 * Three outcomes are kept apart, because only one of them may be treated as history: the ref resolves to one
 * complete object id, the ref is confirmed to be absent, or it cannot be read at all. "Cannot be read" covers
 * every shape of "a ref of this exact name is there but answers nothing" - a damaged loose file, an object that
 * is gone, and a symbolic ref whose target does not exist. Whether the id is a commit is decided by whoever
 * compares it with an id that was already proved to be a readable commit (`verifySnapshotCommit`), so an id of
 * the wrong type cannot pass either.
 * @param gitDir - bare snapshot repository
 * @param ref - full ref name, e.g. `refs/slices/<id>/base`
 * @returns `{ ok, commit, reason }`; `ok:true` with `commit:null` means the ref is proven absent
 */
export async function publishedRefCommit(gitDir, ref) {
  const dir = requireText(gitDir, 'gitDir')
  const name = requireText(ref, 'ref')
  const base = [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir)]
  if (!isWholeRefName(name)) {
    return { ok: false, commit: null, reason: `${name} 不是能精确查询的完整引用名；不拿它当有没有发布会话锚的依据` }
  }
  // The exact name, never a pattern: an enumeration that matches by prefix hands back the id of
  // `refs/slices/<id>/base/child` and calls it the published anchor.
  let exact
  try {
    exact = await runGit([...base, 'show-ref', '--verify', '--hash', name], { allowExitCodes: [0, 1, 128, 129] })
  } catch (error) {
    return { ok: false, commit: null, reason: `引用 ${name} 读不出来（${reasonOf(error)}）` }
  }
  if (exact.code === 0) {
    const commit = String(exact.stdout ?? '').trim()
    if (/^[0-9a-f]{40}$/.test(commit)) return { ok: true, commit, reason: null }
    return {
      ok: false,
      commit: null,
      reason: `引用 ${name} 读出来的不是完整的对象 ID（${commit === '' ? '空' : commit}）`
    }
  }
  const proven = await refAbsenceProven(base, name)
  if (proven.ok !== true) {
    return { ok: false, commit: null, reason: `引用 ${name} 读不了，不能当作不存在（${proven.reason}）` }
  }
  return { ok: true, commit: null, reason: null }
}

/**
 * Names of the refs one Slice still has in the store, without touching anything.
 * @param gitDir - bare snapshot repository
 * @param sliceId - Slice id whose refs are listed
 * @returns the full ref names, in git's order
 */
export async function listSliceRefs(gitDir, sliceId) {
  const dir = requireText(gitDir, 'gitDir')
  const id = requireText(sliceId, 'sliceId')
  if (!INDEX_KEY.test(id)) throw new Error(`slice_module：${id} 不是合法的 Slice 编号`)
  const { stdout } = await runGit([
    ...SNAPSHOT_CONFIG_ARGS,
    '--git-dir=' + toSlash(dir),
    'for-each-ref', '--format=%(refname)', `refs/slices/${id}/`
  ])
  return String(stdout ?? '').split(String.fromCharCode(10)).map((line) => line.trim()).filter((line) => line !== '')
}

/**
 * Delete exactly the named refs, under the store lock and idempotently: a ref that is already gone is
 * not an error, so a cleanup that is retried after a partial failure finishes the job. Nothing outside
 * the given list is touched, which is what lets the caller decide the list from a state it has already
 * committed to instead of from a prefix guess.
 *
 * Deleting goes by name and never through it: `--no-deref` is what keeps a symbolic ref from being followed,
 * because following it would delete the target - a ref that is not on this list at all - and leave the link
 * behind pointing at nothing. A name on the list therefore goes away entirely, and every other name of the
 * store stays exactly as it was.
 * @param gitDir - bare snapshot repository
 * @param refs - full ref names to delete
 * @returns `{ deleted, failed }` — `failed` holds `{ ref, reason }` for the ones git refused
 */
export async function deleteRefs(gitDir, refs, { onLockWarning } = {}) {
  const dir = requireText(gitDir, 'gitDir')
  const names = (Array.isArray(refs) ? refs : []).map((item) => String(item)).filter((item) => item !== '')
  const deleted = []
  const failed = []
  if (names.length === 0) return { deleted, failed }
  await withDirectoryLock(dir, async () => {
    for (const ref of names) {
      if (!ref.startsWith('refs/slices/')) {
        failed.push({ ref, reason: '不是这个快照库的 Slice 引用，没有动它' })
        continue
      }
      try {
        const outcome = await runGit([
          ...SNAPSHOT_CONFIG_ARGS,
          '--git-dir=' + toSlash(dir),
          'update-ref', '--no-deref', '-d', ref
        ], { allowExitCodes: [0, 1] })
        if (outcome.code === 0) deleted.push(ref)
        else failed.push({ ref, reason: `git 退出码 ${outcome.code}` })
      } catch (error) {
        failed.push({ ref, reason: reasonOf(error) })
      }
    }
  }, { onLockWarning })
  return { deleted, failed }
}

/**
 * Delete every ref and index file of one Slice from the snapshot store. The commits stay until the
 * garbage collection, so nothing is lost while the call is in flight.
 * @param gitDir - bare snapshot repository
 * @param sliceId - Slice id whose refs go away
 * @returns `{ deleted }` with the ref names that were removed
 */
export async function deleteSliceRefs(gitDir, sliceId) {
  const dir = requireText(gitDir, 'gitDir')
  const id = requireText(sliceId, 'sliceId')
  if (!INDEX_KEY.test(id)) throw new Error(`slice_module：${id} 不是合法的 Slice 编号`)
  return withDirectoryLock(dir, async () => {
    const { stdout } = await runGit([
      ...SNAPSHOT_CONFIG_ARGS,
      '--git-dir=' + toSlash(dir),
      'for-each-ref', '--format=%(refname)', `refs/slices/${id}/`
    ])
    const refs = String(stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
    const deleted = []
    for (const ref of refs) {
      const outcome = await runGit([
        ...SNAPSHOT_CONFIG_ARGS,
        '--git-dir=' + toSlash(dir),
        'update-ref', '-d', ref
      ], { allowExitCodes: [0, 1] })
      if (outcome.code === 0) deleted.push(ref)
    }
    // The per-slice index files are scratch files of this module, not of the user's repository.
    const names = await readdir(dir).catch(() => [])
    for (const name of names) {
      if (name === `index-${id}` || name.startsWith(`index-${id}-`)) {
        await rm(join(dir, name), { force: true }).catch(() => {})
      }
    }
    return { deleted }
  })
}

/**
 * Drop the unreachable commits of the snapshot store, keeping git's grace period so objects that
 * another Slice is still building (written but not yet referenced) are not collected. Only the
 * private store is touched.
 * @param gitDir - bare snapshot repository
 * @param options - `{ prune }`; a git date for `--prune`, by default one hour ago
 * @returns {Promise<void>}
 */
export async function gcSnapshots(gitDir, { prune = '1.hour.ago', onLockWarning } = {}) {
  const dir = requireText(gitDir, 'gitDir')
  await withDirectoryLock(dir, async () => {
    await runGit([
      ...SNAPSHOT_CONFIG_ARGS,
      '--git-dir=' + toSlash(dir),
      'gc', `--prune=${prune}`, '--quiet'
    ], { allowExitCodes: [0, 1] })
  }, { onLockWarning })
}

/**
 * Total size of the regular files below one directory.
 * @param directory - directory to measure
 * @returns the size in bytes; 0 when the directory does not exist
 */
export async function dirSize(directory) {
  const root = String(directory ?? '')
  if (root === '') return 0
  let total = 0
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null)
  if (entries === null) return 0
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      total += await dirSize(full)
      continue
    }
    if (!entry.isFile()) continue
    const info = await stat(full).catch(() => null)
    if (info !== null) total += info.size
  }
  return total
}

/**
 * Whether a commit really exists in this snapshot store, as the exact commit id that was published, and
 * whether its tree can be read.
 *
 * Two things are checked that a string comparison cannot: the anchor has to be a full object id (a ref or
 * an abbreviation that merely resolves to something is not the id the module published, and calling it
 * verified would let a moved ref stand in for the recorded evidence), and the resolved commit and tree
 * have to be readable objects right now.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id to verify; must be a full 40-character object id
 * @returns `{ ok, commit, tree, reason }` with the resolved full commit and tree ids
 */
export async function verifySnapshotCommit(gitDir, commit) {
  const dir = requireText(gitDir, 'gitDir')
  const revision = String(commit ?? '').trim()
  const base = [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir)]
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    return {
      ok: false,
      commit: null,
      tree: null,
      reason: `${revision === '' ? '（空）' : revision} 不是完整的 commit 对象 ID；发布记录里必须是 40 位十六进制，`
        + 'ref 名和简写都不算已经确认过的快照'
    }
  }
  const commitObject = await verifyObjectOf(base, revision, 'commit')
  if (!commitObject.ok) {
    return { ok: false, commit: null, tree: null, reason: commitObject.reason }
  }
  const resolved = await runGit([...base, 'rev-parse', `${revision}^{commit}`], { allowExitCodes: [0, 1, 128] })
  const commitId = String(resolved.stdout ?? '').trim()
  if (resolved.code !== 0 || commitId !== revision) {
    return {
      ok: false,
      commit: null,
      tree: null,
      reason: stderrOf(resolved) || `${revision} 解析出来的 commit 是 ${commitId === '' ? '空' : commitId}，不是发布时记下的那个`
    }
  }
  const treeOut = await runGit([...base, 'rev-parse', `${revision}^{tree}`], { allowExitCodes: [0, 1, 128] })
  const treeId = String(treeOut.stdout ?? '').trim()
  if (treeOut.code !== 0 || !/^[0-9a-f]{40}$/.test(treeId)) {
    return { ok: false, commit: commitId, tree: null, reason: stderrOf(treeOut) || `${revision} 的树读不出来` }
  }
  const treeObject = await verifyObjectOf(base, treeId, 'tree')
  if (!treeObject.ok) {
    return {
      ok: false,
      commit: commitId,
      tree: null,
      reason: `${revision} 的树读不出来：${treeObject.reason}`
    }
  }
  return { ok: true, commit: commitId, tree: treeId, reason: null }
}

/**
 * The modes git writes into a tree object; anything else means the body is not a tree git produced.
 */
const TREE_ENTRY_MODES = new Set(['100644', '100755', '120000', '40000', '160000'])

/**
 * Stream one object's raw content out of git and compute its Git object id while it passes.
 *
 * The content is never collected in this process: it arrives in chunks, each one is folded into the SHA-1
 * of `<type> <bytes>\0` plus the content, and only an optional sink sees the bytes at all. That is what
 * keeps one large - but perfectly healthy - object from being limited by the fixed output buffer of
 * `runGit`, and what keeps one damaged object from being judged by anything but its own bytes.
 * @param base - git arguments that already point at the store (`--git-dir=...`)
 * @param oid - full object id
 * @param type - `'commit'`, `'tree'` or `'blob'`, the type already confirmed for this id
 * @param declaredBytes - the length `cat-file -s` declared for this object
 * @param sink - optional `{ push(chunk), end() }` that inspects the body as it streams past; a sink that
 *   throws turns the whole read into `ok:false`
 * @returns `{ ok, bytes, oid, reason }` - the bytes actually read and the id computed from them; a failed
 *   start, a signal, a non-zero exit, an interrupted pipe or a rejected sink all come back as `ok:false`
 */
function streamObjectBody(base, oid, type, declaredBytes, sink) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('git', [...base, 'cat-file', type, oid], {
        env: gitEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      resolve({ ok: false, bytes: 0, oid: null, reason: `启动 git 失败（${reasonOf(error)}）` })
      return
    }
    const hash = createHash('sha1')
    hash.update(type + ' ' + String(declaredBytes) + String.fromCharCode(0), 'latin1')
    let bytes = 0
    let noise = ''
    let settled = false
    const settle = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const fail = (reason) => settle({ ok: false, bytes, oid: null, reason })
    child.stdout?.on('data', (chunk) => {
      if (settled) return
      bytes += chunk.length
      hash.update(chunk)
      if (sink === null) return
      try {
        sink.push(chunk)
      } catch (error) {
        fail(reasonOf(error))
        try {
          child.kill()
        } catch (nested) {
          // The child is already gone; the verdict above is what the caller needs.
        }
      }
    })
    child.stdout?.on('error', (error) => fail(`读内容的中途断了（${reasonOf(error)}）`))
    child.stderr?.on('data', (chunk) => {
      if (noise.length < 4000) noise += String(chunk)
    })
    child.stderr?.on('error', () => {})
    child.on('error', (error) => fail(`启动 git 失败（${reasonOf(error)}）`))
    child.on('close', (code, signal) => {
      if (settled) return
      if (signal !== null && signal !== undefined && signal !== '') return fail(`git 被信号 ${signal} 结束了`)
      if (code !== 0) {
        return fail(`git 读这个对象时退出码 ${code}${noise.trim() === '' ? '' : `：${noise.trim()}`}`)
      }
      try {
        if (sink !== null) sink.end()
      } catch (error) {
        return fail(reasonOf(error))
      }
      return settle({ ok: true, bytes, oid: hash.digest('hex'), reason: null })
    })
  })
}

/**
 * A sink that reads the body of a tree object as it streams past and checks the shape of every entry: a mode
 * git really writes, a name that is not empty, and the twenty raw bytes of the object id. A body that stops in
 * the middle of an entry cannot pass, so a truncated tree never looks like a tree with fewer files.
 * @returns `{ push, end }` for `streamObjectBody`
 */
function treeBodySink() {
  let state = 'mode'
  let leftover = Buffer.alloc(0)
  let taken = 0
  let entries = 0
  return {
    push(chunk) {
      const body = leftover.length === 0 ? chunk : Buffer.concat([leftover, chunk])
      let at = 0
      while (at < body.length) {
        if (state === 'mode') {
          const space = body.indexOf(32, at)
          if (space < 0) break
          const mode = body.toString('latin1', at, space)
          if (!TREE_ENTRY_MODES.has(mode)) {
            throw new Error(`树里第 ${entries + 1} 个条目的模式不是 git 会写出来的（${mode === '' ? '空' : mode}）`)
          }
          at = space + 1
          state = 'name'
        } else if (state === 'name') {
          const nul = body.indexOf(0, at)
          if (nul < 0) break
          if (nul === at) throw new Error(`树里第 ${entries + 1} 个条目没有名字`)
          at = nul + 1
          state = 'oid'
          taken = 0
        } else {
          const take = Math.min(20 - taken, body.length - at)
          taken += take
          at += take
          if (taken < 20) break
          entries += 1
          state = 'mode'
        }
      }
      leftover = at >= body.length ? Buffer.alloc(0) : body.subarray(at)
    },
    end() {
      if (state !== 'mode' || leftover.length !== 0) throw new Error('树的内容在一个条目中间就断了')
    }
  }
}

/**
 * A sink that keeps only the header of a commit object: its first line has to name the tree with a complete
 * forty-character object id. The message behind it is never collected.
 * @returns `{ push, end }` for `streamObjectBody`
 */
function commitHeadSink() {
  let head = ''
  let done = false
  return {
    push(chunk) {
      if (done) return
      head += chunk.toString('latin1')
      if (head.length > 65536 && !head.includes(String.fromCharCode(10))) {
        throw new Error('提交的头一行超过 64 KiB 还没有结束')
      }
      if (head.includes(String.fromCharCode(10))) done = true
    },
    end() {
      const line = head.split(String.fromCharCode(10))[0] ?? ''
      if (!/^tree [0-9a-f]{40}$/.test(line)) {
        throw new Error(`提交的第一行不是树对象 ID（${line === '' ? '空' : line}）`)
      }
    }
  }
}

/**
 * Prove that one object of the store is still the object its id names, by reading that object and nothing
 * else.
 *
 * `cat-file -t` and `cat-file -s` answer from the object header alone: a loose object whose compressed body
 * was truncated still reports its type and length and only fails when the content is read. So the body is
 * read next, streamed out of git and folded into the Git object id as it passes - the id the tree entry or
 * the commit names is only trusted after the bytes behind it were read and hashed to the same value. Nothing
 * here asks git to scan the rest of the store, so a damaged object next to this one cannot make this object
 * unverifiable, and nothing here buffers the body through command output, so its size has no fixed limit.
 * @param base - git arguments that already point at the store (`--git-dir=...`)
 * @param oid - full object id
 * @param expectedType - `'commit'`, `'tree'` or `'blob'`
 * @returns `{ ok, reason }`; every failure mode - wrong type, missing object, a length that does not match,
 *   content that hashes to another id, damaged bytes, or a read that could not run at all - comes back as
 *   `ok:false` and never as a throw
 */
async function verifyObjectOf(base, oid, expectedType) {
  let typed
  try {
    typed = await runGit([...base, 'cat-file', '-t', oid], { allowExitCodes: [0, 1, 128] })
  } catch (error) {
    return { ok: false, reason: `对象 ${oid} 的类型查不出来（${reasonOf(error)}）` }
  }
  if (typed.code !== 0) {
    return { ok: false, reason: stderrOf(typed) || `私有库里没有 ${oid} 这个对象` }
  }
  const kind = String(typed.stdout ?? '').trim()
  if (kind !== expectedType) {
    return { ok: false, reason: `${oid} 在私有库里是 ${kind === '' ? '未知类型' : kind}，不是 ${expectedType}` }
  }
  let sized
  try {
    sized = await runGit([...base, 'cat-file', '-s', oid], { allowExitCodes: [0, 1, 128] })
  } catch (error) {
    return { ok: false, reason: `对象 ${oid} 的声明长度查不出来（${reasonOf(error)}）` }
  }
  if (sized.code !== 0) {
    return { ok: false, reason: stderrOf(sized) || `对象 ${oid} 的声明长度读不出来` }
  }
  const declaredText = String(sized.stdout ?? '').trim()
  if (!/^[0-9]{1,15}$/.test(declaredText)) {
    return { ok: false, reason: `对象 ${oid} 的声明长度不是字节数（${declaredText === '' ? '空' : declaredText}）` }
  }
  const declared = Number(declaredText)
  const sink = expectedType === 'tree' ? treeBodySink() : (expectedType === 'commit' ? commitHeadSink() : null)
  const read = await streamObjectBody(base, oid, expectedType, declared, sink)
  if (read.ok !== true) {
    return { ok: false, reason: `对象 ${oid} 读不出来（${read.reason}）` }
  }
  if (read.bytes !== declared) {
    return { ok: false, reason: `对象 ${oid} 实际读到 ${read.bytes} 字节，声明的是 ${declared} 字节` }
  }
  if (read.oid !== oid) {
    return { ok: false, reason: `对象 ${oid} 的内容算出来的对象 ID 是 ${read.oid}，和这个 ID 对不上` }
  }
  return { ok: true, reason: null }
}

/**
 * One look-up of a single name in one tree object.
 *
 * `ls-tree` has to read the tree object to answer at all, so a missing or broken tree comes back as a
 * failed command and never as an empty listing. That is what keeps "this tree has no such entry" a fact
 * about the snapshot while "this tree could not be read" stays an error.
 * @param dir - bare snapshot repository
 * @param treeId - the tree object to look in
 * @param name - one path segment
 * @returns `{ ok, entry, reason }`; `entry` is null when a readable tree really has no such name
 */
async function treeEntryOf(dir, treeId, name) {
  const base = [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir)]
  const listed = await runGit([...base, 'ls-tree', '-z', '--full-tree', treeId, '--', name], { allowExitCodes: [0, 1, 128] })
  if (listed.code !== 0) {
    return { ok: false, entry: null, reason: stderrOf(listed) || `树对象 ${treeId} 里的 ${name} 列不出来` }
  }
  for (const record of String(listed.stdout ?? '').split(String.fromCharCode(0))) {
    if (record === '') continue
    const tab = record.indexOf(String.fromCharCode(9))
    if (tab < 0) continue
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    const entryName = record.slice(tab + 1)
    if (entryName !== name) continue
    if (!/^[0-9a-f]{40}$/.test(String(oid ?? ''))) {
      return { ok: false, entry: null, reason: `树对象 ${treeId} 里的 ${name} 没有有效的对象 ID` }
    }
    return { ok: true, entry: { mode: String(mode ?? ''), type: String(type ?? ''), oid: String(oid) }, reason: null }
  }
  return { ok: true, entry: null, reason: null }
}

/**
 * Blob id of one path in one snapshot commit, walked segment by segment through real tree objects.
 *
 * The answer has three cases and the caller must be able to tell them apart, because "this snapshot has no
 * such path" and "this snapshot cannot be read" lead to opposite decisions: the first is a normal result
 * (the check deleted that file), the second means nothing about the change is known. Only a tree object
 * that was really read and really has no such entry may report `missing`; every other failure is `ok:false`.
 * @param gitDir - bare snapshot repository
 * @param commit - full commit id
 * @param path - work-tree relative path
 * @returns `{ ok, blob, missing, reason }`
 */
export async function blobId(gitDir, commit, path) {
  const dir = requireText(gitDir, 'gitDir')
  const verified = await verifySnapshotCommit(dir, commit)
  if (!verified.ok) return { ok: false, blob: null, missing: false, reason: verified.reason }
  return blobIdInTree(dir, verified.tree, path)
}

/**
 * The same three-way look-up, in a tree that the caller has already verified. A caller comparing many paths
 * of one snapshot verifies the commit once and then walks each path here, instead of re-reading the commit
 * header for every file.
 * @param gitDir - bare snapshot repository
 * @param treeId - a tree id that was already confirmed readable
 * @param path - work-tree relative path
 * @returns `{ ok, blob, missing, reason }`
 */
export async function blobIdInTree(gitDir, treeId, path) {
  const dir = requireText(gitDir, 'gitDir')
  const verified = { tree: requireText(treeId, 'tree') }
  const relative = String(path ?? '').split(String.fromCharCode(92)).join('/')
    .split('/').filter((item) => item !== '').join('/')
  const segments = relative.split('/').filter((item) => item !== '')
  if (segments.length === 0) return { ok: false, blob: null, missing: false, reason: '路径是空的，无法在快照里查' }
  const base = [...SNAPSHOT_CONFIG_ARGS, '--git-dir=' + toSlash(dir)]
  // Fast path: one listing of the full path from the verified root tree. git has to read every tree on the
  // way to answer, so a broken subtree is a failed command here and not an empty answer.
  const listed = await runGit(
    [...base, 'ls-tree', '-z', '--full-tree', verified.tree, '--', relative],
    { allowExitCodes: [0, 1, 128] }
  )
  if (listed.code !== 0) {
    return { ok: false, blob: null, missing: false, reason: stderrOf(listed) || `${relative} 在这个快照的树里查不出来` }
  }
  const entry = firstEntryNamed(listed.stdout, relative)
  if (entry === 'invalid') {
    return { ok: false, blob: null, missing: false, reason: `${relative} 的树条目读不出来` }
  }
  if (entry !== null) {
    if (entry.type !== 'blob') return { ok: true, blob: null, missing: true, reason: null }
    // Asking for the type is not evidence that the content can be read: a loose object whose compressed
    // data is damaged can still answer with its header. The object is read in full and its id recomputed
    // from the bytes, so the id in the tree entry is only trusted after the bytes behind it were loaded.
    const leaf = await verifyObjectOf(base, entry.oid, 'blob')
    if (!leaf.ok) {
      return { ok: false, blob: null, missing: false, reason: `快照里 ${relative} 指向的对象 ${entry.oid} 读不出来：${leaf.reason}` }
    }
    return { ok: true, blob: entry.oid, missing: false, reason: null }
  }
  // Nothing came back. Before that is reported as "the snapshot has no such file", the tree is walked
  // segment by segment: every step must really read its tree object, so a broken one on the way still
  // stops the answer instead of looking like a deletion.
  const confirmed = await confirmAbsent(dir, verified.tree, segments)
  if (!confirmed.ok) return { ok: false, blob: null, missing: false, reason: confirmed.reason }
  return { ok: true, blob: null, missing: true, reason: null }
}

/**
 * The single entry a `ls-tree -z` listing has for one exact path.
 * @param stdout - NUL separated ls-tree output
 * @param name - the full path looked for
 * @returns the entry, null when the listing has no such path, or `'invalid'` when a record cannot be parsed
 */
function firstEntryNamed(stdout, name) {
  for (const record of String(stdout ?? '').split(String.fromCharCode(0))) {
    if (record === '') continue
    const tab = record.indexOf(String.fromCharCode(9))
    if (tab < 0) return 'invalid'
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    if (!/^[0-9a-f]{40}$/.test(String(oid ?? ''))) return 'invalid'
    if (record.slice(tab + 1) !== name) continue
    return { mode: String(mode ?? ''), type: String(type ?? ''), oid: String(oid) }
  }
  return null
}

/**
 * Walk one path segment by segment through real tree objects, to prove that a missing path is missing and
 * not unreadable. Every step must produce a readable tree listing; a directory where a tree is expected, or
 * a name that is not there, ends the walk with "absent" only because the tree above it was read.
 * @param dir - bare snapshot repository
 * @param treeId - verified root tree
 * @param segments - path split into segments
 * @returns `{ ok, reason }`; `ok:false` means the absence could not be proven
 */
async function confirmAbsent(dir, treeId, segments) {
  let current = treeId
  for (const name of segments) {
    const found = await treeEntryOf(dir, current, name)
    if (!found.ok) return { ok: false, reason: found.reason }
    if (found.entry === null) return { ok: true, reason: null }
    if (found.entry.type !== 'tree') return { ok: true, reason: null }
    current = found.entry.oid
  }
  return { ok: true, reason: null }
}


/**
 * git's own words about a failed call, with the empty case spelled out.
 * @param outcome - value returned by `runGit`
 * @returns the stderr text, trimmed
 */
function stderrOf(outcome) {
  return String(outcome?.stderr ?? '').trim()
}

/**
 * Read one file of a snapshot commit as text, without touching any work tree.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id
 * @param path - work-tree relative path
 * @returns the file text (latin1), or null when the commit has no such file
 */
export async function readSnapshotFile(gitDir, commit, path) {
  const dir = requireText(gitDir, 'gitDir')
  const target = requireText(commit, 'commit')
  const relative = requireText(path, 'path')
  const outcome = await runGit(
    [...SNAPSHOT_CONFIG_ARGS, `--git-dir=${toSlash(dir)}`, 'cat-file', 'blob', `${target}:${toSlash(relative)}`],
    { allowExitCodes: [0, 1, 128] }
  )
  if (outcome.code !== 0) return null
  return String(outcome.stdout ?? '')
}
