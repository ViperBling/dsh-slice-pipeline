/**
 * The live trusted authority of the ordinary plugin installation.
 *
 * A normally loaded plugin builds this authority synchronously from the running DSH host's own facts:
 * the installation identity is derived from the real host executable, the host home and the installed
 * plugin root (never from a request, a setting, an environment claim or a project file), the durable
 * records live under the host home's data directory, and the person who confirms an operation is
 * re-checked through an owner-authenticated host route.
 *
 * The authority returns the persistent record port (`holdAuthority`), the independent person verifier
 * (`personVerifier`) and the read-only P4 approval port (`p4Authorization`). Nothing here grants
 * anything at load time: the authorization set starts empty and every write is only held after a real
 * human confirmation has been witnessed by the host.
 *
 * @module dsh-slice-pipeline/slice-module/live-authority
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAbsolutePath } from '../config.js'
import { consentAnswerOf } from './delivery-consent.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { createDurableStore, createHoldAuthority } from './live-records.js'
import {
  consentFactsProblemOf, createOwnerChannel, createPersonVerifier, liveRootOf
} from './live-person.js'

/** The only P4 operations a read-only scope approval may ever cover. */
const P4_READ_ONLY_COMMANDS = Object.freeze(['info', 'opened', 'change -o', 'client -o', 'print'])
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
/** Fixed-size read window for hashing the dedicated P4 client: memory stays bounded for large files. */
const HASH_CHUNK_BYTES = 1024 * 1024

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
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

