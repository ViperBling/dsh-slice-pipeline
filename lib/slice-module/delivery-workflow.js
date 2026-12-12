/**
 * The delivery side of the adaptive workflow: whether the design step happens at all, whether this
 * Slice has a baseline, and the compact A2 design / Auto decision shapes.
 *
 * The policy itself lives in `workflow.js` (mode records, skip rules) and the field lists in
 * `design-brief.js`; this module only turns them into the few answers the delivery actions need, so
 * `slice-actions.js` does not scatter mode conditionals of its own and every action asks the same
 * question in the same way.
 */

import { consumeSkip, designerEffortOf, impliedSkips, modeOf, recordSkip, skipHistory, skips } from './workflow.js'

export { consumeSkip, modeOf, recordSkip, skipHistory, skips }

/** Review tiers a compact design may name. */
const REVIEW_TIERS = ['high', 'standard', 'light']
/** Risk levels a design may name. */
const RISK_LEVELS = ['low', 'medium', 'high']
/** Focus keys a design may name; the same list `focus.js` owns. */
const FOCUS_KEYS = ['engine-runtime', 'editor-tool', 'verify-tool', 'shader', 'plugin-dev']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringsOf(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '') : []
}

/**
 * Whether this Slice starts implementation without a Designer: mode `A1`, or a Slice whose design
 * stage is skipped. The mode plus the still-in-force skip rules are the only inputs; a stage that was
 * already skipped once is history and does not answer here.
 * @param module - the module document or draft
 * @param slice - the Slice document or draft
 * @returns true when the design stage is skipped for this Slice
 */
export function directImplementationOf(module, slice) {
  return modeOf(module, slice) === 'A1' || skips(module, slice, 'design')
}

/**
 * Whether this Slice has no baseline snapshot, as the records stand now.
 * @param slice - the Slice document
 * @returns true when `slice.snapshots.base` is missing
 */
export function noBaselineOf(slice) {
  const base = slice?.snapshots?.base
  return typeof base !== 'string' || base === ''
}

/**
 * Every stage skipped for this Slice: the mode's implied stages plus the applied records. Used by the
 * task books and the answers that have to explain a step is missing.
 * @param module - the module document or draft
 * @param slice - the Slice document or draft
 * @returns stage names, de-duplicated
 */
export function skippedStagesOf(module, slice) {
  const implied = impliedSkips(modeOf(module, slice))
  const applied = Array.isArray(slice?.skippedStages)
    ? slice.skippedStages.map((entry) => String(entry?.stage ?? '')).filter((stage) => stage !== '')
    : []
  return [...new Set([...implied, ...applied])]
}

/**
 * The model effort the Designer of this Slice is dispatched with.
 * @param module - the module document
 * @param slice - the Slice document
 * @param config - plugin config
 * @returns the effort, or '' for the model default / no Designer
 */
export function designerEffortFor(module, slice, config) {
  return designerEffortOf(module, slice, config)
}

/**
 * The verification guidance a task book may hand the Tasker: only the commands that really are
 * configured for this workspace, so a Designer cannot make the pipeline or the Tasker run a command
 * nobody approved. The design's own suggestions are matched by name; the ones that do not match are
 * reported back to the Lead instead of being executed.
 * @param options - `{ workspace, design }`
 * @returns `{ allowed, unmatched, manual }`: `allowed` is `{commands:string[], manual:string[]}`
 */
function verificationPolicyOf({ workspace, design } = {}) {
  const configured = [
    ...(Array.isArray(workspace?.build) ? workspace.build : []),
    ...(Array.isArray(workspace?.tests) ? workspace.tests : [])
  ]
    .filter((entry) => isPlainObject(entry) && entry.external !== true)
    .map((entry) => String(entry.name ?? ''))
    .filter((name) => name !== '')
  const suggested = stringsOf(design?.verification?.commands)
  const unmatched = suggested.filter((item) => !configured.includes(item))
  const manual = stringsOf(design?.verification?.manual)
  return { allowed: { commands: configured, manual }, unmatched, manual }
}

/**
 * Normalize a compact `A2` design into the design object the rest of the pipeline reads.
 *
 * The compact brief is deliberately small: no prose document, no split, no numbered requirements. The
 * missing fields get the closed defaults the standard flow expects, so a later `design-confirm` /
 * check / review does not have to know compact designs exist.
 * @param value - the parsed JSON of the design file
 * @param options - `{ slice, jsonPath, userQuote }`; `slice` supplies the focus / review tier fallbacks
 * @returns `{ design, problems }`: `problems` is empty when the design is usable
 */
