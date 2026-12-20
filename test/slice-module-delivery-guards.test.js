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
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_CODE_PROFILES, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS,
  DEFAULT_PLAIN_WORDS, DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import {
  deliveryBlockers, deliveryNeedsIndependentReview, independentReviewEvidenceOf
} from '../lib/slice-module/delivery-contract.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeTools, initParams, initRepo, tempDir, writeDelivery,
  writeFileIn, writeJson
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
function makeTool({ config = FULL_CONFIG, toolOptions = {} } = {}) {
  const board = fakeAgentTeams()
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSchedule: () => undefined,
    now: () => '2026-02-03T04:05:06.000Z',
    deliveryPilot: true,
    deliveryGuidance: deliveryGuidanceFixture(),
    ...toolOptions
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
async function pilotWorld(t, { prepare = null, skips = [], config = FULL_CONFIG, toolOptions = {} } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await writeFileIn(repo, OTHER_SOURCE, 'int Other(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const commands = prepare === null ? { build: [], tests: [] } : await prepare({ root, repo })
  const moduleDir = join(root, 'module')
  const tool = makeTool({ config, toolOptions })
  const created = await tool.execute(initParams(moduleDir, repo, {
    workflow: 'A1',
    acceptance: ['实现结果能通过检查并冻结为候选'],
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
  return { root, repo, moduleDir, tool, config }
}

/** Start the Slice of a pilot world direct, with the source scope named by the caller. */
async function startPilot(world, paths = ['src/']) {
  const started = await world.tool.execute({
    action: 'slice-start',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    paths,
    userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // The first real start freezes the complete policy beside the protocol: a full stable identity,
  // its provenance, the command definitions it bound and the approved rule basis for later checks.
  const policy = (await sliceOf(world)).deliveryV2.policy
  assert.match(String(policy.policyId ?? ''), /^[0-9a-f]{64}$/)
  assert.equal(Array.isArray(policy.commands), true)
  assert.equal(Array.isArray(policy.sources), true)
  assert.equal(Array.isArray(policy.ruleBasis?.standards), true)
  assert.equal(policy.authorization?.quote, '开始做这一片')
  return started
}

/** Run one action that may throw, keeping both the returned refusal and the thrown message. */
async function outcomeOf(factory) {
  return factory().then(
    (value) => ({ ok: value.ok === true, value }),
    (error) => ({ ok: false, error })
  )
}

/** The Chinese sentence behind one refused or thrown action. */
function problemOf(outcome) {
  return String(outcome.error?.message ?? outcome.value?.reason ?? outcome.value?.text ?? '')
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
  const candidate = { candidateId: 'candidate-1', snapshotId: CHECK_COMMIT }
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
  assert.equal(verified.snapshotId, CHECK_COMMIT)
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

/** One directory-first-match world with a marker build command and mutable codeProfiles. */
async function policyMappingWorld(t, { authorize = false } = {}) {
  const calls = []
  const config = { ...FULL_CONFIG }
  let marker = ''
  const world = await pilotWorld(t, {
    config,
    prepare: async ({ root }) => {
      marker = join(root, 'mapping-build-ran.txt')
      return {
        build: [{
          name: 'marker',
          command: `node -e "require('node:fs').appendFileSync(process.argv[1], 'x')" "${marker}"`,
          timeoutMinutes: 30
        }],
        tests: []
      }
    },
    toolOptions: {
      deliveryPolicyAuthorization: (facts) => {
        calls.push(facts)
        return authorize ? 'authorized' : 'unauthorized'
      }
    }
  })
  return { world, config, calls, marker }
}

/**
 * One directory-first-match case of the mapping guard: start the Slice, mutate this world's own
 * configuration, change the tracked source, hand in the delivery and run the check.
 *
 * Every case builds its own world, so the cases below stay independent of each other and each one
 * fits far inside the per-case time limit a full run enforces.
 * @param t - node:test context
 * @param mutate - change applied to this world's own configuration before the check
 * @param options - `{ authorize, paths }`; `authorize` is what the policy seam answers
 * @returns `{ world, config, calls, marker, outcome, beforePolicy }`
 */
async function policyMappingCase(t, mutate, { authorize = false, paths = ['src/'] } = {}) {
  const { world, config, calls, marker } = await policyMappingWorld(t, { authorize })
  const started = await startPilot(world, paths)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const beforePolicy = (await sliceOf(world)).deliveryV2.policy
  mutate(config)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const outcome = await outcomeOf(() => runCheck(world))
  return { world, config, calls, marker, outcome, beforePolicy }
}

/** The `src/**` mapping replaced by `none`: the real file loses its effective hit. */
const noneMapping = (config) => {
  config.codeProfiles = [{ glob: 'src/**', focus: '', standard: 'none' }, ...DEFAULT_CODE_PROFILES]
}

/** The approved cpp extension mapping removed from the table: the real file loses its effective hit. */
const removedMapping = (config) => {
  config.codeProfiles = DEFAULT_CODE_PROFILES.filter((entry) => entry.glob !== '**/*.cpp')
}

/**
 * The refusal the mapping guard owes: no command ran, no authorization was taken for the swap, and
 * the module state is exactly the one the start froze.
 * @param refused - the case result of a mapping that no longer hits the real file
 */
async function assertMappingRefused(refused) {
  assert.equal(refused.outcome.ok, false)
  assert.match(problemOf(refused.outcome), /映射|命中|规则/)
  assert.equal(refused.calls.length, 0, '映射对不上时不能拿一次授权换表')
  const slice = await sliceOf(refused.world)
  assert.equal(slice.status, 'implementing')
  assert.equal((slice.checks ?? []).length, 0)
  assert.equal(slice.deliveryV2.candidate ?? null, null)
  assert.equal(slice.deliveryV2.policy.policyId, refused.beforePolicy.policyId)
  assert.deepEqual(slice.deliveryV2.policy.ruleBasis.profiles, refused.beforePolicy.ruleBasis.profiles)
  await assert.rejects(() => readFile(refused.marker, 'utf8'))
}

/**
 * Restoring the original approved mapping lets the same world run its check, keeps the cpp hard
 * requirement, and the review package carries the C/C++ core rules.
 * @param authorized - the case result of the refused world whose configuration is restored
 * @param paths - the source scope the Slice was started with
 */
async function assertMappingRestored(authorized, paths) {
  assert.equal(authorized.outcome.ok, false, `paths=${JSON.stringify(paths)}`)
  const sliceBefore = await sliceOf(authorized.world)
  assert.equal(sliceBefore.status, 'implementing')
  assert.equal((sliceBefore.checks ?? []).length, 0)
  assert.equal(sliceBefore.deliveryV2.policy.policyId, authorized.beforePolicy.policyId)
  const restoredConfig = authorized.config
  restoredConfig.codeProfiles = [...DEFAULT_CODE_PROFILES]
  const checked = await runCheck(authorized.world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const after = await sliceOf(authorized.world)
  assert.equal(after.deliveryV2.policy.requirements.rules.some((item) => item.id === 'code-standard:cpp'), true)
  assert.equal(await readFile(authorized.marker, 'utf8'), 'x')
  const rendered = await authorized.world.tool.execute({
    action: 'review-render', moduleDir: authorized.world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const pack = await readFile(rendered.packagePath, 'utf8')
  assert.match(pack, /#### C\/C\+\+/)
  assert.equal(/本轮没有命中插件自带语言标准的核心规则/.test(pack), false)
}

test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（原样配置：检查通过并保留 cpp 硬要求）', async (t) => {
  const plain = await policyMappingCase(t, () => {})
  assert.equal(plain.outcome.ok, true, problemOf(plain.outcome))
  const plainSlice = await sliceOf(plain.world)
  assert.equal(plainSlice.deliveryV2.policy.requirements.rules.some((item) => item.id === 'code-standard:cpp'), true)
  assert.equal(plain.calls.length, 0)
  assert.equal(await readFile(plain.marker, 'utf8'), 'x')
})

// A new configuration entry that does not change the real files' effective hits is not a new
// approval and must not ask for one or re-freeze the old policy.
test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（新增无关配置条目：不是新批准，也不重冻政策）', async (t) => {
  const irrelevant = await policyMappingCase(t, (config) => {
    config.codeProfiles = [{ glob: 'docs/**', focus: '', standard: 'none' }, ...DEFAULT_CODE_PROFILES]
  })
  assert.equal(irrelevant.outcome.ok, true, problemOf(irrelevant.outcome))
  assert.equal(irrelevant.calls.length, 0)
  assert.equal((await sliceOf(irrelevant.world)).deliveryV2.policy.requirements.rules
    .some((item) => item.id === 'code-standard:cpp'), true)
  assert.equal(await readFile(irrelevant.marker, 'utf8'), 'x')
})

// Replacing the approved `cpp` mapping with `none`, or removing it, removes the effective hit on the
// real file. Authorization cannot delete the approved requirement or swap the mapping table, so the
// check refuses before running commands and leaves the module state exactly as it was.
test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（映射改成 none 且未授权：拒绝，状态不变）', async (t) => {
  await assertMappingRefused(await policyMappingCase(t, noneMapping, { authorize: false }))
})

test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（映射改成 none 且已授权：仍拒绝，状态不变）', async (t) => {
  await assertMappingRefused(await policyMappingCase(t, noneMapping, { authorize: true }))
})

test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（删掉 cpp 映射且未授权：拒绝，状态不变）', async (t) => {
  await assertMappingRefused(await policyMappingCase(t, removedMapping, { authorize: false }))
})

test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（删掉 cpp 映射且已授权：仍拒绝，状态不变）', async (t) => {
  await assertMappingRefused(await policyMappingCase(t, removedMapping, { authorize: true }))
})

