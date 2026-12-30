import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readModule } from '../lib/slice-module/store.js'
import {
  fixIssuesPathOf, fixTaskBookPathOf
} from '../lib/slice-module/slice-actions.js'
import {
  classifyFindings, decideNext, isQuestion, REACHABILITY_KINDS
} from '../lib/slice-module/issues.js'
import { verifyChecklistOf } from '../lib/slice-module/review-actions.js'
import {
  makeLegacySlice, reviewFinding, reviewResult, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import {
  CONFIG, EXEC, claimTask, completeTask, makeTool, resultPathOf, reviewRound, setupWorld, startAndConfirm
} from './helpers/flow-world.js'
import {
  JUDGEABLE_CONDITION, blockerFinding, checkedSlice, ingestReview, renderReview, sliceWithIssues
} from './helpers/review-world.js'

/**
 * The review stage: what a Reviewer finding means, review rounds, verification, fix rounds, and the
 * report and package the stage hands on.
 */



test('a red problem without a failure condition becomes a question instead of a fix round', () => {
  const finding = reviewFinding({ severity: 'red', category: 'bug', continues: null })
  assert.equal(isQuestion(finding), true)
  const issues = classifyFindings([finding], { partId: 'S03', round: 1 })
  assert.equal(issues[0].status, 'question')
  assert.equal(issues[0].question, true)
  // The reason has to be readable from the result, not only from the review file.
  assert.match(issues[0].questionReason, /failureCondition/)
  assert.deepEqual(issues[0].failureCondition, { when: '', actual: '', expected: '' })
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.equal(next.next, 'reviewed')
  assert.deepEqual(next.fixList, [])
})

test('a red problem that does not say whether it continues an earlier one is a question too', () => {
  const finding = reviewFinding({ severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION })
  assert.equal(isQuestion(finding), true)
  const issues = classifyFindings([finding], { partId: 'S03', round: 1 })
  assert.equal(issues[0].status, 'question')
  assert.match(issues[0].questionReason, /continues/)
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.deepEqual(next.fixList, [])
})

test('a judgeable red problem is handed to the verification step, not straight to a fix round', () => {
  const finding = reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null
  })
  assert.equal(isQuestion(finding), false)
  const issues = classifyFindings([finding], { partId: 'S03', round: 1 })
  assert.equal(issues[0].status, 'open')
  assert.equal(issues[0].questionReason, null)
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  // Nobody reproduced the problem yet, so no fix round is opened from the review result alone.
  assert.equal(next.next, 'verify')
  assert.deepEqual(next.fixList, [])
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1'])
  // The three fields travel with the issue, so the checklist prints the condition as the Reviewer wrote it.
  assert.deepEqual(next.verifyList[0].failureCondition, JUDGEABLE_CONDITION)
  assert.equal(next.verifyList[0].continues, null)
  assert.equal(next.verifyList[0].whyNotClosed, '')
  // Lifting a stop with a bigger budget is not a verdict on a blocker nobody ran: the item still goes
  // back to the verification instead of costing a fix round.
  const lifted = decideNext(sliceWithIssues(issues), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true
  })
  assert.equal(lifted.next, 'verify')
  assert.deepEqual(lifted.fixList, [])
  assert.deepEqual(lifted.verifyList.map((issue) => issue.id), ['S03-R1-1'])
  // A blocker this round really answered - or one the user ruled on item by item - may skip it.
  const answered = [{ ...issues[0], verifyResult: 'confirmed', verifyEvidence: '跑一次就崩了', verifyRound: 1 }]
  const settled = decideNext(sliceWithIssues(answered), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true
  })
  assert.equal(settled.next, 'fix')
  assert.deepEqual(settled.fixList.map((issue) => issue.id), ['S03-R1-1'])
  const decided = decideNext(sliceWithIssues(issues), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true,
    decidedIds: ['S03-R1-1']
  })
  assert.equal(decided.next, 'fix')
  assert.deepEqual(decided.fixList.map((issue) => issue.id), ['S03-R1-1'])
  // A conclusion of an earlier round says nothing about the code this round judges.
  const stale = [{ ...issues[0], verifyResult: 'confirmed', verifyEvidence: '上一轮跑过', verifyRound: 0 }]
  const again = decideNext(sliceWithIssues(stale), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true
  })
  assert.equal(again.next, 'verify')
})

test('a yellow must-fix stays in verification while only the ordinary yellow is backlogged', () => {
  const issues = classifyFindings([
    blockerFinding({ issue: '红色阻塞项' }),
    blockerFinding({ issue: '黄色必须修', severity: 'yellow', category: 'hard-rule' }),
    blockerFinding({ issue: '普通黄色', severity: 'yellow' })
  ], { partId: 'S03', round: 1 })
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.equal(next.next, 'verify')
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1', 'S03-R1-2'])
  assert.deepEqual(next.backlogList.map((issue) => issue.id), ['S03-R1-3'])
})

