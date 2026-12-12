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
import { armDispatchReminder, cancelClearedReminder, dispatchReminderNote } from './dispatch-reminder.js'
import { writeTextAtomic } from './fs-utils.js'
import { rollbackVoidedRounds } from './issues.js'
import { withDocWarning } from './module-actions.js'
import { summarizeLog } from './run-command.js'
import { assertTreeMatchesLastCheck, isLiveReview } from './slice-actions.js'
import { readModule, updateModule } from './store.js'
import { childNameOf, clearDispatchWatch, dispatchWatchScheduleIdOf, recordDispatchWatch } from './taskbook.js'
import { externalEvidenceRequired } from './verification.js'

const PREFIX = 'slice_module：'
const EVIDENCE_KINDS = ['build', 'test', 'screenshot', 'capture', 'manual']
const ALLOWED_STATUSES = ['checked', 'reviewing', 'verifying', 'reviewed']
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
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const kind = requireText(params, 'evidenceKind', 'evidenceKind')
  if (!EVIDENCE_KINDS.includes(kind)) fail(`参数 evidenceKind 必须是 ${EVIDENCE_KINDS.join(' / ')} 之一`)
  const by = requireText(params, 'by', 'by')
  if (by !== 'lead' && by !== 'user') fail('参数 by 必须是 lead 或 user')

  const module = await readModule(moduleDir)
  const slice = findSlice(module, sliceId)
  if (!ALLOWED_STATUSES.includes(slice.status)) {
    fail(`${sliceId} 现在不能登记证据（当前状态：${String(slice.status)}）；只有检查之后、报告之前才能登记`)
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null) fail(`${sliceId} 还没有检查记录，先 check`)
  if (!Number.isInteger(lastCheck.n) || lastCheck.n < 1) {
    fail(`${sliceId} 最后一条检查记录的编号是 ${JSON.stringify(lastCheck.n)}，不是有效编号；先人工把这个模块改对再继续`)
  }
  const n = lastCheck.n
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
    const budgetShort = !canDispatch(slice, context.config)
    // The rounds this write voided, so the answer can name the ones that had already been taken back.
    const voidedRounds = []
    // The step the Tasker has to pick up again. A review render takes the `fix` slot off the board, so
    // the slot is rebuilt here instead of assuming it survived.
    const step = budgetShort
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
      delete target.verify
      if (step !== null && step.board !== null) target.board = step.board
      if (budgetShort) {
        // Nothing is handed to the Tasker and no dispatch is counted; the stop carries the marker that
        // says which send-back is still missing, so `resolve` can issue it once the user pays for it.
        stopSlice(draft, sliceId, 'budget',
          `${sliceId} 这次退回还差一次派发（${budgetText(target, context.config)}）；要和用户商量后再加次数。`, now)
        target.blockedReason = { ...target.blockedReason, pendingDispatch: true }
      } else {
        // The failure really goes back to the Tasker, so it is a dispatch and is watched like every other:
        // the same write counts it and records the child the answer names.
        countDispatch(target)
        recordDispatchWatch(target, {
          role: 'tasker',
          name: childNameOf({ role: 'tasker', id: sliceId, slice }),
          part: sendBackPartOf(lastCheck, slice),
          round: null,
          at: now
        })
      }
      return null
    })
    // A real send-back is one more dispatch, so its timer is arranged here; a stop that could not dispatch
    // only settles the timer of whatever watch the void rounds dropped.
    const reminder = budgetShort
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
    const reminderNote = budgetShort ? null : dispatchReminderNote(reminder)
    const updatedSlice = findSlice(updated.module, sliceId)
    const warnings = []
    if (step !== null && step.warning !== null) warnings.push(step.warning)
    const lines = []
    if (budgetShort) {
      lines.push(`${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），第 ${n} 次检查改判为没通过。`)
    } else {
      lines.push(`${label}${kindLabelOf(kind)}没通过（${byLabelOf(by)}），第 ${n} 次检查改判为没通过，${sliceId} 已经退回 Tasker 修改。`)
    }
    if (payload.logPath !== null) lines.push(`日志：${payload.logPath}`)
    if (budgetShort) {
      // The failure, the void round and the void findings are on the record; only the dispatch is not.
      lines.push(`这一段没有派发次数了（${budgetText(updatedSlice, context.config)}），所以这次退回没有派给 Tasker，也没有扣次数。`)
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
    if (budgetShort) {
      lines.push('下一步：和用户商量后调用 resolve 加上派发次数；那一次调用会把这次没派出去的退回补上。')
    }
    if (reminderNote !== null) lines.push(reminderNote)
    if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
    return {
      ok: false,
      sendBack: budgetShort !== true,
      needsUser: budgetShort === true,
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
 * Names of the external commands of one workspace that have no passing evidence for the latest
 * check. Callers turn this list into the user-facing error before writing a report or a review.
 *
 * A command the user skipped (the whole check, its build/test stage, or a command whose `paths` the change
 * never touched) is a decision already made: no evidence is required for it. Everything else keeps the old
 * rule, so an external item still needs a passing record of the latest check.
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
    if (!found) missing.push(name)
  }
  return missing
}
