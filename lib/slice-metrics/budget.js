/**
 * Per-request resource budget for the development-statistics query.
 *
 * One page opening may inspect directory entries, read JSON records and probe historical check files.
 * Every one of those counts against a single budget that belongs to the whole request, so a large or
 * hostile module can never turn the query into an unbounded scan. When a dimension runs out the
 * caller stops that scan, marks the result truncated and keeps the part it already has; nothing is
 * silently treated as "empty" because the budget stopped the read.
 *
 * The budget also owns the request deadline: once it passes, no new I/O is opened. Reads that already
 * started are allowed to finish (a file-system call cannot be cancelled), but they are the last ones.
 */

import { lstat, open } from 'node:fs/promises'

import { LIMITS, WARNING_CODES } from './contract.js'

/** Why one JSON read produced no value; the caller maps these to warnings and completeness. */
export const READ_FAILURES = Object.freeze({
  missing: 'missing',
  unreadable: 'unreadable',
  notRegular: 'not-regular',
  multiLink: 'multi-link',
  tooLarge: 'too-large',
  limit: 'limit',
  stopped: 'stopped',
  invalidJson: 'invalid-json'
})

/**
 * Whether one value is a plain object.
 * @param value - candidate
 * @returns true for a non-array object
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** One path's object identity, read without following a link at the last segment. */
export const PATH_KIND = Object.freeze({
  directory: 'directory',
  file: 'file',
  link: 'link',
  other: 'other',
  missing: 'missing',
  unreadable: 'unreadable',
  stopped: 'stopped'
})

/**
 * Look at one path and return what it is plus the object identity the file system reports.
 *
 * A caller keeps that identity and compares it after the read: a path that now names another object
 * is a directory or file that was replaced, and a record read from it cannot be trusted. `dev` and
 * `ino` are only reported when the platform gives real numbers; otherwise the comparison falls back
 * to the path and the entry kind.
 * @param budget - request budget, checked before the look
 * @param path - absolute path to look at
 * @returns `{ kind, dev, ino, nlink, identity }`; `kind` is `stopped` when no new I/O may start and
 *   `unreadable` when the file system refused to answer for a reason other than "nothing there"
 */
export async function statIdentityOf(budget, path) {
  if (!budget.allowsIo()) return { kind: PATH_KIND.stopped }
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { kind: PATH_KIND.missing }
    return { kind: PATH_KIND.unreadable }
  }
  let kind = PATH_KIND.other
  if (info.isSymbolicLink()) kind = PATH_KIND.link
  else if (info.isDirectory()) kind = PATH_KIND.directory
  else if (info.isFile()) kind = PATH_KIND.file
  const real = Number.isFinite(info.dev) && Number.isFinite(info.ino) && (info.dev !== 0 || info.ino !== 0)
  return {
    kind,
    dev: real ? info.dev : null,
    ino: real ? info.ino : null,
    nlink: Number.isFinite(info.nlink) ? info.nlink : null,
    identity: real ? `${info.dev}:${info.ino}` : null
  }
}

/**
 * Whether two looks prove they describe the same object.
 *
 * The comparison needs a real object identity on both sides: two looks that both lack one prove
 * nothing, so they are not treated as equal. A caller that cannot prove the object is the same must
 * not adopt bytes read through the path.
 * @param before - earlier `statIdentityOf` result
 * @param after - later `statIdentityOf` result
 * @returns true only when both looks are the same kind with the same device/inode identity
 */
export function samePathIdentity(before, after) {
  if (before === null || after === null) return false
  if (before.kind !== after.kind) return false
  if (before.identity === null || after.identity === null) return false
  return before.identity === after.identity
}

/**
 * Prove the authorized ancestor chain (registered workspace, source root and module directory)
 * still names the exact same directory objects.
 * @param guard - `{ hostDir?, hostIdentity?, rootDir, rootIdentity, moduleDir, moduleIdentity }`, or null
 * @param budget - request budget
 * @returns `{ ok, stopped }`; `ok` is false when any ancestor changed or cannot be proved
 */
export async function guardIntact(guard, budget) {
  if (guard === undefined || guard === null) return { ok: true, stopped: false }
  const checks = []
  if (guard.hostIdentity !== undefined) checks.push([guard.hostDir, guard.hostIdentity])
  checks.push([guard.rootDir, guard.rootIdentity], [guard.moduleDir, guard.moduleIdentity])
  for (const [dir, expected] of checks) {
    const current = await statIdentityOf(budget, dir)
    if (current.kind === PATH_KIND.stopped) return { ok: false, stopped: true }
    if (!samePathIdentity(expected, current)) return { ok: false, stopped: false }
  }
  return { ok: true, stopped: false }
}

/**
 * Create the budget of one request.
 * @param options - `{ startedAt, signal }` start instant in milliseconds (defaults to now) and the
 *   request signal, so a cancelled page stops opening new I/O as well
 * @returns the mutable budget used by every layer of this request
 */
