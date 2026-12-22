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
  createCandidate, createDelivery, deliveryInputVersionOf, formalBuiltinSelectionOf, isFormalBuiltinSlice,
  isTeamDelivery, markFormalBuiltin, v2DispatchAccounted
} from '../lib/slice-module/delivery-contract.js'
import { receivedOriginalOf, recordExternalExecution } from '../lib/slice-module/delivery-attempt.js'
import {
  createFileWriterRegistry, createGitWriterGate, createHostWriterObserver
} from '../lib/slice-module/delivery-git-writer.js'
import { installDeliveryPilotHost, installExternalDeliveryPilot } from '../lib/slice-module/delivery-host.js'
import { readModule } from '../lib/slice-module/store.js'
import { recordDispatchWatch, taskBookFingerprintOf } from '../lib/slice-module/taskbook.js'
import { registerRoleDispatch } from '../lib/slice-module/run-command.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeSchedule, fakeTools, gitOutput, initParams, initRepo,
  outlineSlices, reviewResult, tempDir, writeFileIn, writeJson, writeReview
} from './helpers/slice-module.js'
import {
  defaultStopEvidenceOf, stopCheckObservationOf, writerEvidenceWith
} from './helpers/delivery-writers.js'
import { builtinRouteObservationsOf, routeAdapterOf } from './helpers/delivery-writers.js'
import { designerEffortOf } from '../lib/slice-module/workflow.js'

const SLICE = 'S01'
const SOURCE = 'src/logic.cpp'
const EXTRA = 'docs/verification-notes.md'
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const EXEC = { agent: { id: 'lead-1' } }

/** The very tool definition object the trusted composition entrusts to the pilot. */
const SUBAGENT_DEFINITION = {
  name: 'subagent',
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string' },
      prompt: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      reasoning_effort: { type: 'string' }
    }
  }
}

/** A config with every setting the actions read, so nothing falls back to a default by accident. */
const FULL_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: 'deepseek/deepseek-v4.1' },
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

/** The trusted routes, capability grants and per-call overrides of the isolated built-in pilot. */
const BUILTIN_ROUTE = { provider: 'deepseek', model: 'deepseek-v4.1' }
const BUILTIN_CAPABILITIES = [
  {
    channel: 'builtin', role: 'tasker', duty: 'execute', tool: 'subagent', modelSelection: true,
    provider: 'deepseek', model: 'deepseek-v4.1', effort: 'high', costClass: 'low'
  },
  {
    channel: 'builtin', role: 'designer', duty: 'readonly', tool: 'subagent', modelSelection: true,
    provider: 'deepseek', model: 'deepseek-v4.1', effort: 'xhigh', costClass: 'low'
  },
  {
    channel: 'builtin', role: 'designer', duty: 'readonly', tool: 'subagent', modelSelection: true,
    provider: 'deepseek', model: 'deepseek-v4.1', effort: 'high', costClass: 'low'
  },
  {
    channel: 'builtin', role: 'reviewer', duty: 'readonly', tool: 'subagent', modelSelection: true,
    provider: 'deepseek', model: 'deepseek-v4.1', effort: 'low', costClass: 'low'
  }
]
const ROUTE_ARGS = {
  tasker: { provider: 'deepseek', model: 'deepseek-v4.1', reasoning_effort: 'high' },
  designer: { provider: 'deepseek', model: 'deepseek-v4.1', reasoning_effort: 'xhigh' },
  reviewer: { provider: 'deepseek', model: 'deepseek-v4.1', reasoning_effort: 'low' }
}

/** The built-in route the fixture's actual run reports for one attempt. */
function builtinEffortOf({ attempt, module = null, slice = null } = {}) {
  const role = String(attempt?.role ?? '')
  if (role === 'tasker') return 'high'
  if (role === 'reviewer') return 'low'
  if (role === 'designer') return designerEffortOf(module, slice, {}) || 'high'
  return ''
}

/** The trusted route adapter of the isolated built-in pilot. */
function builtinRoute() {
  return routeAdapterOf({
    capabilities: BUILTIN_CAPABILITIES,
    observations: (facts) => builtinRouteObservationsOf(facts.execution, {
      effort: builtinEffortOf(facts)
    })
  })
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
function makeTool(toolOptions, extra = {}) {
  const board = fakeAgentTeams()
  const hostOptions = { ...toolOptions, ...extra }
  // Only a fixture that really installed the product write-area authority gets a host view for it. The
  // tool reads the shared authority and its host facts from that view, exactly as the trusted host
  // hands them over; a tool built without the authority has none.
  const host = hostOptions.deliveryWriterGate !== undefined
    && typeof hostOptions.deliveryWriterGateFactsOf === 'function'
    ? { toolOptions: hostOptions }
    : null
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...FULL_CONFIG, budget: { ...DEFAULT_BUDGET } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSubagents: () => fakeSubagents(),
    now: () => new Date().toISOString(),
    deliveryGuidance: deliveryGuidanceFixture(),
    ...(host === null ? {} : { getDeliveryHost: () => host }),
    ...toolOptions,
    ...extra
  }).definition)
}

/** The same Lead tool over the installed pilot options, with a host scheduler attached. */
function scheduledTool(world, fake) {
  return makeTool(world.installed.toolOptions, { getSchedule: () => fake.schedule })
}

/** The installation identity and the one trial grant of the fixture's controlled writer scenario. */
const TRIAL_INSTALLATION = { installId: 'install-native-trial', hostId: 'host-native-trial' }
const TRIAL_GRANT = { id: 'native-trial-grant', kind: 'slice-window', quote: '开始做这一片' }
/** One already-exited trial process: the host marks it exited, so no process is ever probed. */
const TRIAL_PROCESS = { id: 'trial-tasker', pid: 4242, role: 'tasker', exited: true }

/**
 * The product write-area authority of the isolated fixture, over a real temp-file registry.
 *
 * The gate and the observer are the product ones. Only the host facts are controlled trial facts:
 * the caller is the one lead session with a completed table whose one process is already marked
 * exited (no process is ever probed or signalled), every operation is already ended and cannot be
 * resumed, the trial's write set is
 * complete and bounded, and the one trial grant is valid. A missing or different fact therefore
 * leaves the product gate without proof, which is exactly what the refusal cases rely on.
 * @param registryDir - the empty temp directory this trial installation's registry lives in
 * @returns `{ gate, registryDir, factsOf }`: the product gate and the host facts handed to it
 */
function trialWriterAuthority(registryDir) {
  const installation = { ...TRIAL_INSTALLATION }
  const executionIdOf = (selector = {}) => {
    const explicit = typeof selector?.executionId === 'string' ? selector.executionId.trim() : ''
    if (explicit !== '') return explicit
    const own = typeof selector?.actor?.sessionId === 'string' && selector.actor.sessionId.trim() !== ''
      ? selector.actor.sessionId.trim()
      : (typeof selector?.sessionId === 'string' ? selector.sessionId.trim() : '')
    return `exec:${own || 'lead-1'}`
  }
  const registry = createFileWriterRegistry({
    dir: registryDir,
    authority: { installId: installation.installId, hostId: installation.hostId }
  })
  const observe = createHostWriterObserver({
    hostId: installation.hostId,
    installId: installation.installId,
    processesOf: (selector) => ({
      complete: true, executionId: executionIdOf(selector), items: [{ ...TRIAL_PROCESS }],
      canStart: false, canReactivate: false
    }),
    permission: (facts) => ({ valid: facts?.authorization?.id === TRIAL_GRANT.id }),
    coverage: () => ({
      complete: true, writeConstrained: true, uncovered: [], outputRoots: [], cacheRoots: [], tempRoots: []
    }),
    stop: () => ({ delivered: true }),
    operationOf: (selector) => ({
      executionId: executionIdOf(selector), complete: true, state: 'ended', pending: [], canResume: false
    })
  })
  return {
    registryDir,
    gate: createGitWriterGate({ registry, observe }),
    factsOf: async () => ({
      installation: { ...installation },
      authorization: { ...TRIAL_GRANT }
    })
  }
}

/**
 * Put one trial write-evidence answer in the envelope of the same trial host that answers the gate.
 *
 * The shared isolated-fixture helper labels its output as a generic fixture while the product
 * observer always answers as its host. In this fixture both are the one controlled trial host, so a
 * recorded boundary and the later stop evidence carry the same source and hostId. This is still
 * trial observation, not a real DSH host.
 * @param evidence - one write-evidence function from the isolated fixture helper
 * @returns the same observation, with the trial host's source and hostId
 */
