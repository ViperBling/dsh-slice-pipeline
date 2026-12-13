/**
 * AntiGravity CLI (`agy`) adapter: executable discovery, redacted settings
 * status and the read-only model catalog.
 *
 * Everything below comes from the CLI's own output and the reference shipped
 * with it: the executable is `agy`, it keeps `settings.json` inside
 * `<home>/.gemini/antigravity-cli`, and `agy models` prints one
 * `<model id><TAB><display name>` line per model. The reference documents no
 * settings key that selects the default model, so this channel never claims a
 * native default model.
 */
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { splitTierSuffix } from './antigravity-model-map.js'

export const ANTI_GRAVITY_MODEL_COMMAND = 'models'
export const ANTI_GRAVITY_MODEL_TIMEOUT_MS = 20000
export const ANTI_GRAVITY_MODEL_OUTPUT_BYTES = 512 * 1024
export const ANTI_GRAVITY_MODEL_LIMIT = 200
export const DEFAULT_ANTI_GRAVITY_MODEL_LABEL = 'AntiGravity 默认模型'

const CONFIG_DIR_SEGMENTS = ['.gemini', 'antigravity-cli']
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/
const ANTI_GRAVITY_MODEL_LABEL_MAX = 64
const MODEL_CLEANUP_WAIT_MS = 2000
const MODEL_TIMEOUT_FLOOR_MS = 100

/**
 * Platform-specific executable names; the Windows install ships `agy.exe`.
 * A `.cmd` / `.bat` shim is deliberately not accepted: starting one needs a
 * shell, and a shell cannot keep an install path as one command name and
 * cannot be relied on to end the shim's own children.
 */
function binaryNames() {
  return process.platform === 'win32' ? ['agy.exe'] : ['agy']
}

/** User home for a given environment, so tests never touch the real one. */
function homeOf(env) {
  return env.USERPROFILE || env.HOME || homedir()
}

/**
 * Absolute path of the CLI settings file. Never returned by a route.
 * @param env - environment-like object supplying the user home.
 */
export function resolveAntiGravityConfigPath(env = process.env) {
  return join(homeOf(env), ...CONFIG_DIR_SEGMENTS, 'settings.json')
}

/**
 * Read the settings file state without keeping or echoing its contents.
 * @param env - environment-like object supplying the user home.
 * @returns `ready`, `missing` or `invalid`; an unreadable file counts as invalid.
 */
export function readAntiGravitySettingsStatus(env = process.env) {
  let text
  try {
    text = readFileSync(resolveAntiGravityConfigPath(env), 'utf8')
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'invalid'
  }
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? 'ready' : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * A file this platform can actually run: a regular file that this very process
 * may execute. `X_OK` asks the OS, so a file whose execute bit belongs to some
 * other account does not count.
 */
function isRunnableFile(path) {
  if (!statSync(path).isFile()) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function candidateAntiGravityBinaries(env = process.env) {
  const separator = process.platform === 'win32' ? ';' : ':'
  const dirs = String(env.PATH || '').split(separator).filter(Boolean)
  return binaryNames().flatMap((name) => dirs.map((dir) => join(dir, name)))
}

/**
 * Find the CLI on `PATH`; no manual path setting exists by design.
 * @param env - environment-like object supplying `PATH`.
 * @returns the resolved executable path, or null when nothing was found.
 */
export function resolveAntiGravityBinary(env = process.env) {
  for (const candidate of candidateAntiGravityBinaries(env)) {
    try {
      if (existsSync(candidate) && isRunnableFile(candidate)) return resolve(candidate)
    } catch {
      // Ignore unreadable PATH entries and keep scanning.
    }
  }
  return null
}

/**
 * Sanitized display name for the settings page.
 * Control characters are dropped, and an empty or absurdly long value falls
 * back to the model id. Nothing is ever filled in from settings or the
 * environment: the only sources are the model line's own second column and the
 * id from the same line.
 * @param text - raw second column of a model line, or a dependency's label.
 * @param fallback - the model id of the same line.
 */
export function antiGravityModelLabel(text, fallback) {
  const cleaned = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  if (cleaned === '' || cleaned.length > ANTI_GRAVITY_MODEL_LABEL_MAX) return fallback
  return cleaned
}

/**
 * Parse the model list into `{ value, label }` pairs.
 * Columns are split on the raw tabs before anything is trimmed, so a row whose
 * first column is empty stays empty and cannot be promoted to a model id, and
 * later columns can never be folded into the display name. The first column is
 * the model id that gets saved and executed; the second column is only the
 * display name for the settings page. Diagnostic rows, duplicate ids and ids
 * outside the accepted alphabet are dropped, and a row without a usable second
 * column gets the id as its display name.
 * @param text - raw standard output of the model list command.
 * @param options - `{ limit }` cap on the number of models kept.
 */
export function parseAntiGravityModelList(text, { limit = ANTI_GRAVITY_MODEL_LIMIT } = {}) {
  const options = []
  const seen = new Set()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const columns = line.split('\t')
    const value = columns[0].trim()
    if (value === '' || !MODEL_ID_PATTERN.test(value) || seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: antiGravityModelLabel(columns[1] ?? '', value) })
    if (options.length >= limit) break
  }
  return options
}

/** Resolve once the predicate holds; terminating a process tree is asynchronous. */
async function waitUntil(predicate, timeoutMs = MODEL_CLEANUP_WAIT_MS) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
  return true
}

/**
 * End the probe and everything it started.
 * Only a tree kill that actually ran is evidence for the whole tree: a closed
 * stdio stream means no process holds the probe's pipes any more, which is not
 * the same as every descendant being gone (one may have dropped the pipe and
 * kept running). The direct process disappearing proves nothing either, since
 * it can exit while a descendant still runs and the tree kill is then refused
 * for its missing pid. Resolves to a verdict instead of throwing, and every
 * wait here is bounded.
 * @param child - the spawned probe process.
 * @param pipesClosed - tells whether the probe's stdio has already closed.
 * @returns `{ cleaned, reason }` where `cleaned` is true only when the tree kill
 * ran and the probe's pipes then closed.
 */
async function killProcessTree(child, pipesClosed) {
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) return { cleaned: true, reason: 'no-process' }
  let commandError = null
  if (process.platform === 'win32') {
    commandError = await new Promise((resolveKill) => {
      execFile(
        'taskkill',
        ['/pid', String(child.pid), '/t', '/f'],
        { windowsHide: true, timeout: MODEL_CLEANUP_WAIT_MS },
        (error) => resolveKill(error ?? null)
      )
    })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch (error) {
        commandError = error
      }
    }
  }
  if (commandError !== null) {
    // The tree kill was refused or could not run, so nothing here can confirm
    // that the rest of the probe's tree is gone: a pipe that closes later only
    // shows that nobody holds the pipe any more.
    return { cleaned: false, reason: 'terminate-command-failed' }
  }
  if (await waitUntil(pipesClosed)) return { cleaned: true, reason: 'terminated' }
  return { cleaned: false, reason: 'still-running' }
}

/** A plain timeout: the probe process tree is confirmed gone. */
function modelTimeoutError() {
  const error = new Error('AntiGravity model list timed out')
  error.code = 'anti-gravity-model-timeout'
  return error
}

/** A timeout whose cleanup could not be confirmed; the tree may still be alive. */
function modelCleanupError(reason) {
  const error = new Error('AntiGravity model list timed out and its process tree could not be ended (' + reason + ')')
  error.code = 'anti-gravity-model-cleanup-failed'
  return error
}

/**
 * Run the documented read-only model list with a fixed argument array.
 *
 * The executable is started directly, never through a shell, so an install
 * path containing spaces or special characters stays one command name. The
 * timeout ends the whole process tree and only then fails the promise, so a
 * hung CLI cannot outlive the rejection.
 * @param options - `{ binary, timeoutMs, args }`; `args` defaults to the
 * documented read-only command and is overridable only so tests can run a
 * controlled stand-in.
 */
export function execAntiGravityModelList({ binary, timeoutMs = ANTI_GRAVITY_MODEL_TIMEOUT_MS, args = [ANTI_GRAVITY_MODEL_COMMAND] } = {}) {
  const limit = Math.max(MODEL_TIMEOUT_FLOOR_MS, Number(timeoutMs) || ANTI_GRAVITY_MODEL_TIMEOUT_MS)
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(binary, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        // A POSIX process group is what lets the timeout reach grandchildren.
        ...(process.platform === 'win32' ? {} : { detached: true })
      })
    } catch (error) {
      rejectPromise(error)
      return
    }
    let stdout = ''
    let settled = false
    let timedOut = false
    let pipesClosed = false
    let timer
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) rejectPromise(error)
      else resolvePromise(stdout)
    }
    timer = setTimeout(() => {
      timedOut = true
      // The timeout owns the outcome from here on: `close` and `error` must not
      // finish the promise while the tree kill is still running, and a cleanup
      // that cannot be confirmed must not be reported as a plain timeout.
      killProcessTree(child, () => pipesClosed).then(
        (outcome) => {
          if (outcome.cleaned) finish(modelTimeoutError())
          else finish(modelCleanupError(outcome.reason))
        },
        (error) => finish(modelCleanupError('unexpected: ' + String(error?.message ?? error)))
      )
    }, limit)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('error', () => {})
    child.stdout?.on('data', (chunk) => {
      if (stdout.length >= ANTI_GRAVITY_MODEL_OUTPUT_BYTES) return
      stdout += String(chunk).slice(0, ANTI_GRAVITY_MODEL_OUTPUT_BYTES - stdout.length)
    })
    child.on('error', (error) => {
      if (!timedOut) finish(error)
    })
    child.on('close', (code) => {
      // A descendant that inherited the probe's pipes keeps this from firing,
      // so `close` also tells the timeout path that nothing is left behind.
      pipesClosed = true
      if (timedOut) return
      if (code === 0) finish()
      else finish(new Error('AntiGravity model list exited with code ' + code))
    })
  })
}

// ---------------------------------------------------------------------------
// Read-only execution over the CLI's Agent Client Protocol stdio server.
//
// Print mode cannot be used here: its help lists `--json-schema` and
// `--output-format`, but the only permission switch it offers is
// `--dangerously-skip-permissions`, and there is no tool allow/deny list or
// permission-prompt hook. Without a decision the client can make before a tool
// runs, read-only would have to be a prompt instruction, which this module
// refuses to do. `agy acp --stdio` is the documented non-interactive surface
// that asks the client through `session/request_permission` before a tool call,
// so the whole policy below is enforced there.
// ---------------------------------------------------------------------------

/** Documented non-interactive ACP entry point: `agy acp --stdio`. */
export const ANTI_GRAVITY_ACP_ARGS = ['acp', '--stdio']
/** ACP protocol version this client speaks. */
export const ANTI_GRAVITY_ACP_PROTOCOL_VERSION = 1
export const ANTI_GRAVITY_STDERR_LIMIT_BYTES = 8 * 1024
const ACP_BUFFER_LIMIT_BYTES = 8 * 1024 * 1024
const ACP_TERMINATE_GRACE_MS = 1200
const ACP_TERMINATE_WAIT_MS = 5000
const ACP_NATURAL_SETTLE_MS = 800

const READ_ONLY_TOOL_KINDS = new Set(['read', 'search'])
const COMMAND_INPUT_KEYS = ['command', 'cmd', 'commandLine', 'shellCommand', 'script']
/**
 * The fields an ACP tool call may carry its input in. The order matters: the
 * first one that holds a recognisable command is the one that is used.
 */
const COMMAND_INPUT_CONTAINERS = ['rawInput', 'input', 'arguments', 'parameters', 'params', 'fields']

const ACP_GENERIC_ERROR = -32603

/** How much of a refused tool call's input is kept for diagnosis. */
const REJECTION_PREVIEW_LIMIT = 200

