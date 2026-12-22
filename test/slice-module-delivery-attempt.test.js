/**
 * The accounting and gating guards of one delivery attempt, frozen as regressions.
 *
 * Every case here is the counter-example its guard exists for: an allowance that ignored the setting a
 * user changed, a start credited from text alone, from a wrong fingerprint, from a run of another Slice
 * or plan, or from an old observation after a plan restart, a receipt taken for a file that is not this
 * attempt's original, a result accepted without a host run, a reservation released without a host
 * proof, a dispatch filed under another session, a delivery registered without the user's
 * authorization, a dependency or a stopped Slice worked around, a damaged record that invents
 * allowance, a result whose bytes no trusted publish record owns, an authorization the host takes back
 * between the entrance check and the write, and a witness that keeps ordinary conversation text.
 * Removing any of those guards makes its case fail.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import {
  attemptStartStateOf, hasTrustedStart, startBindingOf, startProofOf
} from '../lib/slice-module/delivery-binding.js'
import { createDeliveryStartSeam } from '../lib/slice-module/delivery-witness.js'
import {
  applyAttempt, attemptArtifactPathOf, attemptBudgetOf, attemptViewOf, createDeliveryRouteSeam
} from '../lib/slice-module/delivery-attempt.js'
import { attemptObservationReportOf, attemptObservationStatusText } from '../lib/slice-module/delivery-observation.js'
import { pathKey } from '../lib/slice-module/fs-utils.js'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { createBudget } from '../lib/slice-metrics/budget.js'
import { readPartitionFile, resolvePartitionIdentity } from '../lib/slice-metrics/capture-store.js'
import { createMetricsCollector } from '../lib/slice-metrics/collector.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeSchedule, fakeTools, initParams, initRepo, outlineSlices,
  tempDir, writeFileIn, writeJson
} from './helpers/slice-module.js'
import {
  defaultWriterEvidence, fixtureNormalExecutionOf, fixtureObservationOf, fixtureReleaseObservationOf
} from './helpers/delivery-writers.js'
import { builtinRouteObservationsOf, routeAdapterOf } from './helpers/delivery-writers.js'

/** The session that drives every action of this file. */
const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SLICE = 'S01'
const DEPENDENT = 'S02'
const SOURCE = 'src/logic.cpp'
const NOW = '2026-02-03T04:05:06.000Z'
/** The host run one started attempt is tied to in these cases. */
const RUN = Object.freeze({
  parentSessionId: 'lead-1',
  childId: 'child-1',
  runId: 'run-1',
  messageId: 'msg-1',
  sliceId: SLICE,
  planGeneration: 1
})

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

/** The host session service double: `rootOf` answers the root agent the plugin would really ask. */
function fakeSubagents({ rootId = 'lead-1' } = {}) {
  return {
    rootOf() {
      return { id: rootId }
    }
  }
}

/**
 * The isolated host's authorization boundary double.
 *
 * A regular installation passes no boundary at all, so the action cannot book anything. This double is
 * only the seam an isolated exercise supplies: it judges the normalized project/Slice/plan/policy and
 * the effective authorization record against the caller and the root the host really saw, instead of
 * accepting any root with a non-empty quote. A case that replaces this judgement can revoke the
 * authorization between the entry check and the write.
 * @returns the judgement function
 */
function fakeAuthorization() {
  return (facts) => {
    const authorization = facts?.authorization !== null && typeof facts?.authorization === 'object'
      ? facts.authorization
      : null
    const quote = typeof authorization?.quote === 'string' ? authorization.quote.trim() : ''
    // A quote alone is not a project authorization: the record has to name this Slice and this policy,
    // and the caller has to be the root the host reported.
    if (quote === '') return 'unauthorized'
    const asOf = typeof authorization?.asOf === 'string' ? authorization.asOf.trim() : ''
    if (asOf !== '' && asOf !== facts.sliceId) return 'unauthorized'
    if (typeof facts?.policyId !== 'string' || facts.policyId.trim() === '') return 'unauthorized'
    if (facts?.root?.id !== facts?.caller?.id) return 'unauthorized'
    return 'authorized'
  }
}

/**
 * The isolated host's trusted publish-record double.
 *
 * Only a record this double was told about counts: who published (the bound run), where the original
 * went, and which bytes it had. A file that was merely dropped at the right path has no record, so the
 * action keeps it pending instead of booking it.
 * @returns `{ published, provenance }`; `published` pre-registers one host-observed publish
 */
function fakePublisher() {
  const records = []
  return {
    published({ moduleDir, sliceId, planGeneration = 1, attemptId, runId = '', artifactPath, sha256 }) {
      records.push({
        moduleDir: pathKey(moduleDir),
        sliceId,
        planGeneration,
        attemptId,
        runId,
        artifactPath: pathKey(artifactPath),
        sha256: String(sha256).toLowerCase()
      })
    },
    provenance(facts) {
      const hit = records.find((record) => record.moduleDir === pathKey(facts.moduleDir)
        && record.sliceId === facts.sliceId
        && record.planGeneration === facts.planGeneration
        && record.attemptId === facts.attemptId
        && record.runId === (facts.run?.runId ?? '')
        && record.artifactPath === pathKey(facts.artifactPath)
        && record.sha256 === String(facts.sha256).toLowerCase())
      if (hit !== undefined) return 'matched'
      // The host knows this attempt published something, but not this destination or these bytes:
      // that is a mismatch, not "nothing on record".
      const known = records.some((record) => record.attemptId === facts.attemptId && record.sliceId === facts.sliceId)
      return known ? 'mismatch' : 'unknown'
    },
    /** Drop every recorded publish, as a host loses its volatile publish credential. */
    revoke() {
      records.length = 0
    }
  }
}

/** The trusted route classification, selection and actual route observations of these isolated cases. */
function defaultRouteSeam() {
  const route = { provider: 'deepseek', model: 'deepseek-v4.1' }
  const effortOf = (attempt) => {
    const role = String(attempt?.role ?? '')
    if (role === 'designer') return 'max'
    if (role === 'reviewer') return 'low'
    return 'high'
  }
  return createDeliveryRouteSeam({
    getTools: () => fakeTools(),
    route: routeAdapterOf({
      allowedRoutes: [route],
      capabilities: [
        {
          channel: 'builtin', role: 'tasker', duty: 'execute', tool: 'subagent', modelSelection: true,
          provider: route.provider, model: route.model, effort: 'high', costClass: 'low'
        },
        {
          channel: 'builtin', role: 'designer', duty: 'readonly', tool: 'subagent', modelSelection: true,
          provider: route.provider, model: route.model, effort: 'max', costClass: 'low'
        },
        {
          channel: 'builtin', role: 'reviewer', duty: 'readonly', tool: 'subagent', modelSelection: true,
          provider: route.provider, model: route.model, effort: 'low', costClass: 'low'
        }
      ],
      observations: ({ attempt, execution }) => builtinRouteObservationsOf(execution, {
        provider: route.provider, model: route.model, effort: effortOf(attempt)
      })
    })
  })
}

/**
 * The tool a Lead calls, built with the isolated delivery-protocol seam turned on.
 * @param options - `{ budget, seam, subagents, authorize, publisher, deliveryExternal, writerEvidence }`; `budget`
 *   replaces the configured allowance, `seam` is the host answer about a real start, `subagents` is the
 *   host session service (null hides it), `authorize` is the host authorization judgement (a custom one
 *   replaces the default), `publisher` is the host publish-record double (no publisher means no publish
 *   seam), `deliveryExternal` is the external-channel adapter (none keeps the external channel
 *   uninstalled), and `writerEvidence` is the trusted writer observation fixture (the default isolated
 *   fixture models the existing multi-task cases; null proves a world with no writer observation)
 * @returns the canonical tool
 */
function makeTool({
  budget = DEFAULT_BUDGET, seam = null, subagents = undefined, authorize = null, publisher = null,
  schedule = undefined, clock = null, metrics = undefined, reminderMinutes = 40, deliveryExternal = null,
  writerEvidence = defaultWriterEvidence()
} = {}) {
  const board = fakeAgentTeams()
  const service = subagents === undefined ? fakeSubagents() : subagents
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...FULL_CONFIG, budget: { ...budget }, convergenceReminderMinutes: reminderMinutes }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSchedule: () => schedule,
    getSubagents: () => service ?? undefined,
    now: typeof clock === 'function' ? clock : () => NOW,
    metrics,
    deliveryPilot: true,
    deliveryGuidance: deliveryGuidanceFixture(),
    deliveryAuthorization: typeof authorize === 'function' ? authorize : fakeAuthorization(),
    deliveryWriteEvidence: typeof writerEvidence === 'function' ? writerEvidence : undefined,
    deliveryRoute: defaultRouteSeam(),
    ...(typeof seam === 'function' ? { deliveryAttemptStart: seam } : {}),
    ...(publisher === null ? {} : { deliveryArtifactProvenance: (facts) => publisher.provenance(facts) }),
    ...(deliveryExternal === null ? {} : { deliveryExternal })
  }).definition)
}

/** The path spelling the reminder text uses, so a test can look for the module directory in it. */
function slash(value) {
  return String(value).replaceAll('\\', '/')
}

/**
 * A repository with a committed source tree and a module started direct into implementation under the
 * delivery protocol, so its Slice carries a frozen policy and no attempt yet.
 * @param t - node:test context
 * @param options - passed to `makeTool`
 * @returns `{ root, repo, moduleDir, tool }`
 */
