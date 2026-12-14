/**
 * Skeleton regression for the native task book of the V2 delivery pilot on the built-in channel.
 *
 * The books used here are the ones the plugin really writes during a first start (writeTaskBook), and
 * their issued fingerprint covers the prompt while the whole file carries an extra block. The positive
 * path registers that exact file, hands the one dispatch to the bound host definition, takes the
 * original from the registered destination and receives it once. The negative cases cover what must not
 * slip through: a task book edited after registration, an input version that moved on, and a receipt
 * that never belonged to this attempt. Everything runs offline with a local host double and fake
 * tools; no CLI, model, profile or real dispatch is touched.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import {
  createCandidate, createDelivery, deliveryInputVersionOf, isTeamDelivery
} from '../lib/slice-module/delivery-contract.js'
import { installDeliveryPilotHost } from '../lib/slice-module/delivery-host.js'
import { readModule } from '../lib/slice-module/store.js'
import { taskBookFingerprintOf } from '../lib/slice-module/taskbook.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, tempDir, writeFileIn, writeJson
} from './helpers/slice-module.js'

const SLICE = 'S01'
const SOURCE = 'src/logic.cpp'
const EXTRA = 'docs/verification-notes.md'
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const EXEC = { agent: { id: 'lead-1' } }

/** The very tool definition object the trusted composition entrusts to the pilot. */
const SUBAGENT_DEFINITION = { name: 'subagent' }

/** A config with every setting the actions read, so nothing falls back to a default by accident. */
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

/** The host session service: rootOf answers the root agent the plugin really asks. */
function fakeSubagents() {
  return {
    async rootOf(agent) {
      return { id: String(agent?.id ?? 'lead-1') }
    }
  }
}

/** The isolated host's authorization boundary, injected by the trusted caller (never by the plugin). */
function fakeAuthorization() {
  return (facts) => {
    const authorization = facts?.authorization !== null && typeof facts.authorization === 'object'
      ? facts.authorization
      : null
    const quote = typeof authorization?.quote === 'string' ? authorization.quote.trim() : ''
    if (quote === '') return 'unauthorized'
    if (typeof facts?.policyId !== 'string' || facts.policyId.trim() === '') return 'unauthorized'
    if (facts?.root?.id !== facts?.caller?.id) return 'unauthorized'
    return 'authorized'
  }
}

/** A Cordis-shaped context recording the adapter's listeners and dispatching the host ABI events. */
function fakeHostContext() {
  const handlers = new Map()
  const ctx = {
    on(name, handler, options) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {
        const current = handlers.get(name) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    logger: { warn() {} },
    listenerCount(name) {
      return (handlers.get(name) ?? []).length
    },
    async emit(name, ...args) {
      for (const handler of [...(handlers.get(name) ?? [])]) await handler(...args)
    },
    async waterfall(name, exec, next) {
      const list = [...(handlers.get(name) ?? [])]
      const run = async (index, current) => (index >= list.length ? next() : list[index](current, () => run(index + 1, current)))
      return run(0, exec)
    }
  }
  return ctx
}

/** The tool the Lead calls, built by the existing factory with the adapter's returned options. */
function makeTool(toolOptions) {
  const board = fakeAgentTeams()
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...FULL_CONFIG, budget: { ...DEFAULT_BUDGET } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSubagents: () => fakeSubagents(),
    now: () => new Date().toISOString(),
    ...toolOptions
  }).definition)
}

