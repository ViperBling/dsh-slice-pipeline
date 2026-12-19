/**
 * Wiring of the plugin settings into the actions: the module may be named instead of addressed, and
 * every setting is read from the config at call time, with the shipped default when it is missing.
 * The assertions are made on the answers a Lead reads, not on the library function that computed them.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import { deriveHumanReviewPatch } from '../lib/review-package.js'
import { readModule } from '../lib/slice-module/store.js'
import { findPlainWordHits } from '../lib/slice-module/report.js'
import {
  prepareHumanReviewPatch, renderIncrementPackage, writeHumanReviewPatch
} from '../lib/slice-module/review-pack.js'
import { DEFAULT_FOCUS_RULES as FOCUS_RULES, focusForPath, parseFocusRule } from '../lib/slice-module/focus.js'
import { classifyFile, codeExtensionsOf, deriveP4HumanReviewPatch } from '../lib/slice-module/p4-rules.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeSchedule, fakeTools, gitOutput, initParams, initRepo,
  makeLegacySlice, outlineSlices, reviewResult, tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** A config with every setting the actions read, so one field can be replaced per test. */
const FULL_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: 'low' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  aiOutRoot: '',
  budget: { ...DEFAULT_BUDGET },
  reviewTiers: { ...DEFAULT_REVIEW_TIERS },
  snapshotWarnMB: DEFAULT_SNAPSHOT_WARN_MB,
  convergenceReminderMinutes: 40,
  focusDir: '',
  focusRules: [...DEFAULT_FOCUS_RULES],
  p4CodeExtensions: [...DEFAULT_P4_CODE_EXTENSIONS],
  plainWords: [...DEFAULT_PLAIN_WORDS]
}

function makeTool({
  teams, tools, config = FULL_CONFIG, clock = null, schedule = undefined, deliveryPilot = false,
  submissionIdentity = undefined
} = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    // A host without a scheduler is the shipped default of these tests; the reminder tests hand one in.
    getSchedule: () => schedule,
    // The clock a test can move: every watch and every reminder reads this one value.
    now: typeof clock === 'function' ? clock : () => '2026-02-03T04:05:06.000Z',
    deliveryPilot,
    ...(deliveryPilot ? { deliveryGuidance: deliveryGuidanceFixture() } : {}),
    submissionIdentity
  }).definition)
}

/** A host tool table that also knows `external_agent_run`, so an external role can really be dispatched. */
function toolsWithExternal(options) {
  const table = fakeTools(options)
  return {
    get(name, agent) {
      if (name === 'external_agent_run') return { parameters: { type: 'object', properties: {} } }
      return table.get(name, agent)
    }
  }
}

function slash(value) {
  return String(value).replaceAll('\\', '/')
}

/** Whether a path exists at all. */
async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

function resultPathOf(moduleDir) {
  return join(moduleDir, 'S01', 'results', 'S01-impl.json')
}

/** The bare JSON answer a child hands back for one artifact file: the receipt the Lead forwards. */
async function receiptOf(artifactPath, { role = 'reviewer', summary = '这一步做完了' } = {}) {
  const bytes = await readFile(artifactPath)
  return {
    status: 'ok',
    role,
    artifactPath,
    artifactSha12: createHash('sha256').update(bytes).digest('hex').slice(0, 12),
    summary
  }
}

/** The reminder id the module document keeps for its first Slice, or undefined when it has none. */
async function watchScheduleIdOf(world) {
  const module = await readModule(world.moduleDir)
  return module.slices[0]?.dispatchWatch?.scheduleId
}

/** Every delete the fake host scheduler was asked for, as the request objects it received. */
function reminderDeletesOf(fake) {
  return fake.failEditCalls().map((call) => call.request)
}

/** A patch whose file headers name the given paths. */
function patchText(files) {
  return files.map((file) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    '-old line',
    '+new line'
  ].join('\n')).join('\n') + '\n'
}

/** One added-file section with real old and new labels. */
function addedPatch(file, lines = ['new line']) {
  return [
    `diff --git a/${file} b/${file}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`)
  ].join('\n') + '\n'
}

/** One deleted-file section with real old and new labels. */
function deletedPatch(file, lines = ['old line']) {
  return [
    `diff --git a/${file} b/${file}`,
    'deleted file mode 100644',
    `--- a/${file}`,
    '+++ /dev/null',
    `@@ -1,${lines.length} +0,0 @@`,
    ...lines.map((line) => `-${line}`)
  ].join('\n') + '\n'
}

/** One pure rename, including paths whose unquoted diff header would be ambiguous. */
function renamedPatch(from, to) {
  return [
    `diff --git a/${from} b/${to}`,
    'similarity index 100%',
    `rename from ${from}`,
    `rename to ${to}`,
    ''
  ].join('\n')
}

/**
 * A neighbouring module in the same work tree, with one live Slice whose published check points at
 * a patch changing the given files.
 */
async function writeNeighbourModule(dir, { workspaceRoot, sliceId = 'S03', status = 'delivered', files = [] }) {
  const at = '2026-01-01T00:00:00.000Z'
  const runId = 'neighbour'
  const live = [...files]
  const patchBody = patchText(live)
  await mkdir(join(dir, sliceId), { recursive: true })
  const patchPath = join(dir, sliceId, `patch-1.${runId}.patch`)
  await writeFile(patchPath, patchBody, 'utf8')
  const patchSha256 = createHash('sha256').update(Buffer.from(patchBody, 'utf8')).digest('hex')
  const commit = 'd'.repeat(40)
  const checkFile = join(dir, sliceId, `check-1.${runId}.json`)
  await writeFile(checkFile, JSON.stringify({
    n: 1, runId, at, snapshot: commit, patchPath, patchSha256, passed: true
  }), 'utf8')
  const doc = {
    schemaVersion: 1,
    module: 'alpha',
    title: '甲模块',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    contract: { goal: '跑通', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root: workspaceRoot, build: [], tests: [] } },
    outline: { status: 'approved', approvedAt: at, approvalQuote: '可以' },
    slices: [{
      id: sliceId,
      title: '甲的功能',
      delivers: '把甲做出来',
      status,
      dependsOn: [],
      scope: ['src/'],
      checks: [{ n: 1, runId, at, commit, filesTouched: live, passed: true, patchSha256, checkFile }]
    }],
    backlog: []
  }
  await writeFile(join(dir, 'module.json'), JSON.stringify(doc), 'utf8')
}

/** A repository with one source file, plus an initialised module and an approved two-slice outline. */
async function setupModule(t, {
  config = FULL_CONFIG, teams = null, tools = null, neighbour = null, clock = null, schedule = undefined,
  workflow = null, deliveryPilot = false, commands = [], submissionIdentity = undefined
} = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  // A neighbouring module only makes sense below one module root, so the setting names that root.
  const effective = neighbour === null ? config : { ...config, aiOutRoot: join(root, 'modules') }
  if (neighbour !== null) {
    await writeNeighbourModule(join(root, 'modules', 'alpha'), { workspaceRoot: repo, ...neighbour })
  }
  const tool = makeTool({
    teams: teams === null ? board.teams : teams,
    tools: tools === null ? fakeTools() : tools,
    config: effective,
    clock,
    schedule,
    deliveryPilot,
    submissionIdentity
  })
  await tool.execute(initParams(moduleDir, repo, {
    ...(workflow === null ? {} : { workflow }),
    ...(workflow === 'A1' ? { acceptance: ['实现结果能通过检查并从基线核出真实改动'] } : {}),
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build: [], tests: commands }]
  }), EXEC)
  // A direct mode builds its own approved outline and its one Slice; every other mode needs the outline.
  if (workflow !== 'A1') {
    const outlinePath = join(moduleDir, 'outline.json')
    await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
    await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
    await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  }
  return { root, repo, moduleDir, tool, board, config: effective, schedule }
}

/** Claim the newest task of the board whose subject contains the given word. */
async function claimNewest(board, word) {
  const taskId = board.teams.listTasks().filter((task) => task.subject.includes(word)).pop().id
  const task = board.teams.getTask(EXEC.agent, taskId)
  if (task.status === 'pending') {
    await board.teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
  }
  return taskId
}