async function pilotWorld(t, options = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const tool = makeTool(options)
  const created = await tool.execute(initParams(moduleDir, repo, {
    workflow: 'A1', acceptance: ['实现结果能通过检查并从基线核出真实改动']
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const started = await tool.execute({
    action: 'slice-start',
    moduleDir,
    sliceId: SLICE,
    paths: ['src/'],
    userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  return { root, repo, moduleDir, tool }
}

/**
 * A module with an approved two-Slice outline in which the second Slice depends on the first one, and
 * the first one has not been delivered.
 * @param t - node:test context
 * @returns `{ root, repo, moduleDir, tool }`
 */
async function outlineWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  const created = await tool.execute(initParams(moduleDir, repo), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  const imported = await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  assert.equal(imported.ok, true, imported.text ?? imported.reason)
  const approved = await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  assert.equal(approved.ok, true, approved.text ?? approved.reason)
  return { root, repo, moduleDir, tool }
}

/** The Slice record of the pilot world as the module stores it now. */
async function firstSliceOf(world) {
  const module = await readModule(world.moduleDir)
  return (Array.isArray(module.slices) ? module.slices : []).find((slice) => slice.id === SLICE)
}

/** The first attempt record of the pilot world as the module stores it. */
async function firstAttemptOf(world) {
  const slice = await firstSliceOf(world)
  return slice.deliveryV2.attempts[0]
}

/** One `delivery-attempt` call on the Slice of the pilot world. */
function attemptCall(world, op, fields = {}) {
  return world.tool.execute({
    action: 'delivery-attempt',
    moduleDir: world.moduleDir,
    sliceId: SLICE,
    op,
    ...fields
  }, EXEC)
}

/** One `register` call on the Slice of the pilot world. */
function registerCall(world, fields = {}) {
  return attemptCall(world, 'register', { taskId: 'T01', requestId: 'r1', role: 'tasker', stage: 'implementation', ...fields })
}

/** The default host answer: this attempt started as a real run. */
function startedAnswer(overrides = {}) {
  return { state: 'started', run: { ...RUN, tool: 'subagent', ...overrides } }
}

/** Freeze the pre-dispatch route selection a host admission would have written on the attempt. */
async function seedRouteSelectionOf(world, attemptId = 'A01') {
  const module = await readModule(world.moduleDir)
  const updated = await updateModule(world.moduleDir, module.revision, (draft) => {
    const slice = (Array.isArray(draft.slices) ? draft.slices : []).find((item) => item.id === SLICE)
    const attempt = (slice?.deliveryV2?.attempts ?? []).find((item) => item.attemptId === attemptId)
    if (attempt === undefined) throw new Error(`missing attempt ${attemptId}`)
    const role = String(attempt.role ?? '')
    attempt.routeSelection = {
      channel: 'builtin', tool: 'subagent', provider: 'deepseek', model: 'deepseek-v4.1',
      effort: role === 'designer' ? 'max' : (role === 'reviewer' ? 'low' : 'high')
    }
  })
  return updated.module
}

/** The SHA-256 prefix a `register` call has to name for one file. */
async function sha12Of(filePath) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex').slice(0, 12)
}

/** The full SHA-256 of one file's bytes, as the trusted publish record names them. */
async function sha256Of(filePath) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex')
}

/** A task book on disk and the fingerprint its bytes really have. */
async function taskBookOf(world, name = 'task.md') {
  const path = join(world.root, name)
  await writeFile(path, '# 任务书\n\n把这件事做完\n', 'utf8')
  return { path, sha12: await sha12Of(path) }
}

/** Write the original artifact at the destination the registration recorded. */
async function writeArtifact(filePath, body = '{"done":true}\n') {
  await mkdir(join(filePath, '..'), { recursive: true })
  await writeFile(filePath, body, 'utf8')
  return { path: filePath, sha12: await sha12Of(filePath) }
}

/** A full receipt the existing receipt check accepts, with the identity fields this protocol reads. */
function fullReceiptOf({ artifactPath, sha12, overrides = {} }) {
  return {
    status: 'ok',
    role: 'tasker',
    artifactPath,
    artifactSha12: sha12,
    summary: '按任务书做完了',
    ...overrides
  }
}

/** The message one call was refused with; the call is required to be refused. */
async function refusalOf(run) {
  try {
    await run()
  } catch (error) {
    return String(error?.message ?? error)
  }
  throw new Error('这次调用本应被拒绝，但它没有报错')
}

// Guard: the start copies the configured allowance into the policy. If it kept writing an empty
// budget, the attempt accounting would fall back to the shipped allowance and the setting would be
// silently ignored, so a lower allowance would never stop a dispatch.
test('the dispatch allowance is frozen into the policy the start writes', async (t) => {
  const world = await pilotWorld(t, { budget: { fixRounds: 2, dispatches: 1 } })
  const slice = await firstSliceOf(world)
  assert.equal(slice.deliveryV2.policy.budget.dispatches, 1)
  assert.equal(slice.deliveryV2.policy.budget.fixRounds, 2)

  const first = await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  assert.equal(first.ok, true, first.text ?? first.reason)
  // Another task, so the refusal can only come from the frozen allowance and not from an in-flight
  // attempt of the same task.
  await assert.rejects(
    () => registerCall(world, { taskId: 'T02', requestId: 'r2' }),
    /额度已经用完/
  )
})

// Guard: the registration answers the one destination this attempt's original must be written to. If
// the path were rebuilt from the receipt, any file at any place could answer an attempt.
test('a registration answers the original destination of that attempt', async (t) => {
  const world = await pilotWorld(t)
  const registered = await registerCall(world)
  assert.equal(registered.ok, true, registered.text ?? registered.reason)
  const attempt = await firstAttemptOf(world)
  const expected = attemptArtifactPathOf({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01'
  })
  assert.equal(attempt.artifactPath, expected)
  assert.equal(registered.artifactPath, expected)
  assert.equal(attempt.planGeneration, 1)
  // A retry of the same request reuses the number and the path instead of reserving a second one.
  const retried = await registerCall(world)
  assert.equal(retried.changed, false)
  assert.equal(retried.artifactPath, expected)
  // Another plan starts its attempt numbers over, so the generation has to keep the destinations apart.
  const nextPlan = attemptArtifactPathOf({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 2, attemptId: 'A01'
  })
  assert.notEqual(nextPlan, expected)
})

// Guard: a file at the registered destination is not yet this attempt's result. Without the host run
// the attempt stays pending, keeps its reservation and records nothing.
test('a receipt is only taken when the host bound a run to that attempt', async (t) => {
  let answer = { state: 'unknown', run: null }
  const publisher = fakePublisher()
  const world = await pilotWorld(t, { seam: async () => answer, publisher })
  await registerCall(world)
  await seedRouteSelectionOf(world)
  const attempt = await firstAttemptOf(world)
  const artifact = await writeArtifact(attempt.artifactPath)
  const before = await readModule(world.moduleDir)

  const pending = await refusalOf(() => attemptCall(world, 'receive', { attemptId: 'A01', resultPath: artifact.path }))
  assert.match(pending, /启动还没有可信凭据/)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  const unchanged = await firstAttemptOf(world)
  assert.equal(unchanged.status, 'reserved')
  assert.equal(unchanged.result, null)
  assert.deepEqual(unchanged.budget, { reserved: true, spent: false })
  assert.equal(unchanged.startedAt, null)

  // Once the host names the run, the same original is taken exactly once.
  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: RUN.runId, artifactPath: artifact.path, sha256: await sha256Of(artifact.path)
  })
  answer = startedAnswer()
  const received = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: artifact.path })
  assert.equal(received.ok, true, received.text ?? received.reason)
  const taken = await firstAttemptOf(world)
  assert.equal(taken.status, 'received')
  assert.equal(taken.startState, 'started')
  assert.equal(taken.hostStart.runId, RUN.runId)
  assert.equal(taken.budget.spent, true)
  assert.equal(taken.startedAt, null)

  // The same bytes handed in again are a no-op even when the host can no longer be read.
  answer = { state: 'unknown', run: null }
  const duplicate = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: artifact.path })
  assert.equal(duplicate.ok, true, duplicate.text ?? duplicate.reason)
  assert.equal(duplicate.changed, false)
})

// Guard: the identity the receipt carries is compared with the record. A receipt that says it answers
// another attempt, task book version or plan is not this dispatch's result, not even as history.
test('a receipt that names another attempt or version is refused', async (t) => {
  const seam = async () => startedAnswer()
  const world = await pilotWorld(t, { seam })
  const book = await taskBookOf(world)
  await registerCall(world, { taskBookPath: book.path, taskBookSha12: book.sha12 })
  await attemptCall(world, 'started', { attemptId: 'A01' })
  const attempt = await firstAttemptOf(world)
  const artifact = await writeArtifact(attempt.artifactPath)

  const otherAttempt = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01',
    receipt: fullReceiptOf({ artifactPath: artifact.path, sha12: artifact.sha12, overrides: { attemptId: 'A02' } })
  }))
  assert.match(otherAttempt, /回执写的是尝试 A02/)

  const otherBook = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01',
    receipt: fullReceiptOf({
      artifactPath: artifact.path, sha12: artifact.sha12, overrides: { taskBookSha12: 'ffffffffffff' }
    })
  }))
  assert.match(otherBook, /任务书版本/)

  const otherPlan = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01',
    receipt: fullReceiptOf({ artifactPath: artifact.path, sha12: artifact.sha12, overrides: { planGeneration: 2 } })
  }))
  assert.match(otherPlan, /另一代的计划/)

  const attemptAfter = await firstAttemptOf(world)
  assert.equal(attemptAfter.status, 'running')
  assert.equal(attemptAfter.result, null)
  assert.deepEqual(attemptAfter.budget, { reserved: false, spent: true })
})

// Guard: the destination is checked before the file is read, so a file somewhere else cannot even be
// considered. The refusal must name the registered destination, not "the file could not be read".
test('a receipt outside the registered destination is refused before it is read', async (t) => {
  const world = await pilotWorld(t, { seam: async () => startedAnswer() })
  await registerCall(world)
  await attemptCall(world, 'started', { attemptId: 'A01' })
  const elsewhere = join(world.root, 'somewhere-else.json')
  const refusal = await refusalOf(() => attemptCall(world, 'receive', { attemptId: 'A01', resultPath: elsewhere }))
  assert.match(refusal, /不是尝试 A01 登记的原件目的地/)
  assert.doesNotMatch(refusal, /读不到这次交付的产物/)
})

// Guard: the registered location is proven with read-only checks before any artifact byte is read, and
// the project root may be reached through an alias while the chain below it may not. A destination that
// is not the plain registered file is refused by the file check itself, not later by content parsing,
// and a well-formed file reached through a link is not accepted as this attempt's original.
test('a linked or non-regular original is refused before any byte is read', async (t) => {
  const publisher = fakePublisher()
  const world = await pilotWorld(t, { seam: async () => startedAnswer(), publisher })
  await registerCall(world)
  await attemptCall(world, 'started', { attemptId: 'A01' })
  const attempt = await firstAttemptOf(world)
  const destination = attempt.artifactPath
  const before = await readModule(world.moduleDir)

  // The destination is a directory: a full receipt must not get as far as reading it.
  await mkdir(destination, { recursive: true })
  const asDirectory = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01',
    receipt: fullReceiptOf({ artifactPath: destination, sha12: '0123456789ab' })
  }))
  assert.match(asDirectory, /不是普通文件/)
  assert.doesNotMatch(asDirectory, /读不到产物文件|不是合法 JSON/)
  assert.equal((await readModule(world.moduleDir)).revision, before.revision)

  // The file exists with the expected bytes and a host publish record, but its registered chain runs
  // through a linked directory, so the place it is read from is not the registered destination.
  await mkdir(join(world.moduleDir, SLICE), { recursive: true })
  await rm(join(world.moduleDir, SLICE, 'results'), { recursive: true, force: true })
  const foreign = join(world.root, 'foreign-results')
  await mkdir(foreign, { recursive: true })
  const foreignFile = join(foreign, 'g1-A01.json')
  await writeFile(foreignFile, '{"done":true}\n', 'utf8')
  await symlink(foreign, join(world.moduleDir, SLICE, 'results'), 'junction')
  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: RUN.runId, artifactPath: await realpath(foreignFile), sha256: await sha256Of(foreignFile)
  })
  // The two real resolutions are identical, so comparing them would accept this linked file as the
  // original; only checking the registered chain itself refuses it.
  assert.equal(await realpath(destination), await realpath(foreignFile))
  const asAlias = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01', resultPath: destination
  }))
  assert.match(asAlias, /处是链接/)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  const pending = await firstAttemptOf(world)
  assert.equal(pending.status, 'running')
  assert.equal(pending.result, null)
})

// Guard: a closed attempt keeps an attributable, expired receipt as history only. The result of the
// task never becomes the late file, and a later different byte set is marked as another entry.
test('a closed attempt keeps an attributable late receipt as history only', async (t) => {
  let answer = { state: 'unknown', run: null }
  const publisher = fakePublisher()
  const world = await pilotWorld(t, { seam: async () => answer, publisher })
  await registerCall(world)
  const attempt = await firstAttemptOf(world)
  answer = startedAnswer()
  await attemptCall(world, 'started', { attemptId: 'A01' })
  answer = { state: 'unknown', run: null }
  await attemptCall(world, 'cancel', { attemptId: 'A01' })

  await writeArtifact(attempt.artifactPath, '{"n":1}\n')
  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: RUN.runId, artifactPath: attempt.artifactPath, sha256: await sha256Of(attempt.artifactPath)
  })
  const first = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: attempt.artifactPath })
  assert.equal(first.ok, true, first.text ?? first.reason)
  let closed = await firstAttemptOf(world)
  assert.equal(closed.status, 'cancelled')
  assert.equal(closed.result, null)
  assert.equal(closed.lateReceipts.length, 1)

  await writeArtifact(attempt.artifactPath, '{"n":2}\n')
  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: RUN.runId, artifactPath: attempt.artifactPath, sha256: await sha256Of(attempt.artifactPath)
  })
  const second = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: attempt.artifactPath })
  assert.equal(second.changed, true)
  assert.match(String(second.text), /另一份字节/)
  closed = await firstAttemptOf(world)
  assert.equal(closed.lateReceipts.length, 2)
  assert.equal(closed.lateReceipts[1].supersedesDifferent, true)
  assert.equal(closed.result, null)
})

// Guard: even a closed attempt does not attach a receipt that answers another version; history needs
// the receipt to be proven this attempt's own.
test('a closed attempt refuses a receipt that claims another version', async (t) => {
  const world = await pilotWorld(t, { seam: async () => ({ state: 'unknown', run: null }) })
  const book = await taskBookOf(world)
  await registerCall(world, { taskBookPath: book.path, taskBookSha12: book.sha12 })
  await attemptCall(world, 'cancel', { attemptId: 'A01' })
  const attempt = await firstAttemptOf(world)
  const artifact = await writeArtifact(attempt.artifactPath)
  const refusal = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01',
    receipt: fullReceiptOf({
      artifactPath: artifact.path, sha12: artifact.sha12, overrides: { taskBookSha12: 'ffffffffffff' }
    })
  }))
  assert.match(refusal, /任务书版本/)
  const closed = await firstAttemptOf(world)
  assert.deepEqual(closed.lateReceipts, [])
  assert.equal(closed.result, null)
})

// Guard: a reservation kept because the host could not read the start is released only by an explicit
// host proof about this attempt. Without that proof a second cancel changes nothing.
test('a closed attempt releases its reservation only on an explicit host proof', async (t) => {
  let answer = { state: 'unknown', run: null }
  const world = await pilotWorld(t, { seam: async () => answer })
  await registerCall(world)
  await attemptCall(world, 'cancel', { attemptId: 'A01' })
  let attempt = await firstAttemptOf(world)
  assert.equal(attempt.status, 'cancelled')
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  const stillUnknown = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(stillUnknown.changed, false)
  attempt = await firstAttemptOf(world)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  // A bare "started" conclusion without the host run identity proves no new start: it neither spends
  // the reservation nor writes a run.
  answer = 'started'
  const bare = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(bare.changed, false)
  attempt = await firstAttemptOf(world)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })
  assert.equal(attempt.hostStart, null)
  assert.equal(attempt.startState, 'unknown')

  answer = { state: 'not-started', run: null }
  const released = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(released.ok, true, released.text ?? released.reason)
  assert.equal(released.changed, true)
  assert.match(String(released.text), /预占已释放/)
  attempt = await firstAttemptOf(world)
  assert.deepEqual(attempt.budget, { reserved: false, spent: false })
  assert.equal(attempt.endReason, 'not-started')
})

