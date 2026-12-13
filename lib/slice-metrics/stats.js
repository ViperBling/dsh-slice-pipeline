/**
 * Statistics of one module, reconstructed only from what the module record already stores.
 *
 * Nothing here scans a session log, writes a record back, or guesses a missing number. Every metric
 * is either a count of records that exist, a duration derived from intervals with two valid ends, or
 * `null`. A subset that is usable while something is missing is marked `partial`, so the page can say
 * "部分数据" instead of presenting a sample as the whole truth.
 *
 * The two levels share one code path: a Slice detail and the module summary are built from the same
 * per-Slice facts, so a Slice's numbers and their contribution to the module never drift apart.
 */

import { basename, join } from 'node:path'

import { isSamePlace, probePath } from '../slice-module/module-layout.js'
import { pathKey, toSlash } from '../slice-module/fs-utils.js'
import { PATH_KIND, guardIntact, isPlainObject, readJsonFile, samePathIdentity, statIdentityOf } from './budget.js'
import {
  ARTIFACT_CATEGORIES, COMPLETENESS, DELIVERED_STATUSES, KNOWN_SLICE_STATUSES, LIMITS,
  TERMINAL_STATUSES, WAIT_STOP_KINDS, WARNING_CODES, partBelongsToSlice, safeCount, safeEnum,
  safeRatio, safeSliceId, safeText, safeTimestamp
} from './contract.js'
import {
  instantOf, intersectIntervals, subtractIntervals, totalIntervals, unionIntervals
} from './intervals.js'
import { measureSliceMaterials } from './artifacts.js'
import { WORKFLOW_MODES } from '../slice-module/workflow.js'

/** Slice sizes the contract allows. */
export const SLICE_SIZES = Object.freeze(['small', 'medium', 'large'])

/** The two review stages a recorded round can name directly. */
const REVIEW_STAGES = Object.freeze(['review', 'recheck'])

/**
 * Strictest value that still describes the whole set.
 * @param values - completeness values, nulls ignored
 * @returns complete only when every known value is complete
 */
function combineCompleteness(values) {
  const known = values.filter((value) => typeof value === 'string')
  if (known.length === 0) return COMPLETENESS.missing
  if (known.every((value) => value === COMPLETENESS.complete)) return COMPLETENESS.complete
  if (known.every((value) => value === COMPLETENESS.missing)) return COMPLETENESS.missing
  return COMPLETENESS.partial
}

/**
 * Whether a Slice is over for good.
 * @param status - stored Slice status
 * @returns true for a terminal status
 */
function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status)
}

/**
 * Classify the Slices of one module into the documented, deliberately overlapping buckets.
 * @param slices - stored Slice records
 * @returns the `sliceCounts` object
 */
export function sliceCountsOf(slices) {
  const list = Array.isArray(slices) ? slices : []
  const counts = { total: list.length, delivered: 0, inProgress: 0, planned: 0, blocked: 0, ended: 0 }
  let unclassified = 0
  for (const slice of list) {
    if (!isPlainObject(slice) || safeSliceId(slice.id) === null) {
      unclassified += 1
      continue
    }
    const status = typeof slice.status === 'string' ? slice.status : ''
    const delivered = DELIVERED_STATUSES.includes(status)
    const ended = TERMINAL_STATUSES.includes(status)
    if (delivered) counts.delivered += 1
    if (ended) counts.ended += 1
    if (status === 'planned') counts.planned += 1
    else if (status === 'blocked') counts.blocked += 1
    else if (KNOWN_SLICE_STATUSES.includes(status) && !delivered && !ended) counts.inProgress += 1
    else if (!KNOWN_SLICE_STATUSES.includes(status)) unclassified += 1
  }
  return {
    ...counts,
    completeness: unclassified === 0 ? COMPLETENESS.complete : COMPLETENESS.partial
  }
}

/**
 * The run mark of one check entry, with its three real states. "Not there" and "there but damaged"
 * must stay apart: a blank or non-string mark is a broken reference, not an old record without one.
 * @param entry - stored check entry
 * @returns `{ state, value }` with state `absent`, `valid` or `invalid`
 */
function runMarkOf(entry) {
  const raw = entry?.runId
  if (raw === undefined || raw === null) return { state: 'absent', value: '' }
  if (typeof raw !== 'string') return { state: 'invalid', value: '' }
  const text = raw.trim()
  if (text === '' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text)) return { state: 'invalid', value: text }
  return { state: 'valid', value: text }
}

/**
 * One stored hexadecimal revision mark, or null.
 * @param value - stored value
 * @returns the mark, or null
 */
function hashOf(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{7,64}$/.test(value) ? value : null
}

/**
 * Which review round a fix-round check answers, read from the delivery name the check recorded.
 *
 * A fix round hands the Tasker a result file named `<part>-fix-R<round>.json` (the round of the
 * review whose problems are being fixed). That name, together with the check's own part and the
 * review that references this check, is the evidence that the delivery belongs to one review round;
 * it needs no time ordering and no access to the delivery file itself.
 * @param resultPath - stored delivery path of the check
 * @returns `{ part, round }`, or null when the name is not a fix delivery name
 */
function fixDeliveryOf(resultPath) {
  if (typeof resultPath !== 'string' || resultPath.trim() === '') return null
  const name = toSlash(resultPath.trim()).split('/').pop() ?? ''
  const match = /^(S\d{2}(?:-[a-z]|-SE|-SP)?)-fix-R(\d+)\.json$/.exec(name)
  if (match === null) return null
  const part = safeSliceId(match[1])
  const round = Number(match[2])
  if (part === null || !Number.isSafeInteger(round) || round < 1) return null
  return { part, round }
}

/**
 * The three real states of the record pointer on one check entry. A written but unusable pointer is a
 * damaged reference, not the old shape that never had one.
 * @param entry - stored check entry
 * @returns `absent`, `valid` or `invalid`
 */
function pointerStateOf(entry) {
  const raw = entry?.checkFile
  if (raw === undefined || raw === null) return 'absent'
  if (typeof raw !== 'string' || raw.trim() === '') return 'invalid'
  return 'valid'
}

/** The trimmed pointer text of one entry, or null when it carries none. */
function pointerTextOf(entry) {
  return pointerStateOf(entry) === 'valid' ? entry.checkFile.trim() : null
}

/**
 * Normalize the check entries of one Slice into the fields the contract projects.
 * @param slice - stored Slice record
 * @returns `{ list, present, completeness }`
 */
function checksOf(slice) {
  const raw = Array.isArray(slice?.checks) ? slice.checks : null
  if (raw === null) return { list: [], present: false, completeness: COMPLETENESS.partial }
  let damaged = false
  const list = []
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      damaged = true
      continue
    }
    const n = safeCount(entry.n)
    if (n === null || n < 1) damaged = true
    // A written but unreadable part or run mark is damage, not an old record: both are used to prove a
    // historical record belongs to this Slice.
    if (entry.part !== undefined && entry.part !== null && safeSliceId(entry.part) === null) damaged = true
    if (runMarkOf(entry).state === 'invalid') damaged = true
    list.push({
      n,
      at: safeTimestamp(entry.at),
      passed: entry.passed === true ? true : (entry.passed === false ? false : null),
      skipped: entry.skipped === true,
      unbased: entry.unbased === true,
      part: safeSliceId(entry.part),
      fromStatus: safeEnum(entry.fromStatus, KNOWN_SLICE_STATUSES),
      checkFile: pointerTextOf(entry),
      pointerState: pointerStateOf(entry),
      partRaw: entry.part,
      runMark: runMarkOf(entry),
      commit: hashOf(entry.commit),
      fixDelivery: fixDeliveryOf(entry.resultPath)
    })
  }
  return {
    list,
    present: true,
    completeness: damaged ? COMPLETENESS.partial : COMPLETENESS.complete
  }
}

