/**
 * Whole-slice review mode, agent-driven retries without a hard send-back cap, and external evidence
 * that no longer blocks review-render while report keeps the final gate.
 *
 * Three end-to-end regressions cover the whole-slice review change: the tool entry points run against
 * a real temporary Git repository, a real module store and the fake team service. The per-part flow,
 * budget stop and fix-round budget paths are covered by the existing flow/budget skeletons.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readModule } from '../lib/slice-module/store.js'
import {
  EXEC, claimTask, resultPathOf, setupWorld, startAndConfirm, writeDesign
} from './helpers/flow-world.js'
import {
  reviewResult, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

const SLICE_ID = 'S01'
const PARTS = ['先做状态', '再做动作']
const REQUIREMENTS = [
  { id: 'REQ-1', part: 1, when: '写入状态后读取', expected: '读到刚写入的值' },
  { id: 'REQ-2', part: 1, when: '状态为空时读取', expected: '返回默认值' },
  { id: 'REQ-3', part: 2, when: '触发动作', expected: '按状态执行动作' },
  { id: 'REQ-4', part: 2, when: '动作重复触发', expected: '只执行一次' }
]
const ALL_REQ_IDS = REQUIREMENTS.map((item) => item.id)

/** Mark one workspace build item as an external command the plugin never runs itself. */
async function addExternalBuild(world, name = 'unity') {
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build = [{ name, command: 'Unity -batchmode -quit', external: true }]
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
}

/** Requirement evidence for every designed requirement, each pointing at a changed product file. */
function requirementEvidenceFor(ids, pathOf) {
  return ids.map((id) => ({
    id,
    locations: [{ path: pathOf(id), kind: 'changed', line: 1 }],
    verification: 'node -e "process.exit(0)" 通过'
  }))
}

const runCheck = (world, sliceId = SLICE_ID) => world.tool.execute({
  action: 'check', moduleDir: world.moduleDir, sliceId, resultPath: resultPathOf(world.moduleDir, sliceId)
}, EXEC)

/** One section of a Markdown document, from its heading up to the next heading marker. */
function sectionOf(text, start, end) {
  const from = text.indexOf(start)
  assert.notEqual(from, -1, `文档里缺少小节：${start}`)
  const to = text.indexOf(end, from + start.length)
  return text.slice(from, to === -1 ? undefined : to)
}

/** Start a two-part design with four numbered requirements and ingest it. */
async function designTwoParts(world, extra = {}) {
  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE_ID
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, SLICE_ID, {
    split: { needed: false, parts: PARTS },
    requirements: REQUIREMENTS,
    reviewTier: 'standard',
    ...extra
  })
  const ingested = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: SLICE_ID
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return { started, ingested }
}

/** Write the two product files the two parts are supposed to touch. */
async function writeBothParts(world) {
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'src/actions.js', 'export const action = "run"\n')
}

/** Deliver both changed files and evidence for every numbered requirement. */
async function deliverWhole(world, overrides = {}) {
  await writeDelivery(resultPathOf(world.moduleDir, SLICE_ID), {
    filesTouched: ['src/shared.js', 'src/actions.js'],
    requirementEvidence: requirementEvidenceFor(ALL_REQ_IDS, (id) => (
      id === 'REQ-1' || id === 'REQ-2' ? 'src/shared.js' : 'src/actions.js'
    )),
    ...overrides
  })
}

