/**
 * Comparison of quality, effective work time and resource investment across samples.
 *
 * A sample is one Slice of one module, already adapted by the caller from evidence the caller proved:
 * the record it came from, the intervals a command really ran, the executions a model attempt really
 * produced. This module is pure: it reads no clock, no file and no host service, and it never writes a
 * record. It only merges intervals, counts what a sample stated, and says where a number is unknown.
 *
 * The rules that make the numbers comparable live here, once:
 *
 * - Precedence of time is work, then waiting for the user, then explicit idle; everything else inside
 *   the measured window is unknown. Overlapping work is a union, never a sum, so two activities that
 *   ran side by side do not inflate the calendar time. Work comes from the intervals the caller really
 *   measured, together with the basis they came from and how complete that list is.
 * - Resources are accumulated, not unioned: two model calls that ran side by side are two calls and
 *   two run times. Calls, run time, tokens and cost are accumulated per class, and a call whose route
 *   nobody could prove stays `unclassified` instead of being guessed from a role or a model name.
 * - A lower bound stays the observed number and is marked partial: an incomplete call list, or a call
 *   that stated no usage, proves only that much. A number nobody observed stays `null`, never a zero,
 *   and a real zero needs a complete list to say so.
 * - A first-pass verdict needs a first candidate that is actually bound to the required checks and
 *   review. A Slice with no such record, with a skipped required stage, or whose fix reason cannot be
 *   confirmed does not enter the denominator; it is reported as unconfirmed instead.
 *
 * Protocol versions stay apart. A group is labelled with the protocol its samples were produced under,
 * and no difference is computed across protocols here: a legacy baseline is an observation to compare
 * against later, not a number to mix into another protocol's result.
 */

import { COMPLETENESS, EXECUTION_SOURCES, LIMITS } from './contract.js'
import {
  intersectIntervals, subtractIntervals, totalIntervals, unionIntervals
} from './intervals.js'

/** Version of the comparison object; the browser checks it before reading anything. */
export const COMPARISON_SCHEMA_VERSION = 1

/** Which delivery cohort a sample was produced under. `unknown` is kept apart from both. */
export const COMPARISON_COHORTS = Object.freeze({
  legacy: 'legacy',
  teamV2: 'team-v2',
  unknown: 'unknown'
})

/** Which protocol version a sample was produced under; a label, never a mixing key. */
export const COMPARISON_PROTOCOLS = Object.freeze({
  reviewFlow2: 'review-flow-2',
  legacy: 'legacy',
  teamV2: 'team-v2',
  unknown: 'unknown'
})

/** How complete the result of one sample is. */
export const COMPARISON_RESULTS = Object.freeze({
  complete: 'complete',
  unfinished: 'unfinished',
  skipped: 'skipped',
  missing: 'missing'
})

/** Which resource a call belongs to. A call with no proved route stays unclassified. */
export const COMPARISON_RESOURCE_CLASSES = Object.freeze({
  strong: 'strong',
  lowCost: 'low-cost',
  unclassified: 'unclassified'
})

const RESOURCE_CLASS_LIST = Object.freeze([
  COMPARISON_RESOURCE_CLASSES.strong,
  COMPARISON_RESOURCE_CLASSES.lowCost,
  COMPARISON_RESOURCE_CLASSES.unclassified
])
const RESULT_SET = new Set(Object.values(COMPARISON_RESULTS))
const COHORT_SET = new Set(Object.values(COMPARISON_COHORTS))
const PROTOCOL_SET = new Set(Object.values(COMPARISON_PROTOCOLS))
const RESOURCE_CLASS_SET = new Set(RESOURCE_CLASS_LIST)

/** The four keys a comparison group is formed by. */
const KEY_FIELDS = Object.freeze(['scopeKey', 'risk', 'workloadKey', 'acceptanceKey'])

/** Where each key value came from, in the order of `KEY_FIELDS`. */
const KEY_SOURCE_FIELDS = Object.freeze(['scope', 'risk', 'workload', 'acceptance'])

