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
 *   version or another file is not publish evidence;
 * - before the permit and again at every hand-over recheck it runs the trusted route admission with the
 *   actual call request (the bound tool definition and the Lead's per-call arguments), the current
 *   allowed routes, available instance and trusted capability classification, freezing the effective
 *   selection with the permit. The settled `session/event` assistant messages of the bound child are
 *   kept as actual route observations (provider/model only; a request header is never treated as actual
 *   effort) and persisted for the receipt path.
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
  deliveryPolicyOf, inputVersionProblemOf, isFormalBuiltinSlice, isTeamDelivery
} from './delivery-contract.js'
import { dispatchInputOf, hostRunOf } from './delivery-binding.js'
import {
  authorizationFactsOf, authorizationProblemOf, authorizeWith, claimDispatchStart,
  combineDeliveryRouteSeams, createDeliveryRouteSeam, dispatchDependencyProblemOf, dispatchStageOf,
  heldStartPermitProblemOf, recordRouteObservations, recordVerifiedPublish, recordVerifiedRun,
  reissueObligationOf, selectionKeyOf, verifyPublishedOriginal
} from './delivery-attempt.js'
import { dispatchRouteProblemOf } from './delivery-route.js'
import {
  moduleWriteAreaOf, writerAdmissionOf, writerBoundaryKeyOf, writerRefusalTextOf, writerTargetOfAttempt
} from './delivery-collaboration.js'
import {
  legacyWriterGateOf, legacyWriterHoldOf, legacyWriterRefusalTextOf, legacyWriterReleaseOf,
  legacyWriterRequestIdOf, legacyWriterScopeOf, legacyWriterScopeProblemOf,
  legacyWriterUnmanagedProblemOf, legacyWriterWiringOf, sameLegacyWriterArea,
  sameLegacyWriterOccupation
} from './delivery-legacy-writer.js'
import { createDeliveryStartSeam } from './delivery-witness.js'
import { createExternalDeliveryAdapter } from './delivery-external.js'
import { moduleSuspendedOf, suspensionProblemOf } from './delivery-suspension.js'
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
 * @param options - `{ modules, authorization, getSubagents, readPublication, now, logger, route, getTools }`;
 *   `modules` are the normalized absolute module directories of the exercise, `authorization` is the
 *   synchronous project judgement, `getSubagents` answers the host session service (both tools call it
 *   lazily), `readPublication({ session, jobId })` is the optional trusted per-job record reader,
 *   `route` is the trusted composition's route adapter (capabilities, optional selection/observations/
 *   advertised models) and `getTools` answers the host tool table for instance visibility
 * @returns `{ adapter, toolOptions, externalToolOptions, moduleDirs, dispose }`
 */
