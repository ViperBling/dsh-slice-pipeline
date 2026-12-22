/**
 * Trusted execution-original records of the live installation.
 *
 * The plugin never runs an `external: true` verification command, so it can never produce that
 * command's original itself. This module is the live host's in-process receipt and read-back port for
 * those originals:
 *
 * - **receipt** (`liveRunRegistrarOf(ctx)`) is handed out only to code that holds the very Cordis
 *   context this live assembly was built on. A trusted, independent external runner submits one
 *   completed run through that capability; no tool parameter, HTTP route, caller-supplied boolean,
 *   directory or unauthenticated JSON can reach it. The binding (installation, absolute module
 *   directory, plan generation, Slice, candidate, snapshot, policy, verification/environment digests,
 *   check number, run identity and command kind/name) is checked against the real module state and
 *   the frozen policy; only an `external: true` command of the current frozen snapshot is accepted.
 *   The submitted original bytes are written into a host-protected, installation-partitioned
 *   directory under `env.storageDir` and never replace an existing file.
 * - **read-back** (`deliveryOriginalEvidence`) answers the existing `consumeOriginalEvidence` seam. It
 *   looks the registration up from disk on every call (nothing lives only in process memory), verifies
 *   the stored record with the same binding rules the delivery contract uses, and re-reads every
 *   original from the protected partition to check its complete bytes and SHA-256 before answering
 *   `recorded`. A missing original answers `none` with the precise missing source; a damaged, swapped
 *   or redirected one answers `unknown`, which the caller records as a refusal and never as a pass.
 *   A failed run is returned as recorded (the caller records it as failed, never as a pass).
 * - **local check evidence** is kept in a separate, independent archive class (`local-check`):
 *   completed plugin-run local commands are archived by an in-process observer on `run-command.js`
 *   with their log bytes and facts, bound to the module directory, Slice, check number and run mark.
 *   This archive is never read by `deliveryOriginalEvidence`, so a local check can never answer an
 *   `external: true` requirement; the two classes never mix.
 *
 * Storage is sharded by the exact binding key (`external/<bindingKey>/<registrationId>/`), so a
 * read-back touches only the one binding directory instead of walking the history of every project,
 * and a synchronous diagnostics call reads one bounded summary file instead of traversing the store.
 * Every file read is bounded: JSON reads are capped at 1 MiB, streamed originals/logs use a 64 KiB
 * read buffer (well under the 1 MiB design limit) and reject anything above their explicit size cap;
 * only ordinary files are accepted, never a link.
 *
 * The local archive observer is process-global in `run-command.js`, so it never trusts the log path
 * alone: it first requires a complete `holdAuthority.currentSync({ installation, all: true })` answer
 * of this installation and an active `start-confirmation` covering the same module directory, plan
 * generation and Slice, then reads a bounded module record and requires the V2 protocol. An
 * unreadable authority record, a legacy/unauthorized module or a log over the cap is skipped without
 * reading the module or archiving anything; nothing from another installation or context can land in
 * this installation's partition.
 *
 * When the real authority did not supply an installation identity or a storage directory under the
 * host home, `createLiveRunRecords` refuses to build and no seam is installed (the composition then
 * reports the missing `deliveryOriginalEvidence` port); it never installs a seam that always fails.
 *
 * @module dsh-slice-pipeline/slice-module/live-run-records
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants as fsConstants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync
} from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { isInside, isSafeRelative, pathKey, resolveAbsolute, toSlash } from './fs-utils.js'
import { bindProblemOf } from './delivery-evidence-v2.js'
import { observeRunCommands } from './run-command.js'

const PREFIX = 'slice_module：'
/** Schema of one registration manifest and of the bounded diagnostics summary. */
const RECORDS_SCHEMA = 1
/** Directory under the authority storage directory that holds every run-record archive. */
const RECORDS_DIR = 'run-records'
/** The only class `deliveryOriginalEvidence` ever reads: trusted external originals. */
const EXTERNAL_DIR = 'external'
/** The independent archive of plugin-run local check commands; never read as external evidence. */
const LOCAL_DIR = 'local-check'
/** O(1) run-id marker directory, so a reused run identity is caught without walking history. */
const EXTERNAL_RUNS_DIR = 'external-runs'
/** Name of one registration manifest inside its own directory. */
const RECORD_FILE = 'record.json'
/** Subdirectory of one registration that holds the verified original bytes. */
const ORIGINALS_DIR = 'originals'
/** One bounded diagnostics counter file; never a proof, only a cheap count. */
const SUMMARY_FILE = 'summary.json'
/** The only source a trusted external original may carry. */
const SOURCE_TRUSTED_EXTERNAL = 'trusted-external'
/** The opaque installation identity format shared with the live authority. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CLOCK_UNITS = ['ms', 'us', 'ns', 's']
/** Slice states in which one original may still be received (same range the delivery contract uses). */
const OPEN_STATUSES = ['checked', 'reviewing', 'verifying', 'reviewed']
/** Slice states in which a local check command is no longer an authorized V2 check of this installation. */
const TERMINAL_STATUSES = ['abandoned', 'reverted', 'delivered', 'accepted', 'submitted', 'finished']

/**
 * Explicit read/write bounds of this port. The stream buffer stays well under the design limit of
 * 1 MiB; a JSON document is never read above 1 MiB; one original/log above its cap is refused or
 * skipped instead of being loaded or copied without bound.
 */
export const RUN_RECORD_LIMITS = Object.freeze({
  designStreamBufferLimitBytes: 1024 * 1024,
  streamBufferBytes: 64 * 1024,
  maxModuleJsonBytes: 1024 * 1024,
  maxManifestBytes: 1024 * 1024,
  maxExternalOriginalBytes: 16 * 1024 * 1024,
  maxExternalTotalBytes: 32 * 1024 * 1024,
  maxLocalLogBytes: 16 * 1024 * 1024
})

/** The live assembly of one context: the registrar capability and its installation facts. */
const LIVE_RECORDS = new WeakMap()
/** In-process write queue per storage directory, so one installation's receipts never race. */
const WRITE_QUEUES = new Map()

function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Full SHA-256 of one buffer, lowercase hex. */
function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function installationOf(value) {
  if (!isPlainObject(value)) return null
  const installId = textOf(value.installId)
  const hostId = textOf(value.hostId)
  return OPAQUE_ID.test(installId) && OPAQUE_ID.test(hostId) ? { installId, hostId } : null
}

function sameInstallation(left, right) {
  const a = installationOf(left)
  const b = installationOf(right)
  return a !== null && b !== null && a.installId === b.installId && a.hostId === b.hostId
}

/** lstat that answers null for a missing or unreadable path instead of throwing. */
function safeLstatSync(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/** realpath when the path exists, otherwise its resolved spelling. */
function realOrSelf(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Resolve a value that must be an absolute path, or return '' when it is not one. */
function absoluteDirOf(value) {
  const text = textOf(value)
  if (text === '' || !isAbsolutePath(text)) return ''
  return resolveAbsolute(text)
}

/** Serialize writes per storage directory inside this process. */
function serializeWrite(key, task) {
  const previous = WRITE_QUEUES.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(() => {}, () => {})
  WRITE_QUEUES.set(key, settled)
  settled.then(() => {
    if (WRITE_QUEUES.get(key) === settled) WRITE_QUEUES.delete(key)
  })
  return run
}

/**
 * The shard key of one exact external binding. It covers the installation, the module directory key,
 * plan generation, Slice, frozen candidate/snapshot/policy, both input digests, check number and
 * command kind/name, so a read-back only touches the directory of the binding it asks for.
 * @param binding - `{ installation, moduleDir, planGeneration, sliceId, candidateId, snapshotId, policyId,
 *   verificationDigest, environmentDigest, check, kind, name }`
 * @returns the lowercase hex binding key
 */
function bindingKeyOf(binding) {
  const moduleDir = textOf(binding?.moduleDir)
  return createHash('sha256').update(JSON.stringify([
    textOf(binding?.installation?.installId),
    textOf(binding?.installation?.hostId),
    moduleDir === '' ? '' : pathKey(moduleDir),
    binding?.planGeneration ?? null,
    textOf(binding?.sliceId),
    textOf(binding?.candidateId),
    textOf(binding?.snapshotId),
    textOf(binding?.policyId),
    textOf(binding?.verificationDigest),
    textOf(binding?.environmentDigest),
    binding?.check ?? null,
    textOf(binding?.kind),
    textOf(binding?.name)
  ])).digest('hex')
}

/** The shard key of one run identity, used for the O(1) run-id marker. */
function runKeyOf(runId) {
  return createHash('sha256').update(`run\u0000${textOf(runId)}`).digest('hex')
}

/**
 * Read one bounded JSON file without following links.
 * @param file - absolute file path
 * @param maxBytes - hard size limit
 * @param label - Chinese label for the problem sentence
 * @returns `{ ok, value, missing? }` or `{ ok: false, problem, missing? }`
 */
function readBoundedJsonSync(file, maxBytes, label) {
  const info = safeLstatSync(file)
  if (info === null) return { ok: false, missing: true, problem: `${label}读不到：${file}` }
  if (info.isSymbolicLink()) return { ok: false, problem: `${label}是一个链接，不收：${file}` }
  if (!info.isFile()) return { ok: false, problem: `${label}不是普通文件：${file}` }
  if (info.size > maxBytes) {
    return { ok: false, problem: `${label}超过读取上限（${info.size} > ${maxBytes} 字节）` }
  }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, problem: `${label}读不出来（${String(error?.message ?? error)}）` }
  }
  let value = null
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, problem: `${label}不是合法 JSON：${file}` }
  }
  return { ok: true, value }
}

