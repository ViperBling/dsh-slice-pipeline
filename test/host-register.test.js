import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CANARY = 'legacy-route-canary-77'

/** Cordis context double that records every inject call and the tools it registers. */
function fakeContext() {
  const registered = []
  const injected = []
  const routes = []
  const fetchRoutes = []
  const events = []
  const ctx = {
    skills: {
      registerProvider(create) {
        create({ invalidate() {} })
        return () => {}
      }
    },
    on(name) {
      events.push(name)
      return () => {}
    },
    inject(services, callback) {
      injected.push(services)
      if (services[0] === 'tools') {
        callback({
          get: () => undefined,
          logger: { warn() {} },
          tools: {
            register(definition) {
              registered.push(definition)
              return () => {
                const index = registered.indexOf(definition)
                if (index >= 0) registered.splice(index, 1)
              }
            }
          },
          effect(create) { create() }
        })
        return
      }
      if (services[0] === 'connection') {
        callback({
          get: () => undefined,
          logger: { warn() {} },
          connection: {
            fetch: {
              register(route) {
                fetchRoutes.push(route)
                return () => {}
              }
            }
          },
          effect(create) { create() }
        })
        return
      }
      if (services[0] === 'webServer') {
        callback({
          get: () => undefined,
          logger: { warn() {} },
          webServer: {
            register(route) {
              routes.push(route)
              return () => {}
            }
          },
          effect(create) { create() }
        })
      }
    },
    logger: { warn() {} }
  }
  return { ctx, registered, injected, routes, fetchRoutes, events }
}

