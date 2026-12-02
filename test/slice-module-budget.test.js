import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, reviewFinding, reviewResult,
  tempDir, withFakeCodegraph, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const BASE_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
}

function configOf(budget, extra = {}) {
  return { ...BASE_CONFIG, budget, ...extra }
}

function makeTool({ teams, tools, config }) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

const LOGIC = [
  'int32_t Compute(int32_t value) {',
  '  const int32_t first = value + 1;',
  '  const int32_t second = first * 2;',
  '  return second;',
  '}',
  ''
]

async function setupWorld(t, config) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', LOGIC.join('\n'))
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, config })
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

async function writeDesign(moduleDir, sliceId, overrides = {}) {
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: ['node -e "process.exit(0)"'], manual: [] },
    questions: [],
    ...overrides
  }
  await writeFileIn(moduleDir, `${sliceId}/design.md`, `# ${sliceId} 设计稿\n`)
  await writeFile(join(moduleDir, sliceId, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  return design
}

async function claimTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

function resultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

async function startAndConfirm(world, design = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, 'S01', design)
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return confirmed
}

async function implAndCheck(world, content = '  const int32_t first = value + 2;') {
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.join('\n').replace('  const int32_t first = value + 1;', content))
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return implTaskId
}

async function reviewOnce(world, findings = []) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, findings }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  return { rendered, ingested }
}

test('the review step stops when no dispatch is left, and more budget lets it continue', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 3 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewOnce(world, [
    reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' })
  ])
  assert.equal(first.ingested.ok, false)
  assert.equal(first.ingested.needsUser, true)
  assert.match(first.ingested.reason, /派发次数用完了/)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'blocked')
  assert.equal(stored.slices[0].blockedReason.kind, 'budget')
  assert.equal(stored.stops.length, 1)

  const resolved = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '再给两次',
    addDispatches: 2,
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'fix' }]
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  assert.equal(stored.slices[0].blockedReason, null)
  assert.equal(stored.slices[0].budgetExtra['S01'].dispatches, 2)
  assert.equal(stored.stops[0].resolution, '用户：再给两次')
})

test('a check that sends the work back counts as a dispatch', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 3 }))
  await startAndConfirm(world)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })

  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(first.ok, false)
  assert.equal(first.sendBack, true)
  assert.match(first.text, /这次退回算一次派发/)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].usage['S01'].dispatches, 3)

  const second = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(second.ok, false)
  assert.equal(second.needsUser, true)
  assert.match(second.reason, /派发次数用完了/)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'blocked')
  assert.equal(stored.slices[0].blockedReason.kind, 'budget')
})

test('each part of a split Slice has its own budget', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 10 }))
  await startAndConfirm(world, { split: { needed: false, parts: ['先做状态', '再做动作'] } })
  let stored = await readModule(world.moduleDir)
  assert.deepEqual(stored.slices[0].parts.map((part) => part.id), ['S01-a', 'S01-b'])
  assert.equal(stored.slices[0].currentPart, 0)
  const taskBook = await readFile(join(world.moduleDir, 'S01', 'tasks', 'S01-impl.md'), 'utf8')
  assert.ok(taskBook.includes('## 本段'))
  assert.ok(taskBook.includes('只做这一段'))

  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewOnce(world)
  assert.equal(first.ingested.ok, true, first.ingested.text ?? first.ingested.reason)
  assert.equal(first.ingested.ok, true)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].currentPart, 1)
  assert.equal(stored.slices[0].parts[0].doneCommit, stored.slices[0].reviews[0].commit)
  // The design dispatch counts on the Slice, the part dispatches on the parts.
  assert.equal(stored.slices[0].usage['S01'].dispatches, 2, JSON.stringify(stored.slices[0].usage))
  assert.equal(stored.slices[0].usage['S01-a'].dispatches, 1, JSON.stringify(stored.slices[0].usage))
  assert.equal(stored.slices[0].usage['S01-b'].dispatches, 1, JSON.stringify(stored.slices[0].usage))
  const nextBook = await readFile(first.ingested.taskBookPath, 'utf8')
  assert.ok(nextBook.includes('S01-b'))
  assert.ok(nextBook.includes('再做动作'))

  // The old part id is now part of the used ids, so a leak check covers it.
  const idsFile = await readFile(join(world.moduleDir, 'module.json'), 'utf8')
  assert.ok(idsFile.includes('S01-b'))
})

