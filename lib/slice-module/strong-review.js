/**
 * Independent criteria of one qualified whole-slice strong review (item 11).
 *
 * Two pure judgements live here and neither one reads disk, asks a host, spends budget, writes a module
 * record or mutates any input:
 *
 * - `strongReviewQualificationOf` decides whether one received review may be recorded as the qualified
 *   whole-slice strong review of the candidate that is frozen now. It keeps the real same-execution
 *   facts (run id, attempt, message) apart from the stable identity of the person, refuses a reviewer
 *   who is any historical participant of design, implementation or repair under another name, task or
 *   role, refuses a partial or stitched round, and requires verifiable actual reads of both sides of
 *   the frozen source, of the declared deletions without text blocks, type changes and required
 *   originals, plus the actual route and effort of that very run. The route verdict only proves that a
 *   read-only duty may run on that route; the strong review additionally requires the host's own
 *   trusted classification of the exact route tuple that really ran to be a strong model, and that the
 *   route the facts claim is the route the ledger attempt of this round really froze.
 * - `strongIndependentReviewOf` is the judge-side reading of a stored evidence entry: an entry only
 *   counts as the strong review of a candidate when it carries the fields the qualification wrote.
 *
 * The facts are never taken from a request, a result file or a name: only the trusted ingest seam
 * writes `review.strong` (stamped with `STRONG_REVIEW_FACTS_SOURCE`), and the route proof is the
 * existing `verifiedExecutionRouteOf` judgement, not a second one.
 *
 * A missing qualification never erases anything: this module only answers whether the strong review
 * exists, so every other blocker of the delivery keeps its own reading.
 */

import { verifiedExecutionRouteOf } from './delivery-route.js'

/** The risk level at which the independent review of a delivery has to be a qualified strong review. */
export const STRONG_REVIEW_RISK = 'high'

/** Marker the trusted ingest seam stamps on the facts it stores; no other writer may set it. */
export const STRONG_REVIEW_FACTS_SOURCE = 'host-strong-review'

/** The only scope a strong review may have: one whole Slice, never an increment. */
export const STRONG_REVIEW_SCOPE = 'whole-slice'

/** The formal review stages; a pre-review, a preview or an unnamed stage is not a formal round. */
export const STRONG_REVIEW_STAGES = Object.freeze(['review', 'recheck'])

/** Value of `qualification` on an evidence entry that really is a strong review. */
export const STRONG_REVIEW_QUALIFICATION = 'strong'

