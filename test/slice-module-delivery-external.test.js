/**
 * Skeleton regression for the external read-only channel of the V2 delivery pilot.
 *
 * One real vertical path only: the server-owned external Designer dispatch, the unique
 * dispatch-to-attempt registration, the runner's own execution boundary, the host publication at the
 * per-attempt destination, one receive and the gated design ingest. Everything runs offline with a
 * fake external runner and fake jobs; no CLI, network, model, profile or real dispatch is touched.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import { createExternalAgentTool } from '../lib/external-agent.js'
import { attemptBudgetOf } from '../lib/slice-module/delivery-attempt.js'
import {
  createExternalDeliveryAdapter, externalArtifactPathOf, EXTERNAL_CHANNEL
} from '../lib/slice-module/delivery-external.js'
import { createCandidate, createDelivery } from '../lib/slice-module/delivery-contract.js'
import { installExternalDeliveryPilot } from '../lib/slice-module/delivery-host.js'
import { dispatchDirOf } from '../lib/slice-module/external-dispatch.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { fakeJobs } from './helpers/fake-jobs.js'
import { externalRouteObservationsOf, routeAdapterOf } from './helpers/delivery-writers.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeSchedule, fakeTools, gitOutput, initParams, initRepo,
  outlineSlices, tempDir, writeFileIn, writeJson
} from './helpers/slice-module.js'

const SLICE = 'S01'
const SOURCE = 'src/logic.cpp'
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const EXEC = { agent: { id: 'lead-1' } }

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: 'low' },
  externalAgents: {
    designer: { enabled: true, cli: 'claude', model: '' },
    reviewer: { enabled: false, cli: 'claude', model: '' }
  },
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

/** The trusted final selection and actual route observations of the isolated external Designer. */
const ROUTE_SELECTION = {
  channel: 'external', tool: 'external_agent_run', cli: 'claude', model: 'claude-test', effort: 'xhigh'
}
const EXTERNAL_CAPABILITIES = [{
  channel: 'external', role: 'designer', duty: 'readonly', cli: 'claude', model: 'claude-test', effort: 'xhigh'
}]

/** The trusted route adapter of the isolated external pilot; the selection resolves the CLI default. */
function externalRoute() {
  return routeAdapterOf({
    capabilities: EXTERNAL_CAPABILITIES,
    selection: () => ROUTE_SELECTION,
    observations: ({ execution }) => externalRouteObservationsOf(execution, { model: 'claude-test', effort: 'xhigh' })
  })
}

/** The isolated authorization boundary: a quote plus the same caller and root. */
function fakeAuthorization() {
  return (facts) => {
    const authorization = facts?.authorization !== null && typeof facts?.authorization === 'object'
      ? facts.authorization
      : null
    const quote = typeof authorization?.quote === 'string' ? authorization.quote.trim() : ''
    if (quote === '' || typeof facts?.policyId !== 'string' || facts.policyId.trim() === '') return 'unauthorized'
    return facts?.root?.id === facts?.caller?.id ? 'authorized' : 'unauthorized'
  }
}

/** A host tool table that also knows the external tool, so the external role can be dispatched. */
function toolsWithExternal() {
  const table = fakeTools()
  return {
    get(name, agent) {
      if (name === 'external_agent_run') return { parameters: { type: 'object', properties: {} } }
      return table.get(name, agent)
    }
  }
}

/** The design the fake external Designer returns. */
function designValue() {
  return {
    designMd: '# S01 设计稿\n\n按计划做。\n',
    design: {
      focus: 'plugin-dev',
      focusReason: '只改插件自己',
      risk: 'medium',
      split: { needed: false, parts: [] },
      scope: ['src/', 'test/'],
      risks: ['检查之后工作区又变了怎么办？'],
      verification: { commands: ['node -e "process.exit(0)"'], manual: ['看一遍报告'] },
      questions: []
    }
  }
}

