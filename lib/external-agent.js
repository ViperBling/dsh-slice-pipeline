/**
 * `external_agent_run`: execute one external agent turn as a DSH job.
 *
 * The executor is the CLI saved for the role (`externalAgents.<role>.cli`):
 * either the Claude Agent SDK one-shot runner or the AntiGravity read-only ACP
 * runner. Both return the same result shape, emit the same events and share the
 * job, result-file and history surfaces below.
 *
 * The job is the progress surface: it carries a live progress line and an
 * NDJSON event stream on the observer-only `log` channel. The final structured
 * output is written to `<outDir>/external/...json`, never returned inline.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve, dirname, isAbsolute, sep } from 'node:path'
import { createAntiGravityRunner } from './antigravity-cli.js'
import { reviewStageOf } from './slice-module/review-workflow.js'
import { createClaudeRunner } from './claude-sdk.js'
import { EXTERNAL_CLI_KEYS } from './config.js'
import { claimDispatch, RECEIPT_FILE, verifyDispatchForRun } from './slice-module/external-dispatch.js'
import { readModule } from './slice-module/store.js'
import { toCanonicalDefinition } from './tool-schema.js'

export const EXTERNAL_TOOL_NAME = 'external_agent_run'
export const EXTERNAL_JOB_KIND = 'claude'

/** Progress label and route source per executed CLI. */
const CLI_LABELS = { claude: 'Claude', antigravity: 'AntiGravity' }
const CLI_ROUTE_SOURCES = { claude: 'claude-cli', antigravity: 'antigravity-cli' }

function sha12(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message) {
  throw new Error(message)
}

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
}

async function ensureDir(path) {
  await mkdir(path, { recursive: true })
}

function assertInside(base, target) {
  const rel = relative(resolve(base), resolve(target))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) fail('结果路径必须位于 outDir/external 下')
}

function eventLine(event) {
  return JSON.stringify({ v: 1, at: Date.now(), ...event }) + '\n'
}

let tempSequence = 0

/** Unique staging name per write, so concurrent runs never share a file. */
function tempPathFor(path) {
  tempSequence += 1
  return path + '.tmp-' + process.pid + '-' + tempSequence + '-' + randomUUID()
}

/**
 * Write the complete contents to a unique sibling staging file.
 * @param path - the final path the staging file belongs to.
 * @param text - the complete contents.
 * @returns the staging path; nothing is visible at `path` yet.
 */
async function stageFile(path, text) {
  const temp = tempPathFor(path)
  await writeFile(temp, text, 'utf8')
  return temp
}

/** Publish a staged file. Synchronous on purpose: it must not yield to a cancel. */
function publishFile(temp, path) {
  renameSync(temp, path)
}

/** Drop a staged file that will never be published. */
function discardFile(temp) {
  try { rmSync(temp, { force: true }) } catch { /* already gone */ }
}

/**
 * The measured numbers one settled external run really reported, restricted to what may be recorded.
 *
 * Only the Claude runner reports a US-dollar amount (`total_cost_usd`), so only that CLI contributes a
 * cost; it is the SDK's own report, not a bill. Token buckets are kept only as non-negative integers.
 * AntiGravity's window fractions are not this run's tokens and its amount has no confirmed currency,
 * so nothing from it is recorded.
 * @param options - `{ cli, outcome }`
 * @returns `{ usage, costUsd }`; each is null when nothing may be recorded
 */
function measuredRunNumbersOf({ cli, outcome } = {}) {
  if (cli !== 'claude' || !isPlainObject(outcome)) return { usage: null, costUsd: null }
  const usage = isPlainObject(outcome.usage) ? outcome.usage : null
  const input = usage !== null && Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0
    ? usage.input_tokens
    : null
  const output = usage !== null && Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0
    ? usage.output_tokens
    : null
  const tokens = input === null && output === null
    ? null
    : { ...(input === null ? {} : { inputTokens: input }), ...(output === null ? {} : { outputTokens: output }) }
  const costUsd = typeof outcome.costUsd === 'number' && Number.isFinite(outcome.costUsd) && outcome.costUsd >= 0
    ? outcome.costUsd
    : null
  return { usage: tokens, costUsd }
}

/** Stage and publish in one synchronous call, for the best-effort sidecar. */
function writeFileAtomicSync(path, text) {
  const temp = tempPathFor(path)
  try {
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, path)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* the temp file may not exist */ }
    throw error
  }
}

/** Failure report kept in the dispatch directory, next to the start marker. */
const FAILURE_FILE = 'failure.json'
const FAILURE_DIR = '.failure'

/**
 * Keep the failure scene of one dispatch: the error, the refused tool calls the
 * runner reported, the last message it wrote and a copy of its event stream. A
 * dispatch that fails then leaves something a person can read instead of only
 * `started.json`.
 * @param options - `{ dispatchDir, record, role, detail, diagnostics, archivePath }`; the last two
 *   are optional and only written when the run produced them
 * @returns the failure file path, or null when it could not be written
 */
