/**
 * Private sidecar persistence for captured development-statistics process evidence.
 *
 * Events live in per-plan partition files under `<dshHome>/slice-pipeline/slice-metrics/`, strictly
 * separated from `module.json`, `.module.lock`, user workspaces, and session transcripts. Writes
 * verify private directory safety (no symlinks, junctions, or group/other write bits), acquire a
 * bounded exclusive per-partition lock (never `.module.lock`), deduplicate by stable event key,
 * reject ambiguous conflicts and unknown future schema versions without overwriting, and stop before
 * breaching the per-partition count or byte limits.
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, link, lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { pathKey, toSlash } from '../slice-module/fs-utils.js'
import { isSamePlace, probePath } from '../slice-module/module-layout.js'
import { PATH_KIND, isPlainObject, readJsonFile, samePathIdentity, statIdentityOf } from './budget.js'
import {
  ACTOR_ROLES, ARTIFACT_CATEGORIES, CAPTURE_EVENT_KINDS, CAPTURE_SCHEMA_VERSION,
  EXECUTION_SOURCES, EXECUTION_STATUSES, GATE_PHASES, IDLE_GATE_KINDS, LIMITS, PHASE_STAGES,
  ROUND_RESULTS, ROUND_STAGES, TERMINAL_END_REASONS, WAIT_GATE_KINDS, safeCanonicalIso, safeCaptureId,
  safeSliceId
} from './contract.js'

const VALID_KINDS = new Set(Object.values(CAPTURE_EVENT_KINDS))
const VALID_ROLES = new Set(Object.values(ACTOR_ROLES))
const VALID_SOURCES = new Set(Object.values(EXECUTION_SOURCES))
const VALID_EXEC_STATUSES = new Set(Object.values(EXECUTION_STATUSES))
const VALID_STAGES = new Set(Object.values(PHASE_STAGES))
const VALID_ROUND_STAGES = new Set(Object.values(ROUND_STAGES))
const VALID_ROUND_RESULTS = new Set(Object.values(ROUND_RESULTS))
const VALID_GATE_PHASES = new Set(Object.values(GATE_PHASES))
const VALID_WAIT_GATES = new Set(Object.values(WAIT_GATE_KINDS))
const VALID_IDLE_GATES = new Set(Object.values(IDLE_GATE_KINDS))
const VALID_END_REASONS = new Set(['start', ...Object.values(TERMINAL_END_REASONS)])
const VALID_ARTIFACT_CATEGORIES = new Set(ARTIFACT_CATEGORIES)
const VALID_LEAD_WORK = new Set(['baseline', 'check-prep', 'review-render', 'report-render'])
const VALID_VERIF_KINDS = new Set(['build', 'test', 'other'])

const UNSAFE_WRITE_MODE_MASK = 0o022
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
const LOCK_POLL_MS = 15
const LOCK_FILE_MAX_BYTES = 4096
const UNOWNED_LOCK_STALE_MS = 2_000
const RECOVER_LOCK_STALE_MS = 5_000
const LINK_FALLBACK_CODES = new Set(['ENOSYS', 'EPERM', 'EXDEV', 'EACCES', 'ENOTSUP'])
const SAFE_KEY_PATTERN = /^[A-Za-z0-9:._-]{1,192}$/
const SAFE_GATE_KEY_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/
/** One provider id of a proved model route. */
const SAFE_PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** One model id of a proved model route. */
const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
/** The optional measured fields an execution event may carry besides its run boundary. */
const EXECUTION_TOKEN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'totalTokens'])

function isShortAsciiToken(value, pattern = SAFE_KEY_PATTERN) {
  return typeof value === 'string' && pattern.test(value)
}

function isSafeArtifactRelPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false
  if (value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  const slash = toSlash(value).replace(/\/+$/, '')
  if (slash === '' || slash === '.') return false
  return slash.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function modeWritableByOthers(mode) {
  if (process.platform === 'win32') return false
  return Number.isFinite(mode) && (mode & UNSAFE_WRITE_MODE_MASK) !== 0
}

/**
 * Inspect whether an existing path is a real private directory at the exact spelling given.
 * @param dirPath - absolute directory path
 * @returns `{ exists, ok, real, writableMode }`
 */
async function probeRealDir(dirPath) {
  let probe
  try {
    probe = await probePath(dirPath)
  } catch {
    return { exists: false, ok: false, real: '' }
  }
  if (!isSamePlace(probe)) return { exists: probe.exists, ok: false, real: '' }
  if (!probe.exists) return { exists: false, ok: true, real: toSlash(probe.real) }
  if (probe.kind !== 'directory') return { exists: true, ok: false, real: '' }
  let info
  try {
    info = await lstat(probe.real)
  } catch {
    return { exists: true, ok: false, real: '' }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return { exists: true, ok: false, real: '' }
  return { exists: true, ok: true, real: toSlash(probe.real), mode: info.mode }
}

/**
 * Ensure one directory segment exists as a non-symlink directory with private permissions when created.
 * @param dirPath - absolute directory path
 * @param checkMode - when true, existing directory must not be group/world writable
 * @returns real normalized path, or empty string when unsafe/unusable
 */
async function ensurePrivateSegment(dirPath, checkMode = true) {
  const checked = await probeRealDir(dirPath)
  if (!checked.ok) return ''
  if (checked.exists) {
    if (checkMode && modeWritableByOthers(checked.mode)) return ''
    return checked.real
  }
  try {
    await mkdir(dirPath, { mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(dirPath, 0o700).catch(() => {})
    }
  } catch (error) {
    if (error?.code !== 'EEXIST') return ''
  }
  const recheck = await probeRealDir(dirPath)
  if (!recheck.ok || !recheck.exists) return ''
  if (checkMode && modeWritableByOthers(recheck.mode)) return ''
  return recheck.real
}

/**
 * Resolve (and optionally create) the private sidecar directory under `dshHome`.
 * @param dshHome - host home root
 * @param options - `{ create }`
 * @returns `{ ok, status, metricsRoot, locksRoot }`
 */
export async function resolveMetricsRoot(dshHome, { create = false } = {}) {
  if (typeof dshHome !== 'string' || dshHome.trim() === '') {
    return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
  }
  const home = create
    ? await ensurePrivateSegment(dshHome, false)
    : await probeRealDir(dshHome).then((res) => (res.ok && res.exists ? res.real : ''))
  if (!create && home === '') {
    const pre = await probeRealDir(dshHome)
    if (pre.ok && !pre.exists) return { ok: false, status: 'missing', metricsRoot: '', locksRoot: '' }
    return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
  }
  if (home === '') return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }

  const pluginDir = join(home, 'slice-pipeline')
  const metricsDir = join(pluginDir, 'slice-metrics')
  const locksDir = join(metricsDir, '.locks')

  if (!create) {
    const plugProbe = await probeRealDir(pluginDir)
    if (!plugProbe.ok || (plugProbe.exists && modeWritableByOthers(plugProbe.mode))) {
      return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
    }
    if (!plugProbe.exists) return { ok: false, status: 'missing', metricsRoot: '', locksRoot: '' }

    const metricsProbe = await probeRealDir(metricsDir)
    if (!metricsProbe.ok || (metricsProbe.exists && modeWritableByOthers(metricsProbe.mode))) {
      return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
    }
    if (!metricsProbe.exists) return { ok: false, status: 'missing', metricsRoot: '', locksRoot: '' }
    return { ok: true, status: 'present', metricsRoot: metricsProbe.real, locksRoot: toSlash(locksDir) }
  }

  const plugReal = await ensurePrivateSegment(pluginDir, true)
  if (plugReal === '') return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
  const metricsReal = await ensurePrivateSegment(metricsDir, true)
  if (metricsReal === '') return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
  const locksReal = await ensurePrivateSegment(locksDir, true)
  if (locksReal === '') return { ok: false, status: 'unreadable', metricsRoot: '', locksRoot: '' }
  return { ok: true, status: 'present', metricsRoot: metricsReal, locksRoot: locksReal }
}

/**
 * Determine which workspace in `record.workspaces` owns the module, matching `discovery.js`.
 * @param record - `module.json` document
 * @returns root path or empty string
 */
function declaredOwnerRootOf(record) {
  if (!isPlainObject(record?.workspaces)) return ''
  const names = Object.keys(record.workspaces)
  if (names.length === 0) return ''
  const declared = typeof record.primaryWorkspace === 'string' ? record.primaryWorkspace.trim() : ''
  let ownerName = ''
  if (declared !== '') {
    if (!Object.hasOwn(record.workspaces, declared)) return ''
    ownerName = declared
  } else {
    if (names.length !== 1) return ''
    ownerName = names[0]
  }
  const entry = record.workspaces[ownerName]
  if (!isPlainObject(entry)) return ''
  return typeof entry.root === 'string' ? entry.root.trim() : ''
}

/**
 * Derive the deterministic partition identity and SHA-256 partition key for a module plan generation.
 * @param options - `{ moduleDir, record, hostRoot }`
 * @returns `{ ok, partitionKey, identity }`
 */
export async function resolvePartitionIdentity({ moduleDir, record, hostRoot } = {}) {
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '' || !isPlainObject(record)) {
    return { ok: false, partitionKey: '', identity: null }
  }
  let modProbe
  try {
    modProbe = await probePath(moduleDir)
  } catch {
    return { ok: false, partitionKey: '', identity: null }
  }
  if (!modProbe.exists || modProbe.kind !== 'directory' || !isSamePlace(modProbe)) {
    return { ok: false, partitionKey: '', identity: null }
  }

  const candidateHost = typeof hostRoot === 'string' && hostRoot.trim() !== ''
    ? hostRoot.trim()
    : declaredOwnerRootOf(record)
  if (candidateHost === '') return { ok: false, partitionKey: '', identity: null }

  let hostProbe
  try {
    hostProbe = await probePath(candidateHost)
  } catch {
    return { ok: false, partitionKey: '', identity: null }
  }
  if (!hostProbe.exists || hostProbe.kind !== 'directory' || !isSamePlace(hostProbe)) {
    return { ok: false, partitionKey: '', identity: null }
  }

  const moduleDirKey = pathKey(modProbe.real)
  const hostRootKey = pathKey(hostProbe.real)
  const planGeneration = Number.isSafeInteger(record.planGeneration) && record.planGeneration >= 1
    ? record.planGeneration
    : 1
  const createdAt = safeCanonicalIso(record.createdAt) ?? ''

  const identity = {
    moduleDir: moduleDirKey,
    hostRoot: hostRootKey,
    planGeneration,
    createdAt
  }
  const partitionKey = createHash('sha256')
    .update(JSON.stringify([CAPTURE_SCHEMA_VERSION, moduleDirKey, hostRootKey, planGeneration, createdAt]))
    .digest('hex')

  return { ok: true, partitionKey, identity }
}

/**
 * Validate and strip an incoming or stored process-evidence event strictly to its allow-listed schema.
 * @param raw - candidate event object
 * @returns sanitized event object, or null when invalid/unsupported
 */
export function sanitizeCaptureEvent(raw) {
  if (!isPlainObject(raw)) return null
  if (!isShortAsciiToken(raw.key)) return null
  if (!VALID_KINDS.has(raw.kind)) return null
  const sliceId = safeSliceId(raw.sliceId)
  const captureId = safeCaptureId(raw.captureId)
  if (sliceId === null || captureId === null) return null
  const sliceGeneration = Number.isSafeInteger(raw.sliceGeneration) && raw.sliceGeneration >= 1
    ? raw.sliceGeneration
    : null
  const revision = Number.isSafeInteger(raw.revision) && raw.revision >= 1 ? raw.revision : null
  if (sliceGeneration === null || revision === null) return null

  const base = {
    key: raw.key,
    kind: raw.kind,
    sliceId,
    captureId,
    sliceGeneration,
    revision
  }
  if (raw.conflict === true) {
    // A conflicted tombstone stays bounded and strips contradictory measurements so stats cannot adopt either value.
    return { ...base, conflict: true }
  }

  if (raw.kind === CAPTURE_EVENT_KINDS.lifecycle) {
    if (raw.phase !== 'start' && raw.phase !== 'end') return null
    const at = safeCanonicalIso(raw.at)
    if (at === null || !VALID_END_REASONS.has(raw.reason)) return null
    return { ...base, phase: raw.phase, at, reason: raw.reason }
  }

  if (raw.kind === CAPTURE_EVENT_KINDS.execution) {
    if (raw.spawned !== true) return null
    if (!VALID_STAGES.has(raw.stage) || !VALID_ROLES.has(raw.role) || !VALID_SOURCES.has(raw.source)) return null
    if (!VALID_EXEC_STATUSES.has(raw.status)) return null
    const startedAt = safeCanonicalIso(raw.startedAt)
    const endedAt = safeCanonicalIso(raw.endedAt)
    if (startedAt === null || endedAt === null) return null
    if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0) return null
    const out = {
      ...base,
      spawned: true,
      stage: raw.stage,
      role: raw.role,
      source: raw.source,
      status: raw.status,
      startedAt,
      endedAt,
      durationMs: Math.round(raw.durationMs)
    }
    if (raw.part !== undefined && raw.part !== null) {
      const part = safeSliceId(raw.part)
      if (part === null) return null
      out.part = part
    }
    if (raw.round !== undefined && raw.round !== null) {
      if (!Number.isSafeInteger(raw.round) || raw.round < 0) return null
      out.round = raw.round
    }
    if (raw.check !== undefined && raw.check !== null) {
      if (!Number.isSafeInteger(raw.check) || raw.check < 1) return null
      out.check = raw.check
    }
    if (raw.cmdIndex !== undefined && raw.cmdIndex !== null) {
      if (!Number.isSafeInteger(raw.cmdIndex) || raw.cmdIndex < 0) return null
      out.cmdIndex = raw.cmdIndex
    }
    if (raw.verifKind !== undefined && raw.verifKind !== null) {
      if (!VALID_VERIF_KINDS.has(raw.verifKind)) return null
      out.verifKind = raw.verifKind
    }
    if (raw.executionKey !== undefined && raw.executionKey !== null) {
      if (!isShortAsciiToken(raw.executionKey, SAFE_GATE_KEY_PATTERN)) return null
      out.executionKey = raw.executionKey
    }
    if (raw.attemptKey !== undefined && raw.attemptKey !== null) {
      if (!isShortAsciiToken(raw.attemptKey, SAFE_GATE_KEY_PATTERN)) return null
      out.attemptKey = raw.attemptKey
    }
    // The opaque identity of the dispatch one execution answers: several model attempts of the same
    // trip share it, so the read side can count trips instead of attempts.
    if (raw.dispatchKey !== undefined && raw.dispatchKey !== null) {
      if (!isShortAsciiToken(raw.dispatchKey, SAFE_GATE_KEY_PATTERN)) return null
      out.dispatchKey = raw.dispatchKey
    }
    // Measured usage and the real route of a model call. Every one is optional and independently
    // validated: a stored value that is not a non-negative integer, a route part, or a known cost
    // source rejects the whole record instead of being silently dropped, so a damaged measurement can
    // never be read back as a different number.
    for (const field of EXECUTION_TOKEN_FIELDS) {
      if (raw[field] === undefined || raw[field] === null) continue
      if (!Number.isSafeInteger(raw[field]) || raw[field] < 0) return null
      out[field] = raw[field]
    }
    if (raw.provider !== undefined && raw.provider !== null) {
      if (!isShortAsciiToken(raw.provider, SAFE_PROVIDER_PATTERN)) return null
      out.provider = raw.provider
    }
    if (raw.model !== undefined && raw.model !== null) {
      if (!isShortAsciiToken(raw.model, SAFE_MODEL_ID_PATTERN)) return null
      out.model = raw.model
    }
    if (raw.costUsd !== undefined && raw.costUsd !== null) {
      if (typeof raw.costUsd !== 'number' || !Number.isFinite(raw.costUsd) || raw.costUsd < 0) return null
      out.costUsd = raw.costUsd
    }
    if (raw.costSource !== undefined && raw.costSource !== null) {
      // Only a cost the runner itself reported in US dollars is stored; a price the plugin guessed, an
      // amount in an unconfirmed currency or an estimate has no source and is refused.
      if (raw.costSource !== 'sdk-reported') return null
      out.costSource = raw.costSource
    }
    return out
  }

  if (raw.kind === CAPTURE_EVENT_KINDS.leadWork) {
    if (!VALID_STAGES.has(raw.stage) || !VALID_LEAD_WORK.has(raw.work)) return null
    const startedAt = safeCanonicalIso(raw.startedAt)
    const endedAt = safeCanonicalIso(raw.endedAt)
    if (startedAt === null || endedAt === null) return null
    if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0) return null
    const out = {
      ...base,
      stage: raw.stage,
      role: ACTOR_ROLES.lead,
      source: EXECUTION_SOURCES.leadWork,
      work: raw.work,
      startedAt,
      endedAt,
      durationMs: Math.round(raw.durationMs)
    }
    if (raw.part !== undefined && raw.part !== null) {
      const part = safeSliceId(raw.part)
      if (part === null) return null
      out.part = part
    }
    if (raw.round !== undefined && raw.round !== null) {
      if (!Number.isSafeInteger(raw.round) || raw.round < 0) return null
      out.round = raw.round
    }
    if (raw.check !== undefined && raw.check !== null) {
      if (!Number.isSafeInteger(raw.check) || raw.check < 1) return null
      out.check = raw.check
    }
    return out
  }

  if (raw.kind === CAPTURE_EVENT_KINDS.waitGate || raw.kind === CAPTURE_EVENT_KINDS.idleGate) {
    if (!VALID_GATE_PHASES.has(raw.phase)) return null
    const validGate = raw.kind === CAPTURE_EVENT_KINDS.waitGate ? VALID_WAIT_GATES : VALID_IDLE_GATES
    if (!validGate.has(raw.gateKind)) return null
    if (!isShortAsciiToken(raw.gateKey, SAFE_GATE_KEY_PATTERN)) return null
    const at = safeCanonicalIso(raw.at)
    if (at === null) return null
    const out = { ...base, phase: raw.phase, gateKind: raw.gateKind, gateKey: raw.gateKey, at }
    if (typeof raw.reason === 'string' && /^[a-z0-9_-]{1,32}$/.test(raw.reason)) {
      out.reason = raw.reason
    }
    return out
  }

  if (raw.kind === CAPTURE_EVENT_KINDS.round) {
    if (!VALID_ROUND_STAGES.has(raw.stage)) return null
    if (!VALID_ROLES.has(raw.role)) return null
    if (!VALID_ROUND_RESULTS.has(raw.result)) return null
    if (!Number.isSafeInteger(raw.round) || raw.round < 1) return null
    const at = safeCanonicalIso(raw.at)
    if (at === null) return null
    const out = { ...base, stage: raw.stage, role: raw.role, round: raw.round, result: raw.result, at }
    if (raw.part !== undefined && raw.part !== null) {
      const part = safeSliceId(raw.part)
      if (part === null) return null
      out.part = part
    }
    return out
  }

  if (raw.kind === CAPTURE_EVENT_KINDS.artifact) {
    if (!VALID_ARTIFACT_CATEGORIES.has(raw.category)) return null
    if (!isSafeArtifactRelPath(raw.relPath)) return null
    if (!Number.isSafeInteger(raw.bytes) || raw.bytes < 0) return null
    const at = safeCanonicalIso(raw.at)
    if (at === null) return null
    return {
      ...base,
      category: raw.category,
      relPath: toSlash(raw.relPath).replace(/\/+$/, ''),
      bytes: raw.bytes,
      at
    }
  }

  return null
}

