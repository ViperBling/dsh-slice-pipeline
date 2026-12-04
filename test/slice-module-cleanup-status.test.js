/**
 * Close and status on a module, plus the cases where one broken entry of a batch must not hold up
 * the healthy entries beside it. The submission and published-ref side stays in the other
 * slice-module-cleanup-* files; the batch-isolation cases live here so that no file in the group
 * runs much longer than its neighbours.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, stat, writeFile, readFile, chmod } from 'node:fs/promises'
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
  reviewResult,
  tempDir,
  withFakeCodegraph,
  writeDelivery,
  writeFileIn,
  writeReview
} from './helpers/slice-module.js'
import {
  snapshotDir
} from '../lib/slice-module/snapshot-git.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } },
  snapshotWarnMB: 500
}

function makeTool({ teams, tools, config = CONFIG } = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

const LOGIC = [
  'int32_t Compute(int32_t value) {',
  '  const int32_t first = value + 1;',
  '  return first;',
  '}',
  ''
]

async function setupWorld(t, config = CONFIG, { outline = null } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', LOGIC.join('\n'))
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await commitAll(repo, '初始提交')
  const before = {
    refs: await gitOutput(repo, ['for-each-ref']),
    objects: await gitOutput(repo, ['count-objects', '-v'])
  }
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, config })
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
  await writeFile(outlinePath, JSON.stringify({ slices: outline ?? outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, board, teams: board.teams, tools, tool, before }
}

async function writeDesign(moduleDir, sliceId, overrides = {}) {
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: ['node -e "process.exit(0)"'], manual: [] },
    questions: [],
    ...overrides
  }
  await writeFileIn(moduleDir, `${sliceId}/design.md`, `# ${sliceId} 设计稿\n`)
  await writeFile(join(moduleDir, sliceId, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  return design
}

async function claimTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

function resultPathOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

async function startAndConfirm(world, sliceId = 'S01') {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, sliceId)
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId }, EXEC)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return confirmed
}

/** The source file with a different `value + N` on its second line, whatever N it had before. */
function editedLogic(addend) {
  return LOGIC.map((line) => (
    line.trim().startsWith('const int32_t first') ? `  const int32_t first = value + ${addend};` : line
  )).join('\n')
}

/**
 * Whole happy path up to the accepted state: check, review, report, accept.
 * @param options - `{ sliceId, newFile, rename, addend, confirmed }`; `newFile` adds a file, `rename` moves
 *   `src/logic.cpp` to `src/moved.cpp` with the same bytes, `addend` is the `value + N` the change writes,
 *   `confirmed` means the design of this Slice is already confirmed and its baseline already taken, so the
 *   work starts from the state the caller has prepared
 */
async function toAccepted(world, t, { sliceId = 'S01', newFile = false, rename = false, addend = 2, confirmed = false } = {}) {
  if (!confirmed) await startAndConfirm(world, sliceId)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.startsWith(`${sliceId} 实现`)).id
  await claimTask(world.teams, implTaskId)
  const resultPath = resultPathOf(world.moduleDir, sliceId)
  if (rename) {
    // A real rename: the old path is gone and the same bytes appear under a new name.
    await rm(join(world.repo, 'src/logic.cpp'))
    await writeFileIn(world.repo, 'src/moved.cpp', LOGIC.join('\n'))
    await writeDelivery(resultPath, { filesTouched: ['src/moved.cpp'] })
  } else if (newFile) {
    await writeFileIn(world.repo, 'src/added.js', 'export const added = 1\n')
    await writeDelivery(resultPath, { filesTouched: ['src/added.js'] })
  } else {
    await writeFileIn(world.repo, 'src/logic.cpp', editedLogic(addend))
    await writeDelivery(resultPath, { filesTouched: ['src/logic.cpp'] })
  }
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId, resultPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, findings: [] }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId, resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const accepted = await world.tool.execute({
    action: 'accept', moduleDir: world.moduleDir, sliceId, userQuote: '验收通过'
  }, EXEC)
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)
}

