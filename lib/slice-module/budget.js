/**
 * Per-part budget and stop records of one Slice. A Slice that is not split into parts keeps one
 * budget for the whole Slice; a split Slice counts every part on its own key. Unknown fields are
 * read with defaults, so records written by earlier versions keep working.
 */

import { DEFAULT_BUDGET } from '../config.js'

export { DEFAULT_BUDGET }

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Budget key of the part the Slice is working on right now.
 * @param slice - one Slice record from `module.json`
 * @returns the part id, or the Slice id when the Slice has no parts
 */
export function usageKey(slice) {
  const id = String(slice?.id ?? '')
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const current = slice?.currentPart
  if (parts.length === 0 || !Number.isInteger(current) || current < 0 || current >= parts.length) {
    return id
  }
  const partId = parts[current]?.id
  return typeof partId === 'string' && partId !== '' ? partId : id
}

/**
 * Usage counters of one key. A record written before usage counters existed reports the legacy
 * dispatch counter for the Slice itself and no fix rounds.
 * @param slice - one Slice record
 * @param key - budget key from `usageKey`
 * @returns `{ dispatches, fixRounds }`
 */
export function usageOf(slice, key) {
  const usage = isPlainObject(slice?.usage) ? slice.usage[key] : null
  if (!isPlainObject(usage)) {
    const legacy = Number.isInteger(slice?.dispatches) ? slice.dispatches : 0
    return { dispatches: key === slice?.id ? legacy : 0, fixRounds: 0 }
  }
  return {
    dispatches: Number.isInteger(usage.dispatches) ? usage.dispatches : 0,
    fixRounds: Number.isInteger(usage.fixRounds) ? usage.fixRounds : 0
  }
}

/**
 * Budget of one key: the configured budget plus whatever the user added for this key.
 * @param slice - one Slice record
 * @param config - plugin config (`budget` may be missing)
 * @param key - budget key from `usageKey`
 * @returns `{ fixRounds, dispatches }`
 */
export function budgetOf(slice, config, key) {
  const base = isPlainObject(config?.budget) ? config.budget : DEFAULT_BUDGET
  const fixRounds = Number.isInteger(base.fixRounds) ? base.fixRounds : DEFAULT_BUDGET.fixRounds
  const dispatches = Number.isInteger(base.dispatches) ? base.dispatches : DEFAULT_BUDGET.dispatches
  const extra = isPlainObject(slice?.budgetExtra) ? slice.budgetExtra[key] : null
  return {
    fixRounds: fixRounds + (Number.isInteger(extra?.fixRounds) ? extra.fixRounds : 0),
    dispatches: dispatches + (Number.isInteger(extra?.dispatches) ? extra.dispatches : 0)
  }
}

/**
 * Whether another dispatch still fits in the budget of the current part.
 * @param slice - one Slice record
 * @param config - plugin config
 * @returns true when a dispatch may go out
 */
export function canDispatch(slice, config) {
  const key = usageKey(slice)
  return usageOf(slice, key).dispatches < budgetOf(slice, config, key).dispatches
}

/**
 * Count one dispatch on the current part. The legacy total counter of the Slice goes up as well, so
 * records written before the per-part counters keep adding up.
 * @param slice - the Slice record to change (inside a mutable module draft)
 * @returns the new usage counters of the current part
 */
export function countDispatch(slice) {
  const key = usageKey(slice)
  const usage = isPlainObject(slice?.usage) ? slice.usage : {}
  const legacy = key === slice?.id && Number.isInteger(slice?.dispatches) ? slice.dispatches : 0
  const entry = isPlainObject(usage[key]) ? usage[key] : { dispatches: legacy, fixRounds: 0 }
  const next = {
    dispatches: (Number.isInteger(entry.dispatches) ? entry.dispatches : 0) + 1,
    fixRounds: Number.isInteger(entry.fixRounds) ? entry.fixRounds : 0
  }
  usage[key] = next
  slice.usage = usage
  slice.dispatches = (slice.dispatches ?? 0) + 1
  return next
}

/**
 * Whether another fix round still fits in the budget of the current part.
 * @param slice - one Slice record
 * @param config - plugin config
 * @returns true when a fix round may be opened
 */
export function canOpenFixRound(slice, config) {
  const key = usageKey(slice)
  return usageOf(slice, key).fixRounds < budgetOf(slice, config, key).fixRounds
}

/**
 * One readable sentence about the budget of the current part, e.g. `已派发 3/10 次、已修 1/2 轮`.
 * @param slice - one Slice record
 * @param config - plugin config
 * @returns the sentence
 */
