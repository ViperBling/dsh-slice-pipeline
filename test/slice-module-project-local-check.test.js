

import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runGit } from '../lib/slice-module/git.js'
import { toSlash } from '../lib/slice-module/fs-utils.js'
import { productIsolationProblem, productModuleDirs } from '../lib/slice-module/module-layout.js'
import {
  currentTree, ensureSnapshotRepo, listTreeFiles, readSnapshotFile, snapshotCommit,
  snapshotOptions
} from '../lib/slice-module/snapshot-git.js'
import { readModule, withDirectoryLock } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, tempDir,
  writeDelivery, writeFileIn, writeJson
} from './helpers/slice-module.js'

/**
 * A module document shaped the way `init` writes one: the format version, a written revision, the
 * contract and the Slice list all belong to a real module state.
 */
function moduleDocument(name, root) {
  return {
    schemaVersion: 1,
    module: name,
    title: '一个模块',
    revision: 1,
    contract: { goal: '把流程做出来', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root, build: [], tests: [] } },
    outline: { status: 'none', approvedAt: null, approvalQuote: null },
    slices: [],
    backlog: []
  }
}

/** Write one module document, creating its directory first. */
async function writeModuleState(moduleDir, value) {
  await mkdir(moduleDir, { recursive: true })
  await writeJson(join(moduleDir, 'module.json'), value)
}

/**
 * A product repository that holds one module directory and some real product files.
 * @param t - node:test context
 * @param options - `{ ignoreWith: 'gitignore' | 'info-exclude', name }`
 * @returns `{ root, moduleDir, gitDir }`
 */
async function productRepo(t, { ignoreWith = 'gitignore', name = 'mod-a' } = {}) {
  const base = await tempDir(t, 'project-local-')
  const root = await initRepo(join(base, 'product'))
  await writeFileIn(root, 'README.md', 'product readme\n')
  await writeFileIn(root, 'src/app.js', 'export const value = 1\n')
  const moduleDir = join(root, 'AIOut', name)
  await writeModuleState(moduleDir, moduleDocument(name, root))
  await writeFileIn(moduleDir, 'src/own.js', 'export const own = 1\n')
  await writeFileIn(moduleDir, 'notes.md', 'module notes\n')
  await writeFileIn(root, 'AIOut/product-notes.md', 'product notes\n')
  const rule = `AIOut/${name}/\n`
  if (ignoreWith === 'info-exclude') {
    await mkdir(join(root, '.git', 'info'), { recursive: true })
    await writeFile(join(root, '.git', 'info', 'exclude'), rule, 'utf8')
  } else {
    await writeFile(join(root, '.gitignore'), rule, 'utf8')
  }
  await commitAll(root, 'first')
  const gitDir = join(base, 'store')
  await ensureSnapshotRepo(gitDir)
  return { root, moduleDir, gitDir }
}

const LEAD = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

// The id of the first outline Slice, taken from the shared fixture instead of written out here.
const ACTION_SLICE = outlineSlices()[0].id

const ACTION_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } }
}

/**
 * A module whose product repository already holds a product file below `AIOut/`, wired to the real tool
 * so a check can be started through the same way the Lead does.
 * @param t - node:test context
 * @returns `{ root, repo, moduleDir, tool, board }`
 */
