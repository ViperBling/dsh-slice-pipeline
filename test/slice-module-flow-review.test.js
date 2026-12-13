/**
 * The review stage: what a Reviewer finding means, review rounds, verification, fix rounds, and the
 * report and package the stage hands on.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readModule } from '../lib/slice-module/store.js'
import { renderReviewAppendix } from '../lib/slice-module/report.js'
import { renderReviewPackage } from '../lib/slice-module/review-pack.js'
import {
  fixIssuesPathOf, fixTaskBookPathOf, report as reportAction, reviewTaskBookPathOf
} from '../lib/slice-module/slice-actions.js'
import {
  classifyFindings, clueNotesOf, decideNext, isQuestion, REACHABILITY_KINDS, validateReview
} from '../lib/slice-module/issues.js'
import { reviewRender, verifyChecklistOf } from '../lib/slice-module/review-actions.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  FAKE_P4_SCRIPT, fakeAgentTeams, fakeP4State, fakeTools, initParams, outlineSlices, reviewFinding, reviewResult,
  tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import {
  CONFIG, EXEC, PLUGIN_ROOT, claimTask, completeTask, resultPathOf, reviewRound, setupWorld, startAndConfirm
} from './helpers/flow-world.js'

/** A failure condition that can be called true or false, as a Reviewer has to write it. */
const JUDGEABLE_CONDITION = { when: '读数为空且带取消标记时调用结算', actual: '抛出 TypeError', expected: '返回 0' }

/**
 * One Slice record whose issues are the ones a review round just wrote.
 * @param issues - stored issues
 * @param round - the round those issues belong to
 * @returns the Slice record `decideNext` reads
 */
function sliceWithIssues(issues, round = 1) {
  return {
    id: 'S03',
    title: '结算读数',
    parts: [],
    usage: { S03: { dispatches: 1, fixRounds: 0 } },
    reviews: [{ part: 'S03', round, ingestedAt: '2026-02-03T04:05:06.000Z' }],
    issues
  }
}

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

/** A blocker a Reviewer fully wrote: trigger path, judgeable failure condition, explicit continues. */
function blockerFinding(overrides = {}) {
  return reviewFinding({
    severity: 'red',
    category: 'bug',
    failureCondition: JUDGEABLE_CONDITION,
    continues: null,
    ...overrides
  })
}

/**
 * Bring one Slice to the checked state: design confirmed, work delivered, check passed.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @returns the module document after the check
 */
async function checkedSlice(world, sliceId) {
  const { confirmed } = await startAndConfirm(world, sliceId)
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, sliceId), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, resultPath: resultPathOf(world.moduleDir, sliceId)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return readModule(world.moduleDir)
}

/**
 * Render one review round and write the Reviewer's result.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @param findings - the Reviewer's findings
 * @returns `{ rendered, review }`
 */
async function renderReview(world, sliceId, findings) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const review = reviewResult({ checklistSize: rendered.checklistSize, findings })
  await writeReview(rendered.resultPath, review)
  return { rendered, review }
}

/** Ingest the review result that was just written. */
function ingestReview(world, sliceId, rendered) {
  return world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
}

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