// Guard: a start is recorded only from a complete host run identity. A bare "started" conclusion from
// the seam - no parent session, child or run id - is a sentence, not evidence, and a cancellation that
// repeats it cannot spend the reservation either.
test('a bare started conclusion never spends a dispatch', async (t) => {
  const world = await pilotWorld(t, { seam: async () => 'started' })
  await registerCall(world)
  const answered = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(answered.ok, true, answered.text ?? answered.reason)
  let attempt = await firstAttemptOf(world)
  assert.equal(attempt.startState, 'unknown')
  assert.equal(attempt.hostStart, null)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  const cancelled = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.startState, 'unknown')
  assert.equal(attempt.hostStart, null)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })
})

// Guard: refunding only ever goes from a reservation to nothing. If a later "never started" answer
// could refund a dispatch already recorded as spent, a delivered dispatch could be re-dispatched.
test('a dispatch already spent is never refunded by a later answer', async (t) => {
  let answer = startedAnswer()
  const world = await pilotWorld(t, { seam: async () => answer })
  await registerCall(world)
  const started = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(started.ok, true, started.text ?? started.reason)
  answer = { state: 'not-started', run: null }
  const cancelled = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  let attempt = await firstAttemptOf(world)
  assert.deepEqual(attempt.budget, { reserved: false, spent: true })

  const again = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(again.changed, false)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.budget.spent, true)
  assert.equal(attempt.releasedAt, undefined)
})

// Guard: the registered session is the one calling. If the parameter won, a caller could file another
// conversation's dispatch as its own attempt and the start binding would look for the wrong parent.
test('a dispatch cannot be filed under another session', async (t) => {
  const world = await pilotWorld(t)
  await assert.rejects(
    () => registerCall(world, { session: 'other-lead' }),
    /登记的会话必须是调用这次动作的会话/
  )
  const slice = await firstSliceOf(world)
  assert.deepEqual(slice.deliveryV2.attempts, [])
})

// Guard: a host answer about a run of another Slice or another plan is not this attempt's start. The
// attempt number repeats in every Slice and plan, so the run has to be scoped before it is recorded.
test('a host run outside this Slice and plan does not count as a start', async (t) => {
  const world = await pilotWorld(t, {
    seam: async () => ({ state: 'started', run: { ...RUN, sliceId: 'S09' } })
  })
  await registerCall(world)
  const started = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(started.ok, true, started.text ?? started.reason)
  const attempt = await firstAttemptOf(world)
  assert.equal(attempt.startState, 'unknown')
  assert.equal(attempt.hostStart, null)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })
})

// Guard: a delivery the user never authorized is not accounted. If register only checked the record
// shape, dispatches would be counted against a policy nobody agreed to.
test('a delivery without the user authorization registers nothing', async (t) => {
  const world = await pilotWorld(t)
  const stored = await readModule(world.moduleDir)
  stored.slices[0].deliveryV2.policy.authorization.quote = ''
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  await assert.rejects(() => registerCall(world), /用户授权/)
  const slice = await firstSliceOf(world)
  assert.deepEqual(slice.deliveryV2.attempts, [])
})

// Guard: the host's own session service decides who calls. A child session cannot book or take work
// for the Lead, and a missing service leaves the question unanswerable instead of trusted.
test('a caller that is not the project Lead cannot register or receive', async (t) => {
  const childWorld = await pilotWorld(t, { subagents: fakeSubagents({ rootId: 'lead-1' }) })
  childWorld.tool = makeTool({ subagents: fakeSubagents({ rootId: 'lead-1' }) })
  // The same module record, but the tool now answers that the caller is a child of the Lead.
  const byChild = await refusalOf(() => childWorld.tool.execute({
    action: 'delivery-attempt', moduleDir: childWorld.moduleDir, sliceId: SLICE, op: 'register',
    taskId: 'T01', requestId: 'r1'
  }, { agent: { id: 'child-7' } }))
  assert.match(byChild, /不是本项目 Lead 的根会话/)

  const noServiceWorld = await pilotWorld(t, { subagents: null })
  const noService = await refusalOf(() => registerCall(noServiceWorld))
  assert.match(noService, /会话归属服务/)
})

// Guard: the project authorization, not the session that registered, is what lets a delivery continue.
// Another root the host authorizes for this project can settle the same attempt number, a root the host
// does not authorize changes nothing, and neither rewrites who registered the attempt.
test('another authorized root continues the same attempt and an unauthorized root changes nothing', async (t) => {
  const authorize = (facts) => (facts?.root?.id === 'lead-2' ? 'authorized' : 'unauthorized')
  const publisher = fakePublisher()
  const world = await pilotWorld(t, { seam: async () => startedAnswer(), publisher })
  await registerCall(world)
  await seedRouteSelectionOf(world)
  const attempt = await firstAttemptOf(world)
  await attemptCall(world, 'started', { attemptId: 'A01' })
  const artifact = await writeArtifact(attempt.artifactPath)
  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: RUN.runId, artifactPath: artifact.path, sha256: await sha256Of(artifact.path)
  })

  // A newly started root the host authorizes for this project takes the same attempt number.
  world.tool = makeTool({
    seam: async () => startedAnswer(),
    publisher,
    authorize,
    subagents: fakeSubagents({ rootId: 'lead-2' })
  })
  const nextRoot = { agent: { id: 'lead-2' } }
  const received = await world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'receive',
    attemptId: 'A01', resultPath: artifact.path
  }, nextRoot)
  assert.equal(received.ok, true, received.text ?? received.reason)
  const taken = await firstAttemptOf(world)
  assert.equal(taken.status, 'received')
  // The record keeps the session that registered it; the new root only continues it.
  assert.equal(taken.session, attempt.session)
  assert.equal(taken.createdAt, attempt.createdAt)

  const before = await readModule(world.moduleDir)
  world.tool = makeTool({
    seam: async () => startedAnswer(),
    publisher,
    authorize,
    subagents: fakeSubagents({ rootId: 'lead-9' })
  })
  const refused = await refusalOf(() => world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: SLICE, op: 'receive',
    attemptId: 'A01', resultPath: artifact.path
  }, { agent: { id: 'lead-9' } }))
  assert.match(refused, /授权/)
  assert.equal((await readModule(world.moduleDir)).revision, before.revision)
})

// Guard: only registering a dispatch waits for the dependencies. Settling and repairing an attempt
// that already exists must stay available when a dependency was taken back.
test('a missing dependency blocks only the registration of a dispatch', async (t) => {
  const world = await outlineWorld(t)
  const file = join(world.root, 'result-1.json')
  await writeFile(file, '{"done":true}\n', { encoding: 'utf8' })

  const registered = await refusalOf(() => world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: DEPENDENT, op: 'register',
    taskId: 'T01', requestId: 'r1'
  }, EXEC))
  assert.match(registered, /依赖/)
  assert.match(registered, new RegExp(SLICE))

  const received = await refusalOf(() => world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: DEPENDENT, op: 'receive',
    attemptId: 'A01', resultPath: file
  }, EXEC))
  assert.doesNotMatch(received, /依赖/)
  assert.match(received, /没有交付协议记录/)

  const cancelled = await refusalOf(() => world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: DEPENDENT, op: 'cancel', attemptId: 'A01'
  }, EXEC))
  assert.doesNotMatch(cancelled, /依赖/)
  assert.match(cancelled, /没有交付协议记录/)
})

// Guard: a Slice that is over or already delivered takes no new dispatch and no new result, while an
// attempt that already exists can still be settled. A padded Slice id is judged as the same Slice.
test('a stopped Slice takes no new work but can settle an attempt', async (t) => {
  const world = await pilotWorld(t, { seam: async () => ({ state: 'unknown', run: null }) })
  await registerCall(world)
  const attempt = await firstAttemptOf(world)
  await writeArtifact(attempt.artifactPath, '{"done":true}\n')
  const stored = await readModule(world.moduleDir)
  stored.slices[0].status = 'abandoned'
  await writeJson(join(world.moduleDir, 'module.json'), stored)

  const registered = await refusalOf(() => registerCall(world, { taskId: 'T02', requestId: 'r2' }))
  assert.match(registered, /已经结束或已经交付/)
  const received = await refusalOf(() => attemptCall(world, 'receive', { attemptId: 'A01', resultPath: attempt.artifactPath }))
  assert.match(received, /已经结束或已经交付/)

  const settled = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(settled.ok, true, settled.text ?? settled.reason)
  const closed = await firstAttemptOf(world)
  assert.equal(closed.status, 'cancelled')
  assert.deepEqual(closed.budget, { reserved: true, spent: false })
})

// Guard: a closed module keeps its delivery records as the original contract says. The whole action
// stops there, including a cancel that would otherwise be allowed.
test('a closed module changes no delivery record', async (t) => {
  const world = await pilotWorld(t)
  await registerCall(world)
  const stored = await readModule(world.moduleDir)
  stored.closedAt = NOW
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  for (const op of ['register', 'receive', 'cancel', 'started', 'reconcile']) {
    const refusal = await refusalOf(() => attemptCall(world, op, op === 'register' ? { taskId: 'T02', requestId: 'r2' } : { attemptId: 'A01' }))
    assert.match(refusal, /模块已经结束/, op)
  }
})

// Guard: a damaged budget record must never invent spendable allowance. Reconcile keeps an unexplained
// closed record counted as a reservation and says so in the view.
test('a cancelled record with missing budget fields never creates allowance', () => {
  const slice = {
    id: SLICE,
    status: 'implementing',
    deliveryV2: {
      schema: 1,
      policy: { policyId: 'policy-1', budget: { fixRounds: 2, dispatches: 2 }, requirements: { checks: [], rules: [], evidence: [] } },
      candidate: null,
      tasks: [],
      attempts: [{
        attemptId: 'A01',
        taskId: 'T01',
        status: 'cancelled',
        startState: 'unknown',
        endReason: 'start-unknown',
        session: 'lead-1',
        artifactPath: '/tmp/nowhere/g1-A01.json'
      }],
      evidence: [],
      decisions: []
    }
  }
  const reconciled = applyAttempt(slice, { op: 'reconcile', at: NOW })
  assert.equal(reconciled.changed, true)
  const attempt = reconciled.nextSlice.deliveryV2.attempts[0]
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })
  // Reading the balance and registering a dispatch use the same conservative rule as reconcile: a
  // record whose budget fields are missing still counts as a reservation until it is repaired.
  assert.equal(attemptBudgetOf(slice).used, 1)
  assert.equal(attemptBudgetOf(reconciled.nextSlice).used, 1)
  const view = attemptViewOf(reconciled.nextSlice, 'A01')
  assert.ok(view.notes.some((note) => note.includes('额度字段残缺')), JSON.stringify(view.notes))
})