export function installExternalDeliveryPilot({
  modules = [], authorization = null, getSubagents = null, readPublication = null,
  now = null, logger = null, route = null, getTools = null, routeSeams = []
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
  // The trusted route seam is shared by both tools: the external tool asks it before a run and records
  // the actual observations; the slice tool asks it when a receipt is checked and invokes the pure route
  // judgement. A composition that supplies no trusted classification leaves the snapshot incomplete,
  // and every controlled dispatch or receipt is then refused instead of guessing permissions.
  const ownSeam = createDeliveryRouteSeam({ route, getTools, channels: ['external'] })
  const routeSeam = combineDeliveryRouteSeams([
    ...(Array.isArray(routeSeams) ? routeSeams : []),
    ownSeam
  ])
  return {
    adapter,
    moduleDirs: [...moduleDirs],
    toolOptions: {
      deliveryPilot: true,
      deliveryExternal: adapter,
      deliveryAuthorization: authorization,
      deliveryRoute: routeSeam
    },
    externalToolOptions: { deliveryExternal: adapter, deliveryRoute: routeSeam },
    routeSeam,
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

/** How many old-path occupations one adapter keeps addressable; the authority keeps every record. */
const LEGACY_HOLD_LIMIT = 64

/** How many sessions stay addressable as derived writers of an old-path occupation. */
const LEGACY_COVERED_LIMIT = 256

/** How many sessions stay addressable as having released an old-path occupation. */
const LEGACY_RELEASED_LIMIT = 64

/** How many starts nobody could register stay addressable as a report. */
const LEGACY_UNACCOUNTED_LIMIT = 64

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
 * The module directories a live source selects right now.
 *
 * A trusted composition may hand a function instead of a fixed list, so one mounted group follows the
 * projects that are authorized now without being torn down and rebuilt. An empty answer means "nothing
 * is authorized" and stays an empty list; an entry that is not an explicit absolute directory still
 * stops the call instead of being resolved against whatever the current directory happens to be.
 * @param source - the live module source
 * @returns the normalized absolute directories selected right now
 */
function liveModuleDirsOf(source) {
  let current = null
  try {
    current = source()
  } catch (error) {
    throw new Error(`交付适配器的动态模块来源读不出来（${String(error?.message ?? error)}）；这次不能判断哪些模块受控`)
  }
  const list = (Array.isArray(current) ? current : [current])
    .map((dir) => textOf(dir)).filter((dir) => dir !== '')
  const normalized = []
  for (const dir of list) {
    if (!isAbsolutePath(dir)) {
      throw new Error(`交付适配器的动态模块来源只接受显式的绝对模块目录；收到的是「${dir}」`)
    }
    const absolute = resolveAbsolute(dir)
    if (normalized.some((existing) => pathKey(existing) === pathKey(absolute))) continue
    normalized.push(absolute)
  }
  return normalized
}
/**
 * Build the adapter. It owns no file of state: the module records are the truth and its tables only
 * connect host events that belong to one open dispatch.
 * @param options - `{ modules, toolNames, definitions, resolveDefinition, getSubagents, roots, authorization,
 *   writerEvidence, now, logger, route, getTools, getModelSelection }`; `modules` are the absolute module directories the trusted caller selected for the
 *   pilot (nothing else is ever read), `definitions` are the very tool definition objects the caller
 *   entrusts to the pilot (or `resolveDefinition` is the caller's trusted resolver for a name), `toolNames`
 *   optionally narrows the tool definition names allowed through, `getSubagents` answers the host's own
 *   session service, `roots` optionally limits the pilot to the named root sessions, `authorization` is
 *   the trusted caller's synchronous project authorization judgement, `writerEvidence` is the trusted
 *   host observation of actual write roots, permissions, tools and probes (`request` → observation), `now`
 *   is the clock and `logger` receives warnings only; `route` is the trusted composition's route
 *   adapter, and `getTools` / `getModelSelection` answer the host tool table and current per-call
 *   allowed routes (the plugin never installs them itself)
 *   modules may also be a live source that is re-read on every use; writerGate is the trusted
 *   write-area authority the writer admission asks as its final gate, and gateFactsOf answers the
 *   installation and authorization facts one admission is judged against
 *   `legacyWriterFactsOf` is the trusted composition's answer to which ordinary native dispatch may
 *   write a controlled write area (`{ kind: 'dispatch', ... }`) and to whether one area still has
 *   writers that never registered in the shared authority (`{ kind: 'unmanaged', moduleDir, areas }`).
 *   Without it the old path stays exactly as it was, and with a shared authority installed a
 *   new-protocol dispatch is refused instead of being opened next to unregistered old writers
 * @returns `{ toolOptions, host }`; `toolOptions` goes to the existing tool factory
 */
export function createDeliveryPilotHost({
  modules = [], toolNames = null, definitions = null, resolveDefinition = null,
  getSubagents = null, roots = null, authorization = null, writerEvidence = null, now = null, logger = null,
  route = null, getTools = null, getModelSelection = null, routeSeams = [],
  writerGate = null, gateFactsOf = null, legacyWriterFactsOf = null
} = {}) {
  const liveModules = typeof modules === 'function'
  const moduleDirs = liveModules ? [] : moduleDirsOf(modules)
  const moduleDirsNow = () => (liveModules ? liveModuleDirsOf(modules) : moduleDirs)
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
  const writeEvidence = typeof writerEvidence === 'function' ? writerEvidence : null
  // The old path and the new protocol compete for the same exclusive right of one physical write area.
  // Without a shared authority that can hold and release, or without the trusted source that says which
  // ordinary dispatch may write a controlled area, nothing is wired: every ordinary dispatch then keeps
  // its behaviour exactly as it was.
  const legacyFactsOf = typeof legacyWriterFactsOf === 'function' ? legacyWriterFactsOf : null
  const legacyAuthority = legacyWriterGateOf(writerGate)
  const legacyGateContext = { deliveryWriterGate: writerGate, deliveryWriterGateFactsOf: legacyHostFactsOf }
  const legacyHolds = new Map()
  const legacyCovered = new Map()
  const legacyReleased = new Map()
  const legacyUnaccounted = new Map()
  // The host's real tool/model-selection services and the composition's trusted route classification
  // feed one route seam shared with the slice tool (through `toolOptions.deliveryRoute`). The seam also
  // exposes the actual route observations captured from the host's own settled assistant messages.
  const capture = { observationsOf: null }
  let routeObserverAttached = false
  const ownSeam = createDeliveryRouteSeam({
    route,
    getTools,
    getModelSelection,
    definitions: Array.isArray(definitions) ? definitions : (definitions === null ? [] : [definitions]),
    // The registration final gate must judge the real table entry with the very same binding the start
    // gate uses below: the bound definition object, the trusted resolver's answer, and the allowed tool
    // scope. Seams installed directly without these keep their custom capability contract.
    trustedDefinitionOf: (name, definition) => allowedTools.has(name) && isTrustedDefinitionOf(name, definition),
    capture,
    channels: ['builtin']
  })
  const routeSeam = combineDeliveryRouteSeams([
    ...(Array.isArray(routeSeams) ? routeSeams : []),
    ownSeam
  ])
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
  const childBindings = new Map()
  const endedChildBindings = new Map()
  const latestRunByChild = new Map()
  const terminals = new Map()
  const capturedObservations = new Map()
  const capturedOverflow = new Set()
  const pendingObservations = new Map()
  const pendingOverflow = new Set()
  const earlyEnds = new Map()
  const inFlight = new Set()
  let disposed = false
  let installedRunPersistenceWaiter = false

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

  /** The host tool table, read lazily; a missing/raising table means "cannot confirm availability". */
  function hostToolsOf() {
    try {
      return typeof getTools === 'function' ? getTools() : null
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
    for (const moduleDir of moduleDirsNow()) {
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
    if (namesPilotDestination(prompt, moduleDirsNow())) {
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
      stage: textOf(attempt?.stage),
      part: textOf(attempt?.part),
      round: Number.isInteger(attempt?.round) ? attempt.round : null,
      channel: textOf(attempt?.channel) || 'builtin',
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
      messageId: textOf(run.messageId),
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
    if (entry.start !== undefined && entry.start !== null) {
      const childId = textOf(entry.start.childId)
      if (childBindings.get(childId)?.claimId === entry.claimId) childBindings.delete(childId)
      if (endedChildBindings.get(childId)?.claimId === entry.claimId) endedChildBindings.delete(childId)
      earlyEnds.delete(runMapKeyOf(childId, entry.start.runId))
      pendingObservations.delete(textOf(entry.start.runId))
      pendingOverflow.delete(textOf(entry.start.runId))
    }
    for (const [key, input] of initialInputs) {
      if (input.claimId === entry.claimId) initialInputs.delete(key)
    }
  }

  /** How many actual model-call observations one run may keep before the route proof is refused. */
  const ROUTE_CAPTURE_LIMIT = 128

  /** How many runs keep their captured observations in memory at once. */
  const ROUTE_CAPTURE_RUNS = 64

  /** Remember one settled assistant message route of a bound child; never drops an earlier one. */
  function rememberCapturedObservation(runId, observation) {
    const key = textOf(runId)
    if (key === '') return
    const list = capturedObservations.get(key) ?? []
    if (list.length >= ROUTE_CAPTURE_LIMIT) {
      capturedOverflow.add(key)
      return
    }
    list.push(observation)
    capturedObservations.delete(key)
    capturedObservations.set(key, list)
    while (capturedObservations.size > ROUTE_CAPTURE_RUNS) {
      const oldest = capturedObservations.keys().next().value
      if (oldest === undefined) break
      capturedObservations.delete(oldest)
    }
  }

  function runMapKeyOf(childId, runId) {
    return textOf(childId) + '\u0000' + textOf(runId)
  }

  /** A new run of a child makes every older binding for that child stale; unbind it immediately. */
  function supersedeChildBinding(childId, runId) {
    const child = textOf(childId)
    const run = textOf(runId)
    if (child === '' || run === '') return
    for (const map of [childBindings, endedChildBindings]) {
      const current = map.get(child)
      if (current !== undefined && textOf(current.runId) !== run) map.delete(child)
    }
  }

  /** Remember a settled observation that arrived before the run's binding was complete. */
  function rememberPendingObservation(runId, observation) {
    const key = textOf(runId)
    if (key === '') return
    const list = pendingObservations.get(key) ?? []
    if (list.length >= ROUTE_CAPTURE_LIMIT) {
      pendingOverflow.add(key)
      return
    }
    list.push(observation)
    pendingObservations.delete(key)
    pendingObservations.set(key, list)
    while (pendingObservations.size > ROUTE_CAPTURE_RUNS) {
      const oldest = pendingObservations.keys().next().value
      if (oldest === undefined) break
      pendingObservations.delete(oldest)
    }
  }

  /** Move early observations to the now-bound run, filling the accepted message id. */
  function adoptPendingObservations(binding) {
    const key = textOf(binding?.runId)
    if (key === '') return
    const list = pendingObservations.get(key)
    if (list === undefined) return
    pendingObservations.delete(key)
    for (const observation of list) {
      rememberCapturedObservation(key, { ...observation, messageId: textOf(binding.messageId) })
    }
    if (pendingOverflow.has(key)) {
      pendingOverflow.delete(key)
      rememberCapturedObservation(key, {
        channel: 'builtin', source: 'host', runId: key,
        childId: textOf(binding.childId), parentSessionId: textOf(binding.parentSessionId),
        messageId: textOf(binding.messageId), provider: '', model: ''
      })
    }
  }

  /** Keep an end that arrived before this run was bound; only an exact binding adopts it. */
  function rememberEarlyEnd({ childId, parentSessionId, runId, text, at }) {
    const key = runMapKeyOf(childId, runId)
    earlyEnds.delete(key)
    earlyEnds.set(key, {
      childId: textOf(childId), parentSessionId: textOf(parentSessionId),
      runId: textOf(runId), text: String(text ?? ''), at: textOf(at)
    })
    while (earlyEnds.size > BINDING_LIMIT) {
      const oldest = earlyEnds.keys().next().value
      if (oldest === undefined) break
      earlyEnds.delete(oldest)
    }
  }

  /** Adopt an early end once its binding is complete, remembering the terminal only if it is a receipt. */
  function adoptEarlyEnd(binding, entry) {
    const key = runMapKeyOf(binding?.childId, binding?.runId)
    const early = earlyEnds.get(key)
    if (early === undefined) return
    earlyEnds.delete(key)
    if (early.parentSessionId !== textOf(binding.parentSessionId)) return
    entry.endedEarly = true
    binding.ended = true
    if (isReceiptLike(early.text)) {
      remember(terminals, binding.runId, {
        runId: binding.runId, childId: binding.childId, parentSessionId: binding.parentSessionId,
        text: early.text, at: early.at
      })
    }
  }

  /**
   * Unbind one finished run by its real identity: the active child map drops this binding and the ended map
   * keeps it only while no newer run of the same child exists, so late observations of this run stay with
   * it and a continuation/new run can never inherit them.
   */
  function markBindingEnded(binding) {
    if (!isPlainObject(binding)) return
    binding.ended = true
    const childId = textOf(binding.childId)
    if (childBindings.get(childId) === binding) childBindings.delete(childId)
    const latest = latestRunByChild.get(childId)
    if (latest === undefined || latest === textOf(binding.runId)) {
      endedChildBindings.delete(childId)
      endedChildBindings.set(childId, binding)
      while (endedChildBindings.size > BINDING_LIMIT) {
        const oldest = endedChildBindings.keys().next().value
        if (oldest === undefined) break
        endedChildBindings.delete(oldest)
      }
    }
  }

  // The route seam reads the observations captured from the host's own settled assistant messages. It
  // never fills in effort from a request header: the host's settled route (`message.source`) only names
  // provider/model, so a missing actual effort stays a gap for the trusted composition to supply.
  capture.observationsOf = (facts) => {
    const execution = isPlainObject(facts?.execution) ? facts.execution : null
    const runId = textOf(execution?.runId)
    if (runId === '') return null
    const list = capturedObservations.get(runId)
    if (list === undefined) return null
    const copied = list.map((item) => ({ ...item }))
    if (capturedOverflow.has(runId)) {
      // Keep every early step and make the incomplete tail refuse instead of letting a later compliant
      // step stand in for the whole run.
      copied.push({
        channel: 'builtin',
        source: 'host',
        runId,
        childId: textOf(execution.childId),
        parentSessionId: textOf(execution.parentSessionId),
        messageId: textOf(execution.messageId),
        provider: '',
        model: ''
      })
    }
    return copied
  }

  /**
   * Record one settled assistant message of a child bound to a controlled dispatch.
   *
   * Only the run's own bound child counts; an ordinary or parallel child is ignored. The message source
   * is the host's settled provider/model, which is a real route observation; an event without one is
   * kept as an incomplete observation so the pure layer refuses rather than silently skipping the step.
   * The committed event's own `seq` (plus turn/step when present) is kept as the trusted single-step key
   * so a later complete observation of the same step can complete a missing-effort capture without ever
   * merging a different step.
   * @param session - the session the event belongs to
   * @param event - the `session/event` payload
   */
  /**
   * The actual effort of one settled step, asked of the trusted route adapter when it offers the
   * pairing interface. The host's own settled message only names provider/model; an adapter that can
   * prove the real effort of this very step returns it (null means proven no tier). An adapter that
   * cannot answer leaves the field absent, so the pure layer keeps refusing a missing-effort step.
   * @param context - `{ childId, provider, model, seq?, turn?, step?, runId?, parentSessionId?, messageId? }`
   * @returns `{ effort }` or an empty object
   */
  function observedEffortOf(context) {
    if (route === null || typeof route !== 'object' || typeof route.effortOf !== 'function') return {}
    try {
      const answer = route.effortOf(context)
      if (!isPlainObject(answer) || answer.ok !== true || !Object.hasOwn(answer, 'effort')) return {}
      if (answer.effort === null) return { effort: null }
      if (typeof answer.effort === 'string' && textOf(answer.effort) !== '') return { effort: textOf(answer.effort) }
    } catch {
      /* an unavailable effort stays a missing-effort gap for the pure layer to refuse */
    }
    return {}
  }

  function onSessionEvent(session, event) {
    if (disposed || !isPlainObject(event) || event.type !== 'assistant/message') return
    const childId = textOf(session?.id ?? session?.sessionId)
    if (childId === '') return
    const data = isPlainObject(event.data) ? event.data : null
    const source = isPlainObject(data?.message?.source) ? data.message.source : null
    const route = { provider: textOf(source?.provider), model: textOf(source?.model) }
    const seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : null
    const turn = Number.isSafeInteger(data?.turn) && data.turn >= 0 ? data.turn : null
    const step = Number.isSafeInteger(data?.step) && data.step >= 0 ? data.step : null
    const stepFields = {
      ...(seq === null ? {} : { seq }),
      ...(turn === null ? {} : { turn }),
      ...(step === null ? {} : { step })
    }
    const binding = childBindings.get(childId) ?? endedChildBindings.get(childId)
    if (binding === undefined) {
      // The start was already observed (or an early end names the only pending run): keep the step for that
      // exact run until the binding is complete, instead of dropping it or assigning it to an older child.
      const pendingStart = starts.get(childId)
      let pendingRun = pendingStart !== undefined ? pendingStart : null
      if (pendingRun === null) {
        const pendingEnds = [...earlyEnds.values()].filter((item) => item.childId === childId)
        if (pendingEnds.length === 1) pendingRun = pendingEnds[0]
      }
      if (pendingRun === null) return
      const effortFields = observedEffortOf({
        childId: pendingRun.childId ?? childId,
        provider: route.provider,
        model: route.model,
        ...stepFields,
        runId: pendingRun.runId,
        parentSessionId: pendingRun.parentSessionId
      })
      rememberPendingObservation(pendingRun.runId, {
        channel: 'builtin',
        source: 'host',
        runId: pendingRun.runId,
        childId: pendingRun.childId ?? childId,
        parentSessionId: pendingRun.parentSessionId,
        ...stepFields,
        ...route,
        ...effortFields
      })
      return
    }
    const effortFields = observedEffortOf({
      childId: binding.childId,
      provider: route.provider,
      model: route.model,
      ...stepFields,
      runId: binding.runId,
      parentSessionId: binding.parentSessionId,
      messageId: binding.messageId
    })
    rememberCapturedObservation(binding.runId, {
      channel: 'builtin',
      source: 'host',
      runId: binding.runId,
      childId: binding.childId,
      parentSessionId: binding.parentSessionId,
      messageId: binding.messageId,
      ...stepFields,
      ...route,
      ...effortFields
    })
    // A settled step that lands after the end event is still this run's evidence: persist it again (there
    // is no permanent "already persisted" flag) while the ended mapping still names this run.
    if (binding.ended === true || endedChildBindings.get(childId) === binding) {
      void trackEvidence(persistRouteObservations(binding))
    }
  }

  /** The authorization state the live draft really gives these facts, asked through the trusted judge. */
  function authorizationStateOf({ moduleDir, module, slice, scope, grant }) {
    return authorizeWith({ deliveryAuthorization: judge }, authorizationFactsOf({
      call: { moduleDir }, module, slice, scope, grant
    }))
  }

  /**
   * The trusted re-signed executor binding of one attempt, read only from live records.
   *
   * A formal built-in Slice's live reissue obligation names the one child/book allowed to run the
   * current step. An active obligation for this step whose policy, exact book fingerprint or issued
   * name does not match the attempt is a controlled refusal, never an ordinary handover: an old book
   * cannot enter the host under a newer policy, baseline or range. Only an attempt outside any live
   * obligation (no marker, an already passed/completed step, or another stage/part/round) returns
   * `controlled: false` so old paths stay untouched. Once the step and exact book match, a missing or
   * different role, another channel, or a mismatched name/binding still fails closed.
   * @param slice - live Slice record
   * @param attempt - live attempt record
   * @returns `{ controlled, name, problem }`
   */
  function reissueRunBindingOf(slice, attempt) {
    if (slice === null || attempt === null || !isFormalBuiltinSlice(slice)) {
      return { controlled: false, name: '', problem: '' }
    }
    const obligation = reissueObligationOf(slice)
    if (obligation === null) return { controlled: false, name: '', problem: '' }
    const marker = obligation.marker
    const attemptId = textOf(attempt.attemptId)
    if (textOf(marker.stage) !== textOf(attempt.stage)
      || textOf(marker.part) !== textOf(attempt.part)
      || (marker.round ?? null) !== (attempt.round ?? null)) {
      return { controlled: false, name: '', problem: '' }
    }
    const livePolicyId = textOf(deliveryPolicyOf(slice)?.policyId)
    const policyMatches = textOf(marker.policyId) === livePolicyId && livePolicyId !== ''
    const bookPath = textOf(marker.taskBookPath)
    const bookSha = textOf(marker.taskBookSha12).toLowerCase()
    const bookMatches = policyMatches && bookPath !== '' && bookSha !== ''
      && pathKey(textOf(attempt.taskBookPath)) === pathKey(bookPath)
      && textOf(attempt.taskBookSha12).toLowerCase() === bookSha
    if (!bookMatches) {
      const detail = !policyMatches
        ? '当前重签记录对应的是旧政策，旧任务书不能交给宿主'
        : (bookPath === '' || bookSha === ''
          ? '当前重签还没有签发可派发的新任务书，旧任务书不能交给宿主'
          : '这次尝试登记的任务书不是当前重签签发的新任务书，旧任务书不能交给宿主')
      return { controlled: true, name: '', problem: `${detail}；先按最新重签记录用 slice-start 重签并实名登记新书` }
    }
    // The attempt carries the live re-sign step and exact fresh book: it is a controlled re-signed
    // attempt. A missing or conflicting role or channel must not make it look like an ordinary handover
    // and skip the actual-name gate; the server-side registration derives tasker when role is omitted,
    // so any frozen record that still lacks or contradicts it stops here.
    const role = textOf(attempt.role)
    const channel = textOf(attempt.channel) || 'builtin'
    if (role !== 'tasker' || channel !== 'builtin') {
      return {
        controlled: true,
        name: '',
        problem: `重签任务书只能由内置通道的 tasker 执行，这次尝试的通道是「${channel}」、角色是「${role || '空'}」`
      }
    }
    const name = textOf(marker.executorName)
    const hostIds = [
      attemptId,
      textOf(attempt.hostStart?.childId),
      textOf(attempt.hostStart?.runId),
      textOf(attempt.verifiedRun?.childId),
      textOf(attempt.verifiedRun?.runId)
    ].filter((value) => value !== '')
    if (name === '' || !/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === 'lead' || hostIds.includes(name)) {
      return {
        controlled: true,
        name: '',
        problem: `重签记录里没有可核的受信执行者名字（名字缺失、不合宿主命名规则或等于尝试/宿主编号）`
      }
    }
    const bound = textOf(marker.executorAttemptId)
    if (bound === '' || bound !== attemptId) {
      return {
        controlled: true,
        name,
        problem: `重签记录绑定的是执行尝试 ${bound || '（还没绑定）'}，不是这次尝试 ${attemptId}`
      }
    }
    return { controlled: true, name, problem: '' }
  }

  /**
   * Why one controlled re-signed dispatch may not be handed to the host under the actual argument name.
   *
   * The host runs the child under `exec.arguments.name`; that is the run name this adapter checks, not
   * the tool name (`exec.name`), the child/run ids or the attempt number. An ordinary dispatch is not
   * judged here at all, so old paths that never had a re-sign keep their existing handover behavior.
   * @param binding - `reissueRunBindingOf()` result
   * @param runName - the actual `exec.arguments.name` of this call
   * @returns a Chinese refusal sentence, or ''
   */
  function reissueRunNameProblemOf(binding, runName) {
    if (binding.controlled !== true) return ''
    if (binding.problem !== '') {
      return `这次受控重签的尝试还不能交给子智能体：${binding.problem}；`
        + '先在重签记录里核对受信执行者名字和这次尝试的绑定，不要改用旧执行者、工具名、会话编号或尝试编号'
    }
    if (runName !== binding.name) {
      const actual = runName === ''
        ? '没有给出实际子智能体名字（arguments.name）'
        : `实际调用给的名字是「${runName}」`
      return `这次受控重签的尝试只由受信执行者「${binding.name}」启动，但这次调用${actual}，`
        + '对不上受信执行者名字：不交给子智能体，也没有占额度；请用重签结果里的受信名字派发，'
        + '不能用旧执行者、工具名、会话编号或尝试编号代替'
    }
    return ''
  }

  /**
   * The admission check a controlled dispatch runs inside the module lock before it takes the permit.
   *
   * It re-asks the project authorization with the caller/root the host really saw and the draft's live
   * policy, the step this Slice is on, the dependencies that must still block it, the delivery policy
   * version and the task book bytes that are actually on disk now. "Registered" is not "still
   * dispatchable": anything taken back between routing and the lock refuses the entry instead of handing
   * the dispatch over.
   * @param options - `{ moduleDir, sliceId, scope, grant, admittedIssue, runName, route }`; `runName`
   *   is the actual `exec.arguments.name` of this call and `route` is the synchronous current
   *   route/permission check of this dispatch
   * @returns a synchronous premise check returning a Chinese reason, or ''
   */
  function dispatchAdmissionOf({
    moduleDir, sliceId, scope, grant, admittedIssue = null, runName = '', route = null
  }) {
    return ({ module, slice, attempt }) => {
      const state = authorizationStateOf({ moduleDir, module, slice, scope, grant })
      if (state !== 'authorized') return authorizationProblemOf(state)
      // A dispatch of a suspended Slice never starts; the interrupting Slice may start only once its
      // suspension is really suspended and the isolation proof is bound to it.
      const suspended = suspensionProblemOf(module, {
        action: 'delivery-attempt', sliceId, params: { op: 'started', attemptId: textOf(attempt?.attemptId) }
      })
      if (suspended !== null) return suspended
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
      // The actual child name of this call has to be the name the controlled re-sign issued for this
      // very attempt. It is re-read from the live draft inside every lock, so a changed binding or a
      // different argument name cannot ride on an earlier observation.
      const runNameProblem = reissueRunNameProblemOf(reissueRunBindingOf(slice, attempt), runName)
      if (runNameProblem !== '') return runNameProblem
      // The concrete tool definition, current permission snapshot, available instance, role duty and
      // exact route/effort are judged again against the live attempt. The frozen selection written with
      // the permit must still be the one this dispatch is about to hand over.
      if (isPlainObject(route) && typeof route.problemOf === 'function') {
        const routeProblem = textOf(route.problemOf(attempt))
        if (routeProblem !== '') return routeProblem
        if (route.selectionRequired === true) {
          if (!isPlainObject(route.selection)) {
            return `尝试 ${textOf(attempt?.attemptId)} 没有冻结本次受信最终选择；真正放行前不能确认派发路由`
          }
          if (selectionKeyOf(attempt?.routeSelection) !== selectionKeyOf(route.selection)) {
            return `尝试 ${textOf(attempt?.attemptId)} 登记的受信最终选择在这次派发期间变了；`
              + '不按旧选择交给子智能体，先核对记录'
          }
        }
      }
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
   * Await the very same persistence promise completePair started for this exact child run.
   *
   * The controlled host persists `verifiedRun` after the child starts (fire-and-forget). A fast child
   * may finish writing its artifact before that module update lands; a successful-write observer can
   * await this promise and then re-read the record instead of guessing or polling. It never resolves
   * a different run's promise, never writes anything and never claims persistence: the caller re-reads
   * the module and only the record's own verifiedRun/hostStart proof decides.
   * @param query - `{ childId, runId, parentSessionId }`
   * @returns `{ known, waited, persisted }`
   */
  async function awaitPersistedRunOf(query = {}) {
    if (disposed) return { known: false, waited: false, persisted: false }
    const child = textOf(query?.childId)
    const run = textOf(query?.runId)
    const parent = textOf(query?.parentSessionId)
    if (child === '' || run === '' || parent === '') return { known: false, waited: false, persisted: false }
    let entry = null
    const binding = childBindings.get(child) ?? endedChildBindings.get(child) ?? null
    if (binding !== null && textOf(binding.childId) === child
      && textOf(binding.runId) === run && textOf(binding.parentSessionId) === parent) {
      entry = entries.get(binding.claimId) ?? null
    }
    if (entry === null) {
      for (const candidate of entries.values()) {
        if (!isPlainObject(candidate) || !isPlainObject(candidate.start)) continue
        if (textOf(candidate.start.childId) !== child
          || textOf(candidate.start.runId) !== run
          || textOf(candidate.start.parentSessionId) !== parent) continue
        entry = candidate
        break
      }
    }
    if (entry === null) return { known: false, waited: false, persisted: false }
    const promise = entry.persistPromise
    if (promise === null || typeof promise?.then !== 'function') {
      return { known: true, waited: false, persisted: entry.persisted === true }
    }
    try {
      await promise
    } catch {
      /* persistRun records its own failures; the caller re-reads the module and refuses without proof */
    }
    return { known: true, waited: true, persisted: entry.persisted === true }
  }

  /**
   * Persist the actual model-call route observations of a bound run before its process ends.
   *
   * The observations come from the trusted route seam (the composition's trusted evidence, or the host
   * settled assistant messages captured above). They are evidence only; the selection was already frozen
   * at the start permit, and the receipt path judges the persisted observations with the pure layer.
   * @param binding - the bound run record
   */
  function persistRouteObservations(binding) {
    if (disposed || !isPlainObject(binding)) return Promise.resolve()
    // Writes for one binding are serialized so a late observation cannot be overwritten by an earlier
    // snapshot and cannot be skipped forever by a one-shot "persisted" boolean.
    const previous = typeof binding.routePersistChain?.then === 'function'
      ? binding.routePersistChain
      : Promise.resolve()
    const next = previous.catch(() => {}).then(() => persistRouteObservationsNow(binding))
    binding.routePersistChain = next.catch(() => {})
    return next
  }

  async function persistRouteObservationsNow(binding) {
    if (disposed || !isPlainObject(binding)) return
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
    const execution = {
      channel: 'builtin',
      source: 'host',
      attemptId: binding.attemptId,
      tool: textOf(attempt.startPermit?.tool),
      sliceId: binding.sliceId,
      planGeneration: binding.planGeneration,
      parentSessionId: binding.parentSessionId,
      childId: binding.childId,
      runId: binding.runId,
      messageId: binding.messageId,
      stage: textOf(attempt.stage)
    }
    let observations = null
    try {
      observations = await routeSeam.observationsOf({
        phase: 'receive',
        channel: 'builtin',
        attempt,
        execution,
        agent: binding.grant?.caller ?? null,
        module,
        slice,
        moduleDir: binding.moduleDir
      })
    } catch {
      observations = null
    }
    if (!Array.isArray(observations) || observations.length === 0) return
    try {
      const written = await recordRouteObservations({
        moduleDir: binding.moduleDir,
        sliceId: binding.sliceId,
        attemptId: binding.attemptId,
        claimId: binding.claimId,
        observations,
        expect: {
          session: binding.session,
          policyId: binding.policyId,
          artifactPath: binding.artifactPath,
          taskBookSha12: binding.taskBookSha12,
          planGeneration: binding.planGeneration
        },
        admit: evidenceAdmissionOf({
          moduleDir: binding.moduleDir,
          sliceId: binding.sliceId,
          scope: { sliceId: binding.sliceId, planGeneration: binding.planGeneration },
          grant: binding.grant
        }),
        at: clock()
      })
      if (written.changed === true || written.already === true) binding.routePersisted = true
      else if (textOf(written.reason) !== '') warn(`实际路由观测没有写进去：${written.reason}`)
    } catch (error) {
      warn(`实际路由观测没有写进去：${String(error?.message ?? error)}`)
    }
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
    const binding = bindings.get(runId)
    if (binding === undefined) return
    const terminal = terminals.get(runId)
    if (terminal !== undefined) {
      await persistRouteObservations(binding)
      await persistPublish(binding, runId, terminal.text)
      markBindingEnded(binding)
      return
    }
    // An end that arrived before the binding was complete (even without a receipt-like closing text) still
    // proves this run finished: persist its observations and unbind the active child mapping.
    if (entry.endedEarly === true) {
      await persistRouteObservations(binding)
      markBindingEnded(binding)
    }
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
    childBindings.delete(binding.childId)
    childBindings.set(binding.childId, binding)
    endedChildBindings.delete(binding.childId)
    latestRunByChild.set(binding.childId, binding.runId)
    adoptPendingObservations(binding)
    adoptEarlyEnd(binding, entry)
    while (childBindings.size > BINDING_LIMIT) {
      const oldest = childBindings.keys().next().value
      if (oldest === undefined) break
      childBindings.delete(oldest)
    }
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
    noteLegacyStart(childId, parentSessionId, runId)
    // The child really started a new run: any active or ended binding of an older run for this child is no
    // longer the current executor, so new-step events cannot be attributed to the old run.
    supersedeChildBinding(childId, runId)
    latestRunByChild.set(childId, runId)
    while (latestRunByChild.size > BINDING_LIMIT) {
      const oldest = latestRunByChild.keys().next().value
      if (oldest === undefined) break
      latestRunByChild.delete(oldest)
    }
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
    noteLegacyEnd(childId, runId)
    const text = textOfContent(info.lastAssistantMessage)
    const binding = bindings.get(runId)
    if (binding !== undefined) {
      if (childId !== binding.childId || parentSessionId !== binding.parentSessionId) return
      markBindingEnded(binding)
      // Route observations are persisted when the run ends even if its closing message is not a receipt:
      // a mismatched run must still leave its actual route evidence for the receipt check to refuse.
      void trackEvidence(persistRouteObservations(binding))
      if (text === '') return
      if (isReceiptLike(text)) {
        remember(terminals, runId, { runId, childId, parentSessionId, text, at: clock() })
        void trackEvidence(persistPublish(binding, runId, text).catch((error) => {
          warn(`发布证据核对失败：${String(error?.message ?? error)}`)
        }))
      }
      return
    }
    // Not bound yet: the end may have arrived before the start/binding or before the closing observations.
    // Keep it for the exact child/parent/run only when it is evidently related to this pilot (a pending
    // start, a receipt-like text, or an open dispatch call of the same parent); completePair adopts it.
    const pendingStart = starts.get(childId)
    const startMatches = pendingStart !== undefined && textOf(pendingStart.runId) === runId
    const openDispatch = [...entries.values()].some((entry) => entry.state === 'active' && entry.session === parentSessionId)
    if (!startMatches && !isReceiptLike(text) && !openDispatch) return
    rememberEarlyEnd({ childId, parentSessionId, runId, text, at: clock() })
  }

  /**
   * The writer admission of one built-in attempt against the live records and the trusted host seam.
   * @param moduleDir - module directory the observation belongs to
   * @param module - the live module document
   * @param slice - the live Slice record
   * @param attempt - the live attempt record
   * @param action - `start` before the permit, `handover` right before the original tool
   * @param now - the injectable request time for this writer observation
   * @returns `writerAdmissionOf()` result
   */
  function writerAdmissionOfAttempt(moduleDir, module, slice, attempt, action, now) {
    const boundary = isPlainObject(attempt?.writerBoundary) ? attempt.writerBoundary : null
    const target = writerTargetOfAttempt(module, slice, attempt, {
      attemptId: textOf(attempt?.attemptId),
      executionId: textOf(boundary?.executionId)
    })
    const gate = isPlainObject(writerGate) && typeof writerGate.claim === 'function' ? writerGate : null
    let gateFacts = null
    if (gate !== null) {
      gateFacts = {}
      if (typeof gateFactsOf === 'function') {
        try {
          const facts = gateFactsOf({ moduleDir, module, slice, attempt, action })
          if (isPlainObject(facts)) gateFacts = facts
        } catch {
          // A gate without its facts refuses on its own; the adapter never invents them.
          gateFacts = {}
        }
      }
    }
    return writerAdmissionOf({
      module,
      moduleDir,
      action,
      target,
      hostEvidence: writeEvidence,
      recordedBoundary: boundary,
      now,
      ...(gate === null ? {} : { gate, gateFacts })
    })
  }

  /** The parsed time of one clock reading, or null when the clock returned something unusable. */
  function clockTimeOf(value) {
    const text = textOf(value)
    if (text === '') return null
    const ms = Date.parse(text)
    return Number.isFinite(ms) ? { text, ms } : null
  }

  /**
   * Why one live attempt can no longer receive this dispatch at handover, or an empty sentence.
   *
   * The check is shared by the pre-observation and final synchronous gates. It verifies the plan
   * generation, that the module is still open, that the attempt is still the same reserved attempt this
   * dispatch routed by (session, task, step, part, round, role, channel, policy, destination and task
   * book) and that the start permit this dispatch wrote is still held on an unstarted attempt.
   */
  function handoverAttemptProblemOf({ module, slice, attempt, snapshot, claim, session }) {
    if (textOf(module?.closedAt) !== '') {
      return '真正放行前模块已经关闭，这次没有交给子智能体、也没有扣额度；先核对模块记录'
    }
    if (generationOf(module) !== snapshot.planGeneration) {
      return '真正放行前模块已经换了计划代次，这次没有交给子智能体、也没有扣额度；先核对记录'
    }
    if (slice === null || attempt === null || !isTeamDelivery(slice)) {
      return '真正放行前记录里已经找不到这次尝试，这次没有交给子智能体、也没有扣额度；先核对模块记录'
    }
    if (textOf(attempt.session) !== session
      || textOf(attempt.artifactPath) !== snapshot.artifactPath
      || textOf(attempt.taskBookPath) !== snapshot.taskBookPath
      || textOf(attempt.taskBookSha12).toLowerCase() !== snapshot.taskBookSha12
      || textOf(attempt.policyId) !== snapshot.policyId
      || textOf(attempt.taskId) !== snapshot.taskId
      || textOf(attempt.stage) !== snapshot.stage
      || textOf(attempt.part) !== snapshot.part
      || (Number.isInteger(attempt.round) ? attempt.round : null) !== snapshot.round
      || (textOf(attempt.channel) || 'builtin') !== snapshot.channel
      || textOf(attempt.role) !== snapshot.role) {
      return '真正放行前这次尝试的登记身份或启动资格变了，这次没有交给子智能体、也没有扣额度；'
        + '先核对模块记录再重新派发'
    }
    const task = (Array.isArray(slice.deliveryV2?.tasks) ? slice.deliveryV2.tasks : [])
      .find((item) => textOf(item?.taskId) === snapshot.taskId) ?? null
    if (task !== null && textOf(task.currentAttemptId) !== snapshot.attemptId) {
      return '真正放行前这个任务已经换了当前尝试，这次没有交给子智能体、也没有扣额度；先核对模块记录'
    }
    const permitProblem = heldStartPermitProblemOf(attempt, { claimId: claim.claimId, session })
    if (permitProblem !== '') {
      return `真正放行前启动资格失效，这次没有交给子智能体、也没有扣额度：${permitProblem}`
    }
    return ''
  }

  /** Whether one clock reading is not earlier than another, with an empty sentence when ordered. */
  function timeOrderProblemOf(later, earlier, label) {
    const laterTime = clockTimeOf(later)
    const earlierTime = clockTimeOf(earlier)
    if (laterTime === null || earlierTime === null) return `${label}没有有效时间，不能核对放行顺序`
    if (laterTime.ms < earlierTime.ms) return `${label}的时间倒退了，不能按旧观察或旧资格放行`
    return ''
  }

  /** The host facts of one old-path hold, asked through the composition's own facts function. */
  function legacyHostFactsOf(request) {
    if (typeof gateFactsOf !== 'function') return null
    return gateFactsOf({
      moduleDir: request.moduleDir,
      module: request.module,
      slice: request.slice,
      attempt: null,
      action: request.phase,
      sliceId: request.sliceId,
      planGeneration: request.planGeneration,
      session: request.session,
      taskId: request.taskId,
      attemptId: request.attemptId,
      requestId: request.requestId,
      phase: request.phase,
      intent: request.intent,
      protocol: 'legacy'
    })
  }

  /** Whether the old-path write-area boundary is wired in both directions, and what it holds now. */
  function legacyWriterStatus() {
    const wiring = legacyWriterWiringOf({ gate: writerGate, factsOf: legacyFactsOf })
    return {
      wired: wiring.wired,
      problems: [...wiring.problems],
      holds: legacyHolds.size,
      unaccounted: legacyUnaccounted.size
    }
  }

  /** Remember one session as a derived writer of one held old-path execution. */
  function coverLegacySession(childId, holdId) {
    legacyCovered.delete(childId)
    legacyCovered.set(childId, holdId)
    while (legacyCovered.size > LEGACY_COVERED_LIMIT) {
      const oldest = legacyCovered.keys().next().value
      if (oldest === undefined) break
      legacyCovered.delete(oldest)
    }
  }

  /**
   * Keep one old-path occupation addressable; the authority keeps every record, this table is bounded.
   */
  function rememberLegacyHold(hold) {
    legacyHolds.set(hold.holdId, hold)
    while (legacyHolds.size > LEGACY_HOLD_LIMIT) {
      const oldest = legacyHolds.keys().next().value
      if (oldest === undefined) break
      legacyHolds.delete(oldest)
    }
  }

  /** The only live old-path occupation one session opened itself, or null when it is not the only one. */
  function soleLiveLegacyHoldOfSession(sessionId) {
    let found = null
    for (const hold of legacyHolds.values()) {
      if (hold.session !== sessionId || hold.released) continue
      if (found !== null) return null
      found = hold
    }
    return found
  }

  /**
   * Remember which held old-path execution one child session belongs to.
   *
   * Everything below a session that holds an occupation is a derived writer of that execution and writes
   * through its occupation: the child started inside the held dispatch, a child the holder session
   * starts later, and every child of those. A session that holds nothing itself is not covered, so a
   * parallel dispatch of the same root still has to hold the area on its own.
   */
  function noteLegacyStart(childId, parentSessionId, runId) {
    if (legacyHolds.size === 0 && legacyCovered.size === 0 && legacyReleased.size === 0) return
    const context = als.getStore()
    const open = isPlainObject(context?.legacy) && context.phase === 'next' && context.token === context.legacy.token
      ? context.legacy
      : null
    const inherited = legacyCovered.get(parentSessionId)
    const hold = open !== null && open.session === parentSessionId
      ? open
      : (inherited !== undefined ? (legacyHolds.get(inherited) ?? null) : soleLiveLegacyHoldOfSession(parentSessionId))
    if (hold !== null && !hold.released) {
      // Only the child of this very dispatch call, or - once the call returned - the only child the sole
      // live hold of that session ever saw, decides when the occupation may be released.
      if (!hold.started && (open === hold || (open === null && hold.settled))) {
        hold.started = true
        hold.childId = childId
        hold.runId = runId
      }
      coverLegacySession(childId, hold.holdId)
      return
    }
    const released = legacyReleased.get(parentSessionId)
    if (released !== undefined) void trackEvidence(registerLateLegacyStart(released, childId, runId))
  }

  /**
   * Register a child that started after the occupation of its execution was released.
   *
   * The authority only releases on its own proof that the writer can be neither started nor reactivated.
   * A start that arrives anyway is a writer nobody holds. It is registered now, under a new occupation
   * of the same session and area, so the new protocol sees it; when even that is refused the start is
   * kept as unaccounted and reported instead of being forgotten.
   */
  async function registerLateLegacyStart(released, childId, runId) {
    if (disposed) return
    const unaccounted = (why) => {
      legacyUnaccounted.delete(childId)
      legacyUnaccounted.set(childId, { childId, runId, at: clock(), why })
      while (legacyUnaccounted.size > LEGACY_UNACCOUNTED_LIMIT) {
        const oldest = legacyUnaccounted.keys().next().value
        if (oldest === undefined) break
        legacyUnaccounted.delete(oldest)
      }
      warn(`旧路延迟启动的子会话没有登记进写区权威：${why}`)
    }
    let module
    try {
      module = await readModule(released.moduleDir)
    } catch (error) {
      unaccounted(`读不到模块记录（${String(error?.message ?? error)}）`)
      return
    }
    const area = moduleWriteAreaOf(module)
    if (!sameLegacyWriterArea(area.roots, released.areas)) return
    const own = await legacyWriterHoldOf({
      context: legacyGateContext,
      module,
      moduleDir: released.moduleDir,
      sliceId: released.sliceId,
      session: released.session,
      requestId: legacyWriterRequestIdOf(null),
      taskId: released.taskId,
      gateRequired: true
    })
    if (own.ok !== true) {
      unaccounted((Array.isArray(own.problems) ? own.problems : []).join('；') || '写区权威没有放行')
      return
    }
    rememberLegacyHold({
      holdId: own.occupation.occupationId,
      occupation: own.occupation,
      moduleDir: released.moduleDir,
      sliceId: released.sliceId,
      taskId: released.taskId,
      session: released.session,
      requestId: own.facts.requestId,
      areas: [...area.roots],
      token: null,
      started: true,
      ended: false,
      settled: true,
      childId,
      runId,
      released: false,
      releasing: false
    })
    coverLegacySession(childId, own.occupation.occupationId)
  }

  /**
   * Release one old-path occupation once its execution cannot write any more.
   *
   * The authority decides: it releases only on its own proof that every process of the registered
   * execution has exited, that the scene is unchanged and that the writer cannot be started or
   * reactivated. That a child start was never observed is not such a proof, and neither is the end of
   * one run: a background process nobody can account for, or a writer the host can still start, keeps
   * the occupation, and so keeps the area closed to everybody else.
   */
  async function settleLegacyHold(hold) {
    if (hold.released || hold.releasing) return
    if (hold.started && !hold.ended) return
    hold.releasing = true
    let released
    try {
      released = await legacyWriterReleaseOf({
        context: legacyGateContext,
        moduleDir: hold.moduleDir,
        sliceId: hold.sliceId,
        session: hold.session,
        requestId: hold.requestId,
        occupation: hold.occupation
      })
    } catch (error) {
      released = { ok: false, state: 'unknown', problems: [String(error?.message ?? error)] }
    }
    hold.releasing = false
    if (released.ok === true) {
      hold.released = true
      legacyHolds.delete(hold.holdId)
      const facts = {
        moduleDir: hold.moduleDir,
        sliceId: hold.sliceId,
        taskId: hold.taskId,
        session: hold.session,
        areas: [...hold.areas],
        at: clock()
      }
      // Every session that wrote through this occupation is remembered as released, so a start that
      // arrives after the proof is registered again instead of running next to the next writer.
      const sessions = [hold.session]
      for (const [sessionId, holdId] of legacyCovered) {
        if (holdId === hold.holdId) sessions.push(sessionId)
      }
      for (const sessionId of sessions) {
        legacyReleased.delete(sessionId)
        legacyReleased.set(sessionId, facts)
      }
      while (legacyReleased.size > LEGACY_RELEASED_LIMIT) {
        const oldest = legacyReleased.keys().next().value
        if (oldest === undefined) break
        legacyReleased.delete(oldest)
      }
      return
    }
    warn(`旧路写区占用没有释放，继续保留：${(Array.isArray(released.problems) ? released.problems : []).join('；')}`)
  }

  /** The end of one bound old-path run: its occupation may now be released on the authority's proof. */
  function noteLegacyEnd(childId, runId) {
    if (legacyHolds.size === 0) return
    const hold = [...legacyHolds.values()]
      .find((item) => item.childId === childId && item.runId === runId && !item.ended)
    if (hold === undefined) return
    hold.ended = true
    void trackEvidence(settleLegacyHold(hold))
  }

  /**
   * Why a new-protocol dispatch may not be opened on this module's write area, or an empty sentence.
   *
   * The new protocol may only be opened when the old path of the same physical area is connected to the
   * same authority, so that every old writer becomes a registered holder, and when the trusted
   * composition proves that no writer outside that authority can still write the area. Anything else
   * keeps the old default: the old path runs unchanged and the new protocol is not opened.
   */
  async function legacyBoundaryProblemOf(moduleDir, module) {
    const wiring = legacyWriterWiringOf({ gate: writerGate, factsOf: legacyFactsOf })
    if (!wiring.wired) {
      return `旧路没有接到同一个写区权威，不能开放新协议写任务（${wiring.problems.join('；')}）；保留旧默认`
    }
    const area = moduleWriteAreaOf(module)
    if (area.complete !== true || area.roots.length === 0) {
      return `这个模块的写区读不出来（${area.problem || '没有可核对的登记工作区'}），`
        + '不能清点现存的旧写者；不开放新协议写任务'
    }
    let answer = null
    try {
      answer = await legacyFactsOf({ kind: 'unmanaged', moduleDir, areas: [...area.roots] })
    } catch (error) {
      return `读不出这个写区现存旧写者的清点结果（${String(error?.message ?? error)}）；不开放新协议写任务`
    }
    const problem = legacyWriterUnmanagedProblemOf(answer)
    if (problem !== '') return `${problem}；不开放新协议写任务`
    // The trusted source has just re-proved the area clean: starts nobody could register no longer count.
    legacyUnaccounted.clear()
    return ''
  }

  /**
   * The `tools/execute` around-dispatch of an ordinary instruction that is no registered new-protocol
   * dispatch.
   *
   * The old path keeps its behaviour exactly when no shared write-area authority is installed or when
   * the composition cannot say which area an ordinary dispatch writes. With both, a dispatch that may
   * write a controlled area has to hold the same authority's occupation before the native tool is
   * entered: a new-protocol occupation, another module's occupation or an answer nobody can give stops
   * it instead of letting it write next to them. Nothing here changes the protocol of a record.
   */
  async function handleLegacyExecute(exec, next, { toolName, prompt, runName, agent }) {
    if (legacyAuthority === null || legacyFactsOf === null) return next()
    let scope = null
    try {
      scope = await legacyFactsOf({
        kind: 'dispatch', tool: toolName, agent, sessionId: textOf(agent?.id), prompt, runName
      })
    } catch (error) {
      return refusalResult(`读不出这次旧路派发的写区范围（${String(error?.message ?? error)}）：`
        + '不能证明它不会写入受控写区，这次没有交给子智能体')
    }
    const kind = legacyWriterScopeOf(scope)
    if (kind === 'none') return next()
    if (kind === 'unknown') {
      return refusalResult('受信来源没有说清这次旧路派发会不会写入受控写区：按未知处理，这次没有交给子智能体')
    }
    const scopeProblem = legacyWriterScopeProblemOf(scope)
    if (scopeProblem !== '') return refusalResult(`${scopeProblem}；这次旧路写任务没有交给子智能体`)
    if (disposed) return refusalResult('交付试点适配器已经卸载，这次旧路写任务没有交给子智能体')
    if (!isTrustedDefinitionOf(toolName, isPlainObject(exec.definition) ? exec.definition : null)) {
      return refusalResult('这次旧路写任务经由的工具定义不是宿主显式安装时绑定的那一个：'
        + '不能确认它走的是受控写区边界，这次没有交给子智能体')
    }
    const sessionId = textOf(agent?.id)
    if (sessionId === '') {
      return refusalResult('这次旧路写任务没有宿主给出的调用者会话，不能登记写区占用；这次没有交给子智能体')
    }
    const moduleDir = resolveAbsolute(textOf(scope.moduleDir))
    let module
    try {
      module = await readModule(moduleDir)
    } catch (error) {
      return refusalResult(`读不到这次旧路写任务所属的模块记录（${String(error?.message ?? error)}）：`
        + '不能核对写区，这次没有交给子智能体')
    }
    // A module with any suspended / stopping Slice takes no legacy write task: the old path writes the
    // shared main workspace and has no formal V2 isolation binding, so it could silently advance the
    // paused Slice or write next to its retained work.
    if (moduleSuspendedOf(module)) {
      return refusalResult('这个模块有挂起或停写待核的片：旧路写任务不能交给子智能体（它走共享主工作区）；'
        + '暂停期只有插队片按正式 V2 在独立写区工作，先恢复被暂停的片再继续旧路')
    }
    const area = moduleWriteAreaOf(module)
    if (area.complete !== true || area.roots.length === 0) {
      return refusalResult(`这个模块的写区读不出来（${area.problem || '没有可核对的登记工作区'}）：`
        + '这次旧路写任务没有交给子智能体')
    }
    // A derived writer of a held execution writes through the occupation of that execution: it continues
    // the very same request, session and occupation under the authority's lock instead of opening a
    // second one, and it is refused when that occupation is no longer the one this process opened.
    const coverId = legacyCovered.get(sessionId)
    const cover = coverId === undefined ? null : (legacyHolds.get(coverId) ?? null)
    if (cover !== null && !cover.released && sameLegacyWriterArea(area.roots, cover.areas)) {
      const continued = await legacyWriterHoldOf({
        context: legacyGateContext,
        module,
        moduleDir: cover.moduleDir,
        sliceId: cover.sliceId,
        session: cover.session,
        requestId: cover.requestId,
        taskId: cover.taskId,
        occupation: cover.occupation,
        gateRequired: true
      })
      if (continued.ok === true && sameLegacyWriterOccupation(continued.occupation, cover.occupation)) {
        return next()
      }
      return refusalResult(legacyWriterRefusalTextOf(continued.ok === true
        ? { problems: ['这条旧路写区占用已经不是在册的那一条（编号或版本变了）'] }
        : continued))
    }
    const own = await legacyWriterHoldOf({
      context: legacyGateContext,
      module,
      moduleDir,
      sliceId: textOf(scope.sliceId),
      session: sessionId,
      requestId: legacyWriterRequestIdOf(scope),
      taskId: textOf(scope.taskId),
      gateRequired: true
    })
    if (own.ok !== true) return refusalResult(legacyWriterRefusalTextOf(own))
    const hold = {
      holdId: own.occupation.occupationId,
      occupation: own.occupation,
      moduleDir,
      sliceId: textOf(scope.sliceId),
      taskId: textOf(scope.taskId),
      session: sessionId,
      requestId: own.facts.requestId,
      areas: [...area.roots],
      token: exec.token,
      started: false,
      ended: false,
      settled: false,
      childId: '',
      runId: '',
      released: false,
      releasing: false
    }
    rememberLegacyHold(hold)
    let result = null
    let failure = null
    try {
      result = await als.run({ legacy: hold, token: exec.token, phase: 'next' }, () => next())
    } catch (error) {
      failure = error
    }
    hold.settled = true
    void trackEvidence(settleLegacyHold(hold))
    if (failure !== null) throw failure
    return result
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
    const toolName = textOf(exec.name) || textOf(exec.definition?.name)
    if (!allowedTools.has(toolName)) return next()
    const args = isPlainObject(exec.arguments) ? exec.arguments : {}
    const prompt = textOf(args.prompt)
    if (prompt === '') return next()
    // The actual child name the host launches is `arguments.name`; `exec.name` is only the tool name.
    const runName = textOf(args.name)
    const agent = isPlainObject(exec.agent) ? exec.agent : null
    const route = await routeOf(prompt, textOf(agent?.id))
    if (route.state === 'ordinary') return handleLegacyExecute(exec, next, { toolName, prompt, runName, agent })
    // A controlled instruction identified while the adapter is going away must never fall through to
    // the original tool: uninstalling is not a proof that nothing should be controlled.
    if (disposed) return refusalResult('交付试点适配器已经卸载，这次受控派发没有交给子智能体')
    if (!isTrustedDefinitionOf(toolName, isPlainObject(exec.definition) ? exec.definition : null)) {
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
    // The concrete request of this call: the actual tool definition the host is about to run, the
    // per-call override arguments the Lead passed, and the attempt it is bound to. This is the request
    // that must be authorized by the current trusted snapshot; it is not proof that the override
    // really took effect (that is judged from the actual run observations at receipt).
    const rawDefinition = isPlainObject(exec.definition) ? exec.definition : null
    const probeTools = hostToolsOf()
    const routeProbe = routeSeam.instancesOf({
      phase: 'dispatch', channel: 'builtin', tool: toolName, definition: rawDefinition, agent, tools: probeTools
    })
    const routeInstance = (Array.isArray(routeProbe) ? routeProbe : [])
      .find((item) => textOf(item?.name) === toolName) ?? null
    const modelSelection = routeInstance?.modelSelection === true
    const provider = textOf(args.provider)
    const model = textOf(args.model)
    const request = {
      attemptId: snapshot.attemptId,
      taskId: snapshot.taskId,
      role: snapshot.role,
      stage: snapshot.stage,
      channel: 'builtin',
      session: snapshot.session,
      sliceId: snapshot.sliceId,
      planGeneration: snapshot.planGeneration,
      ...(snapshot.part === null || snapshot.part === '' ? {} : { part: snapshot.part }),
      ...(Number.isInteger(snapshot.round) ? { round: snapshot.round } : {}),
      tool: toolName,
      modelSelection,
      ...(provider === '' && model === '' ? {} : { route: { provider, model } }),
      ...(Object.hasOwn(args, 'reasoning_effort') ? { effort: args.reasoning_effort } : {})
    }
    const routeFacts = {
      phase: 'dispatch', channel: 'builtin', attempt: route.attempt, request,
      definition: rawDefinition, agent, tools: probeTools
    }
    // The trusted final selection is frozen with the start permit only after the route check passes;
    // for a per-call tool it is the explicit per-call selection, for a fixed instance its unique
    // trusted binding. It is never filled in from a configuration default or a permission set.
    const routeSelection = routeSeam.selectionOf(routeFacts)
    if (!isPlainObject(routeSelection) && typeof routeSeam.selectionDeclaredOf === 'function'
      && routeSeam.selectionDeclaredOf(routeFacts) === true) {
      return refusalResult('这次受控派发的受信路由选择回调明确返回空：不能回退到按次参数或固定绑定来补造选择；不启动')
    }
    const routeProblemOf = (liveAttempt) => {
      // The available tool instance is sampled again at each check, so an instance that went away
      // between the permit and the hand-over is refused instead of being judged on the earlier table.
      const liveTools = hostToolsOf()
      return dispatchRouteProblemOf({
        attempt: liveAttempt,
        request,
        trusted: routeSeam.trustedOf({ ...routeFacts, attempt: liveAttempt, tools: liveTools }),
        ...(isPlainObject(routeSelection) ? { selection: routeSelection } : {})
      })
    }
    const routeGate = { problemOf: routeProblemOf, selection: routeSelection, selectionRequired: false }
    /**
     * Re-read the trusted final selection right before the hand-over.
     *
     * The first read happened before the asynchronous start permit, write-area admission and task-book
     * reads. An empty answer or another selection is a withdrawal of what was frozen: the old selection
     * is never handed to the original tool, and the new one is not silently adopted in its place. The
     * same call facts are read again, so only the live trusted source can change the answer.
     * @returns a Chinese refusal sentence, or ''
     */
    const currentSelectionProblemOf = () => {
      let current
      try {
        current = routeSeam.selectionOf(routeFacts)
      } catch (error) {
        return `真正放行前读不到这次派发的受信路由选择（${String(error?.message ?? error)}）；`
          + '不能把占资格前的旧选择交给子智能体，这次没有交给子智能体、也没有扣额度'
      }
      if (!isPlainObject(current) && typeof routeSeam.selectionDeclaredOf === 'function'
        && routeSeam.selectionDeclaredOf(routeFacts) === true) {
        return '真正放行前这次派发的受信路由选择回调返回空：不能把占资格前冻结的旧选择交给子智能体；'
          + '这次没有交给子智能体、也没有扣额度'
      }
      if (selectionKeyOf(current) !== selectionKeyOf(routeSelection)) {
        return '真正放行前这次派发的受信路由选择和占资格时冻结的选择不一致：'
          + '不能把旧选择交给子智能体，也不自动改选现在这一条；这次没有交给子智能体、也没有扣额度'
      }
      return ''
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
    // The permit is not the dispatch. Before taking the start permit, re-read the records and ask the
    // trusted host whether this built-in execution may write: every other potential writer has to be
    // proven stopped, this execution read-only, or both sides proven isolated. A missing, stale or
    // permission-changed observation refuses before any permit is written.
    let startModule
    try {
      startModule = await readModule(route.moduleDir)
    } catch (error) {
      return refusalResult(`占启动资格前读不到试点模块记录，不能核对写区：${String(error?.message ?? error)}`)
    }
    const startSlice = sliceOf(startModule, route.sliceId)
    const startAttempt = startSlice === null ? null : attemptOf(startSlice, snapshot.attemptId)
    if (startSlice === null || startAttempt === null || !isTeamDelivery(startSlice)) {
      return refusalResult('占启动资格前记录里已经找不到这次尝试，不能核对写区；先核对模块记录再派发')
    }
    // A shared write-area authority is installed, so this area claims to be arbitrated between the old
    // path and the new protocol. That claim only holds when the old path is connected to the same
    // authority and no writer outside it can still write the area; otherwise nothing is opened here.
    if (isPlainObject(writerGate) && typeof writerGate.claim === 'function') {
      const legacyProblem = await legacyBoundaryProblemOf(route.moduleDir, startModule)
      if (legacyProblem !== '') return refusalResult(legacyProblem)
    }
    const startHadBoundary = isPlainObject(startAttempt.writerBoundary) ? startAttempt.writerBoundary : null
    const startNow = clock()
    if (clockTimeOf(startNow) === null) {
      return refusalResult('占启动资格前宿主没有给出有效时间，不能核对写区观察；这次没有占用启动资格')
    }
    const startWriter = await writerAdmissionOfAttempt(
      route.moduleDir, startModule, startSlice, startAttempt, 'start', startNow
    )
    if (!startWriter.ok) {
      return refusalResult(writerRefusalTextOf(startWriter, {
        sliceId: route.sliceId,
        taskId: snapshot.taskId,
        phase: 'start'
      }))
    }
    if (startHadBoundary !== null
      && writerBoundaryKeyOf(startWriter.boundary) !== writerBoundaryKeyOf(startHadBoundary)) {
      return refusalResult('登记时核对的写区依据和占资格前的实时观察对不上，这次没有占用启动资格；'
        + '重新核对记录后再派发')
    }
    const startRevision = startModule.revision
    // The occupation a shared write-area authority opened for this start is recorded with the permit, so
    // the hand-over can require the very same occupation and version again.
    const startOccupation = isPlainObject(startWriter.occupation) ? startWriter.occupation : null
    const writerAdmit = ({ module: draft, attempt: liveAttempt }) => {
      // The observation and admission were judged against exactly this revision. Comparing the revision
      // inside the permit lock is stronger than comparing a summary of blockers: any registration,
      // start, cancellation, check or policy change between observation and permit makes it stale.
      if (draft.revision !== startRevision) {
        return '这次派发占启动资格期间模块记录变了（可能有别的写者、检查或登记）；'
          + '这次不占资格，先重新核对模块记录'
      }
      const liveBoundary = isPlainObject(liveAttempt.writerBoundary) ? liveAttempt.writerBoundary : null
      if (startHadBoundary !== null) {
        if (writerBoundaryKeyOf(liveBoundary) !== writerBoundaryKeyOf(startHadBoundary)) {
          return '这次派发对应的写区依据在占资格期间变了；先核对记录，不要按旧派发重试'
        }
      } else if (liveBoundary !== null) {
        return '这次派发对应的写区依据在占资格期间变了；先核对记录，不要按旧派发重试'
      }
      return ''
    }
    let claim
    const claimNow = clock()
    const claimTime = clockTimeOf(claimNow)
    const startTime = clockTimeOf(startNow)
    if (claimTime === null || startTime === null || claimTime.ms < startTime.ms) {
      return refusalResult('占启动资格前宿主时间倒退了，不能核对观察和占资格顺序；这次没有占用启动资格')
    }
    try {
      claim = await claimDispatchStart({
        moduleDir: route.moduleDir,
        sliceId: route.sliceId,
        attemptId: snapshot.attemptId,
        session: lead.rootId,
        tool: toolName,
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
          admittedIssue,
          runName,
          route: routeGate
        }),
        writerAdmit,
        writerBoundary: startWriter.boundary,
        writerOccupation: startOccupation,
        routeSelection,
        at: claimNow
      })
    } catch (error) {
      return refusalResult(`这次受控派发没有开始：${String(error?.message ?? error)}`)
    }
    if (disposed) return refusalResult('交付试点适配器在占住启动资格后卸载了；这次没有交给子智能体，按不明保留')
    // Right before the original tool is entered, check the live premises and the same writer evidence
    // again. The authorization, task book bytes, stage, policy, input version and write boundary can all
    // change after the permit was written without module.json being touched by this call; a change here
    // stops the hand-over instead of letting the real tool start under a permission that was taken back.
    let handoverModule
    try {
      handoverModule = await readModule(route.moduleDir)
    } catch (error) {
      return refusalResult(`真正放行前读不到模块记录，这次没有交给子智能体、也没有扣额度：${String(error?.message ?? error)}`)
    }
    if (handoverModule.revision !== claim.revision) {
      return refusalResult('占住启动资格后模块记录又变了（可能有取消、另一个派发或检查）；'
        + '这次没有交给子智能体、也没有扣额度，先核对模块记录')
    }
    const handoverNow = clock()
    if (clockTimeOf(handoverNow) === null) {
      return refusalResult('真正放行前宿主没有给出有效时间，不能核对写区观察；这次没有交给子智能体、也没有扣额度')
    }
    const handoverSlice = sliceOf(handoverModule, route.sliceId)
    const handoverAttempt = handoverSlice === null ? null : attemptOf(handoverSlice, snapshot.attemptId)
    const permitAt = textOf(handoverAttempt?.startPermit?.at)
    const handoverOrder = timeOrderProblemOf(handoverNow, permitAt, '真正放行前的写区观察')
    if (handoverOrder !== '') {
      return refusalResult(`真正放行前复核没通过，这次没有交给子智能体、也没有扣额度：${handoverOrder}`)
    }
    const handoverProblem = handoverAttemptProblemOf({
      module: handoverModule,
      slice: handoverSlice,
      attempt: handoverAttempt,
      snapshot,
      claim,
      session: lead.rootId
    })
    if (handoverProblem !== '') return refusalResult(handoverProblem)
    const handoverIssue = await currentTaskBookIssueOf(snapshot.taskBookPath)
    if (handoverIssue === null) {
      return refusalResult(`真正放行前读不到这次要交给宿主的任务书 ${snapshot.taskBookPath}；`
        + '这次没有交给子智能体、也没有扣额度')
    }
    const handoverPremise = dispatchAdmissionOf({
      moduleDir: route.moduleDir,
      sliceId: route.sliceId,
      scope: route.scope,
      grant,
      admittedIssue: handoverIssue,
      runName,
      route: { ...routeGate, selectionRequired: true }
    })({ module: handoverModule, slice: handoverSlice, attempt: handoverAttempt })
    if (handoverPremise !== '') {
      return refusalResult(`真正放行前复核没通过，这次没有交给子智能体、也没有扣额度：${handoverPremise}`)
    }
    const handoverWriter = await writerAdmissionOfAttempt(
      route.moduleDir, handoverModule, handoverSlice, handoverAttempt, 'handover', handoverNow
    )
    if (!handoverWriter.ok) {
      return refusalResult(writerRefusalTextOf(handoverWriter, {
        sliceId: route.sliceId,
        taskId: snapshot.taskId,
        phase: 'handover',
        permitTaken: true
      }))
    }
    if (startWriter.boundary !== null) {
      if (writerBoundaryKeyOf(handoverWriter.boundary) !== writerBoundaryKeyOf(startWriter.boundary)) {
        return refusalResult('真正放行前写区/权限的实时观察和占资格时不是同一份证据，'
          + '这次没有交给子智能体、也没有扣额度；先核对模块和宿主状态')
      }
    } else if (handoverWriter.needed === true || handoverWriter.boundary !== null) {
      return refusalResult('占启动资格时按单写者放行，真正放行前写区里多出了别的写者或检查；'
        + '这次没有交给子智能体、也没有扣额度，先核对记录再重新派发')
    }
    // The shared write-area authority must still hold the very occupation this dispatch took its permit
    // under: another occupation, or a newer version of it, means the binding this start was admitted with
    // no longer holds, and nothing may be handed to the original tool on it.
    const handoverOccupation = isPlainObject(handoverWriter.occupation) ? handoverWriter.occupation : null
    if (startOccupation !== null || handoverOccupation !== null) {
      if (startOccupation === null || handoverOccupation === null
        || textOf(startOccupation.occupationId) !== textOf(handoverOccupation.occupationId)
        || startOccupation.version !== handoverOccupation.version) {
        return refusalResult('真正放行前写区占用和占资格时不是同一个（编号或版本变了）；'
          + '这次没有交给子智能体、也没有扣额度，先核对写区权威和记录')
      }
    }
    // The writer observation was asynchronous. Read the task book first, then re-read the module as the
    // last asynchronous read; after that every check up to `next()` is synchronous. A revocation,
    // disposal, cancellation, closure, permit change or another writer during either read still stops the
    // hand-over; an external file can still change after its own read, which no module transaction can
    // pretend to lock.
    let finalIssue = null
    try {
      finalIssue = await currentTaskBookIssueOf(snapshot.taskBookPath)
    } catch (error) {
      return refusalResult(`真正放行前最后读不到任务书，这次没有交给子智能体、也没有扣额度：${String(error?.message ?? error)}`)
    }
    if (finalIssue === null) {
      return refusalResult(`真正放行前最后读不到这次要交给宿主的任务书 ${snapshot.taskBookPath}；`
        + '这次没有交给子智能体、也没有扣额度')
    }
    let finalModule
    try {
      finalModule = await readModule(route.moduleDir)
    } catch (error) {
      return refusalResult(`真正放行前最后读不到模块记录，这次没有交给子智能体、也没有扣额度：${String(error?.message ?? error)}`)
    }
    const finalNow = clock()
    const finalOrder = timeOrderProblemOf(finalNow, handoverNow, '真正放行前的最后复核')
    if (finalOrder !== '') {
      return refusalResult(`真正放行前最后复核没通过，这次没有交给子智能体、也没有扣额度：${finalOrder}`)
    }
    if (finalModule.revision !== handoverModule.revision) {
      return refusalResult('真正放行前模块记录又变了（可能有取消、另一个派发、关闭或检查）；'
        + '这次没有交给子智能体、也没有扣额度，先核对模块记录')
    }
    const finalSlice = sliceOf(finalModule, route.sliceId)
    const finalAttempt = finalSlice === null ? null : attemptOf(finalSlice, snapshot.attemptId)
    const finalProblem = handoverAttemptProblemOf({
      module: finalModule,
      slice: finalSlice,
      attempt: finalAttempt,
      snapshot,
      claim,
      session: lead.rootId
    })
    if (finalProblem !== '') return refusalResult(finalProblem)
    const finalPremise = dispatchAdmissionOf({
      moduleDir: route.moduleDir,
      sliceId: route.sliceId,
      scope: route.scope,
      grant,
      admittedIssue: finalIssue,
      runName,
      route: { ...routeGate, selectionRequired: true }
    })({ module: finalModule, slice: finalSlice, attempt: finalAttempt })
    if (finalPremise !== '') {
      return refusalResult(`真正放行前最后复核没通过，这次没有交给子智能体、也没有扣额度：${finalPremise}`)
    }
    if (disposed) {
      return refusalResult('交付试点适配器在真正放行前卸载了；这次没有交给子智能体，按不明保留')
    }
    // The asynchronous permit and write-area admission are done; the selection that was frozen there
    // must still be the trusted current selection right before the original tool is entered.
    const selectionProblem = currentSelectionProblemOf()
    if (selectionProblem !== '') return refusalResult(selectionProblem)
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

  // The trusted route seam is the one object the host and the evidence observer already share. Publish
  // the same-run persistence waiter there (non-enumerable) so a successful-write observer can await the
  // exact promise completePair→persistRun started before it re-reads the module record. This is the
  // built-in controlled host (`createDeliveryPilotHost`), not the external-channel adapter above.
  if (route !== null && typeof route === 'object') {
    try {
      Object.defineProperty(route, 'awaitPersistedRunOf', {
        value: awaitPersistedRunOf, configurable: true, writable: true, enumerable: false
      })
      installedRunPersistenceWaiter = true
    } catch {
      /* a non-extensible route seam simply gets no waiter; the record re-read still decides */
    }
  }

  return {
    handleExecute,
    onSubagentStart,
    onSubagentEnd,
    onSessionEvent,
    onInboxInserted,
    onInboxClaimed,
    answerStart,
    answerArtifactProvenance,
    /** Whether the old-path write-area boundary is wired, and what it currently holds. */
    legacyWriterStatus,
    /** The trusted route seam of this adapter, handed to the slice tool for receipt verification. */
    routeSeam,
    /** What this adapter currently holds, for tests of its memory bounds. */
    stats() {
      return {
        entries: entries.size,
        starts: starts.size,
        inputs: initialInputs.size,
        bindings: bindings.size,
        childBindings: childBindings.size,
        endedChildBindings: endedChildBindings.size,
        pendingObservations: pendingObservations.size,
        earlyEnds: earlyEnds.size,
        capturedRuns: capturedObservations.size,
        terminals: terminals.size,
        legacyHolds: legacyHolds.size,
        legacyUnaccounted: legacyUnaccounted.size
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
      if (installedRunPersistenceWaiter && route !== null && typeof route === 'object'
        && route.awaitPersistedRunOf === awaitPersistedRunOf) {
        try { delete route.awaitPersistedRunOf } catch { /* a non-configurable property is left alone */ }
      }
      installedRunPersistenceWaiter = false
      entries.clear()
      starts.clear()
      initialInputs.clear()
      bindings.clear()
      childBindings.clear()
      endedChildBindings.clear()
      latestRunByChild.clear()
      capturedObservations.clear()
      capturedOverflow.clear()
      pendingObservations.clear()
      pendingOverflow.clear()
      earlyEnds.clear()
      terminals.clear()
      legacyHolds.clear()
      legacyCovered.clear()
      legacyReleased.clear()
      legacyUnaccounted.clear()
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
 *   project authorization judgement, re-asked inside every controlled write (never invented here);
 *   an explicit `integrationEvidence` function is forwarded to the tool as `deliveryIntegrationEvidence`;
 *   the trusted route adapter/current permission services are read lazily from the host unless the
 *   composition passes `route`, `getTools` or `getModelSelection` explicitly, and the route seam is
 *   forwarded to the tool as `deliveryRoute` for the receipt check
 * @returns `{ toolOptions, host, dispose }`
 */
export function installDeliveryPilotHost(ctx, options = {}) {
  // The real host services are read lazily; an explicit option wins when the composition passes one.
  const getTools = typeof options.getTools === 'function'
    ? options.getTools
    : () => {
      try {
        return typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
      } catch {
        return undefined
      }
    }
  const getModelSelection = typeof options.getModelSelection === 'function'
    ? options.getModelSelection
    : () => {
      try {
        return typeof ctx?.get === 'function' ? ctx.get('subagentModelSelection') : undefined
      } catch {
        return undefined
      }
    }
  const host = createDeliveryPilotHost({ ...options, getTools, getModelSelection })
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
  watch('session/event', (session, event) => host.onSessionEvent(session, event))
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
      deliveryRoute: host.routeSeam,
      deliveryAttemptStart: (request) => host.answerStart(request),
      deliveryArtifactProvenance: (facts) => host.answerArtifactProvenance(facts),
      ...(typeof options?.authorization === 'function' ? { deliveryAuthorization: options.authorization } : {}),
      ...(typeof options?.writerEvidence === 'function'
        ? { deliveryWriteEvidence: options.writerEvidence }
        : {}),
      ...(typeof options?.integrationEvidence === 'function'
        ? { deliveryIntegrationEvidence: options.integrationEvidence }
        : {})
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
