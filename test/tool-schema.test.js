import test from 'node:test'
import assert from 'node:assert/strict'
import { coerceArguments, toCanonicalDefinition } from '../lib/tool-schema.js'

function assertNoRequiredFlags(node, path = '$') {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((value, index) => assertNoRequiredFlags(value, `${path}[${index}]`))
    return
  }
  assert.notEqual(typeof node.required, 'boolean', `${path}.required must not be a boolean`)
  for (const [key, value] of Object.entries(node)) {
    assertNoRequiredFlags(value, `${path}.${key}`)
  }
}

test('canonicalizes the author-facing parameter dialect', async () => {
  const calls = []
  const execute = async (args, exec) => {
    calls.push({ args, exec })
    return 'done'
  }
  const render = () => []
  const definition = {
    name: 'demo_tool',
    description: 'Demo tool',
    parameters: {
      mode: { type: 'string', required: true, enum: ['plan', 'run'], description: 'Run mode' },
      payload: { type: 'json', required: true },
      optional: { type: 'string', description: 'Not required' }
    },
    output: { schema: { oneOf: [] }, render },
    execute
  }

  const canonical = toCanonicalDefinition(definition)

  assert.equal(canonical.name, 'demo_tool')
  assert.equal(canonical.description, 'Demo tool')
  // execute is wrapped for argument coercion: it forwards the arguments, exec and return value.
  assert.equal(typeof canonical.execute, 'function')
  const exec = { agent: { id: 'a1' } }
  assert.equal(await canonical.execute({ mode: 'plan', payload: { a: 1 } }, exec), 'done')
  assert.deepEqual(calls[0].args, { mode: 'plan', payload: { a: 1 } })
  assert.equal(calls[0].exec, exec)
  assert.equal(canonical.output.render, render)
  assert.equal(canonical.parameters.type, 'object')
  assert.equal(canonical.parameters.additionalProperties, false)
  assert.deepEqual(canonical.parameters.required, ['mode', 'payload'])
  assert.deepEqual(canonical.parameters.properties.payload, {})
  assert.deepEqual(canonical.parameters.properties.mode, {
    type: 'string', enum: ['plan', 'run'], description: 'Run mode'
  })
  assertNoRequiredFlags(canonical)
})

test('recurses through properties, items and oneOf and keeps schema keywords', () => {
  const definition = {
    name: 'nested',
    description: 'Nested',
    parameters: {
      config: {
        type: 'object',
        required: true,
        additionalProperties: true,
        properties: {
          name: { type: 'string', required: true, const: 'fixed' },
          nested: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: { flag: { type: 'boolean', required: true } }
          }
        }
      },
      list: {
        type: 'array',
        required: true,
        items: { type: 'object', properties: { id: { type: 'string', required: true } } }
      },
      choice: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { type: 'string', required: true, const: 'a' } }
          },
          { type: 'json' }
        ]
      }
    },
    output: {
      schema: {
        oneOf: [{
          type: 'object',
          additionalProperties: false,
          properties: { kind: { type: 'string', required: true, const: 'foreground' } }
        }]
      },
      render: () => {}
    },
    execute: async () => {}
  }

  const canonical = toCanonicalDefinition(definition)

  assert.deepEqual(canonical.parameters.required, ['config', 'list'])
  const config = canonical.parameters.properties.config
  assert.equal(config.additionalProperties, true)
  assert.deepEqual(config.required, ['name', 'nested'])
  assert.deepEqual(config.properties.name, { type: 'string', const: 'fixed' })
  assert.equal(config.properties.nested.additionalProperties, false)
  assert.deepEqual(config.properties.nested.required, ['flag'])
  assert.deepEqual(config.properties.nested.properties.flag, { type: 'boolean' })

  const list = canonical.parameters.properties.list
  assert.deepEqual(list.items.required, ['id'])
  assert.deepEqual(list.items.properties.id, { type: 'string' })

  const choice = canonical.parameters.properties.choice
  assert.equal(choice.oneOf[0].additionalProperties, false)
  assert.deepEqual(choice.oneOf[0].required, ['kind'])
  assert.deepEqual(choice.oneOf[1], {})

  assert.equal(canonical.output.schema.oneOf.length, 1)
  assert.deepEqual(canonical.output.schema.oneOf[0].required, ['kind'])
  assertNoRequiredFlags(canonical)
})

