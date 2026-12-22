/**
 * Pure evidence helpers of the live DSH host: observed tool reads, result-file writes and the
 * matching against the plugin's frozen required reads/originals.
 *
 * Nothing here asks a model, runs a tool or trusts a self-report. A read fact exists only for a file
 * whose full line window was actually returned by the DSH `read` tool to the bound reviewer child and
 * whose on-disk bytes carry a digest; a result-file hand-over exists only for a successful DSH `write`
 * whose canonical result path and written bytes match the registered original. A partial read, a
 * truncated line, a changed file or a shell-written file produces no fact.
 *
 * @module dsh-slice-pipeline/slice-module/live-originals
 */

import { createHash } from 'node:crypto'
import { toSlash } from './fs-utils.js'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Lowercase slash-normalized path identity used only for comparing paths. */
export function pathIdentityOf(value) {
  const text = toSlash(String(value ?? '')).trim()
  if (text === '') return ''
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** SHA-256 of a UTF-8 string or buffer, lowercase hex. */
export function sha256Of(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Whether one line window was truncated by the read tool's per-line cap. */
export function lineWasTruncated(text) {
  return typeof text === 'string' && /\.\.\. \(line truncated to \d+ chars\)$/.test(text)
}

/**
 * The files a reviewer child read completely.
 *
 * A read record comes from one successful DSH `read` call: `{ agentId, path, offset, lines, totalLines,
 * digest, bytes }`. Several windows of the same file are combined only when they cover lines
 * `1..totalLines` without gaps, overlaps, missing lines or truncated lines and every window was taken
 * from the same bytes (same digest). Anything less never becomes a complete read.
 * The observed text comes from the actual successful `read` result lines, never from re-reading the
 * file on disk after the tool finished. A record's `path` is the exact path the tool opened; callers
 * match it against the host-derived expected material path, never against a digest alone.
 * @param records - observed read records `{ agentId, runId?, path, offset, lines, totalLines }`
 * @param options - `{ agentId, runId }` limits the records to the bound reviewer child and its one run
 * @returns `Map<pathIdentity, { path, totalLines, text }>`
 */
export function completeReadsOf(records, { agentId = '', runId = '' } = {}) {
  const wanted = textOf(agentId)
  const wantedRun = textOf(runId)
  const groups = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    if (!isPlainObject(record)) continue
    if (wanted !== '' && textOf(record.agentId) !== wanted) continue
    if (wantedRun !== '' && textOf(record.runId) !== wantedRun) continue
    const path = textOf(record.path)
    if (path === '') continue
    const key = pathIdentityOf(path)
    if (key === '') continue
    const list = groups.get(key) ?? []
    list.push(record)
    groups.set(key, list)
  }
  const complete = new Map()
  for (const [key, list] of groups) {
    if (list.length === 0) continue
    const totals = new Set(list.map((item) => (Number.isInteger(item.totalLines) ? item.totalLines : -1)))
    if (totals.size !== 1) continue
    const totalLines = [...totals][0]
    if (totalLines < 0) continue
    if (list.some((item) => !Number.isInteger(item.offset) || item.offset < 1)) continue
    if (list.some((item) => !Array.isArray(item.lines))) continue
    if (list.some((item) => item.lines.some((line) => lineWasTruncated(line?.text)))) continue
    // Overlapping or repeated windows are fine as long as every line 1..totalLines is present with
    // the same text; a gap, an out-of-range line or two different texts for one line is not a full read.
    const byNumber = new Map()
    let ok = true
    for (const window of list) {
      for (let index = 0; index < window.lines.length; index += 1) {
        const line = window.lines[index]
        if (!Number.isInteger(line?.number) || line.number < 1 || line.number > totalLines) { ok = false; break }
        const previous = byNumber.get(line.number)
        if (previous !== undefined && previous !== line.text) { ok = false; break }
        byNumber.set(line.number, typeof line.text === 'string' ? line.text : '')
      }
      if (!ok) break
    }
    if (!ok || byNumber.size !== totalLines) continue
    const first = list[0]
    const text = Array.from({ length: totalLines }, (_, index) => byNumber.get(index + 1)).join('\n')
    complete.set(key, {
      path: first.path,
      totalLines,
      text
    })
  }
  return complete
}

/**
 * The text a complete `read` of one frozen blob must have returned: UTF-8 decoded, CRLF normalized to
 * LF, and one trailing newline (if the blob has one) removed because the read tool returns lines.
 * @param frozenBytes - raw frozen bytes
 * @returns normalized joined-lines text
 */
export function frozenLinesTextOf(frozenBytes) {
  const text = Buffer.isBuffer(frozenBytes)
    ? frozenBytes.toString('utf8')
    : Buffer.from(frozenBytes instanceof Uint8Array ? frozenBytes : String(frozenBytes ?? ''), 'utf8').toString('utf8')
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
}

/**
 * The observed successful DSH `write` that produced the registered review original.
 *
 * The match requires the same child actor, the exact canonical result path and the registered SHA-256
 * prefix of the written bytes (`value.after` from the DSH `write` tool's canonical result). A write by
 * another session, another path, a failed call or different bytes is not this hand-over.
 * @param options - `{ writes, childId, resultPath, resultSha12 }`
 * @returns the matching write record, or null
 */
export function resultWriteOf({ writes = [], childId = '', runId = '', resultPath = '', resultSha12 = '' } = {}) {
  const actor = textOf(childId)
  const wantedRun = textOf(runId)
  const target = pathIdentityOf(resultPath)
  const prefix = textOf(resultSha12).toLowerCase()
  if (actor === '' || target === '') return null
  for (const write of Array.isArray(writes) ? writes : []) {
    if (!isPlainObject(write)) continue
    if (textOf(write.agentId) !== actor) continue
    if (wantedRun !== '' && textOf(write.runId) !== wantedRun) continue
    if (pathIdentityOf(write.path) !== target) continue
    if (write.isError === true) continue
    const digest = textOf(write.sha256).toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(digest)) continue
    if (prefix !== '' && !digest.startsWith(prefix)) continue
    return write
  }
  return null
}

