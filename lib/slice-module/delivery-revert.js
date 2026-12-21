/**
 * Strict per-item revert: durable journal, per-item trusted authorization, deadlines and interruption.
 *
 * The legacy revert action already reverses a verified patch and un-opens P4 files through the strict
 * reader. This module adds what a Git/P4 mixed delivery needs on top of that evidence chain:
 * - one durable journal, written before the first byte, that keeps every item's state
 *   (`processed` / `pending` / `unknown`) and its before/after evidence so a later process can resume;
 * - a per-item authorization port (`context.deliveryRevert.authorizeItem`), asked at the entrance, before
 *   and after every item and before the terminal module write; a revocation, an ownership/mapping drift,
 *   a module change or the deadline stops the remaining work immediately;
 * - a strict separation of "no command was sent" (`pending`) from "a command was sent but its result cannot
 *   be proven" (`unknown`), so a partial outcome is never written as a normal completion and the ordinary
 *   revert path is never used as a fallback.
 *
 * Nothing here decides authorization on its own: every proof comes from the caller (module records, strict
 * P4 reads, the trusted port). This module only carries the facts and makes the stop rules deterministic.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compareRevertPlans } from './delivery-p4.js'
import { writeTextAtomic } from './fs-utils.js'

/** Version of the journal written by this module. */
export const REVERT_JOURNAL_VERSION = 1

/** Item states kept per file. Only `processed` says the item is really finished. */
export const REVERT_ITEM_STATES = ['pending', 'processed', 'unknown']

/** The stop kinds carried by a journal and by the action answer. */
export const REVERT_STOP_KINDS = ['revoked', 'changed', 'timeout', 'unknown']

/** Default overall budget of one strict revert when neither the host nor the caller gives one. */
export const DEFAULT_REVERT_TIMEOUT_MS = 120_000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

/** Current clock value of an action context, as epoch milliseconds when it can be read. */
export function nowMsOf(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : (provided ?? Date.now())
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : Date.now()
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : Date.now()
}

/** Current clock value as the ISO text the journal stores. */
export function nowTextOf(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : (provided ?? new Date().toISOString())
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' && value !== '' ? value : new Date().toISOString()
}

/** Normalize any stop kind a host or an internal proof gives into the four journal kinds. */
export function normalizeStopKind(kind, fallback = 'unknown') {
  const value = textOf(kind).toLowerCase()
  if (value === 'revoked' || value === 'unauthorized' || value === 'auth-revoked') return 'revoked'
  if (value === 'changed' || value === 'drift' || value === 'ownership-changed' || value === 'mapping-changed') return 'changed'
  if (value === 'timeout' || value === 'timed-out' || value === 'deadline') return 'timeout'
  if (value === 'unknown' || value === 'state-unknown' || value === 'command-unknown') return 'unknown'
  return fallback
}

/** Chinese label of one stop kind for the action text. */
export function stopKindTextOf(kind) {
  if (kind === 'revoked') return '授权被撤回'
  if (kind === 'changed') return '归属或映射发生变化'
  if (kind === 'timeout') return '超过截止时间'
  return '状态未知'
}

/**
 * The path of the strict journal of one Slice.
 * @param moduleDir - absolute module directory
 * @param sliceId - Slice id
 * @returns the absolute path
 */
export function revertJournalPath(moduleDir, sliceId) {
  return join(String(moduleDir ?? ''), String(sliceId ?? ''), `${String(sliceId ?? '')}-revert-journal.json`)
}

/**
 * The trusted per-item revert port of this call.
 *
 * A port that is present but cannot be called is not ignored: it is reported so the strict path refuses
 * instead of falling back to the ordinary revert.
 * @param context - action context
 * @returns `{ installed, port, problem }`; `port` is null unless the seam can really answer
 */
export function revertPortOf(context = {}) {
  const value = context?.deliveryRevert
  if (value === undefined || value === null) return { installed: false, port: null, problem: null }
  if (!isPlainObject(value) || typeof value.authorizeItem !== 'function') {
    return {
      installed: true, port: null,
      problem: '受信逐件授权端口 deliveryRevert 的形状不对（缺 authorizeItem 方法）：不能按普通回退继续'
    }
  }
  return { installed: true, port: value, problem: null }
}

/**
 * Whether a Slice needs the strict revert path.
 *
 * Only a delivery-protocol Slice takes it. A Slice on the old path keeps its exact old behaviour. A
 * delivery Slice needs the strict path whenever the trusted per-item port is installed, or when the
 * module has any P4 area (P4-only or mixed) so ordinary P4/Git revert can never replace it.
 * @param options - `{ context, module, slice }`
 * @returns `{ required, reason }`
 */
export function strictRevertRequiredOf({ context = {}, module = null, slice = null } = {}) {
  if (!isPlainObject(slice) || !isPlainObject(slice.deliveryV2)) return { required: false, reason: '' }
  if (slice.deliveryV2.schema !== 1) return { required: false, reason: '' }
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const values = Object.values(workspaces).filter(isPlainObject)
  const hasP4 = values.some((item) => textOf(item.vcs) === 'p4')
  const hasUnsupported = values.some((item) => !['git', 'p4'].includes(textOf(item.vcs)))
  const port = revertPortOf(context)
  if (port.installed || hasP4 || hasUnsupported) return { required: true, reason: hasP4 ? 'has-p4' : (port.installed ? 'trusted-port' : 'unsupported-area') }
  return { required: false, reason: '' }
}

/**
 * The overall deadline of one strict revert.
 *
 * The host port may give `timeoutMs`; a valid per-call seam `context.revertTimeoutMs` is only read for the
 * owned offline tests. The deadline never extends a shorter one already in force.
 * @param options - `{ context, timeoutMs }`
 * @returns `{ deadlineAt, timeoutMs, nowMs }`; `deadlineAt` is epoch milliseconds
 */
export function revertDeadlineOf({ context = {}, timeoutMs = null } = {}) {
  const host = context?.deliveryRevert
  const candidates = [
    timeoutMs,
    Number.isFinite(host?.timeoutMs) ? host.timeoutMs : null,
    Number.isFinite(context?.revertTimeoutMs) ? context.revertTimeoutMs : null
  ].filter((value) => Number.isFinite(value) && value > 0)
  const budget = candidates.length > 0 ? Math.min(...candidates.map((value) => Math.floor(value))) : DEFAULT_REVERT_TIMEOUT_MS
  return { deadlineAt: nowMsOf(context) + budget, timeoutMs: budget, nowMs: () => nowMsOf(context) }
}

