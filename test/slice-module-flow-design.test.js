/**
 * The design stage: team mode, dispatch, risk and split answers, plus the heavier check-stage flows
 * that would otherwise make slice-module-flow-check.test.js the slowest file of the group.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkDispatch } from '../lib/slice-module/dispatch-check.js'
import { readModule } from '../lib/slice-module/store.js'
import { renderModuleDoc } from '../lib/slice-module/module-doc.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll,
  fakeAgentTeams,
  fakeTools,
  gitOutput,
  initParams,
  initRepo,
  outlineSlices,
  tempDir,
  writeDelivery,
  writeFileIn,
  reviewResult,
  writeReview
} from './helpers/slice-module.js'
import { runGit } from '../lib/slice-module/git.js'
import { snapshotDir } from '../lib/slice-module/snapshot-git.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } }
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

/**
 * A whole world: a user repository with one pre-existing uncommitted change and one pre-existing
 * untracked file, an initialised module with an approved two-slice outline, and fake services.
 */
async function setupWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 1\n')
  await writeFileIn(repo, 'src/shared.js', 'export const value = 1\n')
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await commitAll(repo, '初始提交')
  // A change the user made before the plugin ever took a snapshot of this repository.
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 2\n')
  await writeFileIn(repo, 'other/new.txt', 'untracked before the baseline\n')
  const before = {
    refs: await gitOutput(repo, ['for-each-ref']),
    objects: await gitOutput(repo, ['count-objects', '-v'])
  }
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools })
  const init = initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  })
  await tool.execute(init, EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, board, teams: board.teams, tools, tool, before }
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

/** Run a slice from `slice-start` through `design-confirm`. */
async function startAndConfirm(world, sliceId, options = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, options.design ?? {})
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const params = { action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: options.userQuote ?? '按设计做' }
  if (options.decisions !== undefined) params.decisions = options.decisions
  if (options.highRiskConfirmed !== undefined) params.highRiskConfirmed = options.highRiskConfirmed
  const confirmed = await world.tool.execute(params, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return { started, confirmed }
}

/** Delivery file path for one slice. */
function resultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

test('team mode switches on by itself and the slice-start continues', async (t) => {
  const world = await setupWorld(t)
  world.board.setEnabled(false)

  const result = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(result.ok, true, result.text ?? result.reason)
  assert.ok(result.text.includes('已为本会话打开团队模式'))
  // The convention instance is not registered here, so the Lead is told the child inherits the parent model.
  assert.ok(result.text.includes('没找到 subagent_designer，回落普通 subagent，继承父会话模型'), result.text)
  assert.equal(world.board.enableCalls(), 1)

  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'designing')
  assert.ok(module.slices[0].board.tasks.design)
  assert.equal(world.teams.listTasks().length, 2)
})

test('a team mode switch that fails stops the dispatch without changing anything', async (t) => {
  const world = await setupWorld(t)
  world.board.setEnabled(false)
  world.board.failEnable('TEAM_LEAD_REQUIRED: only the root session may enable Agent Teams')

  const result = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(result.ok, false)
  assert.equal(result.needsUser, true)
  assert.match(result.reason, /根会话/)

  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'planned')
  assert.equal(module.slices[0].board, null)
  assert.equal(world.teams.listTasks().length, 0)
})

test('a missing subagent tool or an invisible mapped subagent instance stop the dispatch', async (t) => {
  const world = await setupWorld(t)
  const withoutSubagent = makeTool({ teams: world.teams, tools: fakeTools({ subagent: false }) })
  const missing = await withoutSubagent.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /缺少工具 subagent/)

  // A role mapped to an instance this caller cannot see stops with a sentence the Lead can act on.
  const invisible = makeTool({
    teams: world.teams,
    tools: fakeTools(),
    config: { ...CONFIG, subagentTools: { designer: 'subagent_designer' } }
  })
  const modelInvisible = await invisible.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(modelInvisible.ok, false)
  assert.match(modelInvisible.reason, /映射的子智能体实例 subagent_designer 不可见/)
  assert.match(modelInvisible.reason, /subagentTools\.designer 改成空串/)

  const external = makeTool({
    teams: world.teams,
    tools: fakeTools(),
    config: { ...CONFIG, externalAgents: { designer: { enabled: true }, reviewer: { enabled: false } } }
  })
  const externalResult = await external.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(externalResult.ok, false)
  assert.match(externalResult.reason, /缺少工具 external_agent_run/)

  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'planned')
})

