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
import { effectiveDecisionsOf } from './module-doc.js'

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
 * Whether the frozen delivery ledger accounts for one formal dispatch instead of the old per-Slice
 * counter.
 *
 * A dispatch of a Slice on the delivery protocol is admitted and charged by `delivery-attempt register`;
 * asking the legacy counter for a second allowance, or spending it as well, would charge one dispatch
 * twice. A caller that is only about to install the protocol names that with `pilot`; every other
 * dispatch - no delivery record, an old-protocol Slice, a preview or a render - keeps the old counter.
 * @param slice - one Slice record (or prospective draft)
 * @param options - `{ pilot }`; true when this call installs or continues the delivery protocol
 * @returns true when the delivery ledger owns the accounting of this dispatch
 */
export function v2DispatchAccounted(slice, { pilot = false } = {}) {
  if (pilot === true) return true
  if (!isTeamDelivery(slice)) return false
  // Only a dispatch the delivery ledger really owns is accounted there. A Slice that merely carries the
  // protocol record - the older isolated exercise, without the formal selection below and without an
  // external registration - keeps its old per-Slice counter, so a marker alone never hands out a free
  // dispatch. The external channel registers its attempts in the same ledger, so a Slice that already
  // has one keeps being accounted by it.
  if (isFormalBuiltinSlice(slice)) return true
  const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
  return attempts.some((attempt) => textOf(attempt?.channel) === 'external')
}

/** The channel name the external registration writes; a built-in attempt keeps an empty channel. */
const EXTERNAL_CHANNEL_TEXT = 'external'

/**
 * Whether this Slice already fixed the new delivery channel with a real record, so every later formal
 * dispatch has to run through the controlled channel instead of the old book.
 *
 * A plain protocol marker is not a selection: the isolated exercise may carry one without ever choosing
 * a channel, and such a Slice keeps the old path once. The built-in selection marker (or a trusted
 * built-in fact) answers for the built-in channel; a recorded external attempt answers for a Slice whose
 * design or review really ran through the external adapter.
 * @param slice - one Slice record of the module document
 * @returns true when a formal dispatch of this Slice may no longer take the old path
 */
export function deliveryChannelFixedOf(slice) {
  if (isFormalBuiltinSlice(slice)) return true
  if (!isTeamDelivery(slice)) return false
  const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
  return attempts.some((attempt) => textOf(attempt?.channel) === EXTERNAL_CHANNEL_TEXT)
}

/**
 * The server-written selection record of the formal built-in channel, or null when this Slice was never
 * opened through it.
 *
 * The field is optional on purpose: a record written before it existed, or one from the older isolated
 * exercise, simply has no selection and is not judged as the formal channel. It carries only the time
 * and the action that fixed the selection; it is not a project authorization and no request can set it.
 * @param slice - one Slice record of the module document
 * @returns `{ at, source }`, or null
 */
export function formalBuiltinSelectionOf(slice) {
  if (!isTeamDelivery(slice)) return null
  const record = slice.deliveryV2.formalBuiltin
  if (!isPlainObject(record)) return null
  const at = textOf(record.at)
  const source = textOf(record.source)
  if (at === '' && source === '') return null
  return { at, source }
}

/**
 * Whether one attempt carries the trusted facts of a built-in controlled dispatch.
 *
 * The start permit, the host-verified run and the host-published original are written only by the
 * trusted adapter around one controlled dispatch. An external attempt never counts here: its own
 * evidence answers for the external channel and must not select the built-in one, and a state a person
 * edited by hand is not evidence either.
 * @param attempt - one `deliveryV2.attempts` entry
 * @returns true when the built-in controlled channel really touched this attempt
 */
function builtinControlFactOf(attempt) {
  if (!isPlainObject(attempt)) return false
  const channel = textOf(attempt.channel)
  if (channel !== '' && channel !== EXTERNAL_CHANNEL_TEXT && channel !== 'builtin') return false
  if (channel === EXTERNAL_CHANNEL_TEXT) return false
  return isPlainObject(attempt.startPermit) || isPlainObject(attempt.verifiedRun)
    || isPlainObject(attempt.verifiedPublish) || isPlainObject(attempt.hostStart)
}

/**
 * Whether this Slice was really opened on the formal built-in channel, judged from the persistent records.
 *
 * The selection marker is written in the same module write that issues the first formal task book, so a
 * later tool instance that lost the host adapter still knows this Slice may not fall back to the old
 * fixed files. Records written before the marker existed are recognized by their own trusted controlled
 * facts, so an already-registered dispatch is never downgraded by a missing field. A Slice that never
 * selected the formal channel (the older isolated exercise, old Slices) stays as it was.
 * @param slice - one Slice record of the module document
 * @returns true when the formal built-in channel is the one this Slice runs on
 */
export function isFormalBuiltinSlice(slice) {
  if (formalBuiltinSelectionOf(slice) !== null) return true
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.some(builtinControlFactOf)
}

