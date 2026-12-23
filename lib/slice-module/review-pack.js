/**
 * The review package: everything a Reviewer needs in one Markdown file. It holds what the part has
 * to deliver, the focus files, the questions to answer one by one, the machine-check evidence, the
 * changed files, the patch with whole-function context, the callers of the changed functions and
 * the review rules. Tasker self-reports and report drafts are deliberately left out.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { deriveHumanReviewPatch, parsePatchStats, stripCr } from '../review-package.js'
import { readVerifiedPatch } from './check-record.js'
import { writeTextAtomic } from './fs-utils.js'
import { deriveP4HumanReviewPatch } from './p4-rules.js'
import { GENERAL_CORE_RULES, normalizeRelPath, resolveProfiles } from './code-profiles.js'
import {
  codeStandardPathOf, confirmedDecisionLines, deliveryRequirementLines, isInitialPartReview,
  languageStandardLines, repairCaseTextOf, repairCaseValueTextOf, repairFailureTextOf, repairOriginTextOf,
  repairRiskTextOf, resolvedPluginRootOf
} from './taskbook.js'
import { adviceFormatOf, latestRepairOf, repairLevelOf } from './convergence.js'
import { isWholeSlice } from './budget.js'
import {
  checksForFiles, COMMON_RULE_SECTIONS, focusForPath, isWildcardCheckGlob, reviewTierLines
} from './focus.js'
import {
  hasRequirements, partCountOf, partIndexOf, requirementQuestionsOf, reviewRequirementLines
} from './requirements.js'
import { renamedPathsOf, splitPatchSections, TEST_PATH } from './patch-order.js'
import { reviewMaterial } from './review-material.js'
import { definitionNameOf, symbolsFromPatch } from './codegraph.js'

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

/** How each domain reads in an inline rule section. */
const DOMAIN_TEXT = Object.freeze({ runtime: '运行时', editor: '编辑器', general: '通用' })

/**
 * The parsed rule set of one round, or null when the caller handed none. A renderer used on its own
 * (without the action that reads the focus files) keeps the plain "read these files" list instead.
 * @param inlineRules - a `resolveDomainRules` result, or anything else
 * @returns the rule set, or null
 */
function inlineRulesOrNull(inlineRules) {
  return inlineRules !== null && typeof inlineRules === 'object' ? inlineRules : null
}

/**
 * The documents a round would otherwise have to read, listed as on-demand reading: the package already
 * inlines what they say. The paths are absolute and named anyway, because a configured standard that
 * nobody can open still has to reach the Reviewer, who reports the path instead of judging blind.
 * A project standard the plugin can only summarise is the one document that stays required.
 * @param options - `{ inlineRules, commonPath, standardPath, standardExists, pluginRoot, focusPath, profiles }`
 * @returns Markdown lines
 */
function onDemandReadingLines({
  inlineRules, commonPath, standardPath, standardExists, pluginRoot, focusPath, profiles
} = {}) {
  const standards = Array.isArray(profiles?.standards) ? profiles.standards : []
  const custom = standards.filter((standard) => standard?.builtin === false)
  const lines = custom.map((standard) => {
    const missing = standard?.exists === false ? '（缺失，请报告这个路径）' : ''
    return `- 项目自定义编码标准：\`${String(standard?.path ?? '')}\`${missing}（插件无法内联它的正文，必须读）`
  })
  // The tier paragraph (section 8.1) says whether these may be opened at all; this list only names paths.
  lines.push('- 下面这些文档的规则已经内联在第 8 节，不是审前必读；能不能按需打开由第 8.1 节的档位说明决定（项目自定义语言标准是共同例外，必须读）：')
  const reviewPath = String(standardPath ?? '')
  if (reviewPath !== '') {
    const missing = standardExists === false ? '（缺失，请报告这个路径）' : ''
    lines.push(`- 审查标准（用户设定）：\`${reviewPath}\`${missing}`)
  }
  const codePath = codeStandardPathOf(resolvedPluginRootOf(pluginRoot))
  if (codePath !== '') {
    const missing = existsSync(codePath) ? '' : '（缺失，请报告这个路径）'
    lines.push(`- 代码编写标准：\`${codePath}\`${missing}（判断架构、性能和交付纪律时以此为准）`)
  }
  lines.push(`- 共用审查规则全文：\`${String(commonPath ?? '')}\``)
  const inline = inlineRulesOrNull(inlineRules)
  const focuses = (Array.isArray(inline?.domainFocuses) ? inline.domainFocuses : [])
    .filter((focus) => String(focus?.path ?? '') !== '')
  if (focuses.length > 0) {
    for (const focus of focuses) lines.push(`- 侧重要点原文（${String(focus?.title ?? '')}）：\`${String(focus.path)}\``)
  } else if (String(focusPath ?? '') !== '') {
    lines.push(`- 侧重要点原文：\`${String(focusPath)}\``)
  }
  for (const standard of standards.filter((item) => item?.builtin === true)) {
    const missing = standard?.exists === false ? '（缺失，请报告这个路径）' : ''
    lines.push(`- 语言标准 ${String(standard?.label ?? '')} 原文：\`${String(standard?.path ?? '')}\`${missing}（核心规则已内联）`)
  }
  return lines
}

/** One block of bullets under a label, e.g. `- 最看重：` followed by its items. */
function bulletGroupLines(label, items) {
  const list = (Array.isArray(items) ? items : [])
    .map((item) => String(item ?? '').trim())
    .filter((item) => item !== '')
  return [`- ${label}：`, ...(list.length === 0 ? ['  - （没有写）'] : list.map((item) => `  - ${item}`)), '']
}

/** The files one focus or language entry covers, as one readable clause. */
function coveredFilesText(files) {
  const list = (Array.isArray(files) ? files : []).map((file) => String(file ?? '')).filter((file) => file !== '')
  if (list.length === 0) return '（本轮没有具体文件）'
  return list.map((file) => `\`${file}\``).join('、')
}

/** The body lines of one parsed shared-rule section, blank lines dropped. */
function commonSectionLines(commonRules, title) {
  const body = commonRules?.sections?.[title]
  return Array.isArray(body) ? body.map((line) => String(line).trimEnd()).filter((line) => line.trim() !== '') : []
}

/**
 * The rules one review round inlines, so the package is the only thing a Reviewer has to read: the
 * shared review rules read from `common.md`, the thin general core every language shares, the points of
 * every focus the changed files really belong to, the core rules of the hit languages, and the wildcard
 * checks as reference points that are not part of the answer list.
 *
 * The section is self-contained on purpose. A focus no changed file hit never appears here, so a round
 * that only touched editor files cannot inline a runtime performance clause by accident.
 * @param options - `{ inlineRules, commonRules, commonPath, prefix, tierInfo }`; `prefix` is the section
 *   number the package uses (`8` for the full package, `6` for the increment package), `tierInfo` is
 *   `{ tier, baseTier, reason }` of the round
 * @returns Markdown lines, or an empty list when the caller handed no parsed rule set
 */