// Same policy id and changed policy id alike: restoring the original approved mapping lets the check
// run, keeps the cpp hard requirement, and the review package carries the C/C++ core rules.
test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（paths 为 src/：恢复原映射后检查通过，审查包带 C/C++ 核心规则）', async (t) => {
  const paths = ['src/']
  await assertMappingRestored(await policyMappingCase(t, noneMapping, { authorize: true, paths }), paths)
})

test('目录范围的首命中不能靠配置改成 none 或删映射绕过，无关配置与真实 patch 路径按原依据复核（paths 为源文件加 src/：恢复原映射后检查通过，审查包带 C/C++ 核心规则）', async (t) => {
  const paths = [SOURCE, 'src/']
  await assertMappingRestored(await policyMappingCase(t, noneMapping, { authorize: true, paths }), paths)
})

test('没有扩展名的真实 patch 文件按 patchFiles 命中，复核旧批准映射也用它', async (t) => {
  let policyPath = ''
  const config = { ...FULL_CONFIG }
  const world = await pilotWorld(t, {
    config,
    prepare: async ({ root, repo }) => {
      policyPath = join(root, 'Makefile-policy.md')
      await writeFile(policyPath, 'make policy\n', 'utf8')
      config.codeProfiles = [{ glob: 'src/Makefile', focus: '', standard: policyPath }]
      await writeFileIn(repo, 'src/Makefile', 'all:\n\techo old\n')
      return { build: [], tests: [] }
    }
  })
  const started = await startPilot(world)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeFileIn(world.repo, 'src/Makefile', 'all:\n\techo new\n')
  await writeDelivery(resultPathOf(world), { filesTouched: ['src/Makefile'] })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const ruleId = `code-standard:${policyPath.replaceAll('\\', '/')}`
  assert.equal((await sliceOf(world)).deliveryV2.policy.requirements.rules.some((item) => item.id === ruleId), true)
  assert.equal((await sliceOf(world)).deliveryV2.policy.requirements.rules
    .find((item) => item.id === ruleId)?.version, createHash('sha256').update('make policy\n').digest('hex'))

  // The frozen profile is replayed with the same `patchFiles` input: removing the current mapping
  // cannot make the approved extensionless hit disappear; the check refuses before running commands,
  // and restoring the mapping lets the original hit be derived again.
  const calls = []
  let replayPol = ''
  const replayConfig = { ...FULL_CONFIG }
  const replayWorld = await pilotWorld(t, {
    config: replayConfig,
    prepare: async ({ root, repo }) => {
      replayPol = join(root, 'Makefile-policy.md')
      await writeFile(replayPol, 'make policy\n', 'utf8')
      replayConfig.codeProfiles = [{ glob: 'src/Makefile', focus: '', standard: replayPol }]
      await writeFileIn(repo, 'src/Makefile', 'all:\n\techo old\n')
      return { build: [], tests: [] }
    },
    toolOptions: {
      deliveryPolicyAuthorization: (facts) => {
        calls.push(facts)
        return 'unauthorized'
      }
    }
  })
  assert.equal((await startPilot(replayWorld)).ok, true)
  replayConfig.codeProfiles = []
  await writeFileIn(replayWorld.repo, 'src/Makefile', 'all:\n\techo new\n')
  await writeDelivery(resultPathOf(replayWorld), { filesTouched: ['src/Makefile'] })
  const refused = await outcomeOf(() => runCheck(replayWorld))
  assert.equal(refused.ok, false)
  assert.match(problemOf(refused), /映射|命中|规则/)
  assert.equal(calls.length, 0)
  const afterRefusal = await sliceOf(replayWorld)
  assert.equal(afterRefusal.status, 'implementing')
  assert.equal((afterRefusal.checks ?? []).length, 0)
  replayConfig.codeProfiles = [{ glob: 'src/Makefile', focus: '', standard: replayPol }]
  const restored = await runCheck(replayWorld)
  assert.equal(restored.ok, true, restored.text ?? restored.reason)
  assert.equal((await sliceOf(replayWorld)).deliveryV2.policy.requirements.rules
    .some((item) => item.id === `code-standard:${replayPol.replaceAll('\\', '/')}`), true)
  assert.equal(calls.length, 0)
})

