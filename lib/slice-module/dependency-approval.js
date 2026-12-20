/**
 * Per-item approval of the dependencies one Slice stops waiting for.
 *
 * A Slice whose dependency ended without delivering (taken back or given up) can only continue when the
 * user agrees to stop waiting for it. One quote covering several of them at once would turn one answer
 * into a batch stamp, so a batch that contains a real V2 record is asked item by item through the
 * trusted host question seam - one question per request, each bound to the dependency it names, in the
 * order the Slice itself depends on them. Nothing is written while the questions are open: the answers
 * are collected first and published once, by one compare-and-swap write that records only the items the
 * user really approved.
 *
 * A single item, and a batch in which neither the Slice nor any of its ended dependencies runs the
 * delivery protocol, keep the existing path: one quote, no question, one write.
 */

import { readModule } from './store.js'
import { damagedDeliveryRecordOf, damagedDependencyProblemOf, deliveryProblemOf, isTeamDelivery } from './delivery-contract.js'
import { deliveryBusinessGrantOf } from './delivery-attempt.js'

const PREFIX = 'slice_module：'

/** Dependency states that no later delivery can come from: reverted or given up by the user. */
export const ENDED_DEPENDENCY_STATUSES = ['abandoned', 'reverted']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

/** One ended dependency status, said the way the question shows it. */
function endedStatusTextOf(status) {
  if (status === 'reverted') return '已退回'
  if (status === 'abandoned') return '已放弃'
  return String(status ?? '未知状态')
}

/**
 * Dependencies of one Slice that ended without delivering (taken back or given up) and were not waived
 * yet. A dependency still in progress is not in this list: it has not ended, so it cannot be waived as
 * gone.
 * @param module - the module document
 * @param slice - the Slice record
 * @returns `[{ id, status }]` in `dependsOn` order
 */
export function unwaivedEndedDependenciesOf(module, slice) {
  const byId = new Map((Array.isArray(module?.slices) ? module.slices : []).map((item) => [item?.id, item]))
  const waivers = isPlainObject(slice?.dependencyWaivers) ? slice.dependencyWaivers : {}
  return (Array.isArray(slice?.dependsOn) ? slice.dependsOn : [])
    .filter((id) => !Object.hasOwn(waivers, id))
    .map((id) => ({ id, status: String(byId.get(id)?.status ?? '') }))
    .filter((entry) => ENDED_DEPENDENCY_STATUSES.includes(entry.status))
}

/** Whether one record really runs the delivery protocol and can still be read. */
function realV2RecordOf(slice) {
  return isPlainObject(slice) && isTeamDelivery(slice) && deliveryProblemOf(slice) === null
}

/**
 * Whether this batch has to be approved item by item.
 *
 * One item is always the existing single answer. A batch of several items keeps the existing path too
 * while neither the Slice nor any of its ended dependencies runs the delivery protocol, so an
 * old-generation Slice is never asked a question it never had. `reviewFlow: 2` is not V2: only a
 * readable delivery record counts, and a record that exists but cannot be read is treated like a V2 one
 * (it asks instead of waiving in one stamp).
 * @param options - `{ module, slice, entries }`
 * @returns true when the batch must be asked one question per item
 */
export function perItemApprovalRequiredOf({ module, slice, entries }) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length < 2) return false
  if (realV2RecordOf(slice) || damagedDeliveryRecordOf(slice)) return true
  const byId = new Map((Array.isArray(module?.slices) ? module.slices : []).map((item) => [item?.id, item]))
  return list.some((entry) => {
    const dependency = byId.get(entry?.id)
    return realV2RecordOf(dependency) || damagedDeliveryRecordOf(dependency)
  })
}

/**
 * Refuse a batch that would let a Slice go on while one of its direct dependencies carries a delivery
 * record this version cannot read.
 *
 * Asking such an item one more question would only turn an unreadable record into a waiver: the same
 * judgement the start and the dispatch entries run is therefore applied before the first question is
 * asked, and again on the record the write really publishes.
 * @param options - `{ module, slice, sliceId }`
 * @throws when a direct dependency of the Slice carries an unreadable delivery record
 */
export function assertDependencyWaivable({ module, slice, sliceId }) {
  const problem = damagedDependencyProblemOf(module, slice, sliceId)
  if (problem !== null) fail(problem)
}

/**
 * The one approval question for one dependency of this call.
 *
 * The question names exactly the dependency it is about and nothing else, so an answer borrowed from
 * another question cannot match it. Its id carries the host call id and the dependency id, which is what
 * binds the answer to this call and to this item.
 * @param options - `{ module, slice, entry, callId, revision, userQuote }`
 * @returns the single approval question
 */
