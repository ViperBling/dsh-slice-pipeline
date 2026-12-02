import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPrevious, classifyFindings, countIssues, decideNext, isMustFix, isQuestion, validateReview
} from '../lib/slice-module/issues.js'
import { reviewFinding, reviewResult } from './helpers/slice-module.js'

/** A Slice record with an issue list, as the store would hand it to the decision. */
function sliceWith(issues, overrides = {}) {
  return { id: 'S01', status: 'reviewing', issues, usage: {}, reviews: [{ part: 'S01', round: 2 }], ...overrides }
}

test('a review result that misses the required parts is refused', () => {
  assert.deepEqual(validateReview(reviewResult({ checklistSize: 2 }), { checklistSize: 2 }), [])
  assert.ok(validateReview({}, {}).some((item) => item.includes('checklist')))
  assert.ok(validateReview({ checklist: [], findings: [] }, { checklistSize: 3 })
    .some((item) => item.includes('条数对不上')))
  assert.ok(validateReview({ checklist: [{ item: 'x', answer: 'fine' }], findings: [] }, {})
    .some((item) => item.includes('answer 必须是')))
  assert.ok(validateReview({ checklist: [], findings: [{ severity: 'red', category: 'bug' }] })
    .some((item) => item.includes('evidence')))
  assert.ok(validateReview({ checklist: [], findings: [{ severity: 'pink', category: 'bug' }] })
    .some((item) => item.includes('severity')))
  assert.ok(validateReview({ checklist: [], findings: [{ severity: 'green', category: 'style' }] })
    .some((item) => item.includes('category')))
})

test('a finding field that should be text but is not is refused', () => {
  const listTrigger = { checklist: [], findings: [{ ...reviewFinding(), triggerPath: ['打开页面', '点一下'] }] }
  const problems = validateReview(listTrigger)
  assert.ok(problems.some((item) => item.includes('findings 第 1 条') && item.includes('triggerPath 必须是一段文字')),
    `没有拒收数组形式的触发路径：${JSON.stringify(problems)}`)
  const numberFile = { checklist: [], findings: [{ ...reviewFinding(), file: 7 }] }
  assert.ok(validateReview(numberFile).some((item) => item.includes('file 必须是一段文字')))
  const listCheckItem = { checklist: [], findings: [{ ...reviewFinding(), checkItem: ['第 1 条'] }] }
  assert.ok(validateReview(listCheckItem).some((item) => item.includes('checkItem 必须是一段文字')))
  // Missing or null is allowed.
  assert.deepEqual(validateReview({ checklist: [], findings: [reviewFinding({ triggerPath: null, checkItem: null })] }), [])
})

test('an issue answer has to be backed by a finding that points at it', () => {
  const checklist = [{ item: '异步导入的回调会不会碰到正在使用的资源？', answer: 'issue', note: '有这个问题' }]
  const bare = { checklist, findings: [] }
  const problems = validateReview(bare)
  assert.ok(problems.some((item) => item.includes('第 1 条') && item.includes('checkItem')),
    `没有指出是哪一条 checklist 答了 issue：${JSON.stringify(problems)}`)

  const byNumber = { checklist, findings: [reviewFinding({ checkItem: '1' })] }
  assert.deepEqual(validateReview(byNumber), [])
  const byText = { checklist, findings: [reviewFinding({ checkItem: '异步导入的回调会不会碰到正在使用的资源？' })] }
  assert.deepEqual(validateReview(byText), [])
  const byQuotedText = { checklist, findings: [reviewFinding({ checkItem: '检查项：异步导入的回调会不会碰到正在使用的资源？' })] }
  assert.deepEqual(validateReview(byQuotedText), [])

  // safe and unknown answers do not need a finding.
  const safe = { checklist: [{ item: '有没有测试？', answer: 'safe', note: '' }], findings: [] }
  assert.deepEqual(validateReview(safe), [])
  const unknown = { checklist: [{ item: '有没有测试？', answer: 'unknown', note: '' }], findings: [] }
  assert.deepEqual(validateReview(unknown), [])
})

