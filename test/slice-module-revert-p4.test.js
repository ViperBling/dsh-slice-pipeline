import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { orderPatch } from '../lib/slice-module/patch-order.js'
import { revert } from '../lib/slice-module/revert-actions.js'
import {
  diffCommits, ensureSnapshotRepo, setRef, snapshotCommit, snapshotDir
} from '../lib/slice-module/snapshot-git.js'
import { commitAll, gitOutput, initRepo, tempDir, writeFileIn, writeJson } from './helpers/slice-module.js'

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

/** Fake p4 command line: only `print -q <file>#have` and `revert -c <n> <file>` are needed here. */
const FAKE_P4 = `import { readFileSync, writeFileSync } from 'node:fs'
const statePath = process.env.FAKE_P4_STATE
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const raw = process.argv.slice(2)
state.calls = [...(state.calls ?? []), raw]
const save = () => writeFileSync(statePath, JSON.stringify(state))
const runHook = () => {
  const hook = state.duringPrint
  if (hook === undefined) return
  delete state.duringPrint
  if (typeof hook.writeFile === 'string') {
    writeFileSync(hook.writeFile, String(hook.content ?? ''))
  }
  if (typeof hook.modulePath === 'string') {
    const doc = JSON.parse(readFileSync(hook.modulePath, 'utf8'))
    if (hook.owners !== undefined) doc.cls.main.files = hook.owners
    writeFileSync(hook.modulePath, JSON.stringify(doc))
  }
  save()
}
let index = 0
while (index < raw.length && ['-c', '-C', '-p', '-u'].includes(raw[index])) index += 2
const args = raw.slice(index)
if (args[0] === 'print' && args[1] === '-q') {
  // A slow server: something may change on disk or in the module while this answer is on its way.
  runHook()
  const file = String(args[2] ?? '').replace(/#have$/, '')
  const content = state.have?.[file]
  if (content === undefined) {
    process.stderr.write('no such file\\n')
    save()
    process.exit(1)
  }
  // A string is written as UTF-8; an object with base64 carries raw bytes (e.g. a GBK file).
  const bytes = typeof content === 'string'
    ? Buffer.from(content, 'utf8')
    : Buffer.from(String(content.base64 ?? ''), 'base64')
  process.stdout.write(bytes)
  save()
  process.exit(0)
}
if (args[0] === 'revert') {
  const keep = args[1] === '-k'
  const own = keep ? args.slice(2) : args.slice(1)
  const file = own[own.length - 1]
  // A test can drop a save into the last window: just before the server answers this command.
  if (typeof state.beforeRevert?.writeFile === 'string') {
    writeFileSync(state.beforeRevert.writeFile, String(state.beforeRevert.content ?? ''))
    delete state.beforeRevert
  }
  if (state.rejectKeepRevert === true && keep) {
    process.stderr.write('Usage: revert [-k] [-c changelist] file ...\\n')
    save()
    process.exit(1)
  }
  state.reverted = [...(state.reverted ?? []), [...args.slice(1)]]
  const content = state.have?.[file]
  // The real command keeps the work-tree content only with -k; without it the submitted revision
  // replaces whatever is on disk. Modelling that is the whole point of this seam.
  if (!keep && content !== undefined && typeof state.workRoot === 'string') {
    const bytes = typeof content === 'string'
      ? Buffer.from(content, 'utf8')
      : Buffer.from(String(content.base64 ?? ''), 'base64')
    writeFileSync(state.workRoot + '/' + file, bytes)
  }
  save()
  process.exit(0)
}
save()
process.exit(1)
`

