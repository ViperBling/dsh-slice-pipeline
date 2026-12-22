/**
 * The live, user-approved P4 port of the ordinary plugin installation.
 *
 * This is a new product-mode port, not a switch and not the isolated simulation seam:
 *
 * - It is built only from a real Cordis host context and a trusted environment handed in by the
 *   ordinary installation's own `apply` path. A request, a setting, an environment variable or a
 *   task-board record cannot construct it, and `realP4Enabled: true` is never an authorization.
 * - The dedicated P4 client has to be an existing absolute binary registered in the trusted
 *   environment; there is no fallback to `p4` on `PATH` and no prefix arguments.
 * - The identity/ownership parsers are the real-output parsers of `live-p4-parse.js`; the strict
 *   qualification in `delivery-p4.js` still has to prove the same user, client, root, charset, case
 *   rule, unique View mapping and explicitly pre-registered pending changelist.
 * - Every read is preceded by an independent approval check. The approval port (`env.authorization`)
 *   is supplied by the trusted host/user-authority: `verify(facts)` re-checks a persisted personal
 *   approval and `ensure(facts)` asks the real user (no timeout, no default yes) when none is saved.
 *   Without an approval, no P4 command is sent. The approval covers only the read-only commands
 *   (`info`, `opened`, `change -o`, `client -o`, `print`); write commands are refused even when the
 *   read-only approval exists.
 *
 * The default plugin entry still builds no live P4 port at all; without `env.authorization` this
 * factory returns `{ connected: false, mode: 'unqualified' }` and never starts a process.
 *
 * @module dsh-slice-pipeline/slice-module/live-p4
 */

import { createHash } from 'node:crypto'
import { closeSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import { createRealP4Parsers } from './live-p4-parse.js'
import { toSlash } from './fs-utils.js'

/** The only product mode a live P4 port can report. */
export const LIVE_P4_MODE = 'live-host-user-approved'

/** The read-only command surface an approval may cover. */
export const LIVE_P4_READ_COMMANDS = Object.freeze(['info', 'opened', 'change -o', 'client -o', 'print'])

const READ_ONLY = new Set(LIVE_P4_READ_COMMANDS)
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/
const LIVE_PORTS = new WeakSet()
/** Fixed-size read window for hashing the dedicated P4 client: memory stays bounded for large files. */
const HASH_CHUNK_BYTES = 1024 * 1024

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

function pathKey(value) {
  const text = toSlash(String(value ?? '')).replace(/\/+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** Whether `full` is the root itself or sits below it. */
function insideRoot(full, root) {
  const base = pathKey(root)
  const value = pathKey(full)
  if (base === '' || value === '') return false
  return value === base || value.startsWith(`${base}/`)
}

/** The executable magic of a real dedicated P4 client (PE, ELF or Mach-O), never a script wrapper. */
function binaryMagicOk(binary) {
  let fd = null
  try {
    fd = openSync(binary, 'r')
    const head = Buffer.alloc(4)
    const read = readSync(fd, head, 0, 4, 0)
    if (read < 4) return false
    const hex = head.toString('hex')
    return hex.startsWith('4d5a') || hex === '7f454c46'
      || ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe'].includes(hex)
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* the shape problem below reports it */ }
    }
  }
}

/**
 * Validate the dedicated P4 client path as a preference only (never as authorization): it has to be
 * an absolute, real (not linked/aliased), regular executable named `p4` / `p4.exe` with a native
 * executable header. A script wrapper or another program (node, cmd, a shell script) is refused.
 * @param binary - candidate path from the trusted environment / user preference
 * @returns a Chinese sentence, or null
 */
function binaryShapeProblem(binary) {
  const text = textOf(binary)
  if (text === '' || !isAbsolute(text)) return '专用 P4 客户端必须是绝对路径（不回退 PATH 上的 p4）'
  let info = null
  try {
    info = lstatSync(text)
  } catch (error) {
    return `专用 P4 客户端 ${text} 读不出来（${reasonOf(error)}）`
  }
  if (info.isSymbolicLink()) return `专用 P4 客户端 ${text} 是链接：不认链接/别名路径`
  if (!info.isFile()) return `专用 P4 客户端 ${text} 不是普通文件`
  let real = null
  try {
    real = realpathSync(text)
  } catch (error) {
    return `专用 P4 客户端 ${text} 的真实路径读不出来（${reasonOf(error)}）`
  }
  if (pathKey(real) !== pathKey(resolve(text))) {
    return `专用 P4 客户端 ${text} 经过链接、别名或非规范路径（真实路径 ${real}）：拒绝被置换/链接的路径`
  }
  const base = basename(text).toLowerCase()
  if (base !== 'p4' && base !== 'p4.exe') {
    return `专用 P4 客户端 ${text} 不是专用的 p4 程序（文件名须为 p4 或 p4.exe，拒绝其他程序或脚本包装）`
  }
  if (!binaryMagicOk(real)) return `专用 P4 客户端 ${text} 不是原生可执行程序（拒绝脚本/包装器）`
  return null
}

/**
 * The identity of the dedicated binary: canonical real path, file size/mtime (the same identity the
 * user approval record binds) and sha256 bytes (an extra content check so a same-size/mtime swap is
 * still caught). Binding this to the approval makes a swapped/replaced binary fail even when the
 * path string stays the same.
 * @param binary - validated absolute path
 * Hashes in a fixed 1 MiB read window so a large client binary never loads into memory at once, and
 * re-reads size/mtime after hashing so a file changing mid-hash yields no mixed identity.
 * @returns `{ path, key, size, mtimeMs, sha256 }`
 */
function binaryIdentityOf(binary) {
  const real = realpathSync(binary)
  const before = statSync(real)
  const hash = createHash('sha256')
  const fd = openSync(real, 'r')
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let position = 0
    for (;;) {
      const read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, position)
      if (read <= 0) break
      hash.update(read === HASH_CHUNK_BYTES ? buffer : buffer.subarray(0, read))
      position += read
    }
  } finally {
    try { closeSync(fd) } catch { /* the caller reports the unreadable identity */ }
  }
  const after = statSync(real)
  if (after.size !== before.size || Math.round(after.mtimeMs) !== Math.round(before.mtimeMs)) {
    throw new Error('专用 P4 客户端在计算文件身份期间发生变化（大小/修改时间改变）')
  }
  return {
    path: toSlash(real),
    key: pathKey(real),
    size: before.size,
    mtimeMs: Math.round(before.mtimeMs),
    sha256: hash.digest('hex')
  }
}

