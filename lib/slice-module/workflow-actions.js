/**
 * Progress actions: `skip`, `unskip` and `upgrade`, plus the one supervisor that moves a Slice past a
 * stage the user skipped.
 *
 * The user decides the mode and the stages; this file is the only writer of the Slice statuses those
 * decisions imply. Two rules shape everything here:
 *
 * - A skip record is *policy for a later occurrence*, never a rewrite of the past. A `once` record is
 *   spent by the one stage action that really arrives; after that it is history, so one user skip can
 *   never leak into the next round. `slice` / `module` scope records stay in force for later rounds.
 * - A stage action consumes its own record when it really passes the stage (the delivery side at a
 *   direct start / design confirmation / check, the review entrance at its own round). This file only
 *   consumes where it replaces that action completely: a skip entrance that no action will run, or an
 *   in-flight dispatch that is voided by the user's decision.
 *
 * When a stage is in flight, the dispatch that was out is invalidated here: its watch and timer are
 * cleared, its old record can no longer be received, and the note tells the Lead to stop that child.
 * A skipped stage never writes a pass: only `consumeSkip` history and the real records of the stage
 * actions exist. The supervisor is also called by the tool entry around every action, so a rule that
 * was registered ahead of time is honoured the moment its stage becomes due.
 */

import { isAbsolutePath } from '../config.js'
import { resolveStop, usageKey } from './budget.js'
import { isConvergent } from './convergence.js'
import { deliveryVerifySkipBlockersOf } from './delivery-contract.js'
import { cancelClearedReminder } from './dispatch-reminder.js'
import { applyModuleStageSkip, applyWorkflowUpgrade, withDocWarning } from './module-actions.js'
import { BLOCKED_KIND_TEXT, SLICE_STATUS_TEXT } from './module-doc.js'
import { applyReviewSkipRecord, recoveryReadyBindingOf, reviewSkipMutation, reviewStageOf } from './review-workflow.js'
import {
  deliveryFinalCheckOf, failedCheckNeedsDecisionOf, finalWriteOptionsOf, sliceHasStarted
} from './slice-actions.js'
import { readModule, updateModule } from './store.js'
import { moduleSuspendedOf, suspensionStateOf } from './delivery-suspension.js'
import { notifyMetrics } from './run-command.js'
import { clearDispatchWatch, dispatchWatchScheduleIdOf } from './taskbook.js'
import {
  SKIP_SCOPES, SKIP_SCOPE_TEXT, STAGES, consumeSkip, modeOf, modeTextOf, normalizeMode,
  recordSkip, revokeSkip, skips, stageTextOf
} from './workflow.js'

const PREFIX = 'slice_module：'

/** Stages that belong to the module, not to one Slice; the outline side owns what skipping them means. */
const MODULE_STAGES = ['alignment', 'outline', 'outline-approve']

/**
 * Statuses in which a stage is over for good: a skip registered after them speaks about later work.
 * The "ready" states are deliberately not here - each one means the *next* stage is due, and a rule
 * for that next stage has to apply there (e.g. a skipped report on a reviewed Slice).
 */
const LATE_STATUSES = ['accepted', 'submitted', 'abandoned', 'reverted', 'finished']

/** A stop that waits for the user; a stage skip does not silently lift it. */
const BLOCKED_STATUS = 'blocked'

/** The focus a Slice without a design starts with. */
const DEFAULT_FOCUS = 'plugin-dev'

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Clock value from the action context; tests pass a fixed one. */
function currentTime(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

function statusText(status) {
  return SLICE_STATUS_TEXT[status] ?? String(status ?? '未知状态')
}

function requireText(params, key, label = key) {
  const value = params?.[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`参数 ${label} 不能为空`)
  return value
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolutePath(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 <仓库顶层>/AIOut/<模块名>')
  return moduleDir
}

/** One Slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : []).find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`大纲里没有 ${sliceId}`)
  return slice
}

/**
 * Read the `stages` parameter: a non-empty list of stage names. The vocabulary is fixed, so a typo is
 * refused instead of being stored as a rule that never applies.
 * @param value - raw parameter
 * @returns the stages, without duplicates
 */
function validateStages(value) {
  if (!Array.isArray(value)) fail('参数 stages 必须是阶段名数组')
  const stages = []
  for (const item of value) {
    const stage = typeof item === 'string' ? item.trim() : ''
    if (!STAGES.includes(stage)) {
      fail(`参数 stages 里的「${String(item)}」不是阶段名；可选：`
        + STAGES.map((name) => `${name}（${stageTextOf(name)}）`).join('、'))
    }
    if (!stages.includes(stage)) stages.push(stage)
  }
  if (stages.length === 0) fail('参数 stages 不能为空：至少要写一个要跳过的阶段')
  return stages
}

/**
 * Read the optional `skipScope` parameter.
 * @param value - raw parameter
 * @returns `once`, `slice` or `module`; `once` when the caller did not name one
 */
function validateScope(value) {
  if (value === undefined || value === null || value === '') return 'once'
  if (!SKIP_SCOPES.includes(value)) fail(`参数 skipScope 只能是 ${SKIP_SCOPES.join(' / ')} 之一`)
  return value
}

/**
 * Read the optional `paths` of a `skip` call: the range to give a Slice whose design is being dropped.
 * @param value - raw parameter
 * @returns the workspace-relative paths, or null when the caller named none
 */
function validatePaths(value) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) fail('参数 paths 必须是字符串数组')
  const paths = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') fail('参数 paths 里每一项都必须是非空字符串')
    const text = item.trim().replaceAll('\\', '/')
    if (isAbsolutePath(text)) fail(`参数 paths 里的 ${text} 必须是工作区相对路径，不能是绝对路径`)
    if (!paths.includes(text)) paths.push(text)
  }
  return paths
}

/**
 * Whether this Slice's current part is followed by another part of the same Slice. A skipped review of
 * a non-final part must not jump to the report: the next part's implementation still has to happen, and
 * the review entrance is the action that hands it over.
 * @param slice - the Slice document or draft
 * @returns true when another part comes after the current one
 */
function hasNextPart(slice) {
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  if (parts.length <= 1) return false
  const current = Number.isInteger(slice?.currentPart) ? slice.currentPart : 0
  return current >= 0 && current < parts.length - 1
}

/**
 * The marker a non-final part leaves when the user skips the verification or the fix of that part: the
 * next implementation part still has to happen, and `review-render` is the action that switches parts.
 * While the marker is on the Slice, the progress supervisor must not spend any rule of a later stage.
 * @param slice - the Slice document or draft
 * @returns `{ stage, part, at, userQuote }`, or null
 */
function pendingNextPartOf(slice) {
  const marker = slice?.pendingNextPart
  if (!isPlainObject(marker)) return null
  const stage = String(marker.stage ?? '')
  if (stage !== 'verify' && stage !== 'fix') return null
  return marker
}

/**
 * The status a Slice waits in after a skipped verification/fix of a non-final part: `checked` when the
 * last check passed, `review-ready` when it only collected material. The real part switch stays with
 * `review-render`, which reads the marker and deletes it after handing over the next part.
 * @param slice - the Slice document or draft
 * @returns `checked` or `review-ready`
 */
function parkedStatusOf(slice) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  return isPlainObject(last) && last.passed === true ? 'checked' : 'review-ready'
}

/**
 * Park a non-final Slice on the marker instead of sending it to the report. The rule is really consumed
 * (the user did skip the stage), the unresolved problems are kept, and the dispatch that was out is
 * voided so its late result cannot be received.
 * @param draft - the module draft
 * @param target - the Slice draft
 * @param stage - `verify` or `fix`
 * @param options - `{ at, action, userQuote, role }`
 * @returns the new status
 */
function parkPendingNextPart(draft, target, stage, { at, action, userQuote, role }) {
  const part = usageKey(target)
  const status = parkedStatusOf(target)
  const entry = consumeSkip(draft, target, stage, {
    at, fromStatus: String(target.status ?? ''), toStatus: status, action
  })
  const name = invalidateDispatch(target, role, at, `skip-${stage}`)
  const recovering = isPlainObject(target.reviewRecovery)
  const binding = recovering ? recoveryReadyBindingOf(target) : null
  target.pendingNextPart = {
    stage,
    part,
    at: String(at ?? ''),
    userQuote: typeof userQuote === 'string' ? userQuote : (entry?.userQuote ?? ''),
    ...(recovering ? { recovered: true, ...binding } : {})
  }
  if (recovering) {
    target.reviewRecovery = { ...target.reviewRecovery, readyToContinue: binding.round !== null, ...binding }
  }
  target.status = status
  target.blockedReason = null
  return { status, name, part }
}

