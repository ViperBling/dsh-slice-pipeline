import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { neededSlots } from '../lib/slice-module/board.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { fakeJobs } from './helpers/fake-jobs.js'
import {
  commitAll, fakeAgentTeams, fakeTools, fileAgentTeams, initParams, initRepo, outlineSlices,
  reviewResult, tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import { hostname } from 'node:os'
import { ACTION_FIXTURE, runFixture, twoProcessGate, waitForFiles } from './helpers/dual-process.js'
import { interruptCheck, patchModule, reviewRecord, storedIssue } from './helpers/pending-check.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
}

function makeTool({ teams, tools, jobs = null, config = CONFIG }) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    getJobs: jobs === null ? undefined : () => jobs,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

/** A repository with two functions, plus an initialised module and an approved two-slice outline. */
async function setupWorld(t, {
  design = {},
  build = [],
  tests = [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }],
  jobs = null,
  boardState = null
} = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 1;',
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  // A shared board state file is what makes the side effects of one run visible to a test that ran the
  // action in another process; the in-memory board is the default everywhere else.
  const board = boardState === null ? fakeAgentTeams() : fileAgentTeams(boardState)
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, jobs })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build, tests }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  const task = board.teams.getTask(EXEC.agent, started.designTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: started.designTaskId, expectedRevision: task.revision, action: 'claim' })
  await writeFileIn(moduleDir, 'S01/design.md', '# 设计稿\n')
  await writeFile(join(moduleDir, 'S01/design.json'), `${JSON.stringify({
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
  await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, EXEC)
  await tool.execute({ action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做' }, EXEC)
  const implTaskId = board.teams.listTasks().find((item) => item.subject.includes('实现')).id
  const implTask = board.teams.getTask(EXEC.agent, implTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: implTaskId, expectedRevision: implTask.revision, action: 'claim' })
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 2;',
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
  await writeDelivery(resultPathOf(moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  return { root, repo, moduleDir, tool, teams: board.teams, tools }
}

function resultPathOf(moduleDir, sliceId = 'S01') {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Path of the record the module names for the last check of one Slice. */
async function lastCheckFileOf(moduleDir, sliceId = 'S01') {
  const stored = await readModule(moduleDir)
  const slice = stored.slices.find((item) => item?.id === sliceId)
  const last = (Array.isArray(slice?.checks) ? slice.checks : []).at(-1)
  assert.ok(last && typeof last.checkFile === 'string', '模块里应当记下这次检查的记录文件')
  return last.checkFile
}

/** Run one check action in the foreground. */
async function runCheck(world) {
  return world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
}

/** Render one review round and write the result the Reviewer would hand back. */
async function reviewRound(world, body = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...body }))
  return rendered
}

// ---------------------------------------------------------------------------
// A check that resumes out of a stop, a check another session takes over, and a
// stop that lands while the command is still closing.
// ---------------------------------------------------------------------------

const FIX_ISSUES = { round: 1, part: 'S01', issues: [{ id: 'S01-R1-1', severity: 'red', issue: '有一个问题' }] }

/**
 * Put the Slice into the state a broken-off fix round leaves behind: `checking` with a pending
 * record that remembers the fix round, one round already taken back and one open problem.
 */
async function interruptFixRound(world) {
  const before = await readModule(world.moduleDir)
  await interruptCheck(world.moduleDir, {
    sliceId: 'S01',
    fromStatus: 'fixing',
    n: 2,
    reviews: [reviewRecord({ commit: before.slices[0].checks[0].commit, ingestedAt: '2026-02-03T04:01:00.000Z' })],
    issues: [storedIssue()]
  })
  await writeFile(join(world.moduleDir, 'S01', 'S01-R1-issues.json'), `${JSON.stringify(FIX_ISSUES, null, 2)}\n`, 'utf8')
}

/** The delivery of the fix round: one answer per open problem, optionally with a scope request. */
function fixDelivery(extra = {}) {
  return {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '加了判断' }],
    ...extra
  }
}

/**
 * Wait until the running check has written its pending claim, then take the check over the way a
 * second process would: finish check 1 with its own evidence while the first run is still busy with its
 * commands. Everything here is synchronous and atomic, so the takeover cannot be interleaved with the
 * check that is finishing; the barrier is a real state of the module, not a delay.
 * @param options - `{ moduleDir, sliceDir, otherRecord }`
 * @returns the pending claim the first run had at that moment
 */
function takeOverWhileChecking({ moduleDir, sliceDir, otherRecord }) {
  const file = join(moduleDir, 'module.json')
  const deadline = Date.now() + 20_000
  return new Promise((resolve, reject) => {
    const poll = () => {
      let stored
      try {
        stored = JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        reject(error)
        return
      }
      const slice = stored.slices[0]
      const held = slice.pendingCheck
      if (held === null || held === undefined) {
        if (Date.now() > deadline) {
          reject(new Error('没有等到本运行的检查认领'))
          return
        }
        setTimeout(poll, 5)
        return
      }
      try {
        slice.pendingCheck = null
        slice.status = 'checked'
        const otherFile = join(sliceDir, 'check-1.other-run.json')
        slice.checks = [{
          n: 1,
          runId: 'other-run',
          at: otherRecord.at,
          commit: slice.snapshots.base,
          resultPath: '',
          passed: true,
          checkFile: otherFile,
          fromStatus: 'implementing',
          lockSuspected: false
        }]
        writeJsonAndRename(file, stored)
        writeJsonAndRename(otherFile, otherRecord)
        resolve(held)
      } catch (error) {
        reject(error)
      }
    }
    setTimeout(poll, 5)
  })
}

/** Replace one JSON file the way another process would: a temporary file, then a rename over it. */
function writeJsonAndRename(filePath, value) {
  const temp = `${filePath}.other.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temp, filePath)
}