function inlineRuleLines({ inlineRules, commonRules, commonPath, prefix, tierInfo } = {}) {
  const rules = inlineRulesOrNull(inlineRules)
  if (rules === null) return []
  const lines = []
  // The tier paragraph comes first: it says how much rule material follows and how far the Reviewer may
  // look, so every later section is read in the light of its own budget.
  lines.push(`### ${prefix}.1 本轮审查档位`, '', ...reviewTierLines(tierInfo ?? {}), '')
  lines.push(`### ${prefix}.2 共用审查规则`, '')
  if (commonRules === null || typeof commonRules !== 'object') {
    lines.push(`- 共用审查规则没有内联：插件读不到它。请报告这个路径并把它交回 Lead：\`${String(commonPath ?? '')}\``, '')
  } else {
    for (const title of COMMON_RULE_SECTIONS) {
      lines.push(`#### ${title}`, '', ...commonSectionLines(commonRules, title), '')
    }
    lines.push(
      `- 代码检索约定：结构化查询先用 codegraph（MCP 的 \`codegraph_explore\`，或 CLI 的 \`query\` / \`node\` / `
      + `\`callers\` / \`impact\`），grep 只用于字面量文本；完整命令和口径见 \`${String(commonPath ?? '')}\` 第 2 节（按需查阅）。`,
      ''
    )
  }
  const general = Array.isArray(rules.general?.rules) && rules.general.rules.length > 0
    ? rules.general.rules
    : GENERAL_CORE_RULES
  lines.push(`### ${prefix}.3 薄通用核心规则（所有语言和领域共用）`, '', ...general.map((rule) => `- ${String(rule)}`), '')

  const focuses = Array.isArray(rules.domainFocuses) ? rules.domainFocuses : []
  lines.push(`### ${prefix}.4 命中侧重的要点`, '')
  if (focuses.length === 0) {
    lines.push('- 本轮没有命中任何侧重文件的要点。', '')
  } else {
    for (const focus of focuses) {
      const domain = DOMAIN_TEXT[focus?.domain] ?? String(focus?.domain ?? '')
      lines.push(
        `#### ${String(focus?.title ?? '')}（键：${String(focus?.key ?? '')}，领域：${domain}；`
        + `适用文件：${coveredFilesText(focus?.files)}）`,
        ''
      )
      lines.push(...bulletGroupLines('最看重', focus?.priorities))
      lines.push(...bulletGroupLines('明确不追求', focus?.nonGoals))
      lines.push(...bulletGroupLines('分级示例', focus?.severityExamples))
      lines.push(...bulletGroupLines('需要的证据', focus?.evidence))
    }
  }

  const languages = Array.isArray(rules.languages) ? rules.languages : []
  lines.push(`### ${prefix}.5 命中语言的核心规则`, '')
  if (languages.length === 0) {
    lines.push('- 本轮没有命中插件自带语言标准的核心规则。', '')
  } else {
    for (const language of languages) {
      const missing = language?.exists === false ? '（缺失，请报告这个路径）' : ''
      if (language?.builtin === true) {
        const coreRules = Array.isArray(language.rules) ? language.rules : []
        lines.push(`#### ${String(language?.label ?? '')}（适用：${coveredFilesText(language.files)}）`, '')
        lines.push(...(coreRules.length === 0 ? ['- （没有内联规则）'] : coreRules.map((rule) => `- ${String(rule)}`)), '')
      } else {
        lines.push(`#### 项目自定义编码标准 ${String(language?.label ?? '')}（插件无法内联正文，必须读）`, '')
        lines.push(`- 路径：\`${String(language?.path ?? '')}\`${missing}`, '')
      }
    }
  }

  // A wildcard check questions every file of one focus, so mixing two domains into one flat list would
  // hide which group a point belongs to; each group names its focus and the files it applies to instead.
  const advisoryGroups = (Array.isArray(rules.domainFocuses) ? rules.domainFocuses : [])
    .map((focus) => ({
      title: String(focus?.title ?? ''),
      files: coveredFilesText(focus?.files),
      checks: (Array.isArray(focus?.advisoryChecks) ? focus.advisoryChecks : [])
        .filter((check) => String(check?.question ?? '').trim() !== '')
    }))
    .filter((group) => group.checks.length > 0)
  lines.push(`### ${prefix}.6 参考关注要点（通配检查项，不要求逐条作答，不计入清单条数）`, '')
  if (advisoryGroups.length > 0) {
    for (const group of advisoryGroups) {
      lines.push(`#### ${group.title}（适用文件：${group.files}）`, '')
      lines.push(...group.checks.map((check) => `- [${String(check?.glob ?? '')}] ${String(check?.question ?? '')}`), '')
    }
  } else {
    const checks = Array.isArray(rules.advisoryChecks) ? rules.advisoryChecks : []
    lines.push(...(checks.length === 0
      ? ['- 本轮没有通配检查项。']
      : checks.map((check) => `- [${String(check?.glob ?? '')}] ${String(check?.question ?? '')}`)), '')
  }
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
 * Prepare one independent human-review artifact without writing it. P4 applies its narrow automatic
 * companion filter; every other workspace keeps all sections. Statistics and both digests use original
 * bytes. `text` is only a UTF-8 preview; `bytes` is the authoritative artifact written to disk.
 * @param options - `{ patchBytes, patchText, patchPath, sourcePath, sourceSha256, workspace, root, scope,
 *   changes, codeExtensions, preservedPaths }`; `patchText` is the raw-byte latin1 form
 * @returns the derived bytes and preview plus the serializable artifact fields
 */
export async function prepareHumanReviewPatch({
  patchBytes, patchText, patchPath, sourcePath, sourceSha256, workspace, root, scope, changes,
  codeExtensions, preservedPaths
} = {}) {
  const source = patchBytes !== undefined && patchBytes !== null
    ? Buffer.from(patchBytes)
    : Buffer.from(String(patchText ?? ''), 'latin1')
  const actualSourceSha256 = createHash('sha256').update(source).digest('hex')
  if (typeof sourceSha256 === 'string' && sourceSha256 !== '' && sourceSha256 !== actualSourceSha256) {
    throw new Error('source patch digest does not match its original bytes')
  }
  const derived = workspace?.vcs === 'p4'
    ? await deriveP4HumanReviewPatch(source, { root, scope, changes, codeExtensions, preservedPaths })
    : await deriveHumanReviewPatch(source)
  return {
    bytes: derived.bytes,
    text: derived.text,
    previewReliable: derived.previewReliable,
    path: String(patchPath ?? ''),
    sha256: derived.sha256,
    patchStats: derived.patchStats,
    sourcePath: String(sourcePath ?? ''),
    sourceSha256: actualSourceSha256,
    omittedFiles: derived.omittedFiles
  }
}

/**
 * Write the exact original bytes covered by the human artifact digest.
 * @param prepared - the `prepareHumanReviewPatch` result
 * @returns the serializable artifact record, without its bytes or preview text
 */
export async function writeHumanReviewPatch(prepared) {
  const { bytes, text, previewReliable, ...record } = prepared ?? {}
  if (typeof record.path !== 'string' || record.path === '') throw new Error('human review patch path is required')
  const content = Buffer.isBuffer(bytes) || bytes instanceof Uint8Array
    ? Buffer.from(bytes)
    : Buffer.from(String(text ?? ''), 'utf8')
  await writeTextAtomic(record.path, content, 'utf8')
  return record
}

/** Provenance and empty-view wording shared by full and increment review materials. */
function humanPatchLines(humanPatch) {
  if (!isPlainObject(humanPatch)) return []
  const files = Array.isArray(humanPatch.patchStats?.files) ? humanPatch.patchStats.files : []
  const omitted = Array.isArray(humanPatch.omittedFiles) ? humanPatch.omittedFiles.length : 0
  return [
    `- 人审 patch：\`${String(humanPatch.path ?? '')}\``,
    `- 人审 patch 指纹：${String(humanPatch.sha256 ?? '（没有记录）')}`,
    `- 来源机器 patch：\`${String(humanPatch.sourcePath ?? '')}\``,
    `- 来源机器 patch 指纹：${String(humanPatch.sourceSha256 ?? '（没有记录）')}`,
    `- 省略的自动 .meta 文件段：${omitted} 个`,
    ...(files.length === 0
      ? ['无人审源码差异；机器 patch 和快照仍保留完整改动，不能把这里当成机器无改动。']
      : [])
  ]
}

/**
 * The questions the Reviewer has to answer one by one: the design risks first, then the numbered
 * requirements of this part, then the concrete checks of the changed files. A wildcard check questions
 * every file of a focus rather than a changed path, so it is a reference point in the inline rules
 * instead of a question the answer list has to match: counting it would ask the Reviewer to answer
 * the same generic question every round.
 * @param options - `{ slice, specificChecks }`; `specificChecks` are `{ question }` rows that name a
 *   changed path, from the inline rule set of the round
 * @returns `Array<{ text }>` in package order
 */
export function buildQuestions({ slice, specificChecks } = {}) {
  const risks = (Array.isArray(slice?.design?.risks) ? slice.design.risks : [])
    .map((item) => String(item ?? '').trim())
    .filter((item) => item !== '')
  const checks = (Array.isArray(specificChecks) ? specificChecks : [])
    .map((check) => (typeof check === 'string' ? check : check?.question))
    .map((text) => String(text ?? '').trim())
    .filter((text) => text !== '')
  // The hard behaviour of this part is asked about like every other question, so the answers of the
  // Reviewer cover exactly the requirements the Tasker had to prove and the checklist stays one list.
  const requirements = requirementQuestionsOf({
    requirements: slice?.design?.requirements,
    partIndex: partIndexOf(slice),
    wholeSlice: isWholeSlice(slice)
  })
  return [...risks, ...requirements, ...checks].map((text) => ({ text }))
}

/** Human-readable duration, e.g. `9.1 秒`. */
function durationText(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return ' '
  return `${(durationMs / 1000).toFixed(1)} 秒`
}

/** The exit-code cell of one evidence row: a skipped or unverified command never reads as `0`. */
function exitCellText(record) {
  if (record?.skipped === true) return '跳过'
  if (record?.unverified === true) return '未核实'
  if (record?.timedOut === true) return '超时'
  const exit = record?.exitCode
  return exit === null || exit === undefined || exit === '' ? ' ' : String(exit)
}

/** Evidence rows of one check: command, exit code, duration and log path. */
function verificationRows(verifications) {
  return (Array.isArray(verifications) ? verifications : []).map((record) => {
    const kind = record?.kind === 'build' ? '编译' : '测试'
    return `| ${cell(kind)} | ${cell(record?.name)} | ${cell(record?.command)} | ${cell(exitCellText(record))} | ${cell(durationText(record?.durationMs))} | ${cell(record?.logPath)} |`
  })
}

/**
 * The verdict of the last check in words a Reviewer can act on. A skipped or unbased check measured
 * nothing, so it must not read as a failure; a record with no verdict at all is unknown, not failed.
 * @param checkRecord - the check view the round was opened on
 * @returns the conclusion sentence for the package
 */
function checkConclusionText(checkRecord) {
  if (checkRecord?.skipped === true) return '跳过（没有跑命令，也没有判定通过，不是失败）'
  if (checkRecord?.unbased === true) return '没有基线（只读取了真实材料，没有判定通过，不是失败）'
  if (checkRecord?.passed === true) return '通过'
  if (checkRecord?.passed === false) return '没有通过'
  return '没有判定（不是失败）'
}

/** Unchanged context lines kept before and after a fold, and the run length that is folded at all. */
const CONTEXT_KEEP = 12
const CONTEXT_FOLD_THRESHOLD = 36

/**
 * Fold long runs of unchanged context lines inside product sections, for the inline preview only.
 *
 * The reviewer sees 12 unchanged lines before and after the change; the middle is replaced by one
 * marker that says how many lines were hidden and where the original whole-function context is. Every
 * `+`/`-` change line and every `@@` header stays, and the function is a pure string transform: the
 * archive, `reviewMaterial.primary`, unknown/risk sections, binary sections and the interface verdict
 * are untouched. Folding happens only when there is an archive path to point at, and the marker says
 * the text is a preview, not a patch that can be applied.
 * @param patchText - the shown patch text (already filtered by reviewMaterial)
 * @param options - `{ productPaths, patchPath }`; only these paths fold, and only with an archive path
 * @returns the preview text with long unchanged runs folded
 */
function foldProductContext(patchText, { productPaths, patchPath } = {}) {
  const text = String(patchText ?? '')
  const archive = String(patchPath ?? '')
  const paths = productPaths instanceof Set ? productPaths : new Set(Array.isArray(productPaths) ? productPaths : [])
  if (text === '' || archive === '' || paths.size === 0) return text
  const { preamble, sections } = splitPatchSections(text)
  const folded = sections.map((section) => {
    if (!paths.has(String(section?.path ?? ''))) return section.text
    if (String(section?.text ?? '').includes('GIT binary patch')) return section.text
    return foldSectionContext(section.text, archive)
  })
  return preamble + folded.join('')
}

/** Fold one section's long unchanged-context runs; hunk headers and every change line stay. */
function foldSectionContext(sectionText, archive) {
  const text = String(sectionText ?? '')
  // No hunk, no context: a rename-only or metadata-only section is never touched.
  if (!text.includes('@@')) return text
  const lines = text.split('\n')
  const out = []
  let inHunk = false
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line.startsWith('@@')) {
      inHunk = true
      out.push(line)
      index += 1
      continue
    }
    // Only context lines inside a real hunk fold: file headers, rename metadata and blank separators
    // never reach the fold, even when their text starts with a space.
    if (!inHunk || !line.startsWith(' ')) {
      out.push(line)
      index += 1
      continue
    }
    let end = index
    while (end < lines.length && lines[end].startsWith(' ') && !lines[end].startsWith('@@')) end += 1
    const run = end - index
    if (run <= CONTEXT_FOLD_THRESHOLD) {
      out.push(...lines.slice(index, end))
      index = end
      continue
    }
    const omitted = run - CONTEXT_KEEP * 2
    out.push(...lines.slice(index, index + CONTEXT_KEEP))
    out.push(`…（省略未改 ${omitted} 行；原始整函数上下文见 \`${archive}\`；这里是只读预览，不是可直接应用的 patch，不要用折叠行猜结论）…`)
    out.push(...lines.slice(end - CONTEXT_KEEP, end))
    index = end
  }
  return out.join('\n')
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
    'refuted-by-verify': '驳回：Lead 有证据证明不成立',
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
 * @param options - `{ reviewFlow, mode }`; the new protocol only lists the settled problems (ids in an
 *   increment round, one conclusion line each in a full round), because the root-cause packages of the
 *   still-open problems already carry what this round needs
 * @returns Markdown lines, empty when nothing is closed yet
 */