test('whole-slice mode implements and reviews all parts once, from the initial baseline', { timeout: 360000 }, async (t) => {
  const world = await setupWorld(t)
  await designTwoParts(world)

  // The mode is a closed choice: an unknown value is refused before anything is written.
  await assert.rejects(
    () => world.tool.execute({
      action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE_ID, userQuote: '同意按设计执行',
      reviewMode: 'all-at-once'
    }, EXEC),
    /reviewMode/
  )
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'designed')

  // The user quote deliberately says nothing about "整片": the task book assertions below must not be
  // satisfied by the echoed decision text, only by the whole-slice rendering itself.
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: SLICE_ID, userQuote: '同意按设计执行',
    reviewMode: 'whole-slice'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.match(confirmed.text, /整片/)
  // One implementation task book covers all designed parts and every numbered requirement, in the
  // whole-slice shape: not the per-part "do part 1 now, later parts owe no evidence yet" instructions.
  const taskBook = await readFile(confirmed.taskBookPath, 'utf8')
  assert.ok(taskBook.includes('## 整片一次实施（whole-slice 整片审查模式）'), taskBook)
  assert.equal(taskBook.includes('## 本段'), false, taskBook)
  for (const banned of ['现在做第 1 段', '给你下一段的任务书', '现在不用举证']) {
    assert.equal(taskBook.includes(banned), false, `整片任务书不应出现「${banned}」`)
  }
  for (const part of PARTS) assert.ok(taskBook.includes(part), `整片任务书缺少段说明：${part}`)
  for (const id of ALL_REQ_IDS) {
    assert.ok(taskBook.includes(`### ${id}（整片一起做；这次要交证据）`), `整片任务书应把 ${id} 标为整片一起做、这次要交证据`)
  }
  // A single result path for the whole run, the same default path a single-part Slice uses.
  assert.equal(confirmed.implPath, resultPathOf(world.moduleDir, SLICE_ID))

  let slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.reviewMode, 'whole-slice')
  assert.ok(slice.reviewDeferred && typeof slice.reviewDeferred === 'object', '整片模式要记录延后审查')
  assert.deepEqual(slice.reviewDeferred.parts, ['S01-a', 'S01-b'])
  assert.equal(typeof slice.reviewDeferred.at, 'string')
  // Deferred is neither skipped nor passed: the record says "reviewed once as a whole", not "each part passed".
  assert.notEqual(slice.reviewDeferred.skipped, true)
  assert.notEqual(slice.reviewDeferred.passed, true)
  assert.equal(slice.reviewDeferred.status, undefined)
  // Budget is counted once for the whole Slice, not once per designed part.
  assert.deepEqual(Object.keys(slice.usage), [SLICE_ID])

  await claimTask(world.teams, confirmed.implTaskId)
  await writeBothParts(world)
  await deliverWhole(world)

  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.match(checked.text, /review-render/)
  slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'checked')
  const lastCheck = slice.checks.at(-1)
  // The single whole-slice check covers every requirement across both designed parts.
  assert.deepEqual([...lastCheck.requirementIds].sort(), [...ALL_REQ_IDS].sort())
  assert.deepEqual(Object.keys(slice.usage), [SLICE_ID])
  assert.equal(slice.currentPart, 0)

  // One whole-slice review round: the patch runs from the initial baseline to the final check snapshot
  // and carries both parts' changes while leaving the user's pre-existing work out.
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE_ID
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.reviewMode, 'whole-slice')
  assert.deepEqual(rendered.reviewDeferred?.parts, ['S01-a', 'S01-b'])
  const packageText = await readFile(rendered.packagePath, 'utf8')
  assert.ok(packageText.includes('+export const value = 2'), '整片审查材料应含第 1 段的改动')
  assert.ok(packageText.includes('+export const action = "run"'), '整片审查材料应含第 2 段的改动')
  assert.equal(packageText.includes('+export const legacy = 2'), false, '整片审查材料不应含基线之前的用户改动')
  const questions = sectionOf(packageText, '## 3. 要逐个回答的问题', '## 4.')
  for (const id of ALL_REQ_IDS) {
    assert.ok(questions.includes(`要求 ${id}`), `整片审查清单缺少 ${id}：\n${questions}`)
  }

  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: SLICE_ID, resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  slice = (await readModule(world.moduleDir)).slices[0]
  // One review closes the whole Slice; no part switch and no second per-part round is opened.
  assert.equal(slice.status, 'reviewed')
  assert.equal(slice.reviews.length, 1)
  assert.equal(slice.reviews[0].part, slice.parts[0].id)
  assert.equal(slice.reviews[0].round, 1)
  assert.deepEqual(slice.reviewDeferred.parts, ['S01-a', 'S01-b'])
  assert.equal(slice.reviewDeferred.skipped, undefined)
  assert.equal(slice.reviewDeferred.passed, undefined)

  const reported = await world.tool.execute({
    action: 'report', moduleDir: world.moduleDir, sliceId: SLICE_ID
  }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const reportText = await readFile(join(world.moduleDir, SLICE_ID, 'report.md'), 'utf8')
  assert.match(reportText, /整片审查/)
  assert.match(reportText, /各段未单独审查/)
  for (const id of ALL_REQ_IDS) assert.ok(reportText.includes(id), `报告缺少要求证据 ${id}`)

  const accepted = await world.tool.execute({
    action: 'accept', moduleDir: world.moduleDir, sliceId: SLICE_ID, userQuote: '验收通过'
  }, EXEC)
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)
  slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'accepted')
  assert.equal(slice.reviews.length, 1)
})

