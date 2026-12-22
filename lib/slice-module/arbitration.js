/**
 * Designer technical arbitration: handing the disputed blockers of one verification round to the
 * Designer role and taking its conclusions back.
 *
 * The arbitration is a different step from the design that already happened: its dispatch record lives
 * under `slice.verify.arbitration`, its task book is written for this very round, and it never replaces
 * or references `slice.designDispatch`. Two channels exist and are kept apart on purpose:
 *
 * - `builtin`: a Designer child is dispatched with the usual task book/message/receipt contract. Only
 *   this channel keeps a dispatch watch and arms the reminder.
 * - `external`: the dispatch goes through the registered `external_agent_run` pipeline. The host writes
 *   the receipt and the plugin's own arbitration schema, so nothing here can swap the schema, model or
 *   session; no built-in subagent watch or reminder is arranged.
 *
 * One arbitration per part is allowed. A re-dispatch is only ever done when the caller explicitly asks
 * for it (`redispatch: true`): retrying `review-verify` while the Designer is still out must not hand
 * the same round out again. A re-dispatch changes the dispatch identity (new id, book, result path), so
 * every credential of the previous attempt can never be taken back. When the check or the contract
 * changed after the dispatch, the old arbitration is void: the action refuses and tells the caller to
 * re-check/re-review instead of arbitrating a snapshot the Designer never saw.
 */

import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { canDispatch, countDispatch, usageKey } from './budget.js'
import {
  conflictBackedDisputeGroupOf, deliveryPolicyOf, isFormalBuiltinSlice, isTeamDelivery, markFormalBuiltin,
  v2DispatchAccounted
} from './delivery-contract.js'
import {
  attemptBudgetOf, builtinDispatchProblemOf, controlledBusinessProblemOf, dispatchGuideOf, formalDeliveryOn,
  receivedOriginalOf
} from './delivery-attempt.js'
import { directImplementationOf, skippedStagesOf } from './delivery-workflow.js'
import { checkDispatch, isExternalDispatch } from './dispatch-check.js'
import { armDispatchReminder, cancelClearedReminder, dispatchReminderNote } from './dispatch-reminder.js'
import {
  ARBITRATION_KIND, arbitrationDispatchRecordOf, arbitrationSchemaOf, assertRecordCurrent,
  checkedResultOf, dispatchDirOf, dispatchTaskBookPathOf, externalArgsOf, externalArgsText, externalEffortOf,
  newDispatchId
} from './external-dispatch.js'
import { pathKey } from './fs-utils.js'
import { withDocWarning } from './module-actions.js'
import {
  ADVICE_VERSION_PATCHLESS, adviceFormatOf, adviceIssuanceOf, adviceResultProblemOf, latestRepairOf, repairOf
} from './convergence.js'
import { effectiveDecisionsOf } from './module-doc.js'
import { parseReceipt, verifyReceipt } from './receipt.js'
import { readModule, updateModule } from './store.js'
import {
  clearDispatchWatch, dispatchHint, dispatchMessage, dispatchWatchScheduleIdOf,
  recordDispatchWatch, taskBookFingerprintOf, writeExternalTaskBook, writeTaskBook
} from './taskbook.js'
import { designerEffortOf, modeOf } from './workflow.js'

const PREFIX = 'slice_module：'

/** The four conclusions an arbitration may give; the same set the Lead uses in `review-verify`. */
export const ARBITRATION_RESULTS = ['confirmed', 'refuted', 'downgrade', 'unverified']

/** Longest evidence one decision may carry. The package is a compact arbitration pack, not a log dump. */
export const ARBITRATION_EVIDENCE_MAX = 4000

/** Longest single evidence/constraint excerpt copied from an issue into the task book. */
const PACKAGE_TEXT_MAX = 1200

/** At most this many contract decisions are shown in the package. */
const PACKAGE_DECISIONS_MAX = 20

function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Clock value from the action context; tests pass a fixed one. */
function currentTime(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  return moduleDir
}

function requireAgent(context) {
  const agent = context?.exec?.agent
  if (agent === undefined || agent === null) fail('这个动作需要知道调用者（exec.agent），请从 Lead 会话里调用')
  return agent
}

function findSlice(module, sliceId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`大纲里没有 ${sliceId}`)
  return slice
}

/** The dispatch record of the current arbitration, or null. */
export function arbitrationOf(slice) {
  return arbitrationDispatchRecordOf(slice)
}

function resultsDirOf(moduleDir, sliceId) {
  return join(String(moduleDir), String(sliceId), 'results')
}

function tasksDirOf(moduleDir, sliceId) {
  return join(String(moduleDir), String(sliceId), 'tasks')
}

/** The workspace root one Slice works in. */
function workspaceRootOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = workspaces[slice?.workspace]
  if (!isPlainObject(workspace) || typeof workspace.root !== 'string' || workspace.root === '') {
    fail(`${String(slice?.id)} 的工作区 ${String(slice?.workspace)} 不存在`)
  }
  return workspace.root
}

/** The contract version this module is on; null before any decision was recorded. */
function contractAsOfOf(module) {
  const asOf = module?.contract?.asOf
  return asOf === undefined || asOf === null || asOf === '' ? null : asOf
}

/** The check snapshot an arbitration is bound to, or a readable error. */
function checkBindingOf(slice, sliceId) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(last) || !Number.isInteger(last.n) || typeof last.commit !== 'string' || last.commit === '') {
    fail(`${sliceId} 还没有可绑定的检查快照：技术裁决只针对这次检查过的代码，先 check 再派`)
  }
  return { check: last.n, commit: last.commit }
}

/** The part this verification round belongs to; a record written before `verify.part` falls back to the key. */
function partOf(slice) {
  const pending = isPlainObject(slice?.verify) ? slice.verify : {}
  if (typeof pending.part === 'string' && pending.part !== '') return pending.part
  return usageKey(slice)
}

/** The review round this verification round belongs to. */
function roundOf(slice) {
  const pending = isPlainObject(slice?.verify) ? slice.verify : {}
  if (Number.isInteger(pending.round)) return pending.round
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  const rounds = reviews
    .filter((review) => review?.part === pending.part && Number.isInteger(review?.round))
    .map((review) => review.round)
  return rounds.length > 0 ? Math.max(...rounds) : 1
}

/**
 * The issue ids this arbitration has to answer: exactly the requested ones, all of them still in the
 * open verification checklist of this round. A closed issue or an id from another round is refused
 * before any task book is written.
 * @param options - `{ moduleDir, slice, pending, issues }`; `issues` is the caller's list (ids or records)
 * @returns the unique ids, in request order
 */
function requestedIdsOf({ slice, pending, issues } = {}) {
  const pendingIds = (Array.isArray(pending?.issueIds) ? pending.issueIds : [])
    .filter((id) => typeof id === 'string' && id.trim() !== '')
  const raw = Array.isArray(issues) ? issues : []
  const asked = raw.map((item) => {
    if (typeof item === 'string') return item.trim()
    return isPlainObject(item) && typeof item.id === 'string' ? item.id.trim() : ''
  })
  const chosen = asked.length > 0 ? asked : pendingIds
  if (chosen.length === 0) fail('这一轮没有待核实的问题，不能派技术裁决')
  const known = Array.isArray(slice?.issues) ? slice.issues : []
  const unique = []
  for (const id of chosen) {
    if (id === '') fail('要裁决的问题编号不能为空')
    if (unique.includes(id)) continue
    if (pendingIds.length > 0 && !pendingIds.includes(id)) {
      fail(`问题 ${id} 不在这一轮的待核实清单里，不能拿去派技术裁决`)
    }
    const issue = known.find((item) => item?.id === id)
    if (issue === undefined) fail(`找不到问题 ${id} 的记录，不能派技术裁决`)
    if (issue?.status === 'closed') fail(`问题 ${id} 已经关闭，不能再派技术裁决`)
    unique.push(id)
  }
  return unique
}

/** Short fingerprint of some bytes. */
function sha12OfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 12)
}

