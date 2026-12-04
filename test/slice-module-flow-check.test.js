import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll,
  fakeAgentTeams,
  fakeTools,
  gitOutput,
  initParams,
  initRepo,
  outlineSlices,
  tempDir,
  writeDelivery,
  writeFileIn,
  reviewResult,
  writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } }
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

/**
 * A whole world: a user repository with one pre-existing uncommitted change and one pre-existing
 * untracked file, an initialised module with an approved two-slice outline, and fake services.
 */
async function setupWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 1\n')
  await writeFileIn(repo, 'src/shared.js', 'export const value = 1\n')
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await commitAll(repo, '初始提交')
  // A change the user made before the plugin ever took a snapshot of this repository.
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 2\n')
  await writeFileIn(repo, 'other/new.txt', 'untracked before the baseline\n')
  const before = {
    refs: await gitOutput(repo, ['for-each-ref']),
    objects: await gitOutput(repo, ['count-objects', '-v'])
  }
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools })
  const init = initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  })
  await tool.execute(init, EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, board, teams: board.teams, tools, tool, before }
}

/** Write the two design files a Designer would produce. */
async function writeDesign(moduleDir, sliceId, overrides = {}) {
  const sliceDir = join(moduleDir, sliceId)
  await mkdir(sliceDir, { recursive: true })
  await writeFile(join(sliceDir, 'design.md'), `# ${sliceId} 设计稿\n\n按计划做。\n`, 'utf8')
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/', 'test/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: ['node -e "process.exit(0)"'], manual: ['看一遍报告'] },
    questions: [],
    ...overrides
  }
  await writeFile(join(sliceDir, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  return design
}

/** Claim a task the way the child agent does. */
async function claimTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

/** Run a slice from `slice-start` through `design-confirm`. */
async function startAndConfirm(world, sliceId, options = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId, options.design ?? {})
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const params = { action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: options.userQuote ?? '按设计做' }
  if (options.decisions !== undefined) params.decisions = options.decisions
  if (options.highRiskConfirmed !== undefined) params.highRiskConfirmed = options.highRiskConfirmed
  const confirmed = await world.tool.execute(params, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return { started, confirmed }
}

/** Delivery file path for one slice. */
function resultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Complete a task the way the child agent does. */
async function completeTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'complete' })
}

/**
 * Run one review round: render the package, write a fake Reviewer result, take it back.
 * @param world - the setup world
 * @param sliceId - Slice id
 * @param options - `{ findings, previous, ingest }`
 * @returns `{ rendered, review, ingested }`; `ingested` is undefined when `ingest: false`
 */
async function reviewRound(world, sliceId, { findings = [], previous, ingest = true } = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const review = reviewResult({ checklistSize: rendered.checklistSize, findings, previous })
  await writeReview(rendered.resultPath, review)
  if (ingest !== true) return { rendered, review }
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
  return { rendered, review, ingested }
}

/** One review round without findings, ending in the reviewed state. */
async function passReview(world, sliceId) {
  const { ingested } = await reviewRound(world, sliceId)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return ingested
}

test('a slice number in the patch sends the work back and reopens the task', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })
  await completeTask(world.teams, confirmed.implTaskId)

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.equal(checked.sendBack, true)
  assert.match(checked.text, /不该出现的编号/)
  // The task was completed, so it was reopened and the Tasker is asked to claim it again.
  assert.ok(checked.text.includes('重新认领'))
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.ok(record.leaks.length > 0)
  // The machine checks failed, so no build or test evidence was collected for this check.
  assert.deepEqual(record.verifications, [])
  assert.equal(world.teams.getTask(EXEC.agent, confirmed.implTaskId).status, 'pending')

  // The Tasker fixes the patch but never claims the task again; the plugin claims it on a pass.
  await writeFileIn(world.repo, 'src/leak.js', 'export const label = 1\n')
  const fixed = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(fixed.ok, true, fixed.text ?? fixed.reason)
  assert.equal(world.teams.getTask(EXEC.agent, confirmed.implTaskId).status, 'completed')
})

