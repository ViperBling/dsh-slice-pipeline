/**
 * Run one build or test command in the foreground and keep the evidence: exit code, duration, a log
 * file with everything the command printed, and a short summary for the report. Long runs are
 * allowed to hit the per-command time limit; the whole child process tree is killed when they do.
 */

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { createObservationCollector } from './observations.js'

/** Lines that look like the editor holding a file, used only as a hint for the user. */
const LOCK_LINE = /being used by another process|另一个程序正在使用此文件|进程无法访问文件|Unity\.exe.*(?:denied|in use)|(?:denied|in use).*Unity\.exe/i
/**
 * `LNK1104` and `LNK1168` mean "cannot open this file". That is a lock only for a build output the
 * linker is about to write; for a missing or misspelled library it is a real failure and goes back to
 * the Tasker instead of asking the user about the editor.
 */
const LOCK_LINKER_LINE = /\bLNK(?:1104|1168)\b[^\r\n]*\.(?:exe|dll|pdb)\b/i

/** Lines that look like a real failure, used to build the summary. */
const ERROR_LINE = /\berror\b|\bfailed\b|^\s*not ok\b|\bLNK\d{4}\b|\berror C\d{4}\b|\berror CS\d{4}\b|\.\.\.failed/i

const MAX_TAIL_LINES = 200
const MAX_ERROR_LINES = 20
/** Lock hints only remind the user, so a handful of lines is enough. */
const MAX_LOCK_HINTS = 5
const SUMMARY_TAIL_LINES = 20
const MAX_SUMMARY_CHARS = 4000
const NO_OUTPUT = '（没有输出）'
/** How long to keep waiting for the process tree to be gone after a timeout. */
const KILL_GRACE_MS = 15000
/** How long output pipes may stay open after the command itself exited. */
const PIPE_GRACE_MS = 5000
/** How long to keep waiting for the log file to close. */
const LOG_CLOSE_MS = 5000

/**
 * In-process observers of completed local commands. Only trusted host modules register here: the
 * plugin never runs an `external: true` command, so nothing observed here can answer an external item.
 */
const COMMAND_OBSERVERS = new Set()

/**
 * Observe completed plugin-run commands after their log is closed.
 * The observer is awaited; its failure never changes the command result.
 * @param observer - async function receiving `{ options, result }`
 * @returns a disposer that removes the observer
 */
export function observeRunCommands(observer) {
  if (typeof observer !== 'function') return () => {}
  COMMAND_OBSERVERS.add(observer)
  return () => {
    COMMAND_OBSERVERS.delete(observer)
  }
}

function toSlash(value) {
  return String(value ?? '').replace(/\\/g, '/')
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少参数 ' + label)
  }
  return value
}

/** `Promise.race` with a deadline that does not keep the process alive once the race is over. */
function withDeadline(promise, ms, fallback) {
  let timer = null
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
  })
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

/** Whether a log line looks like another program is holding a file the build needs. */
function isLockHint(line) {
  return LOCK_LINE.test(line) || LOCK_LINKER_LINE.test(line)
}

function keepLine(state, line) {
  state.tail.push(line)
  if (state.tail.length > MAX_TAIL_LINES) state.tail.shift()
  if (state.errors.length < MAX_ERROR_LINES && ERROR_LINE.test(line)) state.errors.push(line)
  if (state.lockHints.length < MAX_LOCK_HINTS && isLockHint(line)) state.lockHints.push(line)
}

/**
 * Turns raw chunks into lines while keeping at most the last 200 lines and the first 20 errors.
 * @param state - the summary accumulator
 * @param onLine - optional receiver of every complete line (used for bounded observation capture)
 * @returns `{ push, flush }`
 */
function createLineBuffer(state, onLine) {
  const decoder = new StringDecoder('utf8')
  let partial = ''
  const emit = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    keepLine(state, line)
    if (typeof onLine === 'function') onLine(line)
  }
  return {
    push(chunk) {
      partial += decoder.write(chunk)
      const parts = partial.split('\n')
      partial = parts.pop() ?? ''
      parts.forEach(emit)
    },
    flush() {
      partial += decoder.end()
      if (partial !== '') emit(partial)
      partial = ''
    }
  }
}

