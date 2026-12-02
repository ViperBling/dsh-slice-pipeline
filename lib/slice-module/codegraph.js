/**
 * Caller lookup for the review package. The patch names the functions it changes; codegraph tells
 * where else those functions are called. The index is never synced here: syncing would write into
 * the user's `.codegraph` directory, so the package says the index may be stale instead.
 */

import { exec } from 'node:child_process'

/** Never look up more than this many names: the reviewer only needs the neighbourhood of a change. */
const MAX_SYMBOLS = 20

/** A symbol that may be put on a command line; anything else is refused before it reaches a shell. */
const SAFE_SYMBOL = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Words that look like a call in code but are not function names. */
const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'function', 'catch', 'new', 'typeof', 'await',
  'else', 'case', 'do', 'delete', 'void', 'in', 'of', 'throw', 'with', 'super', 'yield'
])

/** The call-like part of a line: `name(` with the last name winning. */
const CALL_LIKE = /([A-Za-z_$][\w$]*)\s*\(/g

/** A `@@ ... @@ function name` hunk header: the text after the second `@@` names the enclosing function. */
const HUNK_HEADER = /^@@ [^@]* @@\s*(.*)$/

/** Statement keywords: a line that starts with one of them is code running, never a definition. */
const STATEMENT_PREFIX = /^(?:if|else|for|while|do|switch|case|catch|return|await|throw|new|delete|typeof|yield|in|of|with|super)\b/

/** A named arrow function: `const name = (a) => ...` or `const name = a => ...`. */
const ARROW_DEF = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>/

/** A `function name(` definition, with `export`, `default` or `async` allowed in front of it. */
const FUNCTION_DEF = /(?:^|[^.\w$])function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/

/** First call-like name of a signature; a member call (`x.push(`) has a `.` in front and is skipped. */
const FIRST_CALL = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/

/** What may follow the closing parenthesis of a definition; a colon starts a constructor init list. */
const SIGNATURE_TAIL = /^(?:\{|const\b|noexcept\b|override\b|final\b|->|throws\b|:)/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Last call-like name of one line, `Foo::Bar` reduced to `Bar`, keywords dropped.
 * @param line - one line of source or patch text
 * @returns the name, or null
 */
function lastNameOf(line) {
  let name = null
  for (const match of String(line ?? '').matchAll(CALL_LIKE)) {
    name = match[1]
  }
  if (name === null || KEYWORDS.has(name)) return null
  return name
}

/**
 * Index of the parenthesis that closes the one at `open`.
 * @param text - the line
 * @param open - index of the opening parenthesis
 * @returns the index of the closing one, or -1 when the line is unbalanced
 */
function closingParenOf(text, open) {
  if (open < 0) return -1
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (char === '(') depth += 1
    if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * Name of the function a changed line defines, or null when the line is a statement or a call.
 * Calls are the trap here: in a language written without semicolons `await save(x)`, `list.push(x)`,
 * `assert.equal(a, b)` and `return fail(x)` all look like definitions to a loose pattern. A bare
 * `Name(args)` is a call too, because C and C++ write a return type in front of a definition; a
 * definition ends with a body or a qualifier, and a named arrow function is recognised separately.
 * @param body - one added or removed line, without its leading +/- marker
 * @returns the function name, or null
 */
function definitionNameOf(body) {
  const line = String(body ?? '').trim()
  if (line === '') return null
  // A closing brace from the previous body may sit in front of the line: `} else if (...) {`.
  const signature = line.replace(/^\}+\s*/, '')
  if (STATEMENT_PREFIX.test(signature)) return null
  const arrow = ARROW_DEF.exec(signature)
  if (arrow !== null) return arrow[1]
  const named = FUNCTION_DEF.exec(signature)
  if (named !== null) return named[1]
  const call = FIRST_CALL.exec(signature)
  if (call === null) return null
  const name = call[1]
  if (KEYWORDS.has(name)) return null
  const prefix = signature.slice(0, call.index)
  // An assignment or part of an expression is not a definition.
  if (/=[^>]/.test(prefix)) return null
  const close = closingParenOf(signature, signature.indexOf('(', call.index + name.length))
  if (close < 0) return null
  const tail = signature.slice(close + 1).trim()
  if (tail.startsWith('{')) return name
  if (SIGNATURE_TAIL.test(tail)) return name
  // A declaration without a body still changes an interface; it needs a type or qualifier in front,
  // which a call statement does not have.
  if ((tail === '' || tail.startsWith(';')) && prefix.trim() !== '') return name
  return null
}

/**
 * Names of the functions a patch touches: every enclosing function named by a hunk header first,
 * because those are the functions a change sits in, then the definitions among added and removed
 * lines. Both passes share one cap, so a patch that adds whole files cannot use up the slots before
 * the functions that were actually changed get theirs.
 * @param patchText - patch text decoded as UTF-8
 * @returns up to 20 unique names, hunk headers first
 */
export function symbolsFromPatch(patchText) {
  const names = []
  const seen = new Set()
  const push = (name) => {
    if (name === null || seen.has(name) || names.length >= MAX_SYMBOLS) return
    seen.add(name)
    names.push(name)
  }
  const lines = String(patchText ?? '').split('\n').map((rawLine) => (rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine))
  for (const line of lines) {
    const hunk = HUNK_HEADER.exec(line)
    if (hunk !== null) push(lastNameOf(hunk[1]))
  }
  for (const line of lines) {
    if (!line.startsWith('+') && !line.startsWith('-')) continue
    if (line.startsWith('+++') || line.startsWith('---')) continue
    push(definitionNameOf(line.slice(1)))
  }
  return names
}

/** The first non-empty line of some command output, for a one-line reason. */
function firstLine(text) {
  const line = String(text ?? '').split('\n').map((item) => item.trim()).find((item) => item !== '')
  return line ?? ''
}

/** Turn one codegraph JSON document into `{ ok, callers, reason }`. */
function parseCallers(symbol, stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { ok: false, callers: [], reason: `查 ${symbol} 的调用方返回的不是合法 JSON` }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, callers: [], reason: `查 ${symbol} 的调用方返回的结构看不懂` }
  }
  // A document without a `callers` array is an unknown shape, not a symbol with no callers: the
  // review scope rule that upgrades to a full review depends on telling those two apart.
  if (!Array.isArray(parsed.callers)) {
    return { ok: false, callers: [], reason: `查 ${symbol} 的调用方：codegraph 的输出格式没见过（没有 callers 数组）` }
  }
  const list = parsed.callers
  return {
    ok: true,
    callers: list.filter((item) => isPlainObject(item)).map((item) => ({
      name: String(item.name ?? ''),
      file: String(item.filePath ?? ''),
      line: Number.isInteger(item.startLine) ? item.startLine : null
    })),
    reason: null
  }
}

