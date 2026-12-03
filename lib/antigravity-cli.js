/**
 * AntiGravity CLI (`agy`) adapter: executable discovery, redacted settings
 * status and the read-only model catalog.
 *
 * Everything below comes from the CLI's own output and the reference shipped
 * with it: the executable is `agy`, it keeps `settings.json` inside
 * `<home>/.gemini/antigravity-cli`, and `agy models` prints one
 * `<model id><TAB><display name>` line per model. The reference documents no
 * settings key that selects the default model, so this channel never claims a
 * native default model.
 */
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const ANTI_GRAVITY_MODEL_COMMAND = 'models'
export const ANTI_GRAVITY_MODEL_TIMEOUT_MS = 20000
export const ANTI_GRAVITY_MODEL_OUTPUT_BYTES = 512 * 1024
export const ANTI_GRAVITY_MODEL_LIMIT = 200
export const DEFAULT_ANTI_GRAVITY_MODEL_LABEL = 'AntiGravity 默认模型'

const CONFIG_DIR_SEGMENTS = ['.gemini', 'antigravity-cli']
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/
const ANTI_GRAVITY_MODEL_LABEL_MAX = 64
const MODEL_CLEANUP_WAIT_MS = 2000
const MODEL_TIMEOUT_FLOOR_MS = 100

/**
 * Platform-specific executable names; the Windows install ships `agy.exe`.
 * A `.cmd` / `.bat` shim is deliberately not accepted: starting one needs a
 * shell, and a shell cannot keep an install path as one command name and
 * cannot be relied on to end the shim's own children.
 */
function binaryNames() {
  return process.platform === 'win32' ? ['agy.exe'] : ['agy']
}

/** User home for a given environment, so tests never touch the real one. */
function homeOf(env) {
  return env.USERPROFILE || env.HOME || homedir()
}

/**
 * Absolute path of the CLI settings file. Never returned by a route.
 * @param env - environment-like object supplying the user home.
 */
export function resolveAntiGravityConfigPath(env = process.env) {
  return join(homeOf(env), ...CONFIG_DIR_SEGMENTS, 'settings.json')
}

/**
 * Read the settings file state without keeping or echoing its contents.
 * @param env - environment-like object supplying the user home.
 * @returns `ready`, `missing` or `invalid`; an unreadable file counts as invalid.
 */
export function readAntiGravitySettingsStatus(env = process.env) {
  let text
  try {
    text = readFileSync(resolveAntiGravityConfigPath(env), 'utf8')
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'invalid'
  }
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? 'ready' : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * A file this platform can actually run: a regular file that this very process
 * may execute. `X_OK` asks the OS, so a file whose execute bit belongs to some
 * other account does not count.
 */
function isRunnableFile(path) {
  if (!statSync(path).isFile()) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function candidateAntiGravityBinaries(env = process.env) {
  const separator = process.platform === 'win32' ? ';' : ':'
  const dirs = String(env.PATH || '').split(separator).filter(Boolean)
  return binaryNames().flatMap((name) => dirs.map((dir) => join(dir, name)))
}

/**
 * Find the CLI on `PATH`; no manual path setting exists by design.
 * @param env - environment-like object supplying `PATH`.
 * @returns the resolved executable path, or null when nothing was found.
 */
export function resolveAntiGravityBinary(env = process.env) {
  for (const candidate of candidateAntiGravityBinaries(env)) {
    try {
      if (existsSync(candidate) && isRunnableFile(candidate)) return resolve(candidate)
    } catch {
      // Ignore unreadable PATH entries and keep scanning.
    }
  }
  return null
}

/**
 * Sanitized display name for the settings page.
 * Control characters are dropped, and an empty or absurdly long value falls
 * back to the model id. Nothing is ever filled in from settings or the
 * environment: the only sources are the model line's own second column and the
 * id from the same line.
 * @param text - raw second column of a model line, or a dependency's label.
 * @param fallback - the model id of the same line.
 */
export function antiGravityModelLabel(text, fallback) {
  const cleaned = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  if (cleaned === '' || cleaned.length > ANTI_GRAVITY_MODEL_LABEL_MAX) return fallback
  return cleaned
}

/**
 * Parse the model list into `{ value, label }` pairs.
 * Columns are split on the raw tabs before anything is trimmed, so a row whose
 * first column is empty stays empty and cannot be promoted to a model id, and
 * later columns can never be folded into the display name. The first column is
 * the model id that gets saved and executed; the second column is only the
 * display name for the settings page. Diagnostic rows, duplicate ids and ids
 * outside the accepted alphabet are dropped, and a row without a usable second
 * column gets the id as its display name.
 * @param text - raw standard output of the model list command.
 * @param options - `{ limit }` cap on the number of models kept.
 */
export function parseAntiGravityModelList(text, { limit = ANTI_GRAVITY_MODEL_LIMIT } = {}) {
  const options = []
  const seen = new Set()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const columns = line.split('\t')
    const value = columns[0].trim()
    if (value === '' || !MODEL_ID_PATTERN.test(value) || seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: antiGravityModelLabel(columns[1] ?? '', value) })
    if (options.length >= limit) break
  }
  return options
}

/** Resolve once the predicate holds; terminating a process tree is asynchronous. */
async function waitUntil(predicate, timeoutMs = MODEL_CLEANUP_WAIT_MS) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
  return true
}