/** Whether the deadline has been reached at this point. */
export function revertDeadlineExpired(deadline) {
  return deadline !== null && deadline !== undefined && deadline.deadlineAt !== null
    && deadline.nowMs() >= deadline.deadlineAt
}

/**
 * Run one host authorization call under the remaining budget.
 *
 * Only the host seam is raced here: the promise it returns writes nothing by itself. P4 commands are
 * bounded by their own `timeoutMs` and are never abandoned while still running.
 * @param promise - the seam answer
 * @param deadline - value from `revertDeadlineOf`
 * @returns the seam answer
 * @throws an Error with `code: 'REVERT_TIMEOUT'` when the remaining budget is exhausted first
 */
async function withinDeadline(promise, deadline) {
  if (deadline === null || deadline === undefined || deadline.deadlineAt === null) return promise
  const remaining = deadline.deadlineAt - deadline.nowMs()
  if (remaining <= 0) {
    const error = new Error('整次退回的截止时间已到')
    error.code = 'REVERT_TIMEOUT'
    throw error
  }
  let timer = null
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('受信宿主的逐件授权复核超时')
      error.code = 'REVERT_TIMEOUT'
      reject(error)
    }, remaining)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * Ask the trusted port about one item or one phase.
 *
 * The request carries the live module/Slice and the opaque authorization value the port itself returned at
 * the entrance; no request field ever invents an authorization. A port that throws, returns a non-object or
 * is late is a refusal, never a pass.
 * @param options - `{ port, phase, item, items, baseRequestOf, authorization, deadline, signal }`
 * @returns `{ ok, kind, reason, authorization }`; `kind` is one of `revoked` / `changed` / `timeout` / `unknown`
 */
export async function authorizeRevertPhase({
  port, phase, item = null, items = [], baseRequestOf, authorization = null, deadline = null, signal = null
} = {}) {
  if (port === null || port === undefined) return { ok: true, kind: null, reason: null, authorization }
  let base = {}
  try {
    base = typeof baseRequestOf === 'function' ? await baseRequestOf({ phase, item }) : (baseRequestOf ?? {})
  } catch (error) {
    return { ok: false, kind: 'unknown', reason: `读不出这次调用的现场（${reasonOf(error)}）`, authorization }
  }
  const request = {
    ...base,
    phase,
    item: item === null ? null : { ...item },
    items: Array.isArray(items) ? items.map((entry) => ({ ...entry })) : [],
    authorization,
    deadlineAt: deadline?.deadlineAt ?? base.deadlineAt ?? null,
    signal: signal ?? base.signal ?? null
  }
  let answer
  try {
    answer = await withinDeadline(Promise.resolve().then(() => port.authorizeItem(request)), deadline)
  } catch (error) {
    if (error?.code === 'REVERT_TIMEOUT') {
      return { ok: false, kind: 'timeout', reason: `${phase} 阶段超过截止时间：${reasonOf(error)}`, authorization }
    }
    return { ok: false, kind: 'unknown', reason: `受信逐件授权端口调用失败：${reasonOf(error)}`, authorization }
  }
  if (!isPlainObject(answer)) {
    return { ok: false, kind: 'unknown', reason: '受信逐件授权端口没有给出对象答复：按未知处理', authorization }
  }
  if (Number.isFinite(answer.deadlineAt) && deadline !== null && deadline !== undefined) {
    if (deadline.deadlineAt === null || answer.deadlineAt < deadline.deadlineAt) deadline.deadlineAt = answer.deadlineAt
  }
  if (answer.ok === true) {
    return { ok: true, kind: null, reason: null, authorization: answer.authorization ?? authorization }
  }
  const kind = normalizeStopKind(answer.kind, 'unknown')
  const reason = textOf(answer.reason) || (kind === 'revoked' ? '受信宿主撤回了逐件授权' : '受信宿主没有同意这一项的退回')
  return { ok: false, kind, reason, authorization }
}

/** Public per-item facts handed to the port; no evidence payloads travel through the seam. */
export function revertItemsForPortOf(items, extra = {}) {
  const list = Array.isArray(items) ? items : []
  return list.map((item, index) => ({
    rel: item.rel,
    workspace: item.workspace,
    workspaceName: item.workspaceName,
    vcs: item.vcs,
    kind: item.kind,
    status: item.status,
    state: item.state,
    outcome: item.outcome ?? null,
    index,
    total: list.length,
    ...extra
  }))
}

/**
 * Ask the trusted port once for every item at the entrance.
 *
 * Every answer is kept separately: one denied item stops the whole revert before the first write, and the
 * opaque values of the granted items travel back to the port on the following phases.
 * @param options - `{ port, baseRequestOf, items, deadline }`
 * @returns `{ ok, kind, reason, authorizations: Map<rel, opaque>, deadline }`
 */
export async function authorizeRevertEntrance({ port, baseRequestOf, items = [], deadline = null } = {}) {
  const authorizations = new Map()
  const publicItems = revertItemsForPortOf(items)
  for (const item of publicItems) {
    if (revertDeadlineExpired(deadline)) {
      return { ok: false, kind: 'timeout', reason: '到达入口时已经超过截止时间', authorizations, deadline }
    }
    const answer = await authorizeRevertPhase({
      port, phase: 'entrance', item, items: publicItems, baseRequestOf, authorization: null, deadline
    })
    if (!answer.ok) return { ok: false, kind: answer.kind, reason: answer.reason, authorizations, deadline }
    authorizations.set(item.rel, answer.authorization ?? null)
  }
  return { ok: true, kind: null, reason: null, authorizations, deadline }
}

/**
 * Build a fresh strict journal for one revert attempt.
 *
 * @param options - `{ sliceId, fromCheck, base, snapshotId, patchPath, patchSha256, candidateId, policyId,
 *   clNumber, items, at, areaDigest }`; `items` is the list from the verified tree difference with its
 *   `{ rel, status, kind, workspace, workspaceName, vcs, plan }`
 * @returns the journal document (JSON-serializable)
 */
