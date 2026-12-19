/**
 * The receipt a built-in child agent hands back when it is done: one bare JSON object that names the
 * artifact file it wrote and the fingerprint of that file's bytes.
 *
 * Designer, Tasker and Reviewer all answer the same way, so one module owns the shape, the path rules
 * and the cross-checks against the artifact. `design-ingest`, `check` and `review-ingest` call this
 * instead of each keeping its own copy of the path and fingerprint checks.
 *
 * Nothing here trusts the reply: every field that can be compared with the disk is compared with the
 * disk, so a child that wrote an artifact, changed it afterwards, or copied the task book fingerprint
 * into the artifact field is refused with a sentence the Lead can act on.
 */

import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { isInside, pathKey, resolveAbsolute } from './fs-utils.js'

/** Every message this module throws starts with this prefix. */
const PREFIX = 'slice_module：'

/** Roles a built-in receipt may name. `lead` covers a Slice whose design step was waived. */
export const RECEIPT_ROLES = ['designer', 'tasker', 'reviewer', 'lead']

/** The fields every receipt carries, in the order the error text names them. */
export const RECEIPT_REQUIRED_FIELDS = ['status', 'role', 'artifactPath', 'artifactSha12', 'summary']

/** The two statuses a receipt may report. */
const RECEIPT_STATUSES = ['ok', 'blocked']

/** Twelve lowercase hex characters: the SHA-256 prefix of a file's bytes. */
const SHA12_PATTERN = /^[0-9a-f]{12}$/

/** Longest summary the contract allows, counted on the trimmed text. */
const SUMMARY_MAX = 500

/** Artifact keys that count as "here is why I am blocked". */
const BLOCKING_KEYS = [
  'scopeRequests', 'contractQuestions', 'assetRequests', 'questions', 'unverifiable', 'findings'
]

/** The artifact array a role's `questions` are compared with, first existing key wins. */
const QUESTION_KEYS = {
  designer: ['questions'],
  tasker: ['contractQuestions'],
  reviewer: ['questions', 'unverifiable'],
  lead: ['questions']
}

/** Review severities whose counts have to agree with the artifact. */
const SEVERITIES = ['red', 'yellow', 'green']

/** Throw a user-facing error. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A string that is not blank once trimmed. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Short fingerprint of one byte string. */
function sha12OfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 12)
}

/** The resolved real path of one entry, or its resolved path when it is not there. */
async function realPathOf(path) {
  const text = String(path ?? '')
  if (text === '') return ''
  try {
    return await realpath(text)
  } catch {
    return resolve(text)
  }
}

/** The bytes of one file, or a message naming the file and the reason it could not be read. */
async function readBytes(path, what) {
  try {
    return await readFile(path)
  } catch (error) {
    fail(`读不到${what} ${path}（${error?.code ?? error?.message ?? '未知错误'}）；`
      + '请确认子智能体真的写到了这个路径，并把完整绝对路径放进回执。')
  }
}

/**
 * The text of the "this is not a JSON object" refusal. The five required field names are in it, so the
 * Lead can forward one sentence and get a complete answer back instead of guessing what was missing.
 * @returns the user-facing sentence
 */
function notAnObjectMessage() {
  return '子智能体交回的 receipt 不是合法 JSON 对象（不能夹带散文或代码围栏）。'
    + '必须只回复一个 JSON 对象，包含必填字段：'
    + `${RECEIPT_REQUIRED_FIELDS.join('、')}；请让对应子智能体按任务书格式重新回复。`
}

/**
 * Read the receipt a child agent sent back.
 *
 * A string is accepted because the Lead forwards the child's answer verbatim: trimming it and parsing
 * it here is the only way to report "you pasted prose" instead of a generic type error from the tool
 * layer. An object is taken as it arrives.
 * @param value - the receipt as an object, or as the raw text the child replied with
 * @returns the receipt object
 */
export function parseReceipt(value) {
  if (isPlainObject(value)) return value
  if (typeof value === 'string') {
    // A leading BOM survives `trim()` and would make an otherwise valid answer unparseable.
    const text = value.trim().replace(/^\uFEFF/, '')
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      fail(notAnObjectMessage())
    }
    if (!isPlainObject(parsed)) fail(notAnObjectMessage())
    return parsed
  }
  fail(notAnObjectMessage())
}

