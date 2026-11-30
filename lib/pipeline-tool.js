import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DEFAULT_CONVERGENCE_REMINDER_MINUTES } from './config.js'
import { buildPipelineArgs } from './inject.js'
import { resolveModules } from './paths.js'
import { MAX_PACKAGE_CHARS, diffHeaderPath, extractThinDocForReview, parsePatchStats, renderFocusedReviewPackage, renderReviewPackage, stripCr } from './review-package.js'
import { toCanonicalDefinition } from './tool-schema.js'

export const TOOL_NAME = 'slice_pipeline_run'
export const MAX_RESULT_CHARS = 20000

let toolStatus = { ok: false, reason: 'not attempted' }

/** Snapshot of the last registration attempt, for injection and logging. */
export function pipelineToolStatus() {
  return { ...toolStatus }
}

const RUNTIME_KEYS = [
  'mode', 'requirement', 'sliceId', 'plan', 'repoRoot', 'workspace',
  'outDir', 'taskName', 'designDocPath', 'maxSlices',
  'maxFixRounds', 'stages', 'discussionDigest', 'round', 'impl', 'implPath', 'findings', 'findingsPath',
  'discussion', 'patchPath', 'docPath', 'userFeedback', 'preflight', 'reviewScope',
  'renderReview', 'codeReview', 'renderDesign', 'codeDesign'
]

/** 复审范围：auto = 宿主按材料判定；full = 强制全量；incremental = 显式要求增量（缺料报错）。 */
const REVIEW_SCOPES = ['auto', 'full', 'incremental']

/** Stable short fingerprint of the workflow script bytes. */
export function scriptIdOf(script) {
  return createHash('sha256').update(script).digest('hex').slice(0, 12)
}

/** Stable short fingerprint of a rendered stage task book (sha256 prefix). */
export function promptIdOf(prompt) {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 12)
}

const BATCH_MODES = ['plan-only', 'slice']
// mode='brief'（派 designer agent 写 brief）已随 2026-11-03 改版从工具入口移除：
// brief 由 designer 在 design 同轮产出、宿主写入 plan.json 的 slices[i].brief；脚本层保留 brief 阶段仅作手工内联兜底。
const STAGE_MODES = ['design', 'review', 'render-implement', 'render-fix']
const RENDER_MODES = ['render-implement', 'render-fix', 'review-render', 'design-render']
const MODES = [...BATCH_MODES, ...STAGE_MODES]

const PARAM_KEYS = [
  'mode', 'requirement', 'maxSlices', 'sliceId', 'plan', 'repoRoot',
  'workspace', 'outDir', 'taskName', 'designDocPath', 'maxFixRounds', 'stages', 'dryRun',
  'run_in_background', 'discussionDigest', 'planFile', 'briefFile', 'round', 'impl', 'implPath',
  'findings', 'findingsPath', 'discussion', 'patchPath', 'docPath', 'userFeedback', 'preflight',
  'runContext', 'reviewScope', 'renderReview', 'codeReview', 'renderDesign', 'codeDesign'
]
const INJECTED_FIELDS = ['roles', 'modules', 'reviewStandardPath', 'plainLanguagePath', 'externalAgents']
const STRING_PARAMS = [
  'mode', 'requirement', 'sliceId', 'repoRoot', 'workspace', 'outDir', 'taskName', 'designDocPath',
  'discussionDigest', 'planFile', 'briefFile', 'patchPath', 'docPath', 'userFeedback',
  'implPath', 'findingsPath'
]
const COUNT_PARAMS = ['maxSlices', 'maxFixRounds']
const FLAG_PARAMS = ['dryRun', 'run_in_background']

/** Required / forbidden params per stage mode (checked before any side effect). */
const MODE_RULES = {
  design: { required: ['requirement', 'discussionDigest'], forbidden: ['planFile', 'sliceId', 'impl'] },
  // brief 不再要求 discussionDigest：本片讨论记录放在 plan.json 的 slices[i].discussion，
  // 由脚本的每片讨论门禁硬校验（缺记录 / 未确认 / 有未决问题都不派发）。
  // 2026-11-03 起 brief 不再单独派 agent；2026-11-26 起改由 designer 在 design 同轮产出，工具入口不提供 mode='brief'。
  // briefFile 全部可选：brief 优先从 planFile 的 slices[i].brief 读取，briefFile 仅兼容。
  // planFile 可省略：宿主回落到 <outDir>/plan.json（design 回收时已由宿主落盘）。
  // impl / findings 可由 implPath / findingsPath 取代，Lead 只传路径不搬 JSON。
  review: {
    required: ['sliceId', 'patchPath', 'docPath', 'round', 'userFeedback', 'preflight'],
    forbidden: ['requirement']
  },
  'render-implement': { required: ['sliceId'], forbidden: [] },
  'render-fix': {
    required: ['sliceId', 'round', 'userFeedback'],
    forbidden: []
  }
}
const NON_BLANK_STRING_PARAMS = [
  'requirement', 'discussionDigest', 'planFile', 'briefFile', 'sliceId', 'patchPath', 'docPath'
]
const DELIVERABLE_PATH_FIELDS = ['patchPath', 'docPath']
const RUN_CONTEXT_FIELDS = ['repoRoot', 'workspace', 'outDir', 'taskName']

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** Reject unknown keys and ill-typed values; null means "not given". */
function checkParamShape(value) {
  for (const key of Object.keys(value)) {
    if (!PARAM_KEYS.includes(key)) {
      return `未知参数 ${key}：${INJECTED_FIELDS.join('、')} 由宿主注入，不要传；只接受工具参数表中的运行字段`
    }
  }
  for (const key of STRING_PARAMS) {
    if (value[key] != null && typeof value[key] !== 'string') return `${key} 必须是字符串`
  }
  for (const key of COUNT_PARAMS) {
    if (value[key] != null && !(Number.isSafeInteger(value[key]) && value[key] >= 0)) {
      return `${key} 必须是非负安全整数`
    }
  }
  for (const key of FLAG_PARAMS) {
    if (value[key] != null && typeof value[key] !== 'boolean') return `${key} 必须是布尔值`
  }
  if (value.round != null && !(Number.isSafeInteger(value.round) && value.round >= 1)) {
    return 'round 必须是 >=1 的整数'
  }
  for (const key of ['impl', 'runContext', 'discussion']) {
    if (value[key] != null && !isPlainObject(value[key])) return `${key} 必须是对象`
  }
  if (value.impl != null && value.implPath != null) return 'impl 与 implPath 只能二选一'
  if (value.findings != null && value.findingsPath != null) return 'findings 与 findingsPath 只能二选一'
  if (value.findings != null && !isPlainObject(value.findings) && !Array.isArray(value.findings)) {
    return 'findings 必须是对象或数组'
  }
  if (value.preflight != null && typeof value.preflight !== 'string' && !isPlainObject(value.preflight)) {
    return 'preflight 必须是字符串或对象'
  }
  if (value.reviewScope != null && !REVIEW_SCOPES.includes(value.reviewScope)) {
    return `reviewScope 必须是 ${REVIEW_SCOPES.join(' / ')} 之一`
  }
  if (value.renderReview != null && typeof value.renderReview !== 'boolean') return 'renderReview 必须是布尔值'
  if (value.renderDesign != null && typeof value.renderDesign !== 'boolean') return 'renderDesign 必须是布尔值'
  if (value.codeDesign != null && !isPlainObject(value.codeDesign)) return 'codeDesign 必须是对象（{resultPath} 或 design JSON）'
  if (value.renderDesign === true && value.codeDesign != null) return 'renderDesign 与 codeDesign 不能同时使用'
  if (isPlainObject(value.codeDesign) && value.codeDesign.resultPath != null
    && typeof value.codeDesign.resultPath !== 'string') return 'codeDesign.resultPath 必须是字符串'
  if (value.codeReview != null && !isPlainObject(value.codeReview)) return 'codeReview 必须是对象（子智能体返回的 review JSON 或 {reviewPath}）'
  if (isPlainObject(value.codeReview) && value.codeReview.reviewPath != null) {
    if (typeof value.codeReview.reviewPath !== 'string' || value.codeReview.reviewPath.trim() === '') {
      return 'codeReview.reviewPath 必须是非空字符串'
    }
    const mixed = ['verdict', 'findings', 'standardPath', 'blindFindings', 'previousFindings']
      .filter((key) => value.codeReview[key] !== undefined)
    if (mixed.length > 0) {
      return 'codeReview.reviewPath 不能与完整 review 字段混用：' + mixed.join('、')
    }
  }
  if (isPlainObject(value.codeReview) && value.codeReview.resultPath != null
    && (typeof value.codeReview.resultPath !== 'string' || value.codeReview.resultPath.trim() === '')) {
    return 'codeReview.resultPath 必须是非空字符串'
  }
  if (value.renderReview === true && value.codeReview != null) {
    return 'renderReview 与 codeReview 不能同时使用'
  }
  if (value.plan != null && !isPlainObject(value.plan)) return 'plan 必须是对象（plan-only 的返回值）'
  if (value.stages != null) {
    if (!isPlainObject(value.stages)) return 'stages 必须是对象'
    for (const stageKey of ['plan', 'slice']) {
      if (value.stages[stageKey] != null && !isStringArray(value.stages[stageKey])) {
        return `stages.${stageKey} 必须是字符串数组`
      }
    }
  }
  return null
}

/** Normalize a path string for containment comparison: slashes, no `.`/`..`, no trailing `/`. */
function normalizePathText(value) {
  const raw = String(value).trim().replace(/\\/g, '/')
  const absolute = /^[a-z]:\//i.test(raw) || raw.startsWith('/')
  const segments = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  const joined = segments.join('/')
  if (!absolute) return joined
  return raw.startsWith('/') ? `/${joined}` : joined
}

function isAbsolutePathText(text) {
  return /^[a-z]:\//i.test(text) || text.startsWith('/')
}

/** Comparable forms of a path: the literal form plus relative resolutions worth trying. */
function pathVariants(value, repoRoot) {
  const text = normalizePathText(value)
  const variants = [text]
  if (!isAbsolutePathText(text)) {
    variants.push(normalizePathText(`${process.cwd()}/${text}`))
    const root = typeof repoRoot === 'string' ? normalizePathText(repoRoot) : ''
    if (root !== '' && isAbsolutePathText(root)) variants.push(`${root}/${text}`)
  }
  return variants.map((variant) => (
    /^[a-z]:\//i.test(variant) ? variant[0].toLowerCase() + variant.slice(1) : variant
  ))
}

/** True when `child` sits under `parent` after normalizing separators and drive-letter case. */
function isPathUnder(child, parent, repoRoot) {
  const parents = pathVariants(parent, repoRoot)
  const children = pathVariants(child, repoRoot)
  for (const childPath of children) {
    for (const parentPath of parents) {
      if (parentPath === '') continue
      if (childPath.length > parentPath.length && childPath.startsWith(parentPath + '/')) return true
    }
  }
  return false
}

/**
 * Resolve the cross-call run context (`repoRoot` / `workspace` / `outDir` / `taskName`).
 * Explicit params win; a carried runContext fills the gaps and must not conflict.
 */
function resolveRunContext(params) {
  const carried = params.runContext
  const pick = (field) => {
    const explicit = params[field] ?? null
    const inherited = carried == null || carried[field] == null ? null : carried[field]
    if (explicit != null && inherited != null && explicit !== inherited) {
      return { error: `runContext.${field} 与本次参数不一致：回传 ${inherited}，本次 ${explicit}` }
    }
    return { value: explicit ?? inherited }
  }
  const picked = {}
  for (const field of RUN_CONTEXT_FIELDS) {
    const result = pick(field)
    if (result.error !== undefined) return { ok: false, error: result.error }
    picked[field] = result.value
  }
  const repoRoot = picked.repoRoot ?? '.'
  const taskName = picked.taskName ?? 'slice-pipeline'
  const context = {
    repoRoot,
    workspace: picked.workspace ?? null,
    outDir: picked.outDir ?? (repoRoot + '/AIOut/' + taskName),
    taskName
  }
  for (const field of ['repoRoot', 'outDir', 'taskName']) {
    if (typeof context[field] !== 'string' || context[field].trim() === '') {
      return { ok: false, error: `runContext.${field} 必须是非空字符串` }
    }
  }
  if (context.workspace !== null
    && (typeof context.workspace !== 'string' || context.workspace.trim() === '')) {
    return { ok: false, error: 'runContext.workspace 必须是非空字符串或 null' }
  }
  return { ok: true, context }
}

