import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { neededSlots } from '../lib/slice-module/board.js'
import { checkViewOf, readVerifiedPatch } from '../lib/slice-module/check-record.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { fakeJobs } from './helpers/fake-jobs.js'
import {
  commitAll, fakeAgentTeams, fakeTools, fileAgentTeams, initParams, initRepo, outlineSlices, reviewFinding,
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

/** Claim the newest task whose subject contains the given word, unless it is already taken. */
async function claimNewest(world, word) {
  const taskId = world.teams.listTasks().filter((task) => task.subject.includes(word)).pop().id
  const task = world.teams.getTask(EXEC.agent, taskId)
  if (task.status !== 'pending') return taskId
  await world.teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
  return taskId
}

/** Change one line of the source file so the next check sees real work. */
async function changeLogic(repo, value) {
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    `  const int32_t first = value + ${value};`,
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
}

/** Render one review round and write the result the Reviewer would hand back. */
async function reviewRound(world, body = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...body }))
  return rendered
}

test('a review round that was never taken back is not the previous round of the next review', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  // A round was handed out, then the work changed and the Lead checked again before taking it back.
  const round1 = await reviewRound(world, { findings: [reviewFinding({ severity: 'yellow', issue: '多一次拷贝' })] })
  assert.equal(round1.round, 1)
  await claimNewest(world, '实现')
  await changeLogic(world.repo, 3)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)

  const round2 = await reviewRound(world)
  assert.equal(round2.round, 2)
  assert.equal(round2.scope, 'full')
})

test('the round after a void round still asks the Reviewer about the fix list of the last real round', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)

  // Round one finds a problem, the Tasker refutes it, and the check passes again.
  const round1 = await reviewRound(world, {
    findings: [reviewFinding({ severity: 'red', issue: '空值会崩', triggerPath: '传 null 就崩' })]
  })
  const ingest1 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round1.resultPath
  }, EXEC)
  assert.equal(ingest1.ok, true, ingest1.text ?? ingest1.reason)
  await claimNewest(world, '修复')
  await changeLogic(world.repo, 3)
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'refuted', how: '传 null 会先被别处挡住', evidence: 'src/logic.cpp:3' }]
  })
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  // Round two is handed out, then the work changes again and round two becomes void.
  const round2 = await reviewRound(world, {
    previous: [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '还是会崩' }]
  })
  assert.equal(round2.round, 2)
  await claimNewest(world, '修复')
  await changeLogic(world.repo, 4)
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '这次真加了判断' }]
  })
  const again = await runCheck(world)
  assert.equal(again.ok, true, again.text ?? again.reason)

  // Round three may not treat the void round as the previous one: it has to ask about round one again.
  const round3 = await reviewRound(world)
  assert.equal(round3.round, 3)
  const packageText = await readFile(round3.packagePath, 'utf8')
  const openIssue = 'S01-R1-1'
  assert.ok(packageText.includes(openIssue), packageText)
  assert.ok(packageText.includes('上一轮的问题和 Tasker 的答复'), packageText)
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: round3.resultPath
    }, EXEC),
    // The id lives in a string, so the check for the internal number only sees a fixture value.
    new RegExp(`必须给出 previous.*${openIssue}`)
  )
})

test('a failing evidence registered during a review makes the next review a full one', async (t) => {
  const world = await setupWorld(t, {
    build: [{ name: 'Unity 编译', external: true }]
  })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)

  const round1 = await reviewRound(world)
  assert.equal(round1.round, 1)
  assert.equal(round1.scope, 'full')

  // The user compiles again, it fails, and the Lead registers that while the review is still running.
  const failed = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'user', name: 'Unity 编译', passed: false, output: 'error CS1002: ; expected',
    userQuote: '我又编译了一次，报错了'
  }, EXEC)
  assert.equal(failed.ok, false)
  assert.equal(failed.sendBack, true)
  const duringFailure = await readModule(world.moduleDir)
  assert.equal(duringFailure.slices[0].status, 'implementing')
  // The round that never produced a conclusion is void instead of staying as "the previous round".
  assert.equal(duringFailure.slices[0].reviews[0].invalidated, true)

  await claimNewest(world, '实现')
  await changeLogic(world.repo, 5)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const rechecked = await runCheck(world)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)

  // Nothing was ever reviewed with a conclusion, so the whole range has to be reviewed again.
  const round2 = await reviewRound(world)
  assert.equal(round2.round, 2)
  assert.equal(round2.scope, 'full')
  assert.ok(String(round2.reason).includes('作废'), String(round2.reason))
})

