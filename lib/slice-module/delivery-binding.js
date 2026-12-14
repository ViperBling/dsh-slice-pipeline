/**
 * Host binding and receipt attribution of the built-in subagent delivery protocol.
 *
 * A delivery attempt is registered by the Lead, but only the host really saw the child it published
 * and the task input that child claimed. This module turns those observations into three answers:
 * which registered attempt one host run belongs to, whether a receipt may be taken for an attempt,
 * and what the host can prove about the real start of that attempt.
 *
 * Everything here is a pure function: no disk read, no notification, no module write. The caller
 * prepares the verified inputs (the host's start and claim records, the host-provided identity of the
 * message the child accepted, a receipt whose bytes the caller may read after attribution) and records
 * the decision itself. A guess is never made here: no evidence, a mismatched parent session, a missing
 * message identity, a claim that does not name the attempt, a registration from another Slice or plan,
 * or a run that already belongs to another attempt all answer "not bound" / "unknown" with a sentence
 * that says why. A message text that quotes the attempt number, task book path and fingerprint proves
 * only what it says: a follow-up message can copy them verbatim, so the binding also needs the host's
 * own identity of the accepted message and the original destination the registration generated - the
 * destination is what carries the Slice and the plan generation, and the run is recorded under that
 * registration's scope, never under the scope of the query that happens to ask about it. A negative
 * answer is only ever the host's explicit proof about this attempt - a missing text, a shorter claim or
 * another task book version never becomes "it did not start".
 */

import { pathKey, toSlash } from './fs-utils.js'
import {
  EXTERNAL_CHANNEL, externalDispatchOf, externalPublishOf, externalRunOf
} from './delivery-external.js'

/** The one marker a dispatch message carries so a claim names the attempt it was sent for. */
const ATTEMPT_MARKER = /尝试编号\s*[:：]\s*(A\d{2,})/g

/** Characters that would make a token a fragment of a longer path or hash instead of the token itself. */
const TOKEN_EDGE = /[A-Za-z0-9_\-./\\~#$%&@+]/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** One unbound answer: no attempt is named, and the reason says why. */
function unbound(reason) {
  return { attemptId: null, reason, run: null }
}

/** The attempts list a caller handed in, without trusting its shape. */
function attemptsOf(value) {
  return Array.isArray(value) ? value.filter(isPlainObject) : []
}

/** The attempt one id names, or null. */
function attemptOf(attempts, attemptId) {
  const wanted = textOf(attemptId)
  if (wanted === '') return null
  return attempts.find((attempt) => textOf(attempt?.attemptId) === wanted) ?? null
}

/** The host run one attempt already records, or null when it records none. */
function runOf(attempt) {
  const run = isPlainObject(attempt?.hostStart) ? attempt.hostStart : null
  if (run === null) return null
  return {
    parentSessionId: textOf(run.parentSessionId),
    childId: textOf(run.childId),
    runId: textOf(run.runId),
    messageId: textOf(run.messageId),
    sliceId: textOf(run.sliceId),
    planGeneration: Number.isInteger(run.planGeneration) ? run.planGeneration : null
  }
}

/**
 * The Slice and plan generation one attempt was registered under, or null when the record lost them.
 *
 * This is the identity fixed when the dispatch was booked, and it never comes from the query: an
 * observation of a run carries no Slice or generation of its own, so the registration is the only
 * place that can say which A01 a run belongs to.
 * @param attempt - one attempt record
 * @returns `{ sliceId, planGeneration }`, or null
 */
function registeredScopeOf(attempt) {
  if (!isPlainObject(attempt)) return null
  const sliceId = textOf(attempt.sliceId)
  const generation = Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null
  if (sliceId === '' || generation === null) return null
  return { sliceId, planGeneration: generation }
}

/**
 * Whether one recorded run is complete and in the Slice and plan the caller asks about.
 *
 * Attempt numbers restart with every Slice and every plan, so "run 3 ran attempt A01" is only
 * meaningful together with the Slice and the plan generation it was recorded under. A query scope has
 * to be answered by both fields of the run: a run that lost its scope is not evidence for any plan.
 * @param run - one recorded host run, or null
 * @param scope - `{ sliceId, planGeneration }`, or null when the caller has no query scope
 * @returns true when the run may be used for this query
 */
function runInScope(run, scope) {
  if (run === null || run.runId === '') return false
  if (run.parentSessionId === '' || run.childId === '') return false
  // The accepted message and the registration scope are part of the identity: a run that lost them can
  // never say which dispatch it was, so it is not evidence for any plan.
  if (run.messageId === '') return false
  if (run.sliceId === '' || run.planGeneration === null) return false
  const wanted = isPlainObject(scope) ? scope : null
  if (wanted === null) return true
  const sliceId = textOf(wanted.sliceId)
  const generation = Number.isInteger(wanted.planGeneration) ? wanted.planGeneration : null
  if (sliceId !== '' && run.sliceId !== sliceId) return false
  if (generation !== null && run.planGeneration !== generation) return false
  return true
}

/**
 * Whether one attempt already carries a trusted start.
 *
 * A start proven once is never re-judged by a later answer that cannot read the host, so this stays
 * true for a complete recorded host run. A status, a spent reservation or a bare timestamp is not the
 * host run: those keep the money where it already is, but they can never prove a start on their own.
 * @param attempt - one attempt record
 * @param scope - `{ sliceId, planGeneration }` of the plan being asked about, or null
 * @returns true when this attempt is known to have started
 */
export function hasTrustedStart(attempt, scope = null) {
  if (!isPlainObject(attempt)) return false
  // The channel decides which evidence may prove a start: an external attempt is proven only by the
  // run the external runner itself reported, and that run never proves a built-in attempt. A record
  // that says `external` but lost its dispatch is a broken record, not an invitation to fall back to
  // the built-in run shape: mixing the two channels would let one channel's evidence answer for the
  // other.
  if (textOf(attempt.channel) === EXTERNAL_CHANNEL) return externalRunInScope(attempt, scope)
  return runInScope(runOf(attempt), scope)
}

/**
 * Whether one recorded external run is complete and in the Slice and plan the caller asks about.
 *
 * The external runner names no child session: its identity is the dispatch the plugin registered and
 * the job it published. Both have to be present, and the run's dispatch must be the one the attempt
 * froze at registration; a run of another dispatch never answers for this attempt.
 * @param attempt - one attempt record
 * @param scope - `{ sliceId, planGeneration }` of the plan being asked about, or null
 * @returns true when this attempt is known to have executed
 */
function externalRunInScope(attempt, scope = null) {
  const run = externalRunOf(attempt)
  if (run === null) return false
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null || run.dispatchId !== dispatch.dispatchId) return false
  const registered = registeredScopeOf(attempt)
  if (registered === null) return false
  const wanted = isPlainObject(scope) ? scope : null
  if (wanted === null) return true
  const sliceId = textOf(wanted.sliceId)
  const generation = Number.isInteger(wanted.planGeneration) ? wanted.planGeneration : null
  if (sliceId !== '' && registered.sliceId !== sliceId) return false
  if (generation !== null && registered.planGeneration !== generation) return false
  return true
}