/** Write the two design files the built-in Designer delivers. */
async function writeDesignFiles(world, { design = {}, designMd = '# 设计稿\n' } = {}) {
  await writeFileIn(world.moduleDir, 'S01/design.md', designMd)
  await writeFile(join(world.moduleDir, 'S01', 'design.json'), `${JSON.stringify({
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
}

/** Take the Slice to `implementing` with a changed file and a delivered result file. */
async function designAndImplement(world, { design = {}, delivery = {}, designMd = '# 设计稿\n' } = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimNewest(world.board, '设计')
  await writeDesignFiles(world, { design, designMd })
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  await claimNewest(world.board, '实现')
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'], ...delivery })
  return { started, ingested, confirmed }
}

test('a module name reaches the same directory an explicit moduleDir does', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const modulesRoot = join(root, 'modules')
  const moduleDir = join(modulesRoot, 'demo')
  const config = { ...FULL_CONFIG, aiOutRoot: modulesRoot }
  const tool = makeTool({ config })

  await tool.execute(initParams(moduleDir, repo), EXEC)
  const byDir = await tool.execute({ action: 'status', moduleDir }, EXEC)
  const byName = await tool.execute({ action: 'status', module: 'demo' }, EXEC)
  assert.equal(byName.ok, true, byName.text ?? byName.reason)
  assert.equal(byName.revision, byDir.revision)
  assert.equal(byName.text, byDir.text)

  // Both given, but they do not name the same module.
  await assert.rejects(
    () => tool.execute({ action: 'status', moduleDir, module: 'other' }, EXEC),
    /moduleDir 和 module 指的不是同一个模块/
  )
  // Neither given: the answer says which parameter is missing instead of guessing a directory.
  await assert.rejects(() => tool.execute({ action: 'status' }, EXEC), /需要 module（模块名）或 moduleDir/)
})

test('an old module outside its project still works by name through the fallback root', async (t) => {
  // The shape before project-local modules: the module lives in a folder of its own and the setting
  // names the root it lives in. Nothing of this may change.
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const modulesRoot = join(root, 'modules')
  const moduleDir = join(modulesRoot, 'demo')
  const board = fakeAgentTeams()
  const tool = makeTool({
    teams: board.teams, tools: fakeTools(), config: { ...FULL_CONFIG, aiOutRoot: modulesRoot }
  })
  const created = await tool.execute(initParams(moduleDir, repo), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  // A module outside the repository needs no rule in the repository and gets no such answer.
  assert.equal(created.exclude, null, JSON.stringify(created.exclude))
  assert.equal(await exists(join(repo, 'AIOut')), false, '仓库外的模块不该在仓库里建出 AIOut 目录')

  // The whole flow keeps working when only the name is given: the setting still reaches the module.
  const world = { root, repo, moduleDir, tool, board }
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  await designAndImplement(world)
  const checked = await tool.execute({
    action: 'check', module: 'demo', sliceId: 'S01', resultPath: resultPathOf(moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.passed, true, JSON.stringify(checked.failures ?? checked.text))
  // The user's repository only holds the product change of the Slice: no ignore rule, no AIOut folder.
  assert.equal((await gitOutput(repo, ['status', '--porcelain'])).trim(), 'M src/logic.cpp')
  assert.equal((await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8')).includes('/AIOut/'), false)
})

test('an old module with no fallback root keeps working by its explicit directory', async (t) => {
  // The shipped setting has no fallback root, so an old module is addressed by its directory and must
  // behave exactly as before: same state, same status, same check.
  const world = await setupModule(t, { config: { ...FULL_CONFIG, aiOutRoot: '' } })
  assert.equal(slash(world.moduleDir).startsWith(`${slash(world.repo)}/`), false, '这个模块应当在仓库外面')
  const stored = await readModule(world.moduleDir)
  assert.deepEqual(stored.workspaces.main, {
    name: 'main', vcs: 'git', root: slash(world.repo), build: [], tests: []
  })
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.equal(status.revision, stored.revision)

  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.passed, true, JSON.stringify(checked.failures ?? checked.text))
  // Nothing of the repository was rearranged for a module that does not live in it.
  assert.equal(await exists(join(world.repo, 'AIOut')), false)
  assert.equal((await readFile(join(world.repo, '.git', 'info', 'exclude'), 'utf8')).includes('/AIOut/'), false)
  assert.equal((await gitOutput(world.repo, ['status', '--porcelain'])).trim(), 'M src/logic.cpp')
})

test('the budget of the settings shows up in the slice status line', async (t) => {
  const budget = { fixRounds: 1, dispatches: 3 }
  const world = await setupModule(t, { config: { ...FULL_CONFIG, budget } })
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.ok(status.text.includes('已派发 1/3 次、已修 0/1 轮'), status.text)

  // Without the setting the shipped budget is shown, not a number invented by the action.
  const plain = await setupModule(t, { config: { ...FULL_CONFIG, budget: undefined } })
  await plain.tool.execute({ action: 'slice-start', moduleDir: plain.moduleDir, sliceId: 'S01' }, EXEC)
  const plainStatus = await plain.tool.execute({ action: 'status', moduleDir: plain.moduleDir }, EXEC)
  assert.ok(plainStatus.text.includes(`已派发 1/${DEFAULT_BUDGET.dispatches} 次、已修 0/${DEFAULT_BUDGET.fixRounds} 轮`), plainStatus.text)
})

test('the snapshot size warning follows the setting and is off at zero', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, snapshotWarnMB: 1 } })
  // A snapshot store bigger than the threshold; the content does not matter, only the size.
  await mkdir(join(world.moduleDir, '.snapshots', 'main'), { recursive: true })
  await writeFile(join(world.moduleDir, '.snapshots', 'main', 'blob'), Buffer.alloc(1024 * 1024 + 512))

  const warned = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.match(warned.text, /快照目录已经有 .* MB，超过提醒值 1 MB/)

  const off = await setupModule(t, { config: { ...FULL_CONFIG, snapshotWarnMB: 0 } })
  await mkdir(join(off.moduleDir, '.snapshots', 'main'), { recursive: true })
  await writeFile(join(off.moduleDir, '.snapshots', 'main', 'blob'), Buffer.alloc(1024 * 1024 + 512))
  const silent = await off.tool.execute({ action: 'status', moduleDir: off.moduleDir }, EXEC)
  assert.equal(/快照目录已经有/.test(silent.text), false, silent.text)
})

test('the convergence reminder is part of the dispatch answer', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, convergenceReminderMinutes: 40 } })
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.convergenceReminderMinutes, 40)
  assert.match(started.text, /派出后 40 分钟还没交回，就用 send_message 问一下进展/)

  // Zero is a real setting that turns the reminder off; it must not fall back to the default.
  const off = await setupModule(t, { config: { ...FULL_CONFIG, convergenceReminderMinutes: 0 } })
  const quiet = await off.tool.execute({ action: 'slice-start', moduleDir: off.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(quiet.convergenceReminderMinutes, 0)
  assert.equal(/还没交回/.test(quiet.text), false, quiet.text)
})

test('every dispatch is watched until its receipt comes back, and a silent child is reported on every later answer', async (t) => {
  // The reminder sentence is only a mechanism if the dispatch is remembered: the clock below is moved by
  // the test, so "2 minutes passed" is a fact of the module document instead of a promise in a sentence.
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 1 }, clock: () => clock.at
  })

  // A task book that could not be written hands the Lead no dispatch parameters at all, so nothing may be
  // left waiting for a Designer that was never sent anywhere: the watch is written only after the book is.
  await mkdir(join(world.moduleDir, 'S01'), { recursive: true })
  await writeFile(join(world.moduleDir, 'S01', 'tasks'), 'not a folder\n', 'utf8')
  await assert.rejects(
    () => world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /任务书 .* 写不进去/
  )
  // A watch that was not really handed out would turn every later answer into a false alarm, so the same
  // question is asked with the clock already past the reminder setting.
  clock.at = '2026-02-03T04:07:06.000Z'
  const nobody = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)
  assert.match(nobody.text, /在途派发：没有/)
  assert.equal(nobody.overdue, undefined)
  assert.equal(/已超时/.test(nobody.text), false, nobody.text)
  await rm(join(world.moduleDir, 'S01', 'tasks'), { force: true })

  // The dispatch answer is never its own alarm: the watch only starts counting from the dispatch.
  clock.at = '2026-02-03T04:30:00.000Z'
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(started.overdue, undefined)
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'designer', name: 'designer-s01', part: null, round: null, at: '2026-02-03T04:30:00.000Z'
  })

  // Still inside the setting: status names what is out and for how long, and no answer carries a banner.
  clock.at = '2026-02-03T04:30:36.000Z'
  const waiting = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(waiting.overdue, undefined)
  assert.match(waiting.text, /在途派发：Subagent `designer-s01` 已经派出 0 分钟，设定 1 分钟，还没超时/)

  // Past the setting: the banner is the first thing in the text and the facts come back as a field.
  clock.at = '2026-02-03T04:32:00.000Z'
  const late = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.match(late.text, /^⏰ 已超时：Subagent `designer-s01` 自 2026-02-03T04:30:00\.000Z 派出后已 2 分钟没有交回（设定 1 分钟）。/u)
  assert.match(late.text, /先用 `send_message` 问一下进展/)
  assert.deepEqual(late.overdue, { role: 'designer', name: 'designer-s01', minutes: 2, part: null, round: null })

  // The delivery clears the watch, and the answer that took it back is not also an alarm about it.
  await claimNewest(world.board, '设计')
  // A Slice in two parts: the passing review below is what hands the next part to the same Tasker.
  await writeDesignFiles(world, { design: { split: { needed: false, parts: ['先做状态', '再做动作'] } } })
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.overdue, undefined)
  assert.equal(/已超时/.test(ingested.text), false, ingested.text)
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)
  const settled = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(settled.overdue, undefined)
  assert.match(settled.text, /在途派发：没有/)

  // Every other dispatch is watched the same way, in the very write that counts it, and every receipt
  // drops only its own watch: the Tasker of design-confirm, then the Reviewer of round 1 of this part.
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01-a', round: null, at: '2026-02-03T04:32:00.000Z'
  })
  await claimNewest(world.board, '实现')
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)

  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'reviewer', name: 'reviewer-s01-a-r1', part: 'S01-a', round: 1, at: '2026-02-03T04:32:00.000Z'
  })
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingestedReview = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingestedReview.ok, true, ingestedReview.text ?? ingestedReview.reason)
  assert.equal(ingestedReview.partId, 'S01-b')
  // The next part goes out with the same Tasker in that very write, so it is watched from here on.
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01-b', round: null, at: '2026-02-03T04:32:00.000Z'
  })

  // Zero switches the whole mechanism off, as it always switched the sentence off.
  const offClock = { at: '2026-02-03T04:05:06.000Z' }
  const off = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 0 }, clock: () => offClock.at
  })
  await off.tool.execute({ action: 'slice-start', moduleDir: off.moduleDir, sliceId: 'S01' }, EXEC)
  offClock.at = '2026-02-04T04:05:06.000Z'
  const quiet = await off.tool.execute({ action: 'status', moduleDir: off.moduleDir }, EXEC)
  assert.equal(quiet.overdue, undefined)
  assert.equal(/已超时/.test(quiet.text), false, quiet.text)
  assert.match(quiet.text, /超时提醒已关闭/)
})

test('the watch follows the part that is really out, and an earlier delivery cannot settle it', async (t) => {
  // No fix round is left, so the reproduced blocker below stops the round and the user decides what
  // happens to it; that is the shortest way to the write that hands the next part to the Tasker.
  const world = await setupModule(t, { config: { ...FULL_CONFIG, budget: { fixRounds: 0, dispatches: 10 } } })
  // A Slice in two parts: every part is dispatched, checked and reviewed on its own.
  const { confirmed } = await designAndImplement(world, {
    design: { split: { needed: false, parts: ['先做状态', '再做动作'] } }
  })
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  const runCheck = () => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  const first = await runCheck()
  assert.equal(first.ok, true, first.text ?? first.reason)
  // The check settles the watch of the part the delivery answers and keeps that part on the record.
  const afterFirst = (await readModule(world.moduleDir)).slices[0]
  assert.equal(afterFirst.dispatchWatch, undefined)
  assert.equal(afterFirst.checks.at(-1).part, 'S01-a')
  // The round below states its own verdict and expects the action to settle the round on it, so the
  // Slice has to carry the stored shape of a Slice that started before the review-convergence protocol.
  await makeLegacySlice(world, 'S01')

  // The Reviewer of this part and round is watched exactly, and its receipt drops exactly that one watch.
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'reviewer', name: 'reviewer-s01-a-r1', part: 'S01-a', round: 1, at: '2026-02-03T04:05:06.000Z'
  })
  await writeReview(rendered.resultPath, reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [{
      severity: 'red',
      category: 'bug',
      file: 'src/logic.cpp',
      line: 1,
      issue: '读数为空时结算会崩',
      impact: '结算直接失败',
      fix: '补上空读数',
      evidence: 'int Compute(int value)',
      triggerPath: '读数为空时调用结算',
      checkItem: null,
      continues: null,
      failureCondition: { when: '读数为空且带取消标记时调用结算', actual: '抛出 TypeError', expected: '返回 0' }
    }]
  }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)

  // The one blocker reproduced and there is no fix round left: the user decides what happens to it.
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-a-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.ok, false)
  assert.equal(verified.kind, 'fix-limit')

  // The user says this one will not be fixed: the part passes and the next part goes out with the same
  // Tasker, in the very write that counts that dispatch, so it is watched too.
  const lifted = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这条不改了，先往下走',
    issueOutcomes: [{ id: 'S01-a-R1-1', outcome: 'user-rejected' }]
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.partId, 'S01-b')
  const nextPart = (await readModule(world.moduleDir)).slices[0]
  assert.equal(nextPart.currentPart, 1)
  assert.deepEqual(nextPart.dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01-b', round: null, at: '2026-02-03T04:05:06.000Z'
  })

  // The Lead passes the delivery file of the part that is already finished. Those very bytes were checked
  // for the first part, so this check is not the answer to the dispatch that is open now: the Tasker of
  // the running part keeps being reported as in flight instead of going silent for good.
  const replay = await runCheck()
  assert.equal(replay.ok, true, replay.text ?? replay.reason)
  const afterReplay = (await readModule(world.moduleDir)).slices[0]
  assert.deepEqual(afterReplay.dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01-b', round: null, at: '2026-02-03T04:05:06.000Z'
  })
  assert.equal(afterReplay.checks.at(-1).part, 'S01-a')
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.match(status.text, /在途派发：Subagent `tasker-s01` 已经派出 \d+ 分钟/)

  // A new line naming another Slice's number is a leak: the check refuses it and sends the work back, and
  // a send-back is one more dispatch of this part, so it is watched like the first one.
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; } // S02\n')
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/logic.cpp'], report: { done: '改好了', issues: '没有', next: '没有' }
  })
  const beforeSendBack = (await readModule(world.moduleDir)).slices[0].usage['S01-b'].dispatches
  const failed = await runCheck()
  assert.equal(failed.ok, false, failed.text ?? String(failed.reason))
  assert.match(String(failed.text), /不该出现的编号/)
  const sentBack = (await readModule(world.moduleDir)).slices[0]
  assert.equal(sentBack.status, 'implementing')
  assert.deepEqual(sentBack.dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01-b', round: null, at: '2026-02-03T04:05:06.000Z'
  })
  assert.equal(sentBack.usage['S01-b'].dispatches, beforeSendBack + 1)

  // The Tasker fixes it and hands in a new delivery, so this check is the answer to the dispatch that is
  // open now: that watch is settled again.
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 3; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/logic.cpp'], report: { done: '改好了', issues: '没有', next: '接着做下一段' }
  })
  const passed = await runCheck()
  assert.equal(passed.ok, true, passed.text ?? passed.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)

  // A failed external build is the other way a check turns into a send-back, and that one is a dispatch too.
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const built = await world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed: false,
    output: 'Build finished with 3 errors'
  }, EXEC)
  assert.equal(built.ok, false, built.text ?? String(built.reason))
  const afterEvidence = (await readModule(world.moduleDir)).slices[0]
  assert.equal(afterEvidence.status, 'implementing')
  assert.deepEqual(afterEvidence.dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01-b', round: null, at: '2026-02-03T04:05:06.000Z'
  })
})

test('the review tier decides the route and the reasoning effort of the reviewer', async (t) => {
  const reviewTiers = {
    ...DEFAULT_REVIEW_TIERS,
    high: { route: 'custom/tier-model', effort: 'xhigh' }
  }
  const world = await setupModule(t, { config: { ...FULL_CONFIG, reviewTiers } })
  await designAndImplement(world, { design: { reviewTier: 'high' } })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.tier, 'high')
  assert.equal(rendered.dispatchHint.provider, 'custom')
  assert.equal(rendered.dispatchHint.model, 'tier-model')
  assert.equal(rendered.dispatchHint.reasoningEffort, 'xhigh')
})

test('the jargon list of the settings is the one the report is scanned with', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, plainWords: ['样板'] } })
  await designAndImplement(world, { delivery: { report: { done: '样板流程跑通了，门禁也没问题', issues: '没有', next: '没有' } } })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  // The configured word is reported; a word only the shipped list knows is not, so the list really
  // came from the setting instead of being merged with the default.
  assert.deepEqual([...new Set(reported.warnings.map((hit) => hit.word))], ['样板'])
  assert.match(reported.text, /用词不够日常/)
})

test('a configured path rule decides the focus of a file', () => {
  const configured = ['src/** => shader', ...DEFAULT_FOCUS_RULES]
  const rules = configured.map(parseFocusRule).filter((rule) => rule !== null)
  assert.equal(focusForPath('src/logic.cpp', rules, 'plugin-dev'), 'shader')
  // The shipped list alone sends the same file to the fallback, so the rule really came from config.
  assert.equal(focusForPath('src/logic.cpp', FOCUS_RULES.map(parseFocusRule), 'plugin-dev'), 'plugin-dev')
})

test('the configured code extensions decide which P4 files may change', async () => {
  const configured = codeExtensionsOf({ p4CodeExtensions: ['.CPP'] })
  assert.deepEqual(configured, ['.cpp'])
  assert.equal(await classifyFile('src/Logic.CPP', { codeExtensions: configured }), 'code')
  assert.equal(await classifyFile('src/Logic.CPP', { codeExtensions: codeExtensionsOf({}) }), 'other')
  assert.deepEqual(codeExtensionsOf({}), DEFAULT_P4_CODE_EXTENSIONS)
})

test('the P4 human view omits only confirmed automatic companions and keeps rename evidence safe', async (t) => {
  const root = await tempDir(t)
  await writeFileIn(root, 'Assets/Foo.cs', 'public class Foo {}\n')
  await writeFileIn(root, 'Assets/Foo.cs.meta', 'guid: foo\n')
  await writeFileIn(root, 'Assets/Folder/Bar.cs', 'public class Bar {}\n')
  await writeFileIn(root, 'Assets/Folder.meta', 'guid: folder\n')
  const ordinary = patchText([
    'Assets/Foo.cs',
    'Assets/Foo.cs.meta',
    'Assets/Folder/Bar.cs',
    'Assets/Folder.meta',
    'Assets/Manual.cs.meta',
    'Assets/Requirement.cs.meta',
    'Assets/Unknown.meta',
    'Assets/Note.txt.meta'
  ])
  const deletedDirectory = deletedPatch('Assets/OldFolder.meta')
  const isolated = addedPatch('Assets/OrphanAdd.cs.meta') + deletedPatch('Assets/OrphanDelete.cs.meta')
  const deletedCompanion = deletedPatch('Assets/Deleted.cs') + deletedPatch('Assets/Deleted.cs.meta')
  const unsupportedRename = renamedPatch('Assets/Old.cs.meta', 'Assets/New.cs.meta')
  const supportedRename = deletedPatch('Assets/RealOld.cs') + addedPatch('Assets/RealNew.cs')
    + renamedPatch('Assets/RealOld.cs.meta', 'Assets/RealNew.cs.meta')
  const specialTarget = 'Assets/prefix.cs.meta b/Assets/Foo.cs.meta'
  const specialRename = deletedPatch('Assets/Manual.cs') + addedPatch(`${specialTarget.slice(0, -5)}`)
    + renamedPatch('Assets/Manual.cs.meta', specialTarget)
  const mixedRename = renamedPatch('Assets/Keep.cs.meta', 'Assets/Keep.txt.meta')
  const machine = ordinary + deletedDirectory + isolated + deletedCompanion + unsupportedRename + supportedRename + specialRename + mixedRename
  const human = await deriveP4HumanReviewPatch(machine, {
    root,
    scope: ['Assets/', 'Assets/Manual.cs.meta'],
    changes: [{ status: 'D', path: 'Assets/OldFolder/Old.cs' }],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS,
    preservedPaths: ['Assets/Requirement.cs.meta']
  })

  assert.deepEqual(human.omittedFiles, [
    'Assets/Foo.cs.meta',
    'Assets/Folder.meta',
    'Assets/OldFolder.meta',
    'Assets/Deleted.cs.meta',
    'Assets/RealNew.cs.meta'
  ])
  assert.deepEqual(human.patchStats.files.map((file) => file.path), [
    'Assets/Foo.cs',
    'Assets/Folder/Bar.cs',
    'Assets/Manual.cs.meta',
    'Assets/Requirement.cs.meta',
    'Assets/Unknown.meta',
    'Assets/Note.txt.meta',
    'Assets/OrphanAdd.cs.meta',
    'Assets/OrphanDelete.cs.meta',
    'Assets/Deleted.cs',
    'Assets/New.cs.meta',
    'Assets/RealOld.cs',
    'Assets/RealNew.cs',
    'Assets/Manual.cs',
    'Assets/prefix.cs.meta b/Assets/Foo.cs',
    specialTarget,
    'Assets/Keep.txt.meta'
  ])
  assert.ok(human.text.includes(`rename to ${specialTarget}`))
  assert.ok(human.text.includes('rename from Assets/Keep.cs.meta'))
  assert.ok(human.text.includes('rename to Assets/Keep.txt.meta'))
  assert.equal(human.sha256, createHash('sha256').update(human.bytes).digest('hex'))
  assert.equal(machine, ordinary + deletedDirectory + isolated + deletedCompanion + unsupportedRename + supportedRename + specialRename + mixedRename)

  const unchangedCompanion = await deriveP4HumanReviewPatch(patchText(['Assets/Foo.cs.meta']), {
    root,
    scope: ['Assets/'],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(unchangedCompanion.omittedFiles, ['Assets/Foo.cs.meta'])

  const aliased = await deriveP4HumanReviewPatch(patchText(['Assets/Foo.cs', 'Assets/Foo.cs.meta']), {
    root,
    scope: ['Assets/', 'Assets\\FOO.cs.meta'],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(aliased.omittedFiles, process.platform === 'win32' ? [] : ['Assets/Foo.cs.meta'])

  const git = await prepareHumanReviewPatch({
    patchText: machine,
    patchPath: '/tmp/git-human.patch',
    sourcePath: '/tmp/git-machine.patch',
    workspace: { vcs: 'git' }
  })
  assert.equal(git.text, machine)
  assert.deepEqual(git.omittedFiles, [])
  assert.equal(git.sha256, createHash('sha256').update(Buffer.from(machine, 'utf8')).digest('hex'))
})

test('directory renames need independent evidence on both sides', async (t) => {
  const root = await tempDir(t)
  const options = { root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS }
  const both = deletedPatch('Assets/OldFolder/Old.cs') + addedPatch('Assets/NewFolder/Other.cs')
    + renamedPatch('Assets/OldFolder.meta', 'Assets/NewFolder.meta')
  const bothHuman = await deriveP4HumanReviewPatch(both, options)
  assert.deepEqual(bothHuman.omittedFiles, ['Assets/NewFolder.meta'])

  const oldOnly = deletedPatch('Assets/OldOnly/Old.cs') + deletedPatch('Assets/NewOnly/Other.cs')
    + renamedPatch('Assets/OldOnly.meta', 'Assets/NewOnly.meta')
  const oldOnlyHuman = await deriveP4HumanReviewPatch(oldOnly, options)
  assert.deepEqual(oldOnlyHuman.omittedFiles, [])
  assert.ok(oldOnlyHuman.text.includes('rename to Assets/NewOnly.meta'))

  const newOnly = addedPatch('Assets/NewSide/Other.cs')
    + renamedPatch('Assets/MissingSide.meta', 'Assets/NewSide.meta')
  const newOnlyHuman = await deriveP4HumanReviewPatch(newOnly, options)
  assert.deepEqual(newOnlyHuman.omittedFiles, [])

  await writeFileIn(root, 'Assets/CurrentOld/Child.cs', 'public class Child {}\n')
  const currentOld = addedPatch('Assets/CurrentOld/Child.cs') + addedPatch('Assets/CurrentNew/Other.cs')
    + renamedPatch('Assets/CurrentOld.meta', 'Assets/CurrentNew.meta')
  const currentOldHuman = await deriveP4HumanReviewPatch(currentOld, options)
  assert.deepEqual(currentOldHuman.omittedFiles, [])

  await mkdir(join(root, 'Assets/EmptyOld'), { recursive: true })
  await writeFileIn(root, 'Assets/NewStable/Stable.cs', 'public class Stable {}\n')
  const emptyOld = addedPatch('Assets/NewStable/Stable.cs')
    + renamedPatch('Assets/EmptyOld.meta', 'Assets/NewStable.meta')
  const emptyOldHuman = await deriveP4HumanReviewPatch(emptyOld, options)
  assert.deepEqual(emptyOldHuman.omittedFiles, [])
  assert.ok(emptyOldHuman.text.includes('rename from Assets/EmptyOld.meta'))
})

test('human parsing preserves raw bytes and counts only hunk body lines', async (t) => {
  const root = await tempDir(t)
  await writeFileIn(root, 'Assets/Change.cs', 'public class Change {}\n')
  const unicodeSource = Buffer.concat([
    Buffer.from([
      'diff --git a/Assets/Change.cs b/Assets/Change.cs',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/Assets/Change.cs',
      '@@ -0,0 +1,3 @@',
      '+/* notes'
    ].join('\n'), 'utf8'),
    Buffer.from([0xe2, 0x80, 0xa8]),
    Buffer.from('diff --git a/Assets/Change.cs.meta b/Assets/Change.cs.meta\n+ */\n+class Kept {}\n', 'utf8')
  ])
  const unicode = await deriveP4HumanReviewPatch(unicodeSource, {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(unicode.bytes, unicodeSource)
  assert.deepEqual(unicode.omittedFiles, [])
  assert.deepEqual(unicode.patchStats.files.map((file) => file.path), ['Assets/Change.cs'])
  assert.equal(unicode.patchStats.added, 3)
  assert.ok(unicode.text.includes('class Kept {}'))

  const crlf = Buffer.from([
    'diff --git a/notes.md b/notes.md',
    '--- a/notes.md',
    '+++ b/notes.md',
    '@@ -1 +1 @@',
    '---- old',
    '++++ new',
    ''
  ].join('\r\n'), 'utf8')
  const stats = await deriveHumanReviewPatch(crlf)
  assert.deepEqual(stats.bytes, crlf)
  assert.deepEqual(stats.patchStats, {
    files: [{ path: 'notes.md', hunks: 1, added: 1, removed: 1 }],
    hunks: 1,
    added: 1,
    removed: 1
  })
  const preparedStats = await prepareHumanReviewPatch({
    patchBytes: crlf,
    patchPath: join(root, 'stats-human.patch'),
    sourcePath: join(root, 'stats-machine.patch'),
    workspace: { vcs: 'git' }
  })
  const increment = renderIncrementPackage({
    slice: { scope: [] },
    partId: 'MIX',
    round: 2,
    focus: {},
    incrementText: preparedStats.text,
    patchStats: preparedStats.patchStats,
    patchPath: preparedStats.path,
    humanPatch: preparedStats,
    checkRecord: { passed: true },
    previousIssues: [],
    callers: { results: [] }
  }).text
  assert.ok(increment.includes('| 文件 | 增加行 | 删除行 |'), increment)
  assert.ok(increment.includes('| notes.md | 1 | 1 |'), increment)

  const legacy = Buffer.concat([
    Buffer.from([
      'diff --git a/Legacy.cs b/Legacy.cs',
      '--- a/Legacy.cs',
      '+++ b/Legacy.cs',
      '@@ -1 +1 @@',
      ''
    ].join('\r\n'), 'utf8'),
    Buffer.from([0x2d, 0xc4, 0xe3, 0x0d, 0x0a, 0x2b, 0xba, 0xc3, 0x0d, 0x0a])
  ])
  const preparedLegacy = await prepareHumanReviewPatch({
    patchBytes: legacy,
    patchPath: join(root, 'legacy-human.patch'),
    sourcePath: join(root, 'legacy-machine.patch'),
    workspace: { vcs: 'git' }
  })
  const sourceHash = createHash('sha256').update(legacy).digest('hex')
  assert.equal(preparedLegacy.sourceSha256, sourceHash)
  assert.deepEqual(preparedLegacy.bytes, legacy)
  const written = await writeHumanReviewPatch(preparedLegacy)
  assert.deepEqual(await readFile(written.path), legacy)
  assert.equal(written.sha256, sourceHash)
  assert.equal((await readFile(written.path)).includes(Buffer.from([0xef, 0xbf, 0xbd])), false)
  const legacyIncrement = renderIncrementPackage({
    slice: { scope: [] },
    partId: 'MIX',
    round: 2,
    focus: {},
    incrementText: preparedLegacy.text,
    patchStats: preparedLegacy.patchStats,
    patchPath: preparedLegacy.path,
    humanPatch: preparedLegacy,
    checkRecord: { passed: true },
    previousIssues: [],
    callers: { results: [] }
  }).text
  assert.ok(legacyIncrement.includes('内联预览已省略'), legacyIncrement)
  assert.ok(legacyIncrement.includes(preparedLegacy.path), legacyIncrement)
  assert.ok(legacyIncrement.includes(preparedLegacy.sha256), legacyIncrement)
  assert.equal(legacyIncrement.includes('~~~diff'), false, legacyIncrement)
})

test('additions and deletions cannot borrow companion evidence from the other side', async (t) => {
  const root = await tempDir(t)
  const options = { root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS }
  const deletedMeta = deletedPatch('Assets/Foo.cs.meta') + addedPatch('Assets/Foo.cs')
  const deletedResult = await deriveP4HumanReviewPatch(deletedMeta, options)
  assert.deepEqual(deletedResult.omittedFiles, [])
  assert.deepEqual(deletedResult.patchStats.files.map((file) => file.path), ['Assets/Foo.cs.meta', 'Assets/Foo.cs'])

  const addedMeta = addedPatch('Assets/Bar.cs.meta') + deletedPatch('Assets/Bar.cs')
  const addedResult = await deriveP4HumanReviewPatch(addedMeta, options)
  assert.deepEqual(addedResult.omittedFiles, [])
  assert.deepEqual(addedResult.patchStats.files.map((file) => file.path), ['Assets/Bar.cs.meta', 'Assets/Bar.cs'])

  const sameSides = addedPatch('Assets/Good.cs') + addedPatch('Assets/Good.cs.meta')
    + deletedPatch('Assets/Gone.cs') + deletedPatch('Assets/Gone.cs.meta')
  const sameResult = await deriveP4HumanReviewPatch(sameSides, options)
  assert.deepEqual(sameResult.omittedFiles, ['Assets/Good.cs.meta', 'Assets/Gone.cs.meta'])
})

test('quoted Git paths are decoded before design matching and statistics', async (t) => {
  const root = await tempDir(t)
  const code = 'Assets/Actor"View.cs'
  const meta = `${code}.meta`
  const quote = (side, file) => `"${side}${file.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  const section = (file) => [
    `diff --git ${quote('a/', file)} ${quote('b/', file)}`,
    `--- ${quote('a/', file)}`,
    `+++ ${quote('b/', file)}`,
    '@@ -1 +1 @@',
    '-old line',
    '+new line',
    ''
  ].join('\n')
  const machine = section(meta) + section(code)
  const named = await deriveP4HumanReviewPatch(machine, {
    root,
    scope: ['Assets/', meta],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(named.omittedFiles, [])
  assert.deepEqual(named.patchStats.files.map((file) => file.path), [meta, code])
  assert.equal(named.text, machine)

  const plainGit = await deriveHumanReviewPatch(machine)
  assert.deepEqual(plainGit.patchStats.files.map((file) => file.path), [meta, code])
  const invalidText = section(meta).replaceAll('\\"', '\\q')
  const invalid = await deriveP4HumanReviewPatch(invalidText, {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(invalid.omittedFiles, [])
  assert.equal(invalid.text, invalidText)
})

test('header-only quoted paths decode escapes without changing the original bytes', async (t) => {
  const root = await tempDir(t)
  const escaped = `Assets/Tab${String.fromCharCode(92)}tName.cs`
  const actual = 'Assets/Tab\tName.cs'
  const section = (file) => [
    `diff --git "a/${file}" "b/${file}"`,
    'new file mode 100644',
    'index 0000000..0000001',
    ''
  ].join('\n')
  const machine = section(`${escaped}.meta`) + section(escaped)
  const named = await deriveP4HumanReviewPatch(machine, {
    root,
    scope: ['Assets/', `${actual}.meta`],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(named.omittedFiles, [])
  assert.deepEqual(named.patchStats.files.map((file) => file.path), [`${actual}.meta`, actual])
  assert.equal(named.text, machine)

  const automatic = await deriveP4HumanReviewPatch(machine, {
    root,
    scope: ['Assets/'],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(automatic.omittedFiles, [`${actual}.meta`])
  assert.deepEqual(automatic.patchStats.files.map((file) => file.path), [actual])
  const plainGit = await deriveHumanReviewPatch(machine)
  assert.deepEqual(plainGit.patchStats.files.map((file) => file.path), [`${actual}.meta`, actual])
  assert.equal(plainGit.text, machine)
})

test('empty file mode headers prove only their own side', async (t) => {
  const root = await tempDir(t)
  const emptySection = (file, mode) => [
    `diff --git a/${file} b/${file}`,
    `${mode} file mode 100644`,
    'index 0000000..0000001',
    ''
  ].join('\n')
  await writeFileIn(root, 'Assets/New.cs', 'public class New {}\n')
  await writeFileIn(root, 'Assets/Old.cs', '')
  const oneSided = emptySection('Assets/Old.cs', 'new')
    + renamedPatch('Assets/Old.cs.meta', 'Assets/New.cs.meta')
  const preserved = await deriveP4HumanReviewPatch(oneSided, {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(preserved.omittedFiles, [])
  assert.ok(preserved.text.includes('rename to Assets/New.cs.meta'))

  const emptyCompanions = emptySection('Assets/AddedEmpty.cs', 'new')
    + addedPatch('Assets/AddedEmpty.cs.meta', [])
    + emptySection('Assets/DeletedEmpty.cs', 'deleted')
    + deletedPatch('Assets/DeletedEmpty.cs.meta', [])
  const derived = await deriveP4HumanReviewPatch(emptyCompanions, {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(derived.omittedFiles, ['Assets/AddedEmpty.cs.meta', 'Assets/DeletedEmpty.cs.meta'])
  assert.deepEqual(derived.patchStats.files.map((file) => file.path), ['Assets/AddedEmpty.cs', 'Assets/DeletedEmpty.cs'])
})

test('label tabs are separators and code-suffixed directories still count as directories', async (t) => {
  const root = await tempDir(t)
  await writeFileIn(root, 'Assets/My Folder/Foo.cs', 'public class Foo {}\n')
  const tabbed = [
    'diff --git a/Assets/My Folder/Foo.cs.meta b/Assets/My Folder/Foo.cs.meta',
    '--- a/Assets/My Folder/Foo.cs.meta\t',
    '+++ b/Assets/My Folder/Foo.cs.meta\t',
    '@@ -1 +1 @@',
    '-old line',
    '+new line',
    ''
  ].join('\n')
  const automatic = await deriveP4HumanReviewPatch(tabbed, {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(automatic.omittedFiles, ['Assets/My Folder/Foo.cs.meta'])
  const named = await deriveP4HumanReviewPatch(tabbed, {
    root,
    scope: ['Assets/', 'Assets/My Folder/Foo.cs.meta'],
    codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(named.omittedFiles, [])
  assert.deepEqual(named.patchStats.files.map((file) => file.path), ['Assets/My Folder/Foo.cs.meta'])
  assert.equal(named.text, tabbed)

  await writeFileIn(root, 'Assets/Samples.cs/Child.cs', 'public class Child {}\n')
  const directory = await deriveP4HumanReviewPatch(patchText(['Assets/Samples.cs/Child.cs', 'Assets/Samples.cs.meta']), {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(directory.omittedFiles, ['Assets/Samples.cs.meta'])
  const uncertainDirectory = await deriveP4HumanReviewPatch(patchText(['Assets/Samples.cs.meta']), {
    root, scope: ['Assets/'], codeExtensions: DEFAULT_P4_CODE_EXTENSIONS
  })
  assert.deepEqual(uncertainDirectory.omittedFiles, [])
})

test('the jargon scan skips inline code and fenced code blocks', () => {
  const text = [
    '这里写了门禁两个字',
    '动作名 `review-render` 不算黑话',
    '```',
    '门禁 出现在代码块里',
    '```',
    'payload 又出现了'
  ].join('\n')
  const hits = findPlainWordHits(text, ['门禁', 'payload', 'review-render'])
  assert.deepEqual(hits, [
    { line: 1, word: '门禁' },
    { line: 6, word: 'payload' }
  ])
})

test('design-confirm warns about another module working in the same files', async (t) => {
  const world = await setupModule(t, { neighbour: { files: ['src/logic.cpp'] } })
  const { confirmed } = await designAndImplement(world)
  // The design scope covers the file the neighbouring module already changed: one warning line, and
  // the raw overlaps so the Lead can say exactly which module and Slice.
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.ok(confirmed.text.includes('提醒：alpha 的 S03（已交报告）也改过 src/logic.cpp，还没提交'), confirmed.text)
  assert.match(confirmed.text, /要不要继续由用户决定/)
  assert.deepEqual(confirmed.otherModules, [
    { path: 'src/logic.cpp', module: 'alpha', sliceId: 'S03', status: 'delivered' }
  ])
})

test('check warns about the same files without changing its verdict', async (t) => {
  const world = await setupModule(t, { neighbour: { files: ['src/logic.cpp', 'src/other.cpp'] } })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.ok(checked.text.includes('提醒：alpha 的 S03'), checked.text)
  assert.deepEqual(checked.otherModules.map((item) => item.path), ['src/logic.cpp'])
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
  assert.equal(stored.slices[0].checks[0].passed, true)
})

test('a neighbour that cannot be read is listed as skipped, not as a failure', async (t) => {
  const world = await setupModule(t, { neighbour: { files: [] } })
  const modulesRoot = join(world.root, 'modules')
  await mkdir(join(modulesRoot, 'torn'), { recursive: true })
  await writeFile(join(modulesRoot, 'torn', 'module.json'), '{ 这不是 JSON\n', 'utf8')
  const { confirmed } = await designAndImplement(world)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.equal(confirmed.otherModules.length, 0)
  assert.deepEqual(confirmed.otherModulesSkipped.map((item) => item.dir), [`${slash(modulesRoot)}/torn`])
})

test('revert is registered and puts the checked change back', async (t) => {
  const world = await setupModule(t)
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal((await readFile(join(world.repo, 'src/logic.cpp'), 'utf8')).includes('value + 2'), true)

  // A downstream Slice that already started waits for the user once the Slice it built on is gone.
  const doc = JSON.parse(await readFile(join(world.moduleDir, 'module.json'), 'utf8'))
  doc.slices.find((slice) => slice.id === 'S02').status = 'implementing'
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')

  const reverted = await world.tool.execute({
    action: 'revert', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '这个做错了，退回'
  }, EXEC)
  assert.equal(reverted.ok, true, reverted.text ?? reverted.reason)
  assert.deepEqual(reverted.files, ['src/logic.cpp'])
  // The user's own file is back to what it was before the Slice changed it.
  assert.equal(await readFile(join(world.repo, 'src/logic.cpp'), 'utf8'), 'int Compute(int value) { return value + 1; }\n')
  const after = await readModule(world.moduleDir)
  const upstream = after.slices.find((slice) => slice.id === 'S01')
  const downstream = after.slices.find((slice) => slice.id === 'S02')
  assert.equal(upstream.status, 'reverted')
  assert.equal(upstream.revertQuote, '这个做错了，退回')
  assert.equal(upstream.revert.fromCheck, 1)
  assert.equal(downstream.status, 'blocked')
  assert.equal(downstream.blockedReason.kind, 'dependency-reverted')

  // The status summary says the same thing in words: one Slice is gone, the other waits for the user.
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.ok(status.text.includes('S01 状态文件：已退回'), status.text)
  assert.ok(status.text.includes('原因：依赖的 Slice 已退回：S01 已退回'), status.text)
  assert.ok(status.text.includes('S01（已退回）'), status.text)

  // The dependency-reverted stop is one `resolve` can lift, and it goes back where it stopped.
  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S02', userQuote: '这段照旧做完'
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'implementing')
  const lifted = await readModule(world.moduleDir)
  assert.equal(lifted.slices.find((slice) => slice.id === 'S02').status, 'implementing')
  assert.equal(lifted.slices.find((slice) => slice.id === 'S02').blockedReason, null)
  assert.equal(lifted.stops.some((stop) => stop.sliceId === 'S02' && stop.resolvedAt !== null), true)
})

test('the jargon list of the settings is the one the design text is scanned with', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, plainWords: ['样板'] } })
  const designMd = [
    '# 设计稿',
    '',
    '正文里写了样板两个字。',
    '行内代码 `样板` 不算正文。',
    '```',
    '围栏里的样板也不算。',
    '```',
    '门禁 是默认词表里的词，这一版不该被报。',
    ''
  ].join('\n')
  const { ingested } = await designAndImplement(world, { designMd })
  // A warning with line numbers, never a refusal: the step itself still succeeds.
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.deepEqual(ingested.warnings, [{ line: 3, word: '样板' }])
  assert.ok(ingested.text.includes('第 3 行'), ingested.text)
  assert.ok(ingested.text.includes('用词不够日常'), ingested.text)
  // The stored design is untouched by the warning: it still went on to the implementation step.
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].design.focus, 'plugin-dev')
})

test('the design text is scanned with the shipped word list when the setting is missing', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, plainWords: undefined } })
  const designMd = ['# 设计稿', '', '这段写了门禁。', '', '动作名 `review-render` 不算。', ''].join('\n')
  const { ingested } = await designAndImplement(world, { designMd })
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.deepEqual(ingested.warnings, [{ line: 3, word: '门禁' }])
})

test('a check reports unreadable neighbour directories even when nothing overlaps', async (t) => {
  // An empty neighbour module only exists to make the module root a real setting.
  const world = await setupModule(t, { neighbour: { files: [] } })
  const modulesRoot = join(world.root, 'modules')
  await mkdir(join(modulesRoot, 'torn'), { recursive: true })
  await writeFile(join(modulesRoot, 'torn', 'module.json'), '{ 这不是 JSON\n', 'utf8')
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // Nothing overlaps, but the answer still says the scan was blind in one place.
  assert.equal(Object.hasOwn(checked, 'otherModules'), false)
  assert.deepEqual(checked.otherModulesSkipped.map((item) => item.dir), [`${slash(modulesRoot)}/torn`])
  assert.ok(checked.text.includes('1 个模块目录没查成'), checked.text)
  assert.ok(checked.text.includes('不影响这次动作'), checked.text)
})

test('a check that read every neighbour keeps the old answer shape', async (t) => {
  // The neighbour changed a file the Slice does not touch, so the scan is complete and finds nothing.
  const world = await setupModule(t, { neighbour: { files: ['src/elsewhere.cpp'] } })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(Object.hasOwn(checked, 'otherModules'), false)
  assert.equal(Object.hasOwn(checked, 'otherModulesSkipped'), false)
  assert.equal(/没查成/.test(checked.text), false, checked.text)
})

test('a built-in dispatch arranges exactly one host reminder, and the receipt cancels it', async (t) => {
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 40 }, clock: () => clock.at, schedule: fake.schedule
  })
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // One dispatch is one reminder: no second timer, and it names the Lead Session as its target and as the
  // acting Session (so the host does not push change notices into the Lead's own conversation).
  assert.equal(fake.createCalls().length, 1)
  const call = fake.createCalls()[0]
  assert.equal(call.actorSessionId, 'lead-1')
  assert.deepEqual(call.request.target, { kind: 'session', sessionId: 'lead-1' })
  assert.deepEqual(call.request.timing, { kind: 'at', at: '2026-02-03T04:45:06.000Z' })
  assert.ok(call.request.title.trim() !== '')
  assert.ok(Array.from(call.request.title).length <= 120)
  // The wake-up text can be acted on without opening anything: where, which Slice, which child, how long.
  assert.ok(call.request.prompt.includes(slash(world.moduleDir)), call.request.prompt)
  assert.ok(call.request.prompt.includes('S01'), call.request.prompt)
  assert.match(call.request.prompt, /designer-s01/)
  assert.match(call.request.prompt, /40 分钟/)
  assert.match(call.request.prompt, /send_message/)
  assert.match(started.text, /已安排到点提醒/)
  assert.match(started.text, /40 分钟/)
  const scheduleId = await watchScheduleIdOf(world)
  assert.equal(typeof scheduleId, 'string')
  assert.deepEqual(fake.activeIds(), [scheduleId])

  // A reloaded plugin keeps no reminder in memory, so this receipt is taken back by a brand new tool
  // instance that can only know the timer through the module document.
  const reloaded = makeTool({
    teams: world.board.teams, tools: fakeTools(), config: world.config, clock: () => clock.at, schedule: fake.schedule
  })
  await claimNewest(world.board, '设计')
  await writeDesignFiles(world)
  const ingested = await reloaded.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake), [{ id: scheduleId, action: 'delete' }])
  assert.equal(fake.failEditCalls()[0].actorSessionId, 'lead-1')
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)
})