test('the report lists manual evidence with who gave it and what the user said', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  const added = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'manual', by: 'user', caption: '改后画面正常', userQuote: '我看过了没问题'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  const section = markdown.slice(markdown.indexOf('## 附：手动证据'))
  assert.ok(section.includes('改后画面正常'), section)
  assert.ok(section.includes('我看过了没问题'), section)
  assert.ok(section.includes('你手动'), section)
})

test('a check that passes still points at the evidence an external item needs', async (t) => {
  const world = await setupWorld(t, { build: [{ name: 'Unity 编译', external: true }] })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.ok(String(checked.text).includes('evidence-add'), String(checked.text))
  assert.ok(String(checked.text).includes('Unity 编译'), String(checked.text))
  // Once the evidence is there, the next step is the review again.
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'lead', name: 'Unity 编译', passed: true, output: 'Build succeeded'
  }, EXEC)
  await claimNewest(world, '实现')
  await changeLogic(world.repo, 6)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const second = await runCheck(world)
  assert.equal(second.ok, true, second.text ?? second.reason)
})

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

test('the report says which include exceptions the Tasker declared and what they let through', async (t) => {
  const world = await setupWorld(t)
  // Two includes added out of order: the machine check flags it, and the Tasker declares an exception.
  await writeFileIn(world.repo, 'src/deep.cpp', [
    '#include "zeta.h"',
    '#include "alpha.h"',
    '',
    'int Deep() { return 1; }',
    ''
  ].join('\n'))
  await writeDelivery(resultPathOf(world.moduleDir), {
    filesTouched: ['src/deep.cpp'],
    includeExceptions: [{ file: 'src/deep.cpp', reason: '沿用旧写法，下一轮一起改' }]
  })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const record = JSON.parse(await readFile(await lastCheckFileOf(world.moduleDir), 'utf8'))
  assert.equal(record.include.excepted.length > 0, true)

  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  const section = markdown.slice(markdown.indexOf('## 附：Tasker 申报的 include 例外'))
  assert.ok(section.includes('以下内容由 Tasker 申报，插件没有核实'), section)
  assert.ok(section.includes('沿用旧写法'), section)
  assert.ok(section.includes('因为上面这些理由被放过的地方'), section)
  assert.ok(section.includes('src/deep.cpp'), section)
  assert.ok(/第 \d+ 行/.test(section), section)
  // The other Tasker-declared section says the same thing.
  const needsUser = markdown.slice(markdown.indexOf('## 附：Tasker 说需要你处理的场景或资产'))
  assert.ok(needsUser.includes('以下内容由 Tasker 申报，插件没有核实'), needsUser)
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
test('a review record that never came back is not used as the base of the next review', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const before = await readModule(world.moduleDir)
  // A round was handed out for this commit, and the result never came back.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].reviews = [reviewRecord({ commit: before.slices[0].checks[0].commit, resultPath: null })]
  })
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // Nothing was ever reviewed, so this round may not be judged as an increment over that record.
  assert.equal(rendered.round, 2)
  assert.equal(rendered.scope, 'full')
})

test('a check voids a review record that never came back whatever status it started from', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const before = await readModule(world.moduleDir)
  // The Slice is back in the implementation step, but a round of the old code is still waiting for a
  // result that can no longer arrive.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].reviews = [reviewRecord({ commit: before.slices[0].checks[0].commit, resultPath: null })]
    stored.slices[0].status = 'implementing'
  })
  await claimNewest(world, '实现')
  await changeLogic(world.repo, 7)
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'] })
  const again = await runCheck(world)
  assert.equal(again.ok, true, again.text ?? again.reason)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[0].invalidated, true)
  assert.ok(String(stored.slices[0].reviews[0].invalidatedReason).length > 0)
})

test('the previous round is the last one whose result came back, not the last one handed out', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  await runCheck(world)
  const before = await readModule(world.moduleDir)
  const lastCommit = before.slices[0].checks[before.slices[0].checks.length - 1].commit
  // A module document written by an older version: round one came back, round two never did, and
  // nothing marked round two as void.
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].reviews = [
      reviewRecord({ round: 1, commit: lastCommit, ingestedAt: '2026-02-03T04:01:00.000Z' }),
      reviewRecord({ round: 2, commit: lastCommit, ingestedAt: null })
    ]
    stored.slices[0].issues = [storedIssue({ round: 1, status: 'claimed-fixed' })]
    stored.slices[0].status = 'checked'
  })

  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.round, 3)
  // Round two has no fix list and no issues, so asking about it would silently drop the open question.
  const packageText = await readFile(rendered.packagePath, 'utf8')
  assert.ok(packageText.includes('S01-R1-1'), packageText)
})