test('omits the root required array when no property is required and does not mutate input', async () => {
  const definition = {
    name: 'optional',
    description: 'Optional',
    parameters: { value: { type: 'string', required: false } },
    output: { schema: { type: 'json' }, render: () => {} },
    execute: async (args) => args
  }
  const before = JSON.parse(JSON.stringify(definition))

  const canonical = toCanonicalDefinition(definition)

  assert.deepEqual(Object.keys(canonical).sort(), ['description', 'execute', 'name', 'output', 'parameters'])
  assert.equal(Object.hasOwn(canonical.parameters, 'required'), false)
  assert.deepEqual(canonical.parameters.properties.value, { type: 'string' })
  assert.deepEqual(canonical.output.schema, {})
  assert.equal(JSON.stringify(definition), JSON.stringify(before))
  assert.equal(definition.output.render, canonical.output.render)
  const args = { value: 'x' }
  assert.equal(await canonical.execute(args, {}), args, 'nothing to coerce: the same object is forwarded')
})

test('coerceArguments turns schema-decoded string arguments back into the declared JSON types', () => {
  const parameters = {
    mode: { type: 'string', required: true },
    impl: { type: 'json', required: true },
    findings: { type: 'json' },
    plan: { type: 'object', additionalProperties: true },
    list: { type: 'array' },
    round: { type: 'integer' },
    ratio: { type: 'number' },
    dryRun: { type: 'boolean' },
    preflight: { type: 'json' }
  }
  // Anthropic Messages decodes per schema: untyped properties arrive as strings, and some
  // models also send scalars as strings.
  const args = Object.freeze({
    mode: 'review',
    impl: '{"sliceId":"S1","patchPath":null}',
    findings: '[{"id":"Y1"}]',
    plan: ' {"slices":[]} ',
    list: '["a","b"]',
    round: '2',
    ratio: '0.5',
    dryRun: 'TRUE',
    preflight: 'git apply --check: exit 0'
  })

  const coerced = coerceArguments(parameters, args)

  assert.deepEqual(coerced, {
    mode: 'review',
    impl: { sliceId: 'S1', patchPath: null },
    findings: [{ id: 'Y1' }],
    plan: { slices: [] },
    list: ['a', 'b'],
    round: 2,
    ratio: 0.5,
    dryRun: true,
    preflight: 'git apply --check: exit 0'
  })
  assert.notEqual(coerced, args)
  assert.equal(args.impl, '{"sliceId":"S1","patchPath":null}', 'the frozen input stays untouched')
})

test('coerceArguments leaves declared strings, valid values and undecodable text alone', () => {
  const parameters = {
    mode: { type: 'string' },
    note: { type: 'string' },
    impl: { type: 'json' },
    plan: { type: 'object' },
    list: { type: 'array' },
    round: { type: 'integer' },
    flag: { type: 'boolean' }
  }
  const valid = {
    mode: 'review', note: '{"looks":"like json"}', impl: { a: 1 }, plan: {}, list: [], round: 1, flag: false
  }
  assert.equal(coerceArguments(parameters, valid), valid, 'unchanged arguments keep their identity')

  // Values that cannot be converted are passed through for the tool's own validation.
  const odd = { impl: 'json', plan: '[1,2]', list: '{"a":1}', round: '1.5', flag: 'yes' }
  assert.deepEqual(coerceArguments(parameters, odd), odd)
  assert.equal(coerceArguments(parameters, 'not an object'), 'not an object')
  assert.equal(coerceArguments(undefined, valid), valid)
})

test('coerceArguments unwraps double-encoded JSON, follows declared nesting and restores scalar strings', () => {
  const parameters = {
    sliceId: { type: 'string' },
    payload: {
      type: 'object',
      properties: {
        count: { type: 'integer' },
        items: { type: 'array', items: { type: 'object', properties: { ok: { type: 'boolean' } } } }
      }
    },
    choice: { oneOf: [{ type: 'object' }, { type: 'array' }] }
  }
  const doubleEncoded = JSON.stringify(JSON.stringify({ count: '3', items: [{ ok: 'false' }], extra: '7' }))

  const coerced = coerceArguments(parameters, { sliceId: 4, payload: doubleEncoded, choice: '[1]' })

  assert.deepEqual(coerced, {
    sliceId: '4',
    // The undeclared key (extra) is left alone.
    payload: { count: 3, items: [{ ok: false }], extra: '7' },
    choice: [1]
  })
})

test('the canonical execute receives coerced arguments while the frozen original stays intact', async () => {
  const seen = []
  const canonical = toCanonicalDefinition({
    name: 'demo',
    description: 'demo',
    parameters: { impl: { type: 'json', required: true }, round: { type: 'integer' } },
    output: { schema: { type: 'json' }, render: () => [] },
    execute: async (args) => {
      seen.push(args)
      return 'ok'
    }
  })
  const frozen = Object.freeze({ impl: '{"a":1}', round: '1' })

  assert.equal(await canonical.execute(frozen, {}), 'ok')
  assert.deepEqual(seen[0], { impl: { a: 1 }, round: 1 })
  assert.deepEqual(frozen, { impl: '{"a":1}', round: '1' })
})
