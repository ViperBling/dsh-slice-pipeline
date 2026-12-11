/**
 * Stage report for one Slice: what the Tasker says it did, plus the evidence the plugin collected.
 * The report is written once at the report step and never read back; the module document stays the
 * source of state.
 */

import { DEFAULT_PLAIN_WORDS } from '../config.js'
import { waiverCountTextOf, waiverSummaryOf } from './module-doc.js'

/** Jargon that makes a report hard to read; scanned only in the prose sections. */
export const PLAIN_WORDS = DEFAULT_PLAIN_WORDS

/** One table cell: a single line with pipes escaped so the table stays a table. */
function cell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '\\|')
  return text === '' ? ' ' : text
}

/** A table row followed by the header separator, or a one-row placeholder. */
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
  return lines.join('\n')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether a word is plain ASCII (matched as a whole word) or Chinese (matched as a substring). */
function isAsciiWord(word) {
  return /^[A-Za-z0-9]+$/.test(word)
}

/**
 * Fence state after one line: a line that opens or closes a ``` block flips it, any other line
 * leaves it as it was.
 * @param line - one line of the text
 * @param inside - whether the previous lines were inside a fence
 * @returns whether the following lines are inside a fence
 */
function fenceStateOf(line, inside) {
  return line.trimStart().startsWith('```') ? !inside : inside
}

/**
 * Find jargon words in a report text. Chinese words match literally; English words match as whole
 * words and ignore case. Inline code and fenced code blocks are cut out before the scan: an action
 * name or a path written as code is not jargon, and flagging it would be advice nobody can follow.
 * @param text - report text
 * @param words - word list to scan for; defaults to the shipped list
 * @returns `Array<{ line: number, word: string }>` with 1-based line numbers
 */
