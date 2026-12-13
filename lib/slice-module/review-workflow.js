/**
 * Review-side workflows: how a user skip reaches the review entrance, what the review writes when it
 * was skipped, and the pure shape the progress supervisor uses to void an in-flight review.
 *
 * This file is the seam between `workflow.js` (policy and skip records) and `review-actions.js` (the
 * actual review rounds). It holds no state of its own: every function reads the module / Slice document
 * or a draft of it and answers one question, so the entrance check, the record written for a skip, and
 * the in-flight invalidation all follow the same rule instead of growing three copies.
 *
 * The stage names are the workflow ones: a first review is `review`, the review after a fix round is
 * `recheck`. A `slice` / `module` scope `review` skip also covers the rechecks; a `once` rule covers
 * exactly one occurrence and must never leak into the next review. The policy in `workflow.js` already
 * answers with live rules only (a spent `once` rule no longer counts), so the helpers here reuse it and
 * only spend the rule / read its words where the stage really is reached.
 */

import { usageKey, usageOf } from './budget.js'
import { skipHistory, skips, stageTextOf } from './workflow.js'

/** A plain object check, local because this file never imports an action module. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The two stages the review entrance can be asked about. */
export const REVIEW_STAGES = ['review', 'recheck']

/**
 * Which workflow stage this review entrance is: the review after a fix round is `recheck`, every other
 * review is `review`. The part is the unit of fix rounds, so a Slice with no fix round spent on its
 * current part is still in its first review, whatever the global round number says.
 * @param module - the module document
 * @param slice - the Slice document
 * @returns `'review'` or `'recheck'`
 */
export function reviewStageOf(module, slice) {
  const partId = usageKey(slice)
  const usage = usageOf(slice, partId)
  // The review after any formal fix round is a recheck, the conditional expert fallback included: that
  // round carries a new fix list without raising the regular fix-round counter.
  const fixed = (Number.isInteger(usage?.fixRounds) && usage.fixRounds > 0)
    || (Number.isInteger(usage?.expertFixes) && usage.expertFixes > 0)
  return fixed ? 'recheck' : 'review'
}

/** Whether a stored skip record speaks about one stage, with the review → recheck widening. */
function ruleCoversStage(rule, stage) {
  if (rule?.active === false) return false
  if (typeof rule?.stage !== 'string') return false
  if (rule.stage === stage) return true
  return stage === 'recheck' && rule.stage === 'review' && rule.scope !== 'once'
}

/**
 * The skip record that still has to be consumed for this review entrance, or null.
 *
 * `skips()` is the policy answer and already speaks about live rules only (a spent `once` rule or an
 * applied stage no longer counts), so it decides whether this entrance is skipped at all. The scan only
 * resolves the record object the caller consumes and reports; mode-implied skips are not repeated here,
 * because the shipped modes never skip the review itself.
 * @param module - the module document
 * @param slice - the Slice document
 * @returns the rule record, or null when this entrance is not skipped
 */
export function reviewSkipRule(module, slice) {
  const stage = reviewStageOf(module, slice)
  if (!skips(module, slice, stage)) return null
  for (const record of skipHistory(module, slice)) {
    // A `once` rule that was already spent is history: the entrance must report the live rule that
    // actually makes `skips()` true, not the words of an older skip of the same stage.
    if (record.scope === 'once' && record.consumedAt !== null && record.consumedAt !== undefined) continue
    if (ruleCoversStage(record, stage)) return record
  }
  return null
}

/**
 * A skip the user registered after one review round was already dispatched. The skip wins: the round is
 * void, its result must never be taken back, and the caller reports it instead of quietly finishing a
 * review nobody wanted. This is the safety net for a result that arrives after the skip; the progress
 * supervisor's in-flight void hook normally invalidates the round first.
 *
 * Only a rule that speaks about **this** stage can void the round: a `recheck` rule registered while a
 * first review is out targets a later stage and must not kill the round that is already dispatched. The
 * live-rule policy in `workflow.js` already ignores revoked and spent rules, and a `once` rule spent by
 * another Slice is excluded here; only a skip strictly after the dispatch can override it (an equal
 * instant cannot prove order). The widening is the shared one: a `slice` / `module` scoped `review` rule
 * also covers a recheck, a `once` one never leaks.
 * @param module - the module document
 * @param slice - the Slice document
 * @param record - the review round waiting for its result
 * @param options - `{ stage }`; the stage the round really is, when the caller already knows it
 * @returns the skip record that voids the round, or null
 */
export function reviewSkipAfter(module, slice, record, { stage = null } = {}) {
  const at = typeof record?.at === 'string' ? record.at : ''
  if (at === '') return null
  const wanted = typeof stage === 'string' && stage !== '' ? stage : reviewStageOf(module, slice)
  for (const item of skipHistory(module, slice)) {
    if (!ruleCoversStage(item, wanted)) continue
    if (String(item.at ?? '') <= at) continue
    // A module-wide `once` rule can be spent by another Slice; that is not this round's decision.
    if (item.scope === 'once' && item.consumedAt !== null && item.consumedAt !== undefined
      && String(item.consumedBy ?? '') !== String(slice?.id ?? '')) {
      continue
    }
    return item
  }
  return null
}