/** `第 n/m 段` of a multi-part Slice, or '' for a single-part one. */
function partTextOf(slice) {
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  if (parts.length <= 1) return ''
  const current = Number.isInteger(slice?.currentPart) ? slice.currentPart + 1 : 1
  return `第 ${current}/${parts.length} 段`
}

/**
 * Keep the record of a dispatch that is being invalidated, then drop it from the field the stage
 * actions read. Keeping the record matters for the audit trail; dropping it is what makes the old
 * result impossible to receive.
 * @param target - the Slice inside the `updateModule` draft
 * @param role - `designer`, `reviewer` or `tasker`
 * @param at - clock value
 * @param reason - short reason stored with the record
 * @returns the name of the child that was out, or '' when this Slice had no watch for that role
 */
function invalidateDispatch(target, role, at, reason) {
  const watch = isPlainObject(target?.dispatchWatch) ? target.dispatchWatch : null
  const name = watch !== null && watch.role === role && typeof watch.name === 'string' ? watch.name : ''
  if (role === 'designer') {
    if (isPlainObject(target.designDispatch)) {
      const history = Array.isArray(target.invalidatedDispatches) ? [...target.invalidatedDispatches] : []
      history.push({ ...target.designDispatch, role, invalidatedAt: at, invalidatedReason: reason })
      target.invalidatedDispatches = history
      target.designDispatch = null
    }
    // The board of the voided design still holds an `in_progress` design task, and the impl task of that
    // chain waits on it. Nothing is marked completed here - the skipped design was never done - so the
    // board is archived and detached instead, and the direct start builds one fresh, independent impl
    // task that a real Tasker can claim.
    if (isPlainObject(target.board)) {
      const boards = Array.isArray(target.invalidatedBoards) ? [...target.invalidatedBoards] : []
      boards.push({ ...target.board, archivedAt: at, archivedReason: reason })
      target.invalidatedBoards = boards
      target.board = null
    }
  }
  // The board step of a dispatch that will never deliver is kept for the Lead: marking it completed
  // would hide a child that is still running. Only the watch and its timer are dropped here.
  clearDispatchWatch(target, { role })
  return name
}

/** One sentence telling the Lead to stop the child whose dispatch was just voided. */
function stopWriterText(sliceId, role, name) {
  const child = name === '' ? '在途子智能体' : `在途子智能体 \`${name}\``
  return `${sliceId}：${child}（${role}）的派发已经作废，它交回的东西不能再收（收件会被拒）——先用 send_message 叫它停，或确认它已经不在`
}

/**
 * The Designer technical arbitration this Slice is really waiting for, or null.
 *
 * The record lives inside the verification checklist (`slice.verify.arbitration`); one that already
 * arrived or was made void by an earlier skip is history, not a pending dispatch. Only this record is
 * read here: `reviewFlow` says which protocol a Slice runs, never whether this dispatch is still out.
 * @param slice - the Slice document or draft
 * @returns the arbitration record, or null
 */
function pendingArbitrationOf(slice) {
  const arbitration = slice?.verify?.arbitration
  if (!isPlainObject(arbitration)) return null
  if (arbitration.ingestedAt !== null && arbitration.ingestedAt !== undefined) return null
  if (arbitration.invalidatedAt !== null && arbitration.invalidatedAt !== undefined) return null
  return arbitration
}

/**
 * Void the Designer arbitration a Slice is waiting for, without touching the original design or the
 * implementation board.
 *
 * The arbitration is a dispatch of its own on top of the review flow: deleting its record is what makes
 * a late answer impossible to receive, its built-in watch is dropped so the reminder can be cancelled,
 * and a short audit entry stays for the human. `designDispatch` and `board` belong to the original
 * design chain and to history - they are never rewritten here.
 * @param target - the Slice inside the `updateModule` draft
 * @param at - clock value
 * @param reason - short reason stored with the audit entry
 * @returns `{ channel, name, round, part }` when an arbitration was voided, or null
 */
function voidPendingArbitration(target, at, reason) {
  const arbitration = pendingArbitrationOf(target)
  if (arbitration === null) return null
  const channel = String(arbitration.channel ?? '')
  const name = typeof arbitration.name === 'string' ? arbitration.name : ''
  const part = typeof arbitration.part === 'string' && arbitration.part !== '' ? arbitration.part : null
  const round = Number.isInteger(arbitration.round) ? arbitration.round : null
  // Only the built-in channel has a host subagent to remind about; an external run is already outside it.
  if (channel === 'builtin') {
    // A precise match only: a watch of another role, child or round keeps its own reminder.
    const match = { role: 'designer' }
    if (name !== '') match.name = name
    if (part !== null) match.part = part
    if (round !== null) match.round = round
    clearDispatchWatch(target, match)
  }
  const history = Array.isArray(target.arbitrationHistory) ? [...target.arbitrationHistory] : []
  history.push({
    dispatchId: String(arbitration.dispatchId ?? ''),
    channel,
    part,
    round,
    invalidatedAt: String(at ?? ''),
    invalidatedReason: reason
  })
  target.arbitrationHistory = history
  delete target.verify.arbitration
  return { channel, name, round, part }
}

/** One sentence saying the Designer arbitration that was out is void, so its late answer is refused. */
function arbitrationVoidTextOf(sliceId, arbitration) {
  const channel = arbitration.channel === 'external' ? '外部' : '内置'
  const round = Number.isInteger(arbitration.round) ? `第 ${arbitration.round} 轮` : '这一轮'
  return `# ${sliceId}：正在等的${channel} Designer 技术裁决（${round}）已经作废，迟到的裁决结果不能再收`
}

/**
 * Void the newest live review round of a Slice while keeping every problem it found. The review file
 * may export its own mutation (`reviewSkipMutation`); when it does not, this generic form marks the
 * newest live round invalidated, which is what every later receipt check already rejects.
 * @param target - the Slice inside the `updateModule` draft
 * @param options - `{ at, hook, reason }`
 * @returns true when a round was invalidated
 */
function voidReviewRound(target, { at, hook, reason }) {
  const reviews = Array.isArray(target.reviews) ? target.reviews : []
  let index = -1
  for (let position = reviews.length - 1; position >= 0; position -= 1) {
    if (isPlainObject(reviews[position]) && reviews[position].invalidated !== true) {
      index = position
      break
    }
  }
  if (index < 0) return false
  if (typeof hook === 'function') {
    const changed = hook(target, { review: reviews[index], at, reason })
    if (changed !== false) return true
  }
  target.reviews = reviews.map((review, position) => (position === index
    ? { ...review, invalidated: true, invalidatedAt: at, invalidatedReason: reason }
    : review))
  return true
}

/** Whether a Slice already has a private baseline snapshot. */
function isSliceBased(slice) {
  const base = slice?.snapshots?.base
  return typeof base === 'string' && base !== ''
}

/**
 * Apply one skipped stage to one Slice, when that stage is really the next thing or is running now.
 * The rule itself is already stored; this is the state side of the decision.
 *
 * Only a stage this call really passes is consumed. A stage whose own action will run later (a design
 * confirmation, a baseline, a build/test command, a check, an implementation dispatch) keeps its rule
 * for that action to consume, so nothing is spent before anybody reached it.
 * @param draft - the module draft inside an `updateModule` mutation
 * @param target - the Slice inside the draft
 * @param stage - the stage name
 * @param options - `{ at, action, notes, warnings, hook, reviewStage }`
 * @returns true when the Slice changed
 */