function realPathOr(value) {
  try {
    return realpathSync(value)
  } catch {
    return value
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

function sameInstallation(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const a = textOf(left.installId)
  const b = textOf(right.installId)
  const c = textOf(left.hostId)
  const d = textOf(right.hostId)
  return OPAQUE_ID.test(a) && OPAQUE_ID.test(b) && OPAQUE_ID.test(c) && OPAQUE_ID.test(d)
    && a === b && c === d
}

function pluginRootOfThisModule() {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  } catch {
    return ''
  }
}

/**
 * The host's own DSH home, read only from the services the running host boot provided.
 *
 * `dshHomePath` / `dshPath` are installed by DSH's own boot (`dsh-app-boot` provides them on the root
 * context). A plain environment variable, a user directory or the old metrics fallback is never taken
 * as installation authority here: a host that cannot answer with its own service has no installation
 * identity and this authority refuses to be built.
 * @param ctx - Cordis context of this plugin
 * @returns the absolute host home path, or ''
 */
function hostDshHomeOf(ctx) {
  const hostPath = serviceOf(ctx, 'dshHomePath')
  if (typeof hostPath === 'function') {
    try {
      const value = textOf(hostPath())
      if (value !== '' && isAbsolutePath(value)) return value
    } catch { /* the host service did not answer */ }
  }
  if (typeof hostPath === 'string' && isAbsolutePath(hostPath.trim())) return hostPath.trim()
  const hostDataPath = serviceOf(ctx, 'dshPath')
  if (typeof hostDataPath === 'function') {
    try {
      const value = textOf(hostDataPath('data'))
      if (value !== '' && isAbsolutePath(value)) return dirname(value)
    } catch { /* the host service did not answer */ }
  }
  return ''
}

/**
 * Derive the opaque installation identity from the running host's own facts.
 *
 * The host home comes only from the host's `dshHomePath` / `dshPath` service; the executable, the
 * installed plugin root and version and the profile directory set by the host boot are real
 * filesystem facts of this installation. No request field, user setting, environment claim or project
 * file contributes an identity. The derived ids are stable across cold restarts of the same
 * installation and change when the host home, executable, profile or plugin root/version changes.
 * @param ctx - Cordis context of this plugin
 * @param env - trusted in-process environment `{ pluginRoot? }`
 * @returns `{ installation: { installId, hostId }, dshHome, storageDir }`
 */
function resolveHostIdentity(ctx, env) {
  const dshHome = hostDshHomeOf(ctx)
  if (dshHome === '') {
    throw new Error('宿主没有提供实际的 dshHomePath / dshPath 服务：不能用环境变量或用户目录回落铸造安装身份')
  }
  const pluginRoot = textOf(env?.pluginRoot) || pluginRootOfThisModule()
  if (pluginRoot === '' || !isAbsolutePath(pluginRoot)) {
    throw new Error('无法从真实安装事实确定插件根目录（绝对路径）：不铸造安装身份')
  }
  const dshHomeReal = realPathOr(dshHome)
  const pluginRootReal = realPathOr(pluginRoot)
  let pluginVersion = ''
  try {
    pluginVersion = textOf(JSON.parse(readFileSync(join(pluginRootReal, 'package.json'), 'utf8')).version)
  } catch {
    pluginVersion = ''
  }
  let profileDir = ''
  const baseUrl = textOf(ctx?.baseUrl)
  if (baseUrl.startsWith('file:')) {
    try {
      // The host boot sets baseUrl to a directory URL ending in '/'. Keep that directory itself
      // (not its parent); a file URL without the trailing slash names a config file beside the profile.
      let resolved = fileURLToPath(baseUrl)
      if (/[\\/]$/.test(resolved)) resolved = resolved.replace(/[\\/]+$/, '')
      else resolved = dirname(resolved)
      profileDir = realPathOr(resolved)
    } catch {
      profileDir = ''
    }
  }
  const executable = realPathOr(textOf(process.execPath))
  const hostFacts = {
    v: 1,
    executable,
    electron: textOf(process.versions?.electron),
    node: textOf(process.versions?.node),
    platform: process.platform,
    arch: process.arch,
    dshHome: dshHomeReal
  }
  const hostId = `h${createHash('sha256').update(JSON.stringify(hostFacts)).digest('hex').slice(0, 24)}`
  const installFacts = {
    v: 1,
    hostId,
    pluginRoot: pluginRootReal,
    pluginVersion,
    profileDir
  }
  const installId = `i${createHash('sha256').update(JSON.stringify(installFacts)).digest('hex').slice(0, 24)}`
  // The durable area is isolated by installation: another profile (or another installed version) has
  // its own directory, so an old or damaged record of one profile can never seal another profile.
  const storageDir = join(dshHomeReal, 'data', 'dsh-slice-pipeline', 'live-authority', installId)
  return { installation: { installId, hostId }, dshHome: dshHomeReal, storageDir }
}

/** Compare two project bindings of a consent record and the structured facts the person approved. */
function sameConsentBinding(project, facts) {
  if (!isPlainObject(project) || !isPlainObject(facts)) return false
  if (textOf(project.moduleName) !== textOf(facts.moduleName)) return false
  if (dirKeyOf(project.moduleDir) === '' || dirKeyOf(project.moduleDir) !== dirKeyOf(facts.moduleDir)) return false
  if (project.planGeneration !== facts.planGeneration) return false
  const left = isPlainObject(project.workspace) ? project.workspace : {}
  const right = isPlainObject(facts.workspace) ? facts.workspace : {}
  if (textOf(left.name) !== textOf(right.name) || textOf(left.vcs) !== textOf(right.vcs)
    || dirKeyOf(left.hostRoot) !== dirKeyOf(right.hostRoot)) return false
  const leftRoots = Array.isArray(project.roots) ? project.roots : []
  const rightRoots = Array.isArray(facts.roots) ? facts.roots : []
  if (leftRoots.length !== rightRoots.length || leftRoots.length === 0) return false
  for (let index = 0; index < leftRoots.length; index += 1) {
    const a = isPlainObject(leftRoots[index]) ? leftRoots[index] : {}
    const b = isPlainObject(rightRoots[index]) ? rightRoots[index] : {}
    if (textOf(a.name) !== textOf(b.name) || textOf(a.vcs) !== textOf(b.vcs)
      || dirKeyOf(a.root) === '' || dirKeyOf(a.root) !== dirKeyOf(b.root)) return false
  }
  return true
}

/** Whether a session id is a live ordinary session right now (synchronous host registry read). */
function liveOrdinarySync(ctx, sessionId) {
  const id = textOf(sessionId)
  if (id === '') return false
  const agents = serviceOf(ctx, 'agents')
  if (typeof agents?.get !== 'function') return false
  let live = null
  try { live = agents.get(id) } catch { live = null }
  if (!isPlainObject(live)) return false
  const origin = textOf(live.session?.header?.origin) || textOf(live.session?.origin)
    || textOf(live.header?.origin) || textOf(live.origin)
  return origin !== 'subagent'
}

function normalizeP4Facts(facts, installation) {
  if (!isPlainObject(facts)) return { ok: false, problem: 'P4 只读授权缺少结构化事实' }
  if (!sameInstallation(facts.installation, installation)) return { ok: false, problem: 'P4 只读授权的安装身份不一致' }
  if (textOf(facts.operation) !== 'read') return { ok: false, problem: '只读 P4 授权只覆盖 operation: read；写操作不授权' }
  if (textOf(facts.moduleName) === '') return { ok: false, problem: 'P4 只读授权缺少模块名' }
  if (dirKeyOf(facts.moduleDir) === '') return { ok: false, problem: 'P4 只读授权缺少绝对模块目录' }
  if (textOf(facts.workspaceName) === '') return { ok: false, problem: 'P4 只读授权缺少工作区名' }
  if (dirKeyOf(facts.root) === '') return { ok: false, problem: 'P4 只读授权缺少绝对工作区根' }
  const planGeneration = facts.planGeneration === undefined || facts.planGeneration === null
    ? 1
    : (Number.isSafeInteger(facts.planGeneration) && facts.planGeneration >= 1 ? facts.planGeneration : undefined)
  if (planGeneration === undefined) return { ok: false, problem: 'P4 只读授权的计划代次形状不对' }
  const p4 = isPlainObject(facts.p4) ? facts.p4 : null
  if (p4 === null || ['client', 'port', 'user', 'charset'].some((field) => textOf(p4[field]) === '')) {
    return { ok: false, problem: 'P4 只读授权缺少完整的 P4 客户端/端口/用户/字符集绑定' }
  }
  const cl = facts.cl === null || facts.cl === undefined
    ? null
    : (Number.isSafeInteger(facts.cl) && facts.cl > 0 ? facts.cl : undefined)
  if (cl === undefined) return { ok: false, problem: 'P4 只读授权的预登记 CL 形状不对' }
  if (textOf(facts.binary) === '' || !isAbsolutePath(textOf(facts.binary))) {
    return { ok: false, problem: 'P4 只读授权缺少专用的绝对 P4 可执行路径' }
  }
  const claimedSha256 = textOf(facts.binarySha256).toLowerCase()
  if (claimedSha256 !== '' && !SHA256_HEX.test(claimedSha256)) {
    return { ok: false, problem: 'P4 只读授权的专用 P4 客户端内容摘要形状不对（binarySha256）' }
  }
  if (!Array.isArray(facts.commands) || facts.commands.length === 0) {
    return { ok: false, problem: 'P4 只读授权必须列明至少一条只读命令' }
  }
  const commands = []
  for (const command of facts.commands) {
    if (typeof command !== 'string' || !P4_READ_ONLY_COMMANDS.includes(command)) {
      return { ok: false, problem: `P4 只读授权只允许只读命令（${P4_READ_ONLY_COMMANDS.join(' / ')}）；拒绝 ${String(command)}` }
    }
    if (!commands.includes(command)) commands.push(command)
  }
  return {
    ok: true,
    facts: {
      kind: 'p4-read-only-scope',
      installation: { ...installation },
      moduleName: textOf(facts.moduleName),
      moduleDir: textOf(facts.moduleDir),
      workspaceName: textOf(facts.workspaceName),
      root: textOf(facts.root),
      p4: {
        client: textOf(p4.client),
        port: textOf(p4.port),
        user: textOf(p4.user),
        charset: textOf(p4.charset)
      },
      cl,
      binary: textOf(facts.binary),
      binarySha256: claimedSha256,
      operation: 'read',
      planGeneration,
      commands
    }
  }
}

/**
 * Why one stored approval does not bind the current P4 facts and real binary identity, or '' when it
 * does. The persisted `binaryIdentity` must carry the actual file sha256: an older approval that only
 * recorded path/size/mtime, or one whose digest no longer matches the file (a same-time/same-size swap
 * after a restart), does not bind. `identity` is the already-measured actual file identity.
 */
function p4BindingProblemOf(record, facts, identity) {
  if (!isPlainObject(record) || !isPlainObject(facts)) return '批准记录不完整'
  if (!sameInstallation(record.installation, facts.installation)) return '批准记录的安装身份不一致'
  if (record.operation !== 'read' || record.personVerified !== true) return '批准记录不是本人核实的只读批准'
  if (textOf(record.moduleName) !== facts.moduleName) return '批准记录的模块名不一致'
  if (dirKeyOf(record.moduleDir) === '' || dirKeyOf(record.moduleDir) !== dirKeyOf(facts.moduleDir)) return '批准记录的模块目录不一致'
  if (textOf(record.workspaceName) !== facts.workspaceName) return '批准记录的工作区不一致'
  if (dirKeyOf(record.root) === '' || dirKeyOf(record.root) !== dirKeyOf(facts.root)) return '批准记录的工作区根不一致'
  if (record.planGeneration !== facts.planGeneration) return '批准记录的计划代次不一致'
  if (record.cl !== facts.cl) return '批准记录的预登记 CL 不一致'
  if (dirKeyOf(record.binary) === '' || dirKeyOf(record.binary) !== dirKeyOf(facts.binary)) return '批准记录的专用 P4 客户端路径不一致'
  const actual = isPlainObject(identity) ? identity : binaryIdentityOf(facts.binary)
  if (actual === null) return '专用 P4 客户端文件身份读不出来'
  const recordedIdentity = isPlainObject(record.binaryIdentity) ? record.binaryIdentity : null
  if (recordedIdentity === null) return '原批准缺少专用 P4 客户端文件身份（binaryIdentity）：旧批准失效'
  if (recordedIdentity.path !== actual.path || recordedIdentity.size !== actual.size
    || recordedIdentity.mtimeMs !== actual.mtimeMs) {
    return '专用 P4 客户端文件身份（路径/大小/修改时间）变化：原批准失效'
  }
  const recordedSha256 = textOf(recordedIdentity.sha256).toLowerCase()
  if (!SHA256_HEX.test(recordedSha256)) {
    return '原批准缺少专用 P4 客户端的实际内容摘要（binaryIdentity.sha256）：缺摘要的旧批准失效'
  }
  if (recordedSha256 !== actual.sha256) {
    return '专用 P4 客户端实际内容 sha256 和原批准不一致：同一时间/大小的置换不沿用旧批准'
  }
  const left = isPlainObject(record.p4) ? record.p4 : {}
  if (['client', 'port', 'user', 'charset'].some((field) => textOf(left[field]) !== textOf(facts.p4?.[field]))) {
    return '批准记录的 P4 身份锚点不一致'
  }
  const allowed = Array.isArray(record.allowedOperations) ? record.allowedOperations : []
  if (!facts.commands.every((command) => allowed.includes(command))) return '批准记录的允许只读命令不覆盖这次请求'
  return ''
}

/** Bounded-memory sha256 of one regular file (fixed 1 MiB read window). */
function sha256FileBoundedOf(absolute) {
  const hash = createHash('sha256')
  const fd = openSync(absolute, 'r')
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
    try { closeSync(fd) } catch { /* reported as an unreadable identity by the caller */ }
  }
  return hash.digest('hex')
}