// ---------------------------------------------------------------------------
// Checks that were interrupted, stopped by hand, or overtaken by another action.
// ---------------------------------------------------------------------------

test('a check that resumes from a review round voids the round that never came back', async (t) => {
  const world = await setupWorld(t, { jobs: fakeJobs() })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const before = await readModule(world.moduleDir)
  await interruptCheck(world.moduleDir, {
    sliceId: 'S01',
    fromStatus: 'reviewing',
    n: 2,
    reviews: [reviewRecord({ commit: before.slices[0].checks[0].commit, resultPath: null })]
  })

  const resumed = await runCheck(world)
  assert.equal(resumed.ok, true, resumed.text ?? resumed.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
  assert.equal(stored.slices[0].pendingCheck, null)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)
  assert.ok(String(stored.slices[0].reviews[0].invalidatedReason).length > 0)
})

test('a check that resumes from a fix round still checks the replies', async (t) => {
  const world = await setupWorld(t, { jobs: fakeJobs() })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await interruptCheck(world.moduleDir, {
    sliceId: 'S01',
    fromStatus: 'fixing',
    n: 2,
    reviews: [reviewRecord({ ingestedAt: '2026-02-03T04:01:00.000Z' })],
    issues: [storedIssue()]
  })
  await writeFile(join(world.moduleDir, 'S01', 'S01-R1-issues.json'), `${JSON.stringify({
    round: 1, part: 'S01', issues: [{ id: 'S01-R1-1', severity: 'red', issue: '有一个问题' }]
  }, null, 2)}\n`, 'utf8')

  const resumed = await runCheck(world)
  assert.equal(resumed.ok, false, resumed.text ?? '')
  assert.ok(String(resumed.text).includes('缺少对 S01-R1-1 的答复'), String(resumed.text))
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  assert.equal(stored.slices[0].checks[1].passed, false)
})

test('a stop that arrives before the first command is not a passing check', async (t) => {
  const inner = fakeJobs()
  // Cancels the job in the window between `jobs.start` and the pending record being written, which is
  // the only window where no command has started yet.
  const jobs = {
    ...inner,
    start(spec) {
      let control
      const once = {
        ...spec,
        run(handle) {
          control = spec.run(handle)
          queueMicrotask(() => control.cancel('手动停止'))
          return { cancel: (reason) => control.cancel(reason), done: control.done }
        }
      }
      return inner.start(once)
    }
  }
  const world = await setupWorld(t, { jobs })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'killed')
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].checks[0].passed, false)
  const record = JSON.parse(await readFile(await lastCheckFileOf(world.moduleDir), 'utf8'))
  assert.ok(record.failures.some((item) => String(item).includes('检查被手动停止')), JSON.stringify(record.failures))
  assert.ok(String(outcome.result).includes('被手动停止'), String(outcome.result))
})

