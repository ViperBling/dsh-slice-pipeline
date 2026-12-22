/**
 * Independent owner verification for the live delivery authority.
 *
 * The host's blocking question entry answers on behalf of a live ordinary root, but its return value
 * names no answering person. The only public host fact that identifies a person is an admitted
 * WebServer request's `PeerScope`: `peer.principal.kind === 'owner'` and `peer.interactions === 'answer'`
 * are established by the host's own credential verifier, never by the model, a setting or a request
 * parameter.
 *
 * One human click stays on the native question card. The host wraps the question in a one-time random
 * witness id (`dsh-slice-pipeline-witness-<uuid>`), and an owner-authenticated client returns the chosen
 * label to the owner-only route while the native question is still in flight. A challenge that the host
 * did not create, an answer that differs from what the host really received, a witness sent after the
 * question ended, a non-owner peer and a replayed witness all authorize nothing.
 *
 * @module dsh-slice-pipeline/slice-module/live-person
 */

import { createHash, randomUUID } from 'node:crypto'
import { consentAnswerOf } from './delivery-consent.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'

/** Prefix of the random witness question id the owner client recognizes. */
export const WITNESS_ID_PREFIX = 'dsh-slice-pipeline-witness-'
/** The single owner-only witness route of the live authority. */
export const WITNESS_DECISION_PATH = '/plugin/dsh-slice-pipeline/live-authority/decision'
/** Largest JSON body accepted by the witness route. */
const MAX_BODY_BYTES = 8192
/** How many settled challenges are kept for replay detection and audit. */
const MAX_SETTLED_CHALLENGES = 500
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/
const CONSENT_MODES = ['team-v2', 'legacy']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** Stable JSON text with object keys sorted, so equal values hash equally across call sites. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function nowIso(now) {
  return now()
}

function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

function dirKeyOf(value) {
  const text = textOf(value)
  if (text === '') return ''
  try {
    return pathKey(resolveAbsolute(text))
  } catch {
    return ''
  }
}