test('the fix budget is read only after every blocker was verified', () => {
  // A round whose work is already done still has a blocker nobody ran: the Slice goes to verification
  // first, so the spent fix budget cannot stop it before the Lead ever looked at the problem.
  const issues = classifyFindings([blockerFinding({ issue: '读数为空时结算会崩' })], { partId: 'S03', round: 1 })
  const spent = { ...sliceWithIssues(issues), usage: { S03: { dispatches: 4, fixRounds: 2 } } }
  const lifted = { budget: { fixRounds: 2, dispatches: 9 }, round: 1, ignoreContract: true, skipVerify: true }
  const next = decideNext(spent, lifted)
  assert.equal(next.next, 'verify')
  assert.equal(next.kind, null)
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1'])
  // Once the conclusion is on record the budget decides, and a limit reached there is a real stop that
  // names the problems it is about.
  const answered = [{ ...issues[0], verifyResult: 'confirmed', verifyEvidence: '跑一次就崩了', verifyRound: 1 }]
  const stopped = decideNext({ ...spent, issues: answered }, lifted)
  assert.equal(stopped.next, 'stop')
  assert.equal(stopped.kind, 'fix-limit')
  assert.match(stopped.detail, /S03-R1-1/)
  assert.deepEqual(stopped.fixList, [])
  assert.deepEqual(stopped.verifyList, [])
})

test('the entrance a problem came in through does not decide between a stop and a fix round', () => {
  const withEntry = reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null, entry: 'tool-action'
  })
  const withoutEntry = reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null
  })
  const issues = classifyFindings([withEntry, withoutEntry], { partId: 'S03', round: 1 })
  assert.deepEqual(issues.map((issue) => issue.entry), ['tool-action', null])
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  // Both are blockers: the entrance is only a clue for the verification, never a reason to stop.
  assert.equal(next.next, 'verify')
  assert.equal(next.verifyList.length, 2)
})

test('the checklist marks a problem that continues a closed one and tells the Lead to refute it first', () => {
  const closed = {
    id: 'S03-R1-1',
    part: 'S03',
    round: 1,
    severity: 'red',
    category: 'bug',
    mustFix: null,
    question: false,
    issue: '读数为空时结算会崩',
    status: 'closed',
    outcome: 'fixed'
  }
  const repeated = classifyFindings([reviewFinding({
    severity: 'red',
    category: 'bug',
    issue: '空读数带取消标记时结算还是崩',
    impact: '用户看到崩溃窗口',
    failureCondition: JUDGEABLE_CONDITION,
    continues: 'S03-R1-1',
    whyNotClosed: '上一轮只补了空数组分支',
    entry: 'user-input'
  })], { partId: 'S03', round: 2 })[0]
  const text = verifyChecklistOf({
    sliceId: 'S03', round: 2, issues: [repeated], allIssues: [closed, repeated]
  }).join('\n')
  for (const piece of [
    'S03-R2-1', '🔴', '空读数带取消标记时结算还是崩', '用户看到崩溃窗口',
    `当${JUDGEABLE_CONDITION.when}时`, `实际${JUDGEABLE_CONDITION.actual}`, `期望${JUDGEABLE_CONDITION.expected}`,
    '入口：user-input', '接的是已关闭的 S03-R1-1', '多半是老洞换个说法', 'refuted'
  ]) {
    assert.ok(text.includes(piece), `${piece} 不在核实清单里：${text}`)
  }
  // The step is the Lead running the problem, never the user grading it.
  assert.ok(text.includes('不是让用户拍板'), text)
  assert.ok(!text.includes('交给用户定级'), text)
  // A missing entrance is reported as a clue the Lead has to work around, not as an error.
  const bare = classifyFindings([reviewFinding({
    severity: 'red', category: 'bug', failureCondition: JUDGEABLE_CONDITION, continues: null
  })], { partId: 'S03', round: 2 })[0]
  const bareText = verifyChecklistOf({ sliceId: 'S03', round: 2, issues: [bare], allIssues: [bare] }).join('\n')
  assert.ok(bareText.includes('审查者没写入口'), bareText)
})

