import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { blobId, snapshotDir } from '../lib/slice-module/snapshot-git.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, gitOutput, initParams, initRepo, outlineSlices, reviewResult,
  tempDir, withFakeCodegraph, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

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

/** Ref names this Slice still has in the private snapshot store. */
async function sliceRefs(world, sliceId = 'S01') {
  const gitDir = snapshotDir(world.moduleDir, 'main')
  return (await gitOutput(world.moduleDir, [
    '--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/slices/' + sliceId + '/'
  ])).trim().split(String.fromCharCode(10)).filter((line) => line !== '')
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
