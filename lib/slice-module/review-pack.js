/**
 * The review package: everything a Reviewer needs in one Markdown file. It holds what the part has
 * to deliver, the focus files, the questions to answer one by one, the machine-check evidence, the
 * changed files, the patch with whole-function context, the callers of the changed functions and
 * the review rules. Tasker self-reports and report drafts are deliberately left out.
 */

import { existsSync } from 'node:fs'
import { parsePatchStats, stripCr } from '../review-package.js'
import { readVerifiedPatch } from './check-record.js'
import { normalizeRelPath, resolveProfiles } from './code-profiles.js'
import {
  codeStandardPathOf, confirmedDecisionLines, languageStandardLines, resolvedPluginRootOf
} from './taskbook.js'
import { checksForFiles, focusForPath } from './focus.js'
import {
  hasRequirements, partCountOf, partIndexOf, requirementQuestionsOf, reviewRequirementLines
} from './requirements.js'
import { splitPatchSections } from './patch-order.js'
import { symbolsFromPatch } from './codegraph.js'

/** Above this many characters the patch section only names the patch file. */
const MAX_PATCH_CHARS = 900000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The standards a Reviewer judges by, as the "read this first" lines of the rule section. The review
 * standard is a setting, so the file is named even when nobody can open it, and an unset setting leaves
 * the line out instead of printing two empty backticks. The code standard ships with the plugin, so it is
 * resolved against this installation when the caller cannot name the plugin directory; the language
 * standards come from the files this round changed and sit right below it.
 * @param options - `{ standardPath, standardExists, pluginRoot, profiles }`
 * @returns Markdown lines, possibly none
 */
function standardRuleLines({ standardPath, standardExists, pluginRoot, profiles } = {}) {
  const lines = []
  const reviewPath = String(standardPath ?? '')
  if (reviewPath !== '') {
    const missing = standardExists === false ? '（缺失，请报告这个路径）' : ''
    lines.push(`- 审查标准（用户设定）：\`${reviewPath}\`${missing}，请先读。`)
  }
  const codePath = codeStandardPathOf(resolvedPluginRootOf(pluginRoot))
  if (codePath !== '') {
    const missing = existsSync(codePath) ? '' : '（缺失，请报告这个路径）'
    lines.push(`- 代码编写标准：\`${codePath}\`${missing}，请先读；判架构、性能和交付纪律时以它为准。`)
  }
  lines.push(...languageStandardLines(profiles))
  return lines
}

/**
 * The language standards of the files this round touched, resolved from the same rules the task books
 * use. The files the round changed are handed over as `patchFiles`, not as `scope`: those names are
 * known files, so `Makefile` and `Dockerfile` keep their row in the criteria table instead of being read
 * as directories and dropped. The design scope stays a scope, because only it may name a directory.
 * @param options - `{ profiles, files, scope, pluginRoot, focus }`; `files` are the changed files,
 *   `scope` the design scope used only when the caller knows no file, and `focus.key` the default focus
 *   of the round, so a file that matches no focus rule lands in the round's row instead of a new one
 * @returns the `resolveProfiles` result, or null when the caller handed over no rules
 */
function languageProfilesOf({ profiles, files, scope, pluginRoot, focus } = {}) {
  if (!Array.isArray(profiles) || profiles.length === 0) return null
  const listOf = (value) => (Array.isArray(value) ? value : [])
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry !== '')
  return resolveProfiles({
    patchFiles: listOf(files),
    scope: listOf(scope),
    profiles,
    defaultFocus: typeof focus?.key === 'string' ? focus.key : '',
    pluginRoot: resolvedPluginRootOf(pluginRoot),
    mode: 'review'
  })
}

/** The last path segment of a standard file, the name a Reviewer recognises at a glance. */
function standardFileName(standard) {
  const text = String(standard?.path ?? '')
  return text.slice(text.lastIndexOf('/') + 1)
}

/** The extensions of one group as inline code, with the language label the standard carries. */
function groupTypeText(group) {
  const exts = (Array.isArray(group?.exts) ? group.exts : []).filter((ext) => ext !== '')
  const labels = (Array.isArray(group?.standards) ? group.standards : [])
    .map((standard) => String(standard?.label ?? '')).filter((label) => label !== '')
  const suffix = labels.length === 0 ? '' : `（${[...new Set(labels)].join(' + ')}）`
  if (exts.length === 0) return `没有扩展名${suffix}`
  return `${exts.map((ext) => `\`${ext}\``).join('、')}${suffix}`
}

/** The standard files of one group, or the generic rules when the files bind no language standard. */
function groupStandardText(group) {
  const standards = Array.isArray(group?.standards) ? group.standards : []
  if (standards.length === 0) return '通用 `coding/standard.md`'
  return standards.map((standard) => `\`${standardFileName(standard)}\``).join(' + ')
}