/** Bound of one opaque key or source label; both are short tokens, never a path. */
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
/** Bound of one execution event key, the same identity the capture store accepts and writes. */
const EXECUTION_KEY_PATTERN = /^[A-Za-z0-9:._-]{1,192}$/
const SAMPLE_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,160}$/
const SLICE_ID_PATTERN = /^S\d{2}(?:-[a-z]|-SE|-SP)?$/
const LABEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** Sources that record one whole external run; a run is one run, never a count of model calls. */
const EXTERNAL_SOURCES = new Set([EXECUTION_SOURCES.externalClaude, EXECUTION_SOURCES.externalAntigravity])

/** The three usage buckets a proved execution may state. */
const TOKEN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'totalTokens'])

/**
 * One number with its coverage: the value, how many samples stated it, how many could have.
 * @param value - aggregated value, or null when nothing could be aggregated
 * @param known - samples that stated the number
 * @param eligible - samples that could have stated it
 * @returns the coverage object
 */
function covered(value, known, eligible) {
  return { value, known, eligible }
}

/**
 * Add a nullable number over a list, keeping its coverage.
 * @param values - per-sample values, null when unknown
 * @returns the coverage object
 */
function sumCovered(values) {
  let sum = null
  let known = 0
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    known += 1
    sum = (sum ?? 0) + value
  }
  return covered(sum, known, values.length)
}

/**
 * Merge the intervals of the samples that stated them, keeping coverage.
 * @param lists - per-sample interval lists, null when the sample did not state them
 * @returns `{ intervals, known }` where `known` counts the samples that stated a list
 */
function unionCovered(lists) {
  const intervals = []
  let known = 0
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    known += 1
    for (const interval of list) intervals.push(interval)
  }
  return { intervals: unionIntervals(intervals), known }
}

/**
 * A non-negative safe integer, or null.
 * @param value - candidate
 * @returns the count, or null
 */
function countOf(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * One short token that may reach the browser, or null.
 * @param value - candidate
 * @param pattern - allowed shape
 * @returns the token, or null
 */
function tokenOf(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : null
}

/**
 * One interval with two finite ends, or null. A zero-length interval is kept: a command that really
 * ran and took no measurable time is a measured zero, and its call still counts.
 * @param start - start instant in epoch milliseconds
 * @param end - end instant in epoch milliseconds
 * @returns normalized interval, or null
 */
function intervalOf(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null
  return { start, end }
}

/**
 * Intervals of one stored candidate list; malformed entries are dropped by the interval helpers.
 * @param list - candidate interval list
 * @returns the normalized intervals
 */
function intervalListOf(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const interval = intervalOf(item.start, item.end)
    if (interval !== null) out.push(interval)
  }
  return out
}

/**
 * The work evidence of one sample: the intervals that really ran, where that list came from, and how
 * complete it is. A sample that states no usable evidence stays unknown instead of reading as no work.
 * @param raw - candidate evidence
 * @returns `{ intervals, basis, completeness }`, or null
 */
function activeEvidenceOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const completeness = Object.values(COMPLETENESS).includes(raw.completeness) ? raw.completeness : null
  if (completeness === null) return null
  return {
    intervals: intervalListOf(raw.intervals),
    basis: tokenOf(raw.basis, LABEL_PATTERN),
    completeness
  }
}

/**
 * One execution record the caller proved, reduced to what this module aggregates.
 * @param raw - candidate execution
 * @returns the normalized execution, or null when it carries no usable identity
 */
function executionOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const key = tokenOf(raw.key, EXECUTION_KEY_PATTERN)
  const source = tokenOf(raw.source, LABEL_PATTERN)
  const stage = tokenOf(raw.stage, LABEL_PATTERN)
  if (key === null || source === null || stage === null) return null
  return {
    key,
    source,
    stage,
    interval: intervalOf(raw.start, raw.end),
    resourceClass: RESOURCE_CLASS_SET.has(raw.resourceClass) ? raw.resourceClass : null,
    inputTokens: countOf(raw.inputTokens),
    outputTokens: countOf(raw.outputTokens),
    totalTokens: countOf(raw.totalTokens),
    costUsd: typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd) && raw.costUsd >= 0
      ? raw.costUsd
      : null,
    costSource: tokenOf(raw.costSource, LABEL_PATTERN)
  }
}

