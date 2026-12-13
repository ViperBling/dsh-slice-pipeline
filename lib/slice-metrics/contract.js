/**
 * Fixed vocabulary of the development-statistics query: route names, response version, warning and
 * error codes with their exact user-facing sentences, resource limits, and the projection helpers
 * that keep a stored record from reaching the browser as-is.
 *
 * The browser only ever sees what this file allows: a fixed code, a fixed sentence, a bounded and
 * path-free text projection. Upstream error text and stored record objects never cross this boundary.
 */

import { MODULE_NAME, WINDOWS_RESERVED_NAME } from '../slice-module/ids.js'
import { DELIVERED_STATUSES, TERMINAL_STATUSES } from '../slice-module/workflow.js'
import { instantOf } from './intervals.js'

export { MODULE_NAME, WINDOWS_RESERVED_NAME, DELIVERED_STATUSES, TERMINAL_STATUSES }

/** Version of the two response bodies; the browser checks it before reading anything. */
export const SCHEMA_VERSION = 1

/** Version of one sidecar process-evidence partition file. */
export const CAPTURE_SCHEMA_VERSION = 1

/** Every result is reconstructed from records that already exist. */
export const DATA_SOURCE = 'history-only'

/** Exact shared-channel routes and the endpoints the browser calls on them. */
export const ROUTE_ENDPOINTS = Object.freeze({
  listModules: 'slice-metrics.list-modules',
  moduleDetail: 'slice-metrics.module-detail'
})

/** Path of each exact route below the shared `/api` channel. */
export const ROUTE_PATHS = Object.freeze({
  listModules: `/api/${ROUTE_ENDPOINTS.listModules}`,
  moduleDetail: `/api/${ROUTE_ENDPOINTS.moduleDetail}`
})

/** Stable warning codes; a code, not a record, travels to the browser. */
export const WARNING_CODES = Object.freeze({
  recordUnavailable: 'record-unavailable',
  sourceUnavailable: 'source-unavailable',
  limitReached: 'limit-reached',
  evidenceIncomplete: 'evidence-incomplete'
})

/** The one fixed sentence of each warning code. */
export const WARNING_TEXT = Object.freeze({
  'record-unavailable': '有一份模块记录读不出来或归属无法确认，已跳过。',
  'source-unavailable': '有模块目录读不出来，这一处的模块这次没有列出。',
  'limit-reached': '数据量超过本次查询的上限，结果可能不完整。',
  'evidence-incomplete': '部分历史证据读不出来，相关数字只按能读到的内容计算。'
})

/** Business failure codes; all of them carry the documented `slice-metrics/` prefix. */
export const ERROR_CODES = Object.freeze({
  invalidArgument: 'slice-metrics/invalid-argument',
  hostUnavailable: 'slice-metrics/host-unavailable',
  workspaceNotFound: 'slice-metrics/workspace-not-found',
  workspaceUnreadable: 'slice-metrics/workspace-unreadable',
  moduleNotFound: 'slice-metrics/module-not-found',
  moduleCorrupted: 'slice-metrics/module-corrupted',
  busy: 'slice-metrics/busy',
  limitExceeded: 'slice-metrics/limit-exceeded'
})

/** The one fixed sentence of each error code (no path, no exception text). */
export const ERROR_TEXT = Object.freeze({
  'slice-metrics/invalid-argument': '请求参数无效。',
  'slice-metrics/host-unavailable': '这个宿主没有提供统计所需的登记服务。',
  'slice-metrics/workspace-not-found': '没有这个工作区。',
  'slice-metrics/workspace-unreadable': '这个工作区的目录读不出来。',
  'slice-metrics/module-not-found': '没有这个模块。',
  'slice-metrics/module-corrupted': '这个模块的记录损坏，读不出统计。',
  'slice-metrics/busy': '统计请求太多，请稍后重试。',
  'slice-metrics/limit-exceeded': '数据量超过上限，这次没有能交付的结果。'
})

/**
 * Hard resource limits. Every one is a whole-request budget, so a large module can never turn one
 * page opening into an unbounded scan.
 */