function historyLines(closedIssues, { reviewFlow, mode = 'ids' } = {}) {
  const list = Array.isArray(closedIssues) ? closedIssues : []
  if (list.length === 0) return []
  if (reviewFlow === 2) {
    if (mode === 'lines') {
      return [
        '### 已经关掉的问题（历史，只列结论）',
        '',
        '下面这些编号已经定了，不用在 previous 里回答；不要把它们当新问题重报：',
        '',
        ...list.map((issue) => `- ${String(issue?.id ?? '')}：${String(issue?.issue ?? '')}（${closedOutcomeText(issue)}）`),
        ''
      ]
    }
    const ids = list.map((issue) => String(issue?.id ?? '')).filter((id) => id !== '')
    if (ids.length === 0) return []
    return [
      '### 已经关掉的问题（历史，只列编号）',
      '',
      '下面这些编号已经定了，不用在 previous 里回答；报新问题前先确认它不是这些洞的延续：',
      '',
      `- ${ids.join('、')}`,
      ''
    ]
  }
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

/**
 * The previous round's root-cause packages, for the Reviewer who now has to judge whether the same root
 * cause converged. A new-protocol fixer is a different person and the material it worked from is what
 * the next round needs to see; the full round history stays in the record instead of being reprinted.
 * Under the patchless issued format the packages keep the root cause, the counter-evidence and the
 * frozen cases, but print no guidance level: that format grades no advice. An unmarked old package
 * keeps the level exactly as before.
 * @param previousIssues - the issues of the previous fix round
 * @param options - `{ patchless }`; true when the re-review round was issued as the patchless format
 * @returns Markdown lines, empty when the previous round carries no repair package
 */
function convergenceRepairSection(previousIssues, { patchless = false } = {}) {
  const entries = (Array.isArray(previousIssues) ? previousIssues : [])
    .filter((issue) => isPlainObject(issue))
    .map((issue) => {
      // The newest package is the one the last fix round worked from, so the reviewer judges the same
      // root cause the fixer was asked to fix instead of the first description of the problem.
      const repair = latestRepairOf(issue, { patchless })
      if (repair === null) return null
      const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
      const last = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null
      const counter = typeof last?.evidence === 'string' ? last.evidence.trim() : ''
      return { id: String(issue?.id ?? ''), repair, counter }
    })
    .filter((entry) => entry !== null)
  if (entries.length === 0) return []
  const lines = [
    '### 上一轮问题的根因包（只用来判同一根因是否收敛）',
    '',
    '下面只给根因、冻结用例和上一轮反证；完整的轮次历史在审查记录里，不在这里重复。',
    ''
  ]
  for (const entry of entries) {
    const cause = [entry.repair.cause, entry.repair.principle]
      .filter((item) => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim())
      .join('；')
    const parts = [`根因：${cause === '' ? '（没有写）' : cause}`]
    const origin = repairOriginTextOf(entry.repair)
    if (origin !== '') parts.push(`来源：${origin}`)
    const risk = repairRiskTextOf(entry.repair)
    if (risk !== '') parts.push(`风险：${risk}`)
    if (!patchless) {
      const level = repairLevelOf(entry.repair, { patchless }) ?? ''
      if (level !== '') parts.push(`上一轮指导：${level}`)
    }
    const failure = repairFailureTextOf(entry.repair)
    if (failure !== '') parts.push(`历史失败：${failure}`)
    if (entry.counter !== '') parts.push(`上一轮反证：${entry.counter}`)
    lines.push(`- ${entry.id}：${parts.join('；')}`)
    const cases = Array.isArray(entry.repair.cases) ? entry.repair.cases : []
    for (const item of cases) lines.push(`  - 冻结用例：${repairCaseTextOf(item)}`)
  }
  lines.push('')
  return lines
}

/**
 * Read the advice format of one review package and keep the two axes consistent: the patchless format
 * is issued only on top of the convergence protocol. A caller that names no version keeps the old
 * package; a damaged marker is refused instead of falling back to the old guidance.
 * @param options - `{ adviceVersion, reviewFlow }`
 * @returns `{ version, patchless, problem }` from `adviceFormatOf`
 */
function packAdviceFormatOf({ adviceVersion, reviewFlow } = {}) {
  const format = adviceFormatOf(adviceVersion)
  if (format.problem !== '') throw new Error(`slice_module：${format.problem}`)
  if (format.patchless && reviewFlow !== 2) {
    throw new Error('slice_module：无建议补丁的复审根因包只用于新片协议（reviewFlow 2）；登记记录与材料包不一致，不能出包')
  }
  return format
}

/**
 * The frozen acceptance cases the plugin locked before the fix. The Reviewer does not re-run them; it
 * judges whether the same input now produces the expected value, knowing the plugin will re-check the
 * same cases on a real preconfigured command.
 * @param frozenCases - the frozen cases of this round, each `{ id?, input, expected, test? }`
 * @returns Markdown lines, empty when nothing was frozen
 */
function frozenCaseSection(frozenCases) {
  const list = (Array.isArray(frozenCases) ? frozenCases : []).filter((item) => isPlainObject(item))
  if (list.length === 0) return []
  const rows = list.map((item) => `| ${cell(item?.id ?? '')} | ${cell(repairCaseValueTextOf(item?.input))}`
    + ` | ${cell(repairCaseValueTextOf(item?.expected))} | ${cell(item?.test ?? '')} |`)
  return [
    '### 冻结的验收用例（修复前锁定）',
    '',
    '这些用例在修复前锁定了来源、输入和期望；修后由插件用预配置测试在真实命令上复核，'
      + '只对显式支持观察值（`observations:true`）的测试有效，其余转定向复核。'
      + '你判断它们是否成立即可，不要改测试名或期望值，也不要拿日志摘要代替实际值：',
    '',
    ...table(['编号', '输入', '期望', '测试名'], rows, '（没有冻结用例）'),
    ''
  ]
}

/** How the total lookup budget reads in the package, e.g. `25 秒`. */
function lookupBudgetText(callers) {
  const budget = callers?.budgetMs
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return ''
  return budget >= 1000 ? `${Number((budget / 1000).toFixed(1))} 秒` : `${Math.round(budget)} 毫秒`
}

/**
 * The callers section: one line per symbol, or one reason per symbol that failed or never got its
 * turn. A round that asked for no name at all says so instead of reporting a broken section.
 */
function callerLines(callers, skipped) {
  const results = Array.isArray(callers?.results) ? callers.results : []
  const skippedList = Array.isArray(skipped) ? skipped : []
  const lines = []
  if (!isPlainObject(callers)) {
    lines.push('调用方清单没有生成。请按共用审查规则里的 codegraph 约定自己查。')
    return lines
  }
  if (results.length === 0 && skippedList.length === 0) {
    lines.push('这次改动没有提取到函数名，没有要查的调用方。')
    return lines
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
  const budget = lookupBudgetText(callers)
  for (const symbol of skippedList) {
    const limit = budget === '' ? '这次查调用方的时间' : `预查总超时（${budget}）`
    lines.push(`- ${symbol}：${limit}已到，还没有开始查。请按共用审查规则里的 codegraph 约定自己查。`)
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
      partCount: partCountOf(slice),
      wholeSlice: isWholeSlice(slice)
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
      partCount: partCountOf(slice),
      wholeSlice: isWholeSlice(slice)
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
 * @param options - `{ module, slice, partId, round, partText, focus, rules, commonPath, commonRules,
 *   inlineRules, tierInfo, standardPath, patchText, patchPath, patchStats, checkRecord, callers,
 *   previousIssues, reason, profiles, files }`; `tierInfo` is `{ tier, baseTier, reason }` of the round; `standardPath` is the review standard the user configured, so the
 *   package names the same file as the task book, `profiles` are the `codeProfiles` rules in force,
 *   `files` the changed files the language standards are resolved from (the patch stats answer it when
 *   the caller has none), `inlineRules` the self-contained rule set of the round and `commonRules` its
 *   parsed shared review rules. Without the two parsed inputs the package keeps the plain list of
 *   documents to read and no rule block, which is how a renderer used on its own still works.
 *   `reviewFlow: 2` turns the package into the convergence view of a re-review: the previous round's
 *   root-cause packages and the frozen expectations are attached, the settled problems are only
 *   summarised, and the exploration is bound to the original goal and the direct regression. The same
 *   `frozenCases` list the increment package takes is reused here (`{ id?, input, expected, test? }`).
 *   `adviceVersion: 2` is the server-issued patchless format of this round: the previous root-cause
 *   packages print no guidance level; absent keeps the old package.
 * @returns `{ text, questions }`
 */
export function renderReviewPackage({
  module, slice, partId, round, partText, focus, rules, commonPath, commonRules, inlineRules, tierInfo,
  standardPath, standardExists, pluginRoot, checkRecord, patchText, patchPath, patchStats, callers,
  previousIssues, closedIssues, reason, profiles, files, humanPatch, profileScope, reviewFlow, frozenCases,
  delivery = null, adviceVersion
} = {}) {
  const changedFiles = (Array.isArray(patchStats?.files) ? patchStats.files : []).map((file) => String(file?.path ?? ''))
  const initialReview = reviewFlow === 2 && isInitialPartReview({ slice, part: partId, round })
  // The round's server-issued advice format decides how the previous root-cause packages read. A
  // damaged marker is refused and the patchless format is only legal on the convergence view; an
  // unmarked old package keeps printing the old guidance levels.
  const patchless = packAdviceFormatOf({ adviceVersion, reviewFlow }).patchless
  const inline = inlineRulesOrNull(inlineRules)
  // The checklist of a self-contained package is exactly the concrete checks of the changed files; the
  // wildcard ones live in the inline rules as reference points and never become answer entries.
  const specificChecks = inline === null
    ? checksForFiles(focus, changedFiles).filter((check) => !isWildcardCheckGlob(check.glob))
    : inline.specificChecks
  const questions = buildQuestions({ slice, specificChecks })
  // The standards are judged per file, so the criteria table and the reading list are resolved from the
  // files the patch actually changed; a round whose patch could not be parsed falls back to the scope
  // because a package that names no standard is how a C# change gets reviewed by the C++ rules.
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : changedFiles,
    scope: Array.isArray(profileScope) ? profileScope : (Array.isArray(slice?.scope) ? slice.scope : []),
    pluginRoot,
    focus
  })
  const scope = Array.isArray(slice?.scope) ? slice.scope : []
  const others = otherFocusFiles({ languageProfiles, changedFiles, rules, focus })
  const acceptance = Array.isArray(slice?.acceptance) ? slice.acceptance : []
  // The product stays in full, an ordinary test edit is reduced to the summary below, and a risky test
  // or test product stays in full as well. Classification runs on the human-review view only, after the
  // human filter already derived its bytes and digest; the machine patch and both archived patches keep
  // their exact bytes, so this only decides what the package shows. An unreliable UTF-8 preview is never
  // classified, because its text is not a faithful view of the archived bytes.
  const fullPatch = String(patchText ?? '')
  const classified = fullPatch.trim() !== '' && humanPatch?.previewReliable !== false
  const archivedPatchPath = String(patchPath ?? humanPatch?.path ?? checkRecord?.patchPath ?? '')
  const material = classified
    ? reviewMaterial(fullPatch, { focus, patchPath: archivedPatchPath })
    : null
  const archive = archivedPatchPath === '' ? '归档 patch' : `\`${archivedPatchPath}\``
  // The size limit is judged on the filtered product-first view, not on the raw patch: a round with
  // thousands of ordinary test lines stays inline because the summary already covers them, and a round
  // that is too long only asks to read the product and the kept verification material.
  const shownPatch = classified ? material.primary : fullPatch
  const productPaths = classified
    ? material.sections.filter((section) => section.kind === 'product').map((section) => section.path)
    : []
  // Only long unchanged-context runs of product files fold, and only when the archive path is known.
  const previewPatch = classified
    ? foldProductContext(material.primary, { productPaths, patchPath: archivedPatchPath })
    : fullPatch
  const patchSection = humanPatch?.previewReliable === false
    ? [`patch 含不能用 UTF-8 可靠显示的字节，内联预览已省略。请按源文件编码读取原字节人审 patch：\`${String(patchPath ?? humanPatch?.path ?? '')}\`；人审 patch 指纹：${String(humanPatch?.sha256 ?? '')}。`]
    : shownPatch.length > MAX_PATCH_CHARS
      ? [`patch 太长（超过 ${MAX_PATCH_CHARS} 字符），完整内容在：${archive}。普通测试已只给摘要，不必读归档里的普通测试；按文件分段读产品与完整保留的验证材料即可。`]
      : classified && shownPatch.trim() === ''
        ? [`本轮改动全部按普通验证材料摘要，完整内容在：${archive}，需要时按需打开。`]
        : ['~~~diff', previewPatch.trimEnd(), '~~~']
  const materialSection = material === null || material.summary === ''
    ? []
    : ['### 6.1 验证材料分类', '', ...material.summary.split('\n'), '']
  const ruleSection = inline === null
    ? [
      '## 8. 审查规则',
      '',
      '- 只读：不改工作区，不跑 git 命令，不派子智能体；检索只为回答上面的问题。',
      '- 🔴 必须写清触发路径：什么输入或操作、走到哪段代码、出什么错。写不出就写成疑问。',
      '- 必须修的三类问题不论级别都要报：硬性要求（本片命中的语言标准里的硬要求、patch 文件段顺序；其中 include 顺序与声明字典序只适用于 C/C++ 文件）、过度修复、编号泄漏。',
      '- 侧重文件里"明确不追求"的内容不报。',
      ''
    ]
    : [
      '## 8. 审查规则（本轮已内联）',
      '',
      '下面这些规则就是这一轮的判据，已经内联好；还要不要打开外部文档，按第 8.1 节的档位说明来。第 3 节只列必填清单，参考关注要点按需作答。',
      '',
      ...inlineRuleLines({ inlineRules, commonRules, commonPath, prefix: '8', tierInfo })
    ]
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
    ...(isWholeSlice(slice)
      ? ['- 审查模式：整片审查（whole-slice）——设计原分的各段一起实施，本轮一次审查覆盖全部段、全部编号要求和整片改动；各段没有单独审查轮次（不是跳过，也不是各段已通过）。']
      : []),
    `- 设计稿写的范围：${scope.length === 0 ? '（没有写）' : scope.join('、')}`,
    `- 为什么是这一轮：${String(reason ?? '')}`,
    '- 和这一段有关的决定：',
    ...decisionLines(module, slice),
    '',
    ...requirementPackageLines(slice),
    ...deliveryRequirementLines(delivery, { heading: '### 1.1' }),
    '## 2. 侧重与代码标准',
    '',
    ...(inline === null
      ? [`- 侧重：${String(focus?.title ?? '')}（键：${String(focus?.key ?? '')}，默认档位：${String(focus?.tier ?? '')}）`]
      : [`- 这一片设计时定的侧重：${String(focus?.title ?? '')}（默认档位：${String(focus?.tier ?? '')}）；`
        + '本轮按改动文件实际命中的侧重审，见第 8.3 节和下面的判据表。']),
    ...(inline === null
      ? [
        `- 侧重文件：\`${String(focus?.path ?? '')}\`，请先读。`,
        `- 共用审查规则：\`${String(commonPath ?? '')}\`，请先读。`,
        ...standardRuleLines({ standardPath, standardExists, pluginRoot, profiles: languageProfiles })
      ]
      : [
        '- 本轮要用的规则已经内联在第 8 节：共用审查规则、薄通用核心规则、命中侧重的要点和命中语言的核心规则。',
        ...onDemandReadingLines({
          inlineRules,
          commonPath,
          standardPath,
          standardExists,
          pluginRoot,
          focusPath: focus?.path,
          profiles: languageProfiles
        })
      ]),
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
    ...(reviewFlow === 2 && !initialReview ? convergenceRepairSection(previousIssues, { patchless }) : []),
    ...(reviewFlow === 2 && !initialReview ? frozenCaseSection(frozenCases) : []),
    ...historyLines(closedIssues, { reviewFlow, mode: 'lines' }),
    '## 3. 要逐个回答的问题',
    '',
    ...(questions.length === 0
      ? ['（没有问题要回答，直接看改动和下面的小节）']
      : questions.map((question, index) => `${index + 1}. ${question.text}`)),
    '',
    '## 4. 机器检查和编译测试',
    '',
    `- 检查结论：${checkConclusionText(checkRecord)}`,
    ...(Array.isArray(checkRecord?.failures) && checkRecord.failures.length > 0
      ? checkRecord.failures.map((failure) => `- 没通过的原因：${String(failure)}`)
      : []),
    '',
    ...table(['种类', '名字', '命令', '退出码', '耗时', '日志'], verificationRows(checkRecord?.verifications), '（没有编译或测试记录）'),
    '',
    '## 5. 改动文件',
    '',
    ...humanPatchLines(humanPatch),
    ...(isPlainObject(humanPatch) ? [''] : []),
    ...table(['文件', '增加行', '删除行'], fileRows(patchStats), '（没有改动文件）'),
    '',
    '## 6. patch（产品与保留风险文件带整函数上下文；未改长段已折叠，原文在归档）',
    '',
    ...patchSection,
    '',
    ...materialSection,
    '## 7. 改动函数的调用方',
    '',
    '调用方来自 codegraph 索引，索引可能没有同步到最新代码。',
    '',
    ...callerLines(callers, callers?.skipped),
    '',
    ...ruleSection,
    '## 9. 结果',
    '',
    '结果文件路径和格式见任务书第 6 节；没问题就给空的 findings 列表，不要凑数。',
    ...(reviewFlow === 2
      ? (initialReview
        ? [
          '- 这一轮是这个段的初审：按第 1 节的原目标、验收和逐条要求全面审查本段的设计与实现，不要缩到某一次修复或只看最后一轮改动。',
          '- 新发现的问题照实报；阻塞按根因规则处理，不要为了缩小范围漏掉本段设计与实现里的真问题。'
        ]
        : [
          '- 这一轮只按第 1 节的原目标、上一轮没消解的问题和直接回归审；不要扩大到全片或全库探索。',
          '- 已经关掉的问题只在历史里，不要当新问题重报；新发现的初审遗漏默认进待办，只有严重回归、硬约束、核心验收或重大风险才例外升成本次阻塞。'
        ])
      : []),
    ''
  ]
  return { text: lines.join('\n'), questions }
}

/** Extensions whose change may move the interface, split by the rule each one follows. */
const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.inl'])
const SOURCE_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cxx', '.mm'])
const SHADER_EXTENSIONS = new Set(['.hlsl', '.hlsli', '.cginc', '.compute', '.shader'])
const SHADER_SHARED_EXTENSIONS = new Set(['.cginc', '.hlsli'])
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'])
const CONTRACT_EXTENSIONS = new Set(['.proto', '.fbs', '.idl', '.thrift'])
/** Keywords after which a `/` starts a regex literal instead of a division in JS/TS. */
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new',
  'yield', 'await', 'else', 'do', 'default'
])
/** Control headers whose closing `)` may be directly followed by a regex expression statement. */
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
/** Control blocks whose closing `}` ends a statement, so a regex may start on the next line. */
const CONTROL_BLOCK_HEADER_KEYWORDS = new Set([...CONTROL_HEADER_KEYWORDS, 'switch', 'catch'])
/** Statement words that open a `{` block which ends a statement. */
const CONTROL_BLOCK_WORDS = new Set(['else', 'do', 'try', 'finally', 'catch'])
/** Words that leave an expression waiting for its value, so a following `function` stays an expression. */
const EXPRESSION_CONTINUATION_WORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'new', 'in', 'of', 'instanceof',
  'yield', 'await', 'else', 'do', 'const', 'let', 'var', 'function', 'class', 'extends',
  'import', 'export', 'default'
])
/** How much trailing code a JS/TS line scan keeps so a slash after a line break is judged in context. */
const TRAILING_CONTEXT_LIMIT = 1600