/**
 * One sample, reduced to the fields this module aggregates.
 * @param raw - candidate sample
 * @returns `{ sample }` or `{ dropped }` with the reason the sample was dropped
 */
function sampleOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { dropped: 'shape' }
  const sampleId = tokenOf(raw.sampleId, SAMPLE_ID_PATTERN)
  if (sampleId === null) return { dropped: 'sample-id' }
  if (!COHORT_SET.has(raw.cohort)) return { dropped: 'cohort' }
  if (!PROTOCOL_SET.has(raw.protocol)) return { dropped: 'protocol' }
  const quality = raw.quality !== null && typeof raw.quality === 'object' ? raw.quality : null
  if (quality === null || !RESULT_SET.has(quality.result)) return { dropped: 'quality' }
  const keys = {}
  for (const field of KEY_FIELDS) keys[field] = tokenOf(raw.keys?.[field], KEY_PATTERN)
  const sources = {}
  for (const field of KEY_SOURCE_FIELDS) sources[field] = tokenOf(raw.sources?.[field], LABEL_PATTERN)
  const executions = []
  const seen = new Set()
  for (const candidate of Array.isArray(raw.executions) ? raw.executions : []) {
    const execution = executionOf(candidate)
    if (execution === null || seen.has(execution.key)) continue
    seen.add(execution.key)
    executions.push(execution)
  }
  return {
    sample: {
      sampleId,
      sliceId: tokenOf(raw.sliceId, SLICE_ID_PATTERN),
      cohort: raw.cohort,
      protocol: raw.protocol,
      keys,
      sources,
      wall: intervalOf(raw.wall?.start, raw.wall?.end),
      wait: intervalListOf(raw.wait),
      idle: intervalListOf(raw.idle),
      waitKnown: raw.waitKnown === true,
      idleKnown: raw.idleKnown === true,
      active: activeEvidenceOf(raw.active),
      executions,
      resourcesKnown: raw.resourcesKnown === true,
      quality: {
        result: quality.result,
        firstPass: quality.firstPass === true ? true : (quality.firstPass === false ? false : null),
        fixCompletedRounds: countOf(quality.fixCompletedRounds),
        todos: countOf(quality.todos),
        postAcceptanceIssues: countOf(quality.postAcceptanceIssues)
      }
    }
  }
}

/**
 * Clip intervals to one measured window, or keep them when nothing proves the window.
 * @param intervals - intervals to clip
 * @param wall - measured window, or null
 * @returns the clipped intervals
 */
function within(intervals, wall) {
  if (wall === null) return unionIntervals(intervals)
  return intersectIntervals(intervals, wall)
}

/**
 * The time of one sample after precedence: work, then wait, then idle.
 *
 * Work is clipped to the measured window because a command that began before it is not a fact about
 * that window; a recorded wait is kept whole (it may lie outside the window), as the module summary
 * also reports it, and only the part inside the window counts toward the uncovered remainder. The
 * completeness of the work list travels with the number: a partial list proves a lower bound only.
 * @param sample - normalized sample
 * @returns the sample time, with interval lists, nullable milliseconds and the work coverage
 */
function sampleTimeOf(sample) {
  const activeAll = sample.active === null ? [] : unionIntervals(sample.active.intervals)
  const active = within(activeAll, sample.wall)
  const wait = sample.waitKnown ? subtractIntervals(sample.wait, activeAll) : []
  const idle = sample.idleKnown
    ? subtractIntervals(sample.idle, unionIntervals([...activeAll, ...wait]))
    : []
  const evidence = unionIntervals([...activeAll, ...wait, ...idle])
  const completeness = sample.active === null ? COMPLETENESS.missing : sample.active.completeness
  const hasEvidence = completeness === COMPLETENESS.complete
    || activeAll.length > 0 || sample.waitKnown || sample.idleKnown
  const unknownMs = sample.wall === null || !hasEvidence
    ? null
    : (sample.wall.end - sample.wall.start) - totalIntervals(intersectIntervals(evidence, sample.wall))
  return {
    wallMs: sample.wall === null ? null : sample.wall.end - sample.wall.start,
    active,
    wait,
    idle,
    activeMs: completeness === COMPLETENESS.missing ? null : totalIntervals(active),
    activeCompleteness: completeness,
    activeBasis: sample.active === null ? null : sample.active.basis,
    waitMs: sample.waitKnown ? totalIntervals(wait) : null,
    idleMs: sample.idleKnown ? totalIntervals(idle) : null,
    unknownMs
  }
}