test('the report keeps the user quote next to a build the user ran by hand', async (t) => {
  const world = await setupWorld(t, { build: [{ name: 'Unity 编译', external: true }] })
  await runCheck(world)
  await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'build', by: 'user', name: 'Unity 编译', passed: true,
    output: 'Build succeeded', userQuote: '我自己编译过了，没报错', source: 'Unity 编辑器'
  }, EXEC)
  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  assert.ok(markdown.includes('我自己编译过了，没报错'), markdown)
  assert.ok(markdown.includes('Unity 编辑器'), markdown)
  assert.ok(markdown.includes('原话'), markdown)
})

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

test('manual evidence keeps the place it came from next to what was said', async (t) => {
  const world = await setupWorld(t)
  await runCheck(world)
  const byUser = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'manual', by: 'user', caption: '改后画面正常', userQuote: '我看过了没问题',
    source: '用户现场验收'
  }, EXEC)
  assert.equal(byUser.ok, true, byUser.text ?? byUser.reason)
  const byLead = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: 'S01',
    evidenceKind: 'manual', by: 'lead', caption: 'Lead 侧复核过一遍', source: 'Unity 编辑器'
  }, EXEC)
  assert.equal(byLead.ok, true, byLead.text ?? byLead.reason)

  await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)

  const markdown = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  const start = markdown.indexOf('## 附：手动证据')
  const section = markdown.slice(start, markdown.indexOf('\n## 附：', start + 1))
  assert.ok(section.includes('你手动：改后画面正常'), section)
  assert.ok(section.includes('原话：「我看过了没问题」'), section)
  assert.ok(section.includes('来源：用户现场验收'), section)
  assert.ok(section.includes('Lead 转交：Lead 侧复核过一遍'), section)
  assert.ok(section.includes('来源：Unity 编辑器'), section)
})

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

/** Rewrite the record the module names for the last check of a Slice. */
async function rewriteLastRecord(moduleDir, change) {
  const stored = await readModule(moduleDir)
  const check = stored.slices[0].checks.at(-1)
  const path = check.checkFile
  const record = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, `${JSON.stringify(change(record), null, 2)}\n`, 'utf8')
  return { check, path, record }
}

test('review-render and review-ingest refuse a record that belongs to another run', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  // The module names one run per check; a record of another run describes other bytes.
  await rewriteLastRecord(world.moduleDir, (record) => ({ ...record, runId: 'other-run' }))
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行/
  )
})

test('review-ingest refuses a record that belongs to another run', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)

  await rewriteLastRecord(world.moduleDir, (record) => ({ ...record, runId: 'other-run' }))
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
    }, EXEC),
    /不是同一次运行/
  )
})

test('one missing run mark is already a mismatch, and only an old pair without marks is read', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await reviewRound(world)
  const resultPath = join(world.moduleDir, 'S01', 'results', 'S01-R1-review.json')
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const sliceDir = join(world.moduleDir, 'S01')
  const original = await rewriteLastRecord(world.moduleDir, (record) => record)
  const slice = (await readModule(world.moduleDir)).slices[0]

  // The module carries the run mark and the file does not: it cannot be shown that the two belong
  // together, so the record is refused instead of being read as an old one.
  await rewriteLastRecord(world.moduleDir, ({ runId, ...rest }) => rest)
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行|没有记运行标记/
  )

  // The other way round: the file has the mark and the module entry does not. The record still sits
  // under a private name, and a private name may not stand in for an old record, so this is refused
  // before the two marks are even compared.
  await rewriteLastRecord(world.moduleDir, () => original.record)
  await patchModule(world.moduleDir, (stored) => { delete stored.slices[0].checks[0].runId })
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行|私有记录名/
  )

  // A record written before any run mark existed registers no artifact at all: no mark, no commit, no
  // digest, no patch path. Only that shape may mean "there is no patch to show", and it is asked of the
  // reader directly because by the time an action runs it always has a commit to compare the review with.
  const bareRecord = { ...original.record }
  for (const key of ['runId', 'patchPath', 'patchSha256', 'snapshot']) delete bareRecord[key]
  const bareView = checkViewOf(slice, { n: 1 }, bareRecord)
  const read = await readVerifiedPatch({
    sliceId: 'S01', status: 'reviewed', view: bareView, checkFilePath: join(sliceDir, 'check-1.json')
  })
  assert.equal(read.kind, 'oldest')
  assert.equal(read.path, null)
  assert.equal(read.patchStats, null)

  // The same view with only the run mark put back is not old data any more: a record that belongs to a run
  // has to carry its anchors, so stripping them cannot turn it into "there is no patch".
  const runMarked = await readVerifiedPatch({
    sliceId: 'S01', status: 'reviewed',
    view: checkViewOf(slice, { n: 1 }, { ...bareRecord, runId: 'a-run' }),
    checkFilePath: join(sliceDir, 'check-1.json')
  }).then(() => null, (thrown) => thrown)
  assert.ok(runMarked !== null, '带运行标记又双失锚的记录不能当旧数据')
  assert.doesNotMatch(String(runMarked.message), /没有 patch/)

  // A record that registers a patch path but no digest is not old data: a registered artifact has to be
  // readable and verifiable, so the reader stops instead of calling it "no patch".
  // The module still publishes a digest and a commit; only the record lost its own digest.
  const halfView = checkViewOf(slice, slice.checks[0], { ...original.record, patchSha256: undefined })
  const half = await readVerifiedPatch({
    sliceId: 'S01', status: 'reviewed', view: halfView, checkFilePath: join(sliceDir, 'check-1.json')
  }).then(() => null, (thrown) => thrown)
  assert.ok(half !== null, '写了 patch 路径却没有摘要不能当成没有 patch')
  assert.match(String(half.message), /摘要/)
})


