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

import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

import { isSamePlace, probePath } from '../slice-module/module-layout.js'
import { pathKey, toSlash } from '../slice-module/fs-utils.js'
import { PATH_KIND, guardIntact, isPlainObject, readJsonFile, samePathIdentity, statIdentityOf } from './budget.js'
import {
  ACTOR_ROLES, ARTIFACT_CATEGORIES, CAPTURE_EVENT_KINDS, COMPLETENESS, DELIVERED_STATUSES,
  EVIDENCE_SOURCES, EXECUTION_SOURCES, IDLE_GATE_KINDS, KNOWN_SLICE_STATUSES, LIFECYCLE_STATES, LIMITS,
  PHASE_STAGES, ROUND_RESULTS, ROUND_STAGES, TERMINAL_END_REASONS, TERMINAL_STATUSES, WAIT_GATE_KINDS,
  WAIT_STOP_KINDS, WARNING_CODES,
  partBelongsToSlice, safeCanonicalIso, safeCaptureId, safeCount, safeEnum, safeRatio, safeSliceId,
  safeText, safeTimestamp
} from './contract.js'
import {
  instantOf, intersectIntervals, subtractIntervals, totalIntervals, unionIntervals
} from './intervals.js'
import { measureSliceMaterials, recoveredOnlyMaterials } from './artifacts.js'
import { readPartitionFile, resolvePartitionIdentity } from './capture-store.js'
import {
  COMPARISON_COHORTS, COMPARISON_ORIGINS, COMPARISON_PROTOCOLS, COMPARISON_RESULTS,
  COMPARISON_RESOURCE_CLASSES,
  comparisonOf
} from './comparison.js'
import { isScriptRouteName, liveOriginEvidenceOf } from './live-origin.js'
import { missingExternalEvidence } from '../slice-module/evidence-actions.js'
import { isMustFix } from '../slice-module/issues.js'
import { WORKFLOW_MODES, modeOf, skips } from '../slice-module/workflow.js'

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
      fixDelivery: fixDeliveryOf(entry.resultPath),
      stopped: entry.stopped === true,
      noSendBackBudget: entry.noSendBackBudget === true,
      sentBack: entry.sentBack === true,
      manualImplementation: entry.manualImplementation === true,
      lockSuspected: entry.lockSuspected === true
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
    command,
    by: entry.by === 'plugin' ? 'plugin' : (entry.by === 'manual' ? 'manual' : null)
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
function timeOfSlice({
  wallWindow,
  ongoing,
  wallCompleteness = null,
  activeIntervals,
  executedCount,
  wait,
  idle = { intervals: [], known: false, completeness: COMPLETENESS.missing },
  activeCompleteness,
  activeBasis
}) {
  const activeUnion = unionIntervals(activeIntervals)
  const activeMs = executedCount === 0 ? null : totalIntervals(activeUnion)
  const wallMs = wallWindow === null ? null : wallWindow.end - wallWindow.start
  const waitUserMs = wait.known ? totalIntervals(subtractIntervals(wait.intervals, activeUnion)) : null
  const activeAndWait = unionIntervals([...activeUnion, ...wait.intervals])
  const idleMs = idle.known ? totalIntervals(subtractIntervals(idle.intervals, activeAndWait)) : null
  const evidence = unionIntervals([...activeAndWait, ...idle.intervals])
  const hasEvidence = activeMs !== null || wait.intervals.length > 0 || idle.intervals.length > 0
  const unknownMs = wallWindow === null || !hasEvidence
    ? null
    : (wallWindow.end - wallWindow.start)
      - totalIntervals(intersectIntervals(evidence, wallWindow))
  return {
    wallMs,
    wallOngoing: ongoing,
    wallCompleteness: wallCompleteness ?? (wallMs === null
      ? COMPLETENESS.missing
      : (ongoing ? COMPLETENESS.partial : COMPLETENESS.complete)),
    activeMs,
    activeCompleteness: activeMs === null ? COMPLETENESS.missing : activeCompleteness,
    activeBasis: activeMs === null ? null : activeBasis,
    waitUserMs,
    waitUserCompleteness: wait.completeness,
    idleMs,
    idleCompleteness: idle.completeness,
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

const ROLE_WORKER_SET = new Set([ACTOR_ROLES.designer, ACTOR_ROLES.tasker, ACTOR_ROLES.reviewer])
const REIMPLEMENTED_STATUSES = new Set([
  'implementing', 'fixing', 'checking', 'checked', 'reviewing', 'verifying', 'reviewed',
  'report-ready', 'delivered', 'accept-ready', 'accepted', 'submitted', 'finished'
])

/** The `part|round` key of one logical round. */
function roundKeyOf(part, round) {
  return `${part ?? '-'}|${round}`
}

/** The `role|stage|part|round` identity one completed round is merged by. */
function roundIdentityOf(round) {
  return `${round.role ?? '-'}|${round.stage ?? '-'}|${round.part ?? '-'}|${round.round}`
}

/**
 * The completed fix rounds the committed checks prove: a check that started in `fixing` passed, saved a
 * delivery named `<part>-fix-R<round>.json`, and answered a completed review round of the same part.
 *
 * A stopped or failed check keeps the delivery name too, but its reply was never accepted, so the name
 * alone is not completion evidence; without a completed review round the round stays unproven.
 * @param checks - normalized check list
 * @param reviewGroups - normalized review groups of the same Slice
 * @returns completed rounds, oldest first, one per part/round
 */
function fixRoundsFromChecks(checks, reviewGroups) {
  const groups = Array.isArray(reviewGroups) ? reviewGroups : []
  const rounds = []
  const seen = new Set()
  for (const check of checks.list) {
    if (check.skipped || check.passed !== true || check.fromStatus !== 'fixing' || check.fixDelivery === null) continue
    const delivery = check.fixDelivery
    const associated = groups.some((group) => (
      group.part === delivery.part && group.round === delivery.round && group.completed && !group.invalidated
    ))
    if (!associated) continue
    const key = roundKeyOf(delivery.part, delivery.round)
    if (seen.has(key)) continue
    seen.add(key)
    rounds.push({
      role: ACTOR_ROLES.tasker,
      stage: ROUND_STAGES.fix,
      part: delivery.part,
      round: delivery.round,
      at: check.at
    })
  }
  rounds.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')) || left.round - right.round)
  return rounds
}

/**
 * Round-completion evidence one capture recorded, split by what the stage proves. A conflicted record
 * or a second record for the same logical round makes the evidence partial instead of picking one.
 * @param events - sidecar events of one Slice
 * @returns `{ fixCompleted, recheckCompleted, invalid }`
 */
function roundEventsOf(events) {
  const roundStages = new Set(Object.values(ROUND_STAGES))
  const fixCompleted = []
  const recheckCompleted = []
  const seen = new Set()
  let invalid = false
  for (const ev of events) {
    if (ev.kind !== CAPTURE_EVENT_KINDS.round) continue
    if (ev.conflict === true || ev.result !== ROUND_RESULTS.completed) {
      invalid = true
      continue
    }
    if (!roundStages.has(ev.stage) || !ROLE_WORKER_SET.has(ev.role)) {
      invalid = true
      continue
    }
    const round = safeCount(ev.round)
    const at = safeTimestamp(ev.at)
    if (round === null || round < 1) {
      invalid = true
      continue
    }
    const part = ev.part === undefined ? null : safeSliceId(ev.part)
    if (ev.part !== undefined && part === null) {
      invalid = true
      continue
    }
    const key = roundIdentityOf({ role: ev.role, stage: ev.stage, part, round })
    if (seen.has(key)) {
      invalid = true
      continue
    }
    seen.add(key)
    const completed = { role: ev.role, stage: ev.stage, part, round, at }
    if (ev.stage === ROUND_STAGES.fix) fixCompleted.push(completed)
    else if (ev.stage === ROUND_STAGES.recheck) recheckCompleted.push(completed)
  }
  return { fixCompleted, recheckCompleted, invalid }
}

/**
 * Merge the fix rounds the committed state proves with the rounds one capture recorded. Both are
 * evidence of the same receipt, so each logical round is counted once; a round only one side knows is
 * kept and lowers the evidence completeness.
 * @param stateRounds - completed rounds from the checks
 * @param eventRounds - completed rounds from the sidecar
 * @returns `{ list, missingForState }`
 */
function mergeFixRounds(stateRounds, eventRounds) {
  const byKey = new Map()
  for (const round of stateRounds) {
    byKey.set(roundIdentityOf(round), {
      role: round.role, stage: round.stage, part: round.part, round: round.round, at: round.at ?? null
    })
  }
  const eventKeys = new Set()
  let missingForState = false
  for (const round of eventRounds) {
    const key = roundIdentityOf(round)
    eventKeys.add(key)
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, {
        role: round.role, stage: round.stage, part: round.part, round: round.round, at: round.at ?? null
      })
    } else if (existing.at === null) {
      existing.at = round.at ?? null
    }
  }
  for (const key of byKey.keys()) {
    if (!eventKeys.has(key)) missingForState = true
  }
  const list = [...byKey.values()]
  list.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')) || left.round - right.round)
  return { list, missingForState }
}

/**
 * The role executions the committed state proves really were dispatched.
 *
 * A waived or A1/skipped design dispatches no Designer, a manual implementation dispatches no Tasker,
 * and only completed rounds expect a fix Tasker or a Reviewer, so nothing is invented for those.
 * @param fact - one Slice's facts (checks, reviews, parts, design and status are read)
 * @returns expectations as `{ role, stage, part, round }`
 */
function expectedRoleExecutions(fact) {
  const slice = fact.slice
  const mod = fact.module ?? null
  const expected = []
  const waived = isPlainObject(slice?.waiver) && slice.waiver.byUser === true
  const designSkipped = waived || (mod !== null && (modeOf(mod, slice) === 'A1' || skips(mod, slice, 'design')))
  const designDispatched = !designSkipped
    && (isPlainObject(slice?.design) || isPlainObject(slice?.designDispatch) || isPlainObject(slice?.design))
  if (designDispatched) expected.push({ role: ACTOR_ROLES.designer, stage: 'design', part: null, round: null })
  const manual = slice?.manualImplementation === true || (mod !== null && skips(mod, slice, 'implementation'))
  const implementationDispatched = !manual && (
    (Array.isArray(slice?.parts) && slice.parts.length > 0)
    || isPlainObject(slice?.dispatchWatch)
    || fact.checks.list.length > 0
    || (Array.isArray(slice?.reviews) && slice.reviews.length > 0)
    || REIMPLEMENTED_STATUSES.has(String(slice?.status ?? ''))
  )
  if (implementationDispatched) {
    const firstPart = Array.isArray(slice?.parts) && slice.parts.length > 0
      ? safeSliceId(slice.parts[0]?.id ?? slice.parts[0])
      : null
    expected.push({ role: ACTOR_ROLES.tasker, stage: 'implementation', part: firstPart, round: null })
  }
  // A fix round is dispatched once for its first delivery and then again for every check the flow really
  // sent back; each of those trips has to show its own bound Tasker execution. Stopped, budget-blocked
  // and manual checks were never sent back, so they add nothing.
  const fixAttempts = new Map()
  for (const check of fact.checks.list) {
    if (check.skipped || check.fromStatus !== 'fixing' || check.fixDelivery === null) continue
    const key = roundKeyOf(check.fixDelivery.part, check.fixDelivery.round)
    const attempt = fixAttempts.get(key) ?? {
      part: check.fixDelivery.part, round: check.fixDelivery.round, count: 1, checks: []
    }
    attempt.checks.push(check)
    fixAttempts.set(key, attempt)
  }
  for (const attempt of fixAttempts.values()) {
    for (const check of attempt.checks) {
      if (check.passed !== true && check.sentBack === true) attempt.count += 1
    }
  }
  const fixAttemptKeys = new Set()
  for (const attempt of fixAttempts.values()) {
    fixAttemptKeys.add(roundKeyOf(attempt.part, attempt.round))
    expected.push({
      role: ACTOR_ROLES.tasker,
      stage: ROUND_STAGES.fix,
      part: attempt.part,
      round: attempt.round,
      count: attempt.count
    })
  }
  for (const round of Array.isArray(fact.fixCompletedRounds) ? fact.fixCompletedRounds : []) {
    if (fixAttemptKeys.has(roundKeyOf(round.part ?? null, round.round))) continue
    expected.push({
      role: ACTOR_ROLES.tasker, stage: ROUND_STAGES.fix, part: round.part ?? null, round: round.round, count: 1
    })
  }
  for (const group of fact.reviews.groups) {
    if (!group.completed) continue
    expected.push({ role: ACTOR_ROLES.reviewer, stage: 'review', part: group.part, round: group.round })
  }
  return expected
}

