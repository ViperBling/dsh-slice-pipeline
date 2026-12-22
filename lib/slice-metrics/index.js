/**
 * Host half of the development-statistics feature: two read-only query routes on the DSH protected
 * shared channel.
 *
 * Both routes are registered as exact Fetch routes below `/api`, which is the channel that already
 * refused unauthenticated callers and non-owner callers before this code runs. There is deliberately
 * no `/plugins/...` alternative: a route without that admission check is not a substitute for it.
 *
 * The query is cold: it runs only when a page is opened or a choice is made, uses asynchronous reads,
 * never writes, never starts a command, never reads a session log and never calls a model. Two
 * requests may run at once; more are refused with a fixed `busy` answer instead of being queued.
 */

import { join } from 'node:path'

import { MetricsError, discoverModules, resolveModuleDetail } from './discovery.js'
import { createBudget } from './budget.js'
import {
  ERROR_CODES, LIMITS, ROUTE_ENDPOINTS, ROUTE_PATHS, SCHEMA_VERSION, DATA_SOURCE,
  WARNING_CODES, failureOf, warningOf
} from './contract.js'
import { decodeRequest, failureResponse, successResponse } from './envelope.js'
import { buildModuleDetail } from './stats.js'

/** Roles whose approved route makes a model call a strong-model call. */
const STRONG_ROLES = Object.freeze(['designer', 'reviewer'])

/** Role whose approved route makes a model call a low-cost call. */
const LOW_COST_ROLE = 'task'

/**
 * Split one approved route setting into its `provider\\0model` identity, or null.
 * @param text - setting value, `provider/model`
 * @returns the identity, or null when it states no usable route
 */
function routeIdentityOf(text) {
  if (typeof text !== 'string') return null
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) return null
  return `${text.slice(0, slash)}\u0000${text.slice(slash + 1)}`
}

/**
 * The model routes the user approved, grouped by the resource class a proved call may be placed in.
 *
 * The routes come from the plugin settings, so a route here is the user's own approval rather than a
 * guess. A route approved for both a strong role and the low-cost role is ambiguous: it is removed
 * from both sets so no call is classified by it.
 * @param config - plugin config projection
 * @returns `{ strong, lowCost }` sets of `provider\\0model` identities
 */
function resourceRoutesOf(config) {
  const strong = new Set()
  const lowCost = new Set()
  for (const role of STRONG_ROLES) {
    const identity = routeIdentityOf(config?.roles?.[role])
    if (identity !== null) strong.add(identity)
  }
  const taskIdentity = routeIdentityOf(config?.roles?.[LOW_COST_ROLE])
  if (taskIdentity !== null) lowCost.add(taskIdentity)
  for (const identity of [...strong]) {
    if (!lowCost.has(identity)) continue
    strong.delete(identity)
    lowCost.delete(identity)
  }
  return { strong, lowCost }
}

/**
 * Build the warnings array of one response.
 * @param codes - warning codes collected by the request budget
 * @returns the wire warnings
 */
function warningsOf(codes) {
  return codes.map((code) => warningOf(code))
}

/**
 * Encode one success envelope the way the channel sends it.
 * @param rpcId - correlation id
 * @param value - response body
 * @returns the encoded body
 */
function encodeEnvelope(rpcId, value) {
  return JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } })
}

/**
 * Whether an encoded body fits its byte budget.
 * @param text - encoded body
 * @param limit - byte limit
 * @returns true when it fits
 */
function fits(text, limit) {
  return Buffer.byteLength(text, 'utf8') <= limit
}

/**
 * Build the list payload.
 * @param discovered - value returned by `discoverModules`
 * @returns the payload object
 */
function listPayloadOf(discovered) {
  return {
    schemaVersion: SCHEMA_VERSION,
    dataSource: DATA_SOURCE,
    workspace: discovered.workspace,
    modules: discovered.modules,
    truncated: discovered.truncated,
    warnings: warningsOf(discovered.warningCodes)
  }
}

/**
 * Build the detail payload.
 * @param resolved - value returned by `resolveModuleDetail`
 * @param detail - value returned by `buildModuleDetail`
 * @returns the payload object
 */
