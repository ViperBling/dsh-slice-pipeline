/**
 * Read-only preparation hints for the Lead, derived from the persisted delivery records alone.
 *
 * This is not a scheduler and it grants nothing. It reads `module.json` in memory and answers three
 * practical questions for the Lead while other work is under way:
 *
 * - what can be prepared in parallel without writing (reading contracts, decisions, code, originals
 *   and dependency results);
 * - what still blocks formal work (an unverified or unknown writer, an unfinished check, a dependency
 *   that has not delivered, a Slice waiting for the user's decision);
 * - when received work has to be integrated by one integrator before checking, reviewing or freezing.
 *
 * The native team board is deliberately not read here. Its tasks carry no trusted binding to a module
 * and plan generation, so a board task cannot be proven to belong to this module; displaying it could
 * show another module's work. The hints therefore name only Slices, delivery tasks and attempts that
 * are written in this module's own records.
 *
 * Nothing in this file writes, dispatches, arranges reminders or changes a record.
 */

import { deliveryProblemOf, isTeamDelivery } from './delivery-contract.js'
import { deliveryIntegrationScopeOf } from './delivery-integration.js'
import { trustedStartOf } from './delivery-observation.js'
import { interruptionStateOf } from './delivery-suspension.js'
import {
  BLOCKED_KIND_TEXT, SLICE_STATUS_TEXT, sliceSuspensionStateOf, suspensionLinesOf
} from './module-doc.js'
import { DELIVERED_STATUSES, STAGE_TEXT } from './workflow.js'