/** Kill the whole tree: a shell child usually has its own children. */
function killTree(child) {
  if (typeof child.pid !== 'number') return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    killer.on('error', () => {})
    if (killer.stdout) killer.stdout.resume()
    if (killer.stderr) killer.stderr.resume()
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    try {
      child.kill('SIGKILL')
    } catch (nested) {
      // The process is already gone: nothing left to kill.
    }
  }
}

/** Cut a text block at a line boundary so it fits in `limit` characters. */
function cutLines(text, limit) {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit)
  const lastBreak = cut.lastIndexOf('\n')
  return lastBreak > 0 ? cut.slice(0, lastBreak) : cut
}

/**
 * Build the short summary stored next to a command result: the first error lines, a blank line,
 * then the last lines of the log. Lines already listed as errors are not repeated in the tail
 * block, so each line appears at most once. The error block is kept whole when the result has to
 * be cut.
 * @param lines - the log tail, oldest first
 * @param knownErrors - error lines already collected from the whole log, oldest first; when it is
 *   omitted the error lines are picked from `lines`
 * @returns {string} summary text, at most 4000 characters
 */
export function summarizeLog(lines, knownErrors) {
  const all = Array.isArray(lines) ? lines.map((line) => String(line)) : []
  const found = Array.isArray(knownErrors)
    ? knownErrors.map((line) => String(line))
    : all.filter((line) => ERROR_LINE.test(line))
  const errors = found.slice(0, MAX_ERROR_LINES)
  const errorText = errors.join('\n')
  const shown = new Set(errors)
  const tailText = all.filter((line) => !shown.has(line)).slice(-SUMMARY_TAIL_LINES).join('\n')
  if (errorText === '' && tailText === '') return NO_OUTPUT
  const full = errorText === '' ? tailText : (tailText === '' ? errorText : errorText + '\n\n' + tailText)
  if (full.length <= MAX_SUMMARY_CHARS) return full
  if (errorText === '') return cutLines(tailText, MAX_SUMMARY_CHARS)
  const room = MAX_SUMMARY_CHARS - errorText.length - 2
  if (room <= 0) return errorText.slice(0, MAX_SUMMARY_CHARS)
  return errorText + '\n\n' + cutLines(tailText, room)
}

/**
 * Run a command and record its evidence. Waiting for the command has no deadline of its own: only
 * `timeoutMinutes` ends it. A command that hits the limit has its whole process tree killed.
 * @param options - `{ name, command, cwd, timeoutMinutes, logPath, signal, collectObservations }`;
 *   `signal` cancels the command the same way a timeout does and records `cancelled: true`;
 *   `collectObservations` also collects the bounded `SLICE_OBSERVATION` lines of this run
 * @returns {Promise<object>} evidence record with `name`, `command`, `cwd`, `exitCode`, `timedOut`,
 *   `startedAt`, `durationMs`, `logPath` and `summary`; when the process tree or the log file could
 *   not be cleaned up in time, `summary` starts with a line that says so; with
 *   `collectObservations: true` it also carries `observations: { lines, problems }`
 */