/**
 * Whether one external attempt already carries a publication record, the second half of its evidence.
 * @param attempt - one attempt record
 * @returns true when the host recorded that it published this attempt's original
 */
export function hasTrustedPublish(attempt) {
  return isPlainObject(attempt) && textOf(attempt.channel) === 'external'
    && externalPublishOf(attempt) !== null
}

/**
 * One host run as the records and the host seam carry it, or null when it cannot be identified.
 *
 * A run is only usable as evidence when the host named the child session, its parent session and the
 * run itself. The accepted message, the Slice and the plan generation are optional here: the caller
 * fills in the registration scope, and the message identity is checked where a claim has to match it.
 * `observedAt` is the host's own time for that run, never the time the action call happened to run.
 * @param value - one run record
 * @returns the normalized run, or null
 */
export function hostRunOf(value) {
  if (!isPlainObject(value)) return null
  const childId = textOf(value.childId)
  const runId = textOf(value.runId)
  const parentSessionId = textOf(value.parentSessionId)
  if (childId === '' || runId === '' || parentSessionId === '') return null
  return {
    parentSessionId,
    childId,
    runId,
    messageId: textOf(value.messageId),
    sliceId: textOf(value.sliceId),
    planGeneration: Number.isInteger(value.planGeneration) ? value.planGeneration : null,
    observedAt: textOf(value.observedAt) || textOf(value.at)
  }
}

/**
 * Why one attempt cannot take part in the query's Slice and plan, or null when it can.
 * @param attempt - one attempt record
 * @param scope - `{ sliceId, planGeneration }`, or null
 * @returns a Chinese sentence, or null
 */
