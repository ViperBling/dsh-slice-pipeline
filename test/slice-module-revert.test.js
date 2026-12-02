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

/** A patch that only lists file headers, enough for the "other slice touched this file" lookup. */
function filesOnlyPatch(files) {
  return files.map((file) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    '-old value',
    '+new value'
  ].join('\n')).join('\n') + '\n'
}

/**
 * Give one Slice a published check whose patch lists the given files: the `checks` entry names the
 * record, the record names the patch, exactly as a real check writes them.
 */
async function publishCheck(ctx, slice, files) {
  const n = 1
  const runId = 'other-run'
  const text = filesOnlyPatch(files)
  await writeFileIn(ctx.moduleDir, `${slice.id}/patch-${n}.${runId}.patch`, text)
  const patchPath = join(ctx.moduleDir, slice.id, `patch-${n}.${runId}.patch`)
  const patchSha256 = sha256(Buffer.from(text, 'utf8'))
  const commit = 'e'.repeat(40)
  const at = '2026-01-01T00:00:00.000Z'
  const checkFile = join(ctx.moduleDir, slice.id, `check-${n}.${runId}.json`)
  await writeJson(checkFile, { n, runId, at, snapshot: commit, patchPath, patchSha256, passed: true })
  slice.checks = [{ n, runId, at, commit, filesTouched: [...files], passed: true, patchSha256, checkFile }]
  return slice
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

test('revert puts the checked change back and records the quote', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1', title: '状态文件' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await writeFileIn(ctx.repo, 'src/added.js', 'export const added = true\n')
  await takeCheck(ctx, slice, ['src/a.js', 'src/added.js'])
  await writeModuleDoc(ctx, [slice])

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '这个先退回' })
  assert.equal(result.ok, true, result.text)
  assert.equal(result.action, 'revert')
  assert.deepEqual([...result.files].sort(), ['src/a.js', 'src/added.js'])

  // The work tree is back to the baseline: the edit is gone and the added file is removed.
  assert.equal(await readFile(join(ctx.repo, 'src/a.js'), 'utf8'), fileText(BASE_LINES))
  await assert.rejects(() => readFile(join(ctx.repo, 'src/added.js')), { code: 'ENOENT' })
  assert.equal(await readFile(join(ctx.repo, 'src/keep.txt'), 'utf8'), 'keep\n')

  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'reverted')
  assert.equal(saved.revertQuote, '这个先退回')
  assert.equal(typeof saved.revertedAt, 'string')
  assert.equal(saved.blockedReason, null)
  assert.equal(saved.revert.fromCheck, 1)
  assert.deepEqual([...saved.revert.files].sort(), ['src/a.js', 'src/added.js'])
  assert.deepEqual(saved.revert.changedSinceCheck, [])
  assert.deepEqual(saved.revert.p4Reverted, [])
  assert.deepEqual(saved.revert.p4Kept, [])
  assert.match(result.text, /退回的文件/)
  assert.match(result.text, /这个 Slice 退回后不能重新开工/)

  // The reversed patch is kept next to the check patch for the record.
  const revertPatch = await readFile(join(ctx.moduleDir, 'A1', 'A1-revert.patch'), 'latin1')
  assert.match(revertPatch, /diff --git a\/src\/a\.js b\/src\/a\.js/)
})

test('a later slice keeps its own change when the earlier one is reverted', async (t) => {
  const ctx = await setup(t)
  const first = sliceRecord({ id: 'A1', status: 'delivered' })
  await takeBaseline(ctx, first)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // first edit')))
  await takeCheck(ctx, first, ['src/a.js'])

  // The second slice starts on top of the first one and edits a far line.
  const second = sliceRecord({ id: 'A2', status: 'implementing' })
  await takeBaseline(ctx, second)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLines(
    [2, 'const value3 = 300 // first edit'],
    [26, 'const value27 = 2700 // second edit']
  )))
  await takeCheck(ctx, second, ['src/a.js'])
  await writeModuleDoc(ctx, [first, second])

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '先退回第一个' })
  assert.equal(result.ok, true, result.text)
  const text = await readFile(join(ctx.repo, 'src/a.js'), 'utf8')
  assert.equal(text.includes('first edit'), false, 'the reverted change is still in the file')
  assert.equal(text.includes('const value27 = 2700 // second edit'), true, 'the later change was reverted too')
  assert.ok(result.changedSinceCheck.includes('src/a.js'))
  assert.match(result.text, /检查之后工作区又有改动/)
})

