import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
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
