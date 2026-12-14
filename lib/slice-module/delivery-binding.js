/**
 * Host binding and receipt decisions of the built-in subagent delivery protocol.
 *
 * A delivery attempt is registered by the Lead, but only the host really saw the child it published
 * and the task input that child claimed. This module turns those two observations into one answer:
 * which registered attempt the start belongs to, whether a receipt may be accepted, whether the attempt
 * really started, and what a receipt for an already closed attempt means.
 *
 * Everything here is a pure function: no disk read, no notification, no module write. The caller
 * prepares the verified inputs (the host's start and claim records, a receipt the existing receipt
 * check already accepted) and records the decision itself. A guess is never made here: no evidence, a
 * mismatched parent session, or several equally plausible attempts all answer "not bound" / "unknown"
 * with a sentence that says why.
 */

import { parseReceipt } from './receipt.js'
import { pathKey, toSlash } from './fs-utils.js'

/** Attempt statuses that are still the current attempt of their task. */
const ACTIVE_STATUSES = Object.freeze(['reserved', 'running', 'unknown'])

/** Attempt statuses that are closed: a receipt for one of them is history only. */
const CLOSED_STATUSES = Object.freeze(['received', 'cancelled', 'replaced'])

/** The receipt of one attempt as the check of the original artifact left it. */
const RECEIPT_ORIGIN_MARK = 'originVerified'

/** Twelve lowercase hex characters: the SHA-256 prefix of a file's bytes. */
const SHA12_PATTERN = /^[0-9a-f]{12}$/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** One unbound answer: no attempt is named, and the reason says why. */
function unbound(reason) {
  return { attemptId: null, reason }
}

