/**
 * Skeleton regression for the explicit delivery-pilot host adapter.
 *
 * The adapter is only useful when a trusted composition installs it with the very tool definition object
 * it entrusts and with its synchronous project-authorization judgement. This one test covers the entry
 * boundary that must not regress silently: a same-named definition object the caller did not bind never
 * receives a controlled dispatch, the bound one enters the original tool at most once, and the verified
 * run is recorded only from the initial insertion and the real claim of that very message inside the
 * granted call. Everything runs in a local, model-free host double; no profile, model or real DSH event
 * is touched.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import { installDeliveryPilotHost } from '../lib/slice-module/delivery-host.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeTools, initParams, initRepo, tempDir, writeFileIn
} from './helpers/slice-module.js'
import { routeAdapterOf } from './helpers/delivery-writers.js'

const SLICE = 'S01'
const SOURCE = 'src/logic.cpp'
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const EXEC = { agent: { id: 'lead-1' } }

/** The very tool definition object the trusted composition hands to the pilot. */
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

/** The trusted route classification the isolated composition injects. */
const ROUTE_CAPABILITIES = [{
  channel: 'builtin', role: 'tasker', duty: 'execute', tool: 'subagent', modelSelection: true,
  provider: 'deepseek', model: 'deepseek-v4.1', effort: 'high', costClass: 'low'
}]

/** The per-call override the Lead passes, matching the dispatched role settings. */
const ROUTE_ARGS = { provider: 'deepseek', model: 'deepseek-v4.1', reasoning_effort: 'high' }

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
    const authorization = facts?.authorization !== null && typeof facts?.authorization === 'object'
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
    deliveryGuidance: deliveryGuidanceFixture(),
    ...toolOptions
  }).definition)
}

/** One git repo, one direct A1 module, and the explicitly installed pilot adapter over it. */
async function pilotWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const ctx = fakeHostContext()
  const installed = installDeliveryPilotHost(ctx, {
    modules: [moduleDir],
    toolNames: ['subagent'],
    definitions: [SUBAGENT_DEFINITION],
    getSubagents: () => fakeSubagents(),
    getTools: () => fakeTools(),
    getModelSelection: () => ({ allowedRoutes: () => [{ provider: 'deepseek', model: 'deepseek-v4.1' }] }),
    route: routeAdapterOf({ capabilities: ROUTE_CAPABILITIES }),
    authorization: fakeAuthorization(),
    logger: { warn() {} }
  })
  const tool = makeTool(installed.toolOptions)
  const created = await tool.execute(initParams(moduleDir, repo, {
    workflow: 'A1', acceptance: ['受控通道只接受绑定的派发，并留下可核的启动证据']
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const started = await tool.execute({
    action: 'slice-start', moduleDir, sliceId: SLICE, paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  return { root, moduleDir, tool, ctx, installed }
}

/** Register the one attempt this test dispatches, through the real action. */
async function registerCall(world) {
  const bookPath = join(world.root, 'task.md')
  await writeFile(bookPath, '# 任务书\n\n把这件事做完\n', 'utf8')
  const sha12 = createHash('sha256').update(await readFile(bookPath)).digest('hex').slice(0, 12)
  const result = await world.tool.execute({
    action: 'delivery-attempt',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    op: 'register',
    taskId: 'T01',
    requestId: 'r1',
    role: 'tasker',
    stage: 'implementation',
    taskBookPath: bookPath,
    taskBookSha12: sha12
  }, EXEC)
  assert.equal(result.ok, true, result.text ?? result.reason)
  return result
}

/** One attempt record by number, as the module stores it now. */
async function attemptRecordOf(world, attemptId) {
  const module = await readModule(world.moduleDir)
  const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => item.id === SLICE)
  return (slice?.deliveryV2?.attempts ?? []).find((item) => item.attemptId === attemptId) ?? null
}

/** The `tools/execute` input one Lead dispatch produces: the host's own token plus the bound definition. */
function dispatchExec(prompt, definition = SUBAGENT_DEFINITION) {
  return {
    agent: { id: 'lead-1' },
    definition,
    token: Symbol('dsh.tool.execution'),
    arguments: { description: '委托一件事', prompt, ...ROUTE_ARGS }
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

test('受控通道只认绑定的 definition 实例，同号只进一次，证据按调用内的插入和领取记下', async (t) => {
  const world = await pilotWorld(t)
  // The pilot only reads explicitly declared, normalized absolute modules and only trusts bound
  // definition objects: neither can be guessed from a dispatch text or from a bare tool name.
  assert.throws(() => installDeliveryPilotHost(fakeHostContext(), {
    modules: ['relative/module'], definitions: [SUBAGENT_DEFINITION]
  }), /绝对/)
  assert.throws(() => installDeliveryPilotHost(fakeHostContext(), {
    modules: [world.moduleDir], toolNames: ['subagent']
  }), /definition/)
  const registered = await registerCall(world)
  const prompt = registered.dispatchMessage
  assert.equal(typeof prompt, 'string')

  // A same-named definition object the trusted caller did not bind is not the controlled channel.
  const clone = { name: 'subagent' }
  const untrusted = fakeNext(world, [])
  const untrustedOutcome = await world.ctx.waterfall('tools/execute', dispatchExec(prompt, clone), untrusted.next)
  assert.equal(untrustedOutcome?.error?.info?.code, 'DELIVERY_PILOT_REFUSED')
  assert.equal(untrusted.state.calls, 0)
  assert.equal((await attemptRecordOf(world, registered.attemptId)).startPermit ?? null, null)

  // The bound definition enters the original tool once; the accepted insertion and its real claim are the
  // only evidence of the run, and both happened inside this granted call.
  const accepted = fakeNext(world, [
    ['agent/inbox/inserted', insertedPayload({ prompt })],
    ['agent/inbox/claimed', { ...insertedPayload({ prompt }), turn: 1 }],
    ['subagent/start', startInfo()]
  ])
  const outcome = await world.ctx.waterfall('tools/execute', dispatchExec(prompt), accepted.next)
  assert.equal(outcome.isError, false)
  assert.equal(accepted.state.calls, 1)
  let attempt = await attemptRecordOf(world, registered.attemptId)
  assert.equal(attempt.verifiedRun.runId, 'run-1')
  assert.equal(attempt.verifiedRun.messageId, 'msg-1')
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  // The same registered dispatch never reaches the original tool a second time.
  const repeated = fakeNext(world, [])
  const repeatedOutcome = await world.ctx.waterfall('tools/execute', dispatchExec(prompt), repeated.next)
  assert.equal(repeatedOutcome?.error?.info?.code, 'DELIVERY_PILOT_REFUSED')
  assert.equal(repeated.state.calls, 0)
  attempt = await attemptRecordOf(world, registered.attemptId)
  assert.equal(attempt.verifiedRun.runId, 'run-1')

  world.installed.dispose()
  assert.equal(world.ctx.listenerCount('tools/execute'), 0)
  assert.equal(world.ctx.listenerCount('subagent/start'), 0)
})
