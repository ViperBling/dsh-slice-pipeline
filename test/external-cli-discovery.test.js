import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readClaudeModelOptions } from '../lib/claude-sdk.js'
import { readAntiGravityModelOptions } from '../lib/antigravity-cli.js'
import {
  EXTERNAL_CLI_PROBLEM_CODES, createExternalCliDiscoveryRoute, discoverExternalClis,
  projectExternalCliDiscovery
} from '../lib/external-cli-discovery.js'

const CANARY = 'leaked-canary-value-913'
const AGY_MODELS_OUTPUT = 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
const AGY_OPTIONS = [
  { value: '', label: 'AntiGravity 默认模型' },
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }
]
const CLAUDE_DEFAULT = { value: '', label: 'Claude Code 默认模型' }

/** Run `body` with one temporary Claude settings dir and one AntiGravity home. */
async function withSandbox(body) {
  const claudeDir = await mkdtemp(join(tmpdir(), 'disc-claude-'))
  const agyHome = await mkdtemp(join(tmpdir(), 'disc-agy-'))
  try {
    return await body({ claudeDir, agyHome })
  } finally {
    await rm(claudeDir, { recursive: true, force: true })
    await rm(agyHome, { recursive: true, force: true })
  }
}

/** Write `<dir>/settings.json` as ready, missing or invalid. */
async function writeSettings(dir, kind, value = {}) {
  if (kind === 'missing') return
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'settings.json'), kind === 'invalid' ? '{ broken json' : JSON.stringify(value))
}

/** Discovery dependencies backed by the temporary directories only. */
function sandboxDeps({ claudeDir, agyHome, claudeBinary = null, agyBinary = null, agyModels = 'ok' }) {
  const env = { CLAUDE_CONFIG_DIR: claudeDir, HOME: agyHome, USERPROFILE: agyHome, PATH: '' }
  return {
    env,
    findClaudeBinary: async () => claudeBinary,
    findAntiGravityBinary: async () => agyBinary,
    readClaudeModels: (targetEnv) => readClaudeModelOptions(targetEnv),
    readAntiGravityModels: ({ binary }) => readAntiGravityModelOptions({
      env,
      binary,
      run: async () => {
        if (agyModels === 'throw') throw new Error('model list failed: ' + CANARY)
        return agyModels === 'empty' ? '' : AGY_MODELS_OUTPUT
      }
    })
  }
}

test('the four installation combinations report installed per channel only', async () => {
  await withSandbox(async ({ claudeDir, agyHome }) => {
    for (const [claudeBinary, agyBinary] of [
      ['C:/bin/claude.exe', null],
      [null, 'C:/bin/agy.exe'],
      ['C:/bin/claude.exe', 'C:/bin/agy.exe'],
      [null, null]
    ]) {
      const discovery = await discoverExternalClis(sandboxDeps({ claudeDir, agyHome, claudeBinary, agyBinary }))
      assert.deepEqual(Object.keys(discovery), ['claude', 'antigravity'])
      assert.equal(discovery.claude.installed, claudeBinary !== null, String(claudeBinary))
      assert.equal(discovery.antigravity.installed, agyBinary !== null, String(agyBinary))
    }
  })
})

test('a missing or broken config is reported without failing the payload', async () => {
  await withSandbox(async ({ claudeDir, agyHome }) => {
    const missing = await discoverExternalClis(sandboxDeps({ claudeDir, agyHome, claudeBinary: 'c', agyBinary: 'a' }))
    assert.deepEqual(missing.claude.problems, ['config-missing'])
    assert.deepEqual(missing.antigravity.problems, ['config-missing'])
    assert.equal(missing.claude.options[0].value, '')
    assert.deepEqual(missing.antigravity.options, AGY_OPTIONS)
    assert.equal(missing.antigravity.current.model, '')

    await writeSettings(claudeDir, 'ready', { model: 'sonnet' })
    await writeSettings(join(agyHome, '.gemini', 'antigravity-cli'), 'invalid')
    const broken = await discoverExternalClis(sandboxDeps({ claudeDir, agyHome, claudeBinary: 'c', agyBinary: 'a' }))
    assert.deepEqual(broken.claude.problems, [])
    assert.equal(broken.claude.current.model, 'sonnet')
    assert.deepEqual(broken.antigravity.problems, ['config-invalid'])
    assert.deepEqual(broken.antigravity.options, AGY_OPTIONS)
  })
})

