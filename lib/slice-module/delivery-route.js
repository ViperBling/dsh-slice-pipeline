/**
 * Dispatch route admission and real-run route proof for the team delivery protocol.
 *
 * Two pure judgements live here, and neither one reads disk, asks a host, calls a real tool or route,
 * spends budget, writes a module record or mutates any input:
 *
 * - `dispatchRouteProblemOf` matches the current trusted permission/capability snapshot and the
 *   actually available instances against the concrete dispatch request, the registered attempt identity
 *   and the role responsibility matrix. It only answers whether this new dispatch may be handed to a
 *   route; project authorization, write boundaries, input versions, task books, clocks and start
 *   reservations stay with the existing entrances.
 * - `verifiedExecutionRouteOf` accepts only host-verified execution identity and the actual route/effort
 *   observations of that same run. A start permit, a recorded start, a request route, a dispatch hint, a
 *   config default or a permitted-route list never stands in for a settled real model call.
 *
 * The trusted capability snapshot is a server-prepared value. `allowedRoutes` is the host's current
 * explicit per-call allow list, `instances` reports which tool instances are actually available, and
 * `capabilities` is the authoritative classification of which exact route/effort may be used by which
 * role and duty. `capabilities[].costClass` (`'low'` or `'strong'`, optional) is the trusted model cost
 * classification: execution needs an explicit matching `'low'` capability, a strong class never
 * executes, unknown cost never grants execution, and a model classified as both low and strong is
 * conflicted for that model only (unrelated models and external read-only eligibility are unaffected).
 * Model names, list order and request booleans are never interpreted as cost or permission.
 *
 * `selection` is the trusted final effective selection of this dispatch: `{ channel, tool, provider,
 * model, effort }` for built-in routes or `{ channel, tool: 'external_agent_run', cli, model, effort }`
 * for external routes, where `effort` is an explicit string or `null`. It is required for built-in
 * per-call dispatches and for external dispatches whose CLI model/effort is left at its default; fixed
 * instances may reuse their unique trusted binding, and explicit external options pin their own
 * effective selection. CLI arguments stay in their raw form (`''` means the CLI default, `null` means
 * explicitly no effort), while the trusted selection resolves the concrete effective model/effort. A
 * missing or unresolved selection never falls back to "any authorized route", and actual observations
 * are checked against the selection instead of choosing authorization from whichever route matches.
 *
 * For AntiGravity external routes, the trusted selection may also carry `advertisedModels`: the model IDs
 * advertised by that same session. Only this trusted selection field is read; task-book, request and
 * result self-reports never supply it. When present it must be a non-empty list of model IDs and is passed
 * with the raw CLI model/effort to the existing synchronous `resolveAntiGravitySessionTarget` resolver.
 * The resolved base model and effort become the effective selection, must be listed and authorized, and
 * actual observations must match them; a listed full model ID is not split. Without that list no
 * suffix/base alias is resolved, a raw AntiGravity default model is refused, and raw model/effort
 * matching keeps its earlier literal behavior. Claude and built-in routes never read `advertisedModels`.
 */

import { EXTERNAL_CLI_KEYS } from '../config.js'
import { resolveAntiGravitySessionTarget } from '../antigravity-cli.js'

/** The only roles formal dispatches use. */
const ROLE_KEYS = Object.freeze(['tasker', 'designer', 'reviewer'])

/** The role each dispatch stage belongs to. Verify is the code's Designer arbitration. */
const STAGE_ROLE = Object.freeze({
  design: 'designer',
  implementation: 'tasker',
  fix: 'tasker',
  review: 'reviewer',
  recheck: 'reviewer',
  verify: 'designer'
})

/** The duty each stage authorizes: execution versus read-only design, review or arbitration. */
const STAGE_DUTY = Object.freeze({
  design: 'readonly',
  implementation: 'execute',
  fix: 'execute',
  review: 'readonly',
  recheck: 'readonly',
  verify: 'readonly'
})

/** The only duty a role may hold. Strong/read-only roles never execute; Tasker never reviews. */
const ROLE_DUTY = Object.freeze({
  tasker: 'execute',
  designer: 'readonly',
  reviewer: 'readonly'
})

/** Roles an external read-only dispatch may ever run. */
const EXTERNAL_ROLES = Object.freeze(['designer', 'reviewer'])

/** The one host tool that runs an external read-only dispatch. */
const EXTERNAL_TOOL = 'external_agent_run'

/** How a built-in tool instance was resolved. */
const TOOL_SOURCES = Object.freeze(['config', 'convention', 'fallback'])

/** Short Chinese labels used in refusal sentences. */
const ROLE_TEXT = Object.freeze({ tasker: 'Tasker', designer: 'Designer', reviewer: 'Reviewer' })
const DUTY_TEXT = Object.freeze({ execute: '执行/修复（低成本）', readonly: '只读设计/审查/裁决' })

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function failure(problem) {
  return { ok: false, problem, executorRef: null, actualRoute: null, actualEffort: null }
}

/** A stable key for one provider/model/effort tuple used by fixed instances. */
function tupleKeyOf(route) {
  return JSON.stringify([route.provider, route.model, route.effort])
}

/** One route tuple as a readable Chinese fragment. */
function routeTupleText(route) {
  return `${route.provider}/${route.model}（档位 ${route.effort ?? '无'}）`
}

/** Read a CLI model argument: omitted or empty text keeps the CLI default. */
function readRawModel(value, label = '模型') {
  if (value === undefined || value === null) return { specified: false, value: '', problem: '' }
  if (typeof value !== 'string') return { specified: false, value: '', problem: `${label}格式不对` }
  const text = textOf(value)
  if (text === '') return { specified: false, value: '', problem: '' }
  return { specified: true, value: text, problem: '' }
}

/** Read a CLI effort argument: omitted or empty is unspecified, null is explicit no effort, text is explicit. */
function readRawEffort(value) {
  if (value === undefined) return { specified: false, value: null, problem: '' }
  if (value === null) return { specified: true, value: null, problem: '' }
  if (typeof value !== 'string') return { specified: false, value: null, problem: '档位（effort）格式不对' }
  const text = textOf(value)
  if (text === '') return { specified: false, value: null, problem: '' }
  return { specified: true, value: text, problem: '' }
}

/** Read the trusted final selection of one dispatch, including a trusted resolution of CLI defaults. */
function readSelection(selection) {
  if (!isPlainObject(selection)) {
    return { info: null, problem: '本次受信最终选择不是对象，无法核对最终 channel / tool / model / effort；不能继续' }
  }
  const channel = textOf(selection.channel)
  if (channel !== 'builtin' && channel !== 'external') {
    return { info: null, problem: `本次受信最终选择的通道「${channel || '没写'}」不是 builtin 或 external；不能继续` }
  }
  const tool = textOf(selection.tool)
  if (tool === '') {
    return { info: null, problem: '本次受信最终选择没有工具实例（tool）；完全未明不允许启动或接收' }
  }
  if (!hasOwn(selection, 'effort')) {
    return { info: null, problem: '本次受信最终选择没有明确档位（effort）；完全未明不允许启动或接收' }
  }
  const rawEffort = selection.effort
  let effort = null
  if (rawEffort === null) effort = null
  else if (typeof rawEffort === 'string' && textOf(rawEffort) !== '') effort = textOf(rawEffort)
  else return { info: null, problem: '本次受信最终选择的档位（effort）格式不对或未明；完全未明不允许启动或接收' }
  if (channel === 'builtin') {
    const provider = textOf(selection.provider)
    const model = textOf(selection.model)
    if (provider === '' || model === '') {
      return { info: null, problem: '本次受信最终选择没有具体 provider/model；完全未明不允许启动或接收' }
    }
    return { info: { channel, tool, provider, model, effort }, problem: '' }
  }
  if (tool !== EXTERNAL_TOOL) {
    return { info: null, problem: `外部最终选择只能调用 ${EXTERNAL_TOOL}，收到的是「${tool}」；不能继续` }
  }
  const cli = textOf(selection.cli)
  if (!EXTERNAL_CLI_KEYS.includes(cli)) {
    return { info: null, problem: `本次受信最终选择的外部 CLI「${cli || '没写'}」不在支持的 cli（${EXTERNAL_CLI_KEYS.join(' / ')}）里；不能继续` }
  }
  const model = textOf(selection.model)
  if (model === '') {
    return { info: null, problem: '本次外部最终选择没有具体模型（model）；完全未明不允许启动或接收' }
  }
  return { info: { channel, tool, cli, model, effort }, problem: '' }
}

/** Read the effort a capability entry authorizes; the entry must state it explicitly. */
function readCapabilityEffort(entry) {
  if (!hasOwn(entry, 'effort')) return { value: null, problem: '没有说明档位（effort）' }
  const value = entry.effort
  if (value === null) return { value: null, problem: '' }
  if (typeof value === 'string' && textOf(value) !== '') return { value: textOf(value), problem: '' }
  return { value: null, problem: '档位（effort）必须是非空字符串或 null' }
}