function scopeOf(value) {
  if (!isPlainObject(value)) return null
  const moduleRef = textOf(value.moduleRef)
  const planGeneration = Number.isSafeInteger(value.planGeneration) ? value.planGeneration : null
  if (moduleRef === '' || planGeneration === null || planGeneration < 1) return null
  return { moduleRef, planGeneration }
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
 * Why one structured consent fact bundle is incomplete, or '' when it is complete.
 * @param facts - the structured facts module-actions handed to the consent question
 * @returns a Chinese sentence, or ''
 */
export function consentFactsProblemOf(facts) {
  if (!isPlainObject(facts)) return '项目试用审批缺少结构化范围事实（moduleName / moduleDir / 计划代次 / 版本 / 模式 / 决定号）'
  if (textOf(facts.moduleName) === '') return '项目试用审批的结构化事实缺少模块名'
  if (dirKeyOf(facts.moduleDir) === '') return '项目试用审批的结构化事实缺少绝对模块目录'
  if (!Number.isSafeInteger(facts.planGeneration) || facts.planGeneration < 1) return '项目试用审批的结构化事实缺少计划代次'
  if (!Number.isSafeInteger(facts.revision) || facts.revision < 1) return '项目试用审批的结构化事实缺少原始模块版本'
  if (textOf(facts.decisionId) === '') return '项目试用审批的结构化事实缺少决定编号'
  if (!CONSENT_MODES.includes(textOf(facts.mode))) return '项目试用审批的结构化事实缺少启停模式'
  if (!isPlainObject(facts.workspace) || textOf(facts.workspace.name) === ''
    || textOf(facts.workspace.vcs) === '' || textOf(facts.workspace.hostRoot) === '') {
    return '项目试用审批的结构化事实缺少工作区绑定'
  }
  if (!Array.isArray(facts.roots) || facts.roots.length === 0) return '项目试用审批的结构化事实缺少真实根集合'
  for (const root of facts.roots) {
    if (!isPlainObject(root) || textOf(root.name) === '' || textOf(root.vcs) === '' || textOf(root.root) === '') {
      return '项目试用审批的结构化事实里有不完整的真实根'
    }
  }
  return ''
}

/**
 * Check the caller is the exact live ordinary root the host registered.
 * @param ctx - Cordis context
 * @param agent - claimed live agent
 * @returns `{ ok, agent, rootId, problem }`
 */
export async function liveRootOf(ctx, agent) {
  if (!isPlainObject(agent) || textOf(agent.id) === '') {
    return { ok: false, problem: '拿不到当前根会话身份，宿主没法核实这次审批' }
  }
  const agents = serviceOf(ctx, 'agents')
  if (typeof agents?.get !== 'function') return { ok: false, problem: '宿主没有活会话登记（agents.get），不能核实当前会话' }
  let live = null
  try {
    live = agents.get(agent.id)
  } catch {
    live = null
  }
  if (live !== agent) {
    return { ok: false, problem: '调用者不是宿主登记的那个活会话实例（冒名或会话已不在），不能发起审批' }
  }
  const subagents = serviceOf(ctx, 'subagents')
  if (typeof subagents?.rootOf !== 'function') return { ok: false, problem: '宿主没有会话归属服务（subagents.rootOf），不能核实根会话' }
  let root = null
  try {
    root = await subagents.rootOf(live)
  } catch {
    return { ok: false, problem: '宿主没能回答这次调用属于哪个根会话' }
  }
  const rootId = textOf(root?.id) || textOf(root?.session?.id)
  if (rootId === '' || rootId !== textOf(agent.id)) {
    return { ok: false, problem: '这次调用不是根会话发起的：子智能体或委派调用不能替本人确认审批' }
  }
  const query = serviceOf(ctx, 'sessionQuery')
  if (typeof query?.readSession !== 'function') {
    return { ok: false, problem: '宿主没有 sessionQuery.readSession，不能确认答复会话是普通会话' }
  }
  let origin = ''
  try {
    const snapshot = await query.readSession(agent.id)
    origin = textOf(snapshot?.session?.origin) || textOf(snapshot?.session?.header?.origin)
  } catch {
    return { ok: false, problem: '读不到这个会话的记录，不能确认它是普通会话' }
  }
  if (origin === 'subagent') return { ok: false, problem: '这个会话是子智能体会话，不能替本人确认审批' }
  return { ok: true, agent: live, rootId }
}

/**
 * Re-check a root id independently of the ask call: it must still be the live ordinary root.
 * @param ctx - Cordis context
 * @param sessionId - claimed root session id
 * @returns `{ ok, rootId, problem }`
 */
export async function liveRootById(ctx, sessionId) {
  const id = textOf(sessionId)
  if (id === '') return { ok: false, problem: '缺少答复根会话编号' }
  const agents = serviceOf(ctx, 'agents')
  if (typeof agents?.get !== 'function') return { ok: false, problem: '宿主没有活会话登记（agents.get），不能独立复核答复根' }
  let live = null
  try {
    live = agents.get(id)
  } catch {
    live = null
  }
  if (!isPlainObject(live)) return { ok: false, problem: '答复根会话已经不在（不是活会话），这次答复作废' }
  const subagents = serviceOf(ctx, 'subagents')
  if (typeof subagents?.rootOf !== 'function') return { ok: false, problem: '宿主没有会话归属服务（subagents.rootOf）' }
  let root = null
  try {
    root = await subagents.rootOf(live)
  } catch {
    return { ok: false, problem: '宿主没能回答答复根属于哪个根会话' }
  }
  const rootId = textOf(root?.id) || textOf(root?.session?.id)
  if (rootId === '' || rootId !== id) return { ok: false, problem: '答复会话不是根会话' }
  const query = serviceOf(ctx, 'sessionQuery')
  if (typeof query?.readSession !== 'function') return { ok: false, problem: '宿主没有 sessionQuery.readSession' }
  let origin = ''
  try {
    const snapshot = await query.readSession(id)
    origin = textOf(snapshot?.session?.origin) || textOf(snapshot?.session?.header?.origin)
  } catch {
    return { ok: false, problem: '读不到答复会话的记录' }
  }
  if (origin === 'subagent') return { ok: false, problem: '答复会话是子智能体会话，不能替本人确认审批' }
  return { ok: true, rootId }
}

function writeJson(res, status, payload) {
  if (res === null || typeof res !== 'object') return
  try {
    if (typeof res.writeHead === 'function') {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      })
    }
    if (typeof res.end === 'function') res.end(JSON.stringify(payload))
  } catch {
    /* a client that disconnected cannot change a decision */
  }
}

