/**
 * Fake P4 command line for tests. Reads its whole world from the JSON file named by
 * `FAKE_P4_STATE`, records every invocation in `state.calls`, and writes the file back after
 * mutating it (so the test can inspect what the plugin did).
 *
 * Supported: `-ztag info`, `-ztag opened`, `change -o [n]`, `change -i`, `print -q <path>#have` and
 * `revert -k -c <n> <file>`. Any other command exits 1.
 *
 * Everything the last two commands need, and every extra state key below, is opt-in: a state file
 * that only carries `info`, `opened`, `changes`, `nextChange`, `infoError`, `openedError`,
 * `changeError` and `createDelayMs` answers byte for byte the way it did before and writes no extra
 * file next to the state.
 *
 * Extra state keys (all optional):
 * - `identity`: `{ port, user, client, charset, clientRoot, unicode, clientCase, strict, requireAll }`
 *   fills the identity fields `info` and `change -o` answer with. `strict: true` refuses to answer
 *   when an explicit `-c` / `-u` / `-p` / `-C` global says something else (`requireAll: true` also
 *   refuses a missing one); `identityMismatch` overrides that refusal.
 * - `responses`: per command key (`info`, `opened`, `change -o`, `change -i`, `print`, `revert`) one
 *   entry or a list of entries `{ match, matchFile, once, times, delayMs, hang, hangMs, exitCode,
 *   stdout, stdoutBase64, stderr }`. The first applicable entry answers instead of the simulated
 *   server, which is how an error, an error printed with exit 0, an empty table and a timeout are
 *   produced. `once` / `times` make an entry apply to the first calls only, so a retry can be shown
 *   to answer differently.
 * - `have`: `#have` content per depot path, client path or workspace-relative path, as
 *   `{ text }`, `{ base64 }`, `{ empty: true }` or `{ missing: true }`; an opened entry may carry
 *   its own `have`, and `haveDefault` answers for everything else. `haveMissing` shapes the
 *   explicit "there is no #have" answer.
 * - `reverts`: per file `{ outcome: reverted | kept | unknown | error | timeout, exitCode, stdout,
 *   stderr, delayMs, hang, hangMs }`; `revertDefault` answers for everything else, and
 *   `revertCrossCl` / `revertNotOpened` shape the two refusals that never touch the state.
 * - `ambiguousPath`: `{ mode: 'allow' }` lets a path argument that carries `*`, `...`, `//`, `#`,
 *   `@` or `%` through; by default such an argument is refused instead of guessed.
 * - `matchCase`: `'insensitive'` makes path matching ignore case (the default is exact).
 * - `callLog`: `true` appends every invocation to `<state>.calls.jsonl`. `print` and `revert` always
 *   append to `<state>.prints.jsonl` and `<state>.reverts.jsonl`, one line per file, before the
 *   answer is produced, so a call that is killed by a timeout is still on record.
 *
 * The wording of every message the fake invents for a server answer is a placeholder: it is not a
 * claim about what a real P4 server prints. A test that needs the real wording configures it.
 */

import { appendFileSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'

const statePath = process.env.FAKE_P4_STATE
if (statePath === undefined || statePath === '') {
  process.stderr.write('FAKE_P4_STATE is not set\n')
  process.exit(2)
}
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const argv = process.argv.slice(2)
state.calls ??= []
state.calls.push([...argv])

/**
 * Append one line to the create-request ledger next to the state file. The state file itself is read
 * and written whole, so two concurrent creations would overwrite each other's entry; the ledger is
 * appended to instead, which is what lets a test count how many creations were really asked for.
 * @param line - one JSON line
 */
function ledger(line) {
  try {
    appendFileSync(`${statePath}.creates`, `${JSON.stringify({ ...line, pid: process.pid })}\n`)
  } catch {
    /* the ledger is a test aid only */
  }
}

/** Persist the state file; every exit path calls this except the missing-state one. */
function save() {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

/** Print to stdout and exit 0. */
function ok(text) {
  process.stdout.write(text)
  save()
  process.exit(0)
}

/** Print to stderr and exit 1. */
function fail(text) {
  process.stderr.write(`${text}\n`)
  save()
  process.exit(1)
}

// Global arguments may be repeated before the command; `-ztag` is a command modifier.
let index = 0
const globals = {}
while (index < argv.length) {
  const arg = argv[index]
  if (arg === '-c' || arg === '-C' || arg === '-p' || arg === '-u') {
    globals[arg.slice(1)] = argv[index + 1]
    index += 2
    continue
  }
  if (arg === '-ztag') {
    index += 1
    continue
  }
  break
}
state.globals = { ...(state.globals ?? {}), ...globals }
const rest = argv.slice(index)
const command = rest[0]
const args = rest.slice(1)

/** Whether a value is a plain object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Windows separators to forward slashes. */
function slashPath(value) {
  return String(value ?? '').replaceAll('\\', '/')
}

/** The percent encoding P4 uses inside client paths; the reader decodes exactly these four. */
function encodeClientPath(rel) {
  return slashPath(rel).replaceAll('%', '%25').replaceAll('@', '%40').replaceAll('#', '%23').replaceAll('*', '%2A')
}

/** The inverse of `encodeClientPath`. */
function decodeClientPath(path) {
  return String(path).replaceAll('%40', '@').replaceAll('%23', '#').replaceAll('%25', '%').replaceAll('%2A', '*')
}

/** Write a whole buffer to a file descriptor, so an explicit exit cannot truncate it. */
function writeAllSync(fd, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
  let offset = 0
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
}

/** Print the configured streams, persist the state and exit with the configured code. */
function answer({ stdout = '', stderr = '', code = 0 } = {}) {
  if (stdout !== '') writeAllSync(1, stdout)
  if (stderr !== '') writeAllSync(2, stderr)
  save()
  process.exit(code)
}

/** Append one JSON line next to the state file; appending survives two writers at once. */
function appendJsonl(suffix, line) {
  try {
    appendFileSync(`${statePath}${suffix}`, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...line })}\n`)
  } catch {
    /* the ledger is a test aid only */
  }
}

/** The key `state.responses` uses for this invocation. */
function commandKeyOf(name, rest2) {
  if (name === 'change') return rest2[0] === '-o' ? 'change -o' : rest2[0] === '-i' ? 'change -i' : 'change'
  return String(name ?? '')
}

/** The client name and client root the state answers with. */
function clientIdentity() {
  return {
    client: state.info?.clientName ?? identity.client ?? '',
    clientRoot: state.info?.clientRoot ?? identity.clientRoot ?? ''
  }
}

/** The tail of `value` below `prefix`, or null when `value` is not below it. */
function stripPrefix(value, prefix) {
  const text = slashPath(prefix).replace(/\/+$/, '')
  if (text === '') return null
  const insensitive = state.matchCase === 'insensitive'
  const head = insensitive ? value.toLowerCase() : value
  const base = insensitive ? text.toLowerCase() : text
  if (!head.startsWith(`${base}/`)) return null
  return value.slice(text.length + 1).replace(/^\/+/, '')
}

/** The workspace-relative path one argument names, or null for a depot path. */
function relOf(path) {
  const raw = slashPath(path)
  const { client, clientRoot } = clientIdentity()
  const fromRoot = stripPrefix(raw, clientRoot)
  if (fromRoot !== null) return decodeClientPath(fromRoot)
  if (client !== '') {
    const fromClient = stripPrefix(raw, `//${client}`)
    if (fromClient !== null) return decodeClientPath(fromClient)
  }
  if (raw.startsWith('//')) return null
  return decodeClientPath(raw.replace(/^\.\//, '').replace(/^\/+/, ''))
}

/** Every spelling that identifies one opened entry. */
function entryKeys(entry) {
  const keys = new Set()
  if (typeof entry.depotFile === 'string' && entry.depotFile !== '') keys.add(slashPath(entry.depotFile))
  if (typeof entry.clientFile === 'string' && entry.clientFile !== '') {
    keys.add(slashPath(entry.clientFile))
    const rel = relOf(entry.clientFile)
    if (rel !== null) keys.add(rel)
  }
  if (typeof entry.rel === 'string' && entry.rel !== '') {
    keys.add(slashPath(entry.rel).replace(/^\.\//, '').replace(/^\/+/, ''))
  }
  return keys
}

/** Every spelling one command argument can be read as. */
function argKeys(path) {
  const keys = new Set([slashPath(path)])
  const rel = relOf(path)
  if (rel !== null) keys.add(rel)
  return keys
}

/** The opened entries one path argument names. */
function openedMatching(path) {
  const wanted = argKeys(path)
  const insensitive = state.matchCase === 'insensitive'
  const matches = []
  for (const item of Array.isArray(state.opened) ? state.opened : []) {
    if (!isPlainObject(item)) continue
    const keys = entryKeys(item)
    let hit = false
    for (const key of wanted) {
      if (keys.has(key)) {
        hit = true
        break
      }
      if (insensitive && [...keys].some((candidate) => candidate.toLowerCase() === key.toLowerCase())) {
        hit = true
        break
      }
    }
    if (hit) matches.push(item)
  }
  return matches
}

/** Whether a path argument carries syntax a server would read as something other than one file. */
function isAmbiguousPath(path) {
  const raw = String(path ?? '')
  return raw.includes('*') || raw.includes('...') || raw.startsWith('//')
    || raw.includes('#') || raw.includes('@') || raw.includes('%')
}

/** The client path one opened entry answers with: the raw one when the state gives it. */
function clientFileOf(item) {
  if (item.clientFile !== undefined) return item.clientFile
  if (typeof item.rel === 'string' && item.rel !== '') {
    const { client } = clientIdentity()
    if (client !== '') return `//${client}/${encodeClientPath(item.rel)}`
  }
  return item.clientFile
}

/**
 * Refuse to answer as the configured identity when an explicit global argument says something else.
 * @returns true when this invocation was refused here
 */
function identityGuard() {
  if (identity.strict !== true) return false
  const expected = { c: identity.client, u: identity.user, p: identity.port, C: identity.charset }
  const problems = []
  for (const [flag, want] of Object.entries(expected)) {
    if (want === undefined || want === null || want === '') continue
    const got = globals[flag]
    if (got === undefined) {
      if (identity.requireAll === true) problems.push(`missing -${flag} ${want}`)
      continue
    }
    if (String(got) !== String(want)) problems.push(`-${flag} ${got} instead of ${want}`)
  }
  if (problems.length === 0) return false
  appendJsonl('.calls.jsonl', { kind: 'identity', outcome: 'mismatch', problems })
  const configured = isPlainObject(state.identityMismatch) ? state.identityMismatch : {}
  answer({
    stdout: String(configured.stdout ?? ''),
    stderr: String(configured.stderr ?? `fake p4: identity mismatch (${problems.join('; ')})\n`),
    code: Number.isInteger(configured.exitCode) ? configured.exitCode : 1
  })
  return true
}

/**
 * Answer from `state.responses` instead of the simulated server, when the state configures one.
 * @param key - command key
 * @returns true when this invocation was answered here
 */
function respondWithOverride(key) {
  const table = state.responses
  if (!isPlainObject(table)) return false
  const configured = table[key]
  const entries = Array.isArray(configured) ? configured : isPlainObject(configured) ? [configured] : []
  for (let position = 0; position < entries.length; position += 1) {
    const entry = entries[position]
    if (!isPlainObject(entry)) continue
    if (typeof entry.match === 'string' && entry.match !== '' && !argv.includes(entry.match)) continue
    if (typeof entry.matchFile === 'string' && entry.matchFile !== args[args.length - 1]) continue
    const uses = Number.isInteger(entry.times) ? entry.times : entry.once === true ? 1 : null
    if (uses !== null) {
      state.responseUses ??= {}
      const useKey = `${key}#${position}`
      const used = Number.isInteger(state.responseUses[useKey]) ? state.responseUses[useKey] : 0
      if (used >= uses) continue
      state.responseUses[useKey] = used + 1
    }
    const answered = entry.hang === true ? 'timeout' : 'response'
    appendJsonl('.calls.jsonl', { kind: 'response', key, outcome: answered })
    // A per-file command keeps its own record even when a configured response answers it, so a
    // failed or timed-out `print` / `revert` is still on record next to the successful ones.
    if (key === 'print') {
      appendJsonl('.prints.jsonl', { kind: 'print', argv: [...argv], outcome: answered })
    }
    if (key === 'revert') {
      const shaped = args.length === 4 && args[0] === '-k' && args[1] === '-c'
      appendJsonl('.reverts.jsonl', {
        kind: 'revert',
        argv: [...argv],
        cl: shaped ? String(args[2]) : null,
        file: shaped ? String(args[3]) : null,
        outcome: answered
      })
    }
    if (Number.isInteger(entry.delayMs) && entry.delayMs > 0) sleepMs(entry.delayMs)
    if (entry.hang === true) {
      save()
      sleepMs(Number.isInteger(entry.hangMs) ? entry.hangMs : 600_000)
    }
    const stdout = entry.stdoutBase64 !== undefined
      ? Buffer.from(String(entry.stdoutBase64), 'base64')
      : String(entry.stdout ?? '')
    answer({
      stdout,
      stderr: String(entry.stderr ?? ''),
      code: Number.isInteger(entry.exitCode) ? entry.exitCode : 0
    })
    return true
  }
  return false
}

/** The `#have` content configured for one path, or undefined when the state configures none. */
function haveOf(path, entry) {
  const table = isPlainObject(state.have) ? state.have : {}
  const keys = [...argKeys(path)]
  if (entry !== null) keys.push(...entryKeys(entry))
  for (const key of keys) if (Object.hasOwn(table, key)) return table[key]
  if (entry !== null && entry.have !== undefined) return entry.have
  return state.haveDefault
}

/** The raw bytes one `#have` entry stands for, or null when it is not content. */
function haveBytes(spec) {
  if (typeof spec === 'string') return Buffer.from(spec, 'utf8')
  if (!isPlainObject(spec)) return null
  if (spec.empty === true) return Buffer.alloc(0)
  if (typeof spec.base64 === 'string') return Buffer.from(spec.base64, 'base64')
  if (typeof spec.text === 'string') return Buffer.from(spec.text, 'utf8')
  return null
}

/** The revert outcome configured for one file; an empty object means "reverted". */
function revertSpecOf(file, entry) {
  const table = isPlainObject(state.reverts) ? state.reverts : {}
  const keys = [...argKeys(file)]
  if (entry !== null) keys.push(...entryKeys(entry))
  for (const key of keys) if (Object.hasOwn(table, key)) return isPlainObject(table[key]) ? table[key] : {}
  return isPlainObject(state.revertDefault) ? state.revertDefault : {}
}

/** Drop one opened entry and its changelist membership; the work tree is never touched. */
function applyRevert(entry, cl) {
  const opened = Array.isArray(state.opened) ? state.opened : []
  const position = opened.indexOf(entry)
  if (position !== -1) opened.splice(position, 1)
  const drop = (list) => (Array.isArray(list) ? list.filter((file) => file !== entry.depotFile) : list)
  const change = state.changes?.[cl]
  if (isPlainObject(change)) change.files = drop(change.files)
  const fallback = state.changes?.default
  if (isPlainObject(fallback)) fallback.files = drop(fallback.files)
}

/** Answer `print -q <path>#have` with the raw bytes the state configures. */
function handlePrint() {
  const shapeOk = args.length === 2 && args[0] === '-q' && typeof args[1] === 'string'
    && args[1].endsWith('#have') && args[1].length > '#have'.length
  if (!shapeOk) {
    appendJsonl('.prints.jsonl', { kind: 'print', argv: [...argv], outcome: 'refused-shape' })
    answer({ stderr: 'fake p4 only simulates "print -q <path>#have"\n', code: 1 })
    return
  }
  const path = args[1].slice(0, -'#have'.length)
  const rel = relOf(path)
  const matches = openedMatching(path)
  const entry = matches.length === 1 ? matches[0] : null
  const base = {
    kind: 'print', argv: [...argv], path, rel, matched: matches.length, depotFile: entry?.depotFile ?? null
  }
  if (isAmbiguousPath(path) && state.ambiguousPath?.mode !== 'allow') {
    appendJsonl('.prints.jsonl', { ...base, outcome: 'ambiguous' })
    answer({ stderr: `fake p4: ambiguous path argument "${path}"\n`, code: 1 })
    return
  }
  if (matches.length > 1) {
    appendJsonl('.prints.jsonl', { ...base, outcome: 'ambiguous-mapping' })
    answer({ stderr: `fake p4: ${matches.length} opened entries match "${path}"\n`, code: 1 })
    return
  }
  const spec = haveOf(path, entry)
  if (spec === undefined) {
    appendJsonl('.prints.jsonl', { ...base, outcome: 'unconfigured' })
    answer({ stderr: `fake p4: no #have configured for "${path}"\n`, code: 1 })
    return
  }
  if (isPlainObject(spec) && spec.missing === true) {
    const configured = isPlainObject(state.haveMissing) ? state.haveMissing : {}
    appendJsonl('.prints.jsonl', { ...base, outcome: 'missing' })
    answer({
      stdout: String(configured.stdout ?? ''),
      stderr: String(configured.stderr ?? `fake p4: no #have for "${path}"\n`),
      code: Number.isInteger(configured.exitCode) ? configured.exitCode : 1
    })
    return
  }
  const bytes = haveBytes(spec)
  if (bytes === null) {
    appendJsonl('.prints.jsonl', { ...base, outcome: 'unconfigured' })
    answer({ stderr: `fake p4: no #have bytes configured for "${path}"\n`, code: 1 })
    return
  }
  const hang = isPlainObject(spec) && spec.hang === true
  appendJsonl('.prints.jsonl', {
    ...base,
    outcome: hang ? 'timeout' : bytes.length === 0 ? 'empty' : 'bytes',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex')
  })
  if (isPlainObject(spec) && Number.isInteger(spec.delayMs) && spec.delayMs > 0) sleepMs(spec.delayMs)
  if (hang) {
    save()
    sleepMs(isPlainObject(spec) && Number.isInteger(spec.hangMs) ? spec.hangMs : 600_000)
  }
  answer({
    stdout: bytes,
    stderr: isPlainObject(spec) && typeof spec.stderr === 'string' ? spec.stderr : '',
    code: isPlainObject(spec) && Number.isInteger(spec.exitCode) ? spec.exitCode : 0
  })
}

/** Answer `revert -k -c <n> <file>` for exactly one file and record the call. */
function handleRevert() {
  const shapeOk = args.length === 4 && args[0] === '-k' && args[1] === '-c'
    && /^\d+$/.test(String(args[2])) && typeof args[3] === 'string' && args[3] !== ''
  if (!shapeOk) {
    appendJsonl('.reverts.jsonl', { kind: 'revert', argv: [...argv], outcome: 'refused-shape' })
    answer({ stderr: 'fake p4 only simulates "revert -k -c <n> <file>"\n', code: 1 })
    return
  }
  const cl = String(args[2])
  const file = args[3]
  const rel = relOf(file)
  const matches = openedMatching(file)
  const entry = matches.length === 1 ? matches[0] : null
  const base = {
    kind: 'revert', argv: [...argv], cl, file, rel, matched: matches.length, depotFile: entry?.depotFile ?? null
  }
  if (isAmbiguousPath(file) && state.ambiguousPath?.mode !== 'allow') {
    appendJsonl('.reverts.jsonl', { ...base, outcome: 'ambiguous' })
    answer({ stderr: `fake p4: ambiguous path argument "${file}"\n`, code: 1 })
    return
  }
  if (matches.length > 1) {
    appendJsonl('.reverts.jsonl', { ...base, outcome: 'ambiguous-mapping' })
    answer({ stderr: `fake p4: ${matches.length} opened entries match "${file}"\n`, code: 1 })
    return
  }
  if (entry === null) {
    const configured = isPlainObject(state.revertNotOpened) ? state.revertNotOpened : {}
    appendJsonl('.reverts.jsonl', { ...base, outcome: 'not-opened' })
    answer({
      stderr: String(configured.stderr ?? `fake p4: "${file}" is not open in changelist ${cl}\n`),
      code: Number.isInteger(configured.exitCode) ? configured.exitCode : 1
    })
    return
  }
  const entryCl = String(entry.change ?? 'default')
  if (entryCl !== cl) {
    const configured = isPlainObject(state.revertCrossCl) ? state.revertCrossCl : {}
    const silent = configured.mode === 'silent-keep'
    appendJsonl('.reverts.jsonl', { ...base, outcome: 'wrong-cl', entryCl })
    answer({
      stderr: String(configured.stderr ?? (silent ? '' : `fake p4: "${file}" is open in changelist ${entryCl}, not ${cl}\n`)),
      code: silent ? 0 : (Number.isInteger(configured.exitCode) ? configured.exitCode : 1)
    })
    return
  }
  const spec = revertSpecOf(file, entry)
  const outcome = typeof spec.outcome === 'string' ? spec.outcome : 'reverted'
  const hang = spec.hang === true || outcome === 'timeout'
  if (outcome === 'reverted') applyRevert(entry, cl)
  const defaults = {
    reverted: { stderr: '', code: 0 },
    kept: { stderr: '', code: 0 },
    unknown: { stderr: `fake p4: revert result unknown for "${file}"\n`, code: 0 },
    error: { stderr: `fake p4: revert failed for "${file}"\n`, code: 1 },
    timeout: { stderr: '', code: 0 }
  }
  const fallback = defaults[outcome] ?? defaults.error
  appendJsonl('.reverts.jsonl', {
    ...base,
    outcome: hang ? 'timeout' : outcome,
    entryCl,
    exitCode: Number.isInteger(spec.exitCode) ? spec.exitCode : fallback.code
  })
  if (Number.isInteger(spec.delayMs) && spec.delayMs > 0) sleepMs(spec.delayMs)
  if (hang) {
    save()
    sleepMs(Number.isInteger(spec.hangMs) ? spec.hangMs : 600_000)
  }
  answer({
    stdout: typeof spec.stdout === 'string' ? spec.stdout : '',
    stderr: typeof spec.stderr === 'string' ? spec.stderr : fallback.stderr,
    code: Number.isInteger(spec.exitCode) ? spec.exitCode : fallback.code
  })
}

const identity = isPlainObject(state.identity) ? state.identity : {}
const commandKey = commandKeyOf(command, args)
if (state.callLog === true) {
  appendJsonl('.calls.jsonl', {
    kind: 'call', argv: [...argv], command: String(command ?? ''), args: [...args], globals: { ...globals }
  })
}
identityGuard()
respondWithOverride(commandKey)

/** One `... key value` record as text. */
function record(fields) {
  return Object.entries(fields).map(([key, value]) => `... ${key} ${value ?? ''}`).join('\n')
}

if (command === 'info') {
  if (state.infoError !== undefined) fail(String(state.infoError))
  const info = state.info ?? {}
  const fields = {
    clientName: info.clientName ?? identity.client,
    clientRoot: info.clientRoot ?? identity.clientRoot,
    unicode: info.unicode ?? identity.unicode,
    clientCase: info.clientCase ?? identity.clientCase
  }
  // The identity fields beyond the four the reader reads are only printed when the state sets them.
  if (identity.user !== undefined) fields.user = identity.user
  if (identity.port !== undefined) fields.serverAddress = identity.port
  if (identity.charset !== undefined) fields.charset = identity.charset
  ok([
    record(fields),
    '',
    'transportInfo: 1 1 0',
    ''
  ].join('\n'))
}

if (command === 'opened') {
  // `info` stays answerable while the opened list does not, which is the shape of a command that
  // breaks after the workspace is known: a server that went away, or a client that cannot be listed.
  if (state.openedError !== undefined) fail(String(state.openedError))
  const lines = []
  for (const item of Array.isArray(state.opened) ? state.opened : []) {
    const fields = {
      depotFile: item.depotFile,
      clientFile: clientFileOf(item),
      action: item.action,
      change: item.change
    }
    if (item.type !== undefined) fields.type = item.type
    if (item.user !== undefined) fields.user = item.user
    if (item.client !== undefined) fields.client = item.client
    lines.push(record(fields))
    lines.push('')
  }
  ok(lines.join('\n'))
}

/** Render a change form. */
function changeForm(number) {
  const key = number === null ? null : String(number)
  const entry = key === null ? null : state.changes?.[key]
  if (key !== null && (entry === undefined || entry === null)) fail(`Change ${key} unknown`)
  const client = entry?.client ?? state.info?.clientName ?? identity.client ?? 'test-client'
  const user = entry?.user ?? state.info?.user ?? identity.user ?? 'tester'
  if (number === null) {
    const defaults = Array.isArray(state.changes?.default?.files) ? state.changes.default.files : []
    const lines = [
      'Change:', '', `Client: ${client}`, '', `User: ${user}`, '', 'Status: new', '', 'Description:', '\t', ''
    ]
    lines.push('Files:')
    for (const file of defaults) lines.push(`\t${file}`)
    return ok(`${lines.join('\n')}\n`)
  }
  const lines = [
    `Change: ${key}`, '', `Client: ${client}`, '', `User: ${user}`, '',
    `Status: ${entry.status ?? 'pending'}`, '', 'Description:'
  ]
  for (const line of Array.isArray(entry.description) ? entry.description : []) lines.push(`\t${line}`)
  lines.push('', 'Files:')
  for (const file of Array.isArray(entry.files) ? entry.files : []) lines.push(`\t${file}`)
  ok(`${lines.join('\n')}\n`)
}

/** Parse the form written to stdin into `{ name: [lines] }`. */
function readForm(text) {
  const blocks = {}
  let current = null
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const header = /^([A-Za-z][A-Za-z0-9]*):(.*)$/.exec(line)
    if (header !== null) {
      current = header[1]
      const value = header[2].trim()
      blocks[current] = value === '' ? [] : [value]
      continue
    }
    if (line.startsWith('#')) continue
    if (current === null) continue
    if (line === '') continue
    blocks[current].push(line.startsWith('\t') ? line.slice(1) : line)
  }
  return blocks
}

/** Stay inside the command for a while without spinning, so a test can hold a window open. */
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Handle `change -i`: create a changelist or update description and file ownership. */
function submitChange() {
  const text = readFileSync(0, 'utf8')
  state.lastInput = text
  const form = readForm(text)
  const description = Array.isArray(form.Description) ? form.Description : []
  const files = Array.isArray(form.Files) ? form.Files : []
  const changeValue = Array.isArray(form.Change) && form.Change.length > 0 ? form.Change[0].trim() : ''
  if (changeValue === '') {
    ledger({ requested: true, description: [...description] })
    // `createDelayMs` keeps the creation of a changelist open, so a second session can be shown to be
    // stopped by the claim another session already holds.
    if (Number.isInteger(state.createDelayMs) && state.createDelayMs > 0) sleepMs(state.createDelayMs)
    const number = Number.isInteger(state.nextChange) ? state.nextChange : 100
    state.nextChange = number + 1
    state.changes ??= {}
    state.changes[String(number)] = { status: 'pending', description: [...description], files: [...files] }
    ledger({ created: number })
    ok(`Change ${number} created.\n`)
    return
  }
  const key = String(changeValue)
  const entry = state.changes?.[key]
  if (entry === undefined || entry === null) fail(`Change ${key} unknown`)
  entry.description = [...description]
  entry.files = [...files]
  const owned = new Set(files)
  for (const item of Array.isArray(state.opened) ? state.opened : []) {
    if (owned.has(item.depotFile)) item.change = key
    else if (String(item.change) === key) item.change = 'default'
  }
  state.changes.default ??= { status: 'pending', description: [], files: [] }
  const defaults = new Set(Array.isArray(state.changes.default.files) ? state.changes.default.files : [])
  for (const item of Array.isArray(state.opened) ? state.opened : []) {
    if (String(item.change) === 'default') defaults.add(item.depotFile)
    else defaults.delete(item.depotFile)
  }
  state.changes.default.files = [...defaults]
  ok(`Change ${key} updated.\n`)
}

if (command === 'change') {
  if (args[0] === '-o') {
    if (state.changeError !== undefined) fail(String(state.changeError))
    changeForm(args.length > 1 ? Number(args[1]) : null)
  } else if (args[0] === '-i') {
    submitChange()
  }
}

if (command === 'print') handlePrint()
if (command === 'revert') handleRevert()

fail(`unsupported fake p4 command: ${argv.join(' ')}`)