function scopeProblemOf(attempt, scope) {
  const registered = registeredScopeOf(attempt)
  const shown = textOf(attempt?.attemptId)
  if (registered === null) {
    return `尝试 ${shown || '（没有编号）'} 的登记记录没有片或计划代次，不能把一次运行归到它名下`
  }
  const wanted = isPlainObject(scope) ? scope : null
  if (wanted === null) return null
  const sliceId = textOf(wanted.sliceId)
  const generation = Number.isInteger(wanted.planGeneration) ? wanted.planGeneration : null
  if (sliceId !== '' && registered.sliceId !== sliceId) {
    return `这次派发指向的尝试 ${shown} 登记在 ${registered.sliceId}，不是现在这一片；不同片的同号不能互相结账`
  }
  if (generation !== null && registered.planGeneration !== generation) {
    return `这次派发指向的尝试 ${shown} 登记在第 ${registered.planGeneration} 代计划，不是现在这一代；`
      + '重新计划后同号的尝试不能借用旧账'
  }
  return null
}

/** The run the host published for one child start, or null when it cannot be identified exactly. */
function startRecordOf(pending) {
  if (!isPlainObject(pending)) return null
  const childId = textOf(pending.childId) || textOf(pending.id) || textOf(pending.sessionId)
  if (childId === '') return null
  return {
    childId,
    parentSessionId: textOf(pending.parentSessionId) || textOf(pending.parent),
    runId: textOf(pending.runId),
    messageId: textOf(pending.messageId) || textOf(pending.acceptedMessageId),
    source: textOf(pending.source),
    observedAt: textOf(pending.observedAt) || textOf(pending.at)
  }
}

/**
 * The task input a child claimed, as the host observed it.
 *
 * The structured fields are optional: a test seam may hand them in, and the real witness only has the
 * message text. Either way the claim names at most the child, the text and any pair the host supplied.
 */
function claimRecordOf(claim) {
  if (!isPlainObject(claim)) return null
  const childId = textOf(claim.childId) || textOf(claim.id) || textOf(claim.sessionId)
  if (childId === '') return null
  return {
    childId,
    attemptId: textOf(claim.attemptId),
    text: textOf(claim.text) || textOf(claim.message),
    taskBookPath: textOf(claim.taskBookPath),
    taskBookSha12: textOf(claim.taskBookSha12).toLowerCase(),
    artifactPath: textOf(claim.artifactPath),
    messageId: textOf(claim.messageId),
    source: textOf(claim.source)
  }
}

/** Every distinct attempt marker a task input spells out. */
function attemptMarkersOf(text) {
  const matches = [...String(text ?? '').matchAll(ATTEMPT_MARKER)].map((match) => match[1])
  return [...new Set(matches)]
}

/**
 * Whether a text carries one token as a token of its own, not as a fragment of a longer path or hash.
 * @param text - the claimed task input
 * @param token - the exact path or fingerprint to look for
 * @returns true when one occurrence is delimited on both sides
 */
function carriesToken(text, token) {
  if (text === '' || token === '') return false
  let from = 0
  for (;;) {
    const index = text.indexOf(token, from)
    if (index < 0) return false
    const before = index === 0 ? '' : text[index - 1]
    const after = index + token.length >= text.length ? '' : text[index + token.length]
    if (!TOKEN_EDGE.test(before) && !TOKEN_EDGE.test(after)) return true
    from = index + 1
  }
}

/** Whether two paths name the same file, without throwing on a path that cannot be resolved. */
function samePath(left, right) {
  try {
    return pathKey(left) === pathKey(right)
  } catch {
    return false
  }
}

/** Whether a text carries one fingerprint as a token of its own, ignoring the case of hex digits. */
function carriesFingerprint(text, sha12) {
  const wanted = textOf(sha12).toLowerCase()
  if (wanted === '') return false
  return carriesToken(String(text ?? '').toLowerCase(), wanted)
}

/**
 * Why one claimed task input does not name one registered attempt, or an empty string when it does.
 *
 * The dispatch instruction has to name the attempt number the server generated, the exact task book
 * path and its fingerprint, and the original destination the registration generated. The destination
 * is what fixes the Slice and the plan generation: it is unique per registration, so the same host
 * observation can never start a later attempt that happens to reuse the number. A message that merely
 * looks alike, quotes an older book, copies a wrong fingerprint, or names a path or hash out of another
 * file proves nothing. A structured claim counts only when it spells the whole identity out, so a host
 * helper cannot make half a dispatch look complete.
 */
