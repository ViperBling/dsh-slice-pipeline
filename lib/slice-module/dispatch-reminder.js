/**
 * The at-a-glance reminder of one dispatched subagent, kept by the host scheduler.
 *
 * A dispatch answer only reaches the Lead once; a child that never answers leaves the Lead waiting in an
 * idle turn where no answer of this plugin will ever ask it again. This module turns the dispatch watch
 * the actions already write into a one-shot host reminder, and cancels it again as soon as the watch is
 * settled. Everything here is a reminder on top of the dispatch: the dispatch itself has already been
 * committed when any of these functions run, so no failure of the host scheduler may turn a dispatch
 * into a failed action.
 */

import { basename } from 'node:path'
import { toSlash } from './fs-utils.js'
import { readModule, updateModule } from './store.js'
import { suspensionStateOf } from './delivery-suspension.js'
import { convergenceReminderMinutes, dispatchWatchOf, dispatchWatchScheduleIdOf } from './taskbook.js'
import { TERMINAL_STATUSES } from './workflow.js'
import {
  attemptInFlightOf, attemptReminderPromptOf, attemptReminderTitleOf, attemptReminderWindowOf
} from './delivery-observation.js'

const MINUTE_MS = 60_000
/** Longest title the host scheduler accepts; a longer one is refused as an invalid input. */
const MAX_TITLE_LENGTH = 120
/** How often a write is re-read and re-judged after another session changed the module. */
const ATTEMPT_WRITE_TRIES = 3
/** A module revision conflict reported by `updateModule`. */
const VERSION_CONFLICT = /别的会话刚改过这个模块/
/** The marker of a second write that found nothing left to change; it must not bump the revision. */
const NOTHING_TO_CHANGE = new Error('这次没有需要记录的到点提醒')

/** Clock reading of a dispatch watch value, or NaN. */
function startedMsOf(watch) {
  return Date.parse(String(watch?.at ?? ''))
}