function detailPayloadOf(resolved, detail) {
  return {
    schemaVersion: SCHEMA_VERSION,
    dataSource: DATA_SOURCE,
    workspace: resolved.workspace,
    module: detail.module,
    summary: detail.summary,
    slices: detail.slices,
    // Optional comparison of the module's own samples; an older host simply leaves it out and the page
    // keeps showing the plain statistics.
    comparison: detail.comparison,
    // Additive origin gaps of the same samples: why each unknown sample is not production yet.
    originGaps: detail.originGaps,
    truncated: detail.truncated,
    captureTruncated: detail.captureTruncated === true,
    rowsTruncated: detail.rowsTruncated === true,
    warnings: []
  }
}

/**
 * Give a payload its warnings, adding the one fixed limit warning when it was cut short.
 * @param payload - payload to finish
 * @param budget - request budget
 * @returns the payload
 */
function finishPayload(payload, budget) {
  if (payload.truncated && !budget.warningCodes().includes(WARNING_CODES.limitReached)) budget.noteLimit()
  payload.warnings = warningsOf(budget.warningCodes())
  return payload
}

/**
 * Shrink the list until its encoded envelope fits, or report that nothing usable is left.
 * @param rpcId - correlation id
 * @param payload - list payload
 * @param budget - request budget
 * @returns the Response
 */
function listResponseOf(rpcId, payload, budget) {
  let text = encodeEnvelope(rpcId, finishPayload(payload, budget))
  while (!fits(text, LIMITS.listResponseBytes) && payload.modules.length > 0) {
    payload.modules = payload.modules.slice(0, -1)
    payload.truncated = true
    text = encodeEnvelope(rpcId, finishPayload(payload, budget))
  }
  if (!fits(text, LIMITS.listResponseBytes)) return failureResponse(rpcId, ERROR_CODES.limitExceeded)
  return successResponse(rpcId, payload)
}

/**
 * Shrink the detail until its encoded envelope fits: simple rows first, then the trailing Slices.
 * The computed summary is never dropped, so what remains is still a meaningful answer.
 * @param rpcId - correlation id
 * @param payload - detail payload
 * @param budget - request budget
 * @returns the Response
 */
function detailResponseOf(rpcId, payload, budget) {
  const encode = () => encodeEnvelope(rpcId, finishPayload(payload, budget))
  let text = encode()
  if (!fits(text, LIMITS.detailResponseBytes)) {
    // First drop the simplified tables; the summary of each Slice stays, marked partial at home.
    for (const slice of payload.slices) {
      if (slice.checks !== undefined) {
        slice.checks.entries = []
        if (slice.checks.completeness === 'complete') slice.checks.completeness = 'partial'
      }
      if (slice.rework !== undefined) {
        slice.rework.reviewEntries = []
        if (slice.rework.completeness === 'complete') slice.rework.completeness = 'partial'
      }
      if (Array.isArray(slice.phaseEntries) && slice.phaseEntries.length > 0) {
        slice.phaseEntries = []
        if (slice.time?.activeCompleteness === 'complete') slice.time.activeCompleteness = 'partial'
      }
    }
    // The per-sample rows of the comparison are the largest part nobody needs to read the group
    // totals: keep the groups and drop their rows first.
    if (payload.comparison !== undefined && payload.comparison !== null
      && Array.isArray(payload.comparison.groups)) {
      for (const group of payload.comparison.groups) group.samples = []
    }
    payload.rowsTruncated = true
    payload.truncated = true
    text = encode()
  }
  while (!fits(text, LIMITS.detailResponseBytes) && payload.slices.length > 1) {
    payload.slices = payload.slices.slice(0, -1)
    payload.rowsTruncated = true
    payload.truncated = true
    text = encode()
  }
  if (!fits(text, LIMITS.detailResponseBytes)) return failureResponse(rpcId, ERROR_CODES.limitExceeded)
  return successResponse(rpcId, payload)
}

/**
 * Register both query routes on the host connection.
 * @param ctx - Cordis context of the plugin
 * @param options - `{ getConfig, dshHome }`
 * @returns a disposer that withdraws both routes
 */