test('换版或命令更新授权保留原批准映射，同目录异语言按原映射并入，夹带删映射会被拒绝', async (t) => {
  const config = { ...FULL_CONFIG }
  let cppPolicy = ''
  let csPolicy = ''
  const calls = []
  const world = await pilotWorld(t, {
    config,
    prepare: async ({ root }) => {
      cppPolicy = join(root, 'cpp-policy.md')
      csPolicy = join(root, 'cs-policy.md')
      await writeFile(cppPolicy, 'cpp policy v1\n', 'utf8')
      await writeFile(csPolicy, 'cs policy v1\n', 'utf8')
      config.codeProfiles = [
        { glob: '**/*.cpp', focus: '', standard: cppPolicy },
        { glob: '**/*.cs', focus: '', standard: csPolicy }
      ]
      return {
        build: [{ name: 'one', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }],
        tests: []
      }
    },
    toolOptions: {
      deliveryPolicyAuthorization: (facts) => {
        calls.push(facts)
        return 'authorized'
      }
    }
  })
  assert.equal((await startPilot(world)).ok, true)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const first = await runCheck(world)
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(calls.length, 0)
  let slice = await sliceOf(world)
  assert.equal(slice.deliveryV2.policy.requirements.rules.some((rule) => rule.id === `code-standard:${cppPolicy.replaceAll('\\', '/')}`), true)
  assert.equal(slice.deliveryV2.policy.ruleBasis.profiles.ext.some((rule) => rule.glob === '**/*.cs'), true)

  // Standard content and the command table change while the cs mapping is deleted: the authorized update
  // must carry the approved mapping forward instead of adopting the mutable configuration's table.
  await writeFile(cppPolicy, 'cpp policy v2 changed\n', 'utf8')
  config.codeProfiles = [{ glob: '**/*.cpp', focus: '', standard: cppPolicy }]
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.build.push({
    name: 'two', command: 'node -e "process.exit(0)"', timeoutMinutes: 30
  })
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  await changeSource(world, 'int Compute(int value) { return value + 3; }\n')
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const second = await runCheck(world)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(calls.length > 0, true)
  slice = await sliceOf(world)
  assert.equal(slice.deliveryV2.policy.commands.length, 2)
  assert.equal(slice.deliveryV2.policy.requirements.rules.find((rule) => rule.id === `code-standard:${cppPolicy.replaceAll('\\', '/')}`)?.version,
    createHash('sha256').update('cpp policy v2 changed\n').digest('hex'))
  assert.equal(slice.deliveryV2.policy.ruleBasis.profiles.ext.some((rule) => rule.glob === '**/*.cs'), true)

  // A same-directory different-language file later in the real diff is still matched against the
  // approved mapping; the deleted mapping cannot swallow it, so the check refuses until it is restored.
  await writeFileIn(world.repo, 'src/b.cs', 'class B { }\n')
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE, 'src/b.cs'] })
  const swallowed = await outcomeOf(() => runCheck(world))
  assert.equal(swallowed.ok, false)
  assert.match(problemOf(swallowed), /映射|命中|规则/)
  slice = await sliceOf(world)
  assert.equal(slice.status, 'checked')
  assert.equal(slice.checks.length, 2)

  config.codeProfiles = [
    { glob: '**/*.cpp', focus: '', standard: cppPolicy },
    { glob: '**/*.cs', focus: '', standard: csPolicy }
  ]
  const restored = await runCheck(world)
  assert.equal(restored.ok, true, restored.text ?? restored.reason)
  slice = await sliceOf(world)
  assert.equal(slice.checks.length, 3)
  assert.equal(slice.deliveryV2.policy.requirements.rules.some((rule) => rule.id === `code-standard:${csPolicy.replaceAll('\\', '/')}`), true)
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
})

