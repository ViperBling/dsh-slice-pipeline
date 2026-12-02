import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { usageOf } from '../lib/slice-module/budget.js'
import { runGit } from '../lib/slice-module/git.js'
import { ensureSnapshotRepo, snapshotDir } from '../lib/slice-module/snapshot-git.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { ACTION_FIXTURE, runFixture, twoProcessGate } from './helpers/dual-process.js'
import {
  commitAll,
  fakeAgentTeams as makeAgentTeams,
  fakeP4State,
  fakeTools as makeTools,
  FAKE_P4_SCRIPT,
  initRepo as initGitRepo,
  reviewResult,
  tempDir,
  writeDelivery,
  writeFileIn,
  writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } }
}

/**
 * Canonical tool wired to the fake services and the fake P4 command line.
 * @param options - `{ teams, tools, p4, config, now }`; `config` and `now` replace the defaults
 */
function makeTool({ teams, tools, p4, config = CONFIG, now = () => '2026-02-03T04:05:06.000Z' } = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    p4,
    now
  }).definition)
}

/** The fake P4 state of one freshly initialised client. */
function baseP4State(clientRoot) {
  return {
    info: { clientName: 'test-client', clientRoot, unicode: 'enabled', clientCase: 'sensitive' },
    opened: [],
    changes: { default: { status: 'pending', description: [], files: [] } },
    nextChange: 20,
    calls: []
  }
}

/** Three independent slices, one per step of the P4 flow. */
function p4OutlineSlices() {
  return [
    {
      id: 'S01', title: '状态文件', delivers: '状态的读写和生成', acceptance: ['读写一致'],
      dependsOn: [], size: 'medium', focus: 'plugin-dev', workspace: 'main'
    },
    {
      id: 'S02', title: '流程动作', delivers: '从设计到验收的动作', acceptance: ['能走完一个 Slice'],
      dependsOn: ['S01'], size: 'medium', focus: 'plugin-dev', workspace: 'main'
    },
    {
      id: 'S03', title: '报告', delivers: '阶段报告的生成', acceptance: ['报告能看懂'],
      dependsOn: ['S02'], size: 'medium', focus: 'plugin-dev', workspace: 'main'
    }
  ]
}

/**
 * A P4 world: a client root that holds the workspace root, a module directory outside both, fake
 * services and a fake P4 command line.
 * @param t - node:test context
 * @param options - `{ slices, config }` outline to import and plugin config to use
 * @returns the world handed to every helper below
 */
