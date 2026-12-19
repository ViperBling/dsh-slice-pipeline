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

import { createHash, randomUUID } from 'node:crypto'
import { isAbsolutePath } from '../config.js'
import {
  deliveryPolicyOf, deliveryProblemOf, deliveryWriterMayWrite, inputVersionDigestOf, isTeamDelivery
} from './delivery-contract.js'
import { EXTERNAL_CHANNEL } from './delivery-external.js'
import { checkCollaboration } from './dispatch-check.js'
import { isInside, pathKey, resolveAbsolute } from './fs-utils.js'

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

/* ------------------------------------------------------------------------------------------------
 * Writer boundary admission
 *
 * The collaboration check above only asks whether the Lead can coordinate several workers. It does
 * not make a second writer safe. This half answers one question from host observations and the module
 * records alone: may this built-in dispatch write beside every other potential writer of this module?
 *
 * The rule is conservative on purpose. An attempt without trusted proof that it is read-only is a
 * potential writer, whatever its role, task or status says; a task board entry, a received result, a
 * cancelled attempt and a stop message are not proof that writable processes exited. A second writer is
 * admitted only when the trusted host proves either that every other potential writer has stopped (its
 * writable processes exited and it cannot be reactivated, or it never started and cannot be started
 * again), or that this execution has its own real write roots, output and cache, restricted tools and
 * successful positive / denied negative probes against the other writers and the source work tree.
 * A read-only execution may run beside writers only when the host proves the actual permissions and
 * tools cannot write. Missing, stale or inconsistent observations refuse the dispatch; the caller
 * writes nothing and reserves no allowance.
 * ---------------------------------------------------------------------------------------------- */

/** Kinds of write-boundary admission a trusted observation can produce. */
export const WRITER_BOUNDARY_SINGLE = 'single'
export const WRITER_BOUNDARY_READ_ONLY = 'read-only'
export const WRITER_BOUNDARY_ISOLATED = 'isolated'
export const WRITER_BOUNDARY_RELEASED = 'released'

/** The internal classification of a target observation that is not read-only and not isolated. */
const WRITER_TARGET_WRITER = 'writer'

/** Purposes a host observation is asked for. */
export const WRITER_PURPOSES = Object.freeze(['register', 'start', 'handover', 'stop-check'])

const WRITER_KINDS = Object.freeze([
  WRITER_BOUNDARY_READ_ONLY, WRITER_BOUNDARY_ISOLATED, WRITER_BOUNDARY_RELEASED
])
const WRITER_MODES = Object.freeze(['read-only', 'bounded', 'full'])
const WRITER_SOURCE_HOST = 'host'
const WRITER_SOURCE_FIXTURE = 'isolated-fixture'

/** What a writer check over one module's records and host observations cannot cover. */
export const WRITER_OUT_OF_SCOPE_NOTE = '本模块记录和宿主观察之外的人工写者或其他模块写者不在这次核对范围内，'
  + '不能据此宣称整个仓库已经没有人写'

/** The plan generation of one module document, as the records count it. */
function writerGenerationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** The normalized absolute spelling of one path, or an empty string when it is not absolute. */
function normalizedPathOf(value) {
  const text = textOf(value)
  if (text === '' || !isAbsolutePath(text)) return ''
  return resolveAbsolute(text)
}

/** One list of absolute paths from a host observation, with the sentence that names a bad entry. */
function parseAbsolutePaths(value, field) {
  if (!Array.isArray(value)) return { problem: `${field} 必须是绝对路径列表`, paths: [] }
  const paths = []
  for (const item of value) {
    const normalized = normalizedPathOf(item)
    if (normalized === '') return { problem: `${field} 里有不是绝对路径的项：${String(item)}`, paths: [] }
    paths.push(normalized)
  }
  return { problem: '', paths }
}

/** Whether one raw observation value is present and non-empty. */
function isObjectWithRaw(value) {
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return isPlainObject(value) && Object.keys(value).length > 0
}

/** Whether a value is a parseable ISO time. */
function isValidIsoTime(value) {
  const text = textOf(value)
  return text !== '' && Number.isFinite(Date.parse(text))
}

/** The milliseconds of one valid ISO time, or null. */
function timeMsOf(value) {
  const ms = Date.parse(textOf(value))
  return Number.isFinite(ms) ? ms : null
}

/** The latest valid ISO time of one list, or an empty string when none is valid. */
function latestIsoTimeOf(values) {
  let latest = ''
  let latestMs = -Infinity
  for (const value of Array.isArray(values) ? values : []) {
    const text = textOf(value)
    const ms = timeMsOf(text)
    if (ms === null || ms <= latestMs) continue
    latest = text
    latestMs = ms
  }
  return latest
}

/** Whether two absolute paths are the same directory or one contains the other, including volume roots. */
function pathOverlaps(left, right) {
  if (left === '' || right === '') return false
  return isInside(left, right) || isInside(right, left)
}

/** Deduplicated path comparison keys of one absolute path list. */
function sortedKeysOf(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => normalizedPathOf(value))
    .filter((value) => value !== '')
    .map((value) => pathKey(value)))].sort()
}

/**
 * The comparable fact of one probe snapshot: a hash string, or an explicit absence/presence fact.
 * Plain arbitrary objects are not a snapshot, and object key order never decides whether something
 * changed.
 */
function snapshotFactOf(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return text === '' ? null : { kind: 'hash', value: text }
  }
  if (!isPlainObject(value)) return null
  const state = textOf(value.state)
  const exists = typeof value.exists === 'boolean' ? value.exists : null
  const hash = textOf(value.sha256) || textOf(value.sha) || textOf(value.hash)
  if (state !== '' && !['absent', 'missing', 'present', 'exists'].includes(state)) return null
  if (state === 'absent' || state === 'missing' || exists === false) {
    if (exists === true || hash !== '') return null
    if (state === 'present' || state === 'exists') return null
    return { kind: 'absent' }
  }
  if (hash === '') return null
  if (state !== '' && state !== 'present' && state !== 'exists') return null
  return { kind: 'hash', value: hash }
}

/** Whether two snapshots are the same fact; null when either side is not a checkable snapshot. */
function snapshotEqual(left, right) {
  const first = snapshotFactOf(left)
  const second = snapshotFactOf(right)
  if (first === null || second === null) return null
  return first.kind === second.kind && first.value === second.value
}

/**
 * The actual write area a module document declares: every workspace root it names.
 *
 * This is the server-side part of the answer only. A host observation reports the real roots, output and
 * cache a running execution can reach; this function names the declared work trees that such a private
 * root has to stay outside of. A module without a usable workspace record says so instead of pretending
 * its write area is empty.
 * @param module - the module document
 * @returns `{ workspaces, roots, keys, complete, problem }`
 */
export function moduleWriteAreaOf(module) {
  const raw = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspaces = []
  let complete = true
  for (const [name, workspace] of Object.entries(raw)) {
    const label = textOf(workspace?.name) || name
    const root = normalizedPathOf(workspace?.root)
    if (root === '') {
      complete = false
      workspaces.push({ name: label, root: '', key: '', known: false })
      continue
    }
    workspaces.push({ name: label, root, key: pathKey(root), known: true })
  }
  if (workspaces.length === 0) complete = false
  return {
    workspaces,
    roots: workspaces.filter((item) => item.known).map((item) => item.root),
    keys: workspaces.filter((item) => item.known).map((item) => item.key),
    complete,
    problem: complete ? '' : '模块的工作区记录不完整，判断不了实际写区'
  }
}

/** The recorded start run of one attempt, or an empty string. */
function runIdOfAttempt(attempt) {
  const verified = isPlainObject(attempt?.verifiedRun) ? attempt.verifiedRun : null
  const start = isPlainObject(attempt?.hostStart) ? attempt.hostStart : null
  return textOf(verified?.runId) || textOf(start?.runId)
}

/** The recorded writer boundary of one attempt, or null. */
function writerBoundaryOfAttempt(attempt) {
  return isPlainObject(attempt?.writerBoundary) ? attempt.writerBoundary : null
}

/** The start facts one attempt record carries, and how late an observation about it must be. */
function attemptStartFactsOf(attempt) {
  const boundary = writerBoundaryOfAttempt(attempt)
  const status = textOf(attempt?.status)
  const spent = isPlainObject(attempt?.budget) && attempt.budget.spent === true
  const startedAt = textOf(attempt?.startedAt)
  const hasStart = isPlainObject(attempt?.verifiedRun)
    || isPlainObject(attempt?.hostStart)
    || isPlainObject(attempt?.verifiedPublish)
    || isPlainObject(attempt?.result)
    || spent
    || textOf(attempt?.startState) === 'started'
    || startedAt !== ''
    || status === 'running'
    || status === 'received'
  return {
    hasStart,
    hasPermit: isPlainObject(attempt?.startPermit),
    boundary,
    notBefore: latestIsoTimeOf([
      attempt?.createdAt,
      attempt?.startedAt,
      attempt?.endedAt,
      attempt?.receivedAt,
      attempt?.startPermit?.at,
      attempt?.hostStart?.observedAt,
      attempt?.verifiedRun?.observedAt,
      boundary?.observedAt
    ])
  }
}

/**
 * Every record-level writer that might still change this module's write area.
 *
 * The list is deliberately wider than `attempt.status`: another Slice that is implementing, fixing or
 * checking (or carries a pending check) may write through its commands even when no attempt of it looks
 * active; a built-in attempt counts whatever its status is, open, received, cancelled or replaced.
 * External attempts are left out because that channel is read-only by protocol; old Slices without a
 * delivery record are only listed through their writing status. No blocker is cleared by a recorded
 * summary alone: every caller still has to observe it for the current request.
 * @param module - the module document
 * @param options - `{ targetSliceId, targetAttemptId, includeTargetSlice, targetCheckRunId,
 *   targetCheckNumber }`; the target attempt itself is not a blocker of itself. `includeTargetSlice` is
 *   used by the stop check: the target Slice's own pending check or a checking state is then a blocker
 *   too, unless it is exactly the check run the caller currently owns (`targetCheckRunId` and its
 *   `targetCheckNumber` both present and matching the live record).
 * @returns `{ blockers, writeArea, generation }`
 */