function claimIdentityProblem(claim, attempt) {
  const attemptId = textOf(attempt?.attemptId)
  if (attemptId === '') return '记录里的尝试没有编号，已经损坏'
  const path = textOf(attempt?.taskBookPath)
  const sha12 = textOf(attempt?.taskBookSha12).toLowerCase()
  const artifactPath = textOf(attempt?.artifactPath)
  if (path === '' || sha12 === '' || artifactPath === '') {
    return `尝试 ${attemptId} 的登记记录没有完整的任务书路径、指纹或原件目的地，不能核对这次派发`
  }
  if (claim.attemptId !== '' && claim.attemptId !== attemptId) {
    return `任务输入写的是尝试 ${claim.attemptId}，不是 ${attemptId}`
  }
  if (claim.taskBookPath !== '' || claim.taskBookSha12 !== '' || claim.artifactPath !== '') {
    if (claim.taskBookPath === '' || claim.taskBookSha12 === '' || claim.artifactPath === '') {
      return '任务输入只写了半份任务书或原件身份，不能当成完整的派发指令'
    }
    if (!samePath(claim.taskBookPath, path)) return '任务输入里的任务书路径和登记的不一致'
    if (claim.taskBookSha12.toLowerCase() !== sha12) return '任务输入里的任务书指纹和登记的不一致'
    if (!samePath(claim.artifactPath, artifactPath)) return '任务输入里的原件目的地和登记的不一致'
    return ''
  }
  const markers = attemptMarkersOf(claim.text)
  if (markers.length === 0) return '任务输入没有写这次派发的尝试编号'
  if (markers.length > 1) return '任务输入里写了不止一个尝试编号，分不清这是哪一次派发'
  if (markers[0] !== attemptId) return `任务输入的尝试编号 ${markers[0]} 和 ${attemptId} 对不上`
  if (!carriesToken(claim.text, path) && !carriesToken(claim.text, toSlash(path))) {
    return '任务输入没有写登记的任务书路径'
  }
  if (!carriesFingerprint(claim.text, sha12)) return '任务输入的指纹和登记的任务书指纹对不上'
  if (!carriesToken(claim.text, artifactPath) && !carriesToken(claim.text, toSlash(artifactPath))) {
    return `任务输入没有写登记的原件目的地（${artifactPath}），这个路径固定了这一片和计划代次`
  }
  return ''
}

/**
 * Whether one dispatch instruction carries a registration-specific marker of one attempt.
 *
 * This is a routing signal, never an authorization: the attempt number, the task book path and the
 * fingerprint are also written in ordinary conversation (a reviewer may be asked to read the same task
 * book), so only the original destination - a path the registration generated and the task book never
 * contains - or an attempt number together with the task book identity make an instruction look like a
 * controlled dispatch. Both are checked as whole tokens, never as fragments of a longer path or hash.
 * @param text - the dispatch instruction text
 * @param attempt - one registered attempt record
 * @returns true when the instruction names this registration specifically
 */
function dispatchMarkerOf(text, attempt) {
  const raw = String(text ?? '')
  if (raw === '') return false
  const artifactPath = textOf(attempt?.artifactPath)
  if (artifactPath !== '' && (carriesToken(raw, artifactPath) || carriesToken(raw, toSlash(artifactPath)))) {
    return true
  }
  const markers = attemptMarkersOf(raw)
  if (!markers.includes(textOf(attempt?.attemptId))) return false
  const path = textOf(attempt?.taskBookPath)
  if (path !== '' && (carriesToken(raw, path) || carriesToken(raw, toSlash(path)))) return true
  return carriesFingerprint(raw, textOf(attempt?.taskBookSha12))
}

/**
 * Which registered attempt one dispatch instruction really names, as the host entry decides.
 *
 * The host uses this before it lets a dispatch reach the original subagent tool: it routes a call to
 * one registered attempt, refuses a call that clearly names a registration but does not carry its whole
 * identity, and leaves an ordinary call alone. The four identifying items (attempt number, task book
 * path, fingerprint, the destination the registration generated) are judged by the same
 * `claimIdentityProblem` the later start binding uses, so the entry and the evidence share one rule.
 * A call whose text merely mentions an attempt number is `ordinary`: the words are not a credential.
 * @param input - `{ attempts, text, session, scope }`; `attempts` are the `deliveryV2.attempts` records of
 *   one Slice, `session` is the registered session the host saw (an empty string skips the session rule),
 *   `scope` is `{ sliceId, planGeneration }` of the record being asked about
 * @returns `{ state, attemptId, attempt, reason }` with `state` one of `'matched'` (exactly one
 *   registration is named completely), `'ambiguous'` (several are), `'incomplete'` (the text names a
 *   registration but misses or contradicts part of its identity) or `'ordinary'` (no registration-named
 *   marker at all)
 */