export const LIMITS = Object.freeze({
  /** Encoded request body (before decoding), independently of the channel's own limit. */
  requestBodyBytes: 4 * 1024,
  /** Directory entries inspected across the project and fallback roots together. */
  discoveryEntries: 256,
  /** Modules returned by the list route. */
  listModules: 128,
  /** One `module.json`. */
  moduleFileBytes: 1024 * 1024,
  /** One historical check record re-read for the old verification format. */
  checkRecordBytes: 512 * 1024,
  /** JSON bytes read by one request, including reads that later failed. */
  jsonBytes: 8 * 1024 * 1024,
  /** Historical check records probed by one request. */
  checkRecordProbes: 64,
  /** Material entries inspected for one Slice. */
  sliceMaterialEntries: 400,
  /** Material entries inspected for the whole module. */
  moduleMaterialEntries: 2048,
  /** Directory depth below a Slice directory when measuring material. */
  materialDepth: 4,
  /** Slices processed in one response. */
  slices: 128,
  /** Timed / checked / reviewed / waiting evidence entries processed by one request. */
  evidenceEntries: 8192,
  /** Projected display text length, in UTF-8 bytes. */
  textBytes: 256,
  /** Check / review rows kept per Slice and kind. */
  sliceRows: 32,
  /** Execution phase summary rows kept per Slice. */
  slicePhaseRows: 32,
  /** Check and review rows kept for the whole response. */
  responseRows: 512,
  /** Structured warnings kept by one response. */
  warnings: 12,
  /** Encoded success body of the list route. */
  listResponseBytes: 128 * 1024,
  /** Encoded success body of the detail route. */
  detailResponseBytes: 512 * 1024,
  /** Whole processing budget of one request. */
  processingMs: 3000,
  /** Concurrent statistics requests allowed for the whole plugin. */
  concurrentRequests: 2,
  /** Sidecar process-evidence records kept in one partition file. */
  captureEvents: 2048,
  /** Sidecar process-evidence partition file size ceiling, in UTF-8 bytes. */
  captureFileBytes: 512 * 1024,
  /** Maximum encoded UTF-8 size of a single process-evidence event record. */
  captureRecordBytes: 1024,
  /** Bounded in-memory queue depth for non-blocking sidecar event writes. */
  capturePendingWrites: 256,
  /** Maximum active module bindings held in memory by one collector instance. */
  captureBindings: 128,
  /** Maximum parallel partition file writes performed in background. */
  captureConcurrentWrites: 2,
  /** Maximum time spent waiting on a partition write lock before deferring. */
  captureLockWaitMs: 250,
  /** Dispatch registrations waiting for their child's task input, newest kept. */
  roleDispatches: 128,
  /** Simultaneously observed child bindings and open model attempts. */
  roleBindings: 128
})

/** The `module.status` values the contract allows. */
export const MODULE_STATUS = Object.freeze({ active: 'active', closed: 'closed' })

/** Slice statuses that are neither a known live stage nor a terminal one stay unclassified. */
export const KNOWN_SLICE_STATUSES = Object.freeze([
  'planned', 'designing', 'designed', 'implementing', 'checked', 'reviewing', 'verifying',
  'checking', 'fixing', 'reviewed', 'review-ready', 'report-ready', 'accept-ready',
  'delivered', 'accepted', 'submitted', 'finished', 'reverted', 'abandoned', 'blocked'
])

/**
 * Stop reasons that mean "the workflow is waiting for the user to decide".
 *
 * Dependency stops (`dependency-*`), technical stops and unknown reasons are deliberately absent:
 * none of them is evidence that a person was deciding anything.
 */
export const WAIT_STOP_KINDS = Object.freeze([
  'budget', 'fix-limit', 'split', 'scope', 'contract', 'review-contract', 'dispute'
])

/** Material categories; each file lands in exactly one. */
export const ARTIFACT_CATEGORIES = Object.freeze([
  'reviewPackage', 'design', 'tasks', 'checks', 'reviews', 'report', 'externalDispatch', 'other'
])

/** Fixed text of a `Completeness` value. */
export const COMPLETENESS = Object.freeze({
  complete: 'complete',
  partial: 'partial',
  missing: 'missing'
})

/** Where a Slice or module's statistics evidence came from. */
export const EVIDENCE_SOURCES = Object.freeze({
  legacy: 'legacy',
  captured: 'captured',
  mixed: 'mixed'
})