function writeDispatchFailure({ dispatchDir, record, role, detail, diagnostics, archivePath } = {}) {
  try {
    const folder = join(dispatchDir, 'external', FAILURE_DIR)
    mkdirSync(folder, { recursive: true })
    const failure = {
      dispatchId: String(record?.dispatchId ?? ''),
      role: String(role ?? ''),
      at: new Date().toISOString(),
      error: String(detail ?? ''),
      rejections: (Array.isArray(diagnostics?.rejections) ? diagnostics.rejections : []).map((item) => ({
        reason: String(item?.reason ?? ''),
        toolKind: String(item?.toolKind ?? ''),
        inputPreview: String(item?.inputPreview ?? '')
      }))
    }
    const finalMessage = typeof diagnostics?.finalMessage === 'string' ? diagnostics.finalMessage : ''
    if (finalMessage !== '') {
      writeFileSync(join(folder, 'final-message.txt'), finalMessage, 'utf8')
      failure.finalMessagePath = 'external/' + FAILURE_DIR + '/final-message.txt'
    }
    if (typeof archivePath === 'string' && archivePath !== '' && existsSync(archivePath)) {
      copyFileSync(archivePath, join(folder, 'events.ndjson'))
      failure.eventsPath = 'external/' + FAILURE_DIR + '/events.ndjson'
    }
    const path = join(dispatchDir, FAILURE_FILE)
    writeFileAtomicSync(path, JSON.stringify(failure, null, 2) + '\n')
    return path
  } catch {
    // The run already failed; a second error here would hide the first one.
    return null
  }
}

// The browser can lose a jobs.observe generation while a tab is being
// created. Keep the same NDJSON on disk so the panel can re-read it over the
// plugin's local HTTP route without depending on that stream.
//
// Events are scoped to the owning Session: they live inside that Session's
// directory so another Session (or another profile window) can never list or
// read them. The plugin-data fallback keeps the same shape for hosts whose
// persistence backend does not report a location.
const EVENT_FILES = new Map()
const EVENT_META = new Map()

function fallbackEventsDir(home, sessionId) {
  return join(home, 'slice-pipeline', 'claude-events', safeName(String(sessionId || 'no-session')))
}

function eventsDirFor({ home, sessionDir, sessionId }) {
  return sessionDir
    ? join(sessionDir, 'slice-pipeline', 'claude-events')
    : fallbackEventsDir(home, sessionId)
}

function candidateEventDirs({ home, sessionDir, sessionId }) {
  const dirs = []
  if (sessionDir !== undefined && sessionDir !== '') dirs.push(join(sessionDir, 'slice-pipeline', 'claude-events'))
  if (home !== undefined) dirs.push(fallbackEventsDir(home, sessionId))
  return dirs
}

