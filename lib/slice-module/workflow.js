/**
 * The workflow policy of one module: which flow mode the user chose and which stages they skipped.
 *
 * Nothing here reads or writes state. Every function takes the module / Slice document (or a draft of
 * it) and answers one question, so the stage actions, the delivery helpers, the review helpers and the
 * progress supervisor all ask the same file instead of growing a copy of the rules each. Only the
 * shipped config constants are imported and no other slice-module module is, which is what keeps this
 * file at the bottom of the import graph: `config.js` never imports it and it never imports an action.
 *
 * Stored shape (every key is optional for a module written before workflows existed):
 *   module.workflow         one of WORKFLOW_MODES; missing = an older module, which keeps the full flow
 *   module.originalRequest  the user's own words at creation time
 *   module.skipRules[]      skip records, newest last, see `recordSkip`
 *   slice.workflow          optional per-Slice mode override
 *   slice.skippedStages[]   the stages that really were skipped for this Slice, see `consumeSkip`
 */

import {
  DEFAULT_DESIGNER_EFFORTS, DEFAULT_WORKFLOW, DESIGNER_EFFORT_MODES, WORKFLOW_MODES
} from '../config.js'

export { DEFAULT_WORKFLOW, DESIGNER_EFFORT_MODES, WORKFLOW_MODES }

/** Every stage the pipeline has, in pipeline order. `recheck` is the review of a fixed round. */
export const STAGES = [
  'alignment', 'outline', 'outline-approve', 'design', 'design-confirm', 'baseline',
  'implementation', 'build', 'test', 'check', 'review', 'verify', 'fix', 'recheck', 'report', 'accept'
]

/** The scopes one skip record can have. */
export const SKIP_SCOPES = ['once', 'slice', 'module']

/** How a skip scope reads in an answer or a document. */
export const SKIP_SCOPE_TEXT = { once: '只这一次', slice: '这一片', module: '整个模块' }

/**
 * Slice statuses that mean "this Slice delivered something": a dependency may go on, and the stage
 * report counts it as delivered. `finished` is a Slice the user ended without accepting: it is over,
 * but nothing about it was accepted.
 */
export const DELIVERED_STATUSES = ['delivered', 'accepted', 'submitted', 'finished']

/** Slice statuses that are over for good: nothing waits for the plugin to do anything. */
export const TERMINAL_STATUSES = ['accepted', 'submitted', 'abandoned', 'reverted', 'finished']

/** Chinese label of every flow mode. */
export const MODE_TEXT = {
  auto: '自动（一次设计后定 A2/B/C）',
  A1: 'A1（跳过设计和确认，直接实现）',
  A2: 'A2（一次精简设计）',
  B: 'B（标准设计，需要确认）',
  C: 'C（完整流程）'
}

/** Chinese label of every stage. */
export const STAGE_TEXT = {
  alignment: '对齐',
  outline: '阶段大纲',
  'outline-approve': '大纲批准',
  design: '设计',
  'design-confirm': '设计确认',
  baseline: '基线快照',
  implementation: '实现',
  build: '编译',
  test: '测试',
  check: '机器检查',
  review: '审查',
  verify: '问题核实',
  fix: '修复',
  recheck: '修完复审',
  report: '报告',
  accept: '验收'
}

/**
 * Stages a mode skips by design, without a separate user record: the mode itself is the user's
 * decision and `module.originalRequest` keeps their words.
 * `auto` skips only the stage outline, because its single design dispatch carries what the Designer
 * would otherwise write as an outline; its detail design still runs and is confirmed like B.
 */
