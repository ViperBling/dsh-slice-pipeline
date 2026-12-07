/**
 * The design stage: team mode, dispatch, risk and split answers, plus the heavier check-stage flows
 * that would otherwise make slice-module-flow-check.test.js the slowest file of the group.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkDispatch } from '../lib/slice-module/dispatch-check.js'
import { readModule } from '../lib/slice-module/store.js'
import { decisionAlignmentOf, renderModuleDoc } from '../lib/slice-module/module-doc.js'
import { renderReviewAppendix } from '../lib/slice-module/report.js'
import { renderReviewPackage } from '../lib/slice-module/review-pack.js'
import { designTaskBookPathOf, fixIssuesPathOf, fixTaskBookPathOf } from '../lib/slice-module/slice-actions.js'
import { confirmedDecisionLines, designerPrompt } from '../lib/slice-module/taskbook.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  classifyFindings, clueNotesOf, decideNext, isQuestion, REACHABILITY_KINDS, validateReview
} from '../lib/slice-module/issues.js'
import { verifyChecklistOf } from '../lib/slice-module/review-actions.js'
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
  fakeP4State,
  reviewFinding,
  reviewResult,
  writeReview
} from './helpers/slice-module.js'
import { runGit } from '../lib/slice-module/git.js'
import {
  currentTree, diffCommits, ensureSnapshotRepo, listTreeFiles, publishedRefCommit, readSnapshotFile,
  restoreSnapshotOptions, snapshotCommit, snapshotDir
} from '../lib/slice-module/snapshot-git.js'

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

/** The mode and blob id one snapshot tree holds for one path, as git wrote them. */
async function treeEntryOf(gitDir, commit, path) {
  const listed = await runGit(['--git-dir=' + gitDir, 'ls-tree', '-z', commit, '--', path], { encoding: 'utf8' })
  const record = String(listed.stdout).split('\0').find((item) => item !== '')
  assert.ok(record !== undefined, `快照树里没有 ${path}`)
  const [meta, name] = record.split('\t')
  const [mode, , oid] = meta.split(' ')
  return { mode, oid, name }
}

test('team mode switches on by itself and the slice-start continues', async (t) => {
  const world = await setupWorld(t)
  world.board.setEnabled(false)

  const result = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(result.ok, true, result.text ?? result.reason)
  assert.ok(result.text.includes('已为本会话打开团队模式'))
  // The convention instance is not registered, but the plain `subagent` tool here takes the model per
  // call, so the Lead is told which route this dispatch passes along instead of a missing instance.
  assert.ok(result.text.includes('角色 designer 按次指定 deepseek/deepseek-v4.1'), result.text)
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

  // A role with no saved route still says where it lands: the convention instance is missing too, and
  // the plain `subagent` tool takes the model per call, so the note names the instance default instead
  // of staying silent about it.
  const noRoute = await checkDispatch({ teams, tools: fakeTools(), agent: EXEC.agent, config: pinned, role: 'reviewer' })
  assert.equal(noRoute.ok, true)
  assert.deepEqual(noRoute.problems, [])
  assert.deepEqual(noRoute.notes, ['没配 roles.reviewer，沿用实例默认'])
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

test('slice-start names the decision kinds a Slice still lacks and the Designer book lists the confirmed ones', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir } = world
  /** The "本片已确认的决定" section of a Designer task book, up to the next numbered section. */
  const decisionSectionOf = (text) => {
    const rest = text.slice(text.indexOf('## 4. 本片已确认的决定'))
    const end = rest.indexOf('\n## 5. ')
    return end < 0 ? rest : rest.slice(0, end)
  }
  // Only `goal` and `acceptance` were discussed; the two required kinds nobody confirmed stay open.
  await tool.execute({
    action: 'decide', moduleDir, kind: 'goal', text: '把状态文件读写做出来', reason: '先有状态才有流程', userQuote: '目标就这样'
  }, EXEC)
  await tool.execute({
    action: 'decide', moduleDir, kind: 'acceptance', text: '读写一致', reason: '用户要看得到结果', userQuote: '验收就这样'
  }, EXEC)

  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // A gap does not block the start: it asks the Lead to confirm the missing kinds with the user.
  assert.equal(started.needsUser, true)
  assert.deepEqual(started.alignment.covered.map((entry) => entry.kind), ['goal', 'acceptance'])
  assert.deepEqual(started.alignment.missing, ['non-goal', 'constraint'])
  const tableRows = started.alignmentTable.split('\n').filter((line) => line.startsWith('| '))
  assert.equal(tableRows.length, 8, started.alignmentTable)
  assert.ok(started.alignmentTable.includes('| 非目标（non-goal） | ⚠ 未对齐 | ⚠ 未对齐 |'), started.alignmentTable)
  assert.ok(started.alignmentTable.includes('| 硬约束（constraint） | ⚠ 未对齐 | ⚠ 未对齐 |'), started.alignmentTable)
  assert.ok(started.text.includes(
    '本片还缺这几类对齐：非目标（non-goal）、硬约束（constraint），建议先和用户确认再派 Designer'
  ), started.text)

  // The discussion output reaches the task book: the module-level decisions of this Slice are named
  // with their kind label, the original wording and the user's own words.
  const book = await readFile(started.taskBookPath, 'utf8')
  assert.ok(book.includes('## 4. 本片已确认的决定'), book)
  assert.ok(book.includes(
    '- D01（目标）：把状态文件读写做出来 — 理由：先有状态才有流程 — 用户原话：「目标就这样」'
  ), book)
  assert.ok(book.includes(
    '- D02（验收）：读写一致 — 理由：用户要看得到结果 — 用户原话：「验收就这样」'
  ), book)
  // A decision that names another Slice does not reach this book's decision section (the module
  // contract section above it still lists every decision, which is what the contract is).
  await tool.execute({
    action: 'decide', moduleDir, kind: 'constraint', text: '另一个 Slice 的硬约束', reason: '只管那一片',
    userQuote: '对', affects: ['S02']
  }, EXEC)
  const restarted = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(restarted.ok, true, restarted.text ?? restarted.reason)
  const restartedBook = await readFile(restarted.taskBookPath, 'utf8')
  assert.equal(decisionSectionOf(restartedBook).includes('另一个 Slice 的硬约束'), false, restartedBook)
  assert.deepEqual(restarted.alignment.missing, ['non-goal', 'constraint'])
})

test('a Slice with no recorded decision sends the Designer book back to the discussion step', async (t) => {
  const world = await setupWorld(t)
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(started.needsUser, true)
  assert.deepEqual(started.alignment.covered, [])
  assert.deepEqual(started.alignment.missing, ['goal', 'non-goal', 'acceptance', 'constraint'])
  const book = await readFile(started.taskBookPath, 'utf8')
  assert.ok(book.includes(
    '本片还没有记录任何决定；先和用户对齐目标、非目标、验收方法与硬约束，用 `decide` 记下来（见 lead-guide 第 3 节）。'
  ), book)
})

test('slice-start with preview reports the alignment table and writes nothing', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir } = world
  const decided = await tool.execute({
    action: 'decide', moduleDir, kind: 'goal', text: '把状态文件读写做出来', reason: '先有状态才有流程', userQuote: '目标就这样'
  }, EXEC)
  const before = await readModule(moduleDir)

  const preview = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01', preview: true }, EXEC)
  assert.equal(preview.ok, true, preview.text ?? preview.reason)
  assert.equal(preview.preview, true)
  // Every dispatch artifact of a real start stays null: nothing was written and nothing was dispatched.
  for (const key of [
    'board', 'designTaskId', 'taskBookPath', 'sha12', 'dispatchMessage', 'dispatchHint', 'handoff', 'externalDispatch'
  ]) {
    assert.equal(preview[key], null, key)
  }
  // The alignment is the whole answer, and the table reaches the Lead inside `text`, because that is the
  // only field the host projects to the model.
  assert.deepEqual(preview.alignment.missing, ['non-goal', 'acceptance', 'constraint'])
  assert.equal(preview.needsUser, true)
  assert.ok(preview.text.includes(`| 目标（goal） | ${decided.id} |`), preview.text)
  assert.ok(preview.text.includes('| 非目标（non-goal） | ⚠ 未对齐 | ⚠ 未对齐 |'), preview.text)
  for (const step of ['kind 依次填：non-goal、acceptance、constraint', '带对应的 kind 补录', '不带 preview']) {
    assert.ok(preview.text.includes(step), preview.text)
  }

  // Zero side effects: the Slice record and the module revision are untouched, no task book was
  // written and no team task was created.
  const after = await readModule(moduleDir)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.slices[0], before.slices[0])
  assert.equal(after.slices[0].status, 'planned')
  await assert.rejects(() => stat(designTaskBookPathOf(moduleDir, 'S01')), /ENOENT/)
  assert.equal(world.teams.listTasks().length, 0)

  // The real call after the preview still has its first dispatch: the preview never counted one.
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const used = await readModule(moduleDir)
  assert.equal(used.slices[0].usage.S01.dispatches, 1)
})

test('a replaced decision stops counting as coverage, and the replacement only reaches the Slices it names', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir } = world
  const decide = async (params) => {
    const result = await tool.execute({ action: 'decide', moduleDir, userQuote: '就这样', ...params }, EXEC)
    assert.equal(result.ok, true, result.text ?? result.reason)
    return result
  }
  const previewOf = (sliceId) => tool.execute({ action: 'slice-start', moduleDir, sliceId, preview: true }, EXEC)
  await decide({ kind: 'goal', text: '把状态文件读写做出来', reason: '先有状态才有流程' })
  await decide({ kind: 'non-goal', text: '不做 P4 支持', reason: '这一轮只做 Git' })
  await decide({ kind: 'acceptance', text: '读写一致', reason: '用户要看得到结果' })
  const constraint = await decide({ kind: 'constraint', text: '不许动 src/legacy.js', reason: '用户自己改过这个文件' })
  const aligned = await previewOf('S01')
  assert.deepEqual(aligned.alignment.missing, [])

  // The replacement names another Slice: on this one the constraint is still in force, so the aligned
  // answer does not change.
  const scoped = await decide({
    kind: 'other', text: '硬约束改成只对另一片生效', reason: '这一片的约束不动', replaces: constraint.id, affects: ['S02']
  })
  const stillAligned = await previewOf('S01')
  assert.deepEqual(stillAligned.alignment.missing, [])
  assert.ok(stillAligned.alignment.covered.some((entry) => entry.kind === 'constraint'), stillAligned.text)
  // On the Slice the replacement does name, the same decision is gone.
  assert.deepEqual(decisionAlignmentOf(await readModule(moduleDir), 'S02').missing, ['constraint'])

  // A replacement without `affects` takes the decision back everywhere: the only constraint is gone, so
  // the gap is reported instead of the Slice still looking aligned.
  const global = await decide({ kind: 'other', text: '硬约束取消', reason: '用户改主意了', replaces: constraint.id })
  const gap = await previewOf('S01')
  assert.deepEqual(gap.alignment.missing, ['constraint'])
  assert.deepEqual(gap.alignment.unclassified.other, [global.id])
  assert.deepEqual(gap.alignment.unclassified.none, [])
  assert.ok(gap.alignmentTable.includes('| 硬约束（constraint） | ⚠ 未对齐 | ⚠ 未对齐 |'), gap.alignmentTable)
  assert.ok(gap.text.includes(`另有 other 1 条（${global.id}）`), gap.text)
  assert.deepEqual(decisionAlignmentOf(await readModule(moduleDir), 'S02').missing, ['constraint'])

  // The Designer book keeps the void decision out of the requirements and marks it as history.
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const book = await readFile(started.taskBookPath, 'utf8')
  const rest = book.slice(book.indexOf('## 4. 本片已确认的决定'))
  const section = rest.slice(0, rest.indexOf('\n## 5. '))
  assert.ok(section.includes('历史（已作废，不要执行）：'), section)
  assert.ok(section.includes(`- ${constraint.id}（硬约束）：已被 ${global.id} 替换，不要执行。`), section)
  assert.ok(section.includes('这些是用户确认过的决定，设计稿要逐条落实'), section)
  assert.equal(section.includes('不许动 src/legacy.js'), false, section)
  assert.equal(section.includes(scoped.id), false, section)
})

