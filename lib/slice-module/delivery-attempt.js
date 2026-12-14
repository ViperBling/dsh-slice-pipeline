/**
 * Delivery attempts of one Slice that runs the team delivery protocol.
 *
 * A delivery task (`taskId`) is the goal one child is given; an attempt (`attemptId`) is one dispatch
 * of that task. A re-dispatch gets a new attempt number, while continuing the same conversation keeps
 * the number it already has. The records live in `slice.deliveryV2.tasks` and `slice.deliveryV2.attempts`
 * and nothing else here is a state source.
 *
 * `applyAttempt` is a pure function: it never reads disk, never asks a host anything and never spends a
 * budget counter of its own. The caller prepares the verified inputs (the real bytes of a receipt, the
 * host's answer about whether an attempt really started) and publishes the returned change with
 * `updateModule` after comparing the revision it read. `changed: false` means the caller must not write.
 *
 * Budget: `register` reserves one dispatch against `policy.budget.dispatches` (the shipped dispatch
 * budget when the policy records none). Only a trusted start, or a verified receipt that proves the work
 * really happened, turns the reservation into spend. A cancellation releases the reservation only when
 * the attempt is proven never to have started; an attempt that did start is never refunded.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { DEFAULT_BUDGET } from '../config.js'
import { parseReceipt } from './receipt.js'
import { attemptStartStateOf } from './delivery-binding.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { readModule, updateModule } from './store.js'
import { deliveryPolicyOf, isTeamDelivery } from './delivery-contract.js'

/** Every operation an attempt event may carry. */
export const ATTEMPT_OPS = Object.freeze(['register', 'started', 'receive', 'cancel', 'reconcile'])

/** Name of the action that exposes this module to the Lead. */
export const DELIVERY_ATTEMPT_ACTION = 'delivery-attempt'

/** Attempts that are still the one current attempt of their task. */
const ACTIVE_STATUSES = Object.freeze(['reserved', 'running', 'unknown'])

/** Attempts that are closed: a receipt that arrives for one of them is history only. */
const CLOSED_STATUSES = Object.freeze(['received', 'cancelled', 'replaced'])

/** Statuses a receipt is never written over. */
const RECEIVED_STATUS = 'received'

/** How an attempt number looks; the counter is generated on the server side, never taken from a caller. */
const ATTEMPT_ID_PATTERN = /^A(\d{2,})$/

/** Every message this module throws starts with this prefix, exactly once. */
const PREFIX = 'slice_module：'

/** How often a write is re-read and re-judged after another session changed the module. */
const WRITE_TRIES = 3

/** How many recent host observations one witness table of the start seam keeps. */
const WITNESS_LIMIT = 256

/** How many host observations of one registered session one seam answer judges. */
const WITNESS_SESSION_TRIES = 8

/** How much of one claimed task input the witness keeps; the dispatch message is three short lines. */
const WITNESS_TEXT_LIMIT = 4096

/** The error a re-read may throw to say that the fresh records already hold this event. */
const NOTHING_TO_CHANGE = Symbol('delivery-attempt-nothing-to-change')

/** A module revision conflict reported by `updateModule`. */
const VERSION_CONFLICT = /别的会话刚改过这个模块/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Throw a user-facing error with the tool prefix written once. */
function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

/** A stable digest of one JSON-serializable value. */
function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** A deep copy of a JSON record, so the caller's slice is never mutated. */
function cloneOf(value) {
  return JSON.parse(JSON.stringify(value))
}

/** The two record lists of one delivery, refusing a record this version cannot edit. */
function attemptListsOf(slice) {
  if (!isTeamDelivery(slice)) {
    fail('这一片没有可用的交付协议记录（deliveryV2），delivery-attempt 只用于走团队交付协议的片；'
      + '旧片按现有动作继续，不要用这个动作登记交付尝试')
  }
  const delivery = slice.deliveryV2
  if (!Array.isArray(delivery.tasks) || !Array.isArray(delivery.attempts)) {
    fail('这一片的交付记录里任务或尝试不是列表，记录已经损坏；先核对 module.json，不要继续登记')
  }
  return { delivery, tasks: delivery.tasks, attempts: delivery.attempts }
}

/** The policy this delivery runs under; a delivery without one cannot account any attempt. */
function policyOf(slice) {
  const policy = deliveryPolicyOf(slice)
  if (policy === null) {
    fail('这一片的交付政策读不出来，不能登记或核对交付尝试；先核对 module.json')
  }
  return policy
}

/** The dispatch allowance the policy records, or the shipped one when the policy names none. */
function dispatchLimitOf(policy) {
  const limit = policy?.budget?.dispatches
  return Number.isInteger(limit) && limit >= 0 ? limit : DEFAULT_BUDGET.dispatches
}

/**
 * How much of the dispatch allowance the recorded attempts hold or have spent.
 * @param attempts - the `deliveryV2.attempts` list
 * @returns `{ reserved, spent, used }`; a released reservation counts in none of them
 */
function budgetUsageOf(attempts) {
  let reserved = 0
  let spent = 0
  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    if (attempt?.budget?.spent === true) spent += 1
    else if (attempt?.budget?.reserved === true) reserved += 1
  }
  return { reserved, spent, used: reserved + spent }
}

/**
 * The dispatch allowance of one Slice and how much of it the written records already hold.
 * @param slice - one Slice record of the module document
 * @returns `{ limit, reserved, spent, used, left }`
 */
export function attemptBudgetOf(slice) {
  const { attempts } = attemptListsOf(slice)
  const usage = budgetUsageOf(attempts)
  const limit = dispatchLimitOf(policyOf(slice))
  return { limit, reserved: usage.reserved, spent: usage.spent, used: usage.used, left: Math.max(0, limit - usage.used) }
}

