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
import { evidenceBlockers } from './delivery-evidence-v2.js'
import { MEASUREMENT_CATEGORY, measurementBlockers } from './delivery-measurement-bridge.js'
import { evidenceVersionOf } from './delivery-review.js'
import { effectiveDecisionsOf } from './module-doc.js'
import {
  STRONG_REVIEW_SCOPE, strongIndependentReviewOf, strongReviewQualificationOf, strongReviewRequiredFor
} from './strong-review.js'

/** The only delivery protocol schema this version understands. */
export const DELIVERY_SCHEMA = 1

/**
 * Recovery mode of a same-part controlled reissue: a parked verification skip whose work tree moved is
 * reissued to the original part through a fresh controlled task book, one controlled dispatch and the
 * normal check/review entries. It is not the manual settlement mode; it only names the state left by
 * `review-recover` while the controlled delivery is being taken and checked.
 */
export const SAME_PART_RECHECK_MODE = 'controlled-recheck'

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

/** The key a delivery record carries once the trusted formal product path froze its hard strong review. */
const STRONG_REVIEW_FREEZE_KEY = 'strongReview'

/**
 * Whether one delivery record carries the frozen hard whole-slice strong-review requirement.
 *
 * The presence of the key decides, never the shape of its value: a record that carries the key can not
 * be read as "not required", so a damaged or unreadable value stays a hard requirement instead of
 * quietly dropping an acceptance item.
 * @param delivery - one `slice.deliveryV2` value
 * @returns true when the record itself froze the hard requirement
 */
export function strongReviewFrozenOf(delivery) {
  return isPlainObject(delivery) && Object.hasOwn(delivery, STRONG_REVIEW_FREEZE_KEY)
}

/**
 * Freeze the hard whole-slice strong-review requirement on one delivery record.
 *
 * This is the one write of the product contract and belongs into the very write that first enables the
 * trusted formal product path. It is one-way: a record that already carries the requirement is never
 * rewritten and never cleared, so a later policy re-freeze, a lower risk label or a lower review tier
 * can not drop it; a record without the key is never backfilled, so every older delivery keeps the
 * criterion it was frozen under.
 * @param delivery - one `slice.deliveryV2` value, written in place
 * @param options - `{ at, source }`; the time and the action that first enabled the path
 * @returns true when this call wrote the requirement
 */
export function markStrongReviewRequired(delivery, { at = '', source = '' } = {}) {
  if (!isPlainObject(delivery) || strongReviewFrozenOf(delivery)) return false
  delivery[STRONG_REVIEW_FREEZE_KEY] = {
    required: true,
    scope: STRONG_REVIEW_SCOPE,
    at: textOf(at),
    source: textOf(source)
  }
  return true
}

/**
 * Whether the independent review of this delivery has to be a qualified whole-slice strong review.
 *
 * The one projection every consumption point reads - dispatch, receipt, report and acceptance: the risk
 * level of the frozen policy, or the hard requirement the delivery froze for itself when the trusted
 * formal product path first enabled it.
 * @param slice - one Slice record of the module document
 * @returns true when an ordinary name-level independent review does not satisfy this delivery
 */
export function deliveryStrongReviewRequiredOf(slice) {
  if (!isTeamDelivery(slice)) return false
  return strongReviewRequiredFor({
    policy: deliveryPolicyOf(slice),
    hardRequirement: strongReviewFrozenOf(slice.deliveryV2)
  })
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
  if (deliveryPolicyShapeOf(record.policy) === 'broken') {
    return '这一片的交付政策来源字段形状不对（commands / sources / ruleBasis 等），记录已经损坏；'
      + '先核对 module.json，不要按旧实验记录放行'
  }
  if (Object.hasOwn(record, 'policyHistory') && !Array.isArray(record.policyHistory)) {
    return '这一片的交付政策历史不是列表，记录已经损坏；先核对 module.json'
  }
  if (Object.hasOwn(record, 'candidateHistory') && !Array.isArray(record.candidateHistory)) {
    return '这一片的旧候选历史不是列表，记录已经损坏；先核对 module.json'
  }
  if (Object.hasOwn(record, 'riskRaises') && !Array.isArray(record.riskRaises)) {
    return '这一片的风险上调记录不是列表，记录已经损坏；先核对 module.json'
  }
  if (record.candidate !== null && !candidateShapeValid(record.candidate)) {
    return '这一片记下的候选编号、快照或政策对不上，候选记录已经损坏；先核对 module.json'
  }
  return null
}

/**
 * Whether one record carries a delivery marker this version cannot read.
 *
 * "There is no field" is not damage: a Slice that never started the protocol has no `deliveryV2` key at
 * all and keeps the old path, while a field that is present and cannot be read is a record nobody may
 * interpret - not as a delivered one, not as a waivable one, not as an old one.
 * @param slice - one Slice record of the module document
 * @returns true when the record exists but cannot be read
 */
export function damagedDeliveryRecordOf(slice) {
  return isPlainObject(slice) && deliveryProblemOf(slice) !== null
}

/**
 * Direct dependencies of one Slice whose own delivery record exists but cannot be read.
 *
 * Only the dependencies the Slice itself names are judged, and only records that are really in the
 * module: an id that is not in the plan is not a record, and a dependency that never ran the protocol
 * keeps its old meaning.
 * @param module - the module document
 * @param slice - the Slice record
 * @returns `[{ id, problem }]` in `dependsOn` order, without repeats
 */
export function damagedDependenciesOf(module, slice) {
  const byId = new Map((Array.isArray(module?.slices) ? module.slices : []).map((item) => [item?.id, item]))
  const seen = new Set()
  const damaged = []
  for (const id of Array.isArray(slice?.dependsOn) ? slice.dependsOn : []) {
    if (seen.has(id)) continue
    seen.add(id)
    const dependency = byId.get(id)
    if (!damagedDeliveryRecordOf(dependency)) continue
    damaged.push({ id: String(id), problem: deliveryProblemOf(dependency) })
  }
  return damaged
}

/**
 * The one refusal every entry that lets a Slice go on without its dependencies answers with.
 *
 * A dependency whose record exists but cannot be read is not delivered, not waivable and not startable:
 * its status and its waiver say nothing about a record nobody could read, so the caller has to look at
 * `module.json` first. The same sentence is used by the start, the dispatch and the approval entries, so
 * no entry can quietly read that record as a normal one.
 * @param module - the module document or draft
 * @param slice - the Slice record that would go on
 * @param sliceId - that Slice's id, as the sentence names it
 * @returns a Chinese sentence without the tool prefix, or null when no direct dependency is damaged
 */
export function damagedDependencyProblemOf(module, slice, sliceId) {
  const damaged = damagedDependenciesOf(module, slice)
  if (damaged.length === 0) return null
  return `${String(sliceId)} 依赖的 ${damaged.map((entry) => entry.id).join('、')} 的交付记录已经存在但读不出来：`
    + damaged.map((entry) => `${entry.id}：${entry.problem}`).join('；')
    + '；先核对 module.json，不能按已交付、豁免或旧流程继续'
}

/** Whether one candidate record has every field its identity is computed from. */
function candidateShapeValid(candidate) {
  if (!isPlainObject(candidate)) return false
  return textOf(candidate.candidateId) !== ''
    && textOf(candidate.snapshotId) !== ''
    && textOf(candidate.policyId) !== ''
}

