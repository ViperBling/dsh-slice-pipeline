import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { orderPatch } from '../lib/slice-module/patch-order.js'
import { revert } from '../lib/slice-module/revert-actions.js'
import {
  currentTree, diffCommits, ensureSnapshotRepo, restoreSnapshotOptions, setRef, snapshotCommit, snapshotDir
} from '../lib/slice-module/snapshot-git.js'
import { commitAll, gitOutput, initRepo, tempDir, writeFileIn, writeJson } from './helpers/slice-module.js'

const BASE_LINES = Array.from({ length: 30 }, (_, index) => `const value${index + 1} = ${index + 1}`)

/** A copy of the base file body with the given `[index, text]` pairs replaced. */
function editedLines(...pairs) {
  const lines = [...BASE_LINES]
  for (const [index, text] of pairs) lines[index] = text
  return lines
}

/** A copy of the base file body with one line replaced. */
function editedLine(index, text) {
  return editedLines([index, text])
}

function fileText(lines) {
  return `${lines.join('\n')}\n`
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** A Slice record with only the fields the revert action reads. */
function sliceRecord({ id, status = 'implementing', dependsOn = [], title = '', scope = ['src/'] }) {
  return {
    id,
    title: title === '' ? id : title,
    delivers: '把功能做出来',
    dependsOn: [...dependsOn],
    size: 'small',
    workspace: 'main',
    status,
    scope: [...scope],
    checks: [],
    snapshots: {}
  }
}

/** A repository with one committed base version, plus a module directory and its snapshot store. */
async function setup(t) {
  const root = await tempDir(t, 'slice-module-revert-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await gitOutput(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.js', fileText(BASE_LINES))
  await writeFileIn(repo, 'src/keep.txt', 'keep\n')
  await commitAll(repo, 'base')
  const moduleDir = join(root, 'modules', 'demo')
  await mkdir(moduleDir, { recursive: true })
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  return { root, repo, moduleDir, gitDir }
}

async function takeBaseline(ctx, slice) {
  const baseline = await snapshotCommit({
    gitDir: ctx.gitDir,
    workTree: ctx.repo,
    sliceId: slice.id,
    paths: slice.scope,
    message: `${slice.id} baseline`
  })
  slice.snapshots = { base: baseline.commit }
  // The baseline is published as its own ref, exactly as design-confirm does it: the revert action
  // only trusts a baseline whose ref still names it.
  await setRef(ctx.gitDir, `refs/slices/${slice.id}/base`, baseline.commit)
  return baseline
}

/**
 * Take one check the way the check action publishes it: a snapshot, a run-private patch, the record
 * that names that patch and a `checks` entry that names that record.
 * @param ctx - fixture
 * @param slice - Slice record to append the check to
 * @param filesTouched - files the delivery said it touched
 */
async function takeCheck(ctx, slice, filesTouched) {
  const snapshot = await snapshotCommit({
    gitDir: ctx.gitDir,
    workTree: ctx.repo,
    sliceId: slice.id,
    paths: slice.scope,
    parent: slice.snapshots.base,
    base: slice.snapshots.base,
    message: `${slice.id} check`
  })
  const n = slice.checks.length + 1
  const runId = `run-${n}`
  const at = '2026-01-01T00:00:00.000Z'
  const patchText = await diffCommits(ctx.gitDir, slice.snapshots.base, snapshot.commit)
  const patchBody = patchText === '' ? '' : orderPatch(patchText).text
  let patchPath = null
  let patchSha256 = null
  const record = { n, runId, at, snapshot: snapshot.commit, passed: true, filesTouched: [...filesTouched] }
  if (patchBody !== '') {
    patchPath = join(ctx.moduleDir, slice.id, `patch-${n}.${runId}.patch`)
    await mkdir(dirname(patchPath), { recursive: true })
    await writeFile(patchPath, Buffer.from(patchBody, 'latin1'))
    patchSha256 = sha256(Buffer.from(patchBody, 'latin1'))
    record.patchPath = patchPath
    record.patchSha256 = patchSha256
  }
  const checkFile = join(ctx.moduleDir, slice.id, `check-${n}.${runId}.json`)
  await mkdir(dirname(checkFile), { recursive: true })
  await writeJson(checkFile, record)
  slice.checks.push({
    n,
    runId,
    at,
    commit: snapshot.commit,
    filesTouched: [...filesTouched],
    passed: true,
    patchSha256,
    checkFile
  })
  return snapshot
}

async function writeModuleDoc(ctx, slices, extra = {}) {
  const doc = {
    schemaVersion: 1,
    module: 'demo',
    title: '演示模块',
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    contract: { goal: '跑通', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root: ctx.repo, build: [], tests: [] } },
    outline: { status: 'approved', approvedAt: '2026-01-01T00:00:00.000Z', approvalQuote: '好' },
    slices,
    backlog: [],
    ...extra
  }
  await writeJson(join(ctx.moduleDir, 'module.json'), doc)
  return doc
}

