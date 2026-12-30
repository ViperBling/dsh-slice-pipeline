/**
 * Per-part budget and stop records of one Slice. A Slice that is not split into parts keeps one
 * budget for the whole Slice; a split Slice counts every part on its own key. Unknown fields are
 * read with defaults, so records written by earlier versions keep working.
 */

import { DEFAULT_BUDGET } from '../config.js'

export { DEFAULT_BUDGET }

/**
 * The default regular fix-round allowance and same-root failure threshold of every concrete mode.
 */
export const CONVERGENCE_FIX_BUDGET = Object.freeze({ A1: 1, A2: 1, B: 2, C: 2 })

/**
 * The conditional expert-fallback fix rounds of every flow mode. A mode without a fallback (A1) never
 * opens one, and a user who lowered the fix ceiling below the mode's regular allowance does not get
 * the fallback converted into an extra regular round either.
 */
export const CONVERGENCE_EXPERT_BUDGET = Object.freeze({ A1: 0, A2: 1, B: 1, C: 1 })

/** Every counter one part's `slice.usage[key]` record may carry. */
export const USAGE_COUNTERS = Object.freeze([
  'dispatches', 'fixRounds', 'arbitrations', 'expertFixes', 'independentReviews'
])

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
  // A whole-slice run is budgeted like one Slice: the collapsed flow part keeps the Slice id and every
  // dispatch, fix round and review of the whole run is counted on that one key.
  if (isWholeSlice(slice)) return id
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const current = slice?.currentPart
  if (parts.length === 0 || !Number.isInteger(current) || current < 0 || current >= parts.length) {
    return id
  }
  const partId = parts[current]?.id
  return typeof partId === 'string' && partId !== '' ? partId : id
}

/**
 * Whether one Slice runs in the whole-slice review mode: all designed parts are implemented together
 * and reviewed once, with the per-part budget/review progression folded into one whole run.
 * @param slice - one Slice record from `module.json`
 * @returns true when the Slice selected `reviewMode: 'whole-slice'`
 */
export function isWholeSlice(slice) {
  return slice?.reviewMode === 'whole-slice'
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
    return {
      dispatches: key === slice?.id ? legacy : 0,
      fixRounds: 0,
      arbitrations: 0,
      expertFixes: 0,
      independentReviews: 0
    }
  }
  const counter = (name) => (Number.isInteger(usage[name]) ? usage[name] : 0)
  return {
    dispatches: counter('dispatches'),
    fixRounds: counter('fixRounds'),
    arbitrations: counter('arbitrations'),
    expertFixes: counter('expertFixes'),
    independentReviews: counter('independentReviews')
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
  return budgetForKey(slice, config, key, false)
}

/** Carry the ordinary new flow's explicit repair allowance separately from the configured base. */
export function convergenceBudgetOf(slice, config, key) {
  return budgetForKey(slice, config, key, slice?.reviewFlow === 2 && !Object.hasOwn(slice, 'deliveryV2'))
}