/** Deliverable paths must stay inside outDir (no path traversal into the user's workspace). */
function checkDeliverablePaths(params, context) {
  const candidates = []
  for (const field of DELIVERABLE_PATH_FIELDS) {
    if (params[field] != null) candidates.push([field, params[field]])
  }
  if (isPlainObject(params.impl)) {
    for (const field of DELIVERABLE_PATH_FIELDS) {
      if (params.impl[field] != null) candidates.push([`impl.${field}`, params.impl[field]])
    }
  }
  for (const [field, value] of candidates) {
    if (typeof value !== 'string' || value.trim() === '') return `${field} 必须是非空字符串`
    if (!isPathUnder(value, context.outDir, context.repoRoot)) {
      return `${field} 必须位于 outDir 之下（outDir=${context.outDir}，实际=${value}）`
    }
  }
  return null
}

/** Reviewable deliverables must be named, otherwise the task book would show placeholders. */
function checkImplFields(params) {
  if (!isPlainObject(params.impl)) return null
  const missing = DELIVERABLE_PATH_FIELDS.filter(
    (field) => typeof params.impl[field] !== 'string' || params.impl[field].trim() === ''
  )
  if (missing.length > 0) return `${params.mode} 的 impl 缺少字段：${missing.join('、')}`
  return null
}

/** A required param counts as given only when it carries the type the mode needs. */
function isMissingParam(key, value) {
  const given = value[key]
  if (given == null) return true
  if (NON_BLANK_STRING_PARAMS.includes(key)) return typeof given !== 'string' || given.trim() === ''
  if (key === 'userFeedback') return typeof given !== 'string'
  if (key === 'round') return !(Number.isSafeInteger(given) && given >= 1)
  if (key === 'preflight') return typeof given === 'string' ? given.trim() === '' : !isPlainObject(given)
  return false
}

/** Validate the runtime parameters before any side effect starts. */
export function validateRunParams(params) {
  const value = params ?? {}
  if (!isPlainObject(value)) return { ok: false, error: '参数必须是对象' }
  const shapeError = checkParamShape(value)
  if (shapeError !== null) return { ok: false, error: shapeError }
  if (!MODES.includes(value.mode)) {
    return { ok: false, error: `mode 必须是 ${MODES.join(' / ')} 之一` }
  }
  if (value.mode === 'plan-only'
    && (typeof value.requirement !== 'string' || value.requirement.trim() === '')) {
    return { ok: false, error: 'plan-only 需要非空 requirement' }
  }
  if (value.mode === 'slice' && (
    typeof value.sliceId !== 'string' || value.sliceId.trim() === ''
    || value.plan === null || value.plan === undefined
  )) {
    return { ok: false, error: 'slice 需要非空白 sliceId 与 plan（plan-only 的返回值）' }
  }
  if (BATCH_MODES.includes(value.mode)) return { ok: true }
  const rule = MODE_RULES[value.mode]
  // design 的 codeDesign 只消费子代理交回的 plan JSON：需求与讨论结论已在 render 那一轮用过，
  // 回收时不再要求 Lead 重复传，避免长参数二次复制。
  const required = (value.mode === 'design' && value.codeDesign != null)
    ? rule.required.filter((key) => key !== 'requirement' && key !== 'discussionDigest')
    : rule.required
  const missing = required.filter((key) => isMissingParam(key, value))
  if (missing.length > 0) {
    return { ok: false, error: `${value.mode} 缺少必填参数：${missing.join('、')}` }
  }
  const forbidden = rule.forbidden.filter((key) => value[key] != null)
  if (forbidden.length > 0) {
    return { ok: false, error: `${value.mode} 不接受参数：${forbidden.join('、')}` }
  }
  if (value.mode === 'review' && value.round > 1
    && (typeof value.userFeedback !== 'string' || value.userFeedback.trim() === '')) {
    return { ok: false, error: `review 在 round=${value.round} 需要非空 userFeedback（round=1 才允许空串）` }
  }
  // impl 可由 implPath 提供：给对象就按交付字段校验，给路径则读盘后再校验（见 readStageFiles）。
  const implError = value.impl != null ? checkImplFields(value) : null
  if (implError !== null) return { ok: false, error: implError }
  if (value.mode !== 'review' && value.mode !== 'render-fix'
    && (value.impl != null || value.implPath != null || value.findings != null || value.findingsPath != null)) {
    return { ok: false, error: `${value.mode} 不接受 impl / implPath / findings / findingsPath` }
  }
  if (value.mode === 'review' && value.impl == null && value.implPath == null) {
    return { ok: false, error: 'review 缺少必填参数：impl 或 implPath' }
  }
  if (value.mode === 'render-fix' && value.impl == null && value.implPath == null) {
    return { ok: false, error: 'render-fix 缺少必填参数：impl 或 implPath' }
  }
  if (value.mode === 'render-fix' && value.findings == null && value.findingsPath == null) {
    return { ok: false, error: 'render-fix 缺少必填参数：findings 或 findingsPath' }
  }
  const context = resolveRunContext(value)
  if (!context.ok) return context
  const pathError = checkDeliverablePaths(value, context.context)
  if (pathError !== null) return { ok: false, error: pathError }
  return { ok: true, context: context.context }
}

/** Build workflow args: host-injected fields stay fixed, runtime fields may override. */
export function buildRunArgs({ params, config, states, pluginRoot }) {
  const checked = validateRunParams(params)
  if (!checked.ok) return checked
  const args = { ...buildPipelineArgs(config, states, pluginRoot) }
  for (const key of RUNTIME_KEYS) {
    if (params[key] != null) args[key] = params[key]
  }
  return { ok: true, args }
}

