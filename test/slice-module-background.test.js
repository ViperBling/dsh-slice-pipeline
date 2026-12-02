import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claimRun, isRunning, releaseRun, runKey, startCheckJob } from '../lib/slice-module/background.js'
import { pathKey } from '../lib/slice-module/fs-utils.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { fakeJobs } from './helpers/fake-jobs.js'
import { holdModuleLock, waitForFiles } from './helpers/dual-process.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, tempDir, writeDelivery,
  writeFileIn
} from './helpers/slice-module.js'

const MODULE_DIR = 'C:/tmp/module'
const SLICE_ID = 'S01'

test('runKey joins the normalized module dir and the slice id', () => {
  assert.equal(runKey(MODULE_DIR, SLICE_ID), `${pathKey(MODULE_DIR)}\n${SLICE_ID}`)
  assert.equal(runKey(MODULE_DIR, SLICE_ID), runKey('C:\\tmp\\module', SLICE_ID))
  assert.notEqual(runKey(MODULE_DIR, SLICE_ID), runKey(MODULE_DIR, 'S02'))
})

test('claimRun rejects a second claim and releaseRun clears it', () => {
  const key = runKey(MODULE_DIR, 'S10')
  assert.equal(isRunning(key), false)
  claimRun(key)
  assert.equal(isRunning(key), true)
  assert.throws(() => claimRun(key), /已经在跑/)
  releaseRun(key)
  assert.equal(isRunning(key), false)
  assert.doesNotThrow(() => claimRun(key))
  releaseRun(key)
})

test('startCheckJob forwards the job spec, progress and the completed outcome', async () => {
  const jobs = fakeJobs()
  let observedSignal
  const jobId = startCheckJob({
    jobs,
    owner: 'agent-1',
    label: '第 1 次检查',
    work: async ({ signal, progress }) => {
      observedSignal = signal
      progress('第 1/1 条：构建')
      return { status: 'completed', detail: '检查通过', result: '通过' }
    }
  })
  assert.equal(jobId, 'job-1')
  const record = jobs.get(jobId)
  assert.equal(record.spec.kind, 'slice-check')
  assert.equal(record.spec.label, '第 1 次检查')
  assert.equal(record.spec.owner, 'agent-1')
  assert.deepEqual(record.progress, ['第 1/1 条：构建'])
  assert.equal(observedSignal instanceof AbortSignal, true)
  assert.deepEqual(await jobs.wait(jobId), { status: 'completed', detail: '检查通过', result: '通过' })
})

test('cancel aborts the signal and the work can report a killed outcome', async () => {
  const jobs = fakeJobs()
  const jobId = startCheckJob({
    jobs,
    owner: 'agent-1',
    label: '第 2 次检查',
    work: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ status: 'killed', detail: '检查被手动停止' }), { once: true })
    })
  })
  assert.equal(isRunning('unrelated'), false)
  jobs.cancel(jobId, '手动停止')
  assert.deepEqual(await jobs.wait(jobId), { status: 'killed', detail: '检查被手动停止' })
})

test('a throwing work function becomes a failed outcome', async () => {
  const jobs = fakeJobs()
  const jobId = startCheckJob({
    jobs,
    owner: 'agent-1',
    label: '第 3 次检查',
    work: async () => {
      throw new Error('boom')
    }
  })
  assert.deepEqual(await jobs.wait(jobId), { status: 'failed', detail: 'boom' })
})

test('a throwing jobs service propagates to the caller', () => {
  const jobs = {
    start() {
      throw new Error('没有任务控制器')
    }
  }
  assert.throws(() => startCheckJob({ jobs, owner: 'a', label: 'x', work: async () => ({}) }), /没有任务控制器/)
})

// ---------------------------------------------------------------------------
// End-to-end wiring: `check` with the background jobs service.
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

function makeTool({ teams, tools, jobs, config = CONFIG }) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    getJobs: jobs === null ? undefined : () => jobs,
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

async function setupWorld(t, { tests = [], build = [], jobs = null, config = CONFIG } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/shared.js', 'export const value = 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, jobs, config })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build,
      tests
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
  return { root, repo, moduleDir, tool, teams: board.teams, tools }
}

function resultPathOf(moduleDir) {
  return join(moduleDir, 'S01/results/S01-impl.json')
}

test('a background check returns at once and finishes through the job notification', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '单元测试', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir), run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(started.background, true)
  assert.ok(typeof started.jobId === 'string' && started.jobId !== '')
  const checking = await readModule(world.moduleDir)
  assert.equal(checking.slices[0].status, 'checking')
  assert.equal(checking.slices[0].pendingCheck.n, 1)
  assert.equal(checking.slices[0].pendingCheck.background, true)
  assert.equal(checking.slices[0].pendingCheck.jobId, started.jobId)

  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'completed')
  assert.ok(outcome.detail.includes('通过'))
  const finished = await readModule(world.moduleDir)
  assert.equal(finished.slices[0].status, 'checked')
  assert.equal(finished.slices[0].pendingCheck, null)
  assert.equal(finished.slices[0].checks[0].passed, true)
})

test('killing a background check records a failed check and frees the Slice', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '长的测试', command: 'node -e "setTimeout(() => {}, 60000)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir), run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  jobs.cancel(started.jobId, '手动停止')
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'killed')
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].pendingCheck, null)
  assert.equal(stored.slices[0].checks[0].passed, false)
  assert.equal(isRunning(runKey(world.moduleDir, 'S01')), false)
})

