/**
 * How the delivery attempts of one Slice stand, read from the persisted records alone.
 *
 * The status answer and the passive side of the attempt reminder need the same facts: which attempt is
 * still out, how long the host's own start record says it has been out, and which attempt has no
 * trusted start at all. Nothing here reads the host scheduler, dispatches anything or changes a record.
 * A caller that wants a timer arranged goes through the dispatch-reminder module, which uses the same
 * pure judgement of when a reminder would be due.
 *
 * Only a complete, trusted host run can make an attempt late: a `hostStart` that kept a time but lost
 * the run identity proves nothing, so the attempt stays "待核实" instead of being given an invented
 * start. The configured reminder setting is what decides whether a silent attempt is late at all, so 0
 * keeps the whole timeout side quiet and only lists what is recorded.
 */

import { basename } from 'node:path'
import { toSlash } from './fs-utils.js'
import { hasTrustedStart } from './delivery-binding.js'
import { externalRunOf } from './delivery-external.js'
import { isTeamDelivery } from './delivery-contract.js'
import { convergenceReminderMinutes } from './taskbook.js'
import { TERMINAL_STATUSES } from './workflow.js'

const MINUTE_MS = 60_000
/** Attempt statuses that still stand for work which may be out. */
const ACTIVE_STATUSES = Object.freeze(['reserved', 'running', 'unknown'])
const RECEIVED_STATUS = 'received'
/** Attempt statuses that are history only: their own result never becomes current again. */
const CLOSED_STATUSES = Object.freeze(['cancelled', 'replaced'])
/** Slice statuses in which no dispatch of the delivery protocol is still out. */
const ENDED_SLICE_STATUSES = Object.freeze([...TERMINAL_STATUSES, 'delivered'])

