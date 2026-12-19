/**
 * Review-convergence policy of one Slice: which problems block, how one root cause is inherited and
 * grouped, when a mode budget is spent, when a Designer arbitration is due and when the one conditional
 * expert-fallback fix round may open. Everything here is pure: the callers own the module state writes,
 * the dispatch counters and the receipts, and this file never touches disk, config or the review main
 * flow.
 *
 * Protocol boundary: `slice.reviewFlow === 2` is the new policy. A Slice that started under the old
 * protocol never carries it, so `isConvergent` keeps the old task books, receipts, verification and
 * budgets unchanged until that Slice is finished; nothing here is a second state machine.
 *
 * Budget split (the mode constants live in `budget.js`):
 *   B/C = 2 regular fix rounds + 1 conditional expert fallback, A2 = 1+1, A1 = 1+0, `auto` uses the
 *   actual mode the design settled on. The configured `budget.fixRounds` stays a hard user ceiling: the
 *   effective regular allowance is the lower of it and the mode allowance, and a ceiling lowered below
 *   the mode allowance never turns into an expert round. The total dispatch budget always applies.
 */

import {
  CONVERGENCE_FIX_BUDGET, convergenceLimitsOf, usageKey, usageOf
} from './budget.js'

/** Where a finding came from, as the Reviewer has to state it. */
const REPAIR_ORIGINS = Object.freeze(['initial', 'same', 'regression', 'missed', 'outside'])
/** How much a finding risks: low, normal, a core acceptance item or a major risk. */
const REPAIR_RISKS = Object.freeze(['low', 'normal', 'core', 'critical'])
/** Why the previous attempt failed, when the Reviewer can tell. */
const REPAIR_FAILURES = Object.freeze(['execution', 'coverage', 'conflict', 'design', 'unknown'])

/** Field a server-issued dispatch or round record uses to pin the review/arbitration advice format. */
export const ADVICE_VERSION_FIELD = 'adviceVersion'

/** The patchless review/arbitration advice format: no suggested patch and no L3 guidance. */
export const ADVICE_VERSION_PATCHLESS = 2

/** The four conclusions a Designer arbitration may hand back; the same set `review-verify` uses. */
const ARBITRATION_RESULTS = ['confirmed', 'refuted', 'downgrade', 'unverified']
/** Why a fixed set of rounds cannot settle the problem any more: an arbitration answers these. */
const ARBITRATION_FAILURES = ['conflict', 'design', 'unknown']
const CONCRETE_MODES = ['A1', 'A2', 'B', 'C']
const RISK_ORDER = { low: 0, normal: 1, core: 2, critical: 3 }

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(value, key) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, key)
}

/** A trimmed non-empty string, or null. Numbers and booleans never become text here. */
function textOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/**
 * One enum field read as one of the allowed kinds. Case and surrounding whitespace are forgiven; any
 * value outside the list reads as "not written" instead of inventing a kind nobody chose.
 * @param value - the raw field the Reviewer wrote
 * @param kinds - the allowed kinds
 * @returns the kind, or null
 */
function kindOf(value, kinds) {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  return kinds.includes(text) ? text : null
}

/**
 * The frozen cases of one root-cause package. A case needs both `input` and `expected`, and a `test`, when
 * written, must be a non-empty string naming a preconfigured test. The values themselves are any JSON
 * value (null included).
 *
 * The matrix is all-or-nothing: one malformed entry invalidates the whole matrix instead of leaving the
 * other entries looking like a complete acceptance set. A half matrix is worse than none - the machine
 * or the expert round could otherwise judge a problem by a subset the Reviewer happened to shape after
 * seeing the result.
 * @param value - the raw `repair.cases`
 * @returns the normalized cases, or an empty list when the matrix is absent or invalid
 */
function casesOf(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return []
  const cases = []
  for (const item of value) {
    if (!isPlainObject(item)) return []
    if (!hasOwn(item, 'input') || !hasOwn(item, 'expected')) return []
    if (hasOwn(item, 'test')) {
      if (typeof item.test !== 'string' || item.test.trim() === '') return []
    }
    const entry = { input: item.input, expected: item.expected }
    if (hasOwn(item, 'test')) entry.test = item.test
    cases.push(entry)
  }
  return cases
}

/**
 * Whether one Slice runs under the review-convergence protocol. The field is written once, in the same
 * committed write that really starts the Slice for the first time; an old Slice never gains it.
 * @param slice - one Slice record
 * @returns true for a Slice started under the new protocol
 */
export function isConvergent(slice) {
  return slice?.reviewFlow === 2
}