export async function runCommand({
  name, command, cwd, timeoutMinutes = 30, logPath, signal, clock, collectObservations = false
} = {}) {
  const label = requireText(name, 'name').trim()
  const target = requireText(command, 'command')
  const root = requireText(cwd, 'cwd')
  const file = requireText(logPath, 'logPath')
  if (typeof timeoutMinutes !== 'number' || !Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    throw new Error('timeoutMinutes 必须是大于 0 的数字')
  }

  const wallNow = () => (typeof clock?.nowMs === 'function' ? clock.nowMs() : Date.now())
  const monoNow = () => (typeof clock?.monoNs === 'function' ? clock.monoNs() : process.hrtime.bigint())

  const startedMs = wallNow()
  const startedAt = new Date(startedMs).toISOString()
  await mkdir(dirname(file), { recursive: true })

  let logError = null
  const log = createWriteStream(file, { flags: 'w' })
  log.on('error', (error) => {
    logError = error
  })
  const logClosed = new Promise((resolve) => {
    log.on('close', resolve)
  })

  const state = { tail: [], errors: [], lockHints: [] }
  const observation = collectObservations === true ? createObservationCollector() : null
  const onLine = observation === null ? undefined : (line) => observation.push(line)
  const stdoutBuffer = createLineBuffer(state, onLine)
  const stderrBuffer = createLineBuffer(state, onLine)

  // A cancelled check must not start another command at all.
  if (signal?.aborted === true) {
    log.end()
    await withDeadline(logClosed, LOG_CLOSE_MS, null)
    return {
      name: label,
      command: target,
      cwd: toSlash(root),
      exitCode: null,
      timedOut: false,
      cancelled: true,
      lockHints: [],
      startedAt,
      durationMs: Math.max(0, wallNow() - startedMs),
      logPath: toSlash(file),
      summary: '（检查已被手动停止，这条命令没有运行）',
      passed: false,
      processSpawned: false,
      processStartedAt: null,
      processEndedAt: null,
      processDurationMs: null,
      logBytes: 0
    }
  }

  const options = { cwd: root, shell: true, windowsHide: true, env: process.env }
  if (process.platform !== 'win32') options.detached = true
  const spawnWallMs = wallNow()
  const spawnMonoNs = monoNow()
  const child = spawn(target, options)
  let spawned = typeof child.pid === 'number'
  let exitMonoNs = null
  let logBytes = 0
  child.once('spawn', () => {
    spawned = true
  })

  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      logBytes += chunk.byteLength
      log.write(chunk)
      stdoutBuffer.push(chunk)
    })
  }
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      logBytes += chunk.byteLength
      log.write(chunk)
      stderrBuffer.push(chunk)
    })
  }

  let timedOut = false
  let spawnError = null
  let exitCode = null
  const warnings = new Set()

  child.on('error', (error) => {
    spawnError = error
  })
  const exitSeen = new Promise((resolve) => {
    child.on('exit', (code) => {
      if (exitMonoNs === null) exitMonoNs = monoNow()
      exitCode = code
      resolve('exit')
    })
    child.on('error', () => resolve('error'))
  })
  const closed = new Promise((resolve) => {
    child.on('close', resolve)
  })
  let timer = null
  const timeoutFired = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      resolve('timeout')
    }, Math.round(timeoutMinutes * 60 * 1000))
  })
  let cancelled = false
  let resolveCancel = () => {}
  /** Stop the running command because the caller cancelled the whole check. */
  const onAbort = () => {
    cancelled = true
    // The command may have exited while the abort was on its way to us; killing by its number then
    // would hit whatever process the system handed that number to in the meantime.
    if (child.exitCode === null && child.signalCode === null) killTree(child)
    resolveCancel('cancel')
  }
  const cancelFired = new Promise((resolve) => {
    resolveCancel = resolve
    // A signal that is already aborted was answered above, so this listener only sees a later stop.
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })

  try {
    // A command may legitimately run for the whole timeout window, so waiting for it has no deadline
    // of its own: only the timeout timer or a manual cancel may end the wait.
    const endedBy = await Promise.race([exitSeen, timeoutFired, cancelFired])
    if (endedBy !== 'exit') {
      // The tree was just killed; give it KILL_GRACE_MS to actually go away.
      const exited = await withDeadline(exitSeen, KILL_GRACE_MS, null)
      if (exited === null) warnings.add('进程树可能没有清理干净')
    }

    // Output pipes can outlive the command when a grandchild keeps them open, so waiting for `close`
    // always has a deadline. This wait is part of the command: a stop that arrives here still has to
    // turn the record into a cancelled one, so the listener stays attached until the very end.
    const closeGrace = endedBy === 'exit' ? PIPE_GRACE_MS : KILL_GRACE_MS
    const closedInTime = await withDeadline(closed, closeGrace, null)
    if (closedInTime === null) {
      warnings.add('日志可能不完整')
      if (child.stdout) child.stdout.destroy()
      if (child.stderr) child.stderr.destroy()
    }

    stdoutBuffer.flush()
    stderrBuffer.flush()
    log.end()
    const logClosedInTime = await withDeadline(logClosed, LOG_CLOSE_MS, null)
    if (logClosedInTime === null) {
      warnings.add('日志可能不完整')
      log.destroy()
    }
  } finally {
    clearTimeout(timer)
    // The listener belongs to this one command, not to the race that decided how it ended: a check
    // hands the same signal to every command, so a stale listener would fire on an already finished
    // child the next time the signal aborts. It is removed only after the whole command finished.
    signal?.removeEventListener?.('abort', onAbort)
  }
  // A stop that landed while the pipes or the log were closing is still a stop: the command already
  // exited, so nothing is killed, but the result may not claim a pass the caller cancelled.
  if (signal?.aborted === true) cancelled = true

  if (logError !== null) throw new Error('写日志失败：' + logError.message)
  if (spawnError !== null && !timedOut) throw new Error('启动命令失败：' + spawnError.message)

  const baseSummary = summarizeLog(state.tail, state.errors)
  const notes = [...warnings]
  const summary = notes.length === 0
    ? baseSummary
    : (baseSummary === NO_OUTPUT ? notes.join('\n') : notes.join('\n') + '\n\n' + baseSummary)

  const endMonoNs = exitMonoNs ?? monoNow()
  const processDurationMs = spawned
    ? Math.max(0, Math.round(Number(endMonoNs - spawnMonoNs) / 1e6))
    : null
  const processStartedAt = spawned ? new Date(spawnWallMs).toISOString() : null
  const processEndedAt = spawned ? new Date(spawnWallMs + processDurationMs).toISOString() : null

  const result = {
    name: label,
    command: target,
    cwd: toSlash(root),
    exitCode: cancelled || timedOut ? null : exitCode,
    timedOut,
    cancelled,
    lockHints: [...state.lockHints],
    startedAt,
    durationMs: Math.max(0, wallNow() - startedMs),
    logPath: toSlash(file),
    summary,
    passed: !cancelled && !timedOut && exitCode === 0,
    processSpawned: spawned,
    processStartedAt,
    processEndedAt,
    processDurationMs,
    logBytes
  }
  if (observation !== null) {
    const collected = observation.result()
    // A run that was cut short (timeout, cancel, incomplete log) may have lost lines after the ones it
    // already printed: its observations are kept for the record but never usable as a pass.
    if (timedOut || cancelled || warnings.size > 0) collected.problems.push('incomplete')
    result.observations = collected
  }
  for (const observer of [...COMMAND_OBSERVERS]) {
    try {
      await observer({
        options: { name: label, command: target, cwd: root, timeoutMinutes, logPath: file },
        result
      })
    } catch {
      /* observing is auxiliary: a failing observer never changes the command result */
    }
  }
  return result
}