export function budgetText(slice, config) {
  const key = usageKey(slice)
  const usage = usageOf(slice, key)
  const budget = budgetOf(slice, config, key)
  return `已派发 ${usage.dispatches}/${budget.dispatches} 次、已修 ${usage.fixRounds}/${budget.fixRounds} 轮`
}

/**
 * The status a Slice is restored to when a stop is lifted: a fix round stays a fix round, anything
 * else goes back to implementing, because reworked code has not been checked again.
 * @param fromStatus - the status recorded when the stop began
 * @returns `fixing` or `implementing`
 */
export function restoreStatusOf(fromStatus) {
  return fromStatus === 'fixing' ? 'fixing' : 'implementing'
}

/**
 * The status before the first of several consecutive stops. A Slice that stops while it is already
 * blocked keeps the earlier status, so lifting the last stop does not restore `blocked`.
 * @param draft - mutable module document
 * @param target - the Slice record that is about to stop
 * @returns the status to record as `fromStatus`
 */
function stoppedFromStatusOf(draft, target) {
  const current = target?.status
  if (current !== 'blocked') return current
  const remembered = target?.blockedReason?.fromStatus
  if (typeof remembered === 'string' && remembered !== '' && remembered !== 'blocked') return remembered
  const stops = Array.isArray(draft?.stops) ? draft.stops : []
  for (let index = stops.length - 1; index >= 0; index -= 1) {
    const stop = stops[index]
    if (stop?.sliceId !== target?.id || stop?.resolvedAt != null) continue
    if (typeof stop.fromStatus === 'string' && stop.fromStatus !== '' && stop.fromStatus !== 'blocked') {
      return stop.fromStatus
    }
  }
  return 'implementing'
}

/**
 * Record that the Slice stops and waits for the user. The previous status is kept so the action
 * that lifts the stop can go back to it.
 * @param draft - mutable module document (already cloned by the store)
 * @param sliceId - id of the Slice that stops
 * @param kind - stop reason, e.g. `fix-limit`
 * @param detail - one sentence shown to the user
 * @param now - timestamp string
 * @returns the recorded stop entry
 */
export function stopSlice(draft, sliceId, kind, detail, now) {
  const target = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
  if (target === undefined) throw new Error(`slice_module：大纲里没有 ${String(sliceId)}`)
  const fromStatus = stoppedFromStatusOf(draft, target)
  const stop = { sliceId, at: now, kind, detail, fromStatus, resolvedAt: null, resolution: null }
  target.status = 'blocked'
  target.blockedReason = { kind, detail, fromStatus }
  if (!Array.isArray(draft.stops)) draft.stops = []
  // A Slice can stop again while it is already blocked; the older stop is superseded by this one, so
  // it is closed here instead of staying unresolved forever.
  for (const previous of draft.stops) {
    if (previous?.resolvedAt != null) continue
    if (previous?.sliceId !== undefined && previous.sliceId !== sliceId) continue
    previous.resolvedAt = now
    previous.resolution = `被新的停下取代：${kind}`
  }
  draft.stops.push(stop)
  return stop
}

/**
 * Mark the newest unresolved stop of one Slice as resolved and lift the block. The caller decides
 * which status to continue in, because only the action knows where the Slice goes next.
 * @param draft - mutable module document
 * @param sliceId - id of the blocked Slice
 * @param resolution - one sentence describing what the user decided
 * @param now - timestamp string
 * @returns `{ stop, fromStatus }`, or null when there was nothing to resolve
 */
export function resolveStop(draft, sliceId, resolution, now) {
  const target = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
  if (target === undefined) return null
  const stops = Array.isArray(draft.stops) ? draft.stops : []
  const open = stops.filter((item) => (
    item?.resolvedAt == null && (item?.sliceId === undefined || item.sliceId === sliceId)
  ))
  const found = open.length > 0 ? open[open.length - 1] : null
  if (found === null) {
    // A module written by an older version may be blocked without a stop record; lifting it still
    // has to restore a valid status instead of leaving `blocked` behind.
    if (target.blockedReason === null || target.blockedReason === undefined) return null
    const recorded = target.blockedReason?.fromStatus
    target.blockedReason = null
    return { stop: null, fromStatus: restoreStatusOf(recorded) }
  }
  found.resolvedAt = now
  found.resolution = typeof resolution === 'string' && resolution !== '' ? resolution : null
  const recorded = target.blockedReason?.fromStatus ?? found.fromStatus
  target.blockedReason = null
  return { stop: found, fromStatus: restoreStatusOf(recorded) }
}
