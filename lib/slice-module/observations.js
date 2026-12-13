/**
 * Structured acceptance observations: the only evidence a low-risk fix may be closed on.
 *
 * A user configures a test command with `observations: true`; that command prints one standalone line
 * per assertion result, `SLICE_OBSERVATION {"input":<json>,"actual":<json>}`. The plugin never trusts a
 * model's report, a log summary or a reused run: it captures those lines while the real command runs
 * (bounded in count and length, parsed as data and never executed), binds them to the command identity,
 * the extra validation inputs and the check snapshot, and later compares the structured values with
 * `isDeepStrictEqual` - the same JSON values, not text that happens to look similar.
 *
 * `freezeCases` locks a fix round before the fixer starts: the source check, its snapshot, the exact
 * command (name, command line, directory, `inputs` list and their content digest), each case's input,
 * expected value and the actual value the command printed *before* the fix. `assessCases` reads a later
 * real check and answers per issue: `passed` (the same assertion failed before, matches now and the whole
 * check is green), `failed` (a trustworthy observation still does not match) or `pending` (anything that
 * cannot be proven - missing, ambiguous, altered, skipped, reused, foreign or changed validation basis).
 * Only `passed` may close an item without a reviewer; `pending` always goes to a targeted review.
 */

import { isDeepStrictEqual } from 'node:util'

/** Prefix of the one standalone output line a configured test command prints per observation. */
export const OBSERVATION_PREFIX = 'SLICE_OBSERVATION '
/** Version of the frozen record written into the module. */
const FROZEN_VERSION = 1
/** Bounds that keep a hostile or chatty command from growing the module document without limit. */
export const OBSERVATION_LIMITS = Object.freeze({
  /** Observation lines kept per command. */
  lines: 32,
  /** Characters of one observation line after the prefix. */
  lineChars: 2048,
  /** Characters of one case value frozen from the reviewer's JSON. */
  valueChars: 2048,
  /** Cases frozen per issue and per frozen round. */
  casesPerIssue: 32,
  casesPerCheck: 200
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function textOrNull(value) {
  const text = textOf(value)
  return text === '' ? null : text
}

/** JSON values are equal when they are deeply equal: key order and `NaN`-free number quirks do not decide. */
function sameJson(left, right) {
  return isDeepStrictEqual(left, right)
}

/** Detached copy of a bounded JSON value, so the frozen record cannot follow the live issue object. */
function cloneJson(value) {
  return structuredClone(value)
}

/** Bound one JSON value frozen from the reviewer: oversized or non-JSON values become a pending case. */
function boundedValueOf(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    return { problem: 'invalid-value' }
  }
  if (typeof text !== 'string') return { problem: 'invalid-value' }
  return text.length > OBSERVATION_LIMITS.valueChars ? { problem: 'oversized' } : { problem: null }
}

/**
 * Parse the text after the observation prefix: exactly one object with exactly `input` and `actual`.
 * @param text - the trimmed text after the prefix
 * @returns `{ input, actual }` or null when the line is not a well-formed observation
 */
function parseObservationText(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(value)) return null
  if (Object.keys(value).length !== 2) return null
  if (!Object.hasOwn(value, 'input') || !Object.hasOwn(value, 'actual')) return null
  return { input: value.input, actual: value.actual }
}

/**
 * Create the bounded collector one command run uses to pick up its observation lines.
 *
 * Every anomaly is remembered as a problem instead of being dropped: a command that prints a malformed
 * or repeated line makes its whole observation evidence untrusted, and the case then goes to a targeted
 * review (pending) rather than being guessed.
 * @returns `{ push, result }`; `push(line)` takes one complete output line, `result()` returns the
 *   captured `{ lines, problems }` in a JSON-serializable shape
 */
export function createObservationCollector() {
  const lines = []
  const problems = new Set()
  let count = 0
  return {
    push(line) {
      if (typeof line !== 'string' || !line.startsWith(OBSERVATION_PREFIX)) return
      count += 1
      if (count > OBSERVATION_LIMITS.lines) {
        problems.add('too-many')
        return
      }
      const text = line.slice(OBSERVATION_PREFIX.length).trim()
      if (text.length > OBSERVATION_LIMITS.lineChars) {
        problems.add('oversized')
        return
      }
      const parsed = parseObservationText(text)
      if (parsed === null) {
        problems.add('malformed')
        return
      }
      if (lines.some((entry) => sameJson(entry.input, parsed.input))) {
        problems.add('duplicate')
        return
      }
      lines.push({ input: parsed.input, actual: parsed.actual })
    },
    result() {
      return { lines, problems: [...problems] }
    }
  }
}

