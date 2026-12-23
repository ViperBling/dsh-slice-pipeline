/**
 * The Slice lifecycle up to the check: team mode, dispatch, the design answers, the outline to
 * acceptance flow, waivers, decision alignment, and the snapshots a check takes.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkDispatch } from '../lib/slice-module/dispatch-check.js'
import { readModule } from '../lib/slice-module/store.js'
import { decisionAlignmentOf, renderModuleDoc } from '../lib/slice-module/module-doc.js'
import { designTaskBookPathOf } from '../lib/slice-module/slice-actions.js'
import { confirmedDecisionLines, designerPrompt } from '../lib/slice-module/taskbook.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams, fakeP4State, fakeTools, gitOutput, initParams, initRepo, outlineSlices, tempDir, writeDelivery, writeFileIn
} from './helpers/slice-module.js'
import { runGit } from '../lib/slice-module/git.js'
import {
  currentTree, diffCheck, diffCommits, ensureSnapshotRepo, listTreeFiles, publishedRefCommit, readSnapshotFile, restoreSnapshotOptions, snapshotCommit, snapshotDir
} from '../lib/slice-module/snapshot-git.js'
import {
  CONFIG, EXEC, PLUGIN_ROOT, claimTask, completeTask, makeTool, resultPathOf, reviewRound, setupWorld, startAndConfirm, writeDesign
} from './helpers/flow-world.js'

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
  // A design that closed the numbered requirements adds no section and no delivery field.
  assert.ok(!taskerBook.includes('这次必须逐条举证的要求'))
  assert.ok(!taskerBook.includes('requirementEvidence'))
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
  // No numbered requirement was confirmed, so the report has no appendix for one either.
  assert.ok(!reportText.includes('按编号交的要求证据'))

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

/** The mode and blob id one snapshot tree holds for one path, as git wrote them. */
async function treeEntryOf(gitDir, commit, path) {
  const listed = await runGit(['--git-dir=' + gitDir, 'ls-tree', '-z', commit, '--', path], { encoding: 'utf8' })
  const record = String(listed.stdout).split('\0').find((item) => item !== '')
  assert.ok(record !== undefined, `快照树里没有 ${path}`)
  const [meta, name] = record.split('\t')
  const [mode, , oid] = meta.split(' ')
  return { mode, oid, name }
}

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
  // With the content that could not be snapshotted gone, the same confirmation goes through and succeeds.
  // The ordinary native P4 path no longer creates or records a module changelist: neither the failed
  // pre-check nor the successful retry sends `change -i`, writes `changes`, or records `cls`.
  await rm(join(p4Root, 'nested'), { recursive: true, force: true })
  const p4Confirmed = await p4Tool.execute({
    action: 'design-confirm', moduleDir: p4ModuleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(p4Confirmed.ok, true, p4Confirmed.text ?? p4Confirmed.reason)
  const afterConfirm = await p4.read()
  assert.equal(afterConfirm.changes ?? null, null)
  assert.equal(afterConfirm.calls.some((call) => call.includes('-i')), false, JSON.stringify(afterConfirm.calls))
  const p4ConfirmedModule = await readModule(p4ModuleDir)
  assert.equal(p4ConfirmedModule.cls ?? null, null)
  assert.equal(p4ConfirmedModule.slices[0].status, 'implementing')
  assert.ok(p4Confirmed.text.includes(
    'P4：不要求固定 CL；Tasker 只需把改动文件 check out 到 P4（已在旧 CL 的直接改，不迁移；新文件加入同一旧 CL 或 default）。'
  ), p4Confirmed.text)
  assert.equal(p4Confirmed.text.includes('模块 CL'), false, p4Confirmed.text)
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

test('a numbered requirement needs its own evidence and never leaks the Tasker private example', async (t) => {
  const world = await setupWorld(t)
  const { tool, moduleDir, repo, teams } = world
  const sliceId = FIXTURE_SLICE
  // Two markers keep the one-way flow checkable: the example may only reach the Tasker book, and the
  // verification text may only reach the delivery and the report.
  const exampleMark = '范例标记-甲-只在任务书'
  const evidenceMark = '证据标记-乙-只在交付与报告'
  const requirement = {
    id: 'REQ-1',
    when: '把开关写进状态再读一次',
    expected: '读到的是这次写进去的值',
    never: '读到上一次留下的旧值',
    landing: { entry: { path: 'src/shared.js', symbol: 'value' } },
    frozen: [{ path: 'src/legacy.js' }, { boundary: '导出的 value 名字不能改' }],
    examples: [{ path: 'src/legacy.js', note: exampleMark, startLine: 1, endLine: 1 }]
  }

  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(teams, started.designTaskId)
  await writeDesign(moduleDir, sliceId, { requirements: [requirement] })
  const ingested = await tool.execute({ action: 'design-ingest', moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  // The Lead confirms the numbered list one by one, so the summary names the hard part of each one.
  assert.ok(ingested.text.includes('REQ-1'), ingested.text)
  assert.ok(ingested.text.includes('读到上一次留下的旧值'), ingested.text)
  assert.ok(ingested.text.includes('src/legacy.js'), ingested.text)

  const confirmed = await tool.execute({ action: 'design-confirm', moduleDir, sliceId, userQuote: '按设计做' }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  const taskerBook = await readFile(confirmed.taskBookPath, 'utf8')
  for (const expected of ['REQ-1', '读到上一次留下的旧值', '导出的 value 名字不能改', exampleMark]) {
    assert.ok(taskerBook.includes(expected), `the Tasker book must show ${expected}`)
  }

  await claimTask(teams, confirmed.implTaskId)
  await writeFileIn(repo, 'src/shared.js', 'export const value = 2\n')
  const deliveryPath = resultPathOf(moduleDir, sliceId)
  // A delivery of a Slice with numbered requirements has to prove each due requirement.
  await writeDelivery(deliveryPath, { filesTouched: ['src/shared.js'] })
  const missing = await tool.execute({ action: 'check', moduleDir, sliceId, resultPath: deliveryPath }, EXEC)
  assert.equal(missing.ok, false)
  assert.ok(missing.text.includes('REQ-1'), missing.text)
  assert.ok(missing.text.includes('requirementEvidence'), missing.text)

  // A place that claims a change has to be a change of this check, not a file the Tasker made up.
  await writeDelivery(deliveryPath, {
    filesTouched: ['src/shared.js'],
    requirementEvidence: [{
      id: 'REQ-1', locations: [{ path: 'src/invented.js', kind: 'changed' }], verification: '没有跑'
    }]
  })
  const wrongPlace = await tool.execute({ action: 'check', moduleDir, sliceId, resultPath: deliveryPath }, EXEC)
  assert.equal(wrongPlace.ok, false)
  assert.ok(wrongPlace.text.includes('不在这个 Slice 的实际改动里'), wrongPlace.text)

  await writeDelivery(deliveryPath, {
    filesTouched: ['src/shared.js'],
    requirementEvidence: [{
      id: 'REQ-1',
      locations: [{ path: 'src/shared.js', kind: 'changed', line: 1 }],
      verification: `${evidenceMark}：node -e "console.log(2)" 打印出 2`
    }]
  })
  const checked = await tool.execute({ action: 'check', moduleDir, sliceId, resultPath: deliveryPath }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  // The review package shows the same numbers and hard constraints as a criterion, and neither the
  // Tasker's example nor the Tasker's own verification text.
  const { rendered, ingested: reviewed } = await reviewRound(world, sliceId)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  const packageText = await readFile(rendered.packagePath, 'utf8')
  assert.ok(packageText.includes('REQ-1'), packageText)
  assert.ok(packageText.includes('读到上一次留下的旧值'), packageText)
  assert.ok(packageText.includes('导出的 value 名字不能改'), packageText)
  assert.ok(!packageText.includes(exampleMark))
  assert.ok(!packageText.includes(evidenceMark))

  const reported = await tool.execute({ action: 'report', moduleDir, sliceId }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const reportText = await readFile(join(moduleDir, sliceId, 'report.md'), 'utf8')
  assert.ok(reportText.includes('REQ-1'), reportText)
  assert.ok(reportText.includes(evidenceMark), reportText)
  assert.ok(!reportText.includes(exampleMark))

  // The check that judged the requirements names the design JSON it judged, so a later report can tell
  // whether the evidence and the rules still belong together.
  const stored = await readModule(moduleDir)
  const slice = stored.slices.find((item) => item.id === sliceId)
  const lastCheck = slice.checks[slice.checks.length - 1]
  assert.equal(lastCheck.passed, true)
  assert.equal(lastCheck.designJsonSha256, slice.design.jsonSha256)
})

test('a trailing space in a Unity `.meta` passes the whitespace check while the same fault in a source file still fails it', async (t) => {
  const sliceId = FIXTURE_SLICE
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  // Unity 2019 writes `userData: `, `assetBundleName: ` and `assetBundleVariant: ` with a trailing space, and
  // a P4 workspace hands the `.meta` companion of every new file to the snapshot as well. Without the
  // attribute on the private store every Slice that adds a script or an asset stops at this check.
  await writeFileIn(repo, 'Assets/keep.unity', 'kept\n')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const baseline = await snapshotCommit({
    gitDir, workTree: repo, sliceId, paths: ['Assets/keep.unity'], message: '基线', vcs: 'git'
  })
  const metaText = 'fileFormatVersion: 2\nuserData: \nassetBundleName: \nassetBundleVariant: \n'
  await writeFileIn(repo, 'Assets/Foo.cs.meta', metaText)
  await writeFileIn(repo, 'Assets/Foo.cs', 'public class Foo\n{\n  int value;   \n}\n')
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId,
    paths: ['Assets/Foo.cs', 'Assets/Foo.cs.meta'],
    parent: baseline.commit,
    base: baseline.commit,
    message: '检查',
    vcs: 'git'
  })
  // Both blanks really are in the snapshot: the store keeps the bytes the work tree holds.
  assert.equal(await readSnapshotFile(gitDir, check.commit, 'Assets/Foo.cs.meta'), metaText)
  assert.ok((await readSnapshotFile(gitDir, check.commit, 'Assets/Foo.cs')).includes('  int value;   \n'))

  // One diff, one verdict: the `.meta` blank is not a whitespace error any more, the `.cs` blank still is,
  // so this says the attribute is in place without saying the check was switched off.
  const whitespace = await diffCheck(gitDir, baseline.commit, check.commit)
  assert.equal(whitespace.ok, false, whitespace.output)
  assert.ok(whitespace.output.includes('Foo.cs:'), whitespace.output)
  assert.ok(whitespace.output.includes('trailing whitespace'), whitespace.output)
  assert.ok(!whitespace.output.includes('Foo.cs.meta'), whitespace.output)
})
