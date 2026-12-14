/**
 * The guards of the delivery protocol, frozen as regressions.
 *
 * The protocol only runs when the tool is built with the isolated `deliveryPilot` seam, so every case
 * here builds its own tool that way and drives the public actions a Lead drives. Each case is the
 * counter-example the guard exists for: a delivery that claims work it did not do, a manual
 * implementation, a command that read another input than the frozen one, an unreadable verification
 * input, a damaged or unknown protocol record, a review nobody can be named for, and a start without
 * a HEAD. A removal of the guard makes the case fail.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import {
  deliveryBlockers, deliveryNeedsIndependentReview, independentReviewEvidenceOf
} from '../lib/slice-module/delivery-contract.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, tempDir, writeDelivery, writeFileIn, writeJson
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SLICE = 'S01'
const SOURCE = 'src/logic.cpp'
const OTHER_SOURCE = 'src/other.cpp'
/** The commit the crafted module record names as the frozen candidate. */
const CHECK_COMMIT = 'a'.repeat(40)
/** The commit the crafted module record names as the pre-change baseline. */
const BASE_COMMIT = 'b'.repeat(40)
/** The protocol marker the reviewed candidate is frozen against. */
const POLICY_ID = 'policy-1'

/** A config with every setting the actions read, so one case can replace a value without guessing. */
const FULL_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: 'low' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  aiOutRoot: '',
  budget: { ...DEFAULT_BUDGET },
  reviewTiers: { ...DEFAULT_REVIEW_TIERS },
  snapshotWarnMB: DEFAULT_SNAPSHOT_WARN_MB,
  convergenceReminderMinutes: 40,
  focusDir: '',
  focusRules: [...DEFAULT_FOCUS_RULES],
  p4CodeExtensions: [...DEFAULT_P4_CODE_EXTENSIONS],
  plainWords: [...DEFAULT_PLAIN_WORDS]
}

/** The tool a Lead calls, built with the isolated delivery-protocol seam turned on. */
function makeTool() {
  const board = fakeAgentTeams()
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => FULL_CONFIG,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSchedule: () => undefined,
    now: () => '2026-02-03T04:05:06.000Z',
    deliveryPilot: true
  }).definition)
}

/**
 * A repository with a committed source tree and a module that started one Slice straight in the
 * implementation stage under the delivery protocol, with no check yet.
 * @param t - node:test context
 * @param options - `{ prepare, skips }`; `prepare` returns the configured build / test commands and
 *   may also write fixtures, `skips` are stage names the user skips before the start
 * @returns `{ root, repo, moduleDir, tool }`
 */
async function pilotWorld(t, { prepare = null, skips = [] } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await writeFileIn(repo, OTHER_SOURCE, 'int Other(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const commands = prepare === null ? { build: [], tests: [] } : await prepare({ root, repo })
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  const created = await tool.execute(initParams(moduleDir, repo, {
    workflow: 'A1',
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: commands.build ?? [],
      tests: commands.tests ?? []
    }]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  for (const stage of skips) {
    const skipped = await tool.execute({
      action: 'skip',
      moduleDir,
      sliceId: SLICE,
      stages: [stage],
      userQuote: '这一段我自己来'
    }, EXEC)
    assert.equal(skipped.ok, true, skipped.text ?? skipped.reason)
  }
  return { root, repo, moduleDir, tool }
}

/** Start the Slice of a pilot world direct, with the source scope named by the caller. */
async function startPilot(world) {
  const started = await world.tool.execute({
    action: 'slice-start',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    paths: ['src/'],
    userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  return started
}

/** The Slice record as the module stores it now. */
async function sliceOf(world) {
  const module = await readModule(world.moduleDir)
  return (Array.isArray(module.slices) ? module.slices : [])[0]
}

/** The delivery file the Tasker of this Slice hands in. */
function resultPathOf(world) {
  return join(world.moduleDir, SLICE, 'results', `${SLICE}-impl.json`)
}

/** Run the check of the started Slice against the delivery file on disk. */
function runCheck(world) {
  return world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    resultPath: resultPathOf(world)
  }, EXEC)
}

/** Change the tracked source file so the check sees a real difference from the baseline. */
async function changeSource(world, body = 'int Compute(int value) { return value + 2; }\n') {
  await writeFileIn(world.repo, SOURCE, body)
}

/** One source file written with the given content, used as a fixture outside the work tree. */
async function writeScript(filePath, lines) {
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8')
}

test('a candidate is frozen only from changes the delivery reports and really made', async (t) => {
  const world = await pilotWorld(t)
  await startPilot(world)
  await changeSource(world)
  // The delivery reports a file this change never touched: a candidate built from it would be fiction.
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE, 'src/ghost.cpp'] })
  const phantom = await runCheck(world)
  assert.equal(phantom.ok, false, phantom.text)
  assert.match(String(phantom.text), /没有真实差异/)
  assert.equal((await sliceOf(world)).deliveryV2.candidate, null)

  // The change contains a file the delivery never claims: the candidate may not swallow it silently.
  await writeFileIn(world.repo, OTHER_SOURCE, 'int Other(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const unclaimed = await runCheck(world)
  assert.equal(unclaimed.ok, false, unclaimed.text)
  assert.match(String(unclaimed.text), /没有出现在交付文件的 filesTouched/)
  assert.equal((await sliceOf(world)).deliveryV2.candidate, null)
})

