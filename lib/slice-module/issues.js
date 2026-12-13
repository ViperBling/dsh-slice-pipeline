/**
 * Review results: check the shape the Reviewer wrote, give every finding a stable number, take the
 * previous round's outcome back into the issue list, and decide what the Slice does next. The rule
 * that matters most is that a must-fix problem has to be proved by the Lead before it costs a fix
 * round: a round that still has a blocker leaves the Slice in `verifying`, and only the blockers the
 * Lead reproduced open the next fix round. A blocker nobody could judge - no trigger path, no failure
 * condition that can be called true or false, or no word on whether it continues an earlier problem -
 * becomes a question instead and is never verified. A blocker that says it continues an issue already
 * closed is marked out on the checklist - that is the shape a review loop takes (fix A, find A' a
 * little deeper) - but the mark never stops the Slice: the Lead refutes it if it cannot be run again.
 * The entrance a problem came in through (`entry`) and how far the plugin can actually get with it
 * (`reachability`) travel with the issue as clues for that verification, never as reasons to stop the
 * Slice or to close the problem by themselves.
 *
 * A yellow problem does not cost a fix round by default: it goes to the module backlog unless it
 * explicitly continues the root of a blocker that is still open (`continues` pointing either way
 * between the two issues). A blocker the Lead could not run at all is kept as `unverified` instead of
 * being turned into a pass or a refutation: it is a real unresolved item, so it goes to the backlog
 * with the reason the Lead could not run it, and the report has to say so.
 */

import { usageKey, usageOf } from './budget.js'
import { repairOf } from './convergence.js'

const SEVERITIES = ['red', 'yellow', 'green']
const CATEGORIES = ['bug', 'performance', 'architecture', 'hard-rule', 'over-fix', 'id-leak', 'contract', 'other']
const ANSWERS = ['safe', 'issue', 'unknown']
const PREVIOUS_STATUS = ['resolved', 'unresolved', 'refute-accepted', 'refute-rejected']
const MUST_FIX_CATEGORIES = ['hard-rule', 'over-fix', 'id-leak']
/** How many entries of the Reviewer's unverified data one round keeps, and how long one entry may be. */
const UNCERTAIN_LIMIT = 50
const UNCERTAIN_CHARS = 600
/** The fields worth reading out of an object the Reviewer wrote instead of a sentence. */
const UNCERTAIN_KEYS = ['issue', 'reason', 'summary', 'detail', 'evidence', 'file', 'entry', 'reachability', 'item', 'note', 'id']
/**
 * The real entrances a problem can come in through. The list is kept with the issue as one clue for
 * the verification step: a blocker that names none of them, or names something else, tells the Lead
 * where it has to look first. Neither missing nor malformed entrances change what happens next - the
 * Lead proves or refutes the problem by running it, not by reading this field.
 */
export const ENTRY_KINDS = ['tool-action', 'teammate-receipt', 'external-result', 'user-input', 'existing-data']
/**
 * How far the plugin actually gets with a problem: called the normal way, only under one named
 * combination of data and state, only after breaking a stated precondition, or never at all. Kept with
 * the issue as a second clue for the verification, telling the Lead which problem to run first and
 * which one is worth refuting. No value decides anything on its own: a `contrived` problem still has to
 * be run by the Lead before it can be closed, and an `unreachable` one is not closed by the field.
 */
export const REACHABILITY_KINDS = ['certain', 'conditional', 'contrived', 'unreachable']
/** The three parts a failure condition needs before anybody can tell it apart from a guess. */
const FAILURE_KEYS = ['when', 'actual', 'expected']