/** Read the actual effort of one host-settled model call; absence or empty is unknown, not none. */
function readObservationEffort(observation) {
  if (!hasOwn(observation, 'effort')) {
    return { value: null, problem: '缺少实际档位（effort），缺档位按无合规证据处理' }
  }
  const value = observation.effort
  if (value === null) return { value: null, problem: '' }
  if (typeof value === 'string' && textOf(value) !== '') return { value: textOf(value), problem: '' }
  return { value: null, problem: '实际档位（effort）格式不对或为空，缺档位按无合规证据处理' }
}

/**
 * Read and validate the registered attempt identity and its role responsibility.
 * @param attempt - one attempt record
 * @returns `{ problem, info }`; `info` carries the normalized identity or null
 */
function readAttempt(attempt) {
  if (!isPlainObject(attempt)) {
    return { problem: '没有取到这次派发的尝试记录，不能核对派发路由与职责', info: null }
  }
  const attemptId = textOf(attempt.attemptId)
  if (attemptId === '') {
    return { problem: '这次派发的尝试记录没有编号，不能核对派发路由与职责', info: null }
  }
  const role = textOf(attempt.role)
  const stage = textOf(attempt.stage)
  const channel = textOf(attempt.channel) || 'builtin'
  if (!ROLE_KEYS.includes(role)) {
    return { problem: `尝试 ${attemptId} 的角色「${role || '没写'}」不是正式派发角色（tasker / designer / reviewer），不能核对派发职责`, info: null }
  }
  if (!hasOwn(STAGE_ROLE, stage)) {
    return { problem: `尝试 ${attemptId} 的阶段「${stage || '没写'}」不是可核对的派发阶段，不能核对派发职责`, info: null }
  }
  if (channel !== 'builtin' && channel !== 'external') {
    return { problem: `尝试 ${attemptId} 的通道「${channel}」不是 builtin 或 external，不能核对派发路由`, info: null }
  }
  const duty = STAGE_DUTY[stage]
  const expectedRole = STAGE_ROLE[stage]
  if (channel === 'external' && (!EXTERNAL_ROLES.includes(role) || duty !== 'readonly')) {
    return {
      problem: `外部通道只允许正式只读 Designer / Reviewer（设计、审查与技术裁决），不能承担角色「${role}」的「${stage}」这一步；不派发`,
      info: null
    }
  }
  if (role !== expectedRole || ROLE_DUTY[role] !== duty) {
    const why = duty === 'execute'
      ? '执行、修复、写测试和跑验证必须由低成本 Tasker 承担，强模型和只读角色不做执行'
      : (stage === 'verify'
        ? '这一步是技术裁决，真实角色按代码是 Designer'
        : `这一步应由 ${ROLE_TEXT[expectedRole] || expectedRole} 承担`)
    return { problem: `角色「${role}」不能承担「${stage}」这一步：${why}；不派发`, info: null }
  }
  const session = textOf(attempt.session)
  const sliceId = textOf(attempt.sliceId)
  const planGeneration = attempt.planGeneration
  if (session === '' || sliceId === '' || !Number.isInteger(planGeneration) || planGeneration < 1) {
    return { problem: `尝试 ${attemptId} 缺少会话或作用域（session / sliceId / planGeneration），不能核对派发身份`, info: null }
  }
  const part = textOf(attempt.part) === '' ? null : textOf(attempt.part)
  const round = Number.isInteger(attempt.round) ? attempt.round : null
  let external = null
  if (channel === 'builtin') {
    if (isPlainObject(attempt.externalDispatch)) {
      return { problem: `尝试 ${attemptId} 是内置通道，却带着外部派发身份（externalDispatch），记录互相矛盾；不派发`, info: null }
    }
  } else {
    const raw = isPlainObject(attempt.externalDispatch) ? attempt.externalDispatch : null
    if (raw === null) {
      return { problem: `尝试 ${attemptId} 是外部通道，却没有登记外部派发身份（externalDispatch），不能核对派发路由`, info: null }
    }
    const dispatchId = textOf(raw.dispatchId)
    const extRole = textOf(raw.role)
    const extStage = textOf(raw.stage)
    if (dispatchId === '' || extRole !== role || extStage !== stage) {
      return { problem: `尝试 ${attemptId} 的外部派发身份（编号、角色或阶段）和这次尝试对不上，记录已经损坏；不派发`, info: null }
    }
    const cli = textOf(raw.cli)
    if (!EXTERNAL_CLI_KEYS.includes(cli)) {
      return { problem: `尝试 ${attemptId} 的外部派发 CLI「${cli || '没写'}」不在支持的 cli（${EXTERNAL_CLI_KEYS.join(' / ')}）里；不派发`, info: null }
    }
    const model = readRawModel(raw.model, '外部派发的模型')
    if (model.problem !== '') {
      return { problem: `尝试 ${attemptId} 的${model.problem}，记录已经损坏；不派发`, info: null }
    }
    const effort = readRawEffort(raw.effortLevel)
    if (effort.problem !== '') {
      return { problem: `尝试 ${attemptId} 的外部派发${effort.problem}，记录已经损坏；不派发`, info: null }
    }
    external = {
      dispatchId,
      cli,
      model: model.value,
      modelSpecified: model.specified,
      effort: effort.value,
      effortSpecified: effort.specified
    }
  }
  return {
    problem: '',
    info: {
      attemptId,
      taskId: textOf(attempt.taskId),
      role,
      stage,
      channel,
      duty,
      session,
      sliceId,
      planGeneration,
      part,
      round,
      external,
      raw: attempt
    }
  }
}

/**
 * Read the concrete request about to be dispatched and cross-check it with the attempt identity.
 * @param request - concrete dispatch request prepared by the server
 * @param attempt - normalized attempt info
 * @returns `{ problem, info }`
 */
function readRequest(request, attempt) {
  if (!isPlainObject(request)) {
    return { problem: '没有取到这次具体派发请求，不能核对派发路由', info: null }
  }
  const identity = [
    ['attemptId', request.attemptId, attempt.attemptId, '尝试编号'],
    ['role', request.role, attempt.role, '角色'],
    ['stage', request.stage, attempt.stage, '阶段'],
    ['channel', request.channel, attempt.channel, '通道'],
    ['session', request.session, attempt.session, '会话']
  ]
  for (const [key, value, expected, label] of identity) {
    const given = key === 'channel' ? (textOf(value) || 'builtin') : textOf(value)
    if (given !== expected) {
      return {
        problem: `这次具体请求的${label}「${given || '没写'}」和尝试 ${attempt.attemptId} 登记的「${expected}」不一致；不能借用别的派发或改派`,
        info: null
      }
    }
  }
  const requestTask = textOf(request.taskId)
  if (requestTask !== '' && attempt.taskId !== '' && requestTask !== attempt.taskId) {
    return { problem: `这次具体请求的任务编号「${requestTask}」和尝试 ${attempt.attemptId} 登记的「${attempt.taskId}」不一致；不能借用别的派发`, info: null }
  }
  const requestSlice = textOf(request.sliceId)
  if (requestSlice !== '' && requestSlice !== attempt.sliceId) {
    return { problem: `这次具体请求的片「${requestSlice}」和尝试 ${attempt.attemptId} 登记的「${attempt.sliceId}」不一致；不能借用别的片`, info: null }
  }
  if (request.planGeneration !== undefined && request.planGeneration !== null) {
    if (!Number.isInteger(request.planGeneration) || request.planGeneration !== attempt.planGeneration) {
      return { problem: `这次具体请求的计划代次和尝试 ${attempt.attemptId} 登记的第 ${attempt.planGeneration} 代不一致；不能借用别的计划`, info: null }
    }
  }
  if (hasOwn(request, 'part') && request.part !== undefined) {
    const givenPart = textOf(request.part) === '' ? null : textOf(request.part)
    if (givenPart !== attempt.part) {
      return { problem: `这次具体请求的段「${givenPart ?? '无'}」和尝试 ${attempt.attemptId} 登记的「${attempt.part ?? '无'}」不一致；不能借用别的段`, info: null }
    }
  }
  if (hasOwn(request, 'round') && request.round !== undefined) {
    const givenRound = request.round === null ? null : (Number.isInteger(request.round) ? request.round : NaN)
    if (Number.isNaN(givenRound) || givenRound !== attempt.round) {
      return { problem: `这次具体请求的轮次和尝试 ${attempt.attemptId} 登记的第 ${attempt.round ?? '无'} 轮不一致；不能借用别的轮次`, info: null }
    }
  }
  if (attempt.channel === 'external') {
    return readExternalRequest(request, attempt)
  }
  return readBuiltinRequest(request, attempt)
}