test('a blocker that continues a closed problem goes to verification with the mark, never a stop', () => {
  const closed = classifyFindings([blockerFinding({
    issue: '读数为空时结算会崩', continues: null, entry: 'tool-action', reachability: 'certain'
  })], { partId: 'S03', round: 1 })[0]
  const earlier = { ...closed, status: 'closed', outcome: 'fixed' }
  const repeated = classifyFindings([blockerFinding({
    issue: '空读数带取消标记时结算还是崩',
    continues: earlier.id,
    whyNotClosed: '上一轮只补了空数组分支，没管取消标记',
    entry: 'user-input',
    reachability: 'conditional'
  })], { partId: 'S03', round: 2 })[0]
  const next = decideNext(sliceWithIssues([earlier, repeated], 2), {
    budget: { fixRounds: 3, dispatches: 9 }, round: 2
  })
  // The repeated root cause is no stop of its own any more: it is verified like every other blocker.
  assert.equal(next.next, 'verify')
  assert.equal(next.kind, null)
  assert.equal(next.detail, null)
  assert.deepEqual(next.fixList, [])
  assert.deepEqual(next.verifyList.map((issue) => issue.id), [repeated.id])
  // The mark that says it continues a closed problem is still on the checklist, with what to do about it.
  const text = verifyChecklistOf({
    sliceId: 'S03', round: 2, issues: next.verifyList, allIssues: [earlier, repeated]
  }).join('\n')
  for (const piece of [
    repeated.id, earlier.id, '接的是已关闭的', '多半是老洞换个说法', '有反证', '没复现就记 unverified',
    `当${JUDGEABLE_CONDITION.when}时`, `实际${JUDGEABLE_CONDITION.actual}`, `期望${JUDGEABLE_CONDITION.expected}`
  ]) {
    assert.ok(text.includes(piece), `${piece} 不在核实清单里：${text}`)
  }
  assert.ok(!text.includes('同一个洞换了个说法'), text)
})

test('every reachability level is stored on the issue and shown on the checklist, and a missing one is called out', () => {
  const issues = classifyFindings([
    blockerFinding({ issue: '正常调用就会崩', reachability: 'certain' }),
    blockerFinding({ issue: '某一组状态才崩', reachability: 'conditional' }),
    blockerFinding({ issue: '极端组合才崩', reachability: 'contrived' }),
    blockerFinding({ issue: '插件走不到这个分支', reachability: 'unreachable' }),
    blockerFinding({ issue: '审查者什么都没写' }),
    blockerFinding({ issue: '审查者写了四档以外的值', reachability: 'sure-thing' })
  ], { partId: 'S03', round: 1 })
  // Four levels are stored as written; nothing and anything else read as "not written", never as a level
  // the Reviewer did not choose.
  assert.deepEqual(issues.map((issue) => issue.reachability), [
    'certain', 'conditional', 'contrived', 'unreachable', null, null
  ])
  // A blocker without a usable level is still a blocker: the field never decides what happens next.
  assert.ok(issues.every((issue) => issue.status === 'open'), JSON.stringify(issues.map((issue) => issue.status)))
  const text = verifyChecklistOf({ sliceId: 'S03', round: 1, issues, allIssues: issues }).join('\n')
  for (const reachability of REACHABILITY_KINDS) {
    assert.ok(text.includes(`可达性：${reachability}`), `${reachability} 不在核实清单里：${text}`)
  }
  // The four levels are spelled out, so the Lead does not have to look the meaning up to pick a problem.
  for (const meaning of [
    '按文档正常调用就会触发', '特定合法的数据 / 状态组合下触发', '需要先违反已写明的前提', '插件自己走不到这个分支'
  ]) {
    assert.ok(text.includes(meaning), `${meaning} 不在核实清单里：${text}`)
  }
  // Both the missing level and the one outside the four are called out as not written.
  assert.equal(text.split('审查者没写可达性').length - 1, 2, text)
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  assert.equal(next.next, 'verify')
  assert.deepEqual(next.verifyList.map((issue) => issue.id), issues.map((issue) => issue.id))
})

test('reachability is a clue, not a gate: contrived and unreachable blockers still go to verification', () => {
  const issues = classifyFindings([
    blockerFinding({ issue: '极端组合才崩', reachability: 'contrived' }),
    blockerFinding({ issue: '插件走不到这个分支', reachability: 'unreachable' })
  ], { partId: 'S03', round: 1 })
  const next = decideNext(sliceWithIssues(issues), { budget: { fixRounds: 3, dispatches: 9 }, round: 1 })
  // Neither level opens a fix round, downgrades the problem or closes it: everything is verified first.
  assert.equal(next.next, 'verify')
  assert.equal(next.kind, null)
  assert.deepEqual(next.fixList, [])
  assert.deepEqual(next.verifyList.map((issue) => issue.id), ['S03-R1-1', 'S03-R1-2'])
  assert.deepEqual(issues.map((issue) => issue.status), ['open', 'open'])
})

