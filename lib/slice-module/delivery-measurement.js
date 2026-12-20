/**
 * Paired performance measurement core.
 *
 * Pure ESM with no dependencies. The module reads no files, no environment and
 * no network: every byte it judges is injected by the caller, which owns path
 * resolution, archive reads and the on-the-spot re-verification of originals.
 *
 * It answers one question: given the frozen rule bytes, the registered pair
 * record and the verified original bytes of every run, does the pair meet the
 * frozen performance gate?
 *
 * - `pass`    the evidence is complete and comparable and no frozen limit is exceeded
 * - `hard`    a frozen limit is exceeded; evidence problems never override it
 * - `missing` wrong version, absent measurement or not comparable: pending evidence
 *
 * No threshold, sample count or rank is built in. They all come from the
 * injected frozen rule, and every comparison runs on exact integers.
 *
 * Finding codes are stable; `detail` is a diagnostic string in English and the
 * integrating caller maps codes to its own user-facing text.
 */
import { createHash } from 'node:crypto'

export const MEASUREMENT_SCHEMA = 1

/** Run states the core accepts unless the archive layer names its own vocabulary. */
export const ACCEPTED_RUN_STATES = Object.freeze(['recorded'])

const SIDES = Object.freeze(['baseline', 'candidate'])
const REQUIRED_ORIGINAL_ROLES = Object.freeze(['frame-table', 'measurement-meta', 'log'])
const HEX64 = /^[0-9a-f]{64}$/
const HAS_ZONE = /(Z|[+-]\d{2}:\d{2})$/
const DIGITS = /^[0-9]+$/
const NEGATIVE_DIGITS = /^-[0-9]+$/
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

