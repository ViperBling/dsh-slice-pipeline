/**
 * Interval arithmetic for the development-statistics query.
 *
 * Every duration this plugin reports from existing module records is a union of half-open
 * `{ start, end }` millisecond intervals. Two different sources may cover the same moment (a
 * validation command and a rework command running side by side, or one Slice's work while another
 * Slice waits), so durations are only ever summed after the union: adding the parts would count the
 * same millisecond twice.
 *
 * Nothing here reads the clock or a file; the caller passes numbers it derived from valid
 * timestamps. An interval that is malformed or runs backwards is dropped instead of being repaired,
 * because a repaired interval would be a made-up fact.
 */

/**
 * Whether one value is a usable interval with a positive duration.
 *
 * A zero-length interval covers no time at all, so it carries no duration evidence; keeping it would
 * make the projected lists longer without changing a single number.
 * @param value - candidate
 * @returns true when both ends are finite numbers and `start < end`
 */
function isInterval(value) {
  return value !== null && typeof value === 'object'
    && Number.isFinite(value.start) && Number.isFinite(value.end)
    && value.start < value.end
}

/**
 * Sort and merge overlapping intervals; touching intervals are merged as well, which does not change
 * their total duration.
 * @param intervals - candidate intervals
 * @returns new, sorted, non-overlapping intervals
 */
export function unionIntervals(intervals) {
  const list = (Array.isArray(intervals) ? intervals : [])
    .filter(isInterval)
    .map((interval) => ({ start: interval.start, end: interval.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const merged = []
  for (const interval of list) {
    const last = merged[merged.length - 1]
    if (last !== undefined && interval.start <= last.end) {
      if (interval.end > last.end) last.end = interval.end
      continue
    }
    merged.push(interval)
  }
  return merged
}

/**
 * Total covered duration of a set of intervals.
 * @param intervals - candidate intervals
 * @returns milliseconds covered at least once
 */
export function totalIntervals(intervals) {
  let total = 0
  for (const interval of unionIntervals(intervals)) total += interval.end - interval.start
  return total
}

/**
 * Remove every covered part of `intervals` from `holes`.
 * @param intervals - intervals to reduce
 * @param holes - intervals that are already covered by something else
 * @returns the uncovered remainder
 */
export function subtractIntervals(intervals, holes) {
  const covered = unionIntervals(holes)
  if (covered.length === 0) return unionIntervals(intervals)
  const remainder = []
  for (const interval of unionIntervals(intervals)) {
    let cursor = interval.start
    for (const hole of covered) {
      if (hole.end <= cursor) continue
      if (hole.start >= interval.end) break
      if (hole.start > cursor) remainder.push({ start: cursor, end: Math.min(hole.start, interval.end) })
      cursor = Math.max(cursor, hole.end)
      if (cursor >= interval.end) break
    }
    if (cursor < interval.end) remainder.push({ start: cursor, end: interval.end })
  }
  return remainder
}

/**
 * Clip a set of intervals to one window.
 * @param intervals - intervals to clip
 * @param window - `{ start, end }` window, or null when there is no trusted window
 * @returns the parts inside the window
 */
export function intersectIntervals(intervals, window) {
  if (!isInterval(window)) return []
  const clipped = []
  for (const interval of unionIntervals(intervals)) {
    const start = Math.max(interval.start, window.start)
    const end = Math.min(interval.end, window.end)
    if (start < end) clipped.push({ start, end })
  }
  return clipped
}

/**
 * The one timestamp shape this query accepts: a full ISO-8601 instant with an explicit offset.
 *
 * `Date.parse` alone also accepts spellings that are not a stored timestamp (a localized date, a bare
 * number of milliseconds), and a value that parses but is not a defined instant must not drive a
 * duration. Only this shape is read, and it is projected as canonical ISO text.
 */
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

/** Longest stored timestamp text that is still worth reading. */
const INSTANT_MAX_CHARS = 64

/**
 * Convert one timestamp string into milliseconds, or null when it is not a usable instant.
 * @param value - stored timestamp
 * @returns epoch milliseconds, or null
 */
export function instantOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > INSTANT_MAX_CHARS || !ISO_INSTANT.test(text)) return null
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : null
}
