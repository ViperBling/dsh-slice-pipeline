/**
 * Delivery contract of a Slice that runs the team protocol.
 *
 * The contract answers three questions without touching disk, config or the host: is this Slice really
 * running the protocol (`isTeamDelivery`), what did it start with (`createDelivery`), and what still
 * stops its candidate from being reported and accepted (`deliveryBlockers`). The callers own the state
 * writes, the snapshot reads and the side effects; this file only judges the records it is handed.
 *
 * Protocol boundary: only `slice.deliveryV2.schema === 1` is the protocol. A Slice without the field
 * keeps the older protocols exactly as they were, and a Slice whose field exists but cannot be read is
 * stopped instead of being run as if the field were never there.
 */

import { createHash } from 'node:crypto'

/** The only delivery protocol schema this version understands. */
export const DELIVERY_SCHEMA = 1

/** Evidence a delivery needs before it may be reported and accepted; a critical Slice adds more later. */
export const DELIVERY_REQUIRED_EVIDENCE = Object.freeze(['independent-review'])

/** Risk levels one delivery policy may carry. */
const POLICY_RISKS = ['low', 'medium', 'high']

/** Slice statuses in which a writer may still be changing the work tree. */
const WRITING_STATUSES = ['implementing', 'fixing', 'checking']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Stable digest of one JSON-serializable value. */
function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * Whether a Slice really runs the delivery protocol.
 *
 * An invalid marker has to be judged with `deliveryProblemOf` first: this predicate only says "the
 * record is present and of the supported schema", not "the record is intact".
 * @param slice - one Slice record of the module document
 * @returns true when `slice.deliveryV2` is the supported protocol marker
 */
export function isTeamDelivery(slice) {
  return isPlainObject(slice) && isPlainObject(slice.deliveryV2)
    && slice.deliveryV2.schema === DELIVERY_SCHEMA
}

/**
 * Why a delivery record that exists cannot be used, or null when there is nothing to complain about.
 *
 * A record of an unknown schema or a damaged one stops the call: falling back to the older protocol
 * would silently drop the candidate, the checks and the evidence this record is the only pointer to.
 * "There is no field" and "the field cannot be read" are therefore judged separately: only a Slice that
 * never started the protocol may run the old path, while a field that is present and empty is a record
 * this version cannot read.
 * @param slice - one Slice record of the module document
 * @returns a Chinese sentence, or null
 */
export function deliveryProblemOf(slice) {
  if (!isPlainObject(slice) || !Object.hasOwn(slice, 'deliveryV2')) return null
  const record = slice.deliveryV2
  if (record === null) {
    return '这一片的交付记录字段在，但值是空的（null）：读不出它是哪一版协议；先核对 module.json，'
      + '不要按旧流程继续，也不要在它上面读写工作区'
  }
  if (!isPlainObject(record)) {
    return '这一片的交付记录不是一个对象，读不出它是哪一版协议；先核对 module.json，不要按旧流程继续'
  }
  if (record.schema !== DELIVERY_SCHEMA) {
    const shown = typeof record.schema === 'number' || typeof record.schema === 'string'
      ? String(record.schema)
      : '没写'
    return `这一片的交付记录是 ${shown} 版协议，这个插件只认 ${DELIVERY_SCHEMA} 版；`
      + '不要按旧流程继续，也不要让旧版本插件打开它'
  }
  if (!isPlainObject(record.policy) || textOf(record.policy.policyId) === '') {
    return '这一片的交付记录里没有可用的开工政策（policy.policyId），记录已经损坏；先核对 module.json'
  }
  if (!isPlainObject(record.policy.requirements) || !Array.isArray(record.policy.requirements.checks)
    || !Array.isArray(record.policy.requirements.rules) || !Array.isArray(record.policy.requirements.evidence)) {
    return '这一片的交付政策里必需项的形状不对（checks / rules / evidence），记录已经损坏；先核对 module.json'
  }
  if (!Array.isArray(record.tasks) || !Array.isArray(record.attempts)
    || !Array.isArray(record.evidence) || !Array.isArray(record.decisions)) {
    return '这一片的交付记录里任务、尝试、证据或决定不是列表，记录已经损坏；先核对 module.json'
  }
  if (record.candidate !== null && !candidateShapeValid(record.candidate)) {
    return '这一片记下的候选编号、快照或政策对不上，候选记录已经损坏；先核对 module.json'
  }
  return null
}