async function actionWorld(t) {
  const root = await tempDir(t, 'project-local-action-')
  const repo = await initRepo(join(root, 'product'))
  await writeFileIn(repo, 'src/app.js', 'export const value = 1\n')
  await writeFileIn(repo, 'AIOut/product-notes.md', 'product notes\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ACTION_CONFIG,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  }), LEAD)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, LEAD)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, LEAD)
  return { root, repo, moduleDir, tool, board }
}

/** Drive the Slice from `slice-start` to a written baseline over `AIOut/`. */
async function startImplementing(world) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: ACTION_SLICE }, LEAD)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const designTask = world.board.teams.getTask(LEAD.agent, started.designTaskId)
  await world.board.teams.updateTask(LEAD.agent, {
    taskId: designTask.id, expectedRevision: designTask.revision, action: 'claim'
  })
  const sliceDir = join(world.moduleDir, ACTION_SLICE)
  await mkdir(sliceDir, { recursive: true })
  await writeFile(join(sliceDir, 'design.md'), '# 设计稿\n\n把产品说明改掉。\n', 'utf8')
  await writeFile(join(sliceDir, 'design.json'), `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改产品说明',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['AIOut/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: ['node -e "process.exit(0)"'], manual: ['看一遍报告'] },
    questions: []
  }, null, 2)}\n`, 'utf8')
  const ingested = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: ACTION_SLICE
  }, LEAD)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, userQuote: '按设计做'
  }, LEAD)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
}

/** One delivery file naming a real product change inside the range. */
async function writeProductDelivery(world, overrides = {}) {
  const resultPath = join(world.moduleDir, ACTION_SLICE, 'results', `${ACTION_SLICE}-impl.json`)
  await writeDelivery(resultPath, { filesTouched: ['AIOut/product-notes.md'], ...overrides })
  return resultPath
}

/** Make `AIOut/mod-a` a module this repository recognises, optionally ignored like a real one. */
async function placeModule(world, { ignore = true } = {}) {
  const dir = join(world.repo, 'AIOut', 'mod-a')
  await writeModuleState(dir, moduleDocument('mod-a', world.repo))
  await writeFileIn(dir, 'notes.md', 'module notes\n')
  if (ignore) await writeFile(join(world.repo, '.gitignore'), 'AIOut/mod-a/\n', 'utf8')
}

/** The Slice record of the action world after one action. */
async function sliceAfter(world) {
  const module = await readModule(world.moduleDir)
  return module.slices.find((item) => item.id === ACTION_SLICE)
}

/**
 * A verification command that parks the check between its commands and its write-back: it says it is
 * ready, then waits for the test to let it return. The wait is a real sleep, not a busy loop, and the
 * parked run keeps its place because only the test can end it.
 */
const PARK_COMMAND = 'node -e "const fs=require(\'node:fs\');fs.writeFileSync(\'check-ready\',\'1\');'
  + 'const s=new Int32Array(new SharedArrayBuffer(4));'
  + 'while(!fs.existsSync(\'check-go\'))Atomics.wait(s,0,0,10)"'

/** The same parked command, before parking it stages the module's own notes file in the product index. */
const STAGING_COMMAND = 'node -e "const fs=require(\'node:fs\');'
  + 'require(\'node:child_process\').execFileSync(\'git\',[\'add\',\'-f\',\'AIOut/mod-a/notes.md\']);'
  + 'fs.writeFileSync(\'check-ready\',\'1\');'
  + 'const s=new Int32Array(new SharedArrayBuffer(4));'
  + 'while(!fs.existsSync(\'check-go\'))Atomics.wait(s,0,0,10)"'