export function dispatchInputOf({ attempts, text, session = '', scope = null } = {}) {
  const list = attemptsOf(attempts)
  const claim = claimRecordOf({ childId: 'dispatch-instruction', text: String(text ?? '') })
  const wantedSession = textOf(session)
  const shaped = []
  const eligible = []
  for (const attempt of list) {
    const attemptId = textOf(attempt?.attemptId)
    if (attemptId === '') continue
    if (dispatchMarkerOf(claim.text, attempt)) shaped.push(attemptId)
    if (claimIdentityProblem(claim, attempt) !== '') continue
    if (scopeProblemOf(attempt, scope) !== null) continue
    if (wantedSession !== '' && textOf(attempt?.session) !== wantedSession) continue
    eligible.push(attempt)
  }
  if (eligible.length === 1) {
    const chosen = eligible[0]
    return {
      state: 'matched',
      attemptId: textOf(chosen.attemptId),
      attempt: chosen,
      reason: `任务输入写齐了尝试 ${textOf(chosen.attemptId)} 的编号、任务书路径、指纹和登记的原件目的地`
    }
  }
  if (eligible.length > 1) {
    return {
      state: 'ambiguous',
      attemptId: '',
      attempt: null,
      reason: `任务输入同时完整匹配到多个已登记尝试（${eligible.map((item) => textOf(item.attemptId)).join('、')}），分不清这次派发属于哪一个`
    }
  }
  if (shaped.length > 0) {
    return {
      state: 'incomplete',
      attemptId: shaped[0],
      attempt: null,
      reason: `任务输入像是在派发尝试 ${shaped[0]}，但没有写齐或写对了它的编号、任务书路径、指纹和原件目的地；`
        + '受控派发必须四样都对上，少一样就不能交给子智能体'
    }
  }
  return { state: 'ordinary', attemptId: '', attempt: null, reason: '' }
}

/**
 * Match one host-published child run against the registered attempts.
 *
 * A binding needs all of: the host named the child session, its parent session and the run itself; the
 * host also named the very message it accepted for this dispatch, and the same child claimed exactly
 * that message; the claim spells this attempt number, the exact task book path and fingerprint, and the
 * original destination the registration generated; the attempt was registered under the queried Slice
 * and plan; the parent session is the one that registered it; and the run does not already belong to
 * another attempt. A run that is already recorded on one attempt can never be bound to a second one, so
 * a real execution cannot be charged twice, and an older run never migrates to a later attempt after a
 * re-dispatch or a plan restart.
 * @param input - `{ attempts, pending, claim, scope }`; `attempts` are the `deliveryV2.attempts`
 *   records, `pending` is the host's start record
 *   (`{ childId, parentSessionId, runId, messageId, source }`), `claim` is the task input the child
 *   took (`{ childId, messageId, source, text?, attemptId?, taskBookPath?, taskBookSha12? }`), and
 *   `scope` is `{ sliceId, planGeneration }` of the plan being asked about
 * @returns `{ attemptId, reason, run }` with a real attempt id and the host run when the start is bound,
 *   or `{ attemptId: null, reason, run: null }` when it is not
 */