/**
 * The unexpected partial result of a revert this Slice still carries, or null when it carries none.
 *
 * A revert whose server side did not finish is never recorded as a completion: the Slice keeps its
 * status, its candidate and its checks, and the facts of what really happened per file are stored
 * under `revertPartial`. This only reads that record; it never writes.
 * @param slice - one Slice record of the module document
 * @returns the `revertPartial` record, or null
 */
export function revertPartialOf(slice) {
  return isPlainObject(slice) && isPlainObject(slice.revertPartial) ? slice.revertPartial : null
}

/**
 * Whether a recorded partial revert still describes the evidence chain this Slice is presented with.
 *
 * The record stays in the module as the history of the incident. It stops describing the current state
 * once a later check published a new snapshot after the one the partial revert belonged to; a record
 * whose `fromCheck` cannot be read is treated as current, so an unreadable record never opens a gate.
 * @param slice - one Slice record of the module document
 * @returns true when the Slice must not be consumed as an intact delivery
 */
export function unresolvedRevertPartialOf(slice) {
  const record = revertPartialOf(slice)
  if (record === null) return false
  const from = record.fromCheck
  if (!Number.isInteger(from)) return true
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  const n = Number.isInteger(last?.n) ? last.n : null
  return n === null || n <= from
}

/** Fields that mark a policy written by this version's resolver, beside the legacy four-field shape. */
const POLICY_PROVENANCE_FIELDS = ['commands', 'sources', 'relaxations', 'writeAreas', 'ruleBasis']

/**
 * Whether one stored standard-matching basis has the shape the resolver writes.
 * @param basis - one `policy.ruleBasis` value
 * @returns true when the profiles and standard digests can be replayed and compared
 */
export function policyRuleBasisValidOf(basis) {
  if (!isPlainObject(basis) || !isPlainObject(basis.profiles)) return false
  if (!Array.isArray(basis.profiles.path) || !Array.isArray(basis.profiles.ext)
    || !Array.isArray(basis.standards)) return false
  const ruleOk = (rule) => isPlainObject(rule)
    && textOf(rule.glob) !== ''
    && typeof rule.standard === 'string'
    && rule.standard.trim() !== ''
  if (!basis.profiles.path.every(ruleOk) || !basis.profiles.ext.every(ruleOk)) return false
  return basis.standards.every((item) => isPlainObject(item)
    && textOf(item.key) !== ''
    && /^[0-9a-fA-F]{64}$/.test(textOf(item.version)))
}

/**
 * Distinguish the historical policy shape from a policy written by this version and a damaged one.
 *
 * The old isolated experiments only ever stored `{ policyId, risk, requirements, budget }` (plus the
 * authorization reference). A policy that carries any of the provenance fields must be readable in all
 * of them; a partially damaged new policy is not silently treated as that old experiment.
 * @param policy - one `deliveryV2.policy` value
 * @returns `'legacy'`, `'new'` or `'broken'`
 */
export function deliveryPolicyShapeOf(policy) {
  if (!isPlainObject(policy)) return 'broken'
  const hasProvenance = POLICY_PROVENANCE_FIELDS.some((key) => Object.hasOwn(policy, key))
  if (!hasProvenance) return 'legacy'
  if (!Array.isArray(policy.commands) || !Array.isArray(policy.sources)
    || !Array.isArray(policy.relaxations)
    || !(policy.writeAreas === null || Array.isArray(policy.writeAreas))
    || !policyRuleBasisValidOf(policy.ruleBasis)) return 'broken'
  return 'new'
}

/**
 * Replace the frozen policy of one delivery without losing the candidate and policy it supersedes.
 *
 * A policy update can make the current candidate belong to an older policy. Leaving that candidate in
 * the current slot would make every later input version unresolvable and block the normal re-check
 * dispatch; instead the old policy and old candidate move to history and the current candidate slot is
 * cleared so the next dispatch may use the baseline under the new policy. A candidate already bound to
 * the exact next policy stays current.
 * @param delivery - the live `deliveryV2` value
 * @param nextPolicy - the newly frozen policy
 * @param options - `{ at, action }` for the history entries
 * @returns the updated `deliveryV2` value
 */