test('the Tasker book stops listing a decision a replacement took back', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir } = world
  const decide = async (params) => {
    const result = await tool.execute({ action: 'decide', moduleDir, userQuote: '就这样', ...params }, EXEC)
    assert.equal(result.ok, true, result.text ?? result.reason)
    return result
  }
  /** Section 4 of the implementation book, read straight from the function that renders it. */
  const taskerLinesOf = async (sliceId) => {
    const module = await readModule(moduleDir)
    return confirmedDecisionLines(module, module.slices.find((slice) => slice.id === sliceId), [])
  }
  const constraint = await decide({ kind: 'constraint', text: '不许动 src/legacy.js', reason: '用户自己改过这个文件' })
  // A replacement that names another Slice only leaves this one in force: the Tasker still has to obey
  // the constraint, and must not be told it is gone.
  await decide({
    kind: 'other', text: '硬约束只对另一片生效', reason: '这一片的约束不动', replaces: constraint.id, affects: ['S02']
  })
  const inForce = await taskerLinesOf('S01')
  assert.ok(inForce.includes(`- ${constraint.id}：不许动 src/legacy.js（理由：用户自己改过这个文件）`), inForce.join('\n'))
  assert.equal(inForce.some((line) => line.includes('不要执行')), false, inForce.join('\n'))

  // A replacement without `affects` takes it back everywhere: the requirement leaves the list and only
  // the do-not-execute note stays, so the Tasker knows the decision exists without obeying it.
  const global = await decide({ kind: 'other', text: '硬约束取消', reason: '用户改主意了', replaces: constraint.id })
  const voided = await taskerLinesOf('S01')
  assert.equal(voided.some((line) => line.startsWith(`- ${constraint.id}：`)), false, voided.join('\n'))
  assert.ok(voided.includes(`- ${constraint.id}（硬约束）：已被 ${global.id} 替换，不要执行。`), voided.join('\n'))
})

test('the contract section of a Designer book only marks the replacements that reach this Slice', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir } = world
  const decide = async (params) => {
    const result = await tool.execute({ action: 'decide', moduleDir, userQuote: '就这样', ...params }, EXEC)
    assert.equal(result.ok, true, result.text ?? result.reason)
    return result
  }
  /** One numbered section of a task book, up to the next one. */
  const sectionOf = (text, number) => {
    const rest = text.slice(text.indexOf(`## ${number}. `))
    const end = rest.indexOf(`\n## ${number + 1}. `)
    return end < 0 ? rest : rest.slice(0, end)
  }
  await decide({ kind: 'goal', text: '把状态文件读写做出来', reason: '先有状态才有流程' })
  const constraint = await decide({ kind: 'constraint', text: '不许动 src/legacy.js', reason: '用户自己改过这个文件' })
  // The replacement names another Slice, so on this one the constraint is still in force.
  const scoped = await decide({
    kind: 'other', text: '硬约束只对另一片生效', reason: '这一片的约束不动', replaces: constraint.id, affects: ['S02']
  })

  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const book = await readFile(started.taskBookPath, 'utf8')
  const contract = sectionOf(book, 3)
  const decisions = sectionOf(book, 4)
  // Section 3 lists every decision of the module, but a replacement note is a claim about this Slice: the
  // same book must never call the constraint replaced above and require it below.
  assert.ok(contract.includes(`- ${constraint.id}：不许动 src/legacy.js`), contract)
  assert.equal(contract.includes('（已被 '), false, contract)
  assert.equal(contract.includes(`（替换 ${constraint.id}）`), false, contract)
  assert.ok(decisions.includes(
    `- ${constraint.id}（硬约束）：不许动 src/legacy.js — 理由：用户自己改过这个文件`
  ), decisions)
  assert.equal(decisions.includes('不要执行'), false, decisions)

  // On the Slice the replacement does name, the two sections agree that the constraint is gone.
  const module = await readModule(moduleDir)
  const second = designerPrompt({
    module,
    slice: module.slices.find((slice) => slice.id === 'S02'),
    pluginRoot: PLUGIN_ROOT,
    sliceDir: join(moduleDir, 'slices', 'S02')
  })
  const secondContract = sectionOf(second, 3)
  const secondDecisions = sectionOf(second, 4)
  assert.ok(secondContract.includes(`（已被 ${scoped.id} 替换）`), secondContract)
  assert.ok(secondContract.includes(`（替换 ${constraint.id}）`), secondContract)
  assert.equal(secondDecisions.includes(`- ${constraint.id}：不许动 src/legacy.js`), false, secondDecisions)
  assert.ok(secondDecisions.includes(`已被 ${scoped.id} 替换，不要执行。`), secondDecisions)
})

/** A failure condition that can be called true or false, as a Reviewer has to write it. */
const JUDGEABLE_CONDITION = { when: '读数为空且带取消标记时调用结算', actual: '抛出 TypeError', expected: '返回 0' }

/**
 * One Slice record whose issues are the ones a review round just wrote.
 * @param issues - stored issues
 * @param round - the round those issues belong to
 * @returns the Slice record `decideNext` reads
 */
function sliceWithIssues(issues, round = 1) {
  return {
    id: 'S03',
    title: '结算读数',
    parts: [],
    usage: { S03: { dispatches: 1, fixRounds: 0 } },
    reviews: [{ part: 'S03', round, ingestedAt: '2026-02-03T04:05:06.000Z' }],
    issues
  }
}

test('a red problem without a failure condition becomes a question instead of a fix round', () => {
  const finding = reviewFinding({ severity: 'red', category: 'bug', continues: null })
  assert.equal(isQuestion(finding), true)
  const issues = classifyFindings([finding], { partId: 'S03', round: 1 })
  assert.equal(issues[0].status, 'question')
  assert.equal(issues[0].question, true)
  // The reason has to be readable from the result, not only from the review file.
  assert.match(issues[0].questionReason, /failureCondition/)
  assert.deepEqual(issues[0].failureCondition, { when: '', actual: '', expected: '' })
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.equal(next.next, 'reviewed')
  assert.deepEqual(next.fixList, [])
})

test('a red problem that does not say whether it continues an earlier one is a question too', () => {
  const finding = reviewFinding({ severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION })
  assert.equal(isQuestion(finding), true)
  const issues = classifyFindings([finding], { partId: 'S03', round: 1 })
  assert.equal(issues[0].status, 'question')
  assert.match(issues[0].questionReason, /continues/)
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.deepEqual(next.fixList, [])
})

test('a judgeable red problem is handed to the verification step, not straight to a fix round', () => {
  const finding = reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null
  })
  assert.equal(isQuestion(finding), false)
  const issues = classifyFindings([finding], { partId: 'S03', round: 1 })
  assert.equal(issues[0].status, 'open')
  assert.equal(issues[0].questionReason, null)
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  // Nobody reproduced the problem yet, so no fix round is opened from the review result alone.
  assert.equal(next.next, 'verify')
  assert.deepEqual(next.fixList, [])
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1'])
  // The three fields travel with the issue, so the checklist prints the condition as the Reviewer wrote it.
  assert.deepEqual(next.verifyList[0].failureCondition, JUDGEABLE_CONDITION)
  assert.equal(next.verifyList[0].continues, null)
  assert.equal(next.verifyList[0].whyNotClosed, '')
  // Lifting a stop with a bigger budget is not a verdict on a blocker nobody ran: the item still goes
  // back to the verification instead of costing a fix round.
  const lifted = decideNext(sliceWithIssues(issues), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true
  })
  assert.equal(lifted.next, 'verify')
  assert.deepEqual(lifted.fixList, [])
  assert.deepEqual(lifted.verifyList.map((issue) => issue.id), ['S03-R1-1'])
  // A blocker this round really answered - or one the user ruled on item by item - may skip it.
  const answered = [{ ...issues[0], verifyResult: 'confirmed', verifyEvidence: '跑一次就崩了', verifyRound: 1 }]
  const settled = decideNext(sliceWithIssues(answered), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true
  })
  assert.equal(settled.next, 'fix')
  assert.deepEqual(settled.fixList.map((issue) => issue.id), ['S03-R1-1'])
  const decided = decideNext(sliceWithIssues(issues), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true,
    decidedIds: ['S03-R1-1']
  })
  assert.equal(decided.next, 'fix')
  assert.deepEqual(decided.fixList.map((issue) => issue.id), ['S03-R1-1'])
  // A conclusion of an earlier round says nothing about the code this round judges.
  const stale = [{ ...issues[0], verifyResult: 'confirmed', verifyEvidence: '上一轮跑过', verifyRound: 0 }]
  const again = decideNext(sliceWithIssues(stale), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true
  })
  assert.equal(again.next, 'verify')
})

test('the fix budget is read only after every blocker was verified', () => {
  // A round whose work is already done still has a blocker nobody ran: the Slice goes to verification
  // first, so the spent fix budget cannot stop it before the Lead ever looked at the problem.
  const issues = classifyFindings([blockerFinding({ issue: '读数为空时结算会崩' })], { partId: 'S03', round: 1 })
  const spent = { ...sliceWithIssues(issues), usage: { S03: { dispatches: 4, fixRounds: 2 } } }
  const lifted = { budget: { fixRounds: 2, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true }
  const next = decideNext(spent, lifted)
  assert.equal(next.next, 'verify')
  assert.equal(next.kind, null)
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1'])
  // Once the conclusion is on record the budget decides, and a limit reached there is a real stop that
  // names the problems it is about.
  const answered = [{ ...issues[0], verifyResult: 'confirmed', verifyEvidence: '跑一次就崩了', verifyRound: 1 }]
  const stopped = decideNext({ ...spent, issues: answered }, lifted)
  assert.equal(stopped.next, 'stop')
  assert.equal(stopped.kind, 'fix-limit')
  assert.match(stopped.detail, /S03-R1-1/)
  assert.deepEqual(stopped.fixList, [])
  assert.deepEqual(stopped.verifyList, [])
})

test('the entrance a problem came in through does not decide between a stop and a fix round', () => {
  const withEntry = reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null, entry: 'tool-action'
  })
  const withoutEntry = reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null
  })
  const issues = classifyFindings([withEntry, withoutEntry], { partId: 'S03', round: 1 })
  assert.deepEqual(issues.map((issue) => issue.entry), ['tool-action', null])
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  // Both are blockers: the entrance is only a clue for the verification, never a reason to stop.
  assert.equal(next.next, 'verify')
  assert.equal(next.verifyList.length, 2)
})