/** A text field excerpt for the compact package; long evidence is cut instead of flooding the book. */
function excerpt(value, limit = PACKAGE_TEXT_MAX) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…（已截断）`
}

/** At most this many executed methods one issue shows; the rest is old history. */
const PACKAGE_EXECUTED_MAX = 3

/**
 * The evidence/attempt lines one issue carries into the arbitration package.
 *
 * Counter-evidence comes from what really happened: the Fixer's last reply and the Reviewer's last
 * verdict. Failed methods come from `executedRepairs` only - the list of solutions that were really
 * handed to a Fixer. The Reviewer's latest proposal (the `repair` of the finding or its newest verdict)
 * is shown apart as "not executed yet", because a proposal that was never dispatched is not a method
 * that failed and must not be listed as one.
 * @param issue - one stored issue
 * @param options - `{ patchless }`; true when the issued format forbids patches, so no stored patch is
 *   printed as a method
 * @returns Markdown lines
 */
function issueEvidenceLines(issue, { patchless = false } = {}) {
  const lines = []
  const evidence = excerpt(issue?.verifyEvidence ?? '')
  if (evidence !== '') lines.push(`- 已核实证据：${evidence}`)
  const condition = isPlainObject(issue?.failureCondition) ? issue.failureCondition : null
  if (condition !== null) {
    const parts = []
    if (typeof condition.when === 'string' && condition.when.trim() !== '') parts.push(`触发：${excerpt(condition.when)}`)
    if (typeof condition.actual === 'string' && condition.actual.trim() !== '') parts.push(`实际：${excerpt(condition.actual)}`)
    if (typeof condition.expected === 'string' && condition.expected.trim() !== '') parts.push(`期望：${excerpt(condition.expected)}`)
    if (parts.length > 0) lines.push(`- 失效条件：${parts.join('；')}`)
  }
  const replies = Array.isArray(issue?.replies) ? issue.replies : []
  const lastReply = replies.length > 0 ? replies[replies.length - 1] : null
  if (isPlainObject(lastReply)) {
    const result = typeof lastReply.result === 'string' && lastReply.result.trim() !== ''
      ? lastReply.result.trim()
      : '（没写结果）'
    const how = excerpt(lastReply.how ?? '', 300)
    const replyEvidence = excerpt(lastReply.evidence ?? '', 300)
    lines.push(`- Fixer 最近答复：${result}${how === '' ? '' : `：${how}`}${replyEvidence === '' ? '' : `（证据：${replyEvidence}）`}`)
  }
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  const lastVerdict = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null
  if (isPlainObject(lastVerdict)) {
    const status = typeof lastVerdict.status === 'string' && lastVerdict.status.trim() !== ''
      ? lastVerdict.status.trim()
      : '（没写结论）'
    const verdictEvidence = excerpt(lastVerdict.evidence ?? '', 300)
    if (verdictEvidence !== '' || status !== '（没写结论）') {
      lines.push(`- Reviewer 最近结论：${status}${verdictEvidence === '' ? '' : `：${verdictEvidence}`}`)
    }
  }
  const executed = Array.isArray(issue?.executedRepairs)
    ? issue.executedRepairs.filter((entry) => isPlainObject(entry)).slice(-PACKAGE_EXECUTED_MAX)
    : []
  for (const entry of executed) {
    const roundText = Number.isInteger(entry.round) ? `（第 ${entry.round} 轮）` : ''
    const solution = excerpt(entry.solution ?? '', 300)
    const principle = excerpt(entry.principle ?? '', 200)
    const patch = patchless ? '' : excerpt(entry.patch ?? '', 400)
    if (solution === '' && principle === '' && patch === '') continue
    const details = []
    if (solution !== '') details.push(solution)
    if (principle !== '') details.push(`原则：${principle}`)
    if (patch !== '') details.push(`只读补丁建议：${patch}`)
    lines.push(`- 已下发方案${roundText}：${details.join('；')}（这个方案已经试过，不要再给同一份）`)
  }
  const pending = latestRepairOf(issue, { patchless })
  if (pending !== null) {
    const solution = excerpt(pending.solution ?? '', 300)
    const principle = excerpt(pending.principle ?? '', 200)
    if (solution !== '' || principle !== '') {
      const details = []
      if (solution !== '') details.push(solution)
      if (principle !== '') details.push(`原则：${principle}`)
      lines.push(`- Reviewer 当前建议（未下发，不是已失败方案）：${details.join('；')}`)
    }
  }
  const evidenceList = Array.isArray(issue?.evidence) ? issue.evidence : []
  for (const item of evidenceList.slice(0, 2)) {
    const text = typeof item === 'string' ? item : excerpt(item?.text ?? '')
    if (text !== '') lines.push(`- 补充证据：${excerpt(text)}`)
  }
  return lines
}

/**
 * The signed task-book section that binds both same-round review originals of a V2 conflict.
 *
 * Each entry names the issue, both original paths, their full SHA-256 fingerprints, the opposite
 * conclusions and the actual evidence text. Old or non-conflict dispatches pass no evidence and get
 * the exact old task book text.
 * @param evidence - array of `{ issueId, anchor, sides }`
 * @returns markdown lines, empty when there is no V2 conflict evidence
 */
function conflictEvidenceLinesOf(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return []
  const lines = [
    '## 双方审查原件与相反依据（必须同时核对两份）',
    '',
    '下面每个问题都绑定同一轮、同一任务书的两份审查原件；路径、全文 SHA-256、结论和证据都是服务端在收件与派发时核对过的，不能只看其中一份：',
    ''
  ]
  for (const entry of evidence) {
    const anchor = isPlainObject(entry?.anchor)
      ? `（位置 ${String(entry.anchor.file ?? '')} 第 ${String(entry.anchor.hunk ?? '')} 个改动块，入口 ${String(entry.anchor.entry ?? '')}）`
      : ''
    lines.push(`### 问题 ${String(entry?.issueId ?? '')}${anchor}`)
    for (const [index, side] of (Array.isArray(entry?.sides) ? entry.sides : []).entries()) {
      const where = side?.role === 'primary' ? '主件' : '另一份原件'
      lines.push(`- 原件 ${index + 1}（${where}；任务 ${String(side?.taskId ?? '') || '没写'} / 尝试 ${String(side?.attemptId ?? '')}）：`)
      lines.push(`  - 路径：${String(side?.path ?? '')}`)
      lines.push(`  - 全文 SHA-256：${String(side?.sha256 ?? '')}`)
      lines.push(`  - 结论：${String(side?.conclusion ?? '')}`)
      lines.push(`  - 证据：${String(side?.evidence ?? '')}`)
      if (side?.file || Number.isInteger(side?.line)) {
        lines.push(`  - 位置：${String(side?.file ?? '（没写）')}:${Number.isInteger(side?.line) ? side.line : '（没写）'}`)
      }
      if (typeof side?.issue === 'string' && side.issue !== '') {
        lines.push(`  - 问题描述：${side.issue}`)
      }
      const failure = isPlainObject(side?.failureCondition) ? side.failureCondition : {}
      if (typeof failure.when === 'string' && failure.when !== '') lines.push(`  - 触发：${failure.when}`)
      if (typeof failure.actual === 'string' && failure.actual !== '') lines.push(`  - 实际：${failure.actual}`)
      if (typeof failure.expected === 'string' && failure.expected !== '') lines.push(`  - 期望：${failure.expected}`)
    }
    lines.push('')
  }
  return lines
}

/**
 * The effective arbitration schema embedded in the task book. The patchless issued format drops the
 * suggested patch from the repair shape; the raw payload is still refused before normalization, and
 * the external schema source stays untouched (the external channel keeps its old format).
 * @param adviceVersion - the issuance version chosen for this dispatch
 * @returns a fresh JSON Schema object
 */
function embeddedArbitrationSchemaOf(adviceVersion) {
  const schema = arbitrationSchemaOf()
  if (adviceFormatOf(adviceVersion).patchless !== true) return schema
  const repair = schema?.properties?.decisions?.items?.properties?.repair
  if (isPlainObject(repair?.properties)) {
    delete repair.properties.patch
    repair.description = 'confirmed 必填：cause / principle / solution / cases（完整非空 input+expected）；本版不接受 patch 字段'
  }
  return schema
}

/**
 * The compact arbitration package: related constraints, counter-evidence, failed solutions, output
 * shape. `adviceVersion` is the server-issued version of this dispatch: the old unmarked version asks
 * for the read-only patch as before, while the patchless issued version forbids it and embeds the
 * patchless effective schema.
 * @param options - `{ module, slice, part, round, check, requestedIssues, external, resultPath,
 *   controlled, adviceVersion, conflictEvidence }`
 * @returns the task book text
 */
export function arbitrationPromptLines({
  module, slice, part, round, check, requestedIssues, external, resultPath, controlled = false,
  conflictEvidence = [], adviceVersion
} = {}) {
  const format = adviceFormatOf(adviceVersion)
  if (format.problem !== '') fail(format.problem)
  const patchless = format.patchless
  const contract = isPlainObject(module?.contract) ? module.contract : {}
  const lines = [
    `# ${String(slice?.id ?? '')} 技术裁决任务书（Designer 角色）`,
    '',
    '你是本段的技术裁决者（Designer 角色）。只读：不要修改工作区、不要提交、不要运行会写文件的命令；',
    '需要代码事实时按 docs/module/designer-guide.md 第 1 节做最小只读勘察，不沿调用链全仓考古。',
    '只按下面列出的事实给出裁决。你不需要重新做一遍全面审查，也不要扩大范围。',
    '',
    '## 目标与有效约束（裁决只能在这个范围内给出方案）',
    '',
    `- 模块目标：${String(contract.goal ?? module?.goal ?? '（没有写）')}`,
    `- 第 ${String(part)} 段：${String(slice?.title ?? '')}；交付：${String(slice?.delivers ?? '（没有写）')}`
  ]
  const acceptance = Array.isArray(slice?.acceptance) ? slice.acceptance : []
  if (acceptance.length > 0) {
    lines.push(`- 本段验收：${acceptance.map((item) => String(item)).join('；')}`)
  }
  const moduleAcceptance = Array.isArray(contract.acceptance) ? contract.acceptance : []
  if (moduleAcceptance.length > 0) {
    lines.push(`- 模块验收：${moduleAcceptance.map((item) => String(item)).join('；')}`)
  }
  const nonGoals = Array.isArray(contract.nonGoals) ? contract.nonGoals : []
  if (nonGoals.length > 0) lines.push(`- 非目标：${nonGoals.map((item) => String(item)).join('；')}`)
  // Only the decisions this Slice still has to obey: a replaced decision (taken back by another one)
  // and a decision that only names other Slices are not constraints for this arbitration.
  const decisions = effectiveDecisionsOf(module, slice?.id)
  if (decisions.length > 0) {
    lines.push('- 已确认的决定（不能推翻）：')
    for (const decision of decisions.slice(-PACKAGE_DECISIONS_MAX)) {
      const id = String(decision?.id ?? '')
      const text = excerpt(decision?.text ?? decision?.decision ?? '')
      if (id !== '' || text !== '') lines.push(`  - ${id}${id === '' ? '' : '：'}${text}`)
    }
  }
  lines.push(
    `- 契约版本：${String(contractAsOfOf(module) ?? '还没有决定')}`,
    `- 检查快照：第 ${String(check?.check)} 次检查，提交 ${String(check?.commit)}`,
    `- 核实轮次：第 ${String(round)} 轮，第 ${String(part)} 段`,
    '',
    '## 只给相关证据（反证与已失败方案）',
    ''
  )
  for (const issue of requestedIssues) {
    const severity = String(issue?.severity ?? '')
    lines.push(`### 问题 ${String(issue?.id)}${severity === 'red' ? '（🔴）' : ''}`)
    const title = excerpt(issue?.title ?? '')
    if (title !== '') lines.push(`- 标题：${title}`)
    const phenomenon = excerpt(issue?.issue ?? issue?.title ?? '')
    if (phenomenon !== '') lines.push(`- 现象：${phenomenon}`)
    lines.push(...issueEvidenceLines(issue, { patchless }))
    lines.push('')
  }
  lines.push(...conflictEvidenceLinesOf(conflictEvidence))
  lines.push(
    '## 输出格式（必须与下面的有效 schema 一致）',
    '',
    '裁决结果是一个 JSON 对象，只含 `decisions` 数组；每一条正好回答上面一个问题：',
    '- `id`：问题编号，必须正好覆盖这些编号，不能多、不能少、不能重复。',
    `- \`result\`：只能是 ${ARBITRATION_RESULTS.join('、')} 之一（沿用核实的四种结论）。`,
    `- \`evidence\`：必填、非空，写你实际运行、代码位置或反证，最多 ${ARBITRATION_EVIDENCE_MAX} 字。`,
    ...(patchless
      ? [
        '- `repair`：结论为 confirmed 时必填；其它结论可以不带。字段：',
        '  `cause`（根因）、`principle`（修复原则）、`solution`（最小修复方案，必须是新方法，不能重复上面「已下发方案」）、',
        '  `cases`（非空数组，每条 `{ "input": ..., "expected": ..., "test": "<预配置测试名，可选>" }`，',
        '  input/expected 缺一不可、必须能独立验证；坏矩阵整份裁决不收）。',
        '  这一版不交只读建议补丁：`repair` 里不要出现 `patch` 字段（空值或 null 也不行），带了整份裁决不收；',
        '  也不要交完整函数、完整测试或可直接应用的修复；',
        '  实现由低成本执行者完成，插件不会执行你写的补丁。',
        '  例：`{"cause":"...","principle":"...","solution":"...","cases":[{"input":...,"expected":...}]}`。'
      ]
      : [
        '- `repair`：结论为 confirmed 时必填；其它结论可以不带。字段与 docs/module/designer-guide.md 第 7 节一致：',
        '  `cause`（根因）、`principle`（修复原则）、`solution`（最小修复方案，必须是新方法，不能重复上面「已下发方案」）、',
        '  `cases`（非空数组，每条 `{ "input": ..., "expected": ..., "test": "<预配置测试名，可选>" }`，',
        '  input/expected 缺一不可、必须能独立验证；坏矩阵整份裁决不收）、可选 `patch`（只读建议补丁，由 Fixer 实施）。',
        '  例：`{"cause":"...","principle":"...","solution":"...","cases":[{"input":...,"expected":...}]}`。'
      ]),
    '',
    '有效 schema（插件按它校验，多写的字段会被忽略）：',
    '```json',
    JSON.stringify(embeddedArbitrationSchemaOf(adviceVersion), null, 2),
    '```',
    ''
  )
  if (external === true) {
    lines.push(
      '只输出这一个 JSON 对象：不要写文件、不要改仓库、不要夹带散文或代码围栏；',
      '结果由宿主写入本次派发的目录，插件用宿主凭据和任务书指纹收件。'
    )
  } else if (controlled === true) {
    lines.push(
      '把上面的 JSON 对象写进派发消息里「原件目的地」的绝对路径（delivery-attempt register 返回的 artifactPath，'
        + '本次派发专属，不要写别处、也不要写旧默认结果路径）。',
      '',
      '## 回执（内置子智能体格式）',
      '',
      '回复一个裸 JSON 回执（JSON 外面不写散文，也不用代码围栏包起来）：',
      '```json',
      '{"status":"ok","role":"designer","artifactPath":"<派发消息里「原件目的地」的绝对路径>",'
        + '"artifactSha12":"<那个文件真实字节的 SHA-256 前 12 位小写十六进制>","summary":"一句话裁决结论",'
        + '"taskBookSha12":"<本任务书末尾「任务书指纹」那一行的值>"}',
      '```'
    )
  } else {
    lines.push(
      '把上面的 JSON 对象写进这个文件（本次派发专属，不要写别处）：',
      `\`${String(resultPath ?? '')}\``,
      '',
      '## 回执（内置子智能体格式）',
      '',
      '回复一个裸 JSON 回执（JSON 外面不写散文，也不用代码围栏包起来）：',
      '```json',
      '{"status":"ok","role":"designer","artifactPath":"<上面那个结果文件的绝对路径>",'
        + '"artifactSha12":"<结果文件真实字节的 SHA-256 前 12 位小写十六进制>","summary":"一句话裁决结论",'
        + '"taskBookSha12":"<本任务书末尾「任务书指纹」那一行的值>"}',
      '```'
    )
  }
  return lines.join('\n')
}