function intOrNull(value) {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

function isBytes(value) {
  return value instanceof Uint8Array
}

function digestOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function problem(severity, code, detail, data) {
  const item = { severity, code, detail }
  if (data !== undefined) item.data = data
  return item
}

function bigCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/** An exact fraction in a shape that survives JSON. */
function fractionText(value) {
  return { num: value.num.toString(), den: value.den.toString() }
}

/** A canonical key for deep equality of JSON values. */
function stableKey(value) {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function readPath(source, path) {
  let current = source
  for (const part of String(path).split('.')) {
    if (!isPlainObject(current) && !Array.isArray(current)) return undefined
    current = current[part]
  }
  return current
}

function isEmptyValue(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

function normalizePath(value) {
  return textOf(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function isUnder(path, root) {
  const target = normalizePath(path)
  const base = normalizePath(root)
  if (target === '' || base === '') return false
  return target === base || target.startsWith(`${base}/`)
}

function decodeJson(bytes, findings, code, detail) {
  let text = null
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    findings.push(problem('missing', code, detail))
    return null
  }
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    findings.push(problem('missing', code, detail))
    return null
  }
  if (!isPlainObject(parsed)) {
    findings.push(problem('missing', code, detail))
    return null
  }
  return parsed
}

function rationalOfPercent(value, problems) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return { num: BigInt(value), den: 1n }
  }
  if (isPlainObject(value)) {
    const numerator = intOrNull(value.numerator)
    const denominator = intOrNull(value.denominator)
    if (numerator !== null && denominator !== null && numerator >= 0 && denominator >= 1) {
      return { num: BigInt(numerator), den: BigInt(denominator) }
    }
  }
  problems.push(problem('missing', 'rule-invalid', 'limits.maxIncreasePct is not a non-negative integer or an exact fraction'))
  return null
}

function normalizeRule(raw, problems) {
  const invalid = (detail) => problems.push(problem('missing', 'rule-invalid', detail))
  const unsupported = (detail) => problems.push(problem('missing', 'rule-unsupported', detail))
  if (!isPlainObject(raw)) {
    invalid('the frozen rule is not an object')
    return null
  }

  const ruleId = textOf(raw.ruleId)
  if (ruleId === '') invalid('ruleId is absent')
  const ruleVersion = textOf(raw.ruleVersion)
  if (ruleVersion === '') invalid('ruleVersion is absent')

  const metric = isPlainObject(raw.metric) ? raw.metric : null
  const metricColumn = metric === null ? '' : textOf(metric.column)
  if (metricColumn === '') invalid('metric.column is absent')
  if (metric !== null && metric.unit !== 'microsecond') unsupported('metric.unit is not microsecond')
  if (metric !== null && metric.kind !== 'integer') unsupported('metric.kind is not integer')

  const sampling = isPlainObject(raw.sampling) ? raw.sampling : null
  const warmupFrames = sampling === null ? null : intOrNull(sampling.warmupFrames)
  const collectFrames = sampling === null ? null : intOrNull(sampling.collectFrames)
  const runsPerSide = sampling === null ? null : intOrNull(sampling.runsPerSide)
  if (warmupFrames === null || warmupFrames < 0) invalid('sampling.warmupFrames is not a non-negative integer')
  if (collectFrames === null || collectFrames < 1) invalid('sampling.collectFrames is not a positive integer')
  if (runsPerSide === null || runsPerSide < 1) invalid('sampling.runsPerSide is not a positive integer')
  if (sampling !== null && sampling.order !== 'alternating') unsupported('sampling.order is not alternating')

  const numbering = sampling !== null && isPlainObject(sampling.frameNumbering) ? sampling.frameNumbering : null
  const first = numbering === null ? null : intOrNull(numbering.first)
  const last = numbering === null ? null : intOrNull(numbering.last)
  if (first === null || first < 1) invalid('sampling.frameNumbering.first is not a positive integer')
  if (last === null || last < 1) invalid('sampling.frameNumbering.last is not a positive integer')
  if (
    first !== null && last !== null && warmupFrames !== null && collectFrames !== null
    && last !== first + warmupFrames + collectFrames - 1
  ) {
    invalid('sampling.frameNumbering does not cover the warm-up plus the collect frames')
  }

  const frameColumn = textOf(sampling?.frameColumn ?? metric?.frameColumn) || 'frame'

  const statistic = isPlainObject(raw.statistic) ? raw.statistic : null
  if (statistic !== null && statistic.perRun !== 'nearest-rank-p95') unsupported('statistic.perRun is not nearest-rank-p95')
  if (statistic !== null && statistic.acrossRuns !== 'median') unsupported('statistic.acrossRuns is not median')
  const rank = statistic === null ? null : intOrNull(statistic.rank)
  if (rank === null || rank < 1 || (collectFrames !== null && rank > collectFrames)) {
    invalid('statistic.rank is not an integer inside the collect window')
  }
  if (statistic !== null && statistic.percentile !== undefined) {
    const percentile = intOrNull(statistic.percentile)
    if (percentile === null || percentile < 1 || percentile > 100) {
      unsupported('statistic.percentile is not an integer percentage')
    } else if (rank !== null && collectFrames !== null) {
      const expected = (BigInt(percentile) * BigInt(collectFrames) + 99n) / 100n
      if (BigInt(rank) !== expected) invalid('statistic.rank does not match statistic.percentile over the collect window')
    }
  }

  const limits = isPlainObject(raw.limits) ? raw.limits : null
  if (limits === null) invalid('limits is absent')
  const maxIncreasePct = limits === null ? null : rationalOfPercent(limits.maxIncreasePct, problems)

  const maxAllocation = isPlainObject(raw.maxAllocation) ? raw.maxAllocation : null
  const allocationColumn = maxAllocation === null ? '' : textOf(maxAllocation.column)
  if (allocationColumn === '') invalid('maxAllocation.column is absent')
  if (maxAllocation !== null && maxAllocation.scope !== 'collect-window-all-runs') {
    unsupported('maxAllocation.scope is not collect-window-all-runs')
  }
  if (maxAllocation !== null && typeof maxAllocation.mustNotIncrease !== 'boolean') {
    invalid('maxAllocation.mustNotIncrease is not a boolean')
  }

  if (raw.timingAndCaptureSeparated !== true) unsupported('timingAndCaptureSeparated is not true')

  let comparabilityFields = null
  if (raw.comparability !== undefined) {
    const fields = isPlainObject(raw.comparability) ? raw.comparability.fields : null
    if (!Array.isArray(fields) || fields.length === 0 || fields.some((field) => textOf(field) === '')) {
      invalid('comparability.fields is not a non-empty list of field paths')
    } else {
      comparabilityFields = fields.map((field) => textOf(field))
    }
  }

  if (problems.length > 0) return null
  return {
    ruleId,
    ruleVersion,
    metric: { column: metricColumn, unit: 'microsecond', kind: 'integer' },
    sampling: { warmupFrames, collectFrames, runsPerSide, order: 'alternating', first, last, frameColumn },
    statistic: { perRun: 'nearest-rank-p95', rank, acrossRuns: 'median' },
    limits: { maxIncreasePct },
    maxAllocation: {
      column: allocationColumn,
      scope: 'collect-window-all-runs',
      mustNotIncrease: maxAllocation.mustNotIncrease
    },
    timingAndCaptureSeparated: true,
    comparabilityFields
  }
}

/**
 * Read the frozen rule from its original bytes.
 *
 * @param {Uint8Array} ruleBytes - the frozen rule bytes the caller verified
 * @returns {{ ok: boolean, rule: object|null, sha256: string|null, problems: object[] }}
 */
export function parseFrozenRule(ruleBytes) {
  const problems = []
  if (!isBytes(ruleBytes) || ruleBytes.byteLength === 0) {
    problems.push(problem('missing', 'rule-absent', 'the frozen rule bytes are absent'))
    return { ok: false, rule: null, sha256: null, problems }
  }
  const sha256 = digestOf(ruleBytes)
  const raw = decodeJson(ruleBytes, problems, 'rule-unparsable', 'the frozen rule bytes are not a JSON object')
  if (raw === null) return { ok: false, rule: null, sha256, problems }
  const rule = normalizeRule(raw, problems)
  return { ok: problems.length === 0, rule, sha256, problems }
}

function parseCountField(raw, kind, rowNumber, problems) {
  const text = typeof raw === 'string' ? raw : ''
  if (text === '') {
    problems.push(problem('missing', `${kind}-invalid`, `row ${rowNumber}: ${kind} is empty`))
    return null
  }
  if (/[.eE]/.test(text)) {
    problems.push(problem('missing', `${kind}-unsafe-precision`, `row ${rowNumber}: ${kind} ${text} is not an exact integer`))
    return null
  }
  if (NEGATIVE_DIGITS.test(text)) {
    problems.push(problem('missing', `${kind}-negative`, `row ${rowNumber}: ${kind} ${text} is negative`))
    return null
  }
  if (!DIGITS.test(text)) {
    problems.push(problem('missing', `${kind}-invalid`, `row ${rowNumber}: ${kind} ${text} is not a decimal integer`))
    return null
  }
  const value = BigInt(text)
  if (value > MAX_SAFE) {
    problems.push(problem('missing', `${kind}-out-of-safe-range`, `row ${rowNumber}: ${kind} ${text} exceeds exact integer precision`))
    return null
  }
  return value
}

/**
 * Read one raw frame table from its original bytes.
 *
 * The frozen rule names the metric column, the allocation column and the frame
 * numbering; other columns are ignored. Every frame of the declared range has to
 * be present exactly once and in ascending order.
 *
 * @param {Uint8Array} bytes - the frame table bytes the caller verified
 * @param {object} rule - a rule returned by `parseFrozenRule`
 * @returns {{ ok: boolean, sha256: string|null, rows: object[], rowCount: number, collectRowCount: number, problems: object[] }}
 */
export function parseFrameTable(bytes, rule) {
  const problems = []
  const base = { ok: false, sha256: null, rows: [], rowCount: 0, collectRowCount: 0, problems }
  if (!isBytes(bytes) || bytes.byteLength === 0) {
    problems.push(problem('missing', 'frames-absent', 'the frame table bytes are absent'))
    return base
  }
  if (!isPlainObject(rule) || !isPlainObject(rule.sampling) || !isPlainObject(rule.metric) || !isPlainObject(rule.maxAllocation)) {
    problems.push(problem('missing', 'rule-invalid', 'a parsed frozen rule is required'))
    return base
  }
  const sha256 = digestOf(bytes)
  let text = null
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    problems.push(problem('missing', 'frames-undecodable', 'the frame table is not valid UTF-8'))
    return { ...base, sha256 }
  }

  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length < 2) {
    problems.push(problem('missing', 'frames-empty', 'the frame table has no data rows'))
    return { ...base, sha256 }
  }

  const header = lines[0].split(',')
  const seenColumns = new Set()
  for (const name of header) {
    if (seenColumns.has(name)) {
      problems.push(problem('missing', 'frame-header-invalid', `column ${name} appears twice`))
    }
    seenColumns.add(name)
  }
  const frameIndex = header.indexOf(rule.sampling.frameColumn)
  const valueIndex = header.indexOf(rule.metric.column)
  const allocationIndex = header.indexOf(rule.maxAllocation.column)
  if (frameIndex < 0) problems.push(problem('missing', 'frame-column-absent', `column ${rule.sampling.frameColumn} is absent`))
  if (valueIndex < 0) problems.push(problem('missing', 'frame-column-absent', `column ${rule.metric.column} is absent`))
  if (allocationIndex < 0) problems.push(problem('missing', 'frame-column-absent', `column ${rule.maxAllocation.column} is absent`))
  if (problems.length > 0) return { ...base, sha256 }

  const first = BigInt(rule.sampling.first)
  const last = BigInt(rule.sampling.last)
  const collectFrom = first + BigInt(rule.sampling.warmupFrames)
  const rows = []
  const present = new Set()
  let previousFrame = null
  let rowCount = 0
  let collectRowCount = 0

  for (let index = 1; index < lines.length; index += 1) {
    const rowNumber = index
    const line = lines[index]
    rowCount += 1
    if (line === '') {
      problems.push(problem('missing', 'frame-row-invalid', `row ${rowNumber} is empty`))
      continue
    }
    const cells = line.split(',')
    if (cells.length !== header.length) {
      problems.push(problem('missing', 'frame-row-invalid', `row ${rowNumber} has ${cells.length} cells, the header has ${header.length}`))
      continue
    }
    const frame = parseCountField(cells[frameIndex], 'frame', rowNumber, problems)
    const value = parseCountField(cells[valueIndex], 'value', rowNumber, problems)
    const allocation = parseCountField(cells[allocationIndex], 'allocation', rowNumber, problems)
    if (frame === null) continue
    if (frame < first || frame > last) {
      problems.push(problem('missing', 'frame-out-of-range', `row ${rowNumber}: frame ${frame} is outside ${first}..${last}`))
      continue
    }
    if (present.has(frame)) {
      problems.push(problem('missing', 'frame-duplicate', `frame ${frame} appears more than once`, { frame: frame.toString() }))
      continue
    }
    if (previousFrame !== null && frame < previousFrame) {
      problems.push(problem('missing', 'frame-order', `frame ${frame} follows frame ${previousFrame}`))
    }
    previousFrame = frame
    present.add(frame)
    if (frame >= collectFrom) collectRowCount += 1
    if (value === null || allocation === null) continue
    rows.push({ frame, value, allocation })
  }

  const missing = []
  let cursor = first
  for (const frame of [...present].sort(bigCompare)) {
    while (cursor < frame) {
      missing.push(cursor)
      cursor += 1n
    }
    cursor = frame + 1n
  }
  while (cursor <= last) {
    missing.push(cursor)
    cursor += 1n
  }
  if (missing.length > 0) {
    problems.push(problem('missing', 'frame-missing', `${missing.length} frame numbers are absent`, {
      count: missing.length,
      first: missing[0].toString(),
      last: missing[missing.length - 1].toString(),
      tail: missing[missing.length - 1] === last
    }))
  }

  return { ok: problems.length === 0, sha256, rows, rowCount, collectRowCount, problems }
}