/** Read one concrete built-in request: tool instance, model-selection shape, route and effort. */
function readBuiltinRequest(request, attempt) {
  const tool = textOf(request.tool)
  if (tool === '') {
    return { problem: '这次内置派发请求没有写明可用的工具实例名；不能派发', info: null }
  }
  if (typeof request.modelSelection !== 'boolean') {
    return { problem: `工具实例 ${tool} 有没有按次选模型的能力没有说清（modelSelection 必须是布尔值）；不能派发`, info: null }
  }
  const modelSelection = request.modelSelection
  let toolSource = ''
  if (request.toolSource !== undefined && request.toolSource !== null) {
    if (typeof request.toolSource !== 'string' || !TOOL_SOURCES.includes(textOf(request.toolSource))) {
      return { problem: '这次内置派发请求的 toolSource 不是 config / convention / fallback；不能核对实例来源', info: null }
    }
    toolSource = textOf(request.toolSource)
  }
  let route = null
  if (request.route !== undefined && request.route !== null) {
    if (!isPlainObject(request.route) || textOf(request.route.provider) === '' || textOf(request.route.model) === '') {
      return { problem: '这次内置派发请求的路由格式不对（需要非空的 provider 和 model）；不能派发', info: null }
    }
    route = { provider: textOf(request.route.provider), model: textOf(request.route.model) }
  }
  const effortRead = readRawEffort(request.effort)
  if (effortRead.problem !== '') {
    return { problem: `这次内置派发请求的${effortRead.problem}；不能派发`, info: null }
  }
  const effort = effortRead.value
  const effortSpecified = effortRead.specified
  if (modelSelection === true && route === null) {
    return { problem: `工具实例 ${tool} 表明可以按次选模型，但请求没有写明按次传入的 provider/model；不能把默认或继承路由当合规路由`, info: null }
  }
  if (modelSelection === false) {
    if (route !== null) {
      return { problem: `工具实例 ${tool} 是固定实例（不支持按次选模型），请求里不能按次传路由；不能派发`, info: null }
    }
    if (effortSpecified && effort !== null) {
      return { problem: `工具实例 ${tool} 是固定实例（不支持按次选模型），请求里不能按次传档位；不能派发`, info: null }
    }
    if (tool === 'subagent' || toolSource === 'fallback') {
      return { problem: `工具实例 ${tool} 走父会话继承（fallback），实际路由和档位没有固定，不能作为合规执行路由；不能派发`, info: null }
    }
  }
  return { problem: '', info: { channel: 'builtin', tool, toolSource, modelSelection, route, effort, effortSpecified } }
}

/** Read one concrete external request against the frozen external dispatch the attempt registered. */
function readExternalRequest(request, attempt) {
  const ext = attempt.external
  if (textOf(request.tool) !== '' && textOf(request.tool) !== EXTERNAL_TOOL) {
    return { problem: `外部派发只能调用 ${EXTERNAL_TOOL}，请求写的是 ${textOf(request.tool)}；不能派发`, info: null }
  }
  const dispatchId = textOf(request.dispatchId)
  if (dispatchId === '' || dispatchId !== ext.dispatchId) {
    return { problem: `这次外部请求的派发编号「${dispatchId || '没写'}」和尝试 ${attempt.attemptId} 登记的外部派发「${ext.dispatchId}」不一致；不能改派`, info: null }
  }
  const cli = textOf(request.cli)
  if (cli !== ext.cli) {
    return { problem: `这次外部请求的 CLI「${cli || '没写'}」和登记的原始派发选项「${ext.cli}」不一致；不能改派`, info: null }
  }
  const model = readRawModel(request.model, '模型')
  if (model.problem !== '') {
    return { problem: `这次外部请求的${model.problem}；不能派发`, info: null }
  }
  if (model.specified !== ext.modelSpecified || model.value !== ext.model) {
    const shown = model.specified ? model.value : 'CLI 默认'
    const expected = ext.modelSpecified ? ext.model : 'CLI 默认'
    return { problem: `这次外部请求的模型「${shown}」和登记的原始派发选项「${expected}」不一致；不能改派`, info: null }
  }
  const effortRead = readRawEffort(request.effortLevel)
  if (effortRead.problem !== '') {
    return { problem: `这次外部请求的${effortRead.problem}；不能派发`, info: null }
  }
  if (effortRead.specified !== ext.effortSpecified || effortRead.value !== ext.effort) {
    const shown = effortRead.specified ? (effortRead.value ?? '无') : 'CLI 默认'
    const expected = ext.effortSpecified ? (ext.effort ?? '无') : 'CLI 默认'
    return { problem: `这次外部请求的档位「${shown}」和登记的原始派发选项「${expected}」不一致；不能改派`, info: null }
  }
  return {
    problem: '',
    info: {
      channel: 'external',
      dispatchId: ext.dispatchId,
      cli: ext.cli,
      model: ext.model,
      effort: ext.effort
    }
  }
}

/** Read one trusted built-in or external capability entry. */
function readCapability(entry, index) {
  const label = `当前受信能力集合第 ${index + 1} 条`
  if (!isPlainObject(entry)) {
    return { entry: null, problem: `${label}不是对象，受信集合损坏；不能派发` }
  }
  const channel = textOf(entry.channel)
  const role = textOf(entry.role)
  const duty = textOf(entry.duty)
  const costClass = entry.costClass === 'low' || entry.costClass === 'strong' ? entry.costClass : null
  if (!ROLE_KEYS.includes(role)) {
    return { entry: null, problem: `${label}的角色「${role || '没写'}」不在正式派发角色里，受信集合损坏；不能派发` }
  }
  if (duty !== 'execute' && duty !== 'readonly') {
    return { entry: null, problem: `${label}的职责「${duty || '没写'}」不是 execute 或 readonly，受信集合损坏；不能派发` }
  }
  if (ROLE_DUTY[role] !== duty) {
    return {
      entry: null,
      problem: `${label}把角色「${role}」和职责「${duty}」配在一起：强模型和只读角色不能做执行、修复、写测试或跑验证，Tasker 也不能做只读设计、审查或裁决；受信集合损坏，不能派发`
    }
  }
  if (channel === 'builtin') {
    const tool = textOf(entry.tool)
    if (tool === '' || typeof entry.modelSelection !== 'boolean') {
      return { entry: null, problem: `${label}缺少内置工具实例名或 modelSelection 布尔值，受信集合损坏；不能派发` }
    }
    const provider = textOf(entry.provider)
    const model = textOf(entry.model)
    if (provider === '' || model === '') {
      return { entry: null, problem: `${label}缺少具体 provider/model，受信集合损坏；不能派发` }
    }
    const effort = readCapabilityEffort(entry)
    if (effort.problem !== '') {
      return { entry: null, problem: `${label}的${effort.problem}，受信集合损坏；不能派发` }
    }
    return {
      entry: {
        channel,
        role,
        duty,
        tool,
        modelSelection: entry.modelSelection,
        provider,
        model,
        effort: effort.value,
        costClass
      },
      problem: ''
    }
  }
  if (channel === 'external') {
    if (!EXTERNAL_ROLES.includes(role)) {
      return {
        entry: null,
        problem: `${label}把外部能力授权给非只读角色「${role}」：外部通道只允许正式只读 Designer / Reviewer，受信集合损坏；不能派发`
      }
    }
    const cli = textOf(entry.cli)
    if (!EXTERNAL_CLI_KEYS.includes(cli)) {
      return { entry: null, problem: `${label}的外部 CLI「${cli || '没写'}」不在支持的 cli（${EXTERNAL_CLI_KEYS.join(' / ')}）里，受信集合损坏；不能派发` }
    }
    const model = textOf(entry.model)
    if (model === '') {
      return { entry: null, problem: `${label}缺少具体的外部模型（model），受信集合损坏；不能派发` }
    }
    const effort = readCapabilityEffort(entry)
    if (effort.problem !== '') {
      return { entry: null, problem: `${label}的${effort.problem}，受信集合损坏；不能派发` }
    }
    return {
      entry: { channel, role, duty, cli, model, effort: effort.value, costClass },
      problem: ''
    }
  }
  return { entry: null, problem: `${label}的通道「${channel || '没写'}」不是 builtin 或 external，受信集合损坏；不能派发` }
}

