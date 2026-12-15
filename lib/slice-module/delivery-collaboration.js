/**
 * Collaboration boundary between the legacy fixed task board and the native team board.
 *
 * The old flow gives every Slice a fixed chain of design / implementation / fix / review tasks and
 * rebuilds the missing slots from `status`. A Slice on the delivery protocol is coordinated by the Lead
 * with the host's own `team_task_*` tools and `send_message`; it gets no such chain, no rebuilt slot and
 * no completion or reopening of a recorded old task. This module is the one place that decides which
 * side a Slice belongs to, so the callers do not grow their own copies of that rule.
 *
 * Nothing here dispatches, writes a board or invents a task: the functions only classify records.
 */

import { deliveryProblemOf } from './delivery-contract.js'
import { checkCollaboration } from './dispatch-check.js'

/** A Slice without a delivery record keeps the old fixed task chain. */
export const COLLABORATION_LEGACY = 'legacy'

/** A Slice on `deliveryV2.schema === 1` is coordinated on the native team board. */
export const COLLABORATION_NATIVE_TEAM = 'native-team'

/** A delivery record that exists but cannot be read must stop, never fall back to the old chain. */
export const COLLABORATION_BROKEN = 'broken'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Which collaboration side one Slice belongs to.
 *
 * A Slice without the field is an old Slice. A Slice whose record is present but unreadable is neither
 * side: treating it as old would run the fixed chain on a new-protocol Slice, so the answer says it is
 * broken and reuses `deliveryProblemOf` (unknown schema, a damaged `schema: 1` record, a bad candidate)
 * instead of growing a second, weaker validity rule here.
 * @param slice - one Slice record of the module document
 * @returns `{ side, problem }`; `problem` is a Chinese sentence for a broken record, null otherwise
 */
export function collaborationSideOf(slice) {
  if (!isPlainObject(slice)) return { side: COLLABORATION_LEGACY, problem: null }
  const problem = deliveryProblemOf(slice)
  if (problem !== null) {
    const id = textOf(slice.id)
    return { side: COLLABORATION_BROKEN, problem: id === '' ? problem : `${id}：${problem}` }
  }
  if (!Object.hasOwn(slice, 'deliveryV2')) return { side: COLLABORATION_LEGACY, problem: null }
  return { side: COLLABORATION_NATIVE_TEAM, problem: null }
}

/**
 * Whether the legacy board helper may still build, complete or reopen fixed tasks for this Slice.
 *
 * Only an old Slice says yes. A Slice on the native team board and a Slice whose record is broken say
 * no: the first is coordinated by the Lead, the second has to be looked at instead of being run as if
 * the record were never there.
 * @param slice - one Slice record of the module document
 * @returns true when the old fixed task chain still belongs to this Slice
 */
export function legacyBoardAllowedOf(slice) {
  return collaborationSideOf(slice).side === COLLABORATION_LEGACY
}

/**
 * Split the slices of a module by collaboration side.
 * @param module - the module document
 * @returns `{ legacy, nativeTeam, broken }`; `broken` entries are `{ sliceId, problem }`
 */
export function collaborationPlanOf(module) {
  const legacy = []
  const nativeTeam = []
  const broken = []
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    const judged = collaborationSideOf(slice)
    if (judged.side === COLLABORATION_NATIVE_TEAM) nativeTeam.push(slice)
    else if (judged.side === COLLABORATION_BROKEN) broken.push({ sliceId: textOf(slice?.id), problem: judged.problem })
    else legacy.push(slice)
  }
  return { legacy, nativeTeam, broken }
}

/** Attempt states that may still be running: a reservation, a run and an unproven start. */
const POSSIBLY_RUNNING_ATTEMPT_STATUSES = Object.freeze(['reserved', 'running', 'unknown'])

/**
 * Delivery tasks of this Slice that may still be running, other than the one about to be registered.
 *
 * Only records count: a task is possibly running when its own record is `active`, or when it has an
 * attempt in one of the reservation / running / undecided states. The request cannot prove that nobody
 * else is working, so nothing here is inferred from names, roles or what a caller says.
 * @param slice - one Slice record of the module document
 * @param taskId - the delivery task the caller is about to register
 * @returns the possibly-running task ids, excluding `taskId`
 */