test('the checklist marks a problem that continues a closed one and tells the Lead to refute it first', () => {
  const closed = {
    id: 'S03-R1-1',
    part: 'S03',
    round: 1,
    severity: 'red',
    category: 'bug',
    mustFix: null,
    question: false,
    issue: '读数为空时结算会崩',
    status: 'closed',
    outcome: 'fixed'
  }
  const repeated = classifyFindings([reviewFinding({
    severity: 'red',
    category: 'bug',
    issue: '空读数带取消标记时结算还是崩',
    impact: '用户看到崩溃窗口',
    failureCondition: JUDGEABLE_CONDITION,
    continues: 'S03-R1-1',
    whyNotClosed: '上一轮只补了空数组分支',
    entry: 'user-input'
  })], { partId: 'S03', round: 2 })[0]
  const text = verifyChecklistOf({
    sliceId: 'S03', round: 2, issues: [repeated], allIssues: [closed, repeated]
  }).join('\n')
  for (const piece of [
    'S03-R2-1', '🔴', '空读数带取消标记时结算还是崩', '用户看到崩溃窗口',
    `当${JUDGEABLE_CONDITION.when}时`, `实际${JUDGEABLE_CONDITION.actual}`, `期望${JUDGEABLE_CONDITION.expected}`,
    '入口：user-input', '接的是已关闭的 S03-R1-1', '多半是老洞换个说法', 'refuted'
  ]) {
    assert.ok(text.includes(piece), `${piece} 不在核实清单里：${text}`)
  }
  // The step is the Lead running the problem, never the user grading it.
  assert.ok(text.includes('不是让用户拍板'), text)
  assert.ok(!text.includes('交给用户定级'), text)
  // A missing entrance is reported as a clue the Lead has to work around, not as an error.
  const bare = classifyFindings([reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null
  })], { partId: 'S03', round: 2 })[0]
  const bareText = verifyChecklistOf({ sliceId: 'S03', round: 2, issues: [bare], allIssues: [bare] }).join('\n')
  assert.ok(bareText.includes('审查者没写入口'), bareText)
})

test('a blocker that continues a closed problem goes to verification with the mark, never a stop', () => {
  const closed = classifyFindings([blockerFinding({
    issue: '读数为空时结算会崩', continues: null, entry: 'tool-action', reachability: 'certain'
  })], { partId: 'S03', round: 1 })[0]
  const earlier = { ...closed, status: 'closed', outcome: 'fixed' }
  const repeated = classifyFindings([blockerFinding({
    issue: '空读数带取消标记时结算还是崩',
    continues: earlier.id,
    whyNotClosed: '上一轮只补了空数组分支，没管取消标记',
    entry: 'user-input',
    reachability: 'conditional'
  })], { partId: 'S03', round: 2 })[0]
  const next = decideNext(sliceWithIssues([earlier, repeated], 2), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 2
  })
  // The repeated root cause is no stop of its own any more: it is verified like every other blocker.
  assert.equal(next.next, 'verify')
  assert.equal(next.kind, null)
  assert.equal(next.detail, null)
  assert.deepEqual(next.fixList, [])
  assert.deepEqual(next.verifyList.map((issue) => issue.id), [repeated.id])
  // The mark that says it continues a closed problem is still on the checklist, with what to do about it.
  const text = verifyChecklistOf({
    sliceId: 'S03', round: 2, issues: next.verifyList, allIssues: [earlier, repeated]
  }).join('\n')
  for (const piece of [
    repeated.id, earlier.id, '接的是已关闭的', '多半是老洞换个说法', '复现不了就判 refuted',
    `当${JUDGEABLE_CONDITION.when}时`, `实际${JUDGEABLE_CONDITION.actual}`, `期望${JUDGEABLE_CONDITION.expected}`
  ]) {
    assert.ok(text.includes(piece), `${piece} 不在核实清单里：${text}`)
  }
  assert.ok(!text.includes('同一个洞换了个说法'), text)
})

test('every reachability level is stored on the issue and shown on the checklist, and a missing one is called out', () => {
  const issues = classifyFindings([
    blockerFinding({ issue: '正常调用就会崩', reachability: 'certain' }),
    blockerFinding({ issue: '某一组状态才崩', reachability: 'conditional' }),
    blockerFinding({ issue: '极端组合才崩', reachability: 'contrived' }),
    blockerFinding({ issue: '插件走不到这个分支', reachability: 'unreachable' }),
    blockerFinding({ issue: '审查者什么都没写' }),
    blockerFinding({ issue: '审查者写了四档以外的值', reachability: 'sure-thing' })
  ], { partId: 'S03', round: 1 })
  // Four levels are stored as written; nothing and anything else read as "not written", never as a level
  // the Reviewer did not choose.
  assert.deepEqual(issues.map((issue) => issue.reachability), [
    'certain', 'conditional', 'contrived', 'unreachable', null, null
  ])
  // A blocker without a usable level is still a blocker: the field never decides what happens next.
  assert.ok(issues.every((issue) => issue.status === 'open'), JSON.stringify(issues.map((issue) => issue.status)))
  const text = verifyChecklistOf({ sliceId: 'S03', round: 1, issues, allIssues: issues }).join('\n')
  for (const reachability of REACHABILITY_KINDS) {
    assert.ok(text.includes(`可达性：${reachability}`), `${reachability} 不在核实清单里：${text}`)
  }
  // The four levels are spelled out, so the Lead does not have to look the meaning up to pick a problem.
  for (const meaning of [
    '按文档正常调用就会触发', '特定合法的数据 / 状态组合下触发', '需要先违反已写明的前提', '插件自己走不到这个分支'
  ]) {
    assert.ok(text.includes(meaning), `${meaning} 不在核实清单里：${text}`)
  }
  // Both the missing level and the one outside the four are called out as not written.
  assert.equal(text.split('审查者没写可达性').length - 1, 2, text)
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.equal(next.next, 'verify')
  assert.deepEqual(next.verifyList.map((issue) => issue.id), issues.map((issue) => issue.id))
})

test('reachability is a clue, not a gate: contrived and unreachable blockers still go to verification', () => {
  const issues = classifyFindings([
    blockerFinding({ issue: '极端组合才崩', reachability: 'contrived' }),
    blockerFinding({ issue: '插件走不到这个分支', reachability: 'unreachable' })
  ], { partId: 'S03', round: 1 })
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  // Neither level opens a fix round, downgrades the problem or closes it: everything is verified first.
  assert.equal(next.next, 'verify')
  assert.equal(next.kind, null)
  assert.deepEqual(next.fixList, [])
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1', 'S03-R1-2'])
  assert.deepEqual(issues.map((issue) => issue.status), ['open', 'open'])
})


/** A blocker a Reviewer fully wrote: trigger path, judgeable failure condition, explicit continues. */
function blockerFinding(overrides = {}) {
  return reviewFinding({
    severity: 'red',
    category: 'bug',
    failureCondition: JUDGEABLE_CONDITION,
    continues: null,
    ...overrides
  })
}

/**
 * Bring one Slice to the checked state: design confirmed, work delivered, check passed.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @returns the module document after the check
 */
async function checkedSlice(world, sliceId) {
  const { confirmed } = await startAndConfirm(world, sliceId)
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, sliceId), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, resultPath: resultPathOf(world.moduleDir, sliceId)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return readModule(world.moduleDir)
}

/**
 * Render one review round and write the Reviewer's result.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @param findings - the Reviewer's findings
 * @returns `{ rendered, review }`
 */
async function renderReview(world, sliceId, findings) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const review = reviewResult({ checklistSize: rendered.checklistSize, findings })
  await writeReview(rendered.resultPath, review)
  return { rendered, review }
}

/** Ingest the review result that was just written. */
function ingestReview(world, sliceId, rendered) {
  return world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
}

test('a review round with red items lands in verifying and spends no dispatch or task book', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩', entry: 'tool-action', reachability: 'certain' }),
    blockerFinding({ issue: '取消后结算仍会崩', impact: '用户看到崩溃窗口', reachability: 'contrived' })
  ])
  const afterRender = await readModule(world.moduleDir)
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const module = await readModule(world.moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.status, 'verifying')
  assert.deepEqual(slice.verify.issueIds, ['S01-R1-1', 'S01-R1-2'])
  // The whole point of the step: no dispatch counted, no fix round counted, no artifacts written.
  assert.deepEqual(slice.usage, afterRender.slices[0].usage)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  assert.equal(existsSync(fixIssuesPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  // The checklist carries what the Lead needs to run the problems and says who does the judging.
  for (const piece of [
    'S01-R1-1', 'S01-R1-2', '读数为空时结算会崩', '取消后结算仍会崩', '入口：tool-action',
    '审查者没写入口', `当${JUDGEABLE_CONDITION.when}时`, 'review-verify', '不是让用户拍板',
    '可达性：certain', '可达性：contrived', '按文档正常调用就会触发', '只是审查者给的线索，不做任何自动判定'
  ]) {
    assert.ok(ingested.text.includes(piece), `${piece} 不在核实清单里：${ingested.text}`)
  }
  assert.ok(!ingested.text.includes('交给用户定级'), ingested.text)
  // The level is stored on the issue and never closes or downgrades one: a contrived blocker is verified
  // in exactly the same round as a certain one, with no fix round opened for either.
  assert.deepEqual(slice.issues.map((issue) => issue.reachability), ['certain', 'contrived'])
  assert.deepEqual(slice.issues.map((issue) => issue.status), ['open', 'open'])
})

