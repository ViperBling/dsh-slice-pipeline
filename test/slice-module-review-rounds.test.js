/**
 * The second and later review rounds of one Slice: every round opens its own review and fix task,
 * a re-check starts a new round number instead of reusing the old one, and a split Slice reviews
 * the second part against the first part commit only. The first-round and refusal cases stay in
 * slice-module-review.test.js.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll,
  fakeAgentTeams,
  fakeTools,
  initParams,
  initRepo,
  outlineSlices,
  reviewFinding,
  reviewResult,
  tempDir,
  withFakeCodegraph,
  writeDelivery,
  writeFileIn,
  writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
}

/** Canonical tool wired to the fake services. */
function makeTool({ teams, tools, config = CONFIG } = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

/** The fake codegraph answer for the two functions the test patch changes. */
const CODEGRAPH_RESPONSES = {
  Compute: { stdout: JSON.stringify({ symbol: 'Compute', callers: [{ name: 'Run', filePath: 'src/main.cpp', startLine: 3 }] }) },
  Other: { stdout: JSON.stringify({ symbol: 'Other', callers: [] }) }
}

/** A repository with two functions, plus an initialised module and approved two-slice outline. */
async function setupWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 1;',
    '  const int32_t second = first * 2;',
    '  const int32_t third = second - 3;',
    '  const int32_t fourth = third + 4;',
    '  const int32_t fifth = fourth * 5;',
    '  return fifth;',
    '}',
    '',
    'int32_t Other(int32_t value) {',
    '  const int32_t a = value;',
    '  const int32_t b = a + 1;',
    '  const int32_t c = b + 2;',
    '  return c;',
    '}',
    ''
  ].join('\n'))
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, board, teams: board.teams, tools, tool }
}

/** Write the two design files a Designer would produce. */
async function writeDesign(moduleDir, sliceId, overrides = {}) {
  const sliceDir = join(moduleDir, sliceId)
  await mkdir(sliceDir, { recursive: true })
  await writeFile(join(sliceDir, 'design.md'), `# ${sliceId} 设计稿\n\n按计划做。\n`, 'utf8')
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/', 'test/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: ['node -e "process.exit(0)"'], manual: ['看一遍报告'] },
    questions: [],
    ...overrides
  }
  await writeFile(join(sliceDir, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  return design
}

/** Claim a task the way the child agent does. */
async function claimTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

/** Complete a task the way the child agent does. */
async function completeTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'complete' })
}

/** Run a slice from slice-start through design-confirm. */
async function startAndConfirm(world, sliceId, designOverrides = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, designOverrides)
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return { started, confirmed }
}

function resultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Change one middle line of each function, so only `-W` brings the whole functions along. */
async function changeLogic(repo, suffix) {
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 1;',
    '  const int32_t second = first * 2;',
    '  const int32_t third = second - 3;',
    '  const int32_t fourth = third + 4;',
    `  const int32_t fifth = fourth * ${suffix};`,
    '  return fifth;',
    '}',
    '',
    'int32_t Other(int32_t value) {',
    '  const int32_t a = value;',
    '  const int32_t b = a + 1;',
    `  const int32_t c = b + ${suffix};`,
    '  return c;',
    '}',
    ''
  ].join('\n'))
}

/** Claim the newest implementation task and deliver the given change, then check. */
async function deliverImplAndCheck(world, change) {
  const implTaskId = world.teams.listTasks().filter((task) => task.subject.includes('实现')).pop().id
  await claimTask(world.teams, implTaskId)
  await change()
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  await completeTask(world.teams, implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

/** Claim a fix task, deliver the replies and the change, then check. */
async function deliverFixAndCheck(world, fixTaskId, change, replies) {
  await claimTask(world.teams, fixTaskId)
  await change()
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'], replies })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

/** Render one review round and write the given result file. */
async function renderRound(world, review) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...review }))
  return rendered
}