/** A fake external runner: reports both execution boundaries and returns a structured design. */
function fakeRunner() {
  return async (options) => {
    options.onBoundary({ phase: 'start' })
    options.onBoundary({ phase: 'end' })
    return { structuredOutput: designValue(), model: 'claude-test', durationMs: 8 }
  }
}

/**
 * One module with an approved outline, one explicit adapter shared by both real tools.
 * @param t - node:test context
 * @param options - `{ schedule, reader }`; `schedule` is the host timer double, `reader` is the
 *   trusted composition's per-job publication reader injected into the adapter
 * @returns the world the cases drive
 */
async function externalWorld(t, { schedule = undefined, reader = null, runner = fakeRunner() } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const dshHome = join(root, 'dsh')
  const installed = installExternalDeliveryPilot({
    modules: [moduleDir],
    authorization: fakeAuthorization(),
    getSubagents: () => ({ async rootOf(agent) { return { id: String(agent?.id ?? '') } } }),
    getTools: () => toolsWithExternal(),
    route: externalRoute(),
    readPublication: reader
  })
  const adapter = installed.adapter
  const board = fakeAgentTeams()
  const buildModuleTool = (adapter, authorization = fakeAuthorization()) => toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => CONFIG,
    getTeams: () => board.teams,
    getTools: () => toolsWithExternal(),
    getSubagents: () => ({ async rootOf(agent) { return { id: String(agent?.id ?? '') } } }),
    getSchedule: () => schedule,
    now: () => new Date().toISOString(),
    deliveryPilot: true,
    deliveryGuidance: deliveryGuidanceFixture(),
    deliveryAuthorization: authorization,
    deliveryExternal: adapter,
    deliveryRoute: installed.toolOptions.deliveryRoute
  }).definition)
  const tool = buildModuleTool(installed.adapter)
  const created = await tool.execute(initParams(moduleDir, repo), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  assert.equal((await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)).ok, true)
  assert.equal((await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)).ok, true)
  const externalTool = toCanonicalDefinition(createExternalAgentTool({
    getConfig: () => CONFIG,
    jobs: fakeJobs(),
    dshHome,
    logger: { warn() {} },
    runnerFactory: runner,
    sessionDirFor: async () => undefined,
    ...installed.externalToolOptions
  }).definition)
  return { root, repo, moduleDir, dshHome, tool, externalTool, schedule, buildModuleTool, adapter: installed.adapter }
}

/** The first attempt record of the Slice. */
async function attemptOf(world) {
  const module = await readModule(world.moduleDir)
  const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => item.id === SLICE)
  return slice.deliveryV2.attempts[0] ?? null
}

/** One deferred a fake runner can pause on. @returns `{ promise, resolve }` */
function deferredOf() {
  let resolve = () => {}
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

/** Wait until the stored attempt record satisfies one predicate, without guessing a delay. */
async function waitForAttempt(world, predicate, { tries = 200, delayMs = 10 } = {}) {
  for (let index = 0; index < tries; index += 1) {
    const attempt = await attemptOf(world)
    if (predicate(attempt)) return attempt
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return null
}

/** Start the external Designer dispatch of one world and return its dispatch arguments. */
async function startExternalDesign(world) {
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const args = started.externalDispatch?.args
  assert.ok(args !== null && typeof args === 'object', started.text ?? '没有 externalDispatch.args')
  return { started, args }
}

/** Register the current external Designer dispatch as the one delivery attempt. */
function registerExternalDesign(world) {
  return world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'register', taskId: 'T01', requestId: 'r1', channel: 'external'
  }, EXEC)
}

/** One call and either its answer or the refusal sentence. */
async function outcomeOf(promise) {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, message: String(error?.message ?? error) })
  )
}