/** A compact, model-facing view of the dispatch record. */
function arbitrationViewOf(record) {
  return {
    dispatchId: record.dispatchId,
    channel: record.channel,
    part: record.part,
    round: record.round,
    taskBookPath: record.taskBookPath,
    sha12: record.sha12,
    resultPath: record.resultPath,
    outDir: record.outDir
  }
}

/**
 * Short stable token of one (Slice, part) pair. Child names are cut by the host at 32 characters, so
 * the uniqueness of two parts of the same Slice must live in a short token that survives the cut.
 * @param options - `{ sliceId, part }`
 * @returns six lower-case hex characters
 */
function arbitrationTokenOf({ sliceId, part } = {}) {
  return createHash('sha256').update(`${String(sliceId ?? '')}\n${String(part ?? '')}`).digest('hex').slice(0, 6)
}

/**
 * Child agent name of one arbitration. The part is folded into a stable token placed at the end of a
 * name that is built to stay inside the host's 32-character limit, so a split Slice's parts do not
 * share one child name (or one result folder) and a re-dispatch cannot collide with the first dispatch.
 * @param options - `{ slice, part, dispatchId, redispatch }`
 * @returns the child name, at most 32 characters
 */
function arbitrationNameOf({ slice, part, dispatchId, redispatch = false } = {}) {
  const sliceId = String(slice?.id ?? '')
  const generation = Number.isInteger(slice?.generation) && slice.generation > 1 ? `-g${slice.generation}` : ''
  const slug = `${sliceId}${generation}`.toLowerCase().replace(/[^a-z0-9-]/g, '') || 'x'
  const token = arbitrationTokenOf({ sliceId, part })
  const base = `${`designer-${slug}`.slice(0, 12)}-arb-${token}`
  if (redispatch !== true) return base
  const marker = String(dispatchId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(-4).toLowerCase() || 'retry'
  return `${base.slice(0, 32 - (marker.length + 1))}-${marker}`.slice(0, 32)
}

/** Which channel the saved settings would use for a Designer dispatch right now. */
function currentDesignerChannelOf(config) {
  const entry = isPlainObject(config?.externalAgents?.designer) ? config.externalAgents.designer : {}
  return entry.enabled === true ? 'external' : 'builtin'
}

/**
 * Why a re-dispatch may not reuse the original binding. A re-dispatch is the same arbitration attempt
 * under a new identity, so it must keep the channel, CLI, model and reasoning effort the first dispatch
 * registered: silently following a changed setting would turn a re-dispatch into a different round.
 * @param options - `{ module, slice, record, config }`
 * @returns a Chinese reason, or null when the binding still matches
 */
function routeMismatchReasonOf({ module, slice, record, config } = {}) {
  const sliceId = String(slice?.id ?? '')
  const channel = currentDesignerChannelOf(config)
  if (channel !== record.channel) {
    return `${sliceId} 原来的裁决走${record.channel === 'external' ? '外部 CLI' : '内置 Designer'}，`
      + '现在的设置会换成另一条通道：插件不自动换通道，请用户明确决定后再重派。'
  }
  if (channel === 'external') {
    const saved = isPlainObject(config?.externalAgents?.designer) ? config.externalAgents.designer : {}
    const cli = saved.cli === 'antigravity' ? 'antigravity' : 'claude'
    const model = typeof saved.model === 'string' ? saved.model : ''
    if (cli !== record.cli || model !== record.model) {
      return `${sliceId} 的外部 CLI 或模型设置在裁决派发之后改过了（原 ${String(record.cli)} / `
        + `${record.model === '' ? 'CLI 默认' : String(record.model)}）：插件不静默换路由，请恢复原设置或由用户决定后再重派。`
    }
    const effort = externalEffortOf({ cli, effort: designerEffortOf(module, slice, config) }).effortLevel
    if (effort !== (typeof record.effortLevel === 'string' ? record.effortLevel : '')) {
      return `${sliceId} 的外部推理档位设置在裁决派发之后改过了：插件不静默换路由，请恢复原设置或由用户决定后再重派。`
    }
    return null
  }
  const route = typeof config?.roles?.designer === 'string' ? config.roles.designer : ''
  if (route !== (typeof record.route === 'string' ? record.route : '')) {
    return `${sliceId} 的内置 Designer 路由设置在裁决派发之后改过了：插件不静默换路由，请恢复原设置或由用户决定后再重派。`
  }
  const effort = designerEffortOf(module, slice, config)
  if (effort !== (typeof record.effort === 'string' ? record.effort : '')) {
    return `${sliceId} 的内置 Designer 推理档位设置在裁决派发之后改过了：插件不静默换路由，请恢复原设置或由用户决定后再重派。`
  }
  return null
}

/**
 * The sentence a stale arbitration stops with. It is deliberately not "re-check and continue": when
 * the check or the contract moved, the whole review round is void and a person has to decide what
 * happens next; the plugin neither re-dispatches nor switches channels on its own.
 * @param sliceId - the Slice id
 * @param stale - what changed
 * @returns the Chinese stop sentence
 */
function staleStopText(sliceId, stale) {
  return `${sliceId} 的裁决派发之后${stale}变了：旧契约/旧依据上的裁决作废，旧结果不能收件，`
    + '插件不会自动重派、也不会自动换通道。这一步停下交用户明确处理：由用户决定是否重新检查、重新审查后再走。'
}

/** The refusal shape every stopping branch returns (never a status write). */
function refusal({ kind, reason, sliceId, extra = {} } = {}) {
  return {
    ok: false,
    needsUser: true,
    action: 'review-verify',
    kind,
    reason,
    sliceId,
    handoff: null,
    ...extra,
    text: reason
  }
}

/**
 * Why the arbitration dispatch may not be reused/replaced as it stands: the snapshot, contract, part or
 * round moved after it was written, so its result could only describe a snapshot the Designer never saw.
 * @param options - `{ module, slice, record, part, round }`
 * @returns a short Chinese reason, or null when the binding still holds
 */
function staleBindingReasonOf({ module, slice, record, part, round } = {}) {
  const reasons = []
  if (record.contractAsOf !== contractAsOfOf(module)) reasons.push('契约')
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  const binding = isPlainObject(last) && Number.isInteger(last.n) && typeof last.commit === 'string'
    ? { check: last.n, commit: last.commit }
    : null
  if (binding === null || binding.check !== record.check || binding.commit !== record.commit) reasons.push('检查快照')
  if (record.part !== part) reasons.push('段')
  if (record.round !== round) reasons.push('轮次')
  return reasons.length === 0 ? null : reasons.join('、')
}

/**
 * Whether the Designer result of one dispatch is already there (so a retry can point at it).
 * A controlled built-in arbitration has no fixed result file: it is ready when its attempt has really
 * received the original, which is the only place the business step may read it from.
 * @param record - the stored arbitration record
 * @param slice - the live Slice record the attempt belongs to
 * @returns true when the result can be taken back now
 */
async function deliveryReadyOf(record, slice = null) {
  if (record.channel !== 'builtin') {
    // The external result file name is published by the host receipt; a present receipt is the signal
    // that the run finished. The bytes are checked again by `readArbitration` before anything is used.
    return false
  }
  if (record.resultPath === null || record.resultPath === '') {
    if (!isTeamDelivery(slice)) return false
    // Only the attempt this very arbitration's task book was registered with answers it: another
    // Designer task of the same round must not make this one look ready or not ready.
    const sha12 = String(record.sha12 ?? '').trim().toLowerCase()
    if (sha12 === '') return false
    const taskBookPath = String(record.taskBookPath ?? '').trim()
    const taskBookKey = taskBookPath === '' ? '' : pathKey(taskBookPath)
    const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
    const bound = attempts.filter((attempt) => isPlainObject(attempt)
      && String(attempt.role ?? '').trim() === 'designer'
      && String(attempt.stage ?? '').trim() === 'verify'
      && String(attempt.part ?? '').trim() === String(record.part ?? '').trim()
      && (Number.isInteger(attempt.round) ? attempt.round : null)
        === (Number.isInteger(record.round) ? record.round : null)
      && (taskBookKey === ''
        || String(attempt.taskBookPath ?? '').trim() === ''
        || pathKey(String(attempt.taskBookPath ?? '')) === taskBookKey)
      && String(attempt.taskBookSha12 ?? '').trim().toLowerCase() === sha12)
    return bound.some((attempt) => String(attempt.status ?? '').trim() === 'received')
  }
  if (typeof record.resultPath !== 'string' || record.resultPath === '') return false
  try {
    const bytes = await readFile(record.resultPath)
    return bytes.length > 0
  } catch {
    return false
  }
}

/** Full digest binding one V2 conflict evidence list into the arbitration record. */
function conflictEvidenceDigestOf(evidence) {
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex')
}

/** Structural problem of one conflict side, or ''. */
function conflictSideProblemOf(side, index) {
  const where = `原件 ${index + 1}`
  if (!isPlainObject(side)) return `${where} 不是对象`
  if (side.role !== 'primary' && side.role !== 'secondary') return `${where} 缺少主件/另一份原件角色`
  for (const key of ['attemptId', 'path', 'sha256', 'sha12', 'conclusion', 'evidence']) {
    if (typeof side[key] !== 'string' || side[key].trim() === '') return `${where} 缺少 ${key}`
  }
  if (!/^[0-9a-f]{64}$/.test(side.sha256)) return `${where} 的全文 SHA-256 不是 64 位小写十六进制`
  if (side.sha12 !== side.sha256.slice(0, 12)) return `${where} 的短指纹与全文指纹不一致`
  if (side.conclusion !== 'reachable' && side.conclusion !== 'unreachable') {
    return `${where} 的可达性结论无效`
  }
  return ''
}

/**
 * Verify the two-original binding of one V2 conflict against the current attempts and files.
 *
 * Every side must name a received built-in Reviewer attempt of this part/round whose recorded original
 * path and full digest still match the bytes on disk. With `checkTaskBook`, the signed task book must
 * still hold the recorded fingerprint and carry both full digests, paths and evidence; with `record`,
 * the list digest must match the record. Missing or swapped originals return a readable problem instead
 * of releasing a blocker or allowing a new dispatch.
 * @param options - `{ evidence, slice, requestedIds, record, checkTaskBook }`
 * @returns a Chinese problem string, or ''
 */
async function conflictEvidenceProblemOf({
  evidence, slice, requestedIds = null, record = null, checkTaskBook = false
}) {
  if (!Array.isArray(evidence) || evidence.length === 0) {
    return '缺少绑定双方审查原件的依据（V2 争议必须有同轮两份原件）'
  }
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const pending = isPlainObject(slice?.verify) ? slice.verify : {}
  const expectedPart = record?.part ?? pending.part ?? ''
  const expectedRound = record?.round ?? (Number.isInteger(pending.round) ? pending.round : null)
  const covered = new Set()
  for (const [entryIndex, entry] of evidence.entries()) {
    if (!isPlainObject(entry)) return `第 ${entryIndex + 1} 条双方依据不是对象`
    const issueId = String(entry.issueId ?? '').trim()
    if (issueId === '') return `第 ${entryIndex + 1} 条双方依据缺少问题编号`
    if (Array.isArray(requestedIds) && !requestedIds.includes(issueId)) {
      return `双方依据里的问题 ${issueId} 不在这次请求里`
    }
    covered.add(issueId)
    const sides = Array.isArray(entry.sides) ? entry.sides : []
    if (sides.length !== 2) return `问题 ${issueId} 必须绑定两份不同的审查原件（收到 ${sides.length} 份）`
    for (let index = 0; index < sides.length; index += 1) {
      const problem = conflictSideProblemOf(sides[index], index)
      if (problem !== '') return `问题 ${issueId} 的${problem}`
    }
    const left = sides[0]
    const right = sides[1]
    if (left.conclusion === right.conclusion) {
      return `问题 ${issueId} 的两份原件结论不相反，不能当作对立依据`
    }
    if (left.sha256 === right.sha256 || pathKey(left.path) === pathKey(right.path)) {
      return `问题 ${issueId} 的两份原件必须是两份不同文件`
    }
    for (const side of sides) {
      const attempt = attempts.find((item) => isPlainObject(item)
        && String(item.attemptId ?? '') === side.attemptId)
      if (attempt === undefined || String(attempt.role ?? '').trim() !== 'reviewer'
        || String(attempt.status ?? '').trim() !== 'received' || !isPlainObject(attempt.result)
        || pathKey(String(attempt.result.path ?? '')) !== pathKey(side.path)
        || String(attempt.result.sha256 ?? '').toLowerCase() !== side.sha256
        || String(attempt.result.sha12 ?? '').toLowerCase() !== side.sha12) {
        return `问题 ${issueId} 的原件 ${side.path} 与审查尝试 ${side.attemptId} 的已收记录不一致`
      }
      if (expectedPart !== '' && String(attempt.part ?? '').trim() !== String(expectedPart).trim()) {
        return `问题 ${issueId} 的原件 ${side.attemptId} 不属于当前段`
      }
      if (expectedRound !== null
        && (Number.isInteger(attempt.round) ? attempt.round : null) !== expectedRound) {
        return `问题 ${issueId} 的原件 ${side.attemptId} 不属于当前轮`
      }
      let bytes
      try {
        bytes = await readFile(side.path)
      } catch (error) {
        return `问题 ${issueId} 的原件 ${side.path} 缺失或读不到（${error?.code ?? '未知错误'}），不能派或解除阻挡`
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== side.sha256) {
        return `问题 ${issueId} 的原件 ${side.path} 已被换过：实际全文 SHA-256 是 ${digest}，记录是 ${side.sha256}，不能派或解除阻挡`
      }
    }
  }
  if (Array.isArray(requestedIds)) {
    for (const id of requestedIds) {
      if (!covered.has(id)) {
        return `问题 ${id} 缺少绑定双方原件的依据，不能派或解除阻挡`
      }
    }
  }
  if (record !== null) {
    const expected = String(record.conflictBasisSha256 ?? '')
    if (expected === '' || conflictEvidenceDigestOf(evidence) !== expected) {
      return '裁决记录里的双方依据摘要和当前证据不一致'
    }
  }
  if (checkTaskBook) {
    if (record === null || typeof record.taskBookPath !== 'string' || record.taskBookPath === '') {
      return '裁决记录缺少任务书路径，不能核对双方原件指纹'
    }
    let bookBytes
    try {
      bookBytes = await readFile(record.taskBookPath)
    } catch (error) {
      return `读不到已签裁决任务书 ${record.taskBookPath}（${error?.code ?? '未知错误'}），不能核对双方原件指纹`
    }
    const bookText = bookBytes.toString('utf8')
    const expectedBook = String(record.sha12 ?? '').toLowerCase()
    const observedBook = taskBookFingerprintOf(bookText)
    if (observedBook === '' || observedBook !== expectedBook) {
      return '已签裁决任务书的正文指纹和派发记录不一致，不能按原任务书收件'
    }
    for (const entry of evidence) {
      for (const side of entry.sides) {
        if (!bookText.includes(side.sha256)) {
          return `已签裁决任务书没有带上原件 ${side.path} 的全文指纹`
        }
        if (!bookText.includes(side.path)) {
          return `已签裁决任务书没有带上原件路径 ${side.path}`
        }
        if (!bookText.includes(side.evidence)) {
          return `已签裁决任务书没有带上原件 ${side.path} 的证据`
        }
      }
    }
  }
  return ''
}

/**
 * The conflict evidence a V2 arbitration must carry: every requested issue needs its group's stored
 * conflict basis, and both originals must still match their received attempts and files.
 * @param options - `{ slice, requestedIds }`
 * @returns `{ problem, evidence, digest }`
 */
async function conflictEvidenceFromGroupsOf({ slice, requestedIds }) {
  const groups = isPlainObject(slice?.verify) && Array.isArray(slice.verify.groups)
    ? slice.verify.groups
    : []
  const evidence = []
  for (const group of groups) {
    if (!isPlainObject(group) || group.classification !== 'dispute') continue
    const issueIds = (Array.isArray(group.issueIds) ? group.issueIds : []).map((id) => String(id))
    const overlap = issueIds.filter((id) => requestedIds.includes(id))
    if (overlap.length === 0) continue
    const bases = Array.isArray(group.conflictBasis) ? group.conflictBasis : []
    for (const basis of bases) {
      if (!isPlainObject(basis) || !Array.isArray(basis.sides) || basis.sides.length !== 2) continue
      for (const issueId of overlap) {
        evidence.push({
          issueId,
          anchor: isPlainObject(basis.anchor) ? basis.anchor : null,
          sides: basis.sides
        })
      }
    }
  }
  const problem = await conflictEvidenceProblemOf({ evidence, slice, requestedIds })
  if (problem !== '') return { problem, evidence: [], digest: '' }
  return { problem: '', evidence, digest: conflictEvidenceDigestOf(evidence) }
}

/**
 * In-lock guard for releasing a V2 blocker from an arbitration receipt: the two originals and the
 * signed task book must still match at the moment the round would close.
 * @param options - `{ record, sliceId }`
 * @returns an async `updateModule` beforeCommit hook, or null for an old book without this binding
 */
export function conflictEvidenceWriteGuardOf({ record, sliceId }) {
  if (!isPlainObject(record) || record.conflictEvidence === undefined || record.conflictEvidence === null) {
    return null
  }
  return async (draft) => {
    const draftSlice = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
    if (!isPlainObject(draftSlice)) fail(`写入前在锁定模块里找不到这一片 ${sliceId}，不能核对双方原件`)
    const problem = await conflictEvidenceProblemOf({
      evidence: record.conflictEvidence,
      slice: draftSlice,
      requestedIds: Array.isArray(record.requestedIds) ? record.requestedIds : null,
      record,
      checkTaskBook: true
    })
    if (problem !== '') fail(`写入前核对双方原件依据失败：${problem}；记录没有改动`)
  }
}

/**
 * Remove the task book a failed built-in arbitration dispatch just wrote when the module write that
 * should publish its record did not land.
 *
 * Only this dispatch's exclusive new path is removed (never a replaced older book), and only after the
 * stored module is read back without this dispatch id: an uncertain commit keeps the book the module may
 * already point to. A built-in book is a single file; the external channel keeps its existing behavior
 * and never removes a failed book or its dispatch directories here.
 * @param options - `{ moduleDir, sliceId, dispatchId, taskBookPath, oldTaskBookPath }`
 */
async function discardUnpublishedTaskBookOf({
  moduleDir, sliceId, dispatchId, taskBookPath, oldTaskBookPath = ''
}) {
  if (taskBookPath === '') return
  if (oldTaskBookPath !== '' && pathKey(taskBookPath) === pathKey(oldTaskBookPath)) return
  let stored
  try {
    stored = await readModule(moduleDir)
  } catch {
    return
  }
  const current = (Array.isArray(stored?.slices) ? stored.slices : []).find((slice) => slice?.id === sliceId)
  if (String(current?.verify?.arbitration?.dispatchId ?? '') === dispatchId) return
  try {
    await rm(taskBookPath, { force: true })
  } catch {
    return
  }
}

/**
 * Dispatch one Designer technical arbitration and record it under `slice.verify.arbitration`.
 *
 * The call never dispatches twice by surprise: while a valid un-received arbitration is out it returns
 * `arbitration-waiting` (or `arbitration-ready` when the result file appeared), and only an explicit
 * `redispatch: true` takes a new dispatch identity. A changed check/contract is not a re-dispatch
 * trigger; it is refused as stale so the caller can re-check/re-review first.
 * @param params - `{ moduleDir, module, slice, part, round, issues, context, redispatch }`
 * @returns the tool result for the Lead
 */
export async function dispatchArbitration(params = {}) {
  const moduleDir = requireModuleDir(params)
  const context = params.context ?? {}
  const agent = requireAgent(context)
  // A formal controlled dispatch is a business write from a received original's conclusion. The caller's
  // existing gate is carried in and asked again after the async checks below, before the task book is
  // written, and again in the module write, so a grant taken back during that window stops both writes.
  const deliveryGate = params.deliveryGate ?? null
  const now = currentTime(context)
  const module = isPlainObject(params.module) ? params.module : await readModule(moduleDir)
  const slice = isPlainObject(params.slice)
    ? params.slice
    : findSlice(module, String(params.sliceId ?? ''))
  const sliceId = String(slice.id)
  if (slice.reviewFlow !== 2) {
    fail(`${sliceId} 还没有进入新片协议（slice.reviewFlow 不是 2）：技术裁决只对新片启用，旧片按原核实流程走`)
  }
  if (slice.status !== 'verifying') {
    fail(`${sliceId} 现在的状态是 ${String(slice.status)}，技术裁决只在核实中（verifying）派发`)
  }
  const pending = isPlainObject(slice.verify) ? slice.verify : null
  if (pending === null || !Array.isArray(pending.issueIds)) {
    fail(`${sliceId} 没有记下这一轮的待核实清单，先重新 review-ingest 收这一轮`)
  }
  if (modeOf(module, slice) === 'A1') {
    return refusal({
      kind: 'arbitration-limit',
      sliceId,
      reason: `${sliceId} 是 A1 模式：A1 没有 Designer 裁决兜底，普通问题留待办、重大项停下问用户。`,
      extra: { arbitration: null }
    })
  }
  // Arbitration is only for a Slice that really had a Designer: the user may have waived the design
  // (the old per-Slice waiver record) or skipped the design stage through the new flow's skip/直接实现
  // path (a consumed `skippedStages` record, no `slice.waiver` at all). In both cases there is no
  // Designer to appeal to, so inventing one would contradict the user's decision. A waiver that was
  // ended and replaced by a real design (`slice.design` present, no active waiver) still arbitrates.
  const waivedDesign = isPlainObject(slice.waiver) && slice.waiver.byUser === true
  const skippedDesign = skippedStagesOf(module, slice).includes('design')
    || directImplementationOf(module, slice)
  const hasDesignSource = isPlainObject(slice.design) || isPlainObject(slice.designDispatch)
  if (waivedDesign || skippedDesign || !hasDesignSource) {
    return refusal({
      kind: 'arbitration-limit',
      sliceId,
      reason: `${sliceId} 没有 Designer 的设计来源（用户豁免了设计、或设计阶段被用户跳过）：`
        + '不擅自创建 Designer 技术裁决，重大分歧请交用户决定；普通问题留待办、按现有结论停下。',
      extra: { arbitration: null }
    })
  }
  const part = partOf(slice)
  const round = roundOf(slice)
  const requestedIds = requestedIdsOf({ slice, pending, issues: params.issues })
  const binding = checkBindingOf(slice, sliceId)
  const known = Array.isArray(slice.issues) ? slice.issues : []
  const requestedIssues = requestedIds.map((id) => known.find((item) => item?.id === id))
  const existing = arbitrationOf(slice)
  // A damaged issuance marker on the stored arbitration record stops here instead of being read as the
  // old format; the record is the only source of the version of this dispatch and its re-dispatches.
  const existingIssuance = existing === null ? null : adviceIssuanceOf(existing)
  if (existingIssuance !== null && existingIssuance.problem !== '') fail(existingIssuance.problem)
  const sessionId = String(agent.id)
  const redispatch = params.redispatch === true
  // The new two-original conflict arbitration of an evidence-graded V2 round; an ungraded V2 record
  // keeps the older one-per-part arbitration path, and the frozen external channel keeps its old one.
  const gradedRound = isTeamDelivery(slice) && Array.isArray(slice?.verify?.groups)

  if (existing !== null && existing.ingestedAt != null) {
    return refusal({
      kind: 'arbitration-limit',
      sliceId,
      reason: `${sliceId} 这一段已经用掉唯一一次 Designer 裁决（${String(existing.dispatchId)}）；裁决结论已收件，不再派第二次。`,
      extra: { dispatchId: existing.dispatchId, arbitration: arbitrationViewOf(existing) }
    })
  }
  if (existing !== null && existing.invalidatedAt != null) {
    return refusal({
      kind: 'arbitration-limit',
      sliceId,
      reason: `${sliceId} 这一段已经派过一次 Designer 裁决（${String(existing.dispatchId)}），那次已作废；每段至多一次，不再派第二次。`,
      extra: { dispatchId: existing.dispatchId, arbitration: arbitrationViewOf(existing) }
    })
  }
  let replaces = null
  if (existing !== null) {
    const stale = staleBindingReasonOf({ module, slice, record: existing, part, round })
    if (stale !== null) {
      return refusal({
        kind: 'arbitration-stale',
        sliceId,
        reason: staleStopText(sliceId, stale),
        extra: { dispatchId: existing.dispatchId, arbitration: arbitrationViewOf(existing) }
      })
    }
    if (existing.sessionId !== sessionId) {
      if (!redispatch) {
        return refusal({
          kind: 'arbitration-session',
          sliceId,
          reason: `${sliceId} 的裁决是另一个会话（${String(existing.sessionId)}）发起的：换会话后旧凭据不能用；`
            + '确认要重派时用 review-verify 的 redispatch 显式重派，旧派发随即作废。',
          extra: { dispatchId: existing.dispatchId, arbitration: arbitrationViewOf(existing) }
        })
      }
      replaces = existing
    }
    if (existing.sessionId === sessionId && !redispatch) {
      const ready = await deliveryReadyOf(existing, slice)
      if (ready) {
        return {
          ok: true,
          action: 'review-verify',
          next: 'arbitration-ingest',
          kind: 'arbitration-ready',
          needsUser: false,
          waiting: true,
          sliceId,
          part,
          round,
          dispatchId: existing.dispatchId,
          channel: existing.channel,
          taskBookPath: existing.taskBookPath,
          sha12: existing.sha12,
          arbitration: arbitrationViewOf(existing),
          handoff: null,
          text: `${sliceId} 的 Designer 裁决结果已经交回（派发 ${String(existing.dispatchId)}），不要重复派发：`
            + `下一步用 review-verify 交回${existing.channel === 'external' ? ' external_agent_run 的 resultPath' : ' Designer 的 receipt'} 收件。`
        }
      }
      return {
        ok: true,
        action: 'review-verify',
        next: 'arbitrate',
        kind: 'arbitration-waiting',
        needsUser: false,
        waiting: true,
        sliceId,
        part,
        round,
        dispatchId: existing.dispatchId,
        channel: existing.channel,
        taskBookPath: existing.taskBookPath,
        sha12: existing.sha12,
        arbitration: arbitrationViewOf(existing),
        handoff: null,
        text: `${sliceId} 的 Designer 裁决已经派出（派发 ${String(existing.dispatchId)}，通道 ${String(existing.channel)}），`
          + '这一轮不重复派发：等它交回后用 review-verify 收件；确需重派时显式传 redispatch。'
      }
    }
    if (redispatch) replaces = existing
  } else if (redispatch) {
    fail('参数 redispatch 只能用于已经派出、还没收件的技术裁决；没有在途裁决时请直接派发')
  }

  if (existing === null) {
    if (gradedRound) {
      // V2 may dispatch an independent arbitration only for a dispute the server really built from two
      // current-original conflict facts. A hand-written/mislabelled dispute group (or no disputes at all)
      // carries no trusted provenance and is refused by default; there is no new authorization seam.
      const disputes = (Array.isArray(slice?.verify?.groups) ? slice.verify.groups : [])
        .filter((group) => isPlainObject(group) && group.classification === 'dispute')
      if (disputes.length === 0 || !disputes.every(conflictBackedDisputeGroupOf)) {
        return refusal({
          kind: 'arbitration-limit',
          sliceId,
          reason: `${sliceId} 的证据争议没有同版两份相反可信原件的核实记录（缺少受信 conflict 来源）：`
            + '不能造授权派独立裁决，默认保持禁派，等受信来源或用户决定。',
          extra: { arbitration: null }
        })
      }
    }
    const used = Number.isInteger(slice?.usage?.[part]?.arbitrations) ? slice.usage[part].arbitrations : 0
    // A V2 Slice follows the frozen policy's optional arbitration cap; a policy without the optional cap
    // has zero independent-arbitration allowance, never the old one-per-part fallback. The old reviewFlow
    // 2 generation keeps its one-per-part rule.
    const cap = gradedRound
      ? (Number.isInteger(deliveryPolicyOf(slice)?.budget?.arbitrations)
        && deliveryPolicyOf(slice).budget.arbitrations >= 0
        ? deliveryPolicyOf(slice).budget.arbitrations
        : 0)
      : 1
    if (used >= cap) {
      const reason = cap === 0
        ? `${sliceId} 的冻结政策没有给独立技术裁决额度（arbitrations=0），这一轮不能派 Designer 裁决；缺证或确定失败也不能借裁决绕过。`
        : cap === 1
          ? `${sliceId} 这一段已经用过 Designer 裁决（每段至多一次），不再派第二次。`
          : `${sliceId} 这一段的 Designer 裁决已经用到冻结政策上限（${used}/${cap}），不再派。`
      return refusal({
        kind: 'arbitration-limit',
        sliceId,
        reason,
        extra: { arbitration: null }
      })
    }
  } else if (redispatch) {
    // A controlled re-dispatch is the same arbitration under a new identity: it must keep the channel,
    // CLI, model and reasoning effort the first dispatch registered, else the Lead would be re-running
    // the round on a different route without saying so. A changed setting stops and asks the user.
    const routeMismatch = routeMismatchReasonOf({ module, slice, record: existing, config: context.config })
    if (routeMismatch !== null) {
      return refusal({
        kind: 'arbitration-route',
        sliceId,
        reason: routeMismatch,
        extra: { dispatchId: existing.dispatchId, arbitration: arbitrationViewOf(existing) }
      })
    }
  }
  // A pilot external arbitration of the new protocol is admitted and accounted by the frozen V2
  // dispatch quota at registration, exactly like the design and review dispatches: the old per-Slice
  // dispatch counter must not be asked or spent a second time. Without the explicit external adapter
  // the dispatch would have no accounting at all, so it stops before anything is written. The
  // arbitration counter, the one-per-part limit, the stale/redispatch rules and every non-pilot route
  // keep their old behaviour.
  const pilotExternal = isExternalDispatch(context.config, 'designer') && isTeamDelivery(slice)
  if (pilotExternal) {
    const adapter = context?.deliveryExternal
    if (!isPlainObject(adapter) || typeof adapter.provenance !== 'function') {
      fail(`${sliceId} 这一片走新交付协议，但外部 Designer 裁决通道没有安装显式的外部适配（deliveryExternal）：`
        + '这次没有派发、也没有写任何状态')
    }
  }
  // The arbitration itself keeps its own counter and limits; only the old per-Slice dispatch counter is
  // skipped for a delivery-protocol Slice, whose dispatch is charged by the frozen V2 ledger. The formal
  // ledger must still have a free slot: reserved and spent attempts both count, so an unknown start keeps
  // its reservation and the last slot is never treated as free.
  const dispatchAccounted = v2DispatchAccounted(slice, { pilot: pilotExternal })
  let dispatchRoom = false
  let budgetView = null
  if (dispatchAccounted && isTeamDelivery(slice)) {
    try {
      budgetView = attemptBudgetOf(slice)
      dispatchRoom = budgetView.left > 0
    } catch {
      dispatchRoom = false
    }
  } else {
    dispatchRoom = canDispatch(slice, context.config)
  }
  if (!dispatchRoom) {
    const budgetLine = budgetView === null ? ''
      : `（上限 ${budgetView.limit} 次，已预占 ${budgetView.reserved} 次、已耗 ${budgetView.spent} 次）`
    return refusal({
      kind: 'budget',
      sliceId,
      reason: dispatchAccounted
        ? `${sliceId} 的正式派发额度已经用完${budgetLine}：独立裁决也要占一次正式派发，未知启动的预占不会释放，不能再派。`
        : `${sliceId} 的总派发次数已经用完了，不能再派 Designer 裁决；要加次数请用户明确决定后再用 resolve 加预算。`,
      extra: { arbitration: null }
    })
  }
  const dispatchCheck = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'designer',
    effort: designerEffortOf(module, slice, context.config),
    signal: context.exec?.signal
  })
  if (!dispatchCheck.ok) {
    return {
      ok: false,
      needsUser: true,
      action: 'review-verify',
      reason: dispatchCheck.problems.join('；'),
      handoff: null,
      text: dispatchCheck.problems.join('；')
    }
  }

  const external = dispatchCheck.external === true
  // A new dispatch of a Slice that already selected the formal built-in channel is refused on an
  // instance that lost the adapter: no old book, no old guidance, no record change.
  if (!external) {
    const dispatchProblem = builtinDispatchProblemOf(slice, context)
    if (dispatchProblem !== '') fail(dispatchProblem)
  }
  // The new two-original evidence conflict is only handled on the trusted built-in channel. The frozen
  // external channel keeps its old signing, task book, dispatch and receipt behavior; a graded V2 round
  // routed to it stays blocked and explicitly unjudged instead of downgrading the two-original binding.
  if (gradedRound && external) {
    return refusal({
      kind: 'arbitration-limit',
      sliceId,
      reason: `${sliceId} 的双原件证据争议只在受信内置 Designer 通道裁决；外部 Designer 通道保持冻结，`
        + '不能为这次争议核对双方原件与已签任务书，这次不派、保持阻塞，不改用旧路径或降级通过。',
      extra: { arbitration: null }
    })
  }
  // V2 conflicts must carry both original locations, full fingerprints, conclusions and evidence into
  // the signed task book and the record. Missing or swapped originals refuse the dispatch before any
  // budget, board, task book or module write; an old-protocol arbitration passes no such evidence and
  // keeps its exact old package.
  let conflictEvidence = null
  let conflictBasisSha256 = null
  if (gradedRound) {
    const bundle = await conflictEvidenceFromGroupsOf({ slice, requestedIds })
    if (bundle.problem !== '') {
      return refusal({
        kind: 'conflict-evidence',
        sliceId,
        reason: `${sliceId} 的争议缺少可核的双方原件依据：${bundle.problem}`,
        extra: { arbitration: null }
      })
    }
    conflictEvidence = bundle.evidence
    conflictBasisSha256 = bundle.digest
  }
  const saved = isPlainObject(context.config?.externalAgents?.designer) ? context.config.externalAgents.designer : {}
  const cli = saved.cli === 'antigravity' ? 'antigravity' : 'claude'
  const dispatchId = newDispatchId(now)
  const dispatchDir = external ? dispatchDirOf(moduleDir, sliceId, dispatchId) : null
  const taskBookPath = external
    ? dispatchTaskBookPathOf(dispatchDir, 'designer')
    : join(tasksDirOf(moduleDir, sliceId), `${part}-R${round}-arbitration-${dispatchId}.md`)
  // A built-in arbitration of a Slice on the delivery protocol is a controlled dispatch like every other
  // formal one: the result goes to the destination its registration generates, not to a fixed file.
  const v2Builtin = !external && isTeamDelivery(slice) && formalDeliveryOn(context)
  const resultPath = external
    ? null
    : (v2Builtin
      ? null
      : join(resultsDirOf(moduleDir, sliceId), `${part}-R${round}-arbitration-${dispatchId}.json`))
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const name = external
    ? null
    : arbitrationNameOf({ slice, part, dispatchId, redispatch: replaces !== null })
  // A re-dispatch keeps the version the original record was issued with; a fresh dispatch of a Slice
  // on the delivery protocol is issued as the patchless format. The old unmarked generations, and any
  // dispatch already in flight without the marker, keep the old advice format.
  // Only the built-in channel is issued with the new patchless format; the frozen external channel
  // keeps its unmarked old format and its own schema/arguments.
  const adviceVersion = existingIssuance !== null
    ? existingIssuance.version
    : (!external && isTeamDelivery(slice) ? ADVICE_VERSION_PATCHLESS : 0)
  const prompt = arbitrationPromptLines({
    module, slice, part, round, check: binding, requestedIssues, external, resultPath, controlled: v2Builtin,
    conflictEvidence: conflictEvidence ?? [],
    adviceVersion
  })
  if (deliveryGate !== null) deliveryGate.assertOf(module)
  const designerEffort = designerEffortOf(module, slice, context.config)
  const externalEffort = external ? externalEffortOf({ cli, effort: designerEffort }) : { effortLevel: '', note: '' }
  const recordBase = {
    dispatchId,
    role: 'designer',
    kind: ARBITRATION_KIND,
    channel: external ? 'external' : 'builtin',
    replaces: replaces === null ? null : replaces.dispatchId,
    part,
    round,
    check: binding.check,
    commit: binding.commit,
    contractAsOf: contractAsOfOf(module),
    mode: modeOf(module, slice),
    requestedIds,
    ...(conflictEvidence === null
      ? {}
      : { conflictEvidence, conflictBasisSha256 }),
    resultPath,
    outDir: dispatchDir,
    cwd: workspaceRootOf(module, slice),
    sessionId,
    at: now,
    ingestedAt: null,
    ...(adviceVersion === ADVICE_VERSION_PATCHLESS ? { adviceVersion: ADVICE_VERSION_PATCHLESS } : {}),
    ...(external
      ? {
        cli,
        model: typeof saved.model === 'string' ? saved.model : '',
        effortLevel: externalEffort.effortLevel
      }
      : {
        name,
        route: typeof context.config?.roles?.designer === 'string' ? context.config.roles.designer : '',
        effort: designerEffort
      })
  }
  let written = null
  let record = null
  // For a V2 conflict arbitration, the signed book and the record that points at it are written in one
  // critical section: the originals are verified again before and after the book is signed, the book
  // itself is read back and checked against both originals and the record, and the authorization gate
  // runs inside the same lock. A swap while signing refuses without publishing a record and leaves any
  // earlier valid in-flight dispatch (a failed re-dispatch) exactly as it was. Old-protocol arbitration
  // keeps its exact old order: the book is written first and the record update only checks authorization.
  const signAndRecord = async (draft, { original } = {}) => {
    const lockedSlice = (Array.isArray(original?.slices) ? original.slices : [])
      .find((item) => item?.id === sliceId) ?? slice
    const preProblem = await conflictEvidenceProblemOf({
      evidence: conflictEvidence,
      slice: lockedSlice,
      requestedIds,
      record: null,
      checkTaskBook: false
    })
    if (preProblem !== '') {
      fail(`签发裁决任务书前核对双方原件依据失败：${preProblem}；没有签发任务书，记录没有改动`)
    }
    written = await writeTaskBook(taskBookPath, prompt, { controlled: v2Builtin, issuanceId: dispatchId })
    record = { ...recordBase, taskBookPath: written.path, sha12: written.sha12 }
    const postProblem = await conflictEvidenceProblemOf({
      evidence: conflictEvidence,
      slice: lockedSlice,
      requestedIds,
      record,
      checkTaskBook: true
    })
    if (postProblem !== '') {
      fail(`签发裁决任务书后核对双方原件与已签任务书失败：${postProblem}；这次没有登记裁决，记录没有改动`)
    }
    const target = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
    if (!isPlainObject(target)) fail(`写入前在锁定模块里找不到这一片 ${sliceId}，不能登记这次裁决`)
    target.verify = { ...(isPlainObject(target.verify) ? target.verify : {}), arbitration: record }
  }
  if (conflictEvidence === null) {
    written = external
      ? await writeExternalTaskBook(taskBookPath, prompt)
      : await writeTaskBook(taskBookPath, prompt, { controlled: v2Builtin, issuanceId: dispatchId })
    record = { ...recordBase, taskBookPath: written.path, sha12: written.sha12 }
  }
  // The candidates are prepared after `beforeCommit` and a transient rename retry prepares them again;
  // the two-original binding and the signed book have to hold at every publish attempt, not only at the
  // first check. This hook only re-reads and re-checks: `signAndRecord` stays the single side-effecting
  // signer and is never repeated here.
  const conflictSelectGuard = conflictEvidence === null
    ? null
    : async ({ original } = {}) => {
      if (deliveryGate !== null) deliveryGate.assertOf(original ?? null)
      if (!isPlainObject(record)) {
        fail(`${sliceId} 的裁决任务书还没有签发完成，不能发布这条裁决记录；记录没有改动`)
      }
      const lockedSlice = (Array.isArray(original?.slices) ? original.slices : [])
        .find((item) => item?.id === sliceId) ?? slice
      const problem = await conflictEvidenceProblemOf({
        evidence: conflictEvidence,
        slice: lockedSlice,
        requestedIds,
        record,
        checkTaskBook: true
      })
      if (problem !== '') {
        fail(`发布裁决记录前核对双方原件与已签任务书失败：${problem}；这次没有登记裁决，记录没有改动`)
      }
    }
  const publishOptions = conflictEvidence === null
    ? (deliveryGate === null ? undefined : deliveryGate.optionsOf())
    : {
      ...(deliveryGate === null
        ? { beforeCommit: signAndRecord }
        : deliveryGate.optionsOf({ beforeCommit: signAndRecord })),
      beforeSelect: conflictSelectGuard
    }
  let updated
  try {
    updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    if (isPlainObject(existing)) {
      // The previous attempt is replaced: its watch (and with it the reminder target) goes away in the
      // same write that publishes the new identity, so no answer can point at the old child any more.
      clearDispatchWatch(target, { role: 'designer', part: existing.part, round: existing.round })
    }
    if (!v2DispatchAccounted(target, { pilot: pilotExternal })) countDispatch(target)
    const key = usageKey(target)
    const usage = isPlainObject(target.usage) ? target.usage : {}
    const entry = isPlainObject(usage[key]) ? usage[key] : {}
    // One arbitration per part: only the first dispatch raises the arbitration counter; a controlled
    // re-dispatch of the same attempt is still that one arbitration. A pilot external dispatch of the
    // new protocol is counted by the V2 registration, not by the old per-Slice dispatch counter.
    if (!isPlainObject(existing) || !Number.isInteger(entry.arbitrations)) {
      entry.arbitrations = (Number.isInteger(entry.arbitrations) ? entry.arbitrations : 0) + 1
    }
    usage[key] = entry
    target.usage = usage
    if (conflictEvidence === null) {
      target.verify = { ...(isPlainObject(target.verify) ? target.verify : {}), arbitration: record }
    } else {
      // The guarded hook sets the signed record after re-verifying both originals and the book.
      target.verify = { ...(isPlainObject(target.verify) ? target.verify : {}) }
    }
    // The same write that opens this arbitration fixes the formal built-in selection of the Slice.
    if (v2Builtin) markFormalBuiltin(target, { at: now, source: 'arbitration' })
      if (!external) {
        // The old watch belongs to a built-in child: only a controlled built-in dispatch defers it to the
        // attempt's trusted start, while the old path keeps recording it exactly as before.
        recordDispatchWatch(target, { role: 'designer', name, part, round, at: now, controlled: v2Builtin })
      }
      return null
    }, publishOptions)
  } catch (error) {
    if (!external && isPlainObject(written)) {
      await discardUnpublishedTaskBookOf({
        moduleDir, sliceId, dispatchId, taskBookPath: written.path,
        oldTaskBookPath: typeof existing?.taskBookPath === 'string' ? existing.taskBookPath : ''
      })
    }
    throw error
  }
  // An external CLI never arms the built-in subagent reminder; a reminder left by a previous built-in
  // attempt is still cancelled, because that child can no longer be the answer to this step.
  const reminder = external
    ? await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    : await armDispatchReminder({
      moduleDir,
      module: updated.module,
      sliceId,
      committedRevision: updated.module.revision,
      previousScheduleId,
      context,
      agent
    })
  const arbitration = arbitrationViewOf(record)
  const lines = [
    ...(Array.isArray(dispatchCheck.notes) ? dispatchCheck.notes : []),
    v2Builtin
      ? `${sliceId} 第 ${round} 轮已为 Designer 子智能体 ${String(name)} 签发技术裁决任务书（问题 ${requestedIds.join('、')}；每段至多一次裁决，这一段的这一次已用掉），`
        + `尚未交给 Designer 子智能体 ${String(name)}，先按附加登记指引 delivery-attempt register 登记再发送。`
      : `${sliceId} 第 ${round} 轮的技术裁决已交给 ${external ? '外部 Designer（外部 CLI）' : `Designer 子智能体 ${String(name)}`}`
        + `（问题 ${requestedIds.join('、')}；每段至多一次裁决，这一段的这一次已用掉）。`,
    `任务书：${written.path}`,
    `任务书指纹：${written.sha12}`
  ]
  if (externalEffort.note !== '') lines.push(`提醒：${externalEffort.note}。`)
  if (isPlainObject(replaces)) lines.push(`旧派发 ${String(replaces.dispatchId)} 已作废：换了新的派发编号、任务书与结果路径，旧凭据不能再收件。`)
  const base = {
    ok: true,
    action: 'review-verify',
    next: 'arbitrate',
    sliceId,
    part,
    round,
    dispatchId,
    channel: record.channel,
    taskBookPath: written.path,
    sha12: written.sha12,
    resultPath,
    arbitration,
    handoff: { role: 'designer', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 }
  }
  if (external) {
    const args = externalArgsOf({
      role: 'designer',
      taskBookPath: written.path,
      sha12: written.sha12,
      cwd: record.cwd,
      outDir: record.outDir,
      dispatchId,
      moduleDir,
      sliceId,
      model: record.model,
      label: `designer-${sliceId.toLowerCase()}-arb`,
      effortLevel: record.effortLevel,
      arbitration: true
    })
    lines.push('', externalArgsText({ cli: record.cli, args }), '',
      '下一步：裁决交回后用 review-verify 收件，把 external_agent_run 返回的 resultPath 传进去。')
    return {
      ...base,
      externalDispatch: { cli: record.cli, args },
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  const hint = dispatchHint({
    config: context.config,
    role: 'designer',
    name,
    effort: designerEffort,
    tools: context.tools,
    agent
  })
  const reminderNote = dispatchReminderNote(reminder)
  if (reminderNote !== null) lines.push(reminderNote)
  if (v2Builtin) {
    const guide = dispatchGuideOf({
      slice,
      role: 'designer',
      stage: 'verify',
      part,
      round,
      taskBookPath: written.path,
      taskBookSha12: written.sha12,
      name: hint.name,
      example: hint.example,
      artifactLabel: '裁决结果 JSON'
    })
    lines.push('', ...guide.lines)
    return {
      ...base,
      resultPath: null,
      dispatchMessage: null,
      delivery: guide.delivery,
      dispatchHint: hint,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  lines.push('', `下一步：把下面这段消息原样发给子智能体 ${hint.name}。`, '',
    dispatchMessage(written.path, written.sha12), '', `派发参数：${hint.example}`)
  return {
    ...base,
    dispatchMessage: dispatchMessage(written.path, written.sha12),
    dispatchHint: hint,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Validate one arbitration payload against the ids this dispatch asked about and the four conclusions.
 * The check is the same for both channels: the external schema is enforced by the host at run time,
 * and this function is the receipt-side counterpart that also covers the built-in child.
 * When the registered issuance record is handed in, its version marker decides the format and a raw
 * `repair.patch` is refused before any normalization.
 * @param value - parsed JSON result
 * @param requestedIds - the ids the dispatch registered
 * @param issuesById - the stored issue records by id, for the "already executed method" check
 * @param options - `{ record }`; the registered arbitration record of this dispatch
 * @returns the decisions in request order
 */
function validateArbitrationValue(value, requestedIds, issuesById = new Map(), { record } = {}) {
  // The registered issuance version decides the format. The raw payload is checked before any
  // normalization or field shaping, so a suggested patch cannot slip into the decisions of the
  // patchless format even though the lenient schema would let the key through.
  let patchless = false
  if (record !== undefined && record !== null) {
    const problem = adviceResultProblemOf(record, value, { kind: 'arbitration' })
    if (problem !== '') fail(problem)
    patchless = adviceIssuanceOf(record).patchless
  }
  if (!isPlainObject(value)) fail('裁决结果必须是一个 JSON 对象')
  const list = value.decisions
  if (!Array.isArray(list)) fail('裁决结果必须有 decisions 数组（对象里只放 decisions）')
  const requested = Array.isArray(requestedIds) ? requestedIds : []
  if (requested.length === 0) fail('这次裁决没有登记要回答的问题编号，不能收件')
  const wanted = new Set(requested)
  const byId = new Map()
  for (const item of list) {
    if (!isPlainObject(item)) fail('decisions 里每一项都必须是对象')
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id === '') fail('decisions 里每项都要有非空 id')
    if (!wanted.has(id)) fail(`裁决结果的编号和这次请求的不一致：多出了 ${id}`)
    if (byId.has(id)) fail(`裁决结果的编号重复：${id}`)
    const result = typeof item.result === 'string' ? item.result.trim() : ''
    if (!ARBITRATION_RESULTS.includes(result)) {
      fail(`裁决结论必须是 ${ARBITRATION_RESULTS.join('、')} 之一：${String(item.result)}`)
    }
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
    if (evidence === '') fail(`裁决 ${id} 缺少证据：evidence 必填且不能为空`)
    if (evidence.length > ARBITRATION_EVIDENCE_MAX) {
      fail(`裁决 ${id} 的证据超过 ${ARBITRATION_EVIDENCE_MAX} 字，请只交可复核的关键证据`)
    }
    const repair = item.repair
    if (repair !== undefined && repair !== null && !isPlainObject(repair)) {
      fail(`裁决 ${id} 的 repair 必须是对象`)
    }
    if (result === 'confirmed') {
      validateConfirmedRepair(id, repair, issuesById.get(id), { patchless })
    }
    byId.set(id, item)
  }
  const missing = requested.filter((id) => !byId.has(id))
  if (missing.length > 0) fail(`裁决结果的编号和这次请求的不一致：少了 ${missing.join('、')}`)
  return requested.map((id) => byId.get(id))
}

/**
 * One confirmed decision has to hand back a usable repair package: the normalized `repairOf` shape of
 * the guide (cause / principle / solution / cases / patch), a new solution that is not one already
 * handed to a Fixer, and a complete acceptance matrix. `repairOf` silently drops a case without both
 * `input` and `expected`, so this compares the raw case count with the normalized one: a bad matrix is
 * refused as a whole instead of being machine-accepted on the surviving cases.
 * @param id - the issue id
 * @param repair - the raw `decision.repair`
 * @param issue - the stored issue record (for `executedRepairs`)
 * @param options - `{ patchless }`; true for the issued format that never accepts a suggested patch
 */
function validateConfirmedRepair(id, repair, issue, { patchless = false } = {}) {
  if (!isPlainObject(repair)) {
    fail(patchless
      ? `裁决 ${id} 的结论是 confirmed，必须给 repair（cause / principle / solution / cases）`
      : `裁决 ${id} 的结论是 confirmed，必须给 repair（cause / principle / solution / cases；只读 patch 可选）`)
  }
  const normalized = repairOf(repair, { patchless })
  if (normalized === null) {
    fail(`裁决 ${id} 的 repair 没有可用字段：至少要有 solution，并给完整 cases`)
  }
  if (normalized.solution === null) {
    fail(`裁决 ${id} 的结论是 confirmed，必须给 repair.solution（最小修复方案），并把验收写进 repair.cases`)
  }
  if (!Array.isArray(repair.cases)) {
    fail(`裁决 ${id} 的 repair.cases 必须是验收用例数组（每条含 input 与 expected）`)
  }
  if (repair.cases.length === 0) {
    fail(`裁决 ${id} 的 repair.cases 不能为空：confirmed 要交能独立验证的 {input, expected} 矩阵`)
  }
  if (normalized.cases.length !== repair.cases.length) {
    fail(`裁决 ${id} 的 repair.cases 有 ${repair.cases.length - normalized.cases.length} 条缺少 input 或 expected：`
      + '坏矩阵整份裁决不收，验收用例必须每条都完整')
  }
  for (const item of normalized.cases) {
    if (item.test !== undefined && (typeof item.test !== 'string' || item.test.trim() === '')) {
      fail(`裁决 ${id} 的 repair.cases 里 test 必须是预配置测试名（字符串），可以省略但不能乱写`)
    }
  }
  const executed = (Array.isArray(issue?.executedRepairs) ? issue.executedRepairs : [])
    .map((entry) => (typeof entry?.solution === 'string' ? entry.solution.trim() : ''))
    .filter((solution) => solution !== '')
  if (executed.includes(normalized.solution)) {
    fail(`裁决 ${id} 的 repair.solution 和已经下发过的方案相同，不是新方案：请给新的最小修复方法`)
  }
}

/**
 * Take one arbitration result back. Read-only: the caller consumes the decisions together with the
 * verification conclusions in its own state write, and marks `slice.verify.arbitration.ingestedAt`.
 *
 * Every credential is checked before the payload is trusted: the dispatch must still be the current one
 * of this Slice (same session, part, round, check, commit and contract), a built-in result needs the
 * Designer receipt with the current task book fingerprint, an external result needs the host receipt of
 * its own dispatch, and both must carry decisions that exactly answer the requested ids.
 * @param params - `{ moduleDir, module, slice, params, context }`; `params.receipt` (built-in) or
 *   `params.resultPath` (external) names the delivery
 * @returns `{ decisions, dispatchId, channel, part, round, taskBookPath, taskBookSha12, resultPath,
 *   resultSha12, resultSha256, handoff, arbitration }`; `resultSha256` is the full digest of the very
 *   bytes this reader verified (external channel), so the business gate never reads the file again
 */
export async function readArbitration({ moduleDir, module, slice, params = {}, context = {} } = {}) {
  const dir = String(moduleDir ?? '')
  if (dir === '') fail('参数 moduleDir 不能为空')
  const agent = requireAgent(context)
  const currentModule = isPlainObject(module) ? module : await readModule(dir)
  const currentSlice = isPlainObject(slice)
    ? slice
    : findSlice(currentModule, String(params.sliceId ?? ''))
  const sliceId = String(currentSlice.id)
  const record = arbitrationOf(currentSlice)
  if (record === null) {
    fail(`${sliceId} 没有在等 Designer 裁决：没有 slice.verify.arbitration 记录（可能还没派发、已经收件或已作废）`)
  }
  if (record.sessionId !== String(agent.id)) {
    fail(`派发编号 ${String(record.dispatchId)} 是另一个会话发起的：换会话后要重新调用派发动作，旧参数和结果都不能再用`)
  }
  // A moved check/contract/part voids the round instead of letting the caller "re-check and keep going":
  // a person has to decide what happens next, and the plugin neither re-dispatches nor switches channels.
  const stalePart = partOf(currentSlice)
  const staleRound = roundOf(currentSlice)
  const stale = staleBindingReasonOf({
    module: currentModule, slice: currentSlice, record, part: stalePart, round: staleRound
  })
  if (stale !== null) {
    const stop = new Error(`${PREFIX}${staleStopText(sliceId, stale)}`)
    stop.kind = 'arbitration-stale'
    stop.needsUser = true
    stop.reason = staleStopText(sliceId, stale)
    stop.dispatchId = record.dispatchId
    throw stop
  }
  assertRecordCurrent({
    module: currentModule,
    slice: currentSlice,
    role: 'designer',
    record,
    review: null,
    config: context.config,
    sessionId: String(agent.id)
  })
  const requestedIds = Array.isArray(record.requestedIds) ? record.requestedIds : []
  const knownIssues = Array.isArray(currentSlice.issues) ? currentSlice.issues : []
  const issuesById = new Map(knownIssues.filter((item) => item?.id !== undefined).map((item) => [item.id, item]))
  // The built-in channel verifies the signed two-original binding before any result is trusted: the full
  // fingerprints in the record and task book must still match both original files and their received
  // attempts. Missing or swapped originals leave the blocker in place. Old records that predate this
  // field (and the frozen external channel) keep their exact original receipt path.
  if (record.channel !== 'external'
    && (record.conflictEvidence !== undefined || record.conflictBasisSha256 !== undefined)) {
    if (!Array.isArray(record.conflictEvidence) || record.conflictEvidence.length === 0
      || typeof record.conflictBasisSha256 !== 'string' || record.conflictBasisSha256 === '') {
      fail(`${sliceId} 的裁决记录缺少完整的双方原件依据，不能收件，阻挡保持`)
    }
    const problem = await conflictEvidenceProblemOf({
      evidence: record.conflictEvidence,
      slice: currentSlice,
      requestedIds,
      record,
      checkTaskBook: true
    })
    if (problem !== '') {
      fail(`双方审查原件依据核对失败：${problem}；这份裁决不能收件，阻挡保持`)
    }
  }
  const handoffOf = (artifactPath, fingerprint) => ({
    role: 'designer', artifactPath, sha12: fingerprint, schemaVersion: 1
  })
  if (record.channel === 'external') {
    const resultPath = typeof params?.resultPath === 'string' ? params.resultPath.trim() : ''
    if (resultPath === '') fail('外部裁决收件必须传 external_agent_run 返回的 resultPath')
    const checked = await checkedResultOf({
      module: { ...currentModule, moduleDir: dir },
      slice: currentSlice,
      role: 'designer',
      dispatchId: record.dispatchId,
      resultPath
    })
    let value
    try {
      value = JSON.parse(checked.bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch {
      fail(`外部裁决结果不是合法 JSON：${checked.resultPath}`)
    }
    const decisions = validateArbitrationValue(value, requestedIds, issuesById)
    const resultSha256 = createHash('sha256').update(checked.bytes).digest('hex')
    const resultSha12 = resultSha256.slice(0, 12)
    return {
      decisions,
      dispatchId: record.dispatchId,
      channel: 'external',
      part: record.part,
      round: record.round,
      taskBookPath: record.taskBookPath,
      taskBookSha12: record.sha12,
      resultPath: checked.resultPath,
      resultSha12,
      resultSha256,
      handoff: handoffOf(checked.resultPath, resultSha12),
      arbitration: record
    }
  }
  const receipt = params?.receipt
  if (receipt === undefined || receipt === null) {
    fail('内置裁决收件必须传 receipt（Designer 的裸 JSON 回执）')
  }
  const parsed = parseReceipt(receipt)
  // A controlled built-in arbitration has no fixed result file: the business step may only interpret the
  // original its attempt received, and the registered input version has to still be the current one. The
  // selection is persistent, so a later instance still takes this path; it may write the business state
  // only when it can also check the real caller and the project authorization.
  const v2Builtin = isFormalBuiltinSlice(currentSlice)
  if (v2Builtin) {
    const businessProblem = await controlledBusinessProblemOf({
      moduleDir: dir, module: currentModule, slice: currentSlice, context
    })
    if (businessProblem !== '') fail(businessProblem)
  }
  const v2Original = v2Builtin
    ? receivedOriginalOf({
      module: currentModule, slice: currentSlice, role: 'designer', stage: 'verify',
      part: record.part, round: record.round,
      attemptId: parsed?.attemptId,
      resultPath: parsed?.artifactPath,
      taskBookSha12: record.sha12,
      taskBookPath: record.taskBookPath,
      requireTaskBookSha12: true
    })
    : null
  if (v2Original !== null && v2Original.problem !== '') fail(v2Original.problem)
  const taskBookSha12 = typeof parsed.taskBookSha12 === 'string' ? parsed.taskBookSha12.trim() : ''
  if (taskBookSha12 === '') {
    fail('内置裁决回执必须带 taskBookSha12（这次派发的任务书指纹）：请让 Designer 按任务书的回执格式重新回复')
  }
  const verified = await verifyReceipt(parsed, {
    role: 'designer',
    allowedDirs: [resultsDirOf(dir, sliceId)],
    expectedTaskBookSha12: v2Original === null ? record.sha12 : String(v2Original.attempt.taskBookSha12 ?? '')
  })
  if (v2Original !== null) {
    if (pathKey(verified.path) !== pathKey(v2Original.path)) {
      fail(`回执的 artifactPath 必须是尝试 ${String(v2Original.attempt.attemptId ?? '')} 已收下的裁决原件 `
        + `${v2Original.path}；另存的副本不是这次交付`)
    }
  } else if (typeof record.resultPath !== 'string' || record.resultPath === ''
    || pathKey(verified.path) !== pathKey(record.resultPath)) {
    fail(`回执的 artifactPath 必须是这次派发登记的结果文件：${String(record.resultPath ?? '')}`)
  }
  let bytes
  try {
    bytes = await readFile(verified.path)
  } catch {
    fail(`裁决结果文件读不到：${verified.path}`)
  }
  // The bytes that are about to be consumed have to be the bytes whose fingerprint the receipt already
  // verified. Reading the file a second time opens a window in which it can change; only the second
  // read is consumed, so it must still hash to the same value verifyReceipt accepted.
  const observedSha12 = sha12OfBytes(bytes)
  if (observedSha12 !== verified.sha12) {
    fail(`裁决结果在读回后又变了：回执指纹是 ${String(verified.sha12)}，这次读到的是 ${observedSha12}；这一份不收件`)
  }
  if (v2Original !== null) {
    const digest = createHash('sha256').update(bytes).digest('hex')
    const recorded = String(v2Original.attempt.result?.sha256 ?? '').toLowerCase()
    if (recorded === '' || recorded !== digest) {
      fail(`裁决结果字节和尝试 ${String(v2Original.attempt.attemptId ?? '')} 已收下的原件不一致：`
        + '收件之后又换过内容，不能当那一份结论；请让 Designer 按同号原件重交')
    }
  }
  let value
  try {
    value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    fail(`裁决结果不是合法 JSON：${verified.path}`)
  }
  const decisions = validateArbitrationValue(value, requestedIds, issuesById, { record })
  const resultSha12 = verified.sha12
  return {
    decisions,
    dispatchId: record.dispatchId,
    channel: 'builtin',
    part: record.part,
    round: record.round,
    taskBookPath: record.taskBookPath,
    taskBookSha12: record.sha12,
    resultPath: verified.path,
    resultSha12,
    handoff: handoffOf(verified.path, resultSha12),
    arbitration: record
  }
}