/** Attempt states that are history only. */
const CLOSED_ATTEMPT_STATUSES = Object.freeze(['cancelled', 'replaced'])
const RECEIVED_STATUS = 'received'
/** Slice states in which no parallel preparation hint is useful any more. */
const NO_HINT_SLICE_STATUSES = new Set(['delivered', 'accepted', 'submitted', 'abandoned', 'reverted', 'finished'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** One Chinese label for a delivery stage or Slice status written in a task/attempt record. */
function stageLabelOf(raw) {
  const stage = textOf(raw)
  if (stage === '') return ''
  return STAGE_TEXT[stage] ?? SLICE_STATUS_TEXT[stage] ?? stage
}

/** The role name a person reads in a hint. */
function roleLabelOf(role) {
  const name = textOf(role)
  if (name === 'tasker') return 'Tasker'
  if (name === 'designer') return 'Designer'
  if (name === 'reviewer') return 'Reviewer'
  return name === '' ? '执行者' : name
}

/** The status label of one Slice, with a readable fallback for a damaged value. */
function sliceStatusLabelOf(slice) {
  const raw = textOf(slice?.status)
  if (raw === '') return '状态未写'
  return SLICE_STATUS_TEXT[raw] ?? raw
}

/**
 * One attempt as a short label: its number, delivery task and (optionally) role/stage. It names only
 * fields already written in this module's record.
 */
function attemptLabelOf(attempt, { withWork = false } = {}) {
  const id = textOf(attempt?.attemptId) || '（无编号）'
  const task = textOf(attempt?.taskId)
  const parts = []
  if (task !== '') parts.push(`任务 ${task}`)
  if (withWork) {
    const role = textOf(attempt?.role)
    const stage = textOf(attempt?.stage)
    if (role !== '' || stage !== '') parts.push([roleLabelOf(role), stageLabelOf(stage)].filter((item) => item !== '').join('/'))
  }
  return parts.length === 0 ? id : `${id}（${parts.join('，')}）`
}

/** The Chinese label of a blocked reason, or a readable fallback for an unknown/missing one. */
function blockedReasonLabelOf(slice) {
  const kind = textOf(slice?.blockedReason?.kind)
  if (kind === '') return '原因未写'
  return BLOCKED_KIND_TEXT[kind] ?? kind
}

/**
 * Direct dependencies of one Slice that have not delivered and are not waived by the user.
 *
 * This mirrors the delivery gate's own rule: a dependency whose status is not one of the delivered
 * statuses blocks a new dispatch unless the user recorded a waiver; a missing dependency record is
 * treated as unmet instead of being guessed.
 * @param slice - one Slice record
 * @param byId - module Slices by id
 * @returns `[{ id, status }]` in `dependsOn` order
 */
function unmetDependenciesOf(slice, byId) {
  const waivers = isPlainObject(slice?.dependencyWaivers) ? slice.dependencyWaivers : {}
  const missing = []
  const seen = new Set()
  for (const raw of Array.isArray(slice?.dependsOn) ? slice.dependsOn : []) {
    const id = textOf(raw)
    if (id === '' || seen.has(id) || Object.hasOwn(waivers, id)) continue
    seen.add(id)
    const dependency = byId.get(id)
    if (DELIVERED_STATUSES.includes(textOf(dependency?.status))) continue
    missing.push({ id, status: textOf(dependency?.status) })
  }
  return missing
}

/**
 * Collect the current-generation attempts and tasks of one Slice, separating unreadable entries from
 * the known attempt states. A record this version cannot read is never silently dropped or treated as
 * a state it did not prove.
 * @param slice - one V2 Slice record
 * @param generation - current plan generation
 * @returns `{ attempts, tasks, pending }`; `pending` holds sentences about unreadable records
 */
function currentDeliveryEntriesOf(slice, generation) {
  const pending = []
  const attempts = []
  const rawAttempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  for (const item of rawAttempts) {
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
    if (owner !== '' && owner !== textOf(slice.id)) {
      pending.push(`尝试 ${label} 记的是别的片`)
      continue
    }
    attempts.push(item)
  }
  const running = []
  const unprovenRunning = []
  const reserved = []
  const unknownStart = []
  const received = []
  const unreadable = []
  for (const item of attempts) {
    const status = textOf(item.status)
    if (status === RECEIVED_STATUS) {
      received.push(item)
    } else if (status === 'running') {
      // Only the host's own persisted start record makes "running" a proven start; a record that says
      // running without it is pending verification, never announced as a confirmed writer.
      if (trustedStartOf(item) !== null) running.push(item)
      else unprovenRunning.push(item)
    } else if (status === 'reserved') {
      reserved.push(item)
    } else if (status === 'unknown') {
      unknownStart.push(item)
    } else if (CLOSED_ATTEMPT_STATUSES.includes(status)) {
      // Closed attempts are history only; status already lists them under the delivery attempts line.
    } else {
      unreadable.push(item)
    }
  }
  for (const item of [...running, ...unprovenRunning, ...reserved, ...unknownStart, ...received]) {
    if (textOf(item.attemptId) === '') {
      pending.push(`有一条尝试缺编号（状态 ${textOf(item.status)}）`)
    }
  }
  for (const item of unreadable) {
    pending.push(`尝试 ${textOf(item.attemptId) || '（无编号）'} 的状态读不出来（${textOf(item.status) || '未写'}）`)
  }
  for (const item of received) {
    if (!isPlainObject(item.result) || textOf(item.result.path) === '') {
      pending.push(`已收尝试 ${attemptLabelOf(item)} 缺少原件路径`)
    }
  }
  const tasks = []
  const rawTasks = Array.isArray(slice?.deliveryV2?.tasks) ? slice.deliveryV2.tasks : []
  for (const item of rawTasks) {
    if (!isPlainObject(item)) {
      pending.push('有一条任务记录不是对象')
      continue
    }
    const taskId = textOf(item.taskId)
    const status = textOf(item.status)
    if (taskId === '') {
      pending.push('有一条任务记录缺编号')
      continue
    }
    if (status === 'open' || status === 'active' || status === 'delivered') {
      tasks.push(item)
    } else {
      pending.push(`任务 ${taskId} 的状态读不出来（${status || '未写'}）`)
    }
  }
  const inFlightTaskIds = new Set(
    [...running, ...unprovenRunning, ...reserved, ...unknownStart]
      .map((item) => textOf(item.taskId)).filter((id) => id !== '')
  )
  const receivedTaskIds = new Set(received.map((item) => textOf(item.taskId)).filter((id) => id !== ''))
  for (const task of tasks) {
    if (textOf(task.status) === 'active' && !inFlightTaskIds.has(textOf(task.taskId))) {
      pending.push(`任务 ${textOf(task.taskId)} 记录为在途，但找不到在途尝试`)
    }
    if (textOf(task.status) === 'delivered' && !receivedTaskIds.has(textOf(task.taskId))) {
      pending.push(`任务 ${textOf(task.taskId)} 记录为已收，但找不到已收尝试`)
    }
  }
  return { attempts, tasks, running, unprovenRunning, reserved, unknownStart, received, pending }
}

/**
 * Readiness hints of one module document for the Lead's `status` answer.
 *
 * The function is synchronous, pure and never throws: the `status` action calls it on both the normal
 * and the read-only path. `context` is accepted for that call point and is deliberately not used to
 * read the native team board or to authorize anything; the hints come from the module's own persisted
 * delivery records only. It never writes a record, dispatches, arranges a reminder or touches the task
 * board.
 *
 * `text` is null when the module has no delivery-protocol record and no suspension (the old status
 * output stays unchanged), or when every Slice is already over. Unknown or damaged records are named
 * as pending verification and never read as stopped, received or allowed.
 * @param module - the module document read by the action
 * @param context - action context; accepted for the call point, intentionally not used for attribution
 * @returns `{ text }`; `text` is the block to append to `status`, or null when there is nothing to add
 */
export function deliveryReadinessOf(module, context = {}) {
  void context
  try {
    return buildReadiness(module)
  } catch (error) {
    return {
      failed: true,
      text: '并行准备提示（只读）：这次没能从模块记录生成；按上面的状态逐项核对，不要据此当作已放行。',
      error: String(error?.message ?? error),
      lines: [],
      sections: null
    }
  }
}

/**
 * Build the readiness block. Kept separate so `deliveryReadinessOf` can guarantee a non-throwing read
 * even when a damaged record reaches a helper that did not expect it.
 * @param module - the module document
 * @returns the readiness result
 */
function buildReadiness(module) {
  const slices = (Array.isArray(module?.slices) ? module.slices : []).filter(isPlainObject)
  const generation = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
  const byId = new Map(slices.map((slice) => [textOf(slice.id), slice]))
  const suspensionLines = suspensionLinesOf(module)
  const hasDeliveryProtocol = slices.some((slice) => Object.hasOwn(slice, 'deliveryV2'))
  if (!hasDeliveryProtocol && suspensionLines.length === 0) {
    return { text: null, lines: [], sections: null }
  }

  const pendingLines = []
  const blockedLines = []
  const integrateParts = []
  const writeParts = []
  const dependencyParts = []
  const prepParts = []
  let hasReceived = false
  const hasSuspension = suspensionLines.length > 0

  for (const slice of slices) {
    const id = textOf(slice.id) || '（未编号片）'
    const suspended = sliceSuspensionStateOf(slice) !== 'none'
    const interrupting = interruptionStateOf(slice) !== null
    if (suspended || interrupting) {
      // The suspension and interruption records are rendered once by suspensionLinesOf above.
      continue
    }
    const recordProblem = deliveryProblemOf(slice)
    if (recordProblem !== null) {
      pendingLines.push(`${id} 交付记录读不出来：只按待核处理，先核对 module.json；不给并行或写入建议。`)
      continue
    }
    const status = textOf(slice.status) || 'planned'
    if (NO_HINT_SLICE_STATUSES.has(status)) continue
    const missing = unmetDependenciesOf(slice, byId)
    if (status === 'blocked') {
      blockedLines.push(`${id} 受阻（${blockedReasonLabelOf(slice)}）：先按阻塞原因等用户决定或 resolve；`
        + '不要继续派发或写入，可先只读整理证据和方案。')
      continue
    }
    if (!isTeamDelivery(slice)) {
      if (status !== 'planned') continue
      if (missing.length > 0) {
        const deps = missing.map((entry) => `${entry.id}（${SLICE_STATUS_TEXT[entry.status] ?? (entry.status || '未写')}）`).join('、')
        dependencyParts.push(`${id} 已排期未开工，依赖 ${deps} 尚未交付：可先只读准备，但现在不授权正式开工或写入；`
          + '未开工或未交付的依赖都不等于放行')
      } else {
        prepParts.push(`${id} 已排期未开工：可先只读准备；正式开工仍按原开工步骤和确认，不由这条提示授权`)
      }
      continue
    }

    // A Slice on the delivery protocol: read its current-generation attempts and tasks only.
    const entries = currentDeliveryEntriesOf(slice, generation)
    const { running, unprovenRunning, reserved, unknownStart, received, tasks, pending } = entries
    const slicePending = [...pending]
    if (slicePending.length > 0) {
      pendingLines.push(`${id} 的交付记录有待核项：${[...new Set(slicePending)].join('；')}；`
        + '不据此当作在途、已停或已收，先核对 module.json 或 reconcile。')
    }

    if (received.length > 0) hasReceived = true
    const attemptById = new Map(
      entries.attempts.filter((item) => textOf(item.attemptId) !== '').map((item) => [textOf(item.attemptId), item])
    )

    // Integration scope: the same rule the freeze gate uses to decide whether a received result is the
    // whole integrated delivery or one of several branches. Only the newest received built-in attempt
    // of each step is judged as the current delivery; earlier ones are its history or its branches, so
    // a same-task replacement chain is not misread as two parallel branches.
    const receivedByStep = new Map()
    for (const item of received) {
      if (textOf(item.channel) === 'external') continue
      const key = [
        textOf(item.role), textOf(item.stage),
        textOf(item.part),
        Number.isInteger(item.round) ? String(item.round) : ''
      ].join('\u0000')
      if (!receivedByStep.has(key)) receivedByStep.set(key, [])
      receivedByStep.get(key).push(item)
    }
    const integratedIds = new Set()
    const sameStepOpen = new Map()
    for (const group of receivedByStep.values()) {
      const current = group[group.length - 1]
      const currentId = textOf(current?.attemptId)
      if (currentId === '') continue
      let scope = null
      try {
        scope = deliveryIntegrationScopeOf(slice, { attemptId: currentId, generation })
      } catch {
        scope = null
      }
      if (scope === null || scope.known !== true) continue
      for (const open of [
        ...(Array.isArray(scope.open) ? scope.open : []),
        ...(Array.isArray(scope.unsettled) ? scope.unsettled : [])
      ]) {
        const openId = textOf(open?.attemptId)
        if (openId !== '') sameStepOpen.set(openId, open)
      }
      const branchList = Array.isArray(scope.branches) ? scope.branches : []
      if (branchList.length > 0) {
        integratedIds.add(currentId)
        for (const branch of branchList) {
          const branchId = textOf(branch?.attemptId)
          if (branchId !== '') integratedIds.add(branchId)
        }
      }
    }
    if (integratedIds.size > 0) {
      const ordered = [...new Set(entries.attempts.map((item) => textOf(item.attemptId)))]
        .filter((attemptId) => integratedIds.has(attemptId))
      const branchLabels = ordered.map((attemptId) => attemptLabelOf(attemptById.get(attemptId) ?? { attemptId }))
      integrateParts.push(`${id} 同一段轮已收多路支线 ${branchLabels.join('、')}：先由未参与各路的单一整合者按共同基准整合成统一候选，`
        + '再重新冻结、检查与审查；分路各自通过或任务板完成不算整片验收')
    }
    if (sameStepOpen.size > 0) {
      const opens = [...new Set(entries.attempts.map((item) => textOf(item.attemptId)))]
        .filter((attemptId) => sameStepOpen.has(attemptId))
        .map((attemptId) => attemptLabelOf(attemptById.get(attemptId) ?? { attemptId }))
      integrateParts.push(`${id} 同一段轮还有未收件或状态未明的尝试 ${opens.join('、')}：先等收件或核实停写，`
        + '再按支线整合；不能当没有支线直接冻结或审查')
    }

    if (running.length > 0) {
      writeParts.push(`${id} 有已证实启动的在途尝试 ${running.map((item) => attemptLabelOf(item, { withWork: true })).join('、')}`
        + '（还可能写）：不要重复派发，也不能假定已停或写区空闲；正式写入另由写区门和隔离决定')
    }
    if (unprovenRunning.length > 0) {
      writeParts.push(`${id} 的尝试 ${unprovenRunning.map((item) => attemptLabelOf(item, { withWork: true })).join('、')}`
        + ' 状态记为在途，但没有可信的启动记录：待核，不当作已证实启动或已停，保留占用；'
        + '先核对 module.json 或 reconcile，不要重复派发或写入')
    }
    if (reserved.length > 0) {
      writeParts.push(`${id} 的尝试 ${reserved.map((item) => attemptLabelOf(item, { withWork: true })).join('、')}`
        + ' 已登记但启动待核实：可能已启动，保留占用；不要重复派发，不能当已停或已收，先按原尝试记录核对')
    }
    if (unknownStart.length > 0) {
      writeParts.push(`${id} 的尝试 ${unknownStart.map((item) => attemptLabelOf(item, { withWork: true })).join('、')}`
        + ' 启动情况不明：保留占用，不当作已停；先 reconcile，不要重复派发或写入')
    }
    if (isPlainObject(slice.pendingCheck) || status === 'checking') {
      writeParts.push(`${id} 正在检查或有待处理检查：检查可能还在跑命令或写文件，不能当写区空闲；`
        + '冻结或写入要等检查结束并核实停写')
    }

    const openTasks = tasks.filter((task) => textOf(task.status) === 'open')
    for (const task of openTasks) {
      const taskId = textOf(task.taskId)
      const role = roleLabelOf(task.role)
      const stage = stageLabelOf(task.stage)
      prepParts.push(`${id} 的任务 ${taskId}（${role}${stage === '' ? '' : `/${stage}`}）目前没有在途尝试：`
        + '可先只读准备；重新登记、派发和写入仍要满足依赖与写区准入，不等于已放行')
    }
    if (entries.attempts.length === 0 && tasks.length === 0 && slicePending.length === 0
      && status !== 'planned' && !isPlainObject(slice.pendingCheck) && status !== 'checking') {
      prepParts.push(`${id} 目前在「${sliceStatusLabelOf(slice)}」，记录里还没有交付尝试：正式派发或登记按原步骤走；`
        + '等待期间可先只读查阅契约、决定、代码和已有原件，不猜未登记的任务号')
    }
    if (missing.length > 0) {
      const deps = missing.map((entry) => `${entry.id}（${SLICE_STATUS_TEXT[entry.status] ?? (entry.status || '未写')}）`).join('、')
      dependencyParts.push(`${id} 依赖的 ${deps} 尚未交付：现在不授权正式开工或写入；等待期间可先只读准备，`
        + '未开工或未交付的依赖都不等于放行')
    } else if (status === 'planned') {
      prepParts.push(`${id} 已排期未开工：可先只读准备；正式开工仍按原开工步骤和确认，不由这条提示授权`)
    }

  }

  const lines = []
  for (const line of suspensionLines) lines.push(line)
  if (hasSuspension) {
    lines.push('挂起期间只读核对现场、底稿和证据可以继续；原片不改计划、不派发、不写入，'
      + '插队片只能在已确认的独立写区工作；未获停写、独立区或恢复核对前，不按已让位或可恢复处理。')
  }
  for (const line of pendingLines) lines.push(line)
  for (const line of blockedLines) lines.push(line)
  if (integrateParts.length > 0) lines.push(`先整合：${integrateParts.join('；')}。`)
  if (writeParts.length > 0) lines.push(`写入与放行：${writeParts.join('；')}。`)
  if (dependencyParts.length > 0) lines.push(`依赖未满足：${dependencyParts.join('；')}。`)
  if (prepParts.length > 0) lines.push(`可先只读准备：${prepParts.join('；')}。`)
  if (hasReceived) {
    lines.push('提醒：已收、任务板完成或分路检查通过都不等于整片验收；整片以冻结候选的检查与审查为准。')
  }
  // The same facts as structured sections, so the read-only progress summary can reuse this file's
  // judgement instead of re-deriving readiness from the record. `text` above stays byte for byte the
  // block `status` has always appended.
  const sections = {
    suspension: suspensionLines,
    pending: pendingLines,
    blocked: blockedLines,
    integrate: integrateParts,
    write: writeParts,
    dependency: dependencyParts,
    prep: prepParts,
    hasReceived,
    hasSuspension
  }
  if (lines.length === 0) {
    return { text: null, lines: [], sections }
  }
  lines.push('只读边界：只读准备不需要等写区空闲，也不代表获准开工、派发、登记或写入。')
  return {
    text: ['并行准备提示（只读）：', ...lines.map((line) => `- ${line}`)].join('\n'),
    lines,
    sections
  }
}