function reasonOf(error) {
  return String(error?.message ?? error ?? '未知错误')
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The Session the Lead is talking from: the real host keeps it on the Agent, while test doubles and
 * some older shapes only carry the Agent id. Both are the same value on the real host.
 * @param agent - the calling Agent record
 * @returns the session id, or an empty string when the caller cannot be identified
 */
function sessionIdOf(agent) {
  const sessionId = agent?.session?.id
  if (typeof sessionId === 'string' && sessionId.trim() !== '') return sessionId.trim()
  const id = agent?.id
  return typeof id === 'string' ? id.trim() : ''
}

/** Whether a host value is the scheduler service this module can use at all. */
function hasScheduleService(schedule) {
  return schedule !== null && typeof schedule === 'object'
    && typeof schedule.create === 'function' && typeof schedule.edit === 'function'
}

/** A trimmed non-negative integer id out of whatever the host returned, or an empty string. */
function createdIdOf(created) {
  const id = created?.id
  return typeof id === 'string' ? id.trim() : ''
}

/**
 * The title of one reminder. A long module name or subagent name may not push it past the host limit,
 * because an over-long title is refused and the reminder would silently never be arranged.
 * @param options - `{ module, moduleDir, sliceId, name }`
 * @returns a title of at most 120 characters
 */
function reminderTitleOf({ module, moduleDir, sliceId, name }) {
  const moduleName = typeof module?.module === 'string' && module.module !== ''
    ? module.module
    : basename(String(moduleDir ?? ''))
  const chars = Array.from(`超时提醒：${moduleName} ${String(sliceId ?? '')} ${String(name ?? '')}`.trim())
  return chars.length > MAX_TITLE_LENGTH ? chars.slice(0, MAX_TITLE_LENGTH).join('') : chars.join('')
}

/**
 * The prompt the Lead wakes up to. It has to say everything the Lead needs to act without reading the
 * module document: which module and Slice, which child, how long it has been silent and what to do next.
 * @param options - `{ moduleDir, sliceId, watch, limit }`
 * @returns the reminder text
 */
function reminderPromptOf({ moduleDir, sliceId, watch, limit }) {
  const part = watch.part === null
    ? ''
    : `（段 ${watch.part}${watch.round === null ? '' : `，第 ${watch.round} 轮`}）`
  const role = watch.role === 'reviewer' ? 'Reviewer' : (watch.role === 'designer' ? 'Designer' : 'Tasker')
  return [
    `到点提醒：${sliceId}${part} 的内置${role} \`${watch.name}\` 是 ${watch.at} 派出的，到现在已经 ${limit} 分钟还没交回（设定值 ${limit} 分钟）。`,
    `模块目录：${toSlash(moduleDir)}`,
    `Slice 编号：${String(sliceId ?? '')}`,
    `子智能体：${String(watch.name ?? '')}`,
    '先用 `list_agents` 看一眼它是在跑还是已经没了；还在跑就用 `send_message` 问一下进展，已经不在了就决定要不要重派。',
    '如果对应结果已经收件，这条提醒可以忽略。'
  ].join('\n')
}

/**
 * Cancel one reminder the host scheduler keeps. Never throws: a reminder that cannot be deleted is
 * reported, but the caller that already committed a dispatch must not fail because of it.
 * @param options - `{ schedule, scheduleId, sessionId }`
 * @returns `{ ok, skipped, reason? }`; `skipped` means there was nothing usable to cancel
 */
export async function cancelDispatchReminder({ schedule, scheduleId, sessionId } = {}) {
  const id = typeof scheduleId === 'string' ? scheduleId.trim() : ''
  if (id === '') return { ok: false, skipped: true }
  if (schedule === null || schedule === undefined || typeof schedule.edit !== 'function') {
    return { ok: false, skipped: true }
  }
  const actor = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
  try {
    // `actorSessionId` is the Lead itself, so the host does not push a change notice into the Lead's own
    // conversation for every timer this plugin arranges or drops. No signal: a cancellation must land.
    const result = await schedule.edit({ id, action: 'delete' }, actor)
    if (result?.deleted === true) return { ok: true, skipped: false }
    return { ok: false, skipped: false, code: String(result?.code ?? '') }
  } catch (error) {
    return { ok: false, skipped: false, reason: reasonOf(error) }
  }
}

/**
 * Cancel the reminder of a dispatch watch that a committed action has just settled. Only a watch that
 * really lost its schedule id is cancelled: a delivery of an older part leaves the running watch exactly
 * as it is, so the child that is still out keeps its reminder.
 * @param options - `{ context, agent, previousScheduleId, sliceAfter }`
 * @returns `{ state }` describing what happened
 */
export async function cancelClearedReminder({ context, agent, previousScheduleId, sliceAfter } = {}) {
  const before = typeof previousScheduleId === 'string' ? previousScheduleId.trim() : ''
  if (before === '') return { state: 'nothing' }
  if (dispatchWatchScheduleIdOf(sliceAfter) === before) return { state: 'kept' }
  const sessionId = sessionIdOf(agent ?? context?.exec?.agent)
  const result = await cancelDispatchReminder({ schedule: context?.schedule, scheduleId: before, sessionId })
  return { state: result.ok === true ? 'cancelled' : 'cancel-failed', result }
}

/**
 * The sentence a dispatch answer adds about the reminder, or null when there is nothing to say. The three
 * degraded states keep the old passive sentence as their prefix, so an answer that used to mention asking
 * for progress still does.
 * @param outcome - one `armDispatchReminder` result
 * @returns a Chinese sentence, or null
 */
export function dispatchReminderNote(outcome) {
  const state = outcome?.state
  const name = typeof outcome?.name === 'string' ? outcome.name : ''
  if (state === 'scheduled') {
    return `已安排到点提醒：派出后 ${outcome.limit} 分钟（${outcome.fireAt}）若子智能体 \`${name}\` 还没交回，`
      + '会在当前会话主动提醒你用 send_message 问进展或重派；收件后自动取消。'
  }
  if (state === 'unavailable') {
    return `派出后 ${outcome.limit} 分钟还没交回，就用 send_message 问一下进展`
      + '（宿主没有 schedule 服务或拿不到当前会话，到点提醒不可用，仍用后续动作返回里的被动横幅和 status 的「在途派发」行提醒）。'
  }
  if (state === 'failed') {
    return `派出后 ${outcome.limit} 分钟还没交回，就用 send_message 问一下进展`
      + `（安排到点提醒失败：${String(outcome.reason ?? '未知错误')}；`
      + '到点提醒不可用，仍用后续动作返回里的被动横幅和 status 的「在途派发」行提醒）。'
  }
  if (state === 'persist-failed') {
    const rollback = outcome.rolledBack === true
      ? '已撤掉这条提醒以免遗留'
      : '也没能撤掉这条提醒，需要人工到 schedule 里删掉它'
    return `派出后 ${outcome.limit} 分钟还没交回，就用 send_message 问一下进展`
      + `（到点提醒创建后没能记进模块状态，${rollback}：${String(outcome.reason ?? '未知错误')}；`
      + '到点提醒不可用，仍用后续动作返回里的被动横幅和 status 的「在途派发」行提醒）。'
  }
  if (state === 'suspended') {
    return `这一片正在挂起或停写待核，未安排到点提醒（${String(name || '这次派发')}）；`
      + '恢复后会按原派发记录重新核对是否补排提醒，暂停期不会自动唤醒。'
  }
  return null
}

/**
 * Arrange the one-shot reminder of a dispatch that has just been committed, or cancel only its
 * predecessor when there is nothing to arrange.
 *
 * The commit order is the point of this function: the dispatch itself is already on disk, so a missing
 * scheduler, a refused create or a failed write of the timer may only degrade the answer. A timer that
 * was created but could not be recorded is deleted again right away, so no reminder outlives the record
 * that would ever cancel it.
 * @param options - `{ moduleDir, module, sliceId, committedRevision, previousScheduleId, context, agent,
 *   signal }`; `module` is the document as it was really published, `signal` is the one of the action
 *   that is asking (a background check has its own)
 * @returns `{ state, limit, name?, note, scheduleId?, fireAt?, reason?, rolledBack? }`; `note` is null
 *   when the answer has nothing to say about a reminder
 */
export async function armDispatchReminder({
  moduleDir, module, sliceId, committedRevision, previousScheduleId, context, agent, signal
} = {}) {
  const schedule = context?.schedule
  const sessionId = sessionIdOf(agent ?? context?.exec?.agent)
  const limit = convergenceReminderMinutes(context?.config)
  // The timer of the previous dispatch of this Slice is dropped first: whatever happens below, one Slice
  // never keeps two live reminders for the same child.
  const previous = typeof previousScheduleId === 'string' ? previousScheduleId.trim() : ''
  if (previous !== '') await cancelDispatchReminder({ schedule, scheduleId: previous, sessionId })
  if (limit <= 0) return { state: 'disabled', limit: 0, note: null }
  const slice = (Array.isArray(module?.slices) ? module.slices : []).find((item) => item?.id === sliceId)
  const watch = dispatchWatchOf(slice)
  if (watch === null || !Number.isFinite(startedMsOf(watch))) return { state: 'skipped', limit, note: null }
  const name = watch.name
  // A Slice being suspended or suspended gets no new timer: the stop has to seal every automatic
  // wake-up, and resume re-arms what it cancelled from the original records.
  if (suspensionStateOf(slice) !== 'none') {
    const note = dispatchReminderNote({ state: 'suspended', limit, name })
    return { state: 'suspended', limit, name, note }
  }
  if (!hasScheduleService(schedule) || sessionId === '') {
    return { state: 'unavailable', limit, name, note: dispatchReminderNote({ state: 'unavailable', limit, name }) }
  }
  const fireAt = new Date(startedMsOf(watch) + limit * MINUTE_MS).toISOString()
  const title = reminderTitleOf({ module, moduleDir, sliceId, name })
  const prompt = reminderPromptOf({ moduleDir, sliceId, watch, limit })
  let created
  try {
    created = await schedule.create(
      { title, prompt, timing: { kind: 'at', at: fireAt }, target: { kind: 'session', sessionId } },
      sessionId,
      signal
    )
  } catch (error) {
    const reason = reasonOf(error)
    return { state: 'failed', limit, name, reason, note: dispatchReminderNote({ state: 'failed', limit, name, reason }) }
  }
  const scheduleId = createdIdOf(created)
  if (scheduleId === '') {
    const reason = '宿主没有返回提醒编号'
    return { state: 'failed', limit, name, reason, note: dispatchReminderNote({ state: 'failed', limit, name, reason }) }
  }
  try {
    // The timer is recorded on the very watch it belongs to, under the revision the dispatch committed:
    // a Slice that moved on in between refuses this write instead of carrying a timer for a child that is
    // already settled. The write is only accepted while the watch is still the one this call armed.
    await updateModule(moduleDir, committedRevision, (draft) => {
      const target = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
      const current = dispatchWatchOf(target)
      if (current === null) throw new Error('这次派发的记录已经不在了')
      const sameWatch = current.role === watch.role && current.name === watch.name
        && current.part === watch.part && current.round === watch.round && current.at === watch.at
      if (!sameWatch) throw new Error('这次派发的记录已经被改过')
      if (dispatchWatchScheduleIdOf(target) !== null) throw new Error('这条派发记录已经有到点提醒了')
      target.dispatchWatch = { ...current, scheduleId }
      return null
    })
  } catch (error) {
    const reason = reasonOf(error)
    const rolledBack = await cancelDispatchReminder({ schedule, scheduleId, sessionId })
    return {
      state: 'persist-failed',
      limit,
      name,
      reason,
      scheduleId,
      rolledBack: rolledBack.ok === true,
      note: dispatchReminderNote({
        state: 'persist-failed', limit, name, reason, rolledBack: rolledBack.ok === true
      })
    }
  }
  return {
    state: 'scheduled', limit, name, scheduleId, fireAt,
    note: dispatchReminderNote({ state: 'scheduled', limit, name, fireAt })
  }
}

/** The Slice one reminder call names, or null when the document no longer holds it. */
function attemptSliceOf(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : []).find((item) => textOf(item?.id) === wanted) ?? null
}

