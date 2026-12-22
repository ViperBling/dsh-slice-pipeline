/**
 * Durable records of the live delivery authority.
 *
 * The trusted host keeps the only authority on what a person granted: the held human operations and
 * the append-only association journal of one installation. Nothing here is cached as a grant in process
 * memory. Every read comes from the single state file, every change is a locked read-modify-write
 * followed by one atomic rename, and the synchronous read used inside a module write reads the very
 * same file, so a revocation committed by another instance or process is visible at once.
 *
 * The old dual-root reservations and execution-root pairing are no longer written. The state file keeps
 * its `reserves` collection and any stored pairing fields only so old records stay readable; they never
 * authorize anything. The single-root native binding is read from the append-only journal: an active
 * `start-confirmation` hold plus its `native-executor` entry.
 *
 * The state file is addressed by the installation identity: a file written by another installation is
 * refused, never merged. A damaged file is reported as unreadable instead of being replaced, so an
 * unknown record never turns into an empty scope.
 *
 * @module dsh-slice-pipeline/slice-module/live-records
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { pathKey, resolveAbsolute } from './fs-utils.js'

/** Schema of the state file this version writes and reads. */
const STATE_SCHEMA = 1
/** Name of the state file inside the authority storage directory. */
const STATE_FILE = 'authority.json'
/** Name of the cross-process write lock beside the state file. */
const LOCK_FILE = 'authority.lock'
/** Longest a writer waits for another writer before reporting the conflict. */
const LOCK_WAIT_MS = 15_000
/** Delay between two lock attempts. */
const LOCK_RETRY_MS = 12
/** The opaque installation identity format shared with the product host. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/
/**
 * Journal entry kinds that can anchor one effective start confirmation. A single-root native binding
 * is anchored only by its own `native-executor` entry; the three legacy kinds stay recognized so old
 * records remain readable and are never mistaken for a native binding.
 */
const GRANT_ANCHOR_KINDS = Object.freeze(['native-executor', 'grant:start-confirmation', 'execution-root', 'confirmation'])
/** The only anchor kind a single-root native binding may use. */
const NATIVE_ANCHOR_KINDS = Object.freeze(['native-executor'])

/** One state file per resolved storage directory, so in-process writers queue instead of racing. */
const WRITE_QUEUES = new Map()

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A cloned plain value, so a caller can never mutate the state it read. */
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function nowIso(now) {
  return now()
}

/**
 * Normalize one scope object to the exact `{ moduleRef, planGeneration }` shape.
 * @param value - candidate scope
 * @returns the normalized scope, or null
 */
function scopeOf(value) {
  if (!isPlainObject(value)) return null
  const moduleRef = textOf(value.moduleRef)
  const planGeneration = Number.isSafeInteger(value.planGeneration) ? value.planGeneration : null
  if (moduleRef === '' || planGeneration === null || planGeneration < 1) return null
  return { moduleRef, planGeneration }
}