/** A host tool table that also knows one pinned subagent instance. */
function fakeToolsWith(instance, options) {
  const table = fakeTools(options)
  return {
    get(name, agent) {
      if (name === instance) return { parameters: { type: 'object', properties: { prompt: { type: 'string' } } } }
      return table.get(name, agent)
    }
  }
}

test('the dispatch check routes a role by its subagent instance instead of host model parameters', async () => {
  const { teams } = fakeAgentTeams()
  const pinned = { ...CONFIG, subagentTools: { designer: 'subagent_designer' } }

  // Mapped and visible: the instance carries the model, so the plain `subagent` tool does not have
  // to expose provider / model / reasoning_effort for the dispatch to go out.
  const mapped = await checkDispatch({
    teams, tools: fakeToolsWith('subagent_designer'), agent: EXEC.agent, config: pinned, role: 'designer'
  })
  assert.equal(mapped.ok, true)
  assert.deepEqual(mapped.problems, [])
  assert.deepEqual(mapped.notes, ['角色 designer 走 subagent_designer，模型由该实例的 agentOptions 决定'])

  // Mapped but not visible to this caller: stops, and says which setting to fix.
  const invisible = await checkDispatch({
    teams, tools: fakeTools(), agent: EXEC.agent, config: pinned, role: 'designer'
  })
  assert.equal(invisible.ok, false)
  assert.deepEqual(invisible.problems, [
    '角色 designer 映射的子智能体实例 subagent_designer 不可见：请在 profile 里注册这个工具，或把 subagentTools.designer 改成空串'
  ])
  assert.deepEqual(invisible.notes, [])

  // No mapping and no convention instance: the plain subagent tool is used and the child inherits the
  // parent model, which is said out loud instead of being reported as a stop.
  const fallback = await checkDispatch({
    teams, tools: fakeTools({ exposed: false }), agent: EXEC.agent, config: CONFIG, role: 'designer'
  })
  assert.equal(fallback.ok, true)
  assert.deepEqual(fallback.problems, [])
  assert.deepEqual(fallback.notes, [
    '角色 designer 没找到 subagent_designer，回落普通 subagent，继承父会话模型'
  ])

  // No mapping but a visible convention instance: routed through it and only noted, never stopped.
  const convention = await checkDispatch({
    teams, tools: fakeToolsWith('subagent_designer'), agent: EXEC.agent,
    config: { ...CONFIG, subagentTools: {} }, role: 'designer'
  })
  assert.equal(convention.ok, true)
  assert.deepEqual(convention.problems, [])
  assert.deepEqual(convention.notes, ['角色 designer 自动走 subagent_designer'])

  // A role with no saved route still says where it lands: the convention instance is missing too, so
  // the note names the plain-subagent fallback instead of staying silent about it.
  const noRoute = await checkDispatch({ teams, tools: fakeTools(), agent: EXEC.agent, config: pinned, role: 'reviewer' })
  assert.equal(noRoute.ok, true)
  assert.deepEqual(noRoute.problems, [])
  assert.deepEqual(noRoute.notes, ['角色 reviewer 没找到 subagent_reviewer，回落普通 subagent，继承父会话模型'])
})

test('a high risk design needs an explicit confirmation', async (t) => {
  const world = await setupWorld(t)
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, 'S01', { risk: 'high' })
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)

  await assert.rejects(
    () => world.tool.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '可以'
    }, EXEC),
    /风险等级是高/
  )
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '可以', highRiskConfirmed: true
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
})

test('a split design stops the flow and asks the user', async (t) => {
  const world = await setupWorld(t)
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, 'S01', {
    split: { needed: true, parts: ['先做状态', '再做动作'] }
  })

  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, false)
  assert.equal(ingested.needsUser, true)
  assert.match(ingested.reason, /拆分/)
  let module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'blocked')
  assert.equal(module.slices[0].blockedReason.kind, 'split')

  // The Lead can send the slice back to the Designer, who writes a design without the split.
  const restarted = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(restarted.ok, true, restarted.text ?? restarted.reason)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'designing')
  assert.equal(module.slices[0].blockedReason, null)
  await writeDesign(world.moduleDir, 'S01')
  const fixed = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(fixed.ok, true, fixed.text ?? fixed.reason)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'designed')
})