/**
 * The live skip rule that still has to be spent for one plain stage (`verify` / `fix`) at its entrance.
 *
 * `skips()` also answers true for a stage that was already skipped once and for mode-implied skips; an
 * entrance must not skip an occurrence the user never authorized, so this reads the live records only:
 * an active matching rule whose `once` was not spent yet. Mode-implied skips are policy and have no
 * record here, so they never short-circuit a stage the shipped modes do not skip anyway. The caller
 * spends the rule in the same write that changes the state.
 * @param module - the module document
 * @param slice - the Slice document
 * @param stage - the stage name (`verify` / `fix` are the ones this file is used for)
 * @returns the rule record, or null when this entrance is not skipped
 */
export function stageSkipRule(module, slice, stage) {
  const name = String(stage ?? '')
  if (name === '') return null
  if (!skips(module, slice, name)) return null
  for (const record of skipHistory(module, slice)) {
    if (record.active !== true) continue
    if (record.stage !== name) continue
    if (record.scope === 'once' && record.consumedAt !== null && record.consumedAt !== undefined) continue
    return record
  }
  return null
}

/**
 * Tie one review entrance to the evidence it really has. The material is what the check of this Slice
 * last recorded: its number, whether it was a real command check or a skipped / unbased one, its files
 * and the archived patch bytes with the fingerprint the module keeps. Nothing here invents a commit, a
 * command or a pass.
 * @param check - the last entry of `slice.checks`
 * @returns `{ n, passed, skipped, unbased, commit, files, patchPath, patchSha256 }`
 */
export function reviewCheckBinding(check) {
  // A normal command check names its record and the files it touched; a skipped / unbased check writes
  // the files and (when it archived one) the patch directly. Both shapes are evidence of the same round,
  // so the binding accepts either instead of reporting an empty material.
  const files = (Array.isArray(check?.files) ? check.files : (Array.isArray(check?.filesTouched) ? check.filesTouched : []))
    .filter((file) => typeof file === 'string' && file !== '')
  return {
    n: Number.isInteger(check?.n) ? check.n : null,
    passed: check?.passed === true,
    skipped: check?.skipped === true,
    unbased: check?.unbased === true,
    commit: typeof check?.commit === 'string' && check.commit !== '' ? check.commit : null,
    files,
    patchPath: typeof check?.patchPath === 'string' && check.patchPath !== '' ? check.patchPath : null,
    patchSha256: typeof check?.patchSha256 === 'string' && check.patchSha256 !== '' ? check.patchSha256 : null,
    // The record file is the only place a normal check stores its archived patch; a skipped / unbased
    // check writes no command record, so this stays null for exactly those rounds.
    checkFile: typeof check?.checkFile === 'string' && check.checkFile !== '' ? check.checkFile : null
  }
}

/**
 * The review record a skipped review entrance writes. It says who skipped which stage and with which
 * words, and it carries the real material the check measured, so the report can show what was skipped
 * instead of implying the round passed. There are deliberately no counts, no result path and no
 * "passed" marker: a skip is neither a pass nor a review.
 * @param options - `{ slice, partId, round, stage, rule, check, at }`
 * @returns the record to append to `slice.reviews`
 */
export function skippedReviewRecordOf({ slice, partId, round, stage, rule, check, at } = {}) {
  const binding = reviewCheckBinding(check)
  return {
    part: partId,
    round,
    skipped: true,
    stage,
    skip: {
      scope: rule?.scope === 'slice' || rule?.scope === 'module' ? rule.scope : 'once',
      userQuote: typeof rule?.userQuote === 'string' ? rule.userQuote : '',
      at: typeof rule?.at === 'string' ? rule.at : '',
      ruleId: typeof rule?.ruleId === 'string' ? rule.ruleId : (typeof rule?.id === 'string' ? rule.id : null)
    },
    // The material the skip was taken on: the same check binding every later stage can read.
    check: binding.n,
    checkPassed: binding.passed,
    checkSkipped: binding.skipped,
    checkUnbased: binding.unbased,
    commit: binding.commit,
    files: binding.files,
    patchPath: binding.patchPath,
    patchSha256: binding.patchSha256,
    checkFile: binding.checkFile,
    at: String(at ?? ''),
    ingestedAt: null,
    resultPath: null,
    counts: null
  }
}

/**
 * Append the real evidence record of a review entrance that was skipped: the round number, the user's
 * own record and the binding of the check that was last measured. The progress supervisor calls this
 * inside the same `updateModule` write that consumes the skip and moves the Slice to `report-ready`, so
 * the report can show a skipped review round with its material instead of only a status change. No
 * counts, no result path and no pass are written: a skip is neither a review nor a pass.
 * @param target - the Slice draft inside an `updateModule` mutation
 * @param options - `{ stage, rule, check, at, partId }`; `rule` is the skip record being consumed and
 *   `check` the last `slice.checks` entry (read from the draft when omitted)
 * @returns the appended review record, or null when the draft is not a Slice
 */