/**
 * Callers of one symbol, via the codegraph command line. The command has to go through a shell:
 * on Windows `codegraph` is an npm `.cmd` wrapper, and running it without a shell fails with
 * `ENOENT`. The symbol is checked against a strict character set first, so nothing is injected.
 * @param symbol - function name
 * @param options - `{ root, timeoutMs }`; `root` is the repository root to query
 * @returns `{ ok, callers: [{ name, file, line }], reason }`; every failure is a reason, never a throw
 */
export function callersOf(symbol, { root, timeoutMs = 30000 } = {}) {
  const name = String(symbol ?? '')
  if (!SAFE_SYMBOL.test(name)) {
    return Promise.resolve({
      ok: false,
      callers: [],
      reason: `符号 ${name} 含有不允许的字符，没有去查调用方`
    })
  }
  return new Promise((resolve) => {
    exec(`codegraph callers -l 15 -j ${name}`, {
      cwd: root,
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024
    }, (error, stdout, stderr) => {
      const out = String(stdout ?? '')
      const err = String(stderr ?? '')
      if (error !== null && (error.killed === true || (error.signal !== undefined && error.signal !== null)
        || error.code === 'ETIMEDOUT')) {
        resolve({ ok: false, callers: [], reason: `查 ${name} 的调用方超时了（${Math.round(timeoutMs / 1000)} 秒）` })
        return
      }
      if (/not found/i.test(out) || /not found/i.test(err) || /Symbol .* not found/i.test(out)) {
        resolve({ ok: false, callers: [], reason: `索引里没有这个符号（${firstLine(out) || firstLine(err)}）` })
        return
      }
      if (error !== null) {
        const detail = firstLine(err) || firstLine(out) || String(error.message ?? '')
        resolve({ ok: false, callers: [], reason: `codegraph 退出码 ${String(error.code)}：${detail}` })
        return
      }
      resolve(parseCallers(name, out))
    })
  })
}

/**
 * Callers of several symbols, within one overall time budget. Symbols that did not get their turn
 * are listed with a reason instead of being silently dropped.
 * @param symbols - function names
 * @param options - `{ root, totalMs }`
 * @returns `{ results: [{ symbol, ok, callers, reason }], skipped: string[] }`
 */
export async function collectCallers(symbols, { root, totalMs = 300000 } = {}) {
  const list = Array.isArray(symbols) ? symbols.filter((item) => typeof item === 'string' && item !== '') : []
  const started = Date.now()
  const results = []
  const skipped = []
  for (const symbol of list) {
    if (Date.now() - started >= totalMs) {
      skipped.push(symbol)
      continue
    }
    const remaining = totalMs - (Date.now() - started)
    results.push({ symbol, ...(await callersOf(symbol, { root, timeoutMs: Math.max(1000, Math.min(30000, remaining)) })) })
  }
  return { results, skipped }
}