export function deliveryWithPolicyOf(delivery, nextPolicy, { at = '', action = '' } = {}) {
  if (!isPlainObject(nextPolicy)) return delivery
  const current = isPlainObject(delivery) ? delivery : {}
  const previous = isPlainObject(current.policy) ? current.policy : null
  const previousId = previous === null ? '' : textOf(previous.policyId)
  const nextId = textOf(nextPolicy.policyId)
  if (previous !== null && previousId === nextId) return { ...current, policy: nextPolicy }
  const next = { ...current, policy: nextPolicy }
  if (previous !== null) {
    const history = Array.isArray(current.policyHistory) ? [...current.policyHistory] : []
    history.push({
      ...cloneValue(previous),
      retiredAt: textOf(at),
      retiredReason: 'policy-updated',
      replacedBy: nextId,
      action: textOf(action)
    })
    next.policyHistory = history
  }
  const candidate = isPlainObject(current.candidate) ? current.candidate : null
  if (candidate !== null && textOf(candidate.policyId) !== nextId) {
    const history = Array.isArray(current.candidateHistory) ? [...current.candidateHistory] : []
    history.push({
      ...cloneValue(candidate),
      retiredAt: textOf(at),
      retiredReason: 'policy-updated',
      replacedBy: nextId,
      action: textOf(action)
    })
    next.candidateHistory = history
    next.candidate = null
  }
  return next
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

/** Deep copy of one JSON-serializable value, so a frozen policy never shares caller objects. */
function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * The check items of one policy mapped back to the command names the workspace really stores.
 *
 * Policy requirements use the trimmed name as the stable command ID. Records from the real run are
 * not uniform either: a finished command stores the label the runner trimmed, while a skipped command or
 * an external evidence record keeps the configured `name` (which may keep surrounding whitespace). The
 * frozen `commands` list keeps both, so callers can match records on the trimmed key and still locate
 * the exact workspace entry, with its original configured name, for an input-digest lookup.
 * @param policy - one frozen delivery policy
 * @returns `[{ kind, name }]` in policy order, `name` the original configured name when known
 */
function requiredCommandItemsOf(policy) {
  const checks = checkListOf(policy?.requirements?.checks)
  const commands = Array.isArray(policy?.commands) ? policy.commands : []
  const byKey = new Map()
  for (const command of commands) {
    if (!isPlainObject(command)) continue
    const kind = textOf(command.kind)
    const name = textOf(command.name)
    if ((kind !== 'build' && kind !== 'test') || name === '') continue
    const key = checkKeyOf(kind, name)
    if (!byKey.has(key)) byKey.set(key, command)
  }
  return checks.map((item) => {
    const command = byKey.get(checkKeyOf(item.kind, item.name))
    const rawName = typeof command?.rawName === 'string' && command.rawName !== ''
      ? command.rawName
      : item.name
    return { kind: item.kind, name: rawName }
  })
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
 * The commands one delivery policy requires, mapped to the real configured command names.
 *
 * Use this helper when locating the real workspace entry behind a policy requirement or when matching
 * skipped and external records that keep the configured name; compare names on the trimmed key. The
 * policy itself still stores `{ kind, name }` with trimmed names.
 * @param slice - one Slice record of the module document
 * @returns `[{ kind, name }]` in the order the policy stores them
 */
export function deliveryRequiredCommandRecordsOf(slice) {
  if (!isTeamDelivery(slice)) return []
  const policy = deliveryPolicyOf(slice)
  return policy === null ? [] : requiredCommandItemsOf(policy)
}

/**
 * Whether the user already settled one contract-category issue with an explicit decision.
 *
 * Only the explicit user contract decision marks the issue; automatic backlog moves, a Lead choice and a
 * Reviewer's previous verdict never do. The original evidence and classification stay on the issue, and
 * the new basis is recorded beside it as `contractDecision`.
 * @param issue - one stored issue of the Slice
 * @returns true when an explicit user decision covers this contract issue
 */
export function userContractDecidedOf(issue) {
  if (!isPlainObject(issue) || textOf(issue.category) !== 'contract') return false
  const decision = isPlainObject(issue.contractDecision) ? issue.contractDecision : null
  return decision !== null && textOf(decision.decisionId) !== ''
}

/**
 * Whether one dispute group is backed by server-verified conflict facts from two current originals.
 *
 * The grouping code creates such a group from `context.conflicts` (member `fact:conflict:*`, at least
 * two current-original references). A hand-written or mislabelled group carries no such provenance and
 * never authorizes an independent arbitration by itself.
 * @param group - one stored grading group
 * @returns true only for a conflict-fact dispute group with two original references
 */
export function conflictBackedDisputeGroupOf(group) {
  if (!isPlainObject(group) || textOf(group.classification) !== 'dispute') return false
  const members = Array.isArray(group.members) ? group.members : []
  const memberIds = Array.isArray(group.memberIds) ? group.memberIds : []
  const factMember = members.some((member) => String(member?.findingId ?? '').startsWith('fact:conflict:'))
    || memberIds.some((id) => String(id ?? '').startsWith('fact:conflict:'))
  if (!factMember) return false
  const refs = (Array.isArray(group.evidenceRefs) ? group.evidenceRefs : [])
    .map((ref) => textOf(ref)).filter((ref) => ref !== '')
  return refs.length >= 2
}

/**
 * Gaps in the required commands of one check, using the same-round rule of `deliveryBlockers`.
 *
 * A command the policy requires has to be a pass of this very check. A real `skipSource: 'paths'` record
 * is a proven "not due" and exempt; every other missing, skipped or non-passing result is a gap.
 * @param slice - one Slice record
 * @param check - the check entry to judge
 * @returns Chinese gap lines for the required commands; empty when every due command passed
 */
function requiredCommandGapsOf(slice, check) {
  const gaps = []
  if (!isPlainObject(check)) return gaps
  const n = Number.isInteger(check.n) ? check.n : null
  if (n === null) return gaps
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return gaps
  const checksRequired = requiredCommandItemsOf(policy)
  if (checksRequired.length === 0) return gaps
  const ran = verificationsOfCheck(slice, n)
  const byCommand = new Map(ran.map((entry) => [checkKeyOf(entry.kind, entry.name), entry]))
  for (const item of checksRequired) {
    const label = checkLabelOf(item)
    const entry = byCommand.get(checkKeyOf(item.kind, item.name))
    if (entry === undefined) {
      gaps.push(`${label}这一轮没有跑：没有它的结果就不能报告和验收`)
      continue
    }
    if (entry.skipped === true) {
      if (textOf(entry.skipSource) === 'paths') continue
      gaps.push(`${label}这一轮被跳过了（${textOf(entry.skipReason) || textOf(entry.skipSource) || '没有跑'}），不能当成通过`)
      continue
    }
    if (entry.passed !== true) gaps.push(`${label}这一轮没有通过，不能报告和验收`)
  }
  return gaps
}

/**
 * Whether one check is a real green round with every due required command done.
 *
 * Reuses the same-round rules of `deliveryBlockers` (skipped/stopped/non-passing check plus required
 * commands, with the proven `paths`-not-due exemption). Machine closure and cross-part advancement use
 * this so a user-skipped due command can never be treated as a green basis for them.
 * @param slice - one Slice record
 * @param check - the latest check entry
 * @returns Chinese gap lines; empty only for a passed check with every due command satisfied
 */
export function deliveryRequiredCommandGapsOf(slice, check) {
  if (!isTeamDelivery(slice)) return []
  if (!isPlainObject(check)) return ['还没有最后一次检查记录：候选还没从实际改动生成']
  const n = Number.isInteger(check.n) ? check.n : null
  const gaps = []
  if (check.skipped === true) gaps.push(`第 ${n ?? '?'} 次检查是用户要求跳过的，只采集了材料，没有判定通过`)
  else if (check.stopped === true) gaps.push(`第 ${n ?? '?'} 次检查被停下了，没有给出通过结论`)
  else if (check.passed !== true) gaps.push(`第 ${n ?? '?'} 次检查没有通过，先把问题改掉再重新 check`)
  gaps.push(...requiredCommandGapsOf(slice, check))
  return gaps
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
 * A delivery that requires a strong review - a high-risk policy or the hard requirement the delivery
 * froze for itself - needs more than the name-level record: the entry also has to be the qualified
 * whole-slice strong review of that candidate (stable identity, real run record, actual route and
 * effort, actual reads), so an ordinary record keeps counting as a gap under such a delivery.
 * @param entry - one `deliveryV2.evidence` entry
 * @param candidateId - the candidate the evidence has to name, or null to accept any
 * @param options - `{ strong }`; true when the frozen policy requires a qualified strong review
 * @returns true when the entry proves an independently verified review of that candidate
 */
function trustedIndependentReviewOf(entry, candidateId, { strong = false } = {}) {
  if (!isPlainObject(entry)) return false
  if (textOf(entry.kind) !== 'independent-review') return false
  if (entry.passed === false) return false
  if (textOf(entry.identitySource) !== VERIFIED_IDENTITY_SOURCE) return false
  if (textOf(entry.reviewer) === '') return false
  if (strong && !strongIndependentReviewOf(entry, candidateId)) return false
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

/**
 * One external-evidence category as the policy stores it (`external:<kind>:<name>`) mapped back to
 * the workspace item's real command name, or null when the category is not an external command.
 * @param policy - one frozen delivery policy
 * @param category - one required-evidence category
 * @returns `{ kind, name }` (raw configured name when known), or null
 */
function externalEvidenceItemOf(policy, category) {
  const prefix = 'external:'
  if (!category.startsWith(prefix)) return null
  const rest = category.slice(prefix.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return null
  const kind = rest.slice(0, colon)
  const name = rest.slice(colon + 1)
  if ((kind !== 'build' && kind !== 'test') || name === '') return null
  const commands = Array.isArray(policy?.commands) ? policy.commands : []
  const command = commands.find((item) => isPlainObject(item)
    && textOf(item.kind) === kind && textOf(item.name) === name)
  if (command === undefined || command?.definition?.external !== true) return null
  const rawName = typeof command?.rawName === 'string' && command.rawName !== '' ? command.rawName : name
  return { kind, name: rawName }
}

/**
 * Whether the current check has a system record saying one external command was not due because its
 * declared paths missed the real change.
 *
 * Only that record exempts the external requirement for V2. A skipped stage, a skipped check, an empty
 * command name, a manual registration or a self-reported result does not: the external command was
 * still never executed here, and this version has no trusted original-consumption path for it yet.
 * @param slice - one Slice record
 * @param check - the latest check entry
 * @param n - its check number
 * @param kind - `'build'` or `'test'`
 * @param name - the external command's configured name
 * @returns true only for that specific path-miss record of this round and command
 */
function externalEvidencePathSkippedOf(slice, check, n, kind, name) {
  if (!isPlainObject(check)) return false
  if (Array.isArray(check.skippedStages) && check.skippedStages.includes(kind)) return false
  for (const record of Array.isArray(slice?.verifications) ? slice.verifications : []) {
    if (!isPlainObject(record) || record.skipped !== true) continue
    if (textOf(record.by) !== 'plugin' || textOf(record.skipSource) !== 'paths') continue
    if (textOf(record.kind) !== kind || record.check !== n) continue
    const recordName = String(record.name ?? '')
    if (recordName.trim() === '') continue
    if (textOf(recordName) !== textOf(name)) continue
    return true
  }
  return false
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
  // The frozen policy carries its provenance beside the four contract fields. Only these known
  // fields are kept: unknown caller fields are not copied into the record. A policy created without
  // them (the earlier pilot records) keeps exactly the shape it had.
  const extra = {}
  for (const key of ['commands', 'sources', 'relaxations', 'writeAreas', 'authorization', 'ruleBasis', 'measurement']) {
    if (Object.hasOwn(input, key) && input[key] !== undefined) extra[key] = cloneValue(input[key])
  }
  return {
    schema: DELIVERY_SCHEMA,
    policy: {
      policyId: textOf(input.policyId) === '' ? digestOf(body).slice(0, 32) : textOf(input.policyId),
      ...body,
      ...extra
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
 * Why the frozen policy, candidate and check no longer describe the effective decisions of this Slice,
 * or '' when they still do.
 *
 * A stored new-shape policy freezes the exact effective decisions it was resolved from in its sources.
 * A later contract decision changes that list while the old candidate and old check stay on record. The
 * old evidence is then not applicable: it must not be signed into a new round or received as a result,
 * no review may borrow the old check, and the old candidate may not be reported, accepted or ended on.
 * A real check under the current decisions re-resolves the policy (through the existing policy-update
 * authorization gate) and re-freezes the candidate.
 *
 * This is the one projection of the effective decisions of a Slice: every caller asks this function
 * instead of comparing the two lists itself.
 * @param options - `{ module, slice }`
 * @returns a Chinese sentence, or ''
 */
export function policyEffectiveDecisionProblemOf({ module, slice }) {
  if (!isTeamDelivery(slice)) return ''
  const policy = deliveryPolicyOf(slice)
  if (policy === null || deliveryPolicyShapeOf(policy) !== 'new') return ''
  const stored = (Array.isArray(policy.sources) ? policy.sources : [])
    .filter((source) => isPlainObject(source) && textOf(source.level) === 'decision')
    .map((source) => `${textOf(source.id)}\u0000${textOf(source.kind)}`)
    .sort()
  const current = effectiveDecisionsOf(module, textOf(slice?.id))
    .filter((decision) => isPlainObject(decision))
    .map((decision) => `${textOf(decision?.id)}\u0000${textOf(decision?.kind)}`)
    .sort()
  if (stored.length === current.length && stored.every((entry, index) => entry === current[index])) return ''
  const idOf = (entry) => entry.split('\u0000')[0]
  const storedIds = new Set(stored.map(idOf))
  const currentIds = new Set(current.map(idOf))
  const added = [...new Set(current.map(idOf).filter((id) => !storedIds.has(id)))]
  const removed = [...new Set(stored.map(idOf).filter((id) => !currentIds.has(id)))]
  const parts = []
  if (added.length > 0) parts.push(`新增 ${added.join('、')}`)
  if (removed.length > 0) parts.push(`移除 ${removed.join('、')}`)
  if (parts.length === 0) parts.push('决定的分类或要求变了')
  return `这一片的交付政策还是按旧决定冻结的（生效决定已变：${parts.join('；')}）：旧候选和旧检查都不再适用，`
    + '旧证不能签审也不能收；先用当前生效决定重新 check 重冻新候选并实跑检查，再继续审查'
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
 * The verification records of the current check that the grading really relies on as machine evidence.
 *
 * Only synchronous plugin runs of this very check (same check number, snapshot and patch when the check
 * records them, not stale) count. A record added later by hand (`evidence-add`, `exitCode: null`) is not
 * a plugin run and never becomes a pass; unrelated manual screenshots or captures registered during
 * verification are not a judgement basis either, so they are left out of both the evidence version and
 * its recomputation. Trusted external originals are projected by the artifact task when it lands.
 * @param slice - one Slice record of the module document
 * @param check - the last published check entry of the module
 * @returns the projected verification records
 */
export function deliveryGradingVerificationsOf(slice, check) {
  const n = Number.isInteger(check?.n) ? check.n : null
  if (n === null) return []
  const snapshot = textOf(check?.commit) || textOf(check?.snapshot)
  const patchSha256 = textOf(check?.patchSha256)
  return (Array.isArray(slice?.verifications) ? slice.verifications : []).filter((entry) => {
    if (!isPlainObject(entry) || entry.stale === true) return false
    if (!Number.isInteger(entry.check) || entry.check !== n) return false
    if (textOf(entry.by) !== 'plugin') return false
    if (snapshot !== '' && textOf(entry.snapshot) !== '' && textOf(entry.snapshot) !== snapshot) return false
    if (patchSha256 !== '' && textOf(entry.patchSha256) !== ''
      && textOf(entry.patchSha256) !== patchSha256) return false
    return true
  })
}

/** The evidence categories the frozen policy really requires, before the same-round path exemption. */
function requiredEvidenceKindsOf(policy) {
  const list = policy?.requirements?.evidence
  return (Array.isArray(list) ? list : DELIVERY_REQUIRED_EVIDENCE)
    .map(textOf)
    .filter((kind) => kind !== '')
}

/**
 * Whether one external-evidence category is exempt for this check by a real same-round path miss.
 *
 * A command whose declared paths the change never touched was not due: the plugin recorded its own
 * same-round `skipSource: 'paths'` record. That is neither a pass nor a gap, so it must not be turned
 * into a missing-evidence fact; every other skip (stage skip, build failure, manual registration) stays
 * a gap and blocks.
 * @param slice - one Slice record of the module document
 * @param check - the check entry the exemption is judged against (last check when omitted)
 * @param category - one required-evidence category (`external:<kind>:<name>`)
 * @returns true only for a real same-round path miss of that very external item
 */
export function deliveryExternalEvidenceExemptOf(slice, check, category) {
  if (!isTeamDelivery(slice)) return false
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return false
  const wanted = textOf(category)
  if (!wanted.startsWith('external:')) return false
  const external = externalEvidenceItemOf(policy, wanted)
  if (external === null) return false
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const target = isPlainObject(check) ? check : (checks.length > 0 ? checks[checks.length - 1] : null)
  const n = Number.isInteger(target?.n) ? target.n : null
  if (n === null) return false
  return externalEvidencePathSkippedOf(slice, target, n, external.kind, external.name)
}

/**
 * The required evidence categories that are a real judgement basis for this check: the frozen policy
 * requirements minus the external items exempted by a real same-round path miss.
 * @param slice - one Slice record of the module document
 * @param check - the check entry (last check when omitted)
 * @returns the evidence categories the grading really has to answer
 */
export function deliveryRequiredEvidenceBasisOf(slice, check = null) {
  if (!isTeamDelivery(slice)) return []
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return []
  return requiredEvidenceKindsOf(policy)
    .filter((kind) => !deliveryExternalEvidenceExemptOf(slice, check, kind))
}

/**
 * The evidence entries on the delivery ledger that the grading actually consumes: only entries of a
 * required category. An unrelated trusted-looking entry (a manual observation, a screenshot kind, etc.)
 * is not a judgement basis and neither moves the evidence version nor invalidates a stored receipt.
 *
 * A controlled original keeps the stage it really ran as `kind` (`test` / `build`) and names the whole
 * requirement id it answers in `requirement` (`external:<kind>:<name>`), so an external requirement is
 * matched through the command the frozen policy binds to that category - the entry's own stage and name
 * have to be that command's. A self-reported `requirement` therefore never answers `independent-review`
 * or any other category, and the historical same-round path exemption keeps working unchanged.
 * @param slice - one Slice record of the module document
 * @returns the evidence entries that are a real basis, in ledger order
 */
export function deliveryGradingEvidenceBasisOf(slice) {
  if (!isTeamDelivery(slice)) return []
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return []
  const required = new Set(deliveryRequiredEvidenceBasisOf(slice))
  if (required.size === 0) return []
  const externals = [...required]
    .map((category) => externalEvidenceItemOf(policy, category))
    .filter((item) => item !== null)
  return (Array.isArray(slice?.deliveryV2?.evidence) ? slice.deliveryV2.evidence : [])
    .filter((entry) => isPlainObject(entry) && (required.has(textOf(entry.kind))
      || externals.some((item) => textOf(entry.kind) === item.kind && textOf(entry.name) === item.name)))
}

/**
 * The Slice view both the stored evidence version and its recomputation are judged on.
 *
 * The version covers only the records the grading really uses: the projected synchronous verifications
 * of the current check and the required evidence entries (or the frozen basis of a receipt). Unrelated
 * manual registrations, other-check or stale records never enter the digest.
 * @param slice - one Slice record of the module document
 * @param options - `{ evidence }`; an explicit evidence basis (the receipt's frozen list), or null/omitted
 *   to use the live required-evidence basis
 * @returns the Slice view for `evidenceVersionOf`
 */
export function deliveryGradingVersionViewOf(slice, { evidence = null } = {}) {
  if (!isTeamDelivery(slice)) return slice
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  const basis = Array.isArray(evidence) ? evidence : deliveryGradingEvidenceBasisOf(slice)
  return {
    ...slice,
    verifications: deliveryGradingVerificationsOf(slice, last),
    deliveryV2: { ...slice.deliveryV2, evidence: basis }
  }
}

/** The part the Slice is working on now, the same key `usageKey` and the review grading use. */
function activeGradingPartOf(slice) {
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const current = slice?.currentPart
  if (parts.length > 0 && Number.isInteger(current) && current >= 0 && current < parts.length) {
    const part = parts[current]
    const id = typeof part === 'string' ? textOf(part) : textOf(part?.id)
    if (id !== '') return id
  }
  return textOf(slice?.id)
}

/**
 * One ordinary-choice decision recorded for a graded group, read either from the stored group or from
 * the formal `deliveryV2.decisions` ledger of the same round.
 *
 * The decision written by a later `review-verify` batch may live on the ledger while the copied groups
 * of the earlier receipt still carry none, so both places are read by the exact round identity.
 * @param slice - one Slice record of the module document
 * @param grading - the current round's grading record
 * @param group - one graded group
 * @returns the decision record, or null when the group is still unselected
 */
function groupChoiceOf(slice, grading, group) {
  if (isPlainObject(group?.decision) && textOf(group.decision.outcome) !== '') return group.decision
  const decisions = Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []
  const found = decisions.find((decision) => (
    isPlainObject(decision)
    && textOf(decision.kind) === 'ordinary-choice'
    && textOf(decision.groupId) === textOf(group?.groupId)
    && textOf(decision.evidenceVersion) === grading.evidenceVersion
    && (textOf(grading.candidateId) === '' || textOf(decision.candidateId) === textOf(grading.candidateId))
    && textOf(decision.part) === grading.part
    && decision.round === grading.round
  ))
  return found ?? null
}

/**
 * Why one stored grading record is no longer the current round's grading, or '' when it is.
 *
 * The stored evidence version is recomputed from the live candidate, policy, check, received review
 * original and the stored groups, so a group copied from another candidate, another check, an older
 * round or a swapped review original is never counted as this round's grading. Nothing here writes.
 * @param slice - one Slice record of the module document
 * @param candidate - `{ part, round, generation, evidenceVersion, groups }`
 * @param options - `{ evidence }`; the receipt's frozen evidence basis, or null for the live basis
 * @returns `{ problem, grading }`; `problem` is a Chinese sentence when the record cannot be used
 */
function checkedGradingOf(slice, candidate, { evidence = null } = {}) {
  const groups = candidate.groups
  const part = candidate.part
  const round = candidate.round
  const generation = candidate.generation
  const activePart = activeGradingPartOf(slice)
  const stale = '本轮审查分级记录和当前候选、检查或收件对不上（可能混了旧轮）：重新 check 或重新收审查后才能收口'
  const view = deliveryGradingVersionViewOf(slice, { evidence })
  if (part === '' || part !== activePart) return { problem: stale, grading: null }
  if (!Number.isInteger(round) || round < 1) return { problem: stale, grading: null }
  if (!Number.isInteger(generation) || generation < 1) return { problem: stale, grading: null }
  if (textOf(candidate.evidenceVersion) === '') return { problem: stale, grading: null }
  let computed = null
  try {
    computed = evidenceVersionOf(view, { generation, part, round, groups })
  } catch {
    return { problem: stale, grading: null }
  }
  if (computed !== textOf(candidate.evidenceVersion)) return { problem: stale, grading: null }
  const decided = deliveryCandidateOf(view)
  if (decided === null) return { problem: stale, grading: null }
  return {
    problem: '',
    grading: {
      part,
      round,
      generation,
      evidenceVersion: computed,
      candidateId: textOf(decided.candidateId),
      groups
    }
  }
}

/**
 * The grading record that still describes the current round, or null when no graded round is kept.
 *
 * The open verification block wins while it carries groups; after a round closes, the latest received
 * review of the active part carries the same grading on its receipt. A record whose evidence version
 * no longer recomputes is reported as stale instead of being used as a pass.
 * @param slice - one Slice record of the module document
 * @returns `{ problem, grading }`; `grading` is null when this Slice has no current graded round
 */
function currentGradingOf(slice) {
  const part = activeGradingPartOf(slice)
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  // Only the active part's own open verification is this round's grading. A skipped earlier part's
  // preserved verification belongs to that part and is read as a cross-part blocker, not as this round.
  if (verify !== null && Array.isArray(verify.groups) && textOf(verify.part) === part) {
    return checkedGradingOf(slice, {
      part: textOf(verify.part),
      round: Number.isInteger(verify.round) ? verify.round : null,
      generation: Number.isInteger(verify.generation) ? verify.generation : null,
      evidenceVersion: textOf(verify.evidenceVersion),
      groups: verify.groups
    })
  }
  const graded = (Array.isArray(slice?.reviews) ? slice.reviews : []).filter((review) => (
    isPlainObject(review)
    && textOf(review.part) === part
    && review.invalidated !== true
    && review.skipped !== true
    && review.ingestedAt !== null && review.ingestedAt !== undefined
    && isPlainObject(review.grading)
    && Array.isArray(review.grading.groups)
  ))
  if (graded.length === 0) return { problem: '', grading: null }
  let chosen = graded[0]
  for (const review of graded) {
    if ((Number.isInteger(review.round) ? review.round : -1)
      >= (Number.isInteger(chosen.round) ? chosen.round : -1)) chosen = review
  }
  // The receipt freezes the evidence list its version was computed on: closing the round registers the
  // independent-review entry afterwards, so recomputing against the live evidence list would call a
  // perfectly current receipt stale. The live list is still checked separately for required evidence.
  return checkedGradingOf(slice, {
    part: textOf(chosen.part),
    round: Number.isInteger(chosen.round) ? chosen.round : null,
    generation: Number.isInteger(chosen.grading.generation) ? chosen.grading.generation : null,
    evidenceVersion: textOf(chosen.grading.evidenceVersion),
    groups: chosen.grading.groups
  }, { evidence: Array.isArray(chosen.grading.evidence) ? chosen.grading.evidence : null })
}

/**
 * Whether a dispute group was genuinely settled by an independent arbitration refuting or downgrading
 * every one of its issues.
 *
 * Only a closed issue whose recorded `verifyResult` is `refuted` or `downgrade` counts; a missing issue,
 * an open/unverified one, a `confirmed` conclusion or a dispute group with no bound issue ids keeps
 * blocking. The original group classification stays on record; the delivery gate just stops treating
 * an arbitration-resolved dispute as an open one.
 * @param group - one stored grading group
 * @param issueById - the Slice issues indexed by id
 * @returns true only when the dispute group is fully settled by arbitration
 */
function groupArbitrationResolvedOf(group, issueById) {
  if (textOf(group?.classification) !== 'dispute') return false
  const ids = (Array.isArray(group?.issueIds) ? group.issueIds : [])
    .map(textOf).filter((id) => id !== '')
  if (ids.length === 0) return false
  return ids.every((id) => {
    const issue = issueById.get(id)
    return issue !== undefined
      && textOf(issue.status) === 'closed'
      && ['refuted', 'downgrade'].includes(textOf(issue.verifyResult))
  })
}

/**
 * What the current round's graded groups still stop: hard/missing/dispute groups, ordinary groups with
 * no choice, and `fix` promises whose issues have not closed yet.
 *
 * A group becomes selectable only when the server allowed outcomes; an ordinary group without any
 * allowed outcome and without a decision is a gap, not a pass. A `fix` decision is closed only when the
 * recorded issues of the group are all closed on the Slice (or the server marked the decision closed).
 * A dispute group whose issues were all genuinely refuted or downgraded by the independent arbitration
 * is no longer an open blocker; missing or unverified conclusions keep it blocking.
 * @param slice - one Slice record of the module document
 * @param grading - the current grading record
 * @param options - `{ label }`; the subject the sentences name (defaults to `本轮`)
 * @returns Chinese sentences, one per gap
 */
export function gradingBlockersOf(slice, grading, { label = '本轮' } = {}) {
  const blockers = []
  const groups = grading.groups
  const issueById = new Map((Array.isArray(slice?.issues) ? slice.issues : [])
    .filter(isPlainObject)
    .map((issue) => [textOf(issue.id), issue]))
  const groupUserContractSettledOf = (group) => {
    const ids = (Array.isArray(group?.issueIds) ? group.issueIds : []).map(textOf).filter((id) => id !== '')
    return ids.length > 0 && ids.every((id) => userContractDecidedOf(issueById.get(id)))
  }
  const groupContractOf = (group) => (Array.isArray(group?.issueIds) ? group.issueIds : [])
    .some((id) => textOf(issueById.get(textOf(id))?.category) === 'contract')
  // A group the server already settled by its prior same-root decision, or moved to the rule backlog as
  // an unrelated re-review omission, is not an open decision of this round. Its copied history keeps the
  // original reason; the current round never asks for a second choice on it.
  const active = groups.filter((group) => !group?.priorSettled && !group?.ruleBacklog
    && !groupUserContractSettledOf(group) && !groupArbitrationResolvedOf(group, issueById))
  const blocking = active.filter((group) => ['hard', 'missing', 'dispute'].includes(textOf(group?.classification)))
  if (blocking.length > 0) {
    const shown = blocking.slice(0, 5).map((group) => {
      const reason = textOf(group.reason)
      return `${textOf(group.groupId)}（${textOf(group.classification)}${reason === '' ? '' : `：${reason.slice(0, 60)}`}）`
    })
    blockers.push(`${label}审查分级还有 ${blocking.length} 个未收口项（${shown.join('、')}）；硬项、缺证和重大争议都不能当成通过`)
  }
  // A contract change belongs to the user: neither a Lead choice nor a fix promise may settle it.
  // Automatic backlog moves, a Lead choice and a Reviewer's previous verdict do not remove this block;
  // only an explicit user contract decision does, and the old issue evidence stays on record.
  const contractOpen = (Array.isArray(slice?.issues) ? slice.issues : []).filter((issue) => isPlainObject(issue)
    && textOf(issue.category) === 'contract'
    && !userContractDecidedOf(issue)
    && (textOf(issue.part) === '' || textOf(issue.part) === textOf(grading.part)))
  if (contractOpen.length > 0) {
    const ids = contractOpen.slice(0, 5).map((issue) => textOf(issue.id)).filter((id) => id !== '')
    blockers.push(`${label}还有 ${contractOpen.length} 个需要用户决定的契约问题（${ids.join('、')}）；契约变化交用户，不能当通过`)
  }
  const pendingOrdinary = []
  const openFix = []
  for (const group of active) {
    if (textOf(group?.classification) !== 'ordinary') continue
    // Contract-category items are handled by the contract stop, never counted as an ordinary choice.
    if (groupContractOf(group)) continue
    const decision = groupChoiceOf(slice, grading, group)
    const outcome = textOf(decision?.outcome)
    if (outcome === '') {
      if (group.selectable === true) pendingOrdinary.push(textOf(group.groupId))
      else blockers.push(`${label}普通项 ${textOf(group.groupId)} 没有可用的处置选项，不能当成已取舍`)
      continue
    }
    if (outcome !== 'fix') continue
    const ids = (Array.isArray(group.issueIds) ? group.issueIds : []).map(textOf).filter((id) => id !== '')
    const closed = decision?.closed === true
      || (ids.length > 0 && ids.every((id) => textOf(issueById.get(id)?.status) === 'closed'))
    if (!closed) openFix.push(textOf(group.groupId))
  }
  if (pendingOrdinary.length > 0) {
    blockers.push(`${label}还有 ${pendingOrdinary.length} 个普通项没有取舍（${pendingOrdinary.slice(0, 5).join('、')}）；`
      + '没有普通项时不要求额外调用，有普通项就必须逐项取舍')
  }
  if (openFix.length > 0) {
    blockers.push(`${label}承诺修复的 ${openFix.length} 个普通项还没有闭环（${openFix.slice(0, 5).join('、')}）；`
      + '修完并重新收审查后才能当成完成')
  }
  return blockers
}

/**
 * The latest grading kept by the earlier parts of a split Slice, for their unresolved blockers.
 *
 * Each part is read at its own latest received review (or its preserved verification when that is the
 * newer record). Those records are only consulted for unresolved blockers; they never become the active
 * round's grading, evidence version or original, so an old round cannot be passed off as this round's
 * evidence while its hard items still block the Slice.
 * @param slice - one Slice record of the module document
 * @param activePart - the part the Slice is working on now
 * @returns `{ part, round, evidenceVersion, candidateId, groups }` per earlier part, in part order
 */
function otherPartGradingsOf(slice, activePart) {
  const partIds = (Array.isArray(slice?.parts) ? slice.parts : [])
    .map((item) => (typeof item === 'string' ? textOf(item) : textOf(item?.id)))
    .filter((id) => id !== '' && id !== activePart)
  if (partIds.length === 0) return []
  const allowed = new Set(partIds)
  const byPart = new Map()
  for (const review of Array.isArray(slice?.reviews) ? slice.reviews : []) {
    if (!isPlainObject(review)) continue
    const part = textOf(review.part)
    if (!allowed.has(part)) continue
    if (review.invalidated === true || review.skipped === true) continue
    if (review.ingestedAt === null || review.ingestedAt === undefined) continue
    if (!isPlainObject(review.grading) || !Array.isArray(review.grading.groups)) continue
    const roundSort = Number.isInteger(review.round) ? review.round : -1
    const previous = byPart.get(part)
    if (previous !== undefined && previous.roundSort > roundSort) continue
    byPart.set(part, {
      part,
      round: Number.isInteger(review.round) ? review.round : null,
      roundSort,
      evidenceVersion: textOf(review.grading.evidenceVersion),
      candidateId: textOf(review.grading.candidateId),
      groups: review.grading.groups
    })
  }
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  const verifyPart = textOf(verify?.part)
  if (verify !== null && Array.isArray(verify.groups) && allowed.has(verifyPart)) {
    const verifyRound = Number.isInteger(verify.round) ? verify.round : -1
    const reviewed = byPart.get(verifyPart)
    if (reviewed === undefined || verifyRound >= reviewed.roundSort) {
      byPart.set(verifyPart, {
        part: verifyPart,
        round: Number.isInteger(verify.round) ? verify.round : null,
        roundSort: verifyRound,
        evidenceVersion: textOf(verify.evidenceVersion),
        candidateId: reviewed === undefined ? '' : reviewed.candidateId,
        groups: verify.groups
      })
    }
  }
  return partIds
    .map((part) => byPart.get(part))
    .filter((item) => item !== undefined)
    .map(({ roundSort: _roundSort, ...item }) => item)
}

/**
 * Unresolved blockers left by earlier parts of a split Slice.
 *
 * A hard item proven on an earlier part stays blocking after its verification was skipped and the Slice
 * moved on: a later clean review of another part may not hide it. The lines are read from the earlier
 * part's own stored grading, never from the active round's groups or evidence.
 * @param slice - one Slice record of the module document
 * @param activePart - the part the Slice is working on now
 * @returns Chinese sentences, one per earlier-part gap
 */
function crossPartBlockersOf(slice, activePart) {
  const blockers = []
  for (const source of otherPartGradingsOf(slice, activePart)) {
    const lines = gradingBlockersOf(slice, {
      part: source.part,
      round: source.round,
      generation: null,
      evidenceVersion: source.evidenceVersion,
      candidateId: source.candidateId,
      groups: source.groups
    }, { label: `第 ${source.part} 段` })
    for (const line of lines) {
      blockers.push(`跨段未决：${line}；前一段的未决项不因换段或末段通过而消失`)
    }
  }
  return blockers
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

  const checksRequired = requiredCommandItemsOf(policy)
  if (checksRequired.length > 0 && last.passed === true) {
    blockers.push(...requiredCommandGapsOf(slice, last))
  }

  const evidenceRequired = Array.isArray(policy.requirements?.evidence)
    ? policy.requirements.evidence
    : DELIVERY_REQUIRED_EVIDENCE
  const recorded = Array.isArray(slice.deliveryV2.evidence) ? slice.deliveryV2.evidence : []
  const strongReview = deliveryStrongReviewRequiredOf(slice)
  for (const kind of evidenceRequired) {
    const wanted = textOf(kind)
    if (wanted.startsWith('external:')) {
      const external = externalEvidenceItemOf(policy, wanted)
      if (external === null) {
        blockers.push(`冻结政策里的外部验证要求「${wanted}」绑定不到工作区的 external:true 命令；未经核验不能放行`)
        continue
      }
      if (externalEvidencePathSkippedOf(slice, last, n, external.kind, external.name)) continue
      // The requirement is judged from the published records alone; re-reading the originals on site is
      // a separate consumption point the caller owns, so this list never reads a file.
      blockers.push(...evidenceBlockers(slice, { policy, candidate, item: external }))
      continue
    }
    if (wanted === MEASUREMENT_CATEGORY) {
      // The paired measurement is judged from its published verdict alone; re-reading the originals on
      // site is the separate consumption point the measurement adapter owns, so this list never reads
      // a file here either.
      blockers.push(...measurementBlockers(slice, { policy, candidate, check: last }))
      continue
    }
    const found = recorded.some((entry) => (
      wanted === 'independent-review'
        // An unchanged identity rule for a candidate whose reviewer nobody can name: the file is there,
        // the person is not, which is exactly the gap the evidence list has to keep.
        ? trustedIndependentReviewOf(entry, candidate === null ? null : candidate.candidateId, { strong: strongReview })
        : isPlainObject(entry)
          && textOf(entry.kind) === wanted
          && entry.passed !== false
          && (candidate === null || textOf(entry.candidateId) === candidate.candidateId)
    ))
    if (!found) {
      if (wanted === 'independent-review' && strongReview) {
        blockers.push('当前候选没有合格的整片独立审查（强审）证据：这一版需要一次同候选、整片范围的正式强审，'
          + '稳定执行者与真实运行记录、冻结源码两侧与必需原件的实际读取、实际路由和投入都要可核；'
          + '普通姓名级记录、拆成多个的不完整结果和预审都不能顶替')
        continue
      }
      const label = wanted === 'independent-review' ? '独立审查' : String(kind)
      blockers.push(`当前候选没有${label}证据：审查没做、审查看的不是这一版，或审查者的身份没法核对`)
    }
  }

  // The evidence grading of the current round is the V2 truth: hard, missing, dispute and unselected
  // ordinary groups block, and the old red/must-fix flag no longer decides on its own. A round whose
  // grading record cannot be tied to the current candidate, check and received review is reported as
  // stale instead of being trusted; only a Slice with no current grading keeps the old flag reading.
  const { problem: gradingProblem, grading } = currentGradingOf(slice)
  if (gradingProblem !== '') blockers.push(gradingProblem)
  if (grading !== null) blockers.push(...gradingBlockersOf(slice, grading))
  else if (gradingProblem === '') {
    const openHard = (Array.isArray(slice?.issues) ? slice.issues : []).filter((issue) => (
      isPlainObject(issue) && issue.status === 'open' && issue.question !== true
      && (issue.severity === 'red' || issue.mustFix === true)
    ))
    if (openHard.length > 0) {
      blockers.push(`还有 ${openHard.length} 个必须修的问题没有解决（${openHard.slice(0, 5).map((issue) => textOf(issue.id)).filter((id) => id !== '').join('、')}）`)
    }
  }
  // Earlier parts of a split Slice keep their own unresolved blockers across a part switch: skipping the
  // verification of the earlier part never resolves its hard item, and a later clean round may not hide it.
  blockers.push(...deliveryCrossPartBlockersOf(slice))
  return blockers
}

/**
 * The unresolved earlier-part blockers of a split Slice, as a public read for the skip/advance guards.
 * @param slice - one Slice record of the module document
 * @returns Chinese sentences, empty when no earlier part has an unresolved grading item
 */
export function deliveryCrossPartBlockersOf(slice) {
  return crossPartBlockersOf(slice, activeGradingPartOf(slice))
}

/**
 * Why the current part's verification may not be skipped into the next part yet, or [] when it may.
 *
 * A non-final part whose verification is skipped is parked for `review-render`; once that entrance
 * switched to the next part and a check measured it, the existing `review-recover` outlet can no longer
 * return to this part. So the switch is stopped while the current verification still has unresolved
 * grading blockers (hard/missing/dispute, unselected ordinary, open fix), a pending arbitration, or an
 * earlier part's still-unresolved cross-part blocker. Nothing here writes.
 * @param slice - one Slice record of the module document
 * @returns Chinese sentences, empty when the skipped verification has nothing unresolved
 */
export function deliveryVerifySkipBlockersOf(slice) {
  if (!isTeamDelivery(slice)) return []
  const blockers = []
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  if (verify !== null && Array.isArray(verify.groups)) {
    blockers.push(...gradingBlockersOf(slice, {
      part: textOf(verify.part),
      round: Number.isInteger(verify.round) ? verify.round : null,
      generation: Number.isInteger(verify.generation) ? verify.generation : null,
      evidenceVersion: textOf(verify.evidenceVersion),
      candidateId: textOf(deliveryCandidateOf(slice)?.candidateId),
      groups: verify.groups
    }))
  }
  if (verify !== null && isPlainObject(verify.arbitration) && verify.arbitration.ingestedAt === null) {
    blockers.push(`本轮技术裁决（${textOf(verify.arbitration.dispatchId) || '未编号'}）还在途，收件前不能跳过核实`)
  }
  blockers.push(...crossPartBlockersOf(slice, activeGradingPartOf(slice)))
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
  const checks = checksOf(slice)
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (last === null || last.passed !== true) return []
  const n = Number.isInteger(last.n) ? last.n : checks.length
  const notes = []
  const required = requiredCommandItemsOf(policy)
  const byCommand = new Map(verificationsOfCheck(slice, n).map((entry) => [checkKeyOf(entry.kind, entry.name), entry]))
  for (const item of required) {
    const entry = byCommand.get(checkKeyOf(item.kind, item.name))
    if (entry?.skipped !== true || textOf(entry.skipSource) !== 'paths') continue
    notes.push(`${checkLabelOf(item)}这一轮没有涉及（改动没落在它的 paths 里），没有跑，也没有当成通过`)
  }
  const evidenceRequired = Array.isArray(policy.requirements?.evidence)
    ? policy.requirements.evidence
    : DELIVERY_REQUIRED_EVIDENCE
  for (const kind of evidenceRequired) {
    const wanted = textOf(kind)
    if (!wanted.startsWith('external:')) continue
    const external = externalEvidenceItemOf(policy, wanted)
    if (external === null) continue
    if (!externalEvidencePathSkippedOf(slice, last, n, external.kind, external.name)) continue
    notes.push(`外部验证「${external.name}」这一轮没有涉及（改动没落在它的 paths 里），没有跑，也没有当成通过`)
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
  const strong = deliveryStrongReviewRequiredOf(slice)
  return !evidence.some((entry) => trustedIndependentReviewOf(entry, candidate.candidateId, { strong }))
}

/**
 * Whether the candidate frozen now still misses the qualified whole-slice strong review its delivery
 * requires, and for which candidate.
 *
 * This is the read-only entrance question of the same-version supplement: a candidate that owes a
 * strong review - a high-risk policy or a delivery that froze the hard requirement itself - whose
 * only independent-review record is an ordinary name-level one keeps the gap, and the existing
 * `review-render` entrance may arrange one more formal round of that very candidate. A delivery that
 * does not require a strong review, a Slice without the protocol record and a candidate without any
 * frozen snapshot never ask for it.
 * @param slice - one Slice record of the module document
 * @returns `{ required, satisfied, candidateId }`; `required` is false when no strong review is owed
 */
export function deliveryStrongReviewGapOf(slice) {
  if (!isTeamDelivery(slice)) return { required: false, satisfied: true, candidateId: '' }
  if (!deliveryStrongReviewRequiredOf(slice)) return { required: false, satisfied: true, candidateId: '' }
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null || textOf(candidate.candidateId) === '') {
    return { required: false, satisfied: true, candidateId: '' }
  }
  const candidateId = textOf(candidate.candidateId)
  const evidence = Array.isArray(slice.deliveryV2?.evidence) ? slice.deliveryV2.evidence : []
  const satisfied = evidence.some((entry) => trustedIndependentReviewOf(entry, candidateId, { strong: true }))
  return { required: true, satisfied, candidateId }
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
  // The evidence belongs to the exact candidate and snapshot the round judged. A review of another
  // snapshot (the old candidate A) must never become the independent-review pass of candidate B, even
  // when its check number/commit happen to line up. A read-only (skipped-check) human-review round with
  // the same snapshot stays legal: the skipped check still froze that snapshot and the review names it.
  const grading = isPlainObject(review.grading) ? review.grading : null
  const reviewSnapshot = textOf(review.snapshotId) || (grading === null ? '' : textOf(grading.snapshotId))
  const reviewCandidate = textOf(review.candidateId) || (grading === null ? '' : textOf(grading.candidateId))
  const candidateId = textOf(candidate.candidateId)
  const snapshotId = textOf(candidate.snapshotId)
  const checkCommit = textOf(check.commit)
  if (snapshotId === '' || candidateId === '') return null
  // The candidate's own snapshot and the check the round was bound to have to be the same snapshot:
  // a review of another snapshot (the old candidate A) is never independent-review evidence for this
  // candidate, whatever its check number or commit says. No legacy symbolic fixture is exempt.
  if (checkCommit !== '' && snapshotId !== checkCommit) return null
  if (Number.isInteger(review.check) && review.check !== check.n) return null
  if (textOf(review.commit) !== '' && checkCommit !== '' && textOf(review.commit) !== checkCommit) return null
  if (grading !== null) {
    if (Number.isInteger(grading.check) && grading.check !== check.n) return null
    if (textOf(grading.commit) !== '' && checkCommit !== '' && textOf(grading.commit) !== checkCommit) return null
    if (textOf(grading.candidateId) !== '' && textOf(grading.candidateId) !== candidateId) return null
    if (textOf(grading.snapshotId) !== '' && textOf(grading.snapshotId) !== snapshotId) return null
  }
  if (reviewSnapshot !== '' && reviewSnapshot !== snapshotId) return null
  if (reviewCandidate !== '' && reviewCandidate !== candidateId) return null
  if (checkCommit !== '' && reviewSnapshot !== '' && reviewSnapshot !== checkCommit) return null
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
  const entry = {
    kind: 'independent-review',
    // The identity is the one the host verified for this hand-over. It is a name-level record checked
    // against the source that saw the delivery, not a credential; a later slice that needs a stronger
    // independent review has to read this field and add what it requires.
    identitySource: VERIFIED_IDENTITY_SOURCE,
    submissionSha12: textOf(submission.sha12),
    candidateId,
    snapshotId,
    check: check.n,
    commit: textOf(check.commit),
    part: textOf(review.part),
    round: Number.isInteger(review.round) ? review.round : null,
    reviewer,
    reviewPath: textOf(review.resultPath),
    reviewSha12: textOf(review.resultSha12) || textOf(review.resultSha256).slice(0, 12),
    passed: true
  }
  // The strong qualification is judged whenever the trusted facts of this round exist, whatever the
  // risk of the frozen policy: a qualified whole-slice strong review is a fact about this review, and
  // it is what a later risk raise may rely on. Under a low or medium policy it changes nothing for
  // the ordinary acceptance - the name-level entry already counts there - and a round without
  // trusted facts, or one whose facts prove nothing, stays exactly the name-level record it was.
  const policy = deliveryPolicyOf(slice)
  // The binding is what the plugin itself verified for this round (the attempt that received the
  // original, this round's task book, the digest of the received original, the reads the frozen
  // candidate patch and the ledger require); it is written only by the plugin, never by a request,
  // a result file or a review body.
  const verdict = strongReviewQualificationOf({
    slice, review, candidate, check, policy, binding: review.strongVerified
  })
  if (!verdict.ok) return entry
  return { ...entry, ...verdict.fields }
}