function scopeKeyOf(scope) {
  return `${scope.moduleRef}\u0000${scope.planGeneration}`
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

/** A comparable directory key, or an empty string when the value is not an absolute directory. */
function dirKeyOf(value) {
  const text = textOf(value)
  if (text === '') return ''
  try {
    return pathKey(resolveAbsolute(text))
  } catch {
    return ''
  }
}

function emptyState(installation) {
  return {
    schema: STATE_SCHEMA,
    installation: { ...installation },
    scopes: {},
    holds: {},
    journal: {},
    reserves: {},
    approvals: {},
    consentEvidence: {}
  }
}

/**
 * Validate a loaded state document against this installation.
 * @param value - parsed JSON
 * @param installation - installation identity of this store
 * @returns normalized state, or null when the document is damaged or belongs to another installation
 */
function validStateOf(value, installation) {
  if (!isPlainObject(value) || value.schema !== STATE_SCHEMA) return null
  if (!sameInstallation(value.installation, installation)) return null
  // Every critical collection must be present with its exact shape. A missing, null or wrong-typed
  // field is damaged data, never an empty collection: only a state file that does not exist at all is
  // the empty state of a new installation.
  for (const key of ['scopes', 'holds', 'journal', 'reserves', 'approvals', 'consentEvidence']) {
    if (!isPlainObject(value[key])) return null
  }
  for (const key of ['holds', 'journal']) {
    for (const list of Object.values(value[key])) {
      if (!Array.isArray(list)) return null
      if (list.some((item) => !isPlainObject(item))) return null
    }
  }
  for (const key of ['scopes', 'reserves']) {
    for (const table of Object.values(value[key])) {
      if (!isPlainObject(table)) return null
    }
  }
  for (const key of ['approvals', 'consentEvidence']) {
    if (Object.values(value[key]).some((item) => !isPlainObject(item))) return null
  }
  return {
    schema: STATE_SCHEMA,
    installation: { ...installation },
    scopes: value.scopes,
    holds: value.holds,
    journal: value.journal,
    reserves: value.reserves,
    approvals: value.approvals,
    consentEvidence: value.consentEvidence
  }
}

/**
 * Create the durable store of one installation.
 * @param options - `{ storageDir, installation, now? }`
 * @returns the store `{ statePath, readStateSync, mutate }`
 */
export function createDurableStore({
  storageDir, installation, now = () => new Date().toISOString(),
  lockWaitMs = LOCK_WAIT_MS, lockRetryMs = LOCK_RETRY_MS
} = {}) {
  const dir = textOf(storageDir)
  if (dir === '' || !isPlainObject(installation) || installationOf(installation) === null) {
    throw new Error('持久记录需要存储目录和合法的安装身份')
  }
  mkdirSync(dir, { recursive: true })
  const statePath = join(dir, STATE_FILE)
  const lockPath = join(dir, LOCK_FILE)
  const fixedInstallation = { ...installation }
  const waitMs = Number.isSafeInteger(lockWaitMs) && lockWaitMs >= 0 ? lockWaitMs : LOCK_WAIT_MS
  const retryMs = Number.isSafeInteger(lockRetryMs) && lockRetryMs > 0 ? lockRetryMs : LOCK_RETRY_MS

  /** Read and validate the state file synchronously; a missing file is an empty installation. */
  function readStateSync() {
    if (!existsSync(statePath)) {
      return { ok: true, state: emptyState(fixedInstallation), missing: true }
    }
    let parsed = null
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    } catch (error) {
      return { ok: false, problem: `持久记录读不出来（${String(error?.message ?? error)}）：状态未知，不按空范围处理` }
    }
    const state = validStateOf(parsed, fixedInstallation)
    if (state === null) {
      return { ok: false, problem: '持久记录损坏或属于另一个安装：状态未知，不按空范围处理' }
    }
    return { ok: true, state, missing: false }
  }

  /** Write one state document atomically: a temp file beside the state file, then one rename. */
  function writeState(state) {
    const temp = `${statePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(state))
      renameSync(temp, statePath)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* the temp file may not exist */ }
      throw error
    }
  }

  /** Acquire the cross-process lock, run one synchronous read-modify-write, release it. */
  async function withLock(mutator) {
    const deadline = Date.now() + waitMs
    let fd = null
    const token = randomUUID()
    while (fd === null) {
      try {
        fd = openSync(lockPath, 'wx')
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: nowIso(now) }))
        } catch (writeError) {
          // We exclusively created this file: removing our own incomplete lock is safe.
          try { closeSync(fd) } catch { /* already closed */ }
          fd = null
          try { unlinkSync(lockPath) } catch { /* leave an unremovable lock for the operator */ }
          throw writeError
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        // An existing lock is never stolen: a same PID does not prove no owner (PID reuse), a lock whose
        // JSON is not complete yet, an unreadable lock and an old mtime are all "ownership unknown".
        // The writer waits for the owner to release it; at the deadline the write is refused.
        if (Date.now() > deadline) {
          return {
            ok: false,
            problem: '持久记录写入锁仍被占用（另一个写入未结束，或上次异常退出遗留了锁）：不能偷占，状态未知，本次未写入'
          }
        }
        await sleep(retryMs)
      }
    }
    try {
      const loaded = readStateSync()
      if (!loaded.ok) return { ok: false, problem: loaded.problem }
      const outcome = mutator(loaded.state)
      writeState(loaded.state)
      return outcome
    } catch (error) {
      return { ok: false, problem: `持久记录写入失败（${String(error?.message ?? error)}）：状态未知` }
    } finally {
      try { closeSync(fd) } catch { /* closing an already closed handle is harmless */ }
      try {
        const held = JSON.parse(readFileSync(lockPath, 'utf8'))
        // Release only the very lock this writer created: an unreadable lock, or one carrying another
        // token, is left untouched instead of deleting somebody else's lock.
        if (textOf(held?.token) === token) unlinkSync(lockPath)
      } catch { /* unreadable or already gone: never delete a lock this writer cannot prove is its own */ }
    }
  }

  /**
   * Serialize one mutation in this process and across processes.
   * @param mutator - synchronous function receiving the state; its return value is passed through
   * @returns the mutator's result, or `{ ok: false, problem }` when the lock or file failed
   */
  function mutate(mutator) {
    const previous = WRITE_QUEUES.get(statePath) ?? Promise.resolve()
    const run = previous.then(() => withLock(mutator))
    const chain = run.then(() => {}, () => {})
    WRITE_QUEUES.set(statePath, chain)
    chain.then(() => {
      if (WRITE_QUEUES.get(statePath) === chain) WRITE_QUEUES.delete(statePath)
    })
    return run
  }

  return { storageDir: dir, statePath, readStateSync, mutate }
}

/**
 * The operation id one journal entry belongs to: the host `operation.id` or the legacy `operationId`
 * field of an old record.
 */
function journalOperationIdOf(entry) {
  if (!isPlainObject(entry)) return ''
  return textOf(entry.operation?.id) || textOf(entry.operationId)
}

/**
 * Whether the append-only journal has revoked/closed, or left unsettled, the start confirmation of
 * `operationId`.
 *
 * The journal is append-only across grants of one `(moduleRef, planGeneration)` scope, so a historical
 * revocation from an earlier grant must not permanently poison a later, re-confirmed start
 * confirmation. The single rule shared by the evidence query and the live authority is:
 *  - `closed` stays terminal for the whole plan generation wherever it appears;
 *  - every other fatal fact only counts when it is positioned after the effective start
 *    confirmation's anchor entry or directly names that operation id.
 * The anchor is the earliest entry of an allowed anchor kind belonging to the effective start
 * confirmation, matched by operation id: `native-executor` for a single-root native binding, and the
 * legacy `confirmation` / `execution-root` / `grant:start-confirmation` kinds for reading old records.
 * A caller that judges a native binding passes `{ anchorKinds: ['native-executor'] }`, so a stale old
 * entry with the same operation id can never stand in for (or hide the absence of) the native binding.
 * Fatal facts are `revoke`, `revoke-unpersisted`, `root-unknown`, and an `operation-pending` whose
 * operation has no `operation-resolved` entry anywhere in the scope journal.
 * An unreadable/empty journal, an entry that is not an object or a missing anchor fails closed.
 * @param entries - the scope's append-only journal entries, oldest first
 * @param operationId - the effective start confirmation's operation id
 * @param options - `{ anchorKinds? }`: which entry kinds may anchor this grant (default: all known kinds)
 * @returns true when the effective grant is dead/unsettled and must not be used
 */
export function journalUnsettledForGrantOf(entries, operationId, options = {}) {
  if (!Array.isArray(entries)) return true
  if (entries.some((entry) => !isPlainObject(entry))) return true
  if (entries.some((entry) => textOf(entry.kind) === 'closed')) return true
  const requested = Array.isArray(options?.anchorKinds) && options.anchorKinds.length > 0
    ? options.anchorKinds
    : GRANT_ANCHOR_KINDS
  const anchorKinds = new Set(requested.map(textOf).filter((kind) => kind !== ''))
  const op = textOf(operationId)
  const resolved = new Set()
  for (const entry of entries) {
    if (textOf(entry.kind) !== 'operation-resolved') continue
    const id = textOf(entry.operation?.id)
    if (id !== '') resolved.add(id)
  }
  const fatalFact = (kind, id) => {
    if (kind === 'revoke' || kind === 'revoke-unpersisted' || kind === 'root-unknown') return true
    if (kind === 'operation-pending') {
      const pendingId = textOf(id)
      return pendingId === '' || !resolved.has(pendingId)
    }
    return false
  }
  if (op === '') {
    // No effective confirmation to position against: fail closed on any revocation/unsettled fact.
    for (const entry of entries) {
      if (fatalFact(textOf(entry.kind), journalOperationIdOf(entry))) return true
    }
    return false
  }
  let anchor = -1
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!anchorKinds.has(textOf(entry.kind))) continue
    if (journalOperationIdOf(entry) === op) {
      anchor = index
      break
    }
  }
  if (anchor < 0) return true
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const kind = textOf(entry.kind)
    const id = journalOperationIdOf(entry)
    const targets = id === op
    const after = index > anchor
    if (!targets && !after) continue
    if (fatalFact(kind, id)) return true
  }
  return false
}

/**
 * The trusted persistent record port of one installation: held operations and the append-only journal.
 * The shape is the one the single-root product host and the evidence queries call.
 * @param options - `{ storageDir?, store?, installation, now? }`
 * @returns `{ acquire, revoke, current, currentSync, append, entries }`
 */
export function createHoldAuthority({
  storageDir = '', store = null, installation, now = () => new Date().toISOString(),
  lockWaitMs = LOCK_WAIT_MS, lockRetryMs = LOCK_RETRY_MS
} = {}) {
  const fixedInstallation = installationOf(installation)
  if (fixedInstallation === null) throw new Error('持久记录端口需要合法的安装身份')
  const durable = isPlainObject(store) && typeof store.mutate === 'function'
    ? store
    : createDurableStore({ storageDir, installation: fixedInstallation, now, lockWaitMs, lockRetryMs })

  const checkInstallation = (given) => sameInstallation(given, fixedInstallation)

  function scopesOf(state) {
    return isPlainObject(state.scopes) ? state.scopes : {}
  }

  function rememberScope(state, scope) {
    const key = scopeKeyOf(scope)
    if (!isPlainObject(state.scopes)) state.scopes = {}
    state.scopes[key] = { ...scope }
  }

  /**
   * The held operations of one scope, exactly as they were persisted. No execution root is paired or
   * resolved here any more: the old dual-root association is history only and never grants anything.
   */
  function heldOf(state, scope) {
    const key = scopeKeyOf(scope)
    const list = Array.isArray(state.holds[key]) ? state.holds[key] : []
    return list.filter(isPlainObject).map(clone)
  }

  /** Whether a directory appears in the module directories of one scope's removed holds. */
  function revokeModuleEvidence(state, dirs, at) {
    if (dirs.size === 0) return
    for (const approval of Object.values(state.approvals)) {
      if (!isPlainObject(approval) || textOf(approval.revokedAt) !== '') continue
      if (dirs.has(dirKeyOf(approval.moduleDir))) approval.revokedAt = at
    }
    for (const evidence of Object.values(state.consentEvidence)) {
      if (!isPlainObject(evidence) || textOf(evidence.revokedAt) !== '') continue
      const dir = dirKeyOf(evidence?.facts?.moduleDir ?? evidence?.moduleDir)
      if (dir !== '' && dirs.has(dir)) evidence.revokedAt = at
    }
  }

  /** Whether the scope journal still leaves the start confirmation of `operationId` in force. */
  function scopeUnsettledOf(journal, operationId, options = {}) {
    return journalUnsettledForGrantOf(journal, operationId, options)
  }

  /**
   * The executor binding of one active start confirmation, read from the append-only journal.
   *
   * The single-root native team binds the approving technical root and one named direct child as the
   * execution Lead with a `native-executor` entry of the same operation. Only the newest entry for a
   * hold id counts, and the root id falls back to the hold's approving root, exactly like
   * `nativeBindingsOf` in native-access.js. Without that entry the hold is an old dual-root
   * authorization: read-only history, never an active binding.
   */
  function nativeExecutorOf(journal, operationId, holdRootId) {
    if (!Array.isArray(journal)) return null
    for (let index = journal.length - 1; index >= 0; index -= 1) {
      const entry = journal[index]
      if (!isPlainObject(entry) || textOf(entry.kind) !== 'native-executor') continue
      if (textOf(entry.operation?.id) !== operationId) continue
      const rootId = textOf(entry.rootId) || textOf(holdRootId)
      const executorName = textOf(entry.executorName)
      const executorId = textOf(entry.executorId)
      if (rootId === '' || executorName === '' || executorId === '') return null
      return { executorName, executorId, executorPath: textOf(entry.executorPath), rootId }
    }
    return null
  }

  /** The native executor bindings of one scope's start confirmations, keyed by hold id. */
  function executorsOf(state, scope) {
    const key = scopeKeyOf(scope)
    const journal = Array.isArray(state.journal[key]) ? state.journal[key] : []
    const holds = Array.isArray(state.holds[key]) ? state.holds[key] : []
    const table = {}
    for (const hold of holds) {
      if (!isPlainObject(hold) || textOf(hold.kind) !== 'start-confirmation') continue
      const id = textOf(hold.id)
      if (id === '') continue
      const executor = nativeExecutorOf(journal, id, textOf(hold.subject?.rootId))
      if (executor !== null) table[id] = { ...executor }
    }
    return table
  }

  /**
   * The currently active start confirmations of the single-root native team and their executor
   * bindings: a settled scope, an active `start-confirmation` hold whose moduleRef matches its module
   * directory and plan generation, and a durable `native-executor` journal entry of the same operation
   * (paired by the same rule as `nativeBindingsOf`). Old dual-root records without that binding are not
   * reported as active, so they stay read-only history and are never taken over.
   * @returns `{ held, executors }`; `executors` is keyed by the held operation id
   */
  function activeStartConfirmationsOf(state) {
    const scopes = scopesOf(state)
    const active = []
    const executors = {}
    const seen = new Set()
    for (const [key, scopeValue] of Object.entries(scopes)) {
      const scope = scopeOf(scopeValue)
      if (scope === null || scopeKeyOf(scope) !== key) continue
      const journal = Array.isArray(state.journal[key]) ? state.journal[key] : []
      const holds = Array.isArray(state.holds[key]) ? state.holds[key] : []
      for (const hold of holds) {
        if (!isPlainObject(hold) || textOf(hold.kind) !== 'start-confirmation') continue
        if (textOf(hold.state) !== 'active') continue
        const id = textOf(hold.id)
        if (id === '' || seen.has(id)) continue
        // A native binding is anchored only by its own `native-executor` entry: an old
        // `confirmation` / `execution-root` / `grant:start-confirmation` entry with the same operation
        // id can neither activate it nor anchor it. Revocation/closure checks stay in force.
        if (scopeUnsettledOf(journal, id, { anchorKinds: NATIVE_ANCHOR_KINDS })) continue
        const moduleDirKey = dirKeyOf(hold.moduleDir)
        if (moduleDirKey === '' || textOf(scope.moduleRef) !== moduleDirKey) continue
        const executor = nativeExecutorOf(journal, id, textOf(hold.subject?.rootId))
        if (executor === null) continue
        seen.add(id)
        active.push({
          id,
          kind: 'start-confirmation',
          scope: { ...scope },
          moduleDir: textOf(hold.moduleDir),
          sliceId: hold.sliceId ?? null,
          subject: { rootId: executor.rootId, sessionId: textOf(hold.subject?.sessionId) },
          version: Number.isSafeInteger(hold.version) ? hold.version : null,
          state: 'active',
          executor: { ...executor }
        })
        executors[id] = { ...executor }
      }
    }
    return { held: active, executors }
  }

  return {
    /**
     * Atomically add one held operation; a duplicate operation id is refused, never added twice.
     * @param args - `{ installation, scope, operation: { id, kind }, kind, version, subject, moduleDir, sliceId, project }`
     * @returns `{ ok, held, record? }` or `{ ok: false, duplicate?, problem }`
     */
    async acquire(args = {}) {
      try {
        if (!checkInstallation(args.installation)) return { ok: false, problem: '持久记录端口收到另一个安装的持有请求' }
        const scope = scopeOf(args.scope)
        if (scope === null) return { ok: false, problem: '持有请求没有写明模块与计划代次' }
        const operation = isPlainObject(args.operation) ? args.operation : {}
        const id = textOf(operation.id)
        if (id === '') return { ok: false, problem: '持有请求没有写明操作编号' }
        const kind = textOf(args.kind) || textOf(operation.kind)
        if (kind === '') return { ok: false, problem: '持有请求没有写明操作类型' }
        const moduleDir = textOf(args.moduleDir)
        if (moduleDir === '') return { ok: false, problem: '持有请求没有写明模块目录' }
        return await durable.mutate((state) => {
          const key = scopeKeyOf(scope)
          const list = Array.isArray(state.holds[key]) ? state.holds[key] : []
          if (list.some((item) => isPlainObject(item) && textOf(item.id) === id)) {
            return { ok: false, duplicate: true, problem: `操作 ${id} 已经被持久记录持有：同一操作编号不能重复持有` }
          }
          // One Slice has at most one active start confirmation in this scope: the check runs inside the
          // very same locked mutation, so two roots that both passed the host's pre-check cannot write
          // two active grants. An existing hold counts even before its native-executor journal entry is
          // appended (that append happens right after this acquire).
          if (kind === 'start-confirmation') {
            const wantedSlice = textOf(args.sliceId)
            const existing = list.find((item) => isPlainObject(item)
              && textOf(item.kind) === 'start-confirmation'
              && (textOf(item.state) === '' || textOf(item.state) === 'active')
              && (wantedSlice === '' || textOf(item.sliceId) === '' || textOf(item.sliceId) === wantedSlice))
            if (existing !== undefined) {
              return {
                ok: false,
                duplicate: true,
                conflict: 'start-confirmation',
                problem: `这个范围的片 ${wantedSlice || textOf(existing.sliceId) || '（未写片号）'} 已经有生效的开工确认`
                  + `（${textOf(existing.id)}）：同一片不能并发签发第二份，需先撤销原确认`
              }
            }
          }
          const record = {
            id,
            kind,
            scope: { ...scope },
            moduleDir,
            sliceId: textOf(args.sliceId) === '' ? null : textOf(args.sliceId),
            subject: {
              rootId: textOf(args?.subject?.rootId),
              sessionId: textOf(args?.subject?.sessionId)
            },
            executionRootId: null,
            version: Number.isSafeInteger(args.version) ? args.version : null,
            at: nowIso(now),
            state: 'active',
            project: isPlainObject(args.project) ? clone(args.project) : {}
          }
          state.holds[key] = [...list, record]
          rememberScope(state, scope)
          return { ok: true, held: true, record: clone(record) }
        })
      } catch (error) {
        return { ok: false, problem: `持有请求没有完成（${String(error?.message ?? error)}）` }
      }
    },

    /**
     * Revoke the named operations of one scope (all held operations when the list is empty). Only an
     * explicit module-wide revocation (`moduleEvidence: true`) also invalidates the P4 approvals and
     * consent evidence bound to the revoked holds' module directories; a single-operation compensation
     * revoke removes just that held operation and leaves the project's approvals retryable.
     * @param args - `{ installation, scope, operations, at?, moduleEvidence? }`
     * @returns `{ ok, revoked: [ids], scope }`
     */
    async revoke(args = {}) {
      try {
        if (!checkInstallation(args.installation)) return { ok: false, problem: '持久记录端口收到另一个安装的撤销请求' }
        const scope = scopeOf(args.scope)
        if (scope === null) return { ok: false, problem: '撤销请求没有写明模块与计划代次' }
        const wanted = Array.isArray(args.operations) ? args.operations.map(textOf).filter((id) => id !== '') : []
        const at = textOf(args.at) || nowIso(now)
        const moduleEvidence = args?.moduleEvidence === true || args?.revokeEvidence === true
        return await durable.mutate((state) => {
          const key = scopeKeyOf(scope)
          const list = Array.isArray(state.holds[key]) ? state.holds[key] : []
          const removed = wanted.length === 0
            ? list
            : list.filter((item) => isPlainObject(item) && wanted.includes(textOf(item.id)))
          const removedIds = removed.map((item) => textOf(item.id))
          state.holds[key] = list.filter((item) => !removed.includes(item))
          const dirs = new Set(removed.map((item) => dirKeyOf(item?.moduleDir)).filter((dir) => dir !== ''))
          if (moduleEvidence) revokeModuleEvidence(state, dirs, at)
          return { ok: true, revoked: removedIds, scope: { ...scope }, at }
        })
      } catch (error) {
        return { ok: false, problem: `撤销没有完成（${String(error?.message ?? error)}）` }
      }
    },

    /**
     * Read the held operations of one scope from the durable record, with the native executor binding
     * of each start confirmation when one exists (old dual-root pairing fields are never resolved).
     * @param args - `{ installation, scope }`
     * @returns `{ ok, held, scope, executors }`
     */
    async current(args = {}) {
      try {
        if (!checkInstallation(args.installation)) return { ok: false, problem: '持久记录端口收到另一个安装的读取请求' }
        const scope = scopeOf(args.scope)
        if (scope === null) return { ok: false, problem: '读取请求没有写明模块与计划代次' }
        const loaded = durable.readStateSync()
        if (!loaded.ok) return { ok: false, problem: loaded.problem }
        const held = heldOf(loaded.state, scope)
        return { ok: true, held, scope: { ...scope }, executors: executorsOf(loaded.state, scope) }
      } catch (error) {
        return { ok: false, problem: `读取没有完成（${String(error?.message ?? error)}）` }
      }
    },

    /**
     * Synchronous read of the held operations, used by the last check inside a module write. It reads
     * the state file at this very moment and never returns a promise.
     * @param args - `{ installation, scope? }` or `{ installation, all: true }`
     * @returns `{ ok, held, scope, executors }` for one scope; with `all: true` the currently active
     *   single-root start confirmations that carry a matching `native-executor` binding, `executors`
     *   keyed by hold id, and `all: true, complete: true` (old dual-root records are never reported as
     *   active); without a scope or `all` an explicitly incomplete
     *   `{ ok: true, all: false, complete: false, held: [], executors: {} }`; a damaged record or
     *   another installation is `{ ok: false, problem }` (never an empty valid set)
     */
    currentSync(args = {}) {
      try {
        if (!checkInstallation(args?.installation)) return { ok: false, problem: '持久记录端口收到另一个安装的读取请求' }
        const loaded = durable.readStateSync()
        if (!loaded.ok) return { ok: false, problem: loaded.problem }
        if (args?.all === true) {
          const { held, executors } = activeStartConfirmationsOf(loaded.state)
          return { ok: true, all: true, complete: true, held, executors }
        }
        if (args?.scope === undefined || args?.scope === null) {
          return { ok: true, all: false, complete: false, held: [], executors: {} }
        }
        const scope = scopeOf(args.scope)
        if (scope === null) return { ok: false, problem: '读取请求没有写明模块与计划代次' }
        const held = heldOf(loaded.state, scope)
        return { ok: true, held, scope: { ...scope }, executors: executorsOf(loaded.state, scope) }
      } catch (error) {
        return { ok: false, problem: `读取没有完成（${String(error?.message ?? error)}）` }
      }
    },

    /**
     * Append one association fact to the durable journal of a scope.
     * @param args - `{ installation, scope, entry }`
     * @returns `{ ok, scope }`
     */
    async append(args = {}) {
      try {
        if (!checkInstallation(args.installation)) return { ok: false, problem: '持久记录端口收到另一个安装的追加请求' }
        const scope = scopeOf(args.scope)
        if (scope === null) return { ok: false, problem: '追加请求没有写明模块与计划代次' }
        if (!isPlainObject(args.entry)) return { ok: false, problem: '追加请求没有给出结构化条目' }
        const entry = { ...clone(args.entry), scope: { ...scope } }
        return await durable.mutate((state) => {
          const key = scopeKeyOf(scope)
          const list = Array.isArray(state.journal[key]) ? state.journal[key] : []
          state.journal[key] = [...list, entry]
          rememberScope(state, scope)
          return { ok: true, scope: { ...scope } }
        })
      } catch (error) {
        return { ok: false, problem: `追加没有完成（${String(error?.message ?? error)}）` }
      }
    },

    /**
     * Read the durable journal of one scope, or every scope's journal for the cold-start restore.
     * @param args - `{ installation, scope?, all? }`
     * @returns `{ ok, entries, scope }` or `{ ok, all: true, complete: true, scopes, entries }`
     */
    async entries(args = {}) {
      try {
        if (!checkInstallation(args.installation)) return { ok: false, problem: '持久记录端口收到另一个安装的读取请求' }
        const loaded = durable.readStateSync()
        if (!loaded.ok) return { ok: false, problem: loaded.problem }
        const state = loaded.state
        if (args.all === true) {
          const moduleDirs = new Set()
          const scopes = Object.values(scopesOf(state)).filter(isPlainObject).map((scope) => {
            const copy = clone(scope)
            const key = scopeKeyOf(scopeOf(scope) ?? { moduleRef: '', planGeneration: 0 })
            const holds = Array.isArray(state.holds[key]) ? state.holds[key] : []
            const dirs = [...new Set(holds.map((hold) => textOf(hold?.moduleDir)).filter((dir) => dir !== ''))]
            for (const dir of dirs) moduleDirs.add(dir)
            copy.moduleDirs = dirs
            return copy
          })
          const entries = []
          for (const list of Object.values(state.journal)) {
            if (Array.isArray(list)) entries.push(...list.map(clone))
          }
          return { ok: true, all: true, complete: true, scopes, entries, moduleDirs: [...moduleDirs] }
        }
        const scope = scopeOf(args.scope)
        if (scope === null) return { ok: false, problem: '读取请求没有写明模块与计划代次' }
        const key = scopeKeyOf(scope)
        const list = Array.isArray(state.journal[key]) ? state.journal[key] : []
        return { ok: true, entries: list.map(clone), scope: { ...scope } }
      } catch (error) {
        return { ok: false, problem: `读取没有完成（${String(error?.message ?? error)}）` }
      }
    }
  }
}
