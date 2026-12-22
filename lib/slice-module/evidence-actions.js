/**
 * Action `evidence-add`: register external evidence for the last check of a Slice. The plugin does
 * not call Unity MCP itself: the Lead relays compiled output from the editor, or the user says
 * what they did, and this action stores it next to the Slice. The second export tells `report` and
 * `review-render` which external items still have no evidence for the latest check.
 */

import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { restoreStepTask } from './board.js'
import { historySeenNoticeOf, readCheckRecord } from './check-record.js'
import { budgetText, canDispatch, countDispatch, stopSlice, usageKey } from './budget.js'
import { isConvergent } from './convergence.js'
import { deliveryBusinessGrantOf } from './delivery-attempt.js'
import { deliveryChannelFixedOf, isTeamDelivery, v2DispatchAccounted } from './delivery-contract.js'
import { consumeOriginalEvidence, originalRequirementSatisfiedOf } from './delivery-evidence-v2.js'
import { mixedWorkspaceGateOf } from './delivery-workspaces.js'
import { refreshPairedMeasurement } from './delivery-measurement-bridge.js'
import { armDispatchReminder, cancelClearedReminder, dispatchReminderNote } from './dispatch-reminder.js'
import { writeTextAtomic } from './fs-utils.js'
import { rollbackVoidedRounds } from './issues.js'
import { withDocWarning } from './module-actions.js'
import { summarizeLog } from './run-command.js'
import { assertTreeMatchesLastCheck, fileSha12Of, isLiveReview, latestReviewRound } from './slice-actions.js'
import { nativeAgentPathOf, nativeExecutorActionProblemOf } from './native-exec.js'
import { readModule, updateModule } from './store.js'
import {
  childNameOf, clearDispatchWatch, dispatchHint, dispatchWatchScheduleIdOf, recordDispatchWatch
} from './taskbook.js'
import { externalEvidenceRequired } from './verification.js'

const PREFIX = 'slice_module：'
const EVIDENCE_KINDS = ['build', 'test', 'screenshot', 'capture', 'manual']
const ALLOWED_STATUSES = ['checked', 'reviewing', 'verifying', 'reviewed']
/** Slice states in which a late original may only be history, never a write. */
const ENDED_STATUSES = ['abandoned', 'reverted', 'delivered', 'accepted', 'submitted', 'finished']
const COMPILE_ERROR = /\berror CS\d{4}\b/
/** Why a review round loses its meaning when an external command turns out to have failed. */
const INVALIDATED_REASON = '这次检查后来判为没通过，那一轮审查没有得出结论'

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

function requireText(params, key, label = key) {
  const value = params?.[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`参数 ${label} 不能为空`)
  return value
}

