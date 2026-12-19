/**
 * The external (read-only CLI) channel of the team delivery protocol.
 *
 * A delivered attempt normally belongs to a host child session. An external Designer or Reviewer
 * runs outside the host, so its identity is the dispatch the plugin registered (a server-generated
 * `dispatchId` with its own directory and task book), the job the external runner published, and the
 * execution boundaries that runner reported. This module keeps that mapping pure and explicit:
 *
 * - the registration side finds the one current external dispatch of a Slice and stage, proves it
 *   still describes the step the Slice is on, and freezes its identity (dispatch id, CLI, model,
 *   effort, task book path and both fingerprints, the per-attempt original destination) into the
 *   attempt record. The model never names the dispatch; the server derives it from the records.
 * - the runner side looks one registered attempt up by the dispatch the caller passed, and refuses a
 *   V2 dispatch that has no attempt, no adapter or a stale identity instead of quietly running it.
 * - the publication side keeps the volatile host credential of a dispatch: which job published which
 *   bytes for which attempt. A persistent copy lives only in the host-managed job sidecar, so a
 *   restart can re-establish the source while a hand-placed file or a plain receipt cannot.
 *
 * Nothing here invents a built-in child id, message id or model route for the external run: the
 * evidence names only what the external runner really reported.
 */

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  START_MARKER, arbitrationDispatchRecordOf, assertRecordCurrent, checkedResultOf, dispatchDirOf,
  dispatchOutDirOf
} from './external-dispatch.js'
import { taskBookIssueOf } from './taskbook.js'
import { pathKey } from './fs-utils.js'
import { inputVersionProblemOf } from './delivery-contract.js'

/** The channel name an attempt record uses for an external CLI dispatch. */
export const EXTERNAL_CHANNEL = 'external'

/** How many volatile publication credentials one adapter keeps. */
const PUBLICATION_LIMIT = 64

/** The file name under a dispatch's `external/` folder that holds the one original of an attempt. */
const ORIGINAL_PREFIX = 'original'

const PREFIX = 'slice_module：'

/** Twelve lowercase hex digits. */
const SHA12_PATTERN = /^[0-9a-f]{12}$/

/** A full SHA-256. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/

function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function sha256Bytes(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Whether a string is a usable ISO timestamp. */
function isIsoTime(value) {
  const text = textOf(value)
  return text !== '' && Number.isFinite(Date.parse(text))
}

/** The plan generation of one module document, as the records count it. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** One Slice of a module document by id, or null. */
function sliceOf(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : []).find((slice) => textOf(slice?.id) === wanted) ?? null
}

/** Whether two paths name the same place as the filesystem spells it. */
function samePath(left, right) {
  try {
    return pathKey(left) === pathKey(right)
  } catch {
    return false
  }
}

/** The normalized dispatch binding one external attempt records, or null. */
export function externalDispatchOf(attempt) {
  const value = isPlainObject(attempt?.externalDispatch) ? attempt.externalDispatch : null
  if (value === null) return null
  const dispatchId = textOf(value.dispatchId)
  const outDir = textOf(value.outDir)
  if (dispatchId === '' || outDir === '') return null
  return {
    dispatchId,
    role: textOf(value.role),
    cli: textOf(value.cli),
    model: textOf(value.model),
    effortLevel: textOf(value.effortLevel),
    outDir,
    cwd: textOf(value.cwd),
    taskBookPath: textOf(value.taskBookPath),
    taskBookSha12: textOf(value.taskBookSha12).toLowerCase(),
    taskBookFileSha256: textOf(value.taskBookFileSha256).toLowerCase(),
    part: value.part ?? null,
    round: Number.isInteger(value.round) ? value.round : null,
    stage: textOf(value.stage),
    at: textOf(value.at)
  }
}

/**
 * The run the external runner really executed for one attempt, or null when nothing complete is
 * recorded. Only the boundaries the runner itself reported count: a start marker, a job id or a
 * timestamp written by an action call is not an execution.
 * @param attempt - one attempt record
 * @returns `{ dispatchId, jobId, session, cli, startedAt, endedAt, status, model, effort }` or null
 */
export function externalRunOf(attempt) {
  if (textOf(attempt?.channel) !== EXTERNAL_CHANNEL) return null
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null) return null
  const value = isPlainObject(attempt?.externalRun) ? attempt.externalRun : null
  if (value === null) return null
  const dispatchId = textOf(value.dispatchId)
  const jobId = textOf(value.jobId)
  const session = textOf(value.session)
  const startedAt = textOf(value.startedAt)
  if (dispatchId === '' || dispatchId !== dispatch.dispatchId) return null
  if (jobId === '' || session === '' || !isIsoTime(startedAt)) return null
  const status = ['running', 'completed', 'failed', 'killed'].includes(textOf(value.status))
    ? textOf(value.status)
    : 'running'
  return {
    dispatchId,
    jobId,
    session,
    cli: textOf(value.cli) || dispatch.cli,
    startedAt,
    endedAt: textOf(value.endedAt),
    status,
    model: textOf(value.model),
    effort: textOf(value.effort),
    observedAt: textOf(value.observedAt)
  }
}

/**
 * The publication the host really made for one attempt, or null.
 *
 * The record is written by the external tool after it staged and renamed the original and its
 * receipt, and it names the exact job, destination and full SHA-256. A file that merely sits at the
 * registered destination has no such record, so it can never become an attempt's result.
 * @param attempt - one attempt record
 * @returns `{ dispatchId, jobId, artifactPath, sha256, sha12, at }` or null
 */
