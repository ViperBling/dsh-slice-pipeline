import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll,
  fakeAgentTeams,
  fakeTools,
  fileAgentTeams,
  initParams,
  initRepo,
  outlineSlices,
  reviewResult,
  tempDir,
  writeDelivery,
  writeFileIn,
  writeReview
} from './helpers/slice-module.js'
import {
  patchModule
} from './helpers/pending-check.js'
import { checkViewOf, readVerifiedPatch } from '../lib/slice-module/check-record.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
}

function makeTool({ teams, tools, jobs = null, config = CONFIG }) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    getJobs: jobs === null ? undefined : () => jobs,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

/** A repository with two functions, plus an initialised module and an approved two-slice outline. */
async function setupWorld(t, {
  design = {},
  build = [],
  tests = [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }],
  jobs = null,
  boardState = null
} = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 1;',
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  // A shared board state file is what makes the side effects of one run visible to a test that ran the
  // action in another process; the in-memory board is the default everywhere else.
  const board = boardState === null ? fakeAgentTeams() : fileAgentTeams(boardState)
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools, jobs })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build, tests }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  const task = board.teams.getTask(EXEC.agent, started.designTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: started.designTaskId, expectedRevision: task.revision, action: 'claim' })
  await writeFileIn(moduleDir, 'S01/design.md', '# 设计稿\n')
  await writeFile(join(moduleDir, 'S01/design.json'), `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: [],
    ...design
  }, null, 2)}\n`, 'utf8')
  await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, EXEC)
  await tool.execute({ action: 'design-confirm', moduleDir, sliceId: 'S01', userQuote: '按设计做' }, EXEC)
  const implTaskId = board.teams.listTasks().find((item) => item.subject.includes('实现')).id
  const implTask = board.teams.getTask(EXEC.agent, implTaskId)
  await board.teams.updateTask(EXEC.agent, { taskId: implTaskId, expectedRevision: implTask.revision, action: 'claim' })
  await writeFileIn(repo, 'src/logic.cpp', [
    '#include <cstdint>',
    '',
    'int32_t Compute(int32_t value) {',
    '  const int32_t first = value + 2;',
    '  const int32_t second = first * 2;',
    '  return second;',
    '}',
    ''
  ].join('\n'))
  await writeDelivery(resultPathOf(moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  return { root, repo, moduleDir, tool, teams: board.teams, tools }
}

function resultPathOf(moduleDir, sliceId = 'S01') {
  return join(moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
}

/** Run one check action in the foreground. */
async function runCheck(world) {
  return world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
}

/** Render one review round and write the result the Reviewer would hand back. */
async function reviewRound(world, body = {}) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize, ...body }))
  return rendered
}

/** Turn the last check of one Slice into the oldest shared-name shape, with the given record body. */
async function makeOldestRecord(world, sliceId, body) {
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const shared = join(world.moduleDir, sliceId, `check-${check.n}.json`)
  await writeFile(shared, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  await rm(check.checkFile, { force: true })
  await patchModule(world.moduleDir, (stored) => {
    const target = stored.slices[0]
    target.checks[0].checkFile = shared
    delete target.checks[0].runId
    delete target.checks[0].commit
    delete target.checks[0].patchSha256
    // A result handed out without its package count is the one case where the questions are rebuilt.
    if (Array.isArray(target.reviews) && target.reviews.length > 0) delete target.reviews[0].checklistSize
  })
  return shared
}

test('a blank patch path on an old shared record cannot pass as "no patch"', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const shared = await makeOldestRecord(world, 'S01', { n: 1, patchPath: '   ' })

  await assert.rejects(
    () => world.tool.execute({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
    }, EXEC),
    /空白的文本/,
    '写了空白 patchPath 的记录是坏登记，不是「没有 patch」'
  )
  // Nothing was taken in, and the record itself was not moved or rewritten.
  const after = await readModule(world.moduleDir)
  assert.equal(after.slices[0].reviews[0].ingestedAt ?? null, null)
  assert.equal(after.slices[0].status, 'reviewing')
  assert.ok(JSON.parse(await readFile(shared, 'utf8')).patchPath.trim() === '')
})

test('a module anchor that is not text is damage, not an unregistered field', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const slice = (await readModule(world.moduleDir)).slices[0]
  await makeOldestRecord(world, 'S01', { n: 1 })
  // The record registers nothing at all, but the module slot holds a number where a commit id belongs:
  // that is somebody's broken value, not a field that was never written.
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].commit = 42 })

  const error = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '坏模块锚不能当成没有登记')
  assert.match(String(error.message), /不是文本/)
  // The module-side field is named as the module's, so nobody looks for it in the record file.
  assert.match(String(error.message), /模块里第 1 次检查/)
  assert.equal(typeof slice.checks.at(-1).n, 'number')
})