/**
 * The real file identity of the dedicated P4 executable (path, size, mtime and content sha256), or
 * null when it is not a readable regular file or changed while being hashed. The path/size/mtime are
 * re-read after hashing so a changing file never gets a mixed identity.
 */
function binaryIdentityOf(binary) {
  const text = textOf(binary)
  if (text === '' || !isAbsolutePath(text)) return null
  try {
    const absolute = resolveAbsolute(text)
    const before = statSync(absolute)
    if (!before.isFile()) return null
    const sha256 = sha256FileBoundedOf(absolute)
    const after = statSync(absolute)
    if (after.size !== before.size || Math.round(after.mtimeMs) !== Math.round(before.mtimeMs)) return null
    return { path: pathKey(absolute), size: before.size, mtimeMs: Math.round(before.mtimeMs), sha256 }
  } catch {
    return null
  }
}

/** The root id that claims a read-only P4 verification, from the live agent or an explicit root id. */
function p4CallerRootOf(facts) {
  if (!isPlainObject(facts)) return ''
  return textOf(facts.rootId) || textOf(facts.agent?.id)
}

/**
 * Build the live authority of one context synchronously.
 * @param ctx - Cordis context of the running plugin
 * @param env - trusted in-process environment `{ pluginRoot?, dshHome?, now? }`
 * @returns `{ installation, storageDir, holdAuthority, personVerifier, p4Authorization, authorization, dispose }`
 */