/**
 * Problems with the required fields of one receipt, in the order the fields are named.
 * @param receipt - the parsed receipt
 * @param status - the trimmed status
 * @returns short Chinese clauses, empty when every required field is usable
 */
function requiredFieldProblems(receipt, status) {
  const problems = []
  if (!RECEIPT_STATUSES.includes(status)) problems.push('status 必须是 ok 或 blocked')
  const role = trimmed(receipt.role)
  if (!RECEIPT_ROLES.includes(role)) problems.push(`role 必须是 ${RECEIPT_ROLES.join('、')} 之一`)
  const wantsArtifact = status === 'ok'
  const hasPath = nonEmptyString(receipt.artifactPath)
  if (!hasPath && wantsArtifact) problems.push('artifactPath 必须是产物文件的绝对路径')
  else if (receipt.artifactPath !== undefined && receipt.artifactPath !== null && !hasPath) {
    problems.push('artifactPath 必须是产物文件的绝对路径')
  }
  const hasSha = nonEmptyString(receipt.artifactSha12)
  if (wantsArtifact || hasPath) {
    if (!hasSha) problems.push('artifactSha12 必须是产物文件的 12 位小写十六进制指纹')
  } else if (receipt.artifactSha12 !== undefined && receipt.artifactSha12 !== null && !hasSha) {
    problems.push('artifactSha12 必须是产物文件的 12 位小写十六进制指纹')
  }
  if (typeof receipt.summary !== 'string') problems.push('summary 必须是一句话摘要')
  else if (trimmed(receipt.summary) === '') problems.push('summary 不能为空')
  else if (trimmed(receipt.summary).length > SUMMARY_MAX) {
    problems.push(`summary 最多 ${SUMMARY_MAX} 字，现在是 ${trimmed(receipt.summary).length} 字`)
  }
  return problems
}

/** The allowed directories of one call, with blanks dropped. */
function dirsOf(allowedDirs) {
  return (Array.isArray(allowedDirs) ? allowedDirs : [allowedDirs])
    .map((item) => String(item ?? ''))
    .filter((item) => item !== '')
}

/**
 * Refuse a path that is not absolute, not a `.json` file, or not inside one of the allowed directories.
 *
 * Both the written path and its real path have to land inside an allowed directory: the first catches
 * `..`, the second catches a link that points somewhere else while looking right.
 * @param path - the path the receipt named
 * @param paramName - the field name used in the message
 * @param allowedDirs - directories the file may live in; an empty list skips the directory rule
 * @returns the resolved absolute path
 */
async function requireUsablePath(path, paramName, allowedDirs) {
  if (!isAbsolutePath(path)) {
    fail(`参数 ${paramName} 必须是绝对路径；请传子智能体实际写入文件的完整路径。`)
  }
  if (!/\.json$/i.test(path)) {
    fail(`参数 ${paramName} 必须是 .json 文件；请让子智能体按任务书约定写入 JSON 产物文件。`)
  }
  const file = resolveAbsolute(path)
  const dirs = dirsOf(allowedDirs)
  if (dirs.length === 0) return file
  const realFile = await realPathOf(file)
  const realDirs = await Promise.all(dirs.map((dir) => realPathOf(dir)))
  if (dirs.some((dir, index) => isInside(file, dir) && isInside(realFile, realDirs[index]))) return file
  fail(`参数 ${paramName} 必须放在 ${dirs.join(' 或 ')} 里面`
    + '（不能越出目录或通过符号链接指向外面）；请让子智能体写回规定目录后重试。')
}

/** Refuse a fingerprint that is not twelve lowercase hex characters. */
function requireSha12(value, label) {
  if (!SHA12_PATTERN.test(value)) {
    fail(`${label} 必须是 12 位小写十六进制指纹；请重新按文件实际内容计算后再传。`)
  }
}

/** Refuse a fingerprint that does not match the bytes on disk. */
function requireSameFingerprint(actual, expected, label) {
  if (actual !== expected) {
    fail(`${label} 的内容指纹和回执对不上（回执写 ${expected}，文件实际是 ${actual}）；`
      + '文件可能被改过或指错了旧文件，请让子智能体核对路径并重新交回。')
  }
}