/** SHA-256 of one file's bytes. */
async function sha256Of(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

test('外部派发的登记、执行边界、宿主原件和收件在真实入口上接得住', async (t) => {
  const world = await externalWorld(t)
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const args = started.externalDispatch?.args
  assert.ok(args !== null && typeof args === 'object')
  const dispatchId = args.sliceDispatch.dispatchId

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'register', taskId: 'T01', requestId: 'r1', channel: 'external'
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  assert.equal(registered.dispatchId, dispatchId)
  assert.equal(registered.attemptId, 'A01')
  const expected = externalArtifactPathOf({
    dispatchDir: dispatchDirOf(world.moduleDir, SLICE, dispatchId),
    planGeneration: 1,
    attemptId: 'A01'
  })
  assert.equal(registered.artifactPath, expected)
  assert.deepEqual(attemptBudgetOf(await readModule(world.moduleDir).then(
    (module) => module.slices.find((item) => item.id === SLICE)
  )).spent, 0)

  const ran = await world.externalTool.execute({ ...args }, EXEC)
  assert.equal(ran.ok, true, ran.text ?? ran.reason)
  assert.equal(ran.resultPath, expected)
  let attempt = await attemptOf(world)
  assert.equal(attempt.channel, EXTERNAL_CHANNEL)
  assert.equal(attempt.externalRun.jobId, ran.jobId)
  assert.equal(attempt.externalPublish.artifactPath, expected)
  assert.equal(attempt.externalPublish.sha256,
    createHash('sha256').update(await readFile(expected)).digest('hex'))
  assert.deepEqual(attempt.budget, { reserved: false, spent: true })
  assert.equal(attempt.hostStart ?? null, null)

  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: ran.resultPath
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  attempt = await attemptOf(world)
  assert.equal(attempt.status, 'received')
  assert.equal(attempt.result.path, expected)
  const repeated = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: ran.resultPath
  }, EXEC)
  assert.equal(repeated.changed, false)
  // Same bytes under another path are not the recorded original: the call has to name the registered
  // destination before anything is read, so an interleaved file cannot be answered as a repeat.
  const copied = join(world.root, 'copied-original.json')
  await writeFile(copied, await readFile(expected))
  const asCopy = await outcomeOf(world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: copied
  }, EXEC))
  assert.equal(asCopy.ok, false)
  assert.match(asCopy.message, /原件目的地/)
  assert.equal((await attemptOf(world)).result.path, expected)

  const ingested = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const module = await readModule(world.moduleDir)
  const slice = module.slices.find((item) => item.id === SLICE)
  assert.equal(slice.designDispatch.ingestedAt !== null, true)
  assert.deepEqual({ total: slice.dispatches ?? 0, usage: slice.usage?.[SLICE]?.dispatches ?? 0 },
    { total: 0, usage: 0 })

  // The registered external directory is the boundary: once a component of that chain is a link, the
  // original is refused before any content is read, even when the bytes behind the link look the same.
  const externalDir = join(dispatchDirOf(world.moduleDir, SLICE, dispatchId), 'external')
  const decoy = join(world.root, 'decoy-external')
  await mkdir(decoy, { recursive: true })
  await writeFile(join(decoy, 'original-g1-A01.json'), await readFile(expected))
  await rm(externalDir, { recursive: true, force: true })
  await symlink(decoy, externalDir, 'junction')
  const linked = await outcomeOf(world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: expected
  }, EXEC))
  assert.equal(linked.ok, false)
  assert.match(linked.message, /处是链接/)
})

