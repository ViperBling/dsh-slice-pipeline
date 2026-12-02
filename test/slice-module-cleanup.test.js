import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { holdModuleLock } from './helpers/dual-process.js'
import {
  blobId, ensureSnapshotRepo, setRef, snapshotCommit, snapshotDir
} from '../lib/slice-module/snapshot-git.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, gitOutput, initParams, initRepo, outlineSlices, reviewResult,
  tempDir, withFakeCodegraph, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }

/** Rewrite module.json directly, the way another session would. */
async function patchModuleJson(moduleDir, mutate) {
  const path = join(moduleDir, 'module.json')
  const stored = JSON.parse(await readFile(path, 'utf8'))
  mutate(stored)
  stored.revision += 1
  await writeFile(path, `${JSON.stringify(stored, null, 2)}` + String.fromCharCode(10), 'utf8')
}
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

test('submitted drops the snapshot refs of the slice and leaves patch and report alone', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const commitBefore = {
    refs: await gitOutput(world.repo, ['for-each-ref']),
    objects: await gitOutput(world.repo, ['count-objects', '-v'])
  }
  const module = await readModule(world.moduleDir)
  const patchPath = module.slices[0].checks[0].checkFile
  assert.ok((await stat(patchPath)).isFile())

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '我提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'submitted')
  assert.equal(after.slices[0].submitQuote, '我提交了')
  assert.equal(typeof after.slices[0].submittedAt, 'string')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refs = await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', 'refs/slices/S01/'])
  assert.equal(refs.trim(), '')
  assert.ok((await stat(join(world.moduleDir, 'S01', 'report.md'))).isFile())
  assert.ok((await stat(module.slices[0].checks[0].checkFile)).isFile())

  // The user's own repository was only read by the plugin.
  const repoAfter = {
    refs: await gitOutput(world.repo, ['for-each-ref']),
    objects: await gitOutput(world.repo, ['count-objects', '-v'])
  }
  assert.equal(repoAfter.refs, commitBefore.refs)
  assert.equal(repoAfter.objects, commitBefore.objects)
  assert.equal((await gitOutput(world.repo, ['for-each-ref', 'refs/slices'])).trim(), '')
})

test('submitted refuses when the work tree no longer matches the checked version', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refsBefore = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.notEqual(refsBefore, '')
  // The file is committed, but with other content than the checked one.
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.map((line) => (
    line === '  const int32_t first = value + 1;' ? '  const int32_t first = value + 9;' : line
  )).join(String.fromCharCode(10)))
  await commitAll(world.repo, '提交了别的版本')
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  // Nobody can say which version was checked any more, so this is not recorded as submitted and the
  // snapshot anchor stays exactly where it was.
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /和检查时的内容不一样/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  const refsAfter = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.equal(refsAfter, refsBefore)
})

test('submitted tells the user when the file is not committed at all', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '我提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.ok(submitted.warnings.some((item) => item.includes('和你的最后一次提交不一样')))
})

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

test('submitted does not warn when a checked deletion is committed', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await rm(join(world.repo, 'src', 'logic.cpp'))
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, findings: [] }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await world.tool.execute({ action: 'accept', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '验收通过' }, EXEC)
  await commitAll(world.repo, '提交删除')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.ok(!submitted.warnings.some((item) => item.includes('不一样')), submitted.warnings.join('\n'))
})

test('submitted does not warn about line endings changed by the commit filters', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  // The user's repository converts line endings on commit; the snapshot store keeps raw bytes.
  await gitOutput(world.repo, ['config', 'core.autocrlf', 'true'])
  await writeFileIn(world.repo, 'src/crlf.txt', 'first line\r\nsecond line\r\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/crlf.txt'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, findings: [] }))
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await world.tool.execute({ action: 'accept', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '验收通过' }, EXEC)
  await commitAll(world.repo, '提交带换行的文件')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.ok(!submitted.warnings.some((item) => item.includes('不一样')), submitted.warnings.join('\n'))
})

