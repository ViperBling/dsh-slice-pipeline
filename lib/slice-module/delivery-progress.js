/**
 * Pure read-only progress projections for the module status and the future workspace module row.
 *
 * This file is the data side of option C only. It reads the module document it is given, and it
 * optionally folds in an already-computed, already-sanitized host diagnostic; it never reads files,
 * sessions, task boards, histories or messages, never calls a scheduler or a navigation entry and
 * never writes anything. Two projections live here:
 *
 * - `moduleProgressSummaryOf` turns the persisted module records (plus optional host facts) into one
 *   structured summary: protocol generation, capability/authorization gaps, task-book issuance,
 *   attempt registration, trusted start and receipt, suspension and next steps. `deliveryProgressOf`
 *   is the `status` entry that appends the same summary as a read-only block; old-flow modules keep
 *   their status output byte for byte.
 * - `workspaceModuleGroupsOf` is the pure grouping synthesis for the host-owned workspace list: given
 *   trusted module bindings and a host-filtered workspace/session snapshot it decides which existing
 *   sessions fold under one module parent row and which native rows must stay untouched. The host
 *   still owns the list; this function only projects data. It never creates a session, never guesses
 *   a binding from a title or a directory and never swallows a row it cannot prove.
 *
 * `hostSummaryFactsOf` is the allowlist sanitizer for `host.diagnose()`: session ids, roots, approval
 * subjects, relays, installation identity and original paths never leave it.
 */

import { deliveryProblemOf, formalBuiltinSelectionOf, isTeamDelivery } from './delivery-contract.js'
import { collaborationPlanOf } from './delivery-collaboration.js'
import { trustedStartOf } from './delivery-observation.js'
import { interruptionStateOf } from './delivery-suspension.js'
import { BLOCKED_KIND_TEXT, SLICE_STATUS_TEXT, sliceSuspensionStateOf } from './module-doc.js'
import { STAGE_TEXT } from './workflow.js'

/** Attempt states this version can read; anything else is pending verification, never a state. */
const KNOWN_ATTEMPT_STATUSES = new Set(['reserved', 'running', 'unknown', 'received', 'cancelled', 'replaced'])
/** Attempt states that are history only. */
const CLOSED_ATTEMPT_STATUSES = new Set(['cancelled', 'replaced'])
/** Permission words that mean the caller may not see the session. */
const PERMISSION_DENIED = new Set(['denied', 'forbidden', 'none', 'no-access', 'no_access'])

/** A capability / gap code that may be echoed: lowercase kebab-case, never a path or sentence. */
const CAPABILITY_CODE = /^[a-z][a-z0-9-]{0,49}$/
/** Operation kinds the host can hold or leave pending; anything else is not echoed. */
const OPERATION_KINDS = new Set(['upgrade', 'start-confirmation', 'revoke', 'rollback'])
/** Consent states and modes this projection knows; anything else reads as unknown. */
const CONSENT_STATES = new Set(['none', 'enabled', 'disabled', 'broken'])
const CONSENT_MODES = new Set(['team-v2'])
/** Capability states this projection knows. */
const CAPABILITY_STATES = new Set(['connected', 'proven', 'signature-only', 'missing', 'experimental', 'blocked', 'unproven', 'disabled'])
/** Supported workspace classifications. */
const WORKSPACE_KINDS = new Set(['none', 'git-only', 'p4-only', 'mixed'])
/** A host operation reference and a plain version token; paths and sentences fail it. */
const OPERATION_ID = /^[A-Za-z0-9._-]{1,80}$/
const VERSION_TOKEN = /^[0-9A-Za-z._+-]{1,40}$/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A boolean, or null when the value does not answer the question. */
function boolOrNull(value) {
  return typeof value === 'boolean' ? value : null
}

/**
 * One capability or gap code that is safe to echo in the new projection.
 *
 * Only known kebab-case codes are copied. A workspace qualification such as `workspaces:<name>` is
 * collapsed to the fixed `workspaces` code so a workspace name never reaches the summary; any other
 * free text (a path, a sentence, an error) becomes the fixed `unknown-capability` literal.
 */
function capabilityCodeOf(value) {
  const code = textOf(value)
  if (code === '') return ''
  if (code.startsWith('workspaces:')) return 'workspaces'
  if (CAPABILITY_CODE.test(code)) return code
  return 'unknown-capability'
}

/** Deduplicated safe capability/gap codes; unknown free text never survives. */
function capabilityCodesOf(value) {
  const codes = new Set()
  for (const item of (Array.isArray(value) ? value : [])) {
    const code = capabilityCodeOf(item)
    if (code !== '') codes.add(code)
  }
  return [...codes]
}

/** One capability item without its facts or free-text gap sentences. */
function capabilityOf(item) {
  if (!isPlainObject(item)) return null
  const id = textOf(item.id)
  if (!CAPABILITY_CODE.test(id)) return null
  const state = textOf(item.state)
  return { id, required: item.required === true, state: CAPABILITY_STATES.has(state) ? state : 'unknown' }
}

/** One gap reference: only the known code, never the free-text explanation. */
function gapOf(item) {
  if (!isPlainObject(item)) return null
  const id = capabilityCodeOf(item.id)
  return id === '' ? null : { id }
}

/** One held human operation without its scope path or any subject identity. */
function heldOperationOf(item) {
  if (!isPlainObject(item)) return null
  const id = textOf(item.id)
  const kind = textOf(item.kind)
  if (!OPERATION_ID.test(id) || !OPERATION_KINDS.has(kind)) return null
  return { id, kind, version: Number.isSafeInteger(item.version) ? item.version : null }
}

/** One pending operation of the answered scope: id/kind only, never problem text, stage or time. */
function pendingOperationOf(item) {
  if (!isPlainObject(item)) return null
  const id = textOf(item.id)
  const kind = textOf(item.kind)
  if (!OPERATION_ID.test(id) || !OPERATION_KINDS.has(kind)) return null
  return { id, kind }
}

/** Whether a pending operation belongs to the scope the host answered for. */
function pendingInScopeOf(item, scope) {
  if (!isPlainObject(item) || scope === null) return false
  const itemScope = isPlainObject(item.scope) ? item.scope : null
  return itemScope !== null
    && textOf(itemScope.moduleRef) === scope.moduleRef
    && Number.isSafeInteger(itemScope.planGeneration)
    && itemScope.planGeneration === scope.planGeneration
}

/**
 * The safe, session-free subset of one `host.diagnose()` report.
 *
 * Only structured, known-code facts are copied: the version token, formal-entry booleans and safe
 * capability codes, capability states, consent state/mode, held operation references (id/kind/
 * version), the workspace classification, current-scope pending operation references (id/kind) and
 * a few booleans. Every free-text field of the raw report (gap sentences, capability gaps, workspace
 * gaps, experimental reasons, host next steps, pending operation problem/stage/time) is dropped; so
 * are authorizations, approval subjects, root/session ids, relay records, capability facts, install
 * identity, module paths, workspace names/roots, restored directories and listener event names. The
 * global `pendingOperations` list is filtered to `report.scope`; when the report does not carry a
 * scope the list is emptied instead of guessing. A report whose `ok` is false is treated as no facts;
 * an already-sanitized facts object (no `ok` field) is accepted and its scoped pending list is kept.
 * @param report - raw `host.diagnose()` result, or an already-sanitized facts object
 * @returns the sanitized facts, or null when there is nothing trustworthy to project
 */