/** The next server-side attempt number, never reused even after a cancel. */
function nextAttemptIdOf(attempts) {
  let highest = 0
  for (const attempt of attempts) {
    const match = ATTEMPT_ID_PATTERN.exec(textOf(attempt?.attemptId))
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  const taken = new Set(attempts.map((attempt) => textOf(attempt?.attemptId)))
  let next = highest + 1
  for (;;) {
    const candidate = `A${String(next).padStart(2, '0')}`
    if (!taken.has(candidate)) return candidate
    next += 1
  }
}

/** The newest attempt of one task, or null when the task has none. */
function latestAttemptOf(attempts, taskId) {
  const own = attempts.filter((attempt) => textOf(attempt?.taskId) === taskId)
  return own.length > 0 ? own[own.length - 1] : null
}

/** The task record of one attempt, or null when the pointer is missing (reconcile rebuilds it). */
function taskOf(tasks, taskId) {
  return tasks.find((task) => textOf(task?.taskId) === taskId) ?? null
}

/** Update one task record in place; a missing task record is left to `reconcile`. */
function touchTaskOf(tasks, taskId, patch, at) {
  const task = taskOf(tasks, taskId)
  if (task === null) return
  Object.assign(task, patch)
  if (at !== '') task.updatedAt = at
}

/** One round value from an event: a positive integer, or null when the work has no round. */
function roundOf(event) {
  if (event.round === undefined || event.round === null) return null
  if (Number.isInteger(event.round) && event.round > 0) return event.round
  fail('参数 round 必须是正整数；没有轮次就不传它')
}

/** The part value of an event: trimmed text, or null when the Slice has no parts. */
function partOf(event) {
  const part = textOf(event.part)
  return part === '' ? null : part
}

/**
 * What one `register` really asks for. Two retries with the same retry key can only reuse the attempt
 * when every field that decides the identity of the dispatch is the same.
 */
function registerContentOf(event) {
  return {
    taskId: textOf(event.taskId),
    role: textOf(event.role),
    stage: textOf(event.stage),
    part: partOf(event),
    round: roundOf(event),
    taskBookPath: textOf(event.taskBookPath),
    taskBookSha12: textOf(event.taskBookSha12),
    session: textOf(event.session),
    channel: textOf(event.channel)
  }
}

/**
 * The host's answer about one attempt, tolerant about how the caller names it.
 *
 * `started` / `not-started` / `unknown` is the recorded form; `trusted`, `started` and `notStarted`
 * are the older spellings the pure tests use.
 */
function startStateOf(event) {
  const explicit = textOf(event.startState)
  if (explicit === 'started' || explicit === 'not-started' || explicit === 'unknown') return explicit
  if (event.trusted === true || event.started === true) return 'started'
  if (event.notStarted === true || event.started === false) return 'not-started'
  return 'unknown'
}

/** The verified receipt an attempt receives: the path and the fingerprint of the bytes on disk. */
function receivedResultOf(event) {
  const raw = isPlainObject(event.receipt) ? event.receipt : {}
  const path = textOf(raw.path) || textOf(raw.artifactPath) || textOf(event.resultPath)
  const sha256 = (textOf(raw.sha256) || textOf(raw.artifactSha256)).toLowerCase()
  const sha12 = (textOf(raw.sha12) || textOf(raw.artifactSha12) || textOf(event.resultSha12)).toLowerCase()
  if (path === '') {
    fail('receive 需要这次交回的产物：传 receipt（带 artifactPath）或 resultPath')
  }
  if (sha256 === '' && sha12 === '') {
    fail('receive 需要产物文件的字节指纹（receipt 的 artifactSha12 或计算好的 sha256）；'
      + '没有指纹就分不清「同一份字节」和「换了一份」，不能记这次收件')
  }
  return { path, sha256, sha12: sha12 === '' ? sha256.slice(0, 12) : sha12 }
}

/** Whether two received results name the same bytes. */
function sameResult(left, right) {
  if (isPlainObject(left) === false || isPlainObject(right) === false) return false
  const leftSha = textOf(left.sha256)
  const rightSha = textOf(right.sha256)
  if (leftSha !== '' && rightSha !== '') return leftSha === rightSha
  return textOf(left.sha12) !== '' && textOf(left.sha12) === textOf(right.sha12)
}

/** One attempt of one event, or a refusal that says what to do instead of guessing. */
function attemptOf(attempts, event) {
  const attemptId = textOf(event.attemptId)
  if (attemptId === '') fail('参数 attemptId 不能为空：先找到这次尝试的编号再调用')
  const attempt = attempts.find((item) => textOf(item?.attemptId) === attemptId) ?? null
  if (attempt === null) {
    fail(`记录里查不到这次尝试 ${attemptId}：先用 reconcile 对账；查不到不等于它没有启动过，`
      + '不要据此重复派发，也不要释放预占')
  }
  const taskId = textOf(event.taskId)
  if (taskId !== '' && textOf(attempt.taskId) !== taskId) {
    fail(`参数 taskId 和这次尝试记录的任务对不上（记录是 ${textOf(attempt.taskId)}，参数是 ${taskId}）`)
  }
  return attempt
}

/**
 * Record one dispatch of a delivery task.
 *
 * The attempt number is generated here. A retry with the same `requestId` reuses the number it got the
 * first time; a retry with different content is refused instead of silently registering a second time.
 * Only one attempt of one task may be in flight, and a task that already came back takes no new attempt.
 */
function registerAttemptOf({ tasks, attempts, policy, event, at }) {
  // A delivery the user never authorized is not a delivery this Lead may account dispatches against:
  // the quote is what `slice-start` recorded when the user confirmed the protocol.
  if (textOf(policy?.authorization?.quote) === '') {
    fail('这一片的交付协议还没有用户授权的原话：先由用户确认交付协议，再登记交付尝试')
  }
  const content = registerContentOf(event)
  if (content.taskId === '') fail('参数 taskId 不能为空：每次登记都要说明它属于哪个交付任务')
  const requestId = textOf(event.requestId)
  if (requestId === '') {
    fail('参数 requestId 不能为空：它是这次登记的重试键，同一个重试键重试会复用原来的尝试编号')
  }
  const requestSha = digestOf(content)
  const remembered = attempts.find((item) => textOf(item?.requestId) === requestId) ?? null
  if (remembered !== null) {
    if (textOf(remembered.requestSha) !== requestSha) {
      fail(`重试键 ${requestId} 已经登记过尝试 ${textOf(remembered.attemptId)}，这次的内容和它不一致；`
        + '要登记新的派发请换一个 requestId')
    }
    return
  }
  const inFlight = attempts
    .filter((attempt) => textOf(attempt?.taskId) === content.taskId
      && ACTIVE_STATUSES.includes(textOf(attempt?.status)))
    .at(-1) ?? null
  if (inFlight !== null) {
    fail(`交付任务 ${content.taskId} 已经有在途尝试 ${textOf(inFlight.attemptId)}；`
      + '先收件或取消它，再登记新的派发，同一个任务同时只能有一个在途尝试')
  }
  const task = taskOf(tasks, content.taskId)
  const usage = budgetUsageOf(attempts)
  const limit = dispatchLimitOf(policy)
  if (usage.used >= limit) {
    fail(`交付尝试的派发额度已经用完（上限 ${limit} 次，已预占或已耗 ${usage.used} 次）；`
      + '要再派发请先请用户加额度或调整政策，不要重复登记')
  }
  const attemptId = nextAttemptIdOf(attempts)
  const previous = task === null ? null : latestAttemptOf(attempts, content.taskId)
  if (previous !== null && textOf(previous.status) === 'cancelled') {
    previous.status = 'replaced'
    previous.replacedBy = attemptId
    if (previous.endedAt === undefined || previous.endedAt === null) previous.endedAt = at
  }
  attempts.push({
    attemptId,
    taskId: content.taskId,
    requestId,
    requestSha,
    role: content.role,
    stage: content.stage,
    part: content.part,
    round: content.round,
    policyId: textOf(policy.policyId),
    taskBookPath: content.taskBookPath,
    taskBookSha12: content.taskBookSha12,
    session: content.session,
    channel: content.channel,
    status: 'reserved',
    startState: 'unknown',
    budget: { reserved: true, spent: false },
    createdAt: at,
    startedAt: null,
    receivedAt: null,
    endedAt: null,
    result: null,
    lateReceipts: []
  })
  const attemptCount = attempts.filter((item) => textOf(item?.taskId) === content.taskId).length
  const record = {
    taskId: content.taskId,
    role: content.role,
    stage: content.stage,
    part: content.part,
    round: content.round,
    status: 'active',
    currentAttemptId: attemptId,
    attemptCount,
    createdAt: textOf(task?.createdAt) || at,
    updatedAt: at
  }
  if (task === null) tasks.push(record)
  else Object.assign(task, record)
}

/**
 * Record what the host answered about the real start of one attempt.
 *
 * Only a trusted start turns the reservation into spend; an unreadable answer leaves the attempt
 * `unknown` and keeps the reservation, and a proven "did not start" keeps the plain reservation.
 */
function startAttemptOf({ tasks, attempts, event, at }) {
  const attempt = attemptOf(attempts, event)
  const status = textOf(attempt.status)
  if (CLOSED_STATUSES.includes(status)) return
  const answer = startStateOf(event)
  if (answer === 'not-started') return
  if (answer !== 'started') {
    // A start already proven once is never downgraded by a later answer that cannot read the host.
    if (status === 'unknown' || status === 'running') return
    attempt.status = 'unknown'
    attempt.startState = 'unknown'
    return
  }
  if (status === 'running') return
  attempt.status = 'running'
  attempt.startState = 'started'
  attempt.budget = { reserved: false, spent: true }
  if (attempt.startedAt === undefined || attempt.startedAt === null) attempt.startedAt = at
  touchTaskOf(tasks, textOf(attempt.taskId), { status: 'active', currentAttemptId: textOf(attempt.attemptId) }, at)
}

/**
 * Receive the verified result of one attempt.
 *
 * What the host can prove about the real start decides whether the result may be taken at all: a
 * proven "did not start" refuses the receipt, a trusted start is recorded along with it, and an
 * unreadable answer still accepts the verified receipt (the receipt itself proves the work happened)
 * while leaving the start unknown and its time empty. The same bytes handed in again leave the records
 * untouched; different bytes under the same attempt number are refused. A closed attempt only keeps
 * late receipts, and those never become the delivered result of the task.
 */
function receiveAttemptOf({ tasks, attempts, event, at }) {
  const attempt = attemptOf(attempts, event)
  const result = receivedResultOf(event)
  const answer = startStateOf(event)
  if (answer === 'not-started') {
    fail(`交付尝试 ${textOf(attempt.attemptId)} 没有可信的启动：宿主证明这次尝试没有启动，`
      + '这份产物不可能是它的；先核对这次派发和产物路径，确认是哪一次之后再重新收件')
  }
  const status = textOf(attempt.status)
  if (status === RECEIVED_STATUS) {
    if (sameResult(attempt.result, result)) return
    fail(`尝试 ${textOf(attempt.attemptId)} 已经交回过另一份结果（${textOf(attempt.result?.path) || '路径没记下'}），`
      + '这次的文件字节不同；一次尝试只收一份正确回执，迟到或换过的另一份不会替换它')
  }
  if (status === 'cancelled' || status === 'replaced') {
    const late = Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts : (attempt.lateReceipts = [])
    if (late.some((item) => sameResult(item, result))) return
    late.push({
      path: result.path,
      sha256: result.sha256,
      sha12: result.sha12,
      at,
      reason: status,
      // A receipt whose bytes differ from the history already recorded is another record, not a
      // repeat: marking it keeps it from reading as if it replaced the result that was really taken.
      ...(late.length > 0 ? { supersedesDifferent: true } : {})
    })
    return
  }
  if (!ACTIVE_STATUSES.includes(status)) {
    fail(`尝试 ${textOf(attempt.attemptId)} 的状态是 ${status || '没写'}，读不出它还能不能收件；先 reconcile 对账`)
  }
  attempt.status = RECEIVED_STATUS
  attempt.result = { path: result.path, sha256: result.sha256, sha12: result.sha12, at }
  attempt.receivedAt = at
  attempt.endedAt = at
  // A verified receipt proves the work really happened, so the reservation is settled as spend here as
  // well; leaving it reserved would let a later cancel refund a dispatch that already delivered.
  attempt.budget = { reserved: false, spent: true }
  // The receipt time is not the start time: only a host observation of the start itself may write that
  // field, so a start the host could not read leaves `startedAt` empty instead of being invented here.
  if (answer === 'started') attempt.startState = 'started'
  touchTaskOf(tasks, textOf(attempt.taskId), { status: 'delivered', currentAttemptId: null }, at)
}

/**
 * Settle an attempt that is already closed but still holds a reservation.
 *
 * A cancel that could not read the host left the dispatch reserved, and that reservation is released
 * only when a later host answer proves this attempt never started; a start it can prove is recorded as
 * spend. The record only ever moves to a more certain state: an attempt already spent is never
 * refunded, and one already released is never judged a second time.
 * @param options - `{ attempt, event, at }`; `event` carries the host's `startState`
 */
function settleClosedAttemptOf({ attempt, event, at }) {
  if (attempt.budget?.spent === true) return
  if (attempt.budget?.reserved !== true) return
  if (textOf(attempt.endReason) === 'not-started') return
  const answer = startStateOf(event)
  if (answer === 'not-started') {
    attempt.startState = 'not-started'
    attempt.budget = { reserved: false, spent: false }
    attempt.endReason = 'not-started'
    attempt.releasedAt = at
    return
  }
  if (answer === 'started') {
    attempt.startState = 'started'
    attempt.budget = { reserved: false, spent: true }
    attempt.endReason = 'started'
  }
}

/**
 * Close one attempt.
 *
 * A proven "did not start" releases the reservation; a started attempt keeps its spend and is never
 * refunded; an unreadable answer closes the attempt but keeps the reservation.
 */
function cancelAttemptOf({ tasks, attempts, event, at }) {
  const attempt = attemptOf(attempts, event)
  const status = textOf(attempt.status)
  if (status === RECEIVED_STATUS) {
    fail(`尝试 ${textOf(attempt.attemptId)} 已经交回结果，不能再取消；要退回请按交付流程处理`)
  }
  if (status === 'cancelled' || status === 'replaced') {
    settleClosedAttemptOf({ attempt, event, at })
    return
  }
  if (!ACTIVE_STATUSES.includes(status)) {
    fail(`尝试 ${textOf(attempt.attemptId)} 的状态是 ${status || '没写'}，读不出怎么取消；先 reconcile 对账`)
  }
  const answer = startStateOf(event)
  const spentAlready = attempt.budget?.spent === true
  if (answer === 'started') {
    attempt.startState = 'started'
    attempt.budget = { reserved: false, spent: true }
    attempt.endReason = 'started'
  } else if (answer === 'not-started') {
    // A start already proven, or an allowance already spent, is never refunded by a later answer that
    // claims the attempt did not start; the two records disagree and the money stays where it is.
    attempt.startState = spentAlready ? 'started' : 'not-started'
    attempt.budget = { reserved: false, spent: spentAlready }
    attempt.endReason = spentAlready ? 'started' : 'not-started'
  } else {
    // A start that was already proven keeps its record: a cancellation that cannot read the host any
    // more does not turn it back into an unknown one.
    const provenStarted = textOf(attempt.startState) === 'started' || spentAlready
    attempt.startState = provenStarted ? 'started' : 'unknown'
    attempt.budget = { reserved: !spentAlready, spent: spentAlready }
    attempt.endReason = provenStarted ? 'started' : 'start-unknown'
  }
  attempt.status = 'cancelled'
  attempt.endedAt = at
  touchTaskOf(tasks, textOf(attempt.taskId), { status: 'open', currentAttemptId: null }, at)
}

/** The budget an attempt record must carry, derived from its status when the record lost it. */
function normalizedBudgetOf(attempt) {
  const budget = attempt?.budget
  if (isPlainObject(budget) && typeof budget.reserved === 'boolean' && typeof budget.spent === 'boolean') {
    return budget
  }
  const status = textOf(attempt?.status)
  const spent = status === 'running' || status === RECEIVED_STATUS
  return { reserved: ACTIVE_STATUSES.includes(status) && !spent, spent }
}

/**
 * Rebuild the task pointers and the accounting fields from the attempt records themselves.
 *
 * This is what a session reads after a crash: the attempts are the source of truth, and a task pointer
 * or a lost budget flag is repaired here instead of being trusted. Nothing is released: an attempt whose
 * start could not be read keeps its reservation, because "not found" never means "never started".
 */
function reconcileAttemptOf({ tasks, attempts, at }) {
  for (const task of tasks) {
    const taskId = textOf(task?.taskId)
    if (taskId === '') continue
    const own = attempts.filter((attempt) => textOf(attempt?.taskId) === taskId)
    const active = own.filter((attempt) => ACTIVE_STATUSES.includes(textOf(attempt?.status))).at(-1) ?? null
    const delivered = own.some((attempt) => textOf(attempt?.status) === RECEIVED_STATUS)
    const expectedStatus = active !== null ? 'active' : (delivered ? 'delivered' : 'open')
    const expectedId = active === null ? null : textOf(active.attemptId)
    const currentId = textOf(task.currentAttemptId)
    const taskChanged = currentId !== textOf(expectedId) || textOf(task.status) !== expectedStatus
      || task.attemptCount !== own.length
    if (!taskChanged) continue
    task.currentAttemptId = expectedId
    task.status = expectedStatus
    task.attemptCount = own.length
    if (at !== '') task.updatedAt = at
  }
  for (const attempt of attempts) {
    const budget = normalizedBudgetOf(attempt)
    if (attempt.budget === budget) continue
    attempt.budget = budget
  }
}

/** One attempt as a caller reads it; the stored record is the source, this is only a view. */
function attemptSummaryOf(attempt) {
  if (!isPlainObject(attempt)) return null
  const budget = normalizedBudgetOf(attempt)
  return {
    attemptId: textOf(attempt.attemptId),
    taskId: textOf(attempt.taskId),
    requestId: textOf(attempt.requestId),
    role: textOf(attempt.role),
    stage: textOf(attempt.stage),
    part: attempt.part ?? null,
    round: Number.isInteger(attempt.round) ? attempt.round : null,
    policyId: textOf(attempt.policyId),
    taskBookPath: textOf(attempt.taskBookPath),
    taskBookSha12: textOf(attempt.taskBookSha12),
    session: textOf(attempt.session),
    channel: textOf(attempt.channel),
    status: textOf(attempt.status),
    startState: textOf(attempt.startState) || 'unknown',
    endReason: textOf(attempt.endReason),
    replacedBy: textOf(attempt.replacedBy),
    reserved: budget.reserved,
    spent: budget.spent,
    createdAt: textOf(attempt.createdAt),
    startedAt: textOf(attempt.startedAt),
    receivedAt: textOf(attempt.receivedAt),
    endedAt: textOf(attempt.endedAt),
    releasedAt: textOf(attempt.releasedAt),
    result: isPlainObject(attempt.result)
      ? { path: textOf(attempt.result.path), sha12: textOf(attempt.result.sha12), at: textOf(attempt.result.at) }
      : null,
    lateReceipts: Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts.length : 0
  }
}

/** One task as a caller reads it. */
function taskSummaryOf(task) {
  if (!isPlainObject(task)) return null
  return {
    taskId: textOf(task.taskId),
    role: textOf(task.role),
    stage: textOf(task.stage),
    part: task.part ?? null,
    round: Number.isInteger(task.round) ? task.round : null,
    status: textOf(task.status),
    currentAttemptId: textOf(task.currentAttemptId) || null,
    attemptCount: Number.isInteger(task.attemptCount) ? task.attemptCount : 0,
    createdAt: textOf(task.createdAt),
    updatedAt: textOf(task.updatedAt)
  }
}

/**
 * Rebuild what the written records say about one Slice, without changing anything.
 *
 * Without an attempt number this is the whole-Slice view; with one, the view also names that attempt.
 * A missing attempt is reported as `known: false` with a warning: not finding a record does not prove
 * the dispatch never started, so the caller has to check the host and the work tree first.
 * @param slice - one Slice record of the module document
 * @param attemptId - the attempt to look at, or null for the whole Slice
 * @returns `{ sliceId, attemptId, known, attempt, activeAttemptId, tasks, attempts, budget, notes }`
 */
export function attemptViewOf(slice, attemptId = null) {
  const { tasks, attempts } = attemptListsOf(slice)
  const wanted = textOf(attemptId)
  const found = wanted === '' ? null : (attempts.find((item) => textOf(item?.attemptId) === wanted) ?? null)
  const usage = budgetUsageOf(attempts)
  const limit = dispatchLimitOf(policyOf(slice))
  const active = attempts.filter((attempt) => ACTIVE_STATUSES.includes(textOf(attempt?.status)))
  const notes = []
  if (wanted !== '' && found === null) {
    notes.push(`记录里查不到尝试 ${wanted}：查不到不等于它没有启动过，先核对宿主和现场，`
      + '不要据此重复派发或释放预占')
  }
  for (const attempt of attempts) {
    if (textOf(attempt?.status) !== 'cancelled') continue
    if (attempt?.budget?.reserved !== true) continue
    notes.push(`尝试 ${textOf(attempt.attemptId)} 取消时没能证实没有启动，预占没有释放，额度仍算占用`)
  }
  return {
    sliceId: textOf(slice?.id),
    attemptId: wanted === '' ? null : wanted,
    known: wanted === '' || found !== null,
    attempt: found === null ? null : attemptSummaryOf(found),
    activeAttemptId: active.length > 0 ? textOf(active[active.length - 1]?.attemptId) : null,
    tasks: tasks.map(taskSummaryOf).filter((item) => item !== null),
    attempts: attempts.map(attemptSummaryOf).filter((item) => item !== null),
    budget: {
      limit,
      reserved: usage.reserved,
      spent: usage.spent,
      used: usage.used,
      left: Math.max(0, limit - usage.used)
    },
    notes
  }
}

/**
 * Apply one attempt event to one Slice record.
 *
 * The input slice is never mutated: the returned `nextSlice` is a copy, and `changed` is exactly whether
 * that copy differs from the input. A rejected event throws a Chinese sentence; a retry of an operation
 * that already landed returns `changed: false` so the caller does not write the module again.
 * @param slice - one Slice record of the module document
 * @param event - `{ op, at?, ... }`; the fields depend on the operation
 * @returns `{ nextSlice, changed }`
 */
export function applyAttempt(slice, event = {}) {
  const payload = isPlainObject(event) ? event : {}
  const op = textOf(payload.op)
  if (!ATTEMPT_OPS.includes(op)) {
    fail(`参数 op 必须是 ${ATTEMPT_OPS.join(' / ')} 之一`)
  }
  const { tasks, attempts } = attemptListsOf(slice)
  const policy = policyOf(slice)
  const at = textOf(payload.at)
  const next = cloneOf(slice)
  const nextLists = attemptListsOf(next)
  if (op === 'register') {
    registerAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, policy, event: payload, at })
  } else if (op === 'started') {
    startAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, event: payload, at })
  } else if (op === 'receive') {
    receiveAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, event: payload, at })
  } else if (op === 'cancel') {
    cancelAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, event: payload, at })
  } else {
    reconcileAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, at })
  }
  return { nextSlice: next, changed: JSON.stringify(next) !== JSON.stringify(slice) }
}