export function startBindingOf({ attempts, pending, claim, scope } = {}) {
  const list = attemptsOf(attempts)
  const start = startRecordOf(pending)
  if (start === null) return unbound('宿主没有给出这次启动的子会话，不能把它对到任何已登记尝试')
  if (start.runId === '') {
    return unbound('宿主没有给出这次启动的运行号（runId），一次运行没有固定身份，不能算作某个尝试的启动')
  }
  if (start.source !== 'host') {
    return unbound('这次启动不是可信的宿主来源给出的（缺少宿主的运行记录），不能据此记录一次启动')
  }
  if (start.messageId === '') {
    return unbound('宿主没有给出这次派发被接受的消息身份（messageId）；拿不出这条消息身份时保持未知，'
      + '不能只凭任务输入里写齐了编号、路径和指纹就认定它是本次派发的初始消息')
  }
  if (start.parentSessionId === '') return unbound('宿主没有给出这次启动的父会话，无法确认它就是登记时的会话')
  const input = claimRecordOf(claim)
  if (input === null) return unbound('没有读到子会话领取的任务输入，不能按任务书把这次启动对上尝试')
  if (input.childId !== start.childId) {
    return unbound('领取任务输入的不是刚启动的那个子会话，不能把两段观察拼成一次绑定')
  }
  if (input.source !== 'host') {
    return unbound('这次任务输入不是可信的宿主来源给出的（缺少宿主的领取记录），不能据此记录一次启动')
  }
  if (input.messageId === '' || input.messageId !== start.messageId) {
    return unbound('领取的消息和宿主为这次派发接受的消息对不上（消息身份不同或缺失）；'
      + '任务输入里写齐编号、路径和指纹也可能只是引用了同样的三项，不能当成初始派发')
  }
  const candidates = list.map((attempt) => ({
    attempt,
    problem: claimIdentityProblem(input, attempt),
    scopeProblem: scopeProblemOf(attempt, scope)
  }))
  const eligible = candidates.filter((entry) => entry.problem === '' && entry.scopeProblem === null)
  if (eligible.length === 0) {
    // The reason names the one attempt the text points at, so an operator can tell a wrong fingerprint
    // from an observation of another plan; several markers mean the text cannot name one attempt.
    const markers = attemptMarkersOf(input.text)
    const named = markers.length === 1
      ? candidates.filter((entry) => textOf(entry.attempt?.attemptId) === markers[0])
      : []
    const single = named.length === 1 ? named[0] : null
    const reason = single === null
      ? '任务输入没有写明这次派发的尝试编号、任务书路径、指纹和原件目的地，或写的和已登记的不一致；'
        + '只有名称或文字相近不能当成这次启动'
      : (single.scopeProblem ?? (single.problem !== '' ? single.problem : '任务输入没有对上一个已登记尝试'))
    return unbound(`这次启动不能绑定到任何已登记尝试：${reason}`)
  }
  if (eligible.length > 1) {
    const ids = eligible.map((entry) => textOf(entry.attempt?.attemptId)).join('、')
    return unbound(`任务输入同时匹配到多个已登记尝试（${ids}），分不清这次启动属于哪一个`)
  }
  const chosen = eligible[0].attempt
  const attemptId = textOf(chosen.attemptId)
  const registered = registeredScopeOf(chosen)
  if (registered === null) return unbound('匹配到的尝试没有片或计划代次，记录已经损坏，先核对 module.json')
  if (textOf(chosen.session) !== start.parentSessionId) {
    return unbound(`父会话不是登记这次尝试的会话（登记时是 ${textOf(chosen.session) || '没记下'}），不能绑定`)
  }
  const owner = list.find((attempt) => textOf(attempt?.attemptId) !== attemptId
    && textOf(runOf(attempt)?.runId) === start.runId)
  if (owner !== undefined) {
    return unbound(`这次运行已经记在尝试 ${textOf(owner.attemptId)} 上，一次真实运行不能算到两个尝试上`)
  }
  const recorded = runOf(chosen)
  if (recorded !== null && recorded.runId !== '' && recorded.runId !== start.runId) {
    return unbound(`尝试 ${attemptId} 已经记录了另一次启动（运行 ${recorded.runId}），`
      + '一次尝试只认第一次可核实的启动')
  }
  return {
    attemptId,
    run: {
      parentSessionId: start.parentSessionId,
      childId: start.childId,
      runId: start.runId,
      messageId: start.messageId,
      // Fixed at registration, never taken from the query asking about it.
      sliceId: registered.sliceId,
      planGeneration: registered.planGeneration,
      observedAt: start.observedAt
    },
    reason: `任务输入写明的尝试编号、任务书路径、指纹和原件目的地唯一匹配尝试 ${attemptId}，`
      + '消息身份也对得上，父会话就是登记时的会话，这次运行可以绑定'
  }
}

/**
 * Decide whether one verified receipt belongs to one registered attempt.
 *
 * The bytes only prove which file came back; the identity fields of the receipt prove which dispatch
 * answered. An explicit attempt number that names another attempt, or a file outside the destination
 * the server registered for this attempt, is a contradiction and is refused. A receipt that answers
 * another task book version, policy or plan generation is a matter of another version: it may be kept
 * as history of this attempt number, never taken as its result.
 * @param input - `{ attempt, receipt, artifactPath }`; `receipt` is the identity fields the child wrote
 *   (`{ attemptId?, taskBookSha12?, policyId?, planGeneration?, artifactPath? }`), `artifactPath` is the
 *   verified absolute path of the bytes that were really read
 * @returns `{ ok, problem, historyOnly }`; `historyOnly: true` means the receipt answers another
 *   version and may only be recorded as history
 */
