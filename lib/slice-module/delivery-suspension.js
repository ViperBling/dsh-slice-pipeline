/**
 * Safe suspension and resumption of one in-flight Slice.
 *
 * A Slice that has to give way to an independent pending Slice is never simply moved aside: the state
 * file first records `slice.suspension.status = 'stopping'`, which blocks every ordinary advance and
 * re-dispatch of that Slice, and only after a trusted host proves that every writer, background job and
 * derived process stopped (and that the interrupting Slice has its own registered Git workspace, truly
 * disjoint from the suspended one, on a common trusted baseline) does the record become `'suspended'`.
 * Resumption re-checks that the interrupting Slice handed control back and that permission, dependencies,
 * scope, inputs, baseline and evidence stayed exactly as they were; a conflict is refused with the
 * differing items named and never taken over silently.
 *
 * The trusted port `context.deliverySuspension` is the only source of approvals, sealing, stop evidence,
 * independent-area proofs and the synchronous final check. This module is intentionally free of static
 * imports so every other module can import the pure predicates without creating an import cycle; the
 * store, the reminder module and the delivery modules are loaded lazily inside the two actions.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-suspension
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

/** The prefix every refusal shown to a person carries. */
const PREFIX = 'slice_module：'
/** Schema of one `slice.suspension` record. */
const SUSPENSION_SCHEMA = 1
/** The trusted host port methods a suspension needs; a missing one refuses the action. */
const SUSPENSION_PORT_METHODS = [
  'approve', 'seal', 'quiesce', 'proveInterruptArea', 'verifyResume', 'finalCheck', 'release'
]
/** The two states a stored suspension may have. */
const SUSPENSION_STATES = ['stopping', 'suspended']
/** Actions that speak about the whole module (or the plan): their sliceId cannot narrow them. */
const MODULE_SCOPED_ACTIONS = [
  'schedule', 'skip', 'unskip', 'upgrade', 'close', 'replan', 'decide', 'outline-ingest',
  'outline-approve', 'resolve', 'revert'
]
/** Actions that only read state and may always run. */
const READ_ACTIONS = ['status']
/** Actions whose own handler judges the suspension record. */
const SELF_GATED_ACTIONS = ['suspend', 'resume', 'init']
/** Slice statuses that mean the interrupting Slice has finished its own write work. */
const HANDED_BACK_INTERRUPT_STATUSES = [
  'planned', 'delivered', 'accepted', 'submitted', 'finished', 'abandoned', 'reverted'
]
/** Slice statuses of an already delivered dependency. */
const DELIVERED_DEPENDENCY_STATUSES = ['delivered', 'accepted', 'submitted', 'finished']
/**
 * The personal approvals of the interrupting Slice that stay possible once it is really suspended: it
 * still has to obtain its own start confirmation, design confirmation and acceptance for its own Slice.
 */
const INTERRUPT_HOST_OPERATIONS = ['start-confirmation', 'design-confirmation', 'acceptance']
/** The stop evidence must cover every writer class, not merely be an object. */
const REQUIRED_QUIESCE_COVERAGE = ['writers', 'background', 'processes']
/** The resume verdict must report each of these checks as passed; an empty `{ ok: true }` is not enough. */
export const REQUIRED_RESUME_CHECKS = ['permission', 'dependency', 'scope', 'input', 'baseline', 'evidence', 'interrupt-handover']
/** Slice statuses that mean the original Slice delivered or ended and has nothing left to yield. */
const ENDED_SLICE_STATUSES = ['delivered', 'accepted', 'submitted', 'finished', 'abandoned', 'reverted']
/** Attempt statuses that still stand for work that may be out (mirrors delivery-observation). */
const IN_FLIGHT_ATTEMPT_STATUSES = ['reserved', 'starting', 'running', 'started', 'unknown']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String(error?.message ?? error ?? '未知错误')
}

function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isThenable(value) {
  return value !== null && typeof value === 'object' && typeof value.then === 'function'
}