/** Which severity bucket a finding is filed under; questions always go last. */
const BUCKET = { red: 0, mustFix: 1, yellow: 2, green: 3, question: 4 }

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether an object carries one own property, so a missing field is not read as a written `null`. */
function hasOwn(value, key) {
  return value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Text with runs of whitespace collapsed, so a quoted question matches the one in the checklist. */
function normalizedText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * One entry of the Reviewer's unverified data as a readable summary. A string is kept as written; an
 * object is read through its known fields so the report says what the Reviewer could not verify instead
 * of dropping it; anything else falls back to its JSON text. Very long entries are cut rather than
 * refused: losing a summary line is recoverable, losing the whole round is not.
 * @param value - one entry of `review.unknown` / `review.unverifiable`
 * @returns the summary sentence, or `''` when there is nothing to say
 */
function uncertainTextOf(value) {
  if (typeof value === 'string') return normalizedText(value).slice(0, UNCERTAIN_CHARS)
  if (value === null || value === undefined) return ''
  if (isPlainObject(value)) {
    const parts = []
    for (const key of UNCERTAIN_KEYS) {
      const text = normalizedText(value[key])
      if (text === '') continue
      parts.push(`${key}：${text}`)
    }
    if (parts.length > 0) return parts.join('；').slice(0, UNCERTAIN_CHARS)
    try {
      return JSON.stringify(value).slice(0, UNCERTAIN_CHARS)
    } catch {
      return ''
    }
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/**
 * The Reviewer's own record of what could not be checked, kept as readable summaries on the round. The
 * two lists are read separately because they mean different things: `unknown` is an answer the Reviewer
 * refused to call safe, `unverifiable` is material the Reviewer could not reach. A checklist answer of
 * `unknown` is the same admission, so its question and note travel into the first list. Neither list is
 * a pass and neither is a refutation, so both have to reach the report.
 * @param review - parsed review result, or a stored review record
 * @returns `{ unknown: string[], unverifiable: string[] }`
 */
export function reviewUncertaintiesOf(review) {
  const summarize = (value) => {
    if (value === null || value === undefined) return []
    const list = Array.isArray(value) ? value : [value]
    return list.slice(0, UNCERTAIN_LIMIT).map(uncertainTextOf).filter((text) => text !== '')
  }
  const fromChecklist = (Array.isArray(review?.checklist) ? review.checklist : [])
    .filter((item) => isPlainObject(item) && item.answer === 'unknown' && textOf(item.item) !== '')
    .slice(0, UNCERTAIN_LIMIT)
    .map((item) => {
      const note = textOf(item.note)
      return note === '' ? `清单问题「${textOf(item.item)}」答了 unknown` : `清单问题「${textOf(item.item)}」答了 unknown：${note}`
    })
  return {
    unknown: [...new Set([...summarize(review?.unknown), ...fromChecklist])].slice(0, UNCERTAIN_LIMIT),
    unverifiable: summarize(review?.unverifiable)
  }
}

/**
 * Whether a finding's `checkItem` points at checklist item number `position`: either that number or
 * the question text itself, which a Reviewer may quote inside a longer note.
 * @param checkItem - the finding's checkItem value
 * @param itemText - the checklist question
 * @param position - 1-based position of the checklist item
 * @returns true when the finding says which question it answers
 */
function checkItemPointsAt(checkItem, itemText, position) {
  const value = normalizedText(checkItem)
  if (value === '') return false
  const onlyNumber = /^(?:第\s*)?(\d+)\s*(?:条|项|个)?$/.exec(value)
  if (onlyNumber !== null) return Number(onlyNumber[1]) === position
  const wanted = normalizedText(itemText)
  if (wanted === '') return false
  return value === wanted || (wanted.length >= 8 && value.includes(wanted)) || (value.length >= 8 && wanted.includes(value))
}

/**
 * Problem text of an optional field that may only be a string or null; null when it is fine. The
 * `checkItem` may also be a number, because the task book tells the Reviewer that writing the
 * checklist number is enough.
 */
function optionalTextFieldProblem(finding, key) {
  const value = finding?.[key]
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return null
  if (key === 'checkItem' && Number.isInteger(value)) return null
  return `${key} 必须是一段文字`
}

/** Whether a finding is a must-fix problem regardless of its severity. */
export function isMustFix(finding) {
  return MUST_FIX_CATEGORIES.includes(finding?.category)
}

/**
 * The failure condition of a finding as three strings. A missing or malformed object reads as three
 * empty strings, so the question check and the stored issue always look at the same value.
 * @param finding - one finding of the review result
 * @returns `{ when, actual, expected }`
 */
function failureConditionOf(finding) {
  const value = finding?.failureCondition
  if (!isPlainObject(value)) return { when: '', actual: '', expected: '' }
  return { when: textOf(value.when), actual: textOf(value.actual), expected: textOf(value.expected) }
}

/** The parts of a failure condition that are missing; an empty list means it can be judged. */
function missingFailureParts(finding) {
  const condition = failureConditionOf(finding)
  return FAILURE_KEYS.filter((key) => condition[key] === '')
}

/**
 * The issue id a finding says it continues, or null. An empty string says nothing, so it reads as no
 * continuation; whether the field was written at all is a separate question.
 */
function continuesOf(finding) {
  const value = finding?.continues
  if (typeof value !== 'string') return null
  return textOf(value) || null
}

/** Whether the finding says in so many words whether it continues an earlier problem. */
function statesContinues(finding) {
  const value = finding?.continues
  return value === null || (typeof value === 'string' && textOf(value) !== '')
}

/**
 * One clue field read as one of the listed kinds: trimmed, case-insensitive, and null for anything the
 * list does not cover. A clue never decides anything, so a kind written with another capitalisation is
 * read as the kind the Reviewer meant instead of as a missing one, and a value outside the list reads
 * exactly like a missing one: the checklist says the Reviewer did not write it, instead of inventing a
 * kind nobody chose.
 * @param value - the raw field the Reviewer wrote
 * @param kinds - the allowed kinds
 * @returns the kind, or null
 */
function kindOf(value, kinds) {
  const text = textOf(value).toLowerCase()
  return kinds.includes(text) ? text : null
}

/**
 * The reachability a finding states, or null when it wrote nothing or a value outside the four.
 * @param finding - one finding of the review result
 * @returns one of `REACHABILITY_KINDS`, or null
 */
function reachabilityOf(finding) {
  return kindOf(finding?.reachability, REACHABILITY_KINDS)
}

/**
 * The entrance a problem came in through, or null when the Reviewer wrote nothing usable. The five
 * entrances are clues for the verification, so a value outside the list is kept out of the record
 * instead of stopping the round.
 * @param finding - one finding of the review result
 * @returns one of `ENTRY_KINDS`, or null
 */
function entryOf(finding) {
  return kindOf(finding?.entry, ENTRY_KINDS)
}

/** Whether a finding is a blocker: red or must-fix, whatever the Reviewer called it. */
function isBlockerFinding(finding) {
  return finding?.severity === 'red' || isMustFix(finding)
}

/**
 * Why a blocker is filed as a question instead of a fix, in the words the Lead reads back from the
 * issue list: an empty string when nothing required is missing.
 * @param finding - one finding of the review result
 * @returns the reasons, joined with `；`
 */
function questionReasonOf(finding) {
  if (!isBlockerFinding(finding)) return ''
  const reasons = []
  if (textOf(finding?.triggerPath) === '') reasons.push('缺 triggerPath（走到哪段代码、出什么错）')
  const missing = missingFailureParts(finding)
  if (missing.length > 0) reasons.push(`failureCondition 缺 ${missing.join('、')}（要能判真假，不能只写风险）`)
  if (!statesContinues(finding)) reasons.push('没有显式写 continues（是延续就写编号，不是就写 null）')
  return reasons.join('；')
}

/** Whether a finding is a question instead of a fix: a blocker nobody could judge or follow up. */
export function isQuestion(finding) {
  return questionReasonOf(finding) !== ''
}

/**
 * Check one review result against the package that was handed out. Every problem is collected so
 * the Lead can send the whole list back to the same Reviewer at once.
 * @param review - parsed review JSON
 * @param options - `{ expectedPrevious, checklistSize }`; `expectedPrevious` lists the issue ids the
 *   previous round sent to the fix step
 * @returns `string[]` of what is missing or wrong; an empty list means the result is usable
 */
export function validateReview(review, { expectedPrevious, checklistSize } = {}) {
  const problems = []
  if (!isPlainObject(review)) return ['审查结果必须是一个对象']
  const checklist = review.checklist
  // A finding can point at the question it answers; an `issue` answer without such a finding would
  // otherwise be counted as answered and then dropped, because only findings become issues.
  const checkItems = Array.isArray(review.findings)
    ? review.findings.filter((finding) => isPlainObject(finding)).map((finding) => normalizedText(finding.checkItem))
    : []
  if (!Array.isArray(checklist)) {
    problems.push('缺少 checklist（要逐个回答的问题列表）')
  } else if (Number.isInteger(checklistSize) && checklist.length !== checklistSize) {
    problems.push(`checklist 有 ${checklist.length} 条，材料包里要回答的问题有 ${checklistSize} 条，条数对不上`)
  } else {
    checklist.forEach((item, index) => {
      if (!isPlainObject(item)) {
        problems.push(`checklist 第 ${index + 1} 条必须是对象`)
        return
      }
      const itemText = textOf(item.item)
      if (itemText === '') problems.push(`checklist 第 ${index + 1} 条缺少 item`)
      if (!ANSWERS.includes(item.answer)) problems.push(`checklist 第 ${index + 1} 条的 answer 必须是 safe、issue 或 unknown`)
      if (item.answer === 'issue' && itemText !== '') {
        const backed = checkItems.some((checkItem) => checkItemPointsAt(checkItem, itemText, index + 1))
        if (!backed) {
          problems.push(`checklist 第 ${index + 1} 条答了 issue，但 findings 里没有一条的 checkItem 指向它；要在那条 finding 的 checkItem 里写这一条的序号或原文`)
        }
      }
    })
  }
  const expected = Array.isArray(expectedPrevious) ? expectedPrevious.filter((id) => typeof id === 'string') : []
  if (expected.length > 0) {
    const previous = review.previous
    if (!Array.isArray(previous)) {
      problems.push(`第 2 轮起必须给出 previous（上一轮每个问题编号的状态），缺 ${expected.join('、')}`)
    } else {
      const seen = new Set()
      for (const entry of previous) {
        if (!isPlainObject(entry)) continue
        const id = textOf(entry.id)
        if (id !== '') seen.add(id)
        // Extra entries are harmless: a Reviewer may also report on issues that were not sent to
        // the fix step. Only the coverage of the sent ids is checked.
        if (!PREVIOUS_STATUS.includes(entry.status)) {
          problems.push(`previous 里 ${id || '有一条'} 的 status 必须是 ${PREVIOUS_STATUS.join('、')} 之一`)
        }
        if (textOf(entry.evidence) === '') problems.push(`previous 里 ${id || '有一条'} 缺少 evidence`)
      }
      const missing = expected.filter((id) => !seen.has(id))
      if (missing.length > 0) problems.push(`previous 没有覆盖这些问题：${missing.join('、')}`)
    }
  }
  const findings = review.findings
  if (!Array.isArray(findings)) {
    problems.push('缺少 findings 列表（没有问题也要给空数组）')
  } else {
    findings.forEach((finding, index) => {
      const where = `findings 第 ${index + 1} 条`
      if (!isPlainObject(finding)) {
        problems.push(`${where} 必须是对象`)
        return
      }
      if (!SEVERITIES.includes(finding.severity)) problems.push(`${where} 的 severity 必须是 red、yellow 或 green`)
      if (!CATEGORIES.includes(finding.category)) problems.push(`${where} 的 category 不在允许的类别里`)
      // `entry` never decides what happens next, and a value that is not even text cannot be read as a
      // clue either: it is reported as a hint by `clueNotesOf` instead of sending the whole round back.
      for (const key of ['triggerPath', 'checkItem', 'file']) {
        const problem = optionalTextFieldProblem(finding, key)
        if (problem !== null) problems.push(`${where} 的 ${problem}`)
      }
      for (const key of ['issue', 'impact', 'fix']) {
        if (textOf(finding[key]) === '') problems.push(`${where} 缺少 ${key}`)
      }
      if ((finding.severity === 'red' || finding.severity === 'yellow') && textOf(finding.evidence) === '') {
        problems.push(`${where} 是 ${finding.severity}，必须给 evidence`)
      }
    })
  }
  if (review.unverifiable !== undefined && !Array.isArray(review.unverifiable)) {
    problems.push('unverifiable 必须是列表（每项写清查不到什么，可以是字符串或对象）')
  }
  if (review.unknown !== undefined && review.unknown !== null
    && !Array.isArray(review.unknown) && !isPlainObject(review.unknown) && typeof review.unknown !== 'string') {
    problems.push('unknown 必须是列表或对象（写清哪条没能判定），不能是布尔值之类的占位')
  }
  return problems
}

/**
 * The clue fields of a review result the checklist cannot use. The entrance a problem came in through
 * and how far the plugin actually gets with it are clues for the Lead's own verification, never a
 * reason to send the round back, so a missing or malformed one only becomes a hint. Only blockers are
 * reported: a green finding never travels to the verification checklist.
 * @param review - parsed review JSON
 * @returns `string[]` of hints; an empty list means every clue could be read
 */
export function clueNotesOf(review) {
  const findings = Array.isArray(review?.findings) ? review.findings.filter((item) => isPlainObject(item)) : []
  const notes = []
  findings.forEach((finding, index) => {
    if (!isBlockerFinding(finding)) return
    const where = `findings 第 ${index + 1} 条`
    const entry = finding?.entry
    if (entry === undefined || entry === null) {
      notes.push(`${where} 没写 entry（问题从哪个入口进来的）；只是线索，不影响收件，核实清单会标出来`)
    } else if (entryOf(finding) === null) {
      notes.push(`${where} 的 entry 写的是 ${JSON.stringify(entry)}，不在五个入口里（${ENTRY_KINDS.join('、')}）；只是线索，不影响收件`)
    }
    const reachability = finding?.reachability
    if (reachability === undefined || reachability === null) {
      notes.push(`${where} 没写 reachability（插件自己能不能走到）；只是线索，不影响收件，核实清单会标出来`)
    } else if (kindOf(reachability, REACHABILITY_KINDS) === null) {
      notes.push(`${where} 的 reachability 写的是 ${JSON.stringify(reachability)}，不在四档里（${REACHABILITY_KINDS.join('、')}）；只是线索，不影响收件`)
    }
  })
  return notes
}

/** Number of the bucket a finding belongs to. */
function bucketOf(finding) {
  if (isQuestion(finding)) return BUCKET.question
  if (finding?.severity === 'red') return BUCKET.red
  if (isMustFix(finding)) return BUCKET.mustFix
  if (finding?.severity === 'yellow') return BUCKET.yellow
  return BUCKET.green
}

/**
 * Turn findings into numbered issues. Order: red (not a question), must-fix, yellow, green, and the
 * questions last; findings inside one bucket keep the Reviewer's order.
 * @param findings - findings from the review result
 * @param options - `{ partId, round }`; the id becomes `<partId>-R<round>-<n>`
 * @returns the numbered issues
 */
export function classifyFindings(findings, { partId, round } = {}) {
  const list = (Array.isArray(findings) ? findings : []).filter((item) => isPlainObject(item))
  const decorated = list.map((finding, index) => ({ finding, index, bucket: bucketOf(finding) }))
  decorated.sort((left, right) => (left.bucket - right.bucket) || (left.index - right.index))
  return decorated.map((item, position) => {
    const finding = item.finding
    const question = isQuestion(finding)
    const repair = repairOf(finding.repair)
    const issue = {
      id: `${String(partId ?? '')}-R${String(round ?? 1)}-${position + 1}`,
      part: partId ?? null,
      round: Number.isInteger(round) ? round : 1,
      severity: finding.severity,
      category: finding.category,
      mustFix: isMustFix(finding) ? finding.category : null,
      question,
      file: textOf(finding.file) || null,
      line: Number.isInteger(finding.line) ? finding.line : null,
      issue: textOf(finding.issue),
      impact: textOf(finding.impact),
      fix: textOf(finding.fix),
      evidence: textOf(finding.evidence),
      triggerPath: textOf(finding.triggerPath) || null,
      failureCondition: failureConditionOf(finding),
      continues: continuesOf(finding),
      whyNotClosed: textOf(finding.whyNotClosed),
      // Which entrance the problem came in through, as one of the five; null when the Reviewer wrote
      // nothing or something the list does not cover, which the verification checklist points out.
      entry: entryOf(finding),
      // How far the plugin can actually get with it, as one of the four levels; null when the Reviewer
      // wrote nothing usable, which the checklist points out the same way as a missing entrance.
      reachability: reachabilityOf(finding),
      // The reason a blocker was filed as a question is kept on the record: the Lead has to be able to
      // read back what the Reviewer failed to say without opening the review result again.
      questionReason: question ? questionReasonOf(finding) : null,
      checkItem: normalizedText(finding.checkItem) || null,
      status: question ? 'question' : 'open',
      attempts: 0,
      disputes: 0,
      replies: [],
      verdicts: [],
      outcome: null
    }
    // The root-cause package is a new-protocol field. An old finding that never wrote one keeps the old
    // issue shape exactly (the key is absent, not null), so old records and task books are not rewritten.
    if (repair !== null || hasOwn(finding, 'repair')) issue.repair = repair
    return issue
  })
}

/**
 * Round in which the Reviewer gave a verdict: the option wins; otherwise the issue's own round plus
 * the non-closing verdicts it already carries, because each review round after the issue was found
 * hands it exactly one verdict.
 * @param issue - the stored issue the verdict belongs to
 * @param round - explicit round number from the caller, or undefined
 * @returns the round number, or null when it cannot be told
 */
function verdictRoundOf(issue, round) {
  if (Number.isInteger(round)) return round
  if (!Number.isInteger(issue?.round)) return null
  const attempts = Number.isInteger(issue.attempts) ? issue.attempts : 0
  const disputes = Number.isInteger(issue.disputes) ? issue.disputes : 0
  return issue.round + attempts + disputes + 1
}

/**
 * Apply the previous round's statuses to the stored issues. The Reviewer's reason for each verdict
 * is kept on the issue, so the next fix round can hand it back instead of only the original report.
 * A root-cause package handed over on an unresolved `previous` entry travels with the verdict, so the
 * same-root policy and the next fix book can still read the last constraint; a verdict that is voided
 * later is dropped together with its package and never leaves stale guidance behind.
 * @param issues - stored issues
 * @param previous - the `previous` list from the review result
 * @param options - `{ round }`; the round the verdicts belong to
 * @returns a new issue list
 */
export function applyPrevious(issues, previous, { round } = {}) {
  const list = Array.isArray(previous) ? previous : []
  const byId = new Map()
  for (const entry of list) {
    if (!isPlainObject(entry)) continue
    const id = textOf(entry.id)
    if (id !== '') byId.set(id, entry)
  }
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    const entry = byId.get(issue?.id)
    if (entry === undefined) return issue
    const next = { ...issue }
    const verdicts = Array.isArray(issue.verdicts) ? issue.verdicts : []
    const verdict = {
      round: verdictRoundOf(issue, round),
      status: entry.status,
      evidence: textOf(entry.evidence)
    }
    // Only a previous entry that really carries a package writes one; old verdicts keep their old shape.
    const repair = repairOf(entry.repair)
    if (repair !== null || hasOwn(entry, 'repair')) verdict.repair = repair
    next.verdicts = [...verdicts, verdict]
    if (entry.status === 'resolved') {
      next.status = 'closed'
      next.outcome = 'fixed'
    } else if (entry.status === 'unresolved') {
      next.status = 'open'
      next.attempts = (Number.isInteger(issue.attempts) ? issue.attempts : 0) + 1
    } else if (entry.status === 'refute-accepted') {
      next.status = 'closed'
      next.outcome = 'refute-accepted'
    } else if (entry.status === 'refute-rejected') {
      next.status = 'open'
      next.disputes = (Number.isInteger(issue.disputes) ? issue.disputes : 0) + 1
    }
    return next
  })
}

/**
 * The ending one Reviewer verdict leaves on an issue, exactly as `applyPrevious` writes it.
 * @param verdict - one stored verdict entry
 * @returns `{ status, outcome }`, or null when the status is not one this version can replay
 */
function endingOfVerdict(verdict) {
  if (verdict?.status === 'resolved') return { status: 'closed', outcome: 'fixed' }
  if (verdict?.status === 'refute-accepted') return { status: 'closed', outcome: 'refute-accepted' }
  if (verdict?.status === 'unresolved') return { status: 'open', outcome: null }
  if (verdict?.status === 'refute-rejected') return { status: 'open', outcome: null }
  return null
}

/** Endings a Reviewer verdict produced; every other ending came from another action and is left alone. */
const VERDICT_OUTCOMES = ['fixed', 'refute-accepted']

/** Whether the ending an issue carries now is the one a Reviewer verdict gave it. */
function endingCameFromVerdict(issue) {
  if (issue?.outcome === null || issue?.outcome === undefined) {
    return issue?.status === 'open' || issue?.status === 'question'
  }
  return VERDICT_OUTCOMES.includes(issue.outcome)
}

/**
 * Whether the verification verdict on an issue belongs to a round that was voided.
 * @param issue - one stored issue
 * @param roundWasVoided - `(issue, round)` predicate of the caller
 * @returns true when the issue carries a conclusion of a void round
 */
function verifyVerdictVoided(issue, roundWasVoided) {
  return Number.isInteger(issue?.verifyRound) && roundWasVoided(issue, issue.verifyRound)
}

/**
 * Whether a machine closure on this issue was proved in a round that was voided. The closure is only
 * reversed when it is really the machine's own: same part, same `closedRound` and `closedBy === 'machine'`.
 * A round number alone is not enough - a hand-made closure of the same round, another part, or an older
 * record without the machine markers must keep its ending byte for byte.
 * @param issue - one stored issue
 * @param roundWasVoided - `(issue, round)` predicate of the caller
 * @returns true when the machine closure of a void round has to be taken back
 */
function machineClosureVoided(issue, roundWasVoided) {
  if (issue?.status !== 'closed' || issue?.closedBy !== 'machine') return false
  return Number.isInteger(issue?.closedRound) && roundWasVoided(issue, issue.closedRound)
}

/**
 * Undo everything a void review round did to the issues, so the record reads like the round never
 * happened: its verdicts are dropped, the counters they raised come back down, and the `status` /
 * `outcome` an issue carries is rebuilt from the verdicts that still count. A machine closure of a
 * problem proved in that very round is taken back too: the proof was made against the snapshot the void
 * round replaced, so neither the `closed` status nor its `machineCheck` may survive. That reversal lives
 * here instead of in each caller, so the review void path and the evidence send-back path cannot disagree
 * about a problem an old proof still claims to have settled. Without this a void round keeps one dispute
 * or one attempt on an older problem, and a second round then stops the flow two rounds early or reports
 * an ending the history table never agreed to.
 * @param issues - stored issues of the Slice
 * @param voidedRounds - `[{ part, round }]` the rounds that were voided
 * @returns a new issue list; issues untouched by those rounds are returned as they are
 */
export function rollbackVoidedRounds(issues, voidedRounds) {
  const voided = (Array.isArray(voidedRounds) ? voidedRounds : [])
    .filter((item) => Number.isInteger(item?.round))
  if (voided.length === 0) return Array.isArray(issues) ? issues : []
  const roundWasVoided = (issue, round) => Number.isInteger(round)
    && voided.some((item) => item.round === round && (item.part ?? null) === (issue?.part ?? null))
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
    const dropped = verdicts.filter((verdict) => roundWasVoided(issue, verdict?.round))
    // A verification verdict the void round wrote describes code that is gone just like the round does.
    const verifyVoided = verifyVerdictVoided(issue, roundWasVoided)
    // The arbitration package of a void round answers a review that no longer exists; dropping it keeps
    // latestRepairOf from handing the next round a conclusion the record never agreed to.
    const arbitratedVoided = isPlainObject(issue?.arbitratedRepair)
      && Number.isInteger(issue.arbitratedRepair.round)
      && roundWasVoided(issue, issue.arbitratedRepair.round)
    // A machine closure carries no verdict of its own, so it must be checked on its own: waiting for a
    // dropped verdict would leave the old proof behind whenever the round only closed a problem.
    const machineVoided = machineClosureVoided(issue, roundWasVoided)
    if (dropped.length === 0 && !verifyVoided && !arbitratedVoided && !machineVoided) return issue
    const kept = verdicts.filter((verdict) => !roundWasVoided(issue, verdict?.round))
    const next = { ...issue, verdicts: kept }
    if (arbitratedVoided) delete next.arbitratedRepair
    // The counters only ever move together with a verdict, so the void round's own verdicts are the
    // exact amount to take back. Reading it as a delta keeps whatever a record carried from before.
    const lost = (status) => dropped.filter((verdict) => verdict?.status === status).length
    next.attempts = Math.max(0, (Number.isInteger(issue?.attempts) ? issue.attempts : 0) - lost('unresolved'))
    next.disputes = Math.max(0, (Number.isInteger(issue?.disputes) ? issue.disputes : 0) - lost('refute-rejected'))
    if (verifyVoided) {
      for (const key of ['verifyResult', 'verifyEvidence', 'verifyRound', 'verifiedAt']) delete next[key]
    }
    if (endingCameFromVerdict(issue) || (verifyVoided && issue?.outcome === 'refuted-by-verify')) {
      const last = kept.length > 0 ? kept[kept.length - 1] : null
      const ending = endingOfVerdict(last)
      if (ending === null) {
        next.status = issue?.question === true ? 'question' : 'open'
        next.outcome = null
      } else {
        next.status = ending.status
        next.outcome = ending.outcome
      }
    }
    if (machineVoided) {
      // The proof was measured against the snapshot the void round replaced: reopen the problem and clear
      // every mark of that closure, keeping whatever verification conclusion the issue still carries.
      next.status = 'open'
      next.outcome = null
      next.closedBy = null
      next.closedAt = null
      next.closedRound = null
      next.machineCheck = null
    }
    return next
  })
}