function toBigInt(value, label) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value)
  throw new TypeError(`${label} must be a BigInt or an integer`)
}

/**
 * The value at the frozen nearest rank of an ascending order.
 *
 * @param {bigint[]} values - the samples of one run
 * @param {number} rank - the 1-based rank the frozen rule declares
 * @returns {bigint} the sample at that rank
 */
export function nearestRankP95(values, rank) {
  if (!Array.isArray(values) || values.length === 0) throw new RangeError('values must be a non-empty array')
  if (!Number.isInteger(rank) || rank < 1 || rank > values.length) {
    throw new RangeError(`rank ${rank} is outside 1..${values.length}`)
  }
  const sorted = [...values].sort(bigCompare)
  return sorted[rank - 1]
}

/**
 * The exact median of integer samples, as a fraction.
 *
 * @param {bigint[]} values - the per-run statistics
 * @returns {{ num: bigint, den: bigint }} the median as an exact fraction
 */
export function medianOf(values) {
  if (!Array.isArray(values) || values.length === 0) throw new RangeError('values must be a non-empty array')
  const sorted = [...values].sort(bigCompare)
  const lower = Math.floor((sorted.length - 1) / 2)
  if (sorted.length % 2 === 1) return { num: sorted[lower], den: 1n }
  return { num: sorted[lower] + sorted[lower + 1], den: 2n }
}

/**
 * Whether the candidate statistic stays inside the frozen increase limit.
 *
 * The comparison runs on exact integers: `candidate <= baseline * (1 + limit)`.
 *
 * @param {{ num: bigint, den: bigint }} baseline - the baseline statistic
 * @param {{ num: bigint, den: bigint }} candidate - the candidate statistic
 * @param {{ num: bigint, den: bigint }} limit - the limit in percent
 * @returns {{ withinLimit: boolean, lhs: bigint, rhs: bigint }}
 */
export function compareIncrease(baseline, candidate, limit) {
  const baseNum = toBigInt(baseline?.num, 'baseline.num')
  const baseDen = toBigInt(baseline?.den, 'baseline.den')
  const candNum = toBigInt(candidate?.num, 'candidate.num')
  const candDen = toBigInt(candidate?.den, 'candidate.den')
  const limitNum = toBigInt(limit?.num, 'limit.num')
  const limitDen = toBigInt(limit?.den, 'limit.den')
  if (baseDen < 1n || candDen < 1n || limitDen < 1n) throw new RangeError('denominators must be positive')
  const lhs = candNum * 100n * limitDen * baseDen
  const rhs = baseNum * (100n * limitDen + limitNum) * candDen
  return { withinLimit: lhs <= rhs, lhs, rhs }
}