/** The fixed summary text the runner writes when a command was cancelled before it started. */
const NOT_STARTED_SUMMARY = '（检查已被手动停止，这条命令没有运行）'

/** Names a check record may have: the run-addressed one and the old shared one. */
const RUN_RECORD_NAME = /^check-(\d+)\.([A-Za-z0-9][A-Za-z0-9._-]*)\.json$/
const SHARED_RECORD_NAME = /^check-(\d+)\.json$/

/**
 * The one record name an entry may name, worked out from the entry alone.
 *
 * The pointer may only name the standard record name of its own check number; a run-addressed name
 * must carry the entry's run mark, and the old shared name is only allowed for an entry that has
 * neither a pointer nor a run mark. Anything else is a damaged reference and is not read.
 * @param check - normalized check entry
 * @returns `{ name, addressed }` or `{ problem }`
 */
function candidateRecordName(check) {
  if (check.n === null) return { problem: 'number' }
  if (check.pointerState === 'invalid') return { problem: 'pointer' }
  if (check.pointerState === 'valid') {
    const name = basename(check.checkFile)
    const run = RUN_RECORD_NAME.exec(name)
    if (run !== null) {
      if (Number(run[1]) !== check.n) return { problem: 'number' }
      if (check.runMark.state !== 'valid') return { problem: 'run' }
      if (run[2] !== check.runMark.value) return { problem: 'run' }
      return { name, addressed: true }
    }
    if (SHARED_RECORD_NAME.test(name)) {
      // A pointer to the shared name belongs to the shape that never had pointers: refuse it.
      return { problem: 'pointer' }
    }
    return { problem: 'name' }
  }
  if (check.runMark.state === 'invalid') return { problem: 'run' }
  if (check.runMark.state === 'valid') return { problem: 'run' }
  return { name: `check-${check.n}.json`, addressed: false }
}

/**
 * Project one stored verification record into the fields the statistics read.
 * @param entry - stored record
 * @returns the normalized record
 */
function normalizeVerification(entry) {
  const duration = Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? entry.durationMs : null
  const command = typeof entry.command === 'string' && entry.command.trim() !== ''
    && safeEnum(entry.kind, ['build', 'test']) !== null
  return {
    startedAt: safeTimestamp(entry.startedAt),
    durationMs: duration,
    passed: entry.passed === true ? true : (entry.passed === false ? false : null),
    stale: entry.stale === true,
    skipped: entry.skipped === true,
    reused: entry.reused === true,
    cancelled: entry.cancelled === true,
    // The runner writes this exact sentence only when the command was stopped before it started.
    notStarted: entry.cancelled === true && entry.summary === NOT_STARTED_SUMMARY,
    check: safeCount(entry.check),
    kind: safeEnum(entry.kind, ['build', 'test']),
    // Only a record that names the command it ran is execution evidence; a manual remark is not.
    command
  }
}

/**
 * Normalize embedded `slice.verifications` straight from the verified module document.
 * @param slice - stored Slice record carrying an `verifications` array
 * @returns normalized verification result tagged `fromDisk: false`
 */
function embeddedVerificationsOf(slice) {
  let damaged = false
  const list = []
  for (const entry of slice.verifications) {
    if (!isPlainObject(entry)) {
      damaged = true
      continue
    }
    list.push(normalizeVerification(entry))
  }
  return {
    list,
    known: true,
    completeness: damaged ? COMPLETENESS.partial : COMPLETENESS.complete,
    evidenceTruncated: false,
    fromDisk: false,
    stopped: false
  }
}

/**
 * The recorded verifications of one Slice.
 *
 * A current record carries `verifications` itself. Only when that array is missing does the old
 * format get re-read. A record is only read when its name, number, part, run mark and the directory
 * object it lives in can all be proved; every candidate name costs one probe before any path is
 * looked at, and the probe limit, cancellation and deadline stop the loop instead of being checked
 * afterwards. The patch, log or command output a record points at is never opened.
 * @param slice - stored Slice record
 * @param checks - result of `checksOf`
 * @param sliceDir - `{ dir, identity }` of the verified real Slice directory, or null
 * @param sliceId - validated id of the Slice being summarised
 * @param budget - request budget
 * @returns `{Promise<{ list, known, completeness, evidenceTruncated, fromDisk, stopped }>}`
 */
async function verificationsOf(slice, checks, sliceDir, sliceId, budget) {
  if (Array.isArray(slice?.verifications)) return embeddedVerificationsOf(slice)
  if (checks.list.length === 0) {
    return {
      list: [],
      known: false,
      completeness: COMPLETENESS.partial,
      evidenceTruncated: false,
      fromDisk: false,
      stopped: false
    }
  }
  if (sliceDir === null) {
    const stopped = !budget.allowsIo()
    return {
      list: [],
      known: false,
      completeness: stopped ? COMPLETENESS.missing : COMPLETENESS.partial,
      evidenceTruncated: false,
      fromDisk: true,
      stopped
    }
  }
  const list = []
  let complete = true
  let evidenceTruncated = false
  let knownBasis = false
  let stopped = false
  for (const check of checks.list) {
    if (!budget.allowsIo()) {
      complete = false
      stopped = true
      break
    }
    // Each candidate name costs one probe before any disk access is started; an exhausted or cancelled
    // request stops here instead of after the look.
    if (!budget.takeCheckRecordProbe()) {
      complete = false
      break
    }
    const candidate = candidateRecordName(check)
    if (candidate.problem !== undefined) {
      complete = false
      continue
    }
    // A pointer must name a file of this very Slice directory: a pointer elsewhere is damaged, even
    // when the file name itself looks standard.
    if (candidate.addressed) {
      const spelledDirectory = pathKey(join(check.checkFile, '..'))
      if (spelledDirectory !== pathKey(sliceDir.dir)) {
        complete = false
        continue
      }
    }
    const absolute = join(sliceDir.dir, candidate.name)
    const before = await statIdentityOf(budget, absolute)
    if (before.kind === PATH_KIND.stopped) {
      complete = false
      stopped = true
      break
    }
    if (before.kind !== PATH_KIND.file || before.nlink !== 1) {
      complete = false
      continue
    }
    const read = await readJsonFile(budget, absolute, LIMITS.checkRecordBytes)
    if (!read.ok) {
      complete = false
      if (read.reason === 'stopped') stopped = true
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      continue
    }
    const after = await statIdentityOf(budget, absolute)
    if (after.kind === PATH_KIND.stopped) {
      complete = false
      stopped = true
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      break
    }
    if (!samePathIdentity(before, after)) {
      // The file was replaced between the look and the read: nothing read from it may be adopted.
      complete = false
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      continue
    }
    const record = read.value
    if (!isPlainObject(record) || record.n !== check.n) {
      complete = false
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      continue
    }
    const fileMark = runMarkOf(record)
    const runOk = candidate.addressed
      ? (check.runMark.state === 'valid' && fileMark.state === 'valid' && check.runMark.value === fileMark.value)
      : (check.runMark.state === 'absent' && fileMark.state === 'absent')
    const recordPart = safeSliceId(record.part)
    if (!runOk || check.part === null || recordPart !== check.part
      || !partBelongsToSlice(recordPart, sliceId)) {
      // A record of another part, another run, or one whose part cannot be read is not this Slice's.
      complete = false
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      continue
    }
    if (!Array.isArray(record.verifications)) {
      complete = false
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      continue
    }
    knownBasis = true
    for (const entry of record.verifications) {
      if (!budget.takeEvidence(1)) {
        evidenceTruncated = true
        complete = false
        if (list.length === 0) knownBasis = false
        break
      }
      if (!isPlainObject(entry)) {
        complete = false
        continue
      }
      list.push(normalizeVerification(entry))
    }
    if (evidenceTruncated) break
  }
  // The directory must still be the same object it was before the reads; otherwise every record taken
  // from it is suspect and the Slice keeps its missing/present numbers.
  const afterDir = await statIdentityOf(budget, sliceDir.dir)
  if (afterDir.kind === PATH_KIND.stopped) {
    return { list: [], known: false, completeness: COMPLETENESS.missing, evidenceTruncated, fromDisk: true, stopped: true }
  }
  if (!samePathIdentity(sliceDir.identity, afterDir)) {
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return { list: [], known: false, completeness: COMPLETENESS.missing, evidenceTruncated, fromDisk: true, stopped }
  }
  return {
    list,
    known: knownBasis,
    completeness: complete ? COMPLETENESS.complete : COMPLETENESS.partial,
    evidenceTruncated,
    fromDisk: true,
    stopped
  }
}