async function readModuleDoc(ctx) {
  return JSON.parse(await readFile(join(ctx.moduleDir, 'module.json'), 'utf8'))
}

// ---------------------------------------------------------------------------
// The proofs a destructive action needs: fresh state, verified evidence, real paths.
// ---------------------------------------------------------------------------

/**
 * Make the reverse apply fail after it already wrote something, without any external process.
 *
 * The trick is a file-versus-directory conflict on a path the patch has to *create*: the Slice deleted
 * that file, so reversing the patch has to put it back, and an empty directory now sits on its name.
 * git passes its pre-check for such an entry (the name does not exist as a file) and then fails in the
 * write phase with "Is a directory", after the entries before it were already written. Empty matters:
 * git does not track empty directories, so this directory never enters a snapshot tree.
 * Windows and POSIX both refuse the same way.
 * @param repo - work tree root
 * @param relativePath - path the patch must recreate
 * @returns the absolute path of the blocking directory
 */
async function blockWithDirectory(repo, relativePath) {
  const target = join(repo, relativePath)
  await rm(target, { force: true, recursive: true })
  await mkdir(target, { recursive: true })
  return target
}

/**
 * Whether a recorded revert failure really happened after a partial write: the recovery must name at
 * least one file it put back, which can only happen when the apply had already changed it.
 * @param message - the error text of a failed revert
 * @returns true when the recovery reported restored content
 */
function recoveryRestoredSomething(message) {
  return /已恢复到退回前的内容：\S/.test(String(message ?? ''))
}

/**
 * A work tree whose Slice both added a file and deleted one, so a reverse apply has something to write
 * before the entry that is blocked by a directory.
 * @param t - test context
 * @param options - `{ addedPath, addedContent }` for the file the Slice adds
 */
async function partialWriteFixture(
  t,
  { addedPath = 'src/a b/new.js', addedContent = 'const fixture = 1\n', extraDeletions = [] } = {}
) {
  const root = await tempDir(t, 'slice-module-revert-partial-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await gitOutput(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.js', fileText(BASE_LINES))
  await writeFileIn(repo, 'src/gone.txt', 'gone base\n')
  for (const path of extraDeletions) await writeFileIn(repo, path, `${path} base\n`)
  await writeFileIn(repo, 'src/keep.txt', 'keep\n')
  await commitAll(repo, 'base')
  const moduleDir = join(root, 'modules', 'demo')
  await mkdir(moduleDir, { recursive: true })
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const ctx = { root, repo, moduleDir, gitDir }
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(repo, addedPath, addedContent)
  await writeFileIn(repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await rm(join(repo, 'src/gone.txt'))
  for (const path of extraDeletions) await rm(join(repo, path))
  await takeCheck(ctx, slice, [addedPath, 'src/a.js', 'src/gone.txt', ...extraDeletions])
  await writeModuleDoc(ctx, [slice])
  // The last entry of the patch has to recreate `src/gone.txt`; an empty directory on that name makes
  // git fail there in the write phase, after the entries before it were already processed.
  const blocker = await blockWithDirectory(repo, 'src/gone.txt')
  return { ...ctx, slice, blocker, addedPath, addedContent, extraDeletions }
}

/**
 * A Slice that edited one file and added another, with the check published: a revert of it succeeds
 * unless something stops it before the write.
 * @param t - test context
 */
async function revertableFixture(t) {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await writeFileIn(ctx.repo, 'src/added.js', 'export const added = true\n')
  await takeCheck(ctx, slice, ['src/a.js', 'src/added.js'])
  await writeModuleDoc(ctx, [slice])
  return ctx
}

/**
 * Revert with the read of the restore basis replaced, and report which paths that read was asked for.
 * @param ctx - fixture
 * @param read - the replacement, receiving the absolute path
 * @returns `{ result, error, reads }`; exactly one of `result` and `error` is set
 */
async function revertWithRead(ctx, read) {
  const reads = []
  const outcome = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' }, {
    readWorkTreeFile: (filePath) => {
      reads.push(filePath)
      return read(filePath)
    }
  }).then((result) => ({ result, error: null }), (error) => ({ result: null, error }))
  return { ...outcome, reads }
}

