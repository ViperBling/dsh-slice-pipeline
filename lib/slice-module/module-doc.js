/** Chinese labels for the outline states stored in `module.json`. */
export const OUTLINE_STATUS_TEXT = {
  none: '未导入',
  draft: '草稿',
  approved: '已批准'
}

/** Chinese labels for the slice states stored in `module.json`. */
export const SLICE_STATUS_TEXT = {
  planned: '已排期',
  designing: '设计中',
  designed: '设计稿待确认',
  implementing: '实现中',
  checked: '检查通过',
  reviewing: '审查中',
  checking: '检查中',
  fixing: '修复中',
  reviewed: '这一轮审查通过',
  delivered: '已交报告',
  accepted: '已验收',
  submitted: '已提交',
  reverted: '已退回',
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
  'dependency-reverted': '依赖的 Slice 已退回'
}

const SIZE_TEXT = { small: '小', medium: '中', large: '大' }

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

  const decisionRows = decisions.map((decision) => `| ${cell(decision?.id)} | ${cell(decision?.text)} | ${cell(decision?.reason)} | ${cell(decision?.at)} |`)
  const waiver = waiverSummaryOf(module)
  const sliceRows = slices.map((slice) => [
    `| ${cell(slice?.id)}`,
    cell(slice?.title),
    cell(slice?.delivers),
    cell(dependsOnText(slice)),
    cell(SIZE_TEXT[slice?.size] ?? slice?.size),
    `${cell(`${SLICE_STATUS_TEXT[slice?.status] ?? slice?.status}${sliceWaiverCellSuffixOf(slice)}`)} |`
  ].join(' | '))

  return [
    `# ${title}`,
    '',
    `由 slice_module 按 module.json 生成，不要手改；契约版本：${asOf}`,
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
    `状态：${OUTLINE_STATUS_TEXT[module?.outline?.status] ?? '未导入'}`,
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