/** Whether an issue still needs a fix: open, not a question, red / must-fix or a yellow problem. */
function needsFix(issue) {
  return issue?.status === 'open' && issue?.question !== true
    && (issue?.severity === 'red' || issue?.mustFix !== null && issue?.mustFix !== undefined || issue?.severity === 'yellow')
}

/** Whether a problem is a fix blocker: open, not a question, red or must-fix. */
export function isBlockerIssue(issue) {
  if (issue?.status !== 'open' || issue?.question === true) return false
  return issue?.severity === 'red' || (issue?.mustFix !== null && issue?.mustFix !== undefined)
}

/**
 * Whether the Lead already looked at this blocker of the round being decided and could not run it at
 * all. That is a real unresolved item, never a pass: it is kept off the fix list and travels to the
 * backlog with its evidence, and the report has to show it as unverified.
 * @param issue - one stored issue
 * @param round - when given, only a conclusion of exactly this round counts
 * @returns true when the issue is marked `unverified`
 */
export function isUnverifiedIssue(issue, round) {
  if (issue?.verifyResult !== 'unverified') return false
  return !Number.isInteger(round) || issue?.verifyRound === round
}

/** Whether an issue belongs to the part the Slice is working on right now. */
function onPart(issue, partId) {
  return issue?.part === partId || issue?.part === null || issue?.part === undefined
}

