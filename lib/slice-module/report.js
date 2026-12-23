/**
 * Stage report for one Slice: what the Tasker says it did, plus the evidence the plugin collected.
 * The report is written once at the report step and never read back; the module document stays the
 * source of state.
 */

import { DEFAULT_PLAIN_WORDS } from '../config.js'
import { isWholeSlice } from './budget.js'
import { deliveryProblemOf, isTeamDelivery } from './delivery-contract.js'
import { waiverCountTextOf, waiverSummaryOf } from './module-doc.js'
import { impliedSkips } from './workflow.js'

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

// ---------------------------------------------------------------------------
// Workflow facts of one report.
//
// The mode, the stages the user skipped and how the check stands are read from the
// module the caller passes in. Nothing here turns "skipped", "not based" or "not
// verified" into a pass: those facts are printed as what they are, with the real
// evidence paths beside them. A module written before the workflow existed has none
// of these fields, so every helper below returns nothing and its report keeps the
// shape it always had.
// ---------------------------------------------------------------------------

/** Chinese name of one workflow stage. */
// These labels are written before the report's own plain-word scan, so they deliberately differ from
// `workflow.js`'s `STAGE_TEXT` where that name is itself on the shipped jargon list: the report must not
// warn about words it chose to print. A stage this version does not know keeps its raw name.
const STAGE_NAMES = {
  alignment: '需求确认',
  outline: '大纲',
  'outline-approve': '大纲批准',
  design: '设计',
  'design-confirm': '设计确认',
  baseline: '基线',
  implementation: '实现',
  build: '编译',
  test: '测试',
  check: '检查',
  review: '审查',
  verify: '核实',
  fix: '修复',
  recheck: '复审',
  report: '报告',
  accept: '验收'
}

/** Chinese name of one workflow mode. */
const MODE_NAMES = {
  auto: '自动（Designer 第一次判断后走 A2、B 或 C）',
  A1: '跳过设计，从实现开始',
  A2: '精简设计，一次确认',
  B: '标准设计',
  C: '完整大纲，逐片设计'
}

/** Chinese name of one skip scope. */
const SKIP_SCOPE_NAMES = {
  once: '仅这一次',
  slice: '整片',
  module: '整个模块'
}

/** Read a field as trimmed text, or an empty string when it is not text. */
function textField(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Whether a stored value is a plain object (not null, not an array). */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Name one stage for a reader; a stage this version does not know keeps its raw name. */
function stageTextOf(stage) {
  const key = textField(stage)
  if (key === '') return '（没写阶段）'
  return STAGE_NAMES[key] === undefined ? key : `${key}（${STAGE_NAMES[key]}）`
}

/** Name one skip scope for a reader. */
function skipScopeTextOf(scope) {
  const key = textField(scope)
  if (key === '') return '范围没写'
  return SKIP_SCOPE_NAMES[key] === undefined ? key : SKIP_SCOPE_NAMES[key]
}

/**
 * The one line that names the workflow mode of the report, or null for a module that never recorded a
 * mode. Only a module that really stores a workflow gets the line, so the report of a module written
 * before modes existed stays exactly the document it always was. An `auto` module that resolved to a
 * concrete mode names both.
 * @param options - `{ module, slice, mode }`; `mode` is the effective mode the caller resolved
 * @returns one line, or null
 */
function modeLineOf({ module, slice, mode }) {
  const stored = textField(module?.workflow)
  if (stored === '') return null
  const effective = textField(mode) === '' ? stored : textField(mode)
  const base = MODE_NAMES[effective] === undefined ? effective : `${effective}（${MODE_NAMES[effective]}）`
  const resolved = [textField(mode), textField(slice?.design?.workflow)]
    .find((value) => value !== '' && value !== stored) ?? ''
  return resolved === '' ? `流程模式：${base}` : `流程模式：${base}；本片按 ${resolved} 执行`
}

/** The first non-empty text field among `keys`. */
function pickText(record, keys) {
  for (const key of keys) {
    const text = textField(record?.[key])
    if (text !== '') return text
  }
  return ''
}

/**
 * Where one skip record stands. `applied` means the stage really was skipped for this Slice: taking the
 * record back later does not undo that fact, it only changes what happens next. `pending` means the user
 * registered the skip but the stage was not reached, so nothing was skipped. A record that is inactive
 * and was never applied is history only.
 * @param record - one skip record
 * @returns `{ kind, revoked, text }` with kind `'applied'`, `'pending'` or `'revoked'`
 */
function skipStateOf(record) {
  const revoked = pickText(record, ['revokedAt', 'revertedAt', 'cancelledAt', 'removedAt', 'unskippedAt'])
  const status = textField(record?.status)
  const inactive = revoked !== ''
    || record?.active === false
    || record?.effective === false
    || ['revoked', 'reverted', 'cancelled', 'inactive'].includes(status)
  const consumed = pickText(record, ['consumedAt'])
  const applied = record?.applied === true || consumed !== ''
  if (applied) {
    if (revoked !== '') {
      return { kind: 'applied', revoked, text: `已生效；之后撤销了（${revoked}），撤销只影响以后，不抹这次已经跳过的阶段` }
    }
    if (inactive) {
      return { kind: 'applied', revoked: '记录后来标为不生效', text: '已生效；记录后来标为不生效，但不抹这次已经跳过的阶段' }
    }
    return { kind: 'applied', revoked: null, text: consumed === '' ? '已生效：这一片真的跳过了这个阶段' : `已生效（${consumed}）` }
  }
  if (inactive) {
    return { kind: 'revoked', revoked: revoked === '' ? '记录标为不生效' : revoked, text: revoked === '' ? '已撤销，没有生效过' : `已撤销（${revoked}），没有生效过` }
  }
  return { kind: 'pending', revoked: null, text: '已登记，还没生效（不算跳过）' }
}

/**
 * The skip records as lines that keep the user's own words, the scope and the state. A record missing
 * its quote or stage says so instead of being dropped: an unauditable skip is a fact the reader has to
 * see.
 * @param skips - the `skipHistory(module, slice)` records
 * @returns one line per record
 */
function skipRecordLines(skips) {
  return (Array.isArray(skips) ? skips : [])
    .filter((record) => record !== null && typeof record === 'object' && !Array.isArray(record))
    .map((record) => {
      const state = skipStateOf(record)
      const what = state.kind === 'applied'
        ? `已跳过 ${stageTextOf(record?.stage)}`
        : (state.kind === 'pending' ? `登记跳过 ${stageTextOf(record?.stage)}` : `跳过记录 ${stageTextOf(record?.stage)}`)
      const parts = [`${what}（${skipScopeTextOf(record?.scope)}）`]
      const quote = textField(record?.userQuote)
      const at = textField(record?.at)
      parts.push(quote === '' ? '没有记录用户原话' : `用户原话：「${quote}」`)
      if (at !== '') parts.push(`时间：${at}`)
      parts.push(state.text)
      const revokeQuote = textField(record?.revokeQuote)
      if (revokeQuote !== '') parts.push(`撤销原话：「${revokeQuote}」`)
      return `- ${parts.join('；')}`
    })
}

/**
 * How the last check stands, read from the check record and the check entries of the
 * module. `skipped` wins over whatever `passed` says: a check that never ran cannot be
 * a pass, and its result is unknown, not a success.
 * @param options - `{ check, checks }`
 * @returns the flags and lists the report prints
 */
function checkFactsOf({ check, checks }) {
  const history = (Array.isArray(checks) ? checks : [])
    .filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
  const latest = history.length > 0 ? history[history.length - 1] : null
  const record = check !== null && typeof check === 'object' && !Array.isArray(check) ? check : null
  const entry = record !== null && Number.isInteger(record?.n)
    ? (history.find((item) => item?.n === record.n) ?? latest)
    : latest
  const flag = (name) => record?.[name] === true || entry?.[name] === true
  const skipped = flag('skipped')
  const unbased = flag('unbased')
  const passed = skipped
    ? null
    : (typeof record?.passed === 'boolean' ? record.passed
      : (typeof entry?.passed === 'boolean' ? entry.passed : null))
  const failures = [...new Set([
    ...(Array.isArray(record?.failures) ? record.failures : []),
    ...(Array.isArray(entry?.failures) ? entry.failures : [])
  ].map((item) => textField(item)).filter((item) => item !== ''))]
  const failedChecks = history.filter((item) => item?.passed === false)
  // A re-collected check without a baseline, and a skipped one, run no command: neither can cover an
  // earlier failure. Only a check that really ran and passed does.
  const realPasses = history.filter((item) => item?.passed === true && item?.skipped !== true && item?.unbased !== true)
  const lastFailed = failedChecks.length > 0 ? failedChecks[failedChecks.length - 1] : null
  const lastRealPass = realPasses.length > 0 ? realPasses[realPasses.length - 1] : null
  const lastFailedNumber = Number.isInteger(lastFailed?.n) ? lastFailed.n : null
  const lastPassedNumber = Number.isInteger(lastRealPass?.n) ? lastRealPass.n : null
  return {
    skipped,
    unbased,
    passed,
    skippedStages: uniqueTexts([
      ...(Array.isArray(record?.skippedStages) ? record.skippedStages : []),
      ...(Array.isArray(entry?.skippedStages) ? entry.skippedStages : [])
    ]),
    skipReason: textField(record?.skipReason) || textField(entry?.skipReason),
    failures,
    failedChecks,
    lastFailedNumber,
    lastPassedNumber,
    // True when the last failed check was never followed by a check that really ran and passed.
    lastFailureOpen: lastFailedNumber !== null && (lastPassedNumber === null || lastPassedNumber < lastFailedNumber)
  }
}

/** The text items of a list, in order, without blanks and repeats. */
function uniqueTexts(list) {
  const seen = new Set()
  const items = []
  for (const value of Array.isArray(list) ? list : []) {
    const text = textField(value)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    items.push(text)
  }
  return items
}

/** The state of one build or test record, for the summary line of the report. */
function evidenceStateOf(record) {
  if (record?.skipped === true) return 'skipped'
  if (record?.cancelled === true || record?.timedOut === true) return 'failed'
  if (record?.passed === false) return 'failed'
  if (record?.passed === true || Number.isInteger(record?.exitCode)) return record?.reused === true ? 'reused' : 'passed'
  return 'unknown'
}

/** How many build and test records of each state the check collected. */
function evidenceCountsOf(verifications) {
  const counts = { passed: 0, failed: 0, skipped: 0, reused: 0, unknown: 0 }
  for (const record of Array.isArray(verifications) ? verifications : []) {
    if (record?.kind !== 'build' && record?.kind !== 'test') continue
    counts[evidenceStateOf(record)] += 1
  }
  return counts
}

/** One sentence with the build and test evidence counts. */
function evidenceCountLineOf(verifications) {
  const counts = evidenceCountsOf(verifications)
  const parts = []
  if (counts.failed > 0) parts.push(`${counts.failed} 项没通过`)
  if (counts.skipped > 0) parts.push(`${counts.skipped} 项跳过（未验证）`)
  if (counts.unknown > 0) parts.push(`${counts.unknown} 项结果未知`)
  if (counts.passed > 0) parts.push(`${counts.passed} 项通过`)
  if (counts.reused > 0) parts.push(`其中 ${counts.reused} 项复用之前的记录`)
  return `编译测试证据：${parts.length === 0 ? '没有记录' : parts.join('、')}`
}

/** Turn one unknown or unverifiable item into a readable line. */
function unknownItemTextOf(value) {
  if (typeof value === 'string') return boundText(value.trim())
  if (value === null || value === undefined) return ''
  if (typeof value !== 'object') return String(value)
  const parts = []
  for (const key of ['issue', 'summary', 'reason', 'detail', 'evidence', 'file', 'checkItem', 'entry', 'reachability', 'id', 'text', 'note']) {
    const text = textField(value?.[key])
    if (text !== '') parts.push(`${key}: ${text}`)
  }
  if (parts.length > 0) return boundText(parts.join('；'))
  try {
    return boundText(JSON.stringify(value) ?? String(value))
  } catch {
    return boundText(String(value))
  }
}

/** Bound one free-text line, saying plainly that the rest was left out. */
function boundText(text, limit = 400) {
  const source = String(text ?? '')
  return source.length <= limit ? source : `${source.slice(0, limit)}……（原文较长，已截断；完整原文在审查记录里）`
}

/**
 * The reviewers' own unverified data: the items a round said it could not check, and
 * the items it could not verify at all. Both stay raw summaries with the round they
 * came from, so a reader can find the original in the review record.
 * @param reviews - live review rounds of the Slice
 * @returns `[{ part, round, unknown: string[], unverifiable: string[] }]`, only rounds with items
 */
function reviewUnknownGroupsOf(reviews) {
  return (Array.isArray(reviews) ? reviews : [])
    .map((review) => ({
      part: textField(review?.part),
      round: review?.round,
      unknown: itemsOf(review?.unknown).map(unknownItemTextOf).filter((item) => item !== ''),
      unverifiable: itemsOf(review?.unverifiable).map(unknownItemTextOf).filter((item) => item !== '')
    }))
    .filter((group) => group.unknown.length > 0 || group.unverifiable.length > 0)
}

/** One field that may be a single item or a list, as a list. */
function itemsOf(value) {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null)
  if (value === undefined || value === null) return []
  return [value]
}

