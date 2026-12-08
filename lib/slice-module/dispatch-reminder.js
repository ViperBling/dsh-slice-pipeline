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
import { updateModule } from './store.js'
import { convergenceReminderMinutes, dispatchWatchOf, dispatchWatchScheduleIdOf } from './taskbook.js'

const MINUTE_MS = 60_000
/** Longest title the host scheduler accepts; a longer one is refused as an invalid input. */
const MAX_TITLE_LENGTH = 120

/** Clock reading of a dispatch watch value, or NaN. */
function startedMsOf(watch) {
  return Date.parse(String(watch?.at ?? ''))
}

function reasonOf(error) {
  return String(error?.message ?? error ?? '未知错误')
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