test('voiding a review round takes back the verdicts it gave to older problems', async (t) => {
  const world = await setupWorld(t)
  // One external build item: the plugin never runs it, the Lead registers what the editor reported.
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
  const deliver = (replies) => writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    ...(replies === undefined ? {} : { replies })
  })
  const runCheck = () => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)

  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await deliver()
  await completeTask(world.teams, confirmed.implTaskId)
  const firstCheck = await runCheck()
  assert.equal(firstCheck.ok, true, firstCheck.text ?? firstCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)

  // Round 1 finds one blocker, the Lead reproduces it, so a fix round opens.
  const round1 = await reviewRound(world, 'S01', { findings: [blockerFinding({ issue: '读数为空时结算会崩' })] })
  assert.equal(round1.ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.next, 'fix')

  // The fix round is measured by a second check, and round 2 pushes the same problem back as a rebuttal.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await deliver([{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }])
  const secondCheck = await runCheck()
  assert.equal(secondCheck.ok, true, secondCheck.text ?? secondCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round2 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '空读数走的是另一条分支' }]
  })
  assert.equal(round2.ingested.status, 'verifying')
  const raised = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(raised.disputes, 1)
  assert.equal(raised.verdicts.length, 1)

  // The compile result for that very check turns out to be a failure, so round 2 is void.
  const failed = await build(false, 'Build finished with 3 errors')
  assert.equal(failed.ok, false)
  assert.equal(failed.sendBack, true)
  const rolled = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  // The dispute round 2 raised goes away with it, and so does the verdict that raised it. The verification
  // conclusion of round 1 was never part of round 2, so it stays.
  assert.equal(rolled.disputes, 0)
  assert.equal(rolled.verdicts.length, 0)
  assert.equal(rolled.status, 'open')
  assert.equal(rolled.verifyResult, 'confirmed')

  // A third round may disagree again: this is the only dispute on record, so the flow goes on to the
  // verification instead of stopping on a count the void round had already produced.
  await deliver([{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }])
  const thirdCheck = await runCheck()
  assert.equal(thirdCheck.ok, true, thirdCheck.text ?? thirdCheck.reason)
  assert.equal((await build(true, 'Build succeeded')).ok, true)
  const round3 = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'refute-rejected', evidence: '空读数走的是另一条分支' }]
  })
  assert.equal(round3.ingested.ok, true, round3.ingested.text ?? round3.ingested.reason)
  assert.equal(round3.ingested.status, 'verifying')
  const again = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(again.disputes, 1)
})

test('a ruling the user gave survives a stop that only asked for more budget', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '交付回执的字段名和契约对不上', category: 'contract' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  // A contract problem stops the round before anything was run, so this blocker has no conclusion yet.
  assert.equal(ingested.ok, false)
  assert.equal(ingested.kind, 'review-contract')
  // The fix rounds of this part are used up as well, so the ruling below cannot open a round either.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage.S01.fixRounds = 2
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const ruled = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这条要修，别记待办',
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'fix' }]
  }, EXEC)
  assert.equal(ruled.ok, false)
  assert.equal(ruled.kind, 'fix-limit')
  const decided = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  // The ruling lives on the issue as a ruling, with the part and the round it was made for, and it never
  // wears the shape of something the Lead ran.
  assert.deepEqual(decided.userDecision.outcome, 'fix')
  assert.equal(decided.userDecision.part, 'S01')
  assert.equal(decided.userDecision.round, 1)
  assert.ok(decided.userDecision.basis.includes('这条要修'), decided.userDecision.basis)
  assert.equal(decided.verifyResult, undefined)
  assert.equal(decided.verifyEvidence, undefined)

  // Only the budget is added this time. The problem the user already ruled on must not come back as one
  // nobody settled just because the parameter is missing from this call.
  const lifted = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再加一轮修复', addFixRounds: 1
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'fixing')
  assert.deepEqual(lifted.fixListIds, ['S01-R1-1'])
})

test('a snapshot check that cannot run refuses the verification without voiding the round', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')

  // The two trees cannot be compared any more - the baseline is gone - and that is not the same thing as
  // a tree that provably moved. Nothing may be thrown away on "I could not look".
  const stored = await readModule(world.moduleDir)
  stored.slices[0].snapshots = { ...stored.slices[0].snapshots, base: '' }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
    }, EXEC),
    /没法比较工作区快照[\s\S]*没有作废/
  )
  const kept = (await readModule(world.moduleDir)).slices[0]
  // The checklist, the round and the findings are all still there, so the same call can simply be retried.
  assert.equal(kept.status, 'verifying')
  assert.deepEqual(kept.verify.issueIds, ['S01-R1-1'])
  assert.equal(kept.reviews[0].invalidated, undefined)
  assert.equal(kept.issues[0].status, 'open')
  assert.equal(kept.issues[0].outcome, null)
  assert.equal(kept.issues[0].verifyResult, undefined)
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
  const runCheck = () => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)

  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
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

test('a clue field the Reviewer wrote wrong is a hint, not a reason to refuse the round', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  // A number where the entrance belongs, and the reachability level with another capitalisation.
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩', entry: 1, reachability: 'Contrived' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  assert.ok(ingested.text.includes('线索字段'), ingested.text)
  const issue = (await readModule(world.moduleDir)).slices[0].issues[0]
  assert.equal(issue.entry, null)
  // The level the Reviewer meant is read, and the checklist shows it instead of calling it missing.
  assert.equal(issue.reachability, 'contrived')
  assert.ok(ingested.text.includes('可达性：contrived'), ingested.text)
})