/** The label of one review round, e.g. `S01 第 2 轮`. */
function reviewRoundTextOf(part, round) {
  const where = textField(part)
  const number = Number.isInteger(round) ? `第 ${round} 轮` : ''
  return [where, number].filter((item) => item !== '').join(' ') || '（没写段和轮次）'
}

/** The backlog entries the plugin moved there by default, or marked unverified. */
function backlogFactsOf(module) {
  return (Array.isArray(module?.backlog) ? module.backlog : [])
    .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    .filter((item) => item?.auto === true || item?.unverified === true)
    .map((item) => ({
      text: textField(item?.text) || '（没有写内容）',
      from: textField(item?.from),
      part: textField(item?.part),
      at: textField(item?.at),
      auto: item?.auto === true,
      unverified: item?.unverified === true
    }))
}

/**
 * The automatic backlog entries that belong to one Slice. The module backlog also holds other Slices'
 * problems, and a report is about one Slice: only an entry tagged with this Slice or one of its parts
 * counts here. Entries without a part tag are old or user-made module entries, so they are never
 * presented as this Slice's backlog.
 * @param module - the module document
 * @param slice - the Slice the report is about
 * @returns the same facts `backlogFactsOf` returns, scoped to this Slice
 */
function backlogFactsOfSlice(module, slice) {
  const ids = new Set([String(slice?.id ?? '')])
  for (const part of Array.isArray(slice?.parts) ? slice.parts : []) {
    if (typeof part?.id === 'string' && part.id !== '') ids.add(part.id)
  }
  return backlogFactsOf(module).filter((item) => ids.has(item.part))
}

/**
 * The ordinary-choice decisions of one delivery-protocol Slice, read from the formal ledger.
 * @param slice - the Slice the report is about
 * @returns the `kind: 'ordinary-choice'` decisions in ledger order
 */
function leadChoiceDecisionsOf(slice) {
  const decisions = Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []
  return decisions.filter((decision) => isPlainObject(decision)
    && textField(decision.kind) === 'ordinary-choice'
    && textField(decision.groupId) !== '')
}

/** The latest review round of one part that really reached a conclusion; skipped/void rounds do not count. */
function latestReviewRoundOfPart(slice, part, reviews = null) {
  let latest = null
  const list = Array.isArray(reviews) ? reviews : (Array.isArray(slice?.reviews) ? slice.reviews : [])
  for (const review of list) {
    if (!isPlainObject(review) || textField(review.part) !== part) continue
    if (review.invalidated === true || review.skipped === true) continue
    if (review.ingestedAt === null || review.ingestedAt === undefined) continue
    if (!Number.isInteger(review.round)) continue
    if (latest === null || review.round > latest) latest = review.round
  }
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  if (verify !== null && textField(verify.part) === part && Number.isInteger(verify.round)
    && (latest === null || verify.round > latest)) latest = verify.round
  return latest
}

/**
 * Each ordinary-choice decision with the issues it moved and what its state is now.
 *
 * A report may list decisions from earlier rounds: a `fix` promise from round 1 can be closed by a later
 * round, so the label may not keep calling it "not closed yet". `historical` marks decisions older than
 * the latest concluded round of their part; `closed` is true only when the decision itself says so or
 * every related issue is closed; `stateUnknown` means no issue could be matched to the decision.
 * @param options - `{ slice, issues, reviews }`; `reviews` is the round list when the caller has it
 * @returns `[{ decision, groupId, part, round, related, historical, closed, stateUnknown }]`
 */
function leadChoiceFactsOf({ slice, issues, reviews = null } = {}) {
  const issueList = Array.isArray(issues) ? issues : []
  return leadChoiceDecisionsOf(slice).map((decision) => {
    const groupId = textField(decision.groupId)
    const part = textField(decision.part)
    const round = Number.isInteger(decision.round) ? decision.round : null
    const related = issueList.filter((issue) => isPlainObject(issue)
      && textField(issue.choiceGroupId) === groupId
      && textField(issue.part) === part
      && issue.round === round)
    const latest = latestReviewRoundOfPart(slice, part, reviews)
    const historical = round !== null && latest !== null && round < latest
    const closed = decision.closed === true
      || (related.length > 0 && related.every((issue) => issue.status === 'closed'))
    return { decision, groupId, part, round, related, historical, closed, stateUnknown: related.length === 0 }
  })
}

/** The historical/current and closed/open label of one ordinary-choice decision. */
function leadChoiceLabelOf(fact) {
  const outcome = textField(fact.decision.outcome)
  if (outcome === 'fix') {
    if (fact.closed) return fact.historical ? '历史修复承诺（相关问题上已闭环）' : '修复承诺（相关问题上已闭环）'
    if (fact.historical) {
      return fact.stateUnknown
        ? '历史修复承诺（当时记录；相关问题上状态未知）'
        : '历史修复承诺（当时记录；相关问题上仍未闭环）'
    }
    return fact.stateUnknown ? '承诺修复（相关问题上还没有闭环记录）' : '承诺修复（还没闭环）'
  }
  if (outcome === 'accept') {
    return fact.historical ? '历史取舍：接受现状（不是已修，也不是误报）' : '接受现状（不是已修，也不是误报）'
  }
  if (outcome === 'backlog') return fact.historical ? '历史取舍：转可追踪待办' : '转可追踪待办'
  return fact.historical ? `历史取舍：${outcome}` : outcome
}

/**
 * Every module backlog entry that belongs to one delivery-protocol Slice, with its source kept apart.
 *
 * The module backlog holds automatic moves, Lead choices and user rulings from several Slices. A report
 * is about one Slice, so only its own entries count here, and each one says whether the Lead chose it,
 * the user ruled it, or the plugin moved it by default. The old-protocol report keeps its own reading.
 * @param module - the module document
 * @param slice - the Slice the report is about
 * @returns `[{ text, from, part, at, auto, unverified, sourceKind, decisionId, reason, decidedBy }]`
 */
function sliceBacklogFactsOf(module, slice) {
  const ids = new Set([String(slice?.id ?? '')])
  for (const part of Array.isArray(slice?.parts) ? slice.parts : []) {
    const id = typeof part === 'string' ? part : textField(part?.id)
    if (id !== '') ids.add(id)
  }
  const leadDecisions = leadChoiceDecisionsOf(slice).filter((decision) => textField(decision.outcome) === 'backlog')
  const leadIds = new Set(leadDecisions.map((decision) => textField(decision.decisionId)).filter((id) => id !== ''))
  const userIds = new Set((Array.isArray(slice?.issues) ? slice.issues : [])
    .filter((issue) => isPlainObject(issue) && textField(issue.userDecision?.outcome) === 'backlog')
    .map((issue) => textField(issue.id))
    .filter((id) => id !== ''))
  const entries = (Array.isArray(module?.backlog) ? module.backlog : []).filter((item) => {
    if (!isPlainObject(item)) return false
    const part = textField(item.part)
    const decisionId = textField(item.decisionId)
    const from = textField(item.from)
    if (part !== '' && ids.has(part)) return true
    if (textField(item.source) === 'review-verify.choices' && leadIds.has(decisionId)) return true
    return userIds.has(from)
  })
  return entries.map((item) => {
    const decisionId = textField(item.decisionId)
    const from = textField(item.from)
    const isLead = textField(item.source) === 'review-verify.choices'
      || (decisionId !== '' && leadIds.has(decisionId))
    const isAuto = item.auto === true
    const isUser = !isLead && !isAuto && (userIds.has(from) || textField(item.part) !== '')
    const matched = isLead
      ? leadDecisions.find((decision) => textField(decision.decisionId) === decisionId)
      : null
    return {
      text: textField(item.text) || '（没有写内容）',
      from,
      part: textField(item.part),
      at: textField(item.at),
      auto: isAuto,
      unverified: item.unverified === true,
      sourceKind: isLead ? 'lead-choice' : (isAuto ? 'auto' : (isUser ? 'user' : 'other')),
      decisionId,
      reason: textField(item.reason) || textField(matched?.reason),
      decidedBy: textField(item.decidedBy) || textField(matched?.decidedBy)
    }
  })
}