export function registerSliceMetricsRoutes(ctx, { getConfig, dshHome } = {}) {
  const fetchRoutes = ctx.connection?.fetch
  if (typeof fetchRoutes?.register !== 'function') return () => {}
  let active = 0

  function resolveDshHome() {
    if (typeof dshHome === 'string' && dshHome.trim() !== '') return dshHome
    const homeService = typeof ctx.get === 'function' ? ctx.get('dshHomePath') : undefined
    const resolved = typeof homeService === 'function' ? homeService() : homeService
    if (typeof resolved === 'string' && resolved.trim() !== '') return resolved
    return process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  }

  /**
   * Take one of the two concurrency slots.
   * @returns the release function, or null when both slots are busy
   */
  function occupy() {
    if (active >= LIMITS.concurrentRequests) return null
    active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      active -= 1
    }
  }

  /**
   * The workspace registry service of the running host, when it has one.
   * @returns the registry, or undefined
   */
  function registryOf() {
    if (typeof ctx.get !== 'function') return undefined
    const registry = ctx.get('workspaceRegistry')
    return registry !== undefined && registry !== null && typeof registry.get === 'function'
      ? registry
      : undefined
  }

  /**
   * Handle one exact request of one endpoint.
   * @param endpoint - endpoint this handler owns
   * @param request - incoming Fetch request
   * @returns the Response
   */
  async function handle(endpoint, request) {
    const decoded = await decodeRequest(request, endpoint)
    if (!decoded.ok) return decoded.response
    if (decoded.invalid !== null) return failureResponse(decoded.rpcId, decoded.invalid)
    const release = occupy()
    if (release === null) return failureResponse(decoded.rpcId, ERROR_CODES.busy)
    try {
      const registry = registryOf()
      if (registry === undefined) return failureResponse(decoded.rpcId, ERROR_CODES.hostUnavailable)
      const config = typeof getConfig === 'function' ? getConfig() : {}
      const budget = createBudget({ signal: request.signal })
      if (endpoint === ROUTE_ENDPOINTS.listModules) {
        const discovered = await discoverModules({
          registry, workspaceId: decoded.params.workspaceId, config, budget
        })
        return listResponseOf(decoded.rpcId, listPayloadOf(discovered), budget)
      }
      const resolved = await resolveModuleDetail({
        registry,
        workspaceId: decoded.params.workspaceId,
        config,
        budget,
        module: decoded.params.module,
        source: decoded.params.source
      })
      const detail = await buildModuleDetail({
        record: resolved.record,
        moduleName: decoded.params.module,
        source: decoded.params.source,
        moduleDirReal: resolved.moduleDir,
        budget,
        // The verified source root and module directory identities travel into the statistics layer,
        // so every later read of Slice material or old check evidence can prove it is still under the
        // same authorized directories.
        guard: resolved.guard,
        dshHome: resolveDshHome(),
        // Which model route belongs to which resource class is the user's own approved setting.
        resourceRoutes: resourceRoutesOf(config)
      })
      return detailResponseOf(decoded.rpcId, detailPayloadOf(resolved, detail), budget)
    } catch (error) {
      if (error instanceof MetricsError) return failureResponse(decoded.rpcId, error.code)
      // Unexpected failure: the browser gets a fixed answer; nothing about the failure leaves the host.
      try {
        ctx.logger?.warn?.(`slice-metrics: ${String(error?.message ?? error)}`)
      } catch { /* logging must not replace the answer */ }
      return failureResponse(decoded.rpcId, ERROR_CODES.hostUnavailable)
    } finally {
      release()
    }
  }

  const disposers = [
    fetchRoutes.register({
      path: ROUTE_PATHS.listModules,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => handle(ROUTE_ENDPOINTS.listModules, request)
    }),
    fetchRoutes.register({
      path: ROUTE_PATHS.moduleDetail,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => handle(ROUTE_ENDPOINTS.moduleDetail, request)
    })
  ]
  return () => {
    for (const dispose of disposers) {
      try {
        const result = dispose()
        if (result !== null && typeof result?.then === 'function') result.catch(() => {})
      } catch { /* one failing route must not keep the other registered */ }
    }
  }
}

export { ROUTE_PATHS, ROUTE_ENDPOINTS, failureOf }
