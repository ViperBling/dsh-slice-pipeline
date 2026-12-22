/**
 * The live write-area authority of the ordinary DSH installation.
 *
 * `createLiveWriter(ctx, env)` turns the real Cordis surface of this process into the five host facts the
 * existing Git writer gate needs (`processesOf`, `permission`, `coverage`, `stop`, `operationOf`), the
 * legacy-dispatch scope source (`legacyWriterFactsOf`) and the stop-check / admission observation
 * (`deliveryWriteEvidence`). It does not replace the gate, the module records or the approvals: it only
 * answers with facts this process can really observe.
 *
 * The only writers whose write capability is asserted are controlled writers: a local subagent run
 * whose parent session owns an admitted delivery execution, bound after the real `subagent/start` event
 * (runId + child session id + owner parent) and guarded synchronously before every tool dispatch by
 * `ctx.tools.guard()`. For those executions the guard opens only read-only channels and file mutation
 * tools whose target paths resolve inside the real writable roots; shells, terminals, background jobs,
 * PTC programs, subagents/workflows and the flow tool itself are refused. Before a real run is bound no
 * write capability is asserted, and a writer that ended is released only after its run settled and no
 * write-capable tool call is still in flight. A writer this process never observed stays unknown.
 *
 * Ordinary unrelated sessions are not touched: the guard returns `undefined` for any session not bound
 * to a controlled execution, and the legacy scope answers `write: false` outside controlled modules.
 *
 * @module dsh-slice-pipeline/slice-module/live-writer
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { isInside, pathKey, resolveAbsolute } from './fs-utils.js'
import { modeOf } from './workflow.js'
import { isTeamDelivery } from './delivery-contract.js'
import { moduleWriteAreaOf } from './delivery-collaboration.js'
import { isolationProofOf, isolationStableDigestOf } from './delivery-isolation.js'
import {
  liveLegacyScopeOf, liveSessionCwdOf, liveUnmanagedWritersOf
} from './live-legacy.js'
import {
  liveClassifyToolCall, liveToolNameOf, liveWriteTargetsOf
} from './live-tools.js'

/** Whole-phase intents: these occupy the area through a hold record, not a dispatch step. */
const HOLD_INTENTS = new Set(['candidate', 'revert', 'integration'])

/** Tool names that can write files; used to count in-flight write-capable calls. */
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/** Admission purposes whose target is a planned controlled execution that may not be live-bound yet. */
const PLANNED_TARGET_PURPOSES = new Set(['register', 'start', 'handover'])

/** Role/stage combinations that may run as a V2 controlled single writer. */
const TARGET_ROLE_STAGES = new Map([
  ['tasker', new Set(['implementation', 'fix'])],
  ['designer', new Set(['design', 'verify'])],
  ['reviewer', new Set(['review', 'recheck'])]
])

/** Maximum write-call history kept per execution for diagnostics. */
const WRITE_HISTORY_LIMIT = 200

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Whether two lists of writable roots name the very same set of normalized paths. */
function sameRootSetOf(left, right) {
  const keysOf = (value) => [...new Set((Array.isArray(value) ? value : [])
    .map((item) => pathKey(textOf(item))).filter((item) => item !== ''))].sort()
  const a = keysOf(left)
  const b = keysOf(right)
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/**
 * Read one module record synchronously for the local facts the guard needs (attempt start state).
 * @param moduleDir - absolute module directory
 * @returns the parsed module object, or null when it cannot be read
 */
function readModuleRecordOf(moduleDir) {
  const dir = textOf(moduleDir)
  if (dir === '' || !isAbsolutePath(dir)) return null
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'module.json'), 'utf8'))
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Whether one attempt record carries any start fact (the same reading the writer admission uses).
 * @param attempt - the attempt record
 * @returns true when the attempt may have started
 */
function attemptHasStartOf(attempt) {
  if (!isPlainObject(attempt)) return false
  const status = textOf(attempt.status)
  const spent = isPlainObject(attempt.budget) && attempt.budget.spent === true
  return isPlainObject(attempt.verifiedRun)
    || isPlainObject(attempt.hostStart)
    || isPlainObject(attempt.verifiedPublish)
    || isPlainObject(attempt.result)
    || spent
    || textOf(attempt.startState) === 'started'
    || textOf(attempt.startedAt) !== ''
    || status === 'running'
    || status === 'received'
}

/**
 * The attempt record one module names, or null.
 * @param moduleDir - module directory
 * @param sliceId - Slice id
 * @param attemptId - attempt id
 * @returns the attempt record, or null
 */