/**
 * Fix the formal built-in selection on the Slice draft in the very write that opens the dispatch.
 *
 * The marker is one-way: once written it is never removed, so a later instance can only continue on the
 * same channel. A Slice that did not select it keeps exactly the records it has; nothing is backfilled.
 * @param slice - one Slice draft inside an `updateModule` write
 * @param options - `{ at, source }`; the time and the action that opened the formal dispatch
 * @returns true when the marker was written by this call
 */
export function markFormalBuiltin(slice, { at = '', source = '' } = {}) {
  if (!isTeamDelivery(slice)) return false
  if (formalBuiltinSelectionOf(slice) !== null) return false
  slice.deliveryV2 = {
    ...slice.deliveryV2,
    formalBuiltin: { at: textOf(at), source: textOf(source) }
  }
  return true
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

/** Chinese label of each input-version kind, used only in the sentences a person reads. */
const INPUT_VERSION_TEXT = { candidate: '冻结候选', baseline: '实施基准', argument: '论证输入版本' }

/**
 * The digest of the argument input one design-first dispatch works from.
 *
 * A design step has neither a frozen candidate nor an implementation baseline yet, so what it really
 * argues from is the confirmed contract, the decisions in force for this Slice, the approved outline
 * fields of this Slice and the issued task book fingerprint. The digest is built from a fixed list of
 * fields in a stable order - decisions by id - so it changes when any of those inputs changes and never
 * because of a clock, a module revision or the accounting this dispatch itself produces.
 * @param options - `{ module, slice, policyId, taskBookSha12 }`
 * @returns the lowercase hex digest
 */
function argumentInputDigestOf({ module, slice, policyId, taskBookSha12 }) {
  const contract = isPlainObject(module?.contract) ? module.contract : {}
  const decisions = effectiveDecisionsOf(module, textOf(slice?.id))
    .map((decision) => ({
      id: textOf(decision?.id),
      kind: textOf(decision?.kind),
      text: textOf(decision?.text),
      reason: textOf(decision?.reason),
      userQuote: textOf(decision?.userQuote),
      replaces: textOf(decision?.replaces)
    }))
    .sort((left, right) => (left.id < right.id ? -1 : (left.id > right.id ? 1 : 0)))
  // Every source keeps its own named fields: two lists that happen to share one sentence are still two
  // different inputs, so moving an item between `nonGoals` and `acceptance` (or between two outline
  // lists) has to change the digest.
  const contractBody = {
    goal: textOf(contract.goal),
    nonGoals: Array.isArray(contract.nonGoals) ? contract.nonGoals.map((item) => textOf(item)) : [],
    acceptance: Array.isArray(contract.acceptance) ? contract.acceptance.map((item) => textOf(item)) : []
  }
  const outline = {
    id: textOf(slice?.id),
    title: textOf(slice?.title),
    delivers: textOf(slice?.delivers),
    size: textOf(slice?.size),
    workspace: textOf(slice?.workspace),
    acceptance: Array.isArray(slice?.acceptance) ? slice.acceptance.map((item) => textOf(item)) : [],
    dependsOn: Array.isArray(slice?.dependsOn) ? slice.dependsOn.map((item) => textOf(item)) : [],
    scope: Array.isArray(slice?.scope) ? slice.scope.map((item) => textOf(item)) : []
  }
  return digestOf({
    kind: 'argument',
    policyId: textOf(policyId),
    contract: contractBody,
    decisions,
    outline,
    taskBookSha12: textOf(taskBookSha12)
  })
}

/**
 * The exact input version one delivery of this Slice works from, derived from the live records only.
 *
 * The order is fixed. A frozen candidate wins, and it has to match the current policy: a record that
 * claims a candidate but cannot read it, or one frozen under another policy, is a refusal rather than a
 * silent fall back to a weaker input. Without a candidate the implementation baseline is used - the
 * current authorized baseline, which an authorized scope-add extends, never the user's repository HEAD -
 * and the originally published baseline is kept as its origin. Only in a design-first step, where neither
 * exists yet, the argument input above is the version; it is never called an implementation snapshot.
 * Any other step without a candidate or a baseline has no verifiable input and says so instead of
 * inventing one. No tool parameter takes part in any of this, and the result is judged against the live
 * records at every gate that hands work over, takes it back or interprets it.
 * @param module - the module document
 * @param slice - one Slice record
 * @param options - `{ taskBookSha12 }`; the issued fingerprint of the registered task book
 * @returns `{ ok: true, version }`, or `{ ok: false, problem }` with a Chinese sentence
 */
export function deliveryInputVersionOf(module, slice, { taskBookSha12 = '' } = {}) {
  if (!isTeamDelivery(slice)) {
    return { ok: false, problem: '这一片没有交付协议记录，读不出它按哪一版输入工作' }
  }
  const policy = deliveryPolicyOf(slice)
  const policyId = policy === null ? '' : textOf(policy.policyId)
  if (policyId === '') return { ok: false, problem: '这一片的交付政策读不出来，不能确定当前输入版本' }
  const rawCandidate = slice.deliveryV2.candidate
  if (rawCandidate !== null && rawCandidate !== undefined) {
    const candidate = deliveryCandidateOf(slice)
    if (candidate === null) {
      return {
        ok: false,
        problem: '这一片记着候选，但候选记录不完整：读不出它对应哪一版输入，不能降级按基准或设计论证继续'
      }
    }
    if (textOf(candidate.policyId) !== policyId) {
      return {
        ok: false,
        problem: '这一片当前的候选不是按现在的开工政策冻结的：先重新 check 生成这一版政策的候选，'
          + '不要拿旧候选当当前输入'
      }
    }
    return {
      ok: true,
      version: {
        kind: 'candidate',
        candidateId: textOf(candidate.candidateId),
        snapshotId: textOf(candidate.snapshotId),
        policyId
      }
    }
  }
  const base = typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base.trim() : ''
  if (base !== '') {
    const published = isPlainObject(slice.deliveryV2.baseline) ? textOf(slice.deliveryV2.baseline.base) : ''
    return {
      ok: true,
      version: {
        kind: 'baseline',
        base,
        policyId,
        ...(published === '' || published === base ? {} : { origin: published })
      }
    }
  }
  if (textOf(slice?.status) === 'designing') {
    return {
      ok: true,
      version: {
        kind: 'argument',
        policyId,
        digest: argumentInputDigestOf({ module, slice, policyId, taskBookSha12 })
      }
    }
  }
  return {
    ok: false,
    problem: `${textOf(slice?.id)} 现在没有冻结候选，也没有记下的实施基准，又不是先设计阶段：`
      + '没有可核对的输入版本，不能登记、下发或收件；先核对 module.json 和这一片的状态'
  }
}

/**
 * Stable digest of one input version, for comparing a record with the live records without reading any
 * clock or revision.
 * @param version - one `deliveryInputVersionOf().version`, or nothing
 * @returns the digest, or '' when the value names no readable kind
 */
export function inputVersionDigestOf(version) {
  if (!isPlainObject(version)) return ''
  const kind = textOf(version.kind)
  if (kind === 'candidate') {
    return digestOf(['candidate', textOf(version.candidateId), textOf(version.snapshotId), textOf(version.policyId)])
  }
  if (kind === 'baseline') {
    return digestOf(['baseline', textOf(version.base), textOf(version.origin), textOf(version.policyId)])
  }
  if (kind === 'argument') return digestOf(['argument', textOf(version.policyId), textOf(version.digest)])
  return ''
}

/**
 * A short Chinese label of one input version, for a sentence that has to say which version a result
 * belonged to. It names the kind and the identifying value, never a wall clock.
 * @param version - one `deliveryInputVersionOf().version`, or nothing
 * @returns the label, or '' when the value names no readable kind
 */
export function inputVersionTextOf(version) {
  if (!isPlainObject(version)) return ''
  const kind = textOf(version.kind)
  const label = INPUT_VERSION_TEXT[kind] ?? ''
  if (label === '') return ''
  if (kind === 'candidate') return `${label}（${textOf(version.snapshotId).slice(0, 12)}）`
  if (kind === 'baseline') return `${label}（${textOf(version.base).slice(0, 12)}）`
  return `${label}（${textOf(version.digest).slice(0, 12)}）`
}

/**
 * Why the live records no longer give one attempt the input version it was registered under, or ''.
 *
 * Both channels ask this same question at the gates that really hand work over, take it back or explain
 * a receipt as the current delivery: an attempt registered with no input version (a record from before
 * the field existed) keeps its old behaviour, while a current attempt whose candidate, baseline or
 * design-first argument input moved on may not borrow the old input for new work. The answer is derived
 * from the live module and Slice, so a caller cannot pass it in.
 * @param module - the live module document
 * @param slice - the live Slice record
 * @param attempt - one attempt record
 * @returns a Chinese sentence, or '' when the registered version is still the current one
 */
export function inputVersionProblemOf(module, slice, attempt) {
  const attemptId = textOf(attempt?.attemptId)
  const recorded = inputVersionDigestOf(attempt?.inputVersion)
  if (recorded === '') return ''
  const live = deliveryInputVersionOf(module, slice, { taskBookSha12: textOf(attempt?.taskBookSha12) })
  if (!live.ok) {
    return `尝试 ${attemptId} 的输入版本对不上当前的记录：${live.problem}；先核对记录再继续`
  }
  const liveDigest = inputVersionDigestOf(live.version)
  if (liveDigest === '' || liveDigest === recorded) return ''
  return `尝试 ${attemptId} 登记时的输入版本是「${inputVersionTextOf(attempt?.inputVersion)}」，`
    + `现在这一版是「${inputVersionTextOf(live.version)}」：登记之后这项输入换过，`
    + '旧输入不能借来下发新工作，也不能把旧结果当成这一版交付'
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