/** A promise a test opens by hand, used to hold the module write lock while a check waits for it. */
function gate() {
  let open = null
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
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

/** Wait until `predicate` holds, so no test depends on a fixed order of two sessions. */
async function waitUntil(predicate, label) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等不到：${label}`)
}

/** Replace the verification command of the action world's only workspace. */
async function useCommand(world, command) {
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests = [{ name: 'unit', command, timeoutMinutes: 30 }]
  await writeJson(join(world.moduleDir, 'module.json'), stored)
}

test('a delivery that names a module path in a scope request is refused before a stop is recorded', async (t) => {
  const world = await actionWorld(t)
  await startImplementing(world)
  await placeModule(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  const resultPath = await writeProductDelivery(world, {
    scopeRequests: [{ paths: ['AIOut/mod-a/notes.md'], reason: '把模块说明也改一下' }]
  })
  await assert.rejects(
    () => world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD),
    /模块自己的路径/
  )
  const slice = await sliceAfter(world)
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.blockedReason, null)
  assert.equal(Array.isArray(slice.checks) ? slice.checks.length : 0, 0)
})

test('the check does not start while the module directory is no longer ignored', async (t) => {
  const world = await actionWorld(t)
  await startImplementing(world)
  await placeModule(world, { ignore: false })
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  const resultPath = await writeProductDelivery(world)
  await assert.rejects(
    () => world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD),
    /没有被按目录忽略/
  )
  const slice = await sliceAfter(world)
  assert.equal(slice.status, 'implementing')
  assert.equal(Array.isArray(slice.checks) ? slice.checks.length : 0, 0)
})

test('a previous check tree that holds module content is refused instead of being continued', async (t) => {
  const world = await actionWorld(t)
  await startImplementing(world)
  // The first check runs while `AIOut/mod-a` is not yet a module: its notes file really is product content
  // of the range, so that tree records it.
  await writeFileIn(world.repo, 'AIOut/mod-a/notes.md', 'notes from before\n')
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  await writeFileIn(world.repo, 'src/app.js', 'export const value = 2\n')
  const resultPath = await writeProductDelivery(world)
  const first = await world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  assert.equal(first.ok, false, first.text ?? first.reason)
  assert.equal((await sliceAfter(world)).checks.length, 1)
  // Now the directory becomes a module, and the out-of-scope product change is taken back.
  await placeModule(world)
  await writeFileIn(world.repo, 'src/app.js', 'export const value = 1\n')
  await assert.rejects(
    () => world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD),
    /上一次检查的快照/
  )
  assert.equal((await sliceAfter(world)).checks.length, 1)
})

test('an old fingerprint of a module path does not become an out-of-scope product change', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await startImplementing(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  // A fingerprint stored while the directory was still product content: it would fire on every later check.
  const stored = await readModule(world.moduleDir)
  stored.slices.find((item) => item.id === ACTION_SLICE).snapshots.baseFingerprints['AIOut/mod-a/notes.md']
    = 'deadbeef'.repeat(8)
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  const resultPath = await writeProductDelivery(world)
  const outcome = await world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  assert.equal(outcome.ok, true, outcome.text ?? outcome.reason)
  assert.equal(outcome.passed, true, JSON.stringify(outcome.failures ?? outcome.text))
  // The record of this check is what the review reads: it has to say that no product change was outside
  // the range, with no module path in it.
  const record = JSON.parse(await readFile(outcome.checkFile, 'utf8'))
  assert.deepEqual(record.outsideScope, [])
})

test('a product file recorded above a module directory blocks the whole location', async (t) => {
  const base = await tempDir(t, 'ancestor-')
  const root = await initRepo(join(base, 'product'))
  await writeFileIn(root, 'src/app.js', 'export const value = 1\n')
  // A committed product file on the very name the module folder needs.
  await writeFile(join(root, 'AIOut'), 'a product file that later becomes a folder\n', 'utf8')
  await commitAll(root, 'first')
  await rm(join(root, 'AIOut'))
  const moduleDir = join(root, 'AIOut', 'mod-a')
  await writeModuleState(moduleDir, moduleDocument('mod-a', root))
  await writeFileIn(moduleDir, 'notes.md', 'module notes\n')
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n', 'utf8')
  // The index no longer holds it, the current commit still does: only the commit can tell.
  await runGit(['rm', '--cached', '--', 'AIOut'], { cwd: root })
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  const outcome = await productIsolationProblem({ workspace: { vcs: 'git', root }, excludes: rule.excludes })
  assert.notEqual(outcome.problem, null)
  assert.match(outcome.problem, /AIOut/)
})

test('a product file ignored only by the product local exclude file stays out', async (t) => {
  const { root, gitDir } = await productRepo(t, { ignoreWith: 'info-exclude' })
  // The product's own ignore file, next to the module rule, and a file it covers.
  await writeFile(join(root, '.git', 'info', 'exclude'), 'AIOut/mod-a/\n/src/local.env\n', 'utf8')
  await writeFileIn(root, 'src/local.env', 'SECRET=1\n')
  const rule = await productModuleDirs({ workspaceRoot: root })
  const options = snapshotOptions({ vcs: 'git' }, ['src/'], { excludes: rule.excludes })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.deepEqual(await listTreeFiles(gitDir, snapshot.commit), ['src/app.js'])
})

test('a product file that became a directory is dropped by its exact name', async (t) => {
  const { root, gitDir } = await productRepo(t)
  await writeFileIn(root, 'src/node', 'an old product file\n')
  await commitAll(root, 'second')
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n/src/node/\n', 'utf8')
  const rule = await productModuleDirs({ workspaceRoot: root })
  const options = snapshotOptions({ vcs: 'git' }, ['src/'], { excludes: rule.excludes })
  const base = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.deepEqual(await listTreeFiles(gitDir, base.commit), ['src/app.js', 'src/node'])
  // The name now holds a directory full of ignored files: the old file has to go, and nothing below it
  // may be pulled in by a recursive add.
  await rm(join(root, 'src', 'node'))
  await writeFileIn(root, 'src/node/secret.txt', 'generated\n')
  const next = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, base: base.commit, parent: base.commit, message: 'next'
  })
  assert.deepEqual(await listTreeFiles(gitDir, next.commit), ['src/app.js'])
})

test('a module path written with surrounding spaces is still refused', async (t) => {
  const world = await actionWorld(t)
  await startImplementing(world)
  await placeModule(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  const resultPath = await writeProductDelivery(world, {
    scopeRequests: [{ paths: [' AIOut/mod-a/notes.md '], reason: '补一个文件' }]
  })
  await assert.rejects(
    () => world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD),
    /模块自己的路径/
  )
  assert.equal((await sliceAfter(world)).blockedReason, null)
})

test('a path that only reaches a module through a linked parent is refused', async (t) => {
  const world = await actionWorld(t)
  await startImplementing(world)
  await placeModule(world)
  try {
    await symlink(join(world.repo, 'AIOut', 'mod-a'), join(world.repo, 'via-module'),
      process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证链接父目录`)
      return
    }
    throw error
  }
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  const resultPath = await writeProductDelivery(world, {
    scopeRequests: [{ paths: ['via-module/notes.md'], reason: '补一个文件' }]
  })
  await assert.rejects(
    () => world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD),
    /模块自己的路径/
  )
  assert.equal((await sliceAfter(world)).blockedReason, null)
})

