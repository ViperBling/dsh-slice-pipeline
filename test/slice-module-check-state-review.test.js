import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, fileAgentTeams, initParams, initRepo, outlineSlices, reviewFinding,
  reviewResult, tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import { patchModule, reviewRecord, storedIssue } from './helpers/pending-check.js'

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

/** Path of the record the module names for the last check of one Slice. */
async function lastCheckFileOf(moduleDir, sliceId = 'S01') {
  const stored = await readModule(moduleDir)
  const slice = stored.slices.find((item) => item?.id === sliceId)
  const last = (Array.isArray(slice?.checks) ? slice.checks : []).at(-1)
  assert.ok(last && typeof last.checkFile === 'string', '模块里应当记下这次检查的记录文件')
  return last.checkFile
}

/** Run one check action in the foreground. */
async function runCheck(world) {
  return world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
}

/** Claim the newest task whose subject contains the given word, unless it is already taken. */
async function claimNewest(world, word) {
  const taskId = world.teams.listTasks().filter((task) => task.subject.includes(word)).pop().id
  const task = world.teams.getTask(EXEC.agent, taskId)
  if (task.status !== 'pending') return taskId
  await world.teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
  return taskId
}

/** Change one line of the source file so the next check sees real work. */
async function changeLogic(repo, value) {
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    `  const int32_t first = value + ${value};`,
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
}

/** Render one review round and write the result the Reviewer would hand back. */
async function reviewRound(world, body = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...body }))
  return rendered
}

test('a review round that was never taken back is not the previous round of the next review', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  // A round was handed out, then the work changed and the Lead checked again before taking it back.
  const round1 = await reviewRound(world, { findings: [reviewFinding({ severity: 'yellow', issue: '多一次拷贝' })] })
  assert.equal(round1.round, 1)
  await claimNewest(world, '实现')
  await changeLogic(world.repo, 3)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)

  const round2 = await reviewRound(world)
  assert.equal(round2.round, 2)
  assert.equal(round2.scope, 'full')
})

test('the round after a void round still asks the Reviewer about the fix list of the last real round', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)

  // Round one finds a problem, the Tasker refutes it, and the check passes again.
  const round1 = await reviewRound(world, {
    findings: [reviewFinding({ severity: 'red', issue: '空值会崩', triggerPath: '传 null 就崩' })]
  })
  const ingest1 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round1.resultPath
  }, EXEC)
  assert.equal(ingest1.ok, true, ingest1.text ?? ingest1.reason)
  await claimNewest(world, '修复')
  await changeLogic(world.repo, 3)
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'refuted', how: '传 null 会先被别处挡住', evidence: 'src/logic.cpp:3' }]
  })
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  // Round two is handed out, then the work changes again and round two becomes void.
  const round2 = await reviewRound(world, {
    previous: [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '还是会崩' }]
  })
  assert.equal(round2.round, 2)
  await claimNewest(world, '修复')
  await changeLogic(world.repo, 4)
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '这次真加了判断' }]
  })
  const again = await runCheck(world)
  assert.equal(again.ok, true, again.text ?? again.reason)

  // Round three may not treat the void round as the previous one: it has to ask about round one again.
  const round3 = await reviewRound(world)
  assert.equal(round3.round, 3)
  const packageText = await readFile(round3.packagePath, 'utf8')
  const openIssue = 'S01-R1-1'
  assert.ok(packageText.includes(openIssue), packageText)
  assert.ok(packageText.includes('上一轮的问题和 Tasker 的答复'), packageText)
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round3.resultPath
    }, EXEC),
    // The id lives in a string, so the check for the internal number only sees a fixture value.
    new RegExp(`必须给出 previous.*${openIssue}`)
  )
})

test('a failing evidence registered during a review makes the next review a full one', async (t) => {
  const world = await setupWorld(t, {
    build: [{ name: 'Unity 编译', external: true }]
  })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)

  const round1 = await reviewRound(world)
  assert.equal(round1.round, 1)
  assert.equal(round1.scope, 'full')

  // The user compiles again, it fails, and the Lead registers that while the review is still running.
  const failed = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'user', name: 'Unity 编译', passed: false, output: 'error CS1002: ; expected',
    userQuote: '我又编译了一次，报错了'
  }, EXEC)
  assert.equal(failed.ok, false)
  assert.equal(failed.sendBack, true)
  const duringFailure = await readModule(world.moduleDir)
  assert.equal(duringFailure.slices[0].status, 'implementing')
  // The round that never produced a conclusion is void instead of staying as "the previous round".
  assert.equal(duringFailure.slices[0].reviews[0].invalidated, true)

  await claimNewest(world, '实现')
  await changeLogic(world.repo, 5)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)

  // Nothing was ever reviewed with a conclusion, so the whole range has to be reviewed again.
  const round2 = await reviewRound(world)
  assert.equal(round2.round, 2)
  assert.equal(round2.scope, 'full')
  assert.ok(String(round2.reason).includes('作废'), String(round2.reason))
})

test('the report lists manual evidence with who gave it and what the user said', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  const added = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'manual', by: 'user', caption: '改后画面正常', userQuote: '我看过了没问题'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  const section = markdown.slice(markdown.indexOf('## 附：手动证据'))
  assert.ok(section.includes('改后画面正常'), section)
  assert.ok(section.includes('我看过了没问题'), section)
  assert.ok(section.includes('你手动'), section)
})