test('three consecutive failed checks keep sending back, report failureDelta and recover', { timeout: 360000 }, async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, SLICE_ID)
  await claimTask(world.teams, confirmed.implTaskId)
  const deliveryPath = resultPathOf(world.moduleDir, SLICE_ID)
  const startDispatches = (await readModule(world.moduleDir)).slices[0].usage[SLICE_ID].dispatches

  // 1) A new line that leaks the next Slice number fails the check.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2 // S02\n')
  await writeDelivery(deliveryPath, { filesTouched: ['src/shared.js'] })
  const first = await runCheck(world)
  assert.equal(first.ok, false)
  assert.equal(first.sentBack, true, first.text)
  assert.equal(first.sendBack, true, first.text)
  assert.equal(first.retryLimit, undefined)
  assert.notEqual(first.needsUser, true)
  assert.equal(/硬上限/.test(String(first.text)), false, String(first.text))
  assert.match(String(first.text), /不该出现的编号/)
  assert.equal(first.failureDelta.stillFailing.length, 0)
  assert.equal(first.failureDelta.newFailures.length, 1)
  assert.match(first.failureDelta.newFailures[0], /不该出现的编号/)
  assert.deepEqual(first.failureDelta.resolved, [])
  let slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks.at(-1).sentBack, true)
  assert.notEqual(slice.checks.at(-1).retryLimit, true)
  assert.equal(slice.usage[SLICE_ID].dispatches, startDispatches + 1)

  // 2) Fix the leak but change a file outside the confirmed scope: the leak is resolved, a new failure appears.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'other/note.txt', 'changed outside the scope\n')
  await writeDelivery(deliveryPath, { filesTouched: ['src/shared.js', 'other/note.txt'] })
  const second = await runCheck(world)
  assert.equal(second.ok, false)
  assert.equal(second.sentBack, true, second.text)
  assert.match(String(second.text), /范围外的改动/)
  assert.deepEqual(second.failureDelta.stillFailing, [])
  assert.equal(second.failureDelta.newFailures.length, 1)
  assert.match(second.failureDelta.newFailures[0], /范围外的改动/)
  assert.equal(second.failureDelta.resolved.length, 1)
  assert.match(second.failureDelta.resolved[0], /不该出现的编号/)
  // The reminder is advice only: the failure is still sent back and the Slice stays implementing.
  assert.match(String(second.failureReminder), /技术 Lead/)
  assert.match(String(second.failureReminder), /续修、换人或问用户/)
  assert.match(String(second.text), /失败差异/)
  assert.match(String(second.text), /新增失败/)
  assert.match(String(second.text), /已解决/)
  assert.match(String(second.text), /提醒（非阻塞）/)
  slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.usage[SLICE_ID].dispatches, startDispatches + 2)

  // 3) Keep the out-of-scope change and bring the leak back: one failure still fails, one is new.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2 // S02\n')
  const third = await runCheck(world)
  assert.equal(third.ok, false)
  assert.equal(third.sentBack, true, third.text)
  assert.equal(third.retryLimit, undefined)
  assert.notEqual(third.needsUser, true)
  assert.equal(third.failureDelta.stillFailing.length, 1)
  assert.match(third.failureDelta.stillFailing[0], /范围外的改动/)
  assert.equal(third.failureDelta.newFailures.length, 1)
  assert.match(third.failureDelta.newFailures[0], /不该出现的编号/)
  assert.deepEqual(third.failureDelta.resolved, [])
  assert.match(String(third.text), /仍失败/)
  assert.match(String(third.text), /新增失败/)
  assert.match(String(third.text), /技术 Lead/)
  slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks.length, 3)
  assert.equal(slice.checks.every((entry) => entry.sentBack === true), true)
  assert.equal(slice.checks.every((entry) => entry.retryLimit !== true), true)
  assert.equal(slice.usage[SLICE_ID].dispatches, startDispatches + 3)

  // 4) The old cap is gone: after three send-backs the work can still be fixed and checked again.
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'other/note.txt', 'note\n')
  await writeDelivery(deliveryPath, { filesTouched: ['src/shared.js'] })
  const passed = await runCheck(world)
  assert.equal(passed.ok, true, passed.text ?? passed.reason)
  slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'checked')
})

test('missing external evidence warns review-render while report still refuses until it is registered', { timeout: 360000 }, async (t) => {
  const world = await setupWorld(t)
  await addExternalBuild(world, 'unity')
  const { confirmed } = await startAndConfirm(world, SLICE_ID)
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, SLICE_ID), { filesTouched: ['src/shared.js'] })

  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.deepEqual(checked.missingExternalEvidence, ['unity'])
  // check no longer tells the Lead to register the evidence before review-render; it only says the
  // final report still needs it.
  assert.match(checked.text, /可以先调用 review-render/)
  assert.match(checked.text, /最终 report 前必须登记/)
  assert.equal(/先用 evidence-add.*再调用 review-render/.test(checked.text), false, checked.text)

  // review-render succeeds without the external evidence and surfaces the gap as a warning.
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE_ID
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.finalPartOnly, undefined)
  assert.deepEqual(rendered.missingExternalEvidence, ['unity'])
  assert.ok(Array.isArray(rendered.warnings) && rendered.warnings.some((item) => /unity/.test(String(item))), JSON.stringify(rendered.warnings))
  assert.match(rendered.text, /这些外部项还没有证据/)
  assert.match(rendered.text, /review-render/)
  assert.match(rendered.text, /最终 report 前必须/)

  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: SLICE_ID, resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  // The final delivery gate is unchanged: a report without the external evidence is refused.
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: SLICE_ID }, EXEC),
    /缺少「unity」的证据/
  )
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')

  // Registering the evidence afterwards lets the very same report through.
  const registered = await world.tool.execute({
    action: 'evidence-add', moduleDir: world.moduleDir, sliceId: SLICE_ID,
    evidenceKind: 'build', by: 'lead', name: 'unity', passed: true, output: 'Build succeeded'
  }, EXEC)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const reported = await world.tool.execute({
    action: 'report', moduleDir: world.moduleDir, sliceId: SLICE_ID
  }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
})