/** Whether `value` was produced by `createLiveP4` (branded in this module, not a self-reported flag). */
export function isLiveP4Port(value) {
  return isPlainObject(value) && LIVE_PORTS.has(value)
}

/** Whether `ctx` is a real Cordis context proxy, not a plain object that merely resembles one. */
function isRealHostContext(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return false
  try {
    if (ctx[Symbol.for('cordis.is')] !== true) return false
    if (ctx[Symbol.for('cordis.root')] === undefined || ctx[Symbol.for('cordis.root')] === null) return false
    if (!isPlainObject(ctx.events) || !isPlainObject(ctx.registry) || !isPlainObject(ctx.reflect)) return false
    if (ctx.fiber === null || typeof ctx.fiber !== 'object') return false
    for (const method of ['get', 'on', 'inject', 'effect']) {
      if (typeof ctx[method] !== 'function') return false
    }
  } catch {
    return false
  }
  return true
}

/** The installation identity has to be the trusted authority's opaque pair. */
function installationOf(value) {
  if (!isPlainObject(value)) return null
  const installId = textOf(value.installId)
  const hostId = textOf(value.hostId)
  if (!OPAQUE_ID.test(installId) || !OPAQUE_ID.test(hostId)) return null
  return { installId, hostId }
}

/** The approval port from the trusted environment, or null when it cannot answer. */
function authorizationOf(env) {
  const port = [env?.authorization, env?.approval, env?.userApproval]
    .find((item) => isPlainObject(item) && (typeof item.verify === 'function' || typeof item.ensure === 'function'))
  return port ?? null
}

/** The workspace anchors the strict reader also uses. */
function anchorsOf(workspace) {
  const p4 = isPlainObject(workspace?.p4) ? workspace.p4 : {}
  return {
    client: textOf(p4.client),
    port: textOf(p4.port),
    user: textOf(p4.user),
    charset: textOf(p4.charset)
  }
}

/** The pre-registered pending CL of one module workspace, or null when none is explicitly bound. */
function preRegisteredNumber(module, workspaceName) {
  if (!isPlainObject(module) || workspaceName === '') return null
  const record = isPlainObject(module?.cls) ? module.cls[workspaceName] : null
  const binding = isPlainObject(record?.preRegistered) ? record.preRegistered : null
  if (binding === null) return null
  return Number.isSafeInteger(binding.number) && binding.number > 0 ? binding.number : null
}