/** The clock value of one action context, as a timestamp string. */
function nowTextOf(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** The Slice one action call names, refusing a module that does not hold it. */
function sliceOf(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === sliceId)
  if (slice === undefined) fail(`模块里没有 ${sliceId} 这一片；先用 status 核对当前模块`)
  return slice
}

/** The Slice one action call names, after refusing a present but unreadable delivery record. */
function protocolSliceOf(module, sliceId) {
  const slice = sliceOf(module, sliceId)
  if (!isTeamDelivery(slice)) {
    if (slice.deliveryV2 !== undefined && slice.deliveryV2 !== null) {
      fail(`${sliceId} 的交付记录读不出来，不能登记或核对交付尝试；先核对 module.json，`
        + '不要按旧流程继续，也不要在这个记录上读写')
    }
    fail(`${sliceId} 没有交付协议记录（deliveryV2），delivery-attempt 只用于走团队交付协议的片；`
      + '旧片请按现有动作继续，这个动作不会悄悄忽略')
  }
  return slice
}

/** What the host seam says about one attempt; anything unreadable is "unknown". */
async function hostStartStateOf(context, call) {
  const seam = context?.deliveryAttemptStart
  if (typeof seam !== 'function') return 'unknown'
  let answer
  try {
    answer = await seam({
      moduleDir: call.moduleDir,
      sliceId: textOf(call.sliceId),
      taskId: textOf(call.taskId),
      attemptId: textOf(call.attemptId),
      op: textOf(call.op)
    })
  } catch {
    return 'unknown'
  }
  if (typeof answer === 'string' && answer.trim() !== '') {
    const text = answer.trim()
    if (text === 'started' || text === 'not-started' || text === 'unknown') return text
  }
  if (typeof answer === 'boolean') return answer ? 'started' : 'not-started'
  return 'unknown'
}