test('a restarted session resumes a check whose pending record has no running job', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '单元测试', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  })
  // Leftover state from a crashed session: `checking` in the module, nothing registered in memory.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].status = 'checking'
  stored.slices[0].pendingCheck = { n: 1, jobId: 'gone-job', startedAt: '2026-02-03T04:00:00.000Z', fromStatus: 'implementing', background: true }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const resumed = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(resumed.ok, true, resumed.text ?? resumed.reason)
  assert.ok(resumed.text.includes('已作废'))
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'checked')
  assert.equal(after.slices[0].checks.length, 1)
  assert.equal(after.slices[0].pendingCheck, null)
})

test('a check is refused while the same Slice already runs in the background', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '长的测试', command: 'node -e "setTimeout(() => {}, 60000)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir), run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await assert.rejects(
    () => world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
    }, EXEC),
    /还在跑/
  )
  jobs.cancel(started.jobId, '收尾')
  await jobs.wait(started.jobId)
})

test('a background check without a jobs service is refused instead of running in the foreground', async (t) => {
  const world = await setupWorld(t, {
    jobs: null,
    tests: [{ name: '单元测试', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  })
  const before = await readModule(world.moduleDir)
  await assert.rejects(
    () => world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir), run_in_background: true
    }, EXEC),
    /后台任务服务不可用/
  )
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.equal(after.slices[0].status, 'implementing')
})

test('a jobs service that refuses to start leaves the Slice able to check again', async (t) => {
  const world = await setupWorld(t, {
    jobs: { start() { throw new Error('没有任务控制器') } },
    tests: [{ name: '单元测试', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
  })
  await assert.rejects(
    () => world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir), run_in_background: true
    }, EXEC),
    /后台任务没起来.*没有任务控制器/
  )
  assert.equal(isRunning(runKey(world.moduleDir, 'S01')), false)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
})

test('a background command that changes the source makes its own check fail', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, { jobs, tests: [{ name: '改动源文件的测试', command: 'node -e "require(\'node:fs\').appendFileSync(\'src/shared.js\', \'// moved during the check\\\\n\')"', timeoutMinutes: 30 }] })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir), run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'completed')
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].checks[0].passed, false)
  assert.ok(stored.slices[0].checks[0].lockSuspected === false)
  assert.ok(stored.slices[0].verifications.some((item) => item.stale === true))
})

test('a build log that mentions a locked file asks the user instead of sending work back', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, { jobs, build: [{ name: '编译', command: 'node -e "console.error(\'LNK1104: cannot open file a.obj; being used by another process\'); process.exit(1)"', timeoutMinutes: 30 }] })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(started.ok, false)
  assert.equal(started.needsUser, true)
  assert.ok(started.text.includes('文件被占用'))
  assert.ok(started.text.includes('不用发回 Tasker'))
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].checks[0].lockSuspected, true)
})
test('a stop that lands on a lock-suspected run is reported as stopped, with the lock advice', async (t) => {
  const jobs = fakeJobs()
  // The build fails at once because a file is held by the editor, so the run itself was never cancelled:
  // what arrives later is a stop that has to be seen during the write-back.
  const markerDir = await tempDir(t, 'marker-')
  const marker = join(markerDir, 'build-done.txt')
  const world = await setupWorld(t, {
    jobs,
    build: [{
      name: '编译',
      command: 'node -e "require(\'node:fs\').writeFileSync(process.env.HOLD_MARKER, \'done\'); '
        + 'console.error(\'LNK1104: cannot open file a.obj; being used by another process\'); process.exit(1)"',
      timeoutMinutes: 30
    }]
  })
  const previous = process.env.HOLD_MARKER
  process.env.HOLD_MARKER = marker
  t.after(() => {
    if (previous === undefined) delete process.env.HOLD_MARKER
    else process.env.HOLD_MARKER = previous
  })

  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // Phase barrier: the build is over, so the run can only be waiting for the module lock now.
  await waitForFiles(markerDir, /^build-done\.txt$/, 1)
  const held = await holdModuleLock(world.moduleDir, { token: 'lead-session' })
  t.after(() => held.release())
  // The stop is decided while the write-back is still blocked, so the run cannot publish a passing verdict
  // and the commands were not the thing that was cancelled.
  jobs.cancel(started.jobId, '手动停止')
  await held.release()
  const outcome = await jobs.wait(started.jobId)

  // A check the user stopped is stopped: the job may not come back as an ordinary "waiting for you".
  assert.equal(outcome.status, 'killed', JSON.stringify(outcome))
  assert.match(String(outcome.detail), /被手动停止/)
  // The advice about the held files comes along, after the stop, and the two are not confused.
  const text = String(outcome.result)
  assert.ok(text.includes('文件被占用'), text)
  assert.ok(text.includes('被手动停止'), text)
  assert.ok(text.indexOf('被手动停止') < text.indexOf('文件被占用'), text)

  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].pendingCheck, null)
  const published = stored.slices[0].checks.at(-1)
  assert.equal(published.passed, false)
  assert.equal(published.lockSuspected, true)
  // The record the module points at says the same thing as the job did: one run, one verdict.
  const record = JSON.parse(await readFile(published.checkFile, 'utf8'))
  assert.equal(record.stopped, true)
  assert.equal(record.passed, false)
  assert.equal(isRunning(runKey(world.moduleDir, 'S01')), false)
})
