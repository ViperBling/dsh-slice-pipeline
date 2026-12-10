/**
 * Caller lookup for the review package. The patch names the functions it changes; codegraph tells
 * where else those functions are called. The index is never synced here: syncing would write into
 * the user's `.codegraph` directory, so the package says the index may be stale instead.
 *
 * The lookups are bounded on purpose: at most a few child processes run at once, the whole round has
 * a short wall-clock budget and one stuck symbol cannot keep the others waiting. A command or an index
 * that is not there is told apart from a symbol that is merely missing, so a repository without an
 * index stops after the first probe instead of starting a process for every name.
 */

import { spawn } from 'node:child_process'

/** Never look up more than this many names: the reviewer only needs the neighbourhood of a change. */
const MAX_SYMBOLS = 20

/** Default wall-clock budget of one round of lookups. */
const DEFAULT_TOTAL_MS = 25000

/** Default budget of one symbol; a stuck symbol gives its worker slot back after this. */
const DEFAULT_SYMBOL_TIMEOUT_MS = 8000

/** Default number of lookups running at the same time. */
const DEFAULT_CONCURRENCY = 4

/** Hard upper bound of the concurrency a caller may ask for. */
const MAX_CONCURRENCY = 8

/** Output larger than this is treated as a broken command, not as a huge caller list. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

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

/** Command line whose stderr says the tool itself is missing. */
const MISSING_COMMAND = /command not found|not recognized as an internal or external command|no such file or directory|\bENOENT\b/i

/** Output of `codegraph` when the repository has no index yet: the CLI says `CodeGraph not initialized`. */
const MISSING_INDEX = /(?:\bcodegraph\b|\bindex\b|代码[图谱库])[^\n]*(?:not found|missing|unavailable|not initialized)|no (?:codegraph )?index|index (?:does not exist|未初始化|不存在|没有建立)|run\s+["']?codegraph (?:init|sync|index)/i

/** Output that means one symbol has no entry in an existing index. */
const MISSING_SYMBOL = /symbol[^\n]*not found|not found[^\n]*symbol|no such symbol|找不到[^\n]*符号|符号[^\n]*(?:不存在|未收录)/i

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A readable duration, seconds above one second and milliseconds below. */
function durationText(ms) {
  const value = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (value >= 1000) return `${Number((value / 1000).toFixed(1))} 秒`
  return `${Math.round(value)} 毫秒`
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
export function definitionNameOf(body) {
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

/** Turn one codegraph JSON document into `{ ok, callers, reason, errorKind }`. */
function parseCallers(symbol, stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return {
      ok: false, callers: [], reason: `查 ${symbol} 的调用方返回的不是合法 JSON`, errorKind: 'parse-error'
    }
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false, callers: [], reason: `查 ${symbol} 的调用方返回的结构看不懂`, errorKind: 'parse-error'
    }
  }
  // A document without a `callers` array is an unknown shape, not a symbol with no callers: the
  // review scope rule that upgrades to a full review depends on telling those two apart.
  if (!Array.isArray(parsed.callers)) {
    return {
      ok: false,
      callers: [],
      reason: `查 ${symbol} 的调用方：codegraph 的输出格式没见过（没有 callers 数组）`,
      errorKind: 'parse-error'
    }
  }
  const list = parsed.callers
  return {
    ok: true,
    callers: list.filter((item) => isPlainObject(item)).map((item) => ({
      name: String(item.name ?? ''),
      file: String(item.filePath ?? ''),
      line: Number.isInteger(item.startLine) ? item.startLine : null
    })),
    reason: null,
    errorKind: null
  }
}

/** Kill the whole tree: a shell child usually has its own children. */
function killTree(child) {
  if (typeof child.pid !== 'number') return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    killer.on('error', () => {})
    if (killer.stdout) killer.stdout.resume()
    if (killer.stderr) killer.stderr.resume()
    return
  }
  try {
    // The child was started as the leader of its own process group, so the minus sign reaches the
    // whole tree instead of only the shell wrapper.
    process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    try {
      child.kill('SIGKILL')
    } catch (nested) {
      // The process is already gone: nothing left to kill.
    }
  }
}