test('a killed background check counts no dispatch and keeps the board alone', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '长的测试', command: 'node -e "setTimeout(() => {}, 60000)"', timeoutMinutes: 30 }]
  })
  const before = await readModule(world.moduleDir)
  const dispatchesBefore = before.slices[0].usage?.['S01']?.dispatches ?? 0
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  jobs.cancel(started.jobId, '手动停止')
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'killed')
  assert.ok(String(outcome.result).includes('不算派发'), String(outcome.result))
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].usage?.['S01']?.dispatches ?? 0, dispatchesBefore)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].pendingCheck, null)
})

test('a background check whose module changed during the commands writes the failure back', async (t) => {
  const jobs = fakeJobs()
  const script = [
    "const fs = require('node:fs')",
    'const p = process.env.CHECK_MODULE',
    "const value = JSON.parse(fs.readFileSync(p, 'utf8'))",
    "value.slices[0].scope.push('extra/')",
    "fs.writeFileSync(p, JSON.stringify(value, null, 2))"
  ].join(';')
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '改模块的测试', command: `node -e "${script}"`, timeoutMinutes: 30 }]
  })
  process.env.CHECK_MODULE = join(world.moduleDir, 'module.json')
  t.after(() => { delete process.env.CHECK_MODULE })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'completed')
  assert.ok(String(outcome.detail).includes('没通过'), String(outcome.detail))
  const stored = await readModule(world.moduleDir)
  // The run is not dropped: the Slice is freed, the check is recorded and the evidence is stale.
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].pendingCheck, null)
  assert.equal(stored.slices[0].checks.length, 1)
  assert.equal(stored.slices[0].checks[0].passed, false)
  assert.ok(stored.slices[0].verifications.some((item) => item.stale === true))
})

test('a result that comes back to another run is discarded instead of overwriting it', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '慢一点的测试', command: 'node -e "setTimeout(() => {}, 600)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // Another session resumed the same interrupted check and wrote a pending record of its own.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].pendingCheck = { ...stored.slices[0].pendingCheck, runId: 'other-run' }
  })
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'completed')
  assert.ok(String(outcome.result).includes('被别的动作改过'), String(outcome.result))
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].checks.length, 0)
  assert.equal(stored.slices[0].pendingCheck.runId, 'other-run')
  // The losing run never got as far as writing a check file over the winner's.
  await assert.rejects(() => stat(join(world.moduleDir, 'S01', 'check-1.json')), /ENOENT/)
})

test('a check that cannot run commands refuses to write back after the Slice changed', async (t) => {
  const world = await setupWorld(t, { tests: [], build: [] })
  // Another action switches the Slice to `reviewing` while this check is still preparing. The patch
  // of this run landing on disk is the phase the check has just passed, so the switch is timed by a
  // real step of the check instead of by a delay.
  const sliceDir = join(world.moduleDir, 'S01')
  let watcher
  const changed = new Promise((resolve, reject) => {
    watcher = setInterval(() => {
      readdir(sliceDir).then(async (names) => {
        if (!names.some((name) => /^patch-1\..+\.patch$/.test(name))) return
        clearInterval(watcher)
        try {
          await patchModule(world.moduleDir, (stored) => {
            stored.slices[0].status = 'reviewing'
          })
        } catch (error) {
          reject(error)
          return
        }
        resolve()
      }).catch(() => {})
    }, 1)
  })
  t.after(() => clearInterval(watcher))
  const checkPromise = world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC).catch((error) => error)
  await changed
  const outcome = await checkPromise
  assert.ok(outcome instanceof Error, '检查应当被拒')
  assert.match(outcome.message, /检查期间被别的动作改过/)
  const stored = await readModule(world.moduleDir)
  // Nothing was written back: the other action's status stands and no check was recorded.
  assert.equal(stored.slices[0].status, 'reviewing')
  assert.equal(stored.slices[0].checks.length, 0)
})