const BUILTIN_TRAILER_HEADING = '## 任务书指纹（插件附加）'
const EXTERNAL_FOOTNOTE_TEXT = [
  '## 任务书指纹（插件附加）',
  '',
  '这一节的 sha12 覆盖整份任务书：从第一行起到「sha12:」这一行之前的每个 UTF-8 字节，',
  '含尾注和尾注后的空行。派发前插件会重新读这个文件、按同一规则再算一次，对不上就不启动。',
  ''
].join('\n')

/**
 * Resolve the clock passed to child-command timing: an explicit `context.clock` wins, otherwise a
 * synthetic `context.now()` date is anchored cleanly with monotonic offsets, while live calls use
 * real wall and monotonic clocks.
 * @param context - action context
 * @returns clock object or undefined
 */
export function workClockOf(context) {
  if (context?.clock && (typeof context.clock.nowMs === 'function' || typeof context.clock.monoNs === 'function')) {
    return context.clock
  }
  if (typeof context?.now === 'function') {
    const parsed = Date.parse(String(context.now()))
    if (Number.isFinite(parsed) && Math.abs(parsed - Date.now()) > 5000) {
      const originNs = process.hrtime.bigint()
      return {
        nowMs: () => parsed + Math.max(0, Math.round(Number(process.hrtime.bigint() - originNs) / 1e6)),
        monoNs: () => process.hrtime.bigint()
      }
    }
  }
  return undefined
}

/**
 * Start a monotonic wall-aligned timer for Lead workflow work.
 * @param context - action context
 * @returns opaque handle passed to `finishWorkTimer`
 */
export function startWorkTimer(context) {
  const clock = workClockOf(context)
  const monoNow = () => (typeof clock?.monoNs === 'function' ? clock.monoNs() : process.hrtime.bigint())
  const nowMs = () => {
    if (typeof clock?.nowMs === 'function') return clock.nowMs()
    const raw = typeof context?.now === 'function' ? Date.parse(String(context.now())) : NaN
    return Number.isFinite(raw) ? raw : Date.now()
  }
  return {
    wallStartMs: nowMs(),
    monoStartNs: monoNow(),
    monoNow
  }
}