export function dependencyApprovalQuestionOf({ module, slice, entry, callId, revision, userQuote }) {
  const sliceId = textOf(slice?.id)
  const dependencyId = textOf(entry?.id)
  const approveLabel = `同意 ${sliceId} 不再等 ${dependencyId}`
  const rejectLabel = `不同意 ${sliceId} 不再等 ${dependencyId}`
  const statusText = endedStatusTextOf(entry?.status)
  const detail = [
    `模块：${String(module?.name ?? '')}`,
    `计划代次：${Number.isInteger(module?.planGeneration) ? module.planGeneration : 1}`,
    `当前版本：${revision}（写入后成为 ${revision + 1}）`,
    `要继续的片：${sliceId}（现在${String(slice?.status ?? '未知状态')}）`,
    `这一项依赖：${dependencyId}（${statusText}，已经结束且没有交付，等不到它了）`,
    `用户原话：${String(userQuote ?? '')}`,
    `获批后：只把 ${dependencyId} 记为「不再等它」；本次不处理别的依赖，也不解除任何别的停下。`,
    '只有明确同意才记这一项；弃答、拒绝、中断或期间现场变化都不写、不复用。'
  ].join('\n')
  return {
    id: `${callId}#dep:${dependencyId}`,
    header: '依赖豁免',
    question: `是否同意 ${sliceId} 不再等待已经结束且没有交付的依赖 ${dependencyId}（${statusText}）？`,
    detail,
    options: [
      { label: approveLabel, description: `只把 ${dependencyId} 记为不再等待；其他依赖不受影响` },
      { label: rejectLabel, description: `不豁免 ${dependencyId}；这一项仍然挡住 ${sliceId}` }
    ],
    intent: { kind: 'approval', approve: approveLabel, reject: rejectLabel }
  }
}

/**
 * Read the answer to one approval question strictly.
 *
 * The answer has to name that exact question once, with exactly one of its own two labels and no extra
 * text. A missing, extra, duplicated, foreign or pending answer stops the whole batch; a rejection is a
 * real answer and only leaves this one item unwaived.
 * @param question - the one approval question this call asked
 * @param answer - the host answer object
 * @returns `{ ok, approved, problem }`
 */
export function dependencyApprovalAnswerOf(question, answer) {
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
    return { ok: false, approved: false, problem: '宿主返回的审批答复格式不对；这次没有写任何状态' }
  }
  if (answer.pending === true) {
    return { ok: false, approved: false, problem: '审批没有在本次调用里完成（没有返回明确答复）；这次没有写任何状态' }
  }
  if (answer.answers.length === 0) {
    return { ok: false, approved: false, problem: '审批没有回答本次问题（弃答）；这次没有写任何状态' }
  }
  if (answer.answers.length !== 1) {
    return { ok: false, approved: false, problem: '审批答复必须只对应本次唯一问题的一条回答（多答无效）；这次没有写任何状态' }
  }
  const item = answer.answers[0]
  if (!isPlainObject(item) || item.id !== question.id) {
    return { ok: false, approved: false, problem: '审批答复不是针对本次唯一问题；这次没有写任何状态' }
  }
  const custom = item.custom
  if (custom !== undefined && custom !== null && (typeof custom !== 'string' || custom.trim() !== '')) {
    return { ok: false, approved: false, problem: '审批答复带了额外文字，不是这道审批问题的明确选项；这次没有写任何状态' }
  }
  if (!Array.isArray(item.selected) || item.selected.length !== 1) {
    return { ok: false, approved: false, problem: '审批答复必须明确二选一，不能多选、空选或自相矛盾；这次没有写任何状态' }
  }
  const chosen = item.selected[0]
  if (chosen === question.intent.approve) return { ok: true, approved: true, problem: '' }
  if (chosen === question.intent.reject) return { ok: true, approved: false, problem: '' }
  return { ok: false, approved: false, problem: '审批答复选择了这道问题没有提供的选项（不能借用别的用途的答复）；这次没有写任何状态' }
}

/** A readable refusal when the host approval call itself failed or was interrupted. */
export function dependencyAskFailureOf(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? error ?? '').trim()
  const suffix = message === '' ? '' : `（${message}）`
  if (code === 'DELEGATED_CALLER') {
    return '宿主认为这次调用来自委派/子智能体，不能替当前活根会话审批；这次没有写任何状态'
  }
  if (code === 'CALLER_NOT_LIVE') {
    return '调用者不是当前活的根会话，宿主拒绝了这次人工审批；这次没有写任何状态'
  }
  if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
    return `审批没有拿到明确同意${suffix}；这次没有写任何状态`
  }
  return `宿主没能完成这次依赖豁免审批${suffix}；这次没有写任何状态`
}

/**
 * Ask the user about every item of one batch, one question at a time.
 *
 * Every answer is checked against the question it answers before the next one is asked, so a broken
 * second answer stops the batch while it is still empty: no earlier answer is recorded, and the state
 * write happens only after the last question. The batch the answers are bound to is re-read from disk
 * afterwards, and the caller re-checks it again inside the write.
 * @param options - `{ moduleDir, module, slice, sliceId, entries, userQuote, context, revision }`
 * @returns `{ approved, rejected, asked, callId, gate }`; `gate` is the trusted project-authorization
 *   gate of a V2 Slice, or null
 * @throws when the trusted seam, the caller identity, the project authorization or one answer is missing
 */