test('a review round with red items lands in verifying and spends no dispatch or task book', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩', entry: 'tool-action', reachability: 'certain' }),
    blockerFinding({ issue: '取消后结算仍会崩', impact: '用户看到崩溃窗口', reachability: 'contrived' })
  ])
  const afterRender = await readModule(world.moduleDir)
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const module = await readModule(world.moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.status, 'verifying')
  assert.deepEqual(slice.verify.issueIds, ['S01-R1-1', 'S01-R1-2'])
  // The whole point of the step: no dispatch counted, no fix round counted, no artifacts written.
  assert.deepEqual(slice.usage, afterRender.slices[0].usage)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  assert.equal(existsSync(fixIssuesPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  // The checklist carries what the Lead needs to run the problems and says who does the judging.
  for (const piece of [
    'S01-R1-1', 'S01-R1-2', '读数为空时结算会崩', '取消后结算仍会崩', '入口：tool-action',
    '审查者没写入口', `当${JUDGEABLE_CONDITION.when}时`, 'review-verify', '不是让用户拍板',
    '可达性：certain', '可达性：contrived', '按文档正常调用就会触发', '只是审查者给的线索，不做任何自动判定'
  ]) {
    assert.ok(ingested.text.includes(piece), `${piece} 不在核实清单里：${ingested.text}`)
  }
  assert.ok(!ingested.text.includes('交给用户定级'), ingested.text)
  // The level is stored on the issue and never closes or downgrades one: a contrived blocker is verified
  // in exactly the same round as a certain one, with no fix round opened for either.
  assert.deepEqual(slice.issues.map((issue) => issue.reachability), ['certain', 'contrived'])
  assert.deepEqual(slice.issues.map((issue) => issue.status), ['open', 'open'])
})

test('review-verify opens the fix round only for the blocker that reproduced', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  // Called before any verification round, the action has nothing to verify and says so.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'refuted', evidence: '跑了 20 次都没复现' }]
    }, EXEC),
    /核实中/
  )

  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩', reachability: 'conditional' }),
    blockerFinding({ issue: '取消后结算仍会崩' }),
    blockerFinding({ issue: '重复点结算会多记一笔', category: 'hard-rule' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const usageBefore = (await readModule(world.moduleDir)).slices[0].usage.S01

  // An answer without evidence and a list that misses one item are refused before anything is written.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '   ' },
        { id: 'S01-R1-3', result: 'downgrade', evidence: '读 src/settle.js:42' }
      ]
    }, EXEC),
    /evidence 不能为空/
  )
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '构造了 20 组空读数都没有崩' }
      ]
    }, EXEC),
    /漏了这些待核实项：S01-R1-3/
  )
  // The same item twice and an id outside the checklist are both refused as well.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-1', result: 'refuted', evidence: '又跑了一遍，还是复现' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '跑了 20 组都没崩' },
        { id: 'S01-R1-3', result: 'downgrade', evidence: '读 src/settle.js:42' }
      ]
    }, EXEC),
    /id 重复了/
  )
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [
        { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError' },
        { id: 'S01-R1-2', result: 'refuted', evidence: '跑了 20 组都没崩' },
        { id: 'S01-R1-3', result: 'downgrade', evidence: '读 src/settle.js:42' },
        { id: 'S01-R1-9', result: 'refuted', evidence: '这一轮根本没有这条' }
      ]
    }, EXEC),
    /不在这一轮的待核实清单里/
  )
  const unchanged = await readModule(world.moduleDir)
  assert.deepEqual(unchanged.slices[0].usage.S01, usageBefore)
  assert.equal(unchanged.slices[0].status, 'verifying')

  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'confirmed', evidence: 'node test/settle.js 输出 TypeError: 读数为空' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '构造了 20 组空读数带取消标记，都没有崩' },
      { id: 'S01-R1-3', result: 'downgrade', evidence: '重复点击确实多记一笔，但界面上看不见' }
    ]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')
  assert.equal(verified.status, 'fixing')
  const after = await readModule(world.moduleDir)
  const slice = after.slices[0]
  assert.equal(slice.status, 'fixing')
  // This is the moment the dispatch and the fix round are spent - not the review ingest.
  assert.equal(slice.usage.S01.dispatches, usageBefore.dispatches + 1)
  assert.equal(slice.usage.S01.fixRounds, usageBefore.fixRounds + 1)
  const byId = new Map(slice.issues.map((issue) => [issue.id, issue]))
  assert.equal(byId.get('S01-R1-1').status, 'open')
  assert.equal(byId.get('S01-R1-1').verifyResult, 'confirmed')
  assert.match(byId.get('S01-R1-1').verifyEvidence, /settle\.js/)
  assert.equal(byId.get('S01-R1-2').status, 'closed')
  assert.equal(byId.get('S01-R1-2').outcome, 'refuted-by-verify')
  assert.match(byId.get('S01-R1-2').verifyEvidence, /20 组/)
  assert.equal(byId.get('S01-R1-3').severity, 'yellow')
  assert.equal(byId.get('S01-R1-3').mustFix, null)
  assert.match(byId.get('S01-R1-3').verifyEvidence, /多记一笔/)
  // The fix round hands over the blocker that reproduced, never the refuted one. A downgraded yellow
  // problem is not the same root as a blocker, so it does not cost a fix round by default: it becomes
  // a module backlog item instead, and the action says which problem went there.
  assert.deepEqual(verified.fixListIds, ['S01-R1-1'])
  assert.deepEqual(verified.backlogIds, ['S01-R1-3'])
  assert.equal(byId.get('S01-R1-3').status, 'closed')
  assert.equal(byId.get('S01-R1-3').outcome, 'backlog')
  assert.equal(byId.get('S01-R1-3').autoBacklog, true)
  assert.equal(byId.get('S01-R1-3').userDecision, undefined)
  const backlogItem = after.backlog.find((item) => item.from === 'S01-R1-3')
  assert.equal(backlogItem.auto, true)
  assert.equal(backlogItem.unverified, undefined)
  assert.equal(existsSync(verified.taskBookPath), true)
  const fixIssues = JSON.parse(await readFile(verified.issuesPath, 'utf8'))
  assert.deepEqual(fixIssues.issues.map((issue) => issue.id), ['S01-R1-1'])
  // How far the plugin gets with each problem travels into the fix round too; a reviewer that wrote
  // nothing leaves null instead of an invented level.
  assert.deepEqual(fixIssues.issues.map((issue) => issue.reachability), ['conditional'])
})

