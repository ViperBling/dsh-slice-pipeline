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
 * `change -o`, `print -q <path>#have` and `revert -k -c <n> <file>`), and nothing in this file writes
 * to a server except the one `revert -k -c` command the caller asks for.
 */

import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { toSlash } from './fs-utils.js'
import { decodeClientPath, parseZtag, p4OpenedRecords, readChangeRecord, readP4HaveBytes, runP4 } from './p4.js'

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
 * injected, and every identity anchor has to travel on the command line.
 * @param settings - value from `p4Settings`
 * @returns a Chinese sentence, or null
 */
export function settingsProblem(settings) {
  if (!isPlainObject(settings)) return '没有给出 p4 命令设置'
  const bin = textOf(settings.bin)
  if (bin === '' || !isAbsolute(bin)) {
    return `p4 命令不是明确注入的绝对路径（${bin === '' ? '没写' : bin}）：严格读取不回退到 PATH 上的 p4`
  }
  const globals = Array.isArray(settings.globalArgs) ? settings.globalArgs : []
  for (const key of ANCHOR_KEYS) {
    if (!globals.includes(ANCHOR_FLAGS[key])) {
      return `p4 命令没有带显式的 ${ANCHOR_FLAGS[key]}（${key}）：严格读取不能确定这次命令用的是哪个身份`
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
 * Three independent answers have to agree: the record has to name its anchors explicitly, the command
 * has to be an injected absolute binary that carries them, and the server has to answer with this
 * client, this user, the unicode mode, a root that really covers the workspace root and at least one
 * field that echoes the declared server address.
 * @param options - `{ workspace, settings }`
 * @returns `{ ok, problems, anchors, identity }`; `identity` is null unless `ok`
 */
export async function readP4Identity({ workspace, settings, trusted = {} }) {
  const anchors = anchorsOf(workspace)
  const problems = []
  for (const key of ANCHOR_KEYS) {
    if (anchors[key] === '') {
      problems.push(`工作区记录里没有显式的 p4.${key}：严格读取不能确定这次命令用的是哪个身份`)
    }
  }
  const root = textOf(workspace?.root)
  if (root === '') problems.push('工作区记录里没有 root')
  const settingsProblemText = settingsProblem(settings)
  if (settingsProblemText !== null) problems.push(settingsProblemText)
  if (problems.length > 0) return { ok: false, problems, anchors, identity: null }

  // The trusted parser is part of what makes this read strict, so it is asked for before the first
  // command: a call that cannot name the identity of the answer may not send a single command.
  // "Some field happens to equal the declared address" proves nothing about which server answered.
  if (typeof trusted?.identity !== 'function') {
    return {
      ok: false,
      problems: ['没有受信的身份解析器：p4 info 里服务端、用户、字符集和大小写规则的字段名这一版不能自己猜，严格读取拒绝'],
      anchors,
      identity: null
    }
  }

  let answer
  try {
    answer = await runP4(settings, ['-ztag', 'info'])
  } catch (error) {
    return { ok: false, problems: [`读 p4 info 失败：${reasonOf(error)}`], anchors, identity: null }
  }
  if (String(answer.stderr ?? '').trim() !== '') {
    return {
      ok: false,
      problems: ['p4 info 成功退出时还写了标准错误：不能把这份身份当成有效结果'],
      anchors,
      identity: null
    }
  }
  let named = null
  try {
    named = trusted.identity({ stdout: String(answer.stdout ?? ''), stderr: String(answer.stderr ?? '') })
  } catch (error) {
    return { ok: false, problems: [`受信的身份解析器失败：${reasonOf(error)}`], anchors, identity: null }
  }
  if (!isPlainObject(named)) {
    return { ok: false, problems: ['受信的身份解析器没有给出身份：严格读取拒绝'], anchors, identity: null }
  }
  const identity = {
    server: textOf(named.server),
    user: textOf(named.user),
    client: textOf(named.client),
    clientRoot: toSlash(textOf(named.clientRoot)),
    unicode: textOf(named.unicode),
    charset: textOf(named.charset),
    caseRule: textOf(named.caseRule).toLowerCase()
  }
  const namedProblems = []
  if (identity.server === '') namedProblems.push('受信的身份解析器没有认出服务端地址：不能证明这就是声明的那个服务器')
  if (identity.user === '') namedProblems.push('受信的身份解析器没有认出用户：不能证明这次命令用的是谁的身份')
  if (identity.client === '') namedProblems.push('受信的身份解析器没有认出 client：不能证明这次命令用的是哪个工作区')
  if (identity.clientRoot === '') namedProblems.push('受信的身份解析器没有认出 client 根：不能证明真实根覆盖工作区')
  if (identity.unicode === '') namedProblems.push('受信的身份解析器没有认出 unicode 模式')
  if (identity.charset === '') namedProblems.push('受信的身份解析器没有认出字符集：字符规则未知')
  if (identity.caseRule === '') namedProblems.push('受信的身份解析器没有认出大小写规则：大小写规则未知')
  if (identity.server !== '' && identity.server !== anchors.port) {
    namedProblems.push(`这次命令连的服务端是 ${identity.server}，不是工作区记录里声明的 ${anchors.port}`)
  }
  if (identity.user !== '' && identity.user !== anchors.user) {
    namedProblems.push(`这次命令的用户是 ${identity.user}，不是工作区记录里的 ${anchors.user}`)
  }
  if (identity.client !== '' && identity.client !== anchors.client) {
    namedProblems.push(`这次命令的 client 是 ${identity.client}，不是工作区记录里的 ${anchors.client}`)
  }
  if (identity.unicode !== '' && identity.unicode.toLowerCase() !== 'enabled') {
    namedProblems.push(`这次命令的 unicode 是 ${identity.unicode}，不是 enabled`)
  }
  if (identity.charset !== '' && identity.charset !== anchors.charset) {
    namedProblems.push(`这次命令的字符集是 ${identity.charset}，不是工作区记录里声明的 ${anchors.charset}`)
  }
  if (identity.caseRule !== '' && !CASE_RULES.includes(identity.caseRule)) {
    namedProblems.push(`这次命令的大小写规则是 ${identity.caseRule}，不是 sensitive 或 insensitive`)
  }
  if (identity.clientRoot !== '' && !insideRoot(root, identity.clientRoot)) {
    namedProblems.push(`工作区根 ${root} 不在这次命令的 client 根 ${identity.clientRoot} 里`)
  }
  if (namedProblems.length > 0) return { ok: false, problems: namedProblems, anchors, identity: null }

  // The effective identity of this very command: the new-changelist form names the current client
  // and the user a new changelist would belong to.
  const effective = await readChangeRecord(settings, null)
  if (effective.ok !== true) {
    return {
      ok: false,
      problems: [`读不出这次命令的有效身份（change -o 新建表单）：${String(effective.reason ?? '原因不明')}`],
      anchors,
      identity: null
    }
  }
  if (effective.client !== identity.client || effective.user !== identity.user) {
    return {
      ok: false,
      problems: [`这次命令的有效身份是 ${effective.user}@${effective.client}，`
        + `不是这次命令自己报告的 ${identity.user}@${identity.client}`],
      anchors,
      identity: null
    }
  }
  return { ok: true, problems: [], anchors, identity }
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
  if (!clientFile.startsWith(prefix)) {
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
 * @param options - `{ workspace, settings, trusted }`
 * @returns `{ ok, problems, identity, anchors, records, byRel, byDepot, emptyProof }`
 */
export async function resolveOpened({ workspace, settings, trusted = {} }) {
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
  const identity = await readP4Identity({ workspace, settings, trusted })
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
 * @param options - `{ workspace, settings, changes, moduleCl, trusted }`; `changes` is
 *   `[{ status, path }]` from the two verified trees, `moduleCl` the changelist the module keeps for
 *   this workspace
 * @returns `{ ok, problems, identity, anchors, items, cls, emptyProof }`; `items` is
 *   `[{ rel, status, depotFile, clientFile, action, change }]` and `cls` the verified changelist
 */
export async function readP4Attribution({ workspace, settings, changes, moduleCl = null, trusted = {} }) {
  const opened = await resolveOpened({ workspace, settings, trusted })
  const problems = [...opened.problems]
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
      if (!/^\d+$/.test(record.change)) {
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
export async function readP4OpenedSnapshot({ workspace, settings, trusted = {} }) {
  const opened = await resolveOpened({ workspace, settings, trusted })
  return {
    ok: opened.ok,
    problems: opened.problems,
    anchors: opened.anchors,
    identity: opened.identity,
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
export async function proveP4SubmittedDelivery({ workspace, settings, recorded, trusted = {} }) {
  const left = isPlainObject(recorded) ? recorded : null
  if (left === null) return { ok: false, problems: ['上一次检查没有记下 P4 归属：不能按已提交判断'] }
  const leftCls = isPlainObject(left.cls) ? left.cls : null
  const number = leftCls === null ? '' : textOf(leftCls.number)
  if (!/^\d+$/.test(number)) {
    return { ok: false, problems: ['上一次检查没有记下明确的 CL 号：不能按已提交判断'] }
  }
  const leftItems = (Array.isArray(left.items) ? left.items : []).filter(isPlainObject)
  if (leftItems.length === 0) {
    return { ok: false, problems: ['上一次检查没有记下任何归属条目：不能按已提交判断'] }
  }
  const opened = await resolveOpened({ workspace, settings, trusted })
  if (!opened.ok) return { ok: false, problems: [...opened.problems] }
  const problems = []
  const leftAnchors = isPlainObject(left.anchors) ? left.anchors : {}
  for (const key of ANCHOR_KEYS) {
    if (textOf(leftAnchors[key]) !== textOf(opened.anchors[key])) {
      problems.push(`身份锚点 p4.${key} 从 ${textOf(leftAnchors[key]) || '没写'} 变成了 ${textOf(opened.anchors[key]) || '没写'}`)
    }
  }
  const leftIdentity = isPlainObject(left.identity) ? left.identity : null
  const rightIdentity = isPlainObject(opened.identity) ? opened.identity : null
  if (leftIdentity === null || rightIdentity === null) {
    problems.push('上一次或这一次没有核实到这次命令的身份')
  } else {
    for (const field of ['server', 'user', 'client', 'clientRoot', 'unicode', 'charset', 'caseRule']) {
      if (textOf(leftIdentity[field]) !== textOf(rightIdentity[field])) {
        problems.push(`身份的 ${field} 从 ${textOf(leftIdentity[field]) || '没写'} 变成了 ${textOf(rightIdentity[field]) || '没写'}`)
      }
    }
  }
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
  for (const item of leftItems) {
    const depot = textOf(item.depotFile)
    if (depot === '') {
      problems.push('上次检查有一条归属没有 depot 文件：不能证明它随这个 CL 提交了')
      continue
    }
    if (!record.files.includes(depot)) {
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
  if (leftIdentity === null || rightIdentity === null) {
    problems.push('上一次或这一次没有核实到这次命令的身份')
  } else {
    for (const field of ['server', 'user', 'client', 'clientRoot', 'unicode', 'charset', 'caseRule']) {
      if (textOf(leftIdentity[field]) !== textOf(rightIdentity[field])) {
        problems.push(`身份的 ${field} 从 ${textOf(leftIdentity[field]) || '没写'} 变成了 ${textOf(rightIdentity[field]) || '没写'}`)
      }
    }
  }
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
  if (leftIdentity === null || rightIdentity === null) {
    problems.push('上一次或这一次没有核实到这次命令的身份')
  } else {
    for (const field of ['server', 'user', 'client', 'clientRoot', 'unicode', 'charset', 'caseRule']) {
      if (textOf(leftIdentity[field]) !== textOf(rightIdentity[field])) {
        problems.push(`身份的 ${field} 从 ${textOf(leftIdentity[field]) || '没写'} 变成了 ${textOf(rightIdentity[field]) || '没写'}`)
      }
    }
  }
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
 * @returns `{ ok, problems, plans, clNumber }`; `plans` is `[{ rel, status, decision, number,
 *   depotFile, clientFile, action, owner }]` and `decision` is `unopen` or `keep`
 */
export async function p4RevertPlan({
  workspace, settings, items, ownershipOf, baselineOf, recorded = null, trusted = {}
}) {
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
  return { ok: problems.length === 0, problems, plans, clNumber }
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
 * @param options - `{ workspace, settings, plans, ownershipOf, readLocal, beforeItem, trusted }`;
 *   `readLocal(rel)` answers `{ exists, bytes, error }`, `beforeItem({ rel, number })` answers
 *   `{ ok, reason }` or throws
 * @returns `{ ok, stopped, clNumber, items, notes }`; every item is `{ rel, outcome, reason }` with
 *   `outcome` one of `full`, `kept-open`, `local-only`; `ok` is true only when no item is `local-only`
 */
export async function p4RevertApply({
  workspace, settings, plans, ownershipOf, readLocal, beforeItem = null, trusted = {}
}) {
  const results = []
  const notes = []
  let stopped = false
  let clNumber = null
  const list = Array.isArray(plans) ? plans : []

  const openedState = async (rel, number) => {
    const opened = await resolveOpened({ workspace, settings, trusted })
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
    const opened = await resolveOpened({ workspace, settings, trusted })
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

  for (const plan of list) {
    const rel = plan.rel
    if (clNumber === null) clNumber = plan.number
    if (stopped) {
      results.push({
        rel,
        outcome: 'local-only',
        reason: '前一项没有完整退回，余下的不再写；这一项的内容已经随这次退回回到工作区，服务端打开状态没有动'
      })
      continue
    }
    if (plan.decision !== 'unopen') {
      results.push({
        rel,
        outcome: 'kept-open',
        reason: `主动保留打开状态：${plan.reason ?? '只退本片内容，保留打开状态'}；只退本片内容，这一项没有发命令`
      })
      continue
    }
    let own
    try {
      own = await ownershipOf(rel)
    } catch (error) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `模块权属读不出来（${reasonOf(error)}），没有发命令；内容已退回，服务端打开状态没有动`
      })
      continue
    }
    if (String(own?.number ?? '') !== String(plan.number) || own?.owned !== true || own?.remaining > 0) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: '模块里的 CL 权属在预检之后变了，没有发命令；内容已退回，服务端归属按未知处理'
      })
      continue
    }
    const before = await openedState(rel, plan.number)
    if (!before.known || before.open !== true) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: before.known
          ? '服务端现在说这个文件不在这个 CL 里了，没有发命令；内容已退回，服务端归属按未知处理'
          : `服务端映射读不出来（${before.problems.join('；')}），没有发命令；内容已退回，服务端状态未知`
      })
      continue
    }
    const have = await readP4HaveBytes(settings, rel, { trusted })
    const local = await readLocal(rel)
    if (local?.error !== null && local?.error !== undefined) {
      stopped = true
      results.push({ rel, outcome: 'local-only', reason: `读不出退回后的 ${rel}（${reasonOf(local.error)}）：文件还开着` })
      continue
    }
    if (have.state === 'failed') {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `读不到 ${rel} 的 #have 原始字节（${String(have.reason ?? '原因不明')}）：内容已退回，文件还开着`
      })
      continue
    }
    if (have.state === 'missing') {
      // Only a file this Slice added, whose reverse really removed it, may lose its open state without
      // a `#have` to compare with.
      if (plan.status !== 'A' || local?.exists !== false) {
        stopped = true
        results.push({
          rel,
          outcome: 'local-only',
          reason: `${rel} 在服务端明确没有 #have，但这不是本片新增并已移除的文件：不解除打开状态，文件还开着`
        })
        continue
      }
    } else if (local?.exists !== true || !Buffer.isBuffer(local.bytes) || !local.bytes.equals(have.bytes)) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `${rel} 退回后的字节和 #have 的原始字节对不上：不解除打开状态，文件还开着`
      })
      continue
    }
    // The caller's own proof that this action may still write at all, asked before the re-proof below
    // so a module version, a delivery state or a writer that moved while an earlier step was running
    // stops this command early.
    const early = await proveBeforeCommand(plan)
    if (early !== null) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `发命令前复核没过（${early}）：没有发命令；内容已退回，文件还开着`
      })
      continue
    }
    // Every asynchronous wait of this item is over: what the command rests on is read once more, so
    // a mapping, an owner, an action, a changelist or a byte that moved meanwhile stops this command
    // instead of being un-opened by it.
    const last = await verifyItemNow(plan, have)
    if (last.problem !== null) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `${last.problem}：没有发命令；内容已退回，文件还开着`
      })
      continue
    }
    // The re-proof above is a slow read of its own, so the caller's proof is asked once more right
    // here: a project authorization taken back while that read was answering stops this command too,
    // and the last thing before the command is that synchronous judgement.
    const late = await proveBeforeCommand(plan)
    if (late !== null) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `发命令前复核没过（${late}）：没有发命令；内容已退回，文件还开着`
      })
      continue
    }
    let answer = null
    try {
      answer = await runP4(settings, ['revert', '-k', '-c', String(plan.number), rel])
    } catch (error) {
      // The answer is unknown: read the server again instead of replaying the command.
      const after = await openedState(rel, plan.number)
      stopped = true
      if (after.known && after.gone === true) {
        notes.push(`${rel} 的 revert 命令没有正常返回，重读服务端后确认它已经不在任何 CL 里`)
        results.push({ rel, outcome: 'full', reason: '命令异常结束，重读服务端后确认已解除打开状态' })
      } else {
        const where = !after.known
          ? '读不出状态'
          : (after.elsewhere !== null ? `它开在 CL ${String(after.elsewhere)} 里` : '文件还开着')
        results.push({
          rel,
          outcome: 'local-only',
          reason: `revert -k 失败（${reasonOf(error)}）；重读服务端后${where}，没有重放`
        })
      }
      continue
    }
    // A command that exited 0 and still wrote to standard error does not say what the server did:
    // only the read-back decides, and it has to be a read this product can prove.
    const noisy = String(answer?.stderr ?? '').trim() !== ''
    const said = noisy ? '命令成功退出但写了标准错误，' : '命令成功退出，但'
    const after = await openedState(rel, plan.number)
    if (!after.known) {
      stopped = true
      results.push({
        rel,
        outcome: 'local-only',
        reason: `${said}重读服务端失败（${after.problems.join('；')}）：文件状态未知，没有重放`
      })
      continue
    }
    if (after.open === true) {
      stopped = true
      results.push({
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
      results.push({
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
      results.push({ rel, outcome: 'local-only', reason: `命令之后模块权属读不出来（${reasonOf(error)}）：按未知处理` })
      continue
    }
    if (String(ownAfter?.number ?? '') !== String(plan.number) || ownAfter?.owned !== true) {
      stopped = true
      notes.push(`${rel} 的 revert 命令执行期间模块里的 CL 权属变了，结果按未知处理`)
      results.push({ rel, outcome: 'local-only', reason: '命令执行期间模块里的 CL 权属变了：结果按未知处理' })
      continue
    }
    if (noisy) notes.push(`${rel} 的 revert 命令成功退出但写了标准错误：结果按重读到的服务端状态记`)
    results.push({ rel, outcome: 'full', reason: '已解除打开状态，重读服务端确认' })
  }

  return {
    ok: results.every((item) => item.outcome === 'full' || item.outcome === 'kept-open'),
    stopped,
    clNumber,
    items: results,
    notes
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