test('a baseline is refused while a module file is already staged', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await runGit(['add', '-f', '--', 'AIOut/mod-a/notes.md'], { cwd: world.repo })
  await assert.rejects(() => startImplementing(world), /现在不能取基线/)
  const slice = await sliceAfter(world)
  assert.equal(slice.snapshots?.base, undefined)
})

test('a check whose commands change the product index is released instead of kept running', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await startImplementing(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  // The verification command stages a module file: the repository is no longer isolated when it returns.
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests = [{
    name: 'unit', command: 'git add -f AIOut/mod-a/notes.md', timeoutMinutes: 30
  }]
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  const resultPath = await writeProductDelivery(world)
  const outcome = await world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.needsUser, true, outcome.text)
  assert.match(String(outcome.text), /没有发布/)
  const slice = await sliceAfter(world)
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.pendingCheck, null)
  assert.equal(Array.isArray(slice.checks) ? slice.checks.length : 0, 0)
})

test('a repository that stops being readable before the state write ends in the refusal', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await startImplementing(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  await useCommand(world, PARK_COMMAND)
  const resultPath = await writeProductDelivery(world)
  const running = world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  await waitUntil(() => exists(join(world.repo, 'check-ready')), '验证命令停在了自己的等待上')
  // The check is about to ask for the module write lock. Taking it first parks the run in the one window
  // that is left after it read the module directories once and compared the work tree, and before the
  // last look that precedes the state write.
  const held = gate()
  const holding = withDirectoryLock(world.moduleDir, () => held.promise)
  await writeFileIn(world.repo, 'check-go', '1')
  let done = false
  running.finally(() => { done = true })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(done, false, '检查应当还在等写入锁')
  // A repository that is no longer a repository at all makes the last read before the state write throw
  // instead of answering; the run must end in the refusal that puts the Slice back, not as a bare error.
  await rename(join(world.repo, '.git'), join(world.repo, '.git-off'))
  held.open()
  await holding
  const outcome = await running
  await rename(join(world.repo, '.git-off'), join(world.repo, '.git'))
  assert.equal(outcome.ok, false, outcome.text)
  assert.equal(outcome.needsUser, true, outcome.text)
  assert.match(String(outcome.text), /没有发布/)
  assert.match(String(outcome.text), /git 仓库顶层/)
  const slice = await sliceAfter(world)
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.pendingCheck, null)
  assert.equal(Array.isArray(slice.checks) ? slice.checks.length : 0, 0)
})