/**
 * Read one bounded module record without following a link. Unreadable, linked or oversized module
 * records are refused instead of being loaded; this is what keeps the local observer from touching
 * unrelated legacy or oversized projects.
 * @param moduleDir - absolute module directory
 * @returns `{ ok: true, module }` or `{ ok: false, problem }`
 */
function readModuleDocument(moduleDir) {
  const file = join(moduleDir, 'module.json')
  const info = safeLstatSync(file)
  if (info === null) return { ok: false, problem: `读不到模块状态（${file} 不存在或读不到）` }
  if (info.isSymbolicLink()) return { ok: false, problem: `模块记录是一个链接，不收：${file}` }
  if (!info.isFile()) return { ok: false, problem: `模块记录不是普通文件：${file}` }
  if (info.size > RUN_RECORD_LIMITS.maxModuleJsonBytes) {
    return {
      ok: false,
      problem: `模块记录超过核对上限（${info.size} > ${RUN_RECORD_LIMITS.maxModuleJsonBytes} 字节）：不能确认它是否受控`
    }
  }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, problem: `读不到模块状态（${String(error?.message ?? error)}）` }
  }
  let module = null
  try {
    module = JSON.parse(text)
  } catch {
    return { ok: false, problem: `模块记录不是合法 JSON：${file}` }
  }
  if (!isPlainObject(module)) return { ok: false, problem: `模块记录不是对象：${file}` }
  return { ok: true, module }
}

/**
 * The binding-relevant state of one module read from disk.
 * @param moduleDirValue - absolute module directory
 * @param sliceId - Slice id
 * @returns `{ ok, problem? }` or the normalized binding facts
 */
async function readBindingState(moduleDirValue, sliceId) {
  const moduleDir = absoluteDirOf(moduleDirValue)
  if (moduleDir === '') return { ok: false, problem: `登记的模块目录必须是绝对路径：${textOf(moduleDirValue) || '（没写）'}` }
  const moduleRead = readModuleDocument(moduleDir)
  if (!moduleRead.ok) return { ok: false, problem: moduleRead.problem }
  const module = moduleRead.module
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const wanted = textOf(sliceId)
  const slice = slices.find((item) => isPlainObject(item) && textOf(item.id) === wanted) ?? null
  if (slice === null) return { ok: false, problem: `模块里没有 ${wanted || '（没写）'} 这个 Slice` }
  const delivery = isPlainObject(slice.deliveryV2) ? slice.deliveryV2 : null
  const protocol = delivery !== null && delivery.schema === 1
  const rawCandidate = isPlainObject(delivery?.candidate) ? delivery.candidate : null
  const candidate = rawCandidate !== null
    && textOf(rawCandidate.candidateId) !== ''
    && textOf(rawCandidate.snapshotId) !== ''
    && textOf(rawCandidate.policyId) !== ''
    ? rawCandidate : null
  const policy = isPlainObject(delivery?.policy) ? delivery.policy : null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 && isPlainObject(checks[checks.length - 1]) ? checks[checks.length - 1] : null
  return {
    ok: true,
    moduleDir,
    module,
    slice,
    delivery,
    protocol,
    candidate,
    policy,
    lastCheck,
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    status: String(slice.status ?? '')
  }
}

/** The frozen policy command of one `external: true` item, or null. */
function externalCommandOf(policy, kind, name) {
  const commands = Array.isArray(policy?.commands) ? policy.commands : []
  return commands.find((entry) => isPlainObject(entry)
    && textOf(entry.kind) === textOf(kind)
    && (textOf(entry.rawName) || textOf(entry.name)) === textOf(name)
    && isPlainObject(entry.definition)
    && entry.definition.external === true) ?? null
}

/**
 * Validate and normalize the originals a trusted runner hands over in process.
 * Only bytes are accepted (never a path to read from): the stored digest is computed from them, and
 * the per-original / total byte caps keep the in-process hand-over and archive bounded.
 * @param list - `[{ role, relative, content, sha256?, bytes? }]`
 * @returns `{ ok, files, problem? }`; `files` carry the verified `buffer`
 */
function normalizeOriginals(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, problem: '没有交来任何原件（originals 为空）' }
  }
  const files = []
  const seen = new Set()
  let totalBytes = 0
  for (const item of list) {
    if (!isPlainObject(item)) return { ok: false, problem: '原件登记里有一项不是对象' }
    const role = textOf(item.role)
    if (role === '') return { ok: false, problem: '原件登记缺角色（role）' }
    const relative = toSlash(textOf(item.relative))
    if (relative === '' || !isSafeRelative(relative)) {
      return { ok: false, problem: `原件的相对路径不安全：${relative || '（没写）'}` }
    }
    const key = process.platform === 'win32' ? relative.toLowerCase() : relative
    if (seen.has(key)) return { ok: false, problem: `原件相对路径重复：${relative}` }
    seen.add(key)
    const raw = item.content
    let buffer = null
    if (Buffer.isBuffer(raw)) buffer = raw
    else if (raw instanceof Uint8Array) buffer = Buffer.from(raw)
    else if (typeof raw === 'string') buffer = Buffer.from(raw, 'utf8')
    else return { ok: false, problem: `原件 ${relative} 没有交来完整字节（content 必须是 Buffer / Uint8Array / string）` }
    if (buffer.length > RUN_RECORD_LIMITS.maxExternalOriginalBytes) {
      return {
        ok: false,
        problem: `原件 ${relative} 超过单个原件上限（${buffer.length} > ${RUN_RECORD_LIMITS.maxExternalOriginalBytes} 字节）：不收`
      }
    }
    totalBytes += buffer.length
    if (totalBytes > RUN_RECORD_LIMITS.maxExternalTotalBytes) {
      return {
        ok: false,
        problem: `这次交来的原件总长度超过上限（${totalBytes} > ${RUN_RECORD_LIMITS.maxExternalTotalBytes} 字节）：不收`
      }
    }
    const actual = sha256Of(buffer)
    const declared = textOf(item.sha256).toLowerCase()
    if (declared !== '' && declared !== actual) {
      return { ok: false, problem: `原件 ${relative} 的字节和登记的 sha256 对不上（登记 ${declared}，实际 ${actual}）` }
    }
    if (item.bytes !== undefined && item.bytes !== null
      && (!Number.isInteger(item.bytes) || item.bytes !== buffer.length)) {
      return { ok: false, problem: `原件 ${relative} 的长度和登记的对不上（登记 ${JSON.stringify(item.bytes)}，实际 ${buffer.length}）` }
    }
    files.push({ role, relative, sha256: actual, bytes: buffer.length, buffer })
  }
  return { ok: true, files }
}

/** Normalize one submitted artifact list; invalid lengths are refused instead of dropped. */
function normalizeArtifacts(value) {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, problem: '没有登记这次执行的产物（artifacts）' }
  const artifacts = []
  for (const artifact of value) {
    if (!isPlainObject(artifact)) return { ok: false, problem: '产物登记里有一项不是对象' }
    const bytes = artifact.bytes
    if (bytes !== undefined && bytes !== null && (!Number.isInteger(bytes) || bytes < 0)) {
      return { ok: false, problem: '产物登记的长度不是非负整数' }
    }
    artifacts.push({
      role: textOf(artifact.role),
      sha256: textOf(artifact.sha256).toLowerCase(),
      ...(Number.isInteger(bytes) ? { bytes } : {})
    })
  }
  return { ok: true, artifacts }
}

/**
 * Validate one submission from a trusted in-process external runner against the real module state.
 * @param input - flat submission (see module JSDoc / report)
 * @param installation - the trusted installation identity of this live assembly
 * @returns `{ ok, record, files, problem? }`
 */