test('a stale design is re-dispatched and must really change before it is accepted again', async (t) => {
  const world = await setupWorld(t)
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeDesign(world.moduleDir, 'S01')
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  const decided = await world.tool.execute({
    action: 'decide',
    moduleDir: world.moduleDir,
    text: '接口要保留',
    reason: '兼容旧调用',
    userQuote: '对',
    affects: ['S01']
  }, EXEC)
  assert.equal(decided.ok, true)
  let module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].designStale, true)

  const restarted = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(restarted.ok, true, restarted.text ?? restarted.reason)
  const book = await readFile(restarted.taskBookPath, 'utf8')
  assert.ok(book.includes('接口要保留'))
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'designing')

  // Re-sending the very same design does not clear the stale mark.
  await assert.rejects(
    () => world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /设计稿没有更新/
  )
  await writeDesign(world.moduleDir, 'S01', { focusReason: '按新决定更新了' })
  const refreshed = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(refreshed.ok, true, refreshed.text ?? refreshed.reason)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].designStale, false)
  assert.equal(module.slices[0].status, 'designed')
})

test('a design-confirm failure leaves the module revision and decisions untouched', async (t) => {
  const world = await setupWorld(t)
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeDesign(world.moduleDir, 'S01')
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const before = await readModule(world.moduleDir)

  // Removing the workspace makes the workspace status read fail before any decision is recorded.
  await rm(world.repo, { recursive: true, force: true })
  await assert.rejects(
    () => world.tool.execute({
      action: 'design-confirm',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      userQuote: '可以',
      decisions: [{ text: '新决定', reason: '因为要这样' }]
    }, EXEC)
  )
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.contract.decisions, before.contract.decisions)
  assert.equal(after.slices[0].status, 'designed')
})

test('design-confirm opens team mode by itself and continues', async (t) => {
  const world = await setupWorld(t)
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeDesign(world.moduleDir, 'S01')
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  world.board.setEnabled(false)

  const result = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '可以'
  }, EXEC)
  assert.equal(result.ok, true, result.text ?? result.reason)
  assert.ok(result.text.includes('已为本会话打开团队模式'))
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'implementing')
})

test('a team mode check that throws is reported as a check failure', async (t) => {
  const world = await setupWorld(t)
  const broken = {
    ...world.teams,
    isEnabled() {
      throw new Error('任务板服务坏了')
    }
  }
  const tool = makeTool({ teams: broken, tools: world.tools })
  const result = await tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(result.ok, false)
  assert.match(result.reason, /团队模式检查出错（任务板服务坏了）/)
})

test('a dispatch with another problem does not touch the team switch', async (t) => {
  const world = await setupWorld(t)
  world.board.setEnabled(false)
  const tool = makeTool({ teams: world.teams, tools: fakeTools({ subagent: false }) })
  const result = await tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(result.ok, false)
  assert.match(result.reason, /缺少工具 subagent/)
  assert.equal(world.board.enableCalls(), 0)
})

test('missing board service, subagent tool or send_message each stop the dispatch', async (t) => {
  const world = await setupWorld(t)
  const withoutTeams = makeTool({ teams: undefined, tools: fakeTools() })
  const noTeams = await withoutTeams.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(noTeams.ok, false)
  assert.match(noTeams.reason, /拿不到团队任务板服务/)

  const noSubagent = makeTool({ teams: world.teams, tools: fakeTools({ subagent: false }) })
  const subagent = await noSubagent.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.match(subagent.reason, /缺少工具 subagent/)

  const noMessage = makeTool({ teams: world.teams, tools: fakeTools({ sendMessage: false }) })
  const message = await noMessage.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.match(message.reason, /缺少工具 send_message/)

  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'planned')
})

test('a contract question points the lead at decide with affects', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: [],
    contractQuestions: ['接口要不要保留？']
  })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  assert.ok(blocked.reason.includes('affects 里带上 S01'))
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'blocked')
  assert.equal(module.slices[0].blockedReason.kind, 'contract')
})