/**
 * Callers of one symbol, via the codegraph command line. The command has to go through a shell:
 * on Windows `codegraph` is an npm `.cmd` wrapper, and running it without a shell fails with
 * `ENOENT`. The symbol is checked against a strict character set first, so nothing is injected.
 * Every failure ends up in `reason` and `errorKind`; this never throws and never keeps a child alive.
 * @param symbol - function name
 * @param options - `{ root, timeoutMs, signal }`; `root` is the repository root to query, `signal`
 *   stops the lookup early and is answered with `errorKind: 'total-timeout'`
 * @returns `{ ok, callers: [{ name, file, line }], reason, errorKind }`
 */
export function callersOf(symbol, { root, timeoutMs = DEFAULT_SYMBOL_TIMEOUT_MS, signal } = {}) {
  const name = String(symbol ?? '')
  if (!SAFE_SYMBOL.test(name)) {
    return Promise.resolve({
      ok: false, callers: [], reason: `符号 ${name} 含有不允许的字符，没有去查调用方`, errorKind: 'invalid-symbol'
    })
  }
  // An already finished round must not start a process at all, not even one that is killed right away.
  if (signal?.aborted === true) {
    return Promise.resolve({
      ok: false,
      callers: [],
      reason: `查 ${name} 的调用方时总时间已经用完，没有启动查询`,
      errorKind: 'total-timeout'
    })
  }
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : DEFAULT_SYMBOL_TIMEOUT_MS
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let outputOverflow = false
    let timeoutTimer = null
    let killed = false
    const options = { cwd: root, shell: true, windowsHide: true }
    if (process.platform !== 'win32') options.detached = true
    const child = spawn(`codegraph callers -l 15 -j ${name}`, options)

    /** Hand the answer back once; later events of the same child are ignored. */
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      signal?.removeEventListener?.('abort', onAbort)
      if (child.stdout) child.stdout.destroy()
      if (child.stderr) child.stderr.destroy()
      resolve(value)
    }

    /** Stop the child tree once, whichever reason ended the lookups first. */
    const stopChild = () => {
      if (killed) return
      killed = true
      killTree(child)
    }

    const onAbort = () => {
      stopChild()
      finish({
        ok: false,
        callers: [],
        reason: `查 ${name} 的调用方时总时间用完，已经中止`,
        errorKind: 'total-timeout'
      })
    }

    const readChunk = (current, chunk) => {
      if (settled) return current
      const text = String(chunk)
      const size = Buffer.byteLength(text)
      if (current.bytes + size > MAX_OUTPUT_BYTES) {
        outputOverflow = true
        stopChild()
        finish({
          ok: false,
          callers: [],
          reason: `查 ${name} 的调用方输出太多（超过 ${MAX_OUTPUT_BYTES / 1024 / 1024} MB），已经中止`,
          errorKind: 'exec-error'
        })
        return current
      }
      return { text: current.text + text, bytes: current.bytes + size }
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const next = readChunk({ text: stdout, bytes: stdoutBytes }, chunk)
        stdout = next.text
        stdoutBytes = next.bytes
      })
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const next = readChunk({ text: stderr, bytes: stderrBytes }, chunk)
        stderr = next.text
        stderrBytes = next.bytes
      })
    }
    child.on('error', (error) => {
      stopChild()
      const detail = firstLine(error?.message) || String(error?.message ?? '')
      const missing = error?.code === 'ENOENT' || MISSING_COMMAND.test(detail)
      finish({
        ok: false,
        callers: [],
        reason: missing
          ? `codegraph 命令用不了，查不了 ${name} 的调用方（${detail}）`
          : `启动 codegraph 查询 ${name} 的调用方失败（${detail}）`,
        errorKind: missing ? 'unavailable' : 'exec-error'
      })
    })
    child.on('close', (code) => {
      if (settled) return
      if (outputOverflow) return
      const out = stdout
      const err = stderr
      const detail = firstLine(err) || firstLine(out)
      // A successful run whose output is the caller document answers directly. The document holds
      // names and paths chosen by the project (`handleENOENT`, `enoent.js`), so it must be parsed
      // before any error wording is looked for in it.
      if (code === 0 && out.trimStart().startsWith('{')) {
        finish(parseCallers(name, out))
        return
      }
      // One absent symbol is not a broken repository, and the symbol name is chosen by the project:
      // `buildIndexNotHereXYZ` or `handleENOENT` must not be read as a missing index or command.
      if (code !== 127 && (MISSING_SYMBOL.test(err) || MISSING_SYMBOL.test(out))) {
        finish({
          ok: false,
          callers: [],
          reason: `索引里没有这个符号（${detail}）`,
          errorKind: 'not-found'
        })
        return
      }
      if (MISSING_COMMAND.test(err) || MISSING_COMMAND.test(out) || code === 127) {
        finish({
          ok: false,
          callers: [],
          reason: `codegraph 命令用不了，查不了 ${name} 的调用方${detail === '' ? '' : `（${detail}）`}`,
          errorKind: 'unavailable'
        })
        return
      }
      if (MISSING_INDEX.test(err) || MISSING_INDEX.test(out)) {
        finish({
          ok: false,
          callers: [],
          reason: `这个仓库还没有 codegraph 索引，查不了 ${name} 的调用方${detail === '' ? '' : `（${detail}）`}`,
          errorKind: 'unavailable'
        })
        return
      }
      if (code !== 0) {
        finish({
          ok: false,
          callers: [],
          reason: `codegraph 退出码 ${String(code)}：${detail}`,
          errorKind: 'exec-error'
        })
        return
      }
      finish(parseCallers(name, out))
    })
    timeoutTimer = setTimeout(() => {
      stopChild()
      finish({
        ok: false,
        callers: [],
        reason: `查 ${name} 的调用方超时了（${durationText(budget)}）`,
        errorKind: 'timeout'
      })
    }, budget)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * Wait for one lookup, but hand back a fallback the moment the round budget is over. The lookup keeps
 * running in the background; a promise that rejects after the race was decided is still handled here.
 * @param promise - the lookup
 * @param signal - the round's abort signal
 * @param fallback - called to build the value on abort
 * @returns the lookup value or the fallback
 */