/**
 * One review group: a part and round, de-duplicated across re-dispatches of the same round.
 */
function reviewGroupsOf(slice, checks, sliceId) {
  const raw = Array.isArray(slice?.reviews) ? slice.reviews : null
  if (raw === null) {
    // No review array means the review stage was never entered; a Slice that is already past the
    // material stage with no record at all is the damaged case, not an empty one.
    const reached = checks.present && checks.list.length > 0
    return { groups: [], present: false, completeness: reached ? COMPLETENESS.partial : COMPLETENESS.complete }
  }
  let damaged = false
  const buckets = new Map()
  for (const record of raw) {
    if (!isPlainObject(record)) {
      damaged = true
      continue
    }
    const part = safeSliceId(record.part)
    const round = safeCount(record.round)
    if (part === null || !partBelongsToSlice(part, sliceId) || round === null || round < 1) {
      damaged = true
      continue
    }
    const key = `${part}|${round}`
    const bucket = buckets.get(key) ?? { part, round, records: [] }
    bucket.records.push(record)
    buckets.set(key, bucket)
  }
  const groups = []
  for (const bucket of buckets.values()) {
    const effective = bucket.records.find((record) => safeTimestamp(record.ingestedAt) !== null)
      ?? bucket.records[0]
    const ingestedAt = safeTimestamp(effective.ingestedAt)
    const skipped = effective.skipped === true
    const invalidated = bucket.records.some((record) => record.invalidated === true)
    const directStage = safeEnum(effective.stage, REVIEW_STAGES)
      ?? bucket.records.map((record) => safeEnum(record.stage, REVIEW_STAGES)).find((stage) => stage !== null)
      ?? null
    groups.push({
      part: bucket.part,
      round: bucket.round,
      at: safeTimestamp(effective.at),
      ingestedAt,
      invalidated,
      skipped,
      completed: ingestedAt !== null && !skipped,
      directStage,
      check: safeCount(effective.check),
      commit: hashOf(effective.commit)
    })
  }
  groups.sort((left, right) => {
    const leftAt = left.ingestedAt === null ? '' : left.ingestedAt
    const rightAt = right.ingestedAt === null ? '' : right.ingestedAt
    return leftAt.localeCompare(rightAt) || left.part.localeCompare(right.part) || left.round - right.round
  })
  return { groups, present: true, completeness: damaged ? COMPLETENESS.partial : COMPLETENESS.complete }
}

/**
 * Decide the stage of every completed review round from direct or provably linked evidence.
 *
 * A recorded `stage` is direct evidence and wins. Without one, a round is a recheck only when the
 * review is bound to a check of its own part and that check names the fix delivery of the previous
 * completed review of the same part (same part, same round, ordered after it). A first review is only
 * proved initial when its check really belongs to the part and names a normal (non-fix) run state.
 * Missing fields stay unclassified: absence of evidence is not a stage.
 * @param groups - review groups, sorted by ingestion
 * @param checks - result of `checksOf`
 * @returns a new group list with `isRecheck` set
 */
function classifyReviews(groups, checks) {
  const byNumber = new Map()
  for (const check of checks.list) {
    if (check.n !== null) byNumber.set(check.n, check)
  }
  const completedByPart = new Map()
  const classified = []
  for (const group of groups) {
    const completedBefore = completedByPart.get(group.part) ?? []
    let isRecheck = null
    if (!group.completed) {
      isRecheck = null
    } else if (group.directStage === 'recheck') {
      isRecheck = true
    } else if (group.directStage === 'review') {
      isRecheck = false
    } else {
      const check = group.check === null ? undefined : byNumber.get(group.check)
      // The check the review names has to belong to the same part, both sides readable.
      const boundToPart = check !== undefined && check.part !== null && check.part === group.part
      if (boundToPart) {
        const previous = completedBefore[completedBefore.length - 1]
        if (previous !== undefined && linkedFixOf(previous, group, check)) isRecheck = true
        else if (completedBefore.length === 0 && check.fromStatus !== null && check.fromStatus !== 'fixing') {
          isRecheck = false
        }
      }
    }
    classified.push({ ...group, isRecheck })
    if (group.completed) {
      completedBefore.push(group)
      completedByPart.set(group.part, completedBefore)
    }
  }
  return classified
}

/**
 * Whether one check is the recorded fix delivery of the previous completed review round.
 *
 * The tie is the delivery name the check saved (`<part>-fix-R<round>.json`): it names the part and
 * the review round being fixed, so an extra failed attempt between the two reviews does not break
 * the link. The review must be bound to this check, both must name the same part, the check must come
 * after the review was taken back, and a voided previous review proves nothing.
 * @param previous - previous completed review group of the same part
 * @param group - current review group being classified
 * @param check - check the current review is bound to
 * @returns true when the link is proved
 */
function linkedFixOf(previous, group, check) {
  if (!previous || previous.invalidated) return false
  if (previous.part !== group.part || group.part === null) return false
  if (previous.check === null || group.check === null || check.n === null) return false
  if (group.check !== check.n) return false
  if (check.part === null || check.part !== group.part) return false
  if (check.n <= previous.check) return false
  const delivery = check.fixDelivery
  if (delivery === null || delivery.part !== group.part || delivery.round !== previous.round) return false
  const previousIngested = instantOf(previous.ingestedAt)
  const deliveredAt = instantOf(check.at)
  if (previousIngested === null || deliveredAt === null || deliveredAt < previousIngested) return false
  if (group.commit !== null && check.commit !== null && group.commit !== check.commit) return false
  return true
}

/**
 * Attributable activity instants of one Slice.
 *
 * Only timestamps the record itself attributes to this Slice are used: the design dispatch and its
 * delivery, check runs, review dispatches and receipts, and the lifecycle stamps. The module's own
 * timestamps are never borrowed.
 * @param slice - stored Slice record
 * @param checks - result of `checksOf`
 * @param verifications - result of `verificationsOf`
 * @param reviews - review groups
 * @returns the valid instants
 */
