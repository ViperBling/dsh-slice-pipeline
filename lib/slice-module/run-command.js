/**
 * Run one build or test command in the foreground and keep the evidence: exit code, duration, a log
 * file with everything the command printed, and a short summary for the report. Long runs are
 * allowed to hit the per-command time limit; the whole child process tree is killed when they do.
 */

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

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

/** Turns raw chunks into lines while keeping at most the last 200 lines and the first 20 errors. */
function createLineBuffer(state) {
  const decoder = new StringDecoder('utf8')
  let partial = ''
  return {
    push(chunk) {
      partial += decoder.write(chunk)
      const parts = partial.split('\n')
      partial = parts.pop() ?? ''
      parts.forEach((part) => keepLine(state, part.endsWith('\r') ? part.slice(0, -1) : part))
    },
    flush() {
      partial += decoder.end()
      if (partial !== '') keepLine(state, partial.endsWith('\r') ? partial.slice(0, -1) : partial)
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
 * @param options - `{ name, command, cwd, timeoutMinutes, logPath, signal }`; `signal` cancels the
 *   command the same way a timeout does and records `cancelled: true`
 * @returns {Promise<object>} evidence record with `name`, `command`, `cwd`, `exitCode`, `timedOut`,
 *   `startedAt`, `durationMs`, `logPath` and `summary`; when the process tree or the log file could
 *   not be cleaned up in time, `summary` starts with a line that says so
 */
export async function runCommand({ name, command, cwd, timeoutMinutes = 30, logPath, signal } = {}) {
  const label = requireText(name, 'name').trim()
  const target = requireText(command, 'command')
  const root = requireText(cwd, 'cwd')
  const file = requireText(logPath, 'logPath')
  if (typeof timeoutMinutes !== 'number' || !Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    throw new Error('timeoutMinutes 必须是大于 0 的数字')
  }

  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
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
  const stdoutBuffer = createLineBuffer(state)
  const stderrBuffer = createLineBuffer(state)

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
      durationMs: Date.now() - startedMs,
      logPath: toSlash(file),
      summary: '（检查已被手动停止，这条命令没有运行）',
      passed: false
    }
  }

  const options = { cwd: root, shell: true, windowsHide: true, env: process.env }
  if (process.platform !== 'win32') options.detached = true
  const child = spawn(target, options)

  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      log.write(chunk)
      stdoutBuffer.push(chunk)
    })
  }
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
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

  return {
    name: label,
    command: target,
    cwd: toSlash(root),
    exitCode: cancelled || timedOut ? null : exitCode,
    timedOut,
    cancelled,
    lockHints: [...state.lockHints],
    startedAt,
    durationMs: Date.now() - startedMs,
    logPath: toSlash(file),
    summary,
    passed: !cancelled && !timedOut && exitCode === 0
  }
}