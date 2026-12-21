import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, statSync } from 'node:fs'
import { mkdir, readFile, rm, rmdir, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  ATOMIC_EXCLUSIVE_UNSUPPORTED, discardPreparedFile, pathKey, prepareTextFile, writeJsonAtomic,
  writeTextAtomic, writeTextExclusive
} from './fs-utils.js'
import { renderModuleDoc } from './module-doc.js'
import { suspensionStateOf } from './delivery-suspension.js'

/** File name of the module document (the state source). */
export const MODULE_FILE = 'module.json'
/** File name of the generated, human-facing module page. */
export const MODULE_DOC = 'module.md'
/** Name of the file that marks the write lock of one module or snapshot directory. */
export const MODULE_LOCK = '.module.lock'

const OWNER_FILE = 'owner.json'
const RECLAIM_SUFFIX = '.reclaim'
const PREFIX = 'slice_module：'

/** Per-directory update queues; one update at a time per module directory. */
const queues = new Map()

/**
 * How long a writer waits for the lock before giving up, and how often a holder renews its lease.
 * The wait is deliberately bounded: a holder that is alive, or whose state cannot be judged, is
 * never taken over, so waiting longer would only hide a lock that needs a person to look at it.
 */
const LOCK_WAIT_MS = 40_000
const LOCK_LEASE_MS = 20_000
const LOCK_BACKOFF_MS = 20
const LOCK_BACKOFF_MAX_MS = 250

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read one lock timing from the environment, so a test or a child process can shrink it. */
function timingOf(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function lockTiming() {
  return {
    waitMs: timingOf('SLICE_MODULE_LOCK_WAIT_MS', LOCK_WAIT_MS),
    leaseMs: timingOf('SLICE_MODULE_LOCK_STALE_MS', LOCK_LEASE_MS),
    backoffMs: timingOf('SLICE_MODULE_LOCK_BACKOFF_MS', LOCK_BACKOFF_MS)
  }
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** Length of the next wait, growing a little so two waiters do not keep colliding. */
function nextBackoff(current, cap) {
  return Math.min(cap, Math.max(1, Math.round(current * 1.6)))
}

/**
 * Read and parse `module.json`.
 * @param moduleDir - absolute module directory
 * @returns the parsed module document
 */
export async function readModule(moduleDir) {
  const file = join(moduleDir, MODULE_FILE)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`${PREFIX}${moduleDir} 里还没有 ${MODULE_FILE}，请先调用 init`)
    }
    throw error
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`${PREFIX}${file} 不是合法 JSON，可能被别的程序写坏了`)
  }
  if (!isPlainObject(value)) {
    throw new Error(`${PREFIX}${file} 的内容必须是一个对象`)
  }
  return value
}

/**
 * Whether a `module.json` read back from disk is exactly the document that was written.
 * @param stored - the document read back
 * @param draft - the document the write meant to store
 * @returns true when nothing differs
 */
function sameModuleDocument(stored, draft) {
  try {
    return JSON.stringify(stored) === JSON.stringify(draft)
  } catch {
    return false
  }
}

/**
 * Regenerate `module.md` from the module document. The document is the state
 * source, so a failed page write only becomes a warning for the caller.
 * @param moduleDir - absolute module directory
 * @param module - the module document already saved
 * @returns null on success, or a Chinese warning sentence
 */
async function writeModuleDoc(moduleDir, module) {
  try {
    await writeTextAtomic(join(moduleDir, MODULE_DOC), renderModuleDoc(module), 'utf8')
    return null
  } catch (error) {
    const reason = error?.code ?? error?.message ?? '未知错误'
    return `状态已经保存，但 ${MODULE_DOC} 没更新（${reason}），下次写入会重新生成`
  }
}

/**
 * The public warning channel of every action: `docWarning` is what all callers already show, so the
 * lock cleanup result is folded into it instead of adding a field every call site would have to learn.
 * The same sentence twice is only shown once.
 * @param docWarning - warning about the derived page, if any
 * @param lockWarnings - warnings collected while releasing directory locks
 * @returns `{ docWarning, lockWarning }`
 */
function publicWarnings(docWarning, lockWarnings) {
  const seen = []
  const lockOnly = []
  for (const item of Array.isArray(lockWarnings) ? lockWarnings : []) {
    if (typeof item !== 'string' || item === '') continue
    lockOnly.push(item)
  }
  for (const item of [docWarning, ...lockOnly]) {
    if (typeof item !== 'string' || item === '') continue
    if (seen.includes(item)) continue
    seen.push(item)
  }
  return {
    // One public channel: every caller already shows `docWarning`, so the same sentence is never offered
    // twice through a second field. `lockWarning` only names the lock part, and only when it is different
    // from what is already in `docWarning`.
    docWarning: seen.length > 0 ? seen.join('；') : null,
    lockWarning: lockOnly.length > 0 ? lockOnly.join('；') : null
  }
}

/** A fresh owner record. The token is the identity of one lock generation. */
function newOwnerRecord() {
  return {
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    time: new Date().toISOString()
  }
}

/**
 * What one lock path currently says. Both shapes are understood: the current one is a file holding
 * the owner record itself, and a directory with `owner.json` inside is still read (older sessions and
 * hand-made recovery notes use that shape). A lock with no readable owner record is still a lock.
 * @param lockPath - absolute path of the lock
 * @returns `{ present, owner, ageMs, kind, size }`
 */