// Guard: a start is bound only to the one attempt the host run provably belongs to. The message text
// alone never binds: the host has to name the accepted message, and one run never moves to a second
// attempt. The dispatch instruction names the attempt number, the task book path and fingerprint, and
// the original destination the registration generated; that destination is what carries the Slice and
// the plan generation, so an old observation can never start a later attempt with the same number.
test('a start binding needs the host message identity and one run maps to one attempt', () => {
  const book = { taskBookPath: '/tmp/task.md', taskBookSha12: 'abcdef123456' }
  const destinationOf = (attemptId, generation = 1) => `/tmp/mod/${SLICE}/results/g${generation}-${attemptId}.json`
  const textOfDispatch = (attemptId, { generation = 1, taskBookSha12 = book.taskBookSha12, withDestination = true } = {}) => [
    `尝试编号：${attemptId}`,
    `任务书：${book.taskBookPath}`,
    `指纹：${taskBookSha12}`,
    ...(withDestination ? [`原件：${destinationOf(attemptId, generation)}`] : [])
  ].join('\n')
  const attempt = (overrides = {}) => ({
    attemptId: 'A01',
    status: 'reserved',
    session: 'lead-1',
    sliceId: SLICE,
    planGeneration: 1,
    artifactPath: destinationOf('A01'),
    ...book,
    ...overrides
  })
  const pending = { childId: 'child-1', parentSessionId: 'lead-1', runId: 'run-1', messageId: 'msg-1', source: 'host' }
  const claim = (text, overrides = {}) => ({ childId: 'child-1', messageId: 'msg-1', source: 'host', text, ...overrides })
  const scope = { sliceId: SLICE, planGeneration: 1 }

  const bound = startBindingOf({ attempts: [attempt()], pending, claim: claim(textOfDispatch('A01')), scope })
  assert.equal(bound.attemptId, 'A01')
  assert.equal(bound.run.runId, 'run-1')
  assert.equal(bound.run.messageId, 'msg-1')
  // The run records the Slice and plan generation the attempt was registered under, never the query's.
  assert.equal(bound.run.sliceId, SLICE)
  assert.equal(bound.run.planGeneration, 1)

  // The three items quoted verbatim by another message are not the initial dispatch message.
  const followUp = startBindingOf({
    attempts: [attempt()], pending, claim: claim(textOfDispatch('A01'), { messageId: 'msg-2' }), scope
  })
  assert.equal(followUp.attemptId, null)
  assert.match(followUp.reason, /消息/)

  // No host-provided message identity at all: no binding, even with perfect text.
  const noMessage = startBindingOf({
    attempts: [attempt()], pending: { ...pending, messageId: '' }, claim: claim(textOfDispatch('A01')), scope
  })
  assert.equal(noMessage.attemptId, null)

  // The same run already recorded on one attempt cannot be credited to a second one.
  const reusedRun = startBindingOf({
    attempts: [
      attempt(),
      attempt({ attemptId: 'A02', hostStart: { runId: 'run-1', sliceId: SLICE, planGeneration: 1 } })
    ],
    pending,
    claim: claim(textOfDispatch('A01')),
    scope
  })
  assert.equal(reusedRun.attemptId, null)

  // Text without the attempt number cannot name an attempt.
  const noMarker = startBindingOf({
    attempts: [attempt()],
    pending,
    claim: claim([`任务书：${book.taskBookPath}`, `指纹：${book.taskBookSha12}`, `原件：${destinationOf('A01')}`].join('\n')),
    scope
  })
  assert.equal(noMarker.attemptId, null)

  // A message that copies the number, path and destination but tells another task book version proves
  // nothing: the fingerprint is part of the dispatch identity, not decoration.
  const wrongFingerprint = startBindingOf({
    attempts: [attempt()],
    pending,
    claim: claim(textOfDispatch('A01', { taskBookSha12: 'ffffffffffff' })),
    scope
  })
  assert.equal(wrongFingerprint.attemptId, null)
  assert.match(wrongFingerprint.reason, /指纹/)

  // The destination carries the plan generation: the same observation cannot start the A01 of a
  // replanned module, because that registration generated another original destination.
  const replanned = startBindingOf({
    attempts: [attempt({ planGeneration: 2, artifactPath: destinationOf('A01', 2) })],
    pending,
    claim: claim(textOfDispatch('A01')),
    scope: { sliceId: SLICE, planGeneration: 2 }
  })
  assert.equal(replanned.attemptId, null)
  assert.match(replanned.reason, /原件/)

// Attempt numbers repeat in every Slice as well: a dispatch of the first Slice cannot start the
// other Slice's A01.
  const otherSlice = startBindingOf({
    attempts: [attempt({ sliceId: 'S02', artifactPath: '/tmp/mod/S02/results/g1-A01.json' })],
    pending,
    claim: claim(textOfDispatch('A01')),
    scope: { sliceId: 'S02', planGeneration: 1 }
  })
  assert.equal(otherSlice.attemptId, null)

  // A re-dispatch of the same task gets a new number. The old dispatch names the old destination, so
  // its observation never lands on the new number; the really new dispatch binds to it.
  const redispatch = [
    attempt({ status: 'replaced' }),
    attempt({ attemptId: 'A02', artifactPath: destinationOf('A02') })
  ]
  const lateOld = startBindingOf({ attempts: redispatch, pending, claim: claim(textOfDispatch('A01')), scope })
  assert.notEqual(lateOld.attemptId, 'A02')
  const fresh = startBindingOf({
    attempts: redispatch,
    pending: { ...pending, messageId: 'msg-2' },
    claim: claim(textOfDispatch('A02'), { messageId: 'msg-2' }),
    scope
  })
  assert.equal(fresh.attemptId, 'A02')

  // A dispatch instruction without the registered destination is only a quoted sentence: it cannot say
  // which plan it was sent for.
  const noDestination = startBindingOf({
    attempts: [attempt()],
    pending,
    claim: claim(textOfDispatch('A01', { withDestination: false })),
    scope
  })
  assert.equal(noDestination.attemptId, null)

  // A run recorded under another Slice or another plan is not evidence for this query.
  const otherPlan = attemptStartStateOf({
    attempts: [attempt({ hostStart: { runId: 'run-9', sliceId: SLICE, planGeneration: 2 } })],
    attemptId: 'A01',
    evidence: null,
    scope
  })
  assert.equal(otherPlan.state, 'unknown')

  // A persisted run is evidence only when it is complete and in this plan: a bare run id, or a record
  // without the plan scope, cannot say which registration it belongs to.
  const bareRun = attemptStartStateOf({
    attempts: [attempt({ hostStart: { runId: 'run-9', parentSessionId: 'lead-1', childId: 'child-1' } })],
    attemptId: 'A01',
    evidence: null,
    scope
  })
  assert.equal(bareRun.state, 'unknown')

  // An old spent flag keeps the money where it is, but it is not an identity: it can never prove a new
  // start on its own.
  const spentOnly = attemptStartStateOf({
    attempts: [attempt({ status: 'cancelled', budget: { reserved: false, spent: true } })],
    attemptId: 'A01',
    evidence: null,
    scope
  })
  assert.equal(spentOnly.state, 'unknown')

  // A completely verified persisted run stays usable after a restart, without the live witness.
  const persisted = attemptStartStateOf({
    attempts: [attempt({
      status: 'running',
      hostStart: {
        parentSessionId: 'lead-1', childId: 'child-1', runId: 'run-1', messageId: 'msg-1',
        sliceId: SLICE, planGeneration: 1
      }
    })],
    attemptId: 'A01',
    evidence: null,
    scope
  })
  assert.equal(persisted.state, 'started')
  assert.equal(persisted.run.runId, 'run-1')

  // The same verification the start, cancel and receipt steps share: only a complete host run of the
  // registration proves a start, and a run without its accepted message or its registration scope is
  // not silently given one by the query.
  const proof = startProofOf({ attempt: attempt(), attempts: [attempt()], startState: 'started', run: { ...RUN } })
  assert.equal(proof.proven, true)
  assert.equal(proof.run.planGeneration, 1)
  const noScope = startProofOf({
    attempt: attempt(),
    attempts: [attempt()],
    startState: 'started',
    run: { parentSessionId: 'lead-1', childId: 'child-1', runId: 'run-1', messageId: 'msg-1' }
  })
  assert.equal(noScope.proven, false)
  assert.match(noScope.reason, /作用域/)
  const noMessageRun = startProofOf({
    attempt: attempt(),
    attempts: [attempt()],
    startState: 'started',
    run: { ...RUN, messageId: '' }
  })
  assert.equal(noMessageRun.proven, false)
  assert.match(noMessageRun.reason, /消息/)
  const outerPlan = startProofOf({
    attempt: attempt({ planGeneration: 2, artifactPath: destinationOf('A01', 2) }),
    attempts: [],
    startState: 'started',
    run: { ...RUN }
  })
  assert.equal(outerPlan.proven, false)
})