test('a change outside the scope fails the check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'other/outside.txt', 'changed outside the scope\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.match(checked.text, /范围外/)
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.deepEqual(record.outsideScope, ['other/outside.txt'])
})

test('a report refuses to run after the work tree changed again', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  await passReview(world, 'S01')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 3\n')
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /检查之后工作区又变了/
  )
})

test('a scope request blocks the slice until scope-add extends the baseline', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'other/legacy.txt', 'legacy content\n')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/legacy.txt'], reason: '需要参考这个文件' }]
  })

  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  assert.match(blocked.reason, /范围外/)
  let module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'blocked')
  assert.equal(module.slices[0].blockedReason.kind, 'scope')

  const added = await world.tool.execute({
    action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['other/legacy.txt'], reason: '需要参考这个文件'
  }, EXEC)
  assert.equal(added.ok, true, added.text ?? added.reason)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'implementing')
  assert.equal(module.slices[0].blockedReason, null)
  assert.deepEqual(module.slices[0].scope, ['src/', 'test/', 'other/legacy.txt'])
  // The baseline recorded in module.json is the new commit; check and report read it from there.
  assert.equal(module.slices[0].snapshots.base, added.base)

  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  const patch = await readFile(record.patchPath, 'latin1')
  assert.ok(!patch.includes('legacy.txt'))
  assert.ok(patch.includes('+export const value = 2'))
})

test('scope-add rejects overlap with the existing scope in either direction', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01', { design: { scope: ['src/a.js'] } })

  await assert.rejects(
    () => world.tool.execute({
      action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/'], reason: '需要同目录'
    }, EXEC),
    /slice_module：补范围失败：src\/ 会包住已经在范围里的 src\/a\.js/
  )
  await assert.rejects(
    () => world.tool.execute({
      action: 'scope-add', moduleDir: world.moduleDir, sliceId: 'S01', paths: ['src/a.js'], reason: '重复'
    }, EXEC),
    (error) => String(error.message).includes('已经在 S01 的范围里')
  )
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'implementing')
  assert.deepEqual(module.slices[0].scope, ['src/a.js'])
})

test('a file that was already dirty outside the scope and changed again fails the check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // This file was already dirty and outside the scope when the baseline was taken, so a path
  // comparison alone cannot notice the edit; its content fingerprint has to.
  await writeFileIn(world.repo, 'other/new.txt', 'changed after the baseline\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.match(checked.text, /范围外有改动/)
  assert.ok(checked.text.includes('userOwned'))
  assert.ok(checked.text.includes('是 Tasker 改的'))
  assert.ok(!checked.text.includes('你自己'))
  const record = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(record.passed, false)
  assert.ok(record.outsideScope.includes('other/new.txt'))
})

test('a slice blocked by a scope request can come back with a clean delivery', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/wanted.txt'], reason: '想改这个文件' }]
  })
  const blocked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)

  // The Tasker takes another route: only in-scope files, nothing outside the scope.
  await writeFileIn(world.repo, 'src/other.js', 'export const other = 1\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js', 'src/other.js']
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'checked')
  assert.equal(module.slices[0].blockedReason, null)
})

