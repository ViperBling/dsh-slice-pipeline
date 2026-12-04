import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams,
  fakeTools,
  initParams,
  initRepo,
  outlineSlices,
  reviewFinding,
  reviewResult,
  tempDir,
  withFakeCodegraph,
  writeDelivery,
  writeFileIn,
  writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 3, dispatches: 30 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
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
  '#include <cstdint>',
  '',
  'int32_t Compute(int32_t value) {',
  '  const int32_t first = value + 1;',
  '  const int32_t second = first * 2;',
  '  const int32_t third = second - 3;',
  '  const int32_t fourth = third + 4;',
  '  const int32_t fifth = fourth * 5;',
  '  return fifth;',
  '}',
  '',
  'int32_t Other(int32_t value) {',
  '  const int32_t a = value;',
  '  const int32_t b = a + 1;',
  '  const int32_t c = b + 2;',
  '  return c;',
  '}',
  ''
]

async function setupWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', LOGIC.join('\n'))
  await writeFileIn(repo, 'src/api.h', '#pragma once\nstruct Api { int a; };\n')
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await writeFileIn(repo, 'docs/readme.md', '# readme\n')
  await writeFileIn(repo, 'tool/Tool.cs', 'public class Tool { }\n')
  await writeFileIn(repo, 'web/app.js', 'export function start() { return 1 }\n')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const tool = makeTool({ teams: board.teams, tools })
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
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, board, teams: board.teams, tools, tool }
}

async function writeDesign(moduleDir, sliceId, overrides = {}) {
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/', 'docs/', 'tool/', 'web/'],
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

async function startSlice(world) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.teams, started.designTaskId)
  await writeDesign(world.moduleDir, 'S01')
  await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  return confirmed
}

/** The change of the first implementation: three lines, so a tiny increment stays under the limit. */
const FIRST_CHANGES = {
  '  const int32_t fifth = fourth * 5;': '  const int32_t fifth = fourth * 6;',
  '  const int32_t fourth = third + 4;': '  const int32_t fourth = third + 5;',
  '  const int32_t third = second - 3;': '  const int32_t third = second - 4;'
}

/** Render the logic file with the given line replacements on top of the first changes. */
function logicWith(changes = {}) {
  const all = { ...FIRST_CHANGES, ...changes }
  return LOGIC.map((line) => all[line] ?? line).join('\n')
}

/** First implementation and check, so the Slice reaches `checked`. */
async function firstCheck(world) {
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(world.repo, 'src/logic.cpp', logicWith())
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/logic.cpp'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return implTaskId
}

/** First review round: one red finding, so a fix round opens and a second review round becomes possible. */
async function firstReviewWithFinding(world) {
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [reviewFinding({ severity: 'red', issue: '还有问题', triggerPath: '点一下就崩' })]
  }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return ingested
}

/** Fix the red finding and check again, so the Slice is `checked` for the second review. */
async function fixAndCheck(world, fixTaskId, change) {
  await claimTask(world.teams, fixTaskId)
  await change()
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/logic.cpp'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '修了' }]
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

/** Change one more line, without touching another file. */
async function smallChange(repo) {
  await writeFileIn(repo, 'src/logic.cpp', logicWith({
    '  const int32_t fifth = fourth * 5;': '  const int32_t fifth = fourth * 7;'
  }))
}

test('the second round only reviews the small increment', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: JSON.stringify({ symbol: 'Compute', callers: [] }), code: 0 } })
  const ingest = await firstReviewWithFinding(world)
  await fixAndCheck(world, ingest.fixTaskId, () => smallChange(world.repo))

  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.round, 2)
  assert.equal(second.scope, 'increment')
  assert.equal(second.checklistSize, 0)
  const packageText = await readFile(second.packagePath, 'utf8')
  assert.ok(packageText.includes('只审增量'))
  assert.ok(packageText.includes('## 1. 上一轮的问题和 Tasker 的答复'))
  assert.ok(packageText.includes('## 4. 接口变化判断'))
  assert.ok(packageText.includes('没有看出接口变化'))
  assert.ok(!packageText.includes('要逐个回答的问题'))
  const incrementPath = join(world.moduleDir, 'S01', 'S01-R1.patch')
  assert.ok((await readFile(incrementPath, 'utf8')).includes('fourth * 7'))
  const book = await readFile(second.taskBookPath, 'utf8')
  assert.ok(book.includes('这一轮只审增量'))

  await writeReview(second.resultPath, reviewResult({
    checklistSize: 0,
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改好了' }],
    findings: []
  }))
  const secondIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: second.resultPath
  }, EXEC)
  assert.equal(secondIngest.ok, true, secondIngest.text ?? secondIngest.reason)
  assert.equal(secondIngest.passed, true)
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].reviews[1].scope, 'increment')
})

test('an explicit full request wins over the increment', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const ingest = await firstReviewWithFinding(world)
  await fixAndCheck(world, ingest.fixTaskId, () => smallChange(world.repo))

  const second = await world.tool.execute({
    action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01', full: true
  }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'full')
  assert.equal(second.reason, '你要求全量')
})

test('an increment that touches a new file is reviewed in full', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const ingest = await firstReviewWithFinding(world)
  await fixAndCheck(world, ingest.fixTaskId, async () => {
    await writeFileIn(world.repo, 'src/extra.js', 'export const extra = 1\n')
  })
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/extra.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '修了' }]
  })
  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'full')
  assert.match(second.reason, /增量改到了之前没碰过的文件：src\/extra\.js/)
})

test('a big increment is reviewed in full', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const ingest = await firstReviewWithFinding(world)
  const big = Array.from({ length: 30 }, (_, index) => `  const int32_t line${index} = ${index};`)
  await fixAndCheck(world, ingest.fixTaskId, async () => {
    const lines = logicWith().split('\n')
    await writeFileIn(world.repo, 'src/logic.cpp', [...lines.slice(0, 3), ...big, ...lines.slice(3)].join('\n'))
  })
  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'full')
  assert.match(second.reason, /行的四成/)
})

test('an interface change with unknown callers is reviewed in full', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, {
    '*': { stdout: '{"callers":[]}', code: 0 },
    Compute: { stderr: 'CodeGraph not initialized\n', code: 1 }
  })
  const ingest = await firstReviewWithFinding(world)
  // Rename the function: a removed definition plus a rewritten one in the same file.
  await fixAndCheck(world, ingest.fixTaskId, async () => {
    const lines = logicWith().split('\n')
    await writeFileIn(world.repo, 'src/logic.cpp', lines.map((line) => (
      line.startsWith('int32_t Compute(') ? 'int32_t ComputeFixed(int32_t value) {' : line
    )).join('\n'))
  })
  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'full')
  assert.match(second.reason, /调用方数量拿不到/)
})
