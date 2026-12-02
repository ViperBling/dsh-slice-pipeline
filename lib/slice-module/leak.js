/**
 * Number-leak check for a raw patch: the added lines of a patch must not carry an internal number
 * or the slice title. Test files are exempt only inside string literals, because those hold fixture
 * data; test names, comments and identifiers in a test file are checked like production code.
 */

import { diffHeaderPath, stripCr } from '../review-package.js'
import { TEST_PATH } from './patch-order.js'

/** Never return more than this many hits: the caller only needs enough to fix the patch. */
const MAX_HITS = 50

/** `test(` / `describe(` / `it(` declaration: its string argument is a test name, not fixture data. */
const TEST_NAME_LINE = /^\s*(?:await\s+)?(?:test|describe|it)(?:\.\w+)*\s*\(/

/** String literal contents: fixture values live here, so they are dropped before matching. */
const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g

/**
 * What to scan on an added line of a test file. Test names, comments and identifiers stay checked,
 * while only string literal contents are exempt. Quotes inside a comment leave the rest of the line
 * unmatched, which keeps the scan fail-closed.
 */
function testFileScanTarget(line) {
  if (TEST_NAME_LINE.test(line.slice(1))) return line
  return line.replace(STRING_LITERAL, "''")
}

/** Path of a `+++ b/<path>` header line; null when the line is not one (or names no file). */
function plusHeaderPathOf(line) {
  const match = /^\+\+\+ b\/(.+)$/.exec(line)
  return match === null ? null : match[1]
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Blank out every occurrence of the user-confirmed exceptions, longest first, so an exception such
 * as `FMT_DEPTH24_UNORM` covers the longer `DXGI_FORMAT_FMT_DEPTH24_UNORM_S8_UINT` while a shorter
 * spelling on the same line is still reported. Matching is a plain substring match, so an
 * exception only has to cover the longer spelling.
 * @param line - one added line of the patch
 * @param exceptions - exception strings from the decisions
 * @returns the line with the exceptions replaced by spaces
 */
function maskExceptions(line, exceptions) {
  let text = line
  for (const exception of exceptions) {
    if (exception === '' || !text.includes(exception)) continue
    text = text.split(exception).join(' '.repeat(exception.length))
  }
  return text
}

/**
 * Find added patch lines that mention one of the needles as a whole identifier, so a needle never
 * matches a longer name (a needle `01` must not hit `010`) while `01_foo`, `01:` and a Chinese title
 * still match.
 * @param patchText - patch text already decoded as UTF-8 (the caller converts latin1 first)
 * @param needles - words that must not appear, e.g. internal numbers and the slice title
 * @param exceptions - words the user allowed through a decision; matched as plain substrings
 * @returns {Array<{ line: number, needle: string, file: string }>} hits, 1-based patch line numbers
 */
export function findIdLeaks(patchText, needles, exceptions = []) {
  const wanted = [...new Set((Array.isArray(needles) ? needles : [])
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value !== ''))]
  if (wanted.length === 0) return []
  const allowed = [...new Set((Array.isArray(exceptions) ? exceptions : [])
    .filter((value) => typeof value === 'string' && value !== ''))]
    .sort((left, right) => right.length - left.length)
  const matchers = wanted.map((needle) => ({
    needle,
    pattern: new RegExp('(?:^|[^A-Za-z0-9])' + escapeRegExp(needle) + '(?![A-Za-z0-9])')
  }))

  const hits = []
  const lines = String(patchText ?? '').split('\n')
  let file = ''
  let inHunk = false
  let afterRemoval = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripCr(lines[index])
    // Every `diff --git` line starts a new file section: reset first, so an unparsable path falls
    // back to the production-file scan instead of inheriting the previous (possibly exempt) file.
    if (line.startsWith('diff --git ')) {
      file = diffHeaderPath(line) ?? ''
      inHunk = false
      afterRemoval = false
      continue
    }
    if (inHunk) {
      // Inside a hunk every `+` line is added content, including one that reads `+++ b/<path>`.
      if (!line.startsWith('+')) continue
      const scanned = TEST_PATH.test(file) ? testFileScanTarget(line) : line
      const target = allowed.length === 0 ? scanned : maskExceptions(scanned, allowed)
      for (const { needle, pattern } of matchers) {
        if (pattern.test(target)) {
          hits.push({ line: index + 1, needle, file })
          break
        }
      }
      if (hits.length >= MAX_HITS) break
      continue
    }
    if (line.startsWith('@@')) {
      inHunk = true
      afterRemoval = false
      continue
    }
    // `+++` is a file header only right after `---` and before the first hunk of that file.
    if (afterRemoval && line.startsWith('+++ ')) {
      file = plusHeaderPathOf(line) ?? ''
      afterRemoval = false
      continue
    }
    afterRemoval = line.startsWith('--- ')
  }
  return hits
}