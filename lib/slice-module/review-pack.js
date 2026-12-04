/**
 * The review package: everything a Reviewer needs in one Markdown file. It holds what the part has
 * to deliver, the focus files, the questions to answer one by one, the machine-check evidence, the
 * changed files, the patch with whole-function context, the callers of the changed functions and
 * the review rules. Tasker self-reports and report drafts are deliberately left out.
 */

import { existsSync } from 'node:fs'
import { parsePatchStats, stripCr } from '../review-package.js'
import { readVerifiedPatch } from './check-record.js'
import { codeStandardPathOf, confirmedDecisionLines } from './taskbook.js'
import { checksForFiles, focusForPath } from './focus.js'
import { splitPatchSections } from './patch-order.js'
import { symbolsFromPatch } from './codegraph.js'

/** Above this many characters the patch section only names the patch file. */
const MAX_PATCH_CHARS = 900000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The standards a Reviewer judges by, as the two "read this first" lines of the rule section. The
 * review standard is a setting, so the file is named even when nobody can open it, and an unset setting
 * leaves the line out instead of printing two empty backticks. The code standard ships with the plugin,
 * so it is dropped only when the caller cannot name the plugin directory at all.
 * @param options - `{ standardPath, standardExists, pluginRoot }`
 * @returns Markdown lines, possibly none
 */
function standardRuleLines({ standardPath, standardExists, pluginRoot } = {}) {
  const lines = []
  const reviewPath = String(standardPath ?? '')
  if (reviewPath !== '') {
    const missing = standardExists === false ? '（缺失，请报告这个路径）' : ''
    lines.push(`- 审查标准（用户设定）：\`${reviewPath}\`${missing}，请先读。`)
  }
  const codePath = codeStandardPathOf(pluginRoot)
  if (codePath !== '') {
    const missing = existsSync(codePath) ? '' : '（缺失，请报告这个路径）'
    lines.push(`- 代码编写标准：\`${codePath}\`${missing}，请先读；判架构、性能和交付纪律时以它为准。`)
  }
  return lines
}

/** One table cell: a single line with pipes escaped so the table stays a table. */
function cell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '\\|')
  return text === '' ? ' ' : text
}

