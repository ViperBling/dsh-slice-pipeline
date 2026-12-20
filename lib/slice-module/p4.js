/**
 * Thin wrapper around the P4 command line. Only the commands the module flow needs are
 * implemented: `info`, `opened`, `change -o` and `change -i`. Everything is asynchronous and
 * guarded by a timeout so a hung server cannot block a tool call forever.
 */

import { spawn } from 'node:child_process'
import { isInside, toSlash } from './fs-utils.js'

const DEFAULT_TIMEOUT_MS = 120_000
const COMMAND_TIMEOUT_MESSAGE = 'p4 命令超时（可能连不上服务器）'
/** The only changelist response that means "this CL really no longer exists". */
const CHANGE_UNKNOWN = /Change \d+ (?:unknown|not found)|no such changelist/i

/**
 * Reject every p4 command outside the small surface this plugin needs: `info`, `opened`,
 * `change -o`, `change -i`, plus the two commands the revert action reads and writes with —
 * `print -q <file>#have` and `revert -k -c <n> <file>`.
 *
 * The revert form is only accepted with `-k` **and** a changelist number: `-k` is what keeps the
 * content in the work tree (only the open state is dropped), and without a `-c` the command would
 * revert the whole client. A plain `revert -c` is deliberately not on the list: the action needs the
 * content-preserving form, and nothing else may send the destructive one. Adding another command here
 * is a deliberate decision, not a config knob.
 * @param args - command arguments after the global arguments
 */
function assertAllowedCommand(args) {
  const rest = Array.isArray(args) ? [...args] : []
  if (rest[0] === '-ztag') rest.shift()
  const [command, flag] = rest
  const fileArg = (value) => typeof value === 'string' && value !== '' && !value.startsWith('-')
  const revertable = (value) => fileArg(value)
    && !value.startsWith('//')
    && !value.includes('...')
    && !value.includes('*')
  const allowed = command === 'info'
    || command === 'opened'
    || (command === 'change' && (flag === '-o' || flag === '-i'))
    || (command === 'print' && rest.length === 3 && flag === '-q'
      && fileArg(rest[2]) && rest[2].endsWith('#have'))
    || (command === 'revert' && rest.length === 5 && flag === '-k' && rest[2] === '-c'
      && /^\d+$/.test(String(rest[3] ?? '')) && revertable(rest[4]))
  if (!allowed) throw new Error(`插件不执行 p4 ${rest.length > 0 ? rest.join(' ') : '（空命令）'}`)
}

/**
 * Command settings for one workspace.
 * @param workspace - workspace record from `module.json`
 * @param override - test seam: `{ bin, prefixArgs, env }`
 * @returns `{ bin, prefixArgs, env, globalArgs, cwd }`
 */
export function p4Settings(workspace, override = {}) {
  const p4 = workspace?.p4 ?? {}
  const globalArgs = []
  if (p4.client) globalArgs.push('-c', p4.client)
  if (p4.charset) globalArgs.push('-C', p4.charset)
  if (p4.port) globalArgs.push('-p', p4.port)
  if (p4.user) globalArgs.push('-u', p4.user)
  return {
    bin: typeof override?.bin === 'string' && override.bin !== '' ? override.bin : 'p4',
    prefixArgs: Array.isArray(override?.prefixArgs) ? override.prefixArgs : [],
    env: override?.env ?? {},
    globalArgs,
    cwd: workspace?.root ?? null
  }
}

/**
 * Run one p4 command.
 * @param settings - value from `p4Settings`
 * @param args - command arguments after the global arguments
 * @param options - `input` (stdin text), `timeoutMs`, `allowExitCodes`, and `encoding`: the default
 *   decodes stdout as UTF-8; `'buffer'` returns the raw stdout bytes (stderr is always decoded)
 * @returns `{ code, stdout, stderr }`
 */
