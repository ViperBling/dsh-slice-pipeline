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
import {
  authorizationDigestOf, isolationBindingProblemOf, isolationDomainPathsOf,
  isolationInterruptionProblemOf, isolationOfGateFacts, isolationPeerProblemOf, isolationProofOf,
  isolationSourceDisjointProblemOf, isolationStableDigestOf, isolationSummaryOf
} from './delivery-isolation.js'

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
/* ------------------------------------------------------------------------------------------------
 * Trusted isolation admission (gateFacts.isolation)
 *
 * The module-record check above only sees records. When the trusted host proves two writers work in
 * separate real write domains (same module and generation, common baseline and user authorization,
 * no dependency conflict, disjoint roots / outputs / caches / Git metadata, bounded permissions and
 * covered derived processes), an isolated writer may run beside another isolated writer of the same
 * module, beside its same-Slice tasks and across Slices. It never degrades to an ordinary writer and
 * never falls back to the host evidence path: a malformed, missing or contradictory proof refuses.
 * The real physical separation is enforced again by the file occupation gate.
 * ---------------------------------------------------------------------------------------------- */

/** The active interruption record of one Slice, or null. */
function activeInterruptionOf(slice) {
  const interruption = isPlainObject(slice?.interruption) ? slice.interruption : null
  return interruption !== null && textOf(interruption.status) === 'active' ? interruption : null
}

/** The first stopping or suspended Slice of one module, or null. */
function moduleSuspensionOf(module) {
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    const status = textOf(slice?.suspension?.status)
    if (status === 'stopping' || status === 'suspended') {
      return { sliceId: textOf(slice?.id), status, suspension: slice.suspension }
    }
  }
  return null
}

/** Whether one Slice depends on another, directly or transitively. */
function sliceDependsOnOf(slices, fromId, toId) {
  const byId = new Map(slices.map((item) => [textOf(item?.id), item]))
  const seen = new Set()
  const visit = (id) => {
    if (id === toId) return true
    if (seen.has(id)) return false
    seen.add(id)
    for (const dep of Array.isArray(byId.get(id)?.dependsOn) ? byId.get(id).dependsOn : []) {
      if (visit(textOf(dep))) return true
    }
    return false
  }
  return visit(fromId)
}

/** Why two Slices cannot be treated as independent parallel writers, or ''. */
function sliceDependencyConflictProblemOf(module, leftId, rightId) {
  if (leftId === '' || rightId === '' || leftId === rightId) return ''
  const slices = Array.isArray(module?.slices) ? module.slices : []
  if (sliceDependsOnOf(slices, leftId, rightId)) return `片 ${leftId} 依赖片 ${rightId}`
  if (sliceDependsOnOf(slices, rightId, leftId)) return `片 ${rightId} 依赖片 ${leftId}`
  return ''
}

/**
 * Why the suspension / interruption rule refuses one writer with this proof, or ''.
 *
 * A Slice with an active interruption may only be written by a trusted isolated writer bound to that
 * same suspension and baseline; while any Slice is stopping or suspended, no ordinary main-area writer
 * is admitted. The real branch root has to stay outside every module workspace root, including the
 * pre-registered independent area the interrupting Slice points at.
 */
function suspensionIsolationRuleProblemOf({ module, slice, proof }) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const interruption = activeInterruptionOf(slice)
  const suspended = moduleSuspensionOf(module)
  if (interruption !== null) {
    if (proof === null) {
      return '这一片是暂停期的插队片：必须有受信宿主绑定挂起记录和独立区的隔离证明（gateFacts.isolation），不能按普通写者放行'
    }
    const problem = isolationInterruptionProblemOf(proof, interruption)
    if (problem !== '') return `插队片不能放行：${problem}`
    const owner = slices.find((item) => textOf(item?.id) === textOf(interruption.suspendedSliceId)) ?? null
    const suspension = isPlainObject(owner?.suspension) ? owner.suspension : null
    if (suspension === null || textOf(suspension.status) !== 'suspended'
      || textOf(suspension.id) !== textOf(interruption.suspensionId)) {
      return '插队片绑定的挂起记录不是这个模块里已暂停的那一片：不能放行插队写者'
    }
    const writeArea = isPlainObject(suspension.writeArea) ? suspension.writeArea : null
    if (writeArea !== null && textOf(writeArea.areaRoot) !== ''
      && pathKey(resolveAbsolute(writeArea.areaRoot)) !== pathKey(proof.interruption.areaRoot)) {
      return '插队片绑定的独立区和挂起时登记的写区不是同一个'
    }
    return ''
  }
  if (suspended !== null) {
    return `模块里有暂停中的片 ${suspended.sliceId}（${suspended.status}）：只有绑定该挂起记录、在独立写区的插队写者可以写；`
      + '主工作区写者不能继续写'
  }
  return ''
}

/** Build the writer boundary one isolated admission records on the attempt. */
function isolationBoundaryOf({ proof, target }) {
  return {
    kind: WRITER_BOUNDARY_ISOLATED,
    verified: true,
    source: 'host',
    hostId: proof.hostId,
    executionId: proof.processes.executionId,
    observedAt: proof.observedAt,
    digest: isolationStableDigestOf(proof),
    cleared: [],
    isolation: isolationSummaryOf(proof)
  }
}

/** Whether two path lists name the same set of normalized locations. */
function samePathSetOf(left, right) {
  const keys = (list) => [...new Set((Array.isArray(list) ? list : []).map((item) => pathKey(item)))].sort()
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right))
}

/**
 * Whether one fresh execution observation really shows the recorded isolated writer still in its own
 * domain with the same bounded permissions. A recorded summary alone is never enough: the host has to
 * observe the live execution identity, roots, outputs, caches, temporary files and coverage again.
 */