// Guard: an external execution only ever gets the passive side of the reminder protocol. While the
// runner's own start boundary is the only evidence, `status` names it as an external attempt and no
// timer is arranged for its number - not on the start, not while running, not on the receipt.
test('外部执行在途时只做被动提示，本号不安排到点提醒', async (t) => {
  const reachedStart = deferredOf()
  const release = deferredOf()
  const schedule = fakeSchedule()
  const world = await externalWorld(t, {
    schedule,
    runner: async (options) => {
      options.onBoundary({ phase: 'start' })
      reachedStart.resolve()
      await release.promise
      options.onBoundary({ phase: 'end' })
      return { structuredOutput: designValue(), model: 'claude-test', durationMs: 8 }
    }
  })
  const { args } = await startExternalDesign(world)
  const registered = await registerExternalDesign(world)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const timerCalls = schedule.createCalls().length
  assert.equal(timerCalls, 0)

  const running = world.externalTool.execute({ ...args }, EXEC)
  await reachedStart.promise
  const attempt = await waitForAttempt(world, (record) => {
    const run = record?.externalRun
    return run !== null && run !== undefined && String(run.jobId ?? '') !== '' && String(run.startedAt ?? '') !== ''
  })
  assert.ok(attempt !== null, '外部 runner 的起跑边界要写进记录')
  assert.deepEqual(attempt.budget, { reserved: false, spent: true })
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.match(status.text, new RegExp(`在途 ${SLICE} 第 1 代 A01`))
  assert.match(status.text, /外部执行/)
  assert.equal(schedule.createCalls().length, timerCalls)

  release.resolve()
  const ran = await running
  assert.equal(ran.ok, true, ran.text ?? ran.reason)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: ran.resultPath
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  assert.equal((await attemptOf(world)).status, 'received')
  assert.equal(schedule.createCalls().length, timerCalls)
})

/** The session archive directory the external tool writes its diagnostic job sidecars into. */
function archiveDirOf(dshHome, sessionId) {
  const name = String(sessionId).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
  return join(dshHome, 'slice-pipeline', 'claude-events', name)
}

/**
 * The trusted composition's read-only per-job record source, as a test double.
 *
 * It reads exactly the job it is asked about from the host-managed archive and nothing else; the
 * adapter still requires every binding (session, job, module, Slice, plan, attempt, dispatch,
 * destination and full digest) to match the attempt's own records.
 */
async function publicationReaderOf(dshHome) {
  return async ({ session, jobId }) => {
    try {
      const name = String(jobId).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
      const value = JSON.parse(await readFile(join(archiveDirOf(dshHome, session), `${name}.json`), 'utf8'))
      return value.delivery ?? null
    } catch {
      return null
    }
  }
}

