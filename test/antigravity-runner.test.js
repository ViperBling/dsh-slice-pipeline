import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { createAntiGravityRunner } from '../lib/antigravity-cli.js'

// The runner never starts the real CLI here: every case drives a stand-in ACP
// server that speaks the same newline-delimited JSON-RPC, so the permission
// callback, the framing, the timeouts, the config-option sequencing and the
// schema check are exercised without a real agent task.

const SERVER_SOURCE = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_ACP_MODE || 'happy'
const logPath = process.env.FAKE_ACP_LOG
const log = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\\n') }
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } })
const update = (payload) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-1', update: payload } })

log({ kind: 'argv', argv: process.argv.slice(2), cwd: process.cwd() })

// The real session publishes three separate select options: the base model, the
// reasoning depth and the read-only mode that must never be written.
const MODELS = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-pro-orchestrator']
const THOUGHTS = mode === 'three-levels' ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh']
let currentModel = mode === 'native-default' ? 'gemini-4-neon' : 'gemini-4-carbon'
let currentThought = mode === 'native-default' ? 'high' : 'medium'

const selectOf = (id, category, values, current) => ({
  id, name: id, type: 'select', category, currentValue: current,
  options: values.map((value) => ({ value, name: value }))
})

function configOptions() {
  const list = []
  if (mode !== 'no-model') list.push(selectOf('model', 'model', MODELS, currentModel))
  if (mode !== 'no-thought') list.push(selectOf('thought_level', 'thought_level', THOUGHTS, currentThought))
  list.push(selectOf('mode', 'mode', ['read-only', 'edit'], 'read-only'))
  return list
}

let pending = new Map()
let nextPermissionId = 900

function requestPermission(toolCall, options) {
  const id = nextPermissionId++
  return new Promise((resolve) => {
    pending.set(id, resolve)
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 'session-1', toolCall, options } })
  })
}

const allowOptions = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
]

// A remembered approval is offered first: it must never be the option chosen.
const optionsWithRemembered = [
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  ...allowOptions
]

const allowedBy = (decision) => decision?.outcome?.outcome === 'selected' && decision?.outcome?.optionId === 'allow-once'

async function askAndRecord(name, toolCall) {
  const decision = await requestPermission(toolCall, name === 'read' ? optionsWithRemembered : allowOptions)
  log({ kind: 'decision', tool: name, outcome: decision })
  return allowedBy(decision)
}

function emitResult(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  for (const chunk of [text.slice(0, 5), text.slice(5)]) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } })
  }
}