/** A table row list with a header and a placeholder row when empty. */
function table(header, rows, emptyText) {
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => ':---').join(' | ')} |`
  ]
  if (rows.length === 0) {
    lines.push(`| ${emptyText} |${'  |'.repeat(header.length - 1)}`)
  } else {
    lines.push(...rows)
  }
  return lines
}

/**
 * The patch text of one check, as every reader of that evidence has to see it.
 *
 * This is a thin front for the shared reader in `check-record.js`: the bytes are only accepted when
 * they match the digest the **module** published for this check, so a record and a patch that were
 * restored together from somewhere else cannot pass as this check's change.
 * @param view - the `checkViewOf` result of the check
 * @param options - `{ sliceId, status, checkFilePath }`; `checkFilePath` is the record the view was read
 *   from, so a message about a missing patch can name the real record instead of an empty path
 * @returns `{ patchText, decoded, patchStats, reason }`; `reason` is a Chinese sentence when it cannot
 *   be used, and null when the text is the one the check recorded
 */
export async function readCheckPatch(view, { sliceId, status, checkFilePath } = {}) {
  try {
    const patch = await readVerifiedPatch({ sliceId, status, view, checkFilePath })
    return { patchText: patch.latin1, decoded: patch.decoded, patchStats: patch.patchStats, reason: null }
  } catch (error) {
    return { patchText: '', decoded: '', patchStats: null, reason: String(error?.message ?? error) }
  }
}

/**
 * The questions the Reviewer has to answer one by one: the design risks first, then the focus
 * checks that touch at least one changed file.
 * @param options - `{ slice, files, focus }`
 * @returns `Array<{ text }>` in package order
 */
export function buildQuestions({ slice, files, focus } = {}) {
  const risks = (Array.isArray(slice?.design?.risks) ? slice.design.risks : [])
    .map((item) => String(item ?? '').trim())
    .filter((item) => item !== '')
  const checks = checksForFiles(focus, files).map((check) => check.question)
  return [...risks, ...checks].map((text) => ({ text }))
}

/** Human-readable duration, e.g. `9.1 秒`. */
function durationText(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return ' '
  return `${(durationMs / 1000).toFixed(1)} 秒`
}

/** Evidence rows of one check: command, exit code, duration and log path. */
function verificationRows(verifications) {
  return (Array.isArray(verifications) ? verifications : []).map((record) => {
    const kind = record?.kind === 'build' ? '编译' : '测试'
    const exit = record?.timedOut === true ? '超时' : String(record?.exitCode ?? ' ')
    return `| ${cell(kind)} | ${cell(record?.name)} | ${cell(record?.command)} | ${cell(exit)} | ${cell(durationText(record?.durationMs))} | ${cell(record?.logPath)} |`
  })
}

/** Changed-file rows by added and removed lines. */
function fileRows(patchStats) {
  const files = Array.isArray(patchStats?.files) ? patchStats.files : []
  return files.map((file) => `| ${cell(file?.path)} | ${cell(file?.added)} | ${cell(file?.removed)} |`)
}

/** Rows for the previous round table. */
function previousRows(issues) {
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    const replies = Array.isArray(issue?.replies) ? issue.replies : []
    const last = replies.length > 0 ? replies[replies.length - 1] : null
    const answer = last === null
      ? '（没有答复）'
      : `${String(last.result ?? '')}：${String(last.how ?? '')}${last.evidence ? `（${last.evidence}）` : ''}`
    return `| ${cell(issue?.id)} | ${cell(severityText(issue?.severity))} | ${cell(issue?.mustFix === null || issue?.mustFix === undefined ? '不是' : '是')} | ${cell(issue?.file === null || issue?.file === undefined ? '' : `${issue.file}:${issue.line ?? ''}`)} | ${cell(issue?.issue)} | ${cell(answer)} |`
  })
}

/** Chinese severity name used in the package. */
function severityText(severity) {
  if (severity === 'red') return '🔴'
  if (severity === 'yellow') return '🟡'
  if (severity === 'green') return '🟢'
  return '疑问'
}

/** The callers section: one line per symbol, or one reason per symbol that failed. */
function callerLines(callers, skipped) {
  const results = Array.isArray(callers?.results) ? callers.results : []
  const lines = []
  if (results.length === 0) {
    lines.push('调用方清单没有生成。请按共用审查规则里的 codegraph 约定自己查。')
  }
  for (const result of results) {
    if (result.ok !== true) {
      lines.push(`- ${result.symbol}：调用方清单没有生成：${result.reason}。请按共用审查规则里的约定自己查。`)
      continue
    }
    if (result.callers.length === 0) {
      lines.push(`- ${result.symbol}：没有调用方（索引里没有找到引用）。`)
      continue
    }
    const where = result.callers.map((caller) => `${caller.name} \`${caller.file}:${caller.line ?? ''}\``).join('、')
    lines.push(`- ${result.symbol}：${where}`)
  }
  for (const symbol of Array.isArray(skipped) ? skipped : []) {
    lines.push(`- ${symbol}：这次查调用方的时间用完了，没有查。请按共用审查规则里的约定自己查。`)
  }
  return lines
}

/** Decisions that affect this Slice, with the replacement note the task books also use. */
function decisionLines(module, slice) {
  return confirmedDecisionLines(module, slice, [])
}

/**
 * Render the whole review package of one round.
 * @param options - `{ module, slice, partId, round, partText, focus, rules, commonPath, standardPath,
 *   patchText, patchPath, patchStats, checkRecord, callers, previousIssues, reason }`; `standardPath`
 *   is the review standard the user configured, so the package names the same file as the task book
 * @returns `{ text, questions }`
 */