test('a re-dispatch replaces the reminder and an external dispatch arranges none', async (t) => {
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 20 }, clock: () => clock.at, schedule: fake.schedule
  })
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const firstId = await watchScheduleIdOf(world)
  clock.at = '2026-02-03T04:10:00.000Z'
  const again = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(again.ok, true, again.text ?? again.reason)
  assert.equal(fake.createCalls().length, 2)
  assert.equal(fake.createCalls()[1].request.timing.at, '2026-02-03T04:30:00.000Z')
  assert.deepEqual(reminderDeletesOf(fake), [{ id: firstId, action: 'delete' }])
  const secondId = await watchScheduleIdOf(world)
  assert.notEqual(secondId, firstId)
  assert.deepEqual(fake.activeIds(), [secondId])

  // Switching the same Slice to an external Designer drops the built-in reminder and arranges nothing:
  // an external CLI is not a host subagent, so the host scheduler has nothing to wake the Lead for.
  world.config.externalAgents = { designer: { enabled: true, cli: 'claude', model: '' }, reviewer: { enabled: false } }
  const externalTool = makeTool({
    teams: world.board.teams, tools: toolsWithExternal(), config: world.config,
    clock: () => clock.at, schedule: fake.schedule
  })
  const external = await externalTool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(external.ok, true, external.text ?? external.reason)
  assert.ok(external.externalDispatch !== undefined)
  assert.equal(fake.createCalls().length, 2)
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'designer', name: 'designer-s01', part: null, round: null, at: '2026-02-03T04:10:00.000Z'
  })
})