test('the status line and the next step tell a running check apart from a broken one', async (t) => {
  const world = await setupWorld(t)
  await interruptCheck(world.moduleDir, { sliceId: 'S01', fromStatus: 'implementing', n: 1 })
  const shown = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(shown.ok, true, shown.text ?? shown.reason)
  assert.ok(String(shown.text).includes('检查中'), String(shown.text))
  assert.ok(String(shown.text).includes('后台任务 gone-job'), String(shown.text))
  assert.ok(String(shown.text).includes('重新 check'), String(shown.text))
})

test('the task slots of a running check follow the status it came from', () => {
  const pending = (fromStatus) => ({ n: 1, jobId: 'job', runId: 'run', startedAt: 'now', fromStatus, background: true })
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('fixing') }), ['fix'])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('reviewing') }), ['review'])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('checked') }), [])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('reviewed') }), [])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('delivered') }), ['impl'])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('implementing') }), ['impl'])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: pending('checking') }), ['impl'])
  assert.deepEqual(neededSlots({ status: 'checking', pendingCheck: null }), ['impl'])
  assert.deepEqual(neededSlots({ status: 'checked' }), [])
  assert.deepEqual(neededSlots({ status: 'fixing' }), ['fix'])
})

test('a scope stop during a fix round keeps the fix round and the answers', async (t) => {
  const world = await setupWorld(t, { jobs: fakeJobs() })
  await runCheck(world)
  await interruptFixRound(world)
  await writeDelivery(resultPathOf(world.moduleDir), fixDelivery({
    scopeRequests: [{ paths: ['tools/extra.js'], reason: '这个文件也得改' }]
  }))

  const stopped = await runCheck(world)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  let stored = await readModule(world.moduleDir)
  // The stop records where the check really came from, and the pending record of the run that broke
  // off is gone instead of being inherited by whatever comes next.
  assert.equal(stored.slices[0].status, 'blocked')
  assert.equal(stored.slices[0].blockedReason.kind, 'scope')
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'fixing')
  assert.equal(stored.slices[0].pendingCheck, null)
  assert.equal(stored.stops.at(-1).fromStatus, 'fixing')

  // The Tasker withdraws the request and keeps its answers; the Lead checks again from the stop.
  await writeDelivery(resultPathOf(world.moduleDir), fixDelivery())
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  stored = await readModule(world.moduleDir)
  const slice = stored.slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.checks.at(-1).passed, true)
  assert.equal(slice.checks.at(-1).fromStatus, 'fixing')
  // The answers are checked and written back instead of being dropped as a plain implementation run.
  assert.equal(slice.issues[0].status, 'claimed-fixed')
  assert.equal(slice.issues[0].replies.length, 1)
  assert.equal(slice.issues[0].replies[0].id, 'S01-R1-1')
})

test('a scope stop during a fix round is lifted straight back into the fix round', async (t) => {
  const world = await setupWorld(t, { jobs: fakeJobs() })
  await runCheck(world)
  await interruptFixRound(world)
  await writeDelivery(resultPathOf(world.moduleDir), fixDelivery({
    scopeRequests: [{ paths: ['tools/'], reason: '工具目录也要改' }]
  }))
  const stopped = await runCheck(world)
  assert.equal(stopped.needsUser, true)

  const added = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['tools/'], reason: '用户同意补进范围'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  assert.equal(stored.slices[0].blockedReason, null)

  // The next check still is a fix round: it asks for the answer of the open problem.
  await writeDelivery(resultPathOf(world.moduleDir), fixDelivery())
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.issues[0].status, 'claimed-fixed')
  assert.equal(slice.issues[0].replies.length, 1)
})

test('a contract stop during a fix round keeps the fix round and the answers', async (t) => {
  const world = await setupWorld(t, { jobs: fakeJobs() })
  await runCheck(world)
  await interruptFixRound(world)
  await writeDelivery(resultPathOf(world.moduleDir), fixDelivery({
    contractQuestions: ['这个接口能不能改签名？']
  }))
  const stopped = await runCheck(world)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  let stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].blockedReason.kind, 'contract')
  assert.equal(stored.slices[0].blockedReason.fromStatus, 'fixing')
  assert.equal(stored.slices[0].pendingCheck, null)

  // The user answers, the Lead records the decision, and the fix round goes on.
  const decided = await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir, text: '接口不改签名，加一个可选参数',
    reason: '别的模块还在用旧签名', userQuote: '按你说的加参数', affects: ['S01']
  }, EXEC)
  assert.equal(decided.ok, true, decided.text ?? decided.reason)
  stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'fixing')
  assert.equal(stored.slices[0].blockedReason, null)

  // The next check is still a fix round, so the answers of the Tasker are checked and written back.
  await writeDelivery(resultPathOf(world.moduleDir), fixDelivery())
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.checks.at(-1).fromStatus, 'fixing')
  assert.equal(slice.issues[0].status, 'claimed-fixed')
  assert.equal(slice.issues[0].replies[0].id, 'S01-R1-1')
})