test('a half-built task chain is filled in later instead of duplicated', async (t) => {
  const world = await setupWorld(t)
  const base = world.teams
  let calls = 0
  const flaky = {
    ...base,
    async createTask(caller, request) {
      calls += 1
      if (calls === 2) throw new Error('任务板写入失败')
      return base.createTask(caller, request)
    }
  }
  const tool = makeTool({ teams: flaky, tools: world.tools })
  const started = await tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.ok(started.board.tasks.design)
  assert.equal(started.board.tasks.impl, undefined)
  assert.match(started.text, /实现任务没建起来/)

  await writeDesign(world.moduleDir, 'S01')
  const ingested = await tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const tasks = base.listTasks()
  assert.equal(tasks.length, 2)
  const designId = started.board.tasks.design.id
  const implTask = tasks.find((task) => task.id !== designId)
  assert.ok(implTask !== undefined)
  assert.ok(implTask.blockedBy.includes(designId))
})

/** Complete a task the way the child agent does. */
async function completeTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'complete' })
}

/**
 * Run one review round: render the package, write a fake Reviewer result, take it back.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @param options - `{ findings, previous, ingest }`
 * @returns `{ rendered, review, ingested }`; `ingested` is undefined when `ingest: false`
 */
async function reviewRound(world, sliceId, { findings = [], previous, ingest = true } = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const review = reviewResult({ checklistSize: rendered.checklistSize, findings, previous })
  await writeReview(rendered.resultPath, review)
  if (ingest !== true) return { rendered, review }
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
  return { rendered, review, ingested }
}

/** One review round without findings, ending in the reviewed state. */
async function passReview(world, sliceId) {
  const { ingested } = await reviewRound(world, sliceId)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return ingested
}