test('zero arranges no reminder and still drops one left by an earlier dispatch', async (t) => {
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 40 }, clock: () => clock.at, schedule: fake.schedule
  })
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const firstId = await watchScheduleIdOf(world)
  assert.deepEqual(fake.activeIds(), [firstId])

  // The setting is read at every dispatch, so zero takes effect without reloading anything.
  world.config.convergenceReminderMinutes = 0
  const off = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(off.ok, true, off.text ?? off.reason)
  assert.equal(off.convergenceReminderMinutes, 0)
  assert.equal(fake.createCalls().length, 1)
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake), [{ id: firstId, action: 'delete' }])
  assert.equal(/已安排到点提醒|还没交回/.test(off.text), false, off.text)
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].dispatchWatch, {
    role: 'designer', name: 'designer-s01', part: null, round: null, at: '2026-02-03T04:05:06.000Z'
  })
  // The passive side is off as well: no banner and no overdue field on a later answer.
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.overdue, undefined)
  assert.equal(/已超时/.test(status.text), false, status.text)
})

test('a dispatch still succeeds when no reminder can be arranged', async (t) => {
  // A host without the scheduler keeps exactly the passive reminder this plugin always had.
  const plain = await setupModule(t, { config: { ...FULL_CONFIG, convergenceReminderMinutes: 15 } })
  const plainStart = await plain.tool.execute({ action: 'slice-start', moduleDir: plain.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(plainStart.ok, true, plainStart.text ?? plainStart.reason)
  assert.match(plainStart.text, /到点提醒不可用/)
  assert.match(plainStart.text, /派出后 15 分钟还没交回，就用 send_message 问一下进展/)
  assert.deepEqual((await readModule(plain.moduleDir)).slices[0].dispatchWatch, {
    role: 'designer', name: 'designer-s01', part: null, round: null, at: '2026-02-03T04:05:06.000Z'
  })

  // The host refuses the timer outright.
  const refused = fakeSchedule()
  refused.failCreate('宿主拒绝创建提醒')
  const refusedWorld = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 15 }, schedule: refused.schedule
  })
  const refusedStart = await refusedWorld.tool.execute({
    action: 'slice-start', moduleDir: refusedWorld.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(refusedStart.ok, true, refusedStart.text ?? refusedStart.reason)
  assert.equal(refused.createCalls().length, 1)
  assert.match(refusedStart.text, /安排到点提醒失败：宿主拒绝创建提醒/)
  assert.equal((await readModule(refusedWorld.moduleDir)).slices[0].dispatchWatch.scheduleId, undefined)

  // The host answers without an id: nothing could ever cancel such a reminder, so none may be recorded.
  const idless = fakeSchedule()
  idless.returnEmptyId()
  const idlessWorld = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 15 }, schedule: idless.schedule
  })
  const idlessStart = await idlessWorld.tool.execute({
    action: 'slice-start', moduleDir: idlessWorld.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(idlessStart.ok, true, idlessStart.text ?? idlessStart.reason)
  assert.match(idlessStart.text, /宿主没有返回提醒编号/)
  assert.equal((await readModule(idlessWorld.moduleDir)).slices[0].dispatchWatch.scheduleId, undefined)
})