/** Explicit Slice execution lifecycle states. */
export const LIFECYCLE_STATES = Object.freeze({
  notStarted: 'not-started',
  ongoing: 'ongoing',
  ended: 'ended',
  unknown: 'unknown'
})

/** Sidecar process-evidence event kinds. */
export const CAPTURE_EVENT_KINDS = Object.freeze({
  lifecycle: 'lifecycle',
  execution: 'execution',
  leadWork: 'lead-work',
  waitGate: 'wait-gate',
  idleGate: 'idle-gate',
  round: 'round',
  artifact: 'artifact'
})

/** First terminal statuses that mark the permanent end of Slice lifecycle timing. */
export const TERMINAL_END_REASONS = Object.freeze({
  accepted: 'accepted',
  finished: 'finished',
  abandoned: 'abandoned',
  reverted: 'reverted'
})

/** Execution actor roles recorded in process evidence. */
export const ACTOR_ROLES = Object.freeze({
  lead: 'lead',
  designer: 'designer',
  tasker: 'tasker',
  reviewer: 'reviewer'
})

/** How a phase execution entry was produced. */
export const EXECUTION_SOURCES = Object.freeze({
  command: 'command',
  leadWork: 'lead-work',
  builtIn: 'built-in',
  externalClaude: 'external-claude',
  externalAntigravity: 'external-antigravity'
})

/** Outcome statuses of recorded execution events. */
export const EXECUTION_STATUSES = Object.freeze({
  passed: 'passed',
  failed: 'failed',
  timedOut: 'timed-out',
  cancelled: 'cancelled'
})

/** Workflow stages attributed in `phaseEntries`. */
export const PHASE_STAGES = Object.freeze({
  design: 'design',
  implementation: 'implementation',
  check: 'check',
  review: 'review',
  recheck: 'recheck',
  fix: 'fix',
  report: 'report',
  accept: 'accept'
})

/** Stages a completed logical round can name. `recheck` is a review of the fixed code. */
export const ROUND_STAGES = Object.freeze({
  design: 'design',
  implementation: 'implementation',
  check: 'check',
  review: 'review',
  fix: 'fix',
  recheck: 'recheck'
})

/** Fixed outcomes of one completed round; only a really accepted delivery or review receipt counts. */
export const ROUND_RESULTS = Object.freeze({ completed: 'completed' })

/** Open/close phase of a durable gate event. */
export const GATE_PHASES = Object.freeze({
  open: 'open',
  close: 'close'
})

/** Explicit user-wait gate categories. */
export const WAIT_GATE_KINDS = Object.freeze({
  designConfirm: 'design-confirm',
  highRiskConfirm: 'high-risk-confirm',
  delivered: 'delivered',
  stop: 'stop'
})

/** Explicit known-idle gate categories. */
export const IDLE_GATE_KINDS = Object.freeze({
  readyForReview: 'ready-for-review',
  readyForReport: 'ready-for-report',
  readyForConfirmSkip: 'ready-for-confirm-skip'
})

/**
 * The character a path token may follow. Anything that is not a letter, a digit or a character of a
 * path itself opens a token: that includes every punctuation mark, so a path inside Chinese quotes or
 * after a colon is recognised too instead of only the ASCII separators.
 */
const TOKEN_BREAK = '[^\\p{L}\\p{N}._/~\\\\-]'

/** Absolute-path shapes that must never reach the browser inside a display text. */
const PATH_LIKE_PATTERNS = [
  // POSIX absolute path: a leading `/` after a token break, not a multi-slash root or a space-separated slash.
  new RegExp(`(?:^|${TOKEN_BREAK})\\/(?![/\\\\\\s])`, 'u'),
  // A root written with two or more slashes (`//server/share`, `///tmp/project`, `\\server\share`, `\\/server/share`).
  new RegExp(`(?:^|${TOKEN_BREAK})[\\\\/]{2,}(?![\\\\/\\s])`, 'u'),
  // Windows drive path: `C:/...`, `C:\...`, or mixed/repeated separators such as `C:\\/...`.
  new RegExp(`(?:^|${TOKEN_BREAK})[A-Za-z]:[\\\\/]+`, 'u'),
  // Home-relative path: `~/...` or `~\...`.
  new RegExp(`(?:^|${TOKEN_BREAK})~[\\\\/]\\S`, 'u')
]