export function externalPublishOf(attempt) {
  if (textOf(attempt?.channel) !== EXTERNAL_CHANNEL) return null
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null) return null
  const value = isPlainObject(attempt?.externalPublish) ? attempt.externalPublish : null
  if (value === null) return null
  const sha256 = textOf(value.sha256).toLowerCase()
  const artifactPath = textOf(value.artifactPath)
  const jobId = textOf(value.jobId)
  if (textOf(value.dispatchId) !== dispatch.dispatchId) return null
  if (jobId === '' || artifactPath === '' || !SHA256_PATTERN.test(sha256)) return null
  return {
    dispatchId: dispatch.dispatchId,
    jobId,
    artifactPath,
    sha256,
    sha12: sha256.slice(0, 12),
    at: textOf(value.at)
  }
}

/**
 * The per-attempt original destination below one dispatch's own `external/` folder.
 *
 * The destination is generated by the server at registration and contains the attempt number and the
 * plan generation, so the same dispatch directory never mixes two plans or two attempts. It is never
 * the built-in `results/gN-Axx.json` path: an external original is not a built-in delivery and is
 * never copied into one.
 * @param options - `{ dispatchDir, planGeneration, attemptId }`
 * @returns the absolute destination, or '' when the identity is incomplete
 */
export function externalArtifactPathOf({ dispatchDir, planGeneration, attemptId } = {}) {
  const dir = textOf(dispatchDir)
  const id = textOf(attemptId)
  if (dir === '' || id === '') return ''
  const generation = Number.isInteger(planGeneration) ? planGeneration : 1
  return join(dispatchOutDirOf(dir), `${ORIGINAL_PREFIX}-g${generation}-${id}.json`)
}

/** One attempt of one Slice by the dispatch id it is bound to, or null. */
export function externalAttemptOf(slice, dispatchId) {
  const wanted = textOf(dispatchId)
  if (wanted === '') return null
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.find((attempt) => textOf(attempt?.channel) === EXTERNAL_CHANNEL
    && textOf(externalDispatchOf(attempt)?.dispatchId) === wanted) ?? null
}

/**
 * The external dispatch candidates of one Slice for the stage it is working on, in record order.
 *
 * A design step keeps its dispatch on the Slice, a review step keeps it on the open round, and a
 * verification step keeps the Designer arbitration under `verify.arbitration`. Only a record that
 * still waits for its result is a candidate; a received one is history.
 * @param slice - one Slice record
 * @param stage - `design` / `review` / `recheck` / `verify` as the server derived it
 * @returns `[{ role, record, review, kind }]`; `review` is null outside a review round
 */
export function externalDispatchCandidatesOf(slice, stage) {
  const candidates = []
  if (stage === 'design') {
    const record = isPlainObject(slice?.designDispatch) ? slice.designDispatch : null
    if (record !== null && record.ingestedAt == null) {
      candidates.push({ role: 'designer', record, review: null, kind: 'design' })
    }
    return candidates
  }
  if (stage === 'review' || stage === 'recheck') {
    const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
    for (const review of reviews) {
      const record = isPlainObject(review?.dispatch) ? review.dispatch : null
      if (record === null || review.ingestedAt != null) continue
      candidates.push({ role: 'reviewer', record, review, kind: 'review' })
    }
    return candidates
  }
  if (stage === 'verify') {
    const record = arbitrationDispatchRecordOf(slice)
    if (record !== null && record.ingestedAt == null && record.channel === 'external') {
      candidates.push({ role: 'designer', record, review: null, kind: 'arbitration' })
    }
  }
  return candidates
}

/**
 * Read the task book of one external dispatch and prove it is still the file the record froze.
 *
 * The fingerprint rule is the external one: the last line is a `sha12:` trailer and the value covers
 * every byte above it (footnote included). The full SHA-256 of the raw file bytes is computed as
 * well, so a later check can pin the exact file bytes without confusing them with the body rule.
 * @param record - one external dispatch record
 * @returns `{ text, sha12, fileSha256 }`
 */
export async function externalTaskBookStateOf(record) {
  const path = textOf(record?.taskBookPath)
  const sha12 = textOf(record?.sha12).toLowerCase()
  if (path === '') fail('这次外部派发没有登记任务书路径，不能核对派发身份')
  if (!SHA12_PATTERN.test(sha12)) fail('这次外部派发的任务书指纹格式不对，记录已经损坏')
  let bytes
  try {
    bytes = await readFile(path)
  } catch (error) {
    fail(`读不到这次外部派发的任务书 ${path}（${error?.code ?? error?.message ?? '未知错误'}）；先核对派发记录`)
  }
  // The one shared resolver judges the external writer's own format: the trailer is mandatory, the value
  // has to cover every byte above it, and the full digest is taken over the very same bytes.
  const issue = taskBookIssueOf(bytes, { channel: 'external' })
  if (issue.problem !== undefined) {
    fail(`这次外部派发的任务书不能收：${issue.problem}；任务书被改过，这次派发不能再用`)
  }
  if (issue.sha12 !== sha12) {
    fail('这次外部派发的任务书内容和登记的指纹不一致：任务书被改过，这次派发不能再用')
  }
  return { text: bytes.toString('utf8'), sha12: issue.sha12, fileSha256: issue.fileSha256 }
}