test('a clue field that is missing or wrong only becomes a hint', () => {
  const review = reviewResult({
    findings: [
      blockerFinding({ issue: '读数为空时结算会崩', entry: 1, reachability: 'Contrived' }),
      blockerFinding({ issue: '取消后结算仍会崩', entry: 'no-such-entrance', reachability: 'sure-thing' })
    ]
  })
  // The two clues may arrive as a number or as a word outside the list: the round is still usable, and the
  // task book fields that decide a fix round are the only ones that can send it back.
  assert.deepEqual(validateReview(review), [])
  const notes = clueNotesOf(review)
  assert.equal(notes.length, 3, notes.join(' / '))
  assert.equal(notes.filter((note) => note.includes('entry')).length, 2, notes.join(' / '))
  assert.equal(notes.filter((note) => note.includes('reachability')).length, 1, notes.join(' / '))
  assert.ok(notes.every((note) => note.includes('不影响收件')), notes.join(' / '))
  const issues = classifyFindings(review.findings, { partId: 'S03', round: 1 })
  // A level written in another case is the level the Reviewer meant, never an invented one.
  assert.deepEqual(issues.map((issue) => issue.entry), [null, null])
  assert.deepEqual(issues.map((issue) => issue.reachability), ['contrived', null])
  assert.deepEqual(issues.map((issue) => issue.status), ['open', 'open'])
})

test('the checklist says why the earlier fix did not close the hole', () => {
  const repeated = classifyFindings([blockerFinding({
    continues: 'S03-R1-1', whyNotClosed: '上一轮只补了空数组分支', entry: 'user-input'
  })], { partId: 'S03', round: 2 })[0]
  const closed = { ...repeated, id: 'S03-R1-1', round: 1, status: 'closed', outcome: 'fixed' }
  const text = verifyChecklistOf({
    sliceId: 'S03', round: 2, issues: [repeated], allIssues: [closed, repeated]
  }).join('\n')
  assert.ok(text.includes('上次没堵住的原因：上一轮只补了空数组分支'), text)
  // The closing lines say what the action really does: every conclusion is needed, and any blocker that
  // still stands opens the fix round.
  assert.ok(text.includes('结论一条不少地交上来之后才处理'), text)
  assert.ok(!text.includes('全 confirmed 到齐才开修复轮'), text)
})

test('a verification refuses a work tree that moved after the check and leaves the way back', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [blockerFinding({ issue: '读数为空时结算会崩' })])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')

  // The user edits a file of this part after the check, so the checklist no longer describes the tree.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 99\n')
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
    }, EXEC),
    /工作区又变了[\s\S]*作废[\s\S]*review-render/
  )
  // The whole round is void in one write: no verdict landed, the checklist is gone and the Slice is back
  // where it can be checked again.
  const refused = (await readModule(world.moduleDir)).slices[0]
  assert.equal(refused.status, 'implementing')
  assert.equal(refused.verify, undefined)
  assert.equal(refused.reviews[0].invalidated, true)
  assert.equal(refused.issues[0].status, 'closed')
  assert.equal(refused.issues[0].outcome, 'invalidated')
  assert.equal(refused.issues[0].verifyResult, undefined)

  // The path the message names really works: hand the work back in and check it again.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'checked')
})