export function newRevertJournal({
  sliceId, fromCheck, base, snapshotId, patchPath, patchSha256, candidateId = null, policyId = null,
  clNumber = null, items = [], at = '', areaDigest = '', requestId = '', planGeneration = null
} = {}) {
  return {
    version: REVERT_JOURNAL_VERSION,
    mode: 'strict',
    sliceId: String(sliceId ?? ''),
    // Identity of this journal generation: the creating call's internal UUID (a resume keeps it) and the
    // positive module plan generation the evidence chain was proved under. The classifier refuses an
    // archive without them; commands use their own occupation requestId inside sendIntent.
    requestId: String(requestId ?? ''),
    planGeneration: Number.isInteger(planGeneration) ? planGeneration : null,
    fromCheck: Number.isInteger(fromCheck) ? fromCheck : null,
    base: String(base ?? ''),
    snapshotId: String(snapshotId ?? ''),
    patchPath: String(patchPath ?? ''),
    patchSha256: String(patchSha256 ?? ''),
    candidateId: candidateId === null ? null : String(candidateId),
    policyId: policyId === null ? null : String(policyId),
    clNumber: clNumber === null ? null : clNumber,
    areaDigest: String(areaDigest ?? ''),
    createdAt: String(at ?? ''),
    updatedAt: String(at ?? ''),
    phase: 'prepared',
    items: (Array.isArray(items) ? items : []).map((item, index) => ({
      rel: String(item?.rel ?? ''),
      status: String(item?.status ?? ''),
      kind: item?.kind === 'p4' ? 'p4' : 'git',
      workspace: String(item?.workspace ?? ''),
      workspaceName: String(item?.workspaceName ?? ''),
      vcs: String(item?.vcs ?? ''),
      index,
      state: 'pending',
      outcome: null,
      reason: '',
      local: 'pending',
      commandSent: false,
      attempts: 0,
      plan: isPlainObject(item?.plan) ? { ...item.plan } : null,
      before: null,
      after: null
    })),
    // Durable send intent: non-null from just before the final authorization / recheck of one P4 command
    // until its outcome is proven (or until it is proven that no process was ever spawned). An unsettled
    // sendIntent means the command may have reached the server; a recovery must check the server before
    // any replay. `null`/absent means cleared.
    sendIntent: null,
    stop: null,
    completedAt: null
  }
}

/**
 * Why an existing journal cannot be used to continue this revert, or an empty list.
 *
 * A journal of another Slice, another snapshot or another check is never reused: continuing on it could
 * skip or repeat a file of a different version.
 * @param options - `{ journal, sliceId, snapshotId, fromCheck }`
 * @returns the problems, one sentence each
 */
export function revertJournalProblems({ journal, sliceId = '', snapshotId = '', fromCheck = null } = {}) {
  const problems = []
  if (!isPlainObject(journal)) return ['退回归档不是一个对象']
  if (journal.version !== REVERT_JOURNAL_VERSION) problems.push(`退回归档的版本是 ${String(journal.version ?? '没写')}，不是 ${REVERT_JOURNAL_VERSION}`)
  if (journal.mode !== 'strict') problems.push('退回归档不是严格逐件模式的记录')
  if (String(journal.sliceId ?? '') !== String(sliceId ?? '')) {
    problems.push(`退回归档属于 ${String(journal.sliceId ?? '没写')}，不是 ${String(sliceId ?? '没写')}`)
  }
  if (snapshotId !== '' && String(journal.snapshotId ?? '') !== String(snapshotId)) {
    problems.push(`退回归档记的快照 ${String(journal.snapshotId || '没写')} 和现在验证的快照 ${snapshotId} 不一样`)
  }
  if (fromCheck !== null && journal.fromCheck !== fromCheck) {
    problems.push(`退回归档记的检查号 ${String(journal.fromCheck ?? '没写')} 和最后一次检查 ${String(fromCheck)} 不一样`)
  }
  if (!Array.isArray(journal.items)) {
    problems.push('退回归档里没有逐件清单')
    return problems
  }
  const seen = new Set()
  for (const item of journal.items) {
    const rel = textOf(item?.rel)
    if (rel === '') {
      problems.push('退回归档里有一项没有文件名')
      continue
    }
    if (seen.has(rel)) {
      problems.push(`退回归档里 ${rel} 出现了两次`)
      continue
    }
    seen.add(rel)
    if (!REVERT_ITEM_STATES.includes(item?.state)) {
      problems.push(`退回归档里 ${rel} 的状态 ${String(item?.state ?? '没写')} 读不出来`)
    }
    if (item?.kind !== 'git' && item?.kind !== 'p4') {
      problems.push(`退回归档里 ${rel} 的类型 ${String(item?.kind ?? '没写')} 读不出来`)
    }
  }
  return problems
}

/**
 * Why a durable send intent cannot be trusted as this archive's own intent for one item, or `[]`.
 *
 * The intent is a single top-level record (`journal.sendIntent`). Before any recovery reads the server or
 * clears it, its generation, slice, candidate, policy, check, snapshot, patch digest, file list and the
 * recorded plan of that item all have to match the archive. Anything else is a conflict: the intent is
 * neither consumed nor cleared and the item is not replayed.
 * @param options - `{ journal, intent?, item? }`; `intent` defaults to `journal.sendIntent`
 * @returns problems, one sentence each
 */
export function sendIntentProblemsOf({ journal, intent = journal?.sendIntent, item = null } = {}) {
  const problems = []
  if (!isPlainObject(intent)) return ['发令意图不是一个对象']
  if (!isPlainObject(journal)) return ['退回归档不可读，不能核对发令意图']
  const same = (left, right) => String(left ?? '') === String(right ?? '')
  if (!same(intent.sliceId, journal.sliceId)) {
    problems.push(`发令意图的片号 ${textOf(intent.sliceId) || '没写'} 和档案 ${textOf(journal.sliceId) || '没写'} 不一致`)
  }
  if (intent.planGeneration !== journal.planGeneration) {
    problems.push(`发令意图的计划代次 ${String(intent.planGeneration ?? '没写')} 和档案 ${String(journal.planGeneration ?? '没写')} 不一致`)
  }
  if (!same(intent.candidateId, journal.candidateId)) problems.push('发令意图的候选号和档案不一致')
  if (!same(intent.policyId, journal.policyId)) problems.push('发令意图的策略和档案不一致')
  if (intent.fromCheck !== journal.fromCheck) {
    problems.push(`发令意图的检查号 ${String(intent.fromCheck ?? '没写')} 和档案 ${String(journal.fromCheck ?? '没写')} 不一致`)
  }
  if (!same(intent.snapshotId, journal.snapshotId)) problems.push('发令意图的快照和档案不一致')
  if (!same(intent.patchSha256, journal.patchSha256)) problems.push('发令意图的补丁摘要和档案不一致')
  const journalFiles = (Array.isArray(journal.items) ? journal.items : []).map((entry) => String(entry?.rel ?? ''))
  const intentFiles = Array.isArray(intent.files) ? intent.files.map((value) => String(value ?? '')) : null
  if (intentFiles === null || intentFiles.length !== journalFiles.length
    || intentFiles.some((rel, index) => rel !== journalFiles[index])) {
    problems.push('发令意图的文件清单和档案不一致')
  }
  const intentRel = String(intent.item ?? intent.rel ?? '')
  if (intentRel === '') problems.push('发令意图没有写文件')
  const target = item ?? (Array.isArray(journal.items)
    ? journal.items.find((entry) => String(entry?.rel ?? '') === intentRel) ?? null
    : null)
  if (target === null) {
    problems.push(`发令意图的文件 ${intentRel || '没写'} 不属于这份档案`)
    return problems
  }
  if (String(target.rel ?? '') !== intentRel) {
    problems.push(`发令意图的文件 ${intentRel} 和当前这一项 ${String(target.rel ?? '')} 不一致`)
  }
  if (!isPlainObject(intent.plan)) problems.push('发令意图没有写计划')
  else if (!isPlainObject(target.plan)) problems.push('档案里这一项没有记录计划，不能和发令意图比较')
  else {
    const drift = compareRevertPlans([target.plan], [intent.plan])
    if (drift.length > 0) problems.push(`发令意图的计划和档案记录不一致：${drift.join('；')}`)
  }
  return problems
}