export function receiptAttributionOf({ attempt, receipt, artifactPath } = {}) {
  if (!isPlainObject(attempt)) return { ok: false, historyOnly: false, problem: '记录里没有这条尝试，不能判断这份回执' }
  const identity = isPlainObject(receipt) ? receipt : {}
  const attemptId = textOf(attempt.attemptId)
  const namedAttempt = textOf(identity.attemptId)
  if (namedAttempt !== '' && namedAttempt !== attemptId) {
    return {
      ok: false,
      historyOnly: false,
      problem: `回执写的是尝试 ${namedAttempt}，这次收件的是 ${attemptId}；不是同一次派发，不能收`
    }
  }
  const expected = textOf(attempt.artifactPath)
  if (expected === '') {
    if (namedAttempt === '') {
      return {
        ok: false,
        historyOnly: false,
        problem: `尝试 ${attemptId} 没有登记原件目的地，回执也没写尝试编号，无法确认这份文件属于它`
      }
    }
  } else {
    let same = false
    try {
      same = pathKey(expected) === pathKey(artifactPath)
    } catch {
      same = false
    }
    if (!same) {
      return {
        ok: false,
        historyOnly: false,
        problem: `这份文件的路径不是尝试 ${attemptId} 登记的原件目的地（${expected}），`
          + '当前号不收旧件或其他派发的文件'
      }
    }
  }
  const attemptBook = textOf(attempt.taskBookSha12).toLowerCase()
  const receiptBook = textOf(identity.taskBookSha12).toLowerCase()
  if (attemptBook !== '' && receiptBook !== '' && attemptBook !== receiptBook) {
    return {
      ok: false,
      historyOnly: true,
      problem: `回执答的不是尝试 ${attemptId} 登记的任务书版本，不是这一次派发的结果；`
        + '连迟到历史也不挂到当前号，先核对它真正属于哪一次尝试'
    }
  }
  const attemptPolicy = textOf(attempt.policyId)
  const receiptPolicy = textOf(identity.policyId)
  if (attemptPolicy !== '' && receiptPolicy !== '' && attemptPolicy !== receiptPolicy) {
    return {
      ok: false,
      historyOnly: true,
      problem: `回执答的不是尝试 ${attemptId} 登记的交付政策，不是这一次派发的结果；`
        + '连迟到历史也不挂到当前号，先核对它真正属于哪一次尝试'
    }
  }
  const attemptGeneration = Number.isInteger(attempt.planGeneration) ? String(attempt.planGeneration) : ''
  const receiptGeneration = textOf(identity.planGeneration)
  if (attemptGeneration !== '' && receiptGeneration !== '' && attemptGeneration !== receiptGeneration) {
    return {
      ok: false,
      historyOnly: true,
      problem: `回执答的是另一代的计划（回执第 ${receiptGeneration} 代，这次是第 ${attemptGeneration} 代），`
        + '不是这一次派发的结果；连迟到历史也不挂到当前号'
    }
  }
  return { ok: true, historyOnly: false, problem: '' }
}

/**
 * What the host can prove about one attempt's real start.
 *
 * `started` needs a run bound to this attempt (a persisted host run, or a host start and claim this
 * module can bind). `not-started` is answered only by an explicit host proof that names this attempt;
 * everything else is `unknown`, which keeps the reservation. Missing text, an older task book version
 * or another child's claim never becomes a negative answer here.
 * @param input - `{ attempts, attemptId, evidence, scope }`; `evidence` is
 *   `{ pending, claim, notStarted?, attemptId? }` as the host observed it, `scope` is
 *   `{ sliceId, planGeneration }` of the plan being asked about
 * @returns `{ state, run }` with `state` one of `'started' | 'not-started' | 'unknown'`
 */
export function attemptStartStateOf({ attempts, attemptId, evidence, scope } = {}) {
  const list = attemptsOf(attempts)
  const attempt = attemptOf(list, attemptId)
  if (attempt === null) return { state: 'unknown', run: null }
  if (hasTrustedStart(attempt, scope)) return { state: 'started', run: runOf(attempt) }
  const observed = isPlainObject(evidence) ? evidence : null
  if (observed === null) return { state: 'unknown', run: null }
  if (observed.notStarted === true && textOf(observed.attemptId) === textOf(attemptId)) {
    return { state: 'not-started', run: null }
  }
  const binding = startBindingOf({ attempts: list, pending: observed.pending, claim: observed.claim, scope })
  if (binding.attemptId === textOf(attemptId)) return { state: 'started', run: binding.run }
  return { state: 'unknown', run: null }
}

