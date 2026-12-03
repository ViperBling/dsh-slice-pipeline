import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { runGit } from '../lib/slice-module/git.js'
import { snapshotDir } from '../lib/slice-module/snapshot-git.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, gitOutput, initParams, initRepo, outlineSlices, reviewFinding,
  reviewResult, tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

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

/** Complete a task the way the child agent does. */
async function completeTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'complete' })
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

test('team mode switches on by itself and the slice-start continues', async (t) => {
  const world = await setupWorld(t)
  world.board.setEnabled(false)

  const result = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(result.ok, true, result.text ?? result.reason)
  assert.ok(result.text.includes('已为本会话打开团队模式'))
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

test('a missing subagent tool or hidden model parameters stop the dispatch', async (t) => {
  const world = await setupWorld(t)
  const withoutSubagent = makeTool({ teams: world.teams, tools: fakeTools({ subagent: false }) })
  const missing = await withoutSubagent.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /缺少工具 subagent/)

  const hidden = makeTool({ teams: world.teams, tools: fakeTools({ exposed: false }) })
  const modelHidden = await hidden.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(modelHidden.ok, false)
  assert.match(modelHidden.reason, /没有开放 provider \/ model \/ reasoning_effort/)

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

test('a slice number in the patch sends the work back and reopens the task', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })
  await completeTask(world.teams, confirmed.implTaskId)

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.equal(checked.sendBack, true)
  assert.match(checked.text, /不该出现的编号/)
  // The task was completed, so it was reopened and the Tasker is asked to claim it again.
  assert.ok(checked.text.includes('重新认领'))
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.ok(record.leaks.length > 0)
  // The machine checks failed, so no build or test evidence was collected for this check.
  assert.deepEqual(record.verifications, [])
  assert.equal(world.teams.getTask(EXEC.agent, confirmed.implTaskId).status, 'pending')

  // The Tasker fixes the patch but never claims the task again; the plugin claims it on a pass.
  await writeFileIn(world.repo, 'src/leak.js', 'export const label = 1\n')
  const fixed = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(fixed.ok, true, fixed.text ?? fixed.reason)
  assert.equal(world.teams.getTask(EXEC.agent, confirmed.implTaskId).status, 'completed')
})

test('a change outside the scope fails the check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'other/outside.txt', 'changed outside the scope\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.match(checked.text, /范围外/)
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.deepEqual(record.outsideScope, ['other/outside.txt'])
})

test('a report refuses to run after the work tree changed again', async (t) => {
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
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /检查之后工作区又变了/
  )
})

test('a scope request blocks the slice until scope-add extends the baseline', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'other/legacy.txt', 'legacy content\n')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/legacy.txt'], reason: '需要参考这个文件' }]
  })

  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  assert.match(blocked.reason, /范围外/)
  let module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'blocked')
  assert.equal(module.slices[0].blockedReason.kind, 'scope')

  const added = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['other/legacy.txt'], reason: '需要参考这个文件'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'implementing')
  assert.equal(module.slices[0].blockedReason, null)
  assert.deepEqual(module.slices[0].scope, ['src/', 'test/', 'other/legacy.txt'])
  // The baseline recorded in module.json is the new commit; check and report read it from there.
  assert.equal(module.slices[0].snapshots.base, added.base)

  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  const patch = await readFile(record.patchPath, 'latin1')
  assert.ok(!patch.includes('legacy.txt'))
  assert.ok(patch.includes('+export const value = 2'))
})

test('jargon in the tasker report comes back as a warning', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    report: { done: '把共享值改好并落盘了', issues: '没有', next: '没有特别要注意的' }
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  await passReview(world, 'S01')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.ok(reported.warnings.length > 0)
  assert.equal(reported.warnings[0].word, '落盘')
  assert.match(reported.text, /用词不够日常/)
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

test('scope-add rejects overlap with the existing scope in either direction', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01', { design: { scope: ['src/a.js'] } })

  await assert.rejects(
    () => world.tool.execute({
      action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/'], reason: '需要同目录'
    }, EXEC),
    /slice_module：补范围失败：src\/ 会包住已经在范围里的 src\/a\.js/
  )
  await assert.rejects(
    () => world.tool.execute({
      action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/a.js'], reason: '重复'
    }, EXEC),
    (error) => String(error.message).includes('已经在 S01 的范围里')
  )
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'implementing')
  assert.deepEqual(module.slices[0].scope, ['src/a.js'])
})