test('every round gets its own review and fix task, and the third round answers the re-opened issue', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  await deliverImplAndCheck(world, () => changeLogic(world.repo, 2))
  await withFakeCodegraph(t, CODEGRAPH_RESPONSES)

  // Round 1: one red problem, so a fix round opens.
  const round1 = await renderRound(world, {
    findings: [reviewFinding({ severity: 'red', issue: '空值会崩', triggerPath: '传 null 就崩' })]
  })
  assert.equal(world.teams.getTask(EXEC.agent, round1.reviewTaskId).status, 'pending')
  const ingest1 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round1.resultPath
  }, EXEC)
  assert.equal(ingest1.ok, true, ingest1.text ?? ingest1.reason)
  assert.equal(world.teams.getTask(EXEC.agent, ingest1.fixTaskId).status, 'pending')
  await deliverFixAndCheck(world, ingest1.fixTaskId, () => changeLogic(world.repo, 3), [
    { id: 'S01-R1-1', result: 'fixed', how: '加了判断' }
  ])

  // Round 2: the first problem is still unresolved and a new problem shows up.
  const round2 = await renderRound(world, {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '还是会崩' }],
    findings: [reviewFinding({ severity: 'yellow', issue: '多一次拷贝' })]
  })
  assert.notEqual(round2.reviewTaskId, round1.reviewTaskId)
  assert.equal(world.teams.getTask(EXEC.agent, round2.reviewTaskId).status, 'pending')
  assert.equal(world.teams.getTask(EXEC.agent, round1.reviewTaskId).status, 'completed')
  const ingest2 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round2.resultPath
  }, EXEC)
  assert.equal(ingest2.ok, true, ingest2.text ?? ingest2.reason)
  assert.notEqual(ingest2.fixTaskId, ingest1.fixTaskId)
  assert.equal(world.teams.getTask(EXEC.agent, ingest2.fixTaskId).status, 'pending')
  assert.equal(world.teams.getTask(EXEC.agent, ingest1.fixTaskId).status, 'completed')
  assert.deepEqual(ingest2.fixListIds, ['S01-R1-1', 'S01-R2-1'])
  await deliverFixAndCheck(world, ingest2.fixTaskId, () => changeLogic(world.repo, 4), [
    { id: 'S01-R1-1', result: 'fixed', how: '这次真加了判断' },
    { id: 'S01-R2-1', result: 'fixed', how: '去掉了多余拷贝' }
  ])

  // Round 3: the package has to carry the re-opened issue, so the Reviewer can answer it.
  const round3 = await renderRound(world, {})
  const round3Package = await readFile(round3.packagePath, 'utf8')
  assert.ok(round3Package.includes('S01-R1-1'))
  assert.ok(round3Package.includes('S01-R2-1'))
  assert.ok(round3Package.includes('上一轮的问题和 Tasker 的答复'))
  await writeReview(round3.resultPath, reviewResult({
    checklistSize: round3.checklistSize,
    previous: [
      { id: 'S01-R1-1', status: 'resolved', evidence: '这次真修好了' },
      { id: 'S01-R2-1', status: 'resolved', evidence: '拷贝去掉了' }
    ],
    findings: []
  }))
  const ingest3 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round3.resultPath
  }, EXEC)
  assert.equal(ingest3.ok, true, ingest3.text ?? ingest3.reason)
  assert.equal(ingest3.passed, true)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'reviewed')
  assert.deepEqual(stored.slices[0].reviews.map((review) => review.round), [1, 2, 3])
})