test('conclusions that could not be dispatched are kept and resumed, and a settled item stays settled', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩' }),
    blockerFinding({ issue: '取消后结算仍会崩' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')

  // The dispatches of this part are used up, so the fix round cannot go out.
  const stored = await readModule(world.moduleDir)
  stored.slices[0].usage.S01.dispatches = 10
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const stopped = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '跑 20 组带取消标记的输入都没崩' }
    ]
  }, EXEC)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.needsUser, true)
  // Nothing about the verdicts is lost: they are on the issues and the checklist has nothing left to ask.
  const afterStop = (await readModule(world.moduleDir)).slices[0]
  assert.equal(afterStop.status, 'blocked')
  assert.deepEqual(afterStop.verify.issueIds, [])
  const confirmed = afterStop.issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(confirmed.verifyResult, 'confirmed')
  assert.equal(confirmed.verifyRound, 1)
  assert.match(confirmed.verifyEvidence, /TypeError/)
  assert.equal(afterStop.issues.find((issue) => issue.id === 'S01-R1-2').outcome, 'refuted-by-verify')

  // The user adds dispatches and settles the remaining problem into the backlog.
  const lifted = await world.tool.execute({
    action: 'resolve',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    userQuote: '这条先记到待办',
    addDispatches: 5,
    issueOutcomes: [{ id: 'S01-R1-1', outcome: 'backlog' }]
  }, EXEC)
  assert.equal(lifted.ok, true, lifted.text ?? lifted.reason)
  assert.equal(lifted.status, 'verifying')
  // A verdict may not overwrite the ending the user just gave that problem.
  await assert.rejects(
    () => world.tool.execute({
      action: 'review-verify',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'refuted', evidence: '这条其实复现不了' }]
    }, EXEC),
    /不在这一轮的待核实清单里/
  )
  const backlogged = (await readModule(world.moduleDir)).slices[0].issues.find((issue) => issue.id === 'S01-R1-1')
  assert.equal(backlogged.outcome, 'backlog')
  // With every conclusion already on record the call goes on to the decision instead of asking again.
  const resumed = await world.tool.execute({
    action: 'review-verify', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(resumed.ok, true, resumed.text ?? resumed.reason)
  assert.equal(resumed.next, 'reviewed')
})

test('the report says in words why a problem was closed and what proved it', () => {
  const issues = [
    {
      id: 'S03-R1-1',
      severity: 'red',
      issue: '读数为空时结算会崩',
      status: 'closed',
      outcome: 'refuted-by-verify',
      verifyResult: 'refuted',
      verifyEvidence: '跑 20 组空读数都没崩，读 src/settle.js:12 先被短路了'
    },
    {
      id: 'S03-R1-2',
      severity: 'red',
      issue: '取消后结算仍会崩',
      status: 'closed',
      outcome: 'refute-accepted',
      verdicts: [{ round: 2, status: 'refute-accepted', evidence: '那不是缺陷，文档里允许这样用' }]
    },
    {
      id: 'S03-R1-3',
      severity: 'red',
      issue: '价格为空时结算会崩',
      status: 'closed',
      outcome: 'fixed',
      verifyResult: 'confirmed',
      // The run that reproduced the bug stays on the issue for good, and it says nothing about the fix.
      verifyEvidence: '输入 X 会崩',
      verdicts: [{ round: 2, status: 'resolved', evidence: '同一输入不再崩' }]
    }
  ]
  const text = renderReviewAppendix({ reviews: [], issues }).join('\n')
  // A closed outcome is printed in words a reader can use, and the evidence it was closed on is on the
  // same row: a bare `refuted-by-verify` told nobody why the problem went away.
  assert.ok(text.includes('实测驳回（有证据证明不成立）'), text)
  assert.ok(text.includes('实测证据：跑 20 组空读数都没崩'), text)
  assert.ok(text.includes('反驳成立'), text)
  assert.ok(text.includes('复审证据：那不是缺陷'), text)
  assert.ok(!text.includes('| refuted-by-verify |'), text)
  // The ending picks the evidence: a `fixed` problem is proved by the round that closed it, never by the
  // run that once reproduced it, or every fixed row would still read "it crashes".
  assert.ok(text.includes('复审证据：同一输入不再崩'), text)
  assert.equal(text.includes('输入 X 会崩'), false, text)

  // The review package keeps the same history, so it makes the same choice.
  const packageText = renderReviewPackage({
    slice: { id: 'S03', scope: [], title: '结算', delivers: '结算逻辑' },
    partId: 'S03',
    round: 3,
    closedIssues: issues
  }).text
  const history = packageText.slice(packageText.indexOf('已经关掉的问题'))
  assert.ok(history.includes('| 修了 | 同一输入不再崩 |'), history)
  assert.equal(history.includes('输入 X 会崩'), false, history)
})