async function setupP4World(t, { slices = p4OutlineSlices(), config = CONFIG } = {}) {
  const dir = await tempDir(t, 'slice-p4-flow-')
  const clientRoot = join(dir, 'client')
  const root = join(clientRoot, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { }\n')
  await writeFileIn(root, 'src/Hero.prefab', 'prefab first version\n')
  await writeFileIn(root, 'src/Extra.cs', 'public class Extra { }\n')
  const moduleDir = join(dir, 'module')
  const p4 = await fakeP4State(dir, baseP4State(clientRoot))
  const board = makeAgentTeams()
  const tools = makeTools()
  const tool = makeTool({ teams: board.teams, tools, p4: p4.override, config })
  await tool.execute({
    action: 'init',
    moduleDir,
    title: '演示模块',
    goal: '把流程做出来',
    workspaces: [{ name: 'main', vcs: 'p4', root, build: [], tests: [] }]
  }, EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { dir, clientRoot, root, moduleDir, p4, board, teams: board.teams, tools, tool, config }
}

/** Write the two design files a Designer would produce. */
async function writeDesign(moduleDir, sliceId, scope = ['src/']) {
  const sliceDir = join(moduleDir, sliceId)
  await mkdir(sliceDir, { recursive: true })
  await writeFile(join(sliceDir, 'design.md'), `# ${sliceId} 设计稿\n\n按计划做。\n`, 'utf8')
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope,
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: ['看一遍报告'] },
    questions: []
  }
  await writeFile(join(sliceDir, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  return design
}

/** Claim a task the way the child agent does. */
async function claimTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

/** Start one Slice, claim its task and take the design back, without confirming the design yet. */
async function prepareDesign(world, sliceId, options = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, options.scope ?? ['src/'])
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return { started, ingested }
}

/** Run one slice from `slice-start` through `design-confirm`. */
async function openSlice(world, sliceId, options = {}) {
  const { started } = await prepareDesign(world, sliceId, options)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return { started, confirmed }
}

/** One `p4 opened` record of the fake server. */
function openedRecord(clientRoot, root, relPath, action, change) {
  const clientFile = `//test-client/${root.slice(clientRoot.length + 1).replace(/\\/g, '/')}/${relPath}`
  return { depotFile: `//depot/${relPath}`, clientFile, action, change: String(change) }
}

/** Replace the opened list of the fake server. */
async function setOpened(world, records) {
  const state = await world.p4.read()
  state.opened = records
  await world.p4.write(state)
}

/** Change one changelist of the fake server. */
async function patchChange(world, number, patch) {
  const state = await world.p4.read()
  state.changes[String(number)] = { ...state.changes[String(number)], ...patch }
  await world.p4.write(state)
}

/** Change any top-level field of the fake server state (`undefined` deletes it). */
async function patchState(world, patch) {
  const state = await world.p4.read()
  Object.assign(state, patch)
  await world.p4.write(state)
}

/** Names of the snapshot refs one Slice still owns. */
async function refNames(gitDir, sliceId) {
  const outcome = await runGit(
    ['--git-dir=' + gitDir.replaceAll('\\', '/'), 'for-each-ref', '--format=%(refname)', `refs/slices/${sliceId}/`]
  )
  return String(outcome.stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

/** Delivery file path of one slice. */
function resultPathOf(world, sliceId) {
  return join(world.moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Run one check and return its result. */
async function checkSlice(world, sliceId) {
  return world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, resultPath: resultPathOf(world, sliceId)
  }, EXEC)
}

/** One review round without findings, ending in the delivered state. */
async function reviewAndReport(world, sliceId) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  return reported
}

test('init accepts a P4 workspace and rejects the shapes this version does not support', async (t) => {
  const dir = await tempDir(t, 'slice-p4-init-')
  const clientRoot = join(dir, 'client')
  const root = join(clientRoot, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  const moduleDir = join(dir, 'module')
  const p4 = await fakeP4State(dir, baseP4State(clientRoot))
  const tool = makeTool({ teams: makeAgentTeams().teams, tools: makeTools(), p4: p4.override })
  const workspaces = [{ name: 'main', vcs: 'p4', root, pchHeaders: ['UnityPrefix.h'], build: [], tests: [] }]
  const created = await tool.execute({
    action: 'init', moduleDir, title: '演示模块', goal: '把流程做出来', workspaces
  }, EXEC)
  assert.equal(created.ok, true, created.text)
  const module = await readModule(moduleDir)
  const workspace = module.workspaces.main
  assert.equal(workspace.vcs, 'p4')
  assert.equal(workspace.root.replace(/\\/g, '/'), root.replace(/\\/g, '/'))
  assert.deepEqual(workspace.p4, {
    client: 'test-client', clientRoot: clientRoot.replace(/\\/g, '/'), charset: 'utf8', port: null, user: null
  })
  assert.deepEqual(workspace.pchHeaders, ['UnityPrefix.h'])

  // A workspace root inside a git repository is rejected before anything is written.
  const repo = await initGitRepo(join(dir, 'repo'))
  await assert.rejects(
    () => tool.execute({
      action: 'init', moduleDir: join(dir, 'm-git'), title: 't', goal: 'g',
      workspaces: [{ name: 'main', vcs: 'p4', root: repo }]
    }, EXEC),
    /P4 工作区不能放在 git 仓库里/
  )
  // A client that the server does not know about is a stop, not a guess.
  const unknownClient = await fakeP4State(dir, {
    ...baseP4State(clientRoot), info: { clientName: '*unknown*', clientRoot, unicode: 'enabled' }
  })
  await assert.rejects(
    () => makeTool({ p4: unknownClient.override }).execute({
      action: 'init', moduleDir: join(dir, 'm-client'), title: 't', goal: 'g',
      workspaces: [{ name: 'main', vcs: 'p4', root }]
    }, EXEC),
    /没有设置 P4 工作区（client）/
  )
  // The root has to sit inside the client root.
  const outside = join(dir, 'outside')
  await mkdir(outside, { recursive: true })
  await assert.rejects(
    () => tool.execute({
      action: 'init', moduleDir: join(dir, 'm-out'), title: 't', goal: 'g',
      workspaces: [{ name: 'main', vcs: 'p4', root: outside }]
    }, EXEC),
    /不在 P4 工作区 test-client 的根目录/
  )
  // A client name that contradicts the server is a configuration mistake, not a guess.
  await assert.rejects(
    () => tool.execute({
      action: 'init', moduleDir: join(dir, 'm-mismatch'), title: 't', goal: 'g',
      workspaces: [{ name: 'main', vcs: 'p4', root, p4: { client: 'other-client' } }]
    }, EXEC),
    /和 p4 info 返回的 client test-client 不一样/
  )
  // This version only speaks the unicode wire format.
  const nonUnicode = await fakeP4State(dir, {
    ...baseP4State(clientRoot), info: { clientName: 'test-client', clientRoot, unicode: 'disabled' }
  })
  await assert.rejects(
    () => makeTool({ p4: nonUnicode.override }).execute({
      action: 'init', moduleDir: join(dir, 'm-unicode'), title: 't', goal: 'g',
      workspaces: [{ name: 'main', vcs: 'p4', root }]
    }, EXEC),
    /只支持 unicode 模式/
  )
})

test('a slice runs through the P4 flow, keeps one changelist and never hides asset changes', async (t) => {
  const world = await setupP4World(t)
  const { tool, moduleDir, root, p4 } = world

  // The first Slice opens the module changelist and the Tasker task book carries its number.
  const { confirmed } = await openSlice(world, 'S01')
  assert.equal(confirmed.moduleCl, 20)
  const state = await p4.read()
  assert.equal(state.changes['20'].status, 'pending')
  assert.deepEqual(state.changes['20'].files, [])
  const moduleAfterConfirm = await readModule(moduleDir)
  assert.equal(moduleAfterConfirm.cls.main.number, 20)
  assert.deepEqual(moduleAfterConfirm.cls.main.previous, [])
  const taskBook = await readFile(confirmed.taskBookPath, 'utf8')
  assert.ok(taskBook.includes('## P4 规则'))
  assert.ok(taskBook.includes('`20`'))
  assert.ok(taskBook.includes('.cs'))
  assert.ok(taskBook.includes('p4 edit -c 20'))
  assert.ok(taskBook.includes('assetRequests'))

  // The Tasker changes one tracked file and adds a new code file.
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeFileIn(root, 'src/New.cs', 'public class New { }\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs', 'src/New.cs'] })

  // Without a check out, the changes cannot belong to the module changelist.
  const unchecked = await checkSlice(world, 'S01')
  assert.equal(unchecked.ok, false)
  assert.equal(unchecked.sendBack, true)
  assert.match(unchecked.text, /没有 check out 到模块 CL 20/)

  // A file opened in the default changelist is the Tasker's own mistake, not the user's problem.
  await setOpened(world, [
    openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 'default'),
    openedRecord(world.clientRoot, root, 'src/New.cs', 'add', 20)
  ])
  const inDefault = await checkSlice(world, 'S01')
  assert.equal(inDefault.ok, false)
  assert.equal(inDefault.sendBack, true)
  assert.match(inDefault.text, /开在 default CL 里/)

  // A file opened in somebody else's numbered changelist stops and asks the user.
  await setOpened(world, [
    openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 99),
    openedRecord(world.clientRoot, root, 'src/New.cs', 'add', 20)
  ])
  const foreign = await checkSlice(world, 'S01')
  assert.equal(foreign.ok, false)
  assert.equal(foreign.needsUser, true)
  assert.match(foreign.text, /已经在 CL 99 里/)

  // A scene or asset file never belongs in a code change, even when the code files are opened right.
  await setOpened(world, [
    openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 20),
    openedRecord(world.clientRoot, root, 'src/New.cs', 'add', 20)
  ])
  await writeFileIn(root, 'src/Hero.prefab', 'prefab second version\n')
  const withAsset = await checkSlice(world, 'S01')
  assert.equal(withAsset.ok, false)
  assert.match(withAsset.text, /改了非代码文件/)
  await writeFileIn(root, 'src/Hero.prefab', 'prefab first version\n')

  // Everything opened in the module changelist: the check passes, with a reminder about the missing .meta.
  await setOpened(world, [
    openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 20),
    openedRecord(world.clientRoot, root, 'src/New.cs', 'add', 20)
  ])
  const passed = await checkSlice(world, 'S01')
  assert.equal(passed.ok, true, passed.text)
  assert.match(passed.text, /还没有 \.meta/)
  const moduleAfterCheck = await readModule(moduleDir)
  assert.deepEqual(moduleAfterCheck.cls.main.files['src/Hero.cs'], ['S01'])
  assert.deepEqual(moduleAfterCheck.cls.main.files['src/New.cs'], ['S01'])

  // The report refreshes the changelist description without leaking internal numbers.
  const reported = await reviewAndReport(world, 'S01')
  assert.match(reported.text, /模块 CL 20 的说明已经更新/)
  const afterReport = await p4.read()
  const description = afterReport.changes['20'].description.join('\n')
  assert.ok(description.includes('目标：把流程做出来'))
  assert.ok(description.includes('- 状态文件：状态的读写和生成'))
  assert.equal(/\bS0\d\b/.test(description), false)
  const moduleAfterReport = await readModule(moduleDir)
  assert.equal(moduleAfterReport.cls.main.description, description)
  // The missing .meta is not a failure, but the report has to tell the user to let Unity make it.
  const reportText = await readFile(join(moduleDir, 'S01', 'report.md'), 'utf8')
  const needsUser = reportText.slice(reportText.indexOf('## 附：Tasker 说需要你处理的场景或资产'))
  assert.ok(needsUser.includes('还没有 .meta'))
  assert.ok(reportText.includes('模块 CL：20'))

  // The next Slice reuses the pending changelist instead of opening a second one.
  const callsBeforeReuse = (await p4.read()).calls.length
  const second = await openSlice(world, 'S02')
  assert.equal(second.confirmed.moduleCl, 20)
  const reused = await p4.read()
  assert.equal(reused.nextChange, 21)
  assert.equal(reused.changes['21'], undefined)
  // Reusing a changelist only reads it: no new changelist and no description write happens here.
  const reuseCalls = reused.calls.slice(callsBeforeReuse).map((call) => call.join(' '))
  assert.equal(reuseCalls.some((call) => call.includes('change -i')), false)
  assert.equal(reuseCalls.some((call) => call.includes('change -o 20')), true)

  // A description edited by hand in P4V is never overwritten: the draft goes to a file instead.
  await patchChange(world, 20, { description: ['这是我在 P4V 里手写的说明'] })
  await writeFileIn(root, 'src/Extra.cs', 'public class Extra { public int n; }\n')
  await setOpened(world, [
    openedRecord(world.clientRoot, root, 'src/Extra.cs', 'edit', 20)
  ])
  await writeDelivery(resultPathOf(world, 'S02'), { filesTouched: ['src/Extra.cs'] })
  const secondCheck = await checkSlice(world, 'S02')
  assert.equal(secondCheck.ok, true, secondCheck.text)
  const secondReport = await reviewAndReport(world, 'S02')
  assert.match(secondReport.text, /说明被改过，没有覆盖/)
  const edited = await p4.read()
  assert.deepEqual(edited.changes['20'].description, ['这是我在 P4V 里手写的说明'])
  const draftPath = join(moduleDir, 'main-cl-description.md')
  const draft = await readFile(draftPath, 'utf8')
  assert.ok(draft.includes('目标：把流程做出来'))
  assert.ok(draft.includes('- 流程动作：从设计到验收的动作'))

  // A submitted changelist is replaced by a new one for the next Slice.
  await patchChange(world, 20, { status: 'submitted' })
  const third = await openSlice(world, 'S03')
  assert.equal(third.confirmed.moduleCl, 21)
  const moduleAfterThird = await readModule(moduleDir)
  assert.equal(moduleAfterThird.cls.main.number, 21)
  assert.deepEqual(moduleAfterThird.cls.main.previous, [20])
  const replaced = await p4.read()
  assert.equal(replaced.changes['21'].status, 'pending')
})