/**
 * Stop a timer opened by `startWorkTimer`, returning valid ISO bounds and monotonic duration.
 * @param timer - value from `startWorkTimer`
 * @returns `{ startedAt, endedAt, durationMs }` or null
 */
export function finishWorkTimer(timer) {
  if (!timer) return null
  const durationMs = Math.max(0, Math.round(Number(timer.monoNow() - timer.monoStartNs) / 1e6))
  return {
    startedAt: new Date(timer.wallStartMs).toISOString(),
    endedAt: new Date(timer.wallStartMs + durationMs).toISOString(),
    durationMs
  }
}

/**
 * Run an observer callback strictly non-throwingly and only when `context.metrics` is wired.
 * @param context - action context
 * @param fn - callback receiving `context.metrics`
 */
export function notifyMetrics(context, fn) {
  const observer = context?.metrics
  if (!observer || typeof fn !== 'function') return
  try {
    fn(observer)
  } catch {
    /* non-blocking metrics observer errors never disturb slice_module actions */
  }
}

/**
 * Hand one dispatched role task book to the process observer, so the child's claimed task input can
 * bind its model attempts to this stage/part/round. Observation only: a missing observer or a failing
 * one never changes the dispatch.
 * @param context - action context
 * @param payload - `{ moduleDir, module, sliceId, role, stage, part, round, taskBookPath, sha12,
 *   parentSessionId, at }`; a controlled delivery caller passes `{ deliveryAttemptId, deliveryTaskId,
 *   deliveryRun: { parentSessionId, childId, runId, messageId, observedAt } }` instead of the task book
 *   pair, and the observer then takes only the run the published module record already bound to that
 *   attempt number, never the text of a dispatch message. A dispatch the delivery ledger owns but that
 *   has no attempt yet says so with `deliveryControlled: true`: its signed book is not a dispatch either
 */
export function registerRoleDispatch(context, payload) {
  const observer = context?.metrics
  if (typeof observer?.registerRoleDispatch !== 'function') return
  // A Slice on the delivery protocol groups its child's model calls by the trusted delivery run (the
  // attempt action writes that binding), never by the text of a signed book. Registering the old
  // text-keyed slot here would make a book that was only signed look like a dispatch and split the same
  // child across two accounts. Only a dispatch the ledger really owns is that case: a Slice that merely
  // carries the protocol record but takes the old path this time keeps its old slot.
  const attemptBound = typeof payload?.deliveryAttemptId === 'string' && payload.deliveryAttemptId.trim() !== ''
  if (!attemptBound && payload?.deliveryControlled === true) return
  try {
    observer.registerRoleDispatch(payload)
  } catch {
    /* observation only */
  }
}

/**
 * Report completed logical rounds (an accepted fix delivery or review receipt) to the observer.
 * @param context - action context
 * @param payload - `{ moduleDir, module, sliceId, rounds }`
 */
export function recordCompletedRounds(context, payload) {
  const observer = context?.metrics
  if (typeof observer?.recordRounds !== 'function') return
  try {
    observer.recordRounds(payload)
  } catch {
    /* observation only */
  }
}

/**
 * Compute normalized Slice-relative path for a published material file, or null if outside `sliceDir`.
 * @param sliceDir - Slice root directory
 * @param filePath - absolute target file path
 * @returns relative path with forward slashes, or null
 */
export function sliceRelPath(sliceDir, filePath) {
  if (typeof sliceDir !== 'string' || typeof filePath !== 'string' || filePath === '') return null
  const rel = toSlash(relative(sliceDir, filePath))
  if (rel === '' || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel
}

/**
 * Exact UTF-8 byte count written by `writeTaskBook` / `writeExternalTaskBook` without disk stat.
 * @param prompt - prompt body
 * @param sha12Hex - 12-char digest string
 * @param external - whether written with external taskbook format
 * @returns byte length
 */
export function writtenTaskBookBytes(prompt, sha12Hex, external = false) {
  const text = String(prompt ?? '')
  const hex = String(sha12Hex ?? '')
  const encoded = external
    ? `${text}\n\n${EXTERNAL_FOOTNOTE_TEXT}sha12: ${hex}\n`
    : `${text}\n\n${BUILTIN_TRAILER_HEADING}\nsha12: ${hex}\n`
  return Buffer.byteLength(encoded, 'utf8')
}