function withAbort(promise, signal, fallback) {
  if (signal?.aborted === true) return Promise.resolve(fallback())
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => done(fallback())
    signal?.addEventListener?.('abort', onAbort, { once: true })
    Promise.resolve(promise).then(done, (error) => done(fallback(error)))
  })
}

/** Normalise one lookup answer so a substituted lookup cannot leave holes in the lists. */
function outcomeOf(symbol, value) {
  const source = isPlainObject(value) ? value : {}
  const callers = Array.isArray(source.callers) ? source.callers.filter((item) => isPlainObject(item)) : []
  return {
    symbol,
    ok: source.ok === true,
    callers,
    reason: typeof source.reason === 'string' && source.reason !== '' ? source.reason : null,
    errorKind: typeof source.errorKind === 'string' && source.errorKind !== '' ? source.errorKind : null
  }
}

/**
 * Callers of several symbols, within one overall time budget and a bounded number of child processes.
 * Every name ends up in exactly one of `results` and `skipped`, in the order it was handed in. A
 * repository-level failure (no command, no index) stops the round: the names that never got a worker
 * are answered with the same reason instead of starting a process each.
 * @param symbols - function names
 * @param options - `{ root, totalMs, concurrency, perSymbolTimeoutMs, lookup }`; `lookup` replaces
 *   `callersOf` in tests and must return the same shape
 * @returns `{ results, skipped, timedOut, budgetMs }`
 */