/** The command string a tool call carries, when it carries one. */
function commandOfToolCall(toolCall) {
  if (toolCall === null || typeof toolCall !== 'object') return null
  const candidates = COMMAND_INPUT_CONTAINERS.map((name) => toolCall[name])
  for (const candidate of candidates) {
    let raw = candidate
    if (typeof raw === 'string') {
      const text = raw.trim()
      if (text === '') continue
      if (!text.startsWith('{')) return text
      try {
        raw = JSON.parse(text)
      } catch {
        continue
      }
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    for (const key of COMMAND_INPUT_KEYS) {
      const value = raw[key]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
  }
  return null
}

/**
 * A JSON rendering of one refused input with secret-shaped values masked, so a
 * refused call can be quoted in a report without copying a credential into it.
 * @param value - the input object of a refused tool call.
 * @returns the text to quote, without any secret value.
 */
function redactedInputText(value) {
  const text = JSON.stringify(value, (key, item) => (
    /token|secret|passw|api[-_]?key|authorization|cookie/i.test(key) ? '***' : item
  ))
  return text === undefined ? '' : text
}

/**
 * An auth scheme and the token it carries. The placeholder `<token>` of a
 * written example stays untouched, because only token characters are read.
 */
const TEXT_BEARER_PATTERN = /\b(Bearer\s+["']?)[A-Za-z0-9._~+/=:@-]{6,}/gi
/**
 * A `key: value` or `key=value` pair whose key names a credential. The key may
 * be preceded by `_` or `-` (`GITHUB_TOKEN=`) and may be quoted (`"password":`),
 * because a command string often carries JSON. The value ends at whitespace or
 * at a quote and bracket, so the syntax around it stays readable; a bare word
 * without a separator (`token 数量`) is not a pair.
 */
const TEXT_SECRET_ASSIGNMENT_PATTERN = /(?<![A-Za-z0-9])((?:authorization|cookie|token|secret|password|api[-_]?key)["']?)(\s*[:=]\s*["']?)(?:(?:bearer|basic|digest)\s+)?[^\s"',;)\]}`]+/gi

/**
 * Mask the credential shapes a string-valued input carries, so the refusal
 * preview quotes a command without quoting the secret inside it. This is a
 * shape match aimed at common credential writing, not a complete detector:
 * only a Bearer token and a `key: value`/`key=value` pair are handled.
 * @param text - the free-form text of a refused tool call's input field.
 * @returns the text with each matched secret value replaced by `***`.
 */
function redactSecretsInText(text) {
  return text
    .replace(TEXT_BEARER_PATTERN, '$1***')
    .replace(TEXT_SECRET_ASSIGNMENT_PATTERN, '$1$2***')
}

/**
 * What a refused tool call really carried. `commandOfToolCall` only answers
 * "no command"; this answers which container was read and what the model sent,
 * which is the difference between adding a key name and rewriting the task book.
 * The refusal verdict itself is never changed by this description.
 * @param toolCall - the ACP `toolCall` of the refused request.
 * @returns `{ toolKind, inputPreview }`, with the preview truncated.
 */
export function describeRefusedToolCall(toolCall) {
  const call = (toolCall !== null && typeof toolCall === 'object') ? toolCall : {}
  const toolKind = typeof call.kind === 'string' && call.kind !== '' ? call.kind : 'unknown'
  const parts = []
  for (const name of COMMAND_INPUT_CONTAINERS) {
    const value = call[name]
    if (value === undefined) continue
    if (typeof value === 'string') {
      parts.push(name + '=' + JSON.stringify(redactSecretsInText(value)))
      continue
    }
    if (value !== null && typeof value === 'object') {
      parts.push(name + '{' + Object.keys(value).join(',') + '}=' + redactedInputText(value))
      continue
    }
    parts.push(name + '=' + String(value))
  }
  if (parts.length === 0) {
    const top = Object.keys(call)
    parts.push('没有可读的输入字段；参数键：' + (top.length === 0 ? '无' : top.join(',')))
  }
  const text = parts.join(' ')
  return {
    toolKind,
    inputPreview: text.length > REJECTION_PREVIEW_LIMIT ? text.slice(0, REJECTION_PREVIEW_LIMIT) + '…' : text
  }
}

// ---------------------------------------------------------------------------
// Read-only verification of an `execute` command string.
//
// A command cannot be proven read-only from its name, its resolved path or the
// task text, so the verdict comes from an explicit grammar: a hand-written
// tokenizer rejects everything that could chain, redirect or expand, and then
// every pipeline stage is matched against its own whitelist of programs and
// options. Anything unparsable, ambiguous or simply not listed is refused, so
// the only two answers are "proven read-only" and "refused".
// ---------------------------------------------------------------------------

/** A program name this client accepts at the head of a pipeline stage. */
const COMMAND_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/

const LIST_SWITCHES = ['-ad', '-directory', '-file', '-followsymlink', '-force', '-hidden', '-name', '-r', '-readonly', '-recurse', '-system']
const LIST_VALUED = ['-attributes', '-depth', '-ea', '-erroraction', '-exclude', '-filter', '-include', '-literalpath', '-path', '-wa', '-warningaction']
const CONTENT_SWITCHES = ['-force', '-raw']
const CAT_SWITCHES = ['-b', '-force', '-n', '-raw', '-s']
const CONTENT_VALUED = ['-delimiter', '-ea', '-encoding', '-erroraction', '-exclude', '-filter', '-first', '-head', '-include', '-last', '-literalpath', '-path', '-readcount', '-tail', '-totalcount']
const CONTENT_BLOCKED = [/^-wait$/i]
const SELECT_STRING_SWITCHES = ['-allmatches', '-casesensitive', '-list', '-noemphasis', '-notmatch', '-quiet', '-raw', '-simplematch']
const SELECT_STRING_VALUED = ['-context', '-ea', '-encoding', '-erroraction', '-exclude', '-include', '-literalpath', '-path', '-pattern']
const POSIX_LIST_COMBO = /^-[la1RhFdtrS]+$/
const WINDOWS_DIR_SWITCH = /^\/[bsadown:-]+$/i

const RG_BLOCKED = [/^--pre(=|$)/i, /^--pre-glob(=|$)/i, /^--generate(=|$)/i]
const RG_FLAGS = [
  '--count', '--count-matches', '--crlf', '--files', '--files-with-matches', '--files-without-match',
  '--fixed-strings', '--follow', '--heading', '--hidden', '--ignore-case', '--json', '--line-number',
  '--multiline', '--no-config', '--no-filename', '--no-heading', '--no-ignore', '--no-line-number',
  '--no-messages', '--no-pcre2', '--no-require-git', '--one-file-system', '--only-matching', '--pcre2',
  '--search-zip', '--smart-case', '--text', '--vimgrep', '--with-filename', '--word-regexp',
  '-H', '-S', '-U', '-F', '-c', '-i', '-l', '-n', '-o', '-q', '-s', '-u', '-v', '-w', '-z'
]
const RG_VALUED = [
  '--after-context', '--before-context', '--color', '--colors', '--context', '--context-separator',
  '--dfa-size-limit', '--encoding', '--engine', '--field-context-separator', '--glob', '--ignore-file',
  '--max-columns', '--max-count', '--max-depth', '--max-filesize', '--path-separator', '--regex-size-limit',
  '--regexp', '--replace', '--sort', '--threads', '--type', '--type-add', '--type-clear', '--type-not',
  '-A', '-B', '-C', '-E', '-M', '-e', '-g', '-j', '-m', '-r', '-t', '-T'
]

const GREP_FLAGS = [
  '--byte-offset', '--count', '--dereference-recursive', '--extended-regexp', '--files-with-matches',
  '--files-without-match', '--fixed-strings', '--ignore-case', '--invert-match', '--line-buffered',
  '--line-number', '--line-regexp', '--no-filename', '--no-messages', '--null', '--only-matching',
  '--perl-regexp', '--quiet', '--recursive', '--silent', '--text', '--word-regexp', '--with-filename',
  '-E', '-F', '-H', '-L', '-P', '-R', '-c', '-h', '-i', '-l', '-n', '-o', '-q', '-r', '-s', '-v', '-w', '-x'
]
const GREP_VALUED = [
  '--after-context', '--before-context', '--binary-files', '--context', '--exclude',
  '--exclude-dir', '--include', '--max-count', '--regexp', '-A', '-B', '-C', '-e', '-m'
]

const FINDSTR_SWITCH = /^\/[sinrlxcvmpob]+$/i
const FINDSTR_VALUED = /^\/(c|d|f|g):/i

const CODEGRAPH_SUBCOMMANDS = ['affected', 'callees', 'callers', 'explore', 'files', 'impact', 'node', 'query']
const CODEGRAPH_FLAGS = ['--json', '-j']
const CODEGRAPH_VALUED = ['--depth', '--direction', '--format', '--kind', '--limit', '--max-depth', '--max-files', '--path', '-k', '-l', '-p']

const GIT_SUBCOMMANDS = ['diff', 'log', 'ls-files', 'rev-parse', 'show', 'status']
const GIT_GLOBAL_FLAGS = ['--no-pager']
const GIT_GLOBAL_VALUED = ['-C']
const GIT_BLOCKED = [
  /^-c$/, /^--config-env(=|$)/i, /^--exec-path(=|$)/i, /^--git-dir(=|$)/i,
  /^--output(=|$)/i, /^--paginate$/, /^--textconv$/, /^--exec(=|$)/i, /^--ext-diff$/,
  /^--upload-pack(=|$)/i, /^--work-tree(=|$)/i, /^-o$/
]
const GIT_SUBCOMMAND_FLAGS = [
  '--all', '--binary', '--branch', '--cached', '--compact-summary', '--decorate', '--dirstat',
  '--exit-code', '--find-copies', '--find-renames', '--full-index', '--graph', '--ignored',
  '--ignore-all-space', '--ignore-blank-lines', '--ignore-cr-at-eol', '--ignore-space-change',
  '--long', '--name-only', '--name-status', '--no-color', '--no-decorate', '--no-ext-diff',
  '--no-pager', '--no-prefix', '--no-renames', '--no-textconv', '--numstat', '--oneline',
  '--patch', '--patch-with-stat', '--porcelain', '--quiet', '--raw', '--relative', '--short',
  '--shortstat', '--staged', '--stat', '--summary', '--text', '--unified', '--verbose', '--word-diff',
  '-M', '-b', '-p', '-s', '-u', '-v', '-w', '-z'
]
const GIT_SUBCOMMAND_VALUED = ['--diff-filter', '-n']
// These options may be bare or use an attached value, but never consume the
// following token. Treating them as required values would hide a blocked option.
const GIT_ATTACHED_OPTIONAL = ['--format', '--line-prefix', '--pretty', '--src-prefix', '--dst-prefix', '--submodule', '--word-diff-regex']
const GIT_LOG_COUNT = /^-\d+$/

const PIPE_SELECT_FLAGS = ['-unique']
const PIPE_SELECT_VALUED = ['-excludeproperty', '-expandproperty', '-first', '-index', '-last', '-property', '-skip', '-skiplast']
const PIPE_SORT_FLAGS = ['-casesensitive', '-descending', '-unique']
const PIPE_SORT_VALUED = ['-bottom', '-property', '-top']
const PIPE_MEASURE_FLAGS = ['-allstats', '-average', '-character', '-ignorewhitespace', '-line', '-maximum', '-minimum', '-sum', '-word']
const PIPE_MEASURE_VALUED = ['-property']
const SIMPLE_PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_.*,-]*$/
const POSIX_SORT_FLAGS = /^-[urnf]+$/
const SINGLE_LETTER_OPTION = /^-[A-Za-z]$/

/**
 * Option grammar of one whitelisted program.
 *
 * A single-letter entry in `flags` / `valued` is also accepted inside a short
 * cluster (`-ni`, `-C3`); every lookup is case-insensitive, so the PowerShell
 * spelling of a switch (`-Recurse`) and the tool's own one (`-recurse`) are the
 * same rule instead of two.
 */
function grammarOf({ flags = [], valued = [], optionalValued = [], subcommandFlags = [], subcommandValued = [], blocked = [], extraFlag, positionalPattern, forbidPositional = false, disableShortCluster = false } = {}) {
  const flagSet = new Set(flags)
  const valuedSet = new Set(valued)
  return {
    flags: flagSet,
    valued: valuedSet,
    optionalValued: new Set(optionalValued),
    // A subcommand-style program has a fixed global part in front of the
    // program's own arguments, so its two option lists are kept apart.
    subcommandFlags: new Set(subcommandFlags),
    subcommandValued: new Set(subcommandValued),
    shortFlags: new Set(flags.filter((item) => SINGLE_LETTER_OPTION.test(item)).map((item) => item[1])),
    shortValued: new Set(valued.filter((item) => SINGLE_LETTER_OPTION.test(item)).map((item) => item[1])),
    blocked,
    extraFlag,
    positionalPattern,
    forbidPositional,
    disableShortCluster
  }
}

const LIST_GRAMMAR = grammarOf({ flags: LIST_SWITCHES, valued: LIST_VALUED })
const LIST_POSIX_GRAMMAR = grammarOf({
  extraFlag: (token) => (POSIX_LIST_COMBO.test(token) || WINDOWS_DIR_SWITCH.test(token) ? 'flag' : null),
  flags: LIST_SWITCHES,
  valued: LIST_VALUED
})
const CONTENT_GRAMMAR = grammarOf({ blocked: CONTENT_BLOCKED, flags: CONTENT_SWITCHES, valued: CONTENT_VALUED })
const CAT_GRAMMAR = grammarOf({ blocked: CONTENT_BLOCKED, flags: CAT_SWITCHES, valued: CONTENT_VALUED })
const SELECT_STRING_GRAMMAR = grammarOf({ flags: SELECT_STRING_SWITCHES, valued: SELECT_STRING_VALUED })
const RG_GRAMMAR = grammarOf({ blocked: RG_BLOCKED, flags: RG_FLAGS, valued: RG_VALUED })
const GREP_GRAMMAR = grammarOf({ flags: GREP_FLAGS, valued: GREP_VALUED, optionalValued: ['--color'] })
const FINDSTR_GRAMMAR = grammarOf({
  extraFlag: (token) => (FINDSTR_SWITCH.test(token) ? 'flag' : (FINDSTR_VALUED.test(token) ? 'value' : null))
})
const CODEGRAPH_GRAMMAR = grammarOf({ flags: CODEGRAPH_FLAGS, valued: CODEGRAPH_VALUED })
const GIT_GRAMMAR = grammarOf({
  blocked: GIT_BLOCKED,
  flags: GIT_SUBCOMMAND_FLAGS,
  valued: GIT_SUBCOMMAND_VALUED,
  optionalValued: GIT_ATTACHED_OPTIONAL,
  disableShortCluster: true
})
const GIT_LOG_GRAMMAR = grammarOf({
  blocked: GIT_BLOCKED,
  extraFlag: (token) => (GIT_LOG_COUNT.test(token) ? 'flag' : null),
  flags: GIT_SUBCOMMAND_FLAGS,
  valued: GIT_SUBCOMMAND_VALUED,
  optionalValued: GIT_ATTACHED_OPTIONAL,
  disableShortCluster: true
})

/** Programs accepted as the first stage, mapped to their option grammar. */
const FIRST_STAGE_PROGRAMS = new Map([
  ['cat', CAT_GRAMMAR],
  ['dir', LIST_POSIX_GRAMMAR],
  ['gc', CONTENT_GRAMMAR],
  ['gci', LIST_GRAMMAR],
  ['get-childitem', LIST_GRAMMAR],
  ['get-content', CONTENT_GRAMMAR],
  ['ls', LIST_POSIX_GRAMMAR],
  ['type', CONTENT_GRAMMAR]
])

/** Search programs accepted both as the first stage and inside a pipeline. */
const SEARCH_PROGRAMS = new Map([
  ['findstr', FINDSTR_GRAMMAR],
  ['grep', GREP_GRAMMAR],
  ['rg', RG_GRAMMAR],
  ['select-string', SELECT_STRING_GRAMMAR],
  ['sls', SELECT_STRING_GRAMMAR]
])

/** Programs accepted only after a pipe, mapped to their option grammar. */
const PIPE_PROGRAMS = new Map([
  ['measure', grammarOf({ flags: PIPE_MEASURE_FLAGS, valued: PIPE_MEASURE_VALUED })],
  ['measure-object', grammarOf({ flags: PIPE_MEASURE_FLAGS, valued: PIPE_MEASURE_VALUED })],
  ['select', grammarOf({ flags: PIPE_SELECT_FLAGS, positionalPattern: SIMPLE_PROPERTY_NAME, valued: PIPE_SELECT_VALUED })],
  ['select-object', grammarOf({ flags: PIPE_SELECT_FLAGS, positionalPattern: SIMPLE_PROPERTY_NAME, valued: PIPE_SELECT_VALUED })],
  // A bare `sort` is POSIX sort, not PowerShell Sort-Object. PowerShell-only
  // flags stay on the full cmdlet name so they cannot fold into `sort -o`.
  ['sort', grammarOf({ extraFlag: (token) => (POSIX_SORT_FLAGS.test(token) ? 'flag' : null), forbidPositional: true })],
  ['sort-object', grammarOf({ flags: PIPE_SORT_FLAGS, positionalPattern: SIMPLE_PROPERTY_NAME, valued: PIPE_SORT_VALUED })]
])

const MAX_PIPE_STAGES = 4

/**
 * Split one command line into pipeline stages of word tokens.
 *
 * Quotes are handled by a hand-written state machine rather than a single
 * regular expression: a single-quoted word is pure literal text, and inside a
 * double-quoted word every substitution that a shell would still perform
 * (`$`, `${`, `$(`, a backtick and a backslash escape) is refused instead of
 * being guessed at. Everything a shell treats as control syntax outside quotes
 * (redirect, chain, background, block, subshell, substitution) refuses the whole
 * command, so a pipeline can never grow a second meaning.
 * @param text - the command string, already free of line breaks.
 * @returns `{ ok: true, stages }` or `{ ok: false, reason }`.
 */
function tokenizeCommand(text) {
  const stages = []
  let tokens = []
  let word = ''
  let quotedWord = false
  let started = false
  let quote = ''
  let closedQuote = false
  const finishWord = () => {
    if (!started) return
    tokens.push({ text: word, quoted: quotedWord })
    word = ''
    quotedWord = false
    started = false
  }
  const finishStage = () => {
    finishWord()
    if (tokens.length === 0) return false
    stages.push(tokens)
    tokens = []
    return true
  }
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (closedQuote) {
      if (char === ' ' || char === '\t') { finishWord(); closedQuote = false; continue }
      if (char !== '|') return { ok: false, reason: 'execute:unverifiable' }
      closedQuote = false
    }
    if (quote === "'") {
      if (char === "'") { quote = ''; closedQuote = true; continue }
      // cmd.exe does not treat single quotes as string delimiters. Control
      // operators, whitespace and double quotes inside them are refused.
      if (char === '"' || char === ' ' || char === '\t' || char === '(' || char === ')' || ';&|><^'.includes(char)) {
        return { ok: false, reason: 'execute:unverifiable' }
      }
      word += char
      continue
    }
    if (quote === '"') {
      if (char === '"') { quote = ''; closedQuote = true; continue }
      if (char === '`') return { ok: false, reason: 'execute:unverifiable' }
      if (char === '\\') return { ok: false, reason: 'execute:unverifiable' }
      if (char === '$') {
        const next = text[index + 1] ?? ''
        if (next === '' || next === '(' || next === '{' || next === '`' || /[A-Za-z0-9_:@$?#!*\-\[\]]/.test(next)) {
          return { ok: false, reason: 'execute:unverifiable' }
        }
        word += char
        continue
      }
      word += char
      continue
    }
    if (char === "'" || char === '"') {
      // Quoting is accepted only as a whole token. Opening in the middle of a
      // bare word would let PowerShell and this tokenizer disagree on boundaries.
      if (started) return { ok: false, reason: 'execute:unverifiable' }
      quote = char
      quotedWord = true
      started = true
      continue
    }
    if (char === '^') return { ok: false, reason: 'execute:unverifiable' }
    if (char === '\\') {
      const next = text[index + 1] ?? ''
      // Backslashes are common in Windows paths, but an escaped quote, blank
      // or control operator can desynchronise our quote state from the shell.
      if (next === '' || next === '-' || /[\s'";&|><(){}$`^]/.test(next)) return { ok: false, reason: 'execute:unverifiable' }
    }
    if (char === ' ' || char === '\t') { finishWord(); continue }
    if (char === '>' || char === '<') return { ok: false, reason: 'execute:redirection' }
    if (char === ';' || char === '&') return { ok: false, reason: 'execute:chaining' }
    if (char === '(' || char === ')' || char === '{' || char === '}' || char === '`' || char === '$') {
      return { ok: false, reason: 'execute:unverifiable' }
    }
    if (char === '|') {
      if (!finishStage()) return { ok: false, reason: 'execute:unparseable' }
      if (text[index + 1] === '|') return { ok: false, reason: 'execute:chaining' }
      if (stages.length > MAX_PIPE_STAGES) return { ok: false, reason: 'execute:disallowed-pipe' }
      continue
    }
    word += char
    started = true
  }
  if (quote !== '') return { ok: false, reason: 'execute:unparseable' }
  if (!finishStage()) return { ok: false, reason: 'execute:unparseable' }
  if (stages.length > MAX_PIPE_STAGES) return { ok: false, reason: 'execute:disallowed-pipe' }
  return { ok: true, stages }
}

/**
 * Check one stage's words against its grammar.
 * An unknown option, a value-taking option without a value and a positional word
 * outside the allowed shape are all refusals.
 */
function checkStageWords(words, grammar) {
  let endOfOptions = false
  for (let index = 0; index < words.length; index += 1) {
    const token = words[index].text
    const lowered = token.toLowerCase()
    for (const pattern of grammar.blocked) {
      if (pattern.test(token)) return { ok: false, reason: 'execute:disallowed-option' }
    }
    const takesNextValue = () => {
      if (index + 1 >= words.length) return false
      index += 1
      return true
    }
    if (endOfOptions) {
      if (grammar.forbidPositional) return { ok: false, reason: 'execute:disallowed-argument' }
      if (grammar.positionalPattern !== undefined && !grammar.positionalPattern.test(token)) return { ok: false, reason: 'execute:disallowed-argument' }
      continue
    }
    if (token === '--') { endOfOptions = true; continue }
    const extra = grammar.extraFlag?.(token)
    if (extra === 'flag') continue
    if (extra === 'value') {
      if (token.slice(3).trim() === '' && FINDSTR_VALUED.test(token)) return { ok: false, reason: 'execute:missing-option-value' }
      continue
    }
    if (!token.startsWith('-') || token === '-') {
      if (grammar.forbidPositional) return { ok: false, reason: 'execute:disallowed-argument' }
      if (grammar.positionalPattern !== undefined && !grammar.positionalPattern.test(token)) return { ok: false, reason: 'execute:disallowed-argument' }
      continue
    }
    if (token.startsWith('--')) {
      const equal = token.indexOf('=')
      const name = (equal >= 0 ? token.slice(0, equal) : token).toLowerCase()
      if (grammar.flags.has(name)) {
        if (equal >= 0) return { ok: false, reason: 'execute:disallowed-option' }
        continue
      }
      if (grammar.optionalValued.has(name)) {
        // Bare and `--name=value` forms are safe; a following token is always
        // parsed on its own so it cannot hide a blocked option as a value.
        if (equal >= 0 && token.slice(equal + 1).trim() === '') return { ok: false, reason: 'execute:missing-option-value' }
        continue
      }
      if (grammar.valued.has(name)) {
        if (equal >= 0) {
          if (token.slice(equal + 1).trim() === '') return { ok: false, reason: 'execute:missing-option-value' }
          continue
        }
        if (!takesNextValue()) return { ok: false, reason: 'execute:missing-option-value' }
        continue
      }
      return { ok: false, reason: 'execute:disallowed-option' }
    }
    // A switch spelled as a word (`-Recurse`, `-LiteralPath`) is matched by name;
    // a one- or two-letter token stays a short cluster so `-A` and `-a` keep
    // their own meanings.
    if (token.length > 2 && (grammar.flags.has(lowered) || grammar.valued.has(lowered))) {
      if (grammar.valued.has(lowered) && !takesNextValue()) return { ok: false, reason: 'execute:missing-option-value' }
      continue
    }
    if (grammar.disableShortCluster) {
      // Git short options must stand alone. Aggregates such as -Mn can have
      // different optional-argument semantics from a real -n value and must not
      // be allowed to smuggle a following blocked option through value handling.
      if (grammar.flags.has(token)) continue
      if (grammar.valued.has(token)) {
        if (!takesNextValue()) return { ok: false, reason: 'execute:missing-option-value' }
        continue
      }
      return { ok: false, reason: 'execute:disallowed-option' }
    }
    // A short cluster such as `-ni` or `-C3`; a value-taking letter ends it.
    let consumed = false
    for (let letter = 1; letter < token.length; letter += 1) {
      const name = token[letter]
      if (grammar.shortFlags.has(name)) continue
      if (grammar.shortValued.has(name)) {
        if (letter < token.length - 1) {
          consumed = true
          break
        }
        if (!takesNextValue()) return { ok: false, reason: 'execute:missing-option-value' }
        consumed = true
        break
      }
      return { ok: false, reason: 'execute:disallowed-option' }
    }
    if (consumed) continue
    if (!grammar.shortFlags.size && !grammar.shortValued.size) return { ok: false, reason: 'execute:disallowed-option' }
  }
  return { ok: true }
}

/** Command name of one stage, or a refusal when it is not a bare program name. */
function stageCommandOf(words) {
  const first = words[0]
  if (first === undefined) return { ok: false, reason: 'execute:unparseable' }
  const name = first.text
  if (first.quoted || !COMMAND_NAME_PATTERN.test(name)) return { ok: false, reason: 'execute:disallowed-command' }
  return { ok: true, name: name.toLowerCase(), rest: words.slice(1) }
}

/** First-stage check for the programs that take a subcommand first. */
function checkSubcommandStage(words, { subcommands, grammar }) {
  const command = stageCommandOf(words)
  if (command.ok !== true) return command
  const subcommand = command.rest[0] === undefined ? '' : command.rest[0].text
  if (!subcommands.includes(subcommand)) return { ok: false, reason: 'execute:disallowed-command' }
  return checkStageWords(command.rest.slice(1), grammar)
}

/**
 * First-stage check for `git`.
 *
 * Only the two documented global switches may precede the subcommand: the
 * configuration, pager, repository and upload hooks (`-c`, `--config-env`,
 * `--exec-path`, `--git-dir`, `--work-tree`, `--upload-pack`) can all make a
 * read-only-looking call start another program, so they are refused by name
 * before the subcommand is even looked at.
 */
function checkGitStage(words) {
  const command = stageCommandOf(words)
  if (command.ok !== true) return command
  const rest = command.rest
  let index = 0
  while (index < rest.length) {
    const token = rest[index].text
    const lowered = token.toLowerCase()
    if (!token.startsWith('-') || token === '-') break
    if (GIT_GLOBAL_FLAGS.includes(lowered)) { index += 1; continue }
    if (GIT_GLOBAL_VALUED.includes(token)) {
      if (index + 1 >= rest.length) return { ok: false, reason: 'execute:missing-option-value' }
      index += 2
      continue
    }
    // Anything else that looks like an option here is a global switch outside
    // the two allowed ones, so it is refused rather than read as a subcommand.
    return { ok: false, reason: 'execute:disallowed-option' }
  }
  const subcommand = rest[index] === undefined ? '' : rest[index].text
  if (!GIT_SUBCOMMANDS.includes(subcommand)) return { ok: false, reason: 'execute:disallowed-command' }
  const grammar = subcommand === 'log' ? GIT_LOG_GRAMMAR : GIT_GRAMMAR
  return checkStageWords(rest.slice(index + 1), grammar)
}

/**
 * Prove that one command string only reads.
 *
 * The verdict is fail-closed: an unparsable string, a shell control character,
 * an unknown program, an unknown option or a path-like executable name is
 * refused. Nothing here trusts a program name, a task instruction or the fact
 * that the same string was allowed before.
 * @param command - the `command`-like field of an ACP `execute` tool call.
 * @returns `{ ok: true, reason: 'execute:read-only' }` or `{ ok: false, reason }`.
 */
export function verifyReadOnlyCommand(command) {
  if (typeof command !== 'string') return { ok: false, reason: 'execute:missing-command' }
  const text = command.trim()
  if (text === '') return { ok: false, reason: 'execute:missing-command' }
  if (/[\n\r\0\v\f\u0085\u2028\u2029]/.test(text)) return { ok: false, reason: 'execute:chaining' }
  // Only ASCII space and tab are accepted as token separators. Other Unicode
  // whitespace, zero-width characters and cmd expansion markers fail closed.
  if (/[^\S \t]|[\uFEFF\u200B\u200C\u200D\u2060]/.test(text)) return { ok: false, reason: 'execute:unverifiable' }
  if (/[%!]/.test(text)) return { ok: false, reason: 'execute:unverifiable' }
  // PowerShell accepts typographic quotes and several Unicode dashes as syntax.
  // Refuse them globally instead of tokenizing under different shell rules.
  if (/[\u2013-\u2015\u2018-\u201f]/.test(text)) return { ok: false, reason: 'execute:unverifiable' }
  const tokenized = tokenizeCommand(text)
  if (tokenized.ok !== true) return { ok: false, reason: tokenized.reason }
  for (const [index, words] of tokenized.stages.entries()) {
    const command = stageCommandOf(words)
    if (command.ok !== true) return command
    const { name, rest } = command
    if (index === 0) {
      if (name === 'git') {
        const git = checkGitStage(words)
        if (git.ok !== true) return git
        continue
      }
      if (name === 'codegraph') {
        const codegraph = checkSubcommandStage(words, { grammar: CODEGRAPH_GRAMMAR, subcommands: CODEGRAPH_SUBCOMMANDS })
        if (codegraph.ok !== true) return codegraph
        continue
      }
      const grammar = FIRST_STAGE_PROGRAMS.get(name) ?? SEARCH_PROGRAMS.get(name)
      if (grammar === undefined) return { ok: false, reason: 'execute:disallowed-command' }
      const checked = checkStageWords(rest, grammar)
      if (checked.ok !== true) return checked
      continue
    }
    const grammar = SEARCH_PROGRAMS.get(name) ?? PIPE_PROGRAMS.get(name)
    if (grammar === undefined) return { ok: false, reason: 'execute:disallowed-pipe' }
    const checked = checkStageWords(rest, grammar)
    if (checked.ok !== true) return checked
  }
  return { ok: true, reason: 'execute:read-only' }
}

/**
 * Which kind of refusal one denial reason belongs to.
 * The three categories exist because a refusal used to be reported as a write
 * attempt even when only a read-only command had been turned down.
 * @param reason - the decision reason string.
 * @returns `'write'`, `'command'` or `'other'`.
 */
export function classifyAntiGravityDenial(reason) {
  const text = typeof reason === 'string' ? reason : ''
  if (text === 'kind-edit' || text === 'kind-delete' || text === 'kind-move') return 'write'
  if (text.startsWith('execute:') || text === 'read:command' || text === 'search:command') return 'command'
  return 'other'
}

/** Human-readable one-liner for one denial reason. */
export function describeAntiGravityDenial(reason) {
  const text = typeof reason === 'string' ? reason : ''
  const category = classifyAntiGravityDenial(text)
  const shown = text === '' ? 'unknown' : text
  if (category === 'write') return '写入类工具拒绝（' + shown + '）'
  if (category === 'command') return '只读命令拒绝（' + shown + '）'
  return '非只读工具拒绝（' + shown + '）'
}

/**
 * Permission decision for one ACP `session/request_permission` request.
 *
 * Default deny, and the decision never trusts a name: a read or search tool that
 * carries a command is refused, and a shell request is only allowed when the
 * whole command string is proven read-only. Only one-shot permission is ever
 * selected, so a run can never grant itself a lasting approval.
 * @param toolCall - the ACP `toolCall` object of the request.
 * @param options - the ACP permission options offered for it.
 * @returns `{ behavior, optionId, reason }` where behavior is `allow` or `deny`.
 */
export function decideAntiGravityPermission(toolCall, options) {
  const call = (toolCall !== null && typeof toolCall === 'object') ? toolCall : {}
  const list = (Array.isArray(options) ? options : []).filter((item) => item !== null && typeof item === 'object')
  // A remembered approval outlives this task, so it is never an option here.
  const allowOption = list.find((item) => item.kind === 'allow_once')
  // Denials stay one-shot too when the agent offers that choice.
  const rejectOption = list.find((item) => item.kind === 'reject_once')
    ?? list.find((item) => item.kind === 'reject_always')
  const allow = (reason) => (allowOption === undefined
    ? { behavior: 'deny', optionId: '', reason: 'no-allow-option' }
    : { behavior: 'allow', optionId: String(allowOption.optionId ?? ''), reason })
  const deny = (reason) => (rejectOption === undefined
    ? { behavior: 'deny', optionId: '', reason }
    : { behavior: 'deny', optionId: String(rejectOption.optionId ?? ''), reason })
  const kind = typeof call.kind === 'string' ? call.kind : ''
  if (kind === 'think') return allow('think')
  if (READ_ONLY_TOOL_KINDS.has(kind)) {
    // A read/search tool that carries a command is a shell call in disguise.
    return commandOfToolCall(call) === null ? allow(kind) : deny(kind + ':command')
  }
  if (kind === 'execute') {
    // A shell request is allowed only when the whole command string proves
    // read-only; an unprovable or empty command keeps the refusal and its reason.
    const check = verifyReadOnlyCommand(commandOfToolCall(call))
    return check.ok === true ? allow(check.reason) : deny(check.reason)
  }
  return deny('kind-' + (kind === '' ? 'unknown' : kind))
}

/**
 * Wrap the unchanged task text with the output requirement the protocol cannot
 * carry itself. The raw task text stays byte-identical at the front.
 * @param prompt - the task text exactly as the caller passed it.
 * @param schema - the caller's JSON Schema.
 * @returns the text sent to the agent.
 */
export function buildAntiGravityPrompt(prompt, schema) {
  const raw = typeof prompt === 'string' ? prompt : ''
  const requirement = [
    '',
    '',
    '---',
    '【输出要求（由 dsh-slice-pipeline 追加，不属于上面的任务书正文）】',
    '只输出一个 JSON 对象，不要输出解释文字，也不要用 Markdown 代码块包裹。',
    '这个 JSON 对象必须完全符合下面的 JSON Schema：',
    JSON.stringify(schema ?? {}, null, 2),
    '',
    '严格只读：只做读取、搜索和推理，不要修改、创建或删除任何文件，也不要执行会写盘或启动其他程序的命令。',
    '不要使用 node、python、bash、cmd 或 PowerShell 内联脚本做探针；只能使用插件明确放行的只读命令。',
    '任何工具或命令被权限拒绝时，不要结束任务，也不要只写解释：改用 read_file / 搜索工具完成剩余任务，最后仍必须输出符合 Schema 的 JSON 对象。'
  ].join('\n')
  return raw + requirement
}

/** How many candidate object starts are examined, counted from the end. */
const MAX_OBJECT_SCAN_STARTS = 40

/**
 * Typographic quotes replaced by their ASCII counterparts. A model that writes
 * `“` and `”` around a key produces a text no JSON parser accepts.
 * @param text - the candidate text.
 * @returns the same text with ASCII quotes.
 */
function asciiQuotesOf(text) {
  return text
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2018\u2019\u2032]/g, "'")
}

/**
 * Drop a comma that is followed by a closing brace or bracket, outside string
 * literals. The walk is string-aware so a comma inside a value is left alone.
 * @param text - the candidate text.
 * @returns the same text without trailing commas.
 */
function stripTrailingCommas(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      out += char
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; out += char; continue }
    if (char === ',') {
      let next = index + 1
      while (next < text.length && /\s/.test(text[next])) next += 1
      if (text[next] === '}' || text[next] === ']') continue
    }
    out += char
  }
  return out
}

/**
 * Remove line and block comments outside string literals, which a model writes
 * when it annotates its own JSON.
 * @param text - the candidate text.
 * @returns the same text without comments.
 */
function stripJsonComments(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      out += char
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; out += char; continue }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index)
      if (end < 0) break
      index = end - 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      if (end < 0) break
      index = end + 1
      continue
    }
    out += char
  }
  return out
}