// Guard: after a restart the volatile credential is gone. The writable archive and the receipt are
// not a trusted source by themselves; only the injected per-job record, for the originating session
// and the very job the attempt recorded, can restore the publication. Another job or session, and a
// record that contradicts the bytes, are refused, and none of that refunds an execution already spent.
test('重启后只认受信按作业记录，普通文件、别的作业和别的会话都不能收', async (t) => {
  const world = await externalWorld(t)
  const { args } = await startExternalDesign(world)
  await registerExternalDesign(world)
  const ran = await outcomeOf(world.externalTool.execute({ ...args }, EXEC))
  assert.equal(ran.ok, true, ran.message)
  const resultPath = ran.value.resultPath
  const jobId = ran.value.jobId
  const before = await attemptOf(world)
  assert.equal(before.externalRun.jobId, jobId)
  assert.deepEqual(before.budget, { reserved: false, spent: true })
  const receiveCall = (tool, options = EXEC) => tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath
  }, options)

  // 1) No reader: the archive sidecar and the host receipt exist on disk, but they are not a trusted
  // source, so the receipt stays pending and the already spent dispatch is not refunded.
  const noReader = createExternalDeliveryAdapter({
    authorization: fakeAuthorization(),
    rootOf: async (agent) => ({ id: String(agent?.id ?? '') })
  })
  const unproven = await outcomeOf(receiveCall(world.buildModuleTool(noReader)))
  assert.equal(unproven.ok, false)
  assert.match(unproven.message, /待核实|可信发布记录/)
  let kept = await attemptOf(world)
  assert.equal(kept.status, 'running')
  assert.deepEqual(kept.budget, { reserved: false, spent: true })

  // 2) A trusted record for the same job that names other bytes is a contradiction: refuse it.
  const realRecord = await (await publicationReaderOf(world.dshHome))({ session: before.session, jobId })
  assert.ok(realRecord !== null, '外部工具要写出带发布记录的作业边车')
  const lying = createExternalDeliveryAdapter({
    authorization: fakeAuthorization(),
    rootOf: async (agent) => ({ id: String(agent?.id ?? '') }),
    readPublication: async () => ({ ...realRecord, sha256: 'b'.repeat(64) })
  })
  const contradicted = await outcomeOf(receiveCall(world.buildModuleTool(lying)))
  assert.equal(contradicted.ok, false)
  assert.match(contradicted.message, /对不上/)
  kept = await attemptOf(world)
  assert.equal(kept.status, 'running')

  const reader = await publicationReaderOf(world.dshHome)
  const trusted = world.buildModuleTool(createExternalDeliveryAdapter({
    authorization: fakeAuthorization(),
    rootOf: async (agent) => ({ id: String(agent?.id ?? '') }),
    readPublication: reader
  }))

  // 3) Another session cannot take the credential, even with the right reader.
  const otherSession = await outcomeOf(receiveCall(trusted, { agent: { id: 'lead-2' } }))
  assert.equal(otherSession.ok, false)
  assert.match(otherSession.message, /别的会话|不是本项目 Lead|根会话/)

  // 4) A receipt that names another job is not the publication of this attempt.
  const dispatchDir = dispatchDirOf(world.moduleDir, SLICE, args.sliceDispatch.dispatchId)
  const receiptPath = join(dispatchDir, 'receipt.json')
  const receiptText = await readFile(receiptPath, 'utf8')
  const receipt = JSON.parse(receiptText)
  await writeFile(receiptPath, JSON.stringify({ ...receipt, jobId: 'job-other' }, null, 2), 'utf8')
  const otherJob = await outcomeOf(receiveCall(trusted))
  assert.equal(otherJob.ok, false)
  assert.match(otherJob.message, /作业号/)
  await writeFile(receiptPath, receiptText, 'utf8')
  kept = await attemptOf(world)
  assert.equal(kept.status, 'running')

  // 5) The originating session with the trusted per-job record takes the same original once.
  const received = await receiveCall(trusted)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const after = await attemptOf(world)
  assert.equal(after.status, 'received')
  assert.equal(after.result.path, resultPath)
  assert.equal(after.result.sha256, await sha256Of(resultPath))
})

/** The Slice record as the module stores it now. */
async function sliceOf(world) {
  const module = await readModule(world.moduleDir)
  return (Array.isArray(module.slices) ? module.slices : []).find((item) => item.id === SLICE)
}

/**
 * Rewrite the outlined Slice into a verifying state that opens exactly one external Designer
 * arbitration.
 *
 * The fixture only reaches the state `review-verify` reads - an unbased check whose recorded source
 * fingerprints still match the work tree, one severe question blocker, no previous arbitration - and
 * does not re-run a whole design/implementation/review flow to get there. The dispatch and the receipt
 * still go through the real `review-verify` and `external_agent_run` entries.
 */