function trialHostEvidenceOf(evidence) {
  return async (request) => {
    const observed = await evidence(request)
    if (observed === null || typeof observed !== 'object') return observed
    const { fixtureId: _fixtureId, ...rest } = observed
    return { ...rest, source: 'host', hostId: TRIAL_INSTALLATION.hostId }
  }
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
    getTools: () => fakeTools(),
    getModelSelection: () => ({ allowedRoutes: () => [BUILTIN_ROUTE] }),
    route: builtinRoute(),
    authorization: fakeAuthorization(),
    writerEvidence: trialHostEvidenceOf(writerEvidenceWith(defaultStopEvidenceOf)),
    logger: { warn() {} }
  })
  // The product write-area authority, backed by a real temp-file registry and the trial host facts
  // below. Every decision (contention refusal, missing proof, occupation and release) is the product
  // gate's own; the host answers only from this isolated scenario and never probes a process.
  const writerAuthority = trialWriterAuthority(join(root, 'writer-registry'))
  await mkdir(writerAuthority.registryDir, { recursive: true })
  Object.assign(installed.toolOptions, {
    deliveryWriterGate: writerAuthority.gate,
    deliveryWriterGateFactsOf: writerAuthority.factsOf
  })
  return { root, repo, moduleDir, ctx, installed, writerAuthority, tool: makeTool(installed.toolOptions) }
}

/**
 * A module started directly into implementation under the delivery protocol. The task book the start
 * answers with is the one the plugin really wrote for this dispatch.
 */
async function directWorld(t) {
  const world = await pilotBase(t)
  const created = await world.tool.execute(initParams(world.moduleDir, world.repo, {
    workflow: 'A1', acceptance: ['实现结果能通过检查并从基线核出真实改动']
  }), EXEC)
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
function dispatchExec(prompt, definition = SUBAGENT_DEFINITION, route = {}) {
  const role = route.role ?? 'tasker'
  const args = { ...ROUTE_ARGS[role] ?? ROUTE_ARGS.tasker }
  if (typeof route.effort === 'string') args.reasoning_effort = route.effort
  return {
    agent: { id: 'lead-1' },
    definition,
    token: Symbol('dsh.tool.execution'),
    arguments: { description: '委托一件事', prompt, ...args }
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

/** The host identities of one dispatch; a later dispatch of the same world gets its own. */
const FIRST_DISPATCH = { childId: 'child-1', messageId: 'msg-1', runId: 'run-1' }
const SECOND_DISPATCH = { childId: 'child-2', messageId: 'msg-2', runId: 'run-2' }

/** A `subagent/start` notice of the child that call started. */
function startInfo({ childId = FIRST_DISPATCH.childId, runId = FIRST_DISPATCH.runId } = {}) {
  return { id: childId, parentSessionId: 'lead-1', runId, provider: 'in-process', local: true }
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
async function finishRun(world, receipt, {
  childId = FIRST_DISPATCH.childId, runId = FIRST_DISPATCH.runId
} = {}) {
  await world.ctx.emit('subagent/end', {
    id: childId, parentSessionId: 'lead-1', runId, lastAssistantMessage: receipt
  })
  await world.installed.host.whenSettled()
}

/** Dispatch one registered attempt through the controlled channel. */
async function dispatchOnce(world, prompt, ids = FIRST_DISPATCH, route = {}) {
  const childId = ids?.childId ?? FIRST_DISPATCH.childId
  const messageId = ids?.messageId ?? FIRST_DISPATCH.messageId
  const runId = ids?.runId ?? FIRST_DISPATCH.runId
  const role = route?.role ?? 'tasker'
  const effort = route?.effort
  const accepted = fakeNext(world, [
    ['agent/inbox/inserted', insertedPayload({ childId, messageId, prompt })],
    ['agent/inbox/claimed', { ...insertedPayload({ childId, messageId, prompt }), turn: 1 }],
    ['subagent/start', startInfo({ childId, runId })]
  ])
  const outcome = await world.ctx.waterfall('tools/execute', dispatchExec(prompt, SUBAGENT_DEFINITION, { role, effort }), accepted.next)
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
  const beforeWiden = await readModule(world.moduleDir)
  const widened = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: SLICE,
    paths: [EXTRA], reason: '这次还要改到说明文件', userQuote: '可以顺带改这个文件'
  }, EXEC)
  assert.equal(widened.ok, true, widened.text ?? widened.reason)
  const staleInputVersion = attempt.inputVersion
  const liveSlice = await sliceOf(world)
  assert.notEqual(liveSlice.snapshots.base, staleInputVersion.base)

  // A first snapshot read as history must not become current on a retry without proving the publish
  // evidence for that version. The host publish record is already present, but the input version is
  // changed only for this read; the retry sees the old input and must refuse instead of booking current.
  const originalProvenance = world.installed.toolOptions.deliveryArtifactProvenance
  let reverted = false
  const racingTool = makeTool({
    ...world.installed.toolOptions,
    deliveryArtifactProvenance: async (facts) => {
      if (!reverted) {
        reverted = true
        const current = await readModule(world.moduleDir)
        await writeJson(join(world.moduleDir, 'module.json'), {
          ...beforeWiden, revision: current.revision + 1
        })
      }
      return originalProvenance(facts)
    }
  })
  const racing = await refusalOf(racingTool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC))
  assert.equal(racing.ok, false)
  assert.match(racing.message, /当期|历史|重新收件/)
  assert.equal(((await attemptOf(world)).lateReceipts ?? []).length, 0)
  const widenedAgain = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: SLICE,
    paths: [EXTRA], reason: '这次还要改到说明文件', userQuote: '可以顺带改这个文件'
  }, EXEC)
  assert.equal(widenedAgain.ok, true, widenedAgain.text ?? widenedAgain.reason)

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
  const outcome = await world.ctx.waterfall('tools/execute', dispatchExec(registered.dispatchMessage, SUBAGENT_DEFINITION, { role: 'designer' }), refused.next)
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

/** One call and either its answer or the refusal sentence. */
async function refusalOf(promise) {
  try {
    const value = await promise
    return { ok: true, value }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

/** The delivery JSON a real Tasker hands in for one implementation round. */
function deliveryBodyOf() {
  return `${JSON.stringify({
    filesTouched: ['src/logic.cpp'],
    report: { done: '按任务书改了实现', issues: '没有', next: '没有' },
    scopeRequests: [],
    contractQuestions: [],
    selfCheck: '按实现规则自测过'
  }, null, 2)}\n`
}

/** One `check` call on the Slice of the pilot world. */
function checkCall(world, fields = {}) {
  return world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, ...fields }, EXEC)
}

