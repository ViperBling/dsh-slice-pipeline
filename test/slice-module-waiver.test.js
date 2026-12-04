/**
 * The waiver path, the JSON receipt contract and the artifact-name aliases, driven through the real
 * `slice_module` tool.
 *
 * Every test builds a real git repository, initialises a module in a temporary directory and then
 * calls the actions in the order a Lead would call them, so what is asserted here is what a Lead
 * sees: the returned object and text, the state file and the files on disk. The unit-level rules of
 * the receipt itself live in slice-module-receipt.test.js; this file is about the actions.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathKey } from '../lib/slice-module/fs-utils.js'
import { MODULE_FILE, readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { withCleanGitEnv } from './helpers/git-env.js'
import {
  commitAll,
  fakeAgentTeams,
  fakeTools,
  initParams,
  initRepo,
  reviewResult,
  tempDir,
  writeDelivery,
  writeFileIn,
  writeJson,
  writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Settings an action reads. Both external channels are off, so the built-in children are dispatched. */
const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: {
    high: { route: '', effort: 'max' },
    standard: { route: '', effort: '' },
    light: { route: '', effort: 'medium' }
  },
  snapshotWarnMB: 500
}

/** The design a Designer would hand in: every field the design validator requires. */
const DESIGN = {
  focus: 'plugin-dev',
  focusReason: '只改插件自己',
  risk: 'medium',
  split: { needed: false, parts: [] },
  scope: ['src/'],
  risks: ['检查之后工作区又变了怎么办？'],
  verification: { commands: [], manual: [] },
  questions: []
}

/** Canonical tool wired to the fake services. */
function makeTool({ teams, tools, config = CONFIG } = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

/** A stage outline of `count` slices that do not wait for each other. */
function outlineOf(count) {
  const titles = ['状态文件', '流程动作', '审查记录']
  return Array.from({ length: count }, (_, index) => ({
    id: `S0${index + 1}`,
    title: titles[index] ?? `补充${index + 1}`,
    delivers: `第 ${index + 1} 片要交付的东西`,
    acceptance: ['走完一遍流程'],
    dependsOn: [],
    size: 'medium',
    focus: 'plugin-dev'
  }))
}

/**
 * A whole world: a user git repository with one committed file, plus an initialised module with an
 * approved outline in a temporary directory outside that repository.
 * @param t - node:test context
 * @param options - `{ slices }` how many independent slices the outline holds
 * @returns `{ root, repo, moduleDir, teams, tool }`
 */
async function setupWorld(t, { slices = 3 } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/shared.js', 'export const value = 1\n')
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tool = makeTool({ teams: board.teams, tools: fakeTools() })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, `${JSON.stringify({ slices: outlineOf(slices) }, null, 2)}\n`, 'utf8')
  const ingested = await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const approved = await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  assert.equal(approved.ok, true, approved.text ?? approved.reason)
  return { root, repo, moduleDir, teams: board.teams, tool }
}

/** Path of the delivery file the task book names for one slice. */
function resultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Any second delivery file in the same results folder, for the alias-conflict cases. */
function secondResultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl-again.json`)
}

/** The twelve-hex fingerprint the receipt contract asks for. */
async function sha12Of(filePath) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex').slice(0, 12)
}

/** The stored record of one slice. */
async function sliceOf(moduleDir, sliceId) {
  const module = await readModule(moduleDir)
  const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => item?.id === sliceId)
  assert.ok(slice !== undefined, `模块里应当有 ${sliceId}`)
  return slice
}

/** Claim a task the way the child agent does; a task that is already taken is left alone. */
async function claimTask(teams, taskId) {
  if (typeof taskId !== 'string' || taskId === '') return
  const task = teams.getTask(EXEC.agent, taskId)
  if (task.status !== 'pending') return
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

/**
 * Write the two design files a Designer (or a waiving Lead) would produce.
 * @param moduleDir - module directory
 * @param sliceId - slice id
 * @param overrides - replacement fields of the design JSON
 * @param options - `{ md }` the design Markdown, when the caller has a template for it
 * @returns the design object that was written
 */
async function writeDesign(moduleDir, sliceId, overrides = {}, { md } = {}) {
  const sliceDir = join(moduleDir, sliceId)
  await mkdir(sliceDir, { recursive: true })
  await writeFile(join(sliceDir, 'design.md'), md ?? `# ${sliceId} 设计稿\n\n按计划做。\n`, 'utf8')
  const design = { ...DESIGN, ...overrides }
  await writeFile(join(sliceDir, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  return design
}

/**
 * Start the design step and write the design files, without taking the design back yet.
 * @param world - the setup world
 * @param sliceId - slice id
 * @param options - `{ design }` overrides of the design body
 * @returns the `slice-start` result
 */
async function startDesign(world, sliceId, { design = {} } = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, design)
  return started
}