/** The one attempt record of one Slice, or null. */
function attemptRecordOf(slice, attemptId) {
  const wanted = textOf(attemptId)
  if (wanted === '') return null
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.find((item) => textOf(item?.attemptId) === wanted) ?? null
}

/** The timer the records keep for one attempt, or an empty string. */
function attemptReminderScheduleIdOf(attempt) {
  return textOf(attempt?.reminder?.scheduleId)
}

/** The plan generation a module document counts itself under. */
function planGenerationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** Whether one Slice status means the work of the delivery protocol is over. */
function sliceEndedOf(slice) {
  const status = textOf(slice?.status)
  return status === 'delivered' || TERMINAL_STATUSES.includes(status)
}

/** The clock reading of the action context, as the text a record keeps. */
function nowTextOf(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** The run identity one attempt's trusted start keeps, or null when the record cannot prove one. */
function runIdentityOf(attempt) {
  const run = isPlainRecord(attempt?.hostStart) ? attempt.hostStart : null
  if (run === null) return null
  return {
    parentSessionId: textOf(run.parentSessionId),
    childId: textOf(run.childId),
    runId: textOf(run.runId),
    messageId: textOf(run.messageId)
  }
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * What one second write is written against, fixed when the first write committed.
 *
 * The plan generation is the module's own at that moment, the attempt carries its registered plan and
 * task, and the run identity is the one the host already bound to this attempt. A later module draft
 * that no longer agrees with every one of them is a different plan, a different attempt or a different
 * run, so this timer must not land there.
 * @param options - `{ module, sliceId, attemptId }`; `module` is the document the first write published
 * @returns the expectation, or null when the record cannot name a complete attempt
 */
function attemptExpectationOf({ module, sliceId, attemptId }) {
  const slice = attemptSliceOf(module, sliceId)
  const attempt = attemptRecordOf(slice, attemptId)
  if (attempt === null) return null
  const run = runIdentityOf(attempt)
  if (run === null) return null
  if (run.parentSessionId === '' || run.childId === '' || run.runId === '' || run.messageId === '') return null
  return {
    planGeneration: planGenerationOf(module),
    sliceId: textOf(slice?.id),
    attemptId: textOf(attempt.attemptId),
    taskId: textOf(attempt.taskId),
    attemptPlanGeneration: Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null,
    status: textOf(attempt.status),
    run
  }
}

/**
 * Judge one fresh module draft against one expectation, or throw the sentence that stops this write.
 *
 * The judgement is read-only: it never changes the draft. Terminal states, another plan generation,
 * another attempt record and another run are all refusals, so a timer created for one plan can never be
 * filed under a record that meanwhile means something else.
 * @param draft - the module draft inside `updateModule`
 * @param expected - one `attemptExpectationOf` value
 * @returns `{ slice, attempt }` of the draft
 */
function requireSameAttemptOf(draft, expected) {
  if (planGenerationOf(draft) !== expected.planGeneration) {
    throw new Error('模块在这期间重新规划过（计划代次变了），这条到点提醒不记到新计划的尝试上')
  }
  if (textOf(draft?.closedAt) !== '') {
    throw new Error('模块已经结束，这条到点提醒不再记进尝试记录')
  }
  const slice = attemptSliceOf(draft, expected.sliceId)
  if (slice === null) throw new Error('这次尝试所在的片已经不在了，这条到点提醒不再记进尝试记录')
  if (sliceEndedOf(slice)) throw new Error('这一片已经结束或已经交付，这条到点提醒不再记进尝试记录')
  const attempt = attemptRecordOf(slice, expected.attemptId)
  if (attempt === null) throw new Error('这次尝试的记录已经不在了，这条到点提醒不再记进尝试记录')
  if (textOf(attempt.taskId) !== expected.taskId) {
    throw new Error(`尝试 ${expected.attemptId} 的任务在这期间变了，这条到点提醒不记到别的任务上`)
  }
  const generation = Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null
  if (generation !== expected.attemptPlanGeneration) {
    throw new Error(`尝试 ${expected.attemptId} 所属的计划代次在这期间变了，这条到点提醒不记到别的代次上`)
  }
  if (textOf(attempt.status) !== expected.status) {
    throw new Error(`尝试 ${expected.attemptId} 的状态已经从「${expected.status}」变成「${textOf(attempt.status)}」，`
      + '这条到点提醒不再记进这次尝试')
  }
  const run = runIdentityOf(attempt)
  if (run === null) throw new Error(`尝试 ${expected.attemptId} 的记录里已经没有完整的运行身份了`)
  for (const field of ['parentSessionId', 'childId', 'runId', 'messageId']) {
    if (run[field] !== expected.run[field]) {
      throw new Error(`尝试 ${expected.attemptId} 的运行身份和创建这条提醒时不是同一次执行`)
    }
  }
  return { slice, attempt }
}

/**
 * Persist the timer of one attempt on the very attempt record it belongs to.
 *
 * The write is judged again against the fresh module: another plan generation, another attempt, another
 * run, an ended attempt or another timer refuses this one, and a version conflict makes the caller read
 * again instead of overwriting somebody else's write. Nothing here touches the attempt's accounting, and
 * a write that has nothing left to change is not written at all (the revision must not move for it).
 * @param options - `{ moduleDir, committedRevision, expected, scheduleId, fireAt, at, confirm }`;
 *   `confirm` is an internal closure of the caller, asked synchronously on the fresh draft
 * @returns `{ ok, changed?, revision?, reason? }`
 */
async function recordAttemptReminder({
  moduleDir, committedRevision, expected, scheduleId, fireAt, at, confirm, suspensionWrite
}) {
  let revision = committedRevision
  for (let index = 0; index < ATTEMPT_WRITE_TRIES; index += 1) {
    if (index > 0) revision = (await readModule(moduleDir)).revision
    try {
      const written = await updateModule(moduleDir, revision, (draft) => {
        const { slice, attempt } = requireSameAttemptOf(draft, expected)
        if (typeof confirm === 'function') confirm({ module: draft, slice, attempt })
        const current = attemptReminderScheduleIdOf(attempt)
        if (current === scheduleId) throw NOTHING_TO_CHANGE
        if (current !== '') throw new Error(`尝试 ${expected.attemptId} 已经有别的到点提醒了`)
        attempt.reminder = { scheduleId, fireAt, at }
        return null
      }, suspensionWrite === undefined ? undefined : { suspensionWrite })
      return { ok: true, changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) {
        return { ok: true, changed: false, revision: (await readModule(moduleDir)).revision }
      }
      if (!VERSION_CONFLICT.test(String(error?.message ?? ''))) {
        return { ok: false, reason: reasonOf(error), ...(index > 0 ? { revision } : {}) }
      }
    }
  }
  return { ok: false, reason: '模块一直被别的会话改，几次都没能记下这条到点提醒' }
}

/**
 * Drop one attempt's timer from the record that kept it.
 *
 * Only the very timer id this call cancelled may be removed, and only from the same plan, attempt and
 * run: a record that meanwhile carries another timer, another generation or another status is left
 * alone. A write with nothing left to remove is not written at all.
 * @param options - `{ moduleDir, committedRevision, expected, scheduleId, confirm }`
 * @returns `{ ok, changed?, revision?, reason? }`
 */
async function clearAttemptReminderRecord({
  moduleDir, committedRevision, expected, scheduleId, confirm, suspensionWrite
}) {
  let revision = committedRevision
  for (let index = 0; index < ATTEMPT_WRITE_TRIES; index += 1) {
    if (index > 0) revision = (await readModule(moduleDir)).revision
    try {
      const written = await updateModule(moduleDir, revision, (draft) => {
        const { slice, attempt } = requireSameAttemptOf(draft, expected)
        if (typeof confirm === 'function') confirm({ module: draft, slice, attempt })
        if (attemptReminderScheduleIdOf(attempt) !== scheduleId) throw NOTHING_TO_CHANGE
        delete attempt.reminder
        return null
      }, suspensionWrite === undefined ? undefined : { suspensionWrite })
      return { ok: true, changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) {
        return { ok: true, changed: false, revision: (await readModule(moduleDir)).revision }
      }
      if (!VERSION_CONFLICT.test(String(error?.message ?? ''))) {
        return { ok: false, reason: reasonOf(error) }
      }
    }
  }
  return { ok: false, reason: '模块一直被别的会话改，几次都没能把这条到点提醒从记录里去掉' }
}

/**
 * The sentence an attempt action adds about the reminder, or null when there is nothing to say.
 * An at-a-time failure never changes the accounting of the attempt: every sentence says what is still
 * true and what the operator can read instead.
 * @param outcome - one `armAttemptReminder` / `cancelAttemptReminder` result
 * @returns a Chinese sentence, or null
 */
export function attemptReminderNote(outcome) {
  const state = outcome?.state
  const attemptId = typeof outcome?.attemptId === 'string' ? outcome.attemptId : ''
  if (state === 'scheduled') {
    return `已安排到点提醒：尝试 ${attemptId} 从宿主记录的启动时刻起 ${outcome.limit} 分钟`
      + `（${outcome.fireAt}）还没交回就会在当前会话提醒；收件或取消后自动撤销。`
  }
  if (state === 'unavailable') {
    return `宿主没有 schedule 服务或拿不到当前会话，交付尝试 ${attemptId} 的到点提醒不可用；`
      + '仍用 status 的「交付尝试」行和动作返回里的超时提示被动提醒。'
  }
  if (state === 'failed') {
    return `安排交付尝试 ${attemptId} 的到点提醒失败：${String(outcome.reason ?? '未知错误')}；`
      + '这次启动和额度记录不受影响，仍用 status 的「交付尝试」行被动提醒。'
  }
  if (state === 'persist-failed') {
    const rollback = outcome.rolledBack === true
      ? '已撤掉这条提醒以免遗留'
      : `也没能撤掉这条提醒（${String(outcome.rollbackReason ?? '未知错误')}），需要人工到 schedule 里删掉它`
    return `到点提醒创建后没能记进尝试 ${attemptId} 的记录，${rollback}：`
      + `${String(outcome.reason ?? '未知错误')}；这次启动和额度记录不受影响。`
  }
  if (state === 'expired') {
    return `交付尝试 ${attemptId} 的可信启动时间距现在已经超过 ${outcome.limit} 分钟，`
      + '没有新建到点提醒，也不编一个时刻；status 的「交付尝试」行会把它列为超时，先问一下进展。'
  }
  if (state === 'unknown-start') {
    return `交付尝试 ${attemptId} 还没有可信的启动时间，不安排到点提醒，也不编一个时刻；`
      + '等宿主给出这次启动的凭据后，status 才能计算它是否超时。'
  }
  if (state === 'passive') {
    return `交付尝试 ${attemptId} 走外部执行，只做被动提示，不安排到点提醒；`
      + '到点后看 status 的「交付尝试」行。'
  }
  if (state === 'cancel-failed') {
    return `交付尝试 ${attemptId} 的到点提醒没能撤掉（${String(outcome.reason ?? '未知错误')}）：`
      + '提醒可能还会响一次，到时先按这个编号复核；记录已经按本次结果写好。'
  }
  if (state === 'cancel-unrecorded') {
    return `交付尝试 ${attemptId} 的到点提醒已经撤掉，但没能从记录里去掉它的编号`
      + `（${String(outcome.reason ?? '未知错误')}）；提醒不会再来，记录里的旧编号不影响结论。`
  }
  if (state === 'suspended') {
    return `交付尝试 ${attemptId} 所在片正在挂起或停写待核，未安排到点提醒；恢复后会按原记录重新核对。`
  }
  return null
}

/**
 * Arrange the one-shot reminder of a delivery attempt that has just been proven to run.
 *
 * The attempt record is already published when this runs, so every failure below may only degrade the
 * answer. A timer is created only when the records hold a complete, trusted host run and the configured
 * moment is still ahead; a moment that already passed is reported instead of being moved. The timer is
 * recorded on the attempt with a fresh revision, and a timer that could not be recorded is cancelled
 * again, so no reminder outlives the record that would ever cancel it.
 * @param options - `{ moduleDir, module, sliceId, attemptId, committedRevision, context, agent, signal,
 *   confirm }`; `confirm` is the caller's internal, read-only premise check of the fresh draft
 * @returns `{ state, attemptId, limit?, scheduleId?, fireAt?, reason?, rolledBack?, revision? }`
 */
export async function armAttemptReminder({
  moduleDir, module, sliceId, attemptId, committedRevision, context, agent, signal, confirm, suspensionWrite
} = {}) {
  const id = textOf(attemptId)
  if (id === '') return { state: 'skipped', attemptId: id }
  const limit = convergenceReminderMinutes(context?.config)
  if (limit <= 0) return { state: 'disabled', limit: 0, attemptId: id }
  const slice = attemptSliceOf(module, sliceId)
  const attempt = attemptRecordOf(slice, id)
  if (attempt === null) return { state: 'skipped', limit, attemptId: id }
  // A Slice being suspended or suspended gets no new timer: automatic wake-ups stay sealed until resume.
  if (suspensionStateOf(slice) !== 'none') {
    return { state: 'suspended', limit, attemptId: id }
  }
  if (!attemptInFlightOf(attempt)) return { state: 'skipped', limit, attemptId: id }
  // A timer is only ever added to an attempt that is still out; an ended Slice keeps its records but
  // never gets a wake-up for work that cannot answer any more.
  if (textOf(module?.closedAt) !== '' || sliceEndedOf(slice)) {
    return { state: 'skipped', limit, attemptId: id }
  }
  const recorded = attemptReminderScheduleIdOf(attempt)
  if (recorded !== '') return { state: 'kept', limit, attemptId: id, scheduleId: recorded }
  const channel = textOf(attempt.channel)
  if (channel !== '' && channel !== 'builtin') return { state: 'passive', limit, attemptId: id }
  const now = nowTextOf(context)
  const due = attemptReminderWindowOf(attempt, { limit, now })
  if (due === null) return { state: 'unknown-start', limit, attemptId: id }
  if (due.expired) {
    return { state: 'expired', limit, attemptId: id, fireAt: due.fireAt }
  }
  const expected = attemptExpectationOf({ module, sliceId, attemptId: id })
  if (expected === null) return { state: 'unknown-start', limit, attemptId: id }
  const schedule = context?.schedule
  const sessionId = sessionIdOf(agent ?? context?.exec?.agent)
  if (!hasScheduleService(schedule) || sessionId === '') {
    return { state: 'unavailable', limit, attemptId: id, fireAt: due.fireAt }
  }
  const title = attemptReminderTitleOf({ module, moduleDir, sliceId, attemptId: id })
  const prompt = attemptReminderPromptOf({
    module,
    moduleDir,
    sliceId,
    planGeneration: expected.attemptPlanGeneration ?? expected.planGeneration,
    attemptId: id,
    taskId: expected.taskId,
    role: attempt.role,
    startedAt: attempt.hostStart?.observedAt,
    limit
  })
  let created
  try {
    created = await schedule.create(
      {
        title,
        prompt,
        timing: { kind: 'at', at: due.fireAt },
        target: { kind: 'session', sessionId }
      },
      sessionId,
      signal
    )
  } catch (error) {
    return { state: 'failed', limit, attemptId: id, reason: reasonOf(error) }
  }
  const scheduleId = createdIdOf(created)
  if (scheduleId === '') {
    return { state: 'failed', limit, attemptId: id, reason: '宿主没有返回提醒编号' }
  }
  const recordedWrite = await recordAttemptReminder({
    moduleDir,
    committedRevision,
    expected,
    scheduleId,
    fireAt: due.fireAt,
    at: now,
    confirm,
    suspensionWrite
  })
  if (!recordedWrite.ok) {
    // Only this very timer is removed: a timer somebody else arranged is never touched here.
    const rolledBack = await cancelDispatchReminder({ schedule, scheduleId, sessionId })
    return {
      state: 'persist-failed',
      limit,
      attemptId: id,
      scheduleId,
      fireAt: due.fireAt,
      reason: String(recordedWrite.reason ?? '未知错误'),
      rolledBack: rolledBack.ok === true,
      ...(rolledBack.ok === true ? {} : { rollbackReason: reasonOf(rolledBack.reason ?? rolledBack.code) }),
      ...(Number.isInteger(recordedWrite.revision) ? { revision: recordedWrite.revision } : {})
    }
  }
  if (recordedWrite.changed === false) {
    return { state: 'kept', limit, attemptId: id, scheduleId, fireAt: due.fireAt, revision: recordedWrite.revision }
  }
  return {
    state: 'scheduled', limit, attemptId: id, scheduleId, fireAt: due.fireAt, revision: recordedWrite.revision
  }
}

/**
 * Cancel the reminder of one delivery attempt that has just been received or closed.
 *
 * Only the timer id stored on this very attempt is cancelled, so a late answer or a retry of an older
 * attempt can never take the reminder of another one. The scheduler and the record are reported
 * separately: the attempt record was already committed by the caller, and neither failure may undo it.
 * @param options - `{ moduleDir, module, sliceId, attemptId, context, agent, confirm }`
 * @returns `{ state, attemptId, scheduleId?, reason?, revision? }`
 */
export async function cancelAttemptReminder({
  moduleDir, module, sliceId, attemptId, context, agent, confirm, suspensionWrite
} = {}) {
  const id = textOf(attemptId)
  if (id === '') return { state: 'nothing', attemptId: id }
  const slice = attemptSliceOf(module, sliceId)
  const attempt = attemptRecordOf(slice, id)
  if (attempt === null) return { state: 'nothing', attemptId: id }
  const scheduleId = attemptReminderScheduleIdOf(attempt)
  if (scheduleId === '') return { state: 'nothing', attemptId: id }
  const sessionId = sessionIdOf(agent ?? context?.exec?.agent)
  const result = await cancelDispatchReminder({ schedule: context?.schedule, scheduleId, sessionId })
  if (result.ok !== true) {
    const reason = result.skipped === true
      ? '当前会话没有可用的到点提醒服务'
      : String(result.reason ?? result.code ?? '未知错误')
    return { state: 'cancel-failed', attemptId: id, scheduleId, reason }
  }
  // The record is cleared against the same plan, attempt and run that named this timer. A record that
  // cannot be named that way keeps its old id: the timer is gone, and that is reported on its own.
  const expected = attemptExpectationOf({ module, sliceId, attemptId: id })
  if (expected === null) {
    return {
      state: 'cancel-unrecorded',
      attemptId: id,
      scheduleId,
      reason: '这次尝试的记录里没有完整的运行身份，不能确认要从哪条记录上去掉这个提醒编号'
    }
  }
  const cleared = await clearAttemptReminderRecord({
    moduleDir,
    committedRevision: Number.isSafeInteger(module?.revision) ? module.revision : 1,
    expected,
    scheduleId,
    confirm,
    suspensionWrite
  })
  if (!cleared.ok) {
    return { state: 'cancel-unrecorded', attemptId: id, scheduleId, reason: String(cleared.reason ?? '未知错误') }
  }
  return {
    state: 'cancelled', attemptId: id, scheduleId, revision: cleared.revision, changed: cleared.changed === true
  }
}