// Guard: a Slice on the formal delivery protocol only ever interprets the original its attempt really
// received. The delivery file can sit at the registered destination and be perfectly valid; until the
// attempt took it back with `receive`, `check` must not consume it, and after the receive it has to work
// on exactly those bytes.
test('实现 check 只认已收原件：receive 前拒绝，收下同一份后可跑，换字节仍拦', async (t) => {
  const world = await directWorld(t)
  const written = world.started
  // The book of a controlled dispatch names the destination registration generates; the old fixed
  // result path is not the only output it orders any more.
  const book = await readFile(written.taskBookPath, 'utf8')
  assert.match(book, /原件目的地/)
  assert.equal(book.includes('S01-impl.json'), false)
  assert.equal(written.delivery.part, SLICE)
  await writeFileIn(world.repo, SOURCE, 'int Compute(int value) { return value + 2; }\n')
  // Nothing is registered yet: a perfectly valid file at the old fixed result path is not this Slice's
  // controlled delivery and must not pass the check.
  const oldDefault = join(world.moduleDir, SLICE, 'results', 'S01-impl.json')
  await mkdir(dirname(oldDefault), { recursive: true })
  await writeFile(oldDefault, deliveryBodyOf(), 'utf8')
  const notRegistered = await refusalOf(checkCall(world, { resultPath: oldDefault }))
  assert.equal(notRegistered.ok, false)
  assert.match(notRegistered.message, /登记/)
  const registered = await registerCall(world, {
    stage: 'implementation', role: 'tasker', part: SLICE,
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  let attempt = await attemptOf(world)
  const body = await publishArtifact(attempt, deliveryBodyOf())

  // The file is at the registered destination and the receipt would match it, but the attempt is only
  // reserved: the business step must not read it as this round's delivery.
  const premature = await refusalOf(checkCall(world, { resultPath: attempt.artifactPath }))
  assert.equal(premature.ok, false)
  assert.match(premature.message, /receive/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)

  await dispatchOnce(world, registered.dispatchMessage)
  await finishRun(world, receiptOf(attempt, body))
  const started = await startedCall(world, attempt)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  assert.equal((await attemptOf(world)).status, 'received')

  // The received record names the bytes of that one original: rewriting the file in place is a different
  // delivery and must not be taken as the same result.
  await writeFile(attempt.artifactPath, body.replace('按任务书改了实现', '换了一版实现'), 'utf8')
  const changedBytes = await refusalOf(checkCall(world, { resultPath: attempt.artifactPath }))
  assert.equal(changedBytes.ok, false)
  assert.match(changedBytes.message, /字节|原件/)
  await writeFile(attempt.artifactPath, body, 'utf8')

  const checked = await checkCall(world, { resultPath: attempt.artifactPath })
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal((await sliceOf(world)).status === 'implementing', false)
})

// Guard: a receipt taken while its input version was current must not be interpreted after the input
// moved on. The user widens the range after the receive, so the registered baseline is no longer the
// current one and the check has to stop instead of advancing the business state on the old version.
test('收下原件后输入变了，check 不能借旧结果推进', async (t) => {
  const world = await directWorld(t)
  const written = world.started
  await writeFileIn(world.repo, SOURCE, 'int Compute(int value) { return value + 2; }\n')
  const registered = await registerCall(world, {
    stage: 'implementation', role: 'tasker', part: SLICE,
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  const body = await publishArtifact(attempt, deliveryBodyOf())
  await dispatchOnce(world, registered.dispatchMessage)
  await finishRun(world, receiptOf(attempt, body))
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)

  const widened = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: SLICE,
    paths: [EXTRA], reason: '这次还要改到说明文件', userQuote: '可以顺带改这个文件'
  }, EXEC)
  assert.equal(widened.ok, true, widened.text ?? widened.reason)

  const refused = await refusalOf(checkCall(world, { resultPath: attempt.artifactPath }))
  assert.equal(refused.ok, false)
  assert.match(refused.message, /输入版本/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)
})

/** Drive one V2 implementation dispatch to a received original and a passing check. */
async function checkedWorld(t) {
  const world = await directWorld(t)
  const written = world.started
  await writeFileIn(world.repo, SOURCE, 'int Compute(int value) { return value + 2; }\n')
  const registered = await registerCall(world, {
    stage: 'implementation', role: 'tasker', part: SLICE,
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  const body = await publishArtifact(attempt, deliveryBodyOf())
  await dispatchOnce(world, registered.dispatchMessage)
  await finishRun(world, receiptOf(attempt, body))
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const checked = await checkCall(world, { resultPath: attempt.artifactPath })
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return { world, attempt }
}

// Guard: the design dispatch of a formal controlled Slice hands the Lead registration first, and its
// book names the registered destination instead of the two fixed design files. design-ingest may only
// interpret the design JSON the attempt received; design.md stays the companion document it always was.
test('设计派发先登记，design-ingest 只解释已收原件', async (t) => {
  const world = await designWorld(t)
  const written = world.started
  assert.equal(written.dispatchMessage ?? null, null)
  assert.equal(written.delivery.next, 'register')
  assert.equal(written.delivery.role, 'designer')
  assert.equal(written.delivery.stage, 'design')
  const book = await readFile(written.taskBookPath, 'utf8')
  assert.match(book, /原件目的地/)
  assert.equal(/你只能写这两个文件/.test(book), false)

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T01', requestId: 'r1', role: 'designer', stage: 'design',
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/', 'test/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: []
  }
  const json = await publishArtifact(attempt, `${JSON.stringify(design, null, 2)}\n`)
  const designMd = join(world.moduleDir, SLICE, 'design.md')
  await writeFileIn(world.moduleDir, 'S01/design.md', '# 设计稿\n\n按计划做。\n')
  const md = await readFile(designMd, 'utf8')
  const receipt = JSON.stringify({
    status: 'ok',
    role: 'designer',
    artifactPath: attempt.artifactPath,
    artifactSha12: sha12Of(json),
    designPath: designMd,
    designMdSha12: sha12Of(md),
    summary: '设计好了',
    questions: [],
    taskBookSha12: attempt.taskBookSha12
  })
  const premature = await refusalOf(world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC))
  assert.equal(premature.ok, false)
  assert.match(premature.message, /receive/)

  await dispatchOnce(world, registered.dispatchMessage, SECOND_DISPATCH, { role: 'designer' })
  await startedCall(world, attempt)
  const mdSha256 = createHash('sha256').update(Buffer.from(md, 'utf8')).digest('hex')
  const changedMd = '# 设计稿\n\n换过的一段话。\n'
  // The host publish record may land only after this receive has already read its first snapshot. That
  // snapshot has no same-version publish proof, so the double-file design is refused for a retry instead
  // of trusting a host answer that re-read a newer module.
  const originalProvenance = world.installed.toolOptions.deliveryArtifactProvenance
  let publishedDuringReceive = false
  const racingTool = makeTool({
    ...world.installed.toolOptions,
    deliveryArtifactProvenance: async (facts) => {
      if (!publishedDuringReceive) {
        publishedDuringReceive = true
        await finishRun(world, receipt, SECOND_DISPATCH)
        await writeFileIn(world.moduleDir, 'S01/design.md', changedMd)
      }
      return originalProvenance(facts)
    }
  })
  const staleReceive = await refusalOf(racingTool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, resultPath: attempt.artifactPath
  }, EXEC))
  assert.equal(staleReceive.ok, false)
  assert.match(staleReceive.message, /发布|待核实|重新收件/)
  assert.equal((await attemptOf(world)).result ?? null, null)
  // The host fixes the whole published package at this moment: the main JSON and the verified design.md
  // with its full digest. A later receive has to reuse that evidence instead of a digest computed later.
  const published = await attemptOf(world)
  assert.equal(published.verifiedPublish.companion.path, designMd)
  assert.equal(published.verifiedPublish.companion.sha256, mdSha256)
  // The swap between the publish and the first receive: a receipt recomputed from the changed prose is
  // not the design the host published, so it cannot become this attempt's companion.
  const swapped = JSON.stringify({ ...JSON.parse(receipt), designMdSha12: sha12Of(changedMd) })
  const earlySwap = await refusalOf(world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: swapped
  }, EXEC))
  assert.equal(earlySwap.ok, false)
  assert.match(earlySwap.message, /不是同一份|配套/)
  assert.equal((await attemptOf(world)).result ?? null, null)
  // A bare result path cannot skip that proof either: the host's published companion is still the
  // authority, so the same changed prose is refused without a receipt to confirm it.
  const bareSwap = await refusalOf(world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, resultPath: attempt.artifactPath
  }, EXEC))
  assert.equal(bareSwap.ok, false)
  assert.match(bareSwap.message, /不是同一份|配套/)
  assert.equal((await attemptOf(world)).result ?? null, null)
  // Restored original: even the bare result path receives the very published package, companion included.
  await writeFileIn(world.moduleDir, 'S01/design.md', md)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, resultPath: attempt.artifactPath
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const receivedAttempt = await attemptOf(world)
  assert.equal(receivedAttempt.result.companion.path, designMd)
  assert.equal(receivedAttempt.result.companion.sha256, mdSha256)
  // The companion design.md belongs to that very handover: once the original was received, a later
  // edit of the prose - with no receipt, or with a freshly computed digest - must not be read back as
  // the same delivery.
  await writeFileIn(world.moduleDir, 'S01/design.md', changedMd)
  const withoutReceipt = await refusalOf(world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC))
  assert.equal(withoutReceipt.ok, false)
  assert.match(withoutReceipt.message, /design\.md|配套|收件|原件/)
  const recomputed = JSON.stringify({ ...JSON.parse(receipt), designMdSha12: sha12Of(changedMd) })
  const withNewDigest = await refusalOf(world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt: recomputed
  }, EXEC))
  assert.equal(withNewDigest.ok, false)
  assert.match(withNewDigest.message, /design\.md|配套|收件|原件/)
  // Nor does re-sending the same main JSON with the changed companion quietly replace the recorded one.
  const swappedAgain = await refusalOf(world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: recomputed
  }, EXEC))
  assert.equal(swappedAgain.ok, false)
  assert.match(swappedAgain.message, /另一份|不是同一份|配套/)
  assert.equal((await attemptOf(world)).result.companion.sha256, mdSha256)
  assert.equal((await sliceOf(world)).design ?? null, null)
  await writeFileIn(world.moduleDir, 'S01/design.md', md)
  // A later instance may interpret that received design only after checking its own caller and
  // authorization; one that cannot check them writes no business state.
  const noSeam = makeTool({})
  const unauthorized = await refusalOf(noSeam.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC))
  assert.equal(unauthorized.ok, false)
  assert.match(unauthorized.message, /授权|适配/)
  const recovered = makeTool({ deliveryAuthorization: fakeAuthorization() })
  const ingested = await recovered.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const slice = await sliceOf(world)
  // The business state points at the received original, never at a fixed design.json nobody wrote.
  assert.equal(slice.design.json, attempt.artifactPath)
  assert.equal(slice.design.md, designMd)
  assert.equal(slice.design.risk, 'medium')
})