function readEventMeta(dir, jobId) {
  try {
    return JSON.parse(readFileSync(join(dir, safeName(String(jobId)) + '.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}

/**
 * Resolve the persisted directory of one Session. The snapshot's `location`
 * is the session log file; its parent is the Session's own directory.
 * @param persistence - `ctx.get('sessionPersistence')`; may be undefined.
 * @param sessionId - the owning Session id.
 */
export async function sessionDirOf(persistence, sessionId) {
  if (sessionId === undefined || sessionId === null || String(sessionId) === '') return undefined
  try {
    const snapshot = await persistence?.stat?.(String(sessionId))
    const path = snapshot?.location?.path
    return typeof path === 'string' && path !== '' ? dirname(path) : undefined
  } catch {
    return undefined
  }
}

export function getExternalEventFile(jobId, { home, sessionId, sessionDir } = {}) {
  const id = String(jobId)
  const wanted = String(sessionId ?? '')
  const live = EVENT_FILES.get(id)
  if (live !== undefined) {
    if (live.sessionId !== wanted) return undefined
    // Fall through when the file was removed behind our back, so the scan
    // below can return a real path or a clean undefined.
    if (existsSync(live.path)) return live.path
  }
  if (wanted === '') return undefined
  for (const dir of candidateEventDirs({ home, sessionDir, sessionId: wanted })) {
    const path = join(dir, safeName(id) + '.ndjson')
    if (!existsSync(path)) continue
    if (readEventMeta(dir, id).sessionId !== wanted) continue
    return path
  }
  return undefined
}

/**
 * The CLI a stored event stream says it ran with, or undefined when unknown.
 *
 * A sidecar written before the second CLI existed has no `cli` field, so the
 * stream itself is the evidence: only the run's own `phase` event carries the
 * executor, and a stream without one stays unknown instead of being assumed.
 * @param ndjsonPath - the `.ndjson` file saved next to the sidecar.
 */
function inferCliFromEventFile(ndjsonPath) {
  let text
  try {
    text = readFileSync(ndjsonPath, 'utf8')
  } catch {
    return undefined
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    if (event.v !== 1 || event.t !== 'phase') continue
    if (EXTERNAL_CLI_KEYS.includes(event.cli)) return event.cli
    if (event.label === '启动 AntiGravity') return 'antigravity'
    if (event.label === '启动 Claude') return 'claude'
  }
  return undefined
}

export function listExternalEventFiles({ home, sessionId, sessionDir } = {}) {
  const wanted = String(sessionId ?? '')
  const found = new Map()
  if (wanted === '') return []
  for (const dir of candidateEventDirs({ home, sessionDir, sessionId: wanted })) {
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.ndjson')) continue
        const jobId = name.slice(0, -'.ndjson'.length)
        const meta = readEventMeta(dir, jobId)
        if (meta.sessionId !== wanted) continue
        // The sidecar is the primary source; a record that predates the second
        // CLI is identified from its own event stream, and a record with no
        // evidence at all keeps no `cli` so the panel shows it as unknown.
        const cli = EXTERNAL_CLI_KEYS.includes(meta.cli) ? meta.cli : inferCliFromEventFile(join(dir, name))
        found.set(jobId, {
          jobId,
          label: meta.label || jobId,
          ...(typeof meta.role === 'string' ? { role: meta.role } : {}),
          ...(cli !== undefined ? { cli } : {}),
          startedAt: meta.startedAt || 0,
          ...(meta.finishedAt !== undefined ? { finishedAt: meta.finishedAt } : {}),
          status: meta.status
        })
      }
    } catch { /* archive not created yet */ }
  }
  for (const [jobId, entry] of EVENT_FILES) {
    if (EVENT_META.get(jobId)?.sessionId !== wanted) continue
    found.set(jobId, { jobId, path: entry.path, ...(found.get(jobId) || {}), ...(EVENT_META.get(jobId) || {}) })
  }
  const startedOf = (entry) => {
    const value = entry.startedAt
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const parsed = Date.parse(String(value ?? ''))
    return Number.isFinite(parsed) ? parsed : 0
  }
  return [...found.values()].sort((left, right) => startedOf(right) - startedOf(left))
}

// Sessions already checked for pre-isolation archives; adoption runs once per
// session per process so the list poll never re-reads a session log.
const ADOPTION_CHECKED = new Set()
const ADOPTION_RUNNING = new Set()

/** True when `child` is `parent` itself or lives under it (case-insensitive, both separators). */
function isUnderPath(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string' || parent.trim() === '') return false
  const normalize = (value) => resolve(value).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  const target = normalize(child)
  const base = normalize(parent)
  return target === base || target.startsWith(base + '/')
}

function legacyDirFor(home) {
  return home === undefined ? undefined : join(home, 'slice-pipeline', 'claude-events')
}

function sessionEventsDir(sessionDir) {
  return join(sessionDir, 'slice-pipeline', 'claude-events')
}

/**
 * Undo copies made into the wrong Session by the earlier adoption pass: a
 * session-scoped archive that is byte-identical to a legacy archive whose
 * `outDir` lies outside the Session's cwd cannot belong to this Session.
 * The legacy source is left untouched.
 */
export function repairAdoptedEvents({ home, sessionDir, cwd }) {
  const legacyDir = legacyDirFor(home)
  if (legacyDir === undefined || sessionDir === undefined || sessionDir === '') return 0
  if (typeof cwd !== 'string' || cwd === '') return 0
  const targetDir = sessionEventsDir(sessionDir)
  let names
  try { names = readdirSync(targetDir) } catch { return 0 }
  let removed = 0
  for (const name of names) {
    if (!name.endsWith('.ndjson')) continue
    const jobId = name.slice(0, -'.ndjson'.length)
    const legacyPath = join(legacyDir, name)
    if (!existsSync(legacyPath)) continue
    const meta = readEventMeta(legacyDir, jobId)
    if (typeof meta.outDir === 'string' && isUnderPath(meta.outDir, cwd)) continue
    try {
      if (statSync(legacyPath).size !== statSync(join(targetDir, name)).size) continue
      unlinkSync(join(targetDir, name))
      unlinkSync(join(targetDir, safeName(jobId) + '.json'))
      removed += 1
    } catch { /* best effort */ }
  }
  return removed
}

/**
 * One-time adoption of pre-isolation archives (`~/.dsh/slice-pipeline/claude-events`).
 * A legacy sidecar has no `sessionId`; a job is adopted only when the Session
 * actually ran it (its `external_agent_run` tool result names the job id) and
 * the job's outDir lies under that Session's cwd. Sources stay untouched.
 * @param sessionId - the requesting Session.
 * @param sessionDir - that Session's directory, when known.
 * @param readSessionInfo - resolves `{ cwd, text }` for a Session, where text
 *   holds only `external_agent_run` tool results.
 * @returns how many legacy jobs were adopted.
 */
export async function adoptLegacyEvents({ home, sessionId, sessionDir, readSessionInfo }) {
  const wanted = String(sessionId ?? '')
  if (wanted === '' || sessionDir === undefined || sessionDir === '') return 0
  if (typeof readSessionInfo !== 'function') return 0
  if (ADOPTION_CHECKED.has(wanted) || ADOPTION_RUNNING.has(wanted)) return 0
  const legacyDir = legacyDirFor(home)
  if (legacyDir === undefined) return 0
  let names
  try { names = readdirSync(legacyDir) } catch { return 0 }
  const legacyJobs = names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((jobId) => readEventMeta(legacyDir, jobId).sessionId === undefined)
  if (legacyJobs.length === 0) return 0
  const info = await readSessionInfo(wanted).catch(() => undefined)
  if (info === undefined || info === null) return 0
  const cwd = typeof info.cwd === 'string' ? info.cwd : undefined
  repairAdoptedEvents({ home, sessionDir, cwd })
  const text = typeof info.text === 'string' ? info.text : ''
  ADOPTION_RUNNING.add(wanted)
  try {
    let adopted = 0
    // An empty text is a definitive answer (this session never ran an external
    // agent), not a transient failure: cache it so the 5s poll stops re-reading
    // the whole session log.
    if (text !== '') {
      const targetDir = eventsDirFor({ home, sessionDir, sessionId: wanted })
      for (const jobId of legacyJobs) {
        const meta = readEventMeta(legacyDir, jobId)
        if (cwd !== undefined && typeof meta.outDir === 'string' && !isUnderPath(meta.outDir, cwd)) continue
        if (!text.includes(jobId)) continue
        try {
          mkdirSync(targetDir, { recursive: true })
          copyFileSync(join(legacyDir, safeName(jobId) + '.ndjson'), join(targetDir, safeName(jobId) + '.ndjson'))
          writeFileSync(join(targetDir, safeName(jobId) + '.json'),
            JSON.stringify({ ...meta, jobId, sessionId: wanted }, null, 2), 'utf8')
          adopted += 1
        } catch { /* adoption is best effort */ }
      }
    }
    ADOPTION_CHECKED.add(wanted)
    return adopted
  } finally {
    ADOPTION_RUNNING.delete(wanted)
  }
}

/** The review stage one external dispatch really is: a recheck after a fix round of the same part. */
function externalReviewStageOf(binding) {
  const slice = (Array.isArray(binding?.module?.slices) ? binding.module.slices : [])
    .find((item) => item?.id === binding?.sliceId)
  if (!isPlainObject(slice)) return 'review'
  return reviewStageOf(binding.module, slice) === 'recheck' ? 'recheck' : 'review'
}

export function createExternalAgentTool({
  getConfig,
  jobs,
  metrics = null,
  dshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh'),
  logger = console,
  runnerFactory = null,
  runnerFactories = {},
  sessionDirFor = null
} = {}) {
  const getJobs = () => (typeof jobs === 'function' ? jobs() : jobs)
  const getMetrics = () => (typeof metrics === 'function' ? metrics() : metrics)
  const definitions = new Map()
  const homeDir = () => (typeof dshHome === 'function' ? dshHome() : dshHome)
  /**
   * Runner for the CLI saved on the role. Nothing here can switch CLIs: an
   * unsupported value fails before a process exists, and a failed run is only
   * ever reported as failed.
   * @param cli - the saved `externalAgents.<role>.cli` value.
   * @param config - the current plain config.
   */
  const runnerFor = (cli, config) => {
    if (!EXTERNAL_CLI_KEYS.includes(cli)) return null
    const key = cli + ':' + (typeof runnerFactories[cli] === 'function' ? 'injected' : config.externalAgents?.sdkVersion || '')
    if (!definitions.has(key)) {
      if (cli === 'claude') {
        definitions.set(key, runnerFactory || createClaudeRunner({
          dshHome: homeDir(),
          version: config.externalAgents?.sdkVersion || undefined,
          logger
        }))
      } else {
        const factory = runnerFactories[cli]
        definitions.set(key, typeof factory === 'function' ? factory() : createAntiGravityRunner({}))
      }
    }
    return definitions.get(key)
  }

  /**
   * The dispatch record a Slice call has to match, or null for a plain direct call. A plain call can
   * never produce the receipt the ingest needs, so the two roads do not mix.
   * @param params - the tool arguments
   * @param exec - execution context, for the calling session
   * @param config - the current plain config
   * @param role - the role the caller passed
   * @param cli - the CLI the role is saved with
   * @returns `{ record, dir, schema }` or null
   */
  const sliceBindingOf = async (params, exec, config, role, cli) => {
    const binding = params.sliceDispatch
    if (binding === undefined || binding === null) return null
    if (!isPlainObject(binding)) fail('sliceDispatch 必须是对象：{ moduleDir, sliceId, dispatchId }')
    const moduleDir = typeof binding.moduleDir === 'string' ? binding.moduleDir : ''
    const sliceId = typeof binding.sliceId === 'string' ? binding.sliceId : ''
    const dispatchId = typeof binding.dispatchId === 'string' ? binding.dispatchId : ''
    if (moduleDir === '' || sliceId === '' || dispatchId === '') {
      fail('sliceDispatch 必须同时给出 moduleDir、sliceId、dispatchId')
    }
    if (typeof params.promptPath !== 'string' || params.promptPath === '') {
      fail('切片派发只能用插件写出的 promptPath，不接受聊天里复制的正文')
    }
    const module = await readModule(moduleDir).catch(() => {
      fail('sliceDispatch.moduleDir 读不到模块：' + moduleDir)
    })
    const verified = await verifyDispatchForRun({
      module: { ...module, moduleDir },
      sliceId,
      role,
      dispatchId,
      params,
      sessionId: exec?.agent?.id,
      config
    })
    if (verified.record.cli !== cli) {
      fail('派发登记的 CLI 是 ' + String(verified.record.cli) + '，和这次调用的 ' + String(cli) + ' 不一致')
    }
    return { ...verified, module, moduleDir, sliceId }
  }

  async function execute(params, exec) {
    const config = getConfig()
    const role = params.role
    if (role !== 'designer' && role !== 'reviewer') fail('role 必须是 designer 或 reviewer')
    const external = config.externalAgents?.[role]
    if (!external || external.enabled !== true) fail(role + ' 未启用外部 agent（externalAgents.' + role + '.enabled=false）')
    const cli = typeof external.cli === 'string' ? external.cli : ''
    if (!EXTERNAL_CLI_KEYS.includes(cli)) fail('externalAgents.' + role + '.cli 不支持该取值：' + String(cli) + '（可选 claude / antigravity）')
    const runExternal = runnerFor(cli, config)
    if (typeof runExternal !== 'function') fail('没有可用的 ' + cli + ' 执行器')
    // A Slice dispatch is only ever started from the record the plugin wrote. The check runs before
    // any process exists, and the plugin's own schema replaces whatever the caller passed.
    const binding = await sliceBindingOf(params, exec, config, role, cli)
    const promptSchema = binding === null ? params.schema : binding.schema
    if (typeof params.outDir !== 'string' || params.outDir.trim() === '') fail('outDir 不能为空')
    let prompt = params.prompt
    if (binding !== null) {
      // The dispatch check already read the task book and matched it against the record. Handing those
      // bytes to the runner is the only way the started job is the one that was verified; reading the
      // file again here would open a window in which a change reaches the CLI unchecked.
      prompt = binding.prompt
    } else if (typeof params.promptPath === 'string' && params.promptPath !== '') {
      const promptFile = resolve(params.promptPath)
      const promptBase = resolve(params.outDir || '', 'external')
      const rel = relative(promptBase, promptFile)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) fail('promptPath 必须位于 outDir/external 下')
      prompt = await readFile(promptFile, 'utf8').catch(() => {
        fail('promptPath 读取失败：' + promptFile)
      })
    }
    if (typeof prompt !== 'string' || prompt.trim() === '') fail('prompt / promptPath 不能为空')
    if (!isPlainObject(promptSchema)) fail('schema 必须是 JSON Schema 对象')
    if (binding === null && sha12(prompt) !== params.promptSha12) fail('promptSha12 与任务书不一致：任务书被改写或指纹过期')
    if (typeof params.cwd !== 'string' || params.cwd.trim() === '') fail('cwd 不能为空')
    const cwd = resolve(params.cwd)
    const outDir = resolve(params.outDir)
    const cwdStat = await stat(cwd).catch(() => null)
    if (cwdStat === null || !cwdStat.isDirectory()) fail('cwd 不存在或不是目录：' + cwd)
    const externalDir = join(outDir, 'external')
    await ensureDir(externalDir)
    const resultPath = join(externalDir, safeName(role) + '-' + Date.now() + '-' + randomUUID() + '.json')
    assertInside(externalDir, resultPath)
    const registry = getJobs()
    if (!registry || typeof registry.start !== 'function') fail('jobs 服务不可用：无法展示外部 agent 进度')
    // One dispatch id runs once: the marker is created exclusively, so two calls racing on the same
    // id cannot both spend the budget.
    if (binding !== null) await claimDispatch(binding.dir, binding.record)

    const owner = exec?.agent?.id
    const sessionId = owner === undefined ? '' : String(owner)
    const sessionDir = sessionDirFor === null || sessionId === ''
      ? undefined
      : await Promise.resolve().then(() => sessionDirFor(sessionId)).catch(() => undefined)
    const archiveDir = eventsDirFor({ home: homeDir(), sessionDir, sessionId })
    // Settings win over the tool defaults; explicit per-call params win over both.
    const configuredTimeoutMs = Math.max(60_000, (Number(config.externalAgents?.timeoutMinutes) || 30) * 60_000)
    const configuredFirstResponseMs = Math.max(30_000, (Number(config.externalAgents?.firstResponseTimeoutMinutes) || 10) * 60_000)
    const timeoutMs = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : configuredTimeoutMs
    const firstResponseTimeoutMs = Number(params.firstResponseTimeoutMs) > 0
      ? Number(params.firstResponseTimeoutMs)
      : configuredFirstResponseMs
    const controller = new AbortController()
    let outcome = null
    let cancelReason = null
    // Path of the failure report a failed dispatch left behind, when there is one.
    let failureSnapshot = null
    const cliLabel = CLI_LABELS[cli]
    const label = params.label || (cliLabel + ' ' + role)
    const jobId = registry.start({
      kind: EXTERNAL_JOB_KIND,
      label,
      cli,
      ...(owner !== undefined ? { owner } : {}),
      outputLimitBytes: 1_000_000,
      run: (job) => {
        job.updateProgress('启动 ' + cliLabel + '…')
        const eventPaths = []
        try {
          mkdirSync(archiveDir, { recursive: true })
          const archivePath = join(archiveDir, safeName(String(job.id)) + '.ndjson')
          writeFileSync(archivePath, '', 'utf8')
          eventPaths.push(archivePath)
          EVENT_FILES.set(String(job.id), { path: archivePath, sessionId })
          EVENT_META.set(String(job.id), { label, startedAt: job.startedAt ?? Date.now(), sessionId, role, cli })
          writeFileAtomicSync(join(archiveDir, safeName(String(job.id)) + '.json'), JSON.stringify({
            jobId: String(job.id), label, role, cli, startedAt: job.startedAt ?? Date.now(), outDir, sessionId
          }, null, 2))
        } catch { /* archive is best effort; job still runs */ }
        const appendEvent = (event) => {
          const line = eventLine(event)
          try { job.append(line, { channel: 'log' }) } catch { /* observer stream may be gone */ }
          for (const path of eventPaths) {
            try { appendFileSync(path, line, 'utf8') } catch { /* diagnostics are best effort */ }
          }
        }
        appendEvent({ t: 'phase', phase: 'starting', label: '启动 ' + cliLabel, cli })
        // One settled status for the job, the final log line and the sidecar;
        // until the result file is published the cancel gate still applies.
        const cancelled = () => cancelReason !== null || controller.signal.aborted
        // The runner reports its own execution boundaries (after lazy install and pre-flight, before
        // output publication); they are the only interval this plugin may call role execution.
        let executionStartedAt = null
        let executionEndedAt = null
        const onExecutionBoundary = (boundary) => {
          if (!isPlainObject(boundary)) return
          if (boundary.phase === 'start' && executionStartedAt === null) executionStartedAt = new Date().toISOString()
          if (boundary.phase === 'end' && executionStartedAt !== null && executionEndedAt === null) {
            executionEndedAt = new Date().toISOString()
          }
        }
        const done = (async () => {
          try {
            const result = await runExternal({
              prompt,
              schema: promptSchema,
              cwd,
              model: params.model ?? external.model ?? '',
              showThinking: params.showThinking ?? config.externalAgents.showThinking,
              maxTurns: params.maxTurns ?? config.externalAgents.maxTurns ?? 120,
              timeoutMs,
              firstResponseTimeoutMs,
              // Both CLIs read the same setting: Claude passes it through as its
              // own effort, and AntiGravity maps it onto the ACP thought level
              // (an unsupported value is refused inside that runner instead of
              // being dropped or quietly downgraded).
              effort: params.effortLevel ?? config.externalAgents.effortLevel ?? '',
              showThinkingSummaries: params.showThinkingSummaries ?? config.externalAgents.showThinkingSummaries ?? true,
              signal: controller.signal,
              onBoundary: onExecutionBoundary,
              onEvent: (event) => {
                if (event.t === 'tool' && event.status === 'start') {
                  job.updateProgress('分析代码 · ' + (event.name || 'tool') + (event.target ? ' ' + event.target : ''))
                } else if (event.t === 'thinking') {
                  job.updateProgress('思考中…')
                } else if (event.t === 'text') {
                  job.updateProgress('生成结果…')
                } else if (event.t === 'heartbeat') {
                  job.updateProgress('等待模型响应… ' + Math.round((event.elapsedMs || 0) / 1000) + 's')
                } else if (event.t === 'stderr') {
                  job.updateProgress(cliLabel + ': ' + String(event.text || '').slice(0, 120))
                } else if (event.t === 'done') {
                  // The runner's own terminal event is replaced by the one this
                  // tool settles below, so the log cannot disagree with the job.
                  return
                }
                appendEvent(event)
              }
            })
            if (cancelled()) return { status: 'killed', detail: cancelReason || 'cancelled' }
            const resultText = JSON.stringify(result.structuredOutput, null, 2)
            const staged = await stageFile(resultPath, resultText)
            // A Slice dispatch also gets a receipt the host writes: it names this result file and
            // carries its full fingerprint, so a result that never came through a dispatch — or a
            // model that merely says it succeeded — has nothing to be accepted against.
            let receipt = null
            if (binding !== null) {
              receipt = {
                path: join(binding.dir, RECEIPT_FILE),
                staged: await stageFile(join(binding.dir, RECEIPT_FILE), JSON.stringify({
                  dispatchId: binding.record.dispatchId,
                  role,
                  cli,
                  promptSha12: binding.record.sha12,
                  jobId: String(job.id),
                  resultFile: relative(externalDir, resultPath).split(sep).join('/'),
                  resultSha256: createHash('sha256').update(resultText, 'utf8').digest('hex')
                }, null, 2))
              }
            }
            // From this check to the renames there is no await, so a cancel can only land before it
            // (both staged files dropped) or after (both published).
            if (cancelled()) {
              discardFile(staged)
              if (receipt !== null) discardFile(receipt.staged)
              return { status: 'killed', detail: cancelReason || 'cancelled' }
            }
            if (receipt !== null) {
              publishFile(receipt.staged, receipt.path)
              try {
                publishFile(staged, resultPath)
              } catch (error) {
                // A receipt without its result would be a pairing nothing can match. Best effort:
                // the ingest check still refuses a lone receipt, because the result file is missing.
                try { rmSync(receipt.path, { force: true }) } catch { /* nothing to clean */ }
                throw error
              }
            } else {
              publishFile(staged, resultPath)
            }
            outcome = result
            return {
              status: 'completed',
              detail: (role + ' 完成，' + Math.round(result.durationMs / 1000) + 's'
                + (result.costUsd != null ? '，$' + Number(result.costUsd).toFixed(3) : ''))
            }
          } catch (error) {
            const message = String(error?.message || error)
            if (cancelled()) return { status: 'killed', detail: cancelReason || 'cancelled' }
            return {
              status: 'failed',
              detail: message,
              // What the runner saw, when it reported it: the refused calls and
              // the last message the agent wrote are the failure scene.
              diagnostics: isPlainObject(error?.diagnostics) ? error.diagnostics : null
            }
          }
        })()
        const tracked = done.then((settled) => {
          if (binding !== null && executionStartedAt !== null && executionEndedAt !== null) {
            const observer = getMetrics()
            if (observer && typeof observer.recordExternalExecution === 'function') {
              const measured = settled.status === 'completed' ? measuredRunNumbersOf({ cli, outcome }) : null
              try {
                observer.recordExternalExecution({
                  moduleDir: binding.moduleDir,
                  module: binding.module,
                  sliceId: binding.sliceId,
                  role,
                  stage: role === 'designer' ? 'design' : externalReviewStageOf(binding),
                  part: role === 'reviewer' ? (binding.record.part ?? null) : null,
                  round: role === 'reviewer' ? (binding.record.round ?? null) : null,
                  source: cli === 'claude' ? 'external-claude' : 'external-antigravity',
                  status: settled.status === 'completed'
                    ? 'passed'
                    : (settled.status === 'killed' ? 'cancelled' : 'failed'),
                  startedAt: executionStartedAt,
                  endedAt: executionEndedAt,
                  dispatchId: String(binding.record.dispatchId ?? ''),
                  usage: measured === null ? null : measured.usage,
                  costUsd: measured === null ? null : measured.costUsd
                })
              } catch { /* observation only */ }
            }
          }
          appendEvent({
            t: 'done', status: settled.status, detail: settled.detail,
            // The panel renders the structured result from this last event, so
            // the settled one has to carry what the runner produced.
            ...(settled.status === 'completed' && outcome !== null
              ? { structured: outcome.structuredOutput, usage: outcome.usage, costUsd: outcome.costUsd }
              : {})
          })
          if (settled.status === 'failed' && binding !== null) {
            failureSnapshot = writeDispatchFailure({
              dispatchDir: binding.dir,
              record: binding.record,
              role,
              detail: settled.detail,
              diagnostics: settled.diagnostics,
              archivePath: eventPaths[0]
            })
          }
          try {
            const metaPath = join(archiveDir, safeName(String(job.id)) + '.json')
            const current = JSON.parse(readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, ''))
            writeFileAtomicSync(metaPath, JSON.stringify({
              ...current, status: settled.status, finishedAt: Date.now()
            }, null, 2))
          } catch { /* sidecar is best effort */ }
          return settled
        })
        return {
          done: tracked,
          cancel: (reason) => {
            cancelReason = reason || 'cancelled'
            controller.abort()
          }
        }
      }
    })

    let view
    try {
      view = await registry.wait(jobId, timeoutMs, owner, exec?.signal)
    } catch (error) {
      // The caller cancelled (turn aborted): stop the job too, otherwise the
      // external CLI keeps running until its own timeout.
      try { registry.kill(jobId, owner, 'caller cancelled') } catch { /* job may already be settled */ }
      throw error
    }
    if (view.status === 'running' || view.status === 'stopping') {
      registry.kill(jobId, owner, '外部 agent 超时')
      throw new Error('外部 agent 超时（' + timeoutMs + 'ms），job=' + jobId)
    }
    if (view.status !== 'completed') {
      throw new Error('外部 agent 失败（job=' + jobId + '）：' + String(view.detail || view.status)
        + (failureSnapshot === null ? '' : '；失败现场：' + failureSnapshot))
    }
    if (outcome === null) throw new Error('外部 agent 已结算但没有结果：job=' + jobId)
    return {
      ok: true,
      jobId,
      resultPath,
      role,
      cli,
      routeSource: CLI_ROUTE_SOURCES[cli],
      model: outcome.model,
      configuredModel: outcome.configuredModel ?? null,
      ...(outcome.thoughtLevel != null ? { thoughtLevel: outcome.thoughtLevel } : {}),
      durationMs: outcome.durationMs,
      usage: outcome.usage,
      costUsd: outcome.costUsd
    }
  }

  const definition = {
    name: EXTERNAL_TOOL_NAME,
    description: '用本机外部 CLI 执行 Designer/Reviewer 任务：按 externalAgents.<role>.cli 选择 Claude Code（Claude Agent SDK one-shot）或 AntiGravity（只读 ACP）；进度写入 DSH job，结果写到 outDir/external。',
    parameters: {
      role: { type: 'string', required: true, enum: ['designer', 'reviewer'] },
      prompt: { type: 'string', description: 'render 结果返回的任务书原文；与 promptPath 二选一' },
      promptPath: { type: 'string', description: 'render 结果返回的任务书文件绝对路径（推荐，避免复制长 prompt）' },
      promptSha12: { type: 'string', required: true, description: '任务书 sha256 前 12 位' },
      schema: { type: 'json', required: true, description: '输出 JSON Schema' },
      cwd: { type: 'string', required: true, description: '外部 agent 的工作目录（通常是 repoRoot）' },
      outDir: { type: 'string', required: true, description: '本片任务目录；结果写到 <outDir>/external/' },
      label: { type: 'string', description: '进度面板显示的一行标签' },
      model: { type: 'string', description: '留空 = 使用该 CLI 的原生默认模型；Claude 用 CLI 配置，AntiGravity 支持 agy models 的完整模型 id（执行时自动拆成 ACP 基础 model 与 thought_level）或基础模型 id' },
      showThinking: { type: 'boolean', description: '是否把 thinking 写入进度流' },
      timeoutMs: { type: 'integer', description: '超时（毫秒），默认 30 分钟' },
      firstResponseTimeoutMs: { type: 'integer', description: '首个内容响应超时（毫秒），默认 10 分钟' },
      maxTurns: { type: 'integer', description: '最大回合数，默认 120' },
      effortLevel: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: '对 Claude 与 AntiGravity 均生效（覆盖全局 externalAgents.effortLevel）；Claude 支持 low/medium/high/xhigh/max（留空用 native 默认）；AntiGravity 映射到 ACP thought_level，只支持 low/medium/high/xhigh，留空时优先用模型后缀、否则保留 ACP 原生档位；max 或未知值直接拒绝，不降档' },
      showThinkingSummaries: { type: 'boolean', description: '是否请求 thinking summaries，默认 true' },
      sliceDispatch: {
        type: 'json',
        description: '切片派发的绑定点，取 slice-start / review-render 返回的 externalDispatch.args.sliceDispatch；'
          + '普通直接调用不传。传了就只能跑该次派发登记的任务书，结果带宿主收件凭据，插件才能接住'
      }
    },
    output: {
      // Keep the registry-enforced schema inside DSH's supported subset: a
      // single object root with additionalProperties. Nullable unions are not
      // accepted by the tool registry, and the result fields are already
      // validated by the producer.
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{
        type: 'text',
        text: 'external_agent_run ' + String(value?.role ?? args.role)
          + ' 完成；resultPath=' + String(value?.resultPath ?? '(none)')
          + (value?.jobId ? '；job=' + value.jobId : '')
      }]
    },
    execute
  }

  return { definition: toCanonicalDefinition(definition), execute }
}