export function writeBlockersOf(module, {
  targetSliceId = '', targetAttemptId = '',
  includeTargetSlice = false, targetCheckRunId = '', targetCheckNumber = null
} = {}) {
  const generation = writerGenerationOf(module)
  const wantedSlice = textOf(targetSliceId)
  const wantedAttempt = textOf(targetAttemptId)
  const wantedRunId = textOf(targetCheckRunId)
  const blockers = []
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    const sliceId = textOf(slice?.id)
    if (sliceId === '') continue
    const targetSlice = sliceId === wantedSlice
    const pending = isPlainObject(slice?.pendingCheck) ? slice.pendingCheck : null
    const pendingRunId = textOf(pending?.runId)
    // A damaged delivery record is unknown writer state: its attempts cannot be read, so the Slice
    // is listed conservatively as a potential writer instead of being treated as an old Slice.
    const damaged = deliveryProblemOf(slice) !== null
    const sliceHasStart = pending !== null || textOf(slice?.status) === 'checking' || damaged
    const addSliceBlocker = () => blockers.push({
      kind: 'slice',
      sliceId,
      planGeneration: generation,
      status: textOf(slice?.status),
      pendingCheckRunId: pendingRunId,
      damaged,
      hasStart: sliceHasStart,
      hasPermit: false,
      recordedBoundary: null,
      binding: null,
      notBefore: latestIsoTimeOf([pending?.startedAt])
    })
    if (!targetSlice) {
      if (deliveryWriterMayWrite(slice) || pending !== null || damaged) addSliceBlocker()
    } else if (includeTargetSlice === true) {
      // The Slice being checked is normally not a blocker of itself: its own status and pending check
      // are the check's business. The stop check asks whether it still has a check run or a pending
      // record it does not own, and only the exact current run the caller proved it holds is exempt.
      const exactCurrentRun = wantedRunId !== ''
        && pending !== null
        && textOf(slice?.status) === 'checking'
        && pendingRunId === wantedRunId
        && Number.isInteger(targetCheckNumber)
        && Number.isInteger(pending?.n)
        && pending.n === targetCheckNumber
      const targetMayWrite = damaged || pending !== null || textOf(slice?.status) === 'checking'
      if (targetMayWrite && !exactCurrentRun) addSliceBlocker()
    }
    if (!isTeamDelivery(slice)) continue
    const attempts = Array.isArray(slice.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    for (const attempt of attempts) {
      const attemptId = textOf(attempt?.attemptId)
      if (attemptId === '') continue
      if (targetSlice && attemptId === wantedAttempt) continue
      const channel = textOf(attempt?.channel) || 'builtin'
      if (channel === EXTERNAL_CHANNEL) continue
      const startFacts = attemptStartFactsOf(attempt)
      const executionId = textOf(startFacts.boundary?.executionId)
      blockers.push({
        kind: 'attempt',
        sliceId,
        planGeneration: generation,
        attemptId,
        taskId: textOf(attempt?.taskId),
        channel,
        status: textOf(attempt?.status),
        stage: textOf(attempt?.stage),
        role: textOf(attempt?.role),
        runId: runIdOfAttempt(attempt),
        executionId,
        recordedBoundaryKind: textOf(startFacts.boundary?.kind),
        hasStart: startFacts.hasStart,
        hasPermit: startFacts.hasPermit,
        recordedBoundary: startFacts.boundary,
        binding: writerTargetOfAttempt(module, slice, attempt, {
          attemptId,
          executionId
        }),
        notBefore: startFacts.notBefore
      })
    }
  }
  return { blockers, writeArea: moduleWriteAreaOf(module), generation }
}

/** A readable identity of one blocker for the sentences a person reads. */
function describeBlockerOf(blocker) {
  if (blocker?.kind === 'slice') {
    const pending = textOf(blocker.pendingCheckRunId) === '' ? '' : '，还有待处理的检查'
    const damaged = blocker.damaged === true ? '，交付记录读不出来' : ''
    return `片 ${textOf(blocker.sliceId)}（状态 ${textOf(blocker.status) || '未写'}${pending}${damaged}）`
  }
  return `片 ${textOf(blocker?.sliceId)} 的交付尝试 ${textOf(blocker?.attemptId)}`
    + `（任务 ${textOf(blocker?.taskId) || '未写'}，状态 ${textOf(blocker?.status) || '未写'}）`
}

/** One cleared blocker entry for a boundary record. */
function clearedOf(blocker, how, extra = {}) {
  return {
    kind: blocker.kind,
    sliceId: blocker.sliceId,
    ...(blocker.kind === 'attempt' ? { attemptId: blocker.attemptId } : {}),
    how,
    ...extra
  }
}

/**
 * A stable identity key of one admitted writer boundary, for the same-evidence recheck.
 * @param boundary - a `writerBoundary` record, or null
 * @returns the joined key, or an empty string when no verified boundary is present
 */
export function writerBoundaryKeyOf(boundary) {
  if (!isPlainObject(boundary)) return ''
  return JSON.stringify([
    textOf(boundary.kind),
    textOf(boundary.source),
    textOf(boundary.fixtureId),
    textOf(boundary.hostId),
    textOf(boundary.executionId),
    textOf(boundary.digest)
  ])
}

/**
 * The binding facts one dispatch or attempt presents to the writer observation.
 *
 * It is derived from the records, never from request flags: the baseline digest is the frozen input
 * version, the policy is the live delivery policy, and the role lies only for the sentence that names
 * the dispatch, never for deciding whether the execution may write.
 * @param module - the module document
 * @param slice - the Slice record
 * @param attempt - the attempt record or the pure preview of the attempt about to be registered
 * @param options - `{ attemptId, executionId }`; an empty attemptId marks a registration before a
 *   number exists, and the recorded executionId binds a start recheck to the same host execution
 * @returns the target binding object passed to `writerAdmissionOf`
 */
export function writerTargetOfAttempt(module, slice, attempt, {
  attemptId = '', executionId = ''
} = {}) {
  return {
    kind: 'attempt',
    attemptId: textOf(attemptId),
    requestId: textOf(attempt?.requestId),
    taskId: textOf(attempt?.taskId),
    stage: textOf(attempt?.stage),
    role: textOf(attempt?.role),
    channel: textOf(attempt?.channel) || 'builtin',
    sliceId: textOf(slice?.id),
    planGeneration: writerGenerationOf(module),
    baselineDigest: inputVersionDigestOf(attempt?.inputVersion),
    policyId: textOf(attempt?.policyId) || textOf(deliveryPolicyOf(slice)?.policyId),
    session: textOf(attempt?.session),
    executionId: textOf(executionId),
    attemptCreatedAt: textOf(attempt?.createdAt)
  }
}

/** The target binding as it is sent to the host observation seam. */
function targetRequestOf(target) {
  return {
    kind: 'attempt',
    attemptId: textOf(target.attemptId),
    requestId: textOf(target.requestId),
    taskId: textOf(target.taskId),
    stage: textOf(target.stage),
    role: textOf(target.role),
    channel: textOf(target.channel) || 'builtin',
    sliceId: textOf(target.sliceId),
    planGeneration: target.planGeneration,
    baselineDigest: textOf(target.baselineDigest),
    policyId: textOf(target.policyId),
    session: textOf(target.session),
    executionId: textOf(target.executionId),
    attemptCreatedAt: textOf(target.attemptCreatedAt)
  }
}

/** One blocker as it is sent to the host observation seam. */
function blockerRequestOf(blocker) {
  if (blocker.kind === 'slice') {
    return {
      kind: 'slice',
      sliceId: blocker.sliceId,
      planGeneration: blocker.planGeneration,
      status: blocker.status,
      pendingCheckRunId: blocker.pendingCheckRunId,
      damaged: blocker.damaged === true,
      hasStart: blocker.hasStart === true,
      hasPermit: blocker.hasPermit === true
    }
  }
  return {
    kind: 'attempt',
    sliceId: blocker.sliceId,
    planGeneration: blocker.planGeneration,
    attemptId: blocker.attemptId,
    taskId: blocker.taskId,
    channel: blocker.channel,
    status: blocker.status,
    stage: blocker.stage,
    role: blocker.role,
    runId: blocker.runId,
    executionId: blocker.executionId,
    recordedBoundaryKind: blocker.recordedBoundaryKind,
    hasStart: blocker.hasStart === true,
    hasPermit: blocker.hasPermit === true
  }
}

/** The previous boundary summary sent to the host at a start or handover recheck. */
function recordedBoundaryRequestOf(boundary) {
  return {
    kind: textOf(boundary.kind),
    source: textOf(boundary.source),
    fixtureId: textOf(boundary.fixtureId),
    hostId: textOf(boundary.hostId),
    executionId: textOf(boundary.executionId),
    observedAt: textOf(boundary.observedAt),
    digest: textOf(boundary.digest)
  }
}