// Guard: the witness keeps no text for a conversation it never saw start, and it answers from the
// persisted host run even after its memory is cleared. The dispatch instruction has to name the
// registered task book version and original destination; an old observation never starts a later plan
// with the same attempt number, while a really new dispatch still does.
test('the witness keeps nothing for sessions it did not see start', async (t) => {
  const witness = createDeliveryStartSeam()
  const world = await pilotWorld(t, { seam: (request) => witness.answer(request) })
  const book = await taskBookOf(world)
  const registered = await registerCall(world, { taskBookPath: book.path, taskBookSha12: book.sha12 })
  const destination = registered.artifactPath
  const dispatchText = ({ sha12 = book.sha12, artifactPath = destination } = {}) => [
    '尝试编号：A01',
    `任务书：${book.path}`,
    `指纹：${sha12}`,
    `原件：${artifactPath}`
  ].join('\n')
  witness.onClaimed({ agent: { id: 'ordinary-session' }, message: { content: '随便聊聊' }, turn: 1 })
  assert.deepEqual(witness.stats(), { starts: 0, claims: 0 })

  witness.onStart({ id: 'child-1', parentSessionId: 'lead-1', runId: 'run-1', messageId: 'msg-1' })
  // The claimed text copies everything except the registered fingerprint: the path and the attempt
  // number alone never prove this dispatch.
  witness.onClaimed({
    agent: { id: 'child-1' },
    message: { id: 'msg-1', content: dispatchText({ sha12: 'ffffffffffff' }) },
    turn: 2
  })
  assert.deepEqual(witness.stats(), { starts: 1, claims: 1 })
  const wrongBook = await witness.answer({ moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A01' })
  assert.equal(wrongBook.state, 'unknown')
  const notStarted = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(notStarted.ok, true, notStarted.text ?? notStarted.reason)
  let attempt = await firstAttemptOf(world)
  assert.equal(attempt.startState, 'unknown')
  assert.equal(attempt.hostStart, null)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  witness.onClaimed({ agent: { id: 'child-1' }, message: { id: 'msg-1', content: dispatchText() }, turn: 2 })
  const bound = await witness.answer({ moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A01' })
  assert.equal(bound.state, 'started')
  assert.equal(bound.run.runId, 'run-1')

  // A follow-up claim of the same child replaces its claim; the quoted text no longer binds.
  witness.onClaimed({ agent: { id: 'child-1' }, message: { id: 'msg-2', content: dispatchText() }, turn: 3 })
  const followUp = await witness.answer({ moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A01' })
  assert.equal(followUp.state, 'unknown')

  // Once the action recorded the run, a cleared witness still answers from the record: the persisted
  // host run is the evidence, not the memory of the listener.
  witness.onClaimed({ agent: { id: 'child-1' }, message: { id: 'msg-1', content: dispatchText() }, turn: 4 })
  const action = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(action.ok, true, action.text ?? action.reason)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.hostStart.runId, 'run-1')
  assert.equal(attempt.hostStart.sliceId, SLICE)
  assert.equal(attempt.hostStart.planGeneration, 1)
  // The start time is the host's observation of the start, never the query time of the action call.
  assert.notEqual(attempt.startedAt, NOW)
  assert.equal(Number.isNaN(Date.parse(attempt.startedAt)), false)
  witness.clear()
  const persisted = await witness.answer({ moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A01' })
  assert.equal(persisted.state, 'started')

  // A restart of the plan starts the attempt numbers over. The old observation is generation 1's
  // dispatch, so it cannot start the fresh generation-2 attempt; a really new dispatch still can.
  const stored = await readModule(world.moduleDir)
  const storedSlice = stored.slices.find((item) => item.id === SLICE)
  const nextDestination = attemptArtifactPathOf({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 2, attemptId: 'A01'
  })
  storedSlice.deliveryV2.attempts = [{
    ...JSON.parse(JSON.stringify(attempt)),
    planGeneration: 2,
    artifactPath: nextDestination,
    status: 'reserved',
    startState: 'unknown',
    hostStart: null,
    budget: { reserved: true, spent: false },
    startedAt: null,
    receivedAt: null,
    endedAt: null,
    result: null,
    lateReceipts: []
  }]
  stored.planGeneration = 2
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  const stale = await witness.answer({ moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A01' })
  assert.equal(stale.state, 'unknown')
  const staleAction = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(staleAction.ok, true, staleAction.text ?? staleAction.reason)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.startState, 'unknown')
  assert.equal(attempt.hostStart, null)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  witness.onStart({ id: 'child-2', parentSessionId: 'lead-1', runId: 'run-2', messageId: 'msg-2' })
  witness.onClaimed({
    agent: { id: 'child-2' },
    message: { id: 'msg-2', content: dispatchText({ artifactPath: nextDestination }) },
    turn: 5
  })
  const freshAction = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(freshAction.ok, true, freshAction.text ?? freshAction.reason)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.hostStart.runId, 'run-2')
  assert.equal(attempt.hostStart.planGeneration, 2)
  assert.deepEqual(attempt.budget, { reserved: false, spent: true })
})

// Guard: a full receipt is a format, not a publisher. The result is taken only when the host's own
// publish record names the execution this attempt is bound to, the registered destination and the very
// bytes that were read; handing the same bytes in again changes nothing.
test('a full receipt is taken once only with a matching trusted publish record', async (t) => {
  const publisher = fakePublisher()
  const world = await pilotWorld(t, { seam: async () => startedAnswer(), publisher })
  const book = await taskBookOf(world)
  await registerCall(world, { taskBookPath: book.path, taskBookSha12: book.sha12 })
  await seedRouteSelectionOf(world)
  await attemptCall(world, 'started', { attemptId: 'A01' })
  const attempt = await firstAttemptOf(world)
  const artifact = await writeArtifact(attempt.artifactPath)
  const receipt = fullReceiptOf({ artifactPath: artifact.path, sha12: artifact.sha12 })
  // A well-formed receipt is not a publisher: before the host record exists the same call is refused
  // as pending and nothing is written.
  const beforePublish = await readModule(world.moduleDir)
  const refused = await refusalOf(() => attemptCall(world, 'receive', { attemptId: 'A01', receipt }))
  assert.match(refused, /发布记录/)
  assert.equal((await readModule(world.moduleDir)).revision, beforePublish.revision)

  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: RUN.runId, artifactPath: artifact.path, sha256: await sha256Of(artifact.path)
  })

  const received = await attemptCall(world, 'receive', { attemptId: 'A01', receipt })
  assert.equal(received.ok, true, received.text ?? received.reason)
  const taken = await firstAttemptOf(world)
  assert.equal(taken.status, 'received')
  assert.equal(taken.result.sha256, await sha256Of(artifact.path))
  assert.deepEqual(taken.budget, { reserved: false, spent: true })

  // A repeat of the same original bytes is answered from the persisted record alone, even when the
  // host no longer shows the volatile publish credential.
  publisher.revoke()
  const revision = (await readModule(world.moduleDir)).revision
  const again = await attemptCall(world, 'receive', { attemptId: 'A01', receipt })
  assert.equal(again.ok, true, again.text ?? again.reason)
  assert.equal(again.changed, false)
  assert.equal((await readModule(world.moduleDir)).revision, revision)
})

// Guard: a bare path at the registered destination, with a trusted start, is still only a file at a
// path. Without a host publish record the result stays pending: nothing is written, delivered or spent
// just because the path and the start look right.
test('a bare result path is refused when no trusted publish record matches it', async (t) => {
  const publisher = fakePublisher()
  const world = await pilotWorld(t, { seam: async () => startedAnswer(), publisher })
  await registerCall(world)
  await attemptCall(world, 'started', { attemptId: 'A01' })
  const attempt = await firstAttemptOf(world)
  const artifact = await writeArtifact(attempt.artifactPath)
  const before = await readModule(world.moduleDir)

  const refusal = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01', resultPath: artifact.path
  }))
  assert.match(refusal, /发布记录/)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  const pending = await firstAttemptOf(world)
  assert.equal(pending.status, 'running')
  assert.equal(pending.result, null)
  assert.deepEqual(pending.budget, { reserved: false, spent: true })
})

// Guard: the entry check is not the write. The host can revoke a project authorization on its own,
// without module.json changing at all, so the synchronous judgement inside the update must run again
// and stop the write instead of publishing the entry decision.
test('a revocation after the entry check stops the write inside the lock', async (t) => {
  let calls = 0
  const world = await pilotWorld(t, {
    authorize: () => {
      calls += 1
      return calls === 1 ? 'authorized' : 'unauthorized'
    }
  })
  const before = await readModule(world.moduleDir)
  const refusal = await refusalOf(() => registerCall(world))
  assert.match(refusal, /授权/)
  assert.ok(calls >= 2, `入口与锁内都应核对授权，实际判定了 ${calls} 次`)
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.deepEqual((await firstSliceOf(world)).deliveryV2.attempts, [])
})

// The reminder and the status line follow the attempt number, not one watch per Slice: two dispatches
// of one role and round are two attempts with two timers, and finishing, repeating or taking a late
// receipt for one of them must never cancel, replace or renumber the other one.

/** The one attempt record the module stores for a number, or undefined. */
async function attemptByIdOf(world, attemptId) {
  const slice = await firstSliceOf(world)
  return slice.deliveryV2.attempts.find((item) => item.attemptId === attemptId)
}

/** The one reminder the module stores for an attempt number. */
async function attemptReminderIdOf(world, attemptId) {
  return (await attemptByIdOf(world, attemptId))?.reminder?.scheduleId
}

/** Ask the module for its summary with the same Lead call the tests use everywhere else. */
function statusOf(tool, moduleDir) {
  return tool.execute({ action: 'status', moduleDir }, EXEC)
}

/** The host run one attempt is credited with, so two attempts never share a run. */
function runOfAttempt(attemptId, overrides = {}) {
  // The two attempts of the first case keep the short child names their settlements use; any further
  // attempt gets its own child and run from its number.
  const tag = attemptId === 'A01' ? 'a' : (attemptId === 'A02' ? 'b' : attemptId.toLowerCase())
  return { ...RUN, tool: 'subagent', childId: `child-${tag}`, runId: `run-${tag}`, messageId: `msg-${tag}`, ...overrides }
}

/** A complete host run a hand-made attempt record can carry. */
function runRecordOf(sliceId, attemptId, observedAt = NOW) {
  return { ...runOfAttempt(attemptId, { observedAt }), sliceId, planGeneration: 1 }
}

/** The status line of one hand-made module document. */
function statusTextOfModule(module, now = NOW, limit = 40) {
  return attemptObservationStatusText(
    attemptObservationReportOf(module, { convergenceReminderMinutes: limit }, now)
  )
}

test('delivery reminders follow the attempt number and status names each attempt', async (t) => {
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const fake = fakeSchedule()
  const publisher = fakePublisher()
  const seam = async ({ attemptId }) => ({
    state: 'started',
    run: runOfAttempt(attemptId, {
      observedAt: attemptId === 'A01' ? '2026-02-03T03:30:00.000Z' : '2026-02-03T03:35:00.000Z'
    })
  })
  const world = await pilotWorld(t, { seam, publisher, schedule: fake.schedule, clock: () => clock.at })
  // The controlled start of this world only signed its book: no old dispatch watch and no timer exist
  // before a trusted start, so every timer from here on belongs to one delivery attempt number.
  const legacyCalls = fake.createCalls().length
  assert.equal(legacyCalls, 0)

  await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  await registerCall(world, { taskId: 'T02', requestId: 'r2' })
  await seedRouteSelectionOf(world, 'A01')
  // Same role, same round, two tasks: the second registration is a second attempt, not a replacement.
  assert.equal((await firstSliceOf(world)).deliveryV2.attempts.length, 2)
  const firstStarted = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(firstStarted.ok, true, firstStarted.text ?? firstStarted.reason)
  const secondStarted = await attemptCall(world, 'started', { attemptId: 'A02' })
  assert.equal(secondStarted.ok, true, secondStarted.text ?? secondStarted.reason)
  assert.equal(fake.createCalls().length, legacyCalls + 2)

  const [firstCall, secondCall] = fake.createCalls().slice(-2)
  assert.deepEqual(firstCall.request.timing, { kind: 'at', at: '2026-02-03T04:10:00.000Z' })
  assert.deepEqual(secondCall.request.timing, { kind: 'at', at: '2026-02-03T04:15:00.000Z' })
  assert.deepEqual(firstCall.request.target, { kind: 'session', sessionId: 'lead-1' })
  assert.equal(firstCall.actorSessionId, 'lead-1')
  assert.ok(firstCall.request.prompt.includes(slash(world.moduleDir)), firstCall.request.prompt)
  assert.match(firstCall.request.prompt, /A01/)
  assert.match(firstCall.request.prompt, /第 1 代/)
  assert.match(firstCall.request.prompt, /不要据此重新派发/)
  assert.match(secondCall.request.prompt, /A02/)
  assert.match(firstStarted.text, /已安排到点提醒/)
  const firstReminderId = await attemptReminderIdOf(world, 'A01')
  const secondReminderId = await attemptReminderIdOf(world, 'A02')
  assert.equal(typeof firstReminderId, 'string')
  assert.equal(typeof secondReminderId, 'string')
  assert.notEqual(firstReminderId, secondReminderId)

  // Both attempts are visible at the same time, each with its own Slice, generation, task and time.
  const watching = await statusOf(world.tool, world.moduleDir)
  assert.equal(watching.ok, true, watching.text ?? watching.reason)
  assert.match(watching.text, /交付尝试/)
  assert.match(watching.text, new RegExp(`${SLICE} 第 1 代 A01（Tasker，任务 T01）`))
  assert.match(watching.text, new RegExp(`${SLICE} 第 1 代 A02（Tasker，任务 T02）`))
  assert.match(watching.text, /在途/)
  assert.match(watching.text, /35 分钟/)
  assert.match(watching.text, /30 分钟/)

  // A repeated start on a later clock is the same proven transition: no new timer, no new revision, and
  // the same reminder time stays.
  const beforeReplay = await readModule(world.moduleDir)
  clock.at = '2026-02-03T05:00:00.000Z'
  const replayedStart = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(replayedStart.ok, true, replayedStart.text ?? replayedStart.reason)
  assert.equal(replayedStart.changed, false)
  assert.equal(replayedStart.revision, beforeReplay.revision)
  assert.equal((await readModule(world.moduleDir)).revision, beforeReplay.revision)
  assert.equal(fake.createCalls().length, legacyCalls + 2)
  assert.equal(await attemptReminderIdOf(world, 'A01'), firstReminderId)
  clock.at = '2026-02-03T04:05:06.000Z'

  // The first attempt hands its original in: only its own timer goes away.
  const first = await attemptByIdOf(world, 'A01')
  const artifact = await writeArtifact(first.artifactPath)
  publisher.published({
    moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: runOfAttempt('A01').runId, artifactPath: artifact.path, sha256: await sha256Of(artifact.path)
  })
  const received = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: artifact.path })
  assert.equal(received.ok, true, received.text ?? received.reason)
  assert.equal(received.reminder.state, 'cancelled')
  assert.equal(await attemptReminderIdOf(world, 'A01'), undefined)
  assert.equal(await attemptReminderIdOf(world, 'A02'), secondReminderId)
  assert.equal(fake.activeIds().includes(secondReminderId), true)
  assert.equal(fake.activeIds().includes(firstReminderId), false)

  // Repeating the receipt and replaying the start of the finished attempt are no-ops for the other
  // timer: neither an old answer nor a retried event may cancel a newer attempt's reminder.
  const beforeRepeat = await readModule(world.moduleDir)
  const repeated = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: artifact.path })
  assert.equal(repeated.ok, true, repeated.text ?? repeated.reason)
  assert.equal(repeated.changed, false)
  assert.equal(repeated.revision, beforeRepeat.revision)
  assert.equal(repeated.reminder, undefined)
  const replayedFinished = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(replayedFinished.ok, true, replayedFinished.text ?? replayedFinished.reason)
  assert.equal(replayedFinished.changed, false)
  assert.equal(replayedFinished.revision, beforeRepeat.revision)
  assert.equal(await attemptReminderIdOf(world, 'A02'), secondReminderId)
  assert.equal(fake.createCalls().length, legacyCalls + 2)
  assert.equal(fake.activeIds().includes(secondReminderId), true)

  // A different byte set for the finished attempt is refused, and still touches nothing of the other one.
  await writeArtifact(first.artifactPath, '{"done":false}\n')
  const late = await refusalOf(() => attemptCall(world, 'receive', {
    attemptId: 'A01', resultPath: first.artifactPath
  }))
  assert.match(late, /对不上|字节不同/)
  assert.equal(fake.activeIds().includes(secondReminderId), true)

  const afterReceive = await statusOf(world.tool, world.moduleDir)
  assert.match(afterReceive.text, new RegExp(`已收 ${SLICE} 第 1 代 A01（Tasker，任务 T01）`))
  assert.match(afterReceive.text, new RegExp(`在途 ${SLICE} 第 1 代 A02（Tasker，任务 T02）`))

  // Two Slices and two plans can both hold an A01: the line has to keep them apart, name what came
  // back, keep cancelled attempts as history, and never time an attempt from a bare time.
  const pureModule = {
    planGeneration: 1,
    slices: [
      {
        id: 'S01',
        status: 'implementing',
        deliveryV2: {
          schema: 1,
          attempts: [
            {
              attemptId: 'A01', taskId: 'T01', role: 'tasker', status: 'running',
              sliceId: 'S01', planGeneration: 1, hostStart: runRecordOf('S01', 'A01'),
              budget: { reserved: false, spent: true }
            },
            {
              attemptId: 'A02', taskId: 'T02', role: 'tasker', status: 'received',
              sliceId: 'S01', planGeneration: 1, hostStart: runRecordOf('S01', 'A02'),
              budget: { reserved: false, spent: true }
            },
            {
              attemptId: 'A03', taskId: 'T03', role: 'tasker', status: 'cancelled',
              sliceId: 'S01', planGeneration: 1, hostStart: null, budget: { reserved: true, spent: false }
            },
            {
              attemptId: 'A04', taskId: 'T04', role: 'reviewer', status: 'running',
              sliceId: 'S01', planGeneration: 1, hostStart: { observedAt: NOW },
              budget: { reserved: false, spent: true }
            }
          ]
        }
      },
      {
        id: 'S02',
        status: 'implementing',
        deliveryV2: {
          schema: 1,
          attempts: [{
            attemptId: 'A01', taskId: 'T09', role: 'designer', status: 'running',
            sliceId: 'S02', planGeneration: 1, hostStart: runRecordOf('S02', 'A01'),
            budget: { reserved: false, spent: true }
          }]
        }
      }
    ]
  }
  const pureText = statusTextOfModule(pureModule)
  assert.match(pureText, new RegExp(`${SLICE} 第 1 代 A01`))
  assert.match(pureText, new RegExp(`${DEPENDENT} 第 1 代 A01`))
  assert.match(pureText, /任务 T01/)
  assert.match(pureText, /任务 T09/)
  assert.match(pureText, new RegExp(`已收 ${SLICE} 第 1 代 A02`))
  assert.match(pureText, new RegExp(`待核实 ${SLICE} 第 1 代 A04`))
  assert.match(pureText, /历史/)
  assert.match(pureText, /A03/)
  assert.match(pureText, /预占还占着额度/)
  assert.equal(new RegExp(`超时 ${SLICE} 第 1 代 A04`).test(pureText), false, pureText)

  // A module that only carries cancelled attempts still says what happened instead of an empty line.
  const cancelledOnly = {
    planGeneration: 1,
    slices: [{
      id: 'S01',
      status: 'implementing',
      deliveryV2: {
        schema: 1,
        attempts: [{
          attemptId: 'A01', taskId: 'T01', role: 'tasker', status: 'cancelled',
          sliceId: 'S01', planGeneration: 1, hostStart: null, budget: { reserved: true, spent: false }
        }]
      }
    }]
  }
  const cancelledText = statusTextOfModule(cancelledOnly)
  assert.match(cancelledText, /没有在途的/)
  assert.match(cancelledText, new RegExp(`${SLICE} 第 1 代 A01`))
  assert.match(cancelledText, /已取消/)
  assert.equal(/交付尝试：。/u.test(cancelledText), false, cancelledText)
})