// Guard: the Reviewer dispatch is controlled too, and review-ingest may only interpret the result its
// attempt received. Before the receive the file at the registered destination is not this round's
// conclusion; after it, the round is taken back from exactly those bytes.
test('审查派发先登记，review-ingest 只解释已收原件', async (t) => {
  const { world } = await checkedWorld(t)
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.dispatchMessage ?? null, null)
  assert.equal(rendered.delivery.next, 'register')
  assert.equal(rendered.delivery.role, 'reviewer')
  assert.equal(rendered.delivery.part, SLICE)
  assert.equal(rendered.delivery.round, rendered.round)
  const book = await readFile(rendered.taskBookPath, 'utf8')
  assert.match(book, /原件目的地/)

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T02', requestId: 'r2', role: 'reviewer', stage: rendered.delivery.stage,
    part: rendered.delivery.part, round: rendered.delivery.round,
    taskBookPath: rendered.taskBookPath, taskBookSha12: rendered.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  const value = reviewResult({ checklistSize: rendered.checklistSize })
  await writeReview(attempt.artifactPath, value)
  const resultBytes = await readFile(attempt.artifactPath)
  const receipt = JSON.stringify({
    status: 'ok',
    role: 'reviewer',
    artifactPath: attempt.artifactPath,
    artifactSha12: createHash('sha256').update(resultBytes).digest('hex').slice(0, 12),
    summary: '审完了',
    findings: [],
    taskBookSha12: attempt.taskBookSha12
  })
  const premature = await refusalOf(world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC))
  assert.equal(premature.ok, false)
  assert.match(premature.message, /receive/)

  await dispatchOnce(world, registered.dispatchMessage, SECOND_DISPATCH, { role: 'reviewer' })
  await finishRun(world, receipt, SECOND_DISPATCH)
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  // The instance that received the original is gone. A later instance may still interpret that
  // received record, but only after checking its own caller and project authorization; one that
  // cannot check them must not write business state, and it never falls back to a fixed result file.
  const noSeam = makeTool({})
  const unauthorized = await refusalOf(noSeam.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC))
  assert.equal(unauthorized.ok, false)
  assert.match(unauthorized.message, /授权|适配/)
  assert.equal((await sliceOf(world)).reviews.at(-1).ingestedAt, null)
  const recovered = makeTool({ deliveryAuthorization: fakeAuthorization() })
  const ingested = await recovered.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const slice = await sliceOf(world)
  const review = (Array.isArray(slice.reviews) ? slice.reviews : []).at(-1)
  assert.equal(review.ingestedAt !== null, true)
  assert.equal(review.resultPath, attempt.artifactPath)
})

// Guard: a formal fix round is a controlled dispatch too. The public action that opens it answers with
// the registration guide instead of the old message, and its attempt registers against the fix book.
test('正式修复轮由公开动作给出受控派发，登记后可交回', async (t) => {
  const { world } = await checkedWorld(t)
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T02', requestId: 'r2', role: 'reviewer', stage: rendered.delivery.stage,
    part: rendered.delivery.part, round: rendered.delivery.round,
    taskBookPath: rendered.taskBookPath, taskBookSha12: rendered.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  await writeReview(attempt.artifactPath, reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [{
      severity: 'red',
      category: 'bug',
      file: SOURCE,
      line: 1,
      issue: '读数为空时结算会崩',
      impact: '结算直接失败',
      fix: '补上空读数',
      evidence: 'int Compute(int value)',
      entry: 'user-input',
      reachability: 'certain',
      triggerPath: '读数为空时调用结算',
      checkItem: null,
      continues: null,
      failureCondition: { when: '读数为空且带取消标记时调用结算', actual: '抛出 TypeError', expected: '返回 0' },
      repair: {
        origin: 'initial',
        risk: 'normal',
        cause: '空读数没有默认值',
        principle: '结算入口先判断读数是否为空',
        solution: '读数为空时返回 0',
        cases: [],
        failure: 'execution'
      }
    }]
  }))
  const receipt = JSON.stringify({
    status: 'ok',
    role: 'reviewer',
    artifactPath: attempt.artifactPath,
    artifactSha12: await sha256Of(attempt.artifactPath).then((digest) => digest.slice(0, 12)),
    summary: '审出一个必须修的问题',
    findings: [{ severity: 'red', category: 'bug', file: SOURCE, line: 1 }],
    taskBookSha12: attempt.taskBookSha12
  })
  await dispatchOnce(world, registered.dispatchMessage, SECOND_DISPATCH, { role: 'reviewer' })
  await finishRun(world, receipt, SECOND_DISPATCH)
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.status, 'fixing')
  assert.equal(verified.delivery.next, 'register')
  assert.equal(verified.delivery.role, 'tasker')
  assert.equal(verified.delivery.stage, 'fix')
  assert.match(String(verified.text), /delivery-attempt/)
  assert.equal(verified.dispatchMessage ?? null, null)
  const fixRegistered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T03', requestId: 'r3', role: 'tasker', stage: 'fix',
    part: verified.delivery.part, round: verified.delivery.round,
    taskBookPath: verified.delivery.taskBookPath, taskBookSha12: verified.delivery.taskBookSha12
  }, EXEC)
  assert.equal(fixRegistered.ok, true, fixRegistered.text ?? fixRegistered.reason)
  const fixAttempt = await attemptOf(world)
  assert.equal(fixAttempt.stage, 'fix')
  assert.equal(fixAttempt.taskId, 'T03')
})

/**
 * Rewrite the outlined Slice into a verifying state that opens exactly one built-in Designer
 * arbitration. The fixture only reaches the state `review-verify` reads; the dispatch, the registration
 * and the receipt still go through the real actions.
 */
async function builtinArbitrationWorld(t) {
  const world = await pilotBase(t)
  const created = await world.tool.execute(initParams(world.moduleDir, world.repo, { workflow: 'C' }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const outlinePath = join(world.moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  assert.equal((await world.tool.execute({ action: 'outline-ingest', moduleDir: world.moduleDir, outlinePath }, EXEC)).ok, true)
  assert.equal((await world.tool.execute({
    action: 'outline-approve', moduleDir: world.moduleDir, userQuote: '大纲可以'
  }, EXEC)).ok, true)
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
  // A verification round only judges a frozen candidate: the fixture records the one the real check
  // would have frozen for this snapshot and policy.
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

// Guard: the built-in Designer arbitration of a formal controlled Slice is a controlled dispatch too,
// and review-verify may only interpret the decisions its attempt received. Before the receive the result
// at the registered destination is not this round's conclusion.
test('技术裁决先登记，review-verify 只解释已收原件', async (t) => {
  const world = await builtinArbitrationWorld(t)
  const dispatched = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(dispatched.ok, true, dispatched.text ?? dispatched.reason)
  assert.equal(dispatched.next, 'arbitrate')
  assert.equal(dispatched.dispatchMessage ?? null, null)
  assert.equal(dispatched.delivery.next, 'register')
  assert.equal(dispatched.delivery.role, 'designer')
  assert.equal(dispatched.delivery.stage, 'verify')
  assert.equal(dispatched.delivery.part, SLICE)
  assert.equal(dispatched.delivery.round, 1)
  assert.match(String(dispatched.text), /delivery-attempt/)

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T01', requestId: 'r1', role: 'designer', stage: 'verify', part: SLICE, round: 1,
    taskBookPath: dispatched.taskBookPath, taskBookSha12: dispatched.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  const body = await publishArtifact(attempt, `${JSON.stringify({
    decisions: [{ id: 'S01-R1-1', result: 'refuted', evidence: '执行者已经用空输入跑过，返回 0' }]
  }, null, 2)}\n`)
  const receipt = JSON.stringify({
    status: 'ok',
    role: 'designer',
    artifactPath: attempt.artifactPath,
    artifactSha12: sha12Of(body),
    summary: '裁决完成',
    taskBookSha12: attempt.taskBookSha12
  })
  const premature = await refusalOf(world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC))
  assert.equal(premature.ok, false)
  assert.match(premature.message, /receive/)
  assert.equal((await sliceOf(world)).verify.arbitration.ingestedAt, null)

  await dispatchOnce(world, registered.dispatchMessage, SECOND_DISPATCH, { role: 'designer' })
  await finishRun(world, receipt, SECOND_DISPATCH)
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const verified = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  const slice = await sliceOf(world)
  assert.notEqual(slice.status, 'verifying')
  const history = Array.isArray(slice.arbitrationHistory) ? slice.arbitrationHistory : []
  assert.equal(history.length, 1)
  assert.notEqual(history[0].ingestedAt, null)
})

/** Drive one V2 implementation dispatch to a received original, without taking the check. */
async function receivedImplementationOf(t) {
  const world = await directWorld(t)
  const written = world.started
  await writeFileIn(world.repo, SOURCE, 'int Compute(int value) { return value + 2; }\n')
  const registered = await registerCall(world, {
    stage: 'implementation', role: 'tasker', part: SLICE,
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  const body = await publishArtifact(attempt, deliveryBodyOf())
  await dispatchOnce(world, registered.dispatchMessage)
  await finishRun(world, receiptOf(attempt, body))
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt: receiptOf(attempt, body)
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  return { world, attempt, registered }
}

// Guard: once the formal built-in channel was selected, a later tool instance neither interprets the
// old fixed result path nor starts another dispatch with an old book. Reading the received original is
// allowed only when that instance can still check the real caller and the project authorization.
test('正式开工后换工具实例：只读已收记录，没有授权不写业务状态，发派发先停', async (t) => {
  const { world, attempt } = await receivedImplementationOf(t)
  // A perfectly valid delivery at the old fixed result path is not this Slice's controlled delivery.
  const oldDefault = join(world.moduleDir, SLICE, 'results', 'S01-impl.json')
  await mkdir(dirname(oldDefault), { recursive: true })
  await writeFile(oldDefault, deliveryBodyOf(), 'utf8')
  const slice = await sliceOf(world)
  assert.equal(slice.deliveryV2.formalBuiltin?.source, 'slice-start')

  // No delivery adapter and no authorization boundary: the instance can show the records, but the
  // received original must not become a business state here.
  const plain = makeTool({})
  const unauthorized = await refusalOf(plain.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: oldDefault
  }, EXEC))
  assert.equal(unauthorized.ok, false)
  assert.match(unauthorized.message, /授权|适配/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)
  const view = await plain.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(view.ok, true, view.text ?? view.reason)
  assert.match(String(view.text), /已收/)

  // The adapter can still be installed while the current grant was taken back after the receipt: the
  // business state is not written either.
  const revoked = makeTool({ ...world.installed.toolOptions, deliveryAuthorization: () => 'unauthorized' })
  const revokedCheck = await refusalOf(revoked.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: attempt.artifactPath
  }, EXEC))
  assert.equal(revokedCheck.ok, false)
  assert.match(revokedCheck.message, /授权/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)

  // An instance that can still check the caller and the authorization may interpret the received
  // record, but only that one: the stray old-path file is refused.
  const recovered = makeTool({
    deliveryAuthorization: fakeAuthorization(),
    deliveryWriteEvidence: trialHostEvidenceOf(defaultStopEvidenceOf),
    // A fresh instance still shares the installation's product write-area authority; the trusted host
    // hands it the same gate and trial facts without the pilot adapter or its route seams.
    deliveryWriterGate: world.writerAuthority.gate,
    deliveryWriterGateFactsOf: world.writerAuthority.factsOf
  })
  const stray = await refusalOf(recovered.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: oldDefault
  }, EXEC))
  assert.equal(stray.ok, false)
  assert.match(stray.message, /原件目的地|登记/)
  const checked = await recovered.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: attempt.artifactPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.notEqual((await sliceOf(world)).status, 'implementing')

  // A new dispatch on this recovered instance is refused before any old book, guidance or record
  // change is produced.
  const before = await readModule(world.moduleDir)
  const rendered = await refusalOf(recovered.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC))
  assert.equal(rendered.ok, false)
  assert.match(rendered.message, /适配|受控/)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.slices.find((item) => item.id === SLICE).reviews ?? [], [])
})