async function runPrompt(params) {
  log({ kind: 'prompt', prompt: params.prompt })
  if (mode === 'refusal') { reply(params.id, { stopReason: 'refusal' }); return }
  if (mode === 'exit-early') { process.exit(3) }
  if (mode === 'silent') return
  if (mode === 'hang') { setInterval(() => {}, 1000); return }
  if (mode === 'exit-after-receipt') {
    reply(params.id, { stopReason: 'end_turn' })
    setTimeout(() => process.exit(7), 5)
    return
  }
  if (mode === 'trailing-frame') {
    reply(params.id, { stopReason: 'end_turn' })
    process.stdout.write('{"jsonrpc":"2.0","id":999', () => process.exit(0))
    return
  }
  if (mode === 'many-tools') {
    for (let index = 0; index < 6; index += 1) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-' + index, title: 'Read a.md', kind: 'read', status: 'pending' })
    }
    setInterval(() => {}, 1000)
    return
  }
  if (mode === 'bad-json') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not json at all' } })
    reply(params.id, { stopReason: 'end_turn' })
    return
  }
  if (mode === 'command-refusal-only' || mode === 'write-refusal-only' || mode === 'mixed-refusal') {
    if (mode !== 'write-refusal-only') {
      await askAndRecord('shell-rm', { toolCallId: 'shell-rm', title: 'Remove files', kind: 'execute', rawInput: { command: 'rm -rf .' } })
    }
    if (mode !== 'command-refusal-only') {
      await askAndRecord('write', { toolCallId: 'write-1', title: 'Write b.md', kind: 'edit', rawInput: { file_path: 'b.md', content: 'x' } })
    }
    // No structured result: the run ends with prose only.
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I could not finish that task.' } })
    reply(params.id, { stopReason: 'end_turn' })
    return
  }
  if (mode === 'refuse-then-result') {
    await askAndRecord('shell-chain', { toolCallId: 'shell-chain', title: 'Run chain', kind: 'execute', rawInput: { command: 'git status && rm -rf .' } })
    // Prose that itself contains an unbalanced brace and a fenced block: a
    // result extractor that only took the first block or the first brace would
    // lose the real answer below.
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The shell call was refused { not json. Example:\\n\\n\\u0060\\u0060\\u0060json\\n{ "note": "example only" }\\n\\u0060\\u0060\\u0060\\n' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 'read-2', title: 'Read a.md', kind: 'read', status: 'pending' })
    await askAndRecord('read-late', { toolCallId: 'read-2', title: 'Read a.md', kind: 'read', rawInput: { file_path: 'a.md' } })
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-2', status: 'completed' })
    emitResult({ verdict: 'pass', findings: [] })
    reply(params.id, { stopReason: 'end_turn' })
    return
  }
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先读一下实现' } })
  // The read is allowed, but only through the one-shot option: a remembered
  // approval was offered first and must not be the one selected.
  const readAllowed = await askAndRecord('read', {
    toolCallId: 'read-1', title: 'Read a.md', kind: 'read', rawInput: { file_path: 'a.md' }
  })
  if (readAllowed) {
    let text = ''
    try { text = readFileSync('a.md', 'utf8') } catch { text = '(missing)' }
    log({ kind: 'executed', tool: 'read', bytes: text.length })
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed' })
  }
  const writeAllowed = await askAndRecord('write', {
    toolCallId: 'write-1', title: 'Write b.md', kind: 'edit', rawInput: { file_path: 'b.md', content: 'x' }
  })
  if (writeAllowed) {
    writeFileSync('b.md', 'written by stand-in')
    log({ kind: 'executed', tool: 'write' })
  } else {
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'write-1', status: 'failed' })
  }
  // A proven read-only command is allowed through the same one-shot option. The
  // permission request itself omits rawInput, so the runner must link it to the
  // structured command published by the earlier tool_call with the same id.
  update({
    sessionUpdate: 'tool_call', toolCallId: 'shell-1', title: 'Run git status',
    kind: 'execute', status: 'pending', rawInput: { command: 'git status --porcelain' }
  })
  await askAndRecord('shell-status', {
    id: 'shell-1', title: 'Run git status', kind: 'execute'
  })
  await askAndRecord('read-with-command', {
    toolCallId: 'shell-3', title: 'Read through a shell', kind: 'read', rawInput: { command: 'cat a.md' }
  })
  await askAndRecord('shell-chain', {
    toolCallId: 'shell-2', title: 'Run chain', kind: 'execute', rawInput: { command: 'git status && rm -rf .' }
  })
  emitResult(mode === 'invalid-schema' ? { verdict: 42 } : { verdict: 'pass', findings: [] })
  update({ sessionUpdate: 'usage_update', used: 120, size: 200000, cost: { amount: 0.0123, currency: 'USD' } })
  reply(params.id, { stopReason: 'end_turn', usage: { totalTokens: 130, inputTokens: 100, outputTokens: 30 } })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const text = line.trim()
  if (text === '') return
  let message
  try { message = JSON.parse(text) } catch { return }
  if (message.id !== undefined && message.result !== undefined) {
    const resolve = pending.get(message.id)
    if (resolve) { pending.delete(message.id); resolve(message.result) }
    return
  }
  if (message.id !== undefined && message.error !== undefined) {
    const resolve = pending.get(message.id)
    if (resolve) { pending.delete(message.id); resolve({ error: message.error }) }
    return
  }
  if (message.method === 'initialize') {
    log({ kind: 'method', method: 'initialize' })
    reply(message.id, { protocolVersion: 1, agentCapabilities: {} })
    return
  }
  if (message.method === 'session/new') {
    log({ kind: 'sessionNew', cwd: message.params?.cwd, mcpServers: message.params?.mcpServers })
    if (mode === 'exit-early') { process.exit(3) }
    reply(message.id, { sessionId: 'session-1', configOptions: configOptions() })
    return
  }
  if (message.method === 'session/set_config_option') {
    const configId = message.params?.configId
    const value = message.params?.value
    log({ kind: 'setConfig', configId, value })
    if (configId === 'mode') { fail(message.id, 'the mode option must never be written'); return }
    if (configId === 'model') {
      if (mode === 'model-not-applied') { reply(message.id, { configOptions: configOptions() }); return }
      if (mode === 'config-receipt-missing') { reply(message.id, {}); return }
      currentModel = String(value)
      reply(message.id, { configOptions: configOptions() })
      return
    }
    if (configId === 'thought_level') {
      if (mode === 'thought-receipt-missing') { reply(message.id, {}); return }
      // A receipt that only echoes another *allowed* value is not an applied one.
      currentThought = mode === 'thought-not-applied' ? 'high' : String(value)
      if (mode === 'model-drift') currentModel = 'gemini-4-carbon'
      reply(message.id, { configOptions: configOptions() })
      return
    }
    fail(message.id, 'unknown config option: ' + configId)
    return
  }
  if (message.method === 'session/cancel') {
    log({ kind: 'cancel' })
    return
  }
  if (message.method === 'session/prompt') {
    runPrompt({ id: message.id, prompt: message.params?.prompt }).catch((error) => fail(message.id, String(error)))
    return
  }
  if (message.id !== undefined) fail(message.id, 'unknown method: ' + message.method)
})
`

const SANDBOX = await (async () => {
  const root = await mkdtemp(join(tmpdir(), 'anti-gravity-runner-'))
  const serverPath = join(root, 'stand-in-acp.mjs')
  await writeFile(serverPath, SERVER_SOURCE, 'utf8')
  return { root, serverPath }
})()

test.after(() => rm(SANDBOX.root, { recursive: true, force: true }))

/** Fresh cwd + outDir pair; the result directory is always outside the cwd. */
async function workspace(name) {
  const root = await mkdtemp(join(tmpdir(), 'anti-gravity-case-'))
  const cwd = join(root, 'repo')
  const outDir = join(root, 'out')
  await mkdir(cwd, { recursive: true })
  await mkdir(outDir, { recursive: true })
  await writeFile(join(cwd, 'a.md'), '# read me\n', 'utf8')
  return { root, cwd, outDir, logPath: join(root, 'stand-in.log'), name }
}

async function readLog(path) {
  try {
    const text = await readFile(path, 'utf8')
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/** Every path and byte of a directory tree, to prove nothing changed. */
async function fingerprint(dir) {
  const entries = []
  const walk = async (current) => {
    for (const name of (await readdir(current)).sort()) {
      const path = join(current, name)
      const info = await stat(path)
      if (info.isDirectory()) {
        entries.push(name + '/')
        await walk(path)
        continue
      }
      entries.push(name + ':' + createHash('sha256').update(await readFile(path)).digest('hex'))
    }
  }
  await walk(dir)
  return entries.join('|')
}

function runnerFor(work, mode, overrides = {}) {
  const spawnProcess = (binary, args, options) => spawn(
    process.execPath,
    [SANDBOX.serverPath, ...args],
    { ...options, env: { ...process.env, FAKE_ACP_MODE: mode, FAKE_ACP_LOG: work.logPath } }
  )
  return createAntiGravityRunner({ resolveBinary: () => 'agy-stand-in', spawnProcess, ...overrides })
}

const SCHEMA = {
  type: 'object',
  properties: { verdict: { type: 'string' }, findings: { type: 'array' } },
  required: ['verdict'],
  additionalProperties: true
}

/** The config writes one run made, as `[configId, value]` pairs. */
async function setConfigOf(work) {
  const log = await readLog(work.logPath)
  return log.filter((entry) => entry.kind === 'setConfig').map((entry) => [entry.configId, entry.value])
}

test('a run streams unified events, keeps the task text intact and returns the validated result', async () => {
  const work = await workspace('happy')
  try {
    const before = await fingerprint(work.cwd)
    const events = []
    const prompt = 'RAW TASK TEXT\n第二行原样保留'
    const runner = runnerFor(work, 'happy')
    const result = await runner({
      prompt, schema: SCHEMA, cwd: work.cwd,
      model: 'gemini-4-neon-high', showThinking: true,
      timeoutMs: 20000, firstResponseTimeoutMs: 10000,
      onEvent: (event) => events.push(event)
    })
    assert.deepEqual(result.structuredOutput, { verdict: 'pass', findings: [] })
    assert.equal(result.resultText, JSON.stringify({ verdict: 'pass', findings: [] }, null, 2))
    assert.equal(result.model, 'gemini-4-neon')
    assert.equal(result.thoughtLevel, 'high')
    assert.equal(result.configuredModel, 'gemini-4-neon-high')
    assert.equal(result.configuredEffort, null)
    assert.deepEqual(result.usage, { totalTokens: 130, inputTokens: 100, outputTokens: 30 })
    assert.equal(result.costUsd, 0.0123)
    assert.equal(result.modelUsage, null)
    assert.ok(result.durationMs >= 0)

    const kinds = events.map((event) => event.t)
    for (const kind of ['thinking', 'tool', 'text', 'phase', 'done']) assert.ok(kinds.includes(kind), kind)
    assert.equal(events.find((event) => event.t === 'done').structured.verdict, 'pass')
    // Both the phase event and the panel row carry the CLI that really ran.
    const phase = events.find((event) => event.t === 'phase')
    assert.equal(phase.cli, 'antigravity')
    assert.equal(phase.model, 'gemini-4-neon')
    assert.equal(phase.thoughtLevel, 'high')

    // The task text reaches the agent unchanged, and the schema travels with it.
    const log = await readLog(work.logPath)
    const sent = log.find((entry) => entry.kind === 'prompt')
    assert.ok(sent.prompt[0].text.startsWith(prompt), 'raw task text stays at the front')
    assert.ok(sent.prompt[0].text.includes('"verdict"'), 'the schema is part of the added requirement')
    assert.equal(sent.prompt[0].type, 'text')
    const argv = log.find((entry) => entry.kind === 'argv')
    assert.deepEqual(argv.argv, ['acp', '--stdio'], 'only the documented non-interactive arguments')
    assert.equal(log.find((entry) => entry.kind === 'sessionNew').cwd, work.cwd)

    // Read-only is decided before the tool runs, and the stand-in honours it.
    const decisions = log.filter((entry) => entry.kind === 'decision')
    const decisionFor = (tool) => decisions.find((entry) => entry.tool === tool).outcome?.outcome || {}
    assert.equal(decisionFor('read').outcome, 'selected')
    assert.equal(decisionFor('read').optionId, 'allow-once')
    assert.equal(decisionFor('write').optionId, 'reject-once')
    // A proven read-only command is allowed once; chaining and a read that
    // carries a command are still refused.
    assert.equal(decisionFor('shell-status').optionId, 'allow-once')
    assert.equal(decisionFor('shell-chain').optionId, 'reject-once')
    assert.equal(decisionFor('read-with-command').optionId, 'reject-once')
    assert.equal(log.some((entry) => entry.kind === 'executed' && entry.tool === 'write'), false)
    assert.equal(await fingerprint(work.cwd), before, 'the workspace is untouched')
    // The read-only `mode` option of the session is never written.
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-neon'], ['thought_level', 'high']])
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('the session keeps its native model and depth when nothing is configured', async () => {
  const work = await workspace('native-default')
  try {
    const events = []
    const runner = runnerFor(work, 'native-default')
    const result = await runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000, onEvent: (event) => events.push(event)
    })
    assert.equal(result.model, 'gemini-4-neon')
    assert.equal(result.thoughtLevel, 'high')
    assert.equal(result.configuredModel, null)
    assert.equal(result.configuredEffort, null)
    assert.deepEqual(await setConfigOf(work), [], 'nothing was written')
    const phase = events.find((event) => event.t === 'phase')
    assert.equal(phase.model, 'gemini-4-neon')
    assert.equal(phase.thoughtLevel, 'high')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a model without a depth suffix sets only the model and never invents an id', async () => {
  for (const model of ['gemini-4-carbon', 'gemini-pro-orchestrator']) {
    const work = await workspace('model-only-' + model)
    try {
      const runner = runnerFor(work, 'happy')
      const result = await runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model, timeoutMs: 20000 })
      assert.equal(result.model, model)
      assert.equal(result.configuredModel, model)
      assert.equal(result.thoughtLevel, 'medium', 'the session depth is reported as it is')
      assert.deepEqual(await setConfigOf(work), [['model', model]], 'no thought level was written')
    } finally {
      await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
    }
  }
})

test('a full model id is split into the base model and the depth, in that order', async () => {
  const work = await workspace('model-suffix')
  try {
    const events = []
    const runner = runnerFor(work, 'happy')
    const result = await runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-xhigh', timeoutMs: 20000,
      onEvent: (event) => events.push(event)
    })
    assert.equal(result.model, 'gemini-4-neon')
    assert.equal(result.thoughtLevel, 'xhigh')
    assert.equal(result.configuredModel, 'gemini-4-neon-xhigh')
    assert.equal(result.configuredEffort, null)
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']])
    const phase = events.find((event) => event.t === 'phase')
    assert.equal(phase.model, 'gemini-4-neon')
    assert.equal(phase.thoughtLevel, 'xhigh')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('an explicit effort sets the depth even without a model or a suffix', async () => {
  const work = await workspace('effort-only')
  try {
    const runner = runnerFor(work, 'happy')
    const result = await runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, effort: 'xhigh', timeoutMs: 20000 })
    assert.equal(result.model, 'gemini-4-carbon')
    assert.equal(result.thoughtLevel, 'xhigh')
    assert.equal(result.configuredModel, null)
    assert.equal(result.configuredEffort, 'xhigh')
    assert.deepEqual(await setConfigOf(work), [['thought_level', 'xhigh']])
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a base model plus a global depth ends with both confirmed by the session', async () => {
  const work = await workspace('base-model-effort')
  try {
    const events = []
    const runner = runnerFor(work, 'happy')
    const result = await runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon', effort: 'xhigh', timeoutMs: 20000,
      onEvent: (event) => events.push(event)
    })
    assert.equal(result.model, 'gemini-4-neon')
    assert.equal(result.thoughtLevel, 'xhigh')
    assert.equal(result.configuredModel, 'gemini-4-neon')
    assert.equal(result.configuredEffort, 'xhigh')
    // The base model is written first and the depth second, and the session's
    // read-only mode is never touched.
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']])
    const phase = events.find((event) => event.t === 'phase')
    assert.equal(phase.model, 'gemini-4-neon')
    assert.equal(phase.thoughtLevel, 'xhigh')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('an explicit effort sets the depth for a model that carries no suffix', async () => {
  const work = await workspace('carbon-effort')
  try {
    const runner = runnerFor(work, 'happy')
    const result = await runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-carbon', effort: 'medium', timeoutMs: 20000
    })
    assert.equal(result.model, 'gemini-4-carbon')
    assert.equal(result.thoughtLevel, 'medium')
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-carbon'], ['thought_level', 'medium']])
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('an explicit effort overrides a model suffix and reports the overridden suffix', async () => {
  const work = await workspace('effort-override')
  try {
    const runner = runnerFor(work, 'happy')
    const result = await runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-low', effort: 'xhigh', timeoutMs: 20000
    })
    assert.equal(result.model, 'gemini-4-neon')
    assert.equal(result.thoughtLevel, 'xhigh')
    assert.equal(result.configuredModel, 'gemini-4-neon-low')
    assert.equal(result.configuredEffort, 'xhigh')
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']])
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a depth the ACP surface does not support is refused before any process starts', async () => {
  for (const effort of ['max', 'ultra']) {
    const work = await workspace('effort-' + effort)
    try {
      let spawned = 0
      const runner = createAntiGravityRunner({
        resolveBinary: () => 'agy-stand-in',
        spawnProcess: () => { spawned += 1; throw new Error('must not spawn') }
      })
      await assert.rejects(
        () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, effort, timeoutMs: 15000 }),
        /不会自动降档/
      )
      assert.equal(spawned, 0, 'the refusal happens before the CLI is started')
    } finally {
      await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
    }
  }
})

test('a model whose suffix is an unsupported depth is refused and never downgraded', async () => {
  const work = await workspace('model-max')
  try {
    const runner = runnerFor(work, 'happy')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-max', timeoutMs: 15000 }),
      /不支持模型“gemini-4-neon-max”要求的推理档位“max”/
    )
    assert.deepEqual(await setConfigOf(work), [], 'nothing was written')
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a depth the session does not publish is refused without falling back', async () => {
  const work = await workspace('three-levels')
  try {
    const runner = runnerFor(work, 'three-levels')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-xhigh', timeoutMs: 15000 }),
      /不支持推理档位“xhigh”/
    )
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-neon']], 'the model was set, the depth was not downgraded')
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a session with no thought_level selector only fails when a depth is requested', async () => {
  const work = await workspace('no-thought')
  try {
    const runner = runnerFor(work, 'no-thought')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-high', timeoutMs: 15000 }),
      /没有公布 thought_level 选择项/
    )
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')

    const plain = await runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-carbon', timeoutMs: 20000 })
    assert.equal(plain.model, 'gemini-4-carbon')
    assert.equal(plain.thoughtLevel, null)
    assert.deepEqual(await setConfigOf(work), [['model', 'gemini-4-neon'], ['model', 'gemini-4-carbon']])
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a receipt that does not confirm the model stops the run before the task', async () => {
  const work = await workspace('model-not-applied')
  try {
    const runner = runnerFor(work, 'model-not-applied')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon', timeoutMs: 15000 }),
      /没有把模型切换到/
    )
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a receipt that only echoes another allowed depth stops the run', async () => {
  const work = await workspace('thought-not-applied')
  try {
    const runner = runnerFor(work, 'thought-not-applied')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, effort: 'xhigh', timeoutMs: 15000 }),
      /没有把推理档位切换到“xhigh”/
    )
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a config receipt without configOptions stops the run', async () => {
  const work = await workspace('receipt-missing')
  try {
    const runner = runnerFor(work, 'config-receipt-missing')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon', timeoutMs: 15000 }),
      /没有把模型切换到/
    )
    const thoughtWork = await workspace('thought-receipt-missing')
    try {
      const thoughtRunner = runnerFor(thoughtWork, 'thought-receipt-missing')
      await assert.rejects(
        () => thoughtRunner({ prompt: 'P', schema: SCHEMA, cwd: thoughtWork.cwd, effort: 'xhigh', timeoutMs: 15000 }),
        /回执缺少 configOptions/
      )
      const log = await readLog(thoughtWork.logPath)
      assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
    } finally {
      await rm(thoughtWork.root, { recursive: true, force: true })
    }
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a model that drifts while the depth is applied stops the run', async () => {
  const work = await workspace('model-drift')
  try {
    const runner = runnerFor(work, 'model-drift')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-xhigh', timeoutMs: 15000 }),
      /没有把模型切换到“gemini-4-neon”/
    )
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a model the session did not advertise fails before the task runs', async () => {
  const work = await workspace('no-model')
  try {
    const runner = runnerFor(work, 'no-model')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-high', timeoutMs: 15000 }),
      /没有公布模型选择项/
    )
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a refusal early in the turn still leaves the final structured result readable', async () => {
  const work = await workspace('refuse-then-result')
  try {
    const runner = runnerFor(work, 'refuse-then-result')
    const result = await runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 })
    assert.deepEqual(result.structuredOutput, { verdict: 'pass', findings: [] })
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), true)
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a command-only refusal is reported as a refused read-only command, never as a write', async () => {
  const work = await workspace('command-refusal')
  try {
    const runner = runnerFor(work, 'command-refusal-only')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      (error) => {
        assert.match(error.message, /只读命令被拒绝/)
        assert.match(error.message, /execute:disallowed-command/)
        assert.equal(error.message.includes('写入'), false, 'a command refusal is never called a write attempt')
        return true
      }
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a write-only refusal is reported as a refused write attempt', async () => {
  const work = await workspace('write-refusal')
  try {
    const runner = runnerFor(work, 'write-refusal-only')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      (error) => {
        assert.match(error.message, /写入尝试被拒绝/)
        assert.match(error.message, /kind-edit/)
        return true
      }
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a mixed refusal lists every category with its own count', async () => {
  const work = await workspace('mixed-refusal')
  try {
    const runner = runnerFor(work, 'mixed-refusal')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      (error) => {
        assert.match(error.message, /写入类工具拒绝 1 次/)
        assert.match(error.message, /只读命令拒绝 1 次/)
        return true
      }
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a denied tool event carries its denial category and message', async () => {
  const work = await workspace('denial-events')
  try {
    const events = []
    const runner = runnerFor(work, 'mixed-refusal')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000, onEvent: (event) => events.push(event) })
    )
    const denied = events.filter((event) => event.t === 'tool' && event.ok === false)
    assert.ok(denied.length >= 2, JSON.stringify(denied))
    assert.equal(denied.some((event) => event.denialCategory === 'command'), true)
    assert.equal(denied.some((event) => event.denialCategory === 'write'), true)
    assert.equal(denied.every((event) => typeof event.denialMessage === 'string' && event.denialMessage !== ''), true)
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a result that does not match the caller schema fails with the schema path only', async () => {
  const work = await workspace('invalid-schema')
  try {
    const runner = runnerFor(work, 'invalid-schema')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 15000 }),
      (error) => {
        assert.match(error.message, /不符合调用方 schema/)
        assert.match(error.message, /verdict/)
        assert.equal(error.message.includes('42'), false, 'the offending value is not echoed')
        return true
      }
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('text that is not a JSON object fails instead of being accepted', async () => {
  const work = await workspace('bad-json')
  try {
    const runner = runnerFor(work, 'bad-json')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 15000 }),
      /没有返回可解析的 JSON 结果/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a refusal stop reason is a failure, not a result', async () => {
  const work = await workspace('refusal')
  try {
    const runner = runnerFor(work, 'refusal')
    await assert.rejects(() => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 15000 }), /refusal/)
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a process that exits before answering fails the run', async () => {
  const work = await workspace('exit-early')
  try {
    const runner = runnerFor(work, 'exit-early')
    await assert.rejects(() => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 15000 }), /AntiGravity/)
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('the overall timeout ends the process tree and reports the timeout', async () => {
  const work = await workspace('hang')
  try {
    const runner = runnerFor(work, 'hang')
    const started = Date.now()
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 1200, firstResponseTimeoutMs: 60000 }),
      /执行超时/
    )
    assert.ok(Date.now() - started < 15000)
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'cancel'), true, 'the session was cancelled before the kill')
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a first response that never arrives is reported as such', async () => {
  const work = await workspace('silent')
  try {
    const runner = runnerFor(work, 'silent')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 30000, firstResponseTimeoutMs: 1200 }),
      /没有返回首个内容响应/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a cancelled caller stops the run and the error says so', async () => {
  const work = await workspace('hang')
  try {
    const runner = runnerFor(work, 'hang')
    const controller = new AbortController()
    const running = runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 30000,
      firstResponseTimeoutMs: 30000, signal: controller.signal
    })
    setTimeout(() => controller.abort(), 200)
    await assert.rejects(() => running, /执行被取消/)
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('more tool calls than maxTurns stops the run', async () => {
  const work = await workspace('many-tools')
  try {
    const runner = runnerFor(work, 'many-tools')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, maxTurns: 2, timeoutMs: 20000 }),
      /工具调用超过 2 次/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('an unsupported caller schema is rejected before any process starts', async () => {
  const work = await workspace('schema-compile')
  try {
    let spawned = 0
    const runner = createAntiGravityRunner({
      resolveBinary: () => 'agy-stand-in',
      spawnProcess: () => { spawned += 1; throw new Error('must not spawn') }
    })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: { type: 'definitely-not-a-json-schema-type' }, cwd: work.cwd }),
      /schema/
    )
    assert.equal(spawned, 0)
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a failing exit status after a good receipt is still a failure', async () => {
  const work = await workspace('exit-after-receipt')
  try {
    const runner = runnerFor(work, 'exit-after-receipt')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      /异常退出（exit code 7）/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a half-written frame at the end of the stream is a failure', async () => {
  const work = await workspace('trailing-frame')
  try {
    const runner = runnerFor(work, 'trailing-frame')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      /协议错误：trailing-frame/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('an asynchronous stdin error fails this task instead of escaping to the host', async () => {
  const work = await workspace('stdin-error')
  const uncaught = []
  const onUncaught = (error) => uncaught.push(error)
  process.on('uncaughtException', onUncaught)
  try {
    const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} })
    const fakeChild = new EventEmitter()
    fakeChild.pid = 4242
    fakeChild.exitCode = null
    fakeChild.signalCode = null
    fakeChild.stdout = stream()
    fakeChild.stderr = stream()
    fakeChild.stdin = Object.assign(stream(), {
      destroyed: false,
      write() {
        setImmediate(() => this.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })))
        return true
      }
    })
    fakeChild.kill = () => {}
    const runner = createAntiGravityRunner({
      resolveBinary: () => 'agy-stand-in',
      spawnProcess: () => fakeChild,
      terminateTree: async () => ({ cleaned: true, reason: 'test-terminator' })
    })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 5000 }),
      /协议错误：stdin-EPIPE/
    )
    assert.deepEqual(uncaught, [], 'the write error never escapes to the host')
  } finally {
    process.off('uncaughtException', onUncaught)
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('an unconfirmed process-tree stop keeps the run from reporting success', async () => {
  const work = await workspace('no-cleanup')
  try {
    let spawned = null
    const runner = createAntiGravityRunner({
      resolveBinary: () => 'agy-stand-in',
      spawnProcess: (binary, args, options) => {
        spawned = spawn(
          process.execPath,
          [SANDBOX.serverPath, ...args],
          { ...options, env: { ...process.env, FAKE_ACP_MODE: 'happy', FAKE_ACP_LOG: work.logPath } }
        )
        return spawned
      },
      terminateTree: async () => ({ cleaned: false, reason: 'terminate-command-failed' })
    })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      /无法确认进程已退出（terminate-command-failed）/
    )
    // The injected terminator deliberately fails, so the test owns the cleanup.
    if (spawned !== null) {
      spawned.kill('SIGKILL')
      await new Promise((resolveExit) => spawned.once('exit', resolveExit))
    }
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a missing CLI is a failure, not a silent switch to another executor', async () => {
  const work = await workspace('missing')
  try {
    const runner = createAntiGravityRunner({ resolveBinary: () => null })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd }),
      /未找到 AntiGravity CLI/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

/**
 * Fake ACP process: answers the handshake and lets the case decide how the turn
 * ends. `promptReply` receives `{ send, child, out }`.
 */
function fakeAcpChild(promptReply) {
  const child = new EventEmitter()
  child.pid = 4343
  child.exitCode = null
  child.signalCode = null
  const out = Object.assign(new EventEmitter(), { setEncoding() {} })
  const err = Object.assign(new EventEmitter(), { setEncoding() {} })
  child.stdout = out
  child.stderr = err
  child.kill = () => {}
  const send = (message) => out.emit('data', JSON.stringify(message) + '\n')
  let buffer = ''
  child.stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    write(text) {
      buffer += String(text)
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.method === 'initialize') {
          send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })
        } else if (message.method === 'session/new') {
          send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-1', configOptions: [] } })
        } else if (message.method === 'session/prompt') {
          promptReply({ send, child, out, id: message.id })
        }
      }
      return true
    }
  })
  return child
}

const TURN_END = (send, id) => {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"pass"}' } } } })
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
}

test('an exit whose output never ends is not accepted as a clean run', async () => {
  const work = await workspace('open-stdout')
  try {
    const child = fakeAcpChild(({ send, child: proc, id }) => {
      TURN_END(send, id)
      // The direct process exits but its output pipe stays open, exactly like a
      // descendant still holding it: the tree was not confirmed.
      setTimeout(() => proc.emit('exit', 0), 10)
    })
    const runner = createAntiGravityRunner({
      resolveBinary: () => 'agy-stand-in',
      spawnProcess: () => child,
      terminateTree: async () => ({ cleaned: false, reason: 'process-already-exited' })
    })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      /无法确认进程已退出（process-already-exited）/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})

test('a non-zero exit that arrives while the run winds down still fails it', async () => {
  const work = await workspace('late-exit')
  try {
    const child = fakeAcpChild(({ send, child: proc, out, id }) => {
      TURN_END(send, id)
      setTimeout(() => {
        proc.emit('exit', 7)
        out.emit('end')
      }, 200)
    })
    const runner = createAntiGravityRunner({
      resolveBinary: () => 'agy-stand-in',
      spawnProcess: () => child,
      terminateTree: async () => ({ cleaned: true, reason: 'test-terminator' })
    })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 }),
      /异常退出（exit code 7）/
    )
  } finally {
    await rm(work.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  }
})
