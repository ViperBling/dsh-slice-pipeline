/**
 * One external dispatch of a Slice step: where its task book lives, what was handed out, and how a
 * result is allowed back in.
 *
 * The module document stays the single source of state. Each formal dispatch gets its own directory
 * under the Slice directory; the task book sits in that directory's `external/` folder, so the
 * external runner's "promptPath must be inside outDir/external" rule holds without a special case.
 * The dispatch id is generated here, never taken from a model answer.
 *
 * A result is only accepted when three independent things agree: the module record (this file), the
 * marker that the dispatch really started, and a receipt the host publishes next to the result file.
 * The receipt is written by the plugin, not by the model, so a model that merely claims success — or
 * a plain `external_agent_run` call that never went through a dispatch — cannot produce one.
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { EXTERNAL_CLI_KEYS } from '../config.js'
import { writeJsonAtomic, writeTextAtomic, writeTextExclusive } from './fs-utils.js'
import { externalSchemaOf, externalTaskBookMatches } from './taskbook.js'

/** Directory below a Slice directory that holds every dispatch of that Slice. */
export const DISPATCH_ROOT = 'external-dispatch'

/** Marker written once per dispatch, right before the job starts. */
export const START_MARKER = 'started.json'

/** Receipt the host publishes together with the one result file of a dispatch. */
export const RECEIPT_FILE = 'receipt.json'

/** Every role that may be routed to an external CLI. */
const EXTERNAL_ROLES = ['designer', 'reviewer']

const PREFIX = 'slice_module：'