test('waiving the design after a built-in dispatch drops its reminder', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const designId = await watchScheduleIdOf(world)
  // The Slice is waived while the Designer is still out: the watch goes away, so the timer must too.
  const waived = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01',
    waiveDesign: true, userQuote: '这次不要 Designer，我自己写设计稿'
  }, EXEC)
  assert.equal(waived.ok, true, waived.text ?? waived.reason)
  assert.equal(waived.waived, true)
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake), [{ id: designId, action: 'delete' }])
})

test('a reminder that cannot be recorded is taken back, and the dispatch still succeeds', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  const moduleFile = join(world.moduleDir, 'module.json')
  // Another session writes the module while the host is creating the timer: recording the id then meets a
  // version conflict, which is exactly the case where an unrecorded timer would become an orphan.
  fake.setOnCreate(async () => {
    const doc = JSON.parse(await readFile(moduleFile, 'utf8'))
    doc.revision += 1
    await writeFile(moduleFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  })
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(fake.createCalls().length, 1)
  // The never-recorded reminder is deleted again in the same call, and the answer says so.
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake), [{ id: 'schedule-1', action: 'delete' }])
  assert.match(started.text, /没能记进模块状态/)
  assert.match(started.text, /已撤掉这条提醒以免遗留/)
  assert.match(started.text, /到点提醒不可用/)
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch.scheduleId, undefined)
})

