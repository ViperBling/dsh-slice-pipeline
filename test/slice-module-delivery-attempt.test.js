/**
 * The accounting and gating guards of one delivery attempt, frozen as regressions.
 *
 * Every case here is the counter-example its guard exists for: an allowance that ignored the setting a
 * user changed, a receipt that invented the start the host never proved, a receipt taken for an attempt
 * the host proved never started, a reservation no later proof could release, a dispatch filed under
 * another session, a delivery registered without the user's authorization, a dispatch or receipt that
 * ignored a missing dependency, a task book whose fingerprint did not match its bytes, and a late
 * receipt with other bytes that read as if it had replaced the taken result. Removing any of those
 * guards makes its case fail.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import { startBindingOf } from '../lib/slice-module/delivery-binding.js'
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

/**
 * The tool a Lead calls, built with the isolated delivery-protocol seam turned on.
 * @param options - `{ budget, seam }`; `budget` replaces the configured allowance, `seam` is the host
 *   answer about whether an attempt really started
 * @returns the canonical tool
 */
function makeTool({ budget = DEFAULT_BUDGET, seam = null } = {}) {
  const board = fakeAgentTeams()
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...FULL_CONFIG, budget: { ...budget } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    getSchedule: () => undefined,
    now: () => NOW,
    deliveryPilot: true,
    ...(typeof seam === 'function' ? { deliveryAttemptStart: seam } : {})
  }).definition)
}

/**
 * A repository with a committed source tree and a module started direct into implementation under the
 * delivery protocol, so its Slice carries a frozen policy and no attempt yet.
 * @param t - node:test context
 * @param options - `{ budget, seam }` passed to `makeTool`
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

/** The SHA-256 prefix a `register` call has to name for one file. */
async function sha12Of(filePath) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex').slice(0, 12)
}

/** A task book on disk and the fingerprint its bytes really have. */
async function taskBookOf(world, name = 'task.md') {
  const path = join(world.root, name)
  await writeFile(path, '# 任务书\n\n把这件事做完\n', 'utf8')
  return { path, sha12: await sha12Of(path) }
}

/** One result file with the given body, and its path. */
async function resultFileOf(world, name, body) {
  const path = join(world.root, name)
  await writeFile(path, body, 'utf8')
  return path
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

// Guard: taking a receipt must not turn the receipt time into a start time. If the code filled
// `startedAt` from the receipt, a start nobody can prove would read as a proven one.
test('a receipt never invents the start time the host could not prove', async (t) => {
  let answer = 'unknown'
  const world = await pilotWorld(t, { seam: async () => answer })
  await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  const file = await resultFileOf(world, 'result-1.json', '{"done":true}\n')
  const received = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: file })
  assert.equal(received.ok, true, received.text ?? received.reason)
  assert.match(String(received.text), /宿主没有给出这次启动的凭据/)
  const attempt = await firstAttemptOf(world)
  assert.equal(attempt.status, 'received')
  assert.equal(attempt.startedAt, null)
  assert.equal(attempt.startState, 'unknown')
  assert.equal(attempt.budget.spent, true)

  // A trusted start is recorded, but it still carries no time: the seam names the state, not the
  // moment, so the receipt time must not become one.
  await registerCall(world, { taskId: 'T02', requestId: 'r2' })
  answer = 'started'
  const bound = await attemptCall(world, 'receive', {
    attemptId: 'A02', resultPath: await resultFileOf(world, 'result-2.json', '{"done":true}\n')
  })
  assert.equal(bound.ok, true, bound.text ?? bound.reason)
  const slice = await firstSliceOf(world)
  const second = slice.deliveryV2.attempts[1]
  assert.equal(second.startState, 'started')
  assert.equal(second.startedAt, null)
})

// Guard: the host's "this attempt never started" is a refusal. If receive ignored the start answer,
// a result written by some other run would be booked as this attempt's delivery.
test('a receipt for an attempt the host proved never started is refused', async (t) => {
  const world = await pilotWorld(t, { seam: async () => 'not-started' })
  await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  const file = await resultFileOf(world, 'result-1.json', '{"done":true}\n')
  await assert.rejects(
    () => attemptCall(world, 'receive', { attemptId: 'A01', resultPath: file }),
    /宿主证明这次尝试没有启动/
  )
  const attempt = await firstAttemptOf(world)
  assert.equal(attempt.status, 'reserved')
  assert.equal(attempt.result, null)
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })
  assert.equal(attempt.startedAt, null)
})