function applySkippedStage(draft, target, stage, options) {
  const { at, action, notes, warnings, hook } = options
  const reviewStage = typeof options.reviewStage === 'function' ? options.reviewStage : reviewStageOf
  const status = String(target.status ?? '')
  const sliceId = String(target.id ?? '')
  const consume = (toStatus) => consumeSkip(draft, target, stage, {
    at, fromStatus: status, toStatus, action
  })
  if (LATE_STATUSES.includes(status)) {
    warnings.push(`${stageTextOf(stage)}对 ${sliceId} 来说已经过去了（现在是${statusText(status)}），这次跳过只影响后面还没到的阶段`)
    return false
  }
  if (pendingNextPartOf(target) !== null && stage !== 'verify' && stage !== 'fix') {
    // The Slice waits for review-render to hand the next implementation part over; any later-stage rule
    // (report/accept/review) must stay unspent until that part really exists.
    return false
  }
  if (status === BLOCKED_STATUS) {
    const kind = String(target.blockedReason?.kind ?? '')
    const fromStatus = String(target.blockedReason?.fromStatus ?? target.blockedReason?.previousStatus ?? '')
    if (stage === 'design' && kind === 'split') {
      // A design that asked for a split stops the Slice. The user may answer by dropping the design
      // altogether and giving the range directly: the stop is lifted and the Slice waits for one direct
      // start, which consumes the rule (the skip action itself never does).
      const scope = Array.isArray(options.paths) ? options.paths.filter((item) => typeof item === 'string' && item !== '') : []
      resolveStop(draft, sliceId, `用户跳过设计：${String(target.blockedReason?.detail ?? '')}`.slice(0, 200), at)
      target.blockedReason = null
      target.status = 'planned'
      if (scope.length > 0) target.scope = [...scope]
      notes.push(`# ${sliceId}：设计分片要求已经按用户要求放下；${scope.length > 0 ? `范围设为 ${scope.join('、')}，` : '范围还没给（slice-start 时要带 paths），'}`
        + '下一次 slice-start 会直接进实现（规则到那时消费）')
      return true
    }
    if (stage === 'fix' && ['fix-limit', 'budget', 'dispute'].includes(kind)) {
      if (isPlainObject(target.reviewRecovery) && recoveryReadyBindingOf(target).round === null) {
        warnings.push(`${sliceId} 恢复段的当前检查还没有同版本的已收审查；跳过修复不等于跳过必要复核，先给 Reviewer 加额度并完成复核`)
        return false
      }
      // The fix budget ran out (or a dispute stopped the round): the user may stop fixing and keep the
      // verified conclusions. Nothing already verified is dropped; open issues stay open. A non-final
      // part is parked for review-render exactly like an in-flight fix skip, because its next part still
      // has to be implemented before anything can be reported.
      if (hasNextPart(target)) {
        const parked = parkPendingNextPart(draft, target, 'fix', {
          at, action, userQuote: options.userQuote, role: 'tasker'
        })
        resolveStop(draft, sliceId, `用户跳过修复：${String(target.blockedReason?.detail ?? '')}`.slice(0, 200), at)
        target.blockedReason = null
        target.pendingNextPart.stage = 'fix'
        notes.push(`# ${sliceId}：修复按用户要求跳过（${BLOCKED_KIND_TEXT[kind] ?? kind}，${partTextOf(target)}，非末段）；`
          + `已经核实过的结论保留，这一片停在「${statusText(parked.status)}」，已标记待换段——下一步调用 review-render 继续下一段实施，不提前去报告`)
        if (parked.name !== '') notes.push(stopWriterText(sliceId, 'tasker', parked.name))
        return true
      }
      const entry = consumeSkip(draft, target, 'fix', { at, fromStatus: status, toStatus: 'report-ready', action })
      if (entry === null) return false
      resolveStop(draft, sliceId, `用户跳过修复：${String(target.blockedReason?.detail ?? '')}`.slice(0, 200), at)
      target.blockedReason = null
      target.status = 'report-ready'
      notes.push(`# ${sliceId}：修复按用户要求跳过（${BLOCKED_KIND_TEXT[kind] ?? kind}），已经核实过的结论保留，未解决的问题留在报告里；直接去报告`)
      return true
    }
    const kindText = BLOCKED_KIND_TEXT[kind] ?? (kind === '' ? '未知原因' : kind)
    warnings.push(`${sliceId} 现在停下来等用户决定（${kindText}），这次跳过没有替用户解除这个停；`
      + '先 resolve 再继续')
    return false
  }
  switch (stage) {
    case 'design':
      if (status === 'designing') {
        const name = invalidateDispatch(target, 'designer', at, 'skip-design')
        // The rule stays unspent: the next `slice-start` is the stage action that starts the direct
        // implementation, and it is the one that consumes it. `planned` is exactly the state that
        // action accepts, so the in-flight design really turns into one direct start.
        target.status = 'planned'
        target.blockedReason = null
        notes.push(`# ${sliceId}：在途的 Designer 派发已经作废，这一片回到「已排期」；下一次 slice-start 会直接进实现（只这一次，规则到那时才消费）`)
        if (name !== '') notes.push(stopWriterText(sliceId, 'designer', name))
        return true
      }
      if (status === 'designed') {
        warnings.push(`${sliceId} 的设计稿已经交过了；跳过设计只对还没有设计稿的阶段生效，设计稿还在`)
      }
      return false
    case 'design-confirm':
      if (status === 'designed') {
        notes.push(`# ${sliceId}：设计确认跳过已经登记；调用 design-confirm 时会消费它，不需要 userQuote（不会提前消费）`)
      }
      return false
    case 'baseline':
      if (status === 'designed' || status === 'implementing' || status === 'fixing'
        || status === 'checking' || status === 'checked') {
        if (isSliceBased(target)) {
          warnings.push(`${sliceId} 已经有基线快照了，跳过基线不会把它删掉；后面的比较照旧用这份基线`)
        } else {
          notes.push(`# ${sliceId}：基线跳过已经登记；design-confirm / check 真正到达时消费，不会提前建也不会提前消费`)
        }
      }
      return false
    case 'implementation':
      if (status === 'implementing' || status === 'fixing') {
        if (target.manualImplementation === true) return false
        const name = invalidateDispatch(target, 'tasker', at, 'skip-implementation')
        target.manualImplementation = true
        consume(status)
        notes.push(`# ${sliceId}：不再派 Tasker，这一片改为手动实现；改完后直接调 check（不要求交付文件）`)
        if (name !== '') notes.push(stopWriterText(sliceId, 'tasker', name))
        return true
      }
      if (status === 'planned' || status === 'designing' || status === 'designed') {
        notes.push(`# ${sliceId}：实现跳过已经登记；直启 / design-confirm 真正派发前消费它，届时不再派 Tasker`)
      }
      return false
    case 'build':
    case 'test':
      if (['implementing', 'fixing', 'checked', 'reviewing', 'verifying'].includes(status)) {
        notes.push(`# ${sliceId}：${stageTextOf(stage)}跳过已经登记；check 在写检查记录的同一事务里消费它`)
      }
      return false
    case 'check':
      if (status === 'implementing' || status === 'fixing') {
        notes.push(`# ${sliceId}：检查跳过已经登记；调用 check 采集只读材料时消费它，不判定通过、不要求交付文件`)
      } else if (status === 'checking') {
        // The request is not swallowed: the rule is already stored by the caller. The running check is
        // told to stop, and its write-back will find the revision moved, so this skip is never lost.
        const pending = isPlainObject(target.pendingCheck) ? target.pendingCheck : null
        const job = typeof pending?.jobId === 'string' && pending.jobId !== '' ? `（后台任务 ${pending.jobId}）` : ''
        notes.push(`# ${sliceId}：检查跳过已经登记，没有吞掉这个请求${job}；先停掉在途检查命令（job_kill 或等它结束），`
          + '再重新调用 check 只采集当前改动——在途那次的结果不能算这次检查（这次写入已经让它的写回过期）')
      } else if (status === 'checked' || status === 'review-ready') {
        warnings.push(`${sliceId} 已经检查过了（${statusText(status)}），跳过检查不会让它回到未检查`)
      }
      return false
    case 'review':
    case 'recheck': {
      const current = reviewStage(draft, target)
      if (stage !== current) {
        // A `review` rule is for the first review; a `recheck` rule is for the review after a fix.
        // The widening (a slice/module review rule covering rechecks) is already inside `skips`.
        return false
      }
      if (status === 'checked' || status === 'review-ready') {
        if (hasNextPart(target)) {
          // Only a non-final part goes back to `review-render`: the next part still has to be implemented,
          // and that entrance owns the hand-over. A single/final part keeps the plain contract below.
          const note = `# ${sliceId}：审查跳过已经登记（${partTextOf(target)}）；不直接去报告——review-render 会按跳过衔接下一段实施`
          if (!notes.includes(note)) notes.push(note)
          return false
        }
        const entry = consume('report-ready')
        if (entry === null) return false
        // The skipped entrance leaves a real review record bound to the last check of this part: the
        // report then shows which round the user skipped and on which measured change, never a pass.
        applyReviewSkipRecord(target, { stage: current, rule: entry, at, partId: usageKey(target) })
        target.status = 'report-ready'
        clearDispatchWatch(target, { role: 'reviewer' })
        notes.push(`# ${sliceId}：审查按用户要求跳过，不派 Reviewer；这一片直接去报告（未解决项要在报告里说清）`)
        return true
      }
      if (status === 'reviewing') {
        if (hasNextPart(target)) {
          // Void the running round, keep its problems, and let the review entrance hand the Slice to the
          // next part: the rule stays unspent so that entrance still sees the user's decision.
          voidReviewRound(target, { at, hook, reason: `用户跳过${stageTextOf(current)}` })
          const nextName = invalidateDispatch(target, 'reviewer', at, 'skip-review')
          target.status = 'checked'
          notes.push(`# ${sliceId}：在途审查已经作废（${partTextOf(target)}），未决问题保留；重新 review-render 会按跳过衔接下一段实施，不直接去报告`)
          if (nextName !== '') notes.push(stopWriterText(sliceId, 'reviewer', nextName))
          return true
        }
        const entry = consume('report-ready')
        if (entry === null) return false
        voidReviewRound(target, { at, hook, reason: `用户跳过${stageTextOf(current)}` })
        const name = invalidateDispatch(target, 'reviewer', at, 'skip-review')
        target.status = 'report-ready'
        notes.push(`# ${sliceId}：在途审查已经作废，未决问题保留，直接去报告`)
        if (name !== '') notes.push(stopWriterText(sliceId, 'reviewer', name))
        return true
      }
      return false
    }
    case 'verify':
      if (status === 'verifying') {
        if (hasNextPart(target)) {
          // A pending Designer arbitration is a dispatch of its own: the user's skip makes it void while
          // the original design records and the implementation board stay untouched. The unverified
          // problems are kept, and the next implementation part still has to run.
          const arbitration = voidPendingArbitration(target, at, 'skip-verify')
          // The next implementation part still has to run, so this part is parked for review-render
          // instead of reporting. The rule is spent, the problems stay, and later-stage rules wait.
          const parked = parkPendingNextPart(draft, target, 'verify', {
            at, action, userQuote: options.userQuote, role: 'reviewer'
          })
          if (arbitration !== null) {
            notes.push(arbitrationVoidTextOf(sliceId, arbitration))
            if (arbitration.name !== '') notes.push(stopWriterText(sliceId, 'designer', arbitration.name))
          }
          notes.push(`# ${sliceId}：问题核实按用户要求跳过（${partTextOf(target)}，非末段）；未核实的问题保留，`
            + `这一片停在「${statusText(parked.status)}」，已标记待换段——下一步调用 review-render 继续下一段实施，不提前去报告`)
          if (parked.name !== '') notes.push(stopWriterText(sliceId, 'reviewer', parked.name))
          return true
        }
        const entry = consume('report-ready')
        if (entry === null) return false
        const arbitration = voidPendingArbitration(target, at, 'skip-verify')
        const name = invalidateDispatch(target, 'reviewer', at, 'skip-verify')
        target.status = 'report-ready'
        if (arbitration !== null) {
          notes.push(arbitrationVoidTextOf(sliceId, arbitration))
          if (arbitration.name !== '') notes.push(stopWriterText(sliceId, 'designer', arbitration.name))
        }
        notes.push(`# ${sliceId}：问题核实按用户要求跳过；没核实的问题留在报告里，不能当成没事，直接去报告`)
        if (name !== '') notes.push(stopWriterText(sliceId, 'reviewer', name))
        return true
      }
      return false
    case 'fix':
      if (status === 'fixing') {
        if (hasNextPart(target)) {
          const parked = parkPendingNextPart(draft, target, 'fix', {
            at, action, userQuote: options.userQuote, role: 'tasker'
          })
          notes.push(`# ${sliceId}：修复按用户要求跳过（${partTextOf(target)}，非末段）；还没解决的问题保留，`
            + `这一片停在「${statusText(parked.status)}」，已标记待换段——下一步调用 review-render 继续下一段实施，不提前去报告`)
          if (parked.name !== '') notes.push(stopWriterText(sliceId, 'tasker', parked.name))
          return true
        }
        const entry = consume('report-ready')
        if (entry === null) return false
        const name = invalidateDispatch(target, 'tasker', at, 'skip-fix')
        target.status = 'report-ready'
        notes.push(`# ${sliceId}：修复按用户要求跳过；还没解决的问题留在报告里，直接去报告`)
        if (name !== '') notes.push(stopWriterText(sliceId, 'tasker', name))
        return true
      }
      return false
    case 'report':
      if (status === 'reviewed' || status === 'report-ready' || status === 'delivered') {
        const reported = status === 'delivered'
        const entry = consume('accept-ready')
        if (entry === null) return false
        target.status = 'accept-ready'
        notes.push(reported
          ? `# ${sliceId}：报告已经写过，但用户决定不按报告交付：这一片直接可以验收，报告文件保留在模块目录里`
          : `# ${sliceId}：报告按用户要求跳过，这一片直接可以验收；跳过的阶段和未解决项要在验收前跟用户说清`)
        return true
      }
      return false
    case 'accept':
      if (status === 'delivered' || status === 'accept-ready') {
        const entry = consume('finished')
        if (entry === null) return false
        target.status = 'finished'
        notes.push(`# ${sliceId}：验收按用户要求跳过；这一片结束但不记验收，模块可以用 close 结束（不能当成已验收）`)
        return true
      }
      return false
    default:
      return false
  }
}