test('close only removes the private snapshot directory', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  const snapshotsPath = join(world.moduleDir, '.snapshots')
  assert.ok((await stat(snapshotsPath)).isDirectory())

  const closed = await world.tool.execute({
    action: 'close', moduleDir: world.moduleDir, userQuote: '结束了'
  }, EXEC)
  assert.equal(closed.ok, true, closed.text ?? closed.reason)
  await assert.rejects(() => stat(snapshotsPath))
  assert.ok((await stat(join(world.moduleDir, 'module.json'))).isFile())
  assert.ok((await stat(join(world.moduleDir, 'module.md'))).isFile())
  const stored = await readModule(world.moduleDir)
  assert.equal(typeof stored.closedAt, 'string')
  assert.equal(stored.closeQuote, '结束了')
})

test('close refuses while a slice is still being worked on', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  await assert.rejects(
    () => world.tool.execute({ action: 'close', moduleDir: world.moduleDir, userQuote: '结束' }, EXEC),
    /还没验收或提交/
  )
})

test('status shows the next step of every state and the budget of the active part', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true)
  const line = status.text.split('\n').find((item) => item.startsWith('- S01'))
  assert.ok(line.includes('已派发 2/10 次、已修 0/2 轮'))
  assert.ok(line.includes('下一步：等 Tasker 交回文件，然后调用 check'))

  // Walk over the states by editing the module document; only the summary text matters here.
  const cases = [
    ['designing', 'design-ingest'],
    ['designed', 'design-confirm'],
    ['checked', 'review-render'],
    ['reviewing', 'review-ingest'],
    ['reviewed', 'report'],
    ['delivered', 'accept'],
    ['accepted', 'submitted'],
    ['submitted', '已经提交']
  ]
  for (const [state, expected] of cases) {
    const stored = await readModule(world.moduleDir)
    stored.slices[0].status = state
    stored.slices[0].designStale = false
    await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
    const now = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
    assert.ok(now.text.includes(expected), `${state} 的下一步应该提到 ${expected}`)
  }

  const stored = await readModule(world.moduleDir)
  stored.slices[0].status = 'blocked'
  stored.slices[0].blockedReason = { kind: 'scope', detail: '要补范围' }
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  const blocked = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.ok(blocked.text.includes('scope-add'))
  assert.ok(blocked.text.includes('原因：范围外文件：要补范围'))
})

test('a board reminder shows up only once in the status summary', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  // A separate board with the team mode off only produces a reminder, no tasks.
  const quietTeams = fakeAgentTeams({ enabled: false }).teams
  const tool = makeTool({ teams: quietTeams, tools: world.tools, config: CONFIG })
  const status = await tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  const occurrences = status.text.split('团队模式还没开').length - 1
  assert.equal(occurrences, 1, status.text)
  assert.ok(status.text.includes('建议下一步'))
})

test('status warns when the snapshot directory is too big', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', LOGIC.join('\n'))
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, config: { ...CONFIG, snapshotWarnMB: 1 } })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build: [], tests: [] }]
  }), EXEC)
  await mkdir(join(moduleDir, '.snapshots'), { recursive: true })
  await writeFile(join(moduleDir, '.snapshots', 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1))
  const status = await tool.execute({ action: 'status', moduleDir }, EXEC)
  assert.ok(status.text.includes('超过提醒值 1 MB'))

  const calm = makeTool({
    teams: board.teams, tools, config: { ...CONFIG, snapshotWarnMB: 500 }
  })
  const quiet = await calm.execute({ action: 'status', moduleDir }, EXEC)
  assert.ok(!quiet.text.includes('超过提醒值'))
})

test('status rebuilds the missing tasks for another session', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  const before = world.teams.listTasks().length
  const otherLead = { agent: { id: 'lead-2' } }
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, otherLead)
  assert.equal(status.ok, true, status.text ?? status.reason)
  const after = world.teams.listTasks()
  assert.ok(after.length > before)
  const created = after.filter((task) => task.subject.includes('实现'))
  assert.ok(created.length >= 2)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].board.callerId, 'lead-2')
})

test('status builds tasks only for slices that are being worked on', async (t) => {
  const world = await setupWorld(t)
  await world.teams.setEnabled(EXEC.agent, true)
  const before = world.teams.listTasks().length
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true)
  // Nothing is in progress yet: no design or implementation task is built ahead of time.
  assert.equal(world.teams.listTasks().length, before)

  await startAndConfirm(world)
  const afterStart = world.teams.listTasks().length
  const again = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(again.ok, true)
  // The implementation task already exists from the design confirmation; status adds nothing.
  assert.equal(world.teams.listTasks().length, afterStart)
  const implTasks = world.teams.listTasks().filter((task) => task.subject.includes('实现'))
  assert.equal(implTasks.filter((task) => task.status !== 'completed').length, 1)
})