/** Read one trusted availability record of a tool instance. */
function readInstance(entry, index) {
  const label = `当前受信可用实例第 ${index + 1} 条`
  if (!isPlainObject(entry)) {
    return { entry: null, problem: `${label}不是对象，受信集合损坏；不能派发` }
  }
  const name = textOf(entry.name)
  if (name === '') {
    return { entry: null, problem: `${label}没有实例名，受信集合损坏；不能派发` }
  }
  const channel = textOf(entry.channel)
  if (channel === 'builtin') {
    if (typeof entry.visible !== 'boolean' || typeof entry.modelSelection !== 'boolean') {
      return { entry: null, problem: `${label}（${name}）缺少 visible 或 modelSelection 布尔值，受信集合损坏；不能派发` }
    }
    return { entry: { name, channel, visible: entry.visible, modelSelection: entry.modelSelection }, problem: '' }
  }
  if (channel === 'external') {
    if (typeof entry.visible !== 'boolean' || typeof entry.enabled !== 'boolean') {
      return { entry: null, problem: `${label}（${name}）缺少 visible 或 enabled 布尔值，受信集合损坏；不能派发` }
    }
    return { entry: { name, channel, visible: entry.visible, enabled: entry.enabled }, problem: '' }
  }
  return { entry: null, problem: `${label}（${name}）的通道「${channel || '没写'}」不是 builtin 或 external，受信集合损坏；不能派发` }
}

/** Validate the current host allow-list of exact per-call routes. */
function allowedRoutesProblemOf(raw) {
  if (!Array.isArray(raw)) {
    return { routes: null, problem: '宿主当前允许的按次路由集合读不出来，不能确认按次选模型资格；不能派发' }
  }
  const routes = []
  for (const item of raw) {
    if (!isPlainObject(item) || textOf(item.provider) === '' || textOf(item.model) === '') {
      return { routes: null, problem: '宿主当前允许的按次路由集合里有损坏的条目，不能确认按次选模型资格；不能派发' }
    }
    routes.push({ provider: textOf(item.provider), model: textOf(item.model) })
  }
  return { routes, problem: '' }
}

/** The model identity one capability belongs to, keeping the built-in and external channels apart. */
function modelKeyOfCap(cap) {
  return cap.channel === 'builtin'
    ? JSON.stringify(['builtin', cap.provider, cap.model])
    : JSON.stringify(['external', cap.cli, cap.model])
}

/** The model identity one trusted final selection belongs to. */
function modelKeyOfSelection(selection) {
  return selection.channel === 'builtin'
    ? JSON.stringify(['builtin', selection.provider, selection.model])
    : JSON.stringify(['external', selection.cli, selection.model])
}

/** The readable model name of one trusted final selection. */
function modelLabelOfSelection(selection) {
  return selection.channel === 'builtin'
    ? `${selection.provider}/${selection.model}`
    : `${selection.cli}/${selection.model}`
}

/**
 * Collect the trusted cost classes of every model.
 * Two different classes for one model are a conflict for that model only; unrelated models stay usable.
 */
function modelCostsOf(capabilities) {
  const costs = new Map()
  for (const cap of capabilities) {
    if (cap.costClass === null) continue
    const key = modelKeyOfCap(cap)
    const entry = costs.get(key)
    if (entry === undefined) costs.set(key, { classes: new Set([cap.costClass]) })
    else entry.classes.add(cap.costClass)
  }
  return costs
}

/**
 * Check trusted cost eligibility for one effective selection and its matching capability entries.
 * A strong class never executes, unknown cost never grants execution, and a conflicted model is refused,
 * read-only eligibility is independent of execution cost except for a conflicted model.
 * @param options - `{ trusted, duty, selection, matching }`
 * @returns a Chinese refusal sentence, or ''
 */
function costEligibilityProblemOf({ trusted, duty, selection, matching }) {
  const label = modelLabelOfSelection(selection)
  const info = trusted.modelCosts.get(modelKeyOfSelection(selection))
  const classes = info === undefined ? new Set() : info.classes
  if (classes.has('low') && classes.has('strong')) {
    return `模型 ${label} 在受信能力集合里同时有低成本（low）和强模型（strong）两种成本分级，成本分级冲突，不准该模型；不能按合规结果使用`
  }
  if (duty === 'execute') {
    if (classes.has('strong')) {
      return `模型 ${label} 在受信能力集合里被分级为强模型（strong），强模型不做执行、修复、写测试或跑验证；不能派发或接收`
    }
    if (!matching.some((cap) => cap.costClass === 'low')) {
      return `模型 ${label} 没有可信、明确的低成本分级（costClass: 'low'）；未核的成本不能获得执行权；不能派发或接收`
    }
  }
  return ''
}

/** Read and validate the whole trusted snapshot. */
function readTrusted(trusted, { needsAllowedRoutes = false } = {}) {
  if (!isPlainObject(trusted)) {
    return { problem: '没有收到当前受信能力集合（allowedRoutes / capabilities / instances），不能确认派发路由、档位和可用实例；不能派发', data: null }
  }
  if (!Array.isArray(trusted.capabilities) || !Array.isArray(trusted.instances)) {
    return { problem: '当前受信能力集合不完整（capabilities 或 instances 不是列表），不能确认派发资格；不能派发', data: null }
  }
  const capabilities = []
  for (let index = 0; index < trusted.capabilities.length; index += 1) {
    const read = readCapability(trusted.capabilities[index], index)
    if (read.problem !== '') return { problem: read.problem, data: null }
    capabilities.push(read.entry)
  }
  const instances = []
  for (let index = 0; index < trusted.instances.length; index += 1) {
    const read = readInstance(trusted.instances[index], index)
    if (read.problem !== '') return { problem: read.problem, data: null }
    instances.push(read.entry)
  }
  const data = {
    capabilities,
    instances,
    allowedRoutesRaw: trusted.allowedRoutes,
    modelCosts: modelCostsOf(capabilities)
  }
  if (needsAllowedRoutes) {
    const allowed = allowedRoutesProblemOf(trusted.allowedRoutes)
    if (allowed.problem !== '') return { problem: allowed.problem, data: null }
    data.allowedRoutes = allowed.routes
  }
  return { problem: '', data }
}

/** Find exactly one available instance record for one tool name and channel. */
function lookupInstance(instances, name, channel) {
  const found = instances.filter((item) => item.name === name && item.channel === channel)
  if (found.length === 0) {
    return { instance: null, problem: `工具实例 ${name} 没有受信可用记录（通道 ${channel}）` }
  }
  const distinct = new Set(found.map((item) => JSON.stringify(item)))
  if (distinct.size > 1) {
    return { instance: null, problem: `工具实例 ${name} 有多个不同的受信记录（实例冲突），不能确认实际可用的那一个` }
  }
  return { instance: found[0], problem: '' }
}

/** Whether one capability entry names the same channel, model route and effort tuple as one selection. */
function capabilityMatches(cap, wanted) {
  if (cap.channel !== wanted.channel) return false
  if (wanted.channel === 'builtin') {
    return cap.provider === wanted.provider && cap.model === wanted.model && cap.effort === wanted.effort
  }
  return cap.cli === wanted.cli && cap.model === wanted.model && cap.effort === wanted.effort
}

/**
 * Explain why the trusted capability set does not admit one exact requested or observed route/effort.
 * @param options - `{ trusted, attempt, wanted, receiving }`
 * @returns a Chinese refusal sentence
 */
function capabilityGrantProblem({ trusted, attempt, wanted, receiving = false }) {
  const verb = receiving ? '不能接收为合规结果' : '不能派发'
  const subject = receiving ? '实际路由' : '请求的路由'
  const routeText = wanted.channel === 'builtin'
    ? `${wanted.provider}/${wanted.model}`
    : `${wanted.cli}/${wanted.model || '（CLI 默认，具体模型未定）'}`
  const effortText = `档位 ${wanted.effort ?? '无'}`
  const roleText = `角色 ${attempt.role} 的${DUTY_TEXT[attempt.duty]}职责`
  const exactRoute = trusted.capabilities.filter((cap) => capabilityMatches(cap, wanted))
  if (exactRoute.length > 0) {
    return `${subject} ${routeText}（${effortText}）在受信能力集合里只授权给其他角色或只读职责，没有授权给${roleText}；${verb}`
  }
  return `当前受信能力集合没有把${subject} ${routeText}（${effortText}）授权给${roleText}；${verb}`
}

/** Distinct fixed route/effort tuples among the capability entries for one fixed instance. */
function distinctFixedRoutes(base) {
  const seen = new Map()
  for (const cap of base) {
    const key = tupleKeyOf(cap)
    if (!seen.has(key)) seen.set(key, { provider: cap.provider, model: cap.model, effort: cap.effort })
  }
  return [...seen.values()]
}

/** Validate that a fixed instance has exactly one trusted route/effort binding. */
function fixedBindingProblem(base, tool) {
  const distinct = distinctFixedRoutes(base)
  if (distinct.length === 0) {
    return {
      route: null,
      problem: `固定实例 ${tool} 没有受信的路由/档位绑定（可能继承父会话模型或继承未明），不能确认低成本合规路由`
    }
  }
  if (distinct.length > 1) {
    const shown = distinct.map(routeTupleText).join('、')
    return {
      route: null,
      problem: `固定实例 ${tool} 在受信能力集合里有多个不同的路由/档位绑定（${shown}），分不清它实际用哪一个`
    }
  }
  return { route: distinct[0], problem: '' }
}