/** Whether one candidate record has every field its identity is computed from. */
function candidateShapeValid(candidate) {
  if (!isPlainObject(candidate)) return false
  return textOf(candidate.candidateId) !== ''
    && textOf(candidate.snapshotId) !== ''
    && textOf(candidate.policyId) !== ''
}

/**
 * One required-evidence list as the policy stores it. The protocol's own minimum is always part of the
 * list: a caller cannot narrow the evidence a delivery needs by handing in a shorter list.
 */
function evidenceListOf(value) {
  const list = Array.isArray(value) ? value.filter((item) => textOf(item) !== '') : []
  return [...new Set([...list, ...DELIVERY_REQUIRED_EVIDENCE])]
}

/**
 * One required check as it is stored: the stage it belongs to and the configured command name.
 *
 * The stage is part of the identity on purpose. A workspace may configure a build and a test under the
 * same display name (`verify`), and each of them has to produce its own passing record; matching by the
 * printed name alone would let the build answer for the test that never ran. A plain string is read as
 * `stage:name` when it carries a known stage, and otherwise keeps an empty stage, which matches no
 * record at all - a shape this version cannot place must become a gap, never a pass.
 * @param value - one entry of `policy.requirements.checks`
 * @returns `{ kind, name }`, or null when the entry names no command
 */
function checkItemOf(value) {
  if (isPlainObject(value)) {
    const kind = textOf(value.kind)
    const name = textOf(value.name)
    if (name === '') return null
    return { kind: kind === 'build' || kind === 'test' ? kind : '', name }
  }
  const text = textOf(value)
  if (text === '') return null
  const colon = text.indexOf(':')
  if (colon > 0) {
    const kind = text.slice(0, colon)
    const name = text.slice(colon + 1)
    if ((kind === 'build' || kind === 'test') && name !== '') return { kind, name }
  }
  return { kind: '', name: text }
}

/**
 * One required-check list as the policy stores it, de-duplicated by stage and command name.
 * @param value - the `checks` element of a policy, or any list with the same shape
 * @returns `[{ kind, name }]` in the order the caller gave
 */
function checkListOf(value) {
  const list = Array.isArray(value) ? value.map(checkItemOf) : []
  const seen = new Set()
  const checks = []
  for (const item of list) {
    if (item === null) continue
    const key = `${item.kind}\u0000${item.name}`
    if (seen.has(key)) continue
    seen.add(key)
    checks.push(item)
  }
  return checks
}

/** The identity of one check record: the stage and the name together, never the name alone. */
function checkKeyOf(kind, name) {
  return `${textOf(kind)}\u0000${textOf(name)}`
}

/**
 * The commands one delivery policy requires, as `{ kind, name }` items, or an empty list when the Slice
 * runs no protocol.
 * @param slice - one Slice record of the module document
 * @returns `[{ kind, name }]` in the order the policy stores them
 */
export function deliveryRequiredChecksOf(slice) {
  if (!isTeamDelivery(slice)) return []
  const policy = deliveryPolicyOf(slice)
  return policy === null ? [] : checkListOf(policy.requirements?.checks)
}

/**
 * The evidence source that really proves who handed a result in.
 *
 * A result file at the expected place, and even a receipt whose fingerprint matches its bytes, only
 * prove which file came back - not who wrote it. The reviewer identity is therefore only usable when the
 * host itself verified it for that hand-over, and the field names which source said so.
 */
const VERIFIED_IDENTITY_SOURCE = 'host-identity'