test('submitted reminds about a pending module changelist and treats a submitted one as done', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, p4 } = world
  await openSlice(world, 'S01')
  const current = await readModule(moduleDir)
  // Two slices finished outside the module in the same workspace: no check of their own, and none of the
  // marks the normal flow leaves behind either. The second one sees the changelist after it changed.
  const outside = {
    status: 'accepted',
    checks: [],
    snapshots: null,
    report: null,
    design: null,
    acceptQuote: '在插件之外做完',
    acceptedAt: '2026-02-03T04:05:06.000Z'
  }
  current.slices = current.slices.map((slice) => (
    slice.id === 'S01' || slice.id === 'S02' ? { ...slice, ...outside } : slice
  ))
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  await ensureSnapshotRepo(snapshotDir(moduleDir, 'main'))

  const first = await world.tool.execute({
    action: 'submitted', moduleDir, sliceId: 'S01', userQuote: '我提交了'
  }, EXEC)
  assert.equal(first.ok, true, first.text)
  assert.equal(first.warnings.some((line) => line.includes('模块 CL 20 还没提交')), true)

  await patchChange(world, 20, { status: 'submitted' })
  const second = await world.tool.execute({
    action: 'submitted', moduleDir, sliceId: 'S02', userQuote: '我提交了'
  }, EXEC)
  assert.equal(second.ok, true, second.text)
  assert.equal(second.warnings.some((line) => line.includes('还没提交')), false)
  assert.equal((await p4.read()).changes['20'].status, 'submitted')
})