/** A JSON-safe short spelling of an untrusted option value, for refusal messages. */
function shownValue(value) {
  if (value === undefined) return 'undefined'
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

/**
 * Validate an advice format version that a signing path has already chosen. The unmarked older
 * formats are `undefined` (or 0 when a caller carries the internal sentinel); the patchless format is
 * the one server-issued marker. Any other value is refused instead of being guessed as old or new.
 * @param value - the chosen version
 * @returns `{ version, patchless, problem }`; version is 0 for the old formats and 2 for patchless
 */
export function adviceFormatOf(value) {
  if (value === undefined || value === 0) return { version: 0, patchless: false, problem: '' }
  if (value === ADVICE_VERSION_PATCHLESS) {
    return { version: ADVICE_VERSION_PATCHLESS, patchless: true, problem: '' }
  }
  return {
    version: 0,
    patchless: false,
    problem: `不认识的审查/裁决格式版本 ${shownValue(value)}：只认 ${ADVICE_VERSION_PATCHLESS}（旧格式不留版本标记）`
  }
}

/**
 * Resolve the advice format version from one registered dispatch or round record. The record is the
 * only source: a record without the marker (including every dispatch issued before the marker
 * existed) keeps the old format, and the server-issued marker 2 selects the patchless format. Any
 * marker present on a record - including 0, null or text - is checked strictly and refused when it is
 * not the supported version, so no damaged record falls back to old. `reviewFlow` and caller
 * parameters are deliberately not consulted here.
 * @param record - the registered dispatch/round record
 * @returns `{ version, patchless, problem }`
 */
export function adviceIssuanceOf(record) {
  if (!isPlainObject(record) || !hasOwn(record, ADVICE_VERSION_FIELD)) {
    return { version: 0, patchless: false, problem: '' }
  }
  const value = record[ADVICE_VERSION_FIELD]
  if (value === ADVICE_VERSION_PATCHLESS) {
    return { version: ADVICE_VERSION_PATCHLESS, patchless: true, problem: '' }
  }
  return {
    version: 0,
    patchless: false,
    problem: `登记记录里的 ${ADVICE_VERSION_FIELD} 是 ${shownValue(value)}：`
      + `不认识的审查/裁决格式版本；只认 ${ADVICE_VERSION_PATCHLESS}，旧派发没有这个字段，不能当旧格式收件`
  }
}

/**
 * Whether a raw patchless advice payload carries a `repair.patch` key where the new format forbids it.
 *
 * The check reads the raw payload before any normalization: a finding, an unresolved or resolved
 * previous entry or an arbitration decision carrying `repair.patch` is refused even when the value is
 * `null`, an empty string or otherwise unusable. The actual diff patch of the reviewed material is a
 * different field and is never inspected or removed here.
 * @param value - the parsed result object, before normalization
 * @param options - `{ kind }`; `review` checks `findings` and `previous`, `arbitration` checks `decisions`
 * @returns a Chinese refusal reason, or '' when the payload has no forbidden patch
 */
export function patchlessAdviceProblemOf(value, { kind = 'review' } = {}) {
  if (!isPlainObject(value)) return ''
  const lists = kind === 'review'
    ? [['findings', 'findings'], ['previous', 'previous']]
    : kind === 'arbitration'
      ? [['decisions', 'decisions']]
      : null
  if (lists === null) return `不认识的审查/裁决类别 ${shownValue(kind)}：没法按签发版本核对 patch 字段`
  for (const [field, label] of lists) {
    const items = value[field]
    if (!Array.isArray(items)) continue
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      if (!isPlainObject(item)) continue
      const repair = item.repair
      if (!isPlainObject(repair) || !hasOwn(repair, 'patch')) continue
      const id = typeof item.id === 'string' && item.id.trim() !== '' ? `（${item.id.trim()}）` : ''
      return `${label} 第 ${index + 1} 条${id}的 repair 带了 patch 字段：这一版不交建议补丁，`
        + 'patch 即使是 null 或空字符串也不接受；整份结果不收'
    }
  }
  return ''
}

/**
 * The pre-receipt gate of one versioned result: resolve the registered issuance marker, then apply
 * the patchless no-patch rule when that version was issued. Old unmarked records keep their old
 * acceptance rules; a damaged marker is refused before the payload is read.
 * @param record - the registered dispatch/round/arbitration record
 * @param value - the parsed result object, before normalization
 * @param options - `{ kind }`; `review` or `arbitration`
 * @returns a Chinese refusal reason, or '' when accepted
 */
export function adviceResultProblemOf(record, value, { kind = 'review' } = {}) {
  const issuance = adviceIssuanceOf(record)
  if (issuance.problem !== '') return issuance.problem
  if (!issuance.patchless) return ''
  return patchlessAdviceProblemOf(value, { kind })
}

/**
 * The flow mode the convergence budget follows: a concrete per-Slice override passes through the caller
 * mode unchanged; `auto` falls back to the concrete mode the module/Slice already settled on, and only
 * then to C, because an unresolved auto plan is the full-flow plan.
 * @param mode - the mode the caller passed, possibly `auto`
 * @param slice - one Slice record (for the per-Slice mode override)
 * @returns one of `A1`, `A2`, `B`, `C`
 */
function convergenceModeOf(mode, slice) {
  if (CONCRETE_MODES.includes(mode)) return mode
  if (CONCRETE_MODES.includes(slice?.workflow)) return slice.workflow
  return 'C'
}

/**
 * The Reviewer's root-cause package as one fixed shape, or null when there is nothing usable to read.
 * Missing or invalid enum fields become null instead of guessing; a case needs both `input` and
 * `expected`; an object with no usable field at all is null. This is shape normalization only: whether
 * the evidence is enough to settle a problem is decided by the verification step and the plan below.
 * The options carry the issued advice format: in the patchless format a raw patch is ignored here as
 * well, so a downstream caller that forgot the pre-receipt refusal can never treat it as a method or
 * as L3 guidance. The pre-receipt gate refuses the raw payload first; old callers keep the full shape.
 * @param value - the raw `repair` field of a finding or a `previous` entry
 * @param options - `{ patchless }`; true when the issued format forbids patches
 * @returns `{ origin, risk, cause, principle, solution, cases, failure, patch }`, or null
 */
export function repairOf(value, { patchless = false } = {}) {
  if (!isPlainObject(value)) return null
  const keepPatch = patchless !== true
  const repair = {
    origin: kindOf(value.origin, REPAIR_ORIGINS),
    risk: kindOf(value.risk, REPAIR_RISKS),
    cause: textOf(value.cause),
    principle: textOf(value.principle),
    solution: textOf(value.solution),
    cases: casesOf(value.cases),
    failure: kindOf(value.failure, REPAIR_FAILURES),
    patch: keepPatch ? textOf(value.patch) : null
  }
  const usable = repair.origin !== null || repair.risk !== null || repair.cause !== null
    || repair.principle !== null || repair.solution !== null || (keepPatch && repair.patch !== null)
    || repair.failure !== null || repair.cases.length > 0
  return usable ? repair : null
}

/**
 * The highest risk recorded anywhere on one issue's own packages: the finding, every `previous` verdict
 * and the arbitration package. It is the raw historical fact `latestRepairOf` inherits from, so a newest
 * package that only names a method can never erase a risk the record already proved.
 */
function highestRiskOnIssue(issue) {
  let highest = null
  const consider = (value) => {
    const risk = riskOf(value)
    if (risk === null) return
    if (highest === null || RISK_ORDER[risk] > RISK_ORDER[highest]) highest = risk
  }
  consider(issue?.repair)
  for (const verdict of Array.isArray(issue?.verdicts) ? issue.verdicts : []) consider(verdict?.repair)
  const arbitrated = isPlainObject(issue?.arbitratedRepair) ? issue.arbitratedRepair : null
  if (arbitrated !== null) consider(isPlainObject(arbitrated.repair) ? arbitrated.repair : arbitrated)
  return highest
}

/**
 * The newest root-cause package that speaks about an issue. Candidates are the finding's own package,
 * every `previous` verdict package and the arbitration package the integrator stores as
 * `issue.arbitratedRepair = { round, repair }`.
 *
 * Ordering is by round, highest first; a later `previous` round therefore keeps winning over an older
 * arbitration, and the old verdict list is only read, never rewritten. Within one round the arbitration
 * decision wins over the same round's `previous` entry (the Designer saw that entry and answered it), and
 * a verdict wins over the finding's first package.
 *
 * The returned package inherits the highest risk the issue's own record already proved, plus the
 * classification fields (origin/cause/failure) the newest package did not restate. It never merges an
 * older method, acceptance matrix or patch into the newest one: those belong to the attempt being
 * described now, and guessing them would hand the Fixer a method nobody chose.
 * @param issue - one stored issue
 * @param options - `{ patchless }`; true when the issued format forbids patches
 * @returns the normalized package, or null
 */