test('status rebuilds exactly one task for another session and keeps the rest', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  const before = world.teams.listTasks()
  const otherLead = { agent: { id: 'lead-2' } }
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, otherLead)
  assert.equal(status.ok, true, status.text ?? status.reason)
  const after = world.teams.listTasks()
  assert.equal(after.length, before.length + 1)
  assert.equal(after.filter((task) => task.subject.includes('实现') && task.status !== 'completed').length, 2)
})

/** Rewrite module.json directly, the way another session would. */
async function patchModuleJson(moduleDir, mutate) {
  const path = join(moduleDir, 'module.json')
  const stored = JSON.parse(await readFile(path, 'utf8'))
  mutate(stored)
  stored.revision += 1
  await writeFile(path, `${JSON.stringify(stored, null, 2)}` + String.fromCharCode(10), 'utf8')
}

/** Ref names this Slice still has in the private snapshot store. */
async function sliceRefs(world, sliceId = 'S01') {
  const gitDir = snapshotDir(world.moduleDir, 'main')
  return (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/' + sliceId + '/'
  ])).trim().split(String.fromCharCode(10)).filter((line) => line !== '')
}

test('one slice with no commit does not stop the rest of the batch', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { sliceId: 'S01' })
  await toAccepted(world, t, { sliceId: 'S02', addend: 3 })
  const firstRefs = await sliceRefs(world, 'S01')
  const secondRefs = await sliceRefs(world, 'S02')
  assert.ok(firstRefs.length > 0 && secondRefs.length > 0)
  await patchModuleJson(world.moduleDir, (stored) => { delete stored.slices[0].checks[0].commit })
  await commitAll(world.repo, '提交这两段')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, all: true, userQuote: '都提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  // Only the one whose evidence could be tied to a snapshot is confirmed; the other keeps its state and
  // its anchors, and the failure of one is not allowed to take the whole batch down.
  assert.deepEqual(submitted.ids, ['S02'])
  assert.match(String(submitted.text), /没有记快照 commit/)
  const after = await readModule(world.moduleDir)
  assert.deepEqual(after.slices.map((item) => item.status), ['accepted', 'submitted'])
  assert.equal((await sliceRefs(world, 'S01')).join(), firstRefs.join())
  assert.deepEqual(await sliceRefs(world, 'S02'), [])
})

test('a checked slice whose check slot is broken is not an outside completion', async (t) => {
  // Three ways the check slot of a Slice that really went through design, check and report can be broken.
  // None of them may be read as "this Slice was finished outside the module": the commit is not recorded
  // and every snapshot anchor stays where it is.
  const broken = {
    'checks 不是数组': (stored) => { stored.slices[0].checks = { 1: stored.slices[0].checks[0] } },
    '最后一条是空值': (stored) => { stored.slices[0].checks = [null] },
    '没有任何检查记录': (stored) => { stored.slices[0].checks = [] }
  }
  for (const [label, mutate] of Object.entries(broken)) {
    const fresh = await setupWorld(t)
    await toAccepted(fresh, t)
    await commitAll(fresh.repo, '提交这一段')
    const freshRefs = await sliceRefs(fresh)
    assert.ok(freshRefs.length > 0)
    await patchModuleJson(fresh.moduleDir, mutate)
    const submitted = await fresh.tool.execute({
      action: 'submitted', moduleDir: fresh.moduleDir, sliceId: 'S01', userQuote: '提交了'
    }, EXEC)
    assert.equal(submitted.ok, false, `${label}: ${submitted.text ?? submitted.reason}`)
    assert.deepEqual(submitted.ids, [], label)
    assert.ok(!String(submitted.text).includes('这个模块之外'), `${label}: ${submitted.text}`)
    const after = await readModule(fresh.moduleDir)
    assert.equal(after.slices[0].status, 'accepted', label)
    assert.equal((await sliceRefs(fresh)).join(), freshRefs.join(), label)
  }
})

