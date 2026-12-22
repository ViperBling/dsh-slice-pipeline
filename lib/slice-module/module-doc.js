/**
 * The workflow policy questions the page and the status line ask: they are all answered by
 * `workflow.js`, so the page never grows a second copy of "which stages did the user skip".
 */
import {
  MODE_TEXT, SKIP_SCOPE_TEXT, STAGE_TEXT, activeSkipRulesOf, modeOf, skippedStagesOf, stageTextOf, workflowDeclared
} from './workflow.js'
import { isConsentDecisionOf, sliceProtocolGenerationOf } from './delivery-consent.js'
import { interruptionStateOf, suspensionStateOf } from './delivery-suspension.js'

/** Chinese labels for the outline states stored in `module.json`. */
export const OUTLINE_STATUS_TEXT = {
  none: '未导入',
  draft: '草稿',
  // The user skipped the stage outline: no outline will be written, and the module starts from one
  // Slice built out of the contract. It is deliberately not `approved`: nobody approved anything.
  skipped: '已跳过（直接开始）',
  approved: '已批准'
}

/**
 * Whether Slices may start: the outline was really approved by the user, the outline stage was
 * skipped (a direct mode, or a user who asked for no outline), or an existing draft has its approval
 * skipped. A Slice action that gates on this asks the same question the status summary answers.
 * @param module - the module document
 * @returns true when the outline stage does not stand in the way any more
 */
export function outlineReadyForSlices(module) {
  const outline = isPlainObject(module?.outline) ? module.outline : {}
  const status = String(outline.status ?? 'none')
  if (status === 'approved' || status === 'skipped') return true
  return status === 'draft' && outline.approvalSkipped === true
}

/**
 * The outline state as one Chinese label, with the reason behind a ready outline. Only a real
 * `outline-approve` records a user approval and its quote; the synthetic `approved` of a direct mode
 * and the skipped states say so instead of reading like a user decision.
 * @param module - the module document
 * @returns the label
 */
export function outlineStateTextOf(module) {
  const outline = isPlainObject(module?.outline) ? module.outline : {}
  const status = String(outline.status ?? 'none')
  if (status === 'approved') {
    if (outline.source === 'workflow') return '无需大纲（直接开始）'
    if (outline.source === 'skip') return '已按用户要求跳过（不算批准）'
    return OUTLINE_STATUS_TEXT.approved
  }
  if (status === 'draft' && outline.approvalSkipped === true) return '草稿（批准已跳过）'
  return OUTLINE_STATUS_TEXT[status] ?? OUTLINE_STATUS_TEXT.none
}

/** Chinese labels for the slice states stored in `module.json`. */
export const SLICE_STATUS_TEXT = {
  planned: '已排期',
  designing: '设计中',
  designed: '设计稿待确认',
  implementing: '实现中',
  checked: '检查通过',
  reviewing: '审查中',
  verifying: '核实中',
  checking: '检查中',
  fixing: '修复中',
  reviewed: '这一轮审查通过',
  // The three "ready" states belong to a stage the user skipped: the material the next action needs
  // exists (a check that only collected the diff, a review that was skipped, a report that was
  // skipped), so the next step is named exactly and no fake pass is stored.
  'review-ready': '可审查（检查没给通过结论，材料是当前改动）',
  'report-ready': '可报告（有阶段没做或没核实，报告里要写清）',
  'accept-ready': '可验收（报告已跳过）',
  delivered: '已交报告',
  accepted: '已验收',
  submitted: '已提交',
  // The user skipped the acceptance itself: the Slice is over, but nothing about it was accepted.
  finished: '已结束（未验收）',
  reverted: '已退回',
  abandoned: '已放弃',
  blocked: '等你决定'
}

/** Chinese labels for the reasons a slice can be blocked. */
export const BLOCKED_KIND_TEXT = {
  scope: '范围外文件',
  contract: '契约问题',
  split: '需要拆分',
  'fix-limit': '修复轮次用完了还有问题',
  dispute: '同一个问题争了两轮',
  budget: '派发次数用完了',
  'review-contract': '审查发现要改契约',
  'dependency-reverted': '依赖的 Slice 已退回',
  'dependency-abandoned': '依赖的 Slice 已放弃'
}

const SIZE_TEXT = { small: '小', medium: '中', large: '大' }

/** Every decision kind `decide` accepts; a decision recorded without one keeps an empty kind. */
export const DECISION_KINDS = [
  'goal', 'non-goal', 'acceptance', 'constraint', 'edge-case', 'scope', 'other'
]

/** The kinds a Slice has to align on before a Designer is dispatched. */
export const REQUIRED_DECISION_KINDS = ['goal', 'non-goal', 'acceptance', 'constraint']

/** The kinds the alignment table prints, required and suggested alike. */
export const ALIGNMENT_KINDS = ['goal', 'non-goal', 'acceptance', 'constraint', 'edge-case', 'scope']

/** Chinese labels for the decision kinds; `other` and an empty kind never count as alignment. */
export const DECISION_KIND_TEXT = {
  goal: '目标',
  'non-goal': '非目标',
  acceptance: '验收',
  constraint: '硬约束',
  'edge-case': '边界情况',
  scope: '范围',
  other: '其他'
}