// Guard: a reservation kept because the start could not be read has to be releaseable later. If a
// second cancel only returned, the reservation would hold the allowance forever.
test('a closed attempt releases its reservation once the host proves it never started', async (t) => {
  let answer = 'unknown'
  const world = await pilotWorld(t, { seam: async () => answer })
  await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  const closed = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(closed.ok, true, closed.text ?? closed.reason)
  let attempt = await firstAttemptOf(world)
  assert.equal(attempt.status, 'cancelled')
  assert.deepEqual(attempt.budget, { reserved: true, spent: false })

  answer = 'not-started'
  const released = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(released.ok, true, released.text ?? released.reason)
  assert.equal(released.changed, true)
  assert.match(String(released.text), /预占已释放/)
  attempt = await firstAttemptOf(world)
  assert.deepEqual(attempt.budget, { reserved: false, spent: false })
  assert.equal(attempt.endReason, 'not-started')
  assert.match(String(attempt.releasedAt), /\d{4}-\d{2}-\d{2}T/)
})

// Guard: refunding only ever goes from a reservation to nothing. If a later "never started" answer
// could refund a dispatch already recorded as spent, a delivered dispatch could be re-dispatched.
test('a dispatch already spent is never refunded by a later answer', async (t) => {
  let answer = 'started'
  const world = await pilotWorld(t, { seam: async () => answer })
  await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  const started = await attemptCall(world, 'started', { attemptId: 'A01' })
  assert.equal(started.ok, true, started.text ?? started.reason)
  answer = 'not-started'
  const cancelled = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(cancelled.ok, true, cancelled.text ?? cancelled.reason)
  let attempt = await firstAttemptOf(world)
  assert.deepEqual(attempt.budget, { reserved: false, spent: true })

  const again = await attemptCall(world, 'cancel', { attemptId: 'A01' })
  assert.equal(again.ok, true, again.text ?? again.reason)
  assert.equal(again.changed, false)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.budget.spent, true)
  assert.equal(attempt.releasedAt, undefined)

  // The same later answer can also settle a closed reservation the other way: a provable start is
  // recorded as spend instead of being released.
  await registerCall(world, { taskId: 'T02', requestId: 'r2' })
  answer = 'unknown'
  await attemptCall(world, 'cancel', { attemptId: 'A02' })
  let second = (await firstSliceOf(world)).deliveryV2.attempts[1]
  assert.deepEqual(second.budget, { reserved: true, spent: false })
  answer = 'started'
  await attemptCall(world, 'cancel', { attemptId: 'A02' })
  second = (await firstSliceOf(world)).deliveryV2.attempts[1]
  assert.equal(second.status, 'cancelled')
  assert.equal(second.startState, 'started')
  assert.deepEqual(second.budget, { reserved: false, spent: true })
  assert.equal(second.endReason, 'started')
})

// Guard: the registered session is the one calling. If the parameter won, a caller could file another
// conversation's dispatch as its own attempt and the start binding would look for the wrong parent.
test('a dispatch cannot be filed under another session', async (t) => {
  const world = await pilotWorld(t)
  await assert.rejects(
    () => registerCall(world, { taskId: 'T01', requestId: 'r1', session: 'other-lead' }),
    /登记的会话必须是调用这次动作的会话/
  )
  const slice = await firstSliceOf(world)
  assert.deepEqual(slice.deliveryV2.attempts, [])
})

// Guard: a delivery the user never authorized is not accounted. If register only checked the record
// shape, dispatches would be counted against a policy nobody agreed to.
test('a delivery without the user authorization registers nothing', async (t) => {
  const world = await pilotWorld(t)
  const stored = await readModule(world.moduleDir)
  stored.slices[0].deliveryV2.policy.authorization.quote = ''
  await writeJson(join(world.moduleDir, 'module.json'), stored)
  await assert.rejects(() => registerCall(world, { taskId: 'T01', requestId: 'r1' }), /用户授权/)
  const slice = await firstSliceOf(world)
  assert.deepEqual(slice.deliveryV2.attempts, [])
})

// Guard: work that depends on a missing delivery waits, while the two operations that settle a stuck
// attempt stay available. Gating everything would leave a blocked Slice with no way to close or
// rebuild its attempts.
test('a missing dependency blocks a dispatch and a receipt but never a cancel', async (t) => {
  const world = await outlineWorld(t)
  const file = await resultFileOf(world, 'result-1.json', '{"done":true}\n')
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
  assert.match(received, /依赖/)

  // A stuck Slice has to be settleable, so closing an attempt is never gated by the dependency; the
  // call may fail for its own reason (this Slice never started the protocol), not for the dependency.
  const cancelled = await refusalOf(() => world.tool.execute({
    action: 'delivery-attempt', moduleDir: world.moduleDir, sliceId: DEPENDENT, op: 'cancel', attemptId: 'A01'
  }, EXEC))
  assert.doesNotMatch(cancelled, /依赖/)
  assert.match(cancelled, /没有交付协议记录/)
})