async function validateExternalSubmission(input, installation) {
  if (!isPlainObject(input)) return { ok: false, problem: '受信运行登记不是一个对象' }
  if (input.installation !== undefined && input.installation !== null
    && !sameInstallation(input.installation, installation)) {
    return { ok: false, problem: '登记的安装身份和本机受信安装不一致：不能把别的安装的原始件记到这里' }
  }
  const sliceId = textOf(input.sliceId)
  if (sliceId === '') return { ok: false, problem: '登记没有写片（sliceId）' }
  const state = await readBindingState(input.moduleDir, sliceId)
  if (!state.ok) return state
  if (!state.protocol) return { ok: false, problem: `${sliceId} 没有运行交付协议，不收受控实跑原件` }
  if (!OPEN_STATUSES.includes(state.status)) {
    return {
      ok: false,
      problem: `${sliceId} 现在不是可收原件的状态（当前 ${state.status || '没写'}）：只收检查之后、报告之前的同轮原件`
    }
  }
  if (state.planGeneration !== input.planGeneration) {
    return {
      ok: false,
      problem: `这份运行记录是按计划代次 ${JSON.stringify(input.planGeneration ?? null)} 登记的，现在是 ${state.planGeneration}`
    }
  }
  if (state.candidate === null) return { ok: false, problem: `${sliceId} 当前候选还没有冻结，没有可绑定的版本` }
  if (state.policy === null) return { ok: false, problem: `${sliceId} 的开工政策读不出来，不能绑定这次实跑` }
  if (state.lastCheck === null) return { ok: false, problem: `${sliceId} 还没有检查记录，没有可绑定的这一轮` }
  if (!Number.isInteger(state.lastCheck.n) || state.lastCheck.n < 1) {
    return { ok: false, problem: `${sliceId} 最后一条检查记录没有有效编号，不能绑定这一轮` }
  }
  if (state.lastCheck.passed !== true || state.lastCheck.skipped === true || state.lastCheck.unbased === true) {
    return { ok: false, problem: `${sliceId} 最后一次检查没有通过或不是完整机器检查：没有已冻结快照可绑` }
  }
  if (textOf(state.lastCheck.commit) === '' || textOf(state.lastCheck.commit) !== textOf(state.candidate.snapshotId)) {
    return { ok: false, problem: `${sliceId} 最后一次检查的快照和冻结候选的快照对不上，不能把原件绑到这一轮` }
  }
  const candidate = state.candidate
  if (textOf(input.candidateId) !== textOf(candidate.candidateId)) {
    return { ok: false, problem: '错版：登记的候选不是当前冻结候选' }
  }
  if (textOf(input.snapshotId) !== textOf(candidate.snapshotId)) {
    return { ok: false, problem: '错版：登记的快照不是当前冻结快照' }
  }
  if (textOf(input.policyId) !== textOf(candidate.policyId)) {
    return { ok: false, problem: '错版：登记的开工政策不是当前冻结政策' }
  }
  if (textOf(input.verificationDigest) !== textOf(candidate.verificationDigest)) {
    return { ok: false, problem: '验证输入摘要和当前候选对不上' }
  }
  if (textOf(input.environmentDigest) !== textOf(candidate.environmentDigest)) {
    return { ok: false, problem: '环境摘要和当前候选对不上' }
  }
  const check = state.lastCheck.n
  if (input.check !== check) {
    return {
      ok: false,
      problem: `这份运行记录是第 ${JSON.stringify(input.check ?? null)} 次检查的，不是当前这一轮（第 ${check} 次）`
    }
  }
  const kind = textOf(input.kind)
  const name = textOf(input.name)
  if ((kind !== 'build' && kind !== 'test') || name === '') {
    return { ok: false, problem: '登记的 kind/name 不是一条外部验证命令' }
  }
  if (input.requirement !== undefined && textOf(input.requirement) !== `external:${kind}:${name}`) {
    return { ok: false, problem: '登记的需求类别和 kind/name 对不上' }
  }
  if (externalCommandOf(state.policy, kind, name) === null) {
    return {
      ok: false,
      problem: `「${name}」不是冻结政策里 external:true 的命令：插件本地 check 不在这里收，也不接受用本地证据代替外部原件`
    }
  }
  if (textOf(input.source) !== SOURCE_TRUSTED_EXTERNAL) {
    return {
      ok: false,
      problem: `受信运行登记只收独立受信外部运行者送交的原件（source 必须是 ${SOURCE_TRUSTED_EXTERNAL}，`
        + `不是「${textOf(input.source) || '没写'}」）；插件本地 check 和用户转交不能代替`
    }
  }
  const normalizedOriginals = normalizeOriginals(input.originals)
  if (!normalizedOriginals.ok) return normalizedOriginals
  const normalizedArtifacts = normalizeArtifacts(input.artifacts)
  if (!normalizedArtifacts.ok) return normalizedArtifacts
  const startedAt = textOf(input.startedAt)
  const finishedAt = textOf(input.finishedAt)
  if (startedAt === '' || finishedAt === ''
    || !Number.isFinite(Date.parse(startedAt)) || !Number.isFinite(Date.parse(finishedAt))) {
    return { ok: false, problem: '这次执行的起止时刻不是可读的时间' }
  }
  if (Date.parse(finishedAt) < Date.parse(startedAt)) {
    return { ok: false, problem: '这次执行的结束时刻早于开始时刻' }
  }
  const command = isPlainObject(input.command) ? input.command : null
  const record = {
    runId: textOf(input.runId),
    attemptId: textOf(input.attemptId) === '' ? null : textOf(input.attemptId),
    source: SOURCE_TRUSTED_EXTERNAL,
    project: state.moduleDir,
    planGeneration: state.planGeneration,
    sliceId,
    candidateId: textOf(candidate.candidateId),
    snapshotId: textOf(candidate.snapshotId),
    policyId: textOf(candidate.policyId),
    check,
    verificationDigest: textOf(candidate.verificationDigest),
    environmentDigest: textOf(candidate.environmentDigest),
    runner: isPlainObject(input.runner)
      ? { name: textOf(input.runner.name), kind: textOf(input.runner.kind) }
      : null,
    command: command === null ? null : {
      kind: textOf(command.kind),
      name: textOf(command.name),
      argv: Array.isArray(command.argv) ? command.argv.map((item) => String(item)) : null,
      cwd: textOf(command.cwd)
    },
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    cancelled: input.cancelled,
    clock: isPlainObject(input.clock)
      ? { id: textOf(input.clock.id), unit: textOf(input.clock.unit), monotonic: input.clock.monotonic === true }
      : null,
    startedAt,
    finishedAt,
    durationMs: input.durationMs,
    artifacts: normalizedArtifacts.artifacts,
    writeFrozen: input.writeFrozen === true,
    independentRunner: input.independentRunner === true
  }
  // The delivery contract's own binding rules stay the single judge, so a stored record can never be
  // one `consumeOriginalEvidence` would refuse later.
  const bindProblem = bindProblemOf({
    record: { ...record, originals: { registrationId: 'pending', root: '', files: normalizedOriginals.files } },
    moduleDir: state.moduleDir,
    sliceId,
    planGeneration: state.planGeneration,
    candidate,
    policyId: textOf(candidate.policyId),
    check,
    kind,
    name
  })
  if (bindProblem !== '') return { ok: false, problem: bindProblem }
  if (!Array.isArray(record.artifacts) || record.artifacts.length === 0) {
    return { ok: false, problem: '没有登记这次执行的产物（artifacts）' }
  }
  return { ok: true, record, files: normalizedOriginals.files, state }
}

/** The fields that decide whether two submissions are the same execution fact. */
function comparableRecord(record) {
  return {
    runId: textOf(record?.runId),
    attemptId: textOf(record?.attemptId) === '' ? null : textOf(record?.attemptId),
    source: textOf(record?.source),
    project: textOf(record?.project),
    planGeneration: record?.planGeneration ?? null,
    sliceId: textOf(record?.sliceId),
    candidateId: textOf(record?.candidateId),
    snapshotId: textOf(record?.snapshotId),
    policyId: textOf(record?.policyId),
    check: record?.check ?? null,
    verificationDigest: textOf(record?.verificationDigest),
    environmentDigest: textOf(record?.environmentDigest),
    runner: isPlainObject(record?.runner)
      ? { name: textOf(record.runner.name), kind: textOf(record.runner.kind) }
      : null,
    command: isPlainObject(record?.command) ? {
      kind: textOf(record.command.kind),
      name: textOf(record.command.name),
      argv: Array.isArray(record.command.argv) ? record.command.argv.map((item) => String(item)) : null,
      cwd: textOf(record.command.cwd)
    } : null,
    exitCode: record?.exitCode ?? null,
    timedOut: record?.timedOut === true,
    cancelled: record?.cancelled === true,
    clock: isPlainObject(record?.clock) ? {
      id: textOf(record.clock.id),
      unit: textOf(record.clock.unit),
      monotonic: record.clock.monotonic === true
    } : null,
    startedAt: textOf(record?.startedAt),
    finishedAt: textOf(record?.finishedAt),
    durationMs: record?.durationMs ?? null,
    artifacts: Array.isArray(record?.artifacts) ? record.artifacts.map((artifact) => ({
      role: textOf(artifact?.role),
      sha256: textOf(artifact?.sha256).toLowerCase(),
      ...(Number.isInteger(artifact?.bytes) ? { bytes: artifact.bytes } : {})
    })) : [],
    writeFrozen: record?.writeFrozen === true,
    independentRunner: record?.independentRunner === true
  }
}

function sameOriginalList(left, right) {
  const normalize = (files) => (Array.isArray(files) ? files : []).map((file) => ({
    role: textOf(file?.role),
    relative: toSlash(textOf(file?.relative)),
    sha256: textOf(file?.sha256).toLowerCase(),
    bytes: Number.isInteger(file?.bytes) ? file.bytes : null
  }))
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right))
}

/** Whether one stored record describes exactly the submitted execution facts and originals. */
function sameSubmission(existing, record, files) {
  if (JSON.stringify(comparableRecord(existing)) !== JSON.stringify(comparableRecord(record))) return false
  return sameOriginalList(existing?.originals?.files, files)
}

/**
 * Open one file read-only without following a link and prove it is an ordinary file.
 * @param path - absolute path
 * @param label - Chinese label for problems
 * @returns `{ ok, handle, stat }` or `{ ok: false, problem }`
 */
async function openRegularNoFollow(path, label) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  let handle = null
  try {
    handle = await open(path, flags)
  } catch (error) {
    return { ok: false, problem: `${label}打不开（${String(error?.code ?? error?.message ?? error)}）` }
  }
  let info = null
  try {
    info = await handle.stat()
  } catch (error) {
    await handle.close().catch(() => {})
    return { ok: false, problem: `${label}读不到状态（${String(error?.code ?? error?.message ?? error)}）` }
  }
  if (!info.isFile()) {
    await handle.close().catch(() => {})
    return { ok: false, problem: `${label}不是普通文件` }
  }
  return { ok: true, handle, stat: info }
}

/**
 * Stream-hash one ordinary file with a fixed buffer no larger than the design limit.
 * @param path - absolute path
 * @param maxBytes - explicit upper bound; a larger file is refused without being read into memory
 * @param label - Chinese label for problems
 * @returns `{ ok, sha256, bytes, tooLarge? }` or `{ ok: false, problem, tooLarge? }`
 */
