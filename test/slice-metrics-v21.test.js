// V2.1 statistics: hand-computed samples for protocol grouping, first pass, evidence coverage,
// parallel active-time union, per-role and per-command investment, and trusted sample origins.
// Only synthetic inputs are used. The real route is exercised against a temporary dshHome and a
// temporary workspace; nothing here reads the real user home or real module history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { comparisonOf, COMPARISON_ORIGINS } from '../lib/slice-metrics/comparison.js'
import { registerSliceMetricsRoutes } from '../lib/slice-metrics/index.js'
import { appendPartitionEvents, resolvePartitionIdentity } from '../lib/slice-metrics/capture-store.js'
import { PRODUCT_ROOT_NAME } from '../lib/slice-module/module-layout.js'
import { loadClientHarness } from './helpers/client-harness.js'

const { exports: clientExports } = await loadClientHarness()

const KEYS = {
  scopeKey: 'scope-a', risk: 'low', workloadKey: 'workload-a', acceptanceKey: 'acceptance-a'
}
const BASE = Date.parse('2026-12-21T00:00:00.000Z')
const iso = (offset) => new Date(BASE + offset).toISOString()

function sample(id, patch = {}) {
  return {
    sampleId: id,
    sliceId: 'S01',
    cohort: 'team-v2',
    protocol: 'team-v2',
    origin: 'production',
    originEvidence: 'live-capture',
    keys: { ...KEYS },
    resourcesKnown: true,
    wall: { start: 0, end: 10000 },
    active: { intervals: [{ start: 0, end: 10000 }], basis: 'captured-executions', completeness: 'complete' },
    quality: {
      result: 'complete', firstPass: true, fixCompletedRounds: 0, todos: 0, postAcceptanceIssues: null
    },
    executions: [],
    ...patch
  }
}

