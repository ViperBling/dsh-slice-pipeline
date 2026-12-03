import assert from 'node:assert/strict'
import test from 'node:test'
import {
  antiGravityModelChoices,
  describeAntiGravityModelSelection,
  mapAntiGravityModelSelection,
  splitTierSuffix,
  summarizeAntiGravityFamilies
} from '../lib/antigravity-model-map.js'

// The ids below are the shape `agy models` really prints today: one
// `<model id><TAB><display name>` line per model, with the reasoning depth
// carried inside the id for some families and inside the display name only as a
// label for others.

const MODELS = [
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { value: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { value: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' }
]

const families = summarizeAntiGravityFamilies(MODELS)
const family = (id) => families.find((item) => item.id === id)

test('only a known depth suffix splits a model id, so other suffixes stay models', () => {
  assert.deepEqual(splitTierSuffix('gemini-4-neon-high'), { base: 'gemini-4-neon', tier: 'high' })
  assert.deepEqual(splitTierSuffix('claude-opus-5-5-xhigh'), { base: 'claude-opus-5-5', tier: 'xhigh' })
  assert.equal(splitTierSuffix('gemini-pro-orchestrator-neon'), null)
  assert.equal(splitTierSuffix('gemini-pro-orchestrator-argon'), null)
  assert.equal(splitTierSuffix('high'), null)
  assert.equal(splitTierSuffix(''), null)
})

test('each family gets exactly the depth levels the CLI listed for it', () => {
  assert.deepEqual(family('gemini-4-neon').tiers.map((tier) => tier.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(family('gemini-4-carbon').tiers.map((tier) => tier.id), ['low', 'medium', 'high'])
  assert.deepEqual(family('claude-opus-5-5').tiers.map((tier) => tier.id), ['low', 'high'])
  // No two families share one fixed level list.
  const lists = families.filter((item) => item.tiers.length > 0).map((item) => item.tiers.map((tier) => tier.id).join(','))
  assert.ok(new Set(lists).size > 1)
})

test('a family label comes from the CLI display name, and a model without depth only shows itself', () => {
  assert.equal(family('gemini-4-neon').label, 'Gemini 4 Neon')
  assert.equal(family('claude-opus-5-5').label, 'Claude Opus 5.5')
  assert.deepEqual(family('gemini-pro-orchestrator'), {
    id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', defaultModelId: 'gemini-pro-orchestrator', tiers: []
  })
  assert.deepEqual(family('gemini-pro-orchestrator-neon').tiers, [])
})

test('a family and depth pair maps onto the exact model id the CLI listed', () => {
  assert.deepEqual(mapAntiGravityModelSelection(families, { familyId: 'gemini-4-neon', tier: 'high' }), {
    ok: true, value: 'gemini-4-neon-high', label: 'High'
  })
  assert.deepEqual(mapAntiGravityModelSelection(families, { familyId: 'gemini-pro-orchestrator', tier: '' }), {
    ok: true, value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)'
  })
})

test('a depth the family does not offer fails instead of being replaced', () => {
  const missing = mapAntiGravityModelSelection(families, { familyId: 'gemini-4-carbon', tier: 'xhigh' })
  assert.equal(missing.ok, false)
  assert.equal(missing.problem, 'tier-unavailable')
  assert.match(missing.message, /low、medium、high/)
  const required = mapAntiGravityModelSelection(families, { familyId: 'gemini-4-neon', tier: '' })
  assert.equal(required.ok, false)
  assert.equal(required.problem, 'tier-required')
  const unknown = mapAntiGravityModelSelection(families, { familyId: 'gemini-9-nope', tier: 'high' })
  assert.equal(unknown.problem, 'family-unavailable')
  const noDepth = mapAntiGravityModelSelection(families, { familyId: 'gemini-pro-orchestrator', tier: 'high' })
  assert.equal(noDepth.problem, 'tier-unavailable')
})

test('a saved model id maps back to its family and depth, and anything else stays unknown', () => {
  assert.deepEqual(describeAntiGravityModelSelection(families, 'gemini-4-neon-high'), {
    familyId: 'gemini-4-neon', tier: 'high', label: 'High'
  })
  assert.deepEqual(describeAntiGravityModelSelection(families, 'gemini-pro-orchestrator'), {
    familyId: 'gemini-pro-orchestrator', tier: '', label: 'Orchestrator (Carbon)'
  })
  assert.equal(describeAntiGravityModelSelection(families, 'gemini-4-something-unknown'), null)
  assert.equal(describeAntiGravityModelSelection(families, ''), null)
})

test('the flat choice list keeps one entry per listed model and labels the depth', () => {
  const choices = antiGravityModelChoices(families)
  // Every listed id appears once; depth levels are ordered shallowest first.
  assert.deepEqual([...choices.map((choice) => choice.value)].sort(), [...MODELS.map((model) => model.value)].sort())
  assert.deepEqual(choices.find((choice) => choice.value === 'gemini-4-neon-high').label, 'Gemini 4 Neon · High')
  assert.deepEqual(choices.find((choice) => choice.value === 'gemini-pro-orchestrator-neon').label, 'Orchestrator (Neon)')
})

test('an empty catalog yields no families instead of a default list', () => {
  assert.deepEqual(summarizeAntiGravityFamilies([]), [])
  assert.deepEqual(summarizeAntiGravityFamilies(null), [])
  assert.deepEqual(summarizeAntiGravityFamilies([{ value: '', label: '默认' }, null, { value: 7 }]), [])
})

test('a family with a plain base model offers "no depth" next to its depth levels', () => {
  const withBase = summarizeAntiGravityFamilies([
    { value: 'model-x', label: 'Model X' },
    { value: 'model-x-high', label: 'Model X (High)' }
  ])
  assert.equal(withBase.length, 1)
  assert.equal(withBase[0].defaultModelId, 'model-x')
  assert.deepEqual(withBase[0].tiers.map((tier) => tier.id), ['high'])
  assert.deepEqual(mapAntiGravityModelSelection(withBase, { familyId: 'model-x', tier: '' }), {
    ok: true, value: 'model-x', label: 'Model X'
  })
  assert.deepEqual(antiGravityModelChoices(withBase), [
    { value: 'model-x', label: 'Model X（不带档位）' },
    { value: 'model-x-high', label: 'Model X · High' }
  ])
})

test('a lone depth-suffixed id is not turned into a family of its own making', () => {
  const single = summarizeAntiGravityFamilies([{ value: 'mistral-large-high', label: 'Mistral Large (High)' }])
  assert.deepEqual(single, [{ id: 'mistral-large-high', label: 'Mistral Large (High)', defaultModelId: 'mistral-large-high', tiers: [] }])
})