export async function collectCallers(symbols, {
  root, totalMs = DEFAULT_TOTAL_MS, concurrency = DEFAULT_CONCURRENCY, perSymbolTimeoutMs = DEFAULT_SYMBOL_TIMEOUT_MS,
  lookup
} = {}) {
  const list = [...new Set(
    (Array.isArray(symbols) ? symbols : []).filter((item) => typeof item === 'string' && item !== '')
  )]
  const requestedTotal = Number.isFinite(totalMs) && totalMs > 0 ? Math.round(totalMs) : DEFAULT_TOTAL_MS
  const budgetMs = Math.min(requestedTotal, DEFAULT_TOTAL_MS)
  // A caller that passes a width gets it clamped into the supported range; only a missing or
  // unusable value falls back to the default.
  const requestedWidth = concurrency === undefined || !Number.isFinite(concurrency)
    ? DEFAULT_CONCURRENCY
    : Math.floor(concurrency)
  const width = Math.min(Math.max(requestedWidth, 1), MAX_CONCURRENCY)
  const symbolLimit = Number.isFinite(perSymbolTimeoutMs) && perSymbolTimeoutMs > 0
    ? Math.round(perSymbolTimeoutMs)
    : DEFAULT_SYMBOL_TIMEOUT_MS
  const run = typeof lookup === 'function' ? lookup : callersOf
  const started = Date.now()
  const controller = new AbortController()
  const results = new Array(list.length).fill(undefined)
  let nextIndex = 0
  let timedOut = false
  let unavailable = null

  const deadline = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, budgetMs)

  const worker = async () => {
    for (;;) {
      if (unavailable !== null || timedOut) return
      const index = nextIndex
      if (index >= list.length) return
      nextIndex += 1
      const remaining = budgetMs - (Date.now() - started)
      if (remaining <= 0) {
        timedOut = true
        controller.abort()
        return
      }
      const symbol = list[index]
      const limit = Math.max(1, Math.min(symbolLimit, remaining))
      let pending
      try {
        pending = Promise.resolve(run(symbol, { root, timeoutMs: limit, signal: controller.signal }))
      } catch (error) {
        // A substituted lookup that throws instead of answering still owes a reason, not a crash.
        results[index] = outcomeOf(symbol, {
          ok: false,
          callers: [],
          reason: `查 ${symbol} 的调用方时出错：${String(error && error.message || error)}`,
          errorKind: 'exec-error'
        })
        continue
      }
      const value = await withAbort(pending, controller.signal, () => {
        if (unavailable !== null) {
          return { ok: false, callers: [], reason: unavailable, errorKind: 'unavailable' }
        }
        return {
          ok: false,
          callers: [],
          reason: `查 ${symbol} 的调用方时总时间用完，已经中止`,
          errorKind: 'total-timeout'
        }
      })
      results[index] = outcomeOf(symbol, value)
      if (results[index].errorKind === 'unavailable' && list.length > 1) {
        // A missing command or index is a fact about the repository, not about this one symbol: no
        // further process is started and the workers in flight finish on their own.
        unavailable = results[index].reason ?? 'codegraph 命令或索引不可用'
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(width, list.length) }, () => worker()))
  } finally {
    clearTimeout(deadline)
  }

  const ordered = []
  const skipped = []
  for (let index = 0; index < list.length; index += 1) {
    const entry = results[index]
    if (entry !== undefined) {
      ordered.push(entry)
      continue
    }
    if (unavailable !== null) {
      ordered.push({
        symbol: list[index],
        ok: false,
        callers: [],
        reason: unavailable,
        errorKind: 'unavailable'
      })
      continue
    }
    skipped.push(list[index])
  }
  if (skipped.length > 0) timedOut = true
  return { results: ordered, skipped, timedOut, budgetMs }
}