/**
 * Escape raw control characters written inside a string literal, which JSON
 * refuses even though a model emits them for a line break.
 * @param text - the candidate text.
 * @returns the same text with `\n`, `\r`, `\t` and friends escaped.
 */
function escapeRawControlChars(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) { out += char; escaped = false; continue }
      if (char === '\\') { out += char; escaped = true; continue }
      if (char === '"') { inString = false; out += char; continue }
      if (char.charCodeAt(0) < 0x20) { out += JSON.stringify(char).slice(1, -1); continue }
      out += char
      continue
    }
    if (char === '"') inString = true
    out += char
  }
  return out
}

/** How many times the whole repair chain may run over one candidate. */
const JSON_REPAIR_ROUNDS = 2

/**
 * Read one candidate as JSON, with the limited repair chain a model's own answer
 * needs: smart quotes, a trailing comma, an annotation comment and a raw control
 * character inside a string. Each repair is applied on top of the previous one
 * and only ever after a plain parse failed, so a candidate that already parses
 * is never rewritten. The chain runs at most twice, on the previous round's
 * result, because one repair can expose the shape another one fixes (dropping a
 * comment is what turns a trailing comma into the last thing before the brace);
 * every repair is idempotent, so a second round cannot spoil its own output. A
 * doubly encoded answer (`"{\"a\":1}"`) is decoded once more because the caller
 * wants the object, not the string that holds it.
 * @param text - one candidate text.
 * @returns the parsed value, or undefined when it stays unreadable.
 */