/**
 * The provider block of one verification record, read strictly. Damage inside it is reported as a
 * problem list instead of being thrown away silently: the caller then refuses to use these lines.
 * @param record - one `slice.verifications` record
 * @returns `{ lines, problems }` when the record carries the observation provider block, else null
 */
function observationProviderOf(record) {
  const block = record?.observations
  if (!isPlainObject(block) || block.provider !== 'test') return null
  if (!Array.isArray(block.lines) || !Array.isArray(block.problems)) return null
  const problems = block.problems.filter((item) => typeof item === 'string' && item !== '')
  const lines = []
  for (const raw of block.lines) {
    if (!isPlainObject(raw) || !Object.hasOwn(raw, 'input') || !Object.hasOwn(raw, 'actual')) {
      return { lines: [], problems: [...problems, 'malformed'] }
    }
    lines.push({ input: raw.input, actual: raw.actual })
  }
  return { lines, problems }
}

/**
 * The command settings a frozen case binds, as the verification record wrote them: the timeout, the
 * configured `inputs` list, the digest of those files' content and the digest of the environment the
 * command really ran in. A record without a usable digest cannot prove the validation basis stayed the
 * same, so its cases can only go to a targeted review.
 * @param block - the `observations` block of a verification record
 * @returns `{ timeoutMinutes, inputs, inputsDigest, environmentDigest }` or null
 */
function settingsOf(block) {
  const settings = isPlainObject(block?.settings) ? block.settings : null
  if (settings === null) return null
  if (!Number.isInteger(settings.timeoutMinutes) || settings.timeoutMinutes < 1) return null
  const inputs = settings.inputs
  if (inputs !== null && !(Array.isArray(inputs) && inputs.every((item) => typeof item === 'string'))) return null
  if (typeof settings.inputsDigest !== 'string') return null
  if (typeof settings.environmentDigest !== 'string' || settings.environmentDigest === '') return null
  return {
    timeoutMinutes: settings.timeoutMinutes,
    inputs: inputs === null ? null : [...inputs],
    inputsDigest: settings.inputsDigest,
    environmentDigest: settings.environmentDigest
  }
}

/**
 * Whether one verification record may serve as a trustworthy observation provider for `check`.
 * A pass has to come from a command the plugin really ran and passed for this very check and snapshot;
 * a reused, skipped, stopped, failed or foreign record never proves anything about the current tree.
 * @param record - one `slice.verifications` record
 * @param check - the `slice.checks` entry it has to belong to
 * @returns true when the record is plugin-run, fresh and bound to this check and snapshot
 */
function trustedRecordOf(record, check) {
  if (!isPlainObject(record) || !isPlainObject(check)) return false
  if (record.by !== 'plugin' || record.kind !== 'test') return false
  if (record.check !== check.n) return false
  if (record.passed !== true || record.exitCode !== 0) return false
  if (record.stale === true || record.skipped === true || record.reused === true) return false
  if (record.cancelled === true || record.timedOut === true) return false
  if (typeof check.commit !== 'string' || check.commit === '') return false
  if (typeof check.patchSha256 !== 'string' || check.patchSha256 === '') return false
  if (record.snapshot !== check.commit) return false
  return record.patchSha256 === check.patchSha256
}

/** One usable source observation provider: the command identity, its settings and the printed lines. */
function sourceProviderOf(record) {
  const name = textOf(record.name)
  const command = typeof record.command === 'string' ? record.command : ''
  const cwd = typeof record.cwd === 'string' ? record.cwd : ''
  if (name === '' || command === '' || cwd === '') return null
  const provider = observationProviderOf(record)
  if (provider === null) return null
  const settings = settingsOf(record.observations)
  if (settings === null) return null
  return { name, command, cwd, settings, lines: provider.lines, problems: provider.problems }
}

/**
 * An unbound case, kept in the same shape as a bound one so assessment can report it as pending
 * instead of letting the issue disappear from the machine path.
 */
function unboundCase(id, problem, partial = {}) {
  return {
    id,
    test: partial.test ?? null,
    input: partial.input ?? null,
    expected: partial.expected ?? null,
    before: { observed: false, actual: null, problem },
    run: null
  }
}

/**
 * Bind one case to exactly one source provider: the command name the case names, or - when it names
 * none - the only provider that printed that input. A missing test name is fine as long as the match is
 * unique; anything ambiguous stays unbound and never becomes a pass.
 * @param options - `{ input, testName, providers }`
 * @returns `{ test, before, run }` with `before.observed` false and a problem when nothing binds
 */