/** Count the review severities of a findings array. */
function severityCounts(findings) {
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]))
  for (const item of Array.isArray(findings) ? findings : []) {
    const severity = typeof item?.severity === 'string' ? item.severity.trim() : ''
    if (severity in counts) counts[severity] += 1
  }
  return counts
}

/** Refuse a summary that does not describe the artifact it came with. */
function failMismatch(detail) {
  fail(`回执里的摘要字段与产物文件内容不一致（${detail}）；`
    + '不能用不匹配的摘要替代产物，请让子智能体核对产物后重新回复回执。')
}

/**
 * Check the reviewer index against the artifact it indexes.
 * @param receipt - the parsed receipt
 * @param artifact - the parsed artifact
 */
function requireFindingsMatch(receipt, artifact) {
  const sent = receipt.findings
  if (sent === undefined || sent === null) return
  if (!Array.isArray(sent) || sent.some((item) => !isPlainObject(item))) {
    fail('回执里的 findings 必须是对象数组（每项至少写 severity）；请让子智能体按审查结果文件的 severity 逐条列索引。')
  }
  const stored = Array.isArray(artifact.findings) ? artifact.findings : []
  if (sent.length !== stored.length) {
    failMismatch(`回执 findings 写 ${sent.length} 条，产物里是 ${stored.length} 条`)
  }
  const want = severityCounts(sent)
  const have = severityCounts(stored)
  const differ = SEVERITIES.filter((severity) => want[severity] !== have[severity])
  if (differ.length > 0) {
    failMismatch(differ
      .map((severity) => `${severity} 级：回执 ${want[severity]} 条、产物 ${have[severity]} 条`)
      .join('；'))
  }
}

/**
 * Check the receipt's open questions against the array the artifact keeps them in.
 * @param receipt - the parsed receipt
 * @param artifact - the parsed artifact
 * @param role - the receipt role, which decides the artifact key
 */
function requireQuestionsMatch(receipt, artifact, role) {
  const sent = receipt.questions
  if (sent === undefined || sent === null) return
  if (!Array.isArray(sent) || sent.some((item) => typeof item !== 'string')) {
    fail('回执里的 questions 必须是字符串数组（没有就写空数组）；请让子智能体按任务书格式重新回复回执。')
  }
  const keys = QUESTION_KEYS[role] ?? ['questions']
  const key = keys.find((name) => Array.isArray(artifact[name]))
  if (key === undefined) {
    // The artifact key is optional, so leaving it out and reporting no questions agree with each
    // other. Only a non-empty list has to be explained by the artifact.
    if (sent.length === 0) return
    failMismatch(`产物里没有 ${keys.join(' 或 ')} 数组，回执却写了 ${sent.length} 条问题`)
  }
  const stored = artifact[key]
  if (sent.length !== stored.length) {
    failMismatch(`回执 questions 写 ${sent.length} 条，产物的 ${key} 是 ${stored.length} 条`)
  }
}

/**
 * The key of the artifact that records why the child is blocked, or an empty string when nothing does.
 * @param artifact - the parsed artifact
 * @returns the key that carries the reason
 */
function blockingReasonOf(artifact) {
  for (const key of BLOCKING_KEYS) {
    const value = artifact[key]
    if (Array.isArray(value) && value.length > 0) return key
    if (typeof value === 'string' && value.trim() !== '') return key
  }
  const issues = artifact?.report?.issues
  if (Array.isArray(issues) && issues.length > 0) return 'report.issues'
  if (typeof issues === 'string' && issues.trim() !== '') return 'report.issues'
  return ''
}

/**
 * Refuse a `blocked` receipt that brings no usable record of the block. A block without an artifact is
 * not a finished step: the Lead has to take the reason back to the child or to the user instead of
 * letting the module move on.
 * @param receipt - the parsed receipt
 * @param artifact - the parsed artifact, or null when the receipt named no file
 */
function requireBlockedReason(receipt, artifact) {
  if (trimmed(receipt.status) !== 'blocked') return
  const summary = trimmed(receipt.summary) === '' ? '没有写摘要' : trimmed(receipt.summary)
  if (artifact === null) {
    fail(`子智能体在回执里报告了阻塞（${summary}），但没有提供对应的阻塞产物记录；`
      + '请先处理阻塞或让子智能体把原因写入交付文件后再继续。')
  }
  if (blockingReasonOf(artifact) === '') {
    fail(`子智能体在回执里报告了阻塞（${summary}），但产物里没有写清阻塞原因；`
      + '请让子智能体把原因写进交付文件的 scopeRequests、contractQuestions 或 assetRequests 后再继续。')
  }
}