async function arbitrationWorld(t) {
  const world = await externalWorld(t, {
    runner: async (options) => {
      options.onBoundary({ phase: 'start' })
      options.onBoundary({ phase: 'end' })
      return {
        structuredOutput: {
          decisions: [{
            id: 'S01-R1-1', result: 'refuted', evidence: '执行者已经用空输入跑过，返回 0'
          }]
        },
        model: 'claude-test',
        durationMs: 9
      }
    }
  })
  const head = (await gitOutput(world.repo, ['rev-parse', 'HEAD'])).trim()
  const source = await readFile(join(world.repo, 'src', 'logic.cpp'))
  const module = await readModule(world.moduleDir)
  const slice = module.slices.find((item) => item.id === SLICE)
  const delivery = createDelivery({
    risk: 'medium', requirements: { checks: [], rules: [], evidence: [] }, budget: {}
  })
  delivery.policy.authorization = {
    quote: '按这个来', source: 'user', at: '2026-01-01T00:00:00.000Z', asOf: SLICE
  }
  // A verification round only judges a frozen candidate: this fixture records the one the real check
  // would have frozen for this snapshot and policy, so the dispatch has a verifiable input version.
  delivery.candidate = createCandidate({ snapshotId: head, policyId: delivery.policy.policyId })
  Object.assign(slice, {
    status: 'verifying',
    reviewFlow: 2,
    workflow: 'C',
    scope: ['src/'],
    design: { focus: 'plugin-dev' },
    checks: [{
      n: 1,
      commit: head,
      unbased: true,
      fileSha256: { 'src/logic.cpp': createHash('sha256').update(source).digest('hex') },
      filesTouched: ['src/logic.cpp'],
      fromStatus: 'implementing'
    }],
    verify: { issueIds: ['S01-R1-1'], part: SLICE, round: 1 },
    issues: [{
      id: 'S01-R1-1', part: SLICE, round: 1, severity: 'red', status: 'question',
      question: true, mustFix: true, issue: '读数入口没有默认值'
    }],
    usage: { [SLICE]: { dispatches: 0, fixRounds: 0, arbitrations: 0 } },
    dispatches: 0,
    deliveryV2: delivery
  })
  await writeJson(join(world.moduleDir, 'module.json'), module)
  return world
}

// Guard: a pilot external Designer arbitration is admitted by the frozen V2 dispatch quota, not by the
// old per-Slice dispatch counter; without the external adapter it stops before writing anything; and
// the business verification may only interpret the result after the V2 receive took that exact original.
test('新协议的外部技术裁决不走旧派发计数，且必须先收同号原件才能解释', async (t) => {
  const world = await arbitrationWorld(t)
  const beforeRevision = (await readModule(world.moduleDir)).revision
  const noAdapter = await outcomeOf(world.buildModuleTool(null).execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC))
  assert.equal(noAdapter.ok, false)
  assert.match(noAdapter.message, /外部适配/)
  assert.equal((await readModule(world.moduleDir)).revision, beforeRevision)
  assert.equal((await sliceOf(world)).verify.arbitration ?? null, null)

  const dispatched = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(dispatched.ok, true, dispatched.text ?? dispatched.reason)
  assert.equal(dispatched.next, 'arbitrate')
  const args = dispatched.externalDispatch?.args
  assert.ok(args !== null && typeof args === 'object', dispatched.text ?? '没有 externalDispatch.args')
  const dispatchId = args.sliceDispatch.dispatchId
  let slice = await sliceOf(world)
  assert.equal(slice.verify.arbitration.dispatchId, dispatchId)
  assert.equal(slice.verify.arbitration.channel, 'external')
  // The old per-Slice dispatch counter is not asked and not spent; only the arbitration counter moved.
  assert.equal(slice.dispatches ?? 0, 0)
  assert.equal(slice.usage[SLICE].dispatches ?? 0, 0)
  assert.equal(slice.usage[SLICE].arbitrations, 1)

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'register', taskId: 'T01', requestId: 'r1', channel: 'external'
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  assert.equal(registered.dispatchId, dispatchId)
  const ran = await world.externalTool.execute({ ...args }, EXEC)
  assert.equal(ran.ok, true, ran.text ?? ran.reason)

  // The dispatch receipt proves which file came back; only the V2 receive settles the attempt, so the
  // verification must not consume this result before that receive took the same original.
  const premature = await outcomeOf(world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC))
  assert.equal(premature.ok, false)
  assert.match(premature.message, /还没有通过 delivery-attempt receive/)
  assert.equal((await sliceOf(world)).verify.arbitration.ingestedAt, null)

  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: ran.resultPath
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  // The entrance grant passed, but the host took it back before the write: the received original and
  // the in-flight arbitration stay as they are, and restoring the grant lets the same original settle.
  const beforeLate = await readModule(world.moduleDir)
  let authCalls = 0
  const lateRevoked = world.buildModuleTool(world.adapter, (facts) => {
    authCalls += 1
    return authCalls === 1 ? fakeAuthorization()(facts) : 'unauthorized'
  })
  const lateRefusal = await outcomeOf(lateRevoked.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC))
  assert.equal(lateRefusal.ok, false)
  assert.match(lateRefusal.message, /授权/)
  assert.ok(authCalls >= 2, `入口与写入前都应核对授权，实际 ${authCalls} 次`)
  assert.equal((await readModule(world.moduleDir)).revision, beforeLate.revision)
  slice = await sliceOf(world)
  assert.equal(slice.status, 'verifying')
  assert.equal(slice.verify.arbitration.ingestedAt, null)
  assert.deepEqual(slice.arbitrationHistory ?? [], [])
  assert.equal((await attemptOf(world)).status, 'received')

  const verified = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  slice = await sliceOf(world)
  assert.notEqual(slice.status, 'verifying')
  const history = Array.isArray(slice.arbitrationHistory) ? slice.arbitrationHistory : []
  assert.equal(history.length, 1)
  assert.notEqual(history[0].ingestedAt, null)
  assert.equal(history[0].dispatchId, dispatchId)
  assert.equal(slice.dispatches ?? 0, 0)
  assert.equal(slice.usage[SLICE].dispatches ?? 0, 0)
})