export function findPlainWordHits(text, words = DEFAULT_PLAIN_WORDS) {
  const list = (Array.isArray(words) ? words : DEFAULT_PLAIN_WORDS)
    .filter((word) => typeof word === 'string' && word !== '')
  const hits = []
  const ascii = list.filter(isAsciiWord)
    .map((word) => ({ word, pattern: new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i') }))
  const literal = list.filter((word) => !isAsciiWord(word))
  let fenced = false
  String(text ?? '').split('\n').forEach((rawLine, index) => {
    const wasFenced = fenced
    fenced = fenceStateOf(rawLine, fenced)
    if (wasFenced || fenced) return
    const line = rawLine.replace(/`[^`]*`/g, '')
    for (const { word, pattern } of ascii) {
      if (pattern.test(line)) hits.push({ line: index + 1, word })
    }
    for (const word of literal) {
      if (line.includes(word)) hits.push({ line: index + 1, word })
    }
  })
  return hits
}

/** Human-readable duration, e.g. `9.1 秒`. */
function durationText(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return ' '
  return `${(durationMs / 1000).toFixed(1)} 秒`
}

/** Who ran a command: the plugin runs its own items, the Lead or the user brings external ones. */
function actorText(by) {
  if (by === 'plugin') return '插件'
  if (by === 'lead') return 'Lead 转交'
  if (by === 'user') return '你手动'
  return 'Tasker'
}

/** What the exit-code column says for one evidence record. */
function exitText(record) {
  if (record?.cancelled === true) return '被停止'
  if (record?.timedOut === true) return '超时'
  if (record?.exitCode !== null && record?.exitCode !== undefined) return String(record.exitCode)
  if (typeof record?.passed === 'boolean') return record.passed ? '通过' : '没通过'
  return ' '
}

/** Table rows for the evidence section; only build and test records belong there. */
function evidenceRows(verifications) {
  return (Array.isArray(verifications) ? verifications : [])
    .filter((record) => record?.kind === 'build' || record?.kind === 'test')
    .map((record) => {
      const kind = record?.kind === 'build' ? '编译' : '测试'
      const check = Number.isInteger(record?.check) ? `第 ${record.check} 次检查` : '检查'
      const title = `${kind}「${String(record?.name ?? '')}」${check}`
      return `| ${cell(title)} | ${cell(record?.command)} | ${cell(exitText(record))} | ${cell(durationText(record?.durationMs))} | ${cell(actorText(record?.by))} | ${cell(record?.logPath)} |`
    })
}

/** Picture evidence: screenshots and captures, with their caption and copied files. */
function pictureLines(verifications) {
  const pictures = (Array.isArray(verifications) ? verifications : [])
    .filter((record) => record?.kind === 'screenshot' || record?.kind === 'capture')
  if (pictures.length === 0) return ['（没有画面证据）']
  return pictures.flatMap((record) => [
    `- ${record?.kind === 'capture' ? '抓帧' : '截图'}（${actorText(record?.by)}）：${String(record?.caption ?? '')}`,
    ...(Array.isArray(record?.files) ? record.files.map((file) => `  - \`${String(file)}\``) : [])
  ])
}

/**
 * Who gave one piece of evidence and what they said about it, for the records whose source matters
 * but whose row in the evidence table cannot carry it.
 */
function sourceNotes(verifications) {
  const lines = []
  for (const record of Array.isArray(verifications) ? verifications : []) {
    if (record?.kind !== 'build' && record?.kind !== 'test') continue
    const quote = typeof record?.userQuote === 'string' ? record.userQuote.trim() : ''
    const source = typeof record?.source === 'string' ? record.source.trim() : ''
    if (quote === '' && source === '') continue
    const kind = record.kind === 'build' ? '编译' : '测试'
    const who = actorText(record?.by)
    const parts = []
    if (quote !== '') parts.push(`原话：「${quote}」`)
    if (source !== '') parts.push(`来源：${source}`)
    lines.push(`- ${kind}「${String(record?.name ?? '')}」（${who}）：${parts.join('；')}`)
  }
  return lines
}

/**
 * Evidence the Lead or the user reported by hand: who gave it, what it shows, where it came from and
 * what they said. The source is part of the record, so it is part of the report.
 */
function manualLines(verifications) {
  const records = (Array.isArray(verifications) ? verifications : [])
    .filter((record) => record?.kind === 'manual')
  if (records.length === 0) return ['（没有手动证据）']
  return records.flatMap((record) => {
    const lines = [`- ${actorText(record?.by)}：${String(record?.caption ?? record?.summary ?? '')}`]
    const quote = typeof record?.userQuote === 'string' ? record.userQuote.trim() : ''
    const source = typeof record?.source === 'string' ? record.source.trim() : ''
    if (quote !== '') lines.push(`  - 原话：「${quote}」`)
    if (source !== '') lines.push(`  - 来源：${source}`)
    return lines
  })
}

/** Asset requests the Tasker could not handle itself. */
/**
 * What the Tasker claimed for each numbered requirement, in its own words.
 *
 * The places were checked against the snapshot of the check this report is about, so they name a real
 * file that really changed; the verification text is the Tasker's own report and the plugin did not
 * verify each line of it. This stays a separate appendix so nobody confuses it with the compile and test
 * evidence the plugin ran itself.
 * @param options - `{ slice, requirementEvidence }`
 * @returns the Markdown lines, empty when the design carries no numbered requirement
 */
function requirementEvidenceAppendix({ slice, requirementEvidence, requirementPart } = {}) {
  const requirements = Array.isArray(slice?.design?.requirements) ? slice.design.requirements : []
  if (requirements.length === 0) return []
  const items = Array.isArray(requirementEvidence) ? requirementEvidence : []
  const lines = [
    '## 附：按编号交的要求证据',
    '',
    '只有这一轮检查真的核对过的编号在这里；每一行的位置由插件对着那次检查的快照核对过。'
      + '验证那一列是 Tasker 自己写的，插件没有逐条复核，也不和上面插件跑的编译测试对应。',
    ''
  ]
  if (typeof requirementPart === 'string' && requirementPart !== '') {
    lines.push(`核对的是这一段：\`${requirementPart}\`。`, '')
  }
  if (items.length === 0) {
    // An empty list is the truth for a part with nothing due: inventing an empty proof would be worse.
    lines.push('这一段没有到期要求，所以这一轮没有要逐条举证的记录。', '')
    return lines
  }
  const byId = new Map(requirements.map((item) => [String(item?.id ?? ''), item]))
  const rows = items.map((item) => {
    const requirement = byId.get(String(item?.id ?? ''))
    const places = (Array.isArray(item?.locations) ? item.locations : [])
      .map((place) => {
        const kind = place?.kind === 'changed' ? '这次改过' : '靠现成代码满足'
        const line = Number.isSafeInteger(place?.line) ? ` 第 ${place.line} 行` : ''
        return `${String(place?.path ?? '')}（${kind}${line}）`
      })
      .join('；')
    return `| ${cell(item?.id)} | ${cell(requirement?.expected)} | ${cell(places)} `
      + `| ${cell(item?.verification)} | ${cell(item?.equivalent ?? '')} |`
  })
  lines.push(
    table(['编号', '要做到', '位置（插件核对过）', '验证（Tasker 申报）', '等价实现（Tasker 申报）'], rows, '（没有记录）'),
    ''
  )
  return lines
}

function assetRequestLines(assetRequests) {
  const list = Array.isArray(assetRequests) ? assetRequests : []
  if (list.length === 0) return ['（没有）']
  return list.map((item) => `- ${Array.isArray(item?.paths) ? item.paths.join('、') : '（没说路径）'}：${String(item?.reason ?? '')}`)
}

/**
 * What the plugin itself found while checking, kept apart from what the Tasker declared: these lines
 * come from the machine check of one round, so they are the plugin's own evidence, not a claim.
 */
function pluginFindingLines(checkNumber, metaHints) {
  const hints = (Array.isArray(metaHints) ? metaHints : []).filter((hint) => String(hint ?? '').trim() !== '')
  if (hints.length === 0) return []
  return [
    '## 附：插件检查发现的问题',
    '',
    `下面这些是插件在${checkNumber}里自己看着磁盘核对出来的，不是 Tasker 申报：`,
    '',
    ...hints.map((hint) => `- ${String(hint)}`),
    ''
  ]
}

/** Include-rule exceptions the Tasker declared, with the places the check let through because of them. */
function includeExceptionLines(results, check) {
  const list = Array.isArray(results?.includeExceptions) ? results.includeExceptions : []
  const excepted = Array.isArray(check?.include?.excepted) ? check.include.excepted : []
  const lines = list.length === 0
    ? ['（没有申报例外）']
    : list.map((item) => `- \`${String(item?.file ?? '')}\`：${String(item?.reason ?? '')}`)
  if (excepted.length > 0) {
    lines.push('', '因为上面这些理由被放过的地方：')
    for (const entry of excepted) {
      const where = Number.isInteger(entry?.line) ? ` 第 ${entry.line} 行` : ''
      const why = String(entry?.message ?? '').trim()
      lines.push(`- \`${String(entry?.file ?? '')}\`${where}${why === '' ? '' : `：${why}`}`)
    }
  } else if (list.length > 0) {
    lines.push('', '这次检查没有被这些理由放过的问题。')
  }
  return lines
}

/** Table rows for the changed-files section. */
function fileRows(patchStats) {
  const files = Array.isArray(patchStats?.files) ? patchStats.files : []
  return files.map((file) => `| ${cell(file?.path)} | ${cell(file?.added)} | ${cell(file?.removed)} |`)
}

/** One report section: heading, blank line, prose. */
function proseSection(title, text) {
  const body = String(text ?? '').trim()
  return [`## ${title}`, '', body === '' ? '（没有写）' : body, '']
}

/** Chinese severity name used by the review appendix. */
function severityText(severity) {
  if (severity === 'red') return '🔴'
  if (severity === 'yellow') return '🟡'
  if (severity === 'green') return '🟢'
  return '疑问'
}

/** Chinese outcome name used by the review appendix. */
function outcomeText(outcome) {
  const names = {
    fixed: '修了',
    'refute-accepted': '反驳成立',
    'user-rejected': '你否决了',
    backlog: '转待办',
    'report-only': '没修，写进报告',
    'claimed-fixed': 'Tasker 说修了，还没复审',
    'refuted-by-verify': '实测驳回（复现不了）',
    invalidated: '作废（那次检查后来判为没通过）'
  }
  return names[outcome] ?? (outcome === null || outcome === undefined ? '没定' : String(outcome))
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
 * What the outcome of one issue rests on. A conclusion without the evidence behind it cannot be checked
 * by the reader, so the report prints what the Lead actually ran, then the Reviewer's last verdict, and
 * finally the reason the earlier fix did not close the hole.
 *
 * The ending decides which of the two it is: a problem thrown out by a run is proved by what that run
 * printed, while a `fixed` one is proved by the round that closed it. Reading `verifyEvidence` first
 * would print "input X crashes" under a `fixed` outcome for as long as the issue is in the report.
 * @param issue - one stored issue
 * @returns one sentence, or an empty string when the record holds no reason
 */
function outcomeBasis(issue) {
  const verify = typeof issue?.verifyEvidence === 'string' ? issue.verifyEvidence.trim() : ''
  const whyNotClosed = typeof issue?.whyNotClosed === 'string' ? issue.whyNotClosed.trim() : ''
  if (issue?.outcome === 'refuted-by-verify') {
    const used = verify !== '' ? verify : lastVerdictEvidenceOf(issue)
    if (used !== '') return `实测证据：${used}`
    return whyNotClosed
  }
  const closing = closingVerdictEvidenceOf(issue)
  if (closing !== '') return `复审证据：${closing}`
  if (verify !== '') return `实测证据：${verify}`
  const last = lastVerdictEvidenceOf(issue)
  if (last !== '') return `复审证据：${last}`
  return whyNotClosed
}

/** One row per review round. */
function reviewRows(reviews) {
  return (Array.isArray(reviews) ? reviews : []).map((review) => {
    const counts = review?.counts ?? {}
    const number = (value) => String(Number.isInteger(value) ? value : 0)
    return `| ${cell(review?.part)} | ${cell(review?.round)} | ${cell(review?.scope === 'increment' ? '只审增量' : '全量')} | ${cell(review?.tier)} | ${number(counts.red)} | ${number(counts.mustFix)} | ${number(counts.yellow)} | ${number(counts.green)} | ${number(counts.question)} |`
  })
}

/** One row per issue. */
function issueRows(issues) {
  return (Array.isArray(issues) ? issues : []).map((issue) => (
    `| ${cell(issue?.id)} | ${cell(severityText(issue?.severity))} | ${cell(issue?.issue)} | ${cell(outcomeText(issue?.outcome))} | ${cell(outcomeBasis(issue))} |`
  ))
}

/**
 * The rounds where the external CLI ran below the reasoning effort the settings named, with the reason the
 * plugin recorded at dispatch time. Only a round that carries such a note is printed; every other report
 * keeps exactly the content it had, including the ones written before the note existed.
 * @param reviews - the review rounds of the Slice
 * @returns Markdown lines, empty when no round carries a note
 */
function effortNoteLines(reviews) {
  const noted = (Array.isArray(reviews) ? reviews : [])
    .filter((review) => typeof review?.effortNote === 'string' && review.effortNote.trim() !== '')
  if (noted.length === 0) return []
  return [
    '外部 Reviewer 的推理档位说明：',
    '',
    ...noted.map((review) => {
      const registered = typeof review?.dispatch?.effortLevel === 'string' ? review.dispatch.effortLevel : ''
      const effort = registered === '' ? '（没有登记值）' : `\`${registered}\``
      // The part and the round together identify the row of the review table above; a round number alone
      // repeats across the parts of one Slice and cannot be paired with its record.
      return `- ${cell(review?.part)} 第 ${String(review?.round ?? '')} 轮：实际按 ${effort} 派发；`
        + `${String(review.effortNote).trim()}`
    }),
    ''
  ]
}

/** Numbered lines for the issues a predicate selects. */
function listedIssues(issues, predicate) {
  const list = (Array.isArray(issues) ? issues : []).filter(predicate)
  return list.length === 0 ? ['（没有）'] : list.map((issue) => `- ${String(issue.id)}（${severityText(issue.severity)}）：${String(issue.issue)}`)
}

/**
 * The review appendix of a stage report: one line per round, every issue with its outcome, and the
 * un-fixed problems and questions listed on their own.
 * @param options - `{ reviews, issues }`
 * @returns the Markdown lines
 */
export function renderReviewAppendix({ reviews, issues } = {}) {
  const list = Array.isArray(issues) ? issues : []
  const unfixed = (issue) => issue?.question !== true
    && issue?.status === 'open'
  const questions = (issue) => issue?.question === true
  return [
    '## 附：审查结果',
    '',
    table(['段', '轮次', '范围', '档位', '🔴', '必须修', '🟡', '🟢', '疑问'], reviewRows(reviews), '（没有审查记录）'),
    '',
    ...effortNoteLines(reviews),
    '问题清单：',
    '',
    table(['编号', '级别', '问题', '结局', '依据'], issueRows(list), '（没有问题）'),
    '',
    '没修的问题：',
    '',
    ...listedIssues(list, unfixed),
    '',
    '疑问（不触发修复）：',
    '',
    ...listedIssues(list, questions),
    ''
  ]
}

/**
 * The design-waiver appendix of a stage report. It never stands in for the evidence sections: a waived
 * Slice still went through the same design validation, baseline snapshot, check and review.
 * @param options - `{ module, slice }`
 * @returns the Markdown lines
 */
function waiverAppendix({ module, slice } = {}) {
  const summary = waiverSummaryOf(module)
  const lines = [
    '## 附：设计豁免',
    '',
    `${waiverCountTextOf(summary)}。`,
    ''
  ]
  if (slice?.waiver?.byUser !== true) {
    lines.push('本片未豁免 Designer，按完整设计流程执行。', '')
    return lines
  }
  if (slice.waiver.source === 'module' && typeof slice.waiver.moduleWaiverId === 'string') {
    lines.push(`本片的豁免方式：引用模块豁免 ${slice.waiver.moduleWaiverId}（决定 ${String(slice.waiver.decisionId ?? '')}）。`)
  } else {
    lines.push('本片的豁免方式：逐片豁免。')
  }
  lines.push(
    `用户原话：「${String(slice.waiver.quote ?? '')}」`,
    `时间：${String(slice.waiver.at ?? '')}`,
    '本片仅豁免 Designer 派发，设计校验、基线快照、检查与审查均按标准流程执行。',
    ''
  )
  return lines
}

/**
 * Render the stage report of one Slice.
 * @param options - `{ module, slice, results, check, verifications, patchStats, reviews, issues,
 *   moduleCl, metaHints, requirementEvidence }`; `results` is the validated Tasker delivery file,
 *   `check` the check record, `patchStats` the parsed patch stats, `reviews` and `issues` the review
 *   history of the Slice, `moduleCl` the changelist of a P4 workspace, `metaHints` its missing `.meta`
 *   reminders, `requirementEvidence` what the Tasker claimed for the requirements this round verified,
 *   and `requirementPart` the part those records belong to
 * @returns the Markdown report
 */
export function renderReport({
  module, slice, results, check, verifications, patchStats, reviews, issues, moduleCl, metaHints,
  requirementEvidence, requirementPart, humanPatch
} = {}) {
  const report = results?.report ?? {}
  const id = String(slice?.id ?? '')
  const title = String(slice?.title ?? module?.title ?? '')
  const checkNumber = Number.isInteger(check?.n) ? `第 ${check.n} 次检查` : '最近一次检查'
  return [
    `# ${id} 报告：${title}`,
    '',
    ...(Number.isInteger(moduleCl) ? [`模块 CL：${moduleCl}`, ''] : []),
    ...proseSection('做了什么', report.done),
    ...proseSection('问题和取舍', report.issues),
    ...proseSection('下一步', report.next),
    ...waiverAppendix({ module, slice }),
    '## 附：证据',
    '',
    `证据来自${checkNumber}；机器 patch 指纹：${String(check?.patchSha256 ?? '（没有 patch）')}`,
    ...(humanPatch === null || humanPatch === undefined ? [] : [
      `人审 patch：\`${String(humanPatch.path ?? '')}\``,
      `人审 patch 指纹：${String(humanPatch.sha256 ?? '（没有记录）')}`,
      `来源机器 patch：\`${String(humanPatch.sourcePath ?? '')}\``,
      `来源机器 patch 指纹：${String(humanPatch.sourceSha256 ?? '（没有记录）')}`,
      `省略的自动 .meta 文件段：${Array.isArray(humanPatch.omittedFiles) ? humanPatch.omittedFiles.length : 0} 个`,
      ...((Array.isArray(humanPatch.patchStats?.files) ? humanPatch.patchStats.files : []).length === 0
        ? ['无人审源码差异；机器 patch 和快照仍保留完整改动，不能把这里当成机器无改动。']
        : [])
    ]),
    '',
    table(['内容', '命令', '退出码', '耗时', '谁做的', '日志'], evidenceRows(verifications), '（没有记录证据）'),
    '',
    ...(sourceNotes(verifications).length === 0
      ? []
      : ['证据的来源和原话：', '', ...sourceNotes(verifications), '']),
    ...requirementEvidenceAppendix({ slice, requirementEvidence, requirementPart }),
    '## 附：改动文件',
    '',
    table(['文件', '增加行', '删除行'], fileRows(patchStats), '（没有改动文件）'),
    '',
    ...renderReviewAppendix({ reviews, issues }),
    '## 附：画面证据',
    '',
    ...pictureLines(verifications),
    '',
    '## 附：手动证据',
    '',
    '这些是 Lead 或你口头说明的检查结果，插件没有自己跑：',
    '',
    ...manualLines(verifications),
    '',
    '## 附：Tasker 说需要你处理的场景或资产',
    '',
    '以下内容由 Tasker 申报，插件没有核实：',
    '',
    ...assetRequestLines(results?.assetRequests),
    '',
    ...pluginFindingLines(checkNumber, metaHints),
    '',
    '## 附：Tasker 申报的 include 例外',
    '',
    '以下内容由 Tasker 申报，插件没有核实：',
    '',
    ...includeExceptionLines(results, check),
    '',
    '## 附：Tasker 自述',
    '',
    '以下是 Tasker 自己写的检查说明，仅供参考，不作为证据：',
    '',
    String(results?.selfCheck ?? '').trim() === '' ? '（没有写）' : String(results?.selfCheck).trim(),
    ''
  ].join('\n')
}