export function hostSummaryFactsOf(report) {
  if (!isPlainObject(report)) return null
  if (report.ok === false) return null
  const installation = isPlainObject(report.installation) ? report.installation : null
  const entry = isPlainObject(report.formalEntry) ? report.formalEntry : null
  const facts = isPlainObject(report.facts) ? report.facts : null
  const consent = isPlainObject(report.consent) ? report.consent : null
  const restore = isPlainObject(facts?.coldStartRestore)
    ? facts.coldStartRestore
    : (isPlainObject(report.coldStartRestore) ? report.coldStartRestore : null)
  const rawPending = Array.isArray(facts?.pendingOperations)
    ? facts.pendingOperations
    : (Array.isArray(report.pendingOperations) ? report.pendingOperations : [])
  const scopeRecord = isPlainObject(report.scope) ? report.scope : null
  const scope = scopeRecord !== null
    && textOf(scopeRecord.moduleRef) !== ''
    && Number.isSafeInteger(scopeRecord.planGeneration)
    ? { moduleRef: textOf(scopeRecord.moduleRef), planGeneration: scopeRecord.planGeneration }
    : null
  const alreadyScoped = facts?.pendingOperationsScoped === true || report.pendingOperationsScoped === true
  const pending = alreadyScoped
    ? rawPending
    : rawPending.filter((item) => pendingInScopeOf(item, scope))
  const listeners = isPlainObject(report.listeners) ? report.listeners : null
  const workspaceSummary = isPlainObject(report.workspaceSummary) ? report.workspaceSummary : null
  const capabilities = Array.isArray(report.capabilities) ? report.capabilities : []
  const experimental = Array.isArray(report.experimental) ? report.experimental : []
  const gaps = Array.isArray(report.gaps) ? report.gaps : []
  const held = Array.isArray(report.heldOperations) ? report.heldOperations : []
  const version = textOf(report.version) || textOf(installation?.version)
  const consentState = textOf(consent?.state)
  const consentMode = textOf(consent?.mode)
  const workspaceKind = textOf(workspaceSummary?.kind)
  return {
    version: VERSION_TOKEN.test(version) ? version : '',
    formalEntry: entry === null ? null : {
      connected: entry.connected === true,
      complete: entry.complete === true,
      missing: capabilityCodesOf(entry.missing),
      unproven: capabilityCodesOf(entry.unproven)
    },
    canRequestAuthorization: boolOrNull(report.canRequestAuthorization),
    canStartV2: boolOrNull(report.canStartV2),
    consent: consent === null ? null : {
      state: CONSENT_STATES.has(consentState) ? consentState : 'unknown',
      mode: CONSENT_MODES.has(consentMode) ? consentMode : null
    },
    heldOperations: held.map(heldOperationOf).filter((item) => item !== null),
    capabilities: capabilities.map(capabilityOf).filter((item) => item !== null),
    gaps: gaps.map(gapOf).filter((item) => item !== null),
    experimental: capabilityCodesOf(experimental.filter(isPlainObject).map((item) => item.id)).map((id) => ({ id })),
    // Optional summary of a mixed Git/P4 project from the workspace-area check. Only the pure
    // classification is copied; roots, digests and the free-text gap sentences stay with the host.
    workspaceSummary: workspaceSummary === null ? null : {
      kind: WORKSPACE_KINDS.has(workspaceKind) ? workspaceKind : 'unknown',
      hasP4: workspaceSummary.hasP4 === true,
      mixed: workspaceSummary.mixed === true,
      ok: workspaceSummary.ok === true
    },
    pendingOperations: pending.map(pendingOperationOf).filter((item) => item !== null),
    pendingOperationsScoped: true,
    coldStartRestore: restore === null ? null : {
      attempted: restore.attempted === true,
      ok: restore.ok === true
    },
    durableRecordReadable: boolOrNull(facts?.durableRecordReadable ?? report.durableRecordReadable),
    eventGroupMounted: boolOrNull(listeners?.mounted ?? report.eventGroupMounted)
  }
}

/** The Chinese label of one Slice status; an unknown value gets a fixed label, never raw text. */
function sliceStatusLabelOf(slice) {
  const raw = textOf(slice?.status)
  if (raw === '') return '状态未写'
  return SLICE_STATUS_TEXT[raw] ?? '状态未知'
}

/** One Chinese label for a delivery stage; an unknown value gets a fixed label, never raw text. */
function stageLabelOf(raw) {
  const stage = textOf(raw)
  if (stage === '') return ''
  return STAGE_TEXT[stage] ?? SLICE_STATUS_TEXT[stage] ?? '未知阶段'
}

/** The role name a person reads in a label; an unknown value is never echoed. */
function roleLabelOf(role) {
  const name = textOf(role)
  if (name === 'tasker') return 'Tasker'
  if (name === 'designer') return 'Designer'
  if (name === 'reviewer') return 'Reviewer'
  return '执行者'
}

/** One attempt as `A03（任务 T01，Tasker/实现）`, naming only fields already in this module's record. */
function attemptLabelOf(attempt) {
  const id = textOf(attempt?.attemptId) || '（无编号）'
  const parts = []
  const task = textOf(attempt?.taskId)
  if (task !== '') parts.push(`任务 ${task}`)
  const work = [roleLabelOf(attempt?.role), stageLabelOf(attempt?.stage)].filter((item) => item !== '').join('/')
  if (work !== '') parts.push(work)
  return parts.length === 0 ? id : `${id}（${parts.join('，')}）`
}

/** The Chinese label of a blocked reason; an unknown kind gets a fixed label, never raw text. */
function blockedReasonLabelOf(slice) {
  const kind = textOf(slice?.blockedReason?.kind)
  if (kind === '') return '原因未写'
  return BLOCKED_KIND_TEXT[kind] ?? '其他原因'
}

/** The protocol classification of a module from the existing collaboration rule. */
function protocolOf(collaboration) {
  const legacy = collaboration.legacy.length
  const v2 = collaboration.nativeTeam.length
  const broken = collaboration.broken.length
  const convergence = collaboration.legacy.filter((slice) => slice?.reviewFlow === 2).length
  const counts = { legacy: legacy - convergence, convergence, v2, broken }
  let state = 'none'
  if (legacy + v2 + broken > 0) {
    if (v2 > 0 && counts.legacy + counts.convergence + broken === 0) state = 'v2'
    else if (v2 > 0) state = 'mixed'
    else if (broken > 0 && counts.legacy + counts.convergence === 0) state = 'broken'
    else if (broken > 0) state = 'mixed'
    else state = 'legacy'
  }
  const label = state === 'v2'
    ? '新交付协议 V2'
    : (state === 'mixed'
      ? '混合（含新交付协议 V2 与旧流程或读不出来的记录）'
      : (state === 'broken'
        ? '交付记录读不出来（不按旧流程继续）'
        : (state === 'none' ? '还没有 Slice' : '旧流程/旧审查协议（不按 V2 签发、登记、启动、收件统计）')))
  return { state, label, counts }
}

/** The current-generation attempts of one V2 Slice, with unreadable entries named instead of dropped. */
function currentAttemptsOf(slice, generation, sliceId) {
  const pending = []
  const attempts = []
  const raw = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  for (const item of raw) {
    const label = isPlainObject(item) ? textOf(item.attemptId) || '（无编号）' : '（非对象）'
    if (!isPlainObject(item)) {
      pending.push('有一条尝试记录不是对象')
      continue
    }
    const gen = item.planGeneration
    if (gen !== undefined && gen !== null) {
      if (!Number.isInteger(gen)) {
        pending.push(`尝试 ${label} 的计划代次读不出来`)
        continue
      }
      if (gen !== generation) continue
    }
    const owner = textOf(item.sliceId)
    if (owner !== '' && owner !== sliceId) {
      pending.push(`尝试 ${label} 记的是别的片`)
      continue
    }
    attempts.push(item)
  }
  return { attempts, pending }
}