/** A P4 workspace fixture: the work tree is a plain repository, the changelist is a fake p4 state. */
async function p4Setup(t) {
  const root = await tempDir(t, 'slice-module-revert-p4-')
  const repo = join(root, 'client', 'work')
  await initRepo(repo)
  await gitOutput(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.cs', 'class A { }\n')
  await writeFileIn(repo, 'src/b.cs', 'class B { }\n')
  await commitAll(repo, 'base')
  const moduleDir = join(root, 'modules', 'demo')
  await mkdir(moduleDir, { recursive: true })
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const fakePath = join(root, 'fake-p4.mjs')
  await writeFile(fakePath, FAKE_P4, 'utf8')
  const statePath = join(root, 'fake-p4-state.json')
  await writeJson(statePath, {
    // The work tree root lets the fake server model what the real command does without -k: it then
    // replaces the file with the submitted revision.
    workRoot: repo,
    have: { 'src/a.cs': 'class A { }\n', 'src/b.cs': 'class B { }\n' }
  })
  const context = {
    p4: { bin: process.execPath, prefixArgs: [fakePath], env: { FAKE_P4_STATE: statePath } }
  }
  return { root, repo, moduleDir, gitDir, statePath, context }
}

/** The P4 scenario both P4 tests share: two files, one of them also changed by another slice. */
async function p4Scenario(t) {
  const ctx = await p4Setup(t)
  const slice = sliceRecord({ id: 'A1' })
  // Another slice already changed b.cs before this slice took its baseline.
  await writeFileIn(ctx.repo, 'src/b.cs', 'class B { int other; }\n')
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.cs', 'class A { int mine; }\n')
  await writeFileIn(ctx.repo, 'src/b.cs', 'class B { int other; int mine; }\n')
  await takeCheck(ctx, slice, ['src/a.cs', 'src/b.cs'])
  await writeModuleDoc(ctx, [slice], {
    workspaces: {
      main: {
        name: 'main',
        vcs: 'p4',
        root: ctx.repo,
        p4: { client: 'test-client', clientRoot: dirname(ctx.repo) },
        build: [],
        tests: []
      }
    },
    cls: {
      main: {
        number: 100,
        description: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        files: { 'src/a.cs': ['A1'], 'src/b.cs': ['A1', 'T1'] },
        previous: []
      }
    }
  })
  return ctx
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

/** One P4 workspace on a plain repository, with the module document pointing at a changelist. */
async function p4WorkspaceDoc(ctx, slice, files) {
  await writeModuleDoc(ctx, [slice], {
    workspaces: {
      main: {
        name: 'main',
        vcs: 'p4',
        root: ctx.repo,
        p4: { client: 'test-client', clientRoot: dirname(ctx.repo) },
        build: [],
        tests: []
      }
    },
    cls: {
      main: {
        number: 100,
        description: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        files,
        previous: []
      }
    }
  })
}

/** Read the fake server state back. */
async function p4State(ctx) {
  return JSON.parse(await readFile(ctx.statePath, 'utf8'))
}

/**
 * The arguments of every `revert` the fake server saw, with the global arguments cut off: only this
 * shape shows whether the content-preserving `-k` was there.
 * @param state - fake server state
 * @returns one array per revert call
 */
function revertArgsOf(state) {
  return (state.calls ?? [])
    .map((call) => (Array.isArray(call) ? call.slice(call.indexOf('revert') + 1) : []))
    .filter((args, index) => Array.isArray(state.calls[index]) && state.calls[index].includes('revert'))
}

test('P4 reverts the file whose content is the submitted one', async (t) => {
  const ctx = await p4Scenario(t)
  const result = await revert({
    moduleDir: ctx.moduleDir,
    sliceId: 'A1',
    userQuote: '退回这个 P4 改动'
  }, ctx.context)
  assert.equal(result.ok, true, result.text)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, ['src/a.cs'])
  assert.deepEqual(saved.revert.p4Kept, ['src/b.cs'])
  const state = JSON.parse(await readFile(ctx.statePath, 'utf8'))
  // The action only ever sends the content-preserving form.
  assert.deepEqual(state.reverted, [['-k', '-c', '100', 'src/a.cs']])
})

test('P4 keeps the file another slice changed in the changelist', async (t) => {
  const ctx = await p4Scenario(t)
  const result = await revert({
    moduleDir: ctx.moduleDir,
    sliceId: 'A1',
    userQuote: '退回这个 P4 改动'
  }, ctx.context)
  assert.equal(result.ok, true, result.text)

  // Both files are reverted on disk; the changelist bookkeeping drops this slice everywhere.
  assert.equal(await readFile(join(ctx.repo, 'src/a.cs'), 'utf8'), 'class A { }\n')
  assert.equal(await readFile(join(ctx.repo, 'src/b.cs'), 'utf8'), 'class B { int other; }\n')
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.revert.p4Kept.includes('src/b.cs'), true)
  const clsFiles = (await readModuleDoc(ctx)).cls.main.files
  assert.equal(Object.hasOwn(clsFiles, 'src/a.cs'), false)
  assert.deepEqual(clsFiles['src/b.cs'], ['T1'])
  assert.match(result.text, /P4/)
  assert.match(result.text, /src\/b\.cs/)
})