/**
 * Read one strict journal.
 * @param options - `{ moduleDir, sliceId }`
 * @returns `{ journal, problem, path }`; `journal` is null when the file does not exist or is unreadable
 */
export async function readRevertJournal({ moduleDir, sliceId } = {}) {
  const path = revertJournalPath(moduleDir, sliceId)
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { journal: null, problem: null, path }
    return { journal: null, problem: `退回归档读不出来（${reasonOf(error)}）`, path }
  }
  try {
    return { journal: JSON.parse(text), problem: null, path }
  } catch {
    return { journal: null, problem: '退回归档不是合法 JSON，读不出上次做到了哪一步', path }
  }
}

/**
 * Persist the journal atomically. It is written before the first byte and after every item change, so a
 * process that dies at any point leaves the facts of what already happened on disk.
 * @param options - `{ moduleDir, sliceId, journal }`
 */
export async function writeRevertJournal({ moduleDir, sliceId, journal } = {}) {
  const path = revertJournalPath(moduleDir, sliceId)
  await writeTextAtomic(path, `${JSON.stringify(journal, null, 2)}\n`, 'utf8')
  return path
}

/**
 * Summarize the per-item states of one journal.
 * @param journal - strict journal
 * @returns `{ processed, pending, unknown, allProcessed, anyUnknown, items }` with `items` as plain facts
 */
export function summarizeRevertJournal(journal) {
  const items = Array.isArray(journal?.items) ? journal.items : []
  const processed = items.filter((item) => item.state === 'processed')
  const pending = items.filter((item) => item.state !== 'processed' && item.state !== 'unknown')
  const unknown = items.filter((item) => item.state === 'unknown')
  return {
    processed, pending, unknown,
    allProcessed: items.length > 0 && processed.length === items.length,
    anyUnknown: unknown.length > 0,
    items: items.map((item) => revertItemFactsOf(item))
  }
}

/** The plain, serializable per-item facts stored under `slice.revertPartial.items`. */
export function revertItemFactsOf(item, extra = {}) {
  return {
    rel: String(item?.rel ?? ''),
    kind: item?.kind === 'p4' ? 'p4' : 'git',
    workspace: String(item?.workspace ?? ''),
    workspaceName: String(item?.workspaceName ?? ''),
    vcs: String(item?.vcs ?? ''),
    status: String(item?.status ?? ''),
    state: item?.state === 'processed' ? 'processed' : (item?.state === 'unknown' ? 'unknown' : 'pending'),
    outcome: item?.outcome ?? null,
    reason: String(item?.reason ?? ''),
    commandSent: item?.commandSent === true,
    local: String(item?.local ?? 'pending'),
    before: isPlainObject(item?.before) ? { ...item.before } : null,
    after: isPlainObject(item?.after) ? { ...item.after } : null,
    ...extra
  }
}

/**
 * One line per item for the action text: `rel：已处理 / 未处理 / 未知` with the reason.
 * @param items - journal items
 * @returns the lines
 */
export function revertItemLinesOf(items) {
  return (Array.isArray(items) ? items : []).map((item) => {
    const stateText = item.state === 'processed' ? '已处理' : (item.state === 'unknown' ? '未知（待核）' : '未处理')
    const outcomeText = item.outcome === 'full' ? '完整退回'
      : (item.outcome === 'kept-open' ? '本地已退、打开状态主动保留'
        : (item.outcome === 'git-restored' ? '本地内容已还原' : (item.outcome === 'local-only' ? '本地已退、服务端未退或未知' : '')))
    return `  ${item.rel}：${stateText}${outcomeText === '' ? '' : `（${outcomeText}）`}${item.reason === '' ? '' : `——${item.reason}`}`
  })
}

/**
 * Run the strict per-item loop over a journal whose local content has already been restored.
 *
 * Before each item the deadline, the trusted per-item authorization and the caller's state proof are asked
 * again; a denial, a change or a timeout stops the remaining items immediately and leaves them in the
 * journal untouched. A processed item is only recorded as such when its outcome was proven (P4 read-back or
 * verified local content); a command that was sent without a provable outcome is recorded as `unknown`.
 * Nothing here re-sends a command that was already tried: a later call may retry an `unknown` item after
 * re-proving its current state through `verifyProcessed` and a fresh plan.
 *
 * @param options - `{ journal, context, port, deadline, authorizations, baseRequestOf, checkState, planP4,
 *   applyP4, verifyProcessed, onJournalWrite }`
 *   - `checkState({ item, phase })` answers `{ ok, kind?, reason? }`: module state unchanged, writers stopped,
 *     slice authorization still in force.
 *   - `planP4({ items })` answers `{ ok, problems, plans, clNumber }` from the strict P4 reader for the
 *     given P4 journal items.
 *   - `applyP4({ plan, beforeItem, item })` answers the single-item result of `p4RevertApply`:
 *     `{ ok, stopped, items: [{ rel, outcome, reason, commandSent }] }`.
 *   - `verifyProcessed({ item })` answers `{ ok, reason?, evidence? }` for an item already marked processed
 *     (used on resume and as the after-proof).
 * @returns `{ stop, journal, summary }`
 */