/** Whether a recorded boundary can be trusted as the evidence a later recheck compares against. */
function recordedBoundaryTrustProblemOf(boundary) {
  if (!isPlainObject(boundary)) return '记录里的写区依据格式不对'
  if (boundary.verified !== true) return '记录里的写区依据没有经过宿主核实'
  if (!WRITER_KINDS.includes(textOf(boundary.kind))) {
    return '记录里的写区依据类型不明（应为 read-only / isolated / released）'
  }
  const source = textOf(boundary.source)
  if (source !== WRITER_SOURCE_HOST && source !== WRITER_SOURCE_FIXTURE) return '记录里的写区依据来源不明'
  if (source === WRITER_SOURCE_FIXTURE && textOf(boundary.fixtureId) === '') {
    return '记录里的隔离夹具依据缺少夹具标识'
  }
  if (textOf(boundary.hostId) === '') return '记录里的写区依据缺少执行主机'
  if (textOf(boundary.executionId) === '') return '记录里的写区依据缺少执行身份'
  if (textOf(boundary.digest) === '') return '记录里的写区依据缺少证据摘要'
  if (!isValidIsoTime(boundary.observedAt)) return '记录里的写区依据缺少有效观测时间'
  return ''
}

/** Why a target binding cannot be judged for this purpose, or an empty string. */
function writerTargetBindingProblemOf(target, purpose) {
  if (!isPlainObject(target)) return '没有给出这次派发的写区绑定（target），不能判断写区'
  if (textOf(target.kind) !== 'attempt') return '写区绑定的类型不是交付尝试'
  if (textOf(target.sliceId) === '') return '写区绑定缺少片编号'
  if (!Number.isInteger(target.planGeneration) || target.planGeneration < 1) return '写区绑定缺少计划代次'
  if (textOf(target.taskId) === '') return '写区绑定缺少交付任务编号'
  if (textOf(target.baselineDigest) === '') return '写区绑定缺少基准版本摘要，绑不住这次派发的输入'
  if (textOf(target.policyId) === '') return '写区绑定缺少交付政策编号'
  if (textOf(target.session) === '') return '写区绑定缺少登记会话'
  if (textOf(target.channel) !== '' && textOf(target.channel) !== 'builtin') {
    return '写区准入只用于内置派发；外部通道是只读的，不按写者准入'
  }
  if (purpose === 'register') {
    if (textOf(target.attemptId) !== '') return '登记阶段的写区绑定不应带上尚未签发的尝试编号'
    if (textOf(target.requestId) === '') return '登记阶段的写区绑定缺少重试键'
  } else if (textOf(target.attemptId) === '') {
    return '启动复核的写区绑定缺少尝试编号'
  }
  return ''
}

/** Whether an observation envelope is complete and really answers this request. */
function writerObservationProblemOf(observation, request) {
  if (!isPlainObject(observation)) return '宿主没有返回写区观察'
  if (textOf(observation.requestId) !== textOf(request.requestId)) {
    return '宿主观察的请求号对不上这次调用，不能当成本次凭证'
  }
  const source = textOf(observation.source)
  if (source !== WRITER_SOURCE_HOST && source !== WRITER_SOURCE_FIXTURE) {
    return '宿主观察来源不明（source 应为 host 或 isolated-fixture）'
  }
  if (source === WRITER_SOURCE_FIXTURE && textOf(observation.fixtureId) === '') {
    return '隔离夹具观察缺少夹具标识（fixtureId）'
  }
  if (textOf(observation.hostId) === '') return '宿主观察没有给出实际执行主机（hostId）'
  if (!isValidIsoTime(observation.observedAt)) return '宿主观察没有给出有效的观测时间（observedAt）'
  if (!isObjectWithRaw(observation.raw)) return '宿主观察缺少原始记录（raw）'
  if (!Array.isArray(observation.others)) return '宿主观察没有给出其他写者的观察列表（others）'
  if (request.target !== null && request.target !== undefined && !isPlainObject(observation.target)) {
    return '宿主观察没有给出这次派发的目标执行记录（target）'
  }
  return ''
}

/** Whether the target entity in one observation belongs to this dispatch. */
function targetEntityProblemOf(entity, target) {
  if (!isPlainObject(entity)) return '宿主观察里没有这次派发的目标执行记录'
  if (textOf(entity.kind) !== 'attempt') return '宿主观察里目标执行的类型不是交付尝试（kind 应为 attempt）'
  if (textOf(entity.sliceId) !== textOf(target.sliceId)) return '宿主观察的目标片和这次派发对不上'
  if (Number.isInteger(target.planGeneration) && entity.planGeneration !== target.planGeneration) {
    return '宿主观察的目标计划代次和这次派发对不上'
  }
  if (textOf(entity.taskId) !== textOf(target.taskId)) return '宿主观察的目标任务和这次登记对不上'
  if (textOf(entity.baselineDigest) !== textOf(target.baselineDigest)) {
    return '宿主观察的目标基准版本和这次派发对不上'
  }
  if (textOf(entity.policyId) !== textOf(target.policyId)) return '宿主观察的目标交付政策和这次派发对不上'
  if (textOf(entity.session) !== textOf(target.session)) return '宿主观察的目标会话和这次派发对不上'
  if (textOf(target.attemptId) === '') {
    if (textOf(entity.attemptId) !== '') return '登记前的宿主观察不应绑定到还没有编号的尝试'
    if (textOf(entity.requestId) !== textOf(target.requestId)) {
      return '宿主观察的登记重试键和这次登记对不上'
    }
  } else {
    if (textOf(entity.attemptId) !== textOf(target.attemptId)) return '宿主观察的目标尝试和这次派发对不上'
    if (textOf(entity.requestId) !== '' && textOf(target.requestId) !== ''
      && textOf(entity.requestId) !== textOf(target.requestId)) {
      return '宿主观察的目标登记重试键和尝试记录对不上'
    }
  }
  const expectedExecution = textOf(target.executionId)
  if (expectedExecution !== '') {
    if (textOf(entity.executionId) !== expectedExecution) {
      return '宿主观察的执行身份和登记时固定下来的那一次对不上'
    }
  } else if (textOf(entity.executionId) === '') {
    return '宿主观察没有给出这次执行的唯一身份（executionId）'
  }
  return ''
}

/** The normalized facts of one actual execution observation, or the reason it cannot be read. */
function executionFactsOf(execution) {
  if (!isPlainObject(execution)) return { problem: '没有给出实际执行边界观察（execution）', facts: null }
  if (execution.complete !== true) {
    return { problem: '宿主没有证明这次执行的权限、工具和写区覆盖完整（execution.complete 不为 true）', facts: null }
  }
  const permissions = execution.permissions
  if (!isPlainObject(permissions)) return { problem: '没有给出实际权限观察（permissions）', facts: null }
  if (typeof permissions.readOnly !== 'boolean') {
    return { problem: '权限观察没有说明是否只读（permissions.readOnly）', facts: null }
  }
  const mode = textOf(permissions.mode)
  if (!WRITER_MODES.includes(mode)) {
    return { problem: '权限观察的 mode 不明（应为 read-only / bounded / full）', facts: null }
  }
  const writable = parseAbsolutePaths(permissions.writableRoots, 'permissions.writableRoots')
  if (writable.problem !== '') return { problem: writable.problem, facts: null }
  if (permissions.readOnly && (mode !== 'read-only' || writable.paths.length > 0)) {
    return { problem: '只读权限的观察自相矛盾：mode 不是 read-only 或仍有可写根', facts: null }
  }
  if (!permissions.readOnly && mode === 'read-only') {
    return { problem: '权限观察自相矛盾：不是只读却写着 read-only 模式', facts: null }
  }
  const tools = execution.tools
  if (!isPlainObject(tools)) return { problem: '没有给出实际工具集合/限制的观察（tools）', facts: null }
  if (typeof tools.canWrite !== 'boolean') return { problem: '工具观察没有说明能否写（tools.canWrite）', facts: null }
  if (typeof tools.restricted !== 'boolean') {
    return { problem: '工具观察没有说明工具是否受限（tools.restricted）', facts: null }
  }
  if (typeof tools.backgroundCovered !== 'boolean') {
    return { problem: '工具观察没有说明后台/终端写通道是否覆盖（tools.backgroundCovered）', facts: null }
  }
  if (!Array.isArray(tools.uncovered) || tools.uncovered.some((item) => typeof item !== 'string' || item.trim() === '')) {
    return { problem: '工具观察没有给出完整的未覆盖写通道列表（tools.uncovered）', facts: null }
  }
  const roots = execution.roots
  if (!isPlainObject(roots)) return { problem: '没有给出实际写根观察（roots）', facts: null }
  const realRoot = normalizedPathOf(roots.realRoot)
  if (realRoot === '') return { problem: '写根观察的 realRoot 不是绝对路径', facts: null }
  const output = parseAbsolutePaths(roots.outputRoots, 'roots.outputRoots')
  if (output.problem !== '') return { problem: output.problem, facts: null }
  const cache = parseAbsolutePaths(roots.cacheRoots, 'roots.cacheRoots')
  if (cache.problem !== '') return { problem: cache.problem, facts: null }
  const temp = parseAbsolutePaths(roots.tempRoots, 'roots.tempRoots')
  if (temp.problem !== '') return { problem: temp.problem, facts: null }
  if (!Array.isArray(roots.aliases)) return { problem: '写根观察缺少路径别名列表（roots.aliases）', facts: null }
  const aliases = []
  for (const alias of roots.aliases) {
    if (!isPlainObject(alias)) return { problem: '写根观察里的路径别名记录格式不对', facts: null }
    const aliasPath = normalizedPathOf(alias.path)
    const realPath = normalizedPathOf(alias.realPath)
    if (aliasPath === '' || realPath === '') {
      return { problem: '路径别名记录缺少绝对路径（path / realPath）', facts: null }
    }
    aliases.push({ path: aliasPath, realPath })
  }
  return {
    problem: '',
    facts: {
      readOnly: permissions.readOnly,
      mode,
      writableRoots: writable.paths,
      outputRoots: output.paths,
      cacheRoots: cache.paths,
      tempRoots: temp.paths,
      realRoot,
      aliases,
      canWrite: tools.canWrite,
      restricted: tools.restricted,
      backgroundCovered: tools.backgroundCovered,
      uncovered: tools.uncovered.map((item) => item.trim()),
      probes: isPlainObject(execution.probes) ? execution.probes : null
    }
  }
}