test('submitted refuses a check record that belongs to another run', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const stored = await readModule(world.moduleDir)
  const lastCheck = stored.slices[0].checks.at(-1)
  const record = JSON.parse(await readFile(lastCheck.checkFile, 'utf8'))
  // The submission compares the committed content with the checked one, so the record it reads has to
  // be the one this run wrote; a record of another run describes other bytes.
  await writeFile(lastCheck.checkFile, `${JSON.stringify({ ...record, runId: 'other-run' }, null, 2)}\n`, 'utf8')
  await assert.rejects(
    () => world.tool.execute({
      action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '我提交了'
    }, EXEC),
    /不是同一次运行/
  )
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a submission that loses the state comparison keeps every snapshot ref of the slice', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refsBefore = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.notEqual(refsBefore, '')

  // Another session holds the module lock, so this submission gets as far as wanting to record itself and
  // then waits. While it waits, the module is moved on: the comparison it is about to make is stale.
  const held = await holdModuleLock(world.moduleDir, { token: 'other-session' })
  t.after(() => held.release())
  const pending = world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '我提交了'
  }, EXEC).then((value) => ({ value }), (error) => ({ error }))
  const stored = await readModule(world.moduleDir)
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify({ ...stored, revision: stored.revision + 1 }, null, 2)}
`, 'utf8')
  await held.release()

  const outcome = await pending
  assert.ok(outcome.error !== undefined || outcome.value?.ok === false, JSON.stringify(outcome.value ?? String(outcome.error)))
  // The state of the submission is named, no id is confirmed, and there is no success navigation.
  if (outcome.value !== undefined) {
    assert.deepEqual(outcome.value.ids, [])
    assert.equal(outcome.value.commitState, 'conflict')
    assert.doesNotMatch(String(outcome.value.text), /下一步：status/)
  }
  // Nothing was recorded as submitted, and above all no ref was deleted: the snapshot anchor of a Slice
  // somebody else just touched is still exactly where it was.
  const refsAfter = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.equal(refsAfter, refsBefore)
})

test('a submitted slice keeps its refs and says so when the cleanup cannot run', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refsBefore = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/']))
    .trim().split(String.fromCharCode(10)).filter((line) => line !== '')
  assert.ok(refsBefore.length > 0)
  // A directory where the ref's lock file would go makes git refuse the delete. The submission itself has
  // already been recorded by then, so the honest outcome is a warning with the refs still in place.
  const name = refsBefore[0]
  const parts = name.split('/')
  await mkdir(join(gitDir, ...parts.slice(0, -1)), { recursive: true })
  await mkdir(`${join(gitDir, ...parts)}.lock`)

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '我提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'submitted')
  assert.equal(submitted.warnings.some((line) => line.includes('没删掉')), true, JSON.stringify(submitted.warnings))
  // The ref that could not be cleaned is still there: the harmless direction.
  assert.ok((await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).includes(name))
})

test('a snapshot id that merely looks right is not a snapshot, so nothing is submitted', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refsBefore = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.notEqual(refsBefore, '')
  // Two equal, non-empty strings in the module and in the record are not evidence that the private store
  // can read a commit: the tree lookup has to be asked, and it says no.
  const fake = 'e'.repeat(40)
  await patchModuleJson(world.moduleDir, (stored) => {
    stored.slices[0].checks[0].commit = fake
  })
  const recordPath = (await readModule(world.moduleDir)).slices[0].checks[0].checkFile
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  await writeFile(recordPath, `${JSON.stringify({ ...record, snapshot: fake }, null, 2)}\n`, 'utf8')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /读不出来/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  // The refs are still there: an unreadable snapshot must never be taken as "nothing to clean up".
  const refsAfter = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.equal(refsAfter, refsBefore)
})

test('a checked file that disappeared from the work tree stops the submission and keeps the refs', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refsBefore = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.notEqual(refsBefore, '')
  // The checked change is gone from the work tree, so the commit cannot be checked against it.
  await rm(join(world.repo, 'src/logic.cpp'))

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /不见了|不一样/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  const refsAfter = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.equal(refsAfter, refsBefore)
})

test('a submission where nothing could be verified confirms no id and keeps every ref', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const refsBefore = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  // The snapshot id is merely well formed: nothing in the private store can be read for it, so this Slice
  // is not verified, and with nothing verified there is no state write to confirm either. Both sides name
  // the same id, so the record/module identity is intact and the store is what cannot answer.
  const fake = 'd'.repeat(40)
  const recordPath = (await readModule(world.moduleDir)).slices[0].checks.at(-1).checkFile
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  await writeFile(recordPath, `${JSON.stringify({ ...record, snapshot: fake }, null, 2)}
`, 'utf8')
  await patchModuleJson(world.moduleDir, (stored) => {
    stored.slices[0].checks[0].commit = fake
  })
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, [])
  assert.equal(submitted.commitState, 'committed')
  assert.match(String(submitted.text), /读不出来/)
  // No success navigation, and nothing was cleaned up.
  assert.doesNotMatch(String(submitted.text), /下一步：status/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  const refsAfter = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/S01/'])).trim()
  assert.equal(refsAfter, refsBefore)
})
/** Ref names this Slice still has in the private snapshot store. */
async function sliceRefs(world, sliceId = 'S01') {
  const gitDir = snapshotDir(world.moduleDir, 'main')
  return (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/' + sliceId + '/'
  ])).trim().split(String.fromCharCode(10)).filter((line) => line !== '')
}

/** Absolute path of one loose object in the private snapshot store. */
async function looseObjectOf(world, oid) {
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const loose = join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2))
  assert.ok((await stat(loose)).isFile(), `快照库里的 ${oid} 应当是松散对象`)
  return loose
}

test('a snapshot whose file object is gone is not a snapshot that has no such file', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const check = (await readModule(world.moduleDir)).slices[0].checks.at(-1)
  const blob = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'rev-parse', `${check.commit}:src/added.js`
  ])).trim()
  // A healthy store answers with the id of that file, so the comparison below is about the broken copy only.
  const healthy = await blobId(gitDir, check.commit, 'src/added.js')
  assert.equal(healthy.ok, true, JSON.stringify(healthy))
  assert.equal(healthy.blob, blob)
  await rm(await looseObjectOf(world, blob))

  // The tree still lists the name and the object it names cannot be read. That is not "this snapshot has
  // no such file": nothing about the content is known, and the answer may not be a missing file.
  const looked = await blobId(gitDir, check.commit, 'src/added.js')
  assert.equal(looked.ok, false, JSON.stringify(looked))
  assert.notEqual(looked.missing, true, JSON.stringify(looked))

  // The work tree still holds exactly what the check saw, so only the store is broken - and that alone is
  // enough to refuse the submission and keep every anchor.
  const refsBefore = await sliceRefs(world)
  assert.ok(refsBefore.length > 0)
  await commitAll(world.repo, '提交这一段')
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /查不出来|读不出来/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('a snapshot whose subtree object is gone cannot say a path is absent', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks.at(-1)
  const base = stored.slices[0].snapshots.base
  const subtree = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'rev-parse', `${check.commit}:src`])).trim()
  const baseSubtree = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'rev-parse', `${base}:src`])).trim()
  // The baseline still needs its own copy of `src`, so only the checked side can be the broken one.
  assert.notEqual(subtree, baseSubtree)
  await rm(await looseObjectOf(world, subtree))

  // Git's own answer for this path is a word about the tree it could not read - never a word about a file
  // that is not in the snapshot.
  const looked = await blobId(gitDir, check.commit, 'src/added.js')
  assert.equal(looked.ok, false, JSON.stringify(looked))
  assert.notEqual(looked.missing, true, JSON.stringify(looked))

  // The same damaged store, with the checked file also gone from the work tree: it may still not read as
  // "the check added nothing".
  const refsBefore = await sliceRefs(world)
  await commitAll(world.repo, '提交这一段')
  await rm(join(world.repo, 'src/added.js'))
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('a published commit has to be the full object id, not a name that resolves to one', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  await commitAll(world.repo, '提交这一段')
  const refsBefore = await sliceRefs(world)
  const checkRef = refsBefore.find((name) => name.includes('/check-'))
  assert.ok(typeof checkRef === 'string' && checkRef !== '', refsBefore.join())
  const recordPath = (await readModule(world.moduleDir)).slices[0].checks.at(-1).checkFile
  const record = JSON.parse(await readFile(recordPath, 'utf8'))

  // A ref, a short id and a word that is not an id at all: three things that are not the commit the module
  // published. The first one even resolves to a real commit, which is exactly why resolving is not enough.
  for (const anchor of [checkRef, 'deadbeef', 'not-a-commit']) {
    await patchModuleJson(world.moduleDir, (stored) => { stored.slices[0].checks[0].commit = anchor })
    await writeFile(recordPath, `${JSON.stringify({ ...record, snapshot: anchor }, null, 2)}\n`, 'utf8')
    const submitted = await world.tool.execute({
      action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
    }, EXEC)
    assert.equal(submitted.ok, false, `${anchor}: ${submitted.text ?? submitted.reason}`)
    assert.match(String(submitted.text), /完整的 commit 对象 ID/, anchor)
    assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted', anchor)
    assert.equal((await sliceRefs(world)).join(), refsBefore.join(), anchor)
  }

  // The baseline is the other half of the comparison, so a name there is refused the same way: a ref
  // would be resolved to whatever it points at now instead of the tree the module published.
  await patchModuleJson(world.moduleDir, (stored) => {
    stored.slices[0].checks[0].commit = record.snapshot
    stored.slices[0].snapshots.base = 'refs/slices/S01/base'
  })
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /基线快照/)
  assert.match(String(submitted.text), /完整的 commit 对象 ID/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('a checked rename whose source path comes back is a copy, not the checked change', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { rename: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const check = (await readModule(world.moduleDir)).slices[0].checks.at(-1)
  // The evidence really is a rename: the source path is not in the checked snapshot at all.
  const gone = await blobId(gitDir, check.commit, 'src/logic.cpp')
  assert.equal(gone.ok, true, JSON.stringify(gone))
  assert.equal(gone.blob, null)

  // The user committed the new name and kept the old implementation as well. The patch only lists the
  // target, so a check that reads the patch statistics alone cannot see this.
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.join('\n'))
  await commitAll(world.repo, '提交这一段')
  const refsBefore = await sliceRefs(world)
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /src\/logic\.cpp/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('a checked rename that is really committed is submitted', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { rename: true })
  await commitAll(world.repo, '提交这一段')
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, ['S01'])
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'submitted')
  assert.deepEqual(await sliceRefs(world), [])
})

test('a slice finished outside the module is submitted without a check and without a crash', async (t) => {
  const outline = outlineSlices()
  const world = await setupWorld(t, CONFIG, {
    outline: outline.map((item) => (item.id === 'S01'
      ? { ...item, doneOutside: '已经在插件之外做完，报告在 docs/outside.md' }
      : item))
  })
  const before = await readModule(world.moduleDir)
  assert.equal(before.slices[0].status, 'accepted')
  assert.deepEqual(before.slices[0].checks ?? [], [])

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '在插件外提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].status, 'submitted')
  assert.equal(after.slices[0].submitQuote, '在插件外提交了')
  // Nothing about its content is claimed: the reply says the Slice was finished outside the module.
  assert.match(String(submitted.text), /模块之外/)
})

test('a slice finished outside the module does not hold up the ones that were checked', async (t) => {
  const outline = outlineSlices()
  const world = await setupWorld(t, CONFIG, {
    outline: outline.map((item) => (item.id === 'S02'
      ? { ...item, doneOutside: '已经在插件之外做完，报告在 docs/outside.md' }
      : item))
  })
  const outside = (await readModule(world.moduleDir)).slices.find((item) => item.id === 'S02')
  assert.equal(outside.status, 'accepted')
  await toAccepted(world, t, { sliceId: 'S01' })
  await commitAll(world.repo, '提交这一段')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, all: true, userQuote: '都提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, ['S01', 'S02'])
  const after = await readModule(world.moduleDir)
  assert.deepEqual(after.slices.map((item) => item.status), ['submitted', 'submitted'])
  // The one that had real evidence was compared; the one finished outside is named as such.
  assert.ok(String(submitted.text).includes('S02 是在这个模块之外做完的'), String(submitted.text))
  assert.deepEqual(await sliceRefs(world, 'S01'), [])
})

test('a check entry with no commit is one item that cannot be checked, not a broken batch', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t)
  const recordPath = (await readModule(world.moduleDir)).slices[0].checks.at(-1).checkFile
  const refsBefore = await sliceRefs(world)
  await patchModuleJson(world.moduleDir, (stored) => { delete stored.slices[0].checks[0].commit })
  await commitAll(world.repo, '提交这一段')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, [])
  // A missing commit is not "this Slice was finished outside the module": it is a check whose evidence
  // cannot be tied to a snapshot, and the reply has to say that in its own words.
  assert.match(String(submitted.text), /没有记快照 commit/)
  assert.doesNotMatch(String(submitted.text), /模块之外/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
  assert.ok((await stat(recordPath)).isFile())
})

test('one slice with no commit does not stop the rest of the batch', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { sliceId: 'S01' })
  await toAccepted(world, t, { sliceId: 'S02', addend: 3 })
  const refsS01 = await sliceRefs(world, 'S01')
  const refsS02 = await sliceRefs(world, 'S02')
  assert.ok(refsS01.length > 0 && refsS02.length > 0)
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
  assert.equal((await sliceRefs(world, 'S01')).join(), refsS01.join())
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
  const refsS01 = await sliceRefs(world, 'S01')
  const refsS02 = await sliceRefs(world, 'S02')
  assert.ok(refsS01.length > 0 && refsS02.length > 0)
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
  assert.equal((await sliceRefs(world, 'S01')).join(), refsS01.join())
  assert.deepEqual(await sliceRefs(world, 'S02'), [])
  // The private store is still usable for that Slice: the bad anchor was not a broken repository.
  assert.ok((await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'cat-file', '-t', wrong])).trim() === 'commit')
})

test('a snapshot object whose header reads but whose data is damaged is not evidence', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const check = (await readModule(world.moduleDir)).slices[0].checks.at(-1)
  const blob = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'rev-parse', `${check.commit}:src/added.js`
  ])).trim()
  const loose = await looseObjectOf(world, blob)
  // Keep the object header - so the type query still answers "blob" - and cut the compressed body short,
  // which is what a damaged loose object looks like: the type is readable, the content is not.
  const raw = await readFile(loose)
  assert.ok(raw.length > 8, `对象应当足够长：${raw.length}`)
  // git writes objects read-only, so the file has to be writable before it can be damaged.
  await chmod(loose, 0o644)
  await writeFile(loose, raw.subarray(0, Math.max(8, raw.length - 4)))

  const looked = await blobId(gitDir, check.commit, 'src/added.js')
  assert.equal(looked.ok, false, JSON.stringify(looked))
  assert.notEqual(looked.missing, true)

  const refsBefore = await sliceRefs(world)
  await commitAll(world.repo, '提交这一段')
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /读不出来/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('the baseline has to be a commit, and a non-empty patch may not compare nothing', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const stored = await readModule(world.moduleDir)
  const checkCommit = stored.slices[0].checks.at(-1).commit
  const checkTree = (await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'rev-parse', `${checkCommit}^{tree}`])).trim()
  const refsBefore = await sliceRefs(world)
  const runs = [
    // A tree object: forty hex characters, readable, and not a commit. `git diff` would accept it.
    { baseline: checkTree, expected: /不是一个可读的 commit/, moveRef: false },
    // The published ref is the independent half of the pair: putting a different commit into the module
    // is refused before any comparison runs, because the ref still points at the real baseline.
    { baseline: checkCommit, expected: /发布引用/, moveRef: false },
    // A real commit, but the same one the check was taken on. Both the module and the ref are made to say
    // so, which is the only way past the anchor check; the comparison is then empty while the checked
    // patch is not, so the two cannot describe the same change.
    { baseline: checkCommit, expected: /比不出任何改动/, moveRef: true }
  ]
  for (const run of runs) {
    await patchModuleJson(world.moduleDir, (draft) => { draft.slices[0].snapshots.base = run.baseline })
    if (run.moveRef) {
      await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'update-ref', 'refs/slices/S01/base', run.baseline])
    }
    const submitted = await world.tool.execute({
      action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
    }, EXEC)
    assert.equal(submitted.ok, false, `${run.baseline}: ${submitted.text ?? submitted.reason}`)
    assert.match(String(submitted.text), run.expected, run.baseline)
    assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted', run.baseline)
    assert.equal((await sliceRefs(world)).join(), refsBefore.join(), run.baseline)
  }
})

test('a readable baseline that the published base ref does not point at is refused', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { rename: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const stored = await readModule(world.moduleDir)
  const real = stored.slices[0].snapshots.base
  // A commit the store really has (the checked snapshot), but not the baseline this check was taken on.
  const wrong = stored.slices[0].checks.at(-1).commit
  assert.notEqual(wrong, real)
  await patchModuleJson(world.moduleDir, (draft) => { draft.slices[0].snapshots.base = wrong })
  // The published ref still points at the real baseline, which is what makes the replacement visible.
  const published = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'for-each-ref', '--format=%(objectname)', 'refs/slices/S01/base'
  ])).trim()
  assert.equal(published, real)

  // The user committed a copy: both paths exist, so only a comparison that still knows the old source
  // path can see that this is not the rename the check accepted.
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.join('\n'))
  await commitAll(world.repo, '提交这一段')
  const refsBefore = await sliceRefs(world)
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.match(String(submitted.text), /发布引用/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('a renamed file name that contains a space and b/ is submitted normally', async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.startsWith('S01 实现')).id
  await claimTask(world.teams, implTaskId)
  const resultPath = resultPathOf(world.moduleDir, 'S01')
  // A legal name that a display-oriented patch header reader splits wrongly: it contains a space and a
  // `b/` of its own. Nothing about the evidence is unusual.
  await writeFileIn(world.repo, 'src/name b/added.js', 'export const added = 1\n')
  await writeDelivery(resultPath, { filesTouched: ['src/name b/added.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, findings: [] }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  const accepted = await world.tool.execute({
    action: 'accept', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '验收通过'
  }, EXEC)
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)
  await commitAll(world.repo, '提交这一段')

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, ['S01'])
  assert.deepEqual(await sliceRefs(world), [])
})

test('a baseline without a published ref is only accepted when the patch can be rebuilt byte for byte', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const stored = await readModule(world.moduleDir)
  const real = stored.slices[0].snapshots.base
  // An older module has no base ref at all. The stored baseline is then checked against the patch bytes
  // by rebuilding the patch from it, which is the equivalent proof that it is this check's baseline.
  await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'update-ref', '-d', 'refs/slices/S01/base'])
  const refsBefore = await sliceRefs(world)
  const good = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(good.ok, true, good.text ?? good.reason)
  assert.deepEqual(good.ids, ['S01'])

  // And the same module with a baseline that produces a different patch is refused: the rebuilt bytes
  // cannot match, so the stored id is not taken on trust.
  const second = await setupWorld(t)
  await toAccepted(second, t, { newFile: true })
  await commitAll(second.repo, '提交这一段')
  const secondGitDir = snapshotDir(second.moduleDir, 'main')
  await gitOutput(second.moduleDir, ['--git-dir', secondGitDir, 'update-ref', '-d', 'refs/slices/S01/base'])
  const secondStored = await readModule(second.moduleDir)
  const checkCommit = secondStored.slices[0].checks.at(-1).commit
  await patchModuleJson(second.moduleDir, (draft) => { draft.slices[0].snapshots.base = checkCommit })
  const secondRefs = await sliceRefs(second)
  const refused = await second.tool.execute({
    action: 'submitted', moduleDir: second.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(refused.ok, false, refused.text ?? refused.reason)
  assert.match(String(refused.text), /重建出来的 patch/)
  assert.equal((await readModule(second.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(second)).join(), secondRefs.join())
  assert.ok(real.length === 40 && refsBefore.length > 0)
})

test('only a ref below the published name does not stand in for it', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { rename: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const otherRoot = await tempDir(t)
  const otherRepo = await initRepo(join(otherRoot, 'repo'))
  await writeFileIn(otherRepo, 'src/moved.cpp', 'export const somethingElse = 1\n')
  await commitAll(otherRepo, '另一个版本')
  // A commit this store really has, readable, and not this check's baseline: it does not contain the source
  // path the rename removed, so a comparison starting from it only lists the new path.
  const other = await snapshotCommit({
    gitDir, workTree: otherRepo, sliceId: 'S01', paths: ['src/'], message: '另一个版本'
  })
  // There is no published base ref at all; the only ref is one whose name merely starts with it. A lookup by
  // pattern answers with that ref's id, and the module is made to name the same commit, so a lookup that does
  // not ask about the exact name would adopt it as the published baseline instead of proving the absence.
  await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'update-ref', '-d', 'refs/slices/S01/base'])
  await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'update-ref', 'refs/slices/S01/base/child', other.commit])
  await patchModuleJson(world.moduleDir, (draft) => { draft.slices[0].snapshots.base = other.commit })
  // The user committed a copy: the source path is back and the target is there too. Only a comparison against
  // the real baseline sees the removed source path, so only it can tell a copy from the accepted rename.
  await writeFileIn(world.repo, 'src/logic.cpp', LOGIC.join('\n'))
  await commitAll(world.repo, '提交这一段')
  const refsBefore = await sliceRefs(world)
  assert.ok(refsBefore.includes('refs/slices/S01/base/child'), refsBefore.join())

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  // The absence is real, so the historical proof runs - and it is the rebuild that refuses the id, never the
  // unrelated ref standing in for a published anchor.
  assert.match(String(submitted.text), /重建出来的 patch/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('a published ref that cannot be read is not the same as no published ref', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  // Everything else about this module is intact: the real baseline commit, the check snapshot and the patch
  // bytes. Only the ref file is damaged, which makes the lookup print nothing while git merely warns - the
  // shape that used to read as "this module has no base ref" and let the rebuilt patch prove the baseline.
  const loose = join(gitDir, 'refs', 'slices', 'S01', 'base')
  assert.ok((await stat(loose)).isFile(), '发布引用应当是一个松散引用')
  // The refs that are not the damaged one are what a cleanup would remove; they have to survive every run.
  const others = async () => (await sliceRefs(world)).filter((ref) => !ref.startsWith('refs/slices/S01/base'))
  const othersBefore = await others()
  assert.ok(othersBefore.length > 0, othersBefore.join())
  const damaged = [
    // Not an object id at all.
    'not-an-object-id',
    // A complete id, but no object behind it: the ref is there and still cannot be resolved.
    '1111111111111111111111111111111111111111'
  ]
  for (const content of damaged) {
    await writeFile(loose, content + String.fromCharCode(10), 'utf8')
    const submitted = await world.tool.execute({
      action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
    }, EXEC)
    assert.equal(submitted.ok, false, `${content}: ${submitted.text ?? submitted.reason}`)
    assert.match(String(submitted.text), /不能当作不存在|读不出来/, content)
    // The historical path is for a ref that is proven absent only; a ref that cannot be read must not take it.
    assert.doesNotMatch(String(submitted.text), /重建出来的 patch/, content)
    assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted', content)
    // Nothing was deleted: the damaged ref file is still where it was, with the content that damaged it, and
    // every other ref of this Slice is still listed.
    assert.equal(await readFile(loose, 'utf8'), content + String.fromCharCode(10), content)
    assert.deepEqual(await others(), othersBefore, content)
  }
})

test('a published ref that points at a missing ref is not a missing published ref', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  // The exact base is replaced by a symbolic ref whose target never existed. Git still has a ref of that name,
  // but the listing neither shows it nor warns about it, so only a question about the existence of the name
  // itself separates it from a store that never published a baseline at all.
  await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'symbolic-ref', 'refs/slices/S01/base', 'refs/slices/S01/dangling-target'
  ])
  const checkRefs = async () => (await sliceRefs(world)).filter((ref) => !ref.endsWith('/base'))
  const refsBefore = await checkRefs()
  assert.ok(refsBefore.length > 0, refsBefore.join())

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, [])
  assert.match(String(submitted.text), /符号引用|不能当作不存在/)
  // The historical path is for a ref that is proven absent; this one is there and unreadable, so the rebuilt
  // patch must never be what decides this Slice.
  assert.doesNotMatch(String(submitted.text), /重建出来的 patch/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  // Nothing was cleaned up: every check ref is still listed and the link still points where it did.
  assert.deepEqual(await checkRefs(), refsBefore)
  const target = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'symbolic-ref', 'refs/slices/S01/base'
  ])).trim()
  assert.equal(target, 'refs/slices/S01/dangling-target')
})

test('cleaning up one entry never deletes the published ref another entry still needs', async (t) => {
  // Two entries that do not wait for each other, so both can be worked on at the same time.
  const outline = outlineSlices().map((item) => ({ ...item, dependsOn: [] }))
  const world = await setupWorld(t, CONFIG, { outline })
  // Both designs are confirmed before anything in the work tree changes, so both baselines describe the same
  // content and one of those commits can stand in for the other without changing what a comparison sees.
  await startAndConfirm(world, 'S01')
  await startAndConfirm(world, 'S02')
  await toAccepted(world, t, { sliceId: 'S01', addend: 2, confirmed: true })
  await toAccepted(world, t, { sliceId: 'S02', addend: 2, confirmed: true })
  await commitAll(world.repo, '提交这一段')
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const shared = (await readModule(world.moduleDir)).slices[1].snapshots.base
  // The first entry's published anchor becomes a symbolic ref to the other entry's anchor, and it resolves to
  // the commit the first entry records: reading it is an ordinary answer, not a broken ref.
  await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'symbolic-ref', 'refs/slices/S01/base', 'refs/slices/S02/base'
  ])
  await patchModuleJson(world.moduleDir, (draft) => { draft.slices[0].snapshots.base = shared })
  const resolved = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'show-ref', '--verify', '--hash', 'refs/slices/S01/base'
  ])).trim()
  assert.equal(resolved, shared)
  const secondRefs = await sliceRefs(world, 'S02')
  assert.ok(secondRefs.includes('refs/slices/S02/base'), secondRefs.join())

  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '只提交这一段'
  }, EXEC)
  assert.equal(submitted.ok, true, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, ['S01'])
  assert.deepEqual((await readModule(world.moduleDir)).slices.map((item) => item.status), ['submitted', 'accepted'])
  // The registered entry keeps nothing: its own anchor, the link itself, and its check refs are all gone.
  assert.deepEqual(await sliceRefs(world, 'S01'), [])
  // The entry that was not registered still has every ref and every commit it had, so its own submission can
  // still be proved later.
  assert.deepEqual(await sliceRefs(world, 'S02'), secondRefs)
  assert.equal((await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'show-ref', '--verify', '--hash', 'refs/slices/S02/base'
  ])).trim(), shared)
  // And nothing was left pointing at what the link used to name.
  await assert.rejects(
    () => gitOutput(world.moduleDir, ['--git-dir', gitDir, 'symbolic-ref', '-q', 'refs/slices/S01/base']),
    '登记后不应当留下指向别处的链接'
  )
})

test('publishing a ref replaces the link of that name and never writes through it', async (t) => {
  const world = await setupWorld(t)
  const gitDir = snapshotDir(world.moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  // A commit of another entry, published under that entry's own names.
  const otherRoot = await tempDir(t)
  const otherRepo = await initRepo(join(otherRoot, 'repo'))
  await writeFileIn(otherRepo, 'src/moved.cpp', 'export const somethingElse = 1' + String.fromCharCode(10))
  await commitAll(otherRepo, '另一个版本')
  const other = await snapshotCommit({
    gitDir, workTree: otherRepo, sliceId: 'S02', paths: ['src/'], message: '另一个条目的快照'
  })
  await setRef(gitDir, 'refs/slices/S02/base', other.commit)
  await setRef(gitDir, 'refs/slices/S02/check-1', other.commit)
  // This entry's anchor is a link to that one: readable, and pointing at a ref this entry does not own.
  await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'symbolic-ref', 'refs/slices/S01/base', 'refs/slices/S02/base'
  ])

  // Publishing a brand new commit for this entry has to publish this name, not write through the link.
  const fresh = await snapshotCommit({
    gitDir, workTree: world.repo, sliceId: 'S01', paths: ['src/'], message: '新的发布'
  })
  assert.notEqual(fresh.commit, other.commit)
  const written = await setRef(gitDir, 'refs/slices/S01/base', fresh.commit)
  assert.equal(written.warning, null)

  // The other entry's anchor and check ref are exactly where they were: publishing this name must not have
  // written through the link into that entry's ref.
  assert.deepEqual(await sliceRefs(world, 'S02'), ['refs/slices/S02/base', 'refs/slices/S02/check-1'])
  assert.equal((await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'show-ref', '--verify', '--hash', 'refs/slices/S02/base'
  ])).trim(), other.commit)
  assert.equal((await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'show-ref', '--verify', '--hash', 'refs/slices/S02/check-1'
  ])).trim(), other.commit)
  // And this name is a direct ref of its own now, pointing at what was just published.
  await assert.rejects(
    () => gitOutput(world.moduleDir, ['--git-dir', gitDir, 'symbolic-ref', '-q', 'refs/slices/S01/base']),
    '发布之后这个名称不应当还是一个链接'
  )
  assert.equal((await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'show-ref', '--verify', '--hash', 'refs/slices/S01/base'
  ])).trim(), fresh.commit)
})

test('a damaged object is reported as unverifiable without an internal error', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const check = (await readModule(world.moduleDir)).slices[0].checks.at(-1)
  const blob = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'rev-parse', `${check.commit}:src/added.js`
  ])).trim()
  const loose = await looseObjectOf(world, blob)
  const raw = await readFile(loose)
  await chmod(loose, 0o644)
  await writeFile(loose, raw.subarray(0, Math.max(8, raw.length - 4)))
  const refsBefore = await sliceRefs(world)
  await commitAll(world.repo, '提交这一段')

  // The check itself degrades to "cannot be verified" instead of rejecting with a process-level error,
  // and the other evidence of the module is untouched.
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.deepEqual(submitted.ids, [])
  assert.match(String(submitted.text), /完整性检查|读不出来/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})
test('an object that reads fine but hashes to another id is not evidence', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { newFile: true })
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const check = (await readModule(world.moduleDir)).slices[0].checks.at(-1)
  const blob = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'rev-parse', `${check.commit}:src/added.js`
  ])).trim()
  const loose = await looseObjectOf(world, blob)
  const raw = await readFile(loose)
  const inflated = inflateSync(raw)
  const headerEnd = inflated.indexOf(0)
  // Same declared length, still valid compressed data, one byte of the content changed: git hands the bytes
  // back without a single complaint, so the only thing that can tell this is not the object the tree entry
  // names is recomputing the id from the bytes that came out.
  const body = Buffer.from(inflated.subarray(headerEnd + 1))
  const forged = Buffer.from(body)
  forged[0] = forged[0] === 101 ? 102 : 101
  const repacked = deflateSync(Buffer.concat([inflated.subarray(0, headerEnd + 1), forged]))
  await chmod(loose, 0o644)
  await writeFile(loose, repacked)
  const handed = await gitOutput(world.moduleDir, ['--git-dir', gitDir, 'cat-file', 'blob', blob])
  assert.equal(handed.length, body.length, '换过内容的正文长度不变')

  const looked = await blobId(gitDir, check.commit, 'src/added.js')
  assert.equal(looked.ok, false, JSON.stringify(looked))
  assert.match(String(looked.reason), /算出来的对象 ID/)

  await commitAll(world.repo, '提交这一段')
  const refsBefore = await sliceRefs(world)
  const submitted = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC)
  assert.equal(submitted.ok, false, submitted.text ?? submitted.reason)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
  assert.equal((await sliceRefs(world)).join(), refsBefore.join())
})

test('object integrity is not proven by loading the object through command output', async (t) => {
  const world = await setupWorld(t)
  const gitDir = snapshotDir(world.moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  // An incompressible object several megabytes long: a verification that carried every byte of it through
  // this process at once would have to hold all of it, and a verification that read it through the fixed
  // output buffer of a command would stop at the limit instead of judging the object.
  const big = randomBytes(4 * 1024 * 1024)
  await mkdir(join(world.repo, 'src'), { recursive: true })
  await writeFile(join(world.repo, 'src', 'big.bin'), big)
  const snapshot = await snapshotCommit({
    gitDir, workTree: world.repo, sliceId: 'S01', paths: ['src/'], message: '含大文件的快照'
  })
  const blob = (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'rev-parse', `${snapshot.commit}:src/big.bin`
  ])).trim()
  const looked = await blobId(gitDir, snapshot.commit, 'src/big.bin')
  assert.equal(looked.ok, true, JSON.stringify(looked))
  assert.equal(looked.blob, blob)

  // And the same verdict comes out for the same store when the object is read again, so nothing about the
  // answer depends on how large the content was.
  const again = await blobId(gitDir, snapshot.commit, 'src/big.bin')
  assert.deepEqual(again, looked)

  const source = await readFile('lib/slice-module/snapshot-git.js', 'utf8')
  const readerStart = source.indexOf('function streamObjectBody')
  const readerEnd = source.indexOf('async function verifyObjectOf', readerStart)
  assert.ok(readerStart > 0 && readerEnd > readerStart, '流式读取对象的函数应当还在')
  const reader = source.slice(readerStart, readerEnd)
  // The body arrives as chunks that are folded into a hash and dropped: no array of chunks, no buffer of
  // the whole object, and no command-output limit anywhere on this path.
  assert.ok(reader.includes("spawn('git'"), '对象的正文应当由子进程流式送出')
  assert.ok(reader.includes("createHash('sha1')"), '对象 ID 应当由正文的字节算出来')
  assert.ok(reader.includes('hash.update(chunk)'), '每一块正文都应当立刻进哈希')
  assert.equal(reader.includes('maxBuffer'), false, '流式读取不该带命令输出上限')
  assert.equal(/chunks\.push|chunks\s*=\s*\[/.test(reader), false, '正文不应当被收集起来')

  // The verification itself never asks a command for the whole object either: the only reads of a body go
  // through the streaming reader, and the type and length come from the object header alone.
  const checkerStart = source.indexOf('async function verifyObjectOf')
  const checkerEnd = source.indexOf('async function', checkerStart + 10)
  assert.ok(checkerStart > 0 && checkerEnd > checkerStart, '完整性校验函数应当还在')
  const checker = source.slice(checkerStart, checkerEnd)
  const headerReads = checker.split(String.fromCharCode(10))
    .filter((line) => /'cat-file'/.test(line))
    .map((line) => line.trim())
  assert.equal(headerReads.length, 2, headerReads.join(String.fromCharCode(10)))
  assert.ok(headerReads.every((line) => /'-t'|'-s'/.test(line)), headerReads.join(String.fromCharCode(10)))
  assert.ok(checker.includes('streamObjectBody'), '正文应当走流式读取')
  // Nothing here scans the rest of the store: a damaged object next to this one cannot make this object
  // unverifiable, which a repository-wide check would do.
  assert.equal(/fsck|--connectivity-only/.test(checker), false, '校验只针对这一个对象')
})

test('a check slot holding a non-object value stops only its own entry', async (t) => {
  const world = await setupWorld(t)
  await toAccepted(world, t, { sliceId: 'S01' })
  await toAccepted(world, t, { sliceId: 'S02', addend: 3 })
  const refsS01 = await sliceRefs(world, 'S01')
  const refsS02 = await sliceRefs(world, 'S02')
  assert.ok(refsS01.length > 0 && refsS02.length > 0)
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
  assert.equal((await sliceRefs(world, 'S01')).join(), refsS01.join())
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
