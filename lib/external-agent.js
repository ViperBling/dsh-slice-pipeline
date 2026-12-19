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
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve, dirname, isAbsolute, sep } from 'node:path'
import { createAntiGravityRunner } from './antigravity-cli.js'
import { reviewStageOf } from './slice-module/review-workflow.js'
import { createClaudeRunner } from './claude-sdk.js'
import { EXTERNAL_CLI_KEYS } from './config.js'
import { claimDispatch, RECEIPT_FILE, START_MARKER, verifyDispatchForRun } from './slice-module/external-dispatch.js'
import {
  authorizationFactsOf, authorizationProblemOf, claimDispatchStart, externalAdmissionOf,
  dispatchDependencyProblemOf, dispatchStageOf, externalDispatchSettingsProblemOf,
  recordExternalExecution, recordExternalPublish, recordRouteObservations, selectionKeyOf
} from './slice-module/delivery-attempt.js'
import { dispatchRouteProblemOf } from './slice-module/delivery-route.js'
import { isTeamDelivery } from './slice-module/delivery-contract.js'
import {
  EXTERNAL_CHANNEL, externalDispatchOf, externalRunBindingOf
} from './slice-module/delivery-external.js'
import { pathKey } from './slice-module/fs-utils.js'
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

/** Trimmed text of one field, or an empty string when it is not a string. */
function trimmedText(value) {
  return typeof value === 'string' ? value.trim() : ''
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
  sessionDirFor = null,
  // The explicit external-channel adapter of the isolated delivery pilot. A regular installation
  // passes none, so a dispatch of a new-protocol Slice is refused instead of being run unaccounted.
  deliveryExternal = null,
  // The trusted route seam of the same isolated pilot: the current trusted capability/instance snapshot
  // and the actual route observations are read from it, never from the request or the tool answer.
  deliveryRoute = null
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
   * @returns `{ record, dir, schema }` or null; a new-protocol Slice also answers `externalAttempt`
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
    const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => item?.id === sliceId) ?? null
    // A dispatch that belongs to a Slice on the new delivery protocol is only ever run with a
    // registered attempt and the external adapter: an unregistered dispatch must stop here, never
    // fall back to the old direct call (the result could otherwise be ingested without an account).
    if (slice !== null && isTeamDelivery(slice)) {
      if (!isPlainObject(deliveryExternal) || typeof deliveryExternal.provenance !== 'function') {
        fail('这个派发属于走新交付协议的片，但没有安装外部通道适配（deliveryExternal）：'
          + '这次没有运行，也不会退回旧流程；先由受信组合装上外部通道')
      }
      const bound = await externalRunBindingOf({
        module: { ...module, moduleDir },
        moduleDir,
        sliceId,
        role,
        dispatchId,
        session: exec?.agent?.id,
        config,
        params
      })
      if (!bound.ok) fail(bound.reason)
      return { ...verified, module, moduleDir, sliceId, externalAttempt: bound.attempt }
    }
    return { ...verified, module, moduleDir, sliceId }
  }

  /** The concrete external request built from the current config and the explicit per-call options. */
  function externalRequestOf({ attempt, dispatch, config, params = null, scope, session }) {
    const savedRole = isPlainObject(config?.externalAgents?.[attempt.role]) ? config.externalAgents[attempt.role] : {}
    const actualModel = typeof params?.model === 'string'
      ? params.model.trim()
      : (typeof savedRole.model === 'string' ? savedRole.model.trim() : '')
    const actualEffort = typeof params?.effortLevel === 'string'
      ? params.effortLevel.trim()
      : (typeof config?.externalAgents?.effortLevel === 'string' ? config.externalAgents.effortLevel.trim() : '')
    return {
      attemptId: String(attempt.attemptId ?? ''),
      taskId: typeof attempt.taskId === 'string' ? attempt.taskId.trim() : '',
      role: typeof attempt.role === 'string' ? attempt.role.trim() : '',
      stage: typeof attempt.stage === 'string' ? attempt.stage.trim() : '',
      channel: EXTERNAL_CHANNEL,
      session,
      sliceId: scope.sliceId,
      planGeneration: scope.planGeneration,
      ...(attempt.part === null || attempt.part === undefined || attempt.part === ''
        ? {}
        : { part: attempt.part }),
      ...(Number.isInteger(attempt.round) ? { round: attempt.round } : {}),
      dispatchId: dispatch.dispatchId,
      cli: dispatch.cli,
      model: actualModel,
      effortLevel: actualEffort
    }
  }

  /**
   * Why the current config / per-call options no longer match the dispatch options frozen at registration.
   * The CLI, saved model, effective per-call model and effective effort all have to agree; a changed
   * role enablement or a global effort fallback that moved the real CLI level is a refusal.
   */
  function externalRunSettingsProblemOf({ attempt, dispatch, config, params = null, role }) {
    // The saved role settings (enabled / CLI / model) are judged by the same criterion the registration
    // final gate uses, so neither a new reservation nor a start can accept a replaced real CLI/model.
    const settingsProblem = externalDispatchSettingsProblemOf({ config, role, dispatch })
    if (settingsProblem !== '') return settingsProblem
    if (params?.model !== undefined && typeof params.model !== 'string') {
      return '这次调用的模型参数不是字符串：不能证明实际模型还是登记时的模型'
    }
    // The shared criterion above already proved the saved role model still equals the frozen dispatch
    // model. When the call omits `model`, the runner falls back to that same saved role model, so the
    // registered dispatch model is the only default this check may use.
    const paramModel = typeof params?.model === 'string' ? params.model.trim() : trimmedText(dispatch?.model)
    if (paramModel !== dispatch.model) {
      return `这次调用的模型「${paramModel || 'CLI 默认'}」和登记的「${dispatch.model || 'CLI 默认'}」不一致`
    }
    if (params?.effortLevel !== undefined && typeof params.effortLevel !== 'string') {
      return '这次调用的档位参数不是字符串：不能证明实际档位还是登记时的档位'
    }
    const globalEffort = typeof config?.externalAgents?.effortLevel === 'string'
      ? config.externalAgents.effortLevel.trim()
      : ''
    const effectiveEffort = typeof params?.effortLevel === 'string' ? params.effortLevel.trim() : globalEffort
    if (effectiveEffort !== dispatch.effortLevel) {
      return `这次外部执行的实际档位「${effectiveEffort || 'CLI 默认'}」和登记的「${dispatch.effortLevel || 'CLI 默认'}」不一致`
    }
    return ''
  }

  /**
   * The current trusted route judgement of one external dispatch, including the selection source.
   *
   * When a trusted selection callback exists and returns empty, no request/registration fallback is allowed.
   * When a pre-dispatch selection is frozen (hand-over / pre-start checks), the fresh selection must still
   * produce the same key; the pure route judgement then runs with that frozen selection and the live snapshot.
   * @returns a Chinese refusal, or ''
   */
  function externalRouteCheckOf({ routeFacts, selection, frozenSelection = null }) {
    const declared = typeof deliveryRoute.selectionDeclaredOf === 'function'
      && deliveryRoute.selectionDeclaredOf(routeFacts) === true
    const fresh = isPlainObject(selection) ? selection : null
    const frozen = isPlainObject(frozenSelection) ? frozenSelection : null
    if (declared && fresh === null) {
      return '当前受信路由选择回调明确返回空：不能回退到登记选项、请求或默认路由来补造选择；不启动'
    }
    if (frozen !== null) {
      if (fresh === null) return '当前受信路由没有给出最终选择，和派前已冻结的选择不一致；不启动'
      if (selectionKeyOf(fresh) !== selectionKeyOf(frozen)) {
        return '当前受信路由给出的最终选择已经和派前冻结的选择不一致；不启动'
      }
    }
    const chosen = frozen ?? fresh
    if (chosen === null) {
      return '这次外部派发没有受信最终选择（模型/档位仍是 CLI 默认或没有受信解析）；不启动'
    }
    const trusted = deliveryRoute.trustedOf(routeFacts)
    const problem = dispatchRouteProblemOf({
      attempt: routeFacts.attempt,
      request: routeFacts.request,
      trusted,
      selection: chosen
    })
    return problem === '' ? '' : problem
  }

  /**
   * Reserve the one start of one registered external attempt before the runner is created.
   *
   * The permit is written under the module lock and the very admission the built-in controlled
   * dispatch uses: the live project authorization, the step, the dependencies, the policy and the task
   * book bytes about to be handed to the CLI. The loser of a race reads the permit and is refused, so
   * one attempt can never enter the external runner twice. A permit only reserves the entry; the
   * runner's own start boundary is what settles the dispatch as executed.
   * @param options - `{ binding, attempt, exec, params, config }`
   * @returns `{ claimId, grant, dispatchId, policyId, planGeneration, session, routeSelection }`
   */
  const admitExternalRun = async ({ binding, attempt, exec, params = null, config = null }) => {
    const adapter = deliveryExternal
    const agent = isPlainObject(exec?.agent) ? exec.agent : null
    if (agent === null || typeof agent.id !== 'string' || agent.id === '') {
      fail('这次调用没有宿主给出的调用者会话，不能运行受控的外部派发')
    }
    if (typeof adapter.rootOf !== 'function' || typeof adapter.authorization !== 'function') {
      fail('外部通道适配缺少会话归属或授权判据：不能核实这次派发是不是 Lead 的、有没有项目授权')
    }
    if (typeof adapter.hasAuthorization === 'function' && adapter.hasAuthorization() !== true) {
      fail('外部通道适配没有拿到项目授权判据：这次外部派发不运行')
    }
    const root = await adapter.rootOf(agent)
    const rootId = typeof root?.id === 'string' ? root.id : String(root?.session?.id ?? '')
    if (rootId === '' || rootId !== agent.id) {
      fail('这次外部派发不是本项目 Lead 的根会话发起的：子智能体不能替 Lead 运行受控交付')
    }
    const session = String(attempt.session ?? '')
    if (session === '' || session !== agent.id) {
      fail('尝试登记的会话不是调用这次外部派发的会话：别的会话不能冒用它的启动资格')
    }
    const dispatch = externalDispatchOf(attempt)
    if (dispatch === null) fail('这条尝试没有登记外部派发身份，不能运行')
    const scope = {
      sliceId: binding.sliceId,
      planGeneration: Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : 1
    }
    // The current trusted route snapshot and the frozen raw CLI options are judged before the permit is
    // taken. The actual CLI request uses the same fallbacks the runner will apply (`params.effortLevel` or
    // the global `externalAgents.effortLevel`), so a global override that changes the registered level is
    // visible here instead of being silently inherited.
    if (!isPlainObject(deliveryRoute) || typeof deliveryRoute.capabilitiesOf !== 'function'
      || typeof deliveryRoute.trustedOf !== 'function' || typeof deliveryRoute.selectionOf !== 'function') {
      fail('这次外部派发没有安装受信路由适配（deliveryRoute）：不能核对当前许可、可用实例、实际工具和路由；不运行')
    }
    const request = externalRequestOf({ attempt, dispatch, config, params, scope, session })
    const routeFacts = {
      phase: 'dispatch', channel: EXTERNAL_CHANNEL, attempt, request, config,
      agent, tools: null, executing: true
    }
    // `selection` is the trusted final effective selection of this dispatch: the composition's trusted
    // resolution when the raw CLI options leave a default, or the derived explicit options when they pin
    // both model and effort. A trusted selection callback returning empty is a refusal, never a cue to
    // fall back to the raw options or the permitted set.
    const resolvedSelection = deliveryRoute.selectionOf(routeFacts)
    const routeSelection = isPlainObject(resolvedSelection) ? resolvedSelection : null
    if (routeSelection === null) {
      fail('这次外部派发没有受信最终选择（模型/档位仍是 CLI 默认，或受信选择回调明确返回空）；'
        + '回调返回空不得回退到登记选项或默认路由；不启动')
    }
    const settingsProblem = externalRunSettingsProblemOf({
      attempt, dispatch, config, params, role: attempt.role
    })
    if (settingsProblem !== '') fail(settingsProblem)
    const routeProblem = externalRouteCheckOf({
      routeFacts, selection: routeSelection, frozenSelection: null
    })
    if (routeProblem !== '') fail(routeProblem)
    const grant = { caller: agent, root }
    const judge = (facts) => adapter.authorization(facts)
    const externalAdmit = externalAdmissionOf({
      moduleDir: binding.moduleDir,
      sliceId: binding.sliceId,
      scope,
      grant,
      judge,
      prompt: binding.prompt,
      expect: { dispatchId: dispatch.dispatchId }
    })
    const claim = await claimDispatchStart({
      moduleDir: binding.moduleDir,
      sliceId: binding.sliceId,
      attemptId: String(attempt.attemptId ?? ''),
      session,
      tool: `${EXTERNAL_TOOL_NAME}:${roleOfAttempt(attempt)}`,
      expect: {
        artifactPath: String(attempt.artifactPath ?? ''),
        taskBookPath: String(attempt.taskBookPath ?? ''),
        taskBookSha12: String(attempt.taskBookSha12 ?? ''),
        policyId: String(attempt.policyId ?? '')
      },
      admit: ({ module: liveModule, slice: liveSlice, attempt: liveAttempt }) => {
        const base = externalAdmit({ module: liveModule, slice: liveSlice, attempt: liveAttempt })
        if (base !== '') return base
        const liveConfig = getConfig()
        if (!isPlainObject(liveConfig)) return '当前配置读不出来：不能核对这次的 CLI、模型、档位与选择'
        const liveDispatch = externalDispatchOf(liveAttempt) ?? dispatch
        const liveSettings = externalRunSettingsProblemOf({
          attempt: liveAttempt, dispatch: liveDispatch, config: liveConfig, params, role: liveAttempt.role
        })
        if (liveSettings !== '') return liveSettings
        const liveRequest = externalRequestOf({
          attempt: liveAttempt, dispatch: liveDispatch, config: liveConfig, params, scope, session
        })
        const liveFacts = {
          phase: 'dispatch', channel: EXTERNAL_CHANNEL, attempt: liveAttempt, request: liveRequest,
          config: liveConfig, agent, tools: null, executing: true
        }
        const freshSelection = deliveryRoute.selectionOf(liveFacts)
        return externalRouteCheckOf({
          routeFacts: liveFacts, selection: freshSelection, frozenSelection: routeSelection
        })
      },
      routeSelection,
      at: new Date().toISOString()
    })
    return {
      claimId: claim.claimId,
      grant,
      dispatchId: dispatch.dispatchId,
      policyId: String(attempt.policyId ?? ''),
      planGeneration: scope.planGeneration,
      session,
      routeSelection
    }
  }

  /** The role one external attempt registered, for the permit's tool label. */
  function roleOfAttempt(attempt) {
    const role = typeof attempt?.role === 'string' ? attempt.role : ''
    return role === '' ? 'external' : role
  }

  /** The facts the evidence writes re-check the live authorization against. */
  function externalEvidenceAdmit({ binding, attempt, grant, judge }) {
    const scope = {
      sliceId: binding.sliceId,
      planGeneration: Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : 1
    }
    return ({ module, slice }) => {
      const state = judge(authorizationFactsOf({
        call: { moduleDir: binding.moduleDir },
        module,
        slice,
        scope,
        grant
      }))
      if (state !== 'authorized') return authorizationProblemOf(state)
      return ''
    }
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
    // A new-protocol dispatch is bound to exactly one registered attempt. Everything below is driven
    // by that attempt; a plain direct call (binding without an attempt) keeps its old behaviour.
    const externalAttempt = binding !== null && isPlainObject(binding.externalAttempt)
      ? binding.externalAttempt
      : null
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
    let resultPath = join(externalDir, safeName(role) + '-' + Date.now() + '-' + randomUUID() + '.json')
    if (externalAttempt !== null) {
      // The destination is the one the registration generated, not a name invented here: the receipt,
      // the attempt record and the ingest all name that same file, so an original is never copied into
      // another path to look like a built-in delivery.
      resultPath = resolve(String(externalAttempt.artifactPath ?? ''))
      if (resultPath === '' || pathKey(dirname(resultPath)) !== pathKey(externalDir)) {
        fail('这次尝试登记的原件目的地不是这个派发目录的 external 目录：记录已经损坏，不运行')
      }
    }
    assertInside(externalDir, resultPath)
    const registry = getJobs()
    if (!registry || typeof registry.start !== 'function') fail('jobs 服务不可用：无法展示外部 agent 进度')
    // The external counterpart of the built-in start permit: at most one entry of this attempt ever
    // reaches the runner, and the permit is only taken while the live authorization, step and task
    // book still hold. The permit proves admission, not execution; the runner's start boundary does.
    let externalStart = null
    if (externalAttempt !== null) {
      if (!isPlainObject(deliveryExternal) || typeof deliveryExternal.rootOf !== 'function') {
        fail('外部通道适配缺少会话归属判据：不能证明这次调用是 Lead 的，不运行')
      }
      try {
        externalStart = await admitExternalRun({ binding, attempt: externalAttempt, exec, params, config })
      } catch (error) {
        fail(`这次外部派发没有开始：${String(error?.message ?? error)}`)
      }
    }
    const owner = exec?.agent?.id
    const sessionId = owner === undefined ? '' : String(owner)
    const sessionDir = sessionDirFor === null || sessionId === ''
      ? undefined
      : await Promise.resolve().then(() => sessionDirFor(sessionId)).catch(() => undefined)
    // The last asynchronous gate after every wait: re-read the live module and synchronously judge the
    // current project authorization, config CLI/model/effort, fresh trusted selection against the frozen
    // one and current route permissions. It runs both before and after the exclusive start marker (which is
    // removed again if the post-marker gate fails), and always before any job or runner exists.
    const finalRunGateProblemOf = async () => {
      if (externalAttempt === null) return ''
      let liveModule
      try {
        liveModule = await readModule(binding.moduleDir)
      } catch {
        return '启动前读不到当前模块记录，不能重新核对项目授权；不运行'
      }
      const liveSlice = (Array.isArray(liveModule?.slices) ? liveModule.slices : [])
        .find((item) => item?.id === binding.sliceId) ?? null
      if (liveSlice === null) {
        return '当前模块里找不到这次派发的片，不能重新核对项目授权；不运行'
      }
      const liveAttempt = (Array.isArray(liveSlice?.deliveryV2?.attempts) ? liveSlice.deliveryV2.attempts : [])
        .find((item) => item?.attemptId === externalAttempt.attemptId) ?? null
      if (liveAttempt === null) {
        return '当前模块里找不到这次外部派发的尝试记录，不能确认它仍是本次启动的目标；不运行'
      }
      if (trimmedText(liveAttempt.startPermit?.claimId) !== trimmedText(externalStart.claimId)) {
        return '这次外部派发的启动资格已经不属于本次调用（记录被改过、取消或替换）；不运行'
      }
      if (['cancelled', 'received', 'replaced'].includes(trimmedText(liveAttempt.status))) {
        return '这次外部派发在启动前已经结束，不能再启动 runner；不运行'
      }
      // A Slice that was abandoned (or whose dispatchable step moved on) while the start permit was
      // waiting must not reach a job or runner: the attempt and its reservation stay as they are.
      const liveStage = dispatchStageOf(liveModule, liveSlice)
      if (liveStage === '') {
        return `${binding.sliceId} 在启动前已经不再新开派发（可能已被放弃、结束或阶段已停）；这次不启动 runner`
      }
      if (liveStage !== trimmedText(externalAttempt.stage)) {
        return `${binding.sliceId} 当前可派阶段是「${liveStage}」，登记尝试属于「${trimmedText(externalAttempt.stage)}」；阶段变了不启动`
      }
      const dependencyProblem = dispatchDependencyProblemOf(liveModule, binding.sliceId)
      if (dependencyProblem !== null) return dependencyProblem
      if (trimmedText(externalDispatchOf(liveAttempt)?.dispatchId) !== trimmedText(externalAttempt.externalDispatch?.dispatchId)
        || trimmedText(liveAttempt.taskBookSha12).toLowerCase() !== trimmedText(externalAttempt.taskBookSha12).toLowerCase()
        || trimmedText(liveAttempt.artifactPath) !== trimmedText(externalAttempt.artifactPath)
        || trimmedText(liveAttempt.policyId) !== trimmedText(externalAttempt.policyId)) {
        return '这次外部派发的登记内容在启动前变了；不按旧记录启动'
      }
      let authState = 'unknown'
      try {
        authState = deliveryExternal.authorization(authorizationFactsOf({
          call: { moduleDir: binding.moduleDir },
          module: liveModule,
          slice: liveSlice,
          scope: { sliceId: binding.sliceId, planGeneration: externalStart.planGeneration },
          grant: externalStart.grant
        }))
      } catch {
        authState = 'unknown'
      }
      if (authState !== 'authorized') return authorizationProblemOf(authState)
      const liveConfig = getConfig()
      if (!isPlainObject(liveConfig)) return '当前配置读不出来，不能核对 CLI、模型、档位与选择'
      const liveDispatch = externalDispatchOf(externalAttempt)
      if (liveDispatch === null) return '登记的外部派发身份读不出来'
      const settingsProblem = externalRunSettingsProblemOf({
        attempt: externalAttempt, dispatch: liveDispatch, config: liveConfig, params, role
      })
      if (settingsProblem !== '') return settingsProblem
      const liveScope = { sliceId: binding.sliceId, planGeneration: externalStart.planGeneration }
      const liveRequest = externalRequestOf({
        attempt: externalAttempt, dispatch: liveDispatch, config: liveConfig, params,
        scope: liveScope, session: externalStart.session
      })
      const liveFacts = {
        phase: 'dispatch', channel: EXTERNAL_CHANNEL, attempt: externalAttempt, request: liveRequest,
        config: liveConfig, agent: isPlainObject(exec?.agent) ? exec.agent : null,
        tools: null, executing: true
      }
      const freshSelection = deliveryRoute.selectionOf(liveFacts)
      return externalRouteCheckOf({
        routeFacts: liveFacts, selection: freshSelection, frozenSelection: externalStart.routeSelection
      })
    }
    if (externalAttempt !== null) {
      const gate = await finalRunGateProblemOf()
      if (gate !== '') fail(`这次外部派发没有开始：${gate}`)
    }
    // One dispatch id runs once: the marker is created exclusively, so two calls racing on the same
    // id cannot both spend the budget. It is written only after the pre-marker gate passed.
    let claimedMarker = false
    if (binding !== null) {
      await claimDispatch(binding.dir, binding.record)
      claimedMarker = true
    }
    if (externalAttempt !== null) {
      const gate = await finalRunGateProblemOf()
      if (gate !== '') {
        if (claimedMarker) await rm(join(binding.dir, START_MARKER), { force: true }).catch(() => {})
        fail(`这次外部派发没有开始：${gate}`)
      }
    }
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
    // What the V2 accounting really recorded for this run, so the answer can say which part landed.
    let deliverySummary = null
    // Path of the failure report a failed dispatch left behind, when there is one.
    let failureSnapshot = null
    const cliLabel = CLI_LABELS[cli]
    const label = params.label || (cliLabel + ' ' + role)
    // The evidence identity of one controlled external dispatch: the registration frozen the attempt,
    // the admission froze the permit, and the runner will report the job and its boundaries.
    const externalExpect = externalAttempt === null ? null : {
      session: externalStart.session,
      policyId: externalStart.policyId,
      artifactPath: String(externalAttempt.artifactPath ?? ''),
      taskBookSha12: String(externalAttempt.taskBookSha12 ?? ''),
      planGeneration: externalStart.planGeneration
    }
    const externalAdmit = externalAttempt === null ? null : externalEvidenceAdmit({
      binding,
      attempt: externalAttempt,
      grant: externalStart.grant,
      judge: (facts) => deliveryExternal.authorization(facts)
    })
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
        const externalEvidence = externalAttempt === null ? null : {
          startedAt: null,
          published: null,
          writes: []
        }
        const onExecutionBoundary = (boundary) => {
          if (!isPlainObject(boundary)) return
          if (boundary.phase === 'start' && executionStartedAt === null) executionStartedAt = new Date().toISOString()
          if (boundary.phase === 'end' && executionStartedAt !== null && executionEndedAt === null) {
            executionEndedAt = new Date().toISOString()
          }
          // Only the runner's own start boundary proves this external dispatch really executed. The
          // permit, the start marker and the created job are placeholders; this write is what turns
          // the reservation into spend, and it is sent before the result or any failure is known.
          if (externalEvidence !== null && boundary.phase === 'start' && externalEvidence.startedAt === null) {
            externalEvidence.startedAt = executionStartedAt
            externalEvidence.writes.push(recordExternalExecution({
              moduleDir: binding.moduleDir,
              sliceId: binding.sliceId,
              attemptId: String(externalAttempt.attemptId ?? ''),
              claimId: externalStart.claimId,
              dispatchId: externalStart.dispatchId,
              jobId: String(job.id),
              session: externalStart.session,
              startedAt: executionStartedAt,
              status: 'running',
              expect: externalExpect,
              admit: externalAdmit,
              at: new Date().toISOString()
            }).catch(() => ({ changed: false })))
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
            const resultSha256 = createHash('sha256').update(resultText, 'utf8').digest('hex')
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
                  resultSha256,
                  // The V2 receipt also names the delivery attempt it answers, so the attempt's
                  // receive can refuse a receipt of another attempt, policy or plan generation.
                  ...(externalAttempt === null ? {} : {
                    attemptId: String(externalAttempt.attemptId ?? ''),
                    policyId: String(externalAttempt.policyId ?? ''),
                    planGeneration: Number.isInteger(externalAttempt.planGeneration)
                      ? externalAttempt.planGeneration
                      : 1,
                    taskBookSha12: String(externalAttempt.taskBookSha12 ?? '')
                  })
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
            if (externalEvidence !== null) {
              externalEvidence.published = { artifactPath: resultPath, sha256: resultSha256 }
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
        const tracked = done.then(async (settled) => {
          // The external accounting is written before the job reports its final line: a start boundary
          // settles the dispatch as executed whether or not the result exists, and a real publication
          // additionally records the one original this attempt produced.
          if (externalEvidence !== null && executionStartedAt !== null) {
            await Promise.allSettled(externalEvidence.writes)
            const endedAt = executionEndedAt ?? new Date().toISOString()
            const runStatus = settled.status === 'completed'
              ? 'completed'
              : (settled.status === 'killed' ? 'killed' : 'failed')
            const evidenceAt = new Date().toISOString()
            deliverySummary = { run: 'pending', publish: 'none' }
            try {
              const runWrite = await recordExternalExecution({
                moduleDir: binding.moduleDir,
                sliceId: binding.sliceId,
                attemptId: String(externalAttempt.attemptId ?? ''),
                claimId: externalStart.claimId,
                dispatchId: externalStart.dispatchId,
                jobId: String(job.id),
                session: externalStart.session,
                startedAt: externalEvidence.startedAt,
                endedAt,
                status: runStatus,
                expect: externalExpect,
                admit: externalAdmit,
                at: evidenceAt
              })
              if (runWrite.changed === true || runWrite.already === true) deliverySummary.run = 'recorded'
            } catch { /* evidence failure never changes the job answer */ }
            if (externalEvidence.published !== null) {
              try {
                const publishWrite = await recordExternalPublish({
                  moduleDir: binding.moduleDir,
                  sliceId: binding.sliceId,
                  attemptId: String(externalAttempt.attemptId ?? ''),
                  claimId: externalStart.claimId,
                  dispatchId: externalStart.dispatchId,
                  jobId: String(job.id),
                  session: externalStart.session,
                  artifactPath: externalEvidence.published.artifactPath,
                  sha256: externalEvidence.published.sha256,
                  startedAt: externalEvidence.startedAt,
                  endedAt,
                  status: runStatus,
                  expect: externalExpect,
                  admit: externalAdmit,
                  at: evidenceAt
                })
                if (publishWrite.changed === true || publishWrite.already === true) {
                  deliverySummary.publish = 'recorded'
                  try {
                    deliveryExternal.recordPublication({
                      moduleDir: binding.moduleDir,
                      sliceId: binding.sliceId,
                      planGeneration: externalStart.planGeneration,
                      attemptId: String(externalAttempt.attemptId ?? ''),
                      dispatchId: externalStart.dispatchId,
                      jobId: String(job.id),
                      session: externalStart.session,
                      artifactPath: externalEvidence.published.artifactPath,
                      sha256: externalEvidence.published.sha256,
                      cli,
                      startedAt: externalEvidence.startedAt,
                      endedAt,
                      at: evidenceAt
                    })
                  } catch { /* the volatile credential is best effort */ }
                }
              } catch { /* evidence failure never changes the job answer */ }
            }
            // The actual route observations are recorded from the trusted route seam only: the CLI's
            // own reported model/effort is configuration confirmation, not proof of the settled route.
            // A missing trusted observation leaves the receipt pending instead of being filled in here.
            if (isPlainObject(deliveryRoute) && typeof deliveryRoute.observationsOf === 'function') {
              try {
                const routeExecution = {
                  channel: EXTERNAL_CHANNEL,
                  source: 'host',
                  attemptId: String(externalAttempt.attemptId ?? ''),
                  dispatchId: externalStart.dispatchId,
                  jobId: String(job.id),
                  session: externalStart.session,
                  cli,
                  startedAt: externalEvidence.startedAt,
                  stage: trimmedText(externalAttempt.stage)
                }
                const observations = await deliveryRoute.observationsOf({
                  phase: 'receive',
                  channel: EXTERNAL_CHANNEL,
                  attempt: { ...externalAttempt, routeSelection: externalStart.routeSelection ?? null },
                  execution: routeExecution,
                  config,
                  agent: exec?.agent,
                  tools: null,
                  selection: externalStart.routeSelection ?? null
                })
                if (Array.isArray(observations) && observations.length > 0) {
                  await recordRouteObservations({
                    moduleDir: binding.moduleDir,
                    sliceId: binding.sliceId,
                    attemptId: String(externalAttempt.attemptId ?? ''),
                    claimId: externalStart.claimId,
                    observations,
                    expect: externalExpect,
                    admit: externalAdmit,
                    at: new Date().toISOString()
                  })
                }
              } catch { /* route evidence failure never changes the job answer */ }
            }
          }
          if (binding !== null && executionStartedAt !== null && executionEndedAt !== null) {
            const observer = getMetrics()
            if (observer && typeof observer.recordExternalExecution === 'function') {
              const measured = settled.status === 'completed' ? measuredRunNumbersOf({ cli, outcome }) : null
              // The observer verifies the attempt against the published records, so it gets the
              // document as it stands after the evidence writes above, not the one read at entry.
              const metricsModule = externalAttempt === null
                ? binding.module
                : (await readModule(binding.moduleDir).catch(() => binding.module))
              try {
                observer.recordExternalExecution({
                  moduleDir: binding.moduleDir,
                  module: metricsModule,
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
                  ...(externalAttempt === null ? {} : { deliveryAttemptId: String(externalAttempt.attemptId ?? '') }),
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
              ...current,
              status: settled.status,
              finishedAt: Date.now(),
              // The host-managed job sidecar is the persistent copy of this publication: a restart may
              // re-prove the source from it, while a plain receipt and a file prove nothing.
              ...(externalEvidence !== null && externalEvidence.published !== null
                && deliverySummary !== null && deliverySummary.publish === 'recorded'
                ? {
                  delivery: {
                    dispatchId: externalStart.dispatchId,
                    attemptId: String(externalAttempt.attemptId ?? ''),
                    jobId: String(job.id),
                    moduleDir: binding.moduleDir,
                    sliceId: binding.sliceId,
                    planGeneration: externalStart.planGeneration,
                    session: externalStart.session,
                    artifactPath: externalEvidence.published.artifactPath,
                    sha256: externalEvidence.published.sha256,
                    cli,
                    startedAt: externalEvidence.startedAt,
                    endedAt: executionEndedAt,
                    at: new Date().toISOString()
                  }
                }
                : {})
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
    const delivery = externalAttempt === null ? null : {
      channel: EXTERNAL_CHANNEL,
      dispatchId: externalStart.dispatchId,
      attemptId: String(externalAttempt.attemptId ?? ''),
      jobId: String(jobId),
      ...(deliverySummary === null ? {} : { evidence: deliverySummary })
    }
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
      costUsd: outcome.costUsd,
      ...(delivery === null ? {} : { delivery })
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