export async function runStrictRevertItems({
  journal, context = {}, port = null, deadline = null, authorizations = new Map(),
  baseRequestOf = null, checkState = null, planP4 = null, applyP4 = null, verifyProcessed = null,
  verifyUnknown = null, onJournalWrite = null
} = {}) {
  const items = Array.isArray(journal?.items) ? journal.items : []
  const publicOf = () => revertItemsForPortOf(items)
  let stop = journal.stop ?? null
  let blocked = null

  const persist = async () => {
    journal.updatedAt = nowTextOf(context)
    if (typeof onJournalWrite !== 'function') return
    try {
      await onJournalWrite(journal)
    } catch (error) {
      // A stop that must keep the occupation (unsettled intent / unproven close) still keeps it when the
      // final journal write itself fails: the caller propagates this flag to the hold release decision.
      if (stop?.keepHold === true) error.keepHold = true
      throw error
    }
  }
  const halt = (kind, reason) => {
    stop = { kind: normalizeStopKind(kind, 'unknown'), reason: String(reason ?? '原因不明'), at: nowTextOf(context) }
    journal.stop = stop
  }
  const expired = () => revertDeadlineExpired(deadline)

  /**
   * Run one per-item authorization phase, then treat a negative answer as the stop reason.
   */
  const authFor = async (phase, item, authorization) => {
    if (port === null) return { ok: true, authorization }
    const answer = await authorizeRevertPhase({
      port, phase, item, items: publicOf(), baseRequestOf, authorization, deadline,
      signal: context?.exec?.signal ?? null
    })
    return answer
  }

  // An item already recorded as processed is re-proven before it is skipped; an unprovable item is demoted
  // to `unknown` instead of staying written as complete.
  if (typeof verifyProcessed === 'function') {
    for (const item of items) {
      if (item.state !== 'processed') continue
      if (expired()) {
        halt('timeout', '重启核对已处理项时已经超过截止时间')
        await persist()
        return { stop, journal, summary: summarizeRevertJournal(journal) }
      }
      let verified = null
      try {
        verified = await verifyProcessed({ item, journal })
      } catch (error) {
        verified = { ok: false, reason: reasonOf(error) }
      }
      if (verified === null || verified?.ok !== true) {
        item.state = 'unknown'
        item.reason = `重启复核已处理项失败：${String(verified?.reason ?? '不能再证明这一项已经完成')}`
        halt('unknown', item.reason)
        await persist()
        return { stop, journal, summary: summarizeRevertJournal(journal) }
      }
      if (isPlainObject(verified.evidence)) {
        item.after = { ...(isPlainObject(item.after) ? item.after : {}), recovered: verified.evidence }
      }
      // A crash can leave the send intent of an already proven processed item behind; its identity and
      // plan are checked before it is consumed, and the result proof sets commandSent only now.
      const leftover = isPlainObject(journal.sendIntent) ? journal.sendIntent : null
      if (leftover !== null && String(leftover.item ?? leftover.rel ?? '') === item.rel) {
        const intentProblems = sendIntentProblemsOf({ journal, intent: leftover, item })
        if (intentProblems.length > 0) {
          item.reason = `已处理项遗留的发令意图和档案对不上：${intentProblems.join('；')}；不消费也不清除`
          halt('unknown', item.reason)
          await persist()
          return { stop, journal, summary: summarizeRevertJournal(journal) }
        }
        item.commandSent = true
        const previousIntent = journal.sendIntent
        journal.sendIntent = null
        try {
          await persist()
        } catch (error) {
          journal.sendIntent = previousIntent
          throw error
        }
      }
    }
  }

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item.state === 'processed') continue
    if (stop !== null) break
    if (item.kind !== 'p4') {
      item.reason = '这一项是 Git 文件，但本地还原尚未完成，不能在 P4 命令阶段继续写'
      halt('changed', item.reason)
      await persist()
      break
    }
    // A durable sendIntent means this command MAY already have reached the server. It does not set
    // `commandSent` and does not itself prove anything: only a trusted server read (result proof) or a
    // spawn observed by this call may set commandSent. Its identity/generation/files/plan are checked
    // before any recovery read or clearing; a mismatch stops without consuming or clearing it.
    const intent = isPlainObject(journal.sendIntent) ? journal.sendIntent : null
    if (intent !== null) {
      const intentProblems = sendIntentProblemsOf({ journal, intent, item })
      if (item.state !== 'processed') item.state = 'unknown'
      if (intentProblems.length > 0) {
        item.reason = `发令意图和档案/当前项对不上：${intentProblems.join('；')}；不恢复、不清除、不重放`
        halt('unknown', item.reason)
        await persist()
        break
      }
    }
    // An item whose previous command may have been sent (a durable intent) or was sent without a proven
    // result is re-read before anything else: if the fresh View/opened answer now proves the desired end
    // state it becomes processed with that evidence; if it is still open in the planned CL the normal
    // re-plan/retry path goes on; any other answer keeps it unknown and stops.
    const needsVerify = intent !== null || (item.state === 'unknown' && item.commandSent === true)
    if (needsVerify) {
      if (typeof verifyUnknown !== 'function') {
        item.reason = '逐件档案里有未结的发令意图/未知项，但没有可用的服务端核对：按未知停下，不重放'
        halt('unknown', item.reason)
        await persist()
        break
      }
      let recovered = null
      try {
        recovered = await verifyUnknown({ item, journal, intent })
      } catch (error) {
        recovered = { ok: false, stillOpen: false, reason: reasonOf(error) }
      }
      if (recovered?.ok === true) {
        const previousIntent = journal.sendIntent
        item.state = 'processed'
        item.outcome = recovered.outcome ?? 'full'
        item.reason = recovered.reason ?? '重启后重读确认这一项已经完成'
        item.after = { ...(isPlainObject(item.after) ? item.after : {}), recovered: recovered.evidence ?? null }
        item.commandSent = true
        item.updatedAt = nowTextOf(context)
        // The trusted server read (View + opened + local baseline) proved the outcome of the intent;
        // processed and the cleared intent are one atomic journal version.
        journal.sendIntent = null
        try {
          await persist()
        } catch (error) {
          journal.sendIntent = previousIntent
          throw error
        }
        continue
      }
      if (recovered?.stillOpen !== true) {
        item.reason = `重启核对未知项没有通过：${String(recovered?.reason ?? '读不出这一项现在是否还开着')}`
        halt('unknown', item.reason)
        await persist()
        break
      }
      // Still open in the original CL with matching plan: the retry path goes on; the old intent stays
      // until the same item's new intent atomically replaces it in the archive.
    }
    if (expired()) {
      // The deadline reached this item before it could be confirmed: keep it as unknown (待核), never
      // as processed, and leave the items after it untouched.
      item.state = 'unknown'
      if (item.reason === '') item.reason = '整体截止时间已到，这一项没有执行完，状态待核'
      halt('timeout', item.reason)
      await persist()
      break
    }
    if (stop !== null) break

    // Per-item authorization before the command. The opaque grant of the entrance is passed back
    // unchanged; a port that wants a fresh grant can return a new opaque value here.
    const prior = authorizations instanceof Map ? authorizations.get(item.rel) ?? null : null
    let answer = await authFor('before-command', publicOf().find((entry) => entry.rel === item.rel) ?? null, prior)
    if (!answer.ok) {
      // A timeout interrupts this item in the middle of its handling, so the item is kept as unknown;
      // a revocation or a drift before the command leaves it unprocessed (pending).
      if (item.state !== 'unknown') {
        item.state = answer.kind === 'timeout' ? 'unknown' : 'pending'
        item.reason = answer.reason
      }
      halt(answer.kind, answer.reason)
      await persist()
      break
    }
    if (authorizations instanceof Map) authorizations.set(item.rel, answer.authorization ?? prior)

    // The caller's state proof: module revision/state did not move, writers still stopped, project
    // authorization still in force.
    if (typeof checkState === 'function') {
      let proof = null
      try {
        proof = await checkState({ item, phase: 'before-command' })
      } catch (error) {
        proof = { ok: false, kind: 'unknown', reason: reasonOf(error) }
      }
      if (proof === null || proof?.ok !== true) {
        item.reason = String(proof?.reason ?? '发命令前的现场复核没有通过')
        if (item.state !== 'unknown') item.state = proof?.kind === 'timeout' ? 'unknown' : 'pending'
        halt(proof?.kind ?? 'changed', item.reason)
        await persist()
        break
      }
    }
    if (expired()) {
      item.reason = '发命令前已经超过截止时间，这一项没有执行'
      halt('timeout', item.reason)
      await persist()
      break
    }

    item.attempts = Number.isInteger(item.attempts) ? item.attempts + 1 : 1
    item.updatedAt = nowTextOf(context)
    await persist()

    // Re-read the strict plan for the current and remaining P4 items; a mapping/ownership/CL drift stops
    // before the command. The recorded plan of each item is the one the pre-check proved.
    let planEntry = isPlainObject(item.plan) ? { ...item.plan } : null
    if (typeof planP4 === 'function') {
      const remaining = items.slice(index).filter((entry) => entry.kind === 'p4' && entry.state !== 'processed')
      let fresh = null
      try {
        fresh = await planP4({ items: remaining })
      } catch (error) {
        fresh = { ok: false, problems: [reasonOf(error)] }
      }
      if (fresh === null || fresh?.ok !== true) {
        item.reason = `发命令前重核映射/归属没通过：${(fresh?.problems ?? ['原因不明']).join('；')}`
        if (item.state !== 'unknown') item.state = 'pending'
        halt('changed', item.reason)
        await persist()
        break
      }
      const freshPlan = (Array.isArray(fresh.plans) ? fresh.plans : []).find((entry) => entry?.rel === item.rel) ?? null
      if (freshPlan === null) {
        item.reason = `发命令前重核：返回的计划里没有 ${item.rel}`
        halt('changed', item.reason)
        await persist()
        break
      }
      if (planEntry !== null) {
        // The same comparison the ordinary strict path uses for a whole plan, applied to this item.
        const drift = compareRevertPlans([planEntry], [freshPlan])
        if (drift.length > 0) {
          item.reason = `发命令前重核映射/归属变了：${drift.join('；')}`
          halt('changed', item.reason)
          await persist()
          break
        }
      }
      planEntry = { ...freshPlan }
      item.plan = { ...freshPlan }
      // Refresh the recorded plans of the remaining P4 items with this fresh proof, but a later change
      // is still compared against the plan the pre-check proved for that item.
      journal.clNumber = fresh.clNumber ?? journal.clNumber
    }
    if (planEntry === null || typeof applyP4 !== 'function') {
      item.reason = '没有可用的严格 P4 退回计划或执行器'
      halt('changed', item.reason)
      await persist()
      break
    }

    blocked = null
    let applied = null
    try {
      applied = await applyP4({
        item, plan: planEntry, journal, deadline,
        // Called by `p4RevertApply` right before its re-proof and again right before the command.
        beforeItem: async () => {
          if (expired()) {
            blocked = { kind: 'timeout', reason: '发命令前已经超过截止时间' }
            return { ok: false, reason: blocked.reason }
          }
          if (port !== null) {
            const late = await authFor(
              'before-command', publicOf().find((entry) => entry.rel === item.rel) ?? null,
              authorizations instanceof Map ? authorizations.get(item.rel) ?? prior : prior
            )
            if (!late.ok) {
              blocked = { kind: late.kind, reason: `发命令前逐件授权复核没过：${late.reason}` }
              return { ok: false, reason: blocked.reason }
            }
            if (authorizations instanceof Map) authorizations.set(item.rel, late.authorization ?? prior)
          }
          if (typeof checkState === 'function') {
            let proof = null
            try {
              proof = await checkState({ item, phase: 'before-command' })
            } catch (error) {
              proof = { ok: false, kind: 'unknown', reason: reasonOf(error) }
            }
            if (proof === null || proof?.ok !== true) {
              blocked = { kind: proof?.kind ?? 'changed', reason: String(proof?.reason ?? '发命令前的现场复核没有通过') }
              return { ok: false, reason: blocked.reason }
            }
          }
          if (expired()) {
            blocked = { kind: 'timeout', reason: '发命令前已经超过截止时间' }
            return { ok: false, reason: blocked.reason }
          }
          return { ok: true, reason: null }
        }
      })
    } catch (error) {
      // An exception escaped the executor. With a durable intent the command may have been spawned, so
      // the item is unknown and the intent stays; without one, no command can have been sent (the intent
      // is written before the spawn) and this is a pre-spawn refusal.
      const maybeSent = isPlainObject(journal.sendIntent)
      applied = {
        ok: false, stopped: true, ...(maybeSent ? { keepHold: true } : {}),
        items: [{
          rel: item.rel, outcome: 'local-only', reason: `严格 P4 逐件执行抛出异常：${reasonOf(error)}`,
          ...(maybeSent ? { intentPreserved: true } : { preSpawn: true, commandSent: false })
        }]
      }
    }
    const result = (Array.isArray(applied?.items) ? applied.items : []).find((entry) => entry?.rel === item.rel) ?? null
    if (result === null) {
      // No result came back. A durable intent means the command may have been spawned; the intent is
      // kept and commandSent is not changed (only a spawn observation or result proof may set it).
      const maybeSent = isPlainObject(journal.sendIntent)
      item.reason = maybeSent
        ? '严格 P4 逐件执行没有返回这一项的结果；未结的发令意图还在，按可能已发处理'
        : '严格 P4 逐件执行没有返回这一项的结果'
      item.state = 'unknown'
      halt('unknown', item.reason)
      if (maybeSent) stop.keepHold = true
      await persist()
      break
    }
    const preSpawn = result.preSpawn === true || result.notSent === true
    const resultSent = result.commandSent === true
    if (preSpawn) {
      // Only a proven pre-spawn refusal may record the item as not sent and clear this item's intent,
      // in ONE journal version. Any other intent is never cleared here.
      const intentProblems = isPlainObject(journal.sendIntent)
        ? sendIntentProblemsOf({ journal, intent: journal.sendIntent, item })
        : []
      if (intentProblems.length > 0) {
        item.state = 'unknown'
        item.reason = `${String(result.reason ?? '发命令前被拒')}；但未结的发令意图和档案对不上，不能清除：${intentProblems.join('；')}`
        halt('unknown', item.reason)
        stop.keepHold = true
        await persist()
        break
      }
      const previous = {
        intent: journal.sendIntent, state: item.state, outcome: item.outcome, reason: item.reason,
        commandSent: item.commandSent, after: item.after, updatedAt: item.updatedAt
      }
      journal.sendIntent = null
      item.commandSent = false
      item.state = 'pending'
      item.outcome = result.outcome
      item.reason = String(result.reason ?? '')
      item.after = {
        ...(isPlainObject(item.after) ? item.after : {}),
        p4: {
          outcome: result.outcome,
          commandSent: false,
          reason: item.reason,
          plan: isPlainObject(item.plan) ? {
            number: item.plan.number, depotFile: item.plan.depotFile, clientFile: item.plan.clientFile,
            action: item.plan.action, owner: item.plan.owner ?? null, decision: item.plan.decision
          } : null
        }
      }
      item.updatedAt = nowTextOf(context)
      try {
        await persist()
      } catch (error) {
        // The write failed: put the previous in-memory values back and stop; no later branch clears them.
        journal.sendIntent = previous.intent
        item.state = previous.state
        item.outcome = previous.outcome
        item.reason = previous.reason
        item.commandSent = previous.commandSent
        item.after = previous.after
        item.updatedAt = previous.updatedAt
        throw error
      }
      const kind = normalizeStopKind(result.stopKind ?? blocked?.kind ?? (result.outcome === 'local-only' ? 'changed' : 'unknown'), 'unknown')
      halt(kind, blocked?.reason ?? item.reason ?? '没有发送 revert 命令')
      await persist()
      break
    }
    item.commandSent = resultSent
    item.outcome = result.outcome
    item.reason = String(result.reason ?? '')
    item.after = {
      ...(isPlainObject(item.after) ? item.after : {}),
      p4: {
        outcome: result.outcome,
        commandSent: item.commandSent,
        reason: item.reason,
        plan: isPlainObject(item.plan) ? {
          number: item.plan.number, depotFile: item.plan.depotFile, clientFile: item.plan.clientFile,
          action: item.plan.action, owner: item.plan.owner ?? null, decision: item.plan.decision
        } : null
      }
    }
    if (result.outcome === 'full' || result.outcome === 'kept-open') {
      // Proven end state. Before clearing the intent its identity/generation/files/plan are checked once
      // more; a mismatching intent is neither consumed nor cleared and the revert does not complete.
      const previousIntent = journal.sendIntent
      if (isPlainObject(previousIntent)) {
        const intentProblems = sendIntentProblemsOf({ journal, intent: previousIntent, item })
        if (intentProblems.length > 0) {
          item.state = 'processed'
          item.local = 'restored'
          item.updatedAt = nowTextOf(context)
          item.reason = `这一项结果已证实，但发令意图和档案对不上，不能清除：${intentProblems.join('；')}`
          halt('unknown', item.reason)
          stop.keepHold = true
          await persist()
          break
        }
      }
      item.state = 'processed'
      item.local = 'restored'
      item.updatedAt = nowTextOf(context)
      // Processed + cleared intent are one persisted journal version; a failed write restores the intent.
      journal.sendIntent = null
      try {
        await persist()
      } catch (error) {
        journal.sendIntent = previousIntent
        throw error
      }
      if (port !== null) {
        const check = await authFor(
          'after-command', publicOf().find((entry) => entry.rel === item.rel) ?? null,
          authorizations instanceof Map ? authorizations.get(item.rel) ?? prior : prior
        )
        if (!check.ok) {
          halt(check.kind, `这一项已完整退回，但操作后的逐件授权复核没过：${check.reason}`)
          await persist()
          break
        }
      }
      // Any stopped answer from the executor interrupts the whole revert - even when this was the last
      // item and its read-back already proved the end state. The processed item keeps its result, the
      // Slice is not published as reverted and no further command runs.
      if (applied?.stopped === true) {
        const remaining = items.slice(index + 1).some((entry) => entry.kind === 'p4' && entry.state !== 'processed')
        halt('unknown', remaining
          ? '上一项命令异常结束，余下项不再写'
          : '这一项命令异常结束：即使读回已证实，也不把整次退回记成完成，余下不重放')
        if (applied?.keepHold === true || result.noClose === true || result.noReadback === true) stop.keepHold = true
        await persist()
        break
      }
      continue
    }
    // Not complete. `commandSent` separates "no command was sent, nothing was attempted on the server"
    // (pending) from "a command was sent and the result is unknown" (unknown). A durable intent alone
    // never sets commandSent: it means "may have been sent" and is left for a recovery read.
    if (item.commandSent === true) {
      item.state = 'unknown'
      halt('unknown', item.reason || '已经发送 revert 命令，但执行后重读不能证明结果')
      if (result.noClose === true || result.noReadback === true || isPlainObject(journal.sendIntent)) stop.keepHold = true
    } else {
      const intentLeft = isPlainObject(journal.sendIntent)
      if (intentLeft) {
        item.state = 'unknown'
        halt('unknown', `${item.reason || '发命令前复核没过'}；未结的发令意图没有清掉，按可能已发处理，不重放`)
        stop.keepHold = true
      } else {
        const kind = normalizeStopKind(result.stopKind ?? blocked?.kind ?? (result.outcome === 'local-only' ? 'changed' : 'unknown'), 'unknown')
        // A timeout that interrupted the handling of this item is kept as unknown (待核); a drift/refusal
        // that stopped it before any command really leaves it unprocessed (pending).
        item.state = kind === 'timeout' ? 'unknown' : 'pending'
        halt(kind, blocked?.reason ?? item.reason ?? '没有发送 revert 命令')
        if (result.keepHold === true) stop.keepHold = true
      }
    }
    item.updatedAt = nowTextOf(context)
    await persist()
    break
  }

  // Items never reached after a stop are kept pending (or stay unknown if they were already unknown).
  for (const item of items) {
    if (item.state === 'processed' || item.state === 'unknown') continue
    if (stop !== null && item.reason === '' && (item.attempts ?? 0) === 0) item.reason = '前面停止后没有执行'
  }
  // An unsettled send intent with no stop is never allowed to look like a clean run.
  if (stop === null && isPlainObject(journal.sendIntent)) {
    halt('unknown', '逐件档案里还有未结的发令意图（sendIntent）：按未知停止，不记完成')
  }
  if (stop !== null) {
    // An unsettled intent at the stop keeps the shared write-area occupation as well as the intent.
    if (isPlainObject(journal.sendIntent)) stop.keepHold = true
    journal.stop = stop
  }
  await persist()
  return { stop: journal.stop ?? null, journal, summary: summarizeRevertJournal(journal) }
}