export const IMPLIED_SKIP_STAGES = {
  auto: ['outline'],
  // A1 saves the outline, the design and its confirmation - nothing else. The baseline, the build/test
  // commands and the check still run: a mode that only saves the design must not quietly give up the
  // evidence a Slice needs, and a no-baseline Slice has to be asked for by the user in its own words.
  A1: ['outline', 'outline-approve', 'design', 'design-confirm'],
  A2: ['outline', 'outline-approve', 'design-confirm'],
  B: ['outline', 'outline-approve'],
  C: []
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize a mode value written by a parameter or stored in a document.
 * @param value - raw value
 * @returns the mode, or null when the value names no mode
 */
export function normalizeMode(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return WORKFLOW_MODES.includes(text) ? text : null
}

/**
 * The flow mode in force for one Slice: a per-Slice mode wins over the module mode, and a module
 * without a stored mode is an older module, which keeps the full flow.
 * @param module - the module document or draft
 * @param slice - the Slice document, when the question is about one Slice
 * @returns one of `WORKFLOW_MODES`
 */
export function modeOf(module, slice) {
  const sliceMode = normalizeMode(slice?.workflow)
  if (sliceMode !== null) return sliceMode
  return normalizeMode(module?.workflow) ?? 'C'
}

/**
 * Whether the module stores an explicit flow mode. An older module never does; its Designer effort
 * keeps coming from `reasoningEfforts.designer` instead of a mode default.
 * @param module - the module document
 * @returns true when `module.workflow` names a mode
 */
export function workflowDeclared(module) {
  return normalizeMode(module?.workflow) !== null
}

/**
 * The stages a mode skips by design.
 * @param mode - one of `WORKFLOW_MODES`, or a raw value
 * @returns the stage names; an unknown mode is read as `C` and skips nothing
 */
export function impliedSkips(mode) {
  const normalized = normalizeMode(mode) ?? 'C'
  return [...(IMPLIED_SKIP_STAGES[normalized] ?? [])]
}

/**
 * Chinese label of one stage, for the answer a stage action writes.
 * @param stage - stage name
 * @returns the label, or the raw name when it names no stage
 */
export function stageTextOf(stage) {
  return STAGE_TEXT[String(stage ?? '')] ?? String(stage ?? '')
}

/**
 * Chinese label of one flow mode, with the mode letter kept in front so a reader can quote it back.
 * @param mode - one of `WORKFLOW_MODES`, or a raw value
 * @returns the label, or the raw value when it names no mode
 */
export function modeTextOf(mode) {
  const normalized = normalizeMode(mode)
  if (normalized !== null) return MODE_TEXT[normalized]
  return String(mode ?? '')
}

/** The skip rules stored on a module; older modules have none. */
export function skipRulesOf(module) {
  return Array.isArray(module?.skipRules) ? module.skipRules : []
}

/** The skip records the module currently has in force, history and other records excluded. */
export function activeSkipRulesOf(module) {
  return skipRulesOf(module).filter((rule) => rule?.active !== false)
}

/** The stages really skipped for one Slice, as recorded by `consumeSkip`. */
export function skippedStagesOf(slice) {
  return Array.isArray(slice?.skippedStages) ? slice.skippedStages : []
}

/**
 * The next free skip-record id, e.g. `K03`. The id only labels a record: the rule is looked up by
 * the record itself, never by re-deriving its position.
 * @param module - the module document or draft
 * @returns the next `K` id, two digits
 */
export function nextSkipId(module) {
  let highest = 0
  for (const rule of skipRulesOf(module)) {
    const match = /^K(\d+)$/.exec(String(rule?.id ?? ''))
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  return `K${String(highest + 1).padStart(2, '0')}`
}

/** Whether one rule speaks about this Slice. A rule without `sliceId` is module wide. */
function ruleSpeaksOf(rule, slice) {
  const ruleSliceId = typeof rule?.sliceId === 'string' && rule.sliceId !== '' ? rule.sliceId : null
  if (ruleSliceId === null) return true
  return ruleSliceId === String(slice?.id ?? '')
}

/**
 * The rule that skips `stage` for this Slice, or null.
 *
 * A `once` rule is spent by its first use and then only applies to the Slice that spent it. A
 * `review` rule of `slice` / `module` scope also covers `recheck`, because a user who skips the
 * review of a Slice does not want the fixed round reviewed either; an `once` review rule covers one
 * review occurrence only and never leaks into the rechecks.
 */
function matchingRule(module, slice, stage) {
  const recheck = stage === 'recheck'
  for (const rule of skipRulesOf(module)) {
    if (rule?.active === false) continue
    if (typeof rule?.stage !== 'string') continue
    const direct = rule.stage === stage
    const widened = recheck && rule.stage === 'review' && rule.scope !== 'once'
    if (!direct && !widened) continue
    if (!ruleSpeaksOf(rule, slice)) continue
    // A `once` rule is spent by exactly one occurrence: after that it is history, never policy. That is
    // what keeps one user skip from silently skipping the same stage in the next round.
    if (rule.scope === 'once' && rule.consumedAt !== null && rule.consumedAt !== undefined) continue
    return rule
  }
  return null
}

/**
 * Whether one stage is skipped for the *next* occurrence of this Slice: by the mode's own design or by
 * a skip record that is still in force. History never answers here - a stage that was already skipped
 * keeps its applied record in `skipHistory`, but that record does not authorize skipping the stage
 * again in a later round. A module written before workflows existed never skips anything.
 * @param module - the module document or draft
 * @param slice - the Slice document
 * @param stage - one of `STAGES`
 * @returns true when the stage is skipped for the occurrence that is due next
 */
export function skips(module, slice, stage) {
  const name = String(stage ?? '')
  if (!STAGES.includes(name)) return false
  if (impliedSkips(modeOf(module, slice)).includes(name)) return true
  return matchingRule(module, slice, name) !== null
}

/**
 * Every skip record that concerns this Slice, effective and historical, oldest first.
 *
 * Mode-implied skips are not repeated here: they are policy, shown once as the module mode, while
 * these records are the user's own skip decisions and their history.
 * @param module - the module document
 * @param slice - the Slice document, or null before an outline exists
 * @returns the records; each carries `{ stage, scope, userQuote, at, ruleId, source, active,
 *   consumedAt, consumedBy, revokedAt, revokeQuote, applied, mode }`
 */
export function skipHistory(module, slice) {
  const sliceId = String(slice?.id ?? '')
  const applied = skippedStagesOf(slice)
  const history = []
  for (const rule of skipRulesOf(module)) {
    if (typeof rule?.stage !== 'string') continue
    if (!ruleSpeaksOf(rule, slice)) continue
    const ruleId = String(rule.id ?? '')
    history.push({
      stage: rule.stage,
      scope: SKIP_SCOPES.includes(rule.scope) ? rule.scope : 'once',
      userQuote: typeof rule.userQuote === 'string' ? rule.userQuote : '',
      at: typeof rule.at === 'string' ? rule.at : '',
      ruleId,
      source: typeof rule.source === 'string' ? rule.source : 'skip',
      active: rule.active !== false,
      consumedAt: rule.consumedAt ?? null,
      consumedBy: rule.consumedBy ?? null,
      revokedAt: rule.revokedAt ?? null,
      revokeQuote: rule.revokeQuote ?? null,
      applied: applied.some((entry) => entry?.stage === rule.stage
        && String(entry?.ruleId ?? '') === ruleId),
      mode: typeof rule.mode === 'string' ? rule.mode : null
    })
  }
  for (const entry of applied) {
    if (!isPlainObject(entry)) continue
    const ruleId = String(entry.ruleId ?? '')
    if (ruleId !== '' && history.some((item) => item.ruleId === ruleId && item.stage === entry.stage)) continue
    history.push({
      stage: String(entry.stage ?? ''),
      scope: SKIP_SCOPES.includes(entry.scope) ? entry.scope : 'once',
      userQuote: typeof entry.userQuote === 'string' ? entry.userQuote : '',
      at: typeof entry.at === 'string' ? entry.at : '',
      ruleId: ruleId === '' ? null : ruleId,
      source: typeof entry.source === 'string' ? entry.source : 'workflow',
      active: true,
      consumedAt: typeof entry.at === 'string' ? entry.at : null,
      consumedBy: sliceId,
      revokedAt: null,
      revokeQuote: null,
      applied: true,
      mode: typeof entry.mode === 'string' ? entry.mode : null
    })
  }
  return history.sort((left, right) => String(left.at).localeCompare(String(right.at)))
}

/**
 * Record that the user skips one or more stages. This only appends records: it never changes a
 * Slice status, so a record can be registered before the stage is reached.
 * @param moduleDraft - the module draft inside an `updateModule` mutation
 * @param options - `{ stages, scope, sliceId, userQuote, at, source }`; `scope` defaults to `once`,
 *   and a `module` scope never stores a `sliceId`
 * @returns the records added, one per stage
 */
export function recordSkip(moduleDraft, {
  stages, scope = 'once', sliceId = null, userQuote = '', at = '', source = 'skip'
} = {}) {
  const list = Array.isArray(stages) ? stages : (typeof stages === 'string' ? [stages] : [])
  const wanted = [...new Set(list.map((stage) => String(stage ?? '')).filter((stage) => STAGES.includes(stage)))]
  if (wanted.length === 0) return []
  const normalizedScope = SKIP_SCOPES.includes(scope) ? scope : 'once'
  if (!Array.isArray(moduleDraft.skipRules)) moduleDraft.skipRules = []
  const records = []
  for (const stage of wanted) {
    const record = {
      id: nextSkipId(moduleDraft),
      stage,
      scope: normalizedScope,
      sliceId: normalizedScope === 'module'
        ? null
        : (typeof sliceId === 'string' && sliceId !== '' ? sliceId : null),
      userQuote: String(userQuote ?? ''),
      at: String(at ?? ''),
      source: String(source ?? 'skip'),
      active: true,
      consumedAt: null,
      consumedBy: null,
      revokedAt: null,
      revokeQuote: null
    }
    moduleDraft.skipRules.push(record)
    records.push(record)
  }
  return records
}

/**
 * Revoke skip records that are still in force. Revoking never touches a stage that was already
 * skipped: the applied record and every older decision stay in the history.
 * @param moduleDraft - the module draft inside an `updateModule` mutation
 * @param options - `{ ruleId, stages, sliceId, userQuote, at }`; with `sliceId`, only rules stored
 *   for that Slice are revoked, because a module wide rule speaks about every Slice
 * @returns the rules that were revoked
 */
export function revokeSkip(moduleDraft, {
  ruleId = null, stages = null, sliceId = null, userQuote = '', at = ''
} = {}) {
  const wanted = Array.isArray(stages) ? stages.map((stage) => String(stage ?? '')) : []
  const revoked = []
  for (const rule of skipRulesOf(moduleDraft)) {
    if (rule?.active === false) continue
    if (ruleId !== null && String(rule.id ?? '') !== String(ruleId)) continue
    if (wanted.length > 0 && !wanted.includes(String(rule.stage ?? ''))) continue
    if (sliceId !== null && String(rule.sliceId ?? '') !== String(sliceId)) continue
    rule.active = false
    rule.revokedAt = String(at ?? '')
    rule.revokeQuote = String(userQuote ?? '')
    revoked.push(rule)
  }
  return revoked
}

/**
 * Mark one stage as really skipped for one Slice: spend the matching `once` rule and record the
 * applied stage on the Slice. Called inside the `updateModule` mutation of the action that reaches
 * the stage, so the stage record and the state change are written together.
 *
 * Nothing is recorded when no rule and no mode-implied skip covers the stage: a caller that asks
 * about a stage nobody skipped gets null instead of a false record.
 * @param moduleDraft - the module draft inside an `updateModule` mutation
 * @param slice - the Slice draft to record the stage on
 * @param stage - the stage name
 * @param options - `{ at, fromStatus, toStatus, action }`; the statuses and the action name are
 *   stored as evidence of where the skip happened
 * @returns the applied record, or null when this stage is not skipped
 */
export function consumeSkip(moduleDraft, slice, stage, {
  at = '', fromStatus = '', toStatus = '', action = ''
} = {}) {
  if (!isPlainObject(slice)) return null
  const name = String(stage ?? '')
  if (!STAGES.includes(name)) return null
  const rule = matchingRule(moduleDraft, slice, name)
  const implied = impliedSkips(modeOf(moduleDraft, slice)).includes(name)
  if (rule === null && !implied) return null
  const entries = Array.isArray(slice.skippedStages) ? slice.skippedStages : []
  const ruleId = rule === null ? '' : String(rule.id ?? '')
  // The same call is idempotent, while a rule of `slice` / `module` scope is really consumed again in a
  // later round: the clock value tells those two apart, because one call writes one timestamp.
  const already = entries.some((entry) => entry?.stage === name
    && String(entry?.ruleId ?? '') === ruleId && String(entry?.at ?? '') === String(at ?? ''))
  if (already) return null
  const entry = {
    stage: name,
    scope: rule === null ? 'module' : (SKIP_SCOPES.includes(rule.scope) ? rule.scope : 'once'),
    ruleId: ruleId === '' ? null : ruleId,
    userQuote: rule === null ? '' : String(rule.userQuote ?? ''),
    source: rule === null ? 'mode' : String(rule.source ?? 'skip'),
    mode: modeOf(moduleDraft, slice),
    at: String(at ?? ''),
    fromStatus: String(fromStatus ?? ''),
    toStatus: String(toStatus ?? ''),
    action: String(action ?? '')
  }
  entries.push(entry)
  slice.skippedStages = entries
  if (rule !== null) {
    // A rule registered before the module had an outline names no Slice yet; the first Slice that really
    // reaches the stage binds it, so a `slice` scope can never quietly cover the whole module.
    if ((typeof rule.sliceId !== 'string' || rule.sliceId === '') && rule.scope !== 'module') {
      rule.sliceId = String(slice.id ?? '')
    }
    if (rule.scope === 'once') {
      rule.consumedAt = String(at ?? '')
      rule.consumedBy = String(slice.id ?? '')
    }
  }
  return entry
}

/**
 * Designer reasoning effort of one flow mode.
 * `A1` has no Designer at all, so it has no effort; `auto` runs its one design dispatch with the
 * value of `B`, because that dispatch has to decide the mode and write the design in one go.
 * @param config - plugin config
 * @param mode - one of `WORKFLOW_MODES`, or a raw value
 * @returns the effort, or '' when the model default is meant (or the mode dispatches no Designer)
 */
export function designerEffort(config, mode) {
  const normalized = normalizeMode(mode)
  if (normalized === null) return config?.reasoningEfforts?.designer ?? ''
  if (normalized === 'A1') return ''
  const key = normalized === 'auto' ? 'B' : normalized
  const configured = config?.designerEfforts?.[key]
  // An empty string is the user's explicit "use the model default", so it is returned as is: only a
  // config that does not carry the setting at all falls back to the shipped effort.
  if (typeof configured === 'string') return configured
  return DEFAULT_DESIGNER_EFFORTS[key] ?? ''
}

/**
 * Designer reasoning effort of one Slice of one module. This is the function a dispatch uses: an
 * older module has no mode, and keeps `reasoningEfforts.designer` exactly as it always did.
 * @param module - the module document
 * @param slice - the Slice document
 * @param config - plugin config
 * @returns the effort, or '' for the model default / no Designer
 */
export function designerEffortOf(module, slice, config) {
  if (!workflowDeclared(module) && normalizeMode(slice?.workflow) === null) {
    return config?.reasoningEfforts?.designer ?? ''
  }
  return designerEffort(config, modeOf(module, slice))
}