/**
 * The executor side: which registered attempt one external tool call may run, or why it may not.
 *
 * The dispatch identity the caller passed is only a locator: the attempt has to exist, belong to the
 * same Slice and plan generation, name the same role, the same session, policy and task book, and
 * still be a fresh reservation with no start permit and no execution. Anything else stops the call
 * instead of running an external dispatch the records cannot account for.
 * @param options - `{ module, moduleDir, sliceId, role, dispatchId, session, config, params? }`; `params`
 *   are the concrete `external_agent_run` arguments when the run entry has them
 * @returns `{ ok: true, attempt, dispatch, artifactPath }`, or `{ ok: false, reason }`
 */
export async function externalRunBindingOf({
  module, moduleDir, sliceId, role, dispatchId, session, config, params = null
} = {}) {
  const slice = sliceOf(module, sliceId)
  if (slice === null) return { ok: false, reason: `模块里没有 ${String(sliceId)} 这一片，不能运行这次外部派发` }
  const attempt = externalAttemptOf(slice, dispatchId)
  if (attempt === null) {
    return {
      ok: false,
      reason: '这次外部派发属于走新交付协议的片，但还没有登记交付尝试：先调用 '
        + `delivery-attempt（op=register、channel=external）登记这一片当前这一步，再运行；`
        + '没有登记的派发不能运行，也不会被当成旧流程收件'
    }
  }
  const attemptId = textOf(attempt.attemptId)
  const dispatch = externalDispatchOf(attempt)
  const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
  if (dispatch === null) return { ok: false, reason: `尝试 ${attemptId} 没有登记外部派发身份，记录已经损坏` }
  if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== scope.planGeneration) {
    return { ok: false, reason: `尝试 ${attemptId} 登记在另一代计划里，这次派发不能套用；先核对记录` }
  }
  if (textOf(attempt.role) !== textOf(role)) {
    return { ok: false, reason: `尝试 ${attemptId} 登记的角色是 ${textOf(attempt.role) || '没写'}，不是这次调用的 ${String(role)}` }
  }
  if (textOf(attempt.channel) !== EXTERNAL_CHANNEL) {
    return { ok: false, reason: `尝试 ${attemptId} 不是外部通道的尝试，外部派发不能借用它的登记` }
  }
  if (textOf(attempt.session) !== textOf(session)) {
    return { ok: false, reason: `尝试 ${attemptId} 登记的会话不是这次调用的会话：别的会话不能运行它的外部派发` }
  }
  const wantedDir = dispatchDirOf(moduleDir, textOf(slice.id), dispatch.dispatchId)
  if (!samePath(wantedDir, dispatch.outDir)) {
    return { ok: false, reason: `尝试 ${attemptId} 登记的派发目录和模块记录对不上，不能运行` }
  }
  const expectedArtifact = externalArtifactPathOf({
    dispatchDir: wantedDir,
    planGeneration: Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : scope.planGeneration,
    attemptId
  })
  if (expectedArtifact === '' || !samePath(expectedArtifact, attempt.artifactPath)) {
    return { ok: false, reason: `尝试 ${attemptId} 登记的原件目的地不是这次派发目录里的固定位置，不能运行` }
  }
  const status = textOf(attempt.status)
  if (status !== 'reserved') {
    return {
      ok: false,
      reason: `尝试 ${attemptId} 现在的状态是「${status || '没写'}」，不是刚登记、还没启动的尝试；`
        + '同一号只交给外部执行一次，先 reconcile 核对'
    }
  }
  if (isPlainObject(attempt.startPermit)) {
    return {
      ok: false,
      reason: `尝试 ${attemptId} 的启动资格已经用掉（${textOf(attempt.startPermit.at) || '时间没记下'}）；`
        + '同一号不会再交给外部执行第二次，先核对那一次是否真的启动'
    }
  }
  if (isPlainObject(attempt.externalRun) || isPlainObject(attempt.externalPublish)) {
    return { ok: false, reason: `尝试 ${attemptId} 已经有执行或发布证据，不能再启动一次；先 reconcile 核对` }
  }
  if (!isPlainObject(attempt.budget) || attempt.budget.reserved !== true || attempt.budget.spent !== false) {
    return { ok: false, reason: `尝试 ${attemptId} 的额度记录残缺或已经结算，不能运行；先 reconcile 核对` }
  }
  const policy = isPlainObject(slice.deliveryV2?.policy) ? slice.deliveryV2.policy : null
  if (policy === null || textOf(attempt.policyId) !== textOf(policy.policyId)) {
    return { ok: false, reason: `尝试 ${attemptId} 的交付政策在这一片现在已经不是同一个，不能运行` }
  }
  if (textOf(attempt.taskBookPath) === '' || textOf(attempt.taskBookSha12) === '') {
    return { ok: false, reason: `尝试 ${attemptId} 没有登记任务书或指纹，不能核对这次外部派发` }
  }
  if (!isPlainObject(config)) {
    return { ok: false, reason: '这次调用没有读到插件设置，不能核对外部 CLI、模型和档位' }
  }
  const saved = isPlainObject(config.externalAgents?.[role]) ? config.externalAgents[role] : {}
  if (textOf(saved.cli) !== dispatch.cli) {
    return { ok: false, reason: `尝试 ${attemptId} 登记的 CLI 是 ${dispatch.cli}，和现在设置里的 ${textOf(saved.cli) || '没配'} 不一致` }
  }
  if (textOf(saved.model) !== dispatch.model) {
    return { ok: false, reason: `尝试 ${attemptId} 登记的模型是 ${dispatch.model || 'CLI 默认'}，和现在设置里的 ${textOf(saved.model) || 'CLI 默认'} 不一致` }
  }
  // The frozen dispatch options are the raw CLI arguments: a per-call override or the global effort
  // fallback must not silently change what is about to reach the runner. `params.effortLevel` omitted
  // is not "no tier": the tool would fall back to `externalAgents.effortLevel` and the CLI would run at
  // a level this dispatch never registered.
  if (isPlainObject(params)) {
    if (params.effortLevel !== undefined && typeof params.effortLevel !== 'string') {
      return { ok: false, reason: `尝试 ${attemptId} 的调用参数 effortLevel 格式不对；实际档位没有按登记的原始派发选项给出，不能运行` }
    }
    const passedEffort = typeof params.effortLevel === 'string' ? textOf(params.effortLevel) : null
    const globalEffort = typeof config?.externalAgents?.effortLevel === 'string'
      ? textOf(config.externalAgents.effortLevel)
      : ''
    const effectiveEffort = passedEffort === null ? globalEffort : passedEffort
    if (effectiveEffort !== textOf(dispatch.effortLevel)) {
      return {
        ok: false,
        reason: `实际会传给 CLI 的推理档位（${effectiveEffort || '空'}）和登记的原始派发选项（${textOf(dispatch.effortLevel) || '空'}）不一致`
          + (passedEffort === null ? '（这次没有传 effortLevel，会回落到全局 externalAgents.effortLevel）' : '')
          + '；不能运行，先核对派发和设置'
      }
    }
    if (params.model !== undefined && params.model !== null && typeof params.model !== 'string') {
      return { ok: false, reason: `尝试 ${attemptId} 的调用参数 model 格式不对；实际模型没有按登记的原始派发选项给出，不能运行` }
    }
    const passedModel = typeof params.model === 'string' ? textOf(params.model) : textOf(saved.model)
    if (passedModel !== dispatch.model) {
      return {
        ok: false,
        reason: `实际会传给 CLI 的模型（${passedModel || 'CLI 默认'}）和登记的原始派发选项（${dispatch.model || 'CLI 默认'}）不一致；不能运行`
      }
    }
  }
  return { ok: true, attempt, dispatch, artifactPath: expectedArtifact }
}

