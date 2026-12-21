/**
 * The legacy-path write-area boundary of the built-in channel.
 *
 * The old path and the new protocol have to compete for the same exclusive right of one physical write
 * area. A one-shot read-only check ("the area looks empty") is not a credential to enter it, and an old
 * execution nobody registered stays invisible to the new protocol. This module is the small adapter-side
 * part of that boundary: it decides which ordinary native dispatch has to hold the area, opens one atomic
 * occupation of the shared write-area authority for it, and releases that occupation only on the
 * authority's own proof that nothing can write any more.
 *
 * The hold and release calls use the module-level writer-hold contract of the shared authority: the
 * facts come from the trusted composition (`deliveryWriterGateFactsOf`), the areas come from the module
 * record itself, and the decision comes from the authority. Nothing here decides what a dispatch may
 * write, nothing here is an operating-system lock, and an answer the authority cannot give is never
 * treated as a free area. The protocol of a record never changes: an occupation opened here always
 * speaks the old protocol.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-legacy-writer
 */

import { randomUUID } from 'node:crypto'
import { isAbsolutePath } from '../config.js'
import { moduleWriteAreaOf } from './delivery-collaboration.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'

/** The protocol one occupation of this boundary speaks; it never becomes the new protocol. */
export const LEGACY_WRITER_PROTOCOL = 'legacy'

/** The authority methods an atomic occupation needs: one atomic claim and one proof-based release. */
const HOLD_METHODS = ['claim', 'release']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Why a gate answer refused, as one sentence. */
function gateProblemsOf(answer) {
  if (Array.isArray(answer?.problems) && answer.problems.length > 0) {
    return answer.problems.map((item) => String(item)).join('；')
  }
  if (textOf(answer?.problem) !== '') return textOf(answer.problem)
  return '没有给出原因'
}

/**
 * The shared write-area authority when it can open and release an occupation, or null.
 *
 * A gate that can only verify is a read-only observation, not an authority this boundary can hold
 * anything with; it is refused instead of being used as a stand-in.
 * @param gate - the write-area authority a trusted composition installed
 * @returns the gate, or null
 */
export function legacyWriterGateOf(gate) {
  return isPlainObject(gate) && HOLD_METHODS.every((method) => typeof gate[method] === 'function')
    ? gate
    : null
}

/**
 * Whether the legacy boundary of one installation is wired in both directions.
 *
 * The new protocol may only be opened on a write area whose old path is connected to the same
 * authority: without the authority there is no shared occupation, and without the trusted scope source
 * nobody can say which old execution may write the area, so an old writer would stay unregistered.
 * @param options - `{ gate, factsOf }`
 * @returns `{ wired, problems }`
 */
export function legacyWriterWiringOf({ gate = null, factsOf = null } = {}) {
  const problems = []
  if (legacyWriterGateOf(gate) === null) {
    problems.push('写区权威没有同时提供占用（claim）和释放（release）')
  }
  if (typeof factsOf !== 'function') {
    problems.push('组合没有接入旧路写区范围来源（legacyWriterFactsOf）')
  }
  return { wired: problems.length === 0, problems }
}

/**
 * What the trusted scope source answered about one ordinary native dispatch.
 *
 * `none` is the unchanged old path and has to be said explicitly: only an answer that names this
 * dispatch as one that writes no controlled area (an unrelated task, a read-only preparation) passes
 * through. `write` is a dispatch that may write a controlled area and has to hold it first. Everything
 * else - no answer at all, a thrown source, a shape that does not say - is `unknown` and is refused,
 * never passed through: silence is not a proof that nothing will be written.
 * @param answer - what the trusted scope source returned
 * @returns `'none'`, `'write'` or `'unknown'`
 */
export function legacyWriterScopeOf(answer) {
  if (!isPlainObject(answer)) return 'unknown'
  if (answer.write === false) return 'none'
  return answer.write === true ? 'write' : 'unknown'
}

/**
 * Why the scope of one old-path dispatch cannot be used, or an empty sentence.
 * @param scope - the scope the trusted source returned
 * @returns a Chinese sentence, or ''
 */
export function legacyWriterScopeProblemOf(scope) {
  const moduleDir = textOf(scope?.moduleDir)
  if (moduleDir === '') return '受信来源没有给出这次旧路派发所属的模块目录'
  if (!isAbsolutePath(moduleDir)) return `受信来源给出的旧路模块目录不是绝对路径：「${moduleDir}」`
  return ''
}