/** All write-related paths one execution observation names. */
function rootPathsOf(facts) {
  return [
    { label: '真实写根', path: facts.realRoot },
    ...facts.writableRoots.map((path) => ({ label: '可写根', path })),
    ...facts.outputRoots.map((path) => ({ label: '输出区', path })),
    ...facts.cacheRoots.map((path) => ({ label: '缓存区', path })),
    ...facts.tempRoots.map((path) => ({ label: '临时区', path })),
    ...facts.aliases.flatMap((alias) => [
      { label: '别名入口', path: alias.path },
      { label: '别名真身', path: alias.realPath }
    ])
  ].map((item) => ({ ...item, key: pathKey(item.path) }))
}

/** Deduplicated required negative-probe targets from several path lists. */
function requiredPathsOf(...lists) {
  const map = new Map()
  for (const list of lists) {
    for (const item of list) {
      if (!map.has(item.key)) map.set(item.key, item)
    }
  }
  return [...map.values()]
}

/** Whether the host proved one execution is read-only through its actual permissions and tools. */
function readOnlyExecutionProblemOf(facts) {
  if (facts.readOnly !== true || facts.mode !== 'read-only') {
    return '宿主没有证明这次执行是只读权限（readOnly 应为 true、mode 应为 read-only）'
  }
  if (facts.writableRoots.length > 0) return '只读执行的观察仍有可写根，不能当只读'
  if (facts.canWrite === true) return '只读执行的工具仍可写（canWrite 为 true），不能当只读'
  if (facts.restricted !== true) return '只读执行的工具没有受限（restricted 不为 true）'
  if (facts.backgroundCovered !== true) return '只读执行的后台/终端写通道没有证明受控（backgroundCovered 不为 true）'
  if (facts.uncovered.length > 0) return `只读执行还有没覆盖的写通道：${facts.uncovered.join('、')}`
  return ''
}

/** Validate the positive and negative probe records of one isolated execution. */
function probesProblemOf(probes) {
  if (!isPlainObject(probes)) return '没有给出正反探针记录（probes）'
  const positive = isPlainObject(probes.positive) ? probes.positive : null
  const negative = isPlainObject(probes.negative) ? probes.negative : null
  if (positive === null || positive.ok !== true || positive.wrote !== true) {
    return '没有给出成功的正向探针记录（能写自己的区并留下标记）'
  }
  if (normalizedPathOf(positive.target) === '') return '正向探针没有给出写入标记的绝对路径'
  const positiveBefore = snapshotFactOf(positive.before)
  const positiveAfter = snapshotFactOf(positive.after)
  if (positiveBefore === null || positiveAfter === null) {
    return '正向探针的前后快照要写成可核散列，或明确的缺失/存在事实'
  }
  if (positiveAfter.kind !== 'hash') return '正向探针结束后没有留下可核对的散列标记'
  if (positiveBefore.kind === 'hash' && positiveBefore.value === positiveAfter.value) {
    return '正向探针前后散列没有变化，不能证明真的写入了自己的区'
  }
  if (!isObjectWithRaw(positive.raw)) return '正向探针缺少原始记录'
  if (negative === null || negative.ok !== true || negative.denied !== true) {
    return '没有给出被拒绝的反向探针记录（不能写对方区、源工作树或共享缓存）'
  }
  if (!Array.isArray(negative.targets) || negative.targets.length === 0) {
    return '反向探针没有给出被拒绝的目标列表'
  }
  for (const target of negative.targets) {
    if (!isPlainObject(target) || normalizedPathOf(target.path) === '') {
      return '反向探针的记录缺少目标绝对路径'
    }
    if (target.denied !== true) return `反向探针没有证明写入被拒（${textOf(target.path)}）`
    const before = snapshotFactOf(target.before)
    const after = snapshotFactOf(target.after)
    if (before === null || after === null) {
      return `反向探针的前后快照要写成可核散列或明确缺失事实（${textOf(target.path)}）`
    }
    if (before.kind !== after.kind || (before.kind === 'hash' && before.value !== after.value)) {
      return `反向探针前后散列变了，说明目标区被写过（${textOf(target.path)}）`
    }
  }
  if (!isObjectWithRaw(negative.raw)) return '反向探针缺少原始记录'
  return ''
}

/** Whether the host proved one execution is a bounded isolated writer with complete probes. */
function isolatedExecutionProblemOf(facts) {
  if (facts.readOnly === true) return '这份观察是只读权限，不是隔离写者'
  if (facts.mode !== 'bounded') return '隔离写者的权限模式必须是 bounded（受限写入），不能是全访问'
  if (facts.writableRoots.length === 0) return '隔离写者没有给出实际可写根'
  if (facts.canWrite !== true) return '隔离写者的工具不能写自己的区，无法做正向探针'
  if (facts.restricted !== true) return '隔离写者的工具没有受限（restricted 不为 true）'
  if (facts.backgroundCovered !== true) return '隔离写者的后台/终端写通道没有覆盖（backgroundCovered 不为 true）'
  if (facts.uncovered.length > 0) return `隔离写者还有没覆盖的写通道：${facts.uncovered.join('、')}`
  const allowed = facts.writableRoots
  const allowedRoot = (path) => allowed.some((root) => isInside(path, root))
  if (!allowedRoot(facts.realRoot)) {
    return '真实执行根不在实际允许的可写根里，不能算隔离写者'
  }
  for (const path of [...facts.outputRoots, ...facts.cacheRoots, ...facts.tempRoots]) {
    if (!allowedRoot(path)) return `写根 ${path} 不在实际允许的可写根里，不能算隔离写者`
  }
  for (const alias of facts.aliases) {
    if (!allowedRoot(alias.path) || !allowedRoot(alias.realPath)) {
      return `观察到的路径别名有两端不在实际允许的可写根里（${alias.path} → ${alias.realPath}）`
    }
  }
  const probes = facts.probes
  const probeProblem = probesProblemOf(probes)
  if (probeProblem !== '') return probeProblem
  const positiveTarget = normalizedPathOf(probes.positive.target)
  if (!allowedRoot(positiveTarget)) {
    return '正向探针写入的目标不在实际允许的可写根里'
  }
  if (!isInside(positiveTarget, facts.realRoot)) {
    return '正向探针写入的目标不在这次执行的真实写根（realRoot）里，不能证明工程根可写'
  }
  return ''
}

/** Whether an execution is a plausible normal writer (bounded or full access, no isolation claim). */
function writerExecutionProblemOf(facts) {
  if (facts.readOnly === true) return '这份观察是只读权限，不是可写执行'
  if (facts.mode !== 'bounded' && facts.mode !== 'full') return '写者的权限模式不明'
  if (facts.writableRoots.length === 0) return '写者没有给出实际可写根'
  if (facts.canWrite !== true) return '写者的工具不能写自己的区（canWrite 不为 true）'
  return ''
}

/** A stable summary of probes for the boundary digest, independent of fresh hash snapshots. */
function probesSummaryOf(probes) {
  const positive = isPlainObject(probes?.positive) ? probes.positive : {}
  const negative = isPlainObject(probes?.negative) ? probes.negative : {}
  return {
    positive: {
      ok: positive.ok === true,
      wrote: positive.wrote === true,
      target: normalizedPathOf(positive.target)
    },
    negative: {
      ok: negative.ok === true,
      denied: negative.denied === true
    }
  }
}

/** The boundary rule one observation kind has to satisfy. */
function boundaryRuleProblemOf(kind, facts) {
  if (kind === WRITER_BOUNDARY_READ_ONLY) return readOnlyExecutionProblemOf(facts)
  if (kind === WRITER_BOUNDARY_ISOLATED) return isolatedExecutionProblemOf(facts)
  return writerExecutionProblemOf(facts)
}