test('a manual implementation publishes no revertable candidate while real changes are in scope', async (t) => {
  const world = await pilotWorld(t, { skips: ['implementation'] })
  const started = await startPilot(world)
  assert.equal(started.manualImplementation, true)
  assert.equal((await sliceOf(world)).manualImplementation, true)
  await changeSource(world)
  const checked = await world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: SLICE
  }, EXEC)
  assert.equal(checked.ok, false, checked.text)
  assert.match(String(checked.text), /没有交付文件说明/)
  assert.equal((await sliceOf(world)).deliveryV2.candidate, null)
})

test('a required command is refused when it ran against an input other than the frozen one', async (t) => {
  const world = await pilotWorld(t, {
    prepare: async ({ root }) => {
      // Three commands around one declared input: the first switches it to B, the declared one reads
      // B and passes, the last switches it back to A. Both edges of the run see A again, so only the
      // per-command digest can tell that the passing result was produced on B.
      const fixture = join(root, 'fixture.txt')
      const prepareScript = join(root, 'prepare.js')
      const verifyScript = join(root, 'verify.js')
      const cleanupScript = join(root, 'cleanup.js')
      await writeFile(fixture, 'A', 'utf8')
      await writeScript(prepareScript, [
        "const { writeFileSync } = require('node:fs')",
        `writeFileSync(${JSON.stringify(fixture)}, 'B')`
      ])
      await writeScript(verifyScript, [
        "const { readFileSync } = require('node:fs')",
        `if (readFileSync(${JSON.stringify(fixture)}, 'utf8') !== 'B') process.exit(1)`
      ])
      await writeScript(cleanupScript, [
        "const { writeFileSync } = require('node:fs')",
        `writeFileSync(${JSON.stringify(fixture)}, 'A')`
      ])
      return {
        build: [{ name: 'prepare', command: `node "${prepareScript}"`, timeoutMinutes: 30 }],
        tests: [
          { name: 'verify', command: `node "${verifyScript}"`, inputs: [fixture], timeoutMinutes: 30 },
          { name: 'cleanup', command: `node "${cleanupScript}"`, timeoutMinutes: 30 }
        ]
      }
    }
  })
  await startPilot(world)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const checked = await runCheck(world)
  assert.equal(checked.ok, false, checked.text)
  assert.match(String(checked.text), /不是在当前这份输入上跑出来的/)
  const slice = await sliceOf(world)
  assert.equal(slice.deliveryV2.candidate, null)
  const verify = slice.verifications.find((entry) => entry.name === 'verify' && entry.check === 1)
  assert.equal(verify?.passed, true, JSON.stringify(verify))
  assert.equal(verify?.stale, true)
})