let externalToolStatus = { ok: false, reason: 'not attempted' }

/** Registration status for host diagnostics. */
export function getExternalToolStatus() {
  return externalToolStatus
}

export function registerExternalAgentTool(ctx, { pluginRoot, getConfig, metrics = null }) {
  try {
    const homePath = ctx.get('dshHomePath')
    const resolvedHome = typeof homePath === 'function' ? homePath() : homePath
    const tool = createExternalAgentTool({
      getConfig,
      jobs: () => ctx.get('jobs'),
      metrics,
      dshHome: resolvedHome || process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh'),
      logger: ctx.logger,
      sessionDirFor: (sessionId) => sessionDirOf(ctx.get('sessionPersistence'), sessionId)
    })
    const dispose = ctx.tools.register(tool.definition)
    externalToolStatus = { ok: true, reason: 'registered' }
    ctx.logger?.info?.('dsh-slice-pipeline: external_agent_run registered')
    return dispose
  } catch (error) {
    externalToolStatus = { ok: false, reason: String(error?.message ?? error) }
    ctx.logger?.warn?.('dsh-slice-pipeline: external_agent_run NOT registered: ' + externalToolStatus.reason)
    return () => {}
  }
}

export function deleteExternalEventFiles(jobId, { home, sessionId, sessionDir } = {}) {
  const id = String(jobId)
  const wanted = String(sessionId ?? '')
  if (wanted === '') return 0
  const paths = new Set()
  let removed = 0
  const live = EVENT_FILES.get(id)
  if (live !== undefined) {
    if (live.sessionId !== wanted) return 0
    paths.add(live.path)
  }
  for (const dir of candidateEventDirs({ home, sessionDir, sessionId: wanted })) {
    const meta = readEventMeta(dir, id)
    if (meta.sessionId !== wanted) continue
    const archivePath = join(dir, safeName(id) + '.ndjson')
    if (existsSync(archivePath)) paths.add(archivePath)
    if (typeof meta.outDir === 'string') {
      const outPath = join(meta.outDir, 'external', '.events', safeName(id) + '.ndjson')
      if (existsSync(outPath)) paths.add(outPath)
    }
    // The sidecar counts as a removal: a job whose only remaining file is the
    // sidecar must still answer 200, or the panel never refreshes the list.
    try {
      unlinkSync(join(dir, safeName(id) + '.json'))
      removed += 1
    } catch { /* sidecar is optional */ }
  }
  for (const path of paths) {
    try {
      unlinkSync(path)
      removed += 1
    } catch { /* already gone */ }
  }
  EVENT_FILES.delete(id)
  EVENT_META.delete(id)
  return removed
}
