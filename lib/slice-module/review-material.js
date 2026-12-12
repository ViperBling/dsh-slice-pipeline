/**
 * Product-first review material: one patch, split into what a Reviewer has to read in full and what
 * can be reduced to a summary.
 *
 * The product change is always shown. Ordinary test edits - added test cases, adjusted expectations -
 * are summarised, because reading them in full costs a review round without telling the Reviewer
 * anything about the product. Verification material that may hide a weaker proof stays in full: a test
 * support product, a deleted or skipped test, a removed or weakened assertion, a rename that crosses
 * the test/product boundary, and anything the parser cannot classify with confidence. The caller keeps
 * the archived patch itself; this module only decides what the package shows and what the summary says.
 */

import { parsePatchStats, stripCr } from '../review-package.js'
import { renamedPathsOf, splitPatchSections, TEST_PATH } from './patch-order.js'

/** Upper bound of the Chinese summary, in characters and in bullet lines. */
const MAX_SUMMARY_CHARS = 2400
const MAX_SUMMARY_LINES = 30

/** Test case files named `*.test.*`, `*_test.*`, `*.spec.*` or `*_spec.*`, any case. */
const TEST_CASE_NAME = /(?:^|\/)[^/]+(?:\.test|_test|\.spec|_spec)\.[^/]+$/i
/** A suite file named `tests.js`, `test.py`, `spec.ts` ... at the repository root. */
const ROOT_SUITE_NAME = /^(?:tests?|spec|suite)\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|lua)$/i
/** A directory that holds a suite; every file under it is verification material. */
const TEST_DIRECTORY = /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/i
/** Test support products: helpers, fixtures, mocks, snapshots, harnesses and factories. */
const TEST_SUPPORT = /(?:^|\/)(?:helpers?|support|fixtures?|__fixtures__|mocks?|__mocks__|stubs?|fakes?|factories?|harness|test-utils?|setup|teardown|snapshots?|__snapshots__)(?:\/|$)/i
/** Support directories that mark test material wherever they sit, without a `test/` parent. */
const SHARED_SUPPORT_DIRECTORY = /(?:^|\/)(?:__mocks__|__fixtures__|__snapshots__)(?:\/|$)/i
/** A recorded snapshot; changing it changes what the suite proves. */
const SNAPSHOT_FILE = /\.snap$/i

/** Build and CI definitions whose changes can change what the suite and the build actually do. */
const BUILD_CI_NAMES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
  'makefile', 'gnumakefile', 'dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'jenkinsfile',
  'cmakelists.txt', 'setup.py', 'pyproject.toml', 'build.gradle', 'build.gradle.kts', 'settings.gradle',
  'pom.xml', 'cargo.toml', 'go.mod', 'go.sum', 'tsconfig.json', 'jsconfig.json', 'babel.config.js',
  'babel.config.cjs', 'babel.config.mjs', '.babelrc', '.npmrc', '.nvmrc', 'eslint.config.js',
  'eslint.config.mjs', '.eslintrc', '.eslintrc.js', '.prettierrc', 'vitest.config.js', 'vitest.config.ts',
  'jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts', 'vite.config.js',
  'vite.config.ts', 'webpack.config.js', 'rollup.config.js'])
const BUILD_CI_EXTENSIONS = new Set(['.cmake', '.jam', '.mk', '.csproj', '.vcxproj', '.sln', '.asmdef', '.asmref'])
/** CI directories: a change anywhere below them is a pipeline change. */
const BUILD_CI_DIRECTORY = /(?:^|\/)(?:\.github\/workflows|\.gitlab-ci|\.circleci|\.buildkite)\//