export function latestRepairOf(issue, { patchless = false } = {}) {
  const candidates = []
  const ownRound = Number.isInteger(issue?.round) ? issue.round : null
  const own = repairOf(issue?.repair, { patchless })
  if (own !== null) candidates.push({ repair: own, round: ownRound, priority: 0, order: 0 })
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  verdicts.forEach((verdict, index) => {
    const repair = repairOf(verdict?.repair, { patchless })
    if (repair === null) return
    candidates.push({
      repair,
      round: Number.isInteger(verdict?.round) ? verdict.round : null,
      priority: 1,
      order: index
    })
  })
  const arbitrated = isPlainObject(issue?.arbitratedRepair) ? issue.arbitratedRepair : null
  if (arbitrated !== null) {
    const repair = repairOf(isPlainObject(arbitrated.repair) ? arbitrated.repair : arbitrated, { patchless })
    if (repair !== null) {
      candidates.push({
        repair,
        round: Number.isInteger(arbitrated.round) ? arbitrated.round : null,
        priority: 2,
        order: verdicts.length
      })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((left, right) => {
    const leftRound = left.round === null ? -Infinity : left.round
    const rightRound = right.round === null ? -Infinity : right.round
    if (leftRound !== rightRound) return rightRound - leftRound
    if (left.priority !== right.priority) return right.priority - left.priority
    return right.order - left.order
  })
  const result = { ...candidates[0].repair }
  const inheritedRisk = highestRiskOnIssue(issue)
  if (inheritedRisk !== null && (result.risk === null || RISK_ORDER[inheritedRisk] > RISK_ORDER[result.risk])) {
    result.risk = inheritedRisk
  }
  for (const key of ['origin', 'cause', 'failure']) {
    if (result[key] !== null) continue
    const earlier = candidates.slice(1).find((candidate) => candidate.repair[key] !== null)
    if (earlier !== undefined) result[key] = earlier.repair[key]
  }
  return result
}

/**
 * The guidance level of one package: L3 hands a read-only suggested patch, L2 adds a principle and
 * frozen counterexamples, L1 only a solution. Kept here so the task books, review packages and the
 * policy all name the same level.
 * @param value - a normalized or raw repair package
 * @param options - `{ patchless }`; true when the issued format forbids patches, so L3 never appears
 * @returns `'L1'`, `'L2'`, `'L3'`, or null
 */
export function repairLevelOf(value, { patchless = false } = {}) {
  const repair = repairOf(value, { patchless })
  if (repair === null) return null
  if (repair.patch !== null) return 'L3'
  // L2 is the harder level: a principle plus the counterexamples that enforce it. A solution with cases
  // alone stays L1 - the cases freeze the acceptance, they do not upgrade the guidance.
  if (repair.principle !== null && repair.cases.length > 0) return 'L2'
  if (repair.solution !== null || repair.principle !== null || repair.cases.length > 0) return 'L1'
  return null
}

/** The part a question is about: the caller's part, or the part the Slice is working on. */
function partIdOf(part, slice) {
  return typeof part === 'string' && part !== '' ? part : usageKey(slice)
}

/** Whether one issue belongs to a part; an issue without a part belongs to the current one. */
function onPart(issue, partId) {
  return issue?.part === partId || issue?.part === null || issue?.part === undefined
}

/** Whether a finding is a must-fix category, independent of its severity. */
function mustFixOf(issue) {
  return issue?.mustFix !== null && issue?.mustFix !== undefined && issue.mustFix !== false
}

/** The risk of one repair package, or null. */
function riskOf(value) {
  const repair = repairOf(value)
  return repair === null ? null : repair.risk
}

/** The round a review result belongs to when the caller did not name one. */
function currentRoundOf({ slice, round, list, partId }) {
  if (Number.isInteger(round)) return round
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  if (verify !== null && Number.isInteger(verify.round)) return verify.round
  const reviews = (Array.isArray(slice?.reviews) ? slice.reviews : [])
    .filter((item) => isPlainObject(item) && item.part === partId && Number.isInteger(item.round))
  if (reviews.length > 0) return Math.max(...reviews.map((item) => item.round))
  const rounds = (Array.isArray(list) ? list : [])
    .filter((item) => onPart(item, partId) && Number.isInteger(item.round))
    .map((item) => item.round)
  return rounds.length > 0 ? Math.max(...rounds) : 1
}

/**
 * The first effective review round of one part: the round a problem has to come from to count as an
 * initial-review finding. A review record that was invalidated (void round) or skipped (the user skipped
 * the review) is not an effective review and never becomes the boundary.
 *
 * When the part has no effective review on record yet, the review currently being decided is the first
 * effective one: the caller plans the round right before recording it, so a void or skipped earlier record
 * must neither become the boundary nor silently turn the current first review into a re-review.
 * @param currentRound - the round being decided
 * @returns the round number, or null when nothing names one
 */
function firstRoundOf(slice, partId, currentRound) {
  const reviews = (Array.isArray(slice?.reviews) ? slice.reviews : [])
    .filter((item) => isPlainObject(item)
      && item.part === partId
      && Number.isInteger(item.round)
      && item.invalidated !== true
      && item.skipped !== true)
    .map((item) => item.round)
  if (reviews.length > 0) return Math.min(...reviews)
  return Number.isInteger(currentRound) ? currentRound : null
}

/**
 * Whether a problem was found by the first effective review of the part or by a later re-review. Only the
 * round decides: the Reviewer's own `origin` may not flip the stage, because a first-review red problem
 * labelled `missed` would otherwise slip out through the re-review backlog rule and a later normal
 * omission labelled `initial` would otherwise become a blocker. An unreadable old-style record is read as
 * an initial finding - the conservative reading.
 */
function stageOf(issue, context) {
  const round = Number.isInteger(issue?.round) ? issue.round : null
  if (round === null || context.firstRound === null) return 'initial'
  return round === context.firstRound ? 'initial' : 'recheck'
}

/**
 * Whether a problem is severe in the sense the convergence rules use: a core acceptance item or a major
 * risk, a hard requirement (must-fix category) or a contract change. Severity comes from the effective
 * risk of the problem chain, never from the Reviewer's newest suggestion and never from the severity
 * label alone: a plain first-review red problem blocks, but it is not a "major" condition that spends the
 * one Designer arbitration or the one expert fallback round. The caller passes the same-root effective
 * risk, so a problem can never be downgraded by the newest package that omits the risk field.
 */
function severeOf(issue, risk) {
  if (risk === 'core' || risk === 'critical') return true
  if (mustFixOf(issue)) return true
  if (issue?.category === 'contract') return true
  return false
}

/** Whether an issue is unanswered in the round being decided. */
function isQuestionIssue(issue) {
  return issue?.question === true || issue?.status === 'question'
}

/** Whether the current round's verification admitted it could not run the problem. */
function isUnverifiedNow(issue, round) {
  if (issue?.verifyResult !== 'unverified') return false
  return !Number.isInteger(round) || issue?.verifyRound === round
}

/**
 * The root chain of one issue, oldest first. Only an explicit `continues` link to an earlier record of
 * the same part of the same Slice is followed: a cross-part link, a link to a later or same round, a
 * missing record and a cycle all stop the walk instead of inventing a shared root.
 * @param issue - one stored issue
 * @param byId - issue records by id
 * @param partId - the part the question is about
 * @returns the chain, oldest record first; the issue itself is always the last entry
 */
function chainOf(issue, byId, partId) {
  const chain = []
  const seen = new Set()
  let current = issue
  while (isPlainObject(current) && !seen.has(current.id)) {
    seen.add(current.id)
    chain.unshift(current)
    const reference = typeof current.continues === 'string' ? current.continues.trim() : ''
    if (reference === '') break
    const target = byId.get(reference)
    if (!isPlainObject(target) || target.part !== partId) break
    if (Number.isInteger(current.round) && Number.isInteger(target.round) && target.round >= current.round) break
    current = target
  }
  return chain
}

/**
 * How many repair attempts of one root already failed: every Reviewer verdict of the chain that came
 * back unresolved or whose refutation was rejected. A refute-rejected verdict is a failed round just
 * like an unresolved one - the problem stayed open - so it is never read as a pass.
 * @returns the number of failed rounds of the root
 */
function failedRoundsOf(issue, byId, partId) {
  const chain = chainOf(issue, byId, partId)
  const rounds = new Set()
  for (const node of chain) {
    const verdicts = Array.isArray(node?.verdicts) ? node.verdicts : []
    for (const verdict of verdicts) {
      if (verdict?.status !== 'unresolved' && verdict?.status !== 'refute-rejected') continue
      // One real failed repair round is one failed round on the root, however many chain records carry a
      // verdict of that round. A verdict without a round number can only be told apart by its node.
      rounds.add(Number.isInteger(verdict.round)
        ? `round:${verdict.round}`
        : `node:${String(node?.id ?? '')}`)
    }
  }
  return rounds.size
}

/**
 * The method one package asks the Fixer to execute. The solution names the method; a principle or patch
 * added to the same solution is the same attempt dressed differently and must not look new, so the
 * solution is the key whenever it is written. Cases are acceptance data, not a method, and never take
 * part in the comparison.
 */
function methodKeyOf(value) {
  const repair = repairOf(value)
  if (repair === null) return ''
  if (repair.solution !== null) return `solution:${repair.solution}`
  if (repair.principle !== null) return `principle:${repair.principle}`
  if (repair.patch !== null) return `patch:${repair.patch}`
  return ''
}

/**
 * The methods Task 6 really handed to a Fixer on one issue. The fix-round branch appends one entry
 * `{ round, solution, principle, patch }` per problem it dispatches, taking the values from
 * `latestRepairOf`; only those entries are executed methods. A record written before that list existed
 * has none, and the fallback below reads the older shape.
 * @returns a set of method keys
 */
function executedMethodsOf(issue) {
  const keys = new Set()
  const entries = Array.isArray(issue?.executedRepairs) ? issue.executedRepairs : []
  for (const entry of entries) {
    const key = methodKeyOf(entry)
    if (key !== '') keys.add(key)
  }
  return keys
}

/**
 * The methods already executed on this root, for the "the arbitration may not hand back a method that
 * already failed" check.
 *
 * Only the explicit `issue.executedRepairs` list is read: it is written when a formal fix round really
 * hands a method to a Fixer, and the new protocol has no records that predate it. Reviewer suggestions
 * (`issue.repair`, `previous[].repair`, `arbitratedRepair`) are claims about what to do next, not
 * executed attempts, so they never enter this set.
 * @returns a set of method keys
 */
function historicalMethodsOf(issue, byId, partId) {
  const executed = new Set()
  for (const node of chainOf(issue, byId, partId)) {
    for (const key of executedMethodsOf(node)) executed.add(key)
  }
  return executed
}

/**
 * The effective risk of one problem: the highest risk named anywhere in its root chain (finding packages,
 * `previous` verdict packages, the arbitration package) or by the newest arbitration conclusion.
 *
 * The newest suggestion may raise the risk, but it may never lower it: once a core/critical risk is on the
 * chain record, a later conclusion that writes only a solution, or writes a lower risk, cannot turn the
 * problem into a non-major one and let it escape the expert/arbitration conditions.
 */
function effectiveRiskOf(issue, byId, partId, extraRepair) {
  let best = null
  const consider = (value) => {
    const risk = riskOf(value)
    if (risk === null) return
    if (best === null || RISK_ORDER[risk] > RISK_ORDER[best]) best = risk
  }
  for (const node of chainOf(issue, byId, partId)) {
    consider(node?.repair)
    consider(latestRepairOf(node))
    for (const verdict of Array.isArray(node?.verdicts) ? node.verdicts : []) consider(verdict?.repair)
  }
  if (extraRepair !== undefined) consider(extraRepair)
  return best
}

/** Whether a package carries independently judgeable acceptance cases. */
function hasIndependentCases(value) {
  const repair = repairOf(value)
  if (repair === null || repair.cases.length === 0) return false
  return repair.cases.every((item) => hasOwn(item, 'input') && hasOwn(item, 'expected'))
}

/**
 * The key one blocker shares with the other records of its root: the oldest record of the explicit
 * `continues` chain, or - for findings of one round that name the same cause without a link - the same
 * round and cause. A chainless record that another blocker's chain already starts from joins that chain.
 * Two records of different rounds without an explicit link are never merged, because a root may not be
 * assembled across rounds by guesswork.
 * @param issue - one blocker
 * @param chain - the `chainOf` result of the blocker
 * @param referencedRoots - ids that are the oldest record of another blocker's chain
 */
function groupKeyOf(issue, chain, referencedRoots) {
  const rootId = String(chain[0]?.id ?? issue?.id ?? '')
  if (chain.length > 1 || referencedRoots.has(rootId)) return `chain:${rootId}`
  const cause = latestRepairOf(issue)?.cause ?? null
  if (cause !== null) {
    return `cause:${String(issue?.part ?? '')}:${Number.isInteger(issue?.round) ? issue.round : '?'}:${cause.toLowerCase()}`
  }
  return `issue:${String(issue?.id ?? '')}`
}

/**
 * Group the blockers of one decision by root. The group is what one fix package and one arbitration
 * decision are counted against, so repeated records of one root can never spend several rounds or turn
 * one failure into two.
 * @returns array of `{ id, issues, failures, risk, severe, records }`; `records` stays internal
 */
function groupsOf(blockers, byId, context) {
  const chains = new Map()
  const referencedRoots = new Set()
  for (const issue of blockers) {
    const chain = chainOf(issue, byId, context.partId)
    chains.set(issue, chain)
    if (chain.length > 1) referencedRoots.add(String(chain[0]?.id ?? ''))
  }
  const map = new Map()
  for (const issue of blockers) {
    const chain = chains.get(issue)
    const key = groupKeyOf(issue, chain, referencedRoots)
    if (!map.has(key)) {
      map.set(key, {
        id: chain.length > 1 ? chain[0].id : issue.id,
        records: []
      })
    }
    map.get(key).records.push(issue)
  }
  return [...map.values()].map((entry) => {
    const risks = entry.records.map((issue) => effectiveRiskOf(issue, byId, context.partId))
    const risk = risks.reduce((best, item) => {
      if (item === null) return best
      if (best === null || RISK_ORDER[item] > RISK_ORDER[best]) return item
      return best
    }, null)
    return {
      id: entry.id,
      records: entry.records,
      issues: entry.records.map((issue) => issue.id),
      failures: entry.records.reduce((max, issue) => Math.max(max, failedRoundsOf(issue, byId, context.partId)), 0),
      risk,
      severe: entry.records.some((issue) => severeOf(issue, effectiveRiskOf(issue, byId, context.partId)))
    }
  })
}

/**
 * The facts one root is judged by: the most recent failure kind, whether any record names a failure that
 * fixed rounds cannot settle (conflict/design/unknown), how deeply it was disputed, whether the current
 * round admitted it could not be verified, and whether every record is an unanswerable question. Records
 * of the same root are combined once, so one dispute on the root is never lost because a later record
 * wrote another failure kind.
 */
function groupFactsOf(group, context) {
  let latestFailure = null
  let latestFailureRound = null
  let arbitrableFailure = false
  let disputes = 0
  let unverified = false
  let question = true
  for (const issue of group.records) {
    const repair = latestRepairOf(issue)
    if (repair?.failure !== null && repair?.failure !== undefined) {
      if (ARBITRATION_FAILURES.includes(repair.failure)) arbitrableFailure = true
      const round = Number.isInteger(issue?.round) ? issue.round : null
      if (latestFailure === null
        || (round !== null && (latestFailureRound === null || round >= latestFailureRound))) {
        latestFailure = repair.failure
        latestFailureRound = round
      }
    }
    const count = Number.isInteger(issue?.disputes) ? issue.disputes : 0
    if (count > disputes) disputes = count
    if (isUnverifiedNow(issue, context.currentRound)) unverified = true
    if (!isQuestionIssue(issue)) question = false
  }
  return { failure: latestFailure, arbitrableFailure, disputes, unverified, question }
}

/**
 * The blocker classification of one unresolved issue. The record itself never blocks; the rule reads the
 * key fields and answers `blocker`, `backlog` or `settled`.
 *
 * First review: a red or hard-requirement problem blocks, an ordinary yellow problem goes to the
 * backlog. Re-review: only the original goal and direct regressions are in scope, so a newly found
 * initial-review omission or an out-of-scope finding is backlogged by default - even a red one - unless
 * it is a hard requirement or a core/major risk; a direct regression only blocks when it is severe; and
 * a same-root re-report always blocks, because a known open root may not escape by being renamed.
 * @returns `'blocker'`, `'backlog'` or `'settled'`
 */
function dispositionOf(issue, context) {
  if (issue?.status === 'closed') return 'settled'
  const stage = stageOf(issue, context)
  const repair = latestRepairOf(issue)
  // One shared same-root risk source: the disposition may not read a newest package that dropped the
  // risk field, and it must see the risk the rest of the chain already proved.
  const risk = context.byId instanceof Map
    ? effectiveRiskOf(issue, context.byId, context.partId)
    : repair?.risk ?? null
  const severe = severeOf(issue, risk)
  const hardInitial = stage === 'initial' && (issue?.severity === 'red' || mustFixOf(issue))
  if (isQuestionIssue(issue)) return severe || hardInitial ? 'blocker' : 'backlog'
  if (isUnverifiedNow(issue, context.currentRound)) return severe || hardInitial ? 'blocker' : 'backlog'
  // A re-report that explicitly continues an earlier open blocker stays a blocker even when the new
  // finding forgot its own package: an unresolved root may not escape by losing its metadata.
  const earlier = context.byId instanceof Map ? chainOf(issue, context.byId, context.partId).slice(0, -1) : []
  const continuesOpenBlocker = earlier.some((node) => node?.status !== 'closed' && !isQuestionIssue(node)
    && (node?.severity === 'red' || mustFixOf(node)
      || severeOf(node, effectiveRiskOf(node, context.byId, context.partId))))
  if (continuesOpenBlocker) return 'blocker'
  // The first effective review is judged first and on its own rules: a red or hard-requirement finding
  // blocks there, whatever origin the Reviewer wrote on it.
  if (stage === 'initial') return hardInitial || severe ? 'blocker' : 'backlog'
  if (repair?.origin === 'same') return 'blocker'
  if (repair?.origin === 'regression') return severe ? 'blocker' : 'backlog'
  if (severe) return 'blocker'
  // A later re-review only keeps a new omission/outside finding when it is really severe; the origin claim
  // (`missed`, `outside`, `initial`, or nothing) never turns a plain later finding into a blocker.
  return 'backlog'
}

/** Whether an ordinary yellow problem explicitly continues an open blocker's root. */
function linkedToBlocker(issue, blockers) {
  if (issue?.severity !== 'yellow' || isQuestionIssue(issue)) return false
  const continues = typeof issue?.continues === 'string' ? issue.continues.trim() : ''
  if (continues !== '') return blockers.some((blocker) => blocker?.id === continues)
  const id = typeof issue?.id === 'string' ? issue.id : ''
  if (id === '') return false
  return blockers.some((blocker) => typeof blocker?.continues === 'string' && blocker.continues.trim() === id)
}

/** Whether the user already gave an explicit ruling on one issue. */
function userRuledOn(issue) {
  const decision = isPlainObject(issue?.userDecision) ? issue.userDecision : null
  if (decision === null) return false
  return typeof decision.outcome === 'string' && decision.outcome.trim() !== ''
}

/** The in-flight arbitration of this Slice, or null. */
function pendingArbitrationOf(slice) {
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  const record = isPlainObject(verify?.arbitration) ? verify.arbitration : null
  if (record === null) return null
  return record.ingestedAt === null || record.ingestedAt === undefined ? record : null
}

/** Why no arbitration may be dispatched right now, or null when it may. */
function arbitrationRefusalOf({ mode, usage, limits, dispatchExhausted }) {
  if (mode === 'A1') return 'A1 模式没有 Designer 裁决兜底，普通问题留待办、重大项停下问用户'
  if (usage.arbitrations >= 1) return '这一段的技术裁决已经用过一次，同根问题还不能收口'
  if (dispatchExhausted) return '总派发预算已经用完，没有余量再派一次技术裁决'
  return null
}

/**
 * The conditional expert fallback round availability, before any arbitration result is read: the mode
 * must have a fallback, it must be unused, the user must not have lowered the fix ceiling below the
 * mode's regular allowance, and the total dispatch budget must still have room.
 */
function expertAvailabilityOf({ mode, usage, limits, dispatchExhausted, severe }) {
  let reason = null
  if (mode === 'A1') reason = 'A1 模式没有专家兜底轮'
  else if (limits.expertFixes <= 0) reason = '用户把修复轮次上限压到模式常规轮数以下，不转成专家轮'
  else if (usage.expertFixes >= limits.expertFixes) reason = '这一段的专家兜底轮已经用过'
  else if (dispatchExhausted) reason = '总派发预算已经用完，没有余量开专家兜底轮'
  const available = reason === null && severe
  return { available, reason: available ? null : reason }
}

/**
 * Decide what a new-protocol round does next, without writing anything.
 *
 * The blockers and the backlog are separated by the record rules, not by severity alone; a root's
 * failures are counted once however many records it has. Then, in this order:
 *   1. a contract problem always stops for the user;
 *   2. an in-flight Designer arbitration means "continue the current step" (verify), never a stop;
 *   3. a severe root whose failure count reached the mode's regular allowance, or whose latest failure
 *      reason is conflict/design/unknown, or which was disputed by a rejected refutation, is handed to
 *      the Designer arbitration when one is still allowed;
 *   4. a severe root that still has room and no trigger keeps the normal verify/fix path;
 *   5. ordinary blockers at an exhausted budget go to the backlog, while severe ones stop.
 *
 * @param options - `{ slice, part, mode, issues, round, budget }`; `mode` is the mode the flow really
 *   uses (resolve `auto` before calling), `budget` is `{ fixRounds, dispatches }` from `budgetOf`
 * @returns `{ action, blockers, backlog, reason, expert, groups, pendingArbitration }`; `action` is
 *   `verify` (keep the normal verify/fix path), `arbitrate` (dispatch the one Designer arbitration),
 *   `stop` (the user has to decide) or `done` (no blockers remain)
 */
export function planConvergence({ slice, part, mode, issues, round, budget } = {}) {
  const resolvedMode = convergenceModeOf(mode, slice)
  const partId = partIdOf(part, slice)
  const list = (Array.isArray(issues) ? issues : (Array.isArray(slice?.issues) ? slice.issues : []))
    .filter((item) => isPlainObject(item))
  const byId = new Map()
  for (const item of list) if (typeof item.id === 'string' && item.id !== '') byId.set(item.id, item)
  const currentRound = currentRoundOf({ slice, round, list, partId })
  const context = {
    partId,
    currentRound,
    firstRound: firstRoundOf(slice, partId, currentRound),
    byId
  }
  const limits = convergenceLimitsOf({ mode: resolvedMode, budget })
  const usage = usageOf(slice, partId)
  const dispatchExhausted = usage.dispatches >= limits.dispatches

  const unresolved = list.filter((item) => onPart(item, partId) && item.status !== 'closed')
  const classified = unresolved.map((item) => ({ issue: item, kind: dispositionOf(item, context) }))
  const blockerRecords = classified.filter((item) => item.kind === 'blocker').map((item) => item.issue)
  const backlogRecords = classified.filter((item) => item.kind === 'backlog').map((item) => item.issue)
  // A yellow problem that explicitly continues an open blocker's root is fixed together with it.
  for (const item of classified) {
    if (item.kind !== 'backlog') continue
    if (!linkedToBlocker(item.issue, blockerRecords)) continue
    item.kind = 'blocker'
    blockerRecords.push(item.issue)
    const index = backlogRecords.indexOf(item.issue)
    if (index >= 0) backlogRecords.splice(index, 1)
  }
  // One root is one group, however many records of it are open: the grouping is computed once and reused,
  // so a root can never spend two arbitration decisions or two fix dispositions in one plan.
  const groupRecords = blockerRecords.length === 0 ? [] : groupsOf(blockerRecords, byId, context)
  const blockerIds = [...new Set(blockerRecords.map((item) => item.id))]
  const backlogIds = [...new Set(backlogRecords.map((item) => item.id))]
  const groups = groupRecords.map((group) => ({
    id: group.id, issues: group.issues, failures: group.failures, risk: group.risk, severe: group.severe
  }))
  const severe = groups.some((group) => group.severe)
  const expert = expertAvailabilityOf({ mode: resolvedMode, usage, limits, dispatchExhausted, severe })
  const base = { blockers: blockerIds, backlog: backlogIds, groups }

  if (blockerRecords.length === 0) {
    return { action: 'done', ...base, reason: null, expert: { available: false, reason: expert.reason }, pendingArbitration: false }
  }
  // A contract problem stops for the user only while it is undecided. Once the user gave an explicit
  // ruling on it, the flow may continue: the ruling is the permission the stop was waiting for.
  const contract = blockerRecords.find((item) => item?.category === 'contract' && !userRuledOn(item))
  if (contract !== undefined) {
    return {
      action: 'stop',
      ...base,
      reason: `审查发现要改用户契约的问题 ${String(contract.id)}：${String(contract.issue ?? '')}。契约归用户决定，停下来等用户。`,
      expert: { available: false, reason: '契约问题由用户决定，不走技术裁决' },
      pendingArbitration: false
    }
  }
  if (pendingArbitrationOf(slice) !== null) {
    return {
      action: 'verify',
      ...base,
      reason: null,
      expert: { available: false, reason: '技术裁决还在进行中' },
      pendingArbitration: true
    }
  }

  let stopReason = null
  let arbitrateGroup = null
  const exhaustedNormalIds = new Set()
  for (const group of groupRecords) {
    const facts = groupFactsOf(group, context)
    const disputed = facts.disputes > 0
    const arbitrableFailure = facts.arbitrableFailure
    if (!group.severe) {
      // An ordinary problem never spends the one arbitration unless its own record shows a real dispute;
      // otherwise it simply keeps the normal path until the budget runs out, then goes to the backlog.
      if ((disputed || arbitrableFailure) && arbitrateGroup === null) {
        const refusal = arbitrationRefusalOf({ mode: resolvedMode, usage, limits, dispatchExhausted })
        if (refusal === null) {
          arbitrateGroup = group
          continue
        }
      }
      if (group.failures >= CONVERGENCE_FIX_BUDGET[limits.mode] || dispatchExhausted
        || usage.fixRounds >= limits.fixRounds) {
        for (const issue of group.records) exhaustedNormalIds.add(issue.id)
      }
      continue
    }
    if (facts.unverified) {
      // Nobody could run the problem: an arbitration is not a substitute for evidence. It stays an
      // unresolved item and the normal targeted verification path continues while a dispatch is left.
      if (dispatchExhausted) {
        stopReason ??= `问题 ${group.issues.join('、')} 还没有核实结论，而总派发预算已经用完，无法再补核实；停下等用户决定。`
      }
      continue
    }
    const escalation = group.failures >= CONVERGENCE_FIX_BUDGET[limits.mode]
      || arbitrableFailure || disputed || facts.question
    if (escalation) {
      const refusal = arbitrationRefusalOf({ mode: resolvedMode, usage, limits, dispatchExhausted })
      if (refusal !== null) {
        stopReason ??= `同根问题 ${group.issues.join('、')} 还没收口：${refusal}；需要用户决定。`
      } else if (arbitrateGroup === null) {
        arbitrateGroup = group
      }
      continue
    }
    if (dispatchExhausted) {
      stopReason ??= `问题 ${group.issues.join('、')} 属于核心/重大项，而总派发预算已经用完；停下等用户决定。`
    } else if (usage.fixRounds >= limits.fixRounds) {
      stopReason ??= `问题 ${group.issues.join('、')} 还要修，但这一段可用的修复轮数（${usage.fixRounds}/${limits.fixRounds}）已经用完；低上限不扩成专家轮，停下等用户决定。`
    }
  }

  if (stopReason !== null) {
    return { action: 'stop', ...base, reason: stopReason, expert: { available: false, reason: expert.reason }, pendingArbitration: false }
  }
  if (arbitrateGroup !== null) {
    const threshold = CONVERGENCE_FIX_BUDGET[limits.mode]
    const reasons = []
    if (arbitrateGroup.failures >= threshold) {
      reasons.push(`同一根因已经失败 ${arbitrateGroup.failures} 次（${limits.mode} 模式常规上限 ${threshold} 轮）`)
    }
    const facts = groupFactsOf(arbitrateGroup, context)
    if (facts.arbitrableFailure) {
      const kind = facts.failure !== null && ARBITRATION_FAILURES.includes(facts.failure)
        ? facts.failure
        : 'conflict'
      reasons.push(`这条根因出现过 ${kind}，靠固定的修复轮次收敛不了`)
    }
    if (facts.disputes > 0) reasons.push('反证被驳回，双方对结论有争议')
    if (facts.question) reasons.push('问题无法判定，需要技术裁决')
    const arbitrateExpert = expertAvailabilityOf({
      mode: resolvedMode, usage, limits, dispatchExhausted, severe: arbitrateGroup.severe
    })
    return {
      action: 'arbitrate',
      ...base,
      reason: `问题 ${arbitrateGroup.issues.join('、')}：${reasons.join('；')}。转 Designer 技术裁决（每段至多一次）。`,
      expert: arbitrateExpert,
      pendingArbitration: false
    }
  }
  const remaining = blockerIds.filter((id) => !exhaustedNormalIds.has(id))
  const finalBacklog = [...new Set([...backlogIds, ...blockerIds.filter((id) => exhaustedNormalIds.has(id))])]
  if (remaining.length === 0) {
    return {
      action: 'done',
      blockers: [],
      backlog: finalBacklog,
      groups,
      reason: null,
      expert: { available: false, reason: expert.reason },
      pendingArbitration: false
    }
  }
  return {
    action: 'verify',
    blockers: remaining,
    backlog: finalBacklog,
    groups,
    reason: null,
    expert,
    pendingArbitration: false
  }
}

/**
 * Judge one arbitration receipt before the caller consumes it. This is the "after the arbitration"
 * counterpart of `planConvergence`: it reads `slice.verify.arbitration` (or the record the caller
 * passes), applies the decisions in memory, and answers whether the one conditional expert fallback fix
 * round may open. It never counts anything: the arbitration counter is raised by the dispatch action and
 * the expert counter by the caller that really opens the round.
 *
 * Severity comes from the problem chain's effective risk, never from the newest decision alone: an
 * arbitration that writes only `{solution, cases}` cannot downgrade a historically core/critical problem.
 * The fallback is allowed only for a really severe blocker, only with a method that was not already
 * executed on this root, only with independently judgeable cases, only while the user ceiling still
 * covers the mode's regular allowance, and only with total dispatch budget left.
 *
 * A confirmed problem never leaves the round silently. Every confirmed decision ends in exactly one of:
 * `fixes` (the expert round), `normalFixes` (a regular fix round still fits), `backlog` (no regular round
 * fits any more) or `stopReason` (the user has to decide). A decision that cannot settle the problem
 * (unverified) or that only downgrades/refutes it never opens a round on its own.
 * @param options - `{ slice, part, mode, issues, decisions, budget, round, arbitration }`
 * @returns `{ available, reason, fixes, normalFixes, backlog, blocked, stopReason }`; `fixes` /
 *   `normalFixes` are `{ id, repair }` records the caller opens a fix round for, `backlog` are ids the
 *   caller has to write into the module backlog, `stopReason` is set when the caller must stop for the user
 */
export function planExpertFix({ slice, part, mode, issues, decisions, budget, round, arbitration } = {}) {
  const resolvedMode = convergenceModeOf(mode, slice)
  const partId = partIdOf(part, slice)
  const list = (Array.isArray(issues) ? issues : (Array.isArray(slice?.issues) ? slice.issues : []))
    .filter((item) => isPlainObject(item))
  const byId = new Map()
  for (const item of list) if (typeof item.id === 'string' && item.id !== '') byId.set(item.id, item)
  const record = isPlainObject(arbitration)
    ? arbitration
    : (isPlainObject(slice?.verify?.arbitration) ? slice.verify.arbitration : null)
  const limits = convergenceLimitsOf({ mode: resolvedMode, budget })
  const usage = usageOf(slice, partId)
  const dispatchExhausted = usage.dispatches >= limits.dispatches
  const empty = {
    available: false, reason: null, fixes: [], normalFixes: [], backlog: [], blocked: [], stopReason: null
  }

  if (record === null) {
    return { ...empty, reason: '没有已登记的技术裁决记录，不能开专家兜底轮' }
  }
  if (typeof record.part === 'string' && record.part !== partId) {
    return { ...empty, reason: `技术裁决属于 ${record.part}，不是这一段 ${partId}，不能拿来开专家轮` }
  }
  if (Number.isInteger(record.round) && Number.isInteger(round) && record.round !== round) {
    return { ...empty, reason: `技术裁决对应第 ${record.round} 轮，不是这一次的第 ${round} 轮` }
  }
  const currentRound = Number.isInteger(round)
    ? round
    : (Number.isInteger(record.round) ? record.round : currentRoundOf({ slice, round, list, partId }))
  const context = {
    partId,
    currentRound,
    firstRound: firstRoundOf(slice, partId, currentRound),
    byId
  }
  const decisionList = (Array.isArray(decisions) ? decisions : []).filter((item) => isPlainObject(item))
  if (decisionList.length === 0) {
    return { ...empty, reason: '裁决收件里没有结论，不能开专家兜底轮' }
  }

  const fixes = []
  const blocked = []
  let stopReason = null
  const confirmed = []
  for (const decision of decisionList) {
    const id = typeof decision.id === 'string' ? decision.id.trim() : ''
    const result = typeof decision.result === 'string' ? decision.result.trim() : ''
    if (!ARBITRATION_RESULTS.includes(result)) continue
    const issue = byId.get(id)
    if (issue === undefined) {
      stopReason ??= `裁决结论 ${id || '（没有编号）'} 找不到对应的问题记录，不能假装已收口。`
      continue
    }
    if (result === 'refuted' || result === 'downgrade') continue
    if (result === 'unverified') {
      blocked.push(id)
      stopReason ??= `裁决也没有核实 ${id}，证据不足不能据此通过，也不能据此开专家兜底轮；停下等用户决定。`
      continue
    }
    const repair = repairOf(decision.repair)
    if (repair === null) {
      blocked.push(id)
      stopReason ??= `裁决 ${id} 的结论是 confirmed，但没有可用的根因包或方案，不能自动修复。`
      continue
    }
    // The newest conclusion may raise the risk, but it may never lower the chain's effective risk.
    const effectiveRisk = effectiveRiskOf(issue, byId, partId, repair)
    const severe = severeOf(issue, effectiveRisk)
    blocked.push(id)
    if (!severe) {
      // Not a major condition: the caller still has to fix or backlog it, it may not be closed as passed.
      confirmed.push({ id, repair, severe: false })
      continue
    }
    if (repair.solution === null) {
      stopReason ??= `裁决 ${id} 没有给出新方案，专家兜底轮没有可执行的修复包。`
      continue
    }
    if (!hasIndependentCases(repair)) {
      stopReason ??= `裁决 ${id} 没有可独立验证的验收用例，专家兜底轮不能只凭结论开。`
      continue
    }
    const key = methodKeyOf(repair)
    if (key !== '' && historicalMethodsOf(issue, byId, partId).has(key)) {
      stopReason ??= `裁决 ${id} 给的还是已经失败过的旧方案（${String(repair.solution)}），不能重复失败，专家兜底轮不开放。`
      continue
    }
    confirmed.push({ id, repair, severe: true })
  }
  if (stopReason !== null) {
    return { ...empty, blocked, stopReason }
  }
  const severeConfirmed = confirmed.filter((item) => item.severe)
  const normalConfirmed = confirmed.filter((item) => !item.severe)
  const asFixes = (items) => items.map((item) => ({ id: item.id, repair: item.repair }))
  if (severeConfirmed.length === 0) {
    if (normalConfirmed.length === 0) {
      return { ...empty, reason: '裁决结论没有留下未决的 confirmed 问题，按正常流程收口' }
    }
    const canNormalFix = !dispatchExhausted && usage.fixRounds < limits.fixRounds
    if (canNormalFix) {
      return {
        ...empty,
        reason: '裁决确认的问题不构成重大阻塞，按常规修复轮处理',
        normalFixes: asFixes(normalConfirmed),
        blocked: normalConfirmed.map((item) => item.id)
      }
    }
    return {
      ...empty,
      reason: '裁决确认的问题不构成重大阻塞，但常规修复轮已经用完，转入待办',
      backlog: normalConfirmed.map((item) => item.id)
    }
  }
  let reason = null
  if (resolvedMode === 'A1') reason = 'A1 模式没有专家兜底轮'
  else if (limits.expertFixes <= 0) reason = '用户把修复轮次上限压到模式常规轮数以下，不能转成专家轮'
  else if (usage.expertFixes >= limits.expertFixes) reason = '这一段的专家兜底轮已经用过一次，不能重复开'
  else if (usage.dispatches >= limits.dispatches) reason = '总派发预算已经用完，没有余量开专家兜底轮'
  if (reason !== null) {
    return {
      ...empty,
      blocked,
      stopReason: `${reason}；而裁决确认的重大阻塞还在（${severeConfirmed.map((item) => item.id).join('、')}），停下等用户决定。`
    }
  }
  // One expert round carries every confirmed problem of this receipt; the severe ones decide its
  // eligibility, and a normal one must not be left open next to it.
  fixes.push(...asFixes(confirmed))
  return { available: true, reason: null, fixes, normalFixes: [], backlog: [], blocked, stopReason: null }
}
