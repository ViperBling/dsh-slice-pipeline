import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { evidenceOfCheck } from '../lib/slice-module/check-record.js'
import { evidenceAdd, missingExternalEvidence } from '../lib/slice-module/evidence-actions.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams as makeAgentTeams, fakeTools as makeTools, initParams, initRepo as initGitRepo,
  outlineSlices, reviewResult, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import { ensureSnapshotRepo, snapshotCommit, snapshotDir } from '../lib/slice-module/snapshot-git.js'
import { holdModuleLock } from './helpers/dual-process.js'

const execFileAsync = promisify(execFile)
const SLICE = 'S01'

/** Temp directory removed after the test. */
async function tempDir(t, prefix = 'slice-evidence-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Write JSON the way the store does. */
async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** A workspace directory that is a real git repository. */
async function initRepo(dir) {
  await mkdir(dir, { recursive: true })
  await execFileAsync('git', ['init', '-q'], { cwd: dir, windowsHide: true })
  return dir
}

/** Teams stub: one completed task that can be reopened. */
function fakeTeams() {
  const calls = []
  return {
    calls,
    async getTask(agent, id) {
      return { id, status: 'completed', revision: 2 }
    },
    async updateTask(agent, payload) {
      calls.push(payload)
      return { ...payload }
    }
  }
}

/**
 * Build a module whose Slice passed one check: base snapshot, changed file, check snapshot, the
 * matching check-<n>.json, and one external build item plus one plugin-run test item.
 */
async function setup(t, { status = 'checked', fromStatus = 'implementing', taskId = 'task-9' } = {}) {
  const dir = await tempDir(t)
  const root = await initRepo(join(dir, 'workspace'))
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src/a.cs'), 'first version\n')
  const moduleDir = join(dir, 'module')
  const sliceId = SLICE
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const base = await snapshotCommit({
    gitDir, workTree: root, sliceId, paths: ['src/'], message: 'base'
  })
  await writeFile(join(root, 'src/a.cs'), 'second version\n')
  const check = await snapshotCommit({
    gitDir, workTree: root, sliceId, paths: ['src/'], parent: base.commit, base: base.commit, message: 'check 1'
  })
  await mkdir(join(moduleDir, sliceId), { recursive: true })
  const module = {
    revision: 1,
    title: '演示模块',
    workspaces: {
      main: {
        name: 'main',
        vcs: 'git',
        root,
        build: [{ name: 'Unity 编译', external: true }],
        tests: [{ name: '单元测试', command: 'node --test', cwd: '.' }]
      }
    },
    slices: [{
      id: sliceId,
      workspace: 'main',
      status,
      scope: ['src/'],
      snapshots: { base: base.commit },
      board: { tasks: { impl: { id: taskId } } },
      checks: [{
        n: 1,
        commit: check.commit,
        filesTouched: ['src/a.cs'],
        passed: true,
        patchSha256: 'a'.repeat(64),
        fromStatus
      }],
      verifications: []
    }]
  }
  await writeJson(join(moduleDir, 'module.json'), module)
  const checkFile = join(moduleDir, sliceId, 'check-1.json')
  await writeJson(checkFile, {
    n: 1,
    snapshot: check.commit,
    patchSha256: 'a'.repeat(64),
    passed: true,
    failures: [],
    verifications: []
  })
  const context = { now: () => '2026-01-02T03:04:05.000Z', exec: { agent: { id: 'agent-1' } }, config: {} }
  return { dir, root, moduleDir, checkFile, module, context }
}

/** Read the saved module document. */
async function readModuleFile(moduleDir) {
  return JSON.parse(await readFile(join(moduleDir, 'module.json'), 'utf8'))
}

test('registers Lead build output, writes the log and leaves the check record untouched', async (t) => {
  const { moduleDir, checkFile, context } = await setup(t)
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'lead',
    name: 'Unity 编译',
    passed: true,
    output: 'Build finished with no errors.\n',
    source: 'Unity MCP 控制台'
  }, context)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'evidence-add')
  assert.match(result.text, /已经登记/)
  const module = await readModuleFile(moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.verifications.length, 1)
  const record = slice.verifications[0]
  assert.equal(record.kind, 'build')
  assert.equal(record.name, 'Unity 编译')
  assert.equal(record.by, 'lead')
  assert.equal(record.passed, true)
  assert.equal(record.check, 1)
  assert.equal(record.snapshot, slice.checks[0].commit)
  assert.equal(record.command, null)
  assert.equal(record.exitCode, null)
  assert.equal(record.stale, false)
  assert.equal(record.source, 'Unity MCP 控制台')
  assert.equal(record.startedAt, '2026-01-02T03:04:05.000Z')
  assert.equal(typeof record.logPath, 'string')
  assert.match(await readFile(record.logPath, 'utf8'), /Build finished/)
  // The evidence lives in the module only. The record the check wrote stays exactly as the check left
  // it, so two sessions adding evidence can never overwrite each other's view of one record.
  const before = JSON.parse(await readFile(checkFile, 'utf8'))
  assert.equal(Array.isArray(before.verifications) ? before.verifications.length : 0, 0)
  assert.equal(before.passed, true)
  assert.equal(evidenceOfCheck(slice, 1).length, 1)
})

