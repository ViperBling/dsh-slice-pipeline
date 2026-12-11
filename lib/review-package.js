/** Patch parsing helpers shared by the module tool. */

import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'

const DIFF_GIT = 'diff --git '

/** Drop one trailing carriage return so CRLF input parses exactly like LF input. */
export function stripCr(line) {
  const text = String(line ?? '')
  return text.endsWith('\r') ? text.slice(0, -1) : text
}

/**
 * Both paths of a `diff --git` line, or null when the line is not such a header or its two paths
 * cannot be parsed. Quoted paths (`core.quotePath`) and CRLF input are handled.
 * @param line - one raw line of a unified diff
 * @returns `{ from, to }` with the `a/` and `b/` side paths, or null
 */
export function diffHeaderPaths(line) {
  const text = stripCr(line)
  if (!text.startsWith(DIFF_GIT)) return null
  const match = /^(?:"a\/(.+)"|a\/(.+)) (?:"b\/(.+)"|b\/(.+))$/.exec(text.slice(DIFF_GIT.length))
  if (match === null) return null
  return { from: match[1] ?? match[2] ?? null, to: match[3] ?? match[4] ?? null }
}

/**
 * Path of the file a `diff --git` line starts, or null when the line is not such a header or its
 * two paths cannot be parsed. Quoted paths (`core.quotePath`) and CRLF input are handled.
 * @param line - one raw line of a unified diff
 * @returns the `b/` side path, or null
 */
export function diffHeaderPath(line) {
  return diffHeaderPaths(line)?.to ?? null
}

/**
 * 从 unified diff 里数出文件清单与增删行。
 * 不认识的行（index/---/+++/mode 等元信息）直接跳过。
 */
export function parsePatchStats(text) {
  const files = []
  let current = null
  let hunks = 0
  let added = 0
  let removed = 0

  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith(DIFF_GIT)) {
      // Unparsable headers keep the raw text as the file identity: stats only need a stable label.
      const path = diffHeaderPath(line) ?? stripCr(line).slice(DIFF_GIT.length).trim()
      current = { path, hunks: 0, added: 0, removed: 0 }
      files.push(current)
      continue
    }
    if (line.startsWith('@@')) {
      hunks += 1
      if (current) current.hunks += 1
      continue
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) {
      added += 1
      if (current) current.added += 1
      continue
    }
    if (line.startsWith('-')) {
      removed += 1
      if (current) current.removed += 1
    }
  }

  return { files, hunks, added, removed }
}

/** Exact bytes of a patch input; strings are the raw-byte latin1 form used by the snapshot reader. */
function patchBytesOf(input) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) return Buffer.from(input)
  return Buffer.from(String(input ?? ''), 'latin1')
}

/** Lines with their original LF bytes retained; Unicode line separators are ordinary content. */
function physicalLines(text) {
  return text === '' ? [] : text.split(/(?<=\n)/)
}

/** Decode Git's quoted path escapes into original bytes; malformed input is not a usable path. */
function decodeQuotedPath(text) {
  const bytes = []
  const simple = { a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '\\': 0x5c, '"': 0x22 }
  for (let index = 0; index < text.length;) {
    const char = text[index]
    if (char === '"') return null
    if (char !== '\\') {
      bytes.push(text.charCodeAt(index))
      index += 1
      continue
    }
    index += 1
    if (index >= text.length) return null
    const escaped = text[index]
    if (/^[0-7]$/.test(escaped)) {
      const digits = text.slice(index, index + 3)
      if (!/^[0-7]{1,3}$/.test(digits)) return null
      const value = Number.parseInt(digits, 8)
      if (value > 255) return null
      bytes.push(value)
      index += digits.length
      continue
    }
    if (!Object.hasOwn(simple, escaped)) return null
    bytes.push(simple[escaped])
    index += 1
  }
  return Buffer.from(bytes)
}

/** Decode one path from the raw patch bytes, including Git's quoted path escape syntax. */
function rawPath(raw) {
  const text = stripCr(raw)
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) return null
    const decoded = decodeQuotedPath(text.slice(1, -1))
    return decoded === null || !isUtf8(decoded) ? null : decoded.toString('utf8')
  }
  return Buffer.from(text, 'latin1').toString('utf8')
}