/**
 * The verified receipt of one `receive` call: the file is read here so the fingerprint is of real bytes,
 * and a receipt that names a different fingerprint than the file really has is refused.
 */
async function verifiedReceiptOf(call) {
  let receipt = null
  if (call.receipt !== undefined && call.receipt !== null && call.receipt !== '') {
    receipt = parseReceipt(call.receipt)
  }
  const named = textOf(receipt?.artifactPath)
  const given = textOf(call.resultPath)
  if (named !== '' && given !== '' && pathKey(resolveAbsolute(named)) !== pathKey(resolveAbsolute(given))) {
    fail('参数 resultPath 和 receipt.artifactPath 指的不是同一份文件；一次收件只认一个产物')
  }
  const path = named !== '' ? named : given
  if (path === '') fail('receive 需要这次交回的产物：传 receipt（带 artifactPath）或 resultPath')
  const file = resolveAbsolute(path)
  let bytes
  try {
    bytes = await readFile(file)
  } catch (error) {
    fail(`读不到这次交付的产物 ${file}（${error?.code ?? error?.message ?? '未知错误'}）；`
      + '请先确认子智能体真的写到了这个路径，再把完整绝对路径放进回执或 resultPath')
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sha12 = sha256.slice(0, 12)
  const claimed = textOf(receipt?.artifactSha12)
  if (claimed !== '' && claimed !== sha12) {
    fail(`回执里的 artifactSha12 和文件实际字节对不上（回执 ${claimed}，文件 ${sha12}）；`
      + '文件可能被改过或指错了旧文件，请让子智能体核对路径后重新交回')
  }
  return { path: file, sha256, sha12 }
}

/**
 * The session one `register` call records, refusing a name that is not the session making the call.
 *
 * The dispatch belongs to the conversation that ran this action; a caller that types another session
 * in could otherwise file somebody else's dispatch as its own attempt, and the start binding would
 * then look for the wrong parent. Only a host that cannot name the calling session falls back to the
 * parameter.
 * @param call - tool parameters
 * @param context - action context (`exec.agent.id` names the calling session)
 * @returns the session id the attempt records
 */
function registeredSessionOf(call, context) {
  const caller = textOf(context?.exec?.agent?.id)
  const given = textOf(call.session)
  if (caller === '') return given
  if (given !== '' && given !== caller) {
    fail('登记的会话必须是调用这次动作的会话，别的会话的派发不能算作它的尝试；'
      + `这次调用来自会话 ${caller}，参数里写的是 ${given}`)
  }
  return caller
}

/**
 * The task book one `register` call names, checked against the bytes really on disk.
 *
 * A wrong fingerprint would silently turn every later start binding into "unknown" and stop the whole
 * protocol without a single error, so a register that names a task book has to prove it: the file must
 * be readable and the sha256 of its real bytes must start with the fingerprint the caller passed. A
 * call that names neither is left as it is; one that names only half of the pair cannot be checked.
 * @param call - tool parameters (`taskBookPath`, `taskBookSha12`)
 * @returns `{ path, sha12 }` as the attempt records them
 */
async function verifiedTaskBookOf(call) {
  const path = textOf(call.taskBookPath)
  const sha12 = textOf(call.taskBookSha12)
  if (path === '' && sha12 === '') return { path: '', sha12: '' }
  if (path === '' || sha12 === '') {
    fail('参数 taskBookPath 和 taskBookSha12 要么都传，要么都不传：只传一个就没法核对任务书')
  }
  const file = resolveAbsolute(path)
  let bytes
  try {
    bytes = await readFile(file)
  } catch (error) {
    fail(`读不到这次派发的任务书 ${file}（${error?.code ?? error?.message ?? '未知错误'}）；`
      + '任务书指纹对不上，可能改过或指错文件，先核对路径再登记')
  }
  const actual = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  if (actual !== sha12.toLowerCase()) {
    fail(`任务书指纹对不上（参数是 ${sha12}，文件实际是 ${actual}），可能改过或指错文件；`
      + '这种情况下后面每一次启动绑定都会回「未知」，先核对路径和指纹再登记')
  }
  return { path, sha12 }
}

/** The event one action call describes; verified inputs are prepared here, never inside the pure function. */
async function eventOf(call, context) {
  const op = textOf(call.op)
  if (!ATTEMPT_OPS.includes(op)) fail(`参数 op 必须是 ${ATTEMPT_OPS.join(' / ')} 之一`)
  const at = nowTextOf(context)
  const base = { op, at, taskId: textOf(call.taskId), attemptId: textOf(call.attemptId) }
  if (op === 'register') {
    const taskBook = await verifiedTaskBookOf(call)
    return {
      ...base,
      requestId: textOf(call.requestId),
      role: textOf(call.role),
      stage: textOf(call.stage),
      part: call.part,
      round: call.round,
      taskBookPath: taskBook.path,
      taskBookSha12: taskBook.sha12,
      session: registeredSessionOf(call, context),
      channel: textOf(call.channel) || 'builtin'
    }
  }
  if (op === 'started' || op === 'cancel') {
    return { ...base, startState: await hostStartStateOf(context, call) }
  }
  if (op === 'receive') {
    return { ...base, receipt: await verifiedReceiptOf(call), startState: await hostStartStateOf(context, call) }
  }
  return base
}

/** Put the applied slice back into the module draft the store is about to publish. */
function replaceSliceOf(draft, nextSlice) {
  const slices = Array.isArray(draft?.slices) ? draft.slices : []
  const index = slices.findIndex((item) => textOf(item?.id) === textOf(nextSlice?.id))
  if (index < 0) fail('这一片在写回时找不到了；重新读一次状态后再调用')
  // This action records attempts only: a Slice status change here would mean a stage advanced by
  // accident, which is exactly what the action must never do.
  if (textOf(slices[index].status) !== textOf(nextSlice.status)) {
    fail('内部错误：登记交付尝试不能改变 Slice 状态')
  }
  slices[index] = nextSlice
}

/** One Chinese summary line about what the call really changed. */
function textOfAnswer({ op, event, view, changed }) {
  const shown = view.attemptId ?? (view.attempt?.attemptId || '')
  if (op === 'register') {
    const id = view.attempts.find((item) => item.requestId === textOf(event.requestId))?.attemptId ?? ''
    if (!changed) return `这次登记已经记过：重试键 ${textOf(event.requestId)} 复用了原来的尝试 ${id}，没有重复预占额度。`
    const budget = view.budget
    return `已登记交付尝试 ${id}（任务 ${textOf(event.taskId)}），预占 1 次派发；`
      + `当前额度：已预占 ${budget.reserved} 次、已耗 ${budget.spent} 次、上限 ${budget.limit} 次。`
  }
  if (!changed) {
    if (op === 'receive') return `尝试 ${shown} 的这份结果已经收过（同一份字节），这次没有改动记录。`
    if (op === 'reconcile') return '记录与重建出来的视图一致，这次不需要改动。'
    return `这次 ${op} 事件没有带来新的变化，记录不变。`
  }
  if (op === 'started') {
    const startState = view.attempt?.startState
    if (startState === 'started') {
      return `已记录交付尝试 ${shown} 的实际启动，预占转为已耗；它现在是在途尝试。`
    }
    return `交付尝试 ${shown} 的启动情况还不清楚：预占继续保留，没有转成已耗；`
      + '先核对宿主和现场，确认之前不要重复派发。'
  }
  if (op === 'receive') {
    if (view.attempt?.status === 'received') {
      const taken = `已收下交付尝试 ${shown} 的结果（${view.attempt.result?.path ?? '路径已记下'}）。`
      // The sentence is about a start nobody witnessed, so a start already proven earlier keeps its
      // plain answer; only an attempt whose start is still unknown is settled on the receipt alone.
      if (view.attempt?.startState === 'unknown') {
        return `${taken}宿主没有给出这次启动的凭据，只按回执结账；启动时间留空。`
      }
      return taken
    }
    const closed = `尝试 ${shown} 已经结束（${view.attempt?.status ?? '已关闭'}）`
    const lateCount = view.attempt?.lateReceipts ?? 0
    if (lateCount > 1) {
      return `${closed}：这次是另一份字节，只作第 ${lateCount} 条迟到历史记下，`
        + '不替换已收的结果，也不动当前候选。'
    }
    return `${closed}，这份结果只记一条迟到历史，不接纳为产物。`
  }
  if (op === 'cancel') {
    const attempt = view.attempt
    if (textOf(attempt?.releasedAt) !== '') {
      return `已关闭的交付尝试 ${shown} 这次证实没有启动：预占已释放，额度回到可用。`
    }
    if (attempt?.reserved === true) {
      return `已关闭交付尝试 ${shown}，但启动情况不明，预占没有释放，额度仍算占用。`
    }
    if (attempt?.startState === 'not-started') {
      return `已关闭交付尝试 ${shown}：宿主证实它没有启动，预占已经释放。`
    }
    return `已关闭交付尝试 ${shown}：它已经启动，额度不退。`
  }
  if (op === 'reconcile') {
    const lines = [`已按记录重建交付尝试的任务指针和额度视图（${view.attempts.length} 次尝试，`
      + `已预占 ${view.budget.reserved} 次、已耗 ${view.budget.spent} 次、上限 ${view.budget.limit} 次）。`]
    for (const note of view.notes) lines.push(note)
    return lines.join('\n')
  }
  return '交付尝试记录已更新。'
}

/**
 * The `delivery-attempt` action.
 *
 * The pilot switch and the protocol record are both required: a call with no pilot injection, or a call
 * on a Slice without the team delivery record, stops with a sentence instead of being silently ignored.
 * Every write goes through `updateModule` with the revision that was read; a version conflict makes the
 * call read again and judge the event against the fresh records, so nothing is overwritten and no
 * already-landed step is played a second time.
 * @param call - tool parameters (`moduleDir`, `sliceId`, `op`, and the fields the operation needs)
 * @param context - action context (`deliveryPilot`, `deliveryAttemptStart`, `now`, `exec`)
 * @returns the action result with `view` and a Chinese summary
 */
export async function deliveryAttempt(call, context) {
  if (context?.deliveryPilot !== true) {
    fail('delivery-attempt 只在隔离练习里可用：工具没有用 deliveryPilot 打开这次练习，'
      + '正式流程请按现有动作继续，不要用这个动作登记交付尝试')
  }
  const sliceId = textOf(call.sliceId)
  if (sliceId === '') fail('delivery-attempt 需要 sliceId')
  const op = textOf(call.op)
  if (!ATTEMPT_OPS.includes(op)) fail(`参数 op 必须是 ${ATTEMPT_OPS.join(' / ')} 之一`)
  if (op !== 'register' && op !== 'reconcile' && textOf(call.attemptId) === '') {
    fail(`op ${op} 需要 attemptId：先按返回的编号找到这次尝试`)
  }
  const moduleDir = String(call.moduleDir ?? '')
  const event = await eventOf(call, context)
  for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
    const module = await readModule(moduleDir)
    const slice = protocolSliceOf(module, sliceId)
    const applied = applyAttempt(slice, event)
    if (!applied.changed) {
      return answerOf({ op, slice, revision: module.revision, changed: false, event })
    }
    let written = null
    try {
      written = await updateModule(moduleDir, module.revision, (draft) => {
        const live = protocolSliceOf(draft, sliceId)
        const again = applyAttempt(live, event)
        if (!again.changed) throw NOTHING_TO_CHANGE
        replaceSliceOf(draft, again.nextSlice)
      })
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) continue
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
    const saved = sliceOf(written.module, sliceId)
    return answerOf({ op, slice: saved, revision: written.module.revision, changed: true, event })
  }
  fail('这个模块一直被别的会话改，试了几次还是没写回去；请重新读一次状态后再调用 delivery-attempt')
}