/**
 * The real review executions of one sample, split into first review and recheck.
 * @param sample - normalized sample
 * @returns `{ review, recheck }` interval lists
 */
function reviewIntervalsOf(sample) {
  const review = []
  const recheck = []
  for (const execution of sample.executions) {
    if (execution.interval === null) continue
    if (execution.stage === 'review') review.push(execution.interval)
    else if (execution.stage === 'recheck') recheck.push(execution.interval)
  }
  return { review: unionIntervals(review), recheck: unionIntervals(recheck) }
}

/**
 * Accumulate the executions of several samples that one selector picks, keeping the coverage of every
 * number it reports.
 *
 * A call is a real call even when its start or end was not proved, so it still counts; only its run
 * time is then unknown, and it is reported as an untimed call instead of being timed from a guess. A
 * sample whose execution list is complete states its totals; an incomplete list proves a lower bound,
 * so the observed numbers are kept and the metric is marked partial rather than dropped or read as the
 * whole. A complete list with no selected execution proves the counts and the run time are really
 * zero. Each number keeps its own coverage: the three token buckets and the cost are counted per field,
 * so a run that stated the input tokens but no price completes the input subtotal and leaves the cost a
 * lower bound only. Cost is summed only when every proved cost has the same source, because two
 * different sources are not the same currency or the same meaning.
 * @param samples - normalized samples of one group
 * @param select - picks the executions this total accumulates
 * @param costOf - whether one call's price belongs in this total at all
 * @returns the totals with their coverage
 */
function executionTotalsOf(samples, select, costOf) {
  const eligible = samples.length
  let count = null
  let countKnown = 0
  let runMs = null
  let runKnown = 0
  const tokens = {}
  for (const field of TOKEN_FIELDS) tokens[field] = { value: null, known: 0 }
  let untimedCalls = 0
  let costUsd = null
  let costKnown = 0
  let costSource = null
  let costMixed = false
  let partialCalls = false
  for (const sample of samples) {
    const complete = sample.resourcesKnown === true
    if (!complete) partialCalls = true
    const calls = sample.executions.filter(select)
    if (complete || calls.length > 0) {
      count = (count ?? 0) + calls.length
      if (complete) countKnown += 1
    }
    let run = null
    let allTimed = true
    // One bucket that a call left out does not take the other buckets of the same sample out of the
    // complete count, and a price nobody stated keeps only the cost out of it.
    const stated = {}
    for (const field of TOKEN_FIELDS) stated[field] = true
    let costEligible = false
    let costComplete = true
    for (const call of calls) {
      if (call.interval === null) {
        allTimed = false
        untimedCalls += 1
      } else {
        run = (run ?? 0) + (call.interval.end - call.interval.start)
      }
      for (const field of TOKEN_FIELDS) {
        const value = call[field]
        if (value === null) {
          stated[field] = false
          continue
        }
        tokens[field].value = (tokens[field].value ?? 0) + value
      }
      if (!costOf(call)) continue
      costEligible = true
      if (call.costUsd === null || call.costSource === null) {
        costComplete = false
        continue
      }
      if (costSource !== null && costSource !== call.costSource) costMixed = true
      else costSource = call.costSource
      costUsd = (costUsd ?? 0) + call.costUsd
    }
    if (run !== null) {
      runMs = (runMs ?? 0) + run
      if (complete && allTimed) runKnown += 1
    } else if (complete && calls.length === 0) {
      runMs = runMs ?? 0
      runKnown += 1
    }
    if (complete && calls.length === 0) {
      for (const field of TOKEN_FIELDS) {
        tokens[field].value = tokens[field].value ?? 0
        tokens[field].known += 1
      }
    } else if (complete) {
      for (const field of TOKEN_FIELDS) {
        if (stated[field]) tokens[field].known += 1
      }
    }
    if (complete && costEligible && costComplete) costKnown += 1
  }
  // A count of zero only says something when a complete list measured it; otherwise it is unknown.
  const countedCalls = (count ?? 0) === 0 && countKnown === 0 ? null : count
  const countedRun = (runMs ?? 0) === 0 && runKnown === 0 ? null : runMs
  // An observed number that not every eligible sample stated is a lower bound, never a total.
  const partialTokens = TOKEN_FIELDS.some((field) => tokens[field].value !== null
    && tokens[field].known < eligible)
  return {
    count: covered(countedCalls, countKnown, eligible),
    runMs: covered(countedRun, runKnown, eligible),
    inputTokens: covered(tokens.inputTokens.value, tokens.inputTokens.known, eligible),
    outputTokens: covered(tokens.outputTokens.value, tokens.outputTokens.known, eligible),
    totalTokens: covered(tokens.totalTokens.value, tokens.totalTokens.known, eligible),
    costUsd: costMixed
      ? covered(null, 0, eligible)
      : covered(costUsd, costKnown, eligible),
    costSource: costMixed ? null : costSource,
    costMixed,
    untimedCalls,
    partialCalls,
    partialTokens,
    partialCost: costMixed !== true && costUsd !== null && costKnown < eligible
  }
}

