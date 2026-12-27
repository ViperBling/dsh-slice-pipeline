import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientHarness } from './helpers/client-harness.js'
import { comparisonOf } from '../lib/slice-metrics/comparison.js'

const { exports, mount } = await loadClientHarness()

// The settings page reads the deployment model catalog through the `models`
// Remote namespace. DSH 0.4 injects it under the canonical Cordis service key
// `remote:models`, exposed as `ctx.remote.models`; the dotted form is only a
// temporary compatibility alias there. The fake remote below exposes only that
// interface, so a leftover `session.modelCatalog()` read fails exactly like the
// reported bug.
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

  assert.ok(exports.inject.includes('remote:models'),
    'the page must declare the models Remote namespace by its canonical Cordis service key')
  assert.ok(!exports.inject.includes('remote.models'),
    'use the canonical colon key; DSH 0.4 keeps the dotted form only as a temporary compatibility alias')
  assert.ok(!exports.inject.includes('remote.session') && !exports.inject.includes('remote:session'),
    'the catalog moved out of the session namespace; the page must not require it under either key form')
})

// DSH 0.4 shows a bundle's own configuration on its detail page. The form is a
// second entry to the same settings component, keyed by the bundle package name,
// while the global settings page and its icon stay registered.
test('plugin detail page shows the same settings form keyed by package name', async () => {
  const detail = mount({ defaultWorkflow: 'B' }, 1, {
    slot: 'plugins.bundle.config',
    props: { view: 'page' }
  })
  const names = detail.registrations.map((entry) => entry.def?.name)
  assert.ok(names.includes('settings.section'), 'the global settings page stays registered')
  assert.ok(names.includes('settings.section.icon'), 'the global settings icon stays registered')
  const entries = detail.registrations.filter((entry) => entry.def?.name === 'plugins.bundle.config')
  assert.equal(entries.length, 1, 'exactly one bundle detail configuration entry is registered')
  assert.equal(entries[0].def.key, 'dsh-slice-pipeline', 'the detail form is keyed by the bundle package name')
  assert.ok(detail.injections.includes('plugins.bundle.config'),
    'the bundle detail slot is declared through slots.inject')
  assert.equal(entries[0].Component,
    detail.registrations.find((entry) => entry.def?.name === 'settings.section')?.Component,
    'both entries render the same settings component')

  const control = detail.byField('defaultWorkflow')
  assert.ok(control, 'the detail form renders the real defaultWorkflow control')
  assert.equal(control.props.value, 'B', 'the control reflects the saved value')
  control.props.onChange({ target: { value: 'C' } })
  await Promise.resolve()
  assert.deepEqual(detail.mutations, [[{ op: 'set', path: ['defaultWorkflow'], value: 'C' }]],
    'changing the control writes defaultWorkflow through the existing form')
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

// --- Statistics panel view: stats v1 comparison fields --------------------------------
//
// The view is a pure projection of `detail.comparison`; checking it here keeps the browser's
// wording honest about origin, coverage, unknown values and zeroes without starting a host.

const cov = (value, known = 2, eligible = 2) => ({ value, known, eligible })
const missingCost = (known = 0, eligible = 2) => ({ value: null, known, eligible })

function roleEntry(overrides = {}) {
  return {
    calls: cov(0), runs: cov(0), runMs: cov(0), untimedCalls: 0,
    inputTokens: cov(0), outputTokens: cov(0), totalTokens: cov(0), costUsd: cov(0),
    costSource: 'sdk-reported', costMixed: false,
    partialCalls: false, partialTokens: false, partialCost: false,
    coverage: { known: 2, eligible: 2 },
    ...overrides
  }
}

function emptyModel(overrides = {}) {
  return {
    calls: cov(0), runMs: cov(0), untimedCalls: 0,
    inputTokens: cov(0), outputTokens: cov(0), totalTokens: cov(0), costUsd: cov(0),
    costSource: 'sdk-reported', costMixed: false,
    partialCalls: false, partialTokens: false, partialCost: false,
    ...overrides
  }
}

// Two production samples, each in a 10s window starting 5s apart: the wall sums are 20s, the active
// interval union is 15s, and two 10s commands accumulate to 20s. Tasker cost is missing for one
// sample, the unknown-role bucket is fully unknown, and a simulated plus an invalid sample sit in
// their own groups.
function comparisonFixture() {
  const production = {
    cohort: 'team-v2', protocol: 'team-v2',
    origin: 'production', originEvidence: 'mixed', production: true, comparable: true,
    keys: { scopeKey: 'scope-a', risk: 'low', workloadKey: 'workload-a', acceptanceKey: 'acceptance-a' },
    keySources: { scope: 'slice-scope', risk: 'policy', workload: 'commands', acceptance: 'acceptance' },
    sampleCount: 2,
    samples: [
      { sampleId: 'mod-S01-g1', sliceId: 'S01', originEvidence: 'live-capture', result: 'complete', firstPass: true, wallMs: 10000, activeMs: 10000, activeCompleteness: 'complete', resourcesKnown: true },
      { sampleId: 'mod-S02-g1', sliceId: 'S02', originEvidence: 'host-verified', result: 'complete', firstPass: true, wallMs: 10000, activeMs: 10000, activeCompleteness: 'complete', resourcesKnown: true }
    ],
    coverage: {
      samples: 2, evidence: { complete: 2, partial: 0, missing: 0 },
      resources: { known: 2, eligible: 2 },
      firstPass: { denominator: 2, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0 }
    },
    quality: {
      firstPassCount: 2, completeCount: 2, firstPassRate: 1,
      unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0,
      fixCompletedRounds: cov(0), todos: cov(0), postAcceptanceIssues: missingCost(0)
    },
    time: {
      wallMs: cov(20000), activeMs: cov(15000), activeBasis: 'captured-execution', activeCompleteness: 'complete',
      partialActive: false, waitUserMs: missingCost(0), idleMs: missingCost(0), unknownMs: cov(0, 2, 2),
      firstReviewMs: missingCost(0), recheckMs: missingCost(0), partialReview: false
    },
    resources: {
      strong: emptyModel(), 'low-cost': emptyModel(), unclassified: emptyModel(),
      coverage: { known: 2, eligible: 2 },
      roles: {
        lead: roleEntry(), designer: roleEntry(),
        tasker: roleEntry({
          calls: cov(4), runMs: cov(4000), inputTokens: cov(1000), outputTokens: cov(500),
          totalTokens: cov(1500), costUsd: missingCost(1, 2), partialCost: true
        }),
        reviewer: roleEntry(),
        unknown: roleEntry({
          calls: missingCost(0), runs: missingCost(0), runMs: missingCost(0),
          inputTokens: missingCost(0), outputTokens: missingCost(0), totalTokens: missingCost(0),
          costUsd: missingCost(0), costSource: null
        })
      },
      external: {
        runs: cov(0), runMs: cov(0), untimedCalls: 0,
        inputTokens: cov(0), outputTokens: cov(0), totalTokens: cov(0), costUsd: cov(0),
        costSource: null, costMixed: false, partialCalls: false, partialTokens: false, partialCost: false
      },
      command: {
        calls: cov(2), runMs: cov(20000), untimedCalls: 0, partialCalls: false,
        inputTokens: missingCost(0, 2), outputTokens: missingCost(0, 2), totalTokens: missingCost(0, 2),
        costUsd: missingCost(0, 2), costSource: null, costMixed: false
      }
    }
  }
  const simulated = {
    ...production,
    origin: 'simulated', originEvidence: 'measurement-synthetic', production: false, comparable: false,
    sampleCount: 1,
    samples: [{ sampleId: 'mod-S03-g1', sliceId: 'S03', originEvidence: 'measurement-synthetic', result: 'complete', firstPass: true, wallMs: 10000, activeMs: 10000, activeCompleteness: 'complete', resourcesKnown: true }],
    coverage: {
      samples: 1, evidence: { complete: 1, partial: 0, missing: 0 }, resources: { known: 1, eligible: 1 },
      firstPass: { denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null }
    },
    quality: { ...production.quality, firstPassCount: 1, completeCount: 1, firstPassRate: 1, fixCompletedRounds: cov(0, 1, 1), todos: cov(0, 1, 1), postAcceptanceIssues: missingCost(0, 1) },
    time: { ...production.time, wallMs: cov(10000, 1, 1), activeMs: cov(10000, 1, 1), unknownMs: cov(0, 1, 1), waitUserMs: missingCost(0, 1), idleMs: missingCost(0, 1), firstReviewMs: missingCost(0, 1), recheckMs: missingCost(0, 1) }
  }
  const invalid = {
    ...simulated,
    origin: 'invalid', originEvidence: 'bad-delivery-marker',
    samples: [{ ...simulated.samples[0], sampleId: 'mod-S04-g1', sliceId: 'S04', originEvidence: 'bad-delivery-marker' }]
  }
  return {
    schemaVersion: 1,
    groups: [production, simulated, invalid],
    sampleCount: 4,
    dropped: 0,
    truncated: false,
    completeness: 'complete',
    origins: { production: 2, simulated: 1, unknown: 0, invalid: 1 },
    coverage: {
      samples: 4, production: 2, simulated: 1, unknown: 0, invalid: 1, dropped: 0, truncated: false,
      evidence: { complete: 4, partial: 0, missing: 0 },
      resources: { known: 4, eligible: 4 },
      firstPass: { denominator: 2, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0 }
    }
  }
}

test('old comparison responses render without new fields, production claims or zeros', () => {
  const legacy = comparisonOf([{
    sampleId: 'demo', cohort: 'legacy', protocol: 'legacy',
    keys: { scopeKey: 'scope-a', risk: 'low', workloadKey: 'workload-a', acceptanceKey: 'acceptance-a' },
    wall: { start: 0, end: 60000 }, executions: [], resourcesKnown: false,
    quality: { result: 'complete', firstPass: null, fixCompletedRounds: null, todos: null, postAcceptanceIssues: null }
  }])
  // Simulate a response from the older host: new fields are simply absent.
  delete legacy.origins
  delete legacy.coverage
  for (const group of legacy.groups) {
    delete group.origin
    delete group.originEvidence
    delete group.production
    delete group.coverage
    if (group.resources) delete group.resources.roles
    for (const sample of group.samples) {
      delete sample.originEvidence
      delete sample.activeCompleteness
      delete sample.resourcesKnown
    }
    for (const field of ['inputTokens', 'outputTokens', 'totalTokens', 'costUsd', 'costSource', 'costMixed', 'partialTokens', 'partialCost']) {
      if (group.resources?.command) delete group.resources.command[field]
    }
  }
  const view = exports.helpers.metricsComparisonView(legacy)
  assert.equal(view.noData, false)
  assert.equal(view.empty, false)
  assert.equal(view.summary, null, 'an old response has no origin or coverage summary')
  const text = JSON.stringify(view)
  assert.doesNotMatch(text, /真实生产|模拟|坏标记/, 'missing origin fields are never presented as production')
  assert.doesNotMatch(text, /undefined|NaN/, 'no missing field leaks as text')
  assert.match(text, /—（没有可计入的完整结果）/, 'no complete first candidate is not 0%')
  assert.doesNotMatch(text, /0\.0%|\$0\.000/, 'an unmeasured comparison shows no zero value')
  assert.equal(exports.helpers.metricsComparisonView(undefined).noData, true)
  assert.doesNotThrow(() => exports.helpers.metricsComparisonView({ groups: [{ sampleCount: 1, samples: [{ sampleId: 'x' }] }] }),
    'a group missing optional sections still renders')
})

test('production, simulated and invalid groups stay apart with their coverage', () => {
  const view = exports.helpers.metricsComparisonView(comparisonFixture())
  assert.equal(view.empty, false)
  assert.equal(view.groups.length, 3)

  const production = view.groups[0]
  assert.match(production.title, /真实生产（多种来源证据）样本/)
  assert.equal(production.notice, null, 'a production group carries no observation-only notice')
  const productionText = production.rows.map((row) => row.label + '：' + row.value).join('\n')
  assert.match(productionText, /^样本数：2$/m)
  assert.match(productionText, /^首次通过：2\/2（100\.0%）$/m)
  assert.match(productionText, /^各样本墙钟之和：20\.0 秒$/m, 'wallMs is the sum of per-sample walls, not a union')
  assert.match(productionText, /^有效工时（区间并集[^\n]*：15\.0 秒$/m, 'active time is the interval union')
  assert.match(productionText, /^命令运行（单独列）：运行次数 2 · 累计运行时间 20\.0 秒 · Token —（0\/2 份有数） · 费用 —（0\/2 份有数）（命令不算模型调用，没有用量和报价证据）$/m)
  assert.match(productionText, /^角色 · Tasker：内置调用 4 · 外部运行 0 · 累计运行 4\.0 秒 · 输入\/输出 Token 1000 \/ 500 · 费用 —（1\/2 份有数）（部分）$/m)
  assert.match(productionText, /^角色 · 无法归类：内置调用 —（0\/2 份有数） · 外部运行 —（0\/2 份有数） · 累计运行 —（0\/2 份有数）/m, 'a role with no evidence stays unknown')
  assert.match(productionText, /^本组证据覆盖：完整 2 · 部分 0 · 缺失 0$/m)
  assert.match(productionText, /^本组首次通过分母：2$/m)

  const simulated = view.groups[1]
  assert.match(simulated.title, /模拟（模拟测量）样本 · 不计入真实生产/)
  assert.match(simulated.notice, /只作观测.*不算真实生产.*不计入.*首次通过分母/)
  const simulatedText = simulated.rows.map((row) => row.label + '：' + row.value).join('\n')
  assert.match(simulatedText, /^首次通过（组内观测，不计入生产）：1\/1（100\.0%）$/m, 'a simulated pass stays an observation')
  assert.match(simulatedText, /^本组首次通过分母：不适用（非真实生产样本）$/m)
  assert.match(simulatedText, /^口径：[^\n]*非真实生产样本，只展示观测，不比较）$/m)

  const invalid = view.groups[2]
  assert.match(invalid.title, /坏标记（交付标记损坏）样本 · 不计入真实生产/)
  assert.match(invalid.notice, /只作观测.*不算真实生产/)
  assert.match(invalid.rows.map((row) => row.label + '：' + row.value).join('\n'), /^首次通过（组内观测，不计入生产）：/m)

  assert.ok(view.summary, 'new responses show the origin and coverage overview')
  const summary = view.summary.rows.map((row) => row.label + '：' + row.value).join('\n')
  assert.match(summary, /^纳入样本：4$/m)
  assert.match(summary, /^真实生产样本：2$/m)
  assert.match(summary, /^模拟样本（不计入生产）：1$/m)
  assert.match(summary, /^来源不明样本（不计入生产）：0$/m)
  assert.match(summary, /^坏标记样本（不计入生产）：1$/m)
  assert.match(summary, /^证据完整度（按样本）：完整 4 · 部分 0 · 缺失 0$/m)
  assert.match(summary, /^资源证据（有数\/可计）：4\/4$/m)
  assert.match(summary, /^首次通过覆盖（仅真实生产）：计入分母 2 · 无法确认首候选 0 · 未结束 0 · 跳过 0 · 缺证 0$/m)

  assert.deepEqual(view.sampleHeaders, ['样本', '组', '协议', '来源', '结果', '首次通过', '样本墙钟', '有效工时', '证据'])
  assert.equal(view.sampleRows.length, 4)
  assert.equal(view.sampleRows[0].cells[3], '真实生产（实时采集）')
  assert.equal(view.sampleRows[0].cells[5], '是')
  assert.equal(view.sampleRows[0].cells[8], '执行完整 · 资源齐全')
  assert.equal(view.sampleRows[2].cells[3], '模拟（模拟测量）')
  assert.equal(view.sampleRows[2].cells[5], '是（仅观测）', 'a simulated first-pass cell is marked observational')
  assert.equal(view.sampleRows[3].cells[3], '坏标记（交付标记损坏）')
})

test('unknown origin, unknown values and empty samples never read as production or zero', () => {
  const unknown = exports.helpers.metricsComparisonView({
    schemaVersion: 1, sampleCount: 1, dropped: 0, truncated: false, completeness: 'complete',
    origins: { production: 0, simulated: 0, unknown: 1, invalid: 0 },
    coverage: {
      samples: 1, production: 0, simulated: 0, unknown: 1, invalid: 0, dropped: 0, truncated: false,
      evidence: { complete: 0, partial: 1, missing: 0 }, resources: { known: 0, eligible: 1 },
      firstPass: { denominator: 0, unconfirmed: 1, unfinished: 0, skipped: 0, missing: 0 }
    },
    groups: [{
      cohort: 'legacy', protocol: 'legacy', origin: 'mystery', originEvidence: 'no-live-evidence',
      production: false, comparable: false, sampleCount: 1,
      samples: [{ sampleId: 'x', result: 'complete', firstPass: null, wallMs: 1000, activeMs: null, activeCompleteness: 'partial', resourcesKnown: false }],
      quality: { firstPassCount: 0, completeCount: 0, firstPassRate: null, unconfirmed: 1, unfinished: 0, skipped: 0, missing: 0, fixCompletedRounds: missingCost(0, 1), todos: missingCost(0, 1), postAcceptanceIssues: missingCost(0, 1) },
      time: { wallMs: cov(1000, 1, 1), activeMs: cov(null, 0, 1), activeBasis: null, activeCompleteness: 'partial', partialActive: true, waitUserMs: missingCost(0, 1), idleMs: missingCost(0, 1), unknownMs: cov(null, 0, 1), firstReviewMs: missingCost(0, 1), recheckMs: missingCost(0, 1), partialReview: true },
      resources: { strong: emptyModel({ calls: missingCost(0, 1), runMs: missingCost(0, 1), inputTokens: missingCost(0, 1), outputTokens: missingCost(0, 1), totalTokens: missingCost(0, 1), costUsd: missingCost(0, 1) }), coverage: { known: 0, eligible: 1 }, command: { calls: missingCost(0, 1), runMs: missingCost(0, 1), untimedCalls: 0, partialCalls: false, inputTokens: missingCost(0, 1), outputTokens: missingCost(0, 1), totalTokens: missingCost(0, 1), costUsd: missingCost(0, 1), costSource: null, costMixed: false }, external: { runs: missingCost(0, 1), runMs: missingCost(0, 1), untimedCalls: 0, inputTokens: missingCost(0, 1), outputTokens: missingCost(0, 1), totalTokens: missingCost(0, 1), costUsd: missingCost(0, 1), costSource: null, costMixed: false, partialCalls: false, partialTokens: false, partialCost: false } }
    }]
  })
  const group = unknown.groups[0]
  assert.match(group.title, /来源不明（没有实时证据）样本 · 不计入真实生产/, 'an unrecognized origin is shown as unknown, never production')
  assert.match(group.notice, /只作观测/)
  const text = group.rows.map((row) => row.label + '：' + row.value).join('\n')
  assert.match(text, /^首次通过（组内观测，不计入生产）：—（没有可计入的完整结果）$/m, 'empty first-pass denominator is not 0%')
  assert.match(text, /^有效工时（区间并集[^\n]*：—（0\/1 份有数）（部分）$/m)
  assert.match(text, /^强模型：调用 —（0\/1 份有数） · 累计运行 —（0\/1 份有数） · Token —（0\/1 份有数） · 费用 —（0\/1 份有数）$/m)
  assert.doesNotMatch(text, /\$0\.000|0\.0%/)
  assert.equal(unknown.sampleRows[0].cells[5], '—')
  assert.equal(unknown.sampleRows[0].cells[8], '执行部分 · 资源缺证')

  const empty = exports.helpers.metricsComparisonView({
    schemaVersion: 1, groups: [], sampleCount: 0, dropped: 0, truncated: false, completeness: 'complete',
    origins: { production: 0, simulated: 0, unknown: 0, invalid: 0 },
    coverage: { samples: 0, production: 0, simulated: 0, unknown: 0, invalid: 0, dropped: 0, truncated: false, evidence: { complete: 0, partial: 0, missing: 0 }, resources: { known: 0, eligible: 0 }, firstPass: { denominator: 0, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0 } }
  })
  assert.equal(empty.empty, true)
  assert.match(empty.message, /还没有可对照的样本/)
  assert.doesNotMatch(JSON.stringify(empty), /0\.0%|提效/, 'an empty comparison promises no rate and no speed-up')

  const partial = exports.helpers.metricsComparisonView({ schemaVersion: 1, groups: [{ sampleCount: 1, quality: { firstPassCount: 1, completeCount: 1, firstPassRate: 1, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0 }, time: {}, resources: {} }], sampleCount: 1, dropped: 2, truncated: true })
  const partialText = partial.notices.join('\n')
  assert.match(partialText, /有 2 份样本读不出来，没有计入/)
  assert.match(partialText, /样本数达到本次上限/)
})