/**
 * One sentence for a stage whose rule was registered but whose own action will consume it later.
 * @param stage - the stage name
 * @param status - the Slice status the rule was registered in
 * @returns the sentence, or null when the generic "not reached yet" wording is right
 */
function registrationNoteOf(stage, status) {
  if (stage === 'report' || stage === 'accept') return null
  if (stage === 'review' || stage === 'recheck') {
    return `${stageTextOf(stage)}跳过已经登记；到达那一轮审查时消费它（一次规则只跳一轮）`
  }
  if (stage === 'design') {
    return '设计跳过已经登记；下一次 slice-start 会直接进实现（设计规则到那时消费，不会提前消耗）'
  }
  if (stage === 'design-confirm') {
    return '设计确认跳过已经登记；design-confirm 真正到达时消费，不需要 userQuote（不会提前消费）'
  }
  if (stage === 'baseline') {
    return '基线跳过已经登记；design-confirm / check 真正到达时消费（不会提前建、也不会提前消费）'
  }
  if (stage === 'implementation') {
    return '实现跳过已经登记；直启 / design-confirm 真正派发前消费它，届时不再派 Tasker'
  }
  if (stage === 'build' || stage === 'test') {
    return `${stageTextOf(stage)}跳过已经登记；check 在写检查记录的同一事务里消费`
  }
  if (stage === 'check') {
    return '检查跳过已经登记；调用 check 采集只读材料时消费它'
  }
  if (stage === 'verify') return '核实跳过已经登记；验证那一轮真正到达时消费'
  if (stage === 'fix') return '修复跳过已经登记；真的进入修复轮时消费'
  return `${stageTextOf(stage)}跳过已经登记；到达这一步时由对应动作消费`
}

/**
 * Walk every Slice that has a due skipped stage and apply it, in one pass. Stages are applied until
 * nothing more is due, so a Slice that skips review and report in one call goes from checked to
 * accept-ready without a second call.
 * @param draft - the module draft inside an `updateModule` mutation
 * @param options - `{ at, action, onlySliceId, notes, warnings, hook, reviewStage }`
 * @returns true when the document changed
 */
export function advanceDueSkips(draft, options) {
  const { at, action, onlySliceId = null, notes, warnings, hook } = options
  const reviewStage = typeof options.reviewStage === 'function' ? options.reviewStage : reviewStageOf
  const stepOptions = { at, action, notes, warnings, hook, reviewStage }
  let changed = false
  const slices = Array.isArray(draft.slices) ? draft.slices : []
  for (const target of slices) {
    if (onlySliceId !== null && String(target?.id ?? '') !== String(onlySliceId)) continue
    // A Slice being suspended or suspended never advances through a skip: the pause freezes its stage
    // until resume re-checks the scene. The store guard enforces the same invariant one level down.
    if (suspensionStateOf(target) !== 'none') continue
    // A Slice parked for its next part is waiting for review-render, not for the supervisor.
    if (pendingNextPartOf(target) !== null) continue
    let sliceChanged = false
    let guard = 0
    for (;;) {
      guard += 1
      if (guard > 6) break
      const status = String(target.status ?? '')
      const step = (stage) => applySkippedStage(draft, target, stage, stepOptions)
      let progressed = false
      if (status === 'designing' && skips(draft, target, 'design')) {
        progressed = step('design')
      } else if (status === 'checked' || status === 'review-ready' || status === 'reviewing') {
        const stage = reviewStage(draft, target)
        if (skips(draft, target, stage)) progressed = step(stage)
      } else if (status === 'verifying' && skips(draft, target, 'verify')) {
        progressed = step('verify')
      } else if (status === 'fixing' && skips(draft, target, 'fix')) {
        // A `recheck` rule is not due while the fix round runs: the fix must still finish first.
        progressed = step('fix')
      } else if ((status === 'implementing' || status === 'fixing')
        && skips(draft, target, 'implementation') && target.manualImplementation !== true) {
        progressed = step('implementation')
      } else if ((status === 'reviewed' || status === 'report-ready' || status === 'delivered')
        && skips(draft, target, 'report')) {
        progressed = step('report')
      } else if ((status === 'delivered' || status === 'accept-ready') && skips(draft, target, 'accept')) {
        progressed = step('accept')
      }
      if (!progressed) break
      sliceChanged = true
    }
    if (sliceChanged) changed = true
  }
  return changed
}