/** The wording the alignment table and the `slice-start` reminder use for a gap. */
const ALIGNMENT_MISSING = '⚠ 未对齐'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The id of one decision entry, which an older document may also store as a bare string. */
function decisionIdOf(decision) {
  return typeof decision === 'string' ? decision : String(decision?.id ?? '')
}

/** The kind of one decision, or '' for a decision recorded before kinds existed. */
function decisionKindOf(decision) {
  const kind = isPlainObject(decision) && typeof decision.kind === 'string' ? decision.kind : ''
  return DECISION_KIND_TEXT[kind] === undefined ? '' : kind
}

/** The Chinese label of one decision's kind, or '' when the decision carries none. */
export function decisionKindTextOf(decision) {
  const kind = decisionKindOf(decision)
  return kind === '' ? '' : DECISION_KIND_TEXT[kind]
}

/**
 * A decision id with its Chinese label in parentheses, e.g. one `non-goal` decision shows its id
 * followed by 「（非目标）」. A decision recorded before kinds existed prints the bare id, so an old
 * `module.json` renders exactly as it did before.
 * @param decision - one decision entry (an object, or a bare id string)
 * @returns the id, with the label in parentheses when the decision has a kind
 */
export function decisionIdTextOf(decision) {
  const label = decisionKindTextOf(decision)
  return `${decisionIdOf(decision)}${label === '' ? '' : `（${label}）`}`
}

/**
 * The decisions one Slice has to obey: the module-level ones (no `affects`) plus the ones naming it.
 * A project trial consent record is not one of them: it is a ledger entry about the protocol, not a
 * rule about the work.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns the decision entries, in module order
 */
export function sliceDecisionsOf(module, sliceId) {
  const decisions = Array.isArray(module?.contract?.decisions) ? module.contract.decisions : []
  const id = String(sliceId ?? '')
  return decisions.filter((decision) => {
    if (!isPlainObject(decision)) return false
    // A project trial consent record is a ledger entry, not a business rule: no Slice has to obey it,
    // so it never enters this scope, and therefore never the alignment table, a task book or the
    // design argument input a dispatched attempt is bound to. `renderModuleDoc` still prints it.
    if (isConsentDecisionOf(decision)) return false
    const affects = Array.isArray(decision.affects) ? decision.affects : []
    return affects.length === 0 || (id !== '' && affects.includes(id))
  })
}

/**
 * Apply every replacement that reaches one Slice: a decision `E` carrying `replaces: D` takes `D` back
 * everywhere when `E.affects` is empty and only on the Slices `E.affects` names otherwise. The same
 * decision can therefore be void on one Slice and still in force on another.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns `{ decisions, effective, replacedBy }`; `decisions` is the Slice scope before filtering and
 *   `replacedBy` maps a voided decision id to the id that took it back
 */
function replacementStateOf(module, sliceId) {
  const decisions = sliceDecisionsOf(module, sliceId)
  const id = String(sliceId ?? '')
  const replacedBy = new Map()
  for (const replacer of decisions) {
    const target = typeof replacer?.replaces === 'string' ? replacer.replaces : ''
    if (target === '') continue
    const affects = Array.isArray(replacer.affects) ? replacer.affects : []
    if (affects.length > 0 && (id === '' || !affects.includes(id))) continue
    // The first replacement in module order is the one the history line names; a later one only
    // repeats that the same decision is gone.
    if (!replacedBy.has(target)) replacedBy.set(target, decisionIdOf(replacer))
  }
  const effective = decisions.filter((decision) => !replacedBy.has(decisionIdOf(decision)))
  return { decisions, effective, replacedBy }
}

/**
 * The decisions one Slice still has to obey: the Slice scope minus everything a replacement took back.
 * Coverage counting, the alignment table and the Designer task book all read this one list, so a
 * decision that was replaced can never keep a Slice looking aligned.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns the effective decision entries, in module order
 */
export function effectiveDecisionsOf(module, sliceId) {
  return replacementStateOf(module, sliceId).effective
}

/**
 * The decisions of one Slice that a replacement took back, each with the id that took it back. A task
 * book names them apart from the effective ones so nobody executes a requirement that is gone.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns `[{ decision, replacedBy }]`, in module order
 */
export function replacedDecisionsOf(module, sliceId) {
  const { decisions, effective, replacedBy } = replacementStateOf(module, sliceId)
  const kept = new Set(effective.map(decisionIdOf))
  return decisions
    .filter((decision) => !kept.has(decisionIdOf(decision)))
    .map((decision) => ({ decision, replacedBy: replacedBy.get(decisionIdOf(decision)) ?? '' }))
}

/** The ids of the decisions of one kind, in module order. */
function idsOfKind(decisions, kind) {
  return decisions
    .filter((decision) => decisionKindOf(decision) === kind)
    .map((decision) => decisionIdOf(decision))
}

/** The ids of the decisions no alignment row shows: `other`, plus the ones with no kind at all. */
function unclassifiedIdsOf(decisions) {
  return {
    other: idsOfKind(decisions, 'other'),
    none: decisions.filter((decision) => decisionKindOf(decision) === '').map(decisionIdOf)
  }
}

