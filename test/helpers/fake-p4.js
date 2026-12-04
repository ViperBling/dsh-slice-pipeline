/**
 * Fake P4 command line for tests. Reads its whole world from the JSON file named by
 * `FAKE_P4_STATE`, records every invocation in `state.calls`, and writes the file back after
 * mutating it (so the test can inspect what the plugin did).
 *
 * Supported: `-ztag info`, `-ztag opened`, `change -o [n]`, `change -i`. Any other command exits 1.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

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
    appendFileSync(`${statePath}.creates`, `${JSON.stringify({ ...line, pid: process.pid })}
`)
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

/** One `... key value` record as text. */
function record(fields) {
  return Object.entries(fields).map(([key, value]) => `... ${key} ${value ?? ''}`).join('\n')
}

if (command === 'info') {
  if (state.infoError !== undefined) fail(String(state.infoError))
  const info = state.info ?? {}
  // The trailing lines mimic real `p4 -ztag info` transport statistics that are not records.
  ok([
    record({
      clientName: info.clientName,
      clientRoot: info.clientRoot,
      unicode: info.unicode,
      clientCase: info.clientCase
    }),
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
    lines.push(record({
      depotFile: item.depotFile,
      clientFile: item.clientFile,
      action: item.action,
      change: item.change
    }))
    lines.push('')
  }
  ok(lines.join('\n'))
}

/** Render a change form. */
function changeForm(number) {
  const client = state.info?.clientName ?? 'test-client'
  const user = state.info?.user ?? 'tester'
  if (number === null) {
    const defaults = Array.isArray(state.changes?.default?.files) ? state.changes.default.files : []
    const lines = [
      'Change:', '', `Client: ${client}`, '', `User: ${user}`, '', 'Status: new', '', 'Description:', '\t', ''
    ]
    lines.push('Files:')
    for (const file of defaults) lines.push(`\t${file}`)
    return ok(`${lines.join('\n')}\n`)
  }
  const key = String(number)
  const entry = state.changes?.[key]
  if (entry === undefined || entry === null) fail(`Change ${key} unknown`)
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

fail(`unsupported fake p4 command: ${argv.join(' ')}`)