/** Deterministic JSON text of a value: object keys sorted, undefined members dropped. */
function stableOf(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableOf).join(',')}]`
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableOf(value[key])}`).join(',')}}`
}

function digestOf(value) {
  return createHash('sha256').update(stableOf(value)).digest('hex')
}

/** Normalized absolute path for comparisons (case-insensitive on Windows). */
function normalizedPath(value) {
  const raw = textOf(value)
  if (raw === '') return ''
  const absolute = resolve(raw)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function samePath(left, right) {
  const a = normalizedPath(left)
  const b = normalizedPath(right)
  return a !== '' && a === b
}

function rootsOverlap(left, right) {
  const a = normalizedPath(left)
  const b = normalizedPath(right)
  if (a === '' || b === '') return false
  if (a === b) return true
  const withSepA = a.endsWith(sep) ? a : `${a}${sep}`
  const withSepB = b.endsWith(sep) ? b : `${b}${sep}`
  return a.startsWith(withSepB) || b.startsWith(withSepA)
}

/** The current clock as ISO text, from the action context when it provides one. */
function nowTextOf(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null || value === '') return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** The plan generation of a module document. */
function generationOf(module) {
  return Number.isSafeInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** The Slice record with this id, or null. */
function sliceOf(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => isPlainObject(item) && textOf(item.id) === wanted) ?? null
}

/**
 * Whether a Slice has any record proving it really started.
 * @param slice - one Slice record
 * @returns true when design / baseline / dispatch / check / review evidence exists
 */
export function sliceStartedOf(slice) {
  if (!isPlainObject(slice)) return false
  const status = textOf(slice.status)
  if (status !== '' && status !== 'planned') return true
  if (slice.deliveryV2 !== undefined && slice.deliveryV2 !== null) return true
  if (Number.isInteger(slice.dispatches) && slice.dispatches > 0) return true
  const usage = isPlainObject(slice.usage) ? slice.usage : {}
  for (const entry of Object.values(usage)) {
    if (!isPlainObject(entry)) continue
    if (Number.isInteger(entry.dispatches) && entry.dispatches > 0) return true
    if (Number.isInteger(entry.fixRounds) && entry.fixRounds > 0) return true
  }
  if (Array.isArray(slice.checks) && slice.checks.length > 0) return true
  if (Array.isArray(slice.reviews) && slice.reviews.length > 0) return true
  if (Array.isArray(slice.verifications) && slice.verifications.length > 0) return true
  if (isPlainObject(slice.snapshots) && textOf(slice.snapshots.base) !== '') return true
  if (Array.isArray(slice.parts) && slice.parts.length > 0) return true
  return false
}

/**
 * The suspension state stored on one Slice.
 * @param slice - one Slice record
 * @returns `'none'` (no record), `'stopping'`, `'suspended'`, or `'invalid'` (present but unreadable)
 */
export function suspensionStateOf(slice) {
  if (!isPlainObject(slice)) return 'none'
  if (!Object.hasOwn(slice, 'suspension') || slice.suspension === null || slice.suspension === undefined) return 'none'
  if (!isPlainObject(slice.suspension)) return 'invalid'
  const status = textOf(slice.suspension.status)
  return SUSPENSION_STATES.includes(status) ? status : 'invalid'
}

/**
 * Every Slice of a module that carries a suspension record (a broken record counts: fail closed).
 * @param module - the module document
 * @returns the Slices, in module order
 */
export function suspendedSlicesOf(module) {
  return (Array.isArray(module?.slices) ? module.slices : [])
    .filter((slice) => isPlainObject(slice) && suspensionStateOf(slice) !== 'none')
}

/**
 * Whether this module has any Slice being suspended or suspended right now.
 * A record that cannot be read counts as suspended (fail closed): reads stay read-only and no state advances.
 * @param module - the module document
 * @returns true when at least one Slice carries a suspension record
 */
export function moduleSuspendedOf(module) {
  return suspendedSlicesOf(module).length > 0
}

/**
 * The interruption record stored on the interrupting Slice, or null.
 * @param slice - one Slice record
 * @returns the `slice.interruption` object, or null when absent
 */
export function interruptionStateOf(slice) {
  if (!isPlainObject(slice) || !Object.hasOwn(slice, 'interruption')) return null
  if (slice.interruption === null || slice.interruption === undefined) return null
  return isPlainObject(slice.interruption) ? slice.interruption : { status: 'invalid' }
}

/**
 * Why the module may not relay / wake a root right now, or null.
 * Any stopping, suspended or unreadable suspension record blocks every cross-root message: a late relay
 * could otherwise wake a root into dispatching or advancing the paused Slice.
 * @param module - the module document
 * @returns a Chinese sentence, or null
 */
export function relayBlockedBySuspensionOf(module) {
  const active = suspendedSlicesOf(module)
  if (active.length === 0) return null
  const ids = active.map((slice) => textOf(slice.id)).join('、')
  return `模块里有挂起或停写待核的片（${ids}）：暂停期间不投递跨根中继，也不唤醒会话；先 resume 恢复原片`
}

/**
 * Whether the interrupting Slice already holds a live hand-over from a suspended Slice.
 * @param module - the module document
 * @param sliceId - the interrupting Slice id
 * @returns `{ slice, suspension, suspendedSlice, marker }` or null
 */
function activeInterruptionOf(module, sliceId) {
  const slice = sliceOf(module, sliceId)
  const marker = interruptionStateOf(slice)
  if (marker === null) return null
  const suspensionSlice = suspendedSlicesOf(module).find((item) => textOf(item?.suspension?.id) === textOf(marker.suspensionId)) ?? null
  return { slice, marker, suspensionSlice }
}

function attemptInFlightOf(attempt) {
  return IN_FLIGHT_ATTEMPT_STATUSES.includes(textOf(attempt?.status))
}

/**
 * The pure per-action gate every caller asks before running an action while a Slice is suspended.
 *
 * The gate is an allow-list: while a module carries a suspension record, only reading, the two suspension
 * actions themselves, a `revoke` human operation, the controlled wrap-up of attempts that existed before
 * the stop, and the interrupting Slice's formal V2 work once the record is really `'suspended'` pass.
 * Module-scoped actions are refused no matter which sliceId they name, so an unrelated Slice id cannot
 * be used to move the plan or the old Slice forward.
 * @param module - the module document
 * @param options - `{ action, sliceId, params }` of the call about to run
 * @returns a Chinese sentence explaining the refusal, or null when the action may run
 */
export function suspensionProblemOf(module, { action = '', sliceId = '', params = {} } = {}) {
  const active = suspendedSlicesOf(module)
  if (active.length === 0) return null
  const act = textOf(action)
  const sid = textOf(sliceId)
  const p = isPlainObject(params) ? params : {}
  if (READ_ACTIONS.includes(act) || SELF_GATED_ACTIONS.includes(act)) return null
  const broken = active.find((slice) => suspensionStateOf(slice) === 'invalid')
  if (broken !== undefined) {
    return `${textOf(broken.id)} 的挂起记录损坏或状态无法识别：先人工核对 module.json；暂停期不能推进任何动作`
  }
  const ids = active.map((slice) => textOf(slice.id)).join('、')
  const suspended = active.filter((slice) => suspensionStateOf(slice) === 'suspended')
  const stopping = active.filter((slice) => suspensionStateOf(slice) === 'stopping')
  // A person taking the grants back is a stop-loss: it must never be blocked by a suspension.
  if (act === 'host-operation') {
    const leadOperation = textOf(p.leadOperation)
    if (leadOperation === 'revoke') return null
    // The interrupting Slice still obtains its own version-bound personal approvals (start confirmation,
    // design confirmation, acceptance) for its own Slice only, and only once the suspension is really
    // suspended; it never gets the technical upgrade, a rollback or a cross-root relay through this gate.
    if (suspended.length > 0 && stopping.length === 0 && leadOperation !== '' && sid !== '') {
      const interruptId = textOf(suspended[0]?.suspension?.interruptId)
      if (sid === interruptId && INTERRUPT_HOST_OPERATIONS.includes(leadOperation)) return null
    }
    return `模块里有挂起或停写待核的片（${ids}）：暂停期间只允许撤权（revoke），以及 suspended 后插队片自己的必要审批（${INTERRUPT_HOST_OPERATIONS.join(' / ')}，只限插队片）；其他人工确认和跨根中继/唤醒一律不做`
  }
  if (MODULE_SCOPED_ACTIONS.includes(act)) {
    return `模块里有挂起或停写待核的片（${ids}）：暂停期间不能用模块级动作 ${act} 改动模块或计划（换一个 sliceId 也不能绕过）；先 resume 恢复原片`
  }
  if (sid === '') {
    return `模块里有挂起或停写待核的片（${ids}）：暂停期间不能执行没有指定片的动作 ${act}；只允许 status、暂停片的受控收尾，或 suspended 后插队片的正式 V2 动作`
  }
  // The paused Slice itself: only controlled wrap-up of attempts that were already on record.
  const own = active.find((slice) => textOf(slice.id) === sid) ?? null
  if (own !== null) {
    const state = suspensionStateOf(own)
    const record = own.suspension
    if (act === 'delivery-attempt') {
      const op = textOf(p.op)
      const attemptId = textOf(p.attemptId)
      const held = Array.isArray(record?.held?.attemptIds) ? record.held.attemptIds.map((item) => String(item)) : []
      if (op === 'reconcile') return null
      if (op === 'receive' || op === 'cancel') {
        if (attemptId !== '' && held.includes(attemptId)) return null
        return `${sid} 正在挂起（${state}）：只允许对暂停前已登记的交付尝试做受控收尾；`
          + `尝试 ${attemptId || '（未给出）'} 不在暂停前已登记的列表里，迟到件不能推进这一片`
      }
      if (op === 'started') {
        if (state === 'stopping' && attemptId !== '' && held.includes(attemptId)) return null
        return `${sid} 正在挂起（${state}）：暂停期间不确认新的启动（started）；先等停写核验完成或恢复`
      }
      return `${sid} 正在挂起（${state}，让位给 ${textOf(record?.interruptId)}）：暂停期间不能登记新派发或重派；`
        + '只能对暂停前已有的尝试做受控收尾（receive / cancel / reconcile），要重派先 resume'
    }
    return `${sid} 正在挂起（${state}，让位给 ${textOf(record?.interruptId)}）：暂停期间 ${act} 不能执行；`
      + '只允许受控收尾，恢复请先 resume'
  }
  // Once a stop is still being verified, the interrupting Slice may not start at all.
  if (suspended.length === 0 && stopping.length > 0) {
    const stopRecord = stopping[0]
    const interruptId = textOf(stopRecord?.suspension?.interruptId)
    if (sid === interruptId) {
      return `${textOf(stopRecord.id)} 停写待核（stopping）：插队片 ${sid} 在原片停写与独立区证明齐备前不得开工或登记；先重新调用 suspend 核对停写`
    }
    return `模块里有停写待核的片（${textOf(stopRecord.id)}）：停写待核期间除受控收尾、status 与重新核对停写外不推进其他片（${sid} 的 ${act} 已拦）`
  }
  const recordSlice = suspended[0] ?? null
  const record = recordSlice?.suspension ?? null
  const interruptId = textOf(record?.interruptId)
  if (sid === interruptId) {
    // A resume handover in progress keeps the whole pause in force: the interrupting Slice may not keep
    // writing while the original Slice is being handed back (even after the host confirmed the release).
    if (isPlainObject(record?.handover)) {
      return `${textOf(recordSlice?.id)} 正在恢复交接（交权待核，操作号 ${textOf(record.handover.operationId)}）：`
        + `插队片 ${sid} 不得继续写；等原片恢复完成，或按同一操作号重新调用 resume 核实`
    }
    const live = activeInterruptionOf(module, sid)
    if (live === null || textOf(live.marker?.status) !== 'active'
      || textOf(live.marker?.suspensionId) !== textOf(record?.id)) {
      return `${sid} 还没有拿到受信的插队独立写区凭证（slice.interruption 缺失或不匹配）：暂停期间不得开工`
    }
    if (act === 'slice-start' && textOf(p.deliveryMode) !== 'team-v2') {
      return `${sid} 是插队片：挂起期间只准正式 V2 开工，slice-start 必须显式带 deliveryMode: 'team-v2'；旧路不能借用共享主工作区`
    }
    return null
  }
  return `模块里有挂起中的片（${ids}）：暂停期间只有插队片 ${interruptId} 可以按正式 V2 推进；${sid} 的 ${act} 要等原片恢复后再做`
}

/**
 * Why a new built-in delivery registration for an interrupting Slice may not be booked, or null.
 *
 * The interrupting Slice has to present the trusted host's isolation proof bound to this very
 * interruption: the suspended Slice, the registered independent workspace root, the common trusted
 * baseline, the plan generation and the Slice itself. A missing, unrelated or shared-workspace proof is
 * refused; the shared main workspace is never treated as the ready independent area.
 * @param options - `{ module, sliceId, gateFacts }`; `gateFacts` is the trusted facts of the registration
 * @returns a Chinese sentence, or null when there is no active interruption or the proof is bound
 */
export function interruptRegisterProblemOf({ module = null, sliceId = '', gateFacts = null } = {}) {
  const live = activeInterruptionOf(module, sliceId)
  if (live === null) return null
  const marker = live.marker
  if (textOf(marker?.status) !== 'active') return null
  const sitting = live.suspensionSlice
  const record = sitting?.suspension ?? null
  if (sitting === null || record === null || textOf(record.status) !== 'suspended'
    || textOf(record.interruptId) !== textOf(sliceId)) {
    return `${textOf(sliceId)} 的插队凭证对不上任何 suspended 的原片记录：拒绝登记写者`
  }
  const isolation = isPlainObject(gateFacts?.isolation) ? gateFacts.isolation : null
  if (isolation === null || isolation.invalid === true || textOf(isolation.source) !== 'host') {
    return `${textOf(sliceId)} 是插队片：没有受信隔离写域证明（gateFacts.isolation 缺失或无效），不能把共享主工作区当成独立区来登记写者`
  }
  const binding = isPlainObject(isolation.interruption) ? isolation.interruption : null
  if (binding === null) {
    return `${textOf(sliceId)} 的隔离证明没有绑定这次插队（isolation.interruption 缺失）：拒绝登记写者`
  }
  if (textOf(binding.suspensionId) !== textOf(marker.suspensionId)
    || textOf(binding.suspendedSliceId) !== textOf(marker.suspendedSliceId)) {
    return `${textOf(sliceId)} 的隔离证明绑定的是另一次挂起，不是当前这次插队：拒绝登记写者`
  }
  if (!samePath(binding.areaRoot, marker.areaRoot)) {
    return `${textOf(sliceId)} 的隔离证明写区（${textOf(binding.areaRoot) || '未写'}）不是记录的独立区根（${textOf(marker.areaRoot) || '未写'}）：拒绝登记写者`
  }
  if (!sameBaselineOf(binding.baseline, marker.baseline)) {
    return `${textOf(sliceId)} 的隔离证明没有绑定记录的插队共同基准（id / commit / sha256 对不上）：拒绝登记写者`
  }
  if (!sameBaselineOf(isolation.baseline, marker.baseline)) {
    return `${textOf(sliceId)} 的隔离证明基线和插队快照对不上：拒绝登记写者`
  }
  if (isolation.independent !== true) {
    return `${textOf(sliceId)} 的隔离证明没有确认独立写域（independent 不为 true）：拒绝登记写者`
  }
  if (Number.isSafeInteger(isolation.planGeneration) && isolation.planGeneration !== generationOf(module)) {
    return `${textOf(sliceId)} 的隔离证明不是这个计划代次的：拒绝登记写者`
  }
  if (textOf(isolation.sliceId) !== textOf(sliceId)) {
    return `${textOf(sliceId)} 的隔离证明是给另一片的：拒绝登记写者`
  }
  return null
}

function baselineTextOf(value) {
  if (!isPlainObject(value)) return null
  const id = textOf(value.id)
  const commit = textOf(value.commit)
  const sha256 = textOf(value.sha256).toLowerCase()
  if (id === '' || commit === '' || sha256 === '') return null
  return { id, commit, sha256 }
}

function sameBaselineOf(left, right) {
  const a = baselineTextOf(left)
  const b = baselineTextOf(right)
  if (a === null || b === null) return false
  return a.id === b.id && a.commit === b.commit && a.sha256 === b.sha256
}

/**
 * The protected snapshot taken when the Slice starts yielding, used to prove on resume that nothing but
 * controlled attempt wrap-up moved while it was suspended.
 * @param module - the module document
 * @param slice - the paused Slice record
 * @returns a plain object with the copied fields and one digest over them
 */
export function protectionSnapshotOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspaceName = textOf(slice?.workspace)
  const workspace = isPlainObject(workspaces[workspaceName]) ? workspaces[workspaceName] : null
  const core = isPlainObject(slice) ? structuredClone(slice) : {}
  for (const key of ['suspension', 'suspensionHistory', 'interruption', 'deliveryV2', 'dispatchWatch']) {
    delete core[key]
  }
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const snapshot = {
    sliceId: textOf(slice?.id),
    planGeneration: generationOf(module),
    sliceStatus: textOf(slice?.status),
    stage: textOf(slice?.status),
    workspace: workspaceName,
    workspaceVcs: textOf(workspace?.vcs),
    workspaceRoot: textOf(workspace?.root),
    workspaceDigest: digestOf(workspace),
    scope: Array.isArray(slice?.scope) ? structuredClone(slice.scope) : [],
    dependsOn: Array.isArray(slice?.dependsOn) ? [...slice.dependsOn] : [],
    baselineDigest: digestOf(slice?.snapshots ?? null),
    base: textOf(slice?.snapshots?.base),
    coreDigest: digestOf(core),
    attemptsAtStop: attempts.map((attempt) => ({
      attemptId: textOf(attempt?.attemptId),
      taskId: textOf(attempt?.taskId),
      status: textOf(attempt?.status)
    }))
  }
  return { ...snapshot, digest: digestOf(snapshot) }
}

/**
 * Every difference between the snapshot taken at the stop and the live Slice, named one by one.
 * @param snapshot - the stored `slice.suspension.snapshot`
 * @param module - the live module document
 * @param slice - the live paused Slice
 * @returns Chinese conflict sentences; empty when the scene is unchanged
 */
export function snapshotConflictProblemsOf(snapshot, module, slice) {
  if (!isPlainObject(snapshot) || !isPlainObject(slice)) return ['没有可核对的暂停现场快照（挂起记录损坏）']
  const now = protectionSnapshotOf(module, slice)
  const problems = []
  if (now.sliceStatus !== textOf(snapshot.sliceStatus)) {
    problems.push(`原片阶段从「${textOf(snapshot.sliceStatus)}」变成「${now.sliceStatus}」`)
  }
  if (now.workspace !== textOf(snapshot.workspace)) {
    problems.push(`原片登记工作区从「${textOf(snapshot.workspace)}」变成「${now.workspace}」`)
  }
  if (!samePath(now.workspaceRoot, textOf(snapshot.workspaceRoot))) {
    problems.push('原片登记工作区的真实根变了')
  }
  if (now.workspaceVcs !== textOf(snapshot.workspaceVcs)) problems.push('原片工作区的版本控制类型变了')
  if (digestOf(now.scope) !== digestOf(Array.isArray(snapshot.scope) ? snapshot.scope : [])) {
    problems.push('原片范围 scope 变了')
  }
  if (digestOf(now.dependsOn) !== digestOf(Array.isArray(snapshot.dependsOn) ? snapshot.dependsOn : [])) {
    problems.push('原片依赖 dependsOn 变了')
  }
  if (now.baselineDigest !== textOf(snapshot.baselineDigest) || now.base !== textOf(snapshot.base)) {
    problems.push('原片底稿/基线快照（snapshots / base）变了')
  }
  if (now.coreDigest !== textOf(snapshot.coreDigest)) {
    problems.push('原片的受保护记录（设计/预算/检查/审查/报告/证据等）变了')
  }
  return problems
}

/** Whether a dependency path leads from `fromId` to `targetId`. */
function dependsOnTransitively(module, fromId, targetId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const seen = new Set()
  const stack = [textOf(fromId)]
  while (stack.length > 0) {
    const currentId = stack.pop()
    if (currentId === '' || seen.has(currentId)) continue
    seen.add(currentId)
    const current = slices.find((item) => textOf(item?.id) === currentId)
    const deps = Array.isArray(current?.dependsOn) ? current.dependsOn.map((item) => textOf(item)) : []
    if (deps.includes(textOf(targetId))) return true
    for (const dep of deps) if (!seen.has(dep)) stack.push(dep)
  }
  return false
}

/** Why the interrupting Slice already handed control back, as a list of conflicts. */
function interruptHandoverProblemsOf(module, record, interruptId) {
  const problems = []
  const slice = sliceOf(module, interruptId)
  if (slice === null) return [`插队片 ${interruptId} 的记录不在了，无法核对它是否已交权`]
  const status = textOf(slice.status)
  if (!HANDED_BACK_INTERRUPT_STATUSES.includes(status)) {
    problems.push(`插队片 ${interruptId} 还没交权（当前状态「${status || '未写'}」）：要等它交付或结束后才能恢复原片`)
  }
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const inFlight = attempts.filter((attempt) => attemptInFlightOf(attempt))
  if (inFlight.length > 0) {
    problems.push(`插队片 ${interruptId} 还有在途交付尝试（${inFlight.map((item) => textOf(item.attemptId)).join('、')}）没交回，不能恢复原片`)
  }
  const marker = interruptionStateOf(slice)
  if (marker !== null && textOf(marker.suspensionId) !== textOf(record?.id)) {
    problems.push(`插队片 ${interruptId} 的插队凭证是另一次挂起的，和当前记录对不上`)
  }
  if (status === 'planned' && sliceStartedOf(slice)) {
    problems.push(`插队片 ${interruptId} 仍有开工/基线记录却停在 planned：无法证明它已交权`)
  }
  return problems
}

/** The reminder schedule ids queued on one Slice before the stop. */
function queuedRemindersOf(slice) {
  const list = []
  const watchId = textOf(slice?.dispatchWatch?.scheduleId)
  if (watchId !== '') list.push({ kind: 'dispatch-watch', scheduleId: watchId })
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  for (const attempt of attempts) {
    const scheduleId = textOf(attempt?.reminder?.scheduleId)
    if (scheduleId !== '') list.push({ kind: 'attempt', scheduleId, attemptId: textOf(attempt?.attemptId) })
  }
  return list
}

/** The trusted suspension port, or a refusal that names what is missing. */
function trustedPortOf(context) {
  const port = context?.deliverySuspension
  const missing = SUSPENSION_PORT_METHODS.filter((name) => typeof port?.[name] !== 'function')
  if (!isPlainObject(port) || missing.length > 0) {
    fail(`当前工具实例没有安装受信的安全挂起端口（deliverySuspension）：缺 ${missing.join(' / ') || '整个端口'}；`
      + '没有发起审批，也没有改任何状态')
  }
  return port
}

/** A fresh suspension record id. */
function newSuspensionId(sliceId, at) {
  const compact = textOf(at).replace(/[^0-9A-Za-z]/g, '').slice(0, 15)
  return `SUS-${sliceId}-${compact || Date.now()}-${createHash('sha256')
    .update(`${sliceId}:${at}:${Math.random()}:${process.pid}`).digest('hex').slice(0, 8)}`
}

/**
 * The topology why this pair cannot take part in a suspension, or null.
 * Pure apart from path normalization: no IO and no state is written.
 * @param options - `{ module, slice, interrupt, sliceId, interruptId }`
 * @returns a Chinese sentence, or null
 */
function suspendPairProblemOf({ module, slice, interrupt, sliceId, interruptId }) {
  if (slice === null) return `找不到要暂停的片 ${sliceId}`
  if (interrupt === null) return `找不到要插队的独立待做片 ${interruptId}（interruptId 必须指向已排期、未开工的待做片）`
  if (sliceId === interruptId) return '要暂停的片和插队片不能是同一片'
  const state = suspensionStateOf(slice)
  if (state === 'invalid') return `${sliceId} 的挂起记录损坏或状态无法识别：先人工核对 module.json`
  const status = textOf(slice.status)
  if (ENDED_SLICE_STATUSES.includes(status)) {
    return `${sliceId} 当前状态「${status}」已经交付或结束，没有需要挂起让位的在途工作`
  }
  if (status === 'planned' || status === '') {
    return `${sliceId} 当前状态「${status || '未写'}」还没有开工：只有已开工、未交付的片可以安全挂起让位`
  }
  if (!sliceStartedOf(slice)) return `${sliceId} 还没有真正开工（没有设计/基线/检查/派发记录）：没有需要挂起让位的在途工作`
  for (const other of Array.isArray(module?.slices) ? module.slices : []) {
    if (textOf(other?.id) === sliceId) continue
    if (suspensionStateOf(other) !== 'none') {
      return `模块里已有挂起或停写待核的片 ${textOf(other?.id)}：同一时间只允许一片挂起，先恢复它再挂起 ${sliceId}`
    }
  }
  if (suspensionStateOf(interrupt) !== 'none' || interruptionStateOf(interrupt) !== null) {
    return `插队片 ${interruptId} 自己带着挂起或插队记录：不能再当插队片`
  }
  const interruptStatus = textOf(interrupt.status ?? 'planned')
  if (interruptStatus !== 'planned' || sliceStartedOf(interrupt)) {
    return `插队片 ${interruptId} 必须是未开工的待做片（当前状态「${interruptStatus || '未写'}」或已有开工记录）：不能拿已开工的片插队`
  }
  if (dependsOnTransitively(module, sliceId, interruptId)) {
    return `被暂停片 ${sliceId} 依赖插队片 ${interruptId}：插队片不是独立待做片，不能拿来让位`
  }
  if (dependsOnTransitively(module, interruptId, sliceId)) {
    return `插队片 ${interruptId} 依赖被暂停片 ${sliceId}：不能拿依赖被暂停片的片来插队`
  }
  // The interrupting Slice has to be independent right now: an ordinary dependency that is not delivered
  // yet (and not waived by the user) means it is not ready to take the interruption window.
  const interruptDeps = Array.isArray(interrupt.dependsOn) ? interrupt.dependsOn.map((item) => textOf(item)) : []
  const waivers = isPlainObject(interrupt.dependencyWaivers) ? interrupt.dependencyWaivers : {}
  for (const depId of interruptDeps) {
    if (depId === '' || depId === sliceId) continue
    const dep = sliceOf(module, depId)
    const delivered = dep !== null && DELIVERED_DEPENDENCY_STATUSES.includes(textOf(dep.status))
    if (!delivered && !Object.hasOwn(waivers, depId)) {
      return `插队片 ${interruptId} 依赖的 ${depId} 还没交付（当前状态「${textOf(dep?.status) || '未写'}」）：普通外部依赖未交付，不能拿它插队让位`
    }
  }
  // The interrupting Slice has to use an already registered Git workspace that is truly disjoint from the
  // suspended Slice's workspace: slice-actions snapshots and checks by slice.workspace, so a different
  // directory name inside the same workspace is not an independent area.
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const interruptWorkspaceName = textOf(interrupt?.workspace)
  const interruptWorkspace = isPlainObject(workspaces[interruptWorkspaceName]) ? workspaces[interruptWorkspaceName] : null
  if (interruptWorkspaceName === '' || interruptWorkspace === null) {
    return `插队片 ${interruptId} 没有登记专用工作区（slice.workspace / module.workspaces）：不能把共享主工作区当成独立区`
  }
  if (textOf(interruptWorkspace.vcs) !== 'git') {
    return `插队片 ${interruptId} 的登记工作区 ${interruptWorkspaceName} 不是 Git 工作区（vcs=${textOf(interruptWorkspace.vcs) || '未写'}）：只支持已登记的专用 Git 工作区`
  }
  const interruptRoot = textOf(interruptWorkspace.root)
  if (interruptRoot === '') return `插队片 ${interruptId} 的登记工作区 ${interruptWorkspaceName} 没有真实根`
  const primaryWorkspaceName = textOf(module?.primaryWorkspace)
  if (primaryWorkspaceName !== '' && interruptWorkspaceName === primaryWorkspaceName) {
    return `插队片 ${interruptId} 登记的是主工作区 ${primaryWorkspaceName}：独立登记的插队区必须是主工作区之外的专用 Git 工作区，不能把共享主工作区当独立区`
  }
  const suspendedWorkspaceName = textOf(slice?.workspace)
  const suspendedWorkspace = isPlainObject(workspaces[suspendedWorkspaceName]) ? workspaces[suspendedWorkspaceName] : null
  const suspendedRoot = textOf(suspendedWorkspace?.root)
  if (suspendedWorkspaceName !== '' && suspendedWorkspaceName === interruptWorkspaceName) {
    return `插队片 ${interruptId} 和被暂停片 ${sliceId} 登记的是同一个工作区 ${interruptWorkspaceName}：同 workspace 不能只按独立区名称放行；请预先登记真正分离的专用 Git 工作区`
  }
  if (suspendedRoot !== '' && (samePath(suspendedRoot, interruptRoot) || rootsOverlap(suspendedRoot, interruptRoot))) {
    return `插队片 ${interruptId} 的工作区根（${interruptRoot}）与被暂停片 ${sliceId} 的根（${suspendedRoot}）相同、别名或互相嵌套：不是真实分离的独立区`
  }
  return null
}

/**
 * Whether the host's independent-area proof is bound to this very interruption and this registered
 * workspace. The proof must name the registered workspace root as `areaRoot`, confirm `sharedWithMain:
 * false`, carry a complete common baseline and an isolation id.
 * @param options - `{ proof, interruptWorkspace, suspendedRoot, sliceId, interruptId }`
 * @returns `{ problem, normalized }`
 */
function areaProofOf({ proof, interruptWorkspace, suspendedRoot, sliceId, interruptId }) {
  if (!isPlainObject(proof)) return { problem: '宿主没有返回独立写区与共同基准证明', normalized: null }
  if (proof.sharedWithMain !== false) {
    return { problem: `独立区证明没有确认与原片/共享主工作区不相交（sharedWithMain 必须为 false）`, normalized: null }
  }
  const areaRoot = textOf(proof.areaRoot)
  if (areaRoot === '') return { problem: '独立区证明缺少区根（areaRoot）', normalized: null }
  if (!samePath(areaRoot, textOf(interruptWorkspace?.root))) {
    return {
      problem: `独立区证明的区根（${areaRoot}）不是插队片登记工作区 ${textOf(interruptWorkspace?.name) || ''} 的真实根（${textOf(interruptWorkspace?.root)}）：不接受工作区之外的临时名称`,
      normalized: null
    }
  }
  if (suspendedRoot !== '' && (samePath(areaRoot, suspendedRoot) || rootsOverlap(areaRoot, suspendedRoot))) {
    return { problem: `独立区证明的区根（${areaRoot}）与被暂停片的工作区根重叠：不能把共享工作区当独立区`, normalized: null }
  }
  const baseline = baselineTextOf(proof.baseline)
  if (baseline === null) return { problem: '独立区证明缺少完整的共同基准（baseline 需含 id / commit / sha256）', normalized: null }
  const isolationId = textOf(proof.isolationId)
  if (isolationId === '') return { problem: '独立区证明缺少隔离证明编号（isolationId）', normalized: null }
  if (proof.workspaceName !== undefined && textOf(proof.workspaceName) !== textOf(interruptWorkspace?.name)) {
    return { problem: `独立区证明绑定的工作区（${textOf(proof.workspaceName)}）不是插队片登记的工作区`, normalized: null }
  }
  return {
    problem: '',
    normalized: {
      schema: 1,
      suspensionSliceId: sliceId,
      interruptId,
      areaRoot: textOf(interruptWorkspace?.root),
      workspaceName: textOf(interruptWorkspace?.name),
      baseline,
      isolationId,
      sharedWithMain: false,
      provedAt: textOf(proof.provedAt) || null,
      evidence: isPlainObject(proof.evidence) ? structuredClone(proof.evidence) : null
    }
  }
}

/** The real path of an existing directory, or a refusal; a missing path never falls back to its spelling. */
async function strictRealPathOf(value, label) {
  const raw = textOf(value)
  if (raw === '') return { ok: false, path: '', problem: `${label}没有写真实根` }
  try {
    return { ok: true, path: normalizedPath(await realpath(raw)), problem: '' }
  } catch (error) {
    return { ok: false, path: '', problem: `读不到${label}的真实路径（${reasonOf(error)}）；不允许按字面路径回落` }
  }
}

/**
 * The Git identity of one real workspace: its work-tree top and its common git directory.
 * `runGit` returns `{ code, stdout, stderr }` and already strips redirected-Git environment variables
 * (`gitEnv`), so this reads `stdout` and never re-implements that environment itself.
 */
async function gitIdentityOf(realRoot, label) {
  try {
    const { runGit } = await import('./git.js')
    const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: realRoot })
    const common = await runGit(['rev-parse', '--git-common-dir'], { cwd: realRoot })
    const topRaw = textOf(top.stdout)
    const commonRaw = textOf(common.stdout)
    if (topRaw === '' || commonRaw === '') return { ok: false, identity: null, problem: `${label}的 Git 身份读不出来（rev-parse 没有输出）` }
    const topReal = normalizedPath(await realpath(topRaw))
    const commonReal = normalizedPath(await realpath(resolve(realRoot, commonRaw)))
    return { ok: true, identity: { top: topReal, common: commonReal }, problem: '' }
  } catch (error) {
    return { ok: false, identity: null, problem: `${label}的 Git 身份核对失败（${reasonOf(error)}）` }
  }
}

/** Whether two recorded area identities differ in any real path or Git identity. */
function areaIdentityChangedOf(previous, next) {
  if (!isPlainObject(previous) || !isPlainObject(next)) return true
  return ['interruptReal', 'suspendedReal', 'interruptGitCommon', 'suspendedGitCommon', 'interruptGitTop', 'suspendedGitTop']
    .some((key) => textOf(previous[key]) !== textOf(next[key]))
}

/**
 * Whether the interrupting Slice's registered workspace is a truly separate Git working area.
 *
 * Different directory names are not enough: the real path (no fallback when missing), the Git
 * work-tree identity and the common git directory all have to differ from the suspended Slice's
 * workspace and from every other registered workspace. A junction pointing back at the main
 * workspace, a shared `.git` common directory or a nested path is refused.
 * @param options - `{ interruptWorkspace, suspendedWorkspace, proof, workspaces }`
 * @returns `{ problem, identity }`; identity records the real roots and git identities to re-check
 */
async function areaIdentityProblemOf({ interruptWorkspace, suspendedWorkspace, proof, workspaces = null }) {
  const interruptName = textOf(interruptWorkspace?.name)
  const suspendedName = textOf(suspendedWorkspace?.name)
  const interruptReal = await strictRealPathOf(interruptWorkspace?.root, `插队片工作区 ${interruptName} `)
  if (!interruptReal.ok) return { problem: interruptReal.problem, identity: null }
  const suspendedReal = await strictRealPathOf(suspendedWorkspace?.root, `被暂停片工作区 ${suspendedName} `)
  if (!suspendedReal.ok) return { problem: suspendedReal.problem, identity: null }
  const proofReal = await strictRealPathOf(proof?.areaRoot, '独立区证明的区根')
  if (!proofReal.ok) return { problem: proofReal.problem, identity: null }
  const ir = interruptReal.path
  const sr = suspendedReal.path
  if (proofReal.path !== ir) {
    return { problem: `独立区证明的真实根（${proofReal.path}）不是插队片登记工作区 ${interruptName} 的真实根（${ir}）`, identity: null }
  }
  if (ir === sr || rootsOverlap(ir, sr)) {
    return { problem: `插队片登记工作区的真实路径（${ir}）与被暂停片的真实路径（${sr}）相同、别名或互相嵌套：junction/别名不能当独立区`, identity: null }
  }
  for (const other of Array.isArray(workspaces) ? workspaces : []) {
    const otherName = textOf(other?.name)
    if (otherName === interruptName || otherName === suspendedName) continue
    const otherReal = await strictRealPathOf(other?.root, `登记工作区 ${otherName} `)
    if (otherReal.ok === true && (otherReal.path === ir || rootsOverlap(ir, otherReal.path))) {
      return { problem: `插队片登记工作区的真实路径（${ir}）与登记工作区 ${otherName}（${otherReal.path}）重叠：别名/嵌套不能当独立区`, identity: null }
    }
  }
  const iGit = await gitIdentityOf(ir, `插队片工作区 ${interruptName} `)
  if (!iGit.ok) return { problem: iGit.problem, identity: null }
  const sGit = await gitIdentityOf(sr, `被暂停片工作区 ${suspendedName} `)
  if (!sGit.ok) return { problem: sGit.problem, identity: null }
  if (iGit.identity.common === sGit.identity.common || rootsOverlap(iGit.identity.common, sGit.identity.common)) {
    return { problem: `插队片工作区与被暂停片共用同一个 Git 公共目录（${iGit.identity.common}）：共用 Git 元数据不算真实分离的独立区`, identity: null }
  }
  if (iGit.identity.top === sGit.identity.top || rootsOverlap(iGit.identity.top, sGit.identity.top)) {
    return { problem: `插队片工作区与被暂停片的 Git 工作树身份相同（${iGit.identity.top}）：不是真实分离的独立区`, identity: null }
  }
  return {
    problem: '',
    identity: {
      interruptReal: ir,
      suspendedReal: sr,
      interruptGitCommon: iGit.identity.common,
      suspendedGitCommon: sGit.identity.common,
      interruptGitTop: iGit.identity.top,
      suspendedGitTop: sGit.identity.top
    }
  }
}

/**
 * The synchronous last check of the independent area inside `updateModule`'s `select`.
 *
 * It only compares the real paths (a cheap synchronous `realpathSync`) against the identities the
 * asynchronous Git re-check in `beforeSelect` just proved, so the rename tick never spawns a child
 * process. A missing path or a changed real path refuses; the Git identity re-read itself happens in
 * `beforeSelect` through `runGit`.
 * @param options - `{ interruptRoot, suspendedRoot, expected }`
 * @returns a Chinese problem, or ''
 */
function syncAreaPathProblemOf({ interruptRoot, suspendedRoot, expected }) {
  if (!isPlainObject(expected)) return '没有独立区真实路径与 Git 身份的核对记录'
  if (textOf(expected.interruptGitCommon) === '' || textOf(expected.suspendedGitCommon) === ''
    || textOf(expected.interruptGitTop) === '' || textOf(expected.suspendedGitTop) === '') {
    return '没有独立区 Git 身份的核对记录'
  }
  let ir = null
  let sr = null
  try {
    ir = normalizedPath(realpathSync(textOf(interruptRoot)))
    sr = normalizedPath(realpathSync(textOf(suspendedRoot)))
  } catch {
    return '同步末核读不到插队区或被暂停区的真实路径（不允许回落）'
  }
  if (ir !== textOf(expected.interruptReal) || sr !== textOf(expected.suspendedReal)) {
    return '插队区或被暂停区的真实路径在同步末核期间变了（可能被替换或换了链接）'
  }
  if (ir === sr || rootsOverlap(ir, sr)) return '插队区与被暂停区的真实路径相同、别名或互相嵌套'
  return ''
}

/**
 * The one non-timed approval question of a suspension or a resumption, in the host
 * `userQuestions.ask` shape. The labels belong to this question only, so an answer borrowed from another
 * purpose cannot match.
 * @param options - `{ kind, callId, moduleName, moduleDir, planGeneration, revision, sliceId, interruptId,
 *   reason }`
 * @returns the question object, or null for an unknown kind
 */
export function suspensionQuestionOf({
  kind = '', callId = '', moduleName = '', moduleDir = '', planGeneration = null, revision = 0,
  sliceId = '', interruptId = '', reason = ''
} = {}) {
  const suspending = kind === 'suspend'
  if (!suspending && kind !== 'resume') return null
  const labels = suspending
    ? {
      header: '安全挂起让位',
      question: `是否同意暂停 ${textOf(sliceId)}（保留原阶段、预算与底稿），让插队片 ${textOf(interruptId)} 在独立写区开工？`,
      detail: `同意后先封住 ${textOf(sliceId)} 的新派发与唤醒、核对全部写者停写，证明齐备才让位；停写未明时保持停写待核`,
      approve: '同意挂起这一片并让位给插队片',
      reject: '暂不挂起'
    }
    : {
      header: '恢复被挂起的片',
      question: `是否同意恢复 ${textOf(sliceId)}（先核对插队片已交权、现场与底稿未变）？`,
      detail: '同意后逐项核对插队片已交权、权限/依赖/范围/输入/底稿/证据原样，再解除暂停；有冲突会拒绝并指出',
      approve: '同意恢复这一片',
      reject: '暂不恢复'
    }
  const detail = [
    `模块：${textOf(moduleName)}（${textOf(moduleDir)}）`,
    `计划代次：${Number.isSafeInteger(planGeneration) ? planGeneration : '未写'}`,
    `当前版本：${Number.isSafeInteger(revision) ? `${revision}（写入后成为 ${revision + 1}）` : '未写'}`,
    `要${suspending ? '暂停' : '恢复'}的片：${textOf(sliceId) || '未写'}`,
    ...(suspending ? [`插队片：${textOf(interruptId) || '未写'}（只准用已登记、与原片真实分离的专用 Git 工作区，正式 V2）`] : []),
    `原因：${textOf(reason) || '未写'}`,
    '',
    `只有明确选择「${labels.approve}」才继续；弃答、拒绝、中断、委派调用或期间现场变化都不写、不复用。`
  ].join('\n')
  return {
    id: textOf(callId),
    header: labels.header,
    question: labels.question,
    detail,
    options: [
      { label: labels.approve, description: labels.detail },
      { label: labels.reject, description: suspending ? '不写暂停记录，原片保持原样' : '保留挂起记录与原现场，不自动接管' }
    ],
    intent: { kind: 'approval', approve: labels.approve, reject: labels.reject }
  }
}

/**
 * Read the answer to one suspension approval question strictly.
 * Only the exact approve label of this very question authorizes; anything else authorizes nothing.
 * @param question - the question returned by `suspensionQuestionOf`
 * @param answer - the host answer object
 * @returns `{ approved, problem }`
 */
export function suspensionAnswerOf(question, answer) {
  if (!isPlainObject(question) || !isPlainObject(question.intent)) {
    return { approved: false, problem: '这道挂起审批问题不完整；不执行' }
  }
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
    return { approved: false, problem: '宿主返回的审批答复格式不对；不执行' }
  }
  if (answer.pending === true) return { approved: false, problem: '审批没有在本次调用里完成（没有返回明确答复）；不执行' }
  if (answer.answers.length === 0) return { approved: false, problem: '审批没有回答本次问题（弃答）；不执行' }
  if (answer.answers.length !== 1) return { approved: false, problem: '审批答复必须只对应本次唯一问题的一条回答（多答无效）；不执行' }
  const item = answer.answers[0]
  if (!isPlainObject(item) || item.id !== question.id) {
    return { approved: false, problem: '审批答复不是针对本次唯一问题；不执行' }
  }
  const custom = item.custom
  if (custom !== undefined && custom !== null && (typeof custom !== 'string' || custom.trim() !== '')) {
    return { approved: false, problem: '审批答复带了额外文字，不是这道审批问题的明确选项；不执行' }
  }
  if (!Array.isArray(item.selected) || item.selected.length !== 1) {
    return { approved: false, problem: '审批答复必须明确二选一，不能多选、空选或自相矛盾；不执行' }
  }
  const chosen = item.selected[0]
  if (chosen === question.intent.approve) return { approved: true, problem: '' }
  if (chosen === question.intent.reject) return { approved: false, problem: '用户没有同意这次挂起/恢复；不执行' }
  return { approved: false, problem: '审批答复选择了这道问题没有提供的选项（不能借用别的用途的答复）；不执行' }
}

/** Whether the calling signal exists and has not been aborted: an absent or aborted signal is no approval. */
function signalLiveOf(signal) {
  return signal !== null && signal !== undefined && typeof signal === 'object'
    && typeof signal.aborted === 'boolean' && signal.aborted === false
}

/**
 * Ask the trusted port for approval and read the answer strictly.
 * The approval must carry a non-empty identity original (`approvalId`) and the call's signal must exist
 * and stay un-aborted across the question; an empty acknowledgement or an aborted call is refused.
 */
async function approvedByPerson(port, { kind, agent, signal, callId, moduleDir, moduleName, planGeneration, revision, sliceId, interruptId, reason }) {
  if (!signalLiveOf(signal)) {
    fail(`这次调用没有给出有效的未中断 signal（或调用已被中断）：不能确认本人审批有效；没有改任何状态`)
  }
  const request = {
    kind, agent, signal, callId, moduleDir, moduleName, planGeneration, revision, sliceId, interruptId, reason
  }
  let answer = null
  try {
    answer = await port.approve(request)
  } catch (error) {
    fail(`受信宿主没有完成这次${kind === 'suspend' ? '挂起' : '恢复'}审批（${reasonOf(error)}）；没有改任何状态`)
  }
  if (!signalLiveOf(signal)) {
    fail(`审批期间这次调用被中断（signal.aborted）：答复作废，没有改任何状态`)
  }
  if (!isPlainObject(answer) || answer.ok !== true) {
    const problem = textOf(answer?.problem) || (answer?.declined === true ? '用户拒绝了这次审批' : '宿主没有给出明确同意')
    fail(`没有获得本人对这次${kind === 'suspend' ? '挂起' : '恢复'}的明确批准：${problem}；没有改任何状态`)
  }
  const approvalId = textOf(answer.approvalId) || textOf(answer.approval?.id)
  if (approvalId === '') {
    fail('宿主没有给出这次审批的身份原件（approvalId 为空）：不接受空确认；没有改任何状态')
  }
  return {
    approvalId,
    at: textOf(answer.at) || textOf(answer.approval?.at) || ''
  }
}

/**
 * Update the suspension record of one Slice under the module lock with the trusted suspend token.
 * @param options - `{ moduleDir, sliceId, suspensionId, kind, mutate }`; `mutate(record, draft, slice)` edits
 *   the record (or the draft in the `'suspend'`/`'resume'` controlled write)
 * @returns the published module document
 */
async function patchSuspensionRecord({ moduleDir, sliceId, suspensionId, kind, mutate }) {
  const { readModule, updateModule } = await import('./store.js')
  let lastError = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await readModule(moduleDir)
    const slice = sliceOf(doc, sliceId)
    if (slice === null || !isPlainObject(slice.suspension) || textOf(slice.suspension.id) !== suspensionId) {
      fail(`挂起记录（${textOf(sliceId)}）在这期间被移除或换了编号：停止后续核对，先 status 看当前状态`)
    }
    try {
      const written = await updateModule(moduleDir, doc.revision, (draft) => {
        const live = sliceOf(draft, sliceId)
        if (live === null || !isPlainObject(live.suspension) || textOf(live.suspension.id) !== suspensionId) {
          fail('挂起记录在写回时不见了；先 status 看当前状态')
        }
        mutate(live.suspension, draft, live)
        return null
      }, { suspensionWrite: { kind, sliceId, suspensionId } })
      return written.module
    } catch (error) {
      lastError = error
      if (/别的会话刚改过这个模块/.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  fail(`挂起记录连续被别的会话改动，没能写回（${reasonOf(lastError)}）；保留现场，重新调用后核对`)
}

/** Cancel every reminder that was already queued for the paused Slice and report what happened. */
async function cancelQueuedReminders({ module, sliceId, context, sessionId }) {
  const { cancelDispatchReminder } = await import('./dispatch-reminder.js')
  const slice = sliceOf(module, sliceId)
  const queued = queuedRemindersOf(slice)
  const cancelled = []
  const pending = []
  for (const item of queued) {
    const outcome = await cancelDispatchReminder({
      schedule: context?.schedule,
      scheduleId: item.scheduleId,
      sessionId
    })
    if (outcome.ok === true) cancelled.push({ ...item })
    else if (outcome.skipped === true) pending.push({ ...item, reason: '当前没有可用的到点提醒调度服务，无法确认撤销' })
    else pending.push({ ...item, reason: String(outcome.reason ?? outcome.code ?? '未知错误') })
  }
  return { cancelled, pending }
}

/** Clear the schedule ids of cancelled reminders from the Slice records (inside the patch mutate). */
function clearCancelledReminderIds(slice, cancelled) {
  const ids = new Set((Array.isArray(cancelled) ? cancelled : []).map((item) => textOf(item?.scheduleId)).filter((id) => id !== ''))
  if (ids.size === 0) return
  if (isPlainObject(slice.dispatchWatch) && ids.has(textOf(slice.dispatchWatch.scheduleId))) {
    delete slice.dispatchWatch.scheduleId
  }
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  for (const attempt of attempts) {
    if (isPlainObject(attempt.reminder) && ids.has(textOf(attempt.reminder.scheduleId))) delete attempt.reminder
  }
}

/**
 * Re-check on resume that the interrupting and paused registered workspaces still resolve to the same
 * truly separate real paths and Git identities recorded when the stop was published.
 * @param options - `{ module, suspendedSlice, record }`
 * @returns Chinese conflict sentences; empty when the recorded independent area is unchanged
 */
async function resumeAreaIdentityProblemsOf({ module: moduleDoc, suspendedSlice, record }) {
  const writeArea = record?.writeArea
  if (!isPlainObject(writeArea)) return ['挂起记录里没有独立区/共同基准证明（writeArea）']
  const workspaces = isPlainObject(moduleDoc?.workspaces) ? moduleDoc.workspaces : {}
  const interruptSlice = sliceOf(moduleDoc, textOf(record?.interruptId))
  const interruptWorkspaceName = textOf(interruptSlice?.workspace)
  const interruptWorkspace = isPlainObject(workspaces[interruptWorkspaceName]) ? workspaces[interruptWorkspaceName] : null
  const suspendedWorkspaceName = textOf(suspendedSlice?.workspace)
  const suspendedWorkspace = isPlainObject(workspaces[suspendedWorkspaceName]) ? workspaces[suspendedWorkspaceName] : null
  if (interruptWorkspace === null || suspendedWorkspace === null) {
    return ['插队片或被暂停片的登记工作区不见了，无法重核独立区真实路径与 Git 身份']
  }
  const allWorkspaces = Object.entries(workspaces)
    .map(([name, item]) => ({ name, root: isPlainObject(item) ? textOf(item.root) : '' }))
  const current = await areaIdentityProblemOf({
    interruptWorkspace: { name: interruptWorkspaceName, root: textOf(interruptWorkspace.root) },
    suspendedWorkspace: { name: suspendedWorkspaceName, root: textOf(suspendedWorkspace.root) },
    proof: { areaRoot: writeArea.areaRoot },
    workspaces: allWorkspaces
  })
  if (current.problem !== '') return [`挂起期间的独立区重核未通过：${current.problem}`]
  const expected = writeArea.identity
  if (isPlainObject(expected)) {
    if (current.identity.interruptReal !== textOf(expected.interruptReal)
      || current.identity.interruptGitCommon !== textOf(expected.interruptGitCommon)
      || current.identity.interruptGitTop !== textOf(expected.interruptGitTop)) {
      return ['插队片登记工作区的真实路径或 Git 身份在挂起期间变了（可能被替换或换了链接）：不自动恢复']
    }
    if (current.identity.suspendedReal !== textOf(expected.suspendedReal)
      || current.identity.suspendedGitCommon !== textOf(expected.suspendedGitCommon)
      || current.identity.suspendedGitTop !== textOf(expected.suspendedGitTop)) {
      return ['被暂停片登记工作区的真实路径或 Git 身份在挂起期间变了：不自动恢复']
    }
  }
  return []
}

/**
 * Why a `quiesce` answer is not a complete stop proof, or an empty string when it is.
 * A bare `{ ok: true, state: 'stopped' }` without non-empty evidence covering writers, background jobs
 * and derived processes is not proof that every writer stopped.
 * @param quiesce - the host answer
 * @returns a Chinese problem, or ''
 */
function quiesceEvidenceProblemOf(quiesce) {
  if (!isPlainObject(quiesce) || quiesce.ok !== true || textOf(quiesce.state) !== 'stopped') return ''
  const evidence = quiesce.evidence
  if (!isPlainObject(evidence) || Object.keys(evidence).length === 0) {
    return '宿主没有给出非空的停写现场凭证（evidence）'
  }
  if (evidence.complete !== true) return '宿主停写凭证没有确认全覆盖（evidence.complete 必须为 true）'
  const covered = Array.isArray(evidence.covered) ? evidence.covered.map((item) => String(item)) : []
  const missing = REQUIRED_QUIESCE_COVERAGE.filter((item) => !covered.includes(item))
  if (missing.length > 0) return `宿主停写凭证的覆盖范围不全（缺 ${missing.join(' / ')}）`
  return ''
}

/**
 * Why a `verifyResume` answer is not a complete resume check, or an empty list when it is.
 * Each required item (permission, dependency, scope, input, baseline, evidence, interrupt-handover)
 * has to be reported as passed and backed by non-empty evidence; `{ ok: true }` alone changes nothing.
 * @param verdict - the host answer
 * @returns Chinese problems; empty when every required check passed
 */
function resumeVerdictProblemsOf(verdict) {
  if (!isPlainObject(verdict) || verdict.ok !== true) {
    if (Array.isArray(verdict?.problems) && verdict.problems.length > 0) return verdict.problems.map(String)
    return [textOf(verdict?.problem) || '宿主没有确认恢复现场与授权未变']
  }
  const problems = []
  const checks = Array.isArray(verdict.checks) ? verdict.checks.filter(isPlainObject) : []
  for (const id of REQUIRED_RESUME_CHECKS) {
    const item = checks.find((entry) => textOf(entry.id) === id)
    if (item === undefined) problems.push(`宿主恢复核对缺必要项「${id}」`)
    else if (item.ok !== true) problems.push(`宿主恢复核对项「${id}」未通过：${textOf(item.problem) || '未给原因'}`)
  }
  if (!isPlainObject(verdict.evidence) || Object.keys(verdict.evidence).length === 0) {
    problems.push('宿主恢复核对没有给出非空证据（evidence）')
  }
  return problems
}

function blockedSuspendAnswer({ slice, sliceId, interruptId, state, text }) {
  return {
    ok: false,
    action: 'suspend',
    changed: true,
    sliceId,
    interruptId,
    state,
    suspension: isPlainObject(slice?.suspension) ? slice.suspension : null,
    text
  }
}

/**
 * Action `suspend`: block first, then prove that every writer stopped and that the interrupting Slice
 * has its own truly disjoint registered Git workspace on a trusted common baseline.
 *
 * The record is written as `stopping` before any stop evidence is asked for. If sealing, reminder
 * cancellation, stop evidence, the independent-area proof or the synchronous final check is missing,
 * the Slice stays `stopping`, the write-gate occupation is not released, and calling `suspend` again
 * re-checks the same suspension (the interrupt cannot start while it is `stopping`).
 * @param params - `{ moduleDir, sliceId, interruptId, reason? }`; `sliceId` is the Slice that yields,
 *   `interruptId` the independent pending Slice that takes the interruption window
 * @param context - action context with the trusted `deliverySuspension` port and the host `schedule`
 * @returns the action result; a post-block refusal returns `{ ok:false, changed:true, state:'stopping' }`
 */
export async function suspend(params = {}, context = {}) {
  const port = trustedPortOf(context)
  const moduleDir = textOf(params?.moduleDir)
  const sliceId = textOf(params?.sliceId)
  const interruptId = textOf(params?.interruptId)
  const reason = textOf(params?.reason)
  if (moduleDir === '') fail('suspend 需要 moduleDir（由工具入口按参数解析后传入）')
  if (sliceId === '') fail('suspend 需要 sliceId：要暂停让位的原片')
  if (interruptId === '') fail('suspend 需要 interruptId：要插队的独立待做片')
  const exec = isPlainObject(context?.exec) ? context.exec : {}
  const agent = isPlainObject(exec.agent) ? exec.agent : null
  const callId = textOf(exec.callId)
  if (callId === '' || agent === null || textOf(agent.id) === '') {
    fail('suspend 需要宿主给出的 callId 和当前根会话身份；没有发起审批，也没有改状态')
  }
  const signal = exec.signal
  const at = nowTextOf(context)
  const { readModule, updateModule } = await import('./store.js')
  let current = await readModule(moduleDir)
  let slice = sliceOf(current, sliceId)
  let interrupt = sliceOf(current, interruptId)
  const pairProblem = suspendPairProblemOf({ module: current, slice, interrupt, sliceId, interruptId })
  if (pairProblem !== null) fail(pairProblem)
  const existingState = suspensionStateOf(slice)
  if (existingState === 'suspended') fail(`${sliceId} 已经处于挂起（suspended）：要用 resume 恢复，不要重复挂起`)
  if (existingState === 'stopping' && textOf(slice.suspension.interruptId) !== interruptId) {
    fail(`${sliceId} 正在停写待核（stopping），已绑定插队片 ${textOf(slice.suspension.interruptId)}：不能用另一个 interruptId 重核，先 resume 放弃或按原插队片重试`)
  }
  if (isPlainObject(slice.suspension?.handover)) {
    fail(`${sliceId} 有进行中的恢复交接（交权待核，操作号 ${textOf(slice.suspension.handover.operationId)}）：`
      + '先重新调用 resume 按同一操作号完成或核对，不要同时再挂起或重核停写')
  }
  const approval = await approvedByPerson(port, {
    kind: 'suspend',
    agent,
    signal,
    callId,
    moduleDir,
    moduleName: textOf(current.module),
    planGeneration: generationOf(current),
    revision: current.revision,
    sliceId,
    interruptId,
    reason
  })
  let afterBlock = current
  let record = existingState === 'stopping' ? slice.suspension : null
  if (record === null) {
    // First block: write `stopping` before anything else is checked. No host proof is assumed here.
    const suspensionId = newSuspensionId(sliceId, at)
    const written = await updateModule(moduleDir, current.revision, (draft) => {
      const live = sliceOf(draft, sliceId)
      const liveInterrupt = sliceOf(draft, interruptId)
      const shape = suspendPairProblemOf({ module: draft, slice: live, interrupt: liveInterrupt, sliceId, interruptId })
      if (shape !== null) fail(shape)
      if (suspensionStateOf(live) !== 'none') fail(`${sliceId} 在这期间已经有了挂起记录；先 status 核对，不要重复挂起`)
      if (suspensionStateOf(liveInterrupt) !== 'none' || interruptionStateOf(liveInterrupt) !== null) {
        fail(`插队片 ${interruptId} 在这期间被别的挂起/插队记录占用；先 status 核对`)
      }
      const attempts = Array.isArray(live?.deliveryV2?.attempts) ? live.deliveryV2.attempts : []
      live.suspension = {
        schema: SUSPENSION_SCHEMA,
        status: 'stopping',
        id: suspensionId,
        interruptId,
        reason,
        requestedAt: approval.at || at,
        requestedBy: textOf(agent.id),
        approval: { callId, ...(approval.approvalId === '' ? {} : { approvalId: approval.approvalId }), at: approval.at || at },
        held: {
          stage: textOf(live.status),
          revision: draft.revision,
          attemptIds: attempts.map((attempt) => textOf(attempt?.attemptId)).filter((id) => id !== '')
        },
        snapshot: protectionSnapshotOf(draft, live),
        sealedAt: null,
        sealId: null,
        stop: { state: 'unknown', checkedAt: null, problems: ['停写尚未核对'] },
        stoppedAt: null,
        stopEvidence: null,
        writeArea: null,
        reminders: { cancelled: [], pending: [], failed: [] },
        problem: '',
        conflict: null
      }
      return null
    }, { suspensionWrite: { kind: 'suspend', sliceId, suspensionId } })
    afterBlock = written.module
    record = sliceOf(afterBlock, sliceId).suspension
  }
  const suspensionId = textOf(record.id)

  // 1) Seal new dispatches and automatic wake-ups for this scope before asking for stop evidence.
  let sealOutcome = null
  try {
    sealOutcome = await port.seal({
      moduleDir, moduleName: textOf(afterBlock.module), planGeneration: generationOf(afterBlock),
      sliceId, suspensionId, interruptId, reminderIds: queuedRemindersOf(sliceOf(afterBlock, sliceId)).map((item) => item.scheduleId)
    })
  } catch (error) {
    sealOutcome = { ok: false, problem: `宿主封条调用失败（${reasonOf(error)}）` }
  }
  const sealId = textOf(sealOutcome?.seal?.id) || textOf(sealOutcome?.sealId)
  // `ok: true` without a seal identity is an empty acknowledgement, not a seal: the gate stays in place.
  const sealedOk = isPlainObject(sealOutcome) && sealOutcome.ok === true && sealId !== ''
  if (!sealedOk) {
    const problem = `没有封住新派发与唤醒：${textOf(sealOutcome?.problem)
      || (isPlainObject(sealOutcome) && sealOutcome.ok === true ? '宿主没有给出封条身份（seal.id 为空），不接受空确认' : '宿主没有确认封条')}`
    afterBlock = await patchSuspensionRecord({
      moduleDir, sliceId, suspensionId, kind: 'suspend',
      mutate: (live) => {
        live.problem = problem
        live.stop = { state: 'blocked', checkedAt: at, problems: [problem] }
      }
    })
    return blockedSuspendAnswer({
      slice: sliceOf(afterBlock, sliceId), sliceId, interruptId, state: 'stopping',
      text: `${sliceId} 已写入停写阻断（stopping），但${problem}；插队片 ${interruptId} 不能开工。`
        + `保留门占用，修正后重新调用 suspend（sliceId=${sliceId}、interruptId=${interruptId}）核对。`
    })
  }

  // 2) Cancel reminders that were queued before the stop; an unconfirmed cancellation keeps the stop blocked.
  const reminderOutcome = await cancelQueuedReminders({
    module: afterBlock, sliceId, context, sessionId: textOf(agent.id)
  })
  afterBlock = await patchSuspensionRecord({
    moduleDir, sliceId, suspensionId, kind: 'suspend',
    mutate: (live, draft, liveSlice) => {
      live.sealedAt = at
      live.sealId = sealId
      const previous = isPlainObject(live.reminders) ? live.reminders : { cancelled: [], pending: [], failed: [] }
      const cancelled = [...(Array.isArray(previous.cancelled) ? previous.cancelled : [])]
      for (const item of reminderOutcome.cancelled) {
        if (!cancelled.some((entry) => textOf(entry.scheduleId) === textOf(item.scheduleId))) cancelled.push(item)
      }
      live.reminders = {
        cancelled,
        pending: reminderOutcome.pending,
        failed: reminderOutcome.pending.map((item) => ({ ...item, at }))
      }
      clearCancelledReminderIds(liveSlice, cancelled)
    }
  })
  if (reminderOutcome.pending.length > 0) {
    const problem = `停写前已排队的提醒没能全部确认撤销（${reminderOutcome.pending.map((item) => `${item.kind}:${item.scheduleId}`).join('、')}）：无法确认自动唤醒已封住`
    afterBlock = await patchSuspensionRecord({
      moduleDir, sliceId, suspensionId, kind: 'suspend',
      mutate: (live) => {
        live.problem = problem
        live.stop = { state: 'blocked', checkedAt: at, problems: [problem] }
      }
    })
    return blockedSuspendAnswer({
      slice: sliceOf(afterBlock, sliceId), sliceId, interruptId, state: 'stopping',
      text: `${sliceId} 已写入停写阻断（stopping），但${problem}；插队片 ${interruptId} 不能开工。`
        + '门占用保留，重新调用 suspend 会再次尝试撤销并核对。'
    })
  }

  // 3) Ask the trusted host for the stop evidence; anything but a proved stop keeps the stop blocked.
  let quiesce = null
  try {
    quiesce = await port.quiesce({
      moduleDir, moduleName: textOf(afterBlock.module), planGeneration: generationOf(afterBlock),
      sliceId, suspensionId, interruptId,
      attemptIds: record.held.attemptIds, stage: record.held.stage, revision: afterBlock.revision,
      phase: existingState === 'stopping' ? 'recheck' : 'stop'
    })
  } catch (error) {
    quiesce = { ok: false, state: 'unknown', problems: [`宿主停写核对失败（${reasonOf(error)}）`] }
  }
  const quiesceEvidenceProblem = quiesceEvidenceProblemOf(quiesce)
  if (!isPlainObject(quiesce) || quiesce.ok !== true || textOf(quiesce.state) !== 'stopped'
    || quiesceEvidenceProblem !== '') {
    const problems = Array.isArray(quiesce?.problems) && quiesce.problems.length > 0
      ? quiesce.problems.map((item) => String(item))
      : [textOf(quiesce?.problem) || '宿主没有确认全部写者、后台与子进程已停写']
    if (quiesceEvidenceProblem !== '' && !problems.includes(quiesceEvidenceProblem)) problems.push(quiesceEvidenceProblem)
    const problem = `停写待核（状态 ${textOf(quiesce?.state) || 'unknown'}）：${problems.join('；')}`
    afterBlock = await patchSuspensionRecord({
      moduleDir, sliceId, suspensionId, kind: 'suspend',
      mutate: (live) => {
        live.problem = problem
        live.stop = { state: textOf(quiesce?.state) || 'unknown', checkedAt: at, problems }
      }
    })
    return blockedSuspendAnswer({
      slice: sliceOf(afterBlock, sliceId), sliceId, interruptId, state: 'stopping',
      text: `${sliceId} 已写入停写阻断（stopping），但${problem}；没有取得停写证据，门占用保留，`
        + `插队片 ${interruptId} 不得开工。核实后重新调用 suspend（同 sliceId / interruptId）再核。`
    })
  }
  const stopEvidence = isPlainObject(quiesce.evidence) ? structuredClone(quiesce.evidence) : {}
  afterBlock = await patchSuspensionRecord({
    moduleDir, sliceId, suspensionId, kind: 'suspend',
    mutate: (live) => {
      live.stop = { state: 'stopped', checkedAt: at, problems: [] }
      live.stopEvidence = stopEvidence
    }
  })

  // 4) Prove the interrupting Slice's registered Git workspace, truly disjoint, on a common trusted baseline.
  const liveForArea = sliceOf(afterBlock, sliceId)
  const liveInterrupt = sliceOf(afterBlock, interruptId)
  const workspaces = isPlainObject(afterBlock?.workspaces) ? afterBlock.workspaces : {}
  const interruptWorkspaceName = textOf(liveInterrupt?.workspace)
  const interruptWorkspace = isPlainObject(workspaces[interruptWorkspaceName]) ? workspaces[interruptWorkspaceName] : null
  if (interruptWorkspace === null) {
    const problem = `插队片 ${interruptId} 的登记工作区不见了：无法证明独立写区`
    afterBlock = await patchSuspensionRecord({
      moduleDir, sliceId, suspensionId, kind: 'suspend',
      mutate: (live) => { live.problem = problem }
    })
    return blockedSuspendAnswer({
      slice: sliceOf(afterBlock, sliceId), sliceId, interruptId, state: 'stopping',
      text: `${sliceId} 已确认停写，但${problem}；保持 stopping，插队片 ${interruptId} 不能开工。`
    })
  }
  const suspendedWorkspaceName = textOf(liveForArea?.workspace)
  const suspendedWorkspace = isPlainObject(workspaces[suspendedWorkspaceName]) ? workspaces[suspendedWorkspaceName] : null
  const mainRoots = Object.values(workspaces)
    .filter((item) => isPlainObject(item) && textOf(item.root) !== '')
    .map((item) => textOf(item.root))
  let proofAnswer = null
  try {
    proofAnswer = await port.proveInterruptArea({
      moduleDir, moduleName: textOf(afterBlock.module), planGeneration: generationOf(afterBlock),
      suspendedSliceId: sliceId, interruptId, suspensionId,
      mainRoots,
      suspendedWorkspace: { name: suspendedWorkspaceName, root: textOf(suspendedWorkspace?.root), vcs: textOf(suspendedWorkspace?.vcs) },
      interruptWorkspace: {
        name: interruptWorkspaceName,
        root: textOf(interruptWorkspace.root),
        vcs: textOf(interruptWorkspace.vcs)
      },
      baseline: isPlainObject(liveInterrupt?.snapshots) && textOf(liveInterrupt.snapshots.base) !== ''
        ? { commit: textOf(liveInterrupt.snapshots.base) }
        : null
    })
  } catch (error) {
    proofAnswer = { ok: false, problems: [`宿主独立区证明调用失败（${reasonOf(error)}）`] }
  }
  const proof = isPlainObject(proofAnswer) && proofAnswer.ok === true ? proofAnswer.proof : null
  const area = areaProofOf({
    proof,
    interruptWorkspace: { name: interruptWorkspaceName, root: textOf(interruptWorkspace.root) },
    suspendedRoot: textOf(suspendedWorkspace?.root),
    sliceId,
    interruptId
  })
  // The proof has to name the real, truly separate Git area; a different spelling, a junction back to
  // the main workspace or a shared git common directory is refused. No fallback when a path is missing.
  const allWorkspaces = Object.entries(workspaces)
    .map(([name, item]) => ({ name, root: isPlainObject(item) ? textOf(item.root) : '' }))
  let identity = { problem: '', identity: null }
  if (area.problem === '') {
    identity = await areaIdentityProblemOf({
      interruptWorkspace: { name: interruptWorkspaceName, root: textOf(interruptWorkspace.root) },
      suspendedWorkspace: { name: suspendedWorkspaceName, root: textOf(suspendedWorkspace?.root) },
      proof,
      workspaces: allWorkspaces
    })
  }
  if (area.problem !== '' || identity.problem !== '') {
    const rawProblems = Array.isArray(proofAnswer?.problems) && proofAnswer.problems.length > 0
      ? proofAnswer.problems.map((item) => String(item))
      : []
    const problems = [...new Set([area.problem, identity.problem, ...rawProblems].filter((item) => item !== ''))]
    const problem = area.problem !== ''
      ? `独立写区/共同基准证明不足：${problems.join('；')}`
      : `独立写区真实路径/Git 身份核对未通过：${problems.join('；')}`
    afterBlock = await patchSuspensionRecord({
      moduleDir, sliceId, suspensionId, kind: 'suspend',
      mutate: (live) => {
        live.problem = problem
        live.writeArea = null
      }
    })
    return blockedSuspendAnswer({
      slice: sliceOf(afterBlock, sliceId), sliceId, interruptId, state: 'stopping',
      text: `${sliceId} 已确认停写，但${problem}；保持 stopping（门占用不放），插队片 ${interruptId} 不能开工。`
    })
  }

  // 5) Publish `suspended` with a synchronous last check (select) that the scene and host evidence still hold.
  try {
    current = await readModule(moduleDir)
    const liveRec = sliceOf(current, sliceId)?.suspension ?? null
    if (liveRec === null || textOf(liveRec.id) !== suspensionId) {
      fail('挂起记录在这期间被改动或移除：停止发布 suspended，先 status 看当前状态')
    }
    const written = await updateModule(moduleDir, current.revision, (draft) => {
      const live = sliceOf(draft, sliceId)
      const liveInterruptDraft = sliceOf(draft, interruptId)
      if (live === null || liveInterruptDraft === null) fail('原片或插队片在发布 suspended 前不见了')
      const liveSuspension = live.suspension
      if (!isPlainObject(liveSuspension) || textOf(liveSuspension.id) !== suspensionId
        || textOf(liveSuspension.status) !== 'stopping') {
        fail('挂起记录在发布 suspended 前变了：先 status 核对，不要重复发布')
      }
      const conflicts = snapshotConflictProblemsOf(liveSuspension.snapshot, draft, live)
      if (conflicts.length > 0) {
        fail(`发布 suspended 前发现原片现场已变化：${conflicts.join('；')}；没有让位，保持 stopping`)
      }
      const shape = suspendPairProblemOf({ module: draft, slice: live, interrupt: liveInterruptDraft, sliceId, interruptId })
      if (shape !== null) fail(shape)
      const publishedAt = nowTextOf(context)
      liveSuspension.status = 'suspended'
      liveSuspension.stoppedAt = publishedAt
      liveSuspension.stop = { state: 'stopped', checkedAt: publishedAt, problems: [] }
      liveSuspension.stopEvidence = stopEvidence
      liveSuspension.writeArea = {
        ...area.normalized,
        identity: { ...identity.identity, checkedAt: publishedAt }
      }
      liveSuspension.problem = ''
      liveSuspension.conflict = null
      liveInterruptDraft.interruption = {
        schema: 1,
        suspensionId,
        suspendedSliceId: sliceId,
        status: 'active',
        areaRoot: area.normalized.areaRoot,
        sharedWithMain: false,
        baseline: area.normalized.baseline,
        isolationId: area.normalized.isolationId,
        assignedAt: publishedAt
      }
      return null
    }, {
      suspensionWrite: { kind: 'suspend', sliceId, suspensionId },
      // Under the module lock, before the synchronous rename tick: re-read the real paths and Git
      // identities through `runGit` once more. A workspace swapped by a junction during the async proof
      // step is caught here; `select` then only compares cheap real paths and host facts.
      beforeSelect: async () => {
        const again = await areaIdentityProblemOf({
          interruptWorkspace: { name: interruptWorkspaceName, root: textOf(interruptWorkspace.root) },
          suspendedWorkspace: { name: suspendedWorkspaceName, root: textOf(suspendedWorkspace?.root) },
          proof,
          workspaces: allWorkspaces
        })
        if (again.problem !== '') {
          const error = new Error(`${PREFIX}同步末核前独立区重核没有通过：${again.problem}；没有发布 suspended`)
          error.suspensionFinalCheck = true
          throw error
        }
        if (areaIdentityChangedOf(identity.identity, again.identity)) {
          const error = new Error(`${PREFIX}独立区的真实路径或 Git 身份在末核期间变了；没有发布 suspended`)
          error.suspensionFinalCheck = true
          throw error
        }
      },
      select: ({ original, candidates }) => {
        const next = Array.isArray(candidates) && candidates.length > 0 ? candidates[0] : null
        if (!isPlainObject(next)) throw new Error(`${PREFIX}发布 suspended 前没有准备好下一版状态`)
        const originalSlice = sliceOf(original, sliceId)
        const lockedConflicts = snapshotConflictProblemsOf(record.snapshot, original, originalSlice)
        if (lockedConflicts.length > 0) {
          const error = new Error(`${PREFIX}同步末核发现原片现场已变化：${lockedConflicts.join('；')}；没有发布 suspended`)
          error.suspensionFinalCheck = true
          throw error
        }
        // The cheap synchronous real-path comparison right before the rename: catches a swap that
        // happened after the `beforeSelect` Git re-check.
        const syncPathProblem = syncAreaPathProblemOf({
          interruptRoot: textOf(interruptWorkspace.root),
          suspendedRoot: textOf(suspendedWorkspace?.root),
          expected: identity.identity
        })
        if (syncPathProblem !== '') {
          const error = new Error(`${PREFIX}同步末核独立区复核没有通过：${syncPathProblem}；没有发布 suspended`)
          error.suspensionFinalCheck = true
          throw error
        }
        let verdict = null
        try {
          verdict = port.finalCheck({
            phase: 'suspend',
            moduleDir,
            moduleName: textOf(original.module),
            planGeneration: generationOf(original),
            revision: original.revision,
            nextRevision: next.revision,
            sliceId,
            suspensionId,
            interruptId,
            suspendedSliceId: sliceId,
            nextModule: next,
            nextSlice: sliceOf(next, sliceId),
            snapshot: record.snapshot
          })
        } catch (error) {
          const failure = new Error(`${PREFIX}同步末核调用失败（${reasonOf(error)}）；没有发布 suspended`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        if (isThenable(verdict)) {
          const failure = new Error(`${PREFIX}同步末核必须同步返回（finalCheck 返回了 Promise）；没有发布 suspended`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        if (!isPlainObject(verdict) || verdict.ok !== true) {
          const failure = new Error(`${PREFIX}同步末核没有通过：${textOf(verdict?.problem) || '宿主没有确认现场'}；没有发布 suspended`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        return 0
      }
    })
    const savedSlice = sliceOf(written.module, sliceId)
    return {
      ok: true,
      action: 'suspend',
      changed: true,
      sliceId,
      interruptId,
      state: 'suspended',
      suspension: savedSlice?.suspension ?? null,
      revision: written.module.revision,
      text: `${sliceId} 已挂起（suspended）：宿主已证实全部写者停写，原阶段「${textOf(savedSlice?.suspension?.held?.stage)}」、`
        + `预算与底稿保留；插队片 ${interruptId} 只准在已登记的独立 Git 工作区 ${area.normalized.areaRoot} 按正式 V2 开工。`
    }
  } catch (error) {
    const problem = `发布 suspended 的同步末核没有通过：${reasonOf(error).replace(PREFIX, '')}`
    try {
      afterBlock = await patchSuspensionRecord({
        moduleDir, sliceId, suspensionId, kind: 'suspend',
        mutate: (live) => {
          live.problem = problem
          live.conflict = { at: nowTextOf(context), stage: 'suspend', problems: [problem] }
        }
      })
    } catch {
      // Keep the original refusal; the stopping record stays as it is on disk.
    }
    const sliceAfter = afterBlock !== null ? sliceOf(afterBlock, sliceId) : null
    return blockedSuspendAnswer({
      slice: sliceAfter, sliceId, interruptId, state: 'stopping',
      text: `${sliceId} 仍停在停写待核（stopping）：${problem}。门占用保留，插队片 ${interruptId} 不能开工；核实后重新调用 suspend 再核。`
    })
  }
}

/**
 * Close the Held attempts of a Slice that really went through a suspension and is now resumed.
 *
 * A real stop means the old writer is gone: an attempt that is still `reserved` / `running` / `unknown`
 * cannot continue and must not stay the in-flight attempt of its task. It is closed as `cancelled`
 * with `endReason: 'suspended-stop'` and keeps its allowance exactly as recorded (spent stays spent,
 * reserved stays reserved: the budget is never recomputed or refunded here). Receipts for it are then
 * history only, its start permit is retired, and a new attempt of the same task can be registered with
 * a fresh attempt number and the original taskId. An attempt that already received its result (or was
 * already cancelled/replaced) is never touched, so an already accepted receipt cannot be lost.
 * @param slice - the draft Slice being resumed
 * @param record - its live `suspension` record (with `held.attemptIds`)
 * @param options - `{ at, suspensionId }`
 * @returns the attempt ids that were closed
 */
function closeSuspendedAttemptsOf(slice, record, { at, suspensionId }) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const tasks = Array.isArray(slice?.deliveryV2?.tasks) ? slice.deliveryV2.tasks : []
  const held = Array.isArray(record?.held?.attemptIds) ? record.held.attemptIds.map((item) => String(item)) : []
  const closed = []
  for (const attempt of attempts) {
    if (!isPlainObject(attempt)) continue
    const attemptId = textOf(attempt.attemptId)
    if (attemptId === '' || !held.includes(attemptId)) continue
    const status = textOf(attempt.status)
    if (!['reserved', 'running', 'unknown'].includes(status)) continue
    // Keep the allowance exactly as it stands: never refund, never charge again.
    attempt.status = 'cancelled'
    attempt.endedAt = at
    attempt.endReason = 'suspended-stop'
    attempt.suspendedStop = { at, suspensionId, previousStatus: status }
    closed.push(attemptId)
  }
  if (closed.length > 0) {
    const affected = new Set(attempts
      .filter((attempt) => closed.includes(textOf(attempt?.attemptId)))
      .map((attempt) => textOf(attempt?.taskId)))
    for (const task of tasks) {
      if (!isPlainObject(task) || !affected.has(textOf(task.taskId))) continue
      const own = attempts.filter((attempt) => textOf(attempt?.taskId) === textOf(task.taskId))
      const active = own.filter((attempt) => ['reserved', 'running', 'unknown'].includes(textOf(attempt?.status)))
        .at(-1) ?? null
      const delivered = own.some((attempt) => textOf(attempt?.status) === 'received')
      task.currentAttemptId = active === null ? null : textOf(active.attemptId)
      task.status = active !== null ? 'active' : (delivered ? 'delivered' : 'open')
      task.attemptCount = own.length
      if (at !== '') task.updatedAt = at
    }
  }
  return closed
}

/** Re-arm reminders that were cancelled by the stop, reporting what was restored. */
async function restoreCancelledReminders({ moduleDir, sliceId, cancelled, context, agent, signal, at }) {
  const { readModule, updateModule } = await import('./store.js')
  const { armDispatchReminder, armAttemptReminder } = await import('./dispatch-reminder.js')
  const restored = []
  for (const item of Array.isArray(cancelled) ? cancelled : []) {
    let doc = null
    try {
      doc = await readModule(moduleDir)
    } catch (error) {
      restored.push({ ...item, restored: false, reason: `读不到模块记录（${reasonOf(error)}）` })
      continue
    }
    const slice = sliceOf(doc, sliceId)
    if (slice === null) {
      restored.push({ ...item, restored: false, reason: '原片不在了' })
      continue
    }
    const status = textOf(slice.status)
    if (ENDED_SLICE_STATUSES.includes(status)) {
      restored.push({ ...item, restored: false, reason: `原片已结束（${status}），不再安排提醒` })
      continue
    }
    let outcome = null
    try {
      const activeAttempts = (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
        .filter((entry) => isPlainObject(entry) && ['reserved', 'running', 'unknown'].includes(textOf(entry.status)))
      const historyOnlyInFlight = activeAttempts.filter((entry) => isPlainObject(entry.suspendedReceipt))
      if (item.kind === 'dispatch-watch') {
        if (historyOnlyInFlight.length > 0) {
          restored.push({
            ...item,
            restored: false,
            state: 'skipped',
            reason: '该片有在挂起期间只留下历史回执的旧尝试仍在途：不按封停前的提醒重启；先 cancel 核停再用原 taskId 登记新尝试'
          })
          continue
        }
        if (isPlainObject(slice.dispatchWatch) && textOf(slice.dispatchWatch.scheduleId) !== '') {
          restored.push({ ...item, restored: true, kept: true, scheduleId: textOf(slice.dispatchWatch.scheduleId) })
          continue
        }
        outcome = await armDispatchReminder({
          moduleDir,
          module: doc,
          sliceId,
          committedRevision: doc.revision,
          previousScheduleId: '',
          context,
          agent,
          signal
        })
      } else {
        const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
        const attempt = attempts.find((entry) => textOf(entry?.attemptId) === textOf(item.attemptId)) ?? null
        if (attempt === null) {
          restored.push({ ...item, restored: false, reason: '那次尝试的记录不在了' })
          continue
        }
        if (isPlainObject(attempt.suspendedReceipt)) {
          restored.push({
            ...item,
            restored: false,
            state: 'skipped',
            reason: '该尝试在挂起期间只留下了历史回执：不按同号提醒重启；先 cancel 核停再用原任务号登记新尝试'
          })
          continue
        }
        const attemptStatus = textOf(attempt.status)
        if (['cancelled', 'replaced', 'received'].includes(attemptStatus)) {
          restored.push({
            ...item,
            restored: false,
            state: 'skipped',
            reason: textOf(attempt.endReason) === 'suspended-stop'
              ? '旧尝试已因挂起停写收口，不再按同号重启提醒'
              : (attemptStatus === 'received'
                ? '该尝试已经收件，不再安排到点提醒'
                : `该尝试已经关闭（${attemptStatus}），不再安排到点提醒`)
          })
          continue
        }
        outcome = await armAttemptReminder({
          moduleDir,
          module: doc,
          sliceId,
          attemptId: textOf(item.attemptId),
          committedRevision: doc.revision,
          context,
          agent,
          signal
        })
      }
    } catch (error) {
      outcome = { state: 'failed', reason: reasonOf(error) }
    }
    restored.push({
      ...item,
      restored: outcome?.state === 'scheduled' || outcome?.state === 'kept',
      state: textOf(outcome?.state),
      ...(textOf(outcome?.scheduleId) === '' ? {} : { scheduleId: textOf(outcome.scheduleId) }),
      ...(textOf(outcome?.reason) === '' ? {} : { reason: textOf(outcome.reason) })
    })
  }
  return restored
}

/** Append the restored reminder outcome to the newest history entry of the Slice. */
async function recordRestoredInHistory({ moduleDir, sliceId, historyId, restored, at }) {
  const { readModule, updateModule } = await import('./store.js')
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const doc = await readModule(moduleDir)
    const slice = sliceOf(doc, sliceId)
    if (slice === null || !Array.isArray(slice.suspensionHistory)) return
    const entry = slice.suspensionHistory.find((item) => isPlainObject(item) && textOf(item.id) === historyId)
    if (entry === undefined) return
    try {
      await updateModule(moduleDir, doc.revision, (draft) => {
        const live = sliceOf(draft, sliceId)
        const liveEntry = (Array.isArray(live?.suspensionHistory) ? live.suspensionHistory : [])
          .find((item) => isPlainObject(item) && textOf(item.id) === historyId)
        if (liveEntry === undefined) return null
        liveEntry.reminders = { ...(isPlainObject(liveEntry.reminders) ? liveEntry.reminders : {}), restored, restoredAt: at }
        liveEntry.reminders.restored = restored
        liveEntry.reminders.restoredAt = at
        return null
      })
      return
    } catch (error) {
      if (/别的会话刚改过这个模块/.test(String(error?.message ?? ''))) continue
      return
    }
  }
}

/**
 * Action `resume`: re-check that the interrupting Slice handed control back and that permission,
 * dependencies, scope, inputs, baseline and evidence are unchanged, then release the suspension and leave
 * one history entry on the original Slice. A conflict is recorded on the suspension record and refused;
 * the original records and files are never taken over automatically.
 * @param params - `{ moduleDir, sliceId }`
 * @param context - action context with the trusted `deliverySuspension` port and the host `schedule`
 * @returns the action result
 */
/** A stable handover operation id bound to one suspension; every retry after a crash reuses it. */
function newHandoverOperationIdOf(suspensionId) {
  return `HAND-${textOf(suspensionId)}-${createHash('sha256')
    .update(`${suspensionId}:${Date.now()}:${Math.random()}:${process.pid}`).digest('hex').slice(0, 8)}`
}

/**
 * Action `resume`: re-check that the interrupting Slice handed control back and that permission,
 * dependencies, scope, inputs, baseline and evidence are unchanged, then release the suspension and leave
 * one history entry on the original Slice.
 *
 * The hand-over is crash-safe: before the trusted host is asked to release the seal/write-gate occupation,
 * a durable `suspension.handover` sub-state is published with the original `sealId` and one stable
 * `operationId` (synchronous last check in `updateModule.select`, phase `'resume-handover'`). While that
 * sub-state exists the pause stays in force and the interrupting Slice may not write. A retry after a
 * crash or a failed publish reuses the same operation id and seal, asks the host to release again
 * idempotently, and re-checks the scene, permissions and `verifyResume` before the block is removed. An
 * unconfirmed release or a failed publish keeps the block and never claims the Slice was resumed or the
 * host sealed again.
 * @param params - `{ moduleDir, sliceId }`
 * @param context - action context with the trusted `deliverySuspension` port and the host `schedule`
 * @returns the action result
 */
export async function resume(params = {}, context = {}) {
  const port = trustedPortOf(context)
  const moduleDir = textOf(params?.moduleDir)
  const sliceId = textOf(params?.sliceId)
  if (moduleDir === '') fail('resume 需要 moduleDir（由工具入口按参数解析后传入）')
  if (sliceId === '') fail('resume 需要 sliceId：要恢复的被挂起片')
  const exec = isPlainObject(context?.exec) ? context.exec : {}
  const agent = isPlainObject(exec.agent) ? exec.agent : null
  const callId = textOf(exec.callId)
  if (callId === '' || agent === null || textOf(agent.id) === '') {
    fail('resume 需要宿主给出的 callId 和当前根会话身份；没有发起审批，也没有改状态')
  }
  const signal = exec.signal
  const at = nowTextOf(context)
  const { readModule, updateModule } = await import('./store.js')
  let current = await readModule(moduleDir)
  let slice = sliceOf(current, sliceId)
  if (slice === null) fail(`找不到要恢复的片 ${sliceId}`)
  let state = suspensionStateOf(slice)
  if (state === 'none') fail(`${sliceId} 没有挂起记录：不需要恢复`)
  if (state === 'invalid' || !isPlainObject(slice.suspension)) fail(`${sliceId} 的挂起记录损坏或状态无法识别：先人工核对 module.json，不自动恢复`)
  const suspensionId = textOf(slice.suspension.id)
  if (suspensionId === '') fail(`${sliceId} 的挂起记录没有编号：记录损坏，不自动恢复`)
  const interruptId = textOf(slice.suspension.interruptId)
  const outcome = state === 'stopping' ? 'cancelled-stopping' : 'resumed'
  // The approval is bound to the exact revision that was read: if the module moved while the person was
  // answering, that answer is not applied to another scene; the caller has to ask again.
  const approvedRevision = current.revision
  const approval = await approvedByPerson(port, {
    kind: 'resume',
    agent,
    signal,
    callId,
    moduleDir,
    moduleName: textOf(current.module),
    planGeneration: generationOf(current),
    revision: approvedRevision,
    sliceId,
    interruptId,
    reason: textOf(slice.suspension.reason)
  })

  // Re-read after the person answered: the scene that was approved has to be the one judged now.
  current = await readModule(moduleDir)
  slice = sliceOf(current, sliceId)
  if (slice === null || !isPlainObject(slice.suspension) || textOf(slice.suspension.id) !== suspensionId) {
    fail(`挂起记录（${sliceId} / ${suspensionId}）在审批期间被改动或移除：没有恢复任何东西，先 status 看当前状态`)
  }
  state = suspensionStateOf(slice)
  if (state === 'invalid') fail(`${sliceId} 的挂起记录在审批期间损坏：不自动恢复`)
  if (current.revision !== approvedRevision) {
    fail(`审批期间模块版本从 ${approvedRevision} 变成 ${current.revision}（现场可能已变）：这次批准不适用于变动后的现场，`
      + '没有恢复任何东西；请重新调用 resume 重新审批')
  }
  const record = slice.suspension
  const existingHandover = isPlainObject(record.handover) ? record.handover : null
  if (existingHandover !== null && textOf(existingHandover.outcome) !== outcome) {
    fail(`这一片的恢复交接记录（${textOf(existingHandover.operationId)}）属于「${textOf(existingHandover.outcome)}」，`
      + `和当前挂起状态（${state}）对不上：先人工核对 module.json，不自动继续`)
  }

  const collectProblems = async (moduleDoc, liveSlice) => {
    const problems = []
    const liveRecord = liveSlice?.suspension
    problems.push(...snapshotConflictProblemsOf(liveRecord?.snapshot, moduleDoc, liveSlice))
    // Re-verify the real paths and Git identities recorded at the stop: a junction pointing the
    // interrupting workspace back at the paused/main area during the suspension is a conflict. A Slice
    // that never got past `stopping` has no published area proof to re-check.
    if (state === 'suspended') {
      problems.push(...await resumeAreaIdentityProblemsOf({ module: moduleDoc, suspendedSlice: liveSlice, record: liveRecord }))
    }
    const liveInterrupt = sliceOf(moduleDoc, interruptId)
    if (state === 'suspended') {
      problems.push(...interruptHandoverProblemsOf(moduleDoc, liveRecord, interruptId))
      const marker = interruptionStateOf(liveInterrupt)
      if (marker !== null && (textOf(marker.status) !== 'active' || textOf(marker.suspensionId) !== suspensionId)) {
        problems.push(`插队片 ${interruptId} 的插队凭证状态异常（${textOf(marker.status) || '未知'}）：无法证明它已交权`)
      }
    } else {
      // Still stopping: the interrupting Slice never got the right to start.
      if (interruptionStateOf(liveInterrupt) !== null) {
        problems.push(`原片还在停写待核（stopping），插队片 ${interruptId} 却已有插队记录：现场异常，不自动恢复`)
      }
      if (liveInterrupt !== null && (sliceStartedOf(liveInterrupt) || (Array.isArray(liveInterrupt?.deliveryV2?.attempts) && liveInterrupt.deliveryV2.attempts.length > 0))) {
        problems.push(`原片还在停写待核（stopping），插队片 ${interruptId} 却已有开工记录：现场异常，不自动恢复`)
      }
    }
    return problems
  }

  const handoverSummaryOf = (moduleDoc) => {
    const interruptSlice = sliceOf(moduleDoc, interruptId)
    return {
      sliceId: interruptId,
      status: textOf(interruptSlice?.status),
      handedBack: state === 'suspended',
      lastAttemptIds: (Array.isArray(interruptSlice?.deliveryV2?.attempts) ? interruptSlice.deliveryV2.attempts : [])
        .map((attempt) => textOf(attempt?.attemptId))
    }
  }

  let problems = await collectProblems(current, slice)
  // The trusted host re-checks permission, dependencies, scope, inputs, baseline, evidence and hand-over.
  // It runs on every attempt, including a retry after a crash or an unconfirmed release: the block is
  // only removed after permission and scene were re-proven for this very call.
  let verdict = null
  try {
    verdict = await port.verifyResume({
      moduleDir,
      moduleName: textOf(current.module),
      planGeneration: generationOf(current),
      revision: current.revision,
      sliceId,
      suspensionId,
      interruptId,
      suspendedSliceId: sliceId,
      snapshot: record.snapshot,
      suspension: structuredClone(record),
      interrupt: handoverSummaryOf(current)
    })
  } catch (error) {
    verdict = { ok: false, conflict: true, problems: [`宿主恢复核对失败（${reasonOf(error)}）`] }
  }
  const hostVerdictProblems = resumeVerdictProblemsOf(verdict)
  if (hostVerdictProblems.length > 0) {
    problems = [...new Set([...problems, ...hostVerdictProblems])]
  }
  if (problems.length > 0) {
    try {
      await patchSuspensionRecord({
        moduleDir, sliceId, suspensionId, kind: 'resume',
        mutate: (live) => {
          live.conflict = { at, stage: 'resume', problems }
          live.problem = `恢复被拒：${problems.join('；')}`
        }
      })
    } catch {
      // The refusal below still names the conflicts; the original suspension record stays in place.
    }
    fail(`不能恢复 ${sliceId}：${problems.join('；')}。原挂起记录、原件与现场都保留，没有自动接管`
      + `${existingHandover !== null ? `（交权待核 ${textOf(existingHandover.operationId)} 也保留，仍阻断插队片写入）` : ''}；`
      + '冲突处理完后重新调用 resume 再核')
  }

  // The synchronous last check shared by the handover registration and the final resume publish: under
  // the module lock, before the rename tick, re-check the scene, the cheap real paths and ask the host.
  const finalResumeSelectOf = (phase) => ({ original, candidates }) => {
    const next = Array.isArray(candidates) && candidates.length > 0 ? candidates[0] : null
    const label = phase === 'resume-handover' ? '登记交权待核' : '恢复'
    if (!isPlainObject(next)) throw new Error(`${PREFIX}${label}前没有准备好下一版状态`)
    const originalSlice = sliceOf(original, sliceId)
    if (originalSlice === null || !isPlainObject(originalSlice.suspension)) {
      const failure = new Error(`${PREFIX}同步末核时原挂起记录不见了；没有${label}`)
      failure.suspensionFinalCheck = true
      throw failure
    }
    const lockedConflicts = snapshotConflictProblemsOf(originalSlice.suspension.snapshot, original, originalSlice)
    if (lockedConflicts.length > 0) {
      const failure = new Error(`${PREFIX}同步末核发现现场冲突：${lockedConflicts.join('；')}；没有${label}`)
      failure.suspensionFinalCheck = true
      throw failure
    }
    // The cheap synchronous real-path comparison: no child process runs in this tick.
    if (state === 'suspended' && isPlainObject(originalSlice.suspension.writeArea?.identity)) {
      const workspacesNow = isPlainObject(original.workspaces) ? original.workspaces : {}
      const interruptNow = sliceOf(original, interruptId)
      const interruptNameNow = textOf(interruptNow?.workspace)
      const suspendedNameNow = textOf(originalSlice.workspace)
      const interruptWsNow = isPlainObject(workspacesNow[interruptNameNow]) ? workspacesNow[interruptNameNow] : null
      const suspendedWsNow = isPlainObject(workspacesNow[suspendedNameNow]) ? workspacesNow[suspendedNameNow] : null
      if (interruptWsNow === null || suspendedWsNow === null) {
        const failure = new Error(`${PREFIX}同步末核时插队片或被暂停片的登记工作区不见了；没有${label}`)
        failure.suspensionFinalCheck = true
        throw failure
      }
      const syncPathProblem = syncAreaPathProblemOf({
        interruptRoot: textOf(interruptWsNow.root),
        suspendedRoot: textOf(suspendedWsNow.root),
        expected: originalSlice.suspension.writeArea.identity
      })
      if (syncPathProblem !== '') {
        const failure = new Error(`${PREFIX}${label}的同步末核独立区复核没有通过：${syncPathProblem}；没有${label}`)
        failure.suspensionFinalCheck = true
        throw failure
      }
    }
    let final = null
    try {
      final = port.finalCheck({
        phase,
        moduleDir,
        moduleName: textOf(original.module),
        planGeneration: generationOf(original),
        revision: original.revision,
        nextRevision: next.revision,
        sliceId,
        suspensionId,
        interruptId,
        suspendedSliceId: sliceId,
        nextModule: next,
        nextSlice: sliceOf(next, sliceId),
        snapshot: originalSlice.suspension.snapshot,
        ...(isPlainObject(originalSlice.suspension.handover)
          ? { handover: structuredClone(originalSlice.suspension.handover) }
          : {}),
        ...(isPlainObject(sliceOf(next, sliceId)?.suspension?.handover)
          ? { nextHandover: structuredClone(sliceOf(next, sliceId).suspension.handover) }
          : {})
      })
    } catch (error) {
      const failure = new Error(`${PREFIX}${label}的同步末核调用失败（${reasonOf(error)}）；没有${label}`)
      failure.suspensionFinalCheck = true
      throw failure
    }
    if (isThenable(final)) {
      const failure = new Error(`${PREFIX}${label}的同步末核必须同步返回（finalCheck 返回了 Promise）；没有${label}`)
      failure.suspensionFinalCheck = true
      throw failure
    }
    if (!isPlainObject(final) || final.ok !== true) {
      const failure = new Error(`${PREFIX}${label}的同步末核没有通过：${textOf(final?.problem) || '宿主没有确认'}；没有${label}`)
      failure.suspensionFinalCheck = true
      throw failure
    }
    // store.js reads `Number(pick(...))`: a missing return would be NaN (and only accidentally fall back
    // to candidate 0). The one prepared candidate is chosen explicitly with 0.
    return 0
  }

  // 1) Register the durable handover-pending sub-state BEFORE asking the host to release anything. The
  //    sub-state binds the original seal id and one operation id; the pause stays in force and the
  //    interrupting Slice may not write while it exists. A retry after a crash reuses this record as is.
  let handover = existingHandover
  if (handover === null) {
    const operationId = newHandoverOperationIdOf(suspensionId)
    const registeredAt = nowTextOf(context)
    try {
      const written = await updateModule(moduleDir, current.revision, (draft) => {
        const live = sliceOf(draft, sliceId)
        if (live === null || !isPlainObject(live.suspension) || textOf(live.suspension.id) !== suspensionId) {
          fail('登记交权待核时挂起记录不见了：先 status 看当前状态')
        }
        const liveRecord = live.suspension
        if (isPlainObject(liveRecord.handover)) fail('这一片已有恢复交接记录：按同一操作号重试，不要重复登记')
        const conflicts = snapshotConflictProblemsOf(liveRecord.snapshot, draft, live)
        if (conflicts.length > 0) fail(`登记交权待核前发现现场冲突：${conflicts.join('；')}`)
        const liveInterrupt = sliceOf(draft, interruptId)
        if (state === 'suspended') {
          const handoverProblems = interruptHandoverProblemsOf(draft, liveRecord, interruptId)
          if (handoverProblems.length > 0) fail(`登记交权待核前插队片没有交权：${handoverProblems.join('；')}`)
        } else if (interruptionStateOf(liveInterrupt) !== null || (liveInterrupt !== null && sliceStartedOf(liveInterrupt))) {
          fail('登记交权待核前发现停写待核期间插队片已有开工/插队记录：不自动继续')
        }
        liveRecord.handover = {
          schema: 1,
          state: 'pending',
          operationId,
          sealId: textOf(liveRecord.sealId),
          outcome,
          approvalId: approval.approvalId,
          approvalCallId: callId,
          registeredAt,
          registeredFromRevision: draft.revision,
          release: { state: 'not-attempted', at: null, problem: '' },
          problem: ''
        }
        liveRecord.problem = ''
        liveRecord.conflict = null
        return null
      }, {
        suspensionWrite: { kind: 'resume', sliceId, suspensionId },
        select: finalResumeSelectOf('resume-handover')
      })
      current = written.module
      slice = sliceOf(current, sliceId)
      handover = slice.suspension.handover
    } catch (error) {
      const problem = `登记交权待核没有通过：${reasonOf(error).replace(PREFIX, '')}`
      try {
        await patchSuspensionRecord({
          moduleDir, sliceId, suspensionId, kind: 'resume',
          mutate: (live) => {
            live.problem = problem
            live.conflict = { at: nowTextOf(context), stage: 'resume-handover', problems: [problem] }
          }
        })
      } catch {
        // The refusal below still carries the reason; the suspension record stays on disk.
      }
      fail(`没有恢复 ${sliceId}：${problem}。仍保持暂停，没有向宿主请求释放封条，也没有恢复任何东西；`
        + '核实后重新调用 resume')
    }
  }
  const handoverOperationId = textOf(handover.operationId)
  const handoverSealId = textOf(handover.sealId)
  if (handoverOperationId === '' || handoverSealId === '') {
    fail(`这一片的交权待核记录缺操作号或封条编号（操作号「${handoverOperationId || '空'}」，封条「${handoverSealId || '空'}」）：`
      + '记录损坏，不自动继续；先人工核对 module.json')
  }
  if (handoverSealId !== textOf(record.sealId)) {
    fail(`交权待核绑定的封条（${handoverSealId}）和挂起记录的封条（${textOf(record.sealId)}）不一致：不自动继续，先人工核对 module.json`)
  }

  // 2) Ask the host to release the original seal/occupation. The same operation id and seal are sent on
  //    every retry, so a crash after an unconfirmed release is re-verified idempotently rather than
  //    creating a second operation. `ok: true` alone is not a release: `released === true` is required.
  //    Once the durable hand-over is already `released` (a retry after a refused publish), the host is
  //    NOT asked to release again: the same released hand-over is re-verified inside the final lock.
  current = await readModule(moduleDir)
  slice = sliceOf(current, sliceId)
  if (slice === null || !isPlainObject(slice.suspension) || textOf(slice.suspension.id) !== suspensionId) {
    fail(`挂起记录（${sliceId} / ${suspensionId}）在交权待核期间被改动或移除：先 status 看当前状态，不自动继续`)
  }
  if (existingHandover === null && current.revision !== (approvedRevision + 1)) {
    const problem = `登记交权待核后模块又被改动（版本 ${approvedRevision + 1} → ${current.revision}）：仍保持暂停阻断，没有向宿主请求释放封条；`
      + `先 status 核对，再重新调用 resume 按同一操作号 ${handoverOperationId} 重核`
    try {
      await patchSuspensionRecord({
        moduleDir, sliceId, suspensionId, kind: 'resume',
        mutate: (live) => {
          live.problem = problem
          live.conflict = { at: nowTextOf(context), stage: 'resume-release', problems: [problem] }
        }
      })
    } catch {
      // Keep the refusal.
    }
    fail(problem)
  }
  if (existingHandover !== null && current.revision !== approvedRevision) {
    fail(`审批之后模块版本从 ${approvedRevision} 变成 ${current.revision}：没有向宿主请求释放，先重新调用 resume 重新审批与核对`)
  }
  const currentHandover = isPlainObject(slice.suspension.handover) ? slice.suspension.handover : null
  if (currentHandover === null
    || textOf(currentHandover.operationId) !== handoverOperationId
    || textOf(currentHandover.sealId) !== handoverSealId) {
    fail(`交权待核记录在恢复期间被改动（操作号或封条与本次 ${handoverOperationId} / ${handoverSealId} 对不上）：没有恢复，先 status 核对`)
  }
  const alreadyReleased = textOf(currentHandover.state) === 'released'
  let releaseAt = textOf(currentHandover.release?.at) || nowTextOf(context)
  // The exact revision the final publish must be based on: only our own hand-over/release writes may
  // move it. Another writer moving the module in the window makes the locked original a different
  // revision and is refused inside `beforeSelect`, never published on an old conclusion.
  let expectedFinalRevision = current.revision
  if (!alreadyReleased) {
    let releaseOutcome = null
    try {
      releaseOutcome = await port.release({
        moduleDir,
        moduleName: textOf(current.module),
        planGeneration: generationOf(current),
        sliceId,
        suspensionId,
        interruptId,
        sealId: handoverSealId,
        operationId: handoverOperationId,
        outcome,
        approvalId: approval.approvalId
      })
    } catch (error) {
      releaseOutcome = { ok: false, unknown: true, problem: `宿主撤销封条调用失败（${reasonOf(error)}）` }
    }
    const releaseConfirmed = isPlainObject(releaseOutcome) && releaseOutcome.ok === true && releaseOutcome.released === true
    releaseAt = nowTextOf(context)
    if (!releaseConfirmed) {
      const explicitNotReleased = isPlainObject(releaseOutcome) && releaseOutcome.ok === true && releaseOutcome.released === false
      const releaseState = explicitNotReleased ? 'not-released' : 'unknown'
      const problem = explicitNotReleased
        ? `宿主明确返回没有释放（released=false）：封条/写区门占用保持原样，仍保持暂停阻断，不谎称已恢复`
        : `宿主没有确认释放封条与写区门占用（${textOf(releaseOutcome?.problem) || '释放结果未知'}）：仍保持暂停阻断，不谎称宿主已封或已恢复`
      try {
        await patchSuspensionRecord({
          moduleDir, sliceId, suspensionId, kind: 'resume',
          mutate: (live) => {
            const held = isPlainObject(live.handover) ? live.handover : {}
            live.handover = {
              ...held,
              state: releaseState === 'unknown' ? 'release-unknown' : 'pending',
              release: { state: releaseState, at: releaseAt, problem }
            }
            live.problem = problem
            live.conflict = { at: releaseAt, stage: 'resume-release', problems: [problem] }
          }
        })
      } catch {
        // Keep the refusal; the handover record stays as it was on disk.
      }
      fail(`没有恢复 ${sliceId}：${problem}。挂起记录与交权待核（操作号 ${handoverOperationId}，封条 ${handoverSealId}）保留；`
        + '用同一操作号重新调用 resume 幂等核实后再继续')
    }
    // Record the confirmed release in the durable handover sub-state before publishing resumed.
    try {
      const released = await patchSuspensionRecord({
        moduleDir, sliceId, suspensionId, kind: 'resume',
        mutate: (live) => {
          const held = isPlainObject(live.handover) ? live.handover : {}
          live.handover = {
            ...held,
            state: 'released',
            release: { state: 'released', at: releaseAt, problem: '' }
          }
          live.problem = ''
          live.conflict = null
        }
      })
      expectedFinalRevision = released.revision
    } catch (error) {
      fail(`宿主已确认释放，但没能把交接状态记回模块（${reasonOf(error).replace(PREFIX, '')}）：仍保持暂停阻断，不谎称已恢复；`
        + `重新调用 resume 会按同一操作号 ${handoverOperationId} 幂等核实`)
    }
  }

  // 3) Publish the resumed state (or the cancelled-stopping restore) with the synchronous last check.
  const restoredAt = nowTextOf(context)
  let published = null
  let closedAttempts = []
  let awaitingCancel = []
  current = await readModule(moduleDir)
  try {
    const written = await updateModule(moduleDir, current.revision, (draft) => {
      const live = sliceOf(draft, sliceId)
      if (live === null || !isPlainObject(live.suspension) || textOf(live.suspension.id) !== suspensionId) {
        fail('挂起记录在恢复写回时不见了：先 status 看当前状态')
      }
      const liveRecord = live.suspension
      const liveHandover = isPlainObject(liveRecord.handover) ? liveRecord.handover : null
      if (liveHandover === null || textOf(liveHandover.operationId) !== handoverOperationId
        || textOf(liveHandover.state) !== 'released') {
        fail('恢复写回前交权待核不是「已确认释放」的状态：不发布恢复')
      }
      const conflicts = snapshotConflictProblemsOf(liveRecord.snapshot, draft, live)
      if (conflicts.length > 0) {
        fail(`恢复写回前发现现场冲突：${conflicts.join('；')}`)
      }
      const liveInterrupt = sliceOf(draft, interruptId)
      if (state === 'suspended') {
        const handoverProblems = interruptHandoverProblemsOf(draft, liveRecord, interruptId)
        if (handoverProblems.length > 0) fail(`恢复写回前插队片没有交权：${handoverProblems.join('；')}`)
      } else if (interruptionStateOf(liveInterrupt) !== null || (liveInterrupt !== null && sliceStartedOf(liveInterrupt))) {
        fail('恢复写回前发现停写待核期间插队片已有开工/插队记录：不自动恢复')
      }
      // A Slice that really yielded closes its unsettled held attempts: they cannot continue after the
      // stop, their receipts stay history, and a new attempt of the same task can take over.
      closedAttempts = state === 'suspended'
        ? closeSuspendedAttemptsOf(live, liveRecord, { at: restoredAt, suspensionId })
        : []
      // A cancelled-stopping resume never yielded: the old attempt and its work stay as they were. A
      // held attempt that already got a history-only receipt is NOT closed automatically: it still has
      // to be cancelled with stop proof before the same taskId is dispatched again.
      awaitingCancel = state === 'stopping'
        ? (Array.isArray(live?.deliveryV2?.attempts) ? live.deliveryV2.attempts : [])
          .filter((attempt) => isPlainObject(attempt) && isPlainObject(attempt.suspendedReceipt)
            && ['reserved', 'running', 'unknown'].includes(textOf(attempt.status)))
          .map((attempt) => textOf(attempt.attemptId))
        : []
      const resumeApproval = {
        callId,
        ...(approval.approvalId === '' ? {} : { approvalId: approval.approvalId }),
        at: approval.at || restoredAt
      }
      const handoverRecord = {
        operationId: handoverOperationId,
        sealId: handoverSealId,
        outcome,
        approvalId: approval.approvalId,
        registeredAt: textOf(liveHandover.registeredAt),
        releasedAt: textOf(liveHandover.release?.at) || releaseAt,
        release: isPlainObject(liveHandover.release) ? structuredClone(liveHandover.release) : { state: 'released', at: releaseAt, problem: '' }
      }
      const historyEntry = {
        schema: SUSPENSION_SCHEMA,
        id: suspensionId,
        interruptId,
        outcome,
        requestedAt: textOf(liveRecord.requestedAt),
        stoppedAt: textOf(liveRecord.stoppedAt) || null,
        resumedAt: restoredAt,
        requestedBy: textOf(liveRecord.requestedBy),
        reason: textOf(liveRecord.reason),
        approval: isPlainObject(liveRecord.approval) ? structuredClone(liveRecord.approval) : null,
        resumeApproval,
        interrupt: {
          sliceId: interruptId,
          status: textOf(liveInterrupt?.status),
          handedBack: state === 'suspended',
          lastAttemptIds: (Array.isArray(liveInterrupt?.deliveryV2?.attempts) ? liveInterrupt.deliveryV2.attempts : [])
            .map((attempt) => textOf(attempt?.attemptId))
        },
        attemptsClosed: [...closedAttempts],
        attemptsAwaitingCancel: [...awaitingCancel],
        handover: handoverRecord,
        checks: [
          { id: 'snapshot', ok: true },
          ...(state === 'suspended' ? [{ id: 'interrupt-handover', ok: true }] : []),
          { id: 'host-verify', ok: true }
        ],
        reminders: { cancelled: structuredClone(liveRecord.reminders?.cancelled ?? []), restored: [] },
        stopEvidence: liveRecord.stopEvidence ?? null,
        writeArea: liveRecord.writeArea ?? null
      }
      if (Array.isArray(live.suspensionHistory)) live.suspensionHistory.push(historyEntry)
      else live.suspensionHistory = [historyEntry]
      delete live.suspension
      if (liveInterrupt !== null && Object.hasOwn(liveInterrupt, 'interruption')) delete liveInterrupt.interruption
      return null
    }, {
      suspensionWrite: { kind: 'resume', sliceId, suspensionId },
      // Under the module lock before the rename tick: re-check the exact locked original scene. For a
      // really suspended Slice the real paths and Git identities of the recorded independent area are
      // re-read through `runGit`; for every resume the released hand-over is re-verified with the same
      // operation id, revision, Slice and seal so the synchronous last check consumes a conclusion for
      // this exact version (authorization/revocation, bindings, area digest and P4 View drift included).
      beforeSelect: async (selection = {}) => {
        const locked = isPlainObject(selection?.original) ? selection.original : null
        if (locked === null) {
          const failure = new Error(`${PREFIX}恢复前读不到锁内的源记录；没有恢复`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        const lockedSlice = sliceOf(locked, sliceId)
        if (lockedSlice === null || !isPlainObject(lockedSlice.suspension)
          || textOf(lockedSlice.suspension.id) !== suspensionId) {
          const failure = new Error(`${PREFIX}恢复前锁内的挂起记录不见了或换了编号；没有恢复`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        const lockedRecord = lockedSlice.suspension
        if (locked.revision !== expectedFinalRevision) {
          const failure = new Error(`${PREFIX}恢复前模块版本（${String(locked.revision)}）不是本次交权与释放落账后的准确版本（${String(expectedFinalRevision)}）：`
            + '期间模块被改动，没有恢复；重新调用 resume 按同一操作号核对')
          failure.suspensionFinalCheck = true
          throw failure
        }
        if (state === 'suspended') {
          const identityProblems = await resumeAreaIdentityProblemsOf({
            module: locked, suspendedSlice: lockedSlice, record: lockedRecord
          })
          if (identityProblems.length > 0) {
            const failure = new Error(`${PREFIX}恢复前独立区复核没有通过：${identityProblems.join('；')}；没有恢复`)
            failure.suspensionFinalCheck = true
            throw failure
          }
        }
        const lockedHandover = isPlainObject(lockedRecord.handover) ? lockedRecord.handover : null
        if (lockedHandover === null || textOf(lockedHandover.state) !== 'released'
          || textOf(lockedHandover.operationId) !== handoverOperationId
          || textOf(lockedHandover.sealId) !== handoverSealId) {
          const failure = new Error(`${PREFIX}恢复前锁内的交权记录不是本次已释放的交接（操作号 ${handoverOperationId}，封条 ${handoverSealId}）：没有恢复`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        const lockedInterrupt = sliceOf(locked, interruptId)
        let refreshed = null
        try {
          refreshed = await port.verifyResume({
            moduleDir,
            moduleName: textOf(locked.module),
            planGeneration: generationOf(locked),
            revision: locked.revision,
            sliceId,
            suspensionId,
            interruptId,
            suspendedSliceId: sliceId,
            snapshot: lockedRecord.snapshot,
            suspension: structuredClone(lockedRecord),
            interrupt: {
              sliceId: interruptId,
              status: textOf(lockedInterrupt?.status),
              handedBack: state === 'suspended',
              lastAttemptIds: (Array.isArray(lockedInterrupt?.deliveryV2?.attempts) ? lockedInterrupt.deliveryV2.attempts : [])
                .map((attempt) => textOf(attempt?.attemptId))
            },
            handover: {
              operationId: handoverOperationId,
              sealId: handoverSealId,
              state: 'released'
            },
            phase: 'resume-final'
          })
        } catch (error) {
          const failure = new Error(`${PREFIX}恢复前在锁内重做恢复核验失败（${reasonOf(error)}）；没有恢复`)
          failure.suspensionFinalCheck = true
          throw failure
        }
        const refreshProblems = resumeVerdictProblemsOf(refreshed)
        if (refreshProblems.length > 0) {
          const failure = new Error(`${PREFIX}恢复前在锁内重做恢复核验没有通过：${refreshProblems.join('；')}；没有恢复`)
          failure.suspensionFinalCheck = true
          throw failure
        }
      },
      select: finalResumeSelectOf('resume')
    })
    published = written.module
  } catch (error) {
    // The release was confirmed, but the resumed state could not be published. Keep the suspension
    // record and its released handover sub-state: the block stays in force (the interrupting Slice still
    // cannot write), nothing claims the Slice was resumed, and no new seal is invented.
    const problem = `释放已确认但恢复没有发布：${reasonOf(error).replace(PREFIX, '')}；仍保持暂停阻断`
      + `（交权待核 ${handoverOperationId}，已释放），不谎称已恢复`
    try {
      await patchSuspensionRecord({
        moduleDir, sliceId, suspensionId, kind: 'resume',
        mutate: (live) => {
          live.problem = problem
          live.conflict = { at: nowTextOf(context), stage: 'resume', problems: [problem] }
        }
      })
    } catch {
      // Keep the refusal; the suspension record stays on disk.
    }
    fail(`${problem}。重新调用 resume 会按同一操作号幂等核实，并重新核对权限与现场后才发布`)
  }

  // Restore the reminders that were queued before the stop, and leave the outcome in the history entry.
  // After a real yield the old dispatch/attempt is over: no pre-stop reminder (least of all the same
  // attempt number's reminder) may be re-armed to restart it. Only a stopped suspension that never
  // yielded (cancelled-stopping) puts the original reminders back as they were.
  const cancelledReminders = Array.isArray(record.reminders?.cancelled) ? record.reminders.cancelled : []
  let restoredReminders = []
  if (cancelledReminders.length > 0) {
    if (outcome === 'resumed') {
      restoredReminders = cancelledReminders.map((item) => ({
        ...item,
        restored: false,
        state: 'skipped',
        reason: '原片经真实挂起恢复：旧派发/尝试已收口，不按封停前的同号提醒重启'
      }))
    } else {
      restoredReminders = await restoreCancelledReminders({
        moduleDir, sliceId, cancelled: cancelledReminders, context, agent, signal, at: restoredAt
      })
    }
    await recordRestoredInHistory({ moduleDir, sliceId, historyId: suspensionId, restored: restoredReminders, at: restoredAt })
    const fresh = await readModule(moduleDir).catch(() => null)
    if (fresh !== null) published = fresh
  }
  const savedSlice = sliceOf(published, sliceId)
  const handoverResult = {
    operationId: handoverOperationId,
    sealId: handoverSealId,
    outcome,
    approvalId: approval.approvalId,
    release: { state: 'released', at: releaseAt, problem: '' }
  }
  return {
    ok: true,
    action: 'resume',
    changed: true,
    sliceId,
    interruptId,
    state: outcome === 'resumed' ? 'resumed' : 'restored-from-stopping',
    outcome,
    slice: savedSlice,
    suspension: null,
    closedAttempts,
    attemptsAwaitingCancel: awaitingCancel,
    handover: handoverResult,
    history: Array.isArray(savedSlice?.suspensionHistory) ? savedSlice.suspensionHistory.at(-1) ?? null : null,
    reminders: { cancelled: cancelledReminders, restored: restoredReminders },
    revision: published?.revision ?? null,
    text: outcome === 'resumed'
      ? `${sliceId} 已恢复（resumed）：插队片 ${interruptId} 已交权，权限/依赖/范围/输入/底稿/证据原样核对通过；`
        + `原阶段「${textOf(savedSlice?.status)}」、预算与底稿保持不变，本次挂起已记入 suspensionHistory`
        + `（交权待核操作号 ${handoverOperationId} 已确认释放）。`
        + (closedAttempts.length > 0
          ? ` 挂起前未结的旧尝试（${closedAttempts.join('、')}）已按停写收口为 cancelled，迟到回执只作历史、旧启动资格不再启用；`
            + '要重派请用原 taskId 登记新尝试。'
          : '')
        + (restoredReminders.length > 0 ? ' 封停前的旧提醒没有重启（同号提醒不会让旧尝试复活）。' : '')
      : `${sliceId} 在停写待核（stopping）阶段放弃挂起，已恢复原状：插队片 ${interruptId} 从未开工，本次挂起已记入 suspensionHistory`
        + `（交权待核操作号 ${handoverOperationId} 已确认释放）。`
        + (awaitingCancel.length > 0
          ? ` 旧尝试 ${awaitingCancel.join('、')} 已有只作历史的迟到件但仍在途：没有停写证明，不自动关闭；`
            + '请先 delivery-attempt cancel 核停，再用原 taskId 登记新的尝试。'
          : '')
        + (restoredReminders.length > 0
          ? ` 已按原记录重新安排 ${restoredReminders.filter((item) => item.restored).length}/${restoredReminders.length} 条到点提醒。`
          : '')
  }
}