/**
 * Whether a yellow problem shares its root with one of the open blockers: the Reviewer said it continues
 * that blocker, or the blocker said it continues this problem. That explicit link is the only way a
 * yellow problem may travel with a blocker into a fix round; without it the problem is not dispatched,
 * it goes to the module backlog instead. The link is read from the stored issues of the same part, so a
 * problem that only shares a file or a phrase never counts as the same root.
 * @param issue - one stored yellow issue
 * @param blockers - the open blocker issues of the same part
 * @returns true when the two are explicitly linked
 */
function sameRootAsBlocker(issue, blockers) {
  if (issue?.severity !== 'yellow') return false
  const continues = textOf(issue?.continues)
  if (continues !== '') return blockers.some((blocker) => blocker?.id === continues)
  const id = textOf(issue?.id)
  if (id === '') return false
  return blockers.some((blocker) => textOf(blocker?.continues) === id)
}

/**
 * The issues of one part a fix round may hand over: every open blocker, plus a yellow problem only when
 * it is explicitly the same root as one of those blockers. Plain yellow problems are not dispatched;
 * they go to the module backlog through `backlogListOf`. An `unverified` problem is never fixed here:
 * nobody knows whether it is real yet, so it stays an unresolved item for the report.
 * @param issues - stored issues of the Slice
 * @param partId - the part the Slice is working on
 * @returns the issue records the fix task book is written from, in issue order
 */