function activityInstantsOf(slice, checks, verifications, reviews) {
  const values = []
  const push = (value) => {
    const parsed = instantOf(value)
    if (parsed !== null) values.push({ instant: parsed, original: value })
  }
  if (isPlainObject(slice?.designDispatch)) {
    push(slice.designDispatch.at)
    push(slice.designDispatch.ingestedAt)
  }
  if (isPlainObject(slice?.pendingCheck)) push(slice.pendingCheck.startedAt)
  for (const check of checks.list) push(check.at)
  for (const verification of verifications.list) push(verification.startedAt)
  for (const review of reviews) {
    push(review.at)
    push(review.ingestedAt)
  }
  push(slice?.acceptedAt)
  push(slice?.submittedAt)
  push(slice?.abandonedAt)
  push(slice?.revertedAt)
  values.sort((left, right) => left.instant - right.instant)
  return values
}

/**
 * Wait intervals this Slice has recorded: explicit stops that wait for the user to decide.
 *
 * A stop that is still open, a technical stop or an unknown reason is not evidence. When no recorded
 * stop names a closed waiting interval, the value is unknown (null), not zero: nothing in the record
 * says the user did not wait. Only when a closed wait exists and every part of it is covered by a
 * known run does the known value become 0.
 * @param stops - all stop records of the module, already counted against the request budget
 * @param sliceId - Slice the stop must belong to
 * @returns `{ intervals, known, completeness }`
 */
function waitIntervalsOf(stops, sliceId) {
  const intervals = []
  let candidates = 0
  for (const stop of Array.isArray(stops) ? stops : []) {
    if (!isPlainObject(stop) || String(stop.sliceId ?? '') !== String(sliceId ?? '')) continue
    if (!WAIT_STOP_KINDS.includes(stop.kind)) continue
    candidates += 1
    const start = instantOf(stop.at)
    const end = instantOf(stop.resolvedAt)
    if (start === null || end === null || end <= start) continue
    intervals.push({ start, end })
  }
  if (candidates === 0) return { intervals, known: false, completeness: COMPLETENESS.missing }
  return {
    intervals,
    known: intervals.length > 0,
    completeness: intervals.length === candidates ? COMPLETENESS.complete : COMPLETENESS.partial
  }
}

/**
 * Execution intervals of one verification list. Skipped, reused and non-command evidence is excluded
 * before anything is timed; a `stale` record did really run, so its interval stays.
 * @param verifications - normalized verification records
 * @returns `{ intervals, executed }`; a real command of zero length still counts as executed
 */
function executionIntervalsOf(verifications) {
  const intervals = []
  const executed = []
  for (const verification of verifications) {
    if (verification.command !== true || verification.skipped || verification.reused || verification.notStarted) continue
    if (verification.durationMs === null) continue
    const start = instantOf(verification.startedAt)
    if (start === null) continue
    executed.push(verification)
    if (verification.durationMs <= 0) continue
    intervals.push({ start, end: start + verification.durationMs })
  }
  return { intervals, executed }
}

/**
 * Rework execution intervals: only commands that ran as part of a fix round (`fromStatus` fixing).
 * @param executed - verifications that really ran
 * @param checks - result of `checksOf`
 * @returns the intervals
 */
function reworkIntervalsOf(executed, checks) {
  const byNumber = new Map()
  for (const check of checks.list) {
    if (check.n !== null) byNumber.set(check.n, check)
  }
  const intervals = []
  for (const verification of executed) {
    const check = verification.check === null ? undefined : byNumber.get(verification.check)
    if (check === undefined || check.fromStatus !== 'fixing') continue
    const start = instantOf(verification.startedAt)
    if (start === null || verification.durationMs === null) continue
    if (verification.durationMs <= 0) continue
    intervals.push({ start, end: start + verification.durationMs })
  }
  return intervals
}

/** The `time` group of one Slice. */
function timeOfSlice({ wallWindow, ongoing, activeIntervals, executed, wait, activeCompleteness }) {
  const activeMs = executed.length === 0 ? null : totalIntervals(activeIntervals)
  const wallMs = wallWindow === null ? null : wallWindow.end - wallWindow.start
  const evidence = unionIntervals([...activeIntervals, ...wait.intervals])
  const hasEvidence = activeMs !== null || wait.intervals.length > 0
  const unknownMs = wallWindow === null || !hasEvidence
    ? null
    : (wallWindow.end - wallWindow.start)
      - totalIntervals(intersectIntervals(evidence, wallWindow))
  const waitUserMs = wait.known ? totalIntervals(subtractIntervals(wait.intervals, activeIntervals)) : null
  return {
    wallMs,
    wallOngoing: ongoing,
    wallCompleteness: wallMs === null
      ? COMPLETENESS.missing
      : (ongoing ? COMPLETENESS.partial : COMPLETENESS.complete),
    activeMs,
    activeCompleteness: activeMs === null ? COMPLETENESS.missing : activeCompleteness,
    activeBasis: activeMs === null ? null : 'recorded-validation',
    waitUserMs,
    waitUserCompleteness: wait.completeness,
    idleMs: null,
    unknownMs
  }
}

/**
 * The `checks` group of one Slice. A missing list stays null: no record proves the Slice ran no check.
 * @param checks - result of `checksOf`
 * @returns the counts
 */
function checksGroupOf(checks) {
  if (!checks.present) {
    return {
      total: null,
      passed: null,
      failed: null,
      skipped: null,
      unbased: null,
      completeness: COMPLETENESS.missing
    }
  }
  let passed = 0
  let failed = 0
  let skipped = 0
  let unbased = 0
  for (const entry of checks.list) {
    if (entry.skipped) skipped += 1
    if (entry.unbased) unbased += 1
    if (!entry.skipped && entry.passed === true) passed += 1
    if (!entry.skipped && entry.passed === false) failed += 1
  }
  return { total: checks.list.length, passed, failed, skipped, unbased, completeness: checks.completeness }
}

/**
 * The `verifications` group of one Slice. Without any readable verification list the counts are null,
 * not zero, and a partial sum keeps the partial completeness it came with.
 * @param verifications - result of `verificationsOf`
 * @returns the counts
 */
function verificationsGroupOf(verifications) {
  if (!verifications.known) {
    return {
      total: null,
      executedPassed: null,
      executedFailed: null,
      staleExecuted: null,
      reused: null,
      skipped: null,
      unknown: null,
      completeness: verifications.completeness === COMPLETENESS.partial
        ? COMPLETENESS.partial
        : COMPLETENESS.missing
    }
  }
  const counts = {
    total: verifications.list.length,
    executedPassed: 0,
    executedFailed: 0,
    staleExecuted: 0,
    reused: 0,
    skipped: 0,
    unknown: 0
  }
  for (const verification of verifications.list) {
    if (verification.skipped) {
      counts.skipped += 1
      continue
    }
    if (verification.reused) {
      counts.reused += 1
      continue
    }
    // A command stopped before it started never ran, and a manual remark is not a command execution:
    // neither may be counted as a passed or failed run.
    if (verification.notStarted) {
      counts.skipped += 1
      continue
    }
    if (verification.command !== true) {
      counts.unknown += 1
      continue
    }
    if (verification.stale) {
      counts.staleExecuted += 1
      continue
    }
    if (verification.passed === true) counts.executedPassed += 1
    else if (verification.passed === false) counts.executedFailed += 1
    else counts.unknown += 1
  }
  return { ...counts, completeness: verifications.completeness }
}

/**
 * Usage counters of one Slice: the per-part counts when they carry real numbers, otherwise the old
 * total dispatch counter. The two are never added together. A trustworthy field is summed even when
 * another entry of the same group is damaged; only a group with no trustworthy number at all is null.
 * @param slice - stored Slice record
 * @returns `{ dispatches, dispatchesComplete, fixRounds, fixComplete }`
 */