/** One bound answer. */
function bound(attemptId, reason) {
  return { attemptId, reason }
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

/** Whether one attempt carries a trusted start: an earlier proven start is never re-judged here. */
function hasTrustedStart(attempt) {
  if (!isPlainObject(attempt)) return false
  if (textOf(attempt.startState) === 'started') return true
  const status = textOf(attempt.status)
  if (status === 'running' || status === 'received') return true
  if (attempt.budget?.spent === true) return true
  return textOf(attempt.startedAt) !== ''
}

/** The record of the child whose start the host published, or null when it cannot name one. */
function startRecordOf(pending) {
  if (!isPlainObject(pending)) return null
  const childId = textOf(pending.childId) || textOf(pending.id) || textOf(pending.sessionId)
  if (childId === '') return null
  return {
    childId,
    parentSessionId: textOf(pending.parentSessionId) || textOf(pending.parent),
    runId: textOf(pending.runId)
  }
}

/** The record of the task input a child claimed, or null when it names no child or no text. */
function claimRecordOf(claim) {
  if (!isPlainObject(claim)) return null
  const childId = textOf(claim.childId) || textOf(claim.id) || textOf(claim.sessionId)
  const text = textOf(claim.text) || textOf(claim.message)
  const taskBookPath = textOf(claim.taskBookPath)
  const taskBookSha12 = textOf(claim.taskBookSha12).toLowerCase()
  if (childId === '' || (text === '' && taskBookPath === '')) return null
  return { childId, text, taskBookPath, taskBookSha12 }
}

/** Whether the claimed text carries one path, accepting the slash spelling stored in the records. */
function textCarries(text, value) {
  const wanted = textOf(value)
  if (wanted === '' || text === '') return false
  return text.includes(wanted) || text.includes(toSlash(wanted))
}

/** Whether the claimed text carries one fingerprint. Fingerprints are hexadecimal, so case is ignored. */
function textCarriesSha(text, value) {
  const wanted = textOf(value).toLowerCase()
  if (wanted === '' || text === '') return false
  return text.toLowerCase().includes(wanted)
}

/** Whether one attempt's task book is the one the child claimed. */
function claimCarries(attempt, claim) {
  const path = textOf(attempt?.taskBookPath)
  const sha12 = textOf(attempt?.taskBookSha12).toLowerCase()
  if (path === '' || sha12 === '') return false
  if (claim.taskBookPath !== '') {
    // An explicit pair in the claim is authoritative: the text search would only repeat a weaker guess.
    if (claim.taskBookSha12 === '') return false
    if (claim.taskBookSha12 !== sha12) return false
    try {
      return pathKey(claim.taskBookPath) === pathKey(path)
    } catch {
      return false
    }
  }
  return textCarries(claim.text, path) && textCarriesSha(claim.text, sha12)
}

/**
 * Match one host-published child start against the registered attempts.
 *
 * A binding needs all of: the same child that started claimed the task input, that input carries the
 * exact task book path and fingerprint of a registered attempt, and the parent session of the child is
 * the session that registered that attempt. A name that merely looks alike, a similar task book text,
 * a different parent session, or two equally plausible attempts are all refused instead of guessed.
 * @param input - `{ attempts, pending, claim }`; `attempts` are the `deliveryV2.attempts` records,
 *   `pending` is the host's `subagent/start` record (`{ childId, parentSessionId, runId? }`), and
 *   `claim` is the task input the child took (`{ childId, text?, taskBookPath?, taskBookSha12? }`)
 * @returns `{ attemptId, reason }` with a real attempt id when the start is bound, or
 *   `{ attemptId: null, reason }` when it is not; a null id is the "not bound" answer and the reason
 *   distinguishes a missing observation, a different parent session, a different task book and an
 *   ambiguous match
 */
export function startBindingOf({ attempts, pending, claim } = {}) {
  const list = attemptsOf(attempts)
  const start = startRecordOf(pending)
  if (start === null) return unbound('宿主没有给出这次启动的子会话，不能把它对到任何已登记尝试')
  const input = claimRecordOf(claim)
  if (input === null) return unbound('没有读到子会话领取的任务输入，不能按任务书把这次启动对上尝试')
  if (input.childId !== start.childId) {
    return unbound('领取任务输入的不是刚启动的那个子会话，不能把两段观察拼成一次绑定')
  }
  const parentSessionId = start.parentSessionId
  if (parentSessionId === '') {
    return unbound('宿主没有给出这次启动的父会话，无法确认它就是登记时的会话')
  }
  const candidates = list.filter((attempt) => claimCarries(attempt, input))
  if (candidates.length === 0) {
    const withBook = list.filter((attempt) => textOf(attempt?.taskBookPath) !== ''
      && textOf(attempt?.taskBookSha12) !== '')
    if (withBook.length === 0) {
      return unbound('没有登记过带任务书路径和指纹的尝试，这次启动没有可以绑定的目标')
    }
    if (!withBook.some((attempt) => textOf(attempt?.session) === parentSessionId)) {
      return unbound('父会话不是登记这些尝试的会话，别的会话的派发不能算作这次尝试的启动')
    }
    return unbound('任务输入里的任务书路径和指纹没有唯一匹配到一个已登记尝试，可能是旧任务书或抄错了指纹')
  }
  // Preferring the attempts still in flight here is deliberate. A re-dispatch marks the old number
  // `replaced` and only the new one is current, so "several matches means refuse" would make every
  // start after a re-dispatch undecidable and quietly stop the whole start check. Crediting such a
  // start to the in-flight number still accounts a dispatch that really happened; only the label can
  // be off, and the budget stays truthful.
  const active = candidates.filter((attempt) => ACTIVE_STATUSES.includes(textOf(attempt?.status)))
  const pool = active.length > 0 ? active : candidates
  const matchingSession = pool.filter((attempt) => textOf(attempt?.session) === parentSessionId)
  if (matchingSession.length === 0) {
    return unbound(`父会话不是登记这次尝试的会话（登记时是 ${textOf(pool[0]?.session) || '没记下'}），不能绑定`)
  }
  if (matchingSession.length > 1) {
    const ids = matchingSession.map((attempt) => textOf(attempt?.attemptId)).join('、')
    return unbound(`任务书路径和指纹同时匹配到多个已登记尝试（${ids}），分不清这次启动属于哪一个`)
  }
  const chosen = matchingSession[0]
  const attemptId = textOf(chosen.attemptId)
  if (attemptId === '') return unbound('唯一匹配到的尝试没有编号，记录已经损坏，先核对 module.json')
  return bound(attemptId, `任务书路径和指纹唯一匹配到已登记尝试 ${attemptId}，`
    + '父会话就是登记时的会话，这次启动可以绑定')
}

/** The origin fields of a receipt: only a caller that ran the original-file check may mark them verified. */
function originOf(receipt) {
  const marked = receipt[RECEIPT_ORIGIN_MARK] === true || receipt.verified === true
  const path = textOf(receipt.path) || textOf(receipt.artifactPath)
  const sha12 = (textOf(receipt.sha12) || textOf(receipt.artifactSha12)).toLowerCase()
  const sha256 = (textOf(receipt.sha256) || textOf(receipt.artifactSha256)).toLowerCase()
  return { marked, path, sha12, sha256 }
}

/** The receipt a caller handed in, parsed the way the built-in children reply, or null. */
function parsedReceiptOf(receipt) {
  try {
    const parsed = parseReceipt(receipt)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Whether two received results name the same bytes. */
function sameBytes(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const leftSha256 = textOf(left.sha256)
  const rightSha256 = textOf(right.sha256)
  if (leftSha256 !== '' && rightSha256 !== '') return leftSha256 === rightSha256
  const leftSha12 = (textOf(left.sha12) || textOf(left.artifactSha12)).toLowerCase()
  const rightSha12 = (textOf(right.sha12) || textOf(right.artifactSha12)).toLowerCase()
  return leftSha12 !== '' && leftSha12 === rightSha12
}

/** Whether the receipt answers a different version of the task book than the attempt registered. */
function versionChangedOf(attempt, receipt) {
  const attemptBook = textOf(attempt?.taskBookSha12).toLowerCase()
  const receiptBook = textOf(receipt.taskBookSha12).toLowerCase()
  if (attemptBook !== '' && receiptBook !== '' && attemptBook !== receiptBook) return true
  const attemptPolicy = textOf(attempt?.policyId)
  const receiptPolicy = textOf(receipt.policyId)
  return attemptPolicy !== '' && receiptPolicy !== '' && attemptPolicy !== receiptPolicy
}

/**
 * Decide whether one receipt may be accepted for one registered attempt.
 *
 * The receipt is accepted only when it names an attempt that has trusted start evidence, its original
 * artifact path and fingerprint were already checked against the real bytes (reusing the existing
 * receipt check rather than repeating it here), the attempt is still current, and the receipt answers
 * the task book version that attempt registered.
 *
 * The same bytes under the same attempt number are no change; different bytes under the same number are
 * refused; a cancelled, replaced or otherwise closed attempt, or a changed task book version, keeps the
 * receipt as history only.
 * @param input - `{ attempts, receipt }`; `receipt` is `{ attemptId, path, sha12, originVerified, ... }`
 *   as the receipt check returned it, and may also be the raw child reply
 * @returns `{ attemptId, accepted, reason }`
 */
export function receiptBindingOf({ attempts, receipt } = {}) {
  const list = attemptsOf(attempts)
  const parsed = parsedReceiptOf(receipt)
  const attemptId = textOf(parsed?.attemptId)
  if (parsed === null) {
    return { attemptId: '', accepted: false, reason: '回执不是可读的 JSON 对象，不能收；先让子智能体按任务书格式重新回复' }
  }
  if (attemptId === '') {
    return { attemptId: '', accepted: false, reason: '回执没有写尝试编号，分不清这是哪一次收件，不能收' }
  }
  const attempt = attemptOf(list, attemptId)
  if (attempt === null) {
    return {
      attemptId,
      accepted: false,
      reason: `记录里查不到尝试 ${attemptId}：查不到不等于它没有启动过，先对照宿主和现场，不要直接收件`
    }
  }
  const origin = originOf(parsed)
  if (!origin.marked) {
    return {
      attemptId,
      accepted: false,
      reason: '原件未核实：产物的路径和指纹还没有按现有回执校验对过真实文件，不能收'
    }
  }
  if (origin.path === '') {
    return { attemptId, accepted: false, reason: '原件校验没有通过：回执没有给出产物路径，不能收' }
  }
  if (origin.sha12 === '' || !SHA12_PATTERN.test(origin.sha12)) {
    return { attemptId, accepted: false, reason: '原件校验没有通过：回执的产物指纹不是 12 位小写十六进制，不能收' }
  }
  const claimedSha12 = textOf(parsed.artifactSha12).toLowerCase()
  if (claimedSha12 !== '' && claimedSha12 !== origin.sha12) {
    return {
      attemptId,
      accepted: false,
      reason: '原件校验没有通过：回执写的指纹和已核对的产物字节对不上，不能收'
    }
  }
  const status = textOf(attempt.status)
  if (status === 'received') {
    if (sameBytes(attempt.result, origin)) {
      return { attemptId, accepted: false, reason: '零变更：同一份字节已经收过，不重复记录这次收件' }
    }
    return {
      attemptId,
      accepted: false,
      reason: '字节不符：这次尝试已经交回过另一份结果，这次的文件字节不同，不能替换'
    }
  }
  if (CLOSED_STATUSES.includes(status)) {
    return {
      attemptId,
      accepted: false,
      reason: `尝试已经关闭（${status}），这份回执只记历史，不能当作收件，也不动当前候选`
    }
  }
  if (versionChangedOf(attempt, parsed)) {
    return {
      attemptId,
      accepted: false,
      reason: '任务书版本已变：回执答的不是登记时的那一版任务书，这份回执只记历史'
    }
  }
  if (!hasTrustedStart(attempt)) {
    return {
      attemptId,
      accepted: false,
      reason: '启动待核实：这次尝试还没有可信的启动证据，先核对宿主；确认之前预占保留，不能收件'
    }
  }
  return { attemptId, accepted: true, reason: `尝试 ${attemptId} 的启动可信、原件已核对，可以收件` }
}

/**
 * What the host can prove about one attempt's real start.
 *
 * `started` needs trusted evidence: a start already recorded on the attempt, or a host start this
 * module can bind to it through the claimed task input. `not-started` is answered only when the
 * evidence proves this version never reached a child (the claim carries the same task book path with a
 * different fingerprint, or the host says so explicitly). Everything else is `unknown`, which keeps
 * the reservation and never re-dispatches on a guess.
 * @param input - `{ attempts, attemptId, evidence }`; `evidence` is `{ pending, claim, notStarted? }`
 *   as the host observed it
 * @returns `'started' | 'not-started' | 'unknown'`
 */
export function attemptStartStateOf({ attempts, attemptId, evidence } = {}) {
  const list = attemptsOf(attempts)
  const attempt = attemptOf(list, attemptId)
  if (attempt === null) return 'unknown'
  if (hasTrustedStart(attempt)) return 'started'
  const observed = isPlainObject(evidence) ? evidence : null
  if (observed === null) return 'unknown'
  if (observed.notStarted === true) return 'not-started'
  const binding = startBindingOf({ attempts: list, pending: observed.pending, claim: observed.claim })
  if (binding !== null && binding.attemptId === textOf(attemptId)) return 'started'
  const claim = claimRecordOf(observed.claim)
  if (claim !== null && textCarries(claim.text, attempt.taskBookPath)
    && !textCarriesSha(claim.text, attempt.taskBookSha12)) {
    // The same task book path reached a child with another fingerprint: this version never started.
    return 'not-started'
  }
  return 'unknown'
}

/**
 * Record what a receipt for an already closed attempt means.
 *
 * A late receipt is history only: it never becomes the delivered result, never replaces a current
 * attempt and never closes a later reminder. Duplicates are reported as already recorded so the caller
 * does not append the same entry twice.
 * @param input - `{ attempts, receipt }`; `receipt` carries `attemptId` and the verified origin record
 * @returns `{ attemptId, recorded }` where `recorded: true` means the history already holds exactly this
 *   receipt, `recorded: false` means the caller may append it as history; `null` when the receipt is not
 *   late (no such attempt, or the attempt is still current)
 */
export function lateReceiptOf({ attempts, receipt } = {}) {
  const list = attemptsOf(attempts)
  const parsed = parsedReceiptOf(receipt)
  const attemptId = textOf(parsed?.attemptId)
  if (parsed === null || attemptId === '') return null
  const attempt = attemptOf(list, attemptId)
  if (attempt === null) return null
  const status = textOf(attempt.status)
  if (ACTIVE_STATUSES.includes(status)) return null
  if (status === 'received') return { attemptId, recorded: sameBytes(attempt.result, parsed) }
  const history = Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts : []
  return { attemptId, recorded: history.some((item) => sameBytes(item, parsed)) }
}