/** How one attempt reads on the status line. */
export const ATTEMPT_STATES = Object.freeze({
  received: 'received',
  inFlight: 'in-flight',
  overdue: 'overdue',
  pending: 'pending',
  closed: 'closed'
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Milliseconds of a clock value, or NaN. */
function clockMsOf(value) {
  if (value instanceof Date) return value.getTime()
  if (value === undefined || value === null) return NaN
  return Date.parse(String(value))
}

/** The plan generation of one module document, as the records count it. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** Whether one Slice status means the work of the delivery protocol is over. */
function sliceEndedOf(slice) {
  return ENDED_SLICE_STATUSES.includes(textOf(slice?.status))
}

/**
 * Whether one attempt record still stands for work that may be out.
 * @param attempt - one attempt record of `slice.deliveryV2.attempts`
 * @returns true for a reserved, running or unknown attempt
 */
export function attemptInFlightOf(attempt) {
  return ACTIVE_STATUSES.includes(textOf(attempt?.status))
}

/**
 * The host's own observation of one attempt's real start, or null when the record cannot prove one.
 *
 * Only a complete, persisted `hostStart` carries that moment: it is written when the host tied a full
 * run to this attempt, so a record with no run, a bare time, a run of another Slice or of another plan
 * generation proves nothing about when (or whether) the work started. The returned moment is the
 * host's own, never the time of an action call.
 * @param attempt - one attempt record
 * @returns `{ observedAt, ms }` in milliseconds since the epoch, or null
 */
export function trustedStartOf(attempt) {
  if (!isPlainObject(attempt) || !hasTrustedStart(attempt)) return null
  // An external attempt is timed by the boundaries its runner reported, never by a child session. The
  // channel alone decides this, so a broken external record cannot borrow a built-in start time either.
  if (textOf(attempt?.channel) === 'external') {
    const run = externalRunOf(attempt)
    if (run === null) return null
    const ms = clockMsOf(run.startedAt)
    if (!Number.isFinite(ms)) return null
    return { observedAt: run.startedAt, ms }
  }
  const start = isPlainObject(attempt.hostStart) ? attempt.hostStart : null
  if (start === null) return null
  const observedAt = textOf(start.observedAt)
  const ms = clockMsOf(observedAt)
  if (observedAt === '' || !Number.isFinite(ms)) return null
  // The persisted run carries the Slice and plan generation it was recorded under: a run that lost
  // them, or that belongs to another Slice or plan, can never time this attempt.
  const sliceId = textOf(attempt.sliceId)
  const generation = Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null
  if (sliceId === '' || textOf(start.sliceId) !== sliceId) return null
  if (generation === null || !Number.isInteger(start.planGeneration) || start.planGeneration !== generation) {
    return null
  }
  return { observedAt, ms }
}

/**
 * When one attempt's reminder would be due, from its trusted start and the configured setting.
 *
 * A moment that already passed is reported as expired instead of being moved: a reminder must not
 * claim a time that the records do not support.
 * @param attempt - one attempt record
 * @param options - `{ limit, now }`; `limit` in minutes, `now` is the clock reading of the caller
 * @returns `{ startMs, fireAtMs, fireAt, expired }`, or null when no timer may be derived
 */
export function attemptReminderWindowOf(attempt, { limit = 0, now = null } = {}) {
  const minutes = Number(limit)
  if (!Number.isInteger(minutes) || minutes <= 0) return null
  const start = trustedStartOf(attempt)
  if (start === null) return null
  const nowMs = clockMsOf(now)
  const fireAtMs = start.ms + minutes * MINUTE_MS
  return {
    startMs: start.ms,
    fireAtMs,
    fireAt: new Date(fireAtMs).toISOString(),
    expired: Number.isFinite(nowMs) && fireAtMs <= nowMs
  }
}

/**
 * Whether one closed attempt still holds its dispatch allowance, read the conservative way.
 *
 * A record that lost its budget flags is not proof that anything was released: it keeps counting as a
 * reservation, exactly as the balance and the reconcile read it. A received or proven-started attempt
 * counts as spent, which is never refunded by a guess.
 * @param attempt - one attempt record
 * @returns true when the record still holds one unit of the allowance
 */
function reservationHeldOf(attempt) {
  const budget = attempt?.budget
  if (isPlainObject(budget) && typeof budget.reserved === 'boolean') return budget.reserved
  return !(textOf(attempt?.status) === RECEIVED_STATUS || trustedStartOf(attempt) !== null)
}

/**
 * One attempt as the status line and the passive reminder read it.
 *
 * The categories are exclusive: a closed attempt is history, a received one is done, an in-flight one
 * with a trusted start is either late or not, and an in-flight one without that start stays pending
 * because the records cannot prove when it began. Lateness is defined by the configured setting, so a
 * zero setting never reports one.
 * @param attempt - one attempt record
 * @param options - `{ limit, nowMs, fallbackGeneration }`
 * @returns the observation, or null when the record has no usable attempt number
 */
export function attemptObservationOf(
  attempt, { limit = 0, nowMs = NaN, fallbackGeneration = 1 } = {}
) {
  const attemptId = textOf(attempt?.attemptId)
  if (attemptId === '') return null
  const status = textOf(attempt?.status)
  const start = trustedStartOf(attempt)
  const base = {
    attemptId,
    taskId: textOf(attempt?.taskId),
    sliceId: textOf(attempt?.sliceId),
    planGeneration: Number.isInteger(attempt?.planGeneration) ? attempt.planGeneration : fallbackGeneration,
    role: textOf(attempt?.role),
    part: attempt?.part ?? null,
    round: Number.isInteger(attempt?.round) ? attempt.round : null,
    channel: textOf(attempt?.channel) || 'builtin',
    closedStatus: CLOSED_STATUSES.includes(status) ? status : '',
    replacedBy: textOf(attempt?.replacedBy),
    trustedAt: start === null ? '' : start.observedAt,
    trusted: start !== null,
    minutes: 0,
    late: false,
    holdsReservation: reservationHeldOf(attempt)
  }
  if (status === RECEIVED_STATUS) return { ...base, state: ATTEMPT_STATES.received }
  if (CLOSED_STATUSES.includes(status) || !ACTIVE_STATUSES.includes(status)) {
    return { ...base, state: ATTEMPT_STATES.closed }
  }
  if (start === null || !Number.isFinite(nowMs)) return { ...base, state: ATTEMPT_STATES.pending }
  const minutes = Math.max(0, Math.floor((nowMs - start.ms) / MINUTE_MS))
  const late = Number(limit) > 0 && minutes >= Number(limit)
  return {
    ...base,
    minutes,
    late,
    state: late ? ATTEMPT_STATES.overdue : ATTEMPT_STATES.inFlight
  }
}

/**
 * The whole module as the attempt status reads it: every Slice that runs the delivery protocol, with
 * its own attempts. Slices of the old flows are not part of this report at all, so the legacy dispatch
 * line keeps being the only summary of them.
 * @param module - the module document
 * @param config - plugin config (`convergenceReminderMinutes`; 0 keeps the timeout side quiet)
 * @param now - clock value in the shape `currentTime` returns
 * @returns `{ limit, slices, attempts, inFlight, overdue, pending, received, closed, broken, present }`
 */
export function attemptObservationReportOf(module, config, now) {
  const limit = convergenceReminderMinutes(config)
  const nowMs = clockMsOf(now)
  const fallbackGeneration = generationOf(module)
  const slices = []
  const broken = []
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    if (!isTeamDelivery(slice)) continue
    const records = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : null
    if (records === null) {
      broken.push(textOf(slice?.id))
      continue
    }
    const entries = records
      .map((attempt) => attemptObservationOf(attempt, { limit, nowMs, fallbackGeneration }))
      .filter((entry) => entry !== null)
      .map((entry) => ({
        ...entry,
        sliceId: entry.sliceId === '' ? textOf(slice?.id) : entry.sliceId,
        // The Slice status is part of the identity a reader needs: an ended Slice keeps its history but
        // no attempt of it may still be treated as work that will answer on its own.
        sliceEnded: sliceEndedOf(slice)
      }))
    if (entries.length === 0) continue
    slices.push({ sliceId: textOf(slice?.id), entries })
  }
  const attempts = slices.flatMap((slice) => slice.entries.map((entry) => ({ ...entry, sliceId: entry.sliceId || slice.sliceId })))
  return {
    limit,
    slices,
    attempts,
    inFlight: attempts.filter((entry) => entry.state === ATTEMPT_STATES.inFlight),
    overdue: attempts.filter((entry) => entry.state === ATTEMPT_STATES.overdue),
    pending: attempts.filter((entry) => entry.state === ATTEMPT_STATES.pending),
    received: attempts.filter((entry) => entry.state === ATTEMPT_STATES.received),
    closed: attempts.filter((entry) => entry.state === ATTEMPT_STATES.closed),
    broken,
    present: attempts.length > 0 || broken.length > 0
  }
}

/** One attempt named the way the operator reads it: Slice, plan generation, number, task and role. */
function attemptLabelOf(entry) {
  const role = entry.role === 'reviewer'
    ? 'Reviewer'
    : (entry.role === 'designer' ? 'Designer' : (entry.role === 'tasker' ? 'Tasker' : textOf(entry.role) || '执行者'))
  const slice = textOf(entry.sliceId) || '片未写'
  const generation = Number.isInteger(entry.planGeneration) ? `第 ${entry.planGeneration} 代` : '代次未写'
  const task = textOf(entry.taskId) === '' ? '任务未写' : `任务 ${textOf(entry.taskId)}`
  const part = entry.part === null || entry.part === undefined ? '' : `，段 ${String(entry.part)}`
  const round = entry.round === null ? '' : `，第 ${entry.round} 轮`
  const channel = entry.channel === 'external' ? '，外部执行' : ''
  return `${slice} ${generation} ${textOf(entry.attemptId)}（${role}，${task}${part}${round}${channel}）`
}

/** How one closed attempt reads: what it became, and whether it still holds the allowance. */
function closedAttemptTextOf(entry) {
  const label = attemptLabelOf(entry)
  const state = entry.closedStatus === 'replaced'
    ? `已取消，被 ${entry.replacedBy || '另一次尝试'} 替换`
    : (entry.closedStatus === 'cancelled' ? '已取消' : '已结束')
  const named = `${label} ${state}`
  const reservation = entry.holdsReservation === true
    ? (entry.trusted === true
      ? '，预占还在但已经证实启动过'
      : '，取消时没能证实没有启动，预占还占着额度')
    : ''
  return `${named}${reservation}`
}

/**
 * The one line `status` adds about the team delivery attempts, or null when this module has none.
 *
 * It never judges an attempt dead: an overdue entry only says the configured moment has passed, and
 * the sentence after the list names the one next step the Lead may take. A module that only carries
 * old-flow Slices produces no line here, so its status output stays exactly as it was.
 * @param report - `attemptObservationReportOf()` result
 * @returns one Chinese line (possibly several lines), or null
 */
export function attemptObservationStatusText(report) {
  if (!isPlainObject(report) || report.present !== true) return null
  const limit = Number(report.limit ?? 0)
  const parts = []
  for (const entry of report.overdue) {
    parts.push(`⏰ 超时 ${attemptLabelOf(entry)}，已 ${entry.minutes} 分钟，设定 ${limit} 分钟`)
  }
  for (const entry of report.inFlight) {
    parts.push(`在途 ${attemptLabelOf(entry)}，已 ${entry.minutes} 分钟${limit > 0 ? `，设定 ${limit} 分钟` : ''}`)
  }
  for (const entry of report.pending) {
    parts.push(`待核实 ${attemptLabelOf(entry)}，记录里还没有可信的启动时间`)
  }
  // Received attempts are named one by one: a bare count would not say which attempt came back, and
  // attempt numbers repeat across Slices and plans.
  for (const entry of report.received) {
    parts.push(`已收 ${attemptLabelOf(entry)}`)
  }
  const lines = [parts.length > 0 ? `交付尝试：${parts.join('；')}。` : '交付尝试：没有在途的。']
  if (report.overdue.length > 0) {
    lines.push('超时只提示，不判定这些尝试已经失败；先用 send_message 问一下进展，不要自行重派。')
  } else if (limit <= 0 && (report.inFlight.length > 0 || report.pending.length > 0)) {
    lines.push('超时提醒已关闭：这里只列出记录里的在途和待核实尝试。')
  }
  if (report.closed.length > 0) {
    lines.push(`交付尝试的历史（不再算在途）：${report.closed.map(closedAttemptTextOf).join('；')}。`)
  }
  if (report.broken.length > 0) {
    lines.push(`交付记录读不出来：${report.broken.join('、')}；先核对 module.json，不要按旧记录继续。`)
  }
  return lines.join('\n')
}

/**
 * The title of one attempt reminder. A long module name may not push it past the host limit, because
 * an over-long title is refused and the reminder would silently never be arranged.
 * @param options - `{ module, moduleDir, sliceId, attemptId }`
 * @returns a title of at most 120 characters
 */
export function attemptReminderTitleOf({ module, moduleDir, sliceId, attemptId } = {}) {
  const moduleName = typeof module?.module === 'string' && module.module !== ''
    ? module.module
    : basename(String(moduleDir ?? ''))
  const chars = Array.from(`超时提醒：${moduleName} ${String(sliceId ?? '')} ${String(attemptId ?? '')}`.trim())
  return chars.length > 120 ? chars.slice(0, 120).join('') : chars.join('')
}

/**
 * The prompt the Lead wakes up to for one delivery attempt.
 *
 * It has to be usable without opening the module document, and it has to say what to do first: the
 * reminder may arrive late, after the attempt was received, cancelled or replaced, so the Lead is told
 * to re-check the very generation and attempt number it names. The plugin never re-dispatches by
 * itself, and the text says so, so a stale reminder can never start work again.
 * @param options - `{ module, moduleDir, sliceId, planGeneration, attemptId, taskId, role, startedAt,
 *   limit }`
 * @returns the reminder text
 */
export function attemptReminderPromptOf({
  module, moduleDir, sliceId, planGeneration, attemptId, taskId, role, startedAt, limit
} = {}) {
  const moduleName = typeof module?.module === 'string' && module.module !== ''
    ? module.module
    : basename(String(moduleDir ?? ''))
  const task = textOf(taskId) === '' ? '没写' : textOf(taskId)
  const shownRole = textOf(role) === '' ? '没写' : textOf(role)
  const generation = Number.isInteger(planGeneration) ? planGeneration : 1
  return [
    `到点提醒：${moduleName} 的 ${String(sliceId ?? '')} 第 ${generation} 代计划里，`
      + `交付尝试 ${String(attemptId ?? '')}（任务 ${task}，角色 ${shownRole}）自 ${String(startedAt ?? '')} 起`
      + `已经 ${Number(limit)} 分钟没有交回。`,
    `模块目录：${toSlash(moduleDir)}`,
    `先按模块、片、计划代次和尝试编号复核：用 slice_module 的 status 或 delivery-attempt 的 reconcile 看 `
      + `${String(attemptId ?? '')} 是不是还在途。它已经交回、已经取消、已经被替换，或者模块已经换了计划代次，`
      + '这条提醒就作废，不要按它行动，也不要据此重新派发。',
    '如果它确实还在途：用 list_agents 看子智能体还在不在，用 send_message 问一下进展。'
      + '是否重派由用户决定；不要自行释放或退还额度，也不要宣告这一次尝试已经结束。'
  ].join('\n')
}