export async function askEndedDependencyApprovals({
  moduleDir, module, slice, sliceId, entries, userQuote, context, revision
}) {
  assertDependencyWaivable({ module, slice, sliceId })
  const exec = isPlainObject(context?.exec) ? context.exec : {}
  const service = isPlainObject(context?.deliveryChoice) && typeof context.deliveryChoice.ask === 'function'
    ? context.deliveryChoice
    : null
  const callId = textOf(exec.callId)
  const agent = isPlainObject(exec.agent) && textOf(exec.agent.id) !== '' ? exec.agent : null
  if (service === null || callId === '' || agent === null) {
    fail(`${sliceId} 这次要逐项批准的依赖有 ${entries.length} 项，其中带正式 V2 记录：`
      + '必须由当前活根会话通过受信审批能力逐项回答；'
      + (service === null ? '当前工具实例没有安装受信审批能力' : '宿主没有给出本次调用的 callId 或调用者身份')
      + '。这次没有写任何状态')
  }
  // The human answer is not a project permission: a V2 Slice asks the same trusted project-authorization
  // boundary every controlled delivery write asks, at the entrance and again inside the write.
  let gate = null
  if (isTeamDelivery(slice)) {
    const grant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
    if (grant.problem !== '') {
      fail(`${sliceId} 这次逐项依赖豁免没有通过项目授权入口核对（${grant.problem}）；这次没有发起审批，也没有写任何状态`)
    }
    gate = grant.gate
  }
  const approved = []
  const rejected = []
  const asked = []
  for (const entry of entries) {
    if (exec.signal?.aborted === true) fail('这次调用在发起依赖审批前已经中断；这次没有写任何状态')
    const question = dependencyApprovalQuestionOf({ module, slice, entry, callId, revision, userQuote })
    let answer
    try {
      answer = await service.ask({ agent, signal: exec.signal, questions: [question] })
    } catch (error) {
      fail(dependencyAskFailureOf(error))
    }
    if (exec.signal?.aborted === true) fail('审批过程中这次调用被中断（signal 已中止）；这次答复作废，没有写任何状态')
    const verdict = dependencyApprovalAnswerOf(question, answer)
    if (!verdict.ok) fail(verdict.problem)
    asked.push({ id: entry.id, questionId: question.id, approved: verdict.approved })
    if (verdict.approved) approved.push(entry.id)
    else rejected.push(entry.id)
  }
  // The answers were given for the module version and the dependency states that were read before the
  // questions; a state that moved in the meantime makes every answer stale.
  let after
  try {
    after = await readModule(moduleDir)
  } catch (error) {
    fail(`审批期间读不到模块状态（${String(error?.message ?? error)}）；这次答复作废，没有写任何状态`)
  }
  if (after.revision !== revision) {
    fail(`审批期间模块版本发生了变化（${revision} → ${after.revision}）；这次答复作废，没有写任何状态，也不复用`)
  }
  assertDependencyApprovalCurrent({ original: after, sliceId, entries })
  if (exec.signal?.aborted === true) fail('审批结束后这次调用被中断（signal 已中止）；这次答复作废，没有写任何状态')
  return { approved, rejected, asked, callId, gate }
}

/**
 * The locked source record still has to carry exactly the batch the answers were given for.
 *
 * This runs inside the write, on the record the store read under its own lock, right before the
 * document is published and again before every retry: an item that was waived, un-ended or added in the
 * meantime is not the item the user answered about.
 * @param options - `{ original, sliceId, entries }`
 * @throws when the source record no longer names exactly these unwaived ended dependencies
 */
export function assertDependencyApprovalCurrent({ original, sliceId, entries }) {
  if (!isPlainObject(original) || !Array.isArray(original.slices)) {
    fail(`${sliceId} 锁内源记录不可用，不能核对这次逐项审批的关联；这次没有写任何状态`)
  }
  const source = original.slices.find((item) => item?.id === sliceId)
  if (!isPlainObject(source)) {
    fail(`${sliceId} 锁内源记录里找不到要豁免依赖的片；这次没有写任何状态`)
  }
  assertDependencyWaivable({ module: original, slice: source, sliceId })
  const current = unwaivedEndedDependenciesOf(original, source)
  const wanted = (Array.isArray(entries) ? entries : []).map((entry) => ({ id: entry?.id, status: String(entry?.status ?? '') }))
  if (JSON.stringify(current) !== JSON.stringify(wanted)) {
    fail(`${sliceId} 的待豁免依赖在审批期间变了（原来 ${wanted.map((entry) => entry.id).join('、') || '（无）'}，`
      + `现在 ${current.map((entry) => entry.id).join('、') || '（无）'}）；这次答复作废，没有写任何状态`)
  }
}