test('a check taken over while its commands run leaves the other run alone', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '慢一点的测试', command: 'node -e "setTimeout(() => {}, 900)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const sliceDir = join(world.moduleDir, 'S01')

  // Another session finishes check 1 with its own evidence while this run is still running its
  // commands. The barrier is the pending claim the module holds, so nothing here depends on timing.
  const otherRecord = { n: 1, runId: 'other-run', at: '2026-02-03T05:00:00.000Z', passed: true, verifications: [] }
  const takenOver = await takeOverWhileChecking({ moduleDir: world.moduleDir, sliceDir, otherRecord })
  assert.equal(typeof takenOver.runId, 'string')

  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'completed')
  assert.match(String(outcome.result), /被别的动作改过|被别的会话接手/)

  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].checks.length, 1)
  assert.equal(stored.slices[0].checks[0].runId, 'other-run')
  // The losing run wrote nothing: the file the module points at is still the other session's record.
  const record = JSON.parse(await readFile(stored.slices[0].checks[0].checkFile, 'utf8'))
  assert.equal(record.runId, 'other-run')
  assert.deepEqual(record, otherRecord)
  // Its own record is cleaned up as an orphan: only the winner's record stays in the Slice directory.
  const leftovers = (await readdir(sliceDir)).filter((name) => /^check-1\..+\.json$/.test(name))
  assert.deepEqual(leftovers, ['check-1.other-run.json'])
})

test('the report refuses a check record that belongs to another run', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  // A record written by another run of the same check number: the module and the file disagree.
  const stored = await readModule(world.moduleDir)
  const checkPath = stored.slices[0].checks[0].checkFile
  const record = JSON.parse(await readFile(checkPath, 'utf8'))
  // The check writes its own run mark into both the record and the module entry, so the pair can be
  // compared at all, and names the record under a path only that run knows.
  assert.equal(typeof stored.slices[0].checks[0].runId, 'string')
  assert.equal(record.runId, stored.slices[0].checks[0].runId)
  assert.ok(checkPath.endsWith(`check-1.${record.runId}.json`), checkPath)
  await writeFile(checkPath, `${JSON.stringify({ ...record, runId: 'other-run' }, null, 2)}\n`, 'utf8')
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行/
  )
})

test('a stop that lands while a descendant holds the pipes still kills the check', async (t) => {
  const jobs = fakeJobs()
  // The command itself exits at once, but the child it leaves behind keeps the output pipes open, so
  // the command is still waiting for `close` when the stop arrives.
  const command = 'node -e "const { spawn } = require(\'node:child_process\');'
    + 'const c = spawn(process.execPath, [\'-e\', \'setTimeout(() => {}, 2000)\'], '
    + '{ stdio: \'inherit\', detached: true });c.unref();process.exit(0)"'
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '留下后代的测试', command, timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // The direct command is already gone; only the descendant keeps the command in its cleanup phase.
  await new Promise((resolve) => setTimeout(resolve, 500))
  jobs.cancel(started.jobId, '手动停止')
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'killed')
  assert.ok(String(outcome.result).includes('被手动停止'), String(outcome.result))

  const stored = await readModule(world.moduleDir)
  const slice = stored.slices[0]
  assert.notEqual(slice.status, 'checked')
  assert.equal(slice.checks.at(-1).passed, false)
  assert.equal(slice.pendingCheck, null)
  const record = JSON.parse(await readFile(await lastCheckFileOf(world.moduleDir), 'utf8'))
  assert.equal(record.passed, false)
  assert.equal(record.verifications[0].cancelled, true)
})