async function lockStateOf(lockPath) {
  let info
  try {
    info = await stat(lockPath)
  } catch {
    return { present: false, owner: null, ageMs: 0, kind: null, size: 0 }
  }
  const kind = info.isDirectory() ? 'directory' : 'file'
  const recordPath = kind === 'directory' ? join(lockPath, OWNER_FILE) : lockPath
  let owner = null
  try {
    const parsed = JSON.parse(await readFile(recordPath, 'utf8'))
    if (isPlainObject(parsed)) owner = parsed
  } catch {
    owner = null
  }
  return { present: true, owner, ageMs: Math.max(0, Date.now() - info.mtimeMs), kind, size: info.size ?? 0 }
}

/**
 * Whether the process named in a lock record is known to be gone. Only a record written on this
 * machine can be judged: a process on another machine is unreachable from here, so nothing may be
 * concluded about it.
 * @param owner - the parsed owner record, if any
 * @returns true only when the recorded process surely does not exist
 */
function ownerIsGone(owner) {
  if (!isPlainObject(owner)) return false
  if (String(owner.host ?? '') !== hostname()) return false
  const pid = Number(owner.pid)
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

/**
 * Whether a lock may be taken over. A holder that surely died is recovered at once; anything else —
 * a living process, a process on another machine, or a record that cannot be read at all — is never
 * taken over by guessing. Age alone is not evidence that nobody is writing: a holder whose process
 * was paused for longer than the lease is still holding the lock and still writing with it.
 * @param state - value of `lockStateOf`
 * @returns true when the lock surely belongs to nobody any more
 */
function lockIsDead(state) {
  if (!state.present) return false
  return ownerIsGone(state.owner)
}

/** Whether two lock records name the same generation. */
function sameOwner(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return left === right
  return String(left.token ?? '') === String(right.token ?? '')
}

/** Human-facing description of whoever holds a lock, for the error text. */
function describeHolder(state, lockPath) {
  if (!state.present) return `锁已经不在 ${lockPath}`
  if (!isPlainObject(state.owner)) {
    return `锁 ${lockPath} 里没有能读出来的持有者记录（${state.kind}，${Math.round(state.ageMs / 1000)} 秒前动过）`
  }
  const parts = [
    `进程 ${String(state.owner.pid ?? '未知')}`,
    `主机 ${String(state.owner.host ?? '未知')}`,
    `从 ${String(state.owner.time ?? '时间未知')} 开始`
  ]
  return parts.join('，')
}

/**
 * The error a waiter gets when a lock it may not take over does not go away. It has to say who holds
 * the lock and what a person can do about it, because the alternative — taking the lock anyway —
 * would let two sessions write the same state.
 * @param directory - directory whose lock is busy
 * @param lockPath - absolute path of the lock
 * @param state - what `lockStateOf` last saw
 * @param waitMs - how long the waiter waited
 * @returns an Error with a Chinese message
 */
async function lockBusyError(directory, lockPath, waitMs) {
  const state = await lockStateOf(lockPath)
  const gatePath = `${lockPath}${RECLAIM_SUFFIX}`
  const gatePresent = await pathPresent(gatePath)
  const lines = [
    `${PREFIX}${directory} 的写入锁被占着，等了 ${waitMs} 毫秒还是没拿到（${describeHolder(state, lockPath)}）。这次没有写回。`
  ]
  if (gatePresent) {
    // The reclaim gate is never taken over: an interrupted recovery looks exactly like a running one,
    // and guessing which one it is would let two sessions repair the same lock.
    lines.push(`还有一个「回收死锁」用的门没清掉：${gatePath}。这通常是上次回收被中断留下的。`)
    lines.push(`插件不会猜它是不是还有人在用。先确认所有会话都已经不在写这个模块（关掉其它窗口、确认没有后台任务），再人工删掉 ${gatePath} 这个目录，然后重试。`)
    return new Error(lines.join(String.fromCharCode(10)))
  }
  if (isPlainObject(state.owner) && !ownerIsGone(state.owner)) {
    lines.push('拿锁的进程还活着，插件不会抢活着的持有者的锁；等它跑完再试一次。')
  } else {
    lines.push('锁的归属看不出来，插件不会在看不出来的时候抢锁；先确认没有会话在写这个模块，再人工删掉上面那个锁文件后重试。')
  }
  lines.push(`确认没有别的会话在写之后再动手：删掉 ${lockPath}（如果是目录就整个删掉）就可以继续；不确定就别删，先问用户。`)
  return new Error(lines.join(String.fromCharCode(10)))
}

/** Whether a path exists at all, without caring what it is. */
async function pathPresent(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/**
 * Try to become the only session reclaiming a dead lock.
 *
 * The gate is a directory created exclusively: `mkdir` is atomic, so exactly one session can hold it,
 * and it holds nothing but the files that session wrote. It is never taken over by age or by pid — a
 * gate left behind by an interrupted recovery therefore stops every later recovery instead of being
 * guessed away, and the error a waiter gets names it and the step a person has to take after making
 * sure every writer really stopped.
 * @param lockPath - absolute path of the busy lock
 * @returns `{ directory, marker }` when this call holds the gate, or null when somebody else does
 */
async function openReclaimGate(lockPath) {
  const directory = `${lockPath}${RECLAIM_SUFFIX}`
  try {
    await mkdir(directory)
  } catch (error) {
    if (error?.code === 'EEXIST') return null
    throw error
  }
  // The marker name carries this generation's token, so releasing the gate can only ever remove this
  // session's own file: a name that belongs to another generation is never unlinked by this call.
  const token = randomUUID()
  const marker = join(directory, `holder-${token}.json`)
  try {
    await writeFile(marker, `${JSON.stringify({ ...newOwnerRecord(), token })}
`, 'utf8')
  } catch (error) {
    await rmdir(directory).catch(() => {})
    throw error
  }
  return { directory, marker }
}

/**
 * Release a reclaim gate. Only this session's own marker is removed, and the directory is removed with
 * `rmdir`, which refuses to take anything but an empty directory: another generation's gate can never
 * be deleted by this call, and there is no read-then-delete step on a shared name.
 * @param gate - `{ directory, marker }` from `openReclaimGate`
 * @returns null on success, or a Chinese warning sentence
 */
async function closeReclaimGate(gate) {
  let warning = null
  try {
    await unlink(gate.marker)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      warning = `回收用的门没有清干净（${gate.marker}：${error?.code ?? error?.message ?? '未知错误'}），`
        + '确认没有别的会话在写之后人工删掉它'
    }
  }
  try {
    await rmdir(gate.directory)
  } catch (error) {
    if (error?.code === 'ENOENT') return warning
    if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') {
      return `回收用的门 ${gate.directory} 里还有别的会话留下的东西，这次没有动它；`
        + '确认没有别的会话在写之后人工处理'
    }
    warning ??= `回收用的门没能删掉（${gate.directory}：${error?.code ?? error?.message ?? '未知错误'}），`
      + '确认没有别的会话在写之后人工删掉它'
  }
  return warning
}