function sameIdentityObject(a, b) {
  return isPlainObject(a) && isPlainObject(b)
    && a.moduleDir === b.moduleDir
    && a.hostRoot === b.hostRoot
    && a.planGeneration === b.planGeneration
    && a.createdAt === b.createdAt
}

function comparableEventSignature(ev) {
  const copy = { ...ev }
  delete copy.conflict
  return JSON.stringify(copy)
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'EPERM') return true
    if (error?.code === 'ESRCH') return false
    return true
  }
}

async function inspectLockFile(filePath) {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' }
    return { state: 'unsafe' }
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > LOCK_FILE_MAX_BYTES) {
    return { state: 'unsafe', dev: info.dev, ino: info.ino }
  }
  let handle = null
  let text = ''
  try {
    handle = await open(filePath, constants.O_RDONLY | NOFOLLOW_FLAG)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > LOCK_FILE_MAX_BYTES) {
      return { state: 'changed' }
    }
    const buf = await handle.readFile()
    text = buf.toString('utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' }
    return { state: 'unsafe' }
  } finally {
    if (handle !== null) await handle.close().catch(() => {})
  }

  const ageMs = Math.max(0, Date.now() - info.mtimeMs)
  const trimmed = text.trim()
  if (trimmed === '') {
    return { state: 'empty', ageMs, dev: info.dev, ino: info.ino, token: null }
  }
  if (/^\d{1,12}$/.test(trimmed)) {
    const pid = Number(trimmed)
    return isProcessAlive(pid)
      ? { state: 'alive', ageMs, dev: info.dev, ino: info.ino, pid, token: null }
      : { state: 'dead', ageMs, dev: info.dev, ino: info.ino, pid, token: null }
  }
  try {
    const parsed = JSON.parse(trimmed)
    if (isPlainObject(parsed) && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      const token = typeof parsed.token === 'string' && parsed.token !== '' ? parsed.token : null
      // Only a provably gone holder is dead. A wall-clock age is not a death certificate: a live
      // writer that was paused (host suspend, slow disk) must keep its lock, so a second writer waits
      // out its short budget and drops the batch instead of publishing over evidence it never saw.
      // A reused pid keeps a stolen-from-nobody lock busy; that cost is preferable to two writers.
      return {
        state: isProcessAlive(parsed.pid) ? 'alive' : 'dead',
        ageMs,
        dev: info.dev,
        ino: info.ino,
        pid: parsed.pid,
        token
      }
    }
  } catch {
    /* invalid JSON treated as corrupt crash remnant below */
  }
  return { state: 'corrupt', ageMs, dev: info.dev, ino: info.ino, token: null }
}

