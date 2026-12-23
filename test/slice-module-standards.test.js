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
import { createHash } from 'node:crypto'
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
  BUILTIN_STANDARD_CORE_RULES, GENERAL_CORE_RULES, GENERAL_STANDARD_PATH, STANDARD_KEYS, buildInlineRuleSet,
  groupForReview, resolveDomainRules, resolveFileProfile, resolveProfiles
} from '../lib/slice-module/code-profiles.js'
import {
  COMMON_RULE_SECTIONS, DOMAIN_KEYS, FOCUS_DOMAINS, checksForFiles, domainOfFocus, effectiveTierOf,
  extractFocusCoreRules, focusForPath, focusPointLimitOf, isWildcardCheckGlob, loadFocus, parseCommonRules,
  partitionChecksForFiles
} from '../lib/slice-module/focus.js'
import {
  detectInterfaceChange, renderIncrementPackage, renderReviewPackage
} from '../lib/slice-module/review-pack.js'
import { reviewRender } from '../lib/slice-module/review-actions.js'
import {
  dispatchDirOf, dispatchOutDirOf, externalEffortOf, verifyDispatchForRun, writeDispatchReceipt
} from '../lib/slice-module/external-dispatch.js'
import { renderReviewAppendix } from '../lib/slice-module/report.js'
import { designTaskBookPathOf } from '../lib/slice-module/slice-actions.js'
import {
  designerPrompt, dispatchHint, externalDesignerPrompt, externalReviewerPrompt, externalSchemaOf,
  fixPrompt, reviewerPrompt, resolveRoleTool, taskerPrompt, toolSupportsModelSelection
} from '../lib/slice-module/taskbook.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, makeLegacySlice, outlineSlices, reviewFinding,
  reviewResult, tempDir, writeDelivery, writeFileIn, writeReview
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