/** Normalize the requested commands; an empty list means the whole read-only surface. */
function commandsOf(request) {
  const raw = Array.isArray(request?.commands)
    ? request.commands
    : (typeof request?.command === 'string' ? [request.command] : [])
  const list = raw.map((item) => textOf(item)).filter((item) => item !== '')
  return list.length === 0 ? [...LIVE_P4_READ_COMMANDS] : [...new Set(list)]
}

/** Whether two anchor objects name the same identity (charset compared normalized). */
function sameAnchors(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const a = anchorsOf({ p4: left })
  const b = anchorsOf({ p4: right })
  return a.client === b.client && a.port === b.port && a.user === b.user
    && a.charset.toLowerCase().replace(/[^a-z0-9]/g, '') === b.charset.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Whether two installation identities name the same trusted installation. */
function sameInstallation(left, right) {
  return isPlainObject(left) && isPlainObject(right)
    && textOf(left.installId) === textOf(right.installId) && textOf(left.hostId) === textOf(right.hostId)
}

/** The dedicated P4 path the user saved as a plugin preference; a preference is never an authorization. */
function configuredPathOf(env) {
  if (typeof env?.getConfig !== 'function') return ''
  try {
    const config = env.getConfig()
    return isPlainObject(config) ? textOf(config.p4ClientPath) : ''
  } catch {
    return ''
  }
}

/** Build the facts one approval is bound to; every field comes from the current call, not from env flags. */
function approvalFactsOf({ request, bound, installation, binary, binaryIdentity, binarySha256 }) {
  const workspace = isPlainObject(request?.workspace) ? request.workspace : bound.workspace
  const module = isPlainObject(request?.module) ? request.module : bound.module
  const workspaceName = textOf(request?.workspaceName) || bound.workspaceName || textOf(workspace?.name)
  const moduleName = textOf(request?.moduleName) || textOf(module?.module) || bound.moduleName
  const moduleDir = textOf(request?.moduleDir) || bound.moduleDir
  const p4 = anchorsOf(workspace)
  const explicitCl = Number.isSafeInteger(request?.cl) && request.cl > 0 ? request.cl : null
  const boundCl = Number.isSafeInteger(bound.cl) && bound.cl > 0 ? bound.cl : null
  const planGeneration = Number.isSafeInteger(request?.planGeneration) && request.planGeneration >= 1
    ? request.planGeneration
    : (Number.isSafeInteger(bound.planGeneration) && bound.planGeneration >= 1
      ? bound.planGeneration
      : (Number.isSafeInteger(module?.planGeneration) && module.planGeneration >= 1 ? module.planGeneration : 1))
  return {
    kind: 'p4-read-only-scope',
    installation: { ...installation },
    moduleName,
    moduleDir,
    workspaceName,
    planGeneration,
    root: textOf(workspace?.root),
    p4,
    cl: explicitCl ?? boundCl ?? preRegisteredNumber(module, workspaceName),
    binary,
    binaryIdentity,
    binarySha256,
    operation: 'read',
    commands: commandsOf(request),
    ...(isPlainObject(bound.agent) ? { agent: bound.agent } : {}),
    ...(textOf(bound.rootId) === '' ? {} : { rootId: textOf(bound.rootId) })
  }
}

/** The fields a complete personal approval is bound to; missing any of them is missing evidence. */
function factsCompleteProblemOf(facts) {
  for (const key of ['moduleName', 'moduleDir', 'workspaceName', 'root', 'binary']) {
    if (textOf(facts?.[key]) === '') return `批准事实缺少 ${key}：缺证不能核对或发起 P4 只读批准`
  }
  if (!/^[0-9a-f]{64}$/.test(textOf(facts?.binarySha256))) {
    return '批准事实缺少专用 P4 客户端的文件身份（binarySha256）：缺证不能核对或发起 P4 只读批准'
  }
  if (!isPlainObject(facts?.binaryIdentity) || textOf(facts.binaryIdentity.path) === ''
    || !Number.isSafeInteger(facts.binaryIdentity.size) || !Number.isFinite(facts.binaryIdentity.mtimeMs)) {
    return '批准事实缺少专用 P4 客户端的文件身份（binaryIdentity.path / size / mtimeMs）'
  }
  if (!Number.isSafeInteger(facts?.cl) || facts.cl <= 0) return '批准事实缺少明确的预登记 CL 号：缺证不能核对或发起 P4 只读批准'
  if (!Number.isSafeInteger(facts?.planGeneration) || facts.planGeneration < 1) {
    return '批准事实缺少计划代次（planGeneration）：缺证不能核对或发起 P4 只读批准'
  }
  if (!isPlainObject(facts?.p4) || !textOf(facts.p4.client) || !textOf(facts.p4.port)
    || !textOf(facts.p4.user) || !textOf(facts.p4.charset)) {
    return '批准事实缺少完整的 P4 身份锚点（client / port / user / charset）'
  }
  return null
}

/**
 * Check one approval answer against the facts of the very command that is about to run.
 *
 * The independent authority owns the user question and the persisted record, but an `{ ok: true }`
 * answer without the complete bound record proves nothing: every identity, subject, module root and
 * plan generation, CL, binary, client anchors, read-only scope and approval identity field is
 * required, and any missing or conflicting field refuses the answer.
 */
function approvalAnswerOf(answer, facts) {
  if (!isPlainObject(answer) || answer.ok !== true) {
    return { ok: false, problem: textOf(answer?.problem) || textOf(answer?.reason) || '没有有效的本人 P4 只读批准' }
  }
  const factsProblem = factsCompleteProblemOf(facts)
  if (factsProblem !== null) return { ok: false, problem: factsProblem }
  const record = isPlainObject(answer.record) ? answer.record : null
  if (record === null) return { ok: false, problem: '批准应答没有附完整 record：缺证不能放行' }
  const approvalId = textOf(record.approvalId)
  if (approvalId === '') return { ok: false, problem: '批准记录缺 approvalId：没有有效审批身份' }
  const answeredId = textOf(answer.approvalId)
  if (answeredId !== '' && answeredId !== approvalId) {
    return { ok: false, problem: `批准应答的 approvalId ${answeredId} 与记录里的 ${approvalId} 不一致` }
  }
  if (record.kind !== 'p4-read-only-scope') return { ok: false, problem: '批准记录的 kind 不是 p4-read-only-scope' }
  if (record.operation !== 'read') return { ok: false, problem: '批准记录的 operation 不是只读 read' }
  if (record.personVerified !== true) return { ok: false, problem: '批准记录没有本人已核实的证据（personVerified 不是 true）' }
  if (!sameInstallation(record.installation, facts.installation)) {
    return { ok: false, problem: '批准记录缺安装身份或与当前安装不一致' }
  }
  const subject = isPlainObject(record.subject) ? record.subject : null
  if (subject === null || textOf(subject.rootId) === '' || textOf(subject.sessionId) === '') {
    return { ok: false, problem: '批准记录缺本人主体（subject.rootId / subject.sessionId）' }
  }
  // Root pairing (technical root vs paired execution root acting on its behalf) is judged by the
  // independent authority's verify with its paired-authorization records; a bare rootId comparison
  // here would either reject a valid paired delegation or accept an unpaired one.
  if (textOf(record.ownerPeerId) === '') return { ok: false, problem: '批准记录缺 ownerPeerId：没有独立本人确认来源' }
  if (textOf(record.questionId) === '') return { ok: false, problem: '批准记录缺 questionId：没有问题来源' }
  if (!/^[0-9a-f]{64}$/.test(textOf(record.questionSha256))) {
    return { ok: false, problem: '批准记录缺有效的 questionSha256' }
  }
  if (!/^[0-9a-f]{64}$/.test(textOf(record.answerSha256))) {
    return { ok: false, problem: '批准记录缺有效的 answerSha256' }
  }
  if (textOf(record.at) === '') return { ok: false, problem: '批准记录缺批准时间 at' }
  if (record.revokedAt !== null) return { ok: false, problem: '批准记录缺 revokedAt:null 或已被撤权' }
  if (textOf(record.moduleName) !== facts.moduleName) {
    return { ok: false, problem: `批准记录绑定的模块是 ${textOf(record.moduleName) || '没写'}，不是 ${facts.moduleName}` }
  }
  if (textOf(record.moduleDir) === '' || pathKey(record.moduleDir) !== pathKey(facts.moduleDir)) {
    return { ok: false, problem: '批准记录缺模块目录或与当前模块不一致' }
  }
  if (textOf(record.root) === '' || pathKey(record.root) !== pathKey(facts.root)) {
    return { ok: false, problem: `批准记录绑定的工作区根 ${textOf(record.root) || '没写'} 不是这次核对的 ${facts.root || '没写'}` }
  }
  if (textOf(record.workspaceName) !== facts.workspaceName) {
    return { ok: false, problem: `批准记录绑定的工作区是 ${textOf(record.workspaceName) || '没写'}，不是 ${facts.workspaceName}` }
  }
  if (!isPlainObject(record.p4) || !sameAnchors(record.p4, facts.p4)) {
    return { ok: false, problem: '批准记录缺 P4 身份锚点或与当前工作区不一致（client / port / user / charset）' }
  }
  if (!Number.isSafeInteger(record.cl) || record.cl !== facts.cl) {
    return { ok: false, problem: `批准记录绑定的 CL ${String(record.cl ?? '没写')} 不是当前预登记的 ${facts.cl}` }
  }
  if (textOf(record.binary) === '' || pathKey(record.binary) !== pathKey(facts.binary)) {
    return { ok: false, problem: `批准记录绑定的 p4 二进制 ${textOf(record.binary) || '没写'} 不是这次使用的专用客户端` }
  }
  const binaryIdentity = isPlainObject(record.binaryIdentity) ? record.binaryIdentity : null
  if (binaryIdentity === null || textOf(binaryIdentity.path) === ''
    || !Number.isSafeInteger(binaryIdentity.size) || !Number.isFinite(binaryIdentity.mtimeMs)) {
    return { ok: false, problem: '批准记录缺专用 P4 客户端文件身份（binaryIdentity.path / size / mtimeMs）' }
  }
  if (pathKey(binaryIdentity.path) !== pathKey(facts.binaryIdentity.path)
    || binaryIdentity.size !== facts.binaryIdentity.size
    || Math.round(binaryIdentity.mtimeMs) !== Math.round(facts.binaryIdentity.mtimeMs)) {
    return { ok: false, problem: '批准记录绑定的专用 P4 客户端文件身份（路径/大小/修改时间）和当前二进制不一致：已被置换' }
  }
  const recordedSha256 = textOf(binaryIdentity.sha256).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(recordedSha256)) {
    return { ok: false, problem: '批准记录缺专用 P4 客户端文件内容摘要（binaryIdentity.sha256）：缺摘要的旧批准失效' }
  }
  if (recordedSha256 !== textOf(facts.binarySha256).toLowerCase()) {
    return { ok: false, problem: '批准记录绑定的专用 P4 客户端内容 sha256 与当前实际文件不一致：同一时间/大小的置换不予放行' }
  }
  if (textOf(record.binarySha256) !== '' && textOf(record.binarySha256).toLowerCase() !== recordedSha256) {
    return { ok: false, problem: '批准记录的 binarySha256 与 binaryIdentity.sha256 不一致' }
  }
  if (!Number.isSafeInteger(record.planGeneration) || record.planGeneration !== facts.planGeneration) {
    return { ok: false, problem: `批准记录缺计划代次或绑定代次 ${String(record.planGeneration ?? '没写')} 不是当前 ${facts.planGeneration}` }
  }
  if (!Array.isArray(record.allowedOperations) || record.allowedOperations.length === 0) {
    return { ok: false, problem: '批准记录缺只读操作范围（allowedOperations 必须是非空数组）' }
  }
  const ops = record.allowedOperations.map((item) => textOf(item))
  if (ops.some((op) => op === '' || !READ_ONLY.has(op) && op !== 'read' && op !== 'p4-read-only')) {
    return { ok: false, problem: '批准记录的允许操作范围含未知或写操作：只接受纯只读命令' }
  }
  if (ops.includes('write') || ops.includes('p4-write')) {
    return { ok: false, problem: '批准记录的允许操作范围含写操作：产品 P4 端口只接受纯只读范围' }
  }
  const coversRead = ops.includes('read') || ops.includes('p4-read-only')
    || facts.commands.every((command) => ops.includes(command))
  if (!coversRead) {
    return { ok: false, problem: '批准记录的允许操作范围不含这次只读命令（只接受 read / p4-read-only 或明确的只读命令）' }
  }
  return { ok: true, approvalId }
}

