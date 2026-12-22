/**
 * Live delivery evidence of the ordinary DSH host (`0.3.0-rc.4`).
 *
 * `createLiveEvidence(ctx, env)` builds the four trusted ports the existing delivery protocol asks a
 * trusted composition for, from real DSH events and public services only:
 *
 * - `route`: the operator's explicit role/tier policy intersected with the host's own allowed routes
 *   (`subagentModelSelection.allowedRoutes()`), plus the actual route/effort of each main-loop model
 *   call. The actual effort comes from the final `llm/stream` request object (the prepared, frozen
 *   request whose `reasoningEffort` DSH materialized), paired one-to-one with the settled
 *   `assistant/message` of the same child session, turn, step, provider and model. Auxiliary calls
 *   (`purpose` set), failed/retried/cancelled attempts (`assistant/attempt`), unmatched calls and
 *   missing model metadata all refuse instead of guessing. The public `llm/stream` signature passes
 *   the same frozen request object to the adapter; a downstream listener cannot substitute another
 *   request through `next()` (it takes no arguments). A short-circuiting plugin could still replace
 *   the stream without reaching the adapter; that residual gap is reported, not hidden.
 * - `submissionIdentity`: only a successful DSH `write` tool call by the reviewer child bound to this
 *   round, whose canonical result path is the registered original and whose written bytes carry the
 *   registered SHA-256 prefix, counts as the hand-over. A file that merely exists at the path, or a
 *   shell-written file, is not a hand-over.
 * - `deliveryStrongReview`: facts for the existing whole-slice qualification. Reads come from the
 *   reviewer child's successful DSH `read` tool results; a file counts only when its complete line
 *   window was read and the observed bytes match the frozen blob digest (base or candidate side) or a
 *   frozen original. Identity references are bound to the observed child session of each subagent run
 *   so a renamed or reused session cannot pass as an independent person.
 * `deliveryOriginalEvidence` is deliberately not built here. Public DSH tool events do not prove an
 * independent runner, a frozen write snapshot, a trusted monotonic clock or registered original
 * artifacts, and returning a seam that always answers `none` would still be reported as a connected
 * port. A real controlled-original chain needs its own trusted runner port; until one exists the
 * composition must report the missing trusted-originals seam as a gap.
 *
 * Nothing is subscribed at construction time: the ordinary plugin entry loads this module without
 * keeping ordinary conversations or model streams. `attach()` subscribes lazily and idempotently;
 * the host calls it when the controlled group is really mounted, and the ports attach on first use.
 * `dispose()` removes every listener and clears the in-memory tables.
 *
 * @module dsh-slice-pipeline/slice-module/live-evidence
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { readModule } from './store.js'
import { pathKey } from './fs-utils.js'
import { activeArtifactAttemptOf } from './delivery-attempt.js'
import {
  allowedRouteKeySet, buildLiveCapabilities, definitionSupportsModelSelection, isMainLoopLlmCall,
  isSuccessfulFinish, liveAllowedRoutesOf, modelInfoAgreesWithCall, observedEffortOf, parseLiveRoute,
  resolveLiveHighReviewTuple, resolveLiveReviewTuple
} from './live-route.js'
import {
  completeReadsOf, frozenLinesTextOf, readFactsOf, readWindowOf, resultWriteOf, writeRecordOf
} from './live-originals.js'
import { buildReviewMaterials } from './live-review-materials.js'

const PREFIX = 'slice_module：'

// Bounds are scoped to one controlled run: exceeding one taints only that run (its evidence is missing,
// never silently dropped or reused), while other runs in the same process stay fully usable. Retained
// runs are recycled oldest-ended-first under a soft capacity, leaving a bounded minimal summary.
const MAX_RUNS_PER_CHILD = 8
const MAX_RETAINED_RUNS = 64
const MAX_RETIRED_RUNS = 128
const MAX_CALLS = 256
const MAX_READS = 1024
const MAX_WRITES = 256
const MAX_EXECUTIONS = 512

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n')
}

function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

function sliceOf(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : []).find((slice) => textOf(slice?.id) === wanted) ?? null
}

function modelKeyOf(provider, model) {
  return `${provider}\u0000${model}`
}

function stepKeyOf(turn, step) {
  return `${turn}:${step}`
}

function reviewerAttemptOf(slice, { part = '', round = null } = {}) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const wantedPart = textOf(part)
  const candidates = attempts.filter((attempt) => {
    if (!isPlainObject(attempt)) return false
    if (textOf(attempt.role) !== 'reviewer') return false
    if (!['review', 'recheck'].includes(textOf(attempt.stage))) return false
    if ((textOf(attempt.channel) || 'builtin') !== 'builtin') return false
    if (wantedPart !== '' && textOf(attempt.part) !== '' && textOf(attempt.part) !== wantedPart) return false
    if (Number.isInteger(round) && Number.isInteger(attempt.round) && attempt.round !== round) return false
    if (!isPlainObject(attempt.verifiedRun) && !isPlainObject(attempt.hostStart)) return false
    return true
  })
  if (candidates.length === 0) return null
  const received = candidates.filter((attempt) => attempt.receivedAt !== null && attempt.receivedAt !== undefined)
  const pool = received.length > 0 ? received : candidates
  return pool[pool.length - 1]
}

function boundRunOfAttempt(attempt) {
  const sources = [attempt?.verifiedRun, attempt?.hostStart].filter(isPlainObject)
  for (const source of sources) {
    const runId = textOf(source.runId)
    const childId = textOf(source.childId)
    const parentSessionId = textOf(source.parentSessionId)
    const messageId = textOf(source.messageId)
    if (runId !== '' && childId !== '' && parentSessionId !== '' && messageId !== '') {
      return { runId, childId, parentSessionId, messageId }
    }
  }
  return null
}

/**
 * Build one live evidence factory.
 * @param ctx - Cordis context of the running DSH host
 * @param env - `{ getConfig, pluginRoot, dshHome, installation, storageDir, getHost }` supplied by the host
 * @returns `{ route, submissionIdentity, deliveryStrongReview, attach, dispose,
 *   diagnostics, observedExecution, observedToolCalls }`
 */