/**
 * Check the optional `designPath` / `designMdSha12` pair of a Designer receipt.
 * @param receipt - the parsed receipt
 * @param options - `{ allowedDirs, expectedDesignPath, hashDesignSha256, proveDesignPath }`; the
 *   third asks for the full digest of the very design bytes this check read, so a caller that has to
 *   record them never reads the file a second time; `proveDesignPath`, when given, runs before that
 *   read so a caller can refuse a linked or otherwise unproven path before opening it
 * @returns `{ path, sha256 }` of the verified companion, or null when the receipt names none
 */
async function requireDesignPath(receipt, {
  allowedDirs, expectedDesignPath, hashDesignSha256 = false, proveDesignPath = null
}) {
  if (receipt.designPath === undefined || receipt.designPath === null) {
    if (nonEmptyString(receipt.designMdSha12)) {
      fail('回执里写了 designMdSha12，但没有可核对的设计稿路径；'
        + '请让子智能体同时在回执里给出 designPath 后重新回复。')
    }
    return null
  }
  const designPath = trimmed(receipt.designPath)
  if (designPath === '') {
    fail('参数 designPath 必须是设计稿的绝对路径；请让子智能体按任务书约定写回 design.md。')
  }
  if (!isAbsolutePath(designPath)) {
    fail('参数 designPath 必须是绝对路径；请传子智能体实际写入文件的完整路径。')
  }
  if (!/\.md$/i.test(designPath)) {
    fail('参数 designPath 必须是 .md 文件；请让子智能体按任务书约定把设计稿写回 design.md。')
  }
  const realGiven = await realPathOf(designPath)
  if (String(expectedDesignPath ?? '') !== '') {
    const realWanted = await realPathOf(expectedDesignPath)
    if (pathKey(realGiven) !== pathKey(realWanted)) {
      fail(`参数 designPath 必须指向这次要用的 ${String(expectedDesignPath)}`
        + '（不能越出 Slice 目录或通过符号链接指向外面）；请让子智能体写回规定路径后重试。')
    }
  }
  const dirs = dirsOf(allowedDirs)
  if (dirs.length > 0) {
    const realDirs = await Promise.all(dirs.map((dir) => realPathOf(dir)))
    const inside = dirs.some((dir, index) => isInside(designPath, dir) && isInside(realGiven, realDirs[index]))
    if (!inside) {
      fail(`参数 designPath 必须放在 ${dirs.join(' 或 ')} 里面`
        + '（不能越出目录或通过符号链接指向外面）；请让子智能体写回规定目录后重试。')
    }
  }
  const fingerprint = trimmed(receipt.designMdSha12)
  if (fingerprint === '') return null
  requireSha12(fingerprint, 'designMdSha12')
  if (typeof proveDesignPath === 'function') await proveDesignPath(designPath)
  const bytes = await readBytes(designPath, '设计稿')
  requireSameFingerprint(sha12OfBytes(bytes), fingerprint, 'designMdSha12')
  return {
    // The book path is what the record keeps: an alias the child happened to write is not a second
    // identity for the same companion.
    path: String(expectedDesignPath ?? '') !== '' ? String(expectedDesignPath) : designPath,
    sha256: hashDesignSha256 === true ? createHash('sha256').update(bytes).digest('hex') : ''
  }
}

/**
 * Check a built-in child's receipt against the artifact on disk.
 *
 * Every check is mechanical: the fields, the fingerprint of the file's real bytes, where the file is,
 * and whether the summary counts still describe that file. The receipt is accepted only when all of
 * them pass.
 * @param receipt - the receipt as an object, or as the raw text the child replied with
 * @param options - `{ role, allowedDirs, expectedTaskBookSha12, expectedDesignPath }`; `role` is the
 *   role this step expects, `allowedDirs` the directories the artifact may live in,
 *   `expectedTaskBookSha12` the fingerprint of the task book handed out, and `expectedDesignPath` the
 *   `design.md` the Designer was told to write. `hashSha256` and `hashDesignSha256` are internal options:
 *   they ask for the full SHA-256 of the very bytes this check read, so a caller that has to record them
 *   never reads the files a second time; `proveDesignPath` lets a caller prove the companion path chain
 *   before it is opened, and `returnArtifact` gives the parsed artifact back to a caller that already
 *   needs it without a second read. The default answer shape stays the same for every existing caller.
 * @returns `{ path, sha12, handoff }` with the artifact path, the verified fingerprint of its bytes,
 *   and the handoff record the Lead carries to the next step; `sha256` is added only with `hashSha256`,
 *   and `design` (`{ path, sha256 }`) only with `hashDesignSha256`
 */