// Guard: two legal tasks of the same role/stage/part/round must not hide each other. The explicit
// original of the received task selects it; no identity at all is an ambiguity, not "the newest".
test('同段轮两个不同任务：显式原件能解释，没有唯一身份就报歧义', async (t) => {
  const { world, attempt: a01, registered: first } = await receivedImplementationOf(t)
  const written = world.started
  const second = await registerCall(world, {
    taskId: 'T02', requestId: 'r2', stage: 'implementation', role: 'tasker', part: SLICE,
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(second.ok, true, second.text ?? second.reason)
  const a02 = await attemptOf(world)
  assert.notEqual(a02.attemptId, a01.attemptId)
  assert.equal(a02.status, 'reserved')

  const ambiguous = await refusalOf(world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC))
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.message, /多个尝试|歧义|唯一/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)

  // The explicit path of A01 resolves which delivery this step interprets, but the second reserved
  // task could still be activated: without proof that it cannot start, the check must not freeze.
  const stillWritable = await refusalOf(world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: a01.artifactPath
  }, EXEC))
  assert.equal(stillWritable.ok, false)
  assert.match(stillWritable.message, /停写|退出|写者|A02|检查/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)

  // With the host proving the second task never started and cannot start again, the explicit original
  // of A01 is still interpreted as that branch's delivery while A02 stays reserved history.
  const releasedTool = makeTool({
    ...world.installed.toolOptions,
    deliveryWriteEvidence: trialHostEvidenceOf(writerEvidenceWith((request) => stopCheckObservationOf(request, {
      stateOf: (writer) => (writer.kind === 'attempt' && writer.attemptId === a02.attemptId
        ? 'not-started'
        : 'released')
    }))),
  })
  const checked = await releasedTool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: a01.artifactPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = await sliceOf(world)
  assert.notEqual(slice.status, 'implementing')
  const live = slice.deliveryV2.attempts.find((item) => item.attemptId === a02.attemptId)
  assert.equal(live.status, 'reserved')
  assert.equal(first.artifactPath, a01.artifactPath)
})

// Guard: a replaced or cancelled attempt of the same task is not revived by naming its old path; the
// current task attempt is the only one this step may interpret.
test('同任务已替换的旧号不能被一条路径复活', async (t) => {
  const world = await directWorld(t)
  const written = world.started
  const first = await registerCall(world, {
    stage: 'implementation', role: 'tasker', part: SLICE,
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  })
  assert.equal(first.ok, true, first.text ?? first.reason)
  const a01 = await attemptOf(world)
  const cancelled = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'cancel', attemptId: a01.attemptId
  }, EXEC)
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  const second = await registerCall(world, { requestId: 'r2', stage: 'implementation', role: 'tasker', part: SLICE, taskBookPath: written.taskBookPath, taskBookSha12: written.sha12 })
  assert.equal(second.ok, true, second.text ?? second.reason)
  const a02 = await attemptOf(world)
  assert.equal(a02.status, 'reserved')
  const afterRegister = await sliceOf(world)
  const replaced = afterRegister.deliveryV2.attempts.find((item) => item.attemptId === a01.attemptId)
  assert.equal(replaced.status, 'replaced')
  await publishArtifact(a01, deliveryBodyOf())
  const revived = await refusalOf(world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: a01.artifactPath
  }, EXEC))
  assert.equal(revived.ok, false)
  assert.match(revived.message, /替换|取消|结束/)
  assert.equal(((await sliceOf(world)).checks ?? []).length, 0)
})

// Guard: a late execution record of an attempt that was already replaced only adds its own history;
// it must not turn the task active again or take the current pointer from the live attempt.
test('旧号被替换后，迟到的外部执行证据只补记自己，不抢任务指针', async (t) => {
  const world = await directWorld(t)
  const module = await readModule(world.moduleDir)
  const slice = module.slices.find((item) => item.id === SLICE)
  const generation = Number.isInteger(module.planGeneration) ? module.planGeneration : 1
  const dispatchOf = (id) => ({
    dispatchId: id, role: 'designer', stage: 'design', cli: 'claude', model: '', effortLevel: '',
    outDir: join(world.moduleDir, SLICE, 'dispatches', id), cwd: world.repo, taskBookPath: '', taskBookSha12: '',
    part: null, round: null,
    at: '2026-01-01T00:00:00.000Z'
  })
  const attemptOfRecord = (fields) => ({
    requestId: '', requestSha: '', role: 'designer', stage: 'design', part: null, round: null,
    sliceId: SLICE, planGeneration: generation, policyId: slice.deliveryV2.policy.policyId,
    taskBookPath: '', taskBookSha12: '', inputVersion: null, session: 'lead-1', channel: 'external',
    status: 'reserved', startState: 'unknown', budget: { reserved: true, spent: false },
    hostStart: null, createdAt: '2026-01-01T00:00:00.000Z', startedAt: null, receivedAt: null,
    endedAt: null, result: null, lateReceipts: [], ...fields
  })
  slice.deliveryV2.attempts = [
    attemptOfRecord({
      attemptId: 'A01', taskId: 'T01', requestId: 'r1', externalDispatch: dispatchOf('D-old'),
      startPermit: { claimId: 'claim-old', at: '2026-01-01T00:00:00.000Z', tool: 'external_agent_run', session: 'lead-1' },
      status: 'replaced', budget: { reserved: false, spent: true }, replacedBy: 'A02'
    }),
    attemptOfRecord({
      attemptId: 'A02', taskId: 'T01', requestId: 'r2', externalDispatch: dispatchOf('D-new'),
      startPermit: { claimId: 'claim-new', at: '2026-01-01T00:00:00.000Z', tool: 'external_agent_run', session: 'lead-1' }
    })
  ]
  slice.deliveryV2.tasks = [{
    taskId: 'T01', role: 'designer', stage: 'design', part: null, round: null, status: 'active',
    currentAttemptId: 'A02', attemptCount: 2,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
  }]
  await writeJson(join(world.moduleDir, 'module.json'), module)
  const recorded = await recordExternalExecution({
    moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A01', claimId: 'claim-old',
    dispatchId: 'D-old', jobId: 'job-old', session: 'lead-1',
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z',
    status: 'completed', at: '2026-01-01T00:01:00.000Z'
  })
  assert.equal(recorded.changed, true, recorded.reason)
  const after = await sliceOf(world)
  const old = after.deliveryV2.attempts.find((item) => item.attemptId === 'A01')
  const live = after.deliveryV2.attempts.find((item) => item.attemptId === 'A02')
  assert.equal(old.externalRun.jobId, 'job-old')
  assert.equal(old.status, 'replaced')
  assert.deepEqual(old.budget, { reserved: false, spent: true })
  assert.equal(after.deliveryV2.tasks[0].currentAttemptId, 'A02')
  assert.equal(after.deliveryV2.tasks[0].status, 'active')
  assert.equal(live.status, 'reserved')
  assert.deepEqual(live.budget, { reserved: true, spent: false })
})