/**
 * Which decision kinds one Slice covers and which required kinds it still lacks. Only the six kinds the
 * alignment table prints are covered; a decision recorded as `other` or with no kind at all is reported
 * apart in `unclassified` instead of counting as coverage, so the count and the table never disagree.
 * The decisions a replacement took back are gone from both.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns `{ covered: [{ kind, ids }], missing: ['non-goal', …], unclassified: { other: [ids],
 *   none: [ids] } }`
 */
export function decisionAlignmentOf(module, sliceId) {
  const decisions = effectiveDecisionsOf(module, sliceId)
  const covered = ALIGNMENT_KINDS
    .map((kind) => ({ kind, ids: idsOfKind(decisions, kind) }))
    .filter((entry) => entry.ids.length > 0)
  const missing = REQUIRED_DECISION_KINDS
    .filter((kind) => !covered.some((entry) => entry.kind === kind))
  return { covered, missing, unclassified: unclassifiedIdsOf(decisions) }
}

/** The summary cell of one alignment row: the decision texts of that kind, kept to one short line. */
function alignmentSummaryOf(decisions, kind) {
  const texts = decisions
    .filter((decision) => decisionKindOf(decision) === kind)
    .map((decision) => String(decision?.text ?? '').replace(/\s+/g, ' ').trim())
    .filter((text) => text !== '')
  if (texts.length === 0) return ''
  const joined = texts.join('；')
  return joined.length > 100 ? `${joined.slice(0, 99)}…` : joined
}

/** The category cell of one alignment row: the Chinese label plus the kind the next `decide` takes. */
function alignmentKindCell(kind) {
  return `${DECISION_KIND_TEXT[kind] ?? kind}（${kind}）`
}

/**
 * The alignment table the Lead shows the user before a Designer is dispatched: one row per kind, the
 * decision ids behind it and a one-sentence summary, or the missing marker when the kind is a gap. The
 * rows count the effective decisions only, so a gap the table shows is a gap the Slice really has.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns the Markdown table with six category rows
 */
export function alignmentTableOf(module, sliceId) {
  const decisions = effectiveDecisionsOf(module, sliceId)
  const rows = ALIGNMENT_KINDS.map((kind) => {
    const ids = idsOfKind(decisions, kind)
    if (ids.length === 0) {
      return `| ${cell(alignmentKindCell(kind))} | ${ALIGNMENT_MISSING} | ${ALIGNMENT_MISSING} |`
    }
    return `| ${cell(alignmentKindCell(kind))} | ${cell(ids.join('、'))} | ${cell(alignmentSummaryOf(decisions, kind))} |`
  })
  return [
    '| 类别 | 对应编号 | 一句话摘要 |',
    '| :--- | :--- | :--- |',
    ...rows
  ].join('\n')
}

/** The next step one missing-kind sentence names, per branch of `slice-start`. */
const MISSING_NEXT_STEP = {
  designer: '建议先和用户确认再派 Designer',
  waived: '先和用户确认这几类再填设计模板',
  preview: '先用 decide 带对应的 kind 补录，补齐后再不带 preview 调一次 slice-start 正式开工'
}

/**
 * The one sentence a `slice-start` answer adds when a Slice still lacks required kinds; the gap never
 * blocks the action, it only names the next step. The next step is part of the branch, not of the gap: a
 * waived Slice has no Designer to dispatch, and a preview writes nothing at all.
 * @param missing - the `missing` list of `decisionAlignmentOf`
 * @param options - `{ scene }`: `designer` (the default), `waived` or `preview`
 * @returns the sentence, or '' when nothing is missing
 */
export function missingAlignmentTextOf(missing, { scene = 'designer' } = {}) {
  const kinds = (Array.isArray(missing) ? missing : []).filter((kind) => DECISION_KIND_TEXT[kind] !== undefined)
  if (kinds.length === 0) return ''
  const nextStep = MISSING_NEXT_STEP[scene] ?? MISSING_NEXT_STEP.designer
  return `本片还缺这几类对齐：${kinds.map((kind) => alignmentKindCell(kind)).join('、')}，${nextStep}`
}

/**
 * One `status` line naming every recorded decision with its kind label, so the Lead sees which kinds
 * the discussion has already covered.
 * @param module - the module document
 * @returns the line, or null when the module has no decisions
 */
export function decisionIndexTextOf(module) {
  const decisions = Array.isArray(module?.contract?.decisions) ? module.contract.decisions : []
  if (decisions.length === 0) return null
  return `决定：${decisions.map((decision) => decisionIdTextOf(decision)).join('、')}`
}

/** Whether this Slice was started without dispatching a Designer. */
export function isWaivedSlice(slice) {
  return slice?.waiver?.byUser === true
}

/** The active module-level waiver, or null. Older modules never have this key. */
export function activeModuleWaiverOf(module) {
  return module?.waiver !== null && typeof module?.waiver === 'object' && !Array.isArray(module.waiver)
    && module.waiver.active === true
    ? module.waiver
    : null
}