function parseJsonCandidate(text) {
  const repairs = [asciiQuotesOf, stripTrailingCommas, stripJsonComments, escapeRawControlChars]
  let current = text
  for (let round = 0; round < JSON_REPAIR_ROUNDS; round += 1) {
    for (let attempt = 0; attempt <= repairs.length; attempt += 1) {
      if (attempt > 0) current = repairs[attempt - 1](current)
      let value
      try {
        value = JSON.parse(current)
      } catch {
        continue
      }
      if (typeof value !== 'string') return value
      try {
        return JSON.parse(value)
      } catch {
        return value
      }
    }
  }
  return undefined
}

/** Index of the `}` that closes the object opened at `start`, or -1. */
function matchingBraceEnd(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') { depth += 1; continue }
    if (char !== '}') continue
    depth -= 1
    if (depth === 0) return index
  }
  return -1
}

/**
 * Every complete outer `{ ... }` span in the text, last one first.
 *
 * Each `{` outside a string literal is tried on its own instead of running one
 * depth counter over the whole text, so an unterminated `{` in the explanation
 * before the result cannot swallow the result's braces. Only the outermost
 * spans survive (a nested object is part of its parent), and the scan starts at
 * the end of the text because the answer is the last thing the agent writes.
 * @param text - the text to scan.
 * @returns the spans as substrings, last one first.
 */