test('resolve records the three issue outcomes', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 0, dispatches: 10 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewOnce(world, [
    reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' }),
    reviewFinding({ severity: 'yellow', issue: '多一次拷贝' })
  ])
  assert.equal(first.ingested.ok, false)
  assert.match(first.ingested.reason, /修了 0 轮/)

  const rejected = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这两个先不管',
    issueOutcomes: [
      { id: 'S01-R1-1', outcome: 'user-rejected' },
      { id: 'S01-R1-2', outcome: 'backlog' }
    ]
  }, EXEC)
  assert.equal(rejected.ok, true, rejected.text ?? rejected.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'reviewed')
  assert.equal(stored.slices[0].issues[0].status, 'closed')
  assert.equal(stored.slices[0].issues[0].outcome, 'user-rejected')
  assert.equal(stored.slices[0].issues[1].status, 'closed')
  assert.equal(stored.slices[0].issues[1].outcome, 'backlog')
  assert.equal(stored.backlog.length, 1)
  assert.equal(stored.backlog[0].from, 'S01-R1-2')
})

test('resolve with more fix rounds opens a fix round', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 0, dispatches: 10 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewOnce(world, [
    reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' })
  ])
  assert.equal(first.ingested.ok, false)
  assert.match(first.ingested.reason, /修了 0 轮/)

  const resolved = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '再修一轮',
    addFixRounds: 1,
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'fix' }]
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'fixing')
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  assert.equal(stored.slices[0].budgetExtra['S01'].fixRounds, 1)
  assert.equal(stored.slices[0].usage['S01'].fixRounds, 1)
  // The per-part counter and the legacy total see the same dispatches.
  assert.equal(stored.slices[0].usage['S01'].dispatches, stored.slices[0].dispatches)
  assert.ok(stored.slices[0].issues[0].status === 'open')
})

test('a contract finding stops the review until the user decides', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 10 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewOnce(world, [
    reviewFinding({ severity: 'red', category: 'contract', issue: '接口要改', triggerPath: '调用方会编译不过' })
  ])
  assert.equal(first.ingested.ok, false)
  assert.equal(first.ingested.kind, 'review-contract')
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].blockedReason.kind, 'review-contract')

  const decided = await world.tool.execute({
    action: 'decide',
    moduleDir: world.moduleDir,
    text: '接口按新方案改',
    reason: '用户确认了',
    userQuote: '就按新方案',
    affects: ['S01']
  }, EXEC)
  assert.equal(decided.ok, true)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'blocked')

  const resolved = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '按新决定改',
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'fix' }]
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  const fixBook = await readFile(resolved.taskBookPath, 'utf8')
  assert.ok(fixBook.includes('接口按新方案改'))
})

test('a budget stop at a check send-back is lifted back to implementing without a review decision', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 2 }))
  await startAndConfirm(world)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].blockedReason.kind, 'budget')
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'implementing')

  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再给三次', addDispatches: 3
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'implementing')
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.stops.filter((stop) => stop.resolvedAt == null).length, 0)
  assert.ok(resolved.text.includes('check'))
})

test('a budget stop at review-render is lifted back to checked, not to reviewed', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 2 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  const blocked = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'checked')

  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再给两次', addDispatches: 2
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'checked')
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
  assert.ok(resolved.text.includes('review-render'))
})

