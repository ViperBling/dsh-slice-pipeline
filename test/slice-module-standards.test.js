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
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Config, DEFAULT_CODE_PROFILES, DEFAULT_FOCUS_RULES, DEFAULT_REVIEW_STANDARD_PATH,
  LEGACY_REVIEW_STANDARD_ALIASES, bridgeFocusRules, effectiveCodeProfiles, parseFocusRule, readConfig
} from '../lib/config.js'
import { resolveDocPath } from '../lib/paths.js'
import {
  STANDARD_KEYS, groupForReview, resolveFileProfile, resolveProfiles
} from '../lib/slice-module/code-profiles.js'
import { focusForPath } from '../lib/slice-module/focus.js'
import { renderIncrementPackage, renderReviewPackage } from '../lib/slice-module/review-pack.js'
import { designTaskBookPathOf } from '../lib/slice-module/slice-actions.js'
import {
  designerPrompt, dispatchHint, externalDesignerPrompt, externalReviewerPrompt, externalSchemaOf,
  fixPrompt, reviewerPrompt, resolveRoleTool, taskerPrompt, toolSupportsModelSelection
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
  const delivery = `- \`${ROOT}/docs/patch-delivery/standard.md\`：通用交付总则（改动里放什么、patch 文件段谁排、交付 JSON 怎么填）；`
    + '代码放置、include 顺序与文件组织按下面命中的语言标准分流。'
  const plainLanguage = `- \`${ROOT}/docs/shared/plain-language.md\`：给用户看的文字怎么写。`
  assert.ok(text.includes(delivery), text)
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
  // The delivery rules are the general ones now: code placement lives in the language standards, so the
  // line has to say the split is below instead of promising rules this document no longer holds.
  const delivery = `- \`${ROOT}/docs/patch-delivery/standard.md\`：通用交付总则（改动里放什么、patch 文件段谁排、交付 JSON 怎么填）；`
    + '代码放置、include 顺序与文件组织按下面命中的语言标准分流。'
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

/**
 * The language split: one Slice can touch C++, C# and Shader files, and each of them is judged by its
 * own standard. The Tasker book lists the hits of its scope, a C# Slice is told in words that the C++
 * ordering rules are not its rules, and the review package turns the same resolution into a table the
 * Reviewer judges one extension group at a time.
 */
test('each language gets its own standard, and a C# Slice is told the C++ ordering rules do not apply', () => {
  const profiles = effectiveCodeProfiles({})
  const book = {
    module: MODULE,
    moduleDir: '/module',
    sliceDir: '/module/S01',
    implTaskId: 'T1',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: '2026-02-03',
    resultPath: '/module/S01/results/S01-impl.json',
    codeExtensions: [],
    pluginRoot: PLUGIN_ROOT,
    profiles
  }
  const csharp = `${slash(ROOT)}/docs/coding/csharp.md`
  const cpp = `${slash(ROOT)}/docs/coding/cpp.md`
  const shader = `${slash(ROOT)}/docs/coding/shader.md`

  // Pure C#: its own standard, the boundary sentence, and no C++ standard at all.
  const cs = taskerPrompt({ ...book, slice: { ...SLICE, scope: ['Assets/Scripts/Hero.cs'] } })
  assert.ok(cs.includes(csharp), cs)
  assert.equal(cs.includes(cpp), false, cs)
  assert.ok(cs.includes('不适用 C++ 的 include 顺序与声明字典序硬要求'), cs)

  // Pure C++: a header and its implementation are one standard, named once.
  const cppBook = taskerPrompt({ ...book, slice: { ...SLICE, scope: ['src/Water/WaterPass.cpp', 'src/Water/WaterPass.h'] } })
  assert.equal(cppBook.split(cpp).length - 1, 1, cppBook)
  assert.ok(cppBook.includes('违反必须修'), cppBook)
  assert.equal(cppBook.includes(csharp), false, cppBook)

  // A fix round carries the same line, because the implementation book is long out of context by then.
  const fix = fixPrompt({
    ...book,
    slice: { ...SLICE, scope: ['Assets/Scripts/Hero.cs'] },
    fixTaskId: 'T1',
    round: 2,
    issuesPath: '/module/S01/S01-R1-issues.json',
    issues: [],
    implTaskBookPath: '/module/S01/tasks/S01-impl.md',
    resultPath: '/module/S01/tasks/S01-R2-result.json',
    scope: ['Assets/Scripts/Hero.cs']
  })
  assert.ok(fix.includes(csharp), fix)
  assert.equal(fix.includes(cpp), false, fix)

  // C++ and Shader in one Slice: the package lists both standards and groups the criteria by extension.
  const files = ['src/Water/WaterPass.cpp', 'Shaders/WaterSurface.shader']
  const packageText = renderReviewPackage({
    module: MODULE,
    slice: { ...SLICE, scope: files },
    partId: 'S01',
    round: 1,
    partText: '',
    focus: FOCUS,
    rules: [],
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    pluginRoot: PLUGIN_ROOT,
    checkRecord: { passed: true, failures: [] },
    patchText: '',
    patchPath: '/module/S01/S01-R1-full.patch',
    patchStats: { files: files.map((path) => ({ path, added: 1, removed: 0 })) },
    callers: { results: [] },
    previousIssues: [],
    reason: '这一段的首轮',
    profiles,
    files
  }).text
  assert.ok(packageText.includes(cpp) && packageText.includes(shader), packageText)
  const tableRows = packageText.split('\n').filter((line) => line.includes('`（'))
  assert.equal(tableRows.length, 2, packageText)
  assert.ok(tableRows[0].includes('`.cpp`（C/C++）') && tableRows[0].includes('`cpp.md`'), tableRows[0])
  assert.ok(tableRows[1].includes('`.shader`（Shader）') && tableRows[1].includes('`shader.md`'), tableRows[1])

  // An increment round only reads its own files, so the C++ standard of an untouched file is gone.
  const increment = renderIncrementPackage({
    module: MODULE,
    slice: { ...SLICE, scope: files },
    partId: 'S01',
    round: 2,
    focus: FOCUS,
    incrementText: '',
    patchStats: { files: [{ path: 'Shaders/WaterSurface.shader', added: 1, removed: 0 }] },
    patchPath: '/module/S01/S01-R2-increment.patch',
    checkRecord: { passed: true, failures: [] },
    callers: { results: [] },
    previousIssues: [],
    interfaceChange: { changed: false },
    reason: '只改了上一轮的问题',
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    pluginRoot: PLUGIN_ROOT,
    profiles,
    files: ['Shaders/WaterSurface.shader']
  }).text
  assert.ok(increment.includes(shader), increment)
  assert.equal(increment.includes(cpp), false, increment)

  // Both Reviewer books name the standards they judge by.
  for (const text of [
    reviewerPrompt({
      module: MODULE,
      slice: { ...SLICE, scope: files },
      partId: 'S01',
      round: 1,
      reviewTaskId: 'T1',
      commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
      standardPath: `${ROOT}/docs/review/review-standard.md`,
      standardExists: true,
      focusPath: FOCUS.path,
      packagePath: '/module/S01/S01-R1-package.md',
      resultPath: '/module/S01/S01-R1-result.json',
      scope: files,
      reason: '这一段的首轮',
      pluginRoot: PLUGIN_ROOT,
      profiles,
      files
    }),
    externalReviewerPrompt({
      module: MODULE,
      slice: { ...SLICE, scope: files },
      partId: 'S01',
      round: 1,
      commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
      standardPath: `${ROOT}/docs/review/review-standard.md`,
      standardExists: true,
      focusPath: FOCUS.path,
      packagePath: '/module/S01/S01-R1-package.md',
      scope: files,
      reason: '这一段的首轮',
      pluginRoot: PLUGIN_ROOT,
      profiles,
      files
    })
  ]) {
    assert.ok(text.includes('命中的语言标准') && text.includes(cpp) && text.includes(shader), text)
    // Filling the delivery JSON is the Tasker's job, so its `includeExceptions` reminder never appears
    // in a book whose reader has no such field.
    assert.equal(text.includes('includeExceptions'), false, text)
  }

  // A design with no files yet gets the three-standard index, and a directory scope says the language
  // follows the files the Tasker creates, because no extension is known at that point.
  const designer = designerPrompt({
    module: MODULE, slice: SLICE, pluginRoot: PLUGIN_ROOT, sliceDir: '/module/S01', designTaskId: 'T1',
    codeExtensions: [], profiles
  })
  assert.ok(designer.includes('语言专用标准') && designer.includes(cpp) && designer.includes(csharp)
    && designer.includes(shader), designer)
  const byDirectory = taskerPrompt({ ...book, slice: SLICE })
  assert.ok(byDirectory.includes('本片范围里有目录（`src/`）'), byDirectory)

  // A C++ standard the user moved to their own path is still a C/C++ Slice: the extension decides, so a
  // mixed `.cpp` + `.cs` book must not claim the change is C# only and drop the include rules.
  const movedCpp = [
    ...DEFAULT_CODE_PROFILES.filter((rule) => rule.standard !== 'cpp'),
    { glob: '**/*.cpp', focus: '', standard: 'D:/standards/our-cpp.md' }
  ]
  const mixedCpp = taskerPrompt({
    ...book, profiles: movedCpp, slice: { ...SLICE, scope: ['src/a.cpp', 'Assets/Scripts/Hero.cs'] }
  })
  assert.ok(mixedCpp.includes('include 顺序与声明字典序硬要求'), mixedCpp)
  assert.equal(mixedCpp.includes('本片改动的是 C# 文件'), false, mixedCpp)

  // A pure Shader Slice gets the boundary sentence too, because the Shader standard says the C++ include
  // rules are not its rules.
  const pureShader = taskerPrompt({ ...book, slice: { ...SLICE, scope: ['Shaders/Water.shader'] } })
  assert.ok(pureShader.includes(
    '- 适用边界：本片改动的是 Shader 文件（`.shader`），不适用 C++ 的 include 顺序与声明字典序硬要求。'
  ), pureShader)

  // The default rules on a shader under `Runtime/`: the path rule wins the focus, so the criteria table
  // and the "another focus" list have to name the same one instead of asking for two reviews of one file.
  const runtimeShader = 'Runtime/Shaders/Lit.shader'
  const defaultProfiles = effectiveCodeProfiles({})
  const packageOptions = {
    module: MODULE,
    partId: 'S01',
    round: 1,
    partText: '',
    focus: { ...FOCUS, key: 'engine-runtime' },
    rules: [],
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    pluginRoot: PLUGIN_ROOT,
    checkRecord: { passed: true, failures: [] },
    patchText: '',
    patchPath: '/module/S01/S01-R1-full.patch',
    callers: { results: [] },
    previousIssues: [],
    reason: '这一段的首轮',
    profiles: defaultProfiles
  }
  const runtimePackage = renderReviewPackage({
    ...packageOptions,
    slice: { ...SLICE, scope: [runtimeShader] },
    patchStats: { files: [{ path: runtimeShader, added: 1, removed: 0 }] },
    files: [runtimeShader]
  }).text
  assert.equal(runtimePackage.includes('下面这些改动文件按另一个侧重审'), false, runtimePackage)
  assert.ok(runtimePackage.includes(
    '| `.shader`（Shader） | `' + runtimeShader + '` | `engine-runtime` | `shader.md` |'
  ), runtimePackage)

  // A changed file whose name has no dot is a file, not a directory: it keeps its own row instead of
  // being filtered out of the criteria table.
  const dotlessPackage = renderReviewPackage({
    ...packageOptions,
    slice: { ...SLICE, scope: ['Makefile'] },
    patchStats: { files: [{ path: 'Makefile', added: 1, removed: 0 }] },
    files: ['Makefile']
  }).text
  assert.ok(dotlessPackage.includes('| 没有扩展名 | `Makefile` |'), dotlessPackage)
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

/** A tool table whose one subagent instance declares exactly the parameter properties it is given. */
const modelToolTableOf = (properties) => ({
  get: (name) => (name === 'subagent_designer' ? { parameters: { type: 'object', properties } } : undefined)
})

test('a tool that takes the model per call carries the role route and the instance decides it otherwise', () => {
  const config = {
    ...CONFIG,
    roles: { ...CONFIG.roles, designer: 'codex/gpt-6.2-sol' },
    reasoningEfforts: { ...CONFIG.reasoningEfforts, designer: 'xhigh' },
    subagentTools: { designer: 'subagent_designer' }
  }
  // The three parameters a newer host declares once its `modelSelection` option is on.
  const perCall = dispatchHint({
    config,
    role: 'designer',
    name: 'designer-demo',
    tools: modelToolTableOf({
      prompt: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      reasoning_effort: { type: 'string' }
    })
  })
  // The settings are the dispatch itself, so the example carries the route and the effort.
  assert.equal(perCall.modelSelection, true)
  assert.ok(perCall.example.startsWith("subagent_designer({ name: 'designer-demo',"), perCall.example)
  for (const carried of ["provider: 'codex'", "model: 'gpt-6.2-sol'", "reasoning_effort: 'xhigh'"]) {
    assert.ok(perCall.example.includes(carried), perCall.example)
  }
  // Handing the route down is not a promise that the host accepts it: the session allow list is a
  // snapshot, so the sentence has to carry the same precondition the dispatch note states, and no
  // unconditional "takes effect by itself" claim.
  assert.ok(
    perCall.example.includes('按设置里的角色路由派发（codex/gpt-6.2-sol，档位 xhigh），把这条路由按次传给工具实例：'),
    perCall.example
  )
  assert.ok(
    perCall.example.includes('前提是实例支持按次选模型、且这条路由在当前会话允许；被拒就停下说明，不要换成别的模型。'),
    perCall.example
  )
  assert.equal(perCall.example.includes('即可生效'), false, perCall.example)
  // A flat author-facing parameter table is read the same way, so the probe does not depend on the
  // JSON Schema wrapper one host version happens to use.
  const flat = { get: () => ({ _def: { parameters: { provider: {}, model: {}, reasoning_effort: {} } } }) }
  assert.equal(toolSupportsModelSelection(flat, 'subagent', null), true)

  // The same instance without those parameters decides the model itself: the example must stay free of
  // model parameters and the wording has to say the instance wins.
  const instanceDecides = dispatchHint({
    config,
    role: 'designer',
    name: 'designer-demo',
    tools: modelToolTableOf({ prompt: { type: 'string' } })
  })
  assert.equal(instanceDecides.modelSelection, false)
  for (const rejected of REJECTED_PARAMS) assert.ok(!instanceDecides.example.includes(rejected), instanceDecides.example)
  assert.ok(instanceDecides.example.includes('这个实例的模型由 profile 里它的 `agentOptions` 决定'), instanceDecides.example)
  assert.ok(instanceDecides.example.includes('不要再传 provider / model'), instanceDecides.example)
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

test('a path rule wins the focus while the extension still supplies the language standard', () => {
  // The extension rule also carries a focus, so only the path rule can win this file.
  const profiles = [...DEFAULT_CODE_PROFILES, { glob: '**/*.cs', focus: 'verify-tool', standard: 'csharp' }]
  const options = { profiles, pluginRoot: ROOT, exists: () => true }
  const inRuntime = resolveFileProfile('Runtime/Foo/Bar.cs', options)
  assert.equal(inRuntime.focus, 'engine-runtime')
  assert.equal(inRuntime.focusSource, 'path')
  assert.deepEqual(inRuntime.standardKeys, ['csharp'])
  // The same extension rule does win when no path rule matches, and the slice decision comes last.
  const loose = resolveFileProfile('Assets/Scripts/Hero.cs', options)
  assert.equal(loose.focus, 'verify-tool')
  assert.equal(loose.focusSource, 'ext')
  assert.deepEqual(loose.standardKeys, ['csharp'])
  assert.equal(resolveFileProfile('docs/readme.md', options).focus, '')
  assert.equal(resolveFileProfile('docs/readme.md', { ...options, defaultFocus: 'plugin-dev' }).focus, 'plugin-dev')
  // The object form of the same call answers the same way as the positional one.
  assert.deepEqual(
    resolveFileProfile({ relPath: 'Runtime/Foo/Bar.cs', ...options }),
    inRuntime
  )
})

test('one C/C++ standard covers a header and its implementation, and a mixed slice lists both', () => {
  const options = { pluginRoot: ROOT, exists: () => true }
  const cppOnly = resolveProfiles({ files: ['src/a.h', 'src/a.cpp'], ...options })
  assert.deepEqual(STANDARD_KEYS, ['cpp', 'csharp', 'shader'])
  assert.deepEqual(cppOnly.standardKeys, ['cpp'])
  assert.deepEqual(cppOnly.standards[0].files, ['src/a.h', 'src/a.cpp'])
  assert.deepEqual(cppOnly.standards[0].exts, ['.h', '.cpp'])
  assert.equal(cppOnly.standards[0].builtin, true)
  assert.deepEqual([cppOnly.hasCpp, cppOnly.hasCsharp, cppOnly.hasShader], [true, false, false])

  // C# only: one csharp standard, no C/C++ standard anywhere near it.
  const csharpOnly = resolveProfiles({ scope: ['Assets/Scripts/Hero.cs'], ...options })
  assert.deepEqual(csharpOnly.standardKeys, ['csharp'])
  assert.deepEqual([csharpOnly.hasCpp, csharpOnly.hasCsharp, csharpOnly.hasShader], [false, true, false])
  assert.deepEqual(csharpOnly.groups.map((group) => group.key), ['csharp|'])

  // Mixed: both standards, one group per standard + focus pair, shared rows for one language.
  const mixed = resolveProfiles({ files: ['src/a.cpp', 'src/a.h', 'Shaders/w.shader'], ...options })
  assert.deepEqual(mixed.standardKeys, ['cpp', 'shader'])
  assert.deepEqual(mixed.focuses, ['shader'])
  assert.deepEqual(mixed.groups.map((group) => [group.standardKeys, group.files, group.exts]), [
    [['cpp'], ['src/a.cpp', 'src/a.h'], ['.cpp', '.h']],
    [['shader'], ['Shaders/w.shader'], ['.shader']]
  ])
  assert.deepEqual(groupForReview(mixed.fileProfiles), mixed.groups)

  // A directory-only scope is reported as an unresolved directory, not as a file, and review mode
  // only ever reports the files the patch actually touched.
  const dirsOnly = resolveProfiles({ scope: ['src/'], ...options })
  assert.deepEqual(dirsOnly.fileProfiles, [])
  assert.deepEqual(dirsOnly.unresolvedDirs, ['src/'])
  const review = resolveProfiles({ scope: ['src/'], patchFiles: ['src/a.cpp'], mode: 'review', ...options })
  assert.deepEqual(review.unresolvedDirs, [])
  assert.deepEqual(review.standardKeys, ['cpp'])
})

test('a path standard is listed before the extension standard, and none stops the inheritance', () => {
  const custom = slash(join(homedir(), 'standards', 'render.md'))
  const profiles = [
    { glob: 'Runtime/Render/**', focus: 'engine-runtime', standard: '~/standards/render.md' },
    { glob: 'ThirdParty/**', standard: 'none' },
    ...DEFAULT_CODE_PROFILES
  ]
  const options = { profiles, pluginRoot: ROOT, exists: () => true }

  const multi = resolveFileProfile('Runtime/Render/Pass.cpp', options)
  assert.deepEqual(multi.standardKeys, [custom, 'cpp'])
  assert.deepEqual(multi.standards.map((standard) => [standard.source, standard.builtin]), [['path', false], ['ext', true]])
  assert.equal(multi.standards[0].label, 'render.md')
  const aggregated = resolveProfiles({ files: ['Runtime/Render/Pass.cpp'], ...options })
  assert.deepEqual(aggregated.multiStandardFiles.map((profile) => profile.file), ['Runtime/Render/Pass.cpp'])
  // The same list is what `standard: 'none'` guards against: the project directory keeps nothing.
  const blocked = resolveFileProfile('ThirdParty/lib.cpp', options)
  assert.deepEqual(blocked.standardKeys, [])
  assert.equal(blocked.focus, '')
  // A plain `.h` + `.cpp` pair still merges into one entry even when a path rule hits one of them.
  const merged = resolveProfiles({ files: ['Runtime/Render/Pass.h', 'Runtime/Render/Pass.cpp'], ...options })
  assert.deepEqual(merged.standardKeys, [custom, 'cpp'])
  assert.deepEqual(merged.standards[1].files, ['Runtime/Render/Pass.h', 'Runtime/Render/Pass.cpp'])
})

test('a broken glob warns and is skipped instead of stopping the resolution', () => {
  const profiles = [
    { glob: 'has space/**', focus: 'shader' },
    { glob: '**/*.{cpp,h}', focus: 'engine-runtime', standard: 'cpp' },
    { glob: 'Empty/**', focus: '', standard: '' },
    { glob: '**/*.cs', focus: '', standard: 'csharp' }
  ]
  const resolved = resolveFileProfile('src/a.cs', { profiles, pluginRoot: ROOT, exists: () => true })
  assert.deepEqual(resolved.standardKeys, ['csharp'])
  const warnings = resolved.warnings.join('\n')
  assert.ok(warnings.includes('glob 无效'), warnings)
  assert.ok(warnings.includes('花括号或方括号'), warnings)
  assert.ok(warnings.includes('未指定 focus 或 standard'), warnings)
  // A standard file that is not there is still listed, with a warning instead of an exception.
  const missing = resolveProfiles({ files: ['src/a.cpp'], pluginRoot: '/nowhere', exists: () => false })
  assert.deepEqual(missing.standardKeys, ['cpp'])
  assert.equal(missing.standards[0].exists, false)
  assert.equal(missing.warnings.length, 1)
  assert.ok(missing.warnings[0].startsWith('标准文件缺失：'), missing.warnings[0])
  assert.ok(slash(missing.warnings[0]).endsWith('docs/coding/cpp.md'), missing.warnings[0])
})

test('the old focusRules setting bridges into codeProfiles and keeps the focus it picked', () => {
  // The shipped default lines bridge into exactly the shipped default rules: nothing lost, nothing
  // duplicated, and the shader rules keep both their focus and their standard.
  const keyOf = (rule) => `${rule.glob}|${rule.focus}|${rule.standard}`
  assert.deepEqual(bridgeFocusRules(DEFAULT_FOCUS_RULES).map(keyOf).sort(), DEFAULT_CODE_PROFILES.map(keyOf).sort())

  // A user's own lines still select the same focus as the old flat rule list.
  const legacy = ['**/*.lua => plugin-dev', 'Runtime/** => engine-runtime', 'Assets/**/Editor/** => editor-tool']
  const bridged = effectiveCodeProfiles(readConfig(Config({ focusRules: legacy })))
  const flatRules = legacy.map((text) => parseFocusRule(text))
  for (const file of ['Assets/Plugins/x.lua', 'Runtime/Core/Alloc.cpp', 'Assets/MyPkg/Editor/Window.cs', 'docs/readme.md']) {
    assert.equal(
      resolveFileProfile(file, { profiles: bridged, pluginRoot: ROOT, exists: () => true }).focus,
      focusForPath(file, flatRules, ''),
      file
    )
  }

  // The one behavior the path-over-extension order changes: a shader under Runtime/ follows the
  // directory focus now, while the extension still contributes the shader standard. A more specific
  // path rule restores the old pick.
  const defaults = effectiveCodeProfiles(readConfig(Config({})))
  const inRuntime = resolveFileProfile('Runtime/Shaders/Lit.shader', { profiles: defaults, pluginRoot: ROOT, exists: () => true })
  assert.equal(inRuntime.focus, 'engine-runtime')
  assert.deepEqual(inRuntime.standardKeys, ['shader'])
  assert.equal(focusForPath('Runtime/Shaders/Lit.shader', DEFAULT_FOCUS_RULES.map((text) => parseFocusRule(text)), ''), 'shader')
  const moreSpecific = [{ glob: 'Runtime/**/*.shader', focus: 'shader', standard: 'shader' }, ...defaults]
  const restored = resolveFileProfile('Runtime/Shaders/Lit.shader', { profiles: moreSpecific, pluginRoot: ROOT, exists: () => true })
  assert.equal(restored.focus, 'shader')
  assert.deepEqual(restored.standardKeys, ['shader'])
})

test('both Reviewer books and the external schema carry the fields a finding has to answer plus the reachability clue', () => {
  const book = {
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'T1',
    pluginRoot: PLUGIN_ROOT,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R1-package.md',
    resultPath: '/module/S01/S01-R1-result.json',
    scope: SLICE.scope,
    reason: '这一段的首轮'
  }
  for (const text of [reviewerPrompt(book), externalReviewerPrompt(book)]) {
    // The shape and the rules both have to name the fields, or a Reviewer never learns to write them.
    for (const field of ['failureCondition', 'continues', 'whyNotClosed', 'reachability']) {
      assert.ok(text.includes(field), `${field} 不在任务书里：${text}`)
    }
    assert.ok(text.includes('"when": "触发条件"'), text)
    assert.ok(text.includes('不是延续就写 `null`'), text)
    // A clue has to be stated as a clue, or a Reviewer reads the four levels as a verdict.
    for (const meaning of ['certain', 'conditional', 'contrived', 'unreachable', '只是线索', '判不判由 Lead 实测后决定']) {
      assert.ok(text.includes(meaning), `${meaning} 不在任务书里：${text}`)
    }
  }
  const schema = externalSchemaOf('reviewer')
  const finding = schema.properties.findings.items
  for (const field of ['failureCondition', 'continues', 'whyNotClosed']) {
    assert.equal(finding.properties[field] !== undefined, true, `${field} 不在 schema 里`)
  }
  assert.equal(finding.properties.failureCondition.properties.when.type, 'string')
  assert.deepEqual(finding.properties.continues.anyOf, [{ type: 'string' }, { type: 'null' }])
  assert.equal(finding.properties.whyNotClosed.type, 'string')
  // The external channel takes the same round a built-in Reviewer may hand over: the judgement fields and
  // the two clues are asked for by the task book, never by the schema, so a missing or misspelled one
  // reaches the same classifier instead of refusing the whole round here.
  for (const field of ['triggerPath', 'failureCondition', 'continues', 'whyNotClosed']) {
    assert.equal(finding.required.includes(field), false, `${field} 不该进 required`)
  }
  assert.deepEqual(finding.properties.failureCondition.required, undefined)
  // A clue is text only: the four levels and the five entrances are not an enum, so a value written with
  // another capitalisation or another word is taken and marked on the checklist instead of being refused.
  assert.equal(finding.properties.reachability.type, 'string')
  assert.equal(finding.properties.reachability.enum, undefined)
  assert.equal(finding.properties.entry.type, 'string')
  assert.equal(finding.properties.entry.enum, undefined)
  assert.equal(finding.required.includes('reachability'), false, 'reachability 不该进 required')
  assert.equal(finding.required.includes('entry'), false, 'entry 不该进 required')
})