test('a module with a git and a P4 workspace gives every slice its own workspace', async (t) => {
  const dir = await tempDir(t, 'slice-multi-ws-')
  const repo = await initGitRepo(join(dir, 'engine'))
  await writeFileIn(repo, 'Runtime/Engine.cpp', 'int main() { return 0; }\n')
  await commitAll(repo, '初始提交')
  const clientRoot = join(dir, 'client')
  const root = join(clientRoot, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { }\n')
  const moduleDir = join(dir, 'module')
  const p4 = await fakeP4State(dir, baseP4State(clientRoot))
  const board = makeAgentTeams()
  const tool = makeTool({ teams: board.teams, tools: makeTools(), p4: p4.override })
  const created = await tool.execute({
    action: 'init',
    moduleDir,
    title: '两个工作区的模块',
    goal: '引擎用 git，项目用 P4',
    workspaces: [
      { name: 'engine', vcs: 'git', root: repo, build: [], tests: [] },
      { name: 'project', vcs: 'p4', root, build: [], tests: [] }
    ]
  }, EXEC)
  assert.equal(created.ok, true, created.text)
  const slices = [
    {
      id: 'S01', title: '引擎改动', delivers: '引擎里的改动', acceptance: ['能编译'],
      dependsOn: [], size: 'medium', focus: 'engine-runtime', workspace: 'engine'
    },
    {
      id: 'S02', title: '项目改动', delivers: '项目里的改动', acceptance: ['能跑'],
      dependsOn: [], size: 'medium', focus: 'plugin-dev', workspace: 'project'
    }
  ]
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)

  const world = { tool, moduleDir, teams: board.teams, p4 }
  const engine = await openSlice(world, 'S01', { scope: ['Runtime/'] })
  assert.equal(engine.confirmed.moduleCl, null)
  const engineBook = await readFile(engine.confirmed.taskBookPath, 'utf8')
  assert.equal(engineBook.includes('## P4 规则'), false)
  assert.equal(engineBook.includes('模块 CL'), false)
  // The Designer of a git Slice is not told about P4 at all.
  const engineDesign = await readFile(engine.started.taskBookPath, 'utf8')
  assert.equal(engineDesign.includes('在 P4 工作区'), false)

  const project = await openSlice(world, 'S02')
  assert.equal(project.confirmed.moduleCl, 20)
  const projectBook = await readFile(project.confirmed.taskBookPath, 'utf8')
  assert.ok(projectBook.includes('## P4 规则'))
  // The Designer of a P4 Slice is told which extensions the scope may name.
  const projectDesign = await readFile(project.started.taskBookPath, 'utf8')
  assert.ok(projectDesign.includes('这个 Slice 在 P4 工作区'))
  assert.ok(projectDesign.includes('.cs'))

  // Only the P4 workspace has a changelist; the status summary names it.
  const module = await readModule(moduleDir)
  assert.equal(module.cls.main, undefined)
  assert.equal(module.cls.project.number, 20)
  const status = await tool.execute({ action: 'status', moduleDir }, EXEC)
  assert.equal(status.ok, true)
  assert.match(status.text, /模块 CL（project）：20/)

  // Each Slice keeps the snapshots of its own workspace.
  const engineSnapshot = await readModule(moduleDir)
  assert.equal(engineSnapshot.slices[0].workspace, 'engine')
  assert.equal(engineSnapshot.slices[1].workspace, 'project')
  const engineDir = snapshotDir(moduleDir, 'engine')
  const projectDir = snapshotDir(moduleDir, 'project')
  assert.equal((await stat(engineDir)).isDirectory(), true)
  assert.equal((await stat(projectDir)).isDirectory(), true)
})
test('a file opened in another changelist stops the check without moving the Slice on', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  const claimed = world.teams.getTask(EXEC.agent, implTaskId)
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs'] })
  await setOpened(world, [openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 99)])
  const before = await readModule(moduleDir)

  // The file belongs to somebody else's numbered changelist: the check has to stop and ask the user.
  const stopped = await checkSlice(world, 'S01')
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  assert.equal(stopped.sendBack, undefined)
  assert.match(stopped.text, /已经在 CL 99 里/)

  // The Slice keeps the status it entered the check with; the run is not a pass and owns nothing.
  const after = await readModule(moduleDir)
  const slice = after.slices.find((item) => item.id === 'S01')
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks.at(-1).passed, false)
  assert.deepEqual(after.cls.main.files, {})
  assert.equal(usageOf(slice, 'S01').dispatches, usageOf(before.slices.find((item) => item.id === 'S01'), 'S01').dispatches)
  const checkRecord = JSON.parse(await readFile(slice.checks.at(-1).checkFile, 'utf8'))
  assert.equal(checkRecord.passed, false)

  // The implementation task is neither completed nor reopened, and the next step stays closed.
  const task = world.teams.getTask(EXEC.agent, implTaskId)
  assert.equal(task.status, claimed.status)
  assert.equal(task.revision, claimed.revision)
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir, sliceId: 'S01' }, EXEC),
    /安排审查只用于检查通过的 Slice/
  )
})

test('a stop with other failures at the same time still asks the user first', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  const claimed = world.teams.getTask(EXEC.agent, implTaskId)
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeFileIn(root, 'src/Hero.prefab', 'prefab second version\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs', 'src/Hero.prefab'] })
  await setOpened(world, [
    openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 99),
    openedRecord(world.clientRoot, root, 'src/Hero.prefab', 'edit', 20)
  ])
  const before = await readModule(moduleDir)

  const mixed = await checkSlice(world, 'S01')
  assert.equal(mixed.ok, false)
  assert.equal(mixed.needsUser, true)
  assert.equal(mixed.sendBack, undefined)
  assert.match(mixed.text, /已经在 CL 99 里/)
  // The failures of the same run come along instead of being swallowed by the stop.
  assert.match(mixed.text, /改了非代码文件 src\/Hero\.prefab/)

  const after = await readModule(moduleDir)
  const slice = after.slices.find((item) => item.id === 'S01')
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks.at(-1).passed, false)
  assert.deepEqual(after.cls.main.files, {})
  assert.equal(usageOf(slice, 'S01').dispatches, usageOf(before.slices.find((item) => item.id === 'S01'), 'S01').dispatches)
  assert.deepEqual(after.stops ?? [], [])
  const task = world.teams.getTask(EXEC.agent, implTaskId)
  assert.equal(task.status, claimed.status)
  assert.equal(task.revision, claimed.revision)
})