export function runP4(
  settings, args,
  { input, timeoutMs = DEFAULT_TIMEOUT_MS, allowExitCodes = [0], encoding = 'utf8' } = {}
) {
  assertAllowedCommand(args)
  const command = ['p4', ...args].join(' ')
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawn(settings.bin, [...settings.prefixArgs, ...settings.globalArgs, ...args], {
        cwd: settings.cwd ?? undefined,
        env: { ...process.env, ...settings.env },
        windowsHide: true
      })
    } catch (error) {
      reject(new Error(`找不到 p4 命令：${String(error?.message ?? error)}`))
      return
    }
    const stdout = []
    const stderr = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(`${COMMAND_TIMEOUT_MESSAGE}：${command}`))
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => stdout.push(Buffer.from(chunk)))
    child.stderr?.on('data', (chunk) => stderr.push(Buffer.from(chunk)))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error?.code === 'ENOENT') reject(new Error('找不到 p4 命令，请先安装 P4 命令行并放进 PATH'))
      else reject(new Error(`p4 命令失败：${String(error?.message ?? error)}`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const out = Buffer.concat(stdout)
      const err = Buffer.concat(stderr).toString('utf8')
      if (!allowExitCodes.includes(code)) {
        reject(new Error(`p4 ${args.join(' ')} 失败：${err.trim() === '' ? `退出码 ${code}` : err.trim()}`))
        return
      }
      resolvePromise({
        code,
        stdout: encoding === 'buffer' ? out : out.toString('utf8'),
        stderr: err
      })
    })
    child.stdin?.on('error', () => {})
    if (input !== undefined && input !== null) {
      try {
        child.stdin?.write(String(input), 'utf8')
      } catch {
        // The close/error path below reports the real failure.
      }
    }
    child.stdin?.end()
  })
}

/**
 * Parse ztag output: records are separated by blank lines and only `... key value` lines count.
 * @param text - raw stdout of a `-ztag` command
 * @returns one object per record
 */
export function parseZtag(text) {
  const records = []
  let current = null
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') {
      if (current !== null) records.push(current)
      current = null
      continue
    }
    if (!line.startsWith('... ')) continue
    if (current === null) current = {}
    const body = line.slice(4)
    const space = body.indexOf(' ')
    if (space === -1) current[body] = ''
    else current[body.slice(0, space)] = body.slice(space + 1)
  }
  if (current !== null) records.push(current)
  return records
}

/**
 * Read `p4 -ztag info` and return the fields the module flow uses.
 * @param settings - value from `p4Settings`
 * @returns `{ clientName, clientRoot, unicode, clientCase }`
 */
export async function p4Info(settings) {
  const { stdout } = await runP4(settings, ['-ztag', 'info'])
  const record = parseZtag(stdout)[0] ?? {}
  return {
    clientName: record.clientName ?? '',
    clientRoot: toSlash(record.clientRoot ?? ''),
    unicode: record.unicode ?? '',
    clientCase: record.clientCase ?? ''
  }
}

/**
 * Whether the server is in unicode mode. This version only supports unicode servers: callers stop
 * with a readable error instead of converting code pages.
 * @param info - value from `p4Info`
 * @returns true when `p4 info` reported `unicode enabled`
 */
export function isUnicodeServer(info) {
  return String(info?.unicode ?? '').trim().toLowerCase() === 'enabled'
}

/** Undo the percent encoding P4 uses inside `clientFile` paths. */
export function decodeClientPath(path) {
  return String(path)
    .replaceAll('%40', '@')
    .replaceAll('%23', '#')
    .replaceAll('%25', '%')
    .replaceAll('%2A', '*')
}

/**
 * List the files opened in any changelist of the current client.
 * @param settings - value from `p4Settings`
 * @param workspace - workspace record (`root` and `p4.clientRoot` are used)
 * @returns `[{ depotFile, clientFile, action, change, rel }]`
 */
export async function p4Opened(settings, workspace) {
  const { stdout } = await runP4(settings, ['-ztag', 'opened'])
  const root = workspace?.root ?? ''
  const client = String(workspace?.p4?.client ?? '')
  const clientRoot = toSlash(workspace?.p4?.clientRoot ?? '')
  const result = []
  for (const record of parseZtag(stdout)) {
    if (typeof record.depotFile !== 'string' || record.depotFile === '') continue
    const rawClientFile = typeof record.clientFile === 'string' ? record.clientFile : ''
    const prefix = `//${client}/`.toLowerCase()
    let localPath = ''
    if (rawClientFile.toLowerCase().startsWith(prefix)) {
      localPath = `${clientRoot.replace(/\/+$/, '')}/${decodeClientPath(rawClientFile.slice(prefix.length))}`
    }
    result.push({
      depotFile: record.depotFile,
      clientFile: localPath,
      action: record.action ?? '',
      change: record.change ?? '',
      rel: localPath !== '' && isInside(localPath, root) ? relativeTo(root, localPath) : null
    })
  }
  return result
}

/**
 * Read `p4 -ztag opened` and return the records exactly as the server answered them.
 *
 * `p4Opened` turns every record into a local path and drops the original `clientFile`; this reader
 * keeps the raw fields, so a caller can prove which original client path, depot file, action and
 * changelist a record really carries. A command that fails or times out rejects, and stderr is
 * returned even when the command exited 0, so a caller can refuse an answer it cannot trust.
 * @param settings - value from `p4Settings`
 * @returns `{ records, stdout, stderr }`
 */