/** The review book fixture shared by the Reviewer-book assertions. */
const REVIEW_BOOK = {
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
  // The only required reading is the package; the standards are listed after that as on-demand reading,
  // in a stable order, and the focus file is named after the shared rules.
  const lines = text.split('\n')
  assert.ok(text.includes('必读只有审查材料包'), text)
  assert.ok(lines.indexOf(expected) > lines.indexOf('- 按需查阅'))
  assert.ok(lines.indexOf(expected) < lines.indexOf(`- 共用审查规则全文：\`${ROOT}/lib/slice-module/focus/common.md\``))
  assert.ok(lines.indexOf(expected) < lines.indexOf(`- 侧重要点原文：\`${FOCUS.path}\``))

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
    assert.ok(lines.indexOf(expected) < lines.findIndex((line) => line.startsWith('- 侧重要点原文')))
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

test('both Designer task books read the core standards first and look the references up later', () => {
  const book = {
    module: MODULE, slice: SLICE, pluginRoot: ROOT, sliceDir: '/module/S01', codeExtensions: []
  }
  const coding = `- 代码编写标准：\`${ROOT}/docs/coding/standard.md\`（第 2–4 节：通用架构原则、架构简洁与复杂度/资源底线；`
    + '设计稿里要写清架构边界、接口契约与性能/安全约束，判据以这份为准）'
  const guide = `- ${ROOT}/docs/module/designer-guide.md（设计规范、勘察止损、审查定档判据，以及 design.json 和 design 的格式）`
  const plainLanguage = `${ROOT}/docs/shared/plain-language.md（给用户看的文字怎么写，不确定措辞时查阅）`
  for (const text of [designerPrompt({ ...book, designTaskId: 'T1' }), externalDesignerPrompt(book)]) {
    assert.ok(text.includes(coding), text)
    assert.ok(text.includes(guide), text)
    assert.ok(existsSync(join(ROOT, 'docs', 'coding', 'standard.md')))
    // The reading list has two blocks: the two files every design reads first, then the references.
    const lines = text.split('\n')
    const core = lines.indexOf('核心必读（设计前先读这两份）：')
    const asNeeded = lines.indexOf('按需查阅（写到那部分再看）：')
    assert.ok(core > 0 && asNeeded > core, text)
    assert.ok(lines.indexOf(coding) > core && lines.indexOf(coding) < asNeeded, text)
    assert.ok(lines.indexOf(guide) > lines.indexOf(coding) && lines.indexOf(guide) < asNeeded, text)
    // The diagram rules, the writing rules and the language standards are looked up, not read up front.
    const diagram = lines.findIndex((line) => line.includes('（要画图时的规矩）'))
    assert.ok(diagram > asNeeded, text)
    assert.ok(lines.indexOf(`- ${plainLanguage}`) > asNeeded, text)
    assert.ok(lines.findIndex((line) => line.includes('语言专用标准')) > asNeeded, text)
  }
})

test('both Designer task books keep the design on architecture and stop the code survey where it is enough', () => {
  const book = {
    module: MODULE, slice: SLICE, pluginRoot: ROOT, sliceDir: '/module/S01', codeExtensions: []
  }
  for (const text of [designerPrompt({ ...book, designTaskId: 'T1' }), externalDesignerPrompt(book)]) {
    // The role section owns the boundary: architecture, contracts, budgets and red lines, not code details.
    assert.ok(text.includes('架构职责：你负责架构边界、公开接口与数据结构契约、性能预算与热路径边界'), text)
    assert.ok(text.includes('不要写伪代码、内部私有函数签名和 `file:line` 清单'), text)
    // The survey stops at the interfaces and definitions the decision needs.
    assert.ok(text.includes('勘察止损：只查与架构决策直接相关的入口接口、头文件或状态定义'), text)
    assert.ok(text.includes('不顺着调用链全仓考古'), text)
    assert.ok(text.includes('禁止编造代码事实'), text)
    // Section 8 item 4 is the architecture contract, and it allows only a short flow diagram.
    assert.ok(text.includes('架构与契约设计：写清架构边界与模块职责、公开接口与数据结构契约'), text)
    assert.ok(text.includes('可以附简短的模块数据流或状态流转图'), text)
    // Section 8 item 7 separates the consequence risk from the review tier and states the three tiers.
    assert.ok(text.includes('`risk` 是面向用户决策的改动后果风险'), text)
    assert.ok(text.includes('`reviewTier` 是'), text)
    for (const tier of ['`high`：C++ 热路径与并发锁', '`standard`：常规功能', '`light`：局部工具或小界面调整']) {
      assert.ok(text.includes(tier), `${tier} 不在任务书里：${text}`)
    }
    assert.ok(text.includes('实测改动触及公开接口、头文件或共享布局时只升不降'), text)
  }
})

test('both Designer task books ask for contract-level requirements instead of the old field guidance', () => {
  const book = {
    module: MODULE, slice: SLICE, pluginRoot: ROOT, sliceDir: '/module/S01', codeExtensions: []
  }
  for (const text of [designerPrompt({ ...book, designTaskId: 'T1' }), externalDesignerPrompt(book)]) {
    // The field is scenario-triggered, and only the contract-level keys are shown.
    assert.ok(text.includes('场景触发式的契约级硬要求'), text)
    assert.ok(text.includes('常规或轻量的 Slice 默认省略这一项'), text)
    assert.ok(text.includes('2–4 条'), text)
    for (const field of ['"id": "REQ-1"', '"when"', '"expected"', '"never"', '"frozen"', '"part": 1']) {
      assert.ok(text.includes(field), `${field} 不在任务书里：${text}`)
    }
    // The old landings and ready-made examples are no longer guided anywhere in the book.
    assert.equal(text.includes('"landing"'), false, text)
    assert.equal(text.includes('"examples"'), false, text)
    assert.equal(text.includes('落点线索'), false, text)
    assert.equal(text.includes('范例'), false, text)
  }
})

test('the external design schema keeps only the contract-level requirement fields and accepts the old shape', () => {
  const schema = externalSchemaOf('designer')
  const design = schema.properties.design
  // The numbered requirements are contract-level now: the old landing and example fields are gone from
  // the structure, so the external CLI is not prompted to invent them.
  assert.deepEqual(Object.keys(design.properties.requirements.items.properties).sort(), [
    'expected', 'frozen', 'id', 'never', 'part', 'when'
  ])
  // The old result is still accepted: the extra fields pass the structure check and reach the unchanged
  // validation, so a design written by an older Designer is not refused before it is read.
  assert.equal(design.properties.requirements.items.additionalProperties, true)
  assert.deepEqual(design.properties.requirements.items.required, ['id', 'when', 'expected'])
  // The tier is chosen by the criteria the book states, not by a blind default.
  assert.match(design.properties.reviewTier.description, /第 8 节的判据/)
  assert.match(design.properties.reviewTier.description, /只升不降/)
  // The prose field says what the fourth section is about, so the external writer gets the same focus.
  assert.match(schema.properties.designMd.description, /架构边界/)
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
    assert.ok(text.includes(`- 共用审查规则全文：\`${ROOT}/lib/slice-module/focus/common.md\``), text)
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
 * @param tools - the host tool table, when a test needs one that also knows the external runner
 * @returns `{ repo, moduleDir, tool, board, teams, config, tools }`; the last ones let a test call the review
 *   action directly with its own lookup in place of the codegraph command
 */
async function reviewWorld(t, config, tools = null) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.js', 'export const compute = (value) => value + 1\n')
  await writeFileIn(repo, 'include/api.h', '#pragma once\nint ComputeValue(int value);\n')
  await writeFileIn(repo, 'src/notes.js', 'const NOTE = 1\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const hostTools = tools ?? fakeTools()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => board.teams,
    getTools: () => hostTools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  await tool.execute(initParams(moduleDir, repo), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { repo, moduleDir, tool, board, teams: board.teams, config, tools: hostTools }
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
  // The package lists it as on-demand reading now: the rules of the round are inlined instead of read.
  assert.ok(pack.includes(standard), pack)
  assert.ok(pack.includes('已经内联在第 8 节'), pack)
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

test('the shared review rules are split into the sections a package inlines', async () => {
  const filePath = join(ROOT, 'lib', 'slice-module', 'focus', 'common.md')
  const text = await readFile(filePath, 'utf8')
  const rules = parseCommonRules(text, filePath)
  assert.equal(rules.path, filePath)
  assert.deepEqual(Object.keys(rules.sections), COMMON_RULE_SECTIONS)
  for (const title of COMMON_RULE_SECTIONS) {
    assert.ok(rules.sections[title].some((line) => line.trim() !== ''), `${title} 是空的`)
  }
  // The search convention is long and stays a path in the package, so it is not an inlined section.
  assert.equal(COMMON_RULE_SECTIONS.includes('代码检索约定'), false)
  // A copy that lost a section is refused with its path and the missing name instead of inlining less.
  const brokenText = text.replace(/## 3\. 结论分级\r?\n/, '')
  assert.notEqual(brokenText, text, '这条用例要按真实的标题改')
  assert.throws(() => parseCommonRules(brokenText, filePath), (error) => (
    String(error.message).includes(filePath) && String(error.message).includes('结论分级')
  ))
})

/**
 * The round whose patch only touches one editor file, while the Slice was designed with the runtime focus
 * as its default. This is the case the domain isolation is about: the rules of the round must be the editor
 * ones only.
 */
const EDITOR_FILE = 'Assets/Tool/Editor/Window.cs'
const EDITOR_CONTENT = [
  'using UnityEditor;',
  '',
  'namespace Tool.Editor',
  '{',
  '    public sealed class Window',
  '    {',
  '        public void Open()',
  '        {',
  '            // 打开窗口',
  '        }',
  '    }',
  '}',
  ''
].join('\n')

/** A host tool table that also knows `external_agent_run`, so the external review channel can dispatch. */
function toolsWithExternal() {
  const table = fakeTools()
  return {
    get(name, agent) {
      if (name === 'external_agent_run') return { parameters: { type: 'object', properties: {} } }
      return table.get(name, agent)
    }
  }
}

/**
 * The lookup the review action gets in place of the codegraph command: one fixed caller for every symbol.
 * Without it the action would launch the installed `codegraph` on the machine running the test.
 * @param symbols - the function names the action asked about
 * @returns the shape `collectCallers` returns
 */
async function fixedCallers(symbols) {
  return {
    results: symbols.map((symbol) => ({
      symbol, ok: true, callers: [{ name: 'main', file: 'src/main.js', line: 9 }], reason: null, errorKind: null
    })),
    skipped: [],
    timedOut: false,
    budgetMs: 25000
  }
}

/**
 * The action context of one direct `reviewRender` call: only the temporary repository's own Git runs, the
 * symbol lookup is the fixed stand-in above.
 * @param world - the `reviewWorld` of the test
 * @returns a context `reviewRender` accepts
 */
function reviewActionContext(world) {
  return {
    exec: EXEC,
    config: world.config,
    teams: world.teams,
    tools: world.tools,
    pluginRoot: PLUGIN_ROOT,
    now: () => '2026-02-03T04:05:06.000Z',
    collectCallers: fixedCallers
  }
}

/** One direct review round of the test world. */
function renderRoundOf(world) {
  return reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01' }, reviewActionContext(world))
}

/**
 * Run the Slice through design, implementation and one passing check for a round whose patch changed only
 * the editor file while the design focus stays on the runtime side.
 * @param world - the `reviewWorld` of the test
 * @returns nothing; the world is ready for `review-render`
 */
async function editorRoundChecked(world) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.board, '设计')
  await writeFileIn(world.moduleDir, 'S01/design.md', '# 设计稿\n')
  await writeFile(join(world.moduleDir, 'S01', 'design.json'), `${JSON.stringify({
    focus: 'engine-runtime',
    focusReason: '这一片按运行时的默认侧重管理，但这次只改编辑器文件',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/', EDITOR_FILE],
    risks: ['只改编辑器文件的一轮会不会把运行时侧重的规则也带进来？'],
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
  await writeFileIn(world.repo, EDITOR_FILE, EDITOR_CONTENT)
  const resultPath = join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
  await writeDelivery(resultPath, { filesTouched: [EDITOR_FILE] })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

/** The reading part of a Reviewer book that comes before the on-demand list. */
function requiredReadingOf(book) {
  const start = book.indexOf('必读只有审查材料包')
  assert.notEqual(start, -1, book)
  const end = book.indexOf('按需查阅', start)
  return book.slice(start, end === -1 ? book.length : end)
}

/** Point texts and check globs of the two runtime-side focuses, none of which an editor round may show. */
const OTHER_DOMAIN_POINTS = [
  '帧内开销',
  '数据导向与热路径免复制',
  '可观测性内建',
  'GPU 开销：指令数',
  '多一个关键字就多一批变体'
]
const OTHER_DOMAIN_CHECKS = ['[**/RHI/**]', '[**/*.h]', '[**/*.shader]']

test('an editor-only round makes the package the only required reading and inlines no runtime rule', async (t) => {
  const commonPath = slash(`${ROOT}/lib/slice-module/focus/common.md`)
  const runtimeFocusPath = slash(`${ROOT}/lib/slice-module/focus/engine-runtime.md`)
  const editorFocusPath = slash(`${ROOT}/lib/slice-module/focus/editor-tool.md`)
  const codeStandardPath = slash(`${ROOT}/docs/coding/standard.md`)
  const reviewStandardPath = slash(`${ROOT}/docs/review/review-standard.md`)

  const world = await reviewWorld(t, CONFIG)
  await editorRoundChecked(world)
  const rendered = await renderRoundOf(world)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  const pack = await readFile(rendered.packagePath, 'utf8')
  const book = await readFile(rendered.taskBookPath, 'utf8')

  // The material pack is the only required reading: every other document is listed after that, marked as
  // on-demand lookup instead of a document to read before starting.
  const required = requiredReadingOf(book)
  const normalizedBook = slash(book)
  const normalizedRequired = slash(required)
  assert.ok(required.includes(rendered.packagePath), required)
  for (const path of [commonPath, runtimeFocusPath, editorFocusPath, codeStandardPath, reviewStandardPath]) {
    assert.equal(normalizedRequired.includes(slash(path)), false, `${path} 不该出现在必读里：${required}`)
  }
  for (const path of [commonPath, editorFocusPath, codeStandardPath, reviewStandardPath]) {
    assert.ok(normalizedBook.includes(slash(path)), `按需查阅里缺少 ${path}`)
  }
  // The round is judged by the focus its changed file really hit, not by the Slice default focus.
  assert.equal(normalizedBook.includes(slash(runtimeFocusPath)), false, book)
  assert.equal(pack.includes('engine-runtime'), false, pack)
  assert.equal(book.includes('engine-runtime'), false, book)

  // The inline rule block holds the shared rules, the thin general core, the editor points and the C# core.
  assert.ok(pack.includes('### 8.2 共用审查规则'), pack)
  assert.ok(pack.includes('你是资深审查者，只审风险'), pack)
  assert.ok(pack.includes('下面三类问题不看级别，一律算必须修'), pack)
  assert.ok(pack.includes('### 8.3 薄通用核心规则'), pack)
  assert.ok(pack.includes('依赖方向单一：上层依赖下层、实现依赖抽象，模块之间禁止循环依赖。'), pack)
  assert.ok(pack.includes('### 8.4 命中侧重的要点'), pack)
  assert.ok(pack.includes('#### 编辑器工具'), pack)
  assert.ok(pack.includes('用着顺手：默认值合理，常用操作不用绕，出错提示看得懂。'), pack)
  assert.ok(pack.includes(EDITOR_FILE), pack)
  assert.ok(pack.includes('### 8.5 命中语言的核心规则'), pack)
  assert.ok(pack.includes('一个文件只承担一个职责，大文件按职责拆成 partial 分片，不用 #region 代替拆分。'), pack)
  // The C# rule has to be judgeable from the inline text alone: it names the fixed callback order instead
  // of saying only that the order is fixed.
  const lifecycleOrder = 'Awake → OnEnable → Start → FixedUpdate → Update → LateUpdate → OnDisable → OnDestroy'
  assert.ok(pack.includes(lifecycleOrder), pack)
  // ... and nothing from the runtime or shader side.
  assert.equal(pack.includes('#### 引擎运行时'), false, pack)
  assert.equal(pack.includes('#### Shader'), false, pack)
  for (const point of OTHER_DOMAIN_POINTS) assert.equal(pack.includes(point), false, `${point} 混进了材料包：${pack}`)
  for (const glob of OTHER_DOMAIN_CHECKS) assert.equal(pack.includes(glob), false, `${glob} 混进了材料包：${pack}`)

  // The required answer list is exactly the design risks plus the concrete checks of the changed file: the
  // wildcard checks of the editor focus are reference points, so they do not count and are not asked.
  const risk = '只改编辑器文件的一轮会不会把运行时侧重的规则也带进来？'
  const specificCheck = '异步导入或加载的回调会不会碰到正在使用的资源？'
  const wildcardCheck = '撤销和重做之后，数据与界面状态还对得上吗？'
  assert.equal(rendered.checklistSize, 2, pack)
  const questions = pack.slice(pack.indexOf('## 3. 要逐个回答的问题'), pack.indexOf('## 4. 机器检查'))
  assert.ok(questions.includes(risk), questions)
  assert.ok(questions.includes(specificCheck), questions)
  assert.equal(questions.includes(wildcardCheck), false, questions)
  const advisory = pack.slice(pack.indexOf('### 8.6 参考关注要点'))
  assert.ok(advisory.includes(wildcardCheck), advisory)
  // The reference points say which focus and which files they belong to instead of one flat list.
  assert.ok(advisory.includes(`#### 编辑器工具（适用文件：\`${EDITOR_FILE}\`）`), advisory)
  // The one precise check of the editor focus is a required answer, so it is not in the advisory block.
  assert.equal(advisory.includes(specificCheck), false, advisory)

  // The external channel hands over the same self-contained material: its book has the same required
  // reading and the same inlined rules, so the two channels cannot judge by different rules.
  const externalWorld = await reviewWorld(t, {
    ...CONFIG,
    externalAgents: { designer: { enabled: false }, reviewer: { enabled: true, cli: 'claude', model: '' } }
  }, toolsWithExternal())
  await editorRoundChecked(externalWorld)
  const external = await renderRoundOf(externalWorld)
  assert.equal(external.ok, true, external.text ?? external.reason)
  assert.ok(external.externalDispatch !== undefined, external.text)
  const externalBook = await readFile(external.externalDispatch.args.promptPath, 'utf8')
  const externalPack = await readFile(external.packagePath, 'utf8')
  const normalizePackage = (text, packagePath) => text.split(packagePath).join('<材料包路径>')
  assert.equal(
    normalizePackage(requiredReadingOf(externalBook), external.packagePath),
    normalizePackage(required, rendered.packagePath),
    '两条通道的必读清单必须一致'
  )
  assert.ok(slash(externalBook).includes(slash(editorFocusPath)), externalBook)
  assert.equal(slash(externalBook).includes(slash(runtimeFocusPath)), false, externalBook)
  assert.ok(externalPack.includes('#### 编辑器工具'), externalPack)
  assert.equal(externalPack.includes('#### 引擎运行时'), false, externalPack)
  for (const point of OTHER_DOMAIN_POINTS) assert.equal(externalPack.includes(point), false, point)
  assert.equal(external.checklistSize, 2, externalPack)
  assert.ok(externalPack.includes(lifecycleOrder), externalPack)
})


async function checkedRound(world, { files, scope, focus = 'engine-runtime', risks = [], reviewTier, beforeCheck }) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(world.board, '设计')
  await writeFileIn(world.moduleDir, 'S01/design.md', '# 设计稿\n')
  await writeFile(join(world.moduleDir, 'S01', 'design.json'), `${JSON.stringify({
    focus,
    focusReason: '按这一片的真实改动定',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope,
    risks,
    verification: { commands: [], manual: [] },
    questions: [],
    ...(reviewTier === undefined ? {} : { reviewTier })
  }, null, 2)}\n`, 'utf8')
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  await claimTask(world.board, '实现')
  for (const file of files) await writeFileIn(world.repo, file.path, file.content)
  if (typeof beforeCheck === 'function') await beforeCheck()
  const resultPath = join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
  await writeDelivery(resultPath, { filesTouched: files.map((file) => file.path) })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
}

test('a changed file without an extension makes the custom standard it hits required reading', async (t) => {
  // A project standard that binds `Makefile`: its rules cannot be inlined, so both Reviewer books have to
  // keep it as required reading even though `Makefile` names no extension.
  const customStandard = slash(`${ROOT}/docs/coding/standard.md`)
  const makefile = { path: 'Makefile', content: 'all:\n\techo build\n' }
  for (const hostTools of [null, toolsWithExternal()]) {
    const channelConfig = JSON.parse(JSON.stringify({
      ...CONFIG,
      codeProfiles: [...DEFAULT_CODE_PROFILES, { glob: 'Makefile', focus: '', standard: customStandard }],
      externalAgents: { designer: { enabled: false }, reviewer: { enabled: hostTools !== null, cli: 'claude', model: '' } }
    }))
    const world = await reviewWorld(t, channelConfig, hostTools)
    await checkedRound(world, {
      files: [makefile],
      scope: ['Makefile', 'src/'],
      focus: 'plugin-dev',
      risks: ['Makefile 的构建目标会不会被改坏？']
    })
    const rendered = await renderRoundOf(world)
    assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
    const book = await readFile(
      rendered.externalDispatch === undefined ? rendered.taskBookPath : rendered.externalDispatch.args.promptPath,
      'utf8'
    )
    const required = requiredReadingOf(book)
    assert.ok(required.includes(rendered.packagePath), required)
    assert.ok(required.includes(customStandard), required)
    assert.ok(required.includes('必须读'), required)
    assert.ok((await readFile(rendered.packagePath, 'utf8')).includes(customStandard))
  }
})


test('a check entry with an empty glob or question is refused instead of silently dropped', async (t) => {
  const root = await tempDir(t)
  const body = (checkLine) => [
    '# 自定义侧重',
    'key: editor-tool',
    '默认档位: standard',
    '领域: editor',
    '## 最看重',
    '- 只看这一件事。',
    '## 明确不追求',
    '- 其他都不看。',
    '## 分级示例',
    '- 出事：🔴',
    '## 需要的证据',
    '- 命令和输出。',
    '## 检查项',
    checkLine,
    '- [*] 正常的条目？'
  ].join('\n')
  await writeFileIn(root, 'focus/editor-tool.md', body('- [ ] 会不会丢掉用户的数据？'))
  await assert.rejects(loadFocus('editor-tool', { moduleDir: root }), /检查项格式不对/)
  await writeFileIn(root, 'focus/editor-tool.md', body('- [*]   '))
  await assert.rejects(loadFocus('editor-tool', { moduleDir: root }), /检查项格式不对/)
})

test('the advisory points of a mixed round stay with the focus and files they belong to', async () => {
  const files = ['Runtime/Core/Foo.cpp', 'Assets/Tool/Editor/Window.cs']
  const commonPath = `${ROOT}/lib/slice-module/focus/common.md`
  const commonRules = parseCommonRules(await readFile(commonPath, 'utf8'), commonPath)
  const profiles = effectiveCodeProfiles({})
  const inlineRules = await resolveDomainRules({
    patchFiles: files, profiles, defaultFocus: 'engine-runtime', pluginRoot: ROOT, mode: 'review'
  })
  const rendered = renderReviewPackage({
    slice: { title: '两侧都改', delivers: '两处都改', acceptance: ['能跑'], scope: files, design: { risks: [] } },
    partId: 'MIX',
    round: 1,
    partText: '',
    focus: {
      key: 'engine-runtime', title: '引擎运行时', tier: 'high',
      path: `${ROOT}/lib/slice-module/focus/engine-runtime.md`
    },
    rules: [],
    commonPath,
    commonRules,
    inlineRules,
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    pluginRoot: ROOT,
    checkRecord: { passed: true, failures: [] },
    patchText: '',
    patchPath: '/tmp/mixed.patch',
    patchStats: { files: files.map((path) => ({ path, added: 1, removed: 0 })) },
    callers: { results: [] },
    previousIssues: [],
    reason: '混合改动',
    profiles,
    files
  })
  const advisory = rendered.text.slice(rendered.text.indexOf('### 8.6 参考关注要点'))
  const runtimeHeading = '#### 引擎运行时（适用文件：`Runtime/Core/Foo.cpp`）'
  const editorHeading = '#### 编辑器工具（适用文件：`Assets/Tool/Editor/Window.cs`）'
  assert.ok(advisory.includes(runtimeHeading), advisory)
  assert.ok(advisory.includes(editorHeading), advisory)
  const runtimeBlock = advisory.slice(advisory.indexOf(runtimeHeading), advisory.indexOf(editorHeading))
  const editorBlock = advisory.slice(advisory.indexOf(editorHeading))
  const runtimeWildcard = '新代码在不在每帧、每对象或每像素执行的热路径上？'
  const editorWildcard = '撤销和重做之后，数据与界面状态还对得上吗？'
  assert.ok(runtimeBlock.includes(runtimeWildcard), runtimeBlock)
  assert.equal(runtimeBlock.includes(editorWildcard), false, runtimeBlock)
  assert.ok(editorBlock.includes(editorWildcard), editorBlock)
  assert.equal(editorBlock.includes(runtimeWildcard), false, editorBlock)
  // Grouping is presentation only: the wildcard points are still not part of the required answers.
  assert.deepEqual(rendered.questions.map((question) => question.text), ['异步导入或加载的回调会不会碰到正在使用的资源？'])
})

test('the effective tier steps up on an interface change and down on an increment round', () => {
  const tierOf = (input) => effectiveTierOf(input).tier
  // The six cases the design names, plus the two caps.
  assert.equal(tierOf({ baseTier: 'standard', round: 1, scope: 'full', interfaceChanged: false }), 'standard')
  assert.equal(tierOf({ baseTier: 'standard', round: 2, scope: 'increment', interfaceChanged: false }), 'light')
  assert.equal(tierOf({ baseTier: 'standard', round: 2, scope: 'increment', interfaceChanged: true }), 'high')
  assert.equal(tierOf({ baseTier: 'standard', round: 2, scope: 'full', interfaceChanged: false }), 'standard')
  assert.equal(tierOf({ baseTier: 'light', round: 1, scope: 'full', interfaceChanged: true }), 'standard')
  assert.equal(tierOf({ baseTier: 'high', round: 2, scope: 'increment', interfaceChanged: false }), 'standard')
  assert.equal(tierOf({ baseTier: 'high', round: 1, scope: 'full', interfaceChanged: true }), 'high')
  assert.equal(tierOf({ baseTier: 'light', round: 3, scope: 'increment', interfaceChanged: false }), 'light')
  // The base tier and a readable reason travel with the effective one.
  const upgraded = effectiveTierOf({ baseTier: 'standard', round: 1, scope: 'full', interfaceChanged: true })
  assert.equal(upgraded.baseTier, 'standard')
  assert.match(upgraded.reason, /触及公开接口/)
  assert.match(upgraded.reason, /不再下调/)
  const lowered = effectiveTierOf({ baseTier: 'standard', round: 3, scope: 'increment', interfaceChanged: false })
  assert.match(lowered.reason, /第 3 轮/)
  assert.match(lowered.reason, /降一档/)
  assert.match(effectiveTierOf({ baseTier: 'high', round: 1, scope: 'full', interfaceChanged: true }).reason, /最高档/)
})

test('the tier block is the same text in both Reviewer books and in the package', async () => {
  const base = {
    module: MODULE,
    slice: SLICE,
    partId: 'S01',
    round: 2,
    commonPath: `${ROOT}/lib/slice-module/focus/common.md`,
    standardPath: `${ROOT}/docs/review/review-standard.md`,
    standardExists: true,
    focusPath: FOCUS.path,
    packagePath: '/module/S01/S01-R2-package.md',
    scope: SLICE.scope,
    reason: '只改了上一轮的问题',
    pluginRoot: PLUGIN_ROOT,
    tierInfo: effectiveTierOf({ baseTier: 'standard', round: 2, scope: 'increment', interfaceChanged: false })
  }
  const builtIn = reviewerPrompt({ ...base, reviewTaskId: 'T1', resultPath: '/module/S01/S01-R2-result.json' })
  const external = externalReviewerPrompt(base)
  const blockOf = (book) => {
    const start = book.indexOf('- 生效档位：')
    assert.notEqual(start, -1, book)
    const end = book.indexOf('## ', start)
    return book.slice(start, end === -1 ? book.length : end)
  }
  assert.equal(blockOf(builtIn), blockOf(external))
  assert.match(blockOf(builtIn), /生效档位：light（基准档位：standard/)
  assert.match(blockOf(builtIn), /最多往外查 1 层/)
  assert.match(blockOf(builtIn), /合计不超过 10 次/)
  assert.match(blockOf(builtIn), /unverifiable/)
  assert.match(blockOf(builtIn), /status: ok/)
  // Both books also say the round is judged by a fresh Reviewer, never by continuing the previous one.
  for (const book of [builtIn, external]) {
    assert.match(book, /新派的审查者，不续聊上一轮 Reviewer/)
  }
})

test('a light round trims the focus points while the shared rules stay whole', async () => {
  const profiles = effectiveCodeProfiles({})
  const files = ['Runtime/Core/Foo.cpp']
  const commonPath = `${ROOT}/lib/slice-module/focus/common.md`
  const commonRules = parseCommonRules(await readFile(commonPath, 'utf8'), commonPath)
  const render = async (tier) => {
    const inlineRules = await resolveDomainRules({
      patchFiles: files,
      profiles,
      defaultFocus: 'engine-runtime',
      pluginRoot: ROOT,
      mode: 'review',
      maxItemsPerSection: focusPointLimitOf(tier)
    })
    return renderReviewPackage({
      slice: { title: '运行时改动', delivers: '改热路径', acceptance: ['能跑'], scope: files, design: { risks: [] } },
      partId: 'MIX',
      round: 2,
      partText: '',
      focus: {
        key: 'engine-runtime', title: '引擎运行时', tier: 'high',
        path: `${ROOT}/lib/slice-module/focus/engine-runtime.md`
      },
      rules: [],
      commonPath,
      commonRules,
      inlineRules,
      tierInfo: { tier, baseTier: tier, reason: '按测试档位渲染' },
      standardPath: `${ROOT}/docs/review/review-standard.md`,
      standardExists: true,
      pluginRoot: ROOT,
      checkRecord: { passed: true, failures: [] },
      patchText: '',
      patchPath: '/tmp/tier.patch',
      patchStats: { files: files.map((path) => ({ path, added: 1, removed: 0 })) },
      callers: { results: [] },
      previousIssues: [],
      reason: '增量',
      profiles,
      files
    }).text
  }
  const light = await render('light')
  const standard = await render('standard')
  const lightFocus = light.slice(light.indexOf('### 8.4 命中侧重的要点'), light.indexOf('### 8.5 命中语言的核心规则'))
  const standardFocus = standard.slice(
    standard.indexOf('### 8.4 命中侧重的要点'), standard.indexOf('### 8.5 命中语言的核心规则')
  )
  // 3 (最看重, capped) + 1 (明确不追求) + 3 (分级示例, capped) + 3 (需要的证据)
  assert.equal((lightFocus.match(/^  - /gm) ?? []).length, 10)
  assert.ok((standardFocus.match(/^  - /gm) ?? []).length > 10)
  // The shared rules and the language rules are never trimmed: only the focus points are.
  for (const text of [light, standard]) {
    assert.ok(text.includes('你是资深审查者，只审风险'), text)
    assert.ok(text.includes('依赖方向单一：上层依赖下层、实现依赖抽象，模块之间禁止循环依赖。'), text)
    assert.ok(text.includes('内嵌类型在使用前声明，本片新增项按字典序排列。'), text)
  }
})

/** Take one review result back, so a rejection can be asserted as the action's own error. */
function ingestedRoundOf(world, resultPath) {
  return world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
}

/** A red finding a Lead can verify: a trigger path, all three failure-condition fields and `continues`. */
function blockerFinding(overrides = {}) {
  return reviewFinding({
    severity: 'red',
    file: 'src/logic.js',
    line: 3,
    issue: '空值结算会崩',
    impact: '用户看到崩溃窗口',
    fix: '空值按 0 处理',
    evidence: 'node -e "compute(null)" 抛出 TypeError',
    triggerPath: '读数为空时调用 compute',
    failureCondition: { when: '读数为空时调用 compute', actual: '抛出 TypeError', expected: '返回 0' },
    continues: null,
    checkItem: null,
    ...overrides
  })
}

/**
 * Take one open review round through its verification and fix round, then re-check the fix, so the next
 * review round has both a prior result and a new commit to look at.
 * @param world - the `reviewWorld` of the test
 * @param rendered - the review round that is waiting for its result
 * @param fix - `{ path, content }` of the fixed file
 * @param previous - what the Reviewer answers the previous round's fix list with, when there was one
 * @returns the verdict id the fix answered
 */
async function fixRoundOf(world, rendered, fix, previous) {
  const id = `S01-R${rendered.round}-1`
  await writeReview(rendered.resultPath, reviewResult({
    checklistSize: rendered.checklistSize, findings: [blockerFinding()], previous
  }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.status, 'verifying')
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id, result: 'confirmed', evidence: 'node -e "compute(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  assert.equal(verified.next, 'fix')
  await writeFileIn(world.repo, fix.path, fix.content)
  const implPath = join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
  await writeDelivery(implPath, {
    filesTouched: [fix.path],
    replies: [{ id, result: 'fixed', how: '空值按 0 处理', evidence: `${fix.path}:3` }]
  })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: implPath
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return id
}

/** A changed module file big enough that a one-line fix below stays a small increment of it. */
function logicModule(body) {
  return [
    '// 结算读数',
    '',
    'export function compute(value) {',
    ...Array.from({ length: 30 }, (_, index) => `  const step${index} = value + ${index}`),
    `  return step0${body}`,
    '}',
    '',
    'export const enabled = true',
    ''
  ].join('\n')
}

test('the rounds step high, light, high with the interface change and the increment round', async (t) => {
  // A project setting where every tier names a different route, so the dispatch hint proves which tier
  // one round really ran with.
  const reviewTiers = {
    high: { route: 'tier/high-model', effort: 'xhigh' },
    standard: { route: 'tier/standard-model', effort: 'medium' },
    light: { route: 'tier/light-model', effort: 'low' }
  }
  const world = await reviewWorld(t, { ...CONFIG, reviewTiers })
  await checkedRound(world, {
    files: [{ path: 'src/logic.js', content: logicModule('') }],
    scope: ['src/'],
    focus: 'plugin-dev',
    risks: ['读数模块的接口会不会被改坏？'],
    reviewTier: 'standard'
  })
  // The rounds below state their own verdicts and open the fix round from them, so the Slice has to
  // carry the stored shape of a Slice that started before the review-convergence protocol.
  await makeLegacySlice(world, 'S01')
  const records = async () => JSON.parse(await readFile(join(world.moduleDir, 'module.json'), 'utf8')).slices[0].reviews

  // Round 1 is a full round whose patch moves the exported function: the tier steps up from standard.
  const first = await renderRoundOf(world)
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(first.scope, 'full')
  assert.equal(first.tier, 'high')
  assert.equal(first.baseTier, 'standard')
  assert.match(first.tierReason, /触及公开接口/)
  assert.equal(first.dispatchHint.model, 'high-model')
  assert.equal(first.dispatchHint.reasoningEffort, 'xhigh')
  const firstRecord = (await records())[0]
  assert.equal(firstRecord.tier, 'high')
  assert.equal(firstRecord.baseTier, 'standard')
  assert.match(firstRecord.tierReason, /触及公开接口/)

  // Round 2 only fixes a line inside the function body: an increment round steps one tier down.
  await fixRoundOf(world, first, { path: 'src/logic.js', content: logicModule(' + 100') })
  const second = await renderRoundOf(world)
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'increment')
  assert.equal(second.tier, 'light')
  assert.equal(second.baseTier, 'standard')
  assert.match(second.tierReason, /第 2 轮只审增量/)
  assert.equal(second.dispatchHint.model, 'light-model')
  assert.equal(second.dispatchHint.reasoningEffort, 'low')
  // The light tier's cap reaches the package the action really wrote: the plugin-dev focus has more than
  // three points in a section, and only three of them may be inlined.
  const lightPack = await readFile(second.packagePath, 'utf8')
  // The increment package numbers its inline rules as section 6.
  const focusBlock = lightPack.slice(
    lightPack.indexOf('### 6.4 命中侧重的要点'), lightPack.indexOf('### 6.5 命中语言的核心规则')
  )
  const priorityBlock = focusBlock.slice(
    focusBlock.indexOf('- 最看重：'), focusBlock.indexOf('- 明确不追求：')
  )
  assert.equal((priorityBlock.match(/^  - /gm) ?? []).length, 3, priorityBlock)
  // ... while the shared rule body stays whole.
  assert.ok(lightPack.includes('你是资深审查者，只审风险'), lightPack)
  // The light book does not tell the Reviewer to open a document the light tier refuses to open: the
  // reading list defers to the tier paragraph, and the project custom standard stays the one exception.
  const lightBook = await readFile(second.taskBookPath, 'utf8')
  assert.ok(lightBook.includes('能不能打开、打开到什么程度由下面的档位说明决定'), lightBook)
  assert.equal(lightBook.includes('才打开对应文档的对应小节'), false, lightBook)
  assert.ok(lightBook.includes('项目自定义语言标准是共同例外'), lightBook)

  // Round 3 is an increment that moves the exported signature again: it steps up and is not lowered.
  await fixRoundOf(world, second, {
    path: 'src/logic.js',
    content: logicModule(' + 100').replace('export function compute(value) {', 'export function compute(value, extra) {')
  }, [{ id: 'S01-R1-1', status: 'resolved', evidence: '同一组空值输入不再抛错' }])
  const third = await renderRoundOf(world)
  assert.equal(third.ok, true, third.text ?? third.reason)
  assert.equal(third.tier, 'high')
  assert.equal(third.baseTier, 'standard')
  assert.match(third.tierReason, /触及公开接口/)
  assert.equal(third.dispatchHint.model, 'high-model')
  assert.equal(third.dispatchHint.reasoningEffort, 'xhigh')
  // The record keeps the effective tier beside the base tier and a readable reason.
  const last = (await records()).at(-1)
  assert.equal(last.tier, 'high')
  assert.equal(last.baseTier, 'standard')
  assert.match(last.tierReason, /触及公开接口/)

  // A built-in round that has not handed its result back is re-dispatched the same way an external one is:
  // same round, same material, same effective tier and the same tier route/effort, only a fresh book.
  const before = await records()
  const repeated = await renderRoundOf(world)
  assert.equal(repeated.ok, true, repeated.text ?? repeated.reason)
  assert.equal(repeated.redispatch, true, repeated.text)
  assert.equal(repeated.tier, 'high')
  assert.equal(repeated.baseTier, 'standard')
  assert.equal(repeated.tierReason, third.tierReason)
  assert.equal(repeated.packagePath, third.packagePath)
  assert.equal(repeated.dispatchHint.model, 'high-model')
  assert.equal(repeated.dispatchHint.reasoningEffort, 'xhigh')
  // The successor gets its own result file: the child of the previous dispatch cannot hand in its answer
  // through the file the new one was told to use, and the old file is refused at ingest.
  assert.notEqual(repeated.resultPath, third.resultPath)
  assert.equal(repeated.resultPath, repeated.codeReview.reviewPath)
  await writeReview(third.resultPath, reviewResult({ checklistSize: third.checklistSize }))
  await assert.rejects(ingestedRoundOf(world, third.resultPath), /必须指向本轮审查结果/)
  // The book is rebuilt from the same material and tier, so its fingerprint can stay the same.
  assert.equal(typeof repeated.sha12, 'string')
  // Still the same round: no second review record was opened.
  assert.equal((await records()).length, before.length)
})

/** The module document as the actions read it, plus the absolute directory the dispatch helpers need. */
async function moduleWithDirOf(world) {
  return { ...JSON.parse(await readFile(join(world.moduleDir, 'module.json'), 'utf8')), moduleDir: world.moduleDir }
}

/** Publish one review result the way the host would, and return the file `review-ingest` accepts. */
async function publishExternalResult(world, review) {
  const doc = await moduleWithDirOf(world)
  const record = doc.slices.find((item) => item.id === 'S01').reviews.at(-1).dispatch
  const outDir = dispatchOutDirOf(dispatchDirOf(world.moduleDir, 'S01', record.dispatchId))
  const resultFile = join(outDir, 'review-result.json')
  await writeFile(resultFile, `${JSON.stringify(review, null, 2)}\n`, 'utf8')
  const bytes = await readFile(resultFile)
  await writeDispatchReceipt({
    dispatchDir: dispatchDirOf(world.moduleDir, 'S01', record.dispatchId),
    record,
    jobId: 'job-1',
    resultFile: 'review-result.json',
    resultSha256: createHash('sha256').update(bytes).digest('hex')
  })
  return resultFile
}

/** Rewrite one review record in place, as an older plugin would have written it. */
async function editReviewRecord(world, change) {
  const path = join(world.moduleDir, 'module.json')
  const doc = JSON.parse(await readFile(path, 'utf8'))
  change(doc.slices[0].reviews.at(-1))
  await writeFile(path, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
}

/** A world whose Reviewer runs on the external CLI. */
function externalConfig({ cli = 'claude', extra = {} } = {}) {
  return {
    ...CONFIG,
    externalAgents: { designer: { enabled: false }, reviewer: { enabled: true, cli, model: '' } },
    ...extra
  }
}


test('the external dispatch carries the tier effort and the run check refuses a changed one', async (t) => {
  // The built-in reviewer role has its own reasoning effort; it must not leak into the external arguments.
  const config = JSON.parse(JSON.stringify(externalConfig({
    extra: { reasoningEfforts: { ...CONFIG.reasoningEfforts, reviewer: 'xhigh' } }
  })))
  const world = await reviewWorld(t, config, toolsWithExternal())
  const reviewOf = async () => (await moduleWithDirOf(world)).slices[0].reviews.at(-1)

  // Round 1 is a standard full round that touches no interface: the tier names no effort, so the arguments
  // keep the shape they had before this feature and the built-in role effort stays out of them.
  await checkedRound(world, {
    files: [{ path: 'src/notes.js', content: 'const NOTE = 2\n' }],
    scope: ['src/'],
    focus: 'plugin-dev',
    risks: ['这条注释文件会不会顺手带坏别的东西？'],
    reviewTier: 'standard'
  })
  // The round below states its own verdict and opens the fix round from it, so the Slice has to carry
  // the stored shape of a Slice that started before the review-convergence protocol.
  await makeLegacySlice(world, 'S01')
  const plain = await renderRoundOf(world)
  assert.equal(plain.ok, true, plain.text ?? plain.reason)
  assert.equal(plain.tier, 'standard')
  const plainArgs = plain.externalDispatch.args
  assert.deepEqual(Object.keys(plainArgs).sort(), [
    'cwd', 'label', 'model', 'outDir', 'promptPath', 'promptSha12', 'role', 'schema', 'sliceDispatch'
  ])
  assert.equal('effortLevel' in plainArgs, false)
  assert.equal((await reviewOf()).dispatch.effortLevel, '')
  assert.equal((await reviewOf()).effortNote, undefined)

  // Take this round back and have the fix move the exported function, which makes the next round an
  // interface change and therefore a high round that names `max`.
  const plainResult = await publishExternalResult(world, reviewResult({
    checklistSize: plain.checklistSize,
    findings: [blockerFinding({
      file: 'src/notes.js',
      line: 1,
      issue: '注释文件里读不到常量',
      failureCondition: { when: '读取 NOTE 时', actual: '读到旧值', expected: '读到新值' },
      triggerPath: '打开注释文件时读取 NOTE'
    })]
  }))
  const plainIngest = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: plainResult
  }, EXEC)
  assert.equal(plainIngest.ok, true, plainIngest.text ?? plainIngest.reason)
  const plainId = `S01-R${plain.round}-1`
  const plainVerified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: plainId, result: 'confirmed', evidence: '把 NOTE 改回 1 再读，值跟着变' }]
  }, EXEC)
  assert.equal(plainVerified.ok, true, plainVerified.text ?? plainVerified.reason)
  assert.equal(plainVerified.next, 'fix')
  await writeFileIn(world.repo, 'src/logic.js', logicModule(''))
  const implPath = join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
  await writeDelivery(implPath, {
    filesTouched: ['src/logic.js'],
    replies: [{ id: plainId, result: 'fixed', how: '常量按预期读取', evidence: 'src/notes.js:1' }]
  })
  const rechecked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: implPath
  }, EXEC)
  assert.equal(rechecked.ok, true, rechecked.text ?? rechecked.reason)

  const first = await renderRoundOf(world)
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(first.tier, 'high')
  // The default high tier names `max`, so the argument is carried and registered beside the model.
  const args = first.externalDispatch.args
  assert.equal(args.effortLevel, 'max')
  assert.equal((await reviewOf()).dispatch.effortLevel, 'max')
  // The original arguments pass; an edited or deleted effort is refused before a process exists.
  const current = await moduleWithDirOf(world)
  await verifyDispatchForRun({
    module: current, sliceId: 'S01', role: 'reviewer', dispatchId: args.sliceDispatch.dispatchId, params: args,
    sessionId: 'lead-1', config: world.config
  })
  await assert.rejects(verifyDispatchForRun({
    module: current, sliceId: 'S01', role: 'reviewer', dispatchId: args.sliceDispatch.dispatchId,
    params: { ...args, effortLevel: 'low' }, sessionId: 'lead-1', config: world.config
  }), /effortLevel/)
  const without = { ...args }
  delete without.effortLevel
  await assert.rejects(verifyDispatchForRun({
    module: current, sliceId: 'S01', role: 'reviewer', dispatchId: args.sliceDispatch.dispatchId,
    params: without, sessionId: 'lead-1', config: world.config
  }), /effortLevel/)

  // A re-dispatch keeps the tier and the effort instead of recomputing them.
  const again = await renderRoundOf(world)
  assert.equal(again.ok, true, again.text ?? again.reason)
  assert.equal(again.redispatch, true, again.text)
  assert.equal(again.tier, 'high')
  assert.equal(again.baseTier, 'standard')
  assert.equal(again.tierReason, first.tierReason)
  assert.equal(again.externalDispatch.args.effortLevel, 'max')

  // AntiGravity does not take `max`: the same round re-maps it to its highest supported level, both in the
  // arguments and in the record, and says why. A level it does not accept stops instead of being dropped.
  assert.deepEqual(externalEffortOf({ cli: 'claude', effort: 'max' }), { effortLevel: 'max', note: '' })
  assert.deepEqual(externalEffortOf({ cli: 'claude', effort: '' }), { effortLevel: '', note: '' })
  const antiGravity = externalEffortOf({ cli: 'antigravity', effort: 'max' })
  assert.equal(antiGravity.effortLevel, 'xhigh')
  assert.match(antiGravity.note, /AntiGravity 不支持 max/)
  assert.throws(() => externalEffortOf({ cli: 'antigravity', effort: 'ultra' }), /AntiGravity 不支持推理档位 ultra/)
  world.config.externalAgents = {
    designer: { enabled: false }, reviewer: { enabled: true, cli: 'antigravity', model: '' }
  }
  const mapped = await renderRoundOf(world)
  assert.equal(mapped.ok, true, mapped.text ?? mapped.reason)
  assert.equal(mapped.redispatch, true, mapped.text)
  assert.equal(mapped.externalDispatch.args.effortLevel, 'xhigh')
  assert.match(mapped.text, /AntiGravity 不支持 max/)
  const mappedRecord = await reviewOf()
  assert.equal(mappedRecord.dispatch.effortLevel, mapped.externalDispatch.args.effortLevel)
  assert.equal(mappedRecord.dispatch.effortLevel, 'xhigh')
  assert.match(mappedRecord.effortNote, /AntiGravity 不支持 max/)
  await verifyDispatchForRun({
    module: await moduleWithDirOf(world), sliceId: 'S01', role: 'reviewer',
    dispatchId: mapped.externalDispatch.args.sliceDispatch.dispatchId, params: mapped.externalDispatch.args,
    sessionId: 'lead-1', config: world.config
  })

  // An old record has neither the effort nor the tier fields: it still runs, is taken back and reported
  // with the tier column it always had.
  await editReviewRecord(world, (review) => {
    delete review.dispatch.effortLevel
    delete review.baseTier
    delete review.tierReason
  })
  const legacyRedispatch = await renderRoundOf(world)
  assert.equal(legacyRedispatch.ok, true, legacyRedispatch.text ?? legacyRedispatch.reason)
  assert.equal(legacyRedispatch.redispatch, true, legacyRedispatch.text)
  assert.equal(legacyRedispatch.tier, 'high')
  assert.equal(legacyRedispatch.baseTier, 'high')
  assert.equal(legacyRedispatch.tierReason, '')
  // The re-dispatch of an old record writes the effort the round was dispatched with, so the record is
  // turned back into the old shape once more before the run check: an old dispatch has no effort at all.
  await editReviewRecord(world, (review) => {
    delete review.dispatch.effortLevel
  })
  const legacy = await reviewOf()
  const legacyArgs = { ...legacyRedispatch.externalDispatch.args }
  delete legacyArgs.effortLevel
  await verifyDispatchForRun({
    module: await moduleWithDirOf(world), sliceId: 'S01', role: 'reviewer',
    dispatchId: legacyArgs.sliceDispatch.dispatchId, params: legacyArgs, sessionId: 'lead-1', config: world.config
  })
  const resultFile = await publishExternalResult(world, reviewResult({
    checklistSize: legacy.checklistSize,
    previous: [{ id: plainId, status: 'resolved', evidence: '注释文件按新值读取' }]
  }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultFile
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const appendix = renderReviewAppendix({ reviews: [legacy], issues: [] }).join('\n')
  assert.match(appendix, /\| high \|/, appendix)
})