test('a run that cannot read its verification inputs before it starts freezes no candidate', async (t) => {
  const world = await pilotWorld(t, {
    prepare: async ({ root }) => {
      // A directory is not a file, so the declared input cannot be compared: the pre-run digest is
      // unreliable even though the bytes of the other command are perfectly fine.
      const unreadable = join(root, 'inputs-dir')
      await mkdir(unreadable, { recursive: true })
      return {
        tests: [
          { name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 },
          { name: 'audit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30, inputs: [unreadable] }
        ]
      }
    }
  })
  await startPilot(world)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const checked = await runCheck(world)
  assert.equal(checked.ok, false, checked.text)
  assert.match(String(checked.text), /开跑前读不出命令声明的验证输入/)
  const slice = await sliceOf(world)
  assert.equal(slice.deliveryV2.candidate, null)
  // Every result of that run is marked stale, including the command whose own inputs were readable.
  const unit = slice.verifications.find((entry) => entry.name === 'unit' && entry.check === 1)
  assert.equal(unit?.passed, true, JSON.stringify(unit))
  assert.equal(unit?.stale, true)
})

test('a delivery record whose value is null stops the check instead of falling back', async (t) => {
  const world = await pilotWorld(t)
  await startPilot(world)
  const stored = await readModule(world.moduleDir)
  stored.slices[0].deliveryV2 = null
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  await assert.rejects(() => runCheck(world), /交付记录字段在，但值是空的/)
  const slice = await sliceOf(world)
  assert.deepEqual(slice.checks ?? [], [])
  assert.equal(slice.deliveryV2, null)
})

test('a delivery record of an unknown schema stops the check instead of falling back', async (t) => {
  const world = await pilotWorld(t)
  await startPilot(world)
  const stored = await readModule(world.moduleDir)
  stored.slices[0].deliveryV2 = { ...stored.slices[0].deliveryV2, schema: 99 }
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  await assert.rejects(() => runCheck(world), /99 版协议/)
  const slice = await sliceOf(world)
  assert.deepEqual(slice.checks ?? [], [])
  assert.equal(slice.deliveryV2.schema, 99)
})

/** A Slice that froze a candidate and recorded the given independent-review evidence. */
function reviewedSlice(evidence) {
  return {
    status: 'checked',
    snapshots: { base: BASE_COMMIT },
    checks: [{ n: 1, commit: CHECK_COMMIT, passed: true }],
    verifications: [],
    deliveryV2: {
      schema: 1,
      policy: { policyId: POLICY_ID, requirements: { checks: [], rules: [], evidence: ['independent-review'] } },
      candidate: { candidateId: 'candidate-1', snapshotId: CHECK_COMMIT, policyId: POLICY_ID },
      tasks: [],
      attempts: [],
      evidence,
      decisions: []
    }
  }
}

/** One independent-review evidence entry as a stored record can carry it. */
function reviewEvidence(overrides = {}) {
  return {
    kind: 'independent-review',
    reviewer: 'reviewer-1',
    reviewPath: '/tmp/review-result.json',
    reviewSha12: 'abc123abc123',
    candidateId: 'candidate-1',
    snapshotId: CHECK_COMMIT,
    check: 1,
    passed: true,
    ...overrides
  }
}

test('only a host-verified identity turns a review into independent-review evidence', () => {
  const namedOnly = reviewedSlice([reviewEvidence()])
  assert.ok(deliveryBlockers(namedOnly).some((line) => line.includes('独立审查')))
  assert.equal(deliveryNeedsIndependentReview(namedOnly), true)

  // A source other than the host that saw the hand-over proves nothing about who wrote the file.
  const plannedName = reviewedSlice([reviewEvidence({ identitySource: 'planned-dispatch' })])
  assert.ok(deliveryBlockers(plannedName).some((line) => line.includes('独立审查')))
  assert.equal(deliveryNeedsIndependentReview(plannedName), true)

  const verified = reviewedSlice([reviewEvidence({ identitySource: 'host-identity' })])
  assert.deepEqual(deliveryBlockers(verified), [])
  assert.equal(deliveryNeedsIndependentReview(verified), false)
})

test('a review whose submission the host never verified registers no evidence', () => {
  const candidate = { candidateId: 'candidate-1', snapshotId: 'snapshot-1' }
  const check = { n: 1, commit: CHECK_COMMIT }
  const slice = { activeExecutor: { name: 'tasker-s01' }, designDispatch: { name: 'designer-s01' } }
  const review = {
    ingestedAt: '2026-01-01T00:00:00.000Z',
    part: 'S01-a',
    round: 1,
    commit: CHECK_COMMIT,
    check: 1,
    mode: 'agent',
    resultPath: '/tmp/review-result.json',
    resultSha12: 'abc123abc123'
  }
  const of = (submittedBy) => independentReviewEvidenceOf({
    slice, check, candidate, review: { ...review, ...(submittedBy === undefined ? {} : { submittedBy }) }
  })

  // A name and a path are not an identity: only the host that saw the hand-over may name the person.
  assert.equal(of(undefined), null)
  assert.equal(of({ reviewer: 'reviewer-1', sha12: 'abc123abc123' }), null)
  assert.equal(of({ reviewer: 'reviewer-1', sha12: 'abc123abc123', verified: false }), null)

  const verified = of({ reviewer: 'reviewer-1', sha12: 'abc123abc123', verified: true })
  assert.equal(verified.identitySource, 'host-identity')
  assert.equal(verified.reviewer, 'reviewer-1')
  assert.equal(verified.candidateId, 'candidate-1')
  assert.equal(verified.snapshotId, 'snapshot-1')
  assert.equal(verified.check, 1)
  assert.equal(verified.passed, true)
})

/**
 * A module whose Slice froze a candidate and recorded one pre-change commit boundary.
 * @param options - `{ moduleDir, repo, baseline, status }`
 * @returns the module document to write
 */
function revertModuleDoc({ moduleDir, repo, baseline, status = 'checked' }) {
  const at = '2026-01-01T00:00:00.000Z'
  return {
    schemaVersion: 1,
    module: 'alpha',
    title: '演示模块',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    contract: { goal: '跑通', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root: repo, build: [], tests: [] } },
    outline: { status: 'approved', approvedAt: at, approvalQuote: '可以' },
    slices: [{
      id: SLICE,
      title: '甲的功能',
      delivers: '把甲做出来',
      status,
      workspace: 'main',
      dependsOn: [],
      scope: ['src/'],
      snapshots: { base: BASE_COMMIT },
      checks: [{
        n: 1,
        runId: 'run-1',
        at,
        commit: CHECK_COMMIT,
        filesTouched: [SOURCE],
        passed: true,
        checkFile: join(moduleDir, SLICE, 'check-1.run-1.json')
      }],
      deliveryV2: {
        schema: 1,
        policy: { policyId: POLICY_ID, requirements: { checks: [], rules: [], evidence: ['independent-review'] } },
        candidate: { candidateId: 'candidate-1', snapshotId: CHECK_COMMIT, policyId: POLICY_ID },
        baseline,
        tasks: [],
        attempts: [],
        evidence: [],
        decisions: []
      }
    }],
    backlog: []
  }
}