/** A test case declaration in the languages this repository's suites use. */
const TEST_CASE_CALL = /(?:^|[\s;{}()])(?:describe|context|suite|test|it|specify)(?:\.(?:skip|only|todo|concurrent|each))?\s*\(/
/** A pytest or unittest test declaration. */
const TEST_CASE_PY = /^\s*(?:async\s+)?def\s+test_\w+\s*\(/
/** A JUnit, xunit, NUnit or Swift test declaration. */
const TEST_CASE_ATTR = /(?:^|\s)@(?:Test|ParameterizedTest|RepeatedTest|Fact|Theory)\b/
/** A googletest, JUnit 4 or Go test declaration. */
const TEST_CASE_FAMILY = /\b(?:TEST(?:_F|_P|_S)?|void\s+test\w*|func\s+Test\w+)\s*\(/
/** A skipped or focused test, which changes what the suite actually runs. */
const SKIPPED_TEST = /\b(?:describe|context|suite|test|it|specify)\s*\.\s*(?:skip|only|todo)\s*\(/
/** An assertion call, in the shapes the suites of this repository write: node assert, chai, tap, jest, gtest, xunit. */
const ASSERTION_CALL = /\b[Aa]ssert(?:\.\w+)?\b|\b(?:assertThat|assertEquals|XCTAssert\w*|EXPECT_[A-Z_]+|ASSERT_[A-Z_]+|REQUIRE(?:_\w+)?|verify)\b|\bt\.(?:ok|equal|notEqual|deepEqual|deepStrictEqual|throws|throwsAsync|rejects|fail|true|false)\b|\b(?:expect|assert|equal|notEqual|deepEqual|deepStrictEqual|strictEqual|notStrictEqual|ok|fail|throws|throwsAsync|rejects|assertThat)\s*\(/
/** A jest, vitest, chai or sinon assertion chain (`expect(f()).toBe(1)`, `.to.equal(1)`). */
const ASSERTION_CHAIN = /\.(?:toBe|toEqual|toStrictEqual|toMatch|toMatchSnapshot|toThrow|toContain|toHaveLength|toHaveBeenCalled|toHaveBeenCalledWith|toHaveProperty|toHaveReturned|rejects|resolves|to\.)\b/
/** An assertion written as a word: chai's `should`, xunit's `Assert.True`, gtest's `EXPECT_*` was covered above. */
const ASSERTION_WORD = /\b(?:should|XCTAssertTrue|XCTAssertEqual|XCTAssertNil|XCTAssertNotNil)\b/
/** An assertion that can never fail, which weakens the proof even though it is an addition. */
const WEAK_ASSERTION = /\bassert\s*\.\s*ok\s*\(\s*true\s*\)|\bassert\s*\(\s*true\s*\)|\bexpect\s*\(\s*true\s*\)|\bXCTAssertTrue\s*\(\s*true\s*\)|\.(?:toBeTruthy|toBeDefined|toBeFalsy)\s*\(\s*\)/
/** Runtime probes and mocks: their side effects can make a passing suite prove nothing. */
const MOCK_EFFECT = [
  /\bmock\s*\.\s*(?:method|fn|getter|setter|property|constructor|reset|restore|timers|date|module|import)\b/,
  /\b(?:jest|vi|vitest)\s*\.\s*(?:mock|unmock|doMock|spyOn|fn|useFakeTimers|setSystemTime|advanceTimersByTime|runAllTimers)\b/,
  /\bsinon\s*\.\s*(?:stub|spy|mock|useFakeTimers|fake|replace|restore)\b/,
  /\b(?:proxyquire|rewire|mockery|mock-require|nock|msw)\b/,
  /\b(?:useFakeTimers|fakeTimers|setSystemTime|advanceTimersByTime)\b/,
  /\bprocess\s*\.\s*(?:on|exit|kill|abort|chdir)\s*\(/,
  /\bprocess\s*\.\s*env\s*(?:\.\s*\w+\s*=|\[[^\]]+\]\s*=)/,
  /\b(?:global|globalThis|window)\s*\.\s*\w+\s*=/,
  /\bObject\s*\.\s*defineProperty\s*\(\s*(?:global|globalThis|window|process)/
]

/** The last path segment of a path. */
function baseName(path) {
  const text = String(path ?? '')
  const slash = text.lastIndexOf('/')
  return slash === -1 ? text : text.slice(slash + 1)
}

/** The lower-cased extension of a path, with the dot; an empty string when there is none. */
function extensionOf(path) {
  const name = baseName(path).toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot)
}

/** Whether a path is build or CI material, which keeps its full depth. */
function isBuildOrCiPath(path) {
  const text = String(path ?? '')
  if (BUILD_CI_DIRECTORY.test(text)) return true
  if (BUILD_CI_NAMES.has(baseName(text).toLowerCase())) return true
  return BUILD_CI_EXTENSIONS.has(extensionOf(text))
}

/** Whether a path is verification material: a test case, a support product or a snapshot. */
function isVerificationPath(path) {
  const text = String(path ?? '')
  if (text === '') return false
  if (TEST_PATH.test(text) || TEST_CASE_NAME.test(text) || TEST_DIRECTORY.test(text)) return true
  if (ROOT_SUITE_NAME.test(text)) return true
  return SHARED_SUPPORT_DIRECTORY.test(text) || SNAPSHOT_FILE.test(text)
}

/**
 * The printed kind of one path before its content is read.
 * @param path - one changed path
 * @returns `'product'`, `'build'`, `'test-product'`, `'test-case'` or `'test-case-or-product'`
 */
function pathKindOf(path) {
  const text = String(path ?? '')
  if (!isVerificationPath(text)) return isBuildOrCiPath(text) ? 'build' : 'product'
  if (SNAPSHOT_FILE.test(text) || TEST_SUPPORT.test(text)) return 'test-product'
  if (TEST_CASE_NAME.test(text) || ROOT_SUITE_NAME.test(text)) return 'test-case'
  // A plain name under a test directory may be a helper or a suite file; its content decides.
  return 'test-case-or-product'
}

/**
 * The key of the round focus, whether the caller passed the focus object or the key itself.
 * @param focus - a focus object (`{ key, ... }`), a key string, or nothing
 * @returns the focus key, or an empty string
 */
function focusKeyOf(focus) {
  if (typeof focus === 'string') return focus.trim()
  const key = focus !== null && typeof focus === 'object' ? focus.key : ''
  return typeof key === 'string' ? key.trim() : ''
}

/**
 * Whether the round is about verification or debugging tools. Under that focus the tests, probes and
 * harnesses themselves are the product, so their changes are never reduced to a summary.
 * @param focus - the round focus
 * @returns true when the focus key is `verify-tool`
 */
function isVerificationToolFocus(focus) {
  return focusKeyOf(focus) === 'verify-tool'
}

/** Whether one changed line declares a test case. */
function isTestCaseLine(line) {
  const text = String(line ?? '')
  return TEST_CASE_CALL.test(text) || TEST_CASE_PY.test(text) || TEST_CASE_ATTR.test(text)
    || TEST_CASE_FAMILY.test(text)
}

/** Whether one changed line asserts something. */
function isAssertionLine(line) {
  const text = String(line ?? '')
  return ASSERTION_CALL.test(text) || ASSERTION_CHAIN.test(text) || ASSERTION_WORD.test(text)
}

/** Whether these changed lines read like a suite at all, so a plain-named file is a test case. */
function looksLikeTestCase(lines) {
  const list = Array.isArray(lines) ? lines : [String(lines ?? '')]
  return list.some((line) => isTestCaseLine(line)) || list.some((line) => isAssertionLine(line))
}

/** The first changed line that mocks or probes the runtime, or an empty string when none does. */
function mockEffectLine(lines) {
  for (const line of Array.isArray(lines) ? lines : []) {
    if (MOCK_EFFECT.some((pattern) => pattern.test(String(line ?? '')))) return String(line).trim()
  }
  return ''
}

/** One bounded excerpt of a changed line, safe for a Markdown bullet. */
function excerptOf(line) {
  const text = String(line ?? '').replace(/\s+/g, ' ').trim().replaceAll('`', "'")
  if (text === '') return ''
  return text.length > 120 ? `${text.slice(0, 117)}...` : text
}

/**
 * The evidence excerpt of one changed line together with the continuation line of a multi-line
 * assertion (`expect(f())` + `.toBe(1)`), so the Reviewer can find the risk point instead of guessing.
 * @param lines - the changed lines of one side of the section
 * @param index - the index of the line that triggered the risk
 * @returns the bounded evidence text
 */
function evidenceWithContext(lines, index) {
  const text = excerptOf(lines[index])
  const next = excerptOf(lines[index + 1] ?? '')
  const previous = excerptOf(lines[index - 1] ?? '')
  const joined = next !== '' && (next.startsWith('.') || next.startsWith(')'))
    ? `${text} ${next}`
    : text
  const full = text.startsWith('.') && previous !== '' ? `${previous} ${joined}` : joined
  return full.length > 160 ? `${full.slice(0, 157)}...` : full
}

/**
 * Added and removed lines of one patch section, without the section metadata. Only lines inside a
 * hunk count, so a `---` or `+++` file header is never read as a change and a removed line whose
 * content starts with `--` still counts.
 * @param text - one `diff --git` section
 * @returns `{ added, removed, addedLines, removedLines }`
 */
function sectionLineStats(text) {
  const addedLines = []
  const removedLines = []
  let inHunks = false
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripCr(rawLine)
    if (line.startsWith('@@')) {
      inHunks = true
      continue
    }
    if (!inHunks || line.startsWith('\\')) continue
    if (line.startsWith('+')) {
      addedLines.push(line.slice(1))
      continue
    }
    if (line.startsWith('-')) removedLines.push(line.slice(1))
  }
  return { added: addedLines.length, removed: removedLines.length, addedLines, removedLines }
}

/** Whether this section deletes its file. */
function isDeletedSection(text, stats) {
  if (/^\+\+\+\s+\/dev\/null/m.test(String(text ?? ''))) return true
  return stats.added === 0 && stats.removed > 0
}

/** Whether this section adds a new file. */
function isNewSection(text) {
  return /^---\s+\/dev\/null/m.test(String(text ?? ''))
}

/** A readable count clause, e.g. `删改断言 2 处`. */
function countText(label, count) {
  return count > 0 ? `${label} ${count} 处` : ''
}

/**
 * Why an ordinary test section may not be summarised: every reason here is a way the verification
 * could prove less than it did before, and every one of them is kept in full.
 * @param options - `{ section, stats, renamed }`
 * @returns `{ reasons, evidence, testCases, assertions }`; `evidence` is the first line that made the
 *   section stay in full, the counts describe the added ordinary test lines
 */
function testCaseRisksOf({ section, stats, renamed }) {
  const reasons = []
  let evidence = ''
  if (renamed !== null) {
    reasons.push(renamed.crossesBoundary ? '改名跨了测试/产品边界' : '验证文件改名，完整保留')
  }
  if (isDeletedSection(section.text, stats)) {
    reasons.push('删了测试文件')
    return { reasons, evidence: '', testCases: 0, assertions: 0 }
  }
  const removedWithIndex = stats.removedLines.map((line, index) => ({ line, index }))
  const removedAssertions = removedWithIndex.filter((entry) => isAssertionLine(entry.line))
  const removedCases = removedWithIndex.filter((entry) => isTestCaseLine(entry.line))
  if (removedAssertions.length > 0) {
    reasons.push(countText('删改断言', removedAssertions.length))
    evidence = evidenceWithContext(stats.removedLines, removedAssertions[0].index)
  }
  if (removedCases.length > 0) {
    reasons.push(countText('删了测试用例', removedCases.length))
    if (evidence === '') evidence = evidenceWithContext(stats.removedLines, removedCases[0].index)
  }
  if (stats.addedLines.some((line) => SKIPPED_TEST.test(line))) {
    reasons.push('跳过或独占测试')
    if (evidence === '') evidence = excerptOf(stats.addedLines.find((line) => SKIPPED_TEST.test(line)))
  }
  const weakLine = stats.addedLines.find((line) => WEAK_ASSERTION.test(line))
  if (weakLine !== undefined) {
    reasons.push('弱断言')
    if (evidence === '') evidence = excerptOf(weakLine)
  }
  // A mocked runtime or a probe changes what a passing suite proves, even when the suite still has
  // ordinary assertions: fs/network/timer/process behaviour must be visible to the Reviewer.
  const mockLine = mockEffectLine([...stats.removedLines, ...stats.addedLines])
  if (mockLine !== '') {
    reasons.push('有 mock/探针运行时副作用，完整保留')
    if (evidence === '') evidence = excerptOf(mockLine)
  }
  const addedCases = stats.addedLines.filter(isTestCaseLine)
  const addedAssertions = stats.addedLines.filter(isAssertionLine)
  // A suite that only gained lines but no assertion proves nothing about the product; an ordinary new
  // test has a case and at least one recognized assertion.
  if (stats.removed === 0 && stats.added > 0 && addedAssertions.length === 0) {
    reasons.push(isNewSection(section.text) ? '新增测试里没有断言' : '改到的测试里没有断言')
    if (evidence === '') evidence = excerptOf(stats.addedLines.find((line) => line.trim() !== ''))
  }
  return {
    reasons: [...new Set(reasons.filter((reason) => reason !== ''))],
    evidence,
    testCases: addedCases.length,
    assertions: addedAssertions.length
  }
}

/**
 * One classified patch section.
 * @param section - one `splitPatchSections` section
 * @param options - `{ verificationToolFocus }`; under the verification-tool focus the tests are the
 *   product and are kept in full
 * @returns `{ path, kind, added, removed, kept, reasons, renamed, testCases, assertions, excerpt }`
 */
function classifySection(section, { verificationToolFocus = false } = {}) {
  const path = String(section?.path ?? '')
  const stats = sectionLineStats(section?.text)
  const renamed = renamedPathsOf(section)
  const result = {
    path,
    kind: 'product',
    added: stats.added,
    removed: stats.removed,
    kept: true,
    reasons: [],
    renamed: renamed === null ? null : { from: renamed.from, to: renamed.to },
    testCases: 0,
    assertions: 0,
    evidence: '',
    excerpts: []
  }
  // A path the parser could not read may be a test change hiding in a header it does not understand:
  // keep it in the package and say so, because summarising an unknown section is the one way the
  // summary could hide the product.
  if (path === '' || path.startsWith('diff --git ')) {
    result.kind = 'unknown'
    result.reasons = ['无法解析的 patch 段落，完整保留']
    return result
  }
  const newKind = pathKindOf(result.renamed === null ? path : result.renamed.to)
  const oldKind = pathKindOf(result.renamed === null ? path : result.renamed.from)
  const crossesBoundary = result.renamed !== null
    && isVerificationPath(result.renamed.from) !== isVerificationPath(result.renamed.to)
  if (result.renamed !== null && crossesBoundary) {
    result.kind = newKind === 'product' || newKind === 'build' ? 'test-product' : newKind
    result.reasons = ['改名跨了测试/产品边界']
    return result
  }
  // A plain name under a test directory is decided by its content, now read from the changed lines
  // themselves: the raw section text carries diff markers that used to hide a `test(` declaration.
  const changedLines = [...stats.addedLines, ...stats.removedLines]
  const kind = newKind === 'test-case-or-product'
    ? (looksLikeTestCase(changedLines) ? 'test-case' : 'test-product')
    : newKind
  result.kind = kind
  const renamedInfo = result.renamed === null ? null : { ...result.renamed, crossesBoundary: false }
  if (kind === 'test-case') {
    const risk = testCaseRisksOf({ section, stats, renamed: renamedInfo })
    result.reasons = [...risk.reasons]
    result.evidence = risk.evidence
    result.testCases = risk.testCases
    result.assertions = risk.assertions
    // A case name is not enough: at least one real assertion from the added lines is shown, so the
    // Reviewer sees the actual proof and its shape without opening the archive.
    const caseLines = stats.addedLines.filter(isTestCaseLine)
    const assertionLines = stats.addedLines.filter(isAssertionLine)
    const excerpts = []
    const addExcerpt = (line) => {
      const text = excerptOf(line)
      if (text !== '' && !excerpts.includes(text) && excerpts.length < 2) excerpts.push(text)
    }
    if (caseLines.length > 0) addExcerpt(caseLines[0])
    if (assertionLines.length > 0) addExcerpt(assertionLines[0])
    if (excerpts.length < 2) {
      for (const line of [...caseLines, ...assertionLines]) addExcerpt(line)
    }
    result.excerpts = excerpts
    if (verificationToolFocus) {
      result.reasons = [...result.reasons, '本轮侧重是验证/调试工具，测试本身就是产品，完整保留']
      result.kept = true
    } else {
      result.kept = risk.reasons.length > 0 || result.renamed !== null
    }
    return result
  }
  if (kind === 'test-product') {
    result.reasons = ['测试产品（辅助、夹具、mock 或快照），完整保留']
    if (verificationToolFocus) result.reasons.push('本轮侧重是验证/调试工具，完整保留')
    return result
  }
  if (kind === 'build') {
    result.reasons = ['构建或 CI 配置，完整保留']
    return result
  }
  // The product itself is always shown; old and new path of a product rename both matter to the
  // interface reader, which reads the section text on its own.
  result.kind = 'product'
  if (result.renamed !== null && oldKind !== newKind) result.reasons = ['产品文件改名，完整保留']
  return result
}

/**
 * Classify every section of a patch: which files are product, which are verification material, what
 * stays in full and what can be summarised. The archived patch is never touched; this is a view of it.
 *
 * The product statistics and `productText` count the product and build files only, so the caller can
 * decide review scope from the real product size and look up symbols in the product change instead of
 * spending the lookup budget on test helper names.
 * @param patchText - raw patch text, e.g. an ordered `git diff`
 * @param options - `{ focus }`; the round focus, as the key string or the focus object. Under the
 *   verification-tool focus the tests themselves are the product and stay in full
 * @returns `{ sections, productFiles, verificationFiles, keptFiles, omittedFiles, productText,
 *   productStats, productLines, counts, risks }`
 */
export function classifyPatch(patchText, { focus } = {}) {
  const verificationToolFocus = isVerificationToolFocus(focus)
  const { preamble, sections } = splitPatchSections(String(patchText ?? ''))
  // Every classified section keeps the text it was read from, so the caller can build the shown product
  // patch and its statistics from the same records instead of parsing the raw text a second time.
  const classified = sections.map((section, index) => ({
    ...classifySection(section, { verificationToolFocus }), text: String(sections[index]?.text ?? '')
  }))
  const productSections = classified.filter((section) => section.kind === 'product' || section.kind === 'build')
  const verificationSections = classified.filter((section) => section.kind !== 'product'
    && section.kind !== 'build' && section.kind !== 'unknown')
  const keptVerification = verificationSections.filter((section) => section.kept)
  const omitted = verificationSections.filter((section) => !section.kept)
  const productText = productSections.map((section) => section.text).join('')
  const productStats = parsePatchStats(preamble + productText)
  const sum = (list, key) => list.reduce((total, section) => total + (Number.isInteger(section[key]) ? section[key] : 0), 0)
  const counts = {
    productFiles: productSections.length,
    productAdded: sum(productSections, 'added'),
    productRemoved: sum(productSections, 'removed'),
    verificationFiles: verificationSections.length,
    verificationAdded: sum(verificationSections, 'added'),
    verificationRemoved: sum(verificationSections, 'removed'),
    keptFiles: keptVerification.length,
    omittedFiles: omitted.length,
    omittedAdded: sum(omitted, 'added'),
    omittedRemoved: sum(omitted, 'removed')
  }
  const reasonsOf = (section) => (Array.isArray(section.reasons) ? section.reasons : [])
  const filesWithReason = (needle) => keptVerification
    .filter((section) => reasonsOf(section).some((reason) => reason.includes(needle)))
    .map((section) => section.path)
  const risks = {
    // `true` when anything about the verification change makes it unsafe to summarise: a test product,
    // a deleted/skipped/weakened proof, a rename across the boundary, or a section nobody could parse.
    hasFullDepth: keptVerification.length > 0 || classified.some((section) => section.kind === 'unknown'),
    reasons: [...new Set(classified.flatMap((section) => reasonsOf(section)))],
    removedAssertionFiles: filesWithReason('删改断言'),
    deletedTestFiles: filesWithReason('删了测试文件'),
    deletedTestCaseFiles: filesWithReason('删了测试用例'),
    skippedTestFiles: filesWithReason('跳过或独占测试'),
    mockFiles: filesWithReason('mock/探针'),
    weakAssertionFiles: filesWithReason('弱断言'),
    assertionlessTestFiles: keptVerification
      .filter((section) => reasonsOf(section).some((reason) => reason.includes('没有断言')))
      .map((section) => section.path),
    crossBoundaryRenames: keptVerification
      .filter((section) => reasonsOf(section).some((reason) => reason.includes('跨了测试/产品边界')))
      .map((section) => ({ from: section.renamed?.from ?? '', to: section.renamed?.to ?? section.path })),
    testProductFiles: keptVerification.filter((section) => section.kind === 'test-product').map((section) => section.path),
    buildOrCiFiles: classified.filter((section) => section.kind === 'build').map((section) => section.path),
    unparsableFiles: classified.filter((section) => section.kind === 'unknown').map((section) => section.path)
  }
  // Every section still carries its own text so the caller can build the shown patch without parsing
  // the raw text a second time; `sections` exposes the same records.
  return {
    preamble,
    sections: classified,
    productFiles: productSections.map((section) => section.path),
    verificationFiles: verificationSections.map((section) => section.path),
    keptFiles: keptVerification.map((section) => section.path),
    omittedFiles: omitted.map((section) => section.path),
    productText,
    productStats,
    productLines: productStats.added + productStats.removed,
    counts,
    risks
  }
}

/**
 * The shown patch and the bounded Chinese summary of one review round.
 *
 * `primary` is the original patch with the ordinary verification sections removed, in their original
 * order and byte for byte, so it still parses as a diff. Sections kept in full - product, build,
 * test product, risky test - stay exactly as they were. `summary` lists what was kept in full and why,
 * what was reduced to a summary, and where the archived patch with the full text is; it is empty when
 * the patch carries no verification material at all.
 * @param patchText - raw patch text, e.g. an ordered `git diff`
 * @param options - `{ focus, patchPath }`; `patchPath` is the archived full patch, named in the
 *   summary so the Reviewer can open it on demand
 * @returns `{ primary, summary, ...classification }`; the classification fields are the ones
 *   `classifyPatch` returns
 */
export function reviewMaterial(patchText, { focus, patchPath } = {}) {
  const classification = classifyPatch(patchText, { focus })
  const keptText = classification.sections
    .filter((section) => section.kept)
    .map((section) => section.text)
    .join('')
  // The preamble of the diff carries notices about binary content; it is not part of any section and is
  // kept exactly as the archival copy has it, so the shown patch is still the original patch minus the
  // sections that were reduced to a summary.
  const primary = classification.preamble + keptText
  const summary = summaryOf({ classification, patchPath: String(patchPath ?? '') })
  return { primary, summary, ...classification }
}

/**
 * The bounded Chinese summary of the verification material, in Markdown bullet lines.
 * @param options - `{ classification, patchPath }`
 * @returns the summary text, empty when there is nothing to summarise
 */
function summaryOf({ classification, patchPath }) {
  const { counts, sections, risks } = classification
  if (counts.verificationFiles === 0 && risks.buildOrCiFiles.length === 0
    && risks.unparsableFiles.length === 0) return ''
  const lines = []
  let size = 0
  const push = (line) => {
    if (lines.length >= MAX_SUMMARY_LINES || size + line.length + 1 > MAX_SUMMARY_CHARS) return false
    lines.push(line)
    size += line.length + 1
    return true
  }
  if (counts.verificationFiles > 0) {
    push(`- 验证材料：${counts.verificationFiles} 个文件（+${counts.verificationAdded}/-${counts.verificationRemoved} 行）；`
      + `风险测试与测试产品 ${counts.keptFiles} 个完整保留，普通测试 ${counts.omittedFiles} 个只给摘要`
      + `（+${counts.omittedAdded}/-${counts.omittedRemoved} 行）。`)
  }
  if (counts.productFiles > 0) {
    push(`- 产品改动：${counts.productFiles} 个文件（+${counts.productAdded}/-${counts.productRemoved} 行），已在上面完整给出。`)
  }
  if (risks.buildOrCiFiles.length > 0) {
    push(`- 构建/CI 配置 ${risks.buildOrCiFiles.length} 个文件完整保留：${risks.buildOrCiFiles.map(quotePath).join('、')}。`)
  }
  // Risk files are listed before the ordinary test files: a long ordinary list must never hide a kept
  // risk file from the summary (they also stay in the shown patch, but the Reviewer reads the list).
  const listed = [
    ...sections.filter((section) => section.kind !== 'product' && section.kind !== 'build' && section.kept),
    ...sections.filter((section) => section.kind !== 'product' && section.kind !== 'build' && !section.kept)
  ]
  // The pointer to the archive is pushed before the per-file lines so a long list can never push it out:
  // it is the one line that keeps the full text reachable.
  const pointer = patchPath === ''
    ? (counts.omittedFiles > 0 ? '- 只给摘要的普通测试全文在归档 patch 里，需要时按需打开。' : '')
    : `- 完整 patch（含只给摘要的普通测试）：${quotePath(patchPath)}，需要时按需打开。`
  if (pointer !== '') push(pointer)
  const detailLines = listed.map((section) => {
    const reasons = Array.isArray(section.reasons) && section.reasons.length > 0
      ? section.reasons.join('、')
      : '验证材料'
    const evidence = section.evidence === undefined || section.evidence === '' ? '' : `；证据：${section.evidence}`
    if (section.kept) {
      return `- 完整保留 ${quotePath(section.path)}（+${section.added}/-${section.removed} 行）：${reasons}${evidence}。`
    }
    // An ordinary test still carries the evidence the Reviewer would otherwise lose: the case names and
    // the actual assertions that were added, bounded, with the archive pointer below for the full text.
    const excerpts = Array.isArray(section.excerpts) ? section.excerpts.filter((text) => text !== '') : []
    const summary = `${section.testCases} 个用例、${section.assertions} 处断言`
    const excerpt = excerpts.length === 0 ? '' : `；例：${excerpts.join('；')}`
    return `- 只给摘要 ${quotePath(section.path)}（+${section.added}/-${section.removed} 行）：${summary}${excerpt}。`
  })
  let left = 0
  for (let index = 0; index < detailLines.length; index += 1) {
    const remaining = detailLines.length - index
    // Keep one line free for the "还有 N 个" line while more than one detail is left.
    if (lines.length >= MAX_SUMMARY_LINES - (remaining > 1 ? 1 : 0) || !push(detailLines[index])) {
      left = remaining
      break
    }
  }
  if (left > 0) push(`- 另有 ${left} 个验证文件没有逐条列出，分类见归档 patch。`)
  return capSummary(lines)
}

/** Cut a summary line list to the character and line bounds, saying so instead of ending mid-sentence. */
function capSummary(lines) {
  const text = lines.join('\n')
  if (text.length <= MAX_SUMMARY_CHARS) return text
  const marker = '\n- ……摘要已到上限，其余验证文件见归档 patch。'
  const budget = MAX_SUMMARY_CHARS - marker.length
  const cut = text.slice(0, Math.max(0, budget))
  const lastBreak = cut.lastIndexOf('\n')
  return `${cut.slice(0, lastBreak < 0 ? cut.length : lastBreak)}${marker}`
}

/** One path as inline code, so a summary line stays readable. */
function quotePath(path) {
  return `\`${String(path ?? '')}\``
}