function checkRun(entry, position, context) {
  const { rule, findings } = context
  const report = {
    position,
    side: null,
    orderIndex: null,
    runId: '',
    originalsRoot: '',
    framesSha256: null,
    measurementSha256: null,
    logSha256: null,
    originalShas: [],
    clockSource: '',
    clockUnit: '',
    clockMonotonic: null,
    startedAtMs: null,
    finishedAtMs: null,
    synthetic: false,
    notRealMeasurement: false,
    refVerified: false,
    originalsRefs: [],
    candidateIdentity: { candidateId: null, snapshotId: null, policyId: null, generation: null },
    meta: null,
    framesOk: false,
    samplingOk: false,
    rowCount: 0,
    collectValues: [],
    collectMaxAllocation: null
  }
  if (!isPlainObject(entry) || !isPlainObject(entry.record)) {
    findings.push(problem('missing', 'run-invalid', `run ${position + 1} has no trusted record`))
    return report
  }
  const record = entry.record
  const injected = isPlainObject(entry.originals) ? entry.originals : {}
  report.synthetic = record.synthetic === true
  report.notRealMeasurement = record.notRealMeasurement === true

  const state = textOf(record.state)
  const outcome = textOf(record.outcome)
  if (state === '' && outcome === '') {
    findings.push(problem('missing', 'run-state', `run ${position + 1} carries no run state`))
  }
  if (state !== '' && !context.acceptedStates.includes(state)) {
    findings.push(problem('missing', 'run-state', `run ${position + 1} is in state ${state}`, { state }))
  }
  if (outcome !== '' && outcome !== 'passed') {
    findings.push(problem('missing', 'run-outcome', `run ${position + 1} has outcome ${outcome}`, { outcome }))
  }
  if (textOf(record.source) === 'manual') {
    findings.push(problem('missing', 'run-source', `run ${position + 1} is a manual observation and can never carry a measurement`))
  }
  if (record.writeFrozen !== undefined && record.writeFrozen !== true) {
    findings.push(problem('missing', 'run-not-frozen', `run ${position + 1} was not written while the tree was frozen`))
  }
  if (record.independentRunner !== undefined && record.independentRunner !== true) {
    findings.push(problem('missing', 'run-not-independent', `run ${position + 1} was not run by an independent runner`))
  }

  const inner = isPlainObject(record.record) ? record.record : null
  if (inner === null) {
    findings.push(problem('missing', 'run-invalid', `run ${position + 1} has no execution record`))
    return report
  }

  const clock = isPlainObject(inner.clock) ? inner.clock : null
  report.clockSource = textOf(record.clockSource) || (clock === null ? '' : textOf(clock.id))
  report.clockUnit = clock === null ? '' : textOf(clock.unit)
  report.clockMonotonic = clock === null ? null : (typeof clock.monotonic === 'boolean' ? clock.monotonic : null)
  if (report.clockSource === '') findings.push(problem('missing', 'clock-absent', `run ${position + 1} has no clock identity`))
  if (clock !== null) {
    if (report.clockUnit === '') findings.push(problem('missing', 'clock-shape', `run ${position + 1} does not name the unit of its clock`))
    if (report.clockMonotonic !== true) findings.push(problem('missing', 'clock-not-monotonic', `run ${position + 1} does not declare a monotonic clock`))
  }
  if (textOf(inner.durationUnit) !== '' && textOf(inner.durationUnit) !== 'ms') {
    findings.push(problem('missing', 'clock-unit', `run ${position + 1} does not measure its duration in milliseconds`))
  }

  report.runId = textOf(inner.runId)
  if (report.runId === '') {
    findings.push(problem('missing', 'run-invalid', `run ${position + 1} has no runId`))
  } else if (context.runIds.has(report.runId)) {
    findings.push(problem('missing', 'identity-collision', `runId ${report.runId} is used by more than one run`, { runId: report.runId }))
  } else {
    context.runIds.add(report.runId)
  }

  if (!isPlainObject(inner.runner) || textOf(inner.runner.name) === '') {
    findings.push(problem('missing', 'runner-absent', `run ${report.runId} has no runner identity`))
  }
  const command = isPlainObject(inner.command) ? inner.command : null
  if (command === null || textOf(command.name) === '' || !Array.isArray(command.argv) || command.argv.length === 0) {
    findings.push(problem('missing', 'command-absent', `run ${report.runId} has no recorded command`))
  }

  const startedAt = textOf(inner.startedAt)
  const finishedAt = textOf(inner.finishedAt)
  const durationMs = intOrNull(inner.durationMs)
  const startedAtMs = startedAt === '' ? NaN : Date.parse(startedAt)
  const finishedAtMs = finishedAt === '' ? NaN : Date.parse(finishedAt)
  report.startedAtMs = Number.isFinite(startedAtMs) ? startedAtMs : null
  report.finishedAtMs = Number.isFinite(finishedAtMs) ? finishedAtMs : null
  if (
    report.startedAtMs === null || report.finishedAtMs === null || durationMs === null || durationMs < 1
    || report.finishedAtMs <= report.startedAtMs
  ) {
    findings.push(problem('missing', 'clock-absent', `run ${report.runId} has no usable start and end time on one clock`))
  } else if (!HAS_ZONE.test(startedAt) || !HAS_ZONE.test(finishedAt)) {
    findings.push(problem('missing', 'clock-zone', `run ${report.runId} does not record its times with an explicit zone`))
  } else if (durationMs !== report.finishedAtMs - report.startedAtMs) {
    findings.push(problem('missing', 'clock-duration', `run ${report.runId} reports a duration its own times do not give`, {
      durationMs,
      differenceMs: report.finishedAtMs - report.startedAtMs
    }))
  }

  const candidateBlock = isPlainObject(record.candidate) ? record.candidate : null
  const side = candidateBlock === null ? '' : textOf(candidateBlock.side)
  if (!SIDES.includes(side)) {
    findings.push(problem('missing', 'side-invalid', `run ${report.runId} has no known side`))
  } else {
    report.side = side
  }
  const sideInfo = report.side === null ? null : (context.sides[report.side] ?? null)
  if (sideInfo !== null && textOf(candidateBlock.buildId) !== sideInfo.buildId) {
    findings.push(problem('missing', 'build-mismatch', `run ${report.runId} does not name the build of side ${report.side}`))
  }
  if (candidateBlock !== null) {
    report.candidateIdentity = {
      candidateId: candidateBlock.candidateId ?? null,
      snapshotId: candidateBlock.snapshotId ?? null,
      policyId: candidateBlock.policyId ?? null,
      generation: candidateBlock.generation ?? null
    }
  }

  const originalsBlock = isPlainObject(inner.originals) ? inner.originals : null
  if (originalsBlock === null) {
    findings.push(problem('missing', 'originals-absent', `run ${report.runId} has no originals record`))
    return report
  }
  report.originalsRoot = textOf(originalsBlock.root)
  if (report.originalsRoot === '') {
    findings.push(problem('missing', 'original-root-absent', `run ${report.runId} has no original root label`))
  }

  const declared = new Map()
  for (const file of Array.isArray(originalsBlock.files) ? originalsBlock.files : []) {
    const role = isPlainObject(file) ? textOf(file.role) : ''
    if (role === '') {
      findings.push(problem('missing', 'original-invalid', `run ${report.runId} has an original without a role`))
      continue
    }
    if (declared.has(role)) {
      findings.push(problem('missing', 'original-invalid', `run ${report.runId} declares role ${role} twice`))
      continue
    }
    declared.set(role, file)
  }

  const verified = {}
  const verifiedShas = {}
  for (const role of REQUIRED_ORIGINAL_ROLES) {
    const file = declared.get(role)
    if (file === undefined) {
      findings.push(problem('missing', 'original-absent', `run ${report.runId} declares no ${role} original`))
      continue
    }
    const relative = textOf(file.relative)
    const declaredSha = textOf(file.sha256)
    const declaredBytes = intOrNull(file.bytes)
    if (relative === '' || relative.split(/[\\/]/).some((part) => part === '..')) {
      findings.push(problem('missing', 'original-path-invalid', `run ${report.runId} has a ${role} reference that leaves its root`, { relative }))
    }
    // The archived original is identified by where it sits, never by its bytes:
    // two independent runs may hold identical content under their own references.
    const identityKey = `${report.originalsRoot}\u0000${relative}`
    if (context.originalIdentities.has(identityKey)) {
      findings.push(problem('missing', 'identity-collision', `the ${role} original ${relative} under ${report.originalsRoot} is claimed by more than one run`, {
        role,
        root: report.originalsRoot,
        relative
      }))
    } else {
      context.originalIdentities.add(identityKey)
    }
    if (!HEX64.test(declaredSha)) {
      findings.push(problem('missing', 'original-digest-absent', `run ${report.runId} has no usable digest for ${role}`))
    } else {
      report.originalShas.push(declaredSha)
    }
    if (declaredBytes === null || declaredBytes < 0) {
      findings.push(problem('missing', 'original-size-absent', `run ${report.runId} has no usable size for ${role}`))
    }
    const bytes = injected[role]
    if (!isBytes(bytes)) {
      findings.push(problem('missing', 'original-absent', `the ${role} original of run ${report.runId} was not handed over`))
      continue
    }
    if (HEX64.test(declaredSha)) {
      const actual = digestOf(bytes)
      if (actual !== declaredSha) {
        findings.push(problem('missing', 'original-digest-mismatch', `the ${role} bytes of run ${report.runId} do not match the archived digest`, {
          role,
          declared: declaredSha,
          actual
        }))
        continue
      }
    }
    if (declaredBytes !== null && bytes.byteLength !== declaredBytes) {
      findings.push(problem('missing', 'original-size-mismatch', `the ${role} bytes of run ${report.runId} do not match the archived size`, { role }))
      continue
    }
    verified[role] = bytes
    verifiedShas[role] = declaredSha
  }
  report.logSha256 = verifiedShas.log ?? null

  const verification = isPlainObject(record.verification) ? record.verification : null
  if (verification === null) {
    findings.push(problem('missing', 'verification-absent', `run ${report.runId} has no verification block`))
  } else {
    if (textOf(verification.pairId) !== context.pairId) {
      findings.push(problem('missing', 'record-pair-mismatch', `run ${report.runId} does not belong to pair ${context.pairId}`))
    }
    const orderIndex = intOrNull(verification.orderIndex)
    report.orderIndex = orderIndex
    if (orderIndex === null || context.orderSides.get(orderIndex) !== report.side) {
      findings.push(problem('missing', 'order-mismatch', `run ${report.runId} does not sit at its recorded order position`))
    } else if (context.orderTaken.has(orderIndex)) {
      findings.push(problem('missing', 'order-mismatch', `order position ${orderIndex} is claimed by more than one run`))
    } else {
      context.orderTaken.add(orderIndex)
    }
    const ruleRef = isPlainObject(verification.ruleRef) ? verification.ruleRef : null
    if (ruleRef === null || textOf(ruleRef.sha256) !== context.ruleRefSha) {
      findings.push(problem('missing', 'record-rule-mismatch', `run ${report.runId} does not name the frozen rule of the pair`))
    }
    const declaredFields = Array.isArray(verification.comparabilityFields) ? verification.comparabilityFields.map(textOf) : null
    if (declaredFields === null || stableKey(declaredFields) !== stableKey(context.fieldList)) {
      findings.push(problem('missing', 'record-comparability-mismatch', `run ${report.runId} does not carry the comparability fields of the pair`))
    }
    const captureRef = isPlainObject(verification.capture) ? verification.capture : null
    if (captureRef === null) {
      findings.push(problem('missing', 'capture-absent', `run ${report.runId} has no capture reference`))
    } else {
      if (captureRef.mixedIntoTimingSamples !== false) {
        findings.push(problem('missing', 'capture-not-separated', `run ${report.runId} does not keep the capture out of the timing samples`))
      }
      const sideCapture = report.side === null ? undefined : context.captureSides[report.side]
      if (sideCapture !== undefined && textOf(captureRef.sha256) !== sideCapture.sha256) {
        findings.push(problem('missing', 'capture-mismatch', `run ${report.runId} does not name the capture of side ${report.side}`))
      }
    }
  }

  const buildArtifact = (Array.isArray(inner.artifacts) ? inner.artifacts : [])
    .find((item) => isPlainObject(item) && textOf(item.role) === 'build')
  if (buildArtifact === undefined) {
    findings.push(problem('missing', 'artifact-absent', `run ${report.runId} declares no build artifact`))
  } else if (sideInfo !== null) {
    if (textOf(buildArtifact.sha256) !== sideInfo.artifactSha) {
      findings.push(problem('missing', 'artifact-mismatch', `run ${report.runId} does not name the build artifact of side ${report.side}`))
    }
    if (intOrNull(buildArtifact.bytes) !== sideInfo.artifactBytes) {
      findings.push(problem('missing', 'artifact-size-mismatch', `run ${report.runId} does not name the build artifact size of side ${report.side}`))
    }
  }

  const metaBytes = verified['measurement-meta']
  if (metaBytes !== undefined) {
    report.measurementSha256 = verifiedShas['measurement-meta']
    const meta = decodeJson(metaBytes, findings, 'measurement-unparsable', `the measurement record of run ${report.runId} is not a JSON object`)
    if (meta !== null) {
      report.meta = meta
      if (textOf(meta.pairId) !== context.pairId) {
        findings.push(problem('missing', 'record-pair-mismatch', `the measurement record of run ${report.runId} does not belong to pair ${context.pairId}`))
      }
      if (report.side !== null && textOf(meta.side) !== report.side) {
        findings.push(problem('missing', 'side-mismatch', `the measurement record of run ${report.runId} does not name side ${report.side}`))
      }
      if (sideInfo !== null && textOf(meta.buildId) !== sideInfo.buildId) {
        findings.push(problem('missing', 'build-mismatch', `the measurement record of run ${report.runId} does not name the build of side ${report.side}`))
      }
      const sampling = isPlainObject(meta.sampling) ? meta.sampling : null
      const numbering = sampling !== null && isPlainObject(sampling.frameNumbering) ? sampling.frameNumbering : null
      const samplingOk = sampling !== null
        && intOrNull(sampling.warmupFrames) === rule.sampling.warmupFrames
        && intOrNull(sampling.collectFrames) === rule.sampling.collectFrames
        && numbering !== null
        && intOrNull(numbering.first) === rule.sampling.first
        && intOrNull(numbering.last) === rule.sampling.last
      if (!samplingOk) {
        findings.push(problem('missing', 'sampling-mismatch', `run ${report.runId} does not sample the way the frozen rule requires`))
      }
      const plannedRows = sampling === null ? null : intOrNull(sampling.plannedRows)
      const expectedRows = rule.sampling.warmupFrames + rule.sampling.collectFrames
      if (plannedRows === null || plannedRows !== expectedRows) {
        findings.push(problem('missing', 'planned-rows-mismatch', `run ${report.runId} does not declare the planned row count of the frozen rule`))
      }
      if (meta.captureSeparated !== true) {
        findings.push(problem('missing', 'capture-not-separated', `run ${report.runId} does not declare a separated capture`))
      }
      const metaCapture = isPlainObject(meta.capture) ? meta.capture : null
      if (metaCapture === null) {
        findings.push(problem('missing', 'capture-absent', `the measurement record of run ${report.runId} has no capture reference`))
      } else {
        const sideCapture = report.side === null ? undefined : context.captureSides[report.side]
        if (sideCapture !== undefined) {
          if (textOf(metaCapture.sha256) !== sideCapture.sha256 || textOf(metaCapture.path) !== sideCapture.path) {
            findings.push(problem('missing', 'capture-mismatch', `the measurement record of run ${report.runId} does not name the capture of side ${report.side}`))
          }
        }
      }
      report.samplingOk = samplingOk && plannedRows !== null && plannedRows === expectedRows
    }
  }

  // The archive layer hands over one reference per original: which registration
  // it came from and which bytes it names. Every original is checked against the
  // bytes the caller actually injected, and each item is listed for reconciliation.
  const refs = []
  if (Array.isArray(entry.originalsRefs)) {
    for (const item of entry.originalsRefs) {
      if (!isPlainObject(item) || textOf(item.role) === '') {
        findings.push(problem('missing', 'originals-refs-invalid', `run ${report.runId} has an original reference without a role`))
        continue
      }
      refs.push(item)
    }
  } else if (isPlainObject(entry.framesOriginalRef)) {
    const frameFile = declared.get('frame-table')
    refs.push({
      role: 'frame-table',
      relative: frameFile === undefined ? '' : textOf(frameFile.relative),
      sha256: textOf(entry.framesOriginalRef.sha256),
      registrationId: textOf(entry.framesOriginalRef.registrationId)
    })
  }
  if (context.registration !== null && refs.length === 0) {
    findings.push(problem('missing', 'originals-refs-absent', `run ${report.runId} has no original references for this registration`))
  }

  const refsByRole = new Map()
  for (const ref of refs) {
    const role = textOf(ref.role)
    if (refsByRole.has(role)) {
      findings.push(problem('missing', 'originals-refs-invalid', `run ${report.runId} declares role ${role} twice in its original references`))
      continue
    }
    refsByRole.set(role, ref)
  }

  const refRows = []
  let allRefsOk = refs.length > 0
  for (const role of REQUIRED_ORIGINAL_ROLES) {
    const ref = refsByRole.get(role)
    if (ref === undefined) {
      if (context.registration !== null) {
        findings.push(problem('missing', 'originals-ref-absent', `run ${report.runId} has no reference for its ${role} original`))
        allRefsOk = false
      }
      continue
    }
    const declaredFile = declared.get(role)
    const declaredRelative = declaredFile === undefined ? '' : textOf(declaredFile.relative)
    const relative = textOf(ref.relative)
    const declaredSha = textOf(ref.sha256)
    const registrationId = textOf(ref.registrationId)
    const bytes = verified[role]
    const actualSha = bytes === undefined ? null : digestOf(bytes)
    let ok = true
    if (relative !== declaredRelative) {
      ok = false
      findings.push(problem('missing', 'originals-ref-relative-mismatch', `the ${role} reference of run ${report.runId} does not name the declared original`, {
        role,
        relative,
        declaredRelative
      }))
    }
    if (actualSha !== null && declaredSha !== actualSha) {
      ok = false
      findings.push(problem('missing', 'originals-ref-digest-mismatch', `the ${role} original of run ${report.runId} is not the one the registration names`, {
        role,
        relative,
        declared: declaredSha,
        actual: actualSha
      }))
    }
    if (context.registration !== null && registrationId !== context.registration.registrationId) {
      ok = false
      findings.push(problem('missing', 'originals-ref-registration-mismatch', `the ${role} reference of run ${report.runId} does not belong to this registration`, {
        role,
        relative,
        declared: registrationId,
        actual: context.registration.registrationId
      }))
    }
    refRows.push({ role, relative, declaredSha256: declaredSha, actualSha256: actualSha, registrationId, ok })
    if (!ok) allRefsOk = false
  }

  // A reference of another role, typically the capture that was archived apart
  // from the timing originals: it stays its own item and never shares bytes
  // with a timing original.
  for (const ref of refs) {
    const role = textOf(ref.role)
    if (REQUIRED_ORIGINAL_ROLES.includes(role)) continue
    const relative = textOf(ref.relative)
    const declaredSha = textOf(ref.sha256)
    const registrationId = textOf(ref.registrationId)
    const sideBytes = role === 'capture' && report.side !== null ? context.captureBytes[report.side] : undefined
    const actualSha = isBytes(sideBytes) ? digestOf(sideBytes) : null
    let ok = true
    if (report.originalShas.includes(declaredSha)) {
      ok = false
      findings.push(problem('missing', 'capture-not-separated', `the ${role} reference of run ${report.runId} points at a timing original`, {
        role,
        relative,
        declared: declaredSha
      }))
    }
    if (role === 'capture') {
      const sideCapture = report.side === null ? undefined : context.captureSides[report.side]
      if (sideCapture !== undefined && declaredSha !== sideCapture.sha256) {
        ok = false
        findings.push(problem('missing', 'capture-mismatch', `the ${role} reference of run ${report.runId} does not name the capture of side ${report.side}`, {
          role,
          relative,
          declared: declaredSha,
          actual: sideCapture.sha256
        }))
      }
    }
    if (actualSha !== null && declaredSha !== actualSha) {
      ok = false
      findings.push(problem('missing', 'originals-ref-digest-mismatch', `the ${role} original of run ${report.runId} is not the one the registration names`, {
        role,
        relative,
        declared: declaredSha,
        actual: actualSha
      }))
    }
    if (context.registration !== null && registrationId !== context.registration.registrationId) {
      ok = false
      findings.push(problem('missing', 'originals-ref-registration-mismatch', `the ${role} reference of run ${report.runId} does not belong to this registration`, {
        role,
        relative,
        declared: registrationId,
        actual: context.registration.registrationId
      }))
    }
    refRows.push({ role, relative, declaredSha256: declaredSha, actualSha256: actualSha, registrationId, ok })
    if (!ok) allRefsOk = false
  }
  report.originalsRefs = refRows
  report.refVerified = refs.length > 0 && allRefsOk

  const framesBytes = verified['frame-table']
  if (framesBytes !== undefined) {
    report.framesSha256 = verifiedShas['frame-table']
    const table = parseFrameTable(framesBytes, rule)
    findings.push(...table.problems)
    report.framesOk = table.ok
    report.rowCount = table.rowCount
    report.rows = table.rows
    if (table.ok) {
      const collectFrom = BigInt(rule.sampling.first + rule.sampling.warmupFrames)
      const collectRows = table.rows.filter((row) => row.frame >= collectFrom)
      report.collectValues = collectRows.map((row) => row.value)
      report.collectMaxAllocation = collectRows.reduce((max, row) => (row.allocation > max ? row.allocation : max), 0n)
      if (report.meta !== null && intOrNull(report.meta.sampling?.plannedRows) !== table.rowCount) {
        findings.push(problem('missing', 'planned-rows-mismatch', `run ${report.runId} declares a row count that its frame table does not have`))
        report.samplingOk = false
      }
    }
  }

  return report
}