function moduleAttemptOf(moduleDir, sliceId, attemptId) {
  const wanted = textOf(attemptId)
  if (wanted === '') return null
  const module = readModuleRecordOf(moduleDir)
  if (module === null) return null
  const slices = Array.isArray(module.slices) ? module.slices : []
  const slice = slices.find((item) => textOf(item?.id) === textOf(sliceId))
    ?? slices.find((item) => (Array.isArray(item?.deliveryV2?.attempts) ? item.deliveryV2.attempts : [])
      .some((attempt) => textOf(attempt?.attemptId) === wanted))
  if (!isPlainObject(slice)) return null
  const attempts = Array.isArray(slice.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.find((item) => textOf(item?.attemptId) === wanted) ?? null
}

/**
 * Build the live writer port of one Cordis context.
 *
 * @param ctx - Cordis context of this plugin (the real services are read through `ctx.get`)
 * @param env - live environment: `{ installation: { installId, hostId }, storageDir, now?, writerRegistryDir? }`
 * @returns `{ writerRegistryDir, writerObservation, legacyWriterFactsOf, deliveryWriteEvidence,
 *   observeWriter, observeWriters, diagnostics, dispose }`
 */
export function createLiveWriter(ctx, env = {}) {
  const installation = isPlainObject(env?.installation)
    ? { installId: textOf(env.installation.installId), hostId: textOf(env.installation.hostId) }
    : { installId: '', hostId: '' }
  const storageDir = textOf(env?.storageDir)
  const registryDir = textOf(env?.writerRegistryDir)
    || (storageDir === '' ? '' : join(storageDir, 'writer-registry'))
  const clock = typeof env?.now === 'function' ? () => String(env.now()) : () => new Date().toISOString()
  const als = new AsyncLocalStorage()

  /** executionId -> execution record. */
  const executions = new Map()
  /** requestId -> executionId. */
  const byRequest = new Map()
  /** child session id -> executionId (only after a real local run start was verified). */
  const byChild = new Map()
  /** runId -> executionId. */
  const byRun = new Map()
  /** child session id -> real start/end facts observed from the host's subagent events. */
  const startedChildren = new Map()
  /** tool call token -> currently in-flight tool call. */
  const activeCalls = new Map()
  /** tool call token -> in-flight write-capable call (for the unmanaged list). */
  const inFlightCalls = new Map()
  /** pending legacy dispatch scope by tool call token. */
  const pendingLegacyByToken = new Map()
  /** moduleDir key -> `{ moduleDir, areas, slices }` seen in claims or discovered for legacy scope. */
  const knownModules = new Map()

  let disposed = false
  let guardInstalled = false
  let guardDisposer = null
  const disposers = []

  /** The current tool call captured by this module's around-dispatch wrapper, or null. */
  function currentCall() {
    return als.getStore()?.call ?? null
  }

  /** The token of the current tool call, or null outside one. */
  function currentToken() {
    return currentCall()?.token ?? null
  }

  /** The authorization identity frozen with one execution for the synchronous pre-write recheck. */
  function grantOf(facts) {
    const auth = isPlainObject(facts?.authorization) ? facts.authorization : null
    if (auth === null) return null
    if (textOf(facts.protocol) === 'legacy') {
      return {
        protocol: 'legacy',
        kind: 'legacy-root-session',
        moduleRef: textOf(facts.moduleRef),
        planGeneration: Number.isInteger(facts.planGeneration) ? facts.planGeneration : null,
        sessionId: textOf(facts.actor?.sessionId)
      }
    }
    return {
      protocol: 'team-v2',
      operationId: textOf(auth.operationId),
      kind: textOf(auth.kind),
      moduleRef: textOf(auth.scope?.moduleRef),
      planGeneration: Number.isInteger(auth.scope?.planGeneration) ? auth.scope.planGeneration : null,
      version: Number.isInteger(auth.version) ? auth.version : null,
      rootId: textOf(auth.subject?.rootId),
      executionRootId: textOf(auth.executionRootId)
    }
  }

  /** Remember the workspace roots of one module for later legacy / unmanaged checks. */
  function noteModule(moduleDir, areas) {
    const dir = textOf(moduleDir)
    if (dir === '' || !isAbsolutePath(dir)) return
    const key = pathKey(dir)
    const existing = knownModules.get(key)
    const merged = [...new Set([
      ...(Array.isArray(existing?.areas) ? existing.areas : []),
      ...(Array.isArray(areas) ? areas : []).filter((item) => isAbsolutePath(textOf(item)))
    ])]
    knownModules.set(key, {
      moduleDir: existing?.moduleDir ?? resolveAbsolute(dir),
      areas: merged,
      slices: existing?.slices ?? []
    })
  }

  /** The execution id derived from a request id. */
  function executionIdOf(requestId) {
    const wanted = textOf(requestId)
    return wanted === '' ? '' : `exec:${wanted}`
  }

  /** Whether one located record agrees with every non-empty identity binding of a selector. */
  function executionBindingMatchesOf(record, input) {
    if (!isPlainObject(record)) return false
    const executionId = textOf(input.executionId)
    if (executionId !== '' && textOf(record.executionId) !== '' && textOf(record.executionId) !== executionId) return false
    const requestId = textOf(input.requestId)
    if (requestId !== '' && textOf(record.requestId) !== '' && textOf(record.requestId) !== requestId) return false
    const sliceId = textOf(input.sliceId)
    if (sliceId !== '' && textOf(record.sliceId) !== '' && textOf(record.sliceId) !== sliceId) return false
    return true
  }

  /** One execution record by exact id, request id, run id or attempt id (attempt ids bind their Slice). */
  function findExecution(selector = {}) {
    const input = isPlainObject(selector) ? selector : {}
    const executionId = textOf(input.executionId)
    if (executionId !== '') {
      const record = executions.get(executionId) ?? null
      return record !== null && executionBindingMatchesOf(record, input) ? record : null
    }
    const requestId = textOf(input.requestId)
    if (requestId !== '') {
      const mapped = byRequest.get(requestId)
      const record = mapped === undefined ? null : (executions.get(mapped) ?? null)
      if (record !== null && executionBindingMatchesOf(record, input)) return record
    }
    const runId = textOf(input.runId)
    if (runId !== '') {
      const mapped = byRun.get(runId)
      const record = mapped === undefined ? null : (executions.get(mapped) ?? null)
      if (record !== null && executionBindingMatchesOf(record, input)) return record
    }
    const attemptId = textOf(input.attemptId)
    const sliceId = textOf(input.sliceId)
    // Attempt numbers restart at A01 in every Slice: a bare attemptId (or an empty Slice) never
    // identifies an in-memory writer. Only an exact (sliceId, attemptId) pair may match here.
    if (attemptId !== '' && sliceId !== '') {
      const moduleDir = textOf(input.moduleDir)
      for (const record of executions.values()) {
        if (record.kind !== 'writer') continue
        if (record.attemptId !== attemptId) continue
        if (textOf(record.sliceId) !== sliceId) continue
        if (moduleDir !== '' && pathKey(record.moduleDir) !== pathKey(moduleDir)) continue
        if (!executionBindingMatchesOf(record, input)) continue
        return record
      }
    }
    return null
  }

  /** The count of write-capable tool calls currently in flight for one session. */
  function inFlightCountOf(sessionId) {
    const wanted = textOf(sessionId)
    if (wanted === '') return 0
    let count = 0
    for (const call of inFlightCalls.values()) {
      if (call.sessionId === wanted) count += 1
    }
    return count
  }

  /** The refusal reason of the latest `ensureExecution` call, if it returned null for a reason. */
  let ensureProblem = ''

  /**
   * What the trusted isolation proof of one live call binds for this host.
   *
   * Only a well-formed proof on a controlled writer call (intent `write`) or the trusted integration
   * occupation (`integration`) narrows the execution's writable roots to `domain.writableRoots`. An
   * absent proof leaves the ordinary single-writer path untouched; a malformed proof is refused rather
   * than ignored or widened.
   * @param facts - gate facts of this live call
   * @returns `{ present, problem, roots, digest, intent }`
   */
  function isolationBindingOf(facts) {
    const input = isPlainObject(facts) ? facts : {}
    const raw = input.isolation
    if (raw === undefined || raw === null) return { present: false, problem: '', roots: [], digest: '', intent: '' }
    const parsed = isolationProofOf(raw)
    if (parsed.problem !== '') {
      return { present: true, problem: `隔离证明不可用：${parsed.problem}`, roots: [], digest: '', intent: '' }
    }
    const proof = parsed.proof
    const intent = textOf(input.intent) || 'write'
    if (intent !== 'write' && intent !== 'integration') {
      return {
        present: true, problem: `只有受控写者或受信整合占用能使用隔离证明（这次 intent 是 ${intent}）`,
        roots: [], digest: '', intent
      }
    }
    const roots = (Array.isArray(proof.domain.writableRoots) ? proof.domain.writableRoots : [])
      .map((item) => textOf(item)).filter((item) => item !== '' && isAbsolutePath(item)).map(resolveAbsolute)
    const keys = [...new Set(roots.map((item) => pathKey(item)))]
    if (roots.length === 0 || keys.length !== roots.length) {
      return {
        present: true, problem: '隔离证明的可写根（domain.writableRoots）为空、重复或不是绝对路径：无法确定收窄后的写区',
        roots: [], digest: '', intent
      }
    }
    const digest = isolationStableDigestOf(proof)
    if (digest === '') {
      return { present: true, problem: '隔离证明缺少稳定摘要：不能固定这次写区依据', roots: [], digest: '', intent }
    }
    return { present: true, problem: '', roots, digest, intent }
  }

  /**
   * Create or update the execution record of one claim.
   *
   * A register claim reserves an execution without asserting a real run; a start/handover claim marks
   * it as starting under the current dispatch call token so the following `subagent/start` can bind the
   * real local run to it. When the call carries a valid isolation proof, its `domain.writableRoots`
   * replace the whole module write areas; once recorded, later calls of the same execution have to
   * present the same proof binding and can neither widen nor narrow those roots.
   */
  function ensureExecution(facts, isolationGiven = null) {
    ensureProblem = ''
    const input = isPlainObject(facts) ? facts : {}
    const isolation = isPlainObject(isolationGiven) && typeof isolationGiven.present === 'boolean'
      ? isolationGiven
      : isolationBindingOf(facts)
    if (isolation.problem !== '') {
      ensureProblem = isolation.problem
      return null
    }
    const requestId = textOf(input.requestId)
    const actorExecutionId = textOf(input.actor?.executionId)
    const executionId = actorExecutionId !== '' ? actorExecutionId : executionIdOf(requestId)
    if (executionId === '') return null
    const phase = textOf(input.phase)
    const intent = textOf(input.intent) || 'write'
    const isHold = HOLD_INTENTS.has(intent)
    const areas = (Array.isArray(input.areas) ? input.areas : [])
      .map((item) => textOf(item)).filter((item) => item !== '' && isAbsolutePath(item)).map(resolveAbsolute)
    const existing = executions.get(executionId)
      ?? (requestId === '' ? null : (() => { const mapped = byRequest.get(requestId); return mapped === undefined ? null : executions.get(mapped) ?? null })())
    if (existing !== null && existing !== undefined) {
      const record = existing
      const boundIsolation = isPlainObject(record.isolation) ? record.isolation : null
      if (boundIsolation !== null) {
        if (isolation.present !== true) {
          ensureProblem = '登记时按受信隔离写域固定，后续调用必须带同一份隔离证明：不能退回全部工作区（绑定后不可放宽）'
          return null
        }
        if (textOf(boundIsolation.digest) !== isolation.digest || !sameRootSetOf(boundIsolation.roots, isolation.roots)) {
          ensureProblem = '这次调用的隔离证明和登记时固定的隔离写域不是同一份：换根、放宽或收窄都不允许'
          return null
        }
      } else if (isolation.present === true) {
        ensureProblem = '登记时按普通单写写区固定，后续调用不能改成隔离写域'
        return null
      }
      // The V2 role/workspace/scope contract is frozen at registration; every later claim must still
      // derive exactly the same contract from the live attempt/module records (never widened).
      if (record.kind === 'writer' && record.protocol === 'team-v2') {
        const frozenPolicy = writePolicyOfFacts(input, { existing: record })
        if (frozenPolicy.ok !== true) {
          ensureProblem = frozenPolicy.problem
          return null
        }
      }
      if (record.attemptId === '' && textOf(input.attemptId) !== '') record.attemptId = textOf(input.attemptId)
      if (record.taskId === '' && textOf(input.taskId) !== '') record.taskId = textOf(input.taskId)
      if (record.sliceId === '' && textOf(input.sliceId) !== '') record.sliceId = textOf(input.sliceId)
      if (record.moduleDir === '' && textOf(input.moduleDir) !== '') record.moduleDir = textOf(input.moduleDir)
      if (record.ownerSessionId === '' && textOf(input.actor?.sessionId) !== '') record.ownerSessionId = textOf(input.actor?.sessionId)
      if (record.allowedRoots.length === 0 && areas.length > 0) {
        record.allowedRoots = [...areas]
        record.realRoot = areas[0]
      }
      if (record.protocol === '' && textOf(input.protocol) !== '') record.protocol = textOf(input.protocol)
      if (record.grant === null && isPlainObject(input.authorization)) record.grant = grantOf(input)
      if (record.planGeneration === null && Number.isInteger(input.planGeneration)) record.planGeneration = input.planGeneration
      // Only a real DSH tool call identity can move a writer into `starting`; a start/handover claim
      // made outside the host tool pipeline has no token and therefore no trusted start to bind.
      if (record.kind === 'writer' && (phase === 'start' || phase === 'handover')) {
        const tokenNow = currentToken()
        if (hasCallToken(tokenNow)) {
          if (record.state === 'reserved') record.state = 'starting'
          record.startToken = tokenNow
        }
      }
      record.lastClaimAt = clock()
      if (record.moduleDir !== '') noteModule(record.moduleDir, record.allowedRoots)
      return record
    }
    // A valid isolation proof narrows the execution to its own writable roots; without a proof the
    // ordinary single-writer area stays exactly as before.
    const initialRoots = isolation.present === true ? isolation.roots : areas
    let frozenWritePolicy = null
    if (!isHold && textOf(input.protocol) === 'team-v2') {
      const computedPolicy = writePolicyOfFacts(input, { existing: null })
      if (computedPolicy.ok !== true) {
        ensureProblem = computedPolicy.problem
        return null
      }
      frozenWritePolicy = computedPolicy.policy
    }
    const record = {
      executionId,
      requestId,
      kind: isHold ? 'hold' : 'writer',
      moduleDir: textOf(input.moduleDir),
      moduleRef: textOf(input.moduleRef),
      sliceId: textOf(input.sliceId),
      taskId: textOf(input.taskId),
      attemptId: textOf(input.attemptId),
      ownerSessionId: textOf(input.actor?.sessionId),
      protocol: textOf(input.protocol),
      intent,
      planGeneration: Number.isInteger(input.planGeneration) ? input.planGeneration : null,
      grant: grantOf(input),
      writeBlocked: '',
      allowedRoots: [...initialRoots],
      realRoot: initialRoots[0] ?? '',
      ...(isolation.present === true
        ? { isolation: { digest: isolation.digest, roots: [...isolation.roots] } }
        : {}),
      ...(frozenWritePolicy === null ? {} : { writePolicy: frozenWritePolicy }),
      state: 'reserved',
      createdAt: clock(),
      lastClaimAt: clock(),
      startToken: (phase === 'start' || phase === 'handover') && hasCallToken(currentToken()) ? currentToken() : null,
      token: isHold ? currentToken() : null,
      bound: false,
      childSessionId: '',
      runId: '',
      boundAt: '',
      startedAt: '',
      endedAt: '',
      endPending: false,
      sealed: false,
      failure: '',
      stopRequestedAt: '',
      writes: []
    }
    executions.set(executionId, record)
    if (requestId !== '') byRequest.set(requestId, executionId)
    if (record.moduleDir !== '') noteModule(record.moduleDir, record.allowedRoots)
    return record
  }

  /** Why one authorization record does not cover this claim, or ''. */
  function authorizationProblemOf(facts) {
    const input = isPlainObject(facts) ? facts : {}
    const auth = input.authorization
    if (!isPlainObject(auth) || Object.keys(auth).length === 0) return '写区申请没有带可核对的授权记录'
    if (installation.installId === '' || installation.hostId === '') {
      return '宿主没有可核对的安装身份（installation.installId / hostId）'
    }
    if (!isPlainObject(input.installation)
      || textOf(input.installation.installId) !== installation.installId
      || textOf(input.installation.hostId) !== installation.hostId) {
      return '写区申请的安装身份和这个宿主不是同一个'
    }
    const gateCall = textOf(input.gateCall)
    const actor = textOf(input.actor?.sessionId)
    const actorRootId = textOf(input.actor?.rootId)
    const actorExecution = textOf(input.actor?.executionId)
    if (actor === '') return '写区申请缺少实际执行会话（actor.sessionId）'
    // A stop request carries both the approving/technical root (actor.rootId/sessionId) and the paired
    // execution root (actor.executionId); a normal claim's actor.sessionId is already the execution root.
    const executionRoot = gateCall === 'requestStop' ? (actorExecution || actor) : actor
    const approvingRoot = actorRootId || actor
    const moduleRef = textOf(input.moduleRef)
    const generation = input.planGeneration
    if (moduleRef === '' || !Number.isInteger(generation) || generation < 1) {
      return '写区申请缺少模块或计划代次'
    }
    const protocol = textOf(input.protocol)
    const intent = textOf(input.intent) || 'write'
    if (protocol === 'legacy') {
      if (textOf(auth.kind) !== 'legacy-root-session') return '旧路写区申请的授权不是旧路根会话记录'
      if (textOf(auth.protocol) !== 'legacy') return '旧路授权记录声明的协议不是 legacy'
      if (textOf(auth.installId) !== installation.installId || textOf(auth.hostId) !== installation.hostId) {
        return '旧路授权记录和这个安装身份对不上'
      }
      if (textOf(auth.moduleRef) !== moduleRef) return '旧路授权记录不是这个模块的'
      if (auth.planGeneration !== generation) return '旧路授权记录不是这一代计划的'
      if (textOf(auth.sessionId) !== actor) return '旧路授权记录不是这次派发的会话'
    } else {
      const expectedKind = intent === 'revert' ? 'rollback' : 'start-confirmation'
      if (textOf(auth.kind) !== expectedKind) return `这次写区申请需要 ${expectedKind} 授权，收到的不是`
      if (textOf(auth.operationId) === '') return '授权记录缺少操作编号'
      if (!Number.isInteger(auth.version) || auth.version < 1) return '授权记录缺少有效版本'
      if (!isPlainObject(auth.scope) || textOf(auth.scope.moduleRef) !== moduleRef
        || auth.scope.planGeneration !== generation) {
        return '授权记录的范围不是这个模块这一代计划'
      }
      // subject.rootId is the approving / originating (technical) root for a start confirmation; the
      // writer's owner is the paired execution root, which travels separately as executionRootId.
      if (expectedKind === 'start-confirmation') {
        if (textOf(auth.executionRootId) === '' || textOf(auth.executionRootId) !== executionRoot) {
          return '授权记录没有把这次执行根绑定为写者（executionRootId 对不上）'
        }
      } else {
        const bound = textOf(auth.executionRootId)
        if (bound !== '') {
          if (bound !== executionRoot) return '授权记录的执行根会话和这次执行不一致'
        } else if (textOf(auth.subject?.rootId) !== approvingRoot) {
          return '授权记录绑定的根会话不是这次执行的会话'
        }
      }
    }
    if (gateCall === 'requestStop') {
      const target = isPlainObject(input.target) ? input.target : null
      if (target === null) return '停写请求没有给出要停的目标占用'
      if (textOf(target.sessionId) !== '' && textOf(target.sessionId) !== executionRoot
        && textOf(target.sessionId) !== actor) {
        return '这份授权没有覆盖要停写的那个会话'
      }
      if (textOf(target.moduleDir) !== '' && pathKey(target.moduleDir) !== pathKey(textOf(input.moduleDir))) {
        return '这份授权没有覆盖要停写的那个模块'
      }
      if (textOf(target.sliceId) !== '' && textOf(input.sliceId) !== '' && textOf(target.sliceId) !== textOf(input.sliceId)) {
        return '这份授权没有覆盖要停写的那个片'
      }
    }
    return ''
  }

  /** The answer of the permission observation: only the trusted authorization shape passes. */
  function permissionOf(facts) {
    const problem = authorizationProblemOf(facts)
    if (problem !== '') return { valid: false, problems: [problem] }
    if (textOf(facts?.gateCall) !== 'requestStop') {
      const isolation = isolationBindingOf(facts)
      if (isolation.problem !== '') return { valid: false, problems: [isolation.problem] }
      const record = ensureExecution(facts, isolation)
      if (record === null && ensureProblem !== '') return { valid: false, problems: [ensureProblem] }
    }
    return { valid: true, problems: [] }
  }

  /** Whether one execution record is bound to a real local run that has not ended. */
  function isLiveBound(record) {
    return record.kind === 'writer' && record.bound === true && record.runId !== ''
      && (record.state === 'running' || record.state === 'starting')
  }

  /** The processes answer of one writer or hold record. */
  function processesAnswerOf(record, selector) {
    const input = isPlainObject(selector) ? selector : {}
    if (record === null || record === undefined) {
      return {
        complete: false,
        executionId: textOf(input.executionId) || executionIdOf(input.requestId),
        items: [],
        canStart: null,
        canReactivate: null
      }
    }
    if (record.kind === 'hold') {
      // A whole-phase hold without a real call token cannot be proven active or ended: fail closed.
      if (!hasCallToken(record.token)) {
        return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
      }
      const current = currentCall()
      const tokenActive = activeCalls.has(record.token)
      const own = current !== null && current.token === record.token
      const exited = !tokenActive || own
      return {
        complete: true,
        executionId: record.executionId,
        items: [{ id: `hold:${record.executionId}`, pid: process.pid, role: 'hold-write', exited }],
        canStart: false,
        canReactivate: false
      }
    }
    markCancelledRecordIfNeeded(record)
    if (record.startRollback !== undefined && record.bound !== true) {
      // This start claim was rolled back before any child was bound: it is a stopped, never-started
      // writer and the gate can retire its occupation (same process item shape as a reserved record).
      return {
        complete: true,
        executionId: record.executionId,
        items: [{ id: `writer:${record.executionId}`, pid: process.pid, role: 'agent', exited: true }],
        canStart: false,
        canReactivate: false
      }
    }
    if (textOf(record.cancelledAt) !== '' && record.bound === true) {
      // A cancelled attempt whose bound child is still a live agent is not proven stopped.
      const child = hostAgentStateOf(record.childSessionId)
      if (!(child.known === true && child.live === false)) {
        return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
      }
    }
    if (record.state === 'failed') {
      return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
    }
    if (record.state === 'reserved') {
      const attemptId = textOf(input.attemptId) || record.attemptId
      if (attemptId !== '') {
        const attempt = moduleAttemptOf(record.moduleDir, record.sliceId, attemptId)
        if (attempt === null) {
          return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
        }
        if (attemptHasStartOf(attempt)) {
          return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
        }
      }
      return {
        complete: true,
        executionId: record.executionId,
        items: [{ id: `writer:${record.executionId}`, pid: process.pid, role: 'agent', exited: true }],
        canStart: false,
        canReactivate: false
      }
    }
    const live = record.state === 'starting' || record.state === 'running' || record.state === 'ended'
    if (!live) {
      return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
    }
    const inFlight = inFlightCountOf(record.childSessionId)
    const exited = record.state === 'ended' && inFlight === 0
    return {
      complete: true,
      executionId: record.executionId,
      items: [{ id: `writer:${record.executionId}`, pid: process.pid, role: 'agent', exited }],
      canStart: false,
      canReactivate: false
    }
  }

  /** The in-memory writer record matching one selector's attempt/run/request bindings, or null. */
  function memoryWriterRecordOfSelector(input) {
    const moduleDir = textOf(input?.moduleDir)
    const attemptId = textOf(input?.attemptId)
    const sliceId = textOf(input?.sliceId)
    const executionId = textOf(input?.executionId)
    const requestId = textOf(input?.requestId)
    const matches = (record) => {
      if (record === null || record === undefined || record.kind !== 'writer') return false
      if (executionId !== '' && textOf(record.executionId) !== '' && textOf(record.executionId) !== executionId) return false
      if (requestId !== '' && textOf(record.requestId) !== '' && textOf(record.requestId) !== requestId) return false
      if (sliceId !== '' && textOf(record.sliceId) !== '' && textOf(record.sliceId) !== sliceId) return false
      return true
    }
    // Attempt numbers collide across Slices: a bare attemptId (or empty Slice) never shadows a cold
    // observation; only the exact Slice plus consistent execution/request bindings may match.
    if (attemptId !== '' && sliceId !== '') {
      for (const record of executions.values()) {
        if (record.kind !== 'writer') continue
        if (record.attemptId !== attemptId) continue
        if (textOf(record.sliceId) !== sliceId) continue
        if (moduleDir !== '' && pathKey(record.moduleDir) !== pathKey(moduleDir)) continue
        if (!matches(record)) continue
        return record
      }
    }
    const runId = textOf(input?.runId)
    if (runId !== '') {
      const mapped = byRun.get(runId)
      const record = mapped !== undefined && executions.has(mapped) ? executions.get(mapped) : null
      if (matches(record)) return record
    }
    if (requestId !== '') {
      const mapped = byRequest.get(requestId)
      const record = mapped !== undefined && executions.has(mapped) ? executions.get(mapped) : null
      if (matches(record)) return record
    }
    return null
  }

  /**
   * Process answer for an attempt that is not in this process's memory (cold restart), but whose
   * module record carries the host-verified release evidence `coldReleaseEntityOf` accepts: both
   * verifiedRun and hostStart with identical childId/runId/parent, a valid endedAt, and the bound
   * child no longer present in the live agent registry. This is how the gate's stop-check path
   * (`observeProcesses` → `processesOf`) sees a cold, already-proven-stopped writer; any in-memory
   * writer record, live/unknown agent table, missing or inconsistent evidence stays fail-closed and
   * returns null.
   */
  function coldProcessesAnswerOf(input) {
    const moduleDir = textOf(input?.moduleDir)
    const sliceId = textOf(input?.sliceId)
    const attemptId = textOf(input?.attemptId)
    if (moduleDir === '' || sliceId === '' || attemptId === '') return null
    // Never answer a selector for an attempt/run this process still remembers in memory: those
    // observations (running/ended/failed/cancelled) stay authoritative and a mismatched selector fails.
    if (memoryWriterRecordOfSelector(input) !== null) return null
    const module = readModuleRecordOf(moduleDir)
    if (module === null) return null
    const slice = (Array.isArray(module.slices) ? module.slices : [])
      .find((item) => textOf(item?.id) === sliceId) ?? null
    if (slice === null) return null
    const attempts = Array.isArray(slice.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    const attempt = attempts.find((item) => textOf(item?.attemptId) === attemptId) ?? null
    if (attempt === null) return null
    // Selector identity bindings must match the module record exactly when they are presented.
    if (textOf(input?.requestId) !== '' && textOf(input.requestId) !== textOf(attempt.requestId)) return null
    if (textOf(input?.taskId) !== '' && textOf(input.taskId) !== textOf(attempt.taskId)) return null
    const moduleGeneration = Number.isInteger(module.planGeneration) ? module.planGeneration : 1
    const writer = {
      kind: 'attempt',
      sliceId,
      planGeneration: moduleGeneration,
      attemptId,
      taskId: textOf(attempt.taskId),
      runId: textOf(input?.runId),
      executionId: textOf(input?.executionId),
      hasStart: attemptHasStartOf(attempt)
    }
    const cold = coldReleaseEntityOf(writer, { moduleDir })
    if (cold === null || textOf(cold.release?.state) !== 'exited' || cold.release?.complete !== true) return null
    const executionId = textOf(cold.executionId)
    if (executionId === '') return null
    const raw = isPlainObject(cold.release?.raw) ? cold.release.raw : {}
    const verified = isPlainObject(attempt.verifiedRun) ? attempt.verifiedRun : {}
    const hostStart = isPlainObject(attempt.hostStart) ? attempt.hostStart : {}
    // Explicit cold-release mark and verified evidence for the gate: the old host process pid is gone
    // after a restart, so the gate may skip recorded/observed pid equality only for this marked proof.
    // coldReleaseEntityOf already verified verifiedRun/hostStart/endedAt/childId and that agents.get(childId)
    // was readable and returned undefined; carry those checked facts rather than letting the gate guess.
    const coldProof = {
      kind: 'live-writer-cold-release',
      executionId,
      attemptId,
      taskId: textOf(attempt.taskId),
      sliceId,
      moduleDir: textOf(moduleDir),
      requestId: textOf(attempt.requestId),
      childId: textOf(raw.childId),
      runId: textOf(raw.runId),
      parentSessionId: textOf(raw.parentSessionId),
      endedAt: textOf(raw.endedAt),
      verifiedRun: {
        childId: textOf(verified.childId),
        runId: textOf(verified.runId),
        parentSessionId: textOf(verified.parentSessionId),
        observedAt: textOf(verified.observedAt),
        messageId: textOf(verified.messageId)
      },
      hostStart: {
        childId: textOf(hostStart.childId),
        runId: textOf(hostStart.runId),
        parentSessionId: textOf(hostStart.parentSessionId),
        observedAt: textOf(hostStart.observedAt),
        messageId: textOf(hostStart.messageId)
      },
      liveAgent: raw.liveAgent === false ? false : raw.liveAgent,
      checkedAt: clock()
    }
    return {
      complete: true,
      executionId,
      cold: true,
      coldProof,
      items: [{ id: `writer:${executionId}`, pid: process.pid, role: 'agent', exited: true, cold: true }],
      canStart: false,
      canReactivate: false
    }
  }

  /** The process observation the gate asks about one writer, hold or caller. */
  async function processesOf(selector) {
    const input = isPlainObject(selector) ? selector : {}
    if (input.self === true) {
      const current = currentCall()
      if (current === null) {
        return { complete: false, executionId: '', items: [], canStart: null, canReactivate: null }
      }
      const sessionId = textOf(input.sessionId)
      if (sessionId !== '' && current.sessionId !== sessionId) {
        return { complete: false, executionId: '', items: [], canStart: null, canReactivate: null }
      }
      const executionId = textOf(input.executionId) || executionIdOf(input.requestId)
      const record = executionId === '' ? null : (executions.get(executionId) ?? findExecution(input))
      if (record === null || record === undefined) {
        return { complete: false, executionId, items: [], canStart: null, canReactivate: null }
      }
      if (record.kind === 'hold') return processesAnswerOf(record, input)
      if (!record.bound || record.childSessionId !== current.sessionId) {
        return { complete: false, executionId: record.executionId, items: [], canStart: null, canReactivate: null }
      }
      return processesAnswerOf(record, input)
    }
    const record = findExecution(input)
    if (record !== null) return processesAnswerOf(record, input)
    const cold = coldProcessesAnswerOf(input)
    if (cold !== null) return cold
    return processesAnswerOf(null, input)
  }

  /** What write channels one execution can reach besides its declared roots. */
  function coverageOf(facts) {
    if (!guardInstalled || disposed) {
      return {
        complete: false, writeConstrained: false, outputRoots: [], cacheRoots: [], tempRoots: [],
        uncovered: ['受控写者的同步工具 guard 没有装上：无法证明写通道被覆盖']
      }
    }
    const input = isPlainObject(facts) ? facts : {}
    const requestId = textOf(input.requestId)
    const record = findExecution({ requestId, executionId: textOf(input.actor?.executionId) })
    if (record === null) {
      if (requestId === '' && textOf(input.actor?.executionId) === '') {
        // An area-level verify has no execution identity: the guard covers this installation's tool
        // channels, and the caller separately checks the registered records for the area.
        return { complete: true, writeConstrained: true, outputRoots: [], cacheRoots: [], tempRoots: [], uncovered: [] }
      }
      return {
        complete: false, writeConstrained: false, outputRoots: [], cacheRoots: [], tempRoots: [],
        uncovered: ['没有这次写区申请的受控执行记录：不能证明写通道被覆盖']
      }
    }
    if (record.state === 'failed' || record.allowedRoots.length === 0) {
      return {
        complete: false, writeConstrained: false, outputRoots: [], cacheRoots: [], tempRoots: [],
        uncovered: ['这次受控执行没有可核对的写根或绑定失败：不能证明写通道被覆盖']
      }
    }
    return { complete: true, writeConstrained: true, outputRoots: [], cacheRoots: [], tempRoots: [], uncovered: [] }
  }

  /** Tell one live writer to stop: seal its guard and cancel its local run. */
  async function stopOf(occupation) {
    const input = isPlainObject(occupation) ? occupation : {}
    const record = (textOf(input.requestId) === '' ? null : findExecution({ requestId: textOf(input.requestId) }))
      ?? findExecution({ executionId: textOf(input.actor?.executionId) })
    if (record === null) {
      return { delivered: false, problems: ['没有这次写者的受控执行记录：停写通知无法送达，占用保留'] }
    }
    record.stopRequestedAt = clock()
    if (record.kind === 'hold') {
      return { delivered: false, problems: ['整段占用来自同步流程动作，工具 guard 不能中断该动作：停写通知没有送达，占用保留'] }
    }
    record.sealed = true
    let reached = false
    try {
      const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
      const child = record.childSessionId === '' ? null : (agents && typeof agents.get === 'function' ? agents.get(record.childSessionId) : null)
      if (child !== null && typeof child?.cancel === 'function') {
        child.cancel({ kind: 'user' })
        reached = true
      } else if (record.childSessionId !== '') {
        const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : null
        if (subagents !== null && typeof subagents?.interrupt === 'function') {
          subagents.interrupt(record.childSessionId, { kind: 'user' })
          reached = true
        }
      }
    } catch {
      reached = false
    }
    // A reserved/starting execution that has not been handed to a writer is sealed by the guard itself:
    // any future binding is refused and an unbound child of the owner is denied. A live run that could
    // not be reached keeps the occupation sealed without claiming the stop was delivered.
    const notStarted = record.state === 'reserved'
      || (record.state === 'starting' && record.childSessionId === '')
      || (record.startRollback !== undefined && record.bound !== true)
      || (textOf(record.cancelledAt) !== '' && record.bound !== true)
    const ended = record.state === 'ended'
    if (!reached && !notStarted && !ended) {
      return { delivered: false, problems: ['停写通知没有送达正在运行的子会话：占用保留，guard 已封住新的工具调用'] }
    }
    return { delivered: true, problems: [] }
  }

  /** What the host knows about whether the operation behind one whole-phase occupation can still write. */
  async function operationOf(selector) {
    const input = isPlainObject(selector) ? selector : {}
    const record = findExecution(input)
    if (record === null) {
      return { executionId: '', complete: false, state: '', pending: null, canResume: null }
    }
    if (record.kind === 'hold') {
      // A whole-phase hold without a real call token is unknown, never ended/exited.
      if (!hasCallToken(record.token)) {
        return { executionId: record.executionId, complete: false, state: '', pending: null, canResume: null }
      }
      const current = currentCall()
      const tokenActive = activeCalls.has(record.token)
      const own = current !== null && current.token === record.token
      if (!tokenActive || own) {
        return { executionId: record.executionId, complete: true, state: 'ended', pending: [], canResume: false }
      }
      return {
        executionId: record.executionId,
        complete: true,
        state: 'running',
        pending: [{ id: `hold:${record.executionId}`, kind: 'hold' }],
        canResume: false
      }
    }
    markCancelledRecordIfNeeded(record)
    if (record.startRollback !== undefined && record.bound !== true) {
      return { executionId: record.executionId, complete: true, state: 'ended', pending: [], canResume: false }
    }
    if (textOf(record.cancelledAt) !== '' && record.bound === true) {
      const child = hostAgentStateOf(record.childSessionId)
      if (!(child.known === true && child.live === false)) {
        return { executionId: record.executionId, complete: false, state: '', pending: null, canResume: null }
      }
    }
    if (record.state === 'failed') {
      return { executionId: record.executionId, complete: false, state: '', pending: null, canResume: null }
    }
    if (record.state === 'ended' && inFlightCountOf(record.childSessionId) === 0) {
      return { executionId: record.executionId, complete: true, state: 'ended', pending: [], canResume: false }
    }
    if (record.state === 'reserved') {
      return { executionId: record.executionId, complete: true, state: 'ended', pending: [], canResume: false }
    }
    return {
      executionId: record.executionId,
      complete: true,
      state: 'running',
      pending: [{ id: `writer:${record.executionId}`, kind: 'agent' }],
      canResume: false
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * Binding: a real local `subagent/start` binds the child session and run to the execution whose
   * start claim happened inside that same dispatch call. The owner is checked before and after.
   * ---------------------------------------------------------------------------------------------- */

  /** Whether one value can be a real DSH tool-call identity (`exec.token` is a non-empty string or a symbol). */
  function hasCallToken(value) {
    return typeof value === 'symbol' || (typeof value === 'string' && value.trim() !== '')
  }

  /**
   * Whether one session id still names a live agent in the host registry. `known:false` means the
   * registry could not answer (missing service or a throwing lookup); callers must treat that as unknown.
   */
  function hostAgentStateOf(sessionId) {
    const wanted = textOf(sessionId)
    if (wanted === '') return { known: false, live: false }
    let agents = null
    try {
      agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
    } catch {
      agents = null
    }
    if (agents === null || typeof agents?.get !== 'function') return { known: false, live: false }
    try {
      const agent = agents.get(wanted)
      return { known: true, live: agent !== null && agent !== undefined }
    } catch {
      return { known: false, live: false }
    }
  }

  /**
   * Whether the module record says the V2 attempt behind one writer record was cancelled. Cancelling a
   * delivery attempt does not call the live writer, so the module record is the authority: when it says
   * `status === 'cancelled'`, the in-memory record is marked ended/sealed so it can no longer count as
   * an active writer or guard an unrelated child.
   */
  function markCancelledRecordIfNeeded(record) {
    if (!isPlainObject(record) || record.kind !== 'writer' || record.protocol !== 'team-v2') return false
    if (textOf(record.cancelledAt) !== '') return true
    if (textOf(record.moduleDir) === '') return false
    let attempt = null
    if (textOf(record.attemptId) !== '') {
      attempt = moduleAttemptOf(record.moduleDir, record.sliceId, record.attemptId)
    } else if (textOf(record.requestId) !== '') {
      // A register claim creates the record before the attempt exists on paper; link it by the
      // deterministic request retry key when the attempt has since appeared in the module record.
      const module = readModuleRecordOf(record.moduleDir)
      const slice = (Array.isArray(module?.slices) ? module.slices : [])
        .find((item) => textOf(item?.id) === textOf(record.sliceId)) ?? null
      const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
      attempt = attempts.find((item) => textOf(item?.requestId) === textOf(record.requestId)) ?? null
    }
    if (attempt === null || textOf(attempt.status) !== 'cancelled') return false
    if (textOf(record.attemptId) === '' && textOf(attempt.attemptId) !== '') record.attemptId = textOf(attempt.attemptId)
    record.cancelledAt = clock()
    record.endedAt = textOf(record.endedAt) || record.cancelledAt
    record.endPending = false
    record.state = 'ended'
    record.sealed = true
    if (textOf(record.failure) === '') {
      record.failure = '这次尝试已经按模块记录取消（status=cancelled）：受控执行已结束并封住'
    }
    return true
  }

  /**
   * Whether one writer record currently counts as an active writer for the unbound-child guard.
   * Only a real bound running run, a starting run whose start call token is still in flight, or an
   * old-path dispatch claim inside its own still-active call counts. Historical `reserved`, failed,
   * cancelled or stale `starting` records never poison later ordinary children of the same root.
   */
  function guardActiveWriterOf(record) {
    if (!isPlainObject(record) || record.kind !== 'writer') return false
    markCancelledRecordIfNeeded(record)
    if (record.state === 'running' && record.bound === true) return true
    if (record.state === 'starting' && record.bound !== true && record.sealed !== true
      && hasCallToken(record.startToken) && activeCalls.has(record.startToken)) return true
    if (record.protocol === 'legacy' && record.state === 'reserved' && record.sealed !== true
      && hasCallToken(record.startToken) && activeCalls.has(record.startToken)) return true
    return false
  }

  /** The release proof of a start claim that was rolled back before any child was bound. */
  function rolledBackReleaseOf(record, writer) {
    if (!isPlainObject(record) || record.startRollback === undefined || record.bound === true) return null
    if (writer?.hasStart === true) return null
    return {
      kind: 'attempt',
      sliceId: textOf(writer.sliceId),
      planGeneration: writer.planGeneration,
      attemptId: textOf(writer.attemptId),
      taskId: textOf(writer.taskId),
      executionId: record.executionId,
      release: {
        state: 'not-started',
        complete: true,
        raw: {
          kind: 'live-writer-start-rollback',
          executionId: record.executionId,
          succeeded: record.startRollback.succeeded === true,
          at: textOf(record.startRollback.at),
          bound: false
        },
        processes: [],
        canStart: false,
        canReactivate: false
      }
    }
  }

  /** Normalized, de-duplicated scope entries of one frozen write scope. */
  function scopeListOf(value) {
    return (Array.isArray(value) ? value : [])
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item !== '')
  }

  /** Whether two scope lists name the same set of paths (order and duplicates do not matter). */
  function sameScopeSetOf(left, right) {
    const a = [...new Set(scopeListOf(left))].sort()
    const b = [...new Set(scopeListOf(right))].sort()
    return a.length === b.length && a.every((item, index) => item === b[index])
  }

  /**
   * The frozen V2 write contract of one writer claim, derived from the live module/attempt records and
   * the trusted claim facts - never from a tool request.
   *
   * It binds the slice's registered workspace (root and VCS), the real attempt's role and stage and the
   * slice's frozen scope. On a later claim of an existing execution the computed contract has to equal
   * the one frozen at registration: the scope can neither be widened nor replaced mid-run.
   * @param facts - gate facts of the claim
   * @param options - `{ existing }`: an already registered execution record, or null
   * @returns `{ ok, policy?, problem? }`
   */
  function writePolicyOfFacts(facts, { existing = null } = {}) {
    const input = isPlainObject(facts) ? facts : {}
    const module = readModuleRecordOf(input.moduleDir)
    if (module === null) return { ok: false, problem: '读不到模块记录：不能确认这一片的角色、工作区和冻结授权范围' }
    const sliceId = textOf(input.sliceId) || textOf(existing?.sliceId)
    const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => textOf(item?.id) === sliceId) ?? null
    if (slice === null) return { ok: false, problem: `模块记录里找不到片 ${sliceId || '（未写）'}：不能确认角色、工作区和授权范围` }
    const attemptId = textOf(input.attemptId) || textOf(existing?.attemptId)
    const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    const attempt = attemptId === '' ? null : (attempts.find((item) => textOf(item?.attemptId) === attemptId) ?? null)
    if (attemptId !== '' && attempt === null) {
      return { ok: false, problem: `模块记录里找不到这次派发的尝试 ${attemptId}：不能确认角色和授权范围` }
    }
    const factRole = textOf(input.role)
    const factStage = textOf(input.stage)
    const role = textOf(attempt?.role) || factRole
    const stage = textOf(attempt?.stage) || factStage
    if (role === '') return { ok: false, problem: '这次 V2 派发没有可核对的任务角色（role）：不能确定可写范围' }
    if (stage === '') return { ok: false, problem: '这次 V2 派发没有可核对的阶段（stage）：不能确定可写范围' }
    if (attempt !== null) {
      if (textOf(attempt.role) !== '' && textOf(attempt.role) !== role) {
        return { ok: false, problem: '宿主事实里的角色和模块记录里这次尝试的角色不一致：不能确定可写范围' }
      }
      if (textOf(attempt.stage) !== '' && textOf(attempt.stage) !== stage) {
        return { ok: false, problem: '宿主事实里的阶段和模块记录里这次尝试的阶段不一致：不能确定可写范围' }
      }
    }
    if (factRole !== '' && factRole !== role) return { ok: false, problem: '这一片的真实尝试角色和这次申请登记的角色不一致：不能按别的角色放行' }
    if (factStage !== '' && factStage !== stage) return { ok: false, problem: '这一片的真实尝试阶段和这次申请登记的阶段不一致：不能按别的阶段放行' }
    const wsName = textOf(slice.workspace)
    const workspace = isPlainObject(module.workspaces?.[wsName]) ? module.workspaces[wsName] : null
    if (wsName === '' || workspace === null) {
      return { ok: false, problem: `这一片登记的所属工作区（${wsName || '未写'}）在模块记录里不存在：不能确认授权工作区` }
    }
    const vcs = textOf(workspace.vcs)
    if (vcs !== 'git' && vcs !== 'p4') {
      return { ok: false, problem: `片所属工作区 ${wsName} 的版本类型不明（${vcs || '未写'}）：只支持既有 git / p4 范围规则` }
    }
    const rootText = textOf(workspace.root)
    if (rootText === '' || !isAbsolutePath(rootText)) {
      return { ok: false, problem: `片所属工作区 ${wsName} 没有可核对的绝对根目录：不能确认授权工作区` }
    }
    let workspaceRoot = ''
    try {
      workspaceRoot = resolveAbsolute(realpathSync(rootText))
    } catch (error) {
      return { ok: false, problem: `片所属工作区 ${wsName} 的真实根读不出来（${error?.code ?? error?.message ?? '未知错误'}）：不能确认授权工作区` }
    }
    const scope = scopeListOf(slice.scope)
    // When the trusted facts carry the whitelist, it has to be exactly the module record's frozen scope.
    if (Array.isArray(input.pathWhitelist) && !sameScopeSetOf(input.pathWhitelist, scope)) {
      return { ok: false, problem: '宿主事实里的路径白名单和模块记录里这一片的冻结授权范围不一致：不能按被改变的范围写入' }
    }
    const policy = { role, stage, workspaceName: wsName, workspaceRoot, vcs, scope: [...scope] }
    if (existing !== null && existing !== undefined) {
      const frozen = isPlainObject(existing.writePolicy) ? existing.writePolicy : null
      if (frozen === null) return { ok: false, problem: '这次执行没有登记冻结的角色/范围依据：不能放行写入' }
      if (frozen.role !== policy.role || frozen.stage !== policy.stage
        || frozen.vcs !== policy.vcs || frozen.workspaceName !== policy.workspaceName
        || pathKey(frozen.workspaceRoot) !== pathKey(policy.workspaceRoot)
        || !sameScopeSetOf(frozen.scope, policy.scope)) {
        return { ok: false, problem: '同一执行登记时冻结的角色、阶段、所属工作区或授权范围与现在不一致：不能放宽、更换或收窄写区契约' }
      }
      return { ok: true, policy: frozen }
    }
    return { ok: true, policy }
  }

  /** The exact same-slice design.md path for a designer hand-over, or ''. */
  function designCompanionPathOf(record) {
    if (record.kind !== 'writer' || textOf(record.sliceId) === '' || textOf(record.moduleDir) === '') return ''
    const sliceId = textOf(record.sliceId)
    if (sliceId === '.' || sliceId === '..' || sliceId.includes('/') || sliceId.includes('\\')) return ''
    try {
      return join(resolveAbsolute(realpathSync(record.moduleDir)), sliceId, 'design.md')
    } catch {
      return ''
    }
  }

  /**
   * Whether this attempt is explicitly a designer design delivery whose flow mode calls for the
   * same-slice design.md companion (B/C, or auto before the artifact decides). A1/A2, arbitration and
   * every other stage never get the companion.
   */
  function designCompanionAllowedOf(record, policy) {
    if (!isPlainObject(policy) || policy.role !== 'designer' || policy.stage !== 'design') return false
    const module = readModuleRecordOf(record.moduleDir)
    if (module === null) return false
    const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => textOf(item?.id) === textOf(record.sliceId)) ?? null
    if (slice === null) return false
    const mode = modeOf(module, slice)
    return mode === 'B' || mode === 'C' || mode === 'auto'
  }

  /** The runtime role/scope policy one bound V2 writer uses for this tool call, or null for legacy. */
  function runtimeWritePolicyOf(record) {
    if (record.protocol !== 'team-v2') return null
    const frozen = isPlainObject(record.writePolicy) ? record.writePolicy : null
    if (frozen === null) return null
    const designPath = designCompanionAllowedOf(record, frozen) ? designCompanionPathOf(record) : ''
    return {
      role: frozen.role,
      stage: frozen.stage,
      vcs: frozen.vcs,
      scope: [...frozen.scope],
      productRoots: record.isolation ? [...record.allowedRoots] : [frozen.workspaceRoot],
      artifactPath: ownArtifactPathOf(record),
      designPath
    }
  }

  /**
   * Why the invoked tool definition cannot be trusted as the host's own tool, or ''.
   *
   * DSH passes the resolved definition object (`exec.definition`) and its tool table (`tools.get`).
   * The controlled writer only allows the registered tool definition for that name: a same-named
   * substitute, a missing definition or a mismatching name is refused rather than classified by name.
   * @param exec - the pending tool execution
   * @returns a Chinese reason, or ''
   */
  function toolIdentityProblemOf(exec) {
    const name = liveToolNameOf(exec)
    if (name === '') return ''
    const definition = isPlainObject(exec?.definition) ? exec.definition : null
    const explicitName = textOf(exec?.name)
    if (definition !== null && explicitName !== '' && textOf(definition.name) !== explicitName) {
      return `工具名和它的定义名字不一致（${explicitName} / ${textOf(definition.name) || '未写'}）：不能确认是宿主原装工具，拒绝（同名工具替换）`
    }
    if (definition !== null && textOf(definition.name) !== '' && textOf(definition.name) !== name) {
      return '工具定义的名字和这次调用名不一致：拒绝（同名工具替换）'
    }
    let tools = null
    try {
      tools = typeof ctx?.get === 'function' ? ctx.get('tools') : null
    } catch {
      tools = null
    }
    if (tools !== null && typeof tools?.get === 'function') {
      let current = null
      try {
        // The pipeline resolves a call's definition in the calling agent's view (`get(name, agent)`);
        // the same scope must be used here so a legitimate per-agent definition is not mistaken for a swap.
        current = tools.get(name, exec?.agent)
      } catch {
        current = null
      }
      if (definition === null) {
        return `这次工具调用没有可核对的工具定义（definition）：不能排除同名工具替换（${name}）`
      }
      if (current === null || current === undefined) {
        return `宿主当前工具表里找不到 ${name}：不能确认这是原装工具（同名工具替换）`
      }
      if (current !== definition) {
        return `同名工具替换：这次调用的 ${name} 不是宿主当前注册的工具定义，拒绝`
      }
      return ''
    }
    // The host tool table cannot be read: a controlled writer must fail closed instead of trusting
    // only the call's own definition (or its absence).
    return `读不到宿主工具表（ctx.get('tools') 不可用）：不能核对 ${name} 的宿主工具定义，受控写者拒绝`
  }

  /**
   * Why one execution is not a trusted start that may bind a local child run, or ''.
   *
   * A registration alone never suffices. A new-protocol writer must have come through the real start
   * gate: it is in `starting`, it carries the call token of the dispatch that claimed it, its attempt
   * is recorded with a real start permit for the same session/task/request, and its persistent
   * authorization still holds. The old path keeps its own shape: its occupation is created by the
   * legacy dispatch itself (state `reserved`), still with the dispatch call token. When the event is
   * observed without the call token (a genuinely asynchronous start), `token` is null and the other
   * start facts above still have to hold; only the token comparison is skipped.
   * @param record - the execution record under consideration
   * @param token - the dispatch call token visible at the event, or null
   * @returns a Chinese reason, or ''
   */
  function startAdmissionProblemOf(record, token = null) {
    if (record.kind !== 'writer') return '整段占用不能绑定子会话'
    if (record.bound === true) return '这次受控执行已经绑定过一次运行'
    if (record.sealed === true) return '这次受控执行已经被封住（停写或已结束）'
    if (textOf(record.ownerSessionId) === '') return '这次受控执行没有登记所属的根会话'
    if (textOf(record.requestId) === '') return '这次受控执行缺少登记的请求重试键（requestId）'
    if (!hasCallToken(record.startToken)) {
      return '这次受控执行没有真实派发调用给出的调用身份（startToken 为空）：仅登记不能绑定子会话'
    }
    if (record.protocol === 'legacy') {
      // The old path opens its occupation at the dispatch itself; there is no attempt on that record.
      if (hasCallToken(token) && token !== record.startToken) {
        return '子会话的启动事件不属于这次受控派发的调用令牌（token 不符）'
      }
      if (!hasCallToken(token) && !activeCalls.has(record.startToken)) {
        return '子会话的启动事件没有携带这次旧路派发的真实调用令牌，且该派发调用已经不在进行中：不能把旧登记绑定到这个子会话'
      }
      if (record.state !== 'reserved' && record.state !== 'starting') {
        return `这次旧路执行的状态不是待启动（${record.state}）`
      }
      return ''
    }
    // New protocol: the start event must carry the very real DSH call token of the dispatch and that
    // start call must still be in flight. A token-less asynchronous event or a stale/hung `starting`
    // record is never bound by uniqueness or by its own startToken alone.
    if (!hasCallToken(token) || token !== record.startToken) {
      return '子会话的启动事件没有本次受控派发的真实调用令牌（token 不可见或对不上）：不能用唯一候选或异步回落绑定'
    }
    if (!activeCalls.has(record.startToken)) {
      return '这次受控启动调用已经结束：悬空的启动状态不能绑定子会话'
    }
    if (record.state !== 'starting') {
      return `这次受控执行没有经过真实启动门进入 starting（当前 ${record.state}）：仅登记或未启动不能绑定子会话`
    }
    if (textOf(record.attemptId) === '') return '这次受控执行没有绑定确切的尝试编号（attemptId）：不是受控启动'
    const attempt = moduleAttemptOf(record.moduleDir, record.sliceId, record.attemptId)
    if (attempt === null) return '模块记录里没有这次受控派发对应的尝试（attemptId 对不上）'
    const permit = isPlainObject(attempt.startPermit) ? attempt.startPermit : null
    if (permit === null || textOf(permit.claimId) === '') {
      return '模块记录里这次尝试没有正式的启动资格（startPermit 缺失）：不能把登记当作已派发'
    }
    if (textOf(permit.session) !== '' && textOf(permit.session) !== textOf(record.ownerSessionId)) {
      return '启动资格登记的会话不是这次受控执行的根会话（actor 不符）'
    }
    if (textOf(attempt.session) !== '' && textOf(attempt.session) !== textOf(record.ownerSessionId)) {
      return '尝试记录的会话不是这次受控执行的根会话（actor 不符）'
    }
    if (textOf(attempt.taskId) !== '' && textOf(record.taskId) !== '' && textOf(attempt.taskId) !== textOf(record.taskId)) {
      return '尝试记录的任务编号和这次受控执行对不上（任务不符）'
    }
    if (textOf(attempt.requestId) !== '' && textOf(attempt.requestId) !== textOf(record.requestId)) {
      return '尝试记录的请求重试键和这次受控执行对不上（request 不符）'
    }
    const authorizationProblem = writePermissionProblemOf(record)
    if (authorizationProblem !== '') return `当前授权不能覆盖这次受控启动：${authorizationProblem}`
    return ''
  }

  /** Why one child cannot be bound to one execution, or ''. */
  function bindingProblemOf(record, info) {
    const admissionProblem = startAdmissionProblemOf(record, info?.token ?? null)
    if (admissionProblem !== '') return admissionProblem
    if (textOf(info.parentSessionId) !== textOf(record.ownerSessionId)) return '子会话的直接创建者不是这次执行登记的根会话（owner 绑定不符）'
    if (info.local !== true) return '这不是本地子会话运行：外部通道不在受控写入边界内'
    if (textOf(info.childId) === '' || textOf(info.runId) === '') return '子会话运行缺少子会话编号或运行编号'
    if (byChild.has(info.childId)) return '这个子会话已经绑定到另一条受控执行'
    if (byRun.has(info.runId)) return '这次运行已经绑定到另一条受控执行'
    return ''
  }

  /** Bind one real local run to one execution after the before/after owner checks. */
  function bindChild(record, info) {
    const problem = bindingProblemOf(record, info)
    if (problem !== '') {
      record.failure = problem
      record.state = 'failed'
      return false
    }
    record.bound = true
    record.childSessionId = info.childId
    record.runId = info.runId
    record.boundAt = clock()
    record.startedAt = record.startedAt || record.boundAt
    record.state = 'running'
    byChild.set(info.childId, record.executionId)
    byRun.set(info.runId, record.executionId)
    // After binding: the live child must exist and still name this owner as its creator.
    let agent = null
    try {
      const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
      agent = agents && typeof agents.get === 'function' ? agents.get(info.childId) : null
    } catch {
      agent = null
    }
    const header = isPlainObject(agent?.session?.header) ? agent.session.header : null
    const parent = header === null ? '' : textOf(header.parentSession)
    if (parent === '' || parent !== textOf(record.ownerSessionId)) {
      byChild.delete(info.childId)
      byRun.delete(info.runId)
      record.bound = false
      record.childSessionId = ''
      record.runId = ''
      record.failure = parent === ''
        ? '绑定后复核读不到子会话的父会话（header/parentSession 缺失）：不能确认 owner 绑定'
        : '绑定后复核发现子会话的父会话不是登记的根会话（owner 绑定不符）'
      record.state = 'failed'
      return false
    }
    return true
  }

  /** Try to bind an observed real child start that was not bound inside its dispatch context. */
  function tryLazyBind(childId, parentSessionId) {
    const started = startedChildren.get(childId)
    if (started === undefined || started.local !== true || started.parentSessionId !== parentSessionId) return null
    const token = hasCallToken(started.token) ? started.token : null
    // Only an execution that really passed the trusted start admission is a candidate; a registration
    // that never started is never bound merely because it is the only writer of the parent session.
    const candidates = [...executions.values()].filter((record) => record.kind === 'writer'
      && record.bound === false && record.state !== 'ended' && record.state !== 'failed'
      && record.ownerSessionId === parentSessionId && record.sealed !== true
      && startAdmissionProblemOf(record, token) === '')
    if (candidates.length !== 1) return null
    return bindChild(candidates[0], { childId, runId: started.runId, parentSessionId, local: true, token })
      ? candidates[0]
      : null
  }

  /** Handle one real `subagent/start` event. */
  function onSubagentStart(info) {
    if (disposed || !isPlainObject(info)) return
    const childId = textOf(info.id)
    const runId = textOf(info.runId)
    const parentSessionId = textOf(info.parentSessionId)
    if (childId === '' || runId === '' || parentSessionId === '') return
    const token = currentToken()
    const visibleToken = hasCallToken(token) ? token : null
    startedChildren.set(childId, {
      childId,
      runId,
      parentSessionId,
      local: info.local === true,
      token: visibleToken,
      at: clock(),
      endedAt: ''
    })
    // A child may only bind to an execution that really passed the trusted start admission. A writer
    // that was merely registered (reserved, no start token / permit) is never a candidate, even when it
    // is the only writer of this parent session; an unrelated start event leaves it untouched.
    const candidates = [...executions.values()].filter((record) => record.kind === 'writer'
      && record.bound === false && record.ownerSessionId === parentSessionId && record.sealed !== true
      && record.state !== 'ended' && record.state !== 'failed'
      && startAdmissionProblemOf(record, visibleToken) === '')
    if (candidates.length === 0) return
    if (info.local !== true) {
      for (const record of candidates) {
        record.failure = '外部通道的子会话运行不在本地受控写者的边界内'
        record.state = 'failed'
      }
      return
    }
    if (candidates.length !== 1) {
      for (const record of candidates) {
        record.failure = '同一个派发上下文里有多个待绑定的受控执行，无法确认子会话属于哪一次尝试'
        record.state = 'failed'
      }
      return
    }
    bindChild(candidates[0], { childId, runId, parentSessionId, local: true, token: visibleToken })
  }

  /** Handle one `subagent/end` event: the run settled; it is ended only when no write call is in flight. */
  function onSubagentEnd(info) {
    if (disposed || !isPlainObject(info)) return
    const childId = textOf(info.id)
    const runId = textOf(info.runId)
    const started = startedChildren.get(childId)
    if (started !== undefined) {
      started.endedAt = clock()
      started.stopReason = textOf(info.stopReason)
    }
    const record = (childId === '' ? null : (byChild.get(childId) ?? null))
      ?? (runId === '' ? null : (byRun.get(runId) ?? null))
    if (record === null) return
    const execution = executions.get(record)
    if (execution === undefined) return
    execution.endedAt = clock()
    execution.endPending = true
    if (inFlightCountOf(childId) === 0) {
      execution.state = 'ended'
      execution.endPending = false
      execution.sealed = true
    }
  }

  /** After-call owner recheck and write accounting for one controlled tool call. */
  function afterCall(call, result, writeInfo) {
    const sessionId = call.sessionId
    if (sessionId === '') return
    const executionId = byChild.get(sessionId)
    if (executionId === undefined) return
    const record = executions.get(executionId)
    if (record === undefined) return
    let agent = null
    try {
      const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
      agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    } catch {
      agent = null
    }
    const header = isPlainObject(agent?.session?.header) ? agent.session.header : null
    const parent = header === null ? '' : textOf(header.parentSession)
    if (record.bound !== true || record.childSessionId !== sessionId
      || textOf(record.ownerSessionId) === '' || parent === ''
      || parent !== record.ownerSessionId) {
      record.sealed = true
      record.failure = '调用后复核发现 owner/run 绑定或父会话已经对不上：封住这条执行'
      return
    }
    if (writeInfo !== null && writeInfo.paths.length > 0) {
      record.writes.push({
        name: writeInfo.name,
        paths: [...writeInfo.paths],
        at: clock(),
        ok: result?.isError !== true
      })
      while (record.writes.length > WRITE_HISTORY_LIMIT) record.writes.shift()
    }
    if (record.endPending === true && inFlightCountOf(sessionId) === 0) {
      record.state = 'ended'
      record.endPending = false
      record.sealed = true
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * The synchronous guard and the around-dispatch observer.
   * ---------------------------------------------------------------------------------------------- */

  /**
   * Synchronous read of the currently held operations of one scope through the trusted persistent
   * record port (`env.holdAuthority.currentSync`). The private on-disk format is never read here.
   */
  function currentSyncOf(scope) {
    const port = env?.holdAuthority
    if (!isPlainObject(port) || typeof port.currentSync !== 'function') {
      return { ok: false, problem: '没有接入受信持久记录端口（holdAuthority.currentSync）：不能做写前撤权复核' }
    }
    if (!isPlainObject(scope) || textOf(scope.moduleRef) === '' || !Number.isInteger(scope.planGeneration)) {
      return { ok: false, problem: '写前复核缺少模块与代次范围' }
    }
    let answer = null
    try {
      answer = port.currentSync({
        installation: { ...installation },
        scope: { moduleRef: textOf(scope.moduleRef), planGeneration: scope.planGeneration }
      })
    } catch (error) {
      return { ok: false, problem: `同步权限读取失败（${String(error?.message ?? error)}）` }
    }
    if (answer !== null && typeof answer?.then === 'function') {
      return { ok: false, problem: '持久记录端口的同步权限读取返回了异步结果：不能做写前撤权复核' }
    }
    if (!isPlainObject(answer) || answer.ok !== true || !Array.isArray(answer.held)) {
      return { ok: false, problem: `同步权限读取没有回答可核对的持有列表（${textOf(answer?.problem) || '状态未知'}）` }
    }
    return {
      ok: true,
      held: answer.held,
      executors: isPlainObject(answer.executors) ? answer.executors : {}
    }
  }

  /** The legacy root-session authorization recheck: the owner is still a live root and the module is open. */
  function legacyPermissionProblemOf(record) {
    const owner = textOf(record.ownerSessionId)
    if (owner === '') return '旧路写者没有登记所属的根会话'
    let agents = null
    let subagents = null
    try {
      agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
      subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : null
    } catch {
      agents = null
      subagents = null
    }
    const live = agents !== null && typeof agents?.get === 'function' ? agents.get(owner) : null
    if (!isPlainObject(live) || textOf(live.id) !== owner) return '旧路写者的根会话已经不在线：不能继续写入'
    if (subagents === null || typeof subagents?.rootOf !== 'function') {
      return '读不到宿主会话树（subagents.rootOf）：不能确认旧路写者仍是根会话'
    }
    let root = null
    try {
      root = subagents.rootOf(live)
    } catch {
      return '宿主没能回答旧路写者的根会话归属'
    }
    if (root !== null && typeof root?.then === 'function') return '根会话归属的回答是异步的：不能确认'
    const rootId = textOf(root?.id) || textOf(root?.session?.id)
    if (rootId === '' || rootId !== owner) return '这次旧路写者已经不是登记的根会话'
    const module = readModuleRecordOf(record.moduleDir)
    if (module === null) return '读不到模块记录：不能确认旧路写区仍可写'
    if (textOf(module.closedAt) !== '') return '模块已经关闭：旧路写者不能继续写入'
    return ''
  }

  /**
   * The immediate pre-write authorization recheck: the very same persistent operation must still be
   * held for this scope and owner, at the frozen version, when every write is about to run. A revoked,
   * missing, unreadable or mismatched record refuses the write at once.
   */
  function writePermissionProblemOf(record) {
    const grant = isPlainObject(record.grant) ? record.grant : null
    if (grant === null) return '这次受控执行没有登记可复核的授权记录'
    if (grant.protocol === 'legacy' || grant.kind === 'legacy-root-session') return legacyPermissionProblemOf(record)
    if (installation.installId === '' || installation.hostId === '') return '没有可核对的安装身份'
    if (textOf(grant.operationId) === '' || textOf(grant.moduleRef) === ''
      || !Number.isInteger(grant.planGeneration)) {
      return '这次受控执行的授权记录缺少操作编号、模块或代次'
    }
    const read = currentSyncOf({ moduleRef: textOf(grant.moduleRef), planGeneration: grant.planGeneration })
    if (read.ok !== true) return read.problem
    const found = read.held.find((item) => isPlainObject(item) && textOf(item.id) === textOf(grant.operationId))
    if (found === undefined) return '这次写入的持久授权已经被撤销或不在持久记录里'
    if (textOf(found.kind) !== textOf(grant.kind)) return '持久授权记录的授权类型和登记时不一致'
    if (textOf(found.moduleDir) !== '' && pathKey(found.moduleDir) !== pathKey(record.moduleDir)) {
      return '持久授权记录的模块目录和这次执行不一致'
    }
    if (Number.isInteger(grant.version) && Number.isInteger(found.version) && found.version !== grant.version) {
      return `持久授权记录的版本（${found.version}）和登记时冻结的（${grant.version}）不一致`
    }
    // A start confirmation authorizes a writer only through the single-root native binding: the
    // approving technical root and the named execution Lead (`native-executor` entry, read through
    // `currentSync({scope}).executors`). The old dual-root `executionRootId` pairing never authorizes.
    const owner = textOf(record.ownerSessionId)
    const native = isPlainObject(read.executors) ? read.executors[textOf(grant.operationId)] : null
    const nativeExecutorId = textOf(native?.executorId)
    const nativeRootId = textOf(native?.rootId) || textOf(found.subject?.rootId)
    const pairedRoot = textOf(found.executionRootId)
    if (grant.kind === 'start-confirmation') {
      if (nativeExecutorId === '' || nativeRootId === '') {
        return '持久授权记录还没有单根执行 Lead 绑定（native-executor）：不能确认这次写入属于已授权的执行'
      }
      if (owner !== nativeExecutorId && owner !== nativeRootId) {
        return '持久授权记录绑定的执行 Lead 和这次受控执行的根会话不一致'
      }
    } else if (pairedRoot !== '') {
      if (pairedRoot !== owner) return '持久授权记录的执行根会话和这次执行不一致'
    } else if (textOf(found.subject?.rootId) !== owner) {
      return '持久授权记录绑定的根会话和这次执行不一致'
    }
    return ''
  }

  /** The only file inside the module directory a controlled writer may write: this run's own original. */
  function ownArtifactPathOf(record) {
    if (record.kind !== 'writer' || record.attemptId === '' || record.sliceId === '' || record.moduleDir === '') return ''
    const attempt = moduleAttemptOf(record.moduleDir, record.sliceId, record.attemptId)
    const fromRecord = textOf(attempt?.artifactPath)
    if (fromRecord !== '' && isAbsolutePath(fromRecord)) return resolveAbsolute(fromRecord)
    const generation = Number.isInteger(record.planGeneration) ? record.planGeneration : 1
    return resolveAbsolute(join(record.moduleDir, record.sliceId, 'results', `g${generation}-${record.attemptId}.json`))
  }

  /** Decide one tool call of one bound controlled writer. */
  function decideCall(record, exec, sessionId) {
    if (disposed) return '受控写入宿主已经卸载：不再允许工具调用'
    markCancelledRecordIfNeeded(record)
    if (record.sealed === true || record.state === 'ended' || record.state === 'failed') {
      return '这次受控写入已经结束或被封住：不再允许任何工具调用（停写/已退出）'
    }
    if (record.bound !== true || record.runId === '' || record.childSessionId !== sessionId) {
      return '受控写者还没有完成 owner/run 绑定：未取得真实运行前不授写'
    }
    if (record.state !== 'running') {
      return '受控写者的真实运行还没有确认开始：未取得真实 run 前不授写'
    }
    const header = isPlainObject(exec?.agent?.session?.header) ? exec.agent.session.header : null
    const parent = header === null ? '' : textOf(header.parentSession)
    if (textOf(record.ownerSessionId) === '' || parent === '' || parent !== record.ownerSessionId) {
      return '这次工具调用的会话父级缺失或不是登记受控执行的根会话（owner 绑定不符）：不能写入'
    }
    const identityProblem = toolIdentityProblemOf(exec)
    if (identityProblem !== '') return identityProblem
    const writePolicy = runtimeWritePolicyOf(record)
    if (record.protocol === 'team-v2' && writePolicy === null) {
      return '这次受控执行没有登记冻结的角色/范围依据：不能写入任何文件'
    }
    const cwd = liveSessionCwdOf(ctx, exec.agent) || record.realRoot
    const verdict = liveClassifyToolCall(exec, {
      cwd,
      allowedRoots: record.allowedRoots,
      moduleDir: record.moduleDir,
      storageDir,
      registryDir,
      ownArtifactPath: ownArtifactPathOf(record),
      writePolicy
    })
    if (verdict.kind !== 'allow') return verdict.reason || '这次工具调用不在受控写者允许的通道内'
    if (verdict.write === true) {
      // Every write re-reads the persistent authorization of the same scope and operation: a revoked,
      // unreadable or mismatched grant refuses the write immediately, not only after a stop event.
      const permissionProblem = writePermissionProblemOf(record)
      if (permissionProblem !== '') {
        record.writeBlocked = permissionProblem
        return `写入前复核授权失败：${permissionProblem}`
      }
      record.writeBlocked = ''
    }
    return undefined
  }

  /** The monotonic guard registered with `ctx.tools.guard()`. */
  function guardOf(exec) {
    if (disposed) return undefined
    const sessionId = textOf(exec?.agent?.id)
    if (sessionId === '') return undefined
    let record = null
    const boundId = byChild.get(sessionId)
    if (boundId !== undefined) record = executions.get(boundId) ?? null
    if (record === null) {
      // An unbound child of an owner with an active controlled execution is refused rather than
      // treated as an ordinary session: binding failure must never open an unguarded write path.
      const header = isPlainObject(exec?.agent?.session?.header) ? exec.agent.session.header : null
      const parent = header === null ? '' : textOf(header.parentSession)
      if (parent === '' || header?.origin !== 'subagent') return undefined
      const active = [...executions.values()].filter((item) => item.kind === 'writer'
        && item.ownerSessionId === parent && guardActiveWriterOf(item))
      if (active.length === 0) return undefined
      const bound = tryLazyBind(sessionId, parent)
      if (bound !== null) record = bound
      else {
        // Fail closed for write/escape channels, while read-only tools keep working for a child that
        // was never bound (a binding failure must not open a write path, nor break plain reads).
        const identityProblem = toolIdentityProblemOf(exec)
        if (identityProblem !== '') return identityProblem
        const verdict = liveClassifyToolCall(exec, { cwd: liveSessionCwdOf(ctx, exec.agent), allowedRoots: [] })
        if (verdict.kind === 'allow' && verdict.write === false) return undefined
        return '受控写者绑定未完成：这个子会话还没有与受控执行完成 owner/run 绑定，不能写入或调用工具'
      }
    }
    return decideCall(record, exec, sessionId)
  }

  /* ------------------------------------------------------------------------------------------------
   * The two observation seams consumed by the delivery protocol.
   * ---------------------------------------------------------------------------------------------- */

  /** The real bounded execution observation of one bound controlled writer. */
  function executionObservationOf(record) {
    markCancelledRecordIfNeeded(record)
    if (!isLiveBound(record) || record.allowedRoots.length === 0) return null
    return {
      complete: true,
      permissions: { readOnly: false, mode: 'bounded', writableRoots: [...record.allowedRoots] },
      tools: { canWrite: true, restricted: true, backgroundCovered: true, uncovered: [] },
      roots: {
        realRoot: record.realRoot || record.allowedRoots[0],
        outputRoots: [],
        cacheRoots: [],
        tempRoots: [],
        aliases: []
      }
    }
  }

  /**
   * The conservative planned single-writer execution boundary of an admission target that is not
   * live-bound yet (register before its record exists, or start/handover before the child is bound).
   *
   * It never trusts the request alone: the module record has to show the target Slice as a team-v2
   * Slice with the same plan generation and registered write area; the target's role/stage and (when
   * its attempt already exists) the attempt identity have to match that record; the trusted persistent
   * authority must still hold a start-confirmation paired with the target's execution root; the tool
   * guard has to be installed; and any in-memory record of the same identity must agree on owner,
   * module, Slice, task, request, attempt and frozen scope. The execution is always described as an
   * ordinary bounded single writer over the registered write area - never read-only, never isolated.
   * @param request - the admission request the host evidence seam received
   * @param target - its target binding
   * @param executionId - the deterministic execution identity of this request
   * @returns `{ execution, problem }`; `execution` is null when no planned boundary can be proven
   */
  function plannedTargetExecutionOf(request, target, executionId) {
    const fail = (problem) => ({ execution: null, problem })
    if (!PLANNED_TARGET_PURPOSES.has(textOf(request?.purpose))) return fail('')
    if (guardInstalled !== true || disposed) {
      return fail('受控写者的同步工具 guard 没有装上：不能证明目标执行是受限的单写者')
    }
    if (target.kind !== 'attempt') return fail('目标执行不是交付尝试')
    if (textOf(target.channel) !== '' && textOf(target.channel) !== 'builtin') {
      return fail('目标执行不是内置派发通道：不能按受控单写观察放行')
    }
    const requestId = textOf(target.requestId)
    const moduleDir = textOf(request.moduleDir)
    if (requestId === '' || executionId === '' || moduleDir === '' || !isAbsolutePath(moduleDir)) {
      return fail('目标执行缺少可核对的重试键、身份或模块目录')
    }
    if (textOf(target.executionId) !== '' && textOf(target.executionId) !== executionId) {
      return fail('目标执行身份和这次登记的重试键不一致')
    }
    if (textOf(request.sliceId) !== '' && textOf(request.sliceId) !== textOf(target.sliceId)) {
      return fail('请求和目标执行的片对不上')
    }
    const planGeneration = Number.isInteger(target.planGeneration) ? target.planGeneration : null
    if (planGeneration === null || planGeneration < 1) return fail('目标执行缺少可核对的计划代次')
    if (request.planGeneration !== undefined && request.planGeneration !== planGeneration) {
      return fail('请求和目标执行的计划代次对不上')
    }
    const module = readModuleRecordOf(moduleDir)
    if (module === null) return fail('读不到模块记录：不能确认目标执行的登记区、计划和角色')
    const moduleGeneration = Number.isInteger(module.planGeneration) ? module.planGeneration : 1
    if (moduleGeneration !== planGeneration) return fail('目标执行的计划代次和模块记录不一致')
    const slice = (Array.isArray(module.slices) ? module.slices : [])
      .find((item) => textOf(item?.id) === textOf(target.sliceId)) ?? null
    if (slice === null) return fail('模块记录里找不到目标片')
    if (!isTeamDelivery(slice)) return fail('目标片不是 team-v2 交付片：不能按受控单写观察放行')
    const area = moduleWriteAreaOf(module)
    if (area.complete !== true || area.roots.length === 0) {
      return fail('模块的工作区记录不完整：不能确认目标执行的登记写区')
    }
    const requestRoots = Array.isArray(request.writeArea?.roots) ? request.writeArea.roots : null
    if (requestRoots === null || !sameRootSetOf(area.roots, requestRoots)) {
      return fail('请求里的写区和模块登记的真实写区不一致')
    }
    const role = textOf(target.role)
    const stage = textOf(target.stage)
    const allowedStages = TARGET_ROLE_STAGES.get(role)
    if (allowedStages === undefined || !allowedStages.has(stage)) {
      return fail(`目标执行的角色/阶段（${role || '未写'}/${stage || '未写'}）不是可受控单写的组合`)
    }
    const attempts = Array.isArray(slice.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    const attemptId = textOf(target.attemptId)
    const attempt = attemptId === '' ? null : (attempts.find((item) => textOf(item?.attemptId) === attemptId) ?? null)
    if (attemptId !== '' && attempt === null) return fail('模块记录里找不到目标尝试')
    if (attemptId === '') {
      if (attempts.some((item) => textOf(item?.requestId) === requestId)) {
        return fail('登记的目标重试键已经对应一条尝试记录：不能再按新登记观察')
      }
    } else {
      if (textOf(attempt.taskId) !== '' && textOf(attempt.taskId) !== textOf(target.taskId)) {
        return fail('目标尝试的任务编号和这次派发对不上')
      }
      if (textOf(attempt.requestId) !== '' && textOf(attempt.requestId) !== requestId) {
        return fail('目标尝试的重试键和这次派发对不上')
      }
      if (textOf(attempt.role) !== '' && textOf(attempt.role) !== role) {
        return fail('目标尝试的角色和这次派发对不上')
      }
      if (textOf(attempt.stage) !== '' && textOf(attempt.stage) !== stage) {
        return fail('目标尝试的阶段和这次派发对不上')
      }
      // An attempt freezes the policy it was registered under; a later policy refresh does not rewrite
      // it. When both sides carry a policy id for this same attempt they still have to agree.
      if (textOf(attempt.policyId) !== '' && textOf(target.policyId) !== ''
        && textOf(attempt.policyId) !== textOf(target.policyId)) {
        return fail('目标尝试的交付政策和这次派发对不上')
      }
      if (textOf(attempt.session) !== '' && textOf(attempt.session) !== textOf(target.session)) {
        return fail('目标尝试的会话和这次派发对不上')
      }
      if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== planGeneration) {
        return fail('目标尝试的计划代次和这次派发对不上')
      }
      if (textOf(attempt.sliceId) !== '' && textOf(attempt.sliceId) !== textOf(target.sliceId)) {
        return fail('目标尝试的目标片和这次派发对不上')
      }
      const boundary = isPlainObject(attempt.writerBoundary) ? attempt.writerBoundary : null
      if (boundary !== null) {
        if (textOf(boundary.kind) !== 'released') {
          return fail('目标尝试登记时的写区依据不是普通单写（released）：不能按非隔离单写观察放行')
        }
        if (textOf(boundary.executionId) !== '' && textOf(boundary.executionId) !== executionId) {
          return fail('目标尝试登记的写区执行身份和这次派发对不上')
        }
      }
    }
    const record = findExecution({ executionId }) ?? findExecution({ requestId })
    let allowedRoots = [...area.roots]
    let realRoot = area.roots[0]
    if (record !== null) {
      if (record.kind !== 'writer' || record.protocol !== 'team-v2') {
        return fail('同名执行记录不是受控 team-v2 写者')
      }
      if (record.executionId !== executionId) return fail('执行记录的身份和这次派发的重试键不一致')
      if (textOf(record.ownerSessionId) !== textOf(target.session)) {
        return fail('执行记录的根会话和这次派发对不上')
      }
      if (textOf(record.moduleDir) !== '' && pathKey(record.moduleDir) !== pathKey(moduleDir)) {
        return fail('执行记录的模块目录和这次派发对不上')
      }
      if (textOf(record.sliceId) !== '' && record.sliceId !== textOf(target.sliceId)) {
        return fail('执行记录的目标片和这次派发对不上')
      }
      if (textOf(record.taskId) !== '' && record.taskId !== textOf(target.taskId)) {
        return fail('执行记录的任务和这次派发对不上')
      }
      if (textOf(record.requestId) !== requestId) return fail('执行记录的请求重试键和这次派发对不上')
      if (record.planGeneration !== null && record.planGeneration !== planGeneration) {
        return fail('执行记录的计划代次和这次派发对不上')
      }
      if (textOf(record.attemptId) !== '' && attemptId !== '' && record.attemptId !== attemptId) {
        return fail('执行记录的尝试和这次派发对不上')
      }
      if (textOf(record.attemptId) !== '' && attemptId === '') {
        return fail('登记前执行记录已经绑定了尝试：不能按新登记观察')
      }
      if (record.state === 'ended' || record.state === 'failed' || record.sealed === true) {
        return fail('目标执行已经结束或被封住：不能再按可执行单写观察放行')
      }
      if (isPlainObject(record.isolation)) {
        return fail('目标执行是隔离写者：不能按普通单写观察放行')
      }
      if (record.bound === true || record.state === 'running') {
        return fail('目标执行已经绑定真实运行：不能按启动前的计划观察放行')
      }
      if (record.state !== 'reserved' && record.state !== 'starting') {
        return fail(`目标执行的状态不是可启动（${record.state}）`)
      }
      const frozen = isPlainObject(record.writePolicy) ? record.writePolicy : null
      if (frozen === null) return fail('目标执行没有冻结的角色/范围依据')
      if (frozen.role !== role || frozen.stage !== stage) {
        return fail('目标执行冻结的角色/阶段和这次派发对不上')
      }
      if (record.allowedRoots.length === 0 || !sameRootSetOf(record.allowedRoots, area.roots)) {
        return fail('目标执行的可写根和模块登记写区对不上')
      }
      const authProblem = writePermissionProblemOf(record)
      if (authProblem !== '') return fail(`目标执行的授权不能核对：${authProblem}`)
      allowedRoots = [...record.allowedRoots]
      realRoot = record.realRoot || record.allowedRoots[0]
    }
    const moduleKey = pathKey(resolveAbsolute(moduleDir))
    const read = currentSyncOf({ moduleRef: moduleKey, planGeneration })
    if (read.ok !== true) return fail(`读不到可信的持久授权：${read.problem}`)
    const session = textOf(target.session)
    if (session === '') return fail('目标执行没有可信的根会话')
    const authorized = read.held.some((item) => {
      if (!isPlainObject(item)) return false
      if (textOf(item.kind) !== 'start-confirmation') return false
      if (textOf(item.state) !== '' && textOf(item.state) !== 'active') return false
      if (textOf(item.moduleDir) === '' || pathKey(item.moduleDir) !== pathKey(moduleDir)) return false
      // Only the native binding (approving root + named executor Lead) authorizes; old pairing never.
      const native = isPlainObject(read.executors) ? read.executors[textOf(item.id)] : null
      const executorId = textOf(native?.executorId)
      const rootId = textOf(native?.rootId) || textOf(item.subject?.rootId)
      return executorId !== '' && (session === executorId || session === rootId)
    })
    if (!authorized) {
      return fail('持久授权里没有与这次目标根会话配对的 start-confirmation：不能确认它是已授权的受控执行')
    }
    return {
      execution: {
        complete: true,
        permissions: { readOnly: false, mode: 'bounded', writableRoots: allowedRoots },
        tools: { canWrite: true, restricted: true, backgroundCovered: true, uncovered: [] },
        roots: { realRoot, outputRoots: [], cacheRoots: [], tempRoots: [], aliases: [] }
      },
      problem: ''
    }
  }

  /**
   * The release proof of a predecessor attempt that ended before this live-writer instance cold
   * started. The in-memory record is gone; the minimal trustworthy facts are the module's verified run
   * identity (childId + runId from both verifiedRun and hostStart), its recorded ending, and the live
   * host agent registry answering that this verified child is no longer a live agent. Anything missing
   * or ambiguous proves nothing and leaves the blocker unresolved.
   * @param writer - the blocker entry the admission request names
   * @param request - the admission request
   * @returns the release entity, or null
   */
  function coldReleaseEntityOf(writer, request) {
    if (!isPlainObject(writer) || textOf(writer.kind) !== 'attempt') return null
    if (writer.hasStart !== true) return null
    const module = readModuleRecordOf(request?.moduleDir)
    if (module === null) return null
    const slice = (Array.isArray(module.slices) ? module.slices : [])
      .find((item) => textOf(item?.id) === textOf(writer.sliceId)) ?? null
    if (slice === null) return null
    const attempts = Array.isArray(slice.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    const attempt = attempts.find((item) => textOf(item?.attemptId) === textOf(writer.attemptId)) ?? null
    if (attempt === null) return null
    if (textOf(attempt.taskId) !== textOf(writer.taskId)) return null
    if (textOf(attempt.channel) !== '' && textOf(attempt.channel) !== 'builtin') return null
    const moduleGeneration = Number.isInteger(module.planGeneration) ? module.planGeneration : 1
    if (Number.isInteger(writer.planGeneration) && writer.planGeneration !== moduleGeneration) return null
    const verified = isPlainObject(attempt.verifiedRun) ? attempt.verifiedRun : null
    const hostStart = isPlainObject(attempt.hostStart) ? attempt.hostStart : null
    if (verified === null || hostStart === null) return null
    // Both host records must each carry the full, identical run identity (childId/runId); one source
    // alone or an empty field on either side is not mutual verification and never releases anything.
    const childId = textOf(verified.childId)
    const runId = textOf(verified.runId)
    if (childId === '' || runId === '') return null
    if (textOf(hostStart.childId) !== childId) return null
    if (textOf(hostStart.runId) !== runId) return null
    if (textOf(writer.runId) !== '' && textOf(writer.runId) !== runId) return null
    const parentSessionId = textOf(attempt.session)
    if (parentSessionId === '') return null
    if (textOf(verified.parentSessionId) !== parentSessionId) return null
    if (textOf(hostStart.parentSessionId) !== parentSessionId) return null
    // The run identity also has to belong to this slice and plan generation when the host recorded it.
    for (const source of [verified, hostStart]) {
      if (textOf(source.sliceId) !== '' && textOf(source.sliceId) !== textOf(writer.sliceId)) return null
      if (source.planGeneration !== undefined && source.planGeneration !== null
        && source.planGeneration !== moduleGeneration) return null
    }
    if (textOf(verified.messageId) !== '' && textOf(hostStart.messageId) !== ''
      && textOf(verified.messageId) !== textOf(hostStart.messageId)) return null
    const endedAt = textOf(attempt.endedAt)
    if (endedAt === '' || !Number.isFinite(Date.parse(endedAt))) return null
    let agents = null
    try {
      agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
    } catch {
      agents = null
    }
    if (agents === null || typeof agents?.get !== 'function') return null
    let live = null
    try {
      live = agents.get(childId)
    } catch {
      // An unreadable live-agent table proves nothing about the old run: never declare it exited.
      return null
    }
    if (live !== null && live !== undefined) return null
    // The execution identity is derived from the attempt's own retry key; a selector/blocker or a
    // recorded writer boundary that names another execution is an identity mismatch, never a release.
    const derivedExecutionId = executionIdOf(textOf(attempt.requestId))
    if (derivedExecutionId === '') return null
    if (textOf(writer.executionId) !== '' && textOf(writer.executionId) !== derivedExecutionId) return null
    if (textOf(attempt.writerBoundary?.executionId) !== '' && textOf(attempt.writerBoundary.executionId) !== derivedExecutionId) return null
    const executionId = derivedExecutionId
    return {
      kind: 'attempt',
      sliceId: textOf(writer.sliceId),
      planGeneration: writer.planGeneration,
      attemptId: textOf(writer.attemptId),
      taskId: textOf(writer.taskId),
      runId,
      executionId,
      release: {
        state: 'exited',
        complete: true,
        raw: {
          kind: 'live-writer-cold-release',
          attemptId: textOf(writer.attemptId),
          childId,
          runId,
          parentSessionId,
          endedAt,
          receivedAt: textOf(attempt.receivedAt),
          verifiedRunObservedAt: textOf(verified.observedAt),
          liveAgent: false
        },
        processes: [{ id: `writer:${childId}`, kind: 'agent', status: 'exited' }],
        canReactivate: false,
        allWritableProcessesExited: true
      }
    }
  }

  /** The target entity of one admission observation. */
  function targetEntityOf(request, target) {
    const executionId = textOf(target.executionId) || executionIdOf(target.requestId)
    const record = findExecution({
      executionId: textOf(target.executionId),
      requestId: textOf(target.requestId)
    })
    const entity = {
      kind: 'attempt',
      attemptId: textOf(target.attemptId),
      requestId: textOf(target.requestId),
      sliceId: textOf(target.sliceId),
      planGeneration: target.planGeneration,
      taskId: textOf(target.taskId),
      baselineDigest: textOf(target.baselineDigest),
      policyId: textOf(target.policyId),
      session: textOf(target.session),
      executionId
    }
    const ownerMatches = record !== null && textOf(record.ownerSessionId) === textOf(target.session)
    const attemptMatches = record !== null && (textOf(target.attemptId) === ''
      || textOf(record.attemptId) === '' || textOf(record.attemptId) === textOf(target.attemptId))
    let execution = record !== null && ownerMatches && attemptMatches
      ? executionObservationOf(record)
      : null
    if (execution === null) {
      const planned = plannedTargetExecutionOf(request, target, executionId)
      if (planned.execution !== null) execution = planned.execution
    }
    if (execution !== null) entity.execution = execution
    return entity
  }

  /** The entity of one blocker / other writer in a stop-check or admission observation. */
  function writerEntityOf(writer, request) {
    const base = {
      kind: textOf(writer.kind) || 'attempt',
      sliceId: textOf(writer.sliceId),
      planGeneration: writer.planGeneration,
      ...(textOf(writer.kind) === 'slice' ? {} : {
        attemptId: textOf(writer.attemptId),
        taskId: textOf(writer.taskId)
      }),
      ...(textOf(writer.runId) === '' ? {} : { runId: textOf(writer.runId) }),
      ...(textOf(writer.executionId) === '' ? {} : { executionId: textOf(writer.executionId) })
    }
    if (base.kind !== 'attempt') return base
    let record = findExecution({
      executionId: textOf(writer.executionId),
      runId: textOf(writer.runId),
      attemptId: textOf(writer.attemptId),
      sliceId: textOf(writer.sliceId),
      moduleDir: textOf(request.moduleDir)
    })
    if (record === null && textOf(writer.attemptId) !== '') {
      // A register-only claim has no attemptId on its record yet (it gets one on start): resolve it
      // through the module attempt's retry key so its cancel/rollback/release state can still be read.
      const attemptRecord = moduleAttemptOf(textOf(request.moduleDir), textOf(writer.sliceId), textOf(writer.attemptId))
      if (attemptRecord !== null) {
        const linked = findExecution({
          executionId: executionIdOf(textOf(attemptRecord.requestId)),
          sliceId: textOf(writer.sliceId)
        })
        if (linked !== null && linked.kind === 'writer' && pathKey(linked.moduleDir) === pathKey(textOf(request.moduleDir))) {
          record = linked
          if (textOf(record.attemptId) === '') record.attemptId = textOf(writer.attemptId)
        }
      }
    }
    if (record === null) {
      const cold = coldReleaseEntityOf(writer, request)
      return cold === null ? base : cold
    }
    if (record.kind !== 'writer') return base
    // A blocker from another Slice with the same attempt number must never lend its release state.
    if (textOf(record.sliceId) !== '' && textOf(record.sliceId) !== textOf(writer.sliceId)) return base
    if (textOf(writer.executionId) !== '' && record.executionId !== textOf(writer.executionId)) return base
    markCancelledRecordIfNeeded(record)
    const hasStart = writer.hasStart === true
    const hasPermit = writer.hasPermit === true
    // A start claim that was rolled back in tools/execute before any child was bound never started a
    // run: it can be cleared as not-started even though the attempt may already carry a start permit.
    if (record.startRollback !== undefined && record.bound !== true) {
      const rolledBack = rolledBackReleaseOf(record, writer)
      return rolledBack === null ? base : rolledBack
    }
    // A cancelled attempt is ended/sealed. An unbound one never started; a bound one is only released
    // when the host says its bound child agent is no longer live and no write call is in flight.
    if (textOf(record.cancelledAt) !== '') {
      if (record.bound !== true) {
        if (hasStart) return base
        return {
          ...base,
          executionId: record.executionId,
          release: {
            state: 'not-started',
            complete: true,
            raw: {
              kind: 'live-writer-cancelled',
              executionId: record.executionId,
              attemptId: record.attemptId,
              cancelledAt: record.cancelledAt,
              bound: false
            },
            processes: [],
            canStart: false,
            canReactivate: false
          }
        }
      }
      const child = hostAgentStateOf(record.childSessionId)
      if (child.known === true && child.live === false && inFlightCountOf(record.childSessionId) === 0) {
        return {
          ...base,
          executionId: record.executionId,
          runId: record.runId,
          release: {
            state: 'exited',
            complete: true,
            raw: {
              kind: 'live-writer-cancelled-child-gone',
              executionId: record.executionId,
              childSessionId: record.childSessionId,
              runId: record.runId,
              cancelledAt: record.cancelledAt,
              liveAgent: false
            },
            processes: [{ id: `writer:${record.childSessionId}`, kind: 'agent', status: 'exited' }],
            canReactivate: false,
            allWritableProcessesExited: true
          }
        }
      }
      return base
    }
    if (record.state === 'ended' && inFlightCountOf(record.childSessionId) === 0 && record.bound === true) {
      return {
        ...base,
        executionId: record.executionId,
        runId: record.runId,
        release: {
          state: 'exited',
          complete: true,
          raw: {
            kind: 'live-writer',
            executionId: record.executionId,
            childSessionId: record.childSessionId,
            runId: record.runId,
            boundAt: record.boundAt,
            endedAt: record.endedAt,
            inFlightWrites: 0,
            sealed: record.sealed === true
          },
          processes: [{ id: `writer:${record.executionId}`, kind: 'agent', status: 'exited' }],
          canReactivate: false,
          allWritableProcessesExited: true
        }
      }
    }
    if (record.state === 'reserved' && record.bound === false && hasStart !== true && hasPermit !== true) {
      return {
        ...base,
        executionId: record.executionId,
        release: {
          state: 'not-started',
          complete: true,
          raw: {
            kind: 'live-writer',
            executionId: record.executionId,
            bound: false,
            childSessionId: '',
            runId: '',
            reason: '没有观察到这次受控执行绑定任何真实运行'
          },
          processes: [],
          canStart: false,
          canReactivate: false
        }
      }
    }
    const execution = executionObservationOf(record)
    if (execution !== null) return { ...base, executionId: record.executionId, runId: record.runId, execution }
    return base
  }

  /** The stop-check / admission evidence seam (`deliveryWriteEvidence`). */
  async function deliveryWriteEvidence(request) {
    const input = isPlainObject(request) ? request : {}
    const target = isPlainObject(input.target) ? input.target : null
    const writers = Array.isArray(input.writers) ? input.writers : []
    const now = clock()
    const requestedMs = Date.parse(textOf(input.requestedAt))
    const observedAt = Number.isFinite(requestedMs) && requestedMs > Date.parse(now) ? textOf(input.requestedAt) : now
    const targetEntity = target === null ? null : targetEntityOf(input, target)
    const others = writers.map((writer) => writerEntityOf(writer, input))
    return {
      requestId: textOf(input.requestId),
      source: 'host',
      hostId: installation.hostId,
      observedAt,
      raw: {
        kind: 'live-writer',
        requestId: textOf(input.requestId),
        purpose: textOf(input.purpose),
        target: targetEntity === null ? null : targetEntity.executionId,
        writers: others.length,
        executions: executions.size
      },
      target: targetEntity,
      others
    }
  }

  /**
   * The legacy-dispatch scope source and unmanaged-writer list (`legacyWriterFactsOf`).
   *
   * `dispatch`: a working directory outside every controlled module answers `{ write: false }` and the
   * old default passes through untouched; inside a controlled module the dispatch is a write dispatch
   * that has to hold the shared authority. `unmanaged`: live subagent sessions not bound to a
   * controlled execution, and root sessions with an in-flight write call in the area, are listed; an
   * unreadable observation makes the list incomplete instead of empty.
   */
  async function legacyWriterFactsOf(request) {
    const input = isPlainObject(request) ? request : {}
    const kind = textOf(input.kind)
    if (kind === 'dispatch') {
      const cwd = liveSessionCwdOf(ctx, input.agent)
      if (cwd === '') return {}
      const token = currentToken()
      if (token !== null) {
        const pending = pendingLegacyByToken.get(token)
        if (pending !== undefined) return pending.scope
      }
      // Registered module directories come from the trusted persistent journal (through its public
      // read port), never from a scan of unrelated project files.
      const registeredModuleDirs = []
      try {
        const port = env?.holdAuthority
        if (isPlainObject(port) && typeof port.entries === 'function') {
          const answer = await port.entries({ installation: { ...installation }, all: true })
          if (isPlainObject(answer) && answer.ok === true) {
            for (const dir of Array.isArray(answer.moduleDirs) ? answer.moduleDirs : []) {
              if (registeredModuleDirs.length >= 128) break
              if (textOf(dir) !== '') registeredModuleDirs.push(dir)
            }
            for (const scope of Array.isArray(answer.scopes) ? answer.scopes : []) {
              if (registeredModuleDirs.length >= 128) break
              if (isPlainObject(scope) && textOf(scope.moduleRef) !== '') registeredModuleDirs.push(scope.moduleRef)
            }
            for (const entry of Array.isArray(answer.entries) ? answer.entries : []) {
              if (registeredModuleDirs.length >= 128) break
              const dir = textOf(entry?.moduleDir) || textOf(entry?.operation?.moduleDir)
              if (dir !== '') registeredModuleDirs.push(dir)
            }
          }
        }
      } catch {
        /* the durable journal is unavailable; known and session-local modules still apply */
      }
      const scopeInfo = liveLegacyScopeOf({
        cwd,
        prompt: textOf(input.prompt),
        knownModules,
        registeredModuleDirs,
        makeRequestId: () => randomUUID()
      })
      if (scopeInfo.kind === 'none') return { write: false }
      if (scopeInfo.kind !== 'write') return {}
      const module = scopeInfo.module
      const ownerSessionId = textOf(input.sessionId) || textOf(input.agent?.id)
      if (ownerSessionId === '') return {}
      const record = ensureExecution({
        phase: 'register',
        intent: 'write',
        protocol: 'legacy',
        requestId: scopeInfo.scope.requestId,
        moduleDir: module.moduleDir,
        moduleRef: pathKey(module.moduleDir),
        planGeneration: 1,
        sliceId: scopeInfo.scope.sliceId,
        taskId: '',
        attemptId: '',
        actor: { sessionId: ownerSessionId, executionId: '' },
        areas: module.areas
      })
      if (record === null) return {}
      if (hasCallToken(token)) record.startToken = token
      if (hasCallToken(token)) pendingLegacyByToken.set(token, { requestId: scopeInfo.scope.requestId, scope: scopeInfo.scope })
      return scopeInfo.scope
    }
    if (kind === 'unmanaged') {
      const moduleDir = textOf(input.moduleDir)
      const areas = (Array.isArray(input.areas) ? input.areas : [])
        .map((item) => textOf(item)).filter((item) => item !== '' && isAbsolutePath(item)).map(resolveAbsolute)
      if (moduleDir !== '') noteModule(moduleDir, areas)
      const controlledChildren = new Set(byChild.keys())
      const inFlightBySession = new Map()
      for (const call of inFlightCalls.values()) {
        const list = inFlightBySession.get(call.sessionId) ?? []
        list.push({ name: call.name, paths: call.paths })
        inFlightBySession.set(call.sessionId, list)
      }
      const observed = liveUnmanagedWritersOf({ ctx, areas, controlledChildren, inFlightBySession })
      const unknownWriters = []
      for (const record of executions.values()) {
        if (record.kind !== 'writer' || record.state !== 'failed') continue
        // A start claim rolled back before any child was bound is a known stopped writer, not an
        // unknown one; the same holds for a cancelled attempt marked ended/sealed from the module record.
        if (record.startRollback !== undefined && record.bound !== true) continue
        markCancelledRecordIfNeeded(record)
        if (record.state === 'ended' || textOf(record.cancelledAt) !== '') continue
        if (areas.length > 0 && record.allowedRoots.length > 0
          && !record.allowedRoots.some((root) => areas.some((area) => isInside(root, area) || isInside(area, root)))) continue
        unknownWriters.push({
          sessionId: record.childSessionId || record.ownerSessionId,
          runId: record.runId,
          reason: `受控执行绑定失败或不明（${record.failure || '未写原因'}），状态未知`
        })
      }
      const complete = observed.complete === true && unknownWriters.length === 0
      return {
        complete,
        writers: [...observed.writers, ...unknownWriters],
        ...(complete ? {} : { problem: observed.problem || '有绑定不明的受控执行，写者状态未知' })
      }
    }
    return { complete: false, writers: [], problem: `不认识的旧路写区问题：${kind || '未写'}` }
  }

  /**
   * The strict read-only observation interface for later suspension / isolation tasks.
   *
   * It reads the live writer state and never mutates, seals or grants anything. A writer this process
   * never observed, a failed binding, or an unreadable state answers `state: 'unknown'`; a reserved
   * execution (no real run yet) is `reserved` with `writeCapability: 'none'`; only an ended, settled run
   * with no in-flight write-capable call reports `ended` / `writeCapability: 'none'`. A process id or an
   * empty tool list is never used as exit evidence.
   * @param selector - `{ executionId?, requestId?, childSessionId?, sessionId?, runId?, attemptId?, moduleDir?, sliceId? }` or an execution id string
   * @returns a detached read-only snapshot
   */
  function observeWriter(selector) {
    const input = typeof selector === 'string' ? { executionId: selector } : (isPlainObject(selector) ? selector : {})
    const childId = textOf(input.childSessionId)
    const byChildId = childId === '' ? null : (byChild.get(childId) ?? null)
    const record = byChildId === null ? findExecution(input) : (executions.get(byChildId) ?? null)
    const observedAt = clock()
    if (record === null) {
      return {
        source: 'live-writer',
        known: false,
        state: 'unknown',
        writeCapability: 'unknown',
        executionId: textOf(input.executionId) || executionIdOf(input.requestId),
        requestId: textOf(input.requestId),
        ownerSessionId: '',
        childSessionId: childId,
        runId: textOf(input.runId),
        bound: false,
        sealed: false,
        inFlightWrites: [],
        observedAt,
        reason: '没有这个受控执行的观察记录：缺证，状态未知'
      }
    }
    markCancelledRecordIfNeeded(record)
    const inFlight = [...inFlightCalls.values()]
      .filter((call) => call.sessionId === record.childSessionId && call.sessionId !== '')
      .map((call) => ({ name: call.name, paths: [...call.paths], startedAt: call.startedAt }))
    let state = record.state
    let writeCapability = 'none'
    let reason = ''
    if (record.state === 'failed' && record.startRollback !== undefined && record.bound !== true) {
      state = 'ended'
      writeCapability = 'none'
      reason = record.failure || '这次派发的启动调用失败并已回滚：没有绑定真实运行'
    } else if (record.state === 'failed') {
      state = 'unknown'
      writeCapability = 'unknown'
      reason = record.failure || '受控执行绑定失败：状态未知'
    } else if (textOf(record.writeBlocked) !== '') {
      state = record.state
      writeCapability = 'none'
      reason = `写前授权复核失败：${record.writeBlocked}`
    } else if (record.state === 'reserved') {
      state = 'reserved'
      writeCapability = 'none'
      reason = '还没有取得真实 run：未授写'
    } else if (record.state === 'starting') {
      state = 'starting'
      writeCapability = 'none'
      reason = '已占用启动资格，但真实 run 还没有绑定：尚未授写'
    } else if (record.state === 'running') {
      state = 'running'
      writeCapability = 'bounded'
    } else if (record.state === 'ended') {
      const cancelledChildLive = textOf(record.cancelledAt) !== '' && record.bound === true
        && !(hostAgentStateOf(record.childSessionId).known === true && hostAgentStateOf(record.childSessionId).live === false)
      state = inFlight.length === 0 && !cancelledChildLive
        && (record.bound === true || textOf(record.cancelledAt) !== '' || record.startRollback !== undefined)
        ? 'ended' : 'unknown'
      writeCapability = 'none'
      reason = state === 'ended'
        ? (textOf(record.cancelledAt) !== '' ? (record.failure || '这次尝试已经取消：受控执行已结束并封住') : '')
        : '运行结束但还有在途写入、没有真实绑定或取消的子会话仍在线：状态未知'
    } else {
      state = 'unknown'
      writeCapability = 'unknown'
      reason = '记录状态不明'
    }
    return {
      source: 'live-writer',
      known: true,
      state,
      writeCapability,
      executionId: record.executionId,
      requestId: record.requestId,
      kind: record.kind,
      moduleDir: record.moduleDir,
      sliceId: record.sliceId,
      taskId: record.taskId,
      attemptId: record.attemptId,
      ownerSessionId: record.ownerSessionId,
      childSessionId: record.childSessionId,
      runId: record.runId,
      bound: record.bound === true,
      sealed: record.sealed === true,
      writeBlocked: textOf(record.writeBlocked),
      inFlightWrites: inFlight,
      allowedRoots: [...record.allowedRoots],
      boundAt: record.boundAt,
      endedAt: record.endedAt,
      observedAt,
      ...(reason === '' ? {} : { reason })
    }
  }

  /** All known execution snapshots, read-only. */
  function observeWriters() {
    return [...executions.values()].map((record) => observeWriter({ executionId: record.executionId }))
  }

  /** A small read-only diagnostic summary for the host report. */
  function diagnostics() {
    return {
      guardInstalled,
      disposed,
      registryDir,
      executions: executions.size,
      bound: byChild.size,
      running: [...executions.values()].filter((record) => record.state === 'running').length,
      ended: [...executions.values()].filter((record) => record.state === 'ended').length,
      failed: [...executions.values()].filter((record) => record.state === 'failed').length,
      inFlightWrites: inFlightCalls.size
    }
  }

  /**
   * Roll back any V2 writer a real dispatch call moved to `starting` when that call ends without
   * binding a local child run. A successful call returns the record to `reserved`; a failed call marks
   * it a rolled-back, ended/sealed failure with no real run. Either way `startToken` is cleared so a
   * later token-less `subagent/start` cannot bind an unrelated child, and the gate sees a stopped
   * writer (processesOf/operationOf report it cleanable) so the write area can be reclaimed.
   */
  function rollbackUnboundStartingOf(token, succeeded) {
    if (!hasCallToken(token)) return
    const at = clock()
    for (const record of executions.values()) {
      if (record.kind !== 'writer' || record.protocol !== 'team-v2') continue
      if (record.state !== 'starting' || record.bound === true || record.startToken !== token) continue
      if (textOf(record.childSessionId) !== '' || textOf(record.runId) !== '') continue
      record.startToken = null
      record.startRollback = { at, succeeded: succeeded === true }
      record.lastClaimAt = at
      if (succeeded === true) {
        // The tool call returned without a real child binding: the writer never started; keep it
        // cleanable as a reserved, unstarted record that a fresh start claim may still take.
        record.state = 'reserved'
        record.failure = ''
      } else {
        record.state = 'failed'
        record.sealed = true
        record.failure = '这次派发调用在绑定真实子会话前失败：启动已回滚（没有进入运行）'
      }
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * Wiring: synchronous guard, around-dispatch capture, subagent lifecycle.
   * ---------------------------------------------------------------------------------------------- */

  if (registryDir !== '') {
    try {
      mkdirSync(registryDir, { recursive: true })
    } catch {
      /* the gate reports an unusable registry directory as unknown; never fabricate one */
    }
  }

  const subscribe = (event, handler) => {
    if (typeof ctx?.on !== 'function') return
    try {
      const dispose = ctx.on(event, handler, { global: true })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch {
      /* an event this context does not offer is reported by the observations as unknown */
    }
  }

  subscribe('tools/execute', async (exec, next) => {
    if (disposed) return next()
    const call = {
      token: exec?.token,
      sessionId: textOf(exec?.agent?.id),
      name: liveToolNameOf(exec),
      startedAt: clock()
    }
    const token = call.token
    // Every tool call gets its own map key: real DSH call tokens are unique, and a call without a
    // valid token must still be tracked (a fresh symbol), never collide on null/'' nor vanish as undefined.
    const callKey = hasCallToken(token) ? token : Symbol('call')
    activeCalls.set(callKey, call)
    let writeInfo = null
    try {
      const targets = liveWriteTargetsOf(call.name, exec?.arguments)
      if (targets.write === true && targets.problem === '') {
        const cwd = liveSessionCwdOf(ctx, exec?.agent) || ''
        const paths = targets.paths
          .map((raw) => {
            const text = textOf(raw)
            if (text === '') return ''
            return isAbsolutePath(text) ? resolveAbsolute(text) : (cwd === '' ? '' : resolveAbsolute(join(cwd, text)))
          })
          .filter((item) => item !== '')
        writeInfo = { name: call.name, paths, cwd }
      }
    } catch {
      writeInfo = null
    }
    if (writeInfo !== null) {
      inFlightCalls.set(callKey, { ...call, ...writeInfo })
    }
    let result = null
    let failure = null
    try {
      result = await als.run({ call }, () => next())
    } catch (error) {
      failure = error
      result = { isError: true }
    } finally {
      try {
        rollbackUnboundStartingOf(token, failure === null)
      } catch {
        /* a rollback failure never changes the tool result; the record stays fail-closed */
      }
      activeCalls.delete(callKey)
      inFlightCalls.delete(callKey)
    }
    try {
      afterCall(call, result, writeInfo)
    } catch {
      /* an accounting failure never changes the tool result */
    }
    if (failure !== null) throw failure
    return result
  })

  subscribe('subagent/start', (info) => {
    try {
      onSubagentStart(info)
    } catch {
      /* a binding failure is reported as unknown, never as a grant */
    }
  })
  subscribe('subagent/end', (info) => {
    try {
      onSubagentEnd(info)
    } catch {
      /* the writer stays unknown when its end cannot be recorded */
    }
  })

  /** Release the currently installed guard (idempotent). */
  function releaseGuard() {
    guardInstalled = false
    const dispose = guardDisposer
    guardDisposer = null
    if (typeof dispose === 'function') {
      try {
        dispose()
      } catch {
        /* a failing guard disposer never keeps the port attached */
      }
    }
  }

  /** Install the monotonic guard on one context whose `tools` service is ready, or return null. */
  function attachGuard(target) {
    if (disposed) return null
    let tools = null
    try {
      tools = target?.tools ?? (typeof target?.get === 'function' ? target.get('tools') : null)
    } catch {
      tools = null
    }
    if (tools === null || tools === undefined || typeof tools.guard !== 'function') return null
    releaseGuard()
    try {
      const dispose = tools.guard(guardOf)
      guardDisposer = typeof dispose === 'function' ? dispose : null
      guardInstalled = true
      return releaseGuard
    } catch {
      guardInstalled = false
      return null
    }
  }

  // The monotonic guard: only sessions bound to a controlled execution are judged; every other session
  // receives `undefined` and keeps its ordinary behaviour. An ordinary `apply` may create this port
  // before the `tools` service is mounted, so the Cordis lifecycle attaches it late and re-attaches it
  // after a reload; until it is really installed the observations report coverage incomplete.
  let injected = false
  if (typeof ctx?.inject === 'function') {
    try {
      const off = ctx.inject(['tools'], (child) => {
        try {
          child.effect(() => attachGuard(child) ?? (() => {}), 'dsh-slice-pipeline: live writer guard')
        } catch {
          /* the coverage observation reports the missing guard as incomplete */
        }
      })
      // Cordis `ctx.inject()` returns a Fiber with its own `.dispose()` (not a function); accept
      // both shapes so the injected fiber is really released on unload/reload.
      const release = typeof off === 'function'
        ? off
        : (off !== null && off !== undefined && typeof off.dispose === 'function' ? () => off.dispose() : null)
      if (release !== null) disposers.push(release)
      injected = true
    } catch {
      injected = false
    }
  }
  if (!injected) attachGuard(ctx)

  return {
    writerRegistryDir: registryDir,
    writerObservation: {
      processesOf,
      permission: async (facts) => permissionOf(facts),
      coverage: async (facts) => coverageOf(facts),
      stop: stopOf,
      operationOf
    },
    legacyWriterFactsOf,
    deliveryWriteEvidence,
    observeWriter,
    observeWriters,
    diagnostics,
    dispose() {
      if (disposed) return
      disposed = true
      for (const record of executions.values()) record.sealed = true
      releaseGuard()
      for (const dispose of [...disposers].reverse()) {
        try {
          dispose()
        } catch {
          /* one failing disposer never keeps the others attached */
        }
      }
      disposers.length = 0
      guardInstalled = false
    }
  }
}
