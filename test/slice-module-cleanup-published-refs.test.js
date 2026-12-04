import test from 'node:test'
import assert from 'node:assert/strict'
import { rm, stat, writeFile, readFile } from 'node:fs/promises'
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
  ensureSnapshotRepo,
  setRef,
  snapshotCommit,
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