function optionalText(params, key) {
  const value = params?.[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') fail(`参数 ${key} 必须是字符串`)
  return value.trim() === '' ? null : value
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolutePath(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 <仓库顶层>/AIOut/<模块名>')
  return moduleDir
}

/** One slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`模块里没有 ${sliceId} 这个 Slice`)
  return slice
}

/**
 * The part a send-back of this evidence belongs to: the part the failed check was for, so a Slice that
 * has moved on to another part cannot be woken up for a delivery of the older one. A check record written
 * before the part was stored falls back to the part the Slice is working on.
 * @param check - the check record this evidence fails
 * @param slice - the Slice record
 * @returns the part id
 */
function sendBackPartOf(check, slice) {
  if (typeof check?.part === 'string' && check.part !== '') return check.part
  return usageKey(slice)
}

/** The workspace entry of one slice. */
function workspaceOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = workspaces[slice?.workspace]
  if (!isPlainObject(workspace) || typeof workspace.root !== 'string' || workspace.root === '') {
    fail(`${String(slice?.id)} 的工作区 ${String(slice?.workspace)} 不存在`)
  }
  return workspace
}

function sliceDirOf(moduleDir, sliceId) {
  return join(moduleDir, String(sliceId))
}

/** What the report calls each kind of evidence. */
function kindLabelOf(kind) {
  if (kind === 'build') return '编译'
  if (kind === 'test') return '测试'
  if (kind === 'screenshot') return '截图'
  if (kind === 'capture') return '抓帧'
  return '手动证据'
}

/** Who provided the evidence. */
function byLabelOf(by) {
  return by === 'user' ? '用户手动' : 'Lead 转交'
}

/** File-name part safe on every platform; keeps Chinese characters. */
function safeFilePart(value) {
  const text = String(value ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return text === '' ? 'evidence' : text
}

/** The external item a build/test evidence record belongs to. */
function externalItemOf(workspace, kind, name) {
  const items = kind === 'build' ? workspace?.build : workspace?.tests
  const found = (Array.isArray(items) ? items : []).find((item) => String(item?.name ?? '') === name)
  if (found === undefined) fail(`「${name}」不在工作区的${kindLabelOf(kind)}项里，检查一下名字`)
  if (found.external !== true) fail(`「${name}」没有标 external: true，插件会自己跑这一项，不用登记证据`)
  return found
}

/** Validate the parameters of one kind and write its files; returns the record fields it fills. */
async function payloadOf({ kind, by, params, moduleDir, sliceId, n, module, slice, evidenceId }) {
  const source = optionalText(params, 'source')
  if (kind === 'build' || kind === 'test') {
    const name = requireText(params, 'name')
    externalItemOf(workspaceOf(module, slice), kind, name)
    const passed = params?.passed
    if (typeof passed !== 'boolean') fail('参数 passed 必须是布尔值')
    const output = typeof params?.output === 'string' ? params.output : ''
    if (by === 'lead' && output.trim() === '') fail('参数 output 不能为空（by: lead 时要给原始输出）')
    const userQuote = by === 'user'
      ? requireText(params, 'userQuote', 'userQuote（by: user 时必填）')
      : null
    if (passed && COMPILE_ERROR.test(output)) fail('输出里有编译错误，不能登记为通过')
    let logPath = null
    let summary = ''
    if (output.trim() !== '') {
      const verifyDir = join(sliceDirOf(moduleDir, sliceId), 'verify')
      await mkdir(verifyDir, { recursive: true })
      // The log belongs to this one registration: its name carries an id that is never handed out again,
      // so a second registration of the same external item cannot overwrite the first one's raw output.
      logPath = join(verifyDir, `${safeFilePart(name)}-c${n}-${by}-${evidenceId}.log`)
      await writeTextAtomic(logPath, output, 'utf8')
      summary = summarizeLog(output.split('\n'))
    }
    return {
      name, source, passed, userQuote, logPath, summary, files: [], caption: null, failLine: null
    }
  }
  if (kind === 'screenshot' || kind === 'capture') {
    const files = params?.files
    if (!Array.isArray(files) || files.length === 0) fail('参数 files 必须是非空字符串数组')
    const caption = requireText(params, 'caption', 'caption（画的是什么、改前还是改后）')
    const evidenceDir = join(sliceDirOf(moduleDir, sliceId), 'evidence')
    await mkdir(evidenceDir, { recursive: true })
    const copied = []
    for (let index = 0; index < files.length; index += 1) {
      const raw = files[index]
      if (typeof raw !== 'string' || raw.trim() === '') fail('参数 files 里每一项都必须是非空字符串')
      if (!isAbsolutePath(raw)) fail(`参数 files 里的路径必须是绝对路径：${raw}`)
      let info = null
      try {
        info = await stat(raw)
      } catch {
        info = null
      }
      if (info === null || !info.isFile()) fail(`参数 files 里的文件不存在：${raw}`)
      // Same rule for copied pictures and captures: the target is this registration's own file.
      const target = join(evidenceDir, `c${n}-${evidenceId}-${index + 1}-${basename(raw)}`)
      await copyFile(raw, target)
      copied.push(target)
    }
    return {
      name: '', source, passed: true, userQuote: null, logPath: null, summary: caption,
      files: copied, caption, failLine: null
    }
  }
  const caption = requireText(params, 'caption', 'caption（这条证据说明什么）')
  const userQuote = by === 'user'
    ? requireText(params, 'userQuote', 'userQuote（by: user 时必填）')
    : null
  return {
    name: '', source, passed: true, userQuote, logPath: null, summary: caption,
    files: [], caption, failLine: null
  }
}

/**
 * Register one piece of evidence for the latest check.
 * @param params - `{ moduleDir, sliceId, evidenceKind, by, name?, passed?, output?, userQuote?,
 *   files?, caption?, source? }`
 * @param context - action context (`exec.agent`, `teams`, `config`, `now`)
 * @returns `{ ok, action, checkFile, text }`, or `{ ok: false, sendBack: true, … }` when the
 *   external command did not pass and the Slice goes back to the Tasker
 */
export async function evidenceAdd(params = {}, context = {}) {
  // Action-side fallback of the designated executor Lead boundary: the tool entry refuses the same
  // actions first; a direct handler call or an entrance that missed one must not register user evidence.
  const nativeProblem = nativeExecutorActionProblemOf(context, 'evidence-add', params)
  if (nativeProblem !== null) fail(nativeProblem)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const kind = requireText(params, 'evidenceKind', 'evidenceKind')
  if (!EVIDENCE_KINDS.includes(kind)) fail(`参数 evidenceKind 必须是 ${EVIDENCE_KINDS.join(' / ')} 之一`)
  const by = requireText(params, 'by', 'by')
  if (by !== 'lead' && by !== 'user') fail('参数 by 必须是 lead 或 user')

  const module = await readModule(moduleDir)
  const slice = findSlice(module, sliceId)
  // A module that is not pure Git re-proves every area's qualification before an original is recorded:
  // an unqualified P4 area blocks registering evidence exactly as it blocks starting and checking, so an
  // old green record cannot be extended with new originals after the area stopped qualifying.
  if (isTeamDelivery(slice)) {
    const gate = await mixedWorkspaceGateOf({ module, slice, context, moduleDir, phase: 'evidence-add' })
    if (gate.required === true && gate.ok !== true) {
      fail(`${sliceId} 现在不能登记证据：${gate.problems.join('；') || '含 P4 的项目逐区资格不足'}；不能按纯 Git 放行`)
    }
  }
  if (!ALLOWED_STATUSES.includes(slice.status)) {
    if (isTeamDelivery(slice) && ENDED_STATUSES.includes(String(slice.status))) {
      fail(`${sliceId} 已经结束（当前状态：${String(slice.status)}）：这次交来的原件只作历史，`
        + '不会回写旧版、不会推进状态，也没有归档任何东西')
    }
    fail(`${sliceId} 现在不能登记证据（当前状态：${String(slice.status)}）；只有检查之后、报告之前才能登记`)
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null) fail(`${sliceId} 还没有检查记录，先 check`)
  if (!Number.isInteger(lastCheck.n) || lastCheck.n < 1) {
    fail(`${sliceId} 最后一条检查记录的编号是 ${JSON.stringify(lastCheck.n)}，不是有效编号；先人工把这个模块改对再继续`)
  }
  const n = lastCheck.n
  // A controlled Slice takes the original of an external verification command through the trusted
  // execution record instead of the caller's own verdict: `passed`, a hand-written `output` and a
  // picture can never become a key pass here. Everything else - the old two generations, and the
  // manual / screenshot / capture kinds - keeps the path below exactly as it was.
  //
  // The one exception is a tool that has no trusted seam at all: a self-reported **failure** is still a
  // fact about the check, so it keeps the old failure handling (recorded, and never a key pass). A
  // self-reported success on such a tool is refused, so there is no bypass around the original.
  if (isTeamDelivery(slice) && (kind === 'build' || kind === 'test')
    && (typeof context?.deliveryOriginalEvidence === 'function' || params?.passed !== false)) {
    return await controlledOriginalEvidence({
      moduleDir, sliceId, kind, name: requireText(params, 'name'), by, params, context
    })
  }
  await assertTreeMatchesLastCheck(moduleDir, module, slice, context)
  // Every entry reads the record through the shared reader first, so a record of another run, of
  // another check number, or one outside this Slice is refused before anything is added.
  const readRecord = await readCheckRecord({
    sliceDir: sliceDirOf(moduleDir, sliceId), check: lastCheck, index: checks.length - 1,
    sliceId, status: slice.status
  })
  const checkFilePath = readRecord.path

  // One id per registration, used for every artifact it writes and never reused: the artifact only
  // becomes an authoritative reference when the module is published, and a registration that loses that
  // version comparison leaves its own orphans behind without having touched another row's originals.
  const evidenceId = randomUUID()
  const payload = await payloadOf({ kind, by, params, moduleDir, sliceId, n, module, slice, evidenceId })
  const now = currentTime(context)
  const record = {
    kind,
    name: payload.name,
    by,
    source: payload.source,
    passed: payload.passed,
    command: null,
    exitCode: null,
    timedOut: false,
    cancelled: false,
    startedAt: now,
    durationMs: null,
    logPath: payload.logPath,
    summary: payload.summary,
    userQuote: payload.userQuote,
    files: payload.files,
    caption: payload.caption,
    check: n,
    snapshot: typeof lastCheck.commit === 'string' ? lastCheck.commit : null,
    patchSha256: typeof lastCheck.patchSha256 === 'string' ? lastCheck.patchSha256 : null,
    stale: false
  }

  const label = record.name !== '' ? `「${record.name}」` : kindLabelOf(kind)
  if (record.passed === false) {
    const fromStatus = typeof lastCheck.fromStatus === 'string' && lastCheck.fromStatus !== ''
      ? lastCheck.fromStatus
      : 'implementing'
    const failureLine = `${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），${payload.logPath === null ? '没有日志' : `日志：${payload.logPath}`}`
    record.failLine = failureLine
    // A send-back to the Tasker is a dispatch. When this part has none left, the evidence and the void
    // round still land on the record - they are facts about the check - but nothing is handed back and
    // no dispatch is counted, because the user has not paid for this one yet.
    // A send-back of a delivery-protocol Slice is a formal dispatch the frozen V2 ledger admits and
    // charges; the old per-Slice counter is not asked a second time for it.
    // A Slice that fixed the new channel - by the built-in selection or by a recorded external attempt -
    // keeps the failure record, but the old continuation message would be an unregistered dispatch on a
    // channel that no longer runs that way. Its send-back is therefore cut off here: no task restore, no
    // count, no watch, no reminder; the Lead is pointed at a new registration instead.
    const formalChannel = deliveryChannelFixedOf(slice)
    const budgetShort = !formalChannel && !v2DispatchAccounted(slice) && !canDispatch(slice, context.config)
    // New-protocol retry budget: the same part may receive at most two real send-backs, and a failure of
    // externally registered evidence is a send-back like any other - it cannot become a bypass around the
    // limit. The budget is keyed by part/round, not by child name, so a re-dispatch in another session
    // cannot reset attempts already spent on the same work.
    const newFlow = isConvergent(slice)
    const boundExecutorName = newFlow && isPlainObject(slice.activeExecutor)
      ? String(slice.activeExecutor.name ?? '')
      : ''
    // The round of this send-back is the round of the check that was overturned, not the newest review
    // round: after a later round opened, `latestReviewRound` would name another round, count one send-back
    // too many (or none) and leave a watch on the wrong round. A check written before the field existed
    // keeps the old fallback, which is right when it really was a fix check.
    const checkRound = Number.isInteger(lastCheck?.round) ? lastCheck.round : null
    const sendBackRound = fromStatus === 'fixing' ? (checkRound ?? latestReviewRound(slice)) : checkRound
    const sendBackPart = sendBackPartOf(lastCheck, slice)
    const priorSendBacks = newFlow
      ? checks.filter((entry) => (
        (entry?.sentBack === true || entry?.evidenceSendBack === true)
        && String(entry?.part ?? '') === sendBackPart && (entry?.round ?? null) === sendBackRound
      )).length
      : 0
    // The hard cap is independent of the budget: when both are exhausted the cap wins, so the answer can
    // never offer `resolve`/`pendingDispatch` as a way to pay for an over-limit send-back.
    const retryLimited = newFlow && priorSendBacks >= 2
    // The rounds this write voided, so the answer can name the ones that had already been taken back.
    const voidedRounds = []
    const stopsDispatch = formalChannel || budgetShort || retryLimited
    // The step the Tasker has to pick up again. A review render takes the `fix` slot off the board, so
    // the slot is rebuilt here instead of assuming it survived.
    const step = stopsDispatch
      ? null
      : await restoreStepTask({
        teams: context.teams,
        agent: context.exec?.agent,
        slice,
        status: fromStatus,
        taskBookPaths: {}
      })
    // A review round that is voided below may be the child this Slice is still watching: its timer has
    // to go with the watch, so the id is read before the write that drops it.
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const updated = await updateModule(moduleDir, module.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.verifications = [...(Array.isArray(target.verifications) ? target.verifications : []), record]
      const targetChecks = Array.isArray(target.checks) ? target.checks : []
      if (targetChecks.length > 0) {
        const last = targetChecks[targetChecks.length - 1]
        last.passed = false
        // The evidence file of a check is written once, by the check itself, and never edited again:
        // the reason this evidence turned the check around belongs to the module, which is the one
        // place every reader takes the evidence of a check from.
        last.evidenceFailures = [...(Array.isArray(last.evidenceFailures) ? last.evidenceFailures : []), failureLine]
        // A real send-back of this work is recorded on the check entry it overturns, so the per-part
        // retry limit sees evidence-driven send-backs exactly like check send-backs.
        if (newFlow && !stopsDispatch) last.evidenceSendBack = true
      }
      // A review round that never took its result back can never be finished now, because the Slice
      // leaves the review step. It is marked void instead of staying as "the previous round".
      //
      // The round that already took its result back is void for the same reason when it judged this very
      // check: the check it decided on has just been called a failure, so its conclusion - and every
      // problem it found - describes a state that does not hold. Without that, a Slice sent back into a
      // fix round would look for the fix list of a round that never opened one.
      const reviews = Array.isArray(target.reviews) ? target.reviews : []
      target.reviews = reviews.map((review) => {
        if (!isLiveReview(review)) return review
        const neverReceived = review?.ingestedAt == null
        const judgedThisCheck = review?.check === n
        if (!neverReceived && !judgedThisCheck) return review
        voidedRounds.push({ part: review?.part, round: review?.round, received: !neverReceived })
        return { ...review, invalidated: true, invalidatedAt: now, invalidatedReason: INVALIDATED_REASON }
      })
      const roundWasVoided = (part, round) => voidedRounds
        .some((item) => item.part === part && item.round === round)
      // A void round never delivers any more, so the Reviewer watch it left is dropped here instead of
      // keeping a silent child in flight forever.
      for (const item of voidedRounds) {
        clearDispatchWatch(target, { role: 'reviewer', part: item.part, round: item.round })
      }
      if (voidedRounds.length > 0) {
        // A void round is not only its own findings: it also answered problems of earlier rounds, and
        // those answers leave a dispute, an attempt and sometimes a whole ending behind. Taking them
        // back is what keeps the next round from stopping on a dispute count nobody really reached.
        const rolled = rollbackVoidedRounds(Array.isArray(target.issues) ? target.issues : [], voidedRounds)
        target.issues = rolled.map((issue) => (
          issue?.status !== 'closed' && roundWasVoided(issue?.part, issue?.round)
            ? { ...issue, status: 'closed', outcome: 'invalidated' }
            : issue
        ))
      }
      target.status = fromStatus
      target.report = null
      target.blockedReason = null
      // The round that was waiting to be verified has no conclusion now: the check it judged is void.
      // A Designer arbitration dispatched for that verification loses its purpose with it, so the watch
      // it left must not keep an in-flight child (and its timer) alive. Only a built-in arbitration has a
      // host watch: the external channel never arranges a reminder and carries no name to match. A real
      // send-back below overwrites the watch with the Tasker anyway; when the budget cannot pay for that
      // send-back, this clear is the only thing that settles the old arbitration watch.
      const arbitration = isPlainObject(target.verify?.arbitration) ? target.verify.arbitration : null
      if (arbitration?.channel === 'builtin') {
        clearDispatchWatch(target, {
          role: 'designer', name: arbitration.name, part: arbitration.part, round: arbitration.round
        })
      }
      delete target.verify
      if (step !== null && step.board !== null) target.board = step.board
      if (retryLimited) {
        // The hard cap wins over the budget branch: this failure stops instead of dispatching a third
        // time, and no `pendingDispatch` marker is recorded, so a later `resolve` cannot pay for a
        // send-back the cap already refused. No dispatch is counted and no watch is left waiting.
      } else if (budgetShort) {
        // Nothing is handed to the Tasker and no dispatch is counted; the stop carries the marker that
        // says which send-back is still missing, so `resolve` can issue it once the user pays for it.
        stopSlice(draft, sliceId, 'budget',
          `${sliceId} 这次退回还差一次派发（${budgetText(target, context.config)}）；要和用户商量后再加次数。`, now)
        target.blockedReason = { ...target.blockedReason, pendingDispatch: true }
      } else if (formalChannel) {
        // The failure is recorded, but the Slice's channel no longer sends the old continuation: no team
        // task is restored, no dispatch is counted and no old Tasker watch is left behind.
      } else {
        // The failure really goes back to the Tasker, so it is a dispatch and is watched like every other:
        // the same write counts it and records the child the answer names. A new-protocol send-back names
        // the executor bound to this part/round, so the watch matches the child that is really asked.
        if (!v2DispatchAccounted(target)) countDispatch(target)
        recordDispatchWatch(target, {
          role: 'tasker',
          name: newFlow && boundExecutorName !== ''
            ? boundExecutorName
            : childNameOf({ role: 'tasker', id: sliceId, slice }),
          part: sendBackPart,
          round: newFlow ? sendBackRound : null,
          at: now
        })
      }
      return null
    })
    // A real send-back is one more dispatch, so its timer is arranged here; a stop that could not dispatch
    // only settles the timer of whatever watch the void rounds dropped.
    const reminder = stopsDispatch
      ? await cancelClearedReminder({
        context, agent: context?.exec?.agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
      })
      : await armDispatchReminder({
        moduleDir,
        module: updated.module,
        sliceId,
        committedRevision: updated.module.revision,
        previousScheduleId,
        context,
        agent: context?.exec?.agent
      })
    const reminderNote = stopsDispatch ? null : dispatchReminderNote(reminder)
    // The Lead may only see this answer's `text` (a background notification forwards nothing else), so a
    // real send-back carries the executor, the forwardable message and the check fingerprint in words.
    const continuationMessage = newFlow && !stopsDispatch
      ? [
        `${sliceId} 第 ${n} 次检查被外部${kindLabelOf(kind)}证据改判为没通过`
          + `（段 ${sendBackPart}${sendBackRound === null ? '' : `，第 ${sendBackRound} 轮`}），继续修这一轮。`,
        `检查记录：${checkFilePath}`,
        `检查记录指纹 sha12: ${await fileSha12Of(checkFilePath)}`,
        '按失败项改完重新交回，这一轮不用换任务书。'
      ].join('\n')
      : null
    const continuationHint = continuationMessage !== null && boundExecutorName !== ''
      ? dispatchHint({
        config: context.config, role: 'task', name: nativeAgentPathOf(context, boundExecutorName), tools: context.tools,
        agent: context?.exec?.agent, transport: 'continue'
      })
      : null
    const updatedSlice = findSlice(updated.module, sliceId)
    const warnings = []
    if (step !== null && step.warning !== null) warnings.push(step.warning)
    const lines = []
    if (retryLimited) {
      lines.push(`${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），第 ${n} 次检查改判为没通过。`)
      lines.push('同一个执行者已经连续两次收到退回：这是硬上限，这次不再派发，也没有算派发。')
    } else if (budgetShort) {
      lines.push(`${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），第 ${n} 次检查改判为没通过。`)
    } else if (formalChannel) {
      lines.push(`${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），第 ${n} 次检查改判为没通过。`)
      lines.push('失败已经记录，但这一片按正式内置受控方式开工，没有把旧消息续派给同一个 Tasker：'
        + '这次没有派发、没有扣次数，也没有留下旧式 Tasker 提醒。')
    } else {
      lines.push(`${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），第 ${n} 次检查改判为没通过，${sliceId} 已经退回 Tasker 修改。`)
    }
    if (payload.logPath !== null) lines.push(`日志：${payload.logPath}`)
    if (retryLimited) {
      lines.push('这次失败和作废的审查都记下了；检查记录和状态停在这里等你处理，'
        + '你处理完（自己改，或换一种做法）后对原交付重新 check 就行。')
    } else if (budgetShort) {
      // The failure, the void round and the void findings are on the record; only the dispatch is not.
      lines.push(`这一段没有派发次数了（${budgetText(updatedSlice, context.config)}），所以这次退回没有派给 Tasker，也没有扣次数。`)
    } else if (formalChannel) {
      lines.push('这次失败、检查改判和该作废的审查都已经按原语义记下；'
        + '旧的三行续办消息和旧默认结果路径都不再使用。')
    } else {
      lines.push(`这次退回算一次派发（${budgetText(updatedSlice, context.config)}）。`)
    }
    lines.push(`检查记录：${checkFilePath}`)
    const received = [...new Set(voidedRounds
      .filter((item) => item.received)
      .map((item) => `${String(item.part ?? '')} 第 ${String(item.round ?? '')} 轮`))]
    if (received.length > 0) {
      lines.push(`已经收过件的审查 ${received.join('、')} 也一起作废了（它们判的正是这次检查），重新 check 之后要 review-render 开一轮新的。`)
    }
    if (retryLimited) {
      // The hard cap is the last word: no budget, no new dispatch, no other route is suggested.
    } else if (budgetShort) {
      lines.push('下一步：和用户商量后调用 resolve 加上派发次数；那一次调用会把这次没派出去的退回补上。')
    } else if (formalChannel) {
      lines.push('下一步：要接着修这一轮，先按当前任务书用 delivery-attempt 的 register 登记一次新的受控派发，'
        + '拿到登记返回的 dispatchMessage 后再交给执行者；不要转发旧消息，也不要用旧默认结果路径。')
    } else if (continuationMessage !== null) {
      lines.push(`下一步：用 send_message 发给 ${boundExecutorName}，把下面这段消息转发给它（可直接发送）。`)
      lines.push('', continuationMessage, '')
    }
    if (reminderNote !== null) lines.push(reminderNote)
    if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
    return {
      ok: false,
      sendBack: !stopsDispatch,
      ...(newFlow ? { sentBack: !stopsDispatch } : {}),
      ...(retryLimited ? { retryLimit: true } : {}),
      ...(continuationHint === null ? {} : { dispatchHint: continuationHint }),
      ...(continuationMessage === null ? {} : { dispatchMessage: continuationMessage }),
      needsUser: budgetShort === true || retryLimited === true,
      checkFile: checkFilePath,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }

  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.verifications = [...(Array.isArray(target.verifications) ? target.verifications : []), record]
    return null
  })
  const updatedSlice = findSlice(updated.module, sliceId)
  const warnings = []
  // This action only opens the check record; it never verifies the snapshot or the patch behind it, so the
  // most it may say is that the record is history - never that a migration was checked.
  const historySeen = historySeenNoticeOf(readRecord)
  if (historySeen !== null) warnings.push(historySeen)
  const lines = [
    `${label}的证据已经登记（第 ${n} 次检查，${byLabelOf(by)}）。`
  ]
  if (record.files.length > 0) lines.push(`复制了 ${record.files.length} 个文件到 ${join(sliceDirOf(moduleDir, sliceId), 'evidence')}。`)
  if (record.logPath !== null) lines.push(`日志：${record.logPath}`)
  if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
  return {
    ok: true,
    action: 'evidence-add',
    checkFile: checkFilePath,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Take one external verification original of a controlled Slice through the trusted execution record.
 *
 * The request's own verdict is deliberately not read: `passed` and a hand-written `output` cannot
 * produce a key pass here. The record comes from the trusted host seam, is bound to the current
 * candidate by the delivery module, and the originals are read and archived there. The site is verified
 * again on every attempt of a real version conflict, so a retry never writes on a stale view.
 * @param options - `{ moduleDir, sliceId, kind, name, by, params, context }`
 * @returns `{ ok, action, checkFile, idempotent, text }`
 */
async function controlledOriginalEvidence({ moduleDir, sliceId, kind, name, by, params, context }) {
  const module = await readModule(moduleDir)
  const slice = findSlice(module, sliceId)
  externalItemOf(workspaceOf(module, slice), kind, name)
  const userQuote = by === 'user'
    ? requireText(params, 'userQuote', 'userQuote（by: user 时必填）')
    : null
  const taken = await consumeOriginalEvidence({
    moduleDir, sliceId, kind, name, by, userQuote, context,
    grantOf: (facts) => deliveryBusinessGrantOf(facts),
    verifySite: async (current, currentSlice, check, index) => {
      await assertTreeMatchesLastCheck(moduleDir, current, currentSlice, context)
      const record = await readCheckRecord({
        sliceDir: sliceDirOf(moduleDir, sliceId), check, index, sliceId, status: currentSlice.status
      })
      return record.path
    }
  })
  // The paired measurement of this candidate is refreshed from the very buffers the archive has just
  // verified. A measurement that cannot be refreshed keeps the received original and stays pending
  // evidence; it never turns into a pass and never becomes a threshold verdict.
  let measured = null
  try {
    measured = await refreshPairedMeasurement({
      moduleDir, sliceId, context,
      // The measurement verdict is a second module write of this very call: a host that cancelled the
      // call must not let it publish either.
      signal: context?.exec?.signal ?? null,
      grantOf: (facts) => deliveryBusinessGrantOf(facts),
      verifySite: async (current, currentSlice) => {
        await assertTreeMatchesLastCheck(moduleDir, current, currentSlice, context)
      }
    })
  } catch (error) {
    measured = { ok: false, skipped: true, reason: String(error?.message ?? error), verdict: null }
  }
  const lines = []
  if (taken.idempotent) {
    lines.push(`「${name}」这次执行（${taken.runId}）的原件已经收过：没有写新版本，也没有重复归档。`)
  } else {
    lines.push(`「${name}」的受控实跑原件已经收下（${byLabelOf(by)}），运行身份 ${taken.runId}。`)
  }
  if (taken.outcome === 'passed') {
    lines.push('这次实跑通过：命令、退出状态、可信时钟、产物和真实运行者都已绑到当前候选上。')
  } else if (taken.outcome === 'failed') {
    lines.push('这次实跑没有通过：原件按当前失败保留，不会被另一件成功盖掉；重新 check 生成新候选后再验。')
  } else {
    lines.push('这只是人工观察，不能算关键通过。')
  }
  lines.push(`登记根身份：${taken.registrationId}`)
  if (taken.checkFilePath !== null) lines.push(`检查记录：${taken.checkFilePath}`)
  lines.push('请求里的 passed 和 output 没有被采信：结论只来自主机的原始执行记录。')
  if (measured !== null && measured.ok === false) {
    lines.push(`配对性能测量这次没能刷新（${measured.reason}）：已收原件保持不变，测量结论仍是待补证。`)
  } else if (measured !== null && measured.skipped === true && measured.reason === 'unchanged') {
    lines.push('配对性能测量的结论和已经发布的一致：没有再写一遍。')
  } else if (measured !== null && measured.skipped !== true && measured.verdict !== null) {
    const verdict = measured.verdict
    const statusText = verdict.status === 'pass' ? '通过' : (verdict.status === 'hard' ? '超阈（硬失败）' : '待补证')
    const codes = verdict.status === 'hard' ? verdict.hard : verdict.missing
    lines.push(`配对性能测量（${verdict.pairId || '未登记配对'}）：${statusText}`
      + `${Array.isArray(codes) && codes.length > 0 ? `（${codes.join('、')}）` : ''}。`)
    if (verdict.synthetic === true || verdict.notRealMeasurement === true) {
      lines.push('这次配对测量是合成回放，不是目标机实测：它只证明判定链路，目标机实测未验。')
    }
    if (measured.keptHard === true) {
      lines.push('这一绑定上已有的超阈硬失败没有被这次评估冲掉。')
    }
  }
  return {
    ok: true,
    action: 'evidence-add',
    checkFile: taken.checkFilePath,
    idempotent: taken.idempotent === true,
    text: withDocWarning(lines.join('\n'), taken.module?.docWarning ?? null)
  }
}

/**
 * Names of the external commands of one workspace that have no passing evidence for the latest
 * check. Callers turn this list into the user-facing error before writing a report or a review.
 *
 * A command the user skipped (the whole check, its build/test stage, or a command whose `paths` the change
 * never touched) is a decision already made: no evidence is required for it. Everything else keeps the old
 * rule, so an external item still needs a passing record of the latest check.
 *
 * A Slice that runs the delivery protocol is the one addition: its external command is answered by a
 * trusted original in `deliveryV2.evidence` instead of by a record in `verifications`, because a
 * self-reported registration may never stand for an external run. The skip and `paths` decisions above
 * are asked first and keep their meaning, and the two older generations have no such record at all.
 * @param slice - the Slice record
 * @param workspace - the workspace record (`build` / `tests` items)
 * @returns the missing names, in workspace order
 */
export function missingExternalEvidence(slice, workspace) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const n = Number.isInteger(lastCheck?.n) ? lastCheck.n : null
  const verifications = Array.isArray(slice?.verifications) ? slice.verifications : []
  const items = [
    ...(Array.isArray(workspace?.build) ? workspace.build : []).map((item) => ({ kind: 'build', item })),
    ...(Array.isArray(workspace?.tests) ? workspace.tests : []).map((item) => ({ kind: 'test', item }))
  ]
  const missing = []
  for (const { kind, item } of items) {
    if (item?.external !== true) continue
    const name = String(item?.name ?? '')
    if (!externalEvidenceRequired(lastCheck, verifications, kind, name)) continue
    const found = verifications.some((record) => (
      isPlainObject(record)
      && record.kind === kind
      && String(record.name ?? '') === name
      && record.check === n
      && record.passed === true
      && record.stale !== true
    ))
    if (found) continue
    if (originalRequirementSatisfiedOf(slice, { kind, name })) continue
    missing.push(name)
  }
  return missing
}