function balancedJsonObjects(text) {
  const spans = []
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '{') continue
    // Each candidate starts its own JSON-string-aware scan. Natural-language
    // quotes before it cannot pollute the result, and a complete outer object
    // is consumed once rather than counted again for every nested object.
    const end = matchingBraceEnd(text, index)
    if (end < 0) continue
    const value = parseJsonCandidate(text.slice(index, end + 1))
    // An outer pair that is not JSON must not hide a valid nested result.
    if (value === undefined) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    spans.push({ start: index, end })
    index = end
    // The scan runs from the front, so dropping the second oldest start keeps
    // both the first object of a long message and the newest ones: a result
    // written first is not lost behind the scan budget, and neither is one
    // written last.
    if (spans.length > MAX_OBJECT_SCAN_STARTS) spans.splice(1, 1)
  }
  return spans
    .sort((left, right) => right.start - left.start)
    .map((span) => text.slice(span.start, span.end + 1))
}

/**
 * Read the JSON object out of the final agent message.
 *
 * A run that was refused a tool early tends to write an explanation first and
 * only then the result, so the candidates are tried from the most specific to
 * the most generic and from the back of the text to the front: the whole
 * message, every fenced block (JSON-tagged blocks first, last one first), every
 * balanced top-level object found by a string-literal-aware scanner, and finally
 * the legacy "first `{` to last `}`" slice. Every candidate goes through the
 * limited repair chain, so a trailing comma or a raw line break inside a string
 * does not cost the whole run.
 * @param text - the accumulated final message text.
 * @param validate - optional schema validator used to choose the right candidate.
 * @returns `{ ok: true, value }` or `{ ok: false, reason }`.
 */