/**
 * Take over a lock left behind by a process that surely died.
 *
 * Only a holder that surely died is taken over, and the whole takeover happens under the exclusive
 * reclaim gate: the lock is judged again while the gate is held, and then deleted **once** by its
 * shared name. That single delete is safe because the shared name can only become free through this
 * delete — a writer publishes the lock with an exclusive create, so it can never replace a lock that is
 * still there. There is no rename to a tombstone and no restoring of a moved lock: a lock that was
 * never moved cannot be put back over a newer generation, and no moment exists in which the shared
 * name is free but a repair is still pending.
 *
 * After the delete this call only competes for the shared name like any other writer. If somebody else
 * wins that race, this call has nothing left to do: it must not delete or move the winner's lock.
 * @param lockPath - absolute path of the busy lock
 * @returns `{ gateBusy, removed, warning }`
 */
async function reclaimDeadLock(lockPath) {
  const gate = await openReclaimGate(lockPath)
  if (gate === null) return { gateBusy: true, removed: false, warning: null }
  let removed = false
  let warning = null
  let unknownShape = null
  try {
    const judged = await lockStateOf(lockPath)
    // Only the shape this version publishes can be removed in one atomic step. A directory at the lock
    // path is something older sessions or a person left behind: the plugin does not know how to take it
    // away without a multi-step delete, so it is reported and left for a person instead of being
    // guessed at.
    if (judged.present && judged.kind === 'file' && lockIsDead(judged)) {
      try {
        await unlink(lockPath)
        removed = true
      } catch (error) {
        // ENOENT means another path already cleared it; anything else is a real IO problem and has to
        // be reported instead of being swallowed into "nothing to do".
        if (error?.code !== 'ENOENT') throw error
      }
    }
    if (judged.present && judged.kind !== 'file') {
      unknownShape = `写入锁的位置 ${lockPath} 是个目录而不是插件写的锁文件，插件不会猜里面是什么；`
        + '确认没有会话在写这个模块之后，人工把它整个删掉再重试'
    }
  } finally {
    warning = await closeReclaimGate(gate)
  }
  return { gateBusy: false, removed, warning: [warning, unknownShape].filter((item) => typeof item === 'string' && item !== '').join('；') || null }
}

/**
 * Acquire the write lock of one directory. The lock is a file published with its whole owner record in
 * one atomic, non-overwriting step, so it works across processes and not only inside this one. Only a
 * lock whose owner surely died is taken over; everything else waits for a bounded time and then fails
 * with the steps a person can take.
 * @param directory - absolute path of the module or snapshot directory to lock
 * @returns `{ lockPath, owner, timing, released }`
 */
async function acquireLock(directory) {
  const timing = lockTiming()
  const lockPath = join(directory, MODULE_LOCK)
  const deadline = Date.now() + timing.waitMs
  let backoff = timing.backoffMs
  const warnings = []
  for (;;) {
    const owner = newOwnerRecord()
    try {
      await writeTextExclusive(lockPath, `${JSON.stringify(owner)}
`)
      return { lockPath, owner, timing, released: false, warnings }
    } catch (error) {
      // Failing to publish the lock is always a sign that somebody else is there, and never a reason
      // to give up: `EEXIST` is the normal case, and a lock left as a directory reports `EISDIR`,
      // `ENOTEMPTY` or `EPERM` depending on the platform. The path is looked at as well, because the
      // holder may release between the failed create and this look — that must not turn into an error
      // which skips the revision comparison the waiter came for.
      if (error?.code !== 'EEXIST') {
        const state = await lockStateOf(lockPath)
        if (!state.present) throw error
      }
    }
    const reclaimed = await reclaimDeadLock(lockPath)
    if (reclaimed.warning !== null) warnings.push(reclaimed.warning)
    // A removed lock means the next exclusive create decides who goes first; whoever wins, this call
    // never touches the shared name again.
    if (reclaimed.removed) continue
    if (Date.now() >= deadline) {
      throw await lockBusyError(directory, lockPath, timing.waitMs)
    }
    await sleep(backoff)
    backoff = nextBackoff(backoff, LOCK_BACKOFF_MAX_MS)
  }
}

/**
 * Release a lock this call published. Nothing is moved or restored: the owner record is read, and only
 * when it is still this generation's is the shared name unlinked. A name that already belongs to
 * somebody else is left exactly as it is. This never throws — a lock that cannot be cleaned up must not
 * turn a state write that already happened into a failure — and it always returns a sentence the caller
 * can show when something was left behind.
 * @param lock - `{ lockPath, owner, released }` from `acquireLock`
 * @returns null on success, or a Chinese warning sentence
 */