test('rejects a passing external build whose output contains compiler errors', async (t) => {
  const { moduleDir, context } = await setup(t)
  await assert.rejects(() => evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'lead',
    name: 'Unity 编译',
    passed: true,
    output: 'Assets/Foo.cs(12,3): error CS0103: the name does not exist\n'
  }, context), /输出里有编译错误/)
})

test('rejects user evidence without the user quote', async (t) => {
  const { moduleDir, context } = await setup(t)
  await assert.rejects(() => evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'user',
    name: 'Unity 编译',
    passed: true
  }, context), /userQuote/)
})

test('only accepts names of external=true workspace items', async (t) => {
  const { moduleDir, context } = await setup(t)
  const base = { moduleDir, sliceId: SLICE, evidenceKind: 'test', by: 'lead', passed: true, output: 'ok\n' }
  await assert.rejects(() => evidenceAdd({ ...base, name: '单元测试' }, context), /没有标 external: true/)
  await assert.rejects(() => evidenceAdd({ ...base, name: '不存在的命令' }, context), /不在工作区的测试项里/)
})

test('copies screenshots into evidence/ and records them', async (t) => {
  const { dir, moduleDir, context } = await setup(t)
  const shot = join(dir, 'shot.png')
  await writeFile(shot, 'fakepng')
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'screenshot',
    by: 'user',
    files: [shot],
    caption: '改后的主界面'
  }, context)
  assert.equal(result.ok, true)
  const module = await readModuleFile(moduleDir)
  const record = module.slices[0].verifications[0]
  assert.equal(record.kind, 'screenshot')
  assert.equal(record.passed, true)
  assert.equal(record.caption, '改后的主界面')
  assert.equal(record.files.length, 1)
  // The copied picture is this registration's own file: the name carries an id that is never handed
  // out again, so a second registration of the same check cannot overwrite this one's original.
  assert.match(basename(record.files[0]), /^c1-[0-9a-f-]{36}-1-shot\.png$/)
  assert.equal(basename(dirname(record.files[0])), 'evidence')
  assert.equal((await stat(record.files[0])).isFile(), true)
  assert.equal(await readFile(record.files[0], 'utf8'), 'fakepng')
})

test('rejects evidence after the work tree changed', async (t) => {
  const { root, moduleDir, context } = await setup(t)
  await writeFile(join(root, 'src/a.cs'), 'changed after the check\n')
  await assert.rejects(() => evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'manual',
    by: 'lead',
    caption: '手动编译通过'
  }, context), /检查之后工作区又变了/)
})