export function fixListOf(issues, partId) {
  const part = (Array.isArray(issues) ? issues : []).filter((issue) => onPart(issue, partId))
  const blockers = part.filter((issue) => isBlockerIssue(issue) && !isUnverifiedIssue(issue))
  return part.filter((issue) => {
    if (!needsFix(issue) || isUnverifiedIssue(issue)) return false
    return isBlockerIssue(issue) || sameRootAsBlocker(issue, blockers)
  })
}

/**
 * The open problems that do not cost a fix round and become the module backlog: yellow problems that
 * are not the same root as an open blocker, and blockers the Lead could not run (marked `unverified`).
 * They are real unresolved items, not passes, so the caller writes them into `module.backlog` and the
 * report shows them.
 * @param issues - stored issues of the Slice
 * @param partId - the part the Slice is working on
 * @returns the issues to backlog, in issue order
 */
export function backlogListOf(issues, partId) {
  const part = (Array.isArray(issues) ? issues : []).filter((issue) => onPart(issue, partId))
  const blockers = part.filter((issue) => isBlockerIssue(issue) && !isUnverifiedIssue(issue))
  return part.filter((issue) => {
    if (issue?.status !== 'open' || issue?.question === true) return false
    if (isUnverifiedIssue(issue)) return isBlockerIssue(issue) || issue?.severity === 'yellow'
    if (!needsFix(issue) || isBlockerIssue(issue)) return false
    return issue?.severity === 'yellow' && !sameRootAsBlocker(issue, blockers)
  })
}

