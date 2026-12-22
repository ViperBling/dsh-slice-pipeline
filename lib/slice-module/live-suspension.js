/**
 * The live trusted suspension port of the ordinary plugin installation.
 *
 * `delivery-suspension.js` owns the state machine (stopping → suspended → resumed) and refuses to move
 * without host evidence. This module builds that host evidence from real facts only: the person's
 * witnessed approval through `personVerifier`, the durable seal bound to the stopping revision, the
 * writer observations and stop calls of the live writer registry, read-only Git identity and common
 * baseline digests of the real registered workspaces, and a fresh re-read of the protected module
 * record on resume. A missing service, an unknown writer, shared Git metadata, a changed scene or a
 * damaged durable record refuses; nothing is guessed and no state machine rule is re-implemented here.
 *
 * @module dsh-slice-pipeline/slice-module/live-suspension
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isAbsolutePath } from '../config.js'
import {
  REQUIRED_RESUME_CHECKS, protectionSnapshotOf, snapshotConflictProblemsOf, suspensionAnswerOf,
  suspensionQuestionOf
} from './delivery-suspension.js'
import { baselineTreeDigestOf } from './delivery-merge.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { runGit } from './git.js'
import { readModule } from './store.js'

const STATE_SCHEMA = 1
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/
const IN_FLIGHT_ATTEMPT_STATUSES = ['reserved', 'starting', 'running', 'started', 'unknown']
const HANDED_BACK_STATUSES = ['planned', 'delivered', 'accepted', 'submitted', 'finished', 'abandoned', 'reverted']
const REQUIRED_QUIESCE_COVERAGE = ['writers', 'background', 'processes']
const LOCK_WAIT_MS = 5000
const LOCK_RETRY_MS = 12

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function nowIsoOf(now) {
  return now()
}

function sleep(ms) {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms) })
}

function stableStringify(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function digestOf(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function dirKeyOf(value) {
  const text = textOf(value)
  if (text === '' || !isAbsolutePath(text)) return ''
  try {
    return pathKey(resolveAbsolute(text))
  } catch {
    return ''
  }
}

function normalizedReal(value) {
  const text = textOf(value)
  if (text === '') return ''
  return process.platform === 'win32' ? resolve(text).toLowerCase() : resolve(text)
}

function pathsOverlap(left, right) {
  const a = normalizedReal(left)
  const b = normalizedReal(right)
  if (a === '' || b === '') return false
  if (a === b) return true
  return a.startsWith(`${b}${process.platform === 'win32' ? '\\' : '/'}`)
    || b.startsWith(`${a}${process.platform === 'win32' ? '\\' : '/'}`)
}

function generationOf(module) {
  return Number.isSafeInteger(module?.planGeneration) ? module.planGeneration : 1
}

function sliceOfModule(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => isPlainObject(item) && textOf(item.id) === wanted) ?? null
}

function sameInstallation(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const a = textOf(left.installId)
  const b = textOf(right.installId)
  const c = textOf(left.hostId)
  const d = textOf(right.hostId)
  return OPAQUE_ID.test(a) && OPAQUE_ID.test(b) && OPAQUE_ID.test(c) && OPAQUE_ID.test(d)
    && a === b && c === d
}

/**
 * The small durable store of the suspension port: approvals, seals, releases and isolation proofs,
 * written atomically under a cross-process lock and bound to this installation.
 */
