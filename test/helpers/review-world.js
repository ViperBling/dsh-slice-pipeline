/**
 * Shared helpers of the review-stage skeleton the two flow-review test files were split from: the
 * synthetic Slice record the pure issue tests judge, the blocker finding, and the small world steps that
 * bring one Slice to a checked state and run one review round. They are defined once here so the split
 * files keep identical helpers; the test cases themselves live in the two test files.
 */

import assert from 'node:assert/strict'
import { makeLegacySlice, reviewFinding, reviewResult, writeDelivery, writeFileIn, writeReview } from './slice-module.js'
import { EXEC, claimTask, completeTask, resultPathOf, startAndConfirm } from './flow-world.js'

/** A failure condition that can be called true or false, as a Reviewer has to write it. */
export const JUDGEABLE_CONDITION = { when: '读数为空且带取消标记时调用结算', actual: '抛出 TypeError', expected: '返回 0' }

/**
 * One Slice record whose issues are the ones a review round just wrote.
 * @param issues - stored issues
 * @param round - the round those issues belong to
 * @returns the Slice record `decideNext` reads
 */
export function sliceWithIssues(issues, round = 1) {
  return {
    id: 'S03',
    title: '结算读数',
    parts: [],
    usage: { S03: { dispatches: 1, fixRounds: 0 } },
    reviews: [{ part: 'S03', round, ingestedAt: '2026-02-03T04:05:06.000Z' }],
    issues
  }
}

/** A blocker a Reviewer fully wrote: trigger path, judgeable failure condition, explicit continues. */
export function blockerFinding(overrides = {}) {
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
export async function checkedSlice(world, sliceId) {
  const { confirmed } = await startAndConfirm(world, sliceId)
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, sliceId), { filesTouched: ['src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, resultPath: resultPathOf(world.moduleDir, sliceId)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // The tests in this file pin the old protocol's review semantics: build the stored shape a module
  // written before this version really carries, once, and hand back the module the fixture wrote.
  return makeLegacySlice(world, sliceId)
}

/**
 * Render one review round and write the Reviewer's result.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @param findings - the Reviewer's findings
 * @returns `{ rendered, review }`
 */
export async function renderReview(world, sliceId, findings) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const review = reviewResult({ checklistSize: rendered.checklistSize, findings })
  await writeReview(rendered.resultPath, review)
  return { rendered, review }
}

/** Ingest the review result that was just written. */
export function ingestReview(world, sliceId, rendered) {
  return world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
}