test('a failing external build sends the Slice back and re-judges the check', async (t) => {
  const { moduleDir, checkFile, context } = await setup(t, { taskId: 'task-42' })
  const teams = fakeTeams()
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'user',
    name: 'Unity 编译',
    passed: false,
    userQuote: '我手动编译了，报了链接错误',
    output: 'LNK1104: cannot open file\n'
  }, { ...context, teams })
  assert.equal(result.ok, false)
  assert.equal(result.sendBack, true)
  assert.match(result.text, /退回 Tasker/)
  const module = await readModuleFile(moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks[0].passed, false)
  assert.equal(slice.usage[SLICE].dispatches, 1)
  const record = slice.verifications[0]
  assert.equal(record.passed, false)
  assert.equal(record.by, 'user')
  assert.equal(record.userQuote, '我手动编译了，报了链接错误')
  // The turnaround is recorded where every reader takes the verdict from: the module. The record the
  // check wrote is not edited afterwards, so its bytes still describe what the check itself decided.
  assert.equal(slice.checks[0].evidenceFailures.some((line) => line.includes('编译没通过')), true)
  const checkData = JSON.parse(await readFile(checkFile, 'utf8'))
  assert.equal(checkData.passed, true)
  assert.equal(teams.calls.length, 1)
  assert.equal(teams.calls[0].action, 'reopen')
  assert.equal(teams.calls[0].taskId, 'task-42')
})

test('manual evidence needs a caption and keeps the user quote', async (t) => {
  const { moduleDir, context } = await setup(t)
  await assert.rejects(() => evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead'
  }, context), /caption/)
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'manual',
    by: 'user',
    caption: '用户手动在编辑器里编译过',
    userQuote: '我在 Unity 里编译过，没报错'
  }, context)
  assert.equal(result.ok, true)
  const module = await readModuleFile(moduleDir)
  const record = module.slices[0].verifications[0]
  assert.equal(record.kind, 'manual')
  assert.equal(record.caption, '用户手动在编辑器里编译过')
  assert.equal(record.userQuote, '我在 Unity 里编译过，没报错')
})

test('rejects evidence for a Slice that is not past its check', async (t) => {
  const { moduleDir, context } = await setup(t, { status: 'implementing' })
  await assert.rejects(() => evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '手动编译通过'
  }, context), /不能登记证据/)
})

test('registration is allowed while the Slice is under review', async (t) => {
  const { moduleDir, context } = await setup(t, { status: 'reviewing' })
  const result = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '补充的编译说明'
  }, context)
  assert.equal(result.ok, true)
})

test('missingExternalEvidence lists external items and ignores stale evidence', () => {
  const workspace = {
    build: [{ name: 'Unity 编译', external: true }, { name: '引擎编译', external: true }],
    tests: [{ name: '单元测试', command: 'node --test' }]
  }
  const slice = {
    checks: [{ n: 2 }],
    verifications: [
      { kind: 'build', name: 'Unity 编译', check: 2, passed: true, stale: false },
      { kind: 'build', name: '引擎编译', check: 2, passed: true, stale: true }
    ]
  }
  assert.deepEqual(missingExternalEvidence(slice, workspace), ['引擎编译'])
  slice.verifications.push({ kind: 'build', name: '引擎编译', check: 1, passed: true, stale: false })
  assert.deepEqual(missingExternalEvidence(slice, workspace), ['引擎编译'])
  slice.verifications.push({ kind: 'build', name: '引擎编译', check: 2, passed: true, stale: false })
  assert.deepEqual(missingExternalEvidence(slice, workspace), [])
})

test('requires a check before registering evidence', async (t) => {
  const { moduleDir, context } = await setup(t)
  const module = await readModuleFile(moduleDir)
  module.slices[0].checks = []
  await writeJson(join(moduleDir, 'module.json'), module)
  await assert.rejects(() => evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '手动编译通过'
  }, context), /还没有检查记录/)
})
// ---------------------------------------------------------------------------
// End-to-end wiring: external build evidence through `check` / `evidence-add`.
// ---------------------------------------------------------------------------

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } },
  snapshotWarnMB: 500
}
const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

function makeTool({ teams, tools, config = CONFIG }) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

function design() {
  return {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: []
  }
}