/**
 * The quality part of one group: first pass over the slices with a complete result and a proved first
 * candidate, plus the three reasons a Slice is not in that denominator.
 * @param samples - normalized samples of one group
 * @returns the quality object
 */
function qualityOf(samples) {
  let firstPassCount = 0
  let completeCount = 0
  let unconfirmed = 0
  let unfinished = 0
  let skipped = 0
  let missing = 0
  for (const sample of samples) {
    const quality = sample.quality
    if (quality.result === COMPARISON_RESULTS.unfinished) {
      unfinished += 1
      continue
    }
    if (quality.result === COMPARISON_RESULTS.skipped) {
      skipped += 1
      continue
    }
    if (quality.result === COMPARISON_RESULTS.missing) {
      missing += 1
      continue
    }
    // Only a complete result with a proved first candidate is a denominator member; the rest are
    // reported separately, never silently turned into a failure.
    if (quality.firstPass === null) {
      unconfirmed += 1
      continue
    }
    completeCount += 1
    if (quality.firstPass === true) firstPassCount += 1
  }
  return {
    firstPassCount,
    completeCount,
    firstPassRate: completeCount === 0 ? null : firstPassCount / completeCount,
    unconfirmed,
    unfinished,
    skipped,
    missing,
    fixCompletedRounds: sumCovered(samples.map((sample) => sample.quality.fixCompletedRounds)),
    todos: sumCovered(samples.map((sample) => sample.quality.todos)),
    postAcceptanceIssues: sumCovered(samples.map((sample) => sample.quality.postAcceptanceIssues))
  }
}

/**
 * The time part of one group: work and waits as unions, elapsed window and uncovered as sums.
 * @param samples - normalized samples of one group
 * @param times - per-sample time values, in sample order
 * @returns the time object
 */