/** Build the action answer from the published records. */
function answerOf({ op, slice, revision, changed, event }) {
  const wanted = op === 'register' ? '' : textOf(event.attemptId)
  const view = attemptViewOf(slice, wanted)
  const attemptId = op === 'register'
    ? (view.attempts.find((item) => item.requestId === textOf(event.requestId))?.attemptId ?? '')
    : textOf(event.attemptId)
  const text = textOfAnswer({ op, event, view, changed })
  return {
    ok: true,
    action: DELIVERY_ATTEMPT_ACTION,
    op,
    sliceId: textOf(slice?.id),
    attemptId,
    changed,
    revision,
    view,
    text
  }
}

/** The text a claimed inbox message carries; a child's task input is plain text or text parts. */
function messageTextOf(message) {
  if (!isPlainObject(message)) return ''
  const content = message.content
  if (typeof content === 'string') return content.slice(0, WITNESS_TEXT_LIMIT)
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    if (parts.length >= 8) break
  }
  return parts.join('\n').slice(0, WITNESS_TEXT_LIMIT)
}

/** The child session id a host agent payload names. */
function childIdOf(agent) {
  return textOf(agent?.id) || textOf(agent?.session?.id) || textOf(agent?.sessionId)
}

/**
 * Create the host witness behind the `deliveryAttemptStart` seam.
 *
 * The host publishes `subagent/start`, `subagent/end` and `agent/inbox/claimed`; this witness keeps a
 * bounded, memory-only record of the latest of them, so a long session cannot grow without limit. It is
 * not a second source of delivery state: the module record is read when the seam is asked, and only the
 * host observations that were really seen are used.
 *
 * The answer is `started` only when a published child start binds to the asked attempt through the
 * task book path and fingerprint that child claimed and the session that registered the attempt;
 * `not-started` only when a claim proves the registered task book version never reached a child;
 * everything else - no witness, no team, an unknown module or attempt - is `unknown`, which keeps the
 * reservation instead of releasing or spending it on a guess.
 * @returns `{ onStart, onEnd, onClaimed, answer, clear }`
 */