/**
 * One "what to do now" sentence for a Slice after a skip was applied.
 * @param draft - the module draft after the change
 * @param slice - the Slice after the change
 * @returns a Chinese sentence without a trailing period, or null
 */
function nextTextOf(draft, slice) {
  const marker = pendingNextPartOf(slice)
  if (marker !== null) {
    if (marker.stage === 'verify') {
      const blockers = deliveryVerifySkipBlockersOf(slice)
      if (blockers.length > 0) {
        return `上一段核实虽已按用户要求跳过，但本段还有 ${blockers.length} 个未收口项：直接 review-render 会在换段前停下，`
          + '先带 userQuote 调用 review-recover 返回本段核实并收口（或放弃这一片），未决项不会被当成通过'
      }
    }
    return `上一段${stageTextOf(marker.stage)}已按用户要求跳过：调用 review-render 继续下一段实施（标记 ${String(marker.part ?? '')} 待它删除，之前不要报告/验收）`
  }
  const status = String(slice?.status ?? '')
  if (status === 'planned') {
    // A registered design skip means the next start is a direct one, and `slice-start` will consume it.
    const plan = skips(draft, slice, 'design')
      ? '带 paths 调用 slice-start 直接进实现（规则到那时才消费）'
      : 'slice-start 开始设计'
    // A Slice sent back to planned after a skipped design or a workflow change keeps the protocol it
    // started under; the start boundary reads the records a real start wrote, so none is added here.
    if (!isConvergent(slice) && sliceHasStarted(slice)) {
      return `${plan}；这一片以前派过，重新开始沿用原协议，不会升级成新策略`
    }
    return plan
  }
  if (status === 'designing') return '等 Designer 交设计稿，然后调用 design-ingest；要先停就 skip design'
  if (status === 'designed') {
    return skips(draft, slice, 'design-confirm')
      ? '直接 design-confirm（不需要 userQuote，它会消费跳过规则）'
      : '和用户确认设计稿后 design-confirm'
  }
  if (status === 'implementing') {
    // A failed check with no child in flight (including old `retryLimit: true` records) is not a hard
    // cap: the Lead decides the next step and can always re-check the same delivery afterwards.
    if (failedCheckNeedsDecisionOf(slice)) {
      return '上一次检查没通过，当前没有执行者在途：下一步由 Lead 决定（续修、换人，或让执行 Lead 做代码勘察与根因定位、'
        + '技术 Lead 定技术裁决/修复方案；也可以问用户）；处理完对原交付重新 check'
    }
    return slice?.manualImplementation === true
      ? '自己实现后调用 check（不要求交付文件）'
      : '等 Tasker 交回文件后调用 check'
  }
  if (status === 'review-ready') return 'review-render 审查当前真实改动（没有机器检查结论，材料不是通过）'
  if (status === 'checked') {
    const stage = reviewStageOf(draft, slice)
    return skips(draft, slice, stage)
      ? 'review-render 会按用户跳过处理（多段时先衔接下一段，末段才去报告）'
      : 'review-render 安排这一轮审查'
  }
  if (status === 'reviewing') return '等 Reviewer 交结果，然后 review-ingest'
  if (status === 'verifying') {
    // The new protocol hands the technical judgment to the plugin's rules, the Reviewer and the
    // Designer; the Lead only dispatches and receives, so the wording never asks it to conclude itself.
    if (isConvergent(slice)) {
      const arbitration = pendingArbitrationOf(slice)
      if (arbitration !== null) {
        const round = Number.isInteger(arbitration.round) ? `第 ${arbitration.round} 轮` : '这一轮'
        return `等 Designer 技术裁决交回（${round}），收到回执后调用 review-verify 核对，Lead 不自己写技术结论`
      }
      return '调用 review-verify 按插件提示推进核实或裁决（Lead 不自己写技术结论）；收到回执再调用它核对'
    }
    return '核实阻塞项后 review-verify'
  }
  if (status === 'fixing') {
    if (failedCheckNeedsDecisionOf(slice)) {
      return '上一次检查没通过，当前没有执行者在途：下一步由 Lead 决定（续修、换人，或让执行 Lead 做代码勘察与根因定位、'
        + '技术 Lead 定技术裁决/修复方案；也可以问用户）；处理完对原交付重新 check'
    }
    return '等 Tasker 交回修复后 check'
  }
  if (status === 'report-ready') return 'report 生成阶段报告（把跳过和未解决项写清）'
  if (status === 'reviewed') return 'report 生成阶段报告'
  if (status === 'accept-ready') return 'accept 验收（验收前把跳过和未解决项跟用户说清）'
  if (status === 'delivered') return '让用户看报告后 accept'
  if (status === 'finished') return '这一片结束但没验收，可以 close 结束模块，不能当成已验收'
  return null
}

/**
 * The Slices a due skip would push to `finished` in this very call.
 *
 * Ending a Slice without an acceptance is not a way around the final re-verification, so the Slices that
 * would really end have to be found from the draft the skip produces - not from a status string of the
 * document that was read before.
 * @param before - the module document before the skip
 * @param after - the draft the skip produced
 * @returns the ids of the Slices that were not `finished` before and would be `finished` now
 */
function endingSliceIdsOf(before, after) {
  const beforeStatus = new Map((Array.isArray(before?.slices) ? before.slices : [])
    .map((slice) => [String(slice?.id ?? ''), String(slice?.status ?? '')]))
  return (Array.isArray(after?.slices) ? after.slices : [])
    .filter((slice) => String(slice?.status ?? '') === 'finished'
      && beforeStatus.get(String(slice?.id ?? '')) !== 'finished')
    .map((slice) => String(slice?.id ?? ''))
}

/**
 * Ask the final re-verification about every Slice a skip would end without an acceptance.
 *
 * An old-protocol Slice is left alone: the delivery helper answers `applies: false` for it, so the old
 * two generations keep exactly the behaviour they had.
 * @param options - `{ moduleDir, module, sliceIds, context }`
 * @returns `{ blocked, gates }`; `blocked` is `[{ sliceId, gaps, items, notes }]`
 */
async function endingFinalCheckOf({ moduleDir, module, sliceIds, context }) {
  const blocked = []
  const gates = []
  for (const sliceId of sliceIds) {
    const live = findSlice(module, sliceId)
    const finalCheck = await deliveryFinalCheckOf({ moduleDir, module, slice: live, sliceId, context, checkTree: true })
    if (!finalCheck.applies) continue
    if (finalCheck.gaps.length > 0) {
      blocked.push({ sliceId, gaps: finalCheck.gaps, items: finalCheck.items, notes: finalCheck.notes })
    } else if (finalCheck.gate !== null) {
      gates.push(finalCheck.gate)
    }
  }
  return { blocked, gates }
}

/**
 * The `beforeSelect` hook that asks the same question again inside the lock, once per publish attempt.
 * @param options - `{ moduleDir, context, sliceIds }`
 * @returns the hook, or null when no Slice would end
 */
function endingFinalSelectOf({ moduleDir, context, sliceIds }) {
  if (sliceIds.length === 0) return null
  return async (selection = {}) => {
    const locked = selection?.original ?? null
    if (locked === null) throw new Error(`${PREFIX}写之前读不到锁内的源记录，不能确认这些片现在还能结束`)
    const again = await endingFinalCheckOf({ moduleDir, module: locked, sliceIds, context })
    if (again.blocked.length > 0) {
      const error = new Error(`${PREFIX}结束前的末次复核没有通过，这次没有写状态：`
        + again.blocked.map((item) => `${item.sliceId}：${item.gaps.join('；')}`).join('｜'))
      error.finalCheckBlocked = again.blocked
      throw error
    }
  }
}