test('a record under a linked parent directory is refused even when the leaf is a plain file', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const original = await readFile(check.checkFile, 'utf8')
  // A directory inside the Slice that points somewhere else, holding a perfectly good copy of the record.
  const outside = await tempDir(t, 'outside-')
  await writeFile(join(outside, basename(check.checkFile)), original, 'utf8')
  const link = join(world.moduleDir, 'S01', 'restore')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建目录链接（${error?.code ?? '未知错误'}）`)
    return
  }
  const throughLink = join(link, basename(check.checkFile))
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].status = 'accepted'
    stored.slices[0].checks[0].checkFile = throughLink
  })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '父目录链接不能把记录读到 Slice 之外')
  const message = String(error.message)
  assert.match(message, /Slice 目录之外/)
  assert.match(message, /普通文件|链接/)
  // The outside copy is untouched and the Slice did not move on.
  assert.equal(await readFile(join(outside, basename(check.checkFile)), 'utf8'), original)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a record whose parent directory link is dangling is not a missing record', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const outside = await tempDir(t, 'gone-')
  const link = join(world.moduleDir, 'S01', 'restore')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建目录链接（${error?.code ?? '未知错误'}）`)
    return
  }
  await rm(outside, { recursive: true, force: true })
  const throughLink = join(link, basename(check.checkFile))
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].status = 'accepted'
    stored.slices[0].checks[0].checkFile = throughLink
  })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '父目录链接悬空时不能当成普通缺文件')
  const message = String(error.message)
  assert.match(message, /链接/)
  // The link is answered about as a link: this path is not offered as a place to put the record back.
  assert.ok(!message.includes(`放回 ${throughLink}`), message)
  assert.ok(!message.includes(`原始记录放回 ${throughLink}`), message)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('a directory whose name starts with two dots is still a directory that can point outside', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  // A legal directory name that merely starts with `..`: it is not a parent segment, so it has to be
  // walked like any other directory - and this one is a link to a directory outside the Slice that does
  // not hold the record.
  const outside = await tempDir(t, 'restore-')
  const link = join(world.moduleDir, 'S01', '..restore')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`这个平台不允许普通用户建目录链接（${error?.code ?? '未知错误'}）`)
    return
  }
  const throughLink = join(link, basename(check.checkFile))
  await patchModule(world.moduleDir, (stored) => {
    stored.slices[0].status = 'accepted'
    stored.slices[0].checks[0].checkFile = throughLink
  })

  const error = await world.tool.execute({
    action: 'submitted', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '提交了'
  }, EXEC).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '父目录链接指向外部时不能当成普通缺文件')
  const message = String(error.message)
  assert.match(message, /链接/)
  // The link is answered about as a link: neither the outside directory nor the linked path may be offered
  // as a place to put the record back.
  assert.ok(!message.includes(`放回 ${throughLink}`), message)
  assert.ok(!message.includes(`原始记录放回 ${throughLink}`), message)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'accepted')
})

test('an old record left under the shared name is never read as the new check', async (t) => {
  const world = await setupWorld(t)
  const shared = join(world.moduleDir, 'S01', 'check-1.json')
  // A record of an earlier run, left behind under the name every run used to write.
  await writeFile(shared, `${JSON.stringify({
    n: 1, runId: 'old-run', at: '2026-02-03T04:00:00.000Z', passed: false, failures: ['旧记录的失败']
  }, null, 2)}\n`, 'utf8')

  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const stored = await readModule(world.moduleDir)
  const check = stored.slices[0].checks[0]
  // The module names its own record, so the shared file cannot stand in for this check.
  assert.notEqual(check.runId, 'old-run')
  assert.ok(check.checkFile.endsWith(`check-1.${check.runId}.json`), check.checkFile)
  assert.equal(checked.checkFile, check.checkFile)
  // A review round reads the record the module names; reading the old one would be refused.
  const rendered = await reviewRound(world)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // The old file is left exactly as it was: nothing rewrites the evidence of another run.
  assert.equal(JSON.parse(await readFile(shared, 'utf8')).runId, 'old-run')
})

test('a private record name with no run mark on either side is not an old record', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const { runId: fileRun, ...bareRecord } = record
  await writeFile(check.checkFile, `${JSON.stringify({ ...bareRecord, n: 1 }, null, 2)}\n`, 'utf8')
  await patchModule(world.moduleDir, (stored) => { delete stored.slices[0].checks[0].runId })
  assert.equal(typeof fileRun, 'string')

  await assert.rejects(
    () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /私有记录名/
  )
})