/**
 * End the probe and everything it started.
 * Only a tree kill that actually ran is evidence for the whole tree: a closed
 * stdio stream means no process holds the probe's pipes any more, which is not
 * the same as every descendant being gone (one may have dropped the pipe and
 * kept running). The direct process disappearing proves nothing either, since
 * it can exit while a descendant still runs and the tree kill is then refused
 * for its missing pid. Resolves to a verdict instead of throwing, and every
 * wait here is bounded.
 * @param child - the spawned probe process.
 * @param pipesClosed - tells whether the probe's stdio has already closed.
 * @returns `{ cleaned, reason }` where `cleaned` is true only when the tree kill
 * ran and the probe's pipes then closed.
 */
async function killProcessTree(child, pipesClosed) {
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) return { cleaned: true, reason: 'no-process' }
  let commandError = null
  if (process.platform === 'win32') {
    commandError = await new Promise((resolveKill) => {
      execFile(
        'taskkill',
        ['/pid', String(child.pid), '/t', '/f'],
        { windowsHide: true, timeout: MODEL_CLEANUP_WAIT_MS },
        (error) => resolveKill(error ?? null)
      )
    })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch (error) {
        commandError = error
      }
    }
  }
  if (commandError !== null) {
    // The tree kill was refused or could not run, so nothing here can confirm
    // that the rest of the probe's tree is gone: a pipe that closes later only
    // shows that nobody holds the pipe any more.
    return { cleaned: false, reason: 'terminate-command-failed' }
  }
  if (await waitUntil(pipesClosed)) return { cleaned: true, reason: 'terminated' }
  return { cleaned: false, reason: 'still-running' }
}

/** A plain timeout: the probe process tree is confirmed gone. */
function modelTimeoutError() {
  const error = new Error('AntiGravity model list timed out')
  error.code = 'anti-gravity-model-timeout'
  return error
}

/** A timeout whose cleanup could not be confirmed; the tree may still be alive. */
function modelCleanupError(reason) {
  const error = new Error('AntiGravity model list timed out and its process tree could not be ended (' + reason + ')')
  error.code = 'anti-gravity-model-cleanup-failed'
  return error
}

/**
 * Run the documented read-only model list with a fixed argument array.
 *
 * The executable is started directly, never through a shell, so an install
 * path containing spaces or special characters stays one command name. The
 * timeout ends the whole process tree and only then fails the promise, so a
 * hung CLI cannot outlive the rejection.
 * @param options - `{ binary, timeoutMs, args }`; `args` defaults to the
 * documented read-only command and is overridable only so tests can run a
 * controlled stand-in.
 */
export function execAntiGravityModelList({ binary, timeoutMs = ANTI_GRAVITY_MODEL_TIMEOUT_MS, args = [ANTI_GRAVITY_MODEL_COMMAND] } = {}) {
  const limit = Math.max(MODEL_TIMEOUT_FLOOR_MS, Number(timeoutMs) || ANTI_GRAVITY_MODEL_TIMEOUT_MS)
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(binary, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        // A POSIX process group is what lets the timeout reach grandchildren.
        ...(process.platform === 'win32' ? {} : { detached: true })
      })
    } catch (error) {
      rejectPromise(error)
      return
    }
    let stdout = ''
    let settled = false
    let timedOut = false
    let pipesClosed = false
    let timer
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) rejectPromise(error)
      else resolvePromise(stdout)
    }
    timer = setTimeout(() => {
      timedOut = true
      // The timeout owns the outcome from here on: `close` and `error` must not
      // finish the promise while the tree kill is still running, and a cleanup
      // that cannot be confirmed must not be reported as a plain timeout.
      killProcessTree(child, () => pipesClosed).then(
        (outcome) => {
          if (outcome.cleaned) finish(modelTimeoutError())
          else finish(modelCleanupError(outcome.reason))
        },
        (error) => finish(modelCleanupError('unexpected: ' + String(error?.message ?? error)))
      )
    }, limit)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('error', () => {})
    child.stdout?.on('data', (chunk) => {
      if (stdout.length >= ANTI_GRAVITY_MODEL_OUTPUT_BYTES) return
      stdout += String(chunk).slice(0, ANTI_GRAVITY_MODEL_OUTPUT_BYTES - stdout.length)
    })
    child.on('error', (error) => {
      if (!timedOut) finish(error)
    })
    child.on('close', (code) => {
      // A descendant that inherited the probe's pipes keeps this from firing,
      // so `close` also tells the timeout path that nothing is left behind.
      pipesClosed = true
      if (timedOut) return
      if (code === 0) finish()
      else finish(new Error('AntiGravity model list exited with code ' + code))
    })
  })
}

// ---------------------------------------------------------------------------
// Read-only execution over the CLI's Agent Client Protocol stdio server.
//
// Print mode cannot be used here: its help lists `--json-schema` and
// `--output-format`, but the only permission switch it offers is
// `--dangerously-skip-permissions`, and there is no tool allow/deny list or
// permission-prompt hook. Without a decision the client can make before a tool
// runs, read-only would have to be a prompt instruction, which this module
// refuses to do. `agy acp --stdio` is the documented non-interactive surface
// that asks the client through `session/request_permission` before a tool call,
// so the whole policy below is enforced there.
// ---------------------------------------------------------------------------

