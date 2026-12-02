import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectInterfaceChange } from '../lib/slice-module/review-pack.js'
import { callersAreUnknown } from '../lib/slice-module/review-actions.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, reviewFinding, reviewResult,
  tempDir, withFakeCodegraph, writeDelivery, writeFileIn, writeReview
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

test('interface-change detection follows the documented rules', () => {
  const header = [
    'diff --git a/src/api.h b/src/api.h',
    '--- a/src/api.h',
    '+++ b/src/api.h',
    '@@ -1 +1 @@',
    '-int32_t Compute(int32_t value);',
    '+int32_t Compute(int64_t value);'
  ].join('\n')
  assert.equal(detectInterfaceChange(header).changed, true)

  const shader = [
    'diff --git a/Shaders/Lit.shader b/Shaders/Lit.shader',
    '--- a/Shaders/Lit.shader',
    '+++ b/Shaders/Lit.shader',
    '@@ -1 +1 @@',
    '+cbuffer Params { float4 tint; };'
  ].join('\n')
  assert.equal(detectInterfaceChange(shader).changed, true)
  const shaderBody = [
    'diff --git a/Shaders/Lit.shader b/Shaders/Lit.shader',
    '--- a/Shaders/Lit.shader',
    '+++ b/Shaders/Lit.shader',
    '@@ -1 +1 @@',
    '+float4 tint = float4(1, 1, 1, 1);'
  ].join('\n')
  assert.equal(detectInterfaceChange(shaderBody).changed, false)

  const cs = [
    'diff --git a/tool/Tool.cs b/tool/Tool.cs',
    '--- a/tool/Tool.cs',
    '+++ b/tool/Tool.cs',
    '@@ -1 +1 @@',
    '+public void Refresh() { }'
  ].join('\n')
  assert.equal(detectInterfaceChange(cs).changed, true)
  const csPrivate = [
    'diff --git a/tool/Tool.cs b/tool/Tool.cs',
    '--- a/tool/Tool.cs',
    '+++ b/tool/Tool.cs',
    '@@ -1 +1 @@',
    '+private void Refresh() { }'
  ].join('\n')
  assert.equal(detectInterfaceChange(csPrivate).changed, false)

  const jsExport = [
    'diff --git a/web/app.js b/web/app.js',
    '--- a/web/app.js',
    '+++ b/web/app.js',
    '@@ -1 +1 @@',
    '-export function start() { return 1 }',
    '+function start() { return 2 }'
  ].join('\n')
  assert.equal(detectInterfaceChange(jsExport).changed, true)
  const jsBody = [
    'diff --git a/web/app.js b/web/app.js',
    '--- a/web/app.js',
    '+++ b/web/app.js',
    '@@ -1 +1 @@',
    '-  return 1',
    '+  return 2'
  ].join('\n')
  assert.equal(detectInterfaceChange(jsBody).changed, false)

  // A removed definition that comes back rewritten in the same file is an interface change.
  const renamed = [
    'diff --git a/src/logic.cpp b/src/logic.cpp',
    '--- a/src/logic.cpp',
    '+++ b/src/logic.cpp',
    '@@ -1,3 +1,3 @@',
    '-int32_t Compute(int32_t value) {',
    '+int32_t ComputeFixed(int32_t value) {',
    '   return value;',
    ' }'
  ].join('\n')
  const renamedResult = detectInterfaceChange(renamed)
  assert.equal(renamedResult.changed, true)
  assert.ok(renamedResult.symbols.includes('Compute'))

  // Only removals, no additions in that file: not an interface change by this rule.
  const onlyRemoved = [
    'diff --git a/src/logic.cpp b/src/logic.cpp',
    '--- a/src/logic.cpp',
    '+++ b/src/logic.cpp',
    '@@ -1,2 +1,1 @@',
    '-int32_t Compute(int32_t value) {',
    '-  return value;'
  ].join('\n')
  assert.equal(detectInterfaceChange(onlyRemoved).changed, false)
})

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

test('an interface change with few callers only reviews the increment', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, {
    '*': { stdout: '{"callers":[]}', code: 0 },
    Compute: { stdout: JSON.stringify({ symbol: 'Compute', callers: [{ name: 'Run', filePath: 'src/main.cpp', startLine: 3 }] }), code: 0 }
  })
  const ingest = await firstReviewWithFinding(world)
  await fixAndCheck(world, ingest.fixTaskId, async () => {
    await writeFileIn(world.repo, 'src/logic.cpp', logicWith().split('\n').map((line) => (
      line.startsWith('int32_t Compute(') ? 'int32_t ComputeFixed(int32_t value) {' : line
    )).join('\n'))
  })
  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'increment', String(second.reason))
  const packageText = await readFile(second.packagePath, 'utf8')
  assert.ok(packageText.includes('接口可能变了'))
})

test('an increment whose interface change has no recognizable symbols is reviewed in full', () => {
  const patch = [
    'diff --git a/web/app.js b/web/app.js',
    '--- a/web/app.js',
    '+++ b/web/app.js',
    '@@ -1,2 +1,1 @@',
    '-export const base = 1;',
    ' export function start() { return 1 }'
  ].join('\n')
  const result = detectInterfaceChange(patch)
  assert.equal(result.changed, true)
  // No function name can be derived from removing an exported constant.
  assert.deepEqual(result.symbols, [])
})