function usageCountsOf(slice) {
  const usage = isPlainObject(slice?.usage) ? slice.usage : null
  const legacyDispatches = safeCount(slice?.dispatches)
  if (usage === null || Object.keys(usage).length === 0) {
    // The old format: only the total dispatch counter exists, and there is no fix-round evidence.
    return {
      dispatches: legacyDispatches,
      dispatchesComplete: legacyDispatches !== null,
      fixRounds: null,
      fixComplete: false
    }
  }
  const entries = Object.values(usage)
  const valid = entries.filter((entry) => isPlainObject(entry))
  const dispatches = valid.map((entry) => safeCount(entry.dispatches)).filter((value) => value !== null)
  const fixes = valid.map((entry) => safeCount(entry.fixRounds)).filter((value) => value !== null)
  const structural = entries.length !== valid.length
  const dispatchComplete = !structural && dispatches.length === valid.length && dispatches.length > 0
  const fixComplete = !structural && fixes.length === valid.length && fixes.length > 0
  return {
    dispatches: dispatches.length > 0 ? dispatches.reduce((sum, value) => sum + value, 0) : null,
    dispatchesComplete: dispatchComplete,
    fixRounds: fixes.length > 0 ? fixes.reduce((sum, value) => sum + value, 0) : null,
    fixComplete
  }
}

/** The `rework` group of one Slice. */
function reworkGroupOf({ reviews, usage, checks, activeMs, rework }) {
  const groups = reviews.groups
  const completed = groups.filter((group) => group.completed)
  let firstReviewRounds = null
  let recheckRounds = null
  let reviewUnclassifiedRounds = null
  if (reviews.present) {
    firstReviewRounds = 0
    recheckRounds = 0
    reviewUnclassifiedRounds = 0
    for (const group of completed) {
      if (group.isRecheck === true) recheckRounds += 1
      else if (group.isRecheck === false) firstReviewRounds += 1
      else reviewUnclassifiedRounds += 1
    }
  }
  // Only a provable fix/recheck execution interval makes the rework duration known; ordinary
  // validation runs do not prove that no rework happened.
  const reworkActiveMs = rework.length === 0 ? null : totalIntervals(rework)
  const reworkActiveRatio = reworkActiveMs === null || activeMs === null || activeMs === 0
    ? null
    : safeRatio(reworkActiveMs / activeMs)
  const reworkComplete = reviews.completeness === COMPLETENESS.complete
    && checks.completeness === COMPLETENESS.complete
    && reviewUnclassifiedRounds === 0
    && usage.fixComplete
    && usage.dispatchesComplete
  return {
    reviewExecutedRounds: reviews.present ? completed.length : null,
    firstReviewRounds,
    recheckRounds,
    reviewUnclassifiedRounds,
    reviewInvalidatedRounds: reviews.present ? groups.filter((group) => group.invalidated).length : null,
    reviewSkippedRounds: reviews.present ? groups.filter((group) => group.skipped).length : null,
    fixRounds: usage.fixRounds,
    dispatches: usage.dispatches,
    reworkActiveMs,
    reworkActiveRatio,
    reworkTokens: null,
    reworkTokenRatio: null,
    completeness: !reviews.present && usage.fixRounds === null && activeMs === null
      ? COMPLETENESS.missing
      : (reworkComplete ? COMPLETENESS.complete : COMPLETENESS.partial)
  }
}

/** The `modelUsage` group: this version has no model-usage evidence, so every field says so. */
export function missingModelUsage() {
  return {
    completeness: COMPLETENESS.missing,
    totalTokens: null,
    roles: { lead: null, designer: null, tasker: null, reviewer: null },
    unattributed: null
  }
}

/** The `cost` group: this version has no billing evidence, so every field says so. */
export function missingCost() {
  return { actual: null, estimated: null, completeness: COMPLETENESS.missing }
}

/** Verification evidence that is not available: counts stay unknown, not zero. */
function unavailableVerifications() {
  return { list: [], known: false, completeness: COMPLETENESS.missing, evidenceTruncated: false, fromDisk: true, stopped: false }
}

/** Material measurement that is not available at all. */
function unavailableMaterials(truncated = false) {
  const byCategory = {}
  for (const key of ARTIFACT_CATEGORIES) {
    byCategory[key] = { bytes: null, fileCount: null, completeness: COMPLETENESS.missing }
  }
  return {
    byCategory,
    totalBytes: null,
    fileCount: null,
    truncated,
    completeness: COMPLETENESS.missing
  }
}

/**
 * Compute and attach execution intervals, activity window, time breakdown and rework group onto one
 * Slice facts object from its current `verifications`, `checks`, `reviews`, `usage` and `wait*`.
 * @param fact - Slice facts object updated in place
 */
function applyFactEvidence(fact) {
  const { intervals: activeIntervals, executed } = executionIntervalsOf(fact.verifications.list)
  const reworkIntervals = reworkIntervalsOf(executed, fact.checks)
  const instants = activityInstantsOf(fact.slice, fact.checks, fact.verifications, fact.reviews.groups)
  const wallWindow = instants.length >= 2 && instants[instants.length - 1].instant > instants[0].instant
    ? { start: instants[0].instant, end: instants[instants.length - 1].instant }
    : null
  fact.activeIntervals = activeIntervals
  fact.reworkIntervals = reworkIntervals
  fact.executedCount = executed.length
  fact.instants = instants
  fact.wallWindow = wallWindow
  fact.time = timeOfSlice({
    wallWindow,
    ongoing: fact.ongoing,
    activeIntervals,
    executed,
    wait: {
      intervals: fact.waitIntervals,
      known: fact.waitKnown,
      completeness: fact.waitUserCompleteness
    },
    activeCompleteness: COMPLETENESS.partial
  })
  fact.reworkGroup = reworkGroupOf({
    reviews: fact.reviews,
    usage: fact.usage,
    checks: fact.checks,
    activeMs: fact.time.activeMs,
    rework: reworkIntervals
  })
}

/**
 * Resolve the real directory of one Slice and keep its object identity for the whole read.
 *
 * The Slice directory has to be a direct real child of the verified module directory; its identity is
 * kept so a later look can prove the directory was not replaced while records were being read.
 * @param moduleDirReal - verified real module directory
 * @param sliceId - validated Slice id
 * @param budget - request budget, checked before the look
 * @returns `{ dir, identity }`, or null
 */
async function sliceDirOf(moduleDirReal, sliceId, budget) {
  if (moduleDirReal === '' || sliceId === '' || !budget.allowsIo()) return null
  const expected = join(moduleDirReal, sliceId)
  let probe
  try {
    probe = await probePath(expected)
  } catch {
    return null
  }
  if (!probe.exists || probe.kind !== 'directory' || !isSamePlace(probe)) return null
  if (pathKey(probe.real) !== pathKey(expected)) return null
  const identity = await statIdentityOf(budget, expected)
  if (identity.kind !== PATH_KIND.directory) return null
  return { dir: toSlash(expected), identity }
}

/**
 * Build the facts of one Slice that both the Slice detail and the module summary read.
 *
 * Embedded `slice.verifications` come from the already-verified module document and do not touch the
 * disk. Only external check JSON re-reads and material scans touch the disk and are bounded by the
 * verified ancestor chain: when the chain stops or changes, only disk-derived evidence is discarded.
 * @param options - `{ module, moduleDirReal, slice, stops, budget, guard, skipEvidence }`; `stops` is
 *   the module stop list already counted against the request budget, `guard` the verified ancestor
 *   identities, `skipEvidence` says a previous Slice already stopped or broke disk reads
 * @returns the facts object; `guardChanged`/`stopped` tell the caller about disk state
 */