// Guard: a register that names a task book must prove the fingerprint against the real bytes. If it
// did not, every later start binding would answer "unknown" and the protocol would die silently.
test('a task book fingerprint that does not match the file registers nothing', async (t) => {
  const world = await pilotWorld(t)
  const book = await taskBookOf(world)
  await assert.rejects(
    () => registerCall(world, {
      taskId: 'T01', requestId: 'r1', taskBookPath: book.path, taskBookSha12: '000000000000'
    }),
    /任务书指纹对不上/
  )
  await assert.rejects(
    () => registerCall(world, {
      taskId: 'T01', requestId: 'r2', taskBookPath: join(world.root, 'missing-book.md'), taskBookSha12: book.sha12
    }),
    /读不到这次派发的任务书/
  )
  const slice = await firstSliceOf(world)
  assert.deepEqual(slice.deliveryV2.attempts, [])

  // The matching pair is still accepted: the guard refuses a wrong fingerprint, not every fingerprint.
  const accepted = await registerCall(world, {
    taskId: 'T01', requestId: 'r3', taskBookPath: book.path, taskBookSha12: book.sha12
  })
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)
  const attempt = await firstAttemptOf(world)
  assert.equal(attempt.taskBookSha12, book.sha12)
})

// Guard: a late receipt with other bytes is a second history entry, never a replacement. If it were
// appended unmarked, the answer would read as if the result that was really taken had been swapped.
test('a late receipt with other bytes is recorded as another history entry only', async (t) => {
  let answer = 'started'
  const world = await pilotWorld(t, { seam: async () => answer })
  await registerCall(world, { taskId: 'T01', requestId: 'r1' })
  await attemptCall(world, 'started', { attemptId: 'A01' })
  answer = 'unknown'
  await attemptCall(world, 'cancel', { attemptId: 'A01' })
  const first = await resultFileOf(world, 'late-1.json', '{"n":1}\n')
  const second = await resultFileOf(world, 'late-2.json', '{"n":2}\n')
  const taken = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: first })
  assert.equal(taken.ok, true, taken.text ?? taken.reason)
  let attempt = await firstAttemptOf(world)
  assert.equal(attempt.lateReceipts.length, 1)
  assert.equal(attempt.lateReceipts[0].supersedesDifferent, undefined)

  const again = await attemptCall(world, 'receive', { attemptId: 'A01', resultPath: second })
  assert.equal(again.ok, true, again.text ?? again.reason)
  assert.equal(again.changed, true)
  assert.match(String(again.text), /另一份字节/)
  assert.doesNotMatch(String(again.text), /只记一条迟到历史/)
  attempt = await firstAttemptOf(world)
  assert.equal(attempt.lateReceipts.length, 2)
  assert.equal(attempt.lateReceipts[1].supersedesDifferent, true)
  assert.equal(attempt.result, null)
  assert.equal(attempt.status, 'cancelled')
})

// Guard: the binding is the one place a start is credited to an attempt. If it guessed, a start that
// merely looks alike, another session's dispatch, or two equally plausible attempts would be booked
// as a real start, and the reservation would turn into spend on fiction.
test('a start binds only to the one attempt its claimed task book and parent session name', () => {
  const book = { taskBookPath: '/tmp/task.md', taskBookSha12: 'abcdef123456' }
  const attempt = (overrides = {}) => ({
    attemptId: 'A01', status: 'reserved', session: 'lead-1', ...book, ...overrides
  })
  const pending = { childId: 'child-1', parentSessionId: 'lead-1' }
  const claim = { childId: 'child-1', ...book }

  const unique = startBindingOf({ attempts: [attempt()], pending, claim })
  assert.equal(unique.attemptId, 'A01')

  const wrongParent = startBindingOf({ attempts: [attempt()], pending: { ...pending, parentSessionId: 'lead-2' }, claim })
  assert.equal(wrongParent.attemptId, null)
  assert.notEqual(wrongParent.reason, '')

  const ambiguous = startBindingOf({ attempts: [attempt(), attempt({ attemptId: 'A02' })], pending, claim })
  assert.equal(ambiguous.attemptId, null)

  const otherChild = startBindingOf({ attempts: [attempt()], pending, claim: { ...claim, childId: 'child-2' } })
  assert.equal(otherChild.attemptId, null)

  // A re-dispatch marks the old number closed and only the new one is in flight. Refusing every
  // multi-match would make each start after a re-dispatch undecidable, so the in-flight one wins.
  const reDispatched = startBindingOf({
    attempts: [attempt({ attemptId: 'A01', status: 'replaced' }), attempt({ attemptId: 'A02' })],
    pending,
    claim
  })
  assert.equal(reDispatched.attemptId, 'A02')
})