export function compactDesignOf(value, { slice = null, jsonPath = null, userQuote = '' } = {}) {
  if (!isPlainObject(value)) return { design: null, problems: ['设计 JSON 必须是一个对象'] }
  const problems = []
  const scope = Array.isArray(value.scope)
    ? value.scope.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []
  if (scope.length === 0) problems.push('设计 JSON 的 scope 必须是非空字符串数组')
  const guidance = typeof value.guidance === 'string' ? value.guidance.trim() : ''
  if (guidance === '') problems.push('设计 JSON 的 guidance 不能为空')
  const risks = stringsOf(value.risks)
  if (risks.length === 0) problems.push('设计 JSON 的 risks 必须是非空字符串数组')
  if (!isPlainObject(value.verification)) {
    problems.push('设计 JSON 的 verification 必须是对象')
  } else if (!Array.isArray(value.verification.commands)) {
    problems.push('设计 JSON 的 verification.commands 必须是字符串数组')
  } else if (value.verification.manual !== undefined && !Array.isArray(value.verification.manual)) {
    problems.push('设计 JSON 的 verification.manual 必须是字符串数组')
  }
  const providedFocus = typeof value.focus === 'string' && value.focus.trim() !== '' ? value.focus.trim() : ''
  let focus = providedFocus !== ''
    ? providedFocus
    : (typeof slice?.focus === 'string' && slice.focus !== '' ? slice.focus : 'plugin-dev')
  if (!FOCUS_KEYS.includes(focus)) {
    if (providedFocus !== '' && !FOCUS_KEYS.includes(String(slice?.focus ?? ''))) {
      problems.push(`设计 JSON 的 focus 不在允许的取值里：${providedFocus}`)
      focus = 'plugin-dev'
    } else {
      focus = typeof slice?.focus === 'string' && FOCUS_KEYS.includes(slice.focus) ? slice.focus : 'plugin-dev'
    }
  }
  const risk = value.risk === undefined ? 'medium' : value.risk
  if (!RISK_LEVELS.includes(risk)) problems.push('设计 JSON 的 risk 必须是 low、medium 或 high')
  let reviewTier = null
  if (value.reviewTier !== undefined && value.reviewTier !== null) {
    if (!REVIEW_TIERS.includes(value.reviewTier)) problems.push('设计 JSON 的 reviewTier 必须是 high、standard 或 light')
    else reviewTier = value.reviewTier
  }
  if (reviewTier === null && typeof slice?.reviewTier === 'string' && REVIEW_TIERS.includes(slice.reviewTier)) {
    reviewTier = slice.reviewTier
  }
  if (problems.length > 0) return { design: null, problems }
  return {
    design: {
      focus,
      focusReason: typeof value.focusReason === 'string' && value.focusReason.trim() !== ''
        ? value.focusReason.trim()
        : 'A2 精简设计没有单独写侧重理由',
      risk,
      split: { needed: false, parts: [] },
      scope,
      risks,
      guidance,
      verification: {
        commands: stringsOf(value.verification.commands),
        manual: stringsOf(value.verification.manual)
      },
      questions: [],
      reviewTier,
      compact: true,
      ...(typeof jsonPath === 'string' && jsonPath !== '' ? { json: jsonPath } : {}),
      ...(typeof userQuote === 'string' && userQuote !== '' ? { userQuote } : {})
    },
    problems: []
  }
}

/**
 * Read the workflow an Auto design dispatch picked, without judging the design fields yet.
 * @param value - the parsed result / design JSON
 * @returns `{ workflow, problems }`: `workflow` is `A2`, `B` or `C`, or null
 */
export function autoWorkflowOf(value) {
  if (!isPlainObject(value)) return { workflow: null, problems: ['Auto 设计结果必须是一个对象'] }
  const raw = typeof value.workflow === 'string' ? value.workflow.trim() : ''
  if (!['A2', 'B', 'C'].includes(raw)) {
    return { workflow: null, problems: ['Auto 设计结果必须用 workflow 字段给出 A2、B 或 C'] }
  }
  return { workflow: raw, problems: [] }
}

/**
 * The workspace record of one Slice, or null when it is missing.
 * @param module - the module document
 * @param slice - the Slice document
 * @returns the workspace record or null
 */
function workspaceOfModule(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = workspaces[slice?.workspace]
  return isPlainObject(workspace) ? workspace : null
}

/**
 * The fields every implementation task book gets from the adaptive pipeline. The Tasker needs to know
 * which stage is missing and why, so it never waits for a design document that was never written.
 * @param options - `{ module, slice, mode, paths, manualImplementation, reviewTier, design, noBaseline }`;
 *   `noBaseline` overrides the Slice record when the caller has just taken (or refused to take) the
 *   baseline and the record it holds is older than that decision
 * @returns the implementation book options, ready to spread into `taskerPrompt`
 */
export function implementationBookOptionsOf({
  module, slice, mode, paths = null, manualImplementation = false, reviewTier = null, design = null,
  noBaseline = null
} = {}) {
  const skipped = skippedStagesOf(module, slice)
  const policy = verificationPolicyOf({ workspace: workspaceOfModule(module, slice), design })
  return {
    workflowMode: mode === 'C' ? null : mode,
    skippedStages: skipped,
    paths: Array.isArray(paths) && paths.length > 0 ? paths : null,
    manualImplementation,
    noBaseline: typeof noBaseline === 'boolean'
      ? noBaseline
      : (noBaselineOf(slice) || skipped.includes('baseline')),
    allowedVerification: policy.allowed,
    // The Designer's suggestions that match no configured command: reported to the Lead, never executed
    // and never handed to the Tasker as commands.
    unmatched: policy.unmatched,
    reviewTier: reviewTier ?? (typeof design?.reviewTier === 'string' ? design.reviewTier : null)
  }
}
