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
  snapshotDir,
  blobId,
  ensureSnapshotRepo,
  snapshotCommit
} from '../lib/slice-module/snapshot-git.js'
import { randomBytes } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'
import { holdModuleLock } from './helpers/dual-process.js'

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

/** Absolute path of one loose object in the private snapshot store. */
async function looseObjectOf(world, oid) {
  const gitDir = snapshotDir(world.moduleDir, 'main')
  const loose = join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2))
  assert.ok((await stat(loose)).isFile(), `快照库里的 ${oid} 应当是松散对象`)
  return loose
}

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
