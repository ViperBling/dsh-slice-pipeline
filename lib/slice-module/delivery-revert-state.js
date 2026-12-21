/**
 * One read-only judgment of a Slice's strict per-item revert journal, shared by the status summary,
 * the advancing gates and the strict revert path (task-53 rev3).
 *
 * The strict revert keeps a durable per-Slice journal at the fixed active-slot path
 * `<moduleDir>/<sliceId>/<sliceId>-revert-journal.json`. A crash between writing the journal and
 * writing `slice.revertPartial` (or between the terminal module write and the final journal update)
 * leaves a journal on disk that no module record mentions. This module answers, for one Slice and
 * its current plan generation only, whether that active-slot journal is:
 *
 * - `absent`      the active-slot file is confirmed not to exist (old path unchanged, may start fresh);
 * - `conflict`    bad JSON (including JSON `null`), unreadable, a link escaping the Slice directory,
 *                 an unknown version, missing identity, a wrong Slice/generation, a terminal mismatch,
 *                 a journal claiming completion without a matching terminal, or a contradictory clean
 *                 cancel. Always blocking; never silently migrated, overwritten or deleted;
 * - `unsettled`   a valid same-Slice same-generation journal that is neither closed nor a verified
 *                 clean cancel: blocking for this Slice and for downstream consumers of its delivery,
 *                 resumable only through the recovery gate;
 * - `closed`      `slice.status === 'reverted'` and `slice.revert` matches the journal on every identity
 *                 field, the file list and every processed item with no unsettled sendIntent. The
 *                 terminal may have landed even when the journal was not updated to `completed`;
 *                 a journal that only says `completed` without that match is `conflict`;
 * - `clean-cancel` a clean cancellation recorded in the dedicated cancellation phase
 *                 (`phase: 'clean-cancel'`, which `prepared` is NOT: `prepared` is ordinary preparation
 *                 used before any local write), bound to the journal's creation requestId, with every
 *                 item still in its initial state and no sendIntent/side effect/terminal/module
 *                 incident. It is neither `closed` nor resumable: normal advancement and a fresh
 *                 same-generation pre-check may start from scratch. A cleanCancel fact on any other
 *                 phase (including a `completed` journal that matches its reverted terminal) is a
 *                 conflict, and the dedicated phase without a complete cleanCancel fact is a conflict.
 *
 * It never writes, never opens a patch file, never scans other Slices or `.archive`, and never runs a
 * command. Callers combine `blocking` with the existing `unresolvedRevertPartialOf(slice)` record.
 * Only the module itself resolves the initial generation (a module without `planGeneration` is
 * generation 1); a journal and a strict terminal record never get missing fields filled in.
 */
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { unresolvedRevertPartialOf } from './delivery-contract.js'
import { revertJournalPath, revertJournalProblems } from './delivery-revert.js'

/** The classification of one Slice's active-slot revert journal. */
export const REVERT_JOURNAL_STATES = ['absent', 'conflict', 'unsettled', 'closed', 'clean-cancel']

/** The exact identity fields a reverted terminal record has to match before a journal counts as closed. */
export const REVERT_JOURNAL_TERMINAL_FIELDS = [
  'planGeneration', 'fromCheck', 'candidateId', 'policyId', 'snapshotId', 'requestId', 'patchSha256'
]

const REVERT_JOURNAL_PHASES = ['prepared', 'local-applied', 'partial', 'completed', 'clean-cancel']
const SHA256_HEX = /^[0-9a-f]{64}$/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

function sliceOf(module, sliceId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  return slices.find((item) => isPlainObject(item) && String(item.id ?? '') === sliceId) ?? null
}

function safeSliceIdOf(value) {
  const id = textOf(value)
  if (id === '' || id === '.' || id === '..' || /[\\/]/.test(id) || id.includes('\0')) return ''
  return id
}