async function setupWorld(t) {
  const root = await tempDir(t)
  const repo = await initGitRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/shared.js', 'export const value = 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = makeAgentTeams()
  const tools = makeTools()
  const tool = makeTool({ teams: board.teams, tools })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [{ name: 'Unity 编译', external: true }],
      tests: []
    }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  const task = board.teams.getTask(EXEC.agent, started.designTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: started.designTaskId, expectedRevision: task.revision, action: 'claim' })
  await writeFileIn(moduleDir, 'S01/design.md', '# S01 设计稿\n')
  await writeFile(join(moduleDir, 'S01/design.json'), `${JSON.stringify(design(), null, 2)}\n`, 'utf8')
  await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, EXEC)
  const confirmed = await tool.execute({
    action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  const implTaskId = confirmed.implTaskId ?? board.teams.listTasks().find((item) => item.subject.includes('实现')).id
  const implTask = board.teams.getTask(EXEC.agent, implTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: implTaskId, expectedRevision: implTask.revision, action: 'claim' })
  await writeFileIn(repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(join(moduleDir, 'S01/results/S01-impl.json'), { filesTouched: ['src/shared.js'] })
  const checked = await tool.execute({
    action: 'check', moduleDir, sliceId: 'S01', resultPath: join(moduleDir, 'S01/results/S01-impl.json')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return { root, repo, moduleDir, tool }
}

function resultPathOf(moduleDir) {
  return join(moduleDir, 'S01/results/S01-impl.json')
}

test('a check passes without an external build, but the report waits for its evidence', async (t) => {
  const world = await setupWorld(t)
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /缺少「Unity 编译」的证据/
  )
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].verifications.length, 0)

  const added = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  const withEvidence = await readModule(world.moduleDir)
  assert.equal(withEvidence.slices[0].verifications.length, 1)
  assert.equal(withEvidence.slices[0].verifications[0].by, 'lead')
  assert.equal(withEvidence.slices[0].verifications[0].passed, true)

  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
})

test('a passing evidence with a compile error in the output is refused', async (t) => {
  const world = await setupWorld(t)
  await assert.rejects(
    () => world.tool.execute({
      action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
      evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'error CS0103: name missing'
    }, EXEC),
    /输出里有编译错误/
  )
})

test('a failed external build sends the work back', async (t) => {
  const world = await setupWorld(t)
  const result = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: false, output: 'Build failed: Assets/Player.cs(3,5): error CS1002'
  }, EXEC)
  assert.equal(result.ok, false)
  assert.equal(result.sendBack, true)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].checks[0].passed, false)
})

test('user-provided evidence needs the user quote', async (t) => {
  const world = await setupWorld(t)
  await assert.rejects(
    () => world.tool.execute({
      action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
      evidenceKind: 'build', by: 'user', name: 'Unity 编译', passed: true
    }, EXEC),
    /userQuote/
  )
})

test('a screenshot evidence is copied next to the Slice', async (t) => {
  const world = await setupWorld(t)
  const shot = join(world.root, 'shot.png')
  await writeFile(shot, 'fake png bytes', 'utf8')
  const result = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'screenshot', by: 'lead', files: [shot], caption: '改后的界面'
  }, EXEC)
  assert.equal(result.ok, true, result.text ?? result.reason)
  const stored = await readModule(world.moduleDir)
  const record = stored.slices[0].verifications[0]
  assert.equal(record.kind, 'screenshot')
  assert.equal(record.files.length, 1)
  assert.ok(record.files[0].includes('evidence'))
  assert.ok((await stat(record.files[0])).isFile())
})

test('evidence cannot be registered after the work tree changed', async (t) => {
  const world = await setupWorld(t)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await assert.rejects(
    () => world.tool.execute({
      action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
      evidenceKind: 'manual', by: 'lead', caption: '手动编译通过'
    }, EXEC),
    /检查之后工作区又变了/
  )
})

test('a new check marks old evidence stale and the missing evidence comes back', async (t) => {
  const world = await setupWorld(t)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 4\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].verifications[0].stale, true)
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /缺少「Unity 编译」的证据/
  )
})