/** Path of one ---/+++ label, with `/dev/null` represented by an empty string. */
function labelPath(line, side) {
  const text = stripCr(line).split('\t', 1)[0]
  if (text === '/dev/null') return ''
  const quoted = text.startsWith('"')
  const prefix = quoted ? `"${side}/` : `${side}/`
  if (!text.startsWith(prefix)) return null
  const decoded = rawPath(text)
  return decoded === null ? null : decoded.slice(2)
}

/** End of one quoted path token, or -1 when its closing quote is missing. */
function quotedTokenEnd(text, start) {
  for (let index = start + 1; index < text.length;) {
    if (text[index] === '\\') {
      index += 2
      continue
    }
    if (text[index] === '"') return index
    index += 1
  }
  return -1
}

/** Header paths are reliable only when their quoted tokens or a/ to b/ separator are unambiguous. */
function humanHeaderPaths(firstLine) {
  const text = stripCr(firstLine)
  if (!text.startsWith(DIFF_GIT)) return null
  const body = text.slice(DIFF_GIT.length)
  if (body.startsWith('"')) {
    const firstEnd = quotedTokenEnd(body, 0)
    if (firstEnd < 0 || body[firstEnd + 1] !== ' ' || body[firstEnd + 2] !== '"') return null
    const secondStart = firstEnd + 2
    const secondEnd = quotedTokenEnd(body, secondStart)
    if (secondEnd !== body.length - 1) return null
    const from = rawPath(body.slice(0, firstEnd + 1))
    const to = rawPath(body.slice(secondStart, secondEnd + 1))
    if (from === null || to === null || !from.startsWith('a/') || !to.startsWith('b/')) return null
    return { from: from.slice(2), to: to.slice(2) }
  }
  const separator = body.indexOf(' b/')
  if (separator <= 0 || separator !== body.lastIndexOf(' b/')) return null
  const from = body.slice(0, separator)
  const to = body.slice(separator + 3)
  if (!from.startsWith('a/') || to === '') return null
  return { from: rawPath(from.slice(2)), to: rawPath(to) }
}

/**
 * Parse one complete file section without trusting its ambiguous header. Rename metadata wins,
 * followed by the old/new file labels; an ambiguous shape stays explicitly unreliable.
 */
function humanSectionOf(text) {
  const lines = String(text).split('\n')
  let renameFrom = null
  let renameTo = null
  let oldLabel = null
  let newLabel = null
  let modeStatus = ''
  for (let index = 1; index < lines.length; index += 1) {
    const line = stripCr(lines[index])
    if (line.startsWith('@@')) break
    if (line.startsWith('new file mode ')) {
      modeStatus = 'A'
      continue
    }
    if (line.startsWith('deleted file mode ')) {
      modeStatus = 'D'
      continue
    }
    if (line.startsWith('rename from ')) {
      renameFrom = rawPath(line.slice('rename from '.length))
      continue
    }
    if (line.startsWith('rename to ')) {
      renameTo = rawPath(line.slice('rename to '.length))
      continue
    }
    if (line.startsWith('--- ')) {
      oldLabel = labelPath(line.slice(4), 'a')
      continue
    }
    if (line.startsWith('+++ ')) {
      newLabel = labelPath(line.slice(4), 'b')
    }
  }
  let from = null
  let to = null
  let status = ''
  let reliable = false
  if (renameFrom !== null || renameTo !== null) {
    reliable = typeof renameFrom === 'string' && renameFrom !== ''
      && typeof renameTo === 'string' && renameTo !== ''
    if (reliable) {
      from = renameFrom
      to = renameTo
      status = 'rename'
    }
  } else if (oldLabel !== null || newLabel !== null) {
    reliable = oldLabel !== null && newLabel !== null
    if (reliable) {
      status = oldLabel === '' ? 'A' : newLabel === '' ? 'D' : 'M'
      from = oldLabel === '' ? newLabel : oldLabel
      to = newLabel === '' ? oldLabel : newLabel
      reliable = from !== '' && to !== ''
    }
  } else if (modeStatus !== '') {
    const paths = humanHeaderPaths(lines[0] ?? '')
    if (paths !== null && paths.from !== '' && paths.to !== '' && paths.from === paths.to) {
      from = modeStatus === 'A' ? paths.to : paths.from
      to = from
      status = modeStatus
      reliable = true
    }
  } else {
    const paths = humanHeaderPaths(lines[0] ?? '')
    if (paths !== null && paths.from !== '' && paths.to !== '') {
      from = paths.from
      to = paths.to
      status = from === to ? 'M' : 'rename'
      reliable = true
    }
  }
  const header = humanHeaderPaths(lines[0] ?? '')
  return {
    text,
    from,
    to,
    path: to ?? from ?? header?.to ?? header?.from ?? stripCr(lines[0] ?? ''),
    status,
    reliable
  }
}