test('a file that was already dirty outside the scope and changed again fails the check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // This file was already dirty and outside the scope when the baseline was taken, so a path
  // comparison alone cannot notice the edit; its content fingerprint has to.
  await writeFileIn(world.repo, 'other/new.txt', 'changed after the baseline\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.match(checked.text, /范围外有改动/)
  assert.ok(checked.text.includes('userOwned'))
  assert.ok(checked.text.includes('是 Tasker 改的'))
  assert.ok(!checked.text.includes('你自己'))
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.ok(record.outsideScope.includes('other/new.txt'))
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

test('a slice blocked by a scope request can come back with a clean delivery', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/wanted.txt'], reason: '想改这个文件' }]
  })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)

  // The Tasker takes another route: only in-scope files, nothing outside the scope.
  await writeFileIn(world.repo, 'src/other.js', 'export const other = 1\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js', 'src/other.js']
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'checked')
  assert.equal(module.slices[0].blockedReason, null)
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

test('a check is discarded when the slice changed while the commands ran', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const moduleJsonPath = join(world.moduleDir, 'module.json')
  const scriptPath = join(world.root, 'bump-checks.mjs')
  await writeFile(scriptPath, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    `const file = ${JSON.stringify(moduleJsonPath)}`,
    "const value = JSON.parse(readFileSync(file, 'utf8'))",
    "value.slices[0].checks.push({ n: 99, passed: true })",
    "writeFileSync(file, JSON.stringify(value, null, 2) + '\\n')"
  ].join('\n'), 'utf8')
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests[0].command = `node ${scriptPath}`
  await writeFile(moduleJsonPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  await assert.rejects(
    () => world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
    }, EXEC),
    /这次检查结果已作废，请重新 check/
  )
})

test('a delivered slice with a started downstream slice cannot be checked again', async (t) => {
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

  // The second slice depends on the first one and takes its baseline from the work tree.
  const startedSecond = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S02' }, EXEC)
  assert.equal(startedSecond.ok, true, startedSecond.text ?? startedSecond.reason)
  await writeDesign(world.moduleDir, 'S02', { scope: ['src/'] })
  const ingestedSecond = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S02' }, EXEC)
  assert.equal(ingestedSecond.ok, true, ingestedSecond.text ?? ingestedSecond.reason)
  const confirmedSecond = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S02', userQuote: '下游开工'
  }, EXEC)
  assert.equal(confirmedSecond.ok, true, confirmedSecond.text ?? confirmedSecond.reason)

  const before = await readModule(world.moduleDir)
  const rejected = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.needsUser, true)
  assert.ok(rejected.reason.includes('S02 已经开工'))
  assert.ok(rejected.reason.includes('混进它们的 patch'))
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.equal(after.slices[0].status, 'delivered')
})

test('the report does not invite a revision when a downstream slice already started', async (t) => {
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
  // Simulate a downstream slice that already started from this one.
  const stored = await readModule(world.moduleDir)
  stored.slices[1].status = 'implementing'
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.ok(reported.text.includes('S02 已经开工'))
  assert.ok(!reported.text.includes('要改的话'))
})

test('user-owned out-of-scope changes can be confirmed on a re-check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // The user keeps editing a file that was already dirty outside the scope, and adds a new one.
  await writeFileIn(world.repo, 'other/new.txt', 'the user keeps editing\n')
  await writeFileIn(world.repo, 'other/user-new.txt', 'a new user file\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(first.ok, false)
  assert.ok(first.text.includes('userOwned'))
  assert.ok(first.text.includes('other/new.txt'))

  // The paths are only accepted together with the user's quote.
  await assert.rejects(
    () => world.tool.execute({
      action: 'check',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      resultPath: resultPathOf(world.moduleDir, 'S01'),
      userOwned: ['other/new.txt']
    }, EXEC),
    /userQuote/
  )

  const second = await world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01'),
    userOwned: ['other/new.txt', 'other/user-new.txt'],
    userQuote: '这两个文件是我自己在改'
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  const module = await readModule(world.moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.userOwnedChanges.length, 1)
  assert.deepEqual(slice.userOwnedChanges[0].paths, ['other/new.txt', 'other/user-new.txt'])
  assert.equal(slice.userOwnedChanges[0].quote, '这两个文件是我自己在改')
  assert.ok(typeof slice.snapshots.baseFingerprints['other/new.txt'] === 'string')
  assert.ok(typeof slice.snapshots.baseFingerprints['other/user-new.txt'] === 'string')
  assert.ok(slice.snapshots.baseStatus.includes('other/user-new.txt'))
})