test('a changelist the server cannot be asked about is not recorded as submitted', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs'] })
  await setOpened(world, [openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 20)])
  const checked = await checkSlice(world, 'S01')
  assert.equal(checked.ok, true, checked.text)
  await reviewAndReport(world, 'S01')
  const accepted = await world.tool.execute({
    action: 'accept', moduleDir, sliceId: 'S01', userQuote: '可以'
  }, EXEC)
  assert.equal(accepted.ok, true, accepted.text)

  // A second accepted Slice, so a run with `all` has more than one item to look at. It was finished
  // outside the module: no check and none of the marks the normal flow leaves behind.
  const withSecond = await readModule(moduleDir)
  withSecond.slices = withSecond.slices.map((slice) => (
    slice.id === 'S02'
      ? {
          ...slice,
          status: 'accepted',
          checks: [],
          snapshots: null,
          report: null,
          design: null,
          acceptQuote: '在插件之外做完',
          acceptedAt: '2026-02-03T04:05:06.000Z'
        }
      : slice
  ))
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(withSecond, null, 2)}\n`, 'utf8')

  const gitDir = snapshotDir(moduleDir, 'main')
  const refsBefore = await refNames(gitDir, 'S01')
  assert.ok(refsBefore.length > 0, '这个 Slice 应该留下快照引用')

  // The server cannot be reached: the changelist state is unknown, so nothing may be recorded.
  await patchState(world, { changeError: 'Connect to server failed; check $P4PORT.' })
  const offline = await world.tool.execute({
    action: 'submitted', moduleDir, sliceId: 'S01', userQuote: '我提交了'
  }, EXEC)
  assert.equal(offline.ok, false)
  assert.equal(offline.needsUser, true)
  assert.match(offline.reason, /模块 CL 20 没查成/)
  assert.equal(offline.warnings.some((line) => line.includes('没查成')), false)
  let stored = await readModule(moduleDir)
  assert.equal(stored.slices.find((slice) => slice.id === 'S01').status, 'accepted')
  assert.deepEqual(await refNames(gitDir, 'S01'), refsBefore)

  // A rejected login is the same thing: the changelist state is unknown, not submitted.
  await patchState(world, { changeError: 'Perforce password (P4PASSWD) invalid or unset.' })
  const login = await world.tool.execute({ action: 'submitted', moduleDir, all: true, userQuote: '我提交了' }, EXEC)
  assert.equal(login.ok, false)
  assert.equal(login.needsUser, true)
  // Both accepted Slices are reported, and neither is touched.
  assert.equal((login.reason.match(/模块 CL 20 没查成/g) ?? []).length, 2)
  stored = await readModule(moduleDir)
  assert.deepEqual(
    stored.slices.filter((slice) => slice.status === 'accepted').map((slice) => slice.id),
    ['S01', 'S02']
  )
  assert.deepEqual(await refNames(gitDir, 'S01'), refsBefore)

  // Once the changelist can be read again, the same call records the submission.
  await patchState(world, { changeError: undefined })
  await patchChange(world, 20, { status: 'submitted' })
  const done = await world.tool.execute({ action: 'submitted', moduleDir, all: true, userQuote: '我提交了' }, EXEC)
  assert.equal(done.ok, true, done.text)
  stored = await readModule(moduleDir)
  assert.deepEqual(stored.slices.map((slice) => slice.status), ['submitted', 'submitted', 'planned'])
  assert.deepEqual(await refNames(gitDir, 'S01'), [])
})

test('a changelist another session is still creating is not created a second time', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, p4 } = world
  await prepareDesign(world, 'S01')

  // Another session claimed the creation and is between the claim and its write-back.
  const claimed = await readModule(moduleDir)
  claimed.cls = { main: { creating: { token: 'other-session', sliceId: 'S01', at: '2026-02-03T04:00:00.000Z' } } }
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(claimed, null, 2)}\n`, 'utf8')
  const callsBefore = (await p4.read()).calls.length

  const refused = await world.tool.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC).then(() => null, (error) => error)
  assert.ok(refused !== null, '另一个会话正在建 CL 时应当停下')
  assert.match(String(refused.message), /另一个会话正在给工作区 main 建模块 CL/)
  assert.match(String(refused.message), /建模块 CL（Slice /)
  const quiet = await p4.read()
  assert.equal(quiet.nextChange, 20)
  assert.equal(quiet.calls.slice(callsBefore).some((call) => call.includes('change -i')), false)

  // A claim left behind by a session that is gone ages out instead of blocking the module forever.
  const aged = await readModule(moduleDir)
  aged.cls.main.creating.at = '2000-01-01T00:00:00.000Z'
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(aged, null, 2)}\n`, 'utf8')
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.equal(confirmed.moduleCl, 20)
  const stored = await readModule(moduleDir)
  assert.equal(stored.cls.main.number, 20)
  assert.equal(stored.cls.main.creating, undefined)
  assert.equal((await p4.read()).nextChange, 21)
})

test('a changelist whose number could not be written down comes back with the number', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir } = world
  // The wrapper breaks the module document right after the server created the changelist, which is
  // the one window where the number exists only inside the process that is about to fail.
  const wrapperDir = join(world.dir, 'wrapper')
  await mkdir(wrapperDir, { recursive: true })
  const wrapper = join(wrapperDir, 'p4-broken.mjs')
  await writeFile(wrapper, [
    "import { spawn, spawnSync } from 'node:child_process'",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    "const creating = args.includes('change') && args.includes('-i')",
    'const result = spawnSync(process.execPath, [process.env.FAKE_P4_SCRIPT, ...args], {',
    "  input: creating ? readFileSync(0, 'utf8') : '',",
    '  env: process.env,',
    "  encoding: 'utf8'",
    '})',
    "process.stdout.write(result.stdout ?? '')",
    "process.stderr.write(result.stderr ?? '')",
    "if (creating) writeFileSync(process.env.BROKEN_MODULE, '{ 写坏的 module.json')",
    'process.exit(result.status ?? 1)',
    ''
  ].join('\n'), 'utf8')
  const broken = makeTool({
    teams: world.teams,
    tools: world.tools,
    p4: {
      bin: process.execPath,
      prefixArgs: [wrapper],
      env: {
        FAKE_P4_STATE: world.p4.statePath,
        FAKE_P4_SCRIPT: FAKE_P4_SCRIPT,
        BROKEN_MODULE: join(moduleDir, 'module.json')
      }
    }
  })
  await prepareDesign({ ...world, tool: broken }, 'S01')

  const failed = await broken.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC).then(() => null, (error) => error)
  assert.ok(failed !== null, '写回失败时不能悄悄过去')
  // The message carries the number that only exists on the server, plus a way back.
  assert.match(String(failed.message), /P4 里已经建出模块 CL 20/)
  assert.match(String(failed.message), /module\.json/)
  assert.match(String(failed.message), /删掉/)
  // The write-back really failed, and exactly one changelist was created on the server.
  await assert.rejects(() => readModule(moduleDir), /不是合法 JSON/)
  const state = await world.p4.read()
  assert.equal(state.nextChange, 21)
  assert.equal(state.changes['20'].status, 'pending')
  assert.deepEqual(state.changes['20'].files, [])
})

test('two sessions starting the first changelist at the same time open one only', async (t) => {
  const world = await setupP4World(t, {
    slices: [
      {
        id: 'S01', title: '状态文件', delivers: '状态的读写', acceptance: ['读写一致'],
        dependsOn: [], size: 'medium', focus: 'plugin-dev', workspace: 'main'
      },
      {
        id: 'S02', title: '流程动作', delivers: '从设计到验收的动作', acceptance: ['能走完一个 Slice'],
        dependsOn: [], size: 'medium', focus: 'plugin-dev', workspace: 'main'
      }
    ]
  })
  await prepareDesign(world, 'S01')
  await prepareDesign(world, 'S02')
  // The snapshot store is made once up front, so this test only exercises the changelist race.
  await ensureSnapshotRepo(snapshotDir(world.moduleDir, 'main'))

  // Two sessions confirm their design at the same time; the first one has to open the changelist.
  const outcomes = await Promise.allSettled([
    world.tool.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
    }, EXEC),
    world.tool.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S02', userQuote: '按设计做'
    }, EXEC)
  ])
  const state = await world.p4.read()
  assert.equal(state.nextChange, 21, '只能建一个 CL')
  assert.deepEqual(Object.keys(state.changes).sort(), ['20', 'default'])
  const fulfilled = outcomes.filter((item) => item.status === 'fulfilled')
  assert.ok(fulfilled.length >= 1, '至少一个会话要成功')
  for (const item of fulfilled) assert.equal(item.value.moduleCl, 20)
  for (const item of outcomes.filter((entry) => entry.status === 'rejected')) {
    assert.match(String(item.reason?.message ?? item.reason), /另一个会话|别的会话刚改过这个模块/)
  }
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.cls.main.number, 20)
  assert.equal(stored.cls.main.creating, undefined)
})

/** Read the fake P4 server's own ledger of creation requests. */
async function readCreateLedger(statePath) {
  let text = ''
  try {
    text = await readFile(`${statePath}.creates`, 'utf8')
  } catch {
    return []
  }
  return text.split(String.fromCharCode(10)).filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

/** Change one stored Slice the way an earlier action would have left it. */
async function patchSlice(moduleDir, sliceId, change) {
  const stored = await readModule(moduleDir)
  const slice = stored.slices.find((item) => item.id === sliceId)
  change(slice, stored)
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
}

/** Poll a condition until it holds; another task is doing the work, so there is nothing to await. */
async function waitUntil(predicate, label) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等不到：${label}`)
}