/** The `--git-dir` argument that addresses one snapshot store. */
function storeArg(gitDir) {
  return '--git-dir=' + gitDir.split(String.fromCharCode(92)).join('/')
}

/**
 * Publish a baseline commit in the snapshot store whose entries carry exactly the given modes, so the
 * mode a restore tree keeps can be tested without depending on what this platform makes of the
 * executable bit.
 * @param ctx - fixture
 * @param slice - Slice record whose `snapshots.base` becomes that commit
 * @param entries - `[{ path, mode }]`; content is hashed from the work tree
 * @returns the new baseline commit id
 */
async function publishBaselineWithModes(ctx, slice, entries) {
  const store = storeArg(ctx.gitDir)
  await gitOutput(ctx.repo, [store, 'read-tree', '--empty'])
  for (const { path, mode } of entries) {
    const oid = (await gitOutput(ctx.repo, [store, 'hash-object', '-w', '--no-filters', '--', path])).trim()
    await gitOutput(ctx.repo, [store, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`])
  }
  const tree = (await gitOutput(ctx.repo, [store, 'write-tree'])).trim()
  const commit = (await gitOutput(ctx.repo, [
    '-c', 'user.email=slice-module@localhost', '-c', 'user.name=slice-module',
    store, 'commit-tree', tree, '-m', 'baseline with fixed modes'
  ])).trim()
  slice.snapshots = { base: commit }
  await setRef(ctx.gitDir, `refs/slices/${slice.id}/base`, commit)
  return commit
}

test('a rename is reverted at both paths and recorded', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await rename(join(ctx.repo, 'src/keep.txt'), join(ctx.repo, 'src/kept.txt'))
  await takeCheck(ctx, slice, ['src/keep.txt', 'src/kept.txt'])
  await writeModuleDoc(ctx, [slice])

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回改名' })
  assert.equal(result.ok, true, result.text)
  assert.deepEqual([...result.files].sort(), ['src/keep.txt', 'src/kept.txt'])
  assert.equal(await readFile(join(ctx.repo, 'src/keep.txt'), 'utf8'), 'keep\n')
  await assert.rejects(() => readFile(join(ctx.repo, 'src/kept.txt')), { code: 'ENOENT' })
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.deepEqual([...saved.revert.files].sort(), ['src/keep.txt', 'src/kept.txt'])
})

test('a path holding a b/ segment is restored under its real name when a write fails halfway', async (t) => {
  const root = await tempDir(t, 'slice-module-revert-special-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await gitOutput(repo, ['config', 'core.autocrlf', 'false'])
  // `src/a b/file.js` is a legal path whose two halves look exactly like a diff header's two sides.
  await writeFileIn(repo, 'src/a b/file.js', 'const first = 1\n')
  await writeFileIn(repo, 'src/gone.txt', 'gone base\n')
  await commitAll(repo, 'base')
  const moduleDir = join(root, 'modules', 'demo')
  await mkdir(moduleDir, { recursive: true })
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const ctx = { root, repo, moduleDir, gitDir }
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(repo, 'src/a b/file.js', 'const first = 2 // slice\n')
  await rm(join(repo, 'src/gone.txt'))
  await takeCheck(ctx, slice, ['src/a b/file.js', 'src/gone.txt'])
  await writeModuleDoc(ctx, [slice])
  // The entry that has to recreate `src/gone.txt` fails in the write phase, after the file whose name
  // holds a `b/` segment was already reversed.
  const blocker = await blockWithDirectory(repo, 'src/gone.txt')

  const error = await revert({ moduleDir, sliceId: 'A1', userQuote: '退' }).then(
    () => null,
    (thrown) => thrown
  )
  assert.notEqual(error, null, 'the reverse apply should have failed on the blocking directory')
  assert.match(String(error.message), /退回失败/)
  assert.equal(recoveryRestoredSomething(error.message), true, String(error.message))
  // The file that was already reversed is back to the Slice content: the recovery used its real path.
  assert.equal(await readFile(join(repo, 'src/a b/file.js'), 'utf8'), 'const first = 2 // slice\n')
  // The blocking directory is untouched.
  assert.equal(
    await readFile(join(blocker, 'no-such-file'), 'utf8').then(() => true, () => false),
    false
  )
  assert.equal(
    await readFile(join(repo, 'src/gone.txt'), 'utf8').then(() => 'file', () => 'directory'),
    'directory'
  )
})

test('a file the user started ignoring after the check is still put back when a write fails halfway', async (t) => {
  const world = await partialWriteFixture(t)
  // A global exclude that starts matching the added file once the check is over: it changes no file and
  // no module record, only what the user's git reports as ignored.
  const excludes = join(world.root, 'global-excludes')
  await writeFile(excludes, 'src/a b/new.js\n', 'utf8')
  const configFile = join(world.root, 'gitconfig')
  await writeFile(configFile, `[core]\n\texcludesFile = ${excludes.replaceAll('\\', '/')}\n`, 'utf8')
  const savedConfig = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = configFile
  try {
    const error = await revert({
      moduleDir: world.moduleDir, sliceId: 'A1', userQuote: '退回'
    }).then(() => null, (thrown) => thrown)
    assert.notEqual(error, null, 'the reverse apply should have failed on the blocking directory')
    assert.match(String(error.message), /退回失败/)
    // The failure came after a partial write, and the recovery really put the added file back even
    // though the user's ignore rules now match it.
    assert.equal(recoveryRestoredSomething(error.message), true, String(error.message))
    assert.equal(await readFile(join(world.repo, world.addedPath), 'utf8'), world.addedContent)
    // The rest of the work tree is the state it had before the revert.
    assert.equal(await readFile(join(world.repo, 'src/a.js'), 'utf8'), fileText(editedLine(2, 'const value3 = 300 // slice edit')))
    // The blocking directory was never written through.
    assert.equal(
      await readFile(join(world.repo, 'src/gone.txt'), 'utf8').then(() => 'file', () => 'directory'),
      'directory'
    )
    const saved = (await readModuleDoc(world)).slices.find((item) => item.id === 'A1')
    assert.equal(saved.status, 'implementing')
  } finally {
    if (savedConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedConfig
  }
})

test('a candidate that now holds a directory keeps its children out of the restore tree', async (t) => {
  const world = await partialWriteFixture(t)
  // After the check the user turned the deleted name into a directory and saved files there: one of
  // them is matched by a global exclude, so their git ignores it. Neither child belongs to this Slice.
  await writeFileIn(world.repo, 'src/gone.txt/local-only.txt', 'local only\n')
  await writeFileIn(world.repo, 'src/gone.txt/notes.txt', 'notes\n')
  const excludes = join(world.root, 'global-excludes')
  await writeFile(excludes, 'src/gone.txt/local-only.txt\n', 'utf8')
  const configFile = join(world.root, 'gitconfig')
  await writeFile(configFile, `[core]\n\texcludesFile = ${excludes.replaceAll('\\', '/')}\n`, 'utf8')
  const savedConfig = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = configFile
  try {
    // The ignore really matches, so the child is exactly the kind of file this tree may not copy.
    const ignored = await gitOutput(world.repo, ['check-ignore', '--no-index', '--', 'src/gone.txt/local-only.txt'])
    assert.equal(ignored.trim(), 'src/gone.txt/local-only.txt')

    const error = await revert({
      moduleDir: world.moduleDir, sliceId: 'A1', userQuote: '退回'
    }).then(() => null, (thrown) => thrown)
    const message = String(error?.message ?? '')
    assert.notEqual(error, null, 'the reverse apply should have failed on the blocking directory')
    assert.match(message, /退回失败/)
    // The failure came after a partial write: the recovery put the file it had already deleted back.
    assert.equal(recoveryRestoredSomething(message), true, message)
    assert.equal(await readFile(join(world.repo, world.addedPath), 'utf8'), world.addedContent)
    // The directory is reported as left alone, and every child is untouched byte for byte.
    assert.match(message, /没有动/)
    assert.equal(message.includes('src/gone.txt'), true, message)
    assert.equal(await readFile(join(world.repo, 'src/gone.txt/local-only.txt'), 'utf8'), 'local only\n')
    assert.equal(await readFile(join(world.repo, 'src/gone.txt/notes.txt'), 'utf8'), 'notes\n')

    // The tree the recovery points at holds the restore list and nothing below that directory.
    const snapshotGitDir = '--git-dir=' + world.gitDir.replaceAll('\\', '/')
    const tree = /树 ([0-9a-f]{40}) 里/.exec(message)?.[1]
    assert.equal(typeof tree, 'string', message)
    const listed = (await gitOutput(world.repo, [snapshotGitDir, 'ls-tree', '-r', '--name-only', tree]))
      .split('\n').filter((line) => line !== '').sort()
    // Nothing of that directory is in the tree, under its own name or below it.
    assert.equal(listed.includes('src/gone.txt'), false, listed.join('、'))
    assert.equal(listed.some((line) => line.startsWith('src/gone.txt/')), false, listed.join('、'))
    // The restore list itself is still there, so a half-written apply can still be undone.
    assert.equal(listed.includes('src/a b/new.js'), true, listed.join('、'))
    assert.equal(listed.includes('src/a.js'), true, listed.join('、'))
    for (const child of ['local-only.txt', 'notes.txt']) {
      await assert.rejects(
        () => gitOutput(world.repo, [snapshotGitDir, 'cat-file', '-p', `${tree}:src/gone.txt/${child}`]),
        `${child} must not be stored in the restore tree`
      )
    }
    // The added file's bytes are in that tree, not just its name.
    assert.equal(
      await gitOutput(world.repo, [snapshotGitDir, 'cat-file', '-p', `${tree}:${world.addedPath}`]),
      world.addedContent
    )
    const saved = (await readModuleDoc(world)).slices.find((item) => item.id === 'A1')
    assert.equal(saved.status, 'implementing')
  } finally {
    if (savedConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedConfig
  }
})

test('a file whose name ends with a space is put back under that exact name', {
  skip: process.platform === 'win32'
    ? 'Windows cannot hold a file name that ends with a space, so the case cannot be built here; '
      + 'the literal-path rules are covered by the cross-platform normalizer tests instead'
    : false
}, async (t) => {
  // A legal POSIX name whose last character is a space.
  const addedPath = 'src/a b/added.js '
  const world = await partialWriteFixture(t, { addedPath, addedContent: 'const added = 1\n' })
  const error = await revert({
    moduleDir: world.moduleDir, sliceId: 'A1', userQuote: '退回'
  }).then(() => null, (thrown) => thrown)
  assert.notEqual(error, null, 'the reverse apply should have failed on the blocking directory')
  assert.equal(recoveryRestoredSomething(error.message), true, String(error.message))
  // The name is part of the restore list exactly as git reported it, and the file is back under it.
  assert.equal(String(error.message).includes(addedPath), true, String(error.message))
  assert.equal(await readFile(join(world.repo, addedPath), 'utf8'), 'const added = 1\n')
  // A neighbour without the trailing space was never treated as the same file.
  assert.equal(
    await readFile(join(world.repo, 'src/a b/added.js'), 'utf8').then(() => 'file', () => 'missing'),
    'missing'
  )
})

test('a regular file whose read is refused stops the revert before anything is written', async (t) => {
  const ctx = await revertableFixture(t)
  const beforeWork = sha256(await readFile(join(ctx.repo, 'src/a.js')))
  const beforeModule = sha256(await readFile(join(ctx.moduleDir, 'module.json')))
  // A refusal that a directory also produces, and the I/O error that was already refused before:
  // both have to end the action at the same point, with the work tree untouched.
  for (const code of ['EPERM', 'EIO']) {
    const { error, reads } = await revertWithRead(ctx, async () => {
      const injected = new Error(`injected ${code}`)
      injected.code = code
      return { exists: true, bytes: null, error: injected }
    })
    assert.notEqual(error, null, `a ${code} read of a regular file has to be refused`)
    const message = String(error?.message ?? '')
    assert.match(message, /现在读不出来/)
    assert.match(message, /这次没有动工作区/)
    // The refusal is the basis check itself, not a recovery after a half-written apply.
    assert.equal(message.includes('已恢复到退回前的内容'), false, message)
    assert.equal(reads.length, 1, message)
    assert.equal(reads[0].endsWith('a.js'), true, reads[0])
    // Nothing was written: the files and the module document are byte for byte the same.
    assert.equal(sha256(await readFile(join(ctx.repo, 'src/a.js'))), beforeWork)
    assert.equal(await readFile(join(ctx.repo, 'src/added.js'), 'utf8'), 'export const added = true\n')
    assert.equal(sha256(await readFile(join(ctx.moduleDir, 'module.json'))), beforeModule)
    const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
    assert.equal(saved.status, 'implementing')
    assert.equal(saved.revert, undefined)
  }
  // The same fixture without the injection really is revertable, so the stops above came from the read.
  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' })
  assert.equal(result.ok, true, result.text)
  assert.equal(await readFile(join(ctx.repo, 'src/a.js'), 'utf8'), fileText(BASE_LINES))
})

test('a candidate whose type cannot be confirmed is refused like an unreadable file', async (t) => {
  const ctx = await revertableFixture(t)
  const beforeModule = sha256(await readFile(join(ctx.moduleDir, 'module.json')))
  const { error, reads } = await revertWithRead(ctx, async (filePath) => {
    // The file disappears between the failed read and the type check, so nothing confirms what was on
    // the name: it is not a directory, and only a directory may be left to the restore loop.
    await rm(filePath, { force: true })
    const injected = new Error('injected EPERM')
    injected.code = 'EPERM'
    return { exists: true, bytes: null, error: injected }
  })
  assert.notEqual(error, null, 'an unconfirmed type has to be refused')
  const message = String(error?.message ?? '')
  assert.match(message, /现在读不出来/)
  assert.match(message, /这次没有动工作区/)
  assert.equal(reads.length, 1, message)
  assert.equal(sha256(await readFile(join(ctx.moduleDir, 'module.json'))), beforeModule)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'implementing')
  assert.equal(saved.revert, undefined)
})

test('a failed reverse apply does not put back the files that were already gone', async (t) => {
  // Two deletions before and after the blocking name, so a partial write really reaches the first one.
  const world = await partialWriteFixture(t, { extraDeletions: ['src/c-deleted.txt', 'src/z-deleted.txt'] })
  const error = await revert({
    moduleDir: world.moduleDir, sliceId: 'A1', userQuote: '退回'
  }).then(() => null, (thrown) => thrown)
  assert.notEqual(error, null, 'the reverse apply should have failed on the blocking directory')
  const message = String(error?.message ?? '')
  assert.match(message, /退回失败/)
  // The failure came after a partial write, so the entries before the blocking name were written.
  assert.equal(recoveryRestoredSomething(message), true, message)
  // Neither deletion comes back: they were gone before the revert and are gone after it.
  for (const gone of ['src/c-deleted.txt', 'src/z-deleted.txt']) {
    assert.equal(
      await readFile(join(world.repo, gone), 'utf8').then(() => 'file', (readError) => readError.code),
      'ENOENT',
      gone
    )
  }
  // The ordinary added file really is back, and the blocking name is still a directory.
  assert.equal(await readFile(join(world.repo, world.addedPath), 'utf8'), world.addedContent)
  assert.equal(
    await readFile(join(world.repo, 'src/gone.txt'), 'utf8').then(() => 'file', () => 'directory'),
    'directory'
  )
  // The restore tree says "no file on that name" for all three, so nothing can put a baseline back.
  const store = storeArg(world.gitDir)
  const tree = /树 ([0-9a-f]{40}) 里/.exec(message)?.[1]
  assert.equal(typeof tree, 'string', message)
  const listed = (await gitOutput(world.repo, [store, 'ls-tree', '-r', '--name-only', tree]))
    .split('\n').filter((line) => line !== '')
  for (const gone of ['src/c-deleted.txt', 'src/z-deleted.txt', 'src/gone.txt']) {
    assert.equal(listed.includes(gone), false, listed.join('、'))
  }
  const saved = (await readModuleDoc(world)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'implementing')
})

test('a name that turns into a directory between the type read and the byte read keeps its subtree out', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  const candidate = 'src/candidate.txt'
  await writeFileIn(ctx.repo, candidate, 'candidate\n')
  // The child the replacement brings in is matched by a global exclude, so it is exactly the kind of
  // file this tree must never copy.
  const excludes = join(ctx.root, 'global-excludes')
  await writeFile(excludes, `${candidate}/local-only.txt\n`, 'utf8')
  const configFile = join(ctx.root, 'gitconfig')
  await writeFile(configFile, `[core]\n\texcludesFile = ${excludes.split(String.fromCharCode(92)).join('/')}\n`, 'utf8')
  const savedConfig = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = configFile
  try {
    const ignored = await gitOutput(ctx.repo, ['check-ignore', '--no-index', '--', `${candidate}/local-only.txt`])
    assert.equal(ignored.trim(), `${candidate}/local-only.txt`)
    // The swap happens once, in the one window between reading the type of that name and reading its
    // bytes: the file is a regular file when the type is read and a directory when git reads it.
    let swapped = false
    const options = restoreSnapshotOptions({ vcs: 'git' }, [candidate])
    const tree = await currentTree({
      gitDir: ctx.gitDir,
      workTree: ctx.repo,
      sliceId: 'A1',
      base: slice.snapshots.base,
      ...options,
      onExactEntryRead: async (entry) => {
        if (swapped || entry !== candidate) return
        swapped = true
        await rm(join(ctx.repo, entry), { force: true })
        await writeFileIn(ctx.repo, `${entry}/local-only.txt`, 'user file, excluded\n')
      }
    })
    assert.equal(swapped, true, 'the swap has to happen inside that window')
    const store = storeArg(ctx.gitDir)
    const listed = (await gitOutput(ctx.repo, [store, 'ls-tree', '-r', '--name-only', tree]))
      .split('\n').filter((line) => line !== '')
    // Neither the name nor anything below it is in the tree.
    assert.equal(listed.includes(candidate), false, listed.join('、'))
    assert.equal(listed.some((line) => line.startsWith(`${candidate}/`)), false, listed.join('、'))
    // The excluded bytes never even reached the snapshot store: no object was written for them.
    const childOid = (await gitOutput(ctx.repo, [
      'hash-object', '--no-filters', '--', `${candidate}/local-only.txt`
    ])).trim()
    await assert.rejects(
      () => gitOutput(ctx.repo, [store, 'cat-file', '-e', childOid]),
      'the excluded child must not exist in the snapshot store'
    )
  } finally {
    if (savedConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedConfig
  }
})

test('exact staging keeps the mode of the index entry and stores a link as a link', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/run.sh', 'echo hi\n')
  await writeFileIn(ctx.repo, 'src/tool.sh', 'echo tool\n')
  await publishBaselineWithModes(ctx, slice, [
    { path: 'src/run.sh', mode: '100755' },
    { path: 'src/tool.sh', mode: '100644' }
  ])
  // The Slice edits the executable, the work tree gains a plain file and a link to the script.
  await writeFileIn(ctx.repo, 'src/run.sh', 'echo hi again\n')
  await writeFileIn(ctx.repo, 'src/added.txt', 'added\n')
  let linkPath = null
  try {
    await symlink('run.sh', join(ctx.repo, 'src/link.sh'))
    linkPath = 'src/link.sh'
  } catch (error) {
    t.diagnostic(`这个平台建不了符号链接，只验证索引 mode：${error.code ?? error.message}`)
  }
  const paths = ['src/run.sh', 'src/tool.sh', 'src/added.txt', ...(linkPath === null ? [] : [linkPath])]
  const options = restoreSnapshotOptions({ vcs: 'git' }, paths)
  const tree = await currentTree({
    gitDir: ctx.gitDir, workTree: ctx.repo, sliceId: 'A1', base: slice.snapshots.base, ...options
  })
  const listed = (await gitOutput(ctx.repo, [storeArg(ctx.gitDir), 'ls-tree', '-r', tree])).trim()
  // The mode comes from the entry the index holds, not from a default.
  assert.match(listed, /^100755 blob \S+\tsrc\/run\.sh$/m, listed)
  assert.match(listed, /^100644 blob \S+\tsrc\/tool\.sh$/m, listed)
  // A name the index never held is a plain file.
  assert.match(listed, /^100644 blob \S+\tsrc\/added\.txt$/m, listed)
  if (linkPath !== null) {
    const found = /^120000 blob (\S+)\tsrc\/link\.sh$/m.exec(listed)
    assert.notEqual(found, null, listed)
    // A link's content is its target, not the bytes of the file it points at.
    assert.equal(await gitOutput(ctx.repo, [storeArg(ctx.gitDir), 'cat-file', '-p', found[1]]), 'run.sh')
  }
})

test('a base directory that became a file of the same name is reverted, not refused', async (t) => {
  const ctx = await setup(t)
  await writeFileIn(ctx.repo, 'src/node/old.txt', 'previous child\n')
  await commitAll(ctx.repo, 'child in a directory')
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  // The Slice replaces the directory with one regular file of the same name, and nothing touches the
  // work tree after the check.
  await rm(join(ctx.repo, 'src/node'), { recursive: true, force: true })
  await writeFileIn(ctx.repo, 'src/node', 'replacement file\n')
  await takeCheck(ctx, slice, ['src/node', 'src/node/old.txt'])
  await writeModuleDoc(ctx, [slice])

  // The tree difference names the new file before the base child it replaced, and both belong to the
  // same difference: writing the file into the restore index while that child is still there is what
  // git refuses, so this order is the point of the case.
  const patch = await diffCommits(ctx.gitDir, slice.snapshots.base, slice.checks[0].commit)
  const fileAt = patch.indexOf('a/src/node b/src/node')
  assert.equal(fileAt >= 0, true, patch)
  assert.equal(patch.indexOf('old.txt') > fileAt, true, patch)

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' })
  // The reverse preflight accepted the patch, so the revert has to finish: a restore tree that cannot
  // be built is not a revert.
  assert.equal(result.ok, true, result.text)
  // The child is back with its own bytes, under the name that is a directory again.
  assert.equal(await readFile(join(ctx.repo, 'src/node/old.txt'), 'utf8'), 'previous child\n')
  assert.equal(
    await readFile(join(ctx.repo, 'src/node'), 'utf8').then(() => 'file', () => 'directory'),
    'directory'
  )
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'reverted')
  assert.deepEqual([...saved.revert.files].sort(), ['src/node', 'src/node/old.txt'])
})