test('an interface change without usable symbols or with skipped lookups upgrades to full review', () => {
  assert.equal(callersAreUnknown({ symbols: [], truncated: false, callers: { results: [], skipped: [] } }), true)
  assert.equal(callersAreUnknown({
    symbols: ['Foo'],
    truncated: true,
    callers: { results: [{ symbol: 'Foo', ok: true, callers: [{ name: 'a', file: 'a.js', line: 1 }] }], skipped: [] }
  }), true)
  assert.equal(callersAreUnknown({
    symbols: ['Foo'],
    truncated: false,
    callers: { results: [{ symbol: 'Foo', ok: true, callers: [] }], skipped: ['Bar'] }
  }), true)
  assert.equal(callersAreUnknown({
    symbols: ['Foo'],
    truncated: false,
    callers: { results: [], skipped: [] }
  }), true)
  assert.equal(callersAreUnknown({
    symbols: ['Foo'],
    truncated: false,
    callers: { results: [{ symbol: 'Foo', ok: true, callers: [{ name: 'a', file: 'a.js', line: 1 }] }], skipped: [] }
  }), false)
})

test('a header-only change with no recognizable symbols upgrades the increment to a full review', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  const implTaskId = world.teams.listTasks().find((task) => task.subject.includes('实现')).id
  await claimTask(world.teams, implTaskId)
  await writeFileIn(world.repo, 'src/logic.cpp', logicWith())
  // The header is already touched in round one, so round two is not about a brand-new file.
  await writeFileIn(world.repo, 'src/api.h', '#pragma once\nstruct Api { int a; int b; };\n')
  await writeFileIn(world.repo, 'docs/readme.md', '# readme\n\n更一句说明。\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/logic.cpp', 'src/api.h', 'docs/readme.md']
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const ingest = await firstReviewWithFinding(world)
  await fixAndCheck(world, ingest.fixTaskId, async () => {
    await writeFileIn(world.repo, 'src/api.h', '#pragma once\nstruct Api { int a; float c; };\n')
  })
  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'full', String(second.reason))
  assert.match(second.reason, /调用方数量拿不到/)
})

test('the increment package fences its patch so Markdown inside it cannot end the block', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const ingest = await firstReviewWithFinding(world)
  await fixAndCheck(world, ingest.fixTaskId, () => smallChange(world.repo))
  const second = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(second.ok, true, second.text ?? second.reason)
  const packageText = await readFile(second.packagePath, 'utf8')
  assert.ok(packageText.includes('~~~diff'))
  assert.ok(!packageText.includes('```diff'))
})

test('the third increment review answers the re-opened issue of the first round', async (t) => {
  const world = await setupWorld(t)
  await startSlice(world)
  await firstCheck(world)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  const first = await firstReviewWithFinding(world)
  await fixAndCheck(world, first.fixTaskId, () => smallChange(world.repo))

  // Round two: the first problem is unresolved and a new one appears.
  const secondRender = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(secondRender.ok, true, secondRender.text ?? secondRender.reason)
  assert.equal(secondRender.scope, 'increment')
  await writeReview(secondRender.resultPath, reviewResult({
    checklistSize: secondRender.checklistSize,
    previous: [{ id: 'S01-R1-1', status: 'unresolved', evidence: '还是会崩' }],
    findings: [reviewFinding({ severity: 'red', issue: '多一次拷贝', triggerPath: '每次调用都拷' })]
  }))
  const secondIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: secondRender.resultPath
  }, EXEC)
  assert.equal(secondIngest.ok, true, secondIngest.text ?? secondIngest.reason)
  assert.deepEqual(secondIngest.fixListIds, ['S01-R1-1', 'S01-R2-1'])

  await claimTask(world.teams, secondIngest.fixTaskId)
  await writeFileIn(world.repo, 'src/logic.cpp', logicWith({
    '  const int32_t fifth = fourth * 5;': '  const int32_t fifth = fourth * 8;'
  }))
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/logic.cpp'],
    replies: [
      { id: 'S01-R1-1', result: 'fixed', how: '这次真修了' },
      { id: 'S01-R2-1', result: 'fixed', how: '去掉多余拷贝' }
    ]
  })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  // Round three: the package must carry both ids, including the one reopened from round one.
  const thirdRender = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(thirdRender.ok, true, thirdRender.text ?? thirdRender.reason)
  assert.equal(thirdRender.scope, 'increment')
  const packageText = await readFile(thirdRender.packagePath, 'utf8')
  assert.ok(packageText.includes('S01-R1-1'))
  assert.ok(packageText.includes('S01-R2-1'))
  await writeReview(thirdRender.resultPath, reviewResult({
    checklistSize: thirdRender.checklistSize,
    previous: [
      { id: 'S01-R1-1', status: 'resolved', evidence: '这次真修了' },
      { id: 'S01-R2-1', status: 'resolved', evidence: '拷贝去掉了' }
    ],
    findings: []
  }))
  const thirdIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: thirdRender.resultPath
  }, EXEC)
  assert.equal(thirdIngest.ok, true, thirdIngest.text ?? thirdIngest.reason)
  assert.equal(thirdIngest.passed, true)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'reviewed')
})