/**
 * The user-facing label of the module-level waiver.
 * @param module - the module document
 * @returns `有（W01，决定 D03）`, `已撤销（W01，由 D05 撤销）` or `无`
 */
export function moduleWaiverLabelOf(module) {
  const waiver = module?.waiver
  if (waiver === null || typeof waiver !== 'object' || Array.isArray(waiver)) return '无'
  if (waiver.active === true) return `有（${String(waiver.id ?? '')}，决定 ${String(waiver.decisionId ?? '')}）`
  return `已撤销（${String(waiver.id ?? '')}，由 ${String(waiver.revokedByDecisionId ?? '')} 撤销）`
}

/**
 * Every Slice of the module that was started without a Designer, plus the module-level waiver.
 * Missing keys are read as "no waiver", so a module written before waivers existed keeps working.
 *
 * A waived Slice that was taken back stays in the count and is marked `reverted`: the record is part
 * of the audit trail, and a number that quietly shrinks would disagree with the Slice line right below
 * it. `status`, `module.md`, the stage report and `close` all report this one result, so the four never
 * show different numbers.
 * @param module - the module document
 * @returns `{ moduleWaiver, moduleWaiverState, label, waivedCount, revertedCount, waivedSlices }`
 */
export function waiverSummaryOf(module) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const waivedSlices = slices
    .filter(isWaivedSlice)
    .map((slice) => ({
      sliceId: String(slice?.id ?? ''),
      source: slice.waiver.source === 'module' ? 'module' : 'slice',
      moduleWaiverId: typeof slice.waiver.moduleWaiverId === 'string' ? slice.waiver.moduleWaiverId : null,
      quote: typeof slice.waiver.quote === 'string' ? slice.waiver.quote : '',
      at: typeof slice.waiver.at === 'string' ? slice.waiver.at : '',
      reverted: slice?.status === 'reverted'
    }))
  const moduleWaiver = module?.waiver !== null && typeof module?.waiver === 'object'
    && !Array.isArray(module.waiver)
    ? module.waiver
    : null
  return {
    moduleWaiver,
    moduleWaiverState: moduleWaiver === null ? 'none' : (moduleWaiver.active === true ? 'active' : 'revoked'),
    label: moduleWaiverLabelOf(module),
    waivedCount: waivedSlices.length,
    revertedCount: waivedSlices.filter((entry) => entry.reverted).length,
    waivedSlices
  }
}

/**
 * The one sentence every surface prints about the waiver count. The Slices that were taken back are
 * named inside the sentence instead of being dropped from the number, so the count and the Slice lines
 * below it can never disagree.
 * @param summary - the `waiverSummaryOf` result of the module
 * @returns the sentence body, e.g.
 *   `本模块已豁免 2 片（其中已退回 1 片：S02；模块级豁免：有（W01，决定 D03））`
 */
export function waiverCountTextOf(summary) {
  const waivedCount = Number.isInteger(summary?.waivedCount) ? summary.waivedCount : 0
  const reverted = (Array.isArray(summary?.waivedSlices) ? summary.waivedSlices : [])
    .filter((entry) => entry?.reverted === true)
    .map((entry) => String(entry?.sliceId ?? ''))
    .filter((id) => id !== '')
  const revertedNote = reverted.length === 0 ? '' : `其中已退回 ${reverted.length} 片：${reverted.join('、')}；`
  return `本模块已豁免 ${waivedCount} 片（${revertedNote}模块级豁免：${String(summary?.label ?? '无')}）`
}

/** The line `status` and `module.md` print for the waiver count. */
export function waiverCountLineOf(summary) {
  return `设计豁免：${waiverCountTextOf(summary)}`
}

/** The wording a status line adds for one waived Slice. */
export function sliceWaiverNoteOf(slice) {
  if (!isWaivedSlice(slice)) return null
  return slice.waiver.source === 'module' && typeof slice.waiver.moduleWaiverId === 'string'
    ? `已豁免 Designer（引用模块豁免 ${slice.waiver.moduleWaiverId}）`
    : '已豁免 Designer（逐片原话）'
}

/** The wording the outline table adds to the status cell of one waived Slice. */
export function sliceWaiverCellSuffixOf(slice) {
  if (!isWaivedSlice(slice)) return ''
  return slice.waiver.source === 'module' && typeof slice.waiver.moduleWaiverId === 'string'
    ? `（已豁免 Designer：${slice.waiver.moduleWaiverId}）`
    : '（已豁免 Designer）'
}

/**
 * The flow mode of one module as one sentence. An older module has no stored mode and is named as
 * one, because that is why it keeps the full flow.
 * @param module - the module document
 * @returns one Chinese sentence
 */
export function modeLineOf(module) {
  const mode = modeOf(module, null)
  const label = MODE_TEXT[mode] ?? String(mode)
  return workflowDeclared(module)
    ? `流程模式：${label}`
    : `流程模式：${label}（旧模块没有记录模式，沿用完整流程）`
}

/** Slice states that never entered a stage: a planned round, and a round stopped before it started. */
const UNSTARTED_SLICE_STATUSES = new Set(['planned', 'abandoned', 'reverted', 'finished'])