test('parallel active time is a union, resources accumulate, and a repeated execution key is billed once', () => {
  const first = sample('demo-S01-g1', {
    wall: { start: 0, end: 10000 },
    executions: [
      {
        key: 'role:capA:t1', source: 'built-in', stage: 'implementation', role: 'tasker',
        start: 0, end: 10000, resourceClass: 'low-cost', inputTokens: 100, outputTokens: 20, totalTokens: 120
      },
      { key: 'c1', source: 'command', stage: 'check', role: 'lead', start: 0, end: 10000 }
    ]
  })
  const second = sample('demo-S02-g1', {
    wall: { start: 5000, end: 15000 },
    active: { intervals: [{ start: 5000, end: 15000 }], basis: 'captured-executions', completeness: 'complete' },
    executions: [
      {
        key: 'role:capB:d1', source: 'built-in', stage: 'design', role: 'designer',
        start: 5000, end: 15000, resourceClass: 'strong', inputTokens: 200, outputTokens: 40, totalTokens: 240
      },
      { key: 'c2', source: 'command', stage: 'check', role: 'lead', start: 5000, end: 15000 },
      // The same call arrives again on the second sample: the group may count it only once.
      {
        key: 'role:capA:t1', source: 'built-in', stage: 'implementation', role: 'tasker',
        start: 0, end: 10000, resourceClass: 'low-cost', inputTokens: 100, outputTokens: 20, totalTokens: 120
      }
    ]
  })
  const comparison = comparisonOf([first, second])
  assert.equal(comparison.groups.length, 1)
  const group = comparison.groups[0]
  assert.equal(group.origin, 'production')
  assert.equal(group.production, true)
  assert.equal(group.comparable, true)

  // [0,10000) ∪ [5000,15000) = 15000 ms; per-sample windows add up to 20000 ms.
  assert.deepEqual(group.time.activeMs, { value: 15000, known: 2, eligible: 2 })
  assert.deepEqual(group.time.wallMs, { value: 20000, known: 2, eligible: 2 })
  assert.equal(group.time.activeCompleteness, 'complete')
  assert.equal(group.time.partialActive, false)

  // Commands accumulate: two 10000 ms runs add up to 20000 ms (not a union, not elapsed time).
  assert.deepEqual(group.resources.command.calls, { value: 2, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.command.runMs, { value: 20000, known: 2, eligible: 2 })
  assert.equal(group.resources.command.untimedCalls, 0)
  // A command carries no usage or price evidence: unknown stays null, never zero.
  assert.deepEqual(group.resources.command.totalTokens, { value: null, known: 0, eligible: 2 })
  assert.deepEqual(group.resources.command.costUsd, { value: null, known: 0, eligible: 2 })

  // The duplicated tasker call is one call and 120 tokens, not two calls and 240 tokens.
  assert.deepEqual(group.resources['low-cost'].calls, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources['low-cost'].runMs, { value: 10000, known: 2, eligible: 2 })
  assert.deepEqual(group.resources['low-cost'].totalTokens, { value: 120, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.strong.calls, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.strong.totalTokens, { value: 240, known: 2, eligible: 2 })
  // No built-in call carries a price: cost is unknown (null), not zero.
  assert.deepEqual(group.resources['low-cost'].costUsd, { value: null, known: 0, eligible: 2 })
  assert.deepEqual(group.resources.strong.costUsd, { value: null, known: 0, eligible: 2 })
  assert.equal(group.resources['low-cost'].partialCost, false)

  // Per-role investment is an alternate cut over the same calls; commands are not model calls.
  assert.deepEqual(group.resources.roles.tasker.calls, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.tasker.totalTokens, { value: 120, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.designer.calls, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.designer.totalTokens, { value: 240, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.lead.calls, { value: 0, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.lead.coverage, { known: 2, eligible: 2 })
  assert.equal(group.resources.roles.tasker.untimedCalls, 0)
  assert.deepEqual(group.resources.roles.tasker.costUsd, { value: null, known: 0, eligible: 2 })

  assert.deepEqual(comparison.origins, { production: 2, simulated: 0, unknown: 0, invalid: 0 })
  assert.deepEqual(comparison.coverage.evidence, { complete: 2, partial: 0, missing: 0 })
  assert.deepEqual(comparison.coverage.resources, { known: 2, eligible: 2 })
  assert.deepEqual(comparison.coverage.firstPass, {
    denominator: 2, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0
  })
})

test('first pass uses the proved production denominator and duplicate or unconfirmed samples do not inflate it', () => {
  const pass = sample('demo-S01-g1', { quality: { ...sample('x').quality, firstPass: true } })
  const fail = sample('demo-S02-g1', { sliceId: 'S02', quality: { ...sample('x').quality, firstPass: false } })
  const unconfirmed = sample('demo-S03-g1', {
    sliceId: 'S03', quality: { ...sample('x').quality, firstPass: null }
  })
  const skipped = sample('demo-S04-g1', {
    sliceId: 'S04', quality: { ...sample('x').quality, result: 'skipped', firstPass: null }
  })
  const simulated = sample('demo-S05-g1', {
    sliceId: 'S05', origin: 'simulated', originEvidence: 'measurement-synthetic',
    quality: { ...sample('x').quality, firstPass: true }
  })
  const comparison = comparisonOf([pass, fail, unconfirmed, skipped, simulated, pass])
  // The repeated sample id is dropped before aggregation: one Slice is one denominator entry.
  assert.equal(comparison.sampleCount, 5)
  assert.equal(comparison.dropped, 1)
  assert.equal(comparison.completeness, 'partial')
  assert.deepEqual(comparison.origins, { production: 4, simulated: 1, unknown: 0, invalid: 0 })

  const production = comparison.groups.filter((group) => group.production === true)
  const quality = production.reduce((sum, group) => ({
    firstPassCount: sum.firstPassCount + group.quality.firstPassCount,
    completeCount: sum.completeCount + group.quality.completeCount,
    unconfirmed: sum.unconfirmed + group.quality.unconfirmed,
    skipped: sum.skipped + group.quality.skipped
  }), { firstPassCount: 0, completeCount: 0, unconfirmed: 0, skipped: 0 })
  assert.deepEqual(quality, { firstPassCount: 1, completeCount: 2, unconfirmed: 1, skipped: 1 })
  assert.equal(quality.firstPassCount / quality.completeCount, 0.5)
  // Only production groups contribute: the simulated group's first pass is outside the denominator.
  assert.deepEqual(comparison.coverage.firstPass, {
    denominator: 2, unconfirmed: 1, unfinished: 0, skipped: 1, missing: 0
  })
  const simulatedGroup = comparison.groups.find((group) => group.origin === 'simulated')
  assert.equal(simulatedGroup.comparable, false)
  assert.deepEqual(simulatedGroup.coverage.firstPass, {
    denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null
  })
  // A missing origin is never promoted to production by assertion.
  const unproven = comparisonOf([sample('demo-S09-g1', { origin: undefined, originEvidence: undefined })])
  assert.equal(unproven.groups[0].origin, 'unknown')
  assert.equal(unproven.groups[0].originEvidence, 'no-live-evidence')
  assert.equal(unproven.groups[0].production, false)
  assert.equal(unproven.groups[0].comparable, false)
  assert.deepEqual(unproven.coverage.firstPass, {
    denominator: 0, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0
  })
  // An evidence code that belongs to another origin cannot be used to claim production either.
  const mismatched = comparisonOf([sample('demo-S10-g1', {
    origin: 'production', originEvidence: 'measurement-synthetic'
  })])
  assert.equal(mismatched.groups[0].origin, 'unknown')
  assert.equal(mismatched.groups[0].originEvidence, 'no-live-evidence')
  assert.equal(mismatched.groups[0].production, false)

  const empty = comparisonOf([])
  assert.deepEqual(empty.groups, [])
  assert.deepEqual(empty.origins, { production: 0, simulated: 0, unknown: 0, invalid: 0 })
  assert.deepEqual(empty.coverage.evidence, { complete: 0, partial: 0, missing: 0 })
  assert.deepEqual(empty.coverage.resources, { known: 0, eligible: 0 })
})

test('external runs keep their reported USD in the role cut; built-in calls never invent a price', () => {
  const first = sample('demo-S01-g1', {
    executions: [{
      key: 'ext:capA:reviewer:r1', source: 'external-claude', stage: 'review', role: 'reviewer',
      start: 0, end: 5000, inputTokens: 1000, outputTokens: 500, totalTokens: 1500,
      costUsd: 0.25, costSource: 'sdk-reported'
    }]
  })
  const second = sample('demo-S02-g1', {
    sliceId: 'S02',
    executions: [{
      key: 'role:capB:t1', source: 'built-in', stage: 'implementation', role: 'tasker',
      start: 0, end: 2000, resourceClass: 'low-cost', inputTokens: 100, outputTokens: 20, totalTokens: 120
    }]
  })
  const group = comparisonOf([first, second]).groups[0]
  // No command ran in either sample: a complete list proves zero command runs, but commands still
  // state no token or price evidence (null, not a fabricated zero).
  assert.deepEqual(group.resources.command.calls, { value: 0, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.command.totalTokens, { value: null, known: 0, eligible: 2 })
  assert.deepEqual(group.resources.command.costUsd, { value: null, known: 0, eligible: 2 })
  assert.deepEqual(group.resources.external.runs, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.external.runMs, { value: 5000, known: 2, eligible: 2 })
  // Only the sample that ran an external job stated a price: the observed subtotal is 0.25 over
  // 1 of 2 eligible samples and is marked partial, never presented as the whole group's price.
  assert.deepEqual(group.resources.external.costUsd, { value: 0.25, known: 1, eligible: 2 })
  assert.equal(group.resources.external.partialCost, true)
  assert.equal(group.resources.external.costSource, 'sdk-reported')
  assert.deepEqual(group.resources.roles.reviewer.runs, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.reviewer.calls, { value: 0, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.reviewer.costUsd, { value: 0.25, known: 1, eligible: 2 })
  assert.equal(group.resources.roles.reviewer.partialCost, true)
  assert.deepEqual(group.resources.roles.tasker.calls, { value: 1, known: 2, eligible: 2 })
  assert.deepEqual(group.resources.roles.tasker.costUsd, { value: null, known: 0, eligible: 2 })

  // A role that mixes a costed external run and an uncosted built-in call reports an observed
  // subtotal marked partial, never the whole price.
  const mixed = comparisonOf([sample('demo-S03-g1', {
    executions: [
      {
        key: 'ext:capC:reviewer:r2', source: 'external-claude', stage: 'review', role: 'reviewer',
        start: 0, end: 5000, costUsd: 0.25, costSource: 'sdk-reported'
      },
      {
        key: 'role:capC:r3', source: 'built-in', stage: 'review', role: 'reviewer',
        start: 5000, end: 6000, resourceClass: 'strong'
      }
    ]
  })]).groups[0]
  assert.deepEqual(mixed.resources.roles.reviewer.costUsd, { value: 0.25, known: 0, eligible: 1 })
  assert.equal(mixed.resources.roles.reviewer.partialCost, true)

  // Two different cost sources are not one currency: the sum is withheld.
  const twoSources = comparisonOf([sample('demo-S04-g1', {
    executions: [
      { key: 'a', source: 'external-claude', stage: 'review', role: 'reviewer', start: 0, end: 1000, costUsd: 0.1, costSource: 'sdk-reported' },
      { key: 'b', source: 'external-antigravity', stage: 'review', role: 'reviewer', start: 1000, end: 2000, costUsd: 0.2, costSource: 'invoice' }
    ]
  })]).groups[0]
  assert.equal(twoSources.resources.roles.reviewer.costMixed, true)
  assert.deepEqual(twoSources.resources.roles.reviewer.costUsd, { value: null, known: 0, eligible: 1 })
})

test('module-detail route keeps unproven sources unknown while preserving their observations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'v21-metrics-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ws = await realpath(root)
  const dshHome = join(ws, '.dsh')
  await mkdir(dshHome, { recursive: true })
  const moduleName = 'demo-mod'
  const moduleDir = join(ws, PRODUCT_ROOT_NAME, moduleName)
  await mkdir(moduleDir, { recursive: true })

  const record = {
    schemaVersion: 1,
    module: moduleName,
    primaryWorkspace: 'ws',
    workspaces: { ws: { vcs: 'git', root: ws } },
    contract: {},
    workflow: 'C',
    planGeneration: 1,
    title: 'Synthetic statistics fixture',
    createdAt: iso(0),
    updatedAt: iso(60000),
    revision: 3,
    slices: [
      {
        // Captured sample: complete first pass, two role calls and one command. Live capture proves
        // events were observed, not that the whole Slice ran in a production environment.
        id: 'S01', generation: 1, status: 'accepted', title: 'real capture', scope: ['src/demo.js'],
        acceptance: ['demo passes'], design: { risk: 'low' }, issues: [],
        metricsCapture: { version: 1, id: 'cap-prod-0001', startedAt: iso(0) },
        checks: [{ n: 1, at: iso(10000), passed: true, part: 'S01', fromStatus: 'implementing', commit: 'abc1234' }],
        reviews: [{ part: 'S01', round: 1, stage: 'review', check: 1, at: iso(20000), ingestedAt: iso(20000), commit: 'abc1234' }],
        verifications: [{
          kind: 'test', name: 'unit', command: 'npm test', by: 'plugin', passed: true,
          startedAt: iso(12000), durationMs: 3000, check: 1, stale: false
        }],
        acceptedAt: iso(30000)
      },
      {
        // Host facts without capture: still not production proof. Its first pass has no initial
        // review and stays an unconfirmed group observation (outside the production denominator).
        id: 'S02', generation: 1, status: 'delivered', title: 'host verified', scope: ['src/demo.js'],
        acceptance: ['demo passes'],
        deliveryV2: {
          schema: 1,
          policy: { policyId: 'pol-2', risk: 'low', requirements: { checks: [], rules: [], evidence: [] }, budget: {} },
          attempts: [{ channel: 'builtin', hostStart: { at: iso(500) } }],
          evidence: []
        },
        checks: [{ n: 1, at: iso(5000), passed: true, part: 'S02', fromStatus: 'implementing' }],
        reviews: [],
        verifications: [{
          kind: 'build', name: 'build', command: 'npm run build', by: 'plugin', passed: true,
          startedAt: iso(1000), durationMs: 2000, check: 1, stale: false
        }]
      },
      {
        // A synthetic measurement over live capture: simulation outranks live capture.
        id: 'S03', generation: 1, status: 'implementing', title: 'synthetic measurement',
        metricsCapture: { version: 1, id: 'cap-sim-0003', startedAt: iso(1000) },
        deliveryV2: {
          schema: 1,
          measurement: {
            schema: 1, bound: true, synthetic: true, notRealMeasurement: false,
            targetMachineVerified: false, status: 'pass'
          },
          attempts: [], evidence: []
        }
      },
      {
        // A scripted model running in a real kernel still produces capture events.
        id: 'S04', generation: 1, status: 'implementing', title: 'script model',
        metricsCapture: { version: 1, id: 'cap-script-0004', startedAt: iso(1000) }
      },
      {
        // A present but unreadable protocol marker is a damaged record, never legacy.
        id: 'S05', generation: 1, status: 'implementing', title: 'bad marker',
        deliveryV2: { schema: 99 }
      },
      {
        // A legacy record with no live capture and no host facts has no evidence to classify it.
        id: 'S06', generation: 1, status: 'implementing', title: 'no live evidence',
        verifications: [{
          kind: 'test', name: 'unit', command: 'npm test', by: 'plugin', passed: true,
          startedAt: iso(1000), durationMs: 1000, check: 1, stale: false
        }]
      },
      {
        // An offline replay flag in trusted measurement facts is simulation as well.
        id: 'S07', generation: 1, status: 'implementing', title: 'offline replay',
        metricsCapture: { version: 1, id: 'cap-notreal-0007', startedAt: iso(1000) },
        deliveryV2: {
          schema: 1,
          measurement: {
            schema: 1, bound: true, synthetic: false, notRealMeasurement: true,
            targetMachineVerified: false, status: 'pass'
          },
          attempts: [], evidence: []
        }
      }
    ]
  }
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(record, null, 2)}\n`)

  const captured = [
    // Captured sample: designer 500ms, tasker 4000ms, check-prep 1000ms, command 3000ms, review-render 500ms,
    // reviewer 3000ms; all disjoint, so the union is 12000ms.
    { key: 'lc:cap-prod-0001:start', kind: 'lifecycle', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, phase: 'start', at: iso(0), reason: 'start' },
    { key: 'role:cap-prod-0001:designer', kind: 'execution', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, spawned: true, stage: 'design', role: 'designer', source: 'built-in', status: 'passed', startedAt: iso(200), endedAt: iso(700), durationMs: 500, provider: 'paper-openai', model: 'gpt-6.2-sol', inputTokens: 30, outputTokens: 5, totalTokens: 35 },
    { key: 'role:cap-prod-0001:tasker', kind: 'execution', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, spawned: true, stage: 'implementation', role: 'tasker', source: 'built-in', status: 'passed', startedAt: iso(1000), endedAt: iso(5000), durationMs: 4000, provider: 'deepseek-official', model: 'deepseek-v4.1-flash-1214', inputTokens: 100, outputTokens: 20, totalTokens: 120, part: 'S01' },
    { key: 'lw:cap-prod-0001:check-prep:1', kind: 'lead-work', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, stage: 'check', work: 'check-prep', startedAt: iso(8000), endedAt: iso(9000), durationMs: 1000, check: 1 },
    { key: 'ex:cap-prod-0001:1:fg:0', kind: 'execution', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, spawned: true, stage: 'check', role: 'lead', source: 'command', status: 'passed', startedAt: iso(12000), endedAt: iso(15000), durationMs: 3000, check: 1, cmdIndex: 0, verifKind: 'test', attemptKey: 'fg' },
    { key: 'lw:cap-prod-0001:review-render:1', kind: 'lead-work', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, stage: 'review', work: 'review-render', startedAt: iso(16000), endedAt: iso(16500), durationMs: 500, round: 1, part: 'S01' },
    { key: 'role:cap-prod-0001:reviewer', kind: 'execution', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, spawned: true, stage: 'review', role: 'reviewer', source: 'built-in', status: 'passed', startedAt: iso(17000), endedAt: iso(20000), durationMs: 3000, provider: 'codex', model: 'gpt-6.2-sol', inputTokens: 50, outputTokens: 10, totalTokens: 60, part: 'S01', round: 1 },
    { key: 'lc:cap-prod-0001:end', kind: 'lifecycle', sliceId: 'S01', captureId: 'cap-prod-0001', sliceGeneration: 1, revision: 2, phase: 'end', at: iso(30000), reason: 'accepted' },
    // Synthetic-measurement sample: live capture with a synthetic measurement flag.
    { key: 'lc:cap-sim-0003:start', kind: 'lifecycle', sliceId: 'S03', captureId: 'cap-sim-0003', sliceGeneration: 1, revision: 2, phase: 'start', at: iso(1000), reason: 'start' },
    { key: 'ex:cap-sim-0003:1:fg:0', kind: 'execution', sliceId: 'S03', captureId: 'cap-sim-0003', sliceGeneration: 1, revision: 2, spawned: true, stage: 'check', role: 'lead', source: 'command', status: 'passed', startedAt: iso(2000), endedAt: iso(3000), durationMs: 1000, check: 1, cmdIndex: 0, verifKind: 'test', attemptKey: 'fg' },
    // Script-route sample: a script model recorded as the real route of a built-in call.
    { key: 'lc:cap-script-0004:start', kind: 'lifecycle', sliceId: 'S04', captureId: 'cap-script-0004', sliceGeneration: 1, revision: 2, phase: 'start', at: iso(1000), reason: 'start' },
    { key: 'role:cap-script-0004:tasker', kind: 'execution', sliceId: 'S04', captureId: 'cap-script-0004', sliceGeneration: 1, revision: 2, spawned: true, stage: 'implementation', role: 'tasker', source: 'built-in', status: 'passed', startedAt: iso(2000), endedAt: iso(4000), durationMs: 2000, provider: 'script', model: 'scripted-model', inputTokens: 7, outputTokens: 3, totalTokens: 10, part: 'S04' },
    // Offline-replay sample: flagged by trusted measurement facts.
    { key: 'lc:cap-notreal-0007:start', kind: 'lifecycle', sliceId: 'S07', captureId: 'cap-notreal-0007', sliceGeneration: 1, revision: 2, phase: 'start', at: iso(1000), reason: 'start' },
    { key: 'ex:cap-notreal-0007:1:fg:0', kind: 'execution', sliceId: 'S07', captureId: 'cap-notreal-0007', sliceGeneration: 1, revision: 2, spawned: true, stage: 'check', role: 'lead', source: 'command', status: 'passed', startedAt: iso(3000), endedAt: iso(4000), durationMs: 1000, check: 1, cmdIndex: 0, verifKind: 'test', attemptKey: 'fg' }
  ]
  const identity = await resolvePartitionIdentity({ moduleDir, record, hostRoot: ws })
  assert.equal(identity.ok, true)
  const appended = await appendPartitionEvents({
    dshHome, partitionKey: identity.partitionKey, identity: identity.identity, events: captured
  })
  assert.equal(appended.ok, true, `capture fixture written: ${JSON.stringify(appended)}`)
  assert.equal(appended.written, captured.length)

  const handlers = new Map()
  const registry = {
    get: (id) => (id === 'ws' ? { id: 'ws', title: 'Synthetic workspace', path: ws } : undefined),
    list: () => [{ id: 'ws', title: 'Synthetic workspace', path: ws }]
  }
  const ctx = {
    connection: {
      fetch: {
        register: ({ path, fetch }) => {
          handlers.set(path, fetch)
          return () => handlers.delete(path)
        }
      }
    },
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined)
  }
  const dispose = registerSliceMetricsRoutes(ctx, {
    dshHome,
    getConfig: () => ({
      aiOutRoot: '',
      roles: {
        designer: 'paper-openai/gpt-6.2-sol',
        reviewer: 'codex/gpt-6.2-sol',
        task: 'deepseek-official/deepseek-v4.1-flash-1214'
      }
    })
  })
  t.after(() => dispose())
  const call = async (path, method, payload) => {
    const response = await handlers.get(path)(new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r-1', method, payload })
    }))
    return response.json()
  }

  // list-modules keeps its old top-level shape: no statistics groups leak into the list payload.
  const list = await call('/api/slice-metrics.list-modules', 'slice-metrics.list-modules', { workspaceId: 'ws' })
  assert.equal(list.result.ok, true)
  assert.equal(list.result.value.dataSource, 'history-only')
  assert.equal(list.result.value.modules.length, 1)
  assert.equal(list.result.value.origins, undefined)

  const detail = await call('/api/slice-metrics.module-detail', 'slice-metrics.module-detail', {
    workspaceId: 'ws', module: moduleName, source: 'project'
  })
  assert.equal(detail.result.ok, true, JSON.stringify(detail.result))
  const comparison = detail.result.value.comparison
  assert.equal(comparison.schemaVersion, 1)
  assert.equal(comparison.sampleCount, 7)
  assert.equal(comparison.dropped, 0)
  // No current evidence proves a whole-Slice production environment covering this Slice and run:
  // live capture, host facts and a bound measurement all stay unknown; only known simulation and
  // damaged markers keep their own buckets.
  assert.deepEqual(comparison.origins, { production: 0, simulated: 3, unknown: 3, invalid: 1 })
  assert.deepEqual(comparison.coverage.evidence, { complete: 1, partial: 5, missing: 1 })
  assert.deepEqual(comparison.coverage.resources, { known: 4, eligible: 7 })
  // Nothing enters the production first-pass denominator, so no unconfirmed production sample remains.
  assert.deepEqual(comparison.coverage.firstPass, {
    denominator: 0, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0
  })
  assert.equal(comparison.groups.some((group) => group.origin === 'production' || group.production === true), false)
  assert.equal(comparison.groups.length, 6)

  const groupWithSample = (sampleId) => comparison.groups.find((group) =>
    group.samples.some((sample) => sample.sampleId === sampleId))
  const sampleOf = (sampleId) => groupWithSample(sampleId)?.samples.find((sample) => sample.sampleId === sampleId)

  // Captured sample: the first pass and every time/resource/token number stay as observed, but live
  // capture alone is not production proof and the group is not comparable.
  const capturedGroup = groupWithSample('demo-mod-S01-g1')
  assert.ok(capturedGroup, 'captured sample group exists')
  assert.equal(capturedGroup.origin, 'unknown')
  assert.equal(capturedGroup.originEvidence, 'live-capture')
  assert.equal(capturedGroup.production, false)
  assert.equal(capturedGroup.comparable, false)
  assert.equal(capturedGroup.quality.firstPassCount, 1)
  assert.equal(capturedGroup.quality.completeCount, 1)
  assert.equal(capturedGroup.quality.firstPassRate, 1)
  assert.equal(sampleOf('demo-mod-S01-g1').result, 'complete')
  assert.equal(sampleOf('demo-mod-S01-g1').firstPass, true)
  assert.deepEqual(capturedGroup.time.activeMs, { value: 12000, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.time.wallMs, { value: 30000, known: 1, eligible: 1 })
  assert.equal(capturedGroup.time.activeCompleteness, 'complete')
  assert.equal(capturedGroup.time.partialActive, false)
  assert.deepEqual(capturedGroup.resources['low-cost'].calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources['low-cost'].runMs, { value: 4000, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.strong.calls, { value: 2, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.strong.runMs, { value: 3500, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.strong.totalTokens, { value: 95, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.strong.costUsd, { value: null, known: 0, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.command.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.command.runMs, { value: 3000, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.roles.designer.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.roles.tasker.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.roles.reviewer.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.roles.lead.calls, { value: 0, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.roles.tasker.totalTokens, { value: 120, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.resources.roles.reviewer.totalTokens, { value: 60, known: 1, eligible: 1 })
  assert.deepEqual(capturedGroup.coverage.firstPass, {
    denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null
  })
  assert.equal(sampleOf('demo-mod-S01-g1').activeCompleteness, 'complete')
  assert.equal(sampleOf('demo-mod-S01-g1').resourcesKnown, true)

  // Host facts (start timestamp / verified run) without capture: still not production proof; the
  // first pass stays an unconfirmed group observation and the numeric observations remain.
  const hostFactsGroup = groupWithSample('demo-mod-S02-g1')
  assert.ok(hostFactsGroup, 'host-fact sample group exists')
  assert.equal(hostFactsGroup.origin, 'unknown')
  assert.equal(hostFactsGroup.originEvidence, 'host-verified')
  assert.equal(hostFactsGroup.production, false)
  assert.equal(hostFactsGroup.comparable, false)
  assert.equal(hostFactsGroup.quality.firstPassRate, null)
  assert.equal(hostFactsGroup.quality.unconfirmed, 1)
  assert.deepEqual(hostFactsGroup.time.wallMs, { value: 4000, known: 1, eligible: 1 })
  assert.deepEqual(hostFactsGroup.time.activeMs, { value: 2000, known: 1, eligible: 1 })
  assert.deepEqual(hostFactsGroup.coverage.firstPass, {
    denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null
  })
  // Legacy evidence states no model call list, so call counts stay unknown instead of zero.
  assert.deepEqual(hostFactsGroup.resources.strong.calls, { value: null, known: 0, eligible: 1 })
  assert.deepEqual(hostFactsGroup.resources.command.calls, { value: 1, known: 0, eligible: 1 })

  // Synthetic measurement and offline replay share a simulated group (mixed evidence codes), and
  // neither enters the production denominator or is comparable.
  const simulatedGroup = comparison.groups.find((group) => group.origin === 'simulated' && group.cohort === 'team-v2')
  assert.ok(simulatedGroup, 'simulated group exists')
  assert.equal(simulatedGroup.production, false)
  assert.equal(simulatedGroup.comparable, false)
  assert.equal(simulatedGroup.originEvidence, 'mixed')
  assert.equal(simulatedGroup.sampleCount, 2)
  assert.deepEqual(simulatedGroup.coverage.firstPass, {
    denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null
  })
  assert.deepEqual(simulatedGroup.time.activeMs, { value: 2000, known: 2, eligible: 2 })
  assert.deepEqual(simulatedGroup.resources.command.calls, { value: 2, known: 2, eligible: 2 })

  // A script model with real kernel capture events is simulated, never production.
  const scriptGroup = comparison.groups.find((group) => group.originEvidence === 'script-model')
  assert.ok(scriptGroup, 'script-model group exists')
  assert.equal(scriptGroup.origin, 'simulated')
  assert.equal(scriptGroup.production, false)
  assert.equal(scriptGroup.comparable, false)
  assert.deepEqual(scriptGroup.resources.unclassified.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(scriptGroup.resources.roles.tasker.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(scriptGroup.resources.command.calls, { value: 0, known: 1, eligible: 1 })
  assert.deepEqual(scriptGroup.resources.command.totalTokens, { value: null, known: 0, eligible: 1 })
  assert.deepEqual(scriptGroup.resources.command.costUsd, { value: null, known: 0, eligible: 1 })
  assert.equal(scriptGroup.samples[0].resourcesKnown, true)

  // A present but unreadable protocol marker lands in its own invalid group.
  const invalidGroup = comparison.groups.find((group) => group.origin === 'invalid')
  assert.ok(invalidGroup, 'invalid marker group exists')
  assert.equal(invalidGroup.originEvidence, 'bad-delivery-marker')
  assert.equal(invalidGroup.cohort, 'unknown')
  assert.equal(invalidGroup.protocol, 'unknown')
  assert.equal(invalidGroup.production, false)
  assert.equal(invalidGroup.comparable, false)
  assert.equal(invalidGroup.sampleCount, 1)
  assert.deepEqual(invalidGroup.coverage.firstPass, {
    denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null
  })

  // A legacy record without live or host evidence has no evidence and stays unknown.
  const legacyUnknownGroup = groupWithSample('demo-mod-S06-g1')
  assert.ok(legacyUnknownGroup, 'legacy no-evidence sample group exists')
  assert.equal(legacyUnknownGroup.origin, 'unknown')
  assert.equal(legacyUnknownGroup.originEvidence, 'no-live-evidence')
  assert.equal(legacyUnknownGroup.production, false)
  assert.equal(legacyUnknownGroup.comparable, false)
  assert.equal(legacyUnknownGroup.samples[0].activeCompleteness, 'partial')
  assert.deepEqual(legacyUnknownGroup.resources.command.calls, { value: 1, known: 0, eligible: 1 })

  // The existing client projection never promotes these unknown samples: even the captured sample
  // whose first pass is true stays an observation and is excluded from the production summary.
  const clientView = clientExports.helpers.metricsComparisonView(comparison)
  const summaryRows = new Map(clientView.summary.rows.map((row) => [row.label, row.value]))
  assert.equal(summaryRows.get('真实生产样本'), '0')
  assert.equal(summaryRows.get('来源不明样本（不计入生产）'), '3')
  assert.equal(summaryRows.get('模拟样本（不计入生产）'), '3')
  assert.equal(clientView.groups.length, 6)
  assert.equal(clientView.groups.every((group) => group.title.includes('不计入真实生产')), true)
  assert.equal(clientView.groups.every((group) => typeof group.notice === 'string' && group.notice !== ''), true)
  assert.equal(clientView.groups.some((group) => /· 真实生产样本/.test(group.title)), false)
  const capturedCells = clientView.sampleRows.find((row) => row.cells[0] === 'demo-mod-S01-g1').cells
  assert.equal(capturedCells[3], '来源不明（实时采集）')
  assert.equal(capturedCells[5], '是（仅观测）')
  const hostCells = clientView.sampleRows.find((row) => row.cells[0] === 'demo-mod-S02-g1').cells
  assert.equal(hostCells[3], '来源不明（宿主核实）')
  assert.ok(COMPARISON_ORIGINS.production === 'production')
})

test('unproven capture, host facts and bound verdicts stay unknown and are never promoted by the client', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'v21-metrics-origin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ws = await realpath(root)
  const dshHome = join(ws, '.dsh')
  await mkdir(dshHome, { recursive: true })
  const moduleName = 'origin-mod'
  const moduleDir = join(ws, PRODUCT_ROOT_NAME, moduleName)
  await mkdir(moduleDir, { recursive: true })
  const policyOf = (policyId) => ({ policyId, risk: 'low', requirements: { checks: [], rules: [], evidence: [] }, budget: {} })
  const record = {
    schemaVersion: 1,
    module: moduleName,
    primaryWorkspace: 'ws',
    workspaces: { ws: { vcs: 'git', root: ws } },
    contract: {},
    workflow: 'C',
    planGeneration: 1,
    title: 'Synthetic origin fixture',
    createdAt: iso(0),
    updatedAt: iso(60000),
    revision: 3,
    slices: [
      {
        // A scripted model may use an ordinary provider/model name; live capture then proves only
        // that events were observed, not that the Slice ran in a production environment.
        id: 'S01', generation: 1, status: 'implementing', title: 'ordinary route capture',
        metricsCapture: { version: 1, id: 'cap-ordinary-0001', startedAt: iso(0) }
      },
      {
        // Start permit, start timestamp, verified run/publish and a host-identity entry: host facts
        // without any measurement or whole-Slice environment proof.
        id: 'S02', generation: 1, status: 'implementing', title: 'host facts only',
        deliveryV2: {
          schema: 1, policy: policyOf('pol-2'),
          attempts: [{
            channel: 'builtin', startPermit: { at: iso(0) }, hostStart: { at: iso(100) },
            verifiedRun: { runId: 'run-1' }, verifiedPublish: { at: iso(200) }
          }],
          evidence: [{ identitySource: 'host-identity', registration: { registrationId: 'reg-1' } }]
        }
      },
      {
        // bound:true on an incomplete verdict (missing schema, coreSchema, candidate and status).
        id: 'S03', generation: 1, status: 'implementing', title: 'incomplete bound verdict',
        deliveryV2: { schema: 1, policy: policyOf('pol-3'), measurement: { bound: true }, attempts: [], evidence: [] }
      },
      {
        // bound:true on a wrong-version verdict.
        id: 'S04', generation: 1, status: 'implementing', title: 'wrong-version bound verdict',
        deliveryV2: {
          schema: 1, policy: policyOf('pol-4'),
          measurement: { schema: 99, coreSchema: 1, bound: true, status: 'pass', targetMachineVerified: true },
          attempts: [], evidence: []
        }
      },
      {
        // A complete, readable, bound verdict that even claims target-machine verification: even this
        // is not proof of a whole-Slice production environment covering this Slice and run.
        id: 'S05', generation: 1, status: 'implementing', title: 'readable bound verdict',
        deliveryV2: {
          schema: 1, policy: policyOf('pol-5'),
          measurement: {
            schema: 1, coreSchema: 1, bound: true, status: 'pass', usableAsDeliveryEvidence: true,
            synthetic: false, notRealMeasurement: false, targetMachineVerified: true,
            candidateId: 'cand-5', policyId: 'pol-5', check: 1, ruleSha256: 'a'.repeat(64)
          },
          attempts: [], evidence: []
        }
      }
    ]
  }
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(record, null, 2)}\n`)
  const events = [
    { key: 'lc:cap-ordinary-0001:start', kind: 'lifecycle', sliceId: 'S01', captureId: 'cap-ordinary-0001', sliceGeneration: 1, revision: 2, phase: 'start', at: iso(0), reason: 'start' },
    { key: 'role:cap-ordinary-0001:tasker', kind: 'execution', sliceId: 'S01', captureId: 'cap-ordinary-0001', sliceGeneration: 1, revision: 2, spawned: true, stage: 'implementation', role: 'tasker', source: 'built-in', status: 'passed', startedAt: iso(1000), endedAt: iso(5000), durationMs: 4000, provider: 'deepseek-official', model: 'deepseek-v4.1-flash-1214', inputTokens: 100, outputTokens: 20, totalTokens: 120, part: 'S01' }
  ]
  const identity = await resolvePartitionIdentity({ moduleDir, record, hostRoot: ws })
  assert.equal(identity.ok, true)
  const appended = await appendPartitionEvents({
    dshHome, partitionKey: identity.partitionKey, identity: identity.identity, events
  })
  assert.equal(appended.ok, true, `capture fixture written: ${JSON.stringify(appended)}`)
  assert.equal(appended.written, events.length)

  const handlers = new Map()
  const registry = {
    get: (id) => (id === 'ws' ? { id: 'ws', title: 'Synthetic workspace', path: ws } : undefined),
    list: () => [{ id: 'ws', title: 'Synthetic workspace', path: ws }]
  }
  const ctx = {
    connection: {
      fetch: {
        register: ({ path, fetch }) => {
          handlers.set(path, fetch)
          return () => handlers.delete(path)
        }
      }
    },
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined)
  }
  const dispose = registerSliceMetricsRoutes(ctx, {
    dshHome,
    getConfig: () => ({ aiOutRoot: '', roles: {} })
  })
  t.after(() => dispose())
  const response = await handlers.get('/api/slice-metrics.module-detail')(new Request('http://127.0.0.1/api/slice-metrics.module-detail', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request', rpcId: 'r-origin', method: 'slice-metrics.module-detail',
      payload: { workspaceId: 'ws', module: moduleName, source: 'project' }
    })
  }))
  const body = await response.json()
  assert.equal(body.result.ok, true, JSON.stringify(body.result))
  const comparison = body.result.value.comparison
  assert.equal(comparison.sampleCount, 5)
  assert.deepEqual(comparison.origins, { production: 0, simulated: 0, unknown: 5, invalid: 0 })
  assert.deepEqual(comparison.coverage.firstPass, {
    denominator: 0, unconfirmed: 0, unfinished: 0, skipped: 0, missing: 0
  })
  const groupWithSample = (sampleId) => comparison.groups.find((group) =>
    group.samples.some((sample) => sample.sampleId === sampleId))
  const sampleOf = (sampleId) => groupWithSample(sampleId).samples.find((sample) => sample.sampleId === sampleId)

  // Ordinary provider/model names on a captured run: unknown, never production; the captured
  // observations (time, role call, tokens) stay intact.
  const ordinaryRoute = groupWithSample('origin-mod-S01-g1')
  assert.ok(ordinaryRoute, 'ordinary-route capture group exists')
  assert.equal(ordinaryRoute.origin, 'unknown')
  assert.equal(ordinaryRoute.originEvidence, 'live-capture')
  assert.equal(ordinaryRoute.production, false)
  assert.equal(ordinaryRoute.comparable, false)
  assert.deepEqual(ordinaryRoute.time.activeMs, { value: 4000, known: 1, eligible: 1 })
  assert.deepEqual(ordinaryRoute.time.wallMs, { value: 5000, known: 1, eligible: 1 })
  assert.deepEqual(ordinaryRoute.resources.roles.tasker.calls, { value: 1, known: 1, eligible: 1 })
  assert.deepEqual(ordinaryRoute.resources.roles.tasker.totalTokens, { value: 120, known: 1, eligible: 1 })
  assert.deepEqual(ordinaryRoute.coverage.firstPass, {
    denominator: null, unconfirmed: null, unfinished: null, skipped: null, missing: null
  })

  // The four unproven delivery records share one unknown group; their per-sample evidence codes still
  // say what was observed, without any of them being promoted to production.
  assert.equal(comparison.groups.length, 2)
  const evidenceOf = (sampleId) => sampleOf(sampleId).originEvidence
  // Only a start permit, timestamps, verified run/publish and a host-identity entry: unknown.
  const hostFacts = groupWithSample('origin-mod-S02-g1')
  assert.equal(hostFacts.origin, 'unknown')
  assert.equal(hostFacts.originEvidence, 'mixed')
  assert.equal(hostFacts.production, false)
  assert.equal(hostFacts.comparable, false)
  assert.equal(evidenceOf('origin-mod-S02-g1'), 'host-verified')

  // bound:true is not enough on an incomplete verdict or on a wrong-version verdict; neither may be
  // reported as host-measurement evidence or as production.
  assert.equal(groupWithSample('origin-mod-S03-g1').origin, 'unknown')
  assert.equal(groupWithSample('origin-mod-S03-g1').production, false)
  assert.equal(evidenceOf('origin-mod-S03-g1'), 'no-live-evidence')
  assert.equal(groupWithSample('origin-mod-S04-g1').origin, 'unknown')
  assert.equal(groupWithSample('origin-mod-S04-g1').production, false)
  assert.equal(evidenceOf('origin-mod-S04-g1'), 'no-live-evidence')

  // Even a complete, readable, bound verdict claiming target-machine verification stays unknown.
  const readableBound = groupWithSample('origin-mod-S05-g1')
  assert.equal(readableBound.origin, 'unknown')
  assert.equal(readableBound.production, false)
  assert.equal(readableBound.comparable, false)
  assert.equal(evidenceOf('origin-mod-S05-g1'), 'host-measurement')

  // The client projection renders all five as unknown observations and never as production.
  const clientView = clientExports.helpers.metricsComparisonView(comparison)
  const summaryRows = new Map(clientView.summary.rows.map((row) => [row.label, row.value]))
  assert.equal(summaryRows.get('真实生产样本'), '0')
  assert.equal(summaryRows.get('来源不明样本（不计入生产）'), '5')
  assert.equal(clientView.groups.every((group) => group.title.includes('不计入真实生产')), true)
  assert.equal(clientView.groups.every((group) => /来源不明/.test(group.title)), true)
  assert.equal(clientView.groups.every((group) => typeof group.notice === 'string' && group.notice.includes('来源不明')), true)
  const cellsOf = (sampleId) => clientView.sampleRows.find((row) => row.cells[0] === sampleId).cells
  assert.equal(cellsOf('origin-mod-S01-g1')[3], '来源不明（实时采集）')
  assert.equal(cellsOf('origin-mod-S02-g1')[3], '来源不明（宿主核实）')
  assert.equal(cellsOf('origin-mod-S03-g1')[3], '来源不明（没有实时证据）')
  assert.equal(cellsOf('origin-mod-S04-g1')[3], '来源不明（没有实时证据）')
  assert.equal(cellsOf('origin-mod-S05-g1')[3], '来源不明（宿主实测）')
})