/** Read kinds a strong review has to show; `source` reads carry the `base` or `candidate` side. */
export const STRONG_REVIEW_READ_KINDS = Object.freeze(['source', 'deletion-without-text', 'type-change', 'original'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Whether the frozen policy of a delivery requires a qualified whole-slice strong review.
 *
 * Only the risk level decides here, and that is the criterion every older delivery was frozen under:
 * an ordinary name-level record keeps satisfying a low or medium risk policy exactly as before, and a
 * high-risk policy - the level a risk raise moves to - needs the strong review of the same candidate.
 * The criterion of one whole delivery, which also reads the hard requirement a delivery froze for
 * itself, is `strongReviewRequiredFor`.
 * @param policy - one frozen `deliveryV2.policy` value
 * @returns true when the independent review of this delivery has to be a strong review
 */
export function strongReviewRequiredOf(policy) {
  return isPlainObject(policy) && textOf(policy.risk) === STRONG_REVIEW_RISK
}

/**
 * Whether one delivery requires a qualified whole-slice strong review.
 *
 * Two independent sources decide and neither one can drop the other: the risk level of the frozen
 * policy, and the hard requirement a delivery froze for itself when the trusted formal product path
 * first enabled it. That second source is not a risk label and not a review tier: lowering
 * `policy.risk`, lowering the tier, re-resolving the policy or re-freezing the candidate never removes
 * it, and a delivery record that carries it is never read as "not required".
 * @param options - `{ policy, hardRequirement }`; `hardRequirement` is true when the delivery record
 *   itself carries the frozen hard requirement
 * @returns true when the independent review of this delivery has to be a strong review
 */
export function strongReviewRequiredFor({ policy = null, hardRequirement = false } = {}) {
  if (hardRequirement === true) return true
  return strongReviewRequiredOf(policy)
}

/**
 * The trusted strong-review facts stored on one review record, or null.
 * @param review - one `slice.reviews` entry
 * @returns the facts object, or null when this round carries none the trusted seam wrote
 */
export function strongReviewFactsOf(review) {
  if (!isPlainObject(review) || !isPlainObject(review.strong)) return null
  if (textOf(review.strong.source) !== STRONG_REVIEW_FACTS_SOURCE) return null
  return review.strong
}

/**
 * Every recorded participant of this Slice's design, implementation and repair, by name.
 *
 * The last `activeExecutor` alone is not the participant list: a Slice that was implemented, fixed and
 * re-implemented by three different people keeps all three in its records (the executor marker, the
 * design dispatch, the design record and the delivery attempts), and each of them is somebody the
 * reviewer may not be.
 * @param slice - one Slice record
 * @returns `[{ name, role }]` without duplicates, in record order
 */
export function strongReviewParticipantsOf(slice) {
  const list = []
  const push = (value, role) => {
    const name = textOf(value)
    if (name === '' || list.some((item) => item.name === name)) return
    list.push({ name, role })
  }
  push(slice?.activeExecutor?.name, 'implementer')
  push(slice?.designDispatch?.name, 'designer')
  push(slice?.design?.by, 'designer')
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  for (const attempt of attempts) {
    if (!isPlainObject(attempt)) continue
    const role = textOf(attempt.role)
    if (role !== 'tasker' && role !== 'designer') continue
    const label = role === 'tasker' ? 'implementer' : 'designer'
    push(attempt.name, label)
    push(attempt.executorName, label)
    push(attempt.executor?.name, label)
  }
  return list
}

/**
 * Normalized read facts of one strong review, without the fields a record does not need.
 * @param value - one raw read fact
 * @returns `{ kind, side, path, sha256 }` or null when it names nothing readable
 */
function readFactOf(value) {
  if (!isPlainObject(value)) return null
  const kind = textOf(value.kind)
  const path = textOf(value.path) || textOf(value.relative)
  if (kind === '' || path === '') return null
  return {
    kind,
    side: textOf(value.side),
    path,
    sha256: textOf(value.sha256).toLowerCase()
  }
}

/**
 * Whether one actual read answers one required read.
 *
 * The kind, the side and the path always have to be the same. A required read that names the bytes of
 * the frozen original also demands exactly those bytes; a required read that names no digest (the
 * caller only knows which path has to be read) is answered by a read of that path.
 */
function answersRead(fact, required) {
  if (fact.kind !== required.kind || fact.side !== required.side || fact.path !== required.path) return false
  return required.sha256 === '' || fact.sha256 === required.sha256
}

/**
 * Normalized required reads of one strong review.
 * @param value - raw `requiredReads` list
 * @returns the declared entries, in order; an entry that names neither a kind nor a path is dropped
 */
function requiredReadsOf(value) {
  return (Array.isArray(value) ? value : [])
    .filter(isPlainObject)
    .map((item) => ({
      kind: textOf(item.kind),
      side: textOf(item.side),
      path: textOf(item.path) || textOf(item.relative),
      sha256: textOf(item.sha256).toLowerCase()
    }))
    .filter((fact) => fact.kind !== '' || fact.path !== '')
}

/**
 * The trusted facts of one review hand-over as the plugin stores them, or null.
 *
 * Only the fields this module judges are kept, and the trusted marker is stamped by the plugin: the
 * host answers with facts, the plugin is the only writer of the record, and no request field, result
 * file or review body can set the marker itself.
 * @param answer - what the trusted `deliveryStrongReview` seam returned
 * @param options - `{ at }`; the time the record is written
 * @returns the facts object to store on the review record, or null when the seam answered nothing
 */
export function normalizeStrongReviewFacts(answer, { at = '' } = {}) {
  if (!isPlainObject(answer)) return null
  const run = isPlainObject(answer.run) ? answer.run : null
  const facts = {
    source: STRONG_REVIEW_FACTS_SOURCE,
    at: textOf(at),
    scope: textOf(answer.scope),
    stage: textOf(answer.stage),
    identityRef: textOf(answer.identityRef),
    // A round stitched from several results names its sources; a single result has at most one.
    stitched: answer.stitched === true,
    sources: (Array.isArray(answer.sources) ? answer.sources : []).map(textOf).filter((item) => item !== ''),
    run: run === null ? null : {
      attempt: isPlainObject(run.attempt) ? run.attempt : null,
      execution: isPlainObject(run.execution) ? run.execution : null,
      observations: Array.isArray(run.observations) ? run.observations : [],
      trusted: isPlainObject(run.trusted) ? run.trusted : null,
      selection: isPlainObject(run.selection) ? run.selection : null,
      attempts: Array.isArray(run.attempts) ? run.attempts : null
    },
    participants: (Array.isArray(answer.participants) ? answer.participants : [])
      .filter(isPlainObject)
      .map((item) => ({ name: textOf(item.name), identityRef: textOf(item.identityRef) }))
      .filter((item) => item.name !== '' || item.identityRef !== ''),
    reads: (Array.isArray(answer.reads) ? answer.reads : []).map(readFactOf).filter((fact) => fact !== null),
    requiredReads: requiredReadsOf(answer.requiredReads),
    originals: (Array.isArray(answer.originals) ? answer.originals : [])
      .filter(isPlainObject)
      .map((item) => ({
        role: textOf(item.role),
        path: textOf(item.path) || textOf(item.relative),
        sha256: textOf(item.sha256).toLowerCase()
      }))
      .filter((item) => item.path !== '')
  }
  return facts
}

/** The role and the duty a strong review always runs under. */
const STRONG_REVIEW_ROLE = 'reviewer'
const STRONG_REVIEW_DUTY = 'readonly'

/**
 * The trusted cost class one capability entry carries, or null when the host classified nothing.
 * @param entry - one trusted capability entry
 * @returns `'low'`, `'strong'` or null
 */
function costClassOf(entry) {
  return entry.costClass === 'low' || entry.costClass === 'strong' ? entry.costClass : null
}

/**
 * Whether the host's own trusted classification admits this very run as a strong review.
 *
 * Only the host decides which model is strong and at which effort: this reads the trusted capability
 * snapshot of the same run and never a model name. The exact route tuple that really ran (channel,
 * tool instance, role, duty, provider, model and the actual effort) has to carry an explicit
 * `costClass: 'strong'`; a model the host classifies as low-cost, a model it never classified and an
 * effort it does not classify as strong are all gaps, and a model carrying both classes is a conflict.
 * @param options - `{ run, verdict }`; the trusted facts of this run and its accepted route verdict
 * @returns `{ code, detail }` for the first unmet criterion, or null when the host admits this run
 */
function strongModelProblemOf({ run, verdict }) {
  const trusted = isPlainObject(run.trusted) ? run.trusted : null
  const capabilities = (Array.isArray(trusted?.capabilities) ? trusted.capabilities : []).filter(isPlainObject)
  const instances = (Array.isArray(trusted?.instances) ? trusted.instances : []).filter(isPlainObject)
  const route = isPlainObject(verdict.actualRoute) ? verdict.actualRoute : null
  const channel = textOf(route?.channel) || 'builtin'
  const provider = textOf(route?.provider)
  const model = textOf(route?.model)
  const effort = textOf(verdict.actualEffort)
  const tool = textOf(run.execution?.tool)
  const label = `${provider}/${model}（档位 ${effort === '' ? '无' : effort}）`
  if (channel !== 'builtin' || tool === '' || provider === '' || model === '' || effort === '') {
    return {
      code: 'strong-model-unknown',
      detail: '这次运行没有可核的实际工具实例、实际路由或实际投入档位：没法向宿主核对强模型资格'
    }
  }
  const instance = instances.find((item) => textOf(item.name) === tool && textOf(item.channel) === 'builtin')
  if (instance === undefined || typeof instance.modelSelection !== 'boolean') {
    return {
      code: 'strong-model-unknown',
      detail: `宿主当前可用实例里没有 ${tool} 的受信记录：没法确认这次运行的按次选模型能力`
    }
  }
  // Every classification the host gives this very model, whatever role, duty, tool or effort it names.
  const modelClasses = new Set()
  for (const entry of capabilities) {
    if (textOf(entry.channel) !== 'builtin' || textOf(entry.provider) !== provider || textOf(entry.model) !== model) {
      continue
    }
    const cost = costClassOf(entry)
    if (cost !== null) modelClasses.add(cost)
  }
  if (modelClasses.has('low') && modelClasses.has('strong')) {
    return {
      code: 'strong-model-conflict',
      detail: `模型 ${label} 在宿主受信能力集合里同时有低成本（low）和强模型（strong）两种成本分级：`
        + '分级冲突，不能当作强审资格'
    }
  }
  if (modelClasses.has('low')) {
    return {
      code: 'strong-model-low',
      detail: `模型 ${label} 在宿主受信能力集合里是低成本分级（costClass: 'low'）：低成本模型不能承担整片强审`
    }
  }
  const matching = capabilities.filter((entry) => textOf(entry.channel) === 'builtin'
    && textOf(entry.role) === STRONG_REVIEW_ROLE
    && textOf(entry.duty) === STRONG_REVIEW_DUTY
    && textOf(entry.tool) === tool
    && entry.modelSelection === instance.modelSelection
    && textOf(entry.provider) === provider
    && textOf(entry.model) === model
    && textOf(entry.effort) === effort)
  if (matching.some((entry) => costClassOf(entry) === 'strong')) return null
  if (modelClasses.has('strong')) {
    return {
      code: 'strong-effort-unqualified',
      detail: `宿主只把模型 ${provider}/${model} 的其他档位分级为强模型，本次实际投入档位 ${effort} 没有强模型分级：`
        + '投入达不到强审要求'
    }
  }
  return {
    code: 'strong-model-unknown',
    detail: `宿主受信能力集合没有把 ${label} 分级为强模型（costClass: 'strong'）：未知成本不能获得强审资格`
  }
}

/**
 * Decide whether one received review is the qualified whole-slice strong review of this candidate.
 *
 * `binding` carries what the plugin itself verified for this very round and the seam can never
 * supply: the attempt that really received the original, this round's signed task book, the byte
 * digest of the received original, the reads the frozen candidate patch and the existing ledger
 * require, and the originals the frozen policy requires. A fact that answers a required read only
 * by kind, side and path still has to name the bytes the plugin read from the frozen source.
 * @param options - `{ slice, review, candidate, check, policy, facts, binding }`; `facts` defaults to
 *   the trusted facts stored on the review record
 * @returns `{ ok, problem, gaps, fields }`; `gaps` lists every unmet criterion, `fields` are the
 *   entry fields to record and are null unless every criterion is met
 */
export function strongReviewQualificationOf({ slice, review, candidate, check, policy, facts, binding } = {}) {
  const gaps = []
  const gap = (code, detail) => gaps.push({ code, detail })
  const trusted = isPlainObject(binding) ? binding : {}
  const read = isPlainObject(facts) ? facts : strongReviewFactsOf(review)
  if (read === null) {
    gap('facts-missing', '这一轮没有受信注入的强审事实：不能证明这次审查的稳定身份、真实运行和实际读取')
    return { ok: false, problem: gaps[0].detail, gaps, fields: null }
  }
  if (textOf(read.source) !== STRONG_REVIEW_FACTS_SOURCE) {
    gap('facts-untrusted', '强审事实不是受信注入来源写的，不能当作强审证据')
  }

  // One formal round over the whole Slice. A partial round, a stitched set of results, a pre-review or
  // a role name can never add up to the one whole-slice review this candidate needs.
  const scope = textOf(read.scope) || textOf(review?.scope)
  if (scope !== STRONG_REVIEW_SCOPE) {
    gap('not-whole-slice', `这次审查的范围是「${scope === '' ? '没写' : scope}」，不是整片范围；多个不完整结果不能拼成一次强审`)
  }
  const stage = textOf(read.stage) || textOf(review?.stage)
  if (!STRONG_REVIEW_STAGES.includes(stage)) {
    gap('not-formal-stage', `这次审查的阶段是「${stage === '' ? '没写' : stage}」，不是正式审查轮；预审、预览和角色名都不算`)
  }
  if (read.stitched === true || (Array.isArray(read.sources) && read.sources.length > 1) || review?.partial === true) {
    gap('stitched', '这次审查由多个结果拼成或只覆盖一部分，不能算一次整片强审')
  }

  // The real same-execution record: the existing route judgement proves the run, its actual route and
  // its actual effort. A dispatch, a start permit or a name never stands in for it.
  const run = isPlainObject(read.run) ? read.run : null
  let verdict = null
  if (run === null || !isPlainObject(run.attempt) || !isPlainObject(run.execution) || !isPlainObject(run.trusted)) {
    gap('run-missing', '这次审查没有可核的真实运行记录（尝试、执行身份、实际调用与受信快照）')
  } else {
    verdict = verifiedExecutionRouteOf({
      attempt: run.attempt,
      execution: run.execution,
      observations: run.observations,
      trusted: run.trusted,
      selection: run.selection,
      attempts: run.attempts
    })
    if (verdict.ok !== true) {
      gap('run-unverified', textOf(verdict.problem) || '这次审查的实际路由与档位没有通过受信核对')
    } else {
      const attempt = run.attempt
      if (textOf(attempt.role) !== 'reviewer') {
        gap('run-role', `这次运行登记的角色是「${textOf(attempt.role) || '没写'}」，不是审查者`)
      }
      if (!STRONG_REVIEW_STAGES.includes(textOf(attempt.stage))) {
        gap('run-stage', `这次运行登记的阶段是「${textOf(attempt.stage) || '没写'}」，不是正式审查轮`)
      }
      if ((textOf(attempt.channel) || 'builtin') !== 'builtin') {
        gap('run-channel', '外部通道的审查仍要宿主凭据；本增量只认定正式内置 V2 的强审')
      }
      if (textOf(attempt.sliceId) !== textOf(slice?.id)) {
        gap('run-slice', `这次运行属于「${textOf(attempt.sliceId) || '没写'}」，不是这一片`)
      }
      const part = textOf(review?.part)
      if (textOf(attempt.part) !== '' && part !== '' && textOf(attempt.part) !== part) {
        gap('run-part', `这次运行登记的段是「${textOf(attempt.part)}」，不是这一轮所在的「${part}」`)
      }
      if (Number.isInteger(review?.round) && Number.isInteger(attempt.round) && attempt.round !== review.round) {
        gap('run-round', `这次运行登记的是第 ${attempt.round} 轮，不是这一轮的第 ${review.round} 轮`)
      }
      if (!isPlainObject(verdict.actualRoute) || textOf(verdict.actualEffort) === '') {
        gap('effort-missing', '这次运行没有可核的实际路由或实际投入档位')
      }
      // The host's own trusted classification of this very run decides whether it may answer as a
      // strong review at all: only the exact route tuple that really ran may carry an explicit strong
      // class. A low-cost model, a model the host never classified, an effort it does not classify as
      // strong and a conflicted model are gaps; no model name is ever read here.
      const strongProblem = strongModelProblemOf({ run, verdict })
      if (strongProblem !== null) gap(strongProblem.code, strongProblem.detail)
      // The strong facts have to belong to the attempt that really received this round's original:
      // a run record of another attempt of the same round, or of an earlier round, proves nothing
      // about the hand-over the plugin took back.
      const boundAttemptId = textOf(trusted.attemptId)
      if (boundAttemptId !== '' && textOf(run.attempt.attemptId) !== boundAttemptId) {
        gap('attempt-mismatch', `强审事实登记的尝试是「${textOf(run.attempt.attemptId) || '没写'}」，`
          + `不是本轮实际收下原件的尝试 ${boundAttemptId}`)
      }
    }
  }

  // The stable identity of the reviewer against every historical participant. A new name, a new task
  // or a new role is not a new person, so the comparison is made on the stable reference the trusted
  // seam supplies for every recorded participant; an unknown participant identity stays a gap.
  const identityRef = textOf(read.identityRef)
  const participants = strongReviewParticipantsOf(slice)
  const mapped = new Map()
  for (const item of Array.isArray(read.participants) ? read.participants : []) {
    if (!isPlainObject(item)) continue
    const name = textOf(item.name)
    const ref = textOf(item.identityRef)
    if (name !== '' && ref !== '') mapped.set(name, ref)
  }
  if (participants.length === 0) {
    gap('participants-missing', '这一片没有记下任何设计、实现或修复参与者，不能证明审查者不是他们中的任何一个')
  }
  const unknown = participants.filter((item) => !mapped.has(item.name))
  if (unknown.length > 0) {
    gap('participant-identity-unknown', `这些参与者的稳定身份查不到：${unknown.map((item) => item.name).join('、')}；没法证明审查者不是他们`)
  }
  if (identityRef === '') {
    gap('identity-missing', '这次交件没有可核的稳定身份引用：改名、换作业或换角色都不成为独立人')
  } else if (participants.some((item) => mapped.get(item.name) === identityRef)) {
    gap('not-independent', '审查者的稳定身份和这一片的设计、实现或修复参与者是同一个人；改名重派不成立')
  }
  const reviewerName = textOf(review?.submittedBy?.reviewer)
  if (reviewerName !== '' && participants.some((item) => item.name === reviewerName)) {
    gap('not-independent-name', `审查者「${reviewerName}」就是这一片的参与者本人`)
  }

  // What was really read: both sides of the frozen source, plus every declared deletion without a text
  // block, type change and required original. A read without the declared digest proves nothing.
  const reads = (Array.isArray(read.reads) ? read.reads : []).map(readFactOf).filter((fact) => fact !== null)
  // Which sides the frozen candidate really has is the plugin's own finding: a pure addition has no
  // base side and a pure deletion has no candidate side, and neither may be demanded as if it were
  // there. Without the plugin's list both sides are required, exactly as before.
  const pluginRequired = requiredReadsOf(trusted.requiredReads)
  const needsBase = pluginRequired.length === 0
    || pluginRequired.some((item) => item.kind === 'source' && item.side === 'base')
  const needsCandidate = pluginRequired.length === 0
    || pluginRequired.some((item) => item.kind === 'source' && item.side === 'candidate')
  if (needsBase && !reads.some((fact) => fact.kind === 'source' && fact.side === 'base')) {
    gap('read-base-missing', '没有实际读取冻结源码改前一侧（base）的记录')
  }
  if (needsCandidate && !reads.some((fact) => fact.kind === 'source' && fact.side === 'candidate')) {
    gap('read-candidate-missing', '没有实际读取冻结源码候选一侧（candidate）的记录')
  }
  // The required reads are the union of what the seam declared and what the plugin derived from the
  // frozen candidate patch and the existing ledger itself; a seam that declares nothing cannot make
  // the plugin's own list disappear.
  const requiredReads = [...requiredReadsOf(read.requiredReads), ...requiredReadsOf(trusted.requiredReads)]
  for (const required of requiredReads) {
    if (required.kind === '' || required.path === '') {
      gap('read-required-unnamed', '有一条必需读取没有写明种类或路径，没法核对它有没有真的读')
      continue
    }
    if (reads.some((fact) => answersRead(fact, required))) continue
    gap('read-required-missing', `必需读取 ${required.kind}「${required.path}」没有对应的实际读取记录`)
  }
  const declaredOriginals = (Array.isArray(read.originals) ? read.originals : []).filter(isPlainObject)
  const pluginOriginals = (Array.isArray(trusted.requiredOriginals) ? trusted.requiredOriginals : [])
    .filter(isPlainObject)
  for (const original of [...declaredOriginals, ...pluginOriginals]) {
    if (!isPlainObject(original)) continue
    const path = textOf(original.path) || textOf(original.relative)
    const sha256 = textOf(original.sha256).toLowerCase()
    if (path === '') continue
    if (sha256 === '') {
      gap('original-unverifiable', `必需原件「${path}」没有可核的字节指纹，不能证明读的就是这一份`)
      continue
    }
    // A fact that names the same original with other bytes is a different file, never this one.
    const declared = declaredOriginals.find((item) => (textOf(item.path) || textOf(item.relative)) === path)
    if (declared !== undefined && textOf(declared.sha256).toLowerCase() !== sha256) {
      gap('original-digest-mismatch', `必需原件「${path}」在强审事实里的字节指纹和插件实读的不一致：`
        + '不能证明读的就是这一份')
      continue
    }
    // The plugin names an original by the spelling the ledger uses and, when it resolved one, by the
    // real path as well; both spellings name the same bytes.
    const altPaths = (Array.isArray(original.altPaths) ? original.altPaths : []).map(textOf).filter((item) => item !== '')
    if (reads.some((fact) => fact.kind === 'original' && (fact.path === path || altPaths.includes(fact.path))
      && fact.sha256 === sha256)) continue
    gap('original-unread', `必需原件「${path}」没有对应的实际读取记录`)
  }
  // An original the plugin could not read, or whose real bytes differ from the ones the policy
  // froze, is never a satisfied requirement: the counterexample evidence has to be replayable.
  for (const problem of Array.isArray(trusted.originalProblems) ? trusted.originalProblems : []) {
    if (!isPlainObject(problem)) continue
    gap('original-unreadable', textOf(problem.detail) || '有一条必需原件读不到，或字节和冻结的指纹对不上')
  }
  // What the plugin itself could not bind for this round (task book, attempt, received original).
  for (const item of Array.isArray(trusted.problems) ? trusted.problems : []) {
    if (!isPlainObject(item)) continue
    gap(textOf(item.code) || 'binding-problem', textOf(item.detail) || '插件自核的绑定有一条没有通过')
  }
  // The strong facts have to be the ledger's own record of this round: the attempt that received the
  // original, the host run that attempt recorded and the identity the host verified for the hand-over.
  const ledger = isPlainObject(trusted.attempt) ? trusted.attempt : null
  if (ledger !== null && isPlainObject(run) && isPlainObject(run.attempt) && isPlainObject(run.execution)) {
    const pairs = [
      ['role', '角色'], ['stage', '阶段'], ['session', '会话'], ['sliceId', '片'], ['taskId', '任务']
    ]
    for (const [key, label] of pairs) {
      const want = textOf(ledger[key])
      const got = textOf(run.attempt[key])
      if (want !== '' && got !== want) {
        gap('attempt-ledger-mismatch', `强审事实登记的${label}是「${got || '没写'}」，本轮收下原件的尝试登记的是「${want}」`)
      }
    }
    // The task book the run's attempt was signed with belongs to the same identity. A copy that names
    // another book version than the attempt which received this round's original is not that attempt's
    // run, whatever else it names correctly. A copy that names no book at all is no contradiction, so
    // it is left to the other criteria; only the two sides that both name one are compared.
    const bookPairs = [
      ['taskBookSha12', '任务书正文指纹'],
      ['taskBookFileSha256', '任务书整文件摘要']
    ]
    for (const [key, label] of bookPairs) {
      const want = textOf(ledger[key]).toLowerCase()
      const got = textOf(run.attempt[key]).toLowerCase()
      if (want !== '' && got !== '' && got !== want) {
        gap('attempt-ledger-mismatch', `强审事实登记的${label}是「${got}」，本轮收下原件的尝试登记的是「${want}」`)
      }
    }
    const wantChannel = textOf(ledger.channel) || 'builtin'
    const gotChannel = textOf(run.attempt.channel) || 'builtin'
    if (wantChannel !== gotChannel) {
      gap('attempt-ledger-mismatch', `强审事实登记的通道是「${gotChannel}」，本轮收下原件的尝试登记的是「${wantChannel}」`)
    }
    if (Number.isInteger(ledger.planGeneration) && run.attempt.planGeneration !== ledger.planGeneration) {
      gap('attempt-ledger-mismatch', `强审事实登记的计划代次是第 ${String(run.attempt.planGeneration ?? '没写')} 代，本轮收下原件的尝试登记的是第 ${ledger.planGeneration} 代`)
    }
    const ledgerPart = textOf(ledger.part)
    if (ledgerPart !== '' && textOf(run.attempt.part) !== ledgerPart) {
      gap('attempt-ledger-mismatch', `强审事实登记的段是「${textOf(run.attempt.part) || '没写'}」，本轮收下原件的尝试登记的是「${ledgerPart}」`)
    }
    if (Number.isInteger(ledger.round) && run.attempt.round !== ledger.round) {
      gap('attempt-ledger-mismatch', `强审事实登记的是第 ${String(run.attempt.round ?? '没写')} 轮，本轮收下原件的尝试登记的是第 ${ledger.round} 轮`)
    }
    const ledgerRuns = (Array.isArray(ledger.runs) ? ledger.runs : []).filter(isPlainObject)
    if (ledgerRuns.length === 0) {
      gap('run-unrecorded', '本轮收下原件的尝试没有宿主核定的运行记录：不能证明这次审查真的跑过')
    } else {
      const execution = run.execution
      const same = ledgerRuns.some((item) => textOf(item.runId) === textOf(execution.runId)
        && textOf(item.childId) === textOf(execution.childId)
        && textOf(item.parentSessionId) === textOf(execution.parentSessionId)
        && textOf(item.messageId) === textOf(execution.messageId))
      if (!same) {
        gap('execution-mismatch', '强审事实登记的运行身份（子会话、父会话、运行号或消息）和本轮收下原件的尝试记录的运行对不上：'
          + '不能拿别的运行来冒认这一轮')
      }
    }
    const ledgerTool = textOf(ledger.executionTool)
    if (ledgerTool !== '' && textOf(run.execution.tool) !== ledgerTool) {
      gap('execution-tool-mismatch', `强审事实登记的实际工具实例是「${textOf(run.execution.tool) || '没写'}」，本轮收下原件的尝试记录的是「${ledgerTool}」`)
    }
  }
  // The route the facts claim has to be the route this round was really dispatched on. The ledger
  // attempt that received the original froze its trusted final selection when its permit was issued,
  // so a seam that answers another route, another model or another effort proves nothing about this
  // round. An attempt record without a frozen selection keeps the earlier criteria alone.
  const boundId = textOf(trusted.attemptId)
  const ledgerAttempt = boundId === ''
    ? null
    : ((Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
      .find((item) => isPlainObject(item) && textOf(item.attemptId) === boundId) ?? null)
  const ledgerSelection = isPlainObject(ledgerAttempt?.routeSelection) ? ledgerAttempt.routeSelection : null
  if (ledgerSelection !== null && verdict !== null && verdict.ok === true) {
    const actualRoute = isPlainObject(verdict.actualRoute) ? verdict.actualRoute : {}
    const wantedChannel = textOf(ledgerSelection.channel) || 'builtin'
    const gotChannel = textOf(actualRoute.channel) || 'builtin'
    const wantedEffort = ledgerSelection.effort === null ? '' : textOf(ledgerSelection.effort)
    const gotEffort = textOf(verdict.actualEffort)
    if (wantedChannel !== gotChannel
      || textOf(ledgerSelection.provider) !== textOf(actualRoute.provider)
      || textOf(ledgerSelection.model) !== textOf(actualRoute.model)
      || wantedEffort !== gotEffort) {
      gap('route-ledger-mismatch', `强审事实登记的实际路由是 ${gotChannel} ${textOf(actualRoute.provider)}/${textOf(actualRoute.model)}`
        + `（档位 ${gotEffort === '' ? '无' : gotEffort}），本轮收下原件的尝试 ${boundId} 冻结的路由是 ${wantedChannel} `
        + `${textOf(ledgerSelection.provider)}/${textOf(ledgerSelection.model)}（档位 ${wantedEffort === '' ? '无' : wantedEffort}）：`
        + '不能拿别的路由、别的模型或别的档位来冒认这一轮的强审')
    }
  }
  const submission = isPlainObject(trusted.submission) ? trusted.submission : null
  // Only a binding that models the hand-over is judged on it: the product's own ingest always writes
  // this field, and a caller that does not model it keeps the earlier criteria alone.
  if (Object.hasOwn(trusted, 'submission') && (submission === null || submission.verified !== true)) {
    gap('submission-unverified', '这次交件没有宿主核实的提交身份：强审只认定宿主核实过的交件')
  }
  // The received original is the submission identity: a fact that names it with other bytes is a
  // different file, never this hand-over.
  const received = isPlainObject(trusted.received) ? trusted.received : null
  if (received !== null) {
    const receivedPath = textOf(received.path)
    const receivedSha = textOf(received.sha256).toLowerCase()
    for (const item of declaredOriginals) {
      const path = textOf(item.path) || textOf(item.relative)
      if (path !== receivedPath) continue
      if (textOf(item.sha256).toLowerCase() !== receivedSha) {
        gap('received-digest-mismatch', `强审事实登记的收件原件「${path}」字节指纹和插件实收的字节对不上：不能证明交的就是这一份`)
      }
    }
    for (const fact of reads) {
      if (fact.kind !== 'original' || fact.path !== receivedPath) continue
      if (fact.sha256 !== receivedSha) {
        gap('received-digest-mismatch', `强审事实里收件原件「${receivedPath}」的读取指纹和插件实收的字节对不上：不能证明读的就是这一份`)
      }
    }
  }
  // A task book the facts name has to be this round's signed book; a foreign book never becomes the
  // issuance of this round.
  const book = isPlainObject(trusted.book) ? trusted.book : null
  if (book !== null) {
    const bookPath = textOf(book.path)
    const bookSha256 = textOf(book.sha256).toLowerCase()
    for (const item of declaredOriginals) {
      if (textOf(item.role) !== 'task-book') continue
      const path = textOf(item.path) || textOf(item.relative)
      if (path === bookPath && textOf(item.sha256).toLowerCase() === bookSha256) continue
      gap('book-foreign', `强审事实登记的任务书「${path || '没写'}」不是本轮签发的那一份：`
        + '不能把别的任务书当成本轮强审的依据')
    }
  }

  if (gaps.length > 0) {
    return { ok: false, problem: gaps.map((item) => item.detail).join('；'), gaps, fields: null }
  }
  return {
    ok: true,
    problem: '',
    gaps: [],
    fields: {
      qualification: STRONG_REVIEW_QUALIFICATION,
      strongScope: STRONG_REVIEW_SCOPE,
      identityRef,
      executorRef: textOf(verdict.executorRef),
      runRef: textOf(run.execution.runId),
      runId: textOf(run.execution.runId),
      attemptId: textOf(run.attempt.attemptId),
      actualRoute: verdict.actualRoute,
      actualEffort: textOf(verdict.actualEffort),
      participantNames: participants.map((item) => item.name),
      participantRefs: [...new Set(participants.map((item) => mapped.get(item.name)).filter((ref) => ref !== undefined))],
      ...(textOf(trusted.attemptId) === '' ? {} : { boundAttemptId: textOf(trusted.attemptId) }),
      ...(book === null || textOf(book.sha256) === '' ? {} : { bookSha256: textOf(book.sha256).toLowerCase() }),
      // The frozen required reads the plugin itself derived for this candidate go onto the entry, so the
      // judge side reads exactly the sides the write side verified: a pure addition has no base side and
      // a pure deletion has no candidate side, and neither may be demanded as if it were there.
      ...(Array.isArray(trusted.requiredReads) && trusted.requiredReads.length > 0
        ? { frozenRequiredReads: requiredReadsOf(trusted.requiredReads) }
        : {}),
      reads
    }
  }
}

/**
 * Whether one stored evidence entry really is the strong review of one candidate.
 *
 * The judge side reads only what the qualification wrote: an ordinary name-level record, a stitched
 * round or an entry whose run, identity, route, effort or read facts are missing never counts.
 *
 * Which sides of the frozen source an entry has to show is the write side's own finding, carried on the
 * entry as `frozenRequiredReads`: a pure addition has no base side and a pure deletion has no candidate
 * side, so demanding both would lock a legitimate entry out for ever. An entry that carries no such
 * list proves nothing about which sides the frozen candidate really has, so it keeps having to show
 * both - a missing or incomplete entry never passes.
 * @param entry - one `deliveryV2.evidence` entry
 * @param candidateId - the candidate the evidence has to name, or null to accept any
 * @returns true when the entry proves a qualified whole-slice strong review of that candidate
 */
export function strongIndependentReviewOf(entry, candidateId) {
  if (!isPlainObject(entry)) return false
  if (textOf(entry.qualification) !== STRONG_REVIEW_QUALIFICATION) return false
  if (textOf(entry.strongScope) !== STRONG_REVIEW_SCOPE) return false
  if (textOf(entry.identityRef) === '' || textOf(entry.executorRef) === ''
    || textOf(entry.runRef) === '' || textOf(entry.attemptId) === '') return false
  if (!isPlainObject(entry.actualRoute) || textOf(entry.actualEffort) === '') return false
  const reads = (Array.isArray(entry.reads) ? entry.reads : []).map(readFactOf).filter((fact) => fact !== null)
  const frozen = Array.isArray(entry.frozenRequiredReads) ? requiredReadsOf(entry.frozenRequiredReads) : []
  if (frozen.length === 0) {
    if (!reads.some((fact) => fact.kind === 'source' && fact.side === 'base')) return false
    if (!reads.some((fact) => fact.kind === 'source' && fact.side === 'candidate')) return false
  } else {
    // Every read the plugin itself required of this candidate has to be answered by this entry, with the
    // very bytes the plugin read from the frozen source.
    for (const required of frozen) {
      if (required.kind === '' || required.path === '') return false
      if (!reads.some((fact) => answersRead(fact, required))) return false
    }
  }
  const refs = (Array.isArray(entry.participantRefs) ? entry.participantRefs : []).map(textOf)
  if (refs.includes(textOf(entry.identityRef))) return false
  if (candidateId !== null && textOf(entry.candidateId) !== candidateId) return false
  return true
}

/**
 * The read facts a strong review of one decoded patch has to show, computed from patch sections only.
 *
 * The caller supplies the decoded sections of the frozen patch (`decodedPatchSectionsOf`); nothing
 * here reads a file. Every reliable section needs its base side and its candidate side read, a
 * deletion that carries no text block needs its own explicit read, a type change needs its own
 * explicit read, and a section whose identity could not be parsed needs the raw header read instead
 * of being silently dropped.
 * @param sections - decoded patch sections `{ from, to, path, status, reliable, text }`
 * @returns `[{ kind, side, path, sha256 }]` without duplicates; `sha256` is empty because only the
 *   caller knows the bytes of the frozen originals
 */
export function strongReviewRequiredReadsOf(sections) {
  const list = []
  const seen = new Set()
  const push = (kind, side, path) => {
    const value = textOf(path)
    if (value === '') return
    const key = [kind, side, value].join('\u0000')
    if (seen.has(key)) return
    seen.add(key)
    list.push({ kind, side, path: value, sha256: '' })
  }
  for (const section of Array.isArray(sections) ? sections : []) {
    if (!isPlainObject(section)) continue
    const from = textOf(section.from)
    const to = textOf(section.to)
    const status = textOf(section.status)
    const text = typeof section.text === 'string' ? section.text : ''
    if (section.reliable !== true) {
      push('source', 'base', from || textOf(section.path))
      push('source', 'candidate', to || textOf(section.path))
      push('deletion-without-text', '', textOf(section.path))
      continue
    }
    if (status !== 'A') push('source', 'base', from)
    if (status !== 'D') push('source', 'candidate', to)
    const hasHunk = text.includes('\n@@') || text.startsWith('@@')
    const hasModeChange = /\n(old|new) mode \d+/.test(text) || text.includes('typechange')
    if (status === 'D' && !hasHunk) push('deletion-without-text', '', from)
    if (hasModeChange) push('type-change', '', to || from)
  }
  return list
}

/**
 * The originals a frozen policy requires a strong review to have really read.
 *
 * The product's own policy carries no such list today; the field is the reserved interface the
 * integrator uses to make content-level evidence - the replayable counterexample originals of
 * cross-frame ownership, the last GPU consumer, layout alignment and release order - a requirement
 * of the strong review instead of a sentence in a report. Nothing here reads a file: the caller
 * verifies the bytes and hands the verified digests to the qualification.
 * @param policy - one frozen `deliveryV2.policy` value
 * @returns `[{ role, path, sha256 }]` in declaration order; entries without a path are dropped
 */
export function strongReviewRequiredOriginalsOf(policy) {
  const declared = isPlainObject(policy?.requirements) && Array.isArray(policy.requirements.originals)
    ? policy.requirements.originals
    : []
  return declared
    .filter(isPlainObject)
    .map((item) => ({
      role: textOf(item.role),
      path: textOf(item.path) || textOf(item.relative),
      sha256: textOf(item.sha256).toLowerCase()
    }))
    .filter((item) => item.path !== '')
}