/** Documented non-interactive ACP entry point: `agy acp --stdio`. */
export const ANTI_GRAVITY_ACP_ARGS = ['acp', '--stdio']
/** ACP protocol version this client speaks. */
export const ANTI_GRAVITY_ACP_PROTOCOL_VERSION = 1
export const ANTI_GRAVITY_STDERR_LIMIT_BYTES = 8 * 1024
const ACP_BUFFER_LIMIT_BYTES = 8 * 1024 * 1024
const ACP_TERMINATE_GRACE_MS = 1200
const ACP_TERMINATE_WAIT_MS = 5000
const ACP_NATURAL_SETTLE_MS = 800

const READ_ONLY_TOOL_KINDS = new Set(['read', 'search'])
const COMMAND_INPUT_KEYS = ['command', 'cmd', 'commandLine', 'shellCommand', 'script']

const ACP_GENERIC_ERROR = -32603

/** The command string a tool call carries, when it carries one. */
function commandOfToolCall(toolCall) {
  const raw = toolCall !== null && typeof toolCall === 'object' ? toolCall.rawInput : null
  if (raw === null || typeof raw !== 'object') return null
  for (const key of COMMAND_INPUT_KEYS) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/**
 * Permission decision for one ACP `session/request_permission` request.
 *
 * Default deny, and the decision never trusts a name: a shell command cannot be
 * proven read-only from its file name, its resolved path or its arguments, so
 * every shell request is refused instead of being matched against an allow
 * list. Only one-shot permission is ever selected, so a run can never grant
 * itself a lasting approval.
 * @param toolCall - the ACP `toolCall` object of the request.
 * @param options - the ACP permission options offered for it.
 * @returns `{ behavior, optionId, reason }` where behavior is `allow` or `deny`.
 */
export function decideAntiGravityPermission(toolCall, options) {
  const call = (toolCall !== null && typeof toolCall === 'object') ? toolCall : {}
  const list = (Array.isArray(options) ? options : []).filter((item) => item !== null && typeof item === 'object')
  // A remembered approval outlives this task, so it is never an option here.
  const allowOption = list.find((item) => item.kind === 'allow_once')
  // Denials stay one-shot too when the agent offers that choice.
  const rejectOption = list.find((item) => item.kind === 'reject_once')
    ?? list.find((item) => item.kind === 'reject_always')
  const allow = (reason) => (allowOption === undefined
    ? { behavior: 'deny', optionId: '', reason: 'no-allow-option' }
    : { behavior: 'allow', optionId: String(allowOption.optionId ?? ''), reason })
  const deny = (reason) => (rejectOption === undefined
    ? { behavior: 'deny', optionId: '', reason }
    : { behavior: 'deny', optionId: String(rejectOption.optionId ?? ''), reason })
  const kind = typeof call.kind === 'string' ? call.kind : ''
  if (kind === 'think') return allow('think')
  if (READ_ONLY_TOOL_KINDS.has(kind)) {
    // A read/search tool that carries a command is a shell call in disguise.
    return commandOfToolCall(call) === null ? allow(kind) : deny(kind + ':command')
  }
  if (kind === 'execute') return deny('execute:unverifiable')
  return deny('kind-' + (kind === '' ? 'unknown' : kind))
}

/**
 * Wrap the unchanged task text with the output requirement the protocol cannot
 * carry itself. The raw task text stays byte-identical at the front.
 * @param prompt - the task text exactly as the caller passed it.
 * @param schema - the caller's JSON Schema.
 * @returns the text sent to the agent.
 */
export function buildAntiGravityPrompt(prompt, schema) {
  const raw = typeof prompt === 'string' ? prompt : ''
  const requirement = [
    '',
    '',
    '---',
    '【输出要求（由 dsh-slice-pipeline 追加，不属于上面的任务书正文）】',
    '只输出一个 JSON 对象，不要输出解释文字，也不要用 Markdown 代码块包裹。',
    '这个 JSON 对象必须完全符合下面的 JSON Schema：',
    JSON.stringify(schema ?? {}, null, 2),
    '',
    '严格只读：只做读取、搜索和推理，不要修改、创建或删除任何文件，也不要执行会写盘或启动其他程序的命令。'
  ].join('\n')
  return raw + requirement
}

/**
 * Read the JSON object out of the final agent message.
 * A plain object, a fenced block and a bare object inside prose are all tried;
 * text that parses into no object is reported instead of being guessed at.
 * @param text - the accumulated final message text.
 * @returns `{ ok: true, value }` or `{ ok: false, reason }`.
 */
export function parseAntiGravityStructuredResult(text) {
  const raw = typeof text === 'string' ? text : ''
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  const candidates = [trimmed]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced !== null) candidates.push(fenced[1].trim())
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1))
  for (const candidate of candidates) {
    let value
    try {
      value = JSON.parse(candidate)
    } catch {
      continue
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return { ok: true, value }
  }
  return { ok: false, reason: 'unparsable' }
}

/**
 * Compile the caller's schema into an ajv validator on the host.
 * The exact pinned version is imported lazily so loading the plugin never pulls
 * the validator into a browser bundle and a broken install reports itself.
 * @param schema - the caller's JSON Schema object.
 * @param config - `{ load }` importer override for tests.
 * @returns a validate function; a failed compile throws before any process starts.
 */
