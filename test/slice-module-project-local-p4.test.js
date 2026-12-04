/**
 * A P4 workspace may hold its module inside the project as well, at `<workspace root>/AIOut/<module>`.
 *
 * P4 has no ignore file, so the protection has two layers: a private snapshot that keeps the module
 * folder out by name, and a read of `p4 opened` - a module path open in any pending changelist would be
 * submitted with the product, and a changelist that cannot be read must stop the action instead of
 * being read as "nothing is open". Everything here runs against the fake P4 command line, so no test
 * needs a P4 server.
 */

import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import { toSlash } from '../lib/slice-module/fs-utils.js'
import { productIsolationProblem } from '../lib/slice-module/module-layout.js'
import {
  ensureSnapshotRepo, listTreeFiles, snapshotCommit, snapshotOptions
} from '../lib/slice-module/snapshot-git.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams, fakeP4State, fakeTools, tempDir, writeDelivery, writeFileIn
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Settings an action reads; no fallback module root is configured. */
const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  aiOutRoot: ''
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

/** One `p4 opened` record of the fake server, as the client sees it. */
function openedRecord(clientRoot, root, relPath, action = 'add', change = 'default') {
  const clientFile = `//test-client/${root.slice(clientRoot.length + 1).replace(/\\/g, '/')}/${relPath}`
  return { depotFile: `//depot/${relPath}`, clientFile, action, change: String(change) }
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

/**
 * A P4 world: a client root holding the project folder, a fake P4 command line and a tool wired to it.
 * @param t - node:test context
 * @returns `{ clientRoot, root, moduleDir, p4, tool }`; `root` is the registered workspace root
 */
async function p4World(t) {
  const dir = await tempDir(t, 'project-local-p4-')
  const clientRoot = join(dir, 'client')
  const root = join(clientRoot, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFileIn(root, 'src/Hero.cs', 'public class Hero { }\n')
  const p4 = await fakeP4State(dir, baseP4State(clientRoot))
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => CONFIG,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    p4: p4.override,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  return { dir, clientRoot, root, moduleDir: join(root, 'AIOut', 'mod-a'), p4, board, tool }
}

/** The parameters of one project-local `init` in a P4 workspace. */
function initParams(world, overrides = {}) {
  return {
    action: 'init',
    title: '演示模块',
    goal: '把流程做出来',
    workspaces: [{ name: 'main', vcs: 'p4', root: world.root, build: [], tests: [] }],
    ...overrides
  }
}

/** Write one opened record into the fake server. */
async function setOpened(world, records) {
  const state = await world.p4.read()
  state.opened = records
  await world.p4.write(state)
}

/** Write one top-level field of the fake server state. */
async function patchState(world, patch) {
  const state = await world.p4.read()
  Object.assign(state, patch)
  await world.p4.write(state)
}

test('a P4 workspace builds the module inside the project without writing a .p4ignore', async (t) => {
  const world = await p4World(t)
  const created = await world.tool.execute(initParams(world, {
    module: 'mod-a', projectRoot: world.root
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.equal(toSlash(created.moduleDir), toSlash(world.moduleDir), '模块目录应当是 <工作区根>/AIOut/<模块名>')
  assert.equal(created.primaryWorkspace, 'main')
  // There is no ignore file to write in P4, so the answer reports the changelist check instead.
  assert.equal(created.exclude, null, 'P4 工作区不该有 git 排除文件的返回')
  assert.deepEqual(created.p4Isolation, { checked: true, path: 'AIOut/mod-a' })
  assert.match(created.text, /请不要对 AIOut\/mod-a 执行 p4 add 或 reconcile/)

  const doc = await readModule(world.moduleDir)
  assert.equal(doc.module, 'mod-a')
  assert.equal(doc.primaryWorkspace, 'main')
  assert.equal(doc.workspaces.main.vcs, 'p4')
  assert.equal(toSlash(doc.workspaces.main.root), toSlash(world.root))
  // Not one ignore file: `.p4ignore` depends on a local variable and is a product file itself.
  for (const candidate of [world.root, world.clientRoot, world.moduleDir]) {
    assert.equal(await exists(join(candidate, '.p4ignore')), false, `.p4ignore 不该被写到 ${candidate}`)
  }
})

test('a later action reaches the P4 module by name and project root', async (t) => {
  const world = await p4World(t)
  const created = await world.tool.execute(initParams(world, {
    module: 'mod-a', projectRoot: world.root
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const byDir = await world.tool.execute({ action: 'status', moduleDir: toSlash(world.moduleDir) }, EXEC)
  const byName = await world.tool.execute({
    action: 'status', module: 'mod-a', projectRoot: world.root
  }, EXEC)
  assert.equal(byName.ok, true, byName.text ?? byName.reason)
  assert.equal(byName.revision, byDir.revision)
  assert.equal(byName.text, byDir.text)
})

test('a P4 module directory deeper than AIOut/<module> is refused and nothing is created', async (t) => {
  const world = await p4World(t)
  const shapes = [
    join(world.root, 'AIOut', 'modules', 'mod-a'),
    join(world.root, 'AIOut', 'mod-a', 'sub'),
    join(world.root, 'inner')
  ]
  for (const shape of shapes) {
    await assert.rejects(
      () => world.tool.execute(initParams(world, { moduleDir: shape }), EXEC),
      /不能和工作区放在一起/,
      `这个形态应当被拒绝：${shape}`
    )
    assert.equal(await exists(join(shape, 'module.json')), false, `被拒绝后不该留下模块状态：${shape}`)
  }
  assert.equal(await exists(join(world.root, 'AIOut')), false, '被拒绝的 init 不该在工作区里留下 AIOut 目录')
})

test('a module path open in a changelist is reported with the p4 revert -k fix', async (t) => {
  const world = await p4World(t)
  const created = await world.tool.execute(initParams(world, {
    module: 'mod-a', projectRoot: world.root
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const stored = await readModule(world.moduleDir)
  const workspace = stored.workspaces.main

  // Nothing open: the isolation question answers with no problem at all.
  const clean = await productIsolationProblem({
    workspace, excludes: ['AIOut/mod-a'], p4: world.p4.override
  })
  assert.equal(clean.problem, null, clean.problem)

  // One module file opened into the module's own changelist is enough to stop the flow, and the
  // sentence names the changelist and the command that keeps the file on disk.
  await setOpened(world, [openedRecord(world.clientRoot, world.root, 'AIOut/mod-a/module.json', 'add', '20')])
  const blocked = await productIsolationProblem({
    workspace, excludes: ['AIOut/mod-a'], p4: world.p4.override
  })
  assert.notEqual(blocked.problem, null)
  assert.match(blocked.problem, /p4 revert -k/)
  assert.match(blocked.problem, /-k 会保留磁盘上的模块文件/)
  assert.match(blocked.problem, /AIOut\/mod-a\/module\.json（CL 20）/)

  // A file of the product beside the module folder is not a module path, so it is not reported.
  await setOpened(world, [openedRecord(world.clientRoot, world.root, 'src/Hero.cs', 'edit', 'default')])
  const product = await productIsolationProblem({
    workspace, excludes: ['AIOut/mod-a'], p4: world.p4.override
  })
  assert.equal(product.problem, null, product.problem)
})

test('init refuses to build the module while a module path is open in a changelist', async (t) => {
  const world = await p4World(t)
  await setOpened(world, [openedRecord(world.clientRoot, world.root, 'AIOut/mod-a/module.json', 'add', '20')])
  await assert.rejects(
    () => world.tool.execute(initParams(world, { module: 'mod-a', projectRoot: world.root }), EXEC),
    (error) => /P4 工作区当前还没有把项目内模块目录隔离干净/.test(error.message)
      && /p4 revert -k/.test(error.message)
  )
  assert.equal(await exists(world.moduleDir), false, '拒绝时不该建出模块目录')
})

test('a changelist that cannot be read stops init instead of being taken as empty', async (t) => {
  const world = await p4World(t)
  // The workspace is known and answering, but the opened list of the client cannot be read.
  await patchState(world, { openedError: 'Connect to server failed; check $P4PORT.' })
  await assert.rejects(
    () => world.tool.execute(initParams(world, { module: 'mod-a', projectRoot: world.root }), EXEC),
    (error) => /P4 工作区当前还没有把项目内模块目录隔离干净/.test(error.message)
      && /读不出 P4 的待提交列表/.test(error.message)
      && /请检查 P4 连接和工作区配置后重试/.test(error.message)
  )
  // Nothing at all below the module folder: a half made module would be worse than no module.
  assert.equal(await exists(world.moduleDir), false, '读不出待提交列表时不该建出模块目录')
  assert.equal(await exists(join(world.moduleDir, 'module.json')), false, '更不该留下模块状态')
  assert.equal(await readFile(join(world.root, 'src', 'Hero.cs'), 'utf8'), 'public class Hero { }\n')
})

test('the isolation question itself answers a failed p4 read with a problem', async (t) => {
  const world = await p4World(t)
  const created = await world.tool.execute(initParams(world, {
    module: 'mod-a', projectRoot: world.root
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const stored = await readModule(world.moduleDir)
  await patchState(world, { openedError: 'Connect to server failed; check $P4PORT.' })
  const outcome = await productIsolationProblem({
    workspace: stored.workspaces.main, excludes: ['AIOut/mod-a'], p4: world.p4.override
  })
  assert.notEqual(outcome.problem, null, '读不出待提交列表时不能当作没有打开任何路径')
  assert.match(outcome.problem, /读不出 P4 的待提交列表/)
  assert.match(outcome.problem, /Connect to server failed/)
})

test('a P4 range keeps the module folder out of the private snapshot', async (t) => {
  const world = await p4World(t)
  // A product file beside the module folder, and a file of the module folder itself: the range names
  // their common parent, so only the module folder has to be taken out by name.
  await writeFileIn(world.root, 'AIOut/product-notes.md', 'product notes\n')
  await writeFileIn(world.moduleDir, 'notes.md', 'module notes\n')
  const gitDir = join(world.dir, 'store')
  await ensureSnapshotRepo(gitDir)
  const options = snapshotOptions({ vcs: 'p4' }, ['AIOut/'], { excludes: ['AIOut/mod-a'] })
  // A P4 workspace has no ignore rules to read, so the module folders the caller names are the only
  // thing that can keep them out; they must survive this call unchanged.
  assert.equal(options.ignoreRules, 'none')
  assert.deepEqual(options.excludes, ['AIOut/mod-a'])
  const snapshot = await snapshotCommit({
    gitDir,
    workTree: world.root,
    sliceId: 'S01',
    paths: options.paths,
    ignoreRules: options.ignoreRules,
    excludes: options.excludes,
    message: '基线'
  })
  const files = await listTreeFiles(gitDir, snapshot.commit)
  assert.deepEqual(files, ['AIOut/product-notes.md'], `快照里不该有模块自己的文件：${files.join('、')}`)
})

/**
 * A neighbouring module of the same P4 workspace: one Slice that is already delivered, with a
 * published check that changed the given files. Only the shape the reminder reads is filled in.
 */
async function placeP4Sibling(dir, { workspaceRoot, name = 'mod-b', sliceId = 'S03', files = [] }) {
  const at = '2026-01-01T00:00:00.000Z'
  const runId = 'sibling'
  const patchBody = files.map((file) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    '-old line',
    '+new line'
  ].join('\n')).join('\n') + '\n'
  const patchPath = join(dir, sliceId, `patch-1.${runId}.patch`)
  await writeFileIn(dir, `${sliceId}/patch-1.${runId}.patch`, patchBody)
  const checkFile = join(dir, sliceId, `check-1.${runId}.json`)
  await writeFileIn(dir, `${sliceId}/check-1.${runId}.json`, JSON.stringify({
    n: 1, runId, at, snapshot: 'd'.repeat(40), patchPath, passed: true
  }))
  await writeFileIn(dir, 'module.json', `${JSON.stringify({
    schemaVersion: 1,
    module: name,
    title: '乙模块',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    primaryWorkspace: 'main',
    contract: { goal: '跑通', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'p4', root: workspaceRoot, build: [], tests: [] } },
    outline: { status: 'approved', approvedAt: at, approvalQuote: '可以' },
    slices: [{
      id: sliceId,
      title: '乙的功能',
      delivers: '把乙做出来',
      acceptance: ['能跑'],
      status: 'delivered',
      dependsOn: [],
      size: 'medium',
      focus: 'plugin-dev',
      workspace: 'main',
      scope: ['src/'],
      checks: [{
        n: 1, runId, at, commit: 'd'.repeat(40), filesTouched: [...files], passed: true, checkFile
      }]
    }],
    backlog: []
  }, null, 2)}\n`)
}

test('a P4 project-local module warns about a sibling module of the same workspace', async (t) => {
  const world = await p4World(t)
  // A plain product folder below `AIOut/` next to the sibling: it is not an unreadable module.
  await writeFileIn(world.root, 'AIOut/notes/readme.md', 'plain product notes\n')
  await placeP4Sibling(join(world.root, 'AIOut', 'mod-b'), {
    workspaceRoot: world.root, files: ['src/Hero.cs']
  })
  const created = await world.tool.execute(initParams(world, {
    module: 'mod-a', projectRoot: world.root
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)

  const outlinePath = join(world.moduleDir, 'outline.json')
  await writeFileIn(world.moduleDir, 'outline.json', JSON.stringify({ slices: [{
    id: 'S01',
    title: '状态文件',
    delivers: '状态的读写和生成',
    acceptance: ['读写一致'],
    dependsOn: [],
    size: 'medium',
    focus: 'plugin-dev',
    workspace: 'main'
  }] }))
  await world.tool.execute({ action: 'outline-ingest', moduleDir: world.moduleDir, outlinePath }, EXEC)
  await world.tool.execute({
    action: 'outline-approve', moduleDir: world.moduleDir, userQuote: '大纲可以'
  }, EXEC)
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const task = world.board.teams.getTask(EXEC.agent, started.designTaskId)
  await world.board.teams.updateTask(EXEC.agent, {
    taskId: task.id, expectedRevision: task.revision, action: 'claim'
  })
  await writeFileIn(world.moduleDir, 'S01/design.md', '# 设计稿\n\n改英雄类。\n')
  await writeFileIn(world.moduleDir, 'S01/design.json', `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改英雄类',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: ['看一遍报告'] },
    questions: []
  }, null, 2)}\n`)
  const ingested = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.deepEqual(confirmed.otherModules, [
    { path: 'src/Hero.cs', module: 'mod-b', sliceId: 'S03', status: 'delivered' }
  ])
  // The plain product folder of the workspace was not mistaken for a module that could not be read.
  assert.deepEqual(confirmed.otherModulesSkipped, [])
  assert.ok(confirmed.text.includes('提醒：mod-b 的 S03（已交报告）也改过 src/Hero.cs'), confirmed.text)
})

/** Claim one task the way the child agent does. */
async function claimTask(board, taskId) {
  const task = board.teams.getTask(EXEC.agent, taskId)
  await board.teams.updateTask(EXEC.agent, {
    taskId: task.id, expectedRevision: task.revision, action: 'claim'
  })
}

/** Write the outline, the design and reach the state where the design waits for the user. */
async function designInProject(world) {
  await writeFileIn(world.moduleDir, 'outline.json', JSON.stringify({ slices: [{
    id: 'S01',
    title: '状态文件',
    delivers: '状态的读写和生成',
    acceptance: ['读写一致'],
    dependsOn: [],
    size: 'medium',
    focus: 'plugin-dev',
    workspace: 'main'
  }] }))
  await world.tool.execute({ action: 'outline-ingest', moduleDir: world.moduleDir, outlinePath: join(world.moduleDir, 'outline.json') }, EXEC)
  await world.tool.execute({ action: 'outline-approve', moduleDir: world.moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.board, started.designTaskId)
  await writeFileIn(world.moduleDir, 'S01/design.md', '# 设计稿\n\n改英雄类。\n')
  await writeFileIn(world.moduleDir, 'S01/design.json', `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改英雄类',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: ['看一遍报告'] },
    questions: []
  }, null, 2)}\n`)
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
}

test('a module path open in a changelist also stops design-confirm, check and review-render', async (t) => {
  const world = await p4World(t)
  const created = await world.tool.execute(initParams(world, { module: 'mod-a', projectRoot: world.root }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  await designInProject(world)

  const confirm = () => world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)

  // The baseline is a fact every later comparison is measured against, so the module path is looked for
  // before it is taken. The answer has to name the changelist the plugin really read, which is only
  // possible when the action chain hands the fake P4 command line down to the question.
  await setOpened(world, [openedRecord(world.clientRoot, world.root, 'AIOut/mod-a/module.json', 'add', '20')])
  await assert.rejects(
    confirm,
    (error) => /现在不能取基线/.test(error.message)
      && /AIOut\/mod-a\/module\.json（CL 20）/.test(error.message)
      && /p4 revert -k/.test(error.message)
  )

  // Nothing open in a changelist: the baseline is taken and the task book is written as usual.
  await setOpened(world, [])
  const confirmed = await confirm()
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)

  // The Tasker changes one product file; the check is what would record it.
  const resultPath = join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
  await writeFileIn(world.root, 'src/Hero.cs', 'public class Hero { public int hp; }\n')
  await writeDelivery(resultPath, { filesTouched: ['src/Hero.cs'] })
  const runCheck = () => world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath }, EXEC)

  await setOpened(world, [
    openedRecord(world.clientRoot, world.root, 'src/Hero.cs', 'edit', '20'),
    openedRecord(world.clientRoot, world.root, 'AIOut/mod-a/module.json', 'add', '20')
  ])
  await assert.rejects(
    runCheck,
    (error) => /现在不能检查/.test(error.message)
      && /AIOut\/mod-a\/module\.json（CL 20）/.test(error.message)
      && /p4 revert -k/.test(error.message)
  )

  // With the module path gone the check passes; the review then asks the same question through
  // `assertTreeMatchesLastCheck`, so a module path opened after the check stops it as well.
  await setOpened(world, [openedRecord(world.clientRoot, world.root, 'src/Hero.cs', 'edit', '20')])
  const passed = await runCheck()
  assert.equal(passed.ok, true, passed.text ?? passed.reason)
  await setOpened(world, [
    openedRecord(world.clientRoot, world.root, 'src/Hero.cs', 'edit', '20'),
    openedRecord(world.clientRoot, world.root, 'AIOut/mod-a/module.md', 'add', '20')
  ])
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    (error) => /现在不能复核这次检查/.test(error.message)
      && /AIOut\/mod-a\/module\.md（CL 20）/.test(error.message)
  )
})