test('a conflicting revert changes neither the work tree nor module.json', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await takeCheck(ctx, slice, ['src/a.js'])

  // Another slice of the same module left a patch that touches the same file, and the user edited
  // the same line after the check: reversing this patch would throw that edit away.
  const other = sliceRecord({ id: 'A2', status: 'delivered' })
  await publishCheck(ctx, other, ['src/a.js'])
  await writeModuleDoc(ctx, [slice, other])
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 999 // user edit')))

  const beforeWork = sha256(await readFile(join(ctx.repo, 'src/a.js')))
  const beforeModule = sha256(await readFile(join(ctx.moduleDir, 'module.json')))
  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' })

  assert.equal(result.ok, false)
  assert.equal(result.needsUser, true)
  assert.ok(result.conflicts.length > 0)
  assert.ok(result.conflicts.every((line) => line.startsWith('error:')))
  assert.match(result.text, /冲突/)
  assert.match(result.text, /工作区没有动/)
  assert.deepEqual(result.otherSlices.map((item) => item.id), ['A2'])
  assert.match(result.text, /A2/)

  // Nothing was written at all: the file and the module document are byte for byte the same.
  assert.equal(sha256(await readFile(join(ctx.repo, 'src/a.js'))), beforeWork)
  assert.equal(sha256(await readFile(join(ctx.moduleDir, 'module.json'))), beforeModule)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'implementing')
})

test('edits made after the check stay and are listed in the answer', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await takeCheck(ctx, slice, ['src/a.js'])
  await writeModuleDoc(ctx, [slice])

  // The user writes a new file inside the scope after the check; it is not part of the patch.
  await writeFileIn(ctx.repo, 'src/notes.js', 'export const userNote = true\n')
  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '只退这一个' })
  assert.equal(result.ok, true, result.text)
  assert.equal(await readFile(join(ctx.repo, 'src/a.js'), 'utf8'), fileText(BASE_LINES))
  assert.equal(await readFile(join(ctx.repo, 'src/notes.js'), 'utf8'), 'export const userNote = true\n')
  assert.deepEqual(result.changedSinceCheck, ['src/notes.js'])
  assert.match(result.text, /src\/notes\.js/)
})

test('the downstream slices follow their own state when the dependency is reverted', async (t) => {
  const ctx = await setup(t)
  const upstream = sliceRecord({ id: 'A1', status: 'delivered' })
  await takeBaseline(ctx, upstream)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // upstream edit')))
  await takeCheck(ctx, upstream, ['src/a.js'])
  const planned = sliceRecord({ id: 'B1', status: 'planned', dependsOn: ['A1'] })
  const started = sliceRecord({ id: 'B2', status: 'implementing', dependsOn: ['A1'] })
  const accepted = sliceRecord({ id: 'B3', status: 'accepted', dependsOn: ['A1'] })
  const submitted = sliceRecord({ id: 'B4', status: 'submitted', dependsOn: ['A1'] })
  await writeModuleDoc(ctx, [upstream, planned, started, accepted, submitted])

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '这个做错了，退回' })
  assert.equal(result.ok, true, result.text)
  const module = await readModuleDoc(ctx)
  const byId = new Map(module.slices.map((item) => [item.id, item]))

  // Not started: it could not start anyway, so it stays exactly as it was.
  assert.equal(byId.get('B1').status, 'planned')
  // Already built on the reverted Slice: it waits for the user now.
  assert.equal(byId.get('B2').status, 'blocked')
  assert.equal(byId.get('B2').blockedReason.kind, 'dependency-reverted')
  assert.match(byId.get('B2').blockedReason.detail, /A1 已退回/)
  assert.equal(byId.get('B2').blockedReason.previousStatus, 'implementing')
  // Delivered or submitted work is only mentioned, never changed.
  assert.equal(byId.get('B3').status, 'accepted')
  assert.equal(byId.get('B4').status, 'submitted')
  assert.equal((module.stops ?? []).some((stop) => (
    stop.sliceId === 'B2' && stop.kind === 'dependency-reverted'
  )), true)

  assert.match(result.text, /B2/)
  assert.match(result.text, /等你决定/)
  assert.match(result.text, /B3/)
  assert.match(result.text, /B4/)
})

test('a check without any change only records the new state', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await takeCheck(ctx, slice, [])
  await writeModuleDoc(ctx, [slice])

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '没有改动也退回' })
  assert.equal(result.ok, true, result.text)
  assert.equal(result.patchPath, null)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'reverted')
  assert.equal(saved.revert.patchPath, null)
  assert.deepEqual(saved.revert.files, [])
  assert.match(result.text, /没有改动需要退回/)
})