test('a check that sends the work back arms a new reminder, and a passing check cancels it', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  const { confirmed } = await designAndImplement(world)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  const taskerId = await watchScheduleIdOf(world)
  assert.equal(typeof taskerId, 'string')
  const createdBefore = fake.createCalls().length

  // A file outside the confirmed scope fails the check, and the same write hands the work back.
  await writeFileIn(world.repo, 'other/file.txt', 'outside the scope\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['other/file.txt'] })
  const failed = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(failed.ok, false, failed.text ?? String(failed.reason))
  assert.match(String(failed.text), /范围外/)
  assert.equal(fake.createCalls().length, createdBefore + 1)
  assert.deepEqual(reminderDeletesOf(fake).at(-1), { id: taskerId, action: 'delete' })
  assert.match(String(failed.text), /已安排到点提醒/)
  const sentBackId = await watchScheduleIdOf(world)
  assert.notEqual(sentBackId, taskerId)
  assert.deepEqual(fake.activeIds(), [sentBackId])

  // The fix comes back and the check passes: the Tasker answered, so no reminder may stay behind.
  await rm(join(world.repo, 'other', 'file.txt'))
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const passed = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(passed.ok, true, passed.text ?? String(passed.reason))
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake).slice(-2), [
    { id: taskerId, action: 'delete' },
    { id: sentBackId, action: 'delete' }
  ])
})