export function createLiveAuthority(ctx, env = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') {
    throw new Error('没有宿主上下文（ctx.get）：不能建立本机受信权威')
  }
  const now = typeof env?.now === 'function' ? env.now : () => new Date().toISOString()
  const { installation, storageDir } = resolveHostIdentity(ctx, env)
  mkdirSync(storageDir, { recursive: true })
  const store = createDurableStore({ storageDir, installation, now })
  const holdAuthority = createHoldAuthority({ store, installation, now })
  const channel = createOwnerChannel({ ctx, now })
  const personVerifier = createPersonVerifier({ ctx, installation, channel, store, now })

  /**
   * Independently verify that one stored project-trial consent record was really approved by a person
   * through the host: owner-witnessed structured facts, the same installation, module directory, plan
   * generation, project binding, original revision and mode, an answering root that is still live, and
   * no revocation since. The current module revision may legitimately move on; the original approved
   * revision is compared, never the current one. A revoked evidence record stays `ok: false`; only
   * when that evidence exists, was approved, belongs to this installation and its complete facts and
   * every binding field still match the current module/record is the refusal additionally marked
   * `revoked: true` (so the host knows a fresh personal decision is required for re-enabling).
   * @param args - `{ installation, moduleDir, module, record, callerRootId? }`
   * @returns `{ ok: true }` or `{ ok: false, problem, revoked?: true }`; synchronous, read-only and never throws
   */
  function verifyConsent(args = {}) {
    try {
      if (!sameInstallation(args?.installation, installation)) {
        return { ok: false, problem: '项目试用授权的安装身份和本机受信权威不一致' }
      }
      const record = isPlainObject(args?.record) ? args.record : null
      if (record === null) return { ok: false, problem: '项目试用授权记录不完整' }
      const questionId = textOf(record?.hostCall?.questionId)
      const callId = textOf(record?.hostCall?.callId)
      if (questionId === '' || callId === '' || questionId !== callId) {
        return { ok: false, problem: '项目试用授权记录缺少可核对的宿主调用引用（callId / questionId）' }
      }
      const loaded = store.readStateSync()
      if (!loaded.ok) return { ok: false, problem: loaded.problem }
      const state = loaded.state
      const evidence = state.consentEvidence[questionId]
      if (!isPlainObject(evidence)) {
        return { ok: false, problem: '项目试用授权没有宿主独立确认记录（可能是伪造的启用状态或未经本人确认）' }
      }
      if (evidence.approved !== true) {
        return { ok: false, problem: '项目试用授权的本人确认记录已经撤销或未确认' }
      }
      // A revoked evidence record is only reported as such (and only then carries `revoked: true`)
      // after every binding check below proves it is this installation's genuine, still-matching
      // consent record for this very module/record. The ok stays false: a revoked consent never
      // authorizes anything; the marker only lets the host ask the person again for a new decision.
      const revokedAt = textOf(evidence.revokedAt)
      if (!sameInstallation(evidence.installation, installation)) {
        return { ok: false, problem: '项目试用授权的本人确认记录属于另一个安装' }
      }
      const facts = evidence.facts
      const factsProblem = consentFactsProblemOf(facts)
      if (factsProblem !== '') return { ok: false, problem: `${factsProblem}：不能独立核对项目授权` }
      if (textOf(evidence.questionId) !== questionId || textOf(evidence.callId) !== callId) {
        return { ok: false, problem: '项目试用授权记录和本人确认的题目引用对不上' }
      }
      const moduleDir = textOf(args?.moduleDir)
      if (moduleDir === '' || dirKeyOf(moduleDir) === '' || dirKeyOf(moduleDir) !== dirKeyOf(facts.moduleDir)) {
        return { ok: false, problem: '项目试用授权的模块目录和本人确认时不一致' }
      }
      const module = isPlainObject(args?.module) ? args.module : null
      if (module === null) return { ok: false, problem: '没有当前模块记录，不能核对项目试用授权' }
      if (textOf(module.module) !== textOf(facts.moduleName)) {
        return { ok: false, problem: '项目试用授权的模块名和本人确认时不一致' }
      }
      const generation = Number.isInteger(module.planGeneration) ? module.planGeneration : 1
      if (generation !== facts.planGeneration) {
        return { ok: false, problem: '项目试用授权的计划代次和本人确认时不一致' }
      }
      if (textOf(record.mode) !== textOf(facts.mode)) {
        return { ok: false, problem: '项目试用授权的启停方向和本人确认时不一致' }
      }
      if (record.approvedRevision !== facts.revision) {
        return { ok: false, problem: '项目试用授权的批准版本和本人确认的原始版本不一致' }
      }
      if (!sameConsentBinding(record.project, facts)) {
        return { ok: false, problem: '项目试用授权的项目绑定（模块、工作区或真实根）和本人确认时不一致' }
      }
      const approvingRoot = textOf(evidence.subject?.rootId)
      if (approvingRoot === '') return { ok: false, problem: '本人确认记录缺少原批准根身份' }
      if (revokedAt !== '') {
        return {
          ok: false,
          revoked: true,
          problem: '项目试用授权的本人确认记录已经被本人撤权（revokedAt 已记录）：原同意不再生效，需要重新向本人确认后才可重新启用'
        }
      }
      const callerRootId = textOf(args?.callerRootId)
      if (callerRootId !== '') {
        // Only the original approving root may still use this old consent. The paired execution root of
        // the removed dual-root model is not taken over, and a live root that never approved is refused.
        if (callerRootId !== approvingRoot) {
          return { ok: false, problem: '当前会话不是原批准根：旧配对执行根不再沿用这份项目试用授权' }
        }
        if (!liveOrdinarySync(ctx, approvingRoot)) {
          return { ok: false, problem: '原批准根会话已经不在线（或不再是普通根），不能沿用这份项目试用授权' }
        }
      } else if (!liveOrdinarySync(ctx, approvingRoot)) {
        // Diagnosis after a cold restart: only the original approving root, still live as an ordinary
        // root, can confirm this old consent; nothing is guessed from memory.
        return { ok: false, problem: '原批准根不在线：不能独立确认这份项目授权（旧配对执行根不接管）' }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, problem: `项目试用授权复核没有完成（${String(error?.message ?? error)}）` }
    }
  }
  holdAuthority.verifyConsent = verifyConsent
  holdAuthority.source = 'host'

  /**
   * Verify one persisted read-only P4 scope approval synchronously.
   * @param facts - `{ kind, installation, moduleName, moduleDir, workspaceName, root, p4, cl, binary, operation, commands }`
   * @returns `{ ok: true, approvalId, record }` or `{ ok: false, problem }`
   */
  function verifyP4(facts) {
    try {
      const normalized = normalizeP4Facts(facts, installation)
      if (!normalized.ok) return { ok: false, problem: normalized.problem }
      const loaded = store.readStateSync()
      if (!loaded.ok) return { ok: false, problem: loaded.problem }
      const actualIdentity = binaryIdentityOf(normalized.facts.binary)
      if (actualIdentity === null) {
        return { ok: false, problem: '专用 P4 可执行文件不存在、不是可读普通文件或正在变化：不能核对实际文件身份，不沿用旧批准' }
      }
      if (normalized.facts.binarySha256 !== '' && normalized.facts.binarySha256 !== actualIdentity.sha256) {
        return { ok: false, problem: 'P4 只读授权请求声明的 binarySha256 与实际专用 P4 客户端文件不一致：拒绝沿用旧批准' }
      }
      let binaryProblem = ''
      for (const record of Object.values(loaded.state.approvals)) {
        if (!isPlainObject(record) || textOf(record.revokedAt) !== '') continue
        const bindingProblem = p4BindingProblemOf(record, normalized.facts, actualIdentity)
        if (bindingProblem !== '') {
          if (/sha256|文件身份/.test(bindingProblem)) binaryProblem = bindingProblem
          continue
        }
        // Only the original approving root may use the read-only approval; a paired execution root of
        // the removed dual-root model or an unrelated live root is refused.
        const callerId = p4CallerRootOf(facts)
        if (callerId === '') {
          return { ok: false, problem: '缺少当前根身份（agent / rootId）：不能确认是原批准根' }
        }
        if (!liveOrdinarySync(ctx, callerId)) {
          return { ok: false, problem: '当前执行根不是活的普通根会话：不能使用这份只读 P4 授权' }
        }
        const approvingRoot = textOf(record.subject?.rootId)
        if (callerId !== approvingRoot) {
          return { ok: false, problem: '当前根不是原批准根：旧配对执行根不再沿用这份只读 P4 授权' }
        }
        return { ok: true, approvalId: textOf(record.approvalId), record: clone(record) }
      }
      return {
        ok: false,
        problem: binaryProblem !== ''
          ? binaryProblem
          : '没有覆盖这次 P4 目标与只读命令的本人批准记录（必须先由真实宿主向本人单独确认只读范围）'
      }
    } catch (error) {
      return { ok: false, problem: `P4 只读授权复核没有完成（${String(error?.message ?? error)}）` }
    }
  }

  /**
   * Ask the person for one read-only P4 scope approval through the native host question and the owner
   * witness route, then persist the approval bound to the exact target, binary, CL and read-only
   * command subset. Missing a live root, a witness, or the persisted record refuses; write operations
   * are refused before any question is asked.
   * @param facts - the same shape `verify` accepts, plus `agent` or `rootId` of the live ordinary root
   * @returns `Promise<{ ok, approvalId?, record?, problem? }>`
   */
  async function ensureP4(facts) {
    try {
      const existing = verifyP4(facts)
      if (existing.ok) return existing
      const normalized = normalizeP4Facts(facts, installation)
      if (!normalized.ok) return { ok: false, problem: normalized.problem }
      const approved = normalized.facts
      const claimedSha256 = approved.binarySha256
      const identity = binaryIdentityOf(approved.binary)
      if (identity === null) {
        return { ok: false, problem: '专用 P4 可执行文件不存在或不是可读文件：不能确认文件身份，不发起只读授权' }
      }
      if (claimedSha256 !== '' && claimedSha256 !== identity.sha256) {
        return { ok: false, problem: 'P4 只读授权请求声明的 binarySha256 与实际专用 P4 客户端文件不一致：不发起只读授权' }
      }
      const agents = serviceOf(ctx, 'agents')
      let agent = isPlainObject(facts?.agent) ? facts.agent : null
      if (agent === null && textOf(facts?.rootId) !== '' && typeof agents?.get === 'function') {
        try { agent = agents.get(textOf(facts.rootId)) ?? null } catch { agent = null }
      }
      if (agent === null) {
        return { ok: false, problem: 'P4 只读授权必须由当前活的普通根会话发起（缺 agent / rootId）：不发起确认' }
      }
      const live = await liveRootOf(ctx, agent)
      if (!live.ok) return { ok: false, problem: `${live.problem}：不发起 P4 只读授权` }
      const approve = '同意这个只读 P4 范围授权'
      const reject = '暂不授权这个只读 P4 范围'
      const question = {
        id: `p4-approval-${randomUUID()}`,
        header: '只读 P4 范围授权',
        question: '是否允许本机 DSH 在这个项目、这个工作区以只读方式运行专用 P4 命令（只限下面列出的目标、二进制与命令）？',
        detail: [
          `模块：${approved.moduleName}（${approved.moduleDir}）`,
          `工作区：${approved.workspaceName}`,
          `工作区真实根：${approved.root}`,
          `P4 目标：client ${approved.p4.client} / port ${approved.p4.port} / user ${approved.p4.user} / charset ${approved.p4.charset}`,
          `预登记 CL：${approved.cl === null ? '无' : approved.cl}`,
          `计划代次：${approved.planGeneration}`,
          `专用 P4 绝对路径：${approved.binary}`,
          `专用 P4 文件身份：${identity.size} 字节，修改时间 ${identity.mtimeMs}，sha256 ${identity.sha256}（路径、文件身份或内容摘要变化即失效）`,
          `允许的只读命令：${approved.commands.join('、')}`,
          '范围：只覆盖以上目标、二进制与只读命令（info / opened / change -o / client -o / print 的子集）；不授权写入、提交、回退或任何写操作；绑定本安装与本次范围，撤权后立即失效。'
        ].join('\n'),
        options: [
          { label: approve, description: '同意并记下这次只读 P4 范围授权；只允许列出的只读命令' },
          { label: reject, description: '不授权这次只读 P4 范围；不运行任何 P4 命令' }
        ],
        intent: { kind: 'approval', approve, reject }
      }
      const subject = { rootId: live.rootId, sessionId: live.rootId }
      let answer = null
      try {
        answer = await personVerifier.ask({
          agent: live.agent, signal: facts?.signal, question, kind: 'p4-read-only-scope', subject,
          moduleDir: approved.moduleDir, facts: approved
        })
      } catch (error) {
        return { ok: false, problem: `P4 只读授权没有拿到本人确认（${String(error?.message ?? error)}）` }
      }
      const verdict = consentAnswerOf(question, answer)
      if (!verdict.approved) return { ok: false, problem: `${verdict.problem}；不授权 P4 只读范围` }
      const witness = await personVerifier.verify({
        kind: 'p4-read-only-scope', subject, question, answer, installation, moduleDir: approved.moduleDir
      })
      if (witness.ok !== true) return { ok: false, problem: `${witness.reason}；不授权 P4 只读范围` }
      // The person answered while the file could have been swapped: re-measure the actual binary after
      // the wait. Nothing is persisted or granted when its path/size/mtime/sha256 moved from the shown
      // identity; the first command is only run after the port re-checks again.
      const identityAfterWait = binaryIdentityOf(approved.binary)
      if (identityAfterWait === null || identityAfterWait.path !== identity.path
        || identityAfterWait.size !== identity.size || identityAfterWait.mtimeMs !== identity.mtimeMs
        || identityAfterWait.sha256 !== identity.sha256) {
        return { ok: false, problem: '等待本人确认期间专用 P4 客户端的实际文件身份发生了变化（路径/大小/修改时间/sha256）：本次授权不落盘、不生效' }
      }
      const approvalId = `p4-${randomUUID()}`
      const at = nowIso(now)
      const record = {
        approvalId,
        kind: 'p4-read-only-scope',
        personVerified: true,
        installation: { ...installation },
        moduleName: approved.moduleName,
        moduleDir: approved.moduleDir,
        workspaceName: approved.workspaceName,
        root: approved.root,
        p4: { ...approved.p4 },
        cl: approved.cl,
        binary: approved.binary,
        binaryIdentity: { ...identity },
        binarySha256: identity.sha256,
        planGeneration: approved.planGeneration,
        allowedOperations: [...approved.commands],
        operation: 'read',
        subject: { ...subject },
        ownerPeerId: textOf(witness.evidence?.peerId),
        questionId: textOf(witness.evidence?.questionId),
        questionSha256: textOf(witness.evidence?.questionSha256),
        answerSha256: textOf(witness.evidence?.answerSha256),
        at,
        revokedAt: null
      }
      const written = await store.mutate((state) => {
        state.approvals[approvalId] = record
        return { ok: true }
      })
      if (written.ok !== true) {
        return { ok: false, problem: `本人已确认只读 P4 范围，但批准记录没有落盘（${written.problem}）：不授权` }
      }
      return { ok: true, approvalId, record: clone(record) }
    } catch (error) {
      return { ok: false, problem: `P4 只读授权没有完成（${String(error?.message ?? error)}）` }
    }
  }

  const p4Authorization = { verify: verifyP4, ensure: ensureP4, source: 'host' }

  let disposed = false
  return {
    installation,
    storageDir,
    holdAuthority,
    personVerifier,
    p4Authorization,
    authorization: p4Authorization,
    dispose() {
      if (disposed) return
      disposed = true
      channel.dispose()
    }
  }
}