/**
 * Whether one stored record is independent-review evidence this version may still rely on.
 *
 * The same rule as when the record is written: an entry from a version that filled the reviewer in from
 * the planned dispatch name carries no proof and keeps counting as a gap, so an old record can never
 * quietly turn into a pass.
 * @param entry - one `deliveryV2.evidence` entry
 * @param candidateId - the candidate the evidence has to name, or null to accept any
 * @returns true when the entry proves an independently verified review of that candidate
 */
function trustedIndependentReviewOf(entry, candidateId) {
  if (!isPlainObject(entry)) return false
  if (textOf(entry.kind) !== 'independent-review') return false
  if (entry.passed === false) return false
  if (textOf(entry.identitySource) !== VERIFIED_IDENTITY_SOURCE) return false
  if (textOf(entry.reviewer) === '') return false
  return candidateId === null || textOf(entry.candidateId) === candidateId
}

/** How one required check is named in a sentence, including its stage when the policy knows it. */
function checkLabelOf(item) {
  const name = textOf(item?.name)
  const stage = textOf(item?.kind)
  if (stage === 'build') return `编译命令「${name}」`
  if (stage === 'test') return `测试命令「${name}」`
  return `「${name}」`
}

/** One rule list as the policy stores it: `{ id, version }` pairs, de-duplicated by id. */
function ruleListOf(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const rules = []
  for (const item of list) {
    if (!isPlainObject(item)) continue
    const id = textOf(item.id)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    rules.push({ id, version: textOf(item.version) })
  }
  return rules
}

/**
 * A fresh contract of a Slice that starts the protocol, with no candidate and no history.
 *
 * The policy is a copy of what the caller resolved: the risk level, the requirements the delivery has
 * to satisfy and the budget it may spend. `policyId` is the digest of exactly those bytes, so a policy
 * whose requirements change is a different policy and an older candidate can never be read as this
 * policy's candidate.
 * @param policy - `{ policyId?, risk?, requirements?, budget? }`; `requirements` is
 *   `{ checks?, rules?, evidence? }`
 * @returns a new `slice.deliveryV2` value
 */
export function createDelivery(policy = {}) {
  const input = isPlainObject(policy) ? policy : {}
  const requirements = isPlainObject(input.requirements) ? input.requirements : {}
  const risk = POLICY_RISKS.includes(input.risk) ? input.risk : 'medium'
  const body = {
    risk,
    requirements: {
      checks: checkListOf(requirements.checks),
      rules: ruleListOf(requirements.rules),
      evidence: evidenceListOf(requirements.evidence)
    },
    budget: isPlainObject(input.budget) ? { ...input.budget } : {}
  }
  return {
    schema: DELIVERY_SCHEMA,
    policy: {
      policyId: textOf(input.policyId) === '' ? digestOf(body).slice(0, 32) : textOf(input.policyId),
      ...body
    },
    candidate: null,
    tasks: [],
    attempts: [],
    evidence: [],
    decisions: []
  }
}

/**
 * The policy a delivery runs under, or null when the record cannot hold one.
 * @param slice - one Slice record of the module document
 * @returns the policy object, or null
 */
export function deliveryPolicyOf(slice) {
  if (!isTeamDelivery(slice)) return null
  return isPlainObject(slice.deliveryV2.policy) ? slice.deliveryV2.policy : null
}

/**
 * The candidate this delivery currently has, or null when none is frozen (or the record is broken).
 * @param slice - one Slice record of the module document
 * @returns `{ candidateId, snapshotId, policyId, verificationDigest, environmentDigest }`, or null
 */
export function deliveryCandidateOf(slice) {
  if (!isTeamDelivery(slice)) return null
  const candidate = slice.deliveryV2.candidate
  return candidateShapeValid(candidate) ? candidate : null
}

/**
 * Build one candidate record from the frozen snapshot, the policy that judged it and the digests of the
 * verification inputs and the environment it was checked in.
 *
 * The identity is the digest of exactly those four values, so the same snapshot checked under the same
 * policy and inputs has the same candidate, and a changed policy or a changed command configuration
 * produces a different one.
 * @param options - `{ snapshotId, policyId, verificationDigest, environmentDigest }`
 * @returns `{ candidateId, snapshotId, policyId, verificationDigest, environmentDigest }`
 */
