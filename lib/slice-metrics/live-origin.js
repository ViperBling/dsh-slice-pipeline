/**
 * Live route evidence and whole-Slice origin gaps of one stored Slice.
 *
 * The statistics layer is a pure reader: this module receives the already parsed module record and
 * the capture events the caller read, and returns evidence only. It never opens a session, reads a
 * file, starts a command, calls a host or mutates its input.
 *
 * The trusted delivery path persists the actual route observations of each attempt in
 * `slice.deliveryV2.attempts[].routeObservations` (and the accepted route in `actualRoute`, plus a
 * refusal's observations in `routeNoncompliance`). Those rows are the only live model-call route
 * evidence available to a cold statistics read; they must not be dropped just because no capture
 * event happened to record the same call. They are used for two things:
 *
 * 1. Recognising a scripted, stubbed, replayed or offline model route as simulation. A known
 *    simulation outranks live capture and host facts, because a scripted model still produces real
 *    kernel events and host-issued start records.
 * 2. Measuring route coverage: how many attempts carry valid host route observations, whether the
 *    observations overflowed or recorded a non-compliant route, and whether they prove built-in
 *    model calls that the captured execution list did not include.
 *
 * None of this proves a whole-Slice production environment. A production origin would additionally
 * need an independent host attestation of the whole Slice, of the real model adapter (not a script
 * or replay/short-circuit), of every attempt, and of candidate and review coverage. The module
 * record carries no such attestation, so every Slice keeps the fixed whole-Slice proof gaps and no
 * caller can promote partial observations or a module self-report to production.
 *
 * @module dsh-slice-pipeline/slice-metrics/live-origin
 */

/**
 * Real provider, model or CLI names that state a scripted / stubbed / replayed / offline route.
 * `offline` is the isolated kernel's scripted provider; its models are ordinary short ids, so the
 * provider name is what identifies them.
 */
const SCRIPT_ROUTE_PATTERN = /(?:^|[._:/-])(script|scripted|mock|fake|stub|dummy|replay|simulate|simulated|simulation|simulator|offline)(?:$|[._:/-])/i