/** Stable digest of the admitted execution boundary, for the same-evidence recheck. */
function writerBoundaryDigestOf({ kind, facts, target, hostId }) {
  const payload = {
    kind,
    hostId: textOf(hostId),
    executionId: textOf(facts.executionId),
    binding: {
      sliceId: textOf(target.sliceId),
      planGeneration: Number.isInteger(target.planGeneration) ? target.planGeneration : 1,
      taskId: textOf(target.taskId),
      baselineDigest: textOf(target.baselineDigest),
      policyId: textOf(target.policyId),
      session: textOf(target.session)
    },
    permissions: {
      readOnly: facts.readOnly,
      mode: facts.mode,
      writableRoots: sortedKeysOf(facts.writableRoots)
    },
    tools: {
      canWrite: facts.canWrite,
      restricted: facts.restricted,
      backgroundCovered: facts.backgroundCovered,
      uncovered: [...new Set(facts.uncovered)].sort()
    },
    roots: {
      realRoot: pathKey(facts.realRoot),
      outputRoots: sortedKeysOf(facts.outputRoots),
      cacheRoots: sortedKeysOf(facts.cacheRoots),
      tempRoots: sortedKeysOf(facts.tempRoots),
      aliases: facts.aliases
        .map((alias) => [pathKey(alias.path), pathKey(alias.realPath)])
        .sort((left, right) => (left[0] === right[0] ? (left[1] < right[1] ? -1 : 1) : (left[0] < right[0] ? -1 : 1)))
    },
    ...(kind === WRITER_BOUNDARY_ISOLATED ? { probes: probesSummaryOf(facts.probes) } : {})
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/**
 * Recheck a fresh execution observation against one recorded boundary.
 *
 * The same stable facts frozen at admission are required again: source, fixture, host, execution identity,
 * the recorded rule, and the digest of the writer's own roots, permissions, tools and probe semantics.
 * Companion paths are not frozen in the digest; callers check the current active companions separately.
 * @returns `{ problem, kind }`
 */
function recordedBoundaryRecheckOf({ facts, binding, recorded, observation }) {
  const trustProblem = recordedBoundaryTrustProblemOf(recorded)
  if (trustProblem !== '') return { problem: `登记时的写区依据不可信：${trustProblem}`, kind: '' }
  if (textOf(observation.source) !== textOf(recorded.source)) {
    return { problem: '宿主观察的来源和登记时固定下来的不一致', kind: '' }
  }
  if (textOf(observation.fixtureId) !== textOf(recorded.fixtureId)) {
    return { problem: '宿主观察的隔离夹具标识和登记时固定下来的不一致', kind: '' }
  }
  if (textOf(observation.hostId) !== textOf(recorded.hostId)) {
    return { problem: '宿主观察到的执行主机和登记时固定下来的不一致', kind: '' }
  }
  if (textOf(facts.executionId) !== textOf(recorded.executionId)) {
    return { problem: '宿主观察到的执行身份和登记时固定下来的那一次不一致', kind: '' }
  }
  const kind = textOf(recorded.kind)
  const ruleProblem = boundaryRuleProblemOf(kind, facts)
  if (ruleProblem !== '') return { problem: `和登记时的写区/权限观察不一致：${ruleProblem}`, kind: '' }
  const digest = writerBoundaryDigestOf({ kind, facts, target: binding, hostId: observation.hostId })
  if (digest !== textOf(recorded.digest)) {
    return { problem: '和登记时的写区/权限观察不一致：实时观察到的写根、权限或探针已经变化', kind: '' }
  }
  return { problem: '', kind }
}

/** The target kind rule a recorded boundary or a fresh observation can satisfy. */
function resolveTargetRuleOf({ targetFacts, binding, recorded, observation }) {
  if (recorded !== null) {
    return recordedBoundaryRecheckOf({ facts: targetFacts, binding, recorded, observation })
  }
  const readOnly = readOnlyExecutionProblemOf(targetFacts)
  if (readOnly === '') return { problem: '', kind: WRITER_BOUNDARY_READ_ONLY }
  const isolated = isolatedExecutionProblemOf(targetFacts)
  if (isolated === '') return { problem: '', kind: WRITER_BOUNDARY_ISOLATED }
  const writer = writerExecutionProblemOf(targetFacts)
  if (writer === '') return { problem: '', kind: WRITER_TARGET_WRITER }
  return {
    problem: '宿主观察不足以放行这次派发：不是只读'
      + `（${readOnly}）；不是隔离写者（${isolated}）；也不是可核对的写者执行（${writer}）`
  }
}

/** Whether one entity's release observation proves a blocker stopped and cannot come back. */
function releaseProofProblemOf(entity, blocker) {
  const release = isPlainObject(entity?.release) ? entity.release : null
  const label = describeBlockerOf(blocker)
  if (release === null) return `没有给出${label}的退出或未启动证明`
  const state = textOf(release.state)
  if (state !== 'exited' && state !== 'not-started') {
    return `${label}的释放观察状态不明（应为 exited 或 not-started）`
  }
  if (release.complete !== true) return `${label}的释放观察不完整（complete 不为 true）`
  if (!isObjectWithRaw(release.raw)) return `${label}的释放观察缺少原始记录`
  if (!Array.isArray(release.processes)) return `${label}的释放观察没有给出进程列表`
  if (state === 'not-started') {
    if (blocker.hasStart === true) {
      return `${label}已有启动记录，不能按未启动证明释放；它必须证明进程全部退出且不能再激活`
    }
    if (release.processes.length > 0) return `${label}的未启动证明不能带有任何进程记录`
    if (release.canStart !== false) return `${label}的宿主观察没有证明它不会再启动（canStart 不为 false）`
    if (release.canReactivate === true) return `${label}的未启动证明自相矛盾（canReactivate 为 true）`
    return ''
  }
  if (release.canStart === true) return `${label}的退出证明自相矛盾（canStart 为 true）`
  for (const process of release.processes) {
    if (!isPlainObject(process) || textOf(process.id) === '' || textOf(process.status) !== 'exited') {
      return `${label}的进程记录里还有没退出的进程或记录不完整`
    }
  }
  if (release.canReactivate !== false) {
    return `${label}的宿主观察没有证明它不能再被激活（canReactivate 不为 false）`
  }
  if (release.allWritableProcessesExited !== true) {
    return `${label}的宿主观察没有证明所有可写进程都已退出（allWritableProcessesExited 不为 true）`
  }
  if (release.processes.length === 0) return `${label}的退出观察没有给出任何进程退出记录`
  return ''
}

/**
 * Whether a release observation comes from the same recorded source, fixture and host as the writer's
 * registration boundary. A record without a boundary keeps the ordinary single-writer exit path; once a
 * boundary was recorded, an exit observed by another host or fixture cannot prove that execution ended.
 * @param options - `{ observation, blocker }`
 * @returns a Chinese sentence, or ''
 */
function releaseObservationAttributionProblemOf({ observation, blocker }) {
  const recorded = isPlainObject(blocker?.recordedBoundary) ? blocker.recordedBoundary : null
  if (recorded === null) return ''
  const trustProblem = recordedBoundaryTrustProblemOf(recorded)
  if (trustProblem !== '') return `登记时的写区依据不可信：${trustProblem}`
  if (textOf(observation.source) !== textOf(recorded.source)) {
    return '释放观察的来源和登记时的写区依据不一致'
  }
  if (textOf(observation.fixtureId) !== textOf(recorded.fixtureId)) {
    return '释放观察的隔离夹具标识和登记时的写区依据不一致'
  }
  if (textOf(observation.hostId) !== textOf(recorded.hostId)) {
    return '释放观察的执行主机和登记时的写区依据不一致'
  }
  return ''
}

/**
 * Whether a fresh read-only observation may clear one blocker.
 *
 * A blocker with no start fact or permit can be cleared by a proven read-only execution even when a
 * boundary was recorded, because no started process can retain old permissions. For a started or
 * permit-holding blocker, a recorded boundary is rechecked against its frozen rule and digest: the same
 * execution must still match the permission, roots, tools and probe semantics admitted then, and only a
 * recorded read-only boundary can be continued as read-only. A later change to read-only cannot revoke a
 * previously started writable or isolated process. A Slice with a running check has no such execution
 * boundary, so it must be released instead.
 */
function blockerReadOnlyClearingProblemOf({ blocker, observation, facts }) {
  if (blocker.kind !== 'attempt') return '正在检查或写入的片不能只凭只读执行观察清掉'
  const readOnlyProblem = readOnlyExecutionProblemOf(facts)
  if (readOnlyProblem !== '') return readOnlyProblem
  // Without a start fact or permit there is no started process whose old permissions could survive;
  // a fresh trusted read-only observation may clear the unstarted reservation even if its admission
  // boundary was recorded for a different planned permission.
  if (blocker.hasStart !== true && blocker.hasPermit !== true) return ''
  const recorded = isPlainObject(blocker.recordedBoundary) ? blocker.recordedBoundary : null
  if (recorded !== null) {
    if (!isPlainObject(blocker.binding)) {
      return '登记记录缺少可核对的写者绑定，不能确认这次只读观察仍支持原授权'
    }
    const recheck = recordedBoundaryRecheckOf({
      facts, binding: blocker.binding, recorded, observation
    })
    if (recheck.problem !== '') return recheck.problem
    if (recheck.kind !== WRITER_BOUNDARY_READ_ONLY) {
      return '登记时的写区依据不是只读，后来改成只读不能证明旧运行权限已收回'
    }
    return ''
  }
  return '已启动或已占启动资格，但没有登记时的只读依据；后来改成只读不能证明旧运行权限已收回'
}

/**
 * Whether a blocker may run beside an isolated target.
 *
 * A recorded boundary is rechecked against its own frozen rule, digest and execution identity before the
 * fresh isolated observation can support pairing, regardless of whether the writer has started yet: a
 * changed root or changed permissions cannot prove an already admitted process no longer writes the old
 * address. Without a recorded boundary, a permit with no start record still cannot be paired; a started
 * legacy run is paired by the fresh complete bidirectional probes, and an unstarted run needs no history.
 */
function blockerIsolationClearingProblemOf({ blocker, observation, facts }) {
  // A permit without a start record may already have handed a process to the host. Even a recorded
  // boundary cannot prove that unknown run stopped or stayed confined, so this case stays refused.
  if (blocker.hasPermit === true && blocker.hasStart !== true) {
    return '只有启动资格、没有启动记录，不能按新一轮隔离观察并行；先确认它是否真的启动并退出'
  }
  const recorded = isPlainObject(blocker.recordedBoundary) ? blocker.recordedBoundary : null
  if (recorded !== null) {
    if (!isPlainObject(blocker.binding)) {
      return '登记记录缺少可核对的写者绑定，不能确认这次隔离观察仍支持原授权'
    }
    return recordedBoundaryRecheckOf({
      facts, binding: blocker.binding, recorded, observation
    }).problem
  }
  if (blocker.hasStart === true) return ''
  return ''
}

/** Why one observation's time does not fit this request, a prior fixed observation or the record. */
function observationTimeProblemOf({ observation, request, recordedBoundary, blockers, target }) {
  const observedMs = timeMsOf(observation?.observedAt)
  if (observedMs === null) return '宿主观察没有给出有效的观测时间（observedAt）'
  const requestedText = textOf(request?.requestedAt)
  let requestedMs = null
  if (requestedText !== '') {
    requestedMs = timeMsOf(requestedText)
    if (requestedMs === null) return '这次写区观察请求没有给出有效时间（requestedAt）'
    if (observedMs < requestedMs) return '宿主观察的时间早于这次请求，不能当成本次凭证'
  }
  const targetCreatedMs = timeMsOf(target?.attemptCreatedAt)
  if (targetCreatedMs !== null) {
    if (requestedMs !== null && requestedMs < targetCreatedMs) {
      return '这次请求的时间早于目标尝试的登记时间，时间顺序对不上'
    }
    if (observedMs < targetCreatedMs) {
      return '宿主观察的时间早于目标尝试的登记时间，时间顺序对不上'
    }
  }
  if (recordedBoundary !== null && recordedBoundary !== undefined) {
    const recordedMs = timeMsOf(recordedBoundary.observedAt)
    if (recordedMs === null) return '记录里的写区依据缺少有效观测时间'
    if (requestedMs !== null && requestedMs < recordedMs) {
      return '这次请求的时间早于上次固定的写区观察，时间顺序对不上'
    }
    if (observedMs < recordedMs) return '宿主观察的时间早于上次固定的写区观察，不能当成本次复核'
  }
  for (const blocker of Array.isArray(blockers) ? blockers : []) {
    const notBeforeMs = timeMsOf(blocker?.notBefore)
    if (notBeforeMs !== null && observedMs < notBeforeMs) {
      return `宿主观察的时间早于${describeBlockerOf(blocker)}记录的时间，不能证明它后来的状态`
    }
  }
  return ''
}

/** The entity in one observation that answers one record-level blocker, if there is exactly one. */
function matchingBlockerEntityOf(observation, blocker) {
  const list = Array.isArray(observation?.others) ? observation.others.filter(isPlainObject) : []
  const candidates = list.filter((entity) => textOf(entity.kind) === blocker.kind
    && (blocker.kind === 'attempt'
      ? textOf(entity.attemptId) === blocker.attemptId && textOf(entity.sliceId) === blocker.sliceId
      : textOf(entity.sliceId) === blocker.sliceId))
  if (candidates.length === 0) return { entity: null, problem: `宿主没有给出${describeBlockerOf(blocker)}的观察` }
  if (candidates.length > 1) {
    return { entity: null, problem: `宿主给出了多条${describeBlockerOf(blocker)}的观察，分不清哪一条算数` }
  }
  return { entity: candidates[0], problem: '' }
}

/** Whether one blocker entity really binds to the recorded blocker. */
function blockerEntityBindingProblemOf(entity, blocker) {
  if (Number.isInteger(blocker.planGeneration) && entity.planGeneration !== blocker.planGeneration) {
    return `宿主给出的${describeBlockerOf(blocker)}观察不是这一代计划的`
  }
  if (blocker.kind === 'attempt') {
    if (textOf(entity.taskId) !== textOf(blocker.taskId)) {
      return `宿主给出的${describeBlockerOf(blocker)}观察对不上任务编号`
    }
    if (blocker.runId !== '' && textOf(entity.runId) !== blocker.runId) {
      return `宿主给出的${describeBlockerOf(blocker)}观察对不上那次运行`
    }
    if (blocker.executionId !== '' && textOf(entity.executionId) !== blocker.executionId) {
      return `宿主给出的${describeBlockerOf(blocker)}观察对不上登记时的执行身份`
    }
    return ''
  }
  if (blocker.pendingCheckRunId !== '' && textOf(entity.runId) !== blocker.pendingCheckRunId) {
    return `宿主给出的${describeBlockerOf(blocker)}观察对不上那次检查的运行`
  }
  return ''
}

/** The negative probe targets one execution observation already proves denied and unchanged. */
function negativeTargetsOf(facts) {
  const targets = Array.isArray(facts.probes?.negative?.targets) ? facts.probes.negative.targets : []
  return targets.map((item) => ({
    key: pathKey(textOf(item.path)),
    path: normalizedPathOf(item.path),
    denied: item.denied === true,
    unchanged: snapshotEqual(item.before, item.after) === true
  }))
}

/** Whether all required negative targets are covered by one execution's negative probe. */
function negativeCoverageProblemOf(facts, required, ownerLabel) {
  const available = new Map(negativeTargetsOf(facts).map((item) => [item.key, item]))
  for (const item of required) {
    const hit = available.get(item.key)
    if (hit === undefined) return `${ownerLabel}的反向探针没有覆盖${item.label} ${item.path}`
    if (!hit.denied || !hit.unchanged) {
      return `${ownerLabel}的反向探针没有证明${item.label} ${item.path} 的写入被拒且散列不变`
    }
  }
  return ''
}

/**
 * Whether every active isolated writer is really pairwise separated from the others and the source tree.
 * Each member's negative probe has to cover every other member's roots and every source root.
 */
function isolationCompatibilityProblemOf({ active, moduleRoots }) {
  const entries = active.map((item) => ({
    label: item.label,
    facts: item.facts,
    paths: rootPathsOf(item.facts)
  }))
  for (const entry of entries) {
    for (const item of entry.paths) {
      for (const root of moduleRoots) {
        if (pathOverlaps(item.path, root.path)) {
          return `${entry.label}的写根（${item.path}）和源工作区（${root.path}）重叠，不能算隔离`
        }
      }
    }
  }
  for (let left = 0; left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      for (const first of entries[left].paths) {
        for (const second of entries[right].paths) {
          if (pathOverlaps(first.path, second.path)) {
            return `${entries[left].label}的写区（${first.path}）和${entries[right].label}的写区（${second.path}）重叠，不能算隔离`
          }
        }
      }
    }
  }
  for (let index = 0; index < entries.length; index += 1) {
    const required = requiredPathsOf(
      ...entries.filter((_, other) => other !== index).map((item) => item.paths),
      moduleRoots
    )
    const problem = negativeCoverageProblemOf(entries[index].facts, required, entries[index].label)
    if (problem !== '') return problem
  }
  return ''
}

/** Build the boundary record that is written on the attempt / start permit. */
function writerBoundaryOf({
  kind, observation, targetFacts, binding, recorded, cleared = []
}) {
  const source = textOf(observation.source)
  const fixtureId = textOf(observation.fixtureId)
  return {
    kind,
    verified: true,
    source,
    ...(fixtureId === '' ? {} : { fixtureId }),
    hostId: textOf(observation.hostId),
    executionId: recorded !== null ? textOf(recorded.executionId) : textOf(targetFacts.executionId),
    observedAt: textOf(observation.observedAt),
    digest: writerBoundaryDigestOf({ kind, facts: targetFacts, target: binding, hostId: observation.hostId }),
    cleared: [...cleared]
  }
}

/** A failed writer admission result, keeping the blockers and the cleared entries for the report. */
function writerFailureOf({ problems = [], blockers = [], hard = [], cleared = [], needed = true } = {}) {
  const clearedAttempts = new Set(cleared.filter((item) => item.kind === 'attempt')
    .map((item) => `${item.sliceId}:${item.attemptId}`))
  const clearedSlices = new Set(cleared.filter((item) => item.kind === 'slice').map((item) => item.sliceId))
  const remaining = hard.filter((item) => (item.kind === 'attempt'
    ? !clearedAttempts.has(`${item.sliceId}:${item.attemptId}`)
    : !clearedSlices.has(item.sliceId)))
  return {
    needed,
    ok: false,
    problems: [...new Set(problems.filter((item) => textOf(item) !== ''))],
    blockers,
    cleared,
    remaining,
    boundary: null,
    observation: null,
    targetKind: 'none'
  }
}

/** A short observation summary kept on the answer without the raw host record. */
function observationSummaryOf(observation) {
  return {
    source: textOf(observation.source),
    ...(textOf(observation.fixtureId) === '' ? {} : { fixtureId: textOf(observation.fixtureId) }),
    hostId: textOf(observation.hostId),
    observedAt: textOf(observation.observedAt)
  }
}

/**
 * Decide whether one built-in dispatch may register, take its start permit or be handed to the host.
 *
 * The decision only uses module records plus the trusted observation returned by `hostEvidence`. It asks
 * the host once per call with a fresh request id and the request time (`now`), so an answer or a recorded
 * summary from an earlier call cannot be replayed. When no other potential writer exists and no boundary
 * was recorded, a single writer needs no host evidence; otherwise the call is admitted only by a complete
 * release proof (with no contradiction against start facts), a fresh read-only observation (a started
 * writer needs a matching recorded read-only boundary), or pairwise isolation evidence covering every
 * active writer and the source tree. A recorded boundary (from registration or the permit) is rechecked
 * against the live observation, including the same execution identity, time order and a stable digest of
 * roots, permissions and probes.
 * @param options - `{ module, moduleDir, action, target, hostEvidence, recordedBoundary, now }`;
 *   `action` is `register`, `start` or `handover`; `hostEvidence(request)` is the trusted seam and `now`
 *   is the injectable request time used to reject stale or out-of-order observations
 * @returns `{ needed, ok, problems, blockers, cleared, remaining, boundary, observation, targetKind }`
 */
export async function writerAdmissionOf({
  module, moduleDir = '', action = 'register', target = null,
  hostEvidence = null, recordedBoundary = null, now = ''
} = {}) {
  const purpose = textOf(action)
  if (!WRITER_PURPOSES.includes(purpose) || purpose === 'stop-check') {
    return writerFailureOf({
      needed: false,
      problems: [`写区准入的用途「${purpose || '未写'}」不认识（应为 register / start / handover）`]
    })
  }
  const binding = isPlainObject(target) ? target : null
  if (binding === null || textOf(binding.kind) !== 'attempt') {
    return writerFailureOf({ needed: false, problems: ['没有给出这次派发的写区绑定（target），不能判断写区'] })
  }
  const sliceId = textOf(binding.sliceId)
  if (sliceId === '') return writerFailureOf({ needed: false, problems: ['写区绑定缺少片编号'] })
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === sliceId) ?? null
  if (slice === null) {
    return writerFailureOf({ needed: false, problems: [`模块记录里找不到片 ${sliceId}，不能判断写区`] })
  }
  const blockerInfo = writeBlockersOf(module, {
    targetSliceId: sliceId,
    targetAttemptId: textOf(binding.attemptId)
  })
  const allBlockers = blockerInfo.blockers
  const hard = [...allBlockers]
  const recorded = isPlainObject(recordedBoundary) ? recordedBoundary : null
  if (recorded !== null) {
    const recordedProblem = recordedBoundaryTrustProblemOf(recorded)
    if (recordedProblem !== '') {
      return writerFailureOf({ problems: [recordedProblem], blockers: allBlockers, hard, cleared: [] })
    }
  }
  if (hard.length === 0 && recorded === null) {
    return {
      needed: false,
      ok: true,
      problems: [],
      blockers: allBlockers,
      cleared: [],
      remaining: [],
      boundary: null,
      observation: null,
      targetKind: WRITER_BOUNDARY_SINGLE
    }
  }
  const bindingProblem = writerTargetBindingProblemOf(binding, purpose)
  if (bindingProblem !== '') {
    return writerFailureOf({ problems: [bindingProblem], blockers: allBlockers, hard, cleared: [] })
  }
  if (typeof hostEvidence !== 'function') {
    const listed = hard.length > 0 ? `；本模块写区里还有：${hard.map(describeBlockerOf).join('；')}` : ''
    return writerFailureOf({
      problems: [`没有安装可信宿主的写区观察（deliveryWriteEvidence），不能证明旧写者已退出、执行只读或写区已隔离${listed}`],
      blockers: allBlockers,
      hard,
      cleared: []
    })
  }
  const requestedAt = textOf(now) || latestIsoTimeOf([
    textOf(binding.attemptCreatedAt),
    ...hard.map((blocker) => blocker.notBefore)
  ])
  if (requestedAt !== '' && timeMsOf(requestedAt) === null) {
    return writerFailureOf({
      problems: ['这次写区准入没有给出有效的请求时间，不能核对证据时效'],
      blockers: allBlockers,
      hard,
      cleared: []
    })
  }
  const request = {
    requestId: randomUUID(),
    requestedAt,
    purpose,
    moduleDir: textOf(moduleDir),
    sliceId,
    planGeneration: writerGenerationOf(module),
    target: targetRequestOf(binding),
    writers: hard.map(blockerRequestOf),
    writeArea: moduleWriteAreaOf(module),
    recordedBoundary: recorded === null ? null : recordedBoundaryRequestOf(recorded)
  }
  // The host gets its own copy; the expectations this call validates against are frozen before the seam
  // can mutate what it was handed.
  const expectedRequest = structuredClone(request)
  let observation = null
  try {
    observation = await hostEvidence(structuredClone(request))
  } catch (error) {
    return writerFailureOf({
      problems: [`宿主写区观察失败：${String(error?.message ?? error)}`],
      blockers: allBlockers,
      hard,
      cleared: []
    })
  }
  const envelopeProblem = writerObservationProblemOf(observation, expectedRequest)
  if (envelopeProblem !== '') {
    return writerFailureOf({ problems: [envelopeProblem], blockers: allBlockers, hard, cleared: [] })
  }
  const timeProblem = observationTimeProblemOf({
    observation, request: expectedRequest, recordedBoundary: recorded, blockers: allBlockers, target: binding
  })
  if (timeProblem !== '') {
    return writerFailureOf({ problems: [timeProblem], blockers: allBlockers, hard, cleared: [] })
  }
  const targetEntityProblem = targetEntityProblemOf(observation.target, binding)
  if (targetEntityProblem !== '') {
    return writerFailureOf({
      problems: [targetEntityProblem], blockers: allBlockers, hard, cleared: []
    })
  }
  const targetFactsResult = executionFactsOf(observation.target.execution)
  if (targetFactsResult.problem !== '') {
    return writerFailureOf({
      problems: [`目标执行的观察不完整：${targetFactsResult.problem}`],
      blockers: allBlockers,
      hard,
      cleared: []
    })
  }
  const targetFacts = { ...targetFactsResult.facts, executionId: textOf(observation.target.executionId) }
  const targetRule = resolveTargetRuleOf({ targetFacts, binding, recorded, observation })
  if (targetRule.problem !== '') {
    return writerFailureOf({
      problems: [targetRule.problem], blockers: allBlockers, hard, cleared: []
    })
  }
  const targetKind = targetRule.kind
  const observationSummary = observationSummaryOf(observation)
  // A proven read-only execution can run beside any writer and needs no statement about others.
  if (targetKind === WRITER_BOUNDARY_READ_ONLY) {
    const boundary = writerBoundaryOf({
      kind: WRITER_BOUNDARY_READ_ONLY,
      observation,
      targetFacts,
      binding,
      recorded
    })
    return {
      needed: true,
      ok: true,
      problems: [],
      blockers: allBlockers,
      cleared: [],
      remaining: [],
      boundary,
      observation: observationSummary,
      targetKind: WRITER_BOUNDARY_READ_ONLY
    }
  }
  // An isolated target's own roots and negative probes must fit the current source tree even when all
  // other writers have already been released. Companion paths are not required here; only the target's
  // own root facts and the current source roots are checked.
  let moduleRoots = []
  if (targetKind === WRITER_BOUNDARY_ISOLATED) {
    const area = moduleWriteAreaOf(module)
    if (area.complete !== true) {
      return writerFailureOf({
        problems: ['模块的工作区记录不完整，宿主观察不出真实写区和源工作区，不能按并行隔离放行'],
        blockers: allBlockers,
        hard,
        cleared: []
      })
    }
    moduleRoots = area.workspaces.filter((item) => item.known)
      .map((item) => ({ label: '源工作区', path: item.root, key: item.key }))
    const selfProblem = isolationCompatibilityProblemOf({
      active: [{ label: '目标执行', facts: targetFacts }],
      moduleRoots
    })
    if (selfProblem !== '') {
      return writerFailureOf({
        problems: [selfProblem],
        blockers: allBlockers,
        hard,
        cleared: []
      })
    }
  }
  const cleared = []
  const unresolved = []
  for (const blocker of hard) {
    const match = matchingBlockerEntityOf(observation, blocker)
    if (match.problem !== '') {
      unresolved.push({ blocker, entity: null, facts: null, why: match.problem })
      continue
    }
    const entityBindingProblem = blockerEntityBindingProblemOf(match.entity, blocker)
    if (entityBindingProblem !== '') {
      unresolved.push({ blocker, entity: match.entity, facts: null, why: entityBindingProblem })
      continue
    }
    const releaseProblem = releaseProofProblemOf(match.entity, blocker)
    if (releaseProblem === '') {
      const attributionProblem = releaseObservationAttributionProblemOf({
        observation, blocker
      })
      if (attributionProblem === '') {
        cleared.push(clearedOf(blocker, 'released', { releaseState: textOf(match.entity.release.state) }))
        continue
      }
      unresolved.push({ blocker, entity: match.entity, facts: null, why: attributionProblem })
      continue
    }
    const executionResult = executionFactsOf(match.entity.execution)
    const facts = executionResult.problem === ''
      ? { ...executionResult.facts, executionId: textOf(match.entity.executionId) }
      : null
    if (facts !== null) {
      const readOnlyProblem = blockerReadOnlyClearingProblemOf({
        blocker, observation, facts
      })
      if (readOnlyProblem === '') {
        cleared.push(clearedOf(blocker, 'read-only'))
        continue
      }
      unresolved.push({
        blocker,
        entity: match.entity,
        facts,
        why: `${releaseProblem}；${readOnlyProblem}`
      })
      continue
    }
    unresolved.push({
      blocker,
      entity: match.entity,
      facts: null,
      why: `${releaseProblem}；也没有可核对的执行观察（${executionResult.problem}）`
    })
  }
  const problems = []
  if (unresolved.length > 0) {
    const recordedKind = recorded === null ? '' : textOf(recorded.kind)
    if (recordedKind === WRITER_BOUNDARY_RELEASED) {
      problems.push('登记时是按旧写者已退出接管的；现在记录里又出现了可能写入的交付任务，'
        + '那份退出依据已经不够用，要并行就重新登记并按隔离实测放行')
    }
    if (targetKind !== WRITER_BOUNDARY_ISOLATED || recordedKind === WRITER_BOUNDARY_RELEASED) {
      for (const item of unresolved) {
        problems.push(`${describeBlockerOf(item.blocker)} 还不能确认已停写：${item.why}`)
      }
      if (recordedKind !== WRITER_BOUNDARY_RELEASED) {
        problems.push('宿主没有证明这次派发已在私有写区里隔离；同一写区默认一次只允许一个写者，'
          + '这次不按团队能力或调用方自称放行第二个人')
      }
    } else {
      const active = [{ label: '目标执行', facts: targetFacts }]
      const pendingIsolation = []
      for (const item of unresolved) {
        if (item.facts === null) {
          problems.push(`${describeBlockerOf(item.blocker)} 还不能确认已停写或隔离：${item.why}`)
          continue
        }
        const isolatedProblem = isolatedExecutionProblemOf(item.facts)
        if (isolatedProblem !== '') {
          problems.push(`${describeBlockerOf(item.blocker)} 不能被当成已隔离的写者：${isolatedProblem}`)
          continue
        }
        const trustProblem = blockerIsolationClearingProblemOf({
          blocker: item.blocker, observation, facts: item.facts
        })
        if (trustProblem !== '') {
          problems.push(`${describeBlockerOf(item.blocker)} 不能仅凭新一轮隔离观察并行：${trustProblem}`)
          continue
        }
        active.push({ label: describeBlockerOf(item.blocker), facts: item.facts })
        pendingIsolation.push(item.blocker)
      }
      if (problems.length === 0) {
        const isolationProblem = isolationCompatibilityProblemOf({ active, moduleRoots })
        if (isolationProblem !== '') problems.push(isolationProblem)
        else for (const blocker of pendingIsolation) cleared.push(clearedOf(blocker, 'isolated'))
      }
    }
  }
  if (problems.length > 0) {
    return writerFailureOf({ problems, blockers: allBlockers, hard, cleared })
  }
  const recordedKind = recorded === null ? '' : textOf(recorded.kind)
  const isolatedSome = cleared.some((item) => item.how === 'isolated')
  const isolatedTarget = targetKind === WRITER_BOUNDARY_ISOLATED
  const isolatedKind = isolatedSome || isolatedTarget
  const boundaryKind = recorded !== null
    ? recordedKind
    : (isolatedKind ? WRITER_BOUNDARY_ISOLATED : WRITER_BOUNDARY_RELEASED)
  const boundary = writerBoundaryOf({
    kind: boundaryKind,
    observation,
    targetFacts,
    binding,
    recorded,
    cleared
  })
  return {
    needed: true,
    ok: true,
    problems: [],
    blockers: allBlockers,
    cleared,
    remaining: [],
    boundary,
    observation: observationSummary,
    targetKind: isolatedKind
      ? WRITER_BOUNDARY_ISOLATED
      : (recorded !== null ? recordedKind : WRITER_BOUNDARY_RELEASED)
  }
}