/**
 * Ask the trusted port for the last time before the terminal module write.
 * @param options - `{ port, items, baseRequestOf, deadline }`
 * @returns `{ ok, kind, reason, authorization }`
 */
export async function authorizeRevertStateWrite({ port, items = [], baseRequestOf = null, deadline = null } = {}) {
  if (port === null || port === undefined) return { ok: true, kind: null, reason: null, authorization: null }
  if (revertDeadlineExpired(deadline)) {
    return { ok: false, kind: 'timeout', reason: '写回模块终态前已经超过截止时间', authorization: null }
  }
  const publicItems = revertItemsForPortOf(items, { phase: 'before-state-write' })
  return authorizeRevertPhase({
    port, phase: 'before-state-write', item: null, items: publicItems, baseRequestOf, authorization: null, deadline
  })
}

/**
 * The state an unknown/stopped journal leaves behind for `slice.revertPartial`.
 *
 * The historical fields (`at`, `quote`, `patchPath`, `fromCheck`, `files`, `changedSinceCheck`, `clNumber`,
 * `p4Reverted`, `p4Kept`, `stopped`, `p4Outcomes`, `candidateId`, `policyId`, `snapshotId`) keep their
 * shape so existing status/report readers keep working; `mode`, `items`, `stop` and `journalPath` add the
 * strict per-item facts.
 * @param options - `{ journal, slice, patchPath, changedSinceCheck, delivery, at, quote, journalPath }`
 * @returns the object to store under `slice.revertPartial`
 */
