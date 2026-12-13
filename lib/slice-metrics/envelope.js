/**
 * Wire boundary of the two statistics routes.
 *
 * The DSH shared channel already answered "is this request admitted at all" before the route runs;
 * what is left here is the request envelope and the exact parameters this plugin accepts. Anything
 * else — an oversized body, a malformed envelope, an unknown field, a path-shaped argument — is
 * refused before the statistics layer is reached, and the refusal names a fixed reason instead of
 * echoing what arrived.
 */

import {
  ERROR_CODES, LIMITS, MODULE_NAME, ROUTE_ENDPOINTS, WINDOWS_RESERVED_NAME, failureOf
} from './contract.js'
import { isPlainObject } from './budget.js'

/**
 * Read the request body up to the plugin's own limit.
 * @param request - incoming request
 * @returns the body bytes, or null when it exceeds the limit
 */
async function readLimitedBody(request) {
  const body = request.body
  if (body === null || body === undefined || typeof body.getReader !== 'function') {
    const buffer = Buffer.from(await request.arrayBuffer())
    return buffer.byteLength > LIMITS.requestBodyBytes ? null : buffer
  }
  const reader = body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > LIMITS.requestBodyBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try {
      reader.releaseLock()
    } catch { /* an already-cancelled reader has no lock to release */ }
  }
  return Buffer.concat(chunks, total)
}

/** Largest identifier accepted as a workspace id, in UTF-8 bytes. */
const WORKSPACE_ID_MAX_BYTES = 256

/** The parameters each endpoint accepts, and nothing else. */
const PARAMETERS = Object.freeze({
  [ROUTE_ENDPOINTS.listModules]: ['workspaceId'],
  [ROUTE_ENDPOINTS.moduleDetail]: ['workspaceId', 'module', 'source']
})

/** Material sources of one module. */
export const MODULE_SOURCES = Object.freeze(['project', 'fallback'])

/**
 * One response with a fixed text and status; used for transport-level refusals only.
 * @param status - HTTP status
 * @param text - fixed body text
 * @returns the Response
 */
export function textResponse(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

/**
 * One success envelope.
 * @param rpcId - correlation id of the request
 * @param value - response body
 * @returns the Response
 */
export function successResponse(rpcId, value) {
  return Response.json({
    type: 'server-response',
    rpcId,
    result: { ok: true, value }
  })
}

/**
 * One business failure envelope with a fixed code and sentence.
 * @param rpcId - correlation id of the request
 * @param code - one of `ERROR_CODES`
 * @returns the Response
 */
export function failureResponse(rpcId, code) {
  return Response.json({ type: 'server-response', rpcId, result: failureOf(code) })
}

/**
 * Whether a value is a usable workspace id: a non-empty string within the byte limit.
 * @param value - candidate
 * @returns true when the registry can be asked for it
 */
function usableWorkspaceId(value) {
  return typeof value === 'string' && value.trim() !== ''
    && Buffer.byteLength(value, 'utf8') <= WORKSPACE_ID_MAX_BYTES
}

/**
 * Whether a value is a usable module short name.
 * @param value - candidate
 * @returns true for a legal module directory name
 */
function usableModuleName(value) {
  return typeof value === 'string' && MODULE_NAME.test(value) && !WINDOWS_RESERVED_NAME.test(value)
}

/**
 * Validate the payload of one endpoint.
 * @param endpoint - route endpoint
 * @param payload - decoded payload
 * @returns `{ ok: true, params }` or `{ ok: false }`
 */
function validatePayload(endpoint, payload) {
  if (!isPlainObject(payload)) return { ok: false }
  const allowed = PARAMETERS[endpoint]
  if (allowed === undefined) return { ok: false }
  const keys = Object.keys(payload)
  if (keys.some((key) => !allowed.includes(key))) return { ok: false }
  if (!usableWorkspaceId(payload.workspaceId)) return { ok: false }
  if (endpoint === ROUTE_ENDPOINTS.listModules) {
    return { ok: true, params: { workspaceId: payload.workspaceId } }
  }
  if (!usableModuleName(payload.module)) return { ok: false }
  if (!MODULE_SOURCES.includes(payload.source)) return { ok: false }
  return {
    ok: true,
    params: { workspaceId: payload.workspaceId, module: payload.module, source: payload.source }
  }
}

/**
 * Decode one request into the parameters of its endpoint.
 *
 * The body is read through the channel's own request object: the method and the media type are
 * checked first, then the raw bytes are counted against the plugin's independent 4 KiB limit, and
 * only then is the envelope decoded.
 * @param request - incoming Fetch request of the shared channel
 * @param endpoint - endpoint this route owns
 * @returns `{ ok: true, rpcId, params }` or `{ ok: false, response }`
 */
export async function decodeRequest(request, endpoint) {
  if (request.method !== 'POST') return { ok: false, response: textResponse(404, 'not found') }
  const mediaType = (request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    return { ok: false, response: textResponse(415, 'content type must be application/json') }
  }
  // The channel has its own limit; this one is stricter and is checked while reading, so a body over
  // it is refused without ever being buffered whole.
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > LIMITS.requestBodyBytes) {
    return { ok: false, response: textResponse(413, 'request body too large') }
  }
  let bytes
  try {
    bytes = await readLimitedBody(request)
  } catch (error) {
    if (error?.code === 'BODY_TOO_LARGE') {
      return { ok: false, response: textResponse(413, 'request body too large') }
    }
    return { ok: false, response: textResponse(400, 'body is not readable') }
  }
  if (bytes === null) return { ok: false, response: textResponse(413, 'request body too large') }
  let body
  try {
    body = JSON.parse(bytes.toString('utf8'))
  } catch {
    return { ok: false, response: textResponse(400, 'body is not JSON') }
  }
  if (!isPlainObject(body)
    || body.type !== 'client-request'
    || typeof body.rpcId !== 'string' || body.rpcId === ''
    || typeof body.method !== 'string'
    || !Object.hasOwn(body, 'payload')) {
    return { ok: false, response: textResponse(400, 'invalid client-request envelope') }
  }
  if (body.method !== endpoint) {
    return { ok: false, response: textResponse(400, 'method does not match endpoint') }
  }
  const validated = validatePayload(endpoint, body.payload)
  if (!validated.ok) {
    return { ok: true, rpcId: body.rpcId, params: null, invalid: ERROR_CODES.invalidArgument }
  }
  return { ok: true, rpcId: body.rpcId, params: validated.params, invalid: null }
}