test('a delivery of an older part keeps the reminder of the running part', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  // A Slice in two parts: every part is checked and reviewed on its own, and each dispatch has its timer.
  const { confirmed } = await designAndImplement(world, {
    design: { split: { needed: false, parts: ['先做状态', '再做动作'] } }
  })
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  const runCheck = () => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  const first = await runCheck()
  assert.equal(first.ok, true, first.text ?? first.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.partId, 'S01-b')
  // The Reviewer's round passed and the next part went out, so the only live timer is the new Tasker's.
  const runningId = await watchScheduleIdOf(world)
  assert.equal(typeof runningId, 'string')
  assert.deepEqual(fake.activeIds(), [runningId])

  // The Lead hands in the delivery file of the part that is already finished. Those bytes are not the
  // answer to the running part, so the reminder of the running Tasker must not be dropped.
  const deletesBefore = reminderDeletesOf(fake).length
  const replay = await runCheck()
  assert.equal(replay.ok, true, replay.text ?? replay.reason)
  const afterReplay = await readModule(world.moduleDir)
  assert.equal(afterReplay.slices[0].dispatchWatch.scheduleId, runningId)
  assert.equal(afterReplay.slices[0].checks.at(-1).part, 'S01-a')
  assert.equal(reminderDeletesOf(fake).length, deletesBefore)
  assert.deepEqual(fake.activeIds(), [runningId])
})

