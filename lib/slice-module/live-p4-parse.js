/**
 * Trusted parsers for the real Perforce command output used by the strict P4 port.
 *
 * The strict readers in `delivery-p4.js` deliberately refuse to guess the field names of the server's
 * own answers: the caller has to hand in a trusted parser that recognizes the actual output of the
 * installed P4 client. This module is that parser for the real command line forms:
 *
 * - `p4 -ztag info`: the server's own user/client/root/address/unicode/case/charset answer. The real
 *   `-ztag` keys are `userName`, `clientName`, `clientRoot`, `serverAddress`, `unicode`, `clientCase`
 *   and (on servers that echo it) `clientCharset` / `charset` / `clientEncodings`. A legacy `user`,
 *   `client` or `server` key is accepted only when it does not conflict with the canonical key.
 *   Non-ztag lines are refused instead of skipped, so an unexpected banner or warning is not read as
 *   an identity.
 * - `p4 -ztag opened`: one record per open file with `depotFile`, `clientFile`, `action`, `change`,
 *   `user` and `client`. The canonical "nothing is open" answer (`File(s) not opened on this
 *   client.`) and a genuinely empty answer are recognized; any other non-ztag line is refused.
 * - `p4 print -q <file>#have`: only the server's own "no such file(s)" error for a non-zero exit with
 *   empty stdout is recognized as "there is no #have"; every other failure stays unknown.
 *
 * The charset is the one identity field the server may not echo in `info`. The command that produced
 * the answer was started with an explicit `-C <charset>` anchor (proved by `settingsProblem`), so the
 * anchored value is used only when the server answer carries no charset at all; when the server does
 * carry one, it has to normalize to the same charset or the raw server value is returned so the strict
 * reader refuses the mismatch. Nothing here creates, edits, moves or submits a changelist.
 *
 * @module dsh-slice-pipeline/slice-module/live-p4-parse
 */

import { parseZtag } from './p4.js'

/** The canonical answer `p4 opened` prints when the client has nothing open. */
const EMPTY_OPENED = /^File\(s\) not opened on this client\.?$/i
/** The server's own "there is no such file/revision" error for `print ...#have`. */
const NO_HAVE = /^(?:p4[^:\n]*:\s*)?(?:\/\/\S+\s+-\s+)?no such file\(s\)\.?$/i
/** A line of `-ztag` output. */
const ZTAG_LINE = /^\.\.\. /

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

/**
 * Normalize a charset spelling for comparison only: case-insensitive and without separators.
 * @param value - charset text
 * @returns the normalized token, or '' when empty
 */
