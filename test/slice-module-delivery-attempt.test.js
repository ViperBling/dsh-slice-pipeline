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
import { attemptStartStateOf, startBindingOf, startProofOf } from '../lib/slice-module/delivery-binding.js'
import { createDeliveryStartSeam } from '../lib/slice-module/delivery-witness.js'
import { applyAttempt, attemptArtifactPathOf, attemptBudgetOf, attemptViewOf } from '../lib/slice-module/delivery-attempt.js'
import { pathKey } from '../lib/slice-module/fs-utils.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, tempDir, writeFileIn, writeJson
} from './helpers/slice-module.js'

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

/**
 * The tool a Lead calls, built with the isolated delivery-protocol seam turned on.
 * @param options - `{ budget, seam, subagents, authorize, publisher }`; `budget` replaces the configured
 *   allowance, `seam` is the host answer about a real start, `subagents` is the host session service
 *   (null hides it), `authorize` is the host authorization judgement (a custom one replaces the
 *   default), and `publisher` is the host publish-record double (no publisher means no publish seam)
 * @returns the canonical tool
 */
function makeTool({ budget = DEFAULT_BUDGET, seam = null, subagents = undefined, authorize = null, publisher = null } = {}) {
  const board = fakeAgentTeams()
  const service = subagents === undefined ? fakeSubagents() : subagents
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...FULL_CONFIG, budget: { ...budget } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSchedule: () => undefined,
    getSubagents: () => service ?? undefined,
    now: () => NOW,
    deliveryPilot: true,
    deliveryAuthorization: typeof authorize === 'function' ? authorize : fakeAuthorization(),
    ...(typeof seam === 'function' ? { deliveryAttemptStart: seam } : {}),
    ...(publisher === null ? {} : { deliveryArtifactProvenance: (facts) => publisher.provenance(facts) })
  }).definition)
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
  const created = await tool.execute(initParams(moduleDir, repo, { workflow: 'A1' }), EXEC)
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
  return { state: 'started', run: { ...RUN, ...overrides } }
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

  // Attempt numbers repeat in every Slice as well: a dispatch of S01 cannot start S02's A01.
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