/** Split only at a real `diff --git` line start after a physical LF or the beginning of the patch. */
function splitHumanSections(source) {
  const lines = physicalLines(source)
  let preamble = ''
  const sections = []
  let current = null
  for (const line of lines) {
    if (line.startsWith(DIFF_GIT)) {
      if (current !== null) sections.push(current)
      current = line
    } else if (current === null) {
      preamble += line
    } else {
      current += line
    }
  }
  if (current !== null) sections.push(current)
  return { preamble, sections: sections.map(humanSectionOf) }
}

/** Change identities of this exact patch range, with renames split into old and new evidence. */
function humanChangesOf(sections) {
  const changes = []
  for (const section of sections) {
    if (!section.reliable) continue
    if (section.status === 'rename' && section.from !== section.to) {
      changes.push({ status: 'D', path: section.from }, { status: 'A', path: section.to })
    } else if (['A', 'D', 'M'].includes(section.status)) {
      changes.push({ status: section.status, path: section.to })
    }
  }
  return changes
}

/** Human-only hunk statistics; file headers never hide content such as `---- old` or `++++ new`. */
function humanStatsOf(sections) {
  const files = []
  let hunks = 0
  let added = 0
  let removed = 0
  for (const section of sections) {
    const current = { path: section.path, hunks: 0, added: 0, removed: 0 }
    files.push(current)
    let inHunk = false
    for (const line of section.text.split('\n')) {
      if (line.startsWith('@@')) {
        inHunk = true
        hunks += 1
        current.hunks += 1
        continue
      }
      if (!inHunk) continue
      if (line.startsWith('+')) {
        added += 1
        current.added += 1
      } else if (line.startsWith('-')) {
        removed += 1
        current.removed += 1
      }
    }
  }
  return { files, hunks, added, removed }
}

/**
 * Derive a human-review patch from original bytes by omitting complete, reliably parsed file sections.
 * The returned `bytes` are authoritative and byte-for-byte preserve every retained section; `text` is
 * only a UTF-8 preview for inline Markdown. Statistics use the same retained sections and real hunks.
 * @param patchInput - original bytes, or the raw-byte latin1 string used by the snapshot reader
 * @param shouldOmit - optional sync or async predicate receiving the section and exact-range changes
 * @returns `{ bytes, text, previewReliable, patchStats, sha256, omittedFiles }` for the derived view
 */
export async function deriveHumanReviewPatch(patchInput, shouldOmit) {
  const source = patchBytesOf(patchInput).toString('latin1')
  const { preamble, sections } = splitHumanSections(source)
  const changes = humanChangesOf(sections)
  const retained = []
  const omittedFiles = []
  for (const section of sections) {
    const omit = section.reliable && typeof shouldOmit === 'function'
      ? await shouldOmit(section, changes)
      : false
    if (omit === true) omittedFiles.push(section.path)
    else retained.push(section)
  }
  const bytes = Buffer.from(preamble + retained.map((section) => section.text).join(''), 'latin1')
  const previewReliable = isUtf8(bytes)
  return {
    bytes,
    text: previewReliable ? bytes.toString('utf8') : '',
    previewReliable,
    patchStats: humanStatsOf(retained),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    omittedFiles
  }
}
