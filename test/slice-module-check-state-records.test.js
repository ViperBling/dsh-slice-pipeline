import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll,
  fakeAgentTeams,
  fakeTools,
  fileAgentTeams,
  initParams,
  initRepo,
  outlineSlices,
  reviewResult,
  tempDir,
  writeDelivery,
  writeFileIn,
  writeReview
} from './helpers/slice-module.js'
import {
  patchModule
} from './helpers/pending-check.js'
import { createHash } from 'node:crypto'
import { checkViewOf, readVerifiedPatch } from '../lib/slice-module/check-record.js'
import { fakeJobs } from './helpers/fake-jobs.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
}

function makeTool({ teams, tools, jobs = null, config = CONFIG }) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    getJobs: jobs === null ? undefined : () => jobs,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

/** A repository with two functions, plus an initialised module and an approved two-slice outline. */
async function setupWorld(t, {
  design = {},
  build = [],
  tests = [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }],
  jobs = null,
  boardState = null
} = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 1;',
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  // A shared board state file is what makes the side effects of one run visible to a test that ran the
  // action in another process; the in-memory board is the default everywhere else.
  const board = boardState === null ? fakeAgentTeams() : fileAgentTeams(boardState)
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, jobs })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build, tests }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  const task = board.teams.getTask(EXEC.agent, started.designTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: started.designTaskId, expectedRevision: task.revision, action: 'claim' })
  await writeFileIn(moduleDir, 'S01/design.md', '# 设计稿\n')
  await writeFile(join(moduleDir, 'S01/design.json'), `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: [],
    ...design
  }, null, 2)}\n`, 'utf8')
  await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, EXEC)
  await tool.execute({ action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做' }, EXEC)
  const implTaskId = board.teams.listTasks().find((item) => item.subject.includes('实现')).id
  const implTask = board.teams.getTask(EXEC.agent, implTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: implTaskId, expectedRevision: implTask.revision, action: 'claim' })
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 2;',
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
  await writeDelivery(resultPathOf(moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  return { root, repo, moduleDir, tool, teams: board.teams, tools }
}

function resultPathOf(moduleDir, sliceId = 'S01') {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Run one check action in the foreground. */
async function runCheck(world) {
  return world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
}

/** Render one review round and write the result the Reviewer would hand back. */
async function reviewRound(world, body = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...body }))
  return rendered
}

/** Rewrite the record the module names for the last check of a Slice. */
async function rewriteLastRecord(moduleDir, change) {
  const stored = await readModule(moduleDir)
  const check = stored.slices[0].checks.at(-1)
  const path = check.checkFile
  const record = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, `${JSON.stringify(change(record), null, 2)}\n`, 'utf8')
  return { check, path, record }
}

test('review-render and review-ingest refuse a record that belongs to another run', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  // The module names one run per check; a record of another run describes other bytes.
  await rewriteLastRecord(world.moduleDir, (record) => ({ ...record, runId: 'other-run' }))
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行/
  )
})

test('review-ingest refuses a record that belongs to another run', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)

  await rewriteLastRecord(world.moduleDir, (record) => ({ ...record, runId: 'other-run' }))
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
    }, EXEC),
    /不是同一次运行/
  )
})