test('a stop that arrives while the check waits for the module lock still ends the check, in both files', async (t) => {
  const jobs = fakeJobs()
  // The command hands the module lock over to another session and says so by touching a marker file.
  // The marker is the phase barrier: by the time it exists the command is over, so the very next thing
  // this run wants is the module lock for the write-back — which the other session still holds.
  const script = join(await tempDir(t, 'hold-lock-'), 'hold.mjs')
  await writeFile(script, [
    "import { mkdir, writeFile } from 'node:fs/promises'",
    "import { join } from 'node:path'",
    'const lock = join(process.env.HOLD_MODULE_DIR, \'.module.lock\')',
    "await writeFile(lock, JSON.stringify({ token: 'lead-session', pid: Number(process.env.HOLD_PID), host: process.env.HOLD_HOST, time: new Date().toISOString() }), 'utf8')",
    "await writeFile(process.env.HOLD_MARKER, 'held', 'utf8')",
    ''
  ].join('\n'), 'utf8')
  const marker = join(await tempDir(t, 'marker-'), 'held.txt')
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '把锁交给 Lead 的测试', command: `node "${script}"`, timeoutMinutes: 30 }]
  })
  const env = { HOLD_MODULE_DIR: world.moduleDir, HOLD_PID: String(process.pid), HOLD_HOST: hostname(), HOLD_MARKER: marker }
  const previous = { ...process.env }
  Object.assign(process.env, env)
  t.after(() => { for (const key of Object.keys(env)) { if (previous[key] === undefined) delete process.env[key] } })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await waitForFiles(join(marker, '..'), /^held\.txt$/, 1)
  // The stop is decided while the lock is still somebody else's: the run cannot have written anything.
  jobs.cancel(started.jobId, '手动停止')
  await rm(join(world.moduleDir, '.module.lock'), { force: true }).catch(() => {})
  const outcome = await jobs.wait(started.jobId)
  assert.equal(outcome.status, 'killed')
  assert.ok(String(outcome.result).includes('被手动停止'), String(outcome.result))

  const stored = await readModule(world.moduleDir)
  const slice = stored.slices[0]
  assert.notEqual(slice.status, 'checked')
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.pendingCheck, null)
  assert.equal(slice.checks.at(-1).passed, false)
  // The record the module points at says exactly what the module says: one run, one verdict.
  const record = JSON.parse(await readFile(slice.checks.at(-1).checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.equal(record.runId, slice.checks.at(-1).runId)
  assert.equal(record.n, slice.checks.at(-1).n)
  assert.equal(record.stopped, true)
  assert.ok(record.failures.some((item) => String(item).includes('检查被手动停止')), JSON.stringify(record.failures))
  // The job, the module and the record are one story: a stop that was seen before the publish shows up
  // in all three, and the candidate that says "passed" was never published.
  assert.equal(slice.checks.at(-1).passed, record.passed)
  assert.ok(String(outcome.result).includes('被手动停止'), String(outcome.result))
})