test('the next review package carries the problems that are already closed', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  // One blocker is reproduced and one is refuted in the same round: only the reproduced one is fixed.
  const { rendered } = await renderReview(world, 'S01', [
    blockerFinding({ issue: '读数为空时结算会崩' }),
    blockerFinding({ issue: '取消后结算仍会崩' })
  ])
  const ingested = await ingestReview(world, 'S01', rendered)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [
      { id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' },
      { id: 'S01-R1-2', result: 'refuted', evidence: '读 src/shared.js:12，取消标记先被短路了' }
    ]
  }, EXEC)
  assert.equal(verified.next, 'fix')
  assert.deepEqual(verified.fixListIds, ['S01-R1-1'])

  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空读数按 0 处理', evidence: 'src/shared.js:1' }]
  })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  const next = await reviewRound(world, 'S01', {
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改完再跑同一组输入不再抛错' }],
    ingest: false
  })
  const packageText = await readFile(next.rendered.packagePath, 'utf8')
  // The closed problem is history, not a question: its number, its failure condition and the evidence of
  // the run that refuted it all travel with the material, so it is not reported as new.
  assert.ok(packageText.includes('已经关掉的问题'), packageText)
  const historyBlock = packageText.slice(packageText.indexOf('已经关掉的问题'))
  assert.ok(historyBlock.includes('S01-R1-2'), historyBlock)
  assert.ok(historyBlock.includes(`当${JUDGEABLE_CONDITION.when}时`), historyBlock)
  assert.ok(historyBlock.includes('驳回：Lead 有证据证明不成立'), historyBlock)
  assert.ok(historyBlock.includes('取消标记先被短路了'), historyBlock)
  // It is not part of the previous-round table, so the round is not asked to answer for it.
  const tableBlock = packageText.slice(
    packageText.indexOf('## 上一轮的问题和 Tasker 的答复'),
    packageText.indexOf('请对上面每一个编号给出')
  )
  assert.equal(tableBlock.includes('S01-R1-2'), false, tableBlock)
  await writeReview(next.rendered.resultPath, reviewResult({
    checklistSize: next.rendered.checklistSize,
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改完再跑同一组输入不再抛错' }]
  }))
  const round2 = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: next.rendered.resultPath
  }, EXEC)
  // previous only has to cover the fix list of round 1, which never named the refuted problem.
  assert.equal(round2.ok, true, round2.text ?? round2.reason)
})

/** A P4 workspace with a fake server and an approved outline, without a real Unity or P4 install. */
async function setupP4ReviewWorld(t) {
  const root = await tempDir(t)
  const repo = join(root, 'p4ws')
  await writeFileIn(repo, 'Assets/Existing.cs', 'public class Existing {}\n')
  const p4 = await fakeP4State(root, {
    info: { clientName: 'test-client', clientRoot: repo, unicode: 'enabled', clientCase: '0' },
    opened: []
  })
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => CONFIG,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    p4: p4.override,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  const moduleDir = join(root, 'module')
  const initialized = await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{ name: 'main', vcs: 'p4', root: repo, build: [], tests: [] }]
  }), EXEC)
  assert.equal(initialized.ok, true, initialized.text ?? initialized.reason)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, tool, p4, board, teams: board.teams }
}