async function sliceFactsOf({ module, moduleDirReal, slice, stops, budget, guard = null, skipEvidence = false }) {
  const checks = checksOf(slice)
  const sliceId = safeSliceId(slice?.id) ?? ''
  const hasEmbeddedVerifications = Array.isArray(slice?.verifications)
  let verifications = hasEmbeddedVerifications
    ? embeddedVerificationsOf(slice)
    : unavailableVerifications()
  let evidenceAllowed = !skipEvidence
  let stopped = false
  let guardChanged = false
  if (evidenceAllowed) {
    const before = await guardIntact(guard, budget)
    if (!before.ok) {
      evidenceAllowed = false
      stopped = before.stopped
      guardChanged = !before.stopped
    }
  }
  const sliceDir = evidenceAllowed ? await sliceDirOf(moduleDirReal, sliceId, budget) : null
  if (!hasEmbeddedVerifications) {
    if (checks.list.length === 0) {
      verifications = {
        list: [],
        known: false,
        completeness: COMPLETENESS.partial,
        evidenceTruncated: false,
        fromDisk: false,
        stopped: false
      }
    } else if (evidenceAllowed) {
      verifications = await verificationsOf(slice, checks, sliceDir, sliceId, budget)
      if (verifications.stopped) stopped = true
    } else {
      verifications = unavailableVerifications()
    }
  }
  let artifacts = evidenceAllowed
    ? await measureSliceMaterials({ moduleDirReal, sliceId, reviews: slice?.reviews, budget, guard })
    : unavailableMaterials(false)
  if (artifacts.truncated && !budget.allowsIo()) stopped = true
  if (evidenceAllowed) {
    const after = await guardIntact(guard, budget)
    if (!after.ok) {
      // Only evidence read from the file system during this step is suspect: keep embedded
      // `module.json` verifications and their execution intervals intact.
      if (verifications.fromDisk) verifications = unavailableVerifications()
      artifacts = unavailableMaterials(after.stopped || artifacts.truncated)
      if (after.stopped) stopped = true
      else guardChanged = true
    }
  }
  const reviews = reviewGroupsOf(slice, checks, sliceId)
  const classified = classifyReviews(reviews.groups, checks)
  const waits = waitIntervalsOf(stops, sliceId)
  const usage = usageCountsOf(slice)
  const fact = {
    slice,
    ongoing: !isTerminal(slice?.status),
    checks,
    verifications,
    reviews: { ...reviews, groups: classified },
    usage,
    waitIntervals: waits.intervals,
    waitKnown: waits.known,
    waitUserCompleteness: waits.completeness,
    artifacts,
    checksGroup: checksGroupOf(checks),
    verificationsGroup: verificationsGroupOf(verifications),
    activeIntervals: [],
    reworkIntervals: [],
    executedCount: 0,
    instants: [],
    wallWindow: null,
    time: null,
    reworkGroup: null,
    evidenceTruncated: verifications.evidenceTruncated === true,
    guardChanged,
    stopped
  }
  applyFactEvidence(fact)
  return fact
}

/**
 * Project the base fields of one Slice.
 * @param slice - stored Slice record
 * @param instants - attributable activity instants
 * @returns the base fields
 */
function baseFieldsOf(slice, instants) {
  const first = instants.length > 0 ? instants[0].original : null
  const last = instants.length > 0 ? instants[instants.length - 1].original : null
  return {
    id: safeSliceId(slice?.id),
    generation: safeCount(slice?.generation),
    title: safeText(slice?.title),
    status: safeEnum(slice?.status, KNOWN_SLICE_STATUSES),
    size: safeEnum(slice?.size, SLICE_SIZES),
    focus: safeText(slice?.focus),
    workspace: safeText(slice?.workspace),
    dependsOn: (Array.isArray(slice?.dependsOn) ? slice.dependsOn : [])
      .map((id) => safeSliceId(id))
      .filter((id) => id !== null),
    ongoing: !isTerminal(slice?.status),
    firstActivityAt: safeTimestamp(first),
    lastActivityAt: safeTimestamp(last),
    acceptedAt: safeTimestamp(slice?.acceptedAt),
    submittedAt: safeTimestamp(slice?.submittedAt),
    abandonedAt: safeTimestamp(slice?.abandonedAt),
    revertedAt: safeTimestamp(slice?.revertedAt)
  }
}

/**
 * Project one Slice into the response shape.
 * @param facts - one Slice's facts
 * @returns the Slice payload
 */
export function slicePayloadOf(facts) {
  const { slice } = facts
  const checksGroup = facts.checksGroup
  return {
    ...baseFieldsOf(slice, facts.instants),
    time: facts.time,
    checks: {
      total: checksGroup.total,
      passed: checksGroup.passed,
      failed: checksGroup.failed,
      skipped: checksGroup.skipped,
      unbased: checksGroup.unbased,
      completeness: checksGroup.completeness,
      entries: facts.checks.list.slice(0, LIMITS.sliceRows).map((entry) => ({
        n: entry.n,
        at: entry.at,
        passed: entry.passed,
        skipped: entry.skipped,
        unbased: entry.unbased,
        part: entry.part
      }))
    },
    verifications: facts.verificationsGroup,
    rework: {
      ...facts.reworkGroup,
      reviewEntries: facts.reviews.groups.slice(0, LIMITS.sliceRows).map((group) => ({
        part: group.part,
        round: group.round,
        stage: group.directStage,
        at: group.at,
        ingestedAt: group.ingestedAt,
        invalidated: group.invalidated,
        skipped: group.skipped,
        isRecheck: group.isRecheck
      }))
    },
    artifacts: facts.artifacts,
    modelUsage: missingModelUsage(),
    cost: missingCost()
  }
}

/**
 * Sum one numeric field over all Slices, ignoring records that do not carry it.
 * @param values - per-Slice values
 * @returns the sum, or null when no Slice carries the field
 */
function sumOrNull(values) {
  const known = values.filter((value) => typeof value === 'number')
  if (known.length === 0) return null
  return known.reduce((sum, value) => sum + value, 0)
}

/** The module-level `checks` group: only known per-Slice counts are summed. */
function moduleChecksOf(groups) {
  return {
    total: sumOrNull(groups.map((group) => group.total)),
    passed: sumOrNull(groups.map((group) => group.passed)),
    failed: sumOrNull(groups.map((group) => group.failed)),
    skipped: sumOrNull(groups.map((group) => group.skipped)),
    unbased: sumOrNull(groups.map((group) => group.unbased)),
    completeness: combineCompleteness(groups.map((group) => group.completeness))
  }
}

/** The module-level `verifications` group: only known per-Slice counts are summed. */
function moduleVerificationsOf(groups) {
  const fields = ['total', 'executedPassed', 'executedFailed', 'staleExecuted', 'reused', 'skipped', 'unknown']
  const result = {}
  for (const field of fields) result[field] = sumOrNull(groups.map((group) => group[field]))
  result.completeness = combineCompleteness(groups.map((group) => group.completeness))
  return result
}

/**
 * One category completeness over several Slices: a Slice that could not be measured makes the total
 * partial even when every other Slice is complete; only when no Slice could say anything is it missing.
 * @param values - per-Slice completeness values
 * @returns the category completeness
 */
function categoryCompletenessOf(values) {
  if (values.length === 0) return COMPLETENESS.missing
  if (values.every((value) => value === COMPLETENESS.complete)) return COMPLETENESS.complete
  if (values.every((value) => value === COMPLETENESS.missing)) return COMPLETENESS.missing
  return COMPLETENESS.partial
}