function timeOf(samples, times) {
  const active = unionCovered(times.map((time) => (time.activeMs === null ? null : time.active)))
  const wait = unionCovered(times.map((time) => (time.waitMs === null ? null : time.wait)))
  const idle = unionCovered(times.map((time) => (time.idleMs === null ? null : time.idle)))
  // A review execution list that is only partly known still proves the runs it lists; the group says
  // so instead of hiding an observed run or presenting the observed time as the whole.
  let reviewPartial = false
  const reviewLists = times.map((time) => {
    if (time.reviewKnown) return time.review
    if (time.review.length === 0) return null
    reviewPartial = true
    return time.review
  })
  const recheckLists = times.map((time) => {
    if (time.reviewKnown) return time.recheck
    if (time.recheck.length === 0) return null
    reviewPartial = true
    return time.recheck
  })
  const review = unionCovered(reviewLists)
  const recheck = unionCovered(recheckLists)
  const eligible = samples.length
  const basisValues = times.map((time) => time.activeBasis).filter((basis) => basis !== null)
  const activeBasis = basisValues.length > 0 && basisValues.every((basis) => basis === basisValues[0])
    ? basisValues[0]
    : null
  const completenessValues = times.map((time) => time.activeCompleteness)
  const activeCompleteness = completenessValues.every((value) => value === COMPLETENESS.complete)
    ? COMPLETENESS.complete
    : (completenessValues.every((value) => value === COMPLETENESS.missing)
      ? COMPLETENESS.missing
      : COMPLETENESS.partial)
  const reviewMs = review.known === 0 && review.intervals.length === 0 ? null : totalIntervals(review.intervals)
  const recheckMs = recheck.known === 0 && recheck.intervals.length === 0 ? null : totalIntervals(recheck.intervals)
  return {
    wallMs: sumCovered(times.map((time) => time.wallMs)),
    activeMs: covered(active.known === 0 ? null : totalIntervals(active.intervals), active.known, eligible),
    activeBasis,
    activeCompleteness,
    partialActive: activeCompleteness === COMPLETENESS.partial,
    waitUserMs: covered(wait.known === 0 ? null : totalIntervals(wait.intervals), wait.known, eligible),
    idleMs: covered(idle.known === 0 ? null : totalIntervals(idle.intervals), idle.known, eligible),
    unknownMs: sumCovered(times.map((time) => time.unknownMs)),
    firstReviewMs: covered(reviewMs, review.known, eligible),
    recheckMs: covered(recheckMs, recheck.known, eligible),
    partialReview: reviewPartial
  }
}

/**
 * One key value shared by every sample of a group, or null when a sample does not state it.
 * @param samples - normalized samples
 * @param reader - reads one field from a sample
 * @param fields - field names
 * @returns the shared value per field
 */
function sharedValuesOf(samples, reader, fields) {
  const values = {}
  for (const field of fields) {
    const stated = samples.map((sample) => {
      const value = reader(sample)?.[field]
      return value === undefined ? null : value
    })
    values[field] = stated[0] !== null && stated.every((value) => value === stated[0]) ? stated[0] : null
  }
  return values
}

/**
 * One group formed by the cohort, the protocol label and the four comparison keys.
 * @param samples - normalized samples of the group
 * @returns the group object
 */
function groupOf(samples) {
  const keys = sharedValuesOf(samples, (sample) => sample.keys, KEY_FIELDS)
  const times = samples.map((sample) => {
    const time = sampleTimeOf(sample)
    const review = reviewIntervalsOf(sample)
    return { ...time, ...review, reviewKnown: sample.resourcesKnown }
  })
  const resources = {}
  for (const resourceClass of RESOURCE_CLASS_LIST) {
    // A whole external run's reported amount is a separate line, never split into a per-call cost.
    const totals = executionTotalsOf(
      samples,
      (execution) => execution.resourceClass === resourceClass,
      (execution) => execution.costSource !== 'sdk-reported'
    )
    resources[resourceClass] = {
      calls: totals.count,
      runMs: totals.runMs,
      untimedCalls: totals.untimedCalls,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      totalTokens: totals.totalTokens,
      costUsd: totals.costUsd,
      costSource: totals.costSource,
      costMixed: totals.costMixed,
      partialCalls: totals.partialCalls,
      partialTokens: totals.partialTokens,
      partialCost: totals.partialCost
    }
  }
  resources.coverage = {
    known: samples.filter((sample) => sample.resourcesKnown).length,
    eligible: samples.length
  }
  // One whole external run is one run, never a count of model calls, and its numbers stay apart from
  // any per-call amount.
  const external = executionTotalsOf(samples, (execution) => EXTERNAL_SOURCES.has(execution.source), () => true)
  resources.external = {
    runs: external.count,
    runMs: external.runMs,
    untimedCalls: external.untimedCalls,
    inputTokens: external.inputTokens,
    outputTokens: external.outputTokens,
    totalTokens: external.totalTokens,
    costUsd: external.costUsd,
    costSource: external.costSource,
    costMixed: external.costMixed,
    partialCalls: external.partialCalls,
    partialTokens: external.partialTokens,
    partialCost: external.partialCost
  }
  // A command is not a model call: the adapter proves no route for it, so it carries no resource class
  // and must never be counted as an unclassified call to make that bucket look bigger. Its runs are
  // accumulated here, apart from every class and from any external run, under the same deduplication,
  // lower-bound and coverage rules. A command carries no usage and no price, so this bucket states
  // neither: an unknown number stays null instead of reading as a zero.
  const command = executionTotalsOf(
    samples,
    (execution) => execution.resourceClass === null && execution.source === EXECUTION_SOURCES.command,
    () => false
  )
  resources.command = {
    calls: command.count,
    runMs: command.runMs,
    untimedCalls: command.untimedCalls,
    partialCalls: command.partialCalls
  }
  return {
    cohort: samples[0].cohort,
    protocol: samples[0].protocol,
    keys,
    keySources: sharedValuesOf(samples, (sample) => sample.sources, KEY_SOURCE_FIELDS),
    // A group whose four keys are not all stated is an observation, not a comparison: a difference
    // must never be built on keys nobody recorded. An unknown cohort is never comparable at all.
    comparable: samples[0].cohort !== COMPARISON_COHORTS.unknown
      && KEY_FIELDS.every((field) => keys[field] !== null),
    sampleCount: samples.length,
    samples: samples.map((sample, index) => ({
      sampleId: sample.sampleId,
      sliceId: sample.sliceId,
      result: sample.quality.result,
      firstPass: sample.quality.firstPass,
      wallMs: times[index].wallMs,
      activeMs: times[index].activeMs
    })),
    quality: qualityOf(samples),
    time: timeOf(samples, times),
    resources
  }
}