/** A Slice id only when it is one of this module's own ids; never an arbitrary string. */
function knownSliceIdOf(value, sliceIds) {
  const id = textOf(value)
  return id !== '' && sliceIds.has(id) ? id : null
}

/** The known Chinese label of the stage a suspension held, or '未写' (never raw stage text). */
function suspensionStageLabelOf(slice, suspension) {
  const held = isPlainObject(suspension?.held) ? suspension.held : {}
  const snapshot = isPlainObject(suspension?.snapshot) ? suspension.snapshot : {}
  const raw = textOf(held.stage) || textOf(snapshot.sliceStatus) || textOf(slice?.status)
  if (raw === '') return '未写'
  return stageLabelOf(raw)
}

/** One Slice's suspension facts, structured for the projection and never inferred from status. */
function suspensionInfoOf(slice, sliceIds) {
  const state = sliceSuspensionStateOf(slice)
  const interrupting = interruptionStateOf(slice) !== null
  if (state === 'none') return { state, interrupting, info: null }
  const suspension = isPlainObject(slice?.suspension) ? slice.suspension : {}
  const stopStateRaw = textOf(suspension.stop?.state)
  const stopState = ['stopped', 'blocked', 'unknown'].includes(stopStateRaw) ? stopStateRaw : 'unknown'
  const heldStage = suspensionStageLabelOf(slice, suspension)
  return {
    state,
    interrupting,
    info: {
      state,
      interruptId: knownSliceIdOf(suspension.interruptId, sliceIds),
      heldStage: heldStage === '未写' ? null : heldStage,
      stopState,
      hasConflict: isPlainObject(suspension.conflict),
      hasRecordedProblem: textOf(suspension.problem) !== ''
    }
  }
}

/**
 * The new projection's own suspension lines, derived from known states, slice ids and whether the
 * record still needs checking. This deliberately does not reuse the old authorized suspension or
 * readiness text: raw problem/stop/conflict sentences, area roots, baselines, timestamps, history
 * outcomes and unknown stages never enter the read-only summary.
 * @param doc - module document
 * @returns generated Chinese lines
 */
function suspensionSummaryLinesOf(doc) {
  const slices = (Array.isArray(doc?.slices) ? doc.slices : []).filter(isPlainObject)
  const byId = new Map(slices.map((slice) => [textOf(slice.id), slice]))
  const sliceIds = new Set([...byId.keys()].filter((id) => id !== ''))
  const lines = []
  for (const slice of slices) {
    const state = sliceSuspensionStateOf(slice)
    if (state === 'none') continue
    const id = textOf(slice.id) || '（未编号片）'
    if (state === 'invalid') {
      lines.push(`${id} 挂起状态待核（记录读不出来）；不当作已停止或已让位。`)
      continue
    }
    const suspension = isPlainObject(slice.suspension) ? slice.suspension : {}
    const target = knownSliceIdOf(suspension.interruptId, sliceIds) ?? '未写让位对象'
    const stage = suspensionStageLabelOf(slice, suspension)
    if (state === 'stopping') {
      const stopState = textOf(suspension.stop?.state)
      const stopLabel = stopState === 'stopped' ? '停写已证实，让位条件待核' : '停写待核'
      lines.push(`${id} 挂起中（${stopLabel}）：原阶段 ${stage}，计划让位给 ${target}；`
        + '停写、独立区和现场证据未核齐前不当作已让位。')
      continue
    }
    const missing = []
    if (textOf(suspension.stop?.state) !== 'stopped') missing.push('停写未证实')
    if (textOf(suspension.stoppedAt) === '') missing.push('停写时间未写')
    if (!isPlainObject(suspension.writeArea) || textOf(suspension.writeArea.areaRoot) === '') missing.push('独立写区未写')
    const targetSlice = byId.get(textOf(suspension.interruptId))
    const interruption = isPlainObject(targetSlice?.interruption) ? targetSlice.interruption : null
    const linked = interruption !== null
      && textOf(interruption.suspensionId) === textOf(suspension.id)
      && textOf(interruption.suspendedSliceId) === id
      && textOf(interruption.status) === 'active'
    if (!linked) missing.push('让位对象的插队记录未写')
    if (missing.length > 0) {
      lines.push(`${id} 挂起状态待核（${missing.join('、')}）：原阶段 ${stage}，让位对象 ${target}；`
        + '先核对 module.json，不按已让位处理。')
    } else {
      lines.push(`${id} 已挂起：原阶段 ${stage}，让位给 ${target}；`
        + '恢复前重核权限、依赖、范围和现场，有冲突保留原件并拒绝，不自动恢复。')
    }
    if (isPlainObject(suspension.conflict)) {
      lines.push(`${id} 曾有一次恢复被拒，原件和现场保留；处理后重新核对恢复条件。`)
    }
  }
  for (const slice of slices) {
    if (interruptionStateOf(slice) === null) continue
    const id = textOf(slice.id) || '（未编号片）'
    const interruption = isPlainObject(slice.interruption) ? slice.interruption : null
    if (interruption === null) {
      lines.push(`${id} 的插队记录待核；不按独立写区已放行处理。`)
      continue
    }
    const suspendedId = knownSliceIdOf(interruption.suspendedSliceId, sliceIds)
    const suspended = suspendedId === null ? undefined : byId.get(suspendedId)
    const linked = suspended !== undefined
      && isPlainObject(suspended.suspension)
      && textOf(suspended.suspension.id) === textOf(interruption.suspensionId)
      && sliceSuspensionStateOf(suspended) === 'suspended'
    if (textOf(interruption.status) !== 'active' || !linked || textOf(interruption.areaRoot) === '') {
      lines.push(`${id} 的插队记录待核；不按独立写区已放行处理。`)
      continue
    }
    lines.push(`${id} 是插队片：承接 ${suspendedId} 的让位，只在已确认的独立写区按写区门推进；`
      + '恢复时移除这段插队记录。')
  }
  return lines
}

/** Whether a V2 Slice has an explicit task-book issuance record, and which one. */
function issuedOf(slice, attempts) {
  const formal = formalBuiltinSelectionOf(slice)
  if (formal !== null) {
    return {
      issued: true,
      issuedKind: 'formal-builtin',
      issuedLabel: '已签发（正式内置任务书）'
    }
  }
  const reissue = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  if (reissue !== null && textOf(reissue.taskBookPath) !== '') {
    return { issued: true, issuedKind: 'reissue', issuedLabel: '已签发（重签任务书）' }
  }
  if (attempts.some((attempt) => textOf(attempt.taskBookPath) !== '' || textOf(attempt.taskBookSha12) !== '')) {
    return { issued: true, issuedKind: 'attempt-book', issuedLabel: '已签发（随尝试登记的任务书）' }
  }
  return { issued: false, issuedKind: 'none', issuedLabel: '未见签发记录' }
}

/** An ISO-like timestamp copied from a record, or '' when the value is anything else. */
function stampOf(value) {
  const stamp = textOf(value)
  return /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+-]+Z?$/.test(stamp) ? stamp : ''
}