/** Proofs a whole-Slice production origin requires, none of which the module record can supply. */
export const PRODUCTION_PROOF_GAPS = Object.freeze([
  'whole-slice-host-proof',
  'real-adapter-proof',
  'non-script-replay-proof',
  'all-attempts-host-proof',
  'candidate-review-coverage-proof'
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Whether one recorded route name states a scripted / stubbed / replayed / offline model.
 * @param value - provider, model or CLI name
 * @returns true when the name identifies a simulated route
 */
export function isScriptRouteName(value) {
  return typeof value === 'string' && SCRIPT_ROUTE_PATTERN.test(value)
}

function namesScriptRouteOf(value) {
  if (!isPlainObject(value)) return false
  return isScriptRouteName(value.provider) || isScriptRouteName(value.model) || isScriptRouteName(value.cli)
}

function hasActualRouteOf(attempt) {
  if (!isPlainObject(attempt?.actualRoute)) return false
  const route = attempt.actualRoute
  if (textOf(route.channel) === 'external') return textOf(route.cli) !== '' && textOf(route.model) !== ''
  if (textOf(route.channel) === 'builtin' || textOf(route.channel) === '') {
    return textOf(route.provider) !== '' && textOf(route.model) !== ''
  }
  return false
}

/** Whether an attempt is proven never to have run, so it needs no route observation. */
function provenNotStartedOf(attempt) {
  const status = textOf(attempt?.status)
  if (status !== 'cancelled' && status !== 'replaced') return false
  if (attempt?.budget?.spent === true) return false
  if (attempt?.budget?.reserved === true) return false
  if (textOf(attempt?.startState) === 'unknown') return false
  if (isPlainObject(attempt?.hostStart) || isPlainObject(attempt?.verifiedRun)
    || isPlainObject(attempt?.actualRoute) || isPlainObject(attempt?.externalRun)) return false
  if (Array.isArray(attempt?.routeObservations) && attempt.routeObservations.length > 0) return false
  return true
}

/**
 * Why one persisted route observation row cannot count as valid host route coverage.
 * @param row - one observation row
 * @param context - `{ attemptId, sliceId, planGeneration, stage }` of the owning attempt
 * @returns an empty string when valid, otherwise a fixed gap code
 */
function observationProblemOf(row, { attemptId, sliceId, planGeneration, stage }) {
  if (!isPlainObject(row)) return 'route-observation-malformed'
  if (textOf(row.liveEvidenceRefusal) !== '') return 'route-observation-refused'
  if (textOf(row.source) !== 'host') return 'route-observation-malformed'
  const channel = textOf(row.channel)
  if (channel === 'builtin') {
    if (textOf(row.provider) === '' || textOf(row.model) === '') return 'route-observation-malformed'
  } else if (channel === 'external') {
    if (textOf(row.cli) === '' || textOf(row.model) === '') return 'route-observation-malformed'
  } else {
    return 'route-observation-malformed'
  }
  const rowAttemptId = textOf(row.attemptId)
  if (rowAttemptId !== '' && rowAttemptId !== attemptId) return 'route-observation-malformed'
  const rowSliceId = textOf(row.sliceId)
  if (rowSliceId !== '' && rowSliceId !== sliceId) return 'route-observation-malformed'
  if (row.planGeneration !== undefined && row.planGeneration !== null
    && row.planGeneration !== planGeneration) return 'route-observation-malformed'
  const rowStage = textOf(row.stage)
  if (rowStage !== '' && stage !== '' && rowStage !== stage) return 'route-observation-malformed'
  return ''
}

function pushUnique(list, value) {
  if (value !== '' && !list.includes(value)) list.push(value)
}

/**
 * Inspect the live route evidence of one Slice record.
 *
 * The function reads only the already stored delivery record and the caller's capture event list.
 * It does not trust module self-report fields such as `origin` or `production`, and it never grants
 * production: the fixed whole-Slice proof gaps are always present in `missing`.
 * @param options - `{ module, slice, captureEvents }`; `captureEvents` is the capture bucket's event
 *   list when the Slice has valid live capture, or null/undefined otherwise
 * @returns `{ scripted, routeObserved, attemptCount, coveredAttempts, missingAttempts, routeCalls,
 *   builtinCalls, capturedBuiltinCalls, captureMissing, overflow, noncompliance, malformed, refused,
 *   missing }`;
 *   `builtinCalls` is the internal list of valid built-in route calls used to keep observed model
 *   investment visible when live capture did not record the call
 */
export function liveOriginEvidenceOf({ module = null, slice = null, captureEvents = null } = {}) {
  const delivery = isPlainObject(slice?.deliveryV2) && slice.deliveryV2.schema === 1
    ? slice.deliveryV2
    : null
  const result = {
    scripted: false,
    routeObserved: false,
    attemptCount: 0,
    coveredAttempts: 0,
    missingAttempts: 0,
    routeCalls: 0,
    builtinCalls: [],
    capturedBuiltinCalls: null,
    captureMissing: false,
    overflow: false,
    noncompliance: false,
    malformed: false,
    refused: false,
    missing: []
  }
  const gaps = []
  const sliceId = textOf(slice?.id)
  const planGeneration = Number.isSafeInteger(module?.planGeneration) && module.planGeneration >= 1
    ? module.planGeneration
    : (Number.isSafeInteger(slice?.generation) && slice.generation >= 1 ? slice.generation : 1)
  let attempts = []
  if (delivery !== null) {
    if (Array.isArray(delivery.attempts)) {
      attempts = delivery.attempts.filter(isPlainObject)
      if (attempts.length !== delivery.attempts.length) {
        result.malformed = true
        pushUnique(gaps, 'attempts-unreadable')
      }
    } else {
      result.malformed = true
      pushUnique(gaps, 'attempts-unreadable')
    }
  }
  if (delivery === null || attempts.length === 0) pushUnique(gaps, 'no-delivery-attempts')

  for (const attempt of attempts) {
    const attemptId = textOf(attempt.attemptId)
    const attemptStage = textOf(attempt.stage)
    let validRows = 0
    let attemptScripted = namesScriptRouteOf(attempt.actualRoute)
    let attemptRouteObserved = false
    const seenRows = new Set()
    if (isPlainObject(attempt.routeNoncompliance)) {
      result.noncompliance = true
      pushUnique(gaps, 'route-noncompliance')
      if (attempt.routeNoncompliance.observations !== undefined
        && !Array.isArray(attempt.routeNoncompliance.observations)) {
        result.malformed = true
        pushUnique(gaps, 'route-observation-malformed')
      }
      for (const row of Array.isArray(attempt.routeNoncompliance.observations)
        ? attempt.routeNoncompliance.observations
        : []) {
        if (namesScriptRouteOf(row)) attemptScripted = true
      }
    }
    if (attempt.routeObservationsOverflow === true) {
      result.overflow = true
      pushUnique(gaps, 'route-observations-overflow')
    }
    const persisted = attempt.routeObservations
    if (persisted !== undefined && persisted !== null && !Array.isArray(persisted)) {
      result.malformed = true
      pushUnique(gaps, 'route-observation-malformed')
    }
    for (const row of Array.isArray(persisted) ? persisted : []) {
      if (namesScriptRouteOf(row)) attemptScripted = true
      const rowJson = isPlainObject(row) ? JSON.stringify(row) : ''
      if (rowJson !== '' && seenRows.has(rowJson)) continue
      if (rowJson !== '') seenRows.add(rowJson)
      const problem = observationProblemOf(row, {
        attemptId, sliceId, planGeneration, stage: attemptStage
      })
      if (problem === '') {
        validRows += 1
        attemptRouteObserved = true
        if (textOf(row.channel) === 'builtin') {
          result.routeCalls += 1
          result.builtinCalls.push({
            attemptId,
            role: textOf(attempt.role),
            stage: attemptStage || textOf(row.stage),
            provider: textOf(row.provider),
            model: textOf(row.model),
            observedAt: textOf(row.observedAt),
            seq: Number.isSafeInteger(row.seq) ? row.seq : null,
            turn: Number.isSafeInteger(row.turn) ? row.turn : null,
            step: Number.isSafeInteger(row.step) ? row.step : null
          })
        }
        continue
      }
      if (problem === 'route-observation-refused') result.refused = true
      else result.malformed = true
      pushUnique(gaps, problem)
    }
    if (hasActualRouteOf(attempt)) {
      attemptRouteObserved = true
      result.routeObserved = true
    }
    if (attemptScripted) result.scripted = true
    if (validRows > 0) result.coveredAttempts += 1
    else if (hasActualRouteOf(attempt)) result.coveredAttempts += 1
    else if (!provenNotStartedOf(attempt)) {
      result.missingAttempts += 1
      pushUnique(gaps, 'attempt-route-missing')
    }
    if (attemptRouteObserved) result.routeObserved = true
  }

  if (Array.isArray(captureEvents)) {
    let capturedBuiltInCalls = 0
    for (const event of captureEvents) {
      if (!isPlainObject(event) || event.conflict === true) continue
      if (event.kind === 'execution' && event.source === 'built-in') capturedBuiltInCalls += 1
    }
    result.capturedBuiltinCalls = capturedBuiltInCalls
    if (result.routeCalls > capturedBuiltInCalls) {
      result.captureMissing = true
      pushUnique(gaps, 'route-capture-missing')
    }
  }

  result.attemptCount = attempts.length
  for (const code of PRODUCTION_PROOF_GAPS) pushUnique(gaps, code)
  result.missing = gaps
  return result
}