/**
 * Action `skip`: the user says one or more stages are not needed. The stage vocabulary, the scope and
 * the user's own words are stored; a stage that is due right now is applied in the same write, a
 * later one waits until its own action reaches it.
 * @param params - `{ moduleDir, stages, skipScope, sliceId, userQuote }`
 * @param context - action context
 * @returns the action result with the stored rule ids and the next step
 */
export async function skip(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const stages = validateStages(params.stages)
  const skipScope = validateScope(params.skipScope)
  const userQuote = requireText(params, 'userQuote', 'userQuote（跳过阶段必须带用户原话）')
  const rawSliceId = typeof params.sliceId === 'string' && params.sliceId.trim() !== ''
    ? params.sliceId.trim()
    : null
  const sliceStages = stages.filter((stage) => !MODULE_STAGES.includes(stage))
  const moduleStages = stages.filter((stage) => MODULE_STAGES.includes(stage))
  const current = await readModule(moduleDir)
  if (moduleSuspendedOf(current)) {
    fail('模块里有挂起或停写待核的片：暂停期间不能登记 skip 改动流程或跳过规则；先 resume 恢复原片')
  }
  const slices = Array.isArray(current.slices) ? current.slices : []
  const target = rawSliceId === null ? null : findSlice(current, rawSliceId)
  // A rule that names no Slice may only be module wide. Registering a `once` / `slice` rule for a Slice
  // stage without an id would let one Slice's skip cover whichever other Slice reached the stage
  // first, so with Slices already planned the caller must name one. A pure module-level stage needs no
  // Slice: the outline side's helper only applies those rules to the module itself.
  if (sliceStages.length > 0 && skipScope !== 'module' && rawSliceId === null && slices.length > 0) {
    fail(`这个模块已经有 ${slices.length} 片，skipScope 是「${SKIP_SCOPE_TEXT[skipScope]}」，必须用 sliceId 指明是哪一片；`
      + '要给所有片跳过就传 skipScope: module')
  }
  if (skipScope === 'slice' && rawSliceId === null) {
    fail('skipScope: slice 必须同时写 sliceId：这一片一直有效的作用域在还没有大纲时没有片可以绑定，'
      + '要先跳过一次用 once，或者给整个模块用 module')
  }
  const paths = validatePaths(params.paths)
  const at = currentTime(context)
  // The timer of every dispatch that an applied stage may void is kept beside the write: once the watch
  // is gone, nothing else could cancel the reminder it scheduled.
  const watchTimers = new Map()
  for (const slice of slices) {
    if (rawSliceId !== null && String(slice?.id ?? '') !== rawSliceId) continue
    const scheduleId = dispatchWatchScheduleIdOf(slice)
    if (scheduleId !== null) watchTimers.set(String(slice.id ?? ''), scheduleId)
  }
  const notes = []
  const warnings = []
  let records = []
  let moduleOutcome = null
  // One draft mutation, used twice: on a copy to learn which Slices this call would really end, and
  // inside the write. A Slice that would be pushed to `finished` has to pass the final re-verification
  // first - skipping the acceptance ends a Slice, it does not accept it, and it must not be a way around
  // the last check.
  const applySkipDraft = (draft, draftNotes, draftWarnings) => {
    const draftRecords = recordSkip(draft, {
      stages, scope: skipScope, sliceId: rawSliceId, userQuote, at, source: 'skip'
    })
    let draftModuleOutcome = null
    // Module-level stages (alignment / outline / outline-approve) are the outline side's business: its
    // helper moves the outline and the direct start inside this same write and marks the rules spent.
    if (moduleStages.length > 0) {
      draftModuleOutcome = applyModuleStageSkip(draft, {
        stages: moduleStages,
        ruleIds: draftRecords.filter((record) => MODULE_STAGES.includes(record.stage)).map((record) => record.id),
        userQuote,
        at,
        source: 'skip'
      })
      for (const note of Array.isArray(draftModuleOutcome?.notes) ? draftModuleOutcome.notes : []) {
        if (typeof note === 'string' && note !== '') draftNotes.push(note)
      }
      for (const warning of Array.isArray(draftModuleOutcome?.warnings) ? draftModuleOutcome.warnings : []) {
        if (typeof warning === 'string' && warning !== '') draftWarnings.push(warning)
      }
    }
    const onlySliceId = rawSliceId === null ? null : rawSliceId
    const stepOptions = {
      at,
      action: 'skip',
      notes: draftNotes,
      warnings: draftWarnings,
      hook: reviewSkipMutation,
      reviewStage: reviewStageOf,
      paths
    }
    let changed = advanceDueSkips(draft, { ...stepOptions, onlySliceId })
    // The supervisor only knows the stages a running plan walks through. A stop or a running check is
    // not one of those states, yet a matching skip may be the answer to it: the requested stages are
    // applied directly here, and `applySkippedStage` records what was left for its own action.
    const notedStages = []
    if (rawSliceId !== null) {
      const targetDraft = (draft.slices ?? []).find((slice) => String(slice?.id ?? '') === rawSliceId)
      if (targetDraft !== undefined) {
        for (const stage of sliceStages) {
          const before = draftNotes.length
          if (applySkippedStage(draft, targetDraft, stage, stepOptions)) changed = true
          if (draftNotes.length > before) notedStages.push(stage)
        }
      }
    }
    if (skipScope === 'module') {
      // A module wide rule reaches every Slice, so every due one is applied; the remaining stages are
      // named once instead of per Slice.
      const applied = new Set(draftRecords.map((record) => record.stage))
      for (const stage of stages) {
        if (applied.has(stage) || MODULE_STAGES.includes(stage)) continue
        const line = registrationNoteOf(stage, String((draft.slices ?? [])[0]?.status ?? ''))
        if (line !== null && !draftNotes.includes(line)) draftNotes.push(line)
      }
    }
    return {
      ids: draftRecords.map((record) => record.id),
      changed: changed || draftModuleOutcome?.changed === true,
      moduleNext: typeof draftModuleOutcome?.next === 'string' ? draftModuleOutcome.next : '',
      notedStages,
      records: draftRecords,
      moduleOutcome: draftModuleOutcome
    }
  }
  // The probe tells which Slices this call would end; a Slice that would be ended without an acceptance
  // has to pass the final re-verification first. A gap refuses the whole call: nothing is written, not
  // even the skip record.
  const probe = structuredClone(current)
  const probeOutcome = applySkipDraft(probe, [], [])
  const endingIds = endingSliceIdsOf(current, probe)
  const endingCheck = await endingFinalCheckOf({ moduleDir, module: current, sliceIds: endingIds, context })
  if (endingCheck.blocked.length > 0) {
    const gaps = endingCheck.blocked.flatMap((item) => item.gaps)
    return {
      ok: false,
      needsUser: true,
      action: 'skip',
      blocked: endingCheck.blocked,
      gaps,
      reason: gaps.join('；'),
      text: [
        '这次跳过没有生效：它会把下面的片直接结束，而结束前必须再核一次现场、候选、政策、必需原件、停写和授权（缺口只出说明，不写状态）：',
        ...endingCheck.blocked.flatMap((item) => [
          `# ${item.sliceId}`, ...item.gaps.map((gap) => `- ${gap}`)
        ]),
        ...(probeOutcome.changed ? [] : ['（这次调用本来也不会改变任何状态）'])
      ].join('\n')
    }
  }
  const skipWriteOptions = endingIds.length === 0
    ? undefined
    : finalWriteOptionsOf({
      gates: endingCheck.gates,
      beforeSelect: endingFinalSelectOf({ moduleDir, context, sliceIds: endingIds })
    })
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const outcome = applySkipDraft(draft, notes, warnings)
    records = outcome.records
    moduleOutcome = outcome.moduleOutcome
    return {
      ids: outcome.ids,
      changed: outcome.changed,
      moduleNext: outcome.moduleNext,
      notedStages: outcome.notedStages
    }
  }, skipWriteOptions)
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  const targetAfter = rawSliceId === null ? null : (updated.module.slices ?? []).find((slice) => String(slice?.id ?? '') === rawSliceId)
  if (targetAfter !== null && targetAfter !== undefined && rawSliceId !== null) {
    const touched = new Set((targetAfter.skippedStages ?? []).map((entry) => entry.stage))
    const explained = new Set(Array.isArray(updated.result?.notedStages) ? updated.result.notedStages : [])
    for (const stage of sliceStages) {
      if (touched.has(stage) || explained.has(stage) || MODULE_STAGES.includes(stage)) continue
      const line = registrationNoteOf(stage, String(targetAfter.status ?? ''))
      if (line !== null) notes.push(`# ${rawSliceId}：${line}`)
    }
  }
  for (const [sliceId, scheduleId] of watchTimers) {
    const sliceAfter = (updated.module.slices ?? []).find((slice) => String(slice?.id ?? '') === sliceId) ?? null
    if (dispatchWatchScheduleIdOf(sliceAfter) === scheduleId) continue
    const outcome = await cancelClearedReminder({
      context, agent: context?.exec?.agent, previousScheduleId: scheduleId, sliceAfter
    })
    if (outcome?.state === 'cancel-failed') {
      warnings.push(`到点提醒 ${scheduleId} 没取消掉（${reasonOf(outcome?.result?.reason ?? outcome?.result ?? '未知错误')}）；`
        + '它到点还会叫你一次，可以在 schedule 里手动删掉')
    }
  }
  const subject = rawSliceId === null ? '整个模块' : `${rawSliceId}，${SKIP_SCOPE_TEXT[skipScope]}`
  const lines = [
    `已按用户要求跳过${stages.map((stage) => stageTextOf(stage)).join('、')}（${subject}），原话已记下：${records.map((record) => record.id).join('、')}。`
  ]
  if (notes.length === 0) {
    lines.push('这些阶段还没到，已经登记；到那个阶段时由对应动作消费，不会提前跳过现在没到的环节。')
  } else {
    lines.push(...notes)
  }
  const nextLine = targetAfter === null || targetAfter === undefined ? null : nextTextOf(updated.module, targetAfter)
  if (nextLine !== null) lines.push(`# ${String(targetAfter.id ?? '')} 下一步：${nextLine}`)
  for (const warning of warnings) lines.push(`提醒：${warning}。`)
  lines.push('下一步：status 看现在能做什么，或者 unskip 撤销还没用掉的跳过。')
  return {
    ok: true,
    action: 'skip',
    skipIds: records.map((record) => record.id),
    stages,
    skipScope,
    changed: updated.result?.changed === true,
    ...(updated.result?.moduleNext === '' ? {} : { moduleNext: updated.result?.moduleNext }),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Action `unskip`: revoke skip records that are still in force. The stages already skipped stay in the
 * history and the statuses they produced are not turned back: the user's earlier words stay true.
 * @param params - `{ moduleDir, skipId, stages, sliceId, userQuote }`
 * @param context - action context
 * @returns the action result with the revoked rule ids
 */
export async function unskip(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote', 'userQuote（撤销跳过必须带用户原话）')
  const skipId = typeof params.skipId === 'string' && params.skipId.trim() !== '' ? params.skipId.trim() : null
  const stages = params.stages === undefined ? [] : validateStages(params.stages)
  const rawSliceId = typeof params.sliceId === 'string' && params.sliceId.trim() !== ''
    ? params.sliceId.trim()
    : null
  if (skipId === null && stages.length === 0) fail('撤销跳过要写 skipId，或者写 stages 指明撤销哪些阶段的跳过')
  const current = await readModule(moduleDir)
  if (moduleSuspendedOf(current)) {
    fail('模块里有挂起或停写待核的片：暂停期间不能撤销 skip 改动跳过规则；先 resume 恢复原片')
  }
  if (rawSliceId !== null) findSlice(current, rawSliceId)
  const at = currentTime(context)
  const revoked = await updateModule(moduleDir, current.revision, (draft) => {
    const rules = revokeSkip(draft, {
      ruleId: skipId, stages: stages.length === 0 ? null : stages, sliceId: rawSliceId, userQuote, at
    })
    if (rules.length === 0) {
      throw new Error(`${PREFIX}没有找到还能撤销的跳过记录（${skipId !== null ? `skipId ${skipId}` : `阶段 ${stages.join('、')}`}）；`
        + '可能已经撤销，或者已经用掉了（用掉的记录只能看历史，不能还原）')
    }
    return rules.map((rule) => ({ id: String(rule.id ?? ''), stage: String(rule.stage ?? '') }))
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: revoked.module, at })
  })
  const items = Array.isArray(revoked.result) ? revoked.result : []
  const lines = [
    `已撤销跳过：${items.map((item) => `${item.id}（${stageTextOf(item.stage)}）`).join('、')}。`,
    '已经跳过并记下的阶段不还原，状态也不回退；撤销只对还没用掉、还没到的规则生效。',
    '下一步：status 看现在能做什么。'
  ]
  return {
    ok: true,
    action: 'unskip',
    revoked: items,
    text: withDocWarning(lines.join('\n'), revoked.docWarning)
  }
}