export function createBudget({ startedAt = Date.now(), signal } = {}) {
  const warnings = []
  const budget = {
    /** Every directory entry the discovery step looked at. */
    discoveryEntries: 0,
    /** Every material entry the artifact step looked at. */
    materialEntries: 0,
    /** Every JSON byte the request read, including files that failed to parse. */
    jsonBytes: 0,
    /** Historical check records probed. */
    checkRecordProbes: 0,
    /** Evidence rows processed. */
    evidenceEntries: 0,
    /** True once anything was cut short by a limit. */
    truncated: false,
    /** Request deadline in milliseconds. */
    deadline: startedAt + LIMITS.processingMs,

    /**
     * Whether another piece of work may start: false after the deadline and after the caller
     * cancelled the request. In-flight reads are not interrupted; there are simply no new ones.
     * @returns true when new I/O is allowed
     */
    allowsIo() {
      if (signal?.aborted === true) return false
      return Date.now() <= budget.deadline
    },

    /**
     * Mark the result truncated and record the one fixed limit warning.
     */
    noteLimit() {
      budget.truncated = true
      budget.addWarning(WARNING_CODES.limitReached)
    },

    /**
     * Record one fixed warning code; a repeated code is kept once.
     * @param code - one of `WARNING_CODES`
     */
    addWarning(code) {
      if (warnings.some((warning) => warning.code === code)) return
      if (warnings.length >= LIMITS.warnings) {
        budget.truncated = true
        return
      }
      warnings.push({ code })
    },

    /**
     * Take one discovery entry.
     * @returns true when the entry is inside the budget
     */
    takeDiscoveryEntry() {
      if (budget.discoveryEntries >= LIMITS.discoveryEntries) {
        budget.noteLimit()
        return false
      }
      budget.discoveryEntries += 1
      return true
    },

    /**
     * Take one material entry.
     * @returns true when the entry is inside both material budgets
     */
    takeMaterialEntry() {
      if (budget.materialEntries >= LIMITS.moduleMaterialEntries) {
        budget.noteLimit()
        return false
      }
      budget.materialEntries += 1
      return true
    },

    /**
     * Take a number of evidence rows.
     * @param count - rows about to be processed
     * @returns true when all of them fit
     */
    takeEvidence(count) {
      const wanted = Math.max(0, Number.isInteger(count) ? count : 0)
      if (budget.evidenceEntries + wanted > LIMITS.evidenceEntries) {
        budget.noteLimit()
        return false
      }
      budget.evidenceEntries += wanted
      return true
    },

    /**
     * Take one historical check-record probe.
     * @returns true when the probe is inside the budget
     */
    takeCheckRecordProbe() {
      if (budget.checkRecordProbes >= LIMITS.checkRecordProbes) {
        budget.noteLimit()
        return false
      }
      budget.checkRecordProbes += 1
      return true
    },

    /**
     * Account JSON bytes before a read succeeds or fails.
     * @param bytes - bytes about to be read
     * @returns true when the read fits the cumulative budget
     */
    takeJsonBytes(bytes) {
      const wanted = Number.isInteger(bytes) && bytes > 0 ? bytes : 0
      if (budget.jsonBytes + wanted > LIMITS.jsonBytes) {
        budget.noteLimit()
        return false
      }
      budget.jsonBytes += wanted
      return true
    },

    /**
     * The warning records to put on the response.
     * @returns fixed-code warnings, each message filled in by the caller
     */
    warningCodes() {
      return warnings.map((warning) => warning.code)
    }
  }
  return budget
}

/**
 * Read one JSON file within the request budget and the file-type rules.
 *
 * The file is looked at without following a link, opened, and then judged again through the open
 * handle: a path that is swapped between those two steps fails the device/inode comparison and is
 * refused instead of being read. A file with more than one hard link is refused as well, because its
 * content can change through another name.
 * @param budget - budget of this request
 * @param path - absolute file path
 * @param limitBytes - size limit of this file
 * @returns `{ ok: true, value, bytes }` or `{ ok: false, reason }`
 */
export async function readJsonFile(budget, path, limitBytes) {
  if (!budget.allowsIo()) return { ok: false, reason: READ_FAILURES.stopped }
  let before
  try {
    before = await lstat(path)
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? READ_FAILURES.missing : READ_FAILURES.unreadable
    }
  }
  if (!before.isFile()) return { ok: false, reason: READ_FAILURES.notRegular }
  if (before.nlink > 1) return { ok: false, reason: READ_FAILURES.multiLink }
  if (before.size > limitBytes) return { ok: false, reason: READ_FAILURES.tooLarge }
  if (!budget.takeJsonBytes(before.size)) return { ok: false, reason: READ_FAILURES.limit }
  if (!budget.allowsIo()) return { ok: false, reason: READ_FAILURES.stopped }
  let handle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'ENOENT' ? READ_FAILURES.missing : READ_FAILURES.unreadable
    }
  }
  try {
    const after = await handle.stat()
    if (!after.isFile()) return { ok: false, reason: READ_FAILURES.notRegular }
    if (after.nlink > 1) return { ok: false, reason: READ_FAILURES.multiLink }
    if (after.dev !== before.dev || after.ino !== before.ino) return { ok: false, reason: READ_FAILURES.unreadable }
    if (after.size > limitBytes) return { ok: false, reason: READ_FAILURES.tooLarge }
    // The file may have grown between the two stats. The extra bytes are accounted before they are
    // read, so a growing file can never overrun the request budget.
    if (after.size > before.size && !budget.takeJsonBytes(after.size - before.size)) {
      return { ok: false, reason: READ_FAILURES.limit }
    }
    const wanted = Math.min(after.size, limitBytes)
    const buffer = Buffer.allocUnsafe(wanted)
    let offset = 0
    while (offset < wanted) {
      const { bytesRead } = await handle.read(buffer, offset, wanted - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    let text
    try {
      text = buffer.subarray(0, offset).toString('utf8')
    } catch {
      return { ok: false, reason: READ_FAILURES.unreadable }
    }
    let value
    try {
      value = JSON.parse(text)
    } catch {
      return { ok: false, reason: READ_FAILURES.invalidJson }
    }
    return { ok: true, value, bytes: offset }
  } catch {
    return { ok: false, reason: READ_FAILURES.unreadable }
  } finally {
    await handle.close().catch(() => {})
  }
}