/** The effective external selection when the frozen CLI arguments already pin model and effort. */
function rawExternalSelectionOf(attempt) {
  if (attempt.external.modelSpecified && attempt.external.effortSpecified) {
    return {
      selection: {
        channel: 'external',
        tool: EXTERNAL_TOOL,
        cli: attempt.external.cli,
        model: attempt.external.model,
        effort: attempt.external.effort
      },
      problem: ''
    }
  }
  return { selection: null, problem: '' }
}

/** Validate the same-session advertised model IDs AntiGravity resolution may use as trusted facts. */
function antigravityAdvertisedModelsOf(selection, verb) {
  const raw = selection.advertisedModels
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      models: null,
      problem: `本次受信最终选择的 advertisedModels 为空或不是列表；没有同次公布的模型列表，空/漏报不能证明 AntiGravity 有效模型，不能${verb}`
    }
  }
  for (const item of raw) {
    if (typeof item !== 'string' || textOf(item) === '') {
      return {
        models: null,
        problem: `本次受信最终选择的 advertisedModels 含非字符串或空模型 ID；不能确认 AntiGravity 有效模型，不能${verb}`
      }
    }
  }
  return { models: raw, problem: '' }
}

/**
 * Resolve the effective AntiGravity selection from the raw frozen CLI options and the same-session
 * advertised model list. The existing synchronous resolver is the only suffix/override rule; the
 * advertised list must contain the resolved base model, and the effective selection must match it.
 */
function antigravityEffectiveSelectionOf({ attempt, selection, info, verb }) {
  const advertised = antigravityAdvertisedModelsOf(selection, verb)
  if (advertised.problem !== '') return { selection: null, problem: advertised.problem }
  const models = advertised.models
  const modelInput = attempt.external.modelSpecified ? attempt.external.model : info.model
  if (modelInput === '') {
    return { selection: null, problem: `AntiGravity 没有可解析的模型 ID；无从确定有效模型，不能${verb}` }
  }
  const rawEffort = attempt.external.effortSpecified && typeof attempt.external.effort === 'string'
    ? attempt.external.effort
    : ''
  const base = resolveAntiGravitySessionTarget({ model: modelInput, effort: rawEffort, advertisedModels: models })
  if (base.ok !== true) {
    return {
      selection: null,
      problem: `AntiGravity 有效选择无法按同次公布模型列表解析：${String(base.message ?? base.problem ?? '未知原因')}；不能${verb}`
    }
  }
  if (base.baseModel === '' || !models.includes(base.baseModel)) {
    return {
      selection: null,
      problem: `AntiGravity 同次公布模型列表（${models.join('、')}）里没有有效模型「${base.baseModel || '未定'}」；不能允许未公布或任意别名的路线，不能${verb}`
    }
  }
  let effectiveEffort = null
  if (attempt.external.effortSpecified) {
    effectiveEffort = base.thoughtLevel === '' ? null : base.thoughtLevel
  } else if (base.suffixTier !== '') {
    // A suffix-derived default effort is binding; only an explicit raw effort may override it.
    effectiveEffort = base.thoughtLevel === '' ? null : base.thoughtLevel
  } else if (info.effort !== null) {
    // A literal model ID with no suffix has no resolver-derived effort; the trusted selection may
    // resolve its default effort, but the resolver must still accept it for the same advertised model.
    const second = resolveAntiGravitySessionTarget({
      model: modelInput, effort: info.effort, advertisedModels: models
    })
    if (second.ok !== true) {
      return {
        selection: null,
        problem: `AntiGravity 本次受信最终选择的档位无法解析：${String(second.message ?? second.problem ?? '未知原因')}；不能${verb}`
      }
    }
    if (second.baseModel !== base.baseModel || !models.includes(second.baseModel)) {
      return {
        selection: null,
        problem: `AntiGravity 本次受信最终选择的档位解析后模型不在同次公布列表里；不能${verb}`
      }
    }
    effectiveEffort = second.thoughtLevel === '' ? null : second.thoughtLevel
  }
  if (info.model !== base.baseModel || info.effort !== effectiveEffort) {
    return {
      selection: null,
      problem: `AntiGravity 本次受信最终选择（模型「${info.model}」，档位「${info.effort ?? '无'}」）和按同次公布模型列表解析出的有效选择（模型「${base.baseModel}」，档位「${effectiveEffort ?? '无'}」）不一致；不能允许任意别名或已授权值，不能${verb}`
    }
  }
  return {
    selection: {
      channel: 'external',
      tool: EXTERNAL_TOOL,
      cli: 'antigravity',
      model: base.baseModel,
      effort: effectiveEffort
    },
    problem: ''
  }
}

/**
 * Resolve the trusted final external selection: the explicit selection, or the frozen explicit CLI
 * arguments when both are specified. An unresolved default never falls back to "any permitted value".
 * AntiGravity dispatches carrying an advertised model list resolve their effective base model and
 * effort through the existing synchronous session-target resolver.
 */
function effectiveExternalSelectionOf({ attempt, selection, receiving = false }) {
  const verb = receiving ? '接收为合规结果' : '派发'
  if (selection !== undefined && selection !== null) {
    const read = readSelection(selection)
    if (read.problem !== '') return { selection: null, problem: read.problem }
    if (read.info.channel !== 'external') {
      return { selection: null, problem: `本次受信最终选择的通道不是外部通道（${read.info.channel}）；不能${verb}` }
    }
    if (read.info.cli !== attempt.external.cli) {
      return { selection: null, problem: `本次受信最终选择的 CLI「${read.info.cli}」和登记的原始派发选项「${attempt.external.cli}」不一致；不能${verb}` }
    }
    if (attempt.external.cli === 'antigravity' && hasOwn(selection, 'advertisedModels')) {
      return antigravityEffectiveSelectionOf({ attempt, selection, info: read.info, verb })
    }
    if (attempt.external.cli === 'antigravity' && !attempt.external.modelSpecified) {
      return {
        selection: null,
        problem: `AntiGravity 没有本次受信公布的模型列表，原始派发也没有模型；无从确定有效模型，不能${verb}`
      }
    }
    if (attempt.external.modelSpecified && read.info.model !== attempt.external.model) {
      return { selection: null, problem: `本次受信最终选择的模型「${read.info.model}」和登记的原始派发选项「${attempt.external.model}」不一致；不能${verb}` }
    }
    if (attempt.external.effortSpecified && read.info.effort !== attempt.external.effort) {
      return { selection: null, problem: `本次受信最终选择的档位「${read.info.effort ?? '无'}」和登记的原始派发选项「${attempt.external.effort ?? '无'}」不一致；不能${verb}` }
    }
    return { selection: read.info, problem: '' }
  }
  const derived = rawExternalSelectionOf(attempt)
  if (derived.selection !== null) return derived
  return {
    selection: null,
    problem: `外部派发把模型或档位保留为 CLI 默认（未指定），也没有本次受信最终选择；完全未明不允许${receiving ? '接收' : '启动'}，不能${verb}`
  }
}

/** Resolve and cross-check the trusted final selection of one built-in per-call dispatch. */
function builtinPerCallSelectionOf({
  selection, tool, provider, model, effort, effortSpecified = false, receiving = false
}) {
  const verb = receiving ? '接收为合规结果' : '派发'
  if (selection === undefined || selection === null) {
    return {
      selection: null,
      problem: `内置按次派发缺少本次受信最终选择（channel/tool/provider/model/effort）；完全未明不允许${receiving ? '接收' : '启动'}，不能${verb}`
    }
  }
  const read = readSelection(selection)
  if (read.problem !== '') return { selection: null, problem: read.problem }
  if (read.info.channel !== 'builtin') {
    return { selection: null, problem: `本次受信最终选择的通道不是内置通道（${read.info.channel}）；不能${verb}` }
  }
  if (read.info.tool !== tool) {
    return { selection: null, problem: `本次受信最终选择的工具实例「${read.info.tool}」和实际派发的工具实例「${tool}」不一致；不能${verb}` }
  }
  if (provider !== undefined && read.info.provider !== provider) {
    return { selection: null, problem: `本次受信最终选择的路由「${read.info.provider}/${read.info.model}」和请求路由「${provider}/${model}」不一致；不能${verb}` }
  }
  if (model !== undefined && read.info.model !== model) {
    return { selection: null, problem: `本次受信最终选择的模型「${read.info.model}」和请求模型「${model}」不一致；不能${verb}` }
  }
  if (effortSpecified && read.info.effort !== effort) {
    return { selection: null, problem: `本次受信最终选择的档位「${read.info.effort ?? '无'}」和请求档位「${effort ?? '无'}」不一致；不能${verb}` }
  }
  return { selection: read.info, problem: '' }
}