/**
 * Build the live P4 product port from the real Cordis host and its trusted environment.
 *
 * Synchronous and side-effect free: it never starts a process and never asks the user. The user
 * question happens lazily in `authorize` right before the first P4 read, through the approval port.
 * Missing host identity, binary or approval port yields `{ connected: false, mode: 'unqualified' }`.
 * @param ctx - real Cordis context of the plugin installation
 * @param env - `{ installation, binary, authorization, timeoutMs? }` from the trusted installation
 * @returns the branded port (`isLiveP4Port`) or an unqualified refusal
 */
export function createLiveP4(ctx, env = {}) {
  const problems = []
  if (!isRealHostContext(ctx)) problems.push('没有真实 Cordis 宿主上下文：P4 产品端口只能在普通安装的宿主上下文里构造')
  if (!isPlainObject(env)) problems.push('受信环境对象缺失')
  if (env?.realP4Enabled === true || env?.p4?.realP4Enabled === true) {
    problems.push('env.realP4Enabled=true 不是授权：本端口只认真实宿主事实与独立本人批准')
  }
  const installation = installationOf(env?.installation)
  if (installation === null) problems.push('没有合法的安装身份（installation.installId / hostId）')
  const envBinary = textOf(env?.binary) || textOf(env?.p4?.bin)
  const configuredBinary = configuredPathOf(env)
  let binary = envBinary || configuredBinary
  if (envBinary !== '' && configuredBinary !== '' && pathKey(envBinary) !== pathKey(configuredBinary)) {
    problems.push('env.binary 与用户设置 p4ClientPath 不是同一个路径：配置与宿主提供的专用客户端不一致，拒绝')
    binary = ''
  }
  if (binary === '') {
    if (problems.length === 0) {
      problems.push('没有给出专用 P4 客户端的绝对路径（env.binary 或 env.getConfig().p4ClientPath）：不回退 PATH 上的 p4')
    }
  } else {
    const shapeProblem = binaryShapeProblem(binary)
    if (shapeProblem !== null) problems.push(shapeProblem)
  }
  let binaryIdentity = null
  if (binary !== '' && !problems.some((item) => /专用 P4 客户端/.test(item))) {
    try {
      binaryIdentity = binaryIdentityOf(binary)
    } catch (error) {
      problems.push(`专用 P4 客户端的文件身份读不出来（${reasonOf(error)}）`)
    }
  }
  const prefixArgs = Array.isArray(env?.prefixArgs) ? env.prefixArgs : (Array.isArray(env?.p4?.prefixArgs) ? env.p4.prefixArgs : [])
  if (prefixArgs.length > 0) problems.push('专用 P4 客户端不接受附加前缀参数（prefixArgs 必须为空）')
  const authorization = authorizationOf(env)
  if (authorization === null) {
    problems.push('没有接入独立本人批准端口（env.authorization.verify / ensure）：缺授权不发任何 P4 命令')
  }
  const rawTimeout = Number.isFinite(env?.timeoutMs) && env.timeoutMs > 0
    ? env.timeoutMs
    : (Number.isFinite(env?.p4?.timeoutMs) && env.p4.timeoutMs > 0 ? env.p4.timeoutMs : null)
  const timeoutMs = rawTimeout === null ? null : Math.floor(rawTimeout)
  const facts = {
    installation,
    binary: binaryIdentity === null ? null : binaryIdentity.path,
    binaryIdentity: binaryIdentity === null ? null : {
      path: binaryIdentity.key, size: binaryIdentity.size, mtimeMs: binaryIdentity.mtimeMs
    },
    binarySha256: binaryIdentity === null ? null : binaryIdentity.sha256,
    mode: problems.length === 0 ? LIVE_P4_MODE : 'unqualified',
    authorization: authorization === null ? 'missing' : 'wired'
  }
  if (problems.length > 0) {
    return {
      ok: false, connected: false, mode: 'unqualified', problems, p4: null, p4Trusted: null,
      pendingChanges: null, facts
    }
  }

  const buildTrusted = (bound) => {
    const charset = textOf(bound.workspace?.p4?.charset)
    const parsers = createRealP4Parsers({ charset })
    /**
     * Measure the actual dedicated binary now and compare it with the identity the port was built
     * with, and optionally with the sha256 the current approval facts were built from. Returns a
     * Chinese problem or null.
     */
    const freshIdentityProblemOf = (expectedSha256 = '') => {
      if (typeof env.getConfig === 'function') {
        const current = configuredPathOf(env)
        if (current === '' || pathKey(current) !== pathKey(binary)) {
          return '用户设置 p4ClientPath 已变化或缺失：原批准失效，不发送任何 P4 命令'
        }
      }
      const shape = binaryShapeProblem(binary)
      if (shape !== null) return shape
      let now = null
      try {
        now = binaryIdentityOf(binary)
      } catch (error) {
        return `专用 P4 客户端的文件身份读不出来（${reasonOf(error)}）`
      }
      if (pathKey(now.path) !== pathKey(binaryIdentity.path) || now.size !== binaryIdentity.size
        || now.mtimeMs !== binaryIdentity.mtimeMs || now.sha256 !== binaryIdentity.sha256) {
        return '专用 P4 客户端在批准前后被置换或内容改变（路径/文件身份不一致）：原批准失效'
      }
      const expected = textOf(expectedSha256).toLowerCase()
      if (expected !== '' && now.sha256 !== expected) {
        return '专用 P4 客户端的实际文件 sha256 与本次批准时不一致：已被置换，不发送任何 P4 命令'
      }
      return null
    }
    /** Why this command may not use the dedicated binary right now, or null. */
    const binaryProblemNow = () => freshIdentityProblemOf('')
    /**
     * Re-measure the actual binary right before a successful authorization that followed a user
     * approval wait is handed to the first command, so a binary swapped while the person was
     * answering can never be used by the command that follows. The verify-only path already measured
     * the actual binary immediately before the in-process verify call.
     */
    const checkedAfterFreshIdentity = (checked, factsNow) => {
      if (!checked.ok) return checked
      const afterCheck = freshIdentityProblemOf(factsNow?.binarySha256)
      return afterCheck === null ? checked : { ok: false, problem: afterCheck }
    }
    const trusted = {
      identity: parsers.identity,
      openedOwners: parsers.openedOwners,
      emptyOpened: parsers.emptyOpened,
      noHave: parsers.noHave,
      binary,
      ...(timeoutMs === null ? {} : { timeoutMs }),
      /**
       * Re-check the independent user approval for this very command. By default this only verifies a
       * persisted personal approval (`verify`), so an in-lock / status / final check can never ask the
       * user. The real user question (`ensure`) is allowed only when the caller explicitly marks this
       * first read as outside the module lock (`allowEnsure: true`), and only through `ensureApproval`.
       * Refuses write commands outright.
       */
      async authorize(request = {}) {
        const operation = request?.operation === 'write' ? 'write' : 'read'
        if (operation === 'write') {
          return {
            ok: false,
            problem: '当前 P4 批准只允许只读范围（info / opened / change -o / client -o / print），不授权写命令'
          }
        }
        const commands = commandsOf(request)
        if (commands.some((command) => !READ_ONLY.has(command))) {
          return { ok: false, problem: `只读批准不覆盖命令 ${commands.filter((c) => !READ_ONLY.has(c)).join('、')}` }
        }
        const drift = binaryProblemNow()
        if (drift !== null) return { ok: false, problem: drift }
        const factsNow = approvalFactsOf({
          request, bound, installation, binary: binaryIdentity.path,
          binaryIdentity: { path: binaryIdentity.key, size: binaryIdentity.size, mtimeMs: binaryIdentity.mtimeMs },
          binarySha256: binaryIdentity.sha256
        })
        if (insideRoot(factsNow.binary, factsNow.root) || insideRoot(factsNow.binary, factsNow.moduleDir)) {
          return { ok: false, problem: '专用 P4 客户端不能位于工作区或模块目录内：拒绝，也不发任何命令' }
        }
        const incomplete = factsCompleteProblemOf(factsNow)
        if (incomplete !== null) return { ok: false, problem: incomplete }
        let lastProblem = '没有有效的本人 P4 只读批准'
        if (typeof authorization.verify === 'function') {
          let answer
          try {
            answer = await authorization.verify(factsNow)
          } catch (error) {
            return { ok: false, problem: `独立批准复核失败：${reasonOf(error)}` }
          }
          const checked = approvalAnswerOf(answer, factsNow)
          if (checked.ok) return checked
          lastProblem = checked.problem
        }
        const mayAsk = request?.allowEnsure === true || bound.allowEnsure === true
        if (mayAsk && typeof authorization.ensure === 'function') {
          let answer
          try {
            answer = await authorization.ensure(factsNow)
          } catch (error) {
            return { ok: false, problem: `本人 P4 只读批准入口失败：${reasonOf(error)}` }
          }
          const checked = approvalAnswerOf(answer, factsNow)
          if (checked.ok) return checkedAfterFreshIdentity(checked, factsNow)
          lastProblem = checked.problem
        }
        return { ok: false, problem: lastProblem }
      },
      /**
       * Explicit first-read entry for a caller that proved it runs outside the module lock: verify the
       * persisted approval and, only when none is valid, ask the real user through `ensure`. Every
       * in-lock / status / final check must call `authorize` (verify only), never this method.
       */
      async ensureApproval(request = {}) {
        const operation = request?.operation === 'write' ? 'write' : 'read'
        if (operation === 'write') {
          return {
            ok: false,
            problem: '当前 P4 批准只允许只读范围（info / opened / change -o / client -o / print），不授权写命令'
          }
        }
        const commands = commandsOf(request)
        if (commands.some((command) => !READ_ONLY.has(command))) {
          return { ok: false, problem: `只读批准不覆盖命令 ${commands.filter((c) => !READ_ONLY.has(c)).join('、')}` }
        }
        const drift = binaryProblemNow()
        if (drift !== null) return { ok: false, problem: drift }
        const factsNow = approvalFactsOf({
          request, bound, installation, binary: binaryIdentity.path,
          binaryIdentity: { path: binaryIdentity.key, size: binaryIdentity.size, mtimeMs: binaryIdentity.mtimeMs },
          binarySha256: binaryIdentity.sha256
        })
        if (insideRoot(factsNow.binary, factsNow.root) || insideRoot(factsNow.binary, factsNow.moduleDir)) {
          return { ok: false, problem: '专用 P4 客户端不能位于工作区或模块目录内：拒绝，也不发任何命令' }
        }
        const incomplete = factsCompleteProblemOf(factsNow)
        if (incomplete !== null) return { ok: false, problem: incomplete }
        let lastProblem = '没有有效的本人 P4 只读批准'
        if (typeof authorization.verify === 'function') {
          let answer
          try {
            answer = await authorization.verify(factsNow)
          } catch (error) {
            return { ok: false, problem: `独立批准复核失败：${reasonOf(error)}` }
          }
          const checked = approvalAnswerOf(answer, factsNow)
          if (checked.ok) return checked
          lastProblem = checked.problem
        }
        if (typeof authorization.ensure === 'function') {
          let answer
          try {
            answer = await authorization.ensure(factsNow)
          } catch (error) {
            return { ok: false, problem: `本人 P4 只读批准入口失败：${reasonOf(error)}` }
          }
          const checked = approvalAnswerOf(answer, factsNow)
          if (checked.ok) return checkedAfterFreshIdentity(checked, factsNow)
          lastProblem = checked.problem
        }
        return { ok: false, problem: lastProblem }
      },
      /**
       * Return a trusted port bound to one workspace (and, when known, module/moduleDir). The
       * binding is additive: a later call without module facts keeps the module already bound.
       */
      bindWorkspace(next = {}) {
        const workspace = isPlainObject(next?.workspace) ? next.workspace : bound.workspace
        const merged = {
          workspace,
          workspaceName: textOf(next?.workspaceName) || bound.workspaceName || textOf(workspace?.name),
          module: isPlainObject(next?.module) ? next.module : bound.module,
          moduleName: textOf(next?.moduleName) || textOf(next?.module?.module) || bound.moduleName,
          moduleDir: textOf(next?.moduleDir) || bound.moduleDir,
          agent: isPlainObject(next?.agent) ? next.agent : bound.agent,
          rootId: textOf(next?.rootId) || bound.rootId,
          cl: Number.isSafeInteger(next?.cl) && next.cl > 0 ? next.cl : bound.cl,
          planGeneration: Number.isSafeInteger(next?.planGeneration) && next.planGeneration >= 1
            ? next.planGeneration
            : bound.planGeneration,
          allowEnsure: next?.allowEnsure === true || bound.allowEnsure === true
        }
        return buildTrusted(merged)
      }
    }
    return trusted
  }

  const emptyBound = {
    workspace: null, workspaceName: '', module: null, moduleName: '', moduleDir: '', agent: null, rootId: '',
    cl: null, planGeneration: null, allowEnsure: false
  }
  const p4 = { bin: binary, ...(timeoutMs === null ? {} : { timeoutMs }) }
  const p4Trusted = buildTrusted(emptyBound)
  const port = {
    ok: true,
    connected: true,
    mode: LIVE_P4_MODE,
    problems: [],
    p4,
    p4Trusted,
    pendingChanges: null,
    facts
  }
  LIVE_PORTS.add(port)
  return port
}