test('a run mark that is not a usable string is refused instead of being read as no mark', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  for (const broken of [42, { a: 1 }, '   ']) {
    await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].runId = broken })
    await assert.rejects(
      () => world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
      /运行标记/,
      `坏的运行标记 ${JSON.stringify(broken)} 不能被当成没有标记`
    )
  }
})

test('a record an older version wrote under the shared name with a run mark is read, with the migration spelled out', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const sharedPath = join(world.moduleDir, 'S01', 'check-1.json')
  // The shape an earlier version wrote: a run mark on the entry and on the record, but the file under the
  // shared name of its check number.
  await patchModule(world.moduleDir, (stored) => { stored.slices[0].checks[0].checkFile = sharedPath })

  // The limited compatibility case is still a checked one: a pair whose marks disagree is refused.
  await writeFile(sharedPath, `${JSON.stringify({ ...record, runId: 'another-run' }, null, 2)}
`, 'utf8')
  await assert.rejects(
    () => world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC),
    /不是同一次运行|运行标记/
  )

  // With the marks agreeing the old shape is read, the report is written from it, and the migration steps
  // reach the person reading the result instead of being generated and dropped.
  await writeFile(sharedPath, `${JSON.stringify(record, null, 2)}
`, 'utf8')
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.match(String(reported.text), /旧写法/)
  assert.ok(String(reported.text).includes(sharedPath), String(reported.text))
  assert.match(String(reported.text), /check-1\./)
})

test('a modern record that lost its anchor is refused instead of counting as old data', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks.at(-1)
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  const { snapshot, ...withoutSnapshot } = record
  assert.equal(typeof snapshot, 'string')
  await writeFile(check.checkFile, `${JSON.stringify(withoutSnapshot, null, 2)}
`, 'utf8')

  // The record exists, the digest is intact, and only the snapshot is gone: that is a damaged modern
  // record, not an old one without a patch, so the reader must stop.
  const error = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
    .then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '记录少了 snapshot 时必须停下')
  assert.match(String(error.message), /没有记 snapshot/)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')

  // The same guard covers a module entry that lost its commit: asked directly, the reader refuses it
  // instead of falling through to the "old data has no patch" branch.
  const view = checkViewOf(slice, { ...check, commit: '' }, record)
  const direct = await readVerifiedPatch({ sliceId: 'S01', status: 'reviewed', view, checkFilePath: check.checkFile })
    .then(() => null, (thrown) => thrown)
  assert.ok(direct !== null, '模块条目少了 commit 时也必须停下')
  assert.match(String(direct.message), /没有记第 1 次检查的快照 commit/)
})

test('an early record with no run mark but with real anchors is read, and the notice says it is history', async (t) => {
  const world = await setupWorld(t)
  const checked = await runCheck(world)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRound(world)
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const sliceDir = join(world.moduleDir, 'S01')
  const slice = (await readModule(world.moduleDir)).slices[0]
  const check = slice.checks[0]
  const record = JSON.parse(await readFile(check.checkFile, 'utf8'))
  assert.equal(typeof record.snapshot, 'string')
  assert.equal(typeof record.patchSha256, 'string')

  // The shape an early release wrote: one shared JSON, no run mark anywhere, but the commit, the snapshot
  // and both digests really were published. This is history to be read, not damage to be refused.
  const shared = join(sliceDir, 'check-1.json')
  const { runId: fileRun, ...history } = record
  assert.equal(typeof fileRun, 'string')
  await writeFile(shared, `${JSON.stringify(history, null, 2)}\n`, 'utf8')
  await patchModule(world.moduleDir, (stored) => {
    delete stored.slices[0].checks[0].runId
    stored.slices[0].checks[0].checkFile = shared
  })

  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  // Read, yes; silent, no. The notice names the file that was really read.
  assert.match(String(reported.text), /旧写法/)
  assert.ok(String(reported.text).includes(shared), String(reported.text))

  // The bytes are still checked against the module digest: swapping the patch under the historical record
  // is refused by the same anchored reader, not accepted because the shape is old.
  const swapped = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', ''].join(String.fromCharCode(10))
  await writeFile(record.patchPath, swapped, 'latin1')
  const after = (await readModule(world.moduleDir)).slices[0]
  const refused = await readVerifiedPatch({
    sliceId: 'S01', status: after.status, view: checkViewOf(after, after.checks[0], history), checkFilePath: shared
  }).then(() => null, (thrown) => thrown)
  assert.ok(refused !== null, '换掉 patch 字节必须被拒')
  assert.match(String(refused.message), /摘要|对不上/)
})