/**
 * Judge one paired measurement.
 *
 * The caller injects the frozen rule bytes, the registered pair record, one
 * trusted run record per run and the verified original bytes of every run keyed
 * by role. Artifact and capture bytes are optional; when they are handed over
 * their digests are verified too.
 *
 * A threshold verdict needs sufficient evidence: a wrong version, an absent
 * measurement or a pair that is not comparable never becomes a hard
 * over-threshold finding built on a table that cannot be trusted. Only a real
 * breach on complete, comparable, same-version data is hard.
 *
 * @param {object} input - `{ ruleBytes, pair, runs, artifacts?, captures?, registration?, acceptedRunStates? }`
 * @returns {object} `{ schema, status, rule, identity, binding, sides, comparison, findings, hard, missing }`
 */
export function evaluatePairedMeasurement(input) {
  const findings = []
  const result = {
    schema: MEASUREMENT_SCHEMA,
    status: 'missing',
    rule: null,
    identity: null,
    binding: null,
    sides: null,
    comparison: null,
    findings,
    hard: [],
    missing: []
  }
  let registration = null
  let reports = []
  const done = () => {
    result.hard = findings.filter((item) => item.severity === 'hard')
    result.missing = findings.filter((item) => item.severity === 'missing')
    if (result.hard.length > 0) result.status = 'hard'
    else if (result.missing.length > 0) result.status = 'missing'
    else result.status = 'pass'
    const bound = registration !== null && reports.length > 0 && reports.every((report) => report.refVerified)
    result.binding = {
      registrationId: registration === null ? null : registration.registrationId,
      bound,
      usableAsDeliveryEvidence: bound && result.status === 'pass',
      note: registration === null
        ? 'no registration reference was handed over: an offline replay, not delivery evidence'
        : (bound ? 'every frame table reference matches the registration' : 'a frame table reference does not match the registration')
    }
    return result
  }

  if (!isPlainObject(input)) {
    findings.push(problem('missing', 'input-invalid', 'the measurement input is not an object'))
    return done()
  }
  const pair = input.pair
  if (!isPlainObject(pair)) {
    findings.push(problem('missing', 'pair-absent', 'the pair record is absent'))
    return done()
  }
  if (!Array.isArray(input.runs)) {
    findings.push(problem('missing', 'runs-absent', 'the run list is absent'))
    return done()
  }

  const ruleResult = parseFrozenRule(input.ruleBytes)
  findings.push(...ruleResult.problems)
  const ruleRefSha = isPlainObject(pair.ruleRef) ? textOf(pair.ruleRef.sha256) : ''
  if (!HEX64.test(ruleRefSha)) {
    findings.push(problem('missing', 'rule-ref-absent', 'pair.ruleRef.sha256 is absent or malformed'))
  } else if (ruleResult.sha256 !== null && ruleRefSha !== ruleResult.sha256) {
    findings.push(problem('missing', 'rule-digest-mismatch', 'the injected rule bytes do not match pair.ruleRef.sha256', {
      declared: ruleRefSha,
      actual: ruleResult.sha256
    }))
  }
  if (!ruleResult.ok) return done()
  const rule = ruleResult.rule
  result.rule = {
    ruleId: rule.ruleId,
    ruleVersion: rule.ruleVersion,
    sha256: ruleResult.sha256,
    metric: rule.metric,
    sampling: rule.sampling,
    statistic: rule.statistic,
    limits: { maxIncreasePct: fractionText(rule.limits.maxIncreasePct) },
    maxAllocation: rule.maxAllocation,
    timingAndCaptureSeparated: rule.timingAndCaptureSeparated
  }

  const pairId = textOf(pair.pairId)
  if (pairId === '') findings.push(problem('missing', 'pair-invalid', 'pairId is absent'))

  const expectedRunsPerSide = rule.sampling.runsPerSide
  if (intOrNull(pair.runsPerSide) !== expectedRunsPerSide) {
    findings.push(problem('missing', 'runs-per-side-mismatch', `the pair declares ${String(pair.runsPerSide)} runs per side, the frozen rule requires ${expectedRunsPerSide}`))
  }

  const sides = {}
  for (const side of SIDES) {
    const declared = isPlainObject(pair.sides) ? pair.sides[side] : null
    if (!isPlainObject(declared)) {
      findings.push(problem('missing', 'side-absent', `pair.sides.${side} is absent`))
      continue
    }
    const buildId = textOf(declared.buildId)
    if (buildId === '') findings.push(problem('missing', 'side-invalid', `pair.sides.${side}.buildId is absent`))
    const artifact = isPlainObject(declared.artifact) ? declared.artifact : null
    const artifactSha = artifact === null ? '' : textOf(artifact.sha256)
    const artifactBytes = artifact === null ? null : intOrNull(artifact.bytes)
    if (!HEX64.test(artifactSha)) {
      findings.push(problem('missing', 'side-invalid', `pair.sides.${side}.artifact.sha256 is absent or malformed`))
    }
    if (artifactBytes === null || artifactBytes < 0) {
      findings.push(problem('missing', 'side-invalid', `pair.sides.${side}.artifact.bytes is not a byte count`))
    }
    const runIds = Array.isArray(declared.runs) ? declared.runs.map((entry) => textOf(entry?.runId)) : null
    if (runIds === null || runIds.some((runId) => runId === '')) {
      findings.push(problem('missing', 'side-invalid', `pair.sides.${side}.runs does not list run identities`))
    }
    sides[side] = {
      buildId,
      artifactSha,
      artifactBytes,
      artifactPath: artifact === null ? '' : textOf(artifact.path),
      runIds: runIds ?? []
    }
  }
  if (
    sides.baseline !== undefined && sides.candidate !== undefined
    && HEX64.test(sides.baseline.artifactSha) && sides.baseline.artifactSha === sides.candidate.artifactSha
  ) {
    findings.push(problem('missing', 'same-artifact-both-sides', 'both sides name the same build artifact'))
  }

  const artifacts = isPlainObject(input.artifacts) ? input.artifacts : {}
  for (const side of SIDES) {
    const bytes = artifacts[side]
    if (bytes === undefined) continue
    const declared = sides[side]
    if (!isBytes(bytes)) {
      findings.push(problem('missing', 'artifact-bytes-invalid', `the artifact bytes of side ${side} are not a byte array`))
      continue
    }
    if (declared === undefined) continue
    if (HEX64.test(declared.artifactSha) && digestOf(bytes) !== declared.artifactSha) {
      findings.push(problem('missing', 'artifact-digest-mismatch', `the artifact bytes of side ${side} do not match the declared digest`))
    }
    if (declared.artifactBytes !== null && bytes.byteLength !== declared.artifactBytes) {
      findings.push(problem('missing', 'artifact-size-mismatch', `the artifact bytes of side ${side} do not match the declared size`))
    }
  }

  const orderSides = new Map()
  const expectedOrderLength = expectedRunsPerSide * 2
  if (!Array.isArray(pair.order)) {
    findings.push(problem('missing', 'order-absent', 'pair.order is absent'))
  } else {
    if (pair.order.length !== expectedOrderLength) {
      findings.push(problem('missing', 'order-invalid', `pair.order has ${pair.order.length} entries, the frozen rule requires ${expectedOrderLength}`))
    }
    pair.order.forEach((entry, position) => {
      const orderIndex = isPlainObject(entry) ? intOrNull(entry.orderIndex) : null
      const side = isPlainObject(entry) ? textOf(entry.side) : ''
      if (orderIndex === null || orderIndex < 1 || orderIndex > expectedOrderLength) {
        findings.push(problem('missing', 'order-invalid', `order entry ${position + 1} has an orderIndex outside 1..${expectedOrderLength}`))
        return
      }
      if (orderSides.has(orderIndex)) {
        findings.push(problem('missing', 'order-invalid', `orderIndex ${orderIndex} appears twice`))
        return
      }
      if (!SIDES.includes(side)) {
        findings.push(problem('missing', 'order-invalid', `order entry ${orderIndex} has an unknown side`))
        return
      }
      orderSides.set(orderIndex, side)
    })
    for (let orderIndex = 2; orderIndex <= expectedOrderLength; orderIndex += 1) {
      const current = orderSides.get(orderIndex)
      if (current !== undefined && current === orderSides.get(orderIndex - 1)) {
        findings.push(problem('missing', 'order-invalid', `the order is not alternating at ${orderIndex - 1} and ${orderIndex}`))
      }
    }
  }

  const captureSides = {}
  const capture = isPlainObject(pair.capture) ? pair.capture : null
  if (capture === null) {
    findings.push(problem('missing', 'capture-absent', 'pair.capture is absent'))
  } else {
    if (capture.mixedIntoTimingSamples !== false) {
      findings.push(problem('missing', 'capture-not-separated', 'pair.capture does not keep the capture out of the timing samples'))
    }
    for (const side of SIDES) {
      const entry = isPlainObject(capture.sides) ? capture.sides[side] : null
      const sha = entry === null ? '' : textOf(entry.sha256)
      const path = entry === null ? '' : textOf(entry.path)
      if (!HEX64.test(sha) || path === '') {
        findings.push(problem('missing', 'capture-absent', `pair.capture.sides.${side} is absent or malformed`))
        continue
      }
      captureSides[side] = { sha256: sha, path }
    }
  }

  const declaredFieldList = Array.isArray(pair.comparabilityFields) ? pair.comparabilityFields.map(textOf) : null
  const fieldList = rule.comparabilityFields ?? declaredFieldList ?? []
  if (fieldList.length === 0 || fieldList.some((field) => field === '')) {
    findings.push(problem('missing', 'comparability-fields-absent', 'no comparability field list is available'))
  }

  const acceptedStates = Array.isArray(input.acceptedRunStates)
    && input.acceptedRunStates.length > 0
    && input.acceptedRunStates.every((state) => typeof state === 'string' && state !== '')
    ? input.acceptedRunStates
    : [...ACCEPTED_RUN_STATES]

  if (isPlainObject(input.registration) && textOf(input.registration.registrationId) !== '') {
    registration = { registrationId: textOf(input.registration.registrationId), root: textOf(input.registration.root) }
  }
  const captures = isPlainObject(input.captures) ? input.captures : {}

  const context = {
    rule,
    findings,
    pairId,
    ruleRefSha,
    registration,
    captureBytes: captures,
    sides,
    orderSides,
    orderTaken: new Set(),
    captureSides,
    fieldList,
    acceptedStates,
    runIds: new Set(),
    originalIdentities: new Set()
  }
  reports = input.runs.map((entry, position) => checkRun(entry, position, context))

  for (const side of SIDES) {
    const sideReports = reports.filter((report) => report.side === side)
    if (sideReports.length !== expectedRunsPerSide) {
      findings.push(problem('missing', 'run-count-mismatch', `side ${side} has ${sideReports.length} runs, the frozen rule requires ${expectedRunsPerSide}`))
    }
    const declaredRunIds = new Set(sides[side]?.runIds ?? [])
    const seen = new Set()
    for (const report of sideReports) {
      if (report.runId === '') continue
      if (!declaredRunIds.has(report.runId)) {
        findings.push(problem('missing', 'run-not-registered', `run ${report.runId} is not listed under side ${side}`))
      }
      if (seen.has(report.runId)) {
        findings.push(problem('missing', 'identity-collision', `run ${report.runId} is handed over twice for side ${side}`))
      }
      seen.add(report.runId)
    }
    for (const runId of declaredRunIds) {
      if (!seen.has(runId)) {
        findings.push(problem('missing', 'run-not-registered', `the pair lists run ${runId} for side ${side} but no such run was handed over`))
      }
    }
  }

  const clockSources = new Set(reports.map((report) => report.clockSource).filter((source) => source !== ''))
  if (clockSources.size > 1) {
    findings.push(problem('missing', 'clock-source-mismatch', 'the runs do not share one clock source', { sources: [...clockSources] }))
  }
  const ordered = reports.filter((report) => report.orderIndex !== null).sort((left, right) => left.orderIndex - right.orderIndex)
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]
    const current = ordered[index]
    if (previous.finishedAtMs === null || current.startedAtMs === null) continue
    if (current.startedAtMs < previous.finishedAtMs) {
      findings.push(problem('missing', 'clock-order', `run ${current.runId} starts before run ${previous.runId} ends`))
    }
  }

  const agreedValues = new Map()
  if (fieldList.length > 0 && fieldList.every((field) => field !== '')) {
    const seenValues = new Map()
    for (const report of reports) {
      if (report.meta === null) {
        findings.push(problem('missing', 'environment-absent', `run ${report.runId} has no measurement record to compare`))
        continue
      }
      for (const field of fieldList) {
        const value = readPath(report.meta, field)
        if (isEmptyValue(value)) {
          findings.push(problem('missing', 'comparability-field-absent', `run ${report.runId} has no value for ${field}`, { field }))
          continue
        }
        const key = stableKey(value)
        if (!seenValues.has(field)) seenValues.set(field, new Map())
        const perField = seenValues.get(field)
        if (!perField.has(key)) perField.set(key, { value, runs: [] })
        perField.get(key).runs.push(report.runId)
      }
    }
    for (const [field, perField] of seenValues) {
      if (perField.size > 1) {
        findings.push(problem('missing', 'not-comparable', `the runs disagree on ${field}`, {
          field,
          values: [...perField.entries()].map(([, item]) => ({ value: item.value, runs: item.runs }))
        }))
      } else {
        agreedValues.set(field, [...perField.values()][0].value)
      }
    }
  }

  for (const side of SIDES) {
    const declaredCapture = captureSides[side]
    if (declaredCapture === undefined) continue
    const sideReports = reports.filter((report) => report.side === side)
    const originalShas = new Set(sideReports.flatMap((report) => report.originalShas))
    if (originalShas.has(declaredCapture.sha256)) {
      findings.push(problem('missing', 'capture-not-separated', `the capture of side ${side} is one of the timing originals`))
    }
    for (const report of sideReports) {
      if (report.originalsRoot !== '' && isUnder(declaredCapture.path, report.originalsRoot)) {
        findings.push(problem('missing', 'capture-not-separated', `the capture of side ${side} lives inside the originals of run ${report.runId}`))
      }
    }
    const bytes = captures[side]
    if (bytes === undefined) continue
    if (!isBytes(bytes)) {
      findings.push(problem('missing', 'capture-bytes-invalid', `the capture bytes of side ${side} are not a byte array`))
      continue
    }
    if (digestOf(bytes) !== declaredCapture.sha256) {
      findings.push(problem('missing', 'capture-digest-mismatch', `the capture bytes of side ${side} do not match the declared digest`))
      continue
    }
    const parsed = decodeJson(bytes, findings, 'capture-unparsable', `the capture of side ${side} is not a JSON object`)
    if (parsed === null) continue
    if (parsed.mixedIntoTimingSamples !== false) {
      findings.push(problem('missing', 'capture-not-separated', `the capture of side ${side} does not declare a separated pass`))
    }
    if (parsed.sameSceneAsTiming !== undefined && parsed.sameSceneAsTiming !== true) {
      findings.push(problem('missing', 'capture-not-comparable', `the capture of side ${side} does not claim the timing scene`))
    }
    for (const field of fieldList) {
      if (field === '' || !agreedValues.has(field)) continue
      const value = readPath(parsed, field)
      if (value === undefined) continue
      if (stableKey(value) !== stableKey(agreedValues.get(field))) {
        findings.push(problem('missing', 'capture-not-comparable', `the capture of side ${side} disagrees with the timing runs on ${field}`, { field }))
      }
    }
  }

  result.identity = {
    pairId,
    registration,
    synthetic: pair.synthetic === true,
    notRealMeasurement: pair.notRealMeasurement === true,
    ruleId: rule.ruleId,
    ruleVersion: rule.ruleVersion,
    ruleSha256: ruleResult.sha256,
    builds: {
      baseline: sides.baseline === undefined ? null : { buildId: sides.baseline.buildId, artifactSha256: sides.baseline.artifactSha },
      candidate: sides.candidate === undefined ? null : { buildId: sides.candidate.buildId, artifactSha256: sides.candidate.artifactSha }
    },
    runs: reports.map((report) => ({
      runId: report.runId,
      side: report.side,
      orderIndex: report.orderIndex,
      originalsRoot: report.originalsRoot,
      framesSha256: report.framesSha256,
      measurementSha256: report.measurementSha256,
      logSha256: report.logSha256,
      clockSource: report.clockSource,
      clockUnit: report.clockUnit,
      clockMonotonic: report.clockMonotonic,
      startedAtMs: report.startedAtMs,
      finishedAtMs: report.finishedAtMs,
      synthetic: report.synthetic,
      notRealMeasurement: report.notRealMeasurement,
      originalsRefsVerified: report.refVerified,
      originalsRefs: report.originalsRefs,
      candidateIdentity: report.candidateIdentity
    }))
  }

  // A threshold verdict needs sufficient evidence: a wrong version, an absent
  // measurement or a pair that is not comparable must never turn into a hard
  // over-threshold finding built on a table that cannot be trusted.
  const computable = findings.length === 0
    && reports.length === expectedRunsPerSide * 2
    && SIDES.every((side) => reports.filter((report) => report.side === side).length === expectedRunsPerSide)
    && reports.every((report) => report.framesOk && report.samplingOk)
  if (!computable) {
    if (findings.length === 0) {
      findings.push(problem('missing', 'not-computable', 'the frozen statistic cannot be computed from what was handed over'))
    }
    return done()
  }

  const sideMedians = {}
  const sideStats = {}
  for (const side of SIDES) {
    const sideReports = reports.filter((report) => report.side === side).sort((left, right) => left.orderIndex - right.orderIndex)
    const p95s = sideReports.map((report) => nearestRankP95(report.collectValues, rule.statistic.rank))
    const maxAllocation = sideReports.reduce(
      (max, report) => (report.collectMaxAllocation > max ? report.collectMaxAllocation : max),
      sideReports[0].collectMaxAllocation
    )
    const median = medianOf(p95s)
    sideMedians[side] = median
    sideStats[side] = {
      runs: sideReports.map((report, index) => ({
        runId: report.runId,
        orderIndex: report.orderIndex,
        framesSha256: report.framesSha256,
        p95Us: p95s[index].toString(),
        maxAllocation: report.collectMaxAllocation.toString()
      })),
      medianP95: fractionText(median),
      maxAllocation: maxAllocation.toString()
    }
  }
  result.sides = sideStats

  const baseline = sideMedians.baseline
  const candidate = sideMedians.candidate
  const comparison = {
    baselineMedianUs: fractionText(baseline),
    candidateMedianUs: fractionText(candidate),
    maxIncreasePct: fractionText(rule.limits.maxIncreasePct),
    increase: null,
    allocation: {
      baselineMax: sideStats.baseline.maxAllocation,
      candidateMax: sideStats.candidate.maxAllocation,
      increased: BigInt(sideStats.candidate.maxAllocation) > BigInt(sideStats.baseline.maxAllocation)
    }
  }
  if (baseline.num === 0n) {
    findings.push(problem('missing', 'baseline-zero', 'the baseline median is zero, an increase cannot be judged'))
  } else {
    const verdict = compareIncrease(baseline, candidate, rule.limits.maxIncreasePct)
    comparison.increase = { withinLimit: verdict.withinLimit, lhs: verdict.lhs.toString(), rhs: verdict.rhs.toString() }
    if (!verdict.withinLimit) {
      findings.push(problem('hard', 'threshold-exceeded', 'the candidate p95 increase exceeds the frozen limit', {
        baselineUs: `${baseline.num}/${baseline.den}`,
        candidateUs: `${candidate.num}/${candidate.den}`,
        limitPct: `${rule.limits.maxIncreasePct.num}/${rule.limits.maxIncreasePct.den}`
      }))
    }
  }
  if (rule.maxAllocation.mustNotIncrease && comparison.allocation.increased) {
    findings.push(problem('hard', 'allocation-increased', 'the candidate maximum allocation is higher than the baseline', {
      baselineMax: sideStats.baseline.maxAllocation,
      candidateMax: sideStats.candidate.maxAllocation
    }))
  }
  result.comparison = comparison

  return done()
}