function budgetForKey(slice, config, key, separateFixRounds) {
  const base = isPlainObject(config?.budget) ? config.budget : DEFAULT_BUDGET
  const fixRounds = Number.isInteger(base.fixRounds) ? base.fixRounds : DEFAULT_BUDGET.fixRounds
  const dispatches = Number.isInteger(base.dispatches) ? base.dispatches : DEFAULT_BUDGET.dispatches
  const extra = isPlainObject(slice?.budgetExtra) ? slice.budgetExtra[key] : null
  const extraFixRounds = Number.isInteger(extra?.fixRounds) ? extra.fixRounds : 0
  return {
    fixRounds: fixRounds + extraFixRounds,
    dispatches: dispatches + (Number.isInteger(extra?.dispatches) ? extra.dispatches : 0),
    ...(separateFixRounds && extraFixRounds > 0 ? { baseFixRounds: fixRounds, extraFixRounds } : {})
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
 * The raw usage entry of one key, with the counters this version knows defaulted. Unknown extra fields
 * are kept as they are: a newer version may have written a counter this version does not read yet, and
 * rewriting the entry must never drop it.
 * @param slice - one Slice record
 * @param key - budget key from `usageKey`
 * @returns `{ entry, usage }`; `entry` is the mutable counter record, `usage` the container
 */
function usageEntryOf(slice, key) {
  const usage = isPlainObject(slice?.usage) ? slice.usage : {}
  const legacy = key === slice?.id && Number.isInteger(slice?.dispatches) ? slice.dispatches : 0
  const source = isPlainObject(usage[key]) ? usage[key] : {}
  const entry = { ...source }
  for (const name of USAGE_COUNTERS) {
    if (!Number.isInteger(entry[name])) entry[name] = name === 'dispatches' ? legacy : 0
  }
  return { entry, usage }
}

/**
 * Count one dispatch on the current part. The legacy total counter of the Slice goes up as well, so
 * records written before the per-part counters keep adding up.
 * @param slice - the Slice record to change (inside a mutable module draft)
 * @returns the new usage counters of the current part
 */
export function countDispatch(slice) {
  const key = usageKey(slice)
  const { entry, usage } = usageEntryOf(slice, key)
  entry.dispatches += 1
  usage[key] = entry
  slice.usage = usage
  slice.dispatches = (slice.dispatches ?? 0) + 1
  return entry
}

/**
 * Count one regular fix round on the current part without touching the dispatch counters or any other
 * counter of the same usage entry.
 * @param slice - the Slice record to change (inside a mutable module draft)
 * @returns the new usage counters of the current part
 */
export function countFixRound(slice) {
  return countUsageField(slice, usageKey(slice), 'fixRounds')
}

/**
 * Raise one usage counter of one part. Every other counter and every unknown extra field of the entry
 * is kept, so a later version's counters never disappear because this version wrote the record.
 * @param slice - the Slice record to change (inside a mutable module draft)
 * @param key - budget key from `usageKey` (or an explicit part id)
 * @param field - one of `USAGE_COUNTERS`
 * @param amount - how much to add, defaults to one
 * @returns the new usage counters of that part
 */
export function countUsageField(slice, key, field, amount = 1) {
  const name = String(field ?? '')
  if (!USAGE_COUNTERS.includes(name)) {
    throw new Error(`slice_module：未知的计数项 ${JSON.stringify(field)}，只能是 ${USAGE_COUNTERS.join('、')}`)
  }
  const { entry, usage } = usageEntryOf(slice, key)
  entry[name] += Number.isInteger(amount) ? amount : 1
  usage[key] = entry
  slice.usage = usage
  return entry
}

/**
 * Cap the regular base by mode before adding any separately identified allowance. The combined user
 * budget still determines expert eligibility, as before.
 * @param options - `{ mode, budget }`; `budget` may carry the split from `convergenceBudgetOf`
 * @returns `{ mode, modeFixRounds, userFixRounds, fixRounds, expertFixes, dispatches }`
 */
export function convergenceLimitsOf({ mode = 'C', budget } = {}) {
  const normalized = ['A1', 'A2', 'B', 'C'].includes(mode) ? mode : 'C'
  const modeFixRounds = CONVERGENCE_FIX_BUDGET[normalized]
  const userFixRounds = Number.isInteger(budget?.fixRounds) ? budget.fixRounds : DEFAULT_BUDGET.fixRounds
  const dispatches = Number.isInteger(budget?.dispatches) ? budget.dispatches : DEFAULT_BUDGET.dispatches
  return {
    mode: normalized,
    modeFixRounds,
    userFixRounds,
    fixRounds: Math.min(modeFixRounds, budget?.baseFixRounds ?? userFixRounds) + (budget?.extraFixRounds ?? 0),
    expertFixes: userFixRounds >= modeFixRounds ? CONVERGENCE_EXPERT_BUDGET[normalized] : 0,
    dispatches
  }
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
 *
 * An old-protocol Slice keeps exactly the old sentence: its budget is the configured user budget, and
 * the caller's `mode` is ignored. A new-protocol Slice shows the allowance its decision really uses:
 * the capped regular base, explicit regular additions and the conditional expert fallback.
 * When the mode is not a concrete one (an unresolved `auto`, or no mode handed in) no denominator is
 * invented - the sentence only says how much has been used.
 * @param slice - one Slice record
 * @param config - plugin config
 * @param mode - the concrete mode the Slice runs with (`A1` / `A2` / `B` / `C`), or null when the
 *   caller does not know it
 * @returns the sentence
 */
export function budgetText(slice, config, mode = null) {
  const key = usageKey(slice)
  const usage = usageOf(slice, key)
  const budget = convergenceBudgetOf(slice, config, key)
  if (slice?.reviewFlow !== 2) {
    return `已派发 ${usage.dispatches}/${budget.dispatches} 次、已修 ${usage.fixRounds}/${budget.fixRounds} 轮`
  }
  const concrete = ['A1', 'A2', 'B', 'C'].includes(mode) ? mode : null
  if (concrete === null) {
    // The mode is not settled (for example an unresolved `auto`): printing a denominator would guess a
    // limit the decision may never use, so only the used counters are shown.
    return `已派发 ${usage.dispatches} 次、已修 ${usage.fixRounds} 轮`
  }
  const limits = convergenceLimitsOf({ mode: concrete, budget })
  const expert = limits.expertFixes > 0 || usage.expertFixes > 0
    ? `（专家补修 ${usage.expertFixes}/${limits.expertFixes}，有条件）`
    : ''
  return `已派发 ${usage.dispatches}/${limits.dispatches} 次、`
    + `已修 ${usage.fixRounds}/${limits.fixRounds} 轮${expert}`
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