/** The lifecycle of one V2 Slice: registered, trusted start and received, read from its records alone. */
function lifecycleOf(slice, attempts, basePending) {
  const registered = []
  const started = []
  const received = []
  const closed = []
  const pendingVerification = [...basePending]
  for (const attempt of attempts) {
    const id = textOf(attempt.attemptId)
    const status = textOf(attempt.status)
    const label = id || '（无编号）'
    const knownStatus = KNOWN_ATTEMPT_STATUSES.has(status) ? status : 'unreadable'
    const rawRole = textOf(attempt.role)
    const rawStage = textOf(attempt.stage)
    const base = {
      attemptId: id, taskId: textOf(attempt.taskId),
      role: ['tasker', 'designer', 'reviewer'].includes(rawRole) ? rawRole : '',
      stage: STAGE_TEXT[rawStage] !== undefined || SLICE_STATUS_TEXT[rawStage] !== undefined ? rawStage : '',
      status: knownStatus
    }
    if (id === '') pendingVerification.push('有一条尝试缺编号')
    if (!KNOWN_ATTEMPT_STATUSES.has(status)) {
      pendingVerification.push(`尝试 ${label} 的状态读不出来（未写或无法识别）`)
      registered.push({ ...base, state: 'unreadable' })
      continue
    }
    if (CLOSED_ATTEMPT_STATUSES.has(status)) {
      closed.push({ ...base })
      registered.push({ ...base, state: 'closed' })
      continue
    }
    const start = trustedStartOf(attempt)
    if (status === 'received') {
      registered.push({ ...base, state: 'received' })
      received.push({
        attemptId: id, taskId: base.taskId, role: base.role, stage: base.stage,
        at: stampOf(attempt.receivedAt) || stampOf(attempt.result?.at)
      })
      if (start !== null) {
        started.push({
          attemptId: id, taskId: base.taskId, role: base.role, stage: base.stage, at: stampOf(start.observedAt)
        })
      }
      if (!isPlainObject(attempt.result) || textOf(attempt.result.path) === '') {
        pendingVerification.push(`已收尝试 ${label} 缺少原件路径`)
      }
      continue
    }
    registered.push({ ...base, state: start !== null ? 'started' : 'pending' })
    if (start !== null) {
      started.push({
        attemptId: id, taskId: base.taskId, role: base.role, stage: base.stage, at: stampOf(start.observedAt)
      })
    } else if (status === 'running') {
      pendingVerification.push(`尝试 ${label} 记为在途，但没有可信的启动记录`)
    } else if (status === 'reserved') {
      pendingVerification.push(`尝试 ${label} 已登记，启动待核实`)
    } else if (status === 'unknown') {
      pendingVerification.push(`尝试 ${label} 启动情况不明`)
    }
  }
  return { registered, started, received, closed, pendingVerification }
}

/** The next read-only step one Slice's own record supports; empty for old-flow Slices. */
function nextStepOfSlice({
  protocol, problem, suspensionState, interrupting, status, blockedReason, issued, attempts, lifecycle, openTasks
}) {
  if (problem !== '') return '先核对 module.json 里的交付记录；不按旧流程继续，也不当作已放行。'
  if (suspensionState !== 'none') {
    return '按挂起与恢复提示核对停写、独立区和现场；恢复条件未核实前不派发、不写入、不当作已让位。'
  }
  if (interrupting) return '插队片：只在已确认的独立写区按隔离与写区门推进；原片恢复前交还写权。'
  if (status === 'blocked') return `等你决定（${blockedReason}）或 resolve；在此之前不继续派发或写入。`
  if (protocol !== 'v2') return ''
  const steps = []
  if (attempts.length === 0) {
    steps.push(issued
      ? '任务书已签发，但还没有登记交付尝试：按原步骤用 delivery-attempt（op=register）登记；未登记不算已启动'
      : '还没有签发或登记交付尝试：按原步骤取得当前任务书并登记；这里只读，不授权')
  }
  const pendingStart = lifecycle.registered.filter((item) => item.state === 'pending')
  const activeStarted = lifecycle.registered.filter((item) => item.state === 'started')
  if (pendingStart.length > 0) {
    steps.push('有已登记但启动待核实的尝试：保留占用，先按原记录核对或 reconcile，不要重复派发')
  }
  if (activeStarted.length > 0) {
    steps.push('有已证实启动的在途尝试：不要重复派发；等收件或核实停写')
  }
  if (lifecycle.received.length > 0) {
    steps.push('已收件：按原流程继续检查、审查或整合；已收不等于验收，多路支线先由独立整合者整合')
  }
  if (attempts.length > 0 && lifecycle.registered.length === 0) {
    steps.push('交付尝试记录读不出来：先核对 module.json，不要重复派发')
  }
  if (pendingStart.length === 0 && activeStarted.length === 0 && lifecycle.received.length === 0) {
    if (openTasks.length > 0) {
      steps.push('任务还开着但没有在途尝试：可先只读准备；重新登记或派发按原步骤，不等于已放行')
    } else if (lifecycle.closed.length > 0) {
      steps.push('当前没有在途尝试：旧尝试只作历史；按原步骤重新登记或派发')
    }
  }
  if (steps.length === 0) return '按当前阶段继续；交付动作仍按原步骤与授权。'
  return `${steps.join('；')}。`
}

/** A failed, still read-only summary shape: fixed text, no raw error, no paths, grants nothing. */
function failedSummaryOf() {
  return {
    readOnly: true,
    failed: true,
    module: { name: '', title: '', revision: null, planGeneration: null, closed: false },
    protocol: { state: 'unknown', label: '协议读不出来', counts: { legacy: 0, convergence: 0, v2: 0, broken: 0 } },
    authorization: {
      provided: false, state: 'unknown', canRequestAuthorization: null, canStartV2: null,
      consent: null, heldOperations: [], missingCapabilities: [], unprovenCapabilities: [],
      capabilityGaps: [], pendingOperations: [], nextSteps: []
    },
    lifecycle: { issued: [], registered: [], started: [], received: [], pendingVerification: [] },
    slices: [],
    suspension: { active: false, lines: [], slices: [] },
    nextSteps: [],
    gaps: [],
    readiness: null,
    text: '模块进度（只读摘要）：这次没能从模块记录生成；按上面的状态逐项核对，不要据此当作已放行。'
  }
}

/**
 * Fixed next steps for the authorization section, derived only from known codes and booleans.
 * Never copies the host's free-text `nextSteps`, gap sentences or error strings.
 */
function authorizationNextStepsOf(hostFacts, missingCapabilities, unprovenCapabilities, workspaceBlocksStart, workspaceSummary) {
  if (hostFacts === null) return []
  const steps = []
  const targets = [...missingCapabilities, ...unprovenCapabilities]
  if (targets.length > 0) steps.push(`先按宿主诊断补齐能力或授权：${targets.join('、')}`)
  if (workspaceBlocksStart) {
    steps.push(workspaceSummary?.hasP4 === true || workspaceSummary?.mixed === true
      ? '含 P4 的项目还缺逐区静态资格：不按纯 Git 放行，补齐受信端口、锚点与预登记 CL 并重新核对后再继续'
      : '项目工作区未通过逐区静态资格核验：先补齐资格并重新核对')
  }
  if (hostFacts.coldStartRestore !== null && hostFacts.coldStartRestore.attempted === true
    && hostFacts.coldStartRestore.ok !== true) {
    steps.push('冷启动恢复没有完成：先按原操作和持久记录核对现场，不要重新批准，也不要盲目补发')
  }
  if (hostFacts.durableRecordReadable === false) {
    steps.push('持久记录读不到：先核对记录，不能假定没有授权或没有在途操作')
  }
  if ((hostFacts.pendingOperations ?? []).length > 0) {
    steps.push('还有未结清的操作：先按原操作编号核对或续办，不要换编号重发')
  }
  if (steps.length === 0 && hostFacts.canStartV2 !== true) {
    steps.push('宿主诊断显示还不能开工：先看授权与能力缺口')
  }
  return steps
}