test('evidence that fails an external build sends the work back with a new reminder', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.deepEqual(fake.activeIds(), [])
  // A review is already out when the evidence fails: that round can never finish, so its reminder goes too.
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const reviewerId = await watchScheduleIdOf(world)
  assert.deepEqual(fake.activeIds(), [reviewerId])
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const failed = await world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed: false,
    output: 'Build finished with 3 errors'
  }, EXEC)
  assert.equal(failed.ok, false, failed.text ?? String(failed.reason))
  assert.match(String(failed.text), /已经退回 Tasker 修改/)
  assert.match(String(failed.text), /已安排到点提醒/)
  assert.deepEqual(reminderDeletesOf(fake).at(-1), { id: reviewerId, action: 'delete' })
  const sentBackId = await watchScheduleIdOf(world)
  assert.equal(typeof sentBackId, 'string')
  assert.deepEqual(fake.activeIds(), [sentBackId])
})

test('a verified blocker opens a fix round with a new reminder', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // The round below states its own verdict and opens the fix round from them, so the Slice has to carry
  // the stored shape of a Slice that started before the review-convergence protocol.
  await makeLegacySlice(world, 'S01')
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const reviewerId = await watchScheduleIdOf(world)
  await writeReview(rendered.resultPath, reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [{
      severity: 'red',
      category: 'bug',
      file: 'src/logic.cpp',
      line: 1,
      issue: '读数为空时结算会崩',
      impact: '结算直接失败',
      fix: '补上空读数',
      evidence: 'int Compute(int value)',
      triggerPath: '读数为空时调用结算',
      checkItem: null,
      continues: null,
      failureCondition: { when: '读数为空且带取消标记时调用结算', actual: '抛出 TypeError', expected: '返回 0' }
    }]
  }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  // Taking the review back settles the Reviewer's timer; the fix round that follows gets its own.
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake).at(-1), { id: reviewerId, action: 'delete' })
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.status, 'fixing')
  assert.match(String(verified.text), /已安排到点提醒/)
  const fixId = await watchScheduleIdOf(world)
  assert.equal(typeof fixId, 'string')
  assert.deepEqual(fake.activeIds(), [fixId])
})

test('reverting a Slice drops the reminder of its open review', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const reviewerId = await watchScheduleIdOf(world)
  assert.equal(typeof reviewerId, 'string')
  assert.deepEqual(fake.activeIds(), [reviewerId])
  const reverted = await world.tool.execute({
    action: 'revert', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '这个做错了，退回'
  }, EXEC)
  assert.equal(reverted.ok, true, reverted.text ?? String(reverted.reason))
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake).at(-1), { id: reviewerId, action: 'delete' })
  assert.equal((await readModule(world.moduleDir)).slices[0].dispatchWatch, undefined)
})

test('a re-check that voids an open review also drops its reminder', async (t) => {
  const fake = fakeSchedule()
  const world = await setupModule(t, {
    config: { ...FULL_CONFIG, convergenceReminderMinutes: 30 }, schedule: fake.schedule
  })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const reviewerId = await watchScheduleIdOf(world)
  assert.equal(typeof reviewerId, 'string')
  assert.deepEqual(fake.activeIds(), [reviewerId])

  // Re-running the check while the Reviewer is still out voids that round. The round can never deliver
  // any more, so its watch - and the reminder that would wake the Lead for it - has to go with it.
  const again = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(again.ok, true, again.text ?? again.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)
  assert.equal(stored.slices[0].dispatchWatch, undefined)
  assert.deepEqual(fake.activeIds(), [])
  assert.deepEqual(reminderDeletesOf(fake).at(-1), { id: reviewerId, action: 'delete' })
})

test('a delivery Slice refuses the acceptance once the checked tree moved', async (t) => {
  // The regression this keeps: the acceptance of a delivery is the one write a person may not take back,
  // so it has to compare the work tree with the frozen candidate again instead of trusting the report.
  const world = await setupModule(t, {
    deliveryPilot: true,
    workflow: 'A1',
    commands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }],
    // The host that saw the hand-over names the Reviewer; without it the round registers no reviewed
    // candidate at all (that gap has its own test below).
    submissionIdentity: () => 'reviewer'
  })
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // The C++ change really hits code-standard:cpp. The Reviewer supplies the actual basis for that rule
  // in its result: id and frozen version plus the changed line it checked; the server binds it to this
  // round's candidate, the received review original and the checked patch before the rule can pass.
  const requiredRule = (await readModule(world.moduleDir)).slices[0].deliveryV2.policy.requirements.rules
    .find((item) => item.id === 'code-standard:cpp')
  assert.ok(requiredRule !== undefined, '冻结政策应要求 code-standard:cpp')
  await writeReview(rendered.resultPath, {
    ...reviewResult({ checklistSize: rendered.checklistSize }),
    ruleResults: [{
      id: requiredRule.id, version: requiredRule.version, result: 'passed',
      evidence: [{ file: 'src/logic.cpp', line: 1 }]
    }]
  })
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath,
    receipt: await receiptOf(rendered.resultPath)
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  if ((await readModule(world.moduleDir)).slices[0].status === 'verifying') {
    const verified = await world.tool.execute({ action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    assert.equal(verified.ok, true, verified.text ?? verified.reason)
  }
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'delivered')

  // The source moves after the report: the thing the user would accept is not on disk any more.
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 3; }\n')
  const accepted = await world.tool.execute({
    action: 'accept', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '验收通过'
  }, EXEC)
  assert.equal(accepted.ok, false)
  assert.ok(accepted.gaps.some((gap) => gap.includes('工作区又变了')), JSON.stringify(accepted.gaps))
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'delivered')
  assert.equal(after.slices[0].acceptedAt, null)
  assert.equal(after.slices[0].acceptQuote, null)
})

test('a delivery refuses to freeze a change nobody claimed', async (t) => {
  // The regression this keeps: a scope is permission to change files there, not a claim that everything
  // found there belongs to this delivery. A file the user edited after the start must not be frozen into
  // the candidate, because the revert reverses the whole candidate and would take that file with it.
  const world = await setupModule(t, {
    deliveryPilot: true,
    workflow: 'A1',
    commands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeFileIn(world.repo, 'src/user.cpp', 'int User() { return 7; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, false, checked.text ?? checked.reason)
  assert.match(JSON.stringify(checked), /没有出现在交付文件的 filesTouched/)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].deliveryV2.candidate, null)
  assert.equal(await readFile(join(world.repo, 'src/user.cpp'), 'utf8'), 'int User() { return 7; }\n')
})

test('a delivery keeps its independent-review gap when the host cannot name the reviewer', async (t) => {
  // The regression this keeps: a receipt only proves which file came back. When the host cannot name the
  // person who handed it in, the round still receives the file, but the planned child name of the dispatch
  // must not become the reviewer - a pass nobody can be named for would go straight into the report.
  const world = await setupModule(t, {
    deliveryPilot: true,
    workflow: 'A1',
    commands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // The C++ change really hits code-standard:cpp. The Reviewer supplies the actual basis for that rule
  // in its result: id and frozen version plus the changed line it checked; the server binds it to this
  // round's candidate, the received review original and the checked patch before the rule can pass.
  const requiredRule = (await readModule(world.moduleDir)).slices[0].deliveryV2.policy.requirements.rules
    .find((item) => item.id === 'code-standard:cpp')
  assert.ok(requiredRule !== undefined, '冻结政策应要求 code-standard:cpp')
  await writeReview(rendered.resultPath, {
    ...reviewResult({ checklistSize: rendered.checklistSize }),
    ruleResults: [{
      id: requiredRule.id, version: requiredRule.version, result: 'passed',
      evidence: [{ file: 'src/logic.cpp', line: 1 }]
    }]
  })
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath,
    receipt: await receiptOf(rendered.resultPath)
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  if ((await readModule(world.moduleDir)).slices[0].status === 'verifying') {
    const verified = await world.tool.execute({ action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    assert.equal(verified.ok, true, verified.text ?? verified.reason)
  }
  // The file is recorded, the identity is not: the round says so instead of borrowing the dispatch name.
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].submittedBy?.verified, false)
  assert.equal(stored.slices[0].reviews[0].submittedBy?.reviewer, '')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, false, JSON.stringify(reported))
  assert.ok(reported.gaps.some((gap) => gap.includes('独立审查')), JSON.stringify(reported.gaps))
})