function bindCase({ input, testName, providers }) {
  const pool = testName === null ? providers : providers.filter((provider) => provider.name === testName)
  if (pool.length === 0) {
    return { test: testName, before: { observed: false, actual: null, problem: 'no-provider' }, run: null }
  }
  const matches = pool.filter((provider) => provider.problems.length === 0
    && provider.lines.some((line) => sameJson(line.input, input)))
  if (matches.length > 1) {
    return { test: testName, before: { observed: false, actual: null, problem: 'ambiguous' }, run: null }
  }
  if (matches.length === 1) {
    const provider = matches[0]
    const line = provider.lines.find((item) => sameJson(item.input, input))
    return {
      test: provider.name,
      before: { observed: true, actual: cloneJson(line.actual), problem: null },
      run: {
        name: provider.name,
        command: provider.command,
        cwd: provider.cwd,
        timeoutMinutes: provider.settings.timeoutMinutes,
        inputs: provider.settings.inputs,
        inputsDigest: provider.settings.inputsDigest,
        environmentDigest: provider.settings.environmentDigest
      }
    }
  }
  const tainted = pool.some((provider) => provider.problems.length > 0)
  return {
    test: testName,
    before: { observed: false, actual: null, problem: tainted ? 'provider-problem' : 'input-missing' },
    run: null
  }
}

/**
 * Read one case the Reviewer wrote (`issue.repair.cases[]`) into its frozen shape. The shape is never
 * repaired or guessed: a missing key, an oversized value or an invalid test name stays a `problem` and
 * the case is only ever reported as pending later.
 * @param options - `{ id, value, providers, seen }`; `seen` holds the cases already used by this issue so
 *   a repeated assertion inside one issue is refused as `duplicate`
 * @returns the frozen case entry
 */
function frozenCaseOf({ id, value, providers, seen }) {
  if (!isPlainObject(value)) return unboundCase(id, 'invalid-case')
  const inputProblem = Object.hasOwn(value, 'input') ? boundedValueOf(value.input).problem : 'missing-input'
  // A value that broke the bound is not copied into the frozen record at all: persisting the oversized
  // text would defeat the limit, and the case can only be pending anyway.
  if (inputProblem !== null) return unboundCase(id, inputProblem)
  const expectedProblem = Object.hasOwn(value, 'expected') ? boundedValueOf(value.expected).problem : 'missing-expected'
  const partial = { input: cloneJson(value.input) }
  if (expectedProblem !== null) return unboundCase(id, expectedProblem, { ...partial, expected: null })
  partial.expected = cloneJson(value.expected)
  const rawTest = value.test
  if (rawTest !== undefined && rawTest !== null && (typeof rawTest !== 'string' || textOf(rawTest) === '')) {
    return unboundCase(id, 'invalid-test', partial)
  }
  const testName = typeof rawTest === 'string' ? textOf(rawTest) : null
  if (seen.some((entry) => entry.testName === testName && sameJson(entry.input, partial.input))) {
    return unboundCase(id, 'duplicate', partial)
  }
  seen.push({ testName, input: partial.input })
  const bound = bindCase({ input: partial.input, testName, providers })
  return {
    id,
    test: bound.run === null ? testName : bound.test,
    input: partial.input,
    expected: partial.expected,
    before: bound.before,
    run: bound.run
  }
}

/**
 * Freeze the machine-checkable acceptance cases of one fix round.
 *
 * The caller passes the real `slice.checks` entry the review judged (the check *before* the fix) and
 * the Slice's full verification list. Everything read from there is plugin-written evidence of a real
 * command run; a model summary, a log and a reused record are not accepted as pre-fix evidence. The
 * result is plain JSON, so the integrator can store it as-is (for example on the round record) and pass
 * it back to `assessCases` after the fix.
 *
 * Only open issues of the source check's part that carry a non-empty `repair.cases` list are frozen.
 * Cases that cannot be bound are kept with `before.problem` set: dropping them would hide a Reviewer's
 * assertion, and assessment has to report such an issue as pending instead.
 * @param options - `{ issues, check, verifications }`: stored issue records (with `repair.cases`), the
 *   source `slice.checks` entry and the full `slice.verifications` list
 * @returns `{ v, part, check, commit, patchSha256, cases }`, JSON-serializable
 */