// Guard: the formal built-in selection is persistent and one-way, and it is never inferred from an
// external record or from a status a person filled in. The dispatch accounting follows that same
// selection: merely having the protocol record no longer hands out a free dispatch.
test('正式内置选择只由持久写入或可信内置事实构成，计数跟着真实选择走', () => {
  const base = { id: SLICE, status: 'implementing', deliveryV2: createDelivery({ risk: 'medium' }) }
  assert.equal(formalBuiltinSelectionOf(base), null)
  assert.equal(isFormalBuiltinSlice(base), false)
  assert.equal(v2DispatchAccounted(base), false)
  assert.equal(v2DispatchAccounted(base, { pilot: true }), true)

  const marked = { ...base, deliveryV2: { ...base.deliveryV2 } }
  assert.equal(markFormalBuiltin(marked, { at: '2026-01-01T00:00:00.000Z', source: 'slice-start' }), true)
  assert.deepEqual(formalBuiltinSelectionOf(marked), { at: '2026-01-01T00:00:00.000Z', source: 'slice-start' })
  assert.equal(isFormalBuiltinSlice(marked), true)
  assert.equal(v2DispatchAccounted(marked), true)
  // One-way: a later write never replaces the selection that already opened the channel.
  assert.equal(markFormalBuiltin(marked, { at: '2026-01-02T00:00:00.000Z', source: 'review-render' }), false)

  // A record written before the marker existed is recognized by its own trusted controlled facts.
  const oldBuiltin = {
    ...base,
    deliveryV2: {
      ...base.deliveryV2,
      attempts: [{ attemptId: 'A01', channel: 'builtin', startPermit: { claimId: 'c1' } }]
    }
  }
  assert.equal(isFormalBuiltinSlice(oldBuiltin), true)
  // An external record and a hand-filled status are not built-in controlled facts.
  const externalAttempt = {
    ...base,
    deliveryV2: {
      ...base.deliveryV2,
      attempts: [{ attemptId: 'A01', channel: 'external', externalDispatch: { dispatchId: 'D1' } }]
    }
  }
  assert.equal(isFormalBuiltinSlice(externalAttempt), false)
  // An external registration still belongs to the V2 ledger, so its dispatches keep being accounted there.
  assert.equal(v2DispatchAccounted(externalAttempt), true)
  const handFilled = {
    ...base,
    deliveryV2: {
      ...base.deliveryV2,
      attempts: [{ attemptId: 'A01', channel: 'builtin', status: 'running', budget: { reserved: false, spent: true } }]
    }
  }
  assert.equal(isFormalBuiltinSlice(handFilled), false)
  assert.equal(v2DispatchAccounted(handFilled), false)
})

// Guard: on a Slice that already selected the formal built-in channel, an evidence-driven failure keeps
// its records but cuts off the old continuation: no old Tasker dispatch, no task restore, no count, no
// old watch or reminder. The Lead is told to continue through a new controlled registration instead.
test('正式已选后证据改判失败只留证据，不再续派旧 Tasker', async (t) => {
  const { world } = await checkedWorld(t)
  const before = await sliceOf(world)
  assert.equal(before.deliveryV2.formalBuiltin?.source, 'slice-start')
  const beforeLegacy = {
    total: before.dispatches ?? 0,
    usage: before.usage?.[SLICE]?.dispatches ?? 0
  }
  const beforeAttempts = (before.deliveryV2.attempts ?? []).length
  const module = await readModule(world.moduleDir)
  module.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeJson(join(world.moduleDir, 'module.json'), module)
  const failed = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: SLICE,
    evidenceKind: 'build', by: 'lead', name: 'unity', passed: false,
    output: 'Build finished with 3 errors'
  }, EXEC)
  assert.equal(failed.ok, false, failed.text ?? String(failed.reason))
  assert.equal(failed.sendBack, false)
  assert.equal(failed.dispatchMessage ?? null, null)
  assert.equal(failed.dispatchHint ?? null, null)
  assert.match(String(failed.text), /失败已.*记录/)
  assert.match(String(failed.text), /没有派|没有扣次数/)
  assert.match(String(failed.text), /delivery-attempt/)
  const after = await sliceOf(world)
  assert.equal(after.status, 'implementing')
  assert.equal(after.checks.at(-1).passed, false)
  assert.equal((after.verifications ?? []).some((entry) => entry.passed === false), true)
  assert.equal(after.dispatchWatch, undefined)
  assert.deepEqual({
    total: after.dispatches ?? 0,
    usage: after.usage?.[SLICE]?.dispatches ?? 0
  }, beforeLegacy)
  assert.equal((after.deliveryV2.attempts ?? []).length, beforeAttempts)
})

/**
 * A C-mode module whose first start is a built-in Designer dispatch, with a host scheduler attached so
 * the test can tell a book that was only signed from a dispatch that really went out.
 */
async function designScheduledWorld(t, fake) {
  const world = await pilotBase(t)
  const tool = scheduledTool(world, fake)
  assert.equal((await tool.execute(initParams(world.moduleDir, world.repo, { workflow: 'C' }), EXEC)).ok, true)
  const outlinePath = join(world.moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  assert.equal((await tool.execute({ action: 'outline-ingest', moduleDir: world.moduleDir, outlinePath }, EXEC)).ok, true)
  assert.equal((await tool.execute({
    action: 'outline-approve', moduleDir: world.moduleDir, userQuote: '大纲可以'
  }, EXEC)).ok, true)
  const started = await tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '开始做这一片'
  }, EXEC)
  return { ...world, tool, started }
}

/** A module started directly into implementation, with a host scheduler attached. */
async function directScheduledWorld(t, fake) {
  const world = await pilotBase(t)
  const tool = scheduledTool(world, fake)
  assert.equal((await tool.execute(initParams(world.moduleDir, world.repo, {
    workflow: 'A1', acceptance: ['实现结果能通过检查并从基线核出真实改动']
  }), EXEC)).ok, true)
  const started = await tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  return { ...world, tool, started }
}

// Guard: signing the task book of a formal V2 dispatch is not the dispatch. Neither the book nor the
// registration may leave an old per-Slice watch or timer behind: both exist only from the trusted start
// of that very attempt number, with the moment the host recorded.
test('正式 V2 的设计签书与登记都不挂旧提醒，可信启动后恰一条按号提醒', async (t) => {
  const fake = fakeSchedule()
  const world = await designScheduledWorld(t, fake)
  const signed = world.started
  assert.equal(signed.ok, true, signed.text ?? signed.reason)
  // The answer is the controlled one: register first, never the plain three-line book message.
  assert.equal(signed.delivery?.next, 'register')
  assert.equal(signed.dispatchMessage ?? null, null)
  // Signing the book arranged nothing and left no old "already dispatched" watch.
  assert.equal(fake.createCalls().length, 0, JSON.stringify(fake.createCalls()))
  assert.equal((await sliceOf(world)).dispatchWatch ?? null, null)

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T01', requestId: 'r1', role: 'designer', stage: 'design',
    taskBookPath: signed.taskBookPath, taskBookSha12: signed.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  assert.equal(fake.createCalls().length, 0)

  const { accepted } = await dispatchOnce(world, registered.dispatchMessage, FIRST_DISPATCH, { role: 'designer' })
  assert.equal(accepted.state.calls, 1)
  const attempt = await attemptOf(world)
  const started = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'started', attemptId: attempt.attemptId
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(fake.createCalls().length, 1)
  assert.equal(typeof (await attemptOf(world)).reminder?.scheduleId, 'string')
})

// The same rule for the first implementation dispatch: the A1 start only signs its book, and the
// reminder belongs to the registered attempt once the host proves its start.
test('正式 V2 的实现签书不挂旧提醒，登记仍不挂，可信启动后恰一条', async (t) => {
  const fake = fakeSchedule()
  const world = await directScheduledWorld(t, fake)
  const signed = world.started
  assert.equal(signed.ok, true, signed.text ?? signed.reason)
  assert.equal(signed.delivery?.next, 'register')
  assert.equal(signed.dispatchMessage ?? null, null)
  assert.equal(fake.createCalls().length, 0)
  assert.equal((await sliceOf(world)).dispatchWatch ?? null, null)

  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T01', requestId: 'r1', role: 'tasker', stage: 'implementation',
    taskBookPath: signed.taskBookPath, taskBookSha12: signed.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  assert.equal(fake.createCalls().length, 0)
  await dispatchOnce(world, registered.dispatchMessage)
  const attempt = await attemptOf(world)
  const started = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'started', attemptId: attempt.attemptId
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(fake.createCalls().length, 1)
})