/**
 * Whether the Lead already ran this blocker in the round it was found in, so its conclusion is on
 * record. A verdict of an earlier round says nothing about the code this round judges, which is why the
 * round number travels with it.
 * @param issue - one stored issue
 * @param round - the review round being decided
 * @returns true when this round's verification already answered the issue
 */
function settledInRound(issue, round) {
  if (typeof issue?.verifyResult !== 'string' || issue.verifyResult === '') return false
  return Number.isInteger(issue?.verifyRound) && issue.verifyRound === round
}

/**
 * Decide what happens after a review round was taken back.
 *
 * The order is the rule: a blocker is verified before the fix budget is read, so a round that still has
 * a blocker always reaches `verifying` first and the budget only decides what happens after the Lead
 * ran the problem. `skipVerify` is the one way past the verification, and it is only good for blockers
 * the round already answered or the user ruled on item by item - adding fix rounds is not a verdict, so
 * a blocker without a conclusion still goes back to `verifying` instead of costing a fix round.
 *
 * A blocker the Lead marked `unverified` is settled but not passed: it is no longer a fix blocker and
 * never costs a round, and it travels to the backlog so the report can say it was never proved. Plain
 * yellow problems take the same road by default; only a yellow problem explicitly linked to an open
 * blocker's root goes to the fix list.
 * @param slice - the Slice record with the new issues already merged in
 * @param options - `{ budget, round, ignoreContract, skipVerify, decidedIds }`; `budget` is
 *   `{ fixRounds, dispatches }`, `skipVerify` opens the fix round for the blockers that are already
 *   settled (used where a stop the user answered is lifted), and `decidedIds` are the issues the user
 *   ruled on item by item, which count as settled as well
 * @returns `{ next, kind, detail, fixList, verifyList, backlogList }`; `next` is `verify`, `fix`,
 *   `reviewed` or `stop`, `verifyList` is what `review-verify` has to answer item by item, and
 *   `backlogList` holds the issues the caller writes into the module backlog on the same decision
 */
