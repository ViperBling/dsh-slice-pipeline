/**
 * Last path segment of a module directory: no separator, no `.`/`..`, no trailing dot, bounded length.
 * It lives here, in a module with no imports of its own, so the layout probe and the parameter reader
 * can share one rule without importing each other.
 */
export const MODULE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])?$/

/**
 * Device names Windows reserves in every directory: a directory of that name either cannot be
 * created or points at a device. The check is case-insensitive and also covers names with an
 * extension, because Windows resolves `nul.txt` to the same device as `nul`.
 */
export const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i

/** Top-level slice id: S plus two digits. */
export const SLICE_ID = /^S\d{2}$/
/** Sub-slice id: a slice id plus one lowercase letter or one engine/project marker. */
export const SUB_SLICE_ID = /^S\d{2}-(?:[a-z]|SE|SP)$/
/** Decision id: D plus at least two digits. */
export const DECISION_ID = /^D\d{2,}$/

/**
 * Whether `id` names a slice or a sub-slice.
 * @param id - candidate id
 * @returns true for a well-formed slice id
 */
export function isSliceId(id) {
  return typeof id === 'string' && (SLICE_ID.test(id) || SUB_SLICE_ID.test(id))
}

/** Largest number among the ids that match `pattern`; 0 when there is none. */
function maxIdNumber(entries, pattern) {
  let max = 0
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = typeof entry === 'string' ? entry : entry?.id
    if (typeof id !== 'string' || !pattern.test(id)) continue
    const number = Number.parseInt(id.slice(1), 10)
    if (Number.isSafeInteger(number) && number > max) max = number
  }
  return max
}

/** Format a letter id, keeping at least two digits. */
function formatId(letter, number) {
  return `${letter}${String(number).padStart(2, '0')}`
}

/**
 * Next decision id: the largest existing number plus one, at least two digits.
 * @param decisions - decision entries (objects with `id`, or plain id strings)
 * @returns the new id with the `D` prefix and at least two digits
 */
export function nextDecisionId(decisions) {
  return formatId('D', maxIdNumber(decisions, DECISION_ID) + 1)
}

/**
 * Next slice id, counting only top-level slice ids.
 * @param slices - slice entries (objects with `id`, or plain id strings)
 * @returns the new id with the `S` prefix and at least two digits
 */
export function nextSliceId(slices) {
  return formatId('S', maxIdNumber(slices, SLICE_ID) + 1)
}

/**
 * Every slice and decision id, de-duplicated, in the order they appear.
 * @param module - the module document
 * @returns the ids in module order
 */
export function usedIds(module) {
  const seen = new Set()
  const ids = []
  const push = (id) => {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return
    seen.add(id)
    ids.push(id)
  }
  for (const slice of module?.slices ?? []) {
    push(slice?.id)
    for (const part of Array.isArray(slice?.parts) ? slice.parts : []) push(part?.id)
  }
  for (const decision of module?.contract?.decisions ?? []) {
    push(typeof decision === 'string' ? decision : decision?.id)
  }
  return ids
}

/**
 * Every number-leak exception recorded by a decision that is still in force, de-duplicated in
 * module order. A decision that another decision replaces no longer contributes its exceptions.
 * @param module - the module document
 * @returns the exception strings
 */
export function leakExceptionsOf(module) {
  const decisions = Array.isArray(module?.contract?.decisions) ? module.contract.decisions : []
  const replaced = new Set()
  for (const decision of decisions) {
    if (typeof decision?.replaces === 'string' && decision.replaces !== '') replaced.add(decision.replaces)
  }
  const seen = new Set()
  const exceptions = []
  for (const decision of decisions) {
    if (decision === null || typeof decision !== 'object') continue
    if (replaced.has(decision.id)) continue
    for (const item of Array.isArray(decision.leakExceptions) ? decision.leakExceptions : []) {
      if (typeof item !== 'string' || item === '' || seen.has(item)) continue
      seen.add(item)
      exceptions.push(item)
    }
  }
  return exceptions
}