test('switching sessions creates only the missing implementation task', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const before = world.teams.listTasks().map((task) => task.id)
  const otherLead = { agent: { id: 'lead-2' } }
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, otherLead)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  const after = world.teams.listTasks()
  assert.equal(after.length, before.length + 1)
  const created = after.filter((task) => !before.includes(task.id))
  assert.equal(created.length, 1)
  assert.deepEqual(created[0].blockedBy, [])
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].board.callerId, 'lead-2')
  assert.ok(module.slices[0].board.tasks.impl)
  assert.equal(module.slices[0].board.tasks.design, undefined)
})

test('the send-back text only asks for a new claim when the task was reopened', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })

  // The task is still in progress, so there is nothing to reopen and no new claim is needed.
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.ok(!checked.text.includes('重新认领'))
  assert.equal(world.teams.getTask(EXEC.agent, confirmed.implTaskId).status, 'in_progress')
})

test('a failed task-book write leaves the module state untouched', async (t) => {
  const world = await setupWorld(t)
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeDesign(world.moduleDir, 'S01')
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const before = await readModule(world.moduleDir)

  // Replacing the tasks directory with a file makes writing the Tasker task book fail.
  const tasksPath = join(world.moduleDir, 'S01', 'tasks')
  await rm(tasksPath, { recursive: true, force: true })
  await writeFile(tasksPath, 'blocked', 'utf8')
  await assert.rejects(
    () => world.tool.execute({
      action: 'design-confirm',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      userQuote: '可以',
      decisions: [{ text: '新决定', reason: '因为要这样' }]
    }, EXEC),
    /任务书/
  )
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.contract.decisions, before.contract.decisions)
  assert.equal(after.slices[0].status, 'designed')
})

test('a check still records its result when another slice writes the module meanwhile', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const moduleJsonPath = join(world.moduleDir, 'module.json')
  const scriptPath = join(world.root, 'other-slice-decide.mjs')
  await writeFile(scriptPath, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    `const file = ${JSON.stringify(moduleJsonPath)}`,
    "const value = JSON.parse(readFileSync(file, 'utf8'))",
    "value.contract.decisions.push({ id: 'D01', text: '别的 Slice 的决定', reason: '演示', userQuote: '好', at: '2026-02-03T04:05:06.000Z', affects: ['S02'], replaces: null })",
    "value.contract.asOf = 'D01'",
    "value.revision = (value.revision ?? 0) + 1",
    "value.updatedAt = '2026-02-03T04:05:06.000Z'",
    "writeFileSync(file, JSON.stringify(value, null, 2) + '\\n')"
  ].join('\n'), 'utf8')
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests[0].command = `node ${scriptPath}`
  await writeFile(moduleJsonPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const module = await readModule(world.moduleDir)
  assert.equal(module.contract.decisions.length, 1)
  assert.equal(module.contract.decisions[0].text, '别的 Slice 的决定')
  assert.equal(module.slices[0].checks.length, 1)
  assert.equal(module.slices[0].status, 'checked')
})
test('the report refuses to run before a review round passed', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /写报告只用于这一轮审查通过的 Slice/
  )
})

test('a user-owned path that the tasker also delivered is rejected', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js', 'other/new.txt']
  })

  await assert.rejects(
    () => world.tool.execute({
      action: 'check',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      resultPath: resultPathOf(world.moduleDir, 'S01'),
      userOwned: ['other/new.txt'],
      userQuote: '这个文件是我在改'
    }, EXEC),
    /other\/new\.txt 是 Tasker 自己改的/
  )
})