export async function verifyReceipt(receipt, {
  role,
  allowedDirs = [],
  expectedTaskBookSha12 = '',
  expectedDesignPath = '',
  hashSha256 = false,
  hashDesignSha256 = false,
  proveDesignPath = null,
  returnArtifact = false
} = {}) {
  const parsed = parseReceipt(receipt)
  const status = trimmed(parsed.status)
  const problems = requiredFieldProblems(parsed, status)
  if (problems.length > 0) {
    fail(`回执 receipt 缺少必填字段或格式不对（${problems.join('；')}）。`
      + `请补齐 ${RECEIPT_REQUIRED_FIELDS.join('、')} 后重新提交。`)
  }
  const actualRole = trimmed(parsed.role)
  const wantedRole = trimmed(role)
  if (wantedRole !== '' && actualRole !== wantedRole) {
    fail(`回执里的 role 是「${actualRole}」，但这一步需要「${wantedRole}」角色的回执；`
      + '请确认没有传错子智能体的回复。')
  }

  const artifactPath = trimmed(parsed.artifactPath)
  const sentSha12 = trimmed(parsed.artifactSha12)
  if (artifactPath === '') {
    requireBlockedReason(parsed, null)
    // Only a `blocked` receipt may come without a file, and that one was refused just above.
    fail(`回执没有指向任何产物文件（status 是 ${status}）；`
      + '请让子智能体把产物写进任务书说的文件，并把完整绝对路径放进回执的 artifactPath。')
  }
  const file = await requireUsablePath(artifactPath, 'artifactPath', allowedDirs)
  requireSha12(sentSha12, 'artifactSha12')
  const bytes = await readBytes(file, '产物文件')
  requireSameFingerprint(sha12OfBytes(bytes), sentSha12, 'artifactSha12')
  const fullSha256 = hashSha256 === true
    ? createHash('sha256').update(bytes).digest('hex')
    : ''

  let artifact = null
  try {
    artifact = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    fail(`交付文件不是合法 JSON：${file}；`
      + '产物必须是一个 JSON 对象，请让子智能体按任务书里的格式重写产物文件后重新回复回执。')
  }
  if (!isPlainObject(artifact)) {
    fail(`交付文件不是 JSON 对象：${file}；`
      + '产物必须是一个 JSON 对象，请让子智能体按任务书里的格式重写产物文件后重新回复回执。')
  }
  requireFindingsMatch(parsed, artifact)
  requireQuestionsMatch(parsed, artifact, actualRole)
  requireBlockedReason(parsed, artifact)

  const taskBookSha12 = trimmed(parsed.taskBookSha12)
  if (taskBookSha12 !== '') {
    requireSha12(taskBookSha12, 'taskBookSha12')
    const expected = trimmed(expectedTaskBookSha12)
    if (expected !== '' && taskBookSha12 !== expected) {
      fail(`回执里的 taskBookSha12 和本次派发的任务书对不上（回执写 ${taskBookSha12}，本次任务书是 ${expected}）；`
        + '可能读到了旧任务书，请让子智能体按当前任务书重做一遍后再回复。')
    }
  }
  const design = await requireDesignPath(parsed, {
    allowedDirs, expectedDesignPath, hashDesignSha256, proveDesignPath
  })

  return {
    path: file,
    sha12: sentSha12,
    ...(fullSha256 === '' ? {} : { sha256: fullSha256 }),
    ...(design === null || design.sha256 === '' ? {} : { design: { path: design.path, sha256: design.sha256 } }),
    ...(returnArtifact === true ? { artifact } : {}),
    handoff: { role: actualRole, artifactPath: file, sha12: sentSha12, schemaVersion: 1 }
  }
}
