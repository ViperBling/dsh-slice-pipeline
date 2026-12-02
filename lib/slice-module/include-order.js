/**
 * Machine check for include order on the added lines of a patch.
 *
 * Only the three rules a machine can judge are enforced: the class header must come first, the
 * newly added includes of one block must be sorted, and a header must not include itself. Block
 * grouping and the placement rules for declarations stay with the reviewer. Existing blocks are not
 * re-sorted, and an include line that only had its path rewritten (`-`/`+` pair) is not treated as
 * a new line when order is compared.
 */

import { toSlash } from './fs-utils.js'

/** Files whose include order is checked at all. */
export const INCLUDE_FILE = /\.(?:c|cc|cpp|cxx|mm|h|hh|hpp|hxx|inl)$/i
/** Source files: the class-header-first rule only applies to these. */
export const SOURCE_FILE = /\.(?:c|cc|cpp|cxx|mm)$/i
/** Precompiled headers a project may put before the class header. */
export const DEFAULT_PCH = ['UnityPrefix.h', 'pch.h', 'stdafx.h']

/** Header extensions that can name the class header itself. */
const HEADER_FILE = /\.(?:h|hh|hpp|hxx)$/i
const INCLUDE_LINE = /^\s*#\s*include\s*([<"])([^>"]+)[>"]/

/** Comparison key: forward slashes and lower case, as the review standard asks. */
function compareKey(name) {
  return toSlash(name).toLowerCase()
}

/** File name of a possibly slashed path. */
function baseName(path) {
  const text = toSlash(path)
  const index = text.lastIndexOf('/')
  return index === -1 ? text : text.slice(index + 1)
}

/** Drop the extension of a file name. */
function stemOf(name) {
  const text = toSlash(name)
  const slash = text.lastIndexOf('/')
  const dot = text.lastIndexOf('.')
  return dot > slash ? text.slice(slash + 1, dot) : text.slice(slash + 1)
}

/** Parse one patch into added line numbers and the added lines that only rewrote an old include. */
function parsePatch(patchText) {
  const files = new Map()
  const lines = String(patchText ?? '').split('\n')
  const ensure = (path) => {
    if (!files.has(path)) files.set(path, { added: new Set(), rewrites: new Set() })
    return files.get(path)
  }
  let file = ''
  let skipFile = false
  let inHunk = false
  let newLine = 0
  let removedRun = []
  let addedRun = []
  const finishRun = () => {
    if (removedRun.length > 0 && addedRun.length === removedRun.length) {
      for (let index = 0; index < addedRun.length; index += 1) {
        const removed = removedRun[index]
        const added = addedRun[index]
        if (baseName(removed.name).toLowerCase() !== baseName(added.name).toLowerCase()) continue
        files.get(added.path)?.rewrites.add(added.line)
      }
    }
    removedRun = []
    addedRun = []
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index]
    if (line.startsWith('diff --git ')) {
      finishRun()
      file = ''
      skipFile = false
      inHunk = false
      continue
    }
    if (line.startsWith('@@')) {
      finishRun()
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (match === null) {
        inHunk = false
        continue
      }
      inHunk = true
      newLine = Number(match[1])
      if (file !== '' && !skipFile && INCLUDE_FILE.test(file)) ensure(file)
      continue
    }
    if (!inHunk) {
      if (line.startsWith('+++ ')) {
        const raw = line.slice(4).trim()
        skipFile = raw === '/dev/null'
        file = raw.startsWith('b/') ? raw.slice(2) : raw
      }
      continue
    }
    if (line.startsWith('+')) {
      const target = file !== '' && !skipFile && INCLUDE_FILE.test(file) ? ensure(file) : null
      if (target !== null) {
        target.added.add(newLine)
        const match = INCLUDE_LINE.exec(line.slice(1))
        if (match !== null) addedRun.push({ line: newLine, path: file, name: match[2] })
      }
      newLine += 1
      continue
    }
    if (line.startsWith('-')) {
      if (addedRun.length > 0) finishRun()
      const match = INCLUDE_LINE.exec(line.slice(1))
      if (match !== null) removedRun.push({ line: newLine, name: match[2] })
      continue
    }
    if (line.startsWith(' ')) {
      finishRun()
      newLine += 1
      continue
    }
    // '\ No newline at end of file' markers and other lines do not advance the counter.
  }
  finishRun()
  for (const [path, value] of files) {
    if (value.added.size === 0) files.delete(path)
  }
  return files
}