/** How many key interface symbols one round keeps; reaching it means the list may be cut off. */
const INTERFACE_SYMBOL_LIMIT = 20

/** Words that mark a function as exported from a C or C++ source file. */
const C_EXPORT_MARKER = /extern\s+"C"|__declspec\s*\(\s*dllexport\s*\)|visibility\s*\(\s*"default"\s*\)|UNITY_INTERFACE_EXPORT/
/** A shared data layout or a resource binding in a shader. */
const SHADER_LAYOUT_WORD = /\b(?:cbuffer|tbuffer|struct|StructuredBuffer|RWStructuredBuffer|ConstantBuffer|AppendStructuredBuffer|ConsumeStructuredBuffer|ByteAddressBuffer|RWByteAddressBuffer|Texture[0-9A-Za-z_]*|RWTexture[0-9A-Za-z_]*|SamplerState|Properties)\b/
/** A shader variant or entry point directive. */
const SHADER_VARIANT_DIRECTIVE = /#pragma\s+(?:kernel|vertex|fragment)\b|\bmulti_compile\w*|\bshader_feature\w*/
/** An access modifier that makes a C# member part of what other code may call. */
const C_SHARP_PUBLIC_MODIFIER = /\b(?:public|protected|internal)\b/
/** An attribute that fixes the memory layout or the interop contract of a C# declaration. */
const C_SHARP_LAYOUT_ATTRIBUTE = /\[\s*(?:StructLayout|FieldOffset|DllImport|UnmanagedCallersOnly|SerializeField)/
/** A C# type declaration. */
const C_SHARP_TYPE_DECLARATION = /\b(?:class|struct|interface|enum|record)\b/
/** A JavaScript module export in one of the three shapes CommonJS writes. */
const JS_MODULE_EXPORT = /\bmodule\.exports\b/
const JS_NAMED_EXPORT = /\bexports\s*\.\s*([A-Za-z_$][\w$]*)/
/** A line that starts with the ESM export keyword. */
const JS_EXPORT_KEYWORD = /^\s*export\b/
/** Statement keywords: a line that starts with one of them is code running, never a declaration. */
const STATEMENT_PREFIX = /^(?:if|else|for|while|do|switch|case|catch|return|await|throw|new|delete|typeof|yield|in|of|with|super)\b/

/** The words that open a block in the languages this file scans. */
const BLOCK_TYPE_WORD = /\b(class|struct|interface|enum|record)\b/

/** Words that look like a call in code but are not function names. */
const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'function', 'catch', 'new', 'typeof', 'await',
  'else', 'case', 'do', 'delete', 'void', 'in', 'of', 'throw', 'with', 'super', 'yield',
  'default', 'alignas', 'decltype', 'sizeof', 'static_assert', 'noexcept', 'typeid'
])

/**
 * A hunk start: the old/new line ranges let trusted file context be read up to the hunk, and the text
 * after the second `@@` is the enclosing scope git printed for it.
 */
const HUNK_START = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@\s*(.*)$/

/** Extension of one path, lower-case, with the dot; empty when there is none. */
function extensionOf(path) {
  const text = String(path ?? '')
  const name = text.slice(text.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/** A TypeScript declaration file: it only describes an interface, so every change to it counts. */
function isDeclarationFile(path) {
  return /\.d\.(?:ts|mts|cts)$/i.test(String(path ?? ''))
}

/** Whether one path may carry an interface change at all; docs and data files never do. */
function isInterfaceCandidate(path, extension) {
  return HEADER_EXTENSIONS.has(extension) || SOURCE_EXTENSIONS.has(extension)
    || SHADER_EXTENSIONS.has(extension) || SCRIPT_EXTENSIONS.has(extension)
    || CONTRACT_EXTENSIONS.has(extension) || extension === '.cs' || isDeclarationFile(path)
}

/**
 * Whether the `(` at `openIndex` opens an if/while/for/with header (or `for await`).
 * @param source - the code read so far
 * @param openIndex - index of the `(`
 * @param headerKeywords - the header keywords this caller accepts
 */
function controlHeaderBefore(source, openIndex, headerKeywords = CONTROL_HEADER_KEYWORDS) {
  let end = openIndex
  while (end > 0 && /\s/.test(source[end - 1])) end -= 1
  let start = end
  while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start -= 1
  const word = source.slice(start, end)
  if (word !== 'await' && !headerKeywords.has(word)) return false
  // A keyword that names a property (`obj.if(` or `obj . if(`) is not a control header.
  let before = start - 1
  while (before >= 0 && /\s/.test(source[before])) before -= 1
  if (before >= 0 && '.?#'.includes(source[before])) return false
  if (word !== 'await') return true
  const beforeAwait = source.slice(0, start).trimEnd()
  const previous = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(beforeAwait)
  if (previous === null || previous[1] !== 'for') return false
  let beforeFor = previous.index - 1
  while (beforeFor >= 0 && /\s/.test(source[beforeFor])) beforeFor -= 1
  return beforeFor < 0 || !'.?#'.includes(source[beforeFor])
}

/**
 * Whether the code read so far ends exactly at the closing `)` of a control header. A regex expression
 * statement may follow `if (x)`, `while (x)`, `for (...)` and `with (x)`, whereas a call's closing `)`
 * leaves a value and the next slash is division. Parentheses inside strings are skipped; comments,
 * templates and regexes are already removed from `source`.
 * @param source - trimmed code emitted before the slash
 * @returns true when the final `)` closes a control header
 */
function endsWithControlHeader(source) {
  if (!source.endsWith(')')) return false
  const stack = []
  let quote = null
  let finalControl = false
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '(') {
      stack.push(controlHeaderBefore(source, index))
      finalControl = false
      continue
    }
    if (char === ')') {
      finalControl = stack.length > 0 ? stack.pop() : false
      continue
    }
    if (!/\s/.test(char)) finalControl = false
  }
  return finalControl
}

/**
 * Whether the token just before `index` ends a statement, as far as the bounded trailing context can
 * prove. Start of the context, `;`, `{` and `}` always qualify. A line break also ends the statement
 * unless the previous line ended with an operator or keyword that is still waiting for a value (for
 * example `const fn =` or `foo(`), which keeps the following `function` an expression.
 * @param source - code read so far
 * @param index - position where the declaration starts
 * @returns true when a declaration may start there
 */
function statementBoundaryBefore(source, index) {
  let at = index - 1
  let sawNewline = false
  while (at >= 0) {
    const char = source[at]
    if (char === '\n') sawNewline = true
    if (!/\s/.test(char)) break
    at -= 1
  }
  if (at < 0) return true
  const char = source[at]
  if (char === ';' || char === '{' || char === '}') return true
  if (!sawNewline) return false
  if (char === ')' || char === ']' || char === '"' || char === "'" || char === '`') return true
  if (/[0-9]/.test(char)) return true
  if (/[A-Za-z0-9_$]/.test(char)) {
    let start = at
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start -= 1
    const word = source.slice(start, at + 1)
    if (!EXPRESSION_CONTINUATION_WORDS.has(word)) return true
    // The same keyword after a property boundary (`obj.default`, `obj?.return`) is a property name,
    // so the value is complete and the line break is an ASI boundary rather than a continuation.
    return keywordIsPropertyAtEnd(source, { index: start })
  }
  if (char === '+' || char === '-') return at > 0 && source[at - 1] === char
  return false
}

/**
 * Whether the `(` at `openIndex` opens the parameter list of a function declaration (a statement
 * whose closing `}` leaves a regex expression statement legal). Function expressions after `=`, `(`,
 * `,`, `return`, `typeof` and similar value positions are intentionally not declarations. Only the
 * plain JavaScript declaration forms are recognised (optional `export` / `export default`, optional
 * `async`, optional generator `*`, optional name for `export default`); this is a narrow boundary
 * heuristic, not a JavaScript parser.
 * @param source - code read so far
 * @param openIndex - index of the `(`
 * @returns true when this looks like a function declaration header
 */
function functionDeclarationBefore(source, openIndex) {
  const before = source.slice(0, openIndex).replace(/[ \t\r\n]+$/u, '')
  const named = /(?:(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*)$/u.exec(before)
  if (named !== null) return statementBoundaryBefore(source, named.index)
  if (/\bexport\s+default\s+(?:async\s+)?function\s*\*?\s*$/u.test(before)) {
    const start = before.search(/\bexport\s+default\s+(?:async\s+)?function\s*\*?\s*$/u)
    return statementBoundaryBefore(source, start)
  }
  return false
}

/**
 * Whether the code read so far ends exactly at a `}` that closes a statement block: a control block
 * (`if`, `while`, `for`, `with`, `switch`, `catch`, `else`, `do`, `try` or `finally`), or a function
 * declaration at a statement boundary, after which a regex expression statement may start. A closing
 * `}` of an object literal, function/arrow expression or other block value leaves a value instead, so
 * a slash after it stays division. Brace matching uses the same bounded trailing context as the rest
 * of this narrow boundary heuristic.
 * @param source - trimmed code emitted before the slash
 * @returns true when the final `}` closes a statement block
 */
function endsWithControlBlock(source) {
  if (!source.endsWith('}')) return false
  const parens = []
  const braces = []
  let quote = null
  let last = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      last = null
      continue
    }
    if (/\s/.test(char)) continue
    if (char === '(') {
      parens.push({
        control: controlHeaderBefore(source, index, CONTROL_BLOCK_HEADER_KEYWORDS),
        declaration: functionDeclarationBefore(source, index)
      })
      last = { kind: 'other' }
      continue
    }
    if (char === ')') {
      const open = parens.length > 0
        ? parens.pop()
        : { control: false, declaration: false }
      last = { kind: 'paren', control: open.control, declaration: open.declaration }
      continue
    }
    if (char === '{') {
      let control = last !== null && last.kind === 'paren'
        && (last.control === true || last.declaration === true)
      if (!control) {
        const before = source.slice(0, index).trimEnd()
        const word = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(before)
        if (word !== null && CONTROL_BLOCK_WORDS.has(word[1]) && !keywordIsPropertyAtEnd(before, word)) {
          control = true
        }
      }
      braces.push(control)
      last = null
      continue
    }
    if (char === '}') {
      const closed = braces.length > 0 ? braces.pop() : false
      if (index === source.length - 1) return closed
      last = { kind: 'other' }
      continue
    }
    last = { kind: 'other' }
  }
  return false
}

/** Whether a keyword at the end of `source` is really a property name, not an operator keyword. */
function keywordIsPropertyAtEnd(source, word) {
  let before = word.index - 1
  while (before >= 0 && /\s/.test(source[before])) before -= 1
  return before >= 0 && '.?#'.includes(source[before])
}