export function freezeCases({ issues = [], check = null, verifications = [] } = {}) {
  const checkUsable = isPlainObject(check) && Number.isInteger(check.n) && check.n >= 1
  const part = textOrNull(check?.part)
  const providers = []
  if (checkUsable && check.skipped !== true && check.unbased !== true && check.stopped !== true) {
    for (const record of Array.isArray(verifications) ? verifications : []) {
      if (!trustedRecordOf(record, check)) continue
      const provider = sourceProviderOf(record)
      if (provider !== null) providers.push(provider)
    }
  }
  const frozen = {
    v: FROZEN_VERSION,
    part,
    check: checkUsable ? check.n : null,
    commit: typeof check?.commit === 'string' && check.commit !== '' ? check.commit : null,
    patchSha256: typeof check?.patchSha256 === 'string' && check.patchSha256 !== '' ? check.patchSha256 : null,
    cases: []
  }
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!isPlainObject(issue)) continue
    const id = textOf(issue.id)
    if (id === '') continue
    // A closed or answered issue is not a fix-round item any more; freezing it could only resurrect it.
    if (issue.status === 'closed' || issue.question === true) continue
    // Only the current part can be closed by this round's check. Without a usable source check the part
    // cannot be compared, so every named issue stays visible as pending.
    if (checkUsable && textOrNull(issue.part) !== part) continue
    const repair = isPlainObject(issue.repair) ? issue.repair : null
    const cases = Array.isArray(repair?.cases) ? repair.cases : []
    if (cases.length === 0) continue
    const room = OBSERVATION_LIMITS.casesPerCheck - frozen.cases.length
    if (cases.length > OBSERVATION_LIMITS.casesPerIssue || cases.length > room) {
      // A group is never frozen in part: a truncated matrix would drop assertions while still looking
      // complete. Mark the whole issue pending instead. Once the round is full it is left out entirely,
      // which can never be machine-closed either, and the marker itself never pushes the round past the cap.
      if (room > 0) frozen.cases.push(unboundCase(id, 'too-many-cases'))
      continue
    }
    const sourceProblem = providers.length === 0 ? 'source-check' : null
    const seen = []
    for (const value of cases) {
      if (sourceProblem !== null) {
        // The source check itself cannot seed any case: keep the issue visible as pending.
        const readable = (key) => isPlainObject(value) && Object.hasOwn(value, key)
          && boundedValueOf(value[key]).problem === null
        frozen.cases.push(unboundCase(id, sourceProblem, {
          test: typeof value?.test === 'string' ? textOf(value.test) || null : null,
          input: readable('input') ? cloneJson(value.input) : null,
          expected: readable('expected') ? cloneJson(value.expected) : null
        }))
        continue
      }
      frozen.cases.push(frozenCaseOf({ id, value, providers, seen }))
    }
  }
  return frozen
}

/** Whether one check may be assessed at all: newer check of the same part with a real snapshot. */
function assessmentGateOf(frozen, check) {
  if (!isPlainObject(frozen) || frozen.v !== FROZEN_VERSION) return false
  if (!Number.isInteger(frozen.check) || frozen.check < 1) return false
  if (!isPlainObject(check) || !Number.isInteger(check.n) || check.n <= frozen.check) return false
  if (check.skipped === true || check.unbased === true || check.stopped === true) return false
  if (textOrNull(check.part) !== textOrNull(frozen.part)) return false
  if (typeof check.commit !== 'string' || check.commit === '') return false
  return typeof check.patchSha256 === 'string' && check.patchSha256 !== ''
}

/** The eligible set the caller (never the model) decided: `true`, or a list of issue ids. */
function eligibleSetOf(eligible) {
  if (eligible === true) return { all: true, ids: new Set() }
  const ids = new Set((Array.isArray(eligible) ? eligible : [])
    .filter((item) => typeof item === 'string' && item !== ''))
  return { all: false, ids }
}

/** Whether a record's settings block still names the frozen command's settings, `inputs` included. */
function settingsMatch(settings, run) {
  if (settings.timeoutMinutes !== run.timeoutMinutes) return false
  if (!sameJson(settings.inputs, run.inputs)) return false
  if (settings.inputsDigest !== run.inputsDigest) return false
  return settings.environmentDigest === run.environmentDigest
}

/**
 * The current-check observation of one frozen case, or null when no single trustworthy line shows it.
 * A changed command identity, a changed validation basis (settings or `inputs` content), another snapshot
 * or a provider with problems is not a "wrong value": it is no evidence, so the case goes to review.
 * @param options - `{ check, verifications, test, run, input }`
 * @returns `{ actual }` or null
 */