export async function p4OpenedRecords(settings) {
  const { stdout, stderr } = await runP4(settings, ['-ztag', 'opened'])
  return { records: parseZtag(stdout), stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

/** Slash-normalized path of `path` below `root`, without leading slashes. */
function relativeTo(root, path) {
  const base = toSlash(root).replace(/\/+$/, '').toLowerCase()
  const full = toSlash(path)
  const relative = full.slice(base.length).replace(/^\/+/, '')
  return relative
}

/** Block start of a P4 form: a word followed by a colon. */
const FORM_HEADER = /^([A-Za-z][A-Za-z0-9]*):(.*)$/

/**
 * Parse a P4 form into blocks.
 * @param text - form text
 * @returns `[{ name, raw, lines }]`
 */
export function parseForm(text) {
  const lines = String(text ?? '').split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const blocks = []
  let current = null
  for (const line of lines) {
    const header = FORM_HEADER.exec(line)
    if (header !== null) {
      if (current !== null) blocks.push(current)
      const first = header[2].replace(/^\s/, '')
      current = { name: header[1], raw: line, lines: first === '' ? [] : [first] }
      continue
    }
    if (line.startsWith('#')) continue
    if (current === null) continue
    if (line.trim() === '' && !line.startsWith('\t')) continue
    current.raw += `\n${line}`
    current.lines.push(line.startsWith('\t') ? line.slice(1) : line)
  }
  if (current !== null) blocks.push(current)
  return blocks
}

/** Serialize parsed blocks back into a form body. */
function formText(blocks) {
  return `${blocks.map((block) => block.raw.trimEnd()).join('\n\n')}\n`
}

/** Description lines from a string or an array of lines. */
function linesOf(description) {
  if (Array.isArray(description)) return description.map((line) => String(line))
  return String(description ?? '').split('\n')
}

/** Replace one block's lines, keeping the block position; a missing block is appended. */
function replaceBlock(blocks, name, lines) {
  const index = blocks.findIndex((block) => block.name === name)
  const raw = [`${name}:`, ...lines.map((line) => `\t${line}`)].join('\n')
  if (index === -1) {
    blocks.push({ name, raw, lines: [...lines] })
    return
  }
  blocks[index] = { name, raw, lines: [...lines] }
}

/**
 * Read one changelist.
 * @param settings - value from `p4Settings`
 * @param number - changelist number
 * @returns `{ ok, status, description }`; `ok: false` when the changelist cannot be read
 */
export async function readChange(settings, number) {
  const result = await runP4(settings, ['change', '-o', String(number)], { allowExitCodes: [0, 1] })
  if (result.code !== 0) {
    const stderr = String(result.stderr ?? '')
    if (CHANGE_UNKNOWN.test(stderr)) return { ok: false }
    throw new Error(`p4 change -o ${number} 失败：${stderr.trim() === '' ? `退出码 ${result.code}` : stderr.trim()}`)
  }
  const blocks = parseForm(result.stdout)
  const status = blocks.find((block) => block.name === 'Status')
  if (status === undefined) return { ok: false }
  const description = blocks.find((block) => block.name === 'Description')
  return {
    ok: true,
    status: status.lines.join('\n').trim(),
    description: description === undefined ? [] : [...description.lines]
  }
}

/**
 * Read one changelist with every identity field its form carries: `Client`, `User`, `Status` and
 * the `Files` list.
 *
 * `readChange` answers with the status and the description only. This strict reader never guesses a
 * field the form did not carry, and it refuses an answer that came with stderr while exiting 0.
 * @param settings - value from `p4Settings`
 * @param number - changelist number, or null for the form of a new changelist (which names the
 *   effective client and user of this very command)
 * @returns `{ ok, reason, number, status, client, user, description, files }`; `ok: false` carries
 *   the reason and no field
 */
export async function readChangeRecord(settings, number) {
  let result
  try {
    const args = number === null || number === undefined ? ['change', '-o'] : ['change', '-o', String(number)]
    result = await runP4(settings, args, { allowExitCodes: [0, 1] })
  } catch (error) {
    return { ok: false, reason: String((error && error.message) || error) }
  }
  if (result.code !== 0) {
    const stderr = String(result.stderr ?? '').trim()
    const label = number === null || number === undefined ? 'change -o' : `change -o ${number}`
    return { ok: false, reason: `p4 ${label} 没有返回表单（${stderr === '' ? `退出码 ${result.code}` : stderr}）` }
  }
  if (String(result.stderr ?? '').trim() !== '') {
    const label = number === null || number === undefined ? 'change -o' : `change -o ${number}`
    return { ok: false, reason: `p4 ${label} 成功退出时还写了标准错误，不采信这份表单` }
  }
  const blocks = parseForm(result.stdout)
  const text = (name) => {
    const block = blocks.find((item) => item.name === name)
    return block === undefined ? null : block.lines.join('\n').trim()
  }
  const list = (name) => {
    const block = blocks.find((item) => item.name === name)
    return block === undefined ? null : block.lines.map((line) => line.trim()).filter((line) => line !== '')
  }
  const status = text('Status')
  const client = text('Client')
  const user = text('User')
  const files = list('Files')
  if (status === null || client === null || user === null || files === null) {
    const label = number === null || number === undefined ? 'change -o' : `change -o ${number}`
    return { ok: false, reason: `p4 ${label} 的表单缺少 Client / User / Status / Files 之一，读不出这份 CL 的归属` }
  }
  const description = blocks.find((item) => item.name === 'Description')
  return {
    ok: true,
    reason: null,
    number: number === null || number === undefined ? 'new' : String(number),
    status,
    client,
    user,
    description: description === undefined ? [] : [...description.lines],
    files
  }
}

/**
 * Read the raw bytes of `<path>#have`.
 *
 * An empty file is a real answer (`state: 'empty'`). A command that failed, timed out or exited
 * non-zero is `state: 'failed'`: this version cannot name the server's own "there is no such
 * revision" answer, so a caller may not read a failure as "there is no `#have`".
 * @param settings - value from `p4Settings`
 * @param path - one exact file path, without a revision specifier
 * @param options - `{ trusted }`; `trusted.noHave({ code, stdout, stderr })` may recognize the
 *   server's own "there is no such revision" answer. Without it a non-zero exit stays `failed`.
 * @returns `{ state, bytes, reason }` with `state` one of `bytes`, `empty`, `missing`, `failed`
 */
export async function readP4HaveBytes(settings, path, { trusted = {} } = {}) {
  let result
  try {
    result = await runP4(settings, ['print', '-q', `${path}#have`], {
      allowExitCodes: [0, 1], encoding: 'buffer'
    })
  } catch (error) {
    return { state: 'failed', bytes: null, reason: String((error && error.message) || error) }
  }
  if (result.code !== 0) {
    const stderr = String(result.stderr ?? '').trim()
    const stdout = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.stdout ?? '')
    const recognized = typeof trusted?.noHave === 'function'
      && trusted.noHave({ code: result.code, stdout, stderr }) === true
    if (recognized) {
      return {
        state: 'missing',
        bytes: null,
        reason: `p4 print -q ${path}#have 明确回答没有这一版（${stderr === '' ? `退出码 ${result.code}` : stderr}）`
      }
    }
    return {
      state: 'failed',
      bytes: null,
      reason: `p4 print -q ${path}#have 失败（${stderr === '' ? `退出码 ${result.code}` : stderr}）`
    }
  }
  if (String(result.stderr ?? '').trim() !== '') {
    return { state: 'failed', bytes: null, reason: `p4 print -q ${path}#have 成功退出时还写了标准错误，不采信这份字节` }
  }
  const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout ?? ''), 'utf8')
  return { state: bytes.length === 0 ? 'empty' : 'bytes', bytes, reason: null }
}