test('one missing run mark is already a mismatch, and only an old pair without marks is read', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await reviewRound(world)
  const resultPath = join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const sliceDir = join(world.moduleDir, 'S01')
  const original = await rewriteLastRecord(world.moduleDir, (record) => record)
  const slice = (await readModule(world.moduleDir)).slices[0]

  // The module carries the run mark and the file does not: it cannot be shown that the two belong
  // together, so the record is refused instead of being read as an old one.
  await rewriteLastRecord(world.moduleDir, ({ runId, ...rest }) => rest)
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行|没有记运行标记/
  )

  // The other way round: the file has the mark and the module entry does not. The record still sits
  // under a private name, and a private name may not stand in for an old record, so this is refused
  // before the two marks are even compared.
  await rewriteLastRecord(world.moduleDir, () => original.record)
  await patchModule(world.moduleDir, (stored) => { delete stored.slices[0].checks[0].runId })
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行|私有记录名/
  )

  // A record written before any run mark existed registers no artifact at all: no mark, no commit, no
  // digest, no patch path. Only that shape may mean "there is no patch to show", and it is asked of the
  // reader directly because by the time an action runs it always has a commit to compare the review with.
  const bareRecord = { ...original.record }
  for (const key of ['runId', 'patchPath', 'patchSha256', 'snapshot']) delete bareRecord[key]
  const bareView = checkViewOf(slice, { n: 1 }, bareRecord)
  const read = await readVerifiedPatch({
    sliceId: 'S01', status: 'reviewed', view: bareView, checkFilePath: join(sliceDir, 'check-1.json')
  })
  assert.equal(read.kind, 'oldest')
  assert.equal(read.path, null)
  assert.equal(read.patchStats, null)

  // The same view with only the run mark put back is not old data any more: a record that belongs to a run
  // has to carry its anchors, so stripping them cannot turn it into "there is no patch".
  const runMarked = await readVerifiedPatch({
    sliceId: 'S01', status: 'reviewed',
    view: checkViewOf(slice, { n: 1 }, { ...bareRecord, runId: 'a-run' }),
    checkFilePath: join(sliceDir, 'check-1.json')
  }).then(() => null, (thrown) => thrown)
  assert.ok(runMarked !== null, '带运行标记又双失锚的记录不能当旧数据')
  assert.doesNotMatch(String(runMarked.message), /没有 patch/)

  // A record that registers a patch path but no digest is not old data: a registered artifact has to be
  // readable and verifiable, so the reader stops instead of calling it "no patch".
  // The module still publishes a digest and a commit; only the record lost its own digest.
  const halfView = checkViewOf(slice, slice.checks[0], { ...original.record, patchSha256: undefined })
  const half = await readVerifiedPatch({
    sliceId: 'S01', status: 'reviewed', view: halfView, checkFilePath: join(sliceDir, 'check-1.json')
  }).then(() => null, (thrown) => thrown)
  assert.ok(half !== null, '写了 patch 路径却没有摘要不能当成没有 patch')
  assert.match(String(half.message), /摘要/)
})

test('a record path outside the Slice is refused at every action that reads it', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const outside = join(world.moduleDir, 'outside-check.json')
  const inside = checked.checkFile
  await writeFile(outside, await readFile(inside, 'utf8'), 'utf8')
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].checkFile = outside })

  for (const action of [
    { action: 'review-render' },
    { action: 'evidence-add', evidenceKind: 'manual', by: 'lead', caption: '看过了' }
  ]) {
    await assert.rejects(
      () => world.tool.execute({ moduleDir: world.moduleDir, sliceId: 'S01', ...action }, EXEC),
      /Slice 目录之外/,
      `动作 ${action.action} 应当拒绝 Slice 外的记录`
    )
  }
  assert.equal((await readFile(outside, 'utf8')).length > 0, true)
  // The record of the Slice itself is untouched: nothing wrote to either copy.
  assert.equal(JSON.parse(await readFile(inside, 'utf8')).n, 1)
})

test('a record that does not match its place in checks is refused instead of being read', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // The entry sits at position 1 but claims to be check 2, and a file of that number is there too.
  const stray = join(world.moduleDir, 'S01', 'check-2.json')
  await writeFile(stray, JSON.stringify({ n: 2, runId: '', passed: true }), 'utf8')
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].checks[0].n = 2
    stored.slices[0].checks[0].checkFile = stray
  })
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /和它在这个列表里的位置对不上/
  )
})

test('a run-marked entry with no record path is refused instead of falling back to a shared name', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  // The shared name of the same run exists, but a run-marked entry may not fall back to it.
  await writeFile(join(world.moduleDir, 'S01', 'check-1.json'),
    await readFile(check.checkFile, 'utf8'), 'utf8')
  await patchModule(world.moduleDir, (draft) => { delete draft.slices[0].checks[0].checkFile })
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /却没有记下记录文件的位置/
  )
})

test('a missing record says what to do, and says the checked action cannot be re-run here', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  await rm(check.checkFile, { force: true })
  await patchModule(world.moduleDir, (draft) => { draft.slices[0].status = 'accepted' })

  const error = await world.tool.execute({ action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '取证不到时不能记成已提交')
  const message = String(error.message)
  // The expected path, the run mark and the fact that this state cannot go back through `check`.
  assert.ok(message.includes(check.checkFile), message)
  assert.ok(message.includes(check.runId), message)
  assert.match(message, /已验收/)
  assert.match(message, /不能重新 check/)
  // And the Slice keeps its state, so the user can decide instead of being stuck in a silent failure.
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a broken record is reported with a way forward instead of only the parse error', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  await writeFile(check.checkFile, '{ not json', 'utf8')
  const error = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null)
  const message = String(error.message)
  assert.match(message, /不是合法 JSON/)
  assert.ok(message.includes(check.checkFile), message)
  assert.match(message, /重新 check/, message)
})