test('the ordinary live assembly keeps single-root shared parts only and refuses physical suspend early', async (t) => {
  const { existsSync } = await import('node:fs')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { LIVE_MODULES } = await import('../lib/slice-module/live-host.js')
  const composition = await import('../lib/slice-module/delivery-composition.js')
  assert.deepEqual(
    LIVE_MODULES.map((spec) => spec.name),
    ['authority', 'guidance', 'writer', 'suspension', 'evidence', 'runRecords', 'p4'])
  for (const kept of ['createTrustedDeliveryComposition', 'moduleProgressSummaryOf', 'hostSummaryFactsOf']) {
    assert.equal(typeof composition[kept], 'function', kept)
  }
  // Pure calculations stay re-exported for public-subpath compatibility; branch-merge actions and the
  // dual-root workspace grouping view are no longer part of this subpath.
  for (const pure of [
    'baselineTreeDigestOf', 'branchChangesDigestOf', 'authorizationDigestOf',
    'parallelWorkersOf', 'readOnlyExecutionOf', 'possibleWriterOf', 'takeoverOf'
  ]) {
    assert.equal(typeof composition[pure], 'function', pure)
  }
  for (const removed of ['workspaceModuleGroupsOf', 'integrateBranchDeliveries', 'createDeliveryIntegrationEvidence']) {
    assert.equal(Object.hasOwn(composition, removed), false, removed)
  }
  assert.equal(existsSync(new URL('../lib/slice-module/live-isolation.js', import.meta.url)), false)
  assert.equal(existsSync(new URL('../lib/slice-module/live-integration.js', import.meta.url)), false)
  // Physical suspend/resume belonged to the retired controlled V2 flow: the wired port must refuse
  // before any module write so an ordinary Slice can never be left in `stopping`.
  const dir = await mkdtemp(join(tmpdir(), 'live-assembly-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { createLiveSuspension } = await import('../lib/slice-module/live-suspension.js')
  const port = createLiveSuspension({ get: () => undefined }, {
    installation: { installId: 'install-001', hostId: 'host-00001' }, storageDir: dir
  }).deliverySuspension
  const refused = await port.approve({
    kind: 'suspend', agent: { id: 'root-1' }, callId: 'call-1',
    moduleDir: join(dir, 'module'), sliceId: 'S01', interruptId: 'S02'
  })
  assert.equal(refused.ok, false)
  assert.match(String(refused.problem), /旧受控 V2/)
})

test('apply registers the module tool and the external agent tool', async () => {
  const { apply } = await import('../lib/index.js')
  const { ctx, registered, injected } = fakeContext()

  await apply(ctx, {})

  assert.deepEqual(
    registered.map((definition) => definition.name).sort(),
    ['external_agent_run', 'slice_module'])
  assert.ok(injected.length > 0)
  for (const services of injected) {
    assert.equal(services.includes('workflowEngine'), false)
  }
})

test('the default host installs no delivery witness and subscribes no extra events', async () => {
  const { apply } = await import('../lib/index.js')
  const { ctx, events } = fakeContext()

  await apply(ctx, {})

  // The plugin itself never opens the isolated delivery exercise: it must not create a second witness
  // or subscribe the same host events again, because that listener would retain message text of
  // ordinary conversations for a protocol this host never enabled.
  assert.deepEqual([...new Set(events)].sort(), [
    'agent/assistant-stream',
    'agent/inbox/claimed',
    'dispose',
    'loader/volatile-update',
    'session/event',
    'subagent/end',
    'subagent/start'
  ])
  assert.equal(events.length, new Set(events).size)
})

test('apply serves the external CLI discovery route next to the legacy model route', async () => {
  const { apply } = await import('../lib/index.js')
  const { ctx, routes } = fakeContext()

  await apply(ctx, {})

  const paths = routes.map((route) => route.path)
  assert.deepEqual(paths, [
    '/plugins/dsh-slice-pipeline/claude-models',
    '/plugins/dsh-slice-pipeline/external-cli-discovery',
    '/plugins/dsh-slice-pipeline/claude-events',
    '/plugins/dsh-slice-pipeline/claude-events-list'
  ])
  for (const route of routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(typeof route.handler, 'function')
  }
})

test('apply registers the two statistics queries on the protected channel', async () => {
  const { apply } = await import('../lib/index.js')
  const { ctx, fetchRoutes } = fakeContext()

  await apply(ctx, {})

  assert.deepEqual(fetchRoutes.map((route) => route.path), [
    '/api/slice-metrics.list-modules',
    '/api/slice-metrics.module-detail'
  ])
  for (const route of fetchRoutes) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
    assert.equal(typeof route.fetch, 'function')
  }
})

test('the legacy model route keeps its own whitelist shape', async () => {
  const { apply } = await import('../lib/index.js')
  const { ctx, routes } = fakeContext()
  const dir = await mkdtemp(join(tmpdir(), 'legacy-models-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  try {
    await writeFile(join(dir, 'settings.json'), JSON.stringify({
      model: 'sonnet',
      env: {
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
        ANTHROPIC_AUTH_TOKEN: CANARY
      }
    }))
    await apply(ctx, {})
    const route = routes.find((entry) => entry.path === '/plugins/dsh-slice-pipeline/claude-models')
    const state = { status: 0, headers: {}, body: '' }
    await route.handler({ method: 'GET', url: '/plugins/dsh-slice-pipeline/claude-models' }, {
      writeHead(status, headers) {
        state.status = status
        state.headers = headers ?? {}
      },
      end(body) { state.body = body ?? '' }
    })
    assert.equal(state.status, 200)
    const payload = JSON.parse(state.body)
    assert.deepEqual(Object.keys(payload).sort(), ['current', 'options'])
    assert.equal('status' in payload, false)
    assert.equal('env' in payload.current, false)
    assert.deepEqual(payload.current, {
      model: 'sonnet',
      envModel: '',
      aliases: { sonnet: '', opus: 'claude-opus-5-5', haiku: '' }
    })
    assert.deepEqual(payload.options.map((option) => option.value), ['', 'opus', 'claude-opus-5-5'])
    assert.equal(state.body.includes(CANARY), false)
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    await rm(dir, { recursive: true, force: true })
  }
})

test('a native-executor-only binding is active through the durable record port; legacy entries never stand in', async (t) => {
  const { createHoldAuthority, journalUnsettledForGrantOf } = await import('../lib/slice-module/live-records.js')
  const dir = await mkdtemp(join(tmpdir(), 'live-native-binding-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const installation = { installId: 'install-001', hostId: 'host-00001' }
  const scope = { moduleRef: 'c:/demo-module', planGeneration: 1 }
  const authority = createHoldAuthority({ storageDir: dir, installation, now: () => '2026-12-22T07:00:00.000Z' })
  const acquired = await authority.acquire({
    installation, scope, kind: 'start-confirmation', version: 1,
    operation: { id: 'op-native', kind: 'start-confirmation' },
    subject: { rootId: 'root-1', sessionId: 'root-1' }, moduleDir: 'C:/demo-module', sliceId: 'S01'
  })
  assert.equal(acquired.ok, true, acquired.problem)
  await authority.append({ installation, scope, entry: {
    kind: 'native-executor', operation: { id: 'op-native', kind: 'start-confirmation' }, scope,
    subject: { rootId: 'root-1', sessionId: 'root-1' }, rootId: 'root-1',
    executorName: 'exec-lead', executorId: 'child-exec', executorPath: '/exec-lead',
    sliceId: 'S01', version: 1, at: '2026-12-22T07:00:01.000Z'
  } })
  const all = authority.currentSync({ installation, all: true })
  assert.equal(all.ok, true)
  assert.equal(all.complete, true)
  assert.deepEqual(all.held.map((hold) => hold.id), ['op-native'])
  assert.equal(all.executors['op-native'].executorId, 'child-exec')
  // A native binding is anchored only by its own native-executor entry; legacy entries never count.
  const legacy = [
    { kind: 'confirmation', operation: { id: 'op-old', kind: 'start-confirmation' } },
    { kind: 'execution-root', operation: { id: 'op-old', kind: 'start-confirmation' } },
    { kind: 'grant:start-confirmation', operation: { id: 'op-old', kind: 'start-confirmation' } }
  ]
  assert.equal(journalUnsettledForGrantOf(legacy, 'op-old'), false)
  assert.equal(journalUnsettledForGrantOf(legacy, 'op-old', { anchorKinds: ['native-executor'] }), true)
  assert.equal(
    journalUnsettledForGrantOf([{ kind: 'native-executor', operation: { id: 'op-native' } }], 'op-native', { anchorKinds: ['native-executor'] }),
    false)
  // Existing revocation checks stay in force: a later revoke-unpersisted excludes the binding.
  await authority.append({ installation, scope, entry: { kind: 'revoke-unpersisted', operation: { id: 'revoke-1', kind: 'revoke' } } })
  assert.deepEqual(authority.currentSync({ installation, all: true }).held, [])
})

test('revoke is whole-plan: slice-scoped requests never take other grants and the question names the whole plan', async (t) => {
  const { createHoldAuthority } = await import('../lib/slice-module/live-records.js')
  const { createDeliveryHostProvider, createDeliveryProductHost } = await import('../lib/slice-module/delivery-product-host.js')
  const { pathKey, resolveAbsolute } = await import('../lib/slice-module/fs-utils.js')
  const dir = await mkdtemp(join(tmpdir(), 'revoke-whole-plan-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const moduleDir = dir
  const installation = { installId: 'install-001', hostId: 'host-00001' }
  const root = { id: 'root-1' }
  const asked = []
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === root.id ? root : undefined) }
      if (name === 'subagents') return { rootOf: () => root }
      if (name === 'sessionQuery') return { readSession: async () => ({ session: { origin: 'root' } }) }
      if (name === 'userQuestions') {
        return {
          ask: async ({ questions }) => {
            asked.push(questions[0])
            return { answers: [{ id: questions[0].id, selected: [questions[0].intent.approve] }] }
          }
        }
      }
      return undefined
    }
  }
  const personVerifier = {
    verify: async ({ subject, scope, version }) => ({
      ok: true, verified: true, subject: { rootId: subject.rootId }, scope, version
    })
  }
  await writeFile(join(moduleDir, 'module.json'), JSON.stringify({
    schemaVersion: 1, module: 'revoke-module', title: '撤权', revision: 1, planGeneration: 1,
    workspaces: { main: { name: 'main', vcs: 'git', root: dir, build: [], tests: [] } },
    slices: [{ id: 'S01', status: 'implementing' }, { id: 'S02', status: 'implementing' }]
  }))
  const scope = { moduleRef: pathKey(resolveAbsolute(moduleDir)), planGeneration: 1 }
  const authority = createHoldAuthority({ storageDir: join(dir, 'authority'), installation, now: () => '2026-12-22T07:00:00.000Z' })
  const project = {
    moduleName: 'revoke-module', moduleDir, planGeneration: 1,
    workspace: { name: 'main', vcs: 'git', hostRoot: dir },
    roots: [{ name: 'main', root: dir }]
  }
  const acquire = (id, sliceId) => authority.acquire({
    installation, scope, kind: 'start-confirmation', version: 1,
    operation: { id, kind: 'start-confirmation' },
    subject: { rootId: root.id, sessionId: root.id }, moduleDir, sliceId, project
  })
  assert.equal((await acquire('op-S01', 'S01')).ok, true)
  assert.equal((await acquire('op-S02', 'S02')).ok, true)
  const provider = createDeliveryHostProvider({ installation, holdAuthority: authority, personVerifier })
  const host = createDeliveryProductHost(ctx, { provider, inherit: false })
  const heldIds = async () => (await authority.current({ installation, scope })).held.map((item) => item.id).sort()
  // A request naming only one Slice would also take another: refused before any question, and both grants stay.
  const refused = await host.requestLeadOperation({
    kind: 'revoke', agent: root, moduleDir, sliceId: 'S01', expectedRevision: 1
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'REVOKE_IS_WHOLE_PLAN')
  assert.match(refused.problem, /去掉 sliceId/)
  assert.match(refused.problem, /整计划撤权/)
  assert.equal(asked.length, 0)
  assert.deepEqual(await heldIds(), ['op-S01', 'op-S02'])
  // Without sliceId the person is asked for the whole plan, and every grant of the plan is released.
  const whole = await host.requestLeadOperation({ kind: 'revoke', agent: root, moduleDir, expectedRevision: 1 })
  assert.equal(whole.ok, true, whole.problem)
  assert.equal(asked.length, 1)
  assert.match(asked[0].header, /整计划撤权/)
  assert.match(asked[0].question, /这个模块、这个计划/)
  assert.match(asked[0].question, /全部人工授予/)
  assert.match(asked[0].question, /不是只撤某一片/)
  assert.match(asked[0].detail, /这个模块的这个计划的全部授予/)
  assert.match(asked[0].detail, /不是只撤某一片/)
  assert.deepEqual(await heldIds(), [])
  // The old single-Slice call stays compatible when that Slice owns every grant, and still asks the
  // whole-plan question rather than a Slice-scoped one.
  assert.equal((await acquire('op-single', 'S01')).ok, true)
  asked.length = 0
  const singleHost = createDeliveryProductHost(ctx, { provider, inherit: false })
  // A slice id that does not match the held grant is a mismatch: refused before asking, grant kept.
  const mismatch = await singleHost.requestLeadOperation({
    kind: 'revoke', agent: root, moduleDir, sliceId: 'S02', expectedRevision: 1
  })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'REVOKE_IS_WHOLE_PLAN')
  assert.match(mismatch.problem, /去掉 sliceId/)
  assert.equal(asked.length, 0)
  assert.deepEqual(await heldIds(), ['op-single'])
  const single = await singleHost.requestLeadOperation({
    kind: 'revoke', agent: root, moduleDir, sliceId: 'S01', expectedRevision: 1
  })
  assert.equal(single.ok, true, single.problem)
  assert.equal(asked.length, 1)
  assert.match(asked[0].question, /整计划撤权/)
  assert.match(asked[0].question, /全部人工授予/)
  assert.match(asked[0].detail, /这个模块的这个计划的全部授予/)
  assert.deepEqual(await heldIds(), [])
})