async function releaseLock(lock) {
  if (lock.released === true) return null
  lock.released = true
  const state = await lockStateOf(lock.lockPath)
  if (!state.present) {
    return `写入锁在收尾前已经不在 ${lock.lockPath} 了（可能有人工恢复），所以这次没有东西可清理；最好确认一下没有别的会话同时在写`
  }
  if (!sameOwner(state.owner, lock.owner)) {
    return `收尾时 ${lock.lockPath} 已经不是这次会话持有的那一把（${describeHolder(state, lock.lockPath)}），所以没有删它；锁的归属要人工看一眼`
  }
  try {
    await unlink(lock.lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return `写入锁没能删掉（${lock.lockPath}：${error?.code ?? error?.message ?? '未知错误'}）；确认没有别的会话在写之后人工删掉它`
  }
  return null
}

/**
 * Renew the lease of a held lock. Only the holder itself does this, and it checks the generation
 * after touching it as well: a lease renewal can never overwrite the record of a newer generation,
 * because it only moves the timestamp of the path and never writes the owner record again.
 * @param lock - `{ lockPath, owner, released }` from `acquireLock`
 * @returns true when the lock is still this session's
 */
async function refreshLock(lock) {
  if (lock.released === true) return false
  const before = await lockStateOf(lock.lockPath)
  if (!before.present) return false
  if (!sameOwner(before.owner, lock.owner)) return false
  const now = new Date()
  try {
    await utimes(lock.lockPath, now, now)
  } catch {
    return false
  }
  const after = await lockStateOf(lock.lockPath)
  if (!after.present) return false
  return sameOwner(after.owner, lock.owner)
}

/**
 * Keep a held lock fresh until the returned function is called. The tick is much shorter than the
 * lease, so a living holder keeps renewing it; an unref'ed timer never keeps the process alive on its
 * own, and `stop` waits for a renewal that is already in flight, so a renewal can never land after the
 * lock was released.
 * @param lock - `{ lockPath, owner, timing, released }` from `acquireLock`
 * @returns `{ stop }` to end the heartbeat
 */
function startHeartbeat(lock) {
  const interval = Math.max(25, Math.floor(lock.timing.leaseMs / 4))
  let pending = null
  let stopping = false
  const timer = setInterval(() => {
    if (stopping || pending !== null) return
    pending = refreshLock(lock).catch(() => false).finally(() => { pending = null })
  }, interval)
  timer.unref?.()
  return {
    async stop() {
      stopping = true
      clearInterval(timer)
      while (pending !== null) await pending
    }
  }
}

/**
 * Check that this session still holds the lock it took, right before the state write it protects.
 * @param lock - `{ lockPath, owner }` from `acquireLock`
 * @throws when the lock at the shared path is no longer this generation
 */
async function assertLockHeld(lock) {
  const state = await lockStateOf(lock.lockPath)
  if (state.present && sameOwner(state.owner, lock.owner)) return
  throw new Error(`${PREFIX}这次写入的锁在收尾前已经不是本会话持有的那一把（${describeHolder(state, lock.lockPath)}），`
    + '为了不让两份状态互相覆盖，这次没有写回；请重新读取状态后再继续')
}

/**
 * Whether this call still owns the lock it took, without throwing. The optional rejection hook uses
 * this to decide whether it may touch artifacts staged by `beforeCommit`: a lock that has already
 * passed to another generation must never be used to roll anything back.
 * @param lock - `{ lockPath, owner }` from `acquireLock`
 * @returns true when the shared lock still carries this generation
 */
async function lockHeldBy(lock) {
  try {
    const state = await lockStateOf(lock.lockPath)
    return state.present && sameOwner(state.owner, lock.owner)
  } catch {
    return false
  }
}

/**
 * Whether this call still owns the lock it took, read synchronously at the moment a caller asks.
 * The rejection hook uses this for its final synchronous gate: a lock generation that has already passed to
 * another writer must never be used to touch an artifact, and the check and the action that follows it have
 * to share one tick without any await in between. The two lock shapes are read the same way as `lockStateOf`.
 * @param lock - `{ lockPath, owner, released }` from `acquireLock`
 * @returns true when the shared lock still carries this generation
 */
function lockStillHeldSync(lock) {
  if (!isPlainObject(lock) || lock.released === true) return false
  try {
    const info = statSync(lock.lockPath)
    const recordPath = info.isDirectory() ? join(lock.lockPath, OWNER_FILE) : lock.lockPath
    const parsed = JSON.parse(readFileSync(recordPath, 'utf8'))
    return isPlainObject(parsed) && sameOwner(parsed, lock.owner)
  } catch {
    return false
  }
}

/**
 * Run `work` while holding the directory lock, with the lock kept fresh for as long as the work
 * takes. Everything that writes one directory goes through here, so the module document and the
 * private snapshot store share one lock protocol instead of two copies of it.
 *
 * The lock is created inside `directory`, so the directory itself may be missing: the lock is what
 * creates it, and the work that then initialises the directory still has to do its own
 * initialisation (creating the lock is not initialising anything else). Failing to release the lock
 * is reported as a warning and never replaces the value the work produced or the error it threw:
 * once the state write happened, a lock cleanup problem cannot make it look like it did not.
 * A warning is always produced, whichever way the work ends: proof that the work succeeded and the
 * lock stayed behind is the case a person most needs to see, and a failed work with a stuck lock needs
 * it just as much. The three cases are worded apart so a reader can tell them apart.
 * @param directory - absolute path of the module or snapshot directory
 * @param work - async function that receives the lock and returns the result of the critical section
 * @param options - `{ onLockWarning }` called with a Chinese sentence when the lock was not released
 * @returns the value `work` returned
 */
export async function withDirectoryLock(directory, work, options = {}) {
  const dir = String(directory ?? '')
  if (dir === '') throw new Error(`${PREFIX}锁的目录不能为空`)
  await mkdir(dir, { recursive: true })
  const lock = await acquireLock(dir)
  const heartbeat = startHeartbeat(lock)
  const report = (warnings) => {
    for (const warning of Array.isArray(warnings) ? warnings : [warnings]) {
      if (typeof warning === 'string' && warning !== '') {
        if (typeof options?.onLockWarning === 'function') options.onLockWarning(warning)
      }
    }
  }
  report(lock.warnings)
  let value
  try {
    value = await work(lock)
  } catch (error) {
    await heartbeat.stop()
    const stuck = await releaseLock(lock)
    const note = stuck === null ? null : `这一步没有成功，而且${stuck}`
    report(note)
    // The failed work keeps its own classification and its own message; the cleanup fact is attached to
    // it as a separate field so a caller can show it without losing what really went wrong.
    if (note !== null && error !== null && typeof error === 'object' && error.lockWarning === undefined) {
      error.lockWarning = note
    }
    throw error
  }
  await heartbeat.stop()
  const stuck = await releaseLock(lock)
  report(stuck === null ? null : `这一步已经完成，但${stuck}`)
  return value
}

/**
 * Errors that mean "the file was busy for a moment", not "the write is impossible". On Windows a
 * reader that holds `module.json` open, or a virus scanner touching it right after it was written,
 * makes the rename fail this way; the failure passes as soon as the other handle is gone.
 */
const TRANSIENT_COMMIT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
/** How often the state write is retried when it only failed because the file was busy. */
const COMMIT_ATTEMPTS = 6
const COMMIT_RETRY_MS = 25

/**
 * Publish one of the prepared documents by replacing `module.json`, and say which one really landed.
 *
 * Every candidate is written to its own temporary file first - created, written, flushed to disk, closed
 * and read back - so by the time anything is chosen all the slow work is done. Then, per attempt and
 * while the directory lock is still held, the caller's `select` runs **synchronously**, the
 * already-prepared file it names is renamed over the target with a **synchronous** rename, and only then
 * does this function await anything again. The irreversible boundary is the start of that rename: a
 * cancellation read by `select` is therefore always still in time, and one that arrives afterwards has
 * arrived after the replacement really started.
 *
 * A failed rename does not mean "nothing happened": the target is read back under the same lock and the
 * outcome is decided from what is really there. If it already equals the document this attempt tried to
 * publish, that document is returned as published and no other candidate is tried - retrying or
 * reselecting there would overwrite a state that is already visible. Only a target that is provably
 * still the document we started from may be retried, and only for a failure that is known to be
 * transient.
 * @param moduleDir - absolute module directory
 * @param original - the document the call started from, used to recognise "nothing happened"
 * @param candidates - function returning the documents that may be published, index order
 * @param select - synchronous function receiving `{ original, candidates }` and returning the index of
 *   the document to publish now; a throw is a refusal, and every prepared temporary file is discarded
 *   before it propagates
 * @param renameImpl - the rename that performs the replacement; overridable so a test can inject the
 *   "the replacement happened but the call reported an error" case that a real filesystem only produces
 *   by accident
 * @param beforeSelect - optional async last evidence check; run after every candidate's temporary file
 *   is prepared and before this attempt's synchronous `select`; a throw discards the prepared files
 * @returns `{ warning, published }`; `published` is the document that is really on disk now
 * @throws an error with `commitState` set to `'rejected'` or `'unknown'`
 */
async function commitModuleFile(
  moduleDir, original, candidates, select, renameImpl = renameSync, beforeSelect = null
) {
  const file = join(moduleDir, MODULE_FILE)
  const list = typeof candidates === 'function' ? candidates() : candidates
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`${PREFIX}${file} 这次没有可以发布的状态，插件内部没有准备好就调用了发布`)
  }
  const pick = typeof select === 'function' ? select : () => 0
  let lastError = null
  for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
    // All the slow work happens here, before anything is chosen: every candidate is on disk as a
    // complete, read-back temporary file.
    const prepared = []
    for (const document of list) {
      try {
        const tempPath = await prepareTextFile(file, `${JSON.stringify(document, null, 2)}
`)
        prepared.push({ document, tempPath })
      } catch (error) {
        for (const item of prepared) discardPreparedFile(item.tempPath)
        const failure = new Error(`${PREFIX}${file} 的新状态没能准备好（${error?.code ?? error?.message ?? '未知错误'}）；这次没有替换任何东西`)
        failure.code = error?.code
        failure.commitState = 'rejected'
        failure.committed = false
        throw failure
      }
    }
    if (typeof beforeSelect === 'function') {
      try {
        await beforeSelect({ original, candidates: list, attempt })
      } catch (error) {
        for (const item of prepared) discardPreparedFile(item.tempPath)
        throw error
      }
    }
    let index
    try {
      index = Number(pick({ original, candidates: list }))
    } catch (error) {
      for (const item of prepared) discardPreparedFile(item.tempPath)
      throw error
    }
    const chosen = prepared[Number.isInteger(index) && index >= 0 && index < prepared.length ? index : 0]
    // The synchronous stretch: the caller has just read the final cancellation, and the next thing that
    // happens is the replacement itself.
    try {
      renameImpl(chosen.tempPath, file)
      for (const item of prepared) if (item !== chosen) discardPreparedFile(item.tempPath)
      return { warning: null, published: chosen.document }
    } catch (error) {
      lastError = error
    }
    for (const item of prepared) discardPreparedFile(item.tempPath)
    // Read back under the lock: a rename that reported an error may still have replaced the file.
    let stored = null
    let readable = true
    try {
      stored = await readModule(moduleDir)
    } catch {
      readable = false
    }
    if (readable && stored !== null) {
      if (sameModuleDocument(stored, chosen.document)) {
        return {
          warning: `状态已经写进去了，但替换过程报了一个错（${lastError?.code ?? lastError?.message ?? '未知错误'}）；以磁盘上的状态为准`,
          published: chosen.document
        }
      }
      // Some other candidate landed. That is still "published", and it is not this call's business to
      // replace it again: the caller is told what really happened.
      const other = list.find((document) => sameModuleDocument(stored, document))
      if (other !== undefined) {
        return {
          warning: `替换报了一个错（${lastError?.code ?? lastError?.message ?? '未知错误'}），但磁盘上已经是这次准备好的另一份状态；以磁盘上的状态为准`,
          published: other
        }
      }
    }
    const stillOriginal = readable && stored !== null && sameModuleDocument(stored, original)
    if (!stillOriginal) {
      const failure = new Error(`${PREFIX}${file} 的这次替换没能确认（${lastError?.code ?? lastError?.message ?? '未知错误'}）；`
        + (readable
          ? '磁盘上既不是这次要写的状态、也不是原来的状态，说明别的会话写过它或者写入过程被打断；先人工看一眼这个文件再继续'
          : '磁盘上的状态也读不出来了，是否已经生效说不准；先人工看一眼这个文件再继续'))
      failure.code = lastError?.code
      failure.commitState = 'unknown'
      failure.committed = false
      throw failure
    }
    if (!TRANSIENT_COMMIT_CODES.has(lastError?.code)) break
    if (attempt === COMMIT_ATTEMPTS - 1) break
    await sleep(COMMIT_RETRY_MS * (attempt + 1))
  }
  const failure = new Error(`${PREFIX}${file} 没写成（${lastError?.code ?? lastError?.message ?? '未知错误'}）；磁盘上还是上一次的状态，这次改动没有生效。`)
  failure.code = lastError?.code
  failure.commitState = 'rejected'
  failure.committed = false
  throw failure
}