async function readJsonFile(path, label) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`${label} 读取失败：${path}（${error?.message ?? String(error)}）`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label} 不是合法 JSON：${path}（${error?.message ?? String(error)}）`)
  }
}

function assertPlanObject(plan, mode) {
  if (!isPlainObject(plan)) throw new Error(`${mode} 的 planFile 必须解析成对象`)
  return plan
}

/** The brief task book must carry both layers: rendering placeholder text instead is forbidden. */
const BRIEF_FILE_LINE = /[A-Za-z0-9_./\\-]+:\d+/
const BRIEF_VERIFY_HINT = /验证|verify|exit|ctest|cmake|ninja|make|msbuild|cargo|npm|node --test/i

function assertBriefObject(brief, mode) {
  if (!isPlainObject(brief)) throw new Error(`${mode} 的 briefFile 必须解析成对象`)
  const missing = ['sliceId', 'architecture', 'details'].filter(
    (key) => typeof brief[key] !== 'string' || brief[key].trim() === ''
  )
  if (missing.length > 0) throw new Error(`${mode} 的 briefFile 缺少字段：${missing.join('、')}`)
  // 与脚本侧 assertBriefShape 同一口径：brief 必须能直接交给 Tasker 执行。
  if (!BRIEF_FILE_LINE.test(brief.details)) {
    throw new Error(`${mode} 的 briefFile 的 details 必须包含至少一个 file:line（如 lib/x.js:42）`)
  }
  if (!BRIEF_VERIFY_HINT.test(brief.details)) {
    throw new Error(`${mode} 的 briefFile 的 details 必须写明验证命令（如 cmake --build … / ctest / node --test / exit 0）`)
  }
  return brief
}

/** 需要 plan.json 的阶段：其余阶段（design / render 之外的纯渲染）不读 plan。 */
const PLAN_MODES = ['brief', 'review', 'render-implement', 'render-fix']

/** Host-side file reads: the workflow VM has no fs, so plan/brief files are read here. */
async function readStageFiles(params, context) {
  const files = {}
  const fallback = PLAN_MODES.includes(params.mode) && context != null ? planJsonPath(context) : null
  const planPath = params.planFile ?? fallback
  if (planPath != null) {
    if (params.planFile == null) {
      // Lead 不传 planFile 时用宿主落盘的那份；不存在就直说是流水线状态没到这一步。
      try {
        files.plan = assertPlanObject(await readJsonFile(planPath, 'plan.json'), params.mode)
      } catch (error) {
        throw new Error('slice_pipeline_run 参数错误：' + params.mode + ' 的 planFile 未传且 ' + planPath
          + ' 不可用——先跑 design（mode="design" + codeDesign）让宿主落盘 plan.json'
          + '（' + (error?.message ?? String(error)) + '）')
      }
    } else {
      files.plan = assertPlanObject(await readJsonFile(planPath, 'planFile'), params.mode)
    }
    files.planPath = planPath
  }
  if (params.briefFile != null) {
    files.brief = assertBriefObject(await readJsonFile(params.briefFile, 'briefFile'), params.mode)
  }
  if (params.implPath != null) {
    files.impl = await readArtifactJson(params.implPath, context, 'implPath')
    const implError = checkImplFields({ mode: params.mode, impl: files.impl })
    if (implError !== null) throw new Error('slice_pipeline_run 参数错误：' + implError)
    // payload 里的 patchPath / docPath 同样受「必须在 outDir 下」约束：路径回收不能绕开这条硬门禁。
    const implPathError = checkDeliverablePaths({ impl: files.impl }, context)
    if (implPathError !== null) throw new Error('slice_pipeline_run 参数错误：implPath 的 ' + implPathError)
  }
  if (params.findingsPath != null) {
    const parsed = await readArtifactJson(params.findingsPath, context, 'findingsPath')
    // The reviewer writes an envelope `{ round, codeReview, ... }`; the script wants the codeReview body.
    files.findings = isPlainObject(parsed.codeReview) ? parsed.codeReview : parsed
  }
  // Both inputs end up in one host-written file: the task book only carries its absolute path, so the
  // tasker reads exactly the representation the host validated (never the envelope, never a bare relative path).
  if (params.mode === 'render-fix' && params.dryRun !== true
    && (params.findings != null || files.findings !== undefined)) {
    files.findingsPath = await writeFindingsFile({
      context, params, findings: params.findings ?? files.findings
    })
  }
  return files
}

/** 读 outDir 下的产物 JSON（impl / findings），拒绝越界与非 JSON。 */
async function readArtifactJson(artifactPath, context, label) {
  const absolute = resolve(String(artifactPath))
  const base = resolve(context.outDir)
  const rel = relative(base, absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} 必须位于 outDir 下：${artifactPath}`)
  }
  if (!/\.json$/i.test(absolute)) throw new Error(`${label} 必须是 .json 文件：${artifactPath}`)
  let text
  try {
    text = await readFile(absolute, 'utf8')
  } catch (error) {
    throw new Error(`${label} 读取失败：${artifactPath}（${error?.message ?? String(error)}）`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label} 不是合法 JSON：${artifactPath}（${error?.message ?? String(error)}）`)
  }
}

const REVIEW_DIR = 'reviews'

function reviewJsonPath(context, sliceId, round) {
  return join(context.outDir, REVIEW_DIR, `${sliceId}-review-r${round}.json`)
}

/**
 * Write the findings the tasker must read to `<outDir>/reviews/<sliceId>-findings-r<n>.json`.
 * The task book carries only this path: inlining the body grows with the finding count and
 * overruns MAX_RESULT_CHARS. The round-scoped name keeps fix rounds and review records apart.
 * sliceId / round are already validated by `validateRunParams` for `render-fix`.
 */
async function writeFindingsFile({ context, params, findings }) {
  const dir = join(context.outDir, REVIEW_DIR)
  const path = join(dir, `${sliceFileSlug(params)}-findings-r${params.round}.json`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(findings, null, 2), 'utf8')
    return path
  } catch (error) {
    throw new Error('findings 落盘失败（' + path + '）：' + (error?.message ?? String(error))
      + '；请检查 outDir 是否可写后重跑')
  }
}

/** Lead 派发的 reviewer 只回 reviewPath：读取 payload 文件，拒绝越界/非 JSON。 */
async function readReviewPayload(reviewPath, context) {
  const absolute = resolve(String(reviewPath))
  const base = resolve(context.outDir, REVIEW_DIR)
  const rel = relative(base, absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('codeReview.reviewPath 必须位于 ' + base + ' 下：' + reviewPath)
  }
  if (!/\.json$/i.test(absolute)) {
    throw new Error('codeReview.reviewPath 必须是 .json 文件：' + reviewPath)
  }
  let text
  try {
    text = await readFile(absolute, 'utf8')
  } catch (error) {
    throw new Error('codeReview.reviewPath 读取失败：' + reviewPath + '（' + (error?.message ?? String(error)) + '）')
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error('codeReview.reviewPath 不是合法 JSON：' + reviewPath + '（' + (error?.message ?? String(error)) + '）')
  }
  if (!isPlainObject(parsed)) {
    throw new Error('codeReview.reviewPath 必须解析成对象：' + reviewPath)
  }
  return parsed
}

const PROMPT_DIR = 'prompts'
const EXTERNAL_DIR = 'external'
const IMPL_DIR = 'impl'
/** 渲染阶段 → 任务书文件名里的阶段 slug（同一片同一轮重渲染会覆盖同名文件）。 */
const STAGE_SLUGS = {
  'design-render': 'design',
  'review-render': 'review',
  'render-implement': 'implement',
  'render-fix': 'fix'
}
const SAFE_NAME = /[^A-Za-z0-9._-]+/g
const PROMPT_PREVIEW_CHARS = 300

/** File-name slug of a slice id: `slice` when absent, every unsafe character collapsed to `_`. */
function sliceFileSlug(value) {
  return (typeof value.sliceId === 'string' && value.sliceId.trim() !== '')
    ? value.sliceId.trim().replace(SAFE_NAME, '_')
    : 'slice'
}

/**
 * 任务书文件名：`<sliceId>-<stage>[-r<round>].prompt.txt`，无 sliceId 时省略前缀。
 * 同一片同一阶段同一轮固定同名，重渲染即覆盖。
 */
function stageFileNameOf(value) {
  const slug = STAGE_SLUGS[value.mode] ?? 'stage'
  const round = Number.isSafeInteger(value.round) && value.round >= 1 ? `-r${value.round}` : ''
  const sliceId = (typeof value.sliceId === 'string' && value.sliceId.trim() !== '')
    ? value.sliceId.trim().replace(SAFE_NAME, '_') + '-'
    : ''
  return `${sliceId}${slug}${round}.prompt.txt`
}

/** Lead 侧派发用的任务书路径：`<outDir>/prompts/<文件名>`。 */
function taskBookPathOf(context, value) {
  return join(context.outDir, PROMPT_DIR, stageFileNameOf(value))
}

/**
 * 外部通道专用文件：`<outDir>/external/<文件名>`。
 * external_agent_run 只接受这个目录下的 promptPath，并用「文件全文」比对 promptSha12，
 * 所以文件正文严格等于被指纹的 prompt（不含任务书附加的指纹行与输出契约）；文件名与任务书同名，重渲染即覆盖。
 */
async function writeExternalPrompt(context, value) {
  const dir = join(context.outDir, EXTERNAL_DIR)
  const path = join(dir, stageFileNameOf(value))
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, value.prompt, 'utf8')
    return path
  } catch (error) {
    throw new Error('外部通道任务书落盘失败（' + path + '）：' + (error?.message ?? String(error))
      + '；请检查 outDir 是否可写后重跑')
  }
}

/**
 * Where the host lands a tasker payload: `<outDir>/impl/<sliceId>-<impl|fix>-r<round>.json`
 * (same round rerun overwrites). The stage name belongs in the name: implement and fix rounds
 * both start at round=1, so keying on the round alone lets the fix payload overwrite the
 * implement input the same tasker is about to be handed again.
 */
function implPayloadPathOf(context, value) {
  const round = Number.isSafeInteger(value.round) && value.round >= 1 ? value.round : 1
  const stage = value.mode === 'render-fix' ? 'fix' : 'impl'
  return join(context.outDir, IMPL_DIR, `${sliceFileSlug(value)}-${stage}-r${round}.json`)
}

/** 任务书文件正文：原始 prompt + 指纹 + 输出契约，子代理 read 这一个文件即可开工。 */
function taskBookText(value) {
  return [
    value.prompt,
    '',
    '## 任务书指纹（宿主附加）',
    `sha12: ${value.sha12}`,
    outputContractOf(value),
    ''
  ].join('\n')
}

/**
 * 写任务书文件；子代理只拿路径 + 指纹，Lead 不再复制十几 KB 正文。
 * 落盘失败必须硬失败（回包不内联全文）：失败即抛错，不存在「降级成内联全文」的中间态。
 */
async function writeTaskBook(context, value) {
  const path = taskBookPathOf(context, value)
  try {
    await mkdir(join(context.outDir, PROMPT_DIR), { recursive: true })
    await writeFile(path, taskBookText(value), 'utf8')
    return path
  } catch (error) {
    // 落盘失败等于本轮无法派发（回包不内联全文）：必须硬失败并把根因带出去，不留中间态。
    throw new Error('任务书落盘失败（' + path + '）：' + (error?.message ?? String(error))
      + '；请检查 outDir 是否可写后重跑')
  }
}

/** 交给 Lead 原样转发的短派发消息：只指路 + 指纹，不复述任务。 */
function dispatchMessageOf(value, taskBookPath) {
  return [
    `你的完整任务书在文件：${taskBookPath}`,
    `任务书指纹 sha12: ${value.sha12}`,
    '先 read 该文件全文，再严格按文件里的流程、纪律与输出契约执行；本条消息不是任务内容，不要凭它猜任务。'
  ].join('\n')
}

/** 读取 external_agent_run 写出的结果文件（outDir/external 下的 .json）。 */
async function readExternalResult(resultPath, context, label = 'codeDesign') {
  const absolute = resolve(String(resultPath))
  const base = resolve(context.outDir, 'external')
  const rel = relative(base, absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(label + '.resultPath 必须位于 ' + base + ' 下：' + resultPath)
  }
  if (!/\.json$/i.test(absolute)) throw new Error(label + '.resultPath 必须是 .json 文件：' + resultPath)
  let text
  try {
    text = await readFile(absolute, 'utf8')
  } catch (error) {
    throw new Error(label + '.resultPath 读取失败：' + resultPath + '（' + (error?.message ?? String(error)) + '）')
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(label + '.resultPath 不是合法 JSON：' + resultPath + '（' + (error?.message ?? String(error)) + '）')
  }
}

/** 盲审只给 brief 路径，不给内容；宿主把 plan.json 的架构层写成独立文件供对齐阶段读取。 */
function briefArchPath(context, sliceId, round) {
  return join(context.outDir, REVIEW_DIR, `${sliceId}-brief-arch-r${round}.md`)
}

async function ensureBriefArchFile({ context, params, files }) {
  const plan = files && files.plan
  const slice = (plan && Array.isArray(plan.slices))
    ? plan.slices.filter((item) => item && item.id === params.sliceId)[0]
    : null
  const architecture = (slice && isPlainObject(slice.brief) && typeof slice.brief.architecture === 'string')
    ? slice.brief.architecture.trim()
    : ''
  if (architecture === '') return null
  const path = briefArchPath(context, params.sliceId, params.round)
  try {
    await mkdir(join(context.outDir, REVIEW_DIR), { recursive: true })
    await writeFile(path, '# 本片 brief 架构层\n\n' + architecture + '\n', 'utf8')
    return path
  } catch {
    return null
  }
}

/** 读上一轮 review 落盘结果；错轮直接抛错（不允许跳轮/复用旧结果），缺文件返回 ok:false。 */
async function readPreviousReview({ context, params }) {
  const path = reviewJsonPath(context, params.sliceId, params.round - 1)
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return { ok: false, reason: '上一轮 review 结果缺失：' + path }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: '上一轮 review 结果不是合法 JSON：' + path }
  }
  if (!isPlainObject(parsed) || typeof parsed.round !== 'number') {
    return { ok: false, reason: '上一轮 review 结果格式不正确：' + path }
  }
  if (parsed.round !== params.round - 1) {
    throw new Error('上一轮 review 结果 round=' + parsed.round
      + ' 与 round-1（' + (params.round - 1) + '）不一致：拒绝跳轮或复用旧结果（' + path + '）')
  }
  return { ok: true, previousReview: parsed, path }
}

function implFileList(impl) {
  const raw = isPlainObject(impl) ? impl.filesChanged : ''
  if (typeof raw !== 'string') return []
  return raw.split(/[\n,;]+/).map((item) => item.trim()).filter((item) => item !== '')
}

function previousFindingFiles(previousReview) {
  const review = previousReview && previousReview.codeReview
  const findings = (review && Array.isArray(review.findings)) ? review.findings : []
  return new Set(findings
    .map((item) => item && item.file)
    .filter((file) => typeof file === 'string' && file !== '' && file !== 'N/A'))
}

async function readDeltaText({ context, params, impl }) {
  const declared = (isPlainObject(impl) && typeof impl.fixDeltaPath === 'string' && impl.fixDeltaPath !== '')
    ? impl.fixDeltaPath
    : ''
  const path = declared || join(context.outDir, `${params.sliceId}-fix-r${params.round - 1}.patch`)
  if (declared && !isPathUnder(declared, context.outDir, context.repoRoot)) {
    return { ok: false, path, reason: '增量 patch 路径不在 outDir 下：' + declared }
  }
  try {
    return { ok: true, path, text: await readFile(path, 'utf8') }
  } catch {
    return { ok: false, path, reason: '本轮修复增量 patch 缺失：' + path }
  }
}

const LARGE_DELTA_LINES = 500

/**
 * Type declarations added by one genuinely new file. Both the Git new-file marker and the
 * `/dev/null` old header are required; ambiguous or malformed sections return no types.
 */
function addedTypeNamesForNewFile(patchText, targetPath) {
  const types = new Set()
  let file = ''
  let newFile = false
  let sawNewMode = false
  let sawNullOldHeader = false
  let inHunk = false
  for (const raw of String(patchText ?? '').split('\n')) {
    const line = stripCr(raw)
    if (line.startsWith('diff --git ')) {
      file = diffHeaderPath(line) ?? ''
      newFile = false
      sawNewMode = false
      sawNullOldHeader = false
      inHunk = false
      continue
    }
    if (file !== targetPath) continue
    if (!inHunk && line.startsWith('new file mode ')) {
      sawNewMode = true
      continue
    }
    if (!inHunk && line === '--- /dev/null') {
      sawNullOldHeader = true
      continue
    }
    if (line.startsWith('@@')) {
      inHunk = true
      newFile = sawNewMode && sawNullOldHeader
      continue
    }
    if (!newFile || !inHunk || !line.startsWith('+') || line.startsWith('+++')) continue
    const match = /^\s*(?:(?:export|default|declare|public|private|protected|internal|static|sealed|abstract|partial|final|readonly|unsafe|new|extern|file|ref)\s+)*(?:class|struct|interface|enum|record)\s+(?:(?:class|struct)\s+)?([A-Za-z_$][\w$]*)/.exec(line.slice(1))
    if (match !== null) types.add(match[1])
  }
  return [...types]
}

/** Whether one symbol is explicitly owned by `Type` in dotted or C++ qualified notation. */
function symbolBelongsToType(symbol, type) {
  return symbol === type
    || symbol.startsWith(type + '.') || symbol.startsWith(type + '::')
    || symbol.includes('.' + type + '.') || symbol.includes('::' + type + '::')
}

/** 判定本轮 review 实际范围；显式 incremental 不满足条件时报错，不静默降级。 */
async function resolveReviewScope({ params, context, impl }) {
  const explicitIncremental = params.reviewScope === 'incremental'
  const full = (reason) => {
    if (explicitIncremental) {
      throw new Error('reviewScope=incremental 条件不满足：' + reason + '；如需继续请改用 reviewScope=full')
    }
    return { scope: 'full', reason, previousReview: null, delta: null, changedSymbols: null, files: null, scopeWarning: '' }
  }
  if (params.reviewScope === 'full') return full('用户要求全量复审')
  if (params.round <= 1) return full('round=1（首轮必须全量）')
  const previous = await readPreviousReview({ context, params })
  if (!previous.ok) return full(previous.reason)
  const implValue = isPlainObject(impl) ? impl : {}
  if (implValue.contractChanged === true) return full('修复声明改了公共签名/共享布局/默认行为')
  const changedSymbols = Array.isArray(implValue.changedSymbols)
    ? implValue.changedSymbols.filter((item) => typeof item === 'string' && item !== '')
    : []
  const delta = await readDeltaText({ context, params, impl: implValue })
  if (!delta.ok) return full(delta.reason)
  if (delta.text.length > MAX_PACKAGE_CHARS) return full('增量 patch 过大（>' + MAX_PACKAGE_CHARS + ' 字符）')
  const deltaStats = parsePatchStats(delta.text)
  const deltaFiles = deltaStats.files.map((file) => file.path)
  const missing = implFileList(implValue).filter((file) => !deltaFiles.includes(file))
  if (missing.length > 0) return full('增量 patch 未覆盖 filesChanged：' + missing.join('、'))
  const knownFiles = previousFindingFiles(previous.previousReview)
  const outOfSet = deltaFiles.filter((file) => !knownFiles.has(file))
  const scopeNote = typeof implValue.scopeNote === 'string' ? implValue.scopeNote.trim() : ''
  if (outOfSet.length > 0 && scopeNote === '') {
    return full('修复改到上一轮 findings 之外的文件且未给 scopeNote：' + outOfSet.join('、'))
  }
  let closedType = null
  if (changedSymbols.length > 6 && deltaFiles.length === 1 && outOfSet.length === 0) {
    try {
      const fullPatch = await readFile(params.patchPath, 'utf8')
      const types = addedTypeNamesForNewFile(fullPatch, deltaFiles[0])
      closedType = types.find((type) => changedSymbols.every((symbol) => symbolBelongsToType(symbol, type))) ?? null
    } catch {
      // A missing or unreadable full patch cannot prove a closed impact surface: keep the full review.
      closedType = null
    }
  }
  if (changedSymbols.length > 6 && closedType === null) {
    return full('变更符号 ' + changedSymbols.length + ' 个（>6，且不属于影响面封闭的本片新增类型）')
  }
  const warnings = []
  if (outOfSet.length > 0) {
    warnings.push('本轮改动包含上一轮 findings 之外的文件：' + outOfSet.join('、') + '（impl.scopeNote：' + scopeNote + '）')
  }
  if (closedType !== null) {
    warnings.push('变更符号 ' + changedSymbols.length + ' 个，但均属本片新增类型 ' + closedType
      + '，且 delta 仅触及该新文件、未越出上一轮 findings 文件集；按封闭影响面保留增量复审。')
  }
  const deltaLines = deltaStats.added + deltaStats.removed
  if (deltaLines > LARGE_DELTA_LINES) {
    warnings.push('本轮增量 patch 较大（+' + deltaStats.added + '/-' + deltaStats.removed + '，共 '
      + deltaLines + ' 行）；请重点抽查关键 hunk，体量本身不触发全量升级。')
  }
  return {
    scope: 'incremental',
    reason: null,
    previousReview: previous.previousReview,
    delta,
    changedSymbols,
    files: deltaFiles,
    scopeWarning: warnings.join('\n')
  }
}

/**
 * Write this review round to `<outDir>/reviews/<sliceId>-review-r<n>.json` for the next round.
 * `reviewAlignment` is stored next to `codeReview` because it is a separate record (blind count,
 * withdrawn count, source tally) that cannot be recomputed from the findings themselves; the next
 * round reads both through one file.
 */
async function persistReviewResult({ context, params, value }) {
  if (!isPlainObject(value) || value.mode !== 'review' || !isPlainObject(value.codeReview)) return null
  if (typeof value.round !== 'number') return null
  const dir = join(context.outDir, REVIEW_DIR)
  const path = reviewJsonPath(context, params.sliceId, value.round)
  const payload = {
    round: value.round,
    sliceId: (typeof value.sliceId === 'string') ? value.sliceId : params.sliceId,
    reviewScope: value.reviewScope ?? null,
    verdict: value.codeReviewVerdict ?? null,
    redCount: value.redCount ?? null,
    upgradeReason: value.upgradeReason ?? null,
    previousFindings: value.previousFindings ?? null,
    reviewAlignment: value.reviewAlignment ?? null,
    codeReview: value.codeReview,
    savedAt: new Date().toISOString()
  }
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(payload, null, 2), 'utf8')
    return path
  } catch {
    return null
  }
}

// --- design 溯源（0.9.0） ---------------------------------------------------
// 目的：render-implement 之前必须真的跑过 design；plan.json 必须原样保留 design 的切片，
// brief 必须引用 design research 里的 file:line/文件，不能凭记忆手写。
const PLAN_FILE = 'plan.json'

function planJsonPath(context) {
  return join(context.outDir, PLAN_FILE)
}

/**
 * 把本片讨论记录合并进 <outDir>/plan.json 的 slices[i].discussion 并回写。
 * Lead 只交讨论结论对象，不读也不写 plan 文件内容。
 */
async function mergeSliceDiscussion({ context, params, files }) {
  const plan = isPlainObject(files.plan) ? files.plan : null
  if (plan === null) throw new Error('discussion 需要 plan.json：请先跑 design 回收')
  const sliceId = params.sliceId
  const slices = Array.isArray(plan.slices) ? plan.slices : []
  const index = slices.findIndex((slice) => slice && slice.id === sliceId)
  if (index === -1) throw new Error('discussion.sliceId=' + JSON.stringify(sliceId) + ' 不在 plan.json 里')
  const given = params.discussion.sliceId ?? sliceId
  if (given !== sliceId) {
    throw new Error('discussion.sliceId=' + JSON.stringify(given) + ' 与本片 ' + JSON.stringify(sliceId) + ' 不一致')
  }
  const nextPlan = {
    ...plan,
    slices: slices.map((slice, at) => (at === index ? { ...slice, discussion: { ...params.discussion, sliceId } } : slice))
  }
  // 宿主只写 outDir 内的产物：显式 planFile 可能指向别处，那种情况拒绝合并而不是覆盖外部文件。
  const planPath = files.planPath ?? planJsonPath(context)
  if (!isPathUnder(planPath, context.outDir, context.repoRoot)) {
    throw new Error('discussion 需要 plan 位于 outDir 内（当前 planFile=' + planPath + '）：'
      + '请改用 ' + planJsonPath(context) + ' 或去掉 planFile（宿主默认用 <outDir>/plan.json）')
  }
  await writeFile(planPath, JSON.stringify(nextPlan, null, 2), 'utf8')
  files.plan = nextPlan
  return planPath
}

const OUT_OF_SCOPE_FILE = 'out-of-scope.md'

/**
 * 跨任务「不做」知识库：放在 outDir 的上一级（默认 `AIOut/out-of-scope.md`），
 * 由宿主按任务名分段维护，后续任务的 design 直接读它，不重复讨论已被拒绝的方案。
 */
function outOfScopePathOf(context) {
  return join(dirname(context.outDir), OUT_OF_SCOPE_FILE)
}

const OUT_OF_SCOPE_HEADER = [
  '# 明确不做的需求（跨任务知识库）',
  '',
  '> 由 dsh-slice-pipeline 维护：每次 design 回收时按任务名分段重写本任务那一段；',
  '> 新任务设计前先读本文件，已被拒绝的方案不要重复讨论。'
].join('\n')

/** 任务名进标题前先归一：压平空白、去掉开头的 `#`，避免拼出新的伪段落。 */
function outOfScopeName(taskName) {
  const name = String(taskName ?? '').replace(/\s+/g, ' ').trim().replace(/^#+\s*/, '')
  return name === '' ? 'task' : name
}

/** 一段的正文：没有出界项也留一句，避免空段落让读者以为文件坏了。 */
function outOfScopeBody(entries) {
  if (entries.length === 0) return '（本次设计没有明确出界项）'
  return entries.map((entry) => `- **${entry.topic}**：${entry.reason}`).join('\n')
}

/**
 * 解析知识库的任务段：只认 `## <任务名>`，正文到下一个 `## ` 为止。
 * 以 `#` 开头的伪段落（早期版本把文件头当段写坏的产物）直接丢弃，下次写入自愈。
 */
function parseOutOfScopeSections(text) {
  const sections = []
  const marks = [...String(text ?? '').matchAll(/^## (.*)$/gm)]
  for (let index = 0; index < marks.length; index += 1) {
    const name = marks[index][1].trim()
    if (name === '' || name.startsWith('#')) continue
    const start = marks[index].index + marks[index][0].length
    const end = index + 1 < marks.length ? marks[index + 1].index : text.length
    sections.push({ name, body: text.slice(start, end).trim() })
  }
  return sections
}

/** 渲染整份知识库：固定头部 + 各任务段，段间一个空行、结尾一个换行。 */
function renderOutOfScopeFile(sections) {
  const blocks = sections.map((section) => `## ${section.name}\n\n${section.body}`)
  return `${OUT_OF_SCOPE_HEADER}\n\n${blocks.join('\n\n')}\n`
}

/** 合并写入知识库：只替换本任务那一段，其他任务段落原样保留（同输入两次结果恒等）。 */
async function mergeOutOfScope({ context, value }) {
  const entries = Array.isArray(value && value.outOfScope) ? value.outOfScope : []
  const path = outOfScopePathOf(context)
  let existing = ''
  try {
    existing = await readFile(path, 'utf8')
  } catch {
    existing = ''
  }
  const name = outOfScopeName(context.taskName)
  const kept = parseOutOfScopeSections(existing).filter((section) => section.name !== name)
  const text = renderOutOfScopeFile([...kept, { name, body: outOfScopeBody(entries) }])
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, 'utf8')
    return { outOfScopePath: path, outOfScopeCount: entries.length }
  } catch (error) {
    // 知识库是跨任务共享产物：写不进去要留原因，但不阻断本次 design（plan.json 已有同一份清单）。
    return { outOfScopePath: null, outOfScopeCount: entries.length, outOfScopeError: String(error?.message ?? error) }
  }
}

const DESIGN_FILE = 'design.json'
const DESIGN_SLICE_FIELDS = ['title', 'scope', 'acceptance']

function designJsonPath(context) {
  return join(context.outDir, DESIGN_FILE)
}

/** 设计结果的稳定指纹：同一份 plan 的 JSON 序列化哈希。 */
function designRefOf(plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex')
}

/**
 * 把 design 结果落盘：`design.json`（溯源用）+ `plan.json`（后续阶段直接读）。
 * 两份都由宿主写，Lead 不必读写 plan 内容；写入失败也返回 designRef 便于报错对照。
 */
async function writeDesignArtifact({ context, value }) {
  if (!isPlainObject(value) || value.mode !== 'design' || !isPlainObject(value.plan)) return null
  const designRef = designRefOf(value.plan)
  const designPath = designJsonPath(context)
  const planPath = planJsonPath(context)
  const payload = {
    designRef,
    plan: value.plan,
    decisions: Array.isArray(value.decisions) ? value.decisions : [],
    openQuestions: Array.isArray(value.openQuestions) ? value.openQuestions : [],
    createdAt: new Date().toISOString()
  }
  // plan.json = design 的 plan 原样 + 顶层 designRef（render-implement 的溯源校验读这两个字段）。
  const planDoc = { ...value.plan, designRef }
  try {
    await mkdir(context.outDir, { recursive: true })
    await writeFile(designPath, JSON.stringify(payload, null, 2), 'utf8')
    await writeFile(planPath, JSON.stringify(planDoc, null, 2), 'utf8')
    return { designRef, designPath, planPath }
  } catch {
    return { designRef, designPath: null, planPath: null }
  }
}

/**
 * design 回包瘦身：Lead 只要 designRef / 产物路径 / 切片清单，
 * 不需要把整份 plan（含每片 research 正文）留在自己的上下文里。
 */
function slimDesignResult(value, artifact) {
  const slices = Array.isArray(value.plan && value.plan.slices) ? value.plan.slices : []
  const slimSlices = slices.map((slice) => ({
    id: slice && slice.id,
    title: slice && slice.title,
    hasBrief: isPlainObject(slice && slice.brief),
    researchRefs: researchRefsOf(slice).length
  }))
  const { plan, ...rest } = value
  return {
    ...rest,
    ...artifact,
    slices: slimSlices,
    notYetSpecifiedCount: Array.isArray(value.notYetSpecified) ? value.notYetSpecified.length : 0,
    outOfScopeCount: Array.isArray(value.outOfScope) ? value.outOfScope.length : 0,
    planOmitted: true
  }
}

function researchRefsOf(slice) {
  const research = isPlainObject(slice && slice.research) ? slice.research : {}
  const symbols = Array.isArray(research.symbols) ? research.symbols : []
  const files = Array.isArray(research.files) ? research.files : []
  return [...symbols, ...files]
    .filter((item) => typeof item === 'string' && item.trim() !== '')
}

/** render-implement 前的 design 溯源校验；config.designProvenance 控制 enforce/warn/off。 */
async function enforceDesignProvenance({ params, context, files, config, logger }) {
  const mode = (config && config.designProvenance) || 'enforce'
  if (mode === 'off') return
  const plan = isPlainObject(files.plan) ? files.plan : null
  if (plan === null) return
  const planSlices = Array.isArray(plan.slices) ? plan.slices : []
  const problems = []
  const designRef = typeof plan.designRef === 'string' ? plan.designRef.trim() : ''
  if (designRef === '') {
    problems.push('plan.json 缺少 designRef：请先运行 mode="design"，把返回的 designRef 写进 plan.json 顶层（不要绕过设计手写 brief）')
  } else {
    let design = null
    try {
      design = JSON.parse(await readFile(designJsonPath(context), 'utf8'))
    } catch {
      problems.push('design.json 不存在或不可读：请先运行 design（' + designJsonPath(context) + '）')
    }
    if (design !== null) {
      if (designRefOf(design.plan) !== designRef) {
        problems.push('designRef 与 design.json 不匹配：plan.json 不是由这份 design 产出的')
      }
      const designSlices = Array.isArray(design.plan && design.plan.slices) ? design.plan.slices : []
      const byId = new Map(designSlices.map((slice) => [slice && slice.id, slice]))
      const designIds = designSlices.map((slice) => slice && slice.id)
      const planIds = planSlices.map((slice) => slice && slice.id)
      if (JSON.stringify(planIds) !== JSON.stringify(designIds)) {
        problems.push('plan.slices 与 design 的切片集合不一致：不得在 design 之外增删切片')
      }
      planSlices.forEach((slice) => {
        const source = byId.get(slice && slice.id)
        if (!source) return
        DESIGN_SLICE_FIELDS.forEach((key) => {
          if (String(slice[key] ?? '') !== String(source[key] ?? '')) {
            problems.push('slice ' + String(slice.id) + ' 的 ' + key + ' 与 design 不一致：plan.json 必须原样保留 design 的切片定义')
          }
        })
      })
      const planSlice = planSlices.find((slice) => slice && slice.id === params.sliceId)
      const brief = isPlainObject(planSlice && planSlice.brief)
        ? planSlice.brief
        : (isPlainObject(files.brief) ? files.brief : null)
      const target = byId.get(params.sliceId)
      if (brief !== null && target) {
        const refs = researchRefsOf(target)
        const details = typeof brief.details === 'string' ? brief.details : ''
        const hits = refs.filter((ref) => details.includes(ref)).length
        const required = refs.length === 0 ? 0 : Math.min(2, refs.length)
        if (refs.length > 0 && hits < required) {
          problems.push('brief.details 只引用了 ' + hits + '/' + required + ' 个 design research 符号：'
            + 'brief 必须从 design 的 research 提炼，不能凭记忆写 file:line')
        }
      }
    }
  }
  if (problems.length === 0) return
  const message = 'design 溯源校验失败：' + problems.join('；')
  if (mode === 'warn') {
    logger.warn('slice-pipeline: ' + message + '（warn 模式，继续）')
    return
  }
  throw new Error('slice_pipeline_run 参数错误：' + message)
}

/**
 * Test files: a `test` / `tests` / `__tests__` path segment (any case) or a `*.test.*` / `*_test.*`
 * file name. Their fixtures may legitimately equal a slice id, so the gate exempts string literals
 * there — nothing else (see `testFileScanTarget`).
 */
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)[^/]+(?:\.test|_test)\.[^/]+$/i

/** `test(` / `describe(` / `it(` declaration: its string argument is a test name, not fixture data. */
const TEST_NAME_LINE = /^\s*(?:await\s+)?(?:test|describe|it)(?:\.\w+)*\s*\(/

/** String literal contents: fixture values live here, so they are dropped before matching. */
const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g

/**
 * What to scan on an added line of a test file. Test names, comments and identifiers stay gated;
 * only string literal contents are exempt. Quotes inside a comment leave the rest of the line
 * unmatched, which keeps the scan fail-closed.
 */
function testFileScanTarget(line) {
  if (TEST_NAME_LINE.test(line.slice(1))) return line
  return line.replace(STRING_LITERAL, "''")
}

/** Path of a `+++ b/<path>` header line; null when the line is not one (or names no file). */
function plusHeaderPathOf(line) {
  const match = /^\+\+\+ b\/(.+)$/.exec(line)
  return match === null ? null : match[1]
}

/**
 * Slice-information isolation: added patch lines must not carry the slice id or title.
 * Deliverable file names are exempt. Only `+` content lines are scanned, and the scan is
 * fail-closed: a file header the parser cannot read counts as a production file.
 */
function assertNoSliceLeak(patchText, slice) {
  const needles = [slice?.id, slice?.title]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
  if (needles.length === 0) return
  // 按标识符边界匹配：S1 不应命中 S10，但应命中 S1_foo / S1: / 中文标题。
  const matchers = needles.map((needle) => ({
    needle,
    pattern: new RegExp('(?:^|[^A-Za-z0-9])' + needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9])')
  }))
  const hits = []
  const lines = String(patchText ?? '').split('\n')
  let file = ''
  let inHunk = false
  let afterRemoval = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripCr(lines[index])
    // Every `diff --git` line starts a new file section: reset first, so an unparsable path falls
    // back to the production-file scan instead of inheriting the previous (possibly exempt) file.
    if (line.startsWith('diff --git ')) {
      file = diffHeaderPath(line) ?? ''
      inHunk = false
      afterRemoval = false
      continue
    }
    if (inHunk) {
      // Inside a hunk every `+` line is added content — including one that reads `+++ b/<path>`.
      if (!line.startsWith('+')) continue
      const target = TEST_PATH.test(file) ? testFileScanTarget(line) : line
      for (const { needle, pattern } of matchers) {
        if (pattern.test(target)) {
          hits.push('第 ' + (index + 1) + ' 行含 "' + needle + '"')
          break
        }
      }
      continue
    }
    if (line.startsWith('@@')) {
      inHunk = true
      afterRemoval = false
      continue
    }
    // `+++` is a file header only right after `---` and before the first hunk of that file.
    if (afterRemoval && line.startsWith('+++ ')) {
      file = plusHeaderPathOf(line) ?? ''
      afterRemoval = false
      continue
    }
    afterRemoval = line.startsWith('--- ')
  }
  if (hits.length > 0) {
    throw new Error('patch 新增行包含切片信息（禁止写切片 id/标题/序号）：'
      + hits.slice(0, 5).join('；') + (hits.length > 5 ? ' 等 ' + hits.length + ' 处' : ''))
  }
}