export function createLiveEvidence(ctx, env = {}) {
  const configOf = () => {
    try {
      return typeof env?.getConfig === 'function' ? (env.getConfig() ?? {}) : {}
    } catch {
      return {}
    }
  }
  const serviceOf = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }
  const nowIso = () => new Date().toISOString()

  const state = {
    attached: false,
    disposed: false,
    attachError: '',
    disposers: [],
    runsByChild: new Map(),
    activeRun: new Map(),
    nameByChild: new Map(),
    sessions: new Map(),
    modelInfo: new Map(),
    modelInfoPending: new Map(),
    retiredRuns: [],
    // Compatibility diagnostics only; no code path gates the process on this flag anymore.
    overflow: false,
    overflowReason: '',
    lastProblems: []
  }
  const als = new AsyncLocalStorage()
  for (const key of ['calls', 'writes', 'reads', 'executions']) {
    Object.defineProperty(state, key, {
      enumerable: false,
      get() {
        const list = []
        for (const runs of state.runsByChild.values()) {
          for (const run of runs) list.push(...evidenceOf(run)[key])
        }
        return list
      }
    })
  }

  const noteProblem = (problem) => {
    const text = textOf(problem)
    if (text === '') return
    state.lastProblems.push({ at: nowIso(), problem: text })
    while (state.lastProblems.length > 32) state.lastProblems.shift()
  }

  /** The per-run evidence tables of one controlled run. */
  function evidenceOf(run) {
    if (!isPlainObject(run)) return { calls: [], executions: [], writes: [], reads: [] }
    if (!isPlainObject(run.evidence)) run.evidence = { calls: [], executions: [], writes: [], reads: [] }
    return run.evidence
  }

  /** Overflow only taints the one run that exceeded its bounded evidence table. */
  function markRunOverflow(run, reason) {
    if (!isPlainObject(run)) return
    const text = textOf(reason) || '当前受控运行观察容量超过上限'
    if (run.overflowed === true) return
    run.overflowed = true
    run.tainted = true
    if (run.taintReason === '') run.taintReason = text
    noteProblem(`${textOf(run.childId)}：${text}`)
  }

  /**
   * Read the complete current hold list synchronously at this very moment.
   *
   * The single agreed source is `holdAuthority.currentSync({ installation, all: true })`, read fresh
   * on every dispatch/start/query (no cached snapshot, no polling, no global diagnosis). The answer is
   * only trusted when it proves completeness (`ok:true`, `complete:true`, `held` is a list). Only the
   * active single-root `start-confirmation` holds that carry a matching `native-executor` binding are
   * returned by the record port, together with `executors` keyed by hold id; old dual-root pairing is
   * never reported as active. The old no-scope answer without `complete` is unknown, never an empty
   * valid set; without the port nothing is trusted.
   * @returns `{ known, held, executors, problem? }`
   */
  function readAuthorizedHoldsSync() {
    const hold = env?.holdAuthority
    if (typeof hold?.currentSync !== 'function') {
      return { known: false, held: [], executors: null, problem: '没有受信持久记录端口（holdAuthority.currentSync）：不能确认当前授权' }
    }
    let answer
    try {
      answer = hold.currentSync({ installation: env?.installation ?? null, all: true })
    } catch (error) {
      const problem = `holdAuthority.currentSync(all) 调用失败：${String(error?.message ?? error)}`
      noteProblem(problem)
      return { known: false, held: [], executors: null, problem }
    }
    if (answer !== null && typeof answer?.then === 'function') {
      const problem = 'holdAuthority.currentSync(all) 返回了异步结果：授权根判定必须同步，按未授权拒绝'
      noteProblem(problem)
      return { known: false, held: [], executors: null, problem }
    }
    if (!isPlainObject(answer) || answer.ok !== true || answer.complete !== true || !Array.isArray(answer.held)) {
      const problem = `holdAuthority.currentSync(all) 没有给出完整的当前持有列表（ok/complete/held）：${textOf(answer?.problem) || '状态未知'}；按未授权拒绝`
      noteProblem(problem)
      return { known: false, held: [], executors: null, problem }
    }
    return {
      known: true,
      held: answer.held,
      executors: isPlainObject(answer.executors) ? answer.executors : null,
      problem: ''
    }
  }

  /**
   * Read the current authorized parent sessions synchronously at this very moment: the approving
   * technical root and the named execution Lead of each active native binding. Both may dispatch the
   * subagents whose runs this evidence port observes (the root's own ordinary path and the execution
   * Lead's dispatch); this is run-evidence attribution only, never a personal-confirmation right.
   * Old dual-root `executionRootId` pairing is no longer an authorization source.
   * @returns `{ known, roots }`; `roots` is a Set of authorized parent session ids
   */
  function readAuthorizedRootsSync() {
    const read = readAuthorizedHoldsSync()
    if (read.known !== true) return { known: false, roots: new Set(), problem: read.problem }
    const byId = read.executors
    const roots = new Set()
    for (const record of read.held) {
      if (!isPlainObject(record)) continue
      if (textOf(record.kind) !== 'start-confirmation') continue
      if (textOf(record.revokedAt) !== '' || textOf(record.state) === 'revoked') continue
      const rootId = textOf(record.subject?.rootId)
      if (rootId !== '') roots.add(rootId)
      const executor = byId?.[textOf(record.id)]
      const executorId = textOf(executor?.executorId)
      if (executorId !== '') roots.add(executorId)
    }
    return { known: true, roots }
  }

  /** Whether one active hold covers the parent session of a run: its approving root or its executor. */
  function holdCoversParent(hold, executors, parentSessionId) {
    if (!isPlainObject(hold)) return false
    const parent = textOf(parentSessionId)
    if (parent === '') return false
    if (textOf(hold.subject?.rootId) === parent) return true
    const executor = executors?.[textOf(hold.id)]
    return textOf(executor?.executorId) === parent
  }

  /**
   * Whether a parent session is an authorized parent right now (the technical root or its named
   * execution Lead). A parent that was revoked (or never authorized) is refused; the result is never
   * cached across calls.
   */
  function isAuthorizedParent(parentSessionId) {
    const parent = textOf(parentSessionId)
    if (parent === '') return false
    const answer = readAuthorizedRootsSync()
    if (answer.known !== true) return false
    return answer.roots.has(parent)
  }

  /** Whether one observed run's parent is still authorized; a revoked run is tainted and refused. */
  function runStillAuthorized(run) {
    if (!isPlainObject(run)) return false
    if (isAuthorizedParent(run.parentSessionId)) return true
    if (run.tainted !== true) {
      run.tainted = true
      run.taintReason = run.taintReason || '执行根已不在当前授权内（撤权或未授权）'
      noteProblem(`${run.childId}：${run.taintReason}`)
    }
    return false
  }

  function sessionOf(sessionId) {
    const id = textOf(sessionId)
    if (id === '') return null
    let session = state.sessions.get(id)
    if (session === undefined) {
      session = { id, turn: null, step: null, steps: new Map(), tainted: false, taintReason: '', toolCalls: new Map(), toolResults: new Map() }
      state.sessions.set(id, session)
    }
    return session
  }

  function stepOf(session, turn, step) {
    if (session === null || !Number.isInteger(turn) || !Number.isInteger(step)) return null
    const key = stepKeyOf(turn, step)
    let entry = session.steps.get(key)
    if (entry === undefined) {
      entry = { key, turn, step, calls: [], tainted: false, taintReason: '' }
      session.steps.set(key, entry)
    }
    return entry
  }

  function taintRunOf(sessionId, reason) {
    const text = textOf(reason) || '受控运行出现未配对或失败的模型调用'
    const run = state.activeRun.get(textOf(sessionId))
    if (run !== undefined) {
      run.tainted = true
      if (run.taintReason === '') run.taintReason = text
    } else {
      const session = sessionOf(sessionId)
      if (session !== null) {
        session.tainted = true
        if (session.taintReason === '') session.taintReason = text
      }
    }
    noteProblem(`${textOf(sessionId)}：${text}`)
  }

  function taintStepOf(session, stepEntry, reason) {
    const text = textOf(reason) || '该步骤的模型调用没有可核的完成记录'
    if (stepEntry !== null && stepEntry !== undefined) {
      stepEntry.tainted = true
      if (stepEntry.taintReason === '') stepEntry.taintReason = text
    }
    if (session !== null) taintRunOf(session.id, text)
  }

  function findRun(childId, runId = '') {
    const list = state.runsByChild.get(textOf(childId)) ?? []
    const wanted = textOf(runId)
    if (wanted === '') return list.length > 0 ? list[list.length - 1] : null
    return list.find((run) => run.runId === wanted) ?? null
  }

  function runsOf(childId) {
    return state.runsByChild.get(textOf(childId)) ?? []
  }

  function totalRunCount() {
    let count = 0
    for (const list of state.runsByChild.values()) count += list.length
    return count
  }

  /**
   * Recycle one finished run's detailed evidence tables while keeping the run identity in a bounded
   * minimal summary. Runs that are still needed stay reachable until capacity pressure or their own
   * completion; no caller can use a recycled run as proof because `findRun` no longer finds it.
   */
  function pruneRun(run, reason = '', { force = false } = {}) {
    if (!isPlainObject(run)) return false
    const childId = textOf(run.childId)
    const list = state.runsByChild.get(childId)
    if (!Array.isArray(list)) return false
    const index = list.indexOf(run)
    if (index < 0) return false
    if (!force && state.activeRun.get(childId) === run) return false
    list.splice(index, 1)
    if (list.length === 0) state.runsByChild.delete(childId)
    if (state.activeRun.get(childId) === run) state.activeRun.delete(childId)
    const session = state.sessions.get(childId)
    if (session !== undefined) {
      const owned = new Set(evidenceOf(run).calls)
      for (const [key, step] of session.steps) {
        const remaining = Array.isArray(step?.calls) ? step.calls.filter((call) => !owned.has(call)) : []
        if (remaining.length === 0) session.steps.delete(key)
        else step.calls = remaining
      }
    }
    if (!state.runsByChild.has(childId)) {
      state.sessions.delete(childId)
      state.nameByChild.delete(childId)
    }
    state.retiredRuns.push({
      childId,
      runId: textOf(run.runId),
      parentSessionId: textOf(run.parentSessionId),
      name: textOf(run.name),
      startedAt: run.startedAt ?? null,
      endedAt: run.endedAt ?? null,
      reason: textOf(reason) || '按运行作用域回收详细证据'
    })
    while (state.retiredRuns.length > MAX_RETIRED_RUNS) state.retiredRuns.shift()
    return true
  }

  /** Pick the oldest ended run (then the oldest active one) as the next recycling candidate. */
  function evictOneRun({ sameChild = '', allowActive = true } = {}) {
    let victim = null
    let victimRank = Number.POSITIVE_INFINITY
    for (const [childId, list] of state.runsByChild) {
      if (sameChild !== '' && childId !== sameChild) continue
      for (const run of list) {
        const active = state.activeRun.get(childId) === run
        if (active && !allowActive) continue
        // Reviewer runs carry the read/write evidence review-ingest still needs, so recycle finished
        // tasker/designer/fixer history first and only then older reviewer runs.
        const reviewerLike = /^review(?:er)?(?:-|$)/i.test(textOf(run.name))
        const rank = (Number.isFinite(run.endedAt) ? 0 : 2) + (reviewerLike ? 1 : 0)
        const victimEnd = victim === null ? Number.POSITIVE_INFINITY : (Number.isFinite(victim.endedAt) ? victim.endedAt : Number.POSITIVE_INFINITY)
        const runEnd = Number.isFinite(run.endedAt) ? run.endedAt : Number.POSITIVE_INFINITY
        if (victim === null || rank < victimRank
          || (rank === victimRank && (runEnd < victimEnd
            || (runEnd === victimEnd && (run.startedAt ?? 0) < (victim.startedAt ?? 0))))) {
          victim = run
          victimRank = rank
        }
      }
    }
    if (victim === null) return false
    return pruneRun(victim, '按运行作用域回收已结束运行的详细证据', { force: true })
  }

  /** Make room for one new run by recycling old runs; never by poisoning the process-wide evidence. */
  function makeRoomForRun(childId) {
    while ((state.runsByChild.get(childId)?.length ?? 0) >= MAX_RUNS_PER_CHILD) {
      if (!evictOneRun({ sameChild: childId })) break
    }
    while (totalRunCount() >= MAX_RETAINED_RUNS) {
      if (!evictOneRun({ allowActive: true })) break
    }
  }

  function runOfAttempt(attempt) {
    const bound = boundRunOfAttempt(attempt)
    if (bound === null) return null
    const run = findRun(bound.childId, bound.runId)
    if (run === null) return null
    if (run.parentSessionId !== '' && run.parentSessionId !== bound.parentSessionId) return null
    if (run.tainted) return null
    if (!runStillAuthorized(run)) return null
    return { run, bound }
  }

  /** Fetch and cache one exact-model metadata through the public `llm` service. */
  function ensureModelInfo(provider, model) {
    const key = modelKeyOf(provider, model)
    const cached = state.modelInfo.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    const pending = state.modelInfoPending.get(key)
    if (pending !== undefined) return pending
    const llm = serviceOf('llm')
    if (!isPlainObject(llm) && typeof llm?.resolveModelInfo !== 'function') {
      const answer = { known: false, info: null, error: '宿主没有公开的 llm.resolveModelInfo 服务' }
      state.modelInfo.set(key, answer)
      return Promise.resolve(answer)
    }
    if (typeof llm?.resolveModelInfo !== 'function') {
      const answer = { known: false, info: null, error: '宿主 llm 服务没有 resolveModelInfo' }
      state.modelInfo.set(key, answer)
      return Promise.resolve(answer)
    }
    const task = Promise.resolve()
      .then(() => llm.resolveModelInfo(provider, model))
      .then((info) => {
        const answer = { known: true, info, error: '' }
        state.modelInfo.set(key, answer)
        state.modelInfoPending.delete(key)
        return answer
      })
      .catch((error) => {
        const answer = { known: false, info: null, error: String(error?.message ?? error) }
        state.modelInfo.set(key, answer)
        state.modelInfoPending.delete(key)
        return answer
      })
    state.modelInfoPending.set(key, task)
    return task
  }

  /** The cached default effort of one route, or `{ known: false }` before metadata is fetched. */
  function syncDefaultEffortOf(provider, model) {
    const cached = state.modelInfo.get(modelKeyOf(provider, model))
    if (cached === undefined || cached.known !== true) return { known: false, effort: null }
    const reasoning = isPlainObject(cached.info?.reasoning) ? cached.info.reasoning : null
    if (reasoning === null) return { known: true, effort: null }
    const defaultEffort = textOf(reasoning.defaultEffort)
    return { known: true, effort: defaultEffort === '' ? null : defaultEffort }
  }

  function reconstructOptions(call) {
    return {
      provider: call.provider,
      model: call.model,
      ...(call.effortRaw === null || call.effortRaw === undefined ? {} : { reasoningEffort: call.effortRaw })
    }
  }

  function prefetchModelInfo() {
    const config = configOf()
    const routes = new Map()
    const add = (value) => {
      const route = parseLiveRoute(value)
      if (route !== null) routes.set(modelKeyOf(route.provider, route.model), route)
    }
    for (const role of ['task', 'designer', 'reviewer', 'default']) add(config?.roles?.[role])
    for (const tier of ['high', 'standard', 'light']) {
      const tuple = resolveLiveReviewTuple(config, tier)
      if (tuple !== null) routes.set(modelKeyOf(tuple.provider, tuple.model), tuple)
    }
    const tasks = [...routes.values()].map((route) => ensureModelInfo(route.provider, route.model))
    return Promise.allSettled(tasks).then(() => undefined)
  }

  function liveAllowedRoutes() {
    return liveAllowedRoutesOf(serviceOf('subagentModelSelection'))
  }

  function liveInstances() {
    const tools = serviceOf('tools')
    let definition = null
    try {
      definition = isPlainObject(tools) && typeof tools.get === 'function' ? tools.get('subagent') : null
    } catch {
      definition = null
    }
    if (!isPlainObject(definition)) {
      return [{ name: 'subagent', channel: 'builtin', visible: false, modelSelection: false }]
    }
    return [{
      name: 'subagent',
      channel: 'builtin',
      visible: true,
      modelSelection: definitionSupportsModelSelection(definition)
    }]
  }

  // ── event handlers ─────────────────────────────────────────────────────────────────────────────

  function onLlmStream(options, next) {
    if (state.disposed) return next()
    const sessionId = textOf(options.sessionId)
    // Filter before touching the stream: only a child session of a currently tracked controlled run is
    // ever wrapped, cached or hashed. Every other ordinary conversation goes straight to the adapter.
    if (sessionId === '' || !state.runsByChild.has(sessionId)) return next()
    const run = state.activeRun.get(sessionId) ?? findRun(sessionId)
    // Re-read the current authorization roots at this very dispatch: a revoked root stops being
    // observed at once, without waiting for any cached snapshot or background refresh.
    if (run === null || !runStillAuthorized(run)) return next()
    if (!isMainLoopLlmCall(options)) return next()
    const evidence = evidenceOf(run)
    if (run.overflowed === true || evidence.calls.length >= MAX_CALLS) {
      markRunOverflow(run, '主循环模型调用观察数超过上限（当前运行）')
      return next()
    }
    const session = sessionOf(sessionId)
    const turn = session?.turn ?? null
    const step = session?.step ?? null
    const effortRead = observedEffortOf(options)
    const call = {
      id: `${evidence.calls.length + 1}`,
      sessionId,
      runId: run?.runId ?? '',
      provider: textOf(options.provider),
      model: textOf(options.model),
      effort: effortRead.ok ? effortRead.effort : null,
      effortRaw: Object.hasOwn(options, 'reasoningEffort') && options.reasoningEffort !== undefined
        ? options.reasoningEffort
        : null,
      effortKnown: effortRead.ok,
      purpose: options.purpose,
      turn,
      step,
      startedAt: Date.now(),
      finished: false,
      finishKind: '',
      failed: false,
      chunks: 0,
      digest: '',
      paired: false,
      settledSeq: null,
      taintedReason: ''
    }
    if (!effortRead.ok) call.taintedReason = effortRead.problem
    if (run === null) call.taintedReason = call.taintedReason || '没有观察到该子会话对应的受控子运行（subagent/start）'
    if (!Number.isInteger(turn) || !Number.isInteger(step)) {
      call.taintedReason = call.taintedReason || '没有观察到当前 turn/step（step/start）'
    }
    evidence.calls.push(call)
    const stepEntry = session === null ? null : stepOf(session, turn, step)
    if (stepEntry !== null) stepEntry.calls.push(call)
    if (call.taintedReason !== '') {
      if (stepEntry !== null) taintStepOf(session, stepEntry, call.taintedReason)
      else taintRunOf(sessionId, call.taintedReason)
    }
    let inner
    try {
      inner = next()
    } catch (error) {
      call.failed = true
      call.finished = true
      call.taintedReason = call.taintedReason || `模型流在派发时抛出异常：${String(error?.message ?? error)}`
      if (stepEntry !== null) taintStepOf(session, stepEntry, call.taintedReason)
      else taintRunOf(sessionId, call.taintedReason)
      throw error
    }
    return wrapStream(inner, call, session, stepEntry)
  }

  async function* wrapStream(inner, call, session, stepEntry) {
    const hash = createHash('sha256')
    try {
      for await (const chunk of inner) {
        call.chunks += 1
        try {
          hash.update(JSON.stringify(chunk))
          hash.update('\n')
        } catch {
          /* an unserializable chunk still counts as a chunk; the digest is diagnostic only */
        }
        if (isPlainObject(chunk) && chunk.type === 'finish') {
          call.finishKind = textOf(chunk.reason?.kind)
          call.finished = true
        }
        yield chunk
      }
      if (!call.finished) {
        call.failed = true
        call.taintedReason = call.taintedReason || '模型流结束但没有终态 finish'
      } else if (!isSuccessfulFinish(call.finishKind)) {
        call.failed = true
        call.taintedReason = call.taintedReason || `模型流以 ${call.finishKind || '未知'} 终态结束`
      }
    } catch (error) {
      call.failed = true
      call.finished = true
      call.taintedReason = call.taintedReason || `模型流异常：${String(error?.message ?? error)}`
      throw error
    } finally {
      call.digest = hash.digest('hex')
      if (call.failed || call.taintedReason !== '') {
        const reason = call.taintedReason || '模型调用未成功完成'
        if (stepEntry !== null && stepEntry !== undefined) taintStepOf(session, stepEntry, reason)
        else taintRunOf(call.sessionId, reason)
      }
    }
  }

  function onSessionEvent(sessionArg, event) {
    if (state.disposed || !isPlainObject(event)) return
    const sessionId = textOf(sessionArg?.id ?? sessionArg?.sessionId)
    if (sessionId === '') return
    // Only tracked child sessions of controlled runs are observed; ordinary sessions are never cached.
    if (!state.runsByChild.has(sessionId)) return
    const active = state.activeRun.get(sessionId) ?? findRun(sessionId)
    if (active === null || !runStillAuthorized(active)) return
    const session = sessionOf(sessionId)
    const type = textOf(event.type)
    const data = isPlainObject(event.data) ? event.data : {}
    if (type === 'step/start') {
      if (Number.isInteger(data.turn) && Number.isInteger(data.step)) {
        session.turn = data.turn
        session.step = data.step
        stepOf(session, data.turn, data.step)
      }
      return
    }
    if (type === 'step/end') {
      const entry = stepOf(session, data.turn, data.step)
      if (entry !== null) {
        const unpaired = entry.calls.filter((call) => !call.paired)
        if (unpaired.length > 0) taintStepOf(session, entry, '步骤结束时仍有模型调用没有对应的完成记录')
      }
      if (session.turn === data.turn && session.step === data.step) {
        session.turn = null
        session.step = null
      }
      return
    }
    if (type === 'turn/end') {
      if (session.turn !== null) {
        const entry = stepOf(session, session.turn, session.step)
        if (entry !== null && entry.calls.some((call) => !call.paired)) {
          taintStepOf(session, entry, '回合结束时仍有模型调用没有对应的完成记录')
        }
      }
      session.turn = null
      session.step = null
      return
    }
    if (type === 'assistant/message') {
      pairAssistantMessage(session, event, data)
      return
    }
    if (type === 'assistant/attempt') {
      const entry = stepOf(session, data.turn, data.step)
      const call = entry?.calls.find((item) => !item.paired) ?? null
      if (call !== null) {
        call.paired = true
        call.failed = true
        call.taintedReason = call.taintedReason || 'assistant/attempt（失败、取消或重试）'
      }
      taintStepOf(session, entry, '出现 assistant/attempt（失败、取消或重试），本次运行不接收实际档位')
      return
    }
    if (type === 'tool/call') {
      const callId = textOf(data.callId)
      if (callId !== '') {
        session.toolCalls.set(callId, {
          callId,
          turn: data.turn,
          step: data.step,
          name: textOf(data.name),
          argumentsRaw: typeof data.arguments === 'string' ? data.arguments : '',
          at: event.time ?? null
        })
      }
      return
    }
    if (type === 'tool/result') {
      const callId = textOf(data.message?.toolCallId ?? data.message?.source?.callId)
      if (callId !== '') {
        session.toolResults.set(callId, {
          callId,
          turn: data.turn,
          step: data.step,
          isError: data.message?.isError === true,
          meta: data.meta ?? null,
          contentText: textOfContent(data.message?.content),
          error: data.error ?? null
        })
      }
    }
  }

  function pairAssistantMessage(session, event, data) {
    const turn = Number.isInteger(data.turn) ? data.turn : null
    const step = Number.isInteger(data.step) ? data.step : null
    const source = isPlainObject(data.message?.source) ? data.message.source : null
    const provider = textOf(source?.provider)
    const model = textOf(source?.model)
    const seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : null
    const entry = stepOf(session, turn, step)
    if (entry === null) {
      taintRunOf(session.id, 'assistant/message 没有对应的 step 记录')
      return
    }
    const call = entry.calls.find((item) => !item.paired) ?? null
    if (call === null) {
      taintStepOf(session, entry, 'assistant/message 没有对应的主循环模型调用观察')
      return
    }
    call.paired = true
    call.settledSeq = seq
    call.settledAt = event.time ?? null
    if (provider === '' || model === '') {
      call.taintedReason = call.taintedReason || 'assistant/message 缺少实际 provider/model'
      taintStepOf(session, entry, call.taintedReason)
      return
    }
    if (call.provider !== provider || call.model !== model) {
      call.taintedReason = call.taintedReason || `实际请求路由 ${call.provider}/${call.model} 与完成记录 ${provider}/${model} 不一致`
      taintStepOf(session, entry, call.taintedReason)
      return
    }
    if (!call.finished || call.failed || !isSuccessfulFinish(call.finishKind) || call.taintedReason !== '' || !call.effortKnown) {
      call.taintedReason = call.taintedReason || '主循环模型调用没有成功终态或缺少可核的实际档位'
      taintStepOf(session, entry, call.taintedReason)
    }
  }

  function onSubagentStart(info) {
    if (state.disposed || !isPlainObject(info)) return
    const childId = textOf(info.id)
    const parentSessionId = textOf(info.parentSessionId)
    if (childId === '' || !isAuthorizedParent(parentSessionId)) return
    const store = als.getStore()
    const exec = isPlainObject(store?.exec) ? store.exec : null
    let name = ''
    if (exec !== null
      && (textOf(exec.name).includes('subagent') || textOf(exec.definitionName).includes('subagent'))
      && textOf(exec.agentId) === parentSessionId) {
      name = textOf(exec.subagentName)
    }
    // Old finished runs are recycled under pressure; a new run never fails because history is large.
    makeRoomForRun(childId)
    const run = {
      runId: textOf(info.runId),
      childId,
      parentSessionId,
      backend: textOf(info.provider),
      local: info.local === true,
      name,
      startedAt: Date.now(),
      endedAt: null,
      stopReason: '',
      tainted: false,
      taintReason: '',
      overflowed: false,
      evidence: { calls: [], executions: [], writes: [], reads: [] }
    }
    const list = state.runsByChild.get(childId) ?? []
    list.push(run)
    state.runsByChild.set(childId, list)
    state.activeRun.set(childId, run)
    if (name !== '') {
      state.nameByChild.set(childId, name)
    }
  }

  function onSubagentEnd(info) {
    if (state.disposed || !isPlainObject(info)) return
    const childId = textOf(info.id)
    const run = findRun(childId, textOf(info.runId))
    if (run !== null) {
      run.endedAt = Date.now()
      run.stopReason = textOf(info.stopReason)
    }
    const active = state.activeRun.get(childId)
    if (active !== undefined && (textOf(info.runId) === '' || active.runId === textOf(info.runId))) {
      state.activeRun.delete(childId)
    }
  }

  function onToolsExecute(exec, next) {
    if (state.disposed) return next()
    const name = textOf(exec?.name)
    const agentId = textOf(exec?.agent?.id ?? exec?.agent?.sessionId)
    const definitionName = textOf(exec?.definition?.name)
    const isSubagentTool = name === 'subagent' || name.startsWith('subagent_') || definitionName.includes('subagent')
    if (isSubagentTool) {
      // Only a subagent call from a currently authorized execution root is tokenized for name binding.
      if (!isAuthorizedParent(agentId)) return next()
      const token = {
        name,
        definitionName,
        agentId,
        subagentName: textOf(exec?.arguments?.name),
        callId: textOf(exec?.callId),
        startedAt: Date.now()
      }
      return als.run({ exec: token }, () => next())
    }
    // No other tool is observed unless it is read/write by a child session of a tracked controlled run.
    if (name !== 'read' && name !== 'write') return next()
    if (agentId === '' || !state.runsByChild.has(agentId)) return next()
    const childRun = state.activeRun.get(agentId) ?? findRun(agentId)
    if (childRun === null || !runStillAuthorized(childRun)) return next()
    const evidence = evidenceOf(childRun)
    if (childRun.overflowed === true || evidence.executions.length >= MAX_EXECUTIONS) {
      markRunOverflow(childRun, '受控子会话工具观察数超过上限（当前运行）')
      return next()
    }
    const record = {
      callId: textOf(exec?.callId),
      name,
      agentId,
      runId: childRun.runId,
      startedAt: Date.now(),
      finishedAt: null,
      isError: null,
      value: null,
      meta: null
    }
    evidence.executions.push(record)
    return (async () => {
      let result
      try {
        result = await next()
      } catch (error) {
        record.finishedAt = Date.now()
        record.isError = true
        throw error
      }
      record.finishedAt = Date.now()
      record.isError = result?.isError === true
      record.value = result?.value ?? null
      record.meta = result?.meta ?? null
      try {
        recordToolOutcome(record)
      } catch (error) {
        noteProblem(`工具结果登记失败：${String(error?.message ?? error)}`)
      }
      return result
    })()
  }

  function recordToolOutcome(record) {
    if (record.isError === true) return
    const name = record.name
    const agentId = record.agentId
    const run = findRun(agentId, record.runId) ?? state.activeRun.get(agentId) ?? findRun(agentId)
    if (run === null || !runStillAuthorized(run)) return
    if (run.overflowed === true) return
    const evidence = evidenceOf(run)
    if (name === 'write') {
      if (evidence.writes.length >= MAX_WRITES) {
        markRunOverflow(run, '结果原件写入观察数超过上限（当前运行）')
        return
      }
      const write = writeRecordOf({ agentId, runId: record.runId, callId: record.callId, value: record.value, at: nowIso() })
      if (write !== null) evidence.writes.push(write)
      return
    }
    if (name === 'read') {
      if (evidence.reads.length >= MAX_READS) {
        markRunOverflow(run, '读件观察数超过上限（当前运行）')
        return
      }
      const window = readWindowOf(record.value)
      if (window === null) return
      // Only the actual lines returned by the successful read are kept; no disk re-read after the tool
      // finishes and no content digest of the work tree.
      const entry = { agentId, runId: record.runId, callId: record.callId, at: nowIso(), ...window }
      evidence.reads.push(entry)
      return
    }
  }

  /**
   * Turn one successful direct `write` of a verified controlled child into the real artifact fingerprint
   * feedback for that same child session, or null when any premise is missing.
   *
   * The only path ever fingerprinted is the active attempt's own registered `artifactPath`. The bytes
   * hashed are the canonical value the DSH write tool really returned (`value.after`), and the file on
   * disk must still be a regular non-symlink file whose real path and bytes equal those returned bytes.
   * Nothing is written, no receipt is produced, and no other path or session can obtain a digest.
   * @param exec - the dispatched tool call
   * @param result - its normalized outcome
   * @returns `{ text, artifactPath, sha12, bytes }` or null
   */
  async function artifactFingerprintFeedbackOf(exec, result) {
    if (state.disposed) return null
    if (textOf(exec?.name) !== 'write') return null
    if (exec?.parent !== undefined) return null
    const agentId = textOf(exec?.agent?.id ?? exec?.agent?.sessionId)
    if (agentId === '' || !state.runsByChild.has(agentId)) return null
    const run = state.activeRun.get(agentId)
    if (run === undefined || run.overflowed === true || !runStillAuthorized(run)) return null
    if (result?.isError === true) return null
    const value = isPlainObject(result?.value) ? result.value : null
    if (value === null) return null
    const writtenPath = textOf(value.path)
    const after = typeof value.after === 'string' ? value.after : null
    const operation = textOf(value.operation)
    if (writtenPath === '' || after === null || (operation !== 'create' && operation !== 'update')) return null
    const scanMatches = async () => {
      const holds = readAuthorizedHoldsSync()
      if (holds.known !== true) return { holds, matches: [] }
      const matches = []
      for (const hold of holds.held) {
        if (!isPlainObject(hold)) continue
        if (!holdCoversParent(hold, holds.executors, run.parentSessionId)) continue
        const moduleDir = textOf(hold.moduleDir)
        if (moduleDir === '') continue
        const attempt = await activeArtifactAttemptOf({
          moduleDir,
          sliceId: textOf(hold.sliceId),
          childId: agentId,
          runId: run.runId,
          parentSessionId: run.parentSessionId,
          artifactPath: writtenPath
        })
        if (attempt !== null) matches.push(attempt)
      }
      return { holds, matches }
    }
    let scan = await scanMatches()
    if (scan.matches.length === 0 && scan.holds.known === true) {
      // The controlled host persists `verifiedRun` after the child starts (fire-and-forget). A fast
      // child can finish its artifact write before that module update lands. Await the exact same
      // promise completePair→persistRun started for this child/run, then re-read the record once; no
      // sleep, no polling, and no match is guessed — the re-read must still find the persisted proof.
      const wait = route?.awaitPersistedRunOf
      const hasAuthorizedModule = scan.holds.held.some((hold) => isPlainObject(hold)
        && holdCoversParent(hold, scan.holds.executors, run.parentSessionId) && textOf(hold.moduleDir) !== '')
      if (typeof wait === 'function' && hasAuthorizedModule) {
        try {
          await wait.call(route, { childId: agentId, runId: run.runId, parentSessionId: run.parentSessionId })
        } catch {
          /* the waiter only waits; the record re-read below is what decides */
        }
        if (state.disposed) return null
        if (run.overflowed === true || !runStillAuthorized(run)) return null
        scan = await scanMatches()
      }
    }
    if (scan.holds.known !== true || scan.matches.length !== 1) return null
    const attempt = scan.matches[0]
    let info = null
    try {
      info = await lstat(attempt.artifactPath)
    } catch {
      return null
    }
    if (info.isSymbolicLink() || !info.isFile()) return null
    let real = ''
    try {
      real = await realpath(attempt.artifactPath)
    } catch {
      return null
    }
    if (pathKey(real) !== pathKey(writtenPath)) return null
    const expectedBytes = Buffer.from(after, 'utf8')
    let diskBytes = null
    try {
      diskBytes = await readFile(real)
    } catch {
      return null
    }
    const expectedDigest = createHash('sha256').update(expectedBytes).digest('hex')
    const diskDigest = createHash('sha256').update(diskBytes).digest('hex')
    if (expectedDigest !== diskDigest) return null
    const sha12 = expectedDigest.slice(0, 12)
    return {
      artifactPath: attempt.artifactPath,
      sha12,
      bytes: expectedBytes.length,
      text: `受控原件写入完成：本轮原件 \`${attempt.artifactPath}\` 实际写入 ${expectedBytes.length} 字节，SHA-256 前 12 位是 \`${sha12}\`。请把这个 \`${sha12}\` 原样填进最终回执 JSON 的 artifactSha12（它是原件的字节指纹，不是 taskBookSha12）；不要改写原件，也不要凭猜测或自行计算填写。`
    }
  }

  /**
   * Build the model-facing user message carrying one artifact fingerprint, in the same frozen public
   * `UserMessage` shape DSH's `createUserMessage` produces (fresh id, role user, text content, notice
   * source with a bounded summary). No DSH-internal import is needed.
   */
  function fingerprintContextMessageOf(text) {
    return Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text })]),
      source: Object.freeze({ kind: 'slice-module-artifact-fingerprint', form: 'notice', summary: '原件写入指纹' })
    })
  }

  /**
   * Official post-execute enrichment: attach the artifact fingerprint context to the same child's next
   * request through `additionalContexts`, leaving the canonical tool result and every downstream decision
   * untouched. Any failure or non-matching call simply accepts the downstream decision unchanged.
   */
  function onToolsPostExecute(exec, result, next) {
    if (state.disposed) return next()
    return Promise.resolve(next()).then(async (downstream) => {
      try {
        if (state.disposed) return downstream
        // Only an unchanged accept is a real successful write from the model's point of view. A
        // downstream block, content replacement or value replacement means the outcome was rejected or
        // rewritten: no fingerprint feedback may be attached to that result.
        if (!isPlainObject(downstream) || downstream.kind !== 'accept') return downstream
        if (Object.hasOwn(downstream, 'content') || Object.hasOwn(downstream, 'value')) return downstream
        const feedback = await artifactFingerprintFeedbackOf(exec, result)
        if (feedback === null || state.disposed) return downstream
        const message = fingerprintContextMessageOf(feedback.text)
        const existing = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : []
        return { ...downstream, additionalContexts: [message, ...existing] }
      } catch (error) {
        noteProblem(`原件写入指纹反馈没有生成：${String(error?.message ?? error)}`)
        return downstream
      }
    })
  }

  // ── route port ─────────────────────────────────────────────────────────────────────────────────

  function routeCapabilities(facts) {
    return buildLiveCapabilities({
      config: configOf(),
      allowedRoutes: liveAllowedRoutes(),
      module: facts?.module ?? null,
      slice: facts?.slice ?? null,
      defaultEffortOf: syncDefaultEffortOf
    })
  }

  function routeSelection(facts) {
    const request = facts?.request
    if (!isPlainObject(request)) return null
    if (textOf(request.channel) === 'external') return null
    if (request.modelSelection !== true) return null
    const tool = textOf(request.tool)
    const provider = textOf(request.route?.provider)
    const model = textOf(request.route?.model)
    if (tool === '' || provider === '' || model === '') return null
    let effort = null
    if (Object.hasOwn(request, 'effort')) {
      if (request.effort === null) effort = null
      else if (typeof request.effort === 'string' && textOf(request.effort) !== '') effort = textOf(request.effort)
      else return null
    } else {
      const answer = syncDefaultEffortOf(provider, model)
      if (!isPlainObject(answer) || answer.known !== true) return null
      effort = answer.effort
    }
    return { channel: 'builtin', tool, provider, model, effort }
  }

  /** A refusal row: names the execution identity but no route, so the pure layer must reject. */
  function refusalObservation(execution, reason) {
    return {
      channel: 'builtin',
      source: 'host',
      runId: textOf(execution?.runId),
      childId: textOf(execution?.childId),
      parentSessionId: textOf(execution?.parentSessionId),
      messageId: textOf(execution?.messageId),
      provider: '',
      model: '',
      liveEvidenceRefusal: textOf(reason) || '实际路由与档位没有通过实时观察核对'
    }
  }

  async function observationsOf(facts) {
    ensureAttached()
    const execution = isPlainObject(facts?.execution) ? facts.execution : null
    if (execution === null) return null
    if (textOf(execution.channel) !== 'builtin') return null
    const childId = textOf(execution.childId)
    const runId = textOf(execution.runId)
    const parentSessionId = textOf(execution.parentSessionId)
    const messageId = textOf(execution.messageId)
    if (childId === '' || runId === '' || parentSessionId === '' || messageId === '') return null
    const run = findRun(childId, runId)
    if (run === null) return [refusalObservation(execution, '没有观察到该子会话的 subagent/start 运行身份')]
    if (!runStillAuthorized(run)) return [refusalObservation(execution, run.taintReason || '执行根已不在当前授权内（撤权或未授权）')]
    if (run.tainted) return [refusalObservation(execution, run.taintReason || '该运行出现未配对或失败的模型调用')]
    if (run.parentSessionId !== parentSessionId) return [refusalObservation(execution, '运行父会话与尝试登记的父会话不一致')]
    const calls = evidenceOf(run).calls.filter((call) => call.sessionId === childId && call.runId === runId)
    if (calls.length === 0) return [refusalObservation(execution, '没有观察到该运行的主循环 llm/stream 调用')]
    for (const call of calls) {
      if (!call.paired) return [refusalObservation(execution, '主循环 llm/stream 调用没有对应的 assistant/message 完成记录')]
      if (call.failed || !isSuccessfulFinish(call.finishKind)) return [refusalObservation(execution, '主循环模型调用未成功完成或出现重试/取消')]
      if (call.taintedReason !== '') return [refusalObservation(execution, call.taintedReason)]
      if (!call.effortKnown) return [refusalObservation(execution, '主循环模型调用缺少可核的实际档位')]
      const info = await ensureModelInfo(call.provider, call.model)
      if (info.known !== true) return [refusalObservation(execution, `读不到精确模型元数据：${info.error || '未知原因'}`)]
      const agree = modelInfoAgreesWithCall(info.info, reconstructOptions(call))
      if (!agree.ok) return [refusalObservation(execution, agree.problem)]
    }
    return calls.map((call) => ({
      channel: 'builtin',
      source: 'host',
      runId,
      childId,
      parentSessionId,
      messageId,
      ...(textOf(execution.tool) === '' ? {} : { tool: textOf(execution.tool) }),
      ...(textOf(execution.attemptId) === '' ? {} : { attemptId: textOf(execution.attemptId) }),
      ...(textOf(execution.stage) === '' ? {} : { stage: textOf(execution.stage) }),
      ...(textOf(execution.sliceId) === '' ? {} : { sliceId: textOf(execution.sliceId) }),
      ...(Number.isInteger(execution.planGeneration) ? { planGeneration: execution.planGeneration } : {}),
      ...(call.settledSeq === null ? {} : { seq: call.settledSeq }),
      ...(Number.isInteger(call.turn) ? { turn: call.turn } : {}),
      ...(Number.isInteger(call.step) ? { step: call.step } : {}),
      provider: call.provider,
      model: call.model,
      effort: call.effort,
      observedAt: new Date(call.startedAt).toISOString()
    }))
  }

  /**
   * Synchronous actual-effort lookup for the host adapter's pending/settled observations.
   * It answers only for a finished, successful, untainted main-loop call whose model metadata was
   * already fetched and agrees with the request; otherwise the caller keeps a missing effort and the
   * pure route layer refuses. It never guesses a default or inherits a value.
   */
  function effortOf(args) {
    ensureAttached()
    const childId = textOf(args?.childId)
    const provider = textOf(args?.provider)
    const model = textOf(args?.model)
    const fail = (reason) => ({ ok: false, effort: null, reason })
    if (state.disposed) return fail('实时证据端口已经卸载')
    if (childId === '' || provider === '' || model === '') return fail('缺少子会话或实际路由')
    const run = findRun(childId, textOf(args?.runId))
    if (run === null) return fail('没有观察到该子会话的运行身份')
    if (!runStillAuthorized(run)) return fail(run.taintReason || '执行根已不在当前授权内（撤权或未授权）')
    if (run.tainted) return fail(run.taintReason || '该运行已被标为不可核')
    if (textOf(args?.parentSessionId) !== '' && run.parentSessionId !== textOf(args.parentSessionId)) {
      return fail('父会话与运行身份不一致')
    }
    const session = state.sessions.get(childId)
    if (session === undefined) return fail('没有该子会话的会话事件')
    const runCalls = evidenceOf(run).calls
    let call = null
    if (Number.isSafeInteger(args?.seq) && args.seq >= 0) {
      call = runCalls.find((item) => item.sessionId === childId && item.runId === run.runId
        && item.settledSeq === args.seq && item.provider === provider && item.model === model) ?? null
    }
    if (call === null && Number.isInteger(args?.turn) && Number.isInteger(args?.step)) {
      const entry = stepOf(session, args.turn, args.step)
      if (entry === null || entry.tainted) return fail(entry?.taintReason || '没有该步骤的调用记录')
      const entryCalls = entry.calls.filter((item) => runCalls.includes(item))
      call = entryCalls.find((item) => item.paired && item.taintedReason === ''
        && item.provider === provider && item.model === model) ?? null
      if (call === null) {
        const unpaired = entryCalls.filter((item) => !item.paired && item.finished && !item.failed
          && item.taintedReason === '' && item.provider === provider && item.model === model)
        if (unpaired.length === 1) call = unpaired[0]
      }
    }
    if (call === null) return fail('没有观察到与这次完成记录对应的主循环实际调用')
    if (!call.effortKnown || call.failed || call.taintedReason !== '' || !isSuccessfulFinish(call.finishKind)) {
      return fail(call.taintedReason || '模型调用没有成功终态或缺少可核的实际档位')
    }
    const info = state.modelInfo.get(modelKeyOf(provider, model))
    if (info === undefined || info.known !== true) {
      void ensureModelInfo(provider, model)
      return fail('精确模型元数据尚未取到，不能确认实际档位')
    }
    const agree = modelInfoAgreesWithCall(info.info, reconstructOptions(call))
    if (!agree.ok) return fail(agree.problem)
    return {
      ok: true,
      effort: call.effort,
      paired: call.paired === true,
      call: {
        seq: call.settledSeq,
        turn: call.turn,
        step: call.step,
        provider: call.provider,
        model: call.model,
        streamDigest: call.digest,
        chunks: call.chunks
      }
    }
  }

  // ── submission / strong review ────────────────────────────────────────────────────────────────

  function identityRefOfChild(childId) {
    const id = textOf(childId)
    return id === '' ? '' : `session:${id}`
  }

  async function loadSlice(moduleDir, sliceId) {
    let module
    try {
      module = await readModule(moduleDir)
    } catch {
      return { module: null, slice: null }
    }
    const slice = sliceOf(module, sliceId)
    return { module, slice }
  }

  function explicitAttemptParticipantNamesOf(attempt) {
    return [attempt?.name, attempt?.executorName, attempt?.executor?.name]
      .map(textOf)
      .filter((name) => name !== '')
  }

  /**
   * The participant-facing names one attempt can stand for, derived from the same naming convention
   * the dispatch actions use (`tasker-<slice>`, `tasker-<part>-r<round>`, `designer-<slice>` plus an
   * optional generation suffix). Explicit names persisted on the attempt always take precedence.
   */
  function derivedParticipantNamesOf(meta, slice) {
    const sliceId = textOf(slice?.id).toLowerCase()
    if (sliceId === '' || !isPlainObject(meta)) return []
    const generation = Number.isInteger(slice?.generation) ? slice.generation : 1
    const suffix = generation > 1 ? `-g${generation}` : ''
    if (meta.role === 'tasker') {
      const part = textOf(meta.part).toLowerCase() || sliceId
      const round = Number.isInteger(meta.round) && meta.round > 0 ? meta.round : null
      if (meta.stage === 'fix' || round !== null) {
        const names = [`tasker-${part}-r${round ?? 1}${suffix}`]
        if (part !== sliceId) names.push(`tasker-${sliceId}-r${round ?? 1}${suffix}`)
        return names
      }
      return [`tasker-${sliceId}${suffix}`]
    }
    if (meta.role === 'designer') return [`designer-${sliceId}${suffix}`]
    return []
  }

  /**
   * Evaluate one attempt's host-persisted run proof for participant identity.
   *
   * Only `verifiedRun` / `hostStart` (the host's own start proof) can establish who a historical
   * participant was. Both proofs, when present, must agree on the full run identity; the attempt's
   * execution root and any persisted executor identity/reference must agree with it as well. Records of
   * other slices or plan generations are ignored rather than borrowed.
   * @returns `{ status: 'ok'|'none'|'invalid', reason, meta, proof? }` or null for non-participant roles
   */
  function participantAttemptStateOf(attempt, slice, generation) {
    if (!isPlainObject(attempt)) return null
    const role = textOf(attempt.role)
    if (role !== 'tasker' && role !== 'designer') return null
    if (textOf(attempt.sliceId) !== '' && textOf(attempt.sliceId) !== textOf(slice?.id)) return null
    if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== generation) return null
    const meta = {
      attemptId: textOf(attempt.attemptId),
      role,
      stage: textOf(attempt.stage),
      part: textOf(attempt.part),
      round: Number.isInteger(attempt.round) ? attempt.round : null,
      names: explicitAttemptParticipantNamesOf(attempt)
    }
    const invalid = (reason) => ({ status: 'invalid', reason, meta })
    if (meta.attemptId === '') return invalid('尝试缺少编号')
    const sources = []
    for (const key of ['verifiedRun', 'hostStart']) {
      const value = attempt[key]
      if (value === undefined || value === null) continue
      if (!isPlainObject(value)) return invalid(`${key} 不是对象`)
      const proof = {
        childId: textOf(value.childId),
        runId: textOf(value.runId),
        parentSessionId: textOf(value.parentSessionId),
        messageId: textOf(value.messageId)
      }
      if (proof.childId === '' || proof.runId === '' || proof.parentSessionId === '' || proof.messageId === '') {
        return invalid(`${key} 缺少完整的宿主运行身份（childId/runId/parentSessionId/messageId）`)
      }
      if (textOf(value.sliceId) !== '' && textOf(value.sliceId) !== textOf(slice?.id)) {
        return invalid(`${key}.sliceId 不是本片`)
      }
      if (Number.isInteger(value.planGeneration) && value.planGeneration !== generation) {
        return invalid(`${key}.planGeneration 不是当前计划代次`)
      }
      sources.push(proof)
    }
    if (sources.length === 0) return { status: 'none', reason: '没有宿主核验的 verifiedRun/hostStart', meta }
    const first = sources[0]
    for (const source of sources.slice(1)) {
      if (source.childId !== first.childId || source.runId !== first.runId
        || source.parentSessionId !== first.parentSessionId || source.messageId !== first.messageId) {
        return invalid('verifiedRun 与 hostStart 的运行身份不一致')
      }
    }
    const permitSession = textOf(attempt.startPermit?.session)
    const attemptSession = textOf(attempt.session)
    if (permitSession !== '' && attemptSession !== '' && permitSession !== attemptSession) {
      return invalid('尝试的 startPermit.session 与 session 不一致')
    }
    const expectedParent = permitSession || attemptSession
    if (expectedParent !== '' && expectedParent !== first.parentSessionId) {
      return invalid('运行父会话与尝试登记的执行根不一致')
    }
    const identity = isPlainObject(attempt.executorIdentity) ? attempt.executorIdentity : null
    if (identity !== null) {
      if (textOf(identity.childId) !== '' && textOf(identity.childId) !== first.childId) {
        return invalid('executorIdentity.childId 与宿主运行证明不一致')
      }
      if (textOf(identity.parentSessionId) !== '' && textOf(identity.parentSessionId) !== first.parentSessionId) {
        return invalid('executorIdentity.parentSessionId 与宿主运行证明不一致')
      }
      if (textOf(identity.role) !== '' && textOf(identity.role) !== role) {
        return invalid('executorIdentity.role 与尝试角色不一致')
      }
    }
    const executorRun = isPlainObject(attempt.executorRun) ? attempt.executorRun : null
    if (executorRun !== null) {
      if (textOf(executorRun.attemptId) !== '' && textOf(executorRun.attemptId) !== meta.attemptId) {
        return invalid('executorRun.attemptId 与尝试编号不一致')
      }
      if (textOf(executorRun.runId) !== '' && textOf(executorRun.runId) !== first.runId) {
        return invalid('executorRun.runId 与宿主运行证明不一致')
      }
      if (textOf(executorRun.messageId) !== '' && textOf(executorRun.messageId) !== first.messageId) {
        return invalid('executorRun.messageId 与宿主运行证明不一致')
      }
    }
    const ref = textOf(attempt.executorRef)
    if (ref.startsWith('builtin:')) {
      try {
        const parts = ref.slice('builtin:'.length).split('/').map((part) => decodeURIComponent(part))
        if (parts.length >= 4 && parts[0] !== '' && parts[1] !== '') {
          if (parts[0] !== first.parentSessionId || parts[1] !== first.childId
            || (parts[3] !== '' && parts[3] !== role)) {
            return invalid('executorRef 与宿主运行证明不一致')
          }
        }
      } catch {
        /* an unreadable optional reference is not proof either way; the run proof above decides */
      }
    }
    return { status: 'ok', reason: '', meta, proof: first }
  }

  /** Whether one evaluated attempt can stand for the requested participant name. */
  function participantAttemptMatchesNameOf(item, name, { slice, activeExecutor, designDispatch, design }) {
    if (!isPlainObject(item) || !isPlainObject(item.meta)) return false
    const meta = item.meta
    if (meta.names.includes(name)) return true
    if (textOf(activeExecutor?.name) === name && meta.role === 'tasker') {
      const part = textOf(activeExecutor.part).toLowerCase()
      if (part !== '' && meta.part !== '' && meta.part.toLowerCase() !== part) return false
      const round = Number.isInteger(activeExecutor.round) ? activeExecutor.round : null
      if (round !== null) return meta.round === round
      return meta.round === null && meta.stage !== 'fix'
    }
    if ((textOf(designDispatch?.name) === name || textOf(design?.by) === name) && meta.role === 'designer') return true
    return derivedParticipantNamesOf(meta, slice).includes(name)
  }

  /**
   * Resolve one participant name to a host-observed child id of this Slice and plan generation.
   *
   * Persisted, mutually consistent host proofs are the primary source. An attempt that is still in
   * flight and has no persisted proof may be supplemented only by a currently active in-memory run
   * carrying the exact same name and registered execution root `(parentSessionId, childId)`. Any
   * matching unverified/inconsistent attempt, or two different child ids for one name, refuses identity
   * (the caller then records no participant entry and the strong review reports participant-identity-unknown).
   */
  function participantIdentityOfName({
    name, slice, okItems, invalidItems, unprovenItems, activeExecutor, designDispatch, design
  }) {
    const options = { slice, activeExecutor, designDispatch, design }
    const matchedOk = okItems.filter((item) => participantAttemptMatchesNameOf(item, name, options))
    const matchedInvalid = invalidItems.filter((item) => participantAttemptMatchesNameOf(item, name, options))
    const matchedUnproven = unprovenItems.filter((item) => participantAttemptMatchesNameOf(item, name, options))
    if (matchedInvalid.length > 0) return ''
    if (matchedOk.length > 0) {
      const childIds = [...new Set(matchedOk.map((item) => textOf(item.proof?.childId)).filter((id) => id !== ''))]
      return childIds.length === 1 ? childIds[0] : ''
    }
    if (matchedUnproven.length === 0) return ''
    const childIds = new Set()
    for (const item of matchedUnproven) {
      const attempt = item.attempt
      if (!isPlainObject(attempt)) continue
      if (!['reserved', 'running', 'unknown'].includes(textOf(attempt.status))) continue
      if (attempt.receivedAt !== null && attempt.receivedAt !== undefined) continue
      if (textOf(attempt.endedAt) !== '') continue
      const parent = textOf(attempt.startPermit?.session) || textOf(attempt.session)
      if (parent === '') continue
      for (const [runChildId, run] of state.activeRun) {
        if (!isPlainObject(run) || run.childId !== runChildId) continue
        if (run.name !== name || run.parentSessionId !== parent) continue
        if (run.tainted || run.overflowed || run.endedAt !== null) continue
        childIds.add(runChildId)
      }
    }
    return childIds.size === 1 ? [...childIds][0] : ''
  }

  async function submissionIdentity(args = {}) {
    ensureAttached()
    if (textOf(args.channel) !== 'builtin') return ''
    const moduleDir = textOf(args.moduleDir)
    const sliceId = textOf(args.sliceId)
    const resultPath = textOf(args.resultPath)
    if (moduleDir === '' || sliceId === '' || resultPath === '') return ''
    const { slice } = await loadSlice(moduleDir, sliceId)
    if (slice === null) return ''
    const attempt = reviewerAttemptOf(slice, { part: args.part, round: args.round })
    if (attempt === null) return ''
    const runRead = runOfAttempt(attempt)
    if (runRead === null) return ''
    const write = resultWriteOf({
      writes: evidenceOf(runRead.run).writes,
      childId: runRead.run.childId,
      runId: runRead.run.runId,
      resultPath,
      resultSha12: textOf(args.resultSha12)
    })
    if (write === null) return ''
    const name = state.nameByChild.get(runRead.run.childId) ?? ''
    return name !== '' ? name : runRead.run.childId
  }

  /**
   * Actual strong-review read facts of the one bound reviewer run.
   *
   * Only the exact host-derived material path of each required item is accepted, only when the complete
   * `read` result came from this reviewer child and this very run, and only when the returned lines equal
   * the frozen bytes (snapshot blob for source, verified original bytes for originals). A digest match
   * at another path, a file from another round, a candidate-only read or a task-book mention never
   * counts.
   */
  async function strongReviewReadsOf({
    moduleDir, module, slice, partId, round, run, checkNumber
  }) {
    const plan = await buildReviewMaterials({
      moduleDir, module, slice, partId, round, check: checkNumber, publish: false
    })
    if (plan.ok !== true) {
      return { reads: [], problem: plan.problems.join('；') || '强审冻结原文/原件材料计划生成失败', completeCount: 0 }
    }
    if (run === null || !isPlainObject(run)) {
      return { reads: [], problem: '该审查运行的读件证据已经回收，不能确认强审读过冻结原文', completeCount: 0 }
    }
    const complete = completeReadsOf(evidenceOf(run).reads, { agentId: run.childId, runId: run.runId })
    const requiredReads = plan.sources.map((item) => ({
      kind: item.kind,
      side: item.side,
      path: item.path,
      materialPath: item.materialPath,
      sha256: item.sha256,
      frozenText: frozenLinesTextOf(item.bytes)
    }))
    const requiredOriginals = plan.originals.map((item) => ({
      role: item.role,
      path: item.path,
      altPaths: item.altPaths,
      materialPath: item.materialPath,
      sha256: item.sha256,
      frozenText: frozenLinesTextOf(item.bytes)
    }))
    const facts = readFactsOf({ completeReads: complete, requiredReads, requiredOriginals })
    return { reads: facts.reads, problem: '', completeCount: complete.size }
  }

  async function deliveryStrongReview(args = {}) {
    ensureAttached()
    if (textOf(args.channel) !== 'builtin') return null
    const moduleDir = textOf(args.moduleDir)
    const sliceId = textOf(args.sliceId)
    if (moduleDir === '' || sliceId === '') return null
    const { module, slice } = await loadSlice(moduleDir, sliceId)
    if (slice === null) return null
    const attempt = reviewerAttemptOf(slice, { part: args.part, round: args.round })
    if (attempt === null) return null
    const runRead = runOfAttempt(attempt)
    if (runRead === null) return null
    const { run, bound } = runRead
    const submissionName = await submissionIdentity(args)
    if (submissionName === '') return null
    const checks = Array.isArray(slice?.checks) ? slice.checks : []
    const checkEntry = Number.isInteger(args.check)
      ? (checks.find((entry) => isPlainObject(entry) && entry.n === args.check) ?? checks[checks.length - 1] ?? null)
      : (checks[checks.length - 1] ?? null)
    const policy = isPlainObject(slice?.deliveryV2?.policy) ? slice.deliveryV2.policy : null
    const execution = {
      channel: 'builtin',
      source: 'host',
      attemptId: textOf(attempt.attemptId),
      tool: textOf(attempt.executionTool) || textOf(attempt.startPermit?.tool) || 'subagent',
      sliceId,
      planGeneration: generationOf(module),
      parentSessionId: bound.parentSessionId,
      childId: bound.childId,
      runId: bound.runId,
      messageId: bound.messageId,
      stage: textOf(attempt.stage)
    }
    const observations = await observationsOf({ execution, attempt })
    if (!Array.isArray(observations) || observations.length === 0 || textOf(observations[0]?.provider) === '') return null
    const config = configOf()
    const capabilities = routeCapabilities({ module, slice, attempt })
    const instances = liveInstances()
    const allowedRoutes = liveAllowedRoutes()
    if (allowedRoutes === null) return null
    const selection = isPlainObject(attempt.routeSelection) ? attempt.routeSelection : null
    const runFacts = {
      attempt,
      execution,
      observations,
      trusted: { capabilities, instances, allowedRoutes },
      ...(selection === null ? {} : { selection }),
      attempts: Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : null
    }
    const reads = await strongReviewReadsOf({
      moduleDir,
      module,
      slice,
      partId: textOf(attempt.part) || textOf(args.part),
      round: Number.isInteger(attempt.round) ? attempt.round : (Number.isInteger(args.round) ? args.round : null),
      run,
      checkNumber: args.check
    })
    const participantNames = Array.isArray(args.participantNames) ? args.participantNames.map(textOf).filter((name) => name !== '') : []
    const generation = generationOf(module)
    const okItems = []
    const invalidItems = []
    const unprovenItems = []
    for (const candidate of Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []) {
      const stateOf = participantAttemptStateOf(candidate, slice, generation)
      if (stateOf === null) continue
      const item = { ...stateOf, attempt: candidate }
      if (stateOf.status === 'ok') okItems.push(item)
      else if (stateOf.status === 'invalid') invalidItems.push(item)
      else unprovenItems.push(item)
    }
    const activeExecutor = isPlainObject(slice?.activeExecutor) ? slice.activeExecutor : null
    const designDispatch = isPlainObject(slice?.designDispatch) ? slice.designDispatch : null
    const design = isPlainObject(slice?.design) ? slice.design : null
    const participants = []
    for (const name of participantNames) {
      const id = participantIdentityOfName({
        name, slice, okItems, invalidItems, unprovenItems, activeExecutor, designDispatch, design
      })
      if (textOf(id) === '') continue
      participants.push({ name, identityRef: identityRefOfChild(id) })
    }
    return {
      scope: 'whole-slice',
      stage: textOf(attempt.stage),
      identityRef: identityRefOfChild(bound.childId),
      stitched: false,
      sources: [],
      run: runFacts,
      participants,
      reads: reads.reads,
      originals: [],
      ...(reads.problem === '' ? {} : { readProblem: reads.problem })
    }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────────────────────────

  function subscribe(name, handler) {
    if (typeof ctx?.on !== 'function') return null
    try {
      const dispose = ctx.on(name, handler)
      return typeof dispose === 'function' ? dispose : null
    } catch (error) {
      noteProblem(`订阅 ${name} 失败：${String(error?.message ?? error)}`)
      return null
    }
  }

  /**
   * Subscribe the live listeners. Throws synchronously (after rolling back every partial
   * subscription) when the host cannot deliver the required events; it never reports a partial mount
   * as success. The returned promise only waits for the read-only model metadata prefetch and never
   * rejects.
   * @returns `Promise<true>` once all listeners are attached
   */
  function attach() {
    if (state.disposed) throw new Error(`${PREFIX}实时证据端口已经卸载，不能重新挂载`)
    if (state.attached) return prefetchModelInfo().then(() => true)
    if (typeof ctx?.on !== 'function') {
      state.attachError = '宿主没有提供事件订阅（ctx.on），实时证据端口不能挂载'
      noteProblem(`实时证据端口没有挂成：${state.attachError}`)
      throw new Error(`${PREFIX}${state.attachError}`)
    }
    const subscriptions = [
      ['llm/stream', onLlmStream],
      ['session/event', onSessionEvent],
      ['tools/execute', onToolsExecute],
      ['tools/post-execute', onToolsPostExecute],
      ['subagent/start', onSubagentStart],
      ['subagent/end', onSubagentEnd]
    ]
    const disposers = []
    let failure = ''
    for (const [name, handler] of subscriptions) {
      try {
        const dispose = ctx.on(name, handler)
        if (typeof dispose !== 'function') {
          failure = `订阅 ${name} 没有返回取消函数`
          break
        }
        disposers.push(dispose)
      } catch (error) {
        failure = `订阅 ${name} 失败：${String(error?.message ?? error)}`
        break
      }
    }
    if (failure !== '') {
      for (const dispose of disposers.splice(0, disposers.length).reverse()) {
        try {
          dispose()
        } catch {
          /* a failing rollback disposer must not keep the rest attached */
        }
      }
      state.attached = false
      state.attachError = failure
      noteProblem(`实时证据端口没有挂成：${failure}`)
      throw new Error(`${PREFIX}实时证据端口没有挂成：${failure}；已经订阅的监听已全部撤回`)
    }
    state.disposers.push(...disposers)
    state.attached = true
    state.attachError = ''
    // No authorization snapshot is taken here: attach may happen before any execution root exists.
    // Every dispatch/start/query reads the current authorized roots synchronously instead.
    return prefetchModelInfo().then(() => true)
  }

  function ensureAttached() {
    if (!state.attached && !state.disposed) {
      try {
        void attach()
      } catch {
        /* attach() recorded the exact failure; every port refuses while it is not mounted */
      }
    }
  }

  function dispose() {
    if (state.disposed) return
    state.disposed = true
    for (const disposer of state.disposers.splice(0, state.disposers.length).reverse()) {
      try {
        disposer()
      } catch {
        /* one failing disposer must not keep the rest attached */
      }
    }
    state.runsByChild.clear()
    state.activeRun.clear()
    state.nameByChild.clear()
    state.sessions.clear()
    state.modelInfo.clear()
    state.modelInfoPending.clear()
    state.retiredRuns.length = 0
  }

  function diagnostics() {
    const runs = []
    const calls = []
    const writes = []
    const reads = []
    for (const [childId, list] of state.runsByChild) {
      for (const run of list) {
        const evidence = evidenceOf(run)
        runs.push({
          childId,
          runId: run.runId,
          parentSessionId: run.parentSessionId,
          name: run.name,
          tainted: run.tainted,
          taintReason: run.taintReason,
          overflowed: run.overflowed === true,
          ended: run.endedAt !== null,
          evidence: {
            calls: evidence.calls.length,
            executions: evidence.executions.length,
            reads: evidence.reads.length,
            writes: evidence.writes.length
          }
        })
        for (const call of evidence.calls) {
          calls.push({
            sessionId: call.sessionId, runId: call.runId, turn: call.turn, step: call.step,
            provider: call.provider, model: call.model, effort: call.effort, finishKind: call.finishKind,
            paired: call.paired, failed: call.failed, taintedReason: call.taintedReason
          })
        }
        for (const write of evidence.writes) {
          writes.push({ agentId: write.agentId, runId: write.runId, path: write.path, sha256: write.sha256 })
        }
        for (const read of evidence.reads) {
          reads.push({ agentId: read.agentId, path: read.path, offset: read.offset, lines: read.lines.length, totalLines: read.totalLines, digest: read.digest })
        }
      }
    }
    const auth = readAuthorizedRootsSync()
    return {
      attached: state.attached,
      disposed: state.disposed,
      // Overflow is per-run now; there is no process-wide poisoned flag.
      overflow: false,
      overflowReason: '',
      overflowedRuns: runs.filter((run) => run.overflowed).map((run) => ({ childId: run.childId, runId: run.runId, reason: run.taintReason })),
      authorizedRoots: auth.known ? auth.roots.size : null,
      calls,
      runs,
      writes,
      reads,
      retiredRuns: state.retiredRuns.map((item) => ({ ...item })),
      attachError: state.attachError,
      lastProblems: [...state.lastProblems]
    }
  }

  function observedExecution(childId) {
    const runs = runsOf(childId)
    const run = runs.length > 0 ? runs[runs.length - 1] : null
    if (run === null) return null
    return { runId: run.runId, childId: run.childId, parentSessionId: run.parentSessionId, name: run.name, tainted: run.tainted }
  }

  function observedToolCalls(childId) {
    const wanted = textOf(childId)
    return runsOf(wanted)
      .flatMap((run) => evidenceOf(run).executions)
      .filter((item) => textOf(item.agentId) === wanted)
      .map((item) => ({ callId: item.callId, name: item.name, isError: item.isError, startedAt: item.startedAt, finishedAt: item.finishedAt }))
  }

  const route = {
    capabilities: routeCapabilities,
    selection: routeSelection,
    observations: observationsOf,
    effortOf,
    attach
  }

  return {
    route,
    submissionIdentity,
    deliveryStrongReview,
    attach,
    dispose,
    diagnostics,
    observedExecution,
    observedToolCalls,
    // read-only helpers for cross-checking in isolated tests/diagnostics
    _internal: { state, resolveLiveHighReviewTuple, allowedRouteKeySet }
  }
}
