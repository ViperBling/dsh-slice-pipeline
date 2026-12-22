/**
 * Live route classification for the ordinary DSH host.
 *
 * The plugin's role table is a policy, never proof of what really ran. This module only turns the
 * operator's explicit role/tier settings plus the host's own allowed-route list into the capability
 * snapshot the existing pure route layer expects. The actual route/effort evidence comes from the
 * `llm/stream` dispatch observation and its settled `assistant/message` record, never from this table.
 *
 * Cost classification is deliberately narrow:
 * - the configured `task` role is the explicit execute mapping and is the only `low` class;
 * - designers are read-only and stay unclassified (never inferred `strong`);
 * - a reviewer tuple is `strong` only when the high review tier resolves through the existing plugin
 *   rule (`reviewTiers.high.route` or explicit `roles.reviewer`; `reviewTiers.high.effort` or
 *   `reasoningEfforts.reviewer`) to a non-empty route and a non-empty effort and the host allows the
 *   route. Every other reviewer tuple stays unclassified. The existing pure layer still rejects a
 *   model that carries both `low` and `strong`.
 *
 * This mirrors the intent of `lib/slice-metrics/index.js` `resourceRoutesOf` (explicit role mapping and
 * the same-model conflict rule) but is stricter about effort and does not classify every designer or
 * arbitrary reviewer as strong.
 *
 * @module dsh-slice-pipeline/slice-module/live-route
 */

import { DEFAULT_ROUTE, splitRoute } from '../config.js'
import { designerEffortOf } from './workflow.js'

