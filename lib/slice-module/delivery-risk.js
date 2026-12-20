/**
 * Risk raise of a delivery (item 11): the admission of its source and the re-freeze it causes.
 *
 * Two pure functions live here and neither one reads disk, asks a host, spends budget or writes a
 * module record:
 *
 * - `riskRaiseAdmissionOf` decides whether one raise may happen at all. A raise is admitted only from
 *   a trusted objective check of this Slice or from a qualified whole-slice strong review of the
 *   candidate that is frozen now; an ordinary review's status boolean, a Lead preference, a name or a
 *   self-report never raises a risk.
 * - `raiseDeliveryRiskOf` applies an admitted raise by reusing the existing policy history: the old
 *   policy and the old candidate move to history, the current candidate slot is cleared so the same
 *   snapshot has to be re-frozen under the new `policyId`, and every task, attempt, evidence entry,
 *   decision and the frozen budget stay exactly as they were.
 *
 * Nothing here may lower a risk, drop a requirement, raise a budget or rewrite an old decision.
 */

import { createCandidate, createDelivery, deliveryWithPolicyOf } from './delivery-contract.js'
import { resolvedPolicyIdOf } from './delivery-policy.js'
import { strongIndependentReviewOf } from './strong-review.js'

/** The only sources a risk raise may come from. */
export const RISK_RAISE_SOURCES = Object.freeze(['trusted-check', 'qualified-review'])

/** Append-only ledger of the raises this delivery really went through. */
export const RISK_RAISE_LEDGER_FIELD = 'riskRaises'

const RISK_RANK = Object.freeze({ low: 0, medium: 1, high: 2 })

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function cloneValue(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value))
}

/**
 * The policy id the policy resolver computes for one frozen policy body at one risk level.
 *
 * `createDelivery` digests only the four contract fields, while `resolveDeliveryPolicy` digests the
 * resolved provenance beside them (`version`, write areas, sources, relaxations and command
 * identities). A re-freeze has to land on the id the resolver would compute for the same inputs:
 * otherwise the next real check reads a policy change that never happened, re-freezes the policy a
 * second time and retires the candidate this raise just re-froze. The composition itself lives in
 * `delivery-policy.js`, beside the resolution that owns it.
 * @param policy - one frozen policy
 * @param risk - the risk level the re-frozen policy carries
 * @returns the lowercase hex digest
 */
export function resolverPolicyIdOf(policy, risk) {
  return resolvedPolicyIdOf(policy, risk)
}

/** Whether one frozen policy carries a hard real-diff impact source (an objective check fact). */
function hasVerifiedImpactSource(policy) {
  const sources = Array.isArray(policy?.sources) ? policy.sources : []
  return sources.some((source) => isPlainObject(source)
    && textOf(source.level) === 'hard'
    && textOf(source.id) === 'verified-impact'
    && textOf(source.source) === 'real-diff')
}

/** The candidate frozen now, or null when this record has none a reader can trust. */
function currentCandidateOf(slice) {
  const candidate = isPlainObject(slice?.deliveryV2?.candidate) ? slice.deliveryV2.candidate : null
  if (candidate === null) return null
  if (textOf(candidate.candidateId) === '' || textOf(candidate.snapshotId) === ''
    || textOf(candidate.policyId) === '') return null
  return candidate
}

/** Whether one check entry carries a readable failure record of its own. */
function hasFailureRecordOf(slice, entry) {
  const lines = (Array.isArray(entry.failures) ? entry.failures : []).map(textOf).filter((line) => line !== '')
  const evidenceLines = (Array.isArray(entry.evidenceFailures) ? entry.evidenceFailures : [])
    .map(textOf).filter((line) => line !== '')
  if (lines.length > 0 || evidenceLines.length > 0) return true
  const verifications = Array.isArray(slice?.verifications) ? slice.verifications : []
  return verifications.some((item) => isPlainObject(item) && item.stale !== true && item.check === entry.n
    && item.passed === false && item.skipped !== true)
}