/**
 * A module directory whose delivery record is complete enough to reach the commit-boundary check of
 * `revert`.
 * @param t - node:test context
 * @param options - `{ commit, baseline }`; `commit` says whether the repository already has a commit
 * @returns `{ root, repo, moduleDir, tool }`
 */
async function revertWorld(t, { commit, baseline }) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  if (commit) {
    await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
    await commitAll(repo, '初始提交')
  }
  const moduleDir = join(root, 'module')
  await mkdir(join(moduleDir, SLICE), { recursive: true })
  await writeJson(join(moduleDir, 'module.json'), revertModuleDoc({ moduleDir, repo, baseline }))
  return { root, repo, moduleDir, tool: makeTool() }
}

/** Run `revert` and answer the error it refused with, or null when it did not refuse. */
async function revertRefusal(world) {
  const answer = await world.tool.execute({
    action: 'revert',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    userQuote: '这一片退回'
  }, EXEC).then(() => null, (reason) => reason)
  return answer === null ? null : String(answer.message ?? answer)
}

test('a recorded head that is empty is compared by state, never skipped', async (t) => {
  // The delivery started on a branch without commits and recorded exactly that. The repository has a
  // commit now, so the boundary moved: the empty `head` must be compared by state, not read as
  // "nothing recorded" and skipped.
  const world = await revertWorld(t, { commit: true, baseline: { headState: 'none', head: '' } })
  const text = await revertRefusal(world)
  assert.ok(text !== null, 'revert must refuse a work tree that gained its first commit')
  assert.match(text, /开工时的提交（没有提交）/)
  assert.match(text, /不一样了/)
})

test('a start without HEAD is not confused with a HEAD that could not be read', async (t) => {
  // Started on a branch without commits and still on one: the state is the same `none`, so the
  // boundary comparison must pass instead of reporting an unreadable commit.
  const world = await revertWorld(t, { commit: false, baseline: { headState: 'none', head: '' } })
  const text = await revertRefusal(world)
  assert.ok(text !== null, 'revert must still refuse at the evidence it cannot read')
  assert.equal(/读不出开工时或现在的提交/.test(text), false, text)
  assert.match(text, /记录不能用来退回/)
})