/**
 * Open or continue one occupation of the shared authority for an old-path execution.
 *
 * The call is atomic on the authority's side: another writer of the same physical resource - the new
 * protocol, another module, another root - either holds it and this claim is refused, or this claim
 * holds it and the other one has to prove that this execution stopped. Only a registration opens an
 * occupation, so the phase is `register` and no attempt id is carried. An answer that is not a usable
 * grant (no occupation id or no version to compare) is a refusal too.
 * @param options - `{ context, module, moduleDir, sliceId, session, requestId, taskId, attemptId, phase,
 *   intent, occupation, gateRequired }`; `context` carries `deliveryWriterGate` and
 *   `deliveryWriterGateFactsOf`
 * @returns `{ needed, ok, problems, occupation: { occupationId, version } | null, gate, facts }`
 */
export async function legacyWriterHoldOf({
  context = null, module = null, moduleDir = '', sliceId = '', session = '', requestId = '',
  taskId = '', attemptId = '', phase = 'register', intent = 'write', occupation = null, gateRequired = true
} = {}) {
  const gate = legacyWriterGateOf(context?.deliveryWriterGate)
  if (gate === null) {
    return gateRequired === false
      ? { needed: false, ok: true, problems: [], occupation: null, gate: null, facts: null }
      : {
        needed: true,
        ok: false,
        problems: ['没有安装能占用并释放旧路写区的写区权威（claim / release）'],
        occupation: null,
        gate: null,
        facts: null
      }
  }
  const problems = []
  const wantedSlice = textOf(sliceId)
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === wantedSlice) ?? null
  const area = moduleWriteAreaOf(module)
  if (area.complete !== true || area.roots.length === 0) {
    problems.push(`这个模块的写区读不出来（${area.problem || '没有可核对的登记工作区'}）`)
  }
  const wantedRequest = textOf(requestId)
  if (wantedRequest === '') problems.push('这次旧路写任务没有登记重试键（requestId）')
  if (textOf(session) === '') problems.push('这次旧路写任务没有宿主给出的执行会话')
  const factsOf = context?.deliveryWriterGateFactsOf
  let host = null
  if (typeof factsOf !== 'function') {
    problems.push('没有接入写区权威的宿主事实来源（deliveryWriterGateFactsOf）')
  } else {
    try {
      host = await factsOf({
        moduleDir: textOf(moduleDir),
        module,
        slice,
        sliceId: wantedSlice,
        planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
        session: textOf(session),
        taskId: textOf(taskId),
        attemptId: textOf(attemptId),
        requestId: wantedRequest,
        phase: textOf(phase),
        intent: textOf(intent)
      })
    } catch (error) {
      problems.push(`宿主事实来源读不出来（${String(error?.message ?? error)}）`)
    }
  }
  if (host !== null && typeof host === 'object') {
    const installation = host.installation
    if (!isPlainObject(installation)
      || textOf(installation.installId) === '' || textOf(installation.hostId) === '') {
      problems.push('宿主没有给出这次旧路写任务的安装身份（installId / hostId）')
    }
    if (!isPlainObject(host.authorization) || Object.keys(host.authorization).length === 0) {
      problems.push('宿主没有给出这次旧路写任务可核对的授权记录')
    }
  } else if (typeof factsOf === 'function') {
    problems.push('宿主事实来源没有给出这次旧路写任务的事实')
  }
  if (problems.length > 0) return { needed: true, ok: false, problems, occupation: null, gate: null, facts: null }
  const facts = {
    phase: textOf(phase) || 'register',
    intent: textOf(intent) || 'write',
    protocol: LEGACY_WRITER_PROTOCOL,
    requestId: wantedRequest,
    attemptId: '',
    moduleDir: textOf(moduleDir),
    sliceId: wantedSlice,
    taskId: textOf(taskId),
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    actor: { rootId: '', sessionId: textOf(session), executionId: '' },
    areas: [...area.roots],
    pathWhitelist: (Array.isArray(slice?.scope) ? slice.scope : []).map((item) => String(item)),
    installation: { installId: textOf(host.installation.installId), hostId: textOf(host.installation.hostId) },
    authorization: host.authorization
  }
  const known = textOf(occupation?.occupationId)
  if (known !== '' && Number.isInteger(occupation?.version)) {
    facts.occupationId = known
    facts.version = occupation.version
  }
  let answer = null
  try {
    answer = await gate.claim(facts)
  } catch (error) {
    return {
      needed: true,
      ok: false,
      problems: [`宿主写区权威调用失败：${String(error?.message ?? error)}`],
      occupation: null,
      gate: null,
      facts
    }
  }
  const occupationId = textOf(answer?.occupationId)
  const version = Number.isInteger(answer?.version) ? answer.version : null
  if (answer?.ok !== true || occupationId === '' || version === null) {
    return {
      needed: true,
      ok: false,
      problems: [`宿主写区权威没有放行这次旧路写任务：${gateProblemsOf(answer)}`],
      occupation: null,
      gate: answer ?? null,
      facts
    }
  }
  return { needed: true, ok: true, problems: [], occupation: { occupationId, version }, gate: answer, facts }
}

