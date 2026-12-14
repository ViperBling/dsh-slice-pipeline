import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientHarness } from './helpers/client-harness.js'

const { exports, mount } = await loadClientHarness()

// The settings page reads the deployment model catalog through the 0.3 `models`
// Remote namespace. The fake remote below exposes only that interface, so a
// leftover `session.modelCatalog()` read fails exactly like the reported bug.
test('settings page reads the model catalog through the models Remote namespace', async () => {
  const catalogValue = { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }] }
  // The settings page also probes the external CLI route; that read is not part
  // of this regression, so the page is flushed without a usable fetch.
  const originalFetch = globalThis.fetch
  globalThis.fetch = undefined
  try {
    const loaded = mount({}, 1, { catalog: async () => ({ ok: true, value: catalogValue }) })
    await loaded.flushEffects()
    assert.ok(loaded.stateWrites.includes(catalogValue),
      'the page stores the catalog value it read: ' + JSON.stringify(loaded.stateWrites))

    const failure = '模型目录读取失败：没有权限'
    const failed = mount({}, 1, { catalog: async () => ({ ok: false, error: { message: failure } }) })
    await failed.flushEffects()
    assert.ok(failed.stateWrites.includes(failure),
      'the page shows the catalog read failure message: ' + JSON.stringify(failed.stateWrites))
  } finally {
    globalThis.fetch = originalFetch
  }

  assert.ok(exports.inject.includes('remote.models'), 'the page must declare the models Remote namespace')
  assert.ok(!exports.inject.includes('remote.session'),
    'the catalog moved out of the session namespace; the page must not require it')
})