/**
 * The line the module page adds when at least one Slice is on a protocol other than the oldest one.
 *
 * Three generations are named apart, because none of them is migrated automatically: a Slice that
 * really carries the team delivery record (`deliveryV2` schema 1), a Slice that is still in flight on
 * the review-convergence protocol (which only ever wrote `reviewFlow: 2`), and an older Slice that
 * already started and finishes under its own rules. A marker this version cannot read is named on
 * its own as "to be verified" instead of being shown as either generation. A Slice that never
 * started (planned, or stopped before it began) is left out: there is no work in flight to finish.
 * @param module - the module document
 * @returns the line, or null when every Slice is on the old (or no) protocol
 */
export function reviewFlowLineOf(module) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const deliveryIds = []
  const convergentIds = []
  const legacyIds = []
  const brokenIds = []
  for (const slice of slices) {
    const id = String(slice?.id ?? '')
    if (id === '') continue
    const generation = sliceProtocolGenerationOf(slice)
    if (generation === 'broken') {
      brokenIds.push(id)
      continue
    }
    if (generation === 'v2') {
      deliveryIds.push(id)
      continue
    }
    if (slice?.reviewFlow === 2) {
      convergentIds.push(id)
      continue
    }
    if (!UNSTARTED_SLICE_STATUSES.has(String(slice?.status ?? 'planned'))) {
      legacyIds.push(id)
    }
  }
  if (deliveryIds.length === 0 && convergentIds.length === 0 && brokenIds.length === 0) return null
  const parts = []
  if (deliveryIds.length > 0) {
    parts.push(`团队交付协议（首次真实开工时固定，不迁移）：${deliveryIds.join('、')}`)
  }
  if (convergentIds.length > 0) {
    parts.push(`审查收敛在途（只有 reviewFlow 2，没有交付记录）：${convergentIds.join('、')}`)
  }
  if (legacyIds.length > 0) parts.push(`更早存量按原协议收尾（不迁移、不回填）：${legacyIds.join('、')}`)
  if (brokenIds.length > 0) {
    parts.push(`交付标记待核实（先核对 module.json，不要按旧流程继续）：${brokenIds.join('、')}`)
  }
  return parts.join('；')
}

/**
 * The user's own words when the module was created, when they were recorded.
 * @param module - the module document
 * @returns one line, or null
 */
export function originalRequestLineOf(module) {
  const text = typeof module?.originalRequest === 'string' ? module.originalRequest.trim() : ''
  return text === '' ? null : `原始需求：${text}`
}

/**
 * One skip record as a short Chinese phrase: the id, the stage, the scope and the user's words.
 * @param rule - one `module.skipRules` record
 * @returns one phrase
 */
export function skipRuleTextOf(rule) {
  const scope = SKIP_SCOPE_TEXT[rule?.scope] ?? SKIP_SCOPE_TEXT.once
  const slice = typeof rule?.sliceId === 'string' && rule.sliceId !== '' ? `，${rule.sliceId}` : ''
  const used = rule?.consumedAt !== null && rule?.consumedAt !== undefined ? '，已经用掉' : ''
  const quote = typeof rule?.userQuote === 'string' && rule.userQuote !== '' ? `：「${rule.userQuote}」` : ''
  return `${String(rule?.id ?? '')} ${stageTextOf(rule?.stage)}（${scope}${slice}${used}）${quote}`
}

/**
 * Every skip record the module still has in force, as one line.
 * @param module - the module document
 * @returns the line, or null when nothing is skipped
 */
export function skipRulesLineOf(module) {
  const rules = activeSkipRulesOf(module)
  if (rules.length === 0) return null
  return `跳过：${rules.map(skipRuleTextOf).join('；')}`
}

/**
 * The sentence for a Slice parked after a skipped verification/fix of a non-final part: the next
 * implementation part still has to happen, and `review-render` is the action that switches parts.
 * @param slice - one Slice record
 * @returns the sentence, or null when the Slice is not parked
 */
export function pendingNextPartTextOf(slice) {
  const marker = slice?.pendingNextPart
  if (marker === null || typeof marker !== 'object' || Array.isArray(marker)) return null
  if (marker.recovered === true) return '恢复待续：上一段已补核实和必要复核，等用户明确要求后 review-render 继续下一段'
  const stage = marker.stage === 'fix' ? '修复' : '核实'
  return `待换段：上一段${stage}已按用户要求跳过，等 review-render 继续下一段实施`
}

/**
 * The short marker the outline table adds to the status cell of a parked Slice.
 * @param slice - one Slice record
 * @returns `（待换段）`, or ''
 */
export function slicePendingPartCellSuffixOf(slice) {
  return pendingNextPartTextOf(slice) === null ? '' : '（待换段）'
}