/**
 * Find, prove and freeze the one external dispatch a registration is about.
 *
 * The caller names no dispatch id: the server derives the step from the Slice status and takes the
 * current dispatch of that step. The record is checked against the running settings, session, status,
 * check snapshot and contract exactly as running it would be, the task book on disk has to still
 * match the fingerprint rule, the dispatch must not have started, and no attempt may already be bound
 * to it. Caller-supplied role/stage/part/round and task book pair are cross-checks only.
 * @param options - `{ module, moduleDir, slice, call, context, stage, session, config }`
 * @returns the frozen plan the registration writes into the attempt record
 */
export async function externalDispatchPlanOf({
  module, moduleDir, slice, call, context, stage, session, config
} = {}) {
  const expectedRole = stage === 'review' || stage === 'recheck' ? 'reviewer' : 'designer'
  const candidates = externalDispatchCandidatesOf(slice, stage).filter((entry) => entry.role === expectedRole)
  if (candidates.length === 0) {
    fail(`这一片现在的这一步没有可登记的外部派发：先用 ${stage === 'design' ? 'slice-start' : 'review-render'} `
      + '派一次外部 Designer / Reviewer，再登记交付尝试')
  }
  const givenPath = textOf(call.taskBookPath)
  const givenSha12 = textOf(call.taskBookSha12).toLowerCase()
  if ((givenPath === '') !== (givenSha12 === '')) {
    fail('参数 taskBookPath 和 taskBookSha12 要么都传、要么都不传：只传一个就没法核对派发身份')
  }
  let eligible = candidates
  if (givenPath !== '' || givenSha12 !== '') {
    eligible = candidates.filter((entry) => samePath(entry.record.taskBookPath, givenPath)
      && textOf(entry.record.sha12).toLowerCase() === givenSha12)
    if (eligible.length === 0) {
      fail('给出的任务书路径和指纹对不上这一片当前这一步的外部派发：不要拿别的派发的任务书来登记')
    }
  }
  if (eligible.length > 1) {
    const ids = eligible.map((entry) => textOf(entry.record.dispatchId)).join('、')
    fail(`这一片这一步同时有多个外部派发记录（${ids}），分不清这次登记的是哪一个；`
      + '把这一个派发的 taskBookPath 和 taskBookSha12 一起传进来指明')
  }
  const chosen = eligible[0]
  const record = chosen.record
  const role = chosen.role
  if (textOf(record.role) !== role) {
    fail(`派发 ${textOf(record.dispatchId)} 登记的角色是 ${textOf(record.role) || '没写'}，和这一步的 ${role} 对不上`)
  }
  if (textOf(call.role) !== '' && textOf(call.role) !== role) {
    fail(`参数 role 写的是 ${textOf(call.role)}，这一步的外部派发是 ${role}；参数不能改派发的角色`)
  }
  const recordPart = record.part ?? null
  const recordRound = Number.isInteger(record.round) ? record.round : null
  if (call.part !== undefined && call.part !== null && textOf(call.part) !== textOf(recordPart)) {
    fail(`参数 part 写的是 ${textOf(call.part)}，这次派发登记的是 ${textOf(recordPart) || '不分段'}；参数不能改派发的段`)
  }
  if (call.round !== undefined && call.round !== null && Number(call.round) !== recordRound) {
    fail(`参数 round 写的是 ${String(call.round)}，这次派发登记的是 ${recordRound === null ? '没有轮次' : recordRound} 轮`)
  }
  assertRecordCurrent({
    module,
    slice,
    role,
    record,
    review: chosen.review,
    config,
    sessionId: session
  })
  const dispatchId = textOf(record.dispatchId)
  const dispatchDir = dispatchDirOf(moduleDir, textOf(slice.id), dispatchId)
  if (textOf(record.outDir) === '' || !samePath(record.outDir, dispatchDir)) {
    fail(`派发 ${dispatchId} 登记的目录和这次派发的位置对不上，记录已经损坏；先核对 module.json`)
  }
  const taskBook = await externalTaskBookStateOf(record)
  if (!samePath(dirname(record.taskBookPath), dispatchOutDirOf(dispatchDir))) {
    fail(`派发 ${dispatchId} 的任务书不在这次派发目录的 external 下：记录已经损坏，先核对`)
  }
  const bound = externalAttemptOf(slice, dispatchId)
  if (bound !== null) {
    // A retry of the very registration that already landed reuses its attempt instead of failing:
    // the retry key and the task id are the identity of that registration, and the content digest is
    // compared by the registration itself. Any other attempt bound to this dispatch is a refusal.
    if (textOf(bound.requestId) === textOf(call.requestId) && textOf(bound.taskId) === textOf(call.taskId)) {
      return {
        role,
        stage,
        kind: chosen.kind,
        review: chosen.review,
        record,
        dispatchId,
        dispatchDir,
        dispatchOutDir: dispatchOutDirOf(dispatchDir),
        cli: textOf(record.cli),
        model: textOf(record.model),
        effortLevel: textOf(record.effortLevel),
        cwd: textOf(record.cwd),
        taskBookPath: record.taskBookPath,
        taskBookSha12: taskBook.sha12,
        taskBookFileSha256: taskBook.fileSha256,
        part: recordPart,
        round: recordRound,
        at: textOf(record.at),
        boundAttempt: bound
      }
    }
    fail(`这次派发 ${dispatchId} 已经登记为交付尝试 ${textOf(bound.attemptId)}；`
      + '同一个派发只能对应一个尝试，要重新派发请让服务器生成新的派发编号')
  }
  let started = false
  try {
    await lstat(join(dispatchDir, START_MARKER))
    started = true
  } catch { /* no marker: this dispatch was never handed to the runner */ }
  if (started) {
    fail(`派发 ${dispatchId} 已经有启动标记，说明这次派发已经执行过：一次派发只能运行一次，`
      + '要新尝试请重新调用派发动作拿一个新的派发编号')
  }
  return {
    role,
    stage,
    kind: chosen.kind,
    review: chosen.review,
    record,
    dispatchId,
    dispatchDir,
    dispatchOutDir: dispatchOutDirOf(dispatchDir),
    cli: textOf(record.cli),
    model: textOf(record.model),
    effortLevel: textOf(record.effortLevel),
    cwd: textOf(record.cwd),
    taskBookPath: record.taskBookPath,
    taskBookSha12: taskBook.sha12,
    taskBookFileSha256: taskBook.fileSha256,
    part: recordPart,
    round: recordRound,
    at: textOf(record.at),
    boundAttempt: null
  }
}