test('delivery reminders degrade to passive without arranging anything', async (t) => {
  // The setting 0 keeps the whole timeout side quiet: no timer and no late mark.
  const off = fakeSchedule()
  const offWorld = await pilotWorld(t, {
    seam: async ({ attemptId }) => ({ state: 'started', run: runOfAttempt(attemptId, { observedAt: NOW }) }),
    schedule: off.schedule,
    reminderMinutes: 0
  })
  await registerCall(offWorld)
  const offStarted = await attemptCall(offWorld, 'started', { attemptId: 'A01' })
  assert.equal(offStarted.ok, true, offStarted.text ?? offStarted.reason)
  assert.equal(offStarted.reminder.state, 'disabled')
  assert.equal(off.createCalls().length, 0)
  assert.deepEqual(off.activeIds(), [])
  const offStatus = await statusOf(offWorld.tool, offWorld.moduleDir)
  assert.match(offStatus.text, new RegExp(`${SLICE} 第 1 代 A01`))
  assert.match(offStatus.text, /超时提醒已关闭/)
  assert.equal(/⏰/.test(offStatus.text), false, offStatus.text)
  const offBefore = await readModule(offWorld.moduleDir)
  const offRepeated = await attemptCall(offWorld, 'started', { attemptId: 'A01' })
  assert.equal(offRepeated.changed, false)
  assert.equal(offRepeated.revision, offBefore.revision)
  assert.equal(off.createCalls().length, 0)

  // A host without any scheduler keeps exactly the passive side of the protocol.
  const plainWorld = await pilotWorld(t, {
    seam: async ({ attemptId }) => ({ state: 'started', run: runOfAttempt(attemptId, { observedAt: NOW }) })
  })
  await registerCall(plainWorld)
  const plainStarted = await attemptCall(plainWorld, 'started', { attemptId: 'A01' })
  assert.equal(plainStarted.ok, true, plainStarted.text ?? plainStarted.reason)
  assert.equal(plainStarted.reminder.state, 'unavailable')
  assert.match(plainStarted.text, /到点提醒不可用/)
  const plainStatus = await statusOf(plainWorld.tool, plainWorld.moduleDir)
  assert.match(plainStatus.text, new RegExp(`在途 ${SLICE} 第 1 代 A01`))

  // A channel-`external` registration is not the built-in shape with a different label. Without the
  // explicit external adapter it is refused before any record, allowance or timer exists, and an
  // already spent built-in dispatch is not refunded by that refusal. The positive external path - a
  // real external dispatch, a runner start boundary, the passive status line and no timer - lives in
  // the external skeleton file, on the real external world.
  const external = fakeSchedule()
  const noAdapterWorld = await pilotWorld(t, {
    seam: async ({ attemptId }) => ({ state: 'started', run: runOfAttempt(attemptId, { observedAt: NOW }) }),
    schedule: external.schedule
  })
  await registerCall(noAdapterWorld)
  const builtInStarted = await attemptCall(noAdapterWorld, 'started', { attemptId: 'A01' })
  assert.equal(builtInStarted.ok, true, builtInStarted.text ?? builtInStarted.reason)
  const spentBefore = attemptBudgetOf(await firstSliceOf(noAdapterWorld))
  assert.deepEqual({ reserved: spentBefore.reserved, spent: spentBefore.spent }, { reserved: 0, spent: 1 })
  const timerCalls = external.createCalls().length
  const revisionBefore = (await readModule(noAdapterWorld.moduleDir)).revision
  const noAdapterRefusal = await refusalOf(() => registerCall(noAdapterWorld, {
    taskId: 'T02', requestId: 'r2', channel: 'external'
  }))
  assert.match(noAdapterRefusal, /外部通道没有安装受信的外部适配（deliveryExternal）/)
  assert.equal((await readModule(noAdapterWorld.moduleDir)).revision, revisionBefore)
  assert.equal(external.createCalls().length, timerCalls)
  const spentAfter = attemptBudgetOf(await firstSliceOf(noAdapterWorld))
  assert.deepEqual({ reserved: spentAfter.reserved, spent: spentAfter.spent }, { reserved: 0, spent: 1 })

  // An adapter alone is not a mapping: with no external dispatch at the current step the registration
  // is refused as well, and still nothing is written or arranged.
  const unmapped = fakeSchedule()
  const unmappedWorld = await pilotWorld(t, {
    schedule: unmapped.schedule,
    deliveryExternal: { provenance: async () => 'unknown' }
  })
  const unmappedCalls = unmapped.createCalls().length
  const unmappedRevision = (await readModule(unmappedWorld.moduleDir)).revision
  const unmappedRefusal = await refusalOf(() => registerCall(unmappedWorld, { channel: 'external' }))
  assert.match(unmappedRefusal, /没有可登记的外部派发/)
  assert.equal((await readModule(unmappedWorld.moduleDir)).revision, unmappedRevision)
  assert.equal(unmapped.createCalls().length, unmappedCalls)
  assert.equal((await firstSliceOf(unmappedWorld)).deliveryV2.attempts.length, 0)

  // The built-in run never proves an external start, and a channel-`external` record that lost its
  // dispatch is a broken record, not the older inert built-in placeholder.
  const externalRecord = {
    attemptId: 'A01',
    channel: 'external',
    status: 'reserved',
    sliceId: SLICE,
    planGeneration: 1,
    session: 'lead-1',
    externalDispatch: {
      dispatchId: 'dsp-external-1',
      outDir: join(noAdapterWorld.moduleDir, SLICE, 'external-dispatch', 'dsp-external-1')
    },
    hostStart: runRecordOf(SLICE, 'A01'),
    budget: { reserved: true, spent: false }
  }
  assert.equal(hasTrustedStart(externalRecord), false)
  const builtInProof = startProofOf({
    attempt: externalRecord, attempts: [externalRecord], startState: 'started', run: runRecordOf(SLICE, 'A01')
  })
  assert.equal(builtInProof.proven, false)
  assert.equal(builtInProof.released, false)
  const orphanExternal = { ...externalRecord }
  delete orphanExternal.externalDispatch
  assert.equal(hasTrustedStart(orphanExternal), false)
  // ... and an external run never proves a built-in attempt either.
  assert.equal(hasTrustedStart({
    attemptId: 'A01',
    channel: 'builtin',
    status: 'running',
    sliceId: SLICE,
    planGeneration: 1,
    session: 'lead-1',
    externalRun: {
      dispatchId: 'dsp-external-1',
      jobId: 'job-external-1',
      session: 'lead-1',
      startedAt: NOW
    },
    budget: { reserved: false, spent: true }
  }), false)

  // A moment that already passed is reported, not moved, and a restarted plugin only reads.
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const expiredFake = fakeSchedule()
  const seam = async ({ attemptId }) => ({
    state: 'started',
    run: runOfAttempt(attemptId, { observedAt: '2026-02-03T02:00:00.000Z' })
  })
  const expiredWorld = await pilotWorld(t, { seam, schedule: expiredFake.schedule, clock: () => clock.at })
  const expiredLegacy = expiredFake.createCalls().length
  await registerCall(expiredWorld)
  const expiredStarted = await attemptCall(expiredWorld, 'started', { attemptId: 'A01' })
  assert.equal(expiredStarted.ok, true, expiredStarted.text ?? expiredStarted.reason)
  assert.equal(expiredStarted.reminder.state, 'expired')
  assert.equal(expiredFake.createCalls().length, expiredLegacy)
  assert.match(expiredStarted.text, /已经超过/)
  const expired = await attemptByIdOf(expiredWorld, 'A01')
  assert.equal(expired.status, 'running')
  assert.equal(expired.reminder, undefined)
  const expiredStatus = await statusOf(expiredWorld.tool, expiredWorld.moduleDir)
  assert.match(expiredStatus.text, new RegExp(`超时 ${SLICE} 第 1 代 A01`))
  assert.match(expiredStatus.text, /40 分钟/)
  assert.match(expiredStatus.text, /不判定这些尝试已经失败/)
  clock.at = '2026-02-03T04:30:00.000Z'
  const restarted = makeTool({ seam, schedule: expiredFake.schedule, clock: () => clock.at })
  const restartedStatus = await statusOf(restarted, expiredWorld.moduleDir)
  assert.equal(restartedStatus.ok, true, restartedStatus.text)
  assert.match(restartedStatus.text, new RegExp(`超时 ${SLICE} 第 1 代 A01`))
  assert.equal(restartedStatus.handoff, undefined)
  assert.equal(restartedStatus.dispatchMessage, undefined)
  assert.equal(expiredFake.createCalls().length, expiredLegacy)
  assert.equal((await attemptByIdOf(expiredWorld, 'A01')).status, 'running')

  // A host that proves the attempt never started releases the reservation, and a cancelled-only Slice
  // is history that still reads truthfully.
  const cancelledWorld = await pilotWorld(t, {
    seam: async () => ({ state: 'not-started', run: null })
  })
  await registerCall(cancelledWorld)
  const notStarted = await attemptCall(cancelledWorld, 'started', { attemptId: 'A01' })
  assert.equal(notStarted.ok, true, notStarted.text ?? notStarted.reason)
  assert.equal(notStarted.changed, false)
  const cancelled = await attemptCall(cancelledWorld, 'cancel', { attemptId: 'A01' })
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  assert.equal(cancelled.reminder.state, 'nothing')
  const cancelledStatus = await statusOf(cancelledWorld.tool, cancelledWorld.moduleDir)
  assert.match(cancelledStatus.text, /没有在途的/)
  assert.match(cancelledStatus.text, new RegExp(`${SLICE} 第 1 代 A01`))
  assert.match(cancelledStatus.text, /已取消/)
  assert.equal(/交付尝试：。/u.test(cancelledStatus.text), false, cancelledStatus.text)
})