function lockStateIsStale(inspected, unownedStaleMs) {
  if (inspected.state === 'dead') return true
  if (inspected.state === 'empty' || inspected.state === 'corrupt') {
    return inspected.ageMs >= unownedStaleMs
  }
  return false
}

async function createExclusiveLockFile(targetPath, payload) {
  const token = randomUUID()
  const tempPath = `${targetPath}.${process.pid}.${token.slice(0, 8)}.tmp`
  const encoded = `${JSON.stringify({ ...payload, token })}\n`
  let handle = null
  let fallbackDirect = false
  try {
    handle = await open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG, 0o600)
    await handle.writeFile(encoded, 'utf8')
    const opened = await handle.stat()
    await handle.close()
    handle = null
    try {
      await link(tempPath, targetPath)
      return { ok: true, dev: opened.dev, ino: opened.ino, token }
    } catch (error) {
      if (error?.code === 'EEXIST') return { ok: false, reason: 'exists' }
      if (!LINK_FALLBACK_CODES.has(error?.code)) return { ok: false, reason: 'error' }
      fallbackDirect = true
    }
  } catch {
    return { ok: false, reason: 'error' }
  } finally {
    if (handle !== null) await handle.close().catch(() => {})
    await rm(tempPath, { force: true }).catch(() => {})
  }
  if (!fallbackDirect) return { ok: false, reason: 'error' }

  let opened = null
  try {
    handle = await open(targetPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG, 0o600)
    opened = await handle.stat()
    await handle.writeFile(encoded, 'utf8')
    await handle.close()
    handle = null
    return { ok: true, dev: opened.dev, ino: opened.ino, token }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => {})
    if (opened !== null) {
      const current = await lstat(targetPath).catch(() => null)
      if (current !== null && current.dev === opened.dev && current.ino === opened.ino) {
        await rm(targetPath, { force: true }).catch(() => {})
      }
    }
    if (error?.code === 'EEXIST') return { ok: false, reason: 'exists' }
    return { ok: false, reason: 'error' }
  }
}