/** What a Reviewer has to hold one group to: the shipped summaries, or the generic rule. */
function groupCriteriaText(group) {
  const standards = Array.isArray(group?.standards) ? group.standards : []
  const summaries = standards.map((standard) => String(standard?.summary ?? '')).filter((text) => text !== '')
  if (summaries.length === 0) return '通用设计原则、架构简洁、性能与交付要求；不套用任何语言专用规则'
  return summaries.join('；')
}

/** The changed files of one group, cut down so a wide round does not push the table out of shape. */
function groupFilesText(group) {
  const files = (Array.isArray(group?.files) ? group.files : []).filter((file) => file !== '')
  if (files.length === 0) return '（没有文件）'
  const shown = files.slice(0, 5).map((file) => `\`${file}\``)
  return files.length > shown.length ? `${shown.join('、')} 等 ${files.length} 个文件` : shown.join('、')
}

/**
 * The criteria table a Reviewer judges by, one row per standard combination and focus, so `.h` and
 * `.cpp` of one class share a row instead of each taking one and C#, Shader and unbound files stay
 * apart.
 * @param profiles - the `resolveProfiles` result of the round
 * @param focus - the focus of the round, used for a group that bound no focus rule of its own
 * @returns Markdown lines, empty when the round changed no file
 */
function criteriaLines(profiles, focus) {
  const groups = Array.isArray(profiles?.groups) ? profiles.groups : []
  if (groups.length === 0) return []
  const fallbackFocus = String(focus?.key ?? '')
  const rows = groups.map((group) => {
    const key = group.focus === '' || group.focus === undefined ? fallbackFocus : String(group.focus)
    return `| ${cell(groupTypeText(group))} | ${cell(groupFilesText(group))} | ${cell(key === '' ? '（默认）' : `\`${key}\``)}`
      + ` | ${cell(groupStandardText(group))} | ${cell(groupCriteriaText(group))} |`
  })
  return [
    '### 按文件分组的审查判据',
    '',
    '一行一组：同一组的标准组合和侧重相同，审查时按这一行的判据看这些文件。',
    '',
    ...table(['文件类型', '本轮改动文件', '侧重', '适用语言标准', '判据要点'], rows, '（本轮没有改动文件）'),
    ''
  ]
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
  // The hard behaviour of this part is asked about like every other question, so the answers of the
  // Reviewer cover exactly the requirements the Tasker had to prove and the checklist stays one list.
  const requirements = requirementQuestionsOf({
    requirements: slice?.design?.requirements,
    partIndex: partIndexOf(slice)
  })
  return [...risks, ...requirements, ...checks].map((text) => ({ text }))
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

/** The failure condition of one issue as one readable sentence; an empty string when none was written. */
function conditionTextOf(condition) {
  if (!isPlainObject(condition)) return ''
  const when = typeof condition.when === 'string' ? condition.when.trim() : ''
  const actual = typeof condition.actual === 'string' ? condition.actual.trim() : ''
  const expected = typeof condition.expected === 'string' ? condition.expected.trim() : ''
  if (when === '' && actual === '' && expected === '') return ''
  return `当${when}时，实际${actual}，期望${expected}`
}

/** How a closed issue ended, in the words the Reviewer reads. */
function closedOutcomeText(issue) {
  const names = {
    fixed: '修了',
    'refute-accepted': 'Reviewer 的反驳成立',
    'user-rejected': '用户否决',
    backlog: '转待办',
    'report-only': '没修，写进报告',
    'refuted-by-verify': '驳回：Lead 实测复现不了',
    invalidated: '作废：那次检查后来判为没通过'
  }
  const outcome = typeof issue?.outcome === 'string' ? issue.outcome : ''
  if (outcome === '') return '已关闭'
  return names[outcome] ?? outcome
}

/** The evidence of the last Reviewer verdict on the issue, whatever status that verdict had. */
function lastVerdictEvidenceOf(issue) {
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  const last = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null
  return typeof last?.evidence === 'string' ? last.evidence.trim() : ''
}

/**
 * The Reviewer verdict that produced the ending the issue actually carries. A `fixed` problem is
 * closed by a `resolved` verdict and a `refute-accepted` one by its own verdict; every other ending
 * came from somewhere else and has no verdict to point at.
 * @param issue - one stored issue
 * @returns the evidence text of that verdict, or an empty string
 */
function closingVerdictEvidenceOf(issue) {
  const wanted = issue?.outcome === 'fixed'
    ? 'resolved'
    : issue?.outcome === 'refute-accepted' ? 'refute-accepted' : null
  if (wanted === null) return ''
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  for (let index = verdicts.length - 1; index >= 0; index -= 1) {
    const entry = verdicts[index]
    if (entry?.status !== wanted) continue
    const evidence = typeof entry?.evidence === 'string' ? entry.evidence.trim() : ''
    if (evidence !== '') return evidence
  }
  return ''
}

/**
 * The evidence behind the conclusion of one closed issue, or an empty string when there is none.
 * The ending picks the evidence: only a problem thrown out by a run is proved by what that run printed.
 * A `fixed` problem is proved by the round that closed it, so its `verifyEvidence` - which still
 * describes the bug - must not answer for the fix.
 * @param issue - one stored issue
 * @returns the evidence text, or an empty string
 */
function closedEvidenceText(issue) {
  const verify = typeof issue?.verifyEvidence === 'string' ? issue.verifyEvidence.trim() : ''
  if (issue?.outcome === 'refuted-by-verify') {
    return verify !== '' ? verify : lastVerdictEvidenceOf(issue)
  }
  const closing = closingVerdictEvidenceOf(issue)
  if (closing !== '') return closing
  return verify !== '' ? verify : lastVerdictEvidenceOf(issue)
}

/**
 * The history section: the problems of this part that are already closed, with the failure condition
 * they had and the conclusion they got. The previous-round table only carries the last fix list, so
 * without this a Reviewer cannot tell that a number was settled and reports the same hole as new.
 * @param closedIssues - the closed issues of this part
 * @returns Markdown lines, empty when nothing is closed yet
 */
function historyLines(closedIssues) {
  const list = Array.isArray(closedIssues) ? closedIssues : []
  if (list.length === 0) return []
  const rows = list.map((issue) => `| ${cell(issue?.id)} | ${cell(severityText(issue?.severity))}`
    + ` | ${cell(issue?.issue)} | ${cell(conditionTextOf(issue?.failureCondition))}`
    + ` | ${cell(closedOutcomeText(issue))} | ${cell(closedEvidenceText(issue))} |`)
  return [
    '### 已经关掉的问题（历史）',
    '',
    '下面这些编号已经定了，不在上一轮那张表里，也不用在 previous 里回答：它们只是让你知道哪些洞已经关过，别再当新问题重报。',
    '',
    ...table(['编号', '级别', '问题', '当时的失效条件', '结论', '证据'], rows, '（还没有关掉的问题）'),
    ''
  ]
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
 * The confirmed requirements as a subsection of what this part has to deliver, or nothing when the
 * design closed the feature.
 * @param slice - the Slice record
 * @returns Markdown lines, empty when there is no numbered requirement
 */
function requirementPackageLines(slice) {
  if (!hasRequirements(slice?.design)) return []
  return [
    '### 这一段已确认的逐条要求',
    '',
    ...reviewRequirementLines({
      requirements: slice.design.requirements,
      partIndex: partIndexOf(slice),
      partCount: partCountOf(slice)
    })
  ]
}

/**
 * The same requirements as a titled subsection, so the sections and cross references of a round that only
 * looks at its own patch keep exactly the numbers they had before this feature existed.
 * @param slice - the Slice record
 * @param heading - the subsection title
 * @returns Markdown lines, empty when there is no numbered requirement
 */
function requirementSubsection(slice, heading) {
  if (!hasRequirements(slice?.design)) return []
  return [
    heading,
    '',
    ...reviewRequirementLines({
      requirements: slice.design.requirements,
      partIndex: partIndexOf(slice),
      partCount: partCountOf(slice)
    })
  ]
}

/**
 * The changed files that follow another focus than the one of the round. One resolution answers it for
 * the whole package: the criteria table prints `engine-runtime` for a file because the path rule won, so
 * a second line that asks for the `shader` focus would describe the same file twice and contradict the
 * table right below it. `focusForPath` is the answer only when the caller handed over no rules at all.
 * @param options - `{ languageProfiles, changedFiles, rules, focus }`; `languageProfiles` is the
 *   `resolveProfiles` result of the round, null when no rules came in
 * @returns `Array<{ file, focus }>`, files whose focus is the round's own or empty are left out
 */
function otherFocusFiles({ languageProfiles, changedFiles, rules, focus } = {}) {
  const roundFocus = typeof focus?.key === 'string' ? focus.key : ''
  if (languageProfiles !== null) {
    const changed = new Set((Array.isArray(changedFiles) ? changedFiles : []).map((file) => normalizeRelPath(file)))
    return languageProfiles.otherFoci
      .filter((profile) => profile.focus !== '' && changed.has(profile.file))
      .map((profile) => ({ file: profile.file, focus: profile.focus }))
  }
  return (Array.isArray(changedFiles) ? changedFiles : [])
    .map((file) => ({ file, focus: focusForPath(file, rules, roundFocus) }))
    .filter((item) => item.focus !== '' && item.focus !== roundFocus)
}

/**
 * Render the whole review package of one round.
 * @param options - `{ module, slice, partId, round, partText, focus, rules, commonPath, standardPath,
 *   patchText, patchPath, patchStats, checkRecord, callers, previousIssues, reason, profiles, files }`;
 *   `standardPath` is the review standard the user configured, so the package names the same file as
 *   the task book, `profiles` are the `codeProfiles` rules in force and `files` the changed files the
 *   language standards are resolved from (the patch stats answer it when the caller has none)
 * @returns `{ text, questions }`
 */
export function renderReviewPackage({
  module, slice, partId, round, partText, focus, rules, commonPath, standardPath, standardExists,
  pluginRoot, checkRecord, patchText, patchPath, patchStats, callers, previousIssues, closedIssues, reason,
  profiles, files
} = {}) {
  const changedFiles = (Array.isArray(patchStats?.files) ? patchStats.files : []).map((file) => String(file?.path ?? ''))
  const questions = buildQuestions({ slice, files: changedFiles, focus })
  // The standards are judged per file, so the criteria table and the reading list are resolved from the
  // files the patch actually changed; a round whose patch could not be parsed falls back to the scope
  // because a package that names no standard is how a C# change gets reviewed by the C++ rules.
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : changedFiles,
    scope: Array.isArray(slice?.scope) ? slice.scope : [],
    pluginRoot,
    focus
  })
  const scope = Array.isArray(slice?.scope) ? slice.scope : []
  const others = otherFocusFiles({ languageProfiles, changedFiles, rules, focus })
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
    ...requirementPackageLines(slice),
    '## 2. 侧重与代码标准',
    '',
    `- 侧重：${String(focus?.title ?? '')}（键：${String(focus?.key ?? '')}，默认档位：${String(focus?.tier ?? '')}）`,
    `- 侧重文件：\`${String(focus?.path ?? '')}\`，请先读。`,
    `- 共用审查规则：\`${String(commonPath ?? '')}\`，请先读。`,
    ...standardRuleLines({ standardPath, standardExists, pluginRoot, profiles: languageProfiles }),
    ...(others.length === 0
      ? []
      : ['- 下面这些改动文件按另一个侧重审：', ...others.map((item) => `  - \`${item.file}\` 按 ${item.focus} 侧重审`)]),
    '',
    ...criteriaLines(languageProfiles, focus),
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
    ...historyLines(closedIssues),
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
    '- 必须修的三类问题不论级别都要报：硬性要求（本片命中的语言标准里的硬要求、patch 文件段顺序；其中 include 顺序与声明字典序只适用于 C/C++ 文件）、过度修复、编号泄漏。',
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
 *   checkRecord, callers, previousIssues, interfaceChange, reason, standardPath, profiles, files }`;
 *   `standardPath` is the review standard the user configured, so this package names the same file as
 *   the task book, `profiles` are the `codeProfiles` rules in force and `files` the changed files the
 *   language standards are resolved from
 * @returns `{ text, questions }`; an increment round asks no checklist questions
 */
export function renderIncrementPackage({
  module, slice, partId, round, focus, incrementText, patchStats, patchPath, checkRecord,
  callers, previousIssues, closedIssues, interfaceChange, reason, standardPath, standardExists, pluginRoot,
  profiles, files
} = {}) {
  const changedFiles = (Array.isArray(patchStats?.files) ? patchStats.files : []).map((file) => String(file?.path ?? ''))
  // Only the files of this round count: a standard that was hit in an earlier round and not touched
  // again is not what this round is judged by.
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : changedFiles,
    scope: Array.isArray(slice?.scope) ? slice.scope : [],
    pluginRoot,
    focus
  })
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
      ...historyLines(closedIssues),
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
      ...requirementSubsection(slice, '### 这一段的已确认要求'),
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
      ...standardRuleLines({ standardPath, standardExists, pluginRoot, profiles: languageProfiles }),
      '- 只审这一轮的增量和它的调用方，不要重读全量 patch。',
      '- 上一轮每个编号逐条给状态；新问题按全量审查的规则报（🔴 必须写触发路径，写不出就写成疑问；必须修的三类不论级别都要报；"明确不追求"的不报）。',
      '- 只读：不改工作区，不跑 git 命令，不派子智能体；检索只为回答上面的问题。',
      '',
      ...criteriaLines(languageProfiles, focus),
      '## 7. 结果',
      '',
      '结果文件路径和格式见任务书第 6 节；这一轮 checklist 可以是空数组，previous 必须覆盖上一轮每个编号。',
      ''
    ].join('\n')
  }
}