/**
 * Added line numbers per file in a patch: `Map<path, Set<line>>` (1-based new-file lines).
 * Only include-like files are collected; deleted files and removed lines are skipped.
 * @param patchText - unified diff text
 * @returns the map of added line numbers
 */
export function addedLineNumbers(patchText) {
  const map = new Map()
  for (const [path, value] of parsePatch(patchText)) map.set(path, value.added)
  return map
}

/** Split the includes of a file into blocks of consecutive line numbers. */
function includeBlocks(entries) {
  const blocks = []
  let current = []
  for (const entry of entries) {
    if (current.length > 0 && entry.line !== current[current.length - 1].line + 1) {
      blocks.push(current)
      current = []
    }
    current.push(entry)
  }
  if (current.length > 0) blocks.push(current)
  return blocks
}

/** Whether a class header include is present in `entries`; returns its index or -1. */
function ownHeaderIndex(path, entries) {
  const stem = stemOf(baseName(path))
  return entries.findIndex((entry) => (
    HEADER_FILE.test(entry.name) && stemOf(baseName(entry.name)) === stem
  ))
}

/** Whether `name` names one of the precompiled headers. */
function isPch(name, pch) {
  const key = baseName(name).toLowerCase()
  return pch.some((item) => baseName(String(item)).toLowerCase() === key)
}

/**
 * Check one file's include order.
 * @param options - `path` (new path), `content` (file text or null), `added` (added line numbers),
 *   `rewrites` (added lines that only changed the path of an old include), `pch` (precompiled
 *   header names)
 * @returns `{ issues, hints }`; issues are failures, hints are warnings only
 */
export function checkIncludeOrder({ path, content, added, rewrites = new Set(), pch = DEFAULT_PCH }) {
  const issues = []
  const hints = []
  if (content === null || content === undefined) return { issues, hints }
  const lines = String(content).split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const addedSet = added instanceof Set ? added : new Set(Array.isArray(added) ? added : [])
  const rewriteSet = rewrites instanceof Set ? rewrites : new Set(Array.isArray(rewrites) ? rewrites : [])
  const entries = []
  lines.forEach((line, index) => {
    const match = INCLUDE_LINE.exec(line)
    if (match !== null) {
      const lineNumber = index + 1
      entries.push({
        line: lineNumber,
        kind: match[1],
        name: match[2],
        isAdded: addedSet.has(lineNumber),
        isRewrite: rewriteSet.has(lineNumber),
        isNew: addedSet.has(lineNumber) && !rewriteSet.has(lineNumber)
      })
    }
  })

  const ownHeader = SOURCE_FILE.test(path)
    ? (() => {
        const index = ownHeaderIndex(path, entries)
        return index === -1 ? null : entries[index]
      })()
    : null
  if (ownHeader !== null) {
    const addedBefore = entries
      .filter((entry) => entry.line < ownHeader.line && entry.isNew && !isPch(entry.name, pch))
    const touched = ownHeader.isAdded || addedBefore.length > 0
    if (touched) {
      const first = entries.find((entry) => !isPch(entry.name, pch))
      if (first !== undefined && first.line !== ownHeader.line) {
        const line = ownHeader.isAdded ? ownHeader.line : (addedBefore[0]?.line ?? ownHeader.line)
        issues.push({
          file: path,
          line,
          message: `本类头文件 ${ownHeader.name} 要排在第一个 include（预编译头之后）`
        })
      }
    }
  }

  // The precompiled header and the class header sit first by rule 1 and never take part in the
  // dictionary order of the remaining includes.
  const fixedLines = new Set()
  if (ownHeader !== null) fixedLines.add(ownHeader.line)
  for (const block of includeBlocks(entries)) {
    const sortable = block.filter((entry) => !fixedLines.has(entry.line) && !isPch(entry.name, pch))
    const fresh = sortable.filter((entry) => entry.isNew)
    for (let index = 1; index < fresh.length; index += 1) {
      const previous = fresh[index - 1]
      const entry = fresh[index]
      if (compareKey(previous.name) > compareKey(entry.name)) {
        issues.push({
          file: path,
          line: entry.line,
          message: `新增的 include 没按字典序：${entry.name} 应该排在 ${previous.name} 前面`
        })
      }
    }
    for (const entry of fresh) {
      const position = sortable.indexOf(entry)
      let previous = null
      for (let index = position - 1; index >= 0; index -= 1) {
        if (!sortable[index].isNew) {
          previous = sortable[index]
          break
        }
      }
      let next = null
      for (let index = position + 1; index < sortable.length; index += 1) {
        if (!sortable[index].isNew) {
          next = sortable[index]
          break
        }
      }
      if (previous !== null && next !== null && compareKey(previous.name) > compareKey(next.name)) {
        continue
      }
      if (previous !== null && compareKey(previous.name) > compareKey(entry.name)) {
        issues.push({
          file: path,
          line: entry.line,
          message: `新增的 include 没按字典序：${entry.name} 应该排在 ${previous.name} 前面`
        })
      } else if (next !== null && compareKey(entry.name) > compareKey(next.name)) {
        issues.push({
          file: path,
          line: entry.line,
          message: `新增的 include 没按字典序：${next.name} 应该排在 ${entry.name} 前面`
        })
      }
    }
  }

  if (HEADER_FILE.test(path)) {
    for (const entry of entries) {
      if (!entry.isAdded) continue
      if (isSelfInclude(path, entry.name)) {
        issues.push({ file: path, line: entry.line, message: `头文件 ${baseName(path)} include 了自己` })
      }
    }
  }

  for (const block of includeBlocks(entries)) {
    for (const entry of block) {
      if (!entry.isAdded) continue
      const others = block.filter((item) => !item.isAdded)
      if (others.length === 0) continue
      if (others.every((item) => item.kind !== entry.kind)) {
        hints.push({
          file: path,
          line: entry.line,
          message: `新增的 ${entry.name} 和同块的 include 写法不同，项目头、第三方头、系统头要分块，请审查确认`
        })
      }
    }
  }

  return { issues, hints }
}