test('a refusal that cannot clear its own occupation says it may still be there', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await startImplementing(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  await useCommand(world, STAGING_COMMAND)
  const resultPath = await writeProductDelivery(world)
  const running = world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  await waitUntil(() => exists(join(world.repo, 'check-ready')), '验证命令停在了自己的等待上')
  // The commands are done, so nothing holds the module write lock any more: take it, and make the wait
  // for it expire at once, so the refusal itself cannot write its release.
  const held = gate()
  const holding = withDirectoryLock(world.moduleDir, () => held.promise)
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '0'
  try {
    await writeFileIn(world.repo, 'check-go', '1')
    const outcome = await running
    assert.equal(outcome.ok, false, outcome.text)
    assert.equal(outcome.needsUser, true, outcome.text)
    // The occupation is still on disk, so the answer has to say so instead of assuming another session
    // took the check over.
    assert.match(String(outcome.text), /占用的状态没能清掉/)
    assert.match(String(outcome.text), /可能还留着/)
    const slice = await sliceAfter(world)
    assert.equal(slice.status, 'checking')
    assert.notEqual(slice.pendingCheck, undefined)
    assert.notEqual(slice.pendingCheck, null)
  } finally {
    delete process.env.SLICE_MODULE_LOCK_WAIT_MS
    held.open()
    await holding
  }
})

test('a check that lost its occupation to another run does not write the module back', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await startImplementing(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  await useCommand(world, STAGING_COMMAND)
  const resultPath = await writeProductDelivery(world)
  const running = world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  await waitUntil(() => exists(join(world.repo, 'check-ready')), '验证命令停在了自己的等待上')
  // Another session registers the same check number with its own run mark while this run is still in
  // its commands, and reads the state it will publish from. This run then finds the product index
  // polluted, so it ends in the refusal - and that refusal must not replace the document at all: even an
  // unchanged one would get a new revision and make the session that does own the check lose its write.
  const takenOver = await readModule(world.moduleDir)
  const taken = takenOver.slices.find((item) => item.id === ACTION_SLICE)
  takenOver.revision += 1
  takenOver.updatedAt = '2026-02-03T04:30:00.000Z'
  taken.pendingCheck = { ...taken.pendingCheck, runId: 'the-other-run' }
  await writeJson(join(world.moduleDir, 'module.json'), takenOver)
  await writeFileIn(world.repo, 'check-go', '1')
  const outcome = await running
  assert.equal(outcome.ok, false, outcome.text)
  assert.equal(outcome.needsUser, true, outcome.text)
  assert.match(String(outcome.text), /没有发布/)
  const stored = await readModule(world.moduleDir)
  const slice = stored.slices.find((item) => item.id === ACTION_SLICE)
  assert.equal(stored.revision, takenOver.revision)
  assert.equal(stored.updatedAt, '2026-02-03T04:30:00.000Z')
  assert.equal(slice.status, 'checking')
  assert.equal(slice.pendingCheck.runId, 'the-other-run')
  assert.equal(Array.isArray(slice.checks) ? slice.checks.length : 0, 0)
})