export function decideNext(slice, { budget, round, ignoreContract = false, skipVerify = false, decidedIds = [] } = {}) {
  const issues = Array.isArray(slice?.issues) ? slice.issues : []
  const currentRound = Number.isInteger(round) ? round : latestRoundOf(slice)
  const partId = usageKey(slice)
  const currentPart = partId
  const decided = new Set((Array.isArray(decidedIds) ? decidedIds : []).filter((id) => typeof id === 'string'))
  const fresh = (issue) => issue?.round === currentRound && onPart(issue, currentPart)
  const contractProblem = ignoreContract
    ? undefined
    : issues.find((issue) => fresh(issue)
      // A question counts too: a contract problem is often hard to write a trigger path for, and the
      // user still has to decide before the part can go on. Only a closed problem is settled.
      && issue?.status !== 'closed'
      && (issue?.severity === 'red' || (issue?.mustFix !== null && issue?.mustFix !== undefined))
      && issue?.category === 'contract')
  if (contractProblem !== undefined) {
    return {
      next: 'stop',
      kind: 'review-contract',
      detail: `审查发现要改契约的问题 ${contractProblem.id}：${contractProblem.issue}`,
      fixList: [],
      verifyList: [],
      backlogList: []
    }
  }
  // A blocker that says it continues a closed problem is no stop of its own: it joins the same
  // verification list as every other blocker, where the checklist marks it out so the Lead tries the
  // refutation first. The same hole then falls out of the flow as `refuted` instead of a question back
  // to the user, which `resolve` would have needed a user quote for.
  const disputed = issues.find((issue) => issue?.status === 'open' && (Number.isInteger(issue?.disputes) ? issue.disputes : 0) >= 2)
  if (disputed !== undefined) {
    return {
      next: 'stop',
      kind: 'dispute',
      detail: `问题 ${disputed.id} 已经争了两轮还没定：${disputed.issue}`,
      fixList: [],
      verifyList: [],
      backlogList: []
    }
  }
  // A blocker the Lead could not run is not a blocker any more: it becomes an unresolved item.
  const blockers = issues.filter((issue) => isBlockerIssue(issue) && !isUnverifiedIssue(issue, currentRound)
    && onPart(issue, partId))
  const backlogList = backlogListOf(issues, partId)
  if (blockers.length === 0) {
    return { next: 'reviewed', kind: null, detail: null, fixList: [], verifyList: [], backlogList }
  }
  // Nothing is dispatched from here until every blocker was run once: a problem the Reviewer only
  // described cannot cost a fix round, and a budget stop is no verdict on it either.
  const unsettled = skipVerify
    ? blockers.filter((issue) => !settledInRound(issue, currentRound) && !decided.has(issue.id))
    : blockers
  if (unsettled.length > 0) {
    return { next: 'verify', kind: null, detail: null, fixList: [], verifyList: unsettled, backlogList }
  }
  // Every blocker has a conclusion, so now the fix budget decides. A limit reached here is a real stop:
  // there is nothing left to verify, the user has to say what happens to the problems that stayed.
  const usage = usageOf(slice, partId)
  const limit = isPlainObject(budget) && Number.isInteger(budget.fixRounds) ? budget.fixRounds : 0
  if (usage.fixRounds >= limit) {
    return {
      next: 'stop',
      kind: 'fix-limit',
      detail: `这一段已经修了 ${usage.fixRounds} 轮，还有 ${blockers.length} 个必须处理的问题没解决：${blockers.map((issue) => issue.id).join('、')}`,
      fixList: [],
      verifyList: [],
      backlogList: []
    }
  }
  return {
    next: 'fix',
    kind: null,
    detail: null,
    fixList: fixListOf(issues, partId),
    verifyList: [],
    backlogList
  }
}

/** Round number of the newest review record, or 1. */
function latestRoundOf(slice) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  const last = reviews.length > 0 ? reviews[reviews.length - 1] : null
  return Number.isInteger(last?.round) ? last.round : 1
}

/**
 * Headline numbers of one review round, for the review record and the report.
 * @param issues - the numbered issues of this round
 * @returns `{ red, mustFix, yellow, green, question }`
 */
export function countIssues(issues) {
  const counts = { red: 0, mustFix: 0, yellow: 0, green: 0, question: 0 }
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (issue?.question === true) {
      counts.question += 1
      continue
    }
    if (issue?.severity === 'red') counts.red += 1
    else if (issue?.severity === 'yellow') counts.yellow += 1
    else if (issue?.severity === 'green') counts.green += 1
    if (issue?.mustFix !== null && issue?.mustFix !== undefined) counts.mustFix += 1
  }
  return counts
}
