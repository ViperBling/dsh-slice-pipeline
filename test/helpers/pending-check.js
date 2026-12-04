/**
 * Helpers for tests that start from a check that broke off: the module document says `checking` and
 * holds a `pendingCheck` nobody is running any more, which is what a restarted session finds.
 */

import { randomUUID } from 'node:crypto'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readModule } from '../../lib/slice-module/store.js'

const updateQueues = new Map()

/**
 * Overwrite `module.json` the way another session would: read it, change it, write it back.
 * Updates from these helpers are serialized per module and published by rename so a concurrent
 * reader can never observe a half-written JSON document.
 * @param moduleDir - absolute module directory
 * @param change - mutator that receives the parsed module document
 */
export async function patchModule(moduleDir, change) {
  const previous = updateQueues.get(moduleDir) ?? Promise.resolve()
  const run = previous.then(async () => {
    const stored = await readModule(moduleDir)
    change(stored)
    const target = join(moduleDir, 'module.json')
    const temporary = join(moduleDir, `.module.json.${process.pid}.${randomUUID()}.tmp`)
    await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  })
  const settled = run.then(() => {}, () => {})
  updateQueues.set(moduleDir, settled)
  try {
    await run
  } finally {
    if (updateQueues.get(moduleDir) === settled) updateQueues.delete(moduleDir)
  }
}

/**
 * Put one Slice into the state a broken-off check leaves behind.
 * @param moduleDir - absolute module directory
 * @param options - `{ sliceId, fromStatus, n, runId, reviews, issues }`
 * @returns the swapped-in module document
 */
export async function interruptCheck(moduleDir, { sliceId, fromStatus, n = 1, runId = 'gone-run', reviews, issues } = {}) {
  let swapped = null
  await patchModule(moduleDir, (stored) => {
    const slice = stored.slices.find((item) => item?.id === sliceId)
    if (reviews !== undefined) slice.reviews = reviews
    if (issues !== undefined) slice.issues = issues
    slice.status = 'checking'
    slice.pendingCheck = {
      n, jobId: 'gone-job', runId, startedAt: '2026-02-03T04:00:00.000Z', fromStatus, background: true
    }
    swapped = stored
  })
  return swapped
}

/**
 * One review record as `review-render` writes it.
 * @param overrides - replacement fields
 * @returns the record
 */
export function reviewRecord(overrides = {}) {
  return {
    part: 'S01',
    round: 1,
    scope: 'full',
    reason: '这一段的首轮',
    tier: 'standard',
    commit: 'aaaa',
    check: 1,
    packagePath: 'package.md',
    taskBookPath: 'review.md',
    resultPath: null,
    at: '2026-02-03T04:00:00.000Z',
    ingestedAt: null,
    checklistSize: 0,
    counts: { red: 0, mustFix: 0, yellow: 0, green: 0, question: 0 },
    ...overrides
  }
}

/**
 * One stored issue as `review-ingest` writes it.
 * @param overrides - replacement fields
 * @returns the issue
 */
export function storedIssue(overrides = {}) {
  return {
    id: 'S01-R1-1',
    part: 'S01',
    round: 1,
    severity: 'red',
    category: 'bug',
    mustFix: null,
    question: false,
    file: 'src/shared.js',
    line: 1,
    issue: '有一个问题',
    impact: '会有影响',
    fix: '这样改',
    evidence: 'export const value = 2',
    triggerPath: '打开页面',
    checkItem: null,
    status: 'open',
    attempts: 0,
    disputes: 0,
    replies: [],
    verdicts: [],
    outcome: null,
    ...overrides
  }
}