/** A Designer receipt that names the design JSON on disk. */
async function designerReceipt(moduleDir, sliceId, extra = {}) {
  const artifactPath = join(moduleDir, sliceId, 'design.json')
  return {
    status: 'ok',
    role: 'designer',
    artifactPath,
    artifactSha12: await sha12Of(artifactPath),
    summary: '设计稿和设计 JSON 都写好了',
    ...extra
  }
}

/** A Tasker receipt that names the delivery file on disk. */
async function taskerReceipt(moduleDir, sliceId, extra = {}) {
  const artifactPath = resultPathOf(moduleDir, sliceId)
  return {
    status: 'ok',
    role: 'tasker',
    artifactPath,
    artifactSha12: await sha12Of(artifactPath),
    summary: '按设计稿改好了，检查命令也跑过',
    ...extra
  }
}

/** Take the design back and confirm it, so the slice can be implemented. */
async function confirmDesign(world, sliceId, { receipt, userQuote = '按设计做' } = {}) {
  const params = { action: 'design-ingest', moduleDir: world.moduleDir, sliceId }
  if (receipt !== undefined) params.receipt = receipt
  const ingested = await world.tool.execute(params, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return { ingested, confirmed }
}

/**
 * Do the Tasker's part of one implementation round: claim the task, change one scoped file, write
 * the delivery file.
 * @param world - the setup world
 * @param sliceId - slice id
 * @param options - `{ value, delivery }` the number written into the source file and delivery fields
 * @returns the delivery file path
 */
async function implement(world, sliceId, { value = 2, delivery = {} } = {}) {
  const slice = await sliceOf(world.moduleDir, sliceId)
  await claimTask(world.teams, slice.board?.tasks?.impl?.id)
  await writeFileIn(world.repo, 'src/shared.js', `export const value = ${value}\n`)
  const resultPath = resultPathOf(world.moduleDir, sliceId)
  await writeDelivery(resultPath, { filesTouched: ['src/shared.js'], ...delivery })
  return resultPath
}

/** Run one check and assert it passed. */
async function runCheck(world, sliceId, params = {}) {
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, ...params
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.passed, true)
  return checked
}

/** Run one review round and assert it passed. */
async function runReview(world, sliceId, params = {}) {
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath, ...params
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return { rendered, ingested }
}

/** The message one refused call came back with. */
async function refusalOf(call) {
  try {
    await call()
  } catch (error) {
    return String(error?.message ?? error)
  }
  return assert.fail('这次调用本该被拒绝，却通过了')
}

test('the Designer, the Tasker and the Reviewer each hand in a receipt to their own action', async (t) => {
  const world = await setupWorld(t)
  const started = await startDesign(world, 'S01')

  // Designer: the receipt names the design JSON and the task book it was written against.
  const designReceipt = await designerReceipt(world.moduleDir, 'S01', {
    taskBookSha12: await sha12Of(started.taskBookPath),
    questions: []
  })
  const ingested = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', receipt: designReceipt
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.handoff.role, 'designer')
  assert.equal(ingested.handoff.schemaVersion, 1)
  assert.equal(ingested.handoff.sha12, designReceipt.artifactSha12)
  assert.equal(pathKey(ingested.handoff.artifactPath), pathKey(designReceipt.artifactPath))

  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.equal(confirmed.handoff.role, 'tasker')
  assert.equal(confirmed.handoff.schemaVersion, 1)

  // Tasker: the receipt names the delivery file and the implementation task book.
  await implement(world, 'S01', { value: 2 })
  const tasker = await taskerReceipt(world.moduleDir, 'S01', {
    taskBookSha12: await sha12Of(confirmed.taskBookPath),
    questions: []
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', receipt: tasker
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.handoff.role, 'tasker')
  assert.equal(checked.handoff.schemaVersion, 1)
  assert.equal(checked.handoff.sha12, await sha12Of(checked.handoff.artifactPath))

  // Reviewer: the receipt names the review result and carries the finding index.
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const reviewer = {
    status: 'ok',
    role: 'reviewer',
    artifactPath: rendered.resultPath,
    artifactSha12: await sha12Of(rendered.resultPath),
    summary: '这一轮没有发现问题',
    findings: [],
    questions: [],
    taskBookSha12: await sha12Of(rendered.taskBookPath)
  }
  // A receipt that arrives as the child's own JSON text is the same receipt.
  const reviewed = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', receipt: JSON.stringify(reviewer)
  }, EXEC)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  assert.equal(reviewed.passed, true)
  assert.equal(reviewed.handoff.role, 'reviewer')
  assert.equal(reviewed.handoff.sha12, reviewer.artifactSha12)
  assert.equal(pathKey(reviewed.handoff.artifactPath), pathKey(rendered.resultPath))
})