async function hashRegularFileBounded(path, maxBytes, label) {
  const opened = await openRegularNoFollow(path, label)
  if (!opened.ok) return opened
  const handle = opened.handle
  try {
    if (opened.stat.size > maxBytes) {
      return { ok: false, problem: `${label}超过上限（${opened.stat.size} > ${maxBytes} 字节）`, tooLarge: true }
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(RUN_RECORD_LIMITS.streamBufferBytes)
    let total = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        return { ok: false, problem: `${label}超过上限（> ${maxBytes} 字节）`, tooLarge: true }
      }
      hash.update(buffer.subarray(0, bytesRead))
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: total }
  } catch (error) {
    return { ok: false, problem: `${label}读取失败（${String(error?.message ?? error)}）` }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Stream-copy one ordinary file to a new exclusive target with a fixed buffer, hashing the copied
 * bytes. A source above the cap, a link or a non-regular file leaves no target behind.
 * @param sourcePath - absolute source path
 * @param targetPath - absolute new target path (must not exist)
 * @param maxBytes - explicit upper bound
 * @param label - Chinese label for problems
 * @returns `{ ok, sha256, bytes, tooLarge? }` or `{ ok: false, problem, tooLarge? }`
 */
async function streamCopyBounded(sourcePath, targetPath, maxBytes, label) {
  const opened = await openRegularNoFollow(sourcePath, label)
  if (!opened.ok) return opened
  const source = opened.handle
  let target = null
  try {
    if (opened.stat.size > maxBytes) {
      return { ok: false, problem: `${label}超过上限（${opened.stat.size} > ${maxBytes} 字节）`, tooLarge: true }
    }
    try {
      target = await open(targetPath, 'wx')
    } catch (error) {
      return { ok: false, problem: `${label}的归档目标建不出来（${String(error?.code ?? error?.message ?? error)}）` }
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(RUN_RECORD_LIMITS.streamBufferBytes)
    let total = 0
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        await target.close().catch(() => {})
        target = null
        await rm(targetPath, { force: true }).catch(() => {})
        return { ok: false, problem: `${label}超过上限（> ${maxBytes} 字节）`, tooLarge: true }
      }
      hash.update(buffer.subarray(0, bytesRead))
      let written = 0
      while (written < bytesRead) {
        const result = await target.write(buffer, written, bytesRead - written, null)
        if (!Number.isInteger(result.bytesWritten) || result.bytesWritten <= 0) {
          throw new Error('归档写入没有进展')
        }
        written += result.bytesWritten
      }
    }
    await target.sync().catch(() => {})
    await target.close().catch(() => {})
    target = null
    return { ok: true, sha256: hash.digest('hex'), bytes: total }
  } catch (error) {
    return { ok: false, problem: `${label}复制失败（${String(error?.message ?? error)}）` }
  } finally {
    await source.close().catch(() => {})
    if (target !== null) await target.close().catch(() => {})
  }
}