export function inFlightDeliveryTasksOf(slice, taskId) {
  const wanted = textOf(taskId)
  const tasks = Array.isArray(slice?.deliveryV2?.tasks) ? slice.deliveryV2.tasks : []
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const seen = new Set()
  const found = []
  for (const task of tasks) {
    const id = textOf(task?.taskId)
    if (id === '' || id === wanted || seen.has(id)) continue
    if (textOf(task?.status) !== 'active') continue
    seen.add(id)
    found.push(id)
  }
  for (const attempt of attempts) {
    const id = textOf(attempt?.taskId)
    if (id === '' || id === wanted || seen.has(id)) continue
    if (!POSSIBLY_RUNNING_ATTEMPT_STATUSES.includes(textOf(attempt?.status))) continue
    seen.add(id)
    found.push(id)
  }
  return found
}

/**
 * Whether registering this delivery task starts work beside another task that may still be running.
 * That is the point where several workers may exist at once and the Lead needs the native team board
 * and a way to talk to them; a single, independent dispatch needs neither.
 * @param slice - one Slice record of the module document
 * @param taskId - the delivery task the caller is about to register
 * @returns `{ needed, taskIds }`
 */
export function registerNeedsCollaborationOf(slice, taskId) {
  const taskIds = inFlightDeliveryTasksOf(slice, taskId)
  return { needed: taskIds.length > 0, taskIds }
}

/**
 * Whether one `register` call needs the multi-worker admission, judged on the records this call really
 * holds. A retry key that is already on the record is a replay of a registration that happened before:
 * it adds no worker, so a second delivery task appearing meanwhile must not turn it into a probe.
 * @param slice - one Slice record of the module document
 * @param options - `{ taskId, requestId }`
 * @returns `{ needed, replay, taskIds }`
 */
export function registerAdmissionNeedOf(slice, { taskId, requestId } = {}) {
  const wanted = textOf(requestId)
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  if (wanted !== '' && attempts.some((attempt) => textOf(attempt?.requestId) === wanted)) {
    return { needed: false, replay: true, taskIds: [] }
  }
  const judged = registerNeedsCollaborationOf(slice, taskId)
  return { needed: judged.needed, replay: false, taskIds: judged.taskIds }
}

/**
 * Admission of one registration that would run beside another delivery task: the host must really offer
 * the team board and the message tool to this caller. The check only reads that state: a closed team
 * switch is a refusal, never a switch the plugin turns on, and a service that merely answers `isEnabled`
 * is not the whole board. A replay of an already-registered request needs no check at all.
 * @param options - `{ slice, taskId, requestId, teams, tools, agent }`; the services are the ones the
 *   host resolved for the real calling session
 * @returns `{ needed, replay, ok, problems, notes, taskIds }`; `needed: false` means no second worker is
 *   implied
 */
export async function collaborationAdmissionOf({ slice, taskId, requestId, teams, tools, agent } = {}) {
  const judged = registerAdmissionNeedOf(slice, { taskId, requestId })
  if (!judged.needed) {
    return { needed: false, replay: judged.replay, ok: true, problems: [], notes: [], taskIds: [] }
  }
  const checked = await checkCollaboration({ teams, tools, agent })
  return {
    needed: true,
    replay: false,
    ok: checked.ok,
    problems: checked.problems,
    notes: checked.notes,
    taskIds: judged.taskIds
  }
}

/**
 * The refusal sentence for an admission that found the host unable to coordinate several workers.
 * @param admission - return value of `collaborationAdmissionOf`
 * @param sliceId - Slice being registered
 * @param taskId - delivery task being registered
 * @returns a Chinese sentence naming the running task, the missing capabilities and the fact that
 *   nothing was written or reserved
 */
export function collaborationRefusalTextOf(admission, sliceId, taskId) {
  const running = Array.isArray(admission?.taskIds) ? admission.taskIds.join('、') : ''
  const missing = Array.isArray(admission?.problems) ? admission.problems : []
  return `${textOf(sliceId)} 已经有交付任务 ${running} 可能在途，这次又要登记独立任务 ${textOf(taskId)}：`
    + '这会同时有多人在工作，需要 Lead 用原生团队任务板协调，但这次不具备全部能力'
    + `（${missing.join('；')}）；这次没有登记、没有占额度，能力补齐后重新登记`
}