test('a broken receipt is refused before any state changes, and the text names what is wrong', async (t) => {
  const world = await setupWorld(t)
  await startDesign(world, 'S01')
  const before = await readModule(world.moduleDir)
  const ingest = (receipt) => () => world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', receipt
  }, EXEC)

  // Prose instead of a JSON object: the five required fields are named so the Lead can forward one line.
  const prose = await refusalOf(ingest('我已经把设计写好了，就放在 design.json 里，一切正常！'))
  assert.match(prose, /不是合法 JSON 对象/)
  for (const field of ['status', 'role', 'artifactPath', 'artifactSha12', 'summary']) {
    assert.ok(prose.includes(field), `拒绝文案里应当点名 ${field}：${prose}`)
  }

  // A JSON object that leaves out most of the contract.
  const missing = await refusalOf(ingest({ role: 'designer' }))
  assert.match(missing, /缺少必填字段/)
  for (const field of ['status', 'artifactPath', 'artifactSha12', 'summary']) {
    assert.ok(missing.includes(field), `拒绝文案里应当点名 ${field}：${missing}`)
  }

  // A fingerprint that does not describe the bytes on disk.
  const wrongSha = await refusalOf(ingest(await designerReceipt(world.moduleDir, 'S01', {
    artifactSha12: '000000000000'
  })))
  assert.match(wrongSha, /内容指纹和回执对不上/)

  // A path outside this slice, and a path that is not a JSON file at all.
  const outside = await refusalOf(ingest(await designerReceipt(world.moduleDir, 'S01', {
    artifactPath: join(world.moduleDir, 'S02', 'design.json'),
    artifactSha12: '000000000000'
  })))
  assert.ok(outside.includes('artifactPath'), outside)
  assert.match(outside, /必须放在/)

  const notJson = await refusalOf(ingest(await designerReceipt(world.moduleDir, 'S01', {
    artifactPath: join(world.moduleDir, 'S01', 'design.md')
  })))
  assert.ok(notJson.includes('artifactPath'), notJson)
  assert.match(notJson, /必须是 \.json 文件/)

  // Nothing above moved the Slice, wrote a design or bumped the revision.
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision)
  const slice = after.slices[0]
  assert.equal(slice.status, 'designing')
  assert.equal(slice.design, null)

  // The same step still works once the receipt is honest.
  const fixed = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    receipt: await designerReceipt(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(fixed.ok, true, fixed.text ?? fixed.reason)
  assert.equal((await sliceOf(world.moduleDir, 'S01')).status, 'designed')
})