test('a commit that is real but belongs to another check only blocks its own entry', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { sliceId: 'S01' })
  await toAccepted(world, t, { sliceId: 'S02', addend: 3 })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const stored = await readModule(world.moduleDir)
  const firstRefs = await sliceRefs(world, 'S01')
  const secondRefs = await sliceRefs(world, 'S02')
  assert.ok(firstRefs.length > 0 && secondRefs.length > 0)
  // A commit the store really has, but not the snapshot this check was taken on: the module anchor is
  // filled with the baseline id, while the record still names the checked snapshot.
  const wrong = stored.slices[0].snapshots.base
  assert.equal(wrong.length, 40)
  await patchModuleJson(world.moduleDir, (draft) => { draft.slices[0].checks[0].commit = wrong })
  await commitAll(world.repo, '提交这两段')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, all: true, userQuote: '都提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  // The healthy Slice is still handled: one broken entry does not take the batch down.
  assert.deepEqual(submitted.ids, ['S02'])
  assert.match(String(submitted.text), /对不上/)
  const after = await readModule(world.moduleDir)
  assert.deepEqual(after.slices.map((item) => item.status), ['accepted', 'submitted'])
  assert.equal((await sliceRefs(world, 'S01')).join(), firstRefs.join())
  assert.deepEqual(await sliceRefs(world, 'S02'), [])
  // The private store is still usable for that Slice: the bad anchor was not a broken repository.
  assert.ok((await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'cat-file', '-t', wrong])).trim() === 'commit')
})

/** Absolute path of one loose object in the private snapshot store. */
async function looseObjectOf(world, oid) {
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const loose = join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2))
  assert.ok((await stat(loose)).isFile(), `快照库里的 ${oid} 应当是松散对象`)
  return loose
}

test('a check slot holding a non-object value stops only its own entry', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { sliceId: 'S01' })
  await toAccepted(world, t, { sliceId: 'S02', addend: 3 })
  const firstRefs = await sliceRefs(world, 'S01')
  const secondRefs = await sliceRefs(world, 'S02')
  assert.ok(firstRefs.length > 0 && secondRefs.length > 0)
  // A scalar where the last check entry belongs: reading it as a record used to throw and end the whole
  // batch, so the healthy Slice next to it never got an outcome either.
  await patchModuleJson(world.moduleDir, (stored) => { stored.slices[0].checks = [42] })
  await commitAll(world.repo, '提交这两段')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, all: true, userQuote: '都提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, ['S02'])
  assert.match(String(submitted.text), /不能当作没有检查/)
  const after = await readModule(world.moduleDir)
  assert.deepEqual(after.slices.map((item) => item.status), ['accepted', 'submitted'])
  assert.equal((await sliceRefs(world, 'S01')).join(), firstRefs.join())
  assert.deepEqual(await sliceRefs(world, 'S02'), [])
})

test('a damaged object in one entry does not hold up the healthy entry beside it', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { sliceId: 'S01', newFile: true })
  await commitAll(world.repo, '提交这一段')
  await toAccepted(world, t, { sliceId: 'S02', addend: 3 })
  await commitAll(world.repo, '又提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const stored = await readModule(world.moduleDir)
  const firstChecked = stored.slices[0].checks.at(-1)
  // The blob only this entry's change ever produced: cutting it short leaves the other entry's files, trees
  // and commits untouched, so the only thing that can decide the second entry is its own objects.
  const blob = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'rev-parse', `${firstChecked.commit}:src/added.js`
  ])).trim()
  const loose = await looseObjectOf(world, blob)
  const raw = await readFile(loose)
  await chmod(loose, 0o644)
  await writeFile(loose, raw.subarray(0, Math.max(8, raw.length - 4)))
  const refsFirst = await sliceRefs(world, 'S01')
  const refsSecond = await sliceRefs(world, 'S02')
  assert.ok(refsFirst.length > 0 && refsSecond.length > 0)

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, all: true, userQuote: '都提交了'
  }, EXEC)
  // The damaged entry is the only one that cannot be verified; the batch is not rejected as a whole and the
  // healthy entry is really registered.
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, ['S02'])
  assert.doesNotMatch(String(submitted.text), /内部错误/)
  const after = await readModule(world.moduleDir)
  assert.deepEqual(after.slices.map((item) => item.status), ['accepted', 'submitted'])
  assert.equal((await sliceRefs(world, 'S01')).join(), refsFirst.join())
  assert.deepEqual(await sliceRefs(world, 'S02'), [])
})