/** Write one already-verified buffer to a brand-new exclusive target in bounded chunks. */
function writeBufferExclusiveChunked(targetPath, buffer) {
  const fd = openSync(targetPath, 'wx')
  try {
    let offset = 0
    while (offset < buffer.length) {
      const size = Math.min(RUN_RECORD_LIMITS.streamBufferBytes, buffer.length - offset)
      const written = writeSync(fd, buffer, offset, size)
      if (!Number.isInteger(written) || written <= 0) throw new Error('原件写入没有进展')
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Create the live run-records assembly of one installation.
 *
 * Synchronous by contract. Nothing is read from the repository at load time and no timer or watcher
 * is installed; the only observer registered is the in-process local-command archive of
 * `run-command.js`, removed again by `dispose()`.
 * @param ctx - the real Cordis context of this plugin (the capability reference for registration)
 * @param env - `{ installation, storageDir, dshHome?, holdAuthority? }` supplied by the live authority
 * @returns `{ deliveryOriginalEvidence, diagnostics, dispose }`
 */
export function createLiveRunRecords(ctx, env = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    fail('受信运行记录需要真实的宿主上下文（ctx）；缺它不接线')
  }
  const installation = installationOf(env?.installation)
  if (installation === null) {
    fail('受信运行记录需要真实安装身份（installation.installId / hostId）；缺它不接线，也不返回恒失败的假接缝')
  }
  const rawStorage = textOf(env?.storageDir)
  if (rawStorage === '' || !isAbsolutePath(rawStorage)) {
    fail('受信运行记录需要宿主安装分区里的绝对存储目录（storageDir）；缺它不接线，也不返回恒失败的假接缝')
  }
  const storageDir = resolveAbsolute(rawStorage)
  const dshHome = absoluteDirOf(env?.dshHome)
  if (dshHome !== '') {
    const homeReal = realOrSelf(dshHome)
    const partition = join(homeReal, 'data', 'dsh-slice-pipeline')
    if (!isInside(realOrSelf(storageDir), partition)) {
      fail(`受信运行记录只写宿主安装分区（${partition} 之下），不收别的目录：${storageDir}`)
    }
  }
  const recordsRoot = join(storageDir, RECORDS_DIR)
  const externalRoot = join(recordsRoot, EXTERNAL_DIR)
  const localRoot = join(recordsRoot, LOCAL_DIR)
  const runsRoot = join(recordsRoot, EXTERNAL_RUNS_DIR)
  const summaryPath = join(recordsRoot, SUMMARY_FILE)
  try {
    mkdirSync(recordsRoot, { recursive: true, mode: 0o700 })
  } catch (error) {
    fail(`受信运行记录存储目录建不出来（${String(error?.message ?? error)}）：不接线`)
  }
  for (const [path, label] of [[storageDir, '存储目录'], [recordsRoot, '记录根目录']]) {
    const info = safeLstatSync(path)
    if (info === null) fail(`受信运行记录${label}读不到：${path}`)
    if (info.isSymbolicLink()) fail(`受信运行记录${label}是一个链接，不收：${path}`)
    if (!info.isDirectory()) fail(`受信运行记录${label}不是目录：${path}`)
  }

  const state = { disposed: false }
  const localState = {
    archived: 0,
    lastProblem: '',
    summaryProblem: '',
    skipped: {
      notLocal: 0, unauthorized: 0, holdUnknown: 0, unreadable: 0, notV2: 0, tooLarge: 0, duplicate: 0
    }
  }

  /** Why the protected root cannot be used right now, or ''. */
  function protectedRootProblem() {
    for (const [path, label] of [[storageDir, '存储目录'], [recordsRoot, '记录根目录']]) {
      const info = safeLstatSync(path)
      if (info === null) return `受信运行记录${label}读不到：${path}`
      if (info.isSymbolicLink()) return `受信运行记录${label}是一个链接，不收：${path}`
      if (!info.isDirectory()) return `受信运行记录${label}不是目录：${path}`
    }
    return ''
  }

  /** Create one class directory under the protected records root and refuse a link or a file. */
  function ensureClassDir(root, label) {
    const problem = protectedRootProblem()
    if (problem !== '') throw new Error(problem)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const info = safeLstatSync(root)
    if (info === null || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`${label}不是一个可用的普通目录：${root}`)
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * Bounded diagnostics summary: one small file, never a walk over historical projects.
   * ---------------------------------------------------------------------------------------------- */

  function emptySummary() {
    return {
      schema: RECORDS_SCHEMA,
      installation: { ...installation },
      external: { total: 0, kinds: { build: 0, test: 0 } },
      localCheck: { total: 0 },
      updatedAt: ''
    }
  }

  function validSummaryOf(value) {
    if (!isPlainObject(value) || value.schema !== RECORDS_SCHEMA) return null
    if (!sameInstallation(value.installation, installation)) return null
    const external = isPlainObject(value.external) ? value.external : null
    const local = isPlainObject(value.localCheck) ? value.localCheck : null
    if (external === null || local === null) return null
    if (!Number.isSafeInteger(external.total) || external.total < 0) return null
    if (!Number.isSafeInteger(local.total) || local.total < 0) return null
    const kinds = isPlainObject(external.kinds) ? external.kinds : null
    if (kinds === null || !Number.isSafeInteger(kinds.build) || kinds.build < 0
      || !Number.isSafeInteger(kinds.test) || kinds.test < 0) return null
    return {
      schema: RECORDS_SCHEMA,
      installation: { ...installation },
      external: { total: external.total, kinds: { build: kinds.build, test: kinds.test } },
      localCheck: { total: local.total },
      updatedAt: textOf(value.updatedAt)
    }
  }

  function readSummarySync() {
    const read = readBoundedJsonSync(summaryPath, RUN_RECORD_LIMITS.maxManifestBytes, '归档摘要')
    if (read.missing) return { ok: false, problem: '归档摘要不存在：计数状态未知' }
    if (!read.ok) return { ok: false, problem: read.problem }
    const summary = validSummaryOf(read.value)
    if (summary === null) return { ok: false, problem: '归档摘要损坏或属于另一个安装：计数状态未知' }
    return { ok: true, summary }
  }

  function writeSummarySync(summary) {
    const temp = join(recordsRoot, `${SUMMARY_FILE}.${process.pid}.${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, JSON.stringify(summary))
      renameSync(temp, summaryPath)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch { /* the temp file may not exist */ }
      throw error
    }
  }

  /** Initialize the empty summary on a fresh installation; never overwrite a damaged one. */
  function initSummarySync() {
    const read = readSummarySync()
    if (read.ok) return
    if (safeLstatSync(summaryPath) === null) {
      try {
        writeSummarySync(emptySummary())
      } catch (error) {
        localState.summaryProblem = `归档摘要没有初始化（${String(error?.message ?? error)}）`
      }
    } else {
      localState.summaryProblem = read.problem
    }
  }

  /** Add one published registration to the bounded summary; a damaged summary stays unknown. */
  function bumpSummarySync({ externalKind = '', local = 0 } = {}) {
    const read = readSummarySync()
    if (!read.ok) {
      localState.summaryProblem = read.problem
      return
    }
    const next = read.summary
    if (externalKind === 'build' || externalKind === 'test') {
      next.external.total += 1
      next.external.kinds[externalKind] += 1
    }
    if (local > 0) next.localCheck.total += local
    next.updatedAt = new Date().toISOString()
    try {
      writeSummarySync(next)
      localState.summaryProblem = ''
    } catch (error) {
      localState.summaryProblem = `归档摘要没有写成（${String(error?.message ?? error)}）`
    }
  }

  initSummarySync()

  /* ------------------------------------------------------------------------------------------------
   * Trusted external originals: binding-sharded manifests and streamed read-back.
   * ---------------------------------------------------------------------------------------------- */

  /** Validate the shape of one stored external manifest inside its binding shard. */
  function validateExternalManifest(manifest, bindingKey, registrationId) {
    if (!isPlainObject(manifest)) return { ok: false, problem: `受信运行记录不是对象（${registrationId}）` }
    if (manifest.schema !== RECORDS_SCHEMA) return { ok: false, problem: `受信运行记录版本不明（${registrationId}）：状态未知` }
    if (manifest.class !== EXTERNAL_DIR) return { ok: false, problem: `受信运行记录类别不明（${registrationId}）：状态未知` }
    if (textOf(manifest.bindingKey) !== bindingKey) {
      return { ok: false, problem: `受信运行记录的绑定分片对不上（${registrationId}）：状态未知` }
    }
    if (textOf(manifest.registrationId) !== registrationId) {
      return { ok: false, problem: `受信运行记录身份和目录对不上（${registrationId}）：状态未知` }
    }
    if (!sameInstallation(manifest.installation, installation)) {
      return { ok: false, problem: `受信运行记录属于另一个安装（${registrationId}），不能读取：状态未知` }
    }
    const record = manifest.record
    if (!isPlainObject(record)) return { ok: false, problem: `受信运行记录缺少 record（${registrationId}）：状态未知` }
    const expectedKey = bindingKeyOf({
      installation: manifest.installation,
      moduleDir: record.project,
      planGeneration: record.planGeneration,
      sliceId: record.sliceId,
      candidateId: record.candidateId,
      snapshotId: record.snapshotId,
      policyId: record.policyId,
      verificationDigest: record.verificationDigest,
      environmentDigest: record.environmentDigest,
      check: record.check,
      kind: record.command?.kind,
      name: record.command?.name
    })
    if (expectedKey !== bindingKey) {
      return { ok: false, problem: `受信运行记录的内容和所在绑定分片对不上（${registrationId}）：状态未知` }
    }
    const originals = isPlainObject(record.originals) ? record.originals : null
    if (originals === null) return { ok: false, problem: `受信运行记录缺少原件清单（${registrationId}）：状态未知` }
    if (textOf(originals.registrationId) !== registrationId) {
      return { ok: false, problem: `受信运行记录的原件登记身份和目录对不上（${registrationId}）：状态未知` }
    }
    const expectedRoot = join(externalRoot, bindingKey, registrationId, ORIGINALS_DIR)
    if (textOf(originals.root) === '' || pathKey(originals.root) !== pathKey(expectedRoot)) {
      return {
        ok: false,
        problem: `受信运行记录的原始件根不在本安装受保护分区的这份登记下（${registrationId}）：${textOf(originals.root) || '（没写）'}`
      }
    }
    if (!Array.isArray(originals.files) || originals.files.length === 0) {
      return { ok: false, problem: `受信运行记录没有原件清单（${registrationId}）：状态未知` }
    }
    for (const file of originals.files) {
      const rel = textOf(file?.relative)
      if (rel === '' || !isSafeRelative(rel) || textOf(file?.role) === ''
        || !SHA256_HEX.test(textOf(file?.sha256).toLowerCase())
        || !Number.isInteger(file?.bytes) || file.bytes < 0
        || file.bytes > RUN_RECORD_LIMITS.maxExternalOriginalBytes) {
        return { ok: false, problem: `受信运行记录的原件登记不完整或超过上限（${registrationId}）：状态未知` }
      }
    }
    return { ok: true, record }
  }

  /** Read one already-published registration of one binding shard, bounded and link-free. */
  function loadRegistrationSync(bindingKey, registrationId) {
    if (!SAFE_NAME.test(registrationId)) return { ok: false, problem: `登记身份不是安全的名字：${registrationId}` }
    const dir = join(externalRoot, bindingKey, registrationId)
    const info = safeLstatSync(dir)
    if (info === null) return { ok: false, missing: true, problem: `登记目录读不到：${registrationId}` }
    if (info.isSymbolicLink() || !info.isDirectory()) return { ok: false, problem: `登记目录不是普通目录：${registrationId}` }
    const read = readBoundedJsonSync(join(dir, RECORD_FILE), RUN_RECORD_LIMITS.maxManifestBytes, '受信运行记录')
    if (read.missing) return { ok: false, missing: true, problem: `登记记录不存在：${registrationId}` }
    if (!read.ok) return { ok: false, problem: read.problem }
    const checked = validateExternalManifest(read.value, bindingKey, registrationId)
    if (!checked.ok) return checked
    return { ok: true, bindingKey, registrationId, dir, manifest: read.value, record: checked.record }
  }

  /**
   * Read the registrations of one exact binding shard only. The directory layout keeps this O(the
   * registrations of this binding), never a walk over every project or historical registration.
   */
  function readExternalManifestsForBindingSync(bindingKey) {
    const shard = join(externalRoot, bindingKey)
    const shardInfo = safeLstatSync(shard)
    if (shardInfo === null) return { ok: true, entries: [] }
    if (shardInfo.isSymbolicLink() || !shardInfo.isDirectory()) {
      return { ok: false, problem: `受信运行记录的绑定分片不是普通目录：${shard}` }
    }
    let dirents = []
    try {
      dirents = readdirSync(shard, { withFileTypes: true })
    } catch (error) {
      return { ok: false, problem: `读不到受信运行记录分片（${String(error?.message ?? error)}）：状态未知` }
    }
    const entries = []
    for (const dirent of dirents) {
      const registrationId = dirent.name
      if (registrationId.startsWith('.')) continue
      if (!SAFE_NAME.test(registrationId)) {
        return { ok: false, problem: `受信运行记录分片里混进了不安全的名字（${registrationId}）：状态未知` }
      }
      const dir = join(shard, registrationId)
      const info = safeLstatSync(dir)
      if (info === null) return { ok: false, problem: `受信运行记录目录项读不到（${registrationId}）：状态未知` }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return { ok: false, problem: `受信运行记录里混进了不是目录的项（${registrationId}）：状态未知` }
      }
      const read = readBoundedJsonSync(join(dir, RECORD_FILE), RUN_RECORD_LIMITS.maxManifestBytes, '受信运行记录')
      if (read.missing) continue // an unpublished / crashed registration is never read as real
      if (!read.ok) return { ok: false, problem: `${read.problem}（${registrationId}）` }
      const checked = validateExternalManifest(read.value, bindingKey, registrationId)
      if (!checked.ok) return { ok: false, problem: checked.problem }
      entries.push({ bindingKey, registrationId, dir, manifest: read.value, record: checked.record })
    }
    return { ok: true, entries }
  }

  /** Whether one stored record carries the exact binding the current query asks for. */
  function recordMatchesBinding(record, wanted) {
    const project = textOf(record?.project)
    return project !== ''
      && pathKey(project) === wanted.moduleKey
      && record?.planGeneration === wanted.planGeneration
      && textOf(record?.sliceId) === wanted.sliceId
      && textOf(record?.candidateId) === wanted.candidateId
      && textOf(record?.snapshotId) === wanted.snapshotId
      && textOf(record?.policyId) === wanted.policyId
      && textOf(record?.verificationDigest) === wanted.verificationDigest
      && textOf(record?.environmentDigest) === wanted.environmentDigest
      && record?.check === wanted.check
      && textOf(record?.command?.kind) === wanted.kind
      && textOf(record?.command?.name) === wanted.name
  }

  /**
   * Re-read and verify every original of one stored registration from the protected partition by
   * streaming: no whole-file buffer, only ordinary files without links, explicit size cap.
   */
  async function verifyStoredOriginals(entry) {
    const originals = isPlainObject(entry.record?.originals) ? entry.record.originals : null
    if (originals === null || !Array.isArray(originals.files) || originals.files.length === 0) {
      return { ok: false, problem: '登记的受信运行记录没有原件清单（originals.files），不能读回' }
    }
    const expectedRoot = join(externalRoot, entry.bindingKey, entry.registrationId, ORIGINALS_DIR)
    if (pathKey(textOf(originals.root)) !== pathKey(expectedRoot)) {
      return { ok: false, problem: `登记的原始件根不在本安装受保护分区的这份登记下：${textOf(originals.root) || '（没写）'}` }
    }
    const rootInfo = safeLstatSync(expectedRoot)
    if (rootInfo === null) return { ok: false, problem: `登记的原始件根读不到：${expectedRoot}` }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { ok: false, problem: `登记的原始件根不是受保护分区里的普通目录：${expectedRoot}` }
    }
    let realRoot = ''
    try {
      realRoot = realpathSync(expectedRoot)
    } catch {
      return { ok: false, problem: `登记的原始件根真实路径读不出来：${expectedRoot}` }
    }
    if (!isInside(realRoot, realOrSelf(externalRoot))) {
      return { ok: false, problem: '登记的原始件根指向受保护分区之外' }
    }
    const files = []
    for (const item of originals.files) {
      const rel = toSlash(textOf(item?.relative))
      if (rel === '' || !isSafeRelative(rel)) {
        return { ok: false, problem: `原件相对路径不安全：${rel || '（没写）'}` }
      }
      const target = join(realRoot, ...rel.split('/'))
      const info = safeLstatSync(target)
      if (info === null) return { ok: false, problem: `原件读不到（可能被换走或删了）：${rel}` }
      if (info.isSymbolicLink()) return { ok: false, problem: `原件是一个链接，不收：${rel}` }
      if (!info.isFile()) return { ok: false, problem: `原件不是普通文件：${rel}` }
      let realTarget = ''
      try {
        realTarget = realpathSync(target)
      } catch {
        return { ok: false, problem: `原件真实路径读不出来：${rel}` }
      }
      if (!isInside(realTarget, realRoot)) return { ok: false, problem: `原件逃出了登记根：${rel}` }
      const hashed = await hashRegularFileBounded(
        realTarget, RUN_RECORD_LIMITS.maxExternalOriginalBytes, `原件 ${rel}`
      )
      if (!hashed.ok) return { ok: false, problem: hashed.problem }
      const declared = textOf(item?.sha256).toLowerCase()
      if (!SHA256_HEX.test(declared) || declared !== hashed.sha256) {
        return { ok: false, problem: `原件换件或损坏：${rel}（登记 ${declared || '没写'}，实际 ${hashed.sha256}）` }
      }
      if (!Number.isInteger(item?.bytes) || item.bytes !== hashed.bytes) {
        return {
          ok: false,
          problem: `原件长度和登记的对不上：${rel}（登记 ${JSON.stringify(item?.bytes ?? null)}，实际 ${hashed.bytes}）`
        }
      }
      files.push({ role: textOf(item?.role), relative: rel, sha256: hashed.sha256, bytes: hashed.bytes })
    }
    return { ok: true, files }
  }

  /** One `none` answer: no original exists for this binding, with the exact missing sources. */
  function noneAnswer({ requirement, kind, name, check, reason }) {
    return {
      state: 'none',
      requirement,
      kind,
      name,
      check,
      reason,
      missing: [
        {
          id: 'trusted-external-runner',
          category: `external:${kind}`,
          reason: '没有独立的受信外部运行者送交这一项的外部原件（external:true 不由插件执行）'
        },
        {
          id: 'originals',
          category: requirement,
          reason: '没有可读回的原件（完整 bytes / sha256）'
        }
      ],
      unverified: [{ kind, name, requirement, reason: '来源缺失，未验' }]
    }
  }

  /**
   * Read back the trusted original of one external verification command.
   * The current module state is re-read from disk and must agree with the requested binding; a stale
   * request or a moved round is answered `unknown` and never with a record of another round.
   */
  async function queryOriginalEvidence(request) {
    if (state.disposed) return { state: 'unknown', reason: '受信运行记录端口已经卸载，不能查询原件' }
    if (!isPlainObject(request)) return { state: 'unknown', reason: '受信运行记录查询没有收到可读的请求' }
    const kind = textOf(request.kind)
    const name = textOf(request.name)
    const requirement = textOf(request.requirement) || `external:${kind}:${name}`
    const check = request.check
    const sliceId = textOf(request.sliceId)
    const moduleDirText = textOf(request.moduleDir)
    if (moduleDirText === '' || !isAbsolutePath(moduleDirText)) {
      return { state: 'unknown', reason: '查询没有给出模块的绝对目录' }
    }
    if (sliceId === '' || (kind !== 'build' && kind !== 'test') || name === ''
      || !Number.isInteger(request.planGeneration) || !Number.isInteger(check)) {
      return { state: 'unknown', reason: '查询缺少完整的绑定信息（模块、片、代次、检查号或命令）' }
    }
    if (requirement !== `external:${kind}:${name}`) {
      return { state: 'unknown', reason: '查询的需求类别和命令 kind/name 对不上' }
    }
    const rootProblem = protectedRootProblem()
    if (rootProblem !== '') return { state: 'unknown', reason: rootProblem }
    const read = await readBindingState(moduleDirText, sliceId)
    if (!read.ok) return { state: 'unknown', reason: read.problem }
    if (!read.protocol || read.candidate === null || read.policy === null || read.lastCheck === null) {
      return noneAnswer({
        requirement, kind, name, check,
        reason: `当前模块没有冻结候选、开工政策或检查记录，没有可绑定的受信外部原件（${name} 未验）`
      })
    }
    const candidate = read.candidate
    const mismatches = []
    if (read.planGeneration !== request.planGeneration) mismatches.push('计划代次')
    if (textOf(request.candidateId) !== textOf(candidate.candidateId)) mismatches.push('候选')
    if (textOf(request.snapshotId) !== textOf(candidate.snapshotId)) mismatches.push('快照')
    if (textOf(request.policyId) !== textOf(candidate.policyId)) mismatches.push('开工政策')
    if (read.lastCheck.n !== check) mismatches.push('检查号')
    if (mismatches.length > 0) {
      return {
        state: 'unknown',
        reason: `查询的绑定和模块当前状态对不上（${mismatches.join('、')}）：只能按当前轮查询，不能拿旧版或别的检查顶替`
      }
    }
    if (externalCommandOf(read.policy, kind, name) === null) {
      return noneAnswer({
        requirement, kind, name, check,
        reason: `「${name}」不是冻结政策里 external:true 的命令：本地 check 证据和别的证据都不能代替外部原件（未验）`
      })
    }
    const bindingKey = bindingKeyOf({
      installation,
      moduleDir: read.moduleDir,
      planGeneration: read.planGeneration,
      sliceId,
      candidateId: textOf(candidate.candidateId),
      snapshotId: textOf(candidate.snapshotId),
      policyId: textOf(candidate.policyId),
      verificationDigest: textOf(candidate.verificationDigest),
      environmentDigest: textOf(candidate.environmentDigest),
      check,
      kind,
      name
    })
    const listed = readExternalManifestsForBindingSync(bindingKey)
    if (!listed.ok) return { state: 'unknown', reason: listed.problem }
    const wanted = {
      moduleKey: pathKey(read.moduleDir),
      planGeneration: read.planGeneration,
      sliceId,
      candidateId: textOf(candidate.candidateId),
      snapshotId: textOf(candidate.snapshotId),
      policyId: textOf(candidate.policyId),
      verificationDigest: textOf(candidate.verificationDigest),
      environmentDigest: textOf(candidate.environmentDigest),
      check,
      kind,
      name
    }
    const matches = listed.entries.filter(({ record }) => recordMatchesBinding(record, wanted))
    if (matches.length === 0) {
      return noneAnswer({
        requirement, kind, name, check,
        reason: `安装分区里没有这一轮、这一候选和「${name}」的受信外部运行原件：`
          + '没有受信外部运行者送交，按来源缺失处理，不能算通过；本地 check 证据和用户转交不能代替'
      })
    }
    // A real failed run of this candidate stays the result: a later passing registration of the very same
    // binding must never hide it. Only when nothing failed does the newest registration win; equal
    // timestamps fall back to the registration id deterministically.
    const failed = matches.filter(({ record }) => (
      record?.cancelled === true || record?.timedOut === true
      || (Number.isInteger(record?.exitCode) && record.exitCode !== 0)
    ))
    const pool = failed.length > 0 ? failed : matches
    pool.sort((left, right) => {
      const lt = Date.parse(left.manifest.registeredAt ?? '') || 0
      const rt = Date.parse(right.manifest.registeredAt ?? '') || 0
      if (lt !== rt) return lt - rt
      return String(left.registrationId).localeCompare(String(right.registrationId))
    })
    const latest = pool[pool.length - 1]
    const bindProblem = bindProblemOf({
      record: latest.record,
      moduleDir: read.moduleDir,
      sliceId,
      planGeneration: read.planGeneration,
      candidate,
      policyId: textOf(candidate.policyId),
      check,
      kind,
      name
    })
    if (bindProblem !== '') {
      return { state: 'unknown', reason: `已登记的受信运行记录没有通过当前绑定核对：${bindProblem}` }
    }
    if (textOf(latest.record.source) !== SOURCE_TRUSTED_EXTERNAL) {
      return { state: 'unknown', reason: '已登记的记录来源不是独立受信外部运行者，不能当作外部原件' }
    }
    if (latest.record.writeFrozen !== true || latest.record.independentRunner !== true) {
      return { state: 'unknown', reason: '已登记的记录没有可核的冻结快照或独立运行者，不能算通过' }
    }
    const verified = await verifyStoredOriginals(latest)
    if (!verified.ok) return { state: 'unknown', reason: verified.problem }
    return { state: 'recorded', record: latest.record, registrationId: latest.registrationId }
  }

  /** Read one O(1) run-id marker: `{ ok, missing?, marker? }` or `{ ok:false, problem }`. */
  function readRunMarkerSync(runId) {
    const read = readBoundedJsonSync(
      join(runsRoot, `${runKeyOf(runId)}.json`), RUN_RECORD_LIMITS.maxManifestBytes, '运行身份索引'
    )
    if (read.missing) return { ok: true, missing: true, marker: null }
    if (!read.ok) return { ok: false, problem: read.problem }
    const marker = read.value
    if (!isPlainObject(marker) || textOf(marker.runId) !== textOf(runId)
      || !SHA256_HEX.test(textOf(marker.bindingKey)) || !SAFE_NAME.test(textOf(marker.registrationId))) {
      return { ok: false, problem: '运行身份索引损坏：状态未知，不登记' }
    }
    return { ok: true, missing: false, marker }
  }

  /**
   * Receive one completed trusted-external run through the in-process capability.
   * Idempotent for a replay of the very same execution facts; a changed replay is refused.
   */
  async function submitExternal(input) {
    const checked = await validateExternalSubmission(input, installation)
    if (!checked.ok) return { ok: false, problem: checked.problem }
    const record = checked.record
    const kind = textOf(record.command?.kind)
    const name = textOf(record.command?.name)
    const bindingKey = bindingKeyOf({
      installation,
      moduleDir: record.project,
      planGeneration: record.planGeneration,
      sliceId: record.sliceId,
      candidateId: record.candidateId,
      snapshotId: record.snapshotId,
      policyId: record.policyId,
      verificationDigest: record.verificationDigest,
      environmentDigest: record.environmentDigest,
      check: record.check,
      kind,
      name
    })
    // O(1) run-id marker first: one run identity may never be reused for another binding or with
    // different execution facts. No history walk is needed to answer this.
    const markerRead = readRunMarkerSync(record.runId)
    if (!markerRead.ok) return { ok: false, problem: markerRead.problem }
    if (markerRead.missing !== true) {
      if (markerRead.marker.bindingKey !== bindingKey) {
        return {
          ok: false,
          problem: `同一个运行身份 ${record.runId} 已经登记在别的候选、检查或命令绑定上：不能重复使用`
        }
      }
      const existing = loadRegistrationSync(bindingKey, markerRead.marker.registrationId)
      if (!existing.ok) {
        return { ok: false, problem: `同一个运行身份的已登记记录读不回来（${existing.problem}）：状态未知，不重写` }
      }
      if (sameSubmission(existing.record, record, checked.files)) {
        return { ok: true, idempotent: true, registrationId: existing.registrationId, record: existing.record }
      }
      return {
        ok: false,
        problem: `同一个运行身份 ${record.runId} 这次交来的执行事实和已经登记的不一样`
          + '（命令、退出状态、时钟、运行者、产物、绑定或原件任一项变了都不能当成重发）；已登记的原件保持不变'
      }
    }
    // A marker can be absent after a crash; the binding shard is the only history consulted.
    const shardRead = readExternalManifestsForBindingSync(bindingKey)
    if (!shardRead.ok) return { ok: false, problem: shardRead.problem }
    for (const entry of shardRead.entries) {
      if (textOf(entry.record?.runId) !== record.runId) continue
      if (sameSubmission(entry.record, record, checked.files)) {
        return { ok: true, idempotent: true, registrationId: entry.registrationId, record: entry.record }
      }
      return {
        ok: false,
        problem: `同一个运行身份 ${record.runId} 这次交来的执行事实和已经登记的不一样`
          + '（命令、退出状态、时钟、运行者、产物、绑定或原件任一项变了都不能当成重发）；已登记的原件保持不变'
      }
    }
    const registrationId = randomUUID()
    const shard = join(externalRoot, bindingKey)
    const dir = join(shard, registrationId)
    const originalsDir = join(dir, ORIGINALS_DIR)
    let markerTemp = ''
    let markerPath = ''
    try {
      ensureClassDir(externalRoot, '受信外部原件归档根')
      ensureClassDir(shard, '受信外部原件绑定分片')
      mkdirSync(dir)
      mkdirSync(originalsDir)
      for (const file of checked.files) {
        const target = join(originalsDir, ...file.relative.split('/'))
        mkdirSync(dirname(target), { recursive: true })
        writeBufferExclusiveChunked(target, file.buffer)
      }
      const storedRecord = {
        ...record,
        originals: {
          registrationId,
          root: originalsDir,
          files: checked.files.map((file) => ({
            role: file.role, relative: file.relative, sha256: file.sha256, bytes: file.bytes
          }))
        }
      }
      const manifest = {
        schema: RECORDS_SCHEMA,
        class: EXTERNAL_DIR,
        bindingKey,
        installation: { ...installation },
        registrationId,
        registeredAt: new Date().toISOString(),
        record: storedRecord
      }
      const recordTemp = join(dir, `${RECORD_FILE}.${process.pid}.${randomUUID()}.tmp`)
      writeFileSync(recordTemp, JSON.stringify(manifest))
      ensureClassDir(runsRoot, '运行身份索引根')
      markerPath = join(runsRoot, `${runKeyOf(record.runId)}.json`)
      markerTemp = `${markerPath}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(markerTemp, JSON.stringify({
        schema: RECORDS_SCHEMA,
        installation: { ...installation },
        runId: record.runId,
        bindingKey,
        registrationId
      }))
      renameSync(recordTemp, join(dir, RECORD_FILE))
      renameSync(markerTemp, markerPath)
      markerTemp = ''
      bumpSummarySync({ externalKind: kind })
      return { ok: true, idempotent: false, registrationId, record: storedRecord }
    } catch (error) {
      try { if (markerTemp !== '') rmSync(markerTemp, { force: true }) } catch { /* best effort */ }
      try { if (markerPath !== '') rmSync(markerPath, { force: true }) } catch { /* best effort */ }
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
      return { ok: false, problem: `受信运行登记写入失败（${String(error?.message ?? error)}）；这次没有登记` }
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * Local check evidence: installation-authorized V2 modules only, streamed and capped.
   * ---------------------------------------------------------------------------------------------- */

  /**
   * Read the currently active start confirmations of this installation through the trusted durable
   * record port. Only a complete `{ ok:true, all:true, complete:true, held:[...], executors }` answer is
   * usable; the port returns only active single-root holds that carry a `native-executor` binding, and
   * `executors` is keyed by hold id. A missing port, an async answer, a damaged record or an
   * incomplete list is unknown and archives nothing.
   * @returns `{ known, held, executors, problem? }`
   */
  function readHeldStartConfirmationsSync() {
    const port = env?.holdAuthority
    if (!isPlainObject(port) || typeof port.currentSync !== 'function') {
      return { known: false, held: [], executors: null, problem: '没有接入受信持久记录端口（holdAuthority.currentSync）：本地 check 证据不归档' }
    }
    let answer = null
    try {
      answer = port.currentSync({ installation: { ...installation }, all: true })
    } catch (error) {
      return { known: false, held: [], executors: null, problem: `holdAuthority.currentSync(all) 调用失败：${String(error?.message ?? error)}` }
    }
    if (answer !== null && typeof answer?.then === 'function') {
      return { known: false, held: [], executors: null, problem: 'holdAuthority.currentSync(all) 返回了异步结果：按未授权不归档' }
    }
    if (!isPlainObject(answer) || answer.ok !== true || answer.all !== true
      || answer.complete !== true || !Array.isArray(answer.held)) {
      return {
        known: false,
        held: [],
        executors: null,
        problem: `holdAuthority.currentSync(all) 没有给出完整的当前持有列表：${textOf(answer?.problem) || '状态未知'}；不归档`
      }
    }
    return {
      known: true,
      held: answer.held,
      executors: isPlainObject(answer.executors) ? answer.executors : null
    }
  }

  /** Whether one held record authorizes a start confirmation covering this module/plan/Slice. */
  function heldStartCovers(record, executors, moduleKey, sliceId) {
    if (!isPlainObject(record)) return false
    if (textOf(record.kind) !== 'start-confirmation') return false
    if (textOf(record.state) !== 'active') return false
    if (textOf(record.revokedAt) !== '') return false
    // Only a current single-root native binding (approving root + named executor Lead) authorizes the
    // archive. An old dual-root hold without that binding is history only and never archives evidence.
    const executor = isPlainObject(executors) ? executors[textOf(record.id)] : null
    if (textOf(executor?.executorId) === '' || textOf(executor?.rootId) === '') return false
    if (textOf(record.moduleDir) === '' || pathKey(record.moduleDir) !== moduleKey) return false
    if (!isPlainObject(record.scope)) return false
    if (textOf(record.scope.moduleRef) === '' || pathKey(record.scope.moduleRef) !== moduleKey) return false
    if (!Number.isInteger(record.scope.planGeneration) || record.scope.planGeneration < 1) return false
    const heldSlice = textOf(record.sliceId)
    if (heldSlice !== '' && heldSlice !== sliceId) return false
    return true
  }

  /** Derive the local binding from the log path the plugin itself chose for one check command. */
  function localBindingOfResult(result) {
    const logPathText = textOf(result?.logPath)
    if (logPathText === '') return null
    const logPath = resolveAbsolute(logPathText)
    const verifyDir = dirname(logPath)
    if (basename(verifyDir) !== 'verify') return null
    const sliceDir = dirname(verifyDir)
    const moduleDir = dirname(sliceDir)
    const sliceId = basename(sliceDir)
    const match = /-i(\d+)-c(\d+)-([A-Za-z0-9][A-Za-z0-9._-]*)\.log$/.exec(basename(logPath))
    if (match === null) return null
    return {
      logPath,
      moduleDir,
      sliceId,
      index: Number(match[1]),
      check: Number(match[2]),
      runMark: match[3]
    }
  }

  /**
   * Archive one already-finished plugin local check command independently of external originals.
   *
   * This is the only writer of the `local-check` class and never touches the external class. It runs
   * for commands of this installation's active held V2 modules only; anything it cannot verify
   * (missing/unreadable hold authority, legacy module, oversized log, link) is skipped and counted,
   * never archived or reported as success.
   */
  async function archiveLocalCommand(result) {
    if (state.disposed) return
    try {
      const derived = localBindingOfResult(result)
      if (derived === null) {
        localState.skipped.notLocal += 1
        return
      }
      const hold = readHeldStartConfirmationsSync()
      if (!hold.known) {
        localState.skipped.holdUnknown += 1
        return
      }
      const moduleKey = pathKey(derived.moduleDir)
      const heldCandidates = hold.held.filter((record) => heldStartCovers(record, hold.executors, moduleKey, derived.sliceId))
      if (heldCandidates.length === 0) {
        localState.skipped.unauthorized += 1
        return
      }
      const read = await readBindingState(derived.moduleDir, derived.sliceId)
      if (!read.ok) {
        localState.skipped.unreadable += 1
        return
      }
      if (!read.protocol) {
        localState.skipped.notV2 += 1
        return
      }
      if (TERMINAL_STATUSES.includes(read.status) || textOf(read.module?.closedAt) !== '') {
        localState.skipped.unauthorized += 1
        return
      }
      const held = heldCandidates.find((record) => record.scope.planGeneration === read.planGeneration)
      if (held === undefined) {
        localState.skipped.unauthorized += 1
        return
      }
      const workspaces = isPlainObject(read.module?.workspaces) ? read.module.workspaces : {}
      const workspace = isPlainObject(workspaces[read.slice.workspace]) ? workspaces[read.slice.workspace] : null
      if (workspace === null) {
        localState.skipped.unreadable += 1
        return
      }
      const name = textOf(result?.name)
      if (name === '') {
        localState.skipped.notLocal += 1
        return
      }
      let kind = ''
      for (const [stage, list] of [['build', workspace.build], ['test', workspace.tests]]) {
        const entries = Array.isArray(list) ? list : []
        const found = entries.find((entry) => isPlainObject(entry) && textOf(entry.name) === name && entry.external !== true)
        if (found !== undefined) {
          kind = stage
          break
        }
      }
      if (kind === '') {
        localState.skipped.notLocal += 1
        return
      }
      // Only an ordinary log file inside this module's Slice directory is read; a link or another
      // target is not accepted, and its size is checked before a single byte is copied.
      const sliceDir = join(read.moduleDir, derived.sliceId)
      const logInfo = safeLstatSync(derived.logPath)
      if (logInfo === null || logInfo.isSymbolicLink() || !logInfo.isFile()) {
        localState.skipped.unreadable += 1
        return
      }
      if (logInfo.size > RUN_RECORD_LIMITS.maxLocalLogBytes) {
        localState.skipped.tooLarge += 1
        return
      }
      let realSlice = ''
      let realLog = ''
      try {
        realSlice = realpathSync(sliceDir)
        realLog = realpathSync(derived.logPath)
      } catch {
        localState.skipped.unreadable += 1
        return
      }
      if (!isInside(realLog, realSlice)) {
        localState.skipped.unreadable += 1
        return
      }
      // Deterministic id: repeated observer calls (another live instance or a reload) address the very
      // same directory, so one log is archived at most once instead of being copied again.
      const registrationId = `l-${sha256Of(JSON.stringify([
        installation.installId, installation.hostId, moduleKey, read.planGeneration, derived.sliceId,
        derived.check, derived.index, derived.runMark, kind, name, pathKey(derived.logPath)
      ])).slice(0, 40)}`
      const dir = join(localRoot, registrationId)
      if (safeLstatSync(dir) !== null) {
        localState.skipped.duplicate += 1
        return
      }
      const originalsDir = join(dir, ORIGINALS_DIR)
      const relative = basename(derived.logPath)
      let createdDir = false
      try {
        ensureClassDir(localRoot, '本地 check 归档根')
        try {
          mkdirSync(dir)
        } catch (error) {
          if (error?.code === 'EEXIST') {
            localState.skipped.duplicate += 1
            return
          }
          throw error
        }
        createdDir = true
        mkdirSync(originalsDir)
        const copied = await streamCopyBounded(
          realLog, join(originalsDir, relative), RUN_RECORD_LIMITS.maxLocalLogBytes, `本地日志 ${relative}`
        )
        if (!copied.ok) {
          try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
          createdDir = false
          if (copied.tooLarge === true) localState.skipped.tooLarge += 1
          else localState.skipped.unreadable += 1
          return
        }
        const manifest = {
          schema: RECORDS_SCHEMA,
          class: LOCAL_DIR,
          source: 'plugin',
          installation: { ...installation },
          registrationId,
          registeredAt: new Date().toISOString(),
          binding: {
            moduleDir: read.moduleDir,
            planGeneration: read.planGeneration,
            sliceId: derived.sliceId,
            check: derived.check,
            index: derived.index,
            runMark: derived.runMark,
            kind,
            name
          },
          authorization: {
            holdId: textOf(held.id),
            rootId: textOf(held.executor?.rootId ?? hold.executors?.[textOf(held.id)]?.rootId),
            executorName: textOf(held.executor?.executorName ?? hold.executors?.[textOf(held.id)]?.executorName),
            executorId: textOf(held.executor?.executorId ?? hold.executors?.[textOf(held.id)]?.executorId),
            executorPath: textOf(held.executor?.executorPath ?? hold.executors?.[textOf(held.id)]?.executorPath),
            scope: {
              moduleRef: textOf(held.scope.moduleRef),
              planGeneration: held.scope.planGeneration
            },
            sliceId: textOf(held.sliceId) === '' ? null : textOf(held.sliceId)
          },
          run: {
            name,
            command: textOf(result?.command),
            cwd: textOf(result?.cwd),
            exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
            timedOut: result?.timedOut === true,
            cancelled: result?.cancelled === true,
            passed: result?.passed === true,
            startedAt: textOf(result?.startedAt),
            durationMs: Number.isInteger(result?.durationMs) ? result.durationMs : null,
            processSpawned: result?.processSpawned === true,
            processStartedAt: textOf(result?.processStartedAt),
            processEndedAt: textOf(result?.processEndedAt),
            processDurationMs: Number.isInteger(result?.processDurationMs) ? result.processDurationMs : null,
            logBytes: Number.isInteger(result?.logBytes) ? result.logBytes : null
          },
          originals: {
            registrationId,
            root: originalsDir,
            files: [{ role: 'log', relative, sha256: copied.sha256, bytes: copied.bytes }]
          }
        }
        const temp = join(dir, `${RECORD_FILE}.${process.pid}.${randomUUID()}.tmp`)
        writeFileSync(temp, JSON.stringify(manifest))
        renameSync(temp, join(dir, RECORD_FILE))
        localState.archived += 1
        bumpSummarySync({ local: 1 })
      } catch (error) {
        if (createdDir) {
          try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort cleanup */ }
        }
        localState.lastProblem = `本地 check 归档没有写成（${String(error?.message ?? error)}）`
      }
    } catch (error) {
      localState.lastProblem = `本地 check 归档没有写成（${String(error?.message ?? error)}）`
    }
  }

  /** Synchronous diagnostics: bounded summary read only, never a walk over historical projects. */
  function diagnostics() {
    const summary = readSummarySync()
    const summaryOk = summary.ok
    const externalTotal = summaryOk ? summary.summary.external.total : null
    const kinds = summaryOk ? summary.summary.external.kinds : { build: 0, test: 0 }
    const localTotal = summaryOk ? summary.summary.localCheck.total : null
    const holdPort = isPlainObject(env?.holdAuthority) && typeof env.holdAuthority.currentSync === 'function'
    const problem = summaryOk ? '' : (localState.summaryProblem || summary.problem)
    const unverifiedOriginalClasses = summaryOk
      ? ['external:build', 'external:test'].filter((entry) => !(kinds[entry.slice('external:'.length)] > 0))
      : ['external:build', 'external:test']
    const registered = summaryOk && externalTotal > 0
    return {
      ok: true,
      connected: !state.disposed,
      disposed: state.disposed,
      installation: { ...installation },
      storageDir,
      recordsDir: recordsRoot,
      external: {
        known: summaryOk,
        registrations: externalTotal,
        problem
      },
      localCheck: {
        known: summaryOk,
        registrations: localTotal,
        archivedThisSession: localState.archived,
        skipped: { ...localState.skipped },
        authorizationPort: holdPort ? 'holdAuthority.currentSync' : '',
        authorizationReady: holdPort,
        lastProblem: localState.lastProblem,
        problem
      },
      runner: {
        trustedExternal: 'in-process-ctx-capability',
        registered,
        present: registered,
        reason: registered
          ? ''
          : (summaryOk
            ? '本安装还没有受信外部运行者登记原件；external:true 命令不会由插件执行，外部原件按类缺来源、未验'
            : '归档计数状态未知（摘要读不出来）：不能算已有受信外部登记，外部原件按类未验')
      },
      unverifiedOriginalClasses,
      localEvidenceCannotAnswerExternal: true
    }
  }

  const entry = {
    registrar: null,
    disposed: () => state.disposed
  }
  const registrar = {
    submit: (input) => serializeWrite(pathKey(storageDir), async () => {
      if (state.disposed) return { ok: false, problem: '受信运行记录端口已经卸载，不能登记' }
      return await submitExternal(input)
    }),
    query: (request) => queryOriginalEvidence(request),
    diagnostics
  }
  entry.registrar = registrar
  LIVE_RECORDS.set(ctx, entry)

  let stopObserving = () => {}
  try {
    stopObserving = observeRunCommands(async ({ result }) => {
      // Serialize with the other writes of this installation so summary counters and registration
      // directories never interleave; nothing here runs for an unauthorized command (the hold check
      // happens before any module/log read).
      await serializeWrite(pathKey(storageDir), async () => {
        if (state.disposed) return
        await archiveLocalCommand(result)
      })
    })
  } catch {
    stopObserving = () => {}
  }

  function dispose() {
    if (state.disposed) return
    state.disposed = true
    try {
      stopObserving()
    } catch {
      /* a failing observer disposer must not keep the port attached */
    }
    if (LIVE_RECORDS.get(ctx) === entry) LIVE_RECORDS.delete(ctx)
  }

  return {
    deliveryOriginalEvidence: (request) => queryOriginalEvidence(request),
    diagnostics,
    dispose
  }
}

/**
 * The trusted in-process registration capability of one live context.
 *
 * Only code that already holds the very Cordis context this live assembly was created with can obtain
 * it; a tool request, an HTTP caller or a controlled writer never has that reference, and the registrar
 * is never placed into the composition options or the tool context.
 * @param ctx - the live Cordis context
 * @returns `{ submit, query, diagnostics }`, or null when no live run-records assembly is attached
 */
export function liveRunRegistrarOf(ctx) {
  if (ctx === null || typeof ctx !== 'object') return null
  const entry = LIVE_RECORDS.get(ctx)
  if (entry === undefined || entry.disposed() === true) return null
  return entry.registrar
}