export function normalizeCharset(value) {
  return textOf(value).toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Lines of one command's stdout, with a trailing `\r` removed. */
function outputLines(stdout) {
  return String(stdout ?? '').split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/** Reject any non-empty stdout line that is not a `... key value` record. */
function assertOnlyZtag(stdout, label) {
  for (const line of outputLines(stdout)) {
    if (line.trim() === '') continue
    if (!ZTAG_LINE.test(line)) {
      throw new Error(`${label} 输出含不是 -ztag 记录的行：${line.slice(0, 120)}`)
    }
  }
}

/** One value by canonical key and optional legacy aliases; conflicting values are refused. */
function fieldOf(record, keys, label) {
  const found = []
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue
    const value = textOf(record[key])
    if (value !== '') found.push({ key, value })
  }
  if (found.length === 0) return ''
  const first = found[0]
  for (const other of found.slice(1)) {
    if (other.value !== first.value) {
      throw new Error(`${label} 同时给出 ${first.key}=${first.value} 与 ${other.key}=${other.value}：身份字段冲突`)
    }
  }
  return first.value
}

/** The case rule the server reported: `0` = sensitive, `1` = insensitive, or the word itself. */
function caseRuleOf(raw) {
  const value = textOf(raw).toLowerCase()
  if (value === '0' || value === 'sensitive') return 'sensitive'
  if (value === '1' || value === 'insensitive') return 'insensitive'
  return value
}

/**
 * Parse the real `p4 -ztag info` answer into the identity fields the strict reader needs.
 *
 * `charset` is returned empty when the server did not report one; a caller that knows the anchored
 * `-C` value fills it only in that case (see `createRealP4Parsers`). A missing user/client/server/root/
 * unicode/case answer is an error, never an empty string that a later step could treat as a match.
 * @param answer - `{ stdout, stderr }` of `p4 -ztag info`
 * @returns `{ server, user, client, clientRoot, unicode, charset, caseRule }`
 */
export function parseRealP4Identity({ stdout = '', stderr = '' } = {}) {
  assertOnlyZtag(stdout, 'p4 info')
  const records = parseZtag(stdout)
  if (records.length !== 1) {
    throw new Error(`p4 info 的 -ztag 记录不是恰好一条（读到 ${records.length} 条）：不能确定这次命令的身份`)
  }
  const record = records[0]
  const server = fieldOf(record, ['serverAddress', 'server'], 'p4 info')
  const user = fieldOf(record, ['userName', 'user'], 'p4 info')
  const client = fieldOf(record, ['clientName', 'client'], 'p4 info')
  const clientRoot = fieldOf(record, ['clientRoot'], 'p4 info')
  const unicode = fieldOf(record, ['unicode'], 'p4 info')
  const caseRule = caseRuleOf(fieldOf(record, ['clientCase'], 'p4 info'))
  const charset = fieldOf(record, ['clientCharset', 'charset', 'clientEncodings'], 'p4 info')
  const missing = []
  if (server === '') missing.push('serverAddress')
  if (user === '') missing.push('userName')
  if (client === '') missing.push('clientName')
  if (clientRoot === '') missing.push('clientRoot')
  if (unicode === '') missing.push('unicode')
  if (caseRule === '') missing.push('clientCase')
  if (missing.length > 0) {
    throw new Error(`p4 info 没有给出 ${missing.join('、')}：输出不完整，不能当成有效身份`)
  }
  return { server, user, client, clientRoot, unicode, charset, caseRule }
}

/**
 * Parse the real `p4 -ztag opened` answer into owner records.
 *
 * The canonical empty answer and an empty stdout both produce `[]`; `recognizeRealEmptyOpened` still
 * has to confirm the empty table explicitly. Records keep the original `depotFile`, `clientFile`,
 * `change`, `user` and `client` strings; a missing owner field stays missing so the strict reader can
 * refuse it instead of guessing.
 * @param answer - `{ stdout, stderr }` of `p4 -ztag opened`
 * @returns `[{ depotFile, clientFile, change, user, client }]`
 */
export function parseRealP4OpenedOwners({ stdout = '', stderr = '' } = {}) {
  const text = String(stdout ?? '').trim()
  if (text === '' || EMPTY_OPENED.test(text)) return []
  assertOnlyZtag(stdout, 'p4 opened')
  return parseZtag(stdout).map((record) => ({
    depotFile: textOf(record.depotFile),
    clientFile: textOf(record.clientFile),
    change: textOf(record.change),
    user: textOf(record.user),
    client: textOf(record.client)
  }))
}

/**
 * Whether the answer really is the server's own "nothing is open on this client" statement.
 * @param answer - `{ stdout, stderr }` of `p4 -ztag opened`
 * @returns true only for the canonical message or a truly empty answer with empty stderr
 */
export function recognizeRealEmptyOpened({ stdout = '', stderr = '' } = {}) {
  if (String(stderr ?? '').trim() !== '') return false
  const text = String(stdout ?? '').trim()
  return text === '' || EMPTY_OPENED.test(text)
}

/**
 * Whether a failed `p4 print -q <file>#have` is the server's own "there is no such revision" answer.
 * @param answer - `{ code, stdout, stderr }` of the command
 * @returns true only for the recognized error shape; any other failure stays unknown
 */
export function recognizeRealNoHave({ code = null, stdout = '', stderr = '' } = {}) {
  if (code === 0 || !Number.isInteger(code)) return false
  if (String(stdout ?? '').trim() !== '') return false
  const text = String(stderr ?? '').trim()
  if (text === '' || text.includes('\n')) return false
  return NO_HAVE.test(text)
}

/**
 * Build the trusted parser callbacks for one workspace identity.
 *
 * `charset` is the workspace's declared `-C` anchor; it fills the identity only when the server's own
 * `info` answer carries no charset. When the server does report one that normalizes differently, the
 * raw server value is returned so the strict reader refuses the mismatch.
 * @param options - `{ charset }`
 * @returns `{ identity, openedOwners, emptyOpened, noHave }`
 */
export function createRealP4Parsers({ charset = '' } = {}) {
  const anchor = textOf(charset)
  return {
    identity(answer) {
      const parsed = parseRealP4Identity(answer)
      if (anchor !== '') {
        if (parsed.charset === '') parsed.charset = anchor
        else if (normalizeCharset(parsed.charset) === normalizeCharset(anchor)) parsed.charset = anchor
      }
      return parsed
    },
    openedOwners(answer) {
      try {
        return parseRealP4OpenedOwners(answer)
      } catch (error) {
        throw new Error(`受信的 opened 解析失败：${reasonOf(error)}`)
      }
    },
    emptyOpened: recognizeRealEmptyOpened,
    noHave: recognizeRealNoHave
  }
}