test('review-verify that refutes every blocker marks the Slice reviewed without spending a dispatch', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩' }),
    blockerFinding({ issue: '取消后结算仍会崩' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const usageBefore = (await readModule(world.moduleDir)).slices[0].usage.S01
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'refuted', evidence: '空读数走的是另一条分支，跑 30 次都没崩' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '读 src/settle.js:12，取消标记先被短路了' }
    ]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'reviewed')
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'reviewed')
  assert.deepEqual(slice.usage.S01, usageBefore)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  // Every blocker says why it does not count, with the evidence the Lead gave.
  assert.ok(verified.text.includes('S01-R1-1'), verified.text)
  assert.ok(verified.text.includes('为什么不算'), verified.text)
  assert.ok(verified.text.includes('取消标记先被短路了'), verified.text)
})

test('more fix rounds do not decide an unverified blocker, the Slice goes back to verifying', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '交付回执的字段名和契约对不上', category: 'contract' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  // A contract problem stops the round before anything was run, so nothing is settled yet.
  assert.equal(ingested.ok, false)
  assert.equal(ingested.kind, 'review-contract')
  const before = (await readModule(world.moduleDir)).slices[0]
  assert.equal(before.status, 'blocked')

  // The user only agreed to more fix rounds. That is budget, not a verdict on the blocker.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一轮修复', addFixRounds: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'verifying')
  assert.equal(lifted.next, 'verify')
  assert.deepEqual(lifted.verifyIds, ['S01-R1-1'])
  assert.ok(lifted.text.includes('review-verify'), lifted.text)
  assert.ok(lifted.text.includes('S01-R1-1'), lifted.text)
  const after = (await readModule(world.moduleDir)).slices[0]
  assert.equal(after.status, 'verifying')
  assert.deepEqual(after.verify.issueIds, ['S01-R1-1'])
  // No fix round was opened and no dispatch was spent: the verification comes first.
  assert.deepEqual(after.usage.S01, before.usage.S01)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  assert.equal(existsSync(fixIssuesPathOf(world.moduleDir, 'S01', 'S01', 1)), false)

  // Once the problem is really reproduced, the same stop opens the fix round.
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: '照回执字段跑一遍，读出来的名字是 contractVersion' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')
  assert.deepEqual(verified.fixListIds, ['S01-R1-1'])
})

test('the next part is measured from the round that was really taken back', async (t) => {
  const world = await setupWorld(t)
  // A design that lists two parts is done one part at a time, so the second one needs a diff base.
  const { confirmed } = await startAndConfirm(world, 'S01', {
    design: { split: { needed: false, parts: ['先做状态', '再做动作'] } }
  })
  const sliceAtStart = (await readModule(world.moduleDir)).slices[0]
  assert.equal(sliceAtStart.parts.length, 2)
  assert.equal(sliceAtStart.parts[0].id, 'S01-a')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  await makeLegacySlice(world, 'S01')
  assert.equal(first.ok, true, first.text ?? first.reason)

  // Round 1 of the first part finds a blocker: the Lead reproduces it, so a fix round opens.
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-a-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')

  // The Tasker fixes it, hands the work back with one reply per fix-list item, and the check passes.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-a-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  const second = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)

  // Round 2 comes back clean, so the part is taken back and the next part starts from this round's commit.
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-a-R1-1', status: 'resolved', evidence: '改完再跑同一组输入不再抛错' }]
  })
  assert.equal(round2.ingested.ok, true, round2.ingested.text ?? round2.ingested.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const reviews = slice.reviews.filter((review) => review.part === 'S01-a')
  assert.equal(reviews.length, 2)
  // The two rounds judge different snapshots, so an old commit cannot pass for the new one.
  assert.notEqual(reviews[0].commit, reviews[1].commit)
  assert.equal(reviews[1].ingestedAt !== null, true)
  // The diff base of the next part is the commit of the round that was just taken back, never the older one.
  assert.equal(slice.parts[0].doneCommit, reviews[1].commit)
  assert.notEqual(slice.parts[0].doneCommit, reviews[0].commit)
  assert.equal(slice.parts[1].doneCommit, null)
  assert.equal(slice.currentPart, 1)
  assert.equal(slice.status, 'implementing')
})