function currentObservationOf({ check, verifications, test, run, input }) {
  const candidates = []
  for (const record of Array.isArray(verifications) ? verifications : []) {
    if (!trustedRecordOf(record, check)) continue
    if (record.name !== test || record.command !== run.command || record.cwd !== run.cwd) continue
    const provider = observationProviderOf(record)
    if (provider === null) continue
    const settings = settingsOf(record.observations)
    if (settings === null || !settingsMatch(settings, run)) continue
    candidates.push(provider)
  }
  if (candidates.length !== 1) return null
  const provider = candidates[0]
  if (provider.problems.length > 0) return null
  const hits = provider.lines.filter((line) => sameJson(line.input, input))
  return hits.length === 1 ? { actual: hits[0].actual } : null
}

/**
 * The verdict of one frozen case against a later check. A machine verdict needs a real pre-fix mismatch:
 * without trustworthy evidence that this very assertion failed before the fix, a later value proves
 * nothing and the case stays `pending`. `failed` then means the value still does not match; `passed`
 * additionally requires the whole check to be green.
 * @param options - `{ item, check, verifications }`
 * @returns `'passed' | 'failed' | 'pending'`
 */
function caseVerdictOf({ item, check, verifications }) {
  if (!isPlainObject(item)) return 'pending'
  if (!Object.hasOwn(item, 'input') || !Object.hasOwn(item, 'expected')) return 'pending'
  if (typeof item.test !== 'string' || item.test === '') return 'pending'
  const run = item.run
  if (!isPlainObject(run) || run.name !== item.test) return 'pending'
  if (typeof run.command !== 'string' || run.command === '' || typeof run.cwd !== 'string' || run.cwd === '') return 'pending'
  if (!Number.isInteger(run.timeoutMinutes) || run.timeoutMinutes < 1) return 'pending'
  const before = item.before
  const found = currentObservationOf({
    check, verifications, test: item.test, run, input: item.input
  })
  if (found === null) return 'pending'
  // The same assertion has to be failing before the fix: an already matching value proves nothing, and
  // without that evidence a later mismatch is not attributable to this fix round either.
  const beforeMismatch = isPlainObject(before) && before.observed === true && before.problem === null
    && Object.hasOwn(before, 'actual') && !sameJson(before.actual, item.expected)
  if (!beforeMismatch) return 'pending'
  if (!sameJson(found.actual, item.expected)) return 'failed'
  return check.passed === true ? 'passed' : 'pending'
}

/**
 * Assess the frozen cases against the check the fix produced.
 *
 * The caller passes the frozen record back exactly as stored, the real `slice.checks` entry of the
 * post-fix check, the Slice's full verification list, and the eligibility the plugin decided (`true`
 * for every issue, or the issue ids this check may close without a reviewer). The model never decides
 * eligibility and never supplies values.
 * @param options - `{ frozen, check, verifications, eligible }`
 * @returns `{ passed, failed, pending }`: issue id arrays; an issue appears in exactly one group. An
 *   issue the caller did not declare eligible is always `pending` - a machine failure may never send a
 *   Fixer back on its own. Otherwise `failed` wins over `pending`, which wins over `passed`
 */
export function assessCases({ frozen = null, check = null, verifications = [], eligible = false } = {}) {
  const groups = { passed: [], failed: [], pending: [] }
  const casesById = new Map()
  for (const item of Array.isArray(frozen?.cases) ? frozen.cases : []) {
    if (!isPlainObject(item)) continue
    const id = textOf(item.id)
    if (id === '') continue
    if (!casesById.has(id)) casesById.set(id, [])
    casesById.get(id).push(item)
  }
  if (casesById.size === 0) return groups
  if (!assessmentGateOf(frozen, check)) {
    groups.pending = [...casesById.keys()]
    return groups
  }
  const eligibility = eligibleSetOf(eligible)
  for (const [id, cases] of casesById) {
    let failed = false
    let pending = false
    for (const item of cases) {
      const verdict = caseVerdictOf({ item, check, verifications })
      if (verdict === 'failed') {
        failed = true
        break
      }
      if (verdict === 'pending') pending = true
    }
    // Eligibility is the plugin's decision, never the model's: an item this check may not machine-close
    // goes to a targeted review whether its value matches or not. No verdict may send a Fixer back for
    // an item the plugin has not declared eligible.
    if (!eligibility.all && !eligibility.ids.has(id)) groups.pending.push(id)
    else if (failed) groups.failed.push(id)
    else if (pending) groups.pending.push(id)
    else groups.passed.push(id)
  }
  return groups
}