export function parseAntiGravityStructuredResult(text, validate) {
  const raw = typeof text === 'string' ? text : ''
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  const candidates = [trimmed]
  // Only independent lines can be fences. Escaped newlines inside a JSON string
  // therefore cannot truncate the outer result block.
  const blocks = [...trimmed.matchAll(/^```([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)]
    .map((match) => ({ tag: String(match[1] ?? '').toLowerCase(), body: String(match[2] ?? '').trim() }))
  for (const block of blocks.filter((item) => item.tag === 'json').reverse()) candidates.push(block.body)
  for (const block of blocks.filter((item) => item.tag !== 'json').reverse()) candidates.push(block.body)
  for (const object of balancedJsonObjects(trimmed)) candidates.push(object)
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1))
  const seen = new Set()
  let firstParsed = null
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    if (candidate === '' || seen.has(candidate)) continue
    seen.add(candidate)
    const value = parseJsonCandidate(candidate)
    if (value === undefined) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    if (firstParsed === null) firstParsed = { ok: true, value }
    // A caller that supplies a schema gets the first candidate that actually
    // satisfies it, not merely the first syntactically valid object.
    if (typeof validate !== 'function' || validate(value) === true) return { ok: true, value }
  }
  return firstParsed ?? { ok: false, reason: 'unparsable' }
}

/**
 * Compile the caller's schema into an ajv validator on the host.
 * The exact pinned version is imported lazily so loading the plugin never pulls
 * the validator into a browser bundle and a broken install reports itself.
 * @param schema - the caller's JSON Schema object.
 * @param config - `{ load }` importer override for tests.
 * @returns a validate function; a failed compile throws before any process starts.
 */
export async function compileAntiGravitySchema(schema, { load } = {}) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('结果 schema 必须是 JSON Schema 对象')
  }
  const importer = load ?? (() => import('ajv'))
  let module
  try {
    module = await importer()
  } catch (error) {
    throw new Error('JSON Schema 校验器 ajv 加载失败：' + String(error?.message ?? error))
  }
  const Ajv = module?.default ?? module
  let validate
  try {
    const ajv = new Ajv({ strict: false, allErrors: false, allowUnionTypes: true })
    validate = ajv.compile(schema)
  } catch (error) {
    throw new Error('结果 schema 无法编译：' + String(error?.message ?? error))
  }
  if (typeof validate !== 'function') throw new Error('结果 schema 校验器不可用')
  // An async validator answers with a Promise, which cannot be judged here:
  // refuse it before the task starts instead of failing every good result.
  if (validate.$async === true) {
    throw new Error('结果 schema 使用了异步校验（$async），宿主只支持同步校验；请去掉 $async')
  }
  return validate
}

/**
 * One short Chinese hint for a failed schema check, taken from the validator's
 * own parameters. Only allowed values, expected types and limits are echoed;
 * the offending value itself never is, so a result stays out of the message.
 * @param error - one ajv error object.
 * @returns the hint text, or '' when the error carries nothing usable.
 */
function schemaErrorDetailOf(error) {
  const params = (error?.params !== null && typeof error?.params === 'object') ? error.params : {}
  const allowed = Array.isArray(params.allowedValues) ? params.allowedValues.map((item) => String(item)) : []
  if (allowed.length > 0) return '允许值：' + allowed.slice(0, 8).join(' / ')
  const types = Array.isArray(params.allowedTypes) ? params.allowedTypes.map((item) => String(item)) : []
  if (types.length > 0) return '允许类型：' + types.slice(0, 8).join(' / ')
  if (typeof params.missingProperty === 'string') return '缺少必填项：' + params.missingProperty
  if (typeof params.additionalProperty === 'string') return '多出来的字段：' + params.additionalProperty
  if (typeof params.type === 'string') return '应该是 ' + params.type
  if (typeof params.limit === 'number') return '上限/下限：' + String(params.limit)
  if (Array.isArray(params.allowedSchemas)) return '可用的写法有 ' + String(params.allowedSchemas.length) + ' 种'
  return ''
}

/**
 * Validate one structured result without echoing it.
 * @param validate - the compiled validator.
 * @param value - the parsed result.
 * @returns null when valid, else a short list of `{ path, rule }`; `detail` is added when the
 *   validator published the allowed values, the expected type or the missing field.
 */
export function validateAntiGravityResult(validate, value) {
  if (typeof validate !== 'function') return [{ path: '(root)', rule: 'validator-unavailable' }]
  const verdict = validate(value)
  if (verdict !== null && typeof verdict === 'object' && typeof verdict.then === 'function') {
    // Never leave a rejection unhandled: report the unsupported shape instead.
    verdict.then(() => {}, () => {})
    return [{ path: '(root)', rule: 'async-validator' }]
  }
  if (verdict === true) return null
  const errors = Array.isArray(validate.errors) ? validate.errors : []
  const seen = new Set()
  const out = []
  for (const error of errors) {
    const path = typeof error?.instancePath === 'string' && error.instancePath !== '' ? error.instancePath : '(root)'
    const rule = String(error?.keyword ?? 'invalid')
    const key = path + '|' + rule
    if (seen.has(key)) continue
    seen.add(key)
    const detail = schemaErrorDetailOf(error).slice(0, 120)
    out.push(detail === '' ? { path, rule } : { path, rule, detail })
    if (out.length >= 5) break
  }
  return out.length === 0 ? [{ path: '(root)', rule: 'invalid' }] : out
}

/**
 * End a runner process group: request termination, allow a grace period, then
 * force it, and only report success once the process is really gone.
 * @param child - the spawned process.
 * @param options - `{ graceMs, waitMs }` bounds for both stages.
 * @returns `{ cleaned, reason }`; `cleaned` is false when the tree survives.
 */
export async function terminateProcessTree(child, { graceMs = ACP_TERMINATE_GRACE_MS, waitMs = ACP_TERMINATE_WAIT_MS } = {}) {
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) return { cleaned: false, reason: 'no-process' }
  // A direct exit says nothing about descendants that may still hold the pipes,
  // so it is not evidence of a clean tree: no shortcut is taken here.
  if (child.exitCode !== null && child.exitCode !== undefined) {
    return { cleaned: false, reason: 'process-already-exited' }
  }
  if (child.signalCode !== null && child.signalCode !== undefined) {
    return { cleaned: false, reason: 'process-already-signalled' }
  }
  let closed = false
  const markClosed = () => { closed = true }
  child.once?.('close', markClosed)
  const signal = (force) => new Promise((resolveSignal) => {
    if (process.platform === 'win32') {
      const args = force ? ['/pid', String(child.pid), '/t', '/f'] : ['/pid', String(child.pid), '/t']
      execFile('taskkill', args, { windowsHide: true, timeout: waitMs }, (error) => resolveSignal(error ?? null))
      return
    }
    try {
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
      resolveSignal(null)
    } catch {
      try {
        child.kill(force ? 'SIGKILL' : 'SIGTERM')
        resolveSignal(null)
      } catch (error) {
        resolveSignal(error)
      }
    }
  })
  const graceful = await signal(false)
  const closedGracefully = await waitUntil(() => closed, graceMs)
  // Only a terminate command that actually ran, followed by an exit, confirms
  // the tree; a close on its own can still leave descendants alive.
  if (closedGracefully && graceful === null) return { cleaned: true, reason: 'terminated' }
  const forced = await signal(true)
  const closedForced = await waitUntil(() => closed, waitMs)
  if (closedForced && forced === null) return { cleaned: true, reason: 'force-terminated' }
  if (forced !== null) return { cleaned: false, reason: 'terminate-command-failed' }
  if (closedGracefully || closedForced) return { cleaned: false, reason: 'close-without-kill' }
  return { cleaned: false, reason: 'still-running' }
}

/** Text of one ACP content block or content-block array, or an empty string. */
function contentText(content) {
  if (content === null || typeof content !== 'object') return ''
  if (Array.isArray(content)) return content.map((block) => contentText(block)).join('')
  if (typeof content.text === 'string') return content.text
  return ''
}

/** One-line target for the progress panel. */
function toolCallTarget(toolCall) {
  const raw = toolCall !== null && typeof toolCall === 'object' ? toolCall.rawInput : null
  if (raw !== null && typeof raw === 'object') {
    for (const key of ['file_path', 'path', 'pattern', 'target', ...COMMAND_INPUT_KEYS]) {
      const value = raw[key]
      if (typeof value === 'string' && value !== '') return value.slice(0, 200)
    }
  }
  const title = typeof toolCall?.title === 'string' ? toolCall.title : ''
  return title.slice(0, 200)
}

/** Flatten one advertised select config option into its value ids. */
function selectValues(option) {
  const options = option !== null && typeof option === 'object' ? option.options : null
  if (!Array.isArray(options)) return []
  const values = []
  for (const item of options) {
    if (item === null || typeof item !== 'object') continue
    if (Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (nested !== null && typeof nested === 'object' && typeof nested.value === 'string') values.push(nested.value)
      }
      continue
    }
    if (typeof item.value === 'string') values.push(item.value)
  }
  return values
}

/**
 * Reasoning depths the ACP surface publishes today, shallowest first.
 * `max` is deliberately absent: an unsupported depth is refused instead of
 * being mapped onto a shallower one behind the caller's back.
 */
export const ANTI_GRAVITY_THOUGHT_LEVELS = ['low', 'medium', 'high', 'xhigh']

/**
 * Work out which model and which thought level one saved selection means.
 *
 * A model id may carry its depth as a suffix (`gemini-4-neon-high`), and the
 * global effort setting may name a depth on its own. The two are resolved here,
 * once, so the runner, the settings page and the terminal section cannot
 * disagree: an explicit effort always wins over a suffix (and the overridden
 * suffix is reported), a listed literal model id is never split, and an
 * unsupported depth is refused rather than downgraded.
 * @param options - `{ model, effort, advertisedModels }`.
 * @returns `{ ok: true, baseModel, suffixTier, thoughtLevel, source, overriddenSuffix }`
 *   or `{ ok: false, problem, message }`.
 */
export function resolveAntiGravitySessionTarget({ model = '', effort = '', advertisedModels = [] } = {}) {
  const wantedModel = typeof model === 'string' ? model.trim() : ''
  const effortId = typeof effort === 'string' ? effort.trim() : ''
  if (effortId !== '' && !ANTI_GRAVITY_THOUGHT_LEVELS.includes(effortId)) {
    return {
      ok: false,
      problem: 'unsupported-effort',
      message: 'AntiGravity ACP 的推理档位只接受 ' + ANTI_GRAVITY_THOUGHT_LEVELS.join(' / ')
        + '，收到的是“' + effortId + '”；不会自动降档，请改选档位或清空 effortLevel'
    }
  }
  const listed = Array.isArray(advertisedModels) ? advertisedModels.filter((item) => typeof item === 'string') : []
  let baseModel = ''
  let suffixTier = ''
  if (wantedModel !== '') {
    if (listed.includes(wantedModel)) {
      // An id the session publishes verbatim is a model, never a depth suffix.
      baseModel = wantedModel
    } else {
      const split = splitTierSuffix(wantedModel)
      if (split === null) baseModel = wantedModel
      else {
        baseModel = split.base
        suffixTier = split.tier
      }
    }
  }
  const thoughtLevel = effortId !== '' ? effortId : suffixTier
  const overriddenSuffix = effortId !== '' && suffixTier !== '' && effortId !== suffixTier ? suffixTier : ''
  if (thoughtLevel !== '' && !ANTI_GRAVITY_THOUGHT_LEVELS.includes(thoughtLevel)) {
    return {
      ok: false,
      problem: 'unsupported-thought-level',
      message: 'AntiGravity ACP 不支持模型“' + wantedModel + '”要求的推理档位“' + thoughtLevel
        + '”；只接受 ' + ANTI_GRAVITY_THOUGHT_LEVELS.join(' / ') + '，不会自动降档，请改用其他模型'
    }
  }
  return {
    ok: true,
    baseModel,
    suffixTier,
    thoughtLevel,
    source: effortId !== '' ? 'effort' : (suffixTier !== '' ? 'model-suffix' : 'native'),
    overriddenSuffix
  }
}

/**
 * Line-delimited JSON-RPC channel over the CLI's stdio.
 * @param child - the spawned ACP process.
 * @param handlers - `{ onNotification, onRequest, onError }`.
 * @returns `{ request, notify, close }`.
 */
function createAcpChannel(child, { onNotification, onRequest, onError }) {
  const pending = new Map()
  let nextId = 0
  let buffer = ''
  let closed = false
  let failed = null
  const failChannel = (reason) => {
    if (failed !== null) return
    failed = reason
    for (const [, entry] of pending) entry.reject(new Error('AntiGravity ACP 通道失败：' + reason))
    pending.clear()
    onError?.(reason)
  }
  const write = (message) => {
    if (closed || failed !== null || !child.stdin || child.stdin.destroyed) return false
    try {
      child.stdin.write(JSON.stringify(message) + '\n')
      return true
    } catch (error) {
      failChannel('stdin-' + String(error?.code ?? error?.message ?? error))
      return false
    }
  }
  const request = (method, params) => new Promise((resolveRequest, rejectRequest) => {
    const id = nextId += 1
    pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
    if (!write({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(id)
      rejectRequest(new Error('AntiGravity ACP 写入失败：' + method))
    }
  })
  // Writes reach the pipe asynchronously, so a broken pipe is reported through
  // the stream's own error event; it must fail this task, not the host process.
  const onStdinError = (error) => failChannel('stdin-' + String(error?.code ?? error?.message ?? error))
  child.stdin?.on?.('error', onStdinError)
  const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
  const respond = (id, result) => write({ jsonrpc: '2.0', id, result })
  const respondError = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })
  const handle = async (line) => {
    const text = line.trim()
    if (text === '') return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      onError?.('response is not JSON-RPC')
      return
    }
    if (message === null || typeof message !== 'object') return
    if (typeof message.method === 'string') {
      const id = message.id
      if (id !== undefined && id !== null) {
        try {
          respond(id, (await onRequest(message.method, message.params ?? {})) ?? {})
        } catch (error) {
          respondError(id, ACP_GENERIC_ERROR, String(error?.message ?? error))
        }
        return
      }
      onNotification?.(message.method, message.params ?? {})
      return
    }
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      entry.reject(new Error('AntiGravity ACP 错误：' + String(message.error.message ?? message.error.code ?? 'unknown')))
      return
    }
    entry.resolve(message.result ?? {})
  }
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('error', () => {})
  child.stdout?.on('data', (chunk) => {
    buffer += String(chunk)
    if (buffer.length > ACP_BUFFER_LIMIT_BYTES) {
      buffer = ''
      onError?.('stdout-overflow')
      return
    }
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      handle(line).catch(() => {})
      index = buffer.indexOf('\n')
    }
  })
  // A stream that ends with a half-written frame means the peer broke off
  // mid-message; that must reach the final verdict instead of being dropped.
  let stdoutEnded = false
  let residualFrame = false
  child.stdout?.on('end', () => {
    stdoutEnded = true
    if (buffer.trim() !== '') {
      residualFrame = true
      failChannel('trailing-frame')
    }
  })
  const close = () => {
    if (closed) return
    closed = true
    child.stdin?.off?.('error', onStdinError)
    for (const [, entry] of pending) entry.reject(new Error('AntiGravity ACP 通道已关闭'))
    pending.clear()
  }
  return {
    request,
    notify,
    close,
    stdoutEnded: () => stdoutEnded,
    residualFrame: () => residualFrame
  }
}

function describeStopReason(stopReason) {
  const reason = typeof stopReason === 'string' ? stopReason : ''
  if (reason === 'refusal') return 'AntiGravity 拒绝了这次任务（stopReason=refusal）'
  if (reason === 'max_tokens') return 'AntiGravity 达到 token 上限，没有给出完整结果（stopReason=max_tokens）'
  if (reason === 'max_turn_requests') return 'AntiGravity 达到回合上限（stopReason=max_turn_requests）'
  if (reason === 'cancelled') return 'AntiGravity 执行被取消（stopReason=cancelled）'
  return 'AntiGravity 未正常结束（stopReason=' + (reason === '' ? 'missing' : reason) + '）'
}

/** Per-category counts and reason codes of the refusals seen in one run. */
function rejectionSummary(rejections) {
  const parts = []
  if (rejections.write > 0) parts.push('写入类工具拒绝 ' + rejections.write + ' 次')
  if (rejections.command > 0) parts.push('只读命令拒绝 ' + rejections.command + ' 次')
  if (rejections.other > 0) parts.push('非只读工具拒绝 ' + rejections.other + ' 次')
  const reasons = rejections.reasons.length === 0 ? '' : '；原因：' + rejections.reasons.join('、')
  // The reason code alone cannot be acted on, so the refused call itself is
  // quoted next to it: which container was read and what the model sent.
  const samples = (Array.isArray(rejections.samples) ? rejections.samples : []).slice(0, 2)
  const refused = samples.length === 0
    ? ''
    : '；被拒的调用：' + samples
      .map((item) => item.toolKind + ' ' + String(item.inputPreview ?? '').slice(0, 120))
      .join('、')
  return parts.join('、') + reasons + refused
}

/**
 * A run that ended without a result, explained by what was actually refused.
 * A command-only refusal never reads as a write attempt, and a mixed run lists
 * every category with its count.
 */
function rejectionFailureMessage(rejections) {
  const categories = [rejections.write > 0, rejections.command > 0, rejections.other > 0].filter(Boolean).length
  const what = categories > 1
    ? '工具调用被拒绝'
    : (rejections.write > 0 ? '写入尝试被拒绝' : (rejections.command > 0 ? '只读命令被拒绝' : '非只读工具被拒绝'))
  return 'AntiGravity 的' + what + '，没有给出结果（' + rejectionSummary(rejections) + '）'
}

/**
 * Create the AntiGravity one-shot runner.
 *
 * The returned function has the same result shape as the Claude runner and the
 * same event vocabulary, so the external tool can use either one. Every failure
 * is reported as a failure: nothing falls back to another CLI. Reasoning depth
 * uses the model the session confirms and the thought level it confirms, and
 * both are reported back; a depth the ACP surface does not publish is refused
 * before any process starts instead of being ignored or downgraded.
 * @param options - `{ env, resolveBinary, spawnProcess, compileSchema, terminateTree }` seams.
 */
export function createAntiGravityRunner({
  env = process.env,
  resolveBinary = resolveAntiGravityBinary,
  spawnProcess = spawn,
  compileSchema = compileAntiGravitySchema,
  terminateTree = terminateProcessTree
} = {}) {
  return async function runAntiGravityOneShot({
    prompt, schema, cwd, model = '', showThinking = true, maxTurns = 120, timeoutMs = 1_800_000,
    firstResponseTimeoutMs = 600_000, effort = '', signal, onEvent, onBoundary = null
  }) {
    const boundary = (phase) => {
      try {
        onBoundary?.({ phase })
      } catch {
        /* observation only */
      }
    }
    if (typeof prompt !== 'string' || prompt.trim() === '') throw new Error('external agent prompt 为空')
    if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('external agent schema 必须是 JSON Schema 对象')
    if (typeof cwd !== 'string' || cwd.trim() === '') throw new Error('external agent cwd 不能为空')
    const effortId = typeof effort === 'string' ? effort.trim() : ''
    const wantedModel = typeof model === 'string' ? model.trim() : ''
    // An unusable depth is refused here, before the CLI exists: the run would
    // otherwise start a process that can only fail or quietly lose the setting.
    const effortCheck = resolveAntiGravitySessionTarget({ effort: effortId })
    if (effortCheck.ok !== true) throw new Error(effortCheck.message)
    const validate = await compileSchema(schema)
    if (signal?.aborted) throw new Error('AntiGravity 执行被取消')
    const binary = resolveBinary(env)
    if (typeof binary !== 'string' || binary === '') {
      throw new Error('未找到 AntiGravity CLI（agy）：请先安装，并确认 agy 在 PATH 里')
    }
    const started = Date.now()
    const emit = (event) => { try { onEvent?.(event) } catch { /* progress must not break the run */ } }
    const totalMs = Math.max(1000, Number(timeoutMs) || 1_800_000)
    const firstMs = Math.max(1000, Number(firstResponseTimeoutMs) || 600_000)
    const turnLimit = Math.max(1, Number(maxTurns) || 120)
    let child
    try {
      child = spawnProcess(binary, ANTI_GRAVITY_ACP_ARGS, {
        cwd: resolve(String(cwd)),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A POSIX process group is what lets termination reach grandchildren.
        ...(process.platform === 'win32' ? {} : { detached: true })
      })
    } catch (error) {
      throw new Error('AntiGravity CLI 启动失败：' + String(error?.message ?? error))
    }
    let sessionId = ''
    let finalText = ''
    let usage = null
    let costUsd = null
    let initModel = null
    let firstContentSeen = false
    let toolCalls = 0
    let terminationReason = null
    let stopping = null
    let initThoughtLevel = null
    // Which kinds of refusal happened, so a run that ends without a result can
    // say what was actually turned down instead of blaming a write attempt.
    const rejections = { total: 0, write: 0, command: 0, other: 0, reasons: [], samples: [] }
    // Structured command input seen on earlier tool_call events, keyed by the
    // same id that later permission requests carry.
    const commandsByToolCallId = new Map()
    let protocolProblem = null
    let exitInfo = null
    let naturalExit = null
    let stopRequested = false
    let settledNaturally = false
    let cleanupOutcome = null
    const channel = createAcpChannel(child, {
      onError: (reason) => {
        // Recorded separately: a problem that shows up while the run is being
        // reaped must still reach the verdict, not be hidden by `settled`.
        if (protocolProblem === null) protocolProblem = reason
        stop('protocol-' + reason)
      },
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        handleSessionUpdate(params)
      },
      onRequest: async (method, params) => {
        if (method === 'session/request_permission') return answerPermission(params)
        if (method === 'session/update') {
          handleSessionUpdate(params)
          return {}
        }
        // No fs or terminal capability was announced, so a client-side write
        // can never be authorised here; refusing is the whole point.
        throw new Error('client capability disabled: ' + method)
      }
    })
    const markContent = () => {
      if (firstContentSeen) return
      firstContentSeen = true
      clearTimeout(firstResponseTimer)
      clearInterval(heartbeat)
    }
    // Assistant text arrives in chunks; a tool call or a thought ends the run of
    // chunks that belong together, so the result can be read from the last
    // uninterrupted message instead of the whole transcript.
    let messageSegments = []
    let currentSegment = ''
    const flushSegment = () => {
      if (currentSegment.trim() === '') {
        currentSegment = ''
        return
      }
      messageSegments.push(currentSegment)
      currentSegment = ''
    }
    const handleSessionUpdate = (params) => {
      if (params === null || typeof params !== 'object') return
      if (typeof params.sessionId === 'string' && sessionId !== '' && params.sessionId !== sessionId) return
      const update = params.update
      if (update === null || typeof update !== 'object') return
      const kind = update.sessionUpdate
      if (kind === 'agent_message_chunk') {
        const text = contentText(update.content)
        if (text !== '') {
          markContent()
          finalText += text
          currentSegment += text
          emit({ v: 1, t: 'text', text: text.slice(0, 4000) })
        }
        return
      }
      if (kind === 'agent_thought_chunk') {
        flushSegment()
        const text = contentText(update.content)
        if (text !== '') {
          markContent()
          if (showThinking) emit({ v: 1, t: 'thinking', text: text.slice(0, 2000) })
        }
        return
      }
      if (kind === 'tool_call') {
        flushSegment()
        markContent()
        toolCalls += 1
        const id = String(update.toolCallId ?? '')
        const command = commandOfToolCall(update)
        if (id !== '' && command !== null) commandsByToolCallId.set(id, command)
        emit({
          v: 1, t: 'tool', id: String(update.toolCallId ?? 'tool-' + toolCalls),
          name: String(update.name ?? update.title ?? 'tool'), target: toolCallTarget(update), status: 'start'
        })
        if (toolCalls > turnLimit) stop('max-turns')
        return
      }
      if (kind === 'tool_call_update') {
        flushSegment()
        markContent()
        const status = update.status
        if (status === 'completed' || status === 'failed') {
          emit({ v: 1, t: 'tool', id: String(update.toolCallId ?? ''), status: 'end', ok: status === 'completed' })
        }
        return
      }
      if (kind === 'usage_update') {
        if (typeof update.used === 'number' || typeof update.size === 'number') {
          usage = { used: update.used ?? null, size: update.size ?? null }
        }
        const cost = update.cost
        if (cost !== null && typeof cost === 'object' && typeof cost.amount === 'number') costUsd = cost.amount
      }
    }
    const noteRejection = (reason, refused) => {
      const category = classifyAntiGravityDenial(reason)
      rejections.total += 1
      rejections[category] += 1
      if (!rejections.reasons.includes(reason) && rejections.reasons.length < 5) rejections.reasons.push(reason)
      // The refused call is kept, not only its reason code: without it nobody
      // can tell a missing key name from a task book that asks for the wrong one.
      const sample = {
        reason,
        toolKind: String(refused?.toolKind ?? 'unknown'),
        inputPreview: String(refused?.inputPreview ?? '')
      }
      const duplicate = rejections.samples.some((item) => item.reason === sample.reason && item.inputPreview === sample.inputPreview)
      if (!duplicate && rejections.samples.length < 5) rejections.samples.push(sample)
    }
    const answerPermission = (params) => {
      flushSegment()
      const toolCall = params !== null && typeof params === 'object' ? params.toolCall : null
      const id = String(toolCall?.toolCallId ?? toolCall?.id ?? params?.toolCallId ?? params?.id ?? '')
      const linkedCommand = id === '' ? null : (commandsByToolCallId.get(id) ?? null)
      const request = linkedCommand !== null && commandOfToolCall(toolCall) === null
        ? { ...(toolCall ?? {}), rawInput: { command: linkedCommand } }
        : toolCall
      const decision = decideAntiGravityPermission(request, params?.options)
      const denied = decision.behavior !== 'allow'
      const refused = denied ? describeRefusedToolCall(request) : null
      emit({
        v: 1, t: 'tool', id, name: String(toolCall?.name ?? toolCall?.title ?? 'tool'),
        target: toolCallTarget(request), status: 'end', ok: !denied,
        readOnly: true, detail: decision.reason,
        ...(denied
          ? {
              denialCategory: classifyAntiGravityDenial(decision.reason),
              denialMessage: describeAntiGravityDenial(decision.reason),
              deniedInput: refused.inputPreview
            }
          : {})
      })
      if (denied) noteRejection(decision.reason, refused)
      if (decision.optionId === '') return { outcome: { outcome: 'cancelled' } }
      return { outcome: { outcome: 'selected', optionId: decision.optionId } }
    }
    const stop = (reason) => {
      if (terminationReason === null) terminationReason = reason
      if (stopping !== null) return stopping
      stopping = (async () => {
        stopRequested = true
        if (settledNaturally) {
          // The CLI ended by itself and its output closed: nothing is left to
          // stop, and no kill is attempted on a pid that is already gone.
          cleanupOutcome = { cleaned: true, reason: 'exited-and-stream-closed' }
          channel.close()
          return
        }
        // A finished turn needs no cancellation; only an interrupted one does.
        if (sessionId !== '' && reason !== 'settled') channel.notify('session/cancel', { sessionId })
        // A finished turn only needs its process reaped, so the grace period is
        // short there; a timeout or cancellation still gets the full sequence.
        const bounds = reason === 'settled' ? { graceMs: 200, waitMs: 2000 } : {}
        cleanupOutcome = await terminateTree(child, bounds)
          .catch(() => ({ cleaned: false, reason: 'terminate-error' }))
        channel.close()
      })()
      return stopping
    }
    const overallTimer = setTimeout(() => { stop('overall-timeout') }, totalMs)
    const firstResponseTimer = setTimeout(() => { if (!firstContentSeen) stop('no-first-response') }, firstMs)
    const heartbeat = setInterval(() => {
      if (!firstContentSeen) emit({ v: 1, t: 'heartbeat', phase: 'starting', elapsedMs: Date.now() - started })
    }, 5000)
    const onAbort = () => { stop('cancelled') }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('error', () => {})
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).slice(0, ANTI_GRAVITY_STDERR_LIMIT_BYTES)
      if (text.trim() !== '') emit({ v: 1, t: 'stderr', text })
    })
    const closed = new Promise((resolveClosed) => {
      child.once?.('error', (error) => resolveClosed({ kind: 'error', error }))
      child.once?.('close', (code) => resolveClosed({ kind: 'close', code }))
    })
    // The exit status is recorded whenever it arrives: before this runner asks
    // for a stop it is the CLI's own verdict, afterwards it is the result of the
    // stop itself.
    child.once?.('exit', (code, signal) => {
      exitInfo = { code, signal }
      if (!stopRequested) naturalExit = { code, signal }
    })
    /** Wait for the CLI to end on its own: exit status observed and output ended. */
    const waitForNaturalSettle = (windowMs = ACP_NATURAL_SETTLE_MS) => new Promise((resolveSettle) => {
      const deadline = Date.now() + windowMs
      const check = () => {
        if (exitInfo !== null && channel.stdoutEnded()) {
          resolveSettle(true)
          return
        }
        if (Date.now() >= deadline) {
          resolveSettle(false)
          return
        }
        setTimeout(check, 20)
      }
      check()
    })
    const modelSelectorOf = (configOptions) => (Array.isArray(configOptions) ? configOptions : [])
      .filter((option) => option !== null && typeof option === 'object' && option.type === 'select')
      .find((option) => option.category === 'model' || option.category === 'model_config' || option.id === 'model')
    const thoughtLevelSelectorOf = (configOptions) => (Array.isArray(configOptions) ? configOptions : [])
      .filter((option) => option !== null && typeof option === 'object' && option.type === 'select')
      .find((option) => option.category === 'thought_level' || option.id === 'thought_level')
    const currentValueOf = (selector) => (selector !== undefined && typeof selector.currentValue === 'string' ? selector.currentValue : '')
    /**
     * Apply the saved model and depth to the new session, in two ordered writes,
     * and only trust a session whose final `configOptions` confirm both.
     *
     * The model is always written (an equal-looking current value is not a
     * receipt), the thought level is chosen from the option list the model switch
     * returned, and the final state is re-read: a receipt that merely echoes some
     * other allowed value is not an applied setting. Everything fails before
     * `session/prompt`, so a task never runs with another model or depth than the
     * saved one. A `mode` option is never matched or written.
     */
    const applySessionConfig = async (configOptions, wanted, effortId) => {
      let current = Array.isArray(configOptions) ? configOptions : []
      if (wanted !== '' && modelSelectorOf(current) === undefined) {
        throw new Error('AntiGravity 会话没有公布模型选择项，无法使用模型“' + wanted + '”；请清空 externalAgents 里的 model 或改选 CLI 列出的模型')
      }
      const advertisedModels = selectValues(modelSelectorOf(current))
      const target = resolveAntiGravitySessionTarget({ model: wanted, effort: effortId, advertisedModels })
      if (target.ok !== true) throw new Error(target.message)
      if (target.baseModel !== '') {
        const selector = modelSelectorOf(current)
        if (selector === undefined) {
          throw new Error('AntiGravity 会话没有公布模型选择项，无法使用模型“' + wanted + '”；请清空 externalAgents 里的 model 或改选 CLI 列出的模型')
        }
        if (!advertisedModels.includes(target.baseModel)) {
          throw new Error('AntiGravity 当前会话没有模型“' + target.baseModel + '”；可用：'
            + (advertisedModels.length === 0 ? '无' : advertisedModels.join('、')))
        }
        const updatedModel = await channel.request('session/set_config_option', {
          sessionId, configId: String(selector.id), value: target.baseModel
        })
        const applied = modelSelectorOf(updatedModel?.configOptions)
        if (!Array.isArray(updatedModel?.configOptions) || currentValueOf(applied) !== target.baseModel) {
          throw new Error('AntiGravity 没有把模型切换到“' + target.baseModel + '”（会话当前为“'
            + (currentValueOf(applied) === '' ? '未知' : currentValueOf(applied)) + '”）；已停止，不发送任务')
        }
        current = updatedModel.configOptions
      }
      if (target.thoughtLevel !== '') {
        const thoughtSelector = thoughtLevelSelectorOf(current)
        if (thoughtSelector === undefined) {
          throw new Error('AntiGravity 会话没有公布 thought_level 选择项，无法使用推理档位“' + target.thoughtLevel + '”；已停止，不发送任务')
        }
        const thoughtValues = selectValues(thoughtSelector)
        if (!thoughtValues.includes(target.thoughtLevel)) {
          throw new Error('AntiGravity 不支持推理档位“' + target.thoughtLevel + '”；该会话可选：'
            + (thoughtValues.length === 0 ? '无' : thoughtValues.join('、')) + '。不会自动降档')
        }
        const updatedThought = await channel.request('session/set_config_option', {
          sessionId, configId: String(thoughtSelector.id), value: target.thoughtLevel
        })
        if (!Array.isArray(updatedThought?.configOptions)) {
          throw new Error('AntiGravity 没有确认推理档位“' + target.thoughtLevel + '”的切换（回执缺少 configOptions）；已停止，不发送任务')
        }
        current = updatedThought.configOptions
      }
      const finalModelSelector = modelSelectorOf(current)
      const finalThoughtSelector = thoughtLevelSelectorOf(current)
      const confirmedModel = currentValueOf(finalModelSelector)
      const confirmedThought = currentValueOf(finalThoughtSelector)
      if (target.baseModel !== '') {
        const modelValues = selectValues(finalModelSelector)
        if (confirmedModel !== target.baseModel || (modelValues.length > 0 && !modelValues.includes(confirmedModel))) {
          throw new Error('AntiGravity 没有把模型切换到“' + target.baseModel + '”（会话当前为“'
            + (confirmedModel === '' ? '未知' : confirmedModel) + '”）；已停止，不发送任务')
        }
      }
      if (target.thoughtLevel !== '') {
        const thoughtValues = selectValues(finalThoughtSelector)
        if (confirmedThought !== target.thoughtLevel || (thoughtValues.length > 0 && !thoughtValues.includes(confirmedThought))) {
          throw new Error('AntiGravity 没有把推理档位切换到“' + target.thoughtLevel + '”（会话当前为“'
            + (confirmedThought === '' ? '未知' : confirmedThought) + '”）；已停止，不发送任务')
        }
      }
      // The confirmed values are reported as they are; a base model and a depth
      // are never stitched back together into an invented model id.
      initModel = confirmedModel !== '' ? confirmedModel : null
      initThoughtLevel = confirmedThought !== '' ? confirmedThought : null
    }
    const protocol = (async () => {
      await channel.request('initialize', {
        protocolVersion: ANTI_GRAVITY_ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-slice-pipeline', version: '0.14.0' }
      })
      const session = await channel.request('session/new', { cwd: resolve(String(cwd)), mcpServers: [] })
      sessionId = typeof session?.sessionId === 'string' ? session.sessionId : ''
      if (sessionId === '') throw new Error('AntiGravity ACP 没有返回 sessionId')
      const configOptions = Array.isArray(session?.configOptions) ? session.configOptions : []
      await applySessionConfig(configOptions, wantedModel, effortId)
      emit({
        v: 1,
        t: 'phase',
        phase: 'starting',
        label: '启动 AntiGravity',
        cli: 'antigravity',
        model: initModel,
        ...(initThoughtLevel !== null ? { thoughtLevel: initThoughtLevel } : {}),
        cwd
      })
      // Waiting for the binary, the ACP handshake and the model/effort switch is preparation; the
      // observed run starts with the submitted prompt and ends when the turn settles.
      boundary('start')
      const response = await channel.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: buildAntiGravityPrompt(prompt, schema) }]
      })
      return response
    })()
    let response = null
    let protocolError = null
    try {
      const raced = await Promise.race([
        protocol.then((value) => ({ kind: 'response', value }), (error) => ({ kind: 'error', error })),
        closed
      ])
      if (raced.kind === 'response') response = raced.value
      else if (raced.kind === 'error') protocolError = raced.error
      // Wait for the CLI to end on its own before deciding anything, so an exit
      // status or a broken stream that arrives during wind-down is still seen.
      if (response !== null && protocolError === null) {
        settledNaturally = await waitForNaturalSettle()
      }
    } finally {
      clearTimeout(overallTimer)
      clearTimeout(firstResponseTimer)
      clearInterval(heartbeat)
      if (signal) signal.removeEventListener('abort', onAbort)
      boundary('end')
      await stop(terminationReason ?? 'settled').catch(() => {})
    }
    const cleanupNote = cleanupOutcome !== null && cleanupOutcome.cleaned === true
      ? ''
      : '；并且无法确认进程已退出（' + (cleanupOutcome?.reason ?? 'unknown') + '）'
    // Every failure from here on carries what the run saw, so the dispatch
    // directory can keep the refused calls and the last message instead of only
    // the sentence that says the run failed.
    const failRun = (message) => {
      const error = new Error(message)
      error.diagnostics = {
        rejections: rejections.samples.map((item) => ({ ...item })),
        finalMessage: finalText
      }
      return error
    }
    // A broken stream is reported as such whatever else happened around it.
    if (protocolProblem !== null) throw failRun('AntiGravity ACP 协议错误：' + protocolProblem)
    if (terminationReason !== null && terminationReason !== 'settled') {
      if (terminationReason === 'overall-timeout') throw failRun('AntiGravity 执行超时（' + totalMs + 'ms）' + cleanupNote)
      if (terminationReason === 'no-first-response') {
        throw failRun('AntiGravity 在 ' + Math.round(firstMs / 60000) + ' 分钟内没有返回首个内容响应；已中止' + cleanupNote)
      }
      if (terminationReason === 'cancelled') throw failRun('AntiGravity 执行被取消' + cleanupNote)
      if (terminationReason === 'max-turns') throw failRun('AntiGravity 工具调用超过 ' + turnLimit + ' 次，已中止' + cleanupNote)
      throw failRun('AntiGravity 执行中止：' + terminationReason + cleanupNote)
    }
    // A published result needs the receipt, the protocol stream, the exit status
    // and the cleanup to agree; none of them alone is treated as success.
    if (channel.residualFrame()) throw failRun('AntiGravity ACP 协议错误：trailing-frame')
    if (cleanupOutcome === null || cleanupOutcome.cleaned !== true) {
      throw failRun('AntiGravity 结束后无法确认进程已退出（' + (cleanupOutcome?.reason ?? 'unknown') + '）；不提交结果')
    }
    if (naturalExit !== null && naturalExit.code !== 0) {
      throw failRun('AntiGravity CLI 异常退出（exit code ' + String(naturalExit.code) + '）；不提交结果')
    }
    if (protocolError !== null) throw failRun('AntiGravity CLI 启动失败：' + String(protocolError?.message ?? protocolError))
    if (response === null) throw failRun('AntiGravity 没有返回结果（进程已退出，未收到 session/prompt 响应）')
    const stopReason = response?.stopReason
    const rejectionNote = rejections.total > 0 ? '；' + rejectionSummary(rejections) : ''
    if (stopReason !== 'end_turn') throw failRun(describeStopReason(stopReason) + rejectionNote)
    // A refusal early in the turn is not a reason to drop a result that was
    // produced later: the last uninterrupted message is read first, then the
    // whole transcript, and a valid result always wins over the refusals.
    flushSegment()
    const candidates = []
    const lastSegment = [...messageSegments].reverse().find((segment) => segment.trim() !== '')
    if (lastSegment !== undefined && lastSegment.trim() !== finalText.trim()) candidates.push(lastSegment)
    candidates.push(finalText)
    let parsed = { ok: false, reason: 'empty' }
    let invalid = null
    for (const candidate of candidates) {
      parsed = parseAntiGravityStructuredResult(candidate, validate)
      if (parsed.ok !== true) continue
      invalid = validateAntiGravityResult(validate, parsed.value)
      if (invalid === null) break
    }
    if (parsed.ok !== true) {
      if (rejections.total > 0) throw failRun(rejectionFailureMessage(rejections))
      throw failRun('AntiGravity 没有返回可解析的 JSON 结果（' + parsed.reason + '）')
    }
    if (invalid !== null) {
      throw failRun('AntiGravity 结果不符合调用方 schema：'
        + invalid.map((item) => item.path + ' ' + item.rule
          + (typeof item.detail === 'string' && item.detail !== '' ? '（' + item.detail + '）' : '')).join('；'))
    }
    const reportedUsage = (response?.usage !== null && typeof response?.usage === 'object') ? response.usage : usage
    emit({ v: 1, t: 'done', status: 'completed', detail: 'ok', structured: parsed.value, usage: reportedUsage, costUsd })
    return {
      structuredOutput: parsed.value,
      resultText: finalText,
      usage: reportedUsage ?? null,
      modelUsage: null,
      costUsd: costUsd ?? null,
      model: initModel,
      configuredModel: wantedModel !== '' ? wantedModel : null,
      thoughtLevel: initThoughtLevel,
      configuredEffort: effortId !== '' ? effortId : null,
      durationMs: Date.now() - started
    }
  }
}

/**
 * Read the redacted model catalog. The model list command only runs when an
 * executable was found, so a machine without the CLI spawns nothing.
 * @param options - `{ env, binary, run, timeoutMs }`; `run` is injectable.
 * @returns `{ status, modelsReady, options, current }` without any secret.
 */
export async function readAntiGravityModelOptions({ env = process.env, binary = null, run = execAntiGravityModelList, timeoutMs } = {}) {
  const channel = {
    status: readAntiGravitySettingsStatus(env),
    modelsReady: false,
    options: [{ value: '', label: DEFAULT_ANTI_GRAVITY_MODEL_LABEL }],
    current: { model: '' }
  }
  if (typeof binary !== 'string' || binary === '') return channel
  try {
    const models = parseAntiGravityModelList(await run({ binary, timeoutMs }))
    if (models.length === 0) return channel
    channel.modelsReady = true
    channel.options = channel.options.concat(models)
  } catch {
    // A failed list leaves `modelsReady` false; the executable still counts as
    // installed and the reason stays inside this channel.
  }
  return channel
}