function peerObservationMatchesIsolationProblemOf(facts, proof, expectedExecutionId = '') {
  if (textOf(facts.executionId) !== proof.processes.executionId) {
    return '实时观察的执行身份和隔离依据里的执行身份对不上'
  }
  if (textOf(expectedExecutionId) !== '' && textOf(facts.executionId) !== textOf(expectedExecutionId)) {
    return '实时观察的执行身份和登记时固定的那一次对不上'
  }
  if (pathKey(facts.realRoot) !== pathKey(proof.domain.realRoot)) {
    return '实时观察的真实写根和隔离依据对不上'
  }
  if (!samePathSetOf(facts.writableRoots, proof.domain.writableRoots)) {
    return '实时观察的可写根和隔离依据对不上'
  }
  if (!samePathSetOf(facts.outputRoots, proof.domain.outputRoots)
    || !samePathSetOf(facts.cacheRoots, proof.domain.cacheRoots)
    || !samePathSetOf(facts.tempRoots, proof.domain.tempRoots)) {
    return '实时观察的输出、缓存或临时区和隔离依据对不上'
  }
  if ((Array.isArray(facts.aliases) ? facts.aliases : []).length > 0) {
    return '实时观察里出现了路径别名，不能算独立写域'
  }
  if (facts.readOnly !== false || facts.mode !== proof.permissions.mode
    || facts.canWrite !== true || facts.restricted !== true
    || facts.backgroundCovered !== true || (facts.uncovered ?? []).length > 0) {
    return '实时观察到的权限、工具或写通道覆盖和隔离依据对不上'
  }
  return ''
}

/**
 * The module-record half of one isolated writer admission.
 *
 * Every other potential writer is first judged by the existing trusted exit observation: a complete
 * release proof (or read-only observation) in the fresh `hostEvidence` answer clears a stopped history
 * writer, whatever its old boundary or batch was. Only a writer that is still running is cleared as an
 * isolated peer, and only when the fresh observation carries its real isolated execution facts and
 * positive/negative probe records covering the target, every other active peer and the source work
 * tree; a recorded isolation summary alone never clears it. Returns null when neither this call nor
 * its recorded boundary claims a trusted isolation mode (the ordinary path then stays in charge).
 */