export function createCandidate({ snapshotId, policyId, verificationDigest = '', environmentDigest = '' } = {}) {
  const snapshot = textOf(snapshotId)
  const policy = textOf(policyId)
  if (snapshot === '' || policy === '') {
    throw new Error('候选要同时有快照和政策的编号，缺一个就没法把证据绑到确定的那一版上')
  }
  const verification = textOf(verificationDigest)
  const environment = textOf(environmentDigest)
  const candidateId = createHash('sha256')
    .update(JSON.stringify([snapshot, policy, verification, environment]))
    .digest('hex')
  return {
    candidateId,
    snapshotId: snapshot,
    policyId: policy,
    verificationDigest: verification,
    environmentDigest: environment
  }
}

/** The check records of a Slice, newest last. */
function checksOf(slice) {
  return Array.isArray(slice?.checks) ? slice.checks : []
}

/** Verification records of one check that belong to the current state. */
function verificationsOfCheck(slice, n) {
  const list = Array.isArray(slice?.verifications) ? slice.verifications : []
  return list.filter((entry) => isPlainObject(entry) && entry.stale !== true && entry.check === n)
}

/**
 * Whether a Slice may still be changing the work tree. A candidate is only frozen once the writer
 * stopped, so this answers the question the freeze and the revert ask before they look at any tree.
 * @param slice - one Slice record of the module document
 * @returns true when the status still allows a writer to change the work tree
 */
export function deliveryWriterMayWrite(slice) {
  return WRITING_STATUSES.includes(String(slice?.status ?? ''))
}

/**
 * What still stops this delivery from being reported and accepted, judged from the published records.
 *
 * The answer is only a reading of the module: it cannot replace the check that the work tree still
 * holds the candidate, and it never reads a file. An empty list means the records name a frozen
 * candidate whose required checks and evidence are there; it does not mean the code is good.
 * @param slice - one Slice record of the module document
 * @returns Chinese sentences, one per gap; empty when nothing is missing
 */