/**
 * What one host answer about an attempt's real start proves, as every consumer has to read it.
 *
 * The start record, the cancellation settlement and the receipt gate all come through here, so one
 * rule decides whether a start is proven. A "started" sentence without the host run identity is only a
 * sentence: a bare conclusion, a run from another session, a run recorded for another attempt, or a run
 * whose Slice or plan does not match the registration proves no start. The returned run carries the
 * registration's Slice and plan generation and the host's own observation time; it never borrows the
 * time of the action call and never takes its scope from the query.
 *
 * `released: true` is the one negative answer: the host explicitly proved this attempt did not start.
 * It is only ever read for the attempt the caller asked about - never a missing record or a missing
 * observation, which stay `proven: false, released: false` and keep the reservation.
 * @param input - `{ attempt, attempts, startState, run }`; `attempt` is the live record, `attempts` the
 *   list it belongs to, `startState` the recorded conclusion and `run` the host run identity
 * @returns `{ proven, released, run, reason }`
 */
export function startProofOf({ attempt, attempts, startState, run } = {}) {
  const self = isPlainObject(attempt) ? attempt : null
  if (self === null) {
    return { proven: false, released: false, run: null, reason: '记录里没有这条尝试，不能判断这次启动' }
  }
  // The built-in run shape is never evidence for an external attempt: that channel proves its run by
  // the execution boundaries and the job the external runner reported, not by a host child session.
  // The channel alone decides this, so a broken external record cannot borrow a built-in run either.
  if (textOf(self.channel) === EXTERNAL_CHANNEL) {
    return {
      proven: false,
      released: false,
      run: null,
      reason: '这一号是外部执行的尝试：内置子智能体的运行身份不能证明它的启动，'
        + '外部执行要由外部 runner 自己报出的执行边界来记'
    }
  }
  const state = textOf(startState)
  if (state === 'not-started') {
    return { proven: false, released: true, run: null, reason: '宿主证明这一次尝试没有启动' }
  }
  if (state !== 'started') {
    return { proven: false, released: false, run: null, reason: '宿主没有给出这一次尝试的启动结论' }
  }
  const host = hostRunOf(run)
  if (host === null) {
    return {
      proven: false,
      released: false,
      run: null,
      reason: '启动结论没有配套的宿主运行身份（父会话、子会话、运行号），只有结论不能证明一次启动'
    }
  }
  if (host.messageId === '') {
    return {
      proven: false,
      released: false,
      run: null,
      reason: '宿主运行身份里没有这次派发接受的那条消息编号，分不清它是不是初始派发，不能算一次新启动'
    }
  }
  if (host.sliceId === '' || host.planGeneration === null) {
    return {
      proven: false,
      released: false,
      run: null,
      reason: '宿主运行身份里没有这次派发的片或计划代次（作用域），不能凭空补一个作用域来归账'
    }
  }
  const attemptId = textOf(self.attemptId)
  const registered = registeredScopeOf(self)
  if (registered === null) {
    return {
      proven: false,
      released: false,
      run: null,
      reason: `尝试 ${attemptId} 的登记记录没有片或计划代次，不能把一次运行归到它名下`
    }
  }
  const session = textOf(self.session)
  if (session === '') {
    return { proven: false, released: false, run: null, reason: `尝试 ${attemptId} 的登记记录没有会话，不能确认父会话` }
  }
  if (host.parentSessionId !== session) {
    return { proven: false, released: false, run: null, reason: '这次运行的父会话不是登记这次尝试的会话' }
  }
  if (host.sliceId !== registered.sliceId) {
    return { proven: false, released: false, run: null, reason: '这次运行属于别的片，不能算到这一片的尝试上' }
  }
  if (host.planGeneration !== registered.planGeneration) {
    return { proven: false, released: false, run: null, reason: '这次运行属于别的计划代次，不能算到这一代计划的尝试上' }
  }
  const list = attemptsOf(attempts)
  const owner = list.find((other) => textOf(other?.attemptId) !== attemptId
    && textOf(runOf(other)?.runId) === host.runId)
  if (owner !== undefined) {
    return {
      proven: false,
      released: false,
      run: null,
      reason: `这次运行已经记在尝试 ${textOf(owner.attemptId)} 上，一次真实运行不能算到两个尝试上`
    }
  }
  const recorded = runOf(self)
  if (recorded !== null && recorded.runId !== '' && recorded.runId !== host.runId) {
    return {
      proven: false,
      released: false,
      run: null,
      reason: `尝试 ${attemptId} 已经记录了另一次启动（运行 ${recorded.runId}），一次尝试只认第一次可核实的启动`
    }
  }
  return {
    proven: true,
    released: false,
    run: { ...host, sliceId: registered.sliceId, planGeneration: registered.planGeneration },
    reason: `宿主运行 ${host.runId} 属于登记时的会话和这一片第 ${registered.planGeneration} 代计划`
  }
}
