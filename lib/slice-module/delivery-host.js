/**
 * Explicit host adapter of the isolated delivery pilot for the built-in channel.
 *
 * The plugin never installs this itself: a trusted composition (or an isolated exercise) calls
 * `installDeliveryPilotHost` with the pilot modules it selected, the very tool definitions it entrusts
 * to the pilot, and the project authorization judgement it already uses, and hands the returned
 * `toolOptions` to the existing tool factory. The adapter then listens to the host it was installed on
 * and does exactly three things around one controlled dispatch:
 *
 * - before an already-authorized subagent tool call reaches the host, it reserves the one start of the
 *   registered attempt with `updateModule`, so a repeated or concurrent dispatch of the same attempt
 *   reaches the original tool at most once. The permit is only written when the same module lock still
 *   sees the live authorization, the step and dependencies of the Slice, the delivery policy and the
 *   task book version that is actually about to be handed over; it never calls `startActivation` itself,
 *   never replaces the tool's checks (session visibility, depth, live model route, allowance) and never
 *   changes the tool's answer;
 * - from the host's own events caused by that very call it binds the child, the run and the accepted
 *   initial message to the registered attempt and persists the verified run on the attempt record. A
 *   child start, an initial insertion and the real claim of that insertion are three different host
 *   facts: only the insertion seen inside the granted call can be its initial input, only a claim of
 *   that same message can prove the child really took it, and only all four identities together may be
 *   persisted. A same-parent child, a parallel call, a follow-up message or an insertion nobody claimed
 *   never become this attempt's run;
 * - when the bound run ends with a closing message that really is a receipt for the registered original
 *   destination, it verifies that receipt identity before any byte is read and then reads the registered
 *   original exactly once, persisting that publish record. A closing message for another attempt, another
 *   version or another file is not publish evidence.
 *
 * The persisted facts are evidence only. The existing `started` / `receive` / `reconcile` paths read
 * them through the same seams and do the accounting: the first trusted start still spends the
 * reservation and arranges the one reminder, a receipt is still taken through the existing receipt and
 * provenance checks, and an attempt whose start cannot be proven keeps its reservation. Every write of
 * this adapter is also asked for the live project authorization inside its own module lock, so a grant
 * taken back after the dispatch was admitted never keeps changing the controlled account. Nothing here
 * ever answers "it did not start": a dispatch that was handed to the host without positive evidence
 * stays `unknown`.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-host
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import { isAbsolutePath } from '../config.js'
import { readModule } from './store.js'
import {
  deliveryPolicyOf, inputVersionProblemOf, isTeamDelivery
} from './delivery-contract.js'
import { dispatchInputOf, hostRunOf } from './delivery-binding.js'
import {
  authorizationFactsOf, authorizationProblemOf, authorizeWith, claimDispatchStart,
  dispatchDependencyProblemOf, dispatchStageOf, recordVerifiedPublish, recordVerifiedRun,
  verifyPublishedOriginal
} from './delivery-attempt.js'
import { createDeliveryStartSeam } from './delivery-witness.js'
import { createExternalDeliveryAdapter } from './delivery-external.js'
import { parseReceipt } from './receipt.js'
import { pathKey, resolveAbsolute, toSlash } from './fs-utils.js'
import { taskBookIssueOf } from './taskbook.js'

/** Error code the refusal result carries, so a host can tell a pilot refusal from a tool failure. */
export const DELIVERY_PILOT_REFUSED = 'DELIVERY_PILOT_REFUSED'

/**
 * Build the explicit external-channel adapter of the isolated delivery pilot.
 *
 * This is the only public entry of the external channel: a trusted composition calls it with the
 * module directories it selected and the same project-authorization judgement and host session
 * service the built-in pilot uses, then hands `toolOptions` to the slice module tool and
 * `externalToolOptions` to the external agent tool. A regular installation never calls it, so no
 * external dispatch is ever accounted by guess. The adapter holds the volatile publication credential;
 * a publication this process no longer remembers is only recovered through the `readPublication`
 * reader the same trusted composition injects (an exact per-job, read-only record source), and the
 * writable archive the external tool writes for diagnostics is never treated as that source. This
 * function creates no state file and signs nothing.
 * @param options - `{ modules, authorization, getSubagents, readPublication, now, logger }`;
 *   `modules` are the normalized absolute module directories of the exercise, `authorization` is the
 *   synchronous project judgement, `getSubagents` answers the host session service (both tools call it
 *   lazily), and `readPublication({ session, jobId })` is the optional trusted per-job record reader
 * @returns `{ adapter, toolOptions, externalToolOptions, moduleDirs, dispose }`
 */
export function installExternalDeliveryPilot({
  modules = [], authorization = null, getSubagents = null, readPublication = null,
  now = null, logger = null
} = {}) {
  const moduleDirs = moduleDirsOf(modules)
  if (typeof authorization !== 'function') {
    throw new Error('外部通道适配必须由受信调用方给出同步的项目授权判据；不传就不安装')
  }
  const subagentsOf = () => {
    try {
      return typeof getSubagents === 'function' ? getSubagents() : null
    } catch {
      return null
    }
  }
  const adapter = createExternalDeliveryAdapter({
    authorization,
    rootOf: async (agent) => {
      const service = subagentsOf()
      if (service === null || typeof service.rootOf !== 'function') return null
      try {
        return await service.rootOf(agent)
      } catch {
        return null
      }
    },
    readPublication,
    now,
    logger
  })
  return {
    adapter,
    moduleDirs: [...moduleDirs],
    toolOptions: {
      deliveryPilot: true,
      deliveryExternal: adapter,
      deliveryAuthorization: authorization
    },
    externalToolOptions: { deliveryExternal: adapter },
    dispose() {
      adapter.clear()
    }
  }
}

/** How many open dispatch observations / initial inputs one adapter keeps while they are addressable. */
const PENDING_LIMIT = 64

/** How many dispatch entries stay addressable after they settled, so late events can still bind. */
const ENTRY_LIMIT = 32

/** How many bound runs stay addressable for their terminal event. */
const BINDING_LIMIT = 64

/** The detail one message's content blocks carry, or an empty string. */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The plan generation of one module document, as the records count it. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** One Slice of a module document by id, or null. */
function sliceOf(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : [])
    .find((slice) => textOf(slice?.id) === wanted) ?? null
}