/**
 * Action `upgrade`: the user moves the module to another flow mode. Baselines, accepted Slices and every
 * skip record already applied stay exactly as they are; the new mode only decides what happens next.
 * @param params - `{ moduleDir, workflow, userQuote }`
 * @param context - action context
 * @returns the action result with the old and the new mode
 */
export async function upgrade(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote', 'userQuote（换流程模式必须带用户原话）')
  const wanted = normalizeMode(params.workflow)
  if (wanted === null) fail('参数 workflow 只能是 auto / A1 / A2 / B / C 之一')
  const current = await readModule(moduleDir)
  if (typeof current.closedAt === 'string' && current.closedAt !== '') {
    fail(`这个模块已经结束了（${current.closedAt}）；要重新开始请用 replan`)
  }
  if (moduleSuspendedOf(current)) {
    fail('模块里有挂起或停写待核的片：暂停期间不能 upgrade 换流程模式；先 resume 恢复原片')
  }
  const before = modeOf(current, null)
  if (before === wanted) fail(`这个模块现在就是 ${wanted}，不需要 upgrade；要换说法用 decide 记一条决定`)
  const at = currentTime(context)
  const notes = []
  const warnings = []
  // The timer of every design dispatch that this mode change invalidates is kept beside the write: once
  // its watch is gone, nothing else could cancel the reminder it scheduled.
  const watchTimers = []
  for (const slice of Array.isArray(current.slices) ? current.slices : []) {
    if (String(slice?.status ?? '') !== 'designing') continue
    const scheduleId = dispatchWatchScheduleIdOf(slice)
    if (scheduleId !== null) watchTimers.push({ sliceId: String(slice.id ?? ''), scheduleId })
  }
  const changed = await updateModule(moduleDir, current.revision, (draft) => {
    const history = Array.isArray(draft.workflowHistory) ? [...draft.workflowHistory] : []
    history.push({ from: before, to: wanted, userQuote, at })
    draft.workflowHistory = history
    draft.workflow = wanted
    // A design dispatch that is still out was prepared under the old mode; the new mode must be allowed
    // to dispatch its own design instead of receiving that old result. Only `designing` Slices are
    // touched: a confirmed design, a baseline, a check record or an acceptance is never rewritten here.
    const invalidated = []
    for (const target of Array.isArray(draft.slices) ? draft.slices : []) {
      if (String(target?.status ?? '') !== 'designing') continue
      const sliceId = String(target.id ?? '')
      const external = isPlainObject(target.designDispatch)
      const name = invalidateDispatch(target, 'designer', at, 'mode-change')
      target.status = 'planned'
      target.blockedReason = null
      // A legacy per-Slice design waiver is an earlier user decision, not part of the old dispatch; it is
      // left exactly as it is (and its own history is never rewritten by a mode change).
      const waived = isPlainObject(target.waiver) && target.waiver.byUser === true
      invalidated.push({ id: sliceId, external, name, waived })
    }
    // The outline side owns what the new mode needs in the plan (direct S01, approval skip, a draft
    // outline going back to none); this write only stores the mode and its history. It runs after the
    // reset, so a voided design is judged as "not started" instead of being reported as kept.
    const outcome = applyWorkflowUpgrade(draft, { from: before, to: wanted, userQuote, at })
    for (const note of Array.isArray(outcome?.notes) ? outcome.notes : []) {
      if (typeof note === 'string' && note !== '') notes.push(note)
    }
    for (const warning of Array.isArray(outcome?.warnings) ? outcome.warnings : []) {
      if (typeof warning === 'string' && warning !== '') warnings.push(warning)
    }
    return {
      from: before,
      to: wanted,
      directStart: outcome?.directStart === true,
      invalidated
    }
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: changed.module, at })
  })
  const invalidatedSlices = Array.isArray(changed.result?.invalidated) ? changed.result.invalidated : []
  for (const entry of invalidatedSlices) {
    if (entry.name !== '') notes.push(stopWriterText(entry.id, 'designer', entry.name))
    if (entry.waived) {
      notes.push(`# ${entry.id}：换模式后，这一片原来豁免设计的在途状态结束，回到「已排期」；`
        + '豁免记录保留不动，下一步用 slice-start 按新模式重新开始')
      continue
    }
    notes.push(`# ${entry.id}：换模式后，之前${entry.external ? '外部（Auto 等）' : '内置'}的设计派发已经作废，旧结果不能再收（design-ingest 会拒），`
      + '这一片回到「已排期」；下一步用 slice-start 按新模式重新派设计')
  }
  // Cancel the reminders that belonged to the voided design dispatches.
  for (const { sliceId, scheduleId } of watchTimers) {
    const sliceAfter = (changed.module?.slices ?? []).find((slice) => String(slice?.id ?? '') === sliceId) ?? null
    if (dispatchWatchScheduleIdOf(sliceAfter) === scheduleId) continue
    const outcome = await cancelClearedReminder({
      context, agent: context?.exec?.agent, previousScheduleId: scheduleId, sliceAfter
    })
    if (outcome?.state === 'cancel-failed') {
      warnings.push(`到点提醒 ${scheduleId} 没取消掉（${reasonOf(outcome?.result?.reason ?? outcome?.result ?? '未知错误')}）；`
        + '它到点还会叫你一次，可以在 schedule 里手动删掉')
    }
  }
  const directStart = changed.result?.directStart === true
  const moduleAfter = await readModule(moduleDir)
  const kept = (Array.isArray(moduleAfter.slices) ? moduleAfter.slices : []).filter((slice) => slice?.status !== 'planned')
  const lines = [
    `流程模式已从 ${modeTextOf(before)} 换成 ${modeTextOf(wanted)}，原话已经记下。`,
    '已有的基线、验收、审查记录和已经生效的跳过都不动，也不会因为换模式被重做。'
  ]
  if (directStart) {
    lines.push('这个模块还没有大纲和 Slice，已经按新模式准备好 S01：直接 slice-start 开始这一片，不用再写阶段大纲。')
  }
  if (invalidatedSlices.length > 0) {
    lines.push(`换模式前还在设计中的 ${invalidatedSlices.length} 片已经回到「已排期」：${invalidatedSlices.map((entry) => entry.id).join('、')}；`
      + '它们的设计要按新模式重新派。')
  }
  if (kept.length > 0) {
    lines.push(`已经在进行的 Slice 保持现状：${kept.map((slice) => `${String(slice.id ?? '')}（${statusText(slice.status)}）`).join('、')}；新模式从还没开工的部分开始生效。`)
  }
  if (wanted === 'C' && invalidatedSlices.length > 0) {
    lines.push('进入 C 后按完整流程走：重新 slice-start 会正常派 Designer 出设计稿，再 design-confirm 取基线。')
  }
  lines.push(...notes.filter((note) => !lines.includes(note)))
  for (const warning of warnings) lines.push(`提醒：${warning}。`)
  lines.push('下一步：status 看看新模式下的下一步。')
  return {
    ok: true,
    action: 'upgrade',
    from: before,
    to: wanted,
    text: withDocWarning(lines.join('\n'), changed.docWarning)
  }
}