/**
 * Whether a piece of text contains something shaped like an absolute path.
 * @param text - candidate text
 * @returns true when a path shape is present
 */
export function looksLikeAbsolutePath(text) {
  if (typeof text !== 'string' || text === '') return false
  return PATH_LIKE_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * Truncate a string so its UTF-8 encoding fits a byte budget without splitting a code point.
 * @param text - input text
 * @param maxBytes - byte budget
 * @returns the truncated text
 */
export function truncateUtf8(text, maxBytes) {
  const source = String(text ?? '')
  if (Buffer.byteLength(source, 'utf8') <= maxBytes) return source
  let out = ''
  let used = 0
  for (const character of source) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) break
    out += character
    used += size
  }
  return out
}

/**
 * Project one stored display text: single line, bounded, and never carrying an absolute path.
 * @param value - stored value
 * @returns the safe text, or null when there is nothing safe to show
 */
export function safeText(value) {
  if (typeof value !== 'string') return null
  const oneLine = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (oneLine === '') return null
  if (looksLikeAbsolutePath(oneLine)) return null
  return truncateUtf8(oneLine, LIMITS.textBytes)
}

/**
 * Project one stored timestamp: a defined ISO-8601 instant, rendered as canonical ISO text.
 *
 * The stored spelling is never passed through: it may be longer than the field budget, or use a
 * spelling that only happens to parse. An unusable value becomes null instead of being repaired.
 * @param value - stored value
 * @returns canonical ISO text, or null
 */
export function safeTimestamp(value) {
  const instant = instantOf(value)
  if (instant === null) return null
  const iso = new Date(instant).toISOString()
  return iso.length <= LIMITS.textBytes ? iso : null
}

/**
 * Project one name that must match a fixed vocabulary.
 * @param value - stored value
 * @param allowed - allowed strings
 * @returns the value when it is allowed, otherwise null
 */
export function safeEnum(value, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : null
}

/**
 * Project one Slice id from a stored dependency list.
 * @param value - stored value
 * @returns the id when it has the Slice / sub-Slice shape
 */
export function safeSliceId(value) {
  // The hyphen belongs to every sub-part form: a single letter, `-SE` or `-SP` after the hyphen.
  return typeof value === 'string' && /^S\d{2}(?:-[a-z]|-SE|-SP)?$/.test(value) ? value : null
}

/**
 * Project one Slice capture id stored on `slice.metricsCapture.id`.
 * @param value - candidate capture id
 * @returns validated ASCII identifier or null
 */
export function safeCaptureId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null
}

/**
 * Normalize one timestamp to canonical UTC ISO-8601 millisecond format, or null when invalid.
 * @param value - candidate instant string
 * @returns canonical ISO string or null
 */
export function safeCanonicalIso(value) {
  const ms = instantOf(value)
  return ms === null ? null : new Date(ms).toISOString()
}

/**
 * Whether one validated part id belongs to the target Slice: the Slice id itself or one of its sub-parts.
 * @param part - validated part id
 * @param sliceId - validated Slice id
 * @returns true when the part names this Slice or one of its sub-parts
 */
export function partBelongsToSlice(part, sliceId) {
  if (part === null || typeof sliceId !== 'string' || sliceId === '') return false
  if (part === sliceId) return true
  return part.startsWith(`${sliceId}-`) && safeSliceId(part) !== null
}

/**
 * Project one count-like value: a non-negative safe integer, or null.
 * @param value - stored value
 * @returns the count or null
 */
export function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Project one ratio into 0–1.
 * @param value - candidate ratio
 * @returns the ratio, or null when it cannot be stated
 */
export function safeRatio(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.min(1, value)
}

/**
 * One warning record of a fixed code.
 * @param code - one of `WARNING_CODES`
 * @returns the wire warning
 */
export function warningOf(code) {
  return { code, message: WARNING_TEXT[code] ?? '' }
}

/**
 * One business failure result for a fixed error code.
 * @param code - one of `ERROR_CODES`
 * @returns the `result` field of a server-response envelope
 */
export function failureOf(code) {
  return { ok: false, error: { code, message: ERROR_TEXT[code] ?? '', details: {} } }
}