test('标准内容换版授权正常更新规则版本，保留原批准映射，审查按新版本继续', async (t) => {
  const config = { ...FULL_CONFIG }
  let cppPolicy = ''
  const calls = []
  const world = await pilotWorld(t, {
    config,
    prepare: async ({ root }) => {
      cppPolicy = join(root, 'cpp-policy.md')
      await writeFile(cppPolicy, 'cpp policy v1\n', 'utf8')
      config.codeProfiles = [{ glob: '**/*.cpp', focus: '', standard: cppPolicy }]
      return { build: [], tests: [] }
    },
    toolOptions: {
      deliveryPolicyAuthorization: (facts) => {
        calls.push(facts)
        return 'authorized'
      }
    }
  })
  assert.equal((await startPilot(world)).ok, true)
  await changeSource(world)
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const first = await runCheck(world)
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(calls.length, 0)
  const firstPolicy = (await sliceOf(world)).deliveryV2.policy

  // Only the standard content changes; the mapping is identical. Authorization updates the bound rule
  // version and carries the same approved profiles forward instead of refusing every configuration read.
  await writeFile(cppPolicy, 'cpp policy v2\n', 'utf8')
  await changeSource(world, 'int Compute(int value) { return value + 3; }\n')
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const second = await runCheck(world)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(calls.length > 0, true)
  const slice = await sliceOf(world)
  assert.equal(slice.deliveryV2.policy.requirements.rules
    .find((rule) => rule.id === `code-standard:${cppPolicy.replaceAll('\\', '/')}`)?.version,
  createHash('sha256').update('cpp policy v2\n').digest('hex'))
  assert.deepEqual(slice.deliveryV2.policy.ruleBasis.profiles.ext, [
    { glob: '**/*.cpp', standard: cppPolicy }
  ])
  const history = slice.deliveryV2.policyHistory ?? []
  assert.equal(history.length, 2)
  assert.equal(history.at(-1).policyId, firstPolicy.policyId)
  assert.deepEqual(history.at(-1).ruleBasis.profiles, firstPolicy.ruleBasis.profiles)
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
})