/**
 * 生成一次审查的审查包：patch 全文 + 薄文档 + 统计 + 范围/验收 + 预检结果。
 * 读不到 patch 时返回 skip 原因（调用方记 warning 并回退到按路径读取），不阻塞审查。
 */
async function buildReviewPackage({ params, context, files, scopeInfo }) {
  const plan = files && files.plan
  const slice = (plan && Array.isArray(plan.slices))
    ? plan.slices.filter((item) => item && item.id === params.sliceId)[0]
    : null
  if (!slice) return { ok: false, reason: 'plan 里找不到 sliceId "' + params.sliceId + '"' }
  const dir = join(context.outDir, REVIEW_DIR)
  const filePath = join(dir, params.sliceId + '-package-r' + params.round + '.md')
  // 聚焦复审包：只给上一轮 findings + delta + 变更符号，不内联全量 patch。
  if (scopeInfo && scopeInfo.scope === 'incremental') {
    const deltaText = (scopeInfo.delta && typeof scopeInfo.delta.text === 'string') ? scopeInfo.delta.text : ''
    // 硬门禁对增量同样生效：复审只看 delta，漏掉就没人再看这段新增行了。
    assertNoSliceLeak(deltaText, slice)
    const stats = parsePatchStats(deltaText)
    const body = renderFocusedReviewPackage({
      slice,
      round: params.round,
      previousReview: scopeInfo.previousReview,
      deltaText,
      deltaPath: (scopeInfo.delta && scopeInfo.delta.path) ? scopeInfo.delta.path : '',
      changedSymbols: scopeInfo.changedSymbols,
      files: scopeInfo.files,
      scopeWarning: scopeInfo.scopeWarning,
      preflight: params.preflight,
      userFeedback: params.userFeedback,
      patchPath: params.patchPath
    })
    await mkdir(dir, { recursive: true })
    await writeFile(filePath, body, 'utf8')
    return {
      ok: true,
      meta: {
        path: filePath,
        mode: 'focused',
        bytes: Buffer.byteLength(body),
        files: stats.files.length,
        hunks: stats.hunks,
        added: stats.added,
        removed: stats.removed,
        docMissing: false
      }
    }
  }
  let patchText
  try {
    patchText = await readFile(params.patchPath, 'utf8')
  } catch (error) {
    return { ok: false, reason: 'patchPath 读取失败：' + params.patchPath }
  }
  let docText = ''
  let docMissing = false
  if (typeof params.docPath === 'string' && params.docPath !== '') {
    try {
      docText = await readFile(params.docPath, 'utf8')
    } catch (error) {
      docMissing = true
    }
  }
  const stats = parsePatchStats(patchText)
  assertNoSliceLeak(patchText, slice)
  const mode = (patchText.length + docText.length > MAX_PACKAGE_CHARS) ? 'index-only' : 'full'
  const trimmed = extractThinDocForReview(docText)
  const body = renderReviewPackage({
    slice,
    round: params.round,
    generatedAt: new Date().toISOString(),
    preflight: params.preflight,
    userFeedback: params.userFeedback,
    stats,
    patchPath: params.patchPath,
    docPath: params.docPath,
    patchText,
    docText: docMissing ? '（薄文档读取失败：请按路径确认它是否存在）' : trimmed.text,
    docMode: docMissing ? 'full' : trimmed.mode,
    docModeReason: trimmed.reason ?? '',
    mode
  })
  await mkdir(dir, { recursive: true })
  await writeFile(filePath, body, 'utf8')
  return {
    ok: true,
    meta: {
      path: filePath,
      mode,
      bytes: Buffer.byteLength(body),
      files: stats.files.length,
      hunks: stats.hunks,
      added: stats.added,
      removed: stats.removed,
      docMissing,
      docMode: docMissing ? 'full' : trimmed.mode
    }
  }
}