/** One header value from a Node incoming request, without assuming its key casing. */
function headerOf(req, name) {
  const headers = req?.headers
  if (headers === null || typeof headers !== 'object') return ''
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim()
  return ''
}

/**
 * A second same-origin fence at the witness handler itself.
 *
 * The host's own `webserver/authorize` already refuses a cross-site or foreign-origin request before a
 * route handler runs (`dsh-client-connection/src/api-request-trust.ts` checks Host, `sec-fetch-site` and
 * an attached Origin). This handler refuses the same facts again when the headers are present, so the
 * route does not depend on that layer staying in front of it.
 * @returns a Chinese reason, or '' when the request may proceed
 */
function crossOriginProblemOf(req) {
  const site = headerOf(req, 'sec-fetch-site').toLowerCase()
  if (site === 'cross-site') return '跨站请求不能回传审批见证'
  const host = headerOf(req, 'host')
  const origin = headerOf(req, 'origin')
  // Without an Origin the native Host fence is the owner of the check; no comparison is invented here.
  if (host === '' || origin === '') return ''
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return '审批见证只接受本机 http(s) 同源请求'
    const hostUrl = new URL(`${originUrl.protocol}//${host}`)
    if (originUrl.host !== hostUrl.host) return '审批见证的 Origin 与 Host 不一致（跨源）'
    return ''
  } catch {
    return '审批见证的 Origin/Host 不可解析'
  }
}

/**
 * Whether the admitted peer or its transport is really gone; a closed request never records a witness.
 *
 * A standard Node `IncomingMessage` is auto-destroyed once its body was fully consumed: after a normal
 * EOF it reports `destroyed === true` together with `complete === true` and `aborted === false`, while
 * the client is still waiting for the response. `destroyed` alone is therefore not a disconnect; the
 * signals are an aborted peer, an aborted/incomplete request body, a destroyed underlying socket or a
 * destroyed response.
 */
function connectionGoneOf(req, res, peer) {
  if (peer?.signal?.aborted === true) return true
  if (req?.aborted === true) return true
  if (req?.complete === false) return true
  if (req?.socket?.destroyed === true) return true
  if (res?.destroyed === true) return true
  return false
}

/** Read a bounded JSON body from an incoming request. */
async function readJsonBody(req) {
  let size = 0
  const chunks = []
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      size += buffer.length
      if (size > MAX_BODY_BYTES) return { ok: false, status: 413, problem: '请求体过大：不接受' }
      chunks.push(buffer)
    }
  } catch {
    return { ok: false, status: 400, problem: '请求体没有读出来' }
  }
  if (size === 0) return { ok: false, status: 400, problem: '请求体为空' }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return { ok: true, value }
  } catch {
    return { ok: false, status: 400, problem: '请求体不是合法 JSON' }
  }
}

/**
 * The owner-only witness channel of one context.
 *
 * The route is registered with `auth: 'required'` on the host WebServer. Its handler receives the
 * admitted `PeerScope`; only `principal.kind === 'owner'` with `interactions === 'answer'` may return a
 * witness, and only while the native question is still in flight. No list or content of questions is
 * ever served: the client only reacts to the witness id it already saw on its own question card.
 * @param options - `{ ctx, now? }`
 * @returns `{ get available, get problem, decisionPath, witnessPrefix, createChallenge, closeChallenge, failChallenge, findForVerify, dispose }`
 */