/** One working tree whose only changed file is `src/<dirName>/Makefile`, with the mapping added before or after check. */
async function textPathWorld(t, { dirName, mappingBefore = false }) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const changed = `src/${dirName}/Makefile`
  await writeFileIn(repo, changed, 'all:\n\techo old\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const config = { ...FULL_CONFIG }
  if (mappingBefore) {
    config.codeProfiles = [{ glob: `src/${dirName}/**`, focus: '', standard: 'cpp' }, ...DEFAULT_CODE_PROFILES]
  }
  const tool = makeTool({ config })
  assert.equal((await tool.execute(initParams(moduleDir, repo, {
    workflow: 'A1', workspaces: [{ name: 'main', vcs: 'git', root: repo, build: [], tests: [] }]
  }), EXEC)).ok, true)
  const started = await tool.execute({
    action: 'slice-start', moduleDir, sliceId: SLICE, paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeFileIn(repo, changed, 'all:\n\techo new\n')
  await writeDelivery(join(moduleDir, SLICE, 'results', `${SLICE}-impl.json`), { filesTouched: [changed] })
  const world = { root, repo, moduleDir, tool, config }
  return { world, config, changed }
}

test('中文路径的真实改动按原始字节解码，与 ascii 对照和审查重派一致，未漂移对照正常出规则', async (t) => {
  for (const dirName of ['中文', 'ascii']) {
    const { world, config } = await textPathWorld(t, { dirName })
    const checked = await runCheck(world)
    assert.equal(checked.ok, true, checked.text ?? checked.reason)
    // The mapping is added only after the check: this is a real drift review-render must refuse.
    config.codeProfiles = [{ glob: `src/${dirName}/**`, focus: '', standard: 'cpp' }, ...DEFAULT_CODE_PROFILES]
    const rendered = await outcomeOf(() => world.tool.execute({
      action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
    }, EXEC))
    assert.equal(rendered.ok, false, `${dirName} 的漂移不能被 review-render 放行`)
    assert.match(problemOf(rendered), /审查规则和冻结候选对不上|规则/)
    const slice = await sliceOf(world)
    assert.equal((slice.reviews ?? []).length, 0)
    assert.equal(slice.status, 'checked')
  }

  // Non-drift control: the mapping is approved before the check, so the UTF-8 path matches and the
  // review package carries the C/C++ core rules.
  const { world, config } = await textPathWorld(t, { dirName: '中文', mappingBefore: true })
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal((await sliceOf(world)).deliveryV2.policy.requirements.rules
    .some((item) => item.id === 'code-standard:cpp'), true)
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const pack = await readFile(rendered.packagePath, 'utf8')
  assert.match(pack, /#### C\/C\+\+/)
  // The record the re-dispatch reads carries the same UTF-8 path the human patch and the package show.
  const reviewFiles = (await sliceOf(world)).reviews.at(-1)?.files ?? []
  assert.deepEqual(reviewFiles, ['src/中文/Makefile'])
  const resent = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: SLICE
  }, EXEC)
  assert.equal(resent.ok, true, resent.text ?? resent.reason)
})