// Guard: a second write may never file a timer under a record that meanwhile means another plan, another
// attempt or another run. A re-planned module gets no timer of the old plan, a revoked authorization
// drops the new timer again, and the accounting of the committed start stays exactly as it was.
test('a reminder of one plan never lands on a re-planned attempt or without authorization', async (t) => {
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const seam = async ({ attemptId }) => ({
    state: 'started',
    run: runOfAttempt(attemptId, { observedAt: '2026-02-03T04:00:00.000Z' })
  })

  // Another session replaces plan 1's attempt A01 with plan 2's during the host's create call.
  const rePlanned = fakeSchedule()
  const rePlannedWorld = await pilotWorld(t, {
    seam, schedule: rePlanned.schedule, clock: () => clock.at
  })
  const rePlannedLegacy = rePlanned.createCalls().length
  await registerCall(rePlannedWorld, { taskId: 'T01', requestId: 'r1' })
  let swapped = false
  rePlanned.setOnCreate(async () => {
    if (swapped) return
    swapped = true
    const module = await readModule(rePlannedWorld.moduleDir)
    module.planGeneration = 2
    module.revision += 1
    const slice = module.slices.find((item) => item.id === SLICE)
    slice.deliveryV2.attempts = [{
      ...slice.deliveryV2.attempts[0],
      planGeneration: 2,
      status: 'running',
      startState: 'started',
      budget: { reserved: false, spent: true },
      hostStart: {
        ...runRecordOf(SLICE, 'A01', '2026-02-03T03:10:00.000Z'),
        childId: 'child-second',
        runId: 'run-second',
        messageId: 'msg-second',
        planGeneration: 2
      },
      startedAt: NOW,
      reminder: undefined
    }]
    await writeJson(join(rePlannedWorld.moduleDir, 'module.json'), module)
  })
  const rePlannedStarted = await attemptCall(rePlannedWorld, 'started', { attemptId: 'A01' })
  assert.equal(rePlannedStarted.ok, true, rePlannedStarted.text ?? rePlannedStarted.reason)
  assert.equal(rePlannedStarted.reminder.state, 'persist-failed')
  assert.equal(rePlannedStarted.reminder.rolledBack, true)
  assert.equal(rePlanned.createCalls().length, rePlannedLegacy + 1)
  assert.equal(rePlanned.activeIds().length, rePlannedLegacy)
  assert.match(rePlannedStarted.text, /没能记进尝试 A01 的记录/)
  const rePlannedAttempt = await attemptByIdOf(rePlannedWorld, 'A01')
  assert.equal(rePlannedAttempt.hostStart.runId, 'run-second')
  assert.equal(rePlannedAttempt.planGeneration, 2)
  assert.deepEqual(rePlannedAttempt.budget, { reserved: false, spent: true })
  assert.equal(rePlannedAttempt.reminder, undefined)
  assert.equal(rePlannedAttempt.status, 'running')

  // A host that takes the project authorization back while the timer is being created refuses the
  // second write too: the timer is withdrawn again and the committed start stays untouched.
  let revoked = false
  const revokedTimer = fakeSchedule()
  const revokedWorld = await pilotWorld(t, {
    seam,
    schedule: revokedTimer.schedule,
    clock: () => clock.at,
    authorize: (facts) => (revoked ? 'unauthorized' : fakeAuthorization()(facts))
  })
  const revokedLegacy = revokedTimer.createCalls().length
  await registerCall(revokedWorld, { taskId: 'T01', requestId: 'r1' })
  revokedTimer.setOnCreate(async () => { revoked = true })
  const revokedStarted = await attemptCall(revokedWorld, 'started', { attemptId: 'A01' })
  assert.equal(revokedStarted.ok, true, revokedStarted.text ?? revokedStarted.reason)
  assert.equal(revokedStarted.reminder.state, 'persist-failed')
  assert.equal(revokedStarted.reminder.rolledBack, true)
  assert.match(revokedStarted.text, /授权/)
  assert.equal(revokedTimer.createCalls().length, revokedLegacy + 1)
  assert.equal(revokedTimer.activeIds().length, revokedLegacy)
  const revokedAttempt = await attemptByIdOf(revokedWorld, 'A01')
  assert.equal(revokedAttempt.reminder, undefined)
  assert.equal(revokedAttempt.status, 'running')
  assert.deepEqual(revokedAttempt.budget, { reserved: false, spent: true })

  // The two failures are reported apart: a write that is refused after the timer existed, and a timer
  // that could not be deleted again, do not read as the same outcome.
  const rollbackRefused = fakeSchedule()
  const rollbackWorld = await pilotWorld(t, {
    seam, schedule: rollbackRefused.schedule, clock: () => clock.at
  })
  const rollbackLegacy = rollbackRefused.createCalls().length
  await registerCall(rollbackWorld, { taskId: 'T01', requestId: 'r1' })
  let swappedTwice = false
  rollbackRefused.setOnCreate(async () => {
    if (swappedTwice) return
    swappedTwice = true
    const module = await readModule(rollbackWorld.moduleDir)
    module.planGeneration = 2
    module.revision += 1
    await writeJson(join(rollbackWorld.moduleDir, 'module.json'), module)
  })
  rollbackRefused.failEdit('提醒服务这次不可用')
  const rollbackStarted = await attemptCall(rollbackWorld, 'started', { attemptId: 'A01' })
  assert.equal(rollbackStarted.ok, true, rollbackStarted.text ?? rollbackStarted.reason)
  assert.equal(rollbackStarted.reminder.state, 'persist-failed')
  assert.notEqual(rollbackStarted.reminder.rolledBack, true)
  assert.match(rollbackStarted.reminder.rollbackReason, /提醒服务这次不可用/)
  assert.match(rollbackStarted.text, /也没能撤掉这条提醒/)
  assert.equal(rollbackRefused.createCalls().length, rollbackLegacy + 1)
  assert.equal(rollbackRefused.activeIds().length, rollbackLegacy + 1)

  // The same second-write premise holds when the timer is removed: a revoked authorization leaves the
  // timer gone but keeps reporting that its number was not dropped from the record.
  let revokeOnDelete = false
  const clearRevoked = fakeSchedule()
  const publisher = fakePublisher()
  const clearWorld = await pilotWorld(t, {
    seam,
    schedule: clearRevoked.schedule,
    clock: () => clock.at,
    publisher,
    authorize: (facts) => (revokeOnDelete ? 'unauthorized' : fakeAuthorization()(facts))
  })
  await registerCall(clearWorld, { taskId: 'T01', requestId: 'r1' })
  await seedRouteSelectionOf(clearWorld, 'A01')
  await attemptCall(clearWorld, 'started', { attemptId: 'A01' })
  const clearReminderId = await attemptReminderIdOf(clearWorld, 'A01')
  const clearArtifact = await writeArtifact((await attemptByIdOf(clearWorld, 'A01')).artifactPath)
  publisher.published({
    moduleDir: clearWorld.moduleDir, sliceId: SLICE, planGeneration: 1, attemptId: 'A01',
    runId: runOfAttempt('A01').runId, artifactPath: clearArtifact.path, sha256: await sha256Of(clearArtifact.path)
  })
  const originalEdit = clearRevoked.schedule.edit
  clearRevoked.schedule.edit = async (...args) => {
    revokeOnDelete = true
    return originalEdit(...args)
  }
  const cleared = await attemptCall(clearWorld, 'receive', {
    attemptId: 'A01', resultPath: clearArtifact.path
  })
  assert.equal(cleared.ok, true, cleared.text ?? cleared.reason)
  assert.equal(cleared.reminder.state, 'cancel-unrecorded')
  assert.equal(cleared.reminder.scheduleId, clearReminderId)
  assert.match(cleared.text, /没能从记录里去掉它的编号/)
  const clearedAttempt = await attemptByIdOf(clearWorld, 'A01')
  assert.equal(clearedAttempt.status, 'received')
  assert.equal(clearedAttempt.reminder.scheduleId, clearReminderId)
  assert.equal(clearRevoked.activeIds().includes(clearReminderId), false)
})

// The metrics side groups model calls by the delivery attempt number they belong to. Two children may
// use the same frame attempt id, and an attempt may answer with more than one call: the grouping stays
// by the trusted run, and a delivery registration that cannot be attributed is a capture gap.
test('delivery attempts group their model calls by the trusted run, not by a frame number', async (t) => {
  const dshHome = await tempDir(t)
  const collector = createMetricsCollector({ dshHome })
  t.after(() => collector.dispose())
  const seam = async ({ attemptId }) => ({
    state: 'started',
    run: runOfAttempt(attemptId, { observedAt: NOW })
  })
  const world = await pilotWorld(t, { seam, metrics: () => collector.observer })
  const part = (await firstSliceOf(world)).parts[0].id
  await registerCall(world, { taskId: 'T01', requestId: 'r1', part })
  await attemptCall(world, 'started', { attemptId: 'A01' })
  await registerCall(world, { taskId: 'T02', requestId: 'r2', part })
  await attemptCall(world, 'started', { attemptId: 'A02' })

  const observer = collector.observer
  observer.onSubagentStart({ id: 'child-a', parentSessionId: 'lead-1', runId: 'run-a', local: true })
  observer.onSubagentStart({ id: 'child-b', parentSessionId: 'lead-1', runId: 'run-b', local: true })
  const settlement = (seq, turn) => observer.onSessionEvent({ id: 'child-a' }, {
    type: 'assistant/message',
    seq,
    data: {
      turn,
      step: 1,
      interrupted: false,
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      message: { source: { provider: 'deepseek', model: 'deepseek-v4.1' } }
    }
  })
  observer.onSessionEvent({ id: 'child-b' }, {
    type: 'assistant/message',
    seq: 31,
    data: {
      turn: 1,
      step: 1,
      interrupted: false,
      usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
      message: { source: { provider: 'deepseek', model: 'deepseek-v4.1' } }
    }
  })
  settlement(21, 1)
  settlement(22, 2)

  // Both children open their first call with the same frame id before either ends: two attempts, one
  // call each so far. Then each ends, the first attempt answers a second call, and the second attempt
  // repeats its end frame. That must stay two groups with three calls in total.
  observer.onAssistantStream({
    agent: { id: 'child-a' }, frame: { type: 'start', attemptId: 'call-shared', turn: 1, step: 1 }
  })
  observer.onAssistantStream({
    agent: { id: 'child-b' }, frame: { type: 'start', attemptId: 'call-shared', turn: 1, step: 1 }
  })
  observer.onAssistantStream({
    agent: { id: 'child-a' },
    frame: { type: 'end', attemptId: 'call-shared', outcome: { kind: 'committed', seq: 21, eventType: 'assistant/message' } }
  })
  observer.onAssistantStream({
    agent: { id: 'child-b' },
    frame: { type: 'end', attemptId: 'call-shared', outcome: { kind: 'committed', seq: 31, eventType: 'assistant/message' } }
  })
  observer.onAssistantStream({
    agent: { id: 'child-a' }, frame: { type: 'start', attemptId: 'call-second', turn: 2, step: 1 }
  })
  observer.onAssistantStream({
    agent: { id: 'child-a' },
    frame: { type: 'end', attemptId: 'call-second', outcome: { kind: 'committed', seq: 22, eventType: 'assistant/message' } }
  })
  // A replayed end frame of the second attempt must not count a second time.
  observer.onAssistantStream({
    agent: { id: 'child-b' },
    frame: { type: 'end', attemptId: 'call-shared', outcome: { kind: 'committed', seq: 31, eventType: 'assistant/message' } }
  })
  await collector.flush()

  const module = await readModule(world.moduleDir)
  const resolved = await resolvePartitionIdentity({ moduleDir: world.moduleDir, record: module })
  assert.equal(resolved.ok, true)
  const read = await readPartitionFile({
    dshHome, partitionKey: resolved.partitionKey, identity: resolved.identity, budget: createBudget({})
  })
  assert.equal(read.ok, true, read.status)
  const executions = read.doc.events.filter((event) => event.kind === 'execution'
    && event.source === 'built-in' && event.role === 'tasker')
  assert.equal(executions.length, 3)
  const groups = new Map()
  for (const event of executions) {
    assert.equal(typeof event.dispatchKey, 'string')
    groups.set(event.dispatchKey, (groups.get(event.dispatchKey) ?? 0) + 1)
  }
  assert.equal(groups.size, 2)
  assert.deepEqual([...groups.values()].sort((left, right) => left - right), [1, 2])

  // A repeated start of an attempt that is still running binds the same trusted run again and leaves
  // no missing-evidence mark: only an unattributable delivery registration does.
  const repeatedStart = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(repeatedStart.changed, false)
  await collector.flush()
  const clean = await readPartitionFile({
    dshHome, partitionKey: resolved.partitionKey, identity: resolved.identity, budget: createBudget({})
  })
  assert.equal(clean.ok, true, clean.status)
  assert.deepEqual(clean.doc.gapCaptures ?? [], [])

  // A delivery registration the published record cannot attribute never falls back to the text slot;
  // its missing calls are recorded as the existing capture gap, so the statistics read as partial.
  const slice = module.slices.find((item) => item.id === SLICE)
  const captureId = slice.metricsCapture.id
  observer.registerRoleDispatch({
    moduleDir: world.moduleDir,
    module,
    sliceId: SLICE,
    role: 'tasker',
    stage: 'implementation',
    taskBookPath: join(world.root, 'task.md'),
    sha12: '0123456789ab',
    deliveryAttemptId: 'A01',
    deliveryRun: {
      parentSessionId: 'lead-1', childId: 'child-other', runId: 'run-other', messageId: 'msg-other', observedAt: NOW
    }
  })
  observer.recordLeadWork({
    moduleDir: world.moduleDir, module, sliceId: SLICE, work: 'lead', stage: 'implementation',
    startedAt: NOW, endedAt: NOW, durationMs: 1
  })
  await collector.flush()
  const afterGap = await readPartitionFile({
    dshHome, partitionKey: resolved.partitionKey, identity: resolved.identity, budget: createBudget({})
  })
  assert.equal(afterGap.ok, true, afterGap.status)
  assert.deepEqual(afterGap.doc.gapCaptures ?? [], [captureId])
})