/**
 * Whether a `/` after the code read so far is in an expression-start position where a regex literal,
 * rather than a division, can begin. This is deliberately a small boundary heuristic, not a full JS/TS
 * lexer: it recognises starts of expression, common operators, control headers and the keywords that
 * precede an expression, and treats a slash after a value/`)`/`]` as division. A keyword after a property
 * boundary (`obj.in`, `obj?.return`) is a property name, so the slash stays division.
 * @param code - the code already emitted before the slash (comments/templates/regexes omitted)
 * @returns true when a regex literal may start here
 */
function regexCanStartAfter(code) {
  const source = String(code ?? '').trimEnd()
  if (source === '') return true
  // Postfix increment/decrement leaves a value before the slash, so this is division.
  if (/(?:\+\+|--)$/.test(source)) return false
  const last = source[source.length - 1]
  if ('([{,;:!=?&|+-*%^~>/'.includes(last)) return true
  if (last === ')' && endsWithControlHeader(source)) return true
  if (last === '}' && endsWithControlBlock(source)) return true
  const word = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(source)
  if (word === null || !REGEX_PREFIX_KEYWORDS.has(word[1])) return false
  return !keywordIsPropertyAtEnd(source, word)
}

/**
 * The exclusive end of one JS/TS regex literal starting at `start`, or -1 when this is not a complete
 * same-line literal. Escapes and character classes are honoured, so a `/` or backtick inside `/[...]/`
 * cannot close the literal or open a template; the following flags are included in the end.
 * @param line - one raw line
 * @param start - index of the opening `/`
 * @returns exclusive end index, or -1
 */
function regexLiteralEndOf(line, start) {
  const source = String(line ?? '')
  let index = start + 1
  let inClass = false
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (inClass) {
      if (char === ']') inClass = false
      index += 1
      continue
    }
    if (char === '[') {
      inClass = true
      index += 1
      continue
    }
    if (char === '/') {
      let end = index + 1
      while (end < source.length && /[A-Za-z]/.test(source[end])) end += 1
      return end
    }
    index += 1
  }
  return -1
}

/**
 * Remove comments from one line while keeping string literals, because `"default"` in a visibility
 * marker is code to this file, not a comment. A block comment carries over to the next line.
 *
 * JavaScript and TypeScript templates may span lines and contain `/*` as plain text. For those files
 * only, a backtick literal keeps its state across lines and its text is dropped like a comment, so a
 * `/*` inside the template never opens a block comment that would hide a later real export. A narrow
 * regex-literal boundary (an expression-start `/` followed by a same-line closing `/`) keeps a backtick
 * inside a regex such as `/`/` from being read as a template opener. The single quote characters still
 * follow the existing per-line rule; this is not a general language parser.
 * @param rawLine - one line of patch text, without its diff marker
 * @param state - `{ inBlockComment, inTemplate?, templateLiterals?, trailing? }`; updated in place
 * @returns the line without comments
 */
function stripComments(rawLine, state) {
  const line = String(rawLine ?? '')
  let out = ''
  let index = 0
  let quote = null
  const templateAware = state?.templateLiterals === true
  if (typeof state.trailing !== 'string') state.trailing = ''
  const appendFlow = (text) => {
    if (text !== '') state.trailing += text
  }
  const finishLine = () => {
    // Keep one bounded tail of real code tokens across lines. A control header, call or property access
    // may span line breaks, so a later slash is judged against the code before the break as well. The
    // line break itself stays visible, so a declaration after an ASI line break is not read as division.
    state.trailing = `${state.trailing}\n`.slice(-TRAILING_CONTEXT_LIMIT)
  }
  while (index < line.length) {
    if (state.inBlockComment) {
      const end = line.indexOf('*/', index)
      if (end < 0) {
        finishLine()
        return out
      }
      state.inBlockComment = false
      index = end + 2
      // Code may follow the closing marker on the same line; it still counts.
      continue
    }
    if (templateAware && state.inTemplate === true) {
      const char = line[index]
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '`') {
        state.inTemplate = false
        appendFlow('`')
        index += 1
        continue
      }
      index += 1
      continue
    }
    const char = line[index]
    if (quote !== null) {
      out += char
      appendFlow(char)
      if (char === '\\') {
        const escaped = line[index + 1] ?? ''
        out += escaped
        appendFlow(escaped)
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (templateAware && char === '`') {
      state.inTemplate = true
      appendFlow('`')
      index += 1
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      out += char
      appendFlow(char)
      index += 1
      continue
    }
    if (char === '/' && line[index + 1] === '/') break
    if (char === '/' && line[index + 1] === '*') {
      const end = line.indexOf('*/', index + 2)
      if (end < 0) {
        state.inBlockComment = true
        index = line.length
        continue
      }
      index = end + 2
      continue
    }
    if (templateAware && char === '/') {
      // A regex literal is a value, not code: dropping its body keeps a backtick or `/*` inside it from
      // opening a template/comment. The heuristic only accepts an expression-start slash with a
      // same-line closing slash, so ordinary division keeps its previous handling. The context is the
      // bounded code tail across lines, so a multi-line control header, call or property access keeps
      // its meaning when the slash follows a line break.
      if (regexCanStartAfter(state.trailing)) {
        const end = regexLiteralEndOf(line, index)
        if (end > index) {
          index = end
          appendFlow('0')
          continue
        }
      }
    }
    out += char
    appendFlow(char)
    index += 1
  }
  finishLine()
  return out
}

/**
 * The comment/template state at the first line of a hunk, read from the trusted file text before that
 * line. The existing line scanner does the reading, so no second comment parser is introduced; a hunk
 * that starts inside a long block comment whose opener lies outside the hunk context therefore does not
 * treat the comment body as code and does not raise a false layout/interface change on its own. A hunk
 * that starts inside a JavaScript/TypeScript multi-line template likewise resumes inside the template,
 * so a `/*` in its text cannot be mistaken for a block comment.
 * @param text - trusted old or new file text, or null when no trusted context is available
 * @param startLine - the 1-based line number where the hunk starts
 * @param options - `{ templateLiterals }`: enable cross-line template tracking for JS/TS files
 * @returns `{ inBlockComment, inTemplate, trailing }` before that line
 */
function commentOpenAtLine(text, startLine, { templateLiterals = false } = {}) {
  if (typeof text !== 'string' || !Number.isInteger(startLine) || startLine <= 1) {
    return { inBlockComment: false, inTemplate: false, trailing: '' }
  }
  const state = { inBlockComment: false, inTemplate: false, templateLiterals, trailing: '' }
  const lines = text.split(/\r?\n/)
  const limit = Math.min(startLine - 1, lines.length)
  for (let index = 0; index < limit; index += 1) stripComments(lines[index], state)
  return { inBlockComment: state.inBlockComment, inTemplate: state.inTemplate, trailing: state.trailing }
}

/** Replace the contents of string literals with spaces, keeping the length so indexes still line up. */
function maskStrings(text) {
  const source = String(text ?? '')
  let out = ''
  let quote = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      out += ' '
      if (char === '\\') {
        out += ' '
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      out += ' '
      continue
    }
    out += char
  }
  return out
}

/** The access modifier of one declaration, or an empty string when it has none. */
function accessOf(text) {
  const match = /\b(public|protected|internal|private)\b/.exec(String(text ?? ''))
  return match === null ? '' : match[1]
}

/**
 * Name of the function whose parameter list follows `prefixText`, or null when the text reads like a
 * call, a member access, a macro use or another statement. A declaration has something in front of
 * the name (a type, a modifier or an attribute); a bare `helper(` or `DECLARE_FIELD(` does not.
 * @param prefixText - the text before the opening parenthesis
 * @returns the function name, or null
 */
function paramListNameOf(prefixText) {
  let text = String(prefixText ?? '').trim()
  if (text === '') return null
  // C# attributes sit in front of the declaration: `[Attr(1)] public void Apply(`.
  text = text.replace(/^(?:\[[^\]]*\]\s*)+/, '').trim()
  if (text === '' || text.startsWith('[') || text.includes('#')) return null
  if (/=>/.test(text)) return null
  // A single `=` (not part of `==`, `>=`, `<=`, `!=` or `=>`) means an assignment, not a declaration.
  if (/(?:^|[^=<>!])=(?!=|>)/.test(text)) return null
  if (STATEMENT_PREFIX.test(text)) return null
  // `.` and `->` in front of the name mean a member call, not a declaration of this line.
  if (/\.|->/.test(text)) return null
  if (/[;{}]/.test(text)) return null
  const tokens = text.split(/\s+/).filter((token) => token !== '')
  if (tokens.length < 2) return null
  const match = /([A-Za-z_$][\w$]*)$/.exec(text)
  if (match === null) return null
  const name = match[1]
  return KEYWORDS.has(name) ? null : name
}

/**
 * Name of the function whose parameter list starts at the last `(` of `text`, when what comes before
 * it reads like a declaration. Calls, control keywords, assignments and member access are refused.
 * @param text - the text with the parameter list
 * @returns the function name, or null
 */
function signatureNameOf(text) {
  const source = String(text ?? '')
  const open = source.lastIndexOf('(')
  if (open < 0) return null
  return paramListNameOf(source.slice(0, open))
}

/** The names of the functions a declaration line defines or declares, if it names one. */
function functionNameOf(codeText) {
  const direct = definitionNameOf(codeText)
  if (direct !== null) return direct
  return signatureNameOf(codeText)
}

/**
 * Name of a function exported by a JavaScript line: `function foo(`, `const foo = (` or the two
 * CommonJS assignments. A plain export of a value is intentionally not a function name.
 * @param text - the declaration text
 * @returns the exported name, or null
 */
function exportedNameOf(text) {
  const source = String(text ?? '')
  const moduleFunction = /module\s*\.\s*exports\s*=\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(source)
  if (moduleFunction !== null) return moduleFunction[1]
  const named = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*$/.exec(source)
  if (named !== null) return named[1]
  const arrow = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(source)
  if (arrow !== null) return arrow[1]
  const member = /(?:^|[.\s])exports\s*\.\s*([A-Za-z_$][\w$]*)\s*=/.exec(source)
  if (member !== null) return member[1]
  return null
}

/** Whether one JavaScript line declares a function or a function value. */
function isFunctionExport(codeText) {
  const text = String(codeText ?? '')
  if (/\bfunction\b/.test(text)) return true
  if (/=>/.test(text)) return true
  return false
}

/** The nearest enclosing block that is part of an exported module surface, or null. */
function exportedBlockOf(scanner) {
  for (let index = scanner.blocks.length - 1; index >= 0; index -= 1) {
    const block = scanner.blocks[index]
    // Inside a function body the members have already been decided by the declaration of that function.
    if (block.kind === 'function') return null
    if (block.kind === 'namespace') continue
    if (block.exportLike === true) return block
  }
  return null
}

/**
 * Name of the method a declaration line inside an exported type declares. A field initializer
 * (`count = read()`), an object property value (`timeout: parseTimeout(25)`), a member chain or a
 * call statement has one of those characters in front of the parenthesis and is refused, so only a
 * real member signature is taken.
 * @param codeText - one changed line without its diff marker
 * @returns the method name, or null
 */
function methodNameOf(codeText) {
  const text = String(codeText ?? '').trim()
  const open = text.indexOf('(')
  if (open <= 0) return null
  const head = text.slice(0, open).trim()
  if (head === '' || /[=;{}()[\]<>:.@]/.test(head)) return null
  const match = /([A-Za-z_$][\w$]*)$/.exec(head)
  if (match === null) return null
  return KEYWORDS.has(match[1]) ? null : match[1]
}

/** Whether the scanner already opened a function body around the current line. A nested `try {` or
 * object literal inside that body keeps the function block further down the stack, so the whole
 * stack is checked. */
function inFunctionBlock(scanner) {
  return scanner.blocks.some((block) => block.kind === 'function')
}

/**
 * What one exported block is: a class/interface can carry method signatures, everything else is a
 * data surface whose members are all layout.
 * @param block - one block record from a scanner
 * @returns `'class'`, `'interface'`, `'object'` or null
 */
function surfaceKindOfBlock(block) {
  if (block === null || block === undefined) return null
  if (block.kind !== 'type') return 'object'
  if (block.typeWord === 'class' || block.typeWord === 'record') return 'class'
  if (block.typeWord === 'interface') return 'interface'
  return 'object'
}

/**
 * What kind of exported surface a hunk header names, or null when it names a function body. A
 * function header contains a parameter list or a function keyword, so it is never a data surface.
 * @param header - the text after the second `@@` of the hunk
 * @returns `'class'`, `'interface'`, `'type'`, `'object'` or null
 */