export function strictRevertPartialOf({
  journal, patchPath = null, changedSinceCheck = [], delivery = null, at = '', quote = '', journalPath = ''
} = {}) {
  const summary = summarizeRevertJournal(journal)
  const p4Items = summary.items.filter((item) => item.kind === 'p4')
  const p4Reverted = p4Items.filter((item) => item.outcome === 'full').map((item) => item.rel)
  const p4Kept = p4Items.filter((item) => item.outcome !== 'full').map((item) => item.rel)
  return {
    at,
    quote,
    patchPath,
    fromCheck: journal.fromCheck,
    files: summary.items.map((item) => item.rel),
    changedSinceCheck: [...changedSinceCheck],
    clNumber: journal.clNumber ?? null,
    p4Reverted,
    p4Kept,
    stopped: journal.stop !== null,
    p4Outcomes: p4Items.map((item) => ({ file: item.rel, outcome: item.outcome ?? 'local-only', reason: item.reason })),
    ...(delivery === null ? {} : { candidateId: delivery.candidateId, policyId: delivery.policyId, snapshotId: delivery.snapshotId }),
    mode: 'strict',
    items: summary.items,
    stop: journal.stop ?? null,
    journalPath: String(journalPath ?? '')
  }
}

/**
 * The text lines of a stopped strict revert: the processed, unprocessed and unknown items each keep their
 * own line, and the answer never says the whole revert completed.
 * @param options - `{ sliceId, journal, patchPath, delivery, journalPath }`
 * @returns the Chinese answer text
 */