/**
 * A P4 command line wrapper that replaces the `change -i` call of one session.
 * @param world - the P4 world
 * @param name - file name of the wrapper
 * @param creatingLines - statements to run instead of the create call
 * @param extraEnv - extra environment for the wrapper
 * @returns a P4 override for `makeTool`
 */
async function writeP4Wrapper(world, name, creatingLines, extraEnv = {}) {
  const dir = join(world.dir, 'wrappers')
  await mkdir(dir, { recursive: true })
  const wrapper = join(dir, `${name}.mjs`)
  await writeFile(wrapper, [
    "import { spawn, spawnSync } from 'node:child_process'",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    "const creating = args.includes('change') && args.includes('-i')",
    'if (creating) {',
    ...creatingLines,
    '}',
    "const result = spawnSync(process.execPath, [process.env.FAKE_P4_SCRIPT, ...args], {",
    "  input: creating ? readFileSync(0, 'utf8') : '',",
    '  env: process.env,',
    "  encoding: 'utf8'",
    '})',
    "process.stdout.write(result.stdout ?? '')",
    "process.stderr.write(result.stderr ?? '')",
    'process.exit(result.status ?? 1)',
    ''
  ].join('\n'), 'utf8')
  return {
    bin: process.execPath,
    prefixArgs: [wrapper],
    env: { ...extraEnv, FAKE_P4_STATE: world.p4.statePath, FAKE_P4_SCRIPT: FAKE_P4_SCRIPT }
  }
}

test('a foreign changelist stop does not inherit the reason of an earlier stop', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs'] })
  await setOpened(world, [openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 99)])

  // The Slice is still parked on an earlier scope stop, and this part has no dispatch left.
  await patchSlice(moduleDir, 'S01', (slice, stored) => {
    slice.status = 'blocked'
    slice.blockedReason = { kind: 'scope', detail: '需要改范围外的文件', fromStatus: 'reviewing' }
    slice.usage = { 'S01': { dispatches: 10, fixRounds: 0 } }
    stored.stops = [{
      sliceId: 'S01',
      at: '2026-02-03T04:00:00.000Z',
      kind: 'scope',
      detail: '需要改范围外的文件',
      fromStatus: 'reviewing',
      resolvedAt: null,
      resolution: null
    }]
  })

  const stopped = await checkSlice(world, 'S01')
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  assert.match(stopped.text, /已经在 CL 99 里/)
  const after = await readModule(moduleDir)
  const slice = after.slices.find((item) => item.id === 'S01')
  // A stop hands the decision to the user: the status is the one the block stood for, and the reason
  // of the earlier stop is dropped instead of staying next to a running status.
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.blockedReason, null)
  assert.equal(slice.checks.at(-1).passed, false)
  // The exhausted budget did not turn the stop into a budget stop, so no stop record was added.
  assert.equal((after.stops ?? []).length, 1)
  assert.equal(after.stops[0].resolvedAt, null)

  // A later scope-add reads no stale reason: the Slice stays in the implementation step.
  const added = await world.tool.execute({
    action: 'scope-add', moduleDir, sliceId: 'S01', paths: ['tools/'], reason: '用户同意把工具目录也补进来'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  const final = await readModule(moduleDir)
  assert.equal(final.slices[0].status, 'implementing')
  assert.equal(final.slices[0].blockedReason, null)
})