/** Stage modes carry the resolved context in args so the VM computes the same runContext. */
function applyStageArgs(args, { context, files, briefPath }) {
  args.repoRoot = context.repoRoot
  args.taskName = context.taskName
  args.outDir = context.outDir
  if (context.workspace != null) args.workspace = context.workspace
  if (files.plan !== undefined) args.plan = files.plan
  if (files.brief !== undefined) args.brief = files.brief
  if (files.impl !== undefined) args.impl = files.impl
  if (files.findings !== undefined) args.findings = files.findings
  // The fix task book carries the findings path only: the review body stays on disk (inlining overruns MAX_RESULT_CHARS).
  if (files.findingsPath !== undefined) args.findingsPath = files.findingsPath
  // 两段式审查要对齐阶段自己 read 这份 brief：只传路径，内容不进盲审阶段的上下文。
  if (briefPath != null) args.briefPath = briefPath
}

/** 0.10.0：把该角色配置的 reasoning effort 附到任务书结果里，Lead 直接传给 subagent。 */
function attachDispatchHints(value, config) {
  if (!isPlainObject(value)) return value
  const efforts = (config && config.reasoningEfforts) || {}
  if (value.mode === 'design-render') {
    return { ...value, reasoningEffort: efforts.designer || null }
  }
  if (value.mode === 'review-render') {
    return { ...value, reasoningEffort: efforts.reviewer || null }
  }
  if (value.mode === 'render-implement' || value.mode === 'render-fix') {
    return { ...value, reasoningEffort: efforts.task || null }
  }
  return value
}

/** Attach the host-side sha12 and fail fast instead of truncating an oversized task book. */
function finalizeStageValue(value) {
  if (!isPlainObject(value) || typeof value.prompt !== 'string' || !RENDER_MODES.includes(value.mode)) {
    return value
  }
  if (value.prompt.length > MAX_RESULT_CHARS) {
    throw new Error(`slice_pipeline_run ${value.mode} 的任务书 ${value.prompt.length} 字符，`
      + `超过 MAX_RESULT_CHARS=${MAX_RESULT_CHARS}；按契约不截断，请缩小 brief / impl 后重试`)
  }
  return { ...value, sha12: promptIdOf(value.prompt) }
}

/**
 * 派发参数提示：`subagent` 的 provider / model / reasoning_effort 必须成组出现（只给 effort 会被拒），
 * 而实例没开 `modelSelection` 时三个参数根本不存在——那时整组省略、按 profile 默认跑并如实报档位。
 */