export function createDeliveryStartSeam() {
  const starts = new Map()
  const claims = new Map()

  function remember(map, key, value) {
    const id = textOf(key)
    if (id === '') return
    if (map.has(id)) map.delete(id)
    map.set(id, value)
    while (map.size > WITNESS_LIMIT) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  /** The latest host observations that belong to one registered session, newest last. */
  function observedOf(session) {
    const pairs = []
    for (const start of starts.values()) {
      if (textOf(start.parentSessionId) !== session) continue
      pairs.push({ pending: start, claim: claims.get(start.childId) ?? null })
    }
    return pairs.slice(-WITNESS_SESSION_TRIES)
  }

  return {
    /** Remember one published child start. */
    onStart(info) {
      if (!isPlainObject(info)) return
      const childId = childIdOf(info)
      if (childId === '') return
      // A new activation of the same child session is a new run: its old claim no longer belongs to it.
      claims.delete(childId)
      remember(starts, childId, {
        childId,
        parentSessionId: textOf(info.parentSessionId),
        runId: textOf(info.runId),
        at: Date.now()
      })
    },

    /** A published child ended; its start stays as evidence, because the attempt it proves may still be open. */
    onEnd(info) {
      if (!isPlainObject(info)) return
      const childId = childIdOf(info)
      if (childId === '') return
      const start = starts.get(childId)
      if (start === undefined) return
      start.endedAt = Date.now()
    },

    /** Remember the task input one child claimed. */
    onClaimed(payload) {
      if (!isPlainObject(payload)) return
      const childId = childIdOf(payload.agent)
      if (childId === '') return
      const text = messageTextOf(payload.message)
      if (text === '') return
      const start = starts.get(childId)
      remember(claims, childId, {
        childId,
        parentSessionId: textOf(start?.parentSessionId),
        text,
        turn: Number.isSafeInteger(payload.turn) ? payload.turn : null,
        at: Date.now()
      })
    },

    /**
     * Answer what the host can prove about one attempt's real start.
     * @param request - `{ moduleDir, sliceId, taskId, attemptId }` from the action seam
     * @returns `'started'` / `'not-started'` / `'unknown'`
     */
    async answer({ moduleDir, sliceId, taskId, attemptId } = {}) {
      const dir = textOf(moduleDir)
      const wantedSlice = textOf(sliceId)
      const wantedAttempt = textOf(attemptId)
      if (dir === '' || wantedSlice === '' || wantedAttempt === '') return 'unknown'
      let module = null
      try {
        module = await readModule(dir)
      } catch {
        return 'unknown'
      }
      const slice = (Array.isArray(module?.slices) ? module.slices : [])
        .find((item) => textOf(item?.id) === wantedSlice)
      if (!isTeamDelivery(slice)) return 'unknown'
      const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
      const attempt = attempts.find((item) => textOf(item?.attemptId) === wantedAttempt)
      if (attempt === undefined) return 'unknown'
      const wantedTask = textOf(taskId)
      if (wantedTask !== '' && textOf(attempt.taskId) !== wantedTask) return 'unknown'
      const session = textOf(attempt.session)
      if (session === '') return 'unknown'
      let verdict = 'unknown'
      for (const evidence of observedOf(session)) {
        const state = attemptStartStateOf({ attempts, attemptId: wantedAttempt, evidence })
        if (state === 'started') return 'started'
        if (state === 'not-started') verdict = 'not-started'
      }
      return verdict
    },

    /** Drop every observation; a disposed plugin must not keep host facts in memory. */
    clear() {
      starts.clear()
      claims.clear()
    }
  }
}