function createStateStore({ storageDir, installation, now }) {
  const dir = join(storageDir, 'suspension')
  mkdirSync(dir, { recursive: true })
  const statePath = join(dir, 'state.json')
  const lockPath = join(dir, 'state.lock')
  const fixedInstallation = { ...installation }
  const emptyState = () => ({
    schema: STATE_SCHEMA,
    installation: { ...fixedInstallation },
    approvals: {},
    seals: {},
    releases: {},
    isolations: {}
  })

  function readSync() {
    if (!existsSync(statePath)) return { ok: true, state: emptyState(), missing: true }
    let parsed = null
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    } catch (error) {
      return { ok: false, problem: `挂起持久记录读不出来（${String(error?.message ?? error)}）：状态未知` }
    }
    if (!isPlainObject(parsed) || parsed.schema !== STATE_SCHEMA || !sameInstallation(parsed.installation, fixedInstallation)) {
      return { ok: false, problem: '挂起持久记录损坏或属于另一个安装：状态未知' }
    }
    for (const key of ['approvals', 'seals', 'releases', 'isolations']) {
      if (!isPlainObject(parsed[key])) return { ok: false, problem: `挂起持久记录缺少 ${key}：状态未知` }
      if (Object.values(parsed[key]).some((item) => !isPlainObject(item))) {
        return { ok: false, problem: `挂起持久记录的 ${key} 损坏：状态未知` }
      }
    }
    return { ok: true, state: parsed, missing: false }
  }

  async function mutate(fn) {
    const deadline = Date.now() + LOCK_WAIT_MS
    let fd = null
    const token = randomUUID()
    while (fd === null) {
      try {
        fd = openSync(lockPath, 'wx')
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: nowIsoOf(now) }))
        } catch (writeError) {
          try { closeSync(fd) } catch { /* already closed */ }
          fd = null
          try { unlinkSync(lockPath) } catch { /* leave it for the operator */ }
          throw writeError
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        if (Date.now() > deadline) return { ok: false, problem: '挂起持久记录写入锁被占用：不能偷占，状态未知' }
        await sleep(LOCK_RETRY_MS)
      }
    }
    try {
      const loaded = readSync()
      if (!loaded.ok) return { ok: false, problem: loaded.problem }
      const outcome = fn(loaded.state)
      const temp = `${statePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        writeFileSync(temp, JSON.stringify(loaded.state))
        renameSync(temp, statePath)
      } catch (error) {
        try { unlinkSync(temp) } catch { /* temp may not exist */ }
        throw error
      }
      return outcome
    } catch (error) {
      return { ok: false, problem: `挂起持久记录写入失败（${String(error?.message ?? error)}）` }
    } finally {
      try { closeSync(fd) } catch { /* already closed */ }
      try {
        const held = JSON.parse(readFileSync(lockPath, 'utf8'))
        if (textOf(held?.token) === token) unlinkSync(lockPath)
      } catch { /* unreadable or gone: never delete a lock not proven ours */ }
    }
  }

  return { statePath, readSync, mutate }
}

/** Read the Git top-level and common directory of one real root (read-only). */
async function gitIdentityOf(realRoot) {
  try {
    const topRaw = textOf((await runGit(['rev-parse', '--show-toplevel'], { cwd: realRoot })).stdout)
    const commonRaw = textOf((await runGit(['rev-parse', '--git-common-dir'], { cwd: realRoot })).stdout)
    if (topRaw === '' || commonRaw === '') return { ok: false, problem: 'Git 身份读不出来（top / common 为空）' }
    const top = await realpath(topRaw)
    const common = await realpath(isAbsolute(commonRaw) ? commonRaw : resolve(realRoot, commonRaw))
    return { ok: true, top: normalizedReal(top), common: normalizedReal(common) }
  } catch (error) {
    return { ok: false, problem: `不是可读的 Git 工作树（${String(error?.message ?? error)}）` }
  }
}

/** One writer's stop evidence: observation, process table and pending operations must all be settled. */
async function writerStopEvidenceOf(writer, writerObservation) {
  const problems = []
  const evidence = {
    executionId: textOf(writer?.executionId),
    attemptId: textOf(writer?.attemptId),
    known: writer?.known === true,
    state: textOf(writer?.state),
    writeCapability: textOf(writer?.writeCapability),
    sealed: writer?.sealed === true,
    bound: writer?.bound === true,
    inFlightWrites: Array.isArray(writer?.inFlightWrites) ? writer.inFlightWrites.length : -1
  }
  const state = textOf(writer?.state)
  const stopped = writer?.known === true
    && textOf(writer?.writeCapability) === 'none'
    && Array.isArray(writer?.inFlightWrites) && writer.inFlightWrites.length === 0
    && (state === 'ended' || state === 'reserved'
      || (state === 'starting' && textOf(writer?.childSessionId) === '' && writer?.sealed === true))
  if (!stopped) {
    problems.push(`写者 ${evidence.executionId || evidence.attemptId || '未知'} 还没有证明停写（known=${String(writer?.known)} state=${state || '空'} capability=${textOf(writer?.writeCapability) || '空'} inFlight=${String(evidence.inFlightWrites)}）`)
  }
  let processes = { complete: false, allExited: false, items: [] }
  if (typeof writerObservation?.processesOf === 'function' && evidence.executionId !== '') {
    try {
      const answer = await writerObservation.processesOf({ executionId: evidence.executionId })
      const items = Array.isArray(answer?.items)
        ? answer.items.map((item) => ({ id: textOf(item?.id), pid: Number.isInteger(item?.pid) ? item.pid : null, role: textOf(item?.role), exited: item?.exited === true }))
        : []
      processes = {
        complete: answer?.complete === true,
        allExited: answer?.complete === true && items.length > 0 && items.every((item) => item.exited === true),
        items
      }
    } catch (error) {
      processes = { complete: false, allExited: false, items: [], problem: String(error?.message ?? error) }
    }
  } else {
    processes = { complete: false, allExited: false, items: [], problem: '没有受信 writerObservation.processesOf' }
  }
  if (!processes.allExited) problems.push(`写者 ${evidence.executionId || '未知'} 的进程观察不完整或仍有未退出进程：不能证明子进程已停`)
  let operation = { complete: false, state: '', pending: null, canResume: null }
  if (typeof writerObservation?.operationOf === 'function' && evidence.executionId !== '') {
    try {
      const answer = await writerObservation.operationOf({ executionId: evidence.executionId })
      operation = {
        complete: answer?.complete === true,
        state: textOf(answer?.state),
        pending: Array.isArray(answer?.pending) ? answer.pending.length : null,
        canResume: answer?.canResume ?? null
      }
    } catch (error) {
      operation = { complete: false, state: '', pending: null, canResume: null, problem: String(error?.message ?? error) }
    }
  } else {
    operation = { complete: false, state: '', pending: null, canResume: null, problem: '没有受信 writerObservation.operationOf' }
  }
  const backgroundSettled = operation.complete === true && operation.pending === 0
    && (operation.state === 'ended' || operation.state === 'reserved')
  if (!backgroundSettled) {
    problems.push(`写者 ${evidence.executionId || '未知'} 的后台操作没有结算（complete=${String(operation.complete)} state=${operation.state || '空'} pending=${String(operation.pending)}）`)
  }
  return { problems, evidence, processes, operation }
}

/**
 * Build the live suspension port of one context synchronously.
 * @param ctx - Cordis context of this plugin
 * @param env - trusted environment `{ installation, storageDir, holdAuthority, personVerifier,
 *   observeWriter, observeWriters, writerObservation, now? }`
 * @returns `{ deliverySuspension, diagnostics, dispose }`
 */
export function createLiveSuspension(ctx, env = {}) {
  const installation = isPlainObject(env?.installation) ? env.installation : null
  if (installation === null || !OPAQUE_ID.test(textOf(installation.installId)) || !OPAQUE_ID.test(textOf(installation.hostId))) {
    throw new Error('安全挂起端口需要受信安装身份（installation）：不能建立')
  }
  const storageDir = textOf(env?.storageDir)
  if (storageDir === '' || !isAbsolutePath(storageDir)) {
    throw new Error('安全挂起端口需要本机受信存储目录（storageDir）：不能建立')
  }
  const now = typeof env?.now === 'function' ? env.now : () => new Date().toISOString()
  const store = createStateStore({ storageDir, installation, now })

  function fail(problem, extra = {}) {
    return { ok: false, problem, ...extra }
  }

  /* ------------------------------------------------------------------------------------------------
   * 1) approve: the person's own witnessed answer on the host question card.
   * ---------------------------------------------------------------------------------------------- */
  async function approve(request = {}) {
    // The ordinary single-root entry does not open physical suspend / resume any more: the old
    // interruption needed a private isolation write area and `deliveryV2.baseline`, which only the
    // retired controlled V2 flow had. Refuse before any question, store mutation or module write so an
    // ordinary module can never be left in `stopping`; old controlled records stay read-only history.
    return fail('物理挂起/让位（suspend / resume）只属于已淘汰的旧受控 V2 流程：普通单根入口不做物理插队，'
      + '请按实际状态与原生团队核对续办（不盲目重派、先核实停写）；旧受控片的挂起记录只读保留、不接管')
  }

  /* ------------------------------------------------------------------------------------------------
   * 2) seal: bind the stopping suspension record and its original revision.
   * ---------------------------------------------------------------------------------------------- */
  async function seal(request = {}) {
    try {
      const moduleDir = textOf(request.moduleDir)
      const sliceId = textOf(request.sliceId)
      const suspensionId = textOf(request.suspensionId)
      const interruptId = textOf(request.interruptId)
      const planGeneration = Number.isSafeInteger(request.planGeneration) ? request.planGeneration : 0
      if (dirKeyOf(moduleDir) === '' || sliceId === '' || suspensionId === '' || interruptId === '' || planGeneration < 1) {
        return fail('封条请求缺少模块目录、片、挂起编号、插队片或计划代次')
      }
      const module = await readModule(moduleDir)
      if (generationOf(module) !== planGeneration) return fail(`模块计划代次（${generationOf(module)}）和封条请求（${planGeneration}）不一致`)
      if (textOf(request.moduleName) !== '' && textOf(module.module) !== textOf(request.moduleName)) {
        return fail('模块名和封条请求不一致')
      }
      const slice = sliceOfModule(module, sliceId)
      const record = isPlainObject(slice?.suspension) ? slice.suspension : null
      if (record === null || textOf(record.id) !== suspensionId) return fail('模块记录里没有这次挂起编号的挂起记录：不能封条')
      if (textOf(record.status) !== 'stopping') {
        return fail(`挂起记录当前状态是「${textOf(record.status) || '未写'}」，不是 stopping：不能在此时封条`)
      }
      if (textOf(record.interruptId) !== interruptId) return fail('挂起记录的插队片和封条请求不一致')
      const moduleRef = dirKeyOf(moduleDir)
      const loaded = store.readSync()
      if (!loaded.ok) return fail(loaded.problem)
      const existing = loaded.state.seals[suspensionId]
      if (isPlainObject(existing)) {
        const same = dirKeyOf(existing.moduleDir) === moduleRef && existing.planGeneration === planGeneration
          && textOf(existing.sliceId) === sliceId && textOf(existing.interruptId) === interruptId
        if (!same) return fail('这个挂起编号已经有另一个封条，绑定的现场和这次不一致')
        return { ok: true, seal: clone(existing), sealId: textOf(existing.id) }
      }
      const at = nowIsoOf(now)
      const sealRecord = {
        id: `SUSSEAL-${randomUUID()}`,
        suspensionId,
        moduleDir,
        moduleRef,
        planGeneration,
        sliceId,
        interruptId,
        revision: module.revision,
        heldStage: textOf(record.held?.stage),
        snapshotDigest: textOf(record.snapshot?.digest),
        statusAtSeal: textOf(record.status),
        state: 'sealed',
        at,
        releasedAt: '',
        releaseOperationId: ''
      }
      const written = await store.mutate((state) => {
        if (isPlainObject(state.seals[suspensionId])) return { ok: false, problem: '封条在锁内已经被另一次调用登记' }
        state.seals[suspensionId] = sealRecord
        return { ok: true }
      })
      if (written.ok !== true) return fail(textOf(written.problem) || '封条没有落盘')
      return { ok: true, seal: clone(sealRecord), sealId: sealRecord.id }
    } catch (error) {
      return fail(`封条没有完成（${String(error?.message ?? error)}）`)
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * 3) quiesce: observe every writer / process / pending operation and stop what can still write.
   * ---------------------------------------------------------------------------------------------- */
  async function quiesce(request = {}) {
    const problems = []
    try {
      const moduleDir = textOf(request.moduleDir)
      const sliceId = textOf(request.sliceId)
      const suspensionId = textOf(request.suspensionId)
      const interruptId = textOf(request.interruptId)
      const planGeneration = Number.isSafeInteger(request.planGeneration) ? request.planGeneration : 0
      if (dirKeyOf(moduleDir) === '' || sliceId === '' || suspensionId === '' || interruptId === '' || planGeneration < 1) {
        return { ok: false, state: 'unknown', problems: ['停写核对请求缺少模块目录、片、挂起编号、插队片或计划代次'] }
      }
      const module = await readModule(moduleDir)
      if (generationOf(module) !== planGeneration) problems.push('模块计划代次和停写核对请求不一致')
      const slice = sliceOfModule(module, sliceId)
      const record = isPlainObject(slice?.suspension) ? slice.suspension : null
      if (record === null || textOf(record.id) !== suspensionId) return { ok: false, state: 'unknown', problems: ['模块记录里没有这次挂起编号的挂起记录'] }
      if (textOf(record.status) !== 'stopping') problems.push(`挂起记录当前状态是「${textOf(record.status) || '未写'}」，不是 stopping`)
      if (textOf(record.interruptId) !== interruptId) problems.push('挂起记录的插队片和停写核对请求不一致')
      const moduleRef = dirKeyOf(moduleDir)
      const loaded = store.readSync()
      if (!loaded.ok) return { ok: false, state: 'unknown', problems: [loaded.problem] }
      const sealRecord = loaded.state.seals[suspensionId]
      if (!isPlainObject(sealRecord) || dirKeyOf(sealRecord.moduleDir) !== moduleRef
        || sealRecord.planGeneration !== planGeneration || textOf(sealRecord.sliceId) !== sliceId) {
        problems.push('没有匹配这次挂起/模块/代次的持久封条：不能在未封条时核停写')
      }
      const observeWriter = env?.observeWriter
      const observeWriters = env?.observeWriters
      if (typeof observeWriter !== 'function' || typeof observeWriters !== 'function') {
        return { ok: false, state: 'unknown', problems: ['没有受信写者观察端口（observeWriter / observeWriters）：不能证明停写'] }
      }
      const writerObservation = isPlainObject(env?.writerObservation) ? env.writerObservation : null
      let observedAll = null
      try {
        observedAll = observeWriters()
      } catch (error) {
        return { ok: false, state: 'unknown', problems: [`受信写者观察失败（${String(error?.message ?? error)}）`] }
      }
      if (!Array.isArray(observedAll)) return { ok: false, state: 'unknown', problems: ['受信写者观察没有返回列表'] }

      // Module records name the attempts that may still be out; the held attempt ids are part of that set.
      const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
      const pendingAttempts = attempts.filter((attempt) => isPlainObject(attempt) && IN_FLIGHT_ATTEMPT_STATUSES.includes(textOf(attempt.status)))
      const heldIds = Array.isArray(request.attemptIds) ? request.attemptIds.map((id) => textOf(id)).filter((id) => id !== '') : []
      const pendingIds = [...new Set([...heldIds, ...pendingAttempts.map((attempt) => textOf(attempt.attemptId)).filter((id) => id !== '')])]
      const relevantWriters = observedAll.filter((writer) => isPlainObject(writer) && (
        dirKeyOf(writer.moduleDir) === moduleRef
        || pendingIds.includes(textOf(writer.attemptId))
        || textOf(writer.sliceId) === sliceId
        || textOf(writer.sliceId) === interruptId
      ))
      // A live writer that cannot be attributed to any module could be writing here: fail closed.
      const unattributedActive = observedAll.filter((writer) => isPlainObject(writer)
        && dirKeyOf(writer.moduleDir) === ''
        && (writer.known !== true || textOf(writer.state) === 'running' || textOf(writer.writeCapability) !== 'none'))
      for (const writer of unattributedActive) {
        problems.push(`有无法归属到模块的在途写者（${textOf(writer.executionId) || '未知'}）：不能证明它不属于这次挂起`)
      }
      // Every pending attempt must be either provably not started or observed and stopped.
      for (const attempt of pendingAttempts) {
        const attemptId = textOf(attempt.attemptId)
        if (attemptId === '') continue
        const observed = relevantWriters.find((writer) => textOf(writer.attemptId) === attemptId)
        if (observed === undefined && textOf(attempt.status) !== 'reserved') {
          problems.push(`模块记录里在途尝试 ${attemptId}（${textOf(attempt.status)}）没有对应的受信写者观察：不能证明已停写`)
        }
      }
      for (const heldId of heldIds) {
        const knownAttempt = attempts.find((attempt) => isPlainObject(attempt) && textOf(attempt.attemptId) === heldId)
        const observed = relevantWriters.find((writer) => textOf(writer.attemptId) === heldId)
        if (knownAttempt === undefined && observed === undefined) {
          problems.push(`挂起记录里的旧尝试 ${heldId} 在模块记录里找不到，也没有受信写者观察：不能证明已停写`)
        }
      }

      const stopCalls = []
      const evaluated = []
      const processChecks = []
      const operationChecks = []
      for (const writer of relevantWriters) {
        let current = writer
        const active = writer.known !== true || textOf(writer.state) === 'running' || textOf(writer.writeCapability) !== 'none'
        if (active) {
          if (typeof writerObservation?.stop === 'function') {
            let stopped = null
            try {
              stopped = await writerObservation.stop({
                ...(textOf(writer.requestId) === '' ? {} : { requestId: textOf(writer.requestId) }),
                actor: { executionId: textOf(writer.executionId) }
              })
            } catch (error) {
              stopped = { delivered: false, problems: [String(error?.message ?? error)] }
            }
            stopCalls.push({
              executionId: textOf(writer.executionId),
              delivered: stopped?.delivered === true,
              problems: Array.isArray(stopped?.problems) ? stopped.problems.map(String) : []
            })
            if (stopped?.delivered !== true) {
              const detail = Array.isArray(stopped?.problems) && stopped.problems.length > 0 ? stopped.problems.join('；') : '没有确认送达'
              problems.push(`写者 ${textOf(writer.executionId) || textOf(writer.attemptId) || '未知'} 的停写通知没有送达（${detail}）`)
            }
          } else {
            problems.push('没有受信 writerObservation.stop：不能停写在途写者')
          }
          try {
            current = observeWriter({ executionId: textOf(writer.executionId) })
          } catch (error) {
            current = null
          }
        }
        const detail = await writerStopEvidenceOf(current, writerObservation)
        evaluated.push(detail.evidence)
        processChecks.push(detail.processes)
        operationChecks.push({ executionId: detail.evidence.executionId, ...detail.operation })
        for (const problem of detail.problems) problems.push(problem)
      }

      if (problems.length > 0) {
        return { ok: false, state: 'unknown', problems: [...new Set(problems)] }
      }
      const checkedAt = nowIsoOf(now)
      const evidence = {
        complete: true,
        covered: [...REQUIRED_QUIESCE_COVERAGE],
        moduleDir,
        moduleRef,
        planGeneration,
        sliceId,
        suspensionId,
        interruptId,
        checkedAt,
        sealId: textOf(sealRecord?.id),
        pendingAttemptIds: pendingIds,
        writers: evaluated,
        stopCalls,
        processes: { complete: true, allExited: true, checks: processChecks },
        background: {
          complete: true,
          pendingOperations: [],
          checks: operationChecks,
          modulePendingAttempts: pendingAttempts.map((attempt) => ({ attemptId: textOf(attempt.attemptId), status: textOf(attempt.status) }))
        }
      }
      return { ok: true, state: 'stopped', evidence }
    } catch (error) {
      return { ok: false, state: 'unknown', problems: [`停写核对失败（${String(error?.message ?? error)}）`] }
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * 4) proveInterruptArea: real, independent, pre-registered non-main Git area on a common baseline.
   * ---------------------------------------------------------------------------------------------- */
  async function proveInterruptArea(request = {}) {
    const problems = []
    try {
      const moduleDir = textOf(request.moduleDir)
      const planGeneration = Number.isSafeInteger(request.planGeneration) ? request.planGeneration : 0
      const suspendedSliceId = textOf(request.suspendedSliceId)
      const interruptId = textOf(request.interruptId)
      const suspensionId = textOf(request.suspensionId)
      const module = await readModule(moduleDir)
      if (generationOf(module) !== planGeneration) return { ok: false, problems: ['模块计划代次和独立区证明请求不一致'] }
      const suspendedSlice = sliceOfModule(module, suspendedSliceId)
      const interruptSlice = sliceOfModule(module, interruptId)
      if (suspendedSlice === null || interruptSlice === null) return { ok: false, problems: ['原片或插队片的记录不在了'] }
      const workspaces = isPlainObject(module.workspaces) ? module.workspaces : {}
      const interruptWorkspace = isPlainObject(request.interruptWorkspace) ? request.interruptWorkspace : null
      const suspendedWorkspace = isPlainObject(request.suspendedWorkspace) ? request.suspendedWorkspace : null
      if (interruptWorkspace === null || suspendedWorkspace === null) return { ok: false, problems: ['独立区证明缺少插队片或被暂停片的登记工作区'] }
      const interruptName = textOf(interruptSlice.workspace)
      const suspendedName = textOf(suspendedSlice.workspace)
      const registeredInterrupt = isPlainObject(workspaces[interruptName]) ? workspaces[interruptName] : null
      const registeredSuspended = isPlainObject(workspaces[suspendedName]) ? workspaces[suspendedName] : null
      if (registeredInterrupt === null || registeredSuspended === null) return { ok: false, problems: ['插队片或被暂停片的登记工作区在模块里不存在'] }
      if (textOf(interruptWorkspace.name) !== interruptName || textOf(suspendedWorkspace.name) !== suspendedName) {
        problems.push('独立区证明的登记工作区名和模块记录不一致')
      }
      if (dirKeyOf(interruptWorkspace.root) === '' || dirKeyOf(interruptWorkspace.root) !== dirKeyOf(registeredInterrupt.root)) {
        problems.push('插队区的真实根和登记工作区不一致')
      }
      if (dirKeyOf(suspendedWorkspace.root) === '' || dirKeyOf(suspendedWorkspace.root) !== dirKeyOf(registeredSuspended.root)) {
        problems.push('被暂停片的真实根和登记工作区不一致')
      }
      if (textOf(registeredInterrupt.vcs) !== 'git' || textOf(interruptWorkspace.vcs) !== 'git') {
        problems.push('插队区必须是已登记的 Git 工作区')
      }
      const primary = textOf(module.primaryWorkspace)
      if (primary !== '' && interruptName === primary) problems.push('插队区不能是共享主工作区')
      if (interruptName === suspendedName) problems.push('插队区和被暂停片不能是同一个工作区')
      let interruptReal = ''
      let suspendedReal = ''
      try {
        interruptReal = await realpath(textOf(registeredInterrupt.root))
      } catch (error) {
        problems.push(`读不到插队区的真实路径（${String(error?.message ?? error)}）`)
      }
      try {
        suspendedReal = await realpath(textOf(registeredSuspended.root))
      } catch (error) {
        problems.push(`读不到被暂停片的真实路径（${String(error?.message ?? error)}）`)
      }
      if (interruptReal !== '' && suspendedReal !== '' && pathsOverlap(interruptReal, suspendedReal)) {
        problems.push('插队区和被暂停片的真实根相同或互相嵌套：不是真正分离的独立区')
      }
      // Main roots (the interrupt workspace's own root is one of them and is skipped).
      const mainRoots = Array.isArray(request.mainRoots) ? request.mainRoots.map(textOf).filter((root) => root !== '') : []
      const mainChecks = []
      for (const root of mainRoots) {
        if (dirKeyOf(root) === dirKeyOf(registeredInterrupt.root)) continue
        let real = ''
        try { real = await realpath(root) } catch { continue }
        if (interruptReal !== '' && pathsOverlap(interruptReal, real)) {
          problems.push(`插队区的真实根和另一个登记工作区重叠（${root}）：不是独立写区`)
        }
        mainChecks.push({ root, real: normalizedReal(real) })
      }
      if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] }
      const interruptGit = await gitIdentityOf(interruptReal)
      if (!interruptGit.ok) return { ok: false, problems: [`插队区不是可读的 Git 工作区：${interruptGit.problem}`] }
      if (interruptGit.top !== normalizedReal(interruptReal)) {
        return { ok: false, problems: ['插队区登记根不是独立的 Git 工作树顶层：不能证明它是专用独立区'] }
      }
      const suspendedGit = await gitIdentityOf(suspendedReal)
      if (!suspendedGit.ok) return { ok: false, problems: [`被暂停片不是可读的 Git 工作区：${suspendedGit.problem}`] }
      if (interruptGit.common === suspendedGit.common || pathsOverlap(interruptGit.common, suspendedGit.common)) {
        return { ok: false, problems: ['插队区和被暂停片共用 Git 元数据（同一 git common dir）：不能算独立写区'] }
      }
      if (interruptGit.top === suspendedGit.top || pathsOverlap(interruptGit.top, suspendedGit.top)) {
        return { ok: false, problems: ['插队区和被暂停片指向同一个 Git 工作树：不能算独立写区'] }
      }
      for (const item of mainChecks) {
        const mainGit = await gitIdentityOf(item.real)
        if (!mainGit.ok) continue
        if (mainGit.common === interruptGit.common || pathsOverlap(mainGit.common, interruptGit.common)) {
          return { ok: false, problems: [`插队区和主工作区（${item.root}）共用 Git 元数据：不能算独立写区`] }
        }
        if (mainGit.top === interruptGit.top || pathsOverlap(mainGit.top, interruptGit.top)) {
          return { ok: false, problems: [`插队区和主工作区（${item.root}）指向同一个 Git 工作树：不能算独立写区`] }
        }
      }
      // Common trusted baseline: the real Git commit both work trees start from. `deliveryV2.baseline.head`
      // is the work-tree HEAD recorded when the paused Slice started (`pilotHead = worktreeHeadOf(root)`
      // in slice-actions.js), so it is a commit of the source workspace repository. `slice.snapshots.base`
      // (and `deliveryV2.baseline.base`) is the plugin's internal snapshot-library commit in
      // `.snapshots/<workspace>`; it is not a commit of the real repositories and is never used here.
      // The interrupting Slice is still `planned`, so the paused Slice's recorded real baseline is the
      // shared starting point both registered areas must contain.
      const pausedBaseline = isPlainObject(suspendedSlice?.deliveryV2?.baseline) ? suspendedSlice.deliveryV2.baseline : null
      const realHead = textOf(pausedBaseline?.head).toLowerCase()
      const headState = textOf(pausedBaseline?.headState)
      if (headState !== 'commit' || !/^[0-9a-f]{40}$/.test(realHead)) {
        return { ok: false, problems: ['被暂停片没有登记真实 Git 共同基准提交（deliveryV2.baseline.head/headState 需为 commit）：不能证明共同基准'] }
      }
      const commit = realHead
      const snapshotBase = textOf(suspendedSlice?.snapshots?.base).toLowerCase()
      const requestedCommit = textOf(request.baseline?.commit).toLowerCase()
      if (requestedCommit !== '' && requestedCommit !== commit && requestedCommit !== snapshotBase) {
        return { ok: false, problems: ['调用方给的基准提交和被暂停片登记的真实共同基准（deliveryV2.baseline.head）不一致：不是同一个共同基准'] }
      }
      if (snapshotBase !== '' && textOf(pausedBaseline?.base) !== '' && textOf(pausedBaseline.base).toLowerCase() !== snapshotBase) {
        return { ok: false, problems: ['被暂停片的快照基准（snapshots.base）和 deliveryV2.baseline.base 不一致：基准记录损坏'] }
      }
      for (const [label, root] of [['插队区', interruptReal], ['被暂停片', suspendedReal]]) {
        try {
          await runGit(['cat-file', '-e', `${commit}^{commit}`], { cwd: root })
          await runGit(['merge-base', '--is-ancestor', commit, 'HEAD'], { cwd: root })
        } catch (error) {
          return { ok: false, problems: [`共同基准提交在${label}里读不出来或不是当前 HEAD 的祖先（${String(error?.message ?? error)}）`] }
        }
      }
      const interruptDigest = await baselineTreeDigestOf({ root: interruptReal, commit })
      if (!interruptDigest.ok) return { ok: false, problems: [`插队区的共同基准树摘要读不出来：${interruptDigest.problem}`] }
      const suspendedDigest = await baselineTreeDigestOf({ root: suspendedReal, commit })
      if (!suspendedDigest.ok) return { ok: false, problems: [`被暂停片的共同基准树摘要读不出来：${suspendedDigest.problem}`] }
      if (interruptDigest.digest !== suspendedDigest.digest) {
        return { ok: false, problems: ['插队区和被暂停片在共同基准提交上的树内容不一致：不是同一个共同基准'] }
      }
      const isolationId = `SUSISO-${randomUUID()}`
      const baseline = {
        id: `BL-${commit.slice(0, 12)}-${interruptDigest.digest.slice(0, 12)}`,
        commit,
        sha256: interruptDigest.digest
      }
      const provedAt = nowIsoOf(now)
      const proof = {
        sharedWithMain: false,
        areaRoot: textOf(registeredInterrupt.root),
        workspaceName: interruptName,
        baseline,
        isolationId,
        provedAt,
        evidence: {
          moduleDir,
          moduleRef: dirKeyOf(moduleDir),
          planGeneration,
          suspensionId,
          suspendedSliceId,
          interruptId,
          interruptRoot: textOf(registeredInterrupt.root),
          interruptReal: normalizedReal(interruptReal),
          interruptGitTop: interruptGit.top,
          interruptGitCommon: interruptGit.common,
          suspendedRoot: textOf(registeredSuspended.root),
          suspendedReal: normalizedReal(suspendedReal),
          suspendedGitCommon: suspendedGit.common,
          baselineCommit: commit,
          baselineTreeSha256: interruptDigest.digest,
          baselineSource: 'suspended-slice.deliveryV2.baseline.head',
          baselineHeadState: headState,
          snapshotBase,
          requestedBaseline: requestedCommit,
          commitInBoth: true,
          mainRootsChecked: mainChecks
        }
      }
      const written = await store.mutate((state) => {
        state.isolations[suspensionId] = {
          ...clone(proof),
          suspensionId,
          moduleDir,
          moduleRef: dirKeyOf(moduleDir),
          planGeneration,
          suspendedSliceId,
          interruptId,
          at: provedAt
        }
        return { ok: true }
      })
      if (written.ok !== true) return { ok: false, problems: [`独立区证明没有落盘（${written.problem}）`] }
      return { ok: true, proof }
    } catch (error) {
      return { ok: false, problems: [`独立区证明没有完成（${String(error?.message ?? error)}）`] }
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * 5) verifyResume: re-read the protected scene, permission, budget and evidence item by item.
   * ---------------------------------------------------------------------------------------------- */
  async function verifyResume(request = {}) {
    const problems = []
    const checks = []
    const addCheck = (id, ok, evidence, problem = '') => {
      const clean = isPlainObject(evidence) && Object.keys(evidence).length > 0 ? evidence : { checked: true }
      checks.push({ id, ok: ok === true, evidence: clean })
      if (ok !== true && problem !== '') problems.push(problem)
    }
    try {
      const moduleDir = textOf(request.moduleDir)
      const sliceId = textOf(request.sliceId)
      const suspensionId = textOf(request.suspensionId)
      const interruptId = textOf(request.interruptId)
      const planGeneration = Number.isSafeInteger(request.planGeneration) ? request.planGeneration : 0
      const revision = Number.isSafeInteger(request.revision) ? request.revision : -1
      const module = await readModule(moduleDir)
      const slice = sliceOfModule(module, sliceId)
      const record = isPlainObject(slice?.suspension) ? slice.suspension : null
      if (generationOf(module) !== planGeneration) problems.push('模块计划代次和恢复核对请求不一致')
      if (module.revision !== revision) problems.push(`模块版本（${module.revision}）和这次核对要求的版本（${revision}）不一致`)
      if (record === null || textOf(record.id) !== suspensionId) problems.push('模块记录里没有这次挂起编号的挂起记录')
      if (record !== null && textOf(record.interruptId) !== interruptId) problems.push('挂起记录的插队片和恢复核对请求不一致')
      const status = textOf(record?.status)
      if (status !== 'suspended' && status !== 'stopping') problems.push(`挂起记录状态「${status || '未写'}」不是可恢复的 suspended/stopping`)
      const snapshot = isPlainObject(request.snapshot) ? request.snapshot : (isPlainObject(record?.snapshot) ? record.snapshot : null)
      const snapshotProblems = record !== null && slice !== null && snapshot !== null
        ? snapshotConflictProblemsOf(snapshot, module, slice)
        : ['没有可核对的暂停现场快照（挂起记录损坏）']
      const currentSnapshot = protectionSnapshotOf(module, slice)

      // permission: the persistent authorization still holds for this slice/execution root.
      let permissionOk = false
      let permissionEvidence = {}
      const hold = env?.holdAuthority
      if (hold && typeof hold.currentSync === 'function') {
        try {
          const answer = hold.currentSync({ installation, scope: { moduleRef: dirKeyOf(moduleDir), planGeneration } })
          if (isPlainObject(answer) && answer.ok === true && Array.isArray(answer.held)) {
            const controlled = slice !== null && isPlainObject(slice.deliveryV2)
            if (controlled) {
              const start = answer.held.find((item) => isPlainObject(item)
                && textOf(item.kind) === 'start-confirmation'
                && (textOf(item.sliceId) === '' || textOf(item.sliceId) === sliceId))
              const executionRootId = textOf(start?.executionRootId) || textOf(answer.executionRoots?.[textOf(start?.id)])
              permissionOk = start !== undefined && executionRootId !== '' && textOf(start.state) !== 'revoked'
              permissionEvidence = {
                controlled: true,
                held: answer.held.length,
                startId: textOf(start?.id),
                technicalRootId: textOf(start?.subject?.rootId),
                executionRootId
              }
              if (!permissionOk) problems.push('受控片的开工确认或已配对执行根不在当前持久授权里（已撤权或未配对）')
            } else {
              permissionOk = textOf(module.closedAt) === ''
              permissionEvidence = { controlled: false, moduleOpen: permissionOk }
              if (!permissionOk) problems.push('模块已经关闭：不能恢复旧路片')
            }
          } else {
            permissionEvidence = { error: textOf(answer?.problem) || '持久授权读取失败' }
            problems.push(`读不到当前持久授权（${permissionEvidence.error}）`)
          }
        } catch (error) {
          permissionEvidence = { error: String(error?.message ?? error) }
          problems.push(`读取当前持久授权失败（${permissionEvidence.error}）`)
        }
      } else {
        permissionEvidence = { error: '没有 holdAuthority' }
        problems.push('没有受信持久记录端口（holdAuthority.currentSync）：不能核对权限')
      }
      addCheck('permission', permissionOk, permissionEvidence, '')

      // dependency: dependsOn unchanged.
      const dependencyOk = snapshot !== null && digestOf(currentSnapshot.dependsOn) === digestOf(Array.isArray(snapshot.dependsOn) ? snapshot.dependsOn : [])
      addCheck('dependency', dependencyOk, {
        before: Array.isArray(snapshot?.dependsOn) ? snapshot.dependsOn : null,
        now: currentSnapshot.dependsOn
      }, dependencyOk ? '' : '原片依赖 dependsOn 变了')

      // scope: scope, workspace and plan generation unchanged.
      const scopeOk = snapshot !== null
        && digestOf(currentSnapshot.scope) === digestOf(Array.isArray(snapshot.scope) ? snapshot.scope : [])
        && currentSnapshot.workspace === textOf(snapshot.workspace)
        && normalizedReal(currentSnapshot.workspaceRoot) === normalizedReal(textOf(snapshot.workspaceRoot))
        && currentSnapshot.workspaceVcs === textOf(snapshot.workspaceVcs)
        && currentSnapshot.planGeneration === snapshot.planGeneration
      addCheck('scope', scopeOk, {
        scopeDigest: digestOf(currentSnapshot.scope),
        workspace: currentSnapshot.workspace,
        workspaceRoot: currentSnapshot.workspaceRoot,
        workspaceVcs: currentSnapshot.workspaceVcs,
        planGeneration: currentSnapshot.planGeneration,
        beforePlanGeneration: snapshot?.planGeneration ?? null
      }, scopeOk ? '' : '原片范围 scope、登记工作区或计划代次变了')

      // input: protected core records (design, budget, checks, reviews, reports, evidence) unchanged.
      const inputOk = snapshot !== null && currentSnapshot.coreDigest === textOf(snapshot.coreDigest)
      addCheck('input', inputOk, {
        coreDigest: currentSnapshot.coreDigest,
        beforeCoreDigest: textOf(snapshot?.coreDigest),
        sliceStatus: currentSnapshot.sliceStatus,
        budget: isPlainObject(slice?.budget) ? clone(slice.budget) : (slice?.budget ?? null)
      }, inputOk ? '' : '原片的受保护记录（设计/预算/检查/审查/报告/证据等）变了')

      // baseline: snapshots/base unchanged.
      const baselineOk = snapshot !== null
        && currentSnapshot.baselineDigest === textOf(snapshot.baselineDigest)
        && currentSnapshot.base === textOf(snapshot.base)
        && currentSnapshot.base !== ''
      addCheck('baseline', baselineOk, {
        base: currentSnapshot.base,
        beforeBase: textOf(snapshot?.base),
        baselineDigest: currentSnapshot.baselineDigest,
        beforeBaselineDigest: textOf(snapshot?.baselineDigest)
      }, baselineOk ? '' : '原片底稿/基线快照（snapshots / base）变了')

      // evidence: stop evidence, seal, isolation proof, release record and handover consistency.
      const stateRead = store.readSync()
      const state = stateRead.ok ? stateRead.state : null
      const sealRecord = state === null ? null : state.seals[suspensionId]
      const sealOk = isPlainObject(sealRecord)
        && textOf(sealRecord.sliceId) === sliceId
        && sealRecord.planGeneration === planGeneration
        && dirKeyOf(sealRecord.moduleDir) === dirKeyOf(moduleDir)
        && textOf(sealRecord.id) === textOf(record?.sealId)
      const stopEvidence = record?.stopEvidence
      const stopOk = isPlainObject(stopEvidence) && stopEvidence.complete === true
        && Array.isArray(stopEvidence.covered)
        && REQUIRED_QUIESCE_COVERAGE.every((item) => stopEvidence.covered.includes(item))
      const writeArea = record?.writeArea
      const isolation = state === null ? null : state.isolations[suspensionId]
      const writeAreaOk = status === 'suspended'
        ? (isPlainObject(writeArea) && writeArea.sharedWithMain === false
          && isPlainObject(writeArea.baseline) && textOf(writeArea.baseline.commit) !== ''
          && textOf(writeArea.baseline.sha256) !== '' && textOf(writeArea.isolationId) !== ''
          && isPlainObject(isolation) && textOf(isolation.isolationId) === textOf(writeArea.isolationId))
        : true
      const handover = isPlainObject(request.handover) ? request.handover
        : (isPlainObject(record?.handover) ? record.handover : null)
      let handoverEvidence = null
      let handoverOk = true
      if (handover !== null) {
        const releaseRecord = state === null ? null : state.releases[textOf(handover.operationId)]
        const handoverSealOk = textOf(handover.sealId) === textOf(sealRecord?.id)
        const releasedOk = textOf(handover.state) === 'released'
          ? (isPlainObject(releaseRecord) && textOf(releaseRecord.state) === 'released'
            && textOf(releaseRecord.sealId) === textOf(handover.sealId)
            && textOf(releaseRecord.suspensionId) === suspensionId)
          : true
        handoverOk = handoverSealOk && releasedOk
        handoverEvidence = {
          operationId: textOf(handover.operationId),
          sealId: textOf(handover.sealId),
          state: textOf(handover.state),
          releaseState: textOf(releaseRecord?.state) || '',
          handoverSealOk,
          releasedOk
        }
        if (!handoverOk) problems.push('交权待核/释放记录和当前封条不一致')
      }
      const evidenceOk = stateRead.ok && sealOk && handoverOk && writeAreaOk
        && (status === 'suspended' ? stopOk : true)
      addCheck('evidence', evidenceOk, {
        stateReadable: stateRead.ok,
        sealId: textOf(sealRecord?.id),
        sealOk,
        stopEvidenceComplete: status === 'suspended' ? stopOk : null,
        writeAreaOk,
        handover: handoverEvidence,
        snapshotProblems
      }, evidenceOk ? '' : '挂起/停写/独立区/交权证据不完整或与当前记录不一致')

      // interrupt-handover: the interrupting Slice handed control back (or never started when cancelling stopping).
      const interruptSlice = sliceOfModule(module, interruptId)
      const marker = isPlainObject(interruptSlice?.interruption) ? interruptSlice.interruption : null
      let interruptOk = false
      let interruptEvidence = {}
      if (status === 'suspended') {
        const interruptStatus = textOf(interruptSlice?.status)
        const interruptAttempts = Array.isArray(interruptSlice?.deliveryV2?.attempts) ? interruptSlice.deliveryV2.attempts : []
        const inFlight = interruptAttempts.filter((attempt) => isPlainObject(attempt) && IN_FLIGHT_ATTEMPT_STATUSES.includes(textOf(attempt.status)))
        interruptOk = interruptSlice !== null
          && HANDED_BACK_STATUSES.includes(interruptStatus)
          && inFlight.length === 0
          && (marker === null || textOf(marker.suspensionId) === suspensionId)
        interruptEvidence = {
          interruptId,
          status: interruptStatus,
          inFlightAttempts: inFlight.length,
          markerSuspensionId: textOf(marker?.suspensionId)
        }
        if (!interruptOk) problems.push('插队片还没有交权（状态/在途尝试/插队凭证不满足恢复条件）')
      } else {
        const started = interruptSlice !== null && (textOf(interruptSlice.status) !== 'planned' || (Array.isArray(interruptSlice.deliveryV2?.attempts) && interruptSlice.deliveryV2.attempts.length > 0))
        interruptOk = interruptSlice !== null && !started && marker === null
        interruptEvidence = {
          interruptId,
          status: textOf(interruptSlice?.status),
          started,
          markerPresent: marker !== null
        }
        if (!interruptOk) problems.push('停写待核阶段取消挂起时，插队片必须从未开工且没有插队凭证')
      }
      const reported = isPlainObject(request.interrupt) ? request.interrupt : null
      if (reported !== null) {
        const reportedStatus = textOf(reported.status)
        const reportedAttempts = Array.isArray(reported.lastAttemptIds) ? reported.lastAttemptIds : null
        const actualAttempts = Array.isArray(interruptSlice?.deliveryV2?.attempts) ? interruptSlice.deliveryV2.attempts.map((a) => textOf(a?.attemptId)).filter(Boolean) : []
        if (reportedStatus !== '' && reportedStatus !== textOf(interruptSlice?.status)) {
          interruptOk = false
          problems.push('调用方转来的插队片状态和模块记录不一致')
        }
        if (reportedAttempts !== null && digestOf(reportedAttempts.map(String)) !== digestOf(actualAttempts)) {
          interruptOk = false
          problems.push('调用方转来的插队片尝试列表和模块记录不一致')
        }
        interruptEvidence.reportedStatus = reportedStatus
      }
      addCheck('interrupt-handover', interruptOk, interruptEvidence, '')

      // Any snapshot conflict names the differing item, even when the per-item checks already failed.
      for (const conflict of snapshotProblems) {
        if (!problems.includes(conflict)) problems.push(conflict)
      }
      const allOk = problems.length === 0
        && checks.length === REQUIRED_RESUME_CHECKS.length
        && checks.every((item) => item.ok === true)
      const checkedAt = nowIsoOf(now)
      const evidence = {
        moduleDir,
        moduleRef: dirKeyOf(moduleDir),
        planGeneration,
        revision: module.revision,
        suspensionId,
        interruptId,
        checkedAt,
        checks: Object.fromEntries(checks.map((item) => [item.id, item.ok === true])),
        snapshotProblems: snapshotProblems.length
      }
      if (allOk) return { ok: true, checks, evidence }
      return { ok: false, conflict: true, problems: [...new Set(problems)], checks, evidence }
    } catch (error) {
      const message = `恢复核对没有完成（${String(error?.message ?? error)}）`
      const fallbackChecks = REQUIRED_RESUME_CHECKS.map((id) => ({ id, ok: false, evidence: { error: message } }))
      return {
        ok: false,
        conflict: true,
        problems: [...new Set([...problems, message])],
        checks: checks.length > 0 ? checks : fallbackChecks,
        evidence: { checkedAt: nowIsoOf(now), error: message }
      }
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * 6) finalCheck: synchronous re-check inside the module lock only (no await, no child process).
   * ---------------------------------------------------------------------------------------------- */
  function finalCheck(request = {}) {
    try {
      const moduleDir = textOf(request.moduleDir)
      const sliceId = textOf(request.sliceId)
      const suspensionId = textOf(request.suspensionId)
      const interruptId = textOf(request.interruptId)
      const moduleName = textOf(request.moduleName)
      const planGeneration = Number.isSafeInteger(request.planGeneration) ? request.planGeneration : 0
      const phase = textOf(request.phase)
      if (dirKeyOf(moduleDir) === '' || sliceId === '' || suspensionId === '' || interruptId === '' || planGeneration < 1) {
        return fail('同步末核缺少模块目录、片、挂起编号、插队片或计划代次')
      }
      if (!['suspend', 'resume-handover', 'resume'].includes(phase)) return fail(`未知的同步末核阶段：${phase || '未写'}`)
      const loaded = store.readSync()
      if (!loaded.ok) return fail(loaded.problem)
      const state = loaded.state
      let disk = null
      try {
        disk = JSON.parse(readFileSync(join(moduleDir, 'module.json'), 'utf8'))
      } catch (error) {
        return fail(`同步末核读不到锁内模块记录（${String(error?.message ?? error)}）`)
      }
      if (!isPlainObject(disk) || disk.revision !== request.revision) {
        return fail(`锁内模块版本（${String(disk?.revision)}）和这次末核要求的版本（${String(request.revision)}）不一致`)
      }
      if (generationOf(disk) !== planGeneration || textOf(disk.module) !== moduleName) {
        return fail('锁内模块的模块名或计划代次和这次末核不一致')
      }
      const diskSlice = sliceOfModule(disk, sliceId)
      const diskRecord = isPlainObject(diskSlice?.suspension) ? diskSlice.suspension : null
      if (diskRecord === null || textOf(diskRecord.id) !== suspensionId || textOf(diskRecord.interruptId) !== interruptId) {
        return fail('锁内挂起记录不是这次末核的挂起/插队片')
      }
      const nextModule = request.nextModule
      const nextSlice = request.nextSlice
      if (!isPlainObject(nextModule) || !isPlainObject(nextSlice)) return fail('同步末核没有收到准备好的下一版记录')
      if (nextModule.revision !== request.nextRevision || request.nextRevision !== request.revision + 1) {
        return fail('同步末核的下一版版本不是当前版本加一')
      }
      if (generationOf(nextModule) !== planGeneration || textOf(nextModule.module) !== moduleName || textOf(nextSlice.id) !== sliceId) {
        return fail('同步末核的下一版模块/片和这次末核不一致')
      }
      const sealRecord = state.seals[suspensionId]
      if (!isPlainObject(sealRecord) || textOf(sealRecord.sliceId) !== sliceId
        || sealRecord.planGeneration !== planGeneration || dirKeyOf(sealRecord.moduleDir) !== dirKeyOf(moduleDir)) {
        return fail('没有匹配这次挂起/模块/代次的持久封条')
      }
      const nextRecord = isPlainObject(nextSlice.suspension) ? nextSlice.suspension : null
      if (phase === 'suspend') {
        if (textOf(diskRecord.status) !== 'stopping') return fail('锁内挂起记录已经不是 stopping，不能发布 suspended')
        if (nextRecord === null || textOf(nextRecord.id) !== suspensionId || textOf(nextRecord.status) !== 'suspended') {
          return fail('下一版挂起记录不是这次挂起的 suspended')
        }
        if (textOf(nextRecord.sealId) !== textOf(sealRecord.id)) return fail('下一版挂起记录的封条和持久封条不一致')
        const conflicts = snapshotConflictProblemsOf(nextRecord.snapshot, nextModule, nextSlice)
        if (conflicts.length > 0) return fail(`锁内现场冲突：${conflicts.join('；')}`)
        const stop = nextRecord.stopEvidence
        if (!isPlainObject(stop) || stop.complete !== true || !Array.isArray(stop.covered)
          || !REQUIRED_QUIESCE_COVERAGE.every((item) => stop.covered.includes(item))) {
          return fail('下一版挂起记录没有完整的停写证据（writers/background/processes）')
        }
        const writeArea = nextRecord.writeArea
        if (!isPlainObject(writeArea) || writeArea.sharedWithMain !== false
          || !isPlainObject(writeArea.baseline) || textOf(writeArea.baseline.commit) === ''
          || textOf(writeArea.baseline.sha256) === '' || textOf(writeArea.isolationId) === '') {
          return fail('下一版挂起记录没有完整的独立区/共同基准证明')
        }
        const isolation = state.isolations[suspensionId]
        if (!isPlainObject(isolation) || textOf(isolation.isolationId) !== textOf(writeArea.isolationId)) {
          return fail('独立区证明和持久记录里的证明编号不一致')
        }
        const interruptSlice = sliceOfModule(nextModule, interruptId)
        const marker = isPlainObject(interruptSlice?.interruption) ? interruptSlice.interruption : null
        if (marker === null || textOf(marker.suspensionId) !== suspensionId) {
          return fail('下一版没有给插队片写下这次挂起的插队凭证')
        }
        return { ok: true }
      }
      if (phase === 'resume-handover') {
        if (textOf(diskRecord.status) !== 'suspended' && textOf(diskRecord.status) !== 'stopping') {
          return fail('锁内挂起记录不是 suspended/stopping，不能登记恢复交权')
        }
        if (nextRecord === null) return fail('下一版没有挂起记录，不能登记交权待核')
        const nextHandover = isPlainObject(nextRecord.handover) ? nextRecord.handover : null
        const reported = isPlainObject(request.nextHandover) ? request.nextHandover : null
        if (nextHandover === null || textOf(nextHandover.state) !== 'pending'
          || textOf(nextHandover.operationId) === '' || textOf(nextHandover.sealId) !== textOf(sealRecord.id)) {
          return fail('下一版的交权待核记录不完整或没有绑定原封条')
        }
        if (reported !== null && (textOf(reported.operationId) !== textOf(nextHandover.operationId)
          || textOf(reported.sealId) !== textOf(nextHandover.sealId))) {
          return fail('调用方转来的交权待核记录和下一版不一致')
        }
        return { ok: true }
      }
      // phase === 'resume'
      const handover = isPlainObject(request.handover) ? request.handover : null
      if (handover === null || textOf(handover.state) !== 'released'
        || textOf(handover.operationId) === '' || textOf(handover.sealId) !== textOf(sealRecord.id)) {
        return fail('恢复末核缺少已释放的交权记录或封条对不上')
      }
      if (Object.hasOwn(nextSlice, 'suspension') && nextSlice.suspension !== null && nextSlice.suspension !== undefined) {
        return fail('下一版仍带挂起记录，不能发布恢复')
      }
      const release = state.releases[textOf(handover.operationId)]
      if (!isPlainObject(release) || textOf(release.state) !== 'released'
        || textOf(release.sealId) !== textOf(sealRecord.id)
        || textOf(release.suspensionId) !== suspensionId
        || textOf(release.moduleRef) !== dirKeyOf(moduleDir)) {
        return fail('没有匹配这次交权号与封条的持久释放记录')
      }
      const history = Array.isArray(nextSlice.suspensionHistory) ? nextSlice.suspensionHistory : []
      const entry = history.find((item) => isPlainObject(item) && textOf(item.id) === suspensionId)
      if (entry === undefined) return fail('下一版没有写入这次挂起的历史记录')
      return { ok: true }
    } catch (error) {
      return fail(`同步末核失败（${String(error?.message ?? error)}）`)
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * 7) release: idempotent by the same hand-over operation id, only for a matching seal and approval.
   * ---------------------------------------------------------------------------------------------- */
  async function release(request = {}) {
    try {
      const moduleDir = textOf(request.moduleDir)
      const moduleName = textOf(request.moduleName)
      const planGeneration = Number.isSafeInteger(request.planGeneration) ? request.planGeneration : 0
      const sliceId = textOf(request.sliceId)
      const suspensionId = textOf(request.suspensionId)
      const interruptId = textOf(request.interruptId)
      const sealId = textOf(request.sealId)
      const operationId = textOf(request.operationId)
      const approvalId = textOf(request.approvalId)
      if (dirKeyOf(moduleDir) === '' || sliceId === '' || suspensionId === '' || interruptId === '' || sealId === '' || operationId === '' || approvalId === '' || planGeneration < 1) {
        return fail('释放请求缺少模块/片/挂起/插队片/封条/交权号/审批身份', { released: false })
      }
      const loaded = store.readSync()
      if (!loaded.ok) return fail(loaded.problem, { released: false })
      const state = loaded.state
      // Idempotent retry: the same hand-over operation id already released this exact seal (even after
      // the resumed state was published and the suspension record is history) confirms the same result.
      const existing = state.releases[operationId]
      if (isPlainObject(existing)) {
        if (textOf(existing.sealId) === sealId && textOf(existing.suspensionId) === suspensionId
          && textOf(existing.moduleRef) === dirKeyOf(moduleDir) && textOf(existing.approvalId) === approvalId
          && textOf(existing.state) === 'released') {
          return { ok: true, released: true, alreadyReleased: true, release: clone(existing) }
        }
        return fail('同一交权号已经用于另一个封条、挂起或审批：不能重复释放', { released: false })
      }
      const approval = state.approvals[approvalId]
      if (!isPlainObject(approval) || textOf(approval.kind) !== 'resume'
        || dirKeyOf(approval.moduleDir) !== dirKeyOf(moduleDir) || textOf(approval.sliceId) !== sliceId) {
        return fail('没有匹配这次恢复的本人审批记录', { released: false })
      }
      const module = await readModule(moduleDir)
      if (generationOf(module) !== planGeneration) return fail('模块计划代次和释放请求不一致', { released: false })
      if (moduleName !== '' && textOf(module.module) !== moduleName) return fail('模块名和释放请求不一致', { released: false })
      const slice = sliceOfModule(module, sliceId)
      const record = isPlainObject(slice?.suspension) ? slice.suspension : null
      if (record === null || textOf(record.id) !== suspensionId || textOf(record.interruptId) !== interruptId) {
        return fail('模块记录里没有这次挂起/插队片的挂起记录：不能释放', { released: false })
      }
      if (textOf(record.status) !== 'suspended' && textOf(record.status) !== 'stopping') {
        return fail('挂起记录状态不是 suspended/stopping：不能释放', { released: false })
      }
      const handover = isPlainObject(record.handover) ? record.handover : null
      if (handover === null || textOf(handover.operationId) !== operationId || textOf(handover.sealId) !== sealId) {
        return fail('模块记录里的交权待核和这次释放的交权号/封条对不上', { released: false })
      }
      if (textOf(handover.approvalId) !== approvalId) {
        return fail('交权待核绑定的审批身份和这次释放不一致', { released: false })
      }
      const sealRecord = state.seals[suspensionId]
      if (!isPlainObject(sealRecord) || textOf(sealRecord.id) !== sealId
        || textOf(sealRecord.sliceId) !== sliceId || sealRecord.planGeneration !== planGeneration
        || dirKeyOf(sealRecord.moduleDir) !== dirKeyOf(moduleDir)) {
        return fail('没有匹配这次交权号/封条/模块/代次的持久封条', { released: false })
      }
      const at = nowIsoOf(now)
      const releaseRecord = {
        operationId,
        sealId,
        suspensionId,
        moduleDir,
        moduleRef: dirKeyOf(moduleDir),
        planGeneration,
        sliceId,
        interruptId,
        outcome: textOf(request.outcome),
        approvalId,
        state: 'released',
        releasedAt: at
      }
      const written = await store.mutate((s) => {
        const already = s.releases[operationId]
        if (isPlainObject(already)) return { ok: false, existing: already }
        const liveSeal = s.seals[suspensionId]
        if (!isPlainObject(liveSeal) || textOf(liveSeal.id) !== sealId) return { ok: false, problem: '锁内封条和这次释放不一致' }
        liveSeal.state = 'released'
        liveSeal.releasedAt = at
        liveSeal.releaseOperationId = operationId
        s.releases[operationId] = releaseRecord
        return { ok: true }
      })
      if (written.ok !== true) {
        if (isPlainObject(written.existing)) {
          const race = written.existing
          if (textOf(race.sealId) === sealId && textOf(race.state) === 'released') {
            return { ok: true, released: true, alreadyReleased: true, release: clone(race) }
          }
          return fail('同一交权号已经用于另一个封条或挂起：不能重复释放', { released: false })
        }
        return fail(textOf(written.problem) || '释放记录没有落盘', { released: false })
      }
      return { ok: true, released: true, release: clone(releaseRecord) }
    } catch (error) {
      return fail(`释放没有完成（${String(error?.message ?? error)}）`, { released: false })
    }
  }

  const deliverySuspension = {
    approve,
    seal,
    quiesce,
    proveInterruptArea,
    verifyResume,
    finalCheck,
    release,
    source: 'host'
  }

  return {
    deliverySuspension,
    diagnostics: {
      storageDir,
      methods: Object.keys(deliverySuspension).filter((key) => key !== 'source')
    },
    dispose() {
      /* nothing is held beyond the durable state file; no listeners or timers */
    }
  }
}