/**
 * The supervisor the tool entry runs around every action: a skip registered ahead of time is applied
 * the moment its stage becomes due.
 *
 * It only ever applies decisions already on record, so an action that failed or was refused is not
 * turned into progress: the tool entry decides when to call it, and a call that changes nothing
 * writes nothing.
 * @param moduleDir - absolute module directory
 * @param options - `{ sliceId }` to look at one Slice, or nothing for every Slice
 * @param context - action context
 * @returns `{ changed, notes, text }`; `text` is the Chinese note for the answer, '' when nothing moved
 */
export async function advanceSkipped(moduleDir, options = {}, context = {}) {
  let current
  try {
    current = await readModule(moduleDir)
  } catch {
    // The action's own answer already reports a document it cannot read.
    return { changed: false, notes: [], text: '' }
  }
  const slices = Array.isArray(current.slices) ? current.slices : []
  if (slices.length === 0) return { changed: false, notes: [], text: '' }
  const onlySliceId = typeof options?.sliceId === 'string' && options.sliceId.trim() !== ''
    ? options.sliceId.trim()
    : null
  const at = currentTime(context)
  const notes = []
  const warnings = []
  // Ask a copy first: a call that would move nothing must not write, or every action would bump the
  // revision for no change and a reader would see state churn that never happened.
  // While a Slice is suspended the module-level half of the supervisor stays quiet too: consuming a
  // module skip rule or rewriting the outline would change the scene the suspended Slice resumes into.
  const modulePaused = moduleSuspendedOf(current)
  const probe = structuredClone(current)
  const moduleProbe = modulePaused
    ? { changed: false, notes: [], warnings: [], next: '' }
    : applyModuleStageSkip(probe, { at, source: 'advance' })
  const wouldChange = advanceDueSkips(probe, {
    at,
    action: 'advance',
    onlySliceId,
    notes: [],
    warnings: [],
    hook: reviewSkipMutation,
    reviewStage: reviewStageOf
  }) || moduleProbe?.changed === true
  if (!wouldChange) return { changed: false, notes: [], text: '' }
  // A Slice this pass would end without an acceptance has to pass the final re-verification first: the
  // supervisor applies the user's own recorded decision, and that decision is not an acceptance.
  const endingIds = endingSliceIdsOf(current, probe)
  const endingCheck = await endingFinalCheckOf({ moduleDir, module: current, sliceIds: endingIds, context })
  if (endingCheck.blocked.length > 0) {
    return {
      changed: false,
      notes: [],
      blocked: endingCheck.blocked,
      text: [
        '进度衔接没有生效：下面这些片会被直接结束，而结束前必须再核一次现场、候选、政策、必需原件、停写和授权（缺口只出说明，不写状态）：',
        ...endingCheck.blocked.flatMap((item) => [`# ${item.sliceId}`, ...item.gaps.map((gap) => `- ${gap}`)])
      ].join('\n')
    }
  }
  const advanceWriteOptions = endingIds.length === 0
    ? undefined
    : finalWriteOptionsOf({
      gates: endingCheck.gates,
      beforeSelect: endingFinalSelectOf({ moduleDir, context, sliceIds: endingIds })
    })
  try {
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      // A module-level rule that became due (the outline was imported, the module entered a direct
      // mode) is applied once, before the Slice walk: it may create the first Slice itself.
      const moduleOutcome = modulePaused
        ? { changed: false, notes: [], warnings: [], next: '' }
        : applyModuleStageSkip(draft, { at, source: 'advance' })
      for (const note of Array.isArray(moduleOutcome?.notes) ? moduleOutcome.notes : []) {
        if (typeof note === 'string' && note !== '') notes.push(note)
      }
      for (const warning of Array.isArray(moduleOutcome?.warnings) ? moduleOutcome.warnings : []) {
        if (typeof warning === 'string' && warning !== '') warnings.push(warning)
      }
      const changed = advanceDueSkips(draft, {
        at,
        action: 'advance',
        onlySliceId,
        notes,
        warnings,
        hook: reviewSkipMutation,
        reviewStage: reviewStageOf
      })
      return { changed: changed || moduleOutcome?.changed === true, moduleNext: moduleOutcome?.next ?? '' }
    }, advanceWriteOptions)
    if (updated.result?.changed !== true) return { changed: false, notes: [], text: '' }
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    const nextLine = typeof updated.result?.moduleNext === 'string' && updated.result.moduleNext !== ''
      ? [updated.result.moduleNext]
      : []
    const text = ['进度衔接：', ...notes, ...nextLine].join('\n')
    // The Slice states after the write, so the tool entry can replace the action's own stale hand-off
    // with the state that is really on disk now.
    const slices = []
    for (const slice of Array.isArray(updated.module.slices) ? updated.module.slices : []) {
      const before = (Array.isArray(current.slices) ? current.slices : []).find((item) => item?.id === slice?.id)
      if (before !== undefined && JSON.stringify(before) === JSON.stringify(slice)) continue
      slices.push({ id: String(slice?.id ?? ''), status: String(slice?.status ?? '') })
    }
    return { changed: true, notes, text: withDocWarning(text, updated.docWarning), slices }
  } catch (error) {
    // A final re-verification that failed inside the lock is a real refusal and has to be said: nothing
    // was written and the decision stays on record for the next call.
    if (Array.isArray(error?.finalCheckBlocked) && error.finalCheckBlocked.length > 0) {
      return {
        changed: false,
        notes: [],
        blocked: error.finalCheckBlocked,
        text: `进度衔接没有生效：${reasonOf(error).replace(PREFIX, '')}`
      }
    }
    // The supervisor is a convenience, never the reason an action fails: the action's own result is
    // already on disk and the next call will retry the same decisions.
    return { changed: false, notes: [], text: '' }
  }
}