test('an old record left under the shared name is never read as the new check', async (t) => {
  const world = await setupWorld(t)
  const shared = join(world.moduleDir, 'S01', 'check-1.json')
  // A record of an earlier run, left behind under the name every run used to write.
  await writeFile(shared, `${JSON.stringify({
    n: 1, runId: 'old-run', at: '2026-02-03T04:00:00.000Z', passed: false, failures: ['旧记录的失败']
  }, null, 2)}\n`, 'utf8')

  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  // The module names its own record, so the shared file cannot stand in for this check.
  assert.notEqual(check.runId, 'old-run')
  assert.ok(check.checkFile.endsWith(`check-1.${check.runId}.json`), check.checkFile)
  assert.equal(checked.checkFile, check.checkFile)
  // A review round reads the record the module names; reading the old one would be refused.
  const rendered = await reviewRound(world)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // The old file is left exactly as it was: nothing rewrites the evidence of another run.
  assert.equal(JSON.parse(await readFile(shared, 'utf8')).runId, 'old-run')
})

test('a record path outside the Slice is refused at every action that reads it', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const outside = join(world.moduleDir, 'outside-check.json')
  const inside = checked.checkFile
  await writeFile(outside, await readFile(inside, 'utf8'), 'utf8')
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].checkFile = outside })

  for (const action of [
    { action: 'review-render' },
    { action: 'evidence-add', evidenceKind: 'manual', by: 'lead', caption: '看过了' }
  ]) {
    await assert.rejects(
      () => world.tool.execute({ moduleDir: world.moduleDir, sliceId: 'S01', ...action }, EXEC),
      /Slice 目录之外/,
      `动作 ${action.action} 应当拒绝 Slice 外的记录`
    )
  }
  assert.equal((await readFile(outside, 'utf8')).length > 0, true)
  // The record of the Slice itself is untouched: nothing wrote to either copy.
  assert.equal(JSON.parse(await readFile(inside, 'utf8')).n, 1)
})

test('a record that does not match its place in checks is refused instead of being read', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // The entry sits at position 1 but claims to be check 2, and a file of that number is there too.
  const stray = join(world.moduleDir, 'S01', 'check-2.json')
  await writeFile(stray, JSON.stringify({ n: 2, runId: '', passed: true }), 'utf8')
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].checks[0].n = 2
    stored.slices[0].checks[0].checkFile = stray
  })
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /和它在这个列表里的位置对不上/
  )
})

test('a run-marked entry with no record path is refused instead of falling back to a shared name', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  // The shared name of the same run exists, but a run-marked entry may not fall back to it.
  await writeFile(join(world.moduleDir, 'S01', 'check-1.json'),
    await readFile(check.checkFile, 'utf8'), 'utf8')
  await patchModule(world.moduleDir, (draft) => { delete draft.slices[0].checks[0].checkFile })
  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /却没有记下记录文件的位置/
  )
})