export async function compileAntiGravitySchema(schema, { load } = {}) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('结果 schema 必须是 JSON Schema 对象')
  }
  const importer = load ?? (() => import('ajv'))
  let module
  try {
    module = await importer()
  } catch (error) {
    throw new Error('JSON Schema 校验器 ajv 加载失败：' + String(error?.message ?? error))
  }
  const Ajv = module?.default ?? module
  let validate
  try {
    const ajv = new Ajv({ strict: false, allErrors: false, allowUnionTypes: true })
    validate = ajv.compile(schema)
  } catch (error) {
    throw new Error('结果 schema 无法编译：' + String(error?.message ?? error))
  }
  if (typeof validate !== 'function') throw new Error('结果 schema 校验器不可用')
  // An async validator answers with a Promise, which cannot be judged here:
  // refuse it before the task starts instead of failing every good result.
  if (validate.$async === true) {
    throw new Error('结果 schema 使用了异步校验（$async），宿主只支持同步校验；请去掉 $async')
  }
  return validate
}

/**
 * Validate one structured result without echoing it.
 * @param validate - the compiled validator.
 * @param value - the parsed result.
 * @returns null when valid, else a short list of `{ path, rule }`.
 */
export function validateAntiGravityResult(validate, value) {
  if (typeof validate !== 'function') return [{ path: '(root)', rule: 'validator-unavailable' }]
  const verdict = validate(value)
  if (verdict !== null && typeof verdict === 'object' && typeof verdict.then === 'function') {
    // Never leave a rejection unhandled: report the unsupported shape instead.
    verdict.then(() => {}, () => {})
    return [{ path: '(root)', rule: 'async-validator' }]
  }
  if (verdict === true) return null
  const errors = Array.isArray(validate.errors) ? validate.errors : []
  const seen = new Set()
  const out = []
  for (const error of errors) {
    const path = typeof error?.instancePath === 'string' && error.instancePath !== '' ? error.instancePath : '(root)'
    const rule = String(error?.keyword ?? 'invalid')
    const key = path + '|' + rule
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ path, rule })
    if (out.length >= 3) break
  }
  return out.length === 0 ? [{ path: '(root)', rule: 'invalid' }] : out
}

/**
 * End a runner process group: request termination, allow a grace period, then
 * force it, and only report success once the process is really gone.
 * @param child - the spawned process.
 * @param options - `{ graceMs, waitMs }` bounds for both stages.
 * @returns `{ cleaned, reason }`; `cleaned` is false when the tree survives.
 */
export async function terminateProcessTree(child, { graceMs = ACP_TERMINATE_GRACE_MS, waitMs = ACP_TERMINATE_WAIT_MS } = {}) {
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) return { cleaned: false, reason: 'no-process' }
  // A direct exit says nothing about descendants that may still hold the pipes,
  // so it is not evidence of a clean tree: no shortcut is taken here.
  if (child.exitCode !== null && child.exitCode !== undefined) {
    return { cleaned: false, reason: 'process-already-exited' }
  }
  if (child.signalCode !== null && child.signalCode !== undefined) {
    return { cleaned: false, reason: 'process-already-signalled' }
  }
  let closed = false
  const markClosed = () => { closed = true }
  child.once?.('close', markClosed)
  const signal = (force) => new Promise((resolveSignal) => {
    if (process.platform === 'win32') {
      const args = force ? ['/pid', String(child.pid), '/t', '/f'] : ['/pid', String(child.pid), '/t']
      execFile('taskkill', args, { windowsHide: true, timeout: waitMs }, (error) => resolveSignal(error ?? null))
      return
    }
    try {
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
      resolveSignal(null)
    } catch {
      try {
        child.kill(force ? 'SIGKILL' : 'SIGTERM')
        resolveSignal(null)
      } catch (error) {
        resolveSignal(error)
      }
    }
  })
  const graceful = await signal(false)
  const closedGracefully = await waitUntil(() => closed, graceMs)
  // Only a terminate command that actually ran, followed by an exit, confirms
  // the tree; a close on its own can still leave descendants alive.
  if (closedGracefully && graceful === null) return { cleaned: true, reason: 'terminated' }
  const forced = await signal(true)
  const closedForced = await waitUntil(() => closed, waitMs)
  if (closedForced && forced === null) return { cleaned: true, reason: 'force-terminated' }
  if (forced !== null) return { cleaned: false, reason: 'terminate-command-failed' }
  if (closedGracefully || closedForced) return { cleaned: false, reason: 'close-without-kill' }
  return { cleaned: false, reason: 'still-running' }
}

/** Text of one ACP content block, or an empty string. */
function contentText(content) {
  if (content === null || typeof content !== 'object') return ''
  if (typeof content.text === 'string') return content.text
  return ''
}

/** One-line target for the progress panel. */
function toolCallTarget(toolCall) {
  const raw = toolCall !== null && typeof toolCall === 'object' ? toolCall.rawInput : null
  if (raw !== null && typeof raw === 'object') {
    for (const key of ['file_path', 'path', 'pattern', 'target', ...COMMAND_INPUT_KEYS]) {
      const value = raw[key]
      if (typeof value === 'string' && value !== '') return value.slice(0, 200)
    }
  }
  const title = typeof toolCall?.title === 'string' ? toolCall.title : ''
  return title.slice(0, 200)
}

/** Flatten one advertised select config option into its value ids. */
function selectValues(option) {
  const options = option !== null && typeof option === 'object' ? option.options : null
  if (!Array.isArray(options)) return []
  const values = []
  for (const item of options) {
    if (item === null || typeof item !== 'object') continue
    if (Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (nested !== null && typeof nested === 'object' && typeof nested.value === 'string') values.push(nested.value)
      }
      continue
    }
    if (typeof item.value === 'string') values.push(item.value)
  }
  return values
}