function dispatchHintOf(value, config, probe) {
  const role = value.mode === 'design-render'
    ? 'designer'
    : (value.mode === 'review-render' ? 'reviewer' : 'task')
  const raw = config && config.roles ? config.roles[role] : null
  const route = (typeof raw === 'string' && raw.includes('/')) ? raw.trim() : null
  const split = route === null ? null : route.indexOf('/')
  const provider = split === null ? null : route.slice(0, split)
  const model = split === null ? null : route.slice(split + 1)
  const effort = (typeof value.reasoningEffort === 'string' && value.reasoningEffort !== '')
    ? value.reasoningEffort
    : null
  // exposed: true=本会话 subagent 暴露了三个覆写参数；false=没暴露；null=探测不到（注册表不可用）
  // 外部 agent 通道（externalAgents.<role>.enabled）：走 external_agent_run，与 subagent 的覆写开关无关。
  if (value.external === true) {
    return {
      role,
      channel: 'external_agent_run',
      provider: null,
      model: null,
      reasoningEffort: effort,
      modelSelectionExposed: null,
      guidance: 'external',
      promptPath: value.promptPath,
      promptSha12: value.sha12,
      rule: '走 external_agent_run（外部 CLI）：promptPath 传本角色这份文件（正文就是被指纹的 prompt）、'
        + 'promptSha12 传 sha12、schema 传本次回包的 outputSchema、cwd 传 repoRoot、outDir 传本任务输出目录、'
        + 'effortLevel 传下面这个档位；不要用 subagent 派发，external_agent_run 是另一个通道、与 modelSelection 开关无关',
      example: `external_agent_run({ role: '${role}', promptPath: '${value.promptPath}', promptSha12: '${value.sha12}', `
        + 'schema: outputSchema, cwd: repoRoot, outDir'
        + (effort === null ? '' : `, effortLevel: '${effort}'`) + ' })'
    }
  }
  const exposed = isPlainObject(probe) && typeof probe.exposed === 'boolean' ? probe.exposed : null
  const canPassRoutes = route !== null && exposed !== false
  const args = ['name', 'description', 'cwd', 'prompt: dispatchMessage']
  if (canPassRoutes) {
    args.push(`provider: '${provider}'`, `model: '${model}'`)
    if (effort !== null) args.push(`reasoning_effort: '${effort}'`)
  }
  if (route === null) {
    // 角色没配 provider/model：没有可抄的成组参数，别留「必须一起给」却给不出示例的自相矛盾。
    return {
      role,
      channel: 'subagent',
      provider: null,
      model: null,
      reasoningEffort: effort,
      modelSelectionExposed: exposed,
      guidance: 'no-route',
      rule: '本会话没有给该角色配置 provider/model：三个覆写参数整组省略，用 profile 默认路由跑；'
        + '汇报里写明实际模型与档位',
      example: null
    }
  }
  const rule = exposed === false
    ? '整组省略——本会话 subagent 未暴露 provider/model/reasoning_effort（modelSelection 关闭），按 profile 默认跑并在汇报里写明实际档位；不要重试、不要伪造档位'
    : exposed === true
      ? '成组传——本会话 subagent 暴露了三个覆写参数，provider / model / reasoning_effort 必须一起给；报不被允许时改回整组省略'
      : '先试成组传——探测不到 subagent 的参数表；若报 "child model selection is disabled" 就整组省略，按 profile 默认跑并如实报档位'
  return {
    role,
    channel: 'subagent',
    provider,
    model,
    reasoningEffort: effort,
    modelSelectionExposed: exposed,
    guidance: exposed === false ? 'omit-all' : (exposed === true ? 'pass-all' : 'try-pass-all'),
    rule,
    example: route === null ? null : `subagent({ ${args.join(', ')} })`
  }
}

/** Lead-only timer instructions for non-external designer/reviewer subagents. */
function convergenceReminderOf(value, config) {
  const role = value.mode === 'design-render'
    ? 'designer'
    : (value.mode === 'review-render' ? 'reviewer' : null)
  const configured = config?.convergenceReminderMinutes
  const intervalMinutes = Number.isSafeInteger(configured)
    ? configured
    : DEFAULT_CONVERGENCE_REMINDER_MINUTES
  if (role === null || value.external === true || intervalMinutes === 0) return null
  return {
    role,
    intervalMinutes,
    startInstruction: 'subagent 返回名字后立即用 timer.args 调 pwsh，记录 agent ↔ jobId；不要用 wait_agent 代替后台计时。',
    timer: {
      tool: 'pwsh',
      args: {
        command: 'Start-Sleep -Seconds ' + (intervalMinutes * 60),
        description: 'Wait ' + intervalMinutes + ' minutes for ' + role + ' convergence',
        run_in_background: true
      }
    },
    onFire: [
      '先用 list_agents 核对目标；inactive 不等于完成，必须结合完成通知或结果产物判断。',
      '目标仍 running 时，以 messageTemplate 为底，按当前进展补一条最重要的收尾要求，再用 send_message 注入；不要重述任务书。',
      '仍未完成则按同一间隔再起一个后台计时；收到完成通知时，用 job_kill 取消未触发的计时，确保每个子代理最多一个计时 job。'
    ],
    messageTemplate: '【' + intervalMinutes + ' 分钟收敛检查】请在下一步先用不超过 5 行说明：已完成、剩余、阻塞、收尾动作。'
      + '不要重开调研、扩大范围或复述任务书；若结论已足够，立即按原 schema / 结果路径交付。'
  }
}

/**
 * 渲染结果收尾：附 effort → 算 sha12 → 落盘（任务书 + 外部通道文件）→ 生成短派发消息。
 * 两处落盘失败都硬失败：回包不内联全文，静默降级等于让 Lead 拿不到可派发的输入。
 */
async function finalizeRenderOutcome({ value, config, context, probe }) {
  const hinted = finalizeStageValue(attachDispatchHints(value, config))
  if (!isPlainObject(hinted) || typeof hinted.prompt !== 'string'
    || !RENDER_MODES.includes(hinted.mode)) return hinted
  // design / review 渲染是两条通道共用的：外部通道要一份正文等于 prompt 的独立文件。
  const staged = (hinted.mode === 'design-render' || hinted.mode === 'review-render')
    ? { ...hinted, promptPath: await writeExternalPrompt(context, hinted) }
    : hinted
  const needsPayload = hinted.mode === 'render-implement' || hinted.mode === 'render-fix'
  const taskBookPath = taskBookPathOf(context, staged)
  const convergenceReminder = convergenceReminderOf(staged, config)
  const finalized = {
    ...staged,
    promptPreview: staged.prompt.slice(0, PROMPT_PREVIEW_CHARS),
    dispatchHint: dispatchHintOf(staged, config, probe),
    ...convergenceReminder === null ? {} : { convergenceReminder },
    ...needsPayload ? { implPayloadPath: implPayloadPathOf(context, staged) } : {}
  }
  await writeTaskBook(context, finalized)
  // 外部通道走 external_agent_run：只交路径，不给会被误用的 subagent 派发消息。
  return finalized.external === true
    ? { ...finalized, taskBookPath }
    : { ...finalized, taskBookPath, dispatchMessage: dispatchMessageOf(finalized, taskBookPath) }
}

/** Follow-up contract appended after the raw prompt: the tasker must echo sha12. */
function outputContractOf(value) {
  if (value.mode === 'design-render') {
    return '不要把这个指纹写进输出；最终只输出一个 JSON 对象（字段见上文的输出格式硬要求），不要 markdown 围栏、不要解释文字。'
  }
  if (value.mode === 'review-render') {
    return value.external === true
      ? '不要把这个指纹写进输出；最终只输出符合 schema 的 JSON（不要 markdown 围栏、不要解释）。'
      : '最终只输出符合 schema 的 JSON（不要 markdown 围栏、不要解释），并回显上面的 sha12；'
        + '写盘成功时只回 `{"reviewPath":"<结果文件绝对路径>"}`。'
  }
  return '交付时把结果写成 JSON 文件：' + value.implPayloadPath
    + '（字段 sliceId / patchPath / patchLineCount / docPath / filesChanged / verifyCommand / verifyResult'
    + ' / reverted / changedSymbols / contractChanged / scopeNote / fixDeltaPath）'
    + '；最后一次输出只给 {"implPath":"<上面的 JSON 路径>","sha12":"<上面的指纹>"}，不要复述 payload 内容。'
}

/**
 * 渲染结果的模型可见文本：只给落盘路径、短派发消息、指纹与开头预览。
 * 任务书全文留在文件里——Lead 复制一遍就等于把十几 KB 灌进自己的上下文。
 * 外部通道在这里只给 external_agent_run 要的 promptPath，不给会诱导用 subagent 的派发消息。
 */
function renderStagePromptText(value) {
  const lines = []
  if (value.external === true) {
    lines.push(
      `任务书已落盘：${value.taskBookPath}`,
      `外部通道（external_agent_run）读这个文件：${value.promptPath}`,
      `该文件正文就是被指纹的任务书正文，promptSha12: ${value.sha12}；派发提示见下面的「派发参数」，用 subagent 派发是错的`,
      `任务书体积：${value.prompt.length} 字符（全文只在文件里，本回包不内联）`
    )
  } else {
    lines.push(
      `任务书已落盘：${value.taskBookPath}`,
      '派发时只把下面这条消息原样交给 subagent.prompt 或 send_message.message，不要读、也不要复制任务书全文：',
      '',
      value.dispatchMessage,
      '',
      `任务书体积：${value.prompt.length} 字符（全文只在上面那个文件里，本回包不内联）`
    )
  }
  const reminder = value.convergenceReminder
  if (isPlainObject(reminder)) {
    lines.push(
      '',
      `非 External 收敛提醒（${reminder.intervalMinutes} 分钟）：`,
      reminder.startInstruction,
      `计时调用：${reminder.timer.tool} ${JSON.stringify(reminder.timer.args)}`,
      ...reminder.onFire.map((instruction, index) => `${index + 1}. ${instruction}`),
      '收敛消息模板（Lead 按当前进展补充后发送）：',
      reminder.messageTemplate
    )
  }
  if (typeof value.promptPreview === 'string' && value.promptPreview !== '') {
    lines.push('', '任务书开头预览（仅供辨认，不要据此执行）：', value.promptPreview)
  }
  if (typeof value.implPayloadPath === 'string') {
    lines.push('', `tasker 交付落盘：${value.implPayloadPath}；回收时用 implPath 传这个路径，不要搬 JSON 正文。`)
  }
  const hint = value.dispatchHint
  if (isPlainObject(hint)) {
    lines.push(
      '',
      `派发参数（${hint.role}）：provider=${hint.provider ?? '（未配置）'} `
      + `model=${hint.model ?? '（未配置）'} reasoning_effort=${hint.reasoningEffort ?? '（默认）'}`,
      `派发结论：${hint.rule}`
    )
  }
  return lines.join('\n')
}

