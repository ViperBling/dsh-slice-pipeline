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
// callback, the framing, the timeouts and the schema check are exercised
// without a real agent task.

const SERVER_SOURCE = `
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_ACP_MODE || 'happy'
const logPath = process.env.FAKE_ACP_LOG
const log = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\\n') }
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } })
const update = (payload) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-1', update: payload } })

log({ kind: 'argv', argv: process.argv.slice(2), cwd: process.cwd() })

const modelOption = (withModel) => (withModel
  ? [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'gemini-4-neon-low',
      options: [{ value: 'gemini-4-neon-low', name: 'Neon Low' }, { value: 'gemini-4-neon-high', name: 'Neon High' }] }]
  : [])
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
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先读一下实现' } })
  const readDecision = await requestPermission(
    { toolCallId: 'read-1', title: 'Read a.md', kind: 'read', rawInput: { file_path: 'a.md' } }, optionsWithRemembered)
  log({ kind: 'decision', tool: 'read', outcome: readDecision })
  const readAllowed = readDecision?.outcome?.outcome === 'selected' && readDecision?.outcome?.optionId === 'allow-once'
  if (readAllowed) {
    let text = ''
    try { text = readFileSync('a.md', 'utf8') } catch { text = '(missing)' }
    log({ kind: 'executed', tool: 'read', bytes: text.length })
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed' })
  }

  const writeDecision = await requestPermission(
    { toolCallId: 'write-1', title: 'Write b.md', kind: 'edit', rawInput: { file_path: 'b.md', content: 'x' } }, allowOptions)
  log({ kind: 'decision', tool: 'write', outcome: writeDecision })
  const writeAllowed = writeDecision?.outcome?.outcome === 'selected' && writeDecision?.outcome?.optionId === 'allow-once'
  if (writeAllowed) {
    writeFileSync('b.md', 'written by stand-in')
    log({ kind: 'executed', tool: 'write' })
  } else {
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'write-1', status: 'failed' })
  }

  const shellDecision = await requestPermission(
    { toolCallId: 'shell-1', title: 'Run git status', kind: 'execute', rawInput: { command: 'git status --porcelain' } }, allowOptions)
  log({ kind: 'decision', tool: 'shell-status', outcome: shellDecision })

  const disguisedDecision = await requestPermission(
    { toolCallId: 'shell-3', title: 'Read through a shell', kind: 'read', rawInput: { command: 'cat a.md' } }, allowOptions)
  log({ kind: 'decision', tool: 'read-with-command', outcome: disguisedDecision })

  const chainDecision = await requestPermission(
    { toolCallId: 'shell-2', title: 'Run chain', kind: 'execute', rawInput: { command: 'git status && rm -rf .' } }, allowOptions)
  log({ kind: 'decision', tool: 'shell-chain', outcome: chainDecision })

  const payload = mode === 'invalid-schema'
    ? { verdict: 42 }
    : mode === 'bad-json' ? 'not json at all' : { verdict: 'pass', findings: [] }
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  for (const chunk of [text.slice(0, 5), text.slice(5)]) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } })
  }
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
    const withModel = mode !== 'no-model'
    const options = modelOption(withModel).map((option) => (
      mode === 'native-default' ? { ...option, currentValue: 'gemini-4-neon-high' } : option
    ))
    reply(message.id, { sessionId: 'session-1', configOptions: options })
    return
  }
  if (message.method === 'session/set_config_option') {
    log({ kind: 'setConfig', configId: message.params?.configId, value: message.params?.value })
    if (mode === 'model-not-applied') {
      reply(message.id, { configOptions: modelOption(true) })
      return
    }
    reply(message.id, { configOptions: modelOption(true).map((option) => ({ ...option, currentValue: message.params?.value })) })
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
    assert.equal(result.model, 'gemini-4-neon-high')
    assert.equal(result.configuredModel, 'gemini-4-neon-high')
    assert.deepEqual(result.usage, { totalTokens: 130, inputTokens: 100, outputTokens: 30 })
    assert.equal(result.costUsd, 0.0123)
    assert.equal(result.modelUsage, null)
    assert.ok(result.durationMs >= 0)

    const kinds = events.map((event) => event.t)
    for (const kind of ['thinking', 'tool', 'text', 'phase', 'done']) assert.ok(kinds.includes(kind), kind)
    assert.equal(events.find((event) => event.t === 'done').structured.verdict, 'pass')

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
    const decisionFor = (tool) => decisions.find((entry) => entry.tool === tool).outcome.outcome
    // A read is allowed, but only through the one-shot option: a remembered
    // approval was offered first and must not be the one selected.
    assert.equal(decisionFor('read').outcome, 'selected')
    assert.equal(decisionFor('read').optionId, 'allow-once')
    assert.equal(decisionFor('write').optionId, 'reject-once')
    // Shell is refused even for a plain status query, and a read that carries a
    // command is treated as the shell call it really is.
    assert.equal(decisionFor('shell-status').optionId, 'reject-once')
    assert.equal(decisionFor('shell-chain').optionId, 'reject-once')
    assert.equal(decisionFor('read-with-command').optionId, 'reject-once')
    assert.equal(log.some((entry) => entry.kind === 'executed' && entry.tool === 'write'), false)
    assert.equal(await fingerprint(work.cwd), before, 'the workspace is untouched')
  } finally {
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
  }
})

test('a refusal stop reason is a failure, not a result', async () => {
  const work = await workspace('refusal')
  try {
    const runner = runnerFor(work, 'refusal')
    await assert.rejects(() => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 15000 }), /refusal/)
  } finally {
    await rm(work.root, { recursive: true, force: true })
  }
})

test('a process that exits before answering fails the run', async () => {
  const work = await workspace('exit-early')
  try {
    const runner = runnerFor(work, 'exit-early')
    await assert.rejects(() => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 15000 }), /AntiGravity/)
  } finally {
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
  }
})

test('the reasoning depth travels in the model id: one model config, no thought level', async () => {
  const work = await workspace('model-only')
  try {
    const runner = runnerFor(work, 'happy')
    const result = await runner({
      prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-high', timeoutMs: 20000
    })
    assert.equal(result.model, 'gemini-4-neon-high')
    const log = await readLog(work.logPath)
    const setConfig = log.filter((entry) => entry.kind === 'setConfig')
    assert.deepEqual(setConfig.map((entry) => [entry.configId, entry.value]), [['model', 'gemini-4-neon-high']])
    assert.equal(setConfig.some((entry) => entry.configId === 'thought_level'), false)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), true)
  } finally {
    await rm(work.root, { recursive: true, force: true })
  }
})

test('an explicit effort is refused before any process starts', async () => {
  const work = await workspace('effort')
  try {
    let spawned = 0
    const runner = createAntiGravityRunner({
      resolveBinary: () => 'agy-stand-in',
      spawnProcess: () => { spawned += 1; throw new Error('must not spawn') }
    })
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, effort: 'high', timeoutMs: 15000 }),
      /由完整模型 id 决定/
    )
    assert.equal(spawned, 0, 'the refusal happens before the CLI is started')
  } finally {
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
  }
})

test('a model the session reports but does not apply stops the run before the task', async () => {
  const work = await workspace('model-not-applied')
  try {
    const runner = runnerFor(work, 'model-not-applied')
    await assert.rejects(
      () => runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, model: 'gemini-4-neon-high', timeoutMs: 15000 }),
      /没有把模型切换到/
    )
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'prompt'), false, 'the task never started')
  } finally {
    await rm(work.root, { recursive: true, force: true })
  }
})

test('an empty model does not write config and reports the session default', async () => {
  const work = await workspace('native-default')
  try {
    const runner = runnerFor(work, 'native-default')
    const result = await runner({ prompt: 'P', schema: SCHEMA, cwd: work.cwd, timeoutMs: 20000 })
    assert.equal(result.model, 'gemini-4-neon-high')
    assert.equal(result.configuredModel, null)
    const log = await readLog(work.logPath)
    assert.equal(log.some((entry) => entry.kind === 'setConfig'), false, 'no model config was written')
  } finally {
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
  }
})

test('an asynchronous stdin error fails this task instead of escaping to the host', async () => {
  const work = await workspace('stdin-error')
  const { EventEmitter } = await import('node:events')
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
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
    await rm(work.root, { recursive: true, force: true })
  }
})