function hunkExportSurfaceOf(header) {
  const text = String(header ?? '').trim()
  if (text === '' || /\bfunction\b|=>/.test(text) || text.includes('(')) return null
  // `export default class`, `export abstract class` and `export declare class` are all classes.
  if (/\bexport\s+(?:(?:default|abstract|declare)\s+)*class\b/.test(text)) return 'class'
  if (/\bexport\s+(?:declare\s+)?interface\b/.test(text)) return 'interface'
  if (/\bexport\s+(?:declare\s+)?(?:const\s+)?(?:type|enum)\b/.test(text)) return 'type'
  if (/\bexport\s+default\s*\{/.test(text)) return 'object'
  if (/\bexport\s+\{/.test(text)) return 'object'
  // A TypeScript annotation may sit between the name and the object literal: `export const X: T = {`.
  if (/\bexport\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*\{/.test(text)) return 'object'
  if (/\bmodule\.exports\s*=\s*\{/.test(text)) return 'object'
  // A CommonJS named export object: `exports.CONFIG = {`.
  if (/\bexports\s*\.\s*[A-Za-z_$][\w$]*\s*=\s*\{/.test(text)) return 'object'
  return null
}

/**
 * The struct or interface a C# hunk header names, when the opening brace of that type is outside the
 * visible hunk context. A method header names no such type.
 * @param header - the text after the second `@@` of the hunk
 * @returns `'struct'`, `'interface'` or null
 */
function headerTypeOf(header) {
  const match = /\b(struct|interface)\b/.exec(String(header ?? ''))
  return match === null ? null : match[1]
}

/** A scanner state that follows blocks, multi-line parameter lists and trailing code context in one hunk. */
function newScanner() {
  return {
    inBlockComment: false,
    inTemplate: false,
    templateLiterals: false,
    trailing: '',
    buffer: '',
    blocks: [],
    signature: null,
    lastSignature: null
  }
}

/** One block opened by `{`, with what its header says it is. */
function blockOf(header, lastSignature) {
  const text = String(header ?? '').trim()
  const access = accessOf(text)
  // What the rest of the package needs to know about one opened block: a type or a namespace can be
  // exported, which makes every member line part of the interface.
  const exportLike = /\bexport\b/.test(text) || JS_MODULE_EXPORT.test(text) || JS_NAMED_EXPORT.test(text)
  // `class Foo : Base(1) {` scans a base constructor like a signature, but the block is still a
  // type, so the type word is checked first.
  const type = BLOCK_TYPE_WORD.exec(text)
  if (type !== null) return { kind: 'type', typeWord: type[1], access, exportLike, header: text }
  if (lastSignature !== null) {
    return {
      kind: 'function',
      name: lastSignature.name,
      exportName: lastSignature.exportName,
      exportLike: lastSignature.exportLike,
      access: lastSignature.access,
      header: text
    }
  }
  // `export const render = x => {` has no parameter list, so no signature was recorded; the arrow
  // still opens a function body.
  if (/=>\s*$/.test(text)) {
    const exportName = exportedNameOf(text)
    return { kind: 'function', name: exportName, exportName, exportLike, access, header: text }
  }
  if (/\bnamespace\b/.test(text)) return { kind: 'namespace', access, exportLike, header: text }
  return { kind: 'other', access, exportLike, header: text }
}

/** The nearest enclosing type block of a scanner, or null when the change is not inside one. */
function nearestTypeBlock(scanner) {
  for (let index = scanner.blocks.length - 1; index >= 0; index -= 1) {
    if (scanner.blocks[index].kind === 'type') return scanner.blocks[index]
  }
  return null
}

/**
 * Move one line through a scanner: remember open blocks and the multi-line parameter list that is in
 * progress, so a change on a later line still knows it sits inside a signature or a function body.
 * @param scanner - the scanner state of this side of the hunk
 * @param rawLine - the line, without its diff marker
 */
function advance(scanner, rawLine) {
  const code = stripComments(rawLine, scanner)
  const structure = maskStrings(code)
  for (let index = 0; index < structure.length; index += 1) {
    const char = structure[index]
    if (char === '(') {
      if (scanner.signature === null) {
        const prefix = scanner.buffer
        scanner.signature = {
          name: paramListNameOf(prefix),
          exportName: exportedNameOf(prefix),
          exportLike: /\bexport\b/.test(prefix) || JS_MODULE_EXPORT.test(prefix) || JS_NAMED_EXPORT.test(prefix),
          access: accessOf(prefix),
          depth: 0
        }
      }
      scanner.signature.depth += 1
      scanner.buffer += '('
      continue
    }
    if (char === ')') {
      if (scanner.signature !== null) {
        scanner.signature.depth -= 1
        if (scanner.signature.depth <= 0) {
          scanner.lastSignature = scanner.signature
          scanner.signature = null
        }
      }
      scanner.buffer += ')'
      continue
    }
    if (char === '{') {
      scanner.blocks.push(blockOf(scanner.buffer, scanner.lastSignature))
      scanner.buffer = ''
      scanner.lastSignature = null
      continue
    }
    if (char === '}') {
      scanner.blocks.pop()
      scanner.buffer = ''
      scanner.lastSignature = null
      continue
    }
    if (char === ';') {
      scanner.signature = null
      scanner.lastSignature = null
      scanner.buffer = ''
      continue
    }
    scanner.buffer += code[index] ?? ''
  }
  if (scanner.buffer.length > 800) scanner.buffer = scanner.buffer.slice(-800)
  if (scanner.buffer !== '' && structure.trim() !== '') scanner.buffer += ' '
}

/** The changed lines of one patch section, grouped by hunk, with the hunk's scope text. */
function patchHunks(section) {
  const hunks = []
  let current = null
  for (const rawLine of String(section?.text ?? '').split('\n')) {
    const line = stripCr(rawLine)
    const start = HUNK_START.exec(line)
    if (start !== null) {
      current = {
        header: start[5].trim(),
        oldStart: Number(start[1]),
        oldCount: start[2] === undefined ? 1 : Number(start[2]),
        newStart: Number(start[3]),
        newCount: start[4] === undefined ? 1 : Number(start[4]),
        lines: []
      }
      hunks.push(current)
      continue
    }
    if (current === null) continue
    if (line.startsWith('\\')) continue
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) current.lines.push({ kind: 'added', text: line.slice(1) })
    else if (line.startsWith('-')) current.lines.push({ kind: 'removed', text: line.slice(1) })
    else if (line.startsWith(' ')) current.lines.push({ kind: 'context', text: line.slice(1) })
  }
  return hunks
}

/**
 * Read the trusted old/new file text for every interface-candidate file a patch touches. The caller
 * supplies the readers (a snapshot/blob reader, the work tree, ...); missing sides stay null and the
 * scanner falls back to its hunk-local state, so a context that cannot be proved never invents one.
 * @param options - `{ patchText, readOld, readNew, includeRenames }`: the readers are async
 *   `(path) => string|null`; `includeRenames` also reads rename-only sections (old path from the old
 *   side, new path from the new side), which the V2 risk judge needs to confirm whether an internal
 *   JavaScript module has any public fact. The review-tier callers keep the old behavior.
 * @returns a Map of patch path to `{ old, new }`
 */
export async function interfaceTrustedFilesOf({ patchText, readOld, readNew, includeRenames = false } = {}) {
  const trusted = new Map()
  const { sections } = splitPatchSections(String(patchText ?? ''))
  for (const section of sections) {
    const path = String(section?.path ?? '')
    if (path === '') continue
    const renamed = includeRenames === true ? renamedPathsOf(section) : null
    const newCandidate = !TEST_PATH.test(path) && isInterfaceCandidate(path, extensionOf(path))
    const oldCandidate = renamed !== null && !TEST_PATH.test(renamed.from)
      && isInterfaceCandidate(renamed.from, extensionOf(renamed.from))
    if (!newCandidate && !oldCandidate) continue
    if (patchHunks(section).length === 0 && !(includeRenames === true && renamed !== null)) continue
    const oldPath = renamed !== null ? renamed.from : path
    let oldText = null
    let newText = null
    if (typeof readOld === 'function') {
      try {
        oldText = await readOld(oldPath)
      } catch {
        oldText = null
      }
    }
    if (typeof readNew === 'function') {
      try {
        newText = await readNew(path)
      } catch {
        newText = null
      }
    }
    if (typeof oldText === 'string' || typeof newText === 'string') {
      trusted.set(path, {
        old: typeof oldText === 'string' ? oldText : null,
        new: typeof newText === 'string' ? newText : null
      })
    }
  }
  return trusted
}

/** Export/public facts that make a JavaScript/TypeScript module path a public surface. */
const SCRIPT_PUBLIC_FACT = /\bexport\b|\bmodule\s*\.\s*exports\b|\bexports\s*(?:\.|\[)|\bObject\s*\.\s*defineProperty\s*\(\s*exports\b/

/**
 * Whether JavaScript/TypeScript source assigns or reads the CommonJS exports object through a real
 * static single- or double-quoted bracket key (`module['exports']`, `module["exports"]`). Comments,
 * templates and regex bodies were already removed by the caller; this scanner walks the remaining
 * code so a quoted string that merely contains the same text does not count, while whitespace and
 * comments around the bracket and key still do. The identifier has to be the module's own `module`
 * binding: reaching it as a property of another object (`data.module['exports']`, `data?.module` or
 * a member with a comment between the dot and the identifier) is an ordinary member and does not
 * count. A spread (`...module`) is not a property access.
 * @param code - comment-free code produced by `stripComments`
 * @returns true when a real `module['exports']` / `module["exports"]` access is present
 */
function hasStaticModuleExportsAccess(code) {
  const source = String(code ?? '')
  let quote = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (char !== 'm') continue
    if (index > 0 && /[A-Za-z0-9_$]/.test(source[index - 1])) continue
    if (isMemberModuleAccessAt(source, index)) continue
    if (!source.startsWith('module', index)) continue
    if (/[A-Za-z0-9_$]/.test(source[index + 6] ?? '')) continue
    let at = index + 6
    while (at < source.length && /\s/.test(source[at])) at += 1
    if (source[at] !== '[') continue
    at += 1
    while (at < source.length && /\s/.test(source[at])) at += 1
    const mark = source[at]
    if (mark !== "'" && mark !== '"') continue
    if (source.slice(at + 1, at + 8) !== 'exports' || source[at + 8] !== mark) continue
    at += 9
    while (at < source.length && /\s/.test(source[at])) at += 1
    if (source[at] === ']') return true
  }
  return false
}

/**
 * Whether the `module` identifier at one index is a property access on another object (`data.module`,
 * `data?.module`, `data . module`, or a member with a comment between the dot and the identifier).
 * Comments are already gone by the time the static scanner runs, so only whitespace can sit between
 * the dot and the identifier. A spread (`...module`) is not a property access.
 * @param source - comment-free code
 * @param index - index of the `m` that starts `module`
 * @returns true when the identifier is reached through a member access
 */
function isMemberModuleAccessAt(source, index) {
  let back = index - 1
  while (back >= 0 && /\s/.test(source[back])) back -= 1
  if (back < 0 || source[back] !== '.') return false
  let dots = 1
  while (back - dots >= 0 && source[back - dots] === '.') dots += 1
  return dots < 3
}

/**
 * Whether one JavaScript/TypeScript source carries an export or public fact. Comments, template bodies
 * and string bodies are removed with the same narrow scanner the review file uses, so a word in prose
 * cannot make an internal helper look public; an `export` keyword, CommonJS export or a real static
 * `module['exports']` / `module["exports"]` bracket access still counts.
 * @param text - trusted file text
 * @returns true when the code exposes anything outside the module
 */
function scriptHasPublicFacts(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  const state = { inBlockComment: false, inTemplate: false, templateLiterals: true, trailing: '' }
  let code = ''
  for (const line of text.split(/\r?\n/)) code += `${stripComments(line, state)}\n`
  return SCRIPT_PUBLIC_FACT.test(maskStrings(code)) || hasStaticModuleExportsAccess(code)
}

/**
 * Whether one rename is a pure internal JavaScript/TypeScript rename with no public fact on either
 * side. Only then may the V2 risk judge ignore the moved path; a header, declaration file, a script
 * that exports something, or a rename whose trusted contents cannot be read from both paths keeps the
 * old change (a missing side is unknown evidence, never an empty module).
 * @param options - `{ renamed, path, trusted }`; `trusted` holds `{ old, new }` read from both paths
 * @returns true when the rename carries no public interface evidence
 */
function internalScriptRenameOf({ renamed, path, trusted }) {
  if (renamed === null || isPlainObject(trusted) === false) return false
  const fromExtension = extensionOf(renamed.from)
  const toExtension = extensionOf(path)
  if (!SCRIPT_EXTENSIONS.has(fromExtension) || !SCRIPT_EXTENSIONS.has(toExtension)) return false
  if (isDeclarationFile(renamed.from) || isDeclarationFile(path)) return false
  if (typeof trusted.old !== 'string' || typeof trusted.new !== 'string') return false
  return !scriptHasPublicFacts(trusted.old) && !scriptHasPublicFacts(trusted.new)
}

/** A type or namespace keyword in a hunk header, wherever the modifiers sit. */
const HUNK_TYPE_WORD = /\b(?:class|struct|interface|enum|record|union|namespace)\b/

/** The function a hunk header names as the enclosing scope, when it names one. */
function hunkFunctionNameOf(header) {
  const text = String(header ?? '').trim()
  if (text === '') return null
  // A struct, class or namespace is not a function body, whatever modifiers stand in front of it
  // (`public struct Packet` and `typedef struct Widget` included).
  if (HUNK_TYPE_WORD.test(text)) return null
  // Without a parameter list the header cannot name a function, so the type name must not be
  // guessed from a bare `public struct Packet`.
  if (!text.includes('(')) return null
  // A declaration ending with `;` is a forward declaration, not the body a change sits in.
  if (text.endsWith(';')) return null
  const direct = definitionNameOf(text)
  if (direct !== null) return direct
  return signatureNameOf(text)
}

/** Judge one changed C or C++ header line: any code change counts, functions get their own name. */
function judgeHeaderLine({ codeText, scanner, header }) {
  // A macro use may look like a call; it is never a function declaration.
  if (/^\s*#/.test(codeText)) return { changed: true, untracked: true, label: '预处理宏' }
  // Body context comes first: a direct-initialization line inside a function body (`ScopedLock
  // guard(ctx);`) looks exactly like a declaration to the name reader. A hunk header may only
  // stand in for the body while no block was opened in the visible context.
  if (inFunctionBlock(scanner) || (scanner.blocks.length === 0 && hunkFunctionNameOf(header) !== null)) {
    return { changed: true, label: '函数体' }
  }
  const name = functionNameOf(codeText) ?? scanner.signature?.name ?? null
  if (name !== null) return { changed: true, interfaceName: name, label: '函数声明或内联函数' }
  return { changed: true, untracked: true, label: '结构体、字段、枚举、宏或类型定义' }
}

/** Judge one changed C or C++ source line: only explicit export markers count. */
function judgeSourceLine({ codeText }) {
  if (!C_EXPORT_MARKER.test(codeText)) return null
  const name = functionNameOf(codeText)
  if (name !== null) return { changed: true, interfaceName: name, label: '导出函数' }
  return { changed: true, label: '导出标记' }
}

/** Judge one changed shader line: layout, resource binding and variant changes count. */
function judgeShaderLine({ codeText, structure, header, scanner, extension }) {
  const inLayout = SHADER_LAYOUT_WORD.test(structure)
    || SHADER_LAYOUT_WORD.test(header)
    || scanner.blocks.some((block) => SHADER_LAYOUT_WORD.test(block.header ?? ''))
  if (inLayout) return { changed: true, untracked: true, label: '共享数据布局或资源绑定' }
  if (SHADER_VARIANT_DIRECTIVE.test(structure)) {
    return { changed: true, untracked: true, label: 'shader 变体或入口指令' }
  }
  if (inFunctionBlock(scanner)) return null
  const name = functionNameOf(codeText) ?? scanner.signature?.name ?? null
  if (SHADER_SHARED_EXTENSIONS.has(extension) && name !== null) {
    return { changed: true, interfaceName: name, label: '共享头文件里的函数签名' }
  }
  return null
}

/** Judge one changed C# line: public declarations and layout attributes count, method bodies do not. */
function judgeSharpLine({ codeText, structure, scanner, header }) {
  if (C_SHARP_LAYOUT_ATTRIBUTE.test(structure)) {
    return { changed: true, untracked: true, label: '布局或互操作特性' }
  }
  const signature = scanner.signature
  if (signature !== null && C_SHARP_PUBLIC_MODIFIER.test(signature.access)) {
    return { changed: true, interfaceName: signature.name, label: '公开方法的参数列表' }
  }
  if (C_SHARP_PUBLIC_MODIFIER.test(structure)) {
    // A type declaration is a layout change even when it carries a parameter list (`record Foo(int A)`).
    if (C_SHARP_TYPE_DECLARATION.test(structure)) {
      return { changed: true, untracked: true, label: '类型声明' }
    }
    const name = functionNameOf(codeText)
    if (name !== null) return { changed: true, interfaceName: name, label: '公开方法签名' }
    return { changed: true, untracked: true, label: '公开字段、属性或事件' }
  }
  const typeBlock = nearestTypeBlock(scanner)
  if (typeBlock !== null) {
    if (typeBlock.typeWord !== 'interface' && typeBlock.typeWord !== 'struct') return null
    // A method body opened inside this type makes the change implementation, not layout.
    if (inFunctionBlock(scanner)) return null
    const name = functionNameOf(codeText)
    if (name !== null) return { changed: true, interfaceName: name, label: '接口或结构体里的方法签名' }
    return { changed: true, untracked: true, label: '接口或结构体里的成员' }
  }
  // The opening brace of the type may be outside the visible hunk context; the hunk header still
  // names the struct or interface the change sits in, unless a method body is already open.
  if (inFunctionBlock(scanner) || headerTypeOf(header) === null || hunkFunctionNameOf(header) !== null) return null
  const name = functionNameOf(codeText)
  if (name !== null) return { changed: true, interfaceName: name, label: '接口或结构体里的方法签名' }
  return { changed: true, untracked: true, label: '接口或结构体里的成员' }
}

/**
 * One exported surface whose member line is being read. A class or interface can carry method
 * signatures; a data surface (export list, `module.exports` object, enum, type alias) is all layout.
 * @param codeText - one changed line without its diff marker
 * @param surfaceKind - `'class'`, `'interface'`, `'type'` or `'object'`
 * @param certain - true when the enclosing block is visible, so every member line belongs to it
 * @returns the judge result, or null when the line cannot be told apart from a method body
 */
function exportedSurfaceLine(codeText, surfaceKind, certain) {
  if (surfaceKind === 'class' || surfaceKind === 'interface') {
    const name = methodNameOf(codeText)
    if (name !== null) {
      // An interface has no method bodies, so a method name is always a declaration there. A class
      // header seen only in the hunk header may be hiding a method body, so the line has to look
      // like a signature start.
      if (surfaceKind === 'interface' || certain === true || /\{$/.test(String(codeText ?? '').trim())) {
        return { changed: true, interfaceName: name, label: '导出类型里的方法签名' }
      }
    }
  }
  // A class whose opening line is outside the visible hunk cannot be told apart from a method body.
  if (surfaceKind === 'class' && certain !== true) return null
  return { changed: true, untracked: true, label: '导出的接口、类型或整体导出' }
}

/** Judge one changed JavaScript or TypeScript line: only export declarations and signatures count. */
function judgeScriptLine({ codeText, structure, scanner, path, header }) {
  if (isDeclarationFile(path)) return { changed: true, untracked: true, label: '声明文件' }
  const signature = scanner.signature
  if (signature !== null && signature.exportLike === true) {
    return {
      changed: true,
      interfaceName: signature.exportName ?? signature.name,
      label: '导出的多行函数签名'
    }
  }
  // Inside a function body the statements are implementation, not the module surface.
  if (inFunctionBlock(scanner)) return null
  // A member line of an exported type or module surface carries no export keyword of its own.
  const exported = exportedBlockOf(scanner)
  if (exported !== null) return exportedSurfaceLine(codeText, surfaceKindOfBlock(exported), true)
  const moduleExport = JS_MODULE_EXPORT.test(structure)
  const namedExport = JS_NAMED_EXPORT.exec(structure)
  const exportKeyword = JS_EXPORT_KEYWORD.test(structure)
  if (!moduleExport && namedExport === null && !exportKeyword) {
    // The opening line of the exported block may sit outside the visible hunk; the hunk header still
    // names it, as long as it names a data surface and not a function body.
    const surfaceKind = hunkExportSurfaceOf(header)
    return surfaceKind === null ? null : exportedSurfaceLine(codeText, surfaceKind, false)
  }
  // An exported type declaration is a layout change, never a function of its own.
  if (/^\s*export\s+(?:type|interface|enum|class|namespace)\b/.test(structure)) {
    return { changed: true, untracked: true, label: '导出的类型或类' }
  }
  const name = functionNameOf(codeText) ?? exportedNameOf(codeText)
  if (isFunctionExport(codeText)) {
    // An anonymous export (`export default (x) => ...`) has no name to look up, so it cannot be
    // counted by callers and is a layout change on its own.
    if (name === null) return { changed: true, untracked: true, label: '导出的匿名函数' }
    if (moduleExport) return { changed: true, interfaceName: name, label: 'module.exports 导出的函数' }
    if (namedExport !== null) return { changed: true, interfaceName: namedExport[1], label: 'exports 导出的函数' }
    return { changed: true, interfaceName: name, label: '导出的函数签名' }
  }
  if (moduleExport) return { changed: true, untracked: true, label: 'module.exports 导出的内容' }
  if (namedExport !== null) return { changed: true, untracked: true, label: 'exports 导出的内容' }
  return { changed: true, untracked: true, label: '导出的常量、类型或类' }
}

/** Judge one changed line by the rule of its language; null means the line does not count. */
function judgeLine({ codeText, structure, header, scanner, extension, path }) {
  if (HEADER_EXTENSIONS.has(extension)) return judgeHeaderLine({ codeText, scanner, header })
  if (SOURCE_EXTENSIONS.has(extension)) return judgeSourceLine({ codeText })
  if (SHADER_EXTENSIONS.has(extension)) {
    return judgeShaderLine({ codeText, structure, header, scanner, extension })
  }
  if (extension === '.cs') return judgeSharpLine({ codeText, structure, scanner, header })
  if (isDeclarationFile(path) || SCRIPT_EXTENSIONS.has(extension)) {
    return judgeScriptLine({ codeText, structure, scanner, path, header })
  }
  if (CONTRACT_EXTENSIONS.has(extension)) {
    return { changed: true, untracked: true, label: '跨语言契约或布局文件' }
  }
  return null
}

/**
 * Read one patch section and collect what it changes: whether it touches an interface, the key
 * interface symbols it names and whether a layout change needs a full review on its own.
 * @param options - `{ section, path, extension }`
 * @returns `{ changed, untracked, symbols, truncated, labels }`
 */
function inspectSection({ section, path, extension, trusted = null }) {
  const outcome = { changed: false, untracked: false, symbols: [], truncated: false, labels: [] }
  const pushSymbol = (name) => {
    if (typeof name !== 'string' || name === '' || outcome.symbols.includes(name)) return
    if (outcome.symbols.length >= INTERFACE_SYMBOL_LIMIT) {
      outcome.truncated = true
      return
    }
    outcome.symbols.push(name)
  }
  const addLabel = (label) => {
    if (typeof label === 'string' && label !== '' && !outcome.labels.includes(label)) outcome.labels.push(label)
  }
  for (const hunk of patchHunks(section)) {
    const fresh = newScanner()
    const older = newScanner()
    const templateLiterals = SCRIPT_EXTENSIONS.has(extension)
    fresh.templateLiterals = templateLiterals
    older.templateLiterals = templateLiterals
    // A hunk may start in the middle of a long block comment whose opener is outside the hunk context.
    // The trusted file prefix decides whether that comment is already open; the hunk lines themselves
    // then advance the same scanner exactly as before. JS/TS template literals follow the same rule so
    // a template opened before the hunk cannot let a `/*` in its body look like a block comment.
    const oldState = commentOpenAtLine(trusted?.old, hunk.oldStart, { templateLiterals })
    const newState = commentOpenAtLine(trusted?.new, hunk.newStart, { templateLiterals })
    older.inBlockComment = oldState.inBlockComment
    older.inTemplate = oldState.inTemplate
    older.trailing = oldState.trailing
    fresh.inBlockComment = newState.inBlockComment
    fresh.inTemplate = newState.inTemplate
    fresh.trailing = newState.trailing
    for (const entry of hunk.lines) {
      if (entry.kind === 'context') {
        advance(fresh, entry.text)
        advance(older, entry.text)
        continue
      }
      const scanner = entry.kind === 'added' ? fresh : older
      const comments = {
        inBlockComment: scanner.inBlockComment,
        inTemplate: scanner.inTemplate,
        templateLiterals: scanner.templateLiterals,
        trailing: scanner.trailing
      }
      const codeText = stripComments(entry.text, comments)
      const structure = maskStrings(codeText)
      if (codeText.trim() === '') {
        advance(scanner, entry.text)
        continue
      }
      const verdict = judgeLine({ codeText, structure, header: hunk.header, scanner, extension, path })
      if (verdict !== null && verdict.changed === true) {
        outcome.changed = true
        const symbol = verdict.interfaceName !== undefined && verdict.interfaceName !== null
          ? verdict.interfaceName
          : null
        if (symbol !== null) pushSymbol(symbol)
        // A changed surface the name reader could not name would otherwise be masked by an ordinary
        // named symbol in the same round, so it counts as a layout change on its own.
        if (verdict.untracked === true || symbol === null) outcome.untracked = true
        addLabel(verdict.label)
      }
      advance(scanner, entry.text)
    }
  }
  return outcome
}

/**
 * The place name used in one reason sentence.
 * @param extension - the lower-cased extension of the changed file
 * @returns the Chinese place name
 */
function placeOf(extension) {
  if (HEADER_EXTENSIONS.has(extension)) return '头文件'
  if (SOURCE_EXTENSIONS.has(extension)) return '源文件'
  if (SHADER_EXTENSIONS.has(extension)) return 'shader 文件'
  if (extension === '.cs') return 'C# 文件'
  if (CONTRACT_EXTENSIONS.has(extension)) return '契约文件'
  return '文件'
}

/** One sentence saying what one section hit, for the package and the scope decision. */
function reasonOfSection({ path, extension, outcome }) {
  const names = outcome.symbols.length === 0 ? '' : `（${outcome.symbols.map((name) => `\`${name}\``).join('、')}）`
  return `${placeOf(extension)} \`${path}\` 改了${outcome.labels.join('、')}${names}`
}

/**
 * Judge whether a patch changes an interface other code depends on, and split the function names it
 * touches into the key interface ones and the ordinary internal ones. Test files, blank lines and
 * comments are skipped; layout changes that function callers cannot assess are marked apart.
 * @param patchText - patch text (a plain diff is enough)
 * @param options - `{ trustedFiles, requirePublicRenameFacts }`; the latter is the V2 risk judge: a
 *   rename-only JavaScript/TypeScript module without export/public facts does not count as an impact
 *   change, while public paths and real interface changes still do. The default stays the historical
 *   review-tier rule that every interface-candidate rename counts.
 * @returns `{ changed, reasons, symbols, interfaceSymbols, nonInterfaceSymbols, untrackedLayoutChange,
 *   interfaceSymbolsTruncated }`
 */
export function detectInterfaceChange(patchText, { trustedFiles = null, requirePublicRenameFacts = false } = {}) {
  const { preamble, sections } = splitPatchSections(String(patchText ?? ''))
  const trustedOf = (path) => {
    if (trustedFiles === null || trustedFiles === undefined) return null
    if (trustedFiles instanceof Map) return trustedFiles.get(path) ?? null
    return isPlainObject(trustedFiles) ? (trustedFiles[path] ?? null) : null
  }
  const reasons = []
  const interfaceSymbols = []
  const productionText = preamble + sections
    .filter((section) => !TEST_PATH.test(String(section?.path ?? '')))
    .map((section) => section.text)
    .join('')
  let truncated = false
  let untrackedLayoutChange = false
  const pushSymbol = (name) => {
    if (typeof name !== 'string' || name === '' || interfaceSymbols.includes(name)) return
    if (interfaceSymbols.length >= INTERFACE_SYMBOL_LIMIT) {
      truncated = true
      return
    }
    interfaceSymbols.push(name)
  }
  for (const section of sections) {
    const path = String(section?.path ?? '')
    if (path === '') continue
    const renamed = renamedPathsOf(section)
    const extension = extensionOf(path)
    // A caller may key trusted rename evidence by either side's path; V2 rename judgement reads the
    // new path first (as interfaceTrustedFilesOf stores it) and falls back to the old path.
    const sectionTrusted = trustedOf(path)
      ?? (requirePublicRenameFacts === true && renamed !== null ? trustedOf(renamed.from) : null)
    // A file that only moved still breaks every consumer of its old path. A 100% rename has rename
    // metadata and no hunk at all, so the line scanner below would see nothing; the public header (or
    // the file it became) decides on its own.
    const oldCandidate = renamed !== null && !TEST_PATH.test(renamed.from)
      && isInterfaceCandidate(renamed.from, extensionOf(renamed.from))
    // A rename out of the product tree leaves a public path behind even when its new name looks like a
    // plain test file: the test skip below used to hide exactly this case, so it is decided first.
    if (renamed !== null && TEST_PATH.test(path) && oldCandidate) {
      const internal = requirePublicRenameFacts === true
        && internalScriptRenameOf({ renamed, path, trusted: sectionTrusted })
      if (!internal) {
        reasons.push(`文件 \`${renamed.from}\` 改名为 \`${renamed.to}\`（移出了产品目录），旧路径的调用方会失效`)
      }
      continue
    }
    // A test may call a public function, but changing a test changes no interface other code uses.
    if (TEST_PATH.test(path)) continue
    const newCandidate = isInterfaceCandidate(path, extension)
    // A rename can carry both a moved path and edited content: the candidate check takes either path, and
    // the line scan below still runs so the symbols of an edited header are not lost.
    if (!newCandidate && !oldCandidate) continue
    const outcome = inspectSection({ section, path, extension, trusted: sectionTrusted })
    if (!outcome.changed) {
      if (renamed !== null && (oldCandidate || newCandidate)) {
        const internal = requirePublicRenameFacts === true
          && internalScriptRenameOf({ renamed, path, trusted: sectionTrusted })
        if (!internal) {
          reasons.push(`文件 \`${renamed.from}\` 改名为 \`${renamed.to}\`，旧路径的调用方会失效`)
        }
      }
      continue
    }
    if (outcome.untracked) untrackedLayoutChange = true
    if (outcome.truncated) truncated = true
    for (const name of outcome.symbols) pushSymbol(name)
    reasons.push(reasonOfSection({ path, extension, outcome }))
  }
  // A helper in a test file is not an internal symbol of the product: it is left out so it cannot
  // take one of the bounded lookup slots away from a real function.
  const fromPatch = symbolsFromPatch(productionText)
  const nonInterfaceSymbols = fromPatch.filter((name) => !interfaceSymbols.includes(name))
  return {
    changed: reasons.length > 0,
    reasons,
    // The key interface names go first so a bounded lookup spends its slots on them.
    symbols: [...interfaceSymbols, ...nonInterfaceSymbols],
    interfaceSymbols,
    nonInterfaceSymbols,
    untrackedLayoutChange,
    interfaceSymbolsTruncated: truncated
  }
}

/**
 * Render the increment-only review package of one round.
 * @param options - `{ module, slice, partId, round, focus, incrementText, patchStats, patchPath,
 *   checkRecord, callers, previousIssues, interfaceChange, reason, standardPath, commonPath, commonRules,
 *   inlineRules, tierInfo, profiles, files }`; `tierInfo` is `{ tier, baseTier, reason }` of the round; `standardPath` is the review standard the user configured, so this
 *   package names the same file as the task book, `profiles` are the `codeProfiles` rules in force,
 *   `files` the changed files the language standards are resolved from, and `commonRules` / `inlineRules`
 *   the parsed rules of the round, which are inlined here exactly as in the full package. The new
 *   protocol (`reviewFlow: 2`) also adds the root-cause packages of the previous round and the frozen
 *   acceptance cases; `frozenCases` is that frozen list, each `{ id?, input, expected, test? }`
 *   `adviceVersion: 2` is the server-issued patchless format of this round: the previous root-cause
 *   packages print no guidance level; absent keeps the old package.
 * @returns `{ text, questions }`; an increment round asks no checklist questions
 */
export function renderIncrementPackage({
  module, slice, partId, round, focus, incrementText, patchStats, patchPath, checkRecord,
  callers, previousIssues, closedIssues, interfaceChange, reason, standardPath, standardExists, pluginRoot,
  commonPath, commonRules, inlineRules, tierInfo, profiles, files, humanPatch, profileScope,
  reviewFlow, frozenCases, delivery = null, adviceVersion
} = {}) {
  const changedFiles = (Array.isArray(patchStats?.files) ? patchStats.files : []).map((file) => String(file?.path ?? ''))
  const inline = inlineRulesOrNull(inlineRules)
  // The same server-issued version decides the increment package's root-cause view as the full one.
  const patchless = packAdviceFormatOf({ adviceVersion, reviewFlow }).patchless
  // Only the files of this round count: a standard that was hit in an earlier round and not touched
  // again is not what this round is judged by.
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : changedFiles,
    scope: Array.isArray(profileScope) ? profileScope : (Array.isArray(slice?.scope) ? slice.scope : []),
    pluginRoot,
    focus
  })
  const interfaceText = interfaceChange?.changed === true
    ? [
      `结论：接口可能变了。命中的规则：${(interfaceChange.reasons ?? []).join('；')}。`,
      `关键接口函数：${(Array.isArray(interfaceChange.interfaceSymbols) ? interfaceChange.interfaceSymbols : []).length === 0
        ? '（没有提取到可以查调用方的函数）'
        : interfaceChange.interfaceSymbols.map((name) => `\`${name}\``).join('、')}`,
      `只能靠调用方以外方式确认影响面的共享布局或类型改动：${interfaceChange.untrackedLayoutChange === true ? '有' : '没有'}`,
      ...(interfaceChange.interfaceSymbolsTruncated === true
        ? ['关键接口函数已有 20 个，清单可能没列全。']
        : []),
      `升级判断：${String(reason ?? '')}`
    ]
    : ['结论：没有看出接口变化。', `升级判断：${String(reason ?? '')}`]
  // The rule block of an increment round is the same self-contained set the full package inlines: the
  // Reviewer of this round has a fresh context and must not have to load the earlier package's rules.
  const ruleSection = inline === null
    ? [
      '## 6. 审查规则',
      '',
      ...standardRuleLines({ standardPath, standardExists, pluginRoot, profiles: languageProfiles }),
      ''
    ]
    : [
      '## 6. 审查规则（本轮已内联）',
      '',
      '下面这些规则就是这一轮的判据，已经内联好；其余标准文档原文按任务书给的路径和这一轮档位的口径查阅，参考关注要点按需作答。',
      '',
      ...inlineRuleLines({ inlineRules, commonRules, commonPath, prefix: '6', tierInfo })
    ]
  // The same product-first view as the full package, applied to the human-review increment only. The
  // archived machine and human patches are written elsewhere from their own bytes and are never touched
  // here; an unreliable UTF-8 preview is not classified.
  const fullIncrement = String(incrementText ?? '')
  const classified = fullIncrement.trim() !== '' && humanPatch?.previewReliable !== false
  const archivedIncrementPath = String(patchPath ?? humanPatch?.path ?? '')
  const material = classified
    ? reviewMaterial(fullIncrement, { focus, patchPath: archivedIncrementPath })
    : null
  const archive = archivedIncrementPath === '' ? '归档 patch' : `\`${archivedIncrementPath}\``
  // The same product-first size limit and context folding as the full package: ordinary tests are
  // summarised, so only the product and the kept verification material are inline.
  const shownIncrement = classified ? material.primary : fullIncrement
  const productPaths = classified
    ? material.sections.filter((section) => section.kind === 'product').map((section) => section.path)
    : []
  const previewIncrement = classified
    ? foldProductContext(material.primary, { productPaths, patchPath: archivedIncrementPath })
    : fullIncrement
  const patchSection = humanPatch?.previewReliable === false
    ? [`patch 含不能用 UTF-8 可靠显示的字节，内联预览已省略。请按源文件编码读取原字节人审 patch：\`${String(patchPath ?? humanPatch?.path ?? '')}\`；人审 patch 指纹：${String(humanPatch?.sha256 ?? '')}。`]
    : shownIncrement.length > MAX_PATCH_CHARS
      ? [`patch 太长（超过 ${MAX_PATCH_CHARS} 字符），完整内容在：${archive}。普通测试已只给摘要，不必读归档里的普通测试；按文件分段读产品与完整保留的验证材料即可。`]
      : classified && shownIncrement.trim() === ''
        ? [`本轮增量全部按普通验证材料摘要，完整内容在：${archive}，需要时按需打开。`]
        : ['~~~diff', previewIncrement.trimEnd(), '~~~']
  const materialSection = material === null || material.summary === ''
    ? []
    : ['### 2.1 验证材料分类', '', ...material.summary.split('\n'), '']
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
      ...(reviewFlow === 2 ? convergenceRepairSection(previousIssues, { patchless }) : []),
      ...(reviewFlow === 2 ? frozenCaseSection(frozenCases) : []),
      // Like the full package, a delivery-protocol increment round shows the decisions in force for this
      // Slice: after an approved contract decision the Reviewer must see the new agreement even when it
      // only reads the increment. Old-generation increment packages keep their exact section layout.
      ...(isPlainObject(delivery)
        ? ['- 和这一段有关的决定：', ...decisionLines(module, slice), '']
        : []),
      ...historyLines(closedIssues, { reviewFlow }),
      ...deliveryRequirementLines(delivery, { heading: '### 1.1' }),
      '## 2. 这一轮的增量（产品与保留风险文件带整函数上下文；未改长段已折叠，原文在归档）',
      '',
      ...humanPatchLines(humanPatch),
      ...(isPlainObject(humanPatch) ? [''] : []),
      ...patchSection,
      '',
      ...materialSection,
      '### 增量改动文件',
      '',
      ...table(['文件', '增加行', '删除行'], fileRows(patchStats), '（没有改动文件）'),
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
      `- 检查结论：${checkConclusionText(checkRecord)}`,
      ...(Array.isArray(checkRecord?.failures) && checkRecord.failures.length > 0
        ? checkRecord.failures.map((failure) => `- 没通过的原因：${String(failure)}`)
        : []),
      '',
      ...table(['种类', '名字', '命令', '退出码', '耗时', '日志'], verificationRows(checkRecord?.verifications), '（没有编译或测试记录）'),
      '',
      ...ruleSection,
      '- 只审这一轮的增量和它的调用方，不要重读全量 patch。',
      '- 上一轮每个编号逐条给状态；新问题按上面的规则报（🔴 必须写触发路径，写不出就写成疑问；必须修的三类不论级别都要报；"明确不追求"的不报）。',
      ...(reviewFlow === 2
        ? ['- 只核对同一根因是否收敛和它的直接回归；新发现的初审遗漏进待办，只有严重回归、硬约束、核心验收或重大风险才例外升成本次阻塞。']
        : []),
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