test('a patch whose bytes no longer match the record stops the reader instead of describing it', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  const slice = (await readModule(world.moduleDir)).slices[0]
  const record = JSON.parse(await readFile(slice.checks[0].checkFile, 'utf8'))
  // The name of the patch is private to this run, and its digest is what the reader compares against.
  assert.equal(record.patchPath, join(world.moduleDir, 'S01', `patch-1.${slice.checks[0].runId}.patch`))
  const original = await readFile(record.patchPath, 'latin1')
  // Another run with the same check number would have written different bytes; this is what that looks
  // like when a shared name is used instead of a run-private one.
  await writeFile(record.patchPath, 'diff --git a/other.txt b/other.txt', 'latin1')
  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '摘要对不上时不能用这份 patch')
  assert.match(String(error.message), /对不上/)

  // With the bytes back in place the same call works again.
  await writeFile(record.patchPath, original, 'latin1')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
})

test('the module never gets a pointer to a record that was not written first', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '慢一点的测试', command: 'node -e "setTimeout(() => {}, 500)"', timeoutMinutes: 30 }]
  })
  const sliceDir = join(world.moduleDir, 'S01')
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)

  // The barrier is a state of the module, not a delay: once the pending claim is there the run is
  // about to write its evidence. Blocking that exact path makes the evidence write fail at the one
  // place that matters, so the question "can the pointer appear before the record" is asked directly.
  let pending = null
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const stored = await readModule(world.moduleDir)
    pending = stored.slices[0].pendingCheck
    if (pending !== null && pending !== undefined) break
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  assert.ok(pending !== null && pending !== undefined, '检查应当已经写下待完成的认领')
  const blockedPath = join(sliceDir, `check-${pending.n}.${pending.runId}.json`)
  await mkdir(blockedPath)

  await jobs.wait(started.jobId)
  const failed = await readModule(world.moduleDir)
  const failedSlice = failed.slices[0]
  // The evidence could not be written, so no pointer may have been published: the module is exactly
  // where it was, with no check recorded and no reference to a file that is not there.
  assert.equal(failedSlice.checks.length, 0, JSON.stringify(failedSlice.checks))
  assert.notEqual(failedSlice.status, 'checked')

  // With the block gone the same run publishes both together, and the pointer resolves.
  await rm(blockedPath, { recursive: true, force: true })
  const again = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(again.ok, true, again.text ?? again.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks.at(-1)
  assert.equal(typeof check.checkFile, 'string')
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  assert.equal(record.runId, check.runId)
  assert.equal(record.n, check.n)
})

test('a record and a patch restored together from elsewhere are refused, because the module is the anchor', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  // Another diff, and a record that describes that diff perfectly: the two agree with each other but not
  // with what the module published, which is exactly the case a self-consistent pair cannot be caught by.
  const otherPatch = 'diff --git a/other.txt b/other.txt\n--- a/other.txt\n+++ b/other.txt\n@@ -1 +1 @@\n-a\n+b\n'
  await writeFile(record.patchPath, otherPatch, 'latin1')
  const digest = createHash('sha256').update(Buffer.from(otherPatch, 'latin1')).digest('hex')
  await writeFile(check.checkFile, `${JSON.stringify({ ...record, patchSha256: digest }, null, 2)}\n`, 'utf8')

  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '自洽但与模块不符的一对必须被拒')
  assert.match(String(error.message), /摘要|不是同一次检查/)
})

test('a record whose own digest was removed is refused by the digest gate, with the state untouched', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  // The Slice is where report is allowed, so a failure below can only come from the digest gate and not
  // from a state check that would reject anyway.
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const { patchSha256, ...withoutDigest } = record
  assert.equal(typeof patchSha256, 'string')
  await writeFile(check.checkFile, `${JSON.stringify(withoutDigest, null, 2)}
`, 'utf8')

  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '记录少了模块记着的摘要时必须停下')
  // The reason has to name the missing digest, not some unrelated state gate.
  assert.match(String(error.message), /记录里却没有/)
  assert.match(String(error.message), /摘要/)
  // Nothing moved: still reviewed, still no report, and the record file is exactly what the test wrote.
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'reviewed')
  assert.equal(stored.slices[0].report ?? null, null)
  assert.equal(JSON.parse(await readFile(check.checkFile, 'utf8')).patchSha256, undefined)
})