test('an empty code extension list stops slice-start before a Designer is dispatched', async (t) => {
  const world = await setupP4World(t, { config: { ...CONFIG, p4CodeExtensions: [] } })
  const { moduleDir } = world
  const before = await readModule(moduleDir)
  const tasksBefore = world.teams.listTasks().length

  const started = await world.tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, false)
  assert.equal(started.needsUser, true)
  assert.match(started.reason, /代码扩展名是空列表/)

  // No dispatch, no task, no task book and no state write: the module is untouched.
  const after = await readModule(moduleDir)
  assert.equal(after.revision, before.revision)
  assert.equal(after.slices[0].status, 'planned')
  assert.equal(after.slices[0].dispatches, before.slices[0].dispatches)
  assert.deepEqual(after.slices[0].usage ?? {}, before.slices[0].usage ?? {})
  assert.equal(world.teams.listTasks().length, tasksBefore)
  await assert.rejects(
    () => stat(join(moduleDir, 'S01', 'tasks', 'S01-design.md')),
    /ENOENT/
  )
  // The status action still describes the Slice as not started, so no half step is left behind.
  const status = await world.tool.execute({ action: 'status', moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.ok(String(status.text).includes('S01'), String(status.text))
})

test('a claim taken over after the timeout cannot write its changelist number', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir } = world
  // Session A claims the create and then sits inside `change -i` until the claim has aged out.
  const blockDir = join(world.dir, 'blocked-create')
  await mkdir(blockDir, { recursive: true })
  const released = join(blockDir, 'other-session-done')
  const sessionA = makeTool({
    teams: world.teams,
    tools: world.tools,
    p4: await writeP4Wrapper(world, 'p4-slow-create', [
      '  const sleeper = new Int32Array(new SharedArrayBuffer(4))',
      '  for (;;) {',
      '    try { readFileSync(process.env.OTHER_SESSION_DONE); break } catch { Atomics.wait(sleeper, 0, 0, 10) }',
      '  }'
    ], { OTHER_SESSION_DONE: released }),
    now: () => '2026-02-03T04:00:00.000Z'
  })
  await prepareDesign({ ...world, tool: sessionA }, 'S01')
  const attemptA = sessionA.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC).then((value) => ({ value }), (error) => ({ error }))
  await waitUntil(async () => {
    const stored = await readModule(moduleDir)
    return stored.cls?.main?.creating !== undefined
  }, '会话 A 写下建 CL 的占位')

  // Session B starts 16 minutes later, sees the claim of a session that cannot still be working,
  // takes it over, creates CL 20 and records it.
  const sessionB = makeTool({
    teams: world.teams, tools: world.tools, p4: world.p4.override, now: () => '2026-02-03T04:16:30.000Z'
  })
  const confirmedB = await sessionB.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmedB.ok, true, confirmedB.text ?? confirmedB.reason)
  assert.equal(confirmedB.moduleCl, 20)

  // Session A finishes its create with CL 21 and tries to write it down: it must not push its own
  // number over the one the session that took over already registered.
  await writeFile(released, 'done\n', 'utf8')
  const a = await attemptA
  assert.equal(a.value, undefined, '过了超时才建出的号不能悄悄写进模块')
  const message = String(a.error?.message ?? a.error)
  assert.match(message, /P4 里已经建出模块 CL 21/)
  assert.match(message, /模块文件现在记的是模块 CL 20/)
  assert.match(message, /module\.json/)

  const stored = await readModule(moduleDir)
  assert.equal(stored.cls.main.number, 20)
  assert.equal(stored.cls.main.creating, undefined)
  assert.equal((stored.cls.main.previous ?? []).includes(21), false)
})

test('a changelist that could not be created gives its claim back', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir } = world
  const p4 = await writeP4Wrapper(world, 'p4-create-fails', [
    "  process.stderr.write('Connect to server failed; check P4PORT.\\n')",
    '  process.exit(1)'
  ])
  const broken = makeTool({ teams: world.teams, tools: world.tools, p4 })
  await prepareDesign({ ...world, tool: broken }, 'S01')

  const failed = await broken.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC).then(() => null, (error) => error)
  assert.ok(failed !== null, '建 CL 失败时不能悄悄过去')
  assert.match(String(failed.message), /建模块 CL 失败/)
  assert.match(String(failed.message), /Connect to server failed/)
  // The claim was really gone, so the message does not have to talk about a leftover marker.
  assert.equal(String(failed.message).includes('没清掉'), false)
  const stored = await readModule(moduleDir)
  assert.equal(stored.cls?.main?.creating, undefined)

  // A later attempt starts over at once instead of waiting for the claim to age out.
  const retried = await world.tool.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(retried.ok, true, retried.text ?? retried.reason)
  assert.equal(retried.moduleCl, 20)
})

test('a claim that cannot be released is named with its token and a way back', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir } = world
  // The create fails, and the module document is left unreadable, so the claim cannot be cleared.
  const p4 = await writeP4Wrapper(world, 'p4-create-breaks-module', [
    "  writeFileSync(process.env.BROKEN_MODULE, '{ 写坏的 module.json')",
    "  process.stderr.write('Connect to server failed; check P4PORT.\\n')",
    '  process.exit(1)'
  ], { BROKEN_MODULE: join(moduleDir, 'module.json') })
  const broken = makeTool({ teams: world.teams, tools: world.tools, p4 })
  await prepareDesign({ ...world, tool: broken }, 'S01')

  const failed = await broken.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC).then(() => null, (error) => error)
  assert.ok(failed !== null, '建 CL 失败时不能悄悄过去')
  const message = String(failed.message)
  // The server error survives, and the marker that is still there is named with token and a way out.
  assert.match(message, /Connect to server failed/)
  assert.match(message, /没清掉/)
  assert.match(message, /creating/)
  assert.match(message, /token /)
  assert.match(message, /删掉/)
  await assert.rejects(() => readModule(moduleDir), /不是合法 JSON/)
})

test('the report keeps the plugin findings apart from what the Tasker declared', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  // A new code file whose .meta Unity has not written yet, plus a scene the Tasker cannot handle.
  await writeFileIn(root, 'src/Fresh.cs', 'public class Fresh { }\n')
  await writeDelivery(resultPathOf(world, 'S01'), {
    filesTouched: ['src/Fresh.cs'],
    assetRequests: [{ paths: ['src/Battle.unity'], reason: '场景里要放新挂点' }]
  })
  await setOpened(world, [openedRecord(world.clientRoot, root, 'src/Fresh.cs', 'add', 20)])
  const checked = await checkSlice(world, 'S01')
  assert.equal(checked.ok, true, checked.text)
  await reviewAndReport(world, 'S01')

  const markdown = await readFile(join(moduleDir, 'S01', 'report.md'), 'utf8')
  const declaredStart = markdown.indexOf('## 附：Tasker 说需要你处理的场景或资产')
  const foundStart = markdown.indexOf('## 附：插件检查发现的问题')
  const includeStart = markdown.indexOf('## 附：Tasker 申报的 include 例外')
  assert.ok(declaredStart >= 0 && foundStart > declaredStart && includeStart > foundStart, markdown)
  // What the Tasker asked for stays a claim of the Tasker, and no plugin finding sits under it.
  const declared = markdown.slice(declaredStart, foundStart)
  assert.ok(declared.includes('以下内容由 Tasker 申报，插件没有核实'), declared)
  assert.ok(declared.includes('src/Battle.unity'), declared)
  assert.equal(declared.includes('.meta'), false, declared)
  // What the plugin found is its own evidence from the check, not something the Tasker declared.
  const found = markdown.slice(foundStart, includeStart)
  assert.ok(found.includes('不是 Tasker 申报'), found)
  assert.ok(found.includes('第 1 次检查'), found)
  assert.ok(found.includes('src/Fresh.cs 还没有 .meta'), found)
})