/** A fixed instance reuses its unique trusted binding; an optional selection must agree with it. */
function fixedSelectionProblemOf({ selection, fixed, receiving = false }) {
  if (selection === undefined || selection === null) return ''
  const verb = receiving ? '接收为合规结果' : '派发'
  const read = readSelection(selection)
  if (read.problem !== '') return read.problem
  if (read.info.channel !== 'builtin'
    || read.info.tool !== fixed.tool
    || read.info.provider !== fixed.provider
    || read.info.model !== fixed.model
    || read.info.effort !== fixed.effort) {
    return `本次受信最终选择和固定实例 ${fixed.tool} 的受信唯一绑定不一致；不能${verb}`
  }
  return ''
}

/** Admit or refuse one built-in dispatch against the current trusted snapshot. */
function builtinAdmissionProblem(attempt, request, trusted, selection) {
  const lookup = lookupInstance(trusted.instances, request.tool, 'builtin')
  if (lookup.problem !== '') return `${lookup.problem}；不能派发`
  const instance = lookup.instance
  if (instance.visible !== true) {
    return `工具实例 ${request.tool} 当前不可见/不可用，不能派发`
  }
  if (instance.modelSelection !== request.modelSelection) {
    return `工具实例 ${request.tool} 的按次选模型能力（${instance.modelSelection}）和这次请求（${request.modelSelection}）对不上；不能派发`
  }
  const base = trusted.capabilities.filter((cap) => cap.channel === 'builtin'
    && cap.role === attempt.role
    && cap.duty === attempt.duty
    && cap.tool === request.tool
    && cap.modelSelection === request.modelSelection)
  if (request.modelSelection === true) {
    const selected = builtinPerCallSelectionOf({
      selection,
      tool: request.tool,
      provider: request.route.provider,
      model: request.route.model,
      effort: request.effort,
      effortSpecified: request.effortSpecified
    })
    if (selected.problem !== '') return selected.problem
    const effective = selected.selection
    const routeAllowed = trusted.allowedRoutes.some((item) => item.provider === effective.provider
      && item.model === effective.model)
    if (!routeAllowed) {
      return `宿主当前允许的按次路由集合里没有本次选择的 ${effective.provider}/${effective.model}，不能按次派发`
    }
    const matching = base.filter((cap) => cap.provider === effective.provider
      && cap.model === effective.model
      && cap.effort === effective.effort)
    if (matching.length === 0) {
      return capabilityGrantProblem({ trusted, attempt, wanted: effective })
    }
    const cost = costEligibilityProblemOf({ trusted, duty: attempt.duty, selection: effective, matching })
    return cost === '' ? '' : cost
  }
  // A fixed instance carries one model route in its own configuration, whatever role uses it: two
  // different trusted routes for the same tool are ambiguous even when different roles claim them.
  const toolFixed = trusted.capabilities.filter((cap) => cap.channel === 'builtin'
    && cap.tool === request.tool
    && cap.modelSelection === false)
  const fixed = fixedBindingProblem(toolFixed, request.tool)
  if (fixed.problem !== '') return `${fixed.problem}；不能派发`
  const fixedSelection = {
    channel: 'builtin',
    tool: request.tool,
    provider: fixed.route.provider,
    model: fixed.route.model,
    effort: fixed.route.effort
  }
  const selectionProblem = fixedSelectionProblemOf({ selection, fixed: fixedSelection })
  if (selectionProblem !== '') return selectionProblem
  const matching = base.filter((cap) => cap.provider === fixedSelection.provider
    && cap.model === fixedSelection.model
    && cap.effort === fixedSelection.effort)
  if (matching.length === 0) {
    return capabilityGrantProblem({ trusted, attempt, wanted: fixedSelection })
  }
  const cost = costEligibilityProblemOf({ trusted, duty: attempt.duty, selection: fixedSelection, matching })
  return cost === '' ? '' : cost
}

/** Admit or refuse one external read-only dispatch against the current trusted snapshot. */
function externalAdmissionProblem(attempt, request, trusted, selection) {
  const lookup = lookupInstance(trusted.instances, EXTERNAL_TOOL, 'external')
  if (lookup.problem !== '') return `外部工具实例 ${EXTERNAL_TOOL} 没有受信可用记录，不能派发外部只读派发`
  const instance = lookup.instance
  if (instance.visible !== true || instance.enabled !== true) {
    return '外部通道当前不可用（external_agent_run 不可见或未启用），不能派发外部只读派发'
  }
  const effective = effectiveExternalSelectionOf({ attempt, selection, receiving: false })
  if (effective.problem !== '') return effective.problem
  const selected = effective.selection
  const matching = trusted.capabilities.filter((cap) => cap.channel === 'external'
    && cap.role === attempt.role
    && cap.duty === 'readonly'
    && cap.cli === selected.cli
    && cap.model === selected.model
    && cap.effort === selected.effort)
  if (matching.length === 0) {
    return capabilityGrantProblem({ trusted, attempt, wanted: selected })
  }
  const cost = costEligibilityProblemOf({ trusted, duty: 'readonly', selection: selected, matching })
  return cost === '' ? '' : cost
}

/** The runs one attempt record already carries as its start or verified run. */
function recordedBuiltinRunsOf(attempt) {
  const runs = []
  for (const source of [attempt?.verifiedRun, attempt?.hostStart]) {
    if (!isPlainObject(source)) continue
    const runId = textOf(source.runId)
    const childId = textOf(source.childId)
    if (runId === '' && childId === '') continue
    runs.push({
      runId,
      childId,
      parentSessionId: textOf(source.parentSessionId),
      messageId: textOf(source.messageId)
    })
  }
  return runs
}

/**
 * Judge one built-in execution and its per-call actual route observations.
 * @param input - the original function input
 * @param attempt - normalized attempt info
 * @param trusted - validated trusted snapshot data
 * @param observations - host route observations
 * @param attempts - optional attempts list for duplicate-run detection
 * @returns the verdict object
 */