test('P4 leaves a file alone when its non-UTF-8 bytes differ', async (t) => {
  const root = await tempDir(t, 'slice-module-revert-gbk-')
  const repo = join(root, 'client', 'work')
  await initRepo(repo)
  await gitOutput(repo, ['config', 'core.autocrlf', 'false'])
  // Two GBK byte strings that decode to the very same UTF-8 text: a string comparison calls them
  // equal, a byte comparison does not.
  const zhong = Buffer.from([0x2f, 0x2f, 0xd6, 0xd0, 0x0a])
  const guo = Buffer.from([0x2f, 0x2f, 0xb9, 0xfa, 0x0a])
  assert.equal(zhong.toString('utf8'), guo.toString('utf8'))
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src', 'a.cs'), guo)
  await commitAll(repo, 'base')
  const moduleDir = join(root, 'modules', 'demo')
  await mkdir(moduleDir, { recursive: true })
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const ctx = { root, repo, moduleDir, gitDir }
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFile(join(repo, 'src', 'a.cs'), Buffer.concat([guo, Buffer.from('// slice\n')]))
  await takeCheck(ctx, slice, ['src/a.cs'])

  const fakePath = join(root, 'fake-p4.mjs')
  await writeFile(fakePath, FAKE_P4, 'utf8')
  const statePath = join(root, 'fake-p4-state.json')
  await writeJson(statePath, { have: { 'src/a.cs': { base64: zhong.toString('base64') } } })
  const context = { p4: { bin: process.execPath, prefixArgs: [fakePath], env: { FAKE_P4_STATE: statePath } } }
  await writeModuleDoc(ctx, [slice], {
    workspaces: {
      main: {
        name: 'main',
        vcs: 'p4',
        root: repo,
        p4: { client: 'test-client', clientRoot: dirname(repo) },
        build: [],
        tests: []
      }
    },
    cls: {
      main: {
        number: 100,
        description: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        files: { 'src/a.cs': ['A1'] },
        previous: []
      }
    }
  })

  const result = await revert({ moduleDir, sliceId: 'A1', userQuote: '退回' }, context)
  assert.equal(result.ok, true, result.text)
  // The reverse apply restored the baseline bytes; the changelist keeps the file because its
  // submitted content is different.
  assert.deepEqual(await readFile(join(repo, 'src', 'a.cs')), guo)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, [])
  assert.deepEqual(saved.revert.p4Kept, ['src/a.cs'])
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(state.reverted, undefined)
})

test('changelist ownership added during the revert is kept', async (t) => {
  const ctx = await p4Scenario(t)
  const modulePath = join(ctx.moduleDir, 'module.json')

  // Another Slice's check adds its ownership while the revert is still running.
  const concurrentUpdate = async (moduleDir, revision, mutate) => {
    const doc = JSON.parse(await readFile(modulePath, 'utf8'))
    doc.cls.main.files['src/a.cs'] = ['A1', 'T2']
    const draft = structuredClone(doc)
    mutate(draft)
    await writeJson(modulePath, draft)
    return { module: draft, docWarning: null }
  }
  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' }, {
    ...ctx.context,
    updateModule: concurrentUpdate
  })
  assert.equal(result.ok, true, result.text)
  const saved = await readModuleDoc(ctx)
  assert.deepEqual(saved.cls.main.files['src/a.cs'], ['T2'])
  assert.deepEqual(saved.cls.main.files['src/b.cs'], ['T1'])
})