export function deliveryBlockers(slice) {
  const problem = deliveryProblemOf(slice)
  if (problem !== null) return [problem]
  if (!isTeamDelivery(slice)) return []
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return ['这一片的开工政策读不出来，不能判断它是否满足交付要求']

  const blockers = []
  const base = typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base.trim() : ''
  if (base === '') blockers.push('这一片没有改前基准，插件没法证明哪些改动属于它')

  const checks = checksOf(slice)
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (last === null) {
    blockers.push('还没有检查记录：候选还没从实际改动生成')
    return blockers
  }
  const n = Number.isInteger(last.n) ? last.n : checks.length
  if (last.skipped === true) blockers.push(`第 ${n} 次检查是用户要求跳过的，只采集了材料，没有判定通过`)
  else if (last.passed !== true) blockers.push(`第 ${n} 次检查没有通过，先把问题改掉再重新 check`)
  if (last.stopped === true) blockers.push(`第 ${n} 次检查被停下了，没有给出通过结论`)

  const candidate = deliveryCandidateOf(slice)
  if (candidate === null) {
    blockers.push('候选还没有冻结：从实际改动生成候选才能报告和验收')
  } else {
    if (candidate.snapshotId !== String(last.commit ?? '')) {
      blockers.push('当前候选不是最后一次检查的那一份：检查之后现场或改动又变了，重新 check 生成新候选')
    }
    if (candidate.policyId !== textOf(policy.policyId)) {
      blockers.push('当前候选不是按现在的开工政策冻结的：政策变了以后要重新 check')
    }
  }

  const checksRequired = deliveryRequiredChecksOf(slice)
  if (checksRequired.length > 0 && last.passed === true) {
    const ran = verificationsOfCheck(slice, n)
    const byCommand = new Map(ran.map((entry) => [checkKeyOf(entry.kind, entry.name), entry]))
    for (const item of checksRequired) {
      const label = checkLabelOf(item)
      const entry = byCommand.get(checkKeyOf(item.kind, item.name))
      if (entry === undefined) {
        blockers.push(`${label}这一轮没有跑：没有它的结果就不能报告和验收`)
        continue
      }
      if (entry.skipped === true) {
        // A command whose paths this change never touched is not a missing check: it was not due. Every
        // other skip - the user skipped the stage, or the build failed before it could run - is a gap.
        if (textOf(entry.skipSource) === 'paths') continue
        blockers.push(`${label}这一轮被跳过了（${textOf(entry.skipReason) || textOf(entry.skipSource) || '没有跑'}），不能当成通过`)
        continue
      }
      if (entry.passed !== true) {
        blockers.push(`${label}这一轮没有通过，不能报告和验收`)
      }
    }
  }

  const evidenceRequired = Array.isArray(policy.requirements?.evidence)
    ? policy.requirements.evidence
    : DELIVERY_REQUIRED_EVIDENCE
  const recorded = Array.isArray(slice.deliveryV2.evidence) ? slice.deliveryV2.evidence : []
  for (const kind of evidenceRequired) {
    const wanted = textOf(kind)
    const found = recorded.some((entry) => (
      wanted === 'independent-review'
        // An unchanged identity rule for a candidate whose reviewer nobody can name: the file is there,
        // the person is not, which is exactly the gap the evidence list has to keep.
        ? trustedIndependentReviewOf(entry, candidate === null ? null : candidate.candidateId)
        : isPlainObject(entry)
          && textOf(entry.kind) === wanted
          && entry.passed !== false
          && (candidate === null || textOf(entry.candidateId) === candidate.candidateId)
    ))
    if (!found) {
      const label = kind === 'independent-review' ? '独立审查' : String(kind)
      blockers.push(`当前候选没有${label}证据：审查没做、审查看的不是这一版，或审查者的身份没法核对`)
    }
  }

  const openHard = (Array.isArray(slice?.issues) ? slice.issues : []).filter((issue) => (
    isPlainObject(issue) && issue.status === 'open' && issue.question !== true
    && (issue.severity === 'red' || issue.mustFix === true)
  ))
  if (openHard.length > 0) {
    blockers.push(`还有 ${openHard.length} 个必须修的问题没有解决（${openHard.slice(0, 5).map((issue) => textOf(issue.id)).filter((id) => id !== '').join('、')}）`)
  }
  return blockers
}

/**
 * What a delivery has to say about its required checks without calling them missing.
 *
 * A required command the change never touched was not due: the check legitimately skipped it. That is
 * neither a pass nor a gap, and the report has to say so instead of letting the reader believe the
 * command ran. The same list is what a person reads next to the pass, so it is computed from the same
 * records the blockers use.
 * @param slice - one Slice record of the module document
 * @returns Chinese sentences, one per required check that was not due; empty when there is nothing to say
 */
export function deliveryNotes(slice) {
  if (!isTeamDelivery(slice)) return []
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return []
  const required = checkListOf(policy.requirements?.checks)
  if (required.length === 0) return []
  const checks = checksOf(slice)
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (last === null || last.passed !== true) return []
  const n = Number.isInteger(last.n) ? last.n : checks.length
  const byCommand = new Map(verificationsOfCheck(slice, n).map((entry) => [checkKeyOf(entry.kind, entry.name), entry]))
  const notes = []
  for (const item of required) {
    const entry = byCommand.get(checkKeyOf(item.kind, item.name))
    if (entry?.skipped !== true || textOf(entry.skipSource) !== 'paths') continue
    notes.push(`${checkLabelOf(item)}这一轮没有涉及（改动没落在它的 paths 里），没有跑，也没有当成通过`)
  }
  return notes
}