test('the same budget stop on a split Slice does not move to the next part', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 2 }))
  await startAndConfirm(world, { split: { needed: false, parts: ['先做状态', '再做动作'] } })
  // Part one passes its review, which advances to part two.
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const partOne = await reviewOnce(world)
  assert.equal(partOne.ingested.ok, true, partOne.ingested.text ?? partOne.ingested.reason)

  // Part two uses up its two dispatches on failed checks, then stops with no dispatch left.
  const implTaskId = world.teams.listTasks().filter((task) => task.subject.includes('实现')).pop().id
  await claimTask(world.teams, implTaskId)
  for (const suffix of ['一次', '两次']) {
    await writeFileIn(world.repo, 'src/leak.js', `export const label = 'S01-${suffix}'\n`)
    await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })
    const checked = await world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
    }, EXEC)
    assert.equal(checked.ok, false)
    if (suffix === '两次') assert.equal(checked.needsUser, true, checked.text ?? '')
  }
  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再给三次', addDispatches: 3
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].currentPart, 1)
  assert.equal(stored.slices[0].parts[1].doneCommit, null)
})

/** Write one review round of the given findings and take the result back. */
async function reviewRoundWith(world, body) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...body }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  return { rendered, ingested }
}

/** Deliver the answers of one fix round with a changed file and run the check. */
async function fixAndCheck(world, fixTaskId, replies) {
  await claimTask(world.teams, fixTaskId)
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.join('\n').replace(
    '  const int32_t first = value + 1;',
    `  const int32_t first = value + ${String(replies.length + 2)};`
  ))
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'], replies })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

test('a budget stop caused by a review round keeps the review as the status it came from', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 1, dispatches: 5 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewRoundWith(world, {
    findings: [reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' })]
  })
  assert.equal(first.ingested.ok, true, first.ingested.text ?? first.ingested.reason)
  await fixAndCheck(world, first.ingested.fixTaskId, [{ id: 'S01-R1-1', result: 'fixed', how: '修了' }])

  const second = await reviewRoundWith(world, {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '还是有问题' }],
    findings: []
  })
  assert.equal(second.ingested.ok, false)
  assert.equal(second.ingested.needsUser, true)
  assert.match(second.ingested.reason, /修了 1 轮/)

  // The user adds a fix round, but the dispatch budget is used up. The new stop has to remember that
  // it came from the review round, or lifting it would send the Lead back to `check`.
  const stopped = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再修一轮', addFixRounds: 1
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  assert.match(stopped.reason, /派发次数用完了/)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].blockedReason.kind, 'budget')
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'reviewing')
  const newestStop = stored.stops[stored.stops.length - 1]
  assert.equal(newestStop.kind, 'budget')
  assert.equal(newestStop.fromStatus, 'reviewing')

  // With more dispatches the same decision opens the fix round it wanted.
  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加三次', addDispatches: 3
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'fixing')
  assert.deepEqual(resolved.fixListIds, ['S01-R1-1'])
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  assert.equal(stored.slices[0].blockedReason, null)
  assert.ok((await readFile(resolved.issuesPath, 'utf8')).includes('S01-R1-1'))
})

test('the fix task book carries the verdict of the previous review round', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 10 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewRoundWith(world, {
    findings: [reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' })]
  })
  assert.equal(first.ingested.ok, true, first.ingested.text ?? first.ingested.reason)
  await fixAndCheck(world, first.ingested.fixTaskId, [{ id: 'S01-R1-1', result: 'fixed', how: '修了' }])

  const second = await reviewRoundWith(world, {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '边界情况还是没处理' }],
    findings: []
  })
  assert.equal(second.ingested.ok, true, second.ingested.text ?? second.ingested.reason)
  assert.equal(second.ingested.passed, false)
  assert.deepEqual(second.ingested.fixListIds, ['S01-R1-1'])
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'fixing')

  const fixList = JSON.parse(await readFile(second.ingested.issuesPath, 'utf8'))
  assert.deepEqual(fixList.issues[0].verdict, { round: 2, status: 'unresolved', evidence: '边界情况还是没处理' })
  const fixBook = await readFile(second.ingested.taskBookPath, 'utf8')
  assert.ok(fixBook.includes('上一轮审查者的意见'), fixBook)
  assert.ok(fixBook.includes('边界情况还是没处理'))
  assert.ok(fixBook.includes('S01-R1-1'))
})

