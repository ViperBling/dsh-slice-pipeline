/**
 * The standards a child agent is told to read. The review standard is a setting, so the task book and
 * the review package have to name the file the setting points at instead of a hard-coded default; a
 * file that is not there is still named so the Reviewer can report it. The Tasker already reads the
 * delivery rules, and the writing rules belong next to them. The code standard is the judgement both
 * sides share: the Tasker writes by it and the Reviewer judges by it, so it has to be in both books.
 *
 * The resolution here is the call `review-render` makes (`resolveDocPath` with the shipped default and
 * the old aliases), so a broken default path fails this file instead of only the live flow. The
 * diagram standard is checked through a real `slice-start`, because the only proof that
 * `modules.diagrams.standardPath` works is the task book file the action writes.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_REVIEW_STANDARD_PATH, LEGACY_REVIEW_STANDARD_ALIASES } from '../lib/config.js'
import { resolveDocPath } from '../lib/paths.js'
import { renderIncrementPackage, renderReviewPackage } from '../lib/slice-module/review-pack.js'
import { designTaskBookPathOf } from '../lib/slice-module/slice-actions.js'
import {
  designerPrompt, dispatchHint, externalDesignerPrompt, externalReviewerPrompt, fixPrompt, reviewerPrompt,
  resolveRoleTool, taskerPrompt
} from '../lib/slice-module/taskbook.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, tempDir, writeDelivery, writeFileIn
} from './helpers/slice-module.js'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ROOT = PLUGIN_ROOT.replace(/[\\/]+$/, '')
const EXEC = { agent: { id: 'lead-1' } }
const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } }
}

/** The module and Slice every task book of this file is rendered for. */
const MODULE = {
  contract: { goal: '状态文件读写', nonGoals: [], acceptance: [], decisions: [] },
  workspaces: { main: { name: 'main', vcs: 'git', root: '/repo' } },
  slices: []
}
const SLICE = {
  id: 'S01',
  title: '状态文件',
  workspace: 'main',
  scope: ['src/'],
  acceptance: ['读写都对'],
  design: { focus: 'plugin-dev', risks: [], reviewTier: 'standard' },
  parts: []
}
const FOCUS = { key: 'plugin-dev', title: '插件开发', tier: 'standard', path: `${ROOT}/lib/slice-module/focus/plugin-dev.md` }

/** Resolve the review standard the way `review-render` does. */
function reviewStandardOf(value) {
  return resolveDocPath(value, {
    defaultPath: DEFAULT_REVIEW_STANDARD_PATH,
    aliases: LEGACY_REVIEW_STANDARD_ALIASES,
    pluginRoot: PLUGIN_ROOT,
    legacyBase: join(PLUGIN_ROOT, 'skills', 'slice-pipeline')
  })
}

/** Slashes of a path, the way `resolveDocPath` returns them. */
function slash(value) {
  return String(value).replaceAll('\\', '/')
}

test('the built-in Reviewer task book and the package name the review standard of the setting', async () => {
  const custom = join(PLUGIN_ROOT, 'docs', 'review', 'our-own-standard.md')
  const standard = await reviewStandardOf(custom)
  assert.equal(standard.path, slash(custom))
  assert.equal(standard.exists, false)
  const expected = `- 审查标准（用户设定）：\`${slash(custom)}\`（缺失，请报告这个路径）`

  const text = reviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'T1',
    pluginRoot: PLUGIN_ROOT,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: standard.path,
    standardExists: standard.exists,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    resultPath: '/module/S01/S01-R1-result.json',
    scope: SLICE.scope,
    reason: '这一段的首轮'
  })
  assert.ok(text.includes(expected), text)
  // The reading order the Reviewer has to follow keeps the standard before the focus file.
  const lines = text.split('\n')
  assert.ok(lines.indexOf(expected) > lines.indexOf(`- 共用审查规则：\`${ROOT}/lib/slice-module/focus/common.md\``))
  assert.ok(lines.indexOf(expected) < lines.indexOf(`- 这一段的侧重：\`${FOCUS.path}\``))

  const packageText = renderReviewPackage({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    partText: '',
    focus: FOCUS,
    rules: [],
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: standard.path,
    standardExists: standard.exists,
    checkRecord: { passed: true, failures: [] },
    patchText: '',
    patchPath: '/module/S01/S01-R1-full.patch',
    patchStats: { files: [] },
    callers: { results: [] },
    previousIssues: [],
    reason: '这一段的首轮'
  })
  // The package names the same file as the book, with the same "missing" note when nobody can open it.
  assert.ok(packageText.text.includes(
    `- 审查标准（用户设定）：\`${slash(custom)}\`（缺失，请报告这个路径），请先读。`
  ), packageText.text)

  // The shipped default is a real file, and it is the path the task book names when nothing is set.
  const shipped = await reviewStandardOf(DEFAULT_REVIEW_STANDARD_PATH)
  assert.equal(shipped.exists, true)
  assert.equal(shipped.path, slash(join(PLUGIN_ROOT, DEFAULT_REVIEW_STANDARD_PATH)))
  const defaultText = reviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'T1',
    pluginRoot: PLUGIN_ROOT,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: shipped.path,
    standardExists: shipped.exists,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    resultPath: '/module/S01/S01-R1-result.json',
    scope: SLICE.scope,
    reason: '这一段的首轮'
  })
  assert.ok(defaultText.includes(`- 审查标准（用户设定）：\`${shipped.path}\``))
  assert.ok(!defaultText.includes('（缺失，请报告这个路径）'))
})