test('a slice without a check, a submitted slice and a missing quote are refused', async (t) => {
  const ctx = await setup(t)
  const unchecked = sliceRecord({ id: 'A1', status: 'implementing' })
  const submitted = sliceRecord({ id: 'A2', status: 'submitted' })
  submitted.checks.push({ n: 1, commit: 'a'.repeat(40), filesTouched: ['src/a.js'], passed: true })
  const planned = sliceRecord({ id: 'A3', status: 'planned' })
  const reverted = sliceRecord({ id: 'A4', status: 'reverted' })
  await writeModuleDoc(ctx, [unchecked, submitted, planned, reverted])

  await assert.rejects(
    () => revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' }),
    /还没有检查过/
  )
  await assert.rejects(
    () => revert({ moduleDir: ctx.moduleDir, sliceId: 'A2', userQuote: '退' }),
    /已经提交了/
  )
  await assert.rejects(
    () => revert({ moduleDir: ctx.moduleDir, sliceId: 'A3', userQuote: '退' }),
    /还没有改动可退回/
  )
  await assert.rejects(
    () => revert({ moduleDir: ctx.moduleDir, sliceId: 'A4', userQuote: '退' }),
    /已经退回过/
  )
  await assert.rejects(
    () => revert({ moduleDir: ctx.moduleDir, sliceId: 'A1' }),
    /userQuote/
  )
  await assert.rejects(
    () => revert({ moduleDir: 'relative/module', sliceId: 'A1', userQuote: '退' }),
    /必须是绝对路径/
  )
})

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

test('a failed module write reports that the work tree is already reverted', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await takeCheck(ctx, slice, ['src/a.js'])
  await writeModuleDoc(ctx, [slice])
  const before = await readModuleDoc(ctx)

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' }, {
    updateModule: async () => {
      throw new Error('磁盘写失败')
    }
  })
  assert.equal(result.ok, false)
  assert.equal(result.needsUser, true)
  assert.match(result.text, /工作区已经退回/)
  assert.match(result.text, /文件：src\/a\.js/)
  assert.match(result.text, /磁盘写失败/)
  assert.match(result.text, /请先 status/)
  // The work tree is reverted even though the state could not be written.
  assert.equal(await readFile(join(ctx.repo, 'src/a.js'), 'utf8'), fileText(BASE_LINES))
  assert.equal((await readModuleDoc(ctx)).slices[0].status, before.slices[0].status)
})

test('the downstream list is computed from the module read at write time', async (t) => {
  const ctx = await setup(t)
  const upstream = sliceRecord({ id: 'A1', status: 'delivered' })
  await takeBaseline(ctx, upstream)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // upstream')))
  await takeCheck(ctx, upstream, ['src/a.js'])
  const downstream = sliceRecord({ id: 'B2', status: 'implementing', dependsOn: ['A1'] })
  await writeModuleDoc(ctx, [upstream, downstream])
  const modulePath = join(ctx.moduleDir, 'module.json')

  // Another session accepts B2 while the revert is still running.
  const concurrentUpdate = async (moduleDir, revision, mutate) => {
    const doc = JSON.parse(await readFile(modulePath, 'utf8'))
    doc.slices.find((item) => item.id === 'B2').status = 'accepted'
    const draft = structuredClone(doc)
    mutate(draft)
    await writeJson(modulePath, draft)
    return { module: draft, docWarning: null }
  }
  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' }, {
    updateModule: concurrentUpdate
  })
  assert.equal(result.ok, true, result.text)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'B2')
  assert.equal(saved.status, 'accepted')
  assert.equal(saved.blockedReason, undefined)
  assert.match(result.text, /B2（已验收）/)
  assert.equal(/B2（原来是实现中）/.test(result.text), false)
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