/**
 * Line-delimited JSON-RPC channel over the CLI's stdio.
 * @param child - the spawned ACP process.
 * @param handlers - `{ onNotification, onRequest, onError }`.
 * @returns `{ request, notify, close }`.
 */
function createAcpChannel(child, { onNotification, onRequest, onError }) {
  const pending = new Map()
  let nextId = 0
  let buffer = ''
  let closed = false
  let failed = null
  const failChannel = (reason) => {
    if (failed !== null) return
    failed = reason
    for (const [, entry] of pending) entry.reject(new Error('AntiGravity ACP 通道失败：' + reason))
    pending.clear()
    onError?.(reason)
  }
  const write = (message) => {
    if (closed || failed !== null || !child.stdin || child.stdin.destroyed) return false
    try {
      child.stdin.write(JSON.stringify(message) + '\n')
      return true
    } catch (error) {
      failChannel('stdin-' + String(error?.code ?? error?.message ?? error))
      return false
    }
  }
  const request = (method, params) => new Promise((resolveRequest, rejectRequest) => {
    const id = nextId += 1
    pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
    if (!write({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(id)
      rejectRequest(new Error('AntiGravity ACP 写入失败：' + method))
    }
  })
  // Writes reach the pipe asynchronously, so a broken pipe is reported through
  // the stream's own error event; it must fail this task, not the host process.
  const onStdinError = (error) => failChannel('stdin-' + String(error?.code ?? error?.message ?? error))
  child.stdin?.on?.('error', onStdinError)
  const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
  const respond = (id, result) => write({ jsonrpc: '2.0', id, result })
  const respondError = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })
  const handle = async (line) => {
    const text = line.trim()
    if (text === '') return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      onError?.('response is not JSON-RPC')
      return
    }
    if (message === null || typeof message !== 'object') return
    if (typeof message.method === 'string') {
      const id = message.id
      if (id !== undefined && id !== null) {
        try {
          respond(id, (await onRequest(message.method, message.params ?? {})) ?? {})
        } catch (error) {
          respondError(id, ACP_GENERIC_ERROR, String(error?.message ?? error))
        }
        return
      }
      onNotification?.(message.method, message.params ?? {})
      return
    }
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      entry.reject(new Error('AntiGravity ACP 错误：' + String(message.error.message ?? message.error.code ?? 'unknown')))
      return
    }
    entry.resolve(message.result ?? {})
  }
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('error', () => {})
  child.stdout?.on('data', (chunk) => {
    buffer += String(chunk)
    if (buffer.length > ACP_BUFFER_LIMIT_BYTES) {
      buffer = ''
      onError?.('stdout-overflow')
      return
    }
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      handle(line).catch(() => {})
      index = buffer.indexOf('\n')
    }
  })
  // A stream that ends with a half-written frame means the peer broke off
  // mid-message; that must reach the final verdict instead of being dropped.
  let stdoutEnded = false
  let residualFrame = false
  child.stdout?.on('end', () => {
    stdoutEnded = true
    if (buffer.trim() !== '') {
      residualFrame = true
      failChannel('trailing-frame')
    }
  })
  const close = () => {
    if (closed) return
    closed = true
    child.stdin?.off?.('error', onStdinError)
    for (const [, entry] of pending) entry.reject(new Error('AntiGravity ACP 通道已关闭'))
    pending.clear()
  }
  return {
    request,
    notify,
    close,
    stdoutEnded: () => stdoutEnded,
    residualFrame: () => residualFrame
  }
}

function describeStopReason(stopReason) {
  const reason = typeof stopReason === 'string' ? stopReason : ''
  if (reason === 'refusal') return 'AntiGravity 拒绝了这次任务（stopReason=refusal）'
  if (reason === 'max_tokens') return 'AntiGravity 达到 token 上限，没有给出完整结果（stopReason=max_tokens）'
  if (reason === 'max_turn_requests') return 'AntiGravity 达到回合上限（stopReason=max_turn_requests）'
  if (reason === 'cancelled') return 'AntiGravity 执行被取消（stopReason=cancelled）'
  return 'AntiGravity 未正常结束（stopReason=' + (reason === '' ? 'missing' : reason) + '）'
}

/**
 * Create the AntiGravity one-shot runner.
 *
 * The returned function has the same result shape as the Claude runner and the
 * same event vocabulary, so the external tool can use either one. Every failure
 * is reported as a failure: nothing falls back to another CLI. Reasoning depth
 * comes from the chosen model id alone; no session-level thought level is asked
 * for and a non-empty `effort` is refused instead of being ignored.
 * @param options - `{ env, resolveBinary, spawnProcess, compileSchema, terminateTree }` seams.
 */