test('a blocked receipt stops its step without advancing the state', async (t) => {
  const world = await setupWorld(t)
  const blockedDesign = ['要不要改公共接口？']

  // A Designer that stops for a contract question keeps the Slice in `designing`.
  await startDesign(world, 'S01', { design: { questions: blockedDesign } })
  const designReceipt = await designerReceipt(world.moduleDir, 'S01', {
    status: 'blocked',
    summary: '设计范围要改公共接口，等用户确认',
    questions: blockedDesign
  })
  const blockedIngest = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', receipt: designReceipt
  }, EXEC)
  assert.equal(blockedIngest.ok, false)
  assert.equal(blockedIngest.needsUser, true)
  assert.match(blockedIngest.reason, /报告了阻塞/)
  assert.equal(blockedIngest.handoff, null)
  let slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'designing')
  assert.equal(slice.design, null)

  // A design without open questions goes through, so the round can continue.
  await startDesign(world, 'S01')
  await confirmDesign(world, 'S01', { receipt: await designerReceipt(world.moduleDir, 'S01') })

  // A Tasker that reports a block with no scope or contract request is handed back, not recorded.
  await implement(world, 'S01', {
    value: 2,
    delivery: { report: { done: '改了一半', issues: '这个文件被别的模块占着，我改不动', next: '等那边合进来' } }
  })
  const checksBefore = (await sliceOf(world.moduleDir, 'S01')).checks.length
  const blockedCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01',
    receipt: await taskerReceipt(world.moduleDir, 'S01', { status: 'blocked', summary: '有个文件改不动' })
  }, EXEC)
  assert.equal(blockedCheck.ok, false)
  assert.equal(blockedCheck.needsUser, true)
  assert.equal(blockedCheck.blocked, true)
  assert.match(blockedCheck.reason, /报告了阻塞/)
  assert.ok(blockedCheck.reason.includes('这个文件被别的模块占着'), blockedCheck.reason)
  slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks.length, checksBefore)

  // A check that really passes, then a Reviewer that stops: the round stays open.
  await implement(world, 'S01', { value: 2 })
  await runCheck(world, 'S01', { resultPath: resultPathOf(world.moduleDir, 'S01') })
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({
    checklistSize: rendered.checklistSize,
    unverifiable: ['这块的边界条件我看不出来']
  }))
  const blockedReview = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    receipt: {
      status: 'blocked',
      role: 'reviewer',
      artifactPath: rendered.resultPath,
      artifactSha12: await sha12Of(rendered.resultPath),
      summary: '有一处看不出来，需要用户说明',
      unverifiable: ['这块的边界条件我看不出来']
    }
  }, EXEC)
  assert.equal(blockedReview.ok, false)
  assert.equal(blockedReview.needsUser, true)
  assert.match(blockedReview.reason, /报告了阻塞/)
  slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'reviewing')
  assert.equal(slice.reviews.at(-1).ingestedAt, null)

  // The round is still open, so an honest result from the same round is taken.
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const reviewed = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01',
    receipt: {
      status: 'ok',
      role: 'reviewer',
      artifactPath: rendered.resultPath,
      artifactSha12: await sha12Of(rendered.resultPath),
      summary: '看清楚了，这一轮没有问题'
    }
  }, EXEC)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  assert.equal(reviewed.passed, true)
})

test('a blocked check that names a scope request or a contract question still takes the stop branch', async (t) => {
  const world = await setupWorld(t)
  await startDesign(world, 'S01')
  await confirmDesign(world, 'S01', { receipt: await designerReceipt(world.moduleDir, 'S01') })

  // A scope request is a stop the Lead can act on with scope-add, so it must not become "blocked".
  await implement(world, 'S01', {
    value: 2,
    delivery: {
      scopeRequests: [{ paths: ['other/wanted.txt'], reason: '想改这个文件' }],
      report: { done: '改到一半', issues: '有个文件不在范围里', next: '等范围放开' }
    }
  })
  const scopeStop = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01',
    receipt: await taskerReceipt(world.moduleDir, 'S01', { status: 'blocked', summary: '要改范围外的文件' })
  }, EXEC)
  assert.equal(scopeStop.ok, false)
  assert.equal(scopeStop.needsUser, true)
  assert.match(scopeStop.reason, /需要改范围外的文件/)
  assert.ok(scopeStop.reason.includes('scope-add'), scopeStop.reason)
  let slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'blocked')
  assert.equal(slice.blockedReason.kind, 'scope')

  // The same holds for a contract question, which is answered with decide.
  await implement(world, 'S01', {
    value: 3,
    delivery: {
      contractQuestions: ['公共接口要不要加一个参数？'],
      report: { done: '改到一半', issues: '接口要先定', next: '等用户拍板' }
    }
  })
  const contractStop = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01',
    receipt: await taskerReceipt(world.moduleDir, 'S01', { status: 'blocked', summary: '接口要先定' })
  }, EXEC)
  assert.equal(contractStop.ok, false)
  assert.equal(contractStop.needsUser, true)
  assert.match(contractStop.reason, /契约问题/)
  assert.ok(contractStop.reason.includes('decide'), contractStop.reason)
  slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'blocked')
  assert.equal(slice.blockedReason.kind, 'contract')

  // Neither stop was a delivery: no check record was written, so the slice has no work of its own yet.
  assert.equal(slice.checks.length, 0)
})