test('the external Reviewer task book names the same review standard', async () => {
  const custom = join(PLUGIN_ROOT, 'docs', 'review', 'our-own-standard.md')
  const standard = await reviewStandardOf(custom)
  const text = externalReviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    pluginRoot: PLUGIN_ROOT,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: standard.path,
    standardExists: standard.exists,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    scope: SLICE.scope,
    reason: '这一段的首轮'
  })
  assert.ok(text.includes(`- 审查标准（用户设定）：\`${slash(custom)}\`（缺失，请报告这个路径）`), text)
  const shipped = await reviewStandardOf(DEFAULT_REVIEW_STANDARD_PATH)
  const defaultText = externalReviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    pluginRoot: PLUGIN_ROOT,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: shipped.path,
    standardExists: shipped.exists,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    scope: SLICE.scope,
    reason: '这一段的首轮'
  })
  assert.ok(defaultText.includes(`- 审查标准（用户设定）：\`${shipped.path}\``))
})

test('the Tasker task book names the writing standard next to the delivery rules', () => {
  const text = taskerPrompt({
    module: MODULE,
    slice: SLICE,
    moduleDir: '/module',
    sliceDir: '/module/S01',
    implTaskId: 'T1',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: '2026-02-03',
    resultPath: '/module/S01/results/S01-impl.json',
    moduleCl: null,
    codeExtensions: [],
    pluginRoot: PLUGIN_ROOT
  })
  const delivery = `- \`${ROOT}/docs/patch-delivery/standard.md\`：代码放在哪个文件、新建还是追加、include 怎么排序。`
  const plainLanguage = `- \`${ROOT}/docs/shared/plain-language.md\`：给用户看的文字怎么写。`
  assert.ok(text.includes(plainLanguage), text)
  const lines = text.split('\n')
  assert.ok(lines.indexOf(plainLanguage) > lines.indexOf(delivery))
})

test('the Tasker task book names the code standard, and the file it names is there', () => {
  const text = taskerPrompt({
    module: MODULE,
    slice: SLICE,
    moduleDir: '/module',
    sliceDir: '/module/S01',
    implTaskId: 'T1',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: '2026-02-03',
    resultPath: '/module/S01/results/S01-impl.json',
    moduleCl: null,
    codeExtensions: [],
    pluginRoot: PLUGIN_ROOT
  })
  const delivery = `- \`${ROOT}/docs/patch-delivery/standard.md\`：代码放在哪个文件、新建还是追加、include 怎么排序。`
  const coding = `- \`${ROOT}/docs/coding/standard.md\`：设计原则、架构简洁、性能、diff 段序和交付要求；写代码前读 2–5 节，交付前读 6–8 节。`
  const plainLanguage = `- \`${ROOT}/docs/shared/plain-language.md\`：给用户看的文字怎么写。`
  assert.ok(text.includes(coding), text)
  // The code standard sits between the delivery rules it sharpens and the writing rules that follow.
  const lines = text.split('\n')
  assert.ok(lines.indexOf(coding) > lines.indexOf(delivery))
  assert.ok(lines.indexOf(coding) < lines.indexOf(plainLanguage))
  assert.ok(existsSync(join(ROOT, 'docs', 'coding', 'standard.md')))
})