export function createOwnerChannel({ ctx, now = () => new Date().toISOString() } = {}) {
  const challenges = new Map()
  const byOriginal = new Map()
  const disposers = []
  let available = false
  let problem = '宿主没有 WebServer（webServer.register）：没有可独立识别 owner 的回传通道'
  let disposed = false
  /** Which route registration is current; an old route's cleanup must not clear a newer route. */
  let routeGeneration = 0

  function prune() {
    if (challenges.size <= MAX_SETTLED_CHALLENGES) return
    const settled = [...challenges.values()]
      .filter((item) => item.state !== 'asking')
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    for (const item of settled.slice(0, Math.max(0, challenges.size - MAX_SETTLED_CHALLENGES))) {
      challenges.delete(item.id)
      const key = originalKeyOf(item)
      if (byOriginal.get(key) === item) byOriginal.delete(key)
    }
  }

  function originalKeyOf(challenge) {
    return `${textOf(challenge?.subject?.sessionId)}\u0000${textOf(challenge?.kind)}\u0000${textOf(challenge?.originalQuestionId)}`
  }

  async function handleDecision(req, res, peer) {
    try {
      if (!isPlainObject(peer) || peer?.principal?.kind !== 'owner' || peer?.interactions !== 'answer') {
        writeJson(res, 403, { ok: false, problem: '只有已认证的本机 owner 客户端可以回传审批见证' })
        return
      }
      if (peer?.signal?.aborted === true) {
        writeJson(res, 403, { ok: false, problem: '这次连接已经失效：不能回传审批见证' })
        return
      }
      const crossOrigin = crossOriginProblemOf(req)
      if (crossOrigin !== '') {
        writeJson(res, 403, { ok: false, problem: crossOrigin })
        return
      }
      const method = textOf(req?.method).toUpperCase()
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, problem: '见证只接受 POST' })
        return
      }
      // Exact media type only: `application/json` with optional parameters, never `application/jsonp` or
      // another `application/json*` type.
      const contentType = headerOf(req, 'content-type').toLowerCase()
      const mediaType = contentType.split(';')[0].trim()
      if (mediaType !== 'application/json') {
        writeJson(res, 415, { ok: false, problem: '见证请求必须是 application/json' })
        return
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        writeJson(res, body.status, { ok: false, problem: body.problem })
        return
      }
      // Re-check after the asynchronous body read: a peer or socket that went away during the read
      // must not leave a recorded witness behind.
      if (peer?.signal?.aborted === true || connectionGoneOf(req, res, peer)) {
        writeJson(res, 403, { ok: false, problem: '读取请求期间连接已经断开：不能回传审批见证' })
        return
      }
      const payload = body.value
      if (!isPlainObject(payload)) {
        writeJson(res, 400, { ok: false, problem: '见证请求必须是 JSON 对象' })
        return
      }
      const keys = Object.keys(payload)
      if (keys.some((key) => key !== 'id' && key !== 'selected')) {
        writeJson(res, 400, { ok: false, problem: '见证请求只接受 id 与 selected' })
        return
      }
      const id = textOf(payload.id)
      if (!id.startsWith(WITNESS_ID_PREFIX)) {
        writeJson(res, 400, { ok: false, problem: '见证编号不是本插件发起的随机题号' })
        return
      }
      const selected = payload.selected
      if (!Array.isArray(selected) || selected.length !== 1 || typeof selected[0] !== 'string') {
        writeJson(res, 400, { ok: false, problem: '见证必须明确选择一个选项' })
        return
      }
      const challenge = challenges.get(id)
      if (challenge === undefined) {
        writeJson(res, 404, { ok: false, problem: '没有这个进行中的审批见证挑战' })
        return
      }
      if (challenge.state !== 'asking') {
        writeJson(res, 409, { ok: false, problem: '这次原生问答已经结束，不再接受见证' })
        return
      }
      if (challenge.decision !== null) {
        writeJson(res, 409, { ok: false, problem: '这次审批见证已经回传过' })
        return
      }
      const at = nowIso(now)
      const approve = textOf(challenge.intent?.approve)
      const reject = textOf(challenge.intent?.reject)
      if (selected[0] !== approve && selected[0] !== reject) {
        writeJson(res, 400, { ok: false, problem: '见证选择的标签不是这道题提供的选项' })
        return
      }
      challenge.decision = {
        selected: [selected[0]],
        at,
        peerId: textOf(peer.id),
        principal: { kind: 'owner' },
        interactions: 'answer'
      }
      writeJson(res, 200, { ok: true, accepted: true })
    } catch {
      writeJson(res, 500, { ok: false, problem: '见证没有处理' })
    }
  }

  function registerRoute(webServer) {
    const generation = ++routeGeneration
    if (webServer === null || typeof webServer !== 'object' || typeof webServer.register !== 'function') {
      available = false
      problem = '宿主没有 WebServer（webServer.register）：没有可独立识别 owner 的回传通道'
      return () => {}
    }
    try {
      const dispose = webServer.register({
        kind: 'exact',
        path: WITNESS_DECISION_PATH,
        auth: 'required',
        handler: handleDecision
      })
      let done = false
      const once = () => {
        if (done) return
        done = true
        try { if (typeof dispose === 'function') dispose() } catch { /* a failing disposer must not keep the route attached */ }
        if (generation === routeGeneration) {
          available = false
          problem = 'owner 见证路由已卸载（webServer 不可用或重新装载）：没有可独立识别 owner 的回传通道'
        }
      }
      disposers.push(once)
      available = true
      problem = ''
      return once
    } catch (error) {
      available = false
      problem = `owner 见证路由没有注册成功（${String(error?.message ?? error)}）：没有可独立识别 owner 的回传通道`
      return () => {}
    }
  }

  // The route is registered when the host WebServer is available; a context whose service is not
  // ready yet is wired through Cordis' own service injection, never a timer or an event listener.
  if (ctx !== null && typeof ctx === 'object' && typeof ctx.inject === 'function') {
    try {
      const off = ctx.inject(['webServer'], (child) => {
        if (disposed) return
        try {
          child.effect(() => {
            const webServer = child.webServer ?? (typeof child.get === 'function' ? child.get('webServer') : undefined)
            return registerRoute(webServer)
          }, 'live-authority: owner witness route')
        } catch (error) {
          available = false
          problem = `owner 见证路由没有注册成功（${String(error?.message ?? error)}）`
        }
      })
      // Cordis `ctx.inject()` yields a Fiber object carrying `.dispose()` (not a plain function);
      // release whichever shape it returned so unloading the plugin never leaks the injection.
      const release = typeof off === 'function'
        ? off
        : (typeof off?.dispose === 'function' ? () => off.dispose() : null)
      if (release !== null) disposers.push(release)
    } catch (error) {
      available = false
      problem = `owner 见证路由没有注册成功（${String(error?.message ?? error)}）`
    }
  } else {
    const webServer = serviceOf(ctx, 'webServer')
    if (webServer !== undefined) {
      registerRoute(webServer)
    }
  }

  return {
    get available() { return available && !disposed },
    get problem() { return problem },
    decisionPath: WITNESS_DECISION_PATH,
    witnessPrefix: WITNESS_ID_PREFIX,

    /**
     * Bind one random witness id to the exact question, instance, options and structured facts.
     * @param input - `{ question, kind, subject, moduleDir, scope, version, facts, installation }`
     * @returns `{ id, hostQuestion, challenge }`
     */
    createChallenge(input = {}) {
      const question = clone(input.question)
      const witnessId = `${WITNESS_ID_PREFIX}${randomUUID()}`
      const hostQuestion = { ...question, id: witnessId }
      const at = nowIso(now)
      const challenge = {
        id: witnessId,
        originalQuestionId: textOf(question.id),
        originalQuestionSha256: sha256(question),
        hostQuestionSha256: sha256(hostQuestion),
        hostQuestion,
        kind: textOf(input.kind),
        subject: {
          rootId: textOf(input.subject?.rootId),
          sessionId: textOf(input.subject?.sessionId)
        },
        moduleDir: textOf(input.moduleDir),
        scope: isPlainObject(input.scope) ? { ...input.scope } : null,
        version: Number.isSafeInteger(input.version) ? input.version : null,
        facts: isPlainObject(input.facts) ? clone(input.facts) : null,
        intent: {
          approve: textOf(question?.intent?.approve),
          reject: textOf(question?.intent?.reject)
        },
        installation: isPlainObject(input.installation) ? { ...input.installation } : null,
        createdAt: at,
        state: 'asking',
        decision: null,
        answerSha256: null,
        answeredAt: '',
        consumedAt: null,
        consuming: false
      }
      challenges.set(witnessId, challenge)
      byOriginal.set(originalKeyOf(challenge), challenge)
      prune()
      return { id: witnessId, hostQuestion, challenge }
    },

    /**
     * Close the challenge when the native ask settles. No witness may arrive after this point.
     * @param witnessId - the random witness id
     * @param restoredAnswer - the answer after its ids were restored to the original question id
     */
    closeChallenge(witnessId, restoredAnswer) {
      const challenge = challenges.get(witnessId)
      if (challenge === undefined) return
      challenge.state = 'answered'
      challenge.answeredAt = nowIso(now)
      challenge.answerSha256 = isPlainObject(restoredAnswer) ? sha256(restoredAnswer) : null
    },

    /** Mark a challenge failed when the native ask threw; it can never be witnessed. */
    failChallenge(witnessId) {
      const challenge = challenges.get(witnessId)
      if (challenge === undefined) return
      challenge.state = 'failed'
      challenge.answeredAt = nowIso(now)
      challenge.answerSha256 = null
    },

    /**
     * Find the challenge one verify call names by its original question, instance and kind.
     * @returns the challenge, or null when no such host-issued question exists
     */
    findForVerify({ question, subject, kind, installation } = {}) {
      const key = `${textOf(subject?.sessionId)}\u0000${textOf(kind)}\u0000${textOf(question?.id)}`
      const challenge = byOriginal.get(key)
      if (challenge === undefined) return null
      if (!sameInstallation(challenge.installation, installation)) return null
      if (challenge.originalQuestionSha256 !== sha256(question)) return null
      return challenge
    },

    /** Remove the route and every pending challenge. Idempotent. */
    dispose() {
      if (disposed) return
      disposed = true
      routeGeneration += 1
      for (const dispose of [...disposers].reverse()) {
        try { dispose() } catch { /* a failing disposer must not keep the route attached */ }
      }
      disposers.length = 0
      challenges.clear()
      byOriginal.clear()
      available = false
    }
  }
}