test('resolve can turn a question into a problem to fix', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 0, dispatches: 10 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewRoundWith(world, {
    findings: [
      reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' }),
      reviewFinding({ severity: 'red', issue: '说不清什么时候出错', triggerPath: '' })
    ]
  })
  assert.equal(first.ingested.ok, false)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].blockedReason.kind, 'fix-limit')
  assert.deepEqual(stored.slices[0].issues.map((issue) => [issue.id, issue.status]), [
    ['S01-R1-1', 'open'],
    ['S01-R1-2', 'question']
  ])

  const resolved = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这个疑问也要修',
    addFixRounds: 1,
    issueOutcomes: [
      { id: 'S01-R1-1', outcome: 'fix' },
      { id: 'S01-R1-2', outcome: 'fix' }
    ]
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'fixing')
  assert.deepEqual(resolved.fixListIds, ['S01-R1-1', 'S01-R1-2'])
  stored = await readModule(world.moduleDir)
  const questionIssue = stored.slices[0].issues.find((issue) => issue.id === 'S01-R1-2')
  assert.equal(questionIssue.status, 'open')
  assert.equal(questionIssue.question, false)
})

test('a resolve that cannot dispatch the next part stops instead of switching the part', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 10 }))
  await startAndConfirm(world, { split: { needed: false, parts: ['先做状态', '再做动作'] } })
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const partOne = await reviewRoundWith(world, {})
  assert.equal(partOne.ingested.ok, true, partOne.ingested.text ?? partOne.ingested.reason)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].currentPart, 1)

  // Put the Slice back to "part one passed its review, part two has no dispatch left".
  stored.slices[0].currentPart = 0
  stored.slices[0].parts[1].doneCommit = null
  stored.slices[0].usage['S01-b'] = { dispatches: 10, fixRounds: 0 }
  stored.slices[0].status = 'blocked'
  stored.slices[0].blockedReason = { kind: 'fix-limit', detail: '演示用的停下', fromStatus: 'reviewing' }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const stopped = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '继续下一段'
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  assert.match(stopped.reason, /派发次数用完了/)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'blocked')
  assert.equal(stored.slices[0].blockedReason.kind, 'budget')
  assert.equal(stored.slices[0].currentPart, 0)
  assert.equal(stored.slices[0].parts[1].doneCommit, null)

  // Adding dispatches has to reach the part that is short, or the same resolve would stop forever.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加三次', addDispatches: 3
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.partId, 'S01-b')
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].currentPart, 1)
  assert.equal(stored.slices[0].blockedReason, null)
  assert.deepEqual(stored.slices[0].budgetExtra['S01-b'], { dispatches: 3, fixRounds: 0 })
})