/** Build the read-only summary; kept separate so the exported function can guarantee a non-throwing read. */
function buildSummary(module, options) {
  const doc = isPlainObject(module) ? module : {}
  const slices = (Array.isArray(doc.slices) ? doc.slices : []).filter(isPlainObject)
  const generation = Number.isInteger(doc.planGeneration) ? doc.planGeneration : 1
  const collaboration = collaborationPlanOf(doc)
  const protocol = protocolOf(collaboration)
  const suspensionLines = suspensionSummaryLinesOf(doc)
  const suspensionStates = []
  let hasSuspension = suspensionLines.length > 0
  const sliceIds = new Set(slices.map((slice) => textOf(slice.id)).filter((id) => id !== ''))
  for (const slice of slices) {
    const state = sliceSuspensionStateOf(slice)
    const interrupting = interruptionStateOf(slice) !== null
    if (state !== 'none' || interrupting) {
      hasSuspension = true
      suspensionStates.push({ sliceId: textOf(slice.id), state, interrupting })
    }
  }
  const hasDeliveryMarker = slices.some((slice) => Object.hasOwn(slice, 'deliveryV2'))
  const hostFacts = options.hostFacts !== undefined && options.hostFacts !== null
    ? hostSummaryFactsOf(options.hostFacts)
    : (options.hostReport !== undefined && options.hostReport !== null
      ? hostSummaryFactsOf(options.hostReport)
      : null)

  const missingCapabilities = hostFacts?.formalEntry?.missing ?? []
  const unprovenCapabilities = hostFacts?.formalEntry?.unproven ?? []
  const capabilityGaps = hostFacts?.gaps ?? []
  const workspaceSummary = hostFacts?.workspaceSummary ?? null
  const workspaceBlocksStart = workspaceSummary !== null && workspaceSummary.ok !== true
  const pendingOperations = hostFacts?.pendingOperations ?? []
  const authorizationSteps = authorizationNextStepsOf(
    hostFacts, missingCapabilities, unprovenCapabilities, workspaceBlocksStart, workspaceSummary
  )
  const authorization = {
    provided: hostFacts !== null,
    state: hostFacts === null
      ? 'unknown'
      : (hostFacts.canStartV2 === true && !workspaceBlocksStart ? 'ready' : (hostFacts.canStartV2 === false || workspaceBlocksStart ? 'blocked' : 'unknown')),
    canRequestAuthorization: hostFacts?.canRequestAuthorization ?? null,
    canStartV2: hostFacts?.canStartV2 ?? null,
    consent: hostFacts?.consent === null || hostFacts?.consent === undefined
      ? null
      : { state: hostFacts.consent.state, mode: hostFacts.consent.mode },
    heldOperations: hostFacts?.heldOperations ?? [],
    missingCapabilities,
    unprovenCapabilities,
    capabilityGaps,
    workspaceSummary,
    pendingOperations,
    nextSteps: authorizationSteps
  }

  const brokenById = new Map(collaboration.broken.map((entry) => [textOf(entry.sliceId), entry.problem]))
  const sliceSummaries = []
  const gapSet = new Set()
  if (hostFacts === null) gapSet.add('未提供宿主诊断：能力与授权缺口未核对')
  for (const line of missingCapabilities) gapSet.add(`缺少必需能力：${line}`)
  for (const line of unprovenCapabilities) gapSet.add(`能力只有签名、还没有事实：${line}`)
  for (const gap of capabilityGaps) gapSet.add(`能力缺口：${gap.id}`)
  if (workspaceBlocksStart) gapSet.add('项目工作区未通过逐区静态资格核验')
  if (hostFacts !== null && hostFacts.coldStartRestore?.attempted === true && hostFacts.coldStartRestore.ok !== true) {
    gapSet.add('冷启动恢复没有完成：先按原操作和持久记录核对现场')
  }
  if (hostFacts?.durableRecordReadable === false) gapSet.add('持久记录读不到：不能假定没有授权或没有在途操作')
  if (pendingOperations.length > 0) gapSet.add('还有未结清的操作：先按原操作编号核对或续办，不要换编号重发')

  for (const slice of slices) {
    const id = textOf(slice.id) || '（未编号片）'
    const title = textOf(slice.title)
    const status = textOf(slice.status)
    const statusLabel = sliceStatusLabelOf(slice)
    const suspension = suspensionInfoOf(slice, sliceIds)
    const isBroken = brokenById.has(textOf(slice.id))
    const side = isBroken ? 'broken' : (isTeamDelivery(slice) ? 'v2' : (slice?.reviewFlow === 2 ? 'convergence' : 'legacy'))
    const brokenProblem = isBroken ? '交付记录读不出来' : ''
    if (isBroken) gapSet.add(`${id} 交付记录读不出来`)
    if (side !== 'v2') {
      sliceSummaries.push({
        id, title, status, statusLabel, protocol: side,
        problem: brokenProblem,
        suspension: suspension.info,
        interrupting: suspension.interrupting,
        issued: false,
        issuedKind: 'none',
        issuedLabel: '',
        registered: [],
        started: [],
        received: [],
        closed: [],
        pendingVerification: [],
        openTasks: [],
        nextStep: nextStepOfSlice({
          protocol: side, problem: brokenProblem,
          suspensionState: suspension.state, interrupting: suspension.interrupting, status,
          blockedReason: blockedReasonLabelOf(slice),
          issued: false, attempts: [], lifecycle: { registered: [], started: [], received: [], closed: [] }, openTasks: []
        })
      })
      continue
    }
    const problem = deliveryProblemOf(slice)
    if (problem !== null) {
      sliceSummaries.push({
        id, title, status, statusLabel, protocol: 'broken', problem: '交付记录读不出来',
        suspension: suspension.info, interrupting: suspension.interrupting,
        issued: false, issuedKind: 'none', issuedLabel: '签发情况未知（记录读不出来）',
        registered: [], started: [], received: [], closed: [], pendingVerification: [],
        openTasks: [],
        nextStep: nextStepOfSlice({
          protocol: 'broken', problem: '交付记录读不出来', suspensionState: suspension.state, interrupting: suspension.interrupting,
          status, blockedReason: blockedReasonLabelOf(slice),
          issued: false, attempts: [], lifecycle: { registered: [], started: [], received: [], closed: [] }, openTasks: []
        })
      })
      continue
    }
    const current = currentAttemptsOf(slice, generation, id)
    const lifecycle = lifecycleOf(slice, current.attempts, current.pending)
    const issued = issuedOf(slice, current.attempts)
    const rawTasks = Array.isArray(slice.deliveryV2.tasks) ? slice.deliveryV2.tasks : []
    const openTasks = rawTasks.filter((task) => isPlainObject(task) && textOf(task.status) === 'open')
      .map((task) => {
        const rawRole = textOf(task.role)
        const rawStage = textOf(task.stage)
        return {
          taskId: textOf(task.taskId),
          role: ['tasker', 'designer', 'reviewer'].includes(rawRole) ? rawRole : '',
          stage: STAGE_TEXT[rawStage] !== undefined || SLICE_STATUS_TEXT[rawStage] !== undefined ? rawStage : ''
        }
      })
    const nextStep = nextStepOfSlice({
      protocol: 'v2', problem: '', suspensionState: suspension.state, interrupting: suspension.interrupting,
      status, blockedReason: blockedReasonLabelOf(slice),
      issued: issued.issued, attempts: current.attempts, lifecycle, openTasks
    })
    sliceSummaries.push({
      id, title, status, statusLabel, protocol: 'v2', problem: '',
      suspension: suspension.info,
      interrupting: suspension.interrupting,
      issued: issued.issued,
      issuedKind: issued.issuedKind,
      issuedLabel: issued.issuedLabel,
      registered: lifecycle.registered,
      started: lifecycle.started,
      received: lifecycle.received,
      closed: lifecycle.closed,
      pendingVerification: lifecycle.pendingVerification,
      openTasks,
      nextStep
    })
  }

  const lifecycle = {
    issued: sliceSummaries
      .filter((slice) => slice.issued)
      .map((slice) => ({ sliceId: slice.id, kind: slice.issuedKind, label: slice.issuedLabel })),
    registered: sliceSummaries.flatMap((slice) => slice.registered.map((item) => ({ sliceId: slice.id, ...item }))),
    started: sliceSummaries.flatMap((slice) => slice.started.map((item) => ({ sliceId: slice.id, ...item }))),
    received: sliceSummaries.flatMap((slice) => slice.received.map((item) => ({ sliceId: slice.id, ...item }))),
    pendingVerification: sliceSummaries.flatMap((slice) => slice.pendingVerification.map((line) => `${slice.id}：${line}`))
  }

  const nextSteps = []
  const stepSeen = new Set()
  const addStep = (line) => {
    // Each step is stored without a trailing full stop so the text block adds exactly one at the end.
    const normalized = textOf(line).replace(/。+$/u, '')
    if (normalized === '' || stepSeen.has(normalized)) return
    stepSeen.add(normalized)
    nextSteps.push(normalized)
  }
  for (const step of authorizationSteps) addStep(step)
  if (hasSuspension) addStep('先按挂起与恢复提示核对停写、独立区和现场；未核实前不派发、不写入')
  for (const slice of sliceSummaries) {
    if (slice.nextStep !== '') addStep(`${slice.id}：${slice.nextStep}`)
  }

  const summary = {
    readOnly: true,
    module: {
      name: textOf(doc.module),
      title: textOf(doc.title),
      revision: Number.isSafeInteger(doc.revision) ? doc.revision : null,
      planGeneration: Number.isSafeInteger(doc.planGeneration) ? doc.planGeneration : null,
      closed: textOf(doc.closedAt) !== '' || doc.closed === true
    },
    protocol,
    authorization,
    lifecycle,
    slices: sliceSummaries,
    suspension: { active: hasSuspension, lines: suspensionLines, slices: suspensionStates },
    nextSteps,
    gaps: [...gapSet],
    readiness: null
  }
  const wantText = hasDeliveryMarker || hasSuspension
  summary.text = wantText ? summaryTextOf(summary) : null
  return summary
}