test('a name that turns into a directory between the reads never widens the tree', async (t) => {
  const { root, gitDir } = await productRepo(t)
  await writeFileIn(root, 'src/node', 'an old product file\n')
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n/src/node/\n', 'utf8')
  const rule = await productModuleDirs({ workspaceRoot: root })
  const options = snapshotOptions({ vcs: 'git' }, ['src/'], { excludes: rule.excludes })
  const base = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.deepEqual(await listTreeFiles(gitDir, base.commit), ['src/app.js', 'src/node'])
  // Changed, so this name is one of the candidates the snapshot has to write.
  await writeFileIn(root, 'src/node', 'a changed product file' + String.fromCharCode(10))
  // The name is read as a file, and the file turns into a directory full of ignored content right after
  // that read. Nothing below it may enter the tree, and the old file has to disappear.
  let swapped = false
  const tree = await currentTree({
    gitDir,
    workTree: root,
    sliceId: 'A1',
    paths: options.paths,
    ignoreRules: options.ignoreRules,
    excludes: options.excludes,
    base: base.commit,
    onExactEntryRead: async (entry) => {
      if (swapped || entry !== 'src/node') return
      swapped = true
      await rm(join(root, 'src', 'node'))
      await writeFileIn(root, 'src/node/secret.txt', 'generated\n')
    }
  })
  assert.equal(swapped, true)
  assert.deepEqual(await listTreeFiles(gitDir, tree), ['src/app.js'])
})

test('a product link enters the tree as a link, from its target text', async (t) => {
  const { root, gitDir } = await productRepo(t)
  try {
    await symlink('app.js', join(root, 'src', 'alias.js'))
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`这个环境不允许创建文件链接（${error.code}），无法验证链接的保存方式`)
      return
    }
    throw error
  }
  const rule = await productModuleDirs({ workspaceRoot: root })
  const options = snapshotOptions({ vcs: 'git' }, ['src/'], { excludes: rule.excludes })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  const files = await listTreeFiles(gitDir, snapshot.commit)
  assert.deepEqual([...files].sort(), ['src/alias.js', 'src/app.js'])
  // The stored content is the target text, and the mode says link: the target file is never read.
  assert.equal(await readSnapshotFile(gitDir, snapshot.commit, 'src/alias.js'), 'app.js')
  const listed = await runGit(['--git-dir', toSlash(gitDir), 'ls-tree', '-z', snapshot.commit, '--', 'src/alias.js'], { cwd: root })
  assert.match(String(listed.stdout), /^120000 blob /)
})

test('a product repository that cannot be read while the commands run ends in the refusal', async (t) => {
  const world = await actionWorld(t)
  await placeModule(world)
  await startImplementing(world)
  await writeFileIn(world.repo, 'AIOut/product-notes.md', 'product notes v2\n')
  // The verification command makes the work tree stop being a git repository, so reading the module
  // directories again fails instead of answering.
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests = [{
    name: 'unit',
    command: 'node -e "require(\'node:fs\').renameSync(\'.git\', \'.git-off\')"',
    timeoutMinutes: 30
  }]
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  const resultPath = await writeProductDelivery(world)
  const outcome = await world.tool.execute(
    { action: 'check', moduleDir: world.moduleDir, sliceId: ACTION_SLICE, resultPath }, LEAD
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.needsUser, true, outcome.text)
  assert.match(String(outcome.text), /没有发布/)
  const slice = await sliceAfter(world)
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.pendingCheck, null)
  assert.equal(Array.isArray(slice.checks) ? slice.checks.length : 0, 0)
})