test('resultPath, implPath and the receipt are three names for one delivery file', async (t) => {
  const world = await setupWorld(t)
  await startDesign(world, 'S01')
  const { confirmed } = await confirmDesign(world, 'S01', {
    receipt: await designerReceipt(world.moduleDir, 'S01')
  })

  // Each of the three names on its own is enough to take the delivery back.
  await implement(world, 'S01', { value: 2 })
  await runCheck(world, 'S01', { implPath: resultPathOf(world.moduleDir, 'S01') })
  await implement(world, 'S01', { value: 3 })
  await runCheck(world, 'S01', { resultPath: resultPathOf(world.moduleDir, 'S01') })
  await implement(world, 'S01', { value: 4 })
  await runCheck(world, 'S01', {
    receipt: await taskerReceipt(world.moduleDir, 'S01', { taskBookSha12: await sha12Of(confirmed.taskBookPath) })
  })

  // Two names for two different files is a mixed-up delivery, and is refused as one.
  await implement(world, 'S01', { value: 5 })
  await writeDelivery(secondResultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const mixed = await refusalOf(() => world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01'),
    implPath: secondResultPathOf(world.moduleDir, 'S01')
  }, EXEC))
  assert.match(mixed, /指向了不同文件/)
  // A receipt that is valid for another file joins the same comparison instead of winning it.
  const secondSha12 = await sha12Of(secondResultPathOf(world.moduleDir, 'S01'))
  const mixedWithReceipt = await refusalOf(() => world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01'),
    receipt: {
      status: 'ok',
      role: 'tasker',
      artifactPath: secondResultPathOf(world.moduleDir, 'S01'),
      artifactSha12: secondSha12,
      summary: '交回结果'
    }
  }, EXEC))
  assert.match(mixedWithReceipt, /指向了不同文件/)

  // The Reviewer's delivery has its own alias, and the same rule applies to it.
  await runCheck(world, 'S01', { resultPath: resultPathOf(world.moduleDir, 'S01') })
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const reviewCopy = join(world.moduleDir, 'S01', 'results', 'S01-R1-review-again.json')
  await writeJson(reviewCopy, reviewResult({ checklistSize: rendered.checklistSize }))
  const mixedReview = await refusalOf(() => world.tool.execute({
    action: 'review-ingest',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: rendered.resultPath,
    codeReview: { reviewPath: reviewCopy }
  }, EXEC))
  assert.match(mixedReview, /指向了不同文件/)
  const reviewed = await world.tool.execute({
    action: 'review-ingest',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    codeReview: { reviewPath: rendered.resultPath, sha12: await sha12Of(rendered.resultPath) }
  }, EXEC)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  assert.equal(reviewed.passed, true)
})

test('a review result copied next to it is not the conclusion of this round', async (t) => {
  const world = await setupWorld(t)
  await startDesign(world, 'S01')
  await confirmDesign(world, 'S01', { receipt: await designerReceipt(world.moduleDir, 'S01') })
  await implement(world, 'S01', { value: 2 })
  await runCheck(world, 'S01', { resultPath: resultPathOf(world.moduleDir, 'S01') })
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)

  // The same conclusion, byte-different: written with another indent, so it is neither the same file
  // nor the same bytes, and it passes the review shape check on its own.
  const conclusion = reviewResult({ checklistSize: rendered.checklistSize })
  await writeReview(rendered.resultPath, conclusion)
  const strayCopy = join(world.moduleDir, 'S01', 'results', 'S01-R1-review-again.json')
  await writeFile(strayCopy, `${JSON.stringify(conclusion, null, 4)}\n`, 'utf8')
  assert.notEqual(await sha12Of(strayCopy), await sha12Of(rendered.resultPath))

  // Naming only the copy is naming another file than the one this round hands out.
  const stray = await refusalOf(() => world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: strayCopy
  }, EXEC))
  assert.match(stray, /必须指向本轮审查结果/)
  assert.ok(stray.includes(rendered.resultPath), stray)
  // A receipt that names the copy is refused for the same reason.
  const strayReceiptValue = {
    status: 'ok',
    role: 'reviewer',
    artifactPath: strayCopy,
    artifactSha12: await sha12Of(strayCopy),
    summary: '这一轮没有问题'
  }
  const strayReceipt = await refusalOf(() => world.tool.execute({
    action: 'review-ingest',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    receipt: strayReceiptValue
  }, EXEC))
  assert.match(strayReceipt, /回执里的 artifactPath 必须指向/)
  // Nothing was taken back, so the round is still open and its own file still goes through.
  assert.equal((await sliceOf(world.moduleDir, 'S01')).status, 'reviewing')
  const reviewed = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  assert.equal(reviewed.passed, true)
})