function builtinExecutionVerdict(input, attempt, trusted, observations, attempts, selection) {
  const execution = input.execution
  if (!isPlainObject(execution)) {
    return failure('没有宿主核定的执行者记录（父会话、子会话、运行号和消息身份），不能核对这次实跑')
  }
  if (textOf(execution.channel) !== 'builtin') {
    return failure('执行者记录的通道不是 builtin，不能当作这次内置实跑的凭据')
  }
  if (textOf(execution.source) !== 'host') {
    return failure('执行者记录不是宿主核定来源（source 不是 host），不能当作实跑凭据')
  }
  const runId = textOf(execution.runId)
  const childId = textOf(execution.childId)
  const parentSessionId = textOf(execution.parentSessionId)
  const messageId = textOf(execution.messageId)
  const tool = textOf(execution.tool)
  if (tool === '') {
    return failure('执行者记录没有这次实际执行的工具实例，不能核对实际工具资格')
  }
  if (runId === '' || childId === '' || parentSessionId === '' || messageId === '') {
    return failure('执行者记录缺少宿主运行身份（父会话、子会话、运行号和消息身份），不能核对这次实跑')
  }
  if (textOf(execution.attemptId) !== attempt.attemptId) {
    return failure(`执行者记录标的尝试不是这次尝试 ${attempt.attemptId}，不能拿别的尝试的运行来顶替`)
  }
  if (textOf(execution.sliceId) !== attempt.sliceId || execution.planGeneration !== attempt.planGeneration) {
    return failure(`执行者记录不属于这一片或这一代计划（不是 ${attempt.sliceId} 第 ${attempt.planGeneration} 代），不能拿别的片或代次的运行来用`)
  }
  if (parentSessionId !== attempt.session) {
    return failure('执行者记录的父会话不是登记这次尝试的会话，不能把别的会话的运行算到它上面')
  }
  if (textOf(execution.stage) !== '' && textOf(execution.stage) !== attempt.stage) {
    return failure(`执行者记录标的是「${textOf(execution.stage)}」阶段，不是这次尝试的「${attempt.stage}」；不同阶段的证据不能混用`)
  }

  for (const run of recordedBuiltinRunsOf(attempt.raw)) {
    if (run.runId !== '' && run.runId !== runId) {
      return failure(`尝试 ${attempt.attemptId} 已经记录了另一次运行（${run.runId}），不能拿别的运行来顶替`)
    }
    if ((run.childId !== '' && run.childId !== childId)
      || (run.parentSessionId !== '' && run.parentSessionId !== parentSessionId)
      || (run.messageId !== '' && run.messageId !== messageId)) {
      return failure(`尝试 ${attempt.attemptId} 已经记录了另一个子会话的运行身份，不能拿别的运行来顶替`)
    }
  }

  if (Array.isArray(attempts)) {
    for (const other of attempts) {
      if (!isPlainObject(other) || textOf(other.attemptId) === attempt.attemptId) continue
      const otherRuns = recordedBuiltinRunsOf(other)
      if (otherRuns.some((run) => run.runId === runId)) {
        return failure(`这次运行已经记在别的尝试 ${textOf(other.attemptId) || '（没编号）'} 上，一次真实运行不能算到两个尝试上`)
      }
    }
  }

  const lookup = lookupInstance(trusted.instances, tool, 'builtin')
  if (lookup.problem !== '') return failure(`${lookup.problem}；不能确认实际工具资格`)
  const instance = lookup.instance
  if (instance.visible !== true) {
    return failure(`实际执行用的工具实例 ${tool} 当前不可见/不可用，不能确认实际工具资格`)
  }

  let effective = null
  if (instance.modelSelection === false) {
    const toolFixed = trusted.capabilities.filter((cap) => cap.channel === 'builtin'
      && cap.tool === tool
      && cap.modelSelection === false)
    const fixed = fixedBindingProblem(toolFixed, tool)
    if (fixed.problem !== '') return failure(`${fixed.problem}；不能接收为合规结果`)
    const fixedSelection = {
      channel: 'builtin',
      tool,
      provider: fixed.route.provider,
      model: fixed.route.model,
      effort: fixed.route.effort
    }
    const selectionProblem = fixedSelectionProblemOf({ selection, fixed: fixedSelection, receiving: true })
    if (selectionProblem !== '') return failure(selectionProblem)
    effective = fixedSelection
  } else {
    const selected = builtinPerCallSelectionOf({ selection, tool, receiving: true })
    if (selected.problem !== '') return failure(selected.problem)
    effective = selected.selection
    const allowed = allowedRoutesProblemOf(trusted.allowedRoutesRaw)
    if (allowed.problem !== '') return failure(allowed.problem)
    if (!allowed.routes.some((item) => item.provider === effective.provider && item.model === effective.model)) {
      return failure(`宿主当前允许的按次路由集合里没有本次选择的 ${effective.provider}/${effective.model}，不能接收为合规结果`)
    }
  }
  const matching = trusted.capabilities.filter((cap) => cap.channel === 'builtin'
    && cap.role === attempt.role
    && cap.duty === attempt.duty
    && cap.tool === tool
    && cap.modelSelection === instance.modelSelection
    && cap.provider === effective.provider
    && cap.model === effective.model
    && cap.effort === effective.effort)
  if (matching.length === 0) {
    return failure(capabilityGrantProblem({ trusted, attempt, wanted: effective, receiving: true }))
  }
  const cost = costEligibilityProblemOf({ trusted, duty: attempt.duty, selection: effective, matching })
  if (cost !== '') return failure(cost)

  for (let index = 0; index < observations.length; index += 1) {
    const observation = observations[index]
    const label = `第 ${index + 1} 条实跑路由记录`
    if (!isPlainObject(observation)) return failure(`${label}格式不对，不能当作实跑证据`)
    if (textOf(observation.channel) !== 'builtin') {
      return failure(`${label}不是内置通道的实际运行记录，不能当作这次实跑的凭据`)
    }
    if (textOf(observation.source) !== 'host') {
      return failure(`${label}不是宿主核定来源（source 不是 host），不能当作实跑凭据`)
    }
    if (textOf(observation.runId) !== runId || textOf(observation.childId) !== childId
      || textOf(observation.parentSessionId) !== parentSessionId || textOf(observation.messageId) !== messageId) {
      return failure(`${label}不属于这次运行（子会话、父会话、运行号或消息身份对不上），不能把别的运行、阶段或尝试的样本拿来凑数`)
    }
    const obsAttemptId = textOf(observation.attemptId)
    if (obsAttemptId !== '' && obsAttemptId !== attempt.attemptId) {
      return failure(`${label}标的是尝试 ${obsAttemptId}，不是 ${attempt.attemptId}；不能借用`)
    }
    const obsStage = textOf(observation.stage)
    if (obsStage !== '' && obsStage !== attempt.stage) {
      return failure(`${label}标的是「${obsStage}」阶段，不是这次尝试的「${attempt.stage}」；不同阶段的证据不能混用`)
    }
    const obsSlice = textOf(observation.sliceId)
    if (obsSlice !== '' && obsSlice !== attempt.sliceId) {
      return failure(`${label}属于别的片（${obsSlice}），不能把别的片的实跑证据拿来用`)
    }
    if (observation.planGeneration !== undefined && observation.planGeneration !== null
      && observation.planGeneration !== attempt.planGeneration) {
      return failure(`${label}属于另一代计划，不能把别的代次的实跑证据拿来用`)
    }
    const obsTool = textOf(observation.tool)
    if (obsTool !== '' && obsTool !== tool) {
      return failure(`${label}标的是工具实例 ${obsTool}，不是实际执行用的 ${tool}；不能混用`)
    }
    const provider = textOf(observation.provider)
    const model = textOf(observation.model)
    if (provider === '' || model === '') {
      return failure(`${label}缺少实际路由（provider/model），不能当作合规证据`)
    }
    const effortRead = readObservationEffort(observation)
    if (effortRead.problem !== '') return failure(`${label}${effortRead.problem}`)
    const effort = effortRead.value
    if (provider !== effective.provider || model !== effective.model || effort !== effective.effort) {
      if (instance.modelSelection === false) {
        return failure(`${label}的实际路由 ${provider}/${model}（档位 ${effort ?? '无'}）和固定实例 ${tool} 的受信绑定不一致；不能接收为合规结果`)
      }
      return failure(`${label}的实际路由 ${provider}/${model}（档位 ${effort ?? '无'}）和本次受信最终选择 ${effective.provider}/${effective.model}（档位 ${effective.effort ?? '无'}）不一致；同一次运行中途换路由或过强后换回不能按合规结果接收`)
    }
  }
  return {
    ok: true,
    problem: '',
    executorRef: runId,
    actualRoute: { channel: 'builtin', provider: effective.provider, model: effective.model },
    actualEffort: effective.effort
  }
}

/**
 * Judge one external execution and its per-call actual route observations.
 * @param input - the original function input
 * @param attempt - normalized attempt info
 * @param trusted - validated trusted snapshot data
 * @param observations - host route observations
 * @param attempts - optional attempts list for duplicate-run detection
 * @returns the verdict object
 */