test('the report names who provided the external evidence', async (t) => {
  const world = await setupWorld(t)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, findings: [] }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01/report.md'), 'utf8')
  assert.ok(markdown.includes('Lead 转交'))
  assert.ok(markdown.includes('通过'))
})
test('evidence-add reads the record the module names and refuses a record of another run', async (t) => {
  const { moduleDir, checkFile: oldPath, context } = await setup(t)
  const privatePath = join(moduleDir, SLICE, 'check-1.run-a.json')
  const stored = await readModuleFile(moduleDir)
  stored.slices[0].checks[0].runId = 'run-a'
  stored.slices[0].checks[0].checkFile = privatePath
  await writeJson(join(moduleDir, 'module.json'), stored)
  const record = JSON.parse(await readFile(oldPath, 'utf8'))
  await writeJson(privatePath, { ...record, runId: 'run-a' })
  // The old shared name is gone, so an evidence-add that fell back to it would fail outright.
  await rm(oldPath, { force: true })

  const added = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'lead',
    name: 'Unity 编译',
    passed: true,
    output: 'Build finished with no errors.\n'
  }, context)
  assert.equal(added.ok, true, added.text ?? added.reason)
  assert.equal(added.checkFile, privatePath)
  const written = JSON.parse(await readFile(privatePath, 'utf8'))
  assert.equal(written.runId, 'run-a')
  // The record is evidence of one run and is never rewritten by a later evidence registration.
  assert.equal(Array.isArray(written.verifications) ? written.verifications.length : 0, 0)
  const afterAdd = await readModuleFile(moduleDir)
  assert.equal(evidenceOfCheck(afterAdd.slices[0], 1).length, 1)
  await assert.rejects(() => stat(oldPath), /ENOENT/)

  // The module now names another run: the same evidence is refused instead of being added to it.
  stored.slices[0].checks[0].runId = 'run-b'
  await writeJson(join(moduleDir, 'module.json'), stored)
  await assert.rejects(
    () => evidenceAdd({
      moduleDir,
      sliceId: SLICE,
      evidenceKind: 'build',
      by: 'lead',
      name: 'Unity 编译',
      passed: true,
      output: 'Build finished with no errors.\n'
    }, context),
    /不是同一次运行/
  )

  // A record without a run mark of its own cannot be shown to belong to the module's run either.
  stored.slices[0].checks[0].runId = 'run-a'
  await writeJson(join(moduleDir, 'module.json'), stored)
  const { runId, ...bare } = written
  await writeJson(privatePath, bare)
  await assert.rejects(
    () => evidenceAdd({
      moduleDir,
      sliceId: SLICE,
      evidenceKind: 'build',
      by: 'lead',
      name: 'Unity 编译',
      passed: true,
      output: 'Build finished with no errors.\n'
    }, context),
    /不是同一次运行/
  )
})

test('two evidence registrations of one run both survive and the record stays as the check wrote it', async (t) => {
  const { moduleDir, checkFile, context } = await setup(t)
  const before = await readFile(checkFile, 'utf8')
  // A held evidence registration and a second one that arrives while the first is finished: with the
  // record as a second copy of the evidence, the later write could put the older view back.
  const first = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '第一次补充'
  }, context)
  assert.equal(first.ok, true, first.text ?? first.reason)
  const second = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '第二次补充'
  }, context)
  assert.equal(second.ok, true, second.text ?? second.reason)

  const slice = (await readModuleFile(moduleDir)).slices[0]
  const captions = evidenceOfCheck(slice, 1).map((record) => record.caption)
  assert.deepEqual(captions, ['第一次补充', '第二次补充'])
  // The one record of the run is immutable once published: the evidence of this check has one source.
  assert.equal(await readFile(checkFile, 'utf8'), before)
})

test('a failing evidence keeps the record as the check wrote it and the refusal in the module', async (t) => {
  const { moduleDir, checkFile, context } = await setup(t)
  const before = await readFile(checkFile, 'utf8')
  const fail = {
    moduleDir, sliceId: SLICE, evidenceKind: 'build', by: 'user', name: 'Unity 编译',
    passed: false, output: 'LNK1104: cannot open file'
  }
  const result = await evidenceAdd({ ...fail, userQuote: '第一次没通过' }, context)
  assert.equal(result.ok, false)
  assert.equal(result.sendBack, true)
  const slice = (await readModuleFile(moduleDir)).slices[0]
  assert.equal(slice.checks[0].passed, false)
  assert.equal(slice.checks[0].evidenceFailures.length, 1)
  assert.equal(evidenceOfCheck(slice, 1).filter((record) => record.passed === false).length, 1)
  // The verdict lives in one place: the record the check published is not edited afterwards.
  assert.equal(await readFile(checkFile, 'utf8'), before)

  // A second registration in the state the first one left behind is refused outright, so it cannot
  // put an older view of the evidence back over the newer one.
  await assert.rejects(
    () => evidenceAdd({ ...fail, userQuote: '第二次没通过' }, context),
    /现在不能登记证据/
  )
  assert.equal(await readFile(checkFile, 'utf8'), before)
})