/** One held operation as `start-confirmation（版本 2）`. */
function heldOperationTextOf(item) {
  const kind = textOf(item?.kind) || '操作'
  return item?.version === null || item?.version === undefined ? kind : `${kind}（版本 ${item.version}）`
}

/** The Chinese read-only block `status` appends. It never carries a session id or session content. */
function summaryTextOf(summary) {
  const lines = ['模块进度（只读摘要）：']
  const counts = summary.protocol.counts
  lines.push(`- 协议：${summary.protocol.label}（旧流程 ${counts.legacy}、旧审查协议 ${counts.convergence}、新交付协议 V2 ${counts.v2}、读不出来 ${counts.broken}）。`)
  const auth = summary.authorization
  if (!auth.provided) {
    lines.push('- 授权与能力：本次未提供宿主诊断，能力与授权缺口未核对；若 status 带宿主诊断，以那一段为准。')
  } else if (auth.state === 'ready') {
    const extras = []
    if (auth.consent !== null) extras.push(`项目试用 ${auth.consent.state}`)
    extras.push(auth.heldOperations.length === 0
      ? '还没有已持有的人工操作'
      : `已持有操作 ${auth.heldOperations.map(heldOperationTextOf).join('、')}`)
    lines.push(`- 授权与能力：宿主诊断显示可以开工（${extras.join('；')}）；这里仍不给出写入或派发许可。`)
  } else {
    const parts = []
    if (auth.missingCapabilities.length > 0) parts.push(`缺 ${auth.missingCapabilities.join('、')}`)
    if (auth.unprovenCapabilities.length > 0) parts.push(`只有签名 ${auth.unprovenCapabilities.join('、')}`)
    if (auth.consent !== null) parts.push(`项目试用 ${auth.consent.state}`)
    if (auth.heldOperations.length > 0) parts.push(`已持有操作 ${auth.heldOperations.map(heldOperationTextOf).join('、')}`)
    if ((auth.pendingOperations ?? []).length > 0) parts.push(`未结清操作 ${auth.pendingOperations.map((item) => item.id).join('、')}`)
    for (const gap of auth.capabilityGaps.slice(0, 8)) parts.push(`缺口 ${gap.id}`)
    if (auth.state === 'unknown') parts.push('宿主诊断没有回答能否开工')
    lines.push(`- 授权与能力：还不能开工${parts.length === 0 ? '' : `（${parts.join('；')}）`}；这里不给出写入或派发许可。`)
  }
  if (auth.workspaceSummary !== null) {
    const ws = auth.workspaceSummary
    const kindLabel = ws.kind === 'mixed'
      ? '混合项目（Git + P4 逐区核验）'
      : (ws.kind === 'p4-only' ? 'P4 项目（逐区核验）' : (ws.kind === 'git-only' ? '纯 Git 项目' : (ws.kind || '工作区类型未写')))
    lines.push(`- 工作区：${kindLabel}；${ws.ok ? '静态资格未报缺口' : '静态资格未通过，不按纯 Git 放行'}。`)
  }
  for (const slice of summary.slices) {
    if (slice.protocol === 'legacy' || slice.protocol === 'convergence') {
      if (slice.suspension === null && !slice.interrupting) continue
      const state = slice.suspension !== null ? '挂起中' : '插队片'
      lines.push(`- ${slice.id} ${slice.statusLabel}：${state}（旧流程/旧审查协议，不按 V2 生命周期统计）。`)
      continue
    }
    const parts = []
    if (slice.protocol === 'broken') parts.push('交付记录读不出来')
    else parts.push('新交付协议 V2')
    parts.push(slice.issuedLabel)
    parts.push(slice.registered.length > 0
      ? `已登记 ${slice.registered.map(attemptLabelOf).join('、')}`
      : '未登记尝试')
    if (slice.started.length > 0) parts.push(`已启动 ${slice.started.map((item) => item.attemptId).join('、')}`)
    if (slice.received.length > 0) parts.push(`已收件 ${slice.received.map((item) => item.attemptId).join('、')}`)
    if (slice.protocol === 'v2' && slice.started.length === 0 && slice.received.length === 0) parts.push('未启动')
    if (slice.suspension !== null) parts.push(`挂起状态 ${slice.suspension.state}`)
    if (slice.interrupting) parts.push('插队片')
    lines.push(`- ${slice.id} ${slice.statusLabel}：${parts.join('；')}。`)
  }
  for (const line of summary.suspension.lines) lines.push(`- ${line}`)
  if (summary.nextSteps.length > 0) lines.push(`- 下一步：${summary.nextSteps.join('；')}。`)
  lines.push('只读边界：本摘要只从模块记录和已提供的宿主诊断生成；不派发、不登记、不写入、不唤醒会话，也不读取会话内容。')
  return lines.join('\n')
}

/**
 * Pure read-only progress summary of one module document.
 *
 * The summary is synchronous, never throws and never reads anything beyond the arguments it is
 * given. It contains no session ids, root ids, approval subjects, relay bodies, message text or
 * original paths. `options.hostFacts` (already sanitized) or `options.hostReport` (sanitized here
 * through `hostSummaryFactsOf`) fills the capability/authorization section; without either the
 * section says the gap is unchecked instead of assuming readiness. The new projection never reuses
 * the old authorized suspension/readiness text and never carries a raw error, a free-text gap,
 * a workspace path or another scope's pending operation.
 * @param module - module document read from `module.json`
 * @param options - `{ hostFacts?, hostReport? }`
 * @returns the structured summary with its Chinese `text` block (`text` is null for old-only modules)
 */