/**
 * The Lead's ordinary-group choices, distinct from facts, user rulings and the final acceptance.
 * @param options - `{ slice, issues, reviews }`
 * @returns Markdown lines, empty when this Slice has no ordinary-choice decisions
 */
function leadChoiceSectionOf({ slice, issues, reviews = null } = {}) {
  const facts = leadChoiceFactsOf({ slice, issues, reviews })
  if (facts.length === 0) return []
  const lines = facts.map((fact) => {
    const { decision } = fact
    const groupId = fact.groupId
    const part = fact.part
    const round = fact.round
    const related = fact.related.map((issue) => textField(issue.id)).filter((id) => id !== '')
    const marks = []
    if (textField(decision.decidedBy) !== '') marks.push(`决定人：${textField(decision.decidedBy)}`)
    if (textField(decision.at) !== '') marks.push(`时间：${textField(decision.at)}`)
    if (textField(decision.source) !== '') marks.push(`来源：${textField(decision.source)}`)
    if (textField(decision.evidenceVersion) !== '') marks.push(`证据版：${textField(decision.evidenceVersion).slice(0, 12)}`)
    if (related.length > 0) marks.push(`关联问题：${related.join('、')}`)
    const where = `${part === '' ? '' : `${part} `}${round === null ? '' : `第 ${round} 轮 `}`
    return `- ${where}${groupId}：${leadChoiceLabelOf(fact)}——理由：${textField(decision.reason) || '（没有写理由）'}`
      + `；${marks.join('；')}`
  })
  return [
    'Lead 对普通组的取舍（只决定处置，不改写证据分级；接受现状不是已修，也不是误报）：',
    '',
    ...lines,
    ''
  ]
}

/**
 * The user rulings recorded on issues (from `resolve`), kept apart from the Lead's ordinary choices.
 * @param options - `{ issues }`
 * @returns Markdown lines, empty when there is no user ruling
 */
function userDecisionSectionOf({ issues } = {}) {
  const list = (Array.isArray(issues) ? issues : []).filter((issue) => (
    isPlainObject(issue) && isPlainObject(issue.userDecision)
  ))
  if (list.length === 0) return []
  const labels = { fix: '要求修复', 'user-rejected': '用户否决（不修）', backlog: '转待办' }
  const lines = list.map((issue) => {
    const decision = issue.userDecision
    const part = textField(decision.part) || textField(issue.part)
    const round = Number.isInteger(decision.round)
      ? decision.round
      : (Number.isInteger(issue.round) ? issue.round : null)
    const outcome = textField(decision.outcome)
    const marks = []
    if (textField(decision.basis) !== '') marks.push(textField(decision.basis))
    if (textField(decision.at) !== '') marks.push(`时间：${textField(decision.at)}`)
    marks.push('来源：resolve 的用户决定')
    const where = `${part === '' ? '' : `${part} `}${round === null ? '' : `第 ${round} 轮 `}`
    return `- ${where}${textField(issue.id)}：${labels[outcome] ?? outcome}——${marks.join('；')}`
  })
  return [
    '用户决定（用户对停下问题的裁决，不是 Lead 取舍，也不是插件结论）：',
    '',
    ...lines,
    ''
  ]
}

/** Whether an issue is still unfinished when the report is written. */
function isUnfinishedIssue(issue) {
  if (issue?.question === true) return false
  if (issue?.outcome === 'invalidated') return false
  return issue?.status === 'open' || issue?.status === 'claimed-fixed'
}

/**
 * One line for an unfinished issue, keeping the words that say why it is not closed. The new protocol
 * does not ask the Lead to run the machine verification, so its report says the problem was not verified
 * instead of blaming the Lead.
 * @param issues - the issues of the Slice
 * @param options - `{ newFlow }`; true for the new protocol, which keeps its wording about the Lead out
 * @returns the Markdown lines
 */
function unfinishedIssueLines(issues, { newFlow = false } = {}) {
  const list = (Array.isArray(issues) ? issues : []).filter(isUnfinishedIssue)
  if (list.length === 0) return ['（没有）']
  return list.map((issue) => {
    const marks = []
    if (issue?.status === 'claimed-fixed') marks.push('Tasker 说修了，还没复审')
    if (issue?.verifyResult === 'unverified') {
      marks.push(newFlow
        ? '没核实（不算已修，也不自动驳回）'
        : 'Lead 核实不了（未核实，不算已修，也不自动驳回）')
    }
    const why = textField(issue?.whyNotClosed)
    if (why !== '') marks.push(`为什么还没关：${why}`)
    const tail = marks.length === 0 ? '' : `；${marks.join('；')}`
    return `- ${String(issue?.id)}（${severityText(issue?.severity)}）：${String(issue?.issue)}${tail}`
  })
}

/** One line for one question the Reviewer had to ask, keeping the reason it could only ask. */
function questionIssueLines(issues) {
  const list = (Array.isArray(issues) ? issues : []).filter((issue) => issue?.question === true)
  if (list.length === 0) return ['（没有）']
  return list.map((issue) => {
    const reason = textField(issue?.questionReason)
    return `- ${String(issue?.id)}（${severityText(issue?.severity)}）：${String(issue?.issue)}`
      + (reason === '' ? '' : `；为什么只能提问：${reason}`)
  })
}

/** One sentence that says which stage was skipped, under which scope and in whose words. */
function skipSummaryLineOf(record) {
  const stage = stageTextOf(record?.stage)
  const scope = skipScopeTextOf(record?.scope)
  const quote = textField(record?.userQuote)
  const at = textField(record?.at)
  const state = skipStateOf(record)
  const tail = [quote === '' ? '没有记录用户原话' : `用户原话「${quote}」`, at === '' ? '' : at]
    .filter((item) => item !== '').join('；')
  if (state.kind === 'revoked') return `撤销过跳过，但没有生效过：${stage}（${scope}）；${tail}`
  if (state.kind === 'pending') return `登记的跳过还没生效，不算跳过：${stage}（${scope}）；${tail}`
  const history = state.revoked === null ? '' : '；之后撤销了，撤销只影响以后，不抹这次已经跳过'
  return `跳过的阶段：${stage}（${scope}）；已生效${history}；${tail}`
}

/**
 * The facts a reader has to know before accepting: skips, a check that was not a pass,
 * a missing baseline, a manual implementation, real failures, unverified conclusions and
 * every issue that is still open. The lines are plain statements of record, not advice.
 * @param options - the facts of the report
 * @returns the bullet lines
 */
function attentionBulletsOf({
  skipList, checkFacts, checkNumber, slice, issues, reviews = null, backlog, sliceBacklog, unknownGroups, missingSources
} = {}) {
  const bullets = (Array.isArray(skipList) ? skipList : []).map(skipSummaryLineOf)
  const newFlow = slice?.reviewFlow === 2
  const delivery = isTeamDelivery(slice)
  // A delivery marker this version cannot read is a fact the reader has to know before accepting:
  // the Slice is neither an old one nor a readable new-protocol one.
  const brokenDelivery = slice !== null && typeof slice === 'object' && !Array.isArray(slice)
    && Object.hasOwn(slice, 'deliveryV2') && deliveryProblemOf(slice) !== null
  if (brokenDelivery) {
    bullets.push('交付记录：这一片的交付标记读不出来（不是第 1 版或记录已经损坏）；'
      + '先核对 module.json，这里没有按旧流程继续，也没有把它当成新协议的记录')
  }
  if (checkFacts?.skipped) {
    const reason = textField(checkFacts?.skipReason)
    bullets.push(`机器检查：${checkNumber ?? '这次检查'}被跳过，没有判定是否通过（不是通过）${reason === '' ? '' : `；${reason}`}`)
  }
  if (checkFacts?.unbased) {
    bullets.push('基线：没有建私有快照，插件只读采集了当前差异；这些改动不能当作这一片的成果归属')
  }
  if (slice?.manualImplementation === true) {
    bullets.push('实现：人工实现，没有 Tasker 交付文件；改动以检查记录里的真实差异为准')
  }
  if (Array.isArray(checkFacts?.skippedStages) && checkFacts.skippedStages.length > 0) {
    bullets.push(`没有执行的验证阶段：${checkFacts.skippedStages.map(stageTextOf).join('、')}（没有执行，不是通过）`)
  }
  const failedChecks = Array.isArray(checkFacts?.failedChecks) ? checkFacts.failedChecks : []
  if (checkFacts?.lastFailureOpen) {
    const later = checkFacts?.skipped
      ? '后面的检查被跳过'
      : (checkFacts?.unbased ? '后面只做了只读采集' : '后面没有真正跑命令并通过的检查')
    bullets.push(`最后一次失败还没被覆盖：第 ${String(checkFacts.lastFailedNumber)} 次检查没通过；${later}，不能把后来这次当作已通过`)
  } else if (failedChecks.length > 0) {
    bullets.push(`真实失败过：${failedChecks.map((entry) => `第 ${String(entry?.n ?? '?')} 次检查没通过`).join('、')}（之后已有检查真正通过）`)
  }
  if (Array.isArray(checkFacts?.failures) && checkFacts.failures.length > 0) {
    bullets.push(`检查记录里的失败项：${checkFacts.failures.length} 条（逐条见「附：跳过、检查与失败」）`)
  }
  const unknownCount = (Array.isArray(unknownGroups) ? unknownGroups : [])
    .reduce((total, group) => total + group.unknown.length + group.unverifiable.length, 0)
  if (unknownCount > 0) {
    bullets.push(`未核实或无法核实：${unknownCount} 条（逐条见「附：审查结果」；不是阻塞，也不是通过）`)
  }
  const unverifiableIssues = (Array.isArray(issues) ? issues : [])
    .filter((issue) => issue?.verifyResult === 'unverified')
  if (unverifiableIssues.length > 0) {
    bullets.push(`${newFlow ? '没核实' : 'Lead 核实不了'}、按未核实处理的问题：`
      + `${unverifiableIssues.map((issue) => String(issue?.id)).join('、')}`)
  }
  const unfinished = (Array.isArray(issues) ? issues : []).filter(isUnfinishedIssue)
  if (unfinished.length > 0) {
    bullets.push(`未解决：${unfinished.length} 条（${unfinished.map((issue) => String(issue?.id)).join('、')}）`)
  }
  const questioned = (Array.isArray(issues) ? issues : []).filter((issue) => issue?.question === true)
  if (questioned.length > 0) {
    bullets.push(`${newFlow ? '待处理的疑问' : '待你回答的疑问'}：`
      + `${questioned.length} 条（${questioned.map((issue) => String(issue?.id)).join('、')}）`)
  }
  if (delivery) {
    const choices = leadChoiceFactsOf({ slice, issues, reviews })
    if (choices.length > 0) {
      const countOf = (outcome) => choices.filter((fact) => textField(fact.decision.outcome) === outcome).length
      const closedFix = choices.filter((fact) => textField(fact.decision.outcome) === 'fix' && fact.closed).length
      const historical = choices.filter((fact) => fact.historical).length
      const fixText = closedFix > 0 ? `修复承诺 ${countOf('fix')}（已闭环 ${closedFix}）` : `修复承诺 ${countOf('fix')}`
      bullets.push(`Lead 对普通组的取舍：${choices.length} 项（${fixText}、接受现状 ${countOf('accept')}、`
        + `转待办 ${countOf('backlog')}；不是用户验收${historical > 0 ? `；含历史记录 ${historical} 项` : ''}）`)
    }
    const userRulings = (Array.isArray(issues) ? issues : [])
      .filter((issue) => isPlainObject(issue) && isPlainObject(issue.userDecision)).length
    if (userRulings > 0) {
      bullets.push(`用户对问题的决定：${userRulings} 项（来自 resolve；与 Lead 取舍分开记）`)
    }
  }
  const backlogItems = Array.isArray(backlog) ? backlog : []
  if (delivery && Array.isArray(sliceBacklog)) {
    if (sliceBacklog.length > 0) {
      const countOf = (kind) => sliceBacklog.filter((item) => item.sourceKind === kind).length
      bullets.push(`本片待办：${sliceBacklog.length} 条（Lead 取舍转待办 ${countOf('lead-choice')} 条、`
        + `用户决定转待办 ${countOf('user')} 条、插件默认转 ${countOf('auto')} 条；都没在本片解决）`)
    }
  } else if (backlogItems.length > 0) {
    bullets.push(`默认转模块待办：${backlogItems.length} 条（还没解决；未核实的不算已修）`)
  }
  const missing = Array.isArray(missingSources) ? missingSources : []
  if (missing.length > 0) bullets.push(`缺少来源说明：${missing.length} 处（见「附：证据」）`)
  return bullets
}