test('a check entry pointing at another snapshot is refused before the work tree is touched', async (t) => {
  const ctx = await setup(t)
  const slice = sliceRecord({ id: 'A1' })
  await takeBaseline(ctx, slice)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // slice edit')))
  await takeCheck(ctx, slice, ['src/a.js'])
  // A later snapshot that also holds a change the user made after the check: a real, readable commit.
  await writeFileIn(ctx.repo, 'src/keep.txt', 'keep edited by the user\n')
  const later = await snapshotCommit({
    gitDir: ctx.gitDir,
    workTree: ctx.repo,
    sliceId: slice.id,
    paths: slice.scope,
    parent: slice.checks[slice.checks.length - 1].commit,
    base: slice.snapshots.base,
    message: 'later snapshot'
  })
  // Only the module entry is turned wrong: record, patch bytes and refs all stay as they were.
  slice.checks[slice.checks.length - 1].commit = later.commit
  await writeModuleDoc(ctx, [slice])

  const beforeWork = sha256(await readFile(join(ctx.repo, 'src/a.js')))
  const beforeModule = sha256(await readFile(join(ctx.moduleDir, 'module.json')))
  await assert.rejects(
    () => revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退' }),
    /对不上|不是同一次检查/
  )
  // Neither the Slice's own file nor the user's later edit moved, and the module was not written.
  assert.equal(sha256(await readFile(join(ctx.repo, 'src/a.js'))), beforeWork)
  assert.equal(await readFile(join(ctx.repo, 'src/keep.txt'), 'utf8'), 'keep edited by the user\n')
  assert.equal(sha256(await readFile(join(ctx.moduleDir, 'module.json'))), beforeModule)
  const saved = (await readModuleDoc(ctx)).slices.find((item) => item.id === 'A1')
  assert.equal(saved.status, 'implementing')
  assert.equal(saved.revert, undefined)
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

test('a downstream slice that is already blocked keeps its own stop and reason', async (t) => {
  const ctx = await setup(t)
  const upstream = sliceRecord({ id: 'A1', status: 'delivered' })
  await takeBaseline(ctx, upstream)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // upstream edit')))
  await takeCheck(ctx, upstream, ['src/a.js'])
  const downstream = sliceRecord({ id: 'B1', status: 'blocked', dependsOn: ['A1'] })
  downstream.blockedReason = { kind: 'review-contract', detail: '接口要改', fromStatus: 'reviewing' }
  downstream.usage = { B1: { dispatches: 3, fixRounds: 1 } }
  await writeModuleDoc(ctx, [upstream, downstream], {
    stops: [{
      sliceId: 'B1',
      at: '2026-01-01T00:00:00.000Z',
      kind: 'review-contract',
      detail: '接口要改',
      fromStatus: 'reviewing',
      resolvedAt: null,
      resolution: null
    }]
  })

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' })
  assert.equal(result.ok, true, result.text)
  const doc = await readModuleDoc(ctx)
  const kept = doc.slices.find((item) => item.id === 'B1')
  // The question the user still has to answer is untouched.
  assert.equal(kept.status, 'blocked')
  assert.deepEqual(kept.blockedReason, { kind: 'review-contract', detail: '接口要改', fromStatus: 'reviewing' })
  assert.deepEqual(kept.usage, { B1: { dispatches: 3, fixRounds: 1 } })
  const stops = doc.stops.filter((stop) => stop.sliceId === 'B1')
  assert.equal(stops.length, 1)
  assert.equal(stops[0].resolvedAt, null)
  assert.equal(stops[0].kind, 'review-contract')
  // The user is told about it instead of being handed a changed state.
  assert.match(result.text, /B1/)
  assert.match(result.text, /本来就停着/)
})

test('a downstream slice whose check is in flight keeps its status and pending check', async (t) => {
  const ctx = await setup(t)
  const upstream = sliceRecord({ id: 'A1', status: 'delivered' })
  await takeBaseline(ctx, upstream)
  await writeFileIn(ctx.repo, 'src/a.js', fileText(editedLine(2, 'const value3 = 300 // upstream edit')))
  await takeCheck(ctx, upstream, ['src/a.js'])
  const downstream = sliceRecord({ id: 'B2', status: 'checking', dependsOn: ['A1'] })
  const pending = {
    n: 1,
    runId: 'pending-run',
    jobId: 'job-7',
    startedAt: '2026-01-01T00:00:05.000Z',
    fromStatus: 'implementing',
    background: true
  }
  downstream.pendingCheck = { ...pending }
  downstream.usage = { B2: { dispatches: 2, fixRounds: 0 } }
  await writeModuleDoc(ctx, [upstream, downstream])

  const result = await revert({ moduleDir: ctx.moduleDir, sliceId: 'A1', userQuote: '退回' })
  assert.equal(result.ok, true, result.text)
  const doc = await readModuleDoc(ctx)
  const kept = doc.slices.find((item) => item.id === 'B2')
  // A run in flight owns its own status: taking it over would leave a pending check nobody can finish.
  assert.equal(kept.status, 'checking')
  assert.deepEqual(kept.pendingCheck, pending)
  assert.equal(kept.blockedReason ?? null, null)
  assert.deepEqual(kept.usage, { B2: { dispatches: 2, fixRounds: 0 } })
  assert.equal((doc.stops ?? []).length, 0)
  assert.match(result.text, /B2/)
  assert.match(result.text, /正在检查/)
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
