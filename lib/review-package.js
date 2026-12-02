/** Patch parsing helpers shared by the module tool. */

const DIFF_GIT = 'diff --git '

/** Drop one trailing carriage return so CRLF input parses exactly like LF input. */
export function stripCr(line) {
  const text = String(line ?? '')
  return text.endsWith('\r') ? text.slice(0, -1) : text
}

/**
 * Path of the file a `diff --git` line starts, or null when the line is not such a header or its
 * two paths cannot be parsed. Quoted paths (`core.quotePath`) and CRLF input are handled.
 * @param line - one raw line of a unified diff
 * @returns the `b/` side path, or null
 */
export function diffHeaderPath(line) {
  const text = stripCr(line)
  if (!text.startsWith(DIFF_GIT)) return null
  const match = /^(?:"a\/(.+)"|a\/(.+)) (?:"b\/(.+)"|b\/(.+))$/.exec(text.slice(DIFF_GIT.length))
  return match === null ? null : (match[3] ?? match[4] ?? null)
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