test('the second round has to answer every id the fix step received', () => {
  const review = reviewResult({
    checklistSize: 1,
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改好了' }]
  })
  assert.deepEqual(validateReview(review, { checklistSize: 1, expectedPrevious: ['S01-R1-1'] }), [])

  const missing = reviewResult({ checklistSize: 1, previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改好了' }] })
  assert.ok(validateReview(missing, { checklistSize: 1, expectedPrevious: ['S01-R1-1', 'S01-R1-2'] })
    .some((item) => item.includes('S01-R1-2')))

  const noEvidence = reviewResult({ checklistSize: 1, previous: [{ id: 'S01-R1-1', status: 'resolved' }] })
  assert.ok(validateReview(noEvidence, { checklistSize: 1, expectedPrevious: ['S01-R1-1'] })
    .some((item) => item.includes('缺少 evidence')))

  const badStatus = reviewResult({ checklistSize: 1, previous: [{ id: 'S01-R1-1', status: 'fixed', evidence: 'x' }] })
  assert.ok(validateReview(badStatus, { checklistSize: 1, expectedPrevious: ['S01-R1-1'] })
    .some((item) => item.includes('status 必须是')))
})

test('the three must-fix categories count as must-fix whatever the severity', () => {
  for (const category of ['hard-rule', 'over-fix', 'id-leak']) {
    assert.equal(isMustFix({ category }), true)
    const [issue] = classifyFindings([reviewFinding({ severity: 'green', category })], { partId: 'S01', round: 1 })
    assert.equal(issue.mustFix, category)
    assert.equal(issue.severity, 'green')
  }
  assert.equal(isMustFix({ category: 'bug' }), false)
})

test('a red problem without a trigger path becomes a question', () => {
  const question = reviewFinding({ severity: 'red', triggerPath: '' })
  assert.equal(isQuestion(question), true)
  // A must-fix problem stays a must-fix even without a trigger path.
  assert.equal(isQuestion({ severity: 'red', category: 'id-leak', triggerPath: '' }), false)
  assert.equal(isQuestion(reviewFinding({ severity: 'red' })), false)

  const [issue] = classifyFindings([question], { partId: 'S01', round: 3 })
  assert.equal(issue.question, true)
  assert.equal(issue.status, 'question')
  assert.equal(issue.id, 'S01-R3-1')
})

test('issues are numbered red, must-fix, yellow, green, then questions', () => {
  const findings = [
    reviewFinding({ severity: 'green', category: 'other', issue: 'green one' }),
    reviewFinding({ severity: 'yellow', issue: 'yellow one' }),
    reviewFinding({ severity: 'red', triggerPath: '' , issue: 'question one' }),
    reviewFinding({ severity: 'green', category: 'over-fix', issue: 'must fix one' }),
    reviewFinding({ severity: 'red', issue: 'red one' }),
    reviewFinding({ severity: 'yellow', issue: 'yellow two' })
  ]
  const issues = classifyFindings(findings, { partId: 'S02-a', round: 1 })
  assert.deepEqual(issues.map((issue) => issue.issue), [
    'red one', 'must fix one', 'yellow one', 'yellow two', 'green one', 'question one'
  ])
  assert.deepEqual(issues.map((issue) => issue.id), [
    'S02-a-R1-1', 'S02-a-R1-2', 'S02-a-R1-3', 'S02-a-R1-4', 'S02-a-R1-5', 'S02-a-R1-6'
  ])
  assert.equal(issues[0].status, 'open')
  assert.equal(issues[0].attempts, 0)
  assert.equal(issues[0].disputes, 0)
  assert.deepEqual(issues[0].replies, [])
})

test('the previous round statuses move the stored issues', () => {
  const stored = [
    { id: 'S01-R1-1', status: 'claimed-fixed', attempts: 0, disputes: 0 },
    { id: 'S01-R1-2', status: 'claimed-fixed', attempts: 1, disputes: 0 },
    { id: 'S01-R1-3', status: 'open', attempts: 0, disputes: 0 },
    { id: 'S01-R1-4', status: 'open', attempts: 0, disputes: 1 },
    { id: 'S01-R9-9', status: 'open', attempts: 0, disputes: 0 }
  ]
  const next = applyPrevious(stored, [
    { id: 'S01-R1-1', status: 'resolved' },
    { id: 'S01-R1-2', status: 'unresolved' },
    { id: 'S01-R1-3', status: 'refute-accepted' },
    { id: 'S01-R1-4', status: 'refute-rejected' }
  ])
  assert.equal(next[0].status, 'closed')
  assert.equal(next[0].outcome, 'fixed')
  assert.equal(next[1].status, 'open')
  assert.equal(next[1].attempts, 2)
  assert.equal(next[2].status, 'closed')
  assert.equal(next[2].outcome, 'refute-accepted')
  assert.equal(next[3].status, 'open')
  assert.equal(next[3].disputes, 2)
  // An id nobody mentioned keeps its state.
  assert.equal(next[4].status, 'open')
})

test('the reviewer verdict and its reason stay on the issue', () => {
  const stored = [{ id: 'S01-R1-1', round: 1, status: 'claimed-fixed', attempts: 0, disputes: 0 }]
  const first = applyPrevious(stored, [{ id: 'S01-R1-1', status: 'unresolved', evidence: '边界情况还是没处理' }])
  assert.equal(first[0].status, 'open')
  assert.equal(first[0].attempts, 1)
  assert.deepEqual(first[0].verdicts, [{ round: 2, status: 'unresolved', evidence: '边界情况还是没处理' }])

  const second = applyPrevious(first, [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '这个理由不成立' }], { round: 3 })
  assert.deepEqual(second[0].verdicts, [
    { round: 2, status: 'unresolved', evidence: '边界情况还是没处理' },
    { round: 3, status: 'refute-rejected', evidence: '这个理由不成立' }
  ])

  const resolved = applyPrevious(second, [{ id: 'S01-R1-1', status: 'resolved', evidence: '这次改好了' }])
  assert.equal(resolved[0].status, 'closed')
  assert.equal(resolved[0].verdicts.at(-1).status, 'resolved')
  assert.equal(resolved[0].verdicts.at(-1).evidence, '这次改好了')
})

test('the next step is a fix round when a blocker or a yellow issue is open', () => {
  const issues = classifyFindings([
    reviewFinding({ severity: 'red', issue: 'red' }),
    reviewFinding({ severity: 'green', issue: 'green' })
  ], { partId: 'S01', round: 2 })
  const next = decideNext(sliceWith(issues), { budget: { fixRounds: 2, dispatches: 10 }, round: 2 })
  assert.equal(next.next, 'fix')
  assert.deepEqual(next.fixList.map((issue) => issue.issue), ['red'])
  // A yellow issue is fixed together with the blockers, but never opens a round on its own.
  const both = classifyFindings([
    reviewFinding({ severity: 'red', issue: 'red two' }),
    reviewFinding({ severity: 'yellow', issue: 'yellow two' })
  ], { partId: 'S01', round: 2 })
  const withYellow = decideNext(sliceWith(both), { budget: { fixRounds: 2 }, round: 2 })
  assert.deepEqual(withYellow.fixList.map((issue) => issue.issue), ['red two', 'yellow two'])
  const yellow = classifyFindings([reviewFinding({ severity: 'yellow', issue: 'yellow' })], { partId: 'S01', round: 2 })
  assert.equal(decideNext(sliceWith(yellow), { budget: { fixRounds: 2 }, round: 2 }).next, 'reviewed')
  const green = classifyFindings([reviewFinding({ severity: 'green', issue: 'green' })], { partId: 'S01', round: 2 })
  assert.equal(decideNext(sliceWith(green), { budget: { fixRounds: 2 }, round: 2 }).next, 'reviewed')
})

test('a contract problem, a dispute or a used-up budget stops the Slice', () => {
  const contract = classifyFindings([
    reviewFinding({ severity: 'red', category: 'contract', issue: '契约要改' })
  ], { partId: 'S01', round: 2 })
  const contractNext = decideNext(sliceWith(contract), { budget: { fixRounds: 2 }, round: 2 })
  assert.equal(contractNext.next, 'stop')
  assert.equal(contractNext.kind, 'review-contract')
  // Once the user closed the contract problem, it does not stop the review again.
  const closed = contract.map((issue) => ({ ...issue, status: 'closed', outcome: 'user-rejected' }))
  assert.equal(decideNext(sliceWith(closed), { budget: { fixRounds: 2 }, round: 2 }).next, 'reviewed')

  const disputed = classifyFindings([reviewFinding({ severity: 'red', issue: '争了两轮' })], { partId: 'S01', round: 2 })
  disputed[0].disputes = 2
  const disputeNext = decideNext(sliceWith(disputed), { budget: { fixRounds: 2 }, round: 2 })
  assert.equal(disputeNext.next, 'stop')
  assert.equal(disputeNext.kind, 'dispute')

  const blocker = classifyFindings([reviewFinding({ severity: 'red', issue: '还没修好' })], { partId: 'S01', round: 3 })
  const partKey = 'S01'
  const slice = sliceWith(blocker, { usage: { [partKey]: { fixRounds: 2, dispatches: 3 } }, reviews: [{ part: partKey, round: 3 }] })
  const limitNext = decideNext(slice, { budget: { fixRounds: 2 }, round: 3 })
  assert.equal(limitNext.next, 'stop')
  assert.equal(limitNext.kind, 'fix-limit')

  // A question never blocks and never opens a fix round.
  const question = classifyFindings([reviewFinding({ severity: 'red', triggerPath: '' })], { partId: 'S01', round: 2 })
  assert.equal(decideNext(sliceWith(question), { budget: { fixRounds: 2 }, round: 2 }).next, 'reviewed')
})

test('the headline numbers of a round count questions apart', () => {
  const issues = classifyFindings([
    reviewFinding({ severity: 'red', issue: 'r' }),
    reviewFinding({ severity: 'yellow', issue: 'y' }),
    reviewFinding({ severity: 'green', category: 'hard-rule', issue: 'g' }),
    reviewFinding({ severity: 'red', triggerPath: '', issue: 'q' })
  ], { partId: 'S01', round: 1 })
  assert.deepEqual(countIssues(issues), { red: 1, mustFix: 1, yellow: 1, green: 1, question: 1 })
})

test('a contract problem without a trigger path still stops the review', () => {
  const question = classifyFindings([
    reviewFinding({ severity: 'red', category: 'contract', triggerPath: '', issue: '接口要按新约定改' })
  ], { partId: 'S01', round: 2 })
  assert.equal(question[0].question, true)
  assert.equal(question[0].status, 'question')

  const next = decideNext(sliceWith(question), { budget: { fixRounds: 2 }, round: 2 })
  assert.equal(next.next, 'stop')
  assert.equal(next.kind, 'review-contract')

  // A contract problem the user already closed does not stop the review again.
  const closed = question.map((issue) => ({ ...issue, status: 'closed', outcome: 'user-rejected' }))
  assert.equal(decideNext(sliceWith(closed), { budget: { fixRounds: 2 }, round: 2 }).next, 'reviewed')

  // The same question of another category is only a question, not a contract stop.
  const otherQuestion = classifyFindings([
    reviewFinding({ severity: 'red', category: 'bug', triggerPath: '', issue: '说不清什么时候出错' })
  ], { partId: 'S01', round: 2 })
  assert.equal(decideNext(sliceWith(otherQuestion), { budget: { fixRounds: 2 }, round: 2 }).next, 'reviewed')
})

test('a checklist number may be written as a number', () => {
  const checklist = [{ item: '异步导入的回调会不会碰到正在使用的资源？', answer: 'issue', note: '有这个问题' }]
  const byNumber = { checklist, findings: [reviewFinding({ checkItem: 1 })] }
  assert.deepEqual(validateReview(byNumber), [])
  const [issue] = classifyFindings(byNumber.findings, { partId: 'S01', round: 1 })
  assert.equal(issue.checkItem, '1')

  // Anything else than text or a whole number is still refused.
  const asList = { checklist: [], findings: [reviewFinding({ checkItem: ['第 1 条'] })] }
  assert.ok(validateReview(asList).some((item) => item.includes('checkItem 必须是一段文字')))
  const asFraction = { checklist: [], findings: [reviewFinding({ checkItem: 1.5 })] }
  assert.ok(validateReview(asFraction).some((item) => item.includes('checkItem 必须是一段文字')))
})