// Guard: an external design that was already received is a record, not a permission. Once the current
// project grant is taken back, design-ingest may still show the received facts but must not write the
// business state; the original session and the CLI setting stay as they were, and restoring the grant
// lets the very same received original be interpreted normally.
test('外部设计已收后撤权：不写业务状态，恢复授权后可解释', async (t) => {
  const world = await externalWorld(t)
  const { args } = await startExternalDesign(world)
  const registered = await registerExternalDesign(world)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const ran = await world.externalTool.execute({ ...args }, EXEC)
  assert.equal(ran.ok, true, ran.text ?? ran.reason)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: 'A01', resultPath: ran.resultPath
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const before = await readModule(world.moduleDir)

  // Same adapter, same session, same dispatch - only the project grant is gone.
  const revoked = world.buildModuleTool(world.adapter, () => 'unauthorized')
  const refused = await outcomeOf(revoked.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC))
  assert.equal(refused.ok, false)
  assert.match(refused.message, /授权/)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  const kept = after.slices.find((item) => item.id === SLICE)
  assert.equal(kept.status, 'designing')
  assert.equal(kept.design ?? null, null)
  assert.equal(kept.designDispatch.ingestedAt, null)

  // A grant taken back after the entry check and before the state replacement stops the write; the
  // received original and the revision stay, and restoring the grant lets design-ingest finish.
  let authCalls = 0
  const lateRevoked = world.buildModuleTool(world.adapter, (facts) => {
    authCalls += 1
    return authCalls < 3 ? fakeAuthorization()(facts) : 'unauthorized'
  })
  const lateRefusal = await outcomeOf(lateRevoked.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC))
  assert.equal(lateRefusal.ok, false)
  assert.match(lateRefusal.message, /授权/)
  assert.ok(authCalls >= 3, `入口与写入前都应核对授权，实际 ${authCalls} 次`)
  const afterLate = await readModule(world.moduleDir)
  assert.equal(afterLate.revision, before.revision)
  const keptLate = afterLate.slices.find((item) => item.id === SLICE)
  assert.equal(keptLate.status, 'designing')
  assert.equal(keptLate.design ?? null, null)
  assert.equal(keptLate.designDispatch.ingestedAt, null)

  // The grant comes back: the received original is interpreted as usual.
  const allowed = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: ran.resultPath
  }, EXEC)
  assert.equal(allowed.ok, true, allowed.text ?? allowed.reason)
  const ingested = (await readModule(world.moduleDir)).slices.find((item) => item.id === SLICE)
  assert.notEqual(ingested.designDispatch.ingestedAt, null)
  assert.notEqual(ingested.design ?? null, null)
})