/**
 * The original of one external attempt, verified through the existing dispatch receipt, after the
 * caller's session and the registered destination were both proven.
 *
 * The receipt is the host-written one `checkedResultOf` already verifies (dispatch id, role, CLI,
 * task book fingerprint and the file bytes). This adds the delivery identity the V2 mapping wrote:
 * the receipt has to answer this very attempt, policy and plan generation, and the file has to be at
 * the per-attempt destination the registration generated.
 * @param options - `{ moduleDir, module, slice, attempt, resultPath, original }`; `original` is the one
 *   byte set the caller already read through the proven path chain, so this check never reads content
 *   a second time
 * @returns `{ record, receipt, bytes, sha256, sha12, path, jobId }`
 */
export async function externalResultOf({ moduleDir, module, slice, attempt, resultPath, original = null } = {}) {
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null) fail('这条尝试没有登记外部派发身份，不能收件；先核对记录')
  const attemptId = textOf(attempt.attemptId)
  const wanted = textOf(resultPath)
  if (wanted === '') fail('外部结果必须用 external_agent_run 返回的 resultPath 收件，不能直接读旧文件')
  if (textOf(attempt.artifactPath) === '' || !samePath(wanted, attempt.artifactPath)) {
    fail(`尝试 ${attemptId} 登记的原件目的地是 ${textOf(attempt.artifactPath) || '（没有登记）'}，`
      + '这份文件不是它；外部结果只收这次派发目录里那一个原件')
  }
  if (original !== null && (textOf(original?.path) === '' || !samePath(original.path, attempt.artifactPath))) {
    fail(`这次读到的 ${String(original?.path)} 不是尝试 ${attemptId} 登记的原件；不能按这份字节收件`)
  }
  const checked = await checkedResultOf({
    module: { ...module, moduleDir },
    slice,
    role: textOf(attempt.role),
    dispatchId: dispatch.dispatchId,
    resultPath: attempt.artifactPath,
    ...(original === null ? {} : { bytes: original.bytes })
  })
  const receipt = checked.receipt
  const receiptAttempt = textOf(receipt.attemptId)
  if (receiptAttempt !== '' && receiptAttempt !== attemptId) {
    fail(`收件凭据写的是尝试 ${receiptAttempt}，这次收件的是 ${attemptId}；不是同一次派发，不能收`)
  }
  if (receiptAttempt === '' && textOf(receipt.policyId) === '' && textOf(receipt.planGeneration) === '') {
    fail(`收件凭据没有写交付尝试身份（尝试号、政策、计划代次），分不清它属于哪一次 V2 派发；`
      + '这次不收，先核对宿主写下的凭据')
  }
  if (receiptAttempt !== attemptId) fail('收件凭据没有写这次尝试的编号，不能确认这份原件属于它')
  if (textOf(receipt.policyId) !== textOf(attempt.policyId)) {
    fail(`收件凭据的交付政策和尝试 ${attemptId} 登记的不一致，不是这一次派发的结果`)
  }
  const generation = Number.isInteger(attempt.planGeneration) ? String(attempt.planGeneration) : ''
  const receiptGeneration = Number.isInteger(receipt.planGeneration)
    ? String(receipt.planGeneration)
    : textOf(receipt.planGeneration)
  if (generation !== '' && receiptGeneration !== generation) {
    fail(`收件凭据答的是另一代计划（凭据 ${receiptGeneration || '没写'}，这次是第 ${generation} 代），`
      + '不是这一次派发的结果')
  }
  if (textOf(receipt.taskBookSha12).toLowerCase() !== textOf(attempt.taskBookSha12).toLowerCase()) {
    fail(`收件凭据的任务书指纹和尝试 ${attemptId} 登记的不一致，不是这一次派发的结果`)
  }
  const sha256 = sha256Bytes(checked.bytes)
  if (original !== null && textOf(original.sha256).toLowerCase() !== sha256) {
    fail(`尝试 ${attemptId} 的原件在读回后和收件凭据核过的不是同一份字节；不按这一份收件`)
  }
  // The job that published this receipt has to be the execution the attempt really recorded, and the
  // publication record the host wrote for that very job has to name the same destination and bytes.
  const run = externalRunOf(attempt)
  if (run === null) {
    fail(`尝试 ${attemptId} 还没有登记外部执行身份（作业号和运行边界）：这份原件按「待核实」处理，`
      + '先不收、不交付、不转已耗；等 runner 报出执行边界后重送原件')
  }
  const jobId = textOf(receipt.jobId)
  if (jobId === '' || jobId !== run.jobId) {
    fail(`收件凭据的作业号（${jobId || '没写'}）不是尝试 ${attemptId} 登记的那次外部执行（${run.jobId}）：`
      + '分不清它是哪一次执行发布的，不能收')
  }
  if (textOf(attempt.session) !== '' && run.session !== textOf(attempt.session)) {
    fail(`尝试 ${attemptId} 登记的外部执行会话和尝试的会话对不上：记录已经损坏，先核对再收件`)
  }
  const publish = externalPublishOf(attempt)
  if (publish === null) {
    fail(`尝试 ${attemptId} 没有宿主写下的发布证据（job ${run.jobId} 的原件目的地和完整字节）：`
      + '按「待核实」处理，先不收、不交付、不转已耗，等宿主给出可信发布记录后重送原件')
  }
  if (publish.jobId !== run.jobId || publish.sha256 !== sha256 || !samePath(publish.artifactPath, attempt.artifactPath)) {
    fail(`尝试 ${attemptId} 登记的发布证据和这次交回的原件对不上（job、目的地或完整字节不一致）：`
      + '不是这次执行发布的那一份，不能收')
  }
  return {
    record: checked.record,
    receipt,
    bytes: checked.bytes,
    sha256,
    sha12: sha256.slice(0, 12),
    path: checked.resultPath,
    jobId
  }
}