/**
 * Create a new pending changelist.
 * @param settings - value from `p4Settings`
 * @param description - description lines
 * @returns the new changelist number
 */
export async function createChange(settings, description) {
  const { stdout } = await runP4(settings, ['change', '-o'])
  const blocks = parseForm(stdout).filter((block) => block.name !== 'Files' && block.name !== 'Jobs')
  replaceBlock(blocks, 'Description', linesOf(description))
  const { stdout: created } = await runP4(settings, ['change', '-i'], { input: formText(blocks) })
  const match = /Change (\d+) created/.exec(created)
  if (match === null) throw new Error('p4 change -i 没有返回新 CL 号')
  return Number(match[1])
}

/**
 * Replace the description of an existing changelist and keep its file list untouched.
 * @param settings - value from `p4Settings`
 * @param number - changelist number
 * @param description - description lines
 */
export async function setChangeDescription(settings, number, description) {
  const { stdout } = await runP4(settings, ['change', '-o', String(number)])
  const blocks = parseForm(stdout)
  replaceBlock(blocks, 'Description', linesOf(description))
  const { stdout: updated } = await runP4(settings, ['change', '-i'], { input: formText(blocks) })
  if (!/Change \d+ updated/.test(updated)) throw new Error('p4 change -i 没有返回更新确认')
}
