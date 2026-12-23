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
  report as reportAction, reviewTaskBookPathOf
} from '../lib/slice-module/slice-actions.js'
import {
  classifyFindings, clueNotesOf, validateReview
} from '../lib/slice-module/issues.js'
import { reviewRender, verifyChecklistOf } from '../lib/slice-module/review-actions.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  FAKE_P4_SCRIPT, fakeAgentTeams, fakeP4State, fakeTools, initParams, makeLegacySlice, outlineSlices, reviewResult, tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import {
  CONFIG, EXEC, PLUGIN_ROOT, claimTask, completeTask, resultPathOf, reviewRound, setupWorld, startAndConfirm
} from './helpers/flow-world.js'
import {
  JUDGEABLE_CONDITION, blockerFinding, checkedSlice, ingestReview, renderReview
} from './helpers/review-world.js'

/**
 * The recovery, budget, P4 and package half of the review-stage skeleton: the tests split out of
 * `slice-module-flow-review.test.js` after the single file hit the 120 s file-level test timeout. The
 * cases are byte-for-byte the same ones; only the shared helpers moved to `helpers/review-world.js`.
 */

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
  const runCheck = async () => {
    const checked = await world.tool.execute({
      action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
    }, EXEC)
    return checked
  }

  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await deliver()
  await completeTask(world.teams, confirmed.implTaskId)
  // The checks below are old-protocol ones: build the stored shape once, before the first one.
  await makeLegacySlice(world, 'S01')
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
  // The module lives in the project-local `<repo>/AIOut/<name>` shape, so the report's isolation
  // re-check has a real product rule to prove and reads the opened table (`p4 opened`) for it.
  const moduleDir = join(repo, 'AIOut', 'p4review')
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
  await makeLegacySlice(world, 'S01')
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

  const callsBeforeReports = (await world.p4.read()).calls?.length ?? 0
  const wrapper = join(world.root, 'report-gate.mjs')
  const marker = join(world.root, 'report-gate-started')
  const release = join(world.root, 'report-gate-release')
  await writeFile(wrapper, [
    "import { spawn } from 'node:child_process'",
    "import { existsSync, writeFileSync } from 'node:fs'",
    "import { setTimeout as delay } from 'node:timers/promises'",
    'const [script, marker, release, ...args] = process.argv.slice(2)',
    "if (args.includes('opened')) {",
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
  // The ordinary native P4 report neither creates nor reads a module CL: it only reads `p4 opened` for
  // the tree/isolation re-check and never calls `p4 change` (-i or -o).
  assert.equal(reported.moduleCl, null)
  assert.equal(reportText.includes('模块 CL'), false, reportText)
  const reportState = await world.p4.read()
  const reportCalls = (reportState.calls ?? []).slice(callsBeforeReports)
  assert.equal(reportCalls.some((call) => call.includes('opened')), true, JSON.stringify(reportCalls))
  assert.equal(reportCalls.some((call) => call.includes('change')), false, JSON.stringify(reportCalls))
  const afterReportModule = await readModule(world.moduleDir)
  assert.equal('cls' in afterReportModule, false)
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
  await makeLegacySlice(world, 'S01')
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