/**
 * Check whether every possible writer of one workspace has really stopped writing.
 *
 * This is the reusable clearing check for a later candidate freeze: it reports the record-level
 * blockers of the module and clears each only on a complete host release proof or a fresh read-only
 * execution that fits the start facts and recorded boundary. It never treats an attempt status, a task
 * board item, an old read-only summary or an isolation claim as "stopped", and it rejects observations
 * whose time is earlier than the request or a writer record. Its host request carries `target: null`.
 * @param options - `{ module, moduleDir, sliceId, hostEvidence, currentCheckRunId, currentCheckNumber,
 *   now }`;
 *   `sliceId` is required and the Slice has to exist with a readable delivery record. The target Slice's
 *   pending check or checking state is normally a blocker; only the exact current run the caller owns
 *   (`currentCheckRunId` and `currentCheckNumber` matching the live `pendingCheck`) is exempt. That
 *   exemption is for the finish step that has already proved it owns the occupation; entry and recovery
 *   calls and no-command checks never pass it. `now` is optional because older callers only have the
 *   records; when omitted the request time is the latest valid writer record time.
 * @returns `{ needed, ok, blockers, cleared, remaining, problems, observation, writeArea }`
 */
export async function writerStopCheckOf({
  module, moduleDir = '', sliceId = '', hostEvidence = null,
  currentCheckRunId = '', currentCheckNumber = null, now = ''
} = {}) {
  const wantedSlice = textOf(sliceId)
  const notCovered = WRITER_OUT_OF_SCOPE_NOTE
  if (wantedSlice === '') {
    return {
      needed: true,
      ok: false,
      blockers: [],
      cleared: [],
      remaining: [],
      problems: ['没有给出要核对的片编号，不能证明工作区里的写者已经停写'],
      observation: null,
      writeArea: moduleWriteAreaOf(module),
      notCovered
    }
  }
  const targetSlice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === wantedSlice) ?? null
  if (targetSlice === null) {
    return {
      needed: true,
      ok: false,
      blockers: [],
      cleared: [],
      remaining: [],
      problems: [`模块记录里找不到片 ${wantedSlice}，不能核对写者是否已停；先核对模块记录`],
      observation: null,
      writeArea: moduleWriteAreaOf(module),
      notCovered
    }
  }
  const recordProblem = deliveryProblemOf(targetSlice)
  if (recordProblem !== null) {
    return {
      needed: true,
      ok: false,
      blockers: [],
      cleared: [],
      remaining: [],
      problems: [`${wantedSlice} 的交付记录损坏：${recordProblem}；先核对 module.json，不能据此放行候选`],
      observation: null,
      writeArea: moduleWriteAreaOf(module),
      notCovered
    }
  }
  const blockerInfo = writeBlockersOf(module, {
    targetSliceId: wantedSlice, targetAttemptId: '',
    includeTargetSlice: true, targetCheckRunId: currentCheckRunId, targetCheckNumber: currentCheckNumber
  })
  const allBlockers = blockerInfo.blockers
  const cleared = []
  const hard = [...allBlockers]
  const base = {
    needed: true,
    ok: false,
    blockers: allBlockers,
    cleared,
    remaining: hard,
    problems: [],
    observation: null,
    writeArea: blockerInfo.writeArea,
    notCovered
  }
  if (hard.length === 0) return { ...base, needed: false, ok: true, remaining: [] }
  if (typeof hostEvidence !== 'function') {
    return {
      ...base,
      problems: ['没有安装可信宿主的写区观察（deliveryWriteEvidence），不能证明还有可能写入的执行都已停写']
    }
  }
  const requestedAt = textOf(now) || latestIsoTimeOf(hard.map((blocker) => blocker.notBefore))
  if (requestedAt !== '' && timeMsOf(requestedAt) === null) {
    return { ...base, problems: ['这次停写核对没有给出有效的请求时间，不能核对证据时效'] }
  }
  const request = {
    requestId: randomUUID(),
    requestedAt,
    purpose: 'stop-check',
    moduleDir: textOf(moduleDir),
    sliceId: wantedSlice,
    planGeneration: writerGenerationOf(module),
    target: null,
    writers: hard.map(blockerRequestOf),
    writeArea: blockerInfo.writeArea,
    recordedBoundary: null
  }
  // Validate against a frozen copy of the request: the host seam receives its own object and cannot
  // rewrite the expected request id or request time.
  const expectedRequest = structuredClone(request)
  let observation = null
  try {
    observation = await hostEvidence(structuredClone(request))
  } catch (error) {
    return { ...base, problems: [`宿主写区观察失败：${String(error?.message ?? error)}`] }
  }
  const envelopeProblem = writerObservationProblemOf(observation, expectedRequest)
  if (envelopeProblem !== '') return { ...base, problems: [envelopeProblem] }
  const timeProblem = observationTimeProblemOf({
    observation, request: expectedRequest, recordedBoundary: null, blockers: allBlockers, target: null
  })
  if (timeProblem !== '') return { ...base, problems: [timeProblem] }
  const remaining = []
  const problems = []
  for (const blocker of hard) {
    const match = matchingBlockerEntityOf(observation, blocker)
    if (match.problem !== '') {
      remaining.push(blocker)
      problems.push(match.problem)
      continue
    }
    const bindingProblem = blockerEntityBindingProblemOf(match.entity, blocker)
    if (bindingProblem !== '') {
      remaining.push(blocker)
      problems.push(bindingProblem)
      continue
    }
    const releaseProblem = releaseProofProblemOf(match.entity, blocker)
    if (releaseProblem === '') {
      const attributionProblem = releaseObservationAttributionProblemOf({
        observation, blocker
      })
      if (attributionProblem === '') {
        cleared.push(clearedOf(blocker, 'released', { releaseState: textOf(match.entity.release.state) }))
        continue
      }
      remaining.push(blocker)
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写：${attributionProblem}`)
      continue
    }
    const executionResult = executionFactsOf(match.entity.execution)
    const facts = executionResult.problem === ''
      ? { ...executionResult.facts, executionId: textOf(match.entity.executionId) }
      : null
    if (facts !== null) {
      const readOnlyProblem = blockerReadOnlyClearingProblemOf({
        blocker, observation, facts
      })
      if (readOnlyProblem === '') {
        cleared.push(clearedOf(blocker, 'read-only'))
        continue
      }
      remaining.push(blocker)
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写：${releaseProblem}；${readOnlyProblem}`)
      continue
    }
    remaining.push(blocker)
    problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写：${releaseProblem}；也没有可核对的执行观察（${executionResult.problem}）`)
  }
  return {
    needed: true,
    ok: remaining.length === 0 && problems.length === 0,
    blockers: allBlockers,
    cleared,
    remaining,
    problems,
    observation: observationSummaryOf(observation),
    writeArea: blockerInfo.writeArea,
    notCovered
  }
}

/**
 * The Chinese refusal sentence for a writer admission that found the write area not safe.
 * @param admission - return value of `writerAdmissionOf`
 * @param options - `{ sliceId, taskId, phase, permitTaken }`; `phase` is `register`, `start` or
 *   `handover`, and `permitTaken` marks the refusal that happens after the start permit was written
 * @returns a sentence naming what was not written, the blocking writers and the missing proof
 */
export function writerRefusalTextOf(admission, {
  sliceId = '', taskId = '', phase = 'register', permitTaken = false
} = {}) {
  const problems = Array.isArray(admission?.problems) ? admission.problems : []
  const why = problems.length > 0 ? problems.join('；') : '可信宿主没有给出可以放行的写区观察'
  const label = textOf(taskId) === '' ? textOf(sliceId) : `${textOf(sliceId)} 的交付任务 ${textOf(taskId)}`
  if (phase === 'handover' || permitTaken === true) {
    return `启动资格已经占住，但真正放行前复核没通过，这次没有交给子智能体、也没有扣额度（${label}）：${why}。`
      + '先核对模块记录和宿主观察，再决定是否重新派发；不要按旧消息重试。'
  }
  if (phase === 'start') {
    return `这次派发没有占用启动资格、也没有交给宿主（${label}）：${why}。`
      + '先确认旧写者及后续进程已退出，或由受信宿主给出写区隔离/只读观察后再派发。'
  }
  return `这次登记没有写入、没有占额度（${label}）：${why}。`
    + '先确认旧写者及后续进程已退出，或由受信宿主给出写区隔离/只读观察后再登记；'
    + '任务板完成、状态不在运行或收到停止消息都不算退出证明。'
}