test('a save during the changelist read keeps the file away from p4 revert', async (t) => {
  const ctx = await p4Scenario(t)
  // While the slow `p4 print` is answering, the user saves this file and another Slice takes it over.
  await writeJson(ctx.statePath, {
    ...(await p4State(ctx)),
    duringPrint: {
      writeFile: join(ctx.repo, 'src/a.cs'),
      content: 'class A { int userSaved; }\n',
      modulePath: join(ctx.moduleDir, 'module.json'),
      owners: { 'src/a.cs': ['T2'], 'src/b.cs': ['A1', 'T1'] }
    }
  })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' }, ctx.context)
  assert.equal(result.ok, true, result.text)
  // Nothing destructive was sent to the server.
  const state = await p4State(ctx)
  assert.equal(state.reverted, undefined)
  assert.deepEqual(state.calls.filter((call) => call.includes('revert')), [])
  // The content the user saved during the read is still on disk.
  assert.equal(await readFile(join(ctx.repo, 'src/a.cs'), 'utf8'), 'class A { int userSaved; }\n')
  // The ownership another action recorded while the revert ran is not rolled back.
  const doc = await readModuleDoc(ctx)
  assert.deepEqual(doc.cls.main.files['src/a.cs'], ['T2'])
  const saved = doc.slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, [])
  assert.equal(saved.revert.p4Kept.includes('src/a.cs'), true)
})

test('a file saved during the changelist read is compared by the bytes read afterwards', async (t) => {
  const ctx = await p4Scenario(t)
  // The same save, but the ownership stays as it was: only the fresh byte comparison can keep it.
  await writeJson(ctx.statePath, {
    ...(await p4State(ctx)),
    duringPrint: { writeFile: join(ctx.repo, 'src/a.cs'), content: 'class A { int userSaved; }\n' }
  })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' }, ctx.context)
  assert.equal(result.ok, true, result.text)
  const state = await p4State(ctx)
  assert.deepEqual(state.calls.filter((call) => call.includes('revert')), [])
  assert.equal(await readFile(join(ctx.repo, 'src/a.cs'), 'utf8'), 'class A { int userSaved; }\n')
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, [])
  assert.deepEqual([...saved.revert.p4Kept].sort(), ['src/a.cs', 'src/b.cs'])
})

test('an added file the reverse apply removed leaves the changelist without a submitted revision', async (t) => {
  const ctx = await p4Setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/new.cs', 'class New { }\n')
  await takeCheck(ctx, slice, ['src/new.cs'])
  await p4WorkspaceDoc(ctx, slice, { 'src/new.cs': ['A1'] })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回新增的文件' }, ctx.context)
  assert.equal(result.ok, true, result.text)
  // The file is gone from the work tree, and the changelist record went with it.
  await assert.rejects(() => readFile(join(ctx.repo, 'src/new.cs')), { code: 'ENOENT' })
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, ['src/new.cs'])
  assert.deepEqual(saved.revert.p4Kept, [])
  assert.deepEqual((await p4State(ctx)).reverted, [['-k', '-c', '100', 'src/new.cs']])
})

test('the changelist command keeps the work tree bytes when a save lands in the last window', async (t) => {
  const ctx = await p4Scenario(t)
  // The ownership stays as it is; the save lands after the byte comparison, just before the server
  // answers the command - the window the plugin cannot look at again.
  await writeJson(ctx.statePath, {
    ...(await p4State(ctx)),
    beforeRevert: { writeFile: join(ctx.repo, 'src/a.cs'), content: 'class A { int savedAtTheEnd; }\n' }
  })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' }, ctx.context)
  assert.equal(result.ok, true, result.text)
  const state = await p4State(ctx)
  // Only the content-preserving form went out; the destructive one never did.
  assert.deepEqual(state.reverted, [['-k', '-c', '100', 'src/a.cs']])
  assert.deepEqual(revertArgsOf(state), [['-k', '-c', '100', 'src/a.cs']])
  // The bytes are still the ones the save wrote, not the submitted revision.
  assert.equal(await readFile(join(ctx.repo, 'src/a.cs'), 'utf8'), 'class A { int savedAtTheEnd; }\n')
})