test('review-verify opens the fix round only for the blocker that reproduced', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  // Called before any verification round, the action has nothing to verify and says so.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'refuted', evidence: '跑了 20 次都没复现' }]
    }, EXEC),
    /核实中/
  )

  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩', reachability: 'conditional' }),
    blockerFinding({ issue: '取消后结算仍会崩' }),
    blockerFinding({ issue: '重复点结算会多记一笔', category: 'hard-rule' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const usageBefore = (await readModule(world.moduleDir)).slices[0].usage.S01

  // An answer without evidence and a list that misses one item are refused before anything is written.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '   ' },
        { id: 'S01-R1-3', result: 'downgrade', evidence: '读 src/settle.js:42' }
      ]
    }, EXEC),
    /evidence 不能为空/
  )
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '构造了 20 组空读数都没有崩' }
      ]
    }, EXEC),
    /漏了这些待核实项：S01-R1-3/
  )
  // The same item twice and an id outside the checklist are both refused as well.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-1', result: 'refuted', evidence: '又跑了一遍，还是复现' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '跑了 20 组都没崩' },
        { id: 'S01-R1-3', result: 'downgrade', evidence: '读 src/settle.js:42' }
      ]
    }, EXEC),
    /id 重复了/
  )
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '跑了 20 组都没崩' },
        { id: 'S01-R1-3', result: 'downgrade', evidence: '读 src/settle.js:42' },
        { id: 'S01-R1-9', result: 'refuted', evidence: '这一轮根本没有这条' }
      ]
    }, EXEC),
    /不在这一轮的待核实清单里/
  )
  const unchanged = await readModule(world.moduleDir)
  assert.deepEqual(unchanged.slices[0].usage.S01, usageBefore)
  assert.equal(unchanged.slices[0].status, 'verifying')

  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError: 读数为空' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '构造了 20 组空读数带取消标记，都没有崩' },
      { id: 'S01-R1-3', result: 'downgrade', evidence: '重复点击确实多记一笔，但界面上看不见' }
    ]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')
  assert.equal(verified.status, 'fixing')
  const after = await readModule(world.moduleDir)
  const slice = after.slices[0]
  assert.equal(slice.status, 'fixing')
  // This is the moment the dispatch and the fix round are spent - not the review ingest.
  assert.equal(slice.usage.S01.dispatches, usageBefore.dispatches + 1)
  assert.equal(slice.usage.S01.fixRounds, usageBefore.fixRounds + 1)
  const byId = new Map(slice.issues.map((issue) => [issue.id, issue]))
  assert.equal(byId.get('S01-R1-1').status, 'open')
  assert.equal(byId.get('S01-R1-1').verifyResult, 'confirmed')
  assert.match(byId.get('S01-R1-1').verifyEvidence, /settle\.js/)
  assert.equal(byId.get('S01-R1-2').status, 'closed')
  assert.equal(byId.get('S01-R1-2').outcome, 'refuted-by-verify')
  assert.match(byId.get('S01-R1-2').verifyEvidence, /20 组/)
  assert.equal(byId.get('S01-R1-3').severity, 'yellow')
  assert.equal(byId.get('S01-R1-3').mustFix, null)
  assert.match(byId.get('S01-R1-3').verifyEvidence, /多记一笔/)
  // The fix round hands over the blocker that reproduced plus the downgraded one, never the refuted one.
  assert.deepEqual(verified.fixListIds, ['S01-R1-1', 'S01-R1-3'])
  assert.equal(existsSync(verified.taskBookPath), true)
  const fixIssues = JSON.parse(await readFile(verified.issuesPath, 'utf8'))
  assert.deepEqual(fixIssues.issues.map((issue) => issue.id), ['S01-R1-1', 'S01-R1-3'])
  // How far the plugin gets with each problem travels into the fix round too; a reviewer that wrote
  // nothing leaves null instead of an invented level.
  assert.deepEqual(fixIssues.issues.map((issue) => issue.reachability), ['conditional', null])
})

test('review-verify that refutes every blocker marks the Slice reviewed without spending a dispatch', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩' }),
    blockerFinding({ issue: '取消后结算仍会崩' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const usageBefore = (await readModule(world.moduleDir)).slices[0].usage.S01
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'refuted', evidence: '空读数走的是另一条分支，跑 30 次都没崩' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '读 src/settle.js:12，取消标记先被短路了' }
    ]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'reviewed')
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'reviewed')
  assert.deepEqual(slice.usage.S01, usageBefore)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  // Every blocker says why it does not count, with the evidence the Lead gave.
  assert.ok(verified.text.includes('S01-R1-1'), verified.text)
  assert.ok(verified.text.includes('为什么不算'), verified.text)
  assert.ok(verified.text.includes('取消标记先被短路了'), verified.text)
})

test('more fix rounds do not decide an unverified blocker, the Slice goes back to verifying', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '交付回执的字段名和契约对不上', category: 'contract' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  // A contract problem stops the round before anything was run, so nothing is settled yet.
  assert.equal(ingested.ok, false)
  assert.equal(ingested.kind, 'review-contract')
  const before = (await readModule(world.moduleDir)).slices[0]
  assert.equal(before.status, 'blocked')

  // The user only agreed to more fix rounds. That is budget, not a verdict on the blocker.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一轮修复', addFixRounds: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'verifying')
  assert.equal(lifted.next, 'verify')
  assert.deepEqual(lifted.verifyIds, ['S01-R1-1'])
  assert.ok(lifted.text.includes('review-verify'), lifted.text)
  assert.ok(lifted.text.includes('S01-R1-1'), lifted.text)
  const after = (await readModule(world.moduleDir)).slices[0]
  assert.equal(after.status, 'verifying')
  assert.deepEqual(after.verify.issueIds, ['S01-R1-1'])
  // No fix round was opened and no dispatch was spent: the verification comes first.
  assert.deepEqual(after.usage.S01, before.usage.S01)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  assert.equal(existsSync(fixIssuesPathOf(world.moduleDir, 'S01', 'S01', 1)), false)

  // Once the problem is really reproduced, the same stop opens the fix round.
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: '照回执字段跑一遍，读出来的名字是 contractVersion' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')
  assert.deepEqual(verified.fixListIds, ['S01-R1-1'])
})

test('the next part is measured from the round that was really taken back', async (t) => {
  const world = await setupWorld(t)
  // A design that lists two parts is done one part at a time, so the second one needs a diff base.
  const { confirmed } = await startAndConfirm(world, 'S01', {
    design: { split: { needed: false, parts: ['先做状态', '再做动作'] } }
  })
  const sliceAtStart = (await readModule(world.moduleDir)).slices[0]
  assert.equal(sliceAtStart.parts.length, 2)
  assert.equal(sliceAtStart.parts[0].id, 'S01-a')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(first.ok, true, first.text ?? first.reason)

  // Round 1 of the first part finds a blocker: the Lead reproduces it, so a fix round opens.
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-a-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')

  // The Tasker fixes it, hands the work back with one reply per fix-list item, and the check passes.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-a-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  const second = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)

  // Round 2 comes back clean, so the part is taken back and the next part starts from this round's commit.
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-a-R1-1', status: 'resolved', evidence: '改完再跑同一组输入不再抛错' }]
  })
  assert.equal(round2.ingested.ok, true, round2.ingested.text ?? round2.ingested.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const reviews = slice.reviews.filter((review) => review.part === 'S01-a')
  assert.equal(reviews.length, 2)
  // The two rounds judge different snapshots, so an old commit cannot pass for the new one.
  assert.notEqual(reviews[0].commit, reviews[1].commit)
  assert.equal(reviews[1].ingestedAt !== null, true)
  // The diff base of the next part is the commit of the round that was just taken back, never the older one.
  assert.equal(slice.parts[0].doneCommit, reviews[1].commit)
  assert.notEqual(slice.parts[0].doneCommit, reviews[0].commit)
  assert.equal(slice.parts[1].doneCommit, null)
  assert.equal(slice.currentPart, 1)
  assert.equal(slice.status, 'implementing')
})

test('a failed external build during verification leaves a check that can go on', async (t) => {
  const world = await setupWorld(t)
  // One external build item: the plugin never runs it, the Lead registers what the editor reported.
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const firstCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(firstCheck.ok, true, firstCheck.text ?? firstCheck.reason)
  const build = (passed, output) => world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed,
    output
  }, EXEC)
  assert.equal((await build(true, 'Build succeeded')).ok, true)

  // Round 1: one blocker is reproduced, so a fix round opens.
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.next, 'fix')

  // The fix round is measured by a second check, and round 2 finds another blocker.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  const secondCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(secondCheck.ok, true, secondCheck.text ?? secondCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '空读数还是崩' }],
    findings: [blockerFinding({ issue: '取消后结算仍会崩' })]
  })
  assert.equal(round2.ingested.ok, true, round2.ingested.text ?? round2.ingested.reason)
  assert.equal(round2.ingested.status, 'verifying')

  // The compile result for that very check turns out to be a failure: the round that judged it is void.
  const failed = await build(false, 'Build finished with 3 errors')
  assert.equal(failed.ok, false)
  assert.equal(failed.sendBack, true)
  assert.ok(failed.text.includes('也一起作废了'), failed.text)
  const afterFailure = (await readModule(world.moduleDir)).slices[0]
  assert.equal(afterFailure.status, 'fixing')
  const rounds = afterFailure.reviews.filter((review) => review.part === 'S01')
  assert.equal(rounds.length, 2)
  assert.equal(rounds[0].invalidated, undefined)
  assert.equal(rounds[1].invalidated, true)
  // The findings of the void round close with it instead of asking the Lead to run code that is gone.
  const voided = afterFailure.issues.find((issue) => issue.round === 2)
  assert.equal(voided.status, 'closed')
  assert.equal(voided.outcome, 'invalidated')

  // The next check asks for the replies of the fix round that was really dispatched, not for a fix list
  // of a round that never opened one.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理，取消标记也短路了', evidence: 'src/shared.js:1' }]
  })
  const thirdCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(thirdCheck.ok, true, thirdCheck.text ?? thirdCheck.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'checked')
})

test('a tree that moved while the user was deciding never reaches the fix round of resolve', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')
  // The fix rounds of this part are used up, so the reproduced blocker stops the flow with its conclusion
  // saved instead of opening a round.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage.S01.fixRounds = 2
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const stopped = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.kind, 'fix-limit')
  const atStop = (await readModule(world.moduleDir)).slices[0]

  // While the user is deciding, the work tree changes under the review that produced that conclusion.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 99\n')
  await assert.rejects(
    () => world.tool.execute({
      action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一轮修复', addFixRounds: 1
    }, EXEC),
    /工作区又变了[\s\S]*作废[\s\S]*review-render/
  )
  const after = (await readModule(world.moduleDir)).slices[0]
  // The fix round never opened, so no dispatch left the Slice and no artifact of it exists.
  assert.deepEqual(after.usage.S01, atStop.usage.S01)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  assert.equal(existsSync(fixIssuesPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  // Same handling as a refusal in review-verify: the round and its findings are void and the Slice is back
  // where a check can measure the work again.
  assert.equal(after.status, 'implementing')
  assert.equal(after.reviews[0].invalidated, true)
  assert.equal(after.issues[0].status, 'closed')
  assert.equal(after.issues[0].outcome, 'invalidated')
  assert.equal(after.blockedReason, null)
})

test('voiding a review round takes back the verdicts it gave to older problems', async (t) => {
  const world = await setupWorld(t)
  // One external build item: the plugin never runs it, the Lead registers what the editor reported.
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const build = (passed, output) => world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed,
    output
  }, EXEC)
  const deliver = (replies) => writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    ...(replies === undefined ? {} : { replies })
  })
  const runCheck = () => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)

  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await deliver()
  await completeTask(world.teams, confirmed.implTaskId)
  const firstCheck = await runCheck()
  assert.equal(firstCheck.ok, true, firstCheck.text ?? firstCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)

  // Round 1 finds one blocker, the Lead reproduces it, so a fix round opens.
  const round1 = await reviewRound(world, 'S01', { findings: [blockerFinding({ issue: '读数为空时结算会崩' })] })
  assert.equal(round1.ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.next, 'fix')

  // The fix round is measured by a second check, and round 2 pushes the same problem back as a rebuttal.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await deliver([{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }])
  const secondCheck = await runCheck()
  assert.equal(secondCheck.ok, true, secondCheck.text ?? secondCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '空读数走的是另一条分支' }]
  })
  assert.equal(round2.ingested.status, 'verifying')
  const raised = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(raised.disputes, 1)
  assert.equal(raised.verdicts.length, 1)

  // The compile result for that very check turns out to be a failure, so round 2 is void.
  const failed = await build(false, 'Build finished with 3 errors')
  assert.equal(failed.ok, false)
  assert.equal(failed.sendBack, true)
  const rolled = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  // The dispute round 2 raised goes away with it, and so does the verdict that raised it. The verification
  // conclusion of round 1 was never part of round 2, so it stays.
  assert.equal(rolled.disputes, 0)
  assert.equal(rolled.verdicts.length, 0)
  assert.equal(rolled.status, 'open')
  assert.equal(rolled.verifyResult, 'confirmed')

  // A third round may disagree again: this is the only dispute on record, so the flow goes on to the
  // verification instead of stopping on a count the void round had already produced.
  await deliver([{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }])
  const thirdCheck = await runCheck()
  assert.equal(thirdCheck.ok, true, thirdCheck.text ?? thirdCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round3 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '空读数走的是另一条分支' }]
  })
  assert.equal(round3.ingested.ok, true, round3.ingested.text ?? round3.ingested.reason)
  assert.equal(round3.ingested.status, 'verifying')
  const again = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(again.disputes, 1)
})