/** The module-level `artifacts` group: measured numbers are summed, missing ones stay null. */
function moduleArtifactsOf(list) {
  const byCategory = {}
  for (const key of ARTIFACT_CATEGORIES) {
    let bytes = null
    let files = null
    const completeness = []
    for (const artifacts of list) {
      const entry = artifacts.byCategory[key]
      if (typeof entry?.bytes === 'number') bytes = (bytes ?? 0) + entry.bytes
      if (typeof entry?.fileCount === 'number') files = (files ?? 0) + entry.fileCount
      completeness.push(entry?.completeness ?? COMPLETENESS.missing)
    }
    byCategory[key] = { bytes, fileCount: files, completeness: categoryCompletenessOf(completeness) }
  }
  const totalBytes = sumOrNull(list.map((artifacts) => artifacts.totalBytes))
  const fileCount = sumOrNull(list.map((artifacts) => artifacts.fileCount))
  return {
    totalBytes,
    fileCount,
    truncated: list.some((artifacts) => artifacts.truncated === true),
    completeness: combineCompleteness(list.map((artifacts) => artifacts.completeness)),
    byCategory
  }
}

/** The module-level `rework` group. */
function moduleReworkOf(list, activeMs) {
  const reworkIntervals = list.flatMap((facts) => facts.reworkIntervals)
  const reworkActiveMs = reworkIntervals.length === 0 ? null : totalIntervals(reworkIntervals)
  const ratio = reworkActiveMs === null || activeMs === null || activeMs === 0
    ? null
    : safeRatio(reworkActiveMs / activeMs)
  const sumOf = (pick) => sumOrNull(list.map((facts) => (facts.reviews.present ? pick(facts) : null)))
  return {
    reviewExecutedRounds: sumOf((facts) => facts.reviews.groups.filter((group) => group.completed).length),
    firstReviewRounds: sumOf((facts) => facts.reviews.groups.filter(
      (group) => group.completed && group.isRecheck === false).length),
    recheckRounds: sumOf((facts) => facts.reviews.groups.filter(
      (group) => group.completed && group.isRecheck === true).length),
    reviewUnclassifiedRounds: sumOf((facts) => facts.reviews.groups.filter(
      (group) => group.completed && group.isRecheck === null).length),
    reviewInvalidatedRounds: sumOf((facts) => facts.reviews.groups.filter(
      (group) => group.invalidated).length),
    reviewSkippedRounds: sumOf((facts) => facts.reviews.groups.filter(
      (group) => group.skipped).length),
    fixRounds: sumOrNull(list.map((facts) => facts.usage.fixRounds)),
    dispatches: sumOrNull(list.map((facts) => facts.usage.dispatches)),
    reworkActiveMs,
    reworkActiveRatio: ratio,
    reworkTokens: null,
    reworkTokenRatio: null,
    completeness: combineCompleteness(list.map((facts) => facts.reworkGroup.completeness))
  }
}

/**
 * Mark every completeness value below `complete` as `partial`, without changing any other field.
 *
 * Used when evidence was not all processed: a result computed from a subset must never claim it is
 * complete, however complete each individual number looks.
 * @param value - one response section
 * @returns the same shape with degraded completeness values
 */