// The old protocol keeps its own behavior: a plain Designer dispatch is really out at signing, so its
// watch and timer stay exactly as before.
test('旧片签书仍按原行为挂旧表和到点提醒', async (t) => {
  const fake = fakeSchedule()
  const world = await pilotBase(t)
  const plain = makeTool({}, { getSchedule: () => fake.schedule })
  assert.equal((await plain.execute(initParams(world.moduleDir, world.repo, { workflow: 'C' }), EXEC)).ok, true)
  const outlinePath = join(world.moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  assert.equal((await plain.execute({ action: 'outline-ingest', moduleDir: world.moduleDir, outlinePath }, EXEC)).ok, true)
  assert.equal((await plain.execute({
    action: 'outline-approve', moduleDir: world.moduleDir, userQuote: '大纲可以'
  }, EXEC)).ok, true)
  const started = await plain.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const slice = await sliceOf(world)
  assert.equal(slice.dispatchWatch.role, 'designer')
  assert.equal(fake.createCalls().length, 1)
})

// Guard: a Slice whose design ran through the external channel still needs a formal built-in
// implementation afterwards. Without the controlled adapter that dispatch must stop - it may neither
// fall back to the old three-line message nor skip both accounts - and with both adapters installed it
// has to go out as one V2 registration instead of an old counter charge.
test('外部设计后的内置实现：缺交付适配就停，适配齐备才按 V2 登记', async (t) => {
  const world = await designWorld(t)
  const module = await readModule(world.moduleDir)
  const slice = module.slices.find((item) => item.id === SLICE)
  // This Slice really ran the external channel: the built-in selection was never written, and the only
  // recorded attempt is an external one.
  delete slice.deliveryV2.formalBuiltin
  slice.deliveryV2.attempts = [{
    attemptId: 'A01',
    taskId: 'T01',
    requestId: 'r1',
    role: 'designer',
    stage: 'design',
    sliceId: SLICE,
    planGeneration: 1,
    channel: 'external',
    status: 'received',
    externalDispatch: { dispatchId: 'dsp-external-1' }
  }]
  slice.status = 'designed'
  slice.design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'low',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: [],
    verification: { commands: [], manual: [] },
    questions: []
  }
  await writeJson(join(world.moduleDir, 'module.json'), module)
  const before = await readModule(world.moduleDir)

  const withoutAdapter = makeTool({})
  await assert.rejects(
    () => withoutAdapter.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '按设计做'
    }, EXEC),
    /没有安装交付适配|缺内置适配/
  )
  const untouched = await readModule(world.moduleDir)
  assert.equal(untouched.revision, before.revision)
  const kept = untouched.slices.find((item) => item.id === SLICE)
  assert.equal(kept.status, 'designed')
  assert.equal(kept.snapshots?.base ?? null, null)
  assert.deepEqual(legacyDispatchUsageOf(kept), legacyDispatchUsageOf(slice))

  // A constructed instance whose project authorization was withdrawn must stop the very same manual
  // confirmation before the baseline or implementing state is written, and the recovered adapter has to
  // be able to finish that confirmation afterwards.
  const revoked = makeTool({
    ...world.installed.toolOptions,
    deliveryAuthorization: () => 'unauthorized'
  })
  await assert.rejects(
    () => revoked.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '按设计做'
    }, EXEC),
    /授权/
  )
  const afterRevoked = await readModule(world.moduleDir)
  assert.equal(afterRevoked.revision, before.revision)
  const stillDesigned = afterRevoked.slices.find((item) => item.id === SLICE)
  assert.equal(stillDesigned.status, 'designed')
  assert.equal(stillDesigned.snapshots?.base ?? null, null)
  assert.equal(stillDesigned.deliveryV2.policy.policyId, slice.deliveryV2.policy.policyId)

  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.equal(confirmed.dispatchMessage ?? null, null)
  assert.equal(confirmed.delivery?.next, 'register')
  const after = (await readModule(world.moduleDir)).slices.find((item) => item.id === SLICE)
  assert.notEqual(after.deliveryV2.formalBuiltin ?? null, null)
  assert.deepEqual(legacyDispatchUsageOf(after), legacyDispatchUsageOf(slice))
})

// Guard: a manual confirmation of a built-in V2 design asks the real caller and current project
// authorization before taking the baseline. Revoked access stops with no baseline and no implementing
// state; the recovered grant then completes the same confirmation.
test('受控内置设计确认前撤权就停，恢复授权才拍基线进入实现', async (t) => {
  const world = await designWorld(t)
  const module = await readModule(world.moduleDir)
  const slice = module.slices.find((item) => item.id === SLICE)
  slice.status = 'designed'
  slice.design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'low',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: [],
    verification: { commands: [], manual: [] },
    questions: []
  }
  await writeJson(join(world.moduleDir, 'module.json'), module)
  const before = await readModule(world.moduleDir)
  const revoked = makeTool({
    ...world.installed.toolOptions,
    deliveryAuthorization: () => 'unauthorized'
  })
  await assert.rejects(
    () => revoked.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '按设计做'
    }, EXEC),
    /授权/
  )
  const unchanged = await readModule(world.moduleDir)
  assert.equal(unchanged.revision, before.revision)
  const kept = unchanged.slices.find((item) => item.id === SLICE)
  assert.equal(kept.status, 'designed')
  assert.equal(kept.snapshots?.base ?? null, null)
  assert.equal(kept.deliveryV2.policy.policyId, before.slices.find((item) => item.id === SLICE).deliveryV2.policy.policyId)

  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  const after = (await readModule(world.moduleDir)).slices.find((item) => item.id === SLICE)
  assert.equal(after.status, 'implementing')
  assert.notEqual(after.snapshots?.base ?? null, null)
  assert.notEqual(after.deliveryV2.formalBuiltin ?? null, null)
})

// Guard: the protocol marker alone is not "this dispatch belongs to the ledger". A Slice that carries
// the record but is dispatched on the old path this time keeps the old watch and its old text-keyed
// slot; only a dispatch the caller declares controlled defers both to the attempt's trusted start.
test('旧路径上的协议记录仍留旧表和文本计量槽，只有本笔受控才推迟', () => {
  const at = '2026-02-03T04:05:06.000Z'
  const marked = { id: SLICE, deliveryV2: { schema: 1 } }
  recordDispatchWatch(marked, { role: 'reviewer', name: 'reviewer-child', part: null, round: 1, at })
  assert.equal(marked.dispatchWatch?.round, 1)
  recordDispatchWatch(marked, { role: 'reviewer', name: 'reviewer-child', part: null, round: 2, at, controlled: true })
  assert.equal(marked.dispatchWatch ?? null, null)

  const calls = []
  const metrics = { registerRoleDispatch: (payload) => calls.push(payload) }
  const module = { slices: [{ id: SLICE, deliveryV2: { schema: 1 } }] }
  const payload = {
    moduleDir: 'D:/module', module, sliceId: SLICE, role: 'reviewer', stage: 'review',
    taskBookPath: 'D:/module/task.md', sha12: '0123456789ab', at
  }
  registerRoleDispatch({ metrics }, payload)
  assert.equal(calls.length, 1)
  registerRoleDispatch({ metrics }, { ...payload, deliveryControlled: true })
  assert.equal(calls.length, 1)
})

/** A host tool table that also knows the external runner, so an external Reviewer can be dispatched. */
function externalTools() {
  const table = fakeTools()
  return {
    get(name, agent) {
      if (name === 'external_agent_run') return { parameters: { type: 'object', properties: {} } }
      return table.get(name, agent)
    }
  }
}

/** The shipped defaults with the Reviewer explicitly configured as an external CLI. */
const EXTERNAL_REVIEWER_CONFIG = {
  ...FULL_CONFIG,
  externalAgents: {
    designer: { enabled: false, cli: 'claude', model: '' },
    reviewer: { enabled: true, cli: 'claude', model: '' }
  }
}