test('two real processes doing the same command-less check: one writes back, the other is refused', async (t) => {
  const root = await tempDir(t)
  const boardState = join(root, 'board.json')
  const world = await setupWorld(t, { tests: [], build: [], boardState })
  const sliceDir = join(world.moduleDir, 'S01')
  // This covers the check itself, not the first build of the snapshot store: the baseline snapshot
  // `design-confirm` took already created the store, and the store's own first creation under two
  // processes is covered by the snapshot tests. What is exercised here is the module state and the
  // evidence of one check, from the pending claim down to the state write.
  // Nothing holds a lock for them and nothing is sequenced: both processes load, announce themselves
  // and then run the whole check at the same moment. Only the real locks can keep them apart.
  const gate = await twoProcessGate(world.root)
  const args = ['check', world.moduleDir, 'S01', resultPathOf(world.moduleDir), '', gate.gateFile]
  const first = runFixture(ACTION_FIXTURE, args, { env: { BOARD_STATE: boardState } })
  const second = runFixture(ACTION_FIXTURE, args, { env: { BOARD_STATE: boardState } })
  await gate.open()
  const outcomes = (await Promise.all([first, second])).map((item) => item.value)
  assert.ok(outcomes.every((item) => item !== null), JSON.stringify(outcomes))
  const winners = outcomes.filter((item) => item.ok === true)
  const losers = outcomes.filter((item) => item.ok === false)
  assert.equal(winners.length, 1, `不该两个进程都写回：${JSON.stringify(outcomes)}`)
  assert.equal(losers.length, 1)
  assert.match(String(losers[0].reason ?? losers[0].error ?? ''), /被别的会话接手|被别的动作改过|别的会话刚改过/)

  const stored = await readModule(world.moduleDir)
  const slice = stored.slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.checks.length, 1)
  // The module and the evidence of the one run that won belong together.
  assert.equal(typeof slice.checks[0].runId, 'string')
  assert.ok(slice.checks[0].checkFile.endsWith(`check-1.${slice.checks[0].runId}.json`), slice.checks[0].checkFile)
  const record = JSON.parse(await readFile(slice.checks[0].checkFile, 'utf8'))
  assert.equal(record.runId, slice.checks[0].runId)
  assert.equal(record.n, 1)
  // The losing run cleaned up its own record instead of leaving a second one behind.
  const records = (await readdir(sliceDir)).filter((name) => /^check-1\..+\.json$/.test(name))
  assert.deepEqual(records, [`check-1.${slice.checks[0].runId}.json`])
  // The artifacts the record points at are run-private too, so a losing or interrupted run cannot have
  // replaced the bytes the winner's record names.
  const winner = JSON.parse(await readFile(slice.checks[0].checkFile, 'utf8'))
  assert.equal(winner.patchPath, join(sliceDir, `patch-1.${slice.checks[0].runId}.patch`))
  assert.equal(createHash('sha256').update(await readFile(winner.patchPath)).digest('hex'), winner.patchSha256)
  // Every other patch in the directory belongs to another run and is not named by the module.
  const patches = (await readdir(sliceDir)).filter((name) => /^patch-1\..+\.patch$/.test(name))
  assert.equal(patches.includes(`patch-1.${slice.checks[0].runId}.patch`), true)
  for (const name of patches) assert.match(name, /^patch-1\.[A-Za-z0-9-]+\.patch$/)
  // The two processes shared one task board, so the side effects of the one winning run are visible:
  // it reused the task the module recorded, never made a second one, and completed it exactly once.
  const board = fileAgentTeams(boardState).read()
  const implTaskIds = Object.keys(board.tasks).filter((id) => board.tasks[id].subject.includes('实现'))
  assert.equal(implTaskIds.length, 1, JSON.stringify(board.tasks))
  const completions = board.calls.filter((call) => call.action === 'complete' && implTaskIds.includes(call.taskId))
  assert.equal(completions.length, 1, JSON.stringify(board.calls))
  assert.equal(board.tasks[implTaskIds[0]].status, 'completed')
  // No run reported a board warning: a run that could not find the task would have said so.
  for (const item of outcomes) {
    assert.equal(/提醒：.*任务/.test(String(item.text ?? '')), false, String(item.text))
  }
})

test('a stop that arrives after the state is published changes nothing and is not reported as a stop', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '慢一点的测试', command: 'node -e "setTimeout(() => {}, 400)"', timeoutMinutes: 30 }]
  })
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)

  // The barrier is the published state itself: once the module names a passing check, the record it
  // names has already been written and read back, so nothing that happens now can split the two.
  const deadline = Date.now() + 30_000
  let published = null
  while (Date.now() < deadline) {
    const stored = await readModule(world.moduleDir)
    const slice = stored.slices[0]
    if (slice.status === 'checked' && slice.checks.length === 1) {
      published = slice
      break
    }
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  assert.ok(published !== null, '检查应当已经写回')
  jobs.cancel(started.jobId, '发布之后再停')
  const outcome = await jobs.wait(started.jobId)
  assert.notEqual(outcome.status, 'killed', String(outcome.result))

  const stored = await readModule(world.moduleDir)
  const slice = stored.slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.checks.length, 1)
  assert.equal(slice.checks[0].passed, true)
  const record = JSON.parse(await readFile(slice.checks[0].checkFile, 'utf8'))
  assert.equal(record.passed, slice.checks[0].passed)
  assert.equal(record.runId, slice.checks[0].runId)
  // Nothing was written into the record after the reference to it was published.
  assert.equal(record.stopped, false)
})