async function releaseOwnedLock(lockPath, identity) {
  if (!identity) return
  const current = await inspectLockFile(lockPath)
  if (current.state === 'missing' || current.state === 'changed' || current.state === 'unsafe') return
  if (current.dev === identity.dev && current.ino === identity.ino && current.token === identity.token) {
    await rm(lockPath, { force: true }).catch(() => {})
  }
}

/**
 * Clear a recovery lock left behind by a reclaimer that is gone.
 *
 * Taking a recovery lock back from a dead holder needs a mutual exclusion of its own: with only an
 * inspection and a path removal, two reclaimers can each delete the recovery lock the other just
 * acquired, and both then go on to touch the same partition. The guard below is that mutual exclusion
 * and is never taken back from an existing file - a guard left by a crash makes this path report
 * lock-busy instead of guessing, so nobody removes a lock another live process may be holding. Only
 * the guard holder removes a stale recovery lock, and while the guard is held no reclaimer can put a
 * live recovery lock at that path, so the removal itself stays exclusive.
 * @param locksRoot - private lock directory
 * @param partitionKey - partition whose recovery lock is being cleared
 * @param recoverPath - path of the recovery lock
 * @param observed - stale recovery lock this caller inspected
 * @returns true when a stale recovery lock was removed
 */
async function clearStaleRecoverLock(locksRoot, partitionKey, recoverPath, observed) {
  const guardPath = join(locksRoot, `${partitionKey}.recover.guard.lock`)
  const guard = await createExclusiveLockFile(guardPath, { pid: process.pid, createdAt: Date.now() })
  if (!guard.ok) return false
  try {
    const current = await inspectLockFile(recoverPath)
    if (current.state === 'missing') return true
    if (!lockStateIsStale(current, RECOVER_LOCK_STALE_MS)) return false
    if (current.dev !== observed.dev || current.ino !== observed.ino) return false
    await rm(recoverPath, { force: true }).catch(() => {})
    return true
  } finally {
    await releaseOwnedLock(guardPath, guard)
  }
}