/** The trimmed text of one field, or an empty string for anything else. */
function textField(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The suspension state stored on one Slice.
 *
 * A record that exists but cannot be read is `invalid`, never `none`: it may not be treated as
 * stopped, handed over or resumable. The shape is the one `delivery-suspension.js` writes: the status
 * is `stopping` until the stop and independent area are proven, then `suspended`; a successful resume
 * removes the field and keeps the old stage.
 * @param slice - one Slice record of the module document
 * @returns 'none' | 'stopping' | 'suspended' | 'invalid'
 */
export function sliceSuspensionStateOf(slice) {
  return suspensionStateOf(slice)
}

/**
 * The stage the suspended Slice was in. The Slice status is never changed by a suspension, so the
 * recorded held stage is preferred and the status is the fallback for an incomplete record.
 * @param slice - one Slice record
 * @param suspension - its suspension record
 * @returns the Chinese stage label
 */
function suspensionStageLabelOf(slice, suspension) {
  const held = isPlainObject(suspension?.held) ? suspension.held : {}
  const snapshot = isPlainObject(suspension?.snapshot) ? suspension.snapshot : {}
  const raw = textField(held.stage) || textField(snapshot.sliceStatus) || textField(slice?.status)
  if (raw === '') return '未写'
  return STAGE_TEXT[raw] ?? SLICE_STATUS_TEXT[raw] ?? raw
}

/** One baseline as a short phrase: its id, or its commit when no id was written. */
function baselineTextOf(baseline) {
  const record = isPlainObject(baseline) ? baseline : {}
  const id = textField(record.id)
  if (id !== '') return `基准 ${id}`
  const commit = textField(record.commit)
  if (commit !== '') return `提交 ${commit.slice(0, 12)}`
  return ''
}

/**
 * The suspension and interruption records of a module as Chinese lines, or an empty list when none
 * exist. `module.md` and the status readiness hint both use this one rendering, so the two never
 * disagree about the original stage, the Slice yielding, what is still unverified or how to resume.
 *
 * An unreadable record is always named as pending verification: an unknown state is never shown as
 * stopped, handed over or resumable.
 * @param module - the module document
 * @returns the lines, after any bullet marker
 */
export function suspensionLinesOf(module) {
  const slices = (Array.isArray(module?.slices) ? module.slices : []).filter(isPlainObject)
  const byId = new Map(slices.map((slice) => [textField(slice.id), slice]))
  const lines = []
  for (const slice of slices) {
    const id = textField(slice.id) || '（未编号片）'
    const state = sliceSuspensionStateOf(slice)
    if (state === 'none') continue
    if (state === 'invalid') {
      lines.push(`${id} 挂起状态待核：挂起记录读不出来（缺状态或形状不对）；先核对 module.json，`
        + '不当作已停止或已让位。')
      continue
    }
    const suspension = slice.suspension
    const stage = suspensionStageLabelOf(slice, suspension)
    const interruptId = textField(suspension.interruptId) || '（未写让位对象）'
    const stop = isPlainObject(suspension.stop) ? suspension.stop : {}
    const stopState = textField(stop.state) || 'unknown'
    const problem = textField(suspension.problem)
    const stopProblems = (Array.isArray(stop.problems) ? stop.problems : [])
      .map(textField)
      .filter((item) => item !== '')
    if (state === 'stopping') {
      const stopLabel = stopState === 'stopped' ? '停写已证实，让位条件待核' : '停写待核'
      const details = []
      if (stopState === 'blocked') details.push('停写受阻')
      if (stopProblems.length > 0) details.push(`待核：${stopProblems.join('；')}`)
      else if (problem !== '') details.push(`最近阻塞：${problem}`)
      lines.push(`${id} 挂起中（${stopLabel}）：原阶段 ${stage}，计划让位给 ${interruptId}；`
        + '停写、独立区或现场证据还没核齐，尚未让位；证据齐备前不得让插队片开工或改写原片。'
        + (details.length === 0 ? '' : `${details.join('；')}。`))
    } else {
      const area = isPlainObject(suspension.writeArea) ? suspension.writeArea : null
      const areaRoot = area === null ? '' : textField(area.areaRoot)
      const stoppedAt = textField(suspension.stoppedAt)
      const missing = []
      if (stopState !== 'stopped') missing.push('停写未证实')
      if (stoppedAt === '') missing.push('停写时间未写')
      if (areaRoot === '') missing.push('独立写区未写')
      const interruptSlice = byId.get(textField(suspension.interruptId))
      const interruption = isPlainObject(interruptSlice?.interruption) ? interruptSlice.interruption : null
      const linkedInterruption = interruption !== null
        && textField(interruption.suspensionId) === textField(suspension.id)
        && textField(interruption.suspendedSliceId) === id
        && textField(interruption.status) === 'active'
      if (!linkedInterruption) missing.push('让位对象的插队记录未写')
      const baseline = baselineTextOf(area?.baseline)
      if (missing.length > 0) {
        lines.push(`${id} 记录为已挂起但待核（${missing.join('、')}）：原阶段 ${stage}，让位对象 ${interruptId}；`
          + '先核对 module.json，不按已让位处理。')
      } else {
        lines.push(`${id} 已挂起：原阶段 ${stage}，让位给 ${interruptId}（独立写区 ${areaRoot}`
          + `${baseline === '' ? '' : `；共同${baseline}`}）。恢复提示：等 ${interruptId} 交还写权后调用 resume；`
          + '恢复会重核权限、依赖、范围、输入、底稿、证据和现场，有冲突会保留原件并拒绝，不自动接管。')
      }
      if (problem !== '') lines.push(`${id} 挂起记录的最近阻塞：${problem}。`)
    }
    const conflict = isPlainObject(suspension.conflict) ? suspension.conflict : null
    if (conflict !== null) {
      const at = textField(conflict.at)
      const problems = (Array.isArray(conflict.problems) ? conflict.problems : [])
        .map(textField)
        .filter((item) => item !== '')
      lines.push(`${id} 上次恢复被拒${at === '' ? '' : `（${at}）`}：`
        + `${problems.length > 0 ? problems.join('；') : '原因未写明'}；原件和现场保留，处理后重新调用 resume。`)
    }
  }
  for (const slice of slices) {
    const interruption = interruptionStateOf(slice)
    if (interruption === null) continue
    const id = textField(slice.id) || '（未编号片）'
    if (!isPlainObject(slice.interruption)) {
      lines.push(`${id} 的插队记录待核：记录读不出来；先核对 module.json，不按独立写区已放行处理。`)
      continue
    }
    const status = textField(interruption.status)
    const suspendedSliceId = textField(interruption.suspendedSliceId)
    const suspended = byId.get(suspendedSliceId)
    const linked = isPlainObject(suspended?.suspension)
      && textField(suspended.suspension.id) === textField(interruption.suspensionId)
      && sliceSuspensionStateOf(suspended) === 'suspended'
    if (status !== 'active' || !linked) {
      lines.push(`${id} 的插队记录待核：状态或对应的挂起记录对不上（状态 ${status || '未写'}）；`
        + '先核对 module.json，不按独立写区已放行处理。')
      continue
    }
    const areaRoot = textField(interruption.areaRoot)
    const baseline = baselineTextOf(interruption.baseline)
    if (areaRoot === '') {
      lines.push(`${id} 的插队记录待核：没有写独立写区；先核对 module.json，不按已隔离处理。`)
      continue
    }
    lines.push(`${id} 是插队片：在独立写区 ${areaRoot} 承接 ${suspendedSliceId} 的让位`
      + `${baseline === '' ? '' : `（共同${baseline}）`}；不把 ${suspendedSliceId} 的底稿当作自己的成果，`
      + '恢复时移除这段插队记录。')
  }
  for (const slice of slices) {
    const history = Array.isArray(slice?.suspensionHistory) ? slice.suspensionHistory : []
    if (history.length === 0) continue
    const id = textField(slice.id) || '（未编号片）'
    const parts = []
    for (const entry of history) {
      if (!isPlainObject(entry)) {
        parts.push('有一条历史记录读不出来（待核）')
        continue
      }
      const target = textField(entry.interruptId) || '（未写让位对象）'
      const at = textField(entry.resumedAt)
      const outcome = textField(entry.outcome)
      const outcomeText = outcome === 'resumed'
        ? `已恢复${at === '' ? '' : `（${at}）`}`
        : (outcome === 'cancelled-stopping' ? '已取消让位' : `结果待核（${outcome || '未写'}）`)
      parts.push(`让位给 ${target}，${outcomeText}`)
    }
    lines.push(`${id} 挂起历史：${parts.join('；')}。`)
  }
  return lines
}

/**
 * The short suffix the outline table adds to the status cell of a suspended or interrupting Slice.
 * @param slice - one Slice record
 * @returns the suffix, or ''
 */
function sliceSuspensionCellSuffixOf(slice) {
  if (!isPlainObject(slice)) return ''
  const state = sliceSuspensionStateOf(slice)
  if (state === 'stopping') {
    const target = textField(slice.suspension?.interruptId)
    return target === '' ? '（挂起停写待核）' : `（挂起停写待核，让位 ${target}）`
  }
  if (state === 'suspended') {
    const target = textField(slice.suspension?.interruptId)
    return target === '' ? '（已挂起）' : `（已挂起，让位 ${target}）`
  }
  if (state === 'invalid') return '（挂起记录待核）'
  if (interruptionStateOf(slice) !== null) return '（插队片）'
  return ''
}

/**
 * The wording the outline table adds to the status cell of a Slice whose stages were skipped.
 * @param slice - one Slice record
 * @returns the suffix, or ''
 */
export function sliceSkipCellSuffixOf(slice) {
  const stages = skippedStagesOf(slice)
    .map((entry) => stageTextOf(entry?.stage))
    .filter((label) => label !== '')
  return stages.length === 0 ? '' : `（跳过：${[...new Set(stages)].join('、')}）`
}

/** One table cell: a single line with pipes escaped so the table stays a table. */
function cell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '\\|')
  return text === '' ? ' ' : text
}