test('a patch that is expected but gone refuses the report instead of claiming nothing changed', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const record = JSON.parse(await readFile(slice.checks.at(-1).checkFile, 'utf8'))
  await rm(record.patchPath, { force: true })

  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '有摘要却找不到 patch 时不能写成「没有改动」')
  assert.match(String(error.message), /不见了/)
  // The Slice did not move on to delivered.
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')
})

test('a record with no patch field is pointed at the record and a trusted copy, never at a patch place', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  // The record still registers the patch through both digests, but the field that says where those bytes
  // live is gone. Nothing may fill it in with the record's own path.
  delete record.patchPath
  await writeFile(check.checkFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].status = 'accepted' })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '缺了 patch 路径的记录不能用来记提交')
  const message = String(error.message)
  // Where the record is, which field is wrong, and where a good value could come from.
  assert.ok(message.includes(check.checkFile), message)
  assert.match(message, /patchPath/)
  assert.match(message, /可信的备份/)
  // Never the dangerous instruction: the JSON record is not a patch destination, and no patch should be
  // dropped at that path.
  assert.doesNotMatch(message, /把那次检查留下的 patch 文件放回/)
  assert.ok(!message.includes(`放回 ${check.checkFile}`), message)
  // The state cannot check again, so the reply may not offer that either.
  assert.match(message, /不能重新 check/)
  assert.doesNotMatch(message, /重新 check 一次生成新记录/)
})

test('a missing patch of a closed slice is restored at its own path and is not a reason to re-check', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const record = JSON.parse(await readFile(slice.checks.at(-1).checkFile, 'utf8'))
  assert.equal(typeof record.patchPath, 'string')
  await rm(record.patchPath, { force: true })
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].status = 'accepted' })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null)
  const message = String(error.message)
  // The path really is the patch's own place, so putting that patch back is exactly the right step.
  assert.ok(message.includes(record.patchPath), message)
  assert.ok(message.includes(`放回 ${record.patchPath}`), message)
  // But the state is closed: re-checking is not offered, and the reply says so once, in one place.
  assert.match(message, /不能重新 check/)
  assert.doesNotMatch(message, /重新 check 一次生成新记录/)
})

test('a record reached through a dangling link is answered about the link, not about writing through it', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  // The record becomes a link whose target is gone. Putting a file back "at that path" would write through
  // the link, so the reply has to talk about the link instead.
  const target = join(world.moduleDir, 'S01', 'moved-away.json')
  await rm(check.checkFile, { force: true })
  try {
    await symlink(target, check.checkFile, 'file')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建符号链接（${error?.code ?? '未知错误'}）`)
    return
  }
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].status = 'accepted' })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '悬空链接不能被当成正常的记录')
  const message = String(error.message)
  assert.match(message, /链接/)
  assert.match(message, /普通文件/)
  // Not the copy-through-the-link advice, and no offer to check a closed Slice again.
  assert.ok(!message.includes(`放回 ${check.checkFile}`), message)
  assert.match(message, /不能重新 check/)
})

test('a review result with no package count cannot be rebuilt from a broken record', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const recordPath = slice.checks.at(-1).checkFile
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  // A record whose patch path is not text at all: it registers an artifact that cannot be read, so it may
  // not be summarised as "this check changed nothing".
  await writeFile(recordPath, `${JSON.stringify({ ...record, patchPath: 42 }, null, 2)}\n`, 'utf8')
  // The review record does not know how many questions the package had, which is the one case where the
  // result is checked against a list rebuilt from the patch.
  await patchModule(world.moduleDir, (stored) => {
    delete stored.slices[0].reviews[0].checklistSize
  })

  const failure = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(failure !== null, '读不出 patch 的记录不能用来判这一轮')
  // The reader underneath already names the tool, so the action may not name it a second time: one
  // `slice_module：` and nothing else, even though the message travelled through two layers.
  assert.match(String(failure.message), /不是文本/)
  assert.ok(String(failure.message).startsWith('slice_module：'), failure.message)
  assert.equal(String(failure.message).includes('slice_module：slice_module：'), false, failure.message)
  // Nothing was taken in: the round is still waiting for a result it can be judged against.
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].reviews[0].ingestedAt ?? null, null)
  assert.equal(after.slices[0].status, 'reviewing')
})