test('the report appendix explains an effort the target CLI could not take', () => {
  const plain = { part: 'S01', round: 1, scope: 'full', tier: 'standard', counts: {} }
  const noted = {
    part: 'S01-b',
    round: 2,
    scope: 'full',
    tier: 'high',
    counts: {},
    dispatch: { effortLevel: 'xhigh' },
    effortNote: 'AntiGravity 不支持 max，本轮按它支持的最高档 xhigh 传推理档位'
  }
  const withNote = renderReviewAppendix({ reviews: [plain, noted], issues: [] }).join('\n')
  assert.match(withNote, /外部 Reviewer 的推理档位说明/)
  assert.ok(withNote.includes(`- ${noted.part} 第 ${noted.round} 轮：实际按 \`xhigh\` 派发`), withNote)
  assert.match(withNote, /AntiGravity 不支持 max/)
  assert.match(withNote, /\| high \|/)
  // A round with no note adds no section: reports written before the note existed stay as they were.
  const withoutNote = renderReviewAppendix({ reviews: [plain], issues: [] }).join('\n')
  assert.equal(withoutNote.includes('外部 Reviewer 的推理档位说明'), false, withoutNote)
  assert.match(withoutNote, /问题清单/)
})


test('a pure rename of a public header counts as an interface change', () => {
  const renameOnly = [
    'diff --git a/include/api.h b/include/v2/api.h',
    'similarity index 100%',
    'rename from include/api.h',
    'rename to include/v2/api.h',
    ''
  ].join('\n')
  const change = detectInterfaceChange(renameOnly)
  assert.equal(change.changed, true)
  assert.match(change.reasons[0], /include\/api\.h/)
  assert.match(change.reasons[0], /改名为/)
  // A rename of a file no interface depends on is not a change of the interface.
  const notes = [
    'diff --git a/notes/a.txt b/notes/b.txt',
    'similarity index 100%',
    'rename from notes/a.txt',
    'rename to notes/b.txt',
    ''
  ].join('\n')
  assert.equal(detectInterfaceChange(notes).changed, false)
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
  const book = REVIEW_BOOK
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

test('both Reviewer books carry the worth-fixing reminder on every round and protocol', () => {
  const rounds = [
    {}, // old protocol, initial round, no inline rules
    { round: 2, incremental: true }, // old protocol, incremental round
    { reviewFlow: 2, inlineRules: { profileResult: { standards: [] } } }, // new protocol, initial round with inline rules
    { round: 2, reviewFlow: 2, transport: 'continue', incremental: true } // new protocol, continued incremental round
  ]
  const renderers = [(input) => reviewerPrompt(input), (input) => externalReviewerPrompt(input)]
  for (const render of renderers) {
    for (const round of rounds) {
      const book = render({ ...REVIEW_BOOK, ...round })
      for (const phrase of ['最终输出前', '正常合法路径', '现有保护', '回归成本', '纯形式偏差', '不因稀有或成本略过', '历史项和未知照实回答', '`impact`、`fix`', '不新增 JSON 字段']) {
        assert.ok(book.includes(phrase), `缺少「${phrase}」：${book}`)
      }
      // One shared reminder only, placed after the finding-field rules; the old output contract stays.
      assert.equal(book.split('最终输出前').length, 2, '修复价值判断只出现一次')
      assert.ok(book.indexOf('最终输出前') > book.indexOf('`failureCondition` 是三个字段'), '提醒不在结果字段规则之后')
      assert.ok(book.includes('`checklist` 的条数必须等于') && book.includes('🔴 必须写清触发路径'), '旧约束仍在')
      assert.ok(book.includes('"checklist":') && book.includes('"findings":'), '结果协议变了')
    }
  }
})

/** A focus file body that satisfies the five required sections, used by the custom-file cases. */
function focusFileText({ key, domain }) {
  return [
    '# 自定义侧重',
    `key: ${key}`,
    '默认档位: standard',
    ...(domain === undefined ? [] : [`领域: ${domain}`]),
    '## 最看重',
    '- 只看这件事。',
    '## 明确不追求',
    '- 其他都不看。',
    '## 分级示例',
    '- 出事：🔴',
    '## 需要的证据',
    '- 命令和输出。',
    '## 检查项',
    '- [*] 有没有出事？',
    '- [**/Editor/**] 编辑器回调里有没有碰到运行时资源？'
  ].join('\n') + '\n'
}

test('every shipped focus lands in its own domain, and a file without the field still loads', async (t) => {
  const shipped = ['engine-runtime', 'shader', 'editor-tool', 'verify-tool', 'plugin-dev']
  for (const key of shipped) {
    const focus = await loadFocus(key, { pluginRoot: PLUGIN_ROOT })
    assert.equal(focus.key, key)
    assert.equal(focus.domain, FOCUS_DOMAINS[key], key)
    assert.ok(DOMAIN_KEYS.includes(focus.domain), key)
  }
  assert.deepEqual(DOMAIN_KEYS, ['runtime', 'editor', 'general'])
  assert.equal(FOCUS_DOMAINS['engine-runtime'], 'runtime')
  assert.equal(FOCUS_DOMAINS.shader, 'runtime')
  assert.equal(FOCUS_DOMAINS['editor-tool'], 'editor')
  assert.equal(FOCUS_DOMAINS['verify-tool'], 'general')
  assert.equal(FOCUS_DOMAINS['plugin-dev'], 'general')
  // A loaded focus, a bare `{ key }` and a key string all classify the same way.
  assert.equal(domainOfFocus({ key: 'shader' }), 'runtime')
  assert.equal(domainOfFocus({ key: 'shader', domain: 'nope' }), 'runtime')
  assert.equal(domainOfFocus({ key: 'editor-tool', domain: 'editor' }), 'editor')
  assert.equal(domainOfFocus('editor-tool'), 'editor')
  assert.equal(domainOfFocus(''), 'general')
  assert.equal(domainOfFocus(null), 'general')

  // A file the user wrote before the field existed falls back to the shipped mapping, and a domain
  // outside the three known ones is refused with the legal values in the message.
  const root = await tempDir(t)
  await writeFileIn(root, 'focus/legacy-tool.md', focusFileText({ key: 'legacy-tool' }))
  const legacy = await loadFocus('legacy-tool', { moduleDir: root })
  assert.equal(legacy.domain, 'general')
  assert.equal(legacy.checks.length, 2)
  await writeFileIn(root, 'focus/editor-helper.md', focusFileText({ key: 'editor-helper', domain: 'editor' }))
  assert.equal((await loadFocus('editor-helper', { moduleDir: root })).domain, 'editor')
  await writeFileIn(root, 'focus/broken-tool.md', focusFileText({ key: 'broken-tool', domain: 'graphics' }))
  await assert.rejects(loadFocus('broken-tool', { moduleDir: root }), /领域必须是/)
})

/** The body of one `## section` of a focus file, with the heading itself dropped. */
function sectionBodyOf(text, heading) {
  const lines = text.split(/\r?\n/)
  const start = lines.indexOf(`## ${heading}`)
  assert.notEqual(start, -1, `缺少小节 ${heading}`)
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  return lines.slice(start + 1, end === -1 ? lines.length : end).join('\n')
}

test('runtime and editor focus files keep each other clauses out, and the shared base carries none of them', async () => {
  const readFocus = (name) => readFile(join(ROOT, 'lib', 'slice-module', 'focus', name), 'utf8')

  // The editor excludes every runtime performance clause by name, and its own sections do not use them.
  const editor = await readFocus('editor-tool.md')
  const editorExcludes = sectionBodyOf(editor, '明确不追求')
  for (const term of ['帧预算', '每帧零分配', 'GPU', 'RHI', '同步栅栏', '数据导向内存布局']) {
    assert.ok(editorExcludes.includes(term), `编辑器侧重没有排除 ${term}`)
  }
  for (const heading of ['最看重', '检查项']) {
    const body = sectionBodyOf(editor, heading)
    for (const term of ['帧预算', '每帧零分配', 'GPU', 'RHI']) {
      assert.equal(body.includes(term), false, `编辑器侧重 ${heading} 出现了运行时条款 ${term}`)
    }
  }
  assert.ok(sectionBodyOf(editor, '分级示例').includes('常规临时分配：不报'))

  // The runtime keeps the clauses the shared base handed over, and excludes editor usability instead.
  const runtime = await readFocus('engine-runtime.md')
  const runtimePriorities = sectionBodyOf(runtime, '最看重')
  for (const term of ['帧内开销', '热路径免复制', '延迟释放', 'RHI', '同步', '可观测性']) {
    assert.ok(runtimePriorities.includes(term), `运行时侧重缺少 ${term}`)
  }
  assert.ok(sectionBodyOf(runtime, '明确不追求').includes('编辑器'))
  const runtimeChecks = sectionBodyOf(runtime, '检查项')
  assert.ok(runtimeChecks.includes('[**/RHI/**]'), runtimeChecks)
  assert.ok(runtimeChecks.includes('[**/*.h]'), runtimeChecks)

  // Shader is runtime too, and it names the editor clauses it does not apply.
  const shader = await readFocus('shader.md')
  assert.ok(sectionBodyOf(shader, '明确不追求').includes('编辑器工具的交互与易用性'))
  assert.ok(sectionBodyOf(shader, '检查项').includes('[**/*.shader]'), shader)

  // The thin shared base keeps the isolation sentence and no longer holds the runtime clauses.
  const base = await readFile(join(ROOT, 'docs', 'coding', 'standard.md'), 'utf8')
  assert.ok(base.includes('不套给编辑器工具'))
  assert.ok(base.includes('禁止循环依赖'))
  assert.equal(base.includes('热路径免复制'), false)
  assert.equal(base.includes('GPU 对象'), false)
})

test('precise path checks and wildcard advisories are split, while the flat helper keeps its old answer', () => {
  const synthetic = {
    key: 'editor-tool',
    domain: 'editor',
    checks: [
      { glob: '*', question: '每处改动都要回答的问题' },
      { glob: '**', question: '另一个通配问题' },
      { glob: '**/*', question: '第三种通配写法' },
      { glob: '**/Editor/**', question: '编辑器回调的问题' },
      { glob: '**/*.cs', question: 'C# 文件的问题' },
      { glob: '**/Editor/**', question: '编辑器回调的问题' }
    ]
  }
  assert.equal(isWildcardCheckGlob('*'), true)
  assert.equal(isWildcardCheckGlob(' ** '), true)
  assert.equal(isWildcardCheckGlob('./**/*'), true)
  assert.equal(isWildcardCheckGlob('**/Editor/**'), false)
  assert.equal(isWildcardCheckGlob(''), false)

  const files = ['Assets/MyPkg/Editor/Window.cs']
  const split = partitionChecksForFiles(synthetic, files)
  assert.deepEqual(split.specific, [
    { glob: '**/Editor/**', question: '编辑器回调的问题' },
    { glob: '**/*.cs', question: 'C# 文件的问题' }
  ])
  assert.deepEqual(split.advisory.map((check) => check.question), [
    '每处改动都要回答的问题', '另一个通配问题', '第三种通配写法'
  ])
  // `all` follows the file order and repeats no question.
  assert.deepEqual(split.all.map((check) => check.question), [
    '每处改动都要回答的问题', '另一个通配问题', '第三种通配写法', '编辑器回调的问题', 'C# 文件的问题'
  ])
  // With no changed file only the precise group empties; the wildcard group stays for inline reading.
  const noFiles = partitionChecksForFiles(synthetic, [])
  assert.deepEqual(noFiles.specific, [])
  assert.equal(noFiles.advisory.length, 3)
  // The pre-existing helper still returns one flat list with the same questions.
  assert.deepEqual(checksForFiles(synthetic, files).map((check) => check.question), split.all.map((check) => check.question))
})

test('the core rules of one focus carry the overview and the split checks', async () => {
  const focus = await loadFocus('engine-runtime', { pluginRoot: PLUGIN_ROOT })
  const core = extractFocusCoreRules(focus, { files: ['Runtime/Core/Foo.h'], maxItemsPerSection: 2 })
  assert.equal(core.key, 'engine-runtime')
  assert.equal(core.domain, 'runtime')
  assert.equal(core.tier, 'high')
  assert.equal(core.path, focus.path)
  assert.equal(core.priorities.length, 2)
  assert.equal(core.nonGoals.length, 1)
  assert.equal(core.severityExamples.length, 2)
  assert.equal(core.evidence.length, 2)
  assert.deepEqual(core.specificChecks.map((check) => check.glob), ['**/*.h'])
  assert.ok(core.advisoryChecks.length > 0)
  // No limit keeps every bullet, and a file no precise glob matches gives an empty precise group.
  const full = extractFocusCoreRules(focus, { files: [] })
  const bullets = focus.sections['最看重'].filter((line) => line.trim().startsWith('- ')).length
  assert.equal(full.priorities.length, bullets)
  assert.deepEqual(full.specificChecks, [])
})

test('the inline rule set holds only the focuses the changed files belong to', async () => {
  const editor = await loadFocus('editor-tool', { pluginRoot: PLUGIN_ROOT })
  const plugin = await loadFocus('plugin-dev', { pluginRoot: PLUGIN_ROOT })
  const profileResult = {
    fileProfiles: [
      { file: 'Assets/MyPkg/Editor/Window.cs', focus: 'editor-tool', domain: 'editor' },
      { file: 'docs/readme.md', focus: '' }
    ],
    standards: [
      {
        key: 'csharp',
        label: 'C#',
        path: '/somewhere/csharp.md',
        exists: true,
        files: ['Assets/MyPkg/Editor/Window.cs'],
        exts: ['.cs'],
        summary: '项目自定义编码标准（详见该文件）',
        builtin: true
      },
      {
        key: '/somewhere/our-standard.md',
        label: 'our-standard.md',
        path: '/somewhere/our-standard.md',
        exists: true,
        files: ['docs/readme.md'],
        exts: ['.md'],
        summary: '项目自定义编码标准（详见该文件）',
        builtin: false
      }
    ],
    domains: ['editor', 'general'],
    warnings: ['一条已有的提醒']
  }
  const ruleSet = buildInlineRuleSet({
    profileResult,
    focusDocs: { 'editor-tool': editor, 'plugin-dev': plugin },
    pluginRoot: PLUGIN_ROOT
  })
  // The plugin-dev doc was handed over, but no changed file belongs to it, so its rules are absent.
  assert.deepEqual(ruleSet.domainFocuses.map((focus) => focus.key), ['editor-tool'])
  assert.equal(ruleSet.domainFocuses[0].domain, 'editor')
  assert.deepEqual(ruleSet.domainFocuses[0].files, ['Assets/MyPkg/Editor/Window.cs'])
  assert.deepEqual(ruleSet.domains, ['editor', 'general'])
  assert.deepEqual(ruleSet.warnings, ['一条已有的提醒'])
  for (const check of [...ruleSet.specificChecks, ...ruleSet.advisoryChecks]) {
    assert.equal(check.focusKey, 'editor-tool')
    assert.equal(check.domain, 'editor')
  }
  assert.ok(ruleSet.specificChecks.some((check) => check.glob === '**/Editor/**'))
  // The language entries carry the inline rules: shipped ones from the built-in table, custom ones
  // as their one-line summary.
  assert.deepEqual(ruleSet.languages.map((language) => language.key), ['csharp', '/somewhere/our-standard.md'])
  assert.deepEqual(ruleSet.languages[0].rules, [...BUILTIN_STANDARD_CORE_RULES.csharp])
  assert.deepEqual(ruleSet.languages[1].rules, ['项目自定义编码标准（详见该文件）'])
  assert.equal(ruleSet.general.path, slash(join(ROOT, 'docs', 'coding', 'standard.md')))
  assert.deepEqual(ruleSet.general.rules, [...GENERAL_CORE_RULES])
  // The array form of the same documents resolves the same way, and an empty resolution keeps the base.
  const fromArray = buildInlineRuleSet({ profileResult, focusDocs: [editor, plugin], pluginRoot: PLUGIN_ROOT })
  assert.deepEqual(fromArray.domainFocuses.map((focus) => focus.key), ['editor-tool'])
  const noFiles = buildInlineRuleSet({ profileResult: { fileProfiles: [], standards: [], warnings: [] }, focusDocs: { 'editor-tool': editor } })
  assert.deepEqual(noFiles.domainFocuses, [])
  assert.equal(noFiles.general.path, GENERAL_STANDARD_PATH)
})

test('the domain rule set isolates editor, runtime, shader, mixed and unmatched files', async () => {
  const options = { profiles: DEFAULT_CODE_PROFILES, pluginRoot: PLUGIN_ROOT, exists: () => true }

  // Pure editor, even though the Slice names a runtime focus as its default: the path rule wins and
  // the runtime file is never loaded.
  const editorSet = await resolveDomainRules({
    files: ['Assets/MyPkg/Editor/Window.cs'],
    defaultFocus: 'engine-runtime',
    ...options
  })
  assert.deepEqual(editorSet.domains, ['editor'])
  assert.equal(editorSet.profileResult.hasEditor, true)
  assert.equal(editorSet.profileResult.hasRuntime, false)
  assert.deepEqual(editorSet.domainFocuses.map((focus) => focus.key), ['editor-tool'])
  for (const check of [...editorSet.specificChecks, ...editorSet.advisoryChecks]) {
    assert.equal(check.domain, 'editor')
  }
  assert.deepEqual(editorSet.languages.map((language) => language.key), ['csharp'])
  assert.deepEqual(editorSet.languages[0].rules, [...BUILTIN_STANDARD_CORE_RULES.csharp])

  // Pure runtime: the header and the RHI boundary are the precise checks that apply.
  const runtimeSet = await resolveDomainRules({ files: ['Runtime/Core/Alloc.cpp', 'Runtime/RHI/Device.h'], ...options })
  assert.deepEqual(runtimeSet.domains, ['runtime'])
  assert.equal(runtimeSet.profileResult.hasRuntime, true)
  assert.deepEqual(runtimeSet.domainFocuses.map((focus) => focus.key), ['engine-runtime'])
  const runtimeGlobs = runtimeSet.specificChecks.map((check) => check.glob)
  assert.ok(runtimeGlobs.includes('**/*.h'), JSON.stringify(runtimeGlobs))
  assert.ok(runtimeGlobs.includes('**/RHI/**'), JSON.stringify(runtimeGlobs))
  assert.deepEqual(runtimeSet.languages.map((language) => language.key), ['cpp'])
  assert.deepEqual(runtimeSet.languages[0].rules, [...BUILTIN_STANDARD_CORE_RULES.cpp])

  // Pure shader is the runtime domain as well, and its own precise checks apply.
  const shaderSet = await resolveDomainRules({ files: ['Shaders/Water.shader'], ...options })
  assert.deepEqual(shaderSet.domains, ['runtime'])
  assert.deepEqual(shaderSet.domainFocuses.map((focus) => focus.key), ['shader'])
  assert.equal(shaderSet.domainFocuses[0].domain, 'runtime')
  assert.ok(shaderSet.specificChecks.some((check) => check.glob === '**/*.shader'))
  assert.deepEqual(shaderSet.languages.map((language) => language.key), ['shader'])

  // Mixed runtime and editor: both domains appear, each with its own focus and its own checks.
  const mixed = await resolveDomainRules({
    files: ['Runtime/Core/Foo.h', 'Assets/MyPkg/Editor/Window.cs'],
    ...options
  })
  assert.deepEqual(mixed.domains, ['runtime', 'editor'])
  assert.equal(mixed.profileResult.hasRuntime, true)
  assert.equal(mixed.profileResult.hasEditor, true)
  assert.deepEqual(mixed.domainFocuses.map((focus) => focus.key), ['engine-runtime', 'editor-tool'])
  const owners = new Set(mixed.specificChecks.map((check) => check.focusKey))
  assert.ok(owners.has('engine-runtime') && owners.has('editor-tool'), JSON.stringify(mixed.specificChecks))
  assert.ok(mixed.specificChecks.every((check) => check.domain === (check.focusKey === 'engine-runtime' ? 'runtime' : 'editor')))
  assert.deepEqual(mixed.languages.map((language) => language.key), ['cpp', 'csharp'])

  // Unmatched files fall back to the Slice default focus; with no default either, no focus is loaded.
  const fallback = await resolveDomainRules({ files: ['docs/readme.md'], defaultFocus: 'plugin-dev', ...options })
  assert.deepEqual(fallback.domains, ['general'])
  assert.deepEqual(fallback.domainFocuses.map((focus) => focus.key), ['plugin-dev'])
  assert.deepEqual(fallback.specificChecks, [])
  assert.ok(fallback.advisoryChecks.length > 0)
  assert.deepEqual(fallback.languages, [])
  const empty = await resolveDomainRules({ files: [], ...options })
  assert.deepEqual(empty.domains, ['general'])
  assert.deepEqual(empty.domainFocuses, [])
  assert.deepEqual(empty.general.rules, [...GENERAL_CORE_RULES])
  // A focus key with no readable file stops the flow instead of silently dropping its rules.
  await assert.rejects(
    resolveDomainRules({
      files: ['Runtime/Core/Foo.cpp'],
      profiles: [{ glob: 'Runtime/**', focus: 'no-such-focus', standard: '' }],
      pluginRoot: PLUGIN_ROOT
    }),
    /找不到侧重文件/
  )
  // The injected loader is the one the caller hands over, which is how a plugin directory gets tested.
  const stubFocus = async (key) => ({
    key,
    title: key,
    tier: 'standard',
    domain: 'general',
    path: key,
    checks: [{ glob: '*', question: `问题 ${key}` }],
    sections: {}
  })
  const stubed = await resolveDomainRules({ files: ['docs/a.md'], defaultFocus: 'custom', profiles: [], loadFocusFn: stubFocus })
  assert.deepEqual(stubed.domainFocuses.map((focus) => focus.key), ['custom'])
})

test('a focus file that declares its domain keeps every part of the rule set consistent', async (t) => {
  const root = await tempDir(t)
  for (const [key, domain] of [['custom-runtime', 'runtime'], ['custom-editor', 'editor']]) {
    await writeFileIn(root, `focus/${key}.md`, focusFileText({ key, domain }))
    const result = await resolveDomainRules({
      files: ['src/a.cpp'],
      profiles: [{ glob: '**/*.cpp', focus: key, standard: '' }],
      pluginRoot: PLUGIN_ROOT,
      moduleDir: root
    })
    // The declared domain wins over the key-based mapping, everywhere the result carries a domain.
    assert.deepEqual(result.domains, [domain], key)
    assert.deepEqual(result.profileResult.domains, [domain], key)
    assert.equal(result.profileResult.hasRuntime, domain === 'runtime', key)
    assert.equal(result.profileResult.hasEditor, domain === 'editor', key)
    assert.deepEqual(result.domainFocuses.map((focus) => [focus.key, focus.domain]), [[key, domain]], key)
    assert.deepEqual(result.profileResult.fileProfiles.map((profile) => profile.domain), [domain], key)
    assert.deepEqual(result.profileResult.groups.map((group) => group.domain), [domain], key)
    const checkDomains = new Set([...result.specificChecks, ...result.advisoryChecks].map((check) => check.domain))
    assert.deepEqual([...checkDomains], [domain], key)
    assert.ok(result.advisoryChecks.length > 0, key)
  }
})

test('a directory-only scope keeps the default focus rules instead of dropping the loaded file', async () => {
  const result = await resolveDomainRules({
    files: ['Runtime/Core/'],
    defaultFocus: 'engine-runtime',
    profiles: DEFAULT_CODE_PROFILES,
    pluginRoot: PLUGIN_ROOT,
    exists: () => true
  })
  assert.deepEqual(result.profileResult.fileProfiles, [])
  assert.deepEqual(result.domains, ['runtime'])
  assert.equal(result.profileResult.hasRuntime, true)
  assert.equal(result.profileResult.hasEditor, false)
  assert.deepEqual(result.domainFocuses.map((focus) => [focus.key, focus.domain]), [['engine-runtime', 'runtime']])
  assert.deepEqual(result.domainFocuses[0].files, [])
  // No changed file can match a precise path check, but the wildcard reading of the focus is there.
  assert.deepEqual(result.specificChecks, [])
  assert.ok(result.advisoryChecks.length > 0)
  assert.ok(result.advisoryChecks.every((check) => check.domain === 'runtime' && check.focusKey === 'engine-runtime'))
  assert.deepEqual(result.general.rules, [...GENERAL_CORE_RULES])
})

test('a missing focus document is reported instead of mixing another domain into the rule set', async () => {
  const runtime = await loadFocus('engine-runtime', { pluginRoot: PLUGIN_ROOT })
  // The changed file hit the editor focus, but only the runtime document was handed over: the
  // default focus must not be substituted for the missing one.
  const mixed = buildInlineRuleSet({
    profileResult: {
      fileProfiles: [{ file: 'Assets/MyPkg/Editor/Window.cs', focus: 'editor-tool', domain: 'editor' }],
      standards: [],
      warnings: []
    },
    focusDocs: { 'engine-runtime': runtime },
    pluginRoot: PLUGIN_ROOT,
    defaultFocus: 'engine-runtime'
  })
  assert.deepEqual(mixed.warnings, ['侧重文件缺失：editor-tool'])
  assert.deepEqual(mixed.domainFocuses, [])
  assert.deepEqual(mixed.advisoryChecks, [])
  assert.deepEqual(mixed.domains, ['editor'])
  // A directory-only scope whose default focus document is missing says so as well.
  const directoryOnly = buildInlineRuleSet({
    profileResult: { fileProfiles: [], standards: [], warnings: [], domains: ['runtime'] },
    focusDocs: {},
    pluginRoot: PLUGIN_ROOT,
    defaultFocus: 'engine-runtime'
  })
  assert.deepEqual(directoryOnly.warnings, ['侧重文件缺失：engine-runtime'])
  assert.deepEqual(directoryOnly.domainFocuses, [])
  assert.deepEqual(directoryOnly.domains, ['runtime'])
})

test('a file whose profile names no focus belongs to the default focus of the rule set', async () => {
  const runtime = await loadFocus('engine-runtime', { pluginRoot: PLUGIN_ROOT })
  // No default focus at resolution time means the file profile carries `focus: ''`; the builder is
  // told the Slice default afterwards and has to attribute the file to it.
  const profileResult = resolveProfiles({
    files: ['Core/Foo.h'],
    profiles: DEFAULT_CODE_PROFILES,
    pluginRoot: PLUGIN_ROOT,
    exists: () => true
  })
  assert.deepEqual(profileResult.fileProfiles.map((profile) => profile.focus), [''])
  const ruleSet = buildInlineRuleSet({
    profileResult,
    focusDocs: { 'engine-runtime': runtime },
    pluginRoot: PLUGIN_ROOT,
    defaultFocus: 'engine-runtime'
  })
  assert.deepEqual(ruleSet.domainFocuses.map((focus) => [focus.key, focus.files]), [['engine-runtime', ['Core/Foo.h']]])
  // The header reaches the runtime focus's precise path check now that the file is not dropped.
  assert.deepEqual(ruleSet.specificChecks.map((check) => check.glob), ['**/*.h'])
  assert.ok(ruleSet.advisoryChecks.length > 0)
  assert.deepEqual(ruleSet.domains, ['runtime'])
})

test('an old-shape file profile without the domain field still classifies by its focus key', () => {
  const ruleSet = buildInlineRuleSet({
    profileResult: {
      fileProfiles: [{ file: 'Runtime/Core/Foo.cpp', focus: 'engine-runtime' }],
      standards: [],
      warnings: []
    },
    focusDocs: {},
    pluginRoot: PLUGIN_ROOT
  })
  assert.deepEqual(ruleSet.warnings, ['侧重文件缺失：engine-runtime'])
  assert.deepEqual(ruleSet.domains, ['runtime'])
})

test('the built-in books ask the child to send its final receipt to the direct parent first; external books stay without that rule', () => {
  const designBook = { module: MODULE, slice: SLICE, pluginRoot: ROOT, sliceDir: '/module/S01', codeExtensions: [] }
  const taskerBook = {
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
  }
  const fixBook = {
    ...taskerBook,
    fixTaskId: 'T1',
    round: 2,
    issuesPath: '/module/S01/S01-R1-issues.json',
    issues: [],
    implTaskBookPath: '/module/S01/tasks/S01-impl.md',
    resultPath: '/module/S01/tasks/S01-R2-result.json',
    scope: SLICE.scope
  }
  const noticeParts = [
    '完成交付、返回最终回执之前',
    '`list_agents`',
    '找到直接父级（派发你的 Lead）',
    '`send_message`',
    '把最终回执原文发给它',
    '然后才返回最终回执'
  ]
  // The five built-in books: the standard Designer book (legacy and B), the Tasker, Reviewer and Fix
  // books, and the mode-aware Designer book (A2, C and auto).
  const builtIns = [
    ['designer standard', designerPrompt({ ...designBook, designTaskId: 'T1' })],
    ['designer B', designerPrompt({ ...designBook, designTaskId: 'T1', workflowMode: 'B' })],
    ['designer A2', designerPrompt({ ...designBook, designTaskId: 'T1', workflowMode: 'A2' })],
    ['designer C', designerPrompt({ ...designBook, designTaskId: 'T1', workflowMode: 'C' })],
    ['designer auto', designerPrompt({ ...designBook, designTaskId: 'T1', workflowMode: 'auto' })],
    ['tasker', taskerPrompt(taskerBook)],
    ['reviewer', reviewerPrompt(REVIEW_BOOK)],
    ['fix', fixPrompt(fixBook)]
  ]
  for (const [label, text] of builtIns) {
    for (const part of noticeParts) assert.ok(text.includes(part), `${label}: missing "${part}"`)
    assert.equal(text.split('把最终回执原文发给它').length - 1, 1, `${label}: the parent notice must appear once`)
    assert.equal(text.split('完成交付、返回最终回执之前').length - 1, 1, `${label}: the parent notice must appear once`)
  }
  // The Reviewer keeps its original no-mid-way-message rule beside the new final-receipt notice.
  for (const [label, text] of [
    ['reviewer', reviewerPrompt(REVIEW_BOOK)],
    ['external reviewer', externalReviewerPrompt(REVIEW_BOOK)]
  ]) {
    assert.ok(text.includes('审查没走完之前不发中途消息'), `${label}: no-mid-message rule missing`)
  }
  // External books never carry the built-in parent wake-up rule: the standard Designer book (legacy and B),
  // the mode-aware Designer book (A2, C and auto), and the external Reviewer book.
  const externals = [
    ['external designer standard', externalDesignerPrompt(designBook)],
    ['external designer B', externalDesignerPrompt({ ...designBook, workflowMode: 'B' })],
    ['external designer A2', externalDesignerPrompt({ ...designBook, workflowMode: 'A2' })],
    ['external designer C', externalDesignerPrompt({ ...designBook, workflowMode: 'C' })],
    ['external designer auto', externalDesignerPrompt({ ...designBook, workflowMode: 'auto' })],
    ['external reviewer', externalReviewerPrompt(REVIEW_BOOK)]
  ]
  for (const [label, text] of externals) {
    for (const part of noticeParts) assert.equal(text.includes(part), false, `${label}: external book must not contain "${part}"`)
    assert.equal(/`send_message`[^\n]*最终回执/.test(text), false, `${label}: external book must not ask for a send_message receipt`)
  }
})
