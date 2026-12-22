/**
 * Strict P4 attribution for the isolated delivery exercise.
 *
 * The older readers answer two separate questions: which files are open, and what the status of one
 * changelist is. This module answers the question the delivery protocol asks before anything is
 * published or reverted: does every real byte difference of the private snapshot belong to exactly
 * one depot file, one original client path, one workspace-relative real path, one action and one
 * explicitly numbered pending changelist that this workspace's own client and user own.
 *
 * Everything here fails closed:
 * - the command has to be an explicitly injected absolute binary that carries every identity anchor
 *   on its own command line; a settings object that would fall back to `p4` on `PATH` is refused;
 * - the identity is proven by the server's own answers - `info` for the client, the unicode mode and
 *   the root, and the new-changelist form of `change -o` for the effective client and user - never by
 *   the changelist alone, which says whose changelist it is but not who is asking;
 * - an empty opened table and a missing `#have` are only accepted when the caller hands in a trusted
 *   verifier that recognizes the server's own answer; without one they stay unproven;
 * - a mapping that is not unique, a changelist whose owner cannot be read and a path that carries
 *   argument syntax end the read with a problem instead of an answer.
 *
 * Only commands the existing whitelist already allows are used (`-ztag info`, `-ztag opened`,
 * `client -o <client>`, `change -o`, `print -q <path>#have` and `revert -k -c <n> <file>`), and
 * nothing in this file writes to a server except the one `revert -k -c` command the caller asks for.
 */

import { createHash } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { toSlash } from './fs-utils.js'
import {
  decodeClientPath, parseZtag, p4OpenedRecords, p4Settings, readChangeRecord, readP4ClientSpec,
  readP4HaveBytes, runP4
} from './p4.js'

/** Identity anchors a strict read needs; an old workspace record without them is refused. */
const ANCHOR_KEYS = ['client', 'port', 'user', 'charset']

/** The global argument each anchor has to travel as. */
const ANCHOR_FLAGS = { client: '-c', port: '-p', user: '-u', charset: '-C' }