function externalExecutionVerdict(input, attempt, trusted, observations, attempts, selection) {
  const execution = input.execution
  if (!isPlainObject(execution)) {
    return failure('没有宿主核定的外部执行记录（派发、作业和会话身份），不能核对这次实跑')
  }
  if (textOf(execution.channel) !== 'external') {
    return failure('执行者记录的通道不是 external，不能当作这次外部实跑的凭据')
  }
  if (textOf(execution.source) !== 'host') {
    return failure('执行者记录不是宿主核定来源（source 不是 host），不能当作实跑凭据')
  }
  const ext = attempt.external
  const dispatchId = textOf(execution.dispatchId)
  const jobId = textOf(execution.jobId)
  const session = textOf(execution.session)
  const cli = textOf(execution.cli)
  const startedAt = textOf(execution.startedAt)
  if (dispatchId === '' || jobId === '' || session === '' || cli === '') {
    return failure('执行者记录缺少外部执行身份（派发编号、作业号、会话和 CLI），不能核对这次实跑')
  }
  if (dispatchId !== ext.dispatchId) {
    return failure(`执行者记录不属于这次外部派发（${dispatchId} 不是 ${ext.dispatchId}），不能把别的派发或作业的运行拿来用`)
  }
  if (session !== attempt.session) {
    return failure('执行者记录的会话不是登记这次尝试的会话，不能把别的会话的外部运行算到它上面')
  }
  if (cli !== ext.cli) {
    return failure(`执行者记录的 CLI（${cli}）和登记的原始派发选项（${ext.cli}）不一致，不能当作这次外部实跑的凭据`)
  }
  if (startedAt === '' || !Number.isFinite(Date.parse(startedAt))) {
    return failure('执行者记录缺少可读的起跑时刻（startedAt），不能确认这次外部实跑')
  }
  const execAttemptId = textOf(execution.attemptId)
  if (execAttemptId !== '' && execAttemptId !== attempt.attemptId) {
    return failure(`执行者记录标的是尝试 ${execAttemptId}，不是 ${attempt.attemptId}；不能借用`)
  }
  const execStage = textOf(execution.stage)
  if (execStage !== '' && execStage !== attempt.stage) {
    return failure(`执行者记录标的是「${execStage}」阶段，不是这次尝试的「${attempt.stage}」；不同阶段的证据不能混用`)
  }

  const recorded = isPlainObject(attempt.raw.externalRun) ? attempt.raw.externalRun : null
  if (recorded !== null) {
    const recDispatch = textOf(recorded.dispatchId)
    const recJob = textOf(recorded.jobId)
    const recSession = textOf(recorded.session)
    const recCli = textOf(recorded.cli)
    if ((recDispatch !== '' && recDispatch !== dispatchId)
      || (recJob !== '' && recJob !== jobId)
      || (recSession !== '' && recSession !== session)
      || (recCli !== '' && recCli !== cli)) {
      return failure(`尝试 ${attempt.attemptId} 已经记录了另一次外部执行（作业 ${recJob || '没记下'}），不能拿别的外部运行来顶替`)
    }
    const recStarted = textOf(recorded.startedAt)
    if (recStarted !== '' && recStarted !== startedAt) {
      return failure(`尝试 ${attempt.attemptId} 已经记录了另一次外部执行（起跑 ${recStarted}），不能拿别的外部运行来顶替`)
    }
  }
  if (Array.isArray(attempts)) {
    for (const other of attempts) {
      if (!isPlainObject(other) || textOf(other.attemptId) === attempt.attemptId) continue
      const otherRun = isPlainObject(other.externalRun) ? other.externalRun : null
      if (otherRun !== null && textOf(otherRun.jobId) === jobId) {
        return failure(`这次外部运行已经记在别的尝试 ${textOf(other.attemptId) || '（没编号）'} 上，一次真实运行不能算到两个尝试上`)
      }
    }
  }

  const lookup = lookupInstance(trusted.instances, EXTERNAL_TOOL, 'external')
  if (lookup.problem !== '') {
    return failure(`外部工具实例 ${EXTERNAL_TOOL} 没有受信可用记录，不能确认外部通道资格`)
  }
  const instance = lookup.instance
  if (instance.visible !== true || instance.enabled !== true) {
    return failure('外部通道当前不可用（external_agent_run 不可见或未启用），不能接收为合规结果')
  }

  const effectiveRead = effectiveExternalSelectionOf({ attempt, selection, receiving: true })
  if (effectiveRead.problem !== '') return failure(effectiveRead.problem)
  const effective = effectiveRead.selection
  const matching = trusted.capabilities.filter((cap) => cap.channel === 'external'
    && cap.role === attempt.role
    && cap.duty === attempt.duty
    && cap.cli === effective.cli
    && cap.model === effective.model
    && cap.effort === effective.effort)
  if (matching.length === 0) {
    return failure(capabilityGrantProblem({ trusted, attempt, wanted: effective, receiving: true }))
  }
  const cost = costEligibilityProblemOf({ trusted, duty: attempt.duty, selection: effective, matching })
  if (cost !== '') return failure(cost)

  for (let index = 0; index < observations.length; index += 1) {
    const observation = observations[index]
    const label = `第 ${index + 1} 条实跑路由记录`
    if (!isPlainObject(observation)) return failure(`${label}格式不对，不能当作实跑证据`)
    if (textOf(observation.channel) !== 'external') {
      return failure(`${label}不是外部通道的实际运行记录，不能当作这次实跑的凭据`)
    }
    if (textOf(observation.source) !== 'host') {
      return failure(`${label}不是宿主核定来源（source 不是 host），不能当作实跑凭据`)
    }
    if (textOf(observation.dispatchId) !== dispatchId || textOf(observation.jobId) !== jobId
      || textOf(observation.session) !== session || textOf(observation.cli) !== cli) {
      return failure(`${label}不属于这次外部运行（派发、作业、会话或 CLI 对不上），不能把别的运行、阶段或尝试的样本拿来凑数`)
    }
    const obsAttemptId = textOf(observation.attemptId)
    if (obsAttemptId !== '' && obsAttemptId !== attempt.attemptId) {
      return failure(`${label}标的是尝试 ${obsAttemptId}，不是 ${attempt.attemptId}；不能借用`)
    }
    const obsStage = textOf(observation.stage)
    if (obsStage !== '' && obsStage !== attempt.stage) {
      return failure(`${label}标的是「${obsStage}」阶段，不是这次尝试的「${attempt.stage}」；不同阶段的证据不能混用`)
    }
    const model = textOf(observation.model)
    if (model === '') {
      return failure(`${label}缺少实际模型（model），不能当作合规证据`)
    }
    const effortRead = readObservationEffort(observation)
    if (effortRead.problem !== '') return failure(`${label}${effortRead.problem}`)
    const effort = effortRead.value
    if (model !== effective.model || effort !== effective.effort) {
      return failure(`${label}的实际路由 ${cli}/${model}（档位 ${effort ?? '无'}）和本次受信最终选择（原始派发选项 ${ext.model || 'CLI 默认'}/${ext.effort ?? '无'}，最终 ${effective.cli}/${effective.model} 档位 ${effective.effort ?? '无'}）不一致；同一次运行中途换路由或过强后换回不能按合规结果接收`)
    }
  }
  return {
    ok: true,
    problem: '',
    executorRef: jobId,
    actualRoute: { channel: 'external', cli: effective.cli, model: effective.model },
    actualEffort: effective.effort
  }
}

/**
 * Decide whether one concrete dispatch may be handed to a route under the current trusted snapshot.
 *
 * The attempt identity, the concrete request and the trusted permission/capability/instance snapshot
 * are cross-checked; the function never reads a file, asks a host, mutates the attempt or dispatches.
 * A strong or read-only role can never take an execution stage, an external dispatch is only read-only
 * Designer/Reviewer work, a fixed instance needs a unique trusted route/effort binding, and a per-call
 * route needs both the host allow-list and an exact trusted grant for the role/duty. `selection` is the
 * trusted final effective selection for this dispatch: required for built-in per-call dispatches and
 * for external dispatches whose CLI model or effort is left at its default; fixed instances may reuse
 * their unique trusted binding, and explicit external options pin their own effective selection.
 * @param input - `{ attempt, request, trusted, selection? }`; trusted is the current snapshot
 * @returns an empty string when the dispatch may proceed, otherwise a Chinese refusal sentence
 */
export function dispatchRouteProblemOf(input = {}) {
  const source = isPlainObject(input) ? input : {}
  const attemptRead = readAttempt(source.attempt)
  if (attemptRead.problem !== '') return attemptRead.problem
  const attempt = attemptRead.info
  const requestRead = readRequest(source.request, attempt)
  if (requestRead.problem !== '') return requestRead.problem
  const request = requestRead.info
  const needsAllowedRoutes = attempt.channel === 'builtin' && request.modelSelection === true
  const trustedRead = readTrusted(source.trusted, { needsAllowedRoutes })
  if (trustedRead.problem !== '') return trustedRead.problem
  if (attempt.channel === 'external') {
    return externalAdmissionProblem(attempt, request, trustedRead.data, source.selection)
  }
  return builtinAdmissionProblem(attempt, request, trustedRead.data, source.selection)
}

/**
 * Accept only host-verified execution identity and the actual route/effort of that same run.
 *
 * The caller prepares `execution` and `observations` from host-published or runner-published records
 * for this very attempt: for a built-in run, the host's child/parent/run/message identity plus the tool
 * instance it started, and one settled observation per model call with its actual provider/model and
 * explicit actual effort; for an external run, the registered dispatch id, job id, session, CLI and
 * start boundary plus one settled observation per real CLI model call. Request values, dispatch hints,
 * config defaults, permission lists, start permits and start/claim events never satisfy this check.
 * All observations must belong to the same run and the same exact route/effort tuple: a mid-run switch
 * (including a strong step followed by a cheap step) and missing actual effort are refused. The
 * effective selection is the same trusted binding used before dispatch (or the fixed instance's unique
 * trusted binding); observations are compared against it rather than used to infer authorization from
 * whichever permitted route happens to match. Nothing is modified or dispatched; accepted fields are
 * returned only when every check passes.
 * @param input - `{ attempt, execution, observations, trusted, selection?, attempts? }`
 * @returns `{ ok, problem, executorRef, actualRoute, actualEffort }`; accepted fields are null on failure
 */
export function verifiedExecutionRouteOf(input = {}) {
  const source = isPlainObject(input) ? input : {}
  const attemptRead = readAttempt(source.attempt)
  if (attemptRead.problem !== '') return failure(attemptRead.problem)
  const attempt = attemptRead.info
  const trustedRead = readTrusted(source.trusted, { needsAllowedRoutes: false })
  if (trustedRead.problem !== '') return failure(trustedRead.problem)
  const observations = source.observations
  if (!Array.isArray(observations) || observations.length === 0) {
    return failure('只有派发或启动记录，没有同次运行实际模型调用的路由与档位；单步开始不等于实跑，不能接收为合规结果')
  }
  let attempts = null
  if (source.attempts !== undefined && source.attempts !== null) {
    if (!Array.isArray(source.attempts)) {
      return failure('尝试列表读不出来，不能核对这次运行是否已经记在别的尝试上；不能接收为合规结果')
    }
    attempts = source.attempts
  }
  if (attempt.channel === 'external') {
    return externalExecutionVerdict(source, attempt, trustedRead.data, observations, attempts, source.selection)
  }
  return builtinExecutionVerdict(source, attempt, trustedRead.data, observations, attempts, source.selection)
}