/** Whether `includeName` resolves to the file itself, so a header would include itself. */
function isSelfInclude(path, includeName) {
  const name = compareKey(includeName)
  const self = compareKey(path)
  if (name.includes('/')) return self === name || self.endsWith(`/${name}`)
  return baseName(name) === baseName(self)
}

/**
 * Check every touched include-like file of a patch.
 * @param options - `patchText`, `readFile(path) => content | null`, `pch`, `exceptions`
 *   (delivery `includeExceptions` entries `{ file, reason }`)
 * @returns `{ issues, hints, excepted }`
 */
export async function findIncludeIssues({ patchText, readFile, pch = DEFAULT_PCH, exceptions = [] } = {}) {
  const files = parsePatch(patchText)
  const exceptedFiles = new Set(
    (Array.isArray(exceptions) ? exceptions : [])
      .map((item) => (typeof item?.file === 'string' ? toSlash(item.file).toLowerCase() : ''))
      .filter((file) => file !== '')
  )
  const issues = []
  const hints = []
  const excepted = []
  for (const [path, value] of files) {
    const content = await readFile(path)
    if (content === null || content === undefined) continue
    const result = checkIncludeOrder({
      path, content, added: value.added, rewrites: value.rewrites, pch
    })
    if (exceptedFiles.has(toSlash(path).toLowerCase())) {
      for (const issue of result.issues) excepted.push({ ...issue, reason: reasonOf(exceptions, path) })
      for (const hint of result.hints) hints.push(hint)
      continue
    }
    issues.push(...result.issues)
    hints.push(...result.hints)
  }
  return { issues, hints, excepted }
}

/** Reason recorded for an excepted file, or an empty string. */
function reasonOf(exceptions, path) {
  const key = toSlash(path).toLowerCase()
  const found = (Array.isArray(exceptions) ? exceptions : [])
    .find((item) => typeof item?.file === 'string' && toSlash(item.file).toLowerCase() === key)
  return typeof found?.reason === 'string' ? found.reason : ''
}