test('the fix list a review leaves behind is the one the next check has to name', async (t) => {
  const world = await setupWorld(t)
  await startDesign(world, 'S01')
  await confirmDesign(world, 'S01', { receipt: await designerReceipt(world.moduleDir, 'S01') })
  await implement(world, 'S01', { value: 2 })
  await runCheck(world, 'S01', { resultPath: resultPathOf(world.moduleDir, 'S01') })

  // A round with one problem ends in a fix round and names the list the Tasker has to answer.
  const rendered = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [{
      severity: 'red',
      category: 'bug',
      file: 'src/shared.js',
      line: 1,
      issue: '同一个值算了两遍',
      impact: '多一次不必要的计算',
      fix: '只算一次',
      evidence: 'export const value = 2',
      triggerPath: '每次打开页面都会走到这里',
      checkItem: null
    }]
  }))
  const reviewed = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  assert.equal(reviewed.passed, false)
  assert.equal(typeof reviewed.findingsPath, 'string')
  assert.equal(pathKey(reviewed.findingsPath), pathKey(reviewed.issuesPath))
  assert.equal(reviewed.findingsSha12, await sha12Of(reviewed.findingsPath))
  assert.equal(reviewed.issueIds.length, 1)
  assert.equal(reviewed.handoff.role, 'tasker')
  assert.equal((await sliceOf(world.moduleDir, 'S01')).status, 'fixing')

  // The fix round delivers against that list, and the check takes the same path back.
  await claimTask(world.teams, reviewed.fixTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await writeDelivery(reviewed.implPath, {
    filesTouched: ['src/shared.js'],
    replies: [{ id: reviewed.issueIds[0], result: 'fixed', how: '改成只算一次', evidence: 'src/shared.js:1' }]
  })

  // A path that is not this round's list is refused, whatever it points at.
  const wrongList = await refusalOf(() => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: reviewed.implPath, findingsPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC))
  assert.match(wrongList, /findingsPath 必须指向本轮修复清单/)

  const fixed = await world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: reviewed.implPath,
    findingsPath: reviewed.findingsPath,
    findingsSha12: reviewed.findingsSha12
  }, EXEC)
  assert.equal(fixed.ok, true, fixed.text ?? fixed.reason)
  assert.equal(fixed.passed, true)
  const slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'checked')
  assert.equal(pathKey(slice.checks.at(-1).resultPath), pathKey(reviewed.implPath))
})

test('a slice waiver runs the whole flow from the minimal template to the closed module', async (t) => {
  const world = await setupWorld(t, { slices: 1 })
  const quote = '这一片改法很明确，不用派 Designer'

  const started = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01', waiveDesign: true, userQuote: quote
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(started.waived, true)
  assert.equal(started.dispatched, false)
  assert.equal(started.handoff, null)
  assert.equal(started.designTaskId, null)
  assert.equal(started.taskBookPath, null)
  assert.equal(world.teams.listTasks().length, 0)
  // The minimal template is a real design the Lead has to fill in, not a skipped step.
  assert.equal(started.designTemplate.split.needed, false)
  assert.match(started.designMdTemplate, /最小设计说明/)
  assert.equal(pathKey(started.designPaths.json), pathKey(join(world.moduleDir, 'S01', 'design.json')))
  let slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'designing')
  assert.equal(slice.waiver.byUser, true)
  assert.equal(slice.waiver.source, 'slice')
  assert.equal(slice.waiver.quote, quote)
  assert.equal(slice.dispatches ?? 0, 0, '豁免不占派发次数')

  // The Lead fills the template in (the range is the only placeholder) and hands it in as the lead.
  assert.ok(JSON.stringify(started.designTemplate).includes('请替换'), '模板里的范围是占位符')
  const filled = { ...started.designTemplate, scope: ['src/'] }
  await writeDesign(world.moduleDir, 'S01', filled, { md: started.designMdTemplate })
  const leadReceipt = await designerReceipt(world.moduleDir, 'S01', { role: 'lead' })
  const { ingested, confirmed } = await confirmDesign(world, 'S01', { receipt: leadReceipt })
  assert.equal(ingested.handoff.role, 'lead')
  slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'implementing')
  assert.match(slice.snapshots.base, /^[0-9a-f]{40}$/)

  await implement(world, 'S01', { value: 2 })
  const checked = await withCleanGitEnv(() => world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC))
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(confirmed.handoff.role, 'tasker')

  const { ingested: reviewed } = await runReview(world, 'S01')
  assert.equal(reviewed.passed, true)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const reportText = await readFile(join(world.moduleDir, 'S01', 'report.md'), 'utf8')
  assert.ok(reportText.includes('## 附：设计豁免'), reportText)
  assert.ok(reportText.includes('本片的豁免方式：逐片豁免。'), reportText)
  assert.ok(reportText.includes(`用户原话：「${quote}」`), reportText)
  assert.ok(reportText.includes('本模块已豁免 1 片'), reportText)

  const accepted = await world.tool.execute({
    action: 'accept', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '验收通过'
  }, EXEC)
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)
  const closed = await world.tool.execute({
    action: 'close', moduleDir: world.moduleDir, userQuote: '这个模块做完了'
  }, EXEC)
  assert.equal(closed.ok, true, closed.text ?? closed.reason)
  assert.match(closed.text, /豁免记录已随 module.json 保留/)
  // Closing the module never drops the audit trail.
  const onDisk = JSON.parse(await readFile(join(world.moduleDir, MODULE_FILE), 'utf8'))
  assert.equal(onDisk.slices[0].waiver.quote, quote)
  assert.equal(typeof onDisk.closedAt, 'string')
})

