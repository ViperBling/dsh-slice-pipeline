/**
 * Delivery attempts of one Slice that runs the team delivery protocol.
 *
 * A delivery task (`taskId`) is the goal one child is given; an attempt (`attemptId`) is one dispatch
 * of that task. A re-dispatch gets a new attempt number, while continuing the same conversation keeps
 * the number it already has. The records live in `slice.deliveryV2.tasks` and `slice.deliveryV2.attempts`
 * and nothing else here is a state source.
 *
 * `applyAttempt` is a pure function: it never reads disk, never asks a host anything and never spends a
 * budget counter of its own. The caller prepares the verified inputs (the real bytes of a receipt, the
 * host's answer about whether an attempt really started) and publishes the returned change with
 * `updateModule` after comparing the revision it read. `changed: false` means the caller must not write.
 *
 * Budget: `register` reserves one dispatch against `policy.budget.dispatches` (the shipped dispatch
 * budget when the policy records none). Only a trusted start, or a verified receipt that proves the work
 * really happened, turns the reservation into spend. A cancellation releases the reservation only when
 * the attempt is proven never to have started; an attempt that did start is never refunded.
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { resolveAntiGravitySessionTarget } from '../antigravity-cli.js'
import { DEFAULT_BUDGET, isAbsolutePath } from '../config.js'
import { parseReceipt, verifyReceipt } from './receipt.js'
import { hasTrustedStart, hostRunOf, receiptAttributionOf, startProofOf } from './delivery-binding.js'
import {
  EXTERNAL_CHANNEL, externalArtifactPathOf, externalDispatchOf, externalDispatchPlanOf,
  externalPublishOf, externalResultOf, externalRunOf, externalTaskBookStateOf, externalTimeOf
} from './delivery-external.js'
import { START_MARKER, assertRecordCurrent, dispatchDirOf, dispatchRecordOf } from './external-dispatch.js'
import { dispatchRouteProblemOf, verifiedExecutionRouteOf } from './delivery-route.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { externalTaskBookMatches, taskBookIssueOf, toolSupportsModelSelection, toolVisible } from './taskbook.js'
import { readModule, updateModule } from './store.js'
import { revertJournalStateOf } from './delivery-revert-state.js'
import {
  damagedDependencyProblemOf, deliveryChannelFixedOf, deliveryInputVersionOf, deliveryPolicyOf, inputVersionDigestOf,
  inputVersionProblemOf, inputVersionTextOf, isFormalBuiltinSlice, isTeamDelivery, SAME_PART_RECHECK_MODE,
  unresolvedRevertPartialOf
} from './delivery-contract.js'
import {
  collaborationAdmissionOf, collaborationRefusalTextOf, registerAdmissionNeedOf,
  writerAdmissionOf, writerRefusalTextOf, writerTargetOfAttempt
} from './delivery-collaboration.js'
import { armAttemptReminder, attemptReminderNote, cancelAttemptReminder } from './dispatch-reminder.js'
import {
  interruptRegisterProblemOf, interruptionStateOf, suspensionProblemOf
} from './delivery-suspension.js'
import { SLICE_STATUS_TEXT } from './module-doc.js'
import { reviewStageOf } from './review-workflow.js'
import { registerRoleDispatch } from './run-command.js'
import { DELIVERED_STATUSES, TERMINAL_STATUSES, modeOf } from './workflow.js'

/** Every operation an attempt event may carry. */
export const ATTEMPT_OPS = Object.freeze(['register', 'started', 'receive', 'cancel', 'reconcile'])

/** Name of the action that exposes this module to the Lead. */
export const DELIVERY_ATTEMPT_ACTION = 'delivery-attempt'

/** Attempts that are still the one current attempt of their task. */
const ACTIVE_STATUSES = Object.freeze(['reserved', 'running', 'unknown'])

/** Attempts that are closed: a receipt that arrives for one of them is history only. */
const CLOSED_STATUSES = Object.freeze(['received', 'cancelled', 'replaced'])

/** Statuses a receipt is never written over. */
const RECEIVED_STATUS = 'received'

/** How an attempt number looks; the counter is generated on the server side, never taken from a caller. */
const ATTEMPT_ID_PATTERN = /^A(\d{2,})$/

/** Every message this module throws starts with this prefix, exactly once. */
const PREFIX = 'slice_module：'

/** How often a write is re-read and re-judged after another session changed the module. */
const WRITE_TRIES = 3

/**
 * Slice statuses that no longer take new dispatches or new results: the work there is settled, handed
 * back or delivered, so a new attempt would book work nobody asked for. Settling an attempt that
 * already exists stays available.
 */
const STOPPED_STATUSES = Object.freeze(['abandoned', 'reverted', 'delivered', 'accepted', 'submitted', 'finished'])

/** The error a re-read may throw to say that the fresh records already hold this event. */
const NOTHING_TO_CHANGE = Symbol('delivery-attempt-nothing-to-change')

/**
 * The error a write may throw when the multi-worker admission it was prepared under no longer matches
 * the fresh records: the same retry that handles a version conflict re-reads and asks again.
 */
const STALE_COLLABORATION = Symbol('delivery-attempt-stale-collaboration-admission')

/** A module revision conflict reported by `updateModule`. */
const VERSION_CONFLICT = /别的会话刚改过这个模块/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Throw a user-facing error with the tool prefix written once. */
function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

/** A stable digest of one JSON-serializable value. */
function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** A deep copy of a JSON record, so the caller's slice is never mutated. */
function cloneOf(value) {
  return JSON.parse(JSON.stringify(value))
}

/** The maximum number of actual model-call observations kept for one attempt before refusing. */
const ROUTE_OBSERVATION_LIMIT = 128

/** A stable JSON text of one trusted selection, for comparing the frozen copy with a later one. */
export function selectionKeyOf(value) {
  return isPlainObject(value) ? JSON.stringify(value) : ''
}

/**
 * Why the current external-agent settings no longer match the CLI or model frozen at dispatch time.
 *
 * Both the external start gate and the registration final gate use this real-value criterion, so a
 * role switched to another (even enabled) CLI or model cannot start and cannot reserve a new attempt
 * either. Per-call model/effort overrides are only known when the external tool is really called, so
 * those are judged there with the actual parameters instead of being guessed at registration time.
 * @param options - `{ config, role, dispatch }`; `dispatch` carries the frozen `cli` and `model`
 * @returns a Chinese refusal sentence, or ''
 */
export function externalDispatchSettingsProblemOf({ config, role, dispatch } = {}) {
  const roleName = textOf(role)
  const roleConfig = isPlainObject(config?.externalAgents?.[roleName]) ? config.externalAgents[roleName] : null
  if (roleConfig === null) return `当前配置缺少 externalAgents.${roleName}：不能证明还是登记时的外部执行配置`
  if (roleConfig.enabled !== true) return `当前配置里 ${roleName} 已关闭外部 agent：这次外部派发不能启动`
  const cli = typeof roleConfig.cli === 'string' ? roleConfig.cli.trim() : ''
  if (cli !== textOf(dispatch?.cli)) {
    return `当前配置的外部 CLI「${cli || '空'}」和登记的「${textOf(dispatch?.cli)}」不一致；不能按登记的 CLI 启动`
  }
  const savedModel = typeof roleConfig.model === 'string' ? roleConfig.model.trim() : ''
  if (savedModel !== textOf(dispatch?.model)) {
    return `当前配置保存的模型「${savedModel || 'CLI 默认'}」和登记的「${textOf(dispatch?.model) || 'CLI 默认'}」不一致`
  }
  return ''
}

/**
 * The single fixed route/effort binding of one built-in tool instance, or null when none/ambiguous.
 * A fixed instance carries its route in its own instance configuration, so only one trusted tuple can
 * ever be accepted; two different tuples cannot prove which one the execution really uses.
 * @param capabilities - trusted capability entries
 * @param tool - the built-in tool instance name
 * @returns one built-in selection, or null
 */
function fixedBuiltinSelectionOf(capabilities, tool) {
  const wanted = textOf(tool)
  if (wanted === '' || !Array.isArray(capabilities)) return null
  const seen = new Map()
  for (const cap of capabilities) {
    if (!isPlainObject(cap) || textOf(cap.channel) !== 'builtin') continue
    if (textOf(cap.tool) !== wanted || cap.modelSelection !== false) continue
    const provider = textOf(cap.provider)
    const model = textOf(cap.model)
    if (provider === '' || model === '') continue
    const effort = cap.effort === null ? null : (typeof cap.effort === 'string' ? textOf(cap.effort) : undefined)
    if (effort === undefined || effort === '') continue
    const key = JSON.stringify([provider, model, effort])
    seen.set(key, { channel: 'builtin', tool: wanted, provider, model, effort })
  }
  return seen.size === 1 ? [...seen.values()][0] : null
}

/**
 * Derive the effective selection of one concrete built-in request, when it is fully specified.
 * For a per-call tool this needs an explicit route and an explicit effort; a fixed instance uses its
 * unique trusted binding. Anything less stays unknown instead of being filled in from a default.
 * @param capabilities - trusted capability entries
 * @param request - the concrete built-in request
 * @returns one built-in selection, or null
 */
function builtinSelectionFromRequest(capabilities, request) {
  if (!isPlainObject(request)) return null
  const tool = textOf(request.tool)
  if (request.modelSelection === true) {
    const provider = textOf(request.route?.provider)
    const model = textOf(request.route?.model)
    if (tool === '' || provider === '' || model === '') return null
    if (!Object.hasOwn(request, 'effort')) return null
    if (request.effort === null) return { channel: 'builtin', tool, provider, model, effort: null }
    const effort = typeof request.effort === 'string' ? textOf(request.effort) : ''
    if (effort === '') return null
    return { channel: 'builtin', tool, provider, model, effort }
  }
  return fixedBuiltinSelectionOf(capabilities, tool)
}

/**
 * The real table entry of one tool under the calling Lead scope, read the same way the host start gate
 * and the route seam read it. A lookup without the calling agent can name another instance or nothing
 * at all, so a valid definition must be read with the same agent scope everywhere.
 * @param tools - the current tool table snapshot
 * @param name - the tool name to look up
 * @param agent - the calling agent (Lead scope)
 * @returns the table entry, or null when it cannot be read
 */
function scopedToolDefinitionOf(tools, name, agent) {
  if (tools === null || tools === undefined || typeof tools.get !== 'function') return null
  try {
    return tools.get(name, agent) ?? null
  } catch {
    return null
  }
}

/**
 * Build the trusted route seam of the isolated delivery pilot.
 *
 * The trusted composition injects `route` (capabilities, optional allowed routes / instances /
 * selection / observations / advertised models); the host facts not covered by that adapter are read
 * from the real tool table and host model-selection service at call time. Nothing here reads a task
 * book, a request flag or a result self-report as proof. A missing adapter (or missing capability
 * classification) leaves the snapshot incomplete, which the pure route layer refuses.
 * @param options - `{ route, getTools, getModelSelection, definitions, capture, trustedDefinitionOf }`;
 *   `trustedDefinitionOf(name, definition)` is the trusted caller's exact binding check (the very same
 *   one the start gate uses); seams without it keep the custom capability contract of their table.
 * @returns the seam consumed by the host adapter and the tool actions
 */
export function createDeliveryRouteSeam({
  route = null, getTools = null, getModelSelection = null, definitions = null, capture = null, channels = null,
  trustedDefinitionOf = null
} = {}) {
  const adapter = isPlainObject(route) ? route : {}
  const trustedDefinitions = Array.isArray(definitions)
    ? definitions
    : (definitions === null || definitions === undefined ? [] : [definitions])
  const boundDefinitions = new Set(trustedDefinitions
    .filter((definition) => isPlainObject(definition) && textOf(definition.name) !== ''))
  const definitionTrusted = typeof trustedDefinitionOf === 'function'
    ? trustedDefinitionOf
    : (boundDefinitions.size > 0
      ? (name, definition) => isPlainObject(definition) && textOf(definition.name) === textOf(name)
        && boundDefinitions.has(definition)
      : null)

  function toolsOf(facts) {
    if (isPlainObject(facts?.tools) && typeof facts.tools.get === 'function') return facts.tools
    try {
      return typeof getTools === 'function' ? getTools() : null
    } catch {
      return null
    }
  }

  /** Read the real table entry for one tool name, or null when the table cannot answer. */
  function currentToolDefinitionOf(tools, name, agent) {
    return scopedToolDefinitionOf(tools, name, agent)
  }

  function definitionOf(name, facts) {
    if (isPlainObject(facts?.definition)) return facts.definition
    const wanted = textOf(name)
    return trustedDefinitions.find((item) => isPlainObject(item) && textOf(item.name) === wanted) ?? null
  }

  function builtinInstanceOf(facts) {
    const name = textOf(facts?.request?.tool) || textOf(facts?.execution?.tool)
      || textOf(facts?.attempt?.startPermit?.tool) || textOf(facts?.tool)
    if (name === '') return null
    const tools = toolsOf(facts)
    let definition = definitionOf(name, facts)
    // A missing, null or raising tool table never proves the instance visible: only the real table
    // lookup (or an explicit trusted `instances` override) can do that.
    let visible = toolVisible(tools, name, facts?.agent)
    // A new registration has no host `exec.definition` yet: the real tool the controlled channel would
    // run is the current table entry. It has to be the very object bound at installation (or the one
    // the trusted resolver answers), exactly like the start gate; a same-named, same-declaration
    // replacement that was never entrusted to the pilot must not reserve budget. Only the registration
    // pre-check takes this path: started attempts and receipt replays keep the visibility rule above
    // and are never retroactively refused by a later table replacement.
    if (visible && facts?.phase === 'register' && definitionTrusted !== null) {
      const tableDefinition = currentToolDefinitionOf(tools, name, facts?.agent)
      // A real host entry is a definition carrying its own name; an entry without that name cannot be
      // the bound definition. Legacy synthetic tables keep the visibility rule instead of being guessed.
      if (tableDefinition === null || textOf(tableDefinition.name) === name) {
        if (tableDefinition === null || definitionTrusted(name, tableDefinition) !== true) {
          return { name, channel: 'builtin', visible: false, modelSelection: false }
        }
        definition = tableDefinition
      }
    }
    let modelSelection = false
    if (definition !== null) {
      const table = { get: (wanted) => (textOf(wanted) === name ? definition : undefined) }
      modelSelection = toolSupportsModelSelection(table, name, facts?.agent)
    } else if (tools !== null && tools !== undefined) {
      modelSelection = toolSupportsModelSelection(tools, name, facts?.agent)
    }
    return { name, channel: 'builtin', visible, modelSelection }
  }

  function externalInstanceOf(facts) {
    const role = textOf(facts?.attempt?.role) || textOf(facts?.role)
    const enabled = isPlainObject(facts?.config?.externalAgents?.[role])
      && facts.config.externalAgents[role].enabled === true
    const tools = toolsOf(facts)
    // Running the tool is not proof that its instance is visible: the current tool table must say so.
    const visible = toolVisible(tools, 'external_agent_run', facts?.agent)
    return { name: 'external_agent_run', channel: 'external', visible, enabled }
  }

  function capabilitiesOf(facts) {
    const value = adapter.capabilities
    return typeof value === 'function' ? value(facts) : value
  }

  function allowedRoutesOf(facts) {
    if (Object.hasOwn(adapter, 'allowedRoutes')) {
      const value = adapter.allowedRoutes
      return typeof value === 'function' ? value(facts) : value
    }
    try {
      const service = typeof getModelSelection === 'function' ? getModelSelection() : null
      const routes = service?.allowedRoutes?.()
      return Array.isArray(routes) ? routes : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Intersect one explicit trusted-instances override with the real host binding for a brand-new
   * registration. The start gate requires the bound definition and the pilot's allowed tool range, so
   * an override may not claim an instance that the start gate would refuse after the reservation was
   * already taken. Only the first registration of a seam that carries host binding conditions is
   * narrowed; independent trusted seams and replay/receipt phases keep their override contract.
   * @param facts - the route facts of this call
   * @param explicit - the trusted `instances` value supplied by the composition
   * @returns the instance list the route judgement may use
   */
  function registerInstancesOf(facts, explicit) {
    if (facts?.phase !== 'register' || definitionTrusted === null || !Array.isArray(explicit)) return explicit
    return explicit.map((entry) => {
      if (!isPlainObject(entry)) return entry
      if (textOf(entry.channel) !== 'builtin') return entry
      if (typeof entry.visible !== 'boolean' || typeof entry.modelSelection !== 'boolean') return entry
      const name = textOf(entry.name)
      if (name === '') return entry
      // The same real Lead-scoped definition and allowed range the start gate judges: a same-named
      // replacement, a foreign definition or a tool outside the allowed set narrows the claim to false.
      const real = builtinInstanceOf({
        ...facts, tool: name, request: null, execution: null, attempt: null, definition: null, toolCandidates: undefined
      })
      return {
        ...entry,
        visible: entry.visible === true && real !== null && real.visible === true,
        modelSelection: entry.modelSelection === true && real !== null && real.modelSelection === true
      }
    })
  }

  function instancesOf(facts) {
    if (Object.hasOwn(adapter, 'instances')) {
      const value = adapter.instances
      const resolved = typeof value === 'function' ? value(facts) : value
      return registerInstancesOf(facts, resolved)
    }
    if (textOf(facts?.channel) === EXTERNAL_CHANNEL) {
      const instance = externalInstanceOf(facts)
      return instance === null ? [] : [instance]
    }
    const candidates = Array.isArray(facts?.toolCandidates)
      ? [...new Set(facts.toolCandidates.map((item) => textOf(item)).filter((item) => item !== ''))]
      : []
    if (candidates.length > 0 && !facts?.request && !facts?.execution) {
      return candidates
        .map((name) => builtinInstanceOf({ ...facts, tool: name }))
        .filter((item) => item !== null)
    }
    const instance = builtinInstanceOf(facts)
    return instance === null ? [] : [instance]
  }

  function advertisedModelsOf(facts) {
    if (!Object.hasOwn(adapter, 'advertisedModels')) return undefined
    const value = adapter.advertisedModels
    return typeof value === 'function' ? value(facts) : value
  }

  function withAdvertised(selection, facts) {
    if (!isPlainObject(selection) || textOf(selection.channel) !== EXTERNAL_CHANNEL
      || textOf(selection.cli) !== 'antigravity') return selection
    const advertised = advertisedModelsOf(facts)
    if (!Array.isArray(advertised)) return selection
    return Object.hasOwn(selection, 'advertisedModels') ? selection : { ...selection, advertisedModels: cloneOf(advertised) }
  }

  function selectionOf(facts) {
    if (Object.hasOwn(adapter, 'selection')) {
      const value = adapter.selection
      const resolved = typeof value === 'function' ? value(facts) : value
      // An explicit trusted selection callback returning empty is a refusal, never a cue to derive one
      // from the request, the permitted set or a fixed binding.
      return isPlainObject(resolved) ? withAdvertised(cloneOf(resolved), facts) : null
    }
    if (textOf(facts?.channel) === EXTERNAL_CHANNEL) {
      const ext = isPlainObject(facts?.attempt?.externalDispatch) ? facts.attempt.externalDispatch : null
      const cli = textOf(ext?.cli)
      const model = textOf(ext?.model)
      const effort = textOf(ext?.effortLevel)
      const advertised = advertisedModelsOf(facts)
      if (cli === 'antigravity' && Array.isArray(advertised) && advertised.length > 0) {
        // The real resolver maps a model suffix / explicit effort onto the same-session advertised list.
        // An empty thought level stays unresolved: we never guess a proven no-tier from a native default.
        const resolved = resolveAntiGravitySessionTarget({
          model: ext?.model, effort: ext?.effortLevel, advertisedModels: advertised
        })
        if (resolved.ok !== true || resolved.baseModel === '' || !advertised.includes(resolved.baseModel)) return null
        const selection = {
          channel: 'external', tool: 'external_agent_run', cli, model: resolved.baseModel,
          advertisedModels: cloneOf(advertised)
        }
        if (resolved.thoughtLevel !== '') selection.effort = resolved.thoughtLevel
        return selection
      }
      if (cli !== '' && model !== '' && effort !== '') {
        return withAdvertised({ channel: 'external', tool: 'external_agent_run', cli, model, effort }, facts)
      }
      return null
    }
    const selection = builtinSelectionFromRequest(capabilitiesOf(facts), facts?.request)
    return selection === null ? null : withAdvertised(selection, facts)
  }

  /** Whether the trusted composition explicitly supplies a selection source (even if it returns empty). */
  function selectionDeclaredOf() {
    return Object.hasOwn(adapter, 'selection')
  }

  async function observationsOf(facts) {
    let adapterValue = null
    let adapterSeen = false
    if (Object.hasOwn(adapter, 'observations')) {
      const value = adapter.observations
      const resolved = await (typeof value === 'function' ? value(facts) : value)
      if (resolved !== undefined && resolved !== null) {
        adapterSeen = true
        adapterValue = resolved
      }
    }
    let capturedValue = null
    let capturedSeen = false
    if (isPlainObject(capture) && typeof capture.observationsOf === 'function') {
      const captured = await capture.observationsOf(facts)
      if (captured !== undefined && captured !== null) {
        capturedSeen = true
        capturedValue = captured
      }
    }
    if (!adapterSeen && !capturedSeen) return null
    if (!capturedSeen) return adapterValue
    if (!adapterSeen) return capturedValue
    // Both sources answered. A non-empty trusted supplement must not hide what the host already
    // captured in memory (and vice versa), so both lists are returned before any dedupe/limit step;
    // keeping them raw also preserves capture's overflow sentinel instead of truncating it here.
    const capturedRows = Array.isArray(capturedValue) ? capturedValue : [capturedValue]
    const adapterRows = Array.isArray(adapterValue) ? adapterValue : [adapterValue]
    return [...capturedRows, ...adapterRows]
  }

  const seam = {
    ...(Array.isArray(channels) ? { channels: [...new Set(channels.map((item) => textOf(item)).filter((item) => item !== ''))] } : {}),
    capabilitiesOf,
    allowedRoutesOf,
    instancesOf,
    selectionOf,
    selectionDeclaredOf,
    observationsOf,
    advertisedModelsOf,
    trustedOf(facts) {
      const allowedRoutes = allowedRoutesOf(facts)
      return {
        ...(allowedRoutes === undefined ? {} : { allowedRoutes }),
        instances: instancesOf(facts) ?? [],
        capabilities: capabilitiesOf(facts) ?? []
      }
    }
  }
  return seam
}

/**
 * Combine trusted route seams of several installed channels into one seam.
 *
 * A slice that runs both the built-in and the external channel needs one `deliveryRoute` on its tool.
 * Channel-tagged seams only answer facts of their own channel; untagged seams answer everything. The
 * combined seam unions capabilities/instances/observations and uses the first available selection and
 * allowed-route list, so merging tool options from two installers cannot lose the other channel.
 * @param seams - seams (or already combined seams) to compose
 * @returns one seam exposing the same synchronous/asynchronous methods
 */
export function combineDeliveryRouteSeams(seams = []) {
  const flat = []
  for (const seam of Array.isArray(seams) ? seams : [seams]) {
    if (!isPlainObject(seam)) continue
    if (Array.isArray(seam.seams)) flat.push(...seam.seams)
    else flat.push(seam)
  }
  const relevantOf = (facts) => {
    const channel = textOf(facts?.channel)
    const tagged = flat.filter((seam) => !Array.isArray(seam.channels) || seam.channels.length === 0
      || seam.channels.includes(channel))
    return tagged.length > 0 ? tagged : flat
  }
  const capabilitiesOf = (facts) => {
    const lists = relevantOf(facts).map((seam) => seam.capabilitiesOf?.(facts)).filter((value) => Array.isArray(value))
    return lists.length === 0 ? undefined : lists.flat()
  }
  const allowedRoutesOf = (facts) => {
    for (const seam of relevantOf(facts)) {
      const value = seam.allowedRoutesOf?.(facts)
      if (Array.isArray(value)) return value
    }
    return undefined
  }
  const instancesOf = (facts) => {
    const seen = new Set()
    const list = []
    let any = false
    for (const seam of relevantOf(facts)) {
      const value = seam.instancesOf?.(facts)
      if (!Array.isArray(value)) continue
      any = true
      for (const item of value) {
        const key = JSON.stringify(item)
        if (seen.has(key)) continue
        seen.add(key)
        list.push(item)
      }
    }
    return any ? list : undefined
  }
  const selectionOf = (facts) => {
    for (const seam of relevantOf(facts)) {
      const value = seam.selectionOf?.(facts)
      if (isPlainObject(value)) return value
    }
    return null
  }
  const selectionDeclaredOf = (facts) => relevantOf(facts).some((seam) => seam.selectionDeclaredOf?.(facts) === true)
  const advertisedModelsOf = (facts) => {
    for (const seam of relevantOf(facts)) {
      const value = seam.advertisedModelsOf?.(facts)
      if (value !== undefined) return value
    }
    return undefined
  }
  const observationsOf = async (facts) => {
    const seen = new Set()
    const list = []
    let any = false
    for (const seam of relevantOf(facts)) {
      const value = await seam.observationsOf?.(facts)
      if (value === undefined || value === null) continue
      any = true
      if (!Array.isArray(value)) return value
      for (const item of value) {
        const key = JSON.stringify(item)
        if (seen.has(key)) continue
        seen.add(key)
        list.push(item)
      }
    }
    return any ? list : null
  }
  return {
    seams: flat,
    capabilitiesOf,
    allowedRoutesOf,
    instancesOf,
    selectionOf,
    selectionDeclaredOf,
    observationsOf,
    advertisedModelsOf,
    trustedOf(facts) {
      const allowedRoutes = allowedRoutesOf(facts)
      return {
        ...(allowedRoutes === undefined ? {} : { allowedRoutes }),
        instances: instancesOf(facts) ?? [],
        capabilities: capabilitiesOf(facts) ?? []
      }
    }
  }
}

/**
 * The tool instances named by the start permit and the host answers about one built-in attempt.
 * @param options - `{ attempt, executionTool }`
 * @returns `{ source, tool }` records; an empty list when none names a tool
 */
function builtinToolSourcesOf({ attempt, executionTool = '' } = {}) {
  const sources = []
  const permitTool = textOf(attempt?.startPermit?.tool)
  if (permitTool !== '') sources.push({ source: 'start-permit', tool: permitTool })
  const startedTool = textOf(attempt?.executionTool)
  if (startedTool !== '') sources.push({ source: 'started-answer', tool: startedTool })
  const answerTool = textOf(executionTool)
  if (answerTool !== '') sources.push({ source: 'current-answer', tool: answerTool })
  return sources
}

/** The tools named by the permit and the host answers, or an empty list when they agree. */
function builtinToolConflictOf(sources = []) {
  return [...new Set(sources.map((item) => item.tool))].length > 1 ? sources : []
}

/**
 * The trusted execution identity of one attempt, used to verify its actual run at receipt.
 *
 * Built-in: the host-bound parent session, child, run and accepted message plus the tool instance the
 * permit recorded. External: the registered dispatch, job, session, CLI and the runner's real start
 * boundary. A missing identity is not filled in from the attempt's request. `toolConflict` reports the
 * sources when permit and host answers explicitly disagree; the verdict refuses that contradiction.
 * @param options - `{ attempt, run, executionTool }`
 * @returns the execution object, or null when the host identity is missing
 */
function routeExecutionOf({ attempt, run = null, executionTool = '' } = {}) {
  if (!isPlainObject(attempt)) return null
  const channel = textOf(attempt.channel) || 'builtin'
  if (channel === EXTERNAL_CHANNEL) {
    const dispatch = externalDispatchOf(attempt)
    const extRun = externalRunOf(attempt)
    if (dispatch === null || extRun === null) return null
    return {
      channel: 'external',
      source: 'host',
      attemptId: textOf(attempt.attemptId),
      dispatchId: dispatch.dispatchId,
      jobId: extRun.jobId,
      session: extRun.session,
      cli: extRun.cli || dispatch.cli,
      startedAt: extRun.startedAt,
      stage: textOf(attempt.stage)
    }
  }
  const hostRun = hostRunOf(run) ?? hostRunOf(attempt.verifiedRun) ?? hostRunOf(attempt.hostStart)
  const toolSources = builtinToolSourcesOf({ attempt, executionTool })
  const toolConflict = builtinToolConflictOf(toolSources)
  const chosenTool = textOf(attempt.startPermit?.tool) || textOf(attempt.executionTool) || textOf(executionTool)
  if (hostRun === null) {
    if (toolConflict.length > 0) {
      return {
        channel: 'builtin', source: 'host', attemptId: textOf(attempt.attemptId),
        tool: chosenTool, toolConflict
      }
    }
    return null
  }
  return {
    channel: 'builtin',
    source: 'host',
    attemptId: textOf(attempt.attemptId),
    tool: chosenTool,
    ...(toolConflict.length > 0 ? { toolConflict } : {}),
    sliceId: textOf(attempt.sliceId),
    planGeneration: attempt.planGeneration,
    parentSessionId: hostRun.parentSessionId,
    childId: hostRun.childId,
    runId: hostRun.runId,
    messageId: hostRun.messageId,
    stage: textOf(attempt.stage)
  }
}

/**
 * The stable executor identity and the one-run identity of a verified execution, kept separate.
 *
 * A run id / job id only names one execution: changing it never proves a different executor. The
 * stable facts are the parent/child/tool/role of a built-in run or the CLI/session/role of an external
 * one; both are recorded together with the one-run facts so a later independence claim can compare the
 * stable identity and the run identity each on its own.
 * @param options - `{ attempt, execution }`
 * @returns `{ executorRef, executorIdentity, executorRun, runRef }`, or null when the stable facts are incomplete
 */
function executorFactsOf({ attempt, execution } = {}) {
  if (!isPlainObject(execution)) return null
  const channel = textOf(execution.channel) || textOf(attempt?.channel) || 'builtin'
  const role = textOf(attempt?.role)
  if (channel === EXTERNAL_CHANNEL) {
    const cli = textOf(execution.cli)
    const session = textOf(execution.session)
    if (cli === '' || session === '') return null
    const identity = { channel: 'external', source: 'host', cli, session, role }
    return {
      executorRef: `external:${[cli, session, role].map((part) => encodeURIComponent(part)).join('/')}`,
      executorIdentity: identity,
      executorRun: {
        attemptId: textOf(attempt?.attemptId),
        dispatchId: textOf(execution.dispatchId),
        jobId: textOf(execution.jobId),
        startedAt: textOf(execution.startedAt)
      },
      runRef: textOf(execution.jobId)
    }
  }
  const parentSessionId = textOf(execution.parentSessionId)
  const childId = textOf(execution.childId)
  const tool = textOf(execution.tool)
  if (parentSessionId === '' || childId === '' || tool === '') return null
  const identity = { channel: 'builtin', source: 'host', parentSessionId, childId, tool, role }
  return {
    executorRef: `builtin:${[parentSessionId, childId, tool, role].map((part) => encodeURIComponent(part)).join('/')}`,
    executorIdentity: identity,
    executorRun: {
      attemptId: textOf(attempt?.attemptId),
      runId: textOf(execution.runId),
      messageId: textOf(execution.messageId)
    },
    runRef: textOf(execution.runId)
  }
}

/**
 * Canonical JSON text of one value, ignoring object key order, for comparing observation snapshots.
 * @param value - any JSON value
 * @returns stable text
 */
function canonicalJsonOf(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonOf(item)).join(',')}]`
  if (isPlainObject(value)) {
    const pairs = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJsonOf(value[key])}`)
    return `{${pairs.join(',')}}`
  }
  const text = JSON.stringify(value)
  return text === undefined ? 'null' : text
}

/**
 * A stable set-form key of one trusted observation snapshot: order and duplicate rows do not make two
 * reads look different, but any added/removed/changed observation does.
 * @param value - observation list or null
 * @returns stable text
 */
function routeObservationSnapshotKeyOf(value) {
  const rows = Array.isArray(value) ? value.filter((item) => isPlainObject(item)) : []
  return JSON.stringify([...new Set(rows.map((item) => canonicalJsonOf(item)))].sort())
}

/** The run/binding identity a single-step key is only meaningful inside. */
function routeObservationBindingKeyOf(observation) {
  if (!isPlainObject(observation)) return ''
  const channel = textOf(observation.channel)
  if (channel === EXTERNAL_CHANNEL) {
    const parts = ['external', textOf(observation.dispatchId), textOf(observation.jobId),
      textOf(observation.session), textOf(observation.cli)]
    return parts.every((part, index) => index === 0 || part !== '') ? JSON.stringify(parts) : ''
  }
  const parts = ['builtin', textOf(observation.runId), textOf(observation.childId),
    textOf(observation.parentSessionId), textOf(observation.messageId)]
  return parts.every((part, index) => index === 0 || part !== '') ? JSON.stringify(parts) : ''
}

function routeObservationStepFieldsOf(observation) {
  const intOf = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null)
  return {
    seq: intOf(observation?.seq),
    turn: intOf(observation?.turn),
    step: intOf(observation?.step)
  }
}

/** The trusted step-key state: `seq` is primary; `turn` + `step` only count as a pair. */
function routeObservationStepKeyStateOf(observation) {
  const fields = routeObservationStepFieldsOf(observation)
  return {
    ...fields,
    hasSeq: fields.seq !== null,
    hasTurnStep: fields.turn !== null && fields.step !== null,
    hasAny: fields.seq !== null || (fields.turn !== null && fields.step !== null)
  }
}

/**
 * How two rows relate by run binding and trusted step key.
 *
 * `same` / `different` require both sides to carry a comparable key; `one-sided` and `unkeyed` are
 * legacy evidence where only one/both sides omit sequence information. `other-run` and `unknown` never
 * merge. A missing binding identity never matches: anonymous rows could let one run stand in for another.
 * @param left - one observation row
 * @param right - another observation row
 * @returns `'same' | 'different' | 'one-sided' | 'unkeyed' | 'unknown' | 'other-run'`
 */
function routeObservationStepRelationOf(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return 'other-run'
  const binding = routeObservationBindingKeyOf(left)
  if (binding === '' || binding !== routeObservationBindingKeyOf(right)) return 'other-run'
  const a = routeObservationStepKeyStateOf(left)
  const b = routeObservationStepKeyStateOf(right)
  if (a.hasAny && b.hasAny) {
    if (a.hasSeq && b.hasSeq) {
      if (a.seq !== b.seq) return 'different'
      // A matching seq cannot override explicit, conflicting turn/step keys on both rows.
      if (a.hasTurnStep && b.hasTurnStep && (a.turn !== b.turn || a.step !== b.step)) return 'different'
      return 'same'
    }
    if (a.hasTurnStep && b.hasTurnStep) {
      return a.turn === b.turn && a.step === b.step ? 'same' : 'different'
    }
    return 'unknown'
  }
  if (!a.hasAny && !b.hasAny) return 'unkeyed'
  return 'one-sided'
}

/** Non-semantic timestamps may legitimately differ between two reports of one step. */
const ROUTE_OBSERVATION_IGNORED_COMPARE_FIELDS = new Set([
  'at', 'observedAt', 'checkedAt', 'recordedAt', 'timestamp'
])

/** Whether one field value carries real information (null and empty strings do not, except `effort`). */
function routeObservationValueMeaningful(field, value) {
  if (value === undefined || value === null) return false
  if (field === 'effort') return true
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

/** Whether one row really states a field; `effort: null` is a real proof and stays present. */
function routeObservationFieldPresent(observation, field) {
  if (!isPlainObject(observation) || !Object.hasOwn(observation, field)) return false
  if (field === 'effort') return observation.effort !== undefined
  return routeObservationValueMeaningful(field, observation[field])
}

/**
 * Whether two rows agree on every field both of them really state. Empty/missing values may be filled by
 * the other row; two different real values are a contradiction and must both stay.
 */
function routeObservationPairCompatible(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    if (ROUTE_OBSERVATION_IGNORED_COMPARE_FIELDS.has(key)) continue
    if (!routeObservationFieldPresent(left, key) || !routeObservationFieldPresent(right, key)) continue
    if (key === 'effort' || key === 'planGeneration' || key === 'seq' || key === 'turn' || key === 'step') {
      if (left[key] !== right[key]) return false
      continue
    }
    if (typeof left[key] === 'string' || typeof right[key] === 'string') {
      const leftText = textOf(left[key])
      const rightText = textOf(right[key])
      if (leftText !== '' && rightText !== '' && leftText !== rightText) return false
      continue
    }
    if (canonicalJsonOf(left[key]) !== canonicalJsonOf(right[key])) return false
  }
  return true
}

/**
 * Union two compatible rows without ever letting an empty/missing field overwrite a real value.
 * Unique real fields (for example a later tool report) are kept, so contradictions cannot be buried.
 */
function mergeRouteObservationFields(existing, incoming) {
  const merged = { ...existing }
  const keys = new Set([...Object.keys(existing), ...Object.keys(incoming)])
  for (const key of keys) {
    const incomingPresent = routeObservationFieldPresent(incoming, key)
    const existingPresent = routeObservationFieldPresent(existing, key)
    if (key === 'effort') {
      if (!existingPresent && Object.hasOwn(incoming, key)) merged[key] = incoming[key]
      continue
    }
    if (!incomingPresent) continue
    if (!existingPresent) merged[key] = cloneOf(incoming[key])
  }
  return merged
}

/**
 * Merge ordered observation lists with trusted single-step completion.
 *
 * Rows for the same run and same trusted step are unioned: real fields from either side survive, empty
 * fields never erase a real value, and a complete row no longer discards a contradicting field only the
 * later row carried. Different steps, conflicting rows and rows of different runs are never collapsed.
 * Rows without a common trusted step key never merge (only exact duplicates dedupe); a keyless row
 * cannot lend missing fields to a keyed row of another step.
 * @param lists - ordered observation lists
 * @param options - `{ limit }`
 * @returns `{ list, overflow }`
 */
function mergeRouteObservationLists(lists = [], { limit = ROUTE_OBSERVATION_LIMIT } = {}) {
  const merged = []
  const seenJson = new Set()
  const addOne = (raw) => {
    if (!isPlainObject(raw)) return
    const incoming = cloneOf(raw)
    const json = JSON.stringify(incoming)
    if (seenJson.has(json)) return
    let sameIndex = -1
    for (let index = 0; index < merged.length; index += 1) {
      const existing = merged[index]
      if (!routeObservationPairCompatible(existing, incoming)) continue
      const relation = routeObservationStepRelationOf(existing, incoming)
      if (relation !== 'same') continue
      sameIndex = index
      break
    }
    if (sameIndex >= 0) {
      merged[sameIndex] = mergeRouteObservationFields(merged[sameIndex], incoming)
      seenJson.add(json)
      return
    }
    merged.push(incoming)
    seenJson.add(json)
  }
  for (const list of Array.isArray(lists) ? lists : []) {
    if (!Array.isArray(list)) continue
    for (const item of list) addOne(item)
  }
  const overflow = merged.length > limit
  return { list: overflow ? merged.slice(0, limit) : merged, overflow }
}

/**
 * Merge every observation this attempt has: persisted records, earlier non-compliance evidence and the
 * in-memory observations of this call. Order keeps earlier steps first; same-step completion follows the
 * trusted step key, while different steps and conflicting rows are never collapsed.
 * @param options - `{ persisted, memory, noncompliance, overflowFlag }`
 * @returns `{ list, overflow }`
 */
function mergeRouteObservationsOf({
  persisted = undefined, memory = undefined, noncompliance = undefined, overflowFlag = false
} = {}) {
  const merged = mergeRouteObservationLists([
    persisted,
    isPlainObject(noncompliance) ? noncompliance.observations : undefined,
    memory
  ])
  const overflow = overflowFlag === true || merged.overflow
  return { list: overflow ? merged.list.slice(0, ROUTE_OBSERVATION_LIMIT) : merged.list, overflow }
}

/** The frozen selection of one receipt plus any fresh same-session advertised models; never derived at receive. */
function receiveSelectionOf({ attempt, seam, facts } = {}) {
  let selection = isPlainObject(attempt?.routeSelection) ? cloneOf(attempt.routeSelection) : null
  if (isPlainObject(selection) && selection.channel === EXTERNAL_CHANNEL
    && textOf(selection.cli) === 'antigravity' && typeof seam?.advertisedModelsOf === 'function') {
    const fresh = seam.advertisedModelsOf(facts)
    if (Array.isArray(fresh)) selection = { ...selection, advertisedModels: cloneOf(fresh) }
  }
  return selection
}

/** The effective route/effort a complete observation must match, derived from frozen facts only. */
function effectiveRouteOf({ attempt, selection, trusted, execution } = {}) {
  const channel = textOf(attempt?.channel) || 'builtin'
  const readEffort = (value) => {
    if (value === null) return null
    if (typeof value === 'string' && textOf(value) !== '') return textOf(value)
    return undefined
  }
  if (isPlainObject(selection)) {
    if (channel === EXTERNAL_CHANNEL) {
      if (textOf(selection.channel) !== EXTERNAL_CHANNEL || textOf(selection.tool) !== 'external_agent_run') return null
      const cli = textOf(selection.cli)
      const model = textOf(selection.model)
      if (cli === '' || model === '') return null
      if (!Object.hasOwn(selection, 'effort')) return null
      const effort = readEffort(selection.effort)
      if (effort === undefined) return null
      return { channel, tool: 'external_agent_run', cli, model, effort }
    }
    if (textOf(selection.channel) !== 'builtin') return null
    const tool = textOf(selection.tool)
    const provider = textOf(selection.provider)
    const model = textOf(selection.model)
    if (tool === '' || provider === '' || model === '') return null
    if (!Object.hasOwn(selection, 'effort')) return null
    const effort = readEffort(selection.effort)
    if (effort === undefined) return null
    return { channel, tool, provider, model, effort }
  }
  if (channel === EXTERNAL_CHANNEL) {
    const ext = isPlainObject(attempt?.externalDispatch) ? attempt.externalDispatch : null
    const cli = textOf(ext?.cli)
    const model = textOf(ext?.model)
    const effort = textOf(ext?.effortLevel)
    if (cli !== '' && model !== '' && effort !== '') {
      return { channel, tool: 'external_agent_run', cli, model, effort }
    }
    return null
  }
  // A fixed built-in instance may still be verified through its unique trusted binding.
  const tool = textOf(execution?.tool)
  if (tool === '' || !isPlainObject(trusted) || !Array.isArray(trusted.capabilities)) return null
  const seen = new Map()
  for (const cap of trusted.capabilities) {
    if (!isPlainObject(cap) || cap.channel !== 'builtin' || textOf(cap.tool) !== tool || cap.modelSelection !== false) continue
    const provider = textOf(cap.provider)
    const model = textOf(cap.model)
    const effort = readEffort(cap.effort)
    if (provider === '' || model === '' || effort === undefined) continue
    seen.set(JSON.stringify([provider, model, effort]), { channel, tool, provider, model, effort })
  }
  return seen.size === 1 ? [...seen.values()][0] : null
}

/**
 * Find one concrete contradiction between the actual-run evidence and the registered/frozen run.
 * Missing fields are never treated as a contradiction; only values that are present and disagree are.
 * @param options - `{ attempt, execution, selection, trusted, attempts, observations }`
 * @returns a Chinese contradiction, or ''
 */
function routeContradictionOf({ attempt, execution, selection, trusted, attempts, observations } = {}) {
  if (!isPlainObject(execution)) return ''
  const channel = textOf(attempt?.channel) || 'builtin'
  let contradiction = ''
  const note = (message) => {
    if (contradiction === '') contradiction = message
  }
  const attemptId = textOf(attempt?.attemptId)
  const execAttempt = textOf(execution.attemptId)
  if (execAttempt !== '' && attemptId !== '' && execAttempt !== attemptId) {
    note(`执行身份属于尝试 ${execAttempt}，不是 ${attemptId}`)
  }
  if (textOf(execution.channel) !== '' && textOf(execution.channel) !== channel) {
    note(`执行身份是 ${textOf(execution.channel)} 通道，不是 ${channel}`)
  }
  const effective = effectiveRouteOf({ attempt, selection, trusted, execution })
  if (channel === EXTERNAL_CHANNEL) {
    const ext = isPlainObject(attempt?.externalDispatch) ? attempt.externalDispatch : null
    const dispatchId = textOf(ext?.dispatchId)
    const execDispatch = textOf(execution.dispatchId)
    if (execDispatch !== '' && dispatchId !== '' && execDispatch !== dispatchId) {
      note(`执行身份标的是派发 ${execDispatch}，不是登记的 ${dispatchId}`)
    }
    const execSession = textOf(execution.session)
    const session = textOf(attempt?.session)
    if (execSession !== '' && session !== '' && execSession !== session) {
      note(`执行身份的外部会话 ${execSession} 和登记的会话 ${session} 不一致`)
    }
    const execCli = textOf(execution.cli)
    const cli = textOf(ext?.cli)
    if (execCli !== '' && cli !== '' && execCli !== cli) {
      note(`执行身份的 CLI ${execCli} 和登记的 ${cli} 不一致`)
    }
    if (arrayOf(attempts).length > 0 && textOf(execution.jobId) !== '') {
      for (const other of arrayOf(attempts)) {
        if (!isPlainObject(other) || textOf(other.attemptId) === attemptId) continue
        if (textOf(other?.externalRun?.jobId) === textOf(execution.jobId)) {
          note(`这次作业 ${textOf(execution.jobId)} 已经记在尝试 ${textOf(other.attemptId)} 上`)
        }
      }
    }
  } else {
    for (const [field, label] of [['sliceId', '片'], ['stage', '阶段']]) {
      const expected = textOf(attempt?.[field])
      const actual = textOf(execution?.[field])
      if (expected !== '' && actual !== '' && expected !== actual) note(`执行身份的${label} ${actual} 和登记的 ${expected} 不一致`)
    }
    if (Number.isInteger(execution.planGeneration) && Number.isInteger(attempt?.planGeneration)
      && execution.planGeneration !== attempt.planGeneration) {
      note(`执行身份属于第 ${execution.planGeneration} 代计划，不是第 ${attempt.planGeneration} 代`)
    }
    const session = textOf(attempt?.session)
    if (session !== '' && textOf(execution.parentSessionId) !== '' && textOf(execution.parentSessionId) !== session) {
      note(`执行身份的父会话 ${textOf(execution.parentSessionId)} 和登记的 ${session} 不一致`)
    }
    const recorded = [attempt?.verifiedRun, attempt?.hostStart].filter((item) => isPlainObject(item))
    for (const run of recorded) {
      for (const [field, label] of [['runId', '运行号'], ['childId', '子会话'], ['parentSessionId', '父会话'], ['messageId', '输入消息']]) {
        const expected = textOf(run?.[field])
        const actual = textOf(execution?.[field])
        if (expected !== '' && actual !== '' && expected !== actual) {
          note(`执行的${label} ${actual} 和尝试已记录的 ${expected} 不一致`)
        }
      }
    }
    if (textOf(execution.runId) !== '') {
      for (const other of arrayOf(attempts)) {
        if (!isPlainObject(other) || textOf(other.attemptId) === attemptId) continue
        for (const run of [other?.verifiedRun, other?.hostStart]) {
          if (isPlainObject(run) && textOf(run.runId) === textOf(execution.runId)) {
            note(`这次运行 ${textOf(execution.runId)} 已经记在尝试 ${textOf(other.attemptId)} 上`)
          }
        }
      }
    }
  }
  for (const observation of arrayOf(observations)) {
    if (!isPlainObject(observation)) continue
    const obsChannel = textOf(observation.channel)
    if (obsChannel !== '' && obsChannel !== channel) note(`实跑观测属于 ${obsChannel} 通道，不是 ${channel} 通道`)
    if (Object.hasOwn(observation, 'source') && textOf(observation.source) !== '' && textOf(observation.source) !== 'host') {
      note(`实跑观测来源是 ${textOf(observation.source)}，不是宿主核定来源 host`)
    }
    const same = (field, expected, label) => {
      const actual = textOf(observation[field])
      if (actual !== '' && textOf(expected) !== '' && actual !== textOf(expected)) {
        note(`实跑观测的${label} ${actual} 和执行身份 ${textOf(expected)} 不一致`)
      }
    }
    if (channel === EXTERNAL_CHANNEL) {
      same('dispatchId', execution.dispatchId, '派发编号')
      same('jobId', execution.jobId, '作业号')
      same('session', execution.session, '外部会话')
      same('cli', execution.cli, 'CLI')
    } else {
      same('runId', execution.runId, '运行号')
      same('childId', execution.childId, '子会话')
      same('parentSessionId', execution.parentSessionId, '父会话')
      same('messageId', execution.messageId, '输入消息')
      same('tool', execution.tool, '工具实例')
    }
    const obsAttempt = textOf(observation.attemptId)
    if (obsAttempt !== '' && attemptId !== '' && obsAttempt !== attemptId) note(`实跑观测标的是尝试 ${obsAttempt}，不是 ${attemptId}`)
    const obsStage = textOf(observation.stage)
    if (obsStage !== '' && textOf(attempt?.stage) !== '' && obsStage !== textOf(attempt.stage)) {
      note(`实跑观测属于「${obsStage}」阶段，不是「${textOf(attempt.stage)}」阶段`)
    }
    const obsSlice = textOf(observation.sliceId)
    if (obsSlice !== '' && textOf(attempt?.sliceId) !== '' && obsSlice !== textOf(attempt.sliceId)) {
      note(`实跑观测属于别的片（${obsSlice}），不是 ${textOf(attempt.sliceId)}`)
    }
    if (observation.planGeneration !== undefined && observation.planGeneration !== null
      && Number.isInteger(attempt?.planGeneration) && observation.planGeneration !== attempt.planGeneration) {
      note('实跑观测属于另一代计划')
    }
    if (!isPlainObject(effective)) continue
    if (channel === EXTERNAL_CHANNEL) {
      const model = textOf(observation.model)
      if (model !== '' && model !== effective.model) note(`实跑观测模型 ${model} 和本次选择 ${effective.model} 不一致`)
      if (Object.hasOwn(observation, 'effort')) {
        const effort = observation.effort === null ? null : (typeof observation.effort === 'string' && textOf(observation.effort) !== '' ? textOf(observation.effort) : undefined)
        if (effort !== undefined && effort !== effective.effort) {
          note(`实跑观测档位 ${effort ?? '无'} 和本次选择 ${effective.effort ?? '无'} 不一致`)
        }
      }
    } else {
      const provider = textOf(observation.provider)
      const model = textOf(observation.model)
      if (provider !== '' && provider !== effective.provider) note(`实跑观测路由 ${provider}/${model || '?'} 和本次选择 ${effective.provider}/${effective.model} 不一致`)
      if (model !== '' && model !== effective.model) note(`实跑观测模型 ${model} 和本次选择 ${effective.model} 不一致`)
      if (Object.hasOwn(observation, 'effort')) {
        const effort = observation.effort === null ? null : (typeof observation.effort === 'string' && textOf(observation.effort) !== '' ? textOf(observation.effort) : undefined)
        if (effort !== undefined && effort !== effective.effort) {
          note(`实跑观测档位 ${effort ?? '无'} 和本次选择 ${effective.effort ?? '无'} 不一致`)
        }
      }
    }
  }
  return contradiction
}

/** A list-safe view of an optional array value. */
function arrayOf(value) {
  return Array.isArray(value) ? value : []
}

/**
 * Synchronously judge one receipt's actual route with the live attempt, the frozen selection, the
 * current trusted snapshot and all observations. Used both before the write and inside the module lock
 * (and on every version retry); missing evidence is a gap and a concrete contradiction is a violation.
 * @param options - `{ seam, attempt, attempts, execution, memoryObservations, context, module, slice, moduleDir, phase }`
 * @returns `{ ok, kind, problem, executorRef, executorIdentity, executorRun, runRef, actualRoute, actualEffort, execution, observations }`
 */
function routeVerdictSyncOf({
  seam, attempt, attempts = null, execution = null, memoryObservations = undefined,
  context = {}, module = null, slice = null, moduleDir = '', phase = 'receive'
} = {}) {
  const failure = (kind, problem, extra = {}) => ({
    ok: false, kind, problem,
    executorRef: null, executorIdentity: null, executorRun: null, runRef: null,
    actualRoute: null, actualEffort: null,
    execution: isPlainObject(execution) ? execution : null,
    observations: arrayOf(extra.observations ?? attempt?.routeObservations),
    ...extra
  })
  if (!isPlainObject(seam) || typeof seam.capabilitiesOf !== 'function' || typeof seam.trustedOf !== 'function') {
    return failure('gap', '这次受控收件没有安装受信路由适配（deliveryRoute）：不能核对实际工具、路由和档位；'
      + '先停下说明，不要按旧记录或缺失的适配接收为合规结果')
  }
  if (isPlainObject(attempt?.routeNoncompliance)) {
    const recorded = textOf(attempt.routeNoncompliance.problem)
    return failure('violation', `尝试 ${textOf(attempt.attemptId)} 已经记录了不合规证据`
      + `${recorded === '' ? '' : `（${recorded}）`}；同一尝试不能靠重送或更正宿主应答绕过，重试仍不接收为合规结果`, {
        observations: arrayOf(attempt.routeNoncompliance.observations)
      })
  }
  if (isPlainObject(execution) && Array.isArray(execution.toolConflict) && execution.toolConflict.length > 0) {
    const shown = execution.toolConflict.map((item) => `${item.source}=${item.tool}`).join('、')
    return failure('violation', `这次运行的执行工具实例互相矛盾（${shown}）：启动资格留下的工具与宿主应答的工具不能指向两个实例；`
      + '不能接收为合规结果')
  }
  const channel = textOf(attempt?.channel) || 'builtin'
  const facts = {
    phase, channel, attempt, request: null,
    execution: isPlainObject(execution) ? execution : null,
    config: context?.config, agent: context?.exec?.agent, tools: context?.tools,
    module, slice, moduleDir
  }
  let trusted
  try {
    trusted = seam.trustedOf(facts)
  } catch (error) {
    return failure('gap', `读取当前受信路由快照失败：${String(error?.message ?? error)}；不能核对实际路由与档位`)
  }
  const selection = receiveSelectionOf({ attempt, seam, facts })
  // A composition whose trusted selection callback exists must have frozen that selection at dispatch.
  // At receipt an empty record is not repaired by re-asking the callback, nor by falling back to a fixed
  // binding or the raw request options.
  if (selection === null && typeof seam.selectionDeclaredOf === 'function' && seam.selectionDeclaredOf(facts) === true) {
    return failure('gap', '这次收件没有派发前冻结的受信最终选择，而受信选择回调由受信组合提供；'
      + '收件不能事后重问回调或回退到固定绑定/原始选项来补造选择；不接收为合规结果')
  }
  const merged = mergeRouteObservationsOf({
    persisted: attempt?.routeObservations,
    memory: memoryObservations,
    noncompliance: attempt?.routeNoncompliance,
    overflowFlag: attempt?.routeObservationsOverflow === true
  })
  const verdict = verifiedExecutionRouteOf({
    attempt,
    execution,
    observations: merged.list,
    trusted,
    ...(selection === null ? {} : { selection }),
    ...(Array.isArray(attempts) ? { attempts } : {})
  })
  if (merged.overflow) {
    const contradiction = routeContradictionOf({
      attempt, execution, selection, trusted, attempts, observations: merged.list
    })
    if (contradiction !== '') return failure('violation', contradiction, { observations: merged.list })
    return failure('gap', '尝试记录的实际模型调用观测超过保存上限，不能保证没有漏掉早先步骤；不接收为合规结果', {
      observations: merged.list
    })
  }
  if (verdict.ok !== true) {
    const contradiction = routeContradictionOf({
      attempt, execution, selection, trusted, attempts, observations: merged.list
    })
    const kind = contradiction !== '' ? 'violation' : 'gap'
    return failure(kind, textOf(verdict.problem) || contradiction || '实跑路由未通过受信核对', { observations: merged.list })
  }
  const executor = executorFactsOf({ attempt, execution })
  if (executor === null) {
    return failure('gap', '实跑证据缺少可核的稳定执行者身份（父子会话/工具/角色或 CLI 会话/角色）；不能接收为合规结果', {
      observations: merged.list
    })
  }
  return {
    ok: true,
    kind: '',
    problem: '',
    ...executor,
    actualRoute: isPlainObject(verdict.actualRoute) ? verdict.actualRoute : null,
    actualEffort: verdict.actualEffort === null ? null : textOf(verdict.actualEffort),
    execution,
    observations: merged.list
  }
}

/** Read only the in-memory observations the trusted composition currently reports for one execution. */
async function memoryRouteObservationsOf({
  seam, attempt, execution, context = {}, module = null, slice = null, moduleDir = '', phase = 'receive'
} = {}) {
  if (!isPlainObject(seam) || typeof seam.observationsOf !== 'function') return null
  const channel = textOf(attempt?.channel) || 'builtin'
  const facts = {
    phase, channel, attempt, request: null, execution,
    config: context?.config, agent: context?.exec?.agent, tools: context?.tools,
    module, slice, moduleDir
  }
  try {
    const resolved = await seam.observationsOf({ ...facts, selection: receiveSelectionOf({ attempt, seam, facts }) })
    // Freeze the snapshot now: a trusted source that mutates its returned array afterwards must not change
    // what this read saw. The lock compares two independently frozen reads rather than shared references.
    return resolved === undefined || resolved === null ? resolved : cloneOf(resolved)
  } catch {
    return null
  }
}

/**
 * Verify one receipt's actual run route and effort against the same trusted selection and the current
 * trusted permission snapshot. Nothing here accepts a request value, a dispatch hint, a configuration
 * default or a missing seam as proof.
 * @param options - `{ seam, attempt, attempts, run, executionTool, context, module, slice, moduleDir }`
 * @returns the same verdict as `routeVerdictSyncOf`
 */
async function verifiedRouteOf({
  seam, attempt, attempts = null, run = null, executionTool = '', context = {}, module = null, slice = null, moduleDir = ''
} = {}) {
  const execution = routeExecutionOf({ attempt, run, executionTool })
  const memoryObservations = await memoryRouteObservationsOf({
    seam, attempt, execution, context, module, slice, moduleDir
  })
  return routeVerdictSyncOf({
    seam, attempt, attempts, execution, memoryObservations, context, module, slice, moduleDir
  })
}

/** The registration scope an evidence write must still match. */
function routeEvidenceExpectOf(attempt) {
  return {
    session: textOf(attempt?.session),
    policyId: textOf(attempt?.policyId),
    artifactPath: textOf(attempt?.artifactPath),
    taskBookSha12: textOf(attempt?.taskBookSha12),
    planGeneration: attempt?.planGeneration
  }
}

/** The current authorization premise re-asked inside evidence writes. */
function routeEvidenceAdmitOf({ context, call, scope, grant } = {}) {
  return ({ module, slice }) => {
    const state = authorizeWith(context, authorizationFactsOf({ call, module, slice, scope, grant }))
    return state === 'authorized' ? '' : authorizationProblemOf(state)
  }
}

/** The compliant facts written with an accepted receipt; both the stable identity and one run are kept. */
function routeComplianceOf(verdict, checkedAt) {
  return {
    executorRef: verdict.executorRef,
    executorIdentity: isPlainObject(verdict.executorIdentity) ? cloneOf(verdict.executorIdentity) : null,
    executorRun: isPlainObject(verdict.executorRun) ? cloneOf(verdict.executorRun) : null,
    runRef: textOf(verdict.runRef),
    actualRoute: verdict.actualRoute,
    actualEffort: verdict.actualEffort,
    checkedAt
  }
}

/** One internal refusal carrying the route verdict so the outer catch can record violation evidence. */
function routeRefusalOf(verdict) {
  const refusal = new Error(textOf(verdict?.problem) || '实跑路由未通过受信核对')
  refusal.routeVerdict = verdict
  refusal.problem = textOf(verdict?.problem) || '实跑路由未通过受信核对'
  refusal.kind = textOf(verdict?.kind)
  refusal.execution = isPlainObject(verdict?.execution) ? verdict.execution : null
  refusal.observations = Array.isArray(verdict?.observations) ? verdict.observations : []
  return refusal
}

/** The two record lists of one delivery, refusing a record this version cannot edit. */
function attemptListsOf(slice) {
  if (!isTeamDelivery(slice)) {
    fail('这一片没有可用的交付协议记录（deliveryV2），delivery-attempt 只用于走团队交付协议的片；'
      + '旧片按现有动作继续，不要用这个动作登记交付尝试')
  }
  const delivery = slice.deliveryV2
  if (!Array.isArray(delivery.tasks) || !Array.isArray(delivery.attempts)) {
    fail('这一片的交付记录里任务或尝试不是列表，记录已经损坏；先核对 module.json，不要继续登记')
  }
  return { delivery, tasks: delivery.tasks, attempts: delivery.attempts }
}

/** The policy this delivery runs under; a delivery without one cannot account any attempt. */
function policyOf(slice) {
  const policy = deliveryPolicyOf(slice)
  if (policy === null) {
    fail('这一片的交付政策读不出来，不能登记或核对交付尝试；先核对 module.json')
  }
  return policy
}

/** The dispatch allowance the policy records, or the shipped one when the policy names none. */
function dispatchLimitOf(policy) {
  const limit = policy?.budget?.dispatches
  return Number.isInteger(limit) && limit >= 0 ? limit : DEFAULT_BUDGET.dispatches
}

/**
 * How much of the dispatch allowance the recorded attempts hold or have spent.
 *
 * A record whose budget flags are missing is counted the same conservative way the view and the
 * reconcile use: an unexplained record keeps counting as a reservation, so reading the balance and
 * registering the next dispatch can never invent spendable allowance out of a damaged record. Nobody
 * has to reconcile the Slice first to stop a dispatch from being over-booked.
 * @param attempts - the `deliveryV2.attempts` list
 * @returns `{ reserved, spent, used }`; a released reservation counts in none of them
 */
function budgetUsageOf(attempts) {
  let reserved = 0
  let spent = 0
  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    const budget = normalizedBudgetOf(attempt)
    if (budget.spent === true) spent += 1
    else if (budget.reserved === true) reserved += 1
  }
  return { reserved, spent, used: reserved + spent }
}

/**
 * The dispatch allowance of one Slice and how much of it the written records already hold.
 * @param slice - one Slice record of the module document
 * @returns `{ limit, reserved, spent, used, left }`
 */
export function attemptBudgetOf(slice) {
  const { attempts } = attemptListsOf(slice)
  const usage = budgetUsageOf(attempts)
  const limit = dispatchLimitOf(policyOf(slice))
  return { limit, reserved: usage.reserved, spent: usage.spent, used: usage.used, left: Math.max(0, limit - usage.used) }
}

/**
 * The next server-side attempt number, never reused even after a cancel or a plan restart.
 *
 * Attempt numbers restart with every Slice, so a bare number cannot tell two plans apart. The module
 * revision only ever moves forward, and every number this version issues was written to the module
 * first: for a restarted plan the revision is therefore a conservative floor that no older plan's
 * number can exceed, without reading the archive. The first plan keeps starting at `A01`.
 * @param attempts - the `deliveryV2.attempts` list of this Slice
 * @param floor - the lowest value a new number has to exceed, 0 for the first plan
 * @returns the next unused attempt number
 */
function nextAttemptIdOf(attempts, floor = 0) {
  let highest = 0
  for (const attempt of attempts) {
    const match = ATTEMPT_ID_PATTERN.exec(textOf(attempt?.attemptId))
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  const taken = new Set(attempts.map((attempt) => textOf(attempt?.attemptId)))
  let next = Math.max(highest, Number.isSafeInteger(floor) ? floor : 0) + 1
  if (!Number.isSafeInteger(next)) {
    fail('尝试编号超出了安全整数范围：先核对 module.json 里的 revision 和尝试记录')
  }
  for (;;) {
    const candidate = `A${String(next).padStart(2, '0')}`
    if (!taken.has(candidate)) return candidate
    next += 1
    if (!Number.isSafeInteger(next)) {
      fail('尝试编号超出了安全整数范围：先核对 module.json 里的 revision 和尝试记录')
    }
  }
}

/**
 * The number floor a new registration has to exceed on this plan.
 *
 * The first plan starts at `A01`. A restarted plan uses the live module revision: every number the
 * plugin ever issued was written to the module first, and the revision never goes back, so no earlier
 * plan's number can reach the next one. A revision that cannot be read as a safe integer is refused
 * instead of issuing a number whose uniqueness cannot be proven.
 * @param module - the live module document (or draft) the registration lands on
 * @returns the floor, 0 for the first plan
 */
function attemptNumberFloorOf(module) {
  const generation = generationOf(module)
  if (generation <= 1) return 0
  const revision = module?.revision
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER - 1) {
    fail('读不到可靠的模块版本（module.json 的 revision 不是可用的安全整数）：'
      + '这次不给可能和旧计划重号的尝试编号，先核对 module.json 再登记')
  }
  return revision
}

/**
 * The destination the original artifact of one attempt is registered at.
 *
 * Every attempt gets its own file, and the plan generation is part of the name: a restarted plan starts
 * its attempt numbers over, so without the generation an old plan's artifact could answer a new plan's
 * attempt with the same number.
 * @param options - `{ moduleDir, sliceId, planGeneration, attemptId }`
 * @returns the absolute path, or an empty string when the identity is incomplete
 */
export function attemptArtifactPathOf({ moduleDir, sliceId, planGeneration, attemptId } = {}) {
  const dir = textOf(moduleDir)
  const slice = textOf(sliceId)
  const id = textOf(attemptId)
  if (dir === '' || slice === '' || id === '') return ''
  const generation = Number.isInteger(planGeneration) ? planGeneration : 1
  return join(dir, slice, 'results', `g${generation}-${id}.json`)
}

/** The plan generation of one module document, as the records count it. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/**
 * Resolve the one currently running controlled attempt whose verified run is this exact child run and
 * whose registered original is this exact path. Read-only: never changes the attempt, the module or any
 * file. Used only to decide whether a successful `write` may receive its own artifact fingerprint back.
 *
 * The attempt must be a still-active one of the current plan generation (the controlled host records
 * `verifiedRun`/`hostStart` while the attempt may still be `reserved`), its `verifiedRun` or `hostStart`
 * must name the same child, run and parent session, and its registered `artifactPath` must equal the
 * path the write tool actually returned. Any ambiguity or missing proof answers null.
 * @param options - `{ moduleDir, sliceId, childId, runId, parentSessionId, artifactPath }`
 * @returns `{ attemptId, sliceId, planGeneration, role, stage, artifactPath, taskId, taskBookPath, taskBookSha12 }` or null
 */
export async function activeArtifactAttemptOf({
  moduleDir, sliceId = '', childId = '', runId = '', parentSessionId = '', artifactPath = ''
} = {}) {
  const dir = textOf(moduleDir)
  const child = textOf(childId)
  const run = textOf(runId)
  const parent = textOf(parentSessionId)
  const written = textOf(artifactPath)
  if (dir === '' || child === '' || run === '' || parent === '' || written === '') return null
  let module = null
  try {
    module = await readModule(dir)
  } catch {
    return null
  }
  if (!isPlainObject(module) || textOf(module.closedAt) !== '') return null
  const wantedSlice = textOf(sliceId)
  const generation = generationOf(module)
  const matches = []
  for (const slice of Array.isArray(module.slices) ? module.slices : []) {
    if (!isPlainObject(slice) || (wantedSlice !== '' && textOf(slice.id) !== wantedSlice)) continue
    if (!isTeamDelivery(slice)) continue
    const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    for (const attempt of attempts) {
      if (!isPlainObject(attempt)) continue
      // The controlled host records verifiedRun/hostStart on the reserved attempt; a separate `started`
      // action is not required, so any still-active status is acceptable once the run proof matches.
      if (!ACTIVE_STATUSES.includes(textOf(attempt.status))) continue
      if (attempt.receivedAt !== null && attempt.receivedAt !== undefined) continue
      if (textOf(attempt.endedAt) !== '') continue
      if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== generation) continue
      if (textOf(attempt.sliceId) !== '' && textOf(attempt.sliceId) !== textOf(slice.id)) continue
      const runs = [attempt.verifiedRun, attempt.hostStart]
        .filter(isPlainObject)
        .map(hostRunOf)
        .filter(isPlainObject)
      const bound = runs.some((item) => textOf(item.childId) === child
        && textOf(item.runId) === run
        && textOf(item.parentSessionId) === parent)
      if (!bound) continue
      const registered = textOf(attempt.artifactPath)
      if (registered === '' || !isAbsolutePath(registered)) continue
      if (pathKey(registered) !== pathKey(written)) continue
      matches.push({
        attemptId: textOf(attempt.attemptId),
        sliceId: textOf(slice.id),
        planGeneration: generation,
        role: textOf(attempt.role),
        stage: textOf(attempt.stage),
        artifactPath: resolveAbsolute(registered),
        taskId: textOf(attempt.taskId),
        taskBookPath: textOf(attempt.taskBookPath),
        taskBookSha12: textOf(attempt.taskBookSha12).toLowerCase()
      })
    }
  }
  return matches.length === 1 ? matches[0] : null
}

/**
 * Slice statuses a new dispatch may still start from, and the workflow stage that work belongs to.
 *
 * A dispatch is "the step this Slice is working on", not a fixed role chain: a Slice in the
 * implementation may still hand out a dispatch for preparing its tests, and that is still
 * `implementation`. The review entrance is the exception: the workflow already answers whether it is
 * the first review or the review after a fix round.
 */
const DISPATCH_STAGES = Object.freeze({
  designing: 'design',
  implementing: 'implementation',
  fixing: 'fix',
  verifying: 'verify'
})

/**
 * The workflow stage a new dispatch of this Slice works for, or an empty string when the Slice is not
 * at a step this version opens a new dispatch for.
 * @param module - the module document or draft
 * @param slice - the Slice document or draft
 * @returns the stage name, or ''
 */
export function dispatchStageOf(module, slice) {
  const status = textOf(slice?.status)
  if (status === 'reviewing') return reviewStageOf(module, slice) === 'recheck' ? 'recheck' : 'review'
  return DISPATCH_STAGES[status] ?? ''
}

/**
 * Why the dependencies of one Slice do not allow starting a new dispatch, or null when they do.
 *
 * The same rule the tool entrance has always used for the advancing actions: a dependency that was not
 * delivered has to be waived by the user first, and a dependency that ended without delivering cannot
 * be waited out. The delivery action runs the same judgement again inside its write, so a dependency
 * that is taken back after the entrance check still stops the registration.
 *
 * A dependency whose own delivery record exists but cannot be read stops the dispatch before the
 * delivered/waived rule is even asked: its status is not a fact about a record nobody could read.
 * @param module - the module document or draft
 * @param sliceId - the Slice that would start a dispatch
 * @returns a Chinese sentence without the tool prefix, or null
 */
export function dispatchDependencyProblemOf(module, sliceId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) return null
  const damaged = damagedDependencyProblemOf(module, slice, sliceId)
  if (damaged !== null) return damaged
  // A dependency whose revert did not finish is not an intact delivery, whatever its status still says
  // and whatever the user once waived: its content already went back locally while the server side is
  // unknown. The status is not a fact about an incident that never closed, and a recorded waiver is a
  // decision about waiting, not about this incident, so neither opens this gate. A Slice that already
  // started never passes `slice-start` again, so this shared rule is the one that holds it.
  const partial = (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])
    .filter((id) => unresolvedRevertPartialOf(slices.find((item) => item?.id === id)))
  if (partial.length > 0) {
    return `${sliceId} 依赖的 ${partial.join('、')} 的退回没有做完（本地已退、服务端未退或未知）：`
      + '它现在不能当已交付的依赖；先 status 核对现场，和用户商量后再决定这一片要不要继续'
  }
  const waivers = slice.dependencyWaivers !== null && typeof slice.dependencyWaivers === 'object'
    ? slice.dependencyWaivers
    : {}
  const blocked = (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])
    .filter((id) => !Object.hasOwn(waivers, id))
    .map((id) => ({ id, dependency: slices.find((item) => item?.id === id) }))
    .filter((entry) => !DELIVERED_STATUSES.includes(entry.dependency?.status))
  if (blocked.length === 0) return null
  const ended = blocked.filter((entry) => entry.dependency?.status === 'abandoned'
    || entry.dependency?.status === 'reverted')
  const missing = blocked.filter((entry) => !ended.includes(entry))
  const stateText = (entry) => (entry.dependency === undefined
    ? '不在大纲里'
    : (SLICE_STATUS_TEXT[entry.dependency.status] ?? String(entry.dependency.status ?? '未知状态')))
  const described = blocked.map((entry) => `${entry.id}（${stateText(entry)}）`).join('、')
  return `${sliceId} 依赖的 ${described} 还没有交付`
    + (ended.length === 0
      ? '；等它们交付后再继续'
      : '，其中已经结束的等不到了：和用户商量后，要这一片继续就 resolve 记录豁免（同意不等它们），'
        + '或者 abandon 这一片、replan 重新安排')
    + (missing.length === 0 ? '' : '；另外还有依赖在交付中')
}

/**
 * A safe one-line description of a blocking revert-journal verdict for one Slice: state and item
 * counts only, never a path, a raw error or the journal content.
 * @param verdict - result of `revertJournalStateOf` / `classifyRevertJournal`
 * @param sliceId - the Slice the verdict belongs to
 * @returns a Chinese sentence
 */
export function revertJournalGateSummaryOf(verdict, sliceId) {
  const counts = isPlainObject(verdict?.counts) ? verdict.counts : {}
  const shown = `已处理 ${Number.isInteger(counts.processed) ? counts.processed : 0} 项、`
    + `未处理 ${Number.isInteger(counts.pending) ? counts.pending : 0} 项、`
    + `未知待核 ${Number.isInteger(counts.unknown) ? counts.unknown : 0} 项`
  if (verdict?.state === 'unsettled') return `${sliceId} 的退回逐件档案未结（${shown}）`
  if (verdict?.state === 'conflict') return `${sliceId} 的退回逐件档案和模块状态对不上（冲突）`
  return `${sliceId} 的退回逐件档案现在不能放行（${String(verdict?.state ?? '状态未知')}）`
}

/**
 * Read-only gate for one Slice's strict revert journal, and (when asked) its direct dependencies'.
 *
 * Uses the one shared judgment (`delivery-revert-state.js`): only the Slice's own fixed active-slot
 * journal and the current generation are read; nothing is written, no subprocess is started and no
 * path or raw error leaves this function. A dependency whose journal blocks is refused even when the
 * user recorded a dependency waiver, so the journal rule is asked before every waiver rule.
 * @param options - `{ moduleDir, module, slice, sliceId, dependencies }`
 * @returns a Chinese refusal sentence without the tool prefix, or null when nothing blocks
 */
export async function revertJournalGateProblemOf({
  moduleDir, module = null, slice = null, sliceId = '', dependencies = true
} = {}) {
  const wantedId = textOf(sliceId) || textOf(slice?.id)
  const slices = Array.isArray(module?.slices) ? module.slices : []
  if (wantedId === '' || slices.length === 0) return null
  const target = isPlainObject(slice) ? slice : (slices.find((item) => item?.id === wantedId) ?? null)
  if (!isPlainObject(target)) return null
  try {
    const own = await revertJournalStateOf({ moduleDir, module, slice: target, sliceId: wantedId })
    if (own.blocking === true) {
      return `${revertJournalGateSummaryOf(own, wantedId)}：这一片现在不能继续推进；`
        + '先 status 核对现场，和用户商量后再决定继续、按恢复门续办或处理（不要覆盖或删除档案）'
    }
    if (dependencies !== true) return null
    for (const id of (Array.isArray(target.dependsOn) ? target.dependsOn : [])) {
      const dependency = slices.find((item) => item?.id === id)
      if (!isPlainObject(dependency)) continue
      const verdict = await revertJournalStateOf({ moduleDir, module, slice: dependency, sliceId: id })
      if (verdict.blocking === true) {
        return `${wantedId} 依赖的 ${revertJournalGateSummaryOf(verdict, id)}：它现在不能当已交付的依赖`
          + '（登记过的依赖豁免也不放行）；先 status 核对现场，和用户商量后再决定这一片要不要继续'
      }
    }
    return null
  } catch {
    return `${wantedId} 的退回逐件档案这次读不出判定：先不推进，核对 module.json 和现场后再继续`
  }
}

/**
 * Compose the shared revert-journal recheck into an `updateModule` options object's `beforeSelect`.
 *
 * `beforeSelect` runs inside the existing module-directory lock, after the candidate files are
 * prepared and before the synchronous select-and-rename tick. The recheck only reads the journal of
 * the locked source record's Slice (and its dependencies): no P4 wait, no nested updateModule.
 * @param options - existing updateModule options (their own `beforeSelect` is preserved and run first)
 * @param scope - `{ moduleDir, sliceId, dependencies }`
 * @returns a new options object with the journal recheck composed in
 */
export function withRevertJournalRecheck(options = {}, { moduleDir, sliceId = '', dependencies = true } = {}) {
  const base = isPlainObject(options) ? options : {}
  const previous = typeof base.beforeSelect === 'function' ? base.beforeSelect : null
  return {
    ...base,
    beforeSelect: async (selection = {}) => {
      if (previous !== null) await previous(selection)
      const original = isPlainObject(selection?.original) ? selection.original : null
      if (original === null) {
        fail(`${sliceId || '这一片'} 写回前读不到锁内的源记录：不能确认退回归档没有挡路，这次不写`)
      }
      const problem = await revertJournalGateProblemOf({
        moduleDir, module: original, sliceId, dependencies
      })
      if (problem !== null) fail(problem)
    }
  }
}

/** The refusal that says why this Slice opens no new dispatch at its current step. */
function noDispatchStageProblemOf(slice, sliceId) {
  const status = textOf(slice?.status)
  const shown = SLICE_STATUS_TEXT[status] ?? (status || '没写')
  return `${sliceId} 现在的状态是「${shown}」：这时不新开派发，不能只因为不是终态就登记交付尝试；`
    + '只有设计中、实现中、修复中、审查中、核实中为对应那一步开新的派发'
}

/** The refusal that says the named stage is not the step the Slice is really working on. */
function stageMismatchProblemOf({ sliceId, requestedStage, derivedStage }) {
  return `${sliceId} 现在这一阶段是「${derivedStage}」，参数 stage 写的是「${requestedStage}」：`
    + 'stage 说明的是正在为哪一步工作，两处对不上就不登记；省略 stage 会按当前阶段记录'
}

/** The newest attempt of one task, or null when the task has none. */
function latestAttemptOf(attempts, taskId) {
  const own = attempts.filter((attempt) => textOf(attempt?.taskId) === taskId)
  return own.length > 0 ? own[own.length - 1] : null
}

/** One published check entry as the registration anchor remembers it. */
function checkAnchorEntryOf(entry) {
  if (!isPlainObject(entry)) return null
  return cloneOf({
    n: Number.isInteger(entry.n) ? entry.n : null,
    runId: textOf(entry.runId),
    commit: textOf(entry.commit),
    resultPath: textOf(entry.resultPath),
    resultSha256: textOf(entry.resultSha256).toLowerCase(),
    part: entry.part ?? null,
    round: Number.isInteger(entry.round) ? entry.round : null,
    passed: entry.passed === true ? true : (entry.passed === false ? false : null)
  })
}

/**
 * The causal order facts a registration records from the live module, never from the request.
 *
 * `publishedChecksAtRegistration` says which checks were already published when this attempt was
 * registered, so a later check cannot retroactively make an earlier branch look like history.
 * `priorReceivedAtRegistration` is the same-step received evidence that existed then, and `replaces`
 * names the earlier attempts of this task the new delivery continues. All three are written by the
 * server from the records it read; old records without them stay conservative.
 * @param options - `{ slice, attempts, content, module, event }`
 * @returns the anchor fields for the new attempt record
 */
function registrationAnchorsOf({ slice, attempts, content, module, event }) {
  const checks = (Array.isArray(slice?.checks) ? slice.checks : [])
    .map(checkAnchorEntryOf)
    .filter((entry) => entry !== null)
  const sliceId = textOf(event?.sliceId)
  const generation = Number.isInteger(event?.planGeneration)
    ? event.planGeneration
    : (Number.isInteger(module?.planGeneration) ? module.planGeneration : 1)
  const sameAttemptScope = (attempt) => isPlainObject(attempt)
    && textOf(attempt.channel) !== 'external'
    && (sliceId === '' || textOf(attempt.sliceId) === '' || textOf(attempt.sliceId) === sliceId)
    && (!Number.isInteger(attempt.planGeneration) || attempt.planGeneration === generation)
  const priorReceived = attempts
    .filter((attempt) => sameAttemptScope(attempt)
      && textOf(attempt.status) === 'received'
      && attemptAnswersStepOf(attempt, content))
    .map((attempt) => ({
      attemptId: textOf(attempt.attemptId),
      taskId: textOf(attempt.taskId),
      resultPath: textOf(attempt.result?.path),
      resultSha256: textOf(attempt.result?.sha256).toLowerCase()
    }))
  const replaces = attempts
    .filter((attempt) => isPlainObject(attempt)
      && textOf(attempt.attemptId) !== ''
      && textOf(attempt.taskId) === content.taskId)
    .map((attempt) => ({
      attemptId: textOf(attempt.attemptId),
      status: textOf(attempt.status),
      resultPath: textOf(attempt.result?.path),
      resultSha256: textOf(attempt.result?.sha256).toLowerCase()
    }))
  return {
    publishedChecksAtRegistration: checks,
    priorReceivedAtRegistration: priorReceived,
    replaces
  }
}

/** The task record of one attempt, or null when the pointer is missing (reconcile rebuilds it). */
function taskOf(tasks, taskId) {
  return tasks.find((task) => textOf(task?.taskId) === taskId) ?? null
}

/**
 * Update one task record in place; a missing task record is left to `reconcile`.
 *
 * The time only moves when a field really changes: a repeated event that finds the task pointer exactly
 * as it already is has to stay a no-op, or the same record would grow a new revision on every retry
 * without anything having happened.
 */
function touchTaskOf(tasks, taskId, patch, at) {
  const task = taskOf(tasks, taskId)
  if (task === null) return
  let changed = false
  for (const [key, value] of Object.entries(patch)) {
    if (task[key] === value) continue
    task[key] = value
    changed = true
  }
  if (changed && at !== '') task.updatedAt = at
}

/** One round value from an event: a positive integer, or null when the work has no round. */
function roundOf(event) {
  if (event.round === undefined || event.round === null) return null
  if (Number.isInteger(event.round) && event.round > 0) return event.round
  fail('参数 round 必须是正整数；没有轮次就不传它')
}

/** The part value of an event: trimmed text, or null when the Slice has no parts. */
function partOf(event) {
  const part = textOf(event.part)
  return part === '' ? null : part
}

/**
 * What one `register` really asks for. Two retries with the same retry key can only reuse the attempt
 * when every field that decides the identity of the dispatch is the same.
 */
function registerContentOf(event) {
  const channel = textOf(event.channel) || 'builtin'
  const content = {
    taskId: textOf(event.taskId),
    role: textOf(event.role),
    stage: textOf(event.stage),
    part: partOf(event),
    round: roundOf(event),
    taskBookPath: textOf(event.taskBookPath),
    taskBookSha12: textOf(event.taskBookSha12),
    taskBookFileSha256: textOf(event.taskBookFileSha256).toLowerCase(),
    taskBookKind: textOf(event.taskBookKind),
    session: textOf(event.session),
    channel
  }
  // An external registration is about one server-generated dispatch: the dispatch id and the frozen
  // raw-file digest are part of what a retry has to repeat, so a changed dispatch is never reused.
  if (channel === EXTERNAL_CHANNEL) {
    content.dispatchId = textOf(event.dispatchId)
  }
  return content
}

/**
 * The host's answer about one attempt, tolerant about how the caller names it.
 *
 * `started` / `not-started` / `unknown` is the recorded form; `trusted`, `started` and `notStarted`
 * are the older spellings the pure tests use.
 */
function startStateOf(event) {
  const explicit = textOf(event.startState)
  if (explicit === 'started' || explicit === 'not-started' || explicit === 'unknown') return explicit
  if (event.trusted === true || event.started === true) return 'started'
  if (event.notStarted === true || event.started === false) return 'not-started'
  return 'unknown'
}

/** The verified receipt an attempt receives: the path and the fingerprint of the bytes on disk. */
function receivedResultOf(event) {
  const raw = isPlainObject(event.receipt) ? event.receipt : {}
  const path = textOf(raw.path) || textOf(raw.artifactPath) || textOf(event.resultPath)
  const sha256 = (textOf(raw.sha256) || textOf(raw.artifactSha256)).toLowerCase()
  const sha12 = (textOf(raw.sha12) || textOf(raw.artifactSha12) || textOf(event.resultSha12)).toLowerCase()
  if (path === '') {
    fail('receive 需要这次交回的产物：传 receipt（带 artifactPath）或 resultPath')
  }
  if (sha256 === '' && sha12 === '') {
    fail('receive 需要产物文件的字节指纹（receipt 的 artifactSha12 或计算好的 sha256）；'
      + '没有指纹就分不清「同一份字节」和「换了一份」，不能记这次收件')
  }
  const companion = isPlainObject(raw.companion)
    && textOf(raw.companion.path) !== '' && textOf(raw.companion.sha12) !== ''
    ? {
      path: textOf(raw.companion.path),
      sha12: textOf(raw.companion.sha12).toLowerCase(),
      // The full digest, when the host verified it, is what the business step compares its own read
      // against; the short fingerprint stays for records written before the field existed.
      ...(textOf(raw.companion.sha256) === '' ? {} : { sha256: textOf(raw.companion.sha256).toLowerCase() })
    }
    : null
  return {
    path,
    sha256,
    sha12: sha12 === '' ? sha256.slice(0, 12) : sha12,
    ...(companion === null ? {} : { companion })
  }
}

/** Whether two received results name the same bytes. */
function sameResult(left, right) {
  if (isPlainObject(left) === false || isPlainObject(right) === false) return false
  const leftSha = textOf(left.sha256)
  const rightSha = textOf(right.sha256)
  if (leftSha !== '' && rightSha !== '') return leftSha === rightSha
  return textOf(left.sha12) !== '' && textOf(left.sha12) === textOf(right.sha12)
}

/**
 * One attempt of one event, or a refusal that says what to do instead of guessing.
 *
 * When the action carries its Slice and plan generation, the record has to belong to it: attempt
 * numbers restart with every Slice and every plan, so settling a same-numbered record from another
 * plan would book this plan's work against an old dispatch.
 * @param attempts - the `deliveryV2.attempts` list
 * @param event - the operation fields
 * @param scope - `{ sliceId, planGeneration }` the action was read under, or null
 * @returns the live attempt record
 */
function attemptOf(attempts, event, scope = null) {
  const attemptId = textOf(event.attemptId)
  if (attemptId === '') fail('参数 attemptId 不能为空：先找到这次尝试的编号再调用')
  const attempt = attempts.find((item) => textOf(item?.attemptId) === attemptId) ?? null
  if (attempt === null) {
    fail(`记录里查不到这次尝试 ${attemptId}：先用 reconcile 对账；查不到不等于它没有启动过，`
      + '不要据此重复派发，也不要释放预占')
  }
  const taskId = textOf(event.taskId)
  if (taskId !== '' && textOf(attempt.taskId) !== taskId) {
    fail(`参数 taskId 和这次尝试记录的任务对不上（记录是 ${textOf(attempt.taskId)}，参数是 ${taskId}）`)
  }
  const wanted = isPlainObject(scope) ? scope : null
  if (wanted !== null) {
    const recordedSlice = textOf(attempt.sliceId)
    const recordedGeneration = Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null
    if (recordedSlice !== '' && recordedSlice !== textOf(wanted.sliceId)) {
      fail(`尝试 ${attemptId} 登记在 ${recordedSlice}，不是现在这一片；不同片的同号尝试不能互相结账`)
    }
    if (recordedGeneration !== null && recordedGeneration !== wanted.planGeneration) {
      fail(`尝试 ${attemptId} 登记在第 ${recordedGeneration} 代计划，不是现在这一代；`
        + '重新计划后同号的尝试不能借用旧账，先核对记录')
    }
  }
  return attempt
}

/** One attempt record of a Slice by number, or null; a read for the observation side, never a refusal. */
function attemptRecordOfSlice(slice, attemptId) {
  const wanted = textOf(attemptId)
  if (wanted === '') return null
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.find((item) => textOf(item?.attemptId) === wanted) ?? null
}

/**
 * Whether a side-effect request that names only an old number cannot prove which generation it means.
 *
 * A record written before the allocator proved uniqueness on a restarted plan may carry the same number
 * an older generation used. A request that carries nothing but that number (`cancel`, a `started` answer
 * that proves no run) cannot prove which generation it means: closing or re-stating the live record
 * would settle work this request never named. Such a record is left exactly as it is - a read-only view,
 * a reconcile or a receipt bound to its own identity still reads it.
 * @param attempt - the current record of that number, or null
 * @param module - the live module document
 * @returns true when the record is a pre-fix number of the live plan
 */
function legacyNumberAmbiguousOf(attempt, module) {
  if (attempt === null) return false
  const generation = Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null
  if (generation === null || generation <= 1) return false
  if (attempt.attemptNumberSafe === true) return false
  return generationOf(module) === generation
}

/**
 * Why a closing request that names only an old number cannot be applied, or '' when it may.
 * @param attempt - the current record of that number, or null
 * @param module - the live module document
 * @returns a Chinese sentence, or ''
 */
function ambiguousLegacyCancelProblemOf(attempt, module) {
  if (!legacyNumberAmbiguousOf(attempt, module)) return ''
  return `尝试 ${textOf(attempt.attemptId)} 是修复前的版本在多代计划里发的号，和上一代的同号记录无法区分：`
    + '这条取消只写了号，证明不了它指的是现在这一代；为了不改错记录，这次不改状态、额度或历史。'
    + '只读查询、对账和按原件身份收件照常可用；要关闭这个旧号，先和用户商量后重新规划（replan），'
    + '或者让当前这一代按新登记继续'
}

/** The part id a fresh dispatch of the current Slice belongs to. */
function currentDispatchPartOf(slice) {
  const id = textOf(slice?.id)
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const current = slice?.currentPart
  if (parts.length === 0 || !Number.isInteger(current) || current < 0 || current >= parts.length) return id
  return textOf(parts[current]?.id) || id
}

/** The newest review round that still counts for this Slice, matching the check side's live rule. */
function latestLiveReviewRoundOf(slice) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index]
    if (review?.invalidated !== true && Number.isInteger(review?.round)) return review.round
  }
  return 1
}

/**
 * The implementation or fix step a Slice is on right now, including a scope/contract stop that will
 * return to that step. A designing/reviewing/terminal Slice has no reissue step.
 * @param slice - one Slice record
 * @returns `{ stage, part, round }` or null
 */
export function reissueStepOf(slice) {
  const rawStatus = textOf(slice?.status)
  const baseStatus = rawStatus === 'blocked'
    ? (textOf(slice?.blockedReason?.fromStatus) === 'fixing' ? 'fixing' : 'implementing')
    : (rawStatus === 'checking' ? textOf(slice?.pendingCheck?.fromStatus) : rawStatus)
  if (baseStatus === 'implementing') {
    return { stage: 'implementation', part: currentDispatchPartOf(slice), round: null }
  }
  if (baseStatus === 'fixing') {
    return { stage: 'fix', part: currentDispatchPartOf(slice), round: latestLiveReviewRoundOf(slice) }
  }
  return null
}

/**
 * Whether a reissue obligation for the marker's step was closed by a passing check after the check
 * that raised it. A later failed, stopped or skipped check does not close it: only a real pass for the
 * same part and fix round ends the obligation. A check older than the marker cannot close it either,
 * and a marker without a check number has no provable end here.
 * @param slice - one Slice record
 * @param marker - the `taskBookReissue` marker
 * @returns true when the same step really passed after the marker was written
 */
export function reissueStepEndedOf(slice, marker) {
  const markerN = Number.isInteger(marker?.checkN) ? marker.checkN : null
  if (markerN === null) return false
  const stage = textOf(marker?.stage)
  const part = textOf(marker?.part)
  if (stage === '' || part === '') return false
  const round = stage === 'fix' ? (marker?.round ?? null) : null
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  return checks.some((check) => {
    if (!isPlainObject(check) || check.passed !== true || check.stopped === true) return false
    if (!Number.isInteger(check.n) || check.n <= markerN) return false
    if (textOf(check.part) !== part) return false
    if (stage === 'fix') return check.round === round
    return check.round === undefined || check.round === null
  })
}

/**
 * The live reissue obligation of a Slice: a marker for the step the Slice is on now whose step has
 * not really passed since the marker was written. The obligation does not depend on the marker being
 * the latest check record: a later same-step failure, scope stop or scope-add leaves it in force, and
 * only a passed check for that same part/round or a move to another step ends it. Policy equality is
 * judged by the callers that need it, so a policy change cannot make the old book registrable again.
 * @param slice - one Slice record
 * @returns `{ marker, stage, part, round }` or null when there is no live obligation
 */
export function reissueObligationOf(slice) {
  const marker = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  if (marker === null || marker.required !== true) return null
  const step = reissueStepOf(slice)
  if (step === null) return null
  if (textOf(marker.stage) !== step.stage || textOf(marker.part) !== step.part
    || (marker.round ?? null) !== step.round) return null
  if (reissueStepEndedOf(slice, marker)) return null
  return { marker, ...step }
}

/**
 * The step a pending reissue governs for one registration, when the marker really describes the
 * Slice's current step. A marker whose step is over, changed or already passed never vouches for this
 * registration; a marker that still belongs to the step but was issued under another policy cannot
 * name a valid book under the current policy, so only a fresh re-sign can produce one.
 */
function reissueRegistrationStepOf({ module, slice, policy, fallbackStage = '' }) {
  const obligation = reissueObligationOf(slice)
  if (obligation === null) return null
  const derived = textOf(dispatchStageOf(module, slice)) || textOf(fallbackStage)
  if (derived !== '' && derived !== obligation.stage) return null
  const policyMatches = textOf(obligation.marker.policyId) === textOf(policy?.policyId)
  const reissue = policyMatches
    ? obligation.marker
    : {
      ...obligation.marker,
      policyId: textOf(policy?.policyId),
      taskBookPath: '',
      taskBookSha12: '',
      executorName: '',
      executorAttemptId: '',
      executorAfterAttemptId: '',
      executorGeneration: 1
    }
  return { stage: obligation.stage, part: obligation.part, round: obligation.round, reissue }
}

/**
 * Fill and validate the part/round of a re-dispatch request before its event is built. When the
 * Slice carries a pending reissue for this step, omitted values are supplied by the server and a
 * caller-supplied value that conflicts is refused, so a wrong step can never skip the new-book check
 * or leave an actual budget reservation attached to an empty step.
 */
function registerReissueStepOf({ module, slice, entryStage, call }) {
  const step = reissueRegistrationStepOf({ module, slice, policy: deliveryPolicyOf(slice), fallbackStage: entryStage })
  if (step === null) return null
  const givenPart = textOf(call.part)
  if (givenPart !== '' && givenPart !== step.part) {
    fail(`这次重派的 part 和当前重签步骤对不上（参数 ${givenPart}，当前 ${step.part}）：`
      + '错段的登记会绕开新任务书校验；这次没有登记，也没有预占派发额度')
  }
  const givenRound = call.round === undefined || call.round === null ? null : call.round
  if (step.stage === 'fix') {
    if (givenRound !== null && (!Number.isInteger(givenRound) || givenRound !== step.round)) {
      fail(`这次重派的 round 和当前重签轮次对不上（参数 ${String(givenRound)}，当前 ${String(step.round)}）：`
        + '错轮的登记会绕开新任务书校验；这次没有登记，也没有预占派发额度')
    }
  } else if (givenRound !== null) {
    fail('这次重派是实现段，不应带 round；错轮的登记会绕开新任务书校验；'
      + '这次没有登记，也没有预占派发额度')
  }
  return step
}

/**
 * Why one registration matching a controlled re-sign book cannot proceed yet: no trusted executor
 * name has been issued for it. Only slice-start may mint that name; refusing here keeps a nameless
 * registration from reserving allowance and then deadlocking receipt/check. Non-formal/old paths and
 * already frozen records keep their existing behavior because this only judges a formal pending re-sign.
 * @param options - `{ slice, content, reissue }`; `slice` is the draft about to take the attempt
 * @returns a Chinese refusal sentence, or ''
 */
function reissueExecutorNameProblemOf({ slice, content, reissue }) {
  if (content.role !== 'tasker' || content.channel === EXTERNAL_CHANNEL) return ''
  if (!isFormalBuiltinSlice(slice)) return ''
  if (textOf(reissue?.executorName) !== '') return ''
  return '这一片重签出的新任务书还没有受信执行者名字：直接登记会先占额度、收件后又无法确认执行者；'
    + '先调用 slice-start 领取受控重签的受信执行者名字，并核对它实际返回的文字（dispatchHint 和正文里的名字），'
    + '再用这个名字登记这次派发；这次没有登记，也没有预占派发额度'
}

/**
 * Bind the reissue dispatch name to the attempt that actually takes that fresh book. The name is only
 * ever the one issued by a re-sign; this never invents an executor or reuses the cancelled attempt's
 * name. A received attempt may hand the same child a continuation attempt, while a still-active or
 * cancelled/replaced binding is not reassigned behind the re-sign's back.
 * @param options - `{ slice, attempts, content, attemptId }`; `slice` is the draft being built
 */
function bindReissueExecutorOf({ slice, attempts, content, attemptId }) {
  if (reissueObligationOf(slice) === null) return
  const marker = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  if (marker === null || marker.required !== true) return
  if (content.role !== 'tasker' || content.channel === EXTERNAL_CHANNEL) return
  if (textOf(marker.stage) !== textOf(content.stage) || textOf(marker.part) !== textOf(content.part)) return
  if ((marker.round ?? null) !== (content.round ?? null)) return
  const bookPath = textOf(marker.taskBookPath)
  const bookSha = textOf(marker.taskBookSha12).toLowerCase()
  if (bookPath === '' || bookSha === '') return
  if (pathKey(content.taskBookPath) !== pathKey(bookPath)) return
  if (textOf(content.taskBookSha12).toLowerCase() !== bookSha) return
  const name = textOf(marker.executorName)
  if (name === '') {
    const problem = reissueExecutorNameProblemOf({ slice, content, reissue: marker })
    if (problem !== '') fail(problem)
    return
  }
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === 'lead') {
    fail(`这一片重签记录里的执行者名字 ${name} 不符合宿主子智能体命名规则：不能拿它登记，`
      + '也不能改用尝试编号或旧执行者；先重新调用 slice-start 重签')
  }
  const bound = textOf(marker.executorAttemptId)
  if (bound !== '' && bound !== attemptId) {
    const previous = attempts.find((item) => textOf(item?.attemptId) === bound) ?? null
    if (previous === null) {
      fail(`这一片的重签任务书绑定在尝试 ${bound} 上，但当前记录里找不到它：`
        + '不能确认新尝试的执行者绑定；先核对记录再重签/登记')
    }
    const status = textOf(previous.status)
    if (status === 'cancelled' || status === 'replaced') {
      fail(`这一片的重签任务书还绑定在已取消或替换的旧尝试 ${bound} 上：旧执行者名字仍被占用，`
        + '直接重新登记会撞名；先重新调用 slice-start 取得新的受信执行者名字，再用新名字登记')
    }
    if (ACTIVE_STATUSES.includes(status)) {
      fail(`这一片的重签任务书仍绑定在途尝试 ${bound} 上：不能把同一个执行者名字改绑到新尝试；`
        + '先收件或取消在途尝试，再按新的重签结果登记')
    }
    if (status !== 'received') {
      fail(`这一片的重签任务书绑定的尝试 ${bound} 状态是 ${status || '未知'}，无法确认它已停止或已收件：`
        + '不能把执行者名字改绑到新尝试；先核对记录、补齐停写证明再重新重签')
    }
  }
  slice.deliveryV2 = {
    ...(slice.deliveryV2 ?? {}),
    taskBookReissue: { ...marker, executorAttemptId: attemptId }
  }
}

/**
 * Promote a re-signed executor once its bound attempt is really received. Signing a book or registering
 * an attempt is not enough to call that child active; only the accepted receipt of the exact bound
 * attempt can replace the old `activeExecutor`. Missing/mismatched binding, an unreadable name or a
 * name that is an attempt/host id leaves the old record untouched, so the later check stops instead of
 * continuing the wrong child.
 * @param options - `{ slice, attempt }`; `slice` is the draft after the current receipt was applied
 */
function promoteReissueExecutorOf({ slice, attempt }) {
  if (!isFormalBuiltinSlice(slice)) return
  if (reissueObligationOf(slice) === null) return
  const marker = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  if (marker === null || marker.required !== true) return
  const attemptId = textOf(attempt?.attemptId)
  if (attemptId === '' || textOf(marker.executorAttemptId) !== attemptId) return
  if (textOf(attempt.role) !== 'tasker' || textOf(attempt.channel) === EXTERNAL_CHANNEL) return
  if (textOf(marker.stage) !== textOf(attempt.stage) || textOf(marker.part) !== textOf(attempt.part)) return
  if ((marker.round ?? null) !== (attempt.round ?? null)) return
  const bookPath = textOf(marker.taskBookPath)
  const bookSha = textOf(marker.taskBookSha12).toLowerCase()
  if (bookPath === '' || bookSha === '') return
  if (pathKey(attempt.taskBookPath) !== pathKey(bookPath)) return
  if (textOf(attempt.taskBookSha12).toLowerCase() !== bookSha) return
  const name = textOf(marker.executorName)
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === 'lead' || name === attemptId) return
  if (name === textOf(attempt.hostStart?.childId) || name === textOf(attempt.hostStart?.runId)) return
  slice.activeExecutor = { name, part: textOf(marker.part), round: marker.round ?? null }
}

/**
 * Why a registration may not run against an active same-part controlled reissue, or '' when it may.
 *
 * The reissue is one fresh controlled book for one recovery task of the original part: only a
 * `tasker` built-in `implementation` registration for exactly that part, task and book may take it.
 * The check runs before any in-flight or budget accounting, so a mismatched registration never
 * pre-allocates a dispatch or records an attempt. Once the recovery has passed its check and the
 * Slice left `implementing`, later fix rounds keep their own normal registration rules.
 */
function recheckRegistrationProblemOf({ slice, content }) {
  const recovery = isPlainObject(slice?.reviewRecovery)
    && slice.reviewRecovery.mode === SAME_PART_RECHECK_MODE
    ? slice.reviewRecovery
    : null
  if (recovery === null) return ''
  if (textOf(slice?.status) !== 'implementing') return ''
  const part = textOf(recovery.part)
  const taskId = textOf(recovery.taskId)
  const bookPath = textOf(recovery.recoveryTaskBookPath)
  const bookSha = textOf(recovery.recoveryTaskBookSha12).toLowerCase()
  if (part === '' || taskId === '' || bookPath === '' || bookSha === '') {
    return '这一片的原段补办恢复记录不完整（缺段、任务、受控任务书路径或指纹）：记录已经损坏，先核对 module.json，不能登记'
  }
  if (content.channel !== 'builtin') {
    return '原段补办只接受正式内置受控派发：外部通道登记会绕开这份新任务书，这次没有登记，也没有预占额度'
  }
  if (content.role !== 'tasker') {
    return `原段补办只允许 tasker 角色登记这次派发（收到角色「${content.role || '空'}」）：`
      + '阶段、任务书、任务和角色都要和这次补办对得上，这次没有登记，也没有预占额度'
  }
  if (content.stage !== 'implementation') {
    return `原段补办只允许 implementation 阶段登记（收到「${content.stage || '空'}」）：`
      + '不能登记成别的阶段，这次没有登记，也没有预占额度'
  }
  if (content.part !== part) {
    return `原段补办只允许第 ${part} 段的登记（收到 part=${content.part ?? '空'}）：`
      + '错段的登记会绕开原段补办，这次没有登记，也没有预占额度'
  }
  if (content.round !== null) {
    return '原段补办只允许 implementation 阶段（round 必须为空）：不能登记成修复轮次，这次没有登记，也没有预占额度'
  }
  if (content.taskId !== taskId) {
    return `原段补办只允许本次任务 ${taskId} 的登记（收到 ${content.taskId}）：`
      + '别的任务不能借用这份新任务书，这次没有登记，也没有预占额度'
  }
  if (pathKey(content.taskBookPath) !== pathKey(bookPath)
    || content.taskBookSha12.toLowerCase() !== bookSha) {
    return `原段补办只接受本次新签发的受控任务书 ${bookPath}（指纹 ${bookSha}）：`
      + '旧任务书或其他版本不能登记这次派发，这次没有登记，也没有预占额度'
  }
  const executorName = textOf(recovery.executorName)
  if (executorName === '' || !/^[a-z][a-z0-9-]{0,31}$/.test(executorName) || executorName === 'lead') {
    return '原段补办还没有本次签发的受信执行者名字：先按最新范围调用 slice-start 重签取得名字，'
      + '再用这个名字登记这次派发；旧执行者和尝试编号都不能冒名，这次没有登记，也没有预占额度'
  }
  return ''
}

/**
 * Record one dispatch of a delivery task.
 *
 * The attempt number is generated here. A retry with the same `requestId` reuses the number it got the
 * first time; a retry with different content is refused instead of silently registering a second time.
 * Only one attempt of one task may be in flight, and a task that already came back takes no new attempt.
 */
function registerAttemptOf({
  tasks, attempts, policy, event, at, module = null, slice = null, writeBoundary = null,
  writerOccupation = null
}) {
  // A delivery the user never authorized is not a delivery this Lead may account dispatches against:
  // the quote is what `slice-start` recorded when the user confirmed the protocol.
  if (textOf(policy?.authorization?.quote) === '') {
    fail('这一片的交付协议还没有用户授权的原话：先由用户确认交付协议，再登记交付尝试')
  }
  const content = registerContentOf(event)
  // The input version is derived from the records this write lands on, never from a parameter: a
  // candidate, the current implementation baseline or - in a design-first step only - the argument
  // input. A record that cannot name one refuses the registration instead of inventing a baseline.
  const input = deliveryInputVersionOf(module, slice, { taskBookSha12: content.taskBookSha12 })
  if (!input.ok) fail(input.problem)
  content.inputVersionDigest = digestOf(input.version)
  if (content.taskId === '') fail('参数 taskId 不能为空：每次登记都要说明它属于哪个交付任务')
  const requestId = textOf(event.requestId)
  if (requestId === '') {
    fail('参数 requestId 不能为空：它是这次登记的重试键，同一个重试键重试会复用原来的尝试编号')
  }
  const recheckProblem = recheckRegistrationProblemOf({ slice, content })
  if (recheckProblem !== '') fail(recheckProblem)
  const requestSha = digestOf(content)
  const remembered = attempts.find((item) => textOf(item?.requestId) === requestId) ?? null
  if (remembered !== null) {
    if (textOf(remembered.requestSha) !== requestSha) {
      fail(`重试键 ${requestId} 已经登记过尝试 ${textOf(remembered.attemptId)}，这次的内容和它不一致；`
        + '要登记新的派发请换一个 requestId')
    }
    return
  }
  // A failed check that raised the policy risk issued a fresh task book for the next dispatch. The old
  // book plus the new policy must not be registered: the live step, policy and exact book fingerprint
  // are checked against the reissue record, a mismatched step/round is refused, and a missing book is
  // refused instead of pre-allocating anything. Only the built-in book channel is gated here; the
  // external dispatch path keeps its own route logic.
  if (content.channel !== EXTERNAL_CHANNEL) {
    const live = reissueRegistrationStepOf({ module, slice, policy })
    if (live !== null) {
      const stepMatches = content.stage === live.stage && content.part === live.part
        && (content.round ?? null) === live.round
      if (!stepMatches) {
        fail(`这次登记的段轮和当前重签步骤对不上（参数 stage=${content.stage || '空'}、`
          + `part=${content.part ?? '空'}、round=${content.round ?? '空'}；当前 stage=${live.stage}、`
          + `part=${live.part}、round=${live.round ?? '空'}）：错段轮的登记会绕开新任务书校验；`
          + '这次没有登记，也没有预占派发额度')
      }
      const wantedPath = textOf(live.reissue.taskBookPath)
      const wantedSha = textOf(live.reissue.taskBookSha12).toLowerCase()
      const givenPath = textOf(content.taskBookPath)
      const givenSha = textOf(content.taskBookSha12).toLowerCase()
      const matches = wantedPath !== '' && wantedSha !== ''
        && pathKey(givenPath) === pathKey(wantedPath) && givenSha === wantedSha
      if (!matches) {
        const fresh = wantedPath === ''
          ? '当前没有可登记的新任务书；先按最新范围与当前政策风险补齐最低指导并用 slice-start 重签新书，再登记这次派发'
          : `旧任务书不能再登记，要用新任务书 ${wantedPath}（指纹 ${wantedSha}）重新登记这次派发`
        fail(`这一片当前有未完成的重签义务：${fresh}；`
          + '这次没有预占派发额度，也没有加额度')
      }
      // The step and the exact book fingerprint matched the live re-sign record server-side. Only
      // then judge the executor role: an omitted role is derived as `tasker`, while an explicit
      // conflicting role is refused before any in-flight, budget or record write. Without this an
      // omitted or different role skipped the trusted-name gate below and still took the reservation.
      // Same-key retries returned above and old frozen records are not migrated.
      const requestedRole = textOf(content.role)
      if (requestedRole !== '' && requestedRole !== 'tasker') {
        fail(`这一片检查失败后重签出的任务书只能由 tasker 执行（参数 role 是「${requestedRole}」）：`
          + '角色和重签任务对不上；这次没有登记，也没有预占派发额度')
      }
      if (requestedRole === '') content.role = 'tasker'
      // The matching controlled re-sign book still lacks its trusted executor name. Refuse before any
      // in-flight or budget check so no allowance can be reserved and no stale prompt can proceed.
      const executorProblem = reissueExecutorNameProblemOf({ slice, content, reissue: live.reissue })
      if (executorProblem !== '') fail(executorProblem)
    }
  }
  const inFlight = attempts
    .filter((attempt) => textOf(attempt?.taskId) === content.taskId
      && ACTIVE_STATUSES.includes(textOf(attempt?.status)))
    .at(-1) ?? null
  if (inFlight !== null) {
    fail(`交付任务 ${content.taskId} 已经有在途尝试 ${textOf(inFlight.attemptId)}；`
      + '先收件或取消它，再登记新的派发，同一个任务同时只能有一个在途尝试')
  }
  const task = taskOf(tasks, content.taskId)
  const usage = budgetUsageOf(attempts)
  const limit = dispatchLimitOf(policy)
  if (usage.used >= limit) {
    fail(`交付尝试的派发额度已经用完（上限 ${limit} 次，已预占或已耗 ${usage.used} 次）；`
      + '要再派发请先请用户加额度或调整政策，不要重复登记')
  }
  if (module === null && Number.isInteger(event.planGeneration) && event.planGeneration > 1) {
    fail('登记时读不到模块版本：这次不给可能和旧计划重号的尝试编号，先核对记录再登记')
  }
  const attemptId = nextAttemptIdOf(attempts, attemptNumberFloorOf(module))
  bindReissueExecutorOf({ slice, attempts, content, attemptId })
  const anchors = registrationAnchorsOf({ slice, attempts, content, module, event })
  const previous = task === null ? null : latestAttemptOf(attempts, content.taskId)
  if (previous !== null && textOf(previous.status) === 'cancelled') {
    previous.status = 'replaced'
    previous.replacedBy = attemptId
    if (previous.endedAt === undefined || previous.endedAt === null) previous.endedAt = at
  }
  const external = content.channel === EXTERNAL_CHANNEL && isPlainObject(event.externalDispatch)
  let externalDispatch = null
  let artifactPath = ''
  if (external) {
    externalDispatch = isPlainObject(event.externalDispatch) ? event.externalDispatch : null
    if (externalDispatch === null || textOf(externalDispatch.dispatchId) === '') {
      fail('外部派发的登记缺少派发身份：先按当前这一步的外部派发重新调用登记')
    }
    const already = attempts.find((item) => textOf(item?.channel) === EXTERNAL_CHANNEL
      && textOf(externalDispatchOf(item)?.dispatchId) === textOf(externalDispatch.dispatchId))
    if (already !== undefined) {
      fail(`这次派发 ${textOf(externalDispatch.dispatchId)} 已经登记为尝试 ${textOf(already.attemptId)}；`
        + '同一个派发只能对应一个尝试，要新的尝试请重新派发')
    }
    artifactPath = externalArtifactPathOf({
      dispatchDir: textOf(event.dispatchDir),
      planGeneration: Number.isInteger(event.planGeneration) ? event.planGeneration : 1,
      attemptId
    })
    if (artifactPath === '') fail('这次外部派发的原件目的地生成不出来：先核对派发目录和计划代次')
  } else {
    artifactPath = attemptArtifactPathOf({
      moduleDir: textOf(event.artifactRoot),
      sliceId: textOf(event.sliceId),
      planGeneration: Number.isInteger(event.planGeneration) ? event.planGeneration : 1,
      attemptId
    })
  }
  attempts.push({
    attemptId,
    // Written by this allocator only: the number is above the module revision it was issued from, so no
    // earlier plan's number can equal it. An older record without the mark may collide with one, and a
    // bare request naming only its number is treated as ambiguous instead of closing it.
    attemptNumberSafe: true,
    taskId: content.taskId,
    requestId,
    requestSha,
    role: content.role,
    stage: content.stage,
    part: content.part,
    round: content.round,
    sliceId: textOf(event.sliceId),
    planGeneration: Number.isInteger(event.planGeneration) ? event.planGeneration : 1,
    artifactPath,
    policyId: textOf(policy.policyId),
    taskBookPath: content.taskBookPath,
    taskBookSha12: content.taskBookSha12,
    taskBookFileSha256: content.taskBookFileSha256,
    taskBookKind: content.taskBookKind,
    inputVersion: input.version,
    // Server-observed causal order at registration: which checks and received attempts already existed
    // and which earlier attempts of this same task the new delivery continues. Never taken from input.
    ...anchors,
    ...(isPlainObject(writeBoundary) ? { writerBoundary: cloneOf(writeBoundary) } : {}),
    // The occupation a cross-module writer gate granted for this registration is its own record: it
    // never becomes part of the recorded write boundary, and a registration without a gate carries none.
    ...(isPlainObject(writerOccupation) ? { writerOccupation: cloneOf(writerOccupation) } : {}),
    session: content.session,
    channel: content.channel,
    ...(external ? { externalDispatch } : {}),
    status: 'reserved',
    startState: 'unknown',
    budget: { reserved: true, spent: false },
    hostStart: null,
    createdAt: at,
    startedAt: null,
    receivedAt: null,
    endedAt: null,
    result: null,
    lateReceipts: []
  })
  const attemptCount = attempts.filter((item) => textOf(item?.taskId) === content.taskId).length
  const record = {
    taskId: content.taskId,
    role: content.role,
    stage: content.stage,
    part: content.part,
    round: content.round,
    status: 'active',
    currentAttemptId: attemptId,
    attemptCount,
    createdAt: textOf(task?.createdAt) || at,
    updatedAt: at
  }
  if (task === null) tasks.push(record)
  else Object.assign(task, record)
}

/**
 * Record what the host answered about the real start of one attempt.
 *
 * Only a start the host ties to a real run of this registration turns the reservation into spend: the
 * run is recorded on the attempt so the same execution can never be credited to a second attempt later,
 * and the start time is the host's observation time rather than the time of this action call. An answer
 * without the run identity, an unreadable answer and a proven "did not start" all leave the reservation
 * in place.
 */
function startAttemptOf({ tasks, attempts, event, at, scope, module = null }) {
  const attempt = attemptOf(attempts, event, scope)
  const status = textOf(attempt.status)
  if (CLOSED_STATUSES.includes(status)) return
  // A receipt already kept as history during a suspension is final for this attempt: no later start
  // answer may re-enable its start eligibility or turn it back into the in-flight attempt.
  if (isPlainObject(attempt.suspendedReceipt)) return
  const proof = startProofOf({
    attempt,
    attempts,
    startState: startStateOf(event),
    run: hostRunOf(event?.hostRun)
  })
  if (proof.released) return
  if (!proof.proven) {
    // A conclusion without the host's run identity is not evidence, and a start already proven once is
    // never downgraded by a later answer that cannot read the host.
    if (status === 'unknown' || status === 'running' || hasTrustedStart(attempt)) return
    // A pre-fix number of a restarted plan may be the same number an older generation used, and a bare
    // "started" answer proves no run of this one. Writing "possibly started" to it would take away the
    // start permit this very record still needs, so the record is left exactly as it is. A trusted,
    // complete run of this number is handled above and keeps working.
    if (legacyNumberAmbiguousOf(attempt, module)) return
    attempt.status = 'unknown'
    attempt.startState = 'unknown'
    return
  }
  const recorded = isPlainObject(attempt.hostStart) ? attempt.hostStart : null
  if (recorded === null) attempt.hostStart = { ...proof.run, at: proof.run.observedAt || '' }
  attempt.status = 'running'
  attempt.startState = 'started'
  attempt.budget = { reserved: false, spent: true }
  if (textOf(attempt.startedAt) === '') attempt.startedAt = proof.run.observedAt || null
  if (textOf(attempt.executionTool) === '' && textOf(event.executionTool) !== '') {
    attempt.executionTool = textOf(event.executionTool)
  }
  touchTaskOf(tasks, textOf(attempt.taskId), { status: 'active', currentAttemptId: textOf(attempt.attemptId) }, at)
}

/** The receipt identity fields one action call carries, or empty fields when it carries none. */
function receiptIdentityOf(event) {
  const raw = isPlainObject(event.receiptIdentity) ? event.receiptIdentity : {}
  return {
    attemptId: textOf(raw.attemptId),
    taskBookSha12: textOf(raw.taskBookSha12).toLowerCase(),
    policyId: textOf(raw.policyId),
    planGeneration: textOf(raw.planGeneration),
    artifactPath: textOf(raw.artifactPath)
  }
}

/**
 * One receipt kept only as history, with the identity that makes it traceable.
 *
 * Two cases write one: a closed attempt (cancelled or replaced) keeps a late receipt as history, and an
 * attempt whose registered input version has moved on since the dispatch keeps it once under the version
 * it was registered for. Neither ever becomes the attempt's result, the current candidate, or a new
 * charge; `reason` says which case it was.
 * @param options - `{ attempt, result, identity, at, supersedesDifferent, reason, recordedInputVersion,
 *   currentInputVersion }`
 * @returns one late-receipt record
 */
function lateReceiptEntryOf({
  attempt, result, identity, at, supersedesDifferent, reason = '',
  recordedInputVersion = '', currentInputVersion = ''
}) {
  return {
    path: result.path,
    sha256: result.sha256,
    sha12: result.sha12,
    at,
    reason: reason !== '' ? reason : textOf(attempt.status),
    attemptId: textOf(attempt.attemptId),
    receiptAttemptId: identity.attemptId,
    taskBookSha12: identity.taskBookSha12,
    policyId: identity.policyId,
    planGeneration: identity.planGeneration,
    ...(recordedInputVersion === '' ? {} : { recordedInputVersion }),
    ...(currentInputVersion === '' ? {} : { currentInputVersion }),
    ...(supersedesDifferent ? { supersedesDifferent: true } : {})
  }
}

/**
 * Why one handed-in result cannot be booked from its bytes alone, or an empty sentence.
 *
 * A file at the registered destination, a matching fingerprint and a trusted start prove which
 * dispatch produced it only when the host's own publish record agrees. The caller prepares that answer
 * before the write; the same judgement is read as one more precondition here, so the pure function can
 * never accept a hand-placed file even if a later edit forgets the caller-side check.
 * @param options - `{ state, result, attempt }`
 * @returns a Chinese sentence, or ''
 */
function artifactProvenanceProblemOf({ state, result, attempt }) {
  const value = textOf(state)
  if (value === 'matched' || value === 'recorded') return ''
  const attemptId = textOf(attempt?.attemptId)
  if (value === 'mismatch') {
    return `宿主记录的发布来源和这次交回的原件对不上（${result.path}、字节 ${result.sha12}）：`
      + `不是尝试 ${attemptId} 这次执行发布的那一份；不收，也不写账`
  }
  return `宿主的可信发布记录里查不到尝试 ${attemptId} 这次运行发布的这份原件（${result.path}）；`
    + '按「待核实」处理：先不收、不交付、不转已耗，等宿主给出可信发布记录后重送原件'
}

/** Refuse a result whose bytes nobody trusted published them. */
function requireArtifactProvenanceOf({ event, result, attempt }) {
  const problem = artifactProvenanceProblemOf({ state: event?.artifactProvenance, result, attempt })
  if (problem !== '') fail(problem)
}

/**
 * The suspension record that holds this attempt, or null.
 *
 * A Slice that is stopping or suspended holds the attempts that existed before the stop
 * (`suspension.held.attemptIds`). A receipt for one of them may only be kept as history: it must not
 * become the current result, settle the allowance, mark the task delivered or move the paused work.
 * @param slice - the live Slice record (with its suspension, when any)
 * @param attempt - one attempt record
 * @returns `{ status, suspensionId }` or null
 */
function suspendedHoldOf(slice, attempt) {
  const record = isPlainObject(slice?.suspension) ? slice.suspension : null
  if (record === null) return null
  const status = textOf(record.status)
  if (status !== 'stopping' && status !== 'suspended') return null
  const held = Array.isArray(record?.held?.attemptIds) ? record.held.attemptIds.map((item) => String(item)) : []
  return held.includes(textOf(attempt?.attemptId)) ? { status, suspensionId: textOf(record.id) } : null
}

/**
 * Receive the verified result of one attempt.
 *
 * The receipt first has to belong to this attempt: the file sits at the destination the registration
 * recorded, an explicit other attempt number is a contradiction, and a receipt that answers another
 * task book version, policy or plan generation is not this attempt's result. Even then the result is
 * taken only when the host tied a real run to this attempt - a file at the right place proves which
 * file came back, not that this dispatch produced it. The same bytes are a no-op before all of that,
 * so a stable received result is never re-judged by an unreadable host. A closed attempt keeps an
 * attributable, expired receipt as history only; nothing here ever becomes its result.
 *
 * The input version this attempt was registered under is judged once more here, against the live
 * records: when the candidate, the implementation baseline or the design-first argument input has moved
 * on - or the registered task book bytes changed - an attributable receipt is kept once as history
 * under the version it was for, never as this delivery's result. The current candidate never moves, no
 * other attempt's reminder is settled and nothing is charged a second time.
 * @param options - `{ tasks, attempts, event, at, scope, module, slice }`; `module` and `slice` are the
 *   live records the write is about to land on
 * @returns `'current'` when this receipt really is the attempt's result, `'history'` when only a history
 *   record was written, `'none'` when the record already held it
 */
function receiveAttemptOf({ tasks, attempts, event, at, scope, module = null, slice = null }) {
  const attempt = attemptOf(attempts, event, scope)
  const result = receivedResultOf(event)
  const identity = receiptIdentityOf(event)
  const status = textOf(attempt.status)
  const closed = status === 'cancelled' || status === 'replaced'
  // The companion is part of the identity of one hand-over. Repeating the same main bytes while naming
  // another design.md is a contradiction, never a quiet replacement of the recorded companion.
  const recordedCompanion = isPlainObject(attempt?.result?.companion) ? attempt.result.companion : null
  const claimedCompanion = isPlainObject(result.companion) ? result.companion : null
  if (recordedCompanion !== null && claimedCompanion !== null) {
    const recordedSha = textOf(recordedCompanion.sha256).toLowerCase() || textOf(recordedCompanion.sha12).toLowerCase()
    const claimedSha = textOf(claimedCompanion.sha256).toLowerCase() || textOf(claimedCompanion.sha12).toLowerCase()
    if (recordedSha !== claimedSha) {
      fail(`尝试 ${textOf(attempt.attemptId)} 已经收下过另一份 design.md（${recordedSha.slice(0, 12)}），`
        + `这次回执说的是 ${claimedSha.slice(0, 12)}：同一号只能有一份配套，换过的正文不会替换它；`
        + '请按已收的那份原件重新交回，或重新登记一次派发')
    }
  }
  // Repeated identical bytes are answered from the records alone: a received result or a recorded late
  // history stays stable even when the host can no longer show the start or the task book is gone.
  if (status === RECEIVED_STATUS && sameResult(attempt.result, result)) return 'none'
  if (Array.isArray(attempt.lateReceipts) && attempt.lateReceipts.some((item) => sameResult(item, result))) {
    return 'none'
  }
  const attribution = receiptAttributionOf({ attempt, receipt: identity, artifactPath: result.path })
  if (!attribution.ok) fail(attribution.problem)
  if (status === RECEIVED_STATUS) {
    fail(`尝试 ${textOf(attempt.attemptId)} 已经交回过另一份结果（${textOf(attempt.result?.path) || '路径没记下'}），`
      + '这次的文件字节不同；一次尝试只收一份正确回执，迟到或换过的另一份不会替换它')
  }
  if (closed) {
    // Only a receipt that is proven to be this attempt's own, now expired, is kept as history.
    requireArtifactProvenanceOf({ event, result, attempt })
    const history = Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts : (attempt.lateReceipts = [])
    history.push(lateReceiptEntryOf({
      attempt,
      result,
      identity,
      at,
      supersedesDifferent: history.length > 0
    }))
    return 'history'
  }
  // An attempt held by a stopping/suspended Slice (or one that already got a receipt kept as history
  // while held) never becomes the current result: the verified receipt is kept as history only. The
  // attempt's status, result, budget and task state stay exactly as they were; the persistent
  // `suspendedReceipt` mark keeps that true after resume, so no later receive can promote it and its
  // old start eligibility is never re-enabled.
  const hold = suspendedHoldOf(slice, attempt)
  const suspendedReceipt = isPlainObject(attempt.suspendedReceipt) ? attempt.suspendedReceipt : null
  if (hold !== null || suspendedReceipt !== null) {
    requireArtifactProvenanceOf({ event, result, attempt })
    const history = Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts : (attempt.lateReceipts = [])
    history.push(lateReceiptEntryOf({
      attempt,
      result,
      identity,
      at,
      supersedesDifferent: history.length > 0,
      reason: hold !== null ? 'suspended' : 'suspended-late'
    }))
    if (suspendedReceipt === null) {
      attempt.suspendedReceipt = {
        at,
        suspensionId: hold.suspensionId,
        suspensionStatus: hold.status,
        attemptStatus: status
      }
    }
    return 'history'
  }
  if (!ACTIVE_STATUSES.includes(status)) {
    fail(`尝试 ${textOf(attempt.attemptId)} 的状态是 ${status || '没写'}，读不出它还能不能收件；先 reconcile 对账`)
  }
  const proof = startProofOf({
    attempt,
    attempts,
    startState: startStateOf(event),
    run: hostRunOf(event?.hostRun)
  })
  if (proof.released) {
    fail(`交付尝试 ${textOf(attempt.attemptId)} 没有可信的启动：宿主证明这次尝试没有启动，`
      + '这份产物不可能是它的；先核对这次派发和产物路径，确认是哪一次之后再重新收件')
  }
  if (!hasTrustedStart(attempt, scope) && !proof.proven) {
    fail(`交付尝试 ${textOf(attempt.attemptId)} 的启动还没有可信凭据：宿主没有给出绑定这一次尝试的运行记录，`
      + '这份回执先不收、不交付、不转已耗，也不写启动时间；等宿主证实这次启动后重送原件再收一次')
  }
  if (proof.proven && (attempt.hostStart === undefined || attempt.hostStart === null)) {
    attempt.hostStart = { ...proof.run, at: proof.run.observedAt || '' }
    if (textOf(attempt.startedAt) === '') attempt.startedAt = proof.run.observedAt || null
  }
  if (proof.proven && textOf(attempt.executionTool) === '' && textOf(event.executionTool) !== '') {
    attempt.executionTool = textOf(event.executionTool)
  }
  requireArtifactProvenanceOf({ event, result, attempt })
  // The registered input version is the one this result has to belong to. The live derivation is taken
  // from the records this same write lands on, so a gate that ran before the lock cannot authorize an
  // input the draft no longer holds.
  const registeredDigest = inputVersionDigestOf(attempt.inputVersion)
  if (registeredDigest !== '') {
    if (module === null || !isPlainObject(slice)) {
      fail(`尝试 ${textOf(attempt.attemptId)} 登记了输入版本，但这次收件读不到它属于哪一版；`
        + '按「待核实」处理：先核对记录，不要先收下这份结果')
    }
    const live = deliveryInputVersionOf(module, slice, { taskBookSha12: textOf(attempt.taskBookSha12) })
    if (!live.ok) {
      fail(`尝试 ${textOf(attempt.attemptId)} 的输入版本对不上当前的记录：${live.problem}；`
        + '按「待核实」处理：先核对记录，不要先收下这份结果')
    }
    const liveDigest = inputVersionDigestOf(live.version)
    if (liveDigest !== '' && liveDigest !== registeredDigest) {
      const history = Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts : (attempt.lateReceipts = [])
      history.push(lateReceiptEntryOf({
        attempt,
        result,
        identity,
        at,
        supersedesDifferent: history.length > 0,
        reason: 'input-version-changed',
        recordedInputVersion: inputVersionTextOf(attempt.inputVersion),
        currentInputVersion: inputVersionTextOf(live.version)
      }))
      return 'history'
    }
  }
  // The registered task book bytes are the other half of the same input. A book edited after the
  // dispatch is not the version this result was asked for, so it is kept as history just like a moved
  // input version instead of becoming this delivery's result.
  if (event?.taskBookChanged === true) {
    const history = Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts : (attempt.lateReceipts = [])
    history.push(lateReceiptEntryOf({
      attempt,
      result,
      identity,
      at,
      supersedesDifferent: history.length > 0,
      reason: 'task-book-changed',
      recordedInputVersion: inputVersionTextOf(attempt.inputVersion)
    }))
    return 'history'
  }
  attempt.status = RECEIVED_STATUS
  attempt.result = {
    path: result.path,
    sha256: result.sha256,
    sha12: result.sha12,
    ...(isPlainObject(result.companion) ? { companion: result.companion } : {}),
    at
  }
  attempt.receivedAt = at
  attempt.endedAt = at
  // A trusted start or a verified receipt both prove the dispatch really happened, so the reservation
  // is settled as spend; the receipt time is still not a start time and is never written as one.
  attempt.budget = { reserved: false, spent: true }
  attempt.startState = 'started'
  // The compliant route verdict is written together with the accepted result; a receipt that never
  // passed the actual-run route check cannot reach this branch.
  if (isPlainObject(event?.routeCompliance)) {
    const verdict = event.routeCompliance
    attempt.executorRef = textOf(verdict.executorRef)
    attempt.executorIdentity = isPlainObject(verdict.executorIdentity) ? cloneOf(verdict.executorIdentity) : null
    attempt.executorRun = isPlainObject(verdict.executorRun) ? cloneOf(verdict.executorRun) : null
    attempt.runRef = textOf(verdict.runRef)
    attempt.actualRoute = isPlainObject(verdict.actualRoute) ? cloneOf(verdict.actualRoute) : null
    attempt.actualEffort = verdict.actualEffort === null ? null : textOf(verdict.actualEffort)
    attempt.routeCheckedAt = textOf(verdict.checkedAt)
  }
  touchTaskOf(tasks, textOf(attempt.taskId), { status: 'delivered', currentAttemptId: null }, at)
  return 'current'
}

/**
 * Settle an attempt that is already closed but still holds a reservation.
 *
 * A cancel that could not read the host left the dispatch reserved, and that reservation is released
 * only when a later host answer proves this attempt never started; a start it can prove with the host
 * run identity is recorded as spend. The record only ever moves to a more certain state: an attempt
 * already spent is never refunded, and one already released is never judged a second time. A bare
 * "started" sentence proves nothing here either, so it cannot turn a reservation into spend.
 * @param options - `{ attempt, attempts, event, at }`; `event` carries the host's `startState` and run
 */
function settleClosedAttemptOf({ attempt, attempts, event, at }) {
  if (attempt.budget?.spent === true) return
  if (attempt.budget?.reserved !== true) return
  if (textOf(attempt.endReason) === 'not-started') return
  // Closed by a suspension stop: its allowance stays exactly as it was recorded when the stop was
  // proven (spent or still reserved), settled nowhere and never recomputed by a later cancel answer.
  if (textOf(attempt.endReason) === 'suspended-stop') return
  const proof = startProofOf({
    attempt,
    attempts,
    startState: startStateOf(event),
    run: hostRunOf(event?.hostRun)
  })
  if (proof.released) {
    attempt.startState = 'not-started'
    attempt.budget = { reserved: false, spent: false }
    attempt.endReason = 'not-started'
    attempt.releasedAt = at
    return
  }
  if (!proof.proven) return
  if (attempt.hostStart === undefined || attempt.hostStart === null) {
    attempt.hostStart = { ...proof.run, at: proof.run.observedAt || '' }
    if (textOf(attempt.startedAt) === '') attempt.startedAt = proof.run.observedAt || null
  }
  attempt.startState = 'started'
  attempt.budget = { reserved: false, spent: true }
  attempt.endReason = 'started'
}

/**
 * Close one attempt.
 *
 * A proven "did not start" releases the reservation; a started attempt keeps its spend and is never
 * refunded; an unreadable answer closes the attempt but keeps the reservation.
 */
function cancelAttemptOf({ tasks, attempts, event, at, scope }) {
  const attempt = attemptOf(attempts, event, scope)
  const status = textOf(attempt.status)
  if (status === RECEIVED_STATUS) {
    fail(`尝试 ${textOf(attempt.attemptId)} 已经交回结果，不能再取消；要退回请按交付流程处理`)
  }
  if (status === 'cancelled' || status === 'replaced') {
    settleClosedAttemptOf({ attempt, attempts, event, at })
    return
  }
  if (!ACTIVE_STATUSES.includes(status)) {
    fail(`尝试 ${textOf(attempt.attemptId)} 的状态是 ${status || '没写'}，读不出怎么取消；先 reconcile 对账`)
  }
  const proof = startProofOf({
    attempt,
    attempts,
    startState: startStateOf(event),
    run: hostRunOf(event?.hostRun)
  })
  const spentAlready = attempt.budget?.spent === true
  if (proof.proven) {
    if (attempt.hostStart === undefined || attempt.hostStart === null) {
      attempt.hostStart = { ...proof.run, at: proof.run.observedAt || '' }
      if (textOf(attempt.startedAt) === '') attempt.startedAt = proof.run.observedAt || null
    }
    attempt.startState = 'started'
    attempt.budget = { reserved: false, spent: true }
    attempt.endReason = 'started'
  } else if (proof.released) {
    // A start already proven, or an allowance already spent, is never refunded by a later answer that
    // claims the attempt did not start; the two records disagree and the money stays where it is.
    attempt.startState = spentAlready ? 'started' : 'not-started'
    attempt.budget = { reserved: false, spent: spentAlready }
    attempt.endReason = spentAlready ? 'started' : 'not-started'
  } else {
    // A start that was already proven keeps its record: a cancellation that cannot read the host any
    // more does not turn it back into an unknown one.
    const provenStarted = textOf(attempt.startState) === 'started' || spentAlready
    attempt.startState = provenStarted ? 'started' : 'unknown'
    attempt.budget = { reserved: !spentAlready, spent: spentAlready }
    attempt.endReason = provenStarted ? 'started' : 'start-unknown'
  }
  attempt.status = 'cancelled'
  attempt.endedAt = at
  touchTaskOf(tasks, textOf(attempt.taskId), { status: 'open', currentAttemptId: null }, at)
}

/**
 * The budget an attempt record must carry, derived from its status when the record lost it.
 *
 * A record whose flags are missing is not proof that a dispatch was released: an unexplained record
 * keeps counting as a reservation, so a damaged record can never invent spendable allowance. A start or
 * a receipt that is already proven counts as spend, because spending more cannot be undone by a guess.
 * @param attempt - one attempt record
 * @returns `{ reserved, spent }`
 */
function normalizedBudgetOf(attempt) {
  const budget = attempt?.budget
  if (isPlainObject(budget) && typeof budget.reserved === 'boolean' && typeof budget.spent === 'boolean') {
    return budget
  }
  const status = textOf(attempt?.status)
  if (status === RECEIVED_STATUS || status === 'running' || hasTrustedStart(attempt)) {
    return { reserved: false, spent: true }
  }
  return { reserved: true, spent: false }
}

/**
 * Rebuild the task pointers and the accounting fields from the attempt records themselves.
 *
 * This is what a session reads after a crash: the attempts are the source of truth, and a task pointer
 * or a lost budget flag is repaired here instead of being trusted. Nothing is released: an attempt whose
 * start could not be read keeps its reservation, because "not found" never means "never started".
 */
function reconcileAttemptOf({ tasks, attempts, at }) {
  for (const task of tasks) {
    const taskId = textOf(task?.taskId)
    if (taskId === '') continue
    const own = attempts.filter((attempt) => textOf(attempt?.taskId) === taskId)
    const active = own.filter((attempt) => ACTIVE_STATUSES.includes(textOf(attempt?.status))).at(-1) ?? null
    const delivered = own.some((attempt) => textOf(attempt?.status) === RECEIVED_STATUS)
    const expectedStatus = active !== null ? 'active' : (delivered ? 'delivered' : 'open')
    const expectedId = active === null ? null : textOf(active.attemptId)
    const currentId = textOf(task.currentAttemptId)
    const taskChanged = currentId !== textOf(expectedId) || textOf(task.status) !== expectedStatus
      || task.attemptCount !== own.length
    if (!taskChanged) continue
    task.currentAttemptId = expectedId
    task.status = expectedStatus
    task.attemptCount = own.length
    if (at !== '') task.updatedAt = at
  }
  for (const attempt of attempts) {
    const budget = normalizedBudgetOf(attempt)
    if (attempt.budget === budget) continue
    attempt.budget = budget
    // Keep the fact that this figure was rebuilt, so the view can say the record was incomplete
    // instead of presenting a conservative reservation as if it had been written that way.
    attempt.budgetRepaired = true
  }
}

/** One attempt as a caller reads it; the stored record is the source, this is only a view. */
function attemptSummaryOf(attempt) {
  if (!isPlainObject(attempt)) return null
  const budget = normalizedBudgetOf(attempt)
  const externalDispatch = externalDispatchOf(attempt)
  const externalRun = externalRunOf(attempt)
  const externalPublish = externalPublishOf(attempt)
  return {
    attemptId: textOf(attempt.attemptId),
    taskId: textOf(attempt.taskId),
    requestId: textOf(attempt.requestId),
    role: textOf(attempt.role),
    stage: textOf(attempt.stage),
    part: attempt.part ?? null,
    round: Number.isInteger(attempt.round) ? attempt.round : null,
    sliceId: textOf(attempt.sliceId),
    planGeneration: Number.isInteger(attempt.planGeneration) ? attempt.planGeneration : null,
    artifactPath: textOf(attempt.artifactPath),
    policyId: textOf(attempt.policyId),
    taskBookPath: textOf(attempt.taskBookPath),
    taskBookSha12: textOf(attempt.taskBookSha12),
    taskBookFileSha256: textOf(attempt.taskBookFileSha256),
    taskBookKind: textOf(attempt.taskBookKind),
    inputVersion: isPlainObject(attempt.inputVersion) ? attempt.inputVersion : null,
    inputVersionText: inputVersionTextOf(attempt.inputVersion),
    inputVersionDigest: inputVersionDigestOf(attempt.inputVersion),
    session: textOf(attempt.session),
    channel: textOf(attempt.channel),
    dispatchId: textOf(externalDispatch?.dispatchId),
    externalJobId: textOf(externalRun?.jobId),
    externalStartedAt: textOf(externalRun?.startedAt),
    externalEndedAt: textOf(externalRun?.endedAt),
    externalStatus: textOf(externalRun?.status),
    externalPublished: externalPublish !== null,
    status: textOf(attempt.status),
    startState: textOf(attempt.startState) || 'unknown',
    hostRunId: textOf(attempt.hostStart?.runId),
    executorRef: textOf(attempt.executorRef),
    executorIdentity: isPlainObject(attempt.executorIdentity) ? cloneOf(attempt.executorIdentity) : null,
    executorRun: isPlainObject(attempt.executorRun) ? cloneOf(attempt.executorRun) : null,
    runRef: textOf(attempt.runRef),
    actualRoute: isPlainObject(attempt.actualRoute) ? cloneOf(attempt.actualRoute) : null,
    actualEffort: attempt.actualEffort === null
      ? null
      : (typeof attempt.actualEffort === 'string' ? textOf(attempt.actualEffort) : null),
    routeSelection: isPlainObject(attempt.routeSelection) ? cloneOf(attempt.routeSelection) : null,
    routeNoncompliance: isPlainObject(attempt.routeNoncompliance)
      ? { at: textOf(attempt.routeNoncompliance.at), problem: textOf(attempt.routeNoncompliance.problem) }
      : null,
    endReason: textOf(attempt.endReason),
    replacedBy: textOf(attempt.replacedBy),
    budgetRepaired: attempt.budgetRepaired === true,
    reserved: budget.reserved,
    spent: budget.spent,
    createdAt: textOf(attempt.createdAt),
    startedAt: textOf(attempt.startedAt),
    receivedAt: textOf(attempt.receivedAt),
    endedAt: textOf(attempt.endedAt),
    releasedAt: textOf(attempt.releasedAt),
    result: isPlainObject(attempt.result)
      ? { path: textOf(attempt.result.path), sha12: textOf(attempt.result.sha12), at: textOf(attempt.result.at) }
      : null,
    lateReceipts: Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts.length : 0,
    lateReceiptReason: Array.isArray(attempt.lateReceipts) && attempt.lateReceipts.length > 0
      ? textOf(attempt.lateReceipts[attempt.lateReceipts.length - 1]?.reason)
      : '',
    suspendedReceipt: isPlainObject(attempt.suspendedReceipt)
      ? {
        at: textOf(attempt.suspendedReceipt.at),
        suspensionId: textOf(attempt.suspendedReceipt.suspensionId),
        attemptStatus: textOf(attempt.suspendedReceipt.attemptStatus)
      }
      : null,
    suspendedStop: isPlainObject(attempt.suspendedStop)
      ? {
        at: textOf(attempt.suspendedStop.at),
        suspensionId: textOf(attempt.suspendedStop.suspensionId),
        previousStatus: textOf(attempt.suspendedStop.previousStatus)
      }
      : null
  }
}

/** One task as a caller reads it. */
function taskSummaryOf(task) {
  if (!isPlainObject(task)) return null
  return {
    taskId: textOf(task.taskId),
    role: textOf(task.role),
    stage: textOf(task.stage),
    part: task.part ?? null,
    round: Number.isInteger(task.round) ? task.round : null,
    status: textOf(task.status),
    currentAttemptId: textOf(task.currentAttemptId) || null,
    attemptCount: Number.isInteger(task.attemptCount) ? task.attemptCount : 0,
    createdAt: textOf(task.createdAt),
    updatedAt: textOf(task.updatedAt)
  }
}

/**
 * Rebuild what the written records say about one Slice, without changing anything.
 *
 * Without an attempt number this is the whole-Slice view; with one, the view also names that attempt.
 * A missing attempt is reported as `known: false` with a warning: not finding a record does not prove
 * the dispatch never started, so the caller has to check the host and the work tree first.
 * @param slice - one Slice record of the module document
 * @param attemptId - the attempt to look at, or null for the whole Slice
 * @returns `{ sliceId, attemptId, known, attempt, activeAttemptId, tasks, attempts, budget, notes }`
 */
export function attemptViewOf(slice, attemptId = null) {
  const { tasks, attempts } = attemptListsOf(slice)
  const wanted = textOf(attemptId)
  const found = wanted === '' ? null : (attempts.find((item) => textOf(item?.attemptId) === wanted) ?? null)
  const usage = budgetUsageOf(attempts)
  const limit = dispatchLimitOf(policyOf(slice))
  const active = attempts.filter((attempt) => ACTIVE_STATUSES.includes(textOf(attempt?.status)))
  const notes = []
  if (wanted !== '' && found === null) {
    notes.push(`记录里查不到尝试 ${wanted}：查不到不等于它没有启动过，先核对宿主和现场，`
      + '不要据此重复派发或释放预占')
  }
  for (const attempt of attempts) {
    if (textOf(attempt?.status) !== 'cancelled') continue
    if (attempt?.budget?.reserved !== true) continue
    notes.push(`尝试 ${textOf(attempt.attemptId)} 取消时没能证实没有启动，预占没有释放，额度仍算占用`)
  }
  for (const attempt of attempts) {
    if (attempt?.budgetRepaired !== true) continue
    notes.push(`尝试 ${textOf(attempt?.attemptId)} 的额度字段残缺，按预占保留处理（不据此放出额度）；`
      + '需要处理时先核对 module.json 和宿主记录')
  }
  // The controlled adapter reserves one start before the original tool. A permit without any verified
  // run is exactly the `unknown` case: the dispatch was handed over, so it may have started, and the
  // reservation stays until the host evidence appears. Saying it out loud keeps reconcile from looking
  // like nothing happened.
  for (const attempt of attempts) {
    if (!isPlainObject(attempt?.startPermit)) continue
    if (isPlainObject(attempt?.verifiedRun) || hasTrustedStart(attempt)) continue
    notes.push(`尝试 ${textOf(attempt?.attemptId)} 的受控启动资格已经用过，但没有可核实的启动证据；`
      + '预占保留，先核对宿主和现场，不要重复派发')
  }
  return {
    sliceId: textOf(slice?.id),
    attemptId: wanted === '' ? null : wanted,
    known: wanted === '' || found !== null,
    attempt: found === null ? null : attemptSummaryOf(found),
    activeAttemptId: active.length > 0 ? textOf(active[active.length - 1]?.attemptId) : null,
    tasks: tasks.map(taskSummaryOf).filter((item) => item !== null),
    attempts: attempts.map(attemptSummaryOf).filter((item) => item !== null),
    budget: {
      limit,
      reserved: usage.reserved,
      spent: usage.spent,
      used: usage.used,
      left: Math.max(0, limit - usage.used)
    },
    notes
  }
}

/**
 * Whether the tool context was built by the trusted composition that really installs the controlled
 * channel.
 *
 * Only that composition hands in both host seams at once: the one that answers whether an attempt really
 * started and the one that answers whether the host published the original. The older isolated test seam
 * (`deliveryPilot` alone) records the protocol on a Slice but cannot verify a start or a publication, so
 * it keeps its old, non-controlled semantics and is not judged by the controlled rules below.
 * @param context - the action context the tool context was built with
 * @returns true when the formal controlled channel is installed
 */
export function formalDeliveryOn(context) {
  return typeof context?.deliveryAttemptStart === 'function'
    && typeof context?.deliveryArtifactProvenance === 'function'
}

/**
 * Why this tool instance may not open a new dispatch of a Slice that already selected the formal
 * built-in channel, or '' when it may.
 *
 * The selection is persistent, so losing the host adapter must never turn into the old book, the old
 * fixed result path or a plain direct dispatch: a new dispatch is refused before the task book, the
 * answer or any record is produced.
 * @param slice - the live Slice record
 * @param context - the action context
 * @returns a Chinese sentence, or ''
 */
export function builtinDispatchProblemOf(slice, context) {
  const formal = isFormalBuiltinSlice(slice)
  const fixed = formal || deliveryChannelFixedOf(slice)
  if (!fixed) return ''
  if (formalDeliveryOn(context)) return ''
  if (formal) {
    const selection = slice?.deliveryV2?.formalBuiltin
    const source = isPlainObject(selection) && textOf(selection.source) !== '' ? `（${textOf(selection.source)}）` : ''
    return `这一片已经按正式内置受控方式开工${source}，但当前工具实例没有安装交付适配：`
      + '不能再发旧任务书、旧三行消息或直接派发；先由受信组合重新装好适配再调用，这次没有产生任务书、指引或记录变更'
  }
  // An external registration only happens on the delivery protocol, so this Slice already fixed the new
  // channel even though the built-in marker is absent. The next built-in step is a formal dispatch of
  // that protocol: without the adapter the old book would be an unaccounted dispatch on the wrong
  // channel, so the call stops instead of falling back.
  return '这一片已经走新交付协议（外部通道登记过尝试），这次要内置受控执行，'
    + '但当前工具实例没有安装交付适配：不能再发旧任务书、旧三行消息或直接派发，也不按旧的每次派发计数；'
    + '先由受信组合重新装好适配再调用，这次没有产生任务书、指引或记录变更'
}

/**
 * Why this tool instance may not write business state from an already-received original, or '' when it
 * may.
 *
 * A received original is a persistent record, so interpreting it needs no volatile publication
 * credential. It still needs the real caller and the current project authorization: an instance that
 * cannot check them may show the state and the received facts, but must not write the business state.
 * The installed adapter is not a standing permission either: the current grant is asked again here, so a
 * grant taken back after the dispatch or the receipt stops the business write exactly like a missing
 * adapter does.
 * @param options - `{ moduleDir, module, slice, context }`
 * @returns a Chinese sentence, or ''
 */
export async function controlledBusinessProblemOf({ moduleDir = '', module = null, slice = null, context = {} } = {}) {
  if (!isFormalBuiltinSlice(slice)) return ''
  const grant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
  if (grant.problem === '') return ''
  return `这一片已经按正式内置受控方式开工过，但${grant.problem}；`
    + '不能把已收原件写成业务状态，只读状态和已收事实可以，先停下说明，不要按旧任务书或旧默认结果路径继续'
}

/**
 * The real caller and the current project authorization one V2 business write may use, or the reason it
 * may not.
 *
 * Both channels of the delivery protocol are judged: an external round that really ran on the protocol
 * writes business state exactly like a built-in one, and a received file is not a permission on either.
 * Only a Slice without the protocol record is left alone, so old behaviour stays old. The judgement is
 * the existing synchronous project-authorization seam, asked with the live module and Slice - no new
 * permission service and no side effect.
 * @param options - `{ moduleDir, module, slice, context }`
 * @returns `{ problem, grant, gate }`; `grant` is the caller/root pair a later write-boundary check
 *   reuses, and `gate` is the local synchronous write gate built on it (null for an old Slice)
 */
export async function deliveryBusinessGrantOf({ moduleDir = '', module = null, slice = null, context = {} } = {}) {
  if (!isTeamDelivery(slice)) return { problem: '', grant: null, gate: null }
  const caller = await leadCallerOf(context)
  if (caller.problem !== null) {
    return { problem: `当前工具实例核不了这次调用的实际调用者（${caller.problem}）`, grant: null, gate: null }
  }
  const grant = { caller: caller.caller, root: caller.root }
  const problem = deliveryBusinessWriteProblemOf({ moduleDir, module, slice, context, grant })
  if (problem !== '') return { problem, grant: null, gate: null }
  return {
    problem: '',
    grant,
    gate: businessGateOf({ moduleDir, context, grant, sliceId: slice?.id })
  }
}

/**
 * Why the draft a business write is about to publish may not carry that write, or '' when it may.
 *
 * The entry check and this one ask the very same seam: a grant taken back between reading the state and
 * publishing it stops the write instead of letting an already-authorized entrance finish it. The record
 * handed in is the one judged, so the answer comes from that consistent version rather than another read.
 * @param options - `{ moduleDir, module, slice, context, grant }`
 * @returns a Chinese sentence, or ''
 */
export function deliveryBusinessWriteProblemOf({ moduleDir = '', module = null, slice = null, context = {}, grant = null } = {}) {
  if (!isTeamDelivery(slice)) return ''
  if (!isPlainObject(grant)) return '当前工具实例没有记下这次调用的调用者与授权，不能把已收原件写成业务状态'
  const scope = { sliceId: textOf(slice?.id), planGeneration: generationOf(module) }
  const state = authorizeWith(context, authorizationFactsOf({ call: { moduleDir }, module, slice, scope, grant }))
  if (state !== 'authorized') {
    return `当前工具实例没法核对这次调用的项目授权（${authorizationProblemOf(state)}），不能把已收原件写成业务状态`
  }
  // A design confirmation and an acceptance carry their own human confirmation: this write only lands
  // while that exact kind is still held for this caller and for the version of the record being written.
  const ownKind = textOf(context?.ownConfirmationKind)
  const ownJudge = context?.deliveryOwnConfirmation
  if (ownKind !== '' && typeof ownJudge === 'function') {
    let own = 'unknown'
    try {
      own = ownJudge({
        kind: ownKind,
        caller: grant.caller,
        root: grant.root,
        moduleDir,
        module,
        planGeneration: scope.planGeneration,
        sliceId: scope.sliceId,
        revision: Number.isSafeInteger(module?.revision) ? module.revision : null
      })
    } catch {
      own = 'unknown'
    }
    if (own !== 'authorized') {
      return `当前工具实例没法核对这次写入的${ownKind === 'acceptance' ? '验收' : '设计'}确认`
        + `（${own === 'unauthorized' ? '这份确认已经不在，或不属于这一版' : '状态未知'}），不能把这次写入落账`
    }
  }
  return ''
}

/**
 * The local gate one action passes to every V2 business write it may reach from a received original.
 *
 * The entrance already asked the boundary and captured the real caller/root grant. A received original
 * is not a permission and a grant is not a lifetime permission: every write this gate is attached to
 * asks the same synchronous boundary again with the locked source record the write started from. The
 * controlled Slice is taken from that source record by id, never from a candidate that may have
 * replaced the Slice list (Auto->C) and never from a fresh live read: a missing source Slice is a
 * refusal, not a fallback. `optionsOf` composes the two checks into `updateModule`'s existing hooks -
 * before any async preparation inside the lock, and again in the last synchronous interval immediately
 * before the state replacement (including every retry). Nothing here awaits or writes.
 * @param options - `{ moduleDir, context, grant, sliceId }`
 * @returns the gate object
 */
function businessGateOf({ moduleDir = '', context = {}, grant = null, sliceId = '' } = {}) {
  const wanted = textOf(sliceId)
  const problemOf = (source) => {
    const controlled = isPlainObject(source) && Array.isArray(source.slices)
      ? (source.slices.find((item) => textOf(item?.id) === wanted) ?? null)
      : null
    if (controlled === null || !isTeamDelivery(controlled)) {
      return `当前工具实例在锁内的源记录里找不到受控片 ${wanted || '（未提供编号）'} 的交付记录，`
        + '没法核对这次调用的项目授权，不能把已收原件写成业务状态'
    }
    return deliveryBusinessWriteProblemOf({
      moduleDir, module: source, slice: controlled, context, grant
    })
  }
  const assertOf = (source) => {
    const problem = problemOf(source)
    if (problem !== '') {
      const error = new Error(`${PREFIX}${problem}`)
      error.code = 'ERR_DELIVERY_BUSINESS_GATE'
      throw error
    }
  }
  return {
    sliceId: wanted,
    assertOf,
    /**
     * The `updateModule` options this gate contributes, with the caller's own hooks preserved.
     * @param hooks - `{ beforeCommit, select }`; both run only after the gate's own check passed
     * @returns options for `updateModule`
     */
    optionsOf({ beforeCommit = null, select = null } = {}) {
      return {
        ...(typeof beforeCommit === 'function' ? {
          beforeCommit: async (draft, { original } = {}) => {
            assertOf(original)
            await beforeCommit(draft, { original })
          }
        } : {}),
        select: (selection = {}) => {
          assertOf(selection?.original ?? null)
          return typeof select === 'function' ? select(selection) : 0
        }
      }
    }
  }
}

/** The three roles a formal dispatch can belong to. */
const DISPATCH_ROLE_TEXT = Object.freeze({
  tasker: 'Tasker',
  reviewer: 'Reviewer',
  designer: 'Designer'
})

/** One sentence that names the step a registration or a receipt belongs to. */
function stepTextOf({ role, stage, part = null, round = null }) {
  const label = (DISPATCH_ROLE_TEXT[textOf(role)] ?? textOf(role)) || '子智能体'
  const where = textOf(stage) || '这一步'
  const partText = textOf(part) === '' ? '' : `，第 ${textOf(part)} 段`
  const roundText = Number.isInteger(round) ? `，第 ${round} 轮` : ''
  return `${label} 的「${where}」派发${partText}${roundText}`
}

/** Whether one stored attempt answers exactly the step a caller asks about. */
function attemptAnswersStepOf(attempt, { role, stage, part = null, round = null }) {
  if (textOf(attempt?.role) !== textOf(role)) return false
  if (textOf(attempt?.stage) !== textOf(stage)) return false
  if (textOf(attempt?.part) !== textOf(part)) return false
  const recordedRound = Number.isInteger(attempt?.round) ? attempt.round : null
  const wantedRound = Number.isInteger(round) ? round : null
  return recordedRound === wantedRound
}

/** Statuses that close an attempt: its receipt is history, never the step's current delivery. */
const CLOSED_ATTEMPT_STATUSES = Object.freeze(['cancelled', 'replaced'])

/** Whether one attempt may still answer the current work of its step. */
function attemptIsOpen(attempt) {
  return isPlainObject(attempt) && !CLOSED_ATTEMPT_STATUSES.includes(textOf(attempt.status))
}

/**
 * The attempts that answer one business step, restricted to this Slice, this plan generation and the
 * built-in channel.
 *
 * Attempt numbers restart with every Slice and every plan, so a same-numbered record of another Slice or
 * generation is not evidence here. An external attempt answers for the external channel only and never
 * becomes a built-in delivery; a record without a channel is read as built-in, which is how the records
 * written before the channel field existed stay readable.
 * @param slice - one Slice record
 * @param step - `{ role, stage, part, round }` the business step asks about
 * @param options - `{ generation }` the plan generation of the live module, or null
 * @returns the matching attempt records, in stored order
 */
function stepAttemptsOf(slice, step = {}, { generation = null } = {}) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const sliceId = textOf(slice?.id)
  return attempts.filter((attempt) => {
    if (!isPlainObject(attempt)) return false
    if (sliceId !== '' && textOf(attempt.sliceId) !== '' && textOf(attempt.sliceId) !== sliceId) return false
    if (generation !== null && Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== generation) {
      return false
    }
    if (textOf(attempt.channel) === EXTERNAL_CHANNEL) return false
    return attemptAnswersStepOf(attempt, step)
  })
}

/** One concise sentence naming the attempts a caller could have meant, without picking one. */
function ambiguousAttemptsProblemOf(described, attempts) {
  const list = attempts
    .map((attempt) => `${textOf(attempt.attemptId)}（任务 ${textOf(attempt.taskId) || '没写'}）`)
    .join('、')
  return `${described}有多个尝试（${list}）：没有给出能唯一确定这次该解释哪一份的身份；`
    + '请按这次派发的原件路径、回执或任务书版本再调用，记录没有改动'
}

/** The sentence for an attempt whose step already ended: its old original cannot be revived. */
function endedAttemptProblemOf(described, attempt) {
  const status = textOf(attempt?.status) || '没写'
  return `${described}对应的尝试 ${textOf(attempt?.attemptId)} 已经结束（${status}）：`
    + '被替换或取消的旧号不能再被一条路径复活，也不能当这一期的交付；先按当前派发的尝试重交'
}

/** The registered destinations of a step, as one sentence for a caller that named something else. */
function registeredDestinationsTextOf(attempts) {
  if (attempts.length === 0) return '这一步还没有登记的尝试'
  return attempts
    .map((attempt) => `${textOf(attempt.attemptId)}：${textOf(attempt.artifactPath) || '没有登记目的地'}`)
    .join('；')
}

/** The distinct path keys among the explicit paths one business entry already carries. */
function distinctPathKeysOf(paths) {
  const keys = []
  for (const raw of Array.isArray(paths) ? paths : []) {
    const value = textOf(raw)
    if (value === '') continue
    const key = pathKey(value)
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

/**
 * The original a formal business step may interpret: the file one received attempt of exactly this step
 * took back, or a sentence that says why the step cannot go on yet.
 *
 * The attempt is located by the identity the business entry already carries, never by "the last record":
 * the explicit attempt number, the explicit path (every alias must name the same file), the full digest
 * of the bytes, or the server's current task book path and fingerprint. Only when one of those selects
 * exactly one current attempt is that attempt read. Attempts registered against another issuance's task
 * book path or fingerprint are refused even when their short fingerprints collide: an old receipt or
 * old path never advances the current dispatch. Two legal tasks of the same current book stay separate:
 * a path that names the received one selects it, and no explicit identity at all is reported as an
 * ambiguity instead of guessing the newest. Closed attempts are not revived by naming their old path.
 * When the caller marks the current task book as required and its file is missing or corrupted, an
 * attempt registered with a book is refused rather than judged without a book; a normal no-book attempt
 * keeps working, as do old slices that never call this entry.
 *
 * The input version is judged again from the live module, so a receipt taken under a version that has
 * moved on can never be interpreted as the current delivery.
 * @param options - `{ module, slice, role, stage, part, round, attemptId, resultPath, resultPaths, sha256,
 *   taskBookSha12, taskBookPath, requireTaskBookSha12 }`; every identity field is optional, and the path
 *   and required flag come from the server's current dispatch record, never from the caller's artifact
 * @returns `{ attempt, path, problem }`; `problem` is a Chinese sentence or ''
 */
export function receivedOriginalOf({
  module = null, slice = null, role = '', stage = '', part = null, round = null,
  attemptId = '', resultPath = '', resultPaths = [], sha256 = '', taskBookSha12 = '',
  taskBookPath = '', requireTaskBookSha12 = false
} = {}) {
  const step = { role, stage, part, round }
  const described = stepTextOf(step)
  const paths = distinctPathKeysOf([resultPath, ...(Array.isArray(resultPaths) ? resultPaths : [])])
  if (paths.length > 1) {
    return {
      attempt: null,
      path: '',
      problem: `这次交来的路径或回执指向不同的文件（${paths.length} 个）：这次交付只认一份原件，`
        + '先核对这次派发的原件目的地后再调用，记录没有改动'
    }
  }
  const generation = module === null
    ? null
    : (Number.isInteger(module.planGeneration) ? module.planGeneration : 1)
  const own = stepAttemptsOf(slice, step, { generation })
  const open = own.filter(attemptIsOpen)
  const closed = own.filter((attempt) => !attemptIsOpen(attempt))
  const wantedBook = textOf(taskBookSha12).toLowerCase()
  const wantedPath = textOf(taskBookPath)
  const wantedPathKey = wantedPath === '' ? '' : pathKey(wantedPath)
  const bookOf = (item) => textOf(item?.taskBookSha12).toLowerCase()
  const pathOf = (item) => textOf(item?.taskBookPath)
  const currentEligible = (item) => {
    const registeredPath = pathOf(item)
    if (wantedPathKey !== '' && registeredPath !== '' && pathKey(registeredPath) !== wantedPathKey) return false
    const registeredBook = bookOf(item)
    if (wantedBook !== '') return registeredBook === '' || registeredBook === wantedBook
    if (requireTaskBookSha12 === true) return registeredBook === ''
    return true
  }
  const bookProblemOf = (item) => {
    const registeredPath = pathOf(item)
    const registeredBook = bookOf(item)
    return `${described}的尝试 ${textOf(item?.attemptId)} 是按任务书 ${registeredPath || '（没记路径）'}`
      + `${registeredBook === '' ? '' : `（指纹 ${registeredBook}）`} 派发的，`
      + `这一步当前使用的是 ${wantedPath || '（没记路径）'}${wantedBook === '' ? '' : `（指纹 ${wantedBook}）`}：`
      + '旧签发或另一版任务书的原件不能顶替当前派发，先按现在这一轮的原件重交，记录没有改动'
  }
  const missingBookProblem = () => `这一步当前的任务书读不到，或者末尾的指纹块已经损坏`
    + `（${wantedPath || '没有任务书路径'}）：定不出这次交付对应当前哪一版任务书，`
    + '不能拿旧原件继续；先恢复当前任务书再调用，记录没有改动'
  let attempt = null
  if (textOf(attemptId) !== '') {
    attempt = own.find((item) => textOf(item.attemptId) === textOf(attemptId)) ?? null
    if (attempt === null) {
      return {
        attempt: null,
        path: '',
        problem: `记录里查不到${described}的尝试 ${textOf(attemptId)}：`
          + `这一步登记的是 ${registeredDestinationsTextOf(own)}；先核对这次派发的尝试编号，记录没有改动`
      }
    }
  } else if (paths.length === 1) {
    const key = paths[0]
    const matches = own.filter((item) => pathKey(textOf(item.artifactPath)) === key
      || (isPlainObject(item.result) && pathKey(textOf(item.result.path)) === key))
    if (matches.length > 1) return { attempt: null, path: '', problem: ambiguousAttemptsProblemOf(described, matches) }
    if (matches.length === 1) attempt = matches[0]
    else {
      const ended = closed.length === 0 ? null : endedAttemptProblemOf(described, closed[closed.length - 1])
      return {
        attempt: null,
        path: '',
        problem: ended !== null
          ? ended
          : `这次交回的路径不是${described}任何尝试登记的原件目的地（${registeredDestinationsTextOf(own)}）：`
            + '先按这次派发登记并收件，旧文件或另存的副本不会被当成本期结果'
      }
    }
  } else if (textOf(taskBookSha12) !== '') {
    const matches = open.filter((item) => currentEligible(item) && bookOf(item) === wantedBook)
    if (matches.length > 1) return { attempt: null, path: '', problem: ambiguousAttemptsProblemOf(described, matches) }
    if (matches.length === 1) attempt = matches[0]
    else {
      const ended = closed.filter((item) => currentEligible(item) && bookOf(item) === wantedBook)
      if (ended.length > 0) return { attempt: ended[0], path: '', problem: endedAttemptProblemOf(described, ended[0]) }
      const mismatched = open.find((item) => bookOf(item) === wantedBook)
        ?? closed.find((item) => bookOf(item) === wantedBook)
      if (mismatched !== undefined) {
        return { attempt: mismatched, path: '', problem: bookProblemOf(mismatched) }
      }
      return {
        attempt: null,
        path: '',
        problem: `${described}的尝试不是按当前任务书 ${wantedBook} 登记的（${registeredDestinationsTextOf(own)}）：`
          + '先核对任务书版本和这次登记，不要拿另一版任务书的结果当这一版'
      }
    }
  } else {
    const eligible = wantedPathKey !== '' || requireTaskBookSha12 === true
      ? open.filter(currentEligible)
      : open
    if (eligible.length > 1) return { attempt: null, path: '', problem: ambiguousAttemptsProblemOf(described, eligible) }
    if (eligible.length === 1) attempt = eligible[0]
    else if (requireTaskBookSha12 === true && wantedBook === '' && own.some((item) => bookOf(item) !== '')) {
      return { attempt: null, path: '', problem: missingBookProblem() }
    } else if (open.length > 0 && wantedPathKey !== '') {
      return { attempt: open[0], path: '', problem: bookProblemOf(open[0]) }
    } else if (open.length === 1) {
      attempt = open[0]
    } else if (open.length > 1) {
      return { attempt: null, path: '', problem: ambiguousAttemptsProblemOf(described, open) }
    }
  }
  if (attempt === null) {
    if (requireTaskBookSha12 === true && wantedBook === '' && own.some((item) => bookOf(item) !== '')) {
      return { attempt: null, path: '', problem: missingBookProblem() }
    }
    const problem = `${described}还没有登记交付尝试：先调 delivery-attempt（op=register）登记这次派发，`
      + '派发结果回来后用 op=receive 收下原件，再看业务结果；没登记过的交付不能直接进业务状态'
    return { attempt: null, path: '', problem }
  }
  // The identity that located the record is only half of the question: the step also knows which task
  // book it still expects, and which server dispatch path signed the current book. An old path (or a
  // receipt carrying the old fingerprint) that points at a received attempt of another book version or
  // another dispatch is the replaced delivery, not this step's - naming the old path does not revive it.
  // Two legal attempts registered on the same current book stay distinguishable here.
  const registeredPath = pathOf(attempt)
  const registeredBook = bookOf(attempt)
  if (wantedPathKey !== '' && registeredPath !== '' && pathKey(registeredPath) !== wantedPathKey) {
    return { attempt, path: '', problem: bookProblemOf(attempt) }
  }
  if (requireTaskBookSha12 === true && wantedBook === '' && registeredBook !== '') {
    return { attempt, path: '', problem: missingBookProblem() }
  }
  if (wantedBook !== '' && registeredBook !== '' && registeredBook !== wantedBook) {
    return { attempt, path: '', problem: bookProblemOf(attempt) }
  }
  if (CLOSED_ATTEMPT_STATUSES.includes(textOf(attempt.status))) {
    return { attempt, path: '', problem: endedAttemptProblemOf(described, attempt) }
  }
  const foundId = textOf(attempt.attemptId)
  if (textOf(attempt.status) !== RECEIVED_STATUS || !isPlainObject(attempt.result)) {
    const status = textOf(attempt.status) || '没写'
    const history = (Array.isArray(attempt.lateReceipts) ? attempt.lateReceipts.length : 0) > 0
      ? '；这次只留下过历史记录，那张回执不是当期这一版的结果'
      : ''
    return {
      attempt,
      path: '',
      problem: `${described}对应的尝试 ${foundId} 还没有通过 delivery-attempt receive 收下原件`
        + `（现在的状态是「${status}」）：先收件，再解释内容${history}`
    }
  }
  const recordedPath = textOf(attempt.result.path)
  if (recordedPath === '') {
    return { attempt, path: '', problem: `尝试 ${foundId} 的收件记录里没有原件目的地，记录已经损坏；先核对 module.json` }
  }
  if (paths.length === 1 && paths[0] !== pathKey(recordedPath)) {
    const named = textOf(resultPath) !== '' ? textOf(resultPath) : String(resultPaths[0] ?? '')
    return {
      attempt,
      path: recordedPath,
      problem: `这次交回的 ${named} 不是尝试 ${foundId} 已收下的原件目的地 ${recordedPath}：`
        + '不是同一份文件，不推进业务状态'
    }
  }
  const recordedSha = textOf(attempt.result.sha256).toLowerCase()
  if (textOf(sha256) !== '' && recordedSha !== textOf(sha256).toLowerCase()) {
    return {
      attempt,
      path: recordedPath,
      problem: `这份文件的字节和尝试 ${foundId} 已收下的原件不一致：换过内容就不能当那一份结果，`
        + '先核对原件与收件记录'
    }
  }
  if (module !== null) {
    const versionProblem = inputVersionProblemOf(module, slice, attempt)
    if (versionProblem !== '') return { attempt, path: recordedPath, problem: versionProblem }
  }
  return { attempt, path: recordedPath, problem: '' }
}

/**
 * The controlled dispatch instruction of one formal built-in dispatch, plus the delivery pointer the
 * action answer carries.
 *
 * A Slice on the delivery protocol never hands its child the plain book message: that message names no
 * attempt number and no registered destination, so the controlled channel would pass it through as an
 * ordinary instruction. The Lead registers the dispatch first and forwards the message registration
 * answers with. Nothing here authorizes anything; it only names the step and points at the registration.
 * @param options - `{ slice, role, stage, part, round, taskBookPath, taskBookSha12, name, example,
 *   artifactLabel, tell }`; `tell` overrides the default "hand this to the child" sentence
 * @returns `{ controlled, delivery, lines }`; `controlled` is false for a Slice not on the protocol
 */
export function dispatchGuideOf({
  slice = null, role = '', stage = '', part = null, round = null, taskBookPath = '',
  taskBookSha12 = '', name = '', example = '', artifactLabel = '原件', tell = ''
} = {}) {
  if (!isTeamDelivery(slice)) return { controlled: false, delivery: null, lines: [] }
  const sliceId = textOf(slice?.id)
  const partValue = textOf(part) === '' ? null : textOf(part)
  const roundValue = Number.isInteger(round) ? round : null
  const stepArgs = [
    `role=${textOf(role)}`,
    `stage=${textOf(stage)}`,
    ...(partValue === null ? [] : [`part=${partValue}`]),
    ...(roundValue === null ? [] : [`round=${roundValue}`])
  ].join('，')
  const lead = tell !== ''
    ? tell
    : `这次走新交付协议的受控派发，先调 delivery-attempt（op=register，${stepArgs}）登记这次派发：`
  const delivery = {
    next: 'register',
    action: DELIVERY_ATTEMPT_ACTION,
    op: 'register',
    sliceId,
    role: textOf(role),
    stage: textOf(stage),
    ...(partValue === null ? {} : { part: partValue }),
    ...(roundValue === null ? {} : { round: roundValue }),
    taskBookPath: textOf(taskBookPath),
    taskBookSha12: textOf(taskBookSha12),
    note: '先登记这次派发，再用返回的 dispatchMessage 和 artifactPath；不要直接发旧的三行任务书消息，'
      + '也不要把原件写到旧默认结果路径；登记时 taskId、requestId 必填，取值和复用规则见登记指引，'
      + '未登记成功前没有交给子智能体'
  }
  const identityLines = [
    'taskId、requestId 都是 delivery-attempt（op=register）的必填参数，不能留空；未登记成功前还没有尝试编号和原件目的地，也没有交给子智能体。',
    'taskId 写这次真实交付任务的编号：本段轮还没有登记过时，由你新取一个非空、唯一的任务号（不要用 attemptId、requestId 或任务书指纹代替）；'
      + '同一交付任务的重试、重签或已取消旧支线的重派，沿用原任务记录的同一个 taskId——从上次 register / receive / reconcile 返回的 '
      + 'view.attempt.taskId 取，重签或补办记录另有明确任务号时以它为准，不要借用别的支线任务号；新的阶段、新的轮次或另一条支线不沿用旧任务号。',
    'requestId 写这次登记的重试键：每次新登记都取一个新的唯一值，旧 requestId 不能拿来登记新派发；'
      + '只有原样重试同一次登记（全部参数相同）才复用同一个 requestId，会取回原来的 attemptId 且不重复占额度；'
      + '同一 requestId 若登记参数不同会被拒绝。'
  ]
  const lines = [
    lead,
    `taskBookPath 用 ${textOf(taskBookPath)}，taskBookSha12 用 ${textOf(taskBookSha12)}；`,
    ...identityLines,
    `登记返回的 dispatchMessage 才是要原样发给子智能体 ${textOf(name) || '（这次派发的子智能体）'} 的消息，`
      + `${textOf(artifactLabel) || '原件'}必须交回登记返回的 artifactPath，不要用旧默认路径。`,
    ...(textOf(example) === '' ? [] : [`派发参数：${textOf(example)}`])
  ]
  return { controlled: true, delivery, lines }
}

/**
 * Apply one attempt event to one Slice record.
 *
 * The input slice is never mutated: the returned `nextSlice` is a copy, and `changed` is exactly whether
 * that copy differs from the input. A rejected event throws a Chinese sentence; a retry of an operation
 * that already landed returns `changed: false` so the caller does not write the module again.
 * @param slice - one Slice record of the module document
 * @param event - `{ op, at?, ... }`; the fields depend on the operation
 * @param scope - `{ sliceId, planGeneration }` the event was prepared under, or null
 * @param context - `{ module }` the live module document; a registration derives its input version from
 *   it and a receipt is only taken when that version is still the registered one
 *   (`writeBoundary` is the recorded write-area evidence and `writerOccupation` the occupation a
 *   cross-module writer gate granted, both optional)
 * @returns `{ nextSlice, changed }`
 */
export function applyAttempt(slice, event = {}, scope = null, context = {}) {
  const payload = isPlainObject(event) ? event : {}
  const op = textOf(payload.op)
  if (!ATTEMPT_OPS.includes(op)) {
    fail(`参数 op 必须是 ${ATTEMPT_OPS.join(' / ')} 之一`)
  }
  const module = isPlainObject(context?.module) ? context.module : null
  const { tasks, attempts } = attemptListsOf(slice)
  const policy = policyOf(slice)
  const at = textOf(payload.at)
  const next = cloneOf(slice)
  const nextLists = attemptListsOf(next)
  let receiveOutcome = 'none'
  // A bare cancel of a number this version cannot prove belongs to the live plan stops instead of
  // closing whatever record currently holds that number.
  if (op === 'cancel' && module !== null) {
    const problem = ambiguousLegacyCancelProblemOf(attemptRecordOfSlice(slice, payload.attemptId), module)
    if (problem !== '') fail(problem)
  }
  if (op === 'register') {
    registerAttemptOf({
      tasks: nextLists.tasks,
      attempts: nextLists.attempts,
      policy,
      event: payload,
      at,
      module,
      slice: next,
      writeBoundary: isPlainObject(context?.writeBoundary) ? context.writeBoundary : null,
      writerOccupation: isPlainObject(context?.writerOccupation) ? context.writerOccupation : null
    })
  } else if (op === 'started') {
    startAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, event: payload, at, scope, module })
  } else if (op === 'receive') {
    receiveOutcome = receiveAttemptOf({
      tasks: nextLists.tasks, attempts: nextLists.attempts, event: payload, at, scope, module, slice: next
    })
    if (receiveOutcome === 'current') {
      const received = nextLists.attempts.find((item) => textOf(item?.attemptId) === textOf(payload.attemptId)) ?? null
      if (received !== null) promoteReissueExecutorOf({ slice: next, attempt: received })
    }
  } else if (op === 'cancel') {
    cancelAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, event: payload, at, scope })
  } else {
    reconcileAttemptOf({ tasks: nextLists.tasks, attempts: nextLists.attempts, at })
  }
  return {
    nextSlice: next,
    changed: JSON.stringify(next) !== JSON.stringify(slice),
    ...(op === 'receive' ? { receiveOutcome } : {})
  }
}

/**
 * The canonical dispatch instruction the pilot host routes a controlled dispatch with.
 *
 * It carries the four items the registration fixed - the attempt number, the task book path and its
 * fingerprint, and the original destination the server generated - so the instruction identifies one
 * attempt unambiguously. It is a routing aid, not a credential: the host still verifies the real caller,
 * the registration record and the accepted message before it lets the dispatch through.
 * @param attempt - one attempt record (or its summary) as the answer reports it
 * @returns the instruction text, or an empty string when the record cannot name all four items
 */
function dispatchMessageOf(attempt) {
  const attemptId = textOf(attempt?.attemptId)
  const taskBookPath = textOf(attempt?.taskBookPath)
  const taskBookSha12 = textOf(attempt?.taskBookSha12).toLowerCase()
  const artifactPath = textOf(attempt?.artifactPath)
  if (attemptId === '' || taskBookPath === '' || taskBookSha12 === '' || artifactPath === '') return ''
  return [
    `尝试编号：${attemptId}`,
    `任务书：${taskBookPath}`,
    `任务书指纹：${taskBookSha12}`,
    `原件目的地：${artifactPath}`,
    '先 read 任务书全文，再严格按其中的流程、纪律与末尾 JSON 回执格式执行；'
      + '本条消息只用于定位这次派发，任务内容以任务书为准。'
  ].join('\n')
}

/**
 * Why one attempt is no longer an unstarted, reserved registration, or an empty sentence.
 *
 * A start already proven, an attempt that may have started without proof, a settled attempt and an
 * attempt whose allowance was already settled are all refusals. Holding a start permit is not checked
 * here: the caller decides whether an unused or an already held permit is allowed.
 * @param attempt - the live attempt record
 * @returns a Chinese sentence, or ''
 */
function attemptStartBaseProblemOf(attempt) {
  const attemptId = textOf(attempt?.attemptId)
  if (attempt === null || attemptId === '') {
    return '这次派发对应的尝试记录不在了；先用 reconcile 核对，不要重新派发'
  }
  if (isPlainObject(attempt.suspendedReceipt)) {
    return `尝试 ${attemptId} 在挂起期间只留下了历史回执，旧启动资格不再启用；`
      + '要重派请等恢复后用同一个 taskId 登记新的尝试'
  }
  if (hasTrustedStart(attempt)) {
    return `尝试 ${attemptId} 已经记录过可信启动；一次尝试只认第一次启动，要重新派发请登记新的尝试`
  }
  if (isPlainObject(attempt.verifiedRun)) {
    return `尝试 ${attemptId} 已经有这次受控派发的启动证据；一次尝试只启动一次，不再交给子智能体`
  }
  const status = textOf(attempt.status)
  if (status !== 'reserved') {
    return `尝试 ${attemptId} 现在的状态是「${status || '没写'}」，不是刚登记、还没启动的尝试；`
      + '这次派发不能再使用它的启动资格，先 reconcile 核对'
  }
  const budget = attempt.budget
  if (!isPlainObject(budget) || budget.reserved !== true || budget.spent !== false) {
    return `尝试 ${attemptId} 的额度记录残缺或已经结算；先 reconcile 核对，不能重新派发`
  }
  return ''
}

/**
 * Why one attempt may not take a new dispatch-start claim, or an empty sentence.
 *
 * The permit is what makes one dispatch start at most once even when the same instruction is repeated or
 * two callers race; it never spends allowance.
 * @param attempt - the live attempt record
 * @returns a Chinese sentence, or ''
 */
function dispatchStartProblemOf(attempt) {
  const base = attemptStartBaseProblemOf(attempt)
  if (base !== '') return base
  if (isPlainObject(attempt.startPermit)) {
    const at = textOf(attempt.startPermit.at)
    return `尝试 ${textOf(attempt?.attemptId)} 的启动资格已经用掉（${at || '时间没记下'} 的受控派发）；`
      + '同一号不会再交给宿主第二次，先核对那一次是否真的启动，不要重复派发'
  }
  return ''
}

/**
 * Why the start permit this dispatch already took is no longer valid, or an empty sentence.
 *
 * The handover recheck runs after an asynchronous writer observation. It must only continue when the
 * attempt is still the reserved, unstarted attempt this dispatch reserved and the permit is still the
 * one this dispatch wrote; the same check is also used by the final synchronous handover gate.
 * @param attempt - the live attempt record
 * @param options - `{ claimId, session }` identifying the permit this dispatch took
 * @returns a Chinese sentence, or ''
 */
export function heldStartPermitProblemOf(attempt, { claimId = '', session = '' } = {}) {
  const base = attemptStartBaseProblemOf(attempt)
  if (base !== '') return base
  const attemptId = textOf(attempt?.attemptId)
  const permit = isPlainObject(attempt?.startPermit) ? attempt.startPermit : null
  if (permit === null) {
    return `尝试 ${attemptId} 的启动资格没有占住，不能按已占资格的派发放行`
  }
  if (textOf(claimId) !== '' && textOf(permit.claimId) !== textOf(claimId)) {
    return `尝试 ${attemptId} 当前的启动资格不属于这次派发；不要按旧指令放行`
  }
  if (textOf(session) !== '' && textOf(permit.session) !== textOf(session)) {
    return `尝试 ${attemptId} 当前的启动资格不属于这个会话；不要按旧指令放行`
  }
  const permitAt = textOf(permit.at)
  if (permitAt === '' || !Number.isFinite(Date.parse(permitAt))) {
    return `尝试 ${attemptId} 的启动资格没有记下有效时间，不能核对放行顺序`
  }
  return ''
}

/**
 * Reserve the one dispatch start of one registered attempt before the original tool is entered.
 *
 * The permit is written with `updateModule` under the revision this call read, so two concurrent
 * dispatches of the same attempt cannot both enter: the loser meets a version conflict, re-reads, sees
 * the permit and is refused. The write re-checks the plan generation, the module's terminal state, the
 * attempt status and allowance, and the very registration identity (attempt number, task book path and
 * fingerprint, destination, delivery policy) this call routed by, so an instruction matching a record
 * that changed in between is refused instead of being adapted. `admit` is the caller's synchronous
 * premise check, run inside the same module lock right before the permit is written: it is where a
 * dispatch host re-asks the live authorization, the step the Slice is really on, the dependencies and
 * the file version that is actually about to be handed over. A premise that no longer holds refuses the
 * entry instead of writing the permit. The permit does not spend or release allowance and does not prove
 * a start: it only proves this entry was handed to the host at most once.
 * For a built-in attempt the permit is also guarded by the writer admission (`writerAdmit`), which runs
 * in the same critical section as `admit` and sees the locked draft: the same blockers, input version
 * and stage the host observed must still be the ones about to be written, otherwise no permit is taken.
 * `writerBoundary` is the verified write-boundary evidence that admitted this start; it is recorded on
 * the attempt together with the permit so the handover recheck can require the same evidence again.
 * `writerOccupation` is the occupation a shared write-area authority opened for this start; it is its
 * own record and never becomes part of the write boundary.
 * @param input - `{ moduleDir, sliceId, attemptId, session, tool, expect, admit, writerAdmit,
 *   writerBoundary, writerOccupation, routeSelection, at }`; `expect` is the registration identity the
 *   caller routed by, `routeSelection` is the trusted effective route selection frozen with the permit,
 *   and `admit` is `({ module, slice, attempt }) => reason` and returns an empty string when the
 *   dispatch may still take the permit now, and `writerAdmit` is the same kind of check for the write
 *   boundary
 * @returns `{ ok: true, claimId, revision }`
 */
export async function claimDispatchStart({
  moduleDir, sliceId, attemptId, session, tool = '', expect = null, admit = null,
  writerAdmit = null, writerBoundary = null, writerOccupation = null, routeSelection = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedSession = textOf(session)
  if (dir === '' || sliceWanted === '' || wantedAttempt === '') {
    fail('缺少模块目录、片或尝试编号，不能占用这次派发的启动资格')
  }
  if (wantedSession === '') fail('缺少登记这次派发的会话，不能占用启动资格')
  const claimId = randomUUID()
  const when = textOf(at) || new Date().toISOString()
  const expected = isPlainObject(expect) ? expect : {}
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    refuseClosedModule(module)
    // Registered-but-not-started: a blocking revert journal of this Slice or a dependency refuses the
    // start permit before it is taken (before any protocol/attempt check), and the same rule is asked
    // again inside the write lock below.
    const journalProblem = await revertJournalGateProblemOf({
      moduleDir: dir, module, sliceId: sliceWanted, dependencies: true
    })
    if (journalProblem !== null) fail(journalProblem)
    const slice = protocolSliceOf(module, sliceWanted)
    ensureSliceTakesNewWork(slice, sliceWanted)
    // A suspended Slice never takes a new start permit, and the interrupting Slice only once suspended.
    const suspendedStart = suspensionProblemOf(module, {
      action: 'delivery-attempt', sliceId: sliceWanted, params: { op: 'started', attemptId: wantedAttempt }
    })
    if (suspendedStart !== null) fail(suspendedStart)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = attemptOf(slice.deliveryV2.attempts, { attemptId: wantedAttempt }, scope)
    const problem = dispatchStartProblemOf(attempt)
    if (problem !== '') fail(problem)
    if (textOf(attempt.session) !== wantedSession) {
      fail(`尝试 ${wantedAttempt} 登记的会话不是这次调用的会话；别的会话的派发不能占用它的启动资格`)
    }
    if (textOf(expected.artifactPath) !== '' && pathKey(textOf(expected.artifactPath)) !== pathKey(textOf(attempt.artifactPath))) {
      fail(`尝试 ${wantedAttempt} 登记的原件目的地在这次调用之后变了；不要按旧指令派发，先核对记录`)
    }
    if (textOf(expected.taskBookPath) !== '' && textOf(expected.taskBookPath) !== textOf(attempt.taskBookPath)) {
      fail(`尝试 ${wantedAttempt} 登记的任务书路径在这次调用之后变了；不要按旧指令派发，先核对记录`)
    }
    if (textOf(expected.taskBookSha12).toLowerCase() !== ''
      && textOf(expected.taskBookSha12).toLowerCase() !== textOf(attempt.taskBookSha12).toLowerCase()) {
      fail(`尝试 ${wantedAttempt} 登记的任务书指纹在这次调用之后变了；不要按旧指令派发，先核对记录`)
    }
    if (textOf(expected.policyId) !== '' && textOf(expected.policyId) !== textOf(attempt.policyId)) {
      fail(`尝试 ${wantedAttempt} 登记的交付政策在这次调用之后变了；不要按旧政策派发，先核对记录`)
    }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        refuseClosedModule(draft)
        if (generationOf(draft) !== scope.planGeneration) {
          fail(`模块在这期间重新规划过（计划代次变了），这次派发不适用于新的计划；先核对状态再登记新的尝试`)
        }
        const live = protocolSliceOf(draft, sliceWanted)
        ensureSliceTakesNewWork(live, sliceWanted)
        const liveSuspendedStart = suspensionProblemOf(draft, {
          action: 'delivery-attempt', sliceId: sliceWanted, params: { op: 'started', attemptId: wantedAttempt }
        })
        if (liveSuspendedStart !== null) fail(liveSuspendedStart)
        const liveAttempt = attemptOf(live.deliveryV2.attempts, { attemptId: wantedAttempt }, scope)
        const liveProblem = dispatchStartProblemOf(liveAttempt)
        if (liveProblem !== '') fail(liveProblem)
        if (textOf(liveAttempt.session) !== wantedSession) {
          fail(`尝试 ${wantedAttempt} 登记的会话不是这次调用的会话；别的会话的派发不能占用它的启动资格`)
        }
        if (textOf(liveAttempt.artifactPath) !== textOf(attempt.artifactPath)
          || textOf(liveAttempt.taskBookPath) !== textOf(attempt.taskBookPath)
          || textOf(liveAttempt.taskBookSha12).toLowerCase() !== textOf(attempt.taskBookSha12).toLowerCase()
          || textOf(liveAttempt.policyId) !== textOf(attempt.policyId)) {
          fail(`尝试 ${wantedAttempt} 的登记内容在这期间变了；这次派发的指令已经对不上记录，不占用启动资格`)
        }
        if (typeof admit === 'function') {
          const problem = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (problem !== '') fail(problem)
        }
        const liveChannel = textOf(liveAttempt.channel) || 'builtin'
        if (liveChannel !== EXTERNAL_CHANNEL) {
          if (typeof writerAdmit !== 'function') {
            fail('占用启动资格前必须复核写区和写权限；这次调用没有提供受信的写者复核，不占用启动资格')
          }
          const writerProblem = textOf(writerAdmit({ module: draft, slice: live, attempt: liveAttempt }))
          if (writerProblem !== '') fail(writerProblem)
        }
        liveAttempt.startPermit = { claimId, at: when, tool: textOf(tool), session: wantedSession }
        // The trusted final selection is frozen together with the permit, so the receipt path and a
        // later recovery verify the very same selection instead of re-deriving one from the result.
        if (isPlainObject(routeSelection)) liveAttempt.routeSelection = cloneOf(routeSelection)
        if (isPlainObject(writerBoundary)) liveAttempt.writerBoundary = cloneOf(writerBoundary)
        // The occupation a shared write-area authority opened for this start is recorded with the permit,
        // so a later release or stop request compares against the version this dispatch really holds.
        if (isPlainObject(writerOccupation)) liveAttempt.writerOccupation = cloneOf(writerOccupation)
      }, withRevertJournalRecheck({}, { moduleDir: dir, sliceId: sliceWanted, dependencies: true }))
      return { ok: true, claimId, revision: written.module.revision }
    } catch (error) {
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  fail('这个模块一直被别的会话改，试了几次还是没能占住这次派发的启动资格；重新读一次状态后再派发')
}

/**
 * Why one evidence write no longer applies to the live record, or an empty string.
 *
 * The controlled dispatch was admitted under a registration identity the host captured when it took the
 * start permit: the session that owns the attempt, the delivery policy, the original destination, the
 * task book version and the plan generation. A record that moved on since then - another registration,
 * a re-plan, a changed policy or a replaced original - must not receive the evidence of the earlier
 * dispatch, or the same real run could be booked against a different attempt.
 * @param attempt - the live attempt record inside the write
 * @param expected - the identity captured when the dispatch was admitted
 * @returns a Chinese sentence, or ''
 */
function evidenceScopeProblemOf(attempt, expected) {
  const want = isPlainObject(expected) ? expected : {}
  const attemptId = textOf(attempt?.attemptId)
  const session = textOf(want.session)
  if (session !== '' && textOf(attempt?.session) !== session) {
    return `尝试 ${attemptId} 登记的会话不是这次受控派发的会话；证据不能写到别的会话的记录上`
  }
  const policyId = textOf(want.policyId)
  if (policyId !== '' && textOf(attempt?.policyId) !== policyId) {
    return `尝试 ${attemptId} 的交付政策在这次派发之后变了；这次证据不再属于现在的政策`
  }
  const artifactPath = textOf(want.artifactPath)
  if (artifactPath !== '' && pathKey(artifactPath) !== pathKey(textOf(attempt?.artifactPath))) {
    return `尝试 ${attemptId} 登记的原件目的地在这次派发之后变了；证据不能写到改动过的记录上`
  }
  const sha12 = textOf(want.taskBookSha12).toLowerCase()
  if (sha12 !== '' && textOf(attempt?.taskBookSha12).toLowerCase() !== sha12) {
    return `尝试 ${attemptId} 登记的任务书版本和这次派发时不一致；证据不能写到别的版本上`
  }
  if (Number.isInteger(want.planGeneration) && attempt?.planGeneration !== want.planGeneration) {
    return `尝试 ${attemptId} 不在这次派发的计划代次上；重新计划后同号的尝试不能借用旧证据`
  }
  return ''
}

/**
 * Persist the run the controlled dispatch really bound to one attempt.
 *
 * This is evidence, not settlement: the record keeps the host run (parent session, child session, run
 * id, accepted message id, registration scope and the host's own observation time) and the existing
 * `started` / `receive` / `reconcile` paths read it through the start binding. No allowance or start
 * time is written here; a trusted `started` still turns the reservation into spend and arranges the one
 * reminder, and a receipt taken first settles the same way it always has. The write only lands when the
 * permit it was taken under is still the same, the plan generation did not change, and the same binding
 * rule that judges a persisted host run accepts this run for this attempt.
 * @param input - `{ moduleDir, sliceId, attemptId, claimId, run, expect, admit, at }`; `expect` is the
 *   registration identity captured when the dispatch was admitted and `admit` is the synchronous
 *   evidence premise check re-asked inside the module lock
 * @returns `{ changed, revision, reason }`
 */
export async function recordVerifiedRun({
  moduleDir, sliceId, attemptId, claimId, run, expect = null, admit = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedClaim = textOf(claimId)
  const hostRun = hostRunOf(run)
  if (dir === '' || sliceWanted === '' || wantedAttempt === '' || wantedClaim === '') {
    return { changed: false, reason: '启动证据缺少模块、片、尝试或启动资格编号' }
  }
  if (hostRun === null || hostRun.messageId === '') {
    return { changed: false, reason: '启动证据缺少父会话、子会话、运行号或被接受的消息身份' }
  }
  const when = textOf(at) || new Date().toISOString()
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    if (textOf(module?.closedAt) !== '') return { changed: false, reason: '模块已经结束，不再改交付记录' }
    const slice = protocolSliceOf(module, sliceWanted)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = attemptOf(slice.deliveryV2.attempts, { attemptId: wantedAttempt }, scope)
    if (attempt === null) return { changed: false, reason: '这次派发的尝试记录不在了' }
    const permit = isPlainObject(attempt.startPermit) ? attempt.startPermit : null
    if (permit === null || textOf(permit.claimId) !== wantedClaim) {
      return { changed: false, reason: '这次启动资格不是本次受控派发占的，不能把证据写给它' }
    }
    if (isPlainObject(attempt.verifiedRun)) {
      const recorded = hostRunOf(attempt.verifiedRun)
      const same = recorded !== null && recorded.runId === hostRun.runId
      return {
        changed: false,
        ...(same ? { already: true } : {}),
        reason: same ? '这次启动已经记过' : '这一号尝试已经记录了另一次启动'
      }
    }
    const scopeProblem = evidenceScopeProblemOf(attempt, expect)
    if (scopeProblem !== '') return { changed: false, reason: scopeProblem }
    const proof = startProofOf({
      attempt, attempts: slice.deliveryV2.attempts, startState: 'started', run: hostRun, scope
    })
    if (!proof.proven) return { changed: false, reason: proof.reason }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        if (textOf(draft?.closedAt) !== '') fail('模块已经结束，不再改交付记录')
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了）；这次派发的启动证据不能写到新计划的记录上')
        }
        const live = protocolSliceOf(draft, sliceWanted)
        const liveAttempt = attemptOf(live.deliveryV2.attempts, { attemptId: wantedAttempt }, scope)
        if (liveAttempt === null) fail('这次派发的尝试记录在写回时不见了；先 reconcile 核对')
        const livePermit = isPlainObject(liveAttempt.startPermit) ? liveAttempt.startPermit : null
        if (livePermit === null || textOf(livePermit.claimId) !== wantedClaim) {
          fail('这次启动资格在写回时变了；启动证据不能记到别人的资格上')
        }
        if (isPlainObject(liveAttempt.verifiedRun)) throw NOTHING_TO_CHANGE
        const liveScopeProblem = evidenceScopeProblemOf(liveAttempt, expect)
        if (liveScopeProblem !== '') fail(liveScopeProblem)
        if (typeof admit === 'function') {
          const problem = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (problem !== '') fail(problem)
        }
        const liveProof = startProofOf({
          attempt: liveAttempt, attempts: live.deliveryV2.attempts, startState: 'started', run: hostRun, scope
        })
        if (!liveProof.proven) fail(liveProof.reason)
        liveAttempt.verifiedRun = { ...liveProof.run, at: when }
      })
      return { changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) return { changed: false, already: true, reason: '这次启动已经记过' }
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  return { changed: false, reason: '这个模块一直被别的会话改，启动证据没有写进去' }
}

/**
 * Persist the original artifact the bound run really published.
 *
 * The caller has already checked that the run's own closing message is a receipt, that the receipt names
 * the registered destination and that the bytes on disk match it; this write only lands when the same run
 * is bound to this attempt, the registered destination is unchanged and no other publish record was
 * written before. A file that merely sits at the destination has no such record, so a receipt can never
 * be booked from the path alone.
 * @param input - `{ moduleDir, sliceId, attemptId, claimId, runId, artifactPath, sha256, companion, expect,
 *   admit, at }`; `claimId` is the start permit this run was bound under, `expect` the registration
 *   identity captured when the dispatch was admitted, `admit` the synchronous evidence premise check,
 *   and `companion` the whole `{ path, sha256 }` of the verified design.md hand-over, or null when the
 *   host saw none (the field is written either way, so "not recorded by this version" stays distinct)
 * @returns `{ changed, revision, reason }`
 */
export async function recordVerifiedPublish({
  moduleDir, sliceId, attemptId, claimId, runId, artifactPath, sha256, companion = null,
  expect = null, admit = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedClaim = textOf(claimId)
  const wantedRun = textOf(runId)
  const path = textOf(artifactPath)
  const digest = textOf(sha256).toLowerCase()
  if (dir === '' || sliceWanted === '' || wantedAttempt === '' || wantedRun === '') {
    return { changed: false, reason: '发布证据缺少模块、片、尝试或运行号' }
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) return { changed: false, reason: '发布证据的字节指纹格式不对' }
  if (wantedClaim === '') return { changed: false, reason: '发布证据缺少这次受控派发的启动资格编号' }
  let packageCompanion = null
  if (companion !== null && companion !== undefined) {
    const companionPath = textOf(companion?.path)
    const companionSha = textOf(companion?.sha256).toLowerCase()
    if (companionPath === '' || !/^[0-9a-f]{64}$/.test(companionSha)) {
      return { changed: false, reason: '发布证据的配套记录不完整（缺路径或完整摘要）' }
    }
    packageCompanion = { path: companionPath, sha256: companionSha, sha12: companionSha.slice(0, 12) }
  }
  const when = textOf(at) || new Date().toISOString()
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    if (textOf(module?.closedAt) !== '') return { changed: false, reason: '模块已经结束，不再改交付记录' }
    const slice = protocolSliceOf(module, sliceWanted)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = attemptOf(slice.deliveryV2.attempts, { attemptId: wantedAttempt }, scope)
    if (attempt === null) return { changed: false, reason: '这次派发的尝试记录不在了' }
    const bound = isPlainObject(attempt.verifiedRun) ? hostRunOf(attempt.verifiedRun) : hostRunOf(attempt.hostStart)
    if (bound === null || bound.runId !== wantedRun) {
      return { changed: false, reason: '这次运行没有绑定到这一号尝试，不能当它的发布证据' }
    }
    const permit = isPlainObject(attempt.startPermit) ? attempt.startPermit : null
    if (permit === null || textOf(permit.claimId) !== wantedClaim) {
      return { changed: false, reason: '这次启动资格不是本次受控派发占的，不能把发布证据写给它' }
    }
    const scopeProblem = evidenceScopeProblemOf(attempt, expect)
    if (scopeProblem !== '') return { changed: false, reason: scopeProblem }
    const registered = textOf(attempt.artifactPath)
    if (registered === '' || pathKey(registered) !== pathKey(path)) {
      return { changed: false, reason: '回执指向的原件不是这一号尝试登记的目的地' }
    }
    const existing = isPlainObject(attempt.verifiedPublish) ? attempt.verifiedPublish : null
    if (existing !== null) {
      const same = textOf(existing.runId) === wantedRun
        && textOf(existing.sha256).toLowerCase() === digest
        && pathKey(textOf(existing.artifactPath)) === pathKey(path)
        && samePublishedCompanion(existing.companion, packageCompanion)
      return {
        changed: false,
        ...(same ? { already: true } : {}),
        reason: same ? '这次发布已经记过' : '这一号尝试已经记录了另一次发布'
      }
    }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        if (textOf(draft?.closedAt) !== '') fail('模块已经结束，不再改交付记录')
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了）；这次发布的证据不能写到新计划的记录上')
        }
        const live = protocolSliceOf(draft, sliceWanted)
        const liveAttempt = attemptOf(live.deliveryV2.attempts, { attemptId: wantedAttempt }, scope)
        if (liveAttempt === null) fail('这次派发的尝试记录在写回时不见了；先 reconcile 核对')
        const liveBound = isPlainObject(liveAttempt.verifiedRun)
          ? hostRunOf(liveAttempt.verifiedRun)
          : hostRunOf(liveAttempt.hostStart)
        if (liveBound === null || liveBound.runId !== wantedRun) {
          fail('这次运行在这期间不再绑定到这一号尝试；发布证据不能写进去')
        }
        const livePermit = isPlainObject(liveAttempt.startPermit) ? liveAttempt.startPermit : null
        if (livePermit === null || textOf(livePermit.claimId) !== wantedClaim) {
          fail('这次启动资格在写回时变了；发布证据不能记到别人的资格上')
        }
        const liveScopeProblem = evidenceScopeProblemOf(liveAttempt, expect)
        if (liveScopeProblem !== '') fail(liveScopeProblem)
        if (typeof admit === 'function') {
          const problem = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (problem !== '') fail(problem)
        }
        const liveRegistered = textOf(liveAttempt.artifactPath)
        if (liveRegistered === '' || pathKey(liveRegistered) !== pathKey(path)) {
          fail('这一号尝试登记的原件目的地在写回时变了；发布证据不能写进去')
        }
        if (isPlainObject(liveAttempt.verifiedPublish)) throw NOTHING_TO_CHANGE
        liveAttempt.verifiedPublish = {
          runId: wantedRun,
          artifactPath: liveRegistered,
          sha256: digest,
          sha12: digest.slice(0, 12),
          companion: packageCompanion,
          at: when
        }
      })
      return { changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) return { changed: false, already: true, reason: '这次发布已经记过' }
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  return { changed: false, reason: '这个模块一直被别的会话改，发布证据没有写进去' }
}

/**
 * Persist the actual model-call route observations the trusted host/runtime reported for one attempt.
 *
 * The observations are evidence only: this writer never changes the attempt status, budget, task
 * pointer or result. Existing observations are merged instead of overwritten, so a later compliant step
 * can never erase an earlier non-compliant one; once more than the bounded limit would have to be kept,
 * the record is marked overflowing and the receipt path refuses it instead of silently dropping steps.
 * @param input - `{ moduleDir, sliceId, attemptId, claimId?, observations, expect?, admit?, at? }`
 * @returns `{ changed, revision, already?, reason? }`
 */
export async function recordRouteObservations({
  moduleDir, sliceId, attemptId, claimId = '', observations, expect = null, admit = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedClaim = textOf(claimId)
  const incoming = Array.isArray(observations) ? observations.filter((item) => isPlainObject(item)) : []
  if (dir === '' || sliceWanted === '' || wantedAttempt === '') {
    return { changed: false, reason: '实际路由观测缺少模块、片或尝试编号' }
  }
  if (incoming.length === 0) return { changed: false, reason: '这次没有可保存的实际路由观测' }
  const when = textOf(at) || new Date().toISOString()
  const mergedOf = (existing) => mergeRouteObservationLists([existing, incoming], { limit: ROUTE_OBSERVATION_LIMIT })
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    if (textOf(module?.closedAt) !== '') return { changed: false, reason: '模块已经结束，不再改交付记录' }
    const slice = protocolSliceOf(module, sliceWanted)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = attemptRecordOfSlice(slice, wantedAttempt)
    if (attempt === null) return { changed: false, reason: '这次派发的尝试记录不在了' }
    if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== scope.planGeneration) {
      return { changed: false, reason: '尝试不在当前计划代次上；实际路由观测不能写到别的代次' }
    }
    if (wantedClaim !== '') {
      const permit = isPlainObject(attempt.startPermit) ? attempt.startPermit : null
      if (permit === null || textOf(permit.claimId) !== wantedClaim) {
        return { changed: false, reason: '这次启动资格不是本次受控派发占的；实际路由观测不能写给它' }
      }
    }
    const scopeProblem = evidenceScopeProblemOf(attempt, expect)
    if (scopeProblem !== '') return { changed: false, reason: scopeProblem }
    const merged = mergedOf(attempt.routeObservations)
    const existingRows = Array.isArray(attempt.routeObservations) ? attempt.routeObservations : []
    const overflowChanged = merged.overflow === true && attempt.routeObservationsOverflow !== true
    if (canonicalJsonOf(merged.list) === canonicalJsonOf(existingRows) && !overflowChanged) {
      return { changed: false, already: true, reason: '这次实际路由观测已经记过' }
    }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        if (textOf(draft?.closedAt) !== '') fail('模块已经结束，不再改交付记录')
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了）；实际路由观测不能写到新计划的记录上')
        }
        const live = protocolSliceOf(draft, sliceWanted)
        const liveAttempt = attemptRecordOfSlice(live, wantedAttempt)
        if (liveAttempt === null) fail('这次派发的尝试记录在写回时不见了；先 reconcile 核对')
        if (wantedClaim !== '') {
          const livePermit = isPlainObject(liveAttempt.startPermit) ? liveAttempt.startPermit : null
          if (livePermit === null || textOf(livePermit.claimId) !== wantedClaim) {
            fail('这次启动资格在写回时变了；实际路由观测不能记到别人的资格上')
          }
        }
        const liveScopeProblem = evidenceScopeProblemOf(liveAttempt, expect)
        if (liveScopeProblem !== '') fail(liveScopeProblem)
        if (typeof admit === 'function') {
          const problem = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (problem !== '') fail(problem)
        }
        const liveMerged = mergedOf(liveAttempt.routeObservations)
        const liveRows = Array.isArray(liveAttempt.routeObservations) ? liveAttempt.routeObservations : []
        const liveOverflowChanged = liveMerged.overflow === true && liveAttempt.routeObservationsOverflow !== true
        if (canonicalJsonOf(liveMerged.list) === canonicalJsonOf(liveRows) && !liveOverflowChanged) {
          throw NOTHING_TO_CHANGE
        }
        liveAttempt.routeObservations = liveMerged.list
        if (liveMerged.overflow) liveAttempt.routeObservationsOverflow = true
        liveAttempt.routeObservedAt = when
      })
      return { changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) {
        return { changed: false, already: true, reason: '这次实际路由观测已经记过' }
      }
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  return { changed: false, reason: '这个模块一直被别的会话改，实际路由观测没有写进去' }
}

/**
 * Keep the non-compliance evidence of one started run that failed the receipt route check.
 *
 * The attempt keeps its real start, spend and status; only `routeNoncompliance` is recorded with the
 * first refusal's reason, execution identity and observations. Later retries never replace that first
 * evidence and never turn the attempt into a compliant result.
 * @param input - `{ moduleDir, sliceId, attemptId, claimId?, problem, execution?, observations?, expect?, admit?, at? }`;
 *   `expect` is the registration identity and `admit` the current authorization judgement, both re-checked
 *   before and inside the module lock so a revoked write never leaves evidence behind.
 * @returns `{ changed, revision, already?, reason? }`
 */
export async function recordRouteNoncompliance({
  moduleDir, sliceId, attemptId, claimId = '', problem = '', execution = null, observations = [], expect = null,
  admit = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedClaim = textOf(claimId)
  const reason = textOf(problem) || '实跑路由未通过受信核对'
  if (dir === '' || sliceWanted === '' || wantedAttempt === '') {
    return { changed: false, reason: '不合规证据缺少模块、片或尝试编号' }
  }
  const when = textOf(at) || new Date().toISOString()
  const entryOf = () => ({
    at: when,
    problem: reason,
    execution: isPlainObject(execution) ? cloneOf(execution) : null,
    observations: Array.isArray(observations) ? cloneOf(observations) : []
  })
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    if (textOf(module?.closedAt) !== '') return { changed: false, reason: '模块已经结束，不再改交付记录' }
    const slice = protocolSliceOf(module, sliceWanted)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = attemptRecordOfSlice(slice, wantedAttempt)
    if (attempt === null) return { changed: false, reason: '这次派发的尝试记录不在了' }
    if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== scope.planGeneration) {
      return { changed: false, reason: '尝试不在当前计划代次上；不合规证据不能写到别的代次' }
    }
    if (wantedClaim !== '') {
      const permit = isPlainObject(attempt.startPermit) ? attempt.startPermit : null
      if (permit === null || textOf(permit.claimId) !== wantedClaim) {
        return { changed: false, reason: '这次启动资格不是本次受控派发占的；不合规证据不能写给它' }
      }
    }
    if (isPlainObject(attempt.routeNoncompliance)) {
      return { changed: false, already: true, reason: '这次不合规证据已经记过' }
    }
    const scopeProblem = evidenceScopeProblemOf(attempt, expect)
    if (scopeProblem !== '') return { changed: false, reason: scopeProblem }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        if (textOf(draft?.closedAt) !== '') fail('模块已经结束，不再改交付记录')
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了）；不合规证据不能写到新计划的记录上')
        }
        const live = protocolSliceOf(draft, sliceWanted)
        const liveAttempt = attemptRecordOfSlice(live, wantedAttempt)
        if (liveAttempt === null) fail('这次派发的尝试记录在写回时不见了；先 reconcile 核对')
        if (isPlainObject(liveAttempt.routeNoncompliance)) throw NOTHING_TO_CHANGE
        const liveScopeProblem = evidenceScopeProblemOf(liveAttempt, expect)
        if (liveScopeProblem !== '') fail(liveScopeProblem)
        if (typeof admit === 'function') {
          const refusal = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (refusal !== '') fail(refusal)
        }
        if (wantedClaim !== '') {
          const livePermit = isPlainObject(liveAttempt.startPermit) ? liveAttempt.startPermit : null
          if (livePermit === null || textOf(livePermit.claimId) !== wantedClaim) {
            fail('这次启动资格在写回时变了；不合规证据不能记到别人的资格上')
          }
        }
        liveAttempt.routeNoncompliance = entryOf()
      })
      return { changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) {
        return { changed: false, already: true, reason: '这次不合规证据已经记过' }
      }
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  return { changed: false, reason: '这个模块一直被别的会话改，不合规证据没有写进去' }
}

/**
 * Re-read the current config/tool availability for an unpublished registration at the last synchronous
 * publish gate. Only a brand-new registration uses this; started attempts and original receipts keep
 * their entry snapshot and are never retroactively refused by a later preference replacement. Missing
 * live getters fall back to the entry snapshot; a throwing getter or unreadable table refuses instead
 * of reusing the old value.
 * @param context - action context
 * @returns `{ config, tools, problem }`
 */
function currentRegistrationAvailabilityOf(context = {}) {
  let config = context?.config
  let tools = context?.tools
  if (typeof context?.currentConfigOf === 'function') {
    try {
      config = context.currentConfigOf()
    } catch (error) {
      return {
        config, tools,
        problem: `登记最终许可读取当前配置失败（${String(error?.message ?? error)}）；这次不登记，也不占预算`
      }
    }
    if (!isPlainObject(config)) {
      return { config, tools, problem: '登记最终许可读不到当前配置（不可读）；这次不登记，也不占预算' }
    }
  }
  if (typeof context?.currentToolsOf === 'function') {
    try {
      tools = context.currentToolsOf()
    } catch (error) {
      return {
        config, tools,
        problem: `登记最终许可读取当前工具表失败（${String(error?.message ?? error)}）；这次不登记，也不占预算`
      }
    }
    if (!isPlainObject(tools) || typeof tools.get !== 'function') {
      return {
        config, tools,
        problem: '登记最终许可读不到当前工具表（不可读或不可用）；这次不登记，也不占预算'
      }
    }
  }
  return { config, tools, problem: '' }
}

/**
 * The role a registration route pre-check judges. A built-in registration matching a controlled
 * re-sign derives `tasker` inside the pure apply step while the original request keeps its own digest
 * and idempotency key; the route check therefore reads the role from the attempt that the apply step
 * produced. External registrations never borrow this derivation.
 * @param options - `{ nextSlice, event }`
 * @returns the role to judge
 */
function routeRegisterRoleOf({ nextSlice, event } = {}) {
  const original = textOf(event?.role)
  if ((textOf(event?.channel) || 'builtin') === EXTERNAL_CHANNEL) return original
  const attempts = Array.isArray(nextSlice?.deliveryV2?.attempts) ? nextSlice.deliveryV2.attempts : []
  const created = attempts.find((item) => textOf(item?.requestId) === textOf(event?.requestId)) ?? null
  const derived = created === null ? '' : textOf(created.role)
  return derived === '' ? original : derived
}

/**
 * Pre-check one brand-new registration against the trusted route facts, before any budget is reserved.
 *
 * External: the already-frozen dispatch options need one trusted selection/route that a currently
 * visible external instance and capability can admit. Built-in: the role/duty must have at least one
 * compliant visible instance/capability (the exact tool is chosen later by the dispatch gate). A failed
 * pre-check refuses the new registration; a replayed registration that changes nothing is skipped by the
 * caller, so idempotency and unknown starts are never disturbed here.
 * @param options - `{ context, module, slice, scope, event, moduleDir, role? }`; `role` is the role the
 *   route pre-check must judge when the pure apply step derived it for a controlled re-sign
 * @returns a Chinese refusal, or ''
 */
function registerRouteProblemOf({
  context, module, slice, scope, event, moduleDir = '', role: roleOverride = null
} = {}) {
  const seam = context?.deliveryRoute
  if (!isPlainObject(seam) || typeof seam.trustedOf !== 'function' || typeof seam.capabilitiesOf !== 'function') {
    return '登记前预核缺少受信路由适配（deliveryRoute）：不能证明这次登记有合规可用的路由/实例；'
      + '这次没有登记，也不占预算'
  }
  const channel = textOf(event?.channel) || 'builtin'
  const role = roleOverride === null ? textOf(event?.role) : textOf(roleOverride)
  const stage = textOf(event?.stage)
  const common = {
    attemptId: 'A00',
    taskId: textOf(event?.taskId),
    role,
    stage,
    channel,
    session: textOf(event?.session),
    sliceId: textOf(scope?.sliceId),
    planGeneration: scope?.planGeneration,
    ...(event?.part === undefined ? {} : { part: event.part }),
    ...(event?.round === undefined ? {} : { round: event.round })
  }
  if (channel === EXTERNAL_CHANNEL) {
    const ext = isPlainObject(event?.externalDispatch) ? event.externalDispatch : null
    if (ext === null) {
      return '登记前预核缺少外部派发身份：不能证明这次登记有合规可用的外部路由/实例；这次没有登记，也不占预算'
    }
    const attempt = { ...common, externalDispatch: cloneOf(ext) }
    const request = {
      ...common,
      dispatchId: textOf(ext.dispatchId),
      cli: textOf(ext.cli),
      model: ext.model,
      effortLevel: ext.effortLevel
    }
    const facts = {
      phase: 'register', channel, attempt, request,
      config: context?.config, agent: context?.exec?.agent, tools: context?.tools,
      module, slice, moduleDir
    }
    // Reuse the external start gate's real current-settings criterion: a role switched to another
    // (even enabled) CLI or model during registration is a refusal before any budget is reserved.
    const settingsProblem = externalDispatchSettingsProblemOf({
      config: facts.config, role, dispatch: ext
    })
    if (settingsProblem !== '') {
      return `登记前预核没有可用于这次外部派发的合规路由/实例：${settingsProblem}；这次没有登记，也不占预算`
    }
    let trusted
    try {
      trusted = seam.trustedOf(facts)
    } catch (error) {
      return `登记前预核读取当前受信路由快照失败：${String(error?.message ?? error)}；这次没有登记，也不占预算`
    }
    let selection = null
    if (typeof seam.selectionOf === 'function') {
      try {
        // Registration previews the dispatch selection with the frozen options; phase 'dispatch' lets a
        // phase-sensitive trusted callback answer without pretending this is already the dispatch write.
        selection = seam.selectionOf({ ...facts, phase: 'dispatch' })
      } catch {
        selection = null
      }
    }
    if (!isPlainObject(selection)) {
      return '登记前预核：这次外部派发的模型/档位仍是 CLI 默认或受信选择回调返回空，'
        + '没有可以冻结的最终选择（回调返回空不得回退到登记选项或默认路由）；这次没有登记，也不占预算'
    }
    const problem = dispatchRouteProblemOf({
      attempt, request, trusted, selection
    })
    if (problem === '') return ''
    return `登记前预核没有可用于这次外部派发的合规路由/实例：${problem}；这次没有登记，也不占预算`
  }
  const factsBase = {
    phase: 'register', channel: 'builtin', attempt: common, request: null,
    config: context?.config, agent: context?.exec?.agent, tools: context?.tools,
    module, slice, moduleDir
  }
  let capabilities
  try {
    capabilities = seam.capabilitiesOf(factsBase)
  } catch (error) {
    return `登记前预核读取当前受信路由快照失败：${String(error?.message ?? error)}；这次没有登记，也不占预算`
  }
  const listed = Array.isArray(capabilities) ? capabilities : []
  const toolNames = [...new Set(listed
    .filter((cap) => isPlainObject(cap) && (cap.channel === 'builtin' || cap.channel === undefined)
      && textOf(cap.tool) !== '')
    .map((cap) => textOf(cap.tool)))]
  if (toolNames.length === 0) {
    return '登记前预核：当前受信路由集合里没有可用于这一步的内置工具实例或能力；这次没有登记，也不占预算'
  }
  let trusted
  try {
    trusted = seam.trustedOf({ ...factsBase, toolCandidates: toolNames })
  } catch (error) {
    return `登记前预核读取当前受信路由快照失败：${String(error?.message ?? error)}；这次没有登记，也不占预算`
  }
  let firstProblem = ''
  for (const tool of toolNames) {
    for (const cap of (Array.isArray(trusted?.capabilities) ? trusted.capabilities : listed)) {
      if (!isPlainObject(cap) || cap.channel !== 'builtin' || textOf(cap.tool) !== tool) continue
      if (textOf(cap.role) !== '' && textOf(cap.role) !== role) continue
      const modelSelection = cap.modelSelection === true
      const effort = cap.effort === undefined ? null : cap.effort
      const request = {
        ...common,
        tool,
        modelSelection,
        ...(modelSelection
          ? { route: { provider: textOf(cap.provider), model: textOf(cap.model) }, effort, effortSpecified: true }
          : {})
      }
      // A trusted selection callback must be asked, not bypassed with a capability-shaped guess. The
      // candidate request is the preview premise: it carries the same tool/modelSelection/route/effort a
      // real per-call dispatch would carry, so a callback that needs those facts can still answer. An
      // explicit empty answer from that preview is a refusal, never a reason to synthesize a selection.
      // The definition handed to the callback is the very Lead-scoped table entry the trusted
      // registration snapshot just judged; an unscoped lookup could name another instance or nothing.
      const previewDefinition = scopedToolDefinitionOf(context?.tools, tool, factsBase.agent)
      const candidateFacts = {
        ...factsBase,
        phase: 'dispatch',
        attempt: common,
        request,
        ...(previewDefinition === null ? {} : { definition: previewDefinition })
      }
      const selectionDeclared = typeof seam.selectionDeclaredOf === 'function'
        && seam.selectionDeclaredOf(candidateFacts) === true
      let selection = null
      if (selectionDeclared) {
        try {
          selection = seam.selectionOf(candidateFacts)
        } catch {
          selection = null
        }
        if (!isPlainObject(selection)) {
          const problem = '受信最终选择回调在登记预览下没有给出选择（回调返回空，不能用能力集合替它拼出一个选择）'
          if (firstProblem === '') firstProblem = problem
          continue
        }
      } else {
        selection = {
          channel: 'builtin', tool, provider: textOf(cap.provider), model: textOf(cap.model), effort
        }
      }
      let problem
      try {
        problem = dispatchRouteProblemOf({ attempt: common, request, trusted, selection })
      } catch (error) {
        problem = String(error?.message ?? error)
      }
      if (problem === '') return ''
      if (firstProblem === '') firstProblem = problem
    }
  }
  return `登记前预核没有可用于这一步（${role || '角色未明'}/${stage || '阶段未明'}）的合规实例/能力：`
    + `${firstProblem || '受信集合没有可用条目'}；这次没有登记，也不占预算`
}

/**
 * The one external attempt of one Slice by number, or null when the record is not there.
 * @param slice - the Slice record or draft
 * @param attemptId - the attempt number
 * @returns the live attempt record, or null
 */
function externalAttemptRecordOf(slice, attemptId) {
  const wanted = textOf(attemptId)
  if (wanted === '') return null
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.find((attempt) => textOf(attempt?.attemptId) === wanted) ?? null
}

/**
 * Why one external evidence write may not land on the live attempt, or an empty sentence.
 *
 * The evidence is bound to the start permit the dispatch was admitted under and to the dispatch and
 * job the external runner really ran; a record that moved on since then must not receive it. An
 * external attempt never takes built-in run fields and vice versa.
 * @param options - `{ attempt, claimId, dispatchId, jobId, session, expect }`
 * @returns a Chinese sentence, or ''
 */
function externalEvidenceProblemOf({ attempt, claimId, dispatchId, jobId, session, expect }) {
  const attemptId = textOf(attempt?.attemptId)
  if (textOf(attempt?.channel) !== EXTERNAL_CHANNEL) {
    return `尝试 ${attemptId} 不是外部通道的尝试，外部执行证据不能写到它上面`
  }
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null) return `尝试 ${attemptId} 没有登记外部派发身份，记录已经损坏`
  if (dispatch.dispatchId !== textOf(dispatchId)) {
    return `尝试 ${attemptId} 登记的外部派发不是 ${String(dispatchId)}；证据不能写到别的派发上`
  }
  if (textOf(attempt.session) !== textOf(session)) {
    return `尝试 ${attemptId} 登记的会话不是这次外部执行的会话；证据不能写到别的会话的记录上`
  }
  const permit = isPlainObject(attempt.startPermit) ? attempt.startPermit : null
  if (permit === null || textOf(permit.claimId) !== textOf(claimId)) {
    return `尝试 ${attemptId} 的启动资格不是本次外部执行占的；证据不能写给它`
  }
  if (isPlainObject(attempt.hostStart) || isPlainObject(attempt.verifiedRun) || isPlainObject(attempt.verifiedPublish)) {
    return `尝试 ${attemptId} 上已经有内置通道的启动或发布证据；外部执行证据不能和它混用`
  }
  const recorded = isPlainObject(attempt.externalRun) ? attempt.externalRun : null
  if (recorded !== null && textOf(recorded.jobId) !== '' && textOf(recorded.jobId) !== textOf(jobId)) {
    return `尝试 ${attemptId} 已经记录了另一次外部执行（job ${textOf(recorded.jobId)}）；一次尝试只认第一次真实执行`
  }
  const scopeProblem = evidenceScopeProblemOf(attempt, expect)
  if (scopeProblem !== '') return scopeProblem
  return ''
}

/**
 * The run record one external evidence write is about to store.
 * @param options - `{ current, dispatch, jobId, session, startedAt, endedAt, status, route, when }`
 * @returns the record to persist
 */
function externalRunRecordOf({ current, dispatch, jobId, session, startedAt, endedAt, status, route, when }) {
  const runStatus = ['running', 'completed', 'failed', 'killed'].includes(textOf(status))
    ? textOf(status)
    : 'running'
  const previous = isPlainObject(current) ? current : null
  const model = textOf(route?.model)
  const effort = textOf(route?.effort)
  return {
    dispatchId: dispatch.dispatchId,
    jobId: textOf(jobId),
    session: textOf(session),
    cli: dispatch.cli,
    startedAt: textOf(previous?.startedAt) || textOf(startedAt),
    ...(textOf(endedAt) === ''
      ? (textOf(previous?.endedAt) === '' ? {} : { endedAt: textOf(previous.endedAt), status: textOf(previous.status) })
      : { endedAt: textOf(endedAt), status: runStatus }),
    ...(model === '' && effort === ''
      ? (textOf(previous?.model) === '' && textOf(previous?.effort) === ''
        ? {}
        : { model: textOf(previous.model), effort: textOf(previous.effort) })
      : { model, effort }),
    observedAt: textOf(previous?.observedAt) || when
  }
}

/**
 * Persist the execution boundaries the external runner really reported for one attempt.
 *
 * This is the external twin of the built-in verified run: the runner's own `start` boundary is what
 * proves the dispatch really executed, so the reservation becomes spend right here - before the
 * result exists and whether or not it ever succeeds. A start marker, a created job or a claimed start
 * permit is only a placeholder and never writes this record.
 * @param input - `{ moduleDir, sliceId, attemptId, claimId, dispatchId, jobId, session, startedAt,
 *   endedAt, status, route, expect, admit, at }`
 * @returns `{ changed, revision, already, reason }`
 */
export async function recordExternalExecution({
  moduleDir, sliceId, attemptId, claimId, dispatchId, jobId, session, startedAt,
  endedAt = '', status = '', route = null, expect = null, admit = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedClaim = textOf(claimId)
  const wantedDispatch = textOf(dispatchId)
  const wantedJob = textOf(jobId)
  const wantedSession = textOf(session)
  const started = textOf(startedAt)
  if (dir === '' || sliceWanted === '' || wantedAttempt === '' || wantedClaim === '') {
    return { changed: false, reason: '外部执行证据缺少模块、片、尝试或启动资格编号' }
  }
  if (wantedDispatch === '' || wantedJob === '' || wantedSession === '') {
    return { changed: false, reason: '外部执行证据缺少派发编号、作业号或会话' }
  }
  if (!externalTimeOf(started)) return { changed: false, reason: '外部执行证据的起跑时刻不是可读的时间' }
  const when = textOf(at) || new Date().toISOString()
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    if (textOf(module?.closedAt) !== '') return { changed: false, reason: '模块已经结束，不再改交付记录' }
    const slice = protocolSliceOf(module, sliceWanted)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = externalAttemptRecordOf(slice, wantedAttempt)
    if (attempt === null) return { changed: false, reason: '这次外部执行的尝试记录不在了' }
    const problem = externalEvidenceProblemOf({
      attempt, claimId: wantedClaim, dispatchId: wantedDispatch, jobId: wantedJob, session: wantedSession, expect
    })
    if (problem !== '') return { changed: false, reason: problem }
    const dispatch = externalDispatchOf(attempt)
    const current = isPlainObject(attempt.externalRun) ? attempt.externalRun : null
    const next = externalRunRecordOf({
      current, dispatch, jobId: wantedJob, session: wantedSession, startedAt: started,
      endedAt, status, route, when
    })
    if (current !== null && JSON.stringify(current) === JSON.stringify(next)) {
      return { changed: false, already: true, reason: '这次外部执行已经记过' }
    }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        const live = protocolSliceOf(draft, sliceWanted)
        refuseClosedModule(draft)
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了）；这次外部执行的证据不能写到新计划的记录上')
        }
        const liveAttempt = externalAttemptRecordOf(live, wantedAttempt)
        if (liveAttempt === null) fail('这次外部执行的尝试记录在写回时不见了；先 reconcile 核对')
        const liveProblem = externalEvidenceProblemOf({
          attempt: liveAttempt, claimId: wantedClaim, dispatchId: wantedDispatch, jobId: wantedJob,
          session: wantedSession, expect
        })
        if (liveProblem !== '') fail(liveProblem)
        if (typeof admit === 'function') {
          const reason = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (reason !== '') fail(reason)
        }
        const liveCurrent = isPlainObject(liveAttempt.externalRun) ? liveAttempt.externalRun : null
        const liveNext = externalRunRecordOf({
          current: liveCurrent, dispatch: externalDispatchOf(liveAttempt), jobId: wantedJob,
          session: wantedSession, startedAt: started, endedAt, status, route, when
        })
        if (liveCurrent !== null && JSON.stringify(liveCurrent) === JSON.stringify(liveNext)) {
          throw NOTHING_TO_CHANGE
        }
        liveAttempt.externalRun = liveNext
        if (!['received', 'cancelled', 'replaced'].includes(textOf(liveAttempt.status))) {
          liveAttempt.status = 'running'
        }
        liveAttempt.startState = 'started'
        liveAttempt.budget = { reserved: false, spent: true }
        if (textOf(liveAttempt.startedAt) === '') liveAttempt.startedAt = liveNext.startedAt
        // A run of an attempt that already ended - replaced by a successor or cancelled - only adds its
        // own history here. It may never turn the task active again or take the current pointer from
        // the attempt that really owns it now.
        const liveTasks = Array.isArray(live.deliveryV2?.tasks) ? live.deliveryV2.tasks : []
        const liveTask = taskOf(liveTasks, textOf(liveAttempt.taskId))
        const stillCurrent = liveTask === null
          || textOf(liveTask.currentAttemptId) === textOf(liveAttempt.attemptId)
        const terminal = ['received', 'cancelled', 'replaced'].includes(textOf(liveAttempt.status))
        if (stillCurrent && !terminal) {
          touchTaskOf(
            liveTasks,
            textOf(liveAttempt.taskId),
            { status: 'active', currentAttemptId: textOf(liveAttempt.attemptId) },
            when
          )
        }
      })
      return { changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) {
        return { changed: false, already: true, reason: '这次外部执行已经记过' }
      }
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  return { changed: false, reason: '这个模块一直被别的会话改，外部执行证据没有写进去' }
}

/**
 * Persist the original the external host really published for one attempt.
 *
 * The execution evidence is required first: a publication without the run that produced it would
 * let a file that merely sits at the destination become this attempt's result. The write names the
 * exact job, destination and full SHA-256, so the later `receive` can compare one immutable set of
 * bytes; it never runs the receipt check itself and never touches the result field.
 * @param input - `{ moduleDir, sliceId, attemptId, claimId, dispatchId, jobId, session, artifactPath,
 *   sha256, startedAt, endedAt, status, route, expect, admit, at }`
 * @returns `{ changed, revision, already, reason }`
 */
export async function recordExternalPublish({
  moduleDir, sliceId, attemptId, claimId, dispatchId, jobId, session, artifactPath,
  sha256, startedAt = '', endedAt = '', status = '', route = null, expect = null, admit = null, at = ''
} = {}) {
  const dir = textOf(moduleDir)
  const sliceWanted = textOf(sliceId)
  const wantedAttempt = textOf(attemptId)
  const wantedClaim = textOf(claimId)
  const wantedDispatch = textOf(dispatchId)
  const wantedJob = textOf(jobId)
  const wantedSession = textOf(session)
  const wantedPath = textOf(artifactPath)
  const digest = textOf(sha256).toLowerCase()
  if (dir === '' || sliceWanted === '' || wantedAttempt === '' || wantedClaim === '') {
    return { changed: false, reason: '外部发布证据缺少模块、片、尝试或启动资格编号' }
  }
  if (wantedDispatch === '' || wantedJob === '' || wantedSession === '') {
    return { changed: false, reason: '外部发布证据缺少派发编号、作业号或会话' }
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) return { changed: false, reason: '外部发布证据的字节指纹格式不对' }
  if (wantedPath === '') return { changed: false, reason: '外部发布证据缺少原件目的地' }
  const when = textOf(at) || new Date().toISOString()
  for (let index = 0; index < WRITE_TRIES; index += 1) {
    const module = await readModule(dir)
    if (textOf(module?.closedAt) !== '') return { changed: false, reason: '模块已经结束，不再改交付记录' }
    const slice = protocolSliceOf(module, sliceWanted)
    const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
    const attempt = externalAttemptRecordOf(slice, wantedAttempt)
    if (attempt === null) return { changed: false, reason: '这次外部执行的尝试记录不在了' }
    const problem = externalEvidenceProblemOf({
      attempt, claimId: wantedClaim, dispatchId: wantedDispatch, jobId: wantedJob, session: wantedSession, expect
    })
    if (problem !== '') return { changed: false, reason: problem }
    if (textOf(attempt.artifactPath) === '' || pathKey(attempt.artifactPath) !== pathKey(wantedPath)) {
      return { changed: false, reason: '发布证据指向的原件不是这一号尝试登记的目的地' }
    }
    const run = externalRunOf(attempt)
    if (run === null && !externalTimeOf(startedAt)) {
      return { changed: false, reason: '这次外部执行还没有可核实的执行边界；发布证据不能单独写进记录' }
    }
    if (run !== null && run.jobId !== wantedJob) {
      return { changed: false, reason: '这次发布不属于记录里的那一次外部执行' }
    }
    const existing = externalPublishOf(attempt)
    if (existing !== null) {
      const same = existing.jobId === wantedJob && existing.sha256 === digest
        && pathKey(existing.artifactPath) === pathKey(wantedPath)
      return {
        changed: false,
        ...(same ? { already: true } : {}),
        reason: same ? '这次外部发布已经记过' : '这一号尝试已经记录了另一次发布'
      }
    }
    try {
      const written = await updateModule(dir, module.revision, (draft) => {
        const live = protocolSliceOf(draft, sliceWanted)
        refuseClosedModule(draft)
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了）；这次外部发布的证据不能写到新计划的记录上')
        }
        const liveAttempt = externalAttemptRecordOf(live, wantedAttempt)
        if (liveAttempt === null) fail('这次外部执行的尝试记录在写回时不见了；先 reconcile 核对')
        const liveProblem = externalEvidenceProblemOf({
          attempt: liveAttempt, claimId: wantedClaim, dispatchId: wantedDispatch, jobId: wantedJob,
          session: wantedSession, expect
        })
        if (liveProblem !== '') fail(liveProblem)
        if (typeof admit === 'function') {
          const reason = textOf(admit({ module: draft, slice: live, attempt: liveAttempt }))
          if (reason !== '') fail(reason)
        }
        const livePath = textOf(liveAttempt.artifactPath)
        if (livePath === '' || pathKey(livePath) !== pathKey(wantedPath)) {
          fail('这一号尝试登记的原件目的地在写回时变了；发布证据不能写进去')
        }
        if (isPlainObject(liveAttempt.externalPublish)) throw NOTHING_TO_CHANGE
        const liveCurrent = isPlainObject(liveAttempt.externalRun) ? liveAttempt.externalRun : null
        const liveNext = externalRunRecordOf({
          current: liveCurrent, dispatch: externalDispatchOf(liveAttempt), jobId: wantedJob,
          session: wantedSession, startedAt, endedAt, status, route, when
        })
        liveAttempt.externalRun = liveNext
        if (!['received', 'cancelled', 'replaced'].includes(textOf(liveAttempt.status))) {
          liveAttempt.status = 'running'
        }
        liveAttempt.startState = 'started'
        liveAttempt.budget = { reserved: false, spent: true }
        if (textOf(liveAttempt.startedAt) === '') liveAttempt.startedAt = liveNext.startedAt
        liveAttempt.externalPublish = {
          dispatchId: wantedDispatch,
          jobId: wantedJob,
          artifactPath: livePath,
          sha256: digest,
          sha12: digest.slice(0, 12),
          at: when
        }
      })
      return { changed: true, revision: written.module.revision }
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) {
        return { changed: false, already: true, reason: '这次外部发布已经记过' }
      }
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  return { changed: false, reason: '这个模块一直被别的会话改，外部发布证据没有写进去' }
}

/** The clock value of one action context, as a timestamp string. */
function nowTextOf(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** The Slice one action call names, refusing a module that does not hold it. */
function sliceOf(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === sliceId)
  if (slice === undefined) fail(`模块里没有 ${sliceId} 这一片；先用 status 核对当前模块`)
  return slice
}

/** The Slice one action call names, after refusing a present but unreadable delivery record. */
function protocolSliceOf(module, sliceId) {
  const slice = sliceOf(module, sliceId)
  if (!isTeamDelivery(slice)) {
    if (slice.deliveryV2 !== undefined && slice.deliveryV2 !== null) {
      fail(`${sliceId} 的交付记录读不出来，不能登记或核对交付尝试；先核对 module.json，`
        + '不要按旧流程继续，也不要在这个记录上读写')
    }
    fail(`${sliceId} 没有交付协议记录（deliveryV2），delivery-attempt 只用于走团队交付协议的片；`
      + '旧片请按现有动作继续，这个动作不会悄悄忽略')
  }
  return slice
}

/**
 * What the host seam says about one attempt; anything unreadable is "unknown".
 *
 * The seam may answer a plain state string (an older host or an isolated stub) or `{ state, run }` with
 * the run identity it really observed. A run is only kept when it is complete: without it a start
 * cannot be bound to one attempt, so a bare "started" stays a conclusion the accounting cannot spend.
 */
async function hostAnswerOf(context, call) {
  const seam = context?.deliveryAttemptStart
  if (typeof seam !== 'function') return { state: 'unknown', run: null, tool: '' }
  let answer
  try {
    answer = await seam({
      moduleDir: call.moduleDir,
      sliceId: textOf(call.sliceId),
      taskId: textOf(call.taskId),
      attemptId: textOf(call.attemptId),
      op: textOf(call.op)
    })
  } catch {
    return { state: 'unknown', run: null, tool: '' }
  }
  if (typeof answer === 'string') {
    const text = answer.trim()
    if (text === 'started' || text === 'not-started' || text === 'unknown') return { state: text, run: null, tool: '' }
    return { state: 'unknown', run: null, tool: '' }
  }
  if (typeof answer === 'boolean') {
    return { state: answer ? 'started' : 'not-started', run: null, tool: '' }
  }
  if (isPlainObject(answer)) {
    const state = textOf(answer.state)
    if (state !== 'started' && state !== 'not-started' && state !== 'unknown') {
      return { state: 'unknown', run: null, tool: '' }
    }
    const run = state === 'started' ? hostRunOf(answer.run) : null
    // The host names the tool instance the real run used; only a complete run carries that proof.
    const tool = state === 'started' && run !== null ? (textOf(answer.tool) || textOf(answer.run?.tool)) : ''
    return { state, run, tool }
  }
  return { state: 'unknown', run: null, tool: '' }
}

/** The receipt object one `receive` call carries, or null when it carries none. */
function parsedReceiptOf(call) {
  if (call.receipt === undefined || call.receipt === null || call.receipt === '') return null
  return parseReceipt(call.receipt)
}

/** The identity fields one `receive` call's receipt carries, if it is a full receipt. */
function receiptIdentityOfCall(call) {
  const receipt = parsedReceiptOf(call)
  const generation = receipt?.planGeneration
  return {
    attemptId: textOf(receipt?.attemptId),
    taskBookSha12: textOf(receipt?.taskBookSha12).toLowerCase(),
    policyId: textOf(receipt?.policyId),
    planGeneration: Number.isInteger(generation) ? String(generation) : textOf(generation),
    artifactPath: textOf(receipt?.artifactPath)
  }
}

/** The artifact path one `receive` call names, refusing two different files in one call. */
function receiptPathOf(call) {
  const named = textOf(parsedReceiptOf(call)?.artifactPath)
  const given = textOf(call.resultPath)
  if (named !== '' && given !== '' && pathKey(named) !== pathKey(given)) {
    fail('参数 resultPath 和 receipt.artifactPath 指的不是同一份文件；一次收件只认一个产物')
  }
  const path = named !== '' ? named : given
  if (path === '') fail('receive 需要这次交回的产物：传 receipt（带 artifactPath）或 resultPath')
  return path
}

/**
 * The real path of the module root, or a refusal naming it.
 *
 * The root may legitimately be reached through an alias (a linked project directory, a differently
 * spelled drive), so the alias is resolved once here and every check below is anchored on the real
 * address instead of on the spelling the records happen to use.
 * @param moduleDir - the module directory the server resolved for this call
 * @returns the real path of the module root
 */
async function realModuleRootOf(moduleDir) {
  const root = textOf(moduleDir)
  if (root === '') fail('这次调用没有模块目录，不能核对原件目的地；先带 moduleDir 重新调用')
  let real = ''
  try {
    real = await realpath(root)
  } catch (error) {
    fail(`读不到模块根 ${root}（${error?.code ?? error?.message ?? '未知错误'}）；`
      + '先确认模块目录还在，再核对这次交回的原件')
  }
  const details = await stat(real)
  if (!details.isDirectory()) fail(`模块根 ${root} 不是目录；记录和现场对不上，先核对再收件`)
  return real
}

/**
 * The part of one attempt's registered destination the registration built, relative to the root.
 * @param attempt - one attempt record
 * @returns the slash-joined relative destination, or '' when the record cannot name it
 */
function artifactTailOf(attempt) {
  const slice = textOf(attempt?.sliceId)
  const id = textOf(attempt?.attemptId)
  if (slice === '' || id === '') return ''
  const generation = Number.isInteger(attempt?.planGeneration) ? attempt.planGeneration : 1
  return `${slice}/results/g${generation}-${id}.json`
}

/**
 * Walk one registered relative destination below a real root, refusing links and wrong node types.
 *
 * Every component is read with `lstat`, so a link at any level - the leaf included - is refused
 * instead of followed, and the leaf has to be a regular file. The returned path is assembled from the
 * checked components, so the caller reads through that proven boundary instead of resolving the leaf a
 * second time and treating that resolution as immutable.
 * @param options - `{ root, tail, problemOf }`; `root` is a real directory, `tail` a slash-joined
 *   relative destination, and `problemOf(kind, path)` turns one failure into the caller's sentence
 * @returns the proven absolute path of the leaf
 */
async function provenPlainFileBelowOf({ root, tail, problemOf }) {
  const segments = String(tail ?? '').split('/')
  let current = root
  for (let index = 0; index < segments.length; index += 1) {
    const next = join(current, segments[index])
    let details = null
    try {
      details = await lstat(next)
    } catch {
      fail(problemOf('missing', next))
    }
    if (details.isSymbolicLink()) fail(problemOf('link', next))
    if (index === segments.length - 1) {
      if (!details.isFile()) fail(problemOf('not-file', next))
    } else if (!details.isDirectory()) {
      fail(problemOf('not-dir', next))
    }
    current = next
  }
  return current
}

/**
 * The refusal sentences of a companion `design.md` that is missing, linked or not a plain file.
 * @param subject - who and which document the sentence is about
 * @returns the problem callback `provenPlainFileBelowOf` expects
 */
function companionPathProblemOf(subject) {
  return (kind, path) => {
    if (kind === 'missing') {
      return `读不到${subject}的这一段（${path}）；双文件设计必须有本片目录里的普通 design.md，`
        + '先确认发布时的设计稿正文还在、没有被删或改名'
    }
    if (kind === 'link') {
      return `${subject} 在 ${path} 处是链接；design.md 必须是本片目录里的普通原件，整个路径链都不能有链接`
    }
    if (kind === 'not-file') return `${subject} 的 ${path} 不是普通文件；不能当作这次双文件设计的配套原件`
    return `${subject} 的上级 ${path} 不是目录；路径链和这一片对不上，不能当作配套原件`
  }
}

/**
 * The slash-joined path below a real root that reaches one expected or receipt-named companion.
 *
 * The module root may be reached through an alias, so the tail is taken relative to the spelling the
 * caller used or to the real root; a path outside both, or with a parent segment, is refused.
 * @param options - `{ moduleDir, rootReal, targetPath }`
 * @returns the relative tail, or '' when the target is not below this module root
 */
function companionTailBelowRootOf({ moduleDir, rootReal, targetPath }) {
  const target = resolveAbsolute(textOf(targetPath))
  if (textOf(targetPath) === '') return ''
  for (const root of [resolveAbsolute(textOf(moduleDir)), resolveAbsolute(textOf(rootReal))]) {
    if (root === '') continue
    const rel = relative(root, target)
    if (rel === '' || isAbsolute(rel)) continue
    const segments = rel.split(/[\\/]+/)
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) continue
    return segments.join('/')
  }
  return ''
}

/**
 * Whether the companion path a trusted publish record named reaches the same planned design.md.
 *
 * The module root may legitimately be reached through an alias, so the record may spell the same file
 * through another prefix. Both paths have to resolve to the very same real file; a record naming another
 * file or a dead path is not this hand-over's companion. The actual expected path is proven separately
 * with `provenCompanionFileOf`, which refuses a link anywhere in its own chain.
 * @param recordedPath - the companion path stored in the host publish record
 * @param expectedDesignPath - the `<moduleDir>/<sliceId>/design.md` path this call expects
 * @returns true when both name the same file
 */
async function recordedCompanionPathMatchesOf(recordedPath, expectedDesignPath) {
  const recorded = textOf(recordedPath)
  const expected = textOf(expectedDesignPath)
  if (recorded === '' || expected === '') return false
  if (pathKey(recorded) === pathKey(expected)) return true
  try {
    const [recordedReal, expectedReal] = await Promise.all([realpath(recorded), realpath(expected)])
    return pathKey(recordedReal) === pathKey(expectedReal)
  } catch {
    return false
  }
}

/**
 * Prove the double-file companion is the plain original under this Slice before its bytes are trusted.
 *
 * The required path is `<moduleDir>/<sliceId>/design.md`; every component below the real module root is
 * checked with `lstat`, so a link at any level, a missing file or a directory is refused. A receipt that
 * names another `design.md` path has to reach the very same proven leaf, and a link or a different file
 * under a friendly-looking name is refused as well.
 * @param options - `{ moduleDir, expectedDesignPath, namedDesignPath, attemptId }`
 * @returns the proven plain path of the expected original
 */
async function provenCompanionFileOf({
  moduleDir, expectedDesignPath, namedDesignPath = '', attemptId = ''
} = {}) {
  const expected = textOf(expectedDesignPath)
  if (expected === '' || textOf(moduleDir) === '') {
    fail('这次收件没有可核对的模块根或设计要求的设计稿路径；不能确认 design.md 属于这一片')
  }
  const rootReal = await realModuleRootOf(moduleDir)
  const subject = `尝试 ${attemptId || '（没有编号）'} 的配套设计稿 design.md`
  const expectedTail = companionTailBelowRootOf({ moduleDir, rootReal, targetPath: expected })
  if (expectedTail === '') {
    fail(`任务书要求的设计稿 ${expected} 不在这次调用的模块根里；不能当作本片的普通原件`)
  }
  const expectedLeaf = await provenPlainFileBelowOf({
    root: rootReal,
    tail: expectedTail,
    problemOf: companionPathProblemOf(subject)
  })
  const named = textOf(namedDesignPath)
  if (named === '' || pathKey(named) === pathKey(expected)) {
    return expectedLeaf
  }
  const namedTail = companionTailBelowRootOf({ moduleDir, rootReal, targetPath: named })
  if (namedTail === '') {
    fail(`回执里的设计稿路径 ${named} 不在这次调用的模块根里；不能当作本片原件`)
  }
  const namedLeaf = await provenPlainFileBelowOf({
    root: rootReal,
    tail: namedTail,
    problemOf: companionPathProblemOf(subject)
  })
  if (pathKey(namedLeaf) !== pathKey(expectedLeaf)) {
    fail(`回执里的设计稿 ${named} 不是任务书要求的 ${expected}；不能把别的文件当配套原件`)
  }
  return expectedLeaf
}

/**
 * The real path of the registered original, proven from the module root before any byte is read.
 *
 * The registered destination is part of the attempt identity, so the bytes have to come from a plain
 * file at that place. The module root may legitimately be an alias, so it is compared through its real
 * address and the destination is rebuilt below that address from the identity the registration wrote.
 * Every component below the real root is then checked with `lstat`: a link at any level, the leaf
 * included, is refused instead of followed, and the leaf must be a regular file. The returned path is
 * assembled from the checked components, so the read uses that boundary instead of resolving the leaf
 * a second time and treating that resolution as immutable.
 *
 * This is a narrow defence, not a lock: another process can still swap the file between this check and
 * the read. It only guarantees that the read starts from the registered plain location below the real
 * module root.
 * @param options - `{ moduleDir, attempt }`; the server-resolved module root and the live record
 * @returns the real path of the registered original
 */
async function originalArtifactOf({ moduleDir, attempt }) {
  const expected = textOf(attempt?.artifactPath)
  const attemptId = textOf(attempt?.attemptId)
  if (expected === '') {
    fail(`尝试 ${attemptId || '（没有编号）'} 没有登记原件目的地，不能确认这份文件属于它；先核对记录`)
  }
  if (!isAbsolutePath(expected)) {
    fail(`尝试 ${attemptId} 登记的原件目的地 ${expected} 不是绝对路径；记录已经损坏，先核对记录再收件`)
  }
  const tail = artifactTailOf(attempt)
  const registeredRoot = dirname(dirname(dirname(expected)))
  if (tail === '' || pathKey(join(registeredRoot, tail)) !== pathKey(expected)) {
    fail(`尝试 ${attemptId} 登记的原件目的地 ${expected} 和这次尝试的编号对不上；记录已经损坏，`
      + '先核对 module.json 里这条尝试再收件')
  }
  const rootReal = await realModuleRootOf(moduleDir)
  let registeredRootReal = ''
  try {
    registeredRootReal = await realpath(registeredRoot)
  } catch {
    fail(`尝试 ${attemptId} 登记的原件目的地 ${expected} 所在的模块根现在读不到；`
      + '这份文件不可能是它的原件，先确认执行者是否写到了注册路径')
  }
  if (pathKey(registeredRootReal) !== pathKey(rootReal)) {
    fail(`尝试 ${attemptId} 登记的原件目的地 ${expected} 不在这次调用的模块根里；`
      + '记录和现场对不上，先核对再收件')
  }
  const subject = `尝试 ${attemptId} 登记的原件目的地 ${expected}`
  return provenPlainFileBelowOf({
    root: rootReal,
    tail,
    problemOf: (kind, path) => {
      if (kind === 'missing') {
        return `读不到${subject}的这一段（${path}）；`
          + '请先确认子智能体真的写到了注册的原件路径，再把完整绝对路径放进回执或 resultPath'
      }
      if (kind === 'link') {
        return `${subject} 在 ${path} 处是链接；原件必须是登记目录里的普通文件，不能从链接读到别处`
      }
      if (kind === 'not-file') return `${subject} 不是普通文件；不能当作原件收下`
      return `${subject} 的上级 ${path} 不是目录；先确认登记路径`
    }
  })
}

/**
 * Read and verify the original artifact one `receive` call hands in, after its location was proven.
 *
 * Both entrances first prove the registered original with `originalArtifactOf`, so a full receipt cannot
 * read bytes that the bare result path would have refused, and no artifact byte is read before the
 * location was checked. A full receipt then goes through the existing receipt check, with the role and
 * task book the attempt registered, so the artifact content keeps the format it always had. A bare
 * result path is only read and fingerprinted; the registered destination and the trusted start are what
 * make it this attempt's. Either way the bytes are read once, from the real file below the module root,
 * and the fingerprint / full digest used by the caller and by the records come from that same read.
 * @param options - `{ call, attempt }`; `call` is the tool parameters, `attempt` the live record
 * @returns `{ result, artifact, receiptDesignVerified, namedDesignPath, blocked }`; `result` is the
 *   main original, `artifact` its parsed JSON when available, `receiptDesignVerified` says the receipt
 *   check already verified the companion pair (so the receive step neither reads nor re-proves it),
 *   `namedDesignPath` is the companion the receipt named (so its path chain can be proven before a
 *   read), and `blocked` says the receipt reports a stopped child instead of a delivered design
 */
async function readReceiptBytesOf({ call, attempt }) {
  const leaf = await originalArtifactOf({ moduleDir: call.moduleDir, attempt })
  const receipt = parsedReceiptOf(call)
  if (receipt !== null) {
    const detailed = await receiptBytesAtLeafOf({
      leaf, attempt, receipt, moduleDir: call.moduleDir, detail: true
    })
    const { receiptDesignVerified = false, artifact: parsedArtifact = null, ...result } = detailed
    const designVerified = receiptDesignVerified === true
    return {
      result,
      artifact: isPlainObject(parsedArtifact) ? parsedArtifact : null,
      receiptDesignVerified: designVerified,
      namedDesignPath: designVerified ? '' : textOf(receipt.designPath),
      blocked: textOf(receipt.status) === 'blocked'
    }
  }
  const bytes = await readFile(leaf)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  let artifact = null
  try {
    const parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    if (isPlainObject(parsed)) artifact = parsed
  } catch {
    artifact = null
  }
  // A bare result path cannot prove the companion by itself, but the host already verified the whole
  // hand-over at publish time: the bytes it published are the identity, and the companion it recorded
  // then is the only thing the receive step may trust. The receive branch proves that file on disk before
  // it books this record; nothing is invented for a record that has none.
  const host = hostPublishRecordOf(attempt)
  const companion = host !== null && host.companion !== null
    && textOf(host.publish?.sha256).toLowerCase() === sha256
    ? host.companion
    : null
  return {
    result: {
      path: leaf,
      sha256,
      sha12: sha256.slice(0, 12),
      ...(companion === null ? {} : { companion })
    },
    artifact,
    receiptDesignVerified: false,
    namedDesignPath: '',
    blocked: false
  }
}

/**
 * Verify one full receipt against the original already proven at `leaf`, reading its bytes exactly once.
 *
 * The location was proven before any byte was read; the receipt check then reads the registered original
 * and computes the full SHA-256 from those very bytes, so the fingerprint the records keep and the
 * fingerprint the receipt check accepted can never come from two different reads. The read path is
 * re-proven to be the leaf, which is the one place that can still notice a file swapped after the
 * location check.
 * @param options - `{ leaf, attempt, receipt, moduleDir, detail }`; `leaf` is the real registered
 *   original, and `detail` asks for the parsed artifact and the companion read by the receipt check
 *   instead of reading either file again downstream
 * @returns `{ path, sha256, sha12 }`, plus `receiptDesignVerified` and `artifact` when `detail` is true
 */
async function receiptBytesAtLeafOf({ leaf, attempt, receipt, moduleDir = '', detail = false }) {
  const expected = textOf(attempt.artifactPath)
  const role = textOf(attempt.role)
  const allowedDirs = expected === '' ? [] : [dirname(expected)]
  // A built-in Designer's receipt also names the companion design.md, which lives in the Slice directory
  // and never beside the per-attempt original. Only that role is allowed that second directory; the
  // business ingest still compares the path with the one the book asked for.
  const sliceDirectory = textOf(moduleDir) === '' || textOf(attempt.sliceId) === ''
    ? ''
    : join(textOf(moduleDir), textOf(attempt.sliceId))
  if (role === 'designer' && sliceDirectory !== '') allowedDirs.push(sliceDirectory)
  // The companion the book asks a Designer for is exactly one file; when a receipt names it, the check
  // pins that path now, so the record keeps the file this hand-over really verified.
  const expectedDesignPath = role === 'designer' && sliceDirectory !== ''
    ? join(sliceDirectory, 'design.md')
    : ''
  const verified = await verifyReceipt(receipt, {
    role,
    allowedDirs,
    expectedTaskBookSha12: textOf(attempt.taskBookSha12),
    expectedDesignPath,
    // Internal option: the digest has to come from the very bytes the receipt check read, so the
    // accounting never hashes a second read of a file that may have changed in between.
    hashSha256: true,
    hashDesignSha256: true,
    // A Designer's companion is proven to be a plain original under this Slice before the receipt check
    // opens it: the proof is only lstat checks and reads nothing, so the bytes are still read once.
    proveDesignPath: expectedDesignPath === ''
      ? null
      : async (designPath) => {
        await provenCompanionFileOf({
          moduleDir,
          expectedDesignPath,
          namedDesignPath: designPath,
          attemptId: textOf(attempt.attemptId)
        })
      },
    returnArtifact: detail === true
  })
  // The bytes the receipt check read have to be the bytes of the original proven above. A link or a
  // swapped file at the destination would make the two differ; this is the one place that can still
  // notice it after the read, so it refuses instead of booking bytes from anywhere else.
  let readReal = ''
  try {
    readReal = await realpath(verified.path)
  } catch {
    readReal = ''
  }
  if (pathKey(readReal) !== pathKey(leaf)) {
    fail(`回执指向的产物 ${verified.path} 读到的不是尝试 ${textOf(attempt.attemptId)} 登记的原件 `
      + `${expected}；不能把链接或换过的文件当成原件收下`)
  }
  // The companion design.md is part of the same hand-over only when the receipt names its digest: the
  // check above already read that file and matched the fingerprint, so those are the bytes this record
  // keeps. A receipt without the pair leaves no companion record at all. When the host already recorded
  // the whole published package for this attempt, that record is the authority: the receipt may confirm
  // it, but a digest it merely computed afterwards is not a second version of the same design.
  const companion = verifiedCompanionOf({ attempt, verified })
  return {
    path: leaf,
    sha256: verified.sha256,
    sha12: verified.sha12,
    ...(companion === null ? {} : { companion }),
    ...(detail === true
      ? {
        receiptDesignVerified: isPlainObject(verified.design),
        artifact: isPlainObject(verified.artifact) ? verified.artifact : null
      }
      : {})
  }
}

/**
 * The verified companion document of one Designer hand-over, or null when this hand-over has none.
 *
 * The receipt's `designPath` + `designMdSha12` pair is the companion it names, and the receipt check has
 * already verified those very bytes. The host's own publish record outranks it: when that record was
 * written with a fixed package, only its companion is this delivery's; a receipt that names another
 * digest contradicts the record and is refused instead of replacing it, and a record that names no
 * companion leaves this hand-over without one - a later digest is not evidence of what was published.
 * A record written before this version has no companion field at all: it is left to the receipt as before.
 * @param options - `{ attempt, verified }`; `verified` is the `verifyReceipt` answer of the same bytes
 * @returns `{ path, sha12, sha256 }`, or null
 */
function verifiedCompanionOf({ attempt = null, verified = null } = {}) {
  const named = isPlainObject(verified?.design) && textOf(verified.design.sha256) !== ''
    ? {
      path: textOf(verified.design.path),
      sha256: textOf(verified.design.sha256).toLowerCase(),
      sha12: textOf(verified.design.sha256).slice(0, 12).toLowerCase()
    }
    : null
  const host = hostPublishRecordOf(attempt)
  if (host === null || host.recorded !== true) return named
  if (host.companion === null) {
    if (named !== null) {
      fail(`回执交回了 design.md，但宿主发布尝试 ${textOf(attempt?.attemptId)} 时没有记下这份配套：`
        + '不能只凭后来补的摘要把现在的正文当成那次设计；请按同号原件重交，或重新登记一次派发')
    }
    return null
  }
  if (named !== null && named.sha256 !== host.companion.sha256) {
    fail(`回执里的 design.md 和宿主发布尝试 ${textOf(attempt?.attemptId)} 时记录的那份不是同一份：`
      + `回执写 ${named.sha12}，宿主记 ${host.companion.sha12}；不能把换过的正文当成那次设计`)
  }
  return host.companion
}

/**
 * Whether this design delivery is one that the book asked for as the standard two-file pair.
 *
 * Explicit B and C (and the legacy per-Slice design that falls back to C) always ask for design.md next
 * to the design JSON. Auto decides inside its one JSON: B needs the pair, while an outline result
 * (`slices`) or compact A2 does not. An arbitration (`stage === 'verify'`) is a single JSON delivery.
 * @param options - `{ module, slice, attempt, artifact }`; `artifact` is the parsed main design JSON when
 *   one is available
 * @returns true when a companion design.md is required for this delivery
 */
function companionRequiredOf({
  module = null, slice = null, attempt = null, artifact = null
} = {}) {
  if (textOf(attempt?.role) !== 'designer') return false
  if (textOf(attempt?.stage) !== 'design') return false
  const mode = module === null ? '' : modeOf(module, slice)
  if (mode === 'B' || mode === 'C') return true
  if (mode !== 'auto') return false
  if (!isPlainObject(artifact) || Array.isArray(artifact.slices)) return false
  return textOf(artifact.workflow) === 'B'
}

/**
 * The companion document that may be booked with a first received design, proven against the trusted
 * publish record and the plain file now at the Slice's design.md path.
 *
 * A new-format host publish record on this very snapshot is the authority. When it recorded a companion,
 * the current plain design.md has to match its full digest; when it recorded no companion, a required
 * two-file design is refused instead of accepting a digest computed later. A snapshot whose publish
 * record is missing or names other bytes cannot be rescued by a host answer from a newer read or by the
 * caller's receipt: a required design is refused so the caller retries after the publish record lands.
 * A record written before the companion field existed can still lean on a full receipt that verified
 * the pair, and still refuses to demand a companion it cannot prove. A call that is only history or a
 * repeat never reaches this proof: the caller verifies the companion only when the receipt would be
 * accepted as the current result.
 * @param options - `{ moduleDir, attempt, module, slice, result, artifact, receiptDesignVerified,
 *   namedDesignPath, blocked }`; `receiptDesignVerified` means the receipt check already proved the
 *   pair and its path chain, so neither is proven or read again; a blocked receipt only proves a
 *   companion the host recorded
 * @returns `{ path, sha256, sha12 }`, or null when this hand-over has no companion
 */
async function verifiedReceiveCompanionOf({
  moduleDir, attempt, module = null, slice = null, result, artifact = null,
  receiptDesignVerified = false, namedDesignPath = '', blocked = false
} = {}) {
  const attemptId = textOf(attempt?.attemptId)
  const host = hostPublishRecordOf(attempt)
  const mainSha256 = textOf(result?.sha256).toLowerCase()
  const expectedDesignPath = join(textOf(moduleDir), textOf(attempt?.sliceId), 'design.md')
  // A blocked receipt reports a stopped child, not a completed design: the pair was not due, so it only
  // has to be proven when the host really recorded one at publish time.
  const required = blocked === true ? false : companionRequiredOf({ module, slice, attempt, artifact })
  const hostMatches = host !== null && mainSha256 !== ''
    && textOf(host.publish?.sha256).toLowerCase() === mainSha256
  if (!hostMatches) {
    if (required) {
      fail(`尝试 ${attemptId} 读取时还没有宿主当次发布的记录，或记录的原件字节对不上；发布可能刚写入，`
        + '按「待核实」先不接收这份设计，等发布记录落盘后重新收件')
    }
    return isPlainObject(result?.companion) ? result.companion : null
  }
  if (host.recorded === false) {
    // An older host record did not carry a companion field. The full receipt's verified pair is the only
    // compatibility evidence; it was already checked and its path chain proven before the receipt read.
    if (receiptDesignVerified) return isPlainObject(result?.companion) ? result.companion : null
    if (required) {
      fail(`宿主发布尝试 ${attemptId} 的记录是旧格式，没有记下这次双文件设计的 design.md：`
        + '不能把现在磁盘上的 design.md 当成发布时那一份；请用带回执（designPath 与 designMdSha12）的完整交付重试，或重新登记派发')
    }
    return null
  }
  if (host.companion === null) {
    if (required) {
      fail(`宿主发布尝试 ${attemptId} 时没有记下 design.md，而这次设计要求双文件（B/C 或 Auto→B）：`
        + '不能把发布之后才写的 design.md 当成那次发布的一部分；请重新登记派发后再收件')
    }
    return null
  }
  const recordedPath = textOf(host.companion.path)
  if (!(await recordedCompanionPathMatchesOf(recordedPath, expectedDesignPath))) {
    fail(`宿主发布尝试 ${attemptId} 记下的设计稿位置是 ${recordedPath || '（没写）'}，`
      + `不是这次任务书要求的 ${expectedDesignPath}：不能把别的文件当配套原件`)
  }
  if (receiptDesignVerified) return host.companion
  const leaf = await provenCompanionFileOf({ moduleDir, expectedDesignPath, namedDesignPath, attemptId })
  let bytes
  try {
    bytes = await readFile(leaf)
  } catch (error) {
    fail(`读不到这次双文件设计必需的 design.md（${expectedDesignPath}，${error?.code ?? '读取失败'}）；`
      + '先确认发布时的设计稿正文还在，再重新收件')
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (actualSha !== textOf(host.companion.sha256).toLowerCase()) {
    fail(`设计稿 design.md 和宿主发布尝试 ${attemptId} 时记录的不是同一份`
      + `（宿主记 ${host.companion.sha12}，现场是 ${actualSha.slice(0, 12)}）：`
      + '不能把缺失或换过的正文当成那次设计；请恢复发布时的原件后再收件')
  }
  return host.companion
}

/**
 * The host-verified whole package of one attempt, or null when this attempt has no publish record.
 *
 * `companion` is the document the host verified at publish time. The explicit `null` a record of this
 * version carries means "the host saw no companion in that hand-over"; a record written before the field
 * existed simply does not have the property, and that case is not judged as "no companion".
 * @param attempt - one attempt record
 * @returns `{ publish, recorded, companion }`, or null
 */
function hostPublishRecordOf(attempt) {
  const publish = isPlainObject(attempt?.verifiedPublish) ? attempt.verifiedPublish : null
  if (publish === null) return null
  const path = textOf(publish?.companion?.path)
  const sha256 = textOf(publish?.companion?.sha256).toLowerCase()
  const companion = path !== '' && /^[0-9a-f]{64}$/.test(sha256)
    ? { path, sha256, sha12: sha256.slice(0, 12) }
    : null
  return { publish, recorded: Object.hasOwn(publish, 'companion'), companion }
}

/**
 * Whether two stored publish companions name the same verified document.
 * @param left - one `verifiedPublish.companion` value
 * @param right - the companion this call would write
 * @returns true when both are absent, or both name the same path and full digest
 */
function samePublishedCompanion(left, right) {
  const leftSha = textOf(left?.sha256).toLowerCase()
  const rightSha = textOf(right?.sha256).toLowerCase()
  if (leftSha === '' && rightSha === '') return true
  if (leftSha === '' || rightSha === '') return false
  return leftSha === rightSha && pathKey(textOf(left?.path)) === pathKey(textOf(right?.path))
}

/**
 * Verify the closing receipt of one bound run against the attempt's registered original.
 *
 * This is the one verification the host adapter uses when it books a publish record: the receipt
 * identity (attempt, task book version, policy, plan generation and the original destination) is judged
 * before any byte is read, and only then is the registered original proven and read once through the
 * same path the `receive` action uses. A receipt that answers another version is not evidence of this
 * dispatch, so it is refused instead of being kept as this attempt's publish.
 * @param options - `{ moduleDir, attempt, receipt }`; `receipt` is the raw closing message
 * @returns `{ path, sha256, sha12 }`
 */
export async function verifyPublishedOriginal({ moduleDir, attempt, receipt } = {}) {
  const parsed = parseReceipt(receipt)
  const identity = {
    attemptId: textOf(parsed?.attemptId),
    taskBookSha12: textOf(parsed?.taskBookSha12).toLowerCase(),
    policyId: textOf(parsed?.policyId),
    planGeneration: Number.isInteger(parsed?.planGeneration) ? String(parsed.planGeneration) : textOf(parsed?.planGeneration),
    artifactPath: textOf(parsed?.artifactPath)
  }
  const attribution = receiptAttributionOf({ attempt, receipt: identity, artifactPath: identity.artifactPath })
  if (!attribution.ok) {
    fail(`这次运行的收尾回执不是尝试 ${textOf(attempt?.attemptId)} 登记的原件：${attribution.problem}`)
  }
  const leaf = await originalArtifactOf({ moduleDir, attempt })
  return receiptBytesAtLeafOf({ leaf, attempt, receipt, moduleDir })
}

/**
 * The one original destination of one external attempt, rebuilt from its identity.
 * @param options - `{ moduleDir, attempt }`
 * @returns the absolute destination the registration generated
 */
function externalArtifactDestinationOf({ moduleDir, attempt }) {
  const attemptId = textOf(attempt?.attemptId)
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null) {
    fail(`尝试 ${attemptId || '（没有编号）'} 没有登记外部派发身份，不能读它的原件；记录已经损坏`)
  }
  const sliceId = textOf(attempt?.sliceId)
  const expected = textOf(attempt?.artifactPath)
  if (sliceId === '' || expected === '' || !isAbsolutePath(expected)) {
    fail(`尝试 ${attemptId} 登记的原件目的地不完整；记录已经损坏，先核对 module.json 再收件`)
  }
  const generation = Number.isInteger(attempt?.planGeneration) ? attempt.planGeneration : 1
  const dispatchDir = dispatchDirOf(textOf(moduleDir), sliceId, dispatch.dispatchId)
  const rebuilt = externalArtifactPathOf({ dispatchDir, planGeneration: generation, attemptId })
  if (rebuilt === '' || pathKey(expected) !== pathKey(rebuilt)) {
    fail(`尝试 ${attemptId} 登记的原件目的地 ${expected} 不是这次派发目录里的固定位置；记录已经损坏`)
  }
  return rebuilt
}

/**
 * Read one external attempt's registered original, after its path chain was proven.
 *
 * The external original is unique to one dispatch: the destination is rebuilt from the attempt, the
 * dispatch id and the plan generation the registration froze, and the module root is taken through its
 * real address. The relative chain below that root is then checked component by component with
 * `lstat` - links refused, directories required, the leaf a regular file - before a single content byte
 * is read. The same read produces the full digest, so the host publication credential, the attempt
 * record and the business gate can all be judged against one immutable byte set.
 * @param options - `{ moduleDir, attempt }`; the server-resolved module root and the live record
 * @returns `{ path, bytes, sha256, sha12 }`; `path` is the registered spelling of the destination
 */
async function externalOriginalArtifactOf({ moduleDir, attempt }) {
  const attemptId = textOf(attempt?.attemptId)
  const destination = externalArtifactDestinationOf({ moduleDir, attempt })
  const rootReal = await realModuleRootOf(moduleDir)
  const registeredRoot = resolveAbsolute(textOf(moduleDir))
  const rel = relative(registeredRoot, resolveAbsolute(destination))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    fail(`尝试 ${attemptId} 登记的原件目的地 ${destination} 不在这次调用的模块根里；`
      + '记录和现场对不上，先核对再收件')
  }
  const tail = rel.replaceAll('\\', '/')
  const subject = `尝试 ${attemptId} 登记的外部原件 ${destination}`
  const leaf = await provenPlainFileBelowOf({
    root: rootReal,
    tail,
    problemOf: (kind, path) => {
      if (kind === 'missing') {
        return `读不到${subject}的这一段（${path}）；先确认外部执行真的写到了登记的路径`
      }
      if (kind === 'link') {
        return `${subject} 在 ${path} 处是链接；外部原件必须是派发目录里的普通文件，不能从链接读到别处`
      }
      if (kind === 'not-file') {
        return `${subject} 不是普通文件（不能是链接、目录或已经不在）；不能当作原件收下`
      }
      return `${subject} 的上级 ${path} 不是目录；记录和现场对不上，先核对`
    }
  })
  const bytes = await readFile(leaf)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { path: destination, bytes, sha256, sha12: sha256.slice(0, 12) }
}

/**
 * The project root the module records for one Slice, or an empty string when it records none.
 * @param module - the module document or draft
 * @param slice - one Slice record
 * @returns the normalized project root as the records spell it
 */
function projectRootOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const own = textOf(slice?.workspace)
  const primary = textOf(module?.primaryWorkspace)
  const named = own !== '' && isPlainObject(workspaces[own])
    ? workspaces[own]
    : (isPlainObject(workspaces[primary]) ? workspaces[primary] : null)
  const workspace = named ?? Object.values(workspaces).find((item) => isPlainObject(item)) ?? null
  return textOf(workspace?.root)
}

/**
 * The caller and the root the host really saw, or the reason this call cannot act for the Lead.
 *
 * The check uses the host's own session service (`subagents.rootOf`) instead of the request: a child
 * session cannot file a dispatch or take a result for the Lead, and no tool parameter can claim
 * otherwise. A host without that service leaves the question unanswerable, and booking work nobody
 * authorized is worse than stopping, so the call stops with the reason. The root is only "the root of
 * this caller"; whether that root is authorized for this project is the authorization boundary's
 * question, never this one's.
 * @param context - action context (`exec.agent`, `subagents`)
 * @returns `{ caller, root, problem }`; `problem` is a Chinese sentence or null
 */
export async function leadCallerOf(context) {
  const agent = isPlainObject(context?.exec?.agent) ? context.exec.agent : null
  if (agent === null || textOf(agent.id) === '') {
    return { caller: null, root: null, problem: '这次调用没有宿主给出的调用者会话，无法核实是本项目 Lead 的调用；不登记也不收件' }
  }
  const service = context?.subagents
  if (service === null || service === undefined || typeof service.rootOf !== 'function') {
    return {
      caller: agent,
      root: null,
      problem: '宿主没有提供会话归属服务（subagents.rootOf），无法核实这是本项目 Lead 的调用；不登记也不收件'
    }
  }
  let root = null
  try {
    root = await service.rootOf(agent)
  } catch {
    return { caller: agent, root: null, problem: '宿主没能回答这次调用属于哪个根会话；先核实调用者，不登记也不收件' }
  }
  const rootId = textOf(root?.id) || textOf(root?.session?.id)
  if (rootId === '' || rootId !== textOf(agent.id)) {
    return {
      caller: agent,
      root: null,
      problem: '这次调用不是本项目 Lead 的根会话发起的：子智能体不能替 Lead 登记派发或收件'
    }
  }
  return { caller: agent, root, problem: null }
}

/**
 * The facts one authorization judgement is asked about: who calls, the normalized project and module,
 * the Slice, the plan generation, the policy in force and the authorization record the start wrote.
 * @param options - `{ call, module, slice, scope, grant }`; `grant` is `{ caller, root }`
 * @returns the facts object handed to the host boundary
 */
export function authorizationFactsOf({ call, module, slice, scope, grant }) {
  const policy = deliveryPolicyOf(slice) ?? {}
  return {
    caller: grant?.caller ?? null,
    root: grant?.root ?? null,
    moduleDir: textOf(call.moduleDir),
    projectRoot: projectRootOf(module, slice),
    moduleRevision: Number.isInteger(module?.revision) ? module.revision : null,
    sliceId: scope.sliceId,
    planGeneration: scope.planGeneration,
    policyId: textOf(policy.policyId),
    authorization: isPlainObject(policy.authorization) ? policy.authorization : null
  }
}

/**
 * Ask the host's own, read-only authorization boundary about these facts.
 *
 * The boundary is optional and is never installed by a regular session: only an isolated exercise (or
 * a host that really ships this seam) passes one in. Anything the boundary cannot answer is `unknown`,
 * and `unknown` never authorizes a write.
 * @param context - action context (`deliveryAuthorization`)
 * @param facts - the facts from `authorizationFactsOf`
 * @returns `'authorized' | 'unauthorized' | 'unknown'`
 */
export function authorizeWith(context, facts) {
  const judge = context?.deliveryAuthorization
  if (typeof judge !== 'function') return 'unknown'
  let answer
  try {
    // Deliberately synchronous: the same judgement runs inside the module write, where awaiting a host
    // or holding the lock for an external service is not allowed.
    answer = judge(facts)
  } catch {
    return 'unknown'
  }
  const state = typeof answer === 'string' ? answer.trim() : ''
  return state === 'authorized' || state === 'unauthorized' ? state : 'unknown'
}

/** The refusal that stops a call whose project authorization is missing or unreadable. */
export function authorizationProblemOf(state) {
  if (state === 'unknown') {
    return '宿主没有提供按项目核对生效授权的判据，没法确认这次调用有权限改动这一片的交付账；'
      + '先不登记也不收件，等宿主给出可核对的授权边界'
  }
  return '这次调用没有这一片生效的项目授权（用户授权的原话缺失、授权已失效，或调用者不是被授权方的 Lead）：'
    + '不登记也不收件'
}

/**
 * The admission check an external dispatch runs inside the module lock before it takes the start
 * permit, built on the same facts and rules as the built-in controlled dispatch.
 *
 * The grant that routed the call is not a lifetime permission and a registration is not a standing
 * invitation: the live project authorization, the step the Slice is really on, its dependencies, the
 * delivery policy and the task book bytes about to be handed to the external CLI are all judged again.
 * @param options - `{ moduleDir, sliceId, scope, grant, judge, prompt, expect }`; `judge` is the
 *   adapter's synchronous project-authorization judgement, `prompt` the bytes `verifyDispatchForRun`
 *   already read and verified
 * @returns `({ module, slice, attempt }) => reason`, an empty reason when the dispatch may proceed
 */
export function externalAdmissionOf({ moduleDir, sliceId, scope, grant, judge, prompt, expect = null } = {}) {
  return ({ module, slice, attempt } = {}) => {
    const state = authorizeWith({ deliveryAuthorization: judge }, authorizationFactsOf({
      call: { moduleDir }, module, slice, scope, grant
    }))
    if (state !== 'authorized') return authorizationProblemOf(state)
    const stage = dispatchStageOf(module, slice)
    if (stage === '') return `${sliceId} 现在这一阶段不新开派发；这次外部派发不再交给执行器`
    if (stage !== textOf(attempt?.stage)) {
      return `${sliceId} 现在这一阶段是「${stage}」，这次尝试登记的是「${textOf(attempt?.stage)}」；`
        + '阶段变了就不再交给执行器，先核对记录'
    }
    const dependency = dispatchDependencyProblemOf(module, sliceId)
    if (dependency !== null) return dependency
    const livePolicyId = textOf(deliveryPolicyOf(slice)?.policyId)
    if (livePolicyId !== textOf(attempt?.policyId)) {
      return `尝试 ${textOf(attempt?.attemptId)} 的交付政策在这次派发之后变了；不按旧政策交给执行器`
    }
    const wantedSha12 = textOf(attempt?.taskBookSha12).toLowerCase()
    if (wantedSha12 === '' || !externalTaskBookMatches(String(prompt ?? ''), wantedSha12)) {
      return `尝试 ${textOf(attempt?.attemptId)} 登记的任务书和这次要交给执行器的字节对不上；`
        + '任务书在登记之后改过，这次不能按旧版本交给执行器'
    }
    if (textOf(expect?.dispatchId) !== '' && textOf(expect?.dispatchId) !== textOf(externalDispatchOf(attempt)?.dispatchId)) {
      return `尝试 ${textOf(attempt?.attemptId)} 登记的外部派发和这次调用要用的派发不是同一个；不交给执行器`
    }
    // The same registered input version the built-in channel checks: an external dispatch registered
    // against an input that moved on is not handed to the runner either.
    const versionProblem = inputVersionProblemOf(module, slice, attempt)
    if (versionProblem !== '') return versionProblem
    if (isPlainObject(attempt?.startPermit)) {
      return `尝试 ${textOf(attempt?.attemptId)} 的启动资格已经用掉；同一号不会再交给执行器第二次`
    }
    return ''
  }
}

/**
 * The registered scope digest an artifact provenance answer is bound to.
 *
 * The bytes are read before the write, so the answer has to name exactly this attempt, this original
 * destination, this plan generation, this policy and this host run. The write compares the same digest
 * against the live record: a record that changed in between cannot reuse an answer about other bytes.
 * @param attempt - one attempt record
 * @param run - the host run the caller has verified, or null
 * @returns a stable digest string
 */
function provenanceIdentityOf(attempt, run = null) {
  const recorded = isPlainObject(attempt?.hostStart) ? hostRunOf(attempt.hostStart) : null
  const effective = recorded ?? hostRunOf(run)
  const publish = isPlainObject(attempt?.verifiedPublish) ? attempt.verifiedPublish : null
  return digestOf({
    attemptId: textOf(attempt?.attemptId),
    artifactPath: textOf(attempt?.artifactPath),
    planGeneration: Number.isInteger(attempt?.planGeneration) ? attempt.planGeneration : null,
    policyId: textOf(attempt?.policyId),
    taskBookPath: textOf(attempt?.taskBookPath),
    taskBookSha12: textOf(attempt?.taskBookSha12),
    runId: effective?.runId ?? '',
    publish: publish === null
      ? null
      : {
        artifactPath: textOf(publish.artifactPath),
        sha256: textOf(publish.sha256).toLowerCase(),
        runId: textOf(publish.runId),
        companionRecorded: Object.hasOwn(publish, 'companion'),
        companion: isPlainObject(publish.companion)
          ? {
            path: textOf(publish.companion.path),
            sha256: textOf(publish.companion.sha256).toLowerCase()
          }
          : null
      }
  })
}

/**
 * Ask the host's trusted publish record whether these bytes really were published by this execution.
 * @param options - `{ context, call, module, slice, attempt, result, scope, run }`
 * @returns `'matched' | 'mismatch' | 'unknown'`
 */
async function provenanceOf({ context, call, module, slice, attempt, result, scope, run }) {
  const seam = context?.deliveryArtifactProvenance
  if (typeof seam !== 'function') return 'unknown'
  const hostRun = isPlainObject(attempt?.hostStart) ? hostRunOf(attempt.hostStart) : null
  const effective = hostRun ?? hostRunOf(run)
  const facts = {
    moduleDir: textOf(call.moduleDir),
    projectRoot: projectRootOf(module, slice),
    sliceId: scope.sliceId,
    planGeneration: scope.planGeneration,
    attemptId: textOf(attempt?.attemptId),
    taskId: textOf(attempt?.taskId),
    channel: textOf(attempt?.channel),
    role: textOf(attempt?.role),
    taskBookPath: textOf(attempt?.taskBookPath),
    taskBookSha12: textOf(attempt?.taskBookSha12),
    policyId: textOf(attempt?.policyId),
    run: effective === null
      ? null
      : {
        parentSessionId: effective.parentSessionId,
        childId: effective.childId,
        runId: effective.runId,
        messageId: effective.messageId
      },
    artifactPath: result.path,
    sha256: result.sha256
  }
  let answer
  try {
    answer = await seam(facts)
  } catch {
    return 'unknown'
  }
  const state = typeof answer === 'string' ? answer.trim() : ''
  return state === 'matched' || state === 'mismatch' ? state : 'unknown'
}

/** Whether two result records name the same path, without throwing on a path that cannot be resolved. */
function sameResultPathOf(left, right) {
  const leftPath = textOf(left?.path)
  const rightPath = textOf(right?.path)
  if (leftPath === '' || rightPath === '') return false
  try {
    return pathKey(leftPath) === pathKey(rightPath)
  } catch {
    return false
  }
}

/**
 * Whether these exact bytes are already recorded for this attempt at this very path, so the answer
 * needs no host.
 *
 * Same bytes under another path are not a repeat: a caller that hands in a different file must be
 * refused instead of being answered as if it were the recorded original.
 */
function recordedResultOf(attempt, result) {
  const same = (item) => sameResult(item, result) && sameResultPathOf(item, result)
  if (textOf(attempt?.status) === RECEIVED_STATUS && same(attempt.result)) return true
  const late = Array.isArray(attempt?.lateReceipts) ? attempt.lateReceipts : []
  return late.some(same)
}

/**
 * Drop a start answer whose run belongs to another Slice or another plan.
 *
 * A host adapter that answers from a table of runs can name a run this Slice never registered; the
 * attempt number alone repeats with every Slice and every plan, so the scope has to match before a run
 * is recorded as this attempt's start.
 * @param answer - `{ state, run, tool }` from the host seam
 * @param scope - `{ sliceId, planGeneration }` this call works under
 * @returns the same answer, or `unknown` when the run is out of scope
 */
function scopedHostAnswer(answer, scope) {
  if (answer.state !== 'started' || answer.run === null) return answer
  const run = answer.run
  if (run.sliceId !== '' && run.sliceId !== textOf(scope.sliceId)) return { state: 'unknown', run: null, tool: '' }
  if (run.planGeneration !== null && run.planGeneration !== scope.planGeneration) {
    return { state: 'unknown', run: null, tool: '' }
  }
  return answer
}

/**
 * The session one `register` call records, refusing a name that is not the session making the call.
 *
 * The dispatch belongs to the conversation that ran this action; a caller that types another session
 * in could otherwise file somebody else's dispatch as its own attempt, and the start binding would
 * then look for the wrong parent. Only a host that cannot name the calling session falls back to the
 * parameter.
 * @param call - tool parameters
 * @param context - action context (`exec.agent.id` names the calling session)
 * @returns the session id the attempt records
 */
function registeredSessionOf(call, context) {
  const caller = textOf(context?.exec?.agent?.id)
  const given = textOf(call.session)
  if (caller === '') return given
  if (given !== '' && given !== caller) {
    fail('登记的会话必须是调用这次动作的会话，别的会话的派发不能算作它的尝试；'
      + `这次调用来自会话 ${caller}，参数里写的是 ${given}`)
  }
  return caller
}

/**
 * The task book one `register` call names, checked against the bytes really on disk.
 *
 * A wrong fingerprint would silently turn every later start binding into "unknown" and stop the whole
 * protocol without a single error, so a register that names a task book has to prove it: the file must
 * be readable and the caller's value has to be the fingerprint that really belongs to those bytes. The
 * bytes are read once and judged by the one shared resolver, which knows how each writer issues a book:
 * the built-in stages' semantic fingerprint (the same value the receipt checks expect), the external
 * trailer rule, or - for a plain file nobody issued - the whole-file SHA-256 prefix older callers used.
 * The record keeps both the semantic value and the full byte digest, so a later dispatch can prove it
 * hands over exactly these bytes and not just a value quoted somewhere.
 * @param call - tool parameters (`taskBookPath`, `taskBookSha12`)
 * @returns `{ path, sha12, fileSha256, kind }` as the attempt records them
 */
async function verifiedTaskBookOf(call) {
  const path = textOf(call.taskBookPath)
  const sha12 = textOf(call.taskBookSha12)
  if (path === '' && sha12 === '') return { path: '', sha12: '', fileSha256: '', kind: '' }
  if (path === '' || sha12 === '') {
    fail('参数 taskBookPath 和 taskBookSha12 要么都传，要么都不传：只传一个就没法核对任务书')
  }
  const file = resolveAbsolute(path)
  let bytes
  try {
    bytes = await readFile(file)
  } catch (error) {
    fail(`读不到这次派发的任务书 ${file}（${error?.code ?? error?.message ?? '未知错误'}）；`
      + '任务书指纹对不上，可能改过或指错文件，先核对路径再登记')
  }
  const issue = taskBookIssueOf(bytes, { channel: 'builtin' })
  if (issue.problem !== undefined) {
    fail(`这次登记的任务书不能收：${issue.problem}（${file}）；先核对文件再登记`)
  }
  const claimed = sha12.toLowerCase()
  // The issued semantic value is what the whole protocol quotes from here on; the full-file prefix stays
  // accepted so a caller that read the bytes itself (or an older record's spelling) still registers the
  // very same file - never a different version of it.
  if (claimed !== issue.sha12 && claimed !== issue.fileSha256.slice(0, 12)) {
    fail(`任务书指纹对不上（参数是 ${sha12}，文件签发的是 ${issue.sha12}，整文件字节是 `
      + `${issue.fileSha256.slice(0, 12)}），可能改过或指错文件；`
      + '这种情况下后面每一次启动绑定都会回「未知」，先核对路径和指纹再登记')
  }
  return { path, sha12: issue.sha12, fileSha256: issue.fileSha256, kind: issue.kind }
}

/**
 * The event one action call describes; verified inputs are prepared here, never inside the pure function.
 * @param call - tool parameters
 * @param context - action context
 * @param stage - the stage the server derived for a `register`, or '' to use the parameter
 * @returns the event object the pure function applies
 */
async function eventOf(call, context, stage = '') {
  const op = textOf(call.op)
  if (!ATTEMPT_OPS.includes(op)) fail(`参数 op 必须是 ${ATTEMPT_OPS.join(' / ')} 之一`)
  const at = nowTextOf(context)
  const base = { op, at, taskId: textOf(call.taskId), attemptId: textOf(call.attemptId) }
  if (op === 'register') {
    const taskBook = await verifiedTaskBookOf(call)
    return {
      ...base,
      requestId: textOf(call.requestId),
      role: textOf(call.role),
      stage: textOf(stage) || textOf(call.stage),
      part: call.part,
      round: call.round,
      taskBookPath: taskBook.path,
      taskBookSha12: taskBook.sha12,
      taskBookFileSha256: taskBook.fileSha256,
      taskBookKind: taskBook.kind,
      session: registeredSessionOf(call, context),
      channel: textOf(call.channel) || 'builtin'
    }
  }
  if (op === 'started' || op === 'cancel') {
    const answer = await hostAnswerOf(context, call)
    return { ...base, startState: answer.state, hostRun: answer.run, executionTool: answer.tool }
  }
  return base
}

/** Put the applied slice back into the module draft the store is about to publish. */
function replaceSliceOf(draft, nextSlice) {
  const slices = Array.isArray(draft?.slices) ? draft.slices : []
  const index = slices.findIndex((item) => textOf(item?.id) === textOf(nextSlice?.id))
  if (index < 0) fail('这一片在写回时找不到了；重新读一次状态后再调用')
  // This action records attempts only: a Slice status change here would mean a stage advanced by
  // accident, which is exactly what the action must never do.
  if (textOf(slices[index].status) !== textOf(nextSlice.status)) {
    fail('内部错误：登记交付尝试不能改变 Slice 状态')
  }
  slices[index] = nextSlice
}

/** One Chinese summary line about what the call really changed. */
function textOfAnswer({ op, event, view, changed }) {
  const shown = view.attemptId ?? (view.attempt?.attemptId || '')
  if (op === 'register') {
    const id = view.attempts.find((item) => item.requestId === textOf(event.requestId))?.attemptId ?? ''
    if (!changed) return `这次登记已经记过：重试键 ${textOf(event.requestId)} 复用了原来的尝试 ${id}，没有重复预占额度。`
    const budget = view.budget
    const recorded = view.attempts.find((item) => item.attemptId === id)
    const artifactPath = recorded?.artifactPath ?? ''
    if (recorded?.channel === EXTERNAL_CHANNEL) {
      return `已登记外部交付尝试 ${id}（任务 ${textOf(event.taskId)}，阶段 ${recorded.stage || textOf(event.stage) || '没写'}，`
        + `派发 ${recorded.dispatchId || '没记下'}），预占 1 次派发；`
        + `当前额度：已预占 ${budget.reserved} 次、已耗 ${budget.spent} 次、上限 ${budget.limit} 次。`
        + `这一次尝试的原件目的地是：${artifactPath || '（没有记录）'}；`
        + '下一步：把 slice-start / review-render 返回的 externalDispatch.args 原样交给 external_agent_run'
        + '（其中的 sliceDispatch 不要改，尤其不要换派发编号）；执行和宿主发布之后用 receive 收原件，'
        + '再用 design-ingest / review-ingest 解释内容。'
    }
    return `已登记交付尝试 ${id}（任务 ${textOf(event.taskId)}，阶段 ${recorded?.stage || textOf(event.stage) || '没写'}），`
      + '预占 1 次派发；'
      + `当前额度：已预占 ${budget.reserved} 次、已耗 ${budget.spent} 次、上限 ${budget.limit} 次。`
      + `这一次尝试的原件目的地是：${artifactPath || '（没有记录）'}；`
      + '返回里的 dispatchMessage 就是这次派发的规范消息（尝试编号、任务书路径和指纹、原件目的地），'
      + '原样发给子智能体即可；换会话或手写时也要写齐这四样；'
      + '宿主按这条消息的身份和这四项内容核对启动，少写或写错任一项都只算「不明」。'
  }
  if (!changed) {
    if (op === 'receive') return `尝试 ${shown} 的这份结果已经收过（同一份字节），这次没有改动记录。`
    if (op === 'reconcile') return '记录与重建出来的视图一致，这次不需要改动。'
    return `这次 ${op} 事件没有带来新的变化，记录不变。`
  }
  if (op === 'started') {
    const startState = view.attempt?.startState
    if (startState === 'started') {
      const runId = view.attempt?.hostRunId ?? ''
      return `已记录交付尝试 ${shown} 的实际启动（宿主运行 ${runId || '没记下'}），预占转为已耗；它现在是在途尝试。`
    }
    return `交付尝试 ${shown} 的启动情况还不清楚：宿主没有给出可核对的运行记录，预占继续保留，没有转成已耗；`
      + '先核对宿主和现场，确认之前不要重复派发。'
  }
  if (op === 'receive') {
    if (view.attempt?.status === 'received') {
      return `已收下交付尝试 ${shown} 的结果（${view.attempt.result?.path ?? '路径已记下'}）；`
        + '原件路径、字节、宿主可信发布记录和同号启动都对得上，预占转为已耗，启动时间仍按宿主记录留空。'
    }
    const closedStatus = view.attempt?.status === 'cancelled' || view.attempt?.status === 'replaced'
    const lateReason = textOf(view.attempt?.lateReceiptReason)
    if (!closedStatus && (view.attempt?.lateReceipts ?? 0) > 0) {
      if (lateReason === 'suspended' || lateReason === 'suspended-late') {
        return `尝试 ${shown} 所在的片正在挂起或已按挂起收口：这份经核实的回执只作历史记了一次，没有接纳为当前结果；`
          + '状态、预算、任务交付和提醒都没有被这次收件推进，同一份原件重送不会重复记；'
          + '恢复后要重派请用同一个 taskId 登记新的尝试。'
      }
      const why = lateReason === 'task-book-changed'
        ? '任务书在登记之后改过了'
        : '当前候选、实施基准或论证输入版本已经变了'
      return `尝试 ${shown} 交回的这份原件只作历史记了一次，没有接纳为这次交付的结果：${why}。`
        + '收件前的归属和宿主发布记录都对得上，但版本已经不是当期这一版，所以当前候选、额度和其他尝试的提醒都没有动；'
        + '同一份原件重送不会重复记，要按现在这一版交付请重新派发并登记新的尝试。'
    }
    const closed = `尝试 ${shown} 已经结束（${view.attempt?.status ?? '已关闭'}）`
    const lateCount = view.attempt?.lateReceipts ?? 0
    if (lateCount > 1) {
      return `${closed}：这次是另一份字节，只作第 ${lateCount} 条迟到历史记下，`
        + '不替换已收的结果，也不动当前候选。'
    }
    return `${closed}；这份回执能对上这一次尝试，只作迟到历史记下，不接纳为产物。`
  }
  if (op === 'cancel') {
    const attempt = view.attempt
    if (textOf(attempt?.releasedAt) !== '') {
      return `已关闭的交付尝试 ${shown} 这次证实没有启动：预占已释放，额度回到可用。`
    }
    if (attempt?.reserved === true) {
      return `已关闭交付尝试 ${shown}，但启动情况不明，预占没有释放，额度仍算占用。`
    }
    if (attempt?.startState === 'not-started') {
      return `已关闭交付尝试 ${shown}：宿主证实它没有启动，预占已经释放。`
    }
    return `已关闭交付尝试 ${shown}：它已经启动，额度不退。`
  }
  if (op === 'reconcile') {
    const lines = [`已按记录重建交付尝试的任务指针和额度视图（${view.attempts.length} 次尝试，`
      + `已预占 ${view.budget.reserved} 次、已耗 ${view.budget.spent} 次、上限 ${view.budget.limit} 次）。`]
    for (const note of view.notes) lines.push(note)
    return lines.join('\n')
  }
  return '交付尝试记录已更新。'
}

/**
 * Hand the metrics observer the one run the host already bound to a delivery attempt.
 *
 * The text of a dispatch message is not evidence here: the observer only takes a binding whose run
 * identity is exactly the one the published module record keeps for this attempt. A booking without a
 * trusted run, or an external channel whose mapping is not connected yet, is left unbound and shows up
 * as a missing observation instead of being guessed from a role, a time or a name.
 * @param context - action context (`metrics` observer)
 * @param options - `{ moduleDir, module, sliceId, attemptId }`; `module` is the published document
 */
function bindDeliveryRun(context, { moduleDir, module, sliceId, attemptId }) {
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => textOf(item?.id) === textOf(sliceId)) ?? null
  const attempt = (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
    .find((item) => textOf(item?.attemptId) === textOf(attemptId)) ?? null
  if (attempt === null) return
  // Only an attempt that is still out may be bound to a run: a repeated start of a finished attempt
  // must not ask the observer to bind it again, and must not leave a missing-evidence mark on work
  // that already answered.
  if (textOf(attempt.status) !== 'running') return
  const channel = textOf(attempt.channel)
  if (channel !== '' && channel !== 'builtin') return
  if (!hasTrustedStart(attempt)) return
  const run = isPlainObject(attempt.hostStart) ? attempt.hostStart : null
  if (run === null) return
  registerRoleDispatch(context, {
    moduleDir,
    module,
    sliceId: textOf(sliceId),
    role: textOf(attempt.role),
    stage: textOf(attempt.stage),
    part: attempt.part ?? null,
    round: Number.isInteger(attempt.round) ? attempt.round : null,
    deliveryAttemptId: textOf(attempt.attemptId),
    deliveryTaskId: textOf(attempt.taskId),
    deliveryRun: {
      parentSessionId: textOf(run.parentSessionId),
      childId: textOf(run.childId),
      runId: textOf(run.runId),
      messageId: textOf(run.messageId),
      observedAt: textOf(run.observedAt)
    },
    at: textOf(attempt.startedAt) || nowTextOf(context)
  })
}

/**
 * The read-only premises the second reminder write re-checks on the fresh draft.
 *
 * The first write asked the host authorization boundary; the reminder record is a second write of the
 * same module, so it asks the same boundary again, synchronously and without a side effect, with the
 * facts the draft really holds now. It is handed to the reminder module as a closure: a caller cannot
 * pass a premise through tool parameters, and the boundary cannot be skipped by a different caller.
 * @param options - `{ context, call, scope, grant }` of the action that committed the attempt
 * @returns the synchronous premise check
 */
function reminderPremisesOf({ context, call, scope, grant }) {
  return ({ module, slice }) => {
    if (grant === null) {
      throw new Error('这次写回在入口核对授权时还没有要改的记录，现在需要补记到点提醒；重新调用一次')
    }
    const state = authorizeWith(context, authorizationFactsOf({ call, module, slice, scope, grant }))
    if (state !== 'authorized') throw new Error(authorizationProblemOf(state))
  }
}

/**
 * The observation and reminder side of one committed attempt action.
 *
 * The attempt record is already published when this runs, so nothing here may fail the action: a
 * missing scheduler, a refused timer or a failed write of the timer only adds a sentence, and the
 * reported revision follows the newest successful write so a caller never has to guess. A reminder is
 * arranged only when this very attempt number got its first trusted start in this action; receiving or
 * closing it cancels the timer stored on that same number and nothing else. Both second writes take the
 * caller's authorization premise as an internal closure.
 * @param options - `{ answer, module, moduleDir, sliceId, op, event, context, firstStart, call, scope,
 *   grant }`
 * @returns the answer with `reminder` and the newest revision
 */
async function withAttemptObservation({
  answer, module, moduleDir, sliceId, op, event, context, firstStart, call, scope, grant, receiveOutcome = 'none'
}) {
  if (op !== 'started' && op !== 'receive' && op !== 'cancel') return answer
  const attemptId = textOf(event?.attemptId)
  if (attemptId === '') return answer
  // A receipt that was only kept as history did not settle this attempt: its reminder belongs to the
  // attempt that is still out, so it stays exactly where it is.
  if (op === 'receive' && receiveOutcome === 'history') return answer
  const agent = context?.exec?.agent
  if (op === 'started') {
    // The observer only takes the run the published record really bound: a delivery it cannot attribute
    // stays a gap in the statistics instead of being guessed from text.
    bindDeliveryRun(context, { moduleDir, module, sliceId, attemptId })
    if (firstStart !== true) return answer
  }
  const confirm = reminderPremisesOf({ context, call, scope, grant })
  let outcome
  try {
    outcome = op === 'started'
      ? await armAttemptReminder({
        moduleDir,
        module,
        sliceId,
        attemptId,
        committedRevision: module.revision,
        context,
        agent,
        confirm
      })
      : await cancelAttemptReminder({ moduleDir, module, sliceId, attemptId, context, agent, confirm })
  } catch (error) {
    outcome = { state: 'failed', attemptId, reason: String(error?.message ?? error ?? '未知错误') }
  }
  const text = attemptReminderNote(outcome)
  return {
    ...answer,
    reminder: {
      state: textOf(outcome?.state),
      attemptId,
      ...(textOf(outcome?.scheduleId) === '' ? {} : { scheduleId: textOf(outcome.scheduleId) }),
      ...(textOf(outcome?.fireAt) === '' ? {} : { fireAt: textOf(outcome.fireAt) }),
      ...(Number.isInteger(outcome?.limit) ? { limit: outcome.limit } : {}),
      ...(textOf(outcome?.reason) === '' ? {} : { reason: textOf(outcome.reason) }),
      ...(outcome?.rolledBack === true ? { rolledBack: true } : {}),
      ...(textOf(outcome?.rollbackReason) === '' ? {} : { rollbackReason: textOf(outcome.rollbackReason) })
    },
    ...(Number.isInteger(outcome?.revision) ? { revision: outcome.revision } : {}),
    text: text === null ? answer.text : `${answer.text}\n${text}`
  }
}

/**
 * The `delivery-attempt` action.
 *
 * The pilot switch and the protocol record are both required: a call with no pilot injection, or a call
 * on a Slice without the team delivery record, stops with a sentence instead of being silently ignored.
 * Every write goes through `updateModule` with the revision that was read; a version conflict makes the
 * call read again and judge the event against the fresh records, so nothing is overwritten and no
 * already-landed step is played a second time. The project authorization, the plan generation, the
 * Slice terminal state, the start prerequisites and the receipt's trusted publish record are all judged
 * again inside that write - the authorization boundary is asked synchronously there too - so an entrance
 * decision the host has taken back in the meantime never reaches the records.
 * @param call - tool parameters (`moduleDir`, `sliceId`, `op`, and the fields the operation needs)
 * @param context - action context (`deliveryPilot`, `deliveryAttemptStart`, `deliveryAuthorization`,
 *   `deliveryArtifactProvenance`, `now`, `exec`)
 * @returns the action result with `view` and a Chinese summary
 */
/**
 * The identity fields of one external dispatch record that a registration freezes.
 * @param record - one `designDispatch` / review `dispatch` / arbitration record
 * @returns a stable JSON text of the identity
 */
function externalRecordIdentityOf(record) {
  if (!isPlainObject(record)) return ''
  return JSON.stringify({
    dispatchId: textOf(record.dispatchId),
    role: textOf(record.role),
    taskBookPath: textOf(record.taskBookPath),
    sha12: textOf(record.sha12).toLowerCase(),
    outDir: textOf(record.outDir),
    sessionId: textOf(record.sessionId),
    part: record.part ?? null,
    round: Number.isInteger(record.round) ? record.round : null,
    check: record.check ?? null,
    commit: textOf(record.commit),
    contractAsOf: record.contractAsOf ?? null,
    cli: textOf(record.cli),
    model: textOf(record.model),
    effortLevel: textOf(record.effortLevel),
    ingestedAt: record.ingestedAt ?? null
  })
}

/**
 * Why one external registration may no longer be written against the live records, or ''.
 *
 * A registration is about one dispatch the server derived at entry: the same dispatch record has to
 * still be the open one for this step, with the same task book, policy, CLI, model and effort, and no
 * other attempt may have been bound to it. The check runs again under the module write, so a dispatch
 * replaced or started in between stops the registration instead of being adapted.
 * @param slice - the Slice in the draft
 * @param plan - the plan taken by `externalDispatchPlanOf`
 * @param event - the registration event (for the retry key)
 * @returns a Chinese sentence, or ''
 */
function externalRegisterGuardOf(slice, plan, event) {
  const { record } = dispatchRecordOf(slice, plan.role, plan.dispatchId)
  if (record === null) {
    return `这次派发 ${plan.dispatchId} 的记录在登记期间不见了；先核对当前这一步，不要按旧记录登记`
  }
  if (record.ingestedAt != null) {
    return `这次派发 ${plan.dispatchId} 已经收过件了，不能再登记交付尝试；要新尝试请重新派发`
  }
  if (externalRecordIdentityOf(record) !== externalRecordIdentityOf(plan.record)) {
    return `这次派发 ${plan.dispatchId} 的记录在登记期间改过了（任务书、政策、CLI/模型、会话或收件状态对不上）：`
      + '不按旧身份登记，重新读一次状态后再登记'
  }
  const requestId = textOf(event?.requestId)
  const taskId = textOf(event?.taskId)
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const other = attempts.find((attempt) => textOf(externalDispatchOf(attempt)?.dispatchId) === plan.dispatchId
    && !(textOf(attempt.requestId) === requestId && textOf(attempt.taskId) === taskId))
  if (other !== undefined) {
    return `这次派发 ${plan.dispatchId} 已经被尝试 ${textOf(other.attemptId)} 占用；同一个派发只能对应一个尝试`
  }
  return ''
}

/**
 * The receive event of one external attempt: the registered destination, the one verified byte set, the
 * current-dispatch check and the host publication record, all bound to this very attempt.
 *
 * The call identity, the explicit `resultPath` and the destination the registration generated are
 * checked before any content is read, so a call that names another file is refused instead of being
 * answered from the attempt's own original. Only a repeated delivery of the same recorded path and the
 * same bytes is a no-op; another file is never mistaken for it. A new receipt then goes through the
 * existing dispatch receipt check with that one byte set, and only after the dispatch record is still
 * the current one is the host asked whether it really published these bytes for this run.
 * @param options - `{ call, context, moduleDir, module, slice, scope, at, attempt, session }`
 * @returns the event the existing apply path consumes
 */
async function externalReceiveEventOf({
  call, context, moduleDir, module, slice, scope, at, attempt, session
}) {
  if (textOf(call.receipt) !== '') {
    fail('外部通道只收 external_agent_run 返回的 resultPath，不收内置子智能体的回执')
  }
  const adapter = context?.deliveryExternal
  if (!isPlainObject(adapter) || typeof adapter.provenance !== 'function') {
    fail('外部通道没有安装受信的外部适配（deliveryExternal）：收件不能核对宿主发布，先停下说明；'
      + '请核对宿主是否已接入受信外部通道能力，并确认普通 V2 安装的 p4ClientPath / p4PreRegister 配置已完成')
  }
  const attemptId = textOf(attempt.attemptId)
  if (textOf(attempt.session) !== textOf(session)) {
    fail(`尝试 ${attemptId} 登记的会话不是这次调用的会话：别的会话不能冒收这次外部派发的凭据`)
  }
  const dispatch = externalDispatchOf(attempt)
  if (dispatch === null) fail(`尝试 ${attemptId} 没有登记外部派发身份，记录已经损坏`)
  const wantedPath = textOf(call.resultPath)
  if (wantedPath === '') fail('外部结果必须用 external_agent_run 返回的 resultPath 收件，不能直接读旧文件')
  // The call has to name the one destination the registration generated. This is judged before any
  // byte is read, so a repeated call for another file cannot be answered as if it were the original.
  const registeredPath = textOf(attempt.artifactPath)
  if (registeredPath === '' || pathKey(registeredPath) !== pathKey(wantedPath)) {
    fail(`这次交回的 ${wantedPath} 不是尝试 ${attemptId} 登记的原件目的地 ${registeredPath || '（没登记）'}；`
      + '外部结果只收这次派发目录里那一个原件')
  }
  const status = textOf(attempt.status)
  const identity = {
    attemptId,
    taskBookSha12: textOf(attempt.taskBookSha12).toLowerCase(),
    policyId: textOf(attempt.policyId),
    planGeneration: Number.isInteger(attempt.planGeneration) ? String(attempt.planGeneration) : '',
    artifactPath: registeredPath
  }
  // One proven path chain and one content read: the same bytes serve the receipt check, the host
  // publication credential and the accounting, so a swap between two reads cannot split them.
  const original = await externalOriginalArtifactOf({ moduleDir, attempt })
  const recorded = recordedResultOf(attempt, {
    path: original.path, sha256: original.sha256, sha12: original.sha12
  })
  if (recorded) {
    return {
      op: 'receive',
      at,
      taskId: textOf(call.taskId),
      attemptId,
      receipt: { path: original.path, sha256: original.sha256, sha12: original.sha12 },
      receiptIdentity: identity,
      startState: 'unknown',
      hostRun: null,
      artifactProvenance: 'recorded',
      provenanceIdentity: provenanceIdentityOf(attempt, null)
    }
  }
  const result = await externalResultOf({
    moduleDir, module, slice, attempt, resultPath: wantedPath, original
  })
  const run = externalRunOf(attempt)
  const publish = externalPublishOf(attempt)
  const closed = status === 'cancelled' || status === 'replaced'
  if (!closed) {
    const { record, review } = dispatchRecordOf(slice, textOf(attempt.role), dispatch.dispatchId)
    if (record === null) {
      fail(`这次外部派发 ${dispatch.dispatchId} 的记录不在了：收件凭据没有对应的派发，不能收`)
    }
    assertRecordCurrent({
      module,
      slice,
      role: textOf(attempt.role),
      record,
      review,
      config: context?.config,
      sessionId: session
    })
  }
  // Where the host record is looked up is decided by the attempt's own verified run, never by a job
  // id the caller or the receipt could pick: a record of another job cannot answer for this attempt.
  const provenance = await adapter.provenance({
    moduleDir,
    projectRoot: projectRootOf(module, slice),
    sliceId: scope.sliceId,
    planGeneration: scope.planGeneration,
    attemptId,
    dispatchId: dispatch.dispatchId,
    jobId: textOf(run?.jobId),
    session: textOf(attempt.session),
    artifactPath: original.path,
    sha256: result.sha256,
    role: textOf(attempt.role),
    taskId: textOf(attempt.taskId),
    channel: EXTERNAL_CHANNEL,
    taskBookPath: textOf(attempt.taskBookPath),
    taskBookSha12: textOf(attempt.taskBookSha12),
    policyId: textOf(attempt.policyId),
    cli: textOf(publish?.cli) || textOf(dispatch.cli),
    run: run === null
      ? null
      : { jobId: run.jobId, session: run.session, cli: run.cli, startedAt: run.startedAt }
  })
  const problem = artifactProvenanceProblemOf({ state: provenance, result, attempt })
  if (problem !== '') fail(problem)
  return {
    op: 'receive',
    at,
    taskId: textOf(call.taskId),
    attemptId,
    receipt: { path: result.path, sha256: result.sha256, sha12: result.sha12 },
    receiptIdentity: identity,
    startState: 'unknown',
    hostRun: null,
    artifactProvenance: provenance,
    provenanceIdentity: provenanceIdentityOf(attempt, null)
  }
}

export async function deliveryAttempt(call, context) {
  if (context?.deliveryPilot !== true) {
    fail('delivery-attempt 需要宿主打开受控交付尝试通道（deliveryPilot）：这次调用没有打开；'
      + '请核对宿主是否已接入普通 V2 正式宿主缝并配置 p4ClientPath / p4PreRegister，'
      + '或按现有动作继续，不要用这个动作登记交付尝试')
  }
  const sliceId = textOf(call.sliceId)
  if (sliceId === '') fail('delivery-attempt 需要 sliceId')
  const op = textOf(call.op)
  if (!ATTEMPT_OPS.includes(op)) fail(`参数 op 必须是 ${ATTEMPT_OPS.join(' / ')} 之一`)
  if (op !== 'register' && op !== 'reconcile' && textOf(call.attemptId) === '') {
    fail(`op ${op} 需要 attemptId：先按返回的编号找到这次尝试`)
  }
  const moduleDir = String(call.moduleDir ?? '')
  // One read before any host question or artifact byte: the record the write would land on decides
  // which attempt the receipt belongs to, and a receipt is only read after that attribution.
  const firstModule = await readModule(moduleDir)
  refuseClosedModule(firstModule)
  // A Slice being suspended or suspended only allows controlled wrap-up of attempts that existed before
  // the stop, and the interrupting Slice only after the stop is proved; a new registration is never a
  // wrap-up, so it is refused before the protocol record is even read.
  const suspendedProblem = suspensionProblemOf(firstModule, {
    action: 'delivery-attempt', sliceId, params: { ...call, op }
  })
  if (suspendedProblem !== null) fail(suspendedProblem)
  const firstSlice = protocolSliceOf(firstModule, sliceId)
  const scope = { sliceId: textOf(firstSlice.id), planGeneration: generationOf(firstModule) }
  const at = nowTextOf(context)
  // A new registration or the start of a registered-but-not-started attempt is an advancing step: a
  // blocking revert journal of this Slice or of one of its dependencies stops it before any work. The
  // same rule is asked again inside the module write lock (beforeSelect) below. In-flight wrap-up
  // (receive / cancel / reconcile) is deliberately left alone.
  if (op === 'register' || op === 'started') {
    const journalProblem = await revertJournalGateProblemOf({
      moduleDir, module: firstModule, slice: firstSlice, sliceId, dependencies: true
    })
    if (journalProblem !== null) fail(journalProblem)
  }
  // What a new registration stands for: the step the Slice is really on, derived by the server. A caller
  // may repeat it, but it cannot replace it, and a step that opens no dispatch is refused instead of
  // being accepted just because it is not a terminal state.
  let entryStage = ''
  let registerStep = null
  if (op === 'register') {
    ensureSliceTakesNewWork(firstSlice, sliceId)
    entryStage = dispatchStageOf(firstModule, firstSlice)
    if (entryStage === '') fail(noDispatchStageProblemOf(firstSlice, sliceId))
    const requestedStage = textOf(call.stage)
    if (requestedStage !== '' && requestedStage !== entryStage) {
      fail(stageMismatchProblemOf({ sliceId, requestedStage, derivedStage: entryStage }))
    }
    if ((textOf(call.channel) || 'builtin') === 'builtin') {
      registerStep = registerReissueStepOf({ module: firstModule, slice: firstSlice, entryStage, call })
    }
  }
  const callerSession = textOf(context?.exec?.agent?.id)
  // An interrupting Slice may register a writer only with the trusted isolation proof bound to this very
  // interruption: the dedicated registered workspace root and the common trusted baseline. The shared
  // main workspace is never a ready independent area.
  let interruptProofFacts = null
  if (op === 'register' && interruptionStateOf(firstSlice) !== null) {
    const factsOf = context?.deliveryWriterGateFactsOf
    if (typeof factsOf !== 'function') {
      fail('插队片登记写者需要受信宿主的隔离写域证明（deliveryWriterGateFactsOf 未接入）：不能在共享主工作区登记')
    }
    try {
      interruptProofFacts = await factsOf({
        moduleDir,
        module: firstModule,
        slice: firstSlice,
        planGeneration: generationOf(firstModule),
        sliceId,
        session: callerSession,
        taskId: textOf(call.taskId),
        requestId: textOf(call.requestId),
        attemptId: '',
        phase: 'register'
      })
    } catch (error) {
      fail(`读不到插队片的受信隔离证明（${String(error?.message ?? error)}）：拒绝登记写者`)
    }
    const interruptProblem = interruptRegisterProblemOf({ module: firstModule, sliceId, gateFacts: interruptProofFacts })
    if (interruptProblem !== null) fail(interruptProblem)
  }
  // An external registration names no dispatch: the server derives the one current external dispatch
  // of this step and freezes it. The adapter is the explicit pilot switch, so a registration that says
  // `external` without it is refused instead of writing a placeholder a later receive could treat as a
  // built-in delivery. A broken or missing dispatch mapping is a refusal too: neither channel's
  // evidence may answer for the other.
  let externalPlan = null
  if (op === 'register') {
    const channel = textOf(call.channel) || 'builtin'
    if (channel !== 'builtin' && channel !== EXTERNAL_CHANNEL) {
      fail('参数 channel 只能是 builtin 或 external')
    }
    if (channel === EXTERNAL_CHANNEL) {
      const adapter = context?.deliveryExternal
      if (!isPlainObject(adapter) || typeof adapter.provenance !== 'function') {
        fail('外部通道没有安装受信的外部适配（deliveryExternal）：登记不了外部派发的交付尝试，'
          + '也不会按内置派发记；请核对宿主是否已接入受信外部通道能力并完成 p4ClientPath / p4PreRegister 配置，'
          + '旧片和普通直接调用不受影响')
      }
      externalPlan = await externalDispatchPlanOf({
        module: firstModule,
        moduleDir,
        slice: firstSlice,
        call,
        context,
        stage: entryStage,
        session: callerSession,
        config: context?.config
      })
    }
  }
  if (op === 'receive') ensureSliceTakesNewWork(firstSlice, sliceId)
  let event = op === 'reconcile' ? await eventOf(call, context) : null
  let receiveCurrentVerified = false
  // Registering, starting, settling and taking a result always write an account; a reconcile writes only
  // when it really repairs something, and a read-only view does not need a project authorization.
  const preview = op === 'reconcile' ? applyAttempt(firstSlice, event, scope) : null
  const writes = op !== 'reconcile' || preview.changed === true
  let grant = null
  if (writes) {
    const caller = await leadCallerOf(context)
    if (caller.problem !== null) fail(caller.problem)
    grant = { caller: caller.caller, root: caller.root }
    const state = authorizeWith(context, authorizationFactsOf({
      call, module: firstModule, slice: firstSlice, scope, grant
    }))
    if (state !== 'authorized') fail(authorizationProblemOf(state))
  }
  const externalReceive = op === 'receive'
    ? externalAttemptRecordOf(firstSlice, call.attemptId)
    : null
  if (op === 'receive' && externalReceive !== null
    && textOf(externalReceive.channel) === EXTERNAL_CHANNEL) {
    event = await externalReceiveEventOf({
      call, context, moduleDir, module: firstModule, slice: firstSlice, scope, at,
      attempt: externalReceive, session: callerSession
    })
    // A receipt that would become the current result of an active attempt is accepted only after the
    // trusted actual-run route check passes against the same frozen selection and the current snapshot.
    const externalPreview = applyAttempt(firstSlice, event, scope, { module: firstModule })
    if (externalPreview.receiveOutcome === 'current') {
      const route = await verifiedRouteOf({
        seam: context?.deliveryRoute,
        attempt: externalReceive,
        attempts: firstSlice.deliveryV2.attempts,
        run: null,
        executionTool: '',
        context,
        module: firstModule,
        slice: firstSlice,
        moduleDir
      })
      if (!route.ok) {
        if (route.kind === 'violation') {
          await recordRouteNoncompliance({
            moduleDir,
            sliceId: scope.sliceId,
            attemptId: textOf(externalReceive.attemptId),
            claimId: textOf(externalReceive.startPermit?.claimId),
            problem: route.problem,
            execution: route.execution,
            observations: route.observations,
            expect: routeEvidenceExpectOf(externalReceive),
            admit: routeEvidenceAdmitOf({ context, call, scope, grant }),
            at
          }).catch(() => {})
        }
        fail(route.problem)
      }
      event = { ...event, routeCompliance: routeComplianceOf(route, at) }
    }
  } else if (op === 'receive') {
    const attempt = attemptOf(firstSlice.deliveryV2.attempts, { attemptId: call.attemptId }, scope)
    const identity = receiptIdentityOfCall(call)
    const artifactPath = receiptPathOf(call)
    const attribution = receiptAttributionOf({ attempt, receipt: identity, artifactPath })
    if (!attribution.ok) fail(attribution.problem)
    const read = await readReceiptBytesOf({ call, attempt })
    const result = read.result
    const answer = scopedHostAnswer(await hostAnswerOf(context, call), scope)
    const recorded = recordedResultOf(attempt, result)
    // The first formal receipt of a registered attempt also re-reads the task book it was dispatched
    // with: the bytes on disk have to be the version the registration froze, and a book that is gone or
    // was edited cannot be confirmed. A repeated receipt of the same bytes is answered from the record
    // above and never needs the file again.
    let taskBookChanged = false
    const registeredFileSha256 = textOf(attempt.taskBookFileSha256).toLowerCase()
    if (!recorded && (registeredFileSha256 !== '' || textOf(attempt.taskBookKind) !== '')) {
      const taskBookPath = textOf(attempt.taskBookPath)
      if (taskBookPath === '') {
        fail(`尝试 ${textOf(attempt.attemptId)} 登记了任务书版本却没有记下路径：核不出这次交付的输入，按「待核实」处理`)
      }
      let bytes = null
      try {
        bytes = await readFile(resolveAbsolute(taskBookPath))
      } catch (error) {
        fail(`尝试 ${textOf(attempt.attemptId)} 登记的任务书 ${taskBookPath} 现在读不到`
          + `（${error?.code ?? error?.message ?? '未知错误'}）：核不出它还是不是登记时那一版；`
          + '按「待核实」处理，先不收这份结果，等任务书恢复后重送原件')
      }
      const kind = textOf(attempt.taskBookKind)
      const issue = taskBookIssueOf(bytes, { channel: kind === 'raw' ? 'raw' : 'builtin' })
      if (issue.problem !== undefined) {
        fail(`尝试 ${textOf(attempt.attemptId)} 登记的任务书现在读不出版权版本：${issue.problem}；`
          + '按「待核实」处理，先不收这份结果')
      }
      const sameValue = issue.sha12 === textOf(attempt.taskBookSha12).toLowerCase()
      const sameBytes = registeredFileSha256 === '' || issue.fileSha256 === registeredFileSha256
      taskBookChanged = !(sameValue && sameBytes)
    }
    let provenance = 'recorded'
    let provenanceIdentity = ''
    if (!recorded) {
      const status = textOf(attempt.status)
      const closed = status === 'cancelled' || status === 'replaced'
      const proof = startProofOf({
        attempt,
        attempts: firstSlice.deliveryV2.attempts,
        startState: answer.state,
        run: answer.run
      })
      const trusted = hasTrustedStart(attempt, scope) || proof.proven
      // A receipt held by a stopping/suspended Slice (or already kept as history while held) is
      // history-only too, and still has to pass the host's publish record before it may be recorded.
      const held = suspendedHoldOf(firstSlice, attempt) !== null || isPlainObject(attempt.suspendedReceipt)
      // A closed attempt keeps history and an open one takes a result; both need the host's publish
      // record. An unproven start is answered by the start gate inside the pure function instead of
      // asking the host about a delivery nobody can attribute yet.
      if (closed || trusted || held) {
        provenance = await provenanceOf({
          context, call, module: firstModule, slice: firstSlice, attempt, result, scope, run: answer.run
        })
        const problem = artifactProvenanceProblemOf({ state: provenance, result, attempt })
        if (problem !== '') fail(problem)
        provenanceIdentity = provenanceIdentityOf(attempt, proof.proven ? proof.run : answer.run)
      } else {
        provenance = 'unknown'
      }
    }
    event = {
      op,
      at,
      taskId: textOf(call.taskId),
      attemptId: textOf(call.attemptId),
      receipt: result,
      receiptIdentity: identity,
      startState: answer.state,
      hostRun: answer.run,
      executionTool: answer.tool,
      artifactProvenance: provenance,
      provenanceIdentity,
      taskBookChanged
    }
    // A first current receipt of a double-file design has to prove the published design.md is still the
    // plain original under this Slice before it is booked. A repeat or a late receipt is not acceptance:
    // it needs no disk proof of the companion, so the pure outcome is asked first and only a receipt that
    // would become the current result pays for (and must pass) the companion proof.
    const preview = applyAttempt(firstSlice, event, scope, { module: firstModule })
    if (preview.receiveOutcome === 'current') {
      const route = await verifiedRouteOf({
        seam: context?.deliveryRoute,
        attempt,
        attempts: firstSlice.deliveryV2.attempts,
        run: answer.run,
        executionTool: answer.tool,
        context,
        module: firstModule,
        slice: firstSlice,
        moduleDir
      })
      if (!route.ok) {
        if (route.kind === 'violation') {
          await recordRouteNoncompliance({
            moduleDir,
            sliceId: scope.sliceId,
            attemptId: textOf(attempt.attemptId),
            claimId: textOf(attempt.startPermit?.claimId),
            problem: route.problem,
            execution: route.execution,
            observations: route.observations,
            expect: routeEvidenceExpectOf(attempt),
            admit: routeEvidenceAdmitOf({ context, call, scope, grant }),
            at
          }).catch(() => {})
        }
        fail(route.problem)
      }
      event = { ...event, routeCompliance: routeComplianceOf(route, at) }
      const companion = await verifiedReceiveCompanionOf({
        moduleDir,
        attempt,
        module: firstModule,
        slice: firstSlice,
        result,
        artifact: read.artifact,
        receiptDesignVerified: read.receiptDesignVerified,
        namedDesignPath: read.namedDesignPath,
        blocked: read.blocked
      })
      const verifiedReceipt = {
        path: result.path,
        sha256: result.sha256,
        sha12: result.sha12,
        ...(companion === null ? {} : { companion })
      }
      event = { ...event, receipt: verifiedReceipt }
      receiveCurrentVerified = true
    }
  } else if (op === 'register') {
    if (externalPlan !== null) {
      event = {
        op,
        at,
        taskId: textOf(call.taskId),
        requestId: textOf(call.requestId),
        role: externalPlan.role,
        stage: externalPlan.stage,
        part: externalPlan.part,
        round: externalPlan.round,
        taskBookPath: externalPlan.taskBookPath,
        taskBookSha12: externalPlan.taskBookSha12,
        taskBookFileSha256: externalPlan.taskBookFileSha256,
        session: registeredSessionOf(call, context),
        channel: EXTERNAL_CHANNEL,
        dispatchId: externalPlan.dispatchId,
        dispatchDir: externalPlan.dispatchDir,
        externalDispatch: {
          dispatchId: externalPlan.dispatchId,
          role: externalPlan.role,
          stage: externalPlan.stage,
          cli: externalPlan.cli,
          model: externalPlan.model,
          effortLevel: externalPlan.effortLevel,
          outDir: externalPlan.dispatchDir,
          cwd: externalPlan.cwd,
          taskBookPath: externalPlan.taskBookPath,
          taskBookSha12: externalPlan.taskBookSha12,
          taskBookFileSha256: externalPlan.taskBookFileSha256,
          part: externalPlan.part,
          round: externalPlan.round,
          at: externalPlan.at
        },
        artifactRoot: moduleDir,
        sliceId: scope.sliceId,
        planGeneration: scope.planGeneration
      }
    } else {
      const prepared = await eventOf(call, context, entryStage)
      event = {
        ...prepared,
        ...(registerStep === null ? {} : { part: registerStep.part, round: registerStep.round }),
        artifactRoot: moduleDir,
        sliceId: scope.sliceId,
        planGeneration: scope.planGeneration
      }
    }
  } else if (op !== 'reconcile') {
    event = await eventOf(call, context)
  }
  if (op !== 'receive' && event.hostRun !== null && event.hostRun !== undefined) {
    const answer = scopedHostAnswer({ state: event.startState, run: event.hostRun, tool: event.executionTool }, scope)
    event = { ...event, startState: answer.state, hostRun: answer.run, executionTool: answer.tool ?? '' }
  }
  // The external registration freezes one dispatch: the last check before the state is published
  // re-reads the task book bytes and the start marker under the module lock, so a dispatch that was
  // started or had its book rewritten in between never gets an attempt.
  const externalRegisterBeforeCommit = externalPlan === null ? null : async (draft) => {
    const liveSlice = protocolSliceOf(draft, sliceId)
    const guard = externalRegisterGuardOf(liveSlice, externalPlan, event)
    if (guard !== '') fail(guard)
    const { record } = dispatchRecordOf(liveSlice, externalPlan.role, externalPlan.dispatchId)
    if (record === null) fail(`这次派发 ${externalPlan.dispatchId} 的记录在写回时不见了；先核对当前这一步`)
    const taskBook = await externalTaskBookStateOf(record)
    if (taskBook.fileSha256 !== textOf(externalPlan.taskBookFileSha256).toLowerCase()) {
      fail(`这次派发 ${externalPlan.dispatchId} 的任务书字节在登记期间改过了；不按旧身份登记，先核对任务书`)
    }
    let started = false
    try {
      await lstat(join(externalPlan.dispatchDir, START_MARKER))
      started = true
    } catch { /* no marker: this dispatch is still pending */ }
    if (started) {
      fail(`这次派发 ${externalPlan.dispatchId} 在登记期间出现了启动标记：这次派发已经执行过，`
        + '不能再登记交付尝试；要新尝试请重新派发')
    }
  }
  let module = firstModule
  let receiveOutcome = 'none'
  for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
    if (attempt > 0) module = await readModule(moduleDir)
    const slice = protocolSliceOf(module, sliceId)
    if (op === 'register' || op === 'receive') ensureSliceTakesNewWork(slice, sliceId)
    if (externalPlan !== null) {
      const guard = externalRegisterGuardOf(slice, externalPlan, event)
      if (guard !== '') fail(guard)
    }
    // Registering a delivery task while another delivery task of the same Slice may still be running is
    // the point where more than one worker can exist at once: the Lead then has to coordinate them on the
    // host's native team board and talk to them, not fall back to one worker by itself. The facts are the
    // records this iteration really holds, and a re-read can change them: two registrations whose first
    // read both saw an empty board each pass the entrance, and whichever writes second meets a record it
    // never judged. The question is therefore asked again here, per revision, read-only and outside the
    // module write; a replay of a request already on the record adds no worker and is not asked.
    let admission = null
    if (op === 'register' && externalPlan === null) {
      admission = await collaborationAdmissionOf({
        slice,
        taskId: textOf(call.taskId),
        requestId: textOf(call.requestId),
        teams: context?.teams,
        tools: context?.tools,
        agent: context?.exec?.agent
      })
      if (admission.needed && !admission.ok) {
        fail(collaborationRefusalTextOf(admission, sliceId, textOf(call.taskId)))
      }
    }
    // Registering a second built-in worker is a write-boundary question, not a team-board question: the
    // host has to prove that every other potential writer stopped, that this execution is read-only, or
    // that both write in private real roots. A replay of the same request adds no worker and writes
    // nothing, so it returns before asking the host again. The preview is pure: budget, task and input
    // refusals keep their existing precedence before any writer evidence is requested.
    let writerAdmission = null
    let writerTarget = null
    if (op === 'register' && externalPlan === null) {
      const preview = applyAttempt(slice, event, scope, { module })
      if (!preview.changed) {
        return answerOf({ op, slice, revision: module.revision, changed: false, event })
      }
      const previewAttempt = (Array.isArray(preview.nextSlice?.deliveryV2?.attempts)
        ? preview.nextSlice.deliveryV2.attempts : [])
        .find((item) => textOf(item?.requestId) === textOf(event.requestId)) ?? null
      if (previewAttempt === null) {
        fail('登记没有生成新的尝试记录，不能核对写区；先核对模块记录再登记')
      }
      const routeProblem = registerRouteProblemOf({
        context, module, slice, scope, event, moduleDir,
        role: routeRegisterRoleOf({ nextSlice: preview.nextSlice, event })
      })
      if (routeProblem !== '') fail(routeProblem)
      writerTarget = writerTargetOfAttempt(module, slice, previewAttempt, { attemptId: '', executionId: '' })
      // The optional cross-module write-area gate of the trusted composition, and the host facts that
      // authority cross-checks (the installation identity and the authorization record). Only a
      // trusted composition can install either one; a context without a gate keeps the old admission
      // exactly as it was, and a gate without verifiable host facts has to refuse the claim itself.
      const writerGate = context?.deliveryWriterGate && typeof context.deliveryWriterGate.claim === 'function'
        ? context.deliveryWriterGate
        : undefined
      const writerGateFacts = writerGate !== undefined && typeof context?.deliveryWriterGateFactsOf === 'function'
        ? await context.deliveryWriterGateFactsOf({
          moduleDir,
          module,
          slice,
          planGeneration: generationOf(module),
          sliceId: scope.sliceId,
          // The session the attempt is registered under is the one the authority matches its
          // execution root against; the register phase names no attempt yet.
          session: textOf(previewAttempt?.session),
          taskId: textOf(call.taskId),
          requestId: textOf(call.requestId),
          attemptId: '',
          phase: 'register'
        })
        : undefined
      writerAdmission = await writerAdmissionOf({
        module,
        moduleDir,
        action: 'register',
        target: writerTarget,
        hostEvidence: context?.deliveryWriteEvidence,
        gate: writerGate,
        gateFacts: writerGateFacts,
        now: textOf(event?.at) || at
      })
      if (!writerAdmission.ok) {
        fail(writerRefusalTextOf(writerAdmission, {
          sliceId,
          taskId: textOf(call.taskId),
          phase: 'register'
        }))
      }
    }
    if (op === 'register' && externalPlan !== null) {
      const preview = applyAttempt(slice, event, scope, { module })
      if (preview.changed) {
        // External registrations name their role explicitly; never borrow the built-in re-sign derivation.
        const routeProblem = registerRouteProblemOf({ context, module, slice, scope, event, moduleDir })
        if (routeProblem !== '') fail(routeProblem)
      }
    }
    // The reminder is decided by the one transition that first proved this attempt's start: a later
    // event of the same attempt may still repair a record, but it never arranges another timer.
    const beforeAttempt = op === 'started'
      ? attemptRecordOfSlice(slice, textOf(event?.attemptId))
      : null
    // The admission above only answers for the records it read. The write therefore stamps them and
    // re-checks inside the same critical section that the fresh draft still needs exactly that answer:
    // a criterion that moved on is a conflict, not a permission to slip a second worker past the gate.
    const admissionStamp = admission !== null && admission.needed === true
      ? { revision: module.revision, taskIds: [...admission.taskIds].sort() }
      : null
    const writerBoundary = writerAdmission !== null && writerAdmission.boundary !== null
      ? writerAdmission.boundary : null
    const writerOccupation = writerAdmission !== null && isPlainObject(writerAdmission.occupation)
      ? writerAdmission.occupation
      : null
    const routeCheckState = { pending: false, outcome: null }
    // Receipt route verification happens under the module write lock (beforeCommit), not on a snapshot
    // read outside it. It reads trusted observations twice and only accepts an unchanged, frozen snapshot;
    // a late violation that appears between the reads is refused (and recorded when it contradicts).
    const routeBeforeCommit = op === 'receive'
      ? async (draft) => {
          if (routeCheckState.pending !== true) return
          const base = protocolSliceOf(draft, sliceId)
          const pre = applyAttempt(base, event, scope, { module: draft, writeBoundary: writerBoundary })
          if (!pre.changed) throw NOTHING_TO_CHANGE
          const live = pre.nextSlice
          const liveAttempt = attemptOf(live.deliveryV2.attempts, {
            attemptId: call.attemptId,
            taskId: call.taskId
          }, scope)
          const execution = routeExecutionOf({
            attempt: liveAttempt,
            run: event.hostRun,
            executionTool: event.executionTool
          })
          const readMemory = () => memoryRouteObservationsOf({
            seam: context?.deliveryRoute,
            attempt: liveAttempt,
            execution,
            context,
            module: draft,
            slice: live,
            moduleDir
          })
          const readRoute = (memoryObservations) => routeVerdictSyncOf({
            seam: context?.deliveryRoute,
            attempt: liveAttempt,
            attempts: live.deliveryV2.attempts,
            execution,
            memoryObservations,
            context,
            module: draft,
            slice: live,
            moduleDir
          })
          const memory1 = await readMemory()
          const route1 = readRoute(memory1)
          if (!route1.ok) throw routeRefusalOf(route1)
          const memory2 = await readMemory()
          let route = route1
          if (routeObservationSnapshotKeyOf(memory1) !== routeObservationSnapshotKeyOf(memory2)) {
            const union = mergeRouteObservationLists([memory1, memory2], {
              limit: Number.MAX_SAFE_INTEGER
            }).list
            const mergedRoute = readRoute(union)
            if (mergedRoute.kind === 'violation') throw routeRefusalOf(mergedRoute)
            throw routeRefusalOf({
              ...mergedRoute,
              ok: false,
              kind: 'gap',
              problem: '可信实跑观测在模块锁内核对期间发生了变化，未能封存为同一版本；这次不接收为合规结果，请重新收件'
            })
          }
          const finalEvent = { ...event, routeCompliance: routeComplianceOf(route, at) }
          const again = applyAttempt(base, finalEvent, scope, { module: draft, writeBoundary: writerBoundary })
          if (!again.changed) throw NOTHING_TO_CHANGE
          routeCheckState.outcome = textOf(again.receiveOutcome) || 'none'
          // Seal the exact observation version this receipt was accepted against (including same-step
          // completion supplied by trusted memory), so recovery cannot fall back to an incomplete record.
          const sealed = attemptOf(again.nextSlice.deliveryV2.attempts, {
            attemptId: call.attemptId,
            taskId: call.taskId
          }, scope)
          if (sealed !== null && Array.isArray(route.observations)) {
            sealed.routeObservations = cloneOf(route.observations)
            if (textOf(sealed.routeObservedAt) === '') sealed.routeObservedAt = at
            if (sealed.routeObservationsOverflow === true) delete sealed.routeObservationsOverflow
          }
          replaceSliceOf(draft, again.nextSlice)
        }
      : null
    const beforeCommit = op === 'receive' ? routeBeforeCommit : externalRegisterBeforeCommit
    // The last synchronous gate before the store replaces the module file. Authorization and the
    // route/selection permission are judged here once more with no await after this point, so a host
    // revocation that happened during the async observation/task-book reads or temp-file preparation
    // still cannot publish an accepted receipt or reserve an attempt.
    const finalPublishSelect = (selection = {}) => {
      const original = isPlainObject(selection?.original) ? selection.original : null
      const candidate = Array.isArray(selection?.candidates) && isPlainObject(selection.candidates[0])
        ? selection.candidates[0] : null
      if (writes) {
        if (grant === null) {
          fail('这次写回在最终发布前没有可用的授权凭据；重新调用一次，让授权与发布在同一次调用里核对')
        }
        const authModule = original ?? candidate
        const authSlice = protocolSliceOf(authModule, sliceId)
        const state = authorizeWith(context, authorizationFactsOf({
          call, module: authModule, slice: authSlice, scope, grant
        }))
        if (state !== 'authorized') fail(authorizationProblemOf(state))
      }
      if (op === 'register') {
        const availability = currentRegistrationAvailabilityOf(context)
        if (availability.problem !== '') fail(availability.problem)
        const routeContext = {
          ...context,
          config: availability.config,
          tools: availability.tools
        }
        const routeModule = candidate ?? original
        const routeSlice = protocolSliceOf(routeModule, sliceId)
        const problem = registerRouteProblemOf({
          context: routeContext, module: routeModule, slice: routeSlice, scope, event, moduleDir,
          role: routeRegisterRoleOf({ nextSlice: routeSlice, event })
        })
        if (problem !== '') fail(problem)
      }
      if (op === 'receive' && routeCheckState.pending === true && routeCheckState.outcome === null) {
        fail('这次收件在最终发布前没有完成锁内路由核对；不发布，请重新收件')
      }
      if (op === 'receive' && routeCheckState.outcome !== null && candidate !== null) {
        const liveSlice = protocolSliceOf(candidate, sliceId)
        const liveAttempt = attemptOf(liveSlice.deliveryV2.attempts, {
          attemptId: call.attemptId,
          taskId: call.taskId
        }, scope)
        const execution = routeExecutionOf({
          attempt: liveAttempt,
          run: event.hostRun,
          executionTool: event.executionTool
        })
        const verdict = routeVerdictSyncOf({
          seam: context?.deliveryRoute,
          attempt: liveAttempt,
          attempts: liveSlice.deliveryV2.attempts,
          execution,
          context,
          module: candidate,
          slice: liveSlice,
          moduleDir
        })
        if (!verdict.ok) throw routeRefusalOf(verdict)
      }
      return 0
    }
    const applied = applyAttempt(slice, event, scope, {
      module,
      writeBoundary: writerBoundary,
      writerOccupation
    })
    if (!applied.changed) {
      const unchanged = answerOf({ op, slice, revision: module.revision, changed: false, event })
      // A repeated start is still the very run the published record already bound: handing it to the
      // observer again is a memory-only step, and it changes neither the module nor the reminder.
      if (op === 'started') {
        bindDeliveryRun(context, { moduleDir, module, sliceId, attemptId: textOf(event?.attemptId) })
      }
      return unchanged
    }
    let written = null
    try {
      written = await updateModule(moduleDir, module.revision, (draft) => {
        refuseClosedModule(draft)
        // Re-ask the suspension gate under the write lock: an attempt that existed before the stop may
        // still wrap up, a new registration or a late event may not slip in after the record appeared.
        const liveSuspendedProblem = suspensionProblemOf(draft, {
          action: 'delivery-attempt', sliceId, params: { ...call, op }
        })
        if (liveSuspendedProblem !== null) fail(liveSuspendedProblem)
        if (op === 'register' && interruptProofFacts !== null) {
          const liveInterruptProblem = interruptRegisterProblemOf({ module: draft, sliceId, gateFacts: interruptProofFacts })
          if (liveInterruptProblem !== null) fail(liveInterruptProblem)
        }
        const live = protocolSliceOf(draft, sliceId)
        // The event was prepared under the plan, Slice and terminal state this call first read; a write
        // that would land on another plan or on settled work is refused instead of being adapted. The
        // check happens again inside the write, so two callers whose first read both looked fine cannot
        // both book the same observation, and a settlement or a repair is held to the same plan.
        if (generationOf(draft) !== scope.planGeneration) {
          fail('模块在这期间重新规划过（计划代次变了），这次事件不适用于新的计划；'
            + '重新读一次状态，确认之后再用新的登记重来')
        }
        if (op === 'register' || op === 'receive') ensureSliceTakesNewWork(live, sliceId)
        if (op === 'register') {
          // A dispatch starts work another Slice may still owe: the entrance check is not the record, so
          // the dependencies and the step it stands for are judged once more under the write.
          const dependency = dispatchDependencyProblemOf(draft, sliceId)
          if (dependency !== null) fail(dependency)
          const derived = dispatchStageOf(draft, live)
          if (derived === '') fail(noDispatchStageProblemOf(live, sliceId))
          if (derived !== entryStage) {
            fail(`${sliceId} 可派的那一步在这次登记期间变成了「${derived}」（入口时是「${entryStage}」）：`
              + '这次登记是给入口时那一步的，不按新步骤改记；重新读一次状态后再登记')
          }
          const requestedStage = textOf(call.stage)
          if (requestedStage !== '' && requestedStage !== derived) {
            fail(stageMismatchProblemOf({ sliceId, requestedStage, derivedStage: derived }))
          }
        }
        // The multi-worker admission was read outside this write. Verify, against the draft that is
        // really about to be published, that its answer is still the one this write needs: the same
        // in-flight tasks (or still none) on the same revision. Otherwise the records moved on under the
        // admission and the retry loop re-reads and asks again instead of booking a second worker.
        if (op === 'register' && externalPlan === null) {
          const liveNeed = registerAdmissionNeedOf(live, {
            taskId: textOf(call.taskId),
            requestId: textOf(call.requestId)
          })
          const liveIds = [...liveNeed.taskIds].sort()
          const stampedIds = admissionStamp === null ? [] : admissionStamp.taskIds
          const sameNeed = liveNeed.needed === (admissionStamp !== null)
            && liveIds.length === stampedIds.length
            && liveIds.every((taskId, index) => taskId === stampedIds[index])
          const sameRevision = admissionStamp === null || draft.revision === admissionStamp.revision
          if (!sameRevision || !sameNeed) throw STALE_COLLABORATION
        }
        if (op === 'receive' && textOf(event.artifactProvenance) === 'matched') {
          const liveAttempt = attemptOf(live.deliveryV2.attempts, {
            attemptId: call.attemptId,
            taskId: call.taskId
          }, scope)
          if (provenanceIdentityOf(liveAttempt, event.hostRun) !== textOf(event.provenanceIdentity)) {
            fail(`尝试 ${textOf(call.attemptId)} 的记录在这次收件期间变了（原件目的地、政策、任务书、运行或宿主发布记录对不上）：`
              + '这份来源凭据不能用来记到改动过的记录上；这次不接收，等记录稳定后再重新收件')
          }
        }
        const pre = applyAttempt(live, event, scope, {
          module: draft, writeBoundary: writerBoundary, writerOccupation
        })
        if (!pre.changed) throw NOTHING_TO_CHANGE
        const preOutcome = op === 'receive' ? (textOf(pre.receiveOutcome) || 'none') : 'none'
        // The entrance decision is not the live outcome: a receipt read as history in the first snapshot
        // may become current on a later revision. It was not proved for that outcome, so it is refused for
        // a retry instead of being written as current without the same-version proof.
        if (op === 'receive' && textOf(externalReceive?.channel) !== EXTERNAL_CHANNEL
          && preOutcome === 'current' && !receiveCurrentVerified) {
          fail(`尝试 ${textOf(call.attemptId)} 的记录在这次收件期间变成了当期可收的状态（入口读取时只能记历史或还不能判断）；`
            + '这次没有核对宿主发布和配套，先不接收，请重新收件')
        }
        // The external twin: a receipt that was not a current candidate at entry was never route-checked;
        // it may not become the current compliant result on a retry without that check.
        if (op === 'receive' && textOf(externalReceive?.channel) === EXTERNAL_CHANNEL
          && preOutcome === 'current' && !isPlainObject(event?.routeCompliance)) {
          fail(`尝试 ${textOf(call.attemptId)} 的记录在这次收件期间变成了当期可收的状态（入口读取时只能记历史或还不能判断）；`
            + '这次没有核对实跑路由和宿主发布，先不接收，请重新收件')
        }
        // The entrance decision is not the write: the host can take a project authorization back on its
        // own, without module.json changing at all, so the boundary is asked again here - synchronously,
        // read-only, with the same caller/root and the facts the draft really holds now.
        if (writes) {
          if (grant === null) {
            fail('这次写回在入口核对授权时还没有要改的记录，现在需要修复；'
              + '重新调用一次，让授权和写回在同一次调用里核对')
          }
          const state = authorizeWith(context, authorizationFactsOf({
            call, module: draft, slice: live, scope, grant
          }))
          if (state !== 'authorized') fail(authorizationProblemOf(state))
        }
        // Registration also re-asks the trusted route/selection pre-check under the write lock: a
        // permission, instance list or explicit selection callback revoked between the entrance preview
        // and this write stops the new attempt instead of booking budget on a route that is already gone.
        if (op === 'register') {
          const routeProblem = registerRouteProblemOf({
            context, module: draft, slice: live, scope, event, moduleDir,
            role: routeRegisterRoleOf({ nextSlice: pre.nextSlice, event })
          })
          if (routeProblem !== '') fail(routeProblem)
        }
        if (op === 'receive' && preOutcome === 'current') {
          // The route check and final receipt fields are completed in beforeCommit while the module lock
          // is still held; the transaction must not publish a current receipt before that sealed check.
          routeCheckState.pending = true
        } else {
          const again = pre
          receiveOutcome = textOf(again.receiveOutcome) || 'none'
          replaceSliceOf(draft, again.nextSlice)
        }
      }, (op === 'register' || op === 'started')
        ? withRevertJournalRecheck({
          ...(beforeCommit === null ? {} : { beforeCommit }),
          select: finalPublishSelect
        }, { moduleDir, sliceId, dependencies: true })
        : {
          ...(beforeCommit === null ? {} : { beforeCommit }),
          select: finalPublishSelect
        })
    } catch (error) {
      if (error === NOTHING_TO_CHANGE) continue
      if (error === STALE_COLLABORATION) continue
      if (VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      if (isPlainObject(error?.routeVerdict)) {
        const verdict = error.routeVerdict
        if (verdict.kind === 'violation' && op === 'receive') {
          try {
            const liveModule = await readModule(moduleDir)
            const liveSlice = protocolSliceOf(liveModule, sliceId)
            const evidenceAttempt = attemptRecordOfSlice(liveSlice, textOf(call.attemptId))
            if (evidenceAttempt !== null) {
              await recordRouteNoncompliance({
                moduleDir,
                sliceId: textOf(scope.sliceId),
                attemptId: textOf(evidenceAttempt.attemptId),
                claimId: textOf(evidenceAttempt.startPermit?.claimId),
                problem: verdict.problem,
                execution: verdict.execution,
                observations: verdict.observations,
                expect: routeEvidenceExpectOf(evidenceAttempt),
                admit: routeEvidenceAdmitOf({ context, call, scope, grant }),
                at
              }).catch(() => {})
            }
          } catch {
            /* recording the evidence must not hide the refusal */
          }
        }
        fail(verdict.problem)
      }
      throw error
    }
    if (routeCheckState.outcome !== null) receiveOutcome = routeCheckState.outcome
    const saved = sliceOf(written.module, sliceId)
    const savedAttempt = op === 'started' ? attemptRecordOfSlice(saved, textOf(event?.attemptId)) : null
    const firstStart = op === 'started'
      && beforeAttempt !== null && !hasTrustedStart(beforeAttempt, scope)
      && savedAttempt !== null && hasTrustedStart(savedAttempt, scope)
    const answer = answerOf({ op, slice: saved, revision: written.module.revision, changed: true, event })
    return withAttemptObservation({
      answer, module: written.module, moduleDir, sliceId, op, event, context, firstStart, call, scope, grant,
      receiveOutcome
    })
  }
  fail('这个模块一直被别的会话改，试了几次还是没写回去；请重新读一次状态后再调用 delivery-attempt')
}

/** Refuse any write on a module that is already closed: a closed module does not change its records. */
function refuseClosedModule(module) {
  const closedAt = typeof module?.closedAt === 'string' ? module.closedAt : ''
  if (closedAt === '') return
  fail(`这个模块已经结束（${closedAt}）；按原约定结束的模块不再改交付记录，查状态请用 status`)
}

/**
 * Refuse new work on a Slice that is over or already delivered.
 *
 * `delivered` is not a terminal state, but the report is already out: neither a new dispatch nor an
 * overwrite of the accepted result may be booked there. Settling an attempt that already exists is
 * deliberately not covered by this check.
 */
function ensureSliceTakesNewWork(slice, sliceId) {
  const status = textOf(slice?.status)
  if (status !== 'delivered' && !TERMINAL_STATUSES.includes(status)) return
  fail(`${sliceId} 现在的状态是「${status}」：这一片已经结束或已经交付，不再登记新的派发，`
    + '也不接纳新的交付结果；要重开请和用户商量后 replan 或重新安排')
}

/** Build the action answer from the published records. */
function answerOf({ op, slice, revision, changed, event }) {
  const wanted = op === 'register' ? '' : textOf(event.attemptId)
  const view = attemptViewOf(slice, wanted)
  const recorded = op === 'register'
    ? (view.attempts.find((item) => item.requestId === textOf(event.requestId)) ?? null)
    : textOf(event.attemptId)
  const attemptId = op === 'register' ? (recorded?.attemptId ?? '') : recorded
  // An external attempt is routed by the dispatch arguments the dispatch action already returned, not
  // by the built-in four-line message: printing that one would tell the Lead to write a built-in
  // dispatch the external channel never uses.
  const externalRegister = op === 'register' && isPlainObject(recorded)
    && textOf(recorded.channel) === EXTERNAL_CHANNEL
  const dispatchMessage = op === 'register' && isPlainObject(recorded) && !externalRegister
    ? dispatchMessageOf(recorded)
    : ''
  const text = textOfAnswer({ op, event, view, changed })
  return {
    ok: true,
    action: DELIVERY_ATTEMPT_ACTION,
    op,
    sliceId: textOf(slice?.id),
    attemptId,
    artifactPath: op === 'register' ? (recorded?.artifactPath ?? null) : null,
    // The instruction the pilot host routes a controlled dispatch with; a regular installation ignores
    // it, and it never authorizes anything by itself.
    ...(dispatchMessage === '' ? {} : { dispatchMessage }),
    ...(externalRegister
      ? { channel: EXTERNAL_CHANNEL, dispatchId: textOf(recorded.dispatchId) }
      : {}),
    changed,
    revision,
    view,
    text
  }
}