/**
 * Whether any dispatched role execution has no execution of the expected role/stage/part/round.
 * @param expected - role expectations
 * @param executions - recorded worker executions (`{ role, stage, part, round }`)
 * @returns true when at least one expected execution is missing
 */
function roleExecutionMissing(expected, executions) {
  for (const want of expected) {
    // A review round runs in the `review` stage and its rechecks in `recheck`; both answer the round
    // that was dispatched, so the stage spelling must not decide whether evidence exists.
    const hits = executions.filter((ev) => {
      if (ev.role !== want.role) return false
      const stageOk = want.role === ACTOR_ROLES.reviewer
        ? (ev.stage === PHASE_STAGES.review || ev.stage === PHASE_STAGES.recheck)
        : ev.stage === want.stage
      return stageOk
        && (want.part === null || ev.part === want.part)
        && (want.round === null || ev.round === want.round)
    })
    if ((want.count ?? 1) <= 1) {
      if (hits.length === 0) return true
      continue
    }
    // Several dispatches of one round each need their own trip. Attempts of the same dispatch share
    // its identity, so repeated model attempts can never stand in for a second dispatch. Events without
    // an identity cannot prove which dispatch they belong to: between them they prove at most one trip.
    const keyedTrips = new Set()
    let anonymous = false
    for (const ev of hits) {
      if (typeof ev.dispatchKey === 'string' && ev.dispatchKey !== '') keyedTrips.add(ev.dispatchKey)
      else anonymous = true
    }
    if (keyedTrips.size + (anonymous ? 1 : 0) < want.count) return true
  }
  return false
}