test('an unavailable model list is a stable code that keeps installed true', async () => {
  await withSandbox(async ({ claudeDir, agyHome }) => {
    await writeSettings(claudeDir, 'ready', {})
    await writeSettings(join(agyHome, '.gemini', 'antigravity-cli'), 'ready', {})
    const failed = await discoverExternalClis(sandboxDeps({ claudeDir, agyHome, agyBinary: 'a', agyModels: 'throw' }))
    assert.deepEqual(failed.antigravity.problems, ['models-unavailable'])
    assert.equal(failed.antigravity.installed, true)
    assert.deepEqual(failed.antigravity.options, [{ value: '', label: 'AntiGravity 默认模型' }])
    const empty = await discoverExternalClis(sandboxDeps({ claudeDir, agyHome, agyBinary: 'a', agyModels: 'empty' }))
    assert.deepEqual(empty.antigravity.problems, ['models-unavailable'])
    const absent = await discoverExternalClis(sandboxDeps({ claudeDir, agyHome, agyBinary: null }))
    assert.deepEqual(absent.antigravity.problems, [])
  })
})

test('a throwing channel never hides or rejects the other channel', async () => {
  await withSandbox(async ({ claudeDir, agyHome }) => {
    await writeSettings(join(agyHome, '.gemini', 'antigravity-cli'), 'ready', {})
    const claudeThrows = sandboxDeps({ claudeDir, agyHome, agyBinary: 'a' })
    claudeThrows.findClaudeBinary = async () => { throw new Error('broken PATH: ' + CANARY) }
    const fromClaude = await discoverExternalClis(claudeThrows)
    // The binary probe and the settings probe are independent, so both facts
    // are reported instead of collapsing into one status.
    assert.deepEqual(fromClaude.claude.problems, ['discovery-failed', 'config-missing'])
    assert.equal(fromClaude.claude.installed, false)
    assert.equal(fromClaude.antigravity.installed, true)
    assert.deepEqual(fromClaude.antigravity.options, AGY_OPTIONS)

    await writeSettings(claudeDir, 'ready', { model: 'sonnet' })
    const agyThrows = sandboxDeps({ claudeDir, agyHome, claudeBinary: 'c' })
    agyThrows.findAntiGravityBinary = async () => { throw new Error('broken PATH: ' + CANARY) }
    const fromAgy = await discoverExternalClis(agyThrows)
    assert.deepEqual(fromAgy.antigravity.problems, ['discovery-failed'])
    assert.equal(fromAgy.claude.installed, true)
    assert.equal(fromAgy.claude.current.model, 'sonnet')
    assert.equal(JSON.stringify(fromClaude).includes(CANARY), false)
    assert.equal(JSON.stringify(fromAgy).includes(CANARY), false)
  })
})

test('a channel reader that throws keeps the payload shape and re-runs per call', async () => {
  await withSandbox(async ({ claudeDir, agyHome }) => {
    let calls = 0
    const deps = sandboxDeps({ claudeDir, agyHome, agyBinary: 'a' })
    deps.readAntiGravityModels = async () => {
      calls += 1
      throw new Error(CANARY)
    }
    const first = await discoverExternalClis(deps)
    const second = await discoverExternalClis(deps)
    assert.equal(calls, 2)
    assert.deepEqual(first.antigravity.problems, ['discovery-failed'])
    assert.deepEqual(second.antigravity.problems, ['discovery-failed'])
    assert.equal(JSON.stringify(second).includes(CANARY), false)
  })
})

test('a caller-provided channel function can replace the built-in probe', async () => {
  const discovery = await discoverExternalClis({
    discoverClaudeChannel: async () => ({ installed: true, options: [{ value: 'sonnet', label: 'Sonnet' }], current: { model: 'sonnet' }, problems: [] }),
    discoverAntiGravityChannel: async () => ({ installed: false, options: [], current: {}, problems: ['config-missing'] })
  })
  assert.deepEqual(discovery.claude.options, [
    CLAUDE_DEFAULT,
    { value: 'sonnet', label: 'Sonnet' }
  ])
  assert.deepEqual(discovery.antigravity.problems, ['config-missing'])
})