test('a missing record says what to do, and says the checked action cannot be re-run here', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  await rm(check.checkFile, { force: true })
  await patchModule(world.moduleDir, (draft) => { draft.slices[0].status = 'accepted' })

  const error = await world.tool.execute({ action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '取证不到时不能记成已提交')
  const message = String(error.message)
  // The expected path, the run mark and the fact that this state cannot go back through `check`.
  assert.ok(message.includes(check.checkFile), message)
  assert.ok(message.includes(check.runId), message)
  assert.match(message, /已验收/)
  assert.match(message, /不能重新 check/)
  // And the Slice keeps its state, so the user can decide instead of being stuck in a silent failure.
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a broken record is reported with a way forward instead of only the parse error', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  await writeFile(check.checkFile, '{ not json', 'utf8')
  const error = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null)
  const message = String(error.message)
  assert.match(message, /不是合法 JSON/)
  assert.ok(message.includes(check.checkFile), message)
  assert.match(message, /重新 check/, message)
})

test('a patch whose bytes no longer match the record stops the reader instead of describing it', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  const slice = (await readModule(world.moduleDir)).slices[0]
  const record = JSON.parse(await readFile(slice.checks[0].checkFile, 'utf8'))
  // The name of the patch is private to this run, and its digest is what the reader compares against.
  assert.equal(record.patchPath, join(world.moduleDir, 'S01', `patch-1.${slice.checks[0].runId}.patch`))
  const original = await readFile(record.patchPath, 'latin1')
  // Another run with the same check number would have written different bytes; this is what that looks
  // like when a shared name is used instead of a run-private one.
  await writeFile(record.patchPath, 'diff --git a/other.txt b/other.txt', 'latin1')
  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '摘要对不上时不能用这份 patch')
  assert.match(String(error.message), /对不上/)

  // With the bytes back in place the same call works again.
  await writeFile(record.patchPath, original, 'latin1')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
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

test('the module never gets a pointer to a record that was not written first', async (t) => {
  const jobs = fakeJobs()
  const world = await setupWorld(t, {
    jobs,
    tests: [{ name: '慢一点的测试', command: 'node -e "setTimeout(() => {}, 500)"', timeoutMinutes: 30 }]
  })
  const sliceDir = join(world.moduleDir, 'S01')
  const started = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir),
    run_in_background: true
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)

  // The barrier is a state of the module, not a delay: once the pending claim is there the run is
  // about to write its evidence. Blocking that exact path makes the evidence write fail at the one
  // place that matters, so the question "can the pointer appear before the record" is asked directly.
  let pending = null
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const stored = await readModule(world.moduleDir)
    pending = stored.slices[0].pendingCheck
    if (pending !== null && pending !== undefined) break
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  assert.ok(pending !== null && pending !== undefined, '检查应当已经写下待完成的认领')
  const blockedPath = join(sliceDir, `check-${pending.n}.${pending.runId}.json`)
  await mkdir(blockedPath)

  await jobs.wait(started.jobId)
  const failed = await readModule(world.moduleDir)
  const failedSlice = failed.slices[0]
  // The evidence could not be written, so no pointer may have been published: the module is exactly
  // where it was, with no check recorded and no reference to a file that is not there.
  assert.equal(failedSlice.checks.length, 0, JSON.stringify(failedSlice.checks))
  assert.notEqual(failedSlice.status, 'checked')

  // With the block gone the same run publishes both together, and the pointer resolves.
  await rm(blockedPath, { recursive: true, force: true })
  const again = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(again.ok, true, again.text ?? again.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks.at(-1)
  assert.equal(typeof check.checkFile, 'string')
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  assert.equal(record.runId, check.runId)
  assert.equal(record.n, check.n)
})

test('a record and a patch restored together from elsewhere are refused, because the module is the anchor', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  // Another diff, and a record that describes that diff perfectly: the two agree with each other but not
  // with what the module published, which is exactly the case a self-consistent pair cannot be caught by.
  const otherPatch = 'diff --git a/other.txt b/other.txt\n--- a/other.txt\n+++ b/other.txt\n@@ -1 +1 @@\n-a\n+b\n'
  await writeFile(record.patchPath, otherPatch, 'latin1')
  const digest = createHash('sha256').update(Buffer.from(otherPatch, 'latin1')).digest('hex')
  await writeFile(check.checkFile, `${JSON.stringify({ ...record, patchSha256: digest }, null, 2)}\n`, 'utf8')

  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '自洽但与模块不符的一对必须被拒')
  assert.match(String(error.message), /摘要|不是同一次检查/)
})