export function renderReviewPackage({
  module, slice, partId, round, partText, focus, rules, commonPath, standardPath, standardExists,
  pluginRoot, checkRecord, patchText, patchPath, patchStats, callers, previousIssues, reason
} = {}) {
  const files = (Array.isArray(patchStats?.files) ? patchStats.files : []).map((file) => String(file?.path ?? ''))
  const questions = buildQuestions({ slice, files, focus })
  const scope = Array.isArray(slice?.scope) ? slice.scope : []
  const others = files
    .map((file) => ({ file, focus: focusForPath(file, rules, focus?.key) }))
    .filter((item) => item.focus !== focus?.key)
  const acceptance = Array.isArray(slice?.acceptance) ? slice.acceptance : []
  const patchSection = String(patchText ?? '').length > MAX_PATCH_CHARS
    ? [`patch 太长（超过 ${MAX_PATCH_CHARS} 字符），完整内容在：\`${String(patchPath ?? checkRecord?.patchPath ?? '')}\`。请按文件分段读。`]
    : ['~~~diff', String(patchText ?? '').trimEnd(), '~~~']
  const lines = [
    `# 审查材料包：${String(partId ?? '')} 第 ${String(round ?? 1)} 轮`,
    '',
    '## 1. 这一段要做什么',
    '',
    `- 标题：${String(slice?.title ?? '')}`,
    `- 交付什么：${String(slice?.delivers ?? '')}`,
    '- 验收：',
    ...(acceptance.length === 0 ? ['  - （没有写）'] : acceptance.map((item) => `  - ${String(item)}`)),
    `- 这一段的说明：${String(partText ?? '') === '' ? '（这一段没有另外的说明）' : String(partText)}`,
    `- 设计稿写的范围：${scope.length === 0 ? '（没有写）' : scope.join('、')}`,
    '- 和这一段有关的决定：',
    ...decisionLines(module, slice),
    '',
    '## 2. 侧重',
    '',
    `- 侧重：${String(focus?.title ?? '')}（键：${String(focus?.key ?? '')}，默认档位：${String(focus?.tier ?? '')}）`,
    `- 侧重文件：\`${String(focus?.path ?? '')}\`，请先读。`,
    `- 共用审查规则：\`${String(commonPath ?? '')}\`，请先读。`,
    ...standardRuleLines({ standardPath, standardExists, pluginRoot }),
    ...(others.length === 0
      ? []
      : ['- 下面这些改动文件按另一个侧重审：', ...others.map((item) => `  - \`${item.file}\` 按 ${item.focus} 侧重审`)]),
    '',
    ...(Number.isInteger(round) && round >= 2
      ? [
        '## 上一轮的问题和 Tasker 的答复',
        '',
        ...table(['编号', '级别', '必须修', '文件:行', '问题', '答复'], previousRows(previousIssues), '上一轮没有问题'),
        '',
        '请对上面每一个编号给出 resolved、unresolved、refute-accepted 或 refute-rejected，并附证据。',
        ''
      ]
      : []),
    '## 3. 要逐个回答的问题',
    '',
    ...(questions.length === 0
      ? ['（没有问题要回答，直接看改动和下面的小节）']
      : questions.map((question, index) => `${index + 1}. ${question.text}`)),
    '',
    '## 4. 机器检查和编译测试',
    '',
    `- 检查结论：${checkRecord?.passed === true ? '通过' : '没有通过'}`,
    ...(Array.isArray(checkRecord?.failures) && checkRecord.failures.length > 0
      ? checkRecord.failures.map((failure) => `- 没通过的原因：${String(failure)}`)
      : []),
    '',
    ...table(['种类', '名字', '命令', '退出码', '耗时', '日志'], verificationRows(checkRecord?.verifications), '（没有编译或测试记录）'),
    '',
    '## 5. 改动文件',
    '',
    ...table(['文件', '增加行', '删除行'], fileRows(patchStats), '（没有改动文件）'),
    '',
    '## 6. patch（每个改动都带整函数上下文）',
    '',
    ...patchSection,
    '',
    '## 7. 改动函数的调用方',
    '',
    '调用方来自 codegraph 索引，索引可能没有同步到最新代码。',
    '',
    ...callerLines(callers, callers?.skipped),
    '',
    '## 8. 审查规则',
    '',
    '- 只读：不改工作区，不跑 git 命令，不派子智能体；检索只为回答上面的问题。',
    '- 🔴 必须写清触发路径：什么输入或操作、走到哪段代码、出什么错。写不出就写成疑问。',
    '- 必须修的三类问题不论级别都要报：硬性要求（代码放置、include 顺序、patch 文件段顺序）、过度修复、编号泄漏。',
    '- 侧重文件里"明确不追求"的内容不报。',
    `- 为什么是这一轮：${String(reason ?? '')}`,
    '',
    '## 9. 结果',
    '',
    '结果文件路径和格式见任务书第 6 节；没问题就给空的 findings 列表，不要凑数。',
    ''
  ]
  return { text: lines.join('\n'), questions }
}