export function applyReviewSkipRecord(target, { stage = 'review', rule = null, check = null, at = '', partId = null } = {}) {
  if (!isPlainObject(target)) return null
  const part = typeof partId === 'string' && partId !== '' ? partId : usageKey(target)
  const reviews = Array.isArray(target.reviews) ? target.reviews : []
  const issues = Array.isArray(target.issues) ? target.issues : []
  // The skipped round takes the next free number of this part, so it can never overwrite the result
  // file, package or task book of a round somebody already used.
  let round = 0
  for (const review of reviews) {
    if (review?.part === part && Number.isInteger(review?.round)) round = Math.max(round, review.round)
  }
  for (const issue of issues) {
    if (issue?.part === part && Number.isInteger(issue?.round)) round = Math.max(round, issue.round)
  }
  const checks = Array.isArray(target.checks) ? target.checks : []
  const binding = check ?? (checks.length > 0 ? checks[checks.length - 1] : null)
  const record = skippedReviewRecordOf({ slice: target, partId: part, round: round + 1, stage, rule, check: binding, at })
  target.reviews = [...reviews, record]
  return record
}

/** Bind any recovered continuation to the exact check and review that authorized it. */
export function recoveryReadyBindingOf(target) {
  const checks = Array.isArray(target?.checks) ? target.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const check = Number.isInteger(lastCheck?.n) ? lastCheck.n : null
  const commit = typeof lastCheck?.commit === 'string' ? lastCheck.commit : null
  const reviews = Array.isArray(target?.reviews) ? target.reviews : []
  let authorized = null
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index]
    if (review?.invalidated === true) continue
    if (typeof review?.ingestedAt === 'string' && review.ingestedAt !== '' && Number.isInteger(review?.round)) {
      authorized = review
    }
    break
  }
  const bound = authorized !== null && authorized.check === check && authorized.commit === commit
  const round = bound ? authorized.round : null
  return { check, commit, round, readyCheck: check, readyCommit: commit, readyRound: round }
}

/**
 * Mark the review round(s) in flight as invalidated because the user skipped the stage while they were
 * open. This is the pure mutation the progress supervisor applies inside its own `updateModule`: no I/O,
 * no status change, no issue deletion. The findings of the void round stay on the record and the open
 * problems stay open, so a report written right after the skip still says what was never settled.
 *
 * The progress supervisor passes the concrete round it selected as `{ review }` (and its own reason);
 * a caller that names only the part or the round still gets that part / round voided. `stage` only
 * labels the reason, because the records already say which stage they belong to.
 * @param target - the Slice draft inside an `updateModule` mutation
 * @param options - `{ stage, skipRecord, at, round, part, review, reason }`
 * @returns `{ invalidated, unresolved, note }`; `invalidated` lists the voided rounds, `unresolved`
 *   the still-open issue ids of that part, `note` is one sentence for the Lead
 */
export function reviewSkipMutation(target, {
  stage = 'review', skipRecord = null, at = '', round = null, part = null, review = null, reason = ''
} = {}) {
  const partId = typeof part === 'string' && part !== ''
    ? part
    : (isPlainObject(review) && typeof review.part === 'string' ? review.part : usageKey(target))
  const wantedRound = Number.isInteger(round)
    ? round
    : (isPlainObject(review) && Number.isInteger(review.round) ? review.round : null)
  const namedReview = isPlainObject(review)
  const reviews = Array.isArray(target?.reviews) ? target.reviews : []
  const invalidated = []
  const quote = typeof skipRecord?.userQuote === 'string' && skipRecord.userQuote.trim() !== ''
    ? skipRecord.userQuote.trim()
    : ''
  target.reviews = reviews.map((item) => {
    if (item?.invalidated === true) return item
    if (item?.part !== partId) return item
    if (namedReview) {
      // The supervisor already chose the round: match it by round and never fall through to another one.
      if (item?.round !== wantedRound) return item
    } else if (item?.ingestedAt == null && wantedRound !== null && item?.round !== wantedRound) {
      return item
    }
    invalidated.push(Number.isInteger(item?.round) ? item.round : null)
    const why = typeof reason === 'string' && reason.trim() !== ''
      ? reason.trim()
      : `用户跳过了${stageTextOf(stage)}${quote === '' ? '' : `（原话：${quote}）`}`
    return {
      ...item,
      invalidated: true,
      invalidatedAt: String(at ?? ''),
      invalidatedReason: `${why}，这一轮没有结论`
    }
  })
  const unresolved = (Array.isArray(target?.issues) ? target.issues : [])
    .filter((issue) => issue?.status === 'open' && issue?.part === partId)
    .map((issue) => issue.id)
  const note = `用户跳过了${stageTextOf(stage)}：这一轮审查作废，${unresolved.length === 0 ? '没有留下未决问题' : `未决问题 ${unresolved.join('、')} 保留在记录里`}。`
  return { invalidated, unresolved, note }
}