test('a record whose own digest was removed is refused by the digest gate, with the state untouched', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  // The Slice is where report is allowed, so a failure below can only come from the digest gate and not
  // from a state check that would reject anyway.
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const { patchSha256, ...withoutDigest } = record
  assert.equal(typeof patchSha256, 'string')
  await writeFile(check.checkFile, `${JSON.stringify(withoutDigest, null, 2)}
`, 'utf8')

  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '记录少了模块记着的摘要时必须停下')
  // The reason has to name the missing digest, not some unrelated state gate.
  assert.match(String(error.message), /记录里却没有/)
  assert.match(String(error.message), /摘要/)
  // Nothing moved: still reviewed, still no report, and the record file is exactly what the test wrote.
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'reviewed')
  assert.equal(stored.slices[0].report ?? null, null)
  assert.equal(JSON.parse(await readFile(check.checkFile, 'utf8')).patchSha256, undefined)
})

test('a patch that is expected but gone refuses the report instead of claiming nothing changed', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const record = JSON.parse(await readFile(slice.checks.at(-1).checkFile, 'utf8'))
  await rm(record.patchPath, { force: true })

  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '有摘要却找不到 patch 时不能写成「没有改动」')
  assert.match(String(error.message), /不见了/)
  // The Slice did not move on to delivered.
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')
})

test('a private record name with no run mark on either side is not an old record', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const { runId: fileRun, ...bareRecord } = record
  await writeFile(check.checkFile, `${JSON.stringify({ ...bareRecord, n: 1 }, null, 2)}\n`, 'utf8')
  await patchModule(world.moduleDir, (stored) => { delete stored.slices[0].checks[0].runId })
  assert.equal(typeof fileRun, 'string')

  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /私有记录名/
  )
})

test('a run mark that is not a usable string is refused instead of being read as no mark', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  for (const broken of [42, { a: 1 }, '   ']) {
    await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].runId = broken })
    await assert.rejects(
      () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
      /运行标记/,
      `坏的运行标记 ${JSON.stringify(broken)} 不能被当成没有标记`
    )
  }
})

test('a record an older version wrote under the shared name with a run mark is read, with the migration spelled out', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const sharedPath = join(world.moduleDir, 'S01', 'check-1.json')
  // The shape an earlier version wrote: a run mark on the entry and on the record, but the file under the
  // shared name of its check number.
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].checkFile = sharedPath })

  // The limited compatibility case is still a checked one: a pair whose marks disagree is refused.
  await writeFile(sharedPath, `${JSON.stringify({ ...record, runId: 'another-run' }, null, 2)}
`, 'utf8')
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行|运行标记/
  )

  // With the marks agreeing the old shape is read, the report is written from it, and the migration steps
  // reach the person reading the result instead of being generated and dropped.
  await writeFile(sharedPath, `${JSON.stringify(record, null, 2)}
`, 'utf8')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.match(String(reported.text), /旧写法/)
  assert.ok(String(reported.text).includes(sharedPath), String(reported.text))
  assert.match(String(reported.text), /check-1\./)
})

test('a modern record that lost its anchor is refused instead of counting as old data', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const { snapshot, ...withoutSnapshot } = record
  assert.equal(typeof snapshot, 'string')
  await writeFile(check.checkFile, `${JSON.stringify(withoutSnapshot, null, 2)}
`, 'utf8')

  // The record exists, the digest is intact, and only the snapshot is gone: that is a damaged modern
  // record, not an old one without a patch, so the reader must stop.
  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '记录少了 snapshot 时必须停下')
  assert.match(String(error.message), /没有记 snapshot/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')

  // The same guard covers a module entry that lost its commit: asked directly, the reader refuses it
  // instead of falling through to the "old data has no patch" branch.
  const view = checkViewOf(slice, { ...check, commit: '' }, record)
  const direct = await readVerifiedPatch({ sliceId: 'S01', status: 'reviewed', view, checkFilePath: check.checkFile })
    .then(() => null, (thrown) => thrown)
  assert.ok(direct !== null, '模块条目少了 commit 时也必须停下')
  assert.match(String(direct.message), /没有记第 1 次检查的快照 commit/)
})