/** A bullet list, or a plain placeholder when there is nothing to list. */
function bulletList(items) {
  const lines = (Array.isArray(items) ? items : []).map((item) => `- ${cell(item)}`.trimEnd())
  return lines.length === 0 ? '（没有）' : lines.join('\n')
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

/** Slice dependencies as a readable phrase. */
function dependsOnText(slice) {
  const ids = Array.isArray(slice?.dependsOn) ? slice.dependsOn : []
  return ids.length === 0 ? '无' : ids.join('、')
}

/**
 * Render the human-facing `module.md` from the module document.
 * The file is generated from `module.json`; nothing here is read back.
 * @param module - the module document
 * @returns the Markdown text
 */
export function renderModuleDoc(module) {
  const title = String(module?.title ?? module?.module ?? '未命名模块')
  const contract = module?.contract ?? {}
  const decisions = Array.isArray(contract.decisions) ? contract.decisions : []
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const backlog = Array.isArray(module?.backlog) ? module.backlog : []
  const asOf = typeof contract.asOf === 'string' && contract.asOf !== ''
    ? `截至 ${contract.asOf}`
    : '还没有决定'

  // The kind goes in parentheses after the id, so the table keeps its four columns and a decision
  // recorded before kinds existed prints as the bare id.
  const decisionRows = decisions.map((decision) => `| ${cell(decisionIdTextOf(decision))} | ${cell(decision?.text)} | ${cell(decision?.reason)} | ${cell(decision?.at)} |`)
  const waiver = waiverSummaryOf(module)
  const modeLine = modeLineOf(module)
  const originalRequestLine = originalRequestLineOf(module)
  const skipRulesLine = skipRulesLineOf(module)
  const reviewFlowLine = reviewFlowLineOf(module)
  const suspensionLines = suspensionLinesOf(module)
  const sliceRows = slices.map((slice) => [
    `| ${cell(slice?.id)}`,
    cell(slice?.title),
    cell(slice?.delivers),
    cell(dependsOnText(slice)),
    cell(SIZE_TEXT[slice?.size] ?? slice?.size),
    `${cell(`${SLICE_STATUS_TEXT[slice?.status] ?? slice?.status}${sliceWaiverCellSuffixOf(slice)}${sliceSkipCellSuffixOf(slice)}${slicePendingPartCellSuffixOf(slice)}${sliceSuspensionCellSuffixOf(slice)}`)} |`
  ].join(' | '))
  // Where the module stands when it ended or was restarted. Both lines are generated from the document
  // alone, so a module reopened by `replan` never shows the old ending as its current state.
  const lifeLines = []
  const replannedFrom = isPlainObject(module?.replannedFrom) ? module.replannedFrom : null
  if (replannedFrom !== null) {
    const archiveDir = typeof replannedFrom.archiveDir === 'string' && replannedFrom.archiveDir !== ''
      ? `，旧模块归档在 ${replannedFrom.archiveDir}`
      : ''
    lifeLines.push(`这个模块是重新规划后重开的（${String(replannedFrom.at ?? '时间没记')}${archiveDir}）。`)
  }
  if (typeof module?.closedAt === 'string' && module.closedAt !== '') {
    const withSlices = isPlainObject(module.closedWith) && Array.isArray(module.closedWith.slices)
      ? module.closedWith.slices
      : []
    const force = isPlainObject(module.closedWith) && module.closedWith.force === true
    const written = withSlices
      .map((item) => `${String(item?.id ?? '')}（${SLICE_STATUS_TEXT[String(item?.fromStatus ?? '')] ?? String(item?.fromStatus ?? '未完成')}）`)
      .join('、')
    lifeLines.push(`模块已结束：${module.closedAt}${force ? '（用户决定直接结束）' : ''}。`
      + (written === '' ? '' : `结束时记为放弃的 Slice：${written}。`))
  }

  return [
    `# ${title}`,
    '',
    `由 slice_module 按 module.json 生成，不要手改；契约版本：${asOf}`,
    ...(lifeLines.length === 0 ? [] : ['', ...lifeLines]),
    '',
    '## 流程',
    '',
    modeLine,
    ...(originalRequestLine === null ? [] : [originalRequestLine]),
    ...(skipRulesLine === null ? [] : [skipRulesLine]),
    ...(reviewFlowLine === null ? [] : [reviewFlowLine]),
    ...(suspensionLines.length === 0 ? [] : ['', '## 挂起与恢复', '', ...suspensionLines.map((line) => `- ${cell(line)}`.trimEnd())]),
    '',
    '## 目标',
    '',
    contract.goal === undefined || String(contract.goal).trim() === '' ? '（没有）' : cell(contract.goal),
    '',
    '## 非目标',
    '',
    bulletList(contract.nonGoals),
    '',
    '## 验收',
    '',
    bulletList(contract.acceptance),
    '',
    '## 决定',
    '',
    table(['编号', '决定', '理由', '时间'], decisionRows, '还没有决定'),
    '',
    '## 阶段大纲',
    '',
    `状态：${outlineStateTextOf(module)}`,
    waiverCountLineOf(waiver),
    '',
    table(['编号', '标题', '交付什么', '依赖', '规模', '状态'], sliceRows, '还没有导入'),
    '',
    '## 待办',
    '',
    bulletList(backlog.map((item) => {
      if (typeof item === 'string') return item
      if (item !== null && typeof item === 'object') return item.text ?? item.title ?? item.note ?? JSON.stringify(item)
      return String(item ?? '')
    })),
    ''
  ].join('\n')
}