test('a module goes from an approved outline through two slices to acceptance', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir, repo, teams } = world

  // First slice: design step creates the two tasks and the Designer task book.
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const designTaskId = started.designTaskId
  const implTaskId = started.board.tasks.impl.id
  assert.ok(designTaskId)
  assert.ok(implTaskId)
  assert.deepEqual(teams.getTask(EXEC.agent, designTaskId).blockedBy, [])
  assert.deepEqual(teams.getTask(EXEC.agent, implTaskId).blockedBy, [designTaskId])
  const designerBook = await readFile(started.taskBookPath, 'utf8')
  assert.ok(designerBook.includes(designTaskId))
  assert.ok(started.text.includes('designer-s01'))
  // The Designer never claims the task; the plugin claims it before completing it on ingest.
  await writeDesign(moduleDir, 'S01')
  const ingested = await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(teams.getTask(EXEC.agent, designTaskId).status, 'completed')

  const confirmed = await tool.execute({
    action: 'design-confirm',
    moduleDir,
    sliceId: 'S01',
    userQuote: '按设计做',
    decisions: [{ text: '只读唯一标记-契约传递', reason: '确认任务书带了决定原文' }]
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.deepEqual(confirmed.decisions, ['D01'])
  assert.ok(confirmed.text.includes('tasker-s01'))
  const taskerBook = await readFile(confirmed.taskBookPath, 'utf8')
  assert.ok(taskerBook.includes('只读唯一标记-契约传递'))
  assert.ok(taskerBook.includes(implTaskId))
  // Every scope entry of the design reaches the Tasker, not the "no scope given" placeholder.
  assert.ok(taskerBook.includes('`src/`'))
  assert.ok(taskerBook.includes('`test/`'))
  assert.ok(!taskerBook.includes('设计稿没有给出范围'))

  // The Tasker edits files inside the scope and delivers.
  await claimTask(teams, implTaskId)
  await writeFileIn(repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(repo, 'test/a.test.js', 'export const fixture = true\n')
  await writeDelivery(resultPathOf(moduleDir, 'S01'), {
    filesTouched: ['src/shared.js', 'test/a.test.js']
  })
  await completeTask(teams, implTaskId)

  const checked = await tool.execute({
    action: 'check', moduleDir, sliceId: 'S01', resultPath: resultPathOf(moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const checkRecord = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(checkRecord.passed, true)
  assert.deepEqual(checkRecord.failures, [])
  assert.equal(checkRecord.verifications.length, 1)
  const evidence = checkRecord.verifications[0]
  assert.equal(evidence.command, 'node -e "process.exit(0)"')
  assert.equal(evidence.exitCode, 0)
  assert.equal(evidence.by, 'plugin')
  assert.equal(evidence.kind, 'test')
  assert.equal(evidence.stale, false)
  assert.ok(evidence.logPath !== '')
  assert.ok((await stat(evidence.logPath)).isFile())
  assert.equal(teams.getTask(EXEC.agent, implTaskId).status, 'completed')

  const patchText = await readFile(checkRecord.patchPath, 'latin1')
  assert.ok(patchText.includes('+export const value = 2'))
  assert.ok(patchText.includes('test/a.test.js'))
  // The change that was already in the work tree when the baseline was taken is not in the patch.
  assert.ok(!patchText.includes('+export const legacy = 2'))

  // The report step only runs after a review round passed.
  await passReview(world, 'S01')
  const reported = await tool.execute({ action: 'report', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const reportText = await readFile(join(moduleDir, 'S01', 'report.md'), 'utf8')
  assert.ok(reportText.startsWith('# S01 报告：状态文件'))
  assert.ok(reportText.includes('## 做了什么'))
  assert.ok(reportText.includes('## 问题和取舍'))
  assert.ok(reportText.includes('## 下一步'))
  assert.ok(reportText.includes('## 附：证据'))
  assert.ok(reportText.includes('node -e'))
  assert.ok(reportText.includes('## 附：改动文件'))
  assert.ok(reportText.includes('src/shared.js'))
  assert.ok(reportText.includes('## 附：审查结果'))
  assert.ok(reportText.includes('仅供参考，不作为证据'))

  const accepted = await tool.execute({ action: 'accept', moduleDir, sliceId: 'S01', userQuote: '验收通过' }, EXEC)
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)

  // Second slice: its baseline already holds what the first slice left in the work tree.
  const startedSecond = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S02' }, EXEC)
  assert.equal(startedSecond.ok, true, startedSecond.text ?? startedSecond.reason)
  await claimTask(teams, startedSecond.designTaskId)
  await writeDesign(moduleDir, 'S02', { scope: ['src/'] })
  const ingestedSecond = await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S02' }, EXEC)
  assert.equal(ingestedSecond.ok, true, ingestedSecond.text ?? ingestedSecond.reason)
  const confirmedSecond = await tool.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S02', userQuote: '第二个也按设计做'
  }, EXEC)
  assert.equal(confirmedSecond.ok, true, confirmedSecond.text ?? confirmedSecond.reason)

  const moduleAfterConfirm = await readModule(moduleDir)
  const sliceSecond = moduleAfterConfirm.slices[1]
  assert.deepEqual(sliceSecond.scope, ['src/'])
  const gitDir = snapshotDir(moduleDir, 'main')
  const baseContent = await runGit(
    ['--git-dir=' + gitDir, 'show', `${sliceSecond.snapshots.base}:src/shared.js`],
    { encoding: 'utf8' }
  )
  assert.equal(baseContent.stdout, 'export const value = 2\n')

  await claimTask(teams, confirmedSecond.implTaskId)
  await writeFileIn(repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(moduleDir, 'S02'), { filesTouched: ['src/shared.js'] })
  await completeTask(teams, confirmedSecond.implTaskId)
  const checkedSecond = await tool.execute({
    action: 'check', moduleDir, sliceId: 'S02', resultPath: resultPathOf(moduleDir, 'S02')
  }, EXEC)
  assert.equal(checkedSecond.ok, true, checkedSecond.text ?? checkedSecond.reason)
  const recordSecond = JSON.parse(await readFile(checkedSecond.checkFile, 'utf8'))
  const patchSecond = await readFile(recordSecond.patchPath, 'latin1')
  assert.ok(patchSecond.includes('+export const value = 3'))
  assert.ok(!patchSecond.includes('+export const value = 2'))

  // The user's own repository was only ever read: refs and objects are unchanged.
  const after = {
    refs: await gitOutput(repo, ['for-each-ref']),
    objects: await gitOutput(repo, ['count-objects', '-v'])
  }
  assert.equal(after.refs, world.before.refs)
  assert.equal(after.objects, world.before.objects)
  assert.equal((await gitOutput(repo, ['for-each-ref', 'refs/slices'])).trim(), '')
})

test('a second check marks old evidence stale and the report only uses the last check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(first.ok, true, first.text ?? first.reason)

  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const second = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)

  const module = await readModule(world.moduleDir)
  const verifications = module.slices[0].verifications
  assert.equal(verifications.length, 2)
  assert.equal(verifications[0].stale, true)
  assert.equal(verifications[1].stale, false)
  assert.equal(module.slices[0].checks.length, 2)

  await passReview(world, 'S01')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const reportText = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  assert.ok(reportText.includes('证据来自第 2 次检查'))
  const rows = reportText.split('\n').filter((line) => line.startsWith('|') && line.includes('「unit」'))
  assert.equal(rows.length, 1)
})

test('a delivered slice can be checked again and the old report is dropped', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await passReview(world, 'S01')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.ok(reported.text.includes('要改的话，先让 Tasker 改完重新 check 上游，再开工下游'))

  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'checked')
  assert.equal(module.slices[0].report, null)
})