/** One attempt of one Slice by id, or null. */
function attemptOf(slice, attemptId) {
  const wanted = textOf(attemptId)
  if (wanted === '') return null
  return (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
    .find((attempt) => textOf(attempt?.attemptId) === wanted) ?? null
}

/** Remember one observation in a bounded table, newest last. */
function remember(map, key, value) {
  const id = textOf(key)
  if (id === '') return
  if (map.has(id)) map.delete(id)
  map.set(id, value)
  while (map.size > PENDING_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** One observation key of the host's accepted initial message: only this exact pair is one message. */
function messageKeyOf(childId, messageId) {
  return `${textOf(childId)}\u0000${textOf(messageId)}`
}

/** The refusal result one controlled dispatch gets instead of the original tool being entered. */
function refusalResult(reason) {
  const message = textOf(reason) || '这次受控派发没有开始'
  return {
    isError: true,
    error: { message, info: { name: 'DeliveryPilotRefusal', code: DELIVERY_PILOT_REFUSED } },
    content: [{ type: 'text', text: `Error: ${message}` }]
  }
}

/**
 * The module directories one explicit install really selected, normalized and validated.
 *
 * The pilot reads only these directories: they cannot be inferred from a dispatch text, and a relative
 * or unnormalized spelling is refused instead of being resolved against whatever the host's current
 * directory happens to be.
 * @param modules - the module directories an explicit install selected
 * @returns the normalized absolute directories
 */
function moduleDirsOf(modules) {
  const list = (Array.isArray(modules) ? modules : [modules])
    .map((dir) => textOf(dir)).filter((dir) => dir !== '')
  if (list.length === 0) {
    throw new Error('交付试点适配器至少要有一个宿主显式选择的模块目录；不传就不安装')
  }
  const normalized = []
  for (const dir of list) {
    if (!isAbsolutePath(dir)) {
      throw new Error(`交付试点适配器只接受显式的绝对模块目录，不会从派发正文里找模块；收到的是「${dir}」`)
    }
    const absolute = resolveAbsolute(dir)
    if (normalized.some((existing) => pathKey(existing) === pathKey(absolute))) continue
    normalized.push(absolute)
  }
  return normalized
}

/**
 * The issue of the task book file that is on disk right now, or null when it cannot be read.
 *
 * This is deliberately the bytes of the file instead of any value copied along in the request: a request
 * and a record can both still carry the old fingerprint after the file changed, so only the current
 * bytes tell what version would really be handed to the host. The bytes are read once, before the module
 * lock, and the shared resolver reports both the semantic fingerprint the writer issued and the full
 * digest of those bytes; the lock compares both with the record it is about to permit.
 * @param taskBookPath - the registered absolute task book path
 * @returns `{ kind, sha12, fileSha256 }`, or null
 */
async function currentTaskBookIssueOf(taskBookPath) {
  const file = resolveAbsolute(taskBookPath)
  let bytes = null
  try {
    bytes = await readFile(file)
  } catch {
    return null
  }
  return taskBookIssueOf(bytes, { channel: 'builtin' })
}

/**
 * Whether one instruction names the generated result destination of any attempt below a pilot module.
 *
 * The destination is what the registration generated and the task book never contains; a dispatch
 * instruction always writes it. This check does not need a readable record, so an instruction for a
 * generation whose attempt records were removed (a re-planned module) is still recognised as a dispatch
 * and refused instead of falling through to the ordinary tool.
 * @param text - the dispatch instruction
 * @param moduleDirs - the normalized module directories this pilot explicitly selected
 * @returns true when the instruction names such a destination
 */
function namesPilotDestination(text, moduleDirs) {
  const normalized = toSlash(String(text ?? '')).toLowerCase()
  if (normalized === '') return false
  if (!/\/results\/g\d+-a\d+\.json/.test(normalized)) return false
  return moduleDirs.some((dir) => normalized.includes(`${toSlash(dir).toLowerCase()}/`))
}

/**
 * Whether one closing message is shaped like a receipt at all.
 *
 * Prose from an ordinary child is never kept in the adapter's memory: only a message that already parses
 * as one JSON object can become publish evidence, and everything else is dropped before it is stored.
 * @param text - the closing assistant message
 * @returns true when the message is a receipt-shaped object
 */
function isReceiptLike(text) {
  try {
    return isPlainObject(parseReceipt(text))
  } catch {
    return false
  }
}

/**
 * Build the adapter. It owns no file of state: the module records are the truth and its tables only
 * connect host events that belong to one open dispatch.
 * @param options - `{ modules, toolNames, definitions, resolveDefinition, getSubagents, roots, authorization,
 *   now, logger }`; `modules` are the absolute module directories the trusted caller selected for the
 *   pilot (nothing else is ever read), `definitions` are the very tool definition objects the caller
 *   entrusts to the pilot (or `resolveDefinition` is the caller's trusted resolver for a name), `toolNames`
 *   optionally narrows the tool definition names allowed through, `getSubagents` answers the host's own
 *   session service, `roots` optionally limits the pilot to the named root sessions, `authorization` is
 *   the trusted caller's synchronous project authorization judgement, `now` is the clock and `logger`
 *   receives warnings only
 * @returns `{ toolOptions, host }`; `toolOptions` goes to the existing tool factory
 */
export function createDeliveryPilotHost({
  modules = [], toolNames = null, definitions = null, resolveDefinition = null,
  getSubagents = null, roots = null, authorization = null, now = null, logger = null
} = {}) {
  const moduleDirs = moduleDirsOf(modules)
  const trustedDefinitions = new Set((Array.isArray(definitions) ? definitions : [definitions])
    .filter((definition) => isPlainObject(definition) && textOf(definition.name) !== ''))
  const definitionResolver = typeof resolveDefinition === 'function' ? resolveDefinition : null
  if (trustedDefinitions.size === 0 && definitionResolver === null) {
    throw new Error('交付试点适配器必须绑定可信的工具 definition 对象或受信 resolver；只给名字不安装')
  }
  const trustedNames = new Set([...trustedDefinitions].map((definition) => textOf(definition.name)))
  const allowedTools = new Set((Array.isArray(toolNames) ? toolNames : (toolNames === null ? [] : [toolNames]))
    .map((name) => textOf(name)).filter((name) => name !== ''))
  if (allowedTools.size === 0 && definitionResolver === null) {
    for (const name of trustedNames) allowedTools.add(name)
  }
  if (allowedTools.size === 0) {
    throw new Error('交付试点适配器至少要有一个允许受控派发的工具定义名；不传就不安装')
  }
  for (const name of allowedTools) {
    if (definitionResolver === null && !trustedNames.has(name)) {
      throw new Error(`交付试点适配器没有绑定工具定义名 ${name} 的可信 definition 对象；先绑定再安装`)
    }
  }
  const allowedRoots = Array.isArray(roots)
    ? new Set(roots.map((id) => textOf(id)).filter((id) => id !== ''))
    : null
  const clock = typeof now === 'function' ? now : () => new Date().toISOString()
  const judge = typeof authorization === 'function' ? authorization : null
  const warn = (message) => {
    try {
      logger?.warn?.(`delivery pilot: ${message}`)
    } catch {
      /* a logger failure never changes a dispatch */
    }
  }
  const witness = createDeliveryStartSeam()
  const als = new AsyncLocalStorage()
  const entries = new Map()
  const starts = new Map()
  const initialInputs = new Map()
  const bindings = new Map()
  const terminals = new Map()
  const inFlight = new Set()
  let disposed = false

  /** Keep one evidence task addressable so an isolated test can await the same writes the host emits. */
  function trackEvidence(task) {
    const tracked = task.finally(() => {
      inFlight.delete(tracked)
    })
    inFlight.add(tracked)
    return tracked
  }

  /** The host's own session service, read lazily so a late-mounted service is used. */
  function subagentsOf() {
    try {
      return typeof getSubagents === 'function' ? getSubagents() : null
    } catch {
      return null
    }
  }

  /**
   * Whether one dispatched tool call runs the very definition the trusted caller bound at install time.
   *
   * The name only locates the pilot: a same-named definition that is a different object - another
   * registration, a wrapper, a test double - is never treated as the controlled channel.
   * @param name - the tool definition name the call asks for
   * @param definition - the definition object the host resolved for this call
   * @returns true when this exact object was bound (or is the one the trusted resolver answers)
   */
  function isTrustedDefinitionOf(name, definition) {
    if (!isPlainObject(definition)) return false
    if (textOf(definition.name) !== name) return false
    if (definitionResolver !== null) {
      let resolved = null
      try {
        resolved = definitionResolver(name)
      } catch {
        return false
      }
      return resolved === definition
    }
    return trustedDefinitions.has(definition)
  }

  /** The root session behind one caller, or the reason the call cannot act for a Lead. */
  async function leadOf(agent) {
    if (!isPlainObject(agent) || textOf(agent.id) === '') {
      return { ok: false, reason: '这次调用没有宿主给出的调用者会话，不能核实是本项目 Lead 的子智能体派发' }
    }
    const service = subagentsOf()
    if (service === null || typeof service.rootOf !== 'function') {
      return { ok: false, reason: '宿主没有提供会话归属服务（subagents.rootOf），无法核实这次派发是不是 Lead 的' }
    }
    let root = null
    try {
      root = await service.rootOf(agent)
    } catch {
      return { ok: false, reason: '宿主没能回答这次调用属于哪个根会话，不能把这次派发交给受控通道' }
    }
    const rootId = textOf(root?.id) || textOf(root?.session?.id)
    if (rootId === '' || rootId !== textOf(agent.id)) {
      return { ok: false, reason: '这次调用不是根会话发起的：子智能体不能替 Lead 派发受控交付' }
    }
    if (allowedRoots !== null && !allowedRoots.has(rootId)) {
      return { ok: false, reason: '这次调用的根会话不在这个试点适配器选择的范围内，不能走受控派发' }
    }
    return { ok: true, rootId, caller: agent, root }
  }

  /** The registered dispatch one instruction names, read from the pilot modules only. */
  async function routeOf(prompt, sessionId) {
    const matched = []
    const shaped = []
    for (const moduleDir of moduleDirs) {
      let module
      try {
        module = await readModule(moduleDir)
      } catch {
        // A module this pilot cannot read is a gap, never a reason to route an instruction elsewhere.
        continue
      }
      const generation = generationOf(module)
      for (const slice of Array.isArray(module.slices) ? module.slices : []) {
        if (!isTeamDelivery(slice)) continue
        const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
        if (attempts.length === 0) continue
        const scope = { sliceId: textOf(slice.id), planGeneration: generation }
        const verdict = dispatchInputOf({ attempts, text: prompt, session: sessionId, scope })
        if (verdict.state === 'matched') {
          matched.push({
            moduleDir,
            sliceId: scope.sliceId,
            planGeneration: generation,
            scope,
            attempt: verdict.attempt
          })
        } else if (verdict.state !== 'ordinary') {
          shaped.push({ moduleDir, sliceId: scope.sliceId, reason: verdict.reason })
        }
      }
    }
    if (matched.length === 1 && shaped.length === 0) {
      const only = matched[0]
      return { state: 'matched', ...only }
    }
    if (matched.length > 1) {
      return {
        state: 'ambiguous',
        reason: '这条派发消息同时完整匹配到多个已登记尝试，分不清这一次要启动哪一个；'
          + '先核对模块记录，不要交给子智能体'
      }
    }
    if (shaped.length > 0) return { state: 'incomplete', reason: shaped[0].reason }
    // A destination below a pilot module that no current record holds is still a dispatch instruction
    // (an old generation, or a record this call could not read): refuse it instead of running it as an
    // ordinary task, so a controlled dispatch cannot skip the permit by looking stale.
    if (namesPilotDestination(prompt, moduleDirs)) {
      return {
        state: 'incomplete',
        reason: '这条派发消息写的是试点模块里某个尝试的结果目的地，但没有对上一个当前登记的尝试'
          + '（可能属于旧计划，或模块暂时读不出来）；先核对记录，不要交给子智能体'
      }
    }
    return { state: 'ordinary', reason: '' }
  }

  /** The identity the adapter persists and answers with for one entry. */
  function snapshotOf(route) {
    const attempt = route.attempt
    return {
      attemptId: textOf(attempt?.attemptId),
      taskId: textOf(attempt?.taskId),
      role: textOf(attempt?.role),
      session: textOf(attempt?.session),
      sliceId: route.sliceId,
      planGeneration: route.planGeneration,
      policyId: textOf(attempt?.policyId),
      artifactPath: textOf(attempt?.artifactPath),
      taskBookPath: textOf(attempt?.taskBookPath),
      taskBookSha12: textOf(attempt?.taskBookSha12).toLowerCase()
    }
  }

  /** The registration identity one admitted dispatch is judged against by its later evidence writes. */
  function evidenceExpectOf(entry) {
    return {
      session: entry.session,
      policyId: entry.policyId,
      artifactPath: entry.artifactPath,
      taskBookSha12: entry.taskBookSha12,
      planGeneration: entry.planGeneration
    }
  }

  /** The record the terminal event and the provenance answer look the run up by. */
  function bindingOf(entry, run) {
    return {
      moduleDir: entry.moduleDir,
      sliceId: entry.sliceId,
      planGeneration: entry.planGeneration,
      attemptId: entry.attemptId,
      claimId: entry.claimId,
      policyId: entry.policyId,
      grant: entry.grant,
      session: entry.session,
      childId: textOf(run.childId),
      parentSessionId: textOf(run.parentSessionId),
      runId: textOf(run.runId),
      taskId: entry.taskId,
      role: entry.role,
      artifactPath: entry.artifactPath,
      taskBookPath: entry.taskBookPath,
      taskBookSha12: entry.taskBookSha12
    }
  }

  /** Drop one settled entry once its child's events can no longer make it useful. */
  function dropEntry(entry) {
    entries.delete(entry.claimId)
    starts.delete(entry.start?.childId ?? '')
    bindings.delete(entry.start?.runId ?? '')
    terminals.delete(entry.start?.runId ?? '')
    for (const [key, input] of initialInputs) {
      if (input.claimId === entry.claimId) initialInputs.delete(key)
    }
  }

  /** The authorization state the live draft really gives these facts, asked through the trusted judge. */
  function authorizationStateOf({ moduleDir, module, slice, scope, grant }) {
    return authorizeWith({ deliveryAuthorization: judge }, authorizationFactsOf({
      call: { moduleDir }, module, slice, scope, grant
    }))
  }

  /**
   * The admission check a controlled dispatch runs inside the module lock before it takes the permit.
   *
   * It re-asks the project authorization with the caller/root the host really saw and the draft's live
   * policy, the step this Slice is on, the dependencies that must still block it, the delivery policy
   * version and the task book bytes that are actually on disk now. "Registered" is not "still
   * dispatchable": anything taken back between routing and the lock refuses the entry instead of handing
   * the dispatch over.
   * @param options - `{ moduleDir, sliceId, scope, grant, admittedIssue }`
   * @returns a synchronous premise check returning a Chinese reason, or ''
   */
  function dispatchAdmissionOf({ moduleDir, sliceId, scope, grant, admittedIssue = null }) {
    return ({ module, slice, attempt }) => {
      const state = authorizationStateOf({ moduleDir, module, slice, scope, grant })
      if (state !== 'authorized') return authorizationProblemOf(state)
      const stage = dispatchStageOf(module, slice)
      if (stage === '') {
        return `${sliceId} 现在这一阶段不新开派发；这次受控派发不再交给子智能体`
      }
      if (stage !== textOf(attempt?.stage)) {
        return `${sliceId} 现在这一阶段是「${stage}」，这次尝试登记的是「${textOf(attempt?.stage)}」；`
          + '阶段变了就不再交给子智能体，先核对记录'
      }
      const dependency = dispatchDependencyProblemOf(module, sliceId)
      if (dependency !== null) return dependency
      const livePolicyId = textOf(deliveryPolicyOf(slice)?.policyId)
      if (livePolicyId !== textOf(attempt?.policyId)) {
        return `尝试 ${textOf(attempt?.attemptId)} 的交付政策在这次派发之后变了；`
          + '不按旧政策交给宿主，先核对记录'
      }
      const issue = isPlainObject(admittedIssue) ? admittedIssue : null
      if (issue !== null) {
        if (issue.problem !== undefined) {
          return `尝试 ${textOf(attempt?.attemptId)} 登记的任务书现在读不出版本：${issue.problem}；`
            + '这次不能按读不出的一版交给宿主'
        }
        const recordedSha = textOf(attempt?.taskBookSha12).toLowerCase()
        const recordedFile = textOf(attempt?.taskBookFileSha256).toLowerCase()
        // A record written before the full digest was kept compares exactly as it always did, against
        // the whole-file prefix; a current record has to match both values.
        const sameTaskBook = recordedFile === ''
          ? (issue.sha12 === recordedSha || issue.fileSha256.slice(0, 12) === recordedSha)
          : (issue.sha12 === recordedSha && issue.fileSha256 === recordedFile)
        if (!sameTaskBook) {
          return `尝试 ${textOf(attempt?.attemptId)} 登记的任务书和现在磁盘上的那一个不是同一版；`
            + '任务书在登记之后改过，这次不能按旧版本交给宿主'
        }
      }
      // The registered input version has to be the current one: a candidate, baseline or design-first
      // argument input that moved on since the registration is not dispatchable any more.
      const versionProblem = inputVersionProblemOf(module, slice, attempt)
      if (versionProblem !== '') return versionProblem
      return ''
    }
  }

  /**
   * The admission check one evidence write runs inside its module lock.
   *
   * The grant that admitted the dispatch is not a lifetime permission: the host can take the project
   * authorization back while the run is still going, without the module changing at all. Evidence is
   * therefore written only while the same live authorization still answers for the same caller/root.
   * @param options - `{ moduleDir, sliceId, scope, grant }`
   * @returns a synchronous premise check returning a Chinese reason, or ''
   */
  function evidenceAdmissionOf({ moduleDir, sliceId, scope, grant }) {
    return ({ module, slice }) => {
      const state = authorizationStateOf({ moduleDir, module, slice, scope, grant })
      if (state !== 'authorized') return authorizationProblemOf(state)
      return ''
    }
  }

  /**
   * Persist the verified run of one correlated entry; never alters the dispatch answer.
   *
   * The four host facts (parent session, child, run and accepted message) were confirmed before this was
   * called. The write itself re-asks the live authorization and the registration identity under the
   * module lock, so a revoked grant or a changed policy never keeps the controlled account moving.
   * @param entry - the correlated dispatch entry
   * @returns the shared promise of this write, so a caller can await the same evidence once
   */
  function persistRun(entry) {
    if (entry.persistPromise !== null) return entry.persistPromise
    entry.persistPromise = (async () => {
      if (entry.correlated !== true || entry.persisted === true) return
      try {
        const written = await recordVerifiedRun({
          moduleDir: entry.moduleDir,
          sliceId: entry.sliceId,
          attemptId: entry.attemptId,
          claimId: entry.claimId,
          run: entry.start,
          expect: evidenceExpectOf(entry),
          admit: evidenceAdmissionOf({ moduleDir: entry.moduleDir, sliceId: entry.sliceId, scope: entry.scope, grant: entry.grant }),
          at: clock()
        })
        if (written.changed === true || written.already === true) entry.persisted = true
        else if (textOf(written.reason) !== '') warn(`启动证据没有写进去：${written.reason}`)
      } catch (error) {
        warn(`启动证据没有写进去：${String(error?.message ?? error)}`)
      }
      await flushTerminalOf(entry)
    })()
    return entry.persistPromise
  }

  /**
   * Verify the bound run's closing message and persist the original it really published.
   *
   * The receipt identity is judged before any byte is read: only a receipt that names this attempt's
   * registered destination, task book version, policy and plan generation can be this dispatch's
   * publish. The original is then proven with the same location checks the `receive` action uses and its
   * bytes are read exactly once, so the record keeps the fingerprint of the very bytes that were
   * verified.
   * @param binding - the bound run record
   * @param runId - the run the closing message belongs to
   * @param text - the closing assistant message
   */
  async function persistPublish(binding, runId, text) {
    if (disposed) return
    let module
    try {
      module = await readModule(binding.moduleDir)
    } catch {
      return
    }
    if (textOf(module?.closedAt) !== '') return
    if (generationOf(module) !== binding.planGeneration) return
    const slice = sliceOf(module, binding.sliceId)
    if (slice === null || !isTeamDelivery(slice)) return
    const attempt = attemptOf(slice, binding.attemptId)
    if (attempt === null) return
    const artifactPath = textOf(attempt.artifactPath)
    if (artifactPath === '' || textOf(attempt.session) !== binding.session) return
    if (pathKey(artifactPath) !== pathKey(binding.artifactPath)) return
    // Only the run this record already bound can publish for it.
    const bound = isPlainObject(attempt.verifiedRun) ? hostRunOf(attempt.verifiedRun) : hostRunOf(attempt.hostStart)
    if (bound === null || bound.runId !== runId) return
    // A closing message that is not even a receipt is not publish evidence; nothing about it is kept.
    if (!isReceiptLike(text)) return
    let verified
    try {
      verified = await verifyPublishedOriginal({ moduleDir: binding.moduleDir, attempt, receipt: text })
    } catch (error) {
      warn(`发布证据核对失败：${String(error?.message ?? error)}`)
      return
    }
    const written = await recordVerifiedPublish({
      moduleDir: binding.moduleDir,
      sliceId: binding.sliceId,
      attemptId: binding.attemptId,
      claimId: binding.claimId,
      runId,
      artifactPath,
      sha256: verified.sha256,
      // The whole published package, not only the main JSON: the companion the host verified at this
      // very publish is what a later receive must reuse, so a digest computed afterwards cannot pass
      // itself off as that design.
      companion: isPlainObject(verified.companion) ? verified.companion : null,
      expect: {
        session: binding.session,
        policyId: binding.policyId,
        artifactPath: binding.artifactPath,
        taskBookSha12: binding.taskBookSha12,
        planGeneration: binding.planGeneration
      },
      admit: evidenceAdmissionOf({ moduleDir: binding.moduleDir, sliceId: binding.sliceId, scope: { sliceId: binding.sliceId, planGeneration: binding.planGeneration }, grant: binding.grant }),
      at: clock()
    })
    if (written.changed !== true && written.already !== true) {
      warn(`发布证据没有写进去：${written.reason}`)
      return
    }
    terminals.delete(runId)
  }

  /** Handle a terminal message that arrived before the run's own evidence was written. */
  async function flushTerminalOf(entry) {
    const runId = textOf(entry.start?.runId)
    if (runId === '') return
    const terminal = terminals.get(runId)
    if (terminal === undefined) return
    const binding = bindings.get(runId)
    if (binding === undefined) return
    await persistPublish(binding, runId, terminal.text)
  }

  /** The initial input of one child that belongs to this very dispatch call, if it was seen. */
  function pendingInputOf(childId, entry) {
    for (const input of initialInputs.values()) {
      if (input.claimId !== entry.claimId || input.token !== entry.token) continue
      if (textOf(input.childId) !== textOf(childId)) continue
      return input
    }
    return undefined
  }

  /** An initial input seen inside a granted call whose child start has not been paired yet. */
  function pendingInputOfChild(childId, parentSessionId) {
    for (const input of initialInputs.values()) {
      if (textOf(input.childId) !== textOf(childId)) continue
      if (textOf(input.parentSessionId) !== textOf(parentSessionId)) continue
      return input
    }
    return undefined
  }

  /**
   * Bind one child start and one accepted initial input to the dispatch that caused them.
   *
   * Every identity is exact: the start and the insertion both come from this very granted call, the
   * child is the same child, the insertion carries the message the claim names and the registered
   * attempt's four items were already checked when the insertion was observed. An insertion nobody
   * claimed, a claim of a message that was never inserted inside this call, a parallel call and a
   * follow-up message all fail this check and keep the start `unknown`.
   * @param entry - the open dispatch entry
   * @param start - the host-published child start
   * @param input - the initial input observed inside the same granted call
   */
  function completePair(entry, start, input) {
    if (disposed || entry.correlated === true || !isPlainObject(start) || !isPlainObject(input)) return
    if (input.inserted !== true || input.claimed !== true) return
    if (start.claimId !== entry.claimId || input.claimId !== entry.claimId) return
    if (start.token !== entry.token || input.token !== entry.token) return
    if (textOf(start.parentSessionId) !== entry.session) return
    if (textOf(input.parentSessionId) !== entry.session) return
    if (textOf(start.childId) !== textOf(input.childId)) return
    if (textOf(start.runId) === '') return
    const messageId = textOf(input.messageId)
    if (messageId === '') return
    entry.start = {
      childId: textOf(start.childId),
      parentSessionId: entry.session,
      runId: textOf(start.runId),
      messageId,
      // Fixed at registration, never taken from the event that happened to be watched.
      sliceId: entry.sliceId,
      planGeneration: entry.planGeneration,
      observedAt: textOf(start.observedAt) || clock()
    }
    entry.correlated = true
    initialInputs.delete(messageKeyOf(entry.start.childId, messageId))
    starts.delete(entry.start.childId)
    const binding = bindingOf(entry, entry.start)
    bindings.delete(binding.runId)
    bindings.set(binding.runId, binding)
    while (bindings.size > BINDING_LIMIT) {
      const oldest = bindings.keys().next().value
      if (oldest === undefined) break
      bindings.delete(oldest)
    }
    witness.onAcceptedInput({
      childId: entry.start.childId,
      parentSessionId: entry.start.parentSessionId,
      runId: entry.start.runId,
      messageId,
      source: 'host',
      observedAt: entry.start.observedAt,
      turn: Number.isSafeInteger(input.turn) ? input.turn : null,
      attemptId: entry.attemptId,
      taskBookPath: entry.taskBookPath,
      taskBookSha12: entry.taskBookSha12,
      artifactPath: entry.artifactPath
    })
    // Fire and forget, like the host's own emit: the dispatch answer never waits for evidence.
    void trackEvidence(persistRun(entry))
  }

  /**
   * Record one host-published child start.
   *
   * A start is kept only when it was published inside a granted controlled call, or when it is the exact
   * child of an insertion seen inside that call. A start of any other child - an ordinary subagent, a
   * parallel dispatch or a follow-up activation - is dropped without keeping anything about it.
   * @param info - the `subagent/start` payload
   */
  function onSubagentStart(info) {
    if (disposed || !isPlainObject(info)) return
    const childId = textOf(info.id)
    const parentSessionId = textOf(info.parentSessionId)
    const runId = textOf(info.runId)
    if (childId === '' || parentSessionId === '' || runId === '') return
    const context = als.getStore()
    const active = isPlainObject(context?.entry) && context.phase === 'next'
      && context.entry.state === 'active' && context.token === context.entry.token
      ? context.entry
      : null
    if (active !== null) {
      if (parentSessionId !== active.session) return
      remember(starts, childId, {
        childId, parentSessionId, runId, claimId: active.claimId, token: context.token, observedAt: clock()
      })
      const input = pendingInputOf(childId, active)
      if (input !== undefined) completePair(active, starts.get(childId), input)
      return
    }
    // Outside the granted call only an exact pending insertion from that call may claim this start.
    const input = pendingInputOfChild(childId, parentSessionId)
    if (input === undefined) return
    const entry = entries.get(input.claimId)
    if (entry === undefined || entry.token !== input.token || entry.correlated === true) return
    remember(starts, childId, {
      childId, parentSessionId, runId, claimId: entry.claimId, token: input.token, observedAt: clock()
    })
    completePair(entry, starts.get(childId), input)
  }

  /**
   * Record the initial input a child was given, but only when it is the registered instruction of the
   * granted controlled call that is entering the original tool right now.
   *
   * The causal scope is the call itself, not "some open dispatch of the same parent": an ordinary
   * conversation message, a later follow-up quoting the same text, a message from another session and a
   * message inserted by another call are all dropped here, and none of their text is kept.
   * @param payload - the `agent/inbox/inserted` payload
   */
  function onInboxInserted(payload) {
    if (disposed || !isPlainObject(payload)) return
    const context = als.getStore()
    const entry = context?.entry
    if (!isPlainObject(entry) || context.phase !== 'next' || entry.state !== 'active') return
    if (context.token !== entry.token) return
    const message = isPlainObject(payload.message) ? payload.message : null
    const childId = textOf(payload.agent?.id)
    const messageId = textOf(message?.id) || textOf(message?.messageId)
    if (childId === '' || messageId === '') return
    const source = isPlainObject(message?.source) ? message.source : null
    const kind = textOf(source?.kind)
    const senderSessionId = textOf(source?.senderSessionId)
    if (kind !== '' && kind !== 'agent-message') return
    if (senderSessionId === '' || senderSessionId !== entry.session) return
    const text = textOfContent(message?.content)
    if (text === '') return
    const verdict = dispatchInputOf({
      attempts: [{
        attemptId: entry.attemptId,
        sliceId: entry.sliceId,
        planGeneration: entry.planGeneration,
        session: entry.session,
        artifactPath: entry.artifactPath,
        taskBookPath: entry.taskBookPath,
        taskBookSha12: entry.taskBookSha12
      }],
      text,
      session: entry.session,
      scope: { sliceId: entry.sliceId, planGeneration: entry.planGeneration }
    })
    if (verdict.state !== 'matched' || verdict.attemptId !== entry.attemptId) return
    const key = messageKeyOf(childId, messageId)
    const known = initialInputs.get(key)
    const record = {
      childId,
      messageId,
      parentSessionId: senderSessionId,
      claimId: entry.claimId,
      token: context.token,
      observedAt: textOf(known?.observedAt) || clock(),
      inserted: true,
      claimed: known?.claimed === true,
      turn: Number.isSafeInteger(payload.turn)
        ? payload.turn
        : (Number.isSafeInteger(known?.turn) ? known.turn : null)
    }
    remember(initialInputs, key, record)
    const start = starts.get(childId)
    if (start !== undefined && start.claimId === entry.claimId) completePair(entry, start, record)
  }

  /**
   * Record that one child really claimed one message.
   *
   * A claim is never initial evidence on its own: it counts only for the exact message an insertion of a
   * granted call already named, or - when it arrives before that insertion inside the same call - for the
   * exact identity that call recorded. Any other claim is dropped.
   * @param payload - the `agent/inbox/claimed` payload
   */
  function onInboxClaimed(payload) {
    if (disposed || !isPlainObject(payload)) return
    const message = isPlainObject(payload.message) ? payload.message : null
    const childId = textOf(payload.agent?.id)
    const messageId = textOf(message?.id) || textOf(message?.messageId)
    if (childId === '' || messageId === '') return
    const turn = Number.isSafeInteger(payload.turn) ? payload.turn : null
    const key = messageKeyOf(childId, messageId)
    const known = initialInputs.get(key)
    if (known !== undefined) {
      const entry = entries.get(known.claimId)
      if (entry === undefined || entry.token !== known.token || entry.correlated === true) return
      const record = { ...known, claimed: true, turn: Number.isSafeInteger(known.turn) ? known.turn : turn }
      remember(initialInputs, key, record)
      const start = starts.get(childId)
      if (start !== undefined && start.claimId === entry.claimId) completePair(entry, start, record)
      return
    }
    const context = als.getStore()
    const entry = context?.entry
    if (!isPlainObject(entry) || context.phase !== 'next' || entry.state !== 'active') return
    if (context.token !== entry.token) return
    remember(initialInputs, key, {
      childId,
      messageId,
      parentSessionId: entry.session,
      claimId: entry.claimId,
      token: context.token,
      observedAt: clock(),
      inserted: false,
      claimed: true,
      turn
    })
  }

  /**
   * Record the end of one bound run, or keep its receipt until the run's evidence is written.
   *
   * A terminal message can arrive before the asynchronous verified-run write has landed. It is then kept
   * as a bounded pending receipt for that exact run identity and processed once the run is persisted, so
   * a quick dispatch does not silently lose its only publish evidence. A run this pilot never bound is
   * ignored.
   * @param info - the `subagent/end` payload
   */
  function onSubagentEnd(info) {
    if (disposed || !isPlainObject(info)) return
    const runId = textOf(info.runId)
    const childId = textOf(info.id)
    const parentSessionId = textOf(info.parentSessionId)
    if (runId === '' || childId === '' || parentSessionId === '') return
    const text = textOfContent(info.lastAssistantMessage)
    if (text === '') return
    const binding = bindings.get(runId)
    if (binding !== undefined) {
      if (childId !== binding.childId || parentSessionId !== binding.parentSessionId) return
      if (isReceiptLike(text)) {
        remember(terminals, runId, { runId, childId, parentSessionId, text, at: clock() })
      }
      void trackEvidence(persistPublish(binding, runId, text).catch((error) => {
        warn(`发布证据核对失败：${String(error?.message ?? error)}`)
      }))
      return
    }
    // Not bound yet: keep the receipt only when its start came from a granted call and is still pending.
    const start = starts.get(childId)
    if (start === undefined || textOf(start.runId) !== runId) return
    const entry = entries.get(start.claimId)
    if (entry === undefined || entry.token !== start.token) return
    if (!isReceiptLike(text)) return
    remember(terminals, runId, { runId, childId, parentSessionId, text, at: clock() })
  }

  /**
   * The `tools/execute` around-dispatch: reserve the start of one registered dispatch before the
   * original, already-authorized subagent tool is entered; then bind what the host really published.
   *
   * Only the very definition object the trusted caller bound counts as the controlled channel. An
   * instruction that names a registration but arrives through a same-named instance the caller did not
   * entrust is refused before the original tool, while an ordinary instruction keeps passing through
   * untouched. The dispatch runs inside a per-call causal scope whose identity is the host's own
   * `exec.token`, so only events caused by this granted call can become this attempt's initial evidence.
   * @param exec - the pending tool call
   * @param next - the rest of the dispatch chain
   */
  async function handleExecute(exec, next) {
    if (!isPlainObject(exec)) return next()
    const name = textOf(exec.name) || textOf(exec.definition?.name)
    if (!allowedTools.has(name)) return next()
    const args = isPlainObject(exec.arguments) ? exec.arguments : {}
    const prompt = textOf(args.prompt)
    if (prompt === '') return next()
    const agent = isPlainObject(exec.agent) ? exec.agent : null
    const route = await routeOf(prompt, textOf(agent?.id))
    if (route.state === 'ordinary') return next()
    // A controlled instruction identified while the adapter is going away must never fall through to
    // the original tool: uninstalling is not a proof that nothing should be controlled.
    if (disposed) return refusalResult('交付试点适配器已经卸载，这次受控派发没有交给子智能体')
    if (!isTrustedDefinitionOf(name, isPlainObject(exec.definition) ? exec.definition : null)) {
      return refusalResult('这次受控派发经由的工具定义不是宿主显式安装时绑定的那一个；'
        + '同名但不是受信实例，不能当成受控派发放行')
    }
    const lead = await leadOf(agent)
    if (!lead.ok) {
      return refusalResult(route.state === 'matched' ? lead.reason : `${lead.reason}（${route.reason}）`)
    }
    if (disposed) return refusalResult('交付试点适配器已经卸载，这次受控派发没有交给子智能体')
    if (route.state !== 'matched') return refusalResult(route.reason)
    const snapshot = snapshotOf(route)
    if (snapshot.attemptId === '' || snapshot.artifactPath === '' || snapshot.taskBookPath === '') {
      return refusalResult('这次派发指向的尝试记录缺少编号、任务书或原件目的地，不能占用启动资格')
    }
    // The host's own dispatch identity is what makes the later events causally this call's.
    const token = exec.token
    if (typeof token !== 'symbol' && (typeof token !== 'string' || token === '')) {
      return refusalResult('这次调用没有宿主给出的调用身份（exec.token），不能证明宿主事件属于这次调用；'
        + '不交给宿主')
    }
    const admittedIssue = await currentTaskBookIssueOf(snapshot.taskBookPath)
    if (admittedIssue === null) {
      return refusalResult(`读不到这次要交给宿主的任务书 ${snapshot.taskBookPath}；`
        + '不能确认实际版本，先核对任务书再派发')
    }
    const grant = { caller: lead.caller, root: lead.root }
    let claim
    try {
      claim = await claimDispatchStart({
        moduleDir: route.moduleDir,
        sliceId: route.sliceId,
        attemptId: snapshot.attemptId,
        session: lead.rootId,
        tool: name,
        expect: {
          artifactPath: snapshot.artifactPath,
          taskBookPath: snapshot.taskBookPath,
          taskBookSha12: snapshot.taskBookSha12,
          policyId: snapshot.policyId
        },
        admit: dispatchAdmissionOf({
          moduleDir: route.moduleDir,
          sliceId: route.sliceId,
          scope: route.scope,
          grant,
          admittedIssue
        }),
        at: clock()
      })
    } catch (error) {
      return refusalResult(`这次受控派发没有开始：${String(error?.message ?? error)}`)
    }
    if (disposed) return refusalResult('交付试点适配器在占住启动资格后卸载了；这次没有交给子智能体，按不明保留')
    const entry = {
      claimId: claim.claimId,
      moduleDir: route.moduleDir,
      sliceId: route.sliceId,
      planGeneration: route.planGeneration,
      scope: route.scope,
      attemptId: snapshot.attemptId,
      taskId: snapshot.taskId,
      role: snapshot.role,
      policyId: snapshot.policyId,
      session: lead.rootId,
      artifactPath: snapshot.artifactPath,
      taskBookPath: snapshot.taskBookPath,
      taskBookSha12: snapshot.taskBookSha12,
      token,
      grant,
      state: 'active',
      correlated: false,
      persisted: false,
      persistPromise: null,
      start: null
    }
    if (entries.has(entry.claimId)) entries.delete(entry.claimId)
    entries.set(entry.claimId, entry)
    while (entries.size > ENTRY_LIMIT) {
      // Only a settled dispatch may be forgotten; an open one is still waiting for its own events.
      const forgotten = [...entries.values()].find((item) => item.state !== 'active')
      if (forgotten === undefined) break
      dropEntry(forgotten)
    }
    let result = null
    let failure = null
    try {
      result = await als.run({ entry, token, phase: 'next' }, () => next())
    } catch (error) {
      failure = error
    }
    entry.state = 'settled'
    // A dispatch that was handed to the host and produced no positive evidence keeps its permit and
    // answers `unknown`: this adapter never proves that a handed-over dispatch did not start.
    if (entry.correlated === true) await trackEvidence(persistRun(entry))
    if (failure !== null) throw failure
    return result
  }

  /** The `deliveryAttemptStart` seam: the same witness the isolated action paths already use. */
  function answerStart(request) {
    if (disposed) return Promise.resolve({ state: 'unknown', run: null })
    return witness.answer(request)
  }

  /** The `deliveryArtifactProvenance` seam: only the bound run's verified publish record matches. */
  async function answerArtifactProvenance(facts) {
    if (disposed || !isPlainObject(facts)) return 'unknown'
    const moduleDir = textOf(facts.moduleDir)
    const sliceId = textOf(facts.sliceId)
    const attemptId = textOf(facts.attemptId)
    if (moduleDir === '' || sliceId === '' || attemptId === '') return 'unknown'
    let module
    try {
      module = await readModule(moduleDir)
    } catch {
      return 'unknown'
    }
    if (generationOf(module) !== Number(facts.planGeneration)) return 'unknown'
    const slice = sliceOf(module, sliceId)
    if (slice === null || !isTeamDelivery(slice)) return 'unknown'
    const attempt = attemptOf(slice, attemptId)
    if (attempt === null) return 'unknown'
    const publish = isPlainObject(attempt.verifiedPublish) ? attempt.verifiedPublish : null
    if (publish === null) return 'unknown'
    const runId = textOf(facts.run?.runId)
    // Without the bound run the record cannot attribute this file; that is pending, not a contradiction.
    if (runId === '' || runId !== textOf(publish.runId)) return 'unknown'
    const samePath = pathKey(textOf(facts.artifactPath)) === pathKey(textOf(publish.artifactPath))
    const sameBytes = textOf(facts.sha256).toLowerCase() === textOf(publish.sha256).toLowerCase()
    return samePath && sameBytes ? 'matched' : 'mismatch'
  }

  return {
    handleExecute,
    onSubagentStart,
    onSubagentEnd,
    onInboxInserted,
    onInboxClaimed,
    answerStart,
    answerArtifactProvenance,
    /** What this adapter currently holds, for tests of its memory bounds. */
    stats() {
      return {
        entries: entries.size,
        starts: starts.size,
        inputs: initialInputs.size,
        bindings: bindings.size,
        terminals: terminals.size
      }
    },
    /**
     * Await the evidence writes this adapter has in flight.
     *
     * The host's own emit is synchronous and ignores listener results, so the adapter's writes finish on
     * their own. This lets an isolated exercise observe the same writes deterministically.
     * @returns a promise resolved when no evidence write is pending
     */
    async whenSettled() {
      for (let round = 0; round < 100; round += 1) {
        const pending = [...inFlight]
        if (pending.length === 0) return
        await Promise.allSettled(pending)
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      entries.clear()
      starts.clear()
      initialInputs.clear()
      bindings.clear()
      terminals.clear()
      inFlight.clear()
      witness.clear()
    }
  }
}

/**
 * Install the adapter on the host it is explicitly given.
 *
 * This is the only entry: the plugin's default `apply` never calls it, so a regular installation
 * subscribes nothing, keeps no conversation and answers every start `unknown`. A trusted composition
 * calls it with the pilot modules and the tool definitions it entrusts, and hands `toolOptions` to the
 * existing tool factory; the returned disposer removes every listener and drops the memory tables. A
 * partial installation is never reported as a working adapter: if one subscription cannot be made, the
 * already registered listeners are removed again and the call throws.
 * @param ctx - Cordis context providing `on`; a host without one of the events simply leaves that part a gap
 * @param options - see `createDeliveryPilotHost`; `authorization` is the trusted caller's synchronous
 *   project authorization judgement, re-asked inside every controlled write (never invented here)
 * @returns `{ toolOptions, host, dispose }`
 */
export function installDeliveryPilotHost(ctx, options = {}) {
  const host = createDeliveryPilotHost(options)
  const disposers = []
  let failure = null
  const watch = (event, handler) => {
    if (failure !== null) return
    if (typeof ctx?.on !== 'function') {
      failure = { event, reason: '宿主没有提供事件订阅（ctx.on）' }
      return
    }
    try {
      const dispose = ctx.on(event, handler, { global: true })
      if (typeof dispose !== 'function') {
        failure = { event, reason: '宿主没有返回取消订阅的句柄' }
        return
      }
      disposers.push(dispose)
    } catch (error) {
      failure = { event, reason: String(error?.message ?? error) }
    }
  }
  watch('tools/execute', (exec, next) => host.handleExecute(exec, next))
  watch('subagent/start', (info) => host.onSubagentStart(info))
  watch('subagent/end', (info) => host.onSubagentEnd(info))
  watch('agent/inbox/inserted', (payload) => host.onInboxInserted(payload))
  watch('agent/inbox/claimed', (payload) => host.onInboxClaimed(payload))
  if (failure !== null) {
    for (const dispose of disposers.splice(0, disposers.length)) {
      try {
        dispose()
      } catch {
        /* a failing disposer must not keep the others attached */
      }
    }
    host.dispose()
    throw new Error(`交付试点适配器没有装成：订阅「${failure.event}」失败（${failure.reason}）；`
      + '部分安装不算适配成功，已经订阅的监听也已撤掉')
  }
  return {
    toolOptions: {
      deliveryPilot: true,
      deliveryAttemptStart: (request) => host.answerStart(request),
      deliveryArtifactProvenance: (facts) => host.answerArtifactProvenance(facts),
      ...(typeof options?.authorization === 'function' ? { deliveryAuthorization: options.authorization } : {})
    },
    host,
    dispose() {
      for (const dispose of disposers.splice(0, disposers.length)) {
        try {
          dispose()
        } catch {
          /* a failing disposer must not keep the others attached */
        }
      }
      host.dispose()
    }
  }
}