test('a ruling the user gave survives a stop that only asked for more budget', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '交付回执的字段名和契约对不上', category: 'contract' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  // A contract problem stops the round before anything was run, so this blocker has no conclusion yet.
  assert.equal(ingested.ok, false)
  assert.equal(ingested.kind, 'review-contract')
  // The fix rounds of this part are used up as well, so the ruling below cannot open a round either.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage.S01.fixRounds = 2
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const ruled = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这条要修，别记待办',
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'fix' }]
  }, EXEC)
  assert.equal(ruled.ok, false)
  assert.equal(ruled.kind, 'fix-limit')
  const decided = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  // The ruling lives on the issue as a ruling, with the part and the round it was made for, and it never
  // wears the shape of something the Lead ran.
  assert.deepEqual(decided.userDecision.outcome, 'fix')
  assert.equal(decided.userDecision.part, 'S01')
  assert.equal(decided.userDecision.round, 1)
  assert.ok(decided.userDecision.basis.includes('这条要修'), decided.userDecision.basis)
  assert.equal(decided.verifyResult, undefined)
  assert.equal(decided.verifyEvidence, undefined)

  // Only the budget is added this time. The problem the user already ruled on must not come back as one
  // nobody settled just because the parameter is missing from this call.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一轮修复', addFixRounds: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'fixing')
  assert.deepEqual(lifted.fixListIds, ['S01-R1-1'])
})

test('a snapshot check that cannot run refuses the verification without voiding the round', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')

  // The two trees cannot be compared any more - the baseline is gone - and that is not the same thing as
  // a tree that provably moved. Nothing may be thrown away on "I could not look".
  const stored = await readModule(world.moduleDir)
  stored.slices[0].snapshots = { ...stored.slices[0].snapshots, base: '' }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
    }, EXEC),
    /没法比较工作区快照[\s\S]*没有作废/
  )
  const kept = (await readModule(world.moduleDir)).slices[0]
  // The checklist, the round and the findings are all still there, so the same call can simply be retried.
  assert.equal(kept.status, 'verifying')
  assert.deepEqual(kept.verify.issueIds, ['S01-R1-1'])
  assert.equal(kept.reviews[0].invalidated, undefined)
  assert.equal(kept.issues[0].status, 'open')
  assert.equal(kept.issues[0].outcome, null)
  assert.equal(kept.issues[0].verifyResult, undefined)
})