test('two real processes cannot both claim the right to create the module changelist', async (t) => {
  const world = await setupP4World(t)
  await prepareDesign(world, 'S01')
  // Creating the changelist takes a moment, so the claim of the session that got it stays visible to
  // the other one instead of being overwritten by the number it records afterwards.
  await patchState(world, { createDelayMs: 1200 })
  // Nothing holds a lock for them: both processes load, announce themselves and then run the whole
  // action at the same moment. The claim has to be decided by the module lock alone.
  const gate = await twoProcessGate(world.dir)
  const boardState = join(world.dir, 'board.json')
  const args = ['design-confirm', world.moduleDir, 'S01', '', world.p4.statePath, gate.gateFile]
  const first = runFixture(ACTION_FIXTURE, args, { env: { BOARD_STATE: boardState } })
  const second = runFixture(ACTION_FIXTURE, args, { env: { BOARD_STATE: boardState } })
  await gate.open()
  const outcomes = (await Promise.all([first, second])).map((item) => item.value)
  assert.ok(outcomes.every((item) => item !== null), JSON.stringify(outcomes))
  const winners = outcomes.filter((item) => item.ok === true)
  const losers = outcomes.filter((item) => item.ok === false)
  assert.equal(winners.length, 1, `不该两个进程都拿到创建权：${JSON.stringify(outcomes)}`)
  assert.equal(losers.length, 1)
  // The losing session is stopped before it creates a changelist of its own. Which of the two
  // refusal paths it takes depends on what it sees first — the other session's claim, or the module
  // revision that moved under it — and both are legitimate, so the check is on the server, not on the
  // wording of the loser.
  assert.match(String(losers[0].reason ?? losers[0].error ?? ''), /建模块 CL|创建权|别的会话刚改过这个模块|另一个会话/, JSON.stringify(outcomes))

  // One changelist was created on the server, and the module records that one number only. The fake
  // server keeps its own ledger of creation requests, so "only one" is not a reading of the state file
  // that the last writer could have overwritten.
  const creates = await readCreateLedger(world.p4.statePath)
  assert.equal(creates.filter((item) => item.requested === true).length, 1, JSON.stringify(creates))
  assert.equal(creates.filter((item) => Number.isInteger(item.created)).length, 1, JSON.stringify(creates))
  const state = await world.p4.read()
  assert.equal(state.nextChange, 21)
  assert.equal(state.changes['20']?.status, 'pending')
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.cls.main.number, 20)
  assert.equal('creating' in stored.cls.main, false)
  assert.equal(stored.slices[0].status, 'implementing')
})

test('a P4 submission with a mismatched check record is not recorded as submitted', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs'] })
  await setOpened(world, [openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 20)])
  const checked = await checkSlice(world, 'S01')
  assert.equal(checked.ok, true, checked.text)
  await reviewAndReport(world, 'S01')
  const accepted = await world.tool.execute({ action: 'accept', moduleDir, sliceId: 'S01', userQuote: '可以' }, EXEC)
  assert.equal(accepted.ok, true, accepted.text)

  const gitDir = snapshotDir(moduleDir, 'main')
  const refsBefore = await refNames(gitDir, 'S01')
  // The record the module points at stops belonging to this run. The changelist could still be read,
  // so a submission that only asked P4 would have recorded this Slice as submitted.
  const stored = await readModule(moduleDir)
  const check = stored.slices.find((slice) => slice.id === 'S01').checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  await writeFile(check.checkFile, `${JSON.stringify({ ...record, runId: 'another-run' }, null, 2)}\n`, 'utf8')

  const error = await world.tool.execute({ action: 'submitted', moduleDir, sliceId: 'S01', userQuote: '我提交了' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '记录对不上时不能记成已提交')
  assert.match(String(error.message), /不是同一次运行/)
  // Nothing moved: the Slice is still accepted and its snapshot refs are still there.
  const after = await readModule(moduleDir)
  assert.equal(after.slices.find((slice) => slice.id === 'S01').status, 'accepted')
  assert.deepEqual(await refNames(gitDir, 'S01'), refsBefore)
})

test('a P4 slice whose check slot was destroyed is not submitted on its changelist alone', async (t) => {
  const world = await setupP4World(t)
  const { moduleDir, root } = world
  await openSlice(world, 'S01')
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeDelivery(resultPathOf(world, 'S01'), { filesTouched: ['src/Hero.cs'] })
  await setOpened(world, [openedRecord(world.clientRoot, root, 'src/Hero.cs', 'edit', 20)])
  const checked = await checkSlice(world, 'S01')
  assert.equal(checked.ok, true, checked.text)
  await reviewAndReport(world, 'S01')
  const accepted = await world.tool.execute({ action: 'accept', moduleDir, sliceId: 'S01', userQuote: '可以' }, EXEC)
  assert.equal(accepted.ok, true, accepted.text)

  const gitDir = snapshotDir(moduleDir, 'main')
  const refsBefore = await refNames(gitDir, 'S01')
  assert.ok(refsBefore.length > 0, '这个 Slice 应该留下快照引用')
  // The changelist is readable and already submitted, so a submission that only asked P4 would record
  // this Slice as done. The check slot is what makes the difference.
  await patchChange(world, 20, { status: 'submitted' })
  for (const broken of [[null], { 1: null }]) {
    const stored = await readModule(moduleDir)
    stored.slices = stored.slices.map((slice) => (slice.id === 'S01' ? { ...slice, checks: broken } : slice))
    await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
    const submitted = await world.tool.execute({
      action: 'submitted', moduleDir, sliceId: 'S01', userQuote: '我提交了'
    }, EXEC)
    assert.equal(submitted.ok, false, JSON.stringify(broken))
    assert.match(String(submitted.text), /不能当作没有检查/, JSON.stringify(broken))
    const after = await readModule(moduleDir)
    assert.equal(after.slices.find((slice) => slice.id === 'S01').status, 'accepted', JSON.stringify(broken))
    assert.deepEqual(await refNames(gitDir, 'S01'), refsBefore, JSON.stringify(broken))
  }
})