/**
 * Why the business ingest may not interpret one external result yet, or an empty sentence.
 *
 * The dispatch receipt proves which file came back; only the delivery attempt proves the V2 delivery
 * is really settled. An ingest that skipped the V2 receive would let a file the accounting never
 * took be interpreted as this round's design or review, so it is refused instead.
 * @param options - `{ slice, dispatchId, resultPath, sha256, module }`; `module` is the live module the
 *   attempt's registered input version is judged against
 * @returns a Chinese sentence, or ''
 */
export function externalDeliveryProblemOf({ slice, dispatchId, resultPath, sha256, module = null } = {}) {
  const wanted = textOf(dispatchId)
  if (wanted === '') return '这次外部收件没有派发编号，不能核对交付尝试'
  const attempt = externalAttemptOf(slice, wanted)
  if (attempt === null) {
    return `这次外部派发 ${wanted} 还没有登记交付尝试：先 delivery-attempt register 登记，`
      + '并先 receive 收下原件，才能把内容当这一轮的结果解释'
  }
  const attemptId = textOf(attempt.attemptId)
  const status = textOf(attempt.status)
  const publish = externalPublishOf(attempt)
  if (status !== 'received' || attempt.result == null) {
    return `这次外部派发对应的尝试 ${attemptId} 还没有通过 delivery-attempt receive 收下原件`
      + `（现在的状态是「${status || '没写'}」）：先收件，再解释内容；没登记的派发不能直接进业务状态`
  }
  const recordedPath = textOf(attempt.result?.path)
  if (recordedPath === '' || !samePath(recordedPath, resultPath)) {
    return `这次交回的 ${String(resultPath)} 不是尝试 ${attemptId} 已收下的原件目的地 ${recordedPath || '（没记下）'}：`
      + '不是同一份文件，不推进业务状态'
  }
  const recordedSha = textOf(attempt.result?.sha256).toLowerCase()
  if (recordedSha === '' || recordedSha !== textOf(sha256).toLowerCase()) {
    return `这份文件的字节和尝试 ${attemptId} 已收下的原件不一致：换过内容就不能当那一份结果，`
      + '先核对宿主发布与收件记录'
  }
  if (publish !== null && textOf(publish.sha256) !== textOf(sha256).toLowerCase()) {
    return `这份文件的字节和宿主为尝试 ${attemptId} 记下的发布指纹不一致：不推进业务状态`
  }
  // The receipt may have been taken while its input version was the current one. If the candidate, the
  // implementation baseline or the design-first argument input moved on since then, the old result may
  // not be interpreted as the current delivery: the same judgement the dispatch gates ask, reused here.
  if (module !== null) {
    const versionProblem = inputVersionProblemOf(module, slice, attempt)
    if (versionProblem !== '') return versionProblem
  }
  return ''
}