test('a server that refuses the content-preserving form leaves the file open instead of reverting', async (t) => {
  const ctx = await p4Scenario(t)
  await writeJson(ctx.statePath, { ...(await p4State(ctx)), rejectKeepRevert: true })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' }, ctx.context)
  assert.equal(result.ok, true, result.text)
  const state = await p4State(ctx)
  // No fallback: the destructive form was never sent, and nothing was recorded as reverted.
  assert.equal(state.reverted, undefined)
  assert.deepEqual(revertArgsOf(state), [['-k', '-c', '100', 'src/a.cs']])
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, [])
  assert.equal(saved.revert.p4Kept.includes('src/a.cs'), true)
  assert.match(result.text, /请你手动处理/)
  // The file itself still holds the reverse-applied content; nothing was thrown away.
  assert.equal(await readFile(join(ctx.repo, 'src/a.cs'), 'utf8'), 'class A { }\n')
})

test('an ownership change alone keeps the file in the changelist', async (t) => {
  const ctx = await p4Scenario(t)
  // Only the recorded ownership moves to another Slice; the bytes never change.
  await writeJson(ctx.statePath, {
    ...(await p4State(ctx)),
    duringPrint: {
      modulePath: join(ctx.moduleDir, 'module.json'),
      owners: { 'src/a.cs': ['T2'], 'src/b.cs': ['A1', 'T1'] }
    }
  })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' }, ctx.context)
  assert.equal(result.ok, true, result.text)
  const state = await p4State(ctx)
  assert.equal(state.reverted, undefined)
  const doc = await readModuleDoc(ctx)
  assert.deepEqual(doc.cls.main.files['src/a.cs'], ['T2'])
  const saved = doc.slices.find((item) => item.id === 'A1')
  assert.deepEqual(saved.revert.p4Reverted, [])
  assert.equal(saved.revert.p4Kept.includes('src/a.cs'), true)
})

test('the restore list of a P4 slice is the tree difference, without untouched companions', async (t) => {
  const ctx = await p4Setup(t)
  // An untouched companion of a changed file: P4 keeps one, this Slice never changed it.
  await writeFileIn(ctx.repo, 'src/a.cs.meta', 'guid: 1\n')
  await writeFileIn(ctx.repo, 'src/gone.txt', 'gone base\n')
  await commitAll(ctx.repo, 'companion')
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.cs', 'class A { int mine; }\n')
  // The Slice also deletes a file; the empty directory on its name makes the reverse apply fail after
  // the other entries were already written, on every platform and without an outside process.
  const blocker = await blockWithDirectory(ctx.repo, 'src/gone.txt')
  await writeFileIn(ctx.repo, 'src/a.cs', 'class A { int mine; }\n')
  await takeCheck(ctx, slice, ['src/a.cs', 'src/gone.txt'])
  await p4WorkspaceDoc(ctx, slice, { 'src/a.cs': ['A1'], 'src/gone.txt': ['A1'] })

  const error = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' }, ctx.context).then(
    () => null,
    (thrown) => thrown
  )
  assert.notEqual(error, null, 'the reverse apply should have failed on the blocking directory')
  assert.match(String(error.message), /退回失败/)
  // The failure really came after a partial write: the recovery put the already-written file back.
  assert.equal(recoveryRestoredSomething(error.message), true, String(error.message))
  // The recovery names exactly the tree difference; the companion is not a restore candidate.
  assert.match(String(error.message), /恢复清单：src\/a\.cs、src\/gone\.txt/)
  assert.equal(String(error.message).includes('.meta'), false, String(error.message))
  // And the companion is still there, untouched by the recovery.
  assert.equal(await readFile(join(ctx.repo, 'src/a.cs.meta'), 'utf8'), 'guid: 1\n')
  // The blocking directory is still a directory: the recovery never wrote through it.
  assert.equal(await readFile(join(blocker, 'no-such-file'), 'utf8').then(() => true, () => false), false)
  assert.equal(await readFile(join(ctx.repo, 'src/gone.txt'), 'utf8').then(() => 'file', () => 'directory'), 'directory')
})