test('an early record with no run mark but with real anchors is read, and the notice says it is history', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const sliceDir = join(world.moduleDir, 'S01')
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks[0]
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  assert.equal(typeof record.snapshot, 'string')
  assert.equal(typeof record.patchSha256, 'string')

  // The shape an early release wrote: one shared JSON, no run mark anywhere, but the commit, the snapshot
  // and both digests really were published. This is history to be read, not damage to be refused.
  const shared = join(sliceDir, 'check-1.json')
  const { runId: fileRun, ...history } = record
  assert.equal(typeof fileRun, 'string')
  await writeFile(shared, `${JSON.stringify(history, null, 2)}\n`, 'utf8')
  await patchModule(world.moduleDir, (stored) => {
    delete stored.slices[0].checks[0].runId
    stored.slices[0].checks[0].checkFile = shared
  })

  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  // Read, yes; silent, no. The notice names the file that was really read.
  assert.match(String(reported.text), /旧写法/)
  assert.ok(String(reported.text).includes(shared), String(reported.text))

  // The bytes are still checked against the module digest: swapping the patch under the historical record
  // is refused by the same anchored reader, not accepted because the shape is old.
  const swapped = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', ''].join(String.fromCharCode(10))
  await writeFile(record.patchPath, swapped, 'latin1')
  const after = (await readModule(world.moduleDir)).slices[0]
  const refused = await readVerifiedPatch({
    sliceId: 'S01', status: after.status, view: checkViewOf(after, after.checks[0], history), checkFilePath: shared
  }).then(() => null, (thrown) => thrown)
  assert.ok(refused !== null, '换掉 patch 字节必须被拒')
  assert.match(String(refused.message), /摘要|对不上/)
})

test('a record with no patch field is pointed at the record and a trusted copy, never at a patch place', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  // The record still registers the patch through both digests, but the field that says where those bytes
  // live is gone. Nothing may fill it in with the record's own path.
  delete record.patchPath
  await writeFile(check.checkFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].status = 'accepted' })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '缺了 patch 路径的记录不能用来记提交')
  const message = String(error.message)
  // Where the record is, which field is wrong, and where a good value could come from.
  assert.ok(message.includes(check.checkFile), message)
  assert.match(message, /patchPath/)
  assert.match(message, /可信的备份/)
  // Never the dangerous instruction: the JSON record is not a patch destination, and no patch should be
  // dropped at that path.
  assert.doesNotMatch(message, /把那次检查留下的 patch 文件放回/)
  assert.ok(!message.includes(`放回 ${check.checkFile}`), message)
  // The state cannot check again, so the reply may not offer that either.
  assert.match(message, /不能重新 check/)
  assert.doesNotMatch(message, /重新 check 一次生成新记录/)
})

test('a missing patch of a closed slice is restored at its own path and is not a reason to re-check', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const record = JSON.parse(await readFile(slice.checks.at(-1).checkFile, 'utf8'))
  assert.equal(typeof record.patchPath, 'string')
  await rm(record.patchPath, { force: true })
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].status = 'accepted' })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null)
  const message = String(error.message)
  // The path really is the patch's own place, so putting that patch back is exactly the right step.
  assert.ok(message.includes(record.patchPath), message)
  assert.ok(message.includes(`放回 ${record.patchPath}`), message)
  // But the state is closed: re-checking is not offered, and the reply says so once, in one place.
  assert.match(message, /不能重新 check/)
  assert.doesNotMatch(message, /重新 check 一次生成新记录/)
})