/**
 * Whether one evidence entry belongs to the candidate and check that are frozen now.
 * @param slice - one Slice record of the module document
 * @param entry - one `deliveryV2.evidence` entry
 * @returns true when the entry names the current candidate
 */
export function deliveryEvidenceIsCurrent(slice, entry) {
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null || !isPlainObject(entry)) return false
  return textOf(entry.candidateId) === candidate.candidateId
}

/**
 * Whether the candidate frozen now still needs a Reviewer before its round may be closed.
 *
 * Machine evidence closes the problems it proved; it is not a review of the candidate. A delivery freezes
 * one candidate per check and its report and acceptance need an independent review of that very candidate,
 * so a round closed by machine evidence alone would leave a candidate nobody independent ever read - and no
 * entrance is left to dispatch that review afterwards. A Slice without the protocol record keeps the old
 * behaviour, and a record this version cannot read is treated as still needing the review: dispatching it is
 * the safe direction, while closing on unreadable evidence is not.
 * @param slice - one Slice record of the module document
 * @returns true when this candidate has no independent-review evidence yet
 */
export function deliveryNeedsIndependentReview(slice) {
  if (!isTeamDelivery(slice)) return deliveryProblemOf(slice) !== null
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null) return false
  const evidence = Array.isArray(slice.deliveryV2?.evidence) ? slice.deliveryV2.evidence : []
  return !evidence.some((entry) => trustedIndependentReviewOf(entry, candidate.candidateId))
}

/**
 * One evidence entry recording that a Reviewer read this exact candidate.
 *
 * The identity is proved by the records, not by the name of the child: the round has to name the check
 * and its commit, the hand-over has to be one the host verified against the receipt of this round, and
 * that very reviewer may not be the person who wrote the code or the design. A round that only left a
 * file at the expected place - or a receipt that only proves which file came back - proves nothing about
 * who wrote it, so it registers nothing and the delivery keeps the gap it has to answer for.
 * @param options - `{ slice, review, candidate, check }`
 * @returns the evidence entry, or null
 */
export function independentReviewEvidenceOf({ slice, review, candidate, check } = {}) {
  if (!isPlainObject(review) || !isPlainObject(candidate) || !isPlainObject(check)) return null
  if (review.ingestedAt === null || review.ingestedAt === undefined) return null
  if (Number.isInteger(review.check) && review.check !== check.n) return null
  if (textOf(review.commit) !== '' && textOf(review.commit) !== textOf(check.commit)) return null
  if (textOf(review.mode) === 'machine') return null
  // A file at the expected path is a delivery, not an identity. Only the source that really saw the
  // hand-over may name the person, and a review the plugin recorded without that source registers
  // nothing - the planned reviewer of the dispatch is not evidence of who submitted anything.
  const submission = isPlainObject(review.submittedBy) ? review.submittedBy : null
  if (submission === null || submission.verified !== true) return null
  const reviewer = textOf(submission.reviewer)
  if (reviewer === '') return null
  // The Reviewer has to be somebody other than the implementer and the person who wrote the design.
  const implementer = textOf(slice?.activeExecutor?.name)
  const designer = textOf(slice?.designDispatch?.name) || textOf(slice?.design?.by)
  if (reviewer === implementer || (designer !== '' && reviewer === designer)) return null
  return {
    kind: 'independent-review',
    // The identity is the one the host verified for this hand-over. It is a name-level record checked
    // against the source that saw the delivery, not a credential; a later slice that needs a stronger
    // independent review has to read this field and add what it requires.
    identitySource: VERIFIED_IDENTITY_SOURCE,
    submissionSha12: textOf(submission.sha12),
    candidateId: candidate.candidateId,
    snapshotId: candidate.snapshotId,
    check: check.n,
    commit: textOf(check.commit),
    part: textOf(review.part),
    round: Number.isInteger(review.round) ? review.round : null,
    reviewer,
    reviewPath: textOf(review.resultPath),
    reviewSha12: textOf(review.resultSha12) || textOf(review.resultSha256).slice(0, 12),
    passed: true
  }
}