test('a failed external build during verification leaves a check that can go on', async (t) => {
  const world = await setupWorld(t)
  // One external build item: the plugin never runs it, the Lead registers what the editor reported.
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const firstCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  await makeLegacySlice(world, 'S01')
  assert.equal(firstCheck.ok, true, firstCheck.text ?? firstCheck.reason)
  const build = (passed, output) => world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed,
    output
  }, EXEC)
  assert.equal((await build(true, 'Build succeeded')).ok, true)

  // Round 1: one blocker is reproduced, so a fix round opens.
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.next, 'fix')

  // The fix round is measured by a second check, and round 2 finds another blocker.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  const secondCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(secondCheck.ok, true, secondCheck.text ?? secondCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '空读数还是崩' }],
    findings: [blockerFinding({ issue: '取消后结算仍会崩' })]
  })
  assert.equal(round2.ingested.ok, true, round2.ingested.text ?? round2.ingested.reason)
  assert.equal(round2.ingested.status, 'verifying')

  // The compile result for that very check turns out to be a failure: the round that judged it is void.
  const failed = await build(false, 'Build finished with 3 errors')
  assert.equal(failed.ok, false)
  assert.equal(failed.sendBack, true)
  assert.ok(failed.text.includes('也一起作废了'), failed.text)
  const afterFailure = (await readModule(world.moduleDir)).slices[0]
  assert.equal(afterFailure.status, 'fixing')
  const rounds = afterFailure.reviews.filter((review) => review.part === 'S01')
  assert.equal(rounds.length, 2)
  assert.equal(rounds[0].invalidated, undefined)
  assert.equal(rounds[1].invalidated, true)
  // The findings of the void round close with it instead of asking the Lead to run code that is gone.
  const voided = afterFailure.issues.find((issue) => issue.round === 2)
  assert.equal(voided.status, 'closed')
  assert.equal(voided.outcome, 'invalidated')

  // The next check asks for the replies of the fix round that was really dispatched, not for a fix list
  // of a round that never opened one.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理，取消标记也短路了', evidence: 'src/shared.js:1' }]
  })
  const thirdCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(thirdCheck.ok, true, thirdCheck.text ?? thirdCheck.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'checked')
})