/**
 * Publish the first `module.json` plus `module.md` while the caller ALREADY holds the module directory
 * lock. The existence check and the first write stay in the caller's critical section, and the first
 * write never overwrites a document that appeared in the meantime. `createModule` and `replan` share
 * this exact publish half without nesting the module lock.
 * @param moduleDir - absolute module directory
 * @param value - module document without a revision
 * @returns `{ module, docWarning }` with the written document
 */
export async function publishNewModuleLocked(moduleDir, value) {
  const file = join(moduleDir, MODULE_FILE)
  // A restarted module continues the revision sequence instead of starting at 1 again: another session may
  // still hold a document read before the restart, and the write lock compares revisions to refuse stale
  // writes. Reusing 1 would let that stale write land in the new plan.
  const initialRevision = Number.isInteger(value?.revision) && value.revision > 1 ? value.revision : 1
  const draft = { ...value, revision: initialRevision }
  let present = false
  try {
    await stat(file)
    present = true
  } catch (error) {
    // Only "there is nothing there" means the module is missing. A permission or I/O problem says
    // nothing about that, and continuing would write over a module this call simply could not read.
    if (error?.code !== 'ENOENT') {
      throw new Error(`${PREFIX}${file} 在不在判断不出来（${error?.code ?? error?.message ?? '未知错误'}），`
        + '这次没有初始化；先处理这个读取错误再调用 init')
    }
    present = false
  }
  if (present) throw new Error(`${PREFIX}${moduleDir} 里已经有 ${MODULE_FILE}，不要重复 init；方向变了要重新开始就用 replan（会先归档现有模块再重开）`)
  try {
    await writeTextExclusive(file, `${JSON.stringify(draft, null, 2)}\n`)
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error(`${PREFIX}${moduleDir} 里已经有 ${MODULE_FILE}，不要重复 init；方向变了要重新开始就用 replan（会先归档现有模块再重开）`)
    }
    if (error?.code === ATOMIC_EXCLUSIVE_UNSUPPORTED) {
      throw new Error(`${PREFIX}${moduleDir} 还不能当模块目录：${error.message}`)
    }
    throw error
  }
  const docWarning = await writeModuleDoc(moduleDir, draft)
  return { module: draft, docWarning }
}