async function isolatedModuleAdmissionOf({
  module, moduleDir, purpose, binding, slice, hard, allBlockers, recorded, gateFacts, hostEvidence, now
}) {
  const parsed = isolationOfGateFacts(gateFacts)
  const recordedIsolationPresent = recorded !== null && Object.hasOwn(recorded, 'isolation')
  if (!parsed.present && !recordedIsolationPresent) return null
  const fail = (problems, cleared = []) => writerFailureOf({ problems, blockers: allBlockers, hard, cleared })
  const bindingProblem = writerTargetBindingProblemOf(binding, purpose)
  if (bindingProblem !== '') return fail([bindingProblem])
  let recordedProof = null
  if (recordedIsolationPresent) {
    const parsedRecorded = isolationProofOf(recorded.isolation)
    if (recorded.kind !== WRITER_BOUNDARY_ISOLATED || parsedRecorded.problem !== '') {
      return fail([`登记时的隔离写区依据不可信：${parsedRecorded.problem || '类型不是 isolated'}`])
    }
    recordedProof = parsedRecorded.proof
  }
  if (!parsed.present) {
    return fail(['登记时是按受信隔离写区放行的，现在没有受信宿主重新给出的隔离证明（gateFacts.isolation）：不能按普通写者继续'])
  }
  if (parsed.problem !== '') return fail([parsed.problem])
  if (recorded !== null && !recordedIsolationPresent) {
    return fail(['登记时的写区依据不是受信隔离写域，启动时不能改成隔离写者；要并写请重新登记'])
  }
  const proof = parsed.proof
  const view = writerGateFactsOf({ module, moduleDir, action: purpose, target: binding, gateFacts })
  const proofBindingProblem = isolationBindingProblemOf(proof, view)
  if (proofBindingProblem !== '') return fail([proofBindingProblem])
  const sliceId = textOf(binding.sliceId)
  const area = moduleWriteAreaOf(module)
  if (area.complete !== true || area.roots.length === 0) {
    return fail(['模块的工作区记录不完整，判断不了真实写区和源工作区，不能按受信隔离写区放行'])
  }
  const interruption = activeInterruptionOf(slice)
  const sourceRoots = [...area.roots]
  if (interruption !== null && textOf(interruption.areaRoot) !== '') sourceRoots.push(interruption.areaRoot)
  const sourceProblem = isolationSourceDisjointProblemOf(proof, sourceRoots)
  if (sourceProblem !== '') return fail([sourceProblem])
  const ruleProblem = suspensionIsolationRuleProblemOf({ module, slice, proof })
  if (ruleProblem !== '') return fail([ruleProblem])
  if (recorded !== null) {
    if (isolationStableDigestOf(recordedProof) !== isolationStableDigestOf(proof)) {
      return fail(['登记时固定的隔离写域、共同基准或用户授权和现在不是同一份：不能按旧隔离依据启动'])
    }
  } else if (purpose !== 'register') {
    const existing = (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
      .find((item) => textOf(item?.attemptId) === textOf(binding.attemptId)) ?? null
    if (existing !== null && !isPlainObject(existing.writerBoundary)) {
      return fail(['这次尝试登记时没有按受信隔离写区放行，启动时不能改成隔离写者；要并写请重新登记'])
    }
  }
  const targets = allBlockers
  const base = {
    needed: true,
    ok: true,
    problems: [],
    blockers: allBlockers,
    cleared: [],
    remaining: [],
    boundary: null,
    observation: { source: proof.source, hostId: proof.hostId, observedAt: proof.observedAt },
    targetKind: WRITER_BOUNDARY_ISOLATED
  }
  // No other potential writer is recorded: the first isolated writer of a batch needs no exit evidence,
  // but it is still admitted as an isolated writer (never as an ordinary single writer), so a later
  // peer can join it.
  if (hard.length === 0) {
    return { ...base, boundary: isolationBoundaryOf({ proof, target: binding }) }
  }
  if (typeof hostEvidence !== 'function') {
    return fail([
      `没有安装可信宿主的写区观察（deliveryWriteEvidence），不能证明可能写入的历史或 peer 已经停写或各自隔离：`
        + `${hard.map(describeBlockerOf).join('；')}；这次不按普通写者放行`
    ])
  }
  const requestedAt = textOf(now) || latestIsoTimeOf([
    textOf(binding.attemptCreatedAt),
    ...hard.map((blocker) => blocker.notBefore)
  ])
  if (requestedAt !== '' && timeMsOf(requestedAt) === null) {
    return fail(['这次写区准入没有给出有效的请求时间，不能核对证据时效'])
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
    recordedBoundary: null
  }
  const expectedRequest = structuredClone(request)
  let observation = null
  try {
    observation = await hostEvidence(structuredClone(request))
  } catch (error) {
    return fail([`宿主写区观察失败：${String(error?.message ?? error)}`])
  }
  const envelopeProblem = writerObservationProblemOf(observation, expectedRequest)
  if (envelopeProblem !== '') return fail([envelopeProblem])
  const timeProblem = observationTimeProblemOf({
    observation, request: expectedRequest, recordedBoundary: null, blockers: allBlockers, target: binding
  })
  if (timeProblem !== '') return fail([timeProblem])
  const targetEntityProblem = targetEntityProblemOf(observation.target, binding)
  if (targetEntityProblem !== '') return fail([targetEntityProblem])
  const targetFactsResult = executionFactsOf(observation.target.execution)
  if (targetFactsResult.problem !== '') return fail([`目标执行的观察不完整：${targetFactsResult.problem}`])
  const targetFacts = { ...targetFactsResult.facts, executionId: textOf(observation.target.executionId) }
  const targetIsoProblem = isolatedExecutionProblemOf(targetFacts)
  if (targetIsoProblem !== '') return fail([`目标执行不能算受信隔离写者：${targetIsoProblem}`])
  const targetProbeProblem = probesProblemOf(targetFacts.probes)
  if (targetProbeProblem !== '') return fail([`目标执行的探针记录不完整：${targetProbeProblem}`])
  const targetMatchProblem = peerObservationMatchesIsolationProblemOf(targetFacts, proof, textOf(binding.executionId))
  if (targetMatchProblem !== '') return fail([`目标执行的实时观察和受信隔离证明对不上：${targetMatchProblem}`])
  const moduleRoots = moduleWriteAreaOf(module).workspaces.filter((item) => item.known)
    .map((item) => ({ label: '源工作区', path: item.root, key: item.key }))
  const cleared = []
  const clearedHow = new Map()
  const problems = []
  const activeIsolated = [{ label: '目标执行', facts: targetFacts }]
  const pendingIsolated = []
  const clearedKey = (blocker) => blocker.kind === 'attempt'
    ? `attempt:${blocker.sliceId}:${blocker.attemptId}`
    : `slice:${blocker.sliceId}`
  // Pass 1: every other attempt. A real release/read-only observation clears history first; a still
  // running writer needs both its recorded trusted isolation proof and fresh probe-backed facts.
  for (const blocker of hard) {
    if (blocker.kind !== 'attempt') continue
    const match = matchingBlockerEntityOf(observation, blocker)
    if (match.problem !== '') {
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写或隔离：${match.problem}`)
      continue
    }
    const entityBinding = blockerEntityBindingProblemOf(match.entity, blocker)
    if (entityBinding !== '') {
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写或隔离：${entityBinding}`)
      continue
    }
    const releaseProblem = releaseProofProblemOf(match.entity, blocker)
    if (releaseProblem === '') {
      const attributionProblem = releaseObservationAttributionProblemOf({ observation, blocker })
      if (attributionProblem === '') {
        cleared.push(clearedOf(blocker, 'released', { releaseState: textOf(match.entity.release.state) }))
        clearedHow.set(clearedKey(blocker), 'released')
        continue
      }
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写：${attributionProblem}`)
      continue
    }
    const executionResult = executionFactsOf(match.entity.execution)
    const facts = executionResult.problem === ''
      ? { ...executionResult.facts, executionId: textOf(match.entity.executionId) }
      : null
    if (facts === null) {
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写或隔离：${releaseProblem}；也没有可核对的执行观察（${executionResult.problem}）`)
      continue
    }
    const readOnlyProblem = blockerReadOnlyClearingProblemOf({ blocker, observation, facts })
    if (readOnlyProblem === '') {
      cleared.push(clearedOf(blocker, 'read-only'))
      clearedHow.set(clearedKey(blocker), 'read-only')
      continue
    }
    const isolatedProblem = isolatedExecutionProblemOf(facts)
    const probeProblem = isolatedProblem === '' ? probesProblemOf(facts.probes) : ''
    if (isolatedProblem !== '' || probeProblem !== '') {
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写或隔离：${releaseProblem}；${readOnlyProblem}；${isolatedProblem || probeProblem}`)
      continue
    }
    // Fresh isolated facts with complete probes: only now may a recorded isolation proof clear a peer.
    const recordedPeer = isPlainObject(blocker.recordedBoundary) ? blocker.recordedBoundary : null
    const peerIsolationRaw = recordedPeer !== null && Object.hasOwn(recordedPeer, 'isolation')
      ? recordedPeer.isolation : null
    let why = ''
    if (peerIsolationRaw !== null) {
      const peerParsed = isolationProofOf(peerIsolationRaw)
      if (recordedPeer.kind !== WRITER_BOUNDARY_ISOLATED || peerParsed.problem !== '') {
        why = `登记时的隔离依据不可信：${peerParsed.problem || `类型是 ${textOf(recordedPeer.kind) || '未写'}`}`
      } else {
        const peer = peerParsed.proof
        if (peer.sliceId !== textOf(blocker.sliceId) || peer.taskId !== textOf(blocker.taskId)
          || (peer.attemptId !== '' && peer.attemptId !== textOf(blocker.attemptId))) {
          why = '隔离依据和它的片、任务或尝试对不上'
        } else if (textOf(blocker.executionId) !== '' && peer.processes.executionId !== textOf(blocker.executionId)) {
          why = '隔离依据和这条记录的执行身份对不上'
        } else if (textOf(facts.executionId) !== peer.processes.executionId) {
          why = '实时观察的执行身份和隔离依据对不上'
        } else {
          why = peerObservationMatchesIsolationProblemOf(facts, peer, textOf(blocker.executionId))
          if (why === '') why = isolationPeerProblemOf(proof, peer, { sourceRoots: area.roots })
        }
      }
    } else if (recordedPeer !== null) {
      // A recorded boundary of the older shape is rechecked against the fresh facts; it is never read
      // from the summary alone.
      const recheck = recordedBoundaryRecheckOf({ facts, binding: blocker.binding, recorded: recordedPeer, observation })
      if (recheck.problem !== '') why = recheck.problem
      else if (recheck.kind !== WRITER_BOUNDARY_ISOLATED) why = `登记时的写区依据不是隔离写者（${recheck.kind || textOf(recordedPeer.kind)}）`
    } else {
      why = '没有受信隔离写者依据，实时隔离观察不能单独当作可并行的 peer'
    }
    if (why === '') why = sliceDependencyConflictProblemOf(module, sliceId, textOf(blocker.sliceId))
    if (why !== '') {
      problems.push(`${describeBlockerOf(blocker)} 还不能确认已停写或隔离：${why}`)
      continue
    }
    activeIsolated.push({ label: describeBlockerOf(blocker), facts })
    pendingIsolated.push(blocker)
  }
  // Attempt-level mutual isolation has to be settled before any Slice-level judgement: only then may a
  // Slice blocker whose every attempt just cleared as an isolated peer count as covered. A live peer
  // was required above to carry fresh probe-backed isolated facts; released/read-only history already
  // cleared without being asked to prove it is still running.
  if (problems.length === 0 && pendingIsolated.length > 0) {
    const isoProblem = isolationCompatibilityProblemOf({ active: activeIsolated, moduleRoots })
    if (isoProblem !== '') {
      problems.push(isoProblem)
    } else {
      for (const blocker of pendingIsolated) {
        cleared.push(clearedOf(blocker, 'isolated'))
        clearedHow.set(clearedKey(blocker), 'isolated')
      }
    }
  }
  // Pass 2: Slice-level blockers. A stopped Slice clears by its own release observation; a Slice that
  // is still writing clears only when every one of its attempts was cleared as a live isolated peer
  // above (no separate slice-level exit proof is required for that). When a Slice has no active writer
  // left (only released/read-only history), its independent Slice blocker still has to be cleared by
  // its own trusted exit observation or is refused.
  for (const blocker of hard) {
    if (blocker.kind !== 'slice') continue
    const match = matchingBlockerEntityOf(observation, blocker)
    let released = false
    if (match.problem === '') {
      const entityBinding = blockerEntityBindingProblemOf(match.entity, blocker)
      if (entityBinding === '') {
        const releaseProblem = releaseProofProblemOf(match.entity, blocker)
        if (releaseProblem === '') {
          const attributionProblem = releaseObservationAttributionProblemOf({ observation, blocker })
          if (attributionProblem === '') {
            cleared.push(clearedOf(blocker, 'released', { releaseState: textOf(match.entity.release.state) }))
            clearedHow.set(clearedKey(blocker), 'released')
            released = true
          }
        }
      }
    }
    if (released) continue
    if (blocker.damaged === true) {
      problems.push(`${describeBlockerOf(blocker)} 的交付记录损坏，不能当隔离写者放行`)
      continue
    }
    if (textOf(blocker.pendingCheckRunId) !== '' || textOf(blocker.status) === 'checking') {
      problems.push(`${describeBlockerOf(blocker)} 可能正在写（检查或待处理检查），隔离证明不能覆盖它`)
      continue
    }
    const attemptsOfSlice = hard.filter((item) => item.kind === 'attempt' && textOf(item.sliceId) === textOf(blocker.sliceId))
    const outcomes = attemptsOfSlice.map((item) => clearedHow.get(clearedKey(item)))
    const anyIsolated = outcomes.includes('isolated')
    const allSettled = outcomes.length > 0
      && outcomes.every((how) => how === 'isolated' || how === 'released' || how === 'read-only')
    if (!(anyIsolated && allSettled)) {
      problems.push(`${describeBlockerOf(blocker)} 还有没被当下隔离证据覆盖的写入活动`)
      continue
    }
    const depProblem = sliceDependencyConflictProblemOf(module, sliceId, textOf(blocker.sliceId))
    if (depProblem !== '') {
      problems.push(`${describeBlockerOf(blocker)} 和这次派发有依赖关系：${depProblem}`)
      continue
    }
    cleared.push(clearedOf(blocker, 'isolated'))
    clearedHow.set(clearedKey(blocker), 'isolated')
  }
  if (problems.length > 0) return fail(problems, cleared)
  return {
    ...base,
    cleared,
    boundary: isolationBoundaryOf({ proof, target: binding }),
    observation: observationSummaryOf(observation)
  }
}

/**
 * Decide whether one built-in dispatch may register, take its start permit or be handed to the host.
 *
 * With trusted `gateFacts.isolation` the isolated rule above decides from the proof and the isolation
 * evidence recorded on the other attempts; while any Slice is stopping or suspended only a read-only
 * execution may pass the ordinary path. Without isolation facts this is the old module-record check.
 */
async function moduleWriterAdmissionOf(options = {}) {
  const input = isPlainObject(options) ? options : {}
  const { module, action = 'register', target = null, recordedBoundary = null, gateFacts = null } = input
  const purpose = textOf(action)
  const binding = isPlainObject(target) ? target : null
  const sliceId = textOf(binding?.sliceId)
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === sliceId) ?? null
  const parsedIsolation = isolationOfGateFacts(gateFacts)
  const recorded = isPlainObject(recordedBoundary) ? recordedBoundary : null
  const isolationEvidence = parsedIsolation.present || (recorded !== null && Object.hasOwn(recorded, 'isolation'))
  if (isolationEvidence && WRITER_PURPOSES.includes(purpose) && purpose !== 'stop-check'
    && binding !== null && textOf(binding.kind) === 'attempt' && sliceId !== '' && slice !== null) {
    const blockerInfo = writeBlockersOf(module, {
      targetSliceId: sliceId,
      targetAttemptId: textOf(binding.attemptId)
    })
    if (recorded !== null) {
      const recordedProblem = recordedBoundaryTrustProblemOf(recorded)
      if (recordedProblem !== '') {
        return writerFailureOf({ problems: [recordedProblem], blockers: blockerInfo.blockers, hard: blockerInfo.blockers, cleared: [] })
      }
    }
    return isolatedModuleAdmissionOf({
      module,
      moduleDir: textOf(input.moduleDir),
      purpose,
      binding,
      slice,
      hard: [...blockerInfo.blockers],
      allBlockers: blockerInfo.blockers,
      recorded,
      gateFacts,
      hostEvidence: input.hostEvidence ?? null,
      now: textOf(input.now)
    })
  }
  const admission = await recordLevelWriterAdmissionOf(input)
  const suspended = moduleSuspensionOf(module)
  const interrupting = slice !== null && activeInterruptionOf(slice) !== null
  if (admission.ok === true && admission.targetKind !== WRITER_BOUNDARY_READ_ONLY && (suspended !== null || interrupting)) {
    const why = suspended !== null
      ? `模块里有暂停中的片 ${suspended.sliceId}（${suspended.status}）`
      : '这一片有生效中的插队独立区记录'
    return writerFailureOf({
      problems: [`${why}：主工作区写者不能继续写；只有绑定该挂起记录、在独立写区的受信隔离写者可以写`],
      blockers: Array.isArray(admission.blockers) ? admission.blockers : [],
      hard: Array.isArray(admission.blockers) ? admission.blockers : [],
      cleared: []
    })
  }
  return admission
}

async function recordLevelWriterAdmissionOf({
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

/** The shared write-area authority a caller installed, or null when there is none. */
function writerGateOf(gate) {
  return isPlainObject(gate) && typeof gate.claim === 'function' ? gate : null
}

/**
 * The gate and the host facts one caller hands to the writer checks, or an empty object.
 *
 * Only the trusted host installs a gate; a context without one keeps the module-record check alone.
 * The facts come from the host's own function - the installation identity and the authorization record -
 * and never from a request. A facts function that fails fails the call; it never becomes a silent pass.
 * @param context - action context (`deliveryWriterGate`, `deliveryWriterGateFactsOf`)
 * @param request - `{ moduleDir, module, slice, sliceId, session, taskId, requestId, attemptId, phase }`
 * @returns `{ gate, gateFacts }` when a gate is installed, `{}` otherwise
 */
export async function writerGateSeamOf(context, request = {}) {
  const gate = writerGateOf(context?.deliveryWriterGate)
  if (gate === null) return {}
  const factsOf = context?.deliveryWriterGateFactsOf
  if (typeof factsOf !== 'function') return { gate, gateFacts: null }
  const answered = await factsOf(request)
  return { gate, gateFacts: answered !== null && typeof answered === 'object' ? answered : null }
}

/** Why a gate answer refused, as one sentence. */
function gateProblemsOf(answer) {
  if (Array.isArray(answer?.problems) && answer.problems.length > 0) {
    return answer.problems.map((item) => String(item)).join('；')
  }
  if (textOf(answer?.problem) !== '') return textOf(answer.problem)
  return '没有给出原因'
}

/**
 * The facts one module-record call presents to the shared write-area authority.
 *
 * The fields the request carries (`requestId`, `attemptId`, `session`, the presented execution id) are
 * only bindings the authority cross-checks; the installation, the authorization and the real execution
 * come from the host, not from here. The path whitelist is recorded and never is an exception.
 */
function writerGateFactsOf({ module, moduleDir, action, target, gateFacts }) {
  const sliceId = textOf(target?.sliceId)
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === sliceId) ?? null
  const host = isPlainObject(gateFacts) ? gateFacts : {}
  // The live host's permission observation checks the module reference against the authorization scope;
  // carry the same normalized module reference the host facts use (the gate itself ignores it).
  let moduleRef = ''
  try {
    moduleRef = textOf(moduleDir) === '' ? '' : pathKey(resolveAbsolute(moduleDir))
  } catch {
    moduleRef = ''
  }
  const facts = {
    phase: textOf(action) || 'register',
    intent: 'write',
    requestId: textOf(target?.requestId),
    attemptId: textOf(target?.attemptId),
    protocol: isTeamDelivery(slice) ? 'team-v2' : 'legacy',
    moduleDir: textOf(moduleDir),
    moduleRef,
    sliceId,
    taskId: textOf(target?.taskId),
    planGeneration: writerGenerationOf(module),
    baselineDigest: textOf(target?.baselineDigest),
    stage: textOf(target?.stage),
    role: textOf(target?.role),
    actor: { rootId: '', sessionId: textOf(target?.session), executionId: textOf(target?.executionId) },
    areas: moduleWriteAreaOf(module).roots,
    pathWhitelist: (Array.isArray(slice?.scope) ? slice.scope : []).map((item) => String(item))
  }
  if (isPlainObject(host.installation)) facts.installation = host.installation
  if (isPlainObject(host.authorization)) facts.authorization = host.authorization
  if (Object.hasOwn(host, 'isolation') && host.isolation !== undefined && host.isolation !== null) {
    facts.isolation = host.isolation
  }
  return facts
}

/**
 * Decide whether one built-in dispatch may register, take its start permit or be handed to the host.
 *
 * Without a gate this is the module-record check alone, unchanged. With a gate the module-record check
 * has to pass first and the shared write-area authority has the last word: a module whose own records
 * show no other writer is not admitted while another module, root or protocol holds the same physical
 * area. The occupation the authority opens is returned separately as `occupation` and never becomes
 * part of the writer boundary record.
 * @param options - the module-record options (`module`, `moduleDir`, `action`, `target`, `hostEvidence`,
 *   `recordedBoundary`, `now`) plus the optional `gate` and `gateFacts` (`{ installation, authorization }`,
 *   both host facts)
 * @returns the module-record answer; when the gate refused, `ok: false` with `problems` naming the gate
 *   and `gate` set; when it granted, the same answer plus `occupation` and `gate`
 */
export async function writerAdmissionOf(options = {}) {
  const { gate = null, gateFacts = null, ...rest } = isPlainObject(options) ? options : {}
  const admission = await moduleWriterAdmissionOf({ ...rest, gateFacts })
  const authority = writerGateOf(gate)
  if (authority === null || admission.ok !== true) return admission
  // A proven read-only execution writes nothing and keeps no write occupation: it never waits behind
  // an isolated writer or a shared write area.
  if (admission.targetKind === WRITER_BOUNDARY_READ_ONLY) return admission
  const facts = writerGateFactsOf({
    module: rest.module, moduleDir: rest.moduleDir, action: rest.action, target: rest.target, gateFacts
  })
  let claimed = null
  try {
    claimed = await authority.claim(facts)
  } catch (error) {
    claimed = { ok: false, state: 'unknown', problems: [`宿主写区权威调用失败：${String(error?.message ?? error)}`] }
  }
  if (claimed?.ok !== true) return writerGateRefusalOf(admission, `宿主写区权威没有放行：${gateProblemsOf(claimed)}`, claimed)
  const occupationId = textOf(claimed.occupationId)
  const version = Number.isInteger(claimed.version) ? claimed.version : null
  if (occupationId === '' || version === null) {
    // A grant nobody could ever release or compare is not a grant: it must not become a registration.
    return writerGateRefusalOf(admission, '宿主写区权威放行时没有给出可核对的占用（occupationId / version）：不登记、不占额度', claimed)
  }
  return {
    ...admission,
    occupation: { occupationId, version },
    gate: claimed
  }
}

/** The module-record answer turned into a refusal by the shared write-area authority. */
function writerGateRefusalOf(admission, problem, claimed) {
  return {
    needed: true,
    ok: false,
    problems: [problem],
    blockers: Array.isArray(admission.blockers) ? admission.blockers : [],
    cleared: Array.isArray(admission.cleared) ? admission.cleared : [],
    remaining: Array.isArray(admission.remaining) ? admission.remaining : [],
    boundary: null,
    observation: admission.observation ?? null,
    targetKind: 'none',
    occupation: null,
    gate: claimed ?? null
  }
}

/** The intents one whole-phase occupation may be opened for. */
const WRITER_HOLD_INTENTS = new Set(['write', 'candidate', 'revert', 'integration'])

/** The Slice record one whole-phase occupation is about, or null. */
function holdSliceOf(module, sliceId) {
  return (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === textOf(sliceId)) ?? null
}

/** One refusal of a whole-phase occupation that never reached the authority. */
function writerHoldRefusalOf(problem, gate = null) {
  return { needed: true, ok: false, problems: [problem], occupation: null, gate }
}

/**
 * Take or re-check the shared write-area occupation of one whole phase.
 *
 * A candidate freeze, a revert and a legacy native or background writer each have to exclude every
 * other writer of the same physical area from their first observation until their last side effect.
 * One read-only `verify` cannot do that, and neither can a lock kept in memory: this function asks the
 * shared authority for the occupation and hands back the identity and version it has to be re-checked
 * and released with. Re-checking means calling it again with the same request and the `occupation` it
 * returned; the authority answers inside its critical section and does not change the version.
 * @param options - `{ context, module, moduleDir, sliceId, session, requestId, intent, taskId,
 *   attemptId, occupation, phase, gateRequired }`; `context` carries the trusted `deliveryWriterGate`
 *   and `deliveryWriterGateFactsOf`, `session` is the caller the host resolved, `occupation` is the
 *   `{ occupationId, version }` of an occupation to re-check, and `gateRequired` refuses a context
 *   without an authority instead of falling back to the module records alone. The protocol is never
 *   taken from the request: it is read from the module record of this Slice, and the host facts
 *   request carries that same value.
 *
 *   Strict recovery that opens a NEW occupation after an interrupted run passes `priorOccupation`
 *   (`{ occupationId, requestId, version }`) from its trusted archive, with its own new `requestId` and
 *   `occupation: null`. The shared authority then has to find that exact old record, check its module,
 *   Slice, generation, intent, protocol and write scope against this call's trusted facts, settle it
 *   (in-register takeover or a retired record whose old operation and processes are proven ended), and
 *   only then may a new occupation open. An old occupation token is never re-checked or released here.
 * @returns `{ needed, ok, problems, occupation, gate }`; `occupation` is `{ occupationId, version }`
 *   when the authority granted and null otherwise, and `needed: false` only when no authority is
 *   installed and none is required
 */
export async function writerHoldOf(options = {}) {
  const input = isPlainObject(options) ? options : {}
  const intent = textOf(input.intent)
  const moduleDir = textOf(input.moduleDir)
  const sliceId = textOf(input.sliceId)
  const session = textOf(input.session)
  const requestId = textOf(input.requestId)
  if (!WRITER_HOLD_INTENTS.has(intent)) {
    return writerHoldRefusalOf(`整段写区占用的意图不明（应为 ${[...WRITER_HOLD_INTENTS].join(' / ')}）：没有占写区`)
  }
  if (requestId === '' || session === '' || sliceId === '') {
    return writerHoldRefusalOf('整段写区占用缺少请求重试键、登记会话或片编号：没有占写区')
  }
  const priorInput = input.priorOccupation
  let priorOccupation = null
  if (priorInput !== undefined && priorInput !== null) {
    if (!isPlainObject(priorInput)) {
      return writerHoldRefusalOf('严格恢复要核对的旧写区占用档案形状不对（应为 { occupationId, requestId, version }）：没有占写区')
    }
    const priorOccupationId = textOf(priorInput.occupationId)
    const priorRequestId = textOf(priorInput.requestId)
    const priorVersion = priorInput.version
    if (priorOccupationId === '' || priorRequestId === '' || !Number.isInteger(priorVersion) || priorVersion < 1) {
      return writerHoldRefusalOf('严格恢复要核对的旧写区占用档案缺少有效的占用编号、请求重试键或版本：没有占写区')
    }
    if (priorRequestId === requestId) {
      return writerHoldRefusalOf('严格恢复的新写区占用不能沿用旧占用的请求重试键：换一个新的请求，也不能拿旧占用编号做续持重核')
    }
    if (isPlainObject(input.occupation)) {
      return writerHoldRefusalOf('严格恢复核对旧写区占用时不能同时按旧占用编号或版本续持重核：先核旧占用，再申请新的占用')
    }
    priorOccupation = { occupationId: priorOccupationId, requestId: priorRequestId, version: priorVersion }
  }
  const module = input.module
  const slice = holdSliceOf(module, sliceId)
  const protocol = isTeamDelivery(slice) ? 'team-v2' : 'legacy'
  const seam = await writerGateSeamOf(input.context, {
    moduleDir,
    module,
    slice,
    sliceId,
    planGeneration: writerGenerationOf(module),
    session,
    taskId: textOf(input.taskId),
    attemptId: textOf(input.attemptId),
    requestId,
    phase: textOf(input.phase) || intent,
    intent,
    protocol
  })
  const authority = writerGateOf(seam.gate)
  if (authority === null) {
    if (priorOccupation !== null) {
      return writerHoldRefusalOf('没有安装写区权威（deliveryWriterGate）：不能按同一权威核对并结清旧写区占用，状态未知，没有占写区')
    }
    return input.gateRequired === true
      ? writerHoldRefusalOf('没有安装写区权威（deliveryWriterGate）：整段占用不能只凭模块记录放行')
      : { needed: false, ok: true, problems: [], occupation: null, gate: null }
  }
  if (typeof authority.release !== 'function') {
    return writerHoldRefusalOf('写区权威没有 release：这个权威不能承担整段占用')
  }
  const area = moduleWriteAreaOf(module)
  if (area.complete !== true || area.roots.length === 0) {
    return writerHoldRefusalOf(`这个模块的写区读不出来（${area.problem || '没有可核对的登记工作区'}）：没有占写区`)
  }
  const host = isPlainObject(seam.gateFacts) ? seam.gateFacts : null
  if (host === null || !isPlainObject(host.installation) || !isPlainObject(host.authorization)) {
    return writerHoldRefusalOf('宿主没有给出这次占用的安装身份或授权记录：缺项，没有占写区')
  }
  let facts = null
  if (intent === 'integration') {
    // Integration-only whole-area occupation: only the pre-registered non-primary Git integration
    // workspace of this Slice, bound to the live received integrator attempt, the common baseline and
    // the host-authorised integration grant. The caller cannot widen the area: the proof's whole domain
    // has to stay inside that registered root, and that root must be disjoint from primary and every
    // other registered workspace.
    const parsed = isolationProofOf(input.integrationProof)
    if (parsed.problem !== '') {
      return writerHoldRefusalOf(`整合专用占用缺少可读的整合区受信隔离证明（integrationProof）：${parsed.problem}`)
    }
    const proof = parsed.proof
    const problems = []
    if (textOf(host.installation?.installId) !== proof.installId
      || textOf(host.installation?.hostId) !== proof.hostId) {
      problems.push('宿主安装身份和整合区隔离证明不是同一个')
    }
    // Two grants are bound separately and must not be conflated: `host.authorization` is the ordinary
    // start grant the gate's permission check validates, while the independent integration grant the
    // proof binds comes from the host's own `integrationAuthorization` fact.
    if (!isPlainObject(host.integrationAuthorization)) {
      problems.push('宿主没有给出独立整合作业授权（integrationAuthorization）：不能只拿开工授权当整合授权')
    } else if (authorizationDigestOf(host.integrationAuthorization) !== proof.authorizationDigest) {
      problems.push('宿主给出的独立整合作业授权（integrationAuthorization）和整合区隔离证明绑定的授权不一致')
    }
    if (!isTeamDelivery(slice)) problems.push('整合专用占用只用于交付协议 V2 的片')
    if (moduleDir === '' || pathKey(resolveAbsolute(moduleDir)) !== pathKey(proof.moduleDir)) {
      problems.push('整合区隔离证明的模块目录和这次占用对不上')
    }
    if (proof.planGeneration !== writerGenerationOf(module)) problems.push('整合区隔离证明不是这一代计划的')
    if (proof.sliceId !== sliceId) problems.push('整合区隔离证明的片和这次占用对不上')
    if (proof.interruption !== null) problems.push('整合区隔离证明不能绑定挂起插队记录')
    if (textOf(input.taskId) !== '' && textOf(input.taskId) !== proof.taskId) {
      problems.push('调用方给的 taskId 和整合区隔离证明不一致')
    }
    if (textOf(input.attemptId) !== '' && textOf(input.attemptId) !== proof.attemptId) {
      problems.push('调用方给的 attemptId 和整合区隔离证明不一致')
    }
    if (session !== proof.session) problems.push('整合占用会话和整合区隔离证明的会话不一致')
    const primaryName = textOf(module?.primaryWorkspace)
    const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
    const primaryRoot = primaryName === '' ? '' : textOf(workspaces[primaryName]?.root)
    const workspaceName = textOf(slice?.workspace)
    const targetRoot = workspaceName === '' ? '' : textOf(workspaces[workspaceName]?.root)
    if (primaryName === '' || primaryRoot === '' || targetRoot === '') {
      problems.push('模块没有登记主工作区或这一片的预登记整合工作区：不能证明是独立非主 Git 目标')
    } else {
      if (workspaceName === primaryName) problems.push('这一片登记在主工作区：不能当整合专用占用的非主目标')
      if (pathKey(resolveAbsolute(targetRoot)) !== pathKey(proof.domain.realRoot)) {
        problems.push('整合区隔离证明的真实根和这一片预登记的整合工作区不一致')
      }
    }
    const targetAbs = targetRoot === '' ? '' : resolveAbsolute(targetRoot)
    const targetKey = targetAbs === '' ? '' : pathKey(targetAbs)
    const otherRoots = area.workspaces
      .filter((item) => item.known && item.key !== targetKey)
      .map((item) => resolveAbsolute(item.root))
    if (primaryRoot === '' || !otherRoots.some((root) => pathKey(root) === pathKey(primaryRoot))) {
      problems.push('整合目标不在已登记工作区集合里，无法核对主区边界')
    }
    if (targetAbs === '') {
      problems.push('这一片没有登记整合工作区根')
    } else {
      for (const item of isolationDomainPathsOf(proof.domain)) {
        if (!isInside(item.path, targetAbs)) {
          problems.push(`整合区隔离证明把${item.label}（${item.path}）扩到了预登记整合区根（${targetAbs}）之外：不准由调用者扩大写区`)
          break
        }
      }
    }
    const disjoint = isolationSourceDisjointProblemOf(proof, otherRoots)
    if (disjoint !== '') problems.push(`整合写域不能和主区或其他已登记工作区重叠：${disjoint}`)
    const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    const attempt = attempts.find((item) => textOf(item?.attemptId) === proof.attemptId) ?? null
    if (attempt === null) {
      problems.push('模块记录里没有这次整合尝试（隔离证明绑定的 attemptId）')
    } else {
      if (textOf(attempt.channel) === 'external') problems.push('整合尝试是外部通道，不能写入独立整合区')
      if (textOf(attempt.role) !== 'tasker') problems.push('整合尝试不是 Tasker 执行')
      if (textOf(attempt.status) !== 'received') {
        problems.push(`整合尝试还没有正式收件（当前状态「${textOf(attempt.status) || '未写'}」）`)
      }
      if (textOf(attempt.requestId) !== proof.requestId || textOf(attempt.taskId) !== proof.taskId
        || textOf(attempt.session) !== proof.session) {
        problems.push('整合区隔离证明绑定的任务、尝试、请求或会话和模块记录对不上')
      }
      if (inputVersionDigestOf(attempt.inputVersion) !== proof.inputDigest) {
        problems.push('整合区隔离证明的输入版本和模块里这次整合尝试的输入版本对不上')
      }
      if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== proof.planGeneration) {
        problems.push('整合尝试属于别的计划代次')
      }
    }
    if (problems.length > 0) return writerHoldRefusalOf(`整合专用占用不能成立：${problems.join('；')}`)
    facts = writerGateFactsOf({
      module,
      moduleDir,
      action: 'register',
      target: { sliceId, requestId, attemptId: proof.attemptId, taskId: proof.taskId, session: proof.session },
      gateFacts: host
    })
    facts.intent = 'integration'
    delete facts.isolation
    facts.baselineDigest = proof.inputDigest
    facts.integrationProof = proof
    facts.integrationAuthorization = host.integrationAuthorization
    facts.integration = {
      root: targetAbs,
      workspace: workspaceName,
      primaryRoot: resolveAbsolute(primaryRoot),
      otherRoots
    }
    // The occupation's execution identity is the real integration job bound in the trusted proof.
    facts.actor = { ...(isPlainObject(facts.actor) ? facts.actor : {}), executionId: proof.processes.executionId }
    facts.executionId = proof.processes.executionId
  } else {
    facts = writerGateFactsOf({
      module,
      moduleDir,
      action: 'register',
      target: { sliceId, requestId, attemptId: textOf(input.attemptId), taskId: textOf(input.taskId), session },
      gateFacts: host
    })
    facts.intent = intent
    // A whole-phase occupation (candidate freeze / rollback) always holds the shared write area in the
    // ordinary single-writer way; a per-writer isolation proof is not a whole-phase hold.
    delete facts.isolation
  }
  if (priorOccupation !== null) facts.priorOccupation = { ...priorOccupation }
  const held = isPlainObject(input.occupation) ? input.occupation : null
  if (held !== null) {
    facts.occupationId = textOf(held.occupationId)
    facts.version = held.version
  }
  let claimed = null
  try {
    claimed = await authority.claim(facts)
  } catch (error) {
    claimed = { ok: false, state: 'unknown', problems: [`宿主写区权威调用失败：${String(error?.message ?? error)}`] }
  }
  if (claimed?.ok !== true) {
    return {
      needed: true,
      ok: false,
      problems: [`宿主写区权威没有放行整段占用：${gateProblemsOf(claimed)}`],
      occupation: null,
      gate: claimed ?? null
    }
  }
  const occupationId = textOf(claimed.occupationId)
  const version = Number.isInteger(claimed.version) ? claimed.version : null
  if (occupationId === '' || version === null) {
    return writerHoldRefusalOf('宿主写区权威放行时没有给出可核对的占用（occupationId / version）：不认作占用', claimed)
  }
  return { needed: true, ok: true, problems: [], occupation: { occupationId, version }, gate: claimed }
}

/**
 * Release one whole-phase occupation the shared authority granted.
 *
 * The authority retires an occupation only for the request, session, module and Slice it was
 * registered with, at the version the caller holds, and only when the host proves the operation is
 * over. An answer that is not a plain `released` leaves the occupation in place, so an unknown result
 * is never followed by a retry with new facts.
 * @param options - `{ context, moduleDir, sliceId, session, requestId, occupation }`; `occupation` is
 *   the `{ occupationId, version }` `writerHoldOf` returned
 * @returns `{ needed, ok, state, problems, gate }`
 */
export async function writerHoldReleaseOf(options = {}) {
  const input = isPlainObject(options) ? options : {}
  const held = isPlainObject(input.occupation) ? input.occupation : null
  const occupationId = textOf(held?.occupationId)
  const version = Number.isInteger(held?.version) ? held.version : null
  if (occupationId === '' || version === null) {
    return {
      needed: true,
      ok: false,
      state: 'refused',
      problems: ['没有可核对的写区占用（occupationId / version）：不释放'],
      gate: null
    }
  }
  const authority = writerGateOf(input.context?.deliveryWriterGate)
  if (authority === null || typeof authority.release !== 'function') {
    return {
      needed: true,
      ok: false,
      state: 'unknown',
      problems: ['没有安装写区权威（deliveryWriterGate）：不能确认释放'],
      gate: null
    }
  }
  let answer = null
  try {
    answer = await authority.release({
      occupationId,
      version,
      requestId: textOf(input.requestId),
      moduleDir: textOf(input.moduleDir),
      sliceId: textOf(input.sliceId),
      actor: { sessionId: textOf(input.session) }
    })
  } catch (error) {
    answer = { ok: false, state: 'unknown', problems: [`宿主写区权威调用失败：${String(error?.message ?? error)}`] }
  }
  return {
    needed: true,
    ok: answer?.ok === true,
    state: textOf(answer?.state),
    problems: Array.isArray(answer?.problems) ? answer.problems.map((item) => String(item)) : [],
    gate: answer ?? null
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
async function moduleWriterStopCheckOf({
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
 * Check whether every possible writer of one workspace has really stopped writing.
 *
 * Without a gate this is the module-record check alone, unchanged. With a gate a module whose own
 * records are clear still has to learn from the shared write-area authority that nobody else, in any
 * module, root or protocol, can still write the same physical area; an unknown answer is not a pass.
 * @param options - the module-record options (`module`, `moduleDir`, `sliceId`, `hostEvidence`,
 *   `currentCheckRunId`, `currentCheckNumber`, `now`) plus the optional `gate` and `gateFacts`
 * @returns the module-record answer; when the gate does not report `clear`, `ok: false` with `problems`
 *   naming the gate and `gate` set
 */
export async function writerStopCheckOf(options = {}) {
  const { gate = null, gateFacts = null, ...rest } = isPlainObject(options) ? options : {}
  const stop = await moduleWriterStopCheckOf(rest)
  const authority = writerGateOf(gate)
  if (authority === null || stop.ok !== true) return stop
  const facts = writerGateFactsOf({
    module: rest.module, moduleDir: rest.moduleDir, action: 'register', target: { sliceId: rest.sliceId }, gateFacts
  })
  facts.intent = 'candidate'
  // A stop check verifies the shared write area is empty; it is not an isolated writer claim.
  delete facts.isolation
  let seen = null
  try {
    seen = await authority.verify(facts)
  } catch (error) {
    seen = { ok: false, state: 'unknown', problems: [`宿主写区权威调用失败：${String(error?.message ?? error)}`] }
  }
  if (seen?.ok !== true || textOf(seen?.state) !== 'clear') {
    return {
      ...stop,
      needed: true,
      ok: false,
      problems: [
        `宿主写区权威没有确认写区已空：${gateProblemsOf(seen)}`,
        ...(Array.isArray(stop.problems) ? stop.problems : [])
      ],
      gate: seen ?? null
    }
  }
  return { ...stop, gate: seen }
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

// The raw-probe / host-settlement judgements stay in their own module so the collaboration records and
// the writer gate can both call them without a cycle; they are re-exported here for the callers that
// already import the collaboration boundary.
export {
  parallelWorkersOf, possibleWriterOf, readOnlyExecutionOf, takeoverOf
} from './delivery-boundary-evidence.js'