test('a module waiver covers two slices and stops covering the next one after it is revoked', async (t) => {
  const world = await setupWorld(t)
  const quote = '这个模块结构很清楚，后面的片都免掉 Designer'

  const decided = await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir, text: '整个模块免设计', reason: '用户要求',
    userQuote: quote, waiveDesign: true
  }, EXEC)
  assert.equal(decided.ok, true, decided.text ?? decided.reason)
  const waiverId = decided.waiver.id
  assert.match(waiverId, /^W\d{2}$/)
  assert.equal(decided.waiver.active, true)
  assert.equal(decided.waiver.decisionId, decided.id)

  // Two slices in a row are waived without naming the user again.
  const first = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(first.waived, true)
  assert.equal(first.dispatched, false)
  assert.equal(first.waiver.source, 'module')
  assert.equal(first.waiver.moduleWaiverId, waiverId)
  const second = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S02'
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.waived, true)
  assert.equal(second.waiver.moduleWaiverId, waiverId)
  assert.equal(world.teams.listTasks().length, 0)

  const active = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(active.ok, true, active.text ?? active.reason)
  assert.equal(active.waiver.moduleWaiverState, 'active')
  assert.equal(active.waiver.waivedCount, 2)
  assert.deepEqual(active.waiver.waivedSlices.map((item) => item.sliceId), ['S01', 'S02'])
  assert.ok(active.text.includes(`模块级豁免：有（${waiverId}，决定 ${decided.id}）`), active.text)
  const doc = await readFile(join(world.moduleDir, 'module.md'), 'utf8')
  assert.ok(doc.includes('设计豁免：本模块已豁免 2 片'), doc)

  // Revoking covers only the slices that have not started yet.
  const revoked = await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir, text: '恢复设计', reason: '用户改主意',
    userQuote: '还是要设计', waiveDesign: false
  }, EXEC)
  assert.equal(revoked.ok, true, revoked.text ?? revoked.reason)
  assert.equal(revoked.waiver.active, false)
  assert.equal(revoked.waiver.revokedByDecisionId, revoked.id)
  const previous = await sliceOf(world.moduleDir, 'S01')
  const alsoPrevious = await sliceOf(world.moduleDir, 'S02')
  assert.equal(previous.waiver.moduleWaiverId, waiverId)
  assert.equal(alsoPrevious.waiver.moduleWaiverId, waiverId)

  // The next slice dispatches a Designer again.
  const third = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S03'
  }, EXEC)
  assert.equal(third.ok, true, third.text ?? third.reason)
  assert.equal(third.waived, undefined)
  assert.equal(typeof third.designTaskId, 'string')
  assert.equal(typeof third.taskBookPath, 'string')
  assert.equal(third.handoff.role, 'designer')
  const dispatched = await sliceOf(world.moduleDir, 'S03')
  assert.equal(dispatched.status, 'designing')
  assert.equal(dispatched.waiver ?? null, null)
  assert.equal(dispatched.dispatches, 1)

  const after = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(after.waiver.moduleWaiverState, 'revoked')
  assert.equal(after.waiver.waivedCount, 2)
  assert.ok(after.text.includes(`模块级豁免：已撤销（${waiverId}，由 ${revoked.id} 撤销）`), after.text)
})