function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Full SHA-256 of a byte string. */
function sha256Bytes(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Canonical text of one JSON value: object keys are sorted recursively, so two schemas that differ
 * only in key order compare equal, while arrays keep their order because `required` and `enum` are
 * sequences. This exists because a caller re-generates the schema object instead of copying it, and
 * JSON objects have no key order to preserve.
 * @param value - any JSON value
 * @returns the canonical text
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (isPlainObject(value)) {
    const pairs = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${pairs.join(',')}}`
  }
  const text = JSON.stringify(value)
  return text === undefined ? 'null' : text
}

/**
 * A new dispatch id: time plus randomness, so two dispatches of the same step never share a
 * directory. It is not derived from any model answer and never looks like a Slice or decision id.
 * @param clock - ISO timestamp of this call
 * @returns the id, usable as a directory name
 */
export function newDispatchId(clock) {
  const parsed = Date.parse(String(clock ?? ''))
  const stamp = (Number.isFinite(parsed) ? parsed : Date.now()).toString(36)
  return `dsp-${stamp}-${randomBytes(4).toString('hex')}`
}

/**
 * Directory of one dispatch.
 * @param moduleDir - absolute module directory
 * @param sliceId - Slice id
 * @param dispatchId - id from `newDispatchId`
 * @returns the absolute dispatch directory
 */
export function dispatchDirOf(moduleDir, sliceId, dispatchId) {
  return join(String(moduleDir ?? ''), String(sliceId ?? ''), DISPATCH_ROOT, String(dispatchId ?? ''))
}

/**
 * Folder the external runner may write its result into.
 * @param dispatchDir - absolute dispatch directory
 * @returns the absolute `external` folder
 */
export function dispatchOutDirOf(dispatchDir) {
  return join(dispatchDir, 'external')
}

/**
 * Task book path of one dispatch. It has to stay inside `outDir/external`, which is where the
 * external runner reads its prompt from.
 * @param dispatchDir - absolute dispatch directory
 * @param role - `designer` or `reviewer`
 * @returns the absolute task book path
 */
export function dispatchTaskBookPathOf(dispatchDir, role) {
  const name = role === 'reviewer' ? 'reviewer-taskbook.md' : 'designer-taskbook.md'
  return join(dispatchOutDirOf(dispatchDir), name)
}

/** The external CLI saved for one role, or a throw when that role cannot run externally. */
function externalRoleOf(config, role) {
  if (!EXTERNAL_ROLES.includes(role)) fail(`角色 ${String(role)} 不能走外部 CLI`)
  const entry = isPlainObject(config?.externalAgents?.[role]) ? config.externalAgents[role] : {}
  if (entry.enabled !== true) fail(`${role} 没有打开外部 CLI（设置里 externalAgents.${role}.enabled=false）`)
  const cli = typeof entry.cli === 'string' ? entry.cli : ''
  if (!EXTERNAL_CLI_KEYS.includes(cli)) {
    fail(`externalAgents.${role}.cli 不支持该取值：${String(cli)}（可选 ${EXTERNAL_CLI_KEYS.join(' / ')}）`)
  }
  return { cli, model: typeof entry.model === 'string' ? entry.model : '' }
}

/** Reasoning-effort levels the AntiGravity CLI accepts; `max` is not one of them. */
export const ANTIGRAVITY_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh'])

/**
 * The reasoning effort an external dispatch hands to the CLI. An empty setting is the shipped shape: the
 * argument is left out entirely, so a round that never configured an effort dispatches exactly as before.
 * AntiGravity does not accept `max`, so a `max` setting is passed as its highest supported level and the
 * caller is told; any other level AntiGravity does not accept stops the dispatch instead of being dropped.
 * @param options - `{ cli, effort }`; `effort` is `reviewTiers.<tier>.effort`
 * @returns `{ effortLevel, note }`; `effortLevel` is `''` when no effort was configured
 */
export function externalEffortOf({ cli, effort } = {}) {
  const text = typeof effort === 'string' ? effort.trim() : ''
  if (text === '') return { effortLevel: '', note: '' }
  if (cli !== 'antigravity') return { effortLevel: text, note: '' }
  if (text === 'max') {
    return { effortLevel: 'xhigh', note: 'AntiGravity 不支持 max，本轮按它支持的最高档 xhigh 传推理档位' }
  }
  if (!ANTIGRAVITY_EFFORTS.includes(text)) {
    fail(`AntiGravity 不支持推理档位 ${text}（支持 ${ANTIGRAVITY_EFFORTS.join(' / ')}）：请改 reviewTiers 的设置后重新派发`)
  }
  return { effortLevel: text, note: '' }
}

/**
 * The dispatch arguments the Lead hands to `external_agent_run`, ready to pass through unchanged. The
 * reasoning effort is added only when the effective review tier names one.
 * @param options - `{ role, taskBookPath, sha12, cwd, outDir, dispatchId, moduleDir, sliceId, model, label,
 *   effortLevel }`
 * @returns the argument object the tool call takes
 */
export function externalArgsOf({
  role, taskBookPath, sha12: fingerprint, cwd, outDir, dispatchId, moduleDir, sliceId, model, label,
  effortLevel
} = {}) {
  const args = {
    role,
    promptPath: taskBookPath,
    promptSha12: fingerprint,
    schema: externalSchemaOf(role),
    cwd,
    outDir,
    label: label ?? `${role}-${String(sliceId ?? '')}`,
    model: typeof model === 'string' ? model : '',
    sliceDispatch: { moduleDir, sliceId, dispatchId }
  }
  const effort = typeof effortLevel === 'string' ? effortLevel : ''
  if (effort !== '') args.effortLevel = effort
  return args
}

/**
 * One line naming the CLI and the arguments, for the visible answer. The Lead reads exactly this
 * because the tool render only shows the returned text.
 * @param options - `{ cli, args }`
 * @returns a two-line Chinese hint
 */
export function externalArgsText({ cli, args } = {}) {
  const oneLine = JSON.stringify(args)
  return [
    `这一步走外部 CLI（${String(cli)}）：等 external_agent_run 的结果，进度在面板里看，需要时可以取消。`,
    `派发参数（原样传给 external_agent_run）：${oneLine}`
  ].join('\n')
}

/**
 * Compare two paths the way the filesystem sees them: absolute, resolved through links.
 * @param path - path to resolve
 * @returns the real path, or the resolved path when the target does not exist
 */
async function realPathOf(path) {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

/** Case-insensitive on Windows, so two spellings of one directory compare equal. */
function samePath(left, right) {
  const a = resolve(String(left ?? ''))
  const b = resolve(String(right ?? ''))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Throw unless `child` really lives inside `parent` after links are resolved. */
async function requireInside(child, parent, what) {
  const inner = await realPathOf(child)
  const outer = await realPathOf(parent)
  const rel = relative(outer, inner)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    fail(`${what}不在登记的目录里：${String(child)}`)
  }
}

/** The review record a dispatch id belongs to, or null. */
function reviewOfDispatch(slice, dispatchId) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  return reviews.find((review) => isPlainObject(review?.dispatch) && review.dispatch.dispatchId === dispatchId) ?? null
}

/**
 * The dispatch record of one role. A design dispatch is kept on the Slice itself; a review dispatch
 * lives inside its review round, because only that round may take the result back.
 * @param slice - the Slice record
 * @param role - `designer` or `reviewer`
 * @param dispatchId - the id the caller claims
 * @returns `{ record, review }`; `review` is null for a design dispatch
 */
export function dispatchRecordOf(slice, role, dispatchId) {
  const wanted = String(dispatchId ?? '')
  if (role === 'designer') {
    const record = isPlainObject(slice?.designDispatch) ? slice.designDispatch : null
    return record !== null && record.dispatchId === wanted ? { record, review: null } : { record: null, review: null }
  }
  const review = reviewOfDispatch(slice, wanted)
  return review === null ? { record: null, review: null } : { record: review.dispatch, review }
}

/** A review round is still open while its result has not been taken back. */
function isOpenReview(review) {
  return isPlainObject(review) && review.ingestedAt === null
}

/**
 * Fail unless the record still describes the step the Slice is on: the session that started it, the
 * saved settings, the design contract and the review round all have to have stayed put since the
 * dispatch was written. Both the run check and the ingest check go through here, so neither a
 * setting changed halfway nor another session can follow an old dispatch, and a stale round cannot
 * hand in a result.
 * @param options - `{ module, slice, role, record, review, config, sessionId }`; `review` is null for a
 *   design, `sessionId` is the calling session the dispatch belongs to
 */
export function assertRecordCurrent({ module, slice, role, record, review, config, sessionId } = {}) {
  const sliceId = String(slice?.id ?? '')
  if (record.sessionId !== String(sessionId ?? '')) {
    fail(`派发编号 ${String(record.dispatchId)} 是另一个会话发起的：换会话后要重新调用派发动作，旧参数和结果都不能再用`)
  }
  const saved = externalRoleOf(config, role)
  if (record.cli !== saved.cli || record.model !== saved.model) {
    fail(`派发之后外部 CLI 设置改过了（登记 ${record.cli} / ${record.model || 'CLI 默认'}，现在 ${saved.cli} / ${saved.model || 'CLI 默认'}）：请重新调用派发动作`)
  }
  if (role === 'designer') {
    if (slice?.status !== 'designing') fail(`${sliceId} 现在的状态不是设计中，这次设计派发已经作废`)
    const asOf = module?.contract?.asOf ?? null
    if (record.contractAsOf !== asOf) {
      fail(`设计契约在派发之后改过了（${String(record.contractAsOf)} → ${String(asOf)}）：请重新调用 slice-start`)
    }
    if (record.ingestedAt != null) fail(`派发编号 ${String(record.dispatchId)} 已经收过设计稿了，不能重复收件`)
    return
  }
  if (!isOpenReview(review)) fail(`${sliceId} 第 ${String(record.round)} 轮审查已经收过结果，这次派发不能再执行`)
  if (slice?.status !== 'reviewing') fail(`${sliceId} 现在的状态不是审查中，这次审查派发已经作废`)
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(last) || last.n !== record.check || last.commit !== record.commit) {
    fail(`${sliceId} 在派发之后又检查过，这一轮审查已作废：请重新 review-render`)
  }
}

/**
 * Check that a dispatch may start now. Everything the runner is about to use has to match the record
 * the plugin wrote, the saved settings, and the state the Slice is really in; a mismatch stops the
 * job before a process exists.
 * @param options - `{ module, sliceId, role, dispatchId, params, sessionId, config }`; `params` are
 *   the `external_agent_run` arguments
 * @returns `{ record, dir, schema, prompt }` — the schema is the plugin's own, never the caller's, and
 *   `prompt` is the task book this very call read and verified
 */
export async function verifyDispatchForRun({ module, sliceId, role, dispatchId, params, sessionId, config } = {}) {
  const slice = module?.slices?.find((item) => item?.id === sliceId)
  const { record, review } = dispatchRecordOf(slice, role, dispatchId)
  if (record === null) {
    fail(`派发编号 ${String(dispatchId)} 不属于 ${String(sliceId)} 当前的${role === 'designer' ? '设计' : '审查'}派发，用法已作废`)
  }
  if (record.role !== role) fail(`派发编号 ${String(dispatchId)} 登记的角色是 ${String(record.role)}，不是 ${String(role)}`)
  assertRecordCurrent({ module, slice, role, record, review, config, sessionId })
  const dir = dispatchDirOf(module?.moduleDir ?? '', sliceId, dispatchId)
  if (!samePath(params?.outDir, dir)) fail(`outDir 必须就是这次派发的目录：${dir}`)
  if (!samePath(params?.promptPath, record.taskBookPath)) fail(`promptPath 必须是这次派发的任务书：${String(record.taskBookPath)}`)
  if (!samePath(params?.cwd, record.cwd)) fail(`cwd 必须是登记的切片工作区：${String(record.cwd)}`)
  if (String(params?.model ?? '') !== record.model) {
    fail(`model 必须用这次派发登记的取值（${record.model === '' ? '空 = CLI 默认' : record.model}），不能在调用时临时改`)
  }
  // The reasoning effort is registered beside the model and checked the same way: a caller that edited or
  // dropped it would otherwise run the CLI at a level this round never dispatched with.
  const expectedEffort = typeof record.effortLevel === 'string' ? record.effortLevel : ''
  const actualEffort = typeof params?.effortLevel === 'string' ? params.effortLevel : ''
  if (actualEffort !== expectedEffort) {
    fail('effortLevel 必须用这次派发登记的推理档位'
      + `（${expectedEffort === '' ? '空 = 不传' : expectedEffort}），不能在调用时临时改或删`)
  }
  const schema = externalSchemaOf(role)
  if (canonicalJson(params?.schema) !== canonicalJson(schema)) {
    fail('schema 必须用插件给这一角色的输出规则，不能在调用时替换（键顺序不影响判断，字段和取值必须逐条一致）')
  }
  const text = await readFile(record.taskBookPath, 'utf8').catch(() => {
    fail(`派发的任务书读不到：${String(record.taskBookPath)}`)
  })
  if (!externalTaskBookMatches(text, record.sha12) || String(params?.promptSha12 ?? '') !== record.sha12) {
    fail('任务书内容和登记的指纹不一致：任务书被改过，这次派发不能用')
  }
  await requireInside(record.taskBookPath, dispatchOutDirOf(dir), '任务书')
  // The bytes verified just above are handed to the runner as they are: reading the file a second time
  // would let a change that lands between this check and the start reach the CLI unverified.
  return { record, dir, schema, prompt: text }
}

/**
 * Mark one dispatch as started. The marker is created exclusively, so two concurrent calls with the
 * same id cannot both pass; the loser is told to dispatch again instead of spending the budget twice.
 * @param dispatchDir - absolute dispatch directory
 * @param record - the dispatch record
 * @returns the marker path
 */
export async function claimDispatch(dispatchDir, record) {
  const path = join(dispatchDir, START_MARKER)
  try {
    await writeTextExclusive(path, `${JSON.stringify({
      dispatchId: record.dispatchId, role: record.role, at: new Date().toISOString()
    }, null, 2)}\n`, 'utf8')
  } catch (error) {
    if (error?.code === 'EEXIST') fail(`派发编号 ${String(record.dispatchId)} 已经开始过，同一个编号只能执行一次：请重新调用派发动作`)
    throw error
  }
  return path
}

/**
 * Publish the receipt that pairs one result file with one dispatch. The host calls this; a result
 * that never came through a dispatch has no receipt and therefore cannot be accepted.
 * @param options - `{ dispatchDir, record, jobId, resultFile, resultSha256 }`
 * @returns the receipt path
 */
export async function writeDispatchReceipt({ dispatchDir, record, jobId, resultFile, resultSha256 } = {}) {
  const path = join(dispatchDir, RECEIPT_FILE)
  await writeJsonAtomic(path, {
    dispatchId: record.dispatchId,
    role: record.role,
    cli: record.cli,
    promptSha12: record.sha12,
    jobId: String(jobId ?? ''),
    resultFile: String(resultFile ?? ''),
    resultSha256: String(resultSha256 ?? '')
  })
  return path
}

/**
 * Remove a receipt again, for the case where the result itself could not be published.
 * @param dispatchDir - absolute dispatch directory
 */
export async function discardDispatchReceipt(dispatchDir) {
  try {
    await rm(join(dispatchDir, RECEIPT_FILE), { force: true })
  } catch {
    /* a receipt that cannot be removed now still cannot be paired with a result */
  }
}

/** Read the receipt of one dispatch, or null when the host never published one. */
async function readReceipt(dispatchDir, record) {
  let text
  try {
    text = await readFile(join(dispatchDir, RECEIPT_FILE), 'utf8')
  } catch {
    return null
  }
  let value
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    fail(`收件凭据不是合法 JSON：${join(dispatchDir, RECEIPT_FILE)}`)
  }
  if (!isPlainObject(value)) fail(`收件凭据格式不对：${join(dispatchDir, RECEIPT_FILE)}`)
  if (value.dispatchId !== record.dispatchId || value.role !== record.role || value.cli !== record.cli) {
    fail('收件凭据和登记的派发对不上：这不是这次派发的产物')
  }
  if (value.promptSha12 !== record.sha12) fail('收件凭据里的任务书指纹和登记的不一致')
  return value
}

/**
 * The bytes of one delivered result, after the receipt and the fingerprint were both checked.
 * @param options - `{ module, slice, role, dispatchId, resultPath }`
 * @returns `{ record, resultPath, bytes }`
 */
export async function checkedResultOf({ module, slice, role, dispatchId, resultPath } = {}) {
  const moduleDir = String(module?.moduleDir ?? '')
  const { record } = dispatchRecordOf(slice, role, dispatchId)
  if (record === null) fail(`找不到派发编号 ${String(dispatchId)} 的记录，无法收件`)
  const dir = dispatchDirOf(moduleDir, String(slice?.id ?? ''), dispatchId)
  const outDir = dispatchOutDirOf(dir)
  if (typeof resultPath !== 'string' || resultPath.trim() === '') {
    fail('外部结果必须用 external_agent_run 返回的 resultPath 收件，不能直接读旧文件')
  }
  const wanted = resolve(resultPath)
  await requireInside(wanted, outDir, '外部结果')
  const receipt = await readReceipt(dir, record)
  if (receipt === null) {
    fail('这次派发没有宿主写的收件凭据：直接调用 external_agent_run 或手工放进来的文件都不能收件')
  }
  const name = String(wanted).replaceAll('\\', '/').split('/').pop()
  if (receipt.resultFile !== name) fail('收件凭据对应的结果文件不是这一份')
  // The receipt names one file inside the dispatch's own `external/` folder, and only that exact file
  // may be taken back: a copy under a subfolder, a same-named file elsewhere or a link to the real one
  // would all let an unregistered path be recorded as the delivery.
  const expected = join(outDir, String(receipt.resultFile))
  if (!samePath(wanted, expected)) {
    fail(`外部结果必须就是这次派发目录下宿主写的那一个文件：${expected}`)
  }
  const entry = await lstat(expected).catch(() => null)
  if (entry === null || !entry.isFile()) {
    fail(`外部结果不是宿主写下的普通文件（不能是链接、目录或已经不在）：${expected}`)
  }
  const realFile = await realPathOf(expected)
  if (!samePath(dirname(realFile), await realPathOf(outDir))) {
    fail(`外部结果的真身不在这次派发的 external 目录里：${expected}`)
  }
  let bytes
  try {
    bytes = await readFile(expected)
  } catch {
    fail(`外部结果读不到：${expected}`)
  }
  if (sha256Bytes(bytes) !== receipt.resultSha256) fail('外部结果的完整指纹和收件凭据不一致：文件被改过')
  return { record, resultPath: expected, receipt, bytes }
}

/**
 * A design result, checked and parsed. The task book asks for the Markdown body and the
 * `design.json` object itself, so a result that only repeats a path is refused here.
 * @param options - `{ module, slice, dispatchId, resultPath }`
 * @returns `{ record, resultPath, designMd, design }`
 */
export async function designResultOf({ module, slice, dispatchId, resultPath } = {}) {
  const checked = await checkedResultOf({ module, slice, role: 'designer', dispatchId, resultPath })
  let value
  try {
    value = JSON.parse(checked.bytes.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    fail(`外部设计结果不是合法 JSON：${checked.resultPath}`)
  }
  if (!isPlainObject(value)) fail('外部设计结果必须是一个 JSON 对象')
  if (typeof value.designMd !== 'string' || value.designMd.trim() === '') {
    fail('外部设计结果少了 designMd：必须交设计稿正文，不能只写文件路径')
  }
  if (!isPlainObject(value.design)) fail('外部设计结果少了 design 对象（原 design.json 的内容）')
  return { ...checked, designMd: value.designMd, design: value.design }
}

/**
 * A review result, checked and parsed.
 * @param options - `{ module, slice, dispatchId, resultPath }`
 * @returns `{ record, resultPath, value }`
 */
export async function reviewResultOf({ module, slice, dispatchId, resultPath } = {}) {
  const checked = await checkedResultOf({ module, slice, role: 'reviewer', dispatchId, resultPath })
  let value
  try {
    value = JSON.parse(checked.bytes.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    fail(`外部审查结果不是合法 JSON：${checked.resultPath}`)
  }
  if (!isPlainObject(value)) fail('外部审查结果必须是一个 JSON 对象')
  return { ...checked, value }
}

/**
 * Write the accepted design files under the dispatch directory, in a folder named after the
 * dispatch. The pair is what the module document points at afterwards, so a half-written pair is
 * never referenced: the caller writes these inside the state update's `beforeCommit`.
 * @param options - `{ dispatchDir, dispatchId, designMd, design }`
 * @returns `{ md, json, mdSha256, jsonSha256 }`
 */
export async function publishDesignFiles({ dispatchDir, dispatchId, designMd, design } = {}) {
  const folder = join(dispatchDir, `design-${String(dispatchId)}`)
  const md = join(folder, 'design.md')
  const json = join(folder, 'design.json')
  const mdText = String(designMd ?? '')
  const jsonText = `${JSON.stringify(design, null, 2)}\n`
  await writeTextAtomic(md, mdText, 'utf8')
  await writeTextAtomic(json, jsonText, 'utf8')
  return { md, json, mdSha256: sha256Bytes(Buffer.from(mdText, 'utf8')), jsonSha256: sha256Bytes(Buffer.from(jsonText, 'utf8')) }
}