/**
 * Turn complete observed reads into the read facts `strong-review.js` judges, bound by exact expected
 * material path and actual returned lines. A same-hash bystander file at another path never matches:
 * each required item names its host-derived `materialPath` and the normalized `frozenText` that the
 * successful `read` of that path must have returned.
 * @param options - `{ completeReads, requiredReads, requiredOriginals }`
 *   `completeReads`: `Map<pathIdentity, { path, totalLines, text }>` keyed by the actual read path
 *   `requiredReads`: `[{ kind, side, path, materialPath, sha256, frozenText }]`
 *   `requiredOriginals`: `[{ role, path, materialPath, sha256, frozenText, altPaths? }]`
 * @returns `{ reads }` normalized read facts
 */
export function readFactsOf({ completeReads = new Map(), requiredReads = [], requiredOriginals = [] } = {}) {
  const reads = []
  const seen = new Set()
  const push = (fact) => {
    const key = [fact.kind, fact.side, fact.path, fact.sha256].join('\u0000')
    if (seen.has(key)) return
    seen.add(key)
    reads.push(fact)
  }
  const complete = completeReads instanceof Map ? [...completeReads.values()] : []
  for (const required of Array.isArray(requiredReads) ? requiredReads : []) {
    if (!isPlainObject(required)) continue
    const kind = textOf(required.kind)
    const side = textOf(required.side)
    const path = textOf(required.path)
    const materialPath = pathIdentityOf(required.materialPath)
    const sha = textOf(required.sha256).toLowerCase()
    if (kind === '' || path === '' || materialPath === '' || !/^[0-9a-f]{64}$/.test(sha)) continue
    const observed = complete.find((read) => pathIdentityOf(read.path) === materialPath)
    if (observed === undefined) continue
    if (typeof required.frozenText !== 'string' || observed.text !== required.frozenText) continue
    push({ kind, side, path, sha256: sha })
  }
  for (const original of Array.isArray(requiredOriginals) ? requiredOriginals : []) {
    if (!isPlainObject(original)) continue
    const materialPath = pathIdentityOf(original.materialPath)
    const sha = textOf(original.sha256).toLowerCase()
    if (materialPath === '' || !/^[0-9a-f]{64}$/.test(sha)) continue
    const observed = complete.find((read) => pathIdentityOf(read.path) === materialPath)
    if (observed === undefined) continue
    if (typeof original.frozenText !== 'string' || observed.text !== original.frozenText) continue
    const names = [textOf(original.path), ...(Array.isArray(original.altPaths) ? original.altPaths.map(textOf) : [])]
      .filter((name) => name !== '')
    for (const name of names) push({ kind: 'original', side: '', path: name, sha256: sha })
  }
  return { reads }
}

/**
 * Normalize one observed read window from the DSH `read` tool's canonical result value.
 * @param value - the `read` tool's canonical result `{ path, offset, lines, totalLines }`
 * @returns `{ path, offset, lines, totalLines }` or null
 */
export function readWindowOf(value) {
  if (!isPlainObject(value)) return null
  const path = textOf(value.path)
  if (path === '') return null
  const offset = Number.isInteger(value.offset) && value.offset >= 1 ? value.offset : null
  const totalLines = Number.isInteger(value.totalLines) && value.totalLines >= 0 ? value.totalLines : null
  if (offset === null || totalLines === null || !Array.isArray(value.lines)) return null
  const lines = value.lines
    .filter(isPlainObject)
    .map((line) => ({ number: Number.isInteger(line.number) ? line.number : null, text: typeof line.text === 'string' ? line.text : '' }))
  return { path, offset, lines, totalLines }
}

/**
 * Normalize one observed write from the DSH `write` tool's canonical result value.
 * @param options - `{ agentId, runId, callId, value, at }`
 * @returns `{ agentId, runId, callId, path, sha256, bytes, at }` or null
 */
export function writeRecordOf({ agentId = '', runId = '', callId = '', value = null, at = '' } = {}) {
  if (!isPlainObject(value)) return null
  const path = textOf(value.path)
  const after = typeof value.after === 'string' ? value.after : null
  if (path === '' || after === null) return null
  return {
    agentId: textOf(agentId),
    runId: textOf(runId),
    callId: textOf(callId),
    path,
    sha256: sha256Of(after),
    bytes: Buffer.byteLength(after, 'utf8'),
    at: textOf(at)
  }
}
