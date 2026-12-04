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