test('a record reached through a dangling link is answered about the link, not about writing through it', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  // The record becomes a link whose target is gone. Putting a file back "at that path" would write through
  // the link, so the reply has to talk about the link instead.
  const target = join(world.moduleDir, 'S01', 'moved-away.json')
  await rm(check.checkFile, { force: true })
  try {
    await symlink(target, check.checkFile, 'file')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建符号链接（${error?.code ?? '未知错误'}）`)
    return
  }
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].status = 'accepted' })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '悬空链接不能被当成正常的记录')
  const message = String(error.message)
  assert.match(message, /链接/)
  assert.match(message, /普通文件/)
  // Not the copy-through-the-link advice, and no offer to check a closed Slice again.
  assert.ok(!message.includes(`放回 ${check.checkFile}`), message)
  assert.match(message, /不能重新 check/)
})

test('a review result with no package count cannot be rebuilt from a broken record', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const recordPath = slice.checks.at(-1).checkFile
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  // A record whose patch path is not text at all: it registers an artifact that cannot be read, so it may
  // not be summarised as "this check changed nothing".
  await writeFile(recordPath, `${JSON.stringify({ ...record, patchPath: 42 }, null, 2)}\n`, 'utf8')
  // The review record does not know how many questions the package had, which is the one case where the
  // result is checked against a list rebuilt from the patch.
  await patchModule(world.moduleDir, (stored) => {
    delete stored.slices[0].reviews[0].checklistSize
  })

  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
    }, EXEC),
    /不是文本/
  )
  // Nothing was taken in: the round is still waiting for a result it can be judged against.
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].reviews[0].ingestedAt ?? null, null)
  assert.equal(after.slices[0].status, 'reviewing')
})

/** Turn the last check of one Slice into the oldest shared-name shape, with the given record body. */
async function makeOldestRecord(world, sliceId, body) {
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const shared = join(world.moduleDir, sliceId, `check-${check.n}.json`)
  await writeFile(shared, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  await rm(check.checkFile, { force: true })
  await patchModule(world.moduleDir, (stored) => {
    const target = stored.slices[0]
    target.checks[0].checkFile = shared
    delete target.checks[0].runId
    delete target.checks[0].commit
    delete target.checks[0].patchSha256
    // A result handed out without its package count is the one case where the questions are rebuilt.
    if (Array.isArray(target.reviews) && target.reviews.length > 0) delete target.reviews[0].checklistSize
  })
  return shared
}

test('a blank patch path on an old shared record cannot pass as "no patch"', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const shared = await makeOldestRecord(world, 'S01', { n: 1, patchPath: '   ' })

  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
    }, EXEC),
    /空白的文本/,
    '写了空白 patchPath 的记录是坏登记，不是「没有 patch」'
  )
  // Nothing was taken in, and the record itself was not moved or rewritten.
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].reviews[0].ingestedAt ?? null, null)
  assert.equal(after.slices[0].status, 'reviewing')
  assert.ok(JSON.parse(await readFile(shared, 'utf8')).patchPath.trim() === '')
})

test('a module anchor that is not text is damage, not an unregistered field', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const slice = (await readModule(world.moduleDir)).slices[0]
  await makeOldestRecord(world, 'S01', { n: 1 })
  // The record registers nothing at all, but the module slot holds a number where a commit id belongs:
  // that is somebody's broken value, not a field that was never written.
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].commit = 42 })

  const error = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '坏模块锚不能当成没有登记')
  assert.match(String(error.message), /不是文本/)
  // The module-side field is named as the module's, so nobody looks for it in the record file.
  assert.match(String(error.message), /模块里第 1 次检查/)
  assert.equal(typeof slice.checks.at(-1).n, 'number')
})

test('a record under a linked parent directory is refused even when the leaf is a plain file', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const original = await readFile(check.checkFile, 'utf8')
  // A directory inside the Slice that points somewhere else, holding a perfectly good copy of the record.
  const outside = await tempDir(t, 'outside-')
  await writeFile(join(outside, basename(check.checkFile)), original, 'utf8')
  const link = join(world.moduleDir, 'S01', 'restore')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建目录链接（${error?.code ?? '未知错误'}）`)
    return
  }
  const throughLink = join(link, basename(check.checkFile))
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].status = 'accepted'
    stored.slices[0].checks[0].checkFile = throughLink
  })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '父目录链接不能把记录读到 Slice 之外')
  const message = String(error.message)
  assert.match(message, /Slice 目录之外/)
  assert.match(message, /普通文件|链接/)
  // The outside copy is untouched and the Slice did not move on.
  assert.equal(await readFile(join(outside, basename(check.checkFile)), 'utf8'), original)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a record whose parent directory link is dangling is not a missing record', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const outside = await tempDir(t, 'gone-')
  const link = join(world.moduleDir, 'S01', 'restore')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建目录链接（${error?.code ?? '未知错误'}）`)
    return
  }
  await rm(outside, { recursive: true, force: true })
  const throughLink = join(link, basename(check.checkFile))
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].status = 'accepted'
    stored.slices[0].checks[0].checkFile = throughLink
  })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '父目录链接悬空时不能当成普通缺文件')
  const message = String(error.message)
  assert.match(message, /链接/)
  // The link is answered about as a link: this path is not offered as a place to put the record back.
  assert.ok(!message.includes(`放回 ${throughLink}`), message)
  assert.ok(!message.includes(`原始记录放回 ${throughLink}`), message)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a directory whose name starts with two dots is still a directory that can point outside', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  // A legal directory name that merely starts with `..`: it is not a parent segment, so it has to be
  // walked like any other directory - and this one is a link to a directory outside the Slice that does
  // not hold the record.
  const outside = await tempDir(t, 'restore-')
  const link = join(world.moduleDir, 'S01', '..restore')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建目录链接（${error?.code ?? '未知错误'}）`)
    return
  }
  const throughLink = join(link, basename(check.checkFile))
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].status = 'accepted'
    stored.slices[0].checks[0].checkFile = throughLink
  })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '父目录链接指向外部时不能当成普通缺文件')
  const message = String(error.message)
  assert.match(message, /链接/)
  // The link is answered about as a link: neither the outside directory nor the linked path may be offered
  // as a place to put the record back.
  assert.ok(!message.includes(`放回 ${throughLink}`), message)
  assert.ok(!message.includes(`原始记录放回 ${throughLink}`), message)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})