/** The `rework` group of one Slice. */
function reworkGroupOf({ reviews, usage, checks, activeMs, rework, fixRounds = null, evidenceComplete = true }) {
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
  const fixEntries = Array.isArray(fixRounds)
    ? fixRounds.slice(0, LIMITS.sliceRows).map((round) => ({
      part: round.part ?? null,
      round: round.round,
      at: round.at ?? null,
      completed: true
    }))
    : null
  const reworkComplete = reviews.completeness === COMPLETENESS.complete
    && checks.completeness === COMPLETENESS.complete
    && reviewUnclassifiedRounds === 0
    && usage.fixComplete
    && usage.dispatchesComplete
    && evidenceComplete
  return {
    reviewExecutedRounds: reviews.present ? completed.length : null,
    firstReviewRounds,
    recheckRounds,
    reviewUnclassifiedRounds,
    reviewInvalidatedRounds: reviews.present ? groups.filter((group) => group.invalidated).length : null,
    reviewSkippedRounds: reviews.present ? groups.filter((group) => group.skipped).length : null,
    fixRounds: usage.fixRounds,
    fixCompletedRounds: Array.isArray(fixRounds) ? fixRounds.length : null,
    fixEntries,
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

const TERMINAL_END_SET = new Set(Object.values(TERMINAL_END_REASONS))
const ALREADY_ENDED_STATUSES = new Set([...Object.values(TERMINAL_END_REASONS), 'submitted'])
const SORTED_STAGE_SOURCES = new Set(Object.values(EXECUTION_SOURCES))

function sliceGenerationOf(moduleRecord, slice) {
  if (Number.isSafeInteger(slice?.generation) && slice.generation >= 1) return slice.generation
  if (Number.isSafeInteger(moduleRecord?.planGeneration) && moduleRecord.planGeneration >= 1) {
    return moduleRecord.planGeneration
  }
  return 1
}

function captureStateOf(slice) {
  if (slice?.metricsCapture === undefined || slice?.metricsCapture === null) {
    return { captured: false, valid: false, id: null, startedAt: null, startInstant: null }
  }
  if (!isPlainObject(slice.metricsCapture) || slice.metricsCapture.version !== 1) {
    return { captured: true, valid: false, id: null, startedAt: null, startInstant: null }
  }
  const id = safeCaptureId(slice.metricsCapture.id)
  const startedAt = safeCanonicalIso(slice.metricsCapture.startedAt)
  const startInstant = instantOf(startedAt)
  if (id === null || startedAt === null || startInstant === null) {
    return { captured: true, valid: false, id: null, startedAt: null, startInstant: null }
  }
  return { captured: true, valid: true, id, startedAt, startInstant }
}

function skippedFinishAtOf(slice) {
  const skipped = Array.isArray(slice?.skippedStages) ? slice.skippedStages : []
  for (let i = skipped.length - 1; i >= 0; i -= 1) {
    const entry = skipped[i]
    if (entry?.stage === 'accept' && entry?.toStatus === 'finished') {
      const at = safeTimestamp(entry.at)
      if (at !== null) return at
    }
  }
  return null
}

function legacyLifecycleOf(slice, instants) {
  if (slice?.status === 'planned') {
    return { state: LIFECYCLE_STATES.notStarted, startedAt: null, endedAt: null }
  }
  const firstAt = instants.length > 0 ? safeTimestamp(instants[0].original) : null
  if (isTerminal(slice?.status)) {
    const rawEnd = slice?.status === 'accepted'
      ? slice?.acceptedAt
      : (slice?.status === 'finished'
        ? (skippedFinishAtOf(slice) ?? slice?.deliveredAt)
        : (slice?.status === 'abandoned'
          ? slice?.abandonedAt
          : (slice?.status === 'reverted' ? slice?.revertedAt : slice?.submittedAt)))
    return {
      state: LIFECYCLE_STATES.ended,
      startedAt: firstAt,
      endedAt: safeTimestamp(rawEnd)
    }
  }
  if (firstAt !== null) {
    return { state: LIFECYCLE_STATES.ongoing, startedAt: firstAt, endedAt: null }
  }
  return { state: LIFECYCLE_STATES.unknown, startedAt: null, endedAt: null }
}

function pairGateEvents(events, kind) {
  const byGate = new Map()
  let hasConflict = false
  let hasInvalid = false
  for (const ev of events) {
    if (ev.kind !== kind) continue
    if (ev.conflict === true) {
      hasConflict = true
      continue
    }
    const gKey = `${ev.gateKind}\0${ev.gateKey}`
    const slot = byGate.get(gKey) ?? { opens: [], closes: [] }
    if (ev.phase === 'open') slot.opens.push(ev)
    else if (ev.phase === 'close') slot.closes.push(ev)
    else hasInvalid = true
    byGate.set(gKey, slot)
  }
  const paired = []
  const pairedKinds = new Map()
  const openKinds = new Map()
  let unpaired = 0
  for (const slot of byGate.values()) {
    if (slot.opens.length === 1 && slot.closes.length === 0) {
      const gKind = slot.opens[0].gateKind
      openKinds.set(gKind, (openKinds.get(gKind) ?? 0) + 1)
      unpaired += 1
      continue
    }
    if (slot.opens.length !== 1 || slot.closes.length !== 1) {
      unpaired += 1
      continue
    }
    const start = instantOf(slot.opens[0].at)
    const end = instantOf(slot.closes[0].at)
    if (start === null || end === null || end < start) {
      hasInvalid = true
      unpaired += 1
      continue
    }
    const gKind = slot.opens[0].gateKind
    pairedKinds.set(gKind, (pairedKinds.get(gKind) ?? 0) + 1)
    paired.push({ start, end })
  }
  return { paired, pairedKinds, openKinds, unpaired, hasConflict, hasInvalid }
}

function hasPendingExternalInStats(mod, slice) {
  const wsName = slice?.workspace
  const workspace = typeof wsName === 'string' && isPlainObject(mod?.workspaces?.[wsName])
    ? mod.workspaces[wsName]
    : null
  if (workspace === null) return false
  try {
    return missingExternalEvidence(slice, workspace).length > 0
  } catch {
    return false
  }
}

function hasSliceSkippedStage(slice, stage) {
  return (Array.isArray(slice?.skippedStages) ? slice.skippedStages : []).some((entry) => entry?.stage === stage)
}

/**
 * Determine whether any user-wait or known-idle gate proved by `module.json` is absent from the
 * captured sidecar gate pairs/opens (e.g., an entire gate open+close dropped during lock contention).
 */
function expectedGatesOf(fact, { waitPair, idlePair }) {
  const slice = fact.slice
  const mod = fact.module
  let waitMissing = false
  let idleMissing = false

  let resolvedWaitStops = 0
  let unresolvedWaitStops = 0
  for (const stop of Array.isArray(fact.stops) ? fact.stops : []) {
    if (!isPlainObject(stop) || !WAIT_STOP_KINDS.includes(stop.kind)) continue
    if (stop.resolvedAt != null) resolvedWaitStops += 1
    else unresolvedWaitStops += 1
  }
  if ((waitPair.pairedKinds.get(WAIT_GATE_KINDS.stop) ?? 0) < resolvedWaitStops) waitMissing = true
  if (slice?.status === 'blocked' && (WAIT_STOP_KINDS.includes(slice?.blockedReason?.kind) || unresolvedWaitStops > 0)
    && (waitPair.openKinds.get(WAIT_GATE_KINDS.stop) ?? 0) < 1) {
    waitMissing = true
  }

  if (isPlainObject(slice?.design) && slice.design?.split?.needed !== true) {
    const mode = modeOf(mod, slice)
    const isHighRiskA2 = mode === 'A2' && slice.design?.risk === 'high'
    const confirmSkipped = hasSliceSkippedStage(slice, 'design-confirm') || skips(mod, slice, 'design-confirm')
    if (mode === 'A2' && !isHighRiskA2) {
      // A2's confirmation is spent inside the design-ingest call itself, so the `designed` state is an
      // internal step of that call, not a handoff that could park: no wait or idle gate is expected for
      // it. A high risk still waits for a person and is checked above.
    } else if (!confirmSkipped || isHighRiskA2) {
      if (slice.status === 'designed') {
        const openCount = (waitPair.openKinds.get(WAIT_GATE_KINDS.designConfirm) ?? 0)
          + (waitPair.openKinds.get(WAIT_GATE_KINDS.highRiskConfirm) ?? 0)
        if (openCount < 1) waitMissing = true
      } else if (!['planned', 'designing', 'designed'].includes(slice.status)) {
        const pairedCount = (waitPair.pairedKinds.get(WAIT_GATE_KINDS.designConfirm) ?? 0)
          + (waitPair.pairedKinds.get(WAIT_GATE_KINDS.highRiskConfirm) ?? 0)
        if (pairedCount < 1) waitMissing = true
      }
    } else if (slice.status === 'designed'
      && !isPlainObject(slice.dispatchWatch) && !isPlainObject(slice.pendingCheck) && !isPlainObject(slice.pendingNextPart)) {
      const openConfirm = (idlePair.openKinds.get(IDLE_GATE_KINDS.readyForConfirmSkip) ?? 0)
        + (waitPair.openKinds.get(WAIT_GATE_KINDS.designConfirm) ?? 0)
      if (openConfirm < 1) idleMissing = true
    } else if (!['planned', 'designing', 'designed'].includes(slice.status)
      && (Array.isArray(slice.skippedStages) ? slice.skippedStages : []).some((entry) => (
        entry?.stage === 'design-confirm' && entry?.source !== 'mode'
      ))) {
      // A user's own skip parks the flow at the designed state until the next action, so that real
      // idle handoff is expected in the sidecar. A skip the mode itself implies (A2) is handled above.
      if ((idlePair.pairedKinds.get(IDLE_GATE_KINDS.readyForConfirmSkip) ?? 0) < 1) idleMissing = true
    }
  }

  const deliveredChecked = (Array.isArray(slice?.checks) ? slice.checks : []).some((c) => c?.fromStatus === 'delivered')
  if (slice?.acceptedAt != null || slice?.status === 'accepted' || deliveredChecked) {
    if ((waitPair.pairedKinds.get(WAIT_GATE_KINDS.delivered) ?? 0) < 1) waitMissing = true
  } else if ((slice?.status === 'delivered' || slice?.status === 'accept-ready') && !skips(mod, slice, 'accept')) {
    if ((waitPair.openKinds.get(WAIT_GATE_KINDS.delivered) ?? 0) < 1) waitMissing = true
  }

  const noWatch = !isPlainObject(slice?.dispatchWatch)
    && !isPlainObject(slice?.pendingCheck)
    && !isPlainObject(slice?.pendingNextPart)
  const reviewedCheckNums = new Set(
    (Array.isArray(slice?.reviews) ? slice.reviews : [])
      .filter((r) => r?.skipped !== true && Number.isInteger(r?.check))
      .map((r) => r.check)
  )
  if ((idlePair.pairedKinds.get(IDLE_GATE_KINDS.readyForReview) ?? 0) < reviewedCheckNums.size) {
    idleMissing = true
  }
  if ((slice?.status === 'checked' || slice?.status === 'review-ready') && noWatch && !hasPendingExternalInStats(mod, slice)) {
    if ((idlePair.openKinds.get(IDLE_GATE_KINDS.readyForReview) ?? 0) < 1) idleMissing = true
  }

  const reportWritten = typeof slice?.report === 'string' && slice.report !== ''
  const deliveredWithoutReportSkip = (slice?.status === 'delivered' || slice?.status === 'accepted')
    && !hasSliceSkippedStage(slice, 'report')
  const reviewedChecked = (Array.isArray(slice?.checks) ? slice.checks : []).some((c) => (
    c?.fromStatus === 'reviewed' || c?.fromStatus === 'report-ready'
  ))
  if (reportWritten || deliveredWithoutReportSkip || reviewedChecked) {
    if ((idlePair.pairedKinds.get(IDLE_GATE_KINDS.readyForReport) ?? 0) < 1) idleMissing = true
  } else if ((slice?.status === 'reviewed' || slice?.status === 'report-ready') && noWatch) {
    if ((idlePair.openKinds.get(IDLE_GATE_KINDS.readyForReport) ?? 0) < 1) idleMissing = true
  }

  return { waitMissing, idleMissing }
}

/**
 * Determine whether expected role executions (`designer`, `tasker`, `reviewer`) lack captured
 * execution evidence—including slices where only Lead work/commands exist without role coverage.
 */
function roleCoverageMissing(fact, events) {
  const slice = fact.slice
  const mod = fact.module
  const execRoles = new Set()
  for (const ev of events) {
    if (ev.conflict === true || ev.kind !== CAPTURE_EVENT_KINDS.execution) continue
    const start = instantOf(ev.startedAt)
    const end = instantOf(ev.endedAt)
    if (start === null || end === null || end < start) continue
    if (typeof ev.durationMs !== 'number' || ev.durationMs < 0) continue
    execRoles.add(ev.role)
  }

  const hasRoleExecution = execRoles.has(ACTOR_ROLES.designer)
    || execRoles.has(ACTOR_ROLES.tasker)
    || execRoles.has(ACTOR_ROLES.reviewer)
  const designSkippedOrWaived = hasSliceSkippedStage(slice, 'design')
    || modeOf(mod, slice) === 'A1'
    || slice?.waiver?.byUser === true
    || (Array.isArray(slice?.waiverHistory) && slice.waiverHistory.length > 0 && !isPlainObject(slice?.designDispatch))
  const implSkipped = slice?.manualImplementation === true || hasSliceSkippedStage(slice, 'implementation')
  const allRolesProvedSkipped = designSkippedOrWaived && implSkipped && hasSliceSkippedStage(slice, 'review')

  if (!hasRoleExecution && !allRolesProvedSkipped) return true

  const designerExpected = !designSkippedOrWaived
    && (isPlainObject(slice?.design) || isPlainObject(slice?.designDispatch) || slice?.status === 'designing')
  const taskerExpected = !implSkipped
    && ((Array.isArray(slice?.checks) && slice.checks.length > 0)
      || (Array.isArray(slice?.reviews) && slice.reviews.length > 0)
      || ['implementing', 'fixing', 'checking', 'checked', 'reviewing', 'verifying', 'reviewed',
        'report-ready', 'delivered', 'accept-ready', 'accepted', 'finished'].includes(slice?.status))
  const reviewerExpected = (Array.isArray(slice?.reviews) ? slice.reviews : []).some((r) => (
    r?.skipped !== true && (r?.ingestedAt != null || isPlainObject(r?.dispatch))
  ))

  return (designerExpected && !execRoles.has(ACTOR_ROLES.designer))
    || (taskerExpected && !execRoles.has(ACTOR_ROLES.tasker))
    || (reviewerExpected && !execRoles.has(ACTOR_ROLES.reviewer))
}

/**
 * Verify that committed Lead workflow milestones proved by `module.json` (`baseline`, `check-prep`,
 * `review-render`, `report-render`) have matching sidecar `lead-work` events.
 */
function leadWorkMissing(fact, events) {
  const slice = fact.slice
  const validLeadEvents = []
  for (const ev of events) {
    if (ev.conflict === true || ev.kind !== CAPTURE_EVENT_KINDS.leadWork) continue
    const start = instantOf(ev.startedAt)
    const end = instantOf(ev.endedAt)
    if (start === null || end === null || end < start) continue
    if (typeof ev.durationMs !== 'number' || ev.durationMs < 0) continue
    validLeadEvents.push(ev)
  }

  const hasBaseline = typeof slice?.snapshots?.base === 'string' && slice.snapshots.base !== ''
    && !hasSliceSkippedStage(slice, 'baseline')
  if (hasBaseline && !validLeadEvents.some((ev) => ev.work === 'baseline')) return true

  let maxCheckPrepRev = null
  for (const check of fact.checks.list) {
    if (check.n === null) continue
    const matched = validLeadEvents.filter((ev) => ev.work === 'check-prep' && ev.check === check.n)
    if (matched.length === 0) return true
    for (const ev of matched) {
      if (maxCheckPrepRev === null || ev.revision > maxCheckPrepRev) maxCheckPrepRev = ev.revision
    }
  }

  for (const review of fact.reviews.groups) {
    if (review.skipped === true || review.round === null) continue
    const matched = validLeadEvents.some((ev) => (
      ev.work === 'review-render'
      && ev.round === review.round
      && (ev.part === undefined || review.part === null || ev.part === review.part)
    ))
    if (!matched) return true
  }

  const reportWritten = typeof slice?.report === 'string' && slice.report.trim() !== ''
  if (reportWritten) {
    const matched = validLeadEvents.some((ev) => (
      ev.work === 'report-render'
      && (maxCheckPrepRev === null || ev.revision > maxCheckPrepRev)
    ))
    if (!matched) return true
  }

  return false
}

function projectPhaseEntry(ev) {
  const source = SORTED_STAGE_SOURCES.has(ev.source) ? ev.source : EXECUTION_SOURCES.command
  return {
    stage: ev.stage,
    role: ev.role,
    source,
    work: ev.kind === CAPTURE_EVENT_KINDS.leadWork ? ev.work : null,
    part: safeSliceId(ev.part) ?? null,
    round: safeCount(ev.round),
    check: safeCount(ev.check),
    startedAt: ev.startedAt,
    endedAt: ev.endedAt,
    durationMs: safeCount(ev.durationMs),
    status: typeof ev.status === 'string' ? ev.status : 'passed'
  }
}

/**
 * Index validated partition events by Slice id, discarding future revisions, cross-generation
 * events, or corrupted entries without silently attributing them to any Slice.
 */
function indexPartitionForSlices({ record, selectedSlices, partitionResult, budget }) {
  const bySlice = new Map()
  const anyCaptured = selectedSlices.some((slice) => captureStateOf(slice).captured)
  if (partitionResult === null) {
    if (anyCaptured) budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return {
      available: false,
      truncated: false,
      hasAnomalies: anyCaptured,
      bySlice
    }
  }
  if (!partitionResult.ok) {
    const truncated = partitionResult.status === 'limit'
    if (anyCaptured || (partitionResult.status !== 'missing' && partitionResult.status !== 'limit')) {
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
    }
    return {
      available: false,
      truncated,
      hasAnomalies: anyCaptured || partitionResult.status !== 'missing',
      bySlice
    }
  }

  const doc = partitionResult.doc
  let hasAnomalies = partitionResult.status === 'partial' || doc.conflicts > 0
  const truncated = doc.truncated === true
  if (truncated) budget.noteLimit()
  if (hasAnomalies) budget.addWarning(WARNING_CODES.evidenceIncomplete)

  const expectedBySlice = new Map()
  for (const slice of selectedSlices) {
    const id = safeSliceId(slice?.id)
    const cap = captureStateOf(slice)
    if (id !== null && cap.captured) {
      expectedBySlice.set(id, { cap, generation: sliceGenerationOf(record, slice) })
    }
  }

  const seenKeys = new Set()
  const gapCapIds = new Set(Array.isArray(doc.gapCaptures) ? doc.gapCaptures : [])
  const createBucket = () => ({
    events: [],
    artifacts: [],
    hasConflict: false,
    hasGap: false
  })
  for (const ev of doc.events) {
    const expected = expectedBySlice.get(ev.sliceId)
    if (expected === undefined || !expected.cap.valid) {
      hasAnomalies = true
      continue
    }
    if (ev.captureId !== expected.cap.id || ev.sliceGeneration !== expected.generation) {
      hasAnomalies = true
      continue
    }
    if (ev.revision > record.revision) {
      // Never accept sidecar events committed ahead of the verified `module.json` revision.
      hasAnomalies = true
      continue
    }
    if (seenKeys.has(ev.key)) {
      hasAnomalies = true
      continue
    }
    seenKeys.add(ev.key)
    const bucket = bySlice.get(ev.sliceId) ?? createBucket()
    if (ev.conflict === true) bucket.hasConflict = true
    if (ev.kind === CAPTURE_EVENT_KINDS.artifact && ev.conflict !== true) {
      bucket.artifacts.push(ev)
    } else {
      bucket.events.push(ev)
    }
    bySlice.set(ev.sliceId, bucket)
  }

  for (const [id, expected] of expectedBySlice.entries()) {
    if (expected.cap.valid && gapCapIds.has(expected.cap.id)) {
      const bucket = bySlice.get(id) ?? createBucket()
      bucket.hasGap = true
      bySlice.set(id, bucket)
      hasAnomalies = true
    }
  }

  for (const bucket of bySlice.values()) {
    bucket.artifacts.sort((left, right) => {
      if (left.revision !== right.revision) return left.revision - right.revision
      return String(left.at).localeCompare(String(right.at))
    })
  }
  if (hasAnomalies) budget.addWarning(WARNING_CODES.evidenceIncomplete)

  return { available: true, truncated, hasAnomalies, bySlice }
}

function applyLegacyFactEvidence(fact) {
  const { intervals: activeIntervals, executed } = executionIntervalsOf(fact.verifications.list)
  const reworkIntervals = reworkIntervalsOf(executed, fact.checks)
  const instants = activityInstantsOf(fact.slice, fact.checks, fact.verifications, fact.reviews.groups)
  const wallWindow = instants.length >= 2 && instants[instants.length - 1].instant > instants[0].instant
    ? { start: instants[0].instant, end: instants[instants.length - 1].instant }
    : null
  fact.evidenceSource = EVIDENCE_SOURCES.legacy
  fact.hasMeaningfulEvidence = fact.slice?.status !== 'planned' || instants.length > 0 || executed.length > 0
  fact.lifecycle = legacyLifecycleOf(fact.slice, instants)
  fact.phaseEntries = []
  fact.phaseTotal = 0
  fact.hasNonValidationActive = false
  fact.activeIntervals = activeIntervals
  fact.reworkIntervals = reworkIntervals
  fact.executedCount = executed.length
  fact.idleIntervals = []
  fact.idleKnown = false
  fact.instants = instants
  fact.wallWindow = wallWindow
  fact.time = timeOfSlice({
    wallWindow,
    ongoing: fact.ongoing,
    activeIntervals,
    executedCount: executed.length,
    wait: {
      intervals: fact.waitIntervals,
      known: fact.waitKnown,
      completeness: fact.waitUserCompleteness
    },
    idle: {
      intervals: [],
      known: false,
      completeness: COMPLETENESS.missing
    },
    activeCompleteness: COMPLETENESS.partial,
    activeBasis: 'recorded-validation'
  })
  fact.reworkGroup = reworkGroupOf({
    reviews: fact.reviews,
    usage: fact.usage,
    checks: fact.checks,
    activeMs: fact.time.activeMs,
    rework: reworkIntervals,
    fixRounds: fixRoundsFromChecks(fact.checks, fact.reviews.groups)
  })
}

function applyCapturedFactEvidence(fact, budget) {
  const capture = fact.captureState
  const partition = fact.partitionSlice
  const partitionAvailable = fact.partitionAvailable === true
  const routeCaptureMissing = fact.liveOrigin?.captureMissing === true
  const partitionDamaged = !partitionAvailable || fact.partitionTruncated === true || fact.partitionAnomalies === true
    || partition?.hasConflict === true

  fact.evidenceSource = EVIDENCE_SOURCES.captured
  fact.hasMeaningfulEvidence = true

  if (!capture.valid) {
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    fact.lifecycle = { state: LIFECYCLE_STATES.unknown, startedAt: null, endedAt: null }
    fact.phaseEntries = []
    fact.phaseTotal = 0
    fact.hasNonValidationActive = false
    fact.activeIntervals = []
    fact.reworkIntervals = []
    fact.executedCount = 0
    fact.waitIntervals = []
    fact.waitKnown = false
    fact.idleIntervals = []
    fact.idleKnown = false
    fact.instants = activityInstantsOf(fact.slice, fact.checks, fact.verifications, fact.reviews.groups)
    fact.wallWindow = null
    fact.time = timeOfSlice({
      wallWindow: null,
      ongoing: fact.ongoing,
      wallCompleteness: COMPLETENESS.missing,
      activeIntervals: [],
      executedCount: 0,
      wait: { intervals: [], known: false, completeness: COMPLETENESS.missing },
      idle: { intervals: [], known: false, completeness: COMPLETENESS.missing },
      activeCompleteness: COMPLETENESS.missing,
      activeBasis: null
    })
    fact.reworkGroup = reworkGroupOf({
      reviews: fact.reviews, usage: fact.usage, checks: fact.checks, activeMs: null, rework: []
    })
    return
  }

  const events = partition?.events ?? []
  const checksByNumber = new Map()
  for (const check of fact.checks.list) {
    if (check.n !== null) checksByNumber.set(check.n, check)
  }

  let sidecarStart = null
  let sidecarEnd = null
  let lifecycleInvalid = false
  let execInvalid = false
  let hasNonValidationActive = false
  let capturedCommandCount = 0
  const rawActiveIntervals = []
  const rawReworkIntervals = []
  const phaseCandidates = []
  const workerExecutions = []
  // A review round is a recheck only from evidence of its own: a stage recorded at dispatch, the
  // classifier's linked fix relationship, or the `recheck` stage its execution evidence already carries.
  // The part's running fix count must not turn an earlier initial review into rework later on.
  const recheckKeys = new Set()
  for (const group of fact.reviews.groups) {
    if (group.invalidated === true) continue
    if (group.directStage === 'recheck' || (group.completed && group.isRecheck === true)) {
      recheckKeys.add(roundKeyOf(group.part, group.round))
    }
  }
  const capturedInstants = [{ instant: capture.startInstant, original: capture.startedAt }]

  for (const ev of events) {
    if (ev.conflict === true) continue
    if (ev.kind === CAPTURE_EVENT_KINDS.lifecycle) {
      if (ev.phase === 'start') {
        if (sidecarStart !== null && sidecarStart.at !== ev.at) lifecycleInvalid = true
        else sidecarStart = ev
      } else if (ev.phase === 'end') {
        if (!TERMINAL_END_SET.has(ev.reason)) lifecycleInvalid = true
        else if (sidecarEnd !== null) lifecycleInvalid = true
        else sidecarEnd = ev
      }
      const parsed = instantOf(ev.at)
      if (parsed !== null) capturedInstants.push({ instant: parsed, original: ev.at })
      continue
    }

    if (ev.kind === CAPTURE_EVENT_KINDS.execution || ev.kind === CAPTURE_EVENT_KINDS.leadWork) {
      const start = instantOf(ev.startedAt)
      const end = instantOf(ev.endedAt)
      if (start === null || end === null || end < start || typeof ev.durationMs !== 'number' || ev.durationMs < 0) {
        execInvalid = true
        continue
      }
      if (ev.kind === CAPTURE_EVENT_KINDS.execution && ev.source === EXECUTION_SOURCES.command) {
        capturedCommandCount += 1
      } else {
        hasNonValidationActive = true
      }
      capturedInstants.push({ instant: start, original: ev.startedAt }, { instant: end, original: ev.endedAt })
      if (ev.kind === CAPTURE_EVENT_KINDS.execution && ROLE_WORKER_SET.has(ev.role)) {
        workerExecutions.push({
          role: ev.role,
          stage: ev.stage,
          part: ev.part === undefined ? null : safeSliceId(ev.part),
          round: safeCount(ev.round),
          dispatchKey: typeof ev.dispatchKey === 'string' ? ev.dispatchKey : null
        })
      }
      if (end > start) {
        const interval = { start, end }
        rawActiveIntervals.push(interval)
        const check = ev.check !== undefined ? checksByNumber.get(ev.check) : undefined
        const recheckRound = ev.stage === PHASE_STAGES.recheck
          || (ev.stage === PHASE_STAGES.review && ev.role === ACTOR_ROLES.reviewer
            && recheckKeys.has(roundKeyOf(ev.part === undefined ? null : ev.part, safeCount(ev.round))))
        if (ev.stage === PHASE_STAGES.fix || check?.fromStatus === 'fixing' || recheckRound) {
          rawReworkIntervals.push(interval)
        }
      }
      phaseCandidates.push(projectPhaseEntry(ev))
      continue
    }

    if (ev.kind === CAPTURE_EVENT_KINDS.round) {
      const parsed = instantOf(ev.at)
      if (parsed !== null) capturedInstants.push({ instant: parsed, original: ev.at })
      continue
    }

    if (ev.kind === CAPTURE_EVENT_KINDS.waitGate || ev.kind === CAPTURE_EVENT_KINDS.idleGate
      || ev.kind === CAPTURE_EVENT_KINDS.artifact) {
      const parsed = instantOf(ev.at)
      if (parsed !== null) capturedInstants.push({ instant: parsed, original: ev.at })
    }
  }

  phaseCandidates.sort((left, right) => {
    const ls = instantOf(left.startedAt) ?? 0
    const rs = instantOf(right.startedAt) ?? 0
    if (ls !== rs) return ls - rs
    return (instantOf(left.endedAt) ?? 0) - (instantOf(right.endedAt) ?? 0)
  })

  const sliceInstants = activityInstantsOf(fact.slice, fact.checks, fact.verifications, fact.reviews.groups)
  const mergedInstants = [...sliceInstants, ...capturedInstants]
  mergedInstants.sort((left, right) => left.instant - right.instant)

  let wallWindow = null
  let lifecycle
  let wallCompleteness = COMPLETENESS.missing
  if (!fact.ongoing) {
    const endMs = sidecarEnd !== null && !lifecycleInvalid ? instantOf(sidecarEnd.at) : null
    const validEnd = partitionAvailable && endMs !== null && endMs >= capture.startInstant
    if (validEnd) {
      wallWindow = { start: capture.startInstant, end: endMs }
      lifecycle = { state: LIFECYCLE_STATES.ended, startedAt: capture.startedAt, endedAt: sidecarEnd.at }
      wallCompleteness = sidecarStart !== null && !partitionDamaged && !lifecycleInvalid
        ? COMPLETENESS.complete
        : COMPLETENESS.partial
    } else {
      lifecycle = { state: LIFECYCLE_STATES.ended, startedAt: capture.startedAt, endedAt: null }
      wallCompleteness = COMPLETENESS.missing
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
    }
  } else {
    const lastMs = mergedInstants.length > 0
      ? Math.max(capture.startInstant, mergedInstants[mergedInstants.length - 1].instant)
      : capture.startInstant
    wallWindow = { start: capture.startInstant, end: lastMs }
    lifecycle = { state: LIFECYCLE_STATES.ongoing, startedAt: capture.startedAt, endedAt: null }
    wallCompleteness = COMPLETENESS.partial
  }

  const clip = (intervals) => {
    if (wallWindow === null) return intervals
    if (wallWindow.end <= wallWindow.start) return []
    return intersectIntervals(intervals, wallWindow)
  }

  const expectedCommands = fact.verifications.list.filter((v) => (
    v.command === true && !v.skipped && !v.reused && !v.notStarted && v.by !== 'manual'
  )).length
  const missingCommands = expectedCommands > 0 && capturedCommandCount < expectedCommands

  const waitPair = pairGateEvents(events, CAPTURE_EVENT_KINDS.waitGate)
  const idlePair = pairGateEvents(events, CAPTURE_EVENT_KINDS.idleGate)
  const legacyWaitStops = waitIntervalsOf(fact.stops, fact.sliceId)
  const waitGap = legacyWaitStops.intervals.length > 0 && waitPair.paired.length === 0
  const expectedGates = expectedGatesOf(fact, { waitPair, idlePair })
  const lifecycleMissing = sidecarStart === null
    || lifecycleInvalid
    || wallWindow === null
    || (!fact.ongoing && sidecarEnd === null)
  const roundEvents = roundEventsOf(events)
  const stateFixRounds = fixRoundsFromChecks(fact.checks, fact.reviews.groups)
  const mergedFixRounds = mergeFixRounds(stateFixRounds, roundEvents.fixCompleted)
  fact.fixCompletedRounds = mergedFixRounds.list
  const stateRecheckKeys = new Set(
    fact.reviews.groups
      .filter((group) => group.completed && group.isRecheck === true)
      .map((group) => roundKeyOf(group.part, group.round))
  )
  const eventRecheckKeys = new Set(roundEvents.recheckCompleted.map((round) => roundKeyOf(round.part, round.round)))
  const roundEvidenceMissing = roundEvents.invalid
    || mergedFixRounds.missingForState
    || [...stateRecheckKeys].some((key) => !eventRecheckKeys.has(key))
  const missingRoleExecutions = roleExecutionMissing(expectedRoleExecutions(fact), workerExecutions)
  const missingRoleCoverage = roleCoverageMissing(fact, events)
  const missingLeadWork = leadWorkMissing(fact, events)
  const hasPartitionGap = partition?.hasGap === true
  const waitMissing = waitPair.unpaired > 0
    || waitPair.hasInvalid
    || waitPair.hasConflict
    || waitGap
    || expectedGates.waitMissing
  const idleMissing = idlePair.unpaired > 0
    || idlePair.hasInvalid
    || idlePair.hasConflict
    || expectedGates.idleMissing

  if (lifecycleInvalid || execInvalid || missingCommands || lifecycleMissing
    || waitMissing || idleMissing || missingLeadWork || hasPartitionGap
    || roundEvidenceMissing || missingRoleExecutions || routeCaptureMissing) {
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
  }

  const activeIntervals = clip(rawActiveIntervals)
  const reworkIntervals = clip(rawReworkIntervals)
  const waitIntervals = clip(waitPair.paired)
  const idleIntervals = clip(idlePair.paired)
  const executedCount = phaseCandidates.length

  const activeIncomplete = partitionDamaged
    || hasPartitionGap
    || execInvalid
    || missingCommands
    || lifecycleMissing
    || fact.ongoing
    || missingRoleCoverage
    || missingLeadWork
    || missingRoleExecutions
    || routeCaptureMissing
  const activeCompleteness = executedCount === 0
    ? COMPLETENESS.missing
    : (activeIncomplete ? COMPLETENESS.partial : COMPLETENESS.complete)

  const waitKnown = waitPair.paired.length > 0
  const waitIncomplete = partitionDamaged || hasPartitionGap || lifecycleMissing || fact.ongoing || waitMissing
  const waitUserCompleteness = waitKnown
    ? (waitIncomplete ? COMPLETENESS.partial : COMPLETENESS.complete)
    : ((waitMissing || hasPartitionGap || legacyWaitStops.completeness === COMPLETENESS.partial)
      ? COMPLETENESS.partial
      : COMPLETENESS.missing)

  const idleKnown = idlePair.paired.length > 0
  const idleIncomplete = partitionDamaged || hasPartitionGap || lifecycleMissing || fact.ongoing || idleMissing
  const idleCompleteness = idleKnown
    ? (idleIncomplete ? COMPLETENESS.partial : COMPLETENESS.complete)
    : ((idleMissing || hasPartitionGap) ? COMPLETENESS.partial : COMPLETENESS.missing)

  fact.lifecycle = lifecycle
  fact.phaseTotal = phaseCandidates.length
  fact.phaseEntries = phaseCandidates.slice(0, LIMITS.slicePhaseRows)
  fact.hasNonValidationActive = hasNonValidationActive
  fact.activeIntervals = activeIntervals
  fact.reworkIntervals = reworkIntervals
  fact.executedCount = executedCount
  fact.waitIntervals = waitIntervals
  fact.waitKnown = waitKnown
  fact.waitUserCompleteness = waitUserCompleteness
  fact.idleIntervals = idleIntervals
  fact.idleKnown = idleKnown
  fact.instants = mergedInstants
  fact.wallWindow = wallWindow
  fact.time = timeOfSlice({
    wallWindow,
    ongoing: fact.ongoing,
    wallCompleteness,
    activeIntervals,
    executedCount,
    wait: {
      intervals: waitIntervals,
      known: waitKnown,
      completeness: waitUserCompleteness
    },
    idle: {
      intervals: idleIntervals,
      known: idleKnown,
      completeness: idleCompleteness
    },
    activeCompleteness,
    activeBasis: executedCount > 0 && !hasNonValidationActive ? 'recorded-validation' : null
  })
  fact.reworkGroup = reworkGroupOf({
    reviews: fact.reviews,
    usage: fact.usage,
    checks: fact.checks,
    activeMs: fact.time.activeMs,
    rework: reworkIntervals,
    fixRounds: mergedFixRounds.list,
    evidenceComplete: !roundEvidenceMissing
  })
}

/**
 * Compute and attach execution intervals, activity window, time breakdown and rework group onto one
 * Slice facts object, choosing legacy vs captured evaluation strictly by `metricsCapture`.
 * @param fact - Slice facts object updated in place
 * @param budget - active request budget
 */
function applyFactEvidence(fact, budget) {
  if (fact.captureState?.captured === true) {
    applyCapturedFactEvidence(fact, budget)
    return
  }
  applyLegacyFactEvidence(fact)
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
function moduleEvidenceSourceOf(facts) {
  const active = facts.filter((item) => item.hasMeaningfulEvidence)
  const pool = active.length > 0 ? active : facts
  if (pool.length === 0) return EVIDENCE_SOURCES.legacy
  const hasCaptured = pool.some((item) => item.evidenceSource === EVIDENCE_SOURCES.captured)
  const hasLegacy = pool.some((item) => item.evidenceSource === EVIDENCE_SOURCES.legacy)
  if (hasCaptured && hasLegacy) return EVIDENCE_SOURCES.mixed
  return hasCaptured ? EVIDENCE_SOURCES.captured : EVIDENCE_SOURCES.legacy
}

function capturedArtifactsForSlice(partitionSlice) {
  return Array.isArray(partitionSlice?.artifacts) ? partitionSlice.artifacts : null
}

async function sliceFactsOf({
  module,
  moduleDirReal,
  slice,
  stops,
  budget,
  guard = null,
  skipEvidence = false,
  partitionIndex = null
}) {
  const checks = checksOf(slice)
  const sliceId = safeSliceId(slice?.id) ?? ''
  const captureState = captureStateOf(slice)
  const partitionSlice = captureState.captured && partitionIndex !== null
    ? (partitionIndex.bySlice.get(sliceId) ?? null)
    : null
  const liveOrigin = liveOriginEvidenceOf({
    module,
    slice,
    captureEvents: captureState.captured && partitionSlice !== null ? partitionSlice.events : null
  })
  const capturedArtifacts = capturedArtifactsForSlice(partitionSlice)
  // The sidecar gap of this Slice: its captured materials were not all available, so no material
  // category may claim to be complete however small the numbers look.
  const captureIncomplete = captureState.captured && (
    partitionIndex === null
    || partitionIndex.available !== true
    || partitionIndex.truncated === true
    || partitionIndex.hasAnomalies === true
    || partitionSlice === null
    || partitionSlice.hasGap === true
  )
  const captureTruncated = captureState.captured && partitionIndex?.truncated === true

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
    ? await measureSliceMaterials({
      moduleDirReal,
      sliceId,
      slice,
      reviews: slice?.reviews,
      budget,
      guard,
      capturedArtifacts,
      confirmedOnly: captureState.captured,
      captureIncomplete,
      captureTruncated
    })
    : recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: false })
  if (artifacts.truncated && !budget.allowsIo()) stopped = true
  if (evidenceAllowed) {
    const after = await guardIntact(guard, budget)
    if (!after.ok) {
      // Only evidence read from the file system during this step is suspect: keep embedded
      // `module.json` verifications and verified sidecar artifacts intact.
      if (verifications.fromDisk) verifications = unavailableVerifications()
      artifacts = recoveredOnlyMaterials({
        capturedArtifacts,
        budget,
        truncated: after.stopped || artifacts.truncated
      })
      if (after.stopped) stopped = true
      else guardChanged = true
    }
  }
  const reviews = reviewGroupsOf(slice, checks, sliceId)
  const classified = classifyReviews(reviews.groups, checks)
  const waits = waitIntervalsOf(stops, sliceId)
  const usage = usageCountsOf(slice)
  const fact = {
    module,
    slice,
    sliceId,
    stops,
    captureState,
    liveOrigin,
    partitionAvailable: partitionIndex?.available === true,
    partitionTruncated: partitionIndex?.truncated === true,
    partitionAnomalies: partitionIndex?.hasAnomalies === true,
    partitionSlice,
    capturedArtifacts,
    ongoing: !isTerminal(slice?.status),
    checks,
    verifications,
    reviews: { ...reviews, groups: classified },
    usage,
    waitIntervals: waits.intervals,
    waitKnown: waits.known,
    waitUserCompleteness: waits.completeness,
    idleIntervals: [],
    idleKnown: false,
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
    lifecycle: null,
    evidenceSource: EVIDENCE_SOURCES.legacy,
    hasMeaningfulEvidence: false,
    phaseEntries: [],
    phaseTotal: 0,
    hasNonValidationActive: false,
    evidenceTruncated: verifications.evidenceTruncated === true,
    guardChanged,
    stopped
  }
  applyFactEvidence(fact, budget)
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
    evidenceSource: facts.evidenceSource,
    lifecycle: facts.lifecycle,
    time: facts.time,
    phaseEntries: facts.phaseEntries,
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
    fixCompletedRounds: sumOrNull(list.map((facts) => facts.reworkGroup?.fixCompletedRounds ?? null)),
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
  const activeSources = facts.filter((item) => item.executedCount > 0 || item.activeIntervals.length > 0)
  const missingCapturedActive = facts.some((item) => (
    item.captureState?.captured === true && item.time.activeCompleteness !== COMPLETENESS.complete
  ))
  const activeCompleteness = activeMs === null
    ? COMPLETENESS.missing
    : (missingCapturedActive || activeSources.some((item) => item.evidenceSource !== EVIDENCE_SOURCES.captured
      || item.time.activeCompleteness !== COMPLETENESS.complete)
      ? COMPLETENESS.partial
      : COMPLETENESS.complete)
  const anyNonValidation = facts.some((item) => item.hasNonValidationActive === true)
  const waitAll = unionIntervals(facts.flatMap((item) => item.waitIntervals))
  const waitKnown = facts.some((item) => item.waitKnown === true)
  const waitUserMs = waitKnown ? totalIntervals(subtractIntervals(waitAll, activeIntervals)) : null
  const idleAll = unionIntervals(facts.flatMap((item) => item.idleIntervals ?? []))
  const idleKnown = facts.some((item) => item.idleKnown === true)
  const activeAndWait = unionIntervals([...activeIntervals, ...waitAll])
  const idleMs = idleKnown ? totalIntervals(subtractIntervals(idleAll, activeAndWait)) : null
  const evidence = unionIntervals([...activeAndWait, ...idleAll])
  const hasEvidence = activeMs !== null || waitAll.length > 0 || idleAll.length > 0
  const unknownMs = window === null || !hasEvidence
    ? null
    : (window.end - window.start) - totalIntervals(intersectIntervals(evidence, window))
  const sliceActives = facts
    .map((item) => item.time.activeMs)
    .filter((value) => typeof value === 'number')
  return {
    evidenceSource: moduleEvidenceSourceOf(facts),
    sliceCounts: sliceCountsOf(slices),
    time: {
      wallMs: window === null ? null : window.end - window.start,
      wallOngoing: ongoing,
      wallCompleteness: window === null
        ? COMPLETENESS.missing
        : (ongoing ? COMPLETENESS.partial : COMPLETENESS.complete),
      activeMs,
      activeCompleteness,
      activeBasis: activeMs === null || anyNonValidation ? null : 'recorded-validation',
      waitUserMs,
      waitUserCompleteness: waitKnown
        ? combineCompleteness(facts.map((item) => item.time.waitUserCompleteness))
        : (facts.some((item) => item.time.waitUserCompleteness === COMPLETENESS.partial)
          ? COMPLETENESS.partial
          : COMPLETENESS.missing),
      idleMs,
      idleCompleteness: idleKnown
        ? combineCompleteness(facts.map((item) => item.time.idleCompleteness))
        : (facts.some((item) => item.time.idleCompleteness === COMPLETENESS.partial)
          ? COMPLETENESS.partial
          : COMPLETENESS.missing),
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
function discardFactDiskEvidence(fact, budget) {
  if (fact.verifications?.fromDisk === true) {
    fact.verifications = unavailableVerifications()
    fact.verificationsGroup = verificationsGroupOf(fact.verifications)
    applyFactEvidence(fact, budget)
  }
  fact.artifacts = recoveredOnlyMaterials({
    capturedArtifacts: fact.capturedArtifacts,
    budget,
    truncated: fact.artifacts?.truncated === true
  })
}

/** Risk values a comparison key may carry. */
const COMPARISON_RISK_VALUES = Object.freeze(['low', 'medium', 'high'])

/** Stages whose skip means a result required by the quality comparison was never produced. */
const COMPARISON_SKIPPED_STAGES = Object.freeze([
  PHASE_STAGES.check, PHASE_STAGES.review, 'build', 'test'
])

/**
 * Short opaque key of one ordered value list: two samples group by it, and no path or command text
 * reaches the browser through it.
 * @param parts - ordered short values
 * @returns a 16-character hexadecimal key
 */
function opaqueKeyOf(parts) {
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16)
}

/**
 * The own `deliveryV2` marker of one Slice, and whether it is the supported shape.
 *
 * The presence of the field alone already proves the Slice is not a legacy one: a damaged or unknown
 * marker is kept out of the legacy group instead of being repaired back into it.
 * @param slice - stored Slice record
 * @returns `{ present, valid }`
 */
function deliveryMarkerOf(slice) {
  if (!isPlainObject(slice) || !Object.hasOwn(slice, 'deliveryV2')) return { present: false, valid: false }
  const value = slice.deliveryV2
  return { present: true, valid: isPlainObject(value) && value.schema === 1 }
}

/**
 * The delivery cohort of one Slice.
 * @param marker - result of `deliveryMarkerOf`
 * @returns one of `COMPARISON_COHORTS`
 */
function cohortOfSlice(marker) {
  if (!marker.present) return COMPARISON_COHORTS.legacy
  return marker.valid ? COMPARISON_COHORTS.teamV2 : COMPARISON_COHORTS.unknown
}

/**
 * The protocol label of one Slice. It is shown next to every sample; it is never a mixing key.
 * @param marker - result of `deliveryMarkerOf`
 * @param slice - stored Slice record
 * @returns one of `COMPARISON_PROTOCOLS`
 */
function protocolOfSlice(marker, slice) {
  if (marker.present) return marker.valid ? COMPARISON_PROTOCOLS.teamV2 : COMPARISON_PROTOCOLS.unknown
  return slice?.reviewFlow === 2 ? COMPARISON_PROTOCOLS.reviewFlow2 : COMPARISON_PROTOCOLS.legacy
}

/**
 * The simulation flags the trusted measurement records carry, plus whether a readable bound verdict exists.
 *
 * Only facts written by the trusted measurement path are read; a free-text field a person wrote is
 * not evidence. Both the published verdict and every archived evidence entry's measurement facts are
 * inspected, including the run list of a verdict. A `bound` flag is only measurement evidence when
 * the verdict has the readable shape (schema, core schema, candidate, policy and status); a damaged
 * or wrong-version verdict cannot be called a host measurement.
 * @param slice - stored Slice record
 * @returns `{ synthetic, notReal, bound }`
 */
function measurementFlagsOf(slice) {
  const delivery = isPlainObject(slice?.deliveryV2) && slice.deliveryV2.schema === 1 ? slice.deliveryV2 : null
  if (delivery === null) return { synthetic: false, notReal: false, bound: false }
  let synthetic = false
  let notReal = false
  let bound = false
  const inspect = (measurement) => {
    if (!isPlainObject(measurement)) return
    if (measurement.synthetic === true) synthetic = true
    if (measurement.notRealMeasurement === true) notReal = true
    const readable = measurement.schema === 1 && measurement.coreSchema === 1
      && typeof measurement.candidateId === 'string' && measurement.candidateId !== ''
      && typeof measurement.policyId === 'string' && measurement.policyId !== ''
      && typeof measurement.status === 'string' && measurement.status !== ''
    if (readable && measurement.bound === true
      && measurement.synthetic !== true && measurement.notRealMeasurement !== true) {
      bound = true
    }
    for (const run of Array.isArray(measurement.runs) ? measurement.runs : []) {
      if (!isPlainObject(run)) continue
      if (run.synthetic === true) synthetic = true
      if (run.notRealMeasurement === true) notReal = true
    }
  }
  inspect(delivery.measurement)
  for (const entry of Array.isArray(delivery.evidence) ? delivery.evidence : []) {
    if (isPlainObject(entry)) inspect(entry.measurement)
  }
  return { synthetic, notReal, bound }
}

/**
 * Whether a trusted host fact really bound one delivery run.
 *
 * These fields are written by the trusted host adapter or by the host-identity evidence path; a
 * hand-written marker or a user statement is not among them.
 * @param slice - stored Slice record
 * @returns true when at least one host-verified fact exists
 */
function hostVerifiedDeliveryOf(slice) {
  const delivery = isPlainObject(slice?.deliveryV2) && slice.deliveryV2.schema === 1 ? slice.deliveryV2 : null
  if (delivery === null) return false
  for (const attempt of Array.isArray(delivery.attempts) ? delivery.attempts : []) {
    if (!isPlainObject(attempt)) continue
    if (isPlainObject(attempt.hostStart) || isPlainObject(attempt.verifiedRun)
      || isPlainObject(attempt.verifiedPublish) || isPlainObject(attempt.startPermit)) return true
  }
  for (const entry of Array.isArray(delivery.evidence) ? delivery.evidence : []) {
    if (!isPlainObject(entry)) continue
    if (entry.identitySource === 'host-identity' || isPlainObject(entry.registration)) return true
  }
  return false
}

/**
 * Whether captured model calls name a scripted, stubbed, replayed or offline model as their real route.
 *
 * The recorded provider and model come from the committed message, so this is evidence of the actual
 * route, not a label the caller supplied. A script model still produces real kernel events, which is
 * why this check runs before live capture is classified.
 * @param fact - one Slice's facts
 * @returns true when a built-in call names a script-like route
 */
function scriptModelEvidenceOf(fact) {
  const events = Array.isArray(fact.partitionSlice?.events) ? fact.partitionSlice.events : []
  for (const event of events) {
    if (!isPlainObject(event) || event.conflict === true) continue
    if (event.kind !== CAPTURE_EVENT_KINDS.execution || event.source !== EXECUTION_SOURCES.builtIn) continue
    for (const value of [event.provider, event.model]) {
      if (isScriptRouteName(value)) return true
    }
  }
  return false
}

/**
 * The origin one Slice's evidence supports.
 *
 * Order matters: a damaged marker or known simulation outranks everything else, because a scripted
 * model still runs in a real kernel and a broken marker cannot be repaired back into production. No
 * current evidence proves a whole-Slice production environment covering this Slice and run: live
 * capture, host facts (permit, timestamps, verified run), persisted route observations and a bound
 * measurement all stay unknown and never enter the production denominator or make a group comparable.
 * Host route observations are read as well as capture events: a scripted/offline/replayed actual route
 * recorded on a delivery attempt is known simulation even when capture missed the call, and ordinary
 * route observations are host evidence only, never a whole-Slice production proof. The evidence code
 * only records what was observed.
 * @param fact - one Slice's facts
 * @param slice - stored Slice record
 * @returns `{ origin, originEvidence }`
 */
function sampleOriginOf(fact, slice) {
  const marker = deliveryMarkerOf(slice)
  if (marker.present && !marker.valid) {
    return { origin: COMPARISON_ORIGINS.invalid, originEvidence: 'bad-delivery-marker' }
  }
  const capture = fact.captureState
  if (capture?.captured === true && capture.valid !== true) {
    return { origin: COMPARISON_ORIGINS.invalid, originEvidence: 'bad-capture-marker' }
  }
  const measurement = measurementFlagsOf(slice)
  if (measurement.synthetic) return { origin: COMPARISON_ORIGINS.simulated, originEvidence: 'measurement-synthetic' }
  if (measurement.notReal) return { origin: COMPARISON_ORIGINS.simulated, originEvidence: 'measurement-not-real' }
  if (scriptModelEvidenceOf(fact) || fact.liveOrigin?.scripted === true) {
    return { origin: COMPARISON_ORIGINS.simulated, originEvidence: 'script-model' }
  }
  if (capture?.captured === true) {
    if (fact.partitionAvailable !== true) {
      return { origin: COMPARISON_ORIGINS.invalid, originEvidence: 'bad-capture-evidence' }
    }
    // A capture that has not observed anything yet proves no work; a damaged bucket (gap or
    // conflict) is invalid. An anomaly elsewhere in the module's partition only degrades the
    // evidence completeness and does not turn this Slice's own live events into a bad record.
    if (!isPlainObject(fact.partitionSlice)) {
      return { origin: COMPARISON_ORIGINS.unknown, originEvidence: 'no-live-evidence' }
    }
    if (fact.partitionSlice.hasGap === true || fact.partitionSlice.hasConflict === true) {
      return { origin: COMPARISON_ORIGINS.invalid, originEvidence: 'bad-capture-evidence' }
    }
    // Live capture proves events were observed, not that the whole Slice ran in a production environment.
    return { origin: COMPARISON_ORIGINS.unknown, originEvidence: 'live-capture' }
  }
  // Persisted host route observations prove an actual route was observed, but not that the whole
  // Slice ran in production with a real adapter and full candidate/review coverage.
  if (fact.liveOrigin?.routeObserved === true) {
    return { origin: COMPARISON_ORIGINS.unknown, originEvidence: 'host-verified' }
  }
  // A bound measurement, a start permit/timestamp or a verified run is host evidence only; none of
  // them proves a whole-Slice production environment covering this run.
  if (measurement.bound) return { origin: COMPARISON_ORIGINS.unknown, originEvidence: 'host-measurement' }
  if (hostVerifiedDeliveryOf(slice)) {
    return { origin: COMPARISON_ORIGINS.unknown, originEvidence: 'host-verified' }
  }
  return { origin: COMPARISON_ORIGINS.unknown, originEvidence: 'no-live-evidence' }
}

/**
 * The risk a Slice was really run under, with the record it came from.
 * @param marker - result of `deliveryMarkerOf`
 * @param slice - stored Slice record
 * @returns `{ value, source }`; both null when no record states a risk
 */
function riskOfSlice(marker, slice) {
  const policy = marker.valid && isPlainObject(slice.deliveryV2?.policy) ? slice.deliveryV2.policy : null
  const policyRisk = safeEnum(policy?.risk, COMPARISON_RISK_VALUES)
  if (policyRisk !== null) return { value: policyRisk, source: 'policy' }
  const designRisk = safeEnum(isPlainObject(slice?.design) ? slice.design.risk : null, COMPARISON_RISK_VALUES)
  if (designRisk !== null) return { value: designRisk, source: 'design' }
  return { value: null, source: null }
}

/**
 * Comparison key of the scope one Slice declared.
 * @param slice - stored Slice record
 * @returns the key, or null when no scope is recorded
 */
function scopeKeyOf(slice) {
  const scope = (Array.isArray(slice?.scope) ? slice.scope : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => toSlash(item.trim()))
  if (scope.length === 0) return null
  return `scope-${opaqueKeyOf([...new Set(scope)].sort())}`
}

/**
 * Comparison key of the workload one Slice really ran: the commands and scenarios it recorded.
 * @param slice - stored Slice record
 * @returns the key, or null when no command was recorded
 */
function workloadKeyOf(slice) {
  const commands = []
  for (const entry of Array.isArray(slice?.verifications) ? slice.verifications : []) {
    if (!isPlainObject(entry)) continue
    if (typeof entry.command !== 'string' || entry.command.trim() === '') continue
    commands.push(toSlash(entry.command.trim()))
  }
  if (commands.length === 0) return null
  return `workload-${opaqueKeyOf([...new Set(commands)].sort())}`
}

/**
 * Comparison key of the acceptance one Slice had to meet.
 * @param slice - stored Slice record
 * @returns the key, or null when no acceptance was recorded
 */
function acceptanceKeyOf(slice) {
  const items = (Array.isArray(slice?.acceptance) ? slice.acceptance : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
  if (items.length === 0) return null
  return `acceptance-${opaqueKeyOf([...new Set(items)].sort())}`
}

/**
 * The issues of one review round of one part; null when the Slice carries no readable issue list,
 * because an unreadable list cannot prove that no hard item existed.
 * @param slice - stored Slice record
 * @param part - part the review round belongs to
 * @param round - review round number
 * @returns the stored issues of that round, or null
 */
function issuesOfRound(slice, part, round) {
  if (!Array.isArray(slice?.issues)) return null
  const list = []
  for (const issue of slice.issues) {
    if (!isPlainObject(issue)) continue
    if (safeSliceId(issue.part) !== part) continue
    if (safeCount(issue.round) !== round) continue
    list.push(issue)
  }
  return list
}

/** Endings that mean a must-fix problem did not force a fix inside this Slice. */
const SETTLED_ISSUE_OUTCOMES = new Set([
  'refuted-by-verify', 'refute-accepted', 'invalidated', 'backlog', 'user-rejected', 'downgrade',
  'refuted', 'report-only'
])

/**
 * How one stored issue ended for the first-pass question: did it really force a fix, was it settled
 * without one, or does the record say nothing usable?
 *
 * The writer stores the must-fix category a finding carried, not a boolean, so the decision reads the
 * category and the severity the record really holds. A red problem, or a problem in a must-fix
 * category, forced a fix only when its ending says it was fixed; a problem refuted by its verification,
 * accepted as a refutation, voided or turned into a decision did not. Anything else stays unknown.
 * @param issue - one stored issue
 * @returns `none`, `rework`, `settled` or `unknown`
 */
function mustFixEndingOf(issue) {
  if (issue.question === true) return 'none'
  const mustFix = issue.severity === 'red' || isMustFix(issue) || typeof issue.mustFix === 'string'
  if (!mustFix) return 'none'
  if (issue.outcome === 'fixed') return 'rework'
  if (issue.status === 'invalidated' || SETTLED_ISSUE_OUTCOMES.has(issue.outcome)) return 'settled'
  const verdicts = Array.isArray(issue.verdicts) ? issue.verdicts.filter(isPlainObject) : []
  if (verdicts.some((verdict) => verdict.status === 'resolved')) return 'rework'
  if (verdicts.some((verdict) => verdict.status === 'refute-accepted')) return 'settled'
  return 'unknown'
}

/**
 * The first-pass verdict of one part's first candidate.
 *
 * The first candidate passed only when its first delivery passed its required check and its initial
 * review forced no rework. Either provably failing makes the whole Slice not a first pass; anything the
 * record cannot prove leaves the verdict unknown instead of a pass.
 * @param candidate - `{ allRequiredPassed, issues, hardFixRoundCompleted }`
 * @returns true, false, or null
 */
function firstPassOfCandidate(candidate) {
  if (candidate.allRequiredPassed !== true) {
    return candidate.allRequiredPassed === false ? false : null
  }
  if (candidate.issues === null) return null
  let unknown = false
  for (const issue of candidate.issues) {
    const ending = mustFixEndingOf(issue)
    if (ending === 'rework') return false
    if (ending === 'unknown') unknown = true
  }
  if (!unknown) return true
  // A must-fix problem whose ending nobody recorded stays unproved; a fix round completed for this very
  // review round is what the missing ending most plausibly answered, so that pair is rework.
  return candidate.hardFixRoundCompleted === true ? false : null
}

/**
 * The required parts of one Slice: the parts it declares, or the Slice itself when it declares none.
 * @param slice - stored Slice record
 * @param sliceId - validated id of the Slice
 * @returns the part ids
 */
function requiredPartsOf(slice, sliceId) {
  const declared = []
  for (const part of Array.isArray(slice?.parts) ? slice.parts : []) {
    const id = safeSliceId(isPlainObject(part) ? part.id : part)
    if (id !== null && partBelongsToSlice(id, sliceId) && !declared.includes(id)) declared.push(id)
  }
  if (declared.length > 0) return declared
  return sliceId === '' ? [] : [sliceId]
}

/**
 * The first candidate of one part: its earliest check snapshot, the initial review of that part and
 * whether a fix delivery for that review round was made.
 *
 * The first candidate is the part's first delivery, not the first snapshot that happened to be
 * reviewed. The initial review only counts when it is bound to a check of the same part and to the same
 * commit, so a review of another snapshot or another part proves nothing about this candidate. It also
 * has to be mounted on that very first delivery: a review of a later check of the same part answers for
 * that later delivery, and joining it to the earliest check would credit a verdict nobody gave it.
 * @param part - part id
 * @param slice - stored Slice record
 * @param fact - one Slice's facts
 * @returns `{ allRequiredPassed, issues, hardFixRoundCompleted }`
 */
function firstCandidateOfPart(part, slice, fact) {
  const checks = fact.checks.list.filter((entry) => entry.part === part && entry.n !== null)
  if (checks.length === 0) return { allRequiredPassed: null, issues: null, hardFixRoundCompleted: null }
  const first = checks.reduce((earliest, entry) => (entry.n < earliest.n ? entry : earliest))
  const allRequiredPassed = first.skipped ? null : first.passed
  const initial = fact.reviews.groups.find((group) => group.part === part && group.completed
    && !group.invalidated && !group.skipped)
  if (initial === undefined || initial.isRecheck === true) {
    return { allRequiredPassed, issues: null, hardFixRoundCompleted: null }
  }
  const bound = initial.check === null
    ? undefined
    : fact.checks.list.find((entry) => entry.n === initial.check)
  if (bound === undefined || bound.part === null || bound.part !== part) {
    return { allRequiredPassed, issues: null, hardFixRoundCompleted: null }
  }
  if (bound.n !== first.n) {
    return { allRequiredPassed, issues: null, hardFixRoundCompleted: null }
  }
  if (initial.commit !== null && bound.commit !== null && initial.commit !== bound.commit) {
    return { allRequiredPassed, issues: null, hardFixRoundCompleted: null }
  }
  return {
    allRequiredPassed,
    issues: issuesOfRound(slice, part, initial.round),
    // A check that names a fix delivery of this part and this review round proves the round was fixed.
    hardFixRoundCompleted: fact.checks.list.some((entry) => entry.fixDelivery !== null
      && entry.fixDelivery.part === part && entry.fixDelivery.round === initial.round)
  }
}

/**
 * Whether the first candidate of every required part of one Slice passed its checks and initial review.
 * @param slice - stored Slice record
 * @param fact - one Slice's facts
 * @returns true, false, or null when the verdict cannot be proved
 */
function firstPassOfSlice(slice, fact) {
  if (!fact.checks.present || fact.checks.completeness !== COMPLETENESS.complete) return null
  if (!fact.reviews.present || fact.reviews.completeness !== COMPLETENESS.complete) return null
  const parts = requiredPartsOf(slice, fact.sliceId)
  if (parts.length === 0) return null
  let unproved = false
  for (const part of parts) {
    const verdict = firstPassOfCandidate(firstCandidateOfPart(part, slice, fact))
    if (verdict === false) return false
    if (verdict === null) unproved = true
  }
  return unproved ? null : true
}

/**
 * The names of the tests one Slice's workspace configures; a configured test is a required result.
 * @param module - stored module record
 * @param slice - stored Slice record
 * @returns the configured test names
 */
function requiredTestNamesOf(module, slice) {
  const name = typeof slice?.workspace === 'string' ? slice.workspace : ''
  const workspace = name !== '' && isPlainObject(module?.workspaces?.[name]) ? module.workspaces[name] : null
  const names = new Set()
  for (const test of Array.isArray(workspace?.tests) ? workspace.tests : []) {
    if (!isPlainObject(test) || typeof test.name !== 'string') continue
    const trimmed = test.name.trim()
    if (trimmed !== '') names.add(trimmed)
  }
  return names
}

/**
 * Why a configured command was not run. Only a skip the user applied to the whole stage means the
 * required result really was dropped; a change that never touched the command's paths and a build that
 * did not pass kept the command from starting without anyone deciding to skip it.
 */
const APPLIED_STAGE_SKIP_SOURCE = 'stage'

/**
 * Whether a required result of one Slice was really skipped when that Slice ran.
 *
 * Only what this Slice's own record proves is used: the stages it applied a skip to and the configured
 * tests it recorded as skipped by that stage decision. A skip rule that is active now never rewrites an
 * older result, and a revoked rule never hides a skip that really happened. A command left out because
 * the change did not touch its paths, or because a prerequisite build failed, was not skipped: its Slice
 * keeps its place in the comparison instead of moving to the skipped column.
 * @param module - stored module record
 * @param slice - stored Slice record
 * @returns true when a required result is confirmed not to have been produced
 */
function skippedRequiredStageOf(module, slice) {
  for (const stage of COMPARISON_SKIPPED_STAGES) {
    if (hasSliceSkippedStage(slice, stage)) return true
  }
  const required = requiredTestNamesOf(module, slice)
  if (required.size === 0) return false
  for (const record of Array.isArray(slice?.verifications) ? slice.verifications : []) {
    if (!isPlainObject(record) || record.skipped !== true) continue
    if (record.skipSource !== APPLIED_STAGE_SKIP_SOURCE) continue
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name !== '' && required.has(name)) return true
  }
  return false
}

/**
 * The backlog entries that belong to one Slice, counted the same way the report counts them.
 * @param module - stored module record
 * @param slice - stored Slice record
 * @returns the count, or null when the module carries no backlog list
 */
function todosOfSlice(module, slice) {
  if (!Array.isArray(module?.backlog)) return null
  const ids = new Set([String(slice?.id ?? '')])
  for (const part of Array.isArray(slice?.parts) ? slice.parts : []) {
    if (typeof part?.id === 'string' && part.id !== '') ids.add(part.id)
  }
  let count = 0
  for (const item of module.backlog) {
    if (!isPlainObject(item)) continue
    if (item.auto !== true && item.unverified !== true) continue
    if (ids.has(String(item.part ?? ''))) count += 1
  }
  return count
}

/**
 * How complete the result of one Slice is for comparison: delivered with readable checks and reviews,
 * not delivered yet, skipped by rule, or ended without a delivered result.
 * @param module - stored module record
 * @param slice - stored Slice record
 * @param fact - one Slice's facts
 * @returns one of `COMPARISON_RESULTS`
 */
function resultOfSlice(module, slice, fact) {
  if (skippedRequiredStageOf(module, slice)) return COMPARISON_RESULTS.skipped
  const status = typeof slice?.status === 'string' ? slice.status : ''
  if (!DELIVERED_STATUSES.includes(status)) {
    return TERMINAL_STATUSES.includes(status) ? COMPARISON_RESULTS.missing : COMPARISON_RESULTS.unfinished
  }
  const complete = fact.checks.completeness === COMPLETENESS.complete
    && fact.reviews.present === true
    && fact.reviews.completeness === COMPLETENESS.complete
    && fact.time !== null && fact.time.wallMs !== null
    && fact.evidenceTruncated !== true
    && fact.guardChanged !== true
    && fact.stopped !== true
  return complete ? COMPARISON_RESULTS.complete : COMPARISON_RESULTS.missing
}

/**
 * Place one proved model call in a resource class by its real route.
 *
 * The identities come from the routes the user approved for the roles; a call is only classified when
 * exactly one class owns its `provider/model` pair. An unknown route, a missing part and a route the
 * user approved for two classes all stay unclassified: a class is never guessed from a role, a
 * configuration expectation or a model name.
 * @param provider - real provider of the call, when it was recorded
 * @param model - real model of the call, when it was recorded
 * @param resourceRoutes - `{ strong, lowCost }` sets of `provider\\0model` identities
 * @returns one of `COMPARISON_RESOURCE_CLASSES`
 */
function resourceClassOfRoute(provider, model, resourceRoutes) {
  if (typeof provider !== 'string' || provider === '') return COMPARISON_RESOURCE_CLASSES.unclassified
  if (typeof model !== 'string' || model === '') return COMPARISON_RESOURCE_CLASSES.unclassified
  const key = `${provider}\u0000${model}`
  const strong = resourceRoutes?.strong instanceof Set && resourceRoutes.strong.has(key)
  const lowCost = resourceRoutes?.lowCost instanceof Set && resourceRoutes.lowCost.has(key)
  if (strong && !lowCost) return COMPARISON_RESOURCE_CLASSES.strong
  if (lowCost && !strong) return COMPARISON_RESOURCE_CLASSES.lowCost
  return COMPARISON_RESOURCE_CLASSES.unclassified
}

/**
 * Turn host route observations of a Slice without live capture into observed model-call records.
 *
 * Each row is a real model call the trusted host recorded for an attempt, so its call count and role
 * are observed investment even when the capture sidecar never recorded the call. Its start is the
 * observation instant and its end is unknown, so the call stays untimed and the resource coverage
 * stays partial instead of inventing a duration, token count or price.
 * @param calls - valid built-in route calls from `liveOriginEvidenceOf`
 * @param sliceId - validated Slice id
 * @param resourceRoutes - `{ strong, lowCost }` sets of approved route identities
 * @returns execution records for the pure comparison
 */
function routeExecutionsOf(calls, sliceId, resourceRoutes) {
  const list = []
  if (!Array.isArray(calls)) return list
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]
    if (!isPlainObject(call)) continue
    const stage = typeof call.stage === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(call.stage)
      ? call.stage
      : ''
    if (stage === '') continue
    const role = typeof call.role === 'string' && call.role !== '' ? call.role : null
    const key = `route-${createHash('sha256').update([
      String(sliceId ?? ''), String(call.attemptId ?? ''), String(call.seq ?? ''),
      String(call.turn ?? ''), String(call.step ?? ''), String(call.observedAt ?? ''), String(index)
    ].join('\u0000')).digest('hex').slice(0, 32)}`
    list.push({
      key,
      source: EXECUTION_SOURCES.builtIn,
      stage,
      role,
      start: instantOf(call.observedAt),
      end: null,
      resourceClass: ROLE_WORKER_SET.has(role)
        ? resourceClassOfRoute(call.provider, call.model, resourceRoutes)
        : null,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      costUsd: null,
      costSource: null
    })
  }
  return list
}

/**
 * The executions of one Slice that a comparison may time and count.
 *
 * Captured evidence is read from the sidecar events; a legacy record only proves a command that really
 * ran, so a review dispatch is never timed by subtracting its receipt time. A captured command and the
 * embedded verification record of the same command are the same run: only the sidecar is counted.
 * @param fact - one Slice's facts
 * @param resourceRoutes - `{ strong, lowCost }` sets of `provider\\0model` identities the user approved
 * @returns execution records with epoch-millisecond ends
 */
function comparisonExecutionsOf(fact, resourceRoutes) {
  const list = []
  if (fact.captureState?.captured === true) {
    const events = Array.isArray(fact.partitionSlice?.events) ? fact.partitionSlice.events : []
    for (const event of events) {
      if (!isPlainObject(event) || event.conflict === true) continue
      const isExecution = event.kind === CAPTURE_EVENT_KINDS.execution
      const isLeadWork = event.kind === CAPTURE_EVENT_KINDS.leadWork
      if (!isExecution && !isLeadWork) continue
      const start = instantOf(event.startedAt)
      const end = instantOf(event.endedAt)
      const trusted = start !== null && end !== null && end >= start
      // Only a call the plugin really started, through the provider the user approved for that role, is
      // a model call with a resource class. A whole external run is one run, not one call, so it keeps
      // its measured numbers apart and is never put into a class.
      const modelCall = isExecution && event.source === EXECUTION_SOURCES.builtIn
        && ROLE_WORKER_SET.has(event.role)
      list.push({
        key: event.key,
        source: event.source,
        stage: event.stage,
        role: typeof event.role === 'string' ? event.role : null,
        start: trusted ? start : null,
        end: trusted ? end : null,
        resourceClass: modelCall ? resourceClassOfRoute(event.provider, event.model, resourceRoutes) : null,
        inputTokens: safeCount(event.inputTokens),
        outputTokens: safeCount(event.outputTokens),
        totalTokens: safeCount(event.totalTokens),
        costUsd: typeof event.costUsd === 'number' && Number.isFinite(event.costUsd) && event.costUsd >= 0
          ? event.costUsd
          : null,
        costSource: event.costSource === 'sdk-reported' ? 'sdk-reported' : null
      })
    }
    // A capture with no built-in call event recorded none, but persisted host route observations
    // still prove calls happened. Keep those observed calls visible as untimed calls; the coverage
    // flags already say the capture is incomplete, so no duration or token count is invented.
    if (fact.liveOrigin?.capturedBuiltinCalls === 0 && fact.liveOrigin?.routeCalls > 0) {
      list.push(...routeExecutionsOf(fact.liveOrigin.builtinCalls, fact.sliceId, resourceRoutes))
    }
    return list
  }
  const executed = fact.verifications.list.filter((entry) => (
    entry.command === true && !entry.skipped && !entry.reused && !entry.notStarted
    && entry.startedAt !== null && entry.durationMs !== null
  ))
  for (let index = 0; index < executed.length; index += 1) {
    const entry = executed[index]
    const start = instantOf(entry.startedAt)
    if (start === null) continue
    list.push({
      key: `legacy-${index}-${entry.startedAt}`,
      source: EXECUTION_SOURCES.command,
      stage: PHASE_STAGES.check,
      role: null,
      start,
      end: start + entry.durationMs,
      resourceClass: null
    })
  }
  // Without live capture the sidecar recorded no model call, but the trusted host may still have
  // persisted actual route observations for delivery attempts. Those calls are observed investment;
  // keep them in the list as untimed calls instead of reporting only the command work.
  list.push(...routeExecutionsOf(fact.liveOrigin?.builtinCalls, fact.sliceId, resourceRoutes))
  return list
}

/**
 * Whether the sidecar of one Slice really proves its model calls. A Slice with no capture file, a
 * truncated one or one with a recorded gap stays unknown rather than reporting zero calls.
 * @param fact - one Slice's facts
 * @returns true when the call evidence is available
 */
function resourcesKnownOf(fact) {
  return fact.captureState?.captured === true
    && fact.liveOrigin?.captureMissing !== true
    && fact.partitionAvailable === true
    && fact.partitionTruncated !== true
    && fact.partitionAnomalies !== true
    && isPlainObject(fact.partitionSlice)
    && fact.partitionSlice.hasGap !== true
}

/**
 * The comparison sample id of one Slice: module ownership, Slice id and generation.
 * @param moduleName - module directory name
 * @param sliceId - validated Slice id
 * @param generation - Slice generation
 * @returns the sample id
 */
function sampleIdOf(moduleName, sliceId, generation) {
  const readable = String(moduleName ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48) || 'module'
  return `${readable}-${sliceId}-g${generation}`
}

/**
 * Adapt one Slice's facts into a comparison sample. Everything it states was proved by the caller;
 * nothing is repaired, defaulted or estimated here.
 * @param options - `{ module, moduleName, fact, resourceRoutes }`
 * @returns the sample the pure comparison function reads
 */
function comparisonSampleOf({ module, moduleName, fact, resourceRoutes }) {
  const slice = fact.slice
  const marker = deliveryMarkerOf(slice)
  const risk = riskOfSlice(marker, slice)
  const result = resultOfSlice(module, slice, fact)
  const origin = sampleOriginOf(fact, slice)
  return {
    sampleId: sampleIdOf(moduleName, fact.sliceId, sliceGenerationOf(module, slice)),
    sliceId: fact.sliceId === '' ? null : fact.sliceId,
    ...origin,
    cohort: cohortOfSlice(marker),
    protocol: protocolOfSlice(marker, slice),
    keys: {
      scopeKey: scopeKeyOf(slice),
      risk: risk.value,
      workloadKey: workloadKeyOf(slice),
      acceptanceKey: acceptanceKeyOf(slice)
    },
    sources: {
      scope: 'slice-scope',
      risk: risk.source,
      workload: 'commands',
      acceptance: 'acceptance'
    },
    wall: fact.wallWindow === null ? null : { start: fact.wallWindow.start, end: fact.wallWindow.end },
    wait: fact.waitIntervals,
    idle: fact.idleIntervals,
    waitKnown: fact.waitKnown === true,
    idleKnown: fact.idleKnown === true,
    // Work time and its coverage travel together: a legacy record only measured the commands it
    // recorded, a captured one measured every execution, and both say how complete that list is.
    active: {
      intervals: fact.activeIntervals,
      basis: fact.time?.activeBasis ?? null,
      completeness: fact.time?.activeCompleteness ?? COMPLETENESS.missing
    },
    executions: comparisonExecutionsOf(fact, resourceRoutes),
    resourcesKnown: resourcesKnownOf(fact),
    quality: {
      result,
      // Only a Slice with a complete result has a first candidate worth a verdict; the rest stay
      // unconfirmed instead of reading like a failure.
      firstPass: result === COMPARISON_RESULTS.complete ? firstPassOfSlice(slice, fact) : null,
      fixCompletedRounds: safeCount(fact.reworkGroup?.fixCompletedRounds),
      todos: todosOfSlice(module, slice),
      // Nothing stored observes what happened after acceptance, so this stays unknown instead of being
      // written as a zero that would read like "no problem was found".
      postAcceptanceIssues: null
    }
  }
}

/**
 * Adapt the facts of one module into comparison samples.
 *
 * A Slice nobody ever started has no result and no interval, so it is not a sample: counting it would
 * put an empty row into every group and read like a measured zero. The Slice list still shows it.
 * @param options - `{ module, moduleName, facts, resourceRoutes }`
 * @returns the samples
 */
function comparisonSamplesOf({ module, moduleName, facts, resourceRoutes }) {
  return facts
    .filter((fact) => fact.hasMeaningfulEvidence === true)
    .map((fact) => comparisonSampleOf({ module, moduleName, fact, resourceRoutes }))
}

/**
 * Build the detail payload of one owned module.
 * @param options - `{ record, moduleName, source, moduleDirReal, budget, guard, dshHome, resourceRoutes }`;
 *   `resourceRoutes` names the model routes the user approved, used only to place a proved call
 * @returns `{Promise<{ module, summary, slices, comparison, originGaps, truncated, captureTruncated, rowsTruncated }>}`
 */
export async function buildModuleDetail({
  record,
  moduleName,
  source,
  moduleDirReal,
  budget,
  guard = null,
  dshHome = '',
  resourceRoutes = null
}) {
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
  let partitionResult = null
  if (typeof dshHome === 'string' && dshHome.trim() !== '' && typeof moduleDirReal === 'string' && moduleDirReal !== '') {
    const resolvedIdentity = await resolvePartitionIdentity({
      moduleDir: moduleDirReal,
      record,
      hostRoot: guard?.hostDir ?? ''
    })
    if (resolvedIdentity.ok) {
      partitionResult = await readPartitionFile({
        dshHome,
        partitionKey: resolvedIdentity.partitionKey,
        identity: resolvedIdentity.identity,
        budget
      })
    } else if (selected.some((slice) => captureStateOf(slice).captured)) {
      partitionResult = { ok: false, status: 'unreadable', doc: null }
    }
  }
  const partitionIndex = indexPartitionForSlices({
    record,
    selectedSlices: selected,
    partitionResult,
    budget
  })
  const captureTruncated = partitionIndex.truncated === true
  if (captureTruncated) truncated = true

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
      skipEvidence: guardChanged || diskStopped,
      partitionIndex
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
    for (const fact of facts) discardFactDiskEvidence(fact, budget)
  } else if (diskStopped) {
    truncated = true
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
  }
  // The comparison is built from the untrimmed facts: cutting the simplified tables later must not
  // shrink the sample set a reader uses to judge coverage. A Slice the request never selected is a
  // dropped sample, so the result cannot claim full coverage.
  const comparison = comparisonOf(comparisonSamplesOf({ module: record, moduleName, facts, resourceRoutes }))
  // Every sample carries the concrete gaps that keep it out of production. This is additive to the
  // fixed comparison schema; the page ignores it, while a reader can tell an ordinary observed route
  // from one missing whole-Slice proof, an attempt's route, or the capture's effective-investment list.
  const originGaps = facts
    .filter((fact) => fact.hasMeaningfulEvidence === true)
    .map((fact) => {
      const sampleId = sampleIdOf(moduleName, fact.sliceId, sliceGenerationOf(record, fact.slice))
      const origin = sampleOriginOf(fact, fact.slice)
      const live = fact.liveOrigin
      return {
        sampleId,
        origin: origin.origin,
        originEvidence: origin.originEvidence,
        missing: origin.origin === COMPARISON_ORIGINS.unknown ? [...(live?.missing ?? [])] : [],
        attempts: { total: live?.attemptCount ?? 0, covered: live?.coveredAttempts ?? 0 },
        routeCalls: live?.routeCalls ?? 0,
        captureMissing: live?.captureMissing === true
      }
    })
  if (damagedSlices || selected.length < sliceCandidate.length) comparison.truncated = true
  if (evidenceTruncated || guardChanged || diskStopped) {
    comparison.completeness = COMPLETENESS.partial
  }
  if (comparison.dropped > 0) budget.addWarning(WARNING_CODES.evidenceIncomplete)
  if (comparison.truncated) {
    comparison.completeness = COMPLETENESS.partial
    budget.noteLimit()
  }
  // The simplified tables share one response-wide row budget; the per-Slice cap is only the first
  // limit. A row that does not fit is dropped, the affected group is marked partial, and the response
  // says it was cut short.
  let rowBudget = LIMITS.responseRows
  let rowsTruncated = false
  const slices = []
  for (const fact of facts) {
    const payload = slicePayloadOf(fact)
    const fullChecks = fact.checks.list.length
    const fullReviews = fact.reviews.groups.length
    const fullPhases = fact.phaseTotal
    const wanted = payload.checks.entries.length
      + payload.rework.reviewEntries.length
      + payload.phaseEntries.length
    if (wanted > rowBudget) {
      const checkRows = payload.checks.entries.slice(0, Math.min(payload.checks.entries.length, rowBudget))
      const afterChecks = Math.max(0, rowBudget - checkRows.length)
      const reviewRows = payload.rework.reviewEntries.slice(0, Math.min(payload.rework.reviewEntries.length, afterChecks))
      const afterReviews = Math.max(0, afterChecks - reviewRows.length)
      const phaseRows = payload.phaseEntries.slice(0, Math.min(payload.phaseEntries.length, afterReviews))
      payload.checks.entries = checkRows
      payload.rework.reviewEntries = reviewRows
      payload.phaseEntries = phaseRows
      rowBudget -= checkRows.length + reviewRows.length + phaseRows.length
      rowsTruncated = true
    } else {
      rowBudget -= wanted
    }
    if (markRowsCut(payload.checks, payload.checks.entries.length, fullChecks)) rowsTruncated = true
    if (markRowsCut(payload.rework, payload.rework.reviewEntries.length, fullReviews)) rowsTruncated = true
    if (payload.phaseEntries.length < fullPhases) {
      rowsTruncated = true
      if (payload.time.activeCompleteness === COMPLETENESS.complete) {
        payload.time.activeCompleteness = COMPLETENESS.partial
      }
    }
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
    comparison,
    originGaps,
    truncated: truncated || budget.truncated,
    captureTruncated,
    rowsTruncated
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