async function tryReclaimStaleLock(locksRoot, partitionKey, lockPath, snapshot) {
  const recoverPath = join(locksRoot, `${partitionKey}.recover.lock`)
  const recover = await createExclusiveLockFile(recoverPath, { pid: process.pid, createdAt: Date.now() })
  if (!recover.ok) {
    if (recover.reason === 'exists') {
      // The recovery lock itself is only taken back from a provably gone holder, and only while holding
      // the guard above. Age never authorizes removing a live one: that would let this path steal the
      // very lock it is meant to protect.
      const holder = await inspectLockFile(recoverPath)
      if (lockStateIsStale(holder, RECOVER_LOCK_STALE_MS)) {
        await clearStaleRecoverLock(locksRoot, partitionKey, recoverPath, holder)
      }
    }
    return false
  }
  try {
    const current = await inspectLockFile(lockPath)
    if (current.state === 'missing') return true
    if (current.dev !== snapshot.dev || current.ino !== snapshot.ino) return false
    if (!lockStateIsStale(current, UNOWNED_LOCK_STALE_MS)) return false
    await rm(lockPath, { force: true }).catch(() => {})
    return true
  } finally {
    await releaseOwnedLock(recoverPath, recover)
  }
}

/**
 * Acquire a bounded exclusive lock file in `<metricsRoot>/.locks/`.
 * Never waits on or acquires `.module.lock`. Cleans up only its own lock and safely reclaims
 * dead-owner or abandoned crash locks without overwriting live writers.
 */
async function acquirePartitionLock(locksRoot, partitionKey, waitMs = LIMITS.captureLockWaitMs) {
  const lockPath = join(locksRoot, `${partitionKey}.lock`)
  const deadline = Date.now() + Math.max(0, Number.isFinite(waitMs) ? waitMs : LIMITS.captureLockWaitMs)
  for (;;) {
    const created = await createExclusiveLockFile(lockPath, { pid: process.pid, createdAt: Date.now() })
    if (created.ok) {
      return {
        ok: true,
        release: () => releaseOwnedLock(lockPath, created)
      }
    }
    if (created.reason !== 'exists') return { ok: false, reason: 'lock-error' }

    const inspected = await inspectLockFile(lockPath)
    if (inspected.state === 'missing' || inspected.state === 'changed') continue
    if (inspected.state === 'unsafe') return { ok: false, reason: 'lock-error' }
    if (lockStateIsStale(inspected, UNOWNED_LOCK_STALE_MS)) {
      const reclaimed = await tryReclaimStaleLock(locksRoot, partitionKey, lockPath, inspected)
      if (reclaimed) continue
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ok: false, reason: 'lock-busy' }
    await sleep(Math.min(LOCK_POLL_MS, remaining))
  }
}

function sanitizeGapCaptures(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const id = safeCaptureId(item)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= LIMITS.slices) break
  }
  return out
}

/**
 * Safely read and validate an existing partition file before mutating it in a background flush.
 */
async function readExistingPartitionForWrite(filePath, partitionKey, identity) {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: true,
        doc: {
          schemaVersion: CAPTURE_SCHEMA_VERSION,
          partitionKey,
          identity,
          truncated: false,
          conflicts: 0,
          events: []
        }
      }
    }
    return { ok: false, reason: 'unreadable' }
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || modeWritableByOthers(info.mode)) {
    return { ok: false, reason: 'unsafe-file' }
  }
  if (info.size > LIMITS.captureFileBytes) return { ok: false, reason: 'too-large' }

  let handle = null
  let text = ''
  try {
    handle = await open(filePath, constants.O_RDONLY | NOFOLLOW_FLAG)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino) {
      return { ok: false, reason: 'replaced' }
    }
    const buf = await handle.readFile()
    if (buf.byteLength > LIMITS.captureFileBytes) return { ok: false, reason: 'too-large' }
    text = buf.toString('utf8')
  } catch {
    return { ok: false, reason: 'unreadable' }
  } finally {
    if (handle !== null) await handle.close().catch(() => {})
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'corrupt' }
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'corrupt' }
  if (parsed.schemaVersion !== CAPTURE_SCHEMA_VERSION) return { ok: false, reason: 'unsupported-version' }
  if (parsed.partitionKey !== partitionKey || !sameIdentityObject(parsed.identity, identity)) {
    return { ok: false, reason: 'identity-mismatch' }
  }
  if (!Array.isArray(parsed.events)) return { ok: false, reason: 'corrupt' }

  const sanitized = []
  for (const item of parsed.events) {
    const clean = sanitizeCaptureEvent(item)
    if (clean === null) return { ok: false, reason: 'corrupt' }
    sanitized.push(clean)
  }
  const gapCaptures = sanitizeGapCaptures(parsed.gapCaptures)
  return {
    ok: true,
    doc: {
      schemaVersion: CAPTURE_SCHEMA_VERSION,
      partitionKey,
      identity,
      truncated: parsed.truncated === true,
      conflicts: Number.isSafeInteger(parsed.conflicts) && parsed.conflicts >= 0 ? parsed.conflicts : 0,
      ...(gapCaptures.length > 0 ? { gapCaptures } : {}),
      events: sanitized
    }
  }
}