test('projection keeps the whitelist and drops every extra field', () => {
  const projected = projectExternalCliDiscovery({
    claude: {
      installed: 'yes',
      options: [
        { value: 'sonnet', label: 'Sonnet' },
        { value: '', label: '原生默认' },
        { value: 'sonnet', label: 'duplicate' },
        { value: 'x', label: 'x 的标签' },
        null,
        { value: 42, label: CANARY }
      ],
      current: { model: 'sonnet', env: { ANTHROPIC_AUTH_TOKEN: CANARY }, aliases: { opus: 'claude-opus-5-5', zzz: CANARY } },
      problems: ['config-invalid', 'unknown-code', 'config-invalid', 7],
      token: CANARY
    },
    antigravity: {
      installed: true,
      options: [],
      current: { model: '', oauth: CANARY },
      problems: ['models-unavailable'],
      env: { AGY_TOKEN: CANARY }
    },
    extra: CANARY
  })
  assert.deepEqual(Object.keys(projected), ['claude', 'antigravity'])
  assert.equal(projected.claude.installed, false)
  assert.deepEqual(projected.claude.options, [
    { value: '', label: '原生默认' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'x', label: 'x 的标签' }
  ])
  assert.deepEqual(Object.keys(projected.claude.current).sort(), ['aliases', 'envModel', 'model'])
  assert.deepEqual(projected.claude.current.aliases, { sonnet: '', opus: 'claude-opus-5-5', haiku: '' })
  assert.deepEqual(projected.claude.problems, ['config-invalid'])
  assert.deepEqual(projected.antigravity.current, { model: '' })
  assert.deepEqual(projected.antigravity.options, [{ value: '', label: 'AntiGravity 默认模型' }])
  assert.deepEqual(projected.antigravity.problems, ['models-unavailable'])
  assert.equal(JSON.stringify(projected).includes(CANARY), false)
})

test('problem codes are the documented four', () => {
  assert.deepEqual(EXTERNAL_CLI_PROBLEM_CODES, ['config-missing', 'config-invalid', 'models-unavailable', 'discovery-failed'])
})

/** Minimal response double that records status, headers and body. */
function fakeResponse() {
  const state = { status: 0, headers: {}, body: '', ended: false }
  const res = {
    writeHead(status, headers) {
      state.status = status
      state.headers = headers ?? {}
    },
    end(body) {
      state.body = body ?? ''
      state.ended = true
    }
  }
  return { res, state }
}

test('the discovery route answers GET and HEAD with no-store JSON', async () => {
  const handler = createExternalCliDiscoveryRoute({
    discover: async () => ({ claude: { installed: true, problems: ['config-missing'] }, antigravity: { installed: false } })
  })
  const get = fakeResponse()
  await handler({ method: 'GET', url: '/plugins/dsh-slice-pipeline/external-cli-discovery' }, get.res)
  assert.equal(get.state.status, 200)
  assert.equal(get.state.headers['cache-control'], 'no-store')
  assert.equal(get.state.headers['content-type'], 'application/json; charset=utf-8')
  const payload = JSON.parse(get.state.body)
  assert.deepEqual(Object.keys(payload), ['claude', 'antigravity'])
  assert.equal(payload.claude.installed, true)

  const head = fakeResponse()
  await handler({ method: 'HEAD' }, head.res)
  assert.equal(head.state.status, 200)
  assert.equal(head.state.body, '')
  assert.equal(head.state.ended, true)
})

test('the discovery route rejects other methods and never serializes raw data', async () => {
  const handler = createExternalCliDiscoveryRoute({
    discover: async () => ({
      claude: { installed: true, options: [{ value: 'sonnet', label: 'Sonnet' }], current: { env: { ANTHROPIC_AUTH_TOKEN: CANARY } }, token: CANARY, problems: ['unknown-code'] },
      antigravity: { installed: true, problems: ['discovery-failed'] },
      cookie: CANARY
    })
  })
  const post = fakeResponse()
  await handler({ method: 'POST' }, post.res)
  assert.equal(post.state.status, 405)
  assert.equal(post.state.headers.allow, 'GET, HEAD')

  const get = fakeResponse()
  await handler({ method: 'GET' }, get.res)
  assert.equal(get.state.body.includes(CANARY), false)
  const payload = JSON.parse(get.state.body)
  assert.deepEqual(payload.claude.problems, [])
  assert.deepEqual(payload.claude.current, { model: '', envModel: '', aliases: { sonnet: '', opus: '', haiku: '' } })
  assert.equal(JSON.stringify(payload).includes('unknown-code'), false)
  assert.equal('cookie' in payload, false)
})

test('raw model columns reach the response as their own fields', async () => {
  await withSandbox(async ({ agyHome }) => {
    const catalog = await readAntiGravityModelOptions({
      env: { HOME: agyHome, USERPROFILE: agyHome, PATH: '' },
      binary: 'agy',
      run: async () => [
        '\tFetching\tRetrying later',
        'gemini-4-neon-high\tGemini 4 Neon (High)\t' + CANARY,
        'gemini-4-neon-low'
      ].join('\n')
    })
    const handler = createExternalCliDiscoveryRoute({
      discover: async () => ({ claude: { installed: false }, antigravity: catalog })
    })
    const get = fakeResponse()
    await handler({ method: 'GET' }, get.res)
    const payload = JSON.parse(get.state.body)
    assert.deepEqual(payload.antigravity.options, [
      { value: '', label: 'AntiGravity 默认模型' },
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { value: 'gemini-4-neon-low', label: 'gemini-4-neon-low' }
    ])
    assert.equal(get.state.body.includes(CANARY), false)
    assert.equal(get.state.body.includes('Fetching'), false)
  })
})

