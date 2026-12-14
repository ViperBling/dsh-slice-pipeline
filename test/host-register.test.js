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
              return () => {}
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