test('a slice-level start overrides an active module waiver and keeps the old record as history', async (t) => {
  const world = await setupWorld(t)
  const decided = await world.tool.execute({
    action: 'decide', moduleDir: world.moduleDir, text: '整个模块免设计', reason: '用户要求',
    userQuote: '整个模块都不用设计', waiveDesign: true
  }, EXEC)
  assert.equal(decided.ok, true, decided.text ?? decided.reason)
  const waiverId = decided.waiver.id

  const waived = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(waived.ok, true, waived.text ?? waived.reason)
  assert.equal(waived.waived, true)

  // The same slice is put back on the Designer path while the module waiver stays open.
  const overridden = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01', waiveDesign: false
  }, EXEC)
  assert.equal(overridden.ok, true, overridden.text ?? overridden.reason)
  assert.equal(overridden.waived, undefined)
  assert.equal(typeof overridden.designTaskId, 'string')
  assert.equal(overridden.handoff.role, 'designer')
  const slice = await sliceOf(world.moduleDir, 'S01')
  assert.equal(slice.status, 'designing')
  assert.equal(slice.waiver, null)
  assert.equal(slice.waiverHistory.length, 1)
  assert.equal(slice.waiverHistory[0].moduleWaiverId, waiverId)
  assert.equal(slice.dispatches, 1)

  // The override covers this slice only: the next one still inherits the module waiver.
  const next = await world.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S02'
  }, EXEC)
  assert.equal(next.ok, true, next.text ?? next.reason)
  assert.equal(next.waived, true)
  assert.equal(next.waiver.moduleWaiverId, waiverId)
  const module = await readModule(world.moduleDir)
  assert.equal(module.waiver.active, true)
})

test('a module written before waivers existed keeps working with its old resultPath records', async (t) => {
  const world = await setupWorld(t, { slices: 1 })
  await startDesign(world, 'S01')
  // The old way of taking a design back: no receipt, just the two fixed files.
  const legacyIngest = await world.tool.execute({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01'
  }, EXEC)
  assert.equal(legacyIngest.ok, true, legacyIngest.text ?? legacyIngest.reason)

  // Hand-write the state file in the shape `init` produces, minus every waiver key.
  const stored = JSON.parse(await readFile(join(world.moduleDir, MODULE_FILE), 'utf8'))
  assert.equal(stored.schemaVersion, 1)
  const legacy = { ...stored }
  delete legacy.waiver
  delete legacy.waiverHistory
  legacy.slices = stored.slices.map((slice) => {
    const copy = { ...slice }
    delete copy.waiver
    delete copy.waiverHistory
    return copy
  })
  const text = JSON.stringify(legacy, null, 2)
  assert.equal(text.includes('"waiver"'), false, '这份 module.json 里不应该有豁免字段')
  assert.equal(text.includes('"contract"'), true)
  assert.equal(Array.isArray(legacy.slices), true)
  await writeFile(join(world.moduleDir, MODULE_FILE), `${text}\n`, 'utf8')

  // Nothing on the read path needs the new keys.
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.equal(status.waiver.moduleWaiver, null)
  assert.equal(status.waiver.moduleWaiverState, 'none')
  assert.equal(status.waiver.waivedCount, 0)
  assert.ok(status.text.includes('模块级豁免：无'), status.text)

  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)

  // An old-style check carries `resultPath` and nothing else has to be passed.
  await implement(world, 'S01', { value: 2 })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = await sliceOf(world.moduleDir, 'S01')
  const lastCheck = slice.checks.at(-1)
  assert.equal(pathKey(lastCheck.resultPath), pathKey(resultPathOf(world.moduleDir, 'S01')))
  assert.match(lastCheck.resultSha256, /^[0-9a-f]{64}$/)
  assert.equal('resultSha12' in lastCheck, false)

  // The writes above never invent the missing waiver keys.
  const after = JSON.parse(await readFile(join(world.moduleDir, MODULE_FILE), 'utf8'))
  assert.equal('waiver' in after, false)
  assert.equal('waiverHistory' in after, false)
  for (const item of after.slices) {
    assert.equal('waiver' in item, false)
    assert.equal('waiverHistory' in item, false)
  }
})