export function moduleProgressSummaryOf(module, options = {}) {
  try {
    return buildSummary(module, isPlainObject(options) ? options : {})
  } catch {
    return failedSummaryOf()
  }
}

/**
 * The `status` entry for the read-only progress block.
 *
 * It reads the module record and, when the host diagnostic is supplied on the action context, folds
 * its sanitized capability/authorization facts into the summary. It appends nothing for a module
 * that has neither a V2 delivery record nor a suspension record, so old-flow status output stays
 * exactly as it was. This function never throws.
 * @param module - module document read by the status action
 * @param context - action context; only `hostReport` / `hostSummaryFacts` are read
 * @returns `{ text, summary }`; `text` is null when there is nothing to append
 */
export function deliveryProgressOf(module, context = {}) {
  try {
    const ctx = isPlainObject(context) ? context : {}
    const options = {}
    if (ctx.hostSummaryFacts !== undefined && ctx.hostSummaryFacts !== null) options.hostFacts = ctx.hostSummaryFacts
    else if (ctx.hostReport !== undefined && ctx.hostReport !== null) options.hostReport = ctx.hostReport
    const summary = moduleProgressSummaryOf(module, options)
    return { text: summary.text, summary }
  } catch {
    return {
      failed: true,
      text: '模块进度（只读摘要）：这次没能从模块记录生成；按上面的状态逐项核对，不要据此当作已放行。',
      summary: null
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Workspace module grouping projection (option C data side only; the host still owns the list).
 * ---------------------------------------------------------------------------------------------- */

/** One session entry of the host snapshot, reduced to the five facts grouping may look at. */
function sessionEntryOf(raw, workspaceId) {
  if (typeof raw === 'string') {
    const sessionId = textOf(raw)
    if (sessionId === '') return null
    return { sessionId, workspaceId, nativeMember: true, visible: true, archived: false, permission: 'allowed' }
  }
  if (!isPlainObject(raw)) return null
  const sessionId = textOf(raw.sessionId ?? raw.id)
  if (sessionId === '') return null
  const permissionRaw = textOf(raw.permission).toLowerCase()
  const denied = raw.allowed === false || PERMISSION_DENIED.has(permissionRaw)
  return {
    sessionId,
    workspaceId,
    nativeMember: raw.nativeMember !== false && raw.member !== false,
    visible: raw.visible !== false && raw.hidden !== true,
    archived: raw.archived === true,
    permission: denied ? 'denied' : 'allowed'
  }
}

/** Normalize the host-filtered workspace/session snapshot; order is preserved. */
function snapshotOf(input) {
  const workspaces = []
  const sessionIndex = new Map()
  const duplicates = new Set()
  const list = Array.isArray(input?.workspaces) ? input.workspaces : []
  for (const raw of list) {
    if (!isPlainObject(raw)) continue
    const workspaceId = textOf(raw.workspaceId ?? raw.id ?? raw.workspace)
    if (workspaceId === '' || workspaces.some((item) => item.workspaceId === workspaceId)) continue
    const rawSessions = Array.isArray(raw.sessions)
      ? raw.sessions
      : (Array.isArray(raw.sessionIds) ? raw.sessionIds : [])
    const sessions = []
    for (const item of rawSessions) {
      const entry = sessionEntryOf(item, workspaceId)
      if (entry === null) continue
      if (sessionIndex.has(entry.sessionId)) duplicates.add(entry.sessionId)
      else sessionIndex.set(entry.sessionId, entry)
      sessions.push(entry)
    }
    workspaces.push({ workspaceId, sessions })
  }
  return { workspaces, sessionIndex, duplicates }
}

/** Normalize existing group claims: `{ [sessionId]: moduleKey }` or `[{ sessionId, moduleKey }]`. */
function claimsOf(value) {
  const map = new Map()
  if (isPlainObject(value)) {
    for (const [sessionId, owner] of Object.entries(value)) {
      const id = textOf(sessionId)
      const moduleKey = textOf(owner)
      if (id !== '' && moduleKey !== '') map.set(id, moduleKey)
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (!isPlainObject(item)) continue
      const id = textOf(item.sessionId)
      const moduleKey = textOf(item.moduleKey ?? item.claimedBy)
      if (id !== '' && moduleKey !== '') map.set(id, moduleKey)
    }
  }
  return map
}

/** Whether a session entry would appear as a visible native row of its workspace. */
function nativeRowVisibleOf(entry) {
  return entry !== undefined && entry.permission !== 'denied' && entry.visible !== false && entry.nativeMember !== false
}

/** Compare two module keys deterministically, independent of locale or progress. */
function compareKeys(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Build the empty result shape for a missing or unreadable snapshot. */
function emptyGroups() {
  return {
    readOnly: true, workspaces: [], foldedSessionIds: [], keptNativeSessionIds: [],
    refusedContributions: [], createdSessionIds: []
  }
}

/**
 * Pure grouping projection for the host-owned workspace list (option C data side).
 *
 * The host supplies the trusted module bindings (`contributions`) and its already permission-filtered
 * workspace/session snapshot. This function decides which existing sessions fold under one module
 * parent row and which native rows stay untouched. It never creates a session, never reads session
 * content, never infers a binding from a title, a directory or `retainedBy`, and never writes order.
 *
 * A module is grouped only when all of these hold: it is explicitly upgraded (`upgraded: true` with
 * a non-empty `upgradeRecordId`), its technical session is bound, every bound session is a visible,
 * unarchived, native member of the module's workspace in the snapshot, the session is not claimed by
 * another module or shared with another contribution, and the module is neither closed nor revoked.
 * Otherwise the module produces no group and no native row of it is swallowed. An empty
 * `executionSessionId` means "not started": the group shows a not-started entry and creates no
 * session. When any bound session is not yet started, only the technical session is folded.
 *
 * Group order is `order` then `moduleKey`; folded sessions are always technical then execution.
 * Progress, status, timestamps or input order never reorder a group.
 * @param input - `{ contributions, workspaces, claimedBy? }`
 * @returns `{ readOnly, workspaces, foldedSessionIds, keptNativeSessionIds, refusedContributions, createdSessionIds }`
 */
export function workspaceModuleGroupsOf(input) {
  try {
    return buildGroups(isPlainObject(input) ? input : {})
  } catch {
    return emptyGroups()
  }
}

/** Build the grouping result; the exported entry catches so a malformed input can never throw. */
function buildGroups(input) {
  const snapshot = snapshotOf(input)
  const claims = claimsOf(input?.claimedBy)
  const rawContributions = Array.isArray(input?.contributions) ? input.contributions : []
  const refusals = []
  const contributions = []

  for (const raw of rawContributions) {
    if (!isPlainObject(raw)) {
      refusals.push({ moduleKey: '', workspaceId: '', code: 'invalid-contribution', reason: '贡献记录不是对象，不分组' })
      continue
    }
    const moduleKey = textOf(raw.moduleKey ?? raw.key)
    const workspaceId = textOf(raw.workspaceId ?? raw.workspace)
    const displayName = textOf(raw.displayName) || moduleKey || '（未命名模块）'
    const orderRaw = raw.order
    const order = typeof orderRaw === 'number' && Number.isFinite(orderRaw) ? orderRaw : Number.MAX_SAFE_INTEGER
    contributions.push({
      moduleKey,
      workspaceId,
      displayName,
      order,
      progressKey: textOf(raw.progressKey) || moduleKey,
      technicalSessionId: textOf(raw.technicalSessionId),
      executionSessionId: textOf(raw.executionSessionId),
      upgraded: raw.upgraded === true,
      upgradeRecordId: textOf(raw.upgradeRecordId ?? raw.upgradeId),
      closed: raw.closed === true,
      revoked: raw.revoked === true
    })
  }

  // A session bound by more than one contribution, or a module key contributed twice, is ambiguous:
  // both sides stay ungrouped instead of letting whichever came last win.
  const sessionOwners = new Map()
  const moduleCounts = new Map()
  for (const contribution of contributions) {
    if (contribution.moduleKey !== '') {
      moduleCounts.set(contribution.moduleKey, (moduleCounts.get(contribution.moduleKey) ?? 0) + 1)
    }
    for (const sessionId of [contribution.technicalSessionId, contribution.executionSessionId]) {
      if (sessionId === '') continue
      if (!sessionOwners.has(sessionId)) sessionOwners.set(sessionId, new Set())
      if (contribution.moduleKey !== '') sessionOwners.get(sessionId).add(contribution.moduleKey)
    }
  }

  const snapshotWorkspaces = new Set(snapshot.workspaces.map((workspace) => workspace.workspaceId))
  const groupsByWorkspace = new Map(snapshot.workspaces.map((workspace) => [workspace.workspaceId, []]))

  for (const contribution of contributions) {
    const refuse = (code, reason) => {
      refusals.push({ moduleKey: contribution.moduleKey, workspaceId: contribution.workspaceId, code, reason })
    }
    if (contribution.moduleKey === '') {
      refuse('missing-module-key', '贡献缺稳定的 moduleKey，不分组；普通会话保持原样')
      continue
    }
    if (contribution.workspaceId === '') {
      refuse('missing-workspace', '贡献缺 workspaceId，不分组；普通会话保持原样')
      continue
    }
    if (contribution.closed) {
      refuse('closed', '模块已关闭，不分组；普通会话保持原样')
      continue
    }
    if (contribution.revoked) {
      refuse('revoked', '授权已撤回，不分组；普通会话保持原样')
      continue
    }
    if (!contribution.upgraded) {
      refuse('not-upgraded', '没有明确升级记录，不分组；普通会话保持原样')
      continue
    }
    if (contribution.upgradeRecordId === '') {
      refuse('unconfirmed', '升级记录未确认（缺 upgradeRecordId），不分组；普通会话保持原样')
      continue
    }
    if (contribution.technicalSessionId === '') {
      refuse('missing-technical-binding', '没有已绑定的技术会话，不分组；普通会话保持原样')
      continue
    }
    if (contribution.executionSessionId !== ''
      && contribution.executionSessionId === contribution.technicalSessionId) {
      refuse('binding-conflict', '技术会话与执行会话绑定到同一个会话，不分组；普通会话保持原样')
      continue
    }
    if ((moduleCounts.get(contribution.moduleKey) ?? 0) > 1) {
      refuse('binding-conflict', '同一模块有多个贡献，无法确定唯一分组；普通会话保持原样')
      continue
    }
    if (!snapshotWorkspaces.has(contribution.workspaceId)) {
      refuse('data-unavailable', '宿主快照里没有这个工作区，不分组；普通会话保持原样')
      continue
    }
    const bound = [contribution.technicalSessionId]
    if (contribution.executionSessionId !== '') bound.push(contribution.executionSessionId)
    const problem = boundProblemOf(contribution, bound, snapshot, claims, sessionOwners)
    if (problem !== null) {
      refuse(problem.code, problem.reason)
      continue
    }
    const entries = [{
      key: 'technical', kind: 'session', label: '技术讨论',
      sessionId: contribution.technicalSessionId, role: 'technical'
    }]
    const folded = [contribution.technicalSessionId]
    if (contribution.executionSessionId !== '') {
      entries.push({
        key: 'execution', kind: 'session', label: '开发执行',
        sessionId: contribution.executionSessionId, role: 'execution'
      })
      folded.push(contribution.executionSessionId)
    } else {
      entries.push({ key: 'execution', kind: 'not-started', label: '开发执行', state: 'not-started' })
    }
    entries.push({ key: 'progress', kind: 'read-only-view', label: '任务进度', progressKey: contribution.progressKey })
    groupsByWorkspace.get(contribution.workspaceId).push({
      kind: 'module',
      moduleKey: contribution.moduleKey,
      displayName: contribution.displayName,
      workspaceId: contribution.workspaceId,
      order: contribution.order,
      progressKey: contribution.progressKey,
      entries,
      foldedSessionIds: folded
    })
  }

  const workspaces = []
  const foldedAll = []
  const keptAll = []
  for (const workspace of snapshot.workspaces) {
    const groups = groupsByWorkspace.get(workspace.workspaceId) ?? []
    groups.sort((left, right) => (left.order - right.order) || compareKeys(left.moduleKey, right.moduleKey))
    const folded = new Set(groups.flatMap((group) => group.foldedSessionIds))
    const keptNativeSessionIds = workspace.sessions
      .filter((entry) => !folded.has(entry.sessionId) && nativeRowVisibleOf(entry))
      .map((entry) => entry.sessionId)
    for (const group of groups) foldedAll.push(...group.foldedSessionIds)
    keptAll.push(...keptNativeSessionIds)
    workspaces.push({
      workspaceId: workspace.workspaceId,
      groups,
      keptNativeSessionIds,
      refusals: refusals.filter((item) => item.workspaceId === workspace.workspaceId)
    })
  }
  return {
    readOnly: true,
    workspaces,
    foldedSessionIds: foldedAll,
    keptNativeSessionIds: keptAll,
    refusedContributions: refusals,
    // The projection is pure: it never asks the host to create, resume or retain a session.
    createdSessionIds: []
  }
}

/** Why one bound session may not be folded, or null when every bound session is safe to fold. */
function boundProblemOf(contribution, bound, snapshot, claims, sessionOwners) {
  for (const sessionId of bound) {
    if ((sessionOwners.get(sessionId)?.size ?? 0) > 1) {
      return { code: 'binding-conflict', reason: '会话绑定与其他模块冲突，不分组；普通会话保持原样' }
    }
    if (snapshot.duplicates.has(sessionId)) {
      return { code: 'binding-conflict', reason: '会话在宿主快照里重复出现，不分组；普通会话保持原样' }
    }
    const claimed = claims.get(sessionId)
    if (claimed !== undefined && claimed !== contribution.moduleKey) {
      return { code: 'claimed-elsewhere', reason: '会话已被另一模块分组占用，不分组；普通会话保持原样' }
    }
    const entry = snapshot.sessionIndex.get(sessionId)
    if (entry === undefined) {
      return { code: 'data-unavailable', reason: '宿主快照里没有已绑定的会话，不分组；普通会话保持原样' }
    }
    if (entry.permission === 'denied') {
      return { code: 'permission-denied', reason: '绑定会话当前无权查看，不分组，也不显示其身份' }
    }
    if (!entry.visible) {
      return { code: 'not-visible', reason: '绑定会话当前不可见，不分组；普通会话保持原样' }
    }
    if (entry.archived) {
      return { code: 'archived', reason: '绑定会话已归档，不分组；普通会话保持原样' }
    }
    if (entry.workspaceId !== contribution.workspaceId) {
      return { code: 'cross-workspace', reason: '绑定会话不在该模块的工作区，不分组；普通会话保持原样' }
    }
    if (!entry.nativeMember) {
      return { code: 'not-native-member', reason: '绑定会话不是该工作区的原生合格成员，不分组；普通会话保持原样' }
    }
  }
  return null
}