/** Put the original question id back into the answer items the native ask returned. */
function restoreAnswerIds(answer, witnessId, originalId) {
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) return answer
  return {
    ...answer,
    answers: answer.answers.map((item) => (
      isPlainObject(item) && textOf(item.id) === witnessId ? { ...item, id: originalId } : item
    ))
  }
}

/**
 * Build the independent person verifier over the owner witness channel.
 * @param options - `{ ctx, installation, channel, store, now? }`
 * @returns `{ ask, verify, source: 'host' }`
 */
export function createPersonVerifier({ ctx, installation, channel, store, now = () => new Date().toISOString() } = {}) {
  function fail(reason) {
    return { ok: false, reason }
  }

  /**
   * Ask one approval question through the native host entry while marking it with a random witness id.
   * The owner client returns the chosen label to the owner-only route before the native answer settles.
   * @param args - `{ agent, signal, question, kind, subject?, moduleDir?, scope?, version?, facts? }`
   * @returns the native answer with the original question id restored
   */
  async function ask(args = {}) {
    const question = args?.question
    const kind = textOf(args?.kind)
    if (!isPlainObject(question) || textOf(question.id) === '') throw new Error('审批问题不完整：缺少 question.id')
    if (kind === '') throw new Error('审批缺少 kind')
    if (!isPlainObject(question.intent) || textOf(question.intent.kind) !== 'approval'
      || textOf(question.intent.approve) === '' || textOf(question.intent.reject) === '') {
      throw new Error('审批问题必须是 intent.kind=approval 的非计时问题')
    }
    if (!channel.available) {
      const error = new Error(`没有可用的 owner 见证通道（${channel.problem}）：不能发起无法独立确认答者的审批`)
      error.code = 'NO_OWNER_CHANNEL'
      throw error
    }
    const live = await liveRootOf(ctx, args?.agent)
    if (!live.ok) {
      const error = new Error(live.problem)
      error.code = 'CALLER_NOT_LIVE'
      throw error
    }
    const facts = isPlainObject(args?.facts) ? clone(args.facts) : null
    if (kind === 'project-consent') {
      const factsProblem = consentFactsProblemOf(facts)
      if (factsProblem !== '') throw new Error(`${factsProblem}：不发起无法独立核对范围与版本的审批`)
    }
    const scope = scopeOf(args?.scope)
    const version = Number.isSafeInteger(args?.version) ? args.version : null
    const moduleDir = textOf(args?.moduleDir) || textOf(facts?.moduleDir)
    const subject = { rootId: live.rootId, sessionId: live.rootId }
    const created = channel.createChallenge({
      question, kind, subject, moduleDir, scope, version, facts, installation
    })
    const userQuestions = serviceOf(ctx, 'userQuestions')
    if (userQuestions === null || typeof userQuestions?.ask !== 'function') {
      channel.failChallenge(created.id)
      const error = new Error('宿主没有问答入口（userQuestions.ask）；不能发起这次审批')
      error.code = 'NO_ENTRY'
      throw error
    }
    let raw = null
    try {
      raw = await userQuestions.ask({ agent: live.agent, signal: args?.signal, questions: [created.hostQuestion] })
    } catch (error) {
      channel.failChallenge(created.id)
      throw error
    }
    const restored = restoreAnswerIds(raw, created.id, textOf(question.id))
    channel.closeChallenge(created.id, restored)
    return restored
  }

  /**
   * Independently verify one approval: the live ordinary root, the host-issued witness challenge, the
   * answer the host really received, the owner-authenticated witness returned while the question was in
   * flight, the structured scope/version and the installation. A replay or any mismatch authorizes
   * nothing.
   * @param args - `{ kind, subject, question, answer, installation, moduleDir?, scope?, version?, at? }`
   * @returns `{ ok: true, verified: true, subject, scope?, version?, at, evidence }` or `{ ok: false, reason }`
   */
  async function verify(args = {}) {
    try {
      if (!sameInstallation(args?.installation, installation)) return fail('安装身份和本机受信权威不一致：不授权')
      const kind = textOf(args?.kind)
      if (kind === '') return fail('审批缺少 kind：不授权')
      const subject = isPlainObject(args?.subject) ? args.subject : {}
      const rootId = textOf(subject.rootId)
      const sessionId = textOf(subject.sessionId)
      if (rootId === '' || sessionId === '' || rootId !== sessionId) {
        return fail('审批答复主体不是同一个根会话：不授权')
      }
      const question = args?.question
      const answer = args?.answer
      if (!isPlainObject(question) || !isPlainObject(answer)) return fail('审批问题或答复不完整：不授权')
      const challenge = channel.findForVerify({ question, subject, kind, installation })
      if (challenge === null) {
        return fail('没有宿主发起这次审批的见证挑战（题目不是经本宿主封装发起，或已失效）：不能仅凭调用参数自证')
      }
      if (challenge.consumedAt !== null || challenge.consuming === true) {
        return fail('这次审批的见证已经用过（重放）：不授权')
      }
      challenge.consuming = true
      try {
        if (challenge.kind !== kind) return fail('审批类型和发起时不一致：不授权')
        if (textOf(challenge.subject?.rootId) !== rootId) return fail('答复根和发起审批的根不一致：不授权')
        if (textOf(args?.moduleDir) !== '' && dirKeyOf(args.moduleDir) !== dirKeyOf(challenge.moduleDir)) {
          return fail('模块目录和发起审批时不一致：不授权')
        }
        if (args?.scope !== undefined && args?.scope !== null) {
          const scope = scopeOf(args.scope)
          if (scope === null || challenge.scope === null
            || scope.moduleRef !== challenge.scope.moduleRef || scope.planGeneration !== challenge.scope.planGeneration) {
            return fail('范围和发起审批时不一致：不授权')
          }
        }
        if (args?.version !== undefined && args?.version !== null && args.version !== challenge.version) {
          return fail('版本和发起审批时不一致：不授权')
        }
        const live = await liveRootById(ctx, sessionId)
        if (!live.ok) return fail(`${live.problem}：不授权`)
        if (challenge.state !== 'answered') return fail('原生问答尚未结束或未形成答复：不授权')
        if (challenge.answerSha256 === null || challenge.answerSha256 !== sha256(answer)) {
          return fail('答复和宿主实际收到的答复不一致（被改过或不是同一次）：不授权')
        }
        if (challenge.decision === null) {
          return fail('没有收到 owner 客户端对这次审批的回传见证（原生问答结束时仍未见证）：不授权')
        }
        const decision = challenge.decision
        if (textOf(decision.peerId) === '' || decision.principal?.kind !== 'owner' || decision.interactions !== 'answer') {
          return fail('见证不是已认证的本机 owner 客户端回传的：不授权')
        }
        const verdict = consentAnswerOf(question, answer)
        if (!verdict.approved) return fail(`${verdict.problem}：不授权`)
        const selected = answer.answers[0].selected[0]
        if (decision.selected.length !== 1 || decision.selected[0] !== selected) {
          return fail('owner 见证选择的标签和原生答复不一致：不授权')
        }
        if (kind === 'project-consent') {
          const factsProblem = consentFactsProblemOf(challenge.facts)
          if (factsProblem !== '') return fail(`${factsProblem}：不能形成独立的项目授权证据，不授权`)
        }
        challenge.consumedAt = nowIso(now)
        challenge.consuming = false
        if (kind === 'project-consent') {
          const evidence = {
            kind: 'project-consent',
            approved: true,
            installation: { ...installation },
            subject: { rootId, sessionId },
            ownerPeerId: textOf(decision.peerId),
            questionId: challenge.originalQuestionId,
            callId: challenge.originalQuestionId,
            questionSha256: challenge.originalQuestionSha256,
            answerSha256: challenge.answerSha256,
            witnessId: challenge.id,
            at: nowIso(now),
            facts: clone(challenge.facts),
            moduleDir: textOf(challenge.facts.moduleDir),
            revokedAt: null
          }
          const written = await store.mutate((state) => {
            state.consentEvidence[challenge.originalQuestionId] = evidence
            return { ok: true }
          })
          if (written.ok !== true) {
            return fail(`本人确认已收到，但独立证据没有落盘（${written.problem}）：项目试用授权仍不可用`)
          }
        }
        return {
          ok: true,
          verified: true,
          subject: { rootId },
          ...(challenge.scope === null ? {} : { scope: { ...challenge.scope } }),
          ...(challenge.version === null ? {} : { version: challenge.version }),
          at: nowIso(now),
          evidence: {
            challengeId: challenge.id,
            peerId: textOf(decision.peerId),
            questionId: challenge.originalQuestionId,
            questionSha256: challenge.originalQuestionSha256,
            answerSha256: challenge.answerSha256,
            kind
          }
        }
      } finally {
        challenge.consuming = false
      }
    } catch (error) {
      return fail(`独立复核没有完成（${String(error?.message ?? error)}）：不授权`)
    }
  }

  return { ask, verify, source: 'host' }
}