test('a failed external build with no dispatch left records the send-back instead of paying for it', async (t) => {
  const world = await setupWorld(t)
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const build = (passed, output) => world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed,
    output
  }, EXEC)
  const runCheck = () => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)

  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  assert.equal((await runCheck()).ok, true)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round1 = await reviewRound(world, 'S01', { findings: [blockerFinding({ issue: '读数为空时结算会崩' })] })
  assert.equal(round1.ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.next, 'fix')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  assert.equal((await runCheck()).ok, true)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '空读数还是崩' }],
    findings: [blockerFinding({ issue: '取消后结算仍会崩' })]
  })
  assert.equal(round2.ingested.status, 'verifying')

  // Every dispatch of this part is gone, so the send-back this failure asks for cannot be paid for.
  const exhausted = await readModule(world.moduleDir)
  exhausted.slices[0].usage.S01.dispatches = 10
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(exhausted, null, 2)}\n`, 'utf8')
  const failed = await build(false, 'Build finished with 3 errors')
  assert.equal(failed.ok, false)
  assert.equal(failed.needsUser, true)
  assert.equal(failed.sendBack, false)
  const stopped = (await readModule(world.moduleDir)).slices[0]
  // The failure and the void round are on the record - they are facts about the check. Only the dispatch is
  // not: it was neither counted nor handed to the Tasker.
  assert.equal(stopped.usage.S01.dispatches, 10)
  assert.equal(stopped.status, 'blocked')
  assert.equal(stopped.blockedReason.kind, 'budget')
  assert.equal(stopped.blockedReason.pendingDispatch, true)
  // Nothing was handed out, so no child may be waited for: the stop asks the user, it is not a dispatch.
  assert.equal(stopped.dispatchWatch, undefined)
  assert.equal(stopped.reviews[1].invalidated, true)
  assert.equal(stopped.issues.find((issue) => issue.round === 2).outcome, 'invalidated')
  assert.ok(failed.text.includes('没有派给 Tasker'), failed.text)

  // Adding one dispatch pays for exactly that send-back, once.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一次派发', addDispatches: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'fixing')
  const after = (await readModule(world.moduleDir)).slices[0]
  assert.equal(after.usage.S01.dispatches, 11)
  assert.equal(after.blockedReason, null)
  assert.ok(after.board.tasks.fix?.id, 'the fix slot the review render dropped is rebuilt')
  // The send-back this call paid for is a real dispatch, so the Tasker that has to answer it is watched.
  assert.deepEqual(after.dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01', round: null, at: '2026-02-03T04:05:06.000Z'
  })
})

test('a clue field the Reviewer wrote wrong is a hint, not a reason to refuse the round', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  // A number where the entrance belongs, and the reachability level with another capitalisation.
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩', entry: 1, reachability: 'Contrived' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  assert.ok(ingested.text.includes('线索字段'), ingested.text)
  const issue = (await readModule(world.moduleDir)).slices[0].issues[0]
  assert.equal(issue.entry, null)
  // The level the Reviewer meant is read, and the checklist shows it instead of calling it missing.
  assert.equal(issue.reachability, 'contrived')
  assert.ok(ingested.text.includes('可达性：contrived'), ingested.text)
})

test('a clue field that is missing or wrong only becomes a hint', () => {
  const review = reviewResult({
    findings: [
      blockerFinding({ issue: '读数为空时结算会崩', entry: 1, reachability: 'Contrived' }),
      blockerFinding({ issue: '取消后结算仍会崩', entry: 'no-such-entrance', reachability: 'sure-thing' })
    ]
  })
  // The two clues may arrive as a number or as a word outside the list: the round is still usable, and the
  // task book fields that decide a fix round are the only ones that can send it back.
  assert.deepEqual(validateReview(review), [])
  const notes = clueNotesOf(review)
  assert.equal(notes.length, 3, notes.join(' / '))
  assert.equal(notes.filter((note) => note.includes('entry')).length, 2, notes.join(' / '))
  assert.equal(notes.filter((note) => note.includes('reachability')).length, 1, notes.join(' / '))
  assert.ok(notes.every((note) => note.includes('不影响收件')), notes.join(' / '))
  const issues = classifyFindings(review.findings, { partId: 'S03', round: 1 })
  // A level written in another case is the level the Reviewer meant, never an invented one.
  assert.deepEqual(issues.map((issue) => issue.entry), [null, null])
  assert.deepEqual(issues.map((issue) => issue.reachability), ['contrived', null])
  assert.deepEqual(issues.map((issue) => issue.status), ['open', 'open'])
})

test('the checklist says why the earlier fix did not close the hole', () => {
  const repeated = classifyFindings([blockerFinding({
    continues: 'S03-R1-1', whyNotClosed: '上一轮只补了空数组分支', entry: 'user-input'
  })], { partId: 'S03', round: 2 })[0]
  const closed = { ...repeated, id: 'S03-R1-1', round: 1, status: 'closed', outcome: 'fixed' }
  const text = verifyChecklistOf({
    sliceId: 'S03', round: 2, issues: [repeated], allIssues: [closed, repeated]
  }).join('\n')
  assert.ok(text.includes('上次没堵住的原因：上一轮只补了空数组分支'), text)
  // The closing lines say what the action really does: every conclusion is needed, and any blocker that
  // still stands opens the fix round.
  assert.ok(text.includes('结论一条不少地交上来之后才处理'), text)
  assert.ok(!text.includes('全 confirmed 到齐才开修复轮'), text)
})

test('a verification refuses a work tree that moved after the check and leaves the way back', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')

  // The user edits a file of this part after the check, so the checklist no longer describes the tree.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 99\n')
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
    }, EXEC),
    /工作区又变了[\s\S]*作废[\s\S]*review-render/
  )
  // The whole round is void in one write: no verdict landed, the checklist is gone and the Slice is back
  // where it can be checked again.
  const refused = (await readModule(world.moduleDir)).slices[0]
  assert.equal(refused.status, 'implementing')
  assert.equal(refused.verify, undefined)
  assert.equal(refused.reviews[0].invalidated, true)
  assert.equal(refused.issues[0].status, 'closed')
  assert.equal(refused.issues[0].outcome, 'invalidated')
  assert.equal(refused.issues[0].verifyResult, undefined)

  // The path the message names really works: hand the work back in and check it again.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'checked')
})

test('conclusions that could not be dispatched are kept and resumed, and a settled item stays settled', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩' }),
    blockerFinding({ issue: '取消后结算仍会崩' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')

  // The dispatches of this part are used up, so the fix round cannot go out.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage.S01.dispatches = 10
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const stopped = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '跑 20 组带取消标记的输入都没崩' }
    ]
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  // Nothing about the verdicts is lost: they are on the issues and the checklist has nothing left to ask.
  const afterStop = (await readModule(world.moduleDir)).slices[0]
  assert.equal(afterStop.status, 'blocked')
  assert.deepEqual(afterStop.verify.issueIds, [])
  const confirmed = afterStop.issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(confirmed.verifyResult, 'confirmed')
  assert.equal(confirmed.verifyRound, 1)
  assert.match(confirmed.verifyEvidence, /TypeError/)
  assert.equal(afterStop.issues.find((issue) => issue.id === 'S01-R1-2').outcome, 'refuted-by-verify')

  // The user adds dispatches and settles the remaining problem into the backlog.
  const lifted = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这条先记到待办',
    addDispatches: 5,
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'backlog' }]
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'verifying')
  // A verdict may not overwrite the ending the user just gave that problem.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'refuted', evidence: '这条其实复现不了' }]
    }, EXEC),
    /不在这一轮的待核实清单里/
  )
  const backlogged = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(backlogged.outcome, 'backlog')
  // With every conclusion already on record the call goes on to the decision instead of asking again.
  const resumed = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(resumed.ok, true, resumed.text ?? resumed.reason)
  assert.equal(resumed.next, 'reviewed')
})

test('the report says in words why a problem was closed and what proved it', () => {
  const issues = [
    {
      id: 'S03-R1-1',
      severity: 'red',
      issue: '读数为空时结算会崩',
      status: 'closed',
      outcome: 'refuted-by-verify',
      verifyResult: 'refuted',
      verifyEvidence: '跑 20 组空读数都没崩，读 src/settle.js:12 先被短路了'
    },
    {
      id: 'S03-R1-2',
      severity: 'red',
      issue: '取消后结算仍会崩',
      status: 'closed',
      outcome: 'refute-accepted',
      verdicts: [{ round: 2, status: 'refute-accepted', evidence: '那不是缺陷，文档里允许这样用' }]
    },
    {
      id: 'S03-R1-3',
      severity: 'red',
      issue: '价格为空时结算会崩',
      status: 'closed',
      outcome: 'fixed',
      verifyResult: 'confirmed',
      // The run that reproduced the bug stays on the issue for good, and it says nothing about the fix.
      verifyEvidence: '输入 X 会崩',
      verdicts: [{ round: 2, status: 'resolved', evidence: '同一输入不再崩' }]
    }
  ]
  const text = renderReviewAppendix({ reviews: [], issues }).join('\n')
  // A closed outcome is printed in words a reader can use, and the evidence it was closed on is on the
  // same row: a bare `refuted-by-verify` told nobody why the problem went away.
  assert.ok(text.includes('实测驳回（复现不了）'), text)
  assert.ok(text.includes('实测证据：跑 20 组空读数都没崩'), text)
  assert.ok(text.includes('反驳成立'), text)
  assert.ok(text.includes('复审证据：那不是缺陷'), text)
  assert.ok(!text.includes('| refuted-by-verify |'), text)
  // The ending picks the evidence: a `fixed` problem is proved by the round that closed it, never by the
  // run that once reproduced it, or every fixed row would still read "it crashes".
  assert.ok(text.includes('复审证据：同一输入不再崩'), text)
  assert.equal(text.includes('输入 X 会崩'), false, text)

  // The review package keeps the same history, so it makes the same choice.
  const packageText = renderReviewPackage({
    slice: { id: 'S03', scope: [], title: '结算', delivers: '结算逻辑' },
    partId: 'S03',
    round: 3,
    closedIssues: issues
  }).text
  const history = packageText.slice(packageText.indexOf('已经关掉的问题'))
  assert.ok(history.includes('| 修了 | 同一输入不再崩 |'), history)
  assert.equal(history.includes('输入 X 会崩'), false, history)
})

test('the next review package carries the problems that are already closed', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  // One blocker is reproduced and one is refuted in the same round: only the reproduced one is fixed.
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩' }),
    blockerFinding({ issue: '取消后结算仍会崩' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '读 src/shared.js:12，取消标记先被短路了' }
    ]
  }, EXEC)
  assert.equal(verified.next, 'fix')
  assert.deepEqual(verified.fixListIds, ['S01-R1-1'])

  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  const next = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改完再跑同一组输入不再抛错' }],
    ingest: false
  })
  const packageText = await readFile(next.rendered.packagePath, 'utf8')
  // The closed problem is history, not a question: its number, its failure condition and the evidence of
  // the run that refuted it all travel with the material, so it is not reported as new.
  assert.ok(packageText.includes('已经关掉的问题'), packageText)
  const historyBlock = packageText.slice(packageText.indexOf('已经关掉的问题'))
  assert.ok(historyBlock.includes('S01-R1-2'), historyBlock)
  assert.ok(historyBlock.includes(`当${JUDGEABLE_CONDITION.when}时`), historyBlock)
  assert.ok(historyBlock.includes('驳回：Lead 实测复现不了'), historyBlock)
  assert.ok(historyBlock.includes('取消标记先被短路了'), historyBlock)
  // It is not part of the previous-round table, so the round is not asked to answer for it.
  const tableBlock = packageText.slice(
    packageText.indexOf('## 上一轮的问题和 Tasker 的答复'),
    packageText.indexOf('请对上面每一个编号给出')
  )
  assert.equal(tableBlock.includes('S01-R1-2'), false, tableBlock)
  await writeReview(next.rendered.resultPath, reviewResult({
    checklistSize: next.rendered.checklistSize,
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改完再跑同一组输入不再抛错' }]
  }))
  const round2 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: next.rendered.resultPath
  }, EXEC)
  // previous only has to cover the fix list of round 1, which never named the refuted problem.
  assert.equal(round2.ok, true, round2.text ?? round2.reason)
})

/**
 * The empty-snapshot gate and the shapes it has to let through.
 *
 * The reported failure was a Slice whose baseline and both check snapshots came out with zero entries
 * while the range named files that were really on disk, so every later diff compared two empty trees
 * and reported "nothing changed". The fix refuses exactly that shape - a named path that is an
 * ordinary file on disk while the tree is empty - and keeps every empty tree that is simply what the
 * range is: a deletion taking the last file away, folders made ahead of time, a parent that only holds
 * module directories, and files the ignore rules keep out on purpose.
 */

/** Fixture Slice id, read from the outline instead of being spelled out in the test. */
const FIXTURE_SLICE = outlineSlices()[0].id

/** Tree id git answers for an index without one entry: a snapshot that came out as this lost its range. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

test('a range that really is empty gives an empty snapshot instead of an error', async (t) => {
  const world = await setupWorld(t)
  const sliceId = FIXTURE_SLICE
  // Deleting the last file of a range is the case the old rule got wrong: the directory shell stays on
  // disk, the staging records the removal, `write-tree` answers with the empty tree - and the patch has
  // to describe that deletion instead of the whole check stopping.
  await writeFileIn(world.repo, 'gone/only.js', 'export const only = 1\n')
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, { scope: ['gone/'] })
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  await claimTask(world.teams, confirmed.implTaskId)
  await rm(join(world.repo, 'gone', 'only.js'))
  await writeDelivery(resultPathOf(world.moduleDir, sliceId), { filesTouched: ['gone/only.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, resultPath: resultPathOf(world.moduleDir, sliceId)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  const patch = await readFile(record.patchPath, 'latin1')
  assert.ok(patch.includes('deleted file mode 100644'), patch)
  assert.ok(patch.includes('-export const only = 1'), patch)
  // "This check found nothing changed" and "this snapshot has no entries" may not read the same: the
  // answer says which range produced the empty tree, because a silent empty answer is what made the
  // reported failure look like an untouched Slice.
  assert.ok(checked.text.includes('本次快照为空'), checked.text)

  // The same question one snapshot at a time, for the three further shapes whose tree is legitimately
  // empty. None of them may throw; each one comes back with the note instead.
  const gitDir = snapshotDir(world.moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const snapshotOf = (paths, options = {}) => snapshotCommit({
    gitDir, workTree: world.repo, sliceId, paths, message: '检查', vcs: 'git', ...options
  })
  // A range that names a file nobody has created yet: an ordinary green-field baseline.
  const absent = await snapshotOf(['src/green/new.js'])
  assert.equal(typeof absent.emptyNote, 'string', absent.tree)
  // Folders that were made ahead of time: git stores no directory of its own, so nothing can enter.
  await mkdir(join(world.repo, 'empty'), { recursive: true })
  const emptyFolder = await snapshotOf(['empty/'])
  assert.equal(typeof emptyFolder.emptyNote, 'string', emptyFolder.tree)
  // The parent of a module directory, holding nothing but that module: the module directory is covered
  // by `.git/info/exclude` the way `init` writes it, and the range states it as excluded as well.
  await writeFileIn(world.repo, 'AIOut/mod-x/module.json', '{}\n')
  await writeFileIn(world.repo, '.git/info/exclude', '/AIOut/mod-x/\n')
  const onlyModuleContent = await snapshotOf(['AIOut/'], { excludes: ['AIOut/mod-x'] })
  assert.equal(typeof onlyModuleContent.emptyNote, 'string', onlyModuleContent.tree)
  // A file the ignore rules keep out: the staging reports it as skipped, so nothing was lost even though
  // the name is an ordinary file and the tree stays empty.
  await writeFileIn(world.repo, '.gitignore', 'local/\n')
  await writeFileIn(world.repo, 'local/secret.txt', 'not product content\n')
  const ignoredFile = await snapshotOf(['local/secret.txt'])
  assert.equal(typeof ignoredFile.emptyNote, 'string', ignoredFile.tree)
  assert.deepEqual(ignoredFile.ignored, ['local/secret.txt'])
  assert.ok(absent.emptyNote.includes('本次快照为空'), absent.emptyNote)

  // And the confirmation of a green-field Slice passes that note on instead of leaving the Lead with a
  // baseline nobody can explain: a report that reads like an untouched Slice is what hid the failure.
  const greenRun = await startAndConfirm(await setupWorld(t), sliceId, { design: { scope: ['src/green/new.js'] } })
  assert.ok(greenRun.confirmed.text.includes('本次快照为空'), greenRun.confirmed.text)
})

test('a range without ignore rules keeps every file when module directories stay out', async (t) => {
  const sliceId = FIXTURE_SLICE
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  // The module directory sits inside the product work tree, and the product's own exclude file hides it
  // from git exactly the way `init` writes it. A snapshot that reads no ignore rules still may not lose
  // one named file to that rule, and it may not pull the module directory in either. `AIOut/other.txt` is
  // ignored by that same file although it is a product file that belongs in the snapshot: it is what tells
  // `applyIgnoreRules: false` apart from the default, because the module directory alone is already kept
  // out by the protected-directory check and would not notice the flag being wrong.
  await writeFileIn(repo, '.git/info/exclude', '/AIOut/Mod/\nAIOut/other.txt\n')
  await writeFileIn(repo, 'AIOut/Mod/notes.txt', 'module content\n')
  await writeFileIn(repo, 'AIOut/other.txt', 'product note\n')
  await writeFileIn(repo, 'AIOut/odd [1] note.txt', 'odd product name\n')
  // Two shapes the parent range below has to settle later: a product file that is gone by then, and a
  // product file whose place then holds a directory. A staging that only records the names it can still
  // see would leave both base entries in the tree and miss the new folder.
  await writeFileIn(repo, 'AIOut/gone-note.txt', 'gone product note\n')
  await writeFileIn(repo, 'AIOut/shape', 'one file for now\n')
  // A product folder that the bulk range below turns into a plain file. The baseline holds it, so this
  // index starts with an entry below that name, and the name is what a later staging batch must not still
  // carry once the file on it is added. It is spelled so that it sorts before the bulk names: the plain
  // file is written in the first batch, the entry it drops is only named at the very end.
  await writeFileIn(repo, 'AIOut/ab-flip/old.txt', 'a file in a folder for now\n')
  // A product file with a line ending the product repository converts on the way in: it is the same file
  // either way, and the two ways of writing a range have to store it as the same entry.
  await writeFileIn(repo, '.gitattributes', 'AIOut/crlf.txt text eol=crlf\n')
  await writeFileIn(repo, 'AIOut/crlf.txt', 'first line\r\nsecond line\r\n')
  await writeFileIn(repo, 'src/deep/keep.js', 'export const keep = 1\n')
  await writeFileIn(repo, 'src/deep/gone.js', 'export const gone = 1\n')
  await writeFileIn(repo, 'src/deep/odd [1] keep.js', 'export const odd = 1\n')
  const moduleDir = join(repo, 'AIOut/Mod')
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const excludes = ['AIOut/Mod']
  const snapshotOf = (options) => snapshotCommit({
    gitDir, workTree: repo, sliceId, ignoreRules: 'none', excludes, vcs: 'p4', ...options
  })

  // The baseline names a directory of product files and, next to it, the parent of the module
  // directory: the second one may only contribute the product files below it.
  const baseline = await snapshotOf({ paths: ['src/', 'AIOut/'], message: '基线' })
  const baselineFiles = await listTreeFiles(gitDir, baseline.commit)
  assert.ok(baselineFiles.includes('src/deep/keep.js'), baselineFiles.join(', '))
  assert.ok(baselineFiles.includes('src/deep/gone.js'), baselineFiles.join(', '))
  assert.ok(baselineFiles.includes('src/deep/odd [1] keep.js'), baselineFiles.join(', '))
  assert.ok(baselineFiles.includes('AIOut/other.txt'), baselineFiles.join(', '))
  assert.ok(baselineFiles.includes('AIOut/odd [1] note.txt'), baselineFiles.join(', '))
  assert.deepEqual(baselineFiles.filter((name) => name.startsWith('AIOut/Mod/')), [])
  assert.notEqual(baseline.tree, EMPTY_TREE, '基线快照不应该是空树')

  // The same file, written as one name of a normal range: this goes through `git add` instead of the exact
  // writes the parent directory above used. A snapshot may not depend on how its range was spelled down to
  // the blob and the mode, so the two trees have to hold the very same entry.
  const oneFile = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId,
    paths: ['AIOut/crlf.txt'],
    message: '基线',
    vcs: 'git',
    ignoreRules: 'git'
  })
  const fromParent = await treeEntryOf(gitDir, baseline.commit, 'AIOut/crlf.txt')
  const fromName = await treeEntryOf(gitDir, oneFile.commit, 'AIOut/crlf.txt')
  assert.equal(fromParent.mode, fromName.mode, `${fromParent.mode} / ${fromName.mode}`)
  assert.equal(fromParent.oid, fromName.oid, `${fromParent.oid} / ${fromName.oid}`)
  // The blob is the one `git add` stores, not the bytes of the disk: `.gitattributes` converts these line
  // endings on the way in, and a snapshot that skipped that would describe a state no commit has.
  assert.equal(await readSnapshotFile(gitDir, baseline.commit, 'AIOut/crlf.txt'), 'first line\nsecond line\n')

  // The check names the exact files that changed, with no directory next to them. That is the shape that
  // used to stage nothing at all: `git add -A -f` with those names plus one `:(exclude)` pathspec exited 0
  // and left the index as it was, so the modification, the deletion and the new file all read as
  // "nothing changed" - the empty diff of the reported failure.
  await writeFileIn(repo, 'src/deep/keep.js', 'export const keep = 2\n')
  await rm(join(repo, 'src/deep/gone.js'))
  await writeFileIn(repo, 'src/deep/new/late.js', 'export const late = 1\n')
  await writeFileIn(repo, 'src/deep/odd [1] keep.js', 'export const odd = 2\n')
  // A product file that sits next to the module directory answers the same question one level up: it is
  // not inside the protected directory, so it belongs in the tree.
  await writeFileIn(repo, 'AIOut/other.txt', 'checked product note\n')
  const check = await snapshotOf({
    parent: baseline.commit,
    base: baseline.commit,
    paths: [
      'src/deep/keep.js', 'src/deep/gone.js', 'src/deep/new/late.js', 'src/deep/odd [1] keep.js',
      'AIOut/other.txt'
    ],
    message: '检查'
  })
  const checkFiles = await listTreeFiles(gitDir, check.commit)
  assert.notEqual(check.tree, EMPTY_TREE, '检查快照不应该是空树')
  assert.ok(checkFiles.includes('src/deep/new/late.js'), checkFiles.join(', '))
  assert.ok(!checkFiles.includes('src/deep/gone.js'), checkFiles.join(', '))
  assert.ok(checkFiles.includes('AIOut/other.txt'), checkFiles.join(', '))
  assert.deepEqual(checkFiles.filter((name) => name.startsWith('AIOut/Mod/')), [])
  assert.deepEqual(check.ignored, [])
  assert.equal(await readSnapshotFile(gitDir, check.commit, 'src/deep/keep.js'), 'export const keep = 2\n')
  assert.equal(await readSnapshotFile(gitDir, check.commit, 'AIOut/other.txt'), 'checked product note\n')
  assert.equal(await readSnapshotFile(gitDir, check.commit, 'src/deep/odd [1] keep.js'), 'export const odd = 2\n')
  const patch = await diffCommits(gitDir, baseline.commit, check.commit)
  for (const expected of [
    'a/src/deep/keep.js', '+export const keep = 2',
    'a/src/deep/gone.js', '-export const gone = 1',
    'a/src/deep/new/late.js', '+export const late = 1',
    'a/src/deep/odd [1] keep.js', '+export const odd = 2',
    'a/AIOut/other.txt', '+checked product note'
  ]) {
    assert.ok(patch.includes(expected), expected + '\n' + patch)
  }
  assert.equal(patch.includes('AIOut/Mod'), false, patch)

  // The parent of the module directory keeps working when the base index already holds product files
  // below it, and a change inside the module directory is still left out of the snapshot. It also has to
  // record the removal of a product file and the file-to-directory change of another name: the range is
  // staged as ordinary paths, so both of those come from the enumeration the range is split into.
  await writeFileIn(repo, 'AIOut/other.txt', 'edited product note\n')
  await writeFileIn(repo, 'AIOut/Mod/notes.txt', 'edited module content\n')
  await rm(join(repo, 'AIOut/gone-note.txt'))
  await rm(join(repo, 'AIOut/shape'))
  await writeFileIn(repo, 'AIOut/shape/inner.txt', 'export const inner = 1\n')
  const parentScope = await snapshotOf({
    parent: check.commit,
    base: baseline.commit,
    paths: ['AIOut/'],
    message: '检查'
  })
  const parentFiles = await listTreeFiles(gitDir, parentScope.commit)
  assert.ok(parentFiles.includes('AIOut/other.txt'), parentFiles.join(', '))
  assert.ok(parentFiles.includes('AIOut/odd [1] note.txt'), parentFiles.join(', '))
  assert.deepEqual(parentFiles.filter((name) => name.startsWith('AIOut/Mod/')), [])
  assert.equal(parentFiles.includes('AIOut/gone-note.txt'), false, parentFiles.join(', '))
  assert.equal(parentFiles.includes('AIOut/shape'), false, parentFiles.join(', '))
  assert.ok(parentFiles.includes('AIOut/shape/inner.txt'), parentFiles.join(', '))
  assert.equal(await readSnapshotFile(gitDir, parentScope.commit, 'AIOut/other.txt'), 'edited product note\n')
  const parentPatch = await diffCommits(gitDir, baseline.commit, parentScope.commit)
  assert.ok(parentPatch.includes('+edited product note'), parentPatch)
  assert.ok(parentPatch.includes('-gone product note'), parentPatch)
  assert.ok(parentPatch.includes('+export const inner = 1'), parentPatch)
  assert.equal(parentPatch.includes('AIOut/Mod'), false, parentPatch)

  // `.` is the whole work tree and therefore the widest parent of the module directory there is: it may
  // not become one plain `git add -A -f .` either, which would force the module content in.
  const wholeTree = await snapshotOf({
    parent: parentScope.commit,
    base: baseline.commit,
    paths: ['.'],
    message: '检查'
  })
  const wholeFiles = await listTreeFiles(gitDir, wholeTree.commit)
  assert.ok(wholeFiles.includes('AIOut/other.txt'), wholeFiles.join(', '))
  assert.ok(wholeFiles.includes('src/deep/new/late.js'), wholeFiles.join(', '))
  assert.ok(wholeFiles.includes('AIOut/shape/inner.txt'), wholeFiles.join(', '))
  assert.equal(wholeFiles.includes('AIOut/gone-note.txt'), false, wholeFiles.join(', '))
  assert.deepEqual(wholeFiles.filter((name) => name.startsWith('AIOut/Mod/')), [])
  assert.deepEqual(wholeFiles.filter((name) => name.startsWith('.git/')), [])

  // The folder the baseline held becomes a plain file. One `git add` that adds `AIOut/ab-flip` takes the
  // index entry of `AIOut/ab-flip/old.txt` with it, so a later batch that still names that entry as a
  // positive pathspec is refused by git ("did not match any files") and the snapshot never gets its tree.
  // The bulk names below are what puts the file and the entry it dropped into different batches.
  await rm(join(repo, 'AIOut/ab-flip'), { recursive: true, force: true })
  await writeFileIn(repo, 'AIOut/ab-flip', 'one plain file now\n')

  // A parent range is enumerated file by file, and those names add up: a real `AIOut/` range measured 707
  // names and 33651 characters of paths, which is more than the 32767 characters a Windows command line can
  // carry, so asking git for the mode of `ls-files -s -- <every candidate>` failed with `ENAMETOOLONG`
  // before git ever started - the snapshot never got a tree, and `design-confirm` / `scope-add` / `check`
  // stopped on it. The count and the width below reproduce that length on this work tree: the names are
  // read out of the whole index in one call now, so how many of them there are cannot matter any more.
  const bulkDir = 'AIOut/bulk'
  // Every name ends up this wide, which puts every absolute path at 239 characters - inside the 260 the
  // file system gives us whatever the work tree root of the day is - and the count is what it takes to get
  // past the command-line cap with names of that width.
  const bulkWidth = Math.max(40, 238 - repo.length - bulkDir.length - 1)
  const bulkCount = Math.min(240, Math.ceil(33500 / (bulkDir.length + 1 + bulkWidth)))
  const bulkNames = []
  for (let index = 0; index < bulkCount; index += 1) {
    const name = `${bulkDir}/${String(index).padStart(3, '0')}-${'n'.repeat(bulkWidth - 8)}.txt`
    await writeFileIn(repo, name, `product file ${index}\n`)
    bulkNames.push(name)
  }
  const bulkChars = bulkNames.reduce((total, name) => total + name.length, 0)
  assert.ok(bulkChars > 32767, `这批路径合计 ${bulkChars} 字符，不足以复现命令行长度上限`)
  const bulk = await snapshotOf({
    parent: wholeTree.commit,
    base: baseline.commit,
    paths: ['AIOut/'],
    message: '检查'
  })
  const bulkFiles = await listTreeFiles(gitDir, bulk.commit)
  assert.deepEqual(bulkNames.filter((name) => !bulkFiles.includes(name)), [])
  assert.deepEqual(bulkFiles.filter((name) => name.startsWith('AIOut/Mod/')), [])
  // The name that turned from a folder into a file is in the tree as a file, the entry it dropped is gone,
  // and both of them were settled by different staging batches of this one snapshot.
  assert.ok(bulkFiles.includes('AIOut/ab-flip'), bulkFiles.join(', '))
  assert.equal(bulkFiles.includes('AIOut/ab-flip/old.txt'), false, bulkFiles.join(', '))
  assert.equal(await readSnapshotFile(gitDir, bulk.commit, 'AIOut/ab-flip'), 'one plain file now\n')
  assert.equal(await readSnapshotFile(gitDir, bulk.commit, bulkNames[0]), 'product file 0\n')
  assert.equal(
    await readSnapshotFile(gitDir, bulk.commit, bulkNames[bulkNames.length - 1]),
    `product file ${bulkCount - 1}\n`
  )
})

test('a named file that stayed out of the snapshot is refused before anything moves', async (t) => {
  const sliceId = FIXTURE_SLICE
  const world = await setupWorld(t)
  // The reported shape, at the moment it is still cheap to refuse: the range names a regular file that
  // is on disk, the staging drops that content without a word, and the tree comes out empty. Content
  // below a nested `.git` is dropped by `git add` exactly like that, in every workspace and without any
  // ignore rule, which is why it stands in for the failure that really happened in a P4 workspace.
  await writeFileIn(world.repo, 'nested/.git/inner.js', 'export const inner = 1\n')
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, { scope: ['nested/.git/inner.js'] })
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const before = await readModule(world.moduleDir)
  await assert.rejects(
    () => world.tool.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: '按设计做'
    }, EXEC),
    (error) => {
      // Everything a person needs to act on it without reading the code: the Slice, the workspace vcs,
      // the counts, the file that is on disk yet not in the tree, and what to check.
      assert.ok(error.message.includes(sliceId), error.message)
      assert.ok(error.message.includes('vcs：git'), error.message)
      assert.ok(error.message.includes('1 个路径'), error.message)
      assert.ok(error.message.includes('0 个条目'), error.message)
      assert.ok(error.message.includes('nested/.git/inner.js'), error.message)
      assert.ok(error.message.includes('重新取基线'), error.message)
      return true
    }
  )
  // A refused baseline moves nothing: no ref, no new revision, and the Slice still waits for the
  // implementation to start.
  const ref = await publishedRefCommit(snapshotDir(world.moduleDir, 'main'), `refs/slices/${sliceId}/base`)
  assert.equal(ref.ok, true, ref.reason ?? '')
  assert.equal(ref.commit, null)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.equal(after.slices[0].status, 'designed')

  // A name whose presence cannot be read at all is refused as well, and that question is only asked of
  // a name that would have to be a file: "nobody could read it" may never pass as "not created yet",
  // because the very same silence turns work that exists into "nothing changed".
  await assert.rejects(
    () => snapshotCommit({
      gitDir: snapshotDir(world.moduleDir, 'main'),
      workTree: world.repo,
      sliceId,
      paths: ['nested/.git/inner.js'],
      message: '检查',
      vcs: 'git',
      probeEntry: async () => {
        const error = new Error('EACCES: permission denied, lstat')
        error.code = 'EACCES'
        throw error
      }
    }),
    (error) => {
      assert.ok(error.message.includes('EACCES'), error.message)
      assert.ok(error.message.includes('nested/.git/inner.js'), error.message)
      return true
    }
  )

  // The other half of the same question, and the one that must **not** be refused: a name the product
  // repository's own ignore rules skip. `.git/info/exclude` is read by the product repository and by
  // nothing else, so the private store cannot tell such a name from one the staging lost - it has to be
  // told, or a range that is perfectly good is refused as missing its files. `src/legacy.js` is the other
  // side of it: the user's own index tracks that file, so no ignore rule may keep it out of the tree even
  // though this very file hides it as well.
  const guardedGitDir = snapshotDir(world.moduleDir, 'main')
  await writeFileIn(world.repo, '.git/info/exclude', 'local/\nsrc/legacy.js\n')
  await writeFileIn(world.repo, 'local/secret.txt', 'local setting\n')
  await writeFileIn(world.repo, 'src/fresh.txt', 'export const fresh = 1\n')
  const productIgnoredRun = await snapshotCommit({
    gitDir: guardedGitDir,
    workTree: world.repo,
    sliceId,
    paths: ['local/secret.txt', 'src/fresh.txt', 'src/legacy.js'],
    message: '检查',
    vcs: 'git',
    excludes: ['AIOut/Mod']
  })
  const productIgnoredFiles = await listTreeFiles(guardedGitDir, productIgnoredRun.commit)
  assert.equal(productIgnoredFiles.includes('local/secret.txt'), false, productIgnoredFiles.join(', '))
  assert.ok(productIgnoredFiles.includes('src/fresh.txt'), productIgnoredFiles.join(', '))
  assert.equal(
    await readSnapshotFile(guardedGitDir, productIgnoredRun.commit, 'src/legacy.js'),
    'export const legacy = 2\n'
  )

  // The same gate one stage later: the baseline of this range may be empty on purpose, but the check
  // that cannot hold a file which is on disk has to stop before that check gets a name, a ref or a
  // record - the reported failure had a baseline and both check snapshots come out empty.
  const later = await setupWorld(t)
  const laterRun = await startAndConfirm(later, sliceId, { design: { scope: ['nested/.git/inner.js'] } })
  await claimTask(later.teams, laterRun.confirmed.implTaskId)
  await writeFileIn(later.repo, 'nested/.git/inner.js', 'export const inner = 1\n')
  await writeDelivery(resultPathOf(later.moduleDir, sliceId), { filesTouched: ['nested/.git/inner.js'] })
  await assert.rejects(
    () => later.tool.execute({
      action: 'check', moduleDir: later.moduleDir, sliceId, resultPath: resultPathOf(later.moduleDir, sliceId)
    }, EXEC),
    (error) => {
      assert.ok(error.message.includes('0 个条目'), error.message)
      assert.ok(error.message.includes('nested/.git/inner.js'), error.message)
      return true
    }
  )
  const laterAfter = await readModule(later.moduleDir)
  assert.equal(laterAfter.slices[0].status, 'implementing')
  assert.deepEqual(laterAfter.slices[0].checks ?? [], [])
  assert.equal(laterAfter.slices[0].pendingCheck ?? null, null)

  // A P4 workspace, where the same refusal has to land before the changelist exists: a changelist left
  // on the server by a baseline that never happened cannot be retried away.
  const p4Root = join(world.root, 'p4ws')
  await writeFileIn(p4Root, 'nested/.git/inner.js', 'export const inner = 1\n')
  const p4 = await fakeP4State(world.root, {
    info: { clientName: 'test-client', clientRoot: p4Root, unicode: 'enabled', clientCase: '0' },
    opened: []
  })
  const p4Board = fakeAgentTeams()
  const p4Tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => CONFIG,
    getTeams: () => p4Board.teams,
    getTools: () => fakeTools(),
    p4: p4.override,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  const p4ModuleDir = join(world.root, 'p4-module')
  const p4Inited = await p4Tool.execute(initParams(p4ModuleDir, p4Root, {
    workspaces: [{ name: 'main', vcs: 'p4', root: p4Root, build: [], tests: [] }]
  }), EXEC)
  assert.equal(p4Inited.ok, true, p4Inited.text ?? p4Inited.reason)
  const outlinePath = join(p4ModuleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await p4Tool.execute({ action: 'outline-ingest', moduleDir: p4ModuleDir, outlinePath }, EXEC)
  await p4Tool.execute({ action: 'outline-approve', moduleDir: p4ModuleDir, userQuote: '大纲可以' }, EXEC)
  const p4Started = await p4Tool.execute({ action: 'slice-start', moduleDir: p4ModuleDir, sliceId }, EXEC)
  assert.equal(p4Started.ok, true, p4Started.text ?? p4Started.reason)
  await claimTask(p4Board.teams, p4Started.designTaskId)
  await writeDesign(p4ModuleDir, sliceId, { scope: ['nested/.git/inner.js'] })
  const p4Ingested = await p4Tool.execute({ action: 'design-ingest', moduleDir: p4ModuleDir, sliceId }, EXEC)
  assert.equal(p4Ingested.ok, true, p4Ingested.text ?? p4Ingested.reason)
  const p4Before = await readModule(p4ModuleDir)
  await assert.rejects(
    () => p4Tool.execute({
      action: 'design-confirm', moduleDir: p4ModuleDir, sliceId, userQuote: '按设计做'
    }, EXEC),
    (error) => {
      // The same failure spelled in P4 terms: "sync it / open it for edit" is what a P4 user can do.
      assert.ok(error.message.includes('vcs：p4'), error.message)
      assert.ok(error.message.includes('p4 edit'), error.message)
      return true
    }
  )
  // Nothing reached the server and nothing reached the module document: no changelist, no create
  // request, and neither a new revision nor a CL record.
  const p4State = await p4.read()
  assert.equal(p4State.changes ?? null, null)
  assert.equal(p4State.calls.some((call) => call.includes('-i')), false, JSON.stringify(p4State.calls))
  const p4After = await readModule(p4ModuleDir)
  assert.equal(p4After.revision, p4Before.revision)
  assert.equal(p4After.cls ?? null, null)
  // With the content that could not be snapshotted gone, the same confirmation goes through and creates
  // exactly one changelist - the pre-check above must not have spent that privilege.
  await rm(join(p4Root, 'nested'), { recursive: true, force: true })
  const p4Confirmed = await p4Tool.execute({
    action: 'design-confirm', moduleDir: p4ModuleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(p4Confirmed.ok, true, p4Confirmed.text ?? p4Confirmed.reason)
  const created = await p4.read()
  assert.deepEqual(Object.keys(created.changes ?? {}), ['100'])
  assert.equal((await readModule(p4ModuleDir)).cls.main.number, 100)
  // The create request does happen on the retry, which is what makes the "no create request above"
  // assertion mean something instead of holding for every call.
  assert.equal(created.calls.some((call) => call.includes('-i')), true, JSON.stringify(created.calls))
})

test('a snapshot takes the mode from the disk when core.filemode is on, and the restore tree keeps the base mode', async (t) => {
  const sliceId = FIXTURE_SLICE
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'tools/run.sh', 'echo second\n')
  await mkdir(join(repo, 'AIOut', 'mod'), { recursive: true })
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  // The store is asked to take the mode from the file system, the way a POSIX work tree behaves. The base
  // is built with plumbing because no work tree on this machine can hand an execute bit to git: it records
  // `tools/run.sh` as an executable entry.
  await runGit(['--git-dir=' + gitDir, 'config', 'core.filemode', 'true'])
  const blob = (await runGit(['--git-dir=' + gitDir, 'hash-object', '-w', '--', 'tools/run.sh'], { cwd: repo }))
    .stdout.trim()
  const seedEnv = { GIT_INDEX_FILE: join(gitDir, 'seed.index') }
  await runGit([
    '--git-dir=' + gitDir, 'update-index', '--add', '--cacheinfo', `100755,${blob},tools/run.sh`
  ], { env: seedEnv })
  const seedTree = (await runGit(['--git-dir=' + gitDir, 'write-tree'], { env: seedEnv })).stdout.trim()
  const base = (await runGit(['--git-dir=' + gitDir, 'commit-tree', seedTree, '-m', '基线'])).stdout.trim()
  await rm(join(gitDir, 'seed.index'), { force: true })
  assert.equal((await treeEntryOf(gitDir, base, 'tools/run.sh')).mode, '100755')

  // The work-tree file is not executable: with `core.filemode` on, `git add` would store it as a plain file,
  // so the snapshot has to say the same instead of repeating the mode the base happens to hold.
  const snapshot = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId,
    paths: ['tools/run.sh'],
    parent: base,
    base,
    message: '检查',
    vcs: 'git',
    excludes: ['AIOut/mod']
  })
  assert.equal((await treeEntryOf(gitDir, snapshot.commit, 'tools/run.sh')).mode, '100644')

  // The tree a failed revert is restored from is the exception: those very bytes are put back on disk, so
  // the mode stays the one the base recorded, which is also how the revert finds its blobs again.
  const restoreTree = await currentTree({
    gitDir, workTree: repo, sliceId, base, ...restoreSnapshotOptions({ vcs: 'git' }, ['tools/run.sh'])
  })
  assert.equal((await treeEntryOf(gitDir, restoreTree, 'tools/run.sh')).mode, '100755')
})
