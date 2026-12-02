/**
 * Review results: check the shape the Reviewer wrote, give every finding a stable number, take the
 * previous round's outcome back into the issue list, and decide what the Slice does next. The rule
 * that matters most is that a must-fix problem opens a fix round whatever severity the Reviewer
 * gave it, and that a red problem without a trigger path becomes a question instead.
 */

import { usageKey, usageOf } from './budget.js'

const SEVERITIES = ['red', 'yellow', 'green']
const CATEGORIES = ['bug', 'performance', 'architecture', 'hard-rule', 'over-fix', 'id-leak', 'contract', 'other']
const ANSWERS = ['safe', 'issue', 'unknown']
const PREVIOUS_STATUS = ['resolved', 'unresolved', 'refute-accepted', 'refute-rejected']
const MUST_FIX_CATEGORIES = ['hard-rule', 'over-fix', 'id-leak']

/** Which severity bucket a finding is filed under; questions always go last. */
const BUCKET = { red: 0, mustFix: 1, yellow: 2, green: 3, question: 4 }

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Text with runs of whitespace collapsed, so a quoted question matches the one in the checklist. */
function normalizedText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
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

/** Whether a finding is a question instead of a fix: red, not must-fix, no trigger path. */
export function isQuestion(finding) {
  return finding?.severity === 'red' && !isMustFix(finding) && textOf(finding?.triggerPath) === ''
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
    problems.push('unverifiable 必须是字符串数组')
  }
  return problems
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
    return {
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
      checkItem: normalizedText(finding.checkItem) || null,
      status: question ? 'question' : 'open',
      attempts: 0,
      disputes: 0,
      replies: [],
      verdicts: [],
      outcome: null
    }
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
    next.verdicts = [...verdicts, { round: verdictRoundOf(issue, round), status: entry.status, evidence: textOf(entry.evidence) }]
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

/** Whether an issue still needs a fix: open, not a question, red or must-fix or yellow. */
function needsFix(issue) {
  return issue?.status === 'open' && issue?.question !== true
    && (issue?.severity === 'red' || issue?.mustFix !== null && issue?.mustFix !== undefined || issue?.severity === 'yellow')
}

/** Whether an issue is a fix blocker: open, not a question, red or must-fix. */
function isBlocker(issue) {
  if (issue?.status !== 'open' || issue?.question === true) return false
  return issue?.severity === 'red' || (issue?.mustFix !== null && issue?.mustFix !== undefined)
}

/**
 * Decide what happens after a review round was taken back.
 * @param slice - the Slice record with the new issues already merged in
 * @param options - `{ budget, round }`; `budget` is `{ fixRounds, dispatches }`
 * @returns `{ next, kind, detail, fixList }`; `next` is `fix`, `reviewed` or `stop`
 */
export function decideNext(slice, { budget, round, ignoreContract = false } = {}) {
  const issues = Array.isArray(slice?.issues) ? slice.issues : []
  const currentRound = Number.isInteger(round) ? round : latestRoundOf(slice)
  const partId = usageKey(slice)
  const currentPart = partId
  const fresh = (issue) => issue?.round === currentRound && (issue?.part === currentPart || issue?.part === null || issue?.part === undefined)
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
      fixList: []
    }
  }
  const disputed = issues.find((issue) => issue?.status === 'open' && (Number.isInteger(issue?.disputes) ? issue.disputes : 0) >= 2)
  if (disputed !== undefined) {
    return {
      next: 'stop',
      kind: 'dispute',
      detail: `问题 ${disputed.id} 已经争了两轮还没定：${disputed.issue}`,
      fixList: []
    }
  }
  const blockers = issues.filter(isBlocker)
  if (blockers.length === 0) {
    return { next: 'reviewed', kind: null, detail: null, fixList: [] }
  }
  const usage = usageOf(slice, partId)
  const limit = isPlainObject(budget) && Number.isInteger(budget.fixRounds) ? budget.fixRounds : 0
  if (usage.fixRounds >= limit) {
    return {
      next: 'stop',
      kind: 'fix-limit',
      detail: `这一段已经修了 ${usage.fixRounds} 轮，还有 ${blockers.length} 个必须处理的问题没解决：${blockers.map((issue) => issue.id).join('、')}`,
      fixList: []
    }
  }
  return {
    next: 'fix',
    kind: null,
    detail: null,
    fixList: issues.filter((issue) => needsFix(issue) && (issue?.part === currentPart || issue?.part === null || issue?.part === undefined))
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