test('two registrations of the same external item keep both originals', async (t) => {
  const { moduleDir, context } = await setup(t)
  const first = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'build', by: 'lead', name: 'Unity 编译',
    passed: true, output: '第一次的原始输出'
  }, context)
  assert.equal(first.ok, true, first.text ?? first.reason)
  const second = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'build', by: 'lead', name: 'Unity 编译',
    passed: true, output: '第二次的原始输出'
  }, context)
  assert.equal(second.ok, true, second.text ?? second.reason)

  const slice = (await readModuleFile(moduleDir)).slices[0]
  const rows = evidenceOfCheck(slice, 1)
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].logPath, rows[1].logPath, '两条证据不能共用同一个日志文件')
  // Both originals are still there, each with its own text: the second registration did not replace the
  // first one's raw output.
  assert.equal(await readFile(rows[0].logPath, 'utf8'), '第一次的原始输出')
  assert.equal(await readFile(rows[1].logPath, 'utf8'), '第二次的原始输出')
})

test('an attachment of the same name registered by a loser is its own orphan and never touches the winner', async (t) => {
  const { dir, moduleDir, context } = await setup(t)
  // Same basename in two different source directories: the copy target is the same name as the winner's,
  // so only the per-registration id keeps them apart.
  const firstSource = join(dir, 'first')
  const secondSource = join(dir, 'second')
  await mkdir(firstSource)
  await mkdir(secondSource)
  const shotA = join(firstSource, 'shot.png')
  const shotB = join(secondSource, 'shot.png')
  await writeFile(shotA, 'first-png')
  await writeFile(shotB, 'second-png')
  const first = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'screenshot', by: 'user', files: [shotA], caption: '第一张'
  }, context)
  assert.equal(first.ok, true, first.text ?? first.reason)
  const before = (await readModuleFile(moduleDir)).slices[0].verifications[0].files[0]
  const evidenceDir = dirname(before)
  const namesBefore = (await readdir(evidenceDir)).sort()

  // The module is held by another session before the second registration starts, so the registration gets
  // as far as writing its own attachment and then blocks on the state comparison - no timing guesswork.
  const held = await holdModuleLock(moduleDir, { token: 'other-session' })
  const pending = evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'screenshot', by: 'user', files: [shotB], caption: '第二张'
  }, context).then((value) => ({ value }), (error) => ({ error }))
  // The barrier is the second attachment appearing on disk, under its own name.
  const deadline = Date.now() + 20_000
  for (;;) {
    const names = await readdir(evidenceDir)
    if (names.length > namesBefore.length) break
    assert.ok(Date.now() < deadline, '第二个附件应当先写出来')
    await new Promise((resolve) => { setTimeout(resolve, 5) })
  }
  const orphanName = (await readdir(evidenceDir)).filter((name) => !namesBefore.includes(name))[0]
  // While the registration waits for the lock, the module is moved on under the lock holder's control.
  const stored = await readModuleFile(moduleDir)
  await writeJson(join(moduleDir, 'module.json'), { ...stored, revision: stored.revision + 1 })
  await held.release()

  const outcome = await pending
  assert.ok(outcome.error !== undefined, '版本变了以后不能再追加到模块里')
  assert.match(String(outcome.error.message), /别的会话刚改过这个模块/)
  // The winner's original is byte-for-byte what it was, and the loser left exactly one file of its own.
  assert.equal(await readFile(before, 'utf8'), 'first-png')
  assert.equal(await readFile(join(evidenceDir, orphanName), 'utf8'), 'second-png')
  assert.notEqual(join(evidenceDir, orphanName), before)
  const after = (await readModuleFile(moduleDir)).slices[0]
  assert.equal(after.verifications.length, 1)
  assert.equal(after.verifications[0].files[0], before)
})