test('a scope request notes that userOwned was not handled this time', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/wanted.txt'], reason: '想改这个文件' }]
  })

  const blocked = await world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01'),
    userOwned: ['other/new.txt'],
    userQuote: '这个文件是我在改'
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  assert.ok(blocked.reason.includes('这次没有处理 userOwned'))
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


test('a task whose status cannot be read is not reopened and says so', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  // A board view without a status field makes the reopen path unable to tell anything.
  const blind = { ...world.teams, getTask() { return { revision: 5 } } }
  const tool = makeTool({ teams: blind, tools: world.tools })
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })
  const checked = await tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.ok(checked.text.includes('状态读不出来'))
  assert.ok(!checked.text.includes('重新认领'))
})

test('consecutive scope stops keep the first status, and lifting goes back to implementing', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // Two scope requests in a row: the second stop must keep the status of the first one.
  for (const suffix of ['一次', '两次']) {
    await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
      filesTouched: ['src/shared.js'],
      scopeRequests: [{ paths: [`other/wanted-${suffix}.txt`], reason: '想改这个文件' }]
    })
    const blocked = await world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
    }, EXEC)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.needsUser, true)
  }
  let module = await readModule(world.moduleDir)
  assert.equal(module.stops.length, 2)
  assert.deepEqual(module.stops.map((stop) => stop.fromStatus), ['implementing', 'implementing'])
  assert.equal(module.slices[0].blockedReason.fromStatus, 'implementing')

  const extended = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01',
    paths: ['other/wanted-一次.txt', 'other/wanted-两次.txt'], reason: '用户同意补范围'
  }, EXEC)
  assert.equal(extended.ok, true, extended.text ?? extended.reason)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'implementing')
  assert.equal(module.stops[1].resolvedAt !== null && module.stops[1].resolvedAt !== undefined, true)
  // Both stops are closed: none is left behind as unresolved.
  assert.deepEqual(module.stops.filter((stop) => stop.resolvedAt == null), [])
  assert.ok(module.stops[0].resolution.includes('被新的停下取代'))
})

test('a scope stop cannot be lifted with resolve', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/wanted.txt'], reason: '想改这个文件' }]
  })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  await assert.rejects(
    () => world.tool.execute({
      action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '放行'
    }, EXEC),
    /scope-add/
  )
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'blocked')
})

test('a scope stop during a fix round goes back to fixing', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const { ingested } = await reviewRound(world, 'S01', {
    findings: [reviewFinding({ severity: 'red', issue: '空值会崩', triggerPath: '传 null 就崩' })]
  })
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  await claimTask(world.teams, ingested.fixTaskId)

  // The fix needs a file outside the scope: the Slice stops, and the stop remembers `fixing`.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/fix-needed.txt'], reason: '修这里' }]
  })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  let module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].blockedReason.fromStatus, 'fixing')

  await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01',
    paths: ['other/fix-needed.txt'], reason: '用户同意'
  }, EXEC)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'fixing')
})
test('a check that runs into a locked file after a scope stop can still go on', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // The Tasker asks for a path outside the range, so the Slice stops with that reason.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/note.txt'], reason: '这份说明也要改' }]
  })
  const stopped = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'blocked')
  assert.equal(stored.slices[0].blockedReason.kind, 'scope')

  // The Tasker takes the request back; the next check runs into an editor holding the build output.
  const moduleJsonPath = join(world.moduleDir, 'module.json')
  stored.workspaces.main.build = [{
    name: '编译',
    command: 'node -e "console.error(\'LNK1104: cannot open file Game.exe\'); process.exit(1)"',
    timeoutMinutes: 30
  }]
  await writeFile(moduleJsonPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const locked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(locked.ok, false)
  assert.equal(locked.needsUser, true)
  assert.ok(String(locked.text).includes('文件被占用'), String(locked.text))
  stored = await readModule(world.moduleDir)
  // The Slice is not left blocked without a reason: it goes back to the status it was stopped from.
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].blockedReason, null)
  assert.equal(stored.slices[0].checks[0].fromStatus, 'implementing')

  // Every action that could continue a stop refuses one without a reason, so the Slice must not be
  // in that state: the next check runs normally once the build passes again.
  stored.workspaces.main.build = [{ name: '编译', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  await writeFile(moduleJsonPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const again = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(again.ok, true, again.text ?? again.reason)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
})