/**
 * Evidence that names no source, or a conclusion that names no basis. A reader cannot
 * check what the record does not say, so the gap is printed instead of inferred away.
 * @param options - `{ verifications, issues }`
 * @returns one sentence per gap
 */
function missingSourceLinesOf({ verifications, issues } = {}) {
  const lines = []
  for (const record of Array.isArray(verifications) ? verifications : []) {
    const kind = record?.kind
    if (kind !== 'build' && kind !== 'test' && kind !== 'manual') continue
    const quote = textField(record?.userQuote)
    const source = textField(record?.source)
    if (kind === 'manual') {
      if (quote === '' && source === '') {
        lines.push(`手动证据（${actorText(record?.by)}）「${String(record?.caption ?? record?.summary ?? '')}」没有来源说明`)
      }
      continue
    }
    if (record?.by !== 'lead' && record?.by !== 'user') continue
    if (quote === '' && source === '') {
      lines.push(`${record?.by === 'lead' ? 'Lead 转交' : '你手动'}的${kind === 'build' ? '编译' : '测试'}「${String(record?.name ?? '')}」没有来源说明`)
    }
  }
  // Only endings that assert a technical conclusion need a basis; "you rejected it" and "moved to the
  // backlog" are decisions, and demanding run evidence for them would be advice nobody can follow.
  const asserting = ['fixed', 'refute-accepted', 'refuted-by-verify']
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!asserting.includes(issue?.outcome)) continue
    if (outcomeBasis(issue) !== '') continue
    lines.push(`${String(issue?.id)} 的结局「${outcomeText(issue?.outcome)}」没有留下依据`)
  }
  return lines
}

/**
 * The appendix that lists the skips, the check state that is not a pass, the stages the
 * verification policy left out, and every check that really failed. It is empty for a
 * module whose check passed with nothing skipped, so old reports do not grow a section.
 * @param options - `{ checkNumber, checkFacts, skipList, slice, verifications }`
 * @returns the Markdown lines
 */
