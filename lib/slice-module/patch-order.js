/**
 * Order the file sections of a raw patch: pure renames first, then headers, then sources, then
 * build scripts, then tests. Only whole sections move; not a single character inside a section
 * changes, so a patch stays byte-identical in content and only its reading order improves.
 */

import { diffHeaderPath, stripCr } from '../review-package.js'

/**
 * Test files: a `test` / `tests` / `__tests__` path segment (any case) or a `*.test.*` /
 * `*_test.*` file name.
 */
export const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)[^/]+(?:\.test|_test)\.[^/]+$/i

const RENAME_GROUP = 0
const HEADER_GROUP = 1
const OTHER_GROUP = 2
const BUILD_GROUP = 3
const TEST_GROUP = 4

const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.inl'])
const BUILD_EXTENSIONS = new Set(['.cmake', '.jam', '.csproj', '.vcxproj', '.sln', '.asmdef', '.asmref'])
const BUILD_NAMES = new Set(['CMakeLists.txt', 'Jamfile', 'Jamrules'])

function baseName(path) {
  const text = String(path ?? '')
  const slash = text.lastIndexOf('/')
  return slash === -1 ? text : text.slice(slash + 1)
}

function extensionOf(path) {
  const name = baseName(path).toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot)
}

function isBuildPath(path) {
  return BUILD_NAMES.has(baseName(path)) || BUILD_EXTENSIONS.has(extensionOf(path))
}

function isHeaderPath(path) {
  return HEADER_EXTENSIONS.has(extensionOf(path))
}

/** Group number of one section; the first matching rule wins. */
function groupOf(section) {
  const lines = section.text.split('\n').map(stripCr)
  const isRenameOnly = lines.some((line) => line.startsWith('rename from '))
    && !lines.some((line) => line.startsWith('@@'))
    && !section.text.includes('GIT binary patch')
  if (isRenameOnly) return RENAME_GROUP
  if (TEST_PATH.test(section.path)) return TEST_GROUP
  if (isBuildPath(section.path)) return BUILD_GROUP
  if (isHeaderPath(section.path)) return HEADER_GROUP
  return OTHER_GROUP
}

function comparePath(left, right) {
  const lowerLeft = left.toLowerCase()
  const lowerRight = right.toLowerCase()
  if (lowerLeft !== lowerRight) return lowerLeft < lowerRight ? -1 : 1
  if (left !== right) return left < right ? -1 : 1
  return 0
}

/**
 * Split a patch at every `diff --git ` line. The text before the first section is returned as the
 * preamble and is not part of any section.
 * @param text - raw patch text
 * @returns {{ preamble: string, sections: Array<{ path: string, text: string }> }}
 */
export function splitPatchSections(text) {
  const source = String(text ?? '')
  if (source === '') return { preamble: '', sections: [] }
  const chunks = source.split(/(?=^diff --git )/m)
  const startsWithSection = chunks[0].startsWith('diff --git ')
  const preamble = startsWithSection ? '' : chunks[0]
  const bodies = startsWithSection ? chunks : chunks.slice(1)
  const sections = bodies.map((chunk) => {
    const firstLine = chunk.split('\n', 1)[0]
    const path = diffHeaderPath(firstLine) ?? stripCr(firstLine)
    return { path, text: chunk }
  })
  return { preamble, sections }
}

/**
 * The old and new path of a rename section, or null when the section is not one. A rename that also
 * edits the content carries both metadata lines and hunks; it still is a rename for the reader.
 * @param section - one `splitPatchSections` section
 * @returns `{ from, to }` or null
 */
export function renamedPathsOf(section) {
  const text = String(section?.text ?? '')
  const from = /^rename from (.+)$/m.exec(text)
  const to = /^rename to (.+)$/m.exec(text)
  if (from === null || to === null) return null
  return { from: stripCr(from[1]).trim(), to: stripCr(to[1]).trim() }
}

function sameMultiset(left, right) {
  if (left.length !== right.length) return false
  const sort = (items) => [...items].sort()
  const sortedLeft = sort(left)
  const sortedRight = sort(right)
  return sortedLeft.every((item, index) => item === sortedRight[index])
}

/**
 * Reorder the sections of a patch. Sections inside a group are ordered by lower-cased path, then by
 * the original path, then by their original position.
 * @param text - raw patch text
 * @returns {{ text: string, order: string[] }} reordered patch and the path order it used
 */
export function orderPatch(text) {
  const source = String(text ?? '')
  const { preamble, sections } = splitPatchSections(source)
  if (sections.length < 2) {
    return { text: source, order: sections.map((section) => section.path) }
  }
  const decorated = sections.map((section, index) => ({ section, index, group: groupOf(section) }))
  decorated.sort((left, right) => (left.group - right.group)
    || comparePath(left.section.path, right.section.path)
    || (left.index - right.index))
  const ordered = decorated.map((item) => item.section)
  if (!sameMultiset(sections.map((section) => section.text), ordered.map((section) => section.text))) {
    throw new Error('patch 分段排序出错：排序前后各段内容不一致')
  }
  return {
    text: preamble + ordered.map((section) => section.text).join(''),
    order: ordered.map((section) => section.path)
  }
}