/** Pretty-print a result value, capping the returned text size. */
export function renderValue(value) {
  const json = JSON.stringify(value, null, 2) ?? 'null'
  if (json.length <= MAX_RESULT_CHARS) return json
  // Never cut a surrogate pair in half: step back off a lone high surrogate.
  const last = json.charCodeAt(MAX_RESULT_CHARS - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_RESULT_CHARS - 1 : MAX_RESULT_CHARS
  return json.slice(0, end)
    + `\n… [truncated: ${json.length - end} more characters]`
}

/** Compact human summary; optional lines appear only when their value exists. */
export function summarizeResult({ value, scriptId, agentsStarted }) {
  const result = value ?? {}
  const facts = []
  if (result.mode != null) facts.push(`mode=${result.mode}`)
  if (result.sliceId != null) facts.push(`sliceId=${result.sliceId}`)
  facts.push(`${agentsStarted ?? 0} 个 agent`)
  if (scriptId != null) facts.push(`script=${scriptId}`)
  const lines = [`slice-pipeline 完成（${facts.join('，')}）`]
  if (result.patchPath != null) lines.push(`- patch: ${result.patchPath}`)
  if (result.docPath != null) lines.push(`- 薄文档: ${result.docPath}`)
  if (result.codeReviewVerdict != null) {
    const details = []
    if (result.redCount != null) details.push(`${result.redCount} 🔴`)
    if (result.fixRounds != null) details.push(`已修复 ${result.fixRounds} 轮`)
    lines.push(`- codeReview: ${result.codeReviewVerdict}${details.length ? `（${details.join('，')}）` : ''}`)
  }
  if (result.nextAction != null) lines.push(`- nextAction: ${result.nextAction}`)
  return lines.join('\n')
}

/**
 * Map a workflow stop reason to the job service's settlement shape.
 * @param {{ stopReason: string, agentsStarted?: number, value?: unknown, error?: string, scriptId?: string }} result
 */
export function jobOutcome(result) {
  if (result?.stopReason === 'completed') {
    const value = result.value ?? {}
    const agentsStarted = result.agentsStarted ?? 0
    const summary = summarizeResult({ value, scriptId: result.scriptId, agentsStarted })
    const body = isPlainObject(value) && typeof value.prompt === 'string' && RENDER_MODES.includes(value.mode)
      ? renderStagePromptText(value)
      : `Return value:\n${renderValue(value)}`
    return {
      status: 'completed',
      detail: `${agentsStarted} agents`,
      result: `${summary}\n\n${body}`
    }
  }
  if (result?.stopReason === 'cancelled') return { status: 'killed' }
  return { status: 'failed', detail: result?.error ?? 'unknown error' }
}

const META = {
  name: 'slice-pipeline',
  description: '单 Slice 开发流水线：批处理 plan-only / slice，或逐阶段 design / brief / review / render-*'
}

const OUTPUT_SCHEMA = { oneOf: [
  { type: 'object', additionalProperties: false,
    properties: { kind: { type: 'string', required: true, const: 'background' },
                  jobId: { type: 'string', required: true },
                  runId: { type: 'string' } } },
  { type: 'object', additionalProperties: false,
    properties: { kind: { type: 'string', required: true, const: 'foreground' },
                  runId: { type: 'string', required: true },
                  agentsStarted: { type: 'integer', required: true },
                  result: { type: 'json', required: true },
                  scriptId: { type: 'string' } } },
  { type: 'object', additionalProperties: false,
    properties: { kind: { type: 'string', required: true, const: 'dry-run' },
                  scriptId: { type: 'string', required: true },
                  args: { type: 'json', required: true } } }
] }

const PARAMETERS = {
  mode: { type: 'string', required: true, enum: MODES,
          description: '运行模式：plan-only / slice 批处理；design / review 逐阶段派发；'
            + 'render-implement / render-fix 只渲染任务书、不派发（brief 由 designer 同轮产出并已写入 plan.json，无 agent 模式）' },
  requirement: { type: 'string', description: 'plan-only / design 必填：需求描述' },
  discussionDigest: { type: 'string', description: 'design 必填：用户已确认的讨论结论（Lead 写）；'
            + 'plan-only 可选透传。slice 阶段的讨论不放这里——写进 plan.json 的 slices[i].discussion，由每片讨论门禁校验' },
  maxSlices: { type: 'integer', description: 'plan-only 可选：最大切片数' },
  sliceId: { type: 'string', description: 'slice / brief / review / render-* 必填：切片编号，如 S1' },
  plan: { type: 'object', additionalProperties: true,
          description: 'slice 必填：plan-only 返回的 plan 对象（含每片 research/brief 与 notYetSpecified/outOfScope）' },
  planFile: { type: 'string', description: '可选：plan JSON 路径；省略时宿主用 <outDir>/plan.json（design 回收时已写好）。'
            + 'brief 从 slices[i].brief 读取，briefFile 仅兼容' },
  briefFile: { type: 'string', description: '可选（兼容）：独立 brief JSON 绝对路径。brief 优先取 plan.json 的 '
            + 'slices[i].brief；两者同时存在且不一致会报错' },
  repoRoot: { type: 'string', description: '可选：仓库根目录' },
  workspace: { type: 'string', description: '可选：工作区副本路径' },
  outDir: { type: 'string', description: '可选：输出目录' },
  taskName: { type: 'string', description: '可选：任务名' },
  runContext: { type: 'json',
                description: 'design / brief / render-* 返回的 {repoRoot,workspace,outDir,taskName}；后续调用原样回传' },
  designDocPath: { type: 'string', description: '可选：设计上位基准（mode=brief 兜底与归档的 briefReview 使用）' },
  maxFixRounds: { type: 'integer', description: '可选：覆盖注入的最大修复轮次' },
  stages: { type: 'object', additionalProperties: true,
            description: '可选：覆盖阶段序列，如 { plan: [...], slice: [...] }' },
  round: { type: 'integer', description: 'review / render-fix 必填：>=1 的轮次（review 的 round=1 是首轮全量审查）' },
  impl: { type: 'json', description: 'review / render-fix 必填之一：上一轮实现者返回的 JSON（IMPL_SCHEMA）；与 implPath 二选一' },
  implPath: { type: 'string', description: 'review / render-fix 必填之一：tasker 写出的 payload JSON 路径（位于 outDir 下）；与 impl 二选一' },
  findings: { type: 'json', description: 'render-fix 必填之一：review 返回的 codeReview（或 findings 数组）；与 findingsPath 二选一' },
  findingsPath: { type: 'string', description: 'render-fix 必填之一：上一轮 review 落盘文件路径（位于 outDir 下）；与 findings 二选一' },
  discussion: { type: 'json', description: 'render-implement / render-fix / review 可选：本片讨论结论对象，宿主合并进 plan.json 的 slices[i].discussion' },
  patchPath: { type: 'string', description: 'review 必填：待审 patch 路径，必须位于 outDir 之下' },
  docPath: { type: 'string', description: 'review 必填：待审薄文档路径，必须位于 outDir 之下' },
  userFeedback: { type: 'string', description: 'review / render-fix 必填：用户修改意见；review 的 round=1 允许空串' },
  preflight: { type: 'json', description: 'review 必填：Lead 机械预检结果（git apply --check / --reverse / diff --check）' },
  reviewScope: { type: 'string', enum: REVIEW_SCOPES,
                 description: 'review 可选：auto=宿主按材料判定（默认）；full=强制全量；incremental=强制增量（缺料报错）' },
  renderReview: { type: 'boolean', description: 'review 可选：只渲染任务书并落盘（回 taskBookPath/dispatchMessage），不派发 reviewer' },
  codeReview: { type: 'json', description: 'review 可选：消费 reviewer 返回的 JSON（可含 reviewPath）' },
  renderDesign: { type: 'boolean', description: 'design 可选：只渲染 designer 任务书并落盘（Lead 派 subagent 与外部 agent 共用），不派发 agent' },
  codeDesign: { type: 'json', description: 'design 可选：回收 designer 结果（{resultPath} 或完整 plan JSON）；此时不要求 requirement/discussionDigest' },
  dryRun: { type: 'boolean', description: '可选：只返回组装好的 args 与脚本指纹，不启动' },
  run_in_background: { type: 'boolean', description: '可选：后台任务，立即返回 jobId' }
}

function renderResult(args, value) {
  if (value?.kind === 'dry-run') {
    return [{
      type: 'text',
      text: `slice_pipeline_run dry-run：script=${value.scriptId}；args 已组装，未启动。\n`
        + renderValue(value.args)
    }]
  }
  if (value?.kind === 'foreground') {
    const result = value.result
    const summary = summarizeResult({
      value: result, scriptId: value.scriptId, agentsStarted: value.agentsStarted
    })
    // render-* returns the task book as a raw text block, never JSON-escaped.
    if (isPlainObject(result) && typeof result.prompt === 'string' && RENDER_MODES.includes(result.mode)) {
      return [{ type: 'text', text: `${summary}\n\n${renderStagePromptText(result)}` }]
    }
    return [{ type: 'text', text: `${summary}\n\nReturn value:\n${renderValue(result)}` }]
  }
  if (value?.kind === 'background') {
    return [{
      type: 'text',
      text: `slice-pipeline 已在后台启动，job ${value.jobId}。`
        + '返回值随完成通知到达；用 job_output 查看、job_kill 停止。'
    }]
  }
  return [{ type: 'text', text: renderValue(value) }]
}

/**
 * Build the slice_pipeline_run tool. `engine`, `jobs` are injected by the host
 * at registration; `readScript` / `resolve` default to disk reads and module scan.
 */
export function createPipelineTool({
  pluginRoot, getConfig, readScript, engine, jobs, resolve, logger = console, probeSubagent
}) {
  const readScriptImpl = readScript
    ?? (async () => readFile(join(pluginRoot, 'skills/slice-pipeline/slice-pipeline.js'), 'utf8'))
  const resolveImpl = resolve
    ?? (async () => resolveModules(getConfig(), { pluginRoot }))
  const running = new Map()
  const getJobs = () => (typeof jobs === 'function' ? jobs() : jobs)

  function assertIdle(agentId) {
    if (running.has(agentId)) {
      const held = running.get(agentId)
      throw new Error(`slice_pipeline_run 已在运行（${held.jobId ?? held.runId}），等它结束后再试`)
    }
  }

  async function execute(params = {}, exec = {}) {
    const parent = exec?.agent
    if (parent == null) {
      throw new Error('slice_pipeline_run 需要调用方 agent（exec.agent 为空）')
    }
    assertIdle(parent.id)
    const checked = validateRunParams(params)
    if (!checked.ok) throw new Error(`slice_pipeline_run 参数错误：${checked.error}`)
    const stageMode = STAGE_MODES.includes(params.mode)
    // 派发前先问注册表：本会话的 subagent 到底暴露没暴露 provider/model/reasoning_effort。
    // 探不到（注册表或定义不可读）时返回 null，派发提示按「先试成组」的降级路径写。
    let subagentProbe = null
    if (stageMode && typeof probeSubagent === 'function') {
      try {
        const probed = probeSubagent(parent)
        if (isPlainObject(probed)) subagentProbe = probed
      } catch {
        subagentProbe = null
      }
    }
    const script = await readScriptImpl()
    const scriptId = scriptIdOf(script)
    const config = getConfig()
    const built = buildRunArgs({ params, config, states: await resolveImpl(), pluginRoot })
    if (!built.ok) throw new Error(`slice_pipeline_run 参数错误：${built.error}`)
    // design / plan-only 的 prompt 要带上跨任务知识库路径，让 designer 先读、别重复讨论出界项。
    // Batch modes skip the context branch of validateRunParams; resolve once here and keep it for the knowledge-base write-back.
    let outOfScopeContext = checked.context ?? null
    if (params.mode === 'design' || params.mode === 'plan-only') {
      // stage 模式的 context 是扁平的；批处理走 resolveRunContext，返回 { ok, context }。
      const resolved = checked.context != null
        ? { ok: true, context: checked.context }
        : resolveRunContext(params)
      if (resolved.ok === true && typeof resolved.context?.outDir === 'string') {
        built.args.outOfScopePath = outOfScopePathOf(resolved.context)
        outOfScopeContext = resolved.context
      }
    }
    const externalDesigner = config.externalAgents?.designer?.enabled === true
    const externalReviewer = config.externalAgents?.reviewer?.enabled === true
    if ((params.mode === 'plan-only' || params.mode === 'slice') && (externalDesigner || externalReviewer)) {
      throw new Error('外部 agent 只支持逐阶段 design/review；批处理 plan-only/slice 请先关闭 externalAgents 或改用逐阶段流程')
    }
    const subagentDefault = config.agentDispatchMode !== 'workflow'
    if (subagentDefault && params.dryRun !== true && BATCH_MODES.includes(params.mode)) {
      throw new Error('slice_pipeline_run 参数错误：agentDispatchMode=subagent 不允许 Workflow 批处理 ' + params.mode
        + '；请改用逐阶段 renderDesign/render-implement/renderReview + subagent，或显式将插件配置 agentDispatchMode 改为 workflow')
    }
    if (params.mode === 'design' && externalDesigner
      && params.renderDesign !== true && params.codeDesign == null) {
      throw new Error('designer 已启用外部 agent：请用 renderDesign 生成任务书，再用 external_agent_run + codeDesign 消费结果')
    }
    if (subagentDefault && params.dryRun !== true && params.mode === 'design' && !externalDesigner
      && params.renderDesign !== true && params.codeDesign == null) {
      throw new Error('slice_pipeline_run 参数错误：agentDispatchMode=subagent 不允许直接由 Workflow 执行 Designer；'
        + '请用 renderDesign:true 生成任务书并由 Lead 调 subagent，回收时传 codeDesign；如确需 Workflow，请修改 agentDispatchMode')
    }
    if (subagentDefault && params.dryRun !== true && params.mode === 'review' && !externalReviewer
      && params.renderReview !== true && params.codeReview == null) {
      throw new Error('slice_pipeline_run 参数错误：agentDispatchMode=subagent 不允许直接由 Workflow 执行 Reviewer；'
        + '请用 renderReview:true 生成任务书并由 Lead 调 subagent，回收时传 codeReview；如确需 Workflow，请修改 agentDispatchMode')
    }
    // planFile / briefFile are read here: the workflow script VM has no fs.
    if (stageMode) {
      const files = await readStageFiles(params, checked.context)
      // 本片讨论：Lead 只交结论对象，宿主合进 plan.json 并回写（Lead 不碰 plan 内容）。
      if (params.discussion != null && params.dryRun !== true) {
        try {
          await mergeSliceDiscussion({ context: checked.context, params, files })
        } catch (error) {
          throw new Error('slice_pipeline_run 参数错误：' + (error?.message ?? String(error)))
        }
      }
      if (params.mode === 'design' && params.dryRun !== true
        && isPlainObject(params.codeDesign) && typeof params.codeDesign.resultPath === 'string') {
        try {
          built.args.codeDesign = await readExternalResult(params.codeDesign.resultPath, checked.context)
        } catch (error) {
          throw new Error('slice_pipeline_run 参数错误：' + (error?.message ?? String(error)))
        }
      }
      if (params.mode === 'review' && params.dryRun !== true
        && isPlainObject(params.codeReview) && typeof params.codeReview.resultPath === 'string') {
        try {
          built.args.codeReview = await readExternalResult(params.codeReview.resultPath, checked.context, 'codeReview')
        } catch (error) {
          throw new Error('slice_pipeline_run 参数错误：' + (error?.message ?? String(error)))
        }
      }
      // 0.11.0：Lead 侧 reviewer 只回 {reviewPath}；宿主读文件后再交给 workflow。
      if (params.mode === 'review' && params.dryRun !== true
        && isPlainObject(params.codeReview) && typeof params.codeReview.reviewPath === 'string') {
        try {
          built.args.codeReview = await readReviewPayload(params.codeReview.reviewPath, checked.context)
        } catch (error) {
          throw new Error('slice_pipeline_run 参数错误：' + (error?.message ?? String(error)))
        }
      }
      applyStageArgs(built.args, {
        context: checked.context,
        files,
        briefPath: params.briefFile ?? null
      })
      // 0.9.0：实现前必须证明 plan/brief 真的来自 design，避免跳过设计手写 brief。
      if (params.mode === 'render-implement' && params.dryRun !== true) {
        await enforceDesignProvenance({ params, context: checked.context, files, config, logger })
      }
      // dryRun 只回 args 与脚本指纹，不落盘任何文件。
      if (params.mode === 'review' && params.dryRun !== true) {
        let scopeInfo
        try {
          scopeInfo = await resolveReviewScope({
            params, context: checked.context, impl: files.impl ?? params.impl
          })
        } catch (error) {
          throw new Error('slice_pipeline_run 参数错误：' + (error?.message ?? String(error)))
        }
        built.args.reviewScope = scopeInfo.scope
        if (scopeInfo.reason) built.args.upgradeReason = scopeInfo.reason
        if (scopeInfo.previousReview) built.args.previousReview = scopeInfo.previousReview
        if (scopeInfo.delta) built.args.deltaPath = scopeInfo.delta.path
        if (scopeInfo.scopeWarning) built.args.scopeWarning = scopeInfo.scopeWarning
        // 盲审保证：没有独立 briefFile 时，把 plan.json 的 brief 架构层写成文件，
        // 只把路径交给对齐阶段；否则 alignmentSection 会内联 brief，round=1 就不盲了。
        if (built.args.briefPath == null) {
          const archPath = await ensureBriefArchFile({ context: checked.context, params, files })
          if (archPath !== null) built.args.briefPath = archPath
        }
        // 0.11.0：renderReview 也生成审查包（reviewer 只读包，不逐个 read patch/薄文档）；
        // codeReview 只消费子智能体结果，不需要包。
        if (params.codeReview == null) {
          const pkg = await buildReviewPackage({ params, context: checked.context, files, scopeInfo })
          if (pkg.ok) {
            built.args.reviewPackage = pkg.meta
          } else {
            built.args.reviewPackage = { skipped: true, reason: pkg.reason }
            logger.warn('slice-pipeline: 审查包未生成（' + pkg.reason + '），本次 review 回退为按路径读取')
          }
        }
        if (params.reviewScope === 'incremental' && scopeInfo.scope !== 'incremental') {
          throw new Error('slice_pipeline_run 参数错误：reviewScope=incremental 条件不满足：' + scopeInfo.reason)
        }
      }
    }
    if (params.dryRun === true) return { kind: 'dry-run', scriptId, args: built.args }
    // Re-check after the async setup, then claim the slot before any engine call.
    assertIdle(parent.id)
    // Ownership-checked release: only free the slot if this run still holds it.
    let claim
    const releaseIfOwner = () => {
      if (claim !== undefined && running.get(parent.id) === claim) running.delete(parent.id)
    }
    if (params.run_in_background === true) {
      const availableJobs = getJobs()
      if (availableJobs === undefined) {
        throw new Error('background jobs unavailable: 需要 @deepseek-ai/dsh-jobs 与 @deepseek-ai/dsh-tool-jobs')
      }
      let runId
      // The job's starter runs synchronously inside jobs.start. Cache the single
      // run + handle so repeated run() invocations share one engine run and one
      // dispose, and never start a second run.
      let handle
      const jobId = availableJobs.start({
        kind: 'workflow',
        label: 'slice-pipeline',
        owner: parent.id,
        run: () => {
          if (handle !== undefined) return handle
          // No exec.signal: the run belongs to the job and is cancelled through it.
          const run = engine.start({ script, meta: META, args: built.args, parent })
          runId = run.id
          // jobId is not yet assigned (jobs.start returns synchronously after run()).
          claim = { runId: run.id, startedAt: Date.now() }
          running.set(parent.id, claim)
          const finish = async (result) => {
            let value = result?.value
            try {
              if (result?.stopReason === 'completed' && value && value.mode === 'review') {
                const saved = await persistReviewResult({ context: checked.context, params, value })
                if (saved === null) logger.warn('slice-pipeline: 本轮 review 结果未能落盘，下一轮将回退全量复审')
              }
              if (result?.stopReason === 'completed' && value && value.mode === 'design') {
                const artifact = await writeDesignArtifact({ context: checked.context, value })
                if (artifact) {
                  if (artifact.designPath === null) {
                    logger.warn('slice-pipeline: design 结果未能落盘（' + designJsonPath(checked.context) + '），render-implement 会被 design 溯源校验拦住')
                  }
                  value = slimDesignResult(value, artifact)
                  value = { ...value, ...await mergeOutOfScope({ context: checked.context, value: result.value }) }
                }
              }
              // The plan-only prompt makes the same promise: the host writes outOfScope into the knowledge base.
              if (result?.stopReason === 'completed' && value && value.mode === 'plan-only'
                && isPlainObject(value.plan) && outOfScopeContext !== null) {
                value = { ...value, ...await mergeOutOfScope({ context: outOfScopeContext, value: value.plan }) }
              }
            } catch (error) {
              logger.warn('slice-pipeline: 结果落盘失败', error)
            }
            try { await run.dispose() } catch (error) { logger.warn('slice-pipeline: dispose failed', error) }
            finally { releaseIfOwner() }
            if (stageMode) {
              try {
                return jobOutcome({
                  ...result,
                  value: await finalizeRenderOutcome({
                    value, config, context: checked.context, probe: subagentProbe
                  }),
                  scriptId
                })
              } catch (error) {
                return { status: 'failed', detail: String(error?.message ?? error) }
              }
            }
            // Fields computed during ingest (designRef / outOfScopePath / outOfScopeCount) must reach the job
            // payload; otherwise a background batch drops the paths and the Lead has to guess them.
            return jobOutcome({ ...result, value, scriptId })
          }
          handle = {
            cancel: (reason) => {
              run.cancel(reason ?? 'background slice-pipeline job killed')
              releaseIfOwner()
            },
            // done owns disposal; the then-callback fires once, so dispose is single.
            done: run.result.then(finish, (error) => finish({ stopReason: 'error', error: String(error) }))
          }
          return handle
        }
      })
      if (claim !== undefined) claim.jobId = jobId
      return { kind: 'background', jobId, ...(runId !== undefined ? { runId } : {}) }
    }
    const run = engine.start({ script, meta: META, args: built.args, parent, signal: exec.signal })
    claim = { runId: run.id, startedAt: Date.now() }
    running.set(parent.id, claim)
    try {
      const result = await run.result
      if (result?.stopReason === 'completed') {
        let value = result.value
        if (value && value.mode === 'review') {
          const saved = await persistReviewResult({ context: checked.context, params, value })
          if (saved === null) logger.warn('slice-pipeline: 本轮 review 结果未能落盘，下一轮将回退全量复审')
        }
        if (value && value.mode === 'design') {
          const artifact = await writeDesignArtifact({ context: checked.context, value })
          if (artifact) {
            if (artifact.designPath === null) {
              logger.warn('slice-pipeline: design 结果未能落盘（' + designJsonPath(checked.context) + '），render-implement 会被 design 溯源校验拦住')
            }
            value = slimDesignResult(value, artifact)
            value = { ...value, ...await mergeOutOfScope({ context: checked.context, value: result.value }) }
          }
        }
        // The plan-only prompt makes the same promise: the host writes outOfScope into the knowledge base.
        if (value && value.mode === 'plan-only' && isPlainObject(value.plan) && outOfScopeContext !== null) {
          value = { ...value, ...await mergeOutOfScope({ context: outOfScopeContext, value: value.plan }) }
        }
        return { kind: 'foreground', runId: run.id,
                 agentsStarted: result.agentsStarted ?? 0,
                 result: stageMode
                   ? await finalizeRenderOutcome({
                     value, config, context: checked.context, probe: subagentProbe
                   })
                   : value,
                 scriptId }
      }
      const reason = result?.error ?? `stopReason=${result?.stopReason ?? 'unknown'}`
      throw new Error(`slice_pipeline_run 运行失败（script=${scriptId}，`
        + `agentsStarted=${result?.agentsStarted ?? 0}）：${reason}`)
    } finally {
      try {
        await run.dispose()
      } finally {
        releaseIfOwner()
      }
    }
  }

  return {
    running,
    definition: {
      name: TOOL_NAME,
      description: '运行 slice-pipeline 流水线（脚本由宿主从磁盘读取，配置由宿主注入）',
      parameters: PARAMETERS,
      output: { schema: OUTPUT_SCHEMA, render: renderResult },
      execute
    }
  }
}

/** Register slice_pipeline_run with the host tool registry when a workflow engine exists. */
/**
 * 探测本会话可见的 `subagent` 是否暴露 provider / model / reasoning_effort 三个覆写参数。
 * 该工具按 agent 作用域注册，必须带调用方 agent 查；注册表或定义读不到时返回 null（未知），不猜。
 * 只有识别出参数表形状才下 true/false 结论：认不出的包装（allOf / $ref / oneOf）同样返回 null，
 * 让派发走「先试成组、报 disabled 再整组省略」的降级路径，而不是静默丢掉该角色的 provider/model。
 * @param tools - `ctx.tools` registry (may be undefined when the seam is absent)
 * @param agent - calling agent, used as the viewing scope
 * @returns `{ exposed: boolean }`, or `null` when it cannot be determined
 */
export function probeSubagentOverrides(tools, agent) {
  const names = ['provider', 'model', 'reasoning_effort']
  try {
    if (tools === undefined || tools === null || typeof tools.get !== 'function') return null
    const definition = tools.get('subagent', agent)
    if (definition === undefined || definition === null) return null
    const params = definition.parameters
    if (params === undefined || params === null || typeof params !== 'object') return null
    // 确定的 JSON Schema 形状：properties 或 input_schema.properties。
    const schemaProps = isPlainObject(params.properties)
      ? params.properties
      : (isPlainObject(params.input_schema?.properties) ? params.input_schema.properties : null)
    if (schemaProps !== null) return { exposed: names.every((key) => Object.hasOwn(schemaProps, key)) }
    // 扁平作者方言：至少认出一个 subagent 已知参数名，才说明这张表确实是可读的参数表。
    const known = ['prompt', 'name', 'description', 'cwd', 'reasoningEffort', ...names]
    if (!known.some((key) => Object.hasOwn(params, key))) return null
    return { exposed: names.every((key) => Object.hasOwn(params, key)) }
  } catch {
    return null
  }
}

export function registerPipelineTool(ctx, { pluginRoot, getConfig }) {
  try {
    const engine = ctx.get('workflowEngine')
    if (engine === undefined) {
      toolStatus = { ok: false, reason: 'workflowEngine unavailable' }
      return () => {}
    }
    const probeSubagent = (agent) => probeSubagentOverrides(ctx.get('tools'), agent)
    const { definition } = createPipelineTool({
      pluginRoot,
      getConfig,
      engine,
      jobs: () => ctx.get('jobs'),
      logger: ctx.logger,
      probeSubagent
    })
    const dispose = ctx.tools.register(toCanonicalDefinition(definition))
    toolStatus = { ok: true, reason: 'registered' }
    return dispose
  } catch (error) {
    toolStatus = { ok: false, reason: String(error && error.message || error) }
    return () => {}
  }
}