/** Extensions whose change means the interface may have moved. */
const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.inl'])
const SHADER_EXTENSIONS = new Set(['.hlsl', '.cginc', '.compute', '.shader'])
/** Words in a shader change that mean the data layout between CPU and GPU may have moved. */
const SHADER_INTERFACE_WORDS = /\b(?:cbuffer|struct|StructuredBuffer|RWStructuredBuffer|ConstantBuffer)\b/
/** The last call-like name of a line; used to name a removed function definition. */
const FUNCTION_LIKE = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'function', 'catch', 'new', 'typeof', 'await',
  'else', 'case', 'do', 'delete', 'void', 'in', 'of', 'throw', 'with', 'super', 'yield'
])

/** Extension of one path, lower-case, with the dot; empty when there is none. */
function extensionOf(path) {
  const text = String(path ?? '')
  const name = text.slice(text.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/** The changed (added or removed) lines of one patch section. */
function changedLines(section) {
  const added = []
  const removed = []
  let inHunk = false
  for (const rawLine of String(section?.text ?? '').split('\n')) {
    const line = stripCr(rawLine)
    if (line.startsWith('@@')) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added.push(line.slice(1))
    else if (line.startsWith('-')) removed.push(line.slice(1))
  }
  return { added, removed }
}

/** Whether a removed line looks like a function definition, and its name. */
function removedDefinition(line) {
  const text = String(line ?? '').trimEnd()
  if (!text.endsWith('{') && !text.endsWith(')')) return null
  let name = null
  for (const match of text.matchAll(FUNCTION_LIKE)) name = match[1]
  if (name === null || KEYWORDS.has(name)) return null
  return name
}

/**
 * Judge whether a patch changes an interface other code depends on. This is the first version of the
 * rule: extension based, plus removed definitions that come back rewritten in the same file.
 * @param patchText - patch text (a plain diff is enough)
 * @returns `{ changed, reasons, symbols }`; `reasons` are one sentence each
 */
export function detectInterfaceChange(patchText) {
  const { sections } = splitPatchSections(String(patchText ?? ''))
  const reasons = []
  const symbols = []
  for (const section of sections) {
    const path = String(section?.path ?? '')
    const extension = extensionOf(path)
    const { added, removed } = changedLines(section)
    if (added.length === 0 && removed.length === 0) continue
    const all = [...added, ...removed]
    if (HEADER_EXTENSIONS.has(extension)) {
      reasons.push(`头文件 ${path} 有改动`)
      continue
    }
    if (SHADER_EXTENSIONS.has(extension) && all.some((line) => SHADER_INTERFACE_WORDS.test(line))) {
      reasons.push(`shader 文件 ${path} 改了数据布局相关的行`)
      continue
    }
    if (extension === '.cs' && all.some((line) => line.trimStart().startsWith('public '))) {
      reasons.push(`C# 文件 ${path} 改了 public 声明`)
      continue
    }
    if ((extension === '.js' || extension === '.mjs') && removed.some((line) => line.trimStart().startsWith('export '))) {
      reasons.push(`${path} 删掉了导出的东西`)
      continue
    }
    if (added.length > 0) {
      const definitions = removed.map(removedDefinition).filter((name) => name !== null)
      if (definitions.length > 0) {
        for (const name of definitions) if (!symbols.includes(name)) symbols.push(name)
        reasons.push(`${path} 里删掉的函数又被改了回来：${definitions.join('、')}`)
      }
    }
  }
  const fromPatch = symbolsFromPatch(String(patchText ?? ''))
  for (const name of fromPatch) if (!symbols.includes(name)) symbols.push(name)
  return { changed: reasons.length > 0, reasons, symbols }
}

/**
 * Render the increment-only review package of one round.
 * @param options - `{ module, slice, partId, round, focus, incrementText, patchStats, patchPath,
 *   checkRecord, callers, previousIssues, interfaceChange, reason, standardPath }`; `standardPath` is
 *   the review standard the user configured, so this package names the same file as the task book
 * @returns `{ text, questions }`; an increment round asks no checklist questions
 */
export function renderIncrementPackage({
  module, slice, partId, round, focus, incrementText, patchStats, patchPath, checkRecord,
  callers, previousIssues, interfaceChange, reason, standardPath, standardExists, pluginRoot
} = {}) {
  const interfaceText = interfaceChange?.changed === true
    ? [`结论：接口可能变了。命中的规则：${(interfaceChange.reasons ?? []).join('；')}。`,
      `升级判断：${String(reason ?? '')}`]
    : ['结论：没有看出接口变化。', `升级判断：${String(reason ?? '')}`]
  return {
    questions: [],
    text: [
      `# 审查材料包：${String(partId ?? '')} 第 ${String(round ?? 1)} 轮（只审增量）`,
      '',
      '## 1. 上一轮的问题和 Tasker 的答复',
      '',
      ...table(['编号', '级别', '必须修', '文件:行', '问题', '答复'], previousRows(previousIssues), '上一轮没有问题'),
      '',
      '请对上面每一个编号给出 resolved、unresolved、refute-accepted 或 refute-rejected，并附证据。',
      '',
      '## 2. 这一轮的增量（带整函数上下文）',
      '',
      ...(String(incrementText ?? '').length > MAX_PATCH_CHARS
        ? [`patch 太长（超过 ${MAX_PATCH_CHARS} 字符），完整内容在：\`${String(patchPath ?? '')}\`。请按文件分段读。`]
        : ['~~~diff', String(incrementText ?? '').trimEnd(), '~~~']),
      '',
      '## 3. 增量函数的调用方',
      '',
      '调用方来自 codegraph 索引，索引可能没有同步到最新代码。',
      '',
      ...callerLines(callers, callers?.skipped),
      '',
      '## 4. 接口变化判断',
      '',
      ...interfaceText,
      '',
      '## 5. 编译测试结果',
      '',
      `- 检查结论：${checkRecord?.passed === true ? '通过' : '没有通过'}`,
      ...(Array.isArray(checkRecord?.failures) && checkRecord.failures.length > 0
        ? checkRecord.failures.map((failure) => `- 没通过的原因：${String(failure)}`)
        : []),
      '',
      ...table(['种类', '名字', '命令', '退出码', '耗时', '日志'], verificationRows(checkRecord?.verifications), '（没有编译或测试记录）'),
      '',
      '## 6. 审查规则',
      '',
      ...standardRuleLines({ standardPath, standardExists, pluginRoot }),
      '- 只审这一轮的增量和它的调用方，不要重读全量 patch。',
      '- 上一轮每个编号逐条给状态；新问题按全量审查的规则报（🔴 必须写触发路径，写不出就写成疑问；必须修的三类不论级别都要报；"明确不追求"的不报）。',
      '- 只读：不改工作区，不跑 git 命令，不派子智能体；检索只为回答上面的问题。',
      '',
      '## 7. 结果',
      '',
      '结果文件路径和格式见任务书第 6 节；这一轮 checklist 可以是空数组，previous 必须覆盖上一轮每个编号。',
      ''
    ].join('\n')
  }
}
