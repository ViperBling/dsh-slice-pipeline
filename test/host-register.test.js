import test from 'node:test'
import assert from 'node:assert/strict'

/** Cordis context double that records every inject call and the tools it registers. */
function fakeContext() {
  const registered = []
  const injected = []
  const ctx = {
    skills: {
      registerProvider(create) {
        create({ invalidate() {} })
        return () => {}
      }
    },
    on() { return () => {} },
    inject(services, callback) {
      injected.push(services)
      if (services[0] !== 'tools') return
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
    },
    logger: { warn() {} }
  }
  return { ctx, registered, injected }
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