/**
 * Release one occupation, only on the authority's own proof that nothing can write any more.
 *
 * A refused, held or unknown answer is not a release: the occupation stays in the authority, so a
 * background process nobody can account for keeps the area closed to everybody else.
 * @param options - `{ context, moduleDir, sliceId, session, requestId, occupation }`
 * @returns `{ needed, ok, state, problems, gate }`
 */
export async function legacyWriterReleaseOf({
  context = null, moduleDir = '', sliceId = '', session = '', requestId = '', occupation = null
} = {}) {
  const gate = legacyWriterGateOf(context?.deliveryWriterGate)
  if (gate === null) {
    return { needed: true, ok: false, state: 'unknown', problems: ['没有安装能释放旧路写区的写区权威'], gate: null }
  }
  const occupationId = textOf(occupation?.occupationId)
  const version = Number.isInteger(occupation?.version) ? occupation.version : null
  if (occupationId === '' || version === null) {
    return {
      needed: true,
      ok: false,
      state: 'unknown',
      problems: ['没有可释放的旧路写区占用（occupationId / version）'],
      gate: null
    }
  }
  let answer = null
  try {
    answer = await gate.release({
      occupationId,
      version,
      requestId: textOf(requestId),
      moduleDir: textOf(moduleDir),
      sliceId: textOf(sliceId),
      actor: { sessionId: textOf(session) }
    })
  } catch (error) {
    return {
      needed: true,
      ok: false,
      state: 'unknown',
      problems: [`宿主写区权威调用失败：${String(error?.message ?? error)}`],
      gate: null
    }
  }
  const released = answer?.ok === true && textOf(answer?.state) === 'released'
  return {
    needed: true,
    ok: released,
    state: textOf(answer?.state) || 'unknown',
    problems: released ? [] : [`宿主写区权威没有释放这次旧路占用：${gateProblemsOf(answer)}`],
    gate: answer ?? null
  }
}

/** The comparison keys of one set of write-area roots. */
export function legacyWriterAreaKeysOf(areas) {
  const keys = []
  for (const area of Array.isArray(areas) ? areas : []) {
    const text = textOf(area)
    if (text === '' || !isAbsolutePath(text)) continue
    try {
      keys.push(pathKey(resolveAbsolute(text)))
    } catch {
      /* an unreadable root is simply not a key */
    }
  }
  return [...new Set(keys)].sort()
}

/** Whether two write-area root sets name the same physical area. */
export function sameLegacyWriterArea(left, right) {
  const first = legacyWriterAreaKeysOf(left)
  const second = legacyWriterAreaKeysOf(right)
  return first.length > 0 && first.length === second.length && first.every((key, index) => key === second[index])
}

/** Whether a continued hold is still the very occupation this process opened. */
export function sameLegacyWriterOccupation(left, right) {
  return textOf(left?.occupationId) !== '' && textOf(left?.occupationId) === textOf(right?.occupationId)
    && Number.isInteger(left?.version) && left.version === right?.version
}

/**
 * Why the trusted source did not prove that no unregistered writer can write one area right now.
 *
 * The shared authority only arbitrates requests that go through it, so an old execution that was
 * already running before the boundary was mounted is invisible to it. Opening the new protocol on such
 * an area would be a guess; this question is the one host fact that turns the guess into a proof, and
 * every other answer keeps the area closed.
 * @param answer - what the trusted source answered to the `unmanaged` question
 * @returns a Chinese sentence, or '' when the area is proven free of unregistered writers
 */
export function legacyWriterUnmanagedProblemOf(answer) {
  if (!isPlainObject(answer)) return '受信来源没有给出这个写区现存写者的清点结果'
  if (answer.complete !== true) return '受信来源没有证明这个写区现存写者的清点是完整的'
  if (!Array.isArray(answer.writers)) return '受信来源没有给出这个写区现存写者的清单'
  if (answer.writers.length > 0) {
    return `这个写区里还有 ${answer.writers.length} 个没登记进写区权威的写者`
  }
  return ''
}

/** A new retry key for one native dispatch the trusted source did not name one for. */
export function legacyWriterRequestIdOf(scope) {
  return textOf(scope?.requestId) || randomUUID()
}

/**
 * The Chinese refusal sentence of one refused old-path write dispatch.
 * @param result - the refused `legacyWriterHoldOf` result
 * @returns a sentence naming why nothing was handed to the native tool
 */
export function legacyWriterRefusalTextOf(result) {
  const why = Array.isArray(result?.problems) && result.problems.length > 0
    ? result.problems.join('；')
    : '可信宿主没有给出可以放行的写区依据'
  return `这次旧路写任务没有交给子智能体：${why}。`
    + '先确认写区里没有别的写者（新协议占用、别的模块或状态不明的执行），再重新派发；不要按旧消息重试。'
}