async function writePartitionAtomic(filePath, doc) {
  const encoded = `${JSON.stringify(doc)}\n`
  if (Buffer.byteLength(encoded, 'utf8') > LIMITS.captureFileBytes) {
    return { ok: false, reason: 'file-limit' }
  }
  const tempPath = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`
  let handle = null
  try {
    handle = await open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG, 0o600)
    await handle.writeFile(encoded, 'utf8')
    if (process.platform !== 'win32') await handle.chmod(0o600).catch(() => {})
    await handle.sync()
    await handle.close()
    handle = null
    await rename(tempPath, filePath)
    return { ok: true }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => {})
    await rm(tempPath, { force: true }).catch(() => {})
    return { ok: false, reason: error?.code ?? 'write-failed' }
  }
}

/**
 * Append sanitized process-evidence events to one partition file atomically and safely.
 * Refuses symlinks, unsafe permissions, corrupt JSON, and unknown schema versions without overwriting.
 * @param options - `{ dshHome, partitionKey, identity, events, lockWaitMs }`
 * @returns summary of committed vs deduplicated/conflicted/truncated items
 */
export async function appendPartitionEvents({
  dshHome,
  partitionKey,
  identity,
  events,
  gapCaptures = [],
  lockWaitMs = LIMITS.captureLockWaitMs
} = {}) {
  const hasEvents = Array.isArray(events) && events.length > 0
  const incomingGaps = sanitizeGapCaptures(gapCaptures)
  if (!hasEvents && incomingGaps.length === 0) {
    return { ok: true, written: 0, duplicated: 0, conflicts: 0, truncated: false }
  }
  if (!/^[a-f0-9]{64}$/.test(String(partitionKey ?? '')) || !isPlainObject(identity)) {
    return { ok: false, written: 0, duplicated: 0, conflicts: 0, truncated: false, reason: 'invalid-partition' }
  }

  const dirs = await resolveMetricsRoot(dshHome, { create: true })
  if (!dirs.ok) {
    return { ok: false, written: 0, duplicated: 0, conflicts: 0, truncated: false, reason: dirs.status }
  }

  const lock = await acquirePartitionLock(dirs.locksRoot, partitionKey, lockWaitMs)
  if (!lock.ok) {
    return { ok: false, written: 0, duplicated: 0, conflicts: 0, truncated: false, reason: lock.reason }
  }

  try {
    const filePath = join(dirs.metricsRoot, `${partitionKey}.json`)
    const loaded = await readExistingPartitionForWrite(filePath, partitionKey, identity)
    if (!loaded.ok) {
      return { ok: false, written: 0, duplicated: 0, conflicts: 0, truncated: false, reason: loaded.reason }
    }

    const doc = loaded.doc
    const indexByKey = new Map()
    for (let i = 0; i < doc.events.length; i += 1) {
      indexByKey.set(doc.events[i].key, i)
    }

    let dirty = false
    let written = 0
    let duplicated = 0
    let conflicts = 0

    for (const gapId of incomingGaps) {
      const existingGaps = Array.isArray(doc.gapCaptures) ? doc.gapCaptures : []
      if (existingGaps.includes(gapId)) continue
      if (existingGaps.length >= LIMITS.slices) {
        if (!doc.truncated) {
          doc.truncated = true
          dirty = true
        }
        break
      }
      const nextGaps = [...existingGaps, gapId]
      const candidate = { ...doc, gapCaptures: nextGaps, truncated: true }
      if (Buffer.byteLength(`${JSON.stringify(candidate)}\n`, 'utf8') > LIMITS.captureFileBytes) {
        if (!doc.truncated) {
          doc.truncated = true
          dirty = true
        }
        break
      }
      doc.gapCaptures = nextGaps
      dirty = true
    }

    for (const raw of hasEvents ? events : []) {
      const ev = sanitizeCaptureEvent(raw)
      if (ev === null) continue
      const existingIdx = indexByKey.get(ev.key)
      if (existingIdx !== undefined) {
        const existing = doc.events[existingIdx]
        if (existing.conflict === true || comparableEventSignature(existing) === comparableEventSignature(ev)) {
          duplicated += 1
          continue
        }
        // Same key with conflicting content: invalidate into a tiny conflict tombstone so neither wins.
        const tombstone = {
          key: existing.key,
          kind: existing.kind,
          sliceId: existing.sliceId,
          captureId: existing.captureId,
          sliceGeneration: existing.sliceGeneration,
          revision: existing.revision,
          conflict: true
        }
        doc.events[existingIdx] = tombstone
        doc.conflicts += 1
        conflicts += 1
        dirty = true
        continue
      }

      if (doc.truncated) break

      const encodedEvent = JSON.stringify(ev)
      if (Buffer.byteLength(encodedEvent, 'utf8') > LIMITS.captureRecordBytes) {
        doc.truncated = true
        dirty = true
        break
      }

      if (doc.events.length >= LIMITS.captureEvents) {
        doc.truncated = true
        dirty = true
        break
      }

      doc.events.push(ev)
      // Reserve headroom so even on the boundary event a sibling `truncated: true` still fits <= captureFileBytes.
      const nextBytes = Buffer.byteLength(`${JSON.stringify({ ...doc, truncated: true })}\n`, 'utf8')
      if (nextBytes > LIMITS.captureFileBytes) {
        doc.events.pop()
        doc.truncated = true
        dirty = true
        break
      }

      indexByKey.set(ev.key, doc.events.length - 1)
      written += 1
      dirty = true
    }

    if (!dirty) {
      return { ok: true, written: 0, duplicated, conflicts, truncated: doc.truncated }
    }

    const saved = await writePartitionAtomic(filePath, doc)
    if (!saved.ok) {
      return { ok: false, written: 0, duplicated, conflicts, truncated: doc.truncated, reason: saved.reason }
    }
    return { ok: true, written, duplicated, conflicts, truncated: doc.truncated }
  } finally {
    await lock.release()
  }
}

/**
 * Read and verify a partition file inside a query budget without creating directories or writing anything.
 * @param options - `{ dshHome, partitionKey, identity, budget }`
 * @returns `{ ok, status, doc? }`
 */
export async function readPartitionFile({ dshHome, partitionKey, identity, budget } = {}) {
  if (!budget?.allowsIo?.()) return { ok: false, status: 'stopped', doc: null }
  if (!/^[a-f0-9]{64}$/.test(String(partitionKey ?? '')) || !isPlainObject(identity)) {
    return { ok: false, status: 'unreadable', doc: null }
  }

  const dirs = await resolveMetricsRoot(dshHome, { create: false })
  if (!dirs.ok) {
    return { ok: false, status: dirs.status === 'missing' ? 'missing' : 'unreadable', doc: null }
  }

  const dirBefore = await statIdentityOf(budget, dirs.metricsRoot)
  if (dirBefore.kind === PATH_KIND.stopped) return { ok: false, status: 'stopped', doc: null }
  if (dirBefore.kind !== PATH_KIND.directory) {
    return { ok: false, status: dirBefore.kind === PATH_KIND.missing ? 'missing' : 'unreadable', doc: null }
  }

  const filePath = join(dirs.metricsRoot, `${partitionKey}.json`)
  const fileBefore = await statIdentityOf(budget, filePath)
  if (fileBefore.kind === PATH_KIND.stopped) return { ok: false, status: 'stopped', doc: null }
  if (fileBefore.kind === PATH_KIND.missing) return { ok: false, status: 'missing', doc: null }
  if (fileBefore.kind !== PATH_KIND.file || fileBefore.nlink !== 1) {
    return { ok: false, status: 'unreadable', doc: null }
  }

  if (process.platform !== 'win32') {
    let info
    try {
      info = await lstat(filePath)
    } catch {
      return { ok: false, status: 'unreadable', doc: null }
    }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || modeWritableByOthers(info.mode)) {
      return { ok: false, status: 'unreadable', doc: null }
    }
  }

  const read = await readJsonFile(budget, filePath, LIMITS.captureFileBytes)
  if (!read.ok) {
    if (read.reason === 'missing') return { ok: false, status: 'missing', doc: null }
    if (read.reason === 'stopped' || read.reason === 'limit') return { ok: false, status: 'limit', doc: null }
    if (read.reason === 'too-large') {
      budget.noteLimit()
      return { ok: false, status: 'limit', doc: null }
    }
    return { ok: false, status: 'corrupt', doc: null }
  }

  const dirAfter = await statIdentityOf(budget, dirs.metricsRoot)
  if (dirAfter.kind === PATH_KIND.stopped) return { ok: false, status: 'stopped', doc: null }
  if (!samePathIdentity(dirBefore, dirAfter)) return { ok: false, status: 'unreadable', doc: null }

  const parsed = read.value
  if (!isPlainObject(parsed)) return { ok: false, status: 'corrupt', doc: null }
  if (parsed.schemaVersion !== CAPTURE_SCHEMA_VERSION) return { ok: false, status: 'unsupported', doc: null }
  if (parsed.partitionKey !== partitionKey || !sameIdentityObject(parsed.identity, identity)) {
    return { ok: false, status: 'corrupt', doc: null }
  }
  if (!Array.isArray(parsed.events)) return { ok: false, status: 'corrupt', doc: null }

  if (!budget.takeEvidence(parsed.events.length)) {
    return { ok: false, status: 'limit', doc: null }
  }

  const events = []
  let hasInvalid = false
  for (const raw of parsed.events) {
    const clean = sanitizeCaptureEvent(raw)
    if (clean === null) {
      hasInvalid = true
      continue
    }
    events.push(clean)
  }

  const gapCaptures = sanitizeGapCaptures(parsed.gapCaptures)
  return {
    ok: true,
    status: hasInvalid ? 'partial' : 'present',
    doc: {
      schemaVersion: CAPTURE_SCHEMA_VERSION,
      partitionKey,
      identity: parsed.identity,
      truncated: parsed.truncated === true || hasInvalid,
      conflicts: Number.isSafeInteger(parsed.conflicts) && parsed.conflicts >= 0 ? parsed.conflicts : 0,
      ...(gapCaptures.length > 0 ? { gapCaptures } : {}),
      events
    }
  }
}