/**
 * Create the module directory and write the first `module.json` plus `module.md`. The existence
 * check and the first write happen in one critical section, and the first write never overwrites a
 * document that appeared in the meantime: two `init` calls on one directory can only produce one
 * module, and the loser cannot replace the outline or decision another session already wrote.
 * @param moduleDir - absolute module directory
 * @param value - module document without a revision
 * @returns `{ module, docWarning, lockWarning }` with the written document (revision 1)
 */
export async function createModule(moduleDir, value) {
  const lockWarnings = []
  let created = null
  await withDirectoryLock(moduleDir, async () => {
    created = await publishNewModuleLocked(moduleDir, value)
  }, { onLockWarning: (warning) => lockWarnings.push(warning) })
  return { module: created.module, ...publicWarnings(created.docWarning, lockWarnings) }
}

/**
 * Stable JSON text of a value: object keys sorted, undefined members dropped. Used only to compare two
 * documents of the same module inside the suspension write guard.
 * @param value - any JSON value
 * @returns deterministic text
 */
function suspensionStableOf(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(suspensionStableOf).join(',')}]`
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${suspensionStableOf(value[key])}`).join(',')}}`
}

/** The ids of the attempts on record for one Slice, in order. */
function suspensionAttemptIdsOf(slice) {
  return (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
    .map((attempt) => String(attempt?.attemptId ?? ''))
}

/** The ids of the delivery tasks on record for one Slice, in order. */
function suspensionTaskIdsOf(slice) {
  return (Array.isArray(slice?.deliveryV2?.tasks) ? slice.deliveryV2.tasks : [])
    .map((task) => String(task?.taskId ?? ''))
}

/** One Slice without the two lists that controlled attempt wrap-up may touch. */
function suspensionWrapUpCoreOf(slice) {
  const copy = structuredClone(slice)
  if (isPlainObject(copy?.deliveryV2)) {
    delete copy.deliveryV2.attempts
    delete copy.deliveryV2.tasks
  }
  return copy
}

/**
 * The suspension invariant of one module write.
 *
 * A Slice being suspended keeps its stage, budget, evidence, draft and suspension record frozen until
 * `resume` lifts the record: an ordinary caller (or an action that forgot the entry gate) cannot move it.
 * The only non-token change allowed is controlled wrap-up of attempts that already existed before the
 * stop: existing attempt records may settle, no new attempt or task may appear, and every other field
 * stays exactly the same. Only the supervised suspension writes (`suspensionWrite.kind` `'suspend'` or
 * `'resume'`, with the matching Slice id) may change the record itself or the interrupted/interrupting
 * Slices.
 * @param original - the locked document before the write
 * @param draft - the document the caller wants to publish
 * @param token - `options.suspensionWrite`: `{ kind: 'suspend'|'resume', sliceId }` for the two
 *   supervised writes, absent for ordinary ones
 * @returns a Chinese refusal, or null when the write respects the suspension invariant
 */
export function suspensionWriteProblemOf(original, draft, token) {
  const before = (Array.isArray(original?.slices) ? original.slices : [])
    .filter((slice) => isPlainObject(slice) && suspensionStateOf(slice) !== 'none')
  const kind = isPlainObject(token) ? String(token.kind ?? '') : ''
  const tokenSlice = isPlainObject(token) ? String(token.sliceId ?? '') : ''
  const draftSlices = Array.isArray(draft?.slices) ? draft.slices : []
  if (before.length === 0) {
    const added = draftSlices.filter((slice) => isPlainObject(slice) && suspensionStateOf(slice) !== 'none')
    if (added.length > 0 && !(kind === 'suspend' && tokenSlice !== ''
      && added.every((slice) => String(slice.id ?? '') === tokenSlice))) {
      return '挂起记录只能由受控的 suspend 动作写入（这次没有发布）'
    }
    return null
  }
  if (kind === 'suspend' || kind === 'resume') {
    if (tokenSlice === '') return '受控的挂起写入没有指明目标片：这次没有发布'
    for (const slice of before) {
      if (String(slice.id ?? '') === tokenSlice) continue
      const after = draftSlices.find((item) => isPlainObject(item) && String(item.id ?? '') === String(slice.id ?? ''))
      if (after === undefined || suspensionStableOf(after) !== suspensionStableOf(slice)) {
        return `受控的挂起写入不能改动别的被暂停片 ${String(slice.id ?? '')}：这次没有发布`
      }
    }
    return null
  }
  for (const slice of before) {
    const sliceId = String(slice.id ?? '')
    const after = draftSlices.find((item) => isPlainObject(item) && String(item.id ?? '') === sliceId)
    if (after === undefined) {
      return `被暂停的片 ${sliceId} 的记录不能删除；只有受控的 resume 能解除暂停（这次没有发布）`
    }
    if (suspensionStableOf(after) === suspensionStableOf(slice)) continue
    const record = isPlainObject(slice.suspension) ? slice.suspension : {}
    const held = Array.isArray(record?.held?.attemptIds) ? record.held.attemptIds : []
    const state = suspensionStateOf(slice)
    if (state !== 'stopping' && state !== 'suspended') {
      return `片 ${sliceId} 的挂起记录损坏：暂停期不能改动它的任何字段（这次没有发布）`
    }
    const beforeAttempts = suspensionAttemptIdsOf(slice)
    const afterAttempts = suspensionAttemptIdsOf(after)
    const sameAttempts = beforeAttempts.length === afterAttempts.length
      && beforeAttempts.every((id, index) => id === afterAttempts[index])
    const beforeTasks = suspensionTaskIdsOf(slice)
    const afterTasks = suspensionTaskIdsOf(after)
    const noNewTasks = afterTasks.every((id) => beforeTasks.includes(id))
    const coreEqual = suspensionStableOf(suspensionWrapUpCoreOf(after)) === suspensionStableOf(suspensionWrapUpCoreOf(slice))
    const preHeld = held.length > 0 && beforeAttempts.length > 0 && beforeAttempts.every((id) => held.includes(id))
    if (sameAttempts && noNewTasks && coreEqual && preHeld) continue
    return `片 ${sliceId} 正在挂起（${state}）：暂停期间只允许对暂停前已有的交付尝试做受控收尾，`
      + '不能改阶段、状态、预算、证据、底稿或挂起记录；先调用 resume 恢复（这次没有发布）'
  }
  return null
}

/**
 * Mutate the module document under an optimistic revision check.
 *
 * One update at a time per module directory, both inside this process (the queue below) and across
 * processes (the lock file): the revision is read, compared and written back while the lock is held,
 * so two sessions that read the same revision can never both write it back.
 *
 * `beforeCommit` runs inside the same critical section, after the new document is built and before it
 * replaces the old one. That is where a caller stages the evidence the new document will point at, so
 * the file that is referenced and the reference itself are chosen under one write permission and no
 * second write is ever needed after the state is published.
 *
 * The derived page is written inside the same critical section, right after the state file, so the
 * order of the page on disk follows the order of the revisions. It is a derived page: a failed write
 * only becomes a warning.
 * `select` is called synchronously immediately before the state write starts, so a caller can make its
 * final choice — for instance between a "the run passed" and a "the run was stopped" document whose
 * records are both already on disk — at the last moment in which a cancellation can still be honoured,
 * with no `await` between that read and the start of the irreversible rename. It is asked again before
 * every retry, and every time it is asked nothing has been published yet.
 * @param moduleDir - absolute module directory
 * @param expectedRevision - revision the caller read before doing slow work
 * @param mutate - synchronous function receiving a draft copy; its return value is passed back
 * @param options - `{ beforeCommit, select, beforeSelect, onRejected }`; `beforeCommit` is async and runs inside
 *   the lock with `(draft, { original })`, where `original` is the locked pre-write document; `select`
 *   is synchronous and returns the document the next write attempt publishes; `beforeSelect` is an
 *   optional async last check run inside the lock after every attempt's temporary files are prepared and
 *   before that attempt's `select`, with one invocation per rename attempt; `onRejected` is an optional
 *   async hook for a caller that staged artifacts in `beforeCommit`, called inside the lock after a failed
 *   write with `{ error, original, outcome, lockHeld, lockHeldNow }` where `outcome` is `'not-committed'` or
 *   `'unknown'`, `lockHeld` says whether this call still owns the lock, and `lockHeldNow` is a synchronous
 *   function re-reading the current lock generation for a hook whose last checks and disk action must share
 *   one tick; its returned `{ note }` is appended to the error, and a hook that throws becomes a cleanup
 *   warning instead of replacing the original error
 * @returns `{ module, result, docWarning, lockWarning }`
 */
export async function updateModule(moduleDir, expectedRevision, mutate, options = {}) {
  const key = pathKey(moduleDir)
  const previous = queues.get(key) ?? Promise.resolve()
  const run = previous.then(
    () => writeUpdate(moduleDir, expectedRevision, mutate, options),
    () => writeUpdate(moduleDir, expectedRevision, mutate, options)
  )
  const settled = run.then(() => {}, () => {})
  queues.set(key, settled)
  settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return run
}

async function writeUpdate(moduleDir, expectedRevision, mutate, options) {
  const lockWarnings = []
  let writeWarning = null
  const written = await withDirectoryLock(moduleDir, async (lock) => {
    let current = null
    try {
      current = await readModule(moduleDir)
      if (current.revision !== expectedRevision) {
        throw new Error(`${PREFIX}别的会话刚改过这个模块（版本 ${expectedRevision} → ${current.revision}），请重新调用 status 再继续`)
      }
      const draft = structuredClone(current)
      const result = mutate(draft)
      // The suspension invariant is enforced here, at the one place every state write goes through:
      // while a Slice is stopping or suspended, an ordinary write may not move its stage, budget,
      // evidence, draft or record; only controlled attempt wrap-up or the supervised suspension write
      // with its own token may touch it.
      const suspensionViolation = suspensionWriteProblemOf(current, draft, options?.suspensionWrite)
      if (suspensionViolation !== null) throw new Error(`${PREFIX}${suspensionViolation}`)
      draft.revision = expectedRevision + 1
      draft.updatedAt = new Date().toISOString()
      if (typeof options?.beforeCommit === 'function') await options.beforeCommit(draft, { original: current })
      // The state write is the last step and the lock is re-read right before it: a lock this session
      // no longer holds must never be used to publish a draft built from an older view.
      await assertLockHeld(lock)
      // Every candidate is prepared on disk first; `select` then runs inside `commitModuleFile` in the same
      // synchronous tick as the rename that publishes one of them.
      const candidates = typeof options?.candidates === 'function' ? options.candidates : () => [draft]
      // A check that needs an async last evidence look passes `beforeSelect`: it runs after every attempt
      // has prepared its temporary files and before that attempt's synchronous select. The lock is checked
      // again after that await so the select-and-rename tick still starts under a lock this session holds.
      const beforeSelect = typeof options?.beforeSelect === 'function'
        ? async (selection) => {
          await options.beforeSelect(selection)
          await assertLockHeld(lock)
        }
        : null
      const commit = await commitModuleFile(
        moduleDir, current, candidates, options?.select, options?.renameImpl, beforeSelect
      )
      writeWarning = commit.warning
      // The document that was really published, which is the one the last gate picked.
      const docWarning = await writeModuleDoc(moduleDir, commit.published)
      return { module: commit.published, result, docWarning }
    } catch (error) {
      if (typeof options?.onRejected === 'function') {
        const outcome = error?.commitState === 'unknown' ? 'unknown' : 'not-committed'
        const lockHeld = await lockHeldBy(lock)
        const lockHeldNow = () => lockStillHeldSync(lock)
        let cleanup = null
        try {
          cleanup = await options.onRejected({ error, original: current, outcome, lockHeld, lockHeldNow })
        } catch (hookError) {
          cleanup = {
            note: `拒绝后的受控产物清理钩子异常（${hookError?.code ?? hookError?.message ?? '未知错误'}）；本次产物恢复情况无法确认`
          }
        }
        const note = typeof cleanup?.note === 'string' ? cleanup.note.trim() : ''
        if (error !== null && typeof error === 'object') {
          try {
            error.artifactCleanup = { outcome, lockHeld, ...(isPlainObject(cleanup) ? cleanup : {}) }
            if (note !== '' && typeof error.message === 'string' && !error.message.includes(note)) {
              error.message = `${error.message}；${note}`
            }
          } catch {
            // A frozen or unusual error value must not replace the original failure.
          }
        }
      }
      throw error
    }
  }, { onLockWarning: (warning) => lockWarnings.push(warning) })
  // Everything a caller already shows as a warning is collected into `docWarning`: the state write that
  // could not be verified and the lock that could not be cleaned up are both "the state is saved, but
  // look at this", so no caller has to learn a second field to stop hiding them.
  return {
    ...written,
    ...publicWarnings([writeWarning, written.docWarning].filter((item) => typeof item === 'string' && item !== '').join('；') || null, lockWarnings)
  }
}