test('a lifted budget stop points at the action that can really run', async (t) => {
  // While the Designer is being dispatched there is nothing to confirm: slice-start is the way on.
  const designing = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 1 }))
  const started = await designing.tool.execute({ action: 'slice-start', moduleDir: designing.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const blocked = await designing.tool.execute({ action: 'slice-start', moduleDir: designing.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  let stored = await readModule(designing.moduleDir)
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'designing')
  const lifted = await designing.tool.execute({
    action: 'resolve', moduleDir: designing.moduleDir, sliceId: 'S01', userQuote: '再给一次', addDispatches: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'designing')
  assert.ok(lifted.text.includes('slice-start'), lifted.text)
  assert.ok(lifted.text.includes('加了 1 次'))
  // The new numbers are in the text, not the requested amount only.
  assert.ok(lifted.text.includes('已派发 1/2 次'), lifted.text)

  // A design that has to be redone cannot be confirmed either.
  const stale = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 2 }))
  const first = await stale.tool.execute({ action: 'slice-start', moduleDir: stale.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(first.ok, true, first.text ?? first.reason)
  await claimTask(stale.teams, first.designTaskId)
  await writeDesign(stale.moduleDir, 'S01')
  await stale.tool.execute({ action: 'design-ingest', moduleDir: stale.moduleDir, sliceId: 'S01' }, EXEC)
  const confirmed = await stale.tool.execute({
    action: 'design-confirm', moduleDir: stale.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  stored = await readModule(stale.moduleDir)
  stored.slices[0].status = 'designed'
  stored.slices[0].designStale = true
  await writeFile(join(stale.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const staleBlocked = await stale.tool.execute({
    action: 'slice-start', moduleDir: stale.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(staleBlocked.ok, false)
  assert.equal(staleBlocked.needsUser, true)
  stored = await readModule(stale.moduleDir)
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'designed')
  const staleLifted = await stale.tool.execute({
    action: 'resolve', moduleDir: stale.moduleDir, sliceId: 'S01', userQuote: '再给一次', addDispatches: 1
  }, EXEC)
  assert.equal(staleLifted.ok, true, staleLifted.text ?? staleLifted.reason)
  assert.equal(staleLifted.status, 'designed')
  assert.ok(staleLifted.text.includes('slice-start'), staleLifted.text)
})

test('a failing check in a fix round remembers the fix round when the dispatch budget is gone', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 10 }))
  await startAndConfirm(world)
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await reviewRoundWith(world, {
    findings: [reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' })]
  })
  assert.equal(first.ingested.ok, true, first.ingested.text ?? first.ingested.reason)

  // The fix round is delivered, but the plugin command fails and no dispatch is left.
  await claimTask(world.teams, first.ingested.fixTaskId)
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.join('\n').replace(
    '  const int32_t first = value + 1;',
    '  const int32_t first = value + 9;'
  ))
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: '编译', command: 'node -e "process.exit(2)"', timeoutMinutes: 30 }]
  stored.slices[0].usage['S01'] = { dispatches: 10, fixRounds: 1 }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '修了' }]
  })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  let after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].blockedReason.kind, 'budget')
  // The stop has to remember the fix round, not the temporary `checking` status of the run.
  assert.equal(after.slices[0].blockedReason.fromStatus, 'fixing')

  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再给三次', addDispatches: 3
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'fixing')
  after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'fixing')
  assert.equal(after.slices[0].blockedReason, null)
})

test('a stop taken while moving to the next part can be lifted into that part', async (t) => {
  const world = await setupWorld(t, configOf({ fixRounds: 2, dispatches: 10 }))
  await startAndConfirm(world, { split: { needed: false, parts: ['先做状态', '再做动作'] } })
  await implAndCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  // The next part starts with its dispatch budget already used up.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage['S01-b'] = { dispatches: 10, fixRounds: 0 }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const partOne = await reviewRoundWith(world, {})
  assert.equal(partOne.ingested.ok, false)
  assert.equal(partOne.ingested.needsUser, true)
  assert.match(partOne.ingested.reason, /派发次数用完了/)
  let after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'blocked')
  assert.equal(after.slices[0].blockedReason.kind, 'budget')
  // The part is not switched before the next part has run once.
  assert.equal(after.slices[0].currentPart, 0)
  assert.equal(after.slices[0].blockedReason.budgetKey, 'S01-b')

  // More dispatches go to the part that is short, so the same step works the second time.
  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再给三次', addDispatches: 3
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.partId, 'S01-b')
  after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].currentPart, 1)
  assert.equal(after.slices[0].status, 'implementing')
  assert.equal(after.slices[0].blockedReason, null)
  assert.deepEqual(after.slices[0].budgetExtra['S01-b'], { dispatches: 3, fixRounds: 0 })
  assert.equal(after.slices[0].parts[0].doneCommit !== null, true)
})