/**
 * Drop the samples that cannot be aggregated and keep the first `limit` of the rest.
 * @param samples - raw samples
 * @returns `{ samples, dropped, truncated }`
 */
function normalizeSamples(samples) {
  const list = Array.isArray(samples) ? samples : []
  const kept = []
  let dropped = 0
  for (const raw of list) {
    const result = sampleOf(raw)
    if (result.sample === undefined) {
      dropped += 1
      continue
    }
    kept.push(result.sample)
  }
  const truncated = kept.length > LIMITS.slices
  return {
    samples: truncated ? kept.slice(0, LIMITS.slices) : kept,
    dropped,
    truncated
  }
}

/**
 * Compare a group label so the output order is stable.
 * @param left - left group
 * @param right - right group
 * @returns sort order
 */
function compareGroups(left, right) {
  return left.cohort.localeCompare(right.cohort)
    || left.protocol.localeCompare(right.protocol)
    || KEY_FIELDS.map((field) => String(left.keys[field] ?? '')).join('\u0000')
      .localeCompare(KEY_FIELDS.map((field) => String(right.keys[field] ?? '')).join('\u0000'))
}

/**
 * Build the comparison of a set of samples.
 *
 * Samples are grouped by cohort, protocol label and the four comparison keys, so two protocols never
 * share a group and a later cohort cannot be mixed into a legacy number. Every aggregate carries its
 * coverage: the value, how many samples stated it, and how many could have. A value nobody stated is
 * `null`, never `0`, and no difference across groups is computed here.
 * @param samples - samples adapted from proved evidence
 * @returns the comparison object
 */
export function comparisonOf(samples) {
  const normalized = normalizeSamples(samples)
  const groups = new Map()
  for (const sample of normalized.samples) {
    const key = [sample.cohort, sample.protocol, ...KEY_FIELDS.map((field) => sample.keys[field] ?? '-')].join('|')
    const bucket = groups.get(key) ?? []
    bucket.push(sample)
    groups.set(key, bucket)
  }
  const list = []
  for (const bucket of groups.values()) list.push(groupOf(bucket))
  list.sort(compareGroups)
  return {
    schemaVersion: COMPARISON_SCHEMA_VERSION,
    groups: list,
    sampleCount: normalized.samples.length,
    dropped: normalized.dropped,
    truncated: normalized.truncated,
    completeness: normalized.dropped > 0 || normalized.truncated
      ? COMPLETENESS.partial
      : COMPLETENESS.complete
  }
}