/** One fresh repository and one explicitly installed pilot adapter over a module directory. */
async function pilotBase(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await writeFileIn(repo, EXTRA, 'verification notes\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const ctx = fakeHostContext()
  const installed = installDeliveryPilotHost(ctx, {
    modules: [moduleDir],
    toolNames: ['subagent'],
    definitions: [SUBAGENT_DEFINITION],
    getSubagents: () => fakeSubagents(),
    authorization: fakeAuthorization(),
    logger: { warn() {} }
  })
  return { root, repo, moduleDir, ctx, installed, tool: makeTool(installed.toolOptions) }
}

/**
 * A module started directly into implementation under the delivery protocol. The task book the start
 * answers with is the one the plugin really wrote for this dispatch.
 */
async function directWorld(t) {
  const world = await pilotBase(t)
  const created = await world.tool.execute(initParams(world.moduleDir, world.repo, { workflow: 'A1' }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  return { ...world, started }
}

/**
 * A module whose first start is a built-in Designer dispatch: the Slice is designing and has neither a
 * frozen candidate nor an implementation baseline yet, so its input version can only be the argument.
 */
async function designWorld(t) {
  const world = await pilotBase(t)
  const created = await world.tool.execute(initParams(world.moduleDir, world.repo, { workflow: 'C' }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const outlinePath = join(world.moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  assert.equal((await world.tool.execute({ action: 'outline-ingest', moduleDir: world.moduleDir, outlinePath }, EXEC)).ok, true)
  assert.equal((await world.tool.execute({
    action: 'outline-approve', moduleDir: world.moduleDir, userQuote: '大纲可以'
  }, EXEC)).ok, true)
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  return { ...world, started }
}

/** One Slice record as the module stores it now. */
async function sliceOf(world) {
  const module = await readModule(world.moduleDir)
  return (Array.isArray(module.slices) ? module.slices : []).find((item) => item.id === SLICE)
}

/** The newest attempt of the established task. */
async function attemptOf(world) {
  const slice = await sliceOf(world)
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.at(-1) ?? null
}

/** Register the one dispatch of the established task through the real action. */
function registerCall(world, fields = {}) {
  return world.tool.execute({
    action: 'delivery-attempt',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    op: 'register',
    taskId: 'T01',
    requestId: 'r1',
    role: 'tasker',
    ...fields
  }, EXEC)
}

/** The `tools/execute` input one Lead dispatch produces: the host's own token plus the bound definition. */
function dispatchExec(prompt, definition = SUBAGENT_DEFINITION) {
  return {
    agent: { id: 'lead-1' },
    definition,
    token: Symbol('dsh.tool.execution'),
    arguments: { description: '委托一件事', prompt }
  }
}

/** The accepted initial task input the host publishes for one child. */
function insertedPayload({ childId = 'child-1', messageId = 'msg-1', prompt } = {}) {
  return {
    agent: { id: childId },
    message: {
      id: messageId,
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'lead-1' }
    }
  }
}

/** A `subagent/start` notice of the child that call started. */
function startInfo() {
  return { id: 'child-1', parentSessionId: 'lead-1', runId: 'run-1', provider: 'in-process', local: true }
}

/** The fake original subagent tool: counts entries and emits the host events the case asks for. */
function fakeNext(world, events) {
  const state = { calls: 0 }
  return {
    state,
    async next() {
      state.calls += 1
      for (const [name, payload] of events) await world.ctx.emit(name, payload)
      return { isError: false, value: { kind: 'activation' }, content: [{ type: 'text', text: 'started subagent' }] }
    }
  }
}

/** Twelve hex digits of one text, as the receipt writes them. */
function sha12Of(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/** The full SHA-256 of one file's real bytes. */
async function sha256Of(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** The full receipt the Tasker hands in for one registered attempt. */
function receiptOf(attempt, body) {
  return JSON.stringify({
    status: 'ok',
    role: 'tasker',
    artifactPath: attempt.artifactPath,
    artifactSha12: sha12Of(body),
    summary: '按任务书改完了',
    attemptId: attempt.attemptId,
    taskBookSha12: attempt.taskBookSha12,
    policyId: attempt.policyId,
    planGeneration: String(attempt.planGeneration)
  })
}

/** Write the original at the destination the registration generated. */
async function publishArtifact(attempt, body = '{"done":true}\n') {
  await mkdir(dirname(attempt.artifactPath), { recursive: true })
  await writeFile(attempt.artifactPath, body, 'utf8')
  return body
}

/** Hand the run's closing receipt to the adapter, so the host publication record is written. */
async function finishRun(world, receipt) {
  await world.ctx.emit('subagent/end', {
    id: 'child-1', parentSessionId: 'lead-1', runId: 'run-1', lastAssistantMessage: receipt
  })
  await world.installed.host.whenSettled()
}

/** Dispatch one registered attempt through the controlled channel. */
async function dispatchOnce(world, prompt) {
  const accepted = fakeNext(world, [
    ['agent/inbox/inserted', insertedPayload({ prompt })],
    ['agent/inbox/claimed', { ...insertedPayload({ prompt }), turn: 1 }],
    ['subagent/start', startInfo()]
  ])
  const outcome = await world.ctx.waterfall('tools/execute', dispatchExec(prompt), accepted.next)
  await world.installed.host.whenSettled()
  return { outcome, accepted }
}

/** Mark the attempt as really started, reading only the run the adapter already bound. */
function startedCall(world, attempt) {
  return world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'started', attemptId: attempt.attemptId
  }, EXEC)
}

/** The old per-Slice dispatch counters, as a reader of the module sees them. */
function legacyDispatchUsageOf(slice) {
  return { total: slice?.dispatches ?? 0, usage: slice?.usage?.[SLICE]?.dispatches ?? 0 }
}

// Guard: the real first start writes a native task book whose issued fingerprint covers the prompt, not
// the whole file. Registering that exact value has to be what ties the dispatch, the run and the
// original together - a whole-file value is not the issued one - and the old counter stays untouched
// because the frozen V2 ledger accounts for this one dispatch.
test('原生任务书的签发指纹登记一次派发，受控启动后收下同号原件', async (t) => {
  const world = await directWorld(t)
  const written = world.started
  assert.equal(typeof written.taskBookPath, 'string')
  const bookBytes = await readFile(written.taskBookPath, 'utf8')
  const wholeFile = await sha256Of(written.taskBookPath)
  // The issued value is the prompt's fingerprint; the file carries the appended block as well.
  assert.equal(taskBookFingerprintOf(bookBytes), written.sha12)
  assert.notEqual(written.sha12, wholeFile.slice(0, 12), '签发指纹不该等于整文件短散列')

  const registered = await registerCall(world, {
    stage: 'implementation', taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  let attempt = await attemptOf(world)
  assert.equal(attempt.taskBookSha12, written.sha12)
  assert.equal(attempt.taskBookFileSha256, wholeFile)
  assert.equal(attempt.taskBookKind, 'builtin')
  // The implementation start published its baseline, so this attempt works from the baseline version.
  const slice = await sliceOf(world)
  assert.equal(attempt.inputVersion.kind, 'baseline')
  assert.equal(attempt.inputVersion.base, slice.snapshots.base)
  // One dispatch is reserved on the V2 ledger, and the old per-Slice counter was not charged for the
  // start either: one dispatch is one account.
  assert.deepEqual({ reserved: attempt.budget.reserved, spent: attempt.budget.spent }, { reserved: true, spent: false })
  assert.deepEqual(legacyDispatchUsageOf(slice), { total: 0, usage: 0 })
  // The dispatch message quotes the issued fingerprint, not the whole-file prefix.
  assert.match(registered.dispatchMessage, new RegExp(written.sha12))
  // The start answer itself must point at the controlled path: register first, then the message the
  // registration answers with, and the original destination it generates. The plain book message and
  // the old default result path would pass the adapter as an ordinary dispatch and mean nothing.
  assert.equal(written.dispatchMessage ?? null, null)
  assert.equal(written.implPath ?? null, null)
  assert.equal(written.delivery.next, 'register')
  assert.equal(written.delivery.op, 'register')
  assert.equal(written.delivery.role, 'tasker')
  assert.equal(written.delivery.stage, 'implementation')
  assert.equal(written.delivery.taskBookPath, written.taskBookPath)
  assert.equal(written.delivery.taskBookSha12, written.sha12)
  assert.match(written.text, /delivery-attempt/)
  assert.match(written.text, /artifactPath/)
  assert.equal(/把下面这段消息原样发给子智能体/.test(written.text), false)
  assert.equal(registered.artifactPath, attempt.artifactPath)

  const { outcome, accepted } = await dispatchOnce(world, registered.dispatchMessage)
  assert.equal(outcome.isError, false)
  assert.equal(accepted.state.calls, 1)
  attempt = await attemptOf(world)
  assert.equal(attempt.verifiedRun.runId, 'run-1')
  // Handing the same instruction to the original tool again never enters it a second time.
  const repeated = fakeNext(world, [])
  const repeatedOutcome = await world.ctx.waterfall('tools/execute', dispatchExec(registered.dispatchMessage), repeated.next)
  assert.equal(repeatedOutcome?.error?.info?.code, 'DELIVERY_PILOT_REFUSED')
  assert.equal(repeated.state.calls, 0)

  const body = await publishArtifact(attempt)
  await finishRun(world, receiptOf(attempt, body))
  attempt = await attemptOf(world)
  assert.equal(attempt.verifiedPublish.sha256, await sha256Of(attempt.artifactPath))

  const started = await startedCall(world, attempt)
  assert.equal(started.ok, true, started.text ?? started.reason)
  attempt = await attemptOf(world)
  assert.deepEqual({ reserved: attempt.budget.reserved, spent: attempt.budget.spent }, { reserved: false, spent: true })

  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  assert.equal(received.changed, true)
  attempt = await attemptOf(world)
  assert.equal(attempt.status, 'received')
  assert.equal(attempt.result.sha256, await sha256Of(attempt.artifactPath))
  // A repeated delivery of the very same bytes is answered from the record and reads nothing again.
  const again = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(again.ok, true, again.text ?? again.reason)
  assert.equal(again.changed, false)
  // One dispatch, one account: the V2 ledger spent one, the old counter is still zero.
  const after = await sliceOf(world)
  assert.deepEqual(legacyDispatchUsageOf(after), { total: 0, usage: 0 })
  const view = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(view.ok, true, view.text ?? view.reason)
  assert.match(view.text, /已收/)
})

// Guard: a task book edited after the registration is a different input. The controlled channel must not
// hand it over, and the attempt keeps its reservation instead of being dispatched under an old version.
test('登记之后改任务书，旧输入不能再交给宿主', async (t) => {
  const world = await directWorld(t)
  const written = world.started
  const registered = await registerCall(world, {
    stage: 'implementation', taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  await writeFile(written.taskBookPath, `${await readFile(written.taskBookPath, 'utf8')}\n补一句\n`, 'utf8')
  const refused = fakeNext(world, [])
  const outcome = await world.ctx.waterfall('tools/execute', dispatchExec(registered.dispatchMessage), refused.next)
  assert.equal(outcome?.error?.info?.code, 'DELIVERY_PILOT_REFUSED')
  assert.match(String(outcome?.error?.message ?? ''), /任务书/)
  assert.equal(refused.state.calls, 0)
  const attempt = await attemptOf(world)
  assert.deepEqual({ reserved: attempt.budget.reserved, spent: attempt.budget.spent }, { reserved: true, spent: false })
  assert.equal(attempt.startPermit ?? null, null)
  assert.equal(attempt.verifiedRun ?? null, null)
})

// Guard: the original can be perfectly correct and still belong to an input version that has moved on.
// It is kept once as history under the version it was for, never as this delivery's result; the
// current candidate, the reservation and the other attempts' reminders stay as they are.
test('原件正确但当前输入已换：只留一次历史，不接纳为结果', async (t) => {
  const world = await directWorld(t)
  const written = world.started
  const registered = await registerCall(world, {
    stage: 'implementation', taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const { accepted } = await dispatchOnce(world, registered.dispatchMessage)
  assert.equal(accepted.state.calls, 1)
  let attempt = await attemptOf(world)
  const body = await publishArtifact(attempt)
  await finishRun(world, receiptOf(attempt, body))
  const started = await startedCall(world, attempt)
  assert.equal(started.ok, true, started.text ?? started.reason)
  attempt = await attemptOf(world)
  const reservation = { ...attempt.budget }
  assert.deepEqual({ reserved: reservation.reserved, spent: reservation.spent }, { reserved: false, spent: true })

  // The user authorizes a wider range: the current baseline is extended, so the registered input
  // version is not the current one any more.
  const widened = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: SLICE,
    paths: [EXTRA], reason: '这次还要改到说明文件', userQuote: '可以顺带改这个文件'
  }, EXEC)
  assert.equal(widened.ok, true, widened.text ?? widened.reason)
  const staleInputVersion = attempt.inputVersion
  const liveSlice = await sliceOf(world)
  assert.notEqual(liveSlice.snapshots.base, staleInputVersion.base)

  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  assert.match(received.text, /历史/)
  attempt = await attemptOf(world)
  assert.notEqual(attempt.status, 'received')
  assert.equal(attempt.result ?? null, null)
  assert.equal(attempt.lateReceipts.length, 1)
  assert.equal(attempt.lateReceipts[0].reason, 'input-version-changed')
  assert.notEqual(attempt.lateReceipts[0].recordedInputVersion, '')
  assert.notEqual(attempt.lateReceipts[0].currentInputVersion, '')
  assert.deepEqual({ reserved: attempt.budget.reserved, spent: attempt.budget.spent }, { reserved: false, spent: true })
  // The very same original again is a zero change, not a second history entry.
  const repeated = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(repeated.ok, true, repeated.text ?? repeated.reason)
  assert.equal(repeated.changed, false)
  assert.equal((await attemptOf(world)).lateReceipts.length, 1)
  // Another attempt number is not this attempt's history at all: nothing is written for it.
  const foreign = JSON.stringify({
    ...JSON.parse(receiptOf(attempt, body)), attemptId: 'A99'
  })
  await assert.rejects(() => world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: foreign
  }, EXEC), /不是同一次派发|尝试/)
  assert.equal((await attemptOf(world)).lateReceipts.length, 1)
})

// Guard: a design-first dispatch has neither a candidate nor a baseline. Its input version is the
// argument - contract, decisions, approved outline fields, policy and issued book fingerprint - and it
// is never called an implementation snapshot. Changing one of those inputs stops the old version from
// being handed to the host.
test('先设计阶段的论证输入版本不是实施快照，输入一改旧派发就停下', async (t) => {
  const world = await designWorld(t)
  const written = world.started
  // A design-first start is a V2 dispatch too: it points at registration instead of the plain book
  // message, and asks for the original at the destination registration generates.
  assert.equal(written.dispatchMessage ?? null, null)
  assert.equal(written.delivery.next, 'register')
  assert.equal(written.delivery.role, 'designer')
  assert.equal(written.delivery.stage, 'design')
  assert.match(written.text, /delivery-attempt/)
  assert.equal(/把下面这段消息原样发给子智能体/.test(written.text), false)
  const registered = await registerCall(world, {
    stage: 'design', role: 'designer', taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  let attempt = await attemptOf(world)
  assert.equal(attempt.inputVersion.kind, 'argument')
  assert.equal(attempt.inputVersion.snapshotId, undefined)
  assert.equal(attempt.inputVersion.base, undefined)
  assert.match(attempt.inputVersion.digest, /^[0-9a-f]{64}$/)
  const slice = await sliceOf(world)
  assert.equal(slice.snapshots ?? null, null)
  // The design dispatch is a V2 dispatch too: the old counter was not charged for the start.
  assert.deepEqual(legacyDispatchUsageOf(slice), { total: 0, usage: 0 })

  const decided = await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir,
    text: '验收要多一条', reason: '用户新加了要求', userQuote: '这条也要算验收'
  }, EXEC)
  assert.equal(decided.ok, true, decided.text ?? decided.reason)

  const refused = fakeNext(world, [])
  const outcome = await world.ctx.waterfall('tools/execute', dispatchExec(registered.dispatchMessage), refused.next)
  assert.equal(outcome?.error?.info?.code, 'DELIVERY_PILOT_REFUSED')
  assert.match(String(outcome?.error?.message ?? ''), /论证输入版本|输入版本/)
  assert.equal(refused.state.calls, 0)
  attempt = await attemptOf(world)
  assert.deepEqual({ reserved: attempt.budget.reserved, spent: attempt.budget.spent }, { reserved: true, spent: false })
})

// Guard: the input version is derived from the records and never downgraded. A frozen candidate wins and
// has to match the current policy; a broken or foreign candidate is a refusal, not a reason to fall back
// to the baseline. After an authorized scope-add the current baseline is the extended one, and the
// originally published baseline stays visible as its origin.
test('输入版本优先冻结候选，损坏的候选不降级，基准以扩大后的现行值为准', () => {
  const delivery = createDelivery({ risk: 'medium', requirements: { checks: [], rules: [], evidence: [] } })
  const policyId = delivery.policy.policyId
  const module = { contract: { goal: '把流程做出来', nonGoals: [], acceptance: [] } }
  const slice = { id: SLICE, status: 'verifying', deliveryV2: { ...delivery } }
  const candidate = createCandidate({ snapshotId: 'a'.repeat(40), policyId })
  slice.deliveryV2.candidate = candidate
  const fromCandidate = deliveryInputVersionOf(module, slice)
  assert.equal(fromCandidate.ok, true)
  assert.equal(fromCandidate.version.kind, 'candidate')
  assert.equal(fromCandidate.version.candidateId, candidate.candidateId)

  // A candidate frozen under another policy is not silently replaced by the baseline.
  slice.snapshots = { base: 'b'.repeat(40) }
  slice.deliveryV2.candidate = { ...candidate, policyId: 'another-policy' }
  const foreign = deliveryInputVersionOf(module, slice)
  assert.equal(foreign.ok, false)
  assert.match(foreign.problem, /政策/)

  // A candidate record that cannot be read is a refusal as well.
  slice.deliveryV2.candidate = { candidateId: candidate.candidateId }
  const broken = deliveryInputVersionOf(module, slice)
  assert.equal(broken.ok, false)
  assert.match(broken.problem, /候选/)

  // Without a candidate the current baseline wins, and the originally published one stays as origin.
  slice.deliveryV2.candidate = null
  slice.deliveryV2.baseline = { base: 'b'.repeat(40), head: null, headState: 'commit' }
  slice.snapshots = { base: 'c'.repeat(40) }
  const fromBaseline = deliveryInputVersionOf(module, slice)
  assert.equal(fromBaseline.ok, true)
  assert.equal(fromBaseline.version.kind, 'baseline')
  assert.equal(fromBaseline.version.base, 'c'.repeat(40))
  assert.equal(fromBaseline.version.origin, 'b'.repeat(40))

  // A fix or review step with neither candidate nor baseline has no verifiable input: no invention.
  slice.status = 'fixing'
  delete slice.snapshots
  delete slice.deliveryV2.baseline
  const missing = deliveryInputVersionOf(module, slice)
  assert.equal(missing.ok, false)
  assert.match(missing.problem, /没有可核对|没有冻结候选/)
  assert.equal(isTeamDelivery(slice), true)

  // Every source keeps its own field boundary: moving one sentence from `nonGoals` to `acceptance`
  // changes the input, and so does moving one outline entry between two of its lists.
  const designSliceOf = (fields = {}) => ({
    id: SLICE, status: 'designing', ...fields, deliveryV2: createDelivery({ risk: 'medium' })
  })
  const nonGoals = deliveryInputVersionOf(
    { contract: { goal: 'g', nonGoals: ['compile'], acceptance: [] } }, designSliceOf()
  )
  const acceptance = deliveryInputVersionOf(
    { contract: { goal: 'g', nonGoals: [], acceptance: ['compile'] } }, designSliceOf()
  )
  assert.equal(nonGoals.ok, true)
  assert.equal(acceptance.ok, true)
  assert.notEqual(nonGoals.version.digest, acceptance.version.digest)
  const outlineAcceptance = deliveryInputVersionOf(
    { contract: {} }, designSliceOf({ acceptance: ['one'], dependsOn: [] })
  )
  const outlineDependsOn = deliveryInputVersionOf(
    { contract: {} }, designSliceOf({ acceptance: [], dependsOn: ['one'] })
  )
  assert.notEqual(outlineAcceptance.version.digest, outlineDependsOn.version.digest)
  // Decisions are digested in id order, so the order they are recorded in cannot change the version.
  const decision = (id) => ({
    id, kind: 'goal', text: `text ${id}`, reason: `reason ${id}`, userQuote: '按这个来'
  })
  const ordered = deliveryInputVersionOf(
    { contract: { decisions: [decision('D-1'), decision('D-2')] } }, designSliceOf()
  )
  const reversed = deliveryInputVersionOf(
    { contract: { decisions: [decision('D-2'), decision('D-1')] } }, designSliceOf()
  )
  assert.equal(ordered.version.digest, reversed.version.digest)
})