test('a failed external build with no dispatch left records the send-back instead of paying for it', async (t) => {
  const world = await setupWorld(t)
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name: 'unity', command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const build = (passed, output) => world.tool.execute({
    action: 'evidence-add',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    evidenceKind: 'build',
    by: 'lead',
    name: 'unity',
    passed,
    output
  }, EXEC)
  const runCheck = async () => {
    const checked = await world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
    }, EXEC)
    return checked
  }

  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  // The checks below are old-protocol ones: build the stored shape once, before the first one.
  await makeLegacySlice(world, 'S01')
  assert.equal((await runCheck()).ok, true)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round1 = await reviewRound(world, 'S01', { findings: [blockerFinding({ issue: '读数为空时结算会崩' })] })
  assert.equal(round1.ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.next, 'fix')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  assert.equal((await runCheck()).ok, true)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '空读数还是崩' }],
    findings: [blockerFinding({ issue: '取消后结算仍会崩' })]
  })
  assert.equal(round2.ingested.status, 'verifying')

  // Every dispatch of this part is gone, so the send-back this failure asks for cannot be paid for.
  const exhausted = await readModule(world.moduleDir)
  exhausted.slices[0].usage.S01.dispatches = 10
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(exhausted, null, 2)}\n`, 'utf8')
  const failed = await build(false, 'Build finished with 3 errors')
  assert.equal(failed.ok, false)
  assert.equal(failed.needsUser, true)
  assert.equal(failed.sendBack, false)
  const stopped = (await readModule(world.moduleDir)).slices[0]
  // The failure and the void round are on the record - they are facts about the check. Only the dispatch is
  // not: it was neither counted nor handed to the Tasker.
  assert.equal(stopped.usage.S01.dispatches, 10)
  assert.equal(stopped.status, 'blocked')
  assert.equal(stopped.blockedReason.kind, 'budget')
  assert.equal(stopped.blockedReason.pendingDispatch, true)
  // Nothing was handed out, so no child may be waited for: the stop asks the user, it is not a dispatch.
  assert.equal(stopped.dispatchWatch, undefined)
  assert.equal(stopped.reviews[1].invalidated, true)
  assert.equal(stopped.issues.find((issue) => issue.round === 2).outcome, 'invalidated')
  assert.ok(failed.text.includes('没有派给 Tasker'), failed.text)

  // Adding one dispatch pays for exactly that send-back, once.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一次派发', addDispatches: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'fixing')
  const after = (await readModule(world.moduleDir)).slices[0]
  assert.equal(after.usage.S01.dispatches, 11)
  assert.equal(after.blockedReason, null)
  assert.ok(after.board.tasks.fix?.id, 'the fix slot the review render dropped is rebuilt')
  // The send-back this call paid for is a real dispatch, so the Tasker that has to answer it is watched.
  assert.deepEqual(after.dispatchWatch, {
    role: 'tasker', name: 'tasker-s01', part: 'S01', round: null, at: '2026-02-03T04:05:06.000Z'
  })
})

test('a tree that moved while the user was deciding never reaches the fix round of resolve', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')
  // The fix rounds of this part are used up, so the reproduced blocker stops the flow with its conclusion
  // saved instead of opening a round.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage.S01.fixRounds = 2
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const stopped = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.kind, 'fix-limit')
  const atStop = (await readModule(world.moduleDir)).slices[0]

  // While the user is deciding, the work tree changes under the review that produced that conclusion.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 99\n')
  await assert.rejects(
    () => world.tool.execute({
      action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一轮修复', addFixRounds: 1
    }, EXEC),
    /工作区又变了[\s\S]*作废[\s\S]*review-render/
  )
  const after = (await readModule(world.moduleDir)).slices[0]
  // The fix round never opened, so no dispatch left the Slice and no artifact of it exists.
  assert.deepEqual(after.usage.S01, atStop.usage.S01)
  assert.equal(existsSync(fixTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  assert.equal(existsSync(fixIssuesPathOf(world.moduleDir, 'S01', 'S01', 1)), false)
  // Same handling as a refusal in review-verify: the round and its findings are void and the Slice is back
  // where a check can measure the work again.
  assert.equal(after.status, 'implementing')
  assert.equal(after.reviews[0].invalidated, true)
  assert.equal(after.issues[0].status, 'closed')
  assert.equal(after.issues[0].outcome, 'invalidated')
  assert.equal(after.blockedReason, null)
})

// ---------------------------------------------------------------------------------------------------
// One minimal end-to-end slice of the new review-convergence protocol. This Slice is a real new one
// (it is never downgraded to the stored old-protocol shape): the first start fixes `reviewFlow: 2`, the
// ordinary blocker goes verifying → review-verify with no Lead-written verdicts, and the formal fix
// round is handed to a NEW Fixer with the frozen machine cases and the executed method recorded.
// ---------------------------------------------------------------------------------------------------

test('a new-protocol Slice starts with reviewFlow, verifies without Lead verdicts and opens a new Fixer', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  assert.equal((await readModule(world.moduleDir)).slices[0].reviewFlow, 2)
  assert.deepEqual((await readModule(world.moduleDir)).slices[0].activeExecutor, {
    name: confirmed.dispatchHint.name, part: 'S01', round: null
  })
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.dispatchHint.transport, 'new')
  const review = reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [reviewFinding({
      severity: 'red',
      category: 'bug',
      failureCondition: { when: '读数为空', actual: '崩', expected: '返回 0' },
      continues: null,
      repair: {
        origin: 'initial',
        risk: 'low',
        cause: '读数入口没有默认值',
        principle: '所有读数入口走同一个默认值',
        solution: '在读数入口补上默认值',
        cases: [{ test: 'unit', input: { kind: 'empty' }, expected: { value: 2 } }],
        failure: 'execution'
      }
    })]
  })
  await writeReview(rendered.resultPath, review)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  assert.deepEqual(ingested.verifyIds, ['S01-R1-1'])
  // No fix round is opened straight from the review result, and no Lead verdict is asked for.
  assert.equal((await readModule(world.moduleDir)).slices[0].usage.S01.fixRounds, 0)
  const verified = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.status, 'fixing')
  assert.equal(verified.dispatchHint.transport, 'new')
  assert.equal(verified.dispatchHint.name, 'tasker-s01-r1')
  assert.match(String(verified.implPath), /[\\/]S01-fix-R1\.json$/)
  assert.ok(existsSync(join(world.moduleDir, 'S01', 'results')), '修复结果目录不存在')
  const fixing = (await readModule(world.moduleDir)).slices[0]
  assert.equal(fixing.usage.S01.fixRounds, 1)
  assert.equal(fixing.frozenCases.part, 'S01')
  assert.equal(fixing.frozenCases.contractAsOf, (await readModule(world.moduleDir)).contract?.asOf ?? null)
  assert.deepEqual(fixing.frozenCases.authorization.scope, ['src/', 'test/'])
  assert.deepEqual(fixing.frozenCases.cases.map((item) => item.id), ['S01-R1-1'])
  assert.equal(fixing.issues.find((item) => item.id === 'S01-R1-1').executedRepairs.length, 1)
})

test('an explicitly added regular fix round can run and still needs independent review', async (t) => {
  const world = await setupWorld(t)
  const { moduleDir, teams, tools, repo } = world
  const sliceId = 'S01'
  const tool = world.tool = makeTool({ teams, tools, config: { ...CONFIG, budget: { fixRounds: 3, dispatches: 10 } } })
  const run = (action, params = {}) => tool.execute({ action, moduleDir, sliceId, ...params }, EXEC)
  const { confirmed } = await startAndConfirm(world, sliceId)
  const resultPath = resultPathOf(moduleDir, sliceId)
  await claimTask(teams, confirmed.implTaskId)
  await writeFileIn(repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPath, { filesTouched: ['src/shared.js'] })
  await completeTask(teams, confirmed.implTaskId)
  assert.equal((await run('check', { resultPath })).ok, true)

  const { rendered } = await renderReview(world, sliceId, [blockerFinding({
    evidence: 'src/shared.js:1',
    repair: { origin: 'initial', risk: 'core', solution: '空读数返回零' }
  })])
  const stored = await readModule(moduleDir)
  assert.equal(stored.workflow, 'C')
  assert.equal(stored.slices[0].reviewFlow, 2)
  assert.equal(stored.slices[0].deliveryV2, undefined)
  Object.assign(stored.slices[0].usage[sliceId], { fixRounds: 2, dispatches: 9, independentReviews: 1 })
  await writeFile(join(moduleDir, 'module.json'), JSON.stringify(stored), 'utf8')
  const stopped = await ingestReview(world, sliceId, rendered)
  assert.equal(stopped.kind, 'fix-limit', stopped.text)
  assert.match(stopped.reason, /2\/2/)
  const exhausted = await readModule(moduleDir)
  exhausted.slices[0].usage[sliceId].dispatches = 10
  assert.equal(exhausted.slices[0].reviews[0].ingestedAt, '2026-02-03T04:05:06.000Z')
  const [id] = stopped.issueIds
  const budget = { userQuote: '再加一轮修复和三次派发', addFixRounds: 1, addDispatches: 3 }
  const unreceived = structuredClone(exhausted)
  unreceived.slices[0].reviews[0].ingestedAt = null
  const modulePath = join(moduleDir, 'module.json')
  await writeFile(modulePath, JSON.stringify(unreceived), 'utf8')
  const sourceError = /第 1 轮审查.*还没有收件登记/
  await assert.rejects(() => run('resolve', { ...budget, issueOutcomes: [{ id, outcome: 'fix' }] }), sourceError)
  const resumed = await run('resolve', budget)
  assert.equal(resumed.status, 'verifying', resumed.text)
  const refused = await run('review-verify').catch((error) => error)
  const { fixRounds, dispatches } = (await readModule(moduleDir)).slices[0].usage[sliceId]
  assert.deepEqual({
    fixBookCreated: existsSync(fixTaskBookPathOf(moduleDir, sliceId, sliceId, 1)),
    fixDispatched: refused.dispatchHint !== undefined,
    usage: { fixRounds, dispatches }
  }, { fixBookCreated: false, fixDispatched: false, usage: { fixRounds: 2, dispatches: 10 } })
  assert.equal(existsSync(fixIssuesPathOf(moduleDir, sliceId, sliceId, 1)), false)
  assert.match(refused.message, sourceError)

  await writeFile(modulePath, JSON.stringify(exhausted), 'utf8')
  const restored = await run('resolve', budget)
  assert.equal(restored.status, 'verifying', restored.text)
  const fixed = await run('review-verify')
  assert.equal(fixed.ok, true, fixed.reason ?? fixed.text)
  assert.equal(fixed.status, 'fixing')
  assert.equal(fixed.dispatchHint.transport, 'new')
  assert.equal(fixed.handoff.role, 'tasker')
  assert.ok(existsSync(fixed.findingsPath))
  assert.ok(existsSync(fixed.taskBookPath))
  const fixing = (await readModule(moduleDir)).slices[0]
  assert.deepEqual(fixing.usage[sliceId], {
    fixRounds: 3, dispatches: 11, expertFixes: 0, arbitrations: 0, independentReviews: 1
  })
  const status = await run('status')
  assert.match(status.text, /已派发 11\/13 次、已修 3\/3 轮/)

  await writeFileIn(repo, 'src/shared.js', 'export const value = 0\n')
  await writeDelivery(fixed.implPath, {
    filesTouched: ['src/shared.js'], replies: [{ id, result: 'fixed', how: '改为零', evidence: 'src/shared.js:1' }]
  })
  const checked = await run('check', { resultPath: fixed.implPath })
  assert.equal(checked.ok, true, checked.reason ?? checked.text)
  const recheck = await run('review-render')
  assert.equal(recheck.ok, true, recheck.reason ?? recheck.text)
  assert.equal(recheck.dispatchHint.transport, 'new')
  assert.notEqual(recheck.dispatchHint.name, rendered.dispatchHint.name)
  const after = (await readModule(moduleDir)).slices[0]
  assert.equal(after.reviews.at(-1).mode, 'independent')
  assert.equal(after.usage[sliceId].independentReviews, 2)
  assert.equal(after.usage[sliceId].dispatches, 12)
})