/**
 * Whether one raise of this Slice's delivery risk is admitted.
 * @param options - `{ slice, risk, reason, source }`; `source` is
 *   `{ kind: 'trusted-check', check, commit }` or `{ kind: 'qualified-review', candidateId, reviewSha12? }`
 * @returns `{ ok, problem }`
 */
export function riskRaiseAdmissionOf({ slice, risk, reason, source } = {}) {
  if (!isPlainObject(slice) || !isPlainObject(slice.deliveryV2)) {
    return { ok: false, problem: '这一片没有交付协议记录，不能上调风险' }
  }
  const policy = isPlainObject(slice.deliveryV2.policy) ? slice.deliveryV2.policy : null
  if (policy === null || textOf(policy.policyId) === '') {
    return { ok: false, problem: '这一片没有可用的开工政策，不能上调风险' }
  }
  const next = textOf(risk)
  const current = textOf(policy.risk)
  if (!Object.hasOwn(RISK_RANK, next)) {
    return { ok: false, problem: `要上调到的风险「${next === '' ? '没写' : next}」不是 low / medium / high` }
  }
  if (Object.hasOwn(RISK_RANK, current) && RISK_RANK[next] <= RISK_RANK[current]) {
    return { ok: false, problem: `风险只能上调：现在已经是 ${current}，不能改成 ${next}` }
  }
  if (textOf(reason) === '') {
    return { ok: false, problem: '上调风险必须记下理由和来源，不能只改风险等级' }
  }
  if (!isPlainObject(source) || !RISK_RAISE_SOURCES.includes(textOf(source.kind))) {
    return {
      ok: false,
      problem: '风险上调只能来自可信客观检查或合格整体审查；普通审查的状态、偏好、名字或自述都不算'
    }
  }
  // Both sources have to be about the candidate that is frozen now, under the policy that is frozen
  // now: a check of an older snapshot, a review of a retired candidate or a record that belongs to
  // another policy can never raise this delivery's risk.
  const candidate = currentCandidateOf(slice)
  if (candidate === null) {
    return { ok: false, problem: '现在没有冻结候选：没有当前候选对应的检查或审查结果，不能当作上调依据' }
  }
  if (textOf(candidate.policyId) !== textOf(policy.policyId)) {
    return { ok: false, problem: '当前候选不是按现在的开工政策冻结的，不能拿它当上调依据' }
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  const lastN = Number.isInteger(last?.n) ? last.n : null
  if (textOf(source.kind) === 'trusted-check') {
    const entry = checks.find((item) => isPlainObject(item)
      && Number.isInteger(item.n) && item.n === source.check
      && textOf(item.commit) !== '' && textOf(item.commit) === textOf(source.commit))
    if (entry === undefined) {
      return { ok: false, problem: `找不到第 ${String(source.check)} 次检查的记录（提交要对得上），不能当作可信客观检查` }
    }
    if (lastN === null || entry.n !== lastN) {
      return {
        ok: false,
        problem: `第 ${entry.n} 次检查不是当前候选对应的那一次（最后一次检查是第 ${lastN ?? '?'} 次），不能当作上调依据`
      }
    }
    if (textOf(entry.commit) !== textOf(candidate.snapshotId)) {
      return { ok: false, problem: '这次检查的提交不是当前候选的快照，不能当作上调依据' }
    }
    // A skipped or stopped check has no verdict at all: "not passed" is not an objective failure.
    if (entry.skipped === true || entry.stopped === true) {
      return {
        ok: false,
        problem: `第 ${entry.n} 次检查被跳过或被停下，没有判定结果，不能当作上调风险的可信依据`
      }
    }
    if (entry.passed === false && !hasFailureRecordOf(slice, entry)) {
      return { ok: false, problem: `第 ${entry.n} 次检查记为未通过，但没有可核的失败记录，不能当作上调依据` }
    }
    if (entry.passed !== false && !hasVerifiedImpactSource(policy)) {
      return {
        ok: false,
        problem: `第 ${entry.n} 次检查没有失败，也没有真实改动带来的已核影响：这次检查不构成上调风险的可信依据`
      }
    }
    return { ok: true, problem: '' }
  }
  const candidateId = textOf(source.candidateId)
  if (candidateId !== textOf(candidate.candidateId)) {
    return {
      ok: false,
      problem: '以合格整体审查上调风险时必须指明当前冻结的这一版候选；别的候选的审查不能当作依据'
    }
  }
  const evidence = Array.isArray(slice.deliveryV2.evidence) ? slice.deliveryV2.evidence : []
  const entry = evidence.find((item) => strongIndependentReviewOf(item, candidateId)
    && textOf(item.snapshotId) === textOf(candidate.snapshotId)
    && (lastN === null || !Number.isInteger(item.check) || item.check === lastN)
    && (textOf(source.reviewSha12) === '' || textOf(item.reviewSha12) === textOf(source.reviewSha12)))
  if (entry === undefined) {
    return {
      ok: false,
      problem: '找不到当前候选这一版快照、这一次检查的合格整片强审证据；普通审查的状态布尔值不能作为上调风险的可信依据'
    }
  }
  return { ok: true, problem: '' }
}

/** Every requirement item of a policy as a comparable key list. */
function requirementKeysOf(policy) {
  const requirements = isPlainObject(policy?.requirements) ? policy.requirements : {}
  const checks = (Array.isArray(requirements.checks) ? requirements.checks : [])
    .map((item) => `check\u0000${textOf(item?.kind)}\u0000${textOf(item?.name)}`)
  const rules = (Array.isArray(requirements.rules) ? requirements.rules : [])
    .map((item) => `rule\u0000${textOf(item?.id)}`)
  const evidence = (Array.isArray(requirements.evidence) ? requirements.evidence : [])
    .map((item) => `evidence\u0000${textOf(item)}`)
  return [...checks, ...rules, ...evidence]
}

/**
 * Apply one admitted risk raise to a delivery record.
 * @param options - `{ slice, risk, reason, source, at, action, refreeze }`; `at` and `action` label the
 *   history, `refreeze` (default true) re-freezes the same snapshot under the new `policyId`
 * @returns `{ ok, problem, delivery, refrozen }`; `delivery` is the updated `deliveryV2` value only when
 *   admitted, `refrozen` the candidate of the same snapshot under the new policy, or null
 */
export function raiseDeliveryRiskOf({
  slice, risk, reason, source, at = '', action = '', refreeze = true
} = {}) {
  const admission = riskRaiseAdmissionOf({ slice, risk, reason, source })
  if (!admission.ok) return { ok: false, problem: admission.problem, delivery: null, refrozen: null }
  const delivery = slice.deliveryV2
  const policy = delivery.policy
  const current = textOf(policy.risk)
  const next = textOf(risk)
  const candidate = currentCandidateOf(slice)
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  // The policy is re-frozen through the existing constructor, and the id is the one the policy resolver
  // computes for exactly these bytes: the record itself is never re-created, and the next real check
  // reads no policy change that never happened.
  const input = { ...cloneValue(policy), risk: next }
  delete input.policyId
  input.policyId = resolverPolicyIdOf(policy, next)
  const frozen = createDelivery(input).policy
  if (textOf(frozen.policyId) === textOf(policy.policyId)) {
    return { ok: false, problem: '新的风险没有改变政策编号，不能当作一次真正的重冻', delivery: null, refrozen: null }
  }
  const before = new Set(requirementKeysOf(policy))
  const lost = [...before].filter((key) => !requirementKeysOf(frozen).includes(key))
  if (lost.length > 0) {
    return { ok: false, problem: '上调风险会丢掉已有必需项，不能执行', delivery: null, refrozen: null }
  }
  // A policy that never recorded a budget keeps none: the constructor's empty budget is the same
  // "no budget" fact, and a recorded budget has to come out byte-for-byte unchanged.
  const budgetOf = (value) => (isPlainObject(value?.budget) ? value.budget : {})
  if (JSON.stringify(budgetOf(frozen)) !== JSON.stringify(budgetOf(policy))) {
    return { ok: false, problem: '上调风险不能改动预算', delivery: null, refrozen: null }
  }
  const updated = deliveryWithPolicyOf(delivery, frozen, { at, action })
  // The same snapshot is re-frozen under the new policy id: the old candidate moved to history above,
  // and the new one is built by the existing constructor from the same snapshot and the same
  // verification and environment digests, so no identity is hand-assembled. The check that measured
  // this snapshot still has to be the last check; otherwise nothing is re-frozen here.
  let refrozen = null
  if (refreeze && candidate !== null && isPlainObject(lastCheck)
    && textOf(lastCheck.commit) !== '' && textOf(lastCheck.commit) === textOf(candidate.snapshotId)) {
    refrozen = createCandidate({
      snapshotId: candidate.snapshotId,
      policyId: frozen.policyId,
      verificationDigest: textOf(candidate.verificationDigest),
      environmentDigest: textOf(candidate.environmentDigest)
    })
  }
  const ledger = Array.isArray(delivery[RISK_RAISE_LEDGER_FIELD])
    ? [...delivery[RISK_RAISE_LEDGER_FIELD]]
    : []
  ledger.push({
    at: textOf(at),
    action: textOf(action),
    from: current,
    to: next,
    reason: textOf(reason),
    source: cloneValue(source),
    fromPolicyId: textOf(policy.policyId),
    toPolicyId: textOf(frozen.policyId),
    // The anchors a later ownership extension (P4) binds to: which snapshot, which check and which
    // candidate identity on both sides of this raise.
    snapshotId: textOf(candidate?.snapshotId),
    check: Number.isInteger(lastCheck?.n) ? lastCheck.n : null,
    fromCandidateId: textOf(candidate?.candidateId),
    toCandidateId: textOf(refrozen?.candidateId)
  })
  const nextDelivery = { ...updated, [RISK_RAISE_LEDGER_FIELD]: ledger }
  if (refrozen !== null) nextDelivery.candidate = refrozen
  return { ok: true, problem: '', delivery: nextDelivery, refrozen }
}

/**
 * Append one raise an existing trusted check already applied to the same ledger.
 *
 * The check-time real-diff raise keeps its own derivation; this only records it beside the raises of a
 * qualified whole review, so every raise of one delivery leaves one trace with the same fields.
 * @param delivery - the `deliveryV2` value the check just updated
 * @param entry - `{ at, action, from, to, reason, source, fromPolicyId, toPolicyId, snapshotId, check,
 *   fromCandidateId, toCandidateId }`
 * @returns the delivery value with the appended ledger
 */
export function appendRiskRaiseLedgerOf(delivery, entry = {}) {
  if (!isPlainObject(delivery)) return delivery
  const ledger = Array.isArray(delivery[RISK_RAISE_LEDGER_FIELD])
    ? [...delivery[RISK_RAISE_LEDGER_FIELD]]
    : []
  ledger.push({
    at: textOf(entry.at),
    action: textOf(entry.action),
    from: textOf(entry.from),
    to: textOf(entry.to),
    reason: textOf(entry.reason),
    source: cloneValue(entry.source),
    fromPolicyId: textOf(entry.fromPolicyId),
    toPolicyId: textOf(entry.toPolicyId),
    snapshotId: textOf(entry.snapshotId),
    check: Number.isInteger(entry.check) ? entry.check : null,
    fromCandidateId: textOf(entry.fromCandidateId),
    toCandidateId: textOf(entry.toCandidateId)
  })
  return { ...delivery, [RISK_RAISE_LEDGER_FIELD]: ledger }
}