test('a re-check invalidates the old review round instead of reusing its number', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  await deliverImplAndCheck(world, () => changeLogic(world.repo, 2))
  await withFakeCodegraph(t, CODEGRAPH_RESPONSES)
  const round1 = await renderRound(world, { findings: [reviewFinding({ severity: 'yellow', issue: '多一次拷贝' })] })
  const firstIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round1.resultPath
  }, EXEC)
  assert.equal(firstIngest.ok, true, firstIngest.text ?? firstIngest.reason)
  assert.equal(firstIngest.passed, true)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'reviewed')
  assert.equal(stored.slices[0].issues[0].id, 'S01-R1-1')

  // The delivery file changes after the check: the report refuses and points back at the check.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/logic.cpp'],
    report: { done: '又补了一句说明', issues: '没有', next: '没有' }
  })
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /重新 check/
  )

  // A re-check of a reviewed Slice goes back to `checked`. The old round is kept but invalidated, and
  // its problems close instead of staying open against code that no longer exists.
  await writeFileIn(world.repo, 'src/logic.cpp', [
    'export function compute(value) {',
    '  return value + 2',
    '}',
    ''
  ].join('\n'))
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
  assert.equal(stored.slices[0].reviews.length, 1)
  assert.equal(stored.slices[0].reviews[0].round, 1)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)
  assert.equal(typeof stored.slices[0].reviews[0].invalidatedAt, 'string')
  assert.equal(stored.slices[0].issues[0].status, 'closed')
  assert.equal(stored.slices[0].issues[0].outcome, 'invalidated')

  // The next round never reuses the number, package, task book or result path of the void round.
  const round2 = await renderRound(world, { findings: [reviewFinding({ severity: 'yellow', issue: '多一次拷贝' })] })
  assert.equal(round2.round, 2)
  assert.notEqual(round2.resultPath, round1.resultPath)
  assert.notEqual(round2.packagePath, round1.packagePath)
  assert.notEqual(round2.taskBookPath, round1.taskBookPath)
  assert.ok(round2.reason.includes('作废'), round2.reason)
  const oldResult = JSON.parse(await readFile(round1.resultPath, 'utf8'))
  assert.equal(oldResult.findings[0].issue, '多一次拷贝')
  const secondIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round2.resultPath
  }, EXEC)
  assert.equal(secondIngest.ok, true, secondIngest.text ?? secondIngest.reason)
  stored = await readModule(world.moduleDir)
  assert.deepEqual(stored.slices[0].issues.map((issue) => issue.id), ['S01-R1-1', 'S01-R2-1'])
  assert.equal(stored.slices[0].issues[0].outcome, 'invalidated')
  assert.equal(stored.slices[0].issues[1].status, 'open')

  // The report counts the live round only and leaves the void problems out.
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const reportText = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  assert.ok(reportText.includes('S01-R2-1'))
  assert.ok(!reportText.includes('S01-R1-1'))
  // The void round stays in the module document as history, it is only kept out of the report.
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)
  assert.equal(stored.slices[0].issues[0].outcome, 'invalidated')
})

test('the second part is reviewed from the first part commit only', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01', { split: { needed: false, parts: ['先做状态', '再做动作'] } })
  await withFakeCodegraph(t, CODEGRAPH_RESPONSES)

  // Part one: implement, check, review and pass.
  await deliverImplAndCheck(world, () => changeLogic(world.repo, 2))
  const partOne = await renderRound(world, { findings: [] })
  const partOneIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: partOne.resultPath
  }, EXEC)
  assert.equal(partOneIngest.ok, true, partOneIngest.text ?? partOneIngest.reason)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].currentPart, 1)
  assert.equal(stored.slices[0].status, 'implementing')

  // Part two: implement and review; the patch must only cover what part two changed.
  await deliverImplAndCheck(world, () => changeLogic(world.repo, 3))
  const partTwo = await renderRound(world, { findings: [] })
  const partTwoPackage = await readFile(partTwo.packagePath, 'utf8')
  assert.ok(partTwoPackage.includes('fourth * 2'), '第二段的 patch 里应该有第一段留下的内容作为旧内容')
  assert.ok(partTwoPackage.includes('fourth * 3'), '第二段的 patch 里应该有这一段的改动')
  assert.ok(!partTwoPackage.includes('fourth * 5'), '第二段的 patch 不该再审第一段之前的改动')
  const partTwoIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: partTwo.resultPath
  }, EXEC)
  assert.equal(partTwoIngest.ok, true, partTwoIngest.text ?? partTwoIngest.reason)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'reviewed')
})