test('both Reviewer task books name the code standard they judge architecture and performance by', () => {
  const builtIn = reviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'T1',
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    resultPath: '/module/S01/S01-R1-result.json',
    scope: SLICE.scope,
    reason: '这一段的首轮',
    pluginRoot: PLUGIN_ROOT
  })
  const external = externalReviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    scope: SLICE.scope,
    reason: '这一段的首轮',
    pluginRoot: PLUGIN_ROOT
  })
  const expected = `- 代码编写标准：\`${ROOT}/docs/coding/standard.md\`（判断架构/性能/交付纪律时以此为准）`
  for (const text of [builtIn, external]) {
    assert.ok(text.includes(expected), text)
    const lines = text.split('\n')
    const reviewStandard = lines.findIndex((line) => line.startsWith('- 审查标准（用户设定）：'))
    // It comes right after the review standard, so the two standards read as one block.
    assert.equal(lines.indexOf(expected), reviewStandard + 1)
    assert.ok(lines.indexOf(expected) < lines.findIndex((line) => line.startsWith('- 这一段的侧重：')))
  }
  // The increment round reads the same standard: its package is the only material of that round.
  const increment = renderIncrementPackage({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 2,
    focus: FOCUS,
    incrementText: '',
    patchStats: { files: [] },
    patchPath: '/module/S01/S01-R2-increment.patch',
    checkRecord: { passed: true, failures: [] },
    callers: { results: [] },
    previousIssues: [],
    interfaceChange: { changed: false },
    reason: '只改了上一轮的问题',
    standardPath: `${ROOT}/docs/review/review-standard.md`
  })
  assert.ok(increment.text.includes(
    `- 审查标准（用户设定）：\`${ROOT}/docs/review/review-standard.md\`，请先读。`
  ), increment.text)

  // A plugin directory without the file is still named, so the Reviewer can report the path.
  const missing = reviewerPrompt({
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'T1',
    commonPath: '/nowhere/lib/slice-module/focus/common.md',
    standardPath: '/nowhere/docs/review/review-standard.md',
    standardExists: false,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    resultPath: '/module/S01/S01-R1-result.json',
    scope: SLICE.scope,
    reason: '这一段的首轮',
    pluginRoot: '/nowhere'
  })
  assert.ok(missing.includes(
    '- 代码编写标准：`/nowhere/docs/coding/standard.md`（缺失，请报告这个路径）（判断架构/性能/交付纪律时以此为准）'
  ), missing)
})