/** Characters a P4 file argument reads as something other than exactly one plain file. */
const AMBIGUOUS_PATH = /[#@%*]/
/** A separator the server never writes inside a client path. */
const BACKSLASH = /\\/
/** The percent escapes P4 writes inside `clientFile`; any other escape is not something this version can read. */
const KNOWN_ESCAPE = /%(?:40|23|25|2A)/g
/** The P4 actions a real difference of one snapshot status may carry. */
const ALLOWED_ACTIONS = {
  A: ['add', 'move/add', 'branch'],
  D: ['delete', 'move/delete'],
  M: ['edit', 'branch', 'integrate']
}
/** The two case rules a client may declare. */
const CASE_RULES = ['sensitive', 'insensitive']
/** The identity fields two reads have to agree on, including the View mapping digest. */
const IDENTITY_FIELDS = ['server', 'user', 'client', 'clientRoot', 'unicode', 'charset', 'caseRule', 'mappingDigest']
/** Environment keys that would let something other than the explicit anchors decide the identity. */
const IDENTITY_ENV_KEYS = ['P4CLIENT', 'P4USER', 'P4PORT', 'P4CHARSET', 'P4CONFIG', 'P4TRUST', 'P4TICKETS']
/** Characters a client View rule of this strict reader cannot represent unambiguously. */
const VIEW_SPECIAL = /[*?%@#"'\u0000-\u001f\\]/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

/** The identity anchors one workspace record declares. */
function anchorsOf(workspace) {
  const p4 = isPlainObject(workspace?.p4) ? workspace.p4 : {}
  const anchors = {}
  for (const key of ANCHOR_KEYS) anchors[key] = textOf(p4[key])
  return anchors
}

/** Comparison key of a path: separators normalized, case folded only where the file system folds it. */
function pathKey(value) {
  const text = toSlash(String(value ?? '')).replace(/\/+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** Whether `full` is the root itself or sits below it, by the real path semantics of this machine. */
function insideRoot(full, root) {
  const base = pathKey(root)
  const value = pathKey(full)
  if (base === '' || value === '') return false
  return value === base || value.startsWith(`${base}/`)
}

/** A settings copy carrying the trusted per-command timeout when the caller did not set one. */
function budgetSettings(settings, trusted) {
  if (!isPlainObject(settings)) return settings
  if (Number.isFinite(settings.timeoutMs) && settings.timeoutMs > 0) return settings
  const budget = trusted?.timeoutMs
  if (Number.isFinite(budget) && budget > 0) return { ...settings, timeoutMs: Math.floor(budget) }
  return settings
}

/**
 * Bind one trusted P4 port to the workspace/module facts of this call.
 *
 * A plain trusted object (the isolated exercise and the existing tests) has no `bindWorkspace`, so
 * this is the identity function and every old path keeps its exact behaviour. A live product port
 * binds the workspace (and, when known, the module and its directory) so the independent approval
 * check and the charset anchor of this very call travel with it.
 * @param trusted - trusted context handed in by the caller
 * @param facts - `{ workspace, workspaceName, module, moduleDir }`
 * @returns the bound trusted object, the original one, or null when binding failed
 */
function boundTrustedOf(trusted, facts = {}) {
  if (!isPlainObject(trusted) || typeof trusted.bindWorkspace !== 'function') return trusted
  try {
    const bound = trusted.bindWorkspace(facts)
    return isPlainObject(bound) ? bound : null
  } catch {
    return null
  }
}

/**
 * Ask a trusted port's independent approval gate before a P4 command.
 *
 * Only a port that actually carries an `authorize` function (the live user-approved product port) is
 * asked; every existing isolated/simulated port has none and is unaffected. A refusal or a throw is a
 * refusal: the caller stops before sending the command.
 * @param trusted - trusted context of this call
 * @param request - `{ operation, commands, workspace, workspaceName, module, moduleDir, ... }`
 * @returns null when the command may be sent, or a Chinese refusal sentence
 */
async function authorizeTrustedOf(trusted, request) {
  if (!isPlainObject(trusted) || typeof trusted.authorize !== 'function') return null
  let answer
  try {
    answer = await trusted.authorize(request)
  } catch (error) {
    return `P4 授权复核失败：${reasonOf(error)}`
  }
  if (answer?.ok === true) return null
  return `P4 授权复核未通过：${textOf(answer?.problem) || textOf(answer?.reason) || '没有有效批准'}`
}

/** The identity fields comparison used by resumption, submitted proof and revert re-reads. */
function identityProblemsOf(left, right, leftName = '上一次', rightName = '这一次') {
  if (!isPlainObject(left) || !isPlainObject(right)) {
    return [`${leftName}或${rightName}没有核实到这次命令的身份`]
  }
  const problems = []
  for (const field of IDENTITY_FIELDS) {
    if (textOf(left[field]) !== textOf(right[field])) {
      problems.push(`身份的 ${field} 从 ${textOf(left[field]) || '没写'} 变成了 ${textOf(right[field]) || '没写'}`)
    }
  }
  if (textOf(left.mappingDigest) === '' || textOf(right.mappingDigest) === '') {
    problems.push(`${leftName}或${rightName}没有核实到客户端 View 映射规则（mappingDigest 缺失）`)
  }
  return problems
}

/** The mapping rules an identity carries, or an empty list. */
function mappingRulesOf(identity) {
  return Array.isArray(identity?.mapping?.rules) ? identity.mapping.rules : []
}

/** Deterministic digest binding the ordered View mapping rules to an attribution record. */
function mappingDigestOf(rules) {
  const canonical = rules.map((rule) => ({ depot: rule.depot, client: rule.client, kind: rule.kind }))
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/** Whether a client-relative path segment list is a plain, non-empty relative path. */
function relativeSegmentsOk(tail) {
  if (tail === '') return true
  if (tail.startsWith('/') || tail.endsWith('/')) return false
  return tail.split('/').every((part) => part !== '' && part !== '.' && part !== '..'
    && !part.includes('...') && !VIEW_SPECIAL.test(part))
}

/** Split one View line into its two path tokens, honouring the double quotes P4 uses for spaces. */
function splitViewTokens(line) {
  const tokens = []
  let current = ''
  let quoted = false
  let touched = false
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted
      touched = true
      continue
    }
    if (!quoted && (ch === ' ' || ch === '\t')) {
      if (current !== '' || touched) {
        tokens.push(current)
        current = ''
        touched = false
      }
      continue
    }
    current += ch
  }
  if (quoted) return null
  if (current !== '' || touched) tokens.push(current)
  return tokens
}

/**
 * Parse the View of one client form into at most one unambiguous mapping per real path.
 *
 * Only direct recursive (`//depot/... //client/...`) and exact file (`//depot/a //client/a`)
 * mappings are accepted. Exclusions, overlays, variables and any wildcard other than a trailing
 * `...` are refused instead of being guessed at; a client path whose real location leaves the
 * workspace root, and any two rules whose depot or client side overlaps, are refused as well.
 * @param view - `View` lines of `p4 client -o <client>`
 * @param options - `{ client, clientRoot, root, caseRule }`
 * @returns `{ rules, problems }`
 */
function parseClientView(view, { client, clientRoot, root, caseRule }) {
  const lines = Array.isArray(view) ? view.map((line) => String(line ?? '').trim()).filter((line) => line !== '') : []
  if (lines.length === 0) return { rules: [], problems: ['客户端 View 是空的：没有可核对的映射规则'] }
  const rules = []
  const problems = []
  const clientHead = `//${client}`
  for (const line of lines) {
    if (/^[-+&$]/.test(line)) {
      problems.push(`View 规则 ${line} 是排除、叠加或变量映射：本版只认唯一直接映射`)
      continue
    }
    const tokens = splitViewTokens(line)
    if (tokens === null || tokens.length !== 2) {
      problems.push(`View 规则 ${line} 不是明确的两条路径（depot 与 client），不能当成唯一映射`)
      continue
    }
    const [depotSpec, clientSpec] = tokens
    if (!depotSpec.startsWith('//') || !clientSpec.startsWith('//')) {
      problems.push(`View 规则 ${line} 的两侧都必须是 // 开头的 P4 路径`)
      continue
    }
    if (VIEW_SPECIAL.test(depotSpec) || VIEW_SPECIAL.test(clientSpec)) {
      problems.push(`View 规则 ${line} 含本版不识别的通配、转义或控制字符`)
      continue
    }
    const depotRecursive = depotSpec.endsWith('/...')
    const clientRecursive = clientSpec.endsWith('/...')
    if ((depotSpec.includes('...') && !depotRecursive) || (clientSpec.includes('...') && !clientRecursive)) {
      problems.push(`View 规则 ${line} 的 ... 不在路径末尾：不认部分通配映射`)
      continue
    }
    if (depotRecursive !== clientRecursive) {
      problems.push(`View 规则 ${line} 两侧的递归 ... 不对应：本版不认一边递归的映射`)
      continue
    }
    const depotBase = depotRecursive ? depotSpec.slice(0, -4) : depotSpec
    const clientFull = clientRecursive ? clientSpec.slice(0, -4) : clientSpec
    if (depotBase === '//' || !relativeSegmentsOk(depotBase.slice(2))) {
      problems.push(`View 规则 ${line} 的 depot 侧不是明确的文件或目录路径`)
      continue
    }
    const head = caseRule === 'insensitive' ? clientFull.toLowerCase() : clientFull
    const want = caseRule === 'insensitive' ? clientHead.toLowerCase() : clientHead
    let clientTail = null
    if (head === want) clientTail = ''
    else if (head.startsWith(`${want}/`)) clientTail = clientFull.slice(clientHead.length + 1)
    if (clientTail === null) {
      problems.push(`View 规则 ${line} 的客户端侧不是 //${client}/ 下：不能证明是本工作区 client 的映射`)
      continue
    }
    if (!relativeSegmentsOk(clientTail) || (!clientRecursive && clientTail === '')) {
      problems.push(`View 规则 ${line} 的客户端侧不是明确的文件或目录路径`)
      continue
    }
    const localBase = clientTail === '' ? clientRoot : `${String(clientRoot).replace(/\/+$/, '')}/${clientTail}`
    if (!insideRoot(localBase, root)) {
      problems.push(`View 规则 ${line} 映到工作区根 ${root} 之外（${localBase}）：根外映射不认`)
      continue
    }
    rules.push({ depot: depotBase, client: clientTail, kind: clientRecursive ? 'recursive' : 'exact' })
  }
  const overlaps = (a, b, fold) => {
    const x = fold ? a.toLowerCase() : a
    const y = fold ? b.toLowerCase() : b
    if (x === '' || y === '') return true
    return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)
  }
  for (let left = 0; left < rules.length; left += 1) {
    for (let right = left + 1; right < rules.length; right += 1) {
      const a = rules[left]
      const b = rules[right]
      if (overlaps(a.client, b.client, caseRule === 'insensitive') || overlaps(a.depot, b.depot, false)) {
        problems.push(`View 规则 ${a.depot} → ${a.client === '' ? '.' : a.client} 与 `
          + `${b.depot} → ${b.client === '' ? '.' : b.client} 重复或重叠：映射不唯一`)
      }
    }
  }
  if (rules.length === 0 && problems.length === 0) problems.push('客户端 View 里没有可用的映射规则')
  return { rules, problems }
}

/** Whether one recursive/exact rule covers a client-root-relative path. */
function ruleMatchesClientRel(rule, rel, caseRule) {
  const fold = (value) => (caseRule === 'insensitive' ? value.toLowerCase() : value)
  const value = fold(rel)
  const base = fold(rule.client)
  if (rule.kind === 'exact') return value === base
  if (base === '') return true
  return value === base || value.startsWith(`${base}/`)
}

/** The depot path a rule maps a covered client-relative path to, or null when it does not cover it. */
function depotForClientRel(rule, rel) {
  if (rule.kind === 'exact') return rel === rule.client ? rule.depot : null
  if (rule.client === '') return rel === '' ? rule.depot : `${rule.depot}/${rel}`
  if (rel === rule.client) return rule.depot
  return `${rule.depot}/${rel.slice(rule.client.length + 1)}`
}

/** Whether a recursive/exact rule covers one depot path. */
function ruleMatchesDepot(rule, depot) {
  if (rule.kind === 'exact') return depot === rule.depot
  return depot === rule.depot || depot.startsWith(`${rule.depot}/`)
}

/** The client-relative path a covered depot path maps to, or null. */
function clientRelForDepot(rule, depot) {
  if (rule.kind === 'exact') return depot === rule.depot ? rule.client : null
  if (depot === rule.depot) return rule.client
  return rule.client === '' ? depot.slice(rule.depot.length + 1) : `${rule.client}/${depot.slice(rule.depot.length + 1)}`
}

/** Real, non-linked workspace root and client root, with the root inside the client root. */
async function rootRealProblems(root, clientRoot) {
  if (root === '') return ['工作区记录里没有 root']
  let info
  try {
    info = await lstat(root)
  } catch (error) {
    return [`工作区根 ${root} 读不出来（${reasonOf(error)}）`]
  }
  if (info.isSymbolicLink()) return [`工作区根 ${root} 是链接：严格读取只认真实目录，不认链接路径`]
  if (!info.isDirectory()) return [`工作区根 ${root} 不是目录`]
  let realRoot
  try {
    realRoot = await realpath(root)
  } catch (error) {
    return [`工作区根 ${root} 的真实路径读不出来（${reasonOf(error)}）`]
  }
  let clientInfo
  try {
    clientInfo = await lstat(clientRoot)
  } catch (error) {
    return [`client 根 ${clientRoot} 读不出来（${reasonOf(error)}）`]
  }
  if (clientInfo.isSymbolicLink()) return [`client 根 ${clientRoot} 是链接：严格读取只认真实目录`]
  if (!clientInfo.isDirectory()) return [`client 根 ${clientRoot} 不是目录`]
  let realClient
  try {
    realClient = await realpath(clientRoot)
  } catch (error) {
    return [`client 根 ${clientRoot} 的真实路径读不出来（${reasonOf(error)}）`]
  }
  if (!insideRoot(realRoot, realClient)) {
    return [`工作区根的真实路径 ${toSlash(realRoot)} 不在 client 根 ${toSlash(realClient)} 里`]
  }
  return []
}

/**
 * Why a path may not be handed to `print` or `revert` as it is, or null when it may.
 *
 * `#` and `@` are revision syntax, `*` and `...` are wildcards, `%` is the client-path escape and a
 * leading `//` is depot or client syntax. A path that carries any of them cannot be proven to name
 * exactly one file, so it is refused instead of escaped.
 * @param rel - workspace-relative path
 * @returns a Chinese sentence, or null
 */
export function ambiguousPathProblem(rel) {
  const text = toSlash(String(rel ?? ''))
  if (text === '') return '路径是空的'
  if (text.startsWith('//')) return `路径 ${text} 以 // 开头，是 depot 或 client 语法，不是本地文件`
  if (text.includes('...')) return `路径 ${text} 含 ...，会被 P4 读成范围`
  if (AMBIGUOUS_PATH.test(text)) {
    return `路径 ${text} 含 # @ % * 之一，P4 会把它读成版本、通配或转义，不能原样当成一个文件名`
  }
  return null
}

/**
 * Why the command settings may not be used for a strict read, or null when they may.
 *
 * A strict read never falls back to `p4` on `PATH`: the binary has to be an absolute path the caller
 * injected, and every identity anchor has to travel on the command line exactly once, with the value
 * the workspace record declares. A trusted binary pin, when the host supplies one, has to name that
 * very binary, and environment keys that could restate the identity are refused. `realP4Enabled`
 * is never allowed to turn this reader into a real-P4 switch.
 * @param settings - value from `p4Settings`
 * @param anchors - optional declared anchors from the workspace record
 * @param trusted - optional trusted context (`binary` pin)
 * @returns a Chinese sentence, or null
 */
export function settingsProblem(settings, anchors = null, trusted = null) {
  if (!isPlainObject(settings)) return '没有给出 p4 命令设置'
  const bin = textOf(settings.bin)
  if (bin === '' || !isAbsolute(bin)) {
    return `p4 命令不是明确注入的绝对路径（${bin === '' ? '没写' : bin}）：严格读取不回退到 PATH 上的 p4`
  }
  const globals = Array.isArray(settings.globalArgs) ? settings.globalArgs : []
  const seen = {}
  for (let index = 0; index < globals.length; index += 1) {
    const flag = globals[index]
    const key = ANCHOR_KEYS.find((name) => ANCHOR_FLAGS[name] === flag)
    if (key === undefined) {
      return `p4 全局参数里有不认识的 ${String(flag)}：严格读取只接受四个显式身份锚点`
    }
    const value = globals[index + 1]
    if (typeof value !== 'string' || value.trim() === '') {
      return `p4 全局参数 ${flag} 后没有明确的值：严格读取不能确定这次命令用的是哪个身份`
    }
    if (seen[key] !== undefined) return `p4 全局参数 ${flag} 重复出现：身份锚点必须唯一`
    seen[key] = value
    index += 1
  }
  for (const key of ANCHOR_KEYS) {
    if (seen[key] === undefined) {
      return `p4 命令没有带显式的 ${ANCHOR_FLAGS[key]}（${key}）：严格读取不能确定这次命令用的是哪个身份`
    }
    if (anchors !== null && textOf(anchors?.[key]) !== '' && seen[key] !== textOf(anchors[key])) {
      return `p4 全局参数 ${ANCHOR_FLAGS[key]} 给的是 ${seen[key]}，不是工作区记录里声明的 ${textOf(anchors[key])}`
    }
  }
  if (isPlainObject(settings.env)) {
    for (const key of IDENTITY_ENV_KEYS) {
      if (Object.hasOwn(settings.env, key)) {
        return `p4 命令环境里另设了 ${key}：严格读取不让环境再覆盖身份，身份只认显式的四个锚点`
      }
    }
  }
  if (isPlainObject(trusted)) {
    if (trusted.realP4Enabled === true) {
      return '受信端口声明已启用真实 P4（realP4Enabled=true）：本版没有真实 P4 授权，拒绝走严格读取'
    }
    const pin = textOf(trusted.binary)
    if (pin !== '') {
      if (!isAbsolute(pin)) return `受信 p4 客户端路径不是绝对路径（${pin}）`
      if (pathKey(pin) !== pathKey(bin)) {
        return `p4 命令 ${bin} 不是受信指定的绝对客户端 ${pin}`
      }
    }
  }
  return null
}

/**
 * Why the P4 action of an opened record does not fit the status the two verified trees give the file.
 *
 * An action this version cannot name is refused instead of being read as "probably fine": an unknown
 * action says nothing about what the server really did to the file.
 * @param status - status the two verified trees give the file
 * @param action - action the opened record carries
 * @returns a Chinese sentence, or null
 */
function actionProblemOf(status, action) {
  const allowed = ALLOWED_ACTIONS[status]
  if (allowed === undefined) {
    return `实际改动是 ${status === '' ? '未知' : status}，这一版只认 A / M / D 三种`
  }
  const text = String(action ?? '').toLowerCase()
  if (!allowed.includes(text)) {
    return `P4 操作是 ${String(action ?? '') === '' ? '没写' : action}，和实际改动（${status}）对不上`
  }
  return null
}

/**
 * The workspace-relative path of `full` below `root`, or null when it does not sit below it.
 * @param full - absolute path
 * @param root - workspace root
 * @returns the relative path with forward slashes, or null
 */
function relativeInside(full, root) {
  const fullText = toSlash(String(full ?? '')).replace(/\/+$/, '')
  const rootText = toSlash(String(root ?? '')).replace(/\/+$/, '')
  if (fullText === '' || rootText === '') return null
  if (fullText === rootText) return ''
  const prefix = `${rootText}/`
  if (fullText.startsWith(prefix)) return fullText.slice(prefix.length)
  if (process.platform === 'win32' && fullText.toLowerCase().startsWith(prefix.toLowerCase())) {
    return fullText.slice(prefix.length)
  }
  return null
}

/**
 * Read the identity of one workspace strictly.
 *
 * Four independent answers have to agree: the record has to name its anchors explicitly, the command
 * has to be an injected absolute binary that carries them, the server has to answer with this client,
 * this user, the unicode mode, a real workspace root that really covers the declared root, this
 * charset and case rule, and the client form has to map every real path inside that root uniquely.
 * `stages` carries the problems per `binary` / `identity` / `mapping` so a qualification can report
 * exactly which question failed; `identity` is null unless all stages pass.
 * @param options - `{ workspace, settings, trusted, module?, workspaceName?, moduleDir? }`
 * @returns `{ ok, problems, anchors, identity, stages }`
 */
export async function readP4Identity({
  workspace, settings: rawSettings, trusted = {}, module = null, workspaceName = '', moduleDir = '',
  agent = null, rootId = '', allowAsk = false
}) {
  const settings = budgetSettings(rawSettings, trusted)
  const anchors = anchorsOf(workspace)
  const stages = { binary: [], identity: [], mapping: [] }
  const bound = boundTrustedOf(trusted, {
    workspace, workspaceName, module, moduleDir, agent, rootId, allowEnsure: allowAsk === true
  })
  if (bound === null) {
    stages.identity.push('P4 受信端口不能绑定到这次工作区：不能核对授权与身份，拒绝读取')
    return { ok: false, problems: [...stages.identity], anchors, identity: null, stages }
  }
  trusted = bound
  for (const key of ANCHOR_KEYS) {
    if (anchors[key] === '') {
      stages.identity.push(`工作区记录里没有显式的 p4.${key}：严格读取不能确定这次命令用的是哪个身份`)
    }
  }
  const root = textOf(workspace?.root)
  if (root === '') stages.identity.push('工作区记录里没有 root')
  const settingsProblemText = settingsProblem(settings, anchors, trusted)
  if (settingsProblemText !== null) stages.binary.push(settingsProblemText)
  if (stages.binary.length === 0) {
    try {
      const info = await stat(textOf(settings.bin))
      if (!info.isFile()) stages.binary.push(`p4 命令 ${textOf(settings.bin)} 不是普通文件`)
    } catch (error) {
      stages.binary.push(`p4 命令 ${textOf(settings.bin)} 读不出来（${reasonOf(error)}）`)
    }
  }
  // The trusted parser is part of what makes this read strict, so it is asked for before the first
  // command: a call that cannot name the identity of the answer may not send a single command.
  // "Some field happens to equal the declared address" proves nothing about which server answered.
  if (typeof trusted?.identity !== 'function') {
    stages.identity.push('没有受信的身份解析器：p4 info 里服务端、用户、字符集和大小写规则的字段名这一版不能自己猜，严格读取拒绝')
  }
  const fail = () => {
    const problems = [...stages.binary, ...stages.identity, ...stages.mapping]
    return { ok: false, problems, anchors, identity: null, stages }
  }
  if (stages.binary.length > 0 || stages.identity.length > 0) return fail()
  const authProblem = await authorizeTrustedOf(trusted, {
    operation: 'read', commands: ['info', 'change -o', 'client -o'],
    workspace, workspaceName, module, moduleDir, anchors
  })
  if (authProblem !== null) {
    stages.binary.push(authProblem)
    return fail()
  }

  let answer
  try {
    answer = await runP4(settings, ['-ztag', 'info'])
  } catch (error) {
    stages.identity.push(`读 p4 info 失败：${reasonOf(error)}`)
    return fail()
  }
  if (String(answer.stderr ?? '').trim() !== '') {
    stages.identity.push('p4 info 成功退出时还写了标准错误：不能把这份身份当成有效结果')
    return fail()
  }
  let named = null
  try {
    named = trusted.identity({ stdout: String(answer.stdout ?? ''), stderr: String(answer.stderr ?? '') })
  } catch (error) {
    stages.identity.push(`受信的身份解析器失败：${reasonOf(error)}`)
    return fail()
  }
  if (!isPlainObject(named)) {
    stages.identity.push('受信的身份解析器没有给出身份：严格读取拒绝')
    return fail()
  }
  const identity = {
    server: textOf(named.server),
    user: textOf(named.user),
    client: textOf(named.client),
    clientRoot: toSlash(textOf(named.clientRoot)),
    unicode: textOf(named.unicode),
    charset: textOf(named.charset),
    caseRule: textOf(named.caseRule).toLowerCase(),
    mapping: null,
    mappingDigest: ''
  }
  if (identity.server === '') stages.identity.push('受信的身份解析器没有认出服务端地址：不能证明这就是声明的那个服务器')
  if (identity.user === '') stages.identity.push('受信的身份解析器没有认出用户：不能证明这次命令用的是谁的身份')
  if (identity.client === '') stages.identity.push('受信的身份解析器没有认出 client：不能证明这次命令用的是哪个工作区')
  if (identity.clientRoot === '') stages.identity.push('受信的身份解析器没有认出 client 根：不能证明真实根覆盖工作区')
  if (identity.unicode === '') stages.identity.push('受信的身份解析器没有认出 unicode 模式')
  if (identity.charset === '') stages.identity.push('受信的身份解析器没有认出字符集：字符规则未知')
  if (identity.caseRule === '') stages.identity.push('受信的身份解析器没有认出大小写规则：大小写规则未知')
  if (identity.server !== '' && identity.server !== anchors.port) {
    stages.identity.push(`这次命令连的服务端是 ${identity.server}，不是工作区记录里声明的 ${anchors.port}`)
  }
  if (identity.user !== '' && identity.user !== anchors.user) {
    stages.identity.push(`这次命令的用户是 ${identity.user}，不是工作区记录里的 ${anchors.user}`)
  }
  if (identity.client !== '' && identity.client !== anchors.client) {
    stages.identity.push(`这次命令的 client 是 ${identity.client}，不是工作区记录里的 ${anchors.client}`)
  }
  if (identity.unicode !== '' && identity.unicode.toLowerCase() !== 'enabled') {
    stages.identity.push(`这次命令的 unicode 是 ${identity.unicode}，不是 enabled`)
  }
  if (identity.charset !== '' && identity.charset !== anchors.charset) {
    stages.identity.push(`这次命令的字符集是 ${identity.charset}，不是工作区记录里声明的 ${anchors.charset}`)
  }
  if (identity.caseRule !== '' && !CASE_RULES.includes(identity.caseRule)) {
    stages.identity.push(`这次命令的大小写规则是 ${identity.caseRule}，不是 sensitive 或 insensitive`)
  }
  if (identity.clientRoot !== '' && !insideRoot(root, identity.clientRoot)) {
    stages.identity.push(`工作区根 ${root} 不在这次命令的 client 根 ${identity.clientRoot} 里`)
  }
  if (stages.identity.length > 0) return fail()

  // The real directory behind the declared root and the client root: a link, a missing directory or
  // a client root that does not really contain the workspace root is refused before any mapping.
  stages.identity.push(...await rootRealProblems(root, identity.clientRoot))
  if (stages.identity.length > 0) return fail()

  // The effective identity of this very command: the new-changelist form names the current client
  // and the user a new changelist would belong to.
  const effective = await readChangeRecord(settings, null)
  if (effective.ok !== true) {
    stages.identity.push(`读不出这次命令的有效身份（change -o 新建表单）：${String(effective.reason ?? '原因不明')}`)
    return fail()
  }
  if (effective.client !== identity.client || effective.user !== identity.user) {
    stages.identity.push(`这次命令的有效身份是 ${effective.user}@${effective.client}，`
      + `不是这次命令自己报告的 ${identity.user}@${identity.client}`)
    return fail()
  }

  // The client form is the server's own statement of the root and View mapping rules. The stored
  // client root, the form root and the real root have to be the same place, and every rule has to
  // map uniquely inside the workspace root.
  const spec = await readP4ClientSpec(settings, identity.client)
  if (spec.ok !== true) {
    stages.mapping.push(String(spec.reason ?? '读不出客户端映射规则'))
    return fail()
  }
  if (spec.client !== identity.client) {
    stages.mapping.push(`客户端表单的 Client 是 ${spec.client ?? '没写'}，不是这次命令报告的 ${identity.client}`)
  }
  const specRoot = textOf(spec.root)
  if (specRoot === '') {
    stages.mapping.push('客户端表单没有 Root：映射规则证明不了真实根')
  } else {
    let realSpecRoot = null
    try {
      realSpecRoot = await realpath(specRoot)
    } catch (error) {
      stages.mapping.push(`客户端表单的 Root ${specRoot} 读不出真实路径（${reasonOf(error)}）`)
    }
    if (realSpecRoot !== null) {
      let realInfoRoot = null
      try {
        realInfoRoot = await realpath(identity.clientRoot)
      } catch {
        realInfoRoot = null
      }
      if (realInfoRoot === null || pathKey(realSpecRoot) !== pathKey(realInfoRoot)) {
        stages.mapping.push(`客户端表单的 Root ${specRoot} 不是 p4 info 报告的 client 根 ${identity.clientRoot}`)
      }
    }
  }
  const parsed = parseClientView(spec.view, {
    client: identity.client, clientRoot: identity.clientRoot, root, caseRule: identity.caseRule
  })
  stages.mapping.push(...parsed.problems)
  if (stages.mapping.length > 0) return fail()
  const digest = mappingDigestOf(parsed.rules)
  identity.mapping = { rules: parsed.rules, digest }
  identity.mappingDigest = digest
  return { ok: true, problems: [], anchors, identity, stages }
}

/**
 * Map one opened record onto a workspace-relative real path, keeping the original client path.
 * @param record - one `-ztag opened` record
 * @param identity - value from `readP4Identity`
 * @param root - workspace root
 * @returns `{ item }` or `{ problem }`
 */
function mapOpenedRecord(record, identity, root) {
  const depotFile = textOf(record?.depotFile)
  const clientFile = textOf(record?.clientFile)
  const action = textOf(record?.action)
  const change = textOf(record?.change)
  if (depotFile === '') return { problem: 'p4 opened 有一条记录没有 depotFile' }
  if (clientFile === '') return { problem: `p4 opened 里 ${depotFile} 没有 clientFile，读不出原始客户端路径` }
  const prefix = `//${identity.client}/`
  const head = identity.caseRule === 'insensitive'
    ? clientFile.slice(0, prefix.length).toLowerCase()
    : clientFile.slice(0, prefix.length)
  const want = identity.caseRule === 'insensitive' ? prefix.toLowerCase() : prefix
  if (head !== want) {
    return { problem: `p4 opened 里 ${depotFile} 的 clientFile ${clientFile} 不是 //${identity.client}/ 开头，不是本工作区的原始客户端路径` }
  }
  const tail = clientFile.slice(prefix.length)
  if (BACKSLASH.test(tail)) {
    return { problem: `p4 opened 里 ${depotFile} 的 clientFile ${clientFile} 带反斜杠：不是服务器写的原始客户端路径` }
  }
  if (tail.replace(KNOWN_ESCAPE, '').includes('%')) {
    return { problem: `p4 opened 里 ${depotFile} 的 clientFile ${clientFile} 有这一版不认识的 % 转义：不能当成一个文件名` }
  }
  const clientRel = toSlash(decodeClientPath(tail))
  const parts = clientRel.split('/')
  if (clientRel === '' || parts.some((part) => part === '' || part === '.' || part === '..')) {
    return { problem: `p4 opened 里 ${depotFile} 的 clientFile ${clientFile} 有空段、. 或 ..：不能证明它只指向工作区里的一个文件` }
  }
  // The opened depot path and client path have to be two sides of the very same View rule: a client
  // prefix alone does not prove the file belongs to this workspace's mapping.
  const matches = mappingRulesOf(identity).filter((rule) => ruleMatchesClientRel(rule, clientRel, identity.caseRule))
  if (matches.length === 0) {
    return { problem: `${depotFile} 的 clientFile ${clientFile} 不在客户端 View 的任何一条映射里：不能证明它是本工作区映射出的文件` }
  }
  if (matches.length > 1) {
    return { problem: `${depotFile} 的 clientFile ${clientFile} 同时匹配多条 View 映射：映射不唯一` }
  }
  const expectedDepot = depotForClientRel(matches[0], clientRel)
  if (expectedDepot === null || expectedDepot !== depotFile) {
    return { problem: `${depotFile} 和 clientFile ${clientFile} 按客户端 View 对不上（应为 ${expectedDepot ?? '无'}）：映射不一致` }
  }
  if (/[#@%*]/.test(depotFile)) {
    return { problem: `${depotFile} 含 # @ % * 之一，不能当成一个明确的 depot 文件` }
  }
  const full = `${identity.clientRoot.replace(/\/+$/, '')}/${clientRel}`
  const rel = relativeInside(full, root)
  if (rel === null || rel === '') {
    return { problem: `${depotFile} 的本地路径 ${full} 不在工作区根 ${root} 里（越界）` }
  }
  return { item: { depotFile, clientFile, rel, full, action, change } }
}

/**
 * Read the opened table strictly and index it by the real path each record maps to.
 *
 * An empty table carries `emptyProof: 'explicit'` only when the caller hands in a trusted verifier
 * that recognizes the server's own "nothing is open" answer; without one it stays `'none'` and a
 * caller that needs an authoritative statement about the server state has to refuse.
 * @param options - `{ workspace, settings, trusted, identityResult, module?, workspaceName?, moduleDir? }`; `identityResult` is an
 *   optional already-read identity of this same call, so a qualification does not ask the server twice
 * @returns `{ ok, problems, identity, anchors, records, byRel, byDepot, emptyProof }`
 */
export async function resolveOpened({
  workspace, settings: rawSettings, trusted = {}, identityResult = null, module = null, workspaceName = '', moduleDir = '',
  agent = null, rootId = ''
}) {
  const settings = budgetSettings(rawSettings, trusted)
  const emptyMaps = () => ({
    ok: false, problems: [], identity: null, anchors: anchorsOf(workspace),
    records: [], byRel: new Map(), byDepot: new Map(), byFolded: new Map(), emptyProof: 'none'
  })
  const bound = boundTrustedOf(trusted, { workspace, workspaceName, module, moduleDir, agent, rootId })
  if (bound === null) return { ...emptyMaps(), problems: ['P4 受信端口不能绑定到这次工作区：不能核对授权与身份，拒绝读取'] }
  trusted = bound
  // Both trusted parsers are asked for before the first command: a read that can name neither the
  // identity of the answer nor the actual owner of a record may not send a single command.
  if (typeof trusted?.openedOwners !== 'function') {
    return {
      ok: false,
      problems: ['没有受信的 opened 拥有者解析器：p4 opened 里实际拥有者的字段名这一版不能自己猜，严格读取拒绝'],
      identity: null,
      anchors: anchorsOf(workspace),
      records: [],
      byRel: new Map(),
      byDepot: new Map(),
      byFolded: new Map(),
      emptyProof: 'none'
    }
  }
  const identity = identityResult ?? await readP4Identity({
    workspace, settings, trusted, module, workspaceName, moduleDir, agent, rootId
  })
  if (!identity.ok) {
    return {
      ok: false,
      problems: [...identity.problems],
      identity: null,
      anchors: identity.anchors,
      records: [],
      byRel: new Map(),
      byDepot: new Map(),
      byFolded: new Map(),
      emptyProof: 'none'
    }
  }
  const authProblem = await authorizeTrustedOf(trusted, {
    operation: 'read', commands: ['opened'], workspace, workspaceName, module, moduleDir
  })
  if (authProblem !== null) {
    return {
      ok: false, problems: [authProblem], identity: identity.identity, anchors: identity.anchors,
      records: [], byRel: new Map(), byDepot: new Map(), byFolded: new Map(), emptyProof: 'none'
    }
  }
  let answer
  try {
    answer = await p4OpenedRecords(settings)
  } catch (error) {
    return {
      ok: false,
      problems: [`读 p4 opened 失败：${reasonOf(error)}`],
      identity: identity.identity,
      anchors: identity.anchors,
      records: [],
      byRel: new Map(),
      byDepot: new Map(),
      byFolded: new Map(),
      emptyProof: 'none'
    }
  }
  let owners = null
  try {
    owners = trusted.openedOwners({ stdout: String(answer.stdout ?? ''), stderr: String(answer.stderr ?? '') })
  } catch (error) {
    return {
      ok: false,
      problems: [`受信的 opened 拥有者解析器失败：${reasonOf(error)}`],
      identity: identity.identity,
      anchors: identity.anchors,
      records: [],
      byRel: new Map(),
      byDepot: new Map(),
      byFolded: new Map(),
      emptyProof: 'none'
    }
  }
  const ownerList = Array.isArray(owners) ? owners : []
  const problems = []
  let stderrProblem = String(answer.stderr ?? '').trim() !== ''
    ? 'p4 opened 成功退出时还写了标准错误：不能把这份表当成有效结果'
    : null
  const records = []
  const byRel = new Map()
  const byDepot = new Map()
  const byFolded = new Map()
  const root = textOf(workspace?.root)
  for (const record of answer.records) {
    const mapped = mapOpenedRecord(record, identity.identity, root)
    if (mapped.problem !== undefined) {
      problems.push(mapped.problem)
      continue
    }
    const item = mapped.item
    const hits = ownerList.filter((entry) => isPlainObject(entry)
      && textOf(entry.depotFile) === item.depotFile
      && textOf(entry.clientFile) === item.clientFile
      && textOf(entry.change) === item.change)
    if (hits.length > 0) {
      const user = textOf(hits[0].user)
      const client = textOf(hits[0].client)
      const conflicting = hits.some((entry) => textOf(entry.user) !== user || textOf(entry.client) !== client)
      if (conflicting) {
        problems.push(`${item.depotFile} 在 opened 应答里有两个互相矛盾的实际拥有者`)
        continue
      }
      item.owner = user === '' || client === '' ? null : { user, client }
    } else {
      item.owner = null
    }
    if (item.owner === null) {
      problems.push(`${item.depotFile} 的 opened 记录读不出实际拥有者（user@client）：不能证明它是谁打开的`)
    }
    records.push(item)
    if (byDepot.has(item.depotFile)) {
      problems.push(`同一个 depot 文件 ${item.depotFile} 在 opened 表里出现了两行`)
    } else {
      byDepot.set(item.depotFile, item)
    }
    if (byRel.has(item.rel)) {
      problems.push(`同一个真实路径 ${item.rel} 映射出两行 opened 记录`)
      continue
    }
    byRel.set(item.rel, item)
    const folded = item.rel.toLowerCase()
    const other = byFolded.get(folded)
    if (other !== undefined && other.rel !== item.rel) {
      problems.push(`大小写别名碰撞：${other.rel} 和 ${item.rel} 折成同一个路径`)
    } else {
      byFolded.set(folded, item)
    }
  }
  let emptyProof = 'records'
  if (answer.records.length === 0) {
    const verified = typeof trusted?.emptyOpened === 'function'
      && trusted.emptyOpened({ stdout: String(answer.stdout ?? ''), stderr: String(answer.stderr ?? '') }) === true
    emptyProof = verified ? 'explicit' : 'none'
    // The recognized answer is the proof this read needs; anything else on stderr stays unknown.
    if (verified) stderrProblem = null
  }
  if (stderrProblem !== null) problems.push(stderrProblem)
  return {
    ok: problems.length === 0,
    problems,
    identity: identity.identity,
    anchors: identity.anchors,
    records,
    byRel,
    byDepot,
    byFolded,
    emptyProof
  }
}

/**
 * Verify one changelist strictly: it has to be pending, owned by this workspace's own client and
 * user, and it has to list the depot file the caller asks about.
 * @param options - `{ settings, number, anchors, depotFile, cache }`
 * @returns `{ ok, problems, record }`
 */
async function verifiedChangelist({ settings, number, anchors, depotFile, cache }) {
  const key = String(number)
  if (!/^[1-9]\d*$/.test(key)) {
    return { ok: false, problems: [`CL 号 ${key === '' ? '没写' : key} 不是明确的 pending CL 号`], record: null }
  }
  let record = cache?.get(key)
  if (record === undefined) {
    record = await readChangeRecord(settings, number)
    cache?.set(key, record)
  }
  if (record.ok !== true) {
    return { ok: false, problems: [`读不出 CL ${key} 的表单：${String(record.reason ?? '原因不明')}`], record: null }
  }
  const problems = []
  if (record.status !== 'pending') problems.push(`CL ${key} 的状态是 ${record.status}，不是 pending`)
  if (new Set(record.files).size !== record.files.length) problems.push(`CL ${key} 的 Files 里有重复条目`)
  if (record.client !== anchors.client) {
    problems.push(`CL ${key} 的 Client 是 ${record.client}，不是工作区记录里的 ${anchors.client}`)
  }
  if (record.user !== anchors.user) {
    problems.push(`CL ${key} 的 User 是 ${record.user}，不是工作区记录里的 ${anchors.user}`)
  }
  if (depotFile !== undefined && !record.files.includes(depotFile)) {
    problems.push(`CL ${key} 的 Files 里没有 ${depotFile}，opened 表和 CL 自身对不上`)
  }
  return { ok: problems.length === 0, problems, record }
}

/**
 * Whether the path on disk is a plain file that really sits below the workspace root.
 * @param root - workspace root
 * @param rel - workspace-relative path
 * @param status - status the two verified trees give the file
 * @returns a Chinese sentence, or null
 */
async function diskProblemOf(root, rel, status) {
  const parts = rel.split('/').filter((part) => part !== '')
  if (parts.length === 0) return `${rel} 不是工作区里的一个路径`
  // Every directory between the root and the file is proved first: a deleted parent chain, a link or
  // a directory that leaves the root means the path cannot be verified at all.
  let parent = root
  for (let index = 0; index < parts.length - 1; index += 1) {
    parent = join(parent, parts[index])
    const shown = parts.slice(0, index + 1).join('/')
    let parentInfo
    try {
      parentInfo = await lstat(parent)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return `${rel} 的父目录 ${shown} 已经不在了：已删除的父链不能当成一个可核实的路径`
      }
      return `${rel} 的父目录 ${shown} 读不出来（${reasonOf(error)}）`
    }
    if (parentInfo.isSymbolicLink()) return `${rel} 的父目录 ${shown} 是链接：严格读取不认链接路径`
    if (!parentInfo.isDirectory()) return `${rel} 的父目录 ${shown} 不是目录`
    let realParent
    try {
      realParent = await realpath(parent)
    } catch (error) {
      return `${rel} 的父目录 ${shown} 的真实路径读不出来（${reasonOf(error)}）`
    }
    if (!insideRoot(realParent, root)) {
      return `${rel} 的父目录 ${shown} 的真实路径 ${toSlash(realParent)} 不在工作区根 ${root} 里（越界）`
    }
  }
  const absolute = join(root, ...parts)
  let info
  try {
    info = await lstat(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return status === 'D' ? null : `${rel} 在工作区里不存在，但这次改动不是删除`
    }
    return `${rel} 读不出来（${reasonOf(error)}）`
  }
  if (info.isSymbolicLink()) return `${rel} 是链接，严格读取不认链接路径`
  if (!info.isFile()) return `${rel} 不是普通文件`
  let real
  try {
    real = await realpath(absolute)
  } catch (error) {
    return `${rel} 的真实路径读不出来（${reasonOf(error)}）`
  }
  if (!insideRoot(real, root)) return `${rel} 的真实路径 ${toSlash(real)} 不在工作区根 ${root} 里（越界）`
  return null
}

/**
 * Attribute every real byte difference of the private snapshot to exactly one opened record and one
 * verified pending changelist.
 * @param options - `{ workspace, settings, changes, moduleCl, trusted, module?, workspaceName?, moduleDir? }`; `changes` is
 *   `[{ status, path }]` from the two verified trees, `moduleCl` the changelist the module keeps for
 *   this workspace
 * @returns `{ ok, problems, identity, anchors, mappingDigest, items, cls, emptyProof }`; `items` is
 *   `[{ rel, status, depotFile, clientFile, action, change, owner }]`, `identity` carries the View
 *   mapping and its digest, and `cls` is the verified changelist
 */
export async function readP4Attribution({
  workspace, settings: rawSettings, changes, moduleCl = null, trusted = {}, module = null, workspaceName = '',
  moduleDir = '', agent = null, rootId = ''
}) {
  const settings = budgetSettings(rawSettings, trusted)
  const bound = boundTrustedOf(trusted, { workspace, workspaceName, module, moduleDir, agent, rootId })
  if (bound === null) {
    return {
      ok: false, problems: ['P4 受信端口不能绑定到这次工作区：不能核对授权与身份，拒绝读取'],
      identity: null, anchors: anchorsOf(workspace), mappingDigest: null, items: [], cls: null, emptyProof: 'none'
    }
  }
  trusted = bound
  const opened = await resolveOpened({
    workspace, settings, trusted, module, workspaceName, moduleDir, agent, rootId
  })
  const problems = [...opened.problems]
  if (opened.ok && opened.records.length === 0 && opened.emptyProof !== 'explicit') {
    problems.push('p4 opened 回到一张空表，但没有被证明是服务端明确回答没有打开的文件：严格归属不猜空表')
  }
  const items = []
  let cls = null
  if (opened.ok) {
    const cache = new Map()
    for (const change of Array.isArray(changes) ? changes : []) {
      const rel = toSlash(String(change?.path ?? ''))
      const status = String(change?.status ?? '')
      if (rel === '') continue
      const record = opened.byRel.get(rel)
      if (record === undefined) {
        const folded = opened.byFolded.get(rel.toLowerCase())
        problems.push(folded === undefined
          ? `${rel} 改了，但 opened 表里没有唯一对应的一条记录`
          : `${rel} 改了，opened 表里只有大小写不同的 ${folded.rel}：别名不认，不能当成同一个文件`)
        continue
      }
      const ambiguous = ambiguousPathProblem(rel)
      if (ambiguous !== null) {
        problems.push(ambiguous)
        continue
      }
      if (!/^[1-9]\d*$/.test(record.change)) {
        problems.push(`${rel} 开在 ${record.change === '' ? '没有编号的 CL' : `CL ${record.change}`} 里，不是明确编号的 pending CL`)
        continue
      }
      if (moduleCl !== null && String(moduleCl) !== record.change) {
        problems.push(`${rel} 开在 CL ${record.change} 里，不是模块 CL ${String(moduleCl)}`)
        continue
      }
      const verified = await verifiedChangelist({
        settings, number: record.change, anchors: opened.anchors, depotFile: record.depotFile, cache
      })
      if (!verified.ok) {
        problems.push(...verified.problems.map((problem) => `${rel}：${problem}`))
        continue
      }
      if (cls === null) {
        cls = {
          number: record.change,
          client: verified.record.client,
          user: verified.record.user,
          status: verified.record.status
        }
      } else if (cls.number !== record.change) {
        problems.push(`${rel} 开在 CL ${record.change}，和这一片其它文件的 CL ${cls.number} 不是同一个`)
        continue
      }
      const owner = record.owner
      if (owner === null || owner === undefined) {
        problems.push(`${rel} 的 opened 记录读不出实际拥有者：不能证明它是谁打开的`)
        continue
      }
      if (owner.user !== opened.anchors.user || owner.client !== opened.anchors.client) {
        problems.push(`${rel} 的 opened 记录的实际拥有者是 ${owner.user}@${owner.client}，`
          + `不是工作区记录里的 ${opened.anchors.user}@${opened.anchors.client}`)
        continue
      }
      const actionProblem = actionProblemOf(status, record.action)
      if (actionProblem !== null) {
        problems.push(`${rel} 的 ${actionProblem}`)
        continue
      }
      const disk = await diskProblemOf(textOf(workspace?.root), rel, status)
      if (disk !== null) {
        problems.push(disk)
        continue
      }
      items.push({
        rel,
        status,
        depotFile: record.depotFile,
        clientFile: record.clientFile,
        action: record.action,
        change: record.change,
        owner: { user: owner.user, client: owner.client }
      })
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    identity: opened.identity,
    anchors: opened.anchors,
    mappingDigest: opened.identity?.mappingDigest ?? null,
    items,
    cls,
    emptyProof: opened.emptyProof
  }
}

/**
 * The opened state of one workspace, as a baseline records it.
 * @param options - `{ workspace, settings, trusted }`
 * @returns `{ ok, problems, anchors, identity, emptyProof, opened }`
 */
export async function readP4OpenedSnapshot({
  workspace, settings: rawSettings, trusted = {}, module = null, workspaceName = '', moduleDir = '',
  agent = null, rootId = ''
}) {
  const bound = boundTrustedOf(trusted, { workspace, workspaceName, module, moduleDir, agent, rootId })
  if (bound === null) {
    return {
      ok: false, problems: ['P4 受信端口不能绑定到这次工作区：不能核对授权与身份，拒绝读取'],
      anchors: anchorsOf(workspace), identity: null, mappingDigest: null, emptyProof: 'none', opened: []
    }
  }
  trusted = bound
  const opened = await resolveOpened({
    workspace, settings: budgetSettings(rawSettings, trusted), trusted, module, workspaceName, moduleDir, agent, rootId
  })
  return {
    ok: opened.ok,
    problems: opened.problems,
    anchors: opened.anchors,
    identity: opened.identity,
    mappingDigest: opened.identity?.mappingDigest ?? null,
    emptyProof: opened.emptyProof,
    opened: opened.records.map((item) => ({
      rel: item.rel,
      depotFile: item.depotFile,
      clientFile: item.clientFile,
      action: item.action,
      change: item.change,
      owner: item.owner ?? null
    }))
  }
}

/**
 * Prove, read-only, that the changelist a check recorded is the one the user really submitted.
 *
 * A pending attribution stops holding the moment the user submits: the changelist answers `submitted`
 * and the opened records it carried are gone, so the pending-only reading can no longer name a single
 * file. This reader answers that case without adding a command: the identity of this very command is
 * proved again by the server's own answers, the recorded changelist has to be `submitted` under the
 * same client and user the check recorded and this workspace declares, and every depot file the check
 * attributed to the Slice has to be listed in that changelist's own `Files`. Nothing here proves what
 * the submitted revision contains - this version cannot read one - so an answer that does not carry the
 * complete form is refused instead of being read as "submitted".
 * @param options - `{ workspace, settings, recorded, trusted }`; `recorded` is the attribution a check
 *   record stores
 * @returns `{ ok, problems }`; `problems` is empty only when the delivery is provably submitted
 */
export async function proveP4SubmittedDelivery({
  workspace, settings: rawSettings, recorded, trusted = {}, module = null, workspaceName = '', moduleDir = '',
  agent = null, rootId = ''
}) {
  const settings = budgetSettings(rawSettings, trusted)
  const bound = boundTrustedOf(trusted, { workspace, workspaceName, module, moduleDir, agent, rootId })
  if (bound === null) return { ok: false, problems: ['P4 受信端口不能绑定到这次工作区：不能核对授权与身份，拒绝读取'] }
  trusted = bound
  const left = isPlainObject(recorded) ? recorded : null
  if (left === null) return { ok: false, problems: ['上一次检查没有记下 P4 归属：不能按已提交判断'] }
  const leftCls = isPlainObject(left.cls) ? left.cls : null
  const number = leftCls === null ? '' : textOf(leftCls.number)
  if (!/^[1-9]\d*$/.test(number)) {
    return { ok: false, problems: ['上一次检查没有记下明确的 CL 号：不能按已提交判断'] }
  }
  const leftItems = (Array.isArray(left.items) ? left.items : []).filter(isPlainObject)
  if (leftItems.length === 0) {
    return { ok: false, problems: ['上一次检查没有记下任何归属条目：不能按已提交判断'] }
  }
  const opened = await resolveOpened({
    workspace, settings, trusted, module, workspaceName, moduleDir, agent, rootId
  })
  if (!opened.ok) return { ok: false, problems: [...opened.problems] }
  const problems = []
  // After a real submit the opened table is empty: that is only usable as evidence when the trusted
  // parser proved the server really answered with an empty table. An unproven empty table is unknown.
  if (opened.records.length === 0 && opened.emptyProof !== 'explicit') {
    return { ok: false, problems: ['p4 opened 回到一张空表，但没有被证明是服务端明确回答没有打开的文件：严格归属不猜空表'] }
  }
  const leftAnchors = isPlainObject(left.anchors) ? left.anchors : {}
  for (const key of ANCHOR_KEYS) {
    if (textOf(leftAnchors[key]) !== textOf(opened.anchors[key])) {
      problems.push(`身份锚点 p4.${key} 从 ${textOf(leftAnchors[key]) || '没写'} 变成了 ${textOf(opened.anchors[key]) || '没写'}`)
    }
  }
  const leftIdentity = isPlainObject(left.identity) ? left.identity : null
  const rightIdentity = isPlainObject(opened.identity) ? opened.identity : null
  problems.push(...identityProblemsOf(leftIdentity, rightIdentity))
  // A changelist that answers `submitted` cannot still hold an open file: a record that says otherwise
  // is not evidence about this delivery, whatever its status line claims.
  for (const item of leftItems) {
    const depot = textOf(item.depotFile)
    const rel = toSlash(textOf(item.rel))
    const still = opened.byDepot.get(depot) ?? (rel === '' ? undefined : opened.byRel.get(rel))
    if (still !== undefined && String(still.change) === number) {
      problems.push(`${depot} 还开在 CL ${number} 里：一个已经提交的 CL 不该还有打开的文件`)
    }
  }
  const record = await readChangeRecord(settings, number)
  if (record.ok !== true) {
    problems.push(`读不出 CL ${number} 的表单：${String(record.reason ?? '原因不明')}`)
    return { ok: false, problems }
  }
  if (record.status !== 'submitted') problems.push(`CL ${number} 的状态是 ${record.status}，不是 submitted`)
  if (record.client !== opened.anchors.client) {
    problems.push(`CL ${number} 的 Client 是 ${record.client}，不是工作区记录里的 ${opened.anchors.client}`)
  }
  if (record.user !== opened.anchors.user) {
    problems.push(`CL ${number} 的 User 是 ${record.user}，不是工作区记录里的 ${opened.anchors.user}`)
  }
  if (textOf(leftCls.client) !== record.client) {
    problems.push(`CL ${number} 的 Client 和上次检查记下的 ${textOf(leftCls.client) || '没写'} 不一样`)
  }
  if (textOf(leftCls.user) !== record.user) {
    problems.push(`CL ${number} 的 User 和上次检查记下的 ${textOf(leftCls.user) || '没写'} 不一样`)
  }
  const recordFiles = Array.isArray(record.files) ? record.files : []
  if (!Array.isArray(record.files)) {
    problems.push(`CL ${number} 的表单没有可读的 Files 列表：不能证明归属文件随这个 CL 提交了`)
  }
  for (const item of leftItems) {
    const depot = textOf(item.depotFile)
    if (depot === '') {
      problems.push('上次检查有一条归属没有 depot 文件：不能证明它随这个 CL 提交了')
      continue
    }
    if (!recordFiles.includes(depot)) {
      problems.push(`CL ${number} 的 Files 里没有 ${depot}：这一件没有随这个 CL 提交`)
    }
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Compare a recorded attribution with a freshly read one, for a session that resumes an earlier
 * check. Anything that moved means the earlier evidence may not be reused.
 * @param recorded - value stored in a check record
 * @param fresh - value from `readP4Attribution`
 * @returns the problems that keep the earlier evidence from being reused
 */
export function compareP4Attribution(recorded, fresh) {
  const problems = []
  const left = isPlainObject(recorded) ? recorded : null
  if (left === null) return ['上一次检查没有记下 P4 归属，不能复用']
  const leftAnchors = isPlainObject(left.anchors) ? left.anchors : {}
  const rightAnchors = isPlainObject(fresh?.anchors) ? fresh.anchors : {}
  for (const key of ANCHOR_KEYS) {
    if (textOf(leftAnchors[key]) !== textOf(rightAnchors[key])) {
      problems.push(`身份锚点 p4.${key} 从 ${textOf(leftAnchors[key]) || '没写'} 变成了 ${textOf(rightAnchors[key]) || '没写'}`)
    }
  }
  const leftIdentity = isPlainObject(left.identity) ? left.identity : null
  const rightIdentity = isPlainObject(fresh?.identity) ? fresh.identity : null
  problems.push(...identityProblemsOf(leftIdentity, rightIdentity))
  const leftItems = new Map((Array.isArray(left.items) ? left.items : []).map((item) => [toSlash(String(item?.rel ?? '')), item]))
  const rightItems = new Map((Array.isArray(fresh?.items) ? fresh.items : []).map((item) => [toSlash(String(item?.rel ?? '')), item]))
  for (const [rel, item] of leftItems) {
    const other = rightItems.get(rel)
    if (other === undefined) {
      problems.push(`${rel} 现在没有对应的打开记录了`)
      continue
    }
    for (const field of ['depotFile', 'clientFile', 'action', 'change']) {
      if (textOf(item?.[field]) !== textOf(other?.[field])) {
        problems.push(`${rel} 的 ${field} 从 ${textOf(item?.[field])} 变成了 ${textOf(other?.[field])}`)
      }
    }
    const leftOwner = isPlainObject(item?.owner) ? item.owner : null
    const rightOwner = isPlainObject(other?.owner) ? other.owner : null
    if (leftOwner === null || rightOwner === null) {
      problems.push(`${rel} 上一次或这一次读不出 opened 记录的实际拥有者`)
    } else if (textOf(leftOwner.user) !== textOf(rightOwner.user) || textOf(leftOwner.client) !== textOf(rightOwner.client)) {
      problems.push(`${rel} 的实际拥有者从 ${textOf(leftOwner.user)}@${textOf(leftOwner.client)} `
        + `变成了 ${textOf(rightOwner.user)}@${textOf(rightOwner.client)}`)
    }
  }
  for (const rel of rightItems.keys()) {
    if (!leftItems.has(rel)) problems.push(`${rel} 现在多出一条上次没有的打开记录`)
  }
  const leftCls = isPlainObject(left.cls) ? left.cls : null
  const rightCls = isPlainObject(fresh?.cls) ? fresh.cls : null
  if (leftCls === null || rightCls === null) {
    problems.push('上一次或这一次没有核实到 CL 归属')
  } else {
    for (const field of ['number', 'client', 'user', 'status']) {
      if (textOf(leftCls[field]) !== textOf(rightCls[field])) {
        problems.push(`CL 的 ${field} 从 ${textOf(leftCls[field])} 变成了 ${textOf(rightCls[field])}`)
      }
    }
  }
  return problems
}

/**
 * The P4 context problems that keep a freshly read answer from being the one the last check recorded.
 * @param recorded - the attribution a check record stores
 * @param opened - value from `resolveOpened`
 * @returns the problems, one sentence each
 */
function recordedContextProblems(recorded, opened) {
  const problems = []
  const leftAnchors = isPlainObject(recorded.anchors) ? recorded.anchors : {}
  const rightAnchors = isPlainObject(opened?.anchors) ? opened.anchors : {}
  for (const key of ANCHOR_KEYS) {
    if (textOf(leftAnchors[key]) !== textOf(rightAnchors[key])) {
      problems.push(`身份锚点 p4.${key} 从 ${textOf(leftAnchors[key]) || '没写'} 变成了 ${textOf(rightAnchors[key]) || '没写'}`)
    }
  }
  const leftIdentity = isPlainObject(recorded.identity) ? recorded.identity : null
  const rightIdentity = isPlainObject(opened?.identity) ? opened.identity : null
  problems.push(...identityProblemsOf(leftIdentity, rightIdentity))
  return problems
}

/**
 * The attribution entry the last check recorded for one workspace-relative path, or null.
 * @param recorded - the attribution a check record stores
 * @param rel - workspace-relative path
 * @returns the recorded entry, or null
 */
function recordedItemOf(recorded, rel) {
  const items = Array.isArray(recorded?.items) ? recorded.items : []
  const hit = items.find((item) => isPlainObject(item) && toSlash(String(item.rel ?? '')) === rel)
  return hit === undefined ? null : hit
}

/**
 * The problems that keep one opened record from being the one the last check recorded.
 *
 * The changelist may still be the same number while the depot file, the original client path, the
 * action or the person who really opened the file moved: every one of those is a different file for
 * the server, so a revert that only compared the number would un-open somebody else's change.
 * @param recordedItem - the attribution entry the check wrote down for this path
 * @param record - the opened record read right now
 * @param change - the verified changelist record read right now
 * @param recordedCls - the changelist the check recorded
 * @param rel - workspace-relative path
 * @returns the problems, one sentence each
 */
function recordedItemProblems(recordedItem, record, change, recordedCls, rel) {
  const problems = []
  for (const field of ['depotFile', 'clientFile', 'action', 'change']) {
    if (textOf(recordedItem[field]) !== textOf(record[field])) {
      problems.push(`${rel} 的 ${field} 从 ${textOf(recordedItem[field]) || '没写'} 变成了 ${textOf(record[field]) || '没写'}`)
    }
  }
  const leftOwner = isPlainObject(recordedItem.owner) ? recordedItem.owner : null
  const rightOwner = isPlainObject(record?.owner) ? record.owner : null
  if (leftOwner === null || rightOwner === null) {
    problems.push(`${rel} 上一次或这一次读不出 opened 记录的实际拥有者`)
  } else if (textOf(leftOwner.user) !== textOf(rightOwner.user) || textOf(leftOwner.client) !== textOf(rightOwner.client)) {
    problems.push(`${rel} 的实际拥有者从 ${textOf(leftOwner.user)}@${textOf(leftOwner.client)} `
      + `变成了 ${textOf(rightOwner.user)}@${textOf(rightOwner.client)}`)
  }
  if (recordedCls === null) {
    problems.push(`${rel}：上一次检查没有记下 CL 归属`)
  } else {
    if (textOf(recordedCls.number) !== textOf(record.change)) {
      problems.push(`${rel}：上一次检查记的 CL 是 ${textOf(recordedCls.number) || '没写'}，`
        + `现在开在 CL ${textOf(record.change) || '没写'} 里`)
    }
    for (const field of ['client', 'user', 'status']) {
      if (textOf(recordedCls[field]) !== textOf(change?.[field])) {
        problems.push(`${rel}：CL 的 ${field} 从 ${textOf(recordedCls[field]) || '没写'} 变成了 ${textOf(change?.[field]) || '没写'}`)
      }
    }
  }
  return problems
}

/**
 * The problems that keep a freshly proved plan from being the plan the pre-check proved.
 *
 * The revert writes the work tree once, so the whole target list is proved again right before that
 * write: a plan that is not the same one - another file, another decision, another changelist,
 * another depot file, another action or another owner - stops the revert before anything is written.
 * @param before - `plans` of the pre-check
 * @param after - `plans` of the proof taken again right before the write
 * @returns the problems, one sentence each
 */
export function compareRevertPlans(before, after) {
  const problems = []
  const left = Array.isArray(before) ? before : []
  const right = Array.isArray(after) ? after : []
  if (left.length !== right.length) {
    problems.push(`预检时要退 ${left.length} 件，现在读到 ${right.length} 件`)
    return problems
  }
  const key = (value) => String(value ?? '').trim()
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    const rel = key(a?.rel)
    for (const field of ['rel', 'status', 'decision', 'number', 'depotFile', 'clientFile', 'action', 'reason']) {
      if (key(a?.[field]) !== key(b?.[field])) {
        problems.push(`${rel} 的 ${field} 从 ${key(a?.[field]) || '没写'} 变成了 ${key(b?.[field]) || '没写'}`)
      }
    }
    const leftOwner = isPlainObject(a?.owner) ? a.owner : null
    const rightOwner = isPlainObject(b?.owner) ? b.owner : null
    if (leftOwner === null || rightOwner === null) {
      if (leftOwner !== rightOwner) problems.push(`${rel} 的实际拥有者现在读不出来了`)
      continue
    }
    if (textOf(leftOwner.user) !== textOf(rightOwner.user) || textOf(leftOwner.client) !== textOf(rightOwner.client)) {
      problems.push(`${rel} 的实际拥有者从 ${textOf(leftOwner.user)}@${textOf(leftOwner.client)} `
        + `变成了 ${textOf(rightOwner.user)}@${textOf(rightOwner.client)}`)
    }
  }
  return problems
}

/**
 * Compare the frozen View summary of a verified plan/read with a fresh read.
 *
 * Every strict re-read has to agree on the declared identity anchors and on all identity fields,
 * including the mappingDigest of the whole client View. Checking only the depotFile/clientFile of
 * one opened record would accept a View that changed overall while that one local mapping stayed the
 * same.
 * @param left - `{ anchors, identity }` frozen before the command (a verified plan result or a resolved read)
 * @param right - the same fields from the fresh read
 * @returns problems, one sentence each
 */
export function compareP4Views(left, right) {
  const problems = []
  const leftAnchors = isPlainObject(left?.anchors) ? left.anchors : {}
  const rightAnchors = isPlainObject(right?.anchors) ? right.anchors : {}
  for (const key of ANCHOR_KEYS) {
    if (textOf(leftAnchors[key]) !== textOf(rightAnchors[key])) {
      problems.push(`身份锚点 p4.${key} 从 ${textOf(leftAnchors[key]) || '没写'} 变成了 ${textOf(rightAnchors[key]) || '没写'}`)
    }
  }
  const leftIdentity = isPlainObject(left?.identity) ? left.identity : null
  const rightIdentity = isPlainObject(right?.identity) ? right.identity : null
  problems.push(...identityProblemsOf(leftIdentity, rightIdentity, '冻结的 View 摘要', '这次重读的 View 摘要'))
  return problems
}

/**
 * Pre-check every target of a revert before anything is written.
 *
 * The plan is read-only: identity, the opened table, the module changelist, the recorded ownership
 * of every file and the opened state the baseline recorded. One unknown answer stops the whole
 * revert, so a later file can never be written after an earlier one turned out to be unprovable.
 *
 * A file may only lose its open state when the baseline proves it was not open before this Slice
 * started. Without that history - or when the baseline already saw it open - the file keeps its open
 * state and only this Slice's content goes back.
 * @param options - `{ workspace, settings, items, ownershipOf, baselineOf, recorded, trusted }`; `items` is
 *   `[{ rel, status }]`, `ownershipOf(rel)` answers `{ number, owned, remaining }` from a freshly
 *   read module document, `baselineOf(rel)` answers `{ known, opened }` and `recorded` is the P4
 *   attribution the last check wrote down, which every target has to still match
 * @returns `{ ok, problems, plans, clNumber, anchors, identity, mappingDigest }`; `plans` is `[{ rel, status,
 *   decision, number, depotFile, clientFile, action, owner }]` and `decision` is `unopen` or `keep`; the
 *   returned anchors/identity are the frozen View summary the plans were proved under
 */
export async function p4RevertPlan({
  workspace, settings: rawSettings, items, ownershipOf, baselineOf, recorded = null, trusted = {}
}) {
  const settings = budgetSettings(rawSettings, trusted)
  const bound = boundTrustedOf(trusted, { workspace })
  if (bound === null) {
    return {
      ok: false, problems: ['P4 受信端口不能绑定到这次工作区：不能核对授权与身份，拒绝读取'],
      plans: [], clNumber: null, anchors: null, identity: null, mappingDigest: null
    }
  }
  trusted = bound
  const opened = await resolveOpened({ workspace, settings, trusted })
  const problems = [...opened.problems]
  const plans = []
  let clNumber = null
  if (opened.ok) {
    const cache = new Map()
    // The mapping the server answers with now has to be the one the last check recorded: a check
    // record that cannot be read, or one that names another identity, leaves nothing to compare with
    // and stops the whole revert here.
    const left = isPlainObject(recorded) ? recorded : null
    const leftCls = left === null ? null : (isPlainObject(left.cls) ? left.cls : null)
    if (left === null) {
      problems.push('上一次检查没有记下 P4 归属：回退前不能证明现在的映射还是检查时的那一份')
    } else {
      problems.push(...recordedContextProblems(left, opened))
    }
    for (const item of Array.isArray(items) ? items : []) {
      const rel = toSlash(String(item?.rel ?? ''))
      const status = String(item?.status ?? '')
      if (rel === '') continue
      const ambiguous = ambiguousPathProblem(rel)
      if (ambiguous !== null) {
        problems.push(ambiguous)
        continue
      }
      let own
      try {
        own = await ownershipOf(rel)
      } catch (error) {
        problems.push(`${rel} 的模块权属读不出来（${reasonOf(error)}）`)
        continue
      }
      if (own?.number === null || own?.number === undefined) {
        problems.push(`${rel}：模块里没有记下 P4 的 CL 号，证明不了它开在哪个 CL 里`)
        continue
      }
      const record = opened.byRel.get(rel)
      if (record === undefined) {
        problems.push(`${rel}：opened 表里没有唯一对应的一条记录`)
        continue
      }
      if (String(own.number) !== record.change) {
        problems.push(`${rel}：模块记的 CL 是 ${String(own.number)}，服务端说它开在 CL ${record.change} 里`)
        continue
      }
      const verified = await verifiedChangelist({
        settings, number: record.change, anchors: opened.anchors, depotFile: record.depotFile, cache
      })
      if (!verified.ok) {
        problems.push(...verified.problems.map((problem) => `${rel}：${problem}`))
        continue
      }
      const other = opened.byDepot.get(record.depotFile)
      if (other !== undefined && other.rel !== rel) {
        problems.push(`${rel}：同一个 depot 文件还映射到 ${other.rel}`)
        continue
      }
      if (left !== null) {
        const leftItem = recordedItemOf(left, rel)
        if (leftItem === null) {
          problems.push(`${rel}：上一次检查记下的 P4 归属里没有这一件：不能证明它还是检查时的那一条`)
          continue
        }
        const drift = recordedItemProblems(leftItem, record, verified.record, leftCls, rel)
        if (drift.length > 0) {
          problems.push(...drift)
          continue
        }
      }
      if (clNumber === null) clNumber = record.change
      else if (clNumber !== record.change) problems.push(`${rel} 开在 CL ${record.change}，和其它文件的 CL ${clNumber} 不是同一个`)
      const plan = {
        rel,
        status,
        decision: 'unopen',
        number: record.change,
        depotFile: record.depotFile,
        clientFile: record.clientFile,
        action: record.action,
        owner: isPlainObject(record.owner) ? { user: record.owner.user, client: record.owner.client } : null
      }
      if (own.remaining > 0) {
        // Another Slice still owns the file: only this Slice's content goes back, the open state stays.
        plan.decision = 'keep'
        plan.reason = '还有别的片拥有这个文件'
      } else if (own.owned !== true) {
        problems.push(`${rel}：模块里没有记它属于这一片，证明不了可以解除它的打开状态`)
        continue
      } else {
        let baseline = null
        try {
          baseline = await baselineOf(rel)
        } catch (error) {
          problems.push(`${rel} 的基准打开记录读不出来（${reasonOf(error)}）`)
          continue
        }
        if (baseline?.known !== true) {
          plan.decision = 'keep'
          plan.reason = '基准没有记下当时的打开状态：不能证明改前没有打开，不解除打开状态'
        } else if (baseline.opened === true) {
          plan.decision = 'keep'
          plan.reason = '基准时这个文件已经开着：不解除用户原有的打开状态'
        }
      }
      plans.push(plan)
    }
  }
  return {
    ok: problems.length === 0, problems, plans, clNumber,
    anchors: opened.anchors ?? null,
    identity: opened.identity ?? null,
    mappingDigest: opened.identity?.mappingDigest ?? null
  }
}

/**
 * Un-open the files a verified plan allows, one at a time, re-proving every item right before its
 * command.
 *
 * Before each command the module ownership, the server mapping, the changelist and the local bytes
 * are read again; the command is only sent when the restored bytes equal the raw `#have` bytes, or -
 * for a file this Slice added - when a trusted verifier recognized the server's own "there is no
 * `#have`" answer and the reverse apply really removed the file. A command that fails, times out or
 * leaves the file open ends the remaining writes: the answer of a command is never taken as the
 * result, the opened table is read again instead, and nothing is replayed.
 *
 * Every item of a plan belongs to a reverse apply that already put this Slice's content back, so an
 * item that gets no command is never "nothing happened to it": the three outcomes are `full` (the
 * open state is really gone), `kept-open` (this Slice's content went back and the open state is kept
 * on purpose - another Slice owns the file, or the baseline already had it open) and `local-only`
 * (the content went back and the open state is still there or unknown). A reason that withheld a
 * command therefore always says whether that was the deliberate preservation or an unexpected stop.
 *
 * `beforeItem` is the caller's own proof that this action may still write at all - the module
 * version, the delivery state and the stopped writers it proved before the first write. It runs
 * before the re-proof of the item and once more immediately before every command, because that
 * re-proof is a slow read of its own: a module or a host that moved while an earlier step - or that
 * very read - was running stops the remaining commands instead of being discovered only when the
 * state is written back. A file counts as fully reverted only when the re-read shows it open nowhere
 * at all; a file that is open in another changelist afterwards was never un-opened by this command.
 * @param options - `{ workspace, settings, plans, ownershipOf, readLocal, beforeItem, trusted, view,
 *   onSendIntent, deadline }`; `readLocal(rel)` answers `{ exists, bytes, error }`,
 *   `beforeItem({ rel, number })` answers `{ ok, reason }` or throws; `view` is the frozen
 *   `{ anchors, identity }` summary of the verified plan, and the first successful read is frozen in place
 *   when a direct caller passes none; `onSendIntent(plan)` durably records the single top-level send
 *   intent after the plan was verified and before the final authorization / server recheck (a failed
 *   write never sends); `deadline` is the whole revert's deadline (`{ deadlineAt, nowMs }`) used for the
 *   command timeout, the post-kill close wait and the pre-spawn / post-close budget checks
 * @returns `{ ok, stopped, clNumber, items, notes, keepHold? }`; every item is `{ rel, outcome, reason,
 *   commandSent }` with `outcome` one of `full`, `kept-open`, `local-only`; a proven pre-spawn refusal
 *   carries `preSpawn:true` and `commandSent:false` so the caller can record "not sent" and clear the
 *   intent in one journal version; `noClose` / `noReadback` keep the intent and occupation; `ok` is true
 *   only when no item is `local-only`
 */
export async function p4RevertApply({
  workspace, settings: rawSettings, plans, ownershipOf, readLocal, beforeItem = null, trusted = {}, view = null,
  onSendIntent = null, deadline = null
}) {
  const settings = budgetSettings(rawSettings, trusted)
  const bound = boundTrustedOf(trusted, { workspace })
  if (bound === null) {
    return {
      ok: false, stopped: true, clNumber: null, keepHold: false, notes: [],
      items: (Array.isArray(plans) ? plans : []).map((plan) => ({
        rel: plan?.rel ?? '', outcome: 'local-only', commandSent: false,
        reason: 'P4 受信端口不能绑定到这次工作区：没有发任何 P4 命令'
      }))
    }
  }
  trusted = bound
  const results = []
  const notes = []
  let stopped = false
  let clNumber = null
  const list = Array.isArray(plans) ? plans : []
  let commandSent = false
  // The View summary frozen before this apply started. Every immediate re-read before and after a
  // command has to agree with it; comparing only depotFile/clientFile of one record would accept a
  // View that changed overall while that one local mapping stayed the same.
  let frozenView = view !== null && view !== undefined
    ? {
      anchors: isPlainObject(view?.anchors) ? view.anchors : {},
      identity: isPlainObject(view?.identity) ? view.identity : null
    }
    : null
  const openedNow = async (when) => {
    const opened = await resolveOpened({ workspace, settings, trusted })
    if (!opened.ok) return opened
    const current = { anchors: opened.anchors, identity: opened.identity }
    if (frozenView === null) {
      frozenView = current
      return opened
    }
    const drift = compareP4Views(frozenView, current)
    if (drift.length === 0) return opened
    return {
      ...opened,
      ok: false,
      problems: [`${when}：View 摘要已经变了（${drift.join('；')}）`]
    }
  }
  const pushResult = (entry) => {
    results.push({ ...entry, commandSent })
  }

  const openedState = async (rel, number, when = '重读') => {
    const opened = await openedNow(when)
    if (!opened.ok) return { known: false, open: null, gone: null, elsewhere: null, problems: opened.problems }
    const record = opened.byRel.get(rel)
    // An empty table only says this file is open nowhere when the answer really was read: a table no
    // trusted verifier recognized as the server's own "nothing is open" proves nothing about one
    // file, so it stays unknown instead of being read as "gone".
    if (record === undefined && opened.emptyProof !== 'records' && opened.emptyProof !== 'explicit') {
      return {
        known: false,
        open: null,
        gone: null,
        elsewhere: null,
        problems: ['p4 opened 回到一张没有受信确认的空表：不能把它读成这个文件已经不在任何 CL 里']
      }
    }
    return {
      known: true,
      // Still open in the changelist this plan named.
      open: record !== undefined && record.change === String(number),
      // Not open anywhere in this workspace's opened table.
      gone: record === undefined,
      // Open, but in a changelist this plan does not own.
      elsewhere: record !== undefined && record.change !== String(number) ? record.change : null,
      problems: []
    }
  }

  /**
   * Re-prove one item right before its command, after every asynchronous wait of this item is over.
   *
   * The opened table, the changelist form and the bytes on disk are read again, so a mapping, an
   * owner, an action, a changelist or a byte that moved while `#have` was answering stops this
   * command instead of being un-opened by it. Only this item is asked about: an item an earlier
   * command really released is no longer in the table, and that must not block the items after it.
   * @param plan - the plan entry of this item
   * @param have - value from `readP4HaveBytes` for this item
   * @returns `{ problem }`; `problem` is null when the command may still be sent
   */
  const verifyItemNow = async (plan, have) => {
    const opened = await openedNow('发命令前')
    if (!opened.ok) return { problem: `发命令前重读服务端失败（${opened.problems.join('；')}）` }
    const record = opened.byRel.get(plan.rel)
    if (record === undefined) {
      const proven = opened.emptyProof === 'records' || opened.emptyProof === 'explicit'
      return {
        problem: proven
          ? '发命令前重读服务端：这个文件已经不在 opened 表里了'
          : '发命令前重读服务端回到一张没有受信确认的空表：不能证明这个文件还在这个 CL 里'
      }
    }
    if (String(record.change) !== String(plan.number)) {
      return {
        problem: `发命令前重读服务端：这个文件现在开在 CL ${String(record.change)} 里，不是 CL ${String(plan.number)}`
      }
    }
    for (const field of ['depotFile', 'clientFile', 'action']) {
      if (textOf(record[field]) !== textOf(plan[field])) {
        return {
          problem: `发命令前重读服务端：${plan.rel} 的 ${field} 从 ${textOf(plan[field]) || '没写'} `
            + `变成了 ${textOf(record[field]) || '没写'}`
        }
      }
    }
    const owner = isPlainObject(record.owner) ? record.owner : null
    const planned = isPlainObject(plan.owner) ? plan.owner : null
    if (owner === null || planned === null
      || textOf(owner.user) !== textOf(planned.user) || textOf(owner.client) !== textOf(planned.client)) {
      return {
        problem: `发命令前重读服务端：${plan.rel} 的实际拥有者和预检时不一样了`
          + `（现在 ${owner === null ? '读不出' : `${textOf(owner.user)}@${textOf(owner.client)}`}）`
      }
    }
    const verified = await verifiedChangelist({
      settings, number: plan.number, anchors: opened.anchors, depotFile: plan.depotFile, cache: new Map()
    })
    if (!verified.ok) return { problem: `发命令前重读服务端：${verified.problems.join('；')}` }
    const local = await readLocal(plan.rel)
    if (local?.error !== null && local?.error !== undefined) {
      return { problem: `发命令前读不出退回后的 ${plan.rel}（${reasonOf(local.error)}）` }
    }
    if (have.state === 'missing') {
      if (plan.status !== 'A' || local?.exists !== false) {
        return { problem: `${plan.rel} 在服务端明确没有 #have，但这不是本片新增并已移除的文件` }
      }
    } else if (local?.exists !== true || !Buffer.isBuffer(local.bytes) || !local.bytes.equals(have.bytes)) {
      return { problem: `${plan.rel} 在发命令前重读的字节和 #have 的原始字节对不上` }
    }
    return { problem: null }
  }

  /**
   * The caller's own proof that this action may still write at all, or the reason it may not.
   *
   * It is asked before the re-proof of an item and once more after it: the re-proof reads the server
   * again, and a project authorization taken back while that read was answering has to stop the
   * command as well. The answer is the caller's own; nothing here decides it.
   * @param plan - the plan entry of this item
   * @returns null when the command may still be sent, or a Chinese sentence
   */
  const proveBeforeCommand = async (plan) => {
    if (typeof beforeItem !== 'function') return null
    let verdict = null
    try {
      verdict = await beforeItem({ rel: plan.rel, number: plan.number })
    } catch (error) {
      verdict = { ok: false, reason: reasonOf(error) }
    }
    return verdict?.ok === true ? null : String(verdict?.reason ?? '原因不明')
  }

  const remainingBudgetMs = () => (deadline !== null && deadline !== undefined
    && Number.isFinite(deadline?.deadlineAt) && typeof deadline?.nowMs === 'function'
    ? deadline.deadlineAt - deadline.nowMs()
    : null)

  for (const plan of list) {
    const rel = plan.rel
    commandSent = false
    if (clNumber === null) clNumber = plan.number
    if (stopped) {
      pushResult({
        rel,
        outcome: 'local-only',
        reason: '前一项没有完整退回，余下的不再写；这一项的内容已经随这次退回回到工作区，服务端打开状态没有动'
      })
      continue
    }
    if (plan.decision !== 'unopen') {
      pushResult({
        rel,
        outcome: 'kept-open',
        reason: `主动保留打开状态：${plan.reason ?? '只退本片内容，保留打开状态'}；只退本片内容，这一项没有发命令`
      })
      continue
    }
    // Durable send intent: written after the caller verified the plan and before the final authorization
    // and the server recheck. A failed write never sends. From this line until it is proven that no
    // process was spawned, an uncleared intent means the command may have reached the server.
    if (typeof onSendIntent === 'function') {
      try {
        await onSendIntent({ ...plan })
      } catch (error) {
        stopped = true
        commandSent = false
        // The intent write failed: whether anything landed is unknown. Do not claim "not sent" and do
        // not clear anything here; the caller stops without another journal write.
        pushResult({
          rel,
          outcome: 'local-only',
          commandSent: false,
          preSpawn: false,
          intentWriteFailed: true,
          keepHold: true,
          reason: `发令意图没能写进逐件档案（${reasonOf(error)}）：没有发命令；写入结果未知，保留原意图并停下`
        })
        continue
      }
    }
    // Any failure here is proven to be before a spawn. The caller records "not sent" and clears this
    // item's intent in one atomic journal version; nothing is cleared here.
    const failBeforeSpawn = (reason, extra = {}) => {
      stopped = true
      commandSent = false
      pushResult({
        rel,
        outcome: 'local-only',
        commandSent: false,
        preSpawn: true,
        notSent: true,
        ...extra,
        reason
      })
    }
    let own
    try {
      own = await ownershipOf(rel)
    } catch (error) {
      failBeforeSpawn(`模块权属读不出来（${reasonOf(error)}），没有发命令；内容已退回，服务端打开状态没有动`)
      continue
    }
    if (String(own?.number ?? '') !== String(plan.number) || own?.owned !== true || own?.remaining > 0) {
      failBeforeSpawn('模块里的 CL 权属在预检之后变了，没有发命令；内容已退回，服务端归属按未知处理')
      continue
    }
    const before = await openedState(rel, plan.number, '发命令前')
    if (!before.known || before.open !== true) {
      failBeforeSpawn(before.known
        ? '服务端现在说这个文件不在这个 CL 里了，没有发命令；内容已退回，服务端归属按未知处理'
        : `服务端映射读不出来（${before.problems.join('；')}），没有发命令；内容已退回，服务端状态未知`)
      continue
    }
    const haveAuth = await authorizeTrustedOf(trusted, { operation: 'read', commands: ['print'], workspace })
    if (haveAuth !== null) {
      failBeforeSpawn(`${haveAuth}：没有读 #have，文件还开着`)
      continue
    }
    const have = await readP4HaveBytes(settings, rel, { trusted })
    const local = await readLocal(rel)
    if (local?.error !== null && local?.error !== undefined) {
      failBeforeSpawn(`读不出退回后的 ${rel}（${reasonOf(local.error)}）：文件还开着`)
      continue
    }
    if (have.state === 'failed') {
      failBeforeSpawn(`读不到 ${rel} 的 #have 原始字节（${String(have.reason ?? '原因不明')}）：内容已退回，文件还开着`)
      continue
    }
    if (have.state === 'missing') {
      // Only a file this Slice added, whose reverse really removed it, may lose its open state without
      // a `#have` to compare with.
      if (plan.status !== 'A' || local?.exists !== false) {
        failBeforeSpawn(`${rel} 在服务端明确没有 #have，但这不是本片新增并已移除的文件：不解除打开状态，文件还开着`)
        continue
      }
    } else if (local?.exists !== true || !Buffer.isBuffer(local.bytes) || !local.bytes.equals(have.bytes)) {
      failBeforeSpawn(`${rel} 退回后的字节和 #have 的原始字节对不上：不解除打开状态，文件还开着`)
      continue
    }
    // The caller's own proof that this action may still write at all, asked before the re-proof below
    // so a module version, a delivery state or a writer that moved while an earlier step was running
    // stops this command early.
    const early = await proveBeforeCommand(plan)
    if (early !== null) {
      failBeforeSpawn(`发命令前复核没过（${early}）：没有发命令；内容已退回，文件还开着`)
      continue
    }
    // Every asynchronous wait of this item is over: what the command rests on is read once more, so
    // a mapping, an owner, an action, a changelist or a byte that moved meanwhile stops this command
    // instead of being un-opened by it.
    const last = await verifyItemNow(plan, have)
    if (last.problem !== null) {
      failBeforeSpawn(`${last.problem}：没有发命令；内容已退回，文件还开着`)
      continue
    }
    const writeAuth = await authorizeTrustedOf(trusted, { operation: 'write', commands: ['revert -k -c'], workspace })
    if (writeAuth !== null) {
      failBeforeSpawn(`${writeAuth}：没有发 revert 命令；内容已退回，文件还开着`)
      continue
    }
    // The re-proof above is a slow read of its own, so the caller's proof is asked once more right
    // here: a project authorization taken back while that read was answering stops this command too,
    // and the last thing before the command is that synchronous judgement.
    const late = await proveBeforeCommand(plan)
    if (late !== null) {
      failBeforeSpawn(`发命令前复核没过（${late}）：没有发命令；内容已退回，文件还开着`)
      continue
    }
    // After the final authorization: a non-positive remaining whole-revert budget never spawns.
    const beforeSpawnLeft = remainingBudgetMs()
    if (beforeSpawnLeft !== null && beforeSpawnLeft <= 0) {
      failBeforeSpawn('最终授权后、启动 p4 命令前整次预算已用尽：没有发命令；内容已退回，文件还开着', { stopKind: 'timeout' })
      continue
    }
    let answer = null
    let commandError = null
    let spawned = false
    // A strict write command is only settled on the same process's `close` event. The command timeout is
    // min(its own budget, the whole revert's remaining budget); after the kill the await waits for that
    // close at most until the same whole-revert deadline (zero remaining -> immediate unknown). No
    // added 1s/5s grace. Direct callers without a deadline keep the explicit closeWaitMs/default grace.
    const noDeadlineCloseWaitMs = Number.isFinite(settings?.timeoutMs) && settings.timeoutMs > 0
      ? Math.max(1000, Math.min(30000, Math.floor(settings.timeoutMs)))
      : 5000
    try {
      answer = await runP4(settings, ['revert', '-k', '-c', String(plan.number), rel], {
        onSpawn: () => { spawned = true },
        strictClose: true,
        ...(beforeSpawnLeft !== null ? { deadline } : { closeWaitMs: noDeadlineCloseWaitMs })
      })
    } catch (error) {
      commandError = error
      if (error?.spawned === true) spawned = true
    }
    if (spawned !== true) {
      // The spawn itself never happened: only now may the caller record "not sent" and clear the intent
      // in one journal version, never as a sent/unknown command.
      failBeforeSpawn(`p4 命令没有启动（${reasonOf(commandError)}）：没有发命令；内容已退回，文件还开着`,
        commandError?.timedOut === true ? { stopKind: 'timeout' } : {})
      continue
    }
    commandSent = true
    if (commandError !== null) {
      if (commandError.closed !== true) {
        // No close of the same process was observed: the command may have reached the server and its
        // result is unknown. Do not read opened as a conclusion and do not send the next item. The
        // intent stays and the caller keeps the occupation.
        stopped = true
        pushResult({
          rel,
          outcome: 'local-only',
          commandSent: true,
          noClose: true,
          reason: `revert -k 命令没有等到同一进程 close（${reasonOf(commandError)}）：是否生效未知，不读 opened 当结论，也不发下一项；未结意图保留`
        })
        continue
      }
      // A close was observed but the process timed out/exited abnormally. Even with close, zero remaining
      // whole-revert budget forbids a business read-back; record the safe incident/unknown instead.
      const afterCloseLeft = remainingBudgetMs()
      if (afterCloseLeft !== null && afterCloseLeft <= 0) {
        stopped = true
        pushResult({
          rel,
          outcome: 'local-only',
          commandSent: true,
          noReadback: true,
          reason: `revert -k 命令已 close 但异常（${reasonOf(commandError)}），且整次预算已用尽：不读回 opened，按未知停；未结意图保留`
        })
        continue
      }
      // The process closed abnormally with budget left: read the server again; a read-back that proves
      // the file is gone records the result, but the stopped answer still interrupts the revert.
      const after = await openedState(rel, plan.number, '命令异常后')
      stopped = true
      if (after.known && after.gone === true) {
        notes.push(`${rel} 的 revert 命令没有正常返回（已 close），重读服务端后确认它已经不在任何 CL 里`)
        pushResult({ rel, outcome: 'full', commandSent: true, reason: '命令异常结束（已 close），重读服务端后确认已解除打开状态' })
      } else {
        const where = !after.known
          ? '读不出状态'
          : (after.elsewhere !== null ? `它开在 CL ${String(after.elsewhere)} 里` : '文件还开着')
        pushResult({
          rel,
          outcome: 'local-only',
          commandSent: true,
          reason: `revert -k 失败（${reasonOf(commandError)}）；重读服务端后${where}，没有重放`
        })
      }
      continue
    }
    // The command exited 0 and closed, but if the whole-revert budget is exhausted no business read-back
    // is opened: record unknown and keep the intent/occupation for a later trusted recovery.
    const afterSuccessLeft = remainingBudgetMs()
    if (afterSuccessLeft !== null && afterSuccessLeft <= 0) {
      stopped = true
      pushResult({
        rel,
        outcome: 'local-only',
        commandSent: true,
        noReadback: true,
        reason: '命令成功退出（已 close），但整次预算已用尽：不读回 opened，按未知停；未结意图保留'
      })
      continue
    }
    // A command that exited 0 and still wrote to standard error does not say what the server did:
    // only the read-back decides, and it has to be a read this product can prove.
    const noisy = String(answer?.stderr ?? '').trim() !== ''
    const said = noisy ? '命令成功退出但写了标准错误，' : '命令成功退出，但'
    const after = await openedState(rel, plan.number, '命令后')
    if (!after.known) {
      stopped = true
      pushResult({
        rel,
        outcome: 'local-only',
        reason: `${said}重读服务端失败（${after.problems.join('；')}）：文件状态未知，没有重放`
      })
      continue
    }
    if (after.open === true) {
      stopped = true
      pushResult({
        rel,
        outcome: 'local-only',
        reason: `${said}重读服务端后文件还在这个 CL 里：内容已退回，文件还开着`
      })
      continue
    }
    if (after.gone !== true) {
      // Open in a changelist this plan does not own: the command did not drop the open state, and
      // recording a full revert here would write a partial result down as a success.
      stopped = true
      pushResult({
        rel,
        outcome: 'local-only',
        reason: `${said}重读服务端后这个文件开在 CL ${String(after.elsewhere)} 里：不是这次解除的，文件还开着`
      })
      continue
    }
    // The command is only the whole answer when the module ownership did not move while it ran.
    let ownAfter
    try {
      ownAfter = await ownershipOf(rel)
    } catch (error) {
      stopped = true
      pushResult({ rel, outcome: 'local-only', reason: `命令之后模块权属读不出来（${reasonOf(error)}）：按未知处理` })
      continue
    }
    if (String(ownAfter?.number ?? '') !== String(plan.number) || ownAfter?.owned !== true) {
      stopped = true
      notes.push(`${rel} 的 revert 命令执行期间模块里的 CL 权属变了，结果按未知处理`)
      pushResult({ rel, outcome: 'local-only', reason: '命令执行期间模块里的 CL 权属变了：结果按未知处理' })
      continue
    }
    if (noisy) notes.push(`${rel} 的 revert 命令成功退出但写了标准错误：结果按重读到的服务端状态记`)
    pushResult({ rel, outcome: 'full', reason: '已解除打开状态，重读服务端确认' })
  }

  return {
    ok: results.every((item) => item.outcome === 'full' || item.outcome === 'kept-open'),
    stopped,
    clNumber,
    items: results,
    notes,
    keepHold: results.some((item) => item.noClose === true || item.noReadback === true || item.intentWriteFailed === true)
  }
}

/**
 * The pre-change P4 record of one Slice in one workspace, or null when there is none.
 *
 * The record lives under the Slice's own key, so a later Slice of the same workspace can never
 * overwrite what an earlier one saw before it started.
 * @param module - module document
 * @param workspaceName - workspace name used by `module.cls`
 * @param sliceId - Slice id
 * @returns the record, or null
 */
export function p4BaselineRecordOf(module, workspaceName, sliceId) {
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  const record = isPlainObject(cls[workspaceName]) ? cls[workspaceName] : null
  const store = isPlainObject(record?.p4Baseline) ? record.p4Baseline : null
  const slices = isPlainObject(store?.slices) ? store.slices : {}
  const entry = slices[String(sliceId)]
  return isPlainObject(entry) ? entry : null
}

/**
 * Whether the baseline of one Slice proves that `rel` was not open before that Slice started.
 *
 * This is the interface a revert needs: without a record for this very Slice the answer stays
 * `known: false`, and an unknown answer never allows an open state to be dropped.
 * @param module - module document
 * @param workspaceName - workspace name used by `module.cls`
 * @param sliceId - Slice id
 * @param rel - workspace-relative path
 * @returns `{ known, opened }`
 */
export function p4BaselineOpenedStateOf(module, workspaceName, sliceId, rel) {
  const entry = p4BaselineRecordOf(module, workspaceName, sliceId)
  if (entry === null || !Array.isArray(entry.opened)) return { known: false, opened: false }
  // An empty table that was never proven to be the server's own "nothing is open" answer proves nothing
  // about any single file: the read may simply not have recognized the rows it was given.
  const proof = textOf(entry.emptyProof)
  if (proof !== 'records' && proof !== 'explicit') return { known: false, opened: false }
  const wanted = toSlash(String(rel ?? ''))
  return { known: true, opened: entry.opened.some((item) => toSlash(String(item?.rel ?? '')) === wanted) }
}

/**
 * The changelist one workspace pre-registered for the module, or null when there is none.
 *
 * The explicit form lives at `module.cls[workspace].preRegistered` (a binding produced by
 * `verifyP4PendingCl`) together with `module.cls[workspace].number`. A plain integer `number` of the
 * older shape is still reported with `source: 'number'` so a caller can diagnose it, but it is not an
 * explicit pre-registration: `qualifyP4Workspace` refuses it and requires the full binding. A
 * `preRegistered` record whose number disagrees with `number` carries `consistent: false` and is
 * refused by qualification as well.
 * @param module - module document
 * @param workspaceName - workspace name used by `module.cls`
 * @returns `{ number, source, binding, consistent }` or null
 */
export function preRegisteredClOf(module, workspaceName) {
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  const entry = isPlainObject(cls[workspaceName]) ? cls[workspaceName] : null
  if (entry === null) return null
  const number = Number.isInteger(entry.number) && entry.number > 0 ? entry.number : null
  const binding = isPlainObject(entry.preRegistered) ? entry.preRegistered : null
  if (binding !== null) {
    const bound = Number.isInteger(binding.number) && binding.number > 0 ? binding.number : null
    return {
      number: bound ?? number,
      source: 'preRegistered',
      binding,
      consistent: bound !== null && number === bound
    }
  }
  if (number !== null) return { number, source: 'number', binding: null, consistent: true }
  return null
}

/** The problems that keep a stored registration binding from being the live identity and mapping. */
function registrationBindingProblems(binding, { number, anchors, identity }) {
  if (!isPlainObject(binding)) return ['预登记绑定不是一个对象：绑定内容读不出来']
  const problems = []
  if (binding.number !== number) {
    problems.push(`预登记绑定记的 CL 是 ${String(binding.number ?? '没写')}，不是 ${number}`)
  }
  const savedAnchors = isPlainObject(binding.anchors) ? binding.anchors : {}
  for (const key of ANCHOR_KEYS) {
    if (textOf(savedAnchors[key]) !== textOf(anchors[key])) {
      problems.push(`预登记时的 p4.${key} 是 ${textOf(savedAnchors[key]) || '没写'}，现在是 ${textOf(anchors[key]) || '没写'}`)
    }
  }
  const savedIdentity = isPlainObject(binding.identity) ? binding.identity : null
  problems.push(...identityProblemsOf(savedIdentity, identity, '预登记时', '这次'))
  if (textOf(binding.mappingDigest) !== '' && textOf(binding.mappingDigest) !== textOf(identity?.mappingDigest)) {
    problems.push(`预登记时绑定的映射摘要 ${textOf(binding.mappingDigest)} 和这次核实的 ${textOf(identity?.mappingDigest) || '没写'} 不一样`)
  }
  return problems
}

/**
 * Problems that keep one frozen P4 check attribution from being the same explicitly pre-registered
 * delivery the module still holds.
 *
 * Used only by the registration mode of `assertP4DeliveryStillIntact`: the frozen check record has to
 * name the very CL the module explicitly pre-registered (`module.cls.<ws>.preRegistered.number`, equal
 * to `module.cls.<ws>.number`), the binding has to be complete, and the recorded anchors / identity /
 * View mapping digest have to equal the binding's. An empty / changed number, a bare legacy `number`
 * without the explicit binding, or a stale binding is refused instead of being guessed into a submit.
 * @param options - `{ module, workspaceName, recorded }`; `recorded` is the attribution a check stored
 * @returns problems, one sentence each; empty only when the binding matches the frozen record
 */
export function submittedRegistrationBindingProblems({ module, workspaceName = '', recorded = null } = {}) {
  const name = String(workspaceName ?? '')
  const left = isPlainObject(recorded) ? recorded : null
  if (left === null) return ['上一次检查没有记下 P4 归属：不能按已提交判断']
  const leftCls = isPlainObject(left.cls) ? left.cls : null
  const numberText = leftCls === null ? '' : textOf(leftCls.number)
  if (!/^[1-9]\d*$/.test(numberText)) return ['上一次检查没有记下明确的 CL 号：不能按已提交判断']
  const registration = preRegisteredClOf(module, name)
  if (registration === null || registration.source !== 'preRegistered' || registration.binding === null) {
    return [`工作区 ${name} 没有显式预登记的 CL 绑定（module.cls.${name}.preRegistered）：不能证明同一预登记 CL 已提交`]
  }
  const problems = []
  if (registration.consistent !== true) {
    problems.push(`module.cls.${name}.preRegistered.number 与 module.cls.${name}.number 不一致或缺失`)
  }
  if (registration.number === null) {
    problems.push(`module.cls.${name}.preRegistered.number 不是正整数：缺号或格式不认`)
  } else if (String(registration.number) !== numberText) {
    problems.push(`冻结检查记录的是 CL ${numberText}，和模块预登记的 CL ${registration.number} 不是同一个：不换号猜已提交`)
  }
  const anchors = isPlainObject(left.anchors) ? left.anchors : null
  const identity = isPlainObject(left.identity) ? left.identity : null
  if (anchors === null) problems.push('上一次检查没有记下 P4 身份锚点：不能按已提交判断')
  if (identity === null) problems.push('上一次检查没有记下 P4 身份与映射：不能按已提交判断')
  if (anchors !== null && identity !== null) {
    problems.push(...registrationBindingProblems(registration.binding, {
      number: registration.number, anchors, identity
    }))
  }
  return problems
}

/** Every file of a changelist has to be an unambiguous depot path mapped inside the workspace root. */
function clFilesMappingProblems(files, identity, root) {
  const problems = []
  const rules = mappingRulesOf(identity)
  const seen = new Set()
  for (const raw of Array.isArray(files) ? files : []) {
    const depot = textOf(raw)
    if (depot === '' || !depot.startsWith('//') || depot.slice(2).startsWith('/') || !relativeSegmentsOk(depot.slice(2))) {
      problems.push(`CL 的 Files 条目 ${depot === '' ? '（空）' : depot} 不是明确的 depot 文件路径`)
      continue
    }
    if (seen.has(depot)) {
      problems.push(`CL 的 Files 里 ${depot} 出现了两次`)
      continue
    }
    seen.add(depot)
    const matches = rules.filter((rule) => ruleMatchesDepot(rule, depot))
    if (matches.length === 0) {
      problems.push(`CL 的文件 ${depot} 不在客户端 View 的任何一条映射里`)
      continue
    }
    if (matches.length > 1) {
      problems.push(`CL 的文件 ${depot} 同时匹配多条 View 映射：映射不唯一`)
      continue
    }
    const clientRel = clientRelForDepot(matches[0], depot)
    if (clientRel === null || clientRel === '') {
      problems.push(`CL 的文件 ${depot} 不能经 View 映到工作区里的一个文件`)
      continue
    }
    const full = `${String(identity.clientRoot).replace(/\/+$/, '')}/${clientRel}`
    const rel = relativeInside(full, root)
    if (rel === null || rel === '') {
      problems.push(`CL 的文件 ${depot} 按 View 映到 ${full}，不在工作区根 ${root} 里（根外映射）`)
    }
  }
  return problems
}

/** Opened records of the workspace whose real owner is not this workspace's own user@client. */
function openedOwnershipProblems(opened, anchors) {
  const problems = []
  for (const item of Array.isArray(opened?.records) ? opened.records : []) {
    if (item.owner === null || item.owner === undefined) continue
    if (item.owner.user !== anchors.user || item.owner.client !== anchors.client) {
      problems.push(`${item.rel} 的 opened 实际拥有者是 ${item.owner.user}@${item.owner.client}，`
        + `不是工作区的 ${anchors.user}@${anchors.client}`)
    }
  }
  return problems
}

/** The live pending-changelist facts one pre-registered CL number has to satisfy, item by item. */
async function pendingRegistrationProblems({
  number, identityResult, opened, settings, workspace, trusted = {}, module = null, workspaceName = '', moduleDir = ''
}) {
  const problems = []
  const anchors = identityResult.anchors
  const identity = identityResult.identity
  const key = String(number)
  const authProblem = await authorizeTrustedOf(trusted, {
    operation: 'read', commands: ['change -o'], workspace, workspaceName, module, moduleDir, anchors
  })
  if (authProblem !== null) return [authProblem]
  const record = await readChangeRecord(settings, number)
  if (record.ok !== true) {
    return [`读不出预登记 CL ${key} 的表单：${String(record.reason ?? '原因不明')}`]
  }
  if (record.status !== 'pending') problems.push(`预登记 CL ${key} 的状态是 ${record.status}，不是 pending`)
  if (record.client !== anchors.client) {
    problems.push(`预登记 CL ${key} 的 Client 是 ${record.client}，不是工作区记录里的 ${anchors.client}`)
  }
  if (record.user !== anchors.user) {
    problems.push(`预登记 CL ${key} 的 User 是 ${record.user}，不是工作区记录里的 ${anchors.user}`)
  }
  problems.push(...clFilesMappingProblems(record.files, identity, textOf(workspace?.root)))
  for (const item of opened.records) {
    if (item.change !== key) continue
    if (!record.files.includes(item.depotFile)) {
      problems.push(`${item.depotFile} 开在 CL ${key} 里，但预登记 CL 表单的 Files 没有它`)
    }
    if (item.owner !== null && item.owner !== undefined
      && (item.owner.user !== anchors.user || item.owner.client !== anchors.client)) {
      problems.push(`${item.depotFile} 在 CL ${key} 里的实际拥有者是 ${item.owner.user}@${item.owner.client}，`
        + `不是 ${anchors.user}@${anchors.client}`)
    }
  }
  for (const depot of record.files) {
    const hit = opened.records.find((item) => item.depotFile === depot && item.change === key)
    if (hit === undefined) {
      problems.push(`预登记 CL ${key} 的 Files 里有 ${depot}，但 opened 表里没有它开在这个 CL 的记录`)
    }
  }
  return problems
}

/** Whether two workspace records name the same P4 workspace, root and identity anchors. */
function sameP4Workspace(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  if (left.vcs !== 'p4' || right.vcs !== 'p4') return false
  if (pathKey(left.root) !== pathKey(right.root)) return false
  const a = anchorsOf(left)
  const b = anchorsOf(right)
  return ANCHOR_KEYS.every((key) => a[key] === b[key])
}

/**
 * Verify a proposed pre-registration number for one module workspace, read-only.
 *
 * This is the library side of the explicit P4 pending-CL pre-registration entry: the caller hands
 * in the number and the module/workspace it belongs to; the server's own answers have to show the
 * declared identity, the real root, the View mapping, a pending CL owned by that same user@client,
 * every file of the CL mapped inside the workspace root and present in `opened` in that very CL.
 * Nothing is created, re-described, moved or submitted; a missing/invalid number, the default CL or
 * another user's CL is refused. On success `registration` can be stored as
 * `module.cls[workspaceName].preRegistered` (with `number` also written to `cls[workspaceName].number`).
 * @param options - `{ module, workspaceName, number, workspace, settings, trusted, at, moduleDir?, agent?, rootId?, allowAsk? }`;
 *   `allowAsk: true` is only for the first read outside the module lock; every in-lock / final recheck
 *   omits it (verify only, never asks the user)
 * @returns `{ ok, problems, registration }`
 */
export async function verifyP4PendingCl({
  module = null, workspaceName = '', number = null, workspace = null, settings: rawSettings = null,
  trusted = {}, at = null, moduleDir = '', agent = null, rootId = '', allowAsk = false
} = {}) {
  const name = String(workspaceName ?? '')
  if (!isPlainObject(module) || !isPlainObject(module?.workspaces?.[name])) {
    return { ok: false, problems: [`模块记录里没有登记工作区 ${name === '' ? '（空）' : name}：预登记必须落到一个已登记的 P4 工作区`], registration: null }
  }
  const recorded = module.workspaces[name]
  if (recorded.vcs !== 'p4') {
    return { ok: false, problems: [`工作区 ${name} 是 ${String(recorded.vcs ?? '没写')}，不是 P4 工作区：不能预登记 P4 CL`], registration: null }
  }
  if (workspace !== null && workspace !== recorded && !sameP4Workspace(recorded, workspace)) {
    return { ok: false, problems: [`提交的工作区 ${name} 和模块记录的 P4 工作区不是同一个（root 或 p4 锚点不一致）`], registration: null }
  }
  if (!Number.isInteger(number) || number <= 0) {
    return { ok: false, problems: [`预登记的 CL 号 ${number === null || number === undefined ? '（缺号）' : String(number)} 不是明确的正整数：默认 CL、空号或字符串都不认`], registration: null }
  }
  // The candidate number is the CL this approval is for, even before it is written into module.cls:
  // the controlled read-only prompt must show and bind that exact number, never a null CL.
  const bound = boundTrustedOf(trusted, {
    workspace: recorded, workspaceName: name, module, moduleDir, agent, rootId,
    cl: number, allowEnsure: allowAsk === true
  })
  if (bound === null) {
    return { ok: false, problems: ['P4 受信端口不能绑定到这次工作区：没有发任何命令，不能预登记'], registration: null }
  }
  trusted = bound
  const settings = budgetSettings(rawSettings ?? p4Settings(recorded), trusted)
  const identityResult = await readP4Identity({
    workspace: recorded, settings, trusted, module, workspaceName: name, moduleDir, agent, rootId
  })
  if (!identityResult.ok) return { ok: false, problems: [...identityResult.problems], registration: null }
  const opened = await resolveOpened({
    workspace: recorded, settings, trusted, identityResult, module, workspaceName: name, moduleDir, agent, rootId
  })
  const problems = opened.ok ? [] : [...opened.problems]
  if (opened.ok) {
    if (opened.records.length === 0 && opened.emptyProof !== 'explicit') {
      problems.push('P4 的打开表是空的，但没有被证明是服务端明确说没有打开的文件：不能据此核对预登记 CL 的归属')
    }
    problems.push(...await pendingRegistrationProblems({
      number, identityResult, opened, settings, workspace: recorded, trusted, module, workspaceName: name, moduleDir
    }))
    problems.push(...openedOwnershipProblems(opened, identityResult.anchors))
  }
  if (problems.length > 0) return { ok: false, problems, registration: null }
  const identity = identityResult.identity
  const registration = {
    number,
    anchors: { ...identityResult.anchors },
    identity: {
      ...identity,
      mapping: { rules: identity.mapping.rules.map((rule) => ({ ...rule })), digest: identity.mapping.digest }
    },
    mappingDigest: identity.mappingDigest,
    verifiedAt: typeof at === 'string' && at !== '' ? at : null
  }
  return { ok: true, problems: [], registration }
}

/**
 * Qualify one P4 workspace area read-only, with per-question checks for mixed-project evidence.
 *
 * It is the single strict entry for "may this P4 area take part in the delivery exercise at all":
 * the injected absolute client and trusted binary pin (`binary`), server/user/client/real root/
 * charset/case rule/effective identity (`identity`), the client View mapping (`mapping`), the
 * explicitly pre-registered pending CL and its item-level mapping/opening binding (`preRegisteredCl`),
 * and the opened table with real owners (`opened`). Only a complete `cls[workspace].preRegistered`
 * binding written by the explicit entry counts: a bare `cls[workspace].number` left by an older
 * automatic path is not an explicit pre-registration and is refused. It sends only the read-only
 * commands `info`, `opened`, `change -o` and `client -o`; it never creates, re-describes or moves a
 * CL or a file.
 * @param options - `{ module, workspaceName, workspace, settings, trusted, moduleDir?, agent?, rootId?, allowAsk? }`;
 *   `allowAsk: true` is only for a first read that a caller proved runs outside the module lock; every
 *   in-lock / status / final check omits it and can only verify an already persisted approval
 * @returns `{ ok, problems, checks, anchors, identity, mappingDigest, registration, snapshot }`
 */
export async function qualifyP4Workspace({
  module = null, workspaceName = '', workspace = null, settings: rawSettings = null, trusted = {},
  moduleDir = '', agent = null, rootId = '', allowAsk = false
} = {}) {
  const name = String(workspaceName ?? '')
  const ws = workspace ?? (isPlainObject(module?.workspaces) ? module.workspaces[name] : null)
  const checks = []
  const problems = []
  const record = (id, stageProblems, okOverride = null) => {
    const list = Array.isArray(stageProblems) ? stageProblems.filter((item) => typeof item === 'string' && item !== '') : []
    const ok = okOverride === null ? list.length === 0 : okOverride
    checks.push({ id, ok, detail: ok ? '通过' : (list.join('；') || '未通过') })
    if (!ok) problems.push(...list)
    return ok
  }
  if (!isPlainObject(ws)) {
    const detail = `没有登记工作区 ${name === '' ? '（空）' : name}：没有可核验的 P4 工作区`
    checks.push({ id: 'binary', ok: false, detail }, ...['identity', 'mapping', 'preRegisteredCl', 'opened']
      .map((id) => ({ id, ok: false, detail })))
    problems.push(detail)
    return {
      ok: false, problems, checks, anchors: null, identity: null, mappingDigest: null,
      registration: null, snapshot: null
    }
  }
  if (ws.vcs !== 'p4') {
    const detail = `工作区 ${name} 是 ${String(ws.vcs ?? '没写')}，不是 P4 工作区`
    checks.push({ id: 'binary', ok: false, detail }, ...['identity', 'mapping', 'preRegisteredCl', 'opened']
      .map((id) => ({ id, ok: false, detail })))
    problems.push(detail)
    return {
      ok: false, problems, checks, anchors: null, identity: null, mappingDigest: null,
      registration: null, snapshot: null
    }
  }
  if (workspace !== null && isPlainObject(module?.workspaces?.[name])
    && !sameP4Workspace(module.workspaces[name], workspace)) {
    const detail = `提交的工作区 ${name} 和模块记录的 P4 工作区不是同一个（root 或 p4 锚点不一致）`
    checks.push({ id: 'preRegisteredCl', ok: false, detail })
    problems.push(detail)
    return {
      ok: false, problems, checks, anchors: null, identity: null, mappingDigest: null,
      registration: null, snapshot: null
    }
  }
  let registration = null
  const preProblems = []
  if (!isPlainObject(module)) {
    preProblems.push('没有给出模块记录：核不了预登记的 pending CL')
  } else {
    registration = preRegisteredClOf(module, name)
    if (registration === null) {
      preProblems.push(`工作区 ${name} 没有显式预登记的 pending CL 绑定（module.cls.${name}.preRegistered）：`
        + '须由受信预登记入口核验后写入，不手改 module.json，也不拿缺号或旧路自动建出的 CL 代用')
    } else if (registration.source !== 'preRegistered' || registration.binding === null) {
      preProblems.push(`工作区 ${name} 只有旧的裸 cls.${name}.number=${String(registration.number ?? '没写')}，`
        + '没有显式预登记入口写下的 preRegistered 绑定：旧普通 CL 不得代用')
    } else {
      if (registration.number === null) preProblems.push(`module.cls.${name}.preRegistered.number 不是正整数：缺号或格式不认`)
      if (registration.consistent === false) {
        preProblems.push(`module.cls.${name}.preRegistered.number 与 module.cls.${name}.number 不一致或缺失`)
      }
    }
  }
  // A missing or malformed explicit pre-registration is knowable before any server question: stop
  // here so no P4 command is sent at all (the same earliest-stage rule the area gate applies).
  if (preProblems.length > 0) {
    const detail = `未发 P4 命令：${preProblems.join('；')}`
    checks.push(
      { id: 'binary', ok: false, detail }, { id: 'identity', ok: false, detail },
      { id: 'mapping', ok: false, detail }, { id: 'preRegisteredCl', ok: false, detail: preProblems.join('；') },
      { id: 'opened', ok: false, detail }
    )
    problems.push(...preProblems)
    return {
      ok: false, problems, checks, anchors: anchorsOf(ws), identity: null, mappingDigest: null,
      registration, snapshot: null
    }
  }
  const bound = boundTrustedOf(trusted, {
    workspace: ws, workspaceName: name, module, moduleDir, agent, rootId,
    cl: registration?.number ?? null, allowEnsure: allowAsk === true
  })
  if (bound === null) {
    const detail = 'P4 受信端口不能绑定到这次工作区：没有发任何命令'
    checks.push(
      { id: 'binary', ok: false, detail }, { id: 'identity', ok: false, detail },
      { id: 'mapping', ok: false, detail }, { id: 'preRegisteredCl', ok: false, detail },
      { id: 'opened', ok: false, detail }
    )
    problems.push(detail)
    return {
      ok: false, problems, checks, anchors: anchorsOf(ws), identity: null, mappingDigest: null,
      registration, snapshot: null
    }
  }
  trusted = bound
  const settings = budgetSettings(rawSettings ?? p4Settings(ws), trusted)
  const identityResult = await readP4Identity({
    workspace: ws, settings, trusted, module, workspaceName: name, moduleDir, agent, rootId
  })
  const stages = isPlainObject(identityResult.stages) ? identityResult.stages : { binary: [], identity: [], mapping: [] }
  record('binary', stages.binary)
  record('identity', stages.identity)
  if (identityResult.ok) {
    record('mapping', stages.mapping)
  } else {
    record('mapping', stages.mapping.length > 0 ? stages.mapping : ['身份未核实，映射规则未核对'], false)
  }

  let opened = null
  let snapshot = null
  const openedProblems = []
  if (identityResult.ok) {
    opened = await resolveOpened({
      workspace: ws, settings, trusted, identityResult, module, workspaceName: name, moduleDir, agent, rootId
    })
    if (!opened.ok) openedProblems.push(...opened.problems)
    if (opened.records.length === 0 && opened.emptyProof !== 'explicit') {
      openedProblems.push('P4 的打开表是空的，但没有被证明是服务端明确说没有打开的文件')
    }
    openedProblems.push(...openedOwnershipProblems(opened, identityResult.anchors))
    snapshot = {
      ok: opened.ok,
      problems: opened.problems,
      anchors: opened.anchors,
      identity: opened.identity,
      mappingDigest: opened.identity?.mappingDigest ?? null,
      emptyProof: opened.emptyProof,
      opened: opened.records.map((item) => ({
        rel: item.rel,
        depotFile: item.depotFile,
        clientFile: item.clientFile,
        action: item.action,
        change: item.change,
        owner: item.owner ?? null
      }))
    }
  } else {
    openedProblems.push('身份或映射未核实，打开表没有核对')
  }

  if (registration !== null && registration.number !== null && identityResult.ok) {
    if (registration.binding !== null) {
      preProblems.push(...registrationBindingProblems(registration.binding, {
        number: registration.number, anchors: identityResult.anchors, identity: identityResult.identity
      }))
    }
    if (opened !== null && opened.ok) {
      preProblems.push(...await pendingRegistrationProblems({
        number: registration.number, identityResult, opened, settings, workspace: ws, trusted,
        module, workspaceName: name, moduleDir
      }))
    } else {
      preProblems.push('打开表未核实，不能核对预登记 CL 的逐项文件归属')
    }
  }
  record('preRegisteredCl', preProblems)
  record('opened', openedProblems)
  return {
    ok: problems.length === 0,
    problems,
    checks,
    anchors: identityResult.anchors,
    identity: identityResult.identity,
    mappingDigest: identityResult.identity?.mappingDigest ?? null,
    registration,
    snapshot
  }
}