test('user-owned out-of-scope changes can be confirmed on a re-check', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // The user keeps editing a file that was already dirty outside the scope, and adds a new one.
  await writeFileIn(world.repo, 'other/new.txt', 'the user keeps editing\n')
  await writeFileIn(world.repo, 'other/user-new.txt', 'a new user file\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const first = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(first.ok, false)
  assert.ok(first.text.includes('userOwned'))
  assert.ok(first.text.includes('other/new.txt'))

  // The paths are only accepted together with the user's quote.
  await assert.rejects(
    () => world.tool.execute({
      action: 'check',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      resultPath: resultPathOf(world.moduleDir, 'S01'),
      userOwned: ['other/new.txt']
    }, EXEC),
    /userQuote/
  )

  const second = await world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01'),
    userOwned: ['other/new.txt', 'other/user-new.txt'],
    userQuote: '这两个文件是我自己在改'
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  const module = await readModule(world.moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.userOwnedChanges.length, 1)
  assert.deepEqual(slice.userOwnedChanges[0].paths, ['other/new.txt', 'other/user-new.txt'])
  assert.equal(slice.userOwnedChanges[0].quote, '这两个文件是我自己在改')
  assert.ok(typeof slice.snapshots.baseFingerprints['other/new.txt'] === 'string')
  assert.ok(typeof slice.snapshots.baseFingerprints['other/user-new.txt'] === 'string')
  assert.ok(slice.snapshots.baseStatus.includes('other/user-new.txt'))
})

test('a check still records its result when another slice writes the module meanwhile', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })

  const moduleJsonPath = join(world.moduleDir, 'module.json')
  const scriptPath = join(world.root, 'other-slice-decide.mjs')
  await writeFile(scriptPath, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    `const file = ${JSON.stringify(moduleJsonPath)}`,
    "const value = JSON.parse(readFileSync(file, 'utf8'))",
    "value.contract.decisions.push({ id: 'D01', text: '别的 Slice 的决定', reason: '演示', userQuote: '好', at: '2026-02-03T04:05:06.000Z', affects: ['S02'], replaces: null })",
    "value.contract.asOf = 'D01'",
    "value.revision = (value.revision ?? 0) + 1",
    "value.updatedAt = '2026-02-03T04:05:06.000Z'",
    "writeFileSync(file, JSON.stringify(value, null, 2) + '\\n')"
  ].join('\n'), 'utf8')
  const stored = await readModule(world.moduleDir)
  stored.workspaces.main.tests[0].command = `node ${scriptPath}`
  await writeFile(moduleJsonPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const module = await readModule(world.moduleDir)
  assert.equal(module.contract.decisions.length, 1)
  assert.equal(module.contract.decisions[0].text, '别的 Slice 的决定')
  assert.equal(module.slices[0].checks.length, 1)
  assert.equal(module.slices[0].status, 'checked')
})

test('the report refuses to run before a review round passed', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)

  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /写报告只用于这一轮审查通过的 Slice/
  )
})

test('a user-owned path that the tasker also delivered is rejected', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js', 'other/new.txt']
  })

  await assert.rejects(
    () => world.tool.execute({
      action: 'check',
      moduleDir: world.moduleDir,
      sliceId: 'S01',
      resultPath: resultPathOf(world.moduleDir, 'S01'),
      userOwned: ['other/new.txt'],
      userQuote: '这个文件是我在改'
    }, EXEC),
    /other\/new\.txt 是 Tasker 自己改的/
  )
})

test('a scope request notes that userOwned was not handled this time', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/shared.js'],
    scopeRequests: [{ paths: ['other/wanted.txt'], reason: '想改这个文件' }]
  })

  const blocked = await world.tool.execute({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    resultPath: resultPathOf(world.moduleDir, 'S01'),
    userOwned: ['other/new.txt'],
    userQuote: '这个文件是我在改'
  }, EXEC)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsUser, true)
  assert.ok(blocked.reason.includes('这次没有处理 userOwned'))
})

test('a task whose status cannot be read is not reopened and says so', async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  // A board view without a status field makes the reopen path unable to tell anything.
  const blind = { ...world.teams, getTask() { return { revision: 5 } } }
  const tool = makeTool({ teams: blind, tools: world.tools })
  await writeFileIn(world.repo, 'src/leak.js', "export const label = 'S01'\n")
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/leak.js'] })
  const checked = await tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, false)
  assert.ok(checked.text.includes('状态读不出来'))
  assert.ok(!checked.text.includes('重新认领'))
})