// Guard: an external Reviewer round of a Slice already fixed on the delivery channel is admitted by the
// external branch. The missing built-in adapter is not its problem - only a built-in next step is - so the
// first dispatch and the same-round re-dispatch both go out as external, while the very same Slice taken
// on the built-in channel still stops for the missing adapter.
test('外部 Reviewer 首派与同轮重派都不因缺内置适配被拦，内置通道仍照停', async (t) => {
  const { world, attempt } = await receivedImplementationOf(t)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: attempt.artifactPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  // The contrast stays: the built-in channel of this very Slice needs its adapter and refuses.
  const builtin = makeTool({ deliveryAuthorization: fakeAuthorization() })
  const refused = await refusalOf(builtin.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC))
  assert.equal(refused.ok, false)
  assert.match(refused.message, /适配|受控/)

  // Only the external adapter is installed: the configured external Reviewer is dispatched without
  // borrowing the built-in one.
  const externalInstall = installExternalDeliveryPilot({
    modules: [world.moduleDir],
    authorization: fakeAuthorization(),
    getSubagents: () => fakeSubagents()
  })
  const external = makeTool(externalInstall.toolOptions, {
    getConfig: () => EXTERNAL_REVIEWER_CONFIG,
    getTools: () => externalTools()
  })
  const rendered = await external.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.external, true)
  assert.equal(rendered.deliveryPilot, true)
  assert.equal(rendered.dispatchMessage ?? null, null)
  assert.equal(typeof rendered.externalDispatch?.args, 'object')
  const firstDispatchId = rendered.dispatchId

  // The same round is re-dispatched on the same channel: the external admission and the recorded
  // session/model are checked again, not the built-in adapter.
  const resent = await external.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE }, EXEC)
  assert.equal(resent.ok, true, resent.text ?? resent.reason)
  assert.equal(resent.external, true)
  assert.equal(resent.dispatchMessage ?? null, null)
  assert.equal(typeof resent.externalDispatch?.args, 'object')
  assert.notEqual(resent.dispatchId, firstDispatchId)
  const slice = await sliceOf(world)
  assert.equal(slice.status, 'reviewing')
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].ingestedAt, null)
  assert.equal(reviews[0].dispatch?.dispatchId, resent.dispatchId)
  assert.equal(reviews[0].dispatch?.resultPath ?? null, null)
})

// Guard: naming an old original path does not bypass the task book this step still expects. A received
// attempt of the replaced book is not this step's delivery even when its path is spelled out, while two
// legal attempts of the same round that really used the current book stay distinguishable by original.
test('同轮重派后旧路径不能越过当前任务书，同书两个尝试仍按原件区分', () => {
  const attempt = (id, book, bookPath = '') => ({
    attemptId: id,
    taskId: 'T01',
    role: 'reviewer',
    stage: 'review',
    part: SLICE,
    round: 1,
    sliceId: SLICE,
    planGeneration: 1,
    taskBookSha12: book,
    taskBookPath: bookPath,
    status: 'received',
    budget: { reserved: false, spent: true },
    artifactPath: `D:/module/${SLICE}/results/g1-${id}.json`,
    result: { path: `D:/module/${SLICE}/results/g1-${id}.json`, sha256: 'a'.repeat(64), sha12: 'a'.repeat(12) }
  })
  const oldPath = `D:/module/${SLICE}/tasks/S01-R1-review-dsp-old.md`
  const currentPath = `D:/module/${SLICE}/tasks/S01-R1-review-dsp-new.md`
  const sliceWith = (attempts) => ({
    id: SLICE,
    status: 'reviewing',
    deliveryV2: {
      ...createDelivery({ risk: 'medium' }),
      attempts
    }
  })
  const slice = sliceWith([
    attempt('A01', 'oldbook000001', oldPath), attempt('A02', 'newbook000001', currentPath)
  ])
  const step = { module: { planGeneration: 1 }, slice, role: 'reviewer', stage: 'review', part: SLICE, round: 1 }
  const stale = receivedOriginalOf({
    ...step,
    resultPath: `D:/module/${SLICE}/results/g1-A01.json`,
    taskBookSha12: 'newbook000001',
    taskBookPath: currentPath
  })
  assert.notEqual(stale.problem, '')
  assert.match(stale.problem, /任务书/)
  const current = receivedOriginalOf({
    ...step,
    resultPath: `D:/module/${SLICE}/results/g1-A02.json`,
    taskBookSha12: 'newbook000001',
    taskBookPath: currentPath
  })
  assert.equal(current.problem, '')
  assert.equal(current.attempt.attemptId, 'A02')

  // A legacy record can keep the same short fingerprint across a re-dispatch, while the server still
  // knows the new dispatch path. Without an explicit original the unique current attempt is selected;
  // naming the old path is refused; two current attempts still require an explicit original.
  const sameBook = 'samebook000001'
  const sameSlice = sliceWith([
    attempt('A03', sameBook, `${oldPath}.same`),
    attempt('A04', sameBook, `${currentPath}.same`),
    attempt('A05', sameBook, `${currentPath}.same`)
  ])
  const sameStep = { ...step, slice: sameSlice }
  const uniqueCurrent = receivedOriginalOf({
    ...sameStep,
    slice: sliceWith([sameSlice.deliveryV2.attempts[0], sameSlice.deliveryV2.attempts[1]]),
    taskBookSha12: sameBook,
    taskBookPath: `${currentPath}.same`
  })
  assert.equal(uniqueCurrent.problem, '')
  assert.equal(uniqueCurrent.attempt.attemptId, 'A04')
  const oldSameSha = receivedOriginalOf({
    ...sameStep,
    resultPath: `D:/module/${SLICE}/results/g1-A03.json`,
    taskBookSha12: sameBook,
    taskBookPath: `${currentPath}.same`
  })
  assert.notEqual(oldSameSha.problem, '')
  assert.match(oldSameSha.problem, /任务书|路径|旧/)
  const ambiguous = receivedOriginalOf({
    ...sameStep,
    taskBookSha12: sameBook,
    taskBookPath: `${currentPath}.same`
  })
  assert.notEqual(ambiguous.problem, '')
  assert.match(ambiguous.problem, /多个尝试|歧义|唯一/)
  const pickedOne = receivedOriginalOf({
    ...sameStep,
    resultPath: `D:/module/${SLICE}/results/g1-A05.json`,
    taskBookSha12: sameBook,
    taskBookPath: `${currentPath}.same`
  })
  assert.equal(pickedOne.problem, '')
  assert.equal(pickedOne.attempt.attemptId, 'A05')

  // A fixed-path book that is missing or corrupt leaves no current fingerprint: an old signed attempt
  // cannot be judged as this step's delivery, while a normal attempt without a book still passes.
  const missingBook = receivedOriginalOf({
    ...sameStep,
    slice: sliceWith([attempt('A01', 'oldbook000001', oldPath)]),
    taskBookSha12: '',
    taskBookPath: oldPath,
    requireTaskBookSha12: true
  })
  assert.notEqual(missingBook.problem, '')
  assert.match(missingBook.problem, /任务书|读不到|损坏/)
  const noBook = receivedOriginalOf({
    ...sameStep,
    slice: sliceWith([attempt('A06', '', '')]),
    resultPath: `D:/module/${SLICE}/results/g1-A06.json`,
    taskBookSha12: sameBook,
    taskBookPath: currentPath,
    requireTaskBookSha12: true
  })
  assert.equal(noBook.problem, '')
  assert.equal(noBook.attempt.attemptId, 'A06')
})

/** A module started in `auto` mode whose first dispatch is the built-in Designer. */
async function autoDesignWorld(t) {
  const world = await pilotBase(t)
  // `auto` is a direct mode: `init` already writes the one synthetic Slice and its approved outline, so
  // no outline is imported before the first dispatch.
  assert.equal((await world.tool.execute(initParams(world.moduleDir, world.repo, { workflow: 'auto' }), EXEC)).ok, true)
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, userQuote: '开始做这一片'
  }, EXEC)
  return { ...world, started }
}

// Guard: a controlled Auto->C original that does not carry valid slices is an incomplete delivery, not a
// reason to read another outline file that happens to sit in the Slice directory.
test('受控 Auto→C 原件缺 slices 就停，不读片目录里的旧大纲', async (t) => {
  const world = await autoDesignWorld(t)
  const written = world.started
  assert.equal(written.ok, true, written.text ?? written.reason)
  assert.equal(written.delivery?.next, 'register')
  const registered = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T01', requestId: 'r1', role: 'designer', stage: 'design',
    taskBookPath: written.taskBookPath, taskBookSha12: written.sha12
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await attemptOf(world)
  // A stale outline sits exactly where an older version used to look for one.
  await writeJson(join(world.moduleDir, SLICE, 'outline.json'), { slices: [{ id: 'S01', title: '旧大纲' }] })
  const body = await publishArtifact(attempt, `${JSON.stringify({ workflow: 'C' }, null, 2)}\n`)
  const receipt = JSON.stringify({
    status: 'ok',
    role: 'designer',
    artifactPath: attempt.artifactPath,
    artifactSha12: sha12Of(body),
    summary: '改成大纲',
    questions: [],
    taskBookSha12: attempt.taskBookSha12
  })
  await dispatchOnce(world, registered.dispatchMessage, SECOND_DISPATCH, { role: 'designer', effort: 'high' })
  await finishRun(world, receipt, SECOND_DISPATCH)
  await startedCall(world, attempt)
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE,
    op: 'receive', attemptId: attempt.attemptId, receipt
  }, EXEC)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const before = await readModule(world.moduleDir)
  const refused = await refusalOf(world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE, receipt
  }, EXEC))
  assert.equal(refused.ok, false)
  assert.match(refused.message, /slices|大纲|原件/)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.outline ?? null, before.outline ?? null)
})