/** Register a volatile publication credential of one external run. */
function publicationCredentialOf(value) {
  if (!isPlainObject(value)) return null
  const dispatchId = textOf(value.dispatchId)
  const attemptId = textOf(value.attemptId)
  const jobId = textOf(value.jobId)
  const artifactPath = textOf(value.artifactPath)
  const sha256 = textOf(value.sha256).toLowerCase()
  if (dispatchId === '' || attemptId === '' || jobId === '' || artifactPath === '') return null
  if (!SHA256_PATTERN.test(sha256)) return null
  const planGeneration = Number.isInteger(value.planGeneration) ? value.planGeneration : null
  return {
    moduleDir: resolve(textOf(value.moduleDir)),
    sliceId: textOf(value.sliceId),
    planGeneration,
    attemptId,
    dispatchId,
    jobId,
    session: textOf(value.session),
    artifactPath: resolve(artifactPath),
    sha256,
    cli: textOf(value.cli),
    startedAt: textOf(value.startedAt),
    endedAt: textOf(value.endedAt),
    at: textOf(value.at)
  }
}

/**
 * Whether one credential answers exactly the facts of one receive.
 *
 * Every binding is required: the originating session, the job the attempt really recorded, the module,
 * Slice and plan generation, the attempt and dispatch it belongs to, and the destination and full digest
 * of the one original. A credential that cannot name any of them is not a match - a missing binding is
 * never filled in from the other side.
 */
function credentialMatches(credential, facts) {
  if (credential === null) return false
  if (facts.session === '' || facts.jobId === '') return false
  if (credential.session === '' || credential.session !== facts.session) return false
  if (credential.jobId === '' || credential.jobId !== facts.jobId) return false
  if (!samePath(credential.moduleDir, facts.moduleDir)) return false
  if (credential.sliceId !== facts.sliceId) return false
  if (credential.planGeneration !== facts.planGeneration) return false
  if (credential.attemptId !== facts.attemptId) return false
  if (credential.dispatchId !== facts.dispatchId) return false
  if (!samePath(credential.artifactPath, facts.artifactPath)) return false
  if (credential.sha256 !== facts.sha256) return false
  if (facts.cli !== '' && credential.cli !== '' && credential.cli !== facts.cli) return false
  return true
}

/**
 * Whether one credential clearly answers this attempt and job, but with another publication.
 *
 * Only a credential about the same attempt and dispatch can contradict the expected publication. A
 * record of another job is not evidence against this one; it is simply not the record being asked for.
 */
function credentialContradicts(credential, facts) {
  if (credential === null) return false
  if (credential.attemptId !== facts.attemptId || credential.dispatchId !== facts.dispatchId) return false
  if (facts.jobId !== '' && credential.jobId !== '' && credential.jobId !== facts.jobId) return false
  return true
}

