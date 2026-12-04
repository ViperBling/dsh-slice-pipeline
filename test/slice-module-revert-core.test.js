import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { orderPatch } from '../lib/slice-module/patch-order.js'
import { revert } from '../lib/slice-module/revert-actions.js'
import {
  diffCommits, ensureSnapshotRepo, setRef, snapshotCommit, snapshotDir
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