test('a check that passes still points at the evidence an external item needs', async (t) => {
  const world = await setupWorld(t, { build: [{ name: 'Unity 编译', external: true }] })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.ok(String(checked.text).includes('evidence-add'), String(checked.text))
  assert.ok(String(checked.text).includes('Unity 编译'), String(checked.text))
  // Once the evidence is there, the next step is the review again.
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)
  await claimNewest(world, '实现')
  await changeLogic(world.repo, 6)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const second = await runCheck(world)
  assert.equal(second.ok, true, second.text ?? second.reason)
})

test('the report says which include exceptions the Tasker declared and what they let through', async (t) => {
  const world = await setupWorld(t)
  // Two includes added out of order: the machine check flags it, and the Tasker declares an exception.
  await writeFileIn(world.repo, 'src/deep.cpp', [
    '#include "zeta.h"',
    '#include "alpha.h"',
    '',
    'int Deep() { return 1; }',
    ''
  ].join('\n'))
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/deep.cpp'],
    includeExceptions: [{ file: 'src/deep.cpp', reason: '沿用旧写法，下一轮一起改' }]
  })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const record = JSON.parse(await readFile(await lastCheckFileOf(world.moduleDir), 'utf8'))
  assert.equal(record.include.excepted.length > 0, true)

  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  const section = markdown.slice(markdown.indexOf('## 附：Tasker 申报的 include 例外'))
  assert.ok(section.includes('以下内容由 Tasker 申报，插件没有核实'), section)
  assert.ok(section.includes('沿用旧写法'), section)
  assert.ok(section.includes('因为上面这些理由被放过的地方'), section)
  assert.ok(section.includes('src/deep.cpp'), section)
  assert.ok(/第 \d+ 行/.test(section), section)
  // The other Tasker-declared section says the same thing.
  const needsUser = markdown.slice(markdown.indexOf('## 附：Tasker 说需要你处理的场景或资产'))
  assert.ok(needsUser.includes('以下内容由 Tasker 申报，插件没有核实'), needsUser)
})

test('a review record that never came back is not used as the base of the next review', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const before = await readModule(world.moduleDir)
  // A round was handed out for this commit, and the result never came back.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].reviews = [reviewRecord({ commit: before.slices[0].checks[0].commit, resultPath: null })]
  })
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // Nothing was ever reviewed, so this round may not be judged as an increment over that record.
  assert.equal(rendered.round, 2)
  assert.equal(rendered.scope, 'full')
})

test('a check voids a review record that never came back whatever status it started from', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const before = await readModule(world.moduleDir)
  // The Slice is back in the implementation step, but a round of the old code is still waiting for a
  // result that can no longer arrive.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].reviews = [reviewRecord({ commit: before.slices[0].checks[0].commit, resultPath: null })]
    stored.slices[0].status = 'implementing'
  })
  await claimNewest(world, '实现')
  await changeLogic(world.repo, 7)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const again = await runCheck(world)
  assert.equal(again.ok, true, again.text ?? again.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)
  assert.ok(String(stored.slices[0].reviews[0].invalidatedReason).length > 0)
})

test('the previous round is the last one whose result came back, not the last one handed out', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  await runCheck(world)
  const before = await readModule(world.moduleDir)
  const lastCommit = before.slices[0].checks[before.slices[0].checks.length - 1].commit
  // A module document written by an older version: round one came back, round two never did, and
  // nothing marked round two as void.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].reviews = [
      reviewRecord({ round: 1, commit: lastCommit, ingestedAt: '2026-02-03T04:01:00.000Z' }),
      reviewRecord({ round: 2, commit: lastCommit, ingestedAt: null })
    ]
    stored.slices[0].issues = [storedIssue({ round: 1, status: 'claimed-fixed' })]
    stored.slices[0].status = 'checked'
  })

  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.round, 3)
  // Round two has no fix list and no issues, so asking about it would silently drop the open question.
  const packageText = await readFile(rendered.packagePath, 'utf8')
  assert.ok(packageText.includes('S01-R1-1'), packageText)
})

test('the report keeps the user quote next to a build the user ran by hand', async (t) => {
  const world = await setupWorld(t, { build: [{ name: 'Unity 编译', external: true }] })
  await runCheck(world)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'user', name: 'Unity 编译', passed: true,
    output: 'Build succeeded', userQuote: '我自己编译过了，没报错', source: 'Unity 编辑器'
  }, EXEC)
  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  assert.ok(markdown.includes('我自己编译过了，没报错'), markdown)
  assert.ok(markdown.includes('Unity 编辑器'), markdown)
  assert.ok(markdown.includes('原话'), markdown)
})

test('manual evidence keeps the place it came from next to what was said', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  const byUser = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'manual', by: 'user', caption: '改后画面正常', userQuote: '我看过了没问题',
    source: '用户现场验收'
  }, EXEC)
  assert.equal(byUser.ok, true, byUser.text ?? byUser.reason)
  const byLead = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'manual', by: 'lead', caption: 'Lead 侧复核过一遍', source: 'Unity 编辑器'
  }, EXEC)
  assert.equal(byLead.ok, true, byLead.text ?? byLead.reason)

  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)

  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  const start = markdown.indexOf('## 附：手动证据')
  const section = markdown.slice(start, markdown.indexOf('\n## 附：', start + 1))
  assert.ok(section.includes('你手动：改后画面正常'), section)
  assert.ok(section.includes('原话：「我看过了没问题」'), section)
  assert.ok(section.includes('来源：用户现场验收'), section)
  assert.ok(section.includes('Lead 转交：Lead 侧复核过一遍'), section)
  assert.ok(section.includes('来源：Unity 编辑器'), section)
})