// Guard: a re-planned module must not hand a new dispatch the number an older plan already issued.
// A cancelled or started request of the old plan that arrives afterwards only names a number, so the
// numbers themselves have to stay apart; the new number is conservative (the module revision only ever
// grows) and the archive is not needed to generate it.
test('重开后同片发号不复用旧计划，迟到的旧号 cancel 不能关掉新尝试', async (t) => {
  const clock = { at: '2026-02-03T04:05:06.000Z' }
  const fake = fakeSchedule()
  const seam = async ({ attemptId }) => ({
    state: 'started',
    run: runOfAttempt(attemptId, { observedAt: NOW, planGeneration: 2 })
  })
  const world = await pilotWorld(t, { seam, schedule: fake.schedule, clock: () => clock.at })
  const first = await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(first.attemptId, 'A01')
  await attemptCall(world, 'cancel', { attemptId: 'A01' })
  const second = await registerCall(world, { taskId: 'T02', requestId: 'r2' })
  const third = await registerCall(world, { taskId: 'T03', requestId: 'r3' })
  assert.deepEqual([second.attemptId, third.attemptId], ['A02', 'A03'])

  const replanned = await world.tool.execute({
    action: 'replan', moduleDir: world.moduleDir, userQuote: '方向变了，重新安排'
  }, EXEC)
  assert.equal(replanned.ok, true, replanned.text ?? replanned.reason)
  const generation2 = await readModule(world.moduleDir)
  assert.equal(generation2.planGeneration, 2)
  // The allocator must not depend on the archive: the upper bound is the module revision, which only
  // ever moves forward because every issued number was written to the module first.
  await rm(join(world.moduleDir, '.archive'), { recursive: true, force: true })
  const restarted = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, paths: ['src/'], userQuote: '重新开始这一片'
  }, EXEC)
  assert.equal(restarted.ok, true, restarted.text ?? restarted.reason)
  const fresh = await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  assert.equal(fresh.ok, true, fresh.text ?? fresh.reason)
  const issued = Number(fresh.attemptId.slice(1))
  assert.equal(Number.isInteger(issued), true)
  assert.equal(issued > 3, true, `新计划发出的号 ${fresh.attemptId} 不应与旧计划 A01–A03 相撞`)

  // The cancelled old A01 must not land on the new attempt: the number does not exist in this plan.
  const lateCancel = await refusalOf(() => attemptCall(world, 'cancel', { attemptId: 'A01', taskId: 'T01' }))
  assert.match(lateCancel, /查不到这次尝试 A01|修复前|重叠|歧义/)
  const lateStarted = await refusalOf(() => attemptCall(world, 'started', { attemptId: 'A03' }))
  assert.match(lateStarted, /查不到这次尝试 A03/)
  const kept = await attemptByIdOf(world, fresh.attemptId)
  assert.equal(kept.status, 'reserved')
  assert.deepEqual(kept.budget, { reserved: true, spent: false })
  const keptSlice = await firstSliceOf(world)
  const keptTask = keptSlice.deliveryV2.tasks.find((task) => task.taskId === 'T01')
  assert.equal(keptTask.currentAttemptId, fresh.attemptId)

  // The correct new request still settles: the trusted start spends that very number and arranges its
  // own reminder, and the next registration gets a further unused number.
  const started = await attemptCall(world, 'started', { attemptId: fresh.attemptId })
  assert.equal(started.ok, true, started.text ?? started.reason)
  const spent = await attemptByIdOf(world, fresh.attemptId)
  assert.deepEqual(spent.budget, { reserved: false, spent: true })
  assert.equal(typeof spent.reminder?.scheduleId, 'string')
  // A late old request arriving after the new attempt really started still only names the old number:
  // the new attempt's state, spend, task pointer and reminder stay exactly where they are.
  const reminderBefore = spent.reminder.scheduleId
  const lateAgain = await refusalOf(() => attemptCall(world, 'cancel', { attemptId: 'A01' }))
  assert.match(lateAgain, /查不到这次尝试 A01/)
  const keptAfterLate = await attemptByIdOf(world, fresh.attemptId)
  assert.equal(keptAfterLate.status, 'running')
  assert.deepEqual(keptAfterLate.budget, { reserved: false, spent: true })
  assert.equal(keptAfterLate.reminder.scheduleId, reminderBefore)
  assert.equal((await firstSliceOf(world)).deliveryV2.tasks
    .find((task) => task.taskId === 'T01').currentAttemptId, fresh.attemptId)
  assert.equal(fake.activeIds().includes(reminderBefore), true)
  const nextOne = await registerCall(world, { taskId: 'T02', requestId: 'r2' })
  assert.equal(nextOne.ok, true, nextOne.text ?? nextOne.reason)
  assert.equal(Number(nextOne.attemptId.slice(1)) > issued, true)
})

// Guard: a number issued by a version before the allocator could prove uniqueness may be the same
// number an older generation used. A side-effect request that names only that number cannot prove
// which generation it means, so it stops instead of closing the live attempt; read-only views and
// reconcile still work on the record.
test('修复前重开的同号记录，裸号 cancel 不能关掉当前尝试', async (t) => {
  const world = await pilotWorld(t)
  // The old plan really issued A01-A03, so its highest number is above the one the pre-fix restart
  // left behind in the new plan (A01). The new allocator has to stay above both.
  await registerCall(world, { taskId: 'T01', requestId: 'old-r1' })
  await attemptCall(world, 'cancel', { attemptId: 'A01' })
  await registerCall(world, { taskId: 'T02', requestId: 'old-r2' })
  const lastOld = await registerCall(world, { taskId: 'T03', requestId: 'old-r3' })
  assert.equal(lastOld.attemptId, 'A03')
  const replanned = await world.tool.execute({
    action: 'replan', moduleDir: world.moduleDir, userQuote: '方向变了'
  }, EXEC)
  assert.equal(replanned.ok, true, replanned.text ?? replanned.reason)
  const restarted = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: SLICE, paths: ['src/'], userQuote: '重新开始这一片'
  }, EXEC)
  assert.equal(restarted.ok, true, restarted.text ?? restarted.reason)

  // A record written by the previous version restarted this Slice at A01 and carries no allocator mark.
  const module = await readModule(world.moduleDir)
  const slice = module.slices.find((item) => item.id === SLICE)
  slice.deliveryV2.tasks.push({ taskId: 'T01', status: 'active', currentAttemptId: 'A01', attemptCount: 1 })
  slice.deliveryV2.attempts.push({
    attemptId: 'A01',
    taskId: 'T01',
    requestId: 'legacy-r1',
    role: 'tasker',
    stage: 'implementation',
    sliceId: SLICE,
    planGeneration: 2,
    status: 'running',
    startState: 'unknown',
    artifactPath: attemptArtifactPathOf({ moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 2, attemptId: 'A01' }),
    budget: { reserved: true, spent: false }
  })
  await writeJson(join(world.moduleDir, 'module.json'), module)

  const refusal = await refusalOf(() => attemptCall(world, 'cancel', { attemptId: 'A01' }))
  assert.match(refusal, /修复前|重叠|歧义|证明不了/)
  const after = await readModule(world.moduleDir)
  const keptSlice = after.slices.find((item) => item.id === SLICE)
  const keptAttempt = keptSlice.deliveryV2.attempts.find((item) => item.attemptId === 'A01')
  assert.equal(keptAttempt.status, 'running')
  assert.deepEqual(keptAttempt.budget, { reserved: true, spent: false })
  const keptTask = keptSlice.deliveryV2.tasks.find((task) => task.taskId === 'T01')
  assert.equal(keptTask.currentAttemptId, 'A01')
  // A new safe registration still works and stays above the old plan's highest number, not merely above
  // the pre-fix leftover; the new number then cancels normally because its allocator marked it unique.
  const nextOne = await registerCall(world, { taskId: 'T02', requestId: 'r2' })
  assert.equal(nextOne.ok, true, nextOne.text ?? nextOne.reason)
  assert.equal(Number(nextOne.attemptId.slice(1)) > 3, true, nextOne.attemptId)
  const cancelled = await attemptCall(world, 'cancel', { attemptId: nextOne.attemptId })
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  // A pre-fix record of this same restarted plan that is still waiting to start is no safer: a bare
  // "started" answer that proves no run must not downgrade it to "possibly started" either, because that
  // would take away the one start permit the record still has.
  const reservedModule = await readModule(world.moduleDir)
  const reservedSlice = reservedModule.slices.find((item) => item.id === SLICE)
  reservedSlice.deliveryV2.tasks.push({ taskId: 'T03', status: 'active', currentAttemptId: 'A02', attemptCount: 1 })
  reservedSlice.deliveryV2.attempts.push({
    attemptId: 'A02',
    taskId: 'T03',
    requestId: 'legacy-r3',
    role: 'tasker',
    stage: 'implementation',
    sliceId: SLICE,
    planGeneration: 2,
    status: 'reserved',
    startState: 'unknown',
    artifactPath: attemptArtifactPathOf({ moduleDir: world.moduleDir, sliceId: SLICE, planGeneration: 2, attemptId: 'A02' }),
    budget: { reserved: true, spent: false }
  })
  await writeJson(join(world.moduleDir, 'module.json'), reservedModule)
  const startedLegacy = await attemptCall(world, 'started', { attemptId: 'A02' })
  assert.equal(startedLegacy.changed, false)
  const keptReserved = await attemptByIdOf(world, 'A02')
  assert.equal(keptReserved.status, 'reserved')
  assert.deepEqual(keptReserved.budget, { reserved: true, spent: false })
  // A read-only view and the reconcile repair are not a side effect on the old number.
  assert.equal((await attemptCall(world, 'reconcile')).ok, true)
  const view = await attemptCall(world, 'reconcile', { attemptId: 'A01' })
  assert.equal(view.ok, true, view.text ?? view.reason)
  assert.equal(view.view.attempt.attemptId, 'A01')
})

// Guard: a cancelled attempt is not proof that its writable processes exited. A trusted observation
// that still reports residual writable background keeps the write area closed; only after every process
// is proven exited, non-reactivatable and covered by the host may the re-dispatch register.
test('旧写者已取消但没有可信退出证明时，重派不接管原写区', async (t) => {
  let phase = 'residual'
  let world
  const writerEvidence = async (request) => {
    const target = request.target
    const blocker = (request.writers ?? []).find((item) => item.kind === 'attempt')
    return fixtureObservationOf(request, {
      target: {
        kind: 'attempt',
        attemptId: target.attemptId,
        requestId: target.requestId,
        sliceId: target.sliceId,
        planGeneration: target.planGeneration,
        taskId: target.taskId,
        baselineDigest: target.baselineDigest,
        policyId: target.policyId,
        session: target.session,
        executionId: 'exec-target',
        execution: fixtureNormalExecutionOf(world.repo)
      },
      others: blocker === undefined ? [] : [fixtureReleaseObservationOf(blocker, phase === 'residual'
        ? {
          state: 'exited',
          canReactivate: true,
          allWritableProcessesExited: false,
          processes: [{ id: 'proc-a01-build', kind: 'build', status: 'running' }],
          raw: 'isolated fixture: background build still running'
        }
        : {
          state: 'exited',
          canReactivate: false,
          allWritableProcessesExited: true
        })]
    })
  }
  world = await pilotWorld(t, { writerEvidence })
  const first = await registerCall(world)
  assert.equal(first.ok, true, first.text ?? first.reason)
  const cancelled = await attemptCall(world, 'cancel', { attemptId: first.attemptId })
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  const before = await readModule(world.moduleDir)
  await assert.rejects(
    () => registerCall(world, { taskId: 'T01', requestId: 'r2' }),
    /写区|宿主|可信|退出|进程|激活/
  )
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  assert.equal(after.slices[0].deliveryV2.attempts.length, 1)
  phase = 'exited'
  const takeover = await registerCall(world, { taskId: 'T01', requestId: 'r2' })
  assert.equal(takeover.ok, true, takeover.text ?? takeover.reason)
  const taken = await readModule(world.moduleDir)
  assert.equal(taken.slices[0].deliveryV2.attempts.length, 2)
  assert.ok(taken.revision > before.revision)
})