export function strictRevertStopTextOf({ sliceId, journal, patchPath = null, delivery = null, journalPath = '' } = {}) {
  const summary = summarizeRevertJournal(journal)
  const stop = journal.stop ?? null
  const anyLocalRestored = summary.items.some((item) => item.local === 'restored')
  const lines = [
    `${String(sliceId)} 的严格逐件退回没有做完，这次不记成正常退回，也没有改用普通回退：`
      + `${stop === null ? '状态未知' : `${stopKindTextOf(stop.kind)}（${stop.reason}）`}。`,
    `已处理 ${summary.processed.length} 项、未处理 ${summary.pending.length} 项、未知待核 ${summary.unknown.length} 项：`,
    ...revertItemLinesOf(summary.items),
    anyLocalRestored
      ? '工作区里已经本地还原的内容保留现场；服务端还没有确认退回的文件保持原来的打开状态。'
      : '工作区没有写入任何文件，也没有发出任何退回命令；所有项保持原样。',
    `${String(sliceId)} 的状态、候选和检查记录原样保留；没有完整退回的文件，CL 权属仍记在 ${String(sliceId)} 名下。`
      + (patchPath === null ? '' : `恢复材料：${patchPath}`)
      + (delivery === null ? '' : `，候选 ${delivery.candidateId}、快照 ${delivery.snapshotId}`)
      + (journalPath === '' ? '' : `；逐件档案：${journalPath}`) + '。',
    '不要重放已处理项，也不要用普通回退代替失败项：先 status 核对现场，再和用户商量后重试或处理。'
  ]
  return lines.join('\n')
}