function degradeCompleteness(value) {
  if (Array.isArray(value)) return value.map((item) => degradeCompleteness(item))
  if (!isPlainObject(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const isCompletenessField = key === 'completeness' || key.endsWith('Completeness')
    out[key] = isCompletenessField && item === COMPLETENESS.complete
      ? COMPLETENESS.partial
      : degradeCompleteness(item)
  }
  return out
}

/**
 * Build the module summary from per-Slice facts.
 * @param options - `{ module, facts, slices }`
 * @returns the summary payload
 */
function summaryOf({ module, facts, slices }) {
  const closedAt = safeTimestamp(module?.closedAt)
  const createdAt = safeTimestamp(module?.createdAt)
  const updatedAt = safeTimestamp(module?.updatedAt)
  const sliceLast = facts.map((item) => (item.instants.length > 0 ? item.instants[item.instants.length - 1].instant : null))
    .filter((value) => value !== null)
  const endCandidates = []
  const closedInstant = instantOf(closedAt)
  const updatedInstant = instantOf(updatedAt)
  if (closedInstant !== null) endCandidates.push(closedInstant)
  else {
    if (updatedInstant !== null) endCandidates.push(updatedInstant)
    for (const value of sliceLast) endCandidates.push(value)
  }
  const startInstant = instantOf(createdAt)
  const endInstant = endCandidates.length === 0 ? null : Math.max(...endCandidates)
  const window = startInstant !== null && endInstant !== null && endInstant > startInstant
    ? { start: startInstant, end: endInstant }
    : null
  const ongoing = closedInstant === null
  const activeIntervals = unionIntervals(facts.flatMap((item) => item.activeIntervals))
  const executedCount = facts.reduce((sum, item) => sum + item.executedCount, 0)
  const activeMs = executedCount === 0 ? null : totalIntervals(activeIntervals)
  const waitAll = facts.flatMap((item) => item.waitIntervals)
  const waitKnown = facts.some((item) => item.waitKnown === true)
  const waitUserMs = waitKnown ? totalIntervals(subtractIntervals(waitAll, activeIntervals)) : null
  const reworkIntervals = facts.flatMap((item) => item.reworkIntervals)
  const evidence = unionIntervals([...activeIntervals, ...waitAll])
  const hasEvidence = activeMs !== null || waitAll.length > 0
  const unknownMs = window === null || !hasEvidence
    ? null
    : (window.end - window.start) - totalIntervals(intersectIntervals(evidence, window))
  const sliceActives = facts
    .map((item) => item.time.activeMs)
    .filter((value) => typeof value === 'number')
  return {
    sliceCounts: sliceCountsOf(slices),
    time: {
      wallMs: window === null ? null : window.end - window.start,
      wallOngoing: ongoing,
      wallCompleteness: window === null
        ? COMPLETENESS.missing
        : (ongoing ? COMPLETENESS.partial : COMPLETENESS.complete),
      activeMs,
      activeCompleteness: activeMs === null ? COMPLETENESS.missing : COMPLETENESS.partial,
      activeBasis: activeMs === null ? null : 'recorded-validation',
      waitUserMs,
      waitUserCompleteness: waitKnown
        ? combineCompleteness(facts.map((item) => item.time.waitUserCompleteness))
        : COMPLETENESS.missing,
      idleMs: null,
      unknownMs,
      sliceSumActiveMs: sliceActives.length === 0 ? null : sliceActives.reduce((sum, value) => sum + value, 0)
    },
    checks: moduleChecksOf(facts.map((item) => item.checksGroup)),
    verifications: moduleVerificationsOf(facts.map((item) => item.verificationsGroup)),
    rework: moduleReworkOf(facts, activeMs),
    artifacts: moduleArtifactsOf(facts.map((item) => item.artifacts)),
    modelUsage: missingModelUsage(),
    cost: missingCost()
  }
}

/** The module object of a detail response. */
export function modulePayloadOf({ record, moduleName, source }) {
  const closedAt = safeTimestamp(record?.closedAt)
  return {
    name: moduleName,
    source,
    title: safeText(record?.title),
    status: closedAt === null ? 'active' : 'closed',
    workflow: safeEnum(record?.workflow, WORKFLOW_MODES),
    createdAt: safeTimestamp(record?.createdAt),
    updatedAt: safeTimestamp(record?.updatedAt),
    closedAt,
    revision: safeCount(record?.revision)
  }
}

/**
 * Mark one simplified table as cut short on the affected group.
 * @param group - one payload group with a completeness field
 * @param kept - rows kept
 * @param full - rows the Slice really has
 * @returns true when rows were dropped
 */
function markRowsCut(group, kept, full) {
  if (kept >= full) return false
  if (group.completeness === COMPLETENESS.complete) group.completeness = COMPLETENESS.partial
  return true
}

/**
 * Drop the file-system derived evidence of one Slice, keeping the facts that came from the module
 * document (including embedded `slice.verifications`). Used when the verified ancestor chain
 * changed: disk reads from a path that cannot be proved to be the same module any more are not
 * attributable to it.
 * @param fact - one Slice facts object, changed in place
 */
function discardFactDiskEvidence(fact) {
  if (fact.verifications?.fromDisk === true) {
    fact.verifications = unavailableVerifications()
    fact.verificationsGroup = verificationsGroupOf(fact.verifications)
    applyFactEvidence(fact)
  }
  fact.artifacts = unavailableMaterials(fact.artifacts?.truncated === true)
}

/**
 * Build the detail payload of one owned module.
 * @param options - `{ record, moduleName, source, moduleDirReal, budget, guard }`; `guard` is the
 *   verified ancestor chain from the detail resolution, checked around every disk read
 * @returns `{Promise<{ module, summary, slices, truncated }>}`
 */
export async function buildModuleDetail({ record, moduleName, source, moduleDirReal, budget, guard = null }) {
  const rawSlices = Array.isArray(record.slices) ? record.slices : []
  const objectSlices = rawSlices.filter((slice) => isPlainObject(slice))
  // A Slice whose id cannot be validated has no directory to measure and is not projected. The module
  // summary says it is partial; its material is never read through the module root.
  const sliceCandidate = objectSlices.filter((slice) => safeSliceId(slice.id) !== null)
  const damagedSlices = sliceCandidate.length !== objectSlices.length
  if (damagedSlices) budget.addWarning(WARNING_CODES.evidenceIncomplete)
  let truncated = false
  let evidenceTruncated = false
  if (sliceCandidate.length > LIMITS.slices) {
    truncated = true
    evidenceTruncated = true
    budget.noteLimit()
  }
  // Every stop record is evidence too: count them once, then index them so each Slice never rewalks
  // the whole list.
  const allStops = Array.isArray(record.stops) ? record.stops : []
  const stopsBySlice = new Map()
  const stopsCounted = budget.takeEvidence(allStops.length)
  if (!stopsCounted) {
    // Stop records are evidence like any other: when the budget cannot take them, they are not used
    // and the waiting time stays unknown instead of being counted from a subset nobody promised.
    truncated = true
    evidenceTruncated = true
  } else {
    for (const stop of allStops) {
      if (!isPlainObject(stop)) continue
      const sliceId = typeof stop.sliceId === 'string' ? stop.sliceId : ''
      if (sliceId === '') continue
      const list = stopsBySlice.get(sliceId) ?? []
      list.push(stop)
      stopsBySlice.set(sliceId, list)
    }
  }
  const selected = sliceCandidate.slice(0, LIMITS.slices)
  const facts = []
  let guardChanged = false
  let diskStopped = false
  for (const slice of selected) {
    const rowCount = (Array.isArray(slice.checks) ? slice.checks.length : 0)
      + (Array.isArray(slice.reviews) ? slice.reviews.length : 0)
      + (Array.isArray(slice.verifications) ? slice.verifications.length : 0)
    if (!budget.takeEvidence(rowCount)) {
      truncated = true
      evidenceTruncated = true
      break
    }
    const factsOfSlice = await sliceFactsOf({
      module: record,
      moduleDirReal,
      slice,
      stops: stopsBySlice.get(String(slice.id ?? '')) ?? [],
      budget,
      guard: (guardChanged || diskStopped) ? null : guard,
      skipEvidence: guardChanged || diskStopped
    })
    if (factsOfSlice.guardChanged) guardChanged = true
    if (factsOfSlice.stopped) {
      diskStopped = true
      truncated = true
      budget.noteLimit()
    }
    if (factsOfSlice.evidenceTruncated) evidenceTruncated = true
    facts.push(factsOfSlice)
  }
  // One last look at the authorized chain: an ancestor change after an earlier Slice would
  // otherwise leave its disk-measured bytes attributed to this module.
  if (!guardChanged && !diskStopped && guard !== null) {
    const after = await guardIntact(guard, budget)
    if (!after.ok) {
      if (after.stopped) {
        diskStopped = true
        truncated = true
        budget.noteLimit()
      } else {
        guardChanged = true
      }
    }
  }
  if (guardChanged) {
    truncated = true
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    for (const fact of facts) discardFactDiskEvidence(fact)
  } else if (diskStopped) {
    truncated = true
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
  }
  // The two simplified tables share one response-wide row budget; the per-Slice cap is only the first
  // limit. A row that does not fit is dropped, the affected group is marked partial, and the response
  // says it was cut short.
  let rowBudget = LIMITS.responseRows
  let rowsTruncated = false
  const slices = []
  for (const fact of facts) {
    const payload = slicePayloadOf(fact)
    const fullChecks = fact.checks.list.length
    const fullReviews = fact.reviews.groups.length
    const wanted = payload.checks.entries.length + payload.rework.reviewEntries.length
    if (wanted > rowBudget) {
      const checkRows = payload.checks.entries.slice(0, Math.min(payload.checks.entries.length, rowBudget))
      const remaining = Math.max(0, rowBudget - checkRows.length)
      payload.checks.entries = checkRows
      payload.rework.reviewEntries = payload.rework.reviewEntries.slice(0, remaining)
      rowBudget -= payload.checks.entries.length + payload.rework.reviewEntries.length
      rowsTruncated = true
    } else {
      rowBudget -= wanted
    }
    if (markRowsCut(payload.checks, payload.checks.entries.length, fullChecks)) rowsTruncated = true
    if (markRowsCut(payload.rework, payload.rework.reviewEntries.length, fullReviews)) rowsTruncated = true
    slices.push(payload)
  }
  if (rowsTruncated) {
    truncated = true
    budget.noteLimit()
  }
  let summary = summaryOf({ module: record, facts, slices: rawSlices })
  if (damagedSlices) {
    // An unreadable Slice id makes every module-level total at most a partial sum.
    summary = degradeCompleteness(summary)
  }
  if (evidenceTruncated) {
    // Evidence that was not processed can make any subtotal incomplete, so nothing built from the
    // processed subset may claim to be complete.
    truncated = true
    summary = degradeCompleteness(summary)
    for (const payload of slices) {
      for (const key of ['time', 'checks', 'verifications', 'rework', 'artifacts']) {
        payload[key] = degradeCompleteness(payload[key])
      }
    }
  }
  return {
    module: modulePayloadOf({ record, moduleName, source }),
    summary,
    slices,
    truncated: truncated || budget.truncated
  }
}

/**
 * Build one module row of the list response.
 * @param record - parsed module record
 * @param moduleName - directory name
 * @param source - `project` or `fallback`
 * @returns the row
 */
export function moduleRowOfRecord(record, moduleName, source) {
  const closedAt = safeTimestamp(record?.closedAt)
  return {
    module: moduleName,
    source,
    title: safeText(record?.title),
    status: closedAt === null ? 'active' : 'closed',
    workflow: safeEnum(record?.workflow, WORKFLOW_MODES),
    createdAt: safeTimestamp(record?.createdAt),
    updatedAt: safeTimestamp(record?.updatedAt),
    closedAt,
    sliceCounts: sliceCountsOf(record?.slices)
  }
}