export function createAntiGravityRunner({
  env = process.env,
  resolveBinary = resolveAntiGravityBinary,
  spawnProcess = spawn,
  compileSchema = compileAntiGravitySchema,
  terminateTree = terminateProcessTree
} = {}) {
  return async function runAntiGravityOneShot({
    prompt, schema, cwd, model = '', showThinking = true, maxTurns = 120, timeoutMs = 1_800_000,
    firstResponseTimeoutMs = 600_000, effort = '', signal, onEvent
  }) {
    if (typeof prompt !== 'string' || prompt.trim() === '') throw new Error('external agent prompt 为空')
    if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('external agent schema 必须是 JSON Schema 对象')
    if (typeof cwd !== 'string' || cwd.trim() === '') throw new Error('external agent cwd 不能为空')
    const effortId = typeof effort === 'string' ? effort.trim() : ''
    const wantedModel = typeof model === 'string' ? model.trim() : ''
    if (effortId !== '') {
      // Reasoning depth is part of the model id for this CLI, so an effort value
      // has no equivalent here: report it instead of ignoring it.
      throw new Error('AntiGravity 的推理档位由完整模型 id 决定（例如 gemini-4-neon-high），不接受单独的 effort：'
        + effortId + '；请不要给它传 effortLevel')
    }
    const validate = await compileSchema(schema)
    if (signal?.aborted) throw new Error('AntiGravity 执行被取消')
    const binary = resolveBinary(env)
    if (typeof binary !== 'string' || binary === '') {
      throw new Error('未找到 AntiGravity CLI（agy）：请先安装，并确认 agy 在 PATH 里')
    }
    const started = Date.now()
    const emit = (event) => { try { onEvent?.(event) } catch { /* progress must not break the run */ } }
    const totalMs = Math.max(1000, Number(timeoutMs) || 1_800_000)
    const firstMs = Math.max(1000, Number(firstResponseTimeoutMs) || 600_000)
    const turnLimit = Math.max(1, Number(maxTurns) || 120)
    let child
    try {
      child = spawnProcess(binary, ANTI_GRAVITY_ACP_ARGS, {
        cwd: resolve(String(cwd)),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A POSIX process group is what lets termination reach grandchildren.
        ...(process.platform === 'win32' ? {} : { detached: true })
      })
    } catch (error) {
      throw new Error('AntiGravity CLI 启动失败：' + String(error?.message ?? error))
    }
    let sessionId = ''
    let finalText = ''
    let usage = null
    let costUsd = null
    let initModel = null
    let firstContentSeen = false
    let toolCalls = 0
    let terminationReason = null
    let stopping = null
    let rejectedToolCalls = 0
    let protocolProblem = null
    let exitInfo = null
    let naturalExit = null
    let stopRequested = false
    let settledNaturally = false
    let cleanupOutcome = null
    const channel = createAcpChannel(child, {
      onError: (reason) => {
        // Recorded separately: a problem that shows up while the run is being
        // reaped must still reach the verdict, not be hidden by `settled`.
        if (protocolProblem === null) protocolProblem = reason
        stop('protocol-' + reason)
      },
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        handleSessionUpdate(params)
      },
      onRequest: async (method, params) => {
        if (method === 'session/request_permission') return answerPermission(params)
        if (method === 'session/update') {
          handleSessionUpdate(params)
          return {}
        }
        // No fs or terminal capability was announced, so a client-side write
        // can never be authorised here; refusing is the whole point.
        throw new Error('client capability disabled: ' + method)
      }
    })
    const markContent = () => {
      if (firstContentSeen) return
      firstContentSeen = true
      clearTimeout(firstResponseTimer)
      clearInterval(heartbeat)
    }
    const handleSessionUpdate = (params) => {
      if (params === null || typeof params !== 'object') return
      if (typeof params.sessionId === 'string' && sessionId !== '' && params.sessionId !== sessionId) return
      const update = params.update
      if (update === null || typeof update !== 'object') return
      const kind = update.sessionUpdate
      if (kind === 'agent_message_chunk') {
        const text = contentText(update.content)
        if (text !== '') {
          markContent()
          finalText += text
          emit({ v: 1, t: 'text', text: text.slice(0, 4000) })
        }
        return
      }
      if (kind === 'agent_thought_chunk') {
        const text = contentText(update.content)
        if (text !== '') {
          markContent()
          if (showThinking) emit({ v: 1, t: 'thinking', text: text.slice(0, 2000) })
        }
        return
      }
      if (kind === 'tool_call') {
        markContent()
        toolCalls += 1
        emit({
          v: 1, t: 'tool', id: String(update.toolCallId ?? 'tool-' + toolCalls),
          name: String(update.name ?? update.title ?? 'tool'), target: toolCallTarget(update), status: 'start'
        })
        if (toolCalls > turnLimit) stop('max-turns')
        return
      }
      if (kind === 'tool_call_update') {
        markContent()
        const status = update.status
        if (status === 'completed' || status === 'failed') {
          emit({ v: 1, t: 'tool', id: String(update.toolCallId ?? ''), status: 'end', ok: status === 'completed' })
        }
        return
      }
      if (kind === 'usage_update') {
        if (typeof update.used === 'number' || typeof update.size === 'number') {
          usage = { used: update.used ?? null, size: update.size ?? null }
        }
        const cost = update.cost
        if (cost !== null && typeof cost === 'object' && typeof cost.amount === 'number') costUsd = cost.amount
      }
    }
    const answerPermission = (params) => {
      const toolCall = params !== null && typeof params === 'object' ? params.toolCall : null
      const decision = decideAntiGravityPermission(toolCall, params?.options)
      const id = String(toolCall?.toolCallId ?? '')
      emit({
        v: 1, t: 'tool', id, name: String(toolCall?.name ?? toolCall?.title ?? 'tool'),
        target: toolCallTarget(toolCall), status: 'end', ok: decision.behavior === 'allow',
        readOnly: true, detail: decision.reason
      })
      if (decision.behavior !== 'allow') rejectedToolCalls += 1
      if (decision.optionId === '') return { outcome: { outcome: 'cancelled' } }
      return { outcome: { outcome: 'selected', optionId: decision.optionId } }
    }
    const stop = (reason) => {
      if (terminationReason === null) terminationReason = reason
      if (stopping !== null) return stopping
      stopping = (async () => {
        stopRequested = true
        if (settledNaturally) {
          // The CLI ended by itself and its output closed: nothing is left to
          // stop, and no kill is attempted on a pid that is already gone.
          cleanupOutcome = { cleaned: true, reason: 'exited-and-stream-closed' }
          channel.close()
          return
        }
        // A finished turn needs no cancellation; only an interrupted one does.
        if (sessionId !== '' && reason !== 'settled') channel.notify('session/cancel', { sessionId })
        // A finished turn only needs its process reaped, so the grace period is
        // short there; a timeout or cancellation still gets the full sequence.
        const bounds = reason === 'settled' ? { graceMs: 200, waitMs: 2000 } : {}
        cleanupOutcome = await terminateTree(child, bounds)
          .catch(() => ({ cleaned: false, reason: 'terminate-error' }))
        channel.close()
      })()
      return stopping
    }
    const overallTimer = setTimeout(() => { stop('overall-timeout') }, totalMs)
    const firstResponseTimer = setTimeout(() => { if (!firstContentSeen) stop('no-first-response') }, firstMs)
    const heartbeat = setInterval(() => {
      if (!firstContentSeen) emit({ v: 1, t: 'heartbeat', phase: 'starting', elapsedMs: Date.now() - started })
    }, 5000)
    const onAbort = () => { stop('cancelled') }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('error', () => {})
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).slice(0, ANTI_GRAVITY_STDERR_LIMIT_BYTES)
      if (text.trim() !== '') emit({ v: 1, t: 'stderr', text })
    })
    const closed = new Promise((resolveClosed) => {
      child.once?.('error', (error) => resolveClosed({ kind: 'error', error }))
      child.once?.('close', (code) => resolveClosed({ kind: 'close', code }))
    })
    // The exit status is recorded whenever it arrives: before this runner asks
    // for a stop it is the CLI's own verdict, afterwards it is the result of the
    // stop itself.
    child.once?.('exit', (code, signal) => {
      exitInfo = { code, signal }
      if (!stopRequested) naturalExit = { code, signal }
    })
    /** Wait for the CLI to end on its own: exit status observed and output ended. */
    const waitForNaturalSettle = (windowMs = ACP_NATURAL_SETTLE_MS) => new Promise((resolveSettle) => {
      const deadline = Date.now() + windowMs
      const check = () => {
        if (exitInfo !== null && channel.stdoutEnded()) {
          resolveSettle(true)
          return
        }
        if (Date.now() >= deadline) {
          resolveSettle(false)
          return
        }
        setTimeout(check, 20)
      }
      check()
    })
    const modelSelectorOf = (configOptions) => (Array.isArray(configOptions) ? configOptions : [])
      .filter((option) => option !== null && typeof option === 'object' && option.type === 'select')
      .find((option) => option.category === 'model' || option.category === 'model_config')
    // The reasoning depth is carried by the saved model id itself, so this only
    // ever applies the model: an unpublished, unapplied or silently different
    // model fails before the task starts instead of being dropped or replaced.
    const applySessionModel = async (configOptions, wanted) => {
      const selector = modelSelectorOf(configOptions)
      if (wanted === '') {
        // No config write: report the model the session already runs with.
        const current = selector !== undefined && typeof selector.currentValue === 'string' ? selector.currentValue : ''
        initModel = current !== '' ? current : null
        return
      }
      if (selector === undefined) {
        throw new Error('AntiGravity 会话没有公布模型选择项，无法使用模型“' + wanted + '”；请清空 externalAgents 里的 model 或改选 CLI 列出的模型')
      }
      const values = selectValues(selector)
      if (!values.includes(wanted)) {
        throw new Error('AntiGravity 当前会话没有模型“' + wanted + '”；可用：' + values.join('、'))
      }
      const updated = await channel.request('session/set_config_option', {
        sessionId, configId: String(selector.id), value: wanted
      })
      // The receipt has to confirm the value, otherwise the run would silently
      // use another model (and another reasoning depth) than the saved one.
      const applied = modelSelectorOf(updated?.configOptions)
      const confirmed = applied !== undefined && typeof applied.currentValue === 'string' ? applied.currentValue : ''
      if (confirmed !== wanted) {
        throw new Error('AntiGravity 没有把模型切换到“' + wanted + '”（会话当前为“'
          + (confirmed === '' ? '未知' : confirmed) + '”）；已停止，不发送任务')
      }
      initModel = confirmed
    }
    const protocol = (async () => {
      await channel.request('initialize', {
        protocolVersion: ANTI_GRAVITY_ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-slice-pipeline', version: '0.14.0' }
      })
      const session = await channel.request('session/new', { cwd: resolve(String(cwd)), mcpServers: [] })
      sessionId = typeof session?.sessionId === 'string' ? session.sessionId : ''
      if (sessionId === '') throw new Error('AntiGravity ACP 没有返回 sessionId')
      const configOptions = Array.isArray(session?.configOptions) ? session.configOptions : []
      await applySessionModel(configOptions, wantedModel)
      emit({ v: 1, t: 'phase', phase: 'starting', label: '启动 AntiGravity', model: initModel ?? (wantedModel || null), cwd })
      const response = await channel.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: buildAntiGravityPrompt(prompt, schema) }]
      })
      return response
    })()
    let response = null
    let protocolError = null
    try {
      const raced = await Promise.race([
        protocol.then((value) => ({ kind: 'response', value }), (error) => ({ kind: 'error', error })),
        closed
      ])
      if (raced.kind === 'response') response = raced.value
      else if (raced.kind === 'error') protocolError = raced.error
      // Wait for the CLI to end on its own before deciding anything, so an exit
      // status or a broken stream that arrives during wind-down is still seen.
      if (response !== null && protocolError === null) {
        settledNaturally = await waitForNaturalSettle()
      }
    } finally {
      clearTimeout(overallTimer)
      clearTimeout(firstResponseTimer)
      clearInterval(heartbeat)
      if (signal) signal.removeEventListener('abort', onAbort)
      await stop(terminationReason ?? 'settled').catch(() => {})
    }
    const cleanupNote = cleanupOutcome !== null && cleanupOutcome.cleaned === true
      ? ''
      : '；并且无法确认进程已退出（' + (cleanupOutcome?.reason ?? 'unknown') + '）'
    // A broken stream is reported as such whatever else happened around it.
    if (protocolProblem !== null) throw new Error('AntiGravity ACP 协议错误：' + protocolProblem)
    if (terminationReason !== null && terminationReason !== 'settled') {
      if (terminationReason === 'overall-timeout') throw new Error('AntiGravity 执行超时（' + totalMs + 'ms）' + cleanupNote)
      if (terminationReason === 'no-first-response') {
        throw new Error('AntiGravity 在 ' + Math.round(firstMs / 60000) + ' 分钟内没有返回首个内容响应；已中止' + cleanupNote)
      }
      if (terminationReason === 'cancelled') throw new Error('AntiGravity 执行被取消' + cleanupNote)
      if (terminationReason === 'max-turns') throw new Error('AntiGravity 工具调用超过 ' + turnLimit + ' 次，已中止' + cleanupNote)
      throw new Error('AntiGravity 执行中止：' + terminationReason + cleanupNote)
    }
    // A published result needs the receipt, the protocol stream, the exit status
    // and the cleanup to agree; none of them alone is treated as success.
    if (channel.residualFrame()) throw new Error('AntiGravity ACP 协议错误：trailing-frame')
    if (cleanupOutcome === null || cleanupOutcome.cleaned !== true) {
      throw new Error('AntiGravity 结束后无法确认进程已退出（' + (cleanupOutcome?.reason ?? 'unknown') + '）；不提交结果')
    }
    if (naturalExit !== null && naturalExit.code !== 0) {
      throw new Error('AntiGravity CLI 异常退出（exit code ' + String(naturalExit.code) + '）；不提交结果')
    }
    if (protocolError !== null) throw new Error('AntiGravity CLI 启动失败：' + String(protocolError?.message ?? protocolError))
    if (response === null) throw new Error('AntiGravity 没有返回结果（进程已退出，未收到 session/prompt 响应）')
    const stopReason = response?.stopReason
    if (stopReason !== 'end_turn') throw new Error(describeStopReason(stopReason))
    if (rejectedToolCalls > 0 && finalText.trim() === '') {
      throw new Error('AntiGravity 只进行了被拒绝的写入尝试，没有给出结果（拒绝 ' + rejectedToolCalls + ' 次）')
    }
    const parsed = parseAntiGravityStructuredResult(finalText)
    if (parsed.ok !== true) {
      throw new Error('AntiGravity 没有返回可解析的 JSON 结果（' + parsed.reason + '）')
    }
    const invalid = validateAntiGravityResult(validate, parsed.value)
    if (invalid !== null) {
      throw new Error('AntiGravity 结果不符合调用方 schema：'
        + invalid.map((item) => item.path + ' ' + item.rule).join('；'))
    }
    const reportedUsage = (response?.usage !== null && typeof response?.usage === 'object') ? response.usage : usage
    emit({ v: 1, t: 'done', status: 'completed', detail: 'ok', structured: parsed.value, usage: reportedUsage, costUsd })
    return {
      structuredOutput: parsed.value,
      resultText: finalText,
      usage: reportedUsage ?? null,
      modelUsage: null,
      costUsd: costUsd ?? null,
      model: initModel ?? (wantedModel !== '' ? wantedModel : null),
      configuredModel: wantedModel !== '' ? wantedModel : null,
      durationMs: Date.now() - started
    }
  }
}

/**
 * Read the redacted model catalog. The model list command only runs when an
 * executable was found, so a machine without the CLI spawns nothing.
 * @param options - `{ env, binary, run, timeoutMs }`; `run` is injectable.
 * @returns `{ status, modelsReady, options, current }` without any secret.
 */
export async function readAntiGravityModelOptions({ env = process.env, binary = null, run = execAntiGravityModelList, timeoutMs } = {}) {
  const channel = {
    status: readAntiGravitySettingsStatus(env),
    modelsReady: false,
    options: [{ value: '', label: DEFAULT_ANTI_GRAVITY_MODEL_LABEL }],
    current: { model: '' }
  }
  if (typeof binary !== 'string' || binary === '') return channel
  try {
    const models = parseAntiGravityModelList(await run({ binary, timeoutMs }))
    if (models.length === 0) return channel
    channel.modelsReady = true
    channel.options = channel.options.concat(models)
  } catch {
    // A failed list leaves `modelsReady` false; the executable still counts as
    // installed and the reason stays inside this channel.
  }
  return channel
}