function isInsideDirectory(base, target) {
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * The plan generation an object records, or null when it records none.
 *
 * Only the canonical positive integer `planGeneration` counts: a missing or non-integer value is
 * "not recorded", never silently treated as generation 1 or another field.
 * @param value - a journal or terminal record
 * @returns the integer generation, or null
 */
export function revertJournalGenerationOf(value) {
  return Number.isInteger(value?.planGeneration) && value.planGeneration > 0 ? value.planGeneration : null
}

function countsOf(journal) {
  if (!isPlainObject(journal) || !Array.isArray(journal.items)) {
    return { total: 0, processed: 0, pending: 0, unknown: 0 }
  }
  const items = journal.items
  const processed = items.filter((item) => item?.state === 'processed').length
  const unknown = items.filter((item) => item?.state === 'unknown').length
  return { total: items.length, processed, pending: items.length - processed - unknown, unknown }
}

function baseResultOf({
  sliceId = '', journalPath = '', moduleGeneration = null, sliceGeneration = null, journalGeneration = null, counts = null
} = {}) {
  return {
    state: 'absent',
    hasJournal: false,
    blocking: false,
    closed: false,
    resumable: false,
    canStartFresh: true,
    sliceId,
    journalPath: String(journalPath ?? ''),
    journalPhase: null,
    settledBy: null,
    terminalMatched: false,
    generation: { journal: journalGeneration, module: moduleGeneration, slice: sliceGeneration },
    requestId: '',
    // The parsed journal is handed to the strict revert writer for an in-lock re-check/resume; status
    // summaries and gates must project only state/counts/reason and never render this raw record.
    journal: null,
    counts: counts ?? { total: 0, processed: 0, pending: 0, unknown: 0 },
    reason: '没有退回逐件档案',
    problems: []
  }
}

/** Whether the journal still carries a send intent that has not been cleared (null/absent = cleared). */
function hasUnsettledSendIntent(journal) {
  if (journal?.sendIntent !== undefined && journal.sendIntent !== null) return true
  const items = Array.isArray(journal?.items) ? journal.items : []
  return items.some((item) => item?.sendIntent !== undefined && item?.sendIntent !== null)
}

/**
 * Why the journal's own identity is incomplete or does not belong to this Slice/generation.
 * @param journal - the parsed journal
 * @param options - `{ wantedId, moduleGeneration, sliceGeneration }`
 * @returns the problems, one sentence each
 */
function identityProblemsOf(journal, { wantedId, moduleGeneration, sliceGeneration }) {
  const problems = []
  if (textOf(journal.sliceId) !== wantedId) {
    problems.push(`退回归档属于 ${textOf(journal.sliceId) || '没写'}，不是这一片 ${wantedId}`)
  }
  if (revertJournalGenerationOf(journal) === null) {
    problems.push('退回归档没有写正整数计划代次（planGeneration）')
  } else if (journal.planGeneration !== moduleGeneration) {
    problems.push(`退回归档记的计划代次是 ${journal.planGeneration}，模块当前是 ${moduleGeneration}`)
  }
  if (sliceGeneration !== null && sliceGeneration !== moduleGeneration) {
    problems.push(`片记录的计划代次是 ${sliceGeneration}，模块当前是 ${moduleGeneration}`)
  }
  if (textOf(journal.requestId) === '') problems.push('退回归档没有写请求号（requestId）')
  if (!Number.isInteger(journal.fromCheck) || journal.fromCheck < 1) {
    problems.push('退回归档没有写正整数检查号（fromCheck）')
  }
  for (const field of ['candidateId', 'policyId', 'snapshotId']) {
    if (textOf(journal[field]) === '') problems.push(`退回归档没有写 ${field}`)
  }
  if (!SHA256_HEX.test(textOf(journal.patchSha256))) {
    problems.push('退回归档的 patchSha256 不是完整的 64 位十六进制摘要')
  }
  return problems
}

/**
 * Whether the module's `reverted` terminal record matches the journal on every identity field.
 *
 * All identity fields have to be present on both sides and equal, the file list has to equal the
 * journal's item list in order, every item has to be processed (an empty revert has no items), and no
 * unsettled sendIntent may remain. Any missing or different field is a problem; nothing is defaulted.
 * @param options - `{ journal, slice, moduleGeneration }`
 * @returns `{ ok, problems }`
 */
function terminalMatchOf({ journal, slice, moduleGeneration }) {
  const problems = []
  if (!isPlainObject(slice)) return { ok: false, problems: ['找不到这一片的记录'] }
  if (String(slice.status ?? '') !== 'reverted') {
    problems.push(`片状态不是 reverted（现在是 ${String(slice.status ?? '没写')}）`)
  }
  const terminal = isPlainObject(slice.revert) ? slice.revert : null
  if (terminal === null) {
    problems.push('模块里没有 slice.revert 终态记录')
    return { ok: false, problems }
  }
  const journalGeneration = revertJournalGenerationOf(journal)
  const terminalGeneration = revertJournalGenerationOf(terminal)
  if (journalGeneration === null) problems.push('退回归档没有写正整数计划代次（planGeneration）')
  if (terminalGeneration === null) problems.push('终态记录没有写正整数计划代次（planGeneration）')
  if (terminalGeneration !== null && terminalGeneration !== moduleGeneration) {
    problems.push(`终态记录的计划代次 ${terminalGeneration} 和模块当前计划代次 ${moduleGeneration} 对不上`)
  }
  if (journalGeneration !== null && terminalGeneration !== null && journalGeneration !== terminalGeneration) {
    problems.push(`计划代次对不上：档案 ${journalGeneration}，终态 ${terminalGeneration}`)
  }
  const journalCheck = Number.isInteger(journal?.fromCheck) && journal.fromCheck > 0 ? journal.fromCheck : null
  const terminalCheck = Number.isInteger(terminal.fromCheck) && terminal.fromCheck > 0 ? terminal.fromCheck : null
  if (journalCheck === null) problems.push('退回归档没有写正整数检查号（fromCheck）')
  if (terminalCheck === null) problems.push('终态记录没有写正整数检查号（fromCheck）')
  if (journalCheck !== null && terminalCheck !== null && journalCheck !== terminalCheck) {
    problems.push(`检查号对不上：档案 ${journalCheck}，终态 ${terminalCheck}`)
  }
  for (const field of ['candidateId', 'policyId', 'snapshotId', 'requestId']) {
    const recorded = textOf(journal?.[field])
    const landed = textOf(terminal?.[field])
    if (recorded === '') problems.push(`退回归档没有写 ${field}`)
    if (landed === '') problems.push(`终态记录没有写 ${field}`)
    if (recorded !== '' && landed !== '' && recorded !== landed) {
      problems.push(`${field} 对不上：档案 ${recorded}，终态 ${landed}`)
    }
  }
  const recordedDigest = textOf(journal?.patchSha256)
  const landedDigest = textOf(terminal?.patchSha256)
  if (!SHA256_HEX.test(recordedDigest)) problems.push('退回归档的 patchSha256 不是完整的 64 位十六进制摘要')
  if (!SHA256_HEX.test(landedDigest)) problems.push('终态记录的 patchSha256 不是完整的 64 位十六进制摘要')
  if (SHA256_HEX.test(recordedDigest) && SHA256_HEX.test(landedDigest) && recordedDigest !== landedDigest) {
    problems.push(`patchSha256 对不上：档案 ${recordedDigest}，终态 ${landedDigest}`)
  }
  const items = Array.isArray(journal?.items) ? journal.items : []
  const journalFiles = items.map((item) => String(item?.rel ?? ''))
  const terminalFiles = Array.isArray(terminal.files) ? terminal.files.map((item) => String(item ?? '')) : null
  if (terminalFiles === null) {
    problems.push('终态记录没有写退回文件清单（files）')
  } else if (terminalFiles.length !== journalFiles.length || terminalFiles.some((rel, index) => rel !== journalFiles[index])) {
    problems.push(`退回文件清单对不上：档案 ${journalFiles.join('、') || '（空）'}，终态 ${terminalFiles.join('、') || '（空）'}`)
  }
  if (items.length > 0) {
    const unfinished = items
      .filter((item) => item?.state !== 'processed')
      .map((item) => `${String(item?.rel ?? '')}（${String(item?.state ?? '没写')}）`)
    if (unfinished.length > 0) problems.push(`退回归档里还有没处理的项：${unfinished.join('、')}`)
  }
  if (hasUnsettledSendIntent(journal)) problems.push('退回归档里还有未结的发令意图（sendIntent）')
  return { ok: problems.length === 0, problems }
}

/**
 * Judge a recorded clean-cancel fact against the journal, the Slice and the module incident record.
 *
 * A clean cancel is only accepted in the dedicated cancellation phase (`phase: 'clean-cancel'`; the
 * ordinary `prepared` phase is never a cancellation stage) and must be bound to the journal's creation
 * requestId. Every item has to be in its initial state and no sendIntent, side effect, published
 * terminal or unresolved module incident may coexist with it.
 * @param options - `{ journal, slice }`
 * @returns `{ present, ok, problems }`
 */
function cleanCancelVerdictOf({ journal, slice }) {
  const fact = journal?.cleanCancel
  if (fact === undefined || fact === null) return { present: false, ok: false, problems: [] }
  if (!isPlainObject(fact)) return { present: true, ok: false, problems: ['干净取消的结清事实不是一个对象'] }
  const problems = []
  const factRequestId = textOf(fact.requestId)
  const journalRequestId = textOf(journal.requestId)
  if (factRequestId === '' || factRequestId !== journalRequestId) {
    problems.push(`干净取消的请求号 ${factRequestId || '没写'} 不是这份档案的创建请求号 ${journalRequestId || '没写'}`)
  }
  if (fact.verified !== true) problems.push('干净取消没有核实标记（verified）')
  if (fact.wrote !== false) problems.push('干净取消没有证明未写工作区（wrote 不是 false）')
  if (fact.sent !== false) problems.push('干净取消没有证明未发命令（sent 不是 false）')
  if (textOf(fact.at) === '') problems.push('干净取消没有写核实时间（at）')
  if (textOf(fact.reason) === '') problems.push('干净取消没有写原因（reason）')
  if (journal.phase !== 'clean-cancel') {
    problems.push(`干净取消只能发生在取消专用阶段（clean-cancel），档案阶段是 ${String(journal.phase ?? '没写')}`)
  }
  if (hasUnsettledSendIntent(journal)) problems.push('干净取消与未结的发令意图（sendIntent）冲突')
  if (String(slice?.status ?? '') === 'reverted') problems.push('干净取消与已经发布的已退回终态冲突')
  if (unresolvedRevertPartialOf(slice) === true) problems.push('干净取消与未结的模块退回事故（revertPartial）冲突')
  const items = Array.isArray(journal.items) ? journal.items : []
  for (const item of items) {
    const rel = String(item?.rel ?? '')
    if (item?.state !== 'pending') problems.push(`干净取消时 ${rel} 不是初始 pending（现在是 ${String(item?.state ?? '没写')}）`)
    if (item?.local !== 'pending') problems.push(`干净取消时 ${rel} 的本地状态不是 pending（现在是 ${String(item?.local ?? '没写')}）`)
    if (item?.attempts !== 0) problems.push(`干净取消时 ${rel} 的尝试次数不是 0（现在是 ${String(item?.attempts ?? '没写')}）`)
    if (item?.commandSent !== false) problems.push(`干净取消时 ${rel} 的发令标记不是 false`)
    if (item?.outcome !== null && item?.outcome !== undefined) problems.push(`干净取消时 ${rel} 已经写了结果 ${String(item.outcome)}`)
    if (item?.before !== null && item?.before !== undefined) problems.push(`干净取消时 ${rel} 已经写了 before 证据`)
    if (item?.after !== null && item?.after !== undefined) problems.push(`干净取消时 ${rel} 已经写了 after 证据`)
  }
  return { present: true, ok: problems.length === 0, problems }
}

/**
 * Judge one strict revert journal against the module and Slice records, without any I/O.
 *
 * @param options - `{ module, slice, sliceId, journal, journalPath? }`; `slice` defaults to the Slice
 *   with `sliceId` in `module.slices`; `journal === undefined` means absent, while `null` is a
 *   malformed (JSON null) value and is a conflict
 * @returns `{ state, hasJournal, blocking, closed, resumable, canStartFresh, sliceId, journalPath,
 *   journalPhase, settledBy, terminalMatched, generation, requestId, counts, reason, problems }`;
 *   `blocking` is true for conflict/unsettled, `closed` only for `closed`, `resumable` only for
 *   `unsettled`, `canStartFresh` for `absent` and `clean-cancel`; `reason` is safe to show (no path,
 *   no raw error) and `problems` carries the detailed sentences
 */
export function classifyRevertJournal({
  module = null, slice = null, sliceId = '', journal = undefined, journalPath = ''
} = {}) {
  const wantedId = textOf(sliceId) || textOf(slice?.id) || (isPlainObject(journal) ? textOf(journal.sliceId) : '')
  const targetSlice = isPlainObject(slice) ? slice : sliceOf(module, wantedId)
  const moduleGeneration = Number.isInteger(module?.planGeneration)
    ? module.planGeneration
    : (Number.isInteger(targetSlice?.generation) ? targetSlice.generation : 1)
  const sliceGeneration = Number.isInteger(targetSlice?.generation) ? targetSlice.generation : null
  const journalGeneration = revertJournalGenerationOf(journal)
  const counts = countsOf(journal)
  const base = baseResultOf({
    sliceId: wantedId, journalPath, moduleGeneration, sliceGeneration, journalGeneration, counts
  })
  if (journal === undefined) return base
  base.journal = isPlainObject(journal) ? journal : null

  const conflict = (problems, { journalPhase = null, requestId = '' } = {}) => ({
    ...base,
    state: 'conflict',
    hasJournal: true,
    blocking: true,
    closed: false,
    resumable: false,
    canStartFresh: false,
    journalPhase: journalPhase ?? (isPlainObject(journal) ? (textOf(journal.phase) || null) : null),
    requestId,
    reason: '退回归档读不出来、不完整或和模块状态对不上（冲突）',
    problems
  })

  if (!isPlainObject(journal)) return conflict(['退回归档不是一个对象（可能是 JSON null 或其他非对象内容）'])
  const phase = textOf(journal.phase)
  if (wantedId === '') return conflict(['没有给出片号，不能判定这份退回归档属于哪一片'])
  if (textOf(journal.sliceId) === '') return conflict(['退回归档里没有写片号'])
  if (!REVERT_JOURNAL_PHASES.includes(phase)) {
    return conflict([`退回归档的阶段 ${String(journal.phase ?? '没写')} 读不出来`])
  }
  const structural = revertJournalProblems({ journal, sliceId: journal.sliceId })
  const identity = identityProblemsOf(journal, { wantedId, moduleGeneration, sliceGeneration })
  if (structural.length > 0 || identity.length > 0) {
    return conflict([...structural, ...identity], { requestId: textOf(journal.requestId) })
  }

  const withPhase = {
    ...base,
    hasJournal: true,
    journalPhase: phase,
    requestId: textOf(journal.requestId)
  }
  const hasCleanCancelFact = journal.cleanCancel !== undefined && journal.cleanCancel !== null

  // The dedicated cancellation phase is the only place a cleanCancel fact may live. `prepared` is
  // ordinary preparation (the journal is durable before any local write), never a cancellation stage.
  if (phase === 'clean-cancel') {
    if (!hasCleanCancelFact) {
      return {
        ...withPhase,
        state: 'conflict',
        blocking: true,
        closed: false,
        resumable: false,
        canStartFresh: false,
        reason: '取消专用阶段没有结清事实（冲突）',
        problems: ['退回归档在取消专用阶段（clean-cancel）却没有写 cleanCancel 结清事实']
      }
    }
    const clean = cleanCancelVerdictOf({ journal, slice: targetSlice })
    if (clean.ok) {
      return {
        ...withPhase,
        state: 'clean-cancel',
        blocking: false,
        closed: false,
        resumable: false,
        canStartFresh: true,
        reason: '退回归档在取消专用阶段记着一次已核实的干净取消（未写未发），不阻塞正常推进，可同代从头预检'
      }
    }
    return {
      ...withPhase,
      state: 'conflict',
      blocking: true,
      closed: false,
      resumable: false,
      canStartFresh: false,
      reason: '退回归档里的干净取消事实不成立或和现场冲突（冲突）',
      problems: ['干净取消事实不成立或和现场冲突：', ...clean.problems]
    }
  }

  // A cleanCancel fact on any other phase (including a `completed` journal that would match its
  // reverted terminal) conflicts with that state; it never chooses one side and lets the other pass.
  if (hasCleanCancelFact) {
    return {
      ...withPhase,
      state: 'conflict',
      blocking: true,
      closed: false,
      resumable: false,
      canStartFresh: false,
      reason: '非取消专用阶段出现了取消结清事实（冲突）',
      problems: [`只有取消专用阶段（phase: 'clean-cancel'）才能带 cleanCancel；这份档案的阶段是 ${String(journal.phase ?? '没写')}，取消事实与其它状态并存时一律判冲突`]
    }
  }

  const match = terminalMatchOf({ journal, slice: targetSlice, moduleGeneration })

  if (phase === 'completed') {
    if (match.ok) {
      return {
        ...withPhase,
        state: 'closed',
        closed: true,
        terminalMatched: true,
        settledBy: 'completed-journal',
        canStartFresh: false,
        reason: '退回逐件档案已完成，和模块的已退回终态准确匹配（已结清）'
      }
    }
    return {
      ...withPhase,
      state: 'conflict',
      blocking: true,
      canStartFresh: false,
      reason: '退回逐件档案记着已经完成，但模块的已退回终态和它对不上（冲突）',
      problems: ['退回归档记着已经完成，但模块不是匹配的已退回终态：', ...match.problems]
    }
  }

  if (String(targetSlice?.status ?? '') === 'reverted') {
    if (match.ok) {
      return {
        ...withPhase,
        state: 'closed',
        closed: true,
        terminalMatched: true,
        settledBy: 'terminal-match',
        canStartFresh: false,
        reason: '模块的已退回终态和退回归档准确匹配（已结清）'
      }
    }
    return {
      ...withPhase,
      state: 'conflict',
      blocking: true,
      canStartFresh: false,
      reason: '模块写着已退回，但退回归档和终态证据对不上（冲突）',
      problems: ['模块写着已退回，但退回归档和终态证据对不上：', ...match.problems]
    }
  }

  const stopReason = isPlainObject(journal.stop) ? textOf(journal.stop.reason) : ''
  return {
    ...withPhase,
    state: 'unsettled',
    blocking: true,
    closed: false,
    resumable: true,
    canStartFresh: false,
    reason: `退回逐件档案未结（已处理 ${counts.processed} 项、未处理 ${counts.pending} 项、未知待核 ${counts.unknown} 项）`,
    problems: stopReason === '' ? [] : [`停止原因：${stopReason}`]
  }
}

/**
 * Read the fixed active-slot journal of one Slice safely and parse it.
 *
 * Only `<moduleDir>/<sliceId>/<sliceId>-revert-journal.json` is ever opened, and its real path has to
 * stay inside the Slice directory (which itself has to stay inside the module directory); a link that
 * escapes is a conflict. A missing file is the only `absent` answer; a JSON `null` is a conflict, not
 * a missing file. No patch file is opened.
 * @param options - `{ moduleDir, sliceId }`
 * @returns `{ kind: 'absent' | 'conflict' | 'journal', path, journal?, problems?, hasJournal? }`
 */
async function readActiveJournal({ moduleDir, sliceId }) {
  const baseDir = textOf(moduleDir)
  if (baseDir === '') {
    return { kind: 'conflict', path: '', hasJournal: false, problems: ['没有给出模块目录'] }
  }
  const path = revertJournalPath(baseDir, sliceId)
  const sliceDir = join(baseDir, sliceId)
  let realBase
  try {
    realBase = await realpath(baseDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent', path }
    return { kind: 'conflict', path, hasJournal: true, problems: [`模块目录解析不了（${reasonOf(error)}）`] }
  }
  let sliceInfo
  try {
    sliceInfo = await lstat(sliceDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent', path }
    return { kind: 'conflict', path, hasJournal: true, problems: [`片的目录读不出来（${reasonOf(error)}）`] }
  }
  let realSlice
  try {
    realSlice = await realpath(sliceDir)
  } catch (error) {
    return { kind: 'conflict', path, hasJournal: true, problems: [`片的目录解析不了（${reasonOf(error)}）`] }
  }
  if (!isInsideDirectory(realBase, realSlice)) {
    return { kind: 'conflict', path, hasJournal: true, problems: ['片的目录链接到了模块目录之外'] }
  }
  if (!sliceInfo.isDirectory() && !sliceInfo.isSymbolicLink()) {
    return { kind: 'conflict', path, hasJournal: true, problems: ['片的位置不是一个目录'] }
  }
  try {
    const followedSlice = await stat(sliceDir)
    if (!followedSlice.isDirectory()) {
      return { kind: 'conflict', path, hasJournal: true, problems: ['片的位置不是一个目录'] }
    }
  } catch (error) {
    return { kind: 'conflict', path, hasJournal: true, problems: [`片的目录读不出来（${reasonOf(error)}）`] }
  }
  try {
    await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent', path }
    return { kind: 'conflict', path, hasJournal: true, problems: [`退回归档读不出来（${reasonOf(error)}）`] }
  }
  let realJournal
  try {
    realJournal = await realpath(path)
  } catch (error) {
    return { kind: 'conflict', path, hasJournal: true, problems: [`退回归档的路径解析不了（${reasonOf(error)}）`] }
  }
  if (!isInsideDirectory(realSlice, realJournal)) {
    return { kind: 'conflict', path, hasJournal: true, problems: ['退回归档链接到了本片目录之外'] }
  }
  let followed
  try {
    followed = await stat(path)
  } catch (error) {
    return { kind: 'conflict', path, hasJournal: true, problems: [`退回归档读不出来（${reasonOf(error)}）`] }
  }
  if (!followed.isFile()) {
    return { kind: 'conflict', path, hasJournal: true, problems: ['退回归档的位置不是一个普通文件'] }
  }
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    return { kind: 'conflict', path, hasJournal: true, problems: [`退回归档读不出来（${reasonOf(error)}）`] }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return { kind: 'conflict', path, hasJournal: true, problems: ['退回归档不是合法 JSON，读不出上次做到了哪一步'] }
  }
  if (value === null) {
    return { kind: 'conflict', path, hasJournal: true, problems: ['退回归档的内容是 JSON null，不是一份档案'] }
  }
  return { kind: 'journal', path, hasJournal: true, journal: value }
}

/**
 * Read this Slice's own active-slot revert journal from disk and classify it. Read-only: it never
 * writes, never reads another Slice's journal or `.archive`, and never opens any patch file.
 *
 * @param options - `{ moduleDir, module, slice, sliceId }`; `slice` defaults to the Slice with
 *   `sliceId` in `module.slices`
 * @returns the same shape as `classifyRevertJournal`, plus the `journalPath` that was inspected
 */
export async function revertJournalStateOf({ moduleDir, module = null, slice = null, sliceId = '' } = {}) {
  const rawId = textOf(sliceId) || textOf(slice?.id) || ''
  const targetSlice = isPlainObject(slice) ? slice : sliceOf(module, rawId)
  const moduleGeneration = Number.isInteger(module?.planGeneration)
    ? module.planGeneration
    : (Number.isInteger(targetSlice?.generation) ? targetSlice.generation : 1)
  const sliceGeneration = Number.isInteger(targetSlice?.generation) ? targetSlice.generation : null
  const wantedId = safeSliceIdOf(rawId)
  if (wantedId === '') {
    return {
      ...baseResultOf({ sliceId: rawId, moduleGeneration, sliceGeneration }),
      state: 'conflict',
      hasJournal: false,
      blocking: true,
      canStartFresh: false,
      reason: '片号不能定位到本片的活动档案位置（冲突）',
      problems: [`片号 ${JSON.stringify(rawId)} 不能作为本片目录名`]
    }
  }
  const read = await readActiveJournal({ moduleDir, sliceId: wantedId })
  if (read.kind === 'absent') {
    return baseResultOf({ sliceId: wantedId, journalPath: read.path, moduleGeneration, sliceGeneration })
  }
  if (read.kind === 'conflict') {
    return {
      ...baseResultOf({ sliceId: wantedId, journalPath: read.path, moduleGeneration, sliceGeneration }),
      state: 'conflict',
      hasJournal: read.hasJournal !== false,
      blocking: true,
      closed: false,
      resumable: false,
      canStartFresh: false,
      reason: '退回归档读不出来、不完整或和模块状态对不上（冲突）',
      problems: read.problems
    }
  }
  return classifyRevertJournal({
    module, slice: targetSlice, sliceId: wantedId, journal: read.journal, journalPath: read.path
  })
}