function checkStateAppendix({ checkNumber, checkFacts, skipList, slice, verifications } = {}) {
  const lines = []
  const skips = Array.isArray(skipList) ? skipList.filter((record) => record !== null && typeof record === 'object') : []
  if (skips.length > 0) lines.push('跳过的阶段：', '', ...skipRecordLines(skips), '')
  if (checkFacts?.skipped) {
    const reason = textField(checkFacts?.skipReason)
    lines.push(
      `机器检查：${checkNumber}被跳过，没有判定是否通过（不是通过）${reason === '' ? '' : `；${reason}`}。`,
      ''
    )
  }
  if (checkFacts?.unbased) {
    lines.push('基线：没有建私有快照，插件只读采集了当前差异；这些改动不能当作这一片的成果归属，插件也没有回滚任何东西。', '')
  }
  if (slice?.manualImplementation === true) {
    lines.push('实现：人工实现，没有 Tasker 交付文件；改动以检查记录里的真实差异为准。', '')
  }
  const skippedRecords = (Array.isArray(verifications) ? verifications : [])
    .filter((record) => record?.skipped === true)
  const skippedStages = Array.isArray(checkFacts?.skippedStages) ? checkFacts.skippedStages : []
  if (skippedRecords.length > 0 || skippedStages.length > 0) {
    lines.push('没有执行的验证：', '')
    for (const record of skippedRecords) {
      const kind = record?.kind === 'build' ? '编译' : (record?.kind === 'test' ? '测试' : String(record?.kind ?? '验证'))
      const reason = textField(record?.skipReason) || textField(record?.summary) || '没有写原因'
      const where = textField(record?.skipSource)
      lines.push(`- ${kind}「${String(record?.name ?? '')}」：${reason}${where === '' ? '' : `（跳过来源：${where}）`}`)
    }
    const recordedKinds = skippedRecords.map((record) => textField(record?.kind))
    for (const stage of skippedStages) {
      if (recordedKinds.includes(stage)) continue
      lines.push(`- ${stageTextOf(stage)}：这一阶段被跳过，没有逐条命令记录`)
    }
    lines.push('')
  }
  const failedChecks = Array.isArray(checkFacts?.failedChecks) ? checkFacts.failedChecks : []
  if (failedChecks.length > 0) {
    lines.push('真实失败过的检查：', '')
    for (const entry of failedChecks) {
      const where = textField(entry?.checkFile)
      lines.push(`- 第 ${String(entry?.n ?? '?')} 次检查没通过${where === '' ? '（记录里没有路径）' : `；记录：\`${where}\``}`)
    }
    lines.push('')
  }
  if (checkFacts?.lastFailureOpen) {
    lines.push(
      `最后一次失败之后没有真正跑命令并通过的检查：第 ${String(checkFacts.lastFailedNumber)} 次检查的失败仍然没有被证明修好`
      + `${checkFacts?.skipped ? '；后面的检查被跳过' : (checkFacts?.unbased ? '；后面只做了没有基线的只读采集' : '')}。`,
      ''
    )
  }
  const failures = Array.isArray(checkFacts?.failures) ? checkFacts.failures : []
  if (failures.length > 0) {
    lines.push('这次检查记录里的失败项：', '', ...failures.map((failure) => `- ${String(failure)}`), '')
  }
  return lines.length === 0 ? [] : ['## 附：跳过、检查与失败', '', ...lines]
}

/**
 * The appendix of the unverified data a Reviewer sent back: what it could not check and
 * what it could not verify at all. The original summaries are kept with their round, and
 * neither kind is a blocker or a pass.
 * @param groups - `reviewUnknownGroupsOf` result
 * @returns the Markdown lines, empty when no round carries such data
 */
function reviewUnknownSection(groups) {
  const list = (Array.isArray(groups) ? groups : [])
    .filter((group) => group.unknown.length > 0 || group.unverifiable.length > 0)
  if (list.length === 0) return []
  return [
    '未核实与无法核实（Reviewer 没核实或核实不了；不是阻塞，也不是通过）：',
    '',
    ...list.map((group) => {
      const where = reviewRoundTextOf(group.part, group.round)
      const parts = []
      if (group.unknown.length > 0) parts.push(`未核实：${group.unknown.join('；')}`)
      if (group.unverifiable.length > 0) parts.push(`无法核实：${group.unverifiable.join('；')}`)
      return `- ${where}：${parts.join('｜')}`
    }),
    ''
  ]
}

/**
 * The appendix lines for the backlog entries. The old protocol prints the plugin's automatic moves with
 * its original wording; a delivery-protocol Slice prints this Slice's own entries and says for each one
 * whether the Lead chose it, the user ruled it or the plugin moved it by default.
 * @param backlog - the facts from `backlogFactsOf` or `sliceBacklogFactsOf`
 * @param options - `{ delivery }`; true for a delivery-protocol Slice
 * @returns Markdown lines, empty when there is no backlog
 */
function backlogSection(backlog, { delivery = false } = {}) {
  const list = Array.isArray(backlog) ? backlog : []
  if (list.length === 0) return []
  if (delivery) {
    const sourceText = (item) => {
      if (item.sourceKind === 'lead-choice') return 'Lead 取舍'
      if (item.sourceKind === 'user') return '用户决定'
      if (item.sourceKind === 'auto') return '插件默认转'
      return ''
    }
    return [
      '本片待办（按来源分开；都没在本片解决，未核实的不算已修）：',
      '',
      ...list.map((item) => {
        const from = item.from === '' ? '' : `（来自 ${item.from}）`
        const marks = []
        const source = sourceText(item)
        if (source !== '') marks.push(`来源：${source}`)
        if (item.reason !== '') marks.push(`理由：${item.reason}`)
        if (item.unverified) marks.push('未核实')
        if (item.at !== '') marks.push(`时间：${item.at}`)
        const tail = marks.length === 0 ? '' : `；${marks.join('；')}`
        return `- ${item.text}${from}${tail}`
      }),
      ''
    ]
  }
  return [
    '默认转模块待办（还没解决；默认转待办不是用户裁决，未核实的不算已修）：',
    '',
    ...list.map((item) => {
      const from = item.from === '' ? '' : `（来自 ${item.from}）`
      const marks = []
      if (item.unverified) marks.push('未核实')
      if (item.at !== '') marks.push(`时间：${item.at}`)
      const tail = marks.length === 0 ? '' : `；${marks.join('；')}`
      return `- ${item.text}${from}${tail}`
    }),
    ''
  ]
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
  // A skipped item never ran: it must not be shown as a pass, and an exit code it never had is no data.
  if (record?.skipped === true) return '跳过（未验证）'
  if (record?.cancelled === true) return '被停止'
  if (record?.timedOut === true) return '超时'
  if (record?.exitCode !== null && record?.exitCode !== undefined) {
    return record?.reused === true ? `${String(record.exitCode)}（${reusedTextOf(record)}）` : String(record.exitCode)
  }
  if (record?.reused === true) return `通过（${reusedTextOf(record)}）`
  if (typeof record?.passed === 'boolean') return record.passed ? '通过' : '没通过'
  if (record?.passed === null) return '未验证'
  return ' '
}

/** Where a reused evidence record really ran. */
function reusedTextOf(record) {
  const from = record?.reusedFrom
  if (from === null || from === undefined) return '复用旧记录'
  const check = Number.isInteger(from?.check) ? `第 ${from.check} 次检查` : '之前的记录'
  return `复用${check}`
}

/**
 * The command cell of one evidence row. A skipped item has no command; its reason is the
 * only honest value there.
 * @param record - one evidence record
 * @returns the cell text
 */
function commandTextOf(record) {
  const command = textField(record?.command)
  if (command !== '') return command
  if (record?.skipped !== true) return ' '
  const reason = textField(record?.skipReason)
  return reason === '' ? '（跳过，没有记录原因）' : `（跳过：${reason}）`
}

/** Table rows for the evidence section; only build and test records belong there. */
function evidenceRows(verifications) {
  return (Array.isArray(verifications) ? verifications : [])
    .filter((record) => record?.kind === 'build' || record?.kind === 'test')
    .map((record) => {
      const kind = record?.kind === 'build' ? '编译' : '测试'
      const check = Number.isInteger(record?.check) ? `第 ${record.check} 次检查` : '检查'
      const title = `${kind}「${String(record?.name ?? '')}」${check}`
      return `| ${cell(title)} | ${cell(commandTextOf(record))} | ${cell(exitText(record))} | ${cell(durationText(record?.durationMs))} | ${cell(actorText(record?.by))} | ${cell(record?.logPath)} |`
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
    lines.push(isWholeSlice(slice)
      ? `核对的是整片（流程 part \`${requirementPart}\`）：整片一次审查，覆盖设计的全部段。`
      : `核对的是这一段：\`${requirementPart}\`。`, '')
  }
  if (items.length === 0) {
    // An empty list is the truth for a part with nothing due: inventing an empty proof would be worse.
    lines.push(isWholeSlice(slice)
      ? '这一轮没有要逐条举证的记录。'
      : '这一段没有到期要求，所以这一轮没有要逐条举证的记录。', '')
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
    accepted: '接受现状',
    'refute-accepted': '反驳成立',
    'user-rejected': '你否决了',
    backlog: '转待办',
    'report-only': '没修，写进报告',
    'claimed-fixed': 'Tasker 说修了，还没复审',
    'refuted-by-verify': '实测驳回（有证据证明不成立）',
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
function outcomeBasisCore(issue) {
  // A problem the plugin's own observations closed names the check that proved it; the Reviewer never
  // saw it, so neither a verdict nor a re-run claim can stand in for that evidence.
  if (issue?.closedBy === 'machine') {
    const n = Number.isInteger(issue?.machineCheck?.n) ? `第 ${issue.machineCheck.n} 次检查` : '那次检查'
    const patch = textField(issue?.machineCheck?.patchSha256)
    return `机器验收关闭（${n}${patch === '' ? '' : `，补丁指纹 ${patch}`}）`
  }
  const verify = typeof issue?.verifyEvidence === 'string' ? issue.verifyEvidence.trim() : ''
  const whyNotClosed = typeof issue?.whyNotClosed === 'string' ? issue.whyNotClosed.trim() : ''
  // A run that could not decide says so. Printing its text as "实测证据" would read as proof of whatever
  // ending the issue carries, which is exactly what the verification verdict did not establish.
  if (issue?.verifyResult === 'unverified') {
    const used = verify !== '' ? verify : whyNotClosed
    return used === '' ? '核实不了，没有留下依据' : `未核实（不算已修，也不自动驳回）：${used}`
  }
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

/**
 * The outcome column with the ordinary-choice facts kept beside the old ones: a Lead `fix` promise is
 * not a pass, an `accept` is not a fix or a false report, and a Lead `backlog` is not the plugin's
 * default move. Old-protocol issues carry none of these fields and render exactly as before.
 * @param issue - one stored issue
 * @param options - `{ delivery }`; true only for a Slice on the delivery protocol
 * @returns the cell text
 */
function outcomeBasis(issue, { delivery = false } = {}) {
  const parts = []
  const core = outcomeBasisCore(issue)
  if (core !== '') parts.push(core)
  if (delivery) {
    const choiceReason = textField(issue?.choiceReason)
    if (choiceReason !== '') parts.push(`Lead 取舍理由：${choiceReason}`)
    const userBasis = textField(issue?.userDecision?.basis)
    if (userBasis !== '') parts.push(`用户决定依据：${userBasis}`)
  }
  return parts.join('；')
}

/** One row per review round. */
function reviewRows(reviews, { newFlow = false } = {}) {
  return (Array.isArray(reviews) ? reviews : []).map((review) => {
    // A skipped round has no counts at all: printing zeros would read as "looked and found nothing", which
    // is the opposite of "never looked".
    if (review?.skipped === true) {
      return `| ${cell(review?.part)} | ${cell(review?.round)} | ${cell('跳过（没有审查）')} | ${cell(review?.tier)} | — | — | — | — | — |`
    }
    if (newFlow && review?.counts === undefined) {
      return `| ${cell(review?.part)} | ${cell(review?.round)} | ${cell(reviewModeTextOf(review))} | ${cell(review?.tier)} | — | — | — | — | — |`
    }
    const counts = review?.counts ?? {}
    const number = (value) => String(Number.isInteger(value) ? value : 0)
    const modeCell = newFlow ? reviewModeTextOf(review) : (review?.scope === 'increment' ? '只审增量' : '全量')
    return `| ${cell(review?.part)} | ${cell(review?.round)} | ${cell(modeCell)} | ${cell(review?.tier)} | ${number(counts.red)} | ${number(counts.mustFix)} | ${number(counts.yellow)} | ${number(counts.green)} | ${number(counts.question)} |`
  })
}

/** How one new-protocol round reached its conclusion, in the words both the table and the summary use. */
const REVIEW_MODE_TEXT = { machine: '机器验收', directed: '定向复核', independent: '独立终审' }

/**
 * Which review mode one round used. Only the new protocol writes the field, and it is the only thing
 * this report reads: an old record has none and is described by its scope instead, so old reports keep
 * exactly the wording they always had and a record that only looks like a mode is never counted.
 * @param review - one review round record
 * @returns `machine`, `directed`, `independent`, or an empty string
 */
function reviewModeOf(review) {
  const mode = textField(review?.mode)
  return Object.hasOwn(REVIEW_MODE_TEXT, mode) ? mode : ''
}

/**
 * The third table cell of one round: the new protocol names the review mode, and a round without one
 * falls back to the scope it really ran with.
 * @param review - one review round record
 * @returns the cell text
 */
function reviewModeTextOf(review) {
  const mode = reviewModeOf(review)
  if (Object.hasOwn(REVIEW_MODE_TEXT, mode)) return REVIEW_MODE_TEXT[mode]
  return review?.scope === 'increment' ? '只审增量' : '全量'
}

/** One counter of the slice `usage` block, summed over every part. */
function usageCountOf(slice, key) {
  const usage = slice?.usage
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return 0
  let total = 0
  for (const entry of Object.values(usage)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (Number.isInteger(entry[key])) total += entry[key]
  }
  return total
}

/**
 * The arbitration records the report may read: every dispatched arbitration that was really received and
 * was not voided afterwards. `slice.verify` is deleted once an arbitration is consumed, so the archive on
 * the Slice is the one source of truth; a voided record carries no decision and never reads as an answer.
 * @param slice - the Slice record
 * @returns `{ count, decisions }`; `count` is the number of received records, `decisions` is
 *   `[{ part, round, id, result, evidence }]`
 */
function arbitrationArchiveOf(slice) {
  const history = Array.isArray(slice?.arbitrationHistory) ? slice.arbitrationHistory : []
  const received = history.filter((record) => isPlainObject(record)
    && textField(record.ingestedAt) !== ''
    && !Object.hasOwn(record, 'invalidatedAt'))
  const decisions = []
  for (const record of received) {
    for (const decision of Array.isArray(record.decisions) ? record.decisions : []) {
      if (!isPlainObject(decision)) continue
      const id = textField(decision.id)
      if (id === '') continue
      decisions.push({
        part: textField(record.part),
        round: Number.isInteger(record.round) ? record.round : null,
        id,
        result: textField(decision.result),
        evidence: textField(decision.evidence)
      })
    }
  }
  return { count: received.length, decisions }
}

/**
 * The counts the new-protocol appendix separates. Each kind of conclusion is counted on its own: a
 * machine-verified round is not an independent review, an arbitration is not a dispatch, a problem the
 * Lead could not run is not a problem the Reviewer never answered, and a backlog entry is neither a pass
 * nor a blocker. The backlog count covers this Slice only.
 * @param options - `{ reviews, module, slice, unknownGroups, issues }`
 * @returns the counts
 */
function convergenceModeCountsOf({ reviews, module, slice, unknownGroups, issues } = {}) {
  const delivery = isTeamDelivery(slice)
  const rounds = (Array.isArray(reviews) ? reviews : []).filter((review) => review?.skipped !== true)
  const count = (mode) => rounds.filter((review) => reviewModeOf(review) === mode).length
  const unknown = (Array.isArray(unknownGroups) ? unknownGroups : [])
    .reduce((sum, group) => sum + group.unknown.length + group.unverifiable.length, 0)
  const unverified = (Array.isArray(issues) ? issues : [])
    .filter((issue) => issue?.verifyResult === 'unverified').length
  // Closed by the plugin's own evidence: a problem count, never a round count.
  const machineClosed = (Array.isArray(issues) ? issues : [])
    .filter((issue) => issue?.closedBy === 'machine').length
  const backlogFacts = delivery ? sliceBacklogFactsOf(module, slice) : backlogFactsOfSlice(module, slice)
  const leadChoices = delivery ? leadChoiceFactsOf({ slice, issues, reviews }) : []
  const leadOutcome = (outcome) => leadChoices.filter((fact) => textField(fact.decision.outcome) === outcome).length
  return {
    machine: count('machine'),
    machineClosed,
    directed: count('directed'),
    independent: count('independent'),
    arbitrations: arbitrationArchiveOf(slice).count,
    expertFixes: usageCountOf(slice, 'expertFixes'),
    unverified,
    unknown,
    backlog: backlogFacts.length,
    ...(delivery ? {
      leadChoices: leadChoices.length,
      leadFix: leadOutcome('fix'),
      leadAccept: leadOutcome('accept'),
      leadBacklog: leadOutcome('backlog'),
      leadFixClosed: leadChoices.filter((fact) => textField(fact.decision.outcome) === 'fix' && fact.closed).length,
      leadHistorical: leadChoices.filter((fact) => fact.historical).length,
      userDecisions: (Array.isArray(issues) ? issues : [])
        .filter((issue) => isPlainObject(issue) && isPlainObject(issue.userDecision)).length,
      leadBacklogEntries: backlogFacts.filter((item) => item.sourceKind === 'lead-choice').length,
      userBacklog: backlogFacts.filter((item) => item.sourceKind === 'user').length,
      autoBacklog: backlogFacts.filter((item) => item.sourceKind === 'auto').length
    } : {})
  }
}

/**
 * The appendix that tells the ways a new-protocol Slice reached its conclusions apart. Nothing here
 * turns an unverified item, an unanswered checklist item or a backlog entry into a pass or a blocker.
 * @param options - `{ reviews, module, slice, unknownGroups, issues }`
 * @returns Markdown lines
 */
function convergenceModeSection({ reviews, module, slice, unknownGroups, issues } = {}) {
  const counts = convergenceModeCountsOf({ reviews, module, slice, unknownGroups, issues })
  const arbitration = arbitrationArchiveOf(slice)
  const delivery = isTeamDelivery(slice)
  return [
    '## 附：复核方式',
    '',
    '这一片按新协议（首轮开工时固定）执行，下面把每一种结论和未解决项分开列；它们不能互相代替：',
    '',
    `- 机器验收：${counts.machine} 轮（插件按冻结用例在显式支持观察值的预配置测试上核验，没有派 Reviewer）`,
    `- 机器验收关项：${counts.machineClosed} 个（插件用自己的证据关闭，按问题计，不是按轮数）`,
    `- 定向复核：${counts.directed} 轮（只把未覆盖项和直接回归交 Reviewer）`,
    `- 独立终审：${counts.independent} 轮（另派独立 Reviewer 完整复核）`,
    `- 技术裁决：${counts.arbitrations} 次（Designer 只在争议、方案矛盾或同根两次失败时介入）`,
    `- 专家补修：${counts.expertFixes} 次（一次性裁决允许的新方法修复，不是常规派发）`,
    `- 未核实（实测）：${counts.unverified} 项（按问题实测时测不了；不算通过，也不算驳回）`,
    `- 审查者没答：${counts.unknown} 项（Reviewer 在结果里交了 unknown 或 unverifiable；不算通过，也不算阻塞）`,
    delivery
      ? `- 本片待办：${counts.backlog} 条（Lead 取舍转待办 ${counts.leadBacklogEntries} 条、`
        + `用户决定转待办 ${counts.userBacklog} 条、插件默认转 ${counts.autoBacklog} 条；都没在本片解决）`
      : `- 本片待办：${counts.backlog} 条（没在本片解决，记在模块待办里）`,
    ...(delivery
      ? [
        `- Lead 普通组取舍：${counts.leadChoices} 项（`
          + (counts.leadFixClosed > 0 ? `修复承诺 ${counts.leadFix}（已闭环 ${counts.leadFixClosed}）` : `修复承诺 ${counts.leadFix}`)
          + `、接受现状 ${counts.leadAccept}、转待办 ${counts.leadBacklog}`
          + (counts.leadHistorical > 0 ? `；含历史记录 ${counts.leadHistorical} 项` : '') + '）',
        `- 用户决定：${counts.userDecisions} 项（来自 resolve，不是 Lead 取舍）`
      ]
      : []),
    ...(arbitration.decisions.length === 0
      ? []
      : [
        '',
        'Designer 裁决的结论（每条只对当段当次有效，不代替审查和验收）：',
        '',
        ...arbitration.decisions.map((decision) => `- ${decision.part === '' ? '' : `${decision.part} `}`
          + `${decision.round === null ? '裁决' : `第 ${decision.round} 轮裁决`}：`
          + `${decision.id} → ${decision.result}${decision.evidence === '' ? '（没有写证据）' : `（证据：${decision.evidence}）`}`)
      ]),
    ''
  ]
}

/** The one-line version of the new-protocol counts for the brief report. */
function convergenceModeBriefLine(counts, { delivery = false } = {}) {
  return `复核方式：机器验收 ${counts.machine} 轮、机器关项 ${counts.machineClosed} 个、`
    + `定向复核 ${counts.directed} 轮、独立终审 ${counts.independent} 轮、`
    + `技术裁决 ${counts.arbitrations} 次、专家补修 ${counts.expertFixes} 次；`
    + `未核实（实测）${counts.unverified} 项、审查者没答 ${counts.unknown} 项，本片待办 ${counts.backlog} 条`
    + (delivery
      ? `（Lead 取舍转待办 ${counts.leadBacklogEntries} 条）；`
        + `Lead 取舍 ${counts.leadChoices} 项（`
        + (counts.leadFixClosed > 0 ? `修复承诺 ${counts.leadFix}（已闭环 ${counts.leadFixClosed}）` : `修复承诺 ${counts.leadFix}`)
        + `、接受现状 ${counts.leadAccept}、转待办 ${counts.leadBacklog}`
        + (counts.leadHistorical > 0 ? `；含历史记录 ${counts.leadHistorical} 项` : '') + '）、'
        + `用户决定 ${counts.userDecisions} 项`
      : '')
}

/**
 * The ending column of one issue. The stored outcome is the base; the two facts that change
 * what it means — a verification that could not decide, and a default move to the backlog —
 * are added instead of being dropped.
 * @param issue - one stored issue
 * @returns the cell text
 */
function issueEndingOf(issue, { delivery = false } = {}) {
  let text = outcomeText(issue?.outcome)
  if (text === '没定' && issue?.status === 'claimed-fixed') text = 'Tasker 说修了，还没复审'
  // A promised fix is only "not closed yet" while the issue is still open; once it really closes the
  // stored outcome is what the reader should see (the choice reason stays in the evidence column).
  const promisedOpen = issue?.status === 'open' || issue?.status === 'claimed-fixed' || issue?.status === 'question'
  if (delivery && issue?.choiceOutcome === 'fix' && promisedOpen) text = '承诺修复（还没闭环）'
  if (delivery && issue?.choiceOutcome === 'accept') text += '（Lead 取舍，不是已修，也不是误报）'
  if (delivery && issue?.choiceOutcome === 'backlog') text += '（Lead 取舍）'
  if (delivery && issue?.userDecision?.outcome === 'backlog' && issue?.choiceOutcome !== 'backlog') {
    text += '（用户决定）'
  }
  if (issue?.closedBy === 'machine' && text !== '没定') text += '（机器验收关项）'
  if (issue?.verifyResult === 'unverified' && text !== '没定') text += '（未核实，不算已修）'
  if (issue?.autoBacklog === true && text !== '没定') text += '（插件默认转，不是用户裁决）'
  return text
}

/** One row per issue. */
function issueRows(issues, { delivery = false } = {}) {
  return (Array.isArray(issues) ? issues : []).map((issue) => (
    `| ${cell(issue?.id)} | ${cell(severityText(issue?.severity))} | ${cell(issue?.issue)} | ${cell(issueEndingOf(issue, { delivery }))} | ${cell(outcomeBasis(issue, { delivery }))} |`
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

/**
 * The review rounds the user skipped: they carry no review conclusion, so they are named
 * together with the user's own words instead of being counted as a round that found nothing.
 * @param reviews - the skipped review rounds
 * @returns the Markdown lines, empty when no round was skipped
 */
function skippedRoundLines(reviews) {
  const list = (Array.isArray(reviews) ? reviews : []).filter((review) => review?.skipped === true)
  if (list.length === 0) return []
  return [
    '跳过的审查轮（这一轮没有审查结论，不是通过）：',
    '',
    ...list.map((review) => {
      const skip = review?.skip ?? {}
      const stage = stageTextOf(skip?.stage ?? 'review')
      const scope = skipScopeTextOf(skip?.scope)
      const quote = textField(skip?.userQuote) || textField(review?.userQuote)
      const at = textField(skip?.at) || textField(review?.at)
      const parts = [`${reviewRoundTextOf(review?.part, review?.round)}：跳过${stage}（${scope}）`]
      parts.push(quote === '' ? '没有记录用户原话' : `用户原话「${quote}」`)
      if (at !== '') parts.push(`时间：${at}`)
      return `- ${parts.join('；')}`
    }),
    ''
  ]
}

/**
 * The review appendix of a stage report: one line per round, every issue with its outcome, and the
 * un-fixed problems and questions listed on their own. The unverified data a Reviewer sent back and
 * the backlog the plugin filled by default are listed too; neither is a pass and neither is a blocker.
 * @param options - `{ reviews, issues, module, style, slice }`; `module` carries the backlog entries,
 *   `style` is `'brief'` to keep only the problems that are still open, and `slice` is the Slice the
 *   report is about. A Slice on the convergence protocol adds the "复核方式" appendix; every other
 *   Slice (including a module written before the field existed) renders the appendix it always had
 * @returns the Markdown lines
 */
export function renderReviewAppendix({ reviews, issues, module, style, slice } = {}) {
  const list = Array.isArray(issues) ? issues : []
  const brief = style === 'brief'
  const newFlow = slice?.reviewFlow === 2
  const delivery = isTeamDelivery(slice)
  const questions = (issue) => issue?.question === true
  const skippedRounds = (Array.isArray(reviews) ? reviews : []).filter((review) => review?.skipped === true)
  const unknownGroups = reviewUnknownGroupsOf(reviews)
  // A report is about one Slice: the new protocol shows only this Slice's automatic backlog, never the
  // whole module's, so an old problem of another Slice is not read as this Slice's unfinished work.
  // A delivery-protocol Slice reads every backlog entry of this Slice with its source (Lead choice,
  // user ruling or plugin default) so "待办" is never confused with a Lead's accept or a user's ruling.
  const backlog = delivery
    ? sliceBacklogFactsOf(module, slice)
    : (newFlow ? backlogFactsOfSlice(module, slice) : backlogFactsOf(module))
  // The round-by-round problem history is evidence of how the code got here; a brief report keeps every
  // problem that is still open and the questions, and leaves the closed history out.
  const shownIssues = brief
    ? list.filter((issue) => isUnfinishedIssue(issue) || questions(issue))
    : list
  const lines = [
    '## 附：审查结果',
    '',
    newFlow
      ? table(['段', '轮次', '方式', '档位', '🔴', '必须修', '🟡', '🟢', '疑问'], reviewRows(reviews, { newFlow }), '（没有审查记录）')
      : table(['段', '轮次', '范围', '档位', '🔴', '必须修', '🟡', '🟢', '疑问'], reviewRows(reviews), '（没有审查记录）'),
    '',
    ...effortNoteLines(reviews),
    ...skippedRoundLines(skippedRounds),
    '问题清单：',
    '',
    table(['编号', '级别', '问题', '结局', '依据'], issueRows(shownIssues, { delivery }), brief ? '（没有未解决的问题）' : '（没有问题）'),
    '',
    '没修的问题：',
    '',
    ...unfinishedIssueLines(list, { newFlow }),
    '',
    '疑问（不触发修复）：',
    '',
    ...questionIssueLines(list),
    ''
  ]
  lines.push(...reviewUnknownSection(unknownGroups))
  if (delivery) {
    lines.push(...leadChoiceSectionOf({ slice, issues: list, reviews }))
    lines.push(...userDecisionSectionOf({ issues: list }))
  }
  lines.push(...backlogSection(backlog, { delivery }))
  if (newFlow) lines.push(...convergenceModeSection({ reviews, module, slice, unknownGroups, issues: list }))
  return lines
}

/**
 * Whether the design stage really was skipped for this Slice, and how. A module written before the
 * workflow existed stores no mode and no skip rules, so it gets the old waiver wording untouched.
 * @param options - `{ module, mode, skips }`
 * @returns `{ byMode, record }`, or null when no design skip applies (or the module predates workflows)
 */
function designSkipOf({ module, mode, skips } = {}) {
  if (textField(module?.workflow) === '') return null
  const effective = textField(mode) !== '' ? textField(mode) : textField(module?.workflow)
  if (impliedSkips(effective).includes('design')) return { byMode: true, record: null }
  const applied = (Array.isArray(skips) ? skips : [])
    .filter((record) => record !== null && typeof record === 'object' && record?.stage === 'design'
      && skipStateOf(record).kind === 'applied')
  if (applied.length > 0) return { byMode: false, record: applied[applied.length - 1] }
  return null
}

/**
 * The design-waiver appendix of a stage report. It never stands in for the evidence sections: a waived
 * Slice still went through the same design validation, baseline snapshot, check and review. A design
 * stage that never ran is named as skipped instead of claiming the full design flow.
 * @param options - `{ module, slice, mode, skips }`
 * @returns the Markdown lines
 */
function waiverAppendix({ module, slice, mode, skips } = {}) {
  const summary = waiverSummaryOf(module)
  const lines = [
    '## 附：设计豁免',
    '',
    `${waiverCountTextOf(summary)}。`,
    ''
  ]
  // A module that recorded a workflow can say what really happened; an older module keeps its wording.
  const workflowKnown = textField(module?.workflow) !== ''
  const designSkip = designSkipOf({ module, mode, skips })
  if (designSkip !== null) {
    const how = designSkip.byMode
      ? `本片按流程模式 ${textField(mode) !== '' ? textField(mode) : textField(module?.workflow)} 跳过了设计阶段`
      : `本片按用户要求跳过了设计阶段${textField(designSkip.record?.userQuote) === '' ? '（没有记录原话）' : `（原话「${textField(designSkip.record?.userQuote)}」）`}`
    lines.push(`${how}，没有 Designer 派发，也没有设计确认；报告后面记的实际阶段才是这一片做过的阶段。`, '')
    return lines
  }
  if (slice?.waiver?.byUser !== true) {
    lines.push(workflowKnown
      ? '本片未豁免 Designer 派发；设计与其余阶段以报告各附录里的实际记录为准。'
      : '本片未豁免 Designer，按完整设计流程执行。', '')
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
    workflowKnown
      ? '本片仅豁免 Designer 派发；其余阶段以报告各附录里的实际记录为准，跳过的阶段会单独写明。'
      : '本片仅豁免 Designer 派发，设计校验、基线快照、检查与审查均按标准流程执行。',
    ''
  )
  return lines
}

/**
 * The appendix of a Slice that runs in the whole-slice review mode: all designed parts were implemented
 * together and reviewed once, so the report names the deferred parts and never calls them skipped or
 * individually passed.
 * @param slice - the Slice record
 * @returns the Markdown lines, empty when the Slice is not in the whole-slice mode
 */
function wholeSliceAppendix(slice) {
  if (!isWholeSlice(slice)) return []
  const deferred = (Array.isArray(slice?.reviewDeferred?.parts) ? slice.reviewDeferred.parts : [])
    .map((item) => String(item ?? '').trim())
    .filter((item) => item !== '')
  return [
    '## 附：整片审查模式（whole-slice）',
    '',
    '本片按 `reviewMode: "whole-slice"` 分段/并行实施、整片审查：设计原分的各段作为并行工作流一起完成，'
      + '最终只做一次检查、一次整片审查、一次报告和一次验收。',
    deferred.length > 0
      ? `各段未单独审查（延后到整片统一审查，不是跳过，也不是各段通过）：${deferred.join('、')}。`
      + '本报告的审查记录与问题覆盖整片改动和全部编号要求。'
      : '本片没有多段拆分，整片一次审查。',
    ''
  ]
}

/**
 * Render the stage report of one Slice.
 *
 * The report states what the Tasker says it did and what the plugin collected, and it keeps the
 * missing parts visible: a skipped stage, a check that never ran, a missing baseline, a manual
 * implementation, a real failure, an unverified review item and an unresolved issue are all printed
 * with the record they come from. The short form leads with those facts; neither form turns any of
 * them into a pass.
 *
 * Every input is optional for compatibility with the modules written before workflows existed. A
 * report of such a module renders exactly the document it always did.
 * @param options - `{ module, slice, results, check, verifications, patchStats, reviews, issues,
 *   moduleCl, metaHints, requirementEvidence, requirementPart, style, mode, skips, checks }`;
 *   `results` is the validated Tasker delivery file, `check` the check record, `patchStats` the
 *   parsed patch stats, `reviews` and `issues` the review history of the Slice, `moduleCl` the
 *   changelist of a P4 workspace, `metaHints` its missing `.meta` reminders, `requirementEvidence`
 *   what the Tasker claimed for the requirements this round verified, and `requirementPart` the part
 *   those records belong to. `style` is `'brief'` for the short form, `mode` the effective workflow
 *   mode, `skips` the `skipHistory(module, slice)` records, `checks` the check entries of the Slice,
 *   and `humanPatch` the human review patch record; without it no human patch lines are added
 * @returns the Markdown report
 */
export function renderReport({
  module, slice, results, check, verifications, patchStats, reviews, issues, moduleCl, metaHints,
  requirementEvidence, requirementPart, style, mode, skips, checks, humanPatch, finalCheck = null
} = {}) {
  const report = results?.report ?? {}
  const id = String(slice?.id ?? '')
  const title = String(slice?.title ?? module?.title ?? '')
  const brief = style === 'brief'
  const checkNumber = Number.isInteger(check?.n) ? `第 ${check.n} 次检查` : '最近一次检查'
  const checkFacts = checkFactsOf({ check, checks })
  const skipList = (Array.isArray(skips) ? skips : [])
    .filter((record) => record !== null && typeof record === 'object' && !Array.isArray(record))
  // A skip that was applied stays applied even if it was taken back later; a record that never took
  // effect is not a skipped stage. Mode-implied skips already have their own line above.
  const standingSkips = skipList.filter((record) => {
    if (skipStateOf(record).kind === 'revoked') return false
    return textField(record?.source) !== 'mode'
  })
  const evidenceCounts = evidenceCountsOf(verifications)
  const evidenceRisk = evidenceCounts.skipped > 0 || evidenceCounts.failed > 0 || evidenceCounts.unknown > 0
  const modeLine = modeLineOf({ module, slice, mode })
  const unknownGroups = reviewUnknownGroupsOf(reviews)
  const backlog = backlogFactsOf(module)
  // The delivery protocol counts every backlog entry of this Slice and keeps its source (Lead choice,
  // user ruling, plugin default) apart from the other outcomes; old modules keep their old reading.
  const sliceBacklog = isTeamDelivery(slice) ? sliceBacklogFactsOf(module, slice) : null
  const missingSources = missingSourceLinesOf({ verifications, issues })
  const attention = attentionBulletsOf({
    skipList: standingSkips, checkFacts, checkNumber, slice, issues, reviews, backlog, sliceBacklog, unknownGroups,
    missingSources
  })
  const qualifiers = []
  if (checkFacts.skipped) qualifiers.push('那次检查被跳过，不是通过')
  if (checkFacts.unbased) qualifiers.push('没有基线快照，差异归属未确认')
  const evidenceHeader = `证据来自${checkNumber}`
    + `${qualifiers.length === 0 ? '' : `（${qualifiers.join('；')}）`}`
    + `；机器 patch 指纹：${String(check?.patchSha256 ?? '（没有 patch）')}`
  const sourceNoteLines = sourceNotes(verifications)
  const checkState = checkStateAppendix({ checkNumber, checkFacts, skipList, slice, verifications })
  const reviewAppendix = renderReviewAppendix({ reviews, issues, module, style: brief ? 'brief' : 'full', slice })
  const assets = Array.isArray(results?.assetRequests) ? results.assetRequests : []
  const includeDeclared = (Array.isArray(results?.includeExceptions) && results.includeExceptions.length > 0)
    || (Array.isArray(check?.include?.excepted) && check.include.excepted.length > 0)
  // A brief report leads with what decides acceptance, then keeps the evidence sections as they are: the
  // words of the Tasker that are not evidence and the sections that are empty are the only things cut.
  const briefBullets = []
  if (modeLine !== null) briefBullets.push(modeLine)
  // A check without a baseline never judged a change of this Slice against a before picture, so its
  // material result is not the same sentence as a machine check that really passed. A pass with items
  // left unverified says so on the same line instead of reading as a clean pass.
  if (checkFacts.passed === true && !checkFacts.skipped && !checkFacts.unbased) {
    const caveat = evidenceCounts.skipped > 0
      ? `（另有 ${evidenceCounts.skipped} 项验证没跑，见证据表；没跑的不算通过）`
      : (evidenceCounts.unknown > 0 ? `（另有 ${evidenceCounts.unknown} 项验证结果未知）` : '')
    briefBullets.push(`机器检查：${checkNumber}通过${caveat}`)
  }
  else if (checkFacts.passed === false) briefBullets.push(`机器检查：${checkNumber}没通过`)
  else if (checkFacts.unbased) briefBullets.push('机器检查：没有基线快照，只读取了现有材料，没有断言通过')
  else if (!checkFacts.skipped) briefBullets.push('机器检查：结论未知（记录里没有通过或不通过）')
  briefBullets.push(...attention)
  briefBullets.push(evidenceCountLineOf(verifications))
  // A new-protocol Slice leads its short form with how it converged: a machine-verified round, an
  // independent review and an arbitration are different evidence and must never read as one.
  if (slice?.reviewFlow === 2) {
    briefBullets.push(convergenceModeBriefLine(
      convergenceModeCountsOf({ reviews, module, slice, unknownGroups, issues }),
      { delivery: isTeamDelivery(slice) }
    ))
  }
  const briefSection = [
    '## 简报',
    '',
    ...briefBullets.map((line) => `- ${line}`),
    // This line may only appear when the evidence itself has nothing left out: a skipped or failed
    // verification is a fact, not an empty report.
    ...(attention.length === 0 && !evidenceRisk ? ['- 没有其他需要你知道的风险项。'] : []),
    '',
    '每一条失败、跳过、未核实和未解决项的证据（命令、退出码、日志、检查记录路径）都在下面的附录里，通过的项目也保留在证据表中。',
    ''
  ]
  const attentionSection = (modeLine === null && attention.length === 0)
    ? []
    : [
      '## 需要你知道的',
      '',
      ...[...(modeLine === null ? [] : [modeLine]), ...attention].map((line) => `- ${line}`),
      ''
    ]
  const assetSection = (brief && assets.length === 0)
    ? []
    : [
      '## 附：Tasker 说需要你处理的场景或资产',
      '',
      '以下内容由 Tasker 申报，插件没有核实：',
      '',
      ...assetRequestLines(results?.assetRequests),
      ''
    ]
  const includeSection = (brief && !includeDeclared)
    ? []
    : [
      '## 附：Tasker 申报的 include 例外',
      '',
      '以下内容由 Tasker 申报，插件没有核实：',
      '',
      ...includeExceptionLines(results, check),
      ''
    ]
  const selfCheckSection = brief
    ? []
    : [
      '## 附：Tasker 自述',
      '',
      '以下是 Tasker 自己写的检查说明，仅供参考，不作为证据：',
      '',
      String(results?.selfCheck ?? '').trim() === '' ? '（没有写）' : String(results?.selfCheck).trim(),
      ''
    ]
  const missingSourceSection = missingSources.length === 0
    ? []
    : ['缺少来源说明的证据：', '', ...missingSources.map((line) => `- ${line}`), '']
  return [
    `# ${id} 报告：${title}`,
    '',
    ...(Number.isInteger(moduleCl) ? [`模块 CL：${moduleCl}`, ''] : []),
    ...(brief ? briefSection : attentionSection),
    ...deliveryFinalCheckSection(finalCheck),
    ...proseSection('做了什么', report.done),
    ...proseSection('问题和取舍', report.issues),
    ...proseSection('下一步', report.next),
    ...waiverAppendix({ module, slice, mode, skips }),
    ...wholeSliceAppendix(slice),
    '## 附：证据',
    '',
    evidenceHeader,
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
    ...(sourceNoteLines.length === 0 ? [] : ['证据的来源和原话：', '', ...sourceNoteLines, '']),
    ...missingSourceSection,
    ...requirementEvidenceAppendix({ slice, requirementEvidence, requirementPart }),
    ...checkState,
    '## 附：改动文件',
    '',
    table(['文件', '增加行', '删除行'], fileRows(patchStats), '（没有改动文件）'),
    '',
    ...reviewAppendix,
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
    ...assetSection,
    ...pluginFindingLines(checkNumber, metaHints),
    '',
    ...includeSection,
    ...selfCheckSection
  ].join('\n')
}

/** The buckets a final re-verification prints its findings under; none of them is a pass. */
const FINAL_CHECK_BUCKETS = Object.freeze([
  ['hard', '超阈或硬失败（已证实的失败，不能当通过）'],
  ['skipped', '跳过（没有判定，不是通过）'],
  ['stale', '过期（现场、版本或候选变了）'],
  ['missing', '未核实（缺证，待补）'],
  ['unresolved', '未解决项']
])

/** The sentences of one bucket, in stored order. */
function finalCheckItemsOf(finalCheck, kind) {
  return (Array.isArray(finalCheck?.items) ? finalCheck.items : [])
    .filter((item) => item?.kind === kind)
    .map((item) => String(item?.text ?? ''))
    .filter((text) => text !== '')
}

/** One count line per bucket; the six lines a reader needs are always all printed. */
function finalCheckCountLines(finalCheck, { passed = false } = {}) {
  return [
    passed
      ? '通过：现场、当前候选、冻结政策、必需原件、停写和授权都在写之前重新核过。'
      : '通过：没有（这次末次复核没有通过；下面按类型分开列，不能当成通过）',
    ...FINAL_CHECK_BUCKETS.map(([kind, label]) => {
      const items = finalCheckItemsOf(finalCheck, kind)
      return `${label}：${items.length} 条`
    })
  ]
}

/**
 * The section a written report carries about the final re-verification it was written after.
 *
 * It is printed in the short form and in the full one, and it always prints all six facts: what passed,
 * what failed over the threshold, what was skipped, what is unverified or expired, what is still
 * unresolved and what has to be supplied next. A report is only ever written when nothing blocked, so
 * the pass line here is a record of the checks that really ran - never a substitute for them.
 * @param finalCheck - the result of the final re-verification, or null for an old-protocol Slice
 * @returns Markdown lines, empty when there is no final re-verification
 */
function deliveryFinalCheckSection(finalCheck) {
  if (finalCheck === null || finalCheck === undefined) return []
  const gaps = Array.isArray(finalCheck.gaps) ? finalCheck.gaps : []
  const notes = (Array.isArray(finalCheck.notes) ? finalCheck.notes : []).filter((note) => typeof note === 'string' && note !== '')
  return [
    '## 附：交付末次复核',
    '',
    ...finalCheckCountLines(finalCheck, { passed: gaps.length === 0 }).map((line) => `- ${line}`),
    ...(notes.length === 0 ? [] : ['', '没有当成失败、但你该知道的：', '', ...notes.map((note) => `- ${note}`)]),
    '',
    gaps.length === 0
      ? '补证下一步：没有需要补的；可以让用户看报告后验收。'
      : '补证下一步：先把上面这些补齐再重新出报告；缺口只出说明，不会让这一片前进到已交付。',
    ''
  ]
}

/**
 * The explanation a report or an acceptance returns instead of advancing.
 *
 * Nothing here is written to the module and no status moves: a gap is something a person has to read,
 * not a delivery. Both forms list the same six facts; the full form adds every sentence behind them.
 * @param options - `{ module, slice, finalCheck, style, action }`; `action` is `'report'` or `'accept'`
 * @returns the Markdown explanation
 */
export function renderDeliveryGapReport({ module = null, slice = null, finalCheck = null, style = 'full', action = 'report' } = {}) {
  const id = String(slice?.id ?? '')
  const title = String(slice?.title ?? module?.title ?? '')
  const brief = style === 'brief'
  const verb = action === 'accept' ? '验收' : '出报告'
  const notes = (Array.isArray(finalCheck?.notes) ? finalCheck.notes : []).filter((note) => typeof note === 'string' && note !== '')
  const lines = [
    `# ${id} 缺口说明：${title}`,
    '',
    `这一片现在不能${verb}。缺口只出说明：没有写「通过」，也没有推进状态。`,
    '',
    '## 末次复核',
    '',
    ...finalCheckCountLines(finalCheck, { passed: false }).map((line) => `- ${line}`),
    '',
    ...(brief ? [] : FINAL_CHECK_BUCKETS.flatMap(([kind, label]) => {
      const items = finalCheckItemsOf(finalCheck, kind)
      if (items.length === 0) return []
      return [`### ${label}`, '', ...items.map((text) => `- ${text}`), '']
    })),
    ...(notes.length === 0 ? [] : ['没有当成失败、但你该知道的：', '', ...notes.map((note) => `- ${note}`), '']),
    '补证下一步：先补齐上面这些（按类型分开），再重新调用；'
      + `${verb}前会再核一次现场、候选、政策、必需原件、停写和授权，缺一项都不放行。`,
    ''
  ]
  return lines.join('\n')
}
