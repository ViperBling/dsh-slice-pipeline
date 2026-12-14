import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientHarness } from './helpers/client-harness.js'
import { comparisonOf } from '../lib/slice-metrics/comparison.js'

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

// The legacy comparison must never turn an unmeasured number into a zero: a sample with no execution
// evidence keeps its work time and its resource calls unknown, and a first candidate nobody recorded
// stays out of the first-pass denominator instead of counting as a pass or a failure.
test('comparison keeps unknown numbers unknown instead of zero', () => {
  const comparison = comparisonOf([{
    sampleId: 'demo',
    cohort: 'legacy',
    protocol: 'legacy',
    keys: { scopeKey: 'scope-a', risk: 'low', workloadKey: 'workload-a', acceptanceKey: 'acceptance-a' },
    wall: { start: 0, end: 60000 },
    executions: [],
    resourcesKnown: false,
    quality: { result: 'complete', firstPass: null, fixCompletedRounds: null, todos: null, postAcceptanceIssues: null }
  }])
  const group = comparison.groups[0]
  assert.equal(group.time.activeMs.value, null, 'no measured work keeps the duration unknown')
  assert.equal(group.time.activeMs.known, 0)
  assert.equal(group.resources.unclassified.calls.value, null, 'no call evidence is not zero calls')
  assert.equal(group.resources.unclassified.calls.known, 0)
  assert.equal(group.quality.firstPassRate, null, 'a first candidate nobody recorded reports no rate')
  assert.equal(group.quality.completeCount, 0)
  assert.equal(group.quality.unconfirmed, 1)
})