test('P4 review and report artifacts stay separate from complete machine evidence', async (t) => {
  const world = await setupP4ReviewWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01', {
    design: { scope: ['Assets/', 'Assets/Manual.cs.meta'] }
  })
  await claimTask(world.teams, confirmed.implTaskId)
  const changed = [
    'Assets/Foo.cs',
    'Assets/Foo.cs.meta',
    'Assets/Legacy.cs',
    'Assets/Folder/Bar.cs',
    'Assets/Folder.meta',
    'Assets/Manual.cs.meta'
  ]
  await writeFileIn(world.repo, 'Assets/Foo.cs', 'public class Foo {}\n')
  await writeFileIn(world.repo, 'Assets/Foo.cs.meta', 'guid: foo\n')
  const legacyBytes = Buffer.concat([
    Buffer.from('public class Legacy { /* ', 'utf8'),
    Buffer.from([0xc4, 0xe3]),
    Buffer.from(' */\r\n', 'utf8')
  ])
  await writeFile(join(world.repo, 'Assets', 'Legacy.cs'), legacyBytes)
  await writeFileIn(world.repo, 'Assets/Folder/Bar.cs', 'public class Bar {}\n')
  await writeFileIn(world.repo, 'Assets/Folder.meta', 'guid: folder\n')
  await writeFileIn(world.repo, 'Assets/Manual.cs.meta', 'guid: reviewed-by-a-person\n')
  const server = await world.p4.read()
  await world.p4.write({
    ...server,
    opened: changed.map((path) => ({
      depotFile: `//depot/${path}`,
      clientFile: `//test-client/${path}`,
      action: 'add',
      change: '100'
    }))
  })
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: changed })
  await completeTask(world.teams, confirmed.implTaskId)
  const firstCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(firstCheck.ok, true, firstCheck.text ?? firstCheck.reason)
  const firstRecord = JSON.parse(await readFile(firstCheck.checkFile, 'utf8'))
  const firstMachineBytes = await readFile(firstRecord.patchPath)
  assert.equal(createHash('sha256').update(firstMachineBytes).digest('hex'), firstRecord.patchSha256)
  assert.equal(firstMachineBytes.includes(Buffer.from([0xc4, 0xe3])), true)

  const first = await reviewRound(world, 'S01', {
    findings: [blockerFinding({ file: 'Assets/Foo.cs', line: 1, issue: '自动配套文件需要单独核对' })]
  })
  assert.equal(first.ingested.ok, true, first.ingested.text ?? first.ingested.reason)
  assert.equal(first.rendered.scope, 'full')
  const fullHuman = first.rendered.humanPatch
  const fullMachine = await readFile(fullHuman.sourcePath)
  const fullHumanBytes = await readFile(fullHuman.path)
  const fullText = fullHumanBytes.toString('utf8')
  assert.ok(fullMachine.toString('utf8').includes('diff --git a/Assets/Foo.cs.meta'))
  assert.ok(fullMachine.toString('utf8').includes('diff --git a/Assets/Folder.meta'))
  assert.equal(fullText.includes('diff --git a/Assets/Foo.cs.meta'), false)
  assert.equal(fullText.includes('diff --git a/Assets/Folder.meta'), false)
  assert.ok(fullText.includes('diff --git a/Assets/Foo.cs '))
  assert.ok(fullText.includes('diff --git a/Assets/Folder/Bar.cs '))
  assert.ok(fullText.includes('diff --git a/Assets/Manual.cs.meta'))
  assert.equal(fullHuman.sha256, createHash('sha256').update(fullHumanBytes).digest('hex'))
  assert.equal(fullHuman.sourceSha256, createHash('sha256').update(fullMachine).digest('hex'))
  assert.notEqual(fullHuman.path, firstRecord.patchPath)
  const fullPackage = await readFile(first.rendered.packagePath, 'utf8')
  assert.ok(fullPackage.includes(fullHuman.sha256), fullPackage)
  assert.ok(fullPackage.includes(fullHuman.sourceSha256), fullPackage)
  assert.ok(fullPackage.includes('内联预览已省略'), fullPackage)
  assert.equal(fullPackage.includes('~~~diff'), false, fullPackage)
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: '机器与人审文件已经逐段核对' }]
  }, EXEC)
  assert.equal(verified.next, 'fix', verified.text ?? verified.reason)

  await writeFileIn(world.repo, 'Assets/Foo.cs.meta', 'guid: foo\nfileFormatVersion: 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['Assets/Foo.cs.meta'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '重新生成人审视图', evidence: '人审文件只保留源码差异' }]
  })
  const secondCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(secondCheck.ok, true, secondCheck.text ?? secondCheck.reason)
  const secondRecord = JSON.parse(await readFile(secondCheck.checkFile, 'utf8'))
  const secondMachineBytes = await readFile(secondRecord.patchPath)
  const second = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'increment', second.reason)
  assert.deepEqual(second.humanPatch.patchStats.files, [])
  assert.deepEqual(second.humanPatch.omittedFiles, ['Assets/Foo.cs.meta'])
  assert.equal(await readFile(second.humanPatch.path, 'utf8'), '')
  assert.equal(second.humanPatch.sha256, createHash('sha256').update(Buffer.alloc(0)).digest('hex'))
  const incrementMachineBytes = await readFile(second.humanPatch.sourcePath)
  const incrementMachine = incrementMachineBytes.toString('utf8')
  assert.equal(second.humanPatch.sourceSha256, createHash('sha256').update(incrementMachineBytes).digest('hex'))
  assert.ok(incrementMachine.includes('diff --git a/Assets/Foo.cs.meta'))
  const incrementPackage = await readFile(second.packagePath, 'utf8')
  assert.ok(incrementPackage.includes('无人审源码差异'), incrementPackage)
  assert.ok(incrementPackage.includes(second.humanPatch.sourceSha256), incrementPackage)
  assert.equal(incrementPackage.includes('Assets/Manual.cs.meta'), false, incrementPackage)
  const retried = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(retried.ok, true, retried.text ?? retried.reason)
  assert.equal(retried.redispatch, true)
  assert.equal(retried.packagePath, second.packagePath)
  assert.deepEqual(retried.humanPatch, second.humanPatch)

  // A record written before the independent human fields existed still ingests and reports normally.
  const legacy = await readModule(world.moduleDir)
  delete legacy.slices[0].reviews[legacy.slices[0].reviews.length - 1].humanPatch
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(legacy, null, 2)}\n`, 'utf8')
  await writeReview(retried.resultPath, reviewResult({
    checklistSize: second.checklistSize,
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '最终人审视图只含源码差异' }]
  }))
  const secondIngested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: retried.resultPath
  }, EXEC)
  assert.equal(secondIngested.ok, true, secondIngested.text ?? secondIngested.reason)

  const offline = await world.p4.read()
  delete offline.changes['100']
  await world.p4.write(offline)
  const wrapper = join(world.root, 'report-gate.mjs')
  const marker = join(world.root, 'report-gate-started')
  const release = join(world.root, 'report-gate-release')
  await writeFile(wrapper, [
    "import { spawn } from 'node:child_process'",
    "import { existsSync, writeFileSync } from 'node:fs'",
    "import { setTimeout as delay } from 'node:timers/promises'",
    'const [script, marker, release, ...args] = process.argv.slice(2)',
    "if (args.includes('change') && args.includes('-o')) {",
    '  writeFileSync(marker, String(process.pid))',
    '  while (!existsSync(release)) await delay(10)',
    '}',
    'const child = spawn(process.execPath, [script, ...args], { stdio: \'inherit\', env: process.env })',
    "child.on('close', (code) => process.exit(code ?? 1))",
    ''
  ].join('\n'), 'utf8')
  const reportContext = (config, p4) => ({
    exec: EXEC,
    config,
    teams: world.teams,
    tools: world.tools,
    pluginRoot: PLUGIN_ROOT,
    now: () => '2026-02-03T04:05:06.000Z',
    p4
  })
  const stale = reportAction({ moduleDir: world.moduleDir, sliceId: 'S01' }, reportContext(
    { ...CONFIG, p4CodeExtensions: ['.shader'] },
    { ...world.p4.override, prefixArgs: [wrapper, FAKE_P4_SCRIPT, marker, release] }
  ))
  for (let attempt = 0; attempt < 1000 && !existsSync(marker); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(marker), true, '报告竞争没有走到受控停点')
  const reported = await reportAction({ moduleDir: world.moduleDir, sliceId: 'S01' }, reportContext(CONFIG, world.p4.override))
  const winnerReport = await readFile(reported.reportPath)
  const winnerHuman = await readFile(reported.humanPatch.path)
  await writeFile(release, 'release', 'utf8')
  await assert.rejects(stale, /别的会话刚改过这个模块/)
  assert.deepEqual(await readFile(reported.reportPath), winnerReport)
  assert.deepEqual(await readFile(reported.humanPatch.path), winnerHuman)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const finalBytes = await readFile(reported.humanPatch.path)
  const finalText = finalBytes.toString('utf8')
  assert.equal(finalBytes.includes(Buffer.from([0xc4, 0xe3])), true)
  assert.equal(finalBytes.includes(Buffer.from([0xef, 0xbf, 0xbd])), false)
  assert.ok(finalText.includes('diff --git a/Assets/Foo.cs '))
  assert.ok(finalText.includes('diff --git a/Assets/Manual.cs.meta'))
  assert.equal(finalText.includes('diff --git a/Assets/Foo.cs.meta'), false)
  assert.equal(finalText.includes('diff --git a/Assets/Folder.meta'), false)
  assert.notEqual(reported.humanPatch.sha256, second.humanPatch.sha256)
  assert.equal(reported.humanPatch.sourcePath, secondRecord.patchPath)
  assert.equal(reported.humanPatch.sourceSha256, secondRecord.patchSha256)
  assert.equal(reported.humanPatch.sha256, createHash('sha256').update(finalBytes).digest('hex'))
  const reportText = await readFile(reported.reportPath, 'utf8')
  assert.ok(reportText.includes(`机器 patch 指纹：${secondRecord.patchSha256}`), reportText)
  assert.ok(reportText.includes(`人审 patch 指纹：${reported.humanPatch.sha256}`), reportText)
  assert.equal(reportText.includes('Assets/Foo.cs.meta'), false, reportText)
  assert.deepEqual(await readFile(firstRecord.patchPath), firstMachineBytes)
  assert.deepEqual(await readFile(secondRecord.patchPath), secondMachineBytes)
})

test('a stale increment cannot replace a winning full review package', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(
    world.repo,
    'src/shared.js',
    'export const value = 2\n// one\n// two\n// three\n// four\n// five\n'
  )
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const first = await renderReview(world, 'S01', [blockerFinding({ issue: '需要核对新一轮材料' })])
  const firstIngested = await ingestReview(world, 'S01', first.rendered)
  assert.equal(firstIngested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: '已核对触发路径' }]
  }, EXEC)
  assert.equal(verified.next, 'fix', verified.text ?? verified.reason)
  await writeFileIn(
    world.repo,
    'src/shared.js',
    'export const value = 2\n// one\n// two\n// three\n// four\n// five\n// six\n'
  )
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '补充一条注释', evidence: 'src/shared.js:7' }]
  })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  const context = (collectCallers) => ({
    exec: EXEC,
    config: CONFIG,
    teams: world.teams,
    tools: world.tools,
    pluginRoot: PLUGIN_ROOT,
    now: () => '2026-02-03T04:05:06.000Z',
    collectCallers
  })
  const emptyCallers = async () => ({ results: [], skipped: [] })
  let lookupCalls = 0
  let markStarted
  let release
  const started = new Promise((resolve) => { markStarted = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  const stale = reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01' }, context(async () => {
    lookupCalls += 1
    if (lookupCalls === 1) {
      markStarted()
      await gate
    }
    return { results: [], skipped: [] }
  }))
  await started
  const winner = await reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01', full: true }, context(emptyCallers))
  assert.equal(winner.scope, 'full')
  const artifacts = [winner.packagePath, winner.humanPatch.path, winner.humanPatch.sourcePath, winner.taskBookPath]
  const before = await Promise.all(artifacts.map((path) => readFile(path)))
  release()
  await assert.rejects(stale, /别的会话刚改过这个模块/)
  assert.equal(lookupCalls, 1)
  const after = await Promise.all(artifacts.map((path) => readFile(path)))
  assert.deepEqual(after, before)
  const stored = await readModule(world.moduleDir)
  const latest = stored.slices[0].reviews[stored.slices[0].reviews.length - 1]
  assert.equal(latest.scope, 'full')
  assert.deepEqual(latest.humanPatch, winner.humanPatch)
})

test('a material write failure leaves no claimable review task', async (t) => {
  const world = await setupWorld(t)
  await checkedSlice(world, 'S01')
  const sourcePath = join(world.moduleDir, 'S01', 'S01-R1-full.patch')
  await mkdir(sourcePath, { recursive: true })
  const taskBookPath = reviewTaskBookPathOf(world.moduleDir, 'S01', 'S01', 1)
  let failure = null
  await assert.rejects(
    world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    (error) => {
      failure = error
      return true
    }
  )
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
  assert.equal((stored.slices[0].reviews ?? []).length, 0)
  assert.equal(existsSync(taskBookPath), false)
  const reviewTasks = world.teams.listTasks().filter((task) => task.subject.includes('审查'))
  assert.equal(reviewTasks.length, 1)
  assert.equal(reviewTasks[0].status, 'completed')
  assert.ok(failure.message.includes(reviewTasks[0].id), failure.message)
  assert.ok(failure.message.includes('未派发'), failure.message)
})