const MODEL_SELECTION_PARAMETERS = Object.freeze(['provider', 'model', 'reasoning_effort'])
const REVIEW_TIERS = Object.freeze(['high', 'standard', 'light'])
const SUCCESS_FINISH_KINDS = new Set(['stop', 'tool-calls', 'max-tokens'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** One `provider/model` setting as `{ provider, model }`, or null when it names no usable route. */
export function parseLiveRoute(value) {
  const text = textOf(value)
  if (text === '') return null
  const parsed = splitRoute(text)
  if (textOf(parsed.provider) === '' || textOf(parsed.model) === '') return null
  return { provider: textOf(parsed.provider), model: textOf(parsed.model) }
}

/**
 * The host's current allowed subagent routes, or null when the host setting is absent/disabled.
 * A disabled `subagentModelSelection` returns undefined from `allowedRoutes()`; it never means
 * "any route", so no capability is derived from it.
 * @param service - the host `subagentModelSelection` service
 * @returns `[{ provider, model }]` or null
 */
export function liveAllowedRoutesOf(service) {
  if (!isPlainObject(service) && typeof service?.allowedRoutes !== 'function') return null
  if (typeof service?.allowedRoutes !== 'function') return null
  let routes
  try {
    routes = service.allowedRoutes()
  } catch {
    return null
  }
  if (!Array.isArray(routes) || routes.length === 0) return null
  const list = []
  for (const route of routes) {
    const provider = textOf(route?.provider)
    const model = textOf(route?.model)
    if (provider === '' || model === '') return null
    list.push({ provider, model })
  }
  return list
}

/** The set of allowed `provider\0model` identities, or null when no allow-list was observed. */
export function allowedRouteKeySet(allowedRoutes) {
  if (!Array.isArray(allowedRoutes)) return null
  const set = new Set()
  for (const route of allowedRoutes) {
    const provider = textOf(route?.provider)
    const model = textOf(route?.model)
    if (provider !== '' && model !== '') set.add(`${provider}\u0000${model}`)
  }
  return set.size > 0 ? set : null
}

/**
 * Resolve one review tier exactly the way the existing plugin dispatch does (`reviewDispatchOf` in
 * review-actions.js): the tier's own route/effort when set, otherwise the configured reviewer role.
 * It never falls back to the `default` role or to a guessed model.
 * @param config - live plugin config
 * @param tier - `high` | `standard` | `light`
 * @returns `{ provider, model, effort }` or null
 */
export function resolveLiveReviewTuple(config, tier) {
  const tiers = isPlainObject(config?.reviewTiers) ? config.reviewTiers : {}
  const configured = isPlainObject(tiers[tier]) ? tiers[tier] : {}
  const routeText = typeof configured.route === 'string' && configured.route !== ''
    ? configured.route
    : (typeof config?.roles?.reviewer === 'string' ? config.roles.reviewer : '')
  const effortText = typeof configured.effort === 'string' && configured.effort !== ''
    ? configured.effort
    : (typeof config?.reasoningEfforts?.reviewer === 'string' ? config.reasoningEfforts.reviewer : '')
  const route = parseLiveRoute(routeText)
  const effort = textOf(effortText)
  if (route === null || effort === '') return null
  return { provider: route.provider, model: route.model, effort }
}

/**
 * The exact strong-review tuple of this configuration, or null when the high tier names no explicit
 * route/effort. The route follows `reviewTiers.high.route` then `roles.reviewer`; the effort follows
 * `reviewTiers.high.effort` then `reasoningEfforts.reviewer`. An unresolved effort stays unresolved
 * (no adapter-default inference for the strong class).
 * @param config - live plugin config
 * @returns `{ provider, model, effort }` or null
 */
export function resolveLiveHighReviewTuple(config) {
  return resolveLiveReviewTuple(config, 'high')
}

/** Whether a tuple equals the resolved strong-review tuple. */
function isStrongTuple(tuple, strongTuple) {
  return strongTuple !== null && tuple !== null
    && tuple.provider === strongTuple.provider
    && tuple.model === strongTuple.model
    && tuple.effort === strongTuple.effort
}

/**
 * Materialize the effort of one capability tuple from the configured effort, or the exact adapter
 * default when the setting is empty. `defaultEffortOf(provider, model)` returns
 * `{ known: boolean, effort: string|null }`; unknown means the entry is omitted instead of guessed.
 */
function effortOfCapability(configuredEffort, provider, model, defaultEffortOf) {
  const configured = textOf(configuredEffort)
  if (configured !== '') return configured
  if (typeof defaultEffortOf !== 'function') return undefined
  const answer = defaultEffortOf(provider, model)
  if (!isPlainObject(answer) || answer.known !== true) return undefined
  if (answer.effort === null || answer.effort === undefined) return null
  const text = textOf(answer.effort)
  return text === '' ? null : text
}

/**
 * Build the live capability snapshot from the operator's role/tier settings and the host's allowed
 * route list. Entries whose route is not allowed, or whose effort cannot be resolved, are omitted.
 * @param options - `{ config, allowedRoutes, module, slice, defaultEffortOf }`
 * @returns capability entries understood by `delivery-route.js`
 */
export function buildLiveCapabilities({
  config = {}, allowedRoutes = null, module = null, slice = null, defaultEffortOf = null
} = {}) {
  const allowed = allowedRouteKeySet(allowedRoutes)
  if (allowed === null) return []
  const list = []
  const seen = new Set()
  const push = ({ role, duty, routeText, effortText, costClass }) => {
    const route = parseLiveRoute(routeText)
    if (route === null) return
    if (!allowed.has(`${route.provider}\u0000${route.model}`)) return
    const effort = effortOfCapability(effortText, route.provider, route.model, defaultEffortOf)
    if (effort === undefined) return
    const entry = {
      channel: 'builtin',
      role,
      duty,
      tool: 'subagent',
      modelSelection: true,
      provider: route.provider,
      model: route.model,
      effort,
      ...(costClass === 'low' || costClass === 'strong' ? { costClass } : {})
    }
    const key = JSON.stringify(entry)
    if (seen.has(key)) return
    seen.add(key)
    list.push(entry)
  }

  // Explicit execute mapping: the task role is the only low-cost class.
  push({
    role: 'tasker',
    duty: 'execute',
    routeText: typeof config?.roles?.task === 'string' ? config.roles.task : '',
    effortText: typeof config?.reasoningEfforts?.task === 'string' ? config.reasoningEfforts.task : '',
    costClass: 'low'
  })
  // Designer is read-only and stays unclassified. The route seam does not receive the module/slice,
  // so every effort the operator configured for a designer mode (plus the legacy designer role) is
  // admitted; the dispatch itself still has to match one exact tuple and the actual run is verified.
  const designerEfforts = new Set()
  const legacyDesigner = textOf(config?.reasoningEfforts?.designer)
  if (legacyDesigner !== '') designerEfforts.add(legacyDesigner)
  if (isPlainObject(config?.designerEfforts)) {
    for (const value of Object.values(config.designerEfforts)) {
      const effort = textOf(value)
      if (effort !== '') designerEfforts.add(effort)
    }
  }
  if (module !== null || slice !== null) {
    const current = textOf(designerEffortOf(module, slice, config))
    if (current !== '') designerEfforts.add(current)
  }
  for (const effort of designerEfforts) {
    push({
      role: 'designer',
      duty: 'readonly',
      routeText: typeof config?.roles?.designer === 'string' ? config.roles.designer : '',
      effortText: effort,
      costClass: null
    })
  }
  // Reviewer: every effective tier tuple may dispatch, but only the exact high-tier tuple is strong.
  const strongTuple = resolveLiveHighReviewTuple(config)
  for (const tier of REVIEW_TIERS) {
    const tuple = resolveLiveReviewTuple(config, tier)
    if (tuple === null) continue
    push({
      role: 'reviewer',
      duty: 'readonly',
      routeText: `${tuple.provider}/${tuple.model}`,
      effortText: tuple.effort,
      costClass: isStrongTuple(tuple, strongTuple) ? 'strong' : null
    })
  }
  return list
}

/**
 * Whether an observed `llm/stream` request is a main-loop conversation call that can carry actual
 * route/effort evidence. Auxiliary calls name a `purpose` (session-title, compaction, auto-review,
 * timeline-report, …) and are excluded; so is anything without the exact session identity.
 * @param options - the `llm/stream` request object
 * @returns true only for a main-loop request
 */
export function isMainLoopLlmCall(options) {
  if (!isPlainObject(options)) return false
  if (Object.hasOwn(options, 'purpose') && options.purpose !== undefined && options.purpose !== null) return false
  if (textOf(options.sessionId) === '') return false
  if (textOf(options.provider) === '' || textOf(options.model) === '') return false
  if (!Array.isArray(options.messages)) return false
  return true
}

/**
 * Normalize the actual effort of one observed `llm/stream` request. DSH materializes adapter
 * defaults into the prepared request, so the presence of `reasoningEffort` on the final request is
 * the actual dispatched effort; absence means no explicit effort was sent.
 * @param options - the `llm/stream` request object
 * @returns `{ ok, effort, problem }`; `effort` is a non-empty string or null
 */
export function observedEffortOf(options) {
  if (!isPlainObject(options)) return { ok: false, effort: null, problem: '实际调用请求不是对象' }
  if (!Object.hasOwn(options, 'reasoningEffort')) return { ok: true, effort: null, problem: '' }
  const value = options.reasoningEffort
  if (value === undefined || value === null) return { ok: true, effort: null, problem: '' }
  if (typeof value === 'string' && textOf(value) !== '') return { ok: true, effort: textOf(value), problem: '' }
  return { ok: false, effort: null, problem: '实际调用请求的 reasoningEffort 不是非空字符串或空值' }
}

/**
 * Read-only adapter fact check for one observed request: the exact model metadata resolved through
 * the public `llm` service must agree with the effort carried by the final request. A missing effort
 * while the adapter declares a default is a mismatch (DSH materializes defaults before dispatch), an
 * effort outside the declared levels is a mismatch, and a model that declares no reasoning support
 * must not carry an effort.
 * @param info - result of `llm.resolveModelInfo(provider, model)`
 * @param options - the observed request
 * @returns `{ ok, problem }`
 */
export function modelInfoAgreesWithCall(info, options) {
  if (!isPlainObject(info)) return { ok: false, problem: '读不到该精确模型的只读元数据' }
  const read = observedEffortOf(options)
  if (!read.ok) return { ok: false, problem: read.problem }
  const reasoning = isPlainObject(info.reasoning) ? info.reasoning : null
  const defaultEffort = reasoning !== null && typeof reasoning.defaultEffort === 'string' && textOf(reasoning.defaultEffort) !== ''
    ? textOf(reasoning.defaultEffort)
    : null
  if (reasoning === null) {
    if (read.effort !== null) return { ok: false, problem: `模型不支持推理档位，但实际请求带了档位 ${read.effort}` }
    return { ok: true, problem: '' }
  }
  if (read.effort === null) {
    if (defaultEffort !== null) {
      return { ok: false, problem: `模型有默认档位 ${defaultEffort}，实际请求却没有携带生效档位` }
    }
    return { ok: true, problem: '' }
  }
  const efforts = Array.isArray(reasoning.efforts) ? reasoning.efforts : []
  if (!efforts.some((item) => textOf(item?.id) === read.effort)) {
    return { ok: false, problem: `实际请求档位 ${read.effort} 不在该模型声明的档位里` }
  }
  return { ok: true, problem: '' }
}

/** Whether a stream terminal finish reason is a completed model call (not error/aborted). */
export function isSuccessfulFinish(kind) {
  return SUCCESS_FINISH_KINDS.has(textOf(kind))
}

/**
 * Whether one tool definition object exposes per-call provider/model/reasoning_effort parameters.
 * Same criterion as the plugin's `toolSupportsModelSelection`, read from the real host definition.
 * @param definition - the registered `subagent` definition object
 * @returns true only when all three parameters are declared
 */
export function definitionSupportsModelSelection(definition) {
  if (!isPlainObject(definition)) return false
  const parameters = definition?._def?.parameters ?? definition?.parameters ?? definition?.schema?.parameters
  if (!isPlainObject(parameters)) return false
  const table = isPlainObject(parameters.properties) ? parameters.properties : parameters
  return MODEL_SELECTION_PARAMETERS.every((key) => Object.hasOwn(table, key))
}

/** Whether a role/tuple is the configured strong reviewer tuple (for diagnostics only). */
export function isStrongReviewerSelection(config, selection) {
  if (!isPlainObject(selection) || textOf(selection.channel) !== 'builtin') return false
  const tuple = resolveLiveHighReviewTuple(config)
  if (tuple === null) return false
  return textOf(selection.provider) === tuple.provider
    && textOf(selection.model) === tuple.model
    && (selection.effort === null ? '' : textOf(selection.effort)) === tuple.effort
}

/** The shipped default route, exported for diagnostics so a caller can tell an implicit default. */
export const LIVE_DEFAULT_ROUTE = DEFAULT_ROUTE