/** The normalized publishing facts one provenance question is answered about. */
function publicationFactsOf(value) {
  if (!isPlainObject(value)) return null
  const moduleDir = textOf(value.moduleDir)
  const sliceId = textOf(value.sliceId)
  const attemptId = textOf(value.attemptId)
  const dispatchId = textOf(value.dispatchId)
  const artifactPath = textOf(value.artifactPath)
  const sha256 = textOf(value.sha256).toLowerCase()
  const session = textOf(value.session)
  const jobId = textOf(value.jobId)
  if (moduleDir === '' || sliceId === '' || attemptId === '' || dispatchId === '') return null
  if (artifactPath === '' || !SHA256_PATTERN.test(sha256)) return null
  if (session === '' || jobId === '') return null
  const run = isPlainRecord(value.run) ? value.run : null
  if (run !== null) {
    if (textOf(run.jobId) !== jobId) return null
    if (textOf(run.session) !== '' && textOf(run.session) !== session) return null
  }
  return {
    moduleDir: resolve(moduleDir),
    sliceId,
    planGeneration: Number.isInteger(value.planGeneration) ? value.planGeneration : null,
    attemptId,
    dispatchId,
    jobId,
    session,
    cli: textOf(value.cli),
    artifactPath: resolve(artifactPath),
    sha256
  }
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Build the explicit external-channel adapter a trusted composition hands to both tools.
 *
 * It holds no state file and never signs anything: the volatile credential only answers for this
 * process. A publication this process no longer remembers (a restart) is only ever recovered through
 * the narrow `readPublication` reader the trusted composition injects: it is asked for exactly the
 * session and job the attempt's own verified run recorded, returns that host-managed record or nothing,
 * and the adapter then requires every binding to match. Without that reader, a writable archive
 * directory and a plain receipt or file at the destination prove nothing, so the receipt stays pending.
 * @param options - `{ authorization, rootOf, readPublication, now, logger }`; `authorization` is the
 *   same synchronous project judgement the built-in pilot uses, `rootOf` answers the root session
 *   behind a caller (the host's own session service), and `readPublication({ session, jobId })` is the
 *   trusted composition's read-only per-job record source (it is not a tool parameter and has no
 *   default)
 * @returns the adapter object; `clear` drops the volatile credentials
 */
export function createExternalDeliveryAdapter({
  authorization = null, rootOf = null, readPublication = null, now = null, logger = null
} = {}) {
  const credentials = new Map()
  const clock = typeof now === 'function' ? now : () => new Date().toISOString()
  const judge = typeof authorization === 'function' ? authorization : null
  const rootOfFn = typeof rootOf === 'function' ? rootOf : null
  const readPublicationFn = typeof readPublication === 'function' ? readPublication : null
  const warn = (message) => {
    try {
      logger?.warn?.(`external delivery: ${message}`)
    } catch {
      /* a logger failure never changes a delivery */
    }
  }

  /** The publication record one injected job record carries, or null. */
  function sidecarPublicationOf(value) {
    if (!isPlainRecord(value)) return null
    const delivery = isPlainRecord(value.delivery) ? value.delivery : null
    return delivery === null ? publicationCredentialOf(value) : publicationCredentialOf(delivery)
  }

  return {
    /** Whether this adapter may judge a delivery write at all. */
    hasAuthorization() {
      return judge !== null
    },
    /** The trusted project-authorization judgement handed in by the composition. */
    authorization(facts) {
      if (judge === null) return 'unknown'
      try {
        const answer = judge(facts)
        const state = typeof answer === 'string' ? answer.trim() : ''
        return state === 'authorized' || state === 'unauthorized' ? state : 'unknown'
      } catch {
        return 'unknown'
      }
    },
    /** The root session behind one caller, as the host's own session service answers it. */
    async rootOf(agent) {
      if (rootOfFn === null) return null
      try {
        return await rootOfFn(agent)
      } catch {
        return null
      }
    },
    /** Remember the publication this process just made for one attempt. */
    recordPublication(value) {
      const credential = publicationCredentialOf(value)
      if (credential === null) return false
      const key = `${credential.attemptId}\u0000${credential.dispatchId}\u0000${credential.jobId}`
      if (credentials.has(key)) credentials.delete(key)
      credentials.set(key, credential)
      while (credentials.size > PUBLICATION_LIMIT) {
        const oldest = credentials.keys().next().value
        if (oldest === undefined) break
        credentials.delete(oldest)
      }
      return true
    },
    /**
     * Answer whether the host really published these bytes for this attempt.
     *
     * The volatile credential is asked first; when this process never saw the publication (a restart),
     * the injected per-job reader is asked for exactly the recorded session and job. A record that
     * answers the same attempt with another destination, byte set or other binding says `mismatch`; no
     * record at all - or no reader - stays `unknown`, which keeps the receipt pending and never
     * refunds an execution that already spent its dispatch.
     * @param facts - `{ moduleDir, sliceId, planGeneration, attemptId, dispatchId, jobId, session,
     *   artifactPath, sha256, cli, run }`; `jobId` and `session` come from the attempt's verified run,
     *   never from the incoming receipt
     * @returns `'matched' | 'mismatch' | 'unknown'`
     */
    async provenance(value) {
      const facts = publicationFactsOf(value)
      if (facts === null) return 'unknown'
      let contradiction = false
      for (const credential of credentials.values()) {
        if (credentialMatches(credential, facts)) return 'matched'
        if (credentialContradicts(credential, facts)) contradiction = true
      }
      if (readPublicationFn !== null) {
        let record = null
        try {
          record = await readPublicationFn({ session: facts.session, jobId: facts.jobId })
        } catch {
          record = null
        }
        const credential = sidecarPublicationOf(record)
        if (credential !== null) {
          if (credentialMatches(credential, facts)) return 'matched'
          if (credentialContradicts(credential, facts)) contradiction = true
        }
      }
      return contradiction ? 'mismatch' : 'unknown'
    },
    /** The clock the evidence writers use for a record time. */
    now() {
      return clock()
    },
    /** Forget every volatile credential (an isolated exercise ending). */
    clear() {
      credentials.clear()
    },
    stats() {
      return { publications: credentials.size }
    },
    warn
  }
}

export { sha256Bytes as externalSha256Of, isIsoTime as externalTimeOf }