test('a slice accepted outside the module does not block a re-check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(first.ok, true, first.text ?? first.reason)
  await passReview(world, 'S01')
  await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)

  // The second slice was finished outside this module, so it never had a baseline of its own.
  const stored = await readModule(world.moduleDir)
  stored.slices[1].status = 'accepted'
  stored.slices[1].snapshots = null
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const second = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
})

test('a downstream slice that starts while the check runs stops the write-back', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await passReview(world, 'S01')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)

  // The check commands themselves make the downstream slice start.
  const moduleJsonPath = join(world.moduleDir, 'module.json')
  const scriptPath = join(world.root, 'start-downstream.mjs')
  await writeFile(scriptPath, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    `const file = ${JSON.stringify(moduleJsonPath)}`,
    "const value = JSON.parse(readFileSync(file, 'utf8'))",
    "value.slices[1].status = 'implementing'",
    "writeFileSync(file, JSON.stringify(value, null, 2) + '\\n')"
  ].join('\n'), 'utf8')
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests[0].command = `node ${scriptPath}`
  await writeFile(moduleJsonPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 4\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const rejected = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.needsUser, true)
  assert.ok(rejected.reason.includes('S02 已经开工'))
  assert.ok(rejected.reason.includes('先和用户确认'))
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'delivered')
})

test('the waiver count includes the slices that were taken back, and names them', async (t) => {
  const world = await setupWorld(t)
  // One Slice waived with the user's own words, and the module-level waiver opened later.
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01', waiveDesign: true, userQuote: '这一片不用设计'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir, text: '整个模块免设计', reason: '用户要求',
    userQuote: '整个模块都不用设计', waiveDesign: true
  }, EXEC)

  const active = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(active.waiver.waivedCount, 1)
  assert.equal(active.waiver.moduleWaiverState, 'active')
  assert.deepEqual(active.waiver.waivedSlices.map((item) => item.sliceId), ['S01'])
  assert.ok(active.text.includes('设计豁免：本模块已豁免 1 片'), active.text)

  // Taking the module-level waiver back keeps the record readable but changes the state it reports.
  await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir, text: '恢复设计', reason: '用户改主意',
    userQuote: '还是要设计', waiveDesign: false
  }, EXEC)
  const revoked = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(revoked.waiver.moduleWaiverState, 'revoked')
  // The revoked object stays on the answer so the earlier decision can still be audited.
  assert.equal(revoked.waiver.moduleWaiver?.id, 'W01')
  assert.equal(revoked.waiver.waivedCount, 1)

  // A waived Slice that was taken back stays in the count and is named as taken back: the record is
  // part of the audit trail, and a number that quietly shrank would contradict the Slice line below it.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].status = 'reverted'
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const afterRevert = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(afterRevert.waiver.waivedCount, 1)
  assert.equal(afterRevert.waiver.revertedCount, 1)
  assert.deepEqual(afterRevert.waiver.waivedSlices.map((item) => ({ id: item.sliceId, reverted: item.reverted })), [
    { id: 'S01', reverted: true }
  ])
  assert.ok(afterRevert.text.includes('设计豁免：本模块已豁免 1 片（其中已退回 1 片：S01；'), afterRevert.text)
  const onDisk = JSON.parse(await readFile(join(world.moduleDir, 'module.json'), 'utf8'))
  assert.equal(onDisk.slices[0].waiver.byUser, true)
  // `status`, `module.md`, the report and `close` read the same statistic, so they print the same line.
  assert.ok(renderModuleDoc(onDisk).includes('设计豁免：本模块已豁免 1 片（其中已退回 1 片：S01；'))
})

test('a module that never opened a waiver reports none', async (t) => {
  const world = await setupWorld(t)
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.waiver.moduleWaiverState, 'none')
  assert.equal(status.waiver.moduleWaiver, null)
  assert.equal(status.waiver.waivedCount, 0)
})