test('a configured diagram standard is the file the Designer task book names', async (t) => {
  const shipped = `- ${ROOT}/docs/diagrams/standard.md（要画图时的规矩）`
  const book = {
    module: MODULE, slice: SLICE, pluginRoot: ROOT, sliceDir: '/module/S01', codeExtensions: []
  }
  // Nothing configured: both Designer books name the shipped file.
  assert.ok(designerPrompt({ ...book, designTaskId: 'T1' }).includes(shipped))
  assert.ok(externalDesignerPrompt(book).includes(shipped))

  const custom = join(PLUGIN_ROOT, 'docs', 'diagrams', 'our-own-standard.md')
  const resolved = await resolveDocPath(custom, { defaultPath: 'docs/diagrams/standard.md', pluginRoot: PLUGIN_ROOT })
  assert.equal(resolved.path, slash(custom))
  assert.equal(resolved.exists, false)
  const expected = `- ${slash(custom)}（要画图时的规矩）（缺失，请报告这个路径）`
  assert.ok(designerPrompt({ ...book, designTaskId: 'T1', standardPaths: { diagrams: resolved } }).includes(expected))
  assert.ok(externalDesignerPrompt({ ...book, standardPaths: { diagrams: resolved } }).includes(expected))

  // A setting that points at a file which is there is named without the "missing" note.
  const real = await resolveDocPath(join(PLUGIN_ROOT, 'docs', 'shared', 'plain-language.md'), {
    defaultPath: 'docs/diagrams/standard.md', pluginRoot: PLUGIN_ROOT
  })
  assert.equal(real.exists, true)
  const diagramLine = designerPrompt({ ...book, designTaskId: 'T1', standardPaths: { diagrams: real } })
    .split('\n')
    .find((line) => line.includes('（要画图时的规矩）'))
  assert.equal(diagramLine, `- ${slash(real.path)}（要画图时的规矩）`)

  // The setting only counts when `slice-start` reads it: the file it writes is the proof.
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...CONFIG, modules: { diagrams: { standardPath: slash(custom) } } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  await tool.execute(initParams(moduleDir, repo), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const written = await readFile(designTaskBookPathOf(moduleDir, 'S01'), 'utf8')
  assert.ok(written.includes(expected), written)
})

test('a relative diagram standard path is resolved instead of breaking slice-start', async (t) => {
  // The crash this guards against: with a relative path that is not under the plugin root,
  // `diagramStandardOf` left out `legacyBase`, so the legacy fallback inside `resolveDocPath` resolved
  // undefined and `slice-start` threw ERR_INVALID_ARG_TYPE instead of writing a task book.
  const relative = 'docs/diagrams/custom.md'
  assert.equal(existsSync(join(ROOT, ...relative.split('/'))), false)
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...CONFIG, modules: { diagrams: { standardPath: relative } } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  await tool.execute(initParams(moduleDir, repo), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  // The setting is a path, so the book names the path it resolved to (plugin root + the relative one),
  // in the slash form every resolved document path comes back in.
  const expected = `- ${slash(join(ROOT, ...relative.split('/')))}（要画图时的规矩）（缺失，请报告这个路径）`
  const written = await readFile(designTaskBookPathOf(moduleDir, 'S01'), 'utf8')
  assert.ok(written.includes(expected), written)
  // Nothing is dropped silently: a path nobody could find leaves no warning, and the returned list exists.
  assert.deepEqual(started.warnings, [])
  // A setting that holds content instead of a path falls back to the shipped file and says so instead of
  // dropping the warning `resolveDocPath` returned.
  const contentTool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({ ...CONFIG, modules: { diagrams: { standardPath: '# 图规则\n先画时序图' } } }),
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  const restarted = await contentTool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(restarted.ok, true, restarted.text ?? restarted.reason)
  assert.equal(restarted.warnings.length, 1, JSON.stringify(restarted.warnings))
  assert.match(restarted.warnings[0], /内容型配置/)
  assert.ok(restarted.text.includes(`提醒：${restarted.warnings[0]}`), restarted.text)
  // The book falls back to the shipped file the warning named, without the "missing" note.
  const fallback = await readFile(designTaskBookPathOf(moduleDir, 'S01'), 'utf8')
  assert.ok(fallback.includes(`- ${slash(join(ROOT, 'docs', 'diagrams', 'standard.md'))}（要画图时的规矩）`), fallback)
  assert.ok(!fallback.includes('（缺失，请报告这个路径）'), fallback)
})

test('both Designer task books name the code standard the design has to answer for', () => {
  const book = {
    module: MODULE, slice: SLICE, pluginRoot: ROOT, sliceDir: '/module/S01', codeExtensions: []
  }
  const expected = `- 代码编写标准：\`${ROOT}/docs/coding/standard.md\`（第 3–4 节：架构简洁、性能；`
    + '设计稿里要写清接口边界和性能影响，判据以这份为准）'
  for (const text of [designerPrompt({ ...book, designTaskId: 'T1' }), externalDesignerPrompt(book)]) {
    assert.ok(text.includes(expected), text)
    // It sits in the reading list, after the diagram rules and before the design guide that expands it.
    const lines = text.split('\n')
    assert.ok(lines.indexOf(expected) > lines.findIndex((line) => line.includes('（要画图时的规矩）')), text)
    assert.ok(lines.indexOf(expected) < lines.findIndex((line) => line.includes('designer-guide.md')), text)
  }
  assert.ok(existsSync(join(ROOT, 'docs', 'coding', 'standard.md')))
})

test('a fix task book repeats the standard paths, because the round starts without the old context', () => {
  const base = {
    module: MODULE,
    slice: SLICE,
    moduleDir: '/module',
    sliceDir: '/module/S01',
    fixTaskId: 'T1',
    round: 2,
    issuesPath: '/module/S01/S01-R1-issues.json',
    issues: [],
    implTaskBookPath: '/module/S01/tasks/S01-impl.md',
    resultPath: '/module/S01/tasks/S01-R2-result.json',
    scope: SLICE.scope
  }
  // A `pluginRoot` the caller passes is the one the book names: this is what `prepareFixRound` hands over.
  const named = fixPrompt({ ...base, pluginRoot: '/other/plugin' })
  assert.ok(named.includes('- 代码标准：`/other/plugin/docs/coding/standard.md`'), named)
  // Without a parameter the book still names the installation this file ships in, so the lines never vanish.
  const text = fixPrompt(base)
  const expected = `- 代码标准：\`${ROOT}/docs/coding/standard.md\`（第 2–5 节写代码时看、第 6–8 节交付前看）；`
    + `交付规范：\`${ROOT}/docs/patch-delivery/standard.md\`。`
  assert.ok(text.includes(expected), text)
  assert.ok(existsSync(join(ROOT, 'docs', 'coding', 'standard.md')))
})

test('an unset review standard leaves the line out instead of printing empty backticks', () => {
  const book = {
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'T1',
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    resultPath: '/module/S01/S01-R1-result.json',
    scope: SLICE.scope,
    reason: '这一段的首轮',
    pluginRoot: PLUGIN_ROOT
  }
  for (const text of [reviewerPrompt(book), externalReviewerPrompt(book)]) {
    assert.ok(!text.includes('审查标准（用户设定）'), text)
    assert.ok(!text.includes('审查标准（用户设定）：``'), text)
    // The rest of the reading list is still there, so only the empty line was dropped.
    assert.ok(text.includes(`- 共用审查规则：\`${ROOT}/lib/slice-module/focus/common.md\``), text)
  }
  // The package drops it for the same reason, and still names the code standard.
  for (const render of [renderReviewPackage, renderIncrementPackage]) {
    const { text } = render({
      module: MODULE,
      slice: SLICE,
      partId: 'S01',
      round: 2,
      partText: '',
      focus: FOCUS,
      rules: [],
      commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
      checkRecord: { passed: true, failures: [] },
      patchText: '',
      patchPath: '/module/S01/S01-R2-full.patch',
      patchStats: { files: [] },
      callers: { results: [] },
      previousIssues: [],
      interfaceChange: { changed: false },
      reason: '这一段的首轮',
      pluginRoot: PLUGIN_ROOT
    })
    assert.ok(!text.includes('审查标准（用户设定）'), text)
    assert.ok(text.includes(`- 代码编写标准：\`${ROOT}/docs/coding/standard.md\`，请先读；`), text)
  }
})

test('a waived slice hands the standard to the Lead who writes the design instead', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => CONFIG,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  await tool.execute(initParams(moduleDir, repo), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  const started = await tool.execute({
    action: 'slice-start', moduleDir, sliceId: 'S01', waiveDesign: true, userQuote: '这一片不用设计'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(started.waived, true)
  const standard = `${ROOT}/docs/coding/standard.md`
  assert.ok(started.text.includes(standard), started.text)
  assert.ok(started.designMdTemplate.includes(standard), started.designMdTemplate)
})

/**
 * A whole world for one review round: a repository, a module with an approved outline, and the canonical
 * tool wired to the fake board and the settings the test wants.
 * @param t - node:test context
 * @param config - the plugin settings the actions read
 * @returns `{ repo, moduleDir, tool, board }`
 */
async function reviewWorld(t, config) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.js', 'export const compute = (value) => value + 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  await tool.execute(initParams(moduleDir, repo), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { repo, moduleDir, tool, board }
}

/** Claim the newest board task whose subject contains the word, the way a child agent does. */
async function claimTask(board, word) {
  const taskId = board.teams.listTasks().filter((task) => task.subject.includes(word)).pop().id
  const task = board.teams.getTask(EXEC.agent, taskId)
  if (task.status === 'pending') {
    await board.teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
  }
}

/** Run S01 through design, implementation and one passing check, so a review round can be rendered. */
async function designImplementCheck(world) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.board, '设计')
  await writeFileIn(world.moduleDir, 'S01/design.md', '# 设计稿\n')
  await writeFile(join(world.moduleDir, 'S01', 'design.json'), `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: []
  }, null, 2)}\n`, 'utf8')
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  await claimTask(world.board, '实现')
  await writeFileIn(world.repo, 'src/logic.js', 'export const compute = (value) => value + 2\n')
  const resultPath = join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
  await writeDelivery(resultPath, { filesTouched: ['src/logic.js'] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

test('a real review-render writes the configured standards into the book and the package', async (t) => {
  // An absolute path nobody can open: the Reviewer has to read the file the setting names and report it.
  const custom = join(PLUGIN_ROOT, 'docs', 'review', 'our-own-standard.md')
  const world = await reviewWorld(t, { ...CONFIG, reviewStandard: custom })
  await designImplementCheck(world)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const book = await readFile(rendered.taskBookPath, 'utf8')
  const pack = await readFile(rendered.packagePath, 'utf8')
  // Both written files name the setting, and both say it is missing instead of hiding it.
  const standard = `- 审查标准（用户设定）：\`${slash(custom)}\`（缺失，请报告这个路径）`
  assert.ok(book.includes(standard), book)
  assert.ok(pack.includes(`${standard}，请先读。`), pack)
  // The code standard the two sides judge by is named in both files as well.
  const coding = `- 代码编写标准：\`${ROOT}/docs/coding/standard.md\``
  assert.ok(book.includes(coding), book)
  assert.ok(pack.includes(coding), pack)
})

test('a review standard that holds content falls back to the shipped file and warns the Lead', async (t) => {
  const world = await reviewWorld(t, { ...CONFIG, reviewStandard: '# 审查标准的内容\n不是路径' })
  await designImplementCheck(world)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  // The warning `resolveDocPath` returned is a line for the Lead, not something silently dropped.
  assert.ok(rendered.text.includes('提醒：检测到旧版内容型配置'), rendered.text)
  const book = await readFile(rendered.taskBookPath, 'utf8')
  const shipped = slash(join(ROOT, 'docs', 'review', 'review-standard.md'))
  assert.ok(book.includes(`- 审查标准（用户设定）：\`${shipped}\``), book)
  assert.ok(!book.includes('（缺失，请报告这个路径）'), book)
})

/** Parameters the host `subagent` tool does not take; none of them may reach a dispatch example. */
const REJECTED_PARAMS = ['provider:', 'model:', 'reasoning_effort:']

/** A host tool table that knows exactly the names it is given. */
const toolTableOf = (...names) => ({
  get: (name) => (names.includes(name) ? { parameters: { type: 'object', properties: {} } } : undefined)
})

test('a role mapped to a pinned subagent instance names that instance and no model parameters', () => {
  const hint = dispatchHint({
    config: { ...CONFIG, subagentTools: { designer: 'subagent_designer' } },
    role: 'designer',
    name: 'designer-demo'
  })
  // The example is the tool the role is mapped to, carrying only the parameters that tool accepts.
  assert.ok(hint.example.startsWith('subagent_designer({'), hint.example)
  assert.ok(hint.example.includes('prompt:'), hint.example)
  for (const rejected of REJECTED_PARAMS) assert.ok(!hint.example.includes(rejected), hint.example)
  // The declared route still appears in the sentence after the call, for the Lead's wording only, and
  // the sentence never claims the instance runs that model: the instance wins when the two differ.
  assert.ok(hint.example.includes('这个实例的模型由 profile 里它的 `agentOptions` 决定'), hint.example)
  assert.ok(hint.example.includes('deepseek/deepseek-v4.1'), hint.example)
  assert.ok(hint.example.includes('（推理档位 `max`）'), hint.example)
  assert.ok(hint.example.includes('两者不一致时以实例为准'), hint.example)
  assert.ok(hint.example.includes('不要再传 provider / model'), hint.example)

  // A pinned instance whose role declares no route names no model pair at all, only the instance.
  const unsetRoute = dispatchHint({
    config: { ...CONFIG, subagentTools: { reviewer: 'subagent_reviewer' } },
    role: 'reviewer',
    name: 'reviewer-demo'
  })
  assert.ok(unsetRoute.example.startsWith('subagent_reviewer({'), unsetRoute.example)
  assert.ok(unsetRoute.example.includes('这个实例的模型由 profile 里它的 `agentOptions` 决定'), unsetRoute.example)
  assert.ok(!unsetRoute.example.includes('这里声明的是'), unsetRoute.example)
  assert.ok(!unsetRoute.example.includes('以实例为准'), unsetRoute.example)
  for (const rejected of REJECTED_PARAMS) assert.ok(!unsetRoute.example.includes(rejected), unsetRoute.example)
})

test('an unconfigured role uses the convention instance and falls back only when it is invisible', () => {
  // No tool table: the convention is trusted, because the caller cannot check it. Missing, empty and
  // whitespace-only settings all mean "nothing mapped" and resolve the same way.
  for (const subagentTools of [undefined, { designer: '' }, { designer: '   ' }]) {
    const config = subagentTools === undefined ? { ...CONFIG, subagentTools: undefined } : { ...CONFIG, subagentTools }
    const hint = dispatchHint({ config, role: 'designer', name: 'designer-demo' })
    assert.equal(hint.source, 'convention')
    assert.equal(hint.tool, 'subagent_designer')
    assert.ok(hint.example.startsWith('subagent_designer({'), hint.example)
    assert.ok(hint.example.includes('是按 `subagent_designer` 约定自动找到的实例'), hint.example)
    assert.ok(hint.example.includes('想换一个就在设置里填 `subagentTools.designer`'), hint.example)
    for (const rejected of REJECTED_PARAMS) assert.ok(!hint.example.includes(rejected), hint.example)
  }
  // The convention instance is not visible: the plain subagent tool inherits the parent model.
  const hidden = dispatchHint({
    config: { ...CONFIG, subagentTools: {} },
    role: 'designer',
    name: 'designer-demo',
    tools: toolTableOf('subagent')
  })
  assert.equal(hidden.source, 'fallback')
  assert.equal(hidden.tool, 'subagent')
  assert.ok(hidden.example.startsWith('subagent({'), hidden.example)
  assert.ok(hidden.example.includes('继承父会话模型（父会话换过模型时就跟着变），报告里写实际模型和档位。'), hidden.example)
  for (const rejected of REJECTED_PARAMS) assert.ok(!hidden.example.includes(rejected), hidden.example)
})

test('the dispatch hint reports the tool the role resolves to and how', () => {
  const pinned = dispatchHint({
    config: { ...CONFIG, subagentTools: { task: 'subagent_task' } },
    role: 'task',
    name: 'tasker-demo',
    tools: toolTableOf('subagent')
  })
  assert.equal(pinned.tool, 'subagent_task')
  assert.equal(pinned.source, 'config')
  assert.ok(pinned.example.startsWith('subagent_task({'), pinned.example)

  const convention = dispatchHint({
    config: { ...CONFIG, subagentTools: { task: '' } },
    role: 'task',
    name: 'tasker-demo',
    tools: toolTableOf('subagent', 'subagent_task')
  })
  assert.equal(convention.tool, 'subagent_task')
  assert.equal(convention.source, 'convention')
  assert.ok(convention.example.startsWith('subagent_task({'), convention.example)

  const plain = dispatchHint({
    config: { ...CONFIG, subagentTools: {} },
    role: 'task',
    name: 'tasker-demo',
    tools: toolTableOf('subagent')
  })
  assert.equal(plain.tool, 'subagent')
  assert.equal(plain.source, 'fallback')
  assert.ok(plain.example.startsWith('subagent({'), plain.example)
  // The rest of the hint keeps its shape, so the callers that write the wording still work.
  assert.equal(plain.receiptContract.role, 'tasker')
  assert.ok(plain.receiptContract.required.includes('artifactPath'), JSON.stringify(plain.receiptContract))
})

test('resolveRoleTool follows the explicit setting, the convention, then the plain fallback', () => {
  const pinned = { ...CONFIG, subagentTools: { designer: 'subagent_designer_custom' } }
  const unconfigured = { ...CONFIG, subagentTools: {} }
  // The explicit setting wins even when the convention instance is visible too.
  assert.deepEqual(
    resolveRoleTool({
      config: pinned,
      role: 'designer',
      tools: toolTableOf('subagent', 'subagent_designer', 'subagent_designer_custom'),
      agent: null
    }),
    { tool: 'subagent_designer_custom', source: 'config' }
  )
  // No setting: the convention instance is used when the caller can see it.
  assert.deepEqual(
    resolveRoleTool({ config: unconfigured, role: 'designer', tools: toolTableOf('subagent', 'subagent_designer'), agent: null }),
    { tool: 'subagent_designer', source: 'convention' }
  )
  // No setting and no convention instance: the plain subagent tool is the fallback.
  assert.deepEqual(
    resolveRoleTool({ config: unconfigured, role: 'designer', tools: toolTableOf('subagent'), agent: null }),
    { tool: 'subagent', source: 'fallback' }
  )
  // No tool table at all: the convention is trusted instead of guessing a fallback.
  assert.deepEqual(
    resolveRoleTool({ config: unconfigured, role: 'designer' }),
    { tool: 'subagent_designer', source: 'convention' }
  )
})