test('the model id stays the saved value and the display column is shown as the label', async () => {
  const handler = createExternalCliDiscoveryRoute({
    discover: async () => ({
      claude: { installed: true, options: [{ value: 'sonnet', label: 'Sonnet' }] },
      antigravity: {
        installed: true,
        options: [
          { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
          { value: 'gemini-4-neon-low', label: 'Gemini\u0007 4\u0000 Neon (Low)' },
          { value: 'gemini-4-carbon-low', label: 'x'.repeat(200) },
          { value: 'gemini-4-hydrogen-low' }
        ]
      }
    })
  })
  const get = fakeResponse()
  await handler({ method: 'GET' }, get.res)
  const payload = JSON.parse(get.state.body)
  assert.deepEqual(payload.antigravity.options, [
    { value: '', label: 'AntiGravity 默认模型' },
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { value: 'gemini-4-carbon-low', label: 'gemini-4-carbon-low' },
    { value: 'gemini-4-hydrogen-low', label: 'gemini-4-hydrogen-low' }
  ])
  assert.deepEqual(payload.claude.options, [
    { value: '', label: 'Claude Code 默认模型' },
    { value: 'sonnet', label: 'Sonnet' }
  ])
})

test('a credential outside the model list is still dropped', async () => {
  const handler = createExternalCliDiscoveryRoute({
    discover: async () => ({
      claude: {
        installed: true,
        options: [{ value: 'sonnet', label: 'Sonnet' }],
        current: { env: { ANTHROPIC_AUTH_TOKEN: CANARY } },
        token: CANARY,
        problems: ['config-invalid']
      },
      antigravity: { installed: true, options: [{ value: 'gemini-4-neon-high' }], env: { AGY_TOKEN: CANARY } },
      extra: CANARY
    })
  })
  const get = fakeResponse()
  await handler({ method: 'GET' }, get.res)
  assert.equal(get.state.body.includes(CANARY), false)
  const payload = JSON.parse(get.state.body)
  assert.deepEqual(Object.keys(payload), ['claude', 'antigravity'])
  assert.deepEqual(payload.claude.current, { model: '', envModel: '', aliases: { sonnet: '', opus: '', haiku: '' } })
  assert.equal('env' in payload.antigravity, false)
})

test('a failing discovery still answers a well-formed payload', async () => {
  const handler = createExternalCliDiscoveryRoute({
    discover: async () => { throw new Error('exploded: ' + CANARY) }
  })
  const get = fakeResponse()
  await handler({ method: 'GET' }, get.res)
  assert.equal(get.state.status, 200)
  assert.equal(get.state.body.includes(CANARY), false)
  const payload = JSON.parse(get.state.body)
  assert.deepEqual(payload.claude.problems, ['discovery-failed'])
  assert.deepEqual(payload.antigravity.problems, ['discovery-failed'])
})

test('the anti-gravity channel carries the family and depth view of the same model list', () => {
  const projected = projectExternalCliDiscovery({
    antigravity: {
      installed: true,
      options: [
        { value: '', label: 'AntiGravity 默认模型' },
        { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
        { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' }
      ],
      current: { model: '' },
      problems: []
    }
  })
  assert.deepEqual(projected.antigravity.families, [
    {
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      defaultModelId: '',
      tiers: [
        { id: 'low', label: 'Low', value: 'gemini-4-neon-low' },
        { id: 'high', label: 'High', value: 'gemini-4-neon-high' }
      ]
    },
    {
      id: 'gemini-pro-orchestrator',
      label: 'Orchestrator (Carbon)',
      defaultModelId: 'gemini-pro-orchestrator',
      tiers: []
    }
  ])
  // Only the four whitelisted channel fields plus this derived view survive.
  assert.deepEqual(Object.keys(projected.antigravity).sort(), ['current', 'families', 'installed', 'options', 'problems'])
  assert.equal('families' in projected.claude, false)
})

test('the family view is derived from the projected model list, never from extra fields', () => {
  const projected = projectExternalCliDiscovery({
    antigravity: {
      installed: true,
      options: [{ value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
      families: [{ id: 'injected', label: CANARY, tiers: [] }],
      problems: []
    }
  })
  assert.deepEqual(projected.antigravity.families.map((family) => family.id), ['gemini-4-neon-high'])
  assert.equal(JSON.stringify(projected).includes(CANARY), false)
})
