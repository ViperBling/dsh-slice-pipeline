/**
 * The Slice flow: start the design step, take the design back, confirm it and take a baseline,
 * extend the range, check the implementation, report and accept. Every action reads the module
 * document first, does the slow work, and only then writes the state back, so a failure in the
 * middle never leaves a half-recorded decision or baseline.
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { lstat, open, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DEFAULT_BUDGET, effectiveCodeProfiles, isAbsolutePath } from '../config.js'
import { resolveDocPath } from '../paths.js'
import { decodedPatchPathsOf, parsePatchStats } from '../review-package.js'
import { claimRun, isRunning, releaseRun, runKey, startCheckJob } from './background.js'
import { completeOrKeepPending, createChain, ensureBoard, markCompleted, reopenTask, retryPendingBoardTask } from './board.js'
import { isConvergent, latestRepairOf } from './convergence.js'
import { budgetText, canDispatch, countDispatch, resolveStop, restoreStatusOf, stopSlice, usageKey } from './budget.js'
import {
  checkViewOf, historyNoticeOf, migrationNoticeOf, readCheckRecord, readVerifiedPatch, stageCheckRecord
} from './check-record.js'
import {
  createCandidate, createDelivery, damagedDependencyProblemOf, deliveryBlockers, deliveryCandidateOf,
  deliveryChannelFixedOf, deliveryNotes, deliveryPolicyOf, deliveryPolicyShapeOf, deliveryProblemOf,
  deliveryRequiredCommandRecordsOf, deliveryWithPolicyOf, inputVersionDigestOf, isFormalBuiltinSlice, isTeamDelivery, markFormalBuiltin,
  markStrongReviewRequired, policyEffectiveDecisionProblemOf, policyRuleBasisValidOf, SAME_PART_RECHECK_MODE,
  unresolvedRevertPartialOf, v2DispatchAccounted
} from './delivery-contract.js'
import {
  bindingProblemOf, consentCallerOf, consentChoiceInstalledOf, consentStateOf, deliveryModeParamOf,
  startCapabilityProblemOf, startSelectionOf
} from './delivery-consent.js'
import { resolveDeliveryPolicy } from './delivery-policy.js'
import { appendRiskRaiseLedgerOf } from './delivery-risk.js'
import {
  POLICY_RULE_PREFIX, carriedPolicyRuleBasisOf, currentRuleVersionOf, matchedPolicyRulesOf, policyRuleBasisOf,
  policyRuleFileDiffTextOf, policyRuleFileDiffsOf, policyRuleVerificationOf, replayPolicyRulesOf
} from './delivery-policy-io.js'
import {
  autoWorkflowOf, compactDesignOf, consumeSkip, designerEffortFor, directImplementationOf,
  implementationBookOptionsOf, modeOf, noBaselineOf, recordSkip, skipHistory, skippedStagesOf, skips
} from './delivery-workflow.js'
import {
  mixedWorkspaceGateOf, workspaceAreasOf, workspaceEvidenceOf, workspaceEvidenceProblemsOf,
  workspaceEvidenceSectionOf
} from './delivery-workspaces.js'
import {
  collectReadOnlyCheckMaterial, compareRecordedFingerprints
} from './delivery-evidence.js'
import { checkDispatch } from './dispatch-check.js'
import {
  NATIVE_INTERNAL_A2_CONFIRM, nativeAgentPathOf, nativeExecutorActionProblemOf, nativeExecutorActive,
  nativeExecutorBindingActiveOf
} from './native-exec.js'
import { writerGateSeamOf, writerHoldOf, writerHoldReleaseOf, writerStopCheckOf } from './delivery-collaboration.js'
import {
  deliveryCheckStateChangesOf, deliveryCheckStateOf, deliveryFormalIntegrationProblemsOf,
  deliveryIntegrationProblemsOf, deliveryIntegrationProofProblemsOf, deliveryIntegrationScopeOf
} from './delivery-integration.js'
import { baselineTreeDigestOf } from './delivery-merge.js'
import { armDispatchReminder, cancelClearedReminder, dispatchReminderNote } from './dispatch-reminder.js'
import {
  assertRecordCurrent, designResultOf, dispatchDirOf, dispatchTaskBookPathOf, externalArgsOf, externalArgsText,
  externalEffortOf, newDispatchId, publishDesignFiles
} from './external-dispatch.js'
import { externalDeliveryProblemOf } from './delivery-external.js'
import {
  authorizationFactsOf, authorizationProblemOf, authorizeWith, leadCallerOf,
  builtinDispatchProblemOf, controlledBusinessProblemOf, deliveryBusinessGrantOf,
  attemptBudgetOf, dispatchDependencyProblemOf, dispatchGuideOf, formalDeliveryOn, receivedOriginalOf,
  reissueObligationOf, reissueStepEndedOf, reissueStepOf, revertJournalGateProblemOf, withRevertJournalRecheck
} from './delivery-attempt.js'
import {
  discardPreparedFile, inScope, isInside, isSafeRelative, pathKey, prepareTextFile, resolveAbsolute, toSlash,
  writeTextAtomic
} from './fs-utils.js'
import { FOCUS_KEYS } from './focus.js'
import { DEFAULT_PCH, findIncludeIssues } from './include-order.js'
import { leakExceptionsOf, nextDecisionId, usedIds } from './ids.js'
import { runGit } from './git.js'
import { rollbackVoidedRounds } from './issues.js'
import { findIdLeaks } from './leak.js'
import { applyGeneratedOutline, assessProjectOwnership, withDocWarning } from './module-actions.js'
import {
  BLOCKED_KIND_TEXT, SLICE_STATUS_TEXT, activeModuleWaiverOf, alignmentTableOf,
  decisionAlignmentOf, effectiveDecisionsOf, isWaivedSlice, missingAlignmentTextOf, outlineReadyForSlices,
  outlineStateTextOf
} from './module-doc.js'
import { parseReceipt, verifyReceipt } from './receipt.js'
import { findOverlaps, otherModuleFiles } from './conflicts.js'
import { coversProtected, probePath, productIsolationProblem, productModuleDirsOfWorkspace, productReadProblem } from './module-layout.js'
import { crossModuleRootsOf } from './module-root.js'
import { orderPatch } from './patch-order.js'
import { assessCases } from './observations.js'
import { createChange, p4Opened, p4Settings, readChange, readChangeRecord, setChangeDescription } from './p4.js'
import { checkP4Changes, clDescription, codeExtensionsOf, inScopeWithMeta } from './p4-rules.js'
import {
  compareP4Attribution, proveP4SubmittedDelivery, readP4Attribution, readP4Identity, readP4OpenedSnapshot,
  resolveOpened, settingsProblem, submittedRegistrationBindingProblems
} from './delivery-p4.js'
import {
  dueRequirementIdsOf, fieldPathOf, foldWrittenPath, frozenPathsOf, frozenProblemsOf, hasRequirements,
  inScopeByFieldPath, normalizeDesignConflicts, normalizeRequirementEvidence, normalizeRequirements,
  neverOf, partIndexOf, partIndexOfDeliveryPart, pathWithin, requirementIdsOf, requirementPathsOf,
  requirementReadPlan, requirementReadProblems, spaceKeyOf
} from './requirements.js'
import { findPlainWordHits, renderDeliveryGapReport, renderReport } from './report.js'
import {
  detectInterfaceChange, interfaceTrustedFilesOf, prepareHumanReviewPatch, writeHumanReviewPatch
} from './review-pack.js'
import {
  finishWorkTimer, notifyMetrics, recordCompletedRounds, registerRoleDispatch, sliceRelPath,
  startWorkTimer, workClockOf, writtenTaskBookBytes
} from './run-command.js'
import {
  commandInputDigestOf, environmentDigestOf, runVerifications, selectWorkspace, skipRecordsOf,
  verificationInputDigestOf
} from './verification.js'
import { DELIVERED_STATUSES } from './workflow.js'
import {
  applyCheckReverse, assertTreeWithoutProtected, changedFiles, currentTree, deleteRefs, diffCheck, diffCommits,
  ensureSnapshotRepo, extendBase, preflightSnapshot, publishedRefCommit, readSnapshotFile, setRef, snapshotCommit,
  snapshotDir, snapshotOptions, treeOf, workspaceStatus
} from './snapshot-git.js'
import { MODULE_FILE, readModule, updateModule } from './store.js'
import { guidanceAuthorizationDigestOf } from './live-guidance.js'
import {
  childNameOf, clearDispatchWatch, codeStandardPathOf, convergenceReminderMinutes, designerPrompt, dispatchHint, dispatchMessage,
  dispatchWatchOf, dispatchWatchScheduleIdOf, externalDesignerPrompt, recordDispatchWatch,
  DELIVERY_GUIDANCE_DESIGN_FIELDS, assessDeliveryGuidanceFor, deliveryGuidanceProblemOf,
  fixPrompt, taskBookFingerprintOf, taskBookPathStateOf, taskerPrompt,
  stageTaskBook, writeExternalTaskBook, writeTaskBook
} from './taskbook.js'

const PREFIX = 'slice_module：'
/**
 * The registration identity rules every direct V2 built-in hint must repeat beside its own fields:
 * both keys are mandatory, a new delivery task needs a fresh taskId, a retry/replacement reuses the
 * original taskId, and a new dispatch always needs a fresh requestId. The three-line dispatch message
 * and the tool schema stay untouched; this is guidance only and never mints an identifier.
 */
const V2_REGISTER_IDENTITY_LINES = Object.freeze([
  'taskId、requestId 都是 delivery-attempt（op=register）的必填参数，不能留空；未登记成功前还没有尝试编号和原件目的地，也没有交给子智能体。',
  'taskId 写这次真实交付任务的编号：本段轮还没有登记过时，由你新取一个非空、唯一的任务号（不要用 attemptId、requestId 或任务书指纹代替）；'
    + '同一交付任务的重试、重签或已取消旧支线的重派，沿用原任务记录的同一个 taskId——从上次 register / receive / reconcile 返回的 '
    + 'view.attempt.taskId 取，重签或补办记录另有明确任务号时以它为准，不要借用别的支线任务号；新的阶段、新的轮次或另一条支线不沿用旧任务号。',
  'requestId 写这次登记的重试键：每次新登记都取一个新的唯一值，旧 requestId 不能拿来登记新派发；'
    + '只有原样重试同一次登记（全部参数相同）才复用同一个 requestId，会取回原来的 attemptId 且不重复占额度；'
    + '同一 requestId 若登记参数不同会被拒绝。'
])
const V2_REGISTER_NOTE = '先登记这次派发，再用返回的 dispatchMessage 和 artifactPath；登记时 taskId、requestId 必填'
  + '（取值与复用见登记指引），未登记成功前没有交给子智能体；不要直接发旧的三行任务书消息，也不要把原件写到旧默认结果路径'
const RISK_LEVELS = ['low', 'medium', 'high']
const RISK_RANK = { low: 0, medium: 1, high: 2 }
const REVIEW_TIERS = ['high', 'standard', 'light']
/** Error mark of a publication that stopped because the product repository no longer isolates the modules. */
const PRODUCT_ISOLATION_CODE = 'ERR_PRODUCT_ISOLATION'
/** Error mark of a publication that stopped because the pinned tree/original/input no longer matched. */
const PUBLICATION_GUARD_CODE = 'ERR_CHECK_PUBLICATION_GUARD'
/** Error mark of a write refused because the current project authorization was withdrawn. */
const BUSINESS_GATE_CODE = 'ERR_DELIVERY_BUSINESS_GATE'
/** Error mark of a write refused because a policy update could not be tied to the approved version. */
const POLICY_UPDATE_GATE_CODE = 'ERR_DELIVERY_POLICY_GATE'
/**
 * Error mark of a snapshot check that proved the work tree moved after the last check. Only this mark
 * means "the tree really changed"; every other refusal of the same check says the comparison could not
 * be made at all, which is a reason to stop and look instead of throwing a conclusion away.
 */
export const TREE_MOVED_CODE = 'ERR_TREE_MOVED'

/** Why a review record of a checked Slice stopped counting. */
const INVALIDATED_REASON = '这次检查重做了一遍，那一轮审查看的是改动前的代码'

/** Where a check landed when the state is not `checking`; `pendingCheck` remembers the rest. */
const INTERRUPTED_FALLBACK_STATUS = 'implementing'

/**
 * Attach `metricsCapture` strictly once, inside the committed write that first moves a planned
 * Slice into a working stage (`designing` or `implementing`). Pre-upgrade or resumed Slices are
 * never backfilled or reset.
 * @param target - mutable Slice draft inside `updateModule`
 * @param startedAt - committed start timestamp
 */
function ensureMetricsCapture(target, startedAt) {
  if (target?.status === 'planned' && !isPlainObject(target.metricsCapture)) {
    target.metricsCapture = {
      version: 1,
      id: randomUUID(),
      startedAt
    }
  }
}

/**
 * Whether a Slice already really started, judged from what a start produces rather than from a policy
 * flag. A Slice can be moved back to `planned` by a skipped design or a workflow change after it was
 * already dispatched, and that Slice must not be upgraded by its next start.
 *
 * Only evidence of real work counts: a dispatch counted in the budget, a published check, review or
 * verification record, a baseline snapshot, or an implementation part. Fields a planned Slice may
 * already carry (scope, waiver parameters, manual-implementation parameters, an empty record skeleton)
 * are not evidence, and neither is the statistics capture record: the decision never depends on
 * statistics being enabled or recorded. An old Slice without statistics still has its dispatch count.
 * @param slice - one Slice record of the module document
 * @returns true when the Slice has any evidence of a real start
 */
export function sliceHasStarted(slice) {
  if (!isPlainObject(slice)) return false
  // A delivery record is only ever written by the write that really started the Slice, so its presence is
  // evidence of a start on its own - including a record this version cannot read.
  if (slice.deliveryV2 !== undefined && slice.deliveryV2 !== null) return true
  if (isConvergent(slice)) return true
  if (Number.isInteger(slice.dispatches) && slice.dispatches > 0) return true
  const usage = isPlainObject(slice.usage) ? slice.usage : {}
  for (const entry of Object.values(usage)) {
    if (!isPlainObject(entry)) continue
    if (Number.isInteger(entry.dispatches) && entry.dispatches > 0) return true
    if (Number.isInteger(entry.fixRounds) && entry.fixRounds > 0) return true
  }
  if (Array.isArray(slice.checks) && slice.checks.length > 0) return true
  if (Array.isArray(slice.reviews) && slice.reviews.length > 0) return true
  if (Array.isArray(slice.verifications) && slice.verifications.length > 0) return true
  if (isPlainObject(slice.snapshots) && typeof slice.snapshots.base === 'string' && slice.snapshots.base !== '') return true
  if (Array.isArray(slice.parts) && slice.parts.length > 0) return true
  return false
}

/**
 * Whether a new-protocol Slice is parked on the hard send-back cap: its last check is a failed one that
 * refused to dispatch again, and no child is in flight any more. This is not a stop state of its own:
 * the Slice keeps its original status so the user can deal with the work directly and then re-check the
 * same delivery. The read helper exists so `status` can say "waiting for the user" instead of "waiting
 * for a Tasker" in both files that render next steps.
 * @param slice - one Slice record of the module document
 * @returns true when the Slice waits on the user because the send-back cap was reached
 */
export function retryLimitStopped(slice) {
  if (!isConvergent(slice)) return false
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(last) || last.retryLimit !== true) return false
  if (last.passed === true || last.stopped === true) return false
  return dispatchWatchOf(slice) === null
}

/**
 * The `reviewFlow` value a start writes in the same committed write that moves a Slice out of `planned`:
 * `2` only for the exact first real start of a Slice that never started before, null for a re-dispatch,
 * for a Slice returned to `planned` after it already started, and for a new-protocol re-start.
 * @param slice - the Slice record read before the action
 * @returns 2 or null
 */
export function firstStartReviewFlowOf(slice) {
  if (slice?.status !== 'planned') return null
  if (isConvergent(slice)) return null
  return sliceHasStarted(slice) ? null : 2
}

/**
 * The protocol a start really runs with: about to be written as new, already new, or the old protocol.
 * The task book is rendered before the state write, so both are computed from this one value and can
 * never disagree about which protocol the Slice runs.
 * @param slice - the Slice record read before the action
 * @param firstFlow - the value `firstStartReviewFlowOf` returned for this start
 * @returns 2 or null
 */
function effectiveReviewFlowOf(slice, firstFlow) {
  if (firstFlow === 2) return 2
  return isConvergent(slice) ? 2 : null
}

/**
 * Whether this call runs the isolated exercise of the delivery protocol.
 *
 * The switch is a test seam of the tool factory: it is not a request parameter and not read from the
 * environment, so no caller can opt a real project into a protocol the host has not opened.
 * @param context - action context
 * @returns true when the delivery protocol is exercised
 */
function deliveryPilotOn(context) {
  return context?.deliveryPilot === true
}

/**
 * Whether this call may take the strict P4 path of the isolated exercise.
 *
 * The switch alone is not enough: a tool instance that has it may still be running old-generation
 * Slices, and those keep the old path. Only a Slice that really runs the delivery protocol, or the
 * one write that installs it on a Slice that never started, may take the strict path.
 * @param context - action context
 * @param slice - the Slice record read before the action
 * @param installing - whether this call installs the delivery protocol on that Slice
 * @returns true when the strict P4 path applies
 */
function strictP4On(context, slice, installing = true) {
  if (!deliveryPilotOn(context)) return false
  if (isTeamDelivery(slice)) return true
  if (firstStartReviewFlowOf(slice) !== 2) return false
  return installing !== false
}

/**
 * Whether one call that names a Slice really runs the delivery protocol for it: the Slice already
 * carries the record, or this very call is the one write that installs it.
 *
 * A first real start of a never-started Slice is the only call that can install the protocol. Once the
 * trusted project-trial choice capability is installed, leaving `deliveryMode` out no longer installs
 * it (`sliceStart` refuses to reach the isolated install by omission), so such a start is an ordinary
 * start and keeps the old P4 path with it. Every other call keeps the answer it always had: a Slice
 * that already runs the protocol is strict, and an action that cannot install the protocol is not
 * second-guessed here.
 * @param options - `{ context, slice, action, params }`
 * @returns true when the call runs or installs the delivery protocol
 */
export function deliveryProtocolCallOf({ context = {}, slice = null, action = '', params = {} } = {}) {
  if (isTeamDelivery(slice)) return true
  if (firstStartReviewFlowOf(slice) !== 2) return false
  if (action !== 'slice-start') return true
  if (deliveryModeParamOf(params, 'slice-start').present) return true
  if (context?.deliveryPilot !== true) return false
  return !consentChoiceInstalledOf(context)
}

/**
 * Why this call may not touch P4 at all, or null when it may.
 *
 * A Slice that really runs the delivery protocol never falls back to the old P4 path: an instance
 * without the isolated exercise switch stops before any command, and an instance whose command is not
 * an explicitly injected absolute binary carrying every anchor stops before the first command too.
 * @param context - action context
 * @param slice - the Slice record read before the action
 * @param workspace - the workspace record of that Slice
 * @param installing - whether this call installs the delivery protocol on that Slice
 * @returns a Chinese sentence, or null
 */
function p4StrictRefusal(context, slice, workspace, installing = true) {
  if (workspace?.vcs !== 'p4') return null
  const installed = isTeamDelivery(slice)
  if (!deliveryPilotOn(context)) {
    // Only a Slice that already runs the protocol is stopped here; the two older generations keep
    // their own path in an instance without the switch.
    return installed
      ? '这一片已经在跑 V2 交付协议，但这次调用没有打开隔离试验开关：不能退回旧的 P4 路径（旧的会自己建 CL、写说明、转移文件），请用带开关的实例'
      : null
  }
  if (!installed && !strictP4On(context, slice, installing)) return null
  return settingsProblem(p4Settings(workspace, context?.p4))
}

/**
 * The isolation question of one call: the strict read on the isolated exercise, the old read otherwise.
 *
 * A Slice that really runs the delivery protocol may not answer "is a module path open?" with the old
 * `p4 opened` read, which proves neither whose command answered nor who owns a record.
 * @param options - `{ workspace, excludes, context, slice, installing }`
 * @returns `{Promise<{ problem: string|null }>}`
 */
function productIsolationOf({ workspace, excludes, context, slice, installing = true }) {
  if (workspace?.vcs === 'p4' && strictP4On(context, slice, installing)) {
    return productIsolationProblem({
      workspace,
      excludes,
      p4: context?.p4,
      strict: { settings: p4Settings(workspace, context?.p4), trusted: context?.p4Trusted ?? {} }
    })
  }
  return productIsolationProblem({ workspace, excludes, p4: context?.p4 })
}

/**
 * Stop a call that meets a delivery record this version cannot read, before any protocol branch.
 * @param slice - the Slice record read before the action
 * @param sliceId - Slice id for the message
 */
function refuseBrokenDelivery(slice, sliceId) {
  const problem = deliveryProblemOf(slice)
  if (problem !== null) fail(`${sliceId}：${problem}`)
}

/** Whether two JSON-serializable values are exactly the same. */
function sameJsonOf(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Readable rule identities of one resolved list, for a refusal that names the mismatch. */
function ruleNamesTextOf(rules) {
  const names = (Array.isArray(rules) ? rules : [])
    .map((rule) => (typeof rule?.id === 'string' ? rule.id.trim() : ''))
    .filter((id) => id !== '')
  return names.length > 0 ? names.join('、') : '无'
}

/**
 * Resolve one complete delivery policy from verified server-side facts.
 *
 * The caller supplies the scope whose files were approved and, for a check, the files the real diff
 * touched. The existing policy is always the same Slice's current `deliveryV2.policy`; its rules are
 * carried forward so a later round never drops an old requirement. The original approved profile basis
 * is replayed on the same concrete files and compared with the current effective matches, so removing
 * or disabling an approved mapping cannot make a first hit disappear silently, while an unrelated
 * configuration change with the same effective hits is not treated as a new approval.
 * When the current configuration no longer hits the same standards on those real files, the change is
 * refused before any authorization is asked: an approved mapping cannot be replaced by `none`, deleted
 * or shadowed. Any resulting policy keeps the original approved profiles and only advances the frozen
 * digest of a standard that was re-read, so future files still follow the approved mapping.
 * @param options - `{ module, slice, context, scope, design, existing, authorization, patchFiles,
 *   impactRisk }`; `impactRisk` is a verified real-impact raise from the interface facts of the diff
 * @returns a resolution result, or `{ ok: false, problem }`
 */
async function frozenMeasurementFreezeOf({ module, slice, context }) {
  const seam = typeof context?.deliveryMeasurement === 'function' ? context.deliveryMeasurement : null
  if (seam === null) return null
  const answer = await seam({
    phase: 'freeze',
    module,
    slice,
    sliceId: String(slice?.id ?? ''),
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
  })
  if (!isPlainObject(answer) || answer.state !== 'recorded' || !isPlainObject(answer.rule)) return null
  return answer.rule
}

async function deliveryPolicyResolutionOf({
  module, slice, context, scope, design = null, existing = null, authorization = undefined, patchFiles = [],
  impactRisk = ''
}) {
  const profiles = effectiveCodeProfiles(context?.config)
  const pluginRoot = typeof context?.pluginRoot === 'string' ? context.pluginRoot : ''
  const focus = typeof slice?.focus === 'string' ? slice.focus : ''
  const basis = await policyRuleBasisOf(profiles, pluginRoot)
  const scopeEntries = Array.isArray(scope)
    ? scope.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []
  const concretePatchFiles = Array.isArray(patchFiles)
    ? patchFiles.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []
  const matched = await matchedPolicyRulesOf({
    scope: scopeEntries,
    patchFiles: concretePatchFiles,
    profiles,
    pluginRoot,
    focus
  })
  if (!matched.ok) return { ok: false, problem: matched.problem }
  const previousPolicy = isPlainObject(existing) ? existing : null
  const shape = previousPolicy === null ? 'none' : deliveryPolicyShapeOf(previousPolicy)
  if (shape === 'broken') {
    return {
      ok: false,
      problem: '这一片的交付政策来源字段形状不对（commands / sources / ruleBasis 等），记录已经损坏；'
        + '先核对 module.json，不要按旧实验记录继续'
    }
  }
  const oldRules = previousPolicy !== null && Array.isArray(previousPolicy.requirements?.rules)
    ? previousPolicy.requirements.rules.filter((item) => isPlainObject(item) && typeof item.id === 'string' && item.id.trim() !== '')
    : []
  const oldRuleIds = new Set()
  const ruleEntries = []
  const ruleById = new Map()
  let oldRuleChanged = false
  for (const old of oldRules) {
    const id = old.id.trim()
    if (oldRuleIds.has(id)) continue
    const recorded = typeof old.version === 'string' ? old.version.trim() : ''
    oldRuleIds.add(id)
    const current = await currentRuleVersionOf(id, { pluginRoot })
    let entry
    if (current.known) {
      if (!current.readable) {
        return {
          ok: false,
          problem: `原有必需规则「${id}」的标准文件现在读不到或缺失，不能生成新政策；先恢复规则文件并核对内容`
        }
      }
      if (recorded === '' || current.version !== recorded) oldRuleChanged = true
      entry = { id, version: current.version, matched: true }
    } else {
      entry = { id, version: recorded, matched: true }
    }
    ruleEntries.push(entry)
    ruleById.set(id, entry)
  }
  let frozen = { ok: true, rules: [] }
  let effectiveChanged = false
  let frozenVersionChanged = false
  const newRules = []
  if (previousPolicy !== null && shape === 'new') {
    frozen = await replayPolicyRulesOf({
      basis: previousPolicy.ruleBasis,
      scope: scopeEntries,
      patchFiles: concretePatchFiles,
      pluginRoot,
      focus
    })
    if (!frozen.ok) {
      return {
        ok: false,
        problem: `原批准规则映射复核不了：${frozen.problem}；先恢复或核对原规则配置与标准文件，再重新执行`
      }
    }
    // The approved mapping is the authority. A configuration change may add or remove unrelated entries,
    // but on these real files the current configuration has to hit the same standards the approved
    // mapping hits on every file. Comparing only the de-duplicated whole-batch rule list lets one file
    // losing its hit hide behind another file still matching the same standard. Dropping the hit with
    // `none`, deleting the mapping or shadowing it with another path rule cannot be papered over with
    // one authorization, and an unrelated authorization shift cannot smuggle such a mapping change in
    // beside it.
    const fileDiffs = policyRuleFileDiffsOf({
      approved: frozen.profileResult, current: matched.profileResult
    })
    if (fileDiffs === null) {
      return {
        ok: false,
        problem: '原批准规则映射的逐文件命中核对不了：读不出真实文件的命中结果；'
          + '先恢复或核对原规则配置与标准文件，再重新执行'
      }
    }
    if (fileDiffs.length > 0) {
      const shown = fileDiffs.slice(0, 5).map((item) => policyRuleFileDiffTextOf(item)).join('；')
      const more = fileDiffs.length > 5 ? `；另有 ${fileDiffs.length - 5} 个文件的命中不同` : ''
      return {
        ok: false,
        problem: `原批准规则映射和当前规则配置在真实文件上对不上（${shown}${more}）：`
          + '已批准的标准要求不能靠改映射、换成 none 或删映射取消，'
          + '有授权也不能删除已批准的要求；请恢复原来的规则配置后再重新执行'
      }
    }
    const frozenIds = frozen.rules.map((rule) => rule.id).sort()
    const liveIds = matched.rules.map((rule) => rule.id).sort()
    if (!sameJsonOf(frozenIds, liveIds)) {
      const files = [...new Set(concretePatchFiles.length > 0 ? concretePatchFiles : scopeEntries)]
      const filesText = files.length === 0
        ? '这次的文件'
        : `${files.slice(0, 5).join('、')}${files.length > 5 ? ' 等' : ''}`
      return {
        ok: false,
        problem: `原批准规则映射和当前规则配置在真实文件上对不上（${filesText}：原批准命中 ${ruleNamesTextOf(frozen.rules)}，`
          + `当前配置命中 ${ruleNamesTextOf(matched.rules)}）：已批准的标准要求不能靠改映射、换成 none 或删映射取消，`
          + '有授权也不能删除已批准的要求；请恢复原来的规则配置后再重新执行'
      }
    }
    const frozenMap = new Map(frozen.rules.map((rule) => [rule.id, rule]))
    const currentMap = new Map(matched.rules.map((rule) => [rule.id, rule]))
    for (const id of new Set([...frozenMap.keys(), ...currentMap.keys()])) {
      const approved = frozenMap.get(id)
      const live = currentMap.get(id)
      if ((approved?.version ?? '') !== (live?.version ?? '')) effectiveChanged = true
      if ((approved === undefined) !== (live === undefined)) effectiveChanged = true
    }
    for (const rule of frozen.rules) {
      const live = currentMap.get(rule.id)
      let version = live?.version
      if (version === undefined) {
        const current = await currentRuleVersionOf(rule.id, { pluginRoot })
        if (!current.known || !current.readable) {
          return {
            ok: false,
            problem: `原批准命中的必需规则「${rule.id}」的标准文件现在读不到或缺失，不能删除或替换已有要求；`
              + '先恢复规则文件并核对内容'
          }
        }
        version = current.version
      }
      if (version !== rule.version) frozenVersionChanged = true
      const entry = ruleById.get(rule.id)
      if (entry !== undefined) {
        if (entry.version !== version) {
          entry.version = version
          oldRuleChanged = true
        }
        continue
      }
      const next = { id: rule.id, version, matched: true }
      ruleEntries.push(next)
      ruleById.set(rule.id, next)
      newRules.push(next)
    }
    for (const rule of matched.rules) {
      const entry = ruleById.get(rule.id)
      if (entry !== undefined) {
        if (entry.version !== rule.version) {
          entry.version = rule.version
          oldRuleChanged = true
        }
        continue
      }
      const next = { id: rule.id, version: rule.version, matched: true }
      ruleEntries.push(next)
      ruleById.set(rule.id, next)
      newRules.push(next)
    }
  } else {
    for (const rule of matched.rules) {
      if (ruleById.has(rule.id)) continue
      const next = { id: rule.id, version: rule.version, matched: true }
      ruleEntries.push(next)
      ruleById.set(rule.id, next)
      newRules.push(next)
    }
  }
  const constraints = []
  if (scopeEntries.length > 0) {
    constraints.push({ id: 'approved-scope', source: 'slice-scope', writeAreas: [...scopeEntries] })
  }
  const designRisk = isPlainObject(design) && RISK_LEVELS.includes(design.risk) ? design.risk : ''
  if (designRisk !== '') constraints.push({ id: 'design-risk', source: 'design', risk: designRisk })
  // An impact source already frozen in the previous policy stays part of the provenance even when the
  // new diff no longer shows the same interface change; dropping it would change `policyId` for a
  // reason the code no longer states, and a stronger verified impact still wins.
  const recordedImpactSource = Array.isArray(previousPolicy?.sources)
    && previousPolicy.sources.some((source) => source?.level === 'hard'
      && String(source?.id ?? '') === 'verified-impact' && String(source?.source ?? '') === 'real-diff')
  const requestedImpact = typeof impactRisk === 'string' && RISK_LEVELS.includes(impactRisk) ? impactRisk : ''
  const carriedImpact = recordedImpactSource && RISK_LEVELS.includes(previousPolicy?.risk)
    ? previousPolicy.risk
    : ''
  const effectiveImpact = requestedImpact !== ''
    && (carriedImpact === '' || RISK_RANK[requestedImpact] > RISK_RANK[carriedImpact])
    ? requestedImpact
    : carriedImpact
  if (effectiveImpact !== '') constraints.push({ id: 'verified-impact', source: 'real-diff', risk: effectiveImpact })
  const tier = typeof slice?.reviewTier === 'string' && REVIEW_TIERS.includes(slice.reviewTier)
    ? slice.reviewTier
    : ''
  if (tier === 'high') constraints.push({ id: 'review-tier', source: 'slice', risk: 'high' })
  const defaultsRisk = tier === 'high' ? 'high' : (tier === 'light' ? 'low' : 'medium')
  const decisions = effectiveDecisionsOf(module, String(slice?.id ?? ''))
    .map((decision) => ({
      id: typeof decision?.id === 'string' ? decision.id.trim() : '',
      kind: typeof decision?.kind === 'string' ? decision.kind.trim() : ''
    }))
    .filter((decision) => decision.id !== '')
  // The measurement rule identity is frozen before any run exists; a host that cannot answer leaves the
  // Slice without a measurement requirement, exactly as a regular session has none.
  const measurement = await frozenMeasurementFreezeOf({ module, slice, context })
  const input = {
    constraints,
    decisions,
    rules: [...ruleEntries, ...newRules],
    defaults: { risk: defaultsRisk, budget: deliveryBudgetOf(context?.config) },
    workspace: workspaceOf(module, slice),
    ...(previousPolicy !== null ? { existing: previousPolicy } : {}),
    ...(authorization !== undefined && authorization !== null ? { authorization } : {}),
    ...(measurement !== null ? { measurement } : {})
  }
  const resolved = resolveDeliveryPolicy(input)
  if (!resolved.ok) {
    return { ok: false, problem: `交付政策解析失败：${resolved.problems.join('；')}` }
  }
  let nextBasis = basis
  if (previousPolicy !== null && shape === 'new') {
    nextBasis = carriedPolicyRuleBasisOf(previousPolicy.ruleBasis, resolved.requirements?.rules ?? [])
    if (nextBasis === null) {
      return {
        ok: false,
        problem: '原批准规则映射的依据损坏，不能在新政策里继续保留原映射；先核对原政策记录再重新执行'
      }
    }
  }
  return {
    ok: true,
    resolved,
    basis: nextBasis,
    matched,
    previousPolicy,
    oldRules,
    oldRuleIds,
    oldRuleChanged,
    newRules,
    effectiveChanged,
    frozenVersionChanged,
    frozen
  }
}

/**
 * The frozen policy of one resolved policy value, with its provenance attached.
 * @param resolved - output of `resolveDeliveryPolicy`
 * @param basis - approved standard-matching basis to keep beside the policy
 * @returns the policy object ready for `slice.deliveryV2.policy`
 */
function frozenPolicyOf(resolved, basis) {
  return createDelivery({ ...resolved, ruleBasis: basis }).policy
}

/**
 * Why one already frozen requirement would disappear from a newly resolved policy, or ''.
 * Existing requirements are never dropped by a later resolution: a command, rule or evidence item
 * the policy still requires must stay required even when the configuration around it changed.
 * @param previousPolicy - the policy being replaced
 * @param resolved - the newly resolved policy value
 * @returns a Chinese sentence, or ''
 */
function lostRequirementProblemOf(previousPolicy, resolved) {
  const oldRequirements = previousPolicy?.requirements
  const newRequirements = resolved?.requirements
  if (!isPlainObject(oldRequirements) || !isPlainObject(newRequirements)) return ''
  const checkKey = (item) => `${String(item?.kind ?? '')}\u0000${String(item?.name ?? '')}`
  const newChecks = new Set((Array.isArray(newRequirements.checks) ? newRequirements.checks : []).map(checkKey))
  for (const item of Array.isArray(oldRequirements.checks) ? oldRequirements.checks : []) {
    if (newChecks.has(checkKey(item))) continue
    return `已有必需命令「${String(item?.name ?? '')}」在新的配置里找不到，不能删除已有要求；`
      + '先恢复该命令，或保留原来的配置'
  }
  const newEvidence = new Set((Array.isArray(newRequirements.evidence) ? newRequirements.evidence : [])
    .map((item) => String(item ?? '')))
  for (const item of Array.isArray(oldRequirements.evidence) ? oldRequirements.evidence : []) {
    if (newEvidence.has(String(item ?? ''))) continue
    return `已有必需证据「${String(item ?? '')}」不再被要求，不能删除已有要求；先核对外部验证或规则配置`
  }
  const newRuleIds = new Set((Array.isArray(newRequirements.rules) ? newRequirements.rules : [])
    .map((item) => String(item?.id ?? '')))
  for (const item of Array.isArray(oldRequirements.rules) ? oldRequirements.rules : []) {
    if (newRuleIds.has(String(item?.id ?? ''))) continue
    return `已有必需规则「${String(item?.id ?? '')}」不再被要求，不能删除已有要求；先核对规则配置`
  }
  return ''
}

/**
 * Whether one check's policy change is fully covered by the original approval.
 *
 * At `check` two explained changes need no new authorization: a first rule match from the real diff and
 * a verified interface/shared-layout impact raise. Every other requirement, command, budget, write
 * area, relaxation and earlier source must stay exactly as frozen, and the only new sources allowed are
 * the added rules and (when the risk really rose) the `verified-impact` real-diff source.
 * @param previousPolicy - the policy being replaced
 * @param resolved - the newly resolved policy value
 * @param newRules - the rules newly matched by this resolution
 * @param impactRisk - the verified impact raise that triggers this resolution, or ''
 * @returns true only when nothing outside those explained changes moved
 */
function policyDerivationAtCheckOf(previousPolicy, resolved, newRules, impactRisk = '') {
  const previousRisk = RISK_LEVELS.includes(previousPolicy?.risk) ? previousPolicy.risk : ''
  const resolvedRisk = RISK_LEVELS.includes(resolved?.risk) ? resolved.risk : ''
  const askedImpact = typeof impactRisk === 'string' && RISK_LEVELS.includes(impactRisk) ? impactRisk : ''
  const expectedRisk = previousRisk !== '' && askedImpact !== ''
    && RISK_RANK[askedImpact] > RISK_RANK[previousRisk]
    ? askedImpact
    : previousRisk
  if (previousRisk === '' || resolvedRisk !== expectedRisk) return false
  const impactRaised = resolvedRisk !== previousRisk
  if (!sameJsonOf(previousPolicy?.budget, resolved.budget)) return false
  if (!sameJsonOf(previousPolicy?.authorization ?? null, resolved.authorization ?? null)) return false
  if (!sameJsonOf(previousPolicy?.writeAreas ?? null, resolved.writeAreas ?? null)) return false
  if (!sameJsonOf(previousPolicy?.commands ?? [], resolved.commands)) return false
  const oldRequirements = previousPolicy?.requirements ?? {}
  const newRequirements = resolved.requirements ?? {}
  if (!sameJsonOf(oldRequirements.checks ?? [], newRequirements.checks ?? [])) return false
  if (!sameJsonOf(oldRequirements.evidence ?? [], newRequirements.evidence ?? [])) return false
  const oldRules = Array.isArray(oldRequirements.rules) ? oldRequirements.rules : []
  const nextRules = Array.isArray(newRequirements.rules) ? newRequirements.rules : []
  if (nextRules.length !== oldRules.length + newRules.length) return false
  for (let index = 0; index < oldRules.length; index += 1) {
    if (!sameJsonOf(oldRules[index], nextRules[index])) return false
  }
  if (!sameJsonOf(previousPolicy?.relaxations ?? [], resolved.relaxations ?? [])) return false
  const addedIds = new Set(newRules.map((rule) => rule.id))
  const oldSources = Array.isArray(previousPolicy?.sources) ? previousPolicy.sources : []
  const nextSources = Array.isArray(resolved.sources) ? resolved.sources : []
  const keyOfSource = (source) => JSON.stringify(source)
  const nextKeys = new Set(nextSources.map(keyOfSource))
  for (const source of oldSources) {
    if (!nextKeys.has(keyOfSource(source))) return false
  }
  const oldKeys = new Set(oldSources.map(keyOfSource))
  for (const source of nextSources) {
    if (oldKeys.has(keyOfSource(source))) continue
    if (source?.level === 'rule' && addedIds.has(String(source?.id ?? ''))) continue
    if (impactRaised && source?.level === 'hard' && String(source?.id ?? '') === 'verified-impact'
      && String(source?.source ?? '') === 'real-diff') continue
    return false
  }
  if (impactRaised && !nextSources.some((source) => source?.level === 'hard'
    && String(source?.id ?? '') === 'verified-impact' && String(source?.source ?? '') === 'real-diff')) {
    return false
  }
  return true
}

/**
 * Decide how one policy resolution differs from the frozen policy and whether the original approval
 * still covers it.
 *
 * A same-version first match inside the approved rule basis and a verified real-impact raise may be
 * bound to the new candidate without asking again. A changed command definition, changed rule content,
 * or any other difference at `check` needs the trusted policy-update seam, while a rule configuration
 * that no longer hits the approved mapping on the real files was already refused by the resolver.
 * At `design-confirm` and `scope-add` the reviewed final range/risk and newly matched same-version
 * rules are covered by the action's own approval; command and frozen-rule drift still needs the seam.
 * A change that would keep the policy id but rewrite the frozen rule basis is refused as a same-id
 * table swap.
 * @param options - `{ resolution, action, impactRisk }`
 * @returns `{ ok: true, changed, policy, needsSeam, ... }` or `{ ok: false, problem }`
 */
function deliveryPolicyChangeOf({ resolution, action, impactRisk = '' }) {
  const previousPolicy = resolution.previousPolicy
  const resolved = resolution.resolved
  const oldBasis = policyRuleBasisValidOf(previousPolicy?.ruleBasis) ? previousPolicy.ruleBasis : null
  const lost = lostRequirementProblemOf(previousPolicy, resolved)
  if (lost !== '') return { ok: false, problem: lost }
  const commandsChanged = Array.isArray(previousPolicy?.commands)
    ? !sameJsonOf(previousPolicy.commands, resolved.commands)
    : true
  const policyIdChanged = String(resolved.policyId ?? '') !== String(previousPolicy?.policyId ?? '')
  let needsSeam = resolution.oldRuleChanged || resolution.frozenVersionChanged
    || resolution.effectiveChanged || commandsChanged || (oldBasis === null && policyIdChanged)
  if (action === 'check' && policyIdChanged && !needsSeam) {
    needsSeam = !policyDerivationAtCheckOf(previousPolicy, resolved, resolution.newRules, impactRisk)
  }
  if (!policyIdChanged && needsSeam) {
    return {
      ok: false,
      problem: '这次政策更新没有改变政策编号，却会换掉已批准规则映射或要求；不能同号换表，'
        + '请恢复原来的规则配置后再重新执行'
    }
  }
  const impactRaised = policyIdChanged && impactRisk !== ''
    && RISK_LEVELS.includes(impactRisk) && RISK_LEVELS.includes(previousPolicy?.risk)
    && RISK_RANK[impactRisk] > RISK_RANK[previousPolicy.risk]
  const policy = frozenPolicyOf(resolved, resolution.basis)
  if (!policyIdChanged && !needsSeam) {
    return {
      ok: true,
      changed: false,
      policy: previousPolicy,
      previousPolicyId: String(previousPolicy.policyId ?? ''),
      needsSeam: false,
      resolution,
      impactRisk: ''
    }
  }
  return {
    ok: true,
    changed: true,
    policy,
    previousPolicyId: String(previousPolicy?.policyId ?? ''),
    needsSeam,
    resolution,
    impactRisk: impactRaised ? impactRisk : ''
  }
}

/**
 * Build the policy update plan for one action that already has a frozen policy, and ask the trusted
 * seam when the change is not covered by the original approval.
 * @param options - `{ moduleDir, module, slice, context, scope, design, patchFiles, action,
 *   expectedRevision, impactRisk }`
 * @returns `{ ok: true, update: object|null }` or `{ ok: false, problem }`
 */
async function deliveryPolicyUpdatePlanOf({
  moduleDir, module, slice, context, scope, design = null, patchFiles = [], action, expectedRevision,
  impactRisk = ''
}) {
  const existing = deliveryPolicyOf(slice)
  if (!isTeamDelivery(slice) || existing === null) return { ok: true, update: null }
  const shape = deliveryPolicyShapeOf(existing)
  if (shape === 'legacy') return { ok: true, update: null }
  if (shape === 'broken') {
    return {
      ok: false,
      problem: '这一片的交付政策来源字段形状不对（commands / sources / ruleBasis 等），记录已经损坏；'
        + '先核对 module.json，不要按旧实验记录继续'
    }
  }
  const resolution = await deliveryPolicyResolutionOf({
    module, slice, context, scope, design, existing, authorization: undefined, patchFiles, impactRisk
  })
  if (!resolution.ok) return { ok: false, problem: resolution.problem }
  const change = deliveryPolicyChangeOf({ resolution, action, impactRisk })
  if (!change.ok) return { ok: false, problem: change.problem }
  if (!change.changed) return { ok: true, update: null }
  if (!change.needsSeam) {
    return {
      ok: true,
      update: {
        policy: change.policy,
        previousPolicyId: change.previousPolicyId,
        needsSeam: false,
        impactRisk: change.impactRisk,
        expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : null
      }
    }
  }
  const authorized = await deliveryPolicyUpdateAuthorizedOf({
    moduleDir,
    module,
    slice,
    context,
    previousPolicy: existing,
    nextPolicy: change.policy,
    action,
    moduleRevision: expectedRevision
  })
  if (!authorized.ok) return { ok: false, problem: authorized.problem }
  return {
    ok: true,
    update: {
      policy: change.policy,
      previousPolicyId: change.previousPolicyId,
      needsSeam: true,
      impactRisk: change.impactRisk,
      facts: authorized.facts,
      seam: authorized.seam,
      expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : null
    }
  }
}

/**
 * The caller and root the host really saw, when it can answer that question.
 * @param context - action context
 * @returns `{ caller, root }`; either may be null when the host cannot answer
 */
async function policyCallerOf(context) {
  const caller = context?.exec?.agent ?? null
  let root = null
  if (typeof context?.subagents?.rootOf === 'function' && caller !== null) {
    try {
      root = await context.subagents.rootOf(caller)
    } catch {
      root = null
    }
  }
  return { caller, root }
}

/**
 * Ask the internal trusted seam whether one policy change outside the original approval may happen.
 *
 * The seam is never a request parameter and a regular installation passes none, so a change that
 * cannot rely on the original approval is refused instead of refreshed. The facts bind the exact
 * module, plan, Slice, revision and old → new policy identities.
 * @param options - `{ moduleDir, module, slice, context, previousPolicy, nextPolicy, action, moduleRevision }`
 * @returns `{ ok: true, facts, seam }` or `{ ok: false, problem, facts? }`
 */
async function deliveryPolicyUpdateAuthorizedOf({
  moduleDir, module, slice, context, previousPolicy, nextPolicy, action, moduleRevision
}) {
  const seam = context?.deliveryPolicyAuthorization
  const previousPolicyId = typeof previousPolicy?.policyId === 'string' ? previousPolicy.policyId.trim() : ''
  const policyId = typeof nextPolicy?.policyId === 'string' ? nextPolicy.policyId.trim() : ''
  const callerInfo = await policyCallerOf(context)
  const facts = {
    caller: callerInfo.caller,
    root: callerInfo.root,
    moduleDir: String(moduleDir ?? ''),
    projectRoot: String(workspaceOf(module, slice).root ?? ''),
    moduleRevision: Number.isInteger(moduleRevision) ? moduleRevision : null,
    sliceId: String(slice?.id ?? ''),
    planGeneration: planGenerationOf(module),
    previousPolicyId,
    policyId,
    authorization: isPlainObject(previousPolicy?.authorization) ? JSON.parse(JSON.stringify(previousPolicy.authorization)) : null,
    proposedPolicy: JSON.parse(JSON.stringify(nextPolicy ?? {})),
    action: String(action ?? '')
  }
  if (typeof seam !== 'function') {
    return {
      ok: false,
      facts,
      problem: `交付政策要从 ${previousPolicyId || '旧版'} 换成新版本 ${policyId || '未知'}，但当前工具实例没有安装可核对政策更新的受信授权边界；`
        + '旧政策和旧证据原样保留，这次不写新政策'
    }
  }
  let answer
  try {
    answer = seam(facts)
  } catch {
    answer = 'unknown'
  }
  const state = typeof answer === 'string' ? answer.trim() : ''
  if (state === 'authorized') return { ok: true, facts, seam }
  return {
    ok: false,
    facts,
    problem: state === 'unauthorized'
      ? `政策更新（${previousPolicyId || '旧版'} → ${policyId || '未知'}）没有这一片当前项目授权的依据，`
        + '旧政策和旧证据原样保留，这次不写新政策；先和用户确认这项变化再继续'
      : `这一片这次政策更新（${previousPolicyId || '旧版'} → ${policyId || '未知'}）没法核对当前项目授权；`
        + '旧政策和旧证据原样保留，这次不写新政策；等宿主给出可核对的政策授权边界再继续'
  }
}

/**
 * Re-check a prepared policy update at the actual write boundary.
 * @param policyUpdate - `{ facts, seam, expectedRevision, previousPolicyId }`
 * @param original - the locked module document the write replaces
 */
function assertPolicyUpdateAtWrite(policyUpdate, original) {
  if (!isPlainObject(policyUpdate)) return
  const facts = isPlainObject(policyUpdate.facts) ? policyUpdate.facts : {}
  const originalModule = isPlainObject(original) ? original : null
  const originalRevision = Number.isInteger(originalModule?.revision) ? originalModule.revision : null
  const originalSlice = originalModule !== null && Array.isArray(originalModule.slices)
    ? (originalModule.slices.find((item) => String(item?.id ?? '') === String(facts.sliceId ?? '')) ?? null)
    : null
  const originalPolicyId = String(originalSlice?.deliveryV2?.policy?.policyId ?? '').trim()
  let problem = ''
  if (originalRevision === null || originalRevision !== policyUpdate.expectedRevision) {
    problem = `模块版本在政策更新前变了（预期 ${String(policyUpdate.expectedRevision)}，现在是 ${String(originalRevision)}）`
  } else if (originalPolicyId !== String(policyUpdate.previousPolicyId ?? '')) {
    problem = '这一片当前的交付政策在写回前变了，授权对应的旧版本已经不在了'
  } else if (typeof policyUpdate.seam !== 'function') {
    problem = '没有可核对政策更新的受信授权边界'
  } else {
    let answer
    try {
      answer = policyUpdate.seam(policyUpdate.facts)
    } catch {
      answer = 'unknown'
    }
    const state = typeof answer === 'string' ? answer.trim() : ''
    if (state !== 'authorized') {
      problem = state === 'unauthorized'
        ? '这次政策更新的授权在写回前被拒绝或撤回'
        : '这次政策更新的授权在写回前无法核对'
    }
  }
  if (problem === '') return
  const error = new Error(`${PREFIX}${problem}：没有写入新政策、没有冻结候选；旧政策和旧证据保留`)
  error.code = POLICY_UPDATE_GATE_CODE
  throw error
}

/**
 * The last-moment policy gate shared by the machine check's candidate selection and the read-only
 * check's single write: the locked source must still be the revision the policy was authorized at,
 * and a policy update that needed the trusted seam is asked again right before the write.
 * @param policyUpdate - the prepared update, or null when this action does not change policy
 * @param selection - the update selection `{ original }` handed to the `select` hook
 */
function assertPolicyUpdateWriteOf(policyUpdate, selection = {}) {
  if (!isPlainObject(policyUpdate)) return
  const original = isPlainObject(selection?.original) ? selection.original : null
  const originalRevision = Number.isInteger(original?.revision) ? original.revision : null
  if (Number.isInteger(policyUpdate.expectedRevision)
    && originalRevision !== policyUpdate.expectedRevision) {
    const error = new Error(`${PREFIX}政策写回前模块版本变了（预期 ${String(policyUpdate.expectedRevision)}，`
      + `现在是 ${String(originalRevision)}）：没有写入新政策、没有冻结候选`)
    error.code = POLICY_UPDATE_GATE_CODE
    throw error
  }
  if (policyUpdate.needsSeam === true) assertPolicyUpdateAtWrite(policyUpdate, original)
}

/**
 * The allowance one Slice freezes when it starts the protocol.
 *
 * The policy is the record a later dispatch is accounted against, so the allowance has to be copied
 * into it here: reading the live setting later would let a user who lowered the allowance see the old
 * number, and the policy digest would not change either. A setting the config does not carry falls
 * back to the shipped value.
 * @param config - plugin config
 * @returns `{ fixRounds, dispatches }`
 */
function deliveryBudgetOf(config) {
  const budget = isPlainObject(config?.budget) ? config.budget : {}
  const integer = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback)
  return {
    fixRounds: integer(budget.fixRounds, DEFAULT_BUDGET.fixRounds),
    dispatches: integer(budget.dispatches, DEFAULT_BUDGET.dispatches)
  }
}

/**
 * Whether the frozen V2 dispatch ledger has no allowance left for another attempt of this Slice.
 * Only a complete record with a positive limit can prove exhaustion; anything else stays unknown and
 * is left to the existing dispatch gates.
 * @param slice - one Slice record
 * @returns true when the frozen allowance is used up
 */
function deliveryOverBudgetFactOf(slice) {
  if (!isTeamDelivery(slice)) return false
  const budget = attemptBudgetOf(slice)
  return Number.isSafeInteger(budget?.limit) && budget.limit > 0 && budget.left <= 0
}

/**
 * The protocol and the initial policy one Slice starts with.
 *
 * The policy records the checks the workspace really runs, the project standards the approved scope
 * hits with their real content versions, the user's own authorization words and the risk floor. The
 * same resolver is used again at design confirmation, range extension and check.
 * @param options - `{ module, slice, context, scope, design, quote, source, reviewTier, authorization }`;
 *   `authorization` is an already verified reference (the project trial consent) that replaces the one
 *   this function would build from `quote` / `source`
 * @returns a fresh `slice.deliveryV2` value
 */
async function initialDeliveryOf({
  module, slice, context, scope, design = null, quote, source, reviewTier = undefined, authorization = undefined
}) {
  const policySlice = reviewTier === undefined ? slice : { ...slice, reviewTier }
  // A caller that already holds a verified authorization reference (the project trial consent) hands
  // it in whole; every other caller keeps the reference this function builds from the user's words.
  const reference = authorization !== undefined
    ? authorization
    : {
      quote,
      source,
      at: currentTime(context),
      asOf: String(slice?.id ?? '')
    }
  const resolution = await deliveryPolicyResolutionOf({
    module, slice: policySlice, context, scope, design, existing: null, authorization: reference
  })
  if (!resolution.ok) fail(resolution.problem)
  const delivery = createDelivery({ ...resolution.resolved, ruleBasis: resolution.basis })
  // The trusted formal product path freezes its hard whole-slice strong review in the very write that
  // first enables it. An older delivery and the isolated exercise keep the criterion they were frozen
  // under, and nothing later can drop this one by lowering a risk label or a review tier.
  if (authorization !== undefined) markStrongReviewRequired(delivery, { at: currentTime(context), source: 'slice-start' })
  return delivery
}

/**
 * The environment facts a candidate is frozen in. Only named facts are digested, never the raw
 * environment, so two checks can be compared without storing anything about the machine.
 * @param root - absolute work-tree root of the Slice
 * @returns the digest
 */
function deliveryEnvironmentDigestOf(root) {
  return environmentDigestOf({
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    root: toSlash(root)
  })
}

/**
 * Why one path that is about to enter the baseline has no provable pre-change state, or null when it has.
 *
 * Adding a path to the baseline copies its current bytes there, so a file that already carries somebody
 * else's change would have that change erased from every later candidate. The record therefore has to
 * prove what the file looked like before the Slice started writing: the fingerprint taken with the
 * baseline is such a record, and so is a staged copy the user made themselves (the work-tree bytes have
 * to equal the staged blob). A file that is not on disk cannot swallow anything.
 * @param options - `{ root, path, recorded }`; `recorded` maps a path to the sha256 taken earlier
 * @returns a Chinese sentence, or null when the current bytes are provably pre-change
 */
async function trustedPreChangeProblemOf({ root, path, recorded }) {
  const known = isPlainObject(recorded) && typeof recorded[path] === 'string' ? recorded[path] : ''
  let current = null
  try {
    current = await fileSha256(join(root, path))
  } catch {
    // Not on disk (or unreadable as a file): there is nothing to swallow, and the file system is asked
    // again by the snapshot itself, which fails loudly instead of guessing.
    return null
  }
  if (known !== '') return current === known ? null : '工作区的内容和基线里记下的不一样'
  try {
    const listed = await runGit(['--no-optional-locks', '-C', toSlash(root), 'ls-files', '-s', '--', path])
    const line = String(listed.stdout ?? '').split('\n').map((item) => item.trim()).find((item) => item !== '')
    if (line === undefined) return '没有可信的改前记录，它也不在暂存区里'
    const stagedBlob = line.split(/\s+/)[1] ?? ''
    if (stagedBlob === '') return '读不出暂存区里这个文件的内容'
    const hashed = await runGit(['-C', toSlash(root), 'hash-object', '--', path])
    const workBlob = String(hashed.stdout ?? '').trim()
    if (workBlob === '' || workBlob !== stagedBlob) return '暂存区里的内容和工作区现在的内容不一样'
    return null
  } catch (error) {
    return `没有可信的改前记录（${reasonOf(error)}）`
  }
}

/**
 * HEAD of the user's repository, with "there is no commit yet" kept apart from "it could not be read".
 *
 * The two used to be the same `null`, and a `null` baseline then meant "nothing to compare against", so
 * the first commit a user made after the start slipped past every later check. `rev-parse --verify
 * --quiet HEAD` exits 1 with no output exactly when the branch has no commit; every other failure (not
 * a repository, an unreadable `.git`) exits 128 and must never be read as "there is no commit".
 * @param root - work-tree root of the Slice
 * @returns `{ state, commit }` with `state` one of `commit`, `none`, `unreadable`
 */
async function worktreeHeadOf(root) {
  try {
    const outcome = await runGit(
      ['--no-optional-locks', '-C', toSlash(root), 'rev-parse', '--verify', '--quiet', 'HEAD'],
      { allowExitCodes: [0, 1, 128] }
    )
    const value = String(outcome.stdout ?? '').trim()
    if (outcome.code === 0 && value !== '') return { state: 'commit', commit: value }
    if (outcome.code === 1 && value === '') return { state: 'none', commit: null }
    return { state: 'unreadable', commit: null }
  } catch {
    return { state: 'unreadable', commit: null }
  }
}

/**
 * The protocol value of a Slice that has just published its baseline: the base commit and the real
 * commit of the user's repository at that moment. The pair is what a later revert compares against, so a
 * commit made after the baseline can never be undone by this Slice's patch. `headState` keeps "there was
 * no commit yet" apart from "the commit could not be read": the first is a state a later call can compare
 * with, the second is a gap that stops the revert instead of being skipped.
 * @param delivery - the protocol value written by this start
 * @param options - `{ base, head: { state, commit }, at }`
 * @returns the protocol value with its baseline record, or null
 */
function withDeliveryBaseline(delivery, { base, head, at }) {
  if (delivery === null) return null
  // A baseline is published once: every candidate and every revert is measured from that very boundary, so
  // a later start that finds one already recorded never replaces it.
  if (isPlainObject(delivery.baseline) && String(delivery.baseline.base ?? '') !== '') return delivery
  const state = ['commit', 'none', 'unreadable'].includes(head?.state) ? head.state : 'unreadable'
  return {
    ...delivery,
    baseline: { base, head: state === 'commit' ? String(head.commit ?? '') : null, headState: state, at }
  }
}

/**
 * Files a parsed patch changes, including the trusted old path of every rename.
 *
 * A rename touches both paths: the new path alone would let the first check freeze only the rule its
 * destination matches and drop the rule approved for the path being left. The old path comes from the
 * verified `rename from` metadata, never from a suffix or a guess. When the caller hands over the
 * decoded paths of the same verified patch, they replace the raw header labels, so an escaped file name
 * (`\"` in a Git quoted header) is not mistaken for a path separator.
 * @param patchStats - result of `parsePatchStats`, or null
 * @param renameOldPaths - trusted old paths read from the same decoded patch
 * @param decodedFiles - decoded new-side paths of the same patch, or null to keep `patchStats` labels
 * @returns workspace-relative paths, de-duplicated
 */
function patchFilePaths(patchStats, renameOldPaths = [], decodedFiles = null) {
  const files = Array.isArray(decodedFiles)
    ? decodedFiles
    : (Array.isArray(patchStats?.files) ? patchStats.files.map((file) => file?.path) : [])
  const normalizedOld = (Array.isArray(renameOldPaths) ? renameOldPaths : [])
    .map((path) => String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter((path) => path !== '')
  return [...new Set([
    ...files.map((path) => String(path ?? '')).filter((path) => path !== ''),
    ...normalizedOld
  ])]
}

/**
 * The advisory warning about other modules working in the same files.
 *
 * The roots that are scanned depend on where this module lives: a project-local module scans the
 * `AIOut` folder of its own repository, a module outside its project scans the configured fallback root
 * (or its own parent) and then the project folder as a secondary root. Both old and new modules are
 * therefore seen while they coexist, whichever root the plugin setting names.
 *
 * It only ever informs: a broken neighbouring module, an unreadable directory or a failed scan is
 * collected as `skipped`, and an optional root that does not exist is skipped silently. Nothing here
 * can fail a design confirmation or a check.
 * @param options - `{ moduleDir, workspaceRoot, workspace, paths, context }`
 * @returns {Promise<{ otherModules: object[], skipped: object[], note: string|null }>}
 */
async function crossModuleHint({ moduleDir, workspaceRoot, workspace, paths, context }) {
  const wanted = Array.isArray(paths) ? paths : []
  if (wanted.length === 0) return { otherModules: [], skipped: [], note: null }
  let roots
  try {
    roots = await crossModuleRootsOf({ workspace, moduleDir, config: context?.config })
  } catch {
    // A scan that cannot even describe its roots is the same as no other module: the action goes on.
    return { otherModules: [], skipped: [], note: null }
  }
  const entries = []
  const skipped = []
  for (const scan of roots) {
    if (scan.optional === true) {
      const info = await stat(scan.root).catch(() => null)
      if (info === null || !info.isDirectory()) continue
    }
    try {
      const found = await otherModuleFiles({
        modulesRoot: scan.root,
        selfDir: moduleDir,
        workspaceRoot,
        ignorePlainDirs: scan.ignorePlainDirs === true
      })
      entries.push(...(Array.isArray(found.entries) ? found.entries : []))
      skipped.push(...(Array.isArray(found.skipped) ? found.skipped : []))
    } catch (error) {
      skipped.push({ dir: scan.root, reason: String(error?.message ?? error) })
    }
  }
  let overlaps = []
  try {
    overlaps = findOverlaps(wanted, entries)
  } catch {
    overlaps = []
  }
  // The same neighbouring module can be reached through more than one root (for example a setting that
  // names the project `AIOut` folder itself), so one overlap is reported once.
  const seen = new Set()
  overlaps = overlaps.filter((overlap) => {
    const key = `${overlap.module}\u0000${overlap.sliceId}\u0000${overlap.path}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (overlaps.length === 0) return { otherModules: [], skipped, note: null }
  const groups = new Map()
  for (const overlap of overlaps) {
    const key = `${overlap.module}\u0000${overlap.sliceId}`
    const group = groups.get(key)
    if (group === undefined) {
      groups.set(key, { ...overlap, files: [overlap.path] })
      continue
    }
    group.files.push(overlap.path)
  }
  const parts = [...groups.values()].map((group) => (
    `${group.module} 的 ${group.sliceId}（${statusText(group.status)}）也改过 ${group.files.join('、')}，`
      + (group.status === 'abandoned' ? '那一片已被放弃、改动还留在工作区' : '还没提交')
  ))
  const note = `提醒：${parts.join('；')}；同时改同一个文件，真要提交时注意一起处理，要不要继续由用户决定。`
  return { otherModules: overlaps, skipped, note }
}

/**
 * One short sentence about the module directories the scan could not read, or null when it read all
 * of them. Without it a caller cannot tell "looked at every neighbour, nothing overlaps" from "one
 * neighbour was unreadable, so nothing was compared".
 * @param skipped - the `skipped` list of `otherModuleFiles`
 * @returns a Chinese sentence, or null
 */
function skippedModulesLine(skipped) {
  const list = Array.isArray(skipped) ? skipped : []
  if (list.length === 0) return null
  const named = list.slice(0, 3).map((item) => String(item?.dir ?? '')).filter((dir) => dir !== '')
  const rest = list.length - named.length
  return `提醒：${list.length} 个模块目录没查成（${named.join('、')}${rest > 0 ? ' 等' : ''}），`
    + '这些目录里的同事改动看不到；不影响这次动作。'
}

/**
 * Attach the cross-module answer to one action result.
 *
 * The old shape - no extra fields at all - is kept only when the scan found no overlap **and** read
 * every module directory: that is the one case where nothing needs saying. A directory that could not
 * be read is reported even when no overlap was found, because "nothing overlaps" and "I could not
 * look" are different answers.
 * @param result - what the action is about to return
 * @param cross - result of `crossModuleHint`
 * @returns the result unchanged, or with the warning and the skipped list added
 */
function withCrossModule(result, cross) {
  const note = typeof cross?.note === 'string' ? cross.note : ''
  const skipped = Array.isArray(cross?.skipped) ? cross.skipped : []
  if (note === '' && skipped.length === 0) return result
  const lines = []
  if (note !== '') lines.push(note)
  const note2 = skippedModulesLine(skipped)
  if (note2 !== null) lines.push(note2)
  const out = { ...result }
  if (Array.isArray(cross?.otherModules) && cross.otherModules.length > 0) out.otherModules = cross.otherModules
  if (skipped.length > 0) out.otherModulesSkipped = skipped
  out.text = `${String(result?.text ?? '')}\n${lines.join('\n')}`
  return out
}

/**
 * Throw a user-facing error; every message starts with the tool name exactly once. A message a lower
 * layer already prefixed keeps the one prefix it has instead of showing the tool name twice.
 */
function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

/**
 * Refuse one root/user-reserved action (or a user-confirmation input) for a designated executor Lead.
 * The tool entry and the trusted host admission already refuse these; this is the action-side fallback
 * for a handler called directly or an entrance that missed one action. Ordinary callers are untouched.
 * @param context - action context
 * @param action - action name being called
 * @param params - request parameters
 */
function assertNativeExecutorAllowed(context, action, params) {
  const problem = nativeExecutorActionProblemOf(context, action, params)
  if (problem !== null) fail(problem)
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

function reasonOf(error) {
  return String(error && error.message || error)
}

function requireText(params, key, label = key) {
  const value = params?.[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`参数 ${label} 不能为空`)
  return value
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolutePath(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 D:/repo/AIOut/模块名')
  return moduleDir
}

/** The calling agent; every action that touches the task board needs it. */
function requireAgent(context) {
  const agent = context?.exec?.agent
  if (agent === undefined || agent === null) {
    fail('这个动作需要知道调用者（exec.agent），请从 Lead 会话里调用')
  }
  return agent
}

/** One slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : []).find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`大纲里没有 ${sliceId}`)
  return slice
}

/** The workspace entry of one slice. */
function workspaceOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = workspaces[slice?.workspace]
  if (!isPlainObject(workspace) || typeof workspace.root !== 'string' || workspace.root === '') {
    fail(`${String(slice?.id)} 的工作区 ${String(slice?.workspace)} 不存在`)
  }
  return workspace
}

/**
 * Why this delivery-protocol call may not proceed in a module that is not pure Git, or null when it may.
 *
 * A module with a P4 area is checked area by area; a Git Slice in a mixed module is refused just as a
 * P4 Slice is when any area lacks its strict qualification ("P4 资格不足不按纯 Git 放行"). Outside the
 * isolated delivery exercise and for pure-Git modules the gate answers `required: false` and this helper
 * returns null before any probe, so the old Git path is not touched.
 * @param options - `{ module, slice, sliceId, context, moduleDir, phase }`
 * @returns a Chinese refusal sentence, or null
 */
async function mixedWorkspaceRefusalOf({ module, slice, sliceId, context, moduleDir, phase }) {
  // A Slice that already runs the delivery protocol is judged even when this instance has no pilot
  // switch: a persisted V2 record in a mixed module may never fall back to the old single-root path.
  if (!strictP4On(context, slice) && !isTeamDelivery(slice)) return null
  let gate = null
  try {
    gate = await mixedWorkspaceGateOf({ module, slice, context, moduleDir, phase })
  } catch (error) {
    return `${sliceId} 不能继续（${phase}）：含 P4 的项目逐区资格核验失败（${reasonOf(error).replace(PREFIX, '')}）；`
      + '不能按纯 Git 放行'
  }
  if (gate === null || gate.required !== true || gate.ok === true) return null
  const reasons = Array.isArray(gate.problems) && gate.problems.length > 0
    ? gate.problems.join('；')
    : '逐区资格没有通过'
  return `${sliceId} 不能继续（${phase}）：${reasons}`
}

function statusText(status) {
  return SLICE_STATUS_TEXT[status] ?? String(status ?? '未知状态')
}

/** A module that ended does not keep being developed; the tool guards this, and the advancing actions
 * re-check it under their own read so a close that lands mid-call cannot slip past. */
function assertModuleOpen(module) {
  if (typeof module?.closedAt === 'string' && module.closedAt !== '') {
    fail(`这个模块已经结束（${module.closedAt}）；要继续开发请用 replan 重新规划`)
  }
}

/** Which plan of this module the delivery belongs to; modules never restarted are generation 1. */
function planGenerationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** Text of a stopped dispatch: the notes first, then every problem. */
function dispatchText(action, dispatch) {
  const notes = Array.isArray(dispatch?.notes) ? dispatch.notes : []
  const problems = Array.isArray(dispatch?.problems) ? dispatch.problems : []
  return [...notes, `${action} 停下来了，需要你先处理：`, ...problems.map((item) => `- ${item}`)].join('\n')
}

/**
 * Stop a Slice because the dispatch budget of the current part is used up.
 * @param action - action name shown in the text
 * @param options - `{ moduleDir, module, sliceId, slice, config, context }`
 * @returns the `needsUser` action result
 */
async function budgetStop(action, {
  moduleDir, module, sliceId, slice, config, context, deliveryGate = null
}) {
  const detail = `${sliceId} 这一段的派发次数用完了（${budgetText(slice, config)}）；要和用户商量后再继续。`
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    stopSlice(draft, sliceId, 'budget', detail, at)
    return null
  }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
  })
  return {
    ok: false,
    needsUser: true,
    reason: detail,
    handoff: null,
    text: withDocWarning(`${action} 停下来了：${detail}`, updated.docWarning)
  }
}

function sliceDirOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId)
}

function tasksDirOf(moduleDir, sliceId) {
  return join(sliceDirOf(moduleDir, sliceId), 'tasks')
}

function resultsDirOf(moduleDir, sliceId) {
  return join(sliceDirOf(moduleDir, sliceId), 'results')
}

function designMdPathOf(moduleDir, sliceId) {
  return join(sliceDirOf(moduleDir, sliceId), 'design.md')
}

function designJsonPathOf(moduleDir, sliceId) {
  return join(sliceDirOf(moduleDir, sliceId), 'design.json')
}

export function designTaskBookPathOf(moduleDir, sliceId) {
  return join(tasksDirOf(moduleDir, sliceId), `${sliceId}-design.md`)
}

export function implTaskBookPathOf(moduleDir, sliceId) {
  return join(tasksDirOf(moduleDir, sliceId), `${sliceId}-impl.md`)
}

/** Task book path of one review round. */
export function reviewTaskBookPathOf(moduleDir, sliceId, partId, round) {
  return join(tasksDirOf(moduleDir, sliceId), `${partId}-R${round}-review.md`)
}

/** Task book path of one fix round. */
export function fixTaskBookPathOf(moduleDir, sliceId, partId, round) {
  return join(tasksDirOf(moduleDir, sliceId), `${partId}-R${round}-fix.md`)
}

/** Review package path of one review round. */
export function reviewPackagePathOf(moduleDir, sliceId, partId, round) {
  return join(sliceDirOf(moduleDir, sliceId), `${partId}-R${round}-package.md`)
}

/** Reviewer result file path of one review round. */
export function reviewResultPathOf(moduleDir, sliceId, partId, round) {
  return join(resultsDirOf(moduleDir, sliceId), `${partId}-R${round}-review.json`)
}

/** Fix list file path of one fix round. */
export function fixIssuesPathOf(moduleDir, sliceId, partId, round) {
  return join(sliceDirOf(moduleDir, sliceId), `${partId}-R${round}-issues.json`)
}

/** Tasker delivery file path of one fix round. */
export function fixResultPathOf(moduleDir, sliceId, partId, round) {
  return join(resultsDirOf(moduleDir, sliceId), `${partId}-fix-R${round}.json`)
}

/** Round number of the newest review record of a Slice, or 1. Invalidated records do not count. */
export function latestReviewRound(slice) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    if (isLiveReview(reviews[index]) && Number.isInteger(reviews[index]?.round)) return reviews[index].round
  }
  return 1
}

/**
 * Whether a review record still counts. A record is invalidated when the checked code changed after
 * that round: its conclusion describes code that is already gone, so nothing may take it as the
 * current review. The record itself stays in the module document, so its round number is not reused.
 * @param review - one entry of `slice.reviews`
 * @returns false for a record that a later check invalidated
 */
export function isLiveReview(review) {
  return review?.invalidated !== true
}

/**
 * The status a check really started from. A Slice found in `checking` has no running job in this
 * process, so its `pendingCheck` remembers the status it came from; everything else is the status of
 * the moment. Every branch of the check reads this instead of the raw status, or a run that broke off
 * would be handled as if it had started in `checking`.
 * @param slice - the Slice record read on entry
 * @param pending - its `pendingCheck`, if any
 * @returns the status the check started from
 */
function entryStatusOf(slice, pending) {
  if (slice?.status !== 'checking') return slice?.status ?? INTERRUPTED_FALLBACK_STATUS
  const remembered = isPlainObject(pending) ? pending.fromStatus : null
  return typeof remembered === 'string' && remembered !== '' ? remembered : INTERRUPTED_FALLBACK_STATUS
}

/**
 * The status a failed check sends the Slice back to. A fix round stays a fix round; every other
 * status goes back to `implementing`, because reworked code has not been checked again. A Slice that is
 * already stopped resumes the status its stop remembers, so the reason of that stop keeps working.
 * @param entryStatus - the status from `entryStatusOf`
 * @param slice - the Slice record, for the stop it may carry
 * @returns `fixing` or `implementing`
 */
function checkFromStatusOf(entryStatus, slice) {
  if (entryStatus === 'fixing') return 'fixing'
  if (entryStatus === 'blocked') return restoreStatusOf(slice?.blockedReason?.fromStatus)
  return 'implementing'
}

/**
 * Read the issue ids of one fix round; the Tasker has to answer every one of them at the next check.
 * @param moduleDir - absolute module directory
 * @param sliceId - Slice id
 * @param partId - part id
 * @param round - review round the fix list belongs to
 * @returns the issue ids
 */
export async function fixIssueIds(moduleDir, sliceId, partId, round) {
  const filePath = fixIssuesPathOf(moduleDir, sliceId, partId, round)
  const value = await readJsonFile(filePath, '修复清单')
  return (Array.isArray(value?.issues) ? value.issues : [])
    .map((issue) => issue?.id)
    .filter((id) => typeof id === 'string' && id !== '')
}

export function defaultResultPathOf(moduleDir, sliceId) {
  return join(resultsDirOf(moduleDir, sliceId), `${sliceId}-impl.json`)
}

/** Read a JSON file or fail with a readable message. */
async function readJsonFile(filePath, label) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    fail(`读不到${label} ${filePath}（${error?.code ?? '未知错误'}）`)
  }
  try {
    return JSON.parse(text)
  } catch {
    fail(`${label}不是合法 JSON：${filePath}`)
  }
}

/** Read a non-empty text file or fail with a readable message. */
async function readTextFile(filePath, label) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    fail(`读不到${label} ${filePath}（${error?.code ?? '未知错误'}）`)
  }
  if (text.trim() === '') fail(`${label} 是空的：${filePath}`)
  return text
}

/** A string field that must carry text. */
function requireNonEmptyText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} 不能为空`)
  return value
}

/** An array of strings (an empty array is allowed). */
function requireStringArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} 必须是字符串数组`)
  for (const item of value) {
    if (typeof item !== 'string') fail(`${label} 里每一项都必须是字符串`)
  }
  return value
}

/** Validate one workspace-relative scope list. */
function requireScopeArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) fail(`${label} 不能为空`)
  for (const item of value) {
    if (!isSafeRelative(item)) fail(`${label} 里有不安全的工作区相对路径：${String(item)}`)
  }
  return [...value]
}

/**
 * Validate the optional structured `deliveryGuidance` supplement of a design record.
 *
 * This is the reachable formal record path for the complex and critical guidance fields (algorithm,
 * failure branches, order, ownership, measurement, ...): the Designer writes structured fields in
 * design.json, the same design validation used for standard and compact records accepts and
 * normalizes them, and the task book reads them back as recorded facts. The object is deliberately
 * narrow - unknown keys, empty values and non-strings are refused - so free prose can never sneak in
 * as a structured field, and these fields are never read as impact evidence (impact still comes only
 * from the verified real diff).
 * @param value - the raw `deliveryGuidance` value
 * @param label - what to call the field in error messages
 * @returns the normalized object, or null when the design did not write one
 */
function normalizeDesignDeliveryGuidance(value, label) {
  if (value === undefined) return null
  if (!isPlainObject(value)) fail(`${label} 必须是对象`)
  const keys = Object.keys(value)
  if (keys.length === 0) fail(`${label} 不能是空对象；不写就省略`)
  const allowed = new Set(DELIVERY_GUIDANCE_DESIGN_FIELDS)
  for (const key of keys) {
    if (!allowed.has(key)) {
      fail(`${label} 里有不认识的字段 ${key}；只接受 ${DELIVERY_GUIDANCE_DESIGN_FIELDS.join('、')}`)
    }
  }
  const normalized = {}
  for (const key of DELIVERY_GUIDANCE_DESIGN_FIELDS) {
    if (!Object.hasOwn(value, key)) continue
    normalized[key] = requireNonEmptyText(value[key], `${label}.${key}`).trim()
  }
  return normalized
}

/**
 * The part texts of a design that really count: empty entries are dropped before the parts are numbered,
 * so a blank line never shifts the number a requirement has to carry.
 * @param design - the design document
 * @returns the texts of the parts, in order
 */
function designPartTextsOf(design) {
  return (Array.isArray(design?.split?.parts) ? design.split.parts : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
}

/** The part list a design will be implemented as, with the concrete first part it already names. */
function implementationPartsOf(sliceId, design) {
  const partTexts = designPartTextsOf(design)
  return partTexts.length > 0
    ? partTexts.map((item, index) => ({
      id: `${sliceId}-${String.fromCharCode(97 + index)}`, text: item, doneCommit: null
    }))
    : [{ id: sliceId, text: '', doneCommit: null }]
}

/**
 * Validate the Designer's `design.json`.
 * @param value - parsed JSON
 * @param label - what to call the file in error messages
 * @param options - `{ deliveryV2 }`: only a real V2 delivery Slice validates the structured guidance
 *   field (and refuses `null`); the legacy two-generation designs keep accepting that extra field
 * @returns the normalized design document
 */
function validateDesign(value, label, { deliveryV2 = false } = {}) {
  if (!isPlainObject(value)) fail(`${label} 的内容必须是一个对象`)
  requireNonEmptyText(value.focus, `${label} 的 focus`)
  requireNonEmptyText(value.focusReason, `${label} 的 focusReason`)
  if (!RISK_LEVELS.includes(value.risk)) fail(`${label} 的 risk 必须是 low、medium 或 high`)
  if (!isPlainObject(value.split) || typeof value.split.needed !== 'boolean') {
    fail(`${label} 的 split.needed 必须是 true 或 false`)
  }
  const parts = value.split.parts === undefined ? [] : requireStringArray(value.split.parts, `${label} 的 split.parts`)
  const scope = requireScopeArray(value.scope, `${label} 的 scope`)
  if (!Array.isArray(value.risks) || value.risks.length === 0) fail(`${label} 的 risks 必须是非空数组`)
  requireStringArray(value.risks, `${label} 的 risks`)
  if (!isPlainObject(value.verification)) fail(`${label} 的 verification 必须是对象`)
  requireStringArray(value.verification.commands, `${label} 的 verification.commands`)
  requireStringArray(value.verification.manual, `${label} 的 verification.manual`)
  if (!Array.isArray(value.questions)) fail(`${label} 的 questions 必须是数组`)
  value.questions.forEach((question, index) => {
    if (!isPlainObject(question)) fail(`${label} 的 questions[${index}] 必须是对象`)
    requireNonEmptyText(question.text, `${label} 的 questions[${index}].text`)
    if (question.suggestion !== undefined) requireNonEmptyText(question.suggestion, `${label} 的 questions[${index}].suggestion`)
  })
  let reviewTier = null
  if (value.reviewTier !== undefined && value.reviewTier !== null) {
    if (!REVIEW_TIERS.includes(value.reviewTier)) fail(`${label} 的 reviewTier 必须是 high、standard 或 light`)
    reviewTier = value.reviewTier
  }
  // A design that still has to be split is handed back to the Designer, so the part numbers are not judged
  // yet: asking for them here would replace the split question with a field complaint.
  const numbered = normalizeRequirements(value.requirements, `${label} 的 requirements`, {
    partCount: value.split.needed === true ? null : designPartTextsOf(value).length
  })
  if (numbered.problems.length > 0) fail(numbered.problems.join('；'))
  const design = {
    ...value,
    split: { needed: value.split.needed, parts },
    scope,
    risks: [...value.risks],
    questions: [...value.questions],
    reviewTier
  }
  if (deliveryV2 === true) {
    const deliveryGuidance = normalizeDesignDeliveryGuidance(value.deliveryGuidance, `${label} 的 deliveryGuidance`)
    if (deliveryGuidance === null) delete design.deliveryGuidance
    else design.deliveryGuidance = deliveryGuidance
  }
  // The feature stays closed unless the design opened it: no empty list, no null, no new field.
  if (numbered.requirements === null) delete design.requirements
  else design.requirements = numbered.requirements
  return design
}

/** Validate the optional `decisions` parameter of `design-confirm`. */
function validateDecisionInput(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(`参数 ${label} 必须是数组`)
  return value.map((item, index) => {
    if (!isPlainObject(item)) fail(`参数 ${label}[${index}] 必须是对象`)
    return {
      text: requireNonEmptyText(item.text, `参数 ${label}[${index}].text`),
      reason: requireNonEmptyText(item.reason, `参数 ${label}[${index}].reason`)
    }
  })
}

/** One scope request of a delivery file, accepted as `{ paths, reason }` or a bare sentence. */
function normalizeScopeRequest(item, index, label) {
  if (typeof item === 'string') {
    return { paths: [], reason: requireNonEmptyText(item, `${label} 的 scopeRequests[${index}]`) }
  }
  if (!isPlainObject(item)) fail(`${label} 的 scopeRequests[${index}] 必须是对象或一句话`)
  const paths = item.paths === undefined ? [] : requireStringArray(item.paths, `${label} 的 scopeRequests[${index}].paths`)
  return { paths, reason: requireNonEmptyText(item.reason, `${label} 的 scopeRequests[${index}].reason`) }
}

/** Validate the Tasker delivery file. */
function validateResult(value, label) {
  if (!isPlainObject(value)) fail(`${label} 的内容必须是一个对象`)
  if (!Array.isArray(value.filesTouched)) fail(`${label} 的 filesTouched 必须是字符串数组`)
  for (const item of value.filesTouched) {
    if (typeof item !== 'string') fail(`${label} 的 filesTouched 里每一项都必须是字符串`)
    if (!isSafeRelative(item)) fail(`${label} 的 filesTouched 里有不安全的工作区相对路径：${item}`)
  }
  if (!isPlainObject(value.report)) fail(`${label} 的 report 必须是对象`)
  for (const key of ['done', 'issues', 'next']) {
    if (typeof value.report[key] !== 'string') fail(`${label} 的 report.${key} 必须是字符串`)
  }
  const scopeRequests = value.scopeRequests === undefined ? [] : value.scopeRequests
  if (!Array.isArray(scopeRequests)) fail(`${label} 的 scopeRequests 必须是数组`)
  const questions = value.contractQuestions === undefined ? [] : value.contractQuestions
  if (!Array.isArray(questions)) fail(`${label} 的 contractQuestions 必须是数组`)
  for (const item of questions) {
    if (typeof item !== 'string' || item.trim() === '') fail(`${label} 的 contractQuestions 里每一项都必须是非空字符串`)
  }
  const replies = value.replies === undefined ? [] : value.replies
  if (!Array.isArray(replies)) fail(`${label} 的 replies 必须是数组`)
  const normalizedReplies = replies.map((item, index) => {
    const where = `${label} 的 replies[${index}]`
    if (!isPlainObject(item)) fail(`${where} 必须是对象`)
    const id = requireNonEmptyText(item.id, `${where}.id`)
    if (item.result !== 'fixed' && item.result !== 'refuted') fail(`${where}.result 必须是 fixed 或 refuted`)
    if (item.result === 'refuted' && (typeof item.evidence !== 'string' || item.evidence.trim() === '')) {
      fail(`${where} 说这条不成立，必须给 evidence`)
    }
    return {
      id,
      result: item.result,
      how: typeof item.how === 'string' ? item.how : '',
      evidence: typeof item.evidence === 'string' ? item.evidence : '',
      at: typeof item.at === 'string' ? item.at : null
    }
  })
  const includeExceptions = value.includeExceptions === undefined ? [] : value.includeExceptions
  if (!Array.isArray(includeExceptions)) fail(`${label} 的 includeExceptions 必须是数组`)
  const normalizedInclude = includeExceptions.map((item, index) => {
    const where = `${label} 的 includeExceptions[${index}]`
    if (!isPlainObject(item)) fail(`${where} 必须是对象`)
    const file = requireNonEmptyText(item.file, `${where}.file`)
    if (!isSafeRelative(file)) fail(`${where}.file 不是安全的工作区相对路径：${file}`)
    const reason = requireNonEmptyText(item.reason, `${where}.reason`)
    return { file, reason }
  })
  const assetRequests = value.assetRequests === undefined ? [] : value.assetRequests
  if (!Array.isArray(assetRequests)) fail(`${label} 的 assetRequests 必须是数组`)
  const normalizedAssets = assetRequests.map((item, index) => {
    const where = `${label} 的 assetRequests[${index}]`
    if (!isPlainObject(item)) fail(`${where} 必须是对象`)
    const paths = requireStringArray(item.paths, `${where}.paths`)
    for (const path of paths) {
      if (!isSafeRelative(path)) fail(`${where}.paths 里有不安全的工作区相对路径：${path}`)
    }
    const reason = requireNonEmptyText(item.reason, `${where}.reason`)
    return { paths, reason }
  })
  return {
    includeExceptions: normalizedInclude,
    assetRequests: normalizedAssets,
    filesTouched: [...value.filesTouched],
    report: { done: value.report.done, issues: value.report.issues, next: value.report.next },
    scopeRequests: scopeRequests.map((item, index) => normalizeScopeRequest(item, index, label)),
    contractQuestions: [...questions],
    selfCheck: typeof value.selfCheck === 'string' ? value.selfCheck : '',
    replies: normalizedReplies
  }
}

/** Absolute path of a delivery file that must live under `results/`. */
function requireResultPath(params, moduleDir, sliceId) {
  const raw = requireText(params, 'resultPath')
  if (!isAbsolutePath(raw)) fail('参数 resultPath 必须是绝对路径')
  const file = resolveAbsolute(raw)
  const resultsDir = resultsDirOf(moduleDir, sliceId)
  if (!isInside(file, resultsDir)) fail(`参数 resultPath 必须放在 ${resultsDir} 里`)
  if (!/\.json$/i.test(file)) fail('参数 resultPath 必须是 .json 文件')
  return file
}

/**
 * The fresh path a risk-raised reissue writes its task book to, never overwriting the old book.
 * `identity` is the unique run identity of the issuing call (the check's runId or a fresh re-sign id),
 * so two concurrent failed checks sharing an ordinal `n` cannot write the same file.
 */
function reissueTaskBookPathOf({ moduleDir, sliceId, stage, partId, round, n, identity = '' }) {
  const partSegment = String(partId ?? '') === sliceId ? '' : `${String(partId ?? '')}-`
  const id = String(identity ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36)
  const idSegment = id === '' ? '' : `-${id}`
  return join(tasksDirOf(moduleDir, sliceId), stage === 'fix'
    ? `${sliceId}-R${round ?? 1}-${partSegment}fix-risk-${n}${idSegment}.md`
    : `${sliceId}-${partSegment}impl-risk-${n}${idSegment}.md`)
}

/** The task book the Tasker is answering right now: the fix book in a fix round, the impl book else. */
function currentTaskBookPathOf(moduleDir, slice) {
  const sliceId = String(slice?.id ?? '')
  const fixing = slice?.status === 'fixing' || slice?.pendingCheck?.fromStatus === 'fixing'
  const reissue = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  const policyId = isPlainObject(slice?.deliveryV2?.policy) ? String(slice.deliveryV2.policy.policyId ?? '') : ''
  const reissuedFor = (stage, round) => reissue !== null
    && String(reissue.policyId ?? '') === policyId && policyId !== ''
    && String(reissue.stage ?? '') === stage && String(reissue.part ?? '') === usageKey(slice)
    && (reissue.round ?? null) === round
    && typeof reissue.taskBookPath === 'string' && reissue.taskBookPath !== ''
  if (fixing) {
    const round = latestReviewRound(slice)
    if (reissuedFor('fix', round)) return reissue.taskBookPath
    return fixTaskBookPathOf(moduleDir, sliceId, usageKey(slice), latestReviewRound(slice))
  }
  const recovery = isPlainObject(slice?.reviewRecovery) ? slice.reviewRecovery : null
  const recoveryBook = recovery?.recoveryTaskBookPath
  if (recovery?.mode === SAME_PART_RECHECK_MODE) {
    if (typeof recoveryBook !== 'string' || recoveryBook.trim() === '') {
      fail(`${sliceId} 的原段补办恢复记录缺少受控任务书路径，记录已经损坏；先核对 module.json`)
    }
    if (String(recovery.part ?? '') !== usageKey(slice)) {
      fail(`${sliceId} 的原段补办恢复记录写的是第 ${String(recovery.part ?? '（没写）')} 段，`
        + `当前是第 ${usageKey(slice)} 段：记录对不上，不能拿别段的任务书继续`)
    }
    return recoveryBook
  }
  if (typeof recoveryBook === 'string' && recoveryBook !== '') return recoveryBook
  if (reissuedFor('implementation', null)) return reissue.taskBookPath
  return implTaskBookPathOf(moduleDir, sliceId)
}

/**
 * Whether the stored policy's effective decisions no longer match the live effective decisions of this
 * Slice, i.e. a contract decision landed after the candidate/check were frozen.
 *
 * A new-shape policy freezes the exact decision sources it was resolved from. When that list moves on,
 * the old candidate and old check are not applicable, and a real check has to run again under the new
 * decisions; the already received Tasker original is the code that check re-measures. It asks the one
 * shared projection (`policyEffectiveDecisionProblemOf`) instead of comparing the two lists itself.
 * @param options - `{ module, slice }`
 * @returns true when the effective decisions differ from the frozen policy sources
 */
function contractDecisionDriftOf({ module, slice }) {
  return policyEffectiveDecisionProblemOf({ module, slice }) !== ''
}

/** The latest received built-in Tasker attempt of one part, or null when none was received yet. */
function latestReceivedTaskerAttemptOf(slice, partId) {
  const part = String(partId ?? '').trim()
  const list = (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
    .filter((attempt) => isPlainObject(attempt)
      && String(attempt.role ?? '') === 'tasker'
      && String(attempt.channel ?? '') !== 'external'
      && String(attempt.status ?? '') === 'received'
      && (part === '' || String(attempt.part ?? '') === part))
  return list.length > 0 ? list[list.length - 1] : null
}

/**
 * The part a Tasker delivery answers.
 *
 * A delivery file names no part of its own, so the identity is taken from the module: bytes that were
 * already checked belong to the part that check wrote down, whatever the Slice moved on to since. That
 * is what keeps an old delivery file from settling a dispatch of a later part - the same bytes still
 * name the older part, so the watch of the running part is not the one they match. Only a delivery the
 * module has never seen falls back to the dispatch that is open right now, and then to the part the
 * Slice is working on.
 * @param slice - one Slice record of the module document, as it was when the check started
 * @param delivery - `{ resultPath, resultSha256 }` of the file this check is about
 * @returns the part id of that delivery
 */
function deliveryPartOf(slice, { resultPath, resultSha256 }) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  if (typeof resultSha256 === 'string' && resultSha256 !== '') {
    for (const check of checks) {
      if (check?.resultPath !== resultPath || check?.resultSha256 !== resultSha256) continue
      if (typeof check?.part === 'string' && check.part !== '') return check.part
    }
  }
  const watch = dispatchWatchOf(slice)
  if (watch !== null && watch.role === 'tasker' && watch.part !== null) return watch.part
  return usageKey(slice)
}

/**
 * The executor a check of a new-protocol Slice may accept a delivery from, or null when this check has
 * no binding to judge (old protocol, manual implementation, an explicitly authorized recovery delivery).
 *
 * The binding is what tells the delivery of the running dispatch apart from the late answer of the
 * previous person: a new part, a new fix round or a newly dispatched Fixer gets its own
 * `activeExecutor`, so a delivery of an earlier part/round cannot settle the current one. Old Slices
 * never carry the record and keep the old behaviour unchanged.
 * @param slice - one Slice record of the module document, as read before the check
 * @param options - `{ wasFixing, fixingRound, deliveryPart }`
 * @returns `{ name, part, round, expectedPart, expectedRound, wasFixing }`, or null
 */
function executorBindingOf(slice, { wasFixing, fixingRound, deliveryPart }) {
  if (!isConvergent(slice)) return null
  if (slice?.manualImplementation === true) return null
  const active = isPlainObject(slice?.activeExecutor) ? slice.activeExecutor : null
  return {
    name: active === null ? '' : String(active.name ?? ''),
    part: active?.part ?? null,
    round: Number.isInteger(active?.round) ? active.round : null,
    expectedPart: wasFixing ? usageKey(slice) : deliveryPart,
    expectedRound: wasFixing ? fixingRound : null,
    wasFixing
  }
}

/**
 * Refuse a delivery that the bound executor did not produce: a formal fix round is answered by its own
 * Fixer (same part, same round), so the late delivery of an earlier fixer of the same issue numbers can
 * never be taken as this round's answer. The round comparison stays tolerant while an older recovery or
 * integration has not written the round yet; the part comparison is only meaningful for a fix round,
 * where the running part is known independently of the delivery.
 * @param binding - `executorBindingOf()` result or null
 * @param options - `{ sliceId }` for the message
 */
function assertExecutorDeliveryBinding(binding, { sliceId }) {
  if (binding === null) return
  if (binding.name === '') {
    fail(`${sliceId} 是新流程的 Slice，但没有记录当前执行者（activeExecutor），这份交付分不清是谁交的；`
      + '先按当前状态重新派发/登记，再调用 check')
  }
  if (binding.wasFixing && String(binding.part ?? '') !== String(binding.expectedPart ?? '')) {
    fail(`${sliceId} 现在的正式修复是 ${binding.expectedPart} 这一段的；当前执行者绑定的是 `
      + `${String(binding.part ?? '（没有记录）')}，这份交付不是本段 Fixer 交的，不能收。`
      + '切换到其他段必须重新派发本段的 Fixer，旧段执行者的晚交不会被接受')
  }
  if (binding.wasFixing && binding.round !== null && binding.round !== binding.expectedRound) {
    fail(`${sliceId} 现在要收的是 ${binding.expectedPart} 第 ${String(binding.expectedRound)} 轮修复的交付；`
      + `当前执行者绑定的是第 ${binding.round} 轮，旧轮的晚交不能答这一轮，请让本轮 Fixer 交`)
  }
}

/**
 * The issue ids of this exact fix round that may fail this check on a structured observation.
 *
 * Machine acceptance is only for low-risk, explicitly local changes: an item must be carried by the
 * current part's own fix round, seeded by the check the review judged with the same commit/patch bytes,
 * still bear the same confirmed design, contract version and authorization boundary (scope and review
 * tier), be marked low risk and carry no counter-evidence (a dispute or a closed/refuted issue). A frozen
 * record that cannot prove all of this is not returned at all: an acceptance change can never make the
 * check fail or burn a retry, and every case stays pending for the targeted review instead. There is no
 * compatibility path for an older frozen shape; a record without the snapshots proves nothing.
 * @param options - `{ slice, module, frozen, wasFixing, fixingRound, requirementsFingerprint }`
 * @returns the eligible issue ids (`[]` when none may close), or null when this check must not assess
 *   the frozen record at all (not a fix check, or no frozen record)
 */
function eligibleMachineCasesOf({
  slice, module, frozen, wasFixing, fixingRound, requirementsFingerprint
}) {
  if (wasFixing !== true || !isPlainObject(frozen)) return null
  const partId = usageKey(slice)
  // Any fact of the frozen record that cannot be proven unchanged means the acceptance basis or the
  // authorization boundary moved after the freeze. Then no case may drive a send-back: every issue stays
  // pending for the targeted review, so an acceptance change never costs a retry.
  const sameText = (left, right) => {
    const a = left === null || left === undefined || left === '' ? null : String(left)
    const b = right === null || right === undefined || right === '' ? null : String(right)
    return a === b
  }
  if (String(frozen.part ?? '') !== partId) return []
  if (!Number.isInteger(frozen.check) || frozen.check < 1) return []
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const sourceCheck = checks.find((check) => check?.n === frozen.check)
  if (!isPlainObject(sourceCheck) || String(sourceCheck.part ?? '') !== partId) return []
  // The frozen record names the exact check it was seeded from, including its commit and patch bytes.
  if (String(frozen.commit ?? '') === '' || !sameText(frozen.commit, sourceCheck.commit)) return []
  if (String(frozen.patchSha256 ?? '') === '' || !sameText(frozen.patchSha256, sourceCheck.patchSha256)) return []
  // The confirmed design is the acceptance basis: a changed design JSON invalidates every frozen case.
  const sourceBasis = typeof sourceCheck.designJsonSha256 === 'string' ? sourceCheck.designJsonSha256 : ''
  if (!sameText(sourceBasis, requirementsFingerprint)) return []
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const review = reviews
    .filter((item) => item?.part === partId && item?.round === fixingRound && item?.ingestedAt != null)
    .at(-1)
  if (!isPlainObject(review) || review.check !== frozen.check) return []
  // The contract version and the authorization boundary are frozen with the record; a record without
  // them (or with different ones) can never close a case by machine.
  if (!Object.hasOwn(frozen, 'contractAsOf')) return []
  if (!sameText(frozen.contractAsOf, module?.contract?.asOf)) return []
  const authorization = isPlainObject(frozen.authorization) ? frozen.authorization : null
  if (authorization === null || !Array.isArray(authorization.scope)
    || !Object.hasOwn(authorization, 'reviewTier')) return []
  const currentScope = (Array.isArray(slice.scope) ? slice.scope : []).slice().sort()
  const frozenScope = authorization.scope.filter((item) => typeof item === 'string' && item !== '').slice().sort()
  if (JSON.stringify(currentScope) !== JSON.stringify(frozenScope)) return []
  if (!sameText(authorization.reviewTier, slice.reviewTier ?? null)) return []
  const issues = new Map((Array.isArray(slice.issues) ? slice.issues : [])
    .map((issue) => [String(issue?.id ?? ''), issue]))
  const eligible = []
  for (const item of Array.isArray(frozen.cases) ? frozen.cases : []) {
    const id = String(item?.id ?? '')
    if (id === '' || eligible.includes(id)) continue
    const issue = issues.get(id)
    if (!isPlainObject(issue)) continue
    const repair = latestRepairOf(issue)
    if (repair === null || repair.risk !== 'low') continue
    if (Number.isInteger(issue.disputes) && issue.disputes > 0) continue
    if (issue.status === 'closed' || issue.status === 'refuted') continue
    eligible.push(id)
  }
  return eligible
}

/** The active manual-check recovery this delivery is explicitly authorized to answer, or null. */
function manualRecoveryOf(slice, params, receipt) {
  const recovery = isPlainObject(slice?.reviewRecovery) ? slice.reviewRecovery : null
  if (recovery === null || receipt !== null || recovery.mode !== 'manual-check' || recovery.readyToContinue === true) return null
  if (slice?.status !== 'implementing' || recovery.part !== usageKey(slice)) return null
  const given = typeof params?.userQuote === 'string' ? params.userQuote.trim() : ''
  const expected = typeof recovery.userQuote === 'string' ? recovery.userQuote.trim() : ''
  return given !== '' && given === expected ? recovery : null
}

/** Active and historical recovery records that revoke one withdrawn dispatch. */
function recoveryRevocationsOf(slice) {
  const records = Array.isArray(slice?.reviewRecoveries) ? [...slice.reviewRecoveries] : []
  if (isPlainObject(slice?.reviewRecovery)) records.push(slice.reviewRecovery)
  return records.filter((entry) => isPlainObject(entry))
}

/** Refuse deliveries whose value or task-book identity belongs to a dispatch withdrawn by recovery. */
function assertRecoveryDelivery(slice, {
  resultSha256, deliveryValue, deliveryValueDigest, receipt, manualRecovery, expectedTaskBookSha12
}) {
  const revocations = recoveryRevocationsOf(slice)
  const taskBookSha12 = typeof receipt?.taskBookSha12 === 'string' ? receipt.taskBookSha12.trim() : ''
  if (taskBookSha12 !== '' && revocations.some((entry) => entry?.revokedTaskBookSha12 === taskBookSha12)) {
    fail('这份回执属于恢复时撤回的派发，旧 Tasker 的交付不能串进恢复段或之后的重新派发')
  }
  const resultSha12 = typeof resultSha256 === 'string' ? resultSha256.slice(0, 12) : ''
  if (resultSha12 !== '' && revocations.some((entry) => entry?.resultSha12 === resultSha12)) {
    fail('这份交付与恢复前已经收过或撤回的文件字节相同，换路径也不能拿旧交付回答恢复段')
  }
  if (deliveryValueDigest !== '' && revocations.some((entry) => entry?.resultValueSha256 === deliveryValueDigest)) {
    fail('这份交付只是改了格式或路径，内容仍是恢复前的旧交付，不能回答恢复段')
  }
  if (manualRecovery !== null) {
    if (deliveryValue?.recoveryId !== manualRecovery.recoveryId) {
      fail(`手工恢复交付必须带本代恢复编号 recoveryId=${String(manualRecovery.recoveryId)}，不能只写 userQuote`)
    }
    return
  }
  const active = isPlainObject(slice?.reviewRecovery) ? slice.reviewRecovery : null
  const fixing = slice?.status === 'fixing' || slice?.pendingCheck?.fromStatus === 'fixing'
  if (active?.mode === 'manual-check' && !fixing && expectedTaskBookSha12 !== active.recoveryTaskBookSha12) {
    fail('当前恢复任务书丢失、指纹块失效或与恢复记录不一致，不能核对交付身份')
  }
  if (revocations.length > 0) {
    if (receipt === null) fail('这个模块有过恢复：之后的交付都要带当前任务书回执核对身份，换文件名也不能只给旧文件路径')
    if (taskBookSha12 === '' || expectedTaskBookSha12 === '' || taskBookSha12 !== expectedTaskBookSha12) {
      fail('回执任务书指纹与当前有效任务书不一致，或当前任务书没有有效指纹；恢复后的交付不能按旧身份收取')
    }
  }
}

/**
 * What a `blocked` delivery file does say about the block, in one sentence, so the Lead can hand it
 * straight to the user. A delivery that records nothing says so instead of looking like a reason.
 * @param results - the validated delivery file
 * @returns the sentence
 */
function blockedDeliveryDetailOf(results) {
  const parts = []
  const assets = Array.isArray(results.assetRequests) ? results.assetRequests : []
  if (assets.length > 0) {
    parts.push(`要补的材料：${assets
      .map((item) => `${item.paths.length > 0 ? item.paths.join('、') : '（没说路径）'}：${item.reason}`)
      .join('；')}`)
  }
  const issues = typeof results.report?.issues === 'string' ? results.report.issues.trim() : ''
  if (issues !== '') parts.push(`报告里写的问题：${issues}`)
  return parts.length > 0 ? parts.join('；') : '交付文件里没有写清阻塞原因'
}

/**
 * What a check answer says about the conflict records a delivery attached. They are read by the Lead and
 * by nobody else: an attached record never stops a step by itself, never changes a verdict and never
 * reaches the Reviewer, so this text only reports what the Tasker wrote and what could not be read.
 * @param attached - `{ conflicts, problems }` from `normalizeDesignConflicts`
 * @returns the sentences, or an empty string when there is nothing to say
 */
function designConflictText(attached) {
  const conflicts = Array.isArray(attached?.conflicts) ? attached.conflicts : []
  const problems = Array.isArray(attached?.problems) ? attached.problems : []
  if (conflicts.length === 0 && problems.length === 0) return ''
  const lines = []
  if (conflicts.length > 0) {
    lines.push('Tasker 另外记下了这些和要求冲突的地方，只给你看：没有写进检查结论，也没有传给 Reviewer。')
    for (const item of conflicts) {
      const where = typeof item?.path === 'string' ? `（\`${item.path}\`）` : ''
      lines.push(`- ${String(item?.id ?? '')}${where}：${String(item?.reason ?? '')}`)
    }
  }
  if (problems.length > 0) {
    lines.push('附带记录里这几条没读懂，已经忽略，不影响这次检查的结论：')
    for (const problem of problems) lines.push(`- ${problem}`)
  }
  return lines.join('\n')
}

/**
 * Resolve the Tasker delivery of one check: `resultPath`, `implPath` and `receipt.artifactPath` are
 * three names for the same file, so more than one of them has to name the same file.
 *
 * The receipt is judged before the aliases are resolved: a receipt that is broken, blocked or points
 * outside the results folder has to come back with its own sentence, not as "a path parameter is
 * empty" from a raw alias below.
 * @param params - action parameters
 * @param options - `{ moduleDir, sliceId, slice, requiredDelivery }`; `requiredDelivery` is
 *   `{ path, detail }` for a new-protocol formal fix round, whose delivery has exactly one place
 * @returns `{ resultPath, receipt, verified, blocked }`; `blocked` is the block record or null
 */
async function resolveCheckDelivery(params, {
  moduleDir, sliceId, slice, requiredDelivery = null, v2 = null, v2Book = null
} = {}) {
  const resultsDir = resultsDirOf(moduleDir, sliceId)
  const receipt = receiptValueOf(params.receipt)
  // The entry already carries the explicit identity of the delivery it is about (the same file under
  // several names, plus the receipt). It is handed to the reading below so the attempt is located by
  // that identity instead of "the newest record of this step".
  const explicitPaths = []
  for (const name of ['resultPath', 'implPath']) {
    const value = params[name]
    if (typeof value === 'string' && value.trim() !== '') explicitPaths.push(value)
  }
  if (isPlainObject(receipt) && typeof receipt.artifactPath === 'string') explicitPaths.push(receipt.artifactPath)
  // A formal controlled delivery is the one its attempt received: the old fixed result path, a stray file
  // at another path and a receipt that names something else are all not this round's delivery. The
  // registration, the received bytes and the input version are judged before anything is read here.
  const currentBookPath = v2 !== null && typeof v2Book?.path === 'string' && v2Book.path !== ''
    ? v2Book.path
    : currentTaskBookPathOf(moduleDir, slice)
  const currentBookSha12 = v2 !== null && typeof v2Book?.sha12 === 'string'
    ? v2Book.sha12
    : await taskBookSha12Of(currentBookPath)
  const blockedReceipt = blockedReceiptOf(receipt) !== null
  // A contract re-verification re-runs the actual check under the new effective decisions on the code
  // that was already received. That received Tasker original was registered against a baseline or a
  // candidate that the old policy froze; the old candidate is exactly the evidence that no longer
  // applies, so its input version is expected to differ and is not used to refuse this re-check. The
  // chosen latest received attempt is matched by its own identity, task book, received bytes and
  // generation; the check then really re-runs the commands and freezes the new candidate.
  const recheckAttemptId = v2 !== null && typeof v2?.contractRecheckAttemptId === 'string'
    ? v2.contractRecheckAttemptId
    : ''
  const recheckGeneration = Number.isInteger(v2?.module?.planGeneration) ? v2.module.planGeneration : 1
  const recheckSlice = recheckAttemptId !== '' && isPlainObject(v2?.slice?.deliveryV2)
    ? {
      ...v2.slice,
      deliveryV2: {
        ...v2.slice.deliveryV2,
        attempts: (Array.isArray(v2.slice.deliveryV2.attempts) ? v2.slice.deliveryV2.attempts : [])
          .filter((attempt) => !Number.isInteger(attempt?.planGeneration) || attempt.planGeneration === recheckGeneration)
      }
    }
    : slice
  const v2Original = v2 === null
    ? null
    : receivedOriginalOf({
      ...v2,
      ...(recheckAttemptId === '' ? {} : { module: null, slice: recheckSlice }),
      attemptId: isPlainObject(receipt) ? receipt.attemptId : '',
      resultPaths: explicitPaths,
      taskBookSha12: currentBookSha12,
      taskBookPath: currentBookPath,
      requireTaskBookSha12: !blockedReceipt
    })
  if (v2Original !== null && v2Original.problem !== '') fail(v2Original.problem)
  if (recheckAttemptId !== '' && v2Original !== null
    && String(v2Original.attempt?.attemptId ?? '') !== recheckAttemptId) {
    fail(`这一片更约后重新检查只复用既有已收原件 ${recheckAttemptId}，这次解析到的却是 `
      + `${String(v2Original.attempt?.attemptId ?? '（无）')}；旧的或别的原件不能当这一轮重冻的依据，记录没有改动`)
  }
  if (recheckAttemptId !== '' && v2Original !== null
    && Number.isInteger(v2Original.attempt?.planGeneration)
    && Number.isInteger(v2?.module?.planGeneration)
    && v2Original.attempt.planGeneration !== v2.module.planGeneration) {
    fail(`既有已收原件 ${recheckAttemptId} 属于旧计划代次 ${v2Original.attempt.planGeneration}，`
      + `不是当前代次 ${v2.module.planGeneration}；不能拿旧代次的原件重冻当前计划，记录没有改动`)
  }
  const expectedTaskBookSha12 = v2Original !== null
    ? String(v2Original.attempt.taskBookSha12 ?? '')
    : currentBookSha12
  const verified = await verifyArtifactReceipt(receipt, {
    role: 'tasker',
    allowedDirs: [resultsDir],
    expectedTaskBookSha12
  })
  const candidates = []
  for (const name of ['resultPath', 'implPath']) {
    const value = params[name]
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value.trim() === '') continue
    candidates.push({ name, raw: value })
  }
  // The receipt already named a real file inside the results folder, so it joins the comparison as a
  // resolved path instead of being resolved a second time.
  if (verified !== null) candidates.push({ name: 'receipt.artifactPath', path: verified.path })
  if (candidates.length === 0 && v2Original === null) requireText(params, 'resultPath')
  if (candidates.length === 0) candidates.push({ name: '已收原件', path: v2Original.path })
  const resolved = []
  for (const candidate of candidates) {
    if (typeof candidate.path === 'string') {
      resolved.push({ name: candidate.name, path: candidate.path })
      continue
    }
    resolved.push({
      name: candidate.name,
      path: await requireArtifactParam(candidate.raw, {
        name: candidate.name, allowedDir: resultsDir, allowedLabel: resultsDir
      })
    })
  }
  const chosen = oneArtifactPath(resolved)
  // A formal fix round of a new-protocol Slice has exactly one delivery file. Refusing another path is
  // what keeps the late delivery of an earlier fixer (same issue numbers, earlier round or part) from
  // being taken as this round's answer; a receipt naming the wrong task book is refused by the
  // fingerprint check above, this one covers the path-only delivery.
  if (v2Original !== null) {
    if (pathKey(chosen.path) !== pathKey(v2Original.path)) {
      fail(`这次交付只认尝试 ${String(v2Original.attempt.attemptId ?? '')} 已收下的原件 ${v2Original.path}：`
        + `传入的 ${chosen.path} 不是那一份；先按这次派发登记并收件，旧文件或另存的副本不会被当成本期结果。`)
    }
  } else if (requiredDelivery !== null && pathKey(chosen.path) !== pathKey(requiredDelivery.path)) {
    fail(`${requiredDelivery.detail}：本轮正式修复只收 ${requiredDelivery.path}，`
      + `传入的 ${chosen.path} 不是这一轮指定的交付位置；旧人、旧轮或别的段的晚交不会被收，请按当前任务书重交。`)
  }
  return {
    resultPath: chosen.path,
    receipt,
    verified,
    blocked: blockedReceiptOf(receipt),
    expectedTaskBookSha12,
    v2Attempt: v2Original === null ? null : v2Original.attempt
  }
}

/**
 * Check the optional `findingsPath` a fix round may pass: it has to be exactly this round's fix list.
 * @param params - action parameters
 * @param options - `{ moduleDir, sliceId, slice }`
 * @returns the resolved path, or null when the parameter was not passed
 */
async function resolveFixFindingsPath(params, { moduleDir, sliceId, slice } = {}) {
  if (params.findingsPath === undefined || params.findingsPath === null) {
    if (params.findingsSha12 !== undefined && params.findingsSha12 !== null && params.findingsSha12 !== '') {
      fail('参数 findingsSha12 必须和 findingsPath 一起传')
    }
    return null
  }
  const sliceDir = sliceDirOf(moduleDir, sliceId)
  const expected = fixIssuesPathOf(moduleDir, sliceId, usageKey(slice), latestReviewRound(slice))
  if ((await fileSha12Of(expected)) === '') {
    fail(`参数 findingsPath 必须指向本轮修复清单 ${expected}（位于 ${sliceDir} 内的 .json 文件）；请不要传其他轮次或目录外的文件。`)
  }
  const given = await requireArtifactParam(params.findingsPath, {
    name: 'findingsPath', allowedDir: sliceDir, allowedLabel: sliceDir
  })
  if (pathKey(given) !== pathKey(expected)) {
    fail(`参数 findingsPath 必须指向本轮修复清单 ${expected}（位于 ${sliceDir} 内的 .json 文件）；请不要传其他轮次或目录外的文件。`)
  }
  await assertSha12Matches(given, params.findingsSha12, 'findingsSha12')
  return given
}

/** The first 12 hex digits of a file's bytes, or '' when the file cannot be read. */
export async function fileSha12Of(filePath) {
  const full = await fileSha256(filePath)
  return typeof full === 'string' ? full.slice(0, 12) : ''
}

/**
 * The fingerprint of a task book on disk, for receipts that name the book they were answered from.
 * The value is the prompt fingerprint the book prints above its appended block, verified against that
 * body; the whole file's bytes can never match, because they include the block carrying the value.
 * @param filePath - absolute task book path
 * @returns 12 hex digits, or '' when there is no such file or its fingerprint block is missing or stale
 */
export async function taskBookSha12Of(filePath) {
  try {
    return taskBookFingerprintOf(await readFile(filePath, 'utf8'))
  } catch {
    return ''
  }
}

/** Parse the optional `receipt` parameter; `undefined` / `null` mean "no receipt was passed". */
export function receiptValueOf(value) {
  if (value === undefined || value === null) return null
  return parseReceipt(value)
}

/**
 * The record of a receipt that says its child could not finish, or null for every other receipt.
 * A `blocked` receipt is a report for the Lead, never a delivery: no step advances on it.
 * @param receipt - value of `receiptValueOf`
 * @returns `{ summary }`, or null when the receipt is not blocked
 */
export function blockedReceiptOf(receipt) {
  if (receipt === null || receipt === undefined) return null
  if (typeof receipt !== 'object' || Array.isArray(receipt)) return null
  if (String(receipt.status ?? '').trim() !== 'blocked') return null
  const summary = typeof receipt.summary === 'string' && receipt.summary.trim() !== ''
    ? receipt.summary.trim()
    : '没有写摘要'
  return { summary }
}

/**
 * The answer of a step whose child reported `blocked`: the block is work for the Lead or the user, so
 * the step keeps the status it entered with and nothing is taken back. Every ingest action builds this
 * through this one helper, so a block is never dressed up as a finished step.
 * @param options - `{ action, sliceId, receipt, artifactPath, detail }`; `action` is the action the
 *   Lead has to call again, `artifactPath` the file that records the block, `detail` what it says
 * @returns the action result, or null when the receipt is not blocked
 */
export function blockedReceiptResult({ action, sliceId, receipt, artifactPath = null, detail = null } = {}) {
  const blocked = blockedReceiptOf(receipt)
  if (blocked === null) return null
  const where = typeof artifactPath === 'string' && artifactPath !== '' ? `，阻塞记录在 ${artifactPath}` : ''
  const extra = typeof detail === 'string' && detail !== '' ? `；产物里写的阻塞是：${detail}` : ''
  const reason = `${String(sliceId)} 这一步（${String(action)}）没有收下：子智能体在回执里报告了阻塞（${blocked.summary}）`
    + `${where}${extra}。状态没有变；先和用户处理这个阻塞，处理好后让子智能体重新交付，再调用 ${String(action)}。`
  return { ok: false, needsUser: true, blocked: true, reason, handoff: null, text: reason }
}

/**
 * Resolve one artifact path argument and check it really lives in the directory that owns it.
 * @param raw - the value the caller passed
 * @param options - `{ name, allowedDir, allowedLabel }`
 * @returns the real absolute path of the existing file
 */
export async function requireArtifactParam(raw, { name, allowedDir, allowedLabel } = {}) {
  const label = allowedLabel ?? allowedDir
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail(`参数 ${name} 不能为空`)
  }
  const text = raw.trim()
  if (!isAbsolutePath(text)) {
    fail(`参数 ${name} 必须是绝对路径；请传子智能体实际写入文件的完整路径。`)
  }
  if (!/\.json$/i.test(text)) {
    fail(`参数 ${name} 必须是 .json 文件；请让子智能体按任务书约定写入 JSON 产物文件。`)
  }
  let probe
  try {
    probe = await probePath(text)
  } catch (error) {
    fail(`读不出参数 ${name} 指向的位置（${reasonOf(error)}）；请传子智能体实际写入文件的完整路径。`)
  }
  let realDir
  try {
    realDir = (await probePath(allowedDir)).real
  } catch {
    realDir = toSlash(resolve(allowedDir))
  }
  if (!isInside(probe.real, realDir)) {
    fail(`参数 ${name} 必须放在 ${label} 里面（不能越出目录或通过符号链接指向外面）；请让子智能体写回规定目录后重试。`)
  }
  if (probe.exists !== true) {
    fail(`读不到参数 ${name} 指向的 ${text}；请让子智能体先把交付文件写进规定目录。`)
  }
  return probe.real
}

/**
 * Pick the one artifact file the caller meant. Several aliases are allowed, but they have to name
 * the same file: two different paths mean the caller mixed up two deliveries.
 * @param candidates - `[{ name, path }]`, already resolved to real absolute paths
 * @returns the first candidate, or null when there is none
 */
export function oneArtifactPath(candidates) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((item) => item !== null && item !== undefined && typeof item.path === 'string' && item.path !== '')
  if (list.length === 0) return null
  const first = list[0]
  for (const item of list.slice(1)) {
    if (pathKey(item.path) !== pathKey(first.path)) {
      fail(`传入的多个路径参数指向了不同文件（${first.name}=${first.path} 与 ${item.name}=${item.path}）；请只保留同一份结果文件的路径，避免传混。`)
    }
  }
  return first
}

/**
 * Check a `sha12` alias against the bytes of the file it claims to describe.
 * @param filePath - resolved artifact path
 * @param expected - the fingerprint the caller passed, if any
 * @param label - parameter name used in the message
 */
export async function assertSha12Matches(filePath, expected, label) {
  if (expected === undefined || expected === null || expected === '') return
  if (typeof expected !== 'string' || !/^[0-9a-f]{12}$/.test(expected)) {
    fail(`${label} 必须是 12 位小写十六进制指纹；请重新按文件实际内容计算后再传。`)
  }
  const actual = await fileSha12Of(filePath)
  if (actual === '') {
    fail(`读不到 ${filePath}，没法核对 ${label}；请让子智能体先把交付文件写进规定目录。`)
  }
  if (actual !== expected) {
    fail(`${label} 的内容指纹和文件对不上（传的是 ${expected}，文件实际是 ${actual}）；文件可能被改过或指错了旧文件，请核对路径后重新交回。`)
  }
}

/**
 * Verify an optional receipt against the artifact directory of this action.
 * @param receipt - value of `parseReceipt`, or null
 * @param options - `{ role, allowedDirs, expectedTaskBookSha12, expectedDesignPath, expectedPath }`
 * @returns the verified `{ path, sha12, handoff }`, or null when there was no receipt
 */
export async function verifyArtifactReceipt(receipt, {
  role, allowedDirs, expectedTaskBookSha12 = '', expectedDesignPath = '', expectedPath = null
} = {}) {
  if (receipt === null) return null
  const verified = await verifyReceipt(receipt, {
    role,
    allowedDirs,
    expectedTaskBookSha12,
    expectedDesignPath
  })
  if (expectedPath !== null && pathKey(verified.path) !== pathKey(expectedPath)) {
    fail(`回执里的 artifactPath 必须指向 ${expectedPath}；请让子智能体按任务书写回这个文件后重试。`)
  }
  return verified
}

/** Every build and test command a workspace is configured with, as plain strings. */
function workspaceCommandsOf(workspace) {
  const commands = []
  for (const key of ['build', 'tests']) {
    for (const entry of Array.isArray(workspace?.[key]) ? workspace[key] : []) {
      const command = typeof entry?.command === 'string' ? entry.command.trim() : ''
      if (command !== '') commands.push(command)
    }
  }
  return commands
}

/**
 * The standards line a waived design is judged by: the Lead writes this design without a Designer task
 * book, so the code standard has to be named here instead. An unknown plugin directory yields null
 * rather than a path nobody can open.
 * @param pluginRoot - the plugin directory
 * @returns the sentence, or null
 */
function waivedCodingStandardLine(pluginRoot) {
  const path = codeStandardPathOf(pluginRoot)
  if (path === '') return null
  return `代码标准：\`${path}\`（第 3–4 节：架构简洁、性能）；写这份设计稿时按它判断风险。`
}

/**
 * The smallest valid design a waived Slice can be confirmed with: the Lead fills in the real scope and
 * writes the two files, and `design-ingest` still runs the same validation as a Designer delivery.
 * @param options - `{ slice, workspace, pluginRoot }`; `pluginRoot` is the plugin directory the code
 *   standard is read from
 * @returns `{ design, markdown }`
 */
export function designTemplateOf({ slice, workspace, pluginRoot } = {}) {
  const commands = workspaceCommandsOf(workspace)
  const design = validateDesign({
    focus: String(slice?.focus ?? ''),
    focusReason: '沿用阶段大纲侧重（用户已豁免 Designer）',
    risk: 'low',
    split: { needed: false, parts: [] },
    scope: ['<请替换为本片要改的工作区相对路径>'],
    risks: ['本片经用户豁免 Designer，审查时要重点核对边界条件和既有行为有没有被改坏。'],
    verification: { commands, manual: [] },
    questions: []
  }, '最小设计模板')
  const standard = waivedCodingStandardLine(pluginRoot)
  const lines = [
    `# ${String(slice?.id ?? '')} 最小设计说明（已豁免 Designer）`,
    '',
    ...(standard === null ? [] : [`> ${standard}`, '']),
    '## 侧重',
    '',
    design.focus,
    '',
    '## 范围',
    '',
    ...design.scope.map((item) => `- ${item}`),
    '',
    '## 风险',
    '',
    ...design.risks.map((item) => `- ${item}`),
    '',
    '## 验证',
    '',
    ...(design.verification.commands.length === 0
      ? ['- 工作区没有配置编译或测试命令，实现后按需要手工检查。']
      : design.verification.commands.map((item) => `- ${item}`)),
    ''
  ]
  return { design, markdown: lines.join(String.fromCharCode(10)) }
}

/**
 * What a blocked Designer delivery says about the block, for the sentence the Lead reads. The design
 * files of an external dispatch are read by the host into the result file, so only the receipt summary
 * and the caller's `resultPath` are available here.
 * @param params - action parameters
 * @param external - the dispatch record, or null for the built-in Designer
 * @returns the sentence, or null when there is nothing more to say than the summary
 */
function designBlockedDetailOf(params, external) {
  return external === null || typeof params.resultPath !== 'string' || params.resultPath.trim() === ''
    ? null
    : `外部派发交回的 resultPath 是 ${params.resultPath.trim()}；要看阻塞原因请打开它`
}

/**
 * The handoff of a stored design, read from the file the module points at.
 */
async function storedDesignHandoffOf(moduleDir, sliceId, slice) {
  const artifactPath = typeof slice?.design?.json === 'string' && slice.design.json !== ''
    ? slice.design.json
    : designJsonPathOf(moduleDir, sliceId)
  const sha12 = await fileSha12Of(artifactPath)
  if (sha12 === '') return null
  return {
    role: isWaivedSlice(slice) ? 'lead' : 'designer',
    artifactPath,
    sha12,
    schemaVersion: 1
  }
}

/**
 * One sentence about module-looking directories that were **not** recognised, so their content is not
 * excluded from the snapshot. Nothing is blocked on them: the person is told which directory to look at.
 * @param rule - value returned by `productModuleDirsOfWorkspace`
 * @returns the sentence, or null when there is nothing to say
 */
function productRuleNote(rule) {
  const skipped = Array.isArray(rule?.skipped) ? rule.skipped : []
  if (skipped.length > 0) {
    const shown = skipped.slice(0, 3).map((item) => item.dir)
    return `这些目录看着像模块，但没认出可读的模块状态，所以没算进产品快照的排除名单：${shown.join('、')}`
      + `${skipped.length > shown.length ? ` 等 ${skipped.length} 个` : ''}；如果它们确实是模块，请先修好它们的 module.json`
  }
  return rule?.note ?? null
}

/**
 * Refuse explicitly written paths that would reach a module directory of the product repository.
 *
 * A path a person writes is read the way the snapshot reads it - trimmed, and with `/` as the separator -
 * so a value like `  AIOut/mod-a/notes.md  ` is judged the same here as when it is staged. A spelling that
 * only *looks* like a product path is asked for its real location as well, because a parent directory can
 * be a link or a junction into the module directory.
 *
 * The snapshot keeps whole module directories out, so a range that names a file inside one would be
 * quietly cut down to nothing instead of being checked. A parent directory of a module stays legal: the
 * real product files below it still enter the snapshot, and the module directory below it does not.
 * @param paths - the paths the person wrote
 * @param rule - the product path rule of this workspace
 * @param root - the work tree the paths are relative to
 * @param where - parameter name used in the message
 * @returns {Promise<void>}
 * @throws when one of the paths reaches a module directory
 */
async function assertNoProtectedInput(paths, rule, root, where) {
  const excludes = Array.isArray(rule?.excludes) ? rule.excludes : []
  if (excludes.length === 0) return
  const modules = Array.isArray(rule?.modules) ? rule.modules : []
  const hits = []
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== 'string') continue
    const text = toSlash(raw.trim())
    if (text === '') continue
    if (coversProtected(text, excludes) !== null) {
      hits.push(raw)
      continue
    }
    if (isAbsolutePath(text)) continue
    let real = null
    try {
      real = (await probePath(join(root, text))).real
    } catch {
      // A path whose parent cannot be judged is not turned into a refusal here; the spelling verdict above
      // already stands, and the snapshot will meet the same path first.
      real = null
    }
    if (real === null) continue
    if (modules.some((module) => typeof module?.dir === 'string' && module.dir !== ''
      && isInside(real, module.dir))) {
      hits.push(raw)
    }
  }
  if (hits.length === 0) return
  fail(`${where} 里有仓库内模块自己的路径：${hits.slice(0, 5).join('、')}`
    + `${hits.length > 5 ? ` 等 ${hits.length} 个` : ''}；模块自己的文件不进产品快照，请不要把它写进范围或交付清单。`
    + '要包含同一个父目录里的产品文件，请写父目录本身（例如 AIOut/）')
}

/**
 * Paths that are product paths: everything except the module directories the snapshot keeps out.
 *
 * A module path may never decide the verdict of a check - it is not product content, not an out-of-scope
 * product change, and not something the user has to confirm. It also does not stand in for the separate
 * precondition check, which is what really decides whether a module directory is still ignored and
 * untracked.
 * @param paths - workspace-relative paths
 * @param excludes - recognised module directories
 * @returns the paths that belong to the product
 */
function withoutProtected(paths, excludes) {
  const list = Array.isArray(paths) ? paths : []
  if (!Array.isArray(excludes) || excludes.length === 0) return [...list]
  // The names here come from git or from what git reported in an earlier run, so they are compared
  // exactly as they are: a backslash inside one of them is a character of that file name, not a
  // separator. Paths a person wrote arrive through `assertNoProtectedInput`, which normalizes first.
  return list.filter((path) => coversProtected(path, excludes) === null)
}

/**
 * Ensure the snapshot store and return the paths this slice works with.
 * @param moduleDir - absolute module directory
 * @param module - the module document
 * @param slice - the Slice record
 * @param sliceId - Slice id, for messages
 * @param knownRule - a product path rule the caller already read, so one action does not read it twice
 */
async function snapshotContext(moduleDir, module, slice, sliceId, knownRule = null) {
  const workspace = workspaceOf(module, slice)
  const gitDir = snapshotDir(moduleDir, slice.workspace)
  await ensureSnapshotRepo(gitDir)
  const productRule = knownRule ?? await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
  return { workspace, gitDir, root: workspace.root, productRule }
}

/**
 * Changed paths of one workspace: a git workspace reads the user's work tree, a P4 workspace reads
 * the files opened in any changelist of the client.
 * @param workspace - workspace record
 * @param context - action context (`p4` overrides the command for tests)
 * @param options - `{ strict }`; a strict read proves identity, actual owners and the real mapping
 * @returns work-tree relative paths
 */
async function vcsStatus(workspace, context, { strict = false } = {}) {
  if (workspace?.vcs === 'p4') {
    if (strict) {
      // The isolated exercise reads the opened table strictly: the identity of the command, the actual
      // owner of every record and the real mapping are proven first, and an empty table that was never
      // proven stays unknown instead of "nothing is open".
      const opened = await resolveOpened({
        workspace, settings: p4Settings(workspace, context?.p4), trusted: context?.p4Trusted ?? {}
      })
      if (!opened.ok) fail(`读不出 P4 的打开状态（${opened.problems.join('；')}）：不能确定工作区里现在开着哪些文件`)
      if (opened.records.length === 0 && opened.emptyProof !== 'explicit') {
        fail('P4 的打开表是空的，但没有被证明是服务端明确说没有打开的文件：不能把它当成没有打开的文件')
      }
      return opened.records
        .map((record) => record?.rel)
        .filter((rel) => typeof rel === 'string' && rel !== '')
    }
    const opened = await p4Opened(p4Settings(workspace, context?.p4), workspace)
    return opened
      .map((record) => record?.rel)
      .filter((rel) => typeof rel === 'string' && rel !== '')
  }
  return workspaceStatus(workspace.root)
}

/** How often a changelist claim or its write-back is retried against a concurrent writer. */
const CL_WRITE_ATTEMPTS = 3
/**
 * How long a claim in the module document stays valid. A create takes seconds, so a marker this old
 * was left behind by a session that died; the next attempt may take it over instead of waiting
 * forever for a changelist nobody is going to write down.
 */
const CL_CLAIM_TIMEOUT_MS = 15 * 60 * 1000

/**
 * The changelist record of one workspace in the module document, or null when there is none.
 * @param module - module document
 * @param workspaceName - workspace name used by `module.cls`
 * @returns the record, or null
 */
function moduleClOf(module, workspaceName) {
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  return isPlainObject(cls[workspaceName]) ? cls[workspaceName] : null
}

/**
 * The facts one per-slice pre-change P4 record is compared by. Two records describe the same opened
 * state when these four fields are equal, whatever else (the time it was taken, the baseline it is
 * bound to) they carry.
 * @param value - one record, or anything else
 * @returns the four compared fields
 */
function p4BaselineFactsOf(value) {
  return {
    anchors: value?.anchors ?? null,
    identity: value?.identity ?? null,
    emptyProof: value?.emptyProof ?? null,
    opened: value?.opened ?? null
  }
}

/**
 * The pre-change P4 record one module document already holds for a Slice, or null when it holds none.
 * @param module - module document
 * @param workspaceName - workspace name used by `module.cls`
 * @param sliceId - Slice id used by `cls[workspaceName].p4Baseline.slices`
 * @returns the record, or null
 */
function p4BaselineRecordOf(module, workspaceName, sliceId) {
  const target = moduleClOf(module, workspaceName)
  const store = isPlainObject(target?.p4Baseline) ? target.p4Baseline : null
  const slices = isPlainObject(store?.slices) ? store.slices : null
  const record = slices === null ? null : slices[sliceId]
  return isPlainObject(record) ? record : null
}

/** Thrown inside a module update to give up the write without touching the document. */
class ModuleClRace extends Error {}

/** Whether an error says that another session wrote the module document in between. */
function isModuleRevisionConflict(error) {
  return /别的会话刚改过这个模块/.test(String(error?.message ?? ''))
}

/** Whether the session that wrote a changelist claim cannot still be working on it. */
function claimIsAbandoned(claim, at) {
  const since = Date.parse(String(claim?.at ?? ''))
  const now = Date.parse(String(at ?? ''))
  if (!Number.isFinite(since) || !Number.isFinite(now)) return true
  return now - since > CL_CLAIM_TIMEOUT_MS
}

/**
 * Take the right to create the changelist of one workspace, before anything is created on the
 * server. The claim is a marker in the module document, so two sessions cannot both create one: the
 * one that loses the race finds the marker and stops. A marker left by a session that is gone ages
 * out and may be taken over.
 * @param options - `{ moduleDir, workspaceName, sliceId, previousNumber, context }`; `previousNumber`
 *   is the number this run already found unusable, so seeing it again is not an answer
 * @returns `{ token, revision, module }` when this call owns the create, `{ number, revision, module }`
 *   when another session recorded a usable changelist, or `{ held, revision, module }` when another
 *   session is creating one right now
 */
async function claimModuleCl({ moduleDir, workspaceName, sliceId, previousNumber, context }) {
  const at = currentTime(context)
  const token = randomUUID()
  for (let attempt = 0; attempt < CL_WRITE_ATTEMPTS; attempt += 1) {
    const latest = await readModule(moduleDir)
    const record = moduleClOf(latest, workspaceName)
    if (Number.isInteger(record?.number) && record.number !== previousNumber) {
      return { number: record.number, revision: latest.revision, module: latest }
    }
    const held = isPlainObject(record?.creating) ? record.creating : null
    if (held !== null && !claimIsAbandoned(held, at)) {
      return { held, revision: latest.revision, module: latest }
    }
    try {
      const updated = await updateModule(moduleDir, latest.revision, (draft) => {
        const current = moduleClOf(draft, workspaceName)
        if (Number.isInteger(current?.number) && current.number !== previousNumber) throw new ModuleClRace()
        const other = isPlainObject(current?.creating) ? current.creating : null
        if (other !== null && !claimIsAbandoned(other, at)) throw new ModuleClRace()
        if (!isPlainObject(draft.cls)) draft.cls = {}
        draft.cls[workspaceName] = { ...(current ?? {}), creating: { token, sliceId, at } }
        return null
      })
      return { token, revision: updated.module.revision, module: updated.module }
    } catch (error) {
      if (error instanceof ModuleClRace || isModuleRevisionConflict(error)) continue
      throw error
    }
  }
  fail(`给工作区 ${workspaceName} 建模块 CL 之前，模块文件一直被别的会话改，请重新调用 status 再继续`)
}

/**
 * Drop a claim again after the create failed, so a later attempt can start over. The caller has to
 * know whether the marker is really gone: a claim left behind blocks every other session for the
 * whole timeout while nobody is creating anything.
 * @param options - `{ moduleDir, workspaceName, token }`
 * @returns `{ released, reason }`; `released` is true only when the marker of this token is gone
 */
async function releaseModuleClClaim({ moduleDir, workspaceName, token }) {
  let reason = null
  for (let attempt = 0; attempt < CL_WRITE_ATTEMPTS; attempt += 1) {
    let latest
    try {
      latest = await readModule(moduleDir)
    } catch (error) {
      reason = `读不回模块文件（${reasonOf(error)}）`
      continue
    }
    const record = moduleClOf(latest, workspaceName)
    if (!isPlainObject(record?.creating) || record.creating.token !== token) {
      return { released: true, reason: null }
    }
    try {
      await updateModule(moduleDir, latest.revision, (draft) => {
        const current = moduleClOf(draft, workspaceName)
        if (!isPlainObject(current?.creating) || current.creating.token !== token) throw new ModuleClRace()
        const next = { ...current }
        delete next.creating
        if (Object.keys(next).length === 0) delete draft.cls[workspaceName]
        else draft.cls[workspaceName] = next
        return null
      })
      return { released: true, reason: null }
    } catch (error) {
      reason = error instanceof ModuleClRace || isModuleRevisionConflict(error)
        ? `模块文件一直被别的会话改，试了 ${attempt + 1} 次还是没写回去`
        : `写回模块文件失败（${reasonOf(error)}）`
    }
  }
  // A write may have landed while its answer got lost, so the marker is read back before the caller
  // is told the release failed.
  try {
    const latest = await readModule(moduleDir)
    const record = moduleClOf(latest, workspaceName)
    if (!isPlainObject(record?.creating) || record.creating.token !== token) return { released: true, reason: null }
  } catch (error) {
    reason = reason ?? `读不回模块文件（${reasonOf(error)}）`
  }
  return { released: false, reason: reason ?? '原因不明' }
}

/**
 * The error of a changelist that the server has but the module document does not. The number is the
 * only thing that keeps it from becoming an untracked empty changelist, so it goes into the text;
 * the number another session already registered goes in too, because that is what the document says
 * right now and the user has to choose between the two.
 * @param options - `{ moduleDir, workspaceName, number, registered, reason }`
 * @returns the error to throw
 */
function clNumberLostError({ moduleDir, workspaceName, number, registered, reason }) {
  const file = toSlash(join(moduleDir, 'module.json'))
  const other = Number.isInteger(registered) && registered !== number
    ? `模块文件现在记的是模块 CL ${registered}；这个刚建出来的 ${number} 没有记进去。`
    : ''
  return new Error(`${PREFIX}P4 里已经建出模块 CL ${number}，但这次没写进 ${file}（${reason}）。`
    + `${other}`
    + `这个号不能丢：要么在 P4V 里把这个刚建的空 CL ${number} 删掉再重新 design-confirm，`
    + `要么把 ${file} 里 cls.${workspaceName}.number 改成 ${number}（其余字段留着）后再继续；`
    + `两个号都留着的话，先确认任务书发给 Tasker 的是哪一个。`)
}

/**
 * Write a changelist that already exists on the server into the module document, retrying while
 * another session is writing the same document. Every write-back first checks that the claim of this
 * run still is the one in the document: a session whose claim was taken over after the timeout must
 * not push its own number over the one the session that took over already wrote down.
 * @param options - `{ moduleDir, workspaceName, number, description, existing, token, context }`;
 *   `token` is the claim this run created the changelist under
 * @returns `{ revision, module }` of the written document
 */
async function recordModuleCl({ moduleDir, workspaceName, number, description, existing, token, context }) {
  const at = currentTime(context)
  for (let attempt = 0; attempt < CL_WRITE_ATTEMPTS; attempt += 1) {
    try {
      const latest = await readModule(moduleDir)
      const updated = await updateModule(moduleDir, latest.revision, (draft) => {
        const current = moduleClOf(draft, workspaceName)
        // Without the claim this run started with, the number on the server is no longer ours to
        // record: another session took the marker over (or already wrote a number of its own).
        if (typeof token === 'string' && token !== '') {
          const creating = isPlainObject(current?.creating) ? current.creating : null
          if (creating === null || creating.token !== token) throw new ModuleClRace()
        }
        const previous = Array.isArray(current?.previous) ? [...current.previous] : []
        if (Number.isInteger(current?.number)) previous.push(current.number)
        if (!isPlainObject(draft.cls)) draft.cls = {}
        draft.cls[workspaceName] = {
          number,
          description: description.text,
          createdAt: at,
          files: isPlainObject(existing?.files)
            ? { ...existing.files }
            : (isPlainObject(current?.files) ? { ...current.files } : {}),
          previous: previous.filter((item) => item !== number)
        }
        return null
      })
      return { revision: updated.module.revision, module: updated.module }
    } catch (error) {
      if (error instanceof ModuleClRace) {
        const latest = await readModule(moduleDir)
        const record = moduleClOf(latest, workspaceName)
        throw clNumberLostError({
          moduleDir,
          workspaceName,
          number,
          registered: Number.isInteger(record?.number) ? record.number : null,
          reason: '这次建 CL 用的占位已经被别的会话接手，或者模块里已经记下了别的 CL 号'
        })
      }
      if (!isModuleRevisionConflict(error)) {
        throw clNumberLostError({ moduleDir, workspaceName, number, reason: reasonOf(error) })
      }
      // Another session wrote the document in between: read it again and write this number down.
    }
  }
  let registered = null
  try {
    registered = moduleClOf(await readModule(moduleDir), workspaceName)?.number ?? null
  } catch {
    registered = null
  }
  throw clNumberLostError({
    moduleDir,
    workspaceName,
    number,
    registered: Number.isInteger(registered) ? registered : null,
    reason: `模块文件一直被别的会话改，试了 ${CL_WRITE_ATTEMPTS} 次`
  })
}

/**
 * The changelist of one P4 workspace in the isolated exercise: the one the module document already
 * registered, proven to be pending and to belong to this workspace's own client and user.
 *
 * Nothing is created, re-described or moved here. A missing registration, a changelist that is no
 * longer pending, an identity the record does not carry and a changelist that belongs to somebody
 * else all stop the call before anything is written.
 * The opened state of the workspace is recorded with the changelist record, so a later revert can
 * prove whether a file was already open before this Slice started.
 * @param options - `{ moduleDir, module, workspace, workspaceName, settings, context, defer }`; `defer`
 *   prepares the record in memory instead of writing it, for a caller that may only publish it in its
 *   own gated state write
 * @returns `{ number, created, removedLines, revision, module, pending? }`; `pending` is the record the
 *   caller's own write has to apply and is only there when `defer` is true
 */
async function ensureModuleClStrict({
  moduleDir, module, workspace, workspaceName, sliceId, settings, context, defer = false
}) {
  const existing = moduleClOf(module, workspaceName)
  if (!Number.isInteger(existing?.number)) {
    fail(`不给工作区 ${workspaceName} 自动建模块 CL：${workspaceName} 没有可信的模块 CL 预登记。`
      + '请核对宿主是否已配置 p4ClientPath 并接入受信 P4 能力，或由用户用 p4PreRegister 预登记该工作区的待办 CL；'
      + '这次没有发任何 P4 命令，也没有改 module.json')
  }
  // Nothing is sent before the identity of this very command is proven: the command has to be an
  // injected absolute binary that carries every anchor, and the server has to answer with this client,
  // this user, this root, this charset and this case rule.
  const identity = await readP4Identity({
    workspace, settings, trusted: context?.p4Trusted ?? {},
    module, workspaceName, moduleDir,
    agent: context?.exec?.agent ?? null,
    rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
  })
  if (!identity.ok) fail(`模块 CL ${existing.number} 的归属核不上：${identity.problems.join('；')}`)
  const record = await readChangeRecord(settings, existing.number)
  if (record.ok !== true) fail(`读模块 CL ${existing.number} 失败：${String(record.reason ?? '原因不明')}`)
  if (record.status !== 'pending') {
    fail(`模块 CL ${existing.number} 的状态是 ${record.status}，不是 pending：不会自动另外建一个 CL；`
      + '请核对宿主 P4 能力并把该 CL 恢复为 pending，或由用户用 p4PreRegister 重新预登记待办 CL')
  }
  if (record.client !== identity.identity.client || record.user !== identity.identity.user) {
    fail(`模块 CL ${existing.number} 属于 ${record.user}@${record.client}，`
      + `不是这次命令自己报告的 ${identity.identity.user}@${identity.identity.client}`)
  }
  const snapshot = await readP4OpenedSnapshot({
    workspace, settings, trusted: context?.p4Trusted ?? {},
    module, workspaceName, moduleDir,
    agent: context?.exec?.agent ?? null,
    rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
  })
  if (!snapshot.ok) fail(`取基线时读不出 P4 的打开状态：${snapshot.problems.join('；')}`)
  // The pre-change state is recorded under this Slice's own key, in the same write that registers the
  // changelist this baseline belongs to. An existing record for the same Slice is never replaced by a
  // different one: what a Slice saw before it started is the fact a later revert may rely on.
  const entry = {
    at: currentTime(context),
    anchors: snapshot.anchors,
    identity: snapshot.identity,
    emptyProof: snapshot.emptyProof,
    opened: snapshot.opened
  }
  const factsOf = (value) => ({
    anchors: value?.anchors ?? null,
    identity: value?.identity ?? null,
    emptyProof: value?.emptyProof ?? null,
    opened: value?.opened ?? null
  })
  if (defer) {
    // A controlled start prepares this record in memory: only the state write that publishes the start
    // may write it, so a refusal at that write's last authorization check leaves nothing behind.
    const previous = p4BaselineRecordOf(module, workspaceName, sliceId)
    if (previous !== null && !sameJsonOf(p4BaselineFactsOf(previous), p4BaselineFactsOf(entry))) {
      fail(`${sliceId} 已经记着一份改前的 P4 打开状态，和这次读到的不一样：不能覆盖改前状态，请先人工核对`)
    }
    return {
      number: existing.number,
      created: false,
      removedLines: 0,
      revision: module.revision,
      module,
      pending: { workspaceName, sliceId, entry, record: previous ?? entry }
    }
  }
  const written = await updateModule(moduleDir, module.revision, (draft) => {
    if (!isPlainObject(draft.cls)) draft.cls = {}
    const target = isPlainObject(draft.cls[workspaceName]) ? draft.cls[workspaceName] : {}
    const store = isPlainObject(target.p4Baseline) ? { ...target.p4Baseline } : {}
    const slices = isPlainObject(store.slices) ? { ...store.slices } : {}
    const previous = isPlainObject(slices[sliceId]) ? slices[sliceId] : null
    if (previous !== null && !sameJsonOf(factsOf(previous), factsOf(entry))) {
      fail(`${sliceId} 已经记着一份改前的 P4 打开状态，和这次读到的不一样：不能覆盖改前状态，请先人工核对`)
    }
    if (previous === null) slices[sliceId] = entry
    store.slices = slices
    draft.cls[workspaceName] = { ...target, p4Baseline: store }
    return null
  })
  return {
    number: existing.number,
    created: false,
    removedLines: 0,
    revision: written.module.revision,
    module: written.module
  }
}


/**
 * The changelist the module keeps the work of one P4 workspace in. An existing pending changelist is
 * reused; a missing or already submitted one is replaced by a new changelist whose description lists
 * the Slices it contains. The right to create one is claimed in the module document first, so two
 * sessions cannot create one each, and the new number is written down immediately: a number that
 * could not be recorded comes back in the error message instead of disappearing.
 * @param options - `{ moduleDir, module, workspace, workspaceName, slice, context, defer, installing }`;
 *   `defer` is handed to the strict path only, where it prepares the record in memory instead of writing
 *   it; `installing` says whether this very call installs the delivery protocol on the Slice
 * @returns `{ number, created, removedLines, revision, module }`, or null for a git workspace
 */
async function ensureModuleCl({
  moduleDir, module, workspace, workspaceName, slice, context, defer = false, installing = true
}) {
  if (workspace?.vcs !== 'p4') return null
  const refusal = p4StrictRefusal(context, slice, workspace, installing)
  if (refusal !== null) fail(refusal)
  const settings = p4Settings(workspace, context?.p4)
  // The isolated exercise never creates, re-describes or moves a changelist: it reads the one that is
  // already registered and refuses when there is none or when it cannot prove whose it is.
  if (strictP4On(context, slice, installing)) {
    return ensureModuleClStrict({
      moduleDir, module, workspace, workspaceName, sliceId: String(slice?.id ?? ''), settings, context, defer
    })
  }
  const existing = moduleClOf(module, workspaceName)
  if (Number.isInteger(existing?.number)) {
    let record
    try {
      record = await readChange(settings, existing.number)
    } catch (error) {
      fail(`读模块 CL ${existing.number} 失败：${reasonOf(error)}`)
    }
    if (record.ok === true && record.status === 'pending') {
      return { number: existing.number, created: false, removedLines: 0, revision: module.revision, module }
    }
  }
  const description = clDescription(module, workspaceName, slice)
  const claim = await claimModuleCl({
    moduleDir, workspaceName, sliceId: slice.id, previousNumber: existing?.number ?? null, context
  })
  if (Number.isInteger(claim.number)) {
    // Another session created the changelist while this one was on its way: use that one.
    return { number: claim.number, created: false, removedLines: 0, revision: claim.revision, module: claim.module }
  }
  if (isPlainObject(claim.held)) {
    const who = typeof claim.held.sliceId === 'string' ? `Slice ${claim.held.sliceId}` : '另一个动作'
    fail(`另一个会话正在给工作区 ${workspaceName} 建模块 CL（${who}，${claim.held.at ?? '时间未知'}）还没做完；`
      + '等它做完、看过它写下的 CL 号再继续，不要重复调用')
  }
  let number
  try {
    number = await createChange(settings, description.text.split('\n'))
  } catch (error) {
    // The create failed, so the claim has to go. When it cannot be confirmed gone, the original
    // error still stands but the leftover marker is named with its token and a way to remove it:
    // otherwise the module keeps claiming somebody is creating a changelist nobody is creating.
    const released = await releaseModuleClClaim({ moduleDir, workspaceName, token: claim.token })
    const file = toSlash(join(moduleDir, 'module.json'))
    const leftover = released.released === true
      ? ''
      : `\n另外，这次占用「正在建模块 CL」的标记没清掉（${released.reason}）：${file} 里`
        + `cls.${workspaceName}.creating 还留着 token ${claim.token}，别的会话最长 15 分钟都会以为有人正在建 CL。`
        + `请把 ${file} 里 cls.${workspaceName}.creating 这一项删掉，再重新 design-confirm。`
    fail(`建模块 CL 失败：${reasonOf(error)}${leftover}`)
  }
  const written = await recordModuleCl({
    moduleDir, workspaceName, number, description, existing, token: claim.token, context
  })
  return {
    number,
    created: true,
    removedLines: description.removedLines,
    revision: written.revision,
    module: written.module
  }
}

/** SHA-256 of one file's bytes, or null when the file cannot be read. */
async function fileSha256(filePath) {
  try {
    return createHash('sha256').update(await readFile(filePath)).digest('hex')
  } catch {
    return null
  }
}

/** SHA-256 of one text value. */
function textSha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

/**
 * Content fingerprints of the files that were already dirty outside the scope when the baseline was
 * taken. Later checks compare them to catch edits that a path-only comparison cannot see.
 */
async function baseFingerprintsOf({ root, baseStatus, scope }) {
  const fingerprints = {}
  for (const file of Array.isArray(baseStatus) ? baseStatus : []) {
    if (inScope(file, scope)) continue
    fingerprints[file] = await fileSha256(join(root, file))
  }
  return fingerprints
}

/**
 * Files that were already dirty outside the scope at baseline time and whose content changed since.
 * A path-only comparison cannot see these edits, so their fingerprints are compared instead.
 */
async function changedBaselineFiles({ root, scope, filesTouched, baseFingerprints }) {
  if (!isPlainObject(baseFingerprints)) return []
  const touched = new Set(Array.isArray(filesTouched) ? filesTouched : [])
  const changed = []
  for (const [file, expected] of Object.entries(baseFingerprints)) {
    if (inScope(file, scope) || touched.has(file)) continue
    const actual = await fileSha256(join(root, file))
    if (actual !== expected) changed.push(file)
  }
  return changed
}

/** Slices that already started building on top of this one; revising the upstream would mix both. */
export function startedDownstreamSlices(module, sliceId) {
  return (Array.isArray(module?.slices) ? module.slices : []).filter((item) => (
    item?.id !== sliceId
    && Array.isArray(item?.dependsOn) && item.dependsOn.includes(sliceId)
    && item.status !== 'planned'
    // A Slice that was already accepted outside this module has no baseline of its own, so it never
    // built on top of this one and does not block a revision.
    && !((item.status === 'accepted' || item.status === 'submitted')
      && (typeof item?.snapshots?.base !== 'string' || item.snapshots.base === ''))
  ))
}

/** Why a delivered slice with started downstream slices cannot be checked again. */
function downstreamBlockMessage(downstreamIds, sliceId) {
  return `${downstreamIds.join('、')} 已经开工，再改 ${sliceId} 会混进它们的 patch；请把这次修改作为新的 Slice，或先和用户商量。这次返工可能已经进了下游的基线，先和用户确认再处理。`
}

/**
 * Make sure the work tree still matches the last passed check of a Slice. Both the report step and
 * the review step use it: reviewing code that was never checked would review the wrong bytes.
 *
 * Two failures live here and callers must not mix them: a comparison that ran and found another tree
 * carries `TREE_MOVED_CODE`, and everything else (no baseline, no check, a module directory outside
 * the product ignore rules, a git call that failed) only says the comparison could not be made.
 * @param moduleDir - absolute module directory
 * @param module - the module document
 * @param slice - the Slice record
 * @param context - action context (`p4` is the test seam that replaces the p4 command line)
 * @returns {Promise<void>}
 * @throws when the work tree changed after the last check, or when it cannot be compared
 */
async function assertP4AttributionStillHolds({ moduleDir, module, slice, sliceId, workspace, context }) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(last)) fail(`${sliceId} 还没有检查记录，先 check`)
  const read = await readCheckRecord({
    sliceDir: join(moduleDir, sliceId), check: last, index: checks.length - 1, sliceId, status: slice.status
  })
  const recorded = isPlainObject(read.record?.p4?.attribution) ? read.record.p4.attribution : null
  if (recorded === null) {
    fail(`${sliceId} 最后一次检查没有记下 P4 归属：这次不能复用它的证据，请重新 check`)
  }
  const moduleCl = isPlainObject(module?.cls?.[slice.workspace]) ? module.cls[slice.workspace] : null
  const recordedChanges = Array.isArray(read.record?.p4?.changes) ? read.record.p4.changes : []
  const fresh = await readP4Attribution({
    workspace,
    settings: p4Settings(workspace, context?.p4),
    changes: recordedChanges,
    moduleCl: moduleCl?.number ?? null,
    trusted: context?.p4Trusted ?? {},
    module, workspaceName: slice.workspace, moduleDir,
    agent: context?.exec?.agent ?? null,
    rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
  })
  if (!fresh.ok) {
    fail(`${sliceId} 现在核不上 P4 归属（${fresh.problems.join('；')}）：不能复用上次的证据，请重新 check`)
  }
  const problems = compareP4Attribution(recorded, fresh)
  if (problems.length > 0) {
    fail(`${sliceId} 的 P4 归属和上次检查时不一样了（${problems.join('；')}）：不能复用上次的证据，请重新 check`)
  }
}

/**
 * Re-prove, read-only, that a delivered Slice's P4 delivery is still the one its last check recorded.
 *
 * A per-item P4 revert that was interrupted before it could write its module state leaves no record at
 * all: the Slice still reads delivered or accepted while its work tree is already back and part of its
 * changelist is already un-opened. A later call must not consume such a Slice as an intact delivery, so
 * the server-side attribution is re-read and compared with the last check, and - while the private
 * snapshot of the Slice can still be read - the work tree is compared with that check as well.
 *
 * The user's own submit is the one legitimate way for that attribution to stop holding: the same known
 * changelist answers `submitted` and the opened records it carried are gone. That case is proved as
 * submitted instead of being judged by the pending-only reading, and only while every file the check
 * attributed to the Slice is listed in that changelist's own form. Nothing is written and nothing is
 * repaired here; a Slice that can be proved neither way simply fails.
 * @param moduleDir - absolute module directory
 * @param module - the module document
 * @param slice - the Slice record to re-prove
 * @param context - action context (`p4` / `p4Trusted` are the seams of the isolated exercise)
 * @param options - `{ requireStrict }`; `requireStrict` turns "this call may not take the strict P4
 *   path" into a refusal instead of a silent pass; `tree: false` re-proves the server-side attribution
 *   only, for a caller that advances a Slice which already started and may carry its own legitimate
 *   changes in the work tree; `registrationOnly: true` is the submission-registration mode: it reads
 *   the frozen check record and the explicit pre-registered binding and proves, with
 *   `proveP4SubmittedDelivery`, that the very same pre-registered CL is `submitted` (pending, unknown,
 *   empty or another CL is refused; a missing check record is refused instead of passing silently),
 *   then compares the work tree / isolation with `skipP4Attribution: true` so the pending-only
 *   attribution reading is not required after a real submit
 * @returns {Promise<void>}
 * @throws when the delivery can be proved neither as still pending nor as really submitted
 */
export async function assertP4DeliveryStillIntact(
  moduleDir, module, slice, context = {}, { requireStrict = false, tree = true, registrationOnly = false } = {}
) {
  if (!isPlainObject(slice)) return
  const workspace = workspaceOf(module, slice)
  if (workspace?.vcs !== 'p4') return
  // A Slice that really runs the delivery protocol never falls back to the old P4 path: a caller that
  // requires the strict proof is told so instead of silently passing.
  const refusal = p4StrictRefusal(context, slice, workspace)
  if (refusal !== null) {
    if (requireStrict === true) fail(refusal)
    return
  }
  // The two older generations keep their own path; only a Slice that really runs the delivery protocol
  // is re-proved here.
  if (!strictP4On(context, slice)) return
  const sliceId = String(slice.id ?? '')
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  if (registrationOnly === true) {
    // Registration of a controlled P4 Slice: the frozen check record and the explicit pre-registered
    // binding have to prove that this same pre-registered CL is really submitted. Pending, unknown,
    // empty or another CL is never accepted, and a Slice without any frozen check is refused here
    // rather than falling through to the old changelist-warning branch.
    if (checks.length === 0) {
      fail(`${sliceId} 没有冻结的检查记录：受控 P4 片的提交登记必须用同版检查原件和预登记绑定证明同一 CL 已提交`)
    }
    const read = await readCheckRecord({
      sliceDir: join(moduleDir, sliceId), check: checks[checks.length - 1], index: checks.length - 1,
      sliceId, status: slice.status
    })
    const recorded = isPlainObject(read.record?.p4?.attribution) ? read.record.p4.attribution : null
    const bindingProblems = submittedRegistrationBindingProblems({ module, workspaceName: slice.workspace, recorded })
    if (bindingProblems.length > 0) {
      fail(`${sliceId} 的 P4 提交登记核不上冻结检查原件与预登记绑定（${bindingProblems.join('；')}）：`
        + '这次不能把它当成已提交，请重新 check 或先和用户核对现场')
    }
    const proven = await proveP4SubmittedDelivery({
      workspace,
      settings: p4Settings(workspace, context?.p4),
      recorded,
      trusted: context?.p4Trusted ?? {},
      module, workspaceName: slice.workspace, moduleDir,
      agent: context?.exec?.agent ?? null,
      rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
    })
    if (!proven.ok) {
      fail(`${sliceId} 不能按已提交证明登记（${proven.problems.join('；')}）：`
        + '这次不能把它当成已提交，请先和用户核对现场或重新 check')
    }
    if (tree === false) return
    const base = slice.snapshots?.base
    if (typeof base === 'string' && base !== '' && !isPlainObject(slice.commit)) {
      await assertTreeMatchesLastCheck(moduleDir, module, slice, context, { skipP4Attribution: true })
    }
    return
  }
  if (checks.length === 0) return
  let pendingError = null
  try {
    await assertP4AttributionStillHolds({ moduleDir, module, slice, sliceId, workspace, context })
  } catch (error) {
    pendingError = error
  }
  if (pendingError !== null) {
    const read = await readCheckRecord({
      sliceDir: join(moduleDir, sliceId), check: checks[checks.length - 1], index: checks.length - 1,
      sliceId, status: slice.status
    })
    const recorded = isPlainObject(read.record?.p4?.attribution) ? read.record.p4.attribution : null
    const proven = await proveP4SubmittedDelivery({
      workspace,
      settings: p4Settings(workspace, context?.p4),
      recorded,
      trusted: context?.p4Trusted ?? {},
      module, workspaceName: slice.workspace, moduleDir,
      agent: context?.exec?.agent ?? null,
      rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
    })
    if (!proven.ok) {
      fail(`${sliceId} 的 P4 归属和上次检查时不一样了（${String(pendingError?.message ?? pendingError)}），`
        + `也不能按已提交判断（${proven.problems.join('；')}）：这次不能把它当成完好的交付，请重新 check 或先和用户核对现场`)
    }
  }
  // A caller that advances a Slice which already started passes `tree: false`: that Slice's own
  // legitimate changes are in the work tree by now, so demanding the whole tree of the dependency to be
  // unchanged would stop work that is not an incident of the dependency.
  if (tree === false) return
  // A registered submission deletes the private snapshot refs on purpose, so the work tree is only
  // compared while the Slice has not been registered yet.
  const base = slice.snapshots?.base
  if (typeof base === 'string' && base !== '' && !isPlainObject(slice.commit)) {
    await assertTreeMatchesLastCheck(moduleDir, module, slice, context, {
      skipP4Attribution: pendingError !== null
    })
  }
}

/**
 * Re-prove, read-only, that every delivered dependency of one Slice is still the delivery its last check
 * recorded, for an action that advances a Slice which already started.
 *
 * `slice-start` proves this before it opens a new Slice, but a Slice that is already under way never
 * passes `slice-start` again: `design-confirm` and every later advancing action go through the shared
 * entrance gate instead. A per-item P4 revert that was interrupted before it could write its module
 * state leaves no record at all, so the dependency still reads delivered or accepted while its content
 * is already back and part of its changelist is already un-opened.
 *
 * The work tree is deliberately not compared here: a Slice that already started may carry its own
 * legitimate changes in the work tree, and demanding the whole tree of the dependency to be unchanged
 * would stop that work for something that is not an incident of the dependency. The two older
 * generations keep their own path and are not touched by this. Nothing is written here.
 * @param moduleDir - absolute module directory
 * @param module - the module document the caller just read
 * @param sliceId - the Slice that is about to advance
 * @param context - action context (`p4` / `p4Trusted` are the seams of the isolated exercise)
 * @returns {Promise<void>}
 * @throws when a delivered dependency can be proved neither as still pending nor as really submitted
 */
export async function assertDispatchDependenciesIntact(moduleDir, module, sliceId, context = {}) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) return
  // A strict revert journal that is unsettled or in conflict blocks this Slice itself and every
  // downstream Slice consuming its delivery, whatever the status still says and before any dependency
  // waiver rule. The shared judgment only reads the fixed active-slot journal; nothing is written here.
  const journalProblem = await revertJournalGateProblemOf({
    moduleDir, module, slice, sliceId, dependencies: true
  })
  if (journalProblem !== null) fail(journalProblem)
  // A Slice that received its design but never confirmed it cannot carry implementation changes of
  // its own yet, so every dependency still has to be the delivery its last check recorded: a per-item
  // revert interrupted before its first server command leaves no record at all, and re-proving only
  // the server-side attribution would let such a downstream take a baseline from a work tree that
  // already went back. Once the Slice is under way the tree is deliberately not compared: its own
  // legitimate changes are in it by then.
  const tree = String(slice.status ?? '') === 'designed'
  for (const id of (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])) {
    const dependency = slices.find((item) => item?.id === id)
    if (!isPlainObject(dependency) || !DELIVERED_STATUSES.includes(dependency.status)) continue
    try {
      await assertP4DeliveryStillIntact(moduleDir, module, dependency, context, {
        requireStrict: true, tree
      })
    } catch (error) {
      const reason = String(error?.message ?? error).replace(PREFIX, '')
      fail(`${sliceId} 依赖的 ${id} 现在不能当已交付的依赖（${reason}）：`
        + '先 status 核对现场，和用户商量后再决定这一片要不要继续')
    }
  }
}

export async function assertTreeMatchesLastCheck(moduleDir, module, slice, context = {}, { skipP4Attribution = false } = {}) {
  const sliceId = String(slice?.id ?? '')
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null) fail(`${sliceId} 还没有检查记录，先 check`)
  const workspace = workspaceOf(module, slice)
  const root = workspace.root
  const p4Refusal = p4StrictRefusal(context, slice, workspace)
  if (p4Refusal !== null) fail(p4Refusal)
  // A P4 workspace is re-proved on the server before the work tree is compared: a candidate whose
  // changelist, mapping or identity moved may not be reused, whatever the private snapshot says.
  if (workspace.vcs === 'p4' && strictP4On(context, slice) && skipP4Attribution !== true) {
    await assertP4AttributionStillHolds({ moduleDir, module, slice, sliceId, workspace, context })
  }
  const productRule = await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
  const excludes = productRule.excludes
  // Every reader of a check (review, report, evidence) goes through here, so the product repository is
  // asked the same question again: a module directory that lost its ignore rule or reached the product
  // index or commit since the check makes the tree comparison meaningless.
  const isolation = await productIsolationOf({ workspace, excludes, context, slice })
  if (isolation.problem !== null) {
    fail(`${sliceId} 现在不能复核这次检查：${isolation.problem}。请先修好再继续`)
  }
  // A check without a baseline (a baseline stage the user skipped) recorded source fingerprints instead of a
  // snapshot commit, because there is no baseline tree to compare with. The only honest comparison is
  // the bytes the material was read from; a record with no fingerprints can prove nothing and is
  // refused instead of being presented as a match.
  if (lastCheck.unbased === true
    || (lastCheck.skipped === true && (typeof lastCheck.commit !== 'string' || lastCheck.commit === ''))) {
    const fingerprints = isPlainObject(lastCheck.fileSha256) ? lastCheck.fileSha256 : null
    if (fingerprints === null || Object.keys(fingerprints).length === 0) {
      fail(`${sliceId} 这次检查没有基线也没有登记源码指纹，复核不了工作区还是不是检查时的样子；请重新 check`)
    }
    // The comparison also notices a new changed file inside the range: a file that was not part of the
    // recorded material at all is the same kind of "the work tree moved" as a changed byte.
    const compared = await compareRecordedFingerprints({
      root,
      fingerprints,
      workspace,
      scope: Array.isArray(slice.scope) ? slice.scope : [],
      context
    })
    if (compared.changed.length > 0 || compared.missing.length > 0 || compared.added.length > 0) {
      const names = [...compared.changed, ...compared.missing, ...compared.added].slice(0, 5).join('、')
      const moved = new Error(`${PREFIX}${sliceId} 在检查之后源码又变了（${names}），请重新 check 或让 Tasker 重交`)
      moved.code = TREE_MOVED_CODE
      throw moved
    }
    return
  }
  const base = slice.snapshots?.base
  if (typeof base !== 'string' || base === '') fail(`${sliceId} 还没有基线，先 design-confirm`)
  const { gitDir } = await snapshotContext(moduleDir, module, slice, sliceId, productRule)
  // Both trees have to be free of module content before the comparison means anything: a tree that was
  // taken while a module directory was still recorded as product would compare equal and let the review
  // read bytes that never belonged to the product.
  await assertTreeWithoutProtected({ gitDir, commit: base, excludes, where: `${sliceId} 的基线` })
  await assertTreeWithoutProtected({ gitDir, commit: lastCheck.commit, excludes, where: `${sliceId} 最后一次检查的快照` })
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  const paths = [...new Set([...scope, ...(Array.isArray(lastCheck.filesTouched) ? lastCheck.filesTouched : [])])]
  await assertNoProtectedInput(paths, productRule, root, `${sliceId} 的范围和交付清单`)
  const options = snapshotOptions(workspace, paths, { excludes })
  const tree = await currentTree({
    gitDir, workTree: root, sliceId, paths: options.paths, ignoreRules: options.ignoreRules, excludes: options.excludes, base,
    vcs: workspace.vcs, message: `${sliceId} 当前工作区快照（复核用）`
  })
  const checkedTree = await treeOf(gitDir, lastCheck.commit)
  if (tree !== checkedTree) {
    // The comparison ran and came out different, so this one really is a moved tree.
    const moved = new Error(`${PREFIX}${sliceId} 在检查之后工作区又变了，请让 Tasker 重新交一次，再调用 check`)
    moved.code = TREE_MOVED_CODE
    throw moved
  }
}

/**
 * Read the optional `userOwned` parameter: paths the user confirmed as their own changes outside
 * the scope. A quote is required whenever the parameter is present.
 */
function userOwnedInput(params) {
  const value = params?.userOwned
  if (value === undefined || value === null) return { paths: [], quote: null }
  if (!Array.isArray(value) || value.length === 0) fail('参数 userOwned 必须是非空字符串数组')
  const paths = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') fail('参数 userOwned 里每一项都必须是非空字符串')
    if (!isSafeRelative(item)) fail(`参数 userOwned 里有不安全的工作区相对路径：${item}`)
    if (!paths.includes(item)) paths.push(item)
  }
  return { paths, quote: requireText(params, 'userQuote', 'userQuote（给了 userOwned 时必填）') }
}

/** Keep a board failure as a warning; the module document is the state source. */
async function boardResultOf(factory) {
  try {
    const value = await factory()
    return { board: value?.board ?? null, warning: value?.warning ?? null }
  } catch (error) {
    return {
      board: null,
      warning: `任务板这次没接上（${reasonOf(error)}）；任务还能继续，修好后重新调用会再补任务`
    }
  }
}

/** One summary of what the design says, shown to the Lead. */
function designSummary(module, slice, design, asOf) {
  const risk = { low: '低', medium: '中', high: '高' }[design.risk] ?? design.risk
  const questions = Array.isArray(design.questions) ? design.questions : []
  const lines = [
    `${String(slice.id)} 的设计稿已经收下（契约版本：截至 ${String(asOf ?? module?.contract?.asOf ?? '还没有决定')}）。`,
    `侧重：${design.focus}（${design.focusReason}）。`,
    `风险等级：${risk}。`,
    `范围：${design.scope.join('、')}。`
  ]
  if (questions.length === 0) {
    lines.push('设计稿没有需要你决定的问题。')
  } else {
    lines.push(`设计稿列出了 ${questions.length} 个需要你决定的问题：`)
    questions.forEach((question, index) => {
      const suggestion = typeof question.suggestion === 'string' && question.suggestion !== ''
        ? `；建议：${question.suggestion}`
        : ''
      lines.push(`${index + 1}. ${String(question.text)}${suggestion}`)
    })
  }
  if (hasRequirements(design)) {
    // The Lead confirms these one by one with the user, so the numbered list, the hard part of each one
    // and the places that are frozen are named here instead of only living in the JSON file.
    const requirements = design.requirements
    const partCount = designPartTextsOf(design).length
    lines.push(`设计稿把 ${requirements.length} 条关键要求编了号，确认前请逐条和用户过一遍：`)
    for (const requirement of requirements) {
      const forbidden = neverOf(requirement)
      const never = forbidden === '' ? '' : `；不能出现：${forbidden}`
      const part = partCount > 1 ? `第 ${requirement.part ?? '?'} 段：` : ''
      lines.push(`- ${requirement.id} ${part}当${requirement.when}时，结果是${requirement.expected}${never}`)
      const frozen = Array.isArray(requirement.frozen) ? requirement.frozen : []
      if (frozen.length > 0) {
        const shown = frozen.map((item) => (typeof item?.path === 'string' ? `\`${item.path}\`` : String(item?.boundary ?? '')))
        lines.push(`  不能动的：${shown.join('；')}`)
      }
      const clue = requirement.landing?.entry ?? requirement.landing?.reuse
      if (isPlainObject(clue)) {
        lines.push(`  落点线索：\`${String(clue.path ?? '')}\`${Number.isSafeInteger(clue.startLine) ? ` 第 ${clue.startLine} 行起` : ''}`)
      }
    }
  }
  return lines
}

/** The largest file an automatic excerpt is read from. */
const EXCERPT_FILE_LIMIT = 64 * 1024
/** How many explicit reuse points are looked at for the whole Slice. */
const EXCERPT_CANDIDATE_LIMIT = 8
/** How many automatic excerpts are kept for the whole Slice, and how big one may be. */
const EXCERPT_TOTAL_LIMIT = 2
const EXCERPT_LINE_LIMIT = 16
const EXCERPT_TEXT_LIMIT = 2 * 1024

/**
 * Read the lines one design reference points at, or null when that range is not usable as a quote.
 *
 * A range that is longer than the excerpt limits is not cut down: a quote that only shows part of what
 * the Designer pointed at would read like a different example.
 * @param root - work tree the path is relative to
 * @param point - `{ path, startLine, endLine }` of the reference
 * @returns the quoted text, or null
 */
async function excerptOf(root, point) {
  if (!Number.isSafeInteger(point?.startLine) || !Number.isSafeInteger(point?.endLine)) return null
  // The place is resolved with this platform's own separators, so a file name that really contains a
  // backslash is not turned into a directory on the way.
  const place = await realPlaceOf(root, point.path)
  if (place === null) return null
  // A link or junction that leaves the work tree is not followed: a quote has to show bytes of this
  // workspace, not of wherever the link points.
  if (!place.exists || place.kind !== 'file' || !placeIsWithin(place.real, place.rootReal ?? root)) return null
  const real = place.real
  const info = await stat(real).catch(() => null)
  if (info === null || !info.isFile() || info.size > EXCERPT_FILE_LIMIT) return null
  // The size was read before the file was opened, so the limit is also enforced on the bytes that are
  // really read: a file that grew in between is refused instead of being read to the end.
  let bytes
  try {
    const handle = await open(real, 'r')
    try {
      const buffer = Buffer.alloc(EXCERPT_FILE_LIMIT + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      bytes = buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
  if (bytes.length > EXCERPT_FILE_LIMIT || bytes.includes(0)) return null
  let text
  try {
    // Strict decoding: a file that is not valid UTF-8 is refused instead of being quoted with replacement
    // characters that never stood in it.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  // A closing newline does not start another line, so the last real line stays the last one.
  const lines = text.replace(/\r?\n$/, '').split('\n')
  const start = point.startLine - 1
  const end = point.endLine
  if (start < 0 || end < start + 1 || start >= lines.length) return null
  // A range that runs past the end of the file is not shortened into a quote nobody wrote.
  if (end > lines.length) return null
  if (end - start > EXCERPT_LINE_LIMIT) return null
  const quote = lines.slice(start, end).join('\n')
  if (quote.trim() === '') return null
  if (Buffer.byteLength(quote, 'utf8') > EXCERPT_TEXT_LIMIT) return null
  return quote
}

/**
 * The ready-made examples the Tasker is shown, picked once when the design is confirmed.
 *
 * A requirement that names its own example keeps exactly that one: an automatic pick never replaces a
 * place the Designer chose, and the reference alone is worth showing even when no quote can be read.
 * Only a requirement without its own example tries its `reuse` point, and only with an explicit line
 * range in a plain, small file of this work tree. Nothing here guesses by name or walks a directory.
 * @param options - `{ requirements, root }`
 * @returns `[{ id, path, note, startLine, endLine, text }]`
 */
async function collectRequirementExamples({ requirements, root }) {
  const list = Array.isArray(requirements) ? requirements : []
  const chosen = []
  let candidates = 0
  let quoted = 0
  for (const requirement of list) {
    const explicit = Array.isArray(requirement?.examples) ? requirement.examples : []
    if (explicit.length > 0) {
      // A place the Designer chose is kept as it is: an automatic pick never replaces it, and the
      // reference alone is worth showing even when no quote can be read from it.
      for (const example of explicit) {
        chosen.push({
          id: String(requirement.id ?? ''),
          path: example.path,
          note: example.note,
          startLine: example.startLine ?? null,
          endLine: example.endLine ?? null,
          text: ''
        })
      }
      continue
    }
    if (quoted >= EXCERPT_TOTAL_LIMIT) continue
    const reuse = requirement?.landing?.reuse
    if (!isPlainObject(reuse)) continue
    if (!Number.isSafeInteger(reuse.startLine) || !Number.isSafeInteger(reuse.endLine)) continue
    if (reuse.endLine < reuse.startLine) continue
    candidates += 1
    if (candidates > EXCERPT_CANDIDATE_LIMIT) break
    const text = await excerptOf(root, reuse)
    if (text === null) continue
    chosen.push({
      id: String(requirement.id ?? ''),
      path: reuse.path,
      note: '',
      startLine: reuse.startLine,
      endLine: reuse.endLine,
      text
    })
    quoted += 1
  }
  return chosen
}

/**
 * The `-c` flags a snapshot read uses. They are repeated here instead of imported because this Slice may
 * not change `snapshot-git.js`, and the reader below is the one place that has to name them itself.
 */
const SNAPSHOT_READ_ARGS = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.whitespace=cr-at-eol',
  '-c', 'core.fsmonitor=false'
]

/**
 * Read one file of a snapshot commit by the exact name Git reported.
 *
 * The shared reader folds separators, which would ask for the wrong object when a POSIX file name really
 * contains a backslash. Here the name goes through unchanged wherever a backslash is a character of the
 * name, and only a platform that uses it as a separator folds it.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id
 * @param path - the path as Git reported it
 * @returns the file text (latin1), or null when the commit has no such file
 */
async function readSnapshotEntry(gitDir, commit, path) {
  const name = String(path ?? '')
  if (name === '') return null
  if (process.platform === 'win32' || !name.includes('\\')) return readSnapshotFile(gitDir, commit, name)
  let outcome = null
  try {
    outcome = await runGit(
      [...SNAPSHOT_READ_ARGS, `--git-dir=${toSlash(gitDir)}`, 'cat-file', 'blob', `${commit}:${name}`],
      { allowExitCodes: [0, 1, 128] }
    )
  } catch {
    return null
  }
  if (outcome?.code !== 0) return null
  return String(outcome.stdout ?? '')
}

/** One path segment list in the spelling this platform really separates on. */
function placeSegmentsOf(relativePath) {
  const text = String(relativePath ?? '')
  const folded = process.platform === 'win32' ? text.replace(/\\/g, '/') : text
  return folded.split('/').filter((part) => part !== '' && part !== '.')
}

/**
 * Resolve one relative place to its real absolute path without ever re-spelling a file name.
 *
 * The shared probe folds separators everywhere, which turns a POSIX file name that really contains a
 * backslash into a different place. Here only a platform that uses a backslash as its separator folds it,
 * so a literal backslash stays part of the name. A place that is gone keeps the real path of its nearest
 * existing parent plus the names that are missing, so a deleted file can still be compared.
 * @param root - work tree root
 * @param relativePath - the spelling Git reported, or the one a design wrote
 * @returns `{ real, exists, kind, dev, ino }`, or null when even the root cannot be resolved
 */
async function realPlaceOf(root, relativePath) {
  const segments = placeSegmentsOf(relativePath)
  let current = await realpath(String(root ?? '')).catch(() => null)
  if (current === null) return null
  // The root as it really is on disk: a workspace mounted through a link still has every place inside it.
  const rootReal = current
  let index = 0
  for (; index < segments.length; index += 1) {
    const next = join(current, segments[index])
    const info = await lstat(next).catch(() => null)
    if (info === null) break
    const resolved = await realpath(next).catch(() => null)
    if (resolved === null) break
    current = resolved
  }
  const missing = segments.slice(index)
  if (missing.length > 0) {
    return { real: join(current, ...missing), rootReal, exists: false, kind: '', dev: null, ino: null }
  }
  const info = await stat(current).catch(() => null)
  return {
    real: current,
    rootReal,
    exists: info !== null,
    kind: info === null ? '' : (info.isDirectory() ? 'directory' : (info.isFile() ? 'file' : '')),
    dev: info === null ? null : Number(info.dev),
    ino: info === null ? null : Number(info.ino)
  }
}

/** Whether one absolute place is the other or lies below it, whole path segments only. */
function placeIsWithin(child, parent) {
  // Both sides are absolute real paths, so their separators are the platform's own and are folded before
  // the segments are compared.
  const inner = spaceKeyOf(foldWrittenPath(String(child ?? '')))
  const outer = spaceKeyOf(foldWrittenPath(String(parent ?? '')))
  if (inner === '' || outer === '') return false
  return pathWithin(inner, outer)
}

/**
 * The shared de-duplication key of one place, so one round never asks about the same place twice.
 * @param place - `{ real, dev, ino }` of a place, or null
 * @returns a key that is equal exactly when the place is provably the same
 */
function placeCacheKeyOf(place) {
  if (place === null) return ''
  if (Number.isFinite(place.dev) && Number.isFinite(place.ino)) return `obj:${place.dev}:${place.ino}`
  return `path:${spaceKeyOf(foldWrittenPath(place.real))}`
}

/**
 * Refuse the paths of the new fields that may not be used at all.
 *
 * These are the rules the feature promised for its own fields: the spelling is read with this platform's
 * separators, and the real place it resolves to has to stay inside the work tree and outside every module
 * directory. The old `scope` rules keep their own behaviour and are not touched here.
 * @param paths - the paths a design wrote
 * @param rule - the product path rule of this workspace
 * @param root - work tree root
 * @param where - name used in the sentence
 * @returns {Promise<void>}
 * @throws when one of the paths may not be used
 */
async function assertFieldPathsAllowed(paths, rule, root, where) {
  const list = Array.isArray(paths) ? paths : []
  if (list.length === 0) return
  const hits = []
  for (const path of list) {
    const problem = await fieldPathProblemOf(path, rule, root)
    if (problem !== null) hits.push(`${path}（${problem}）`)
  }
  if (hits.length === 0) return
  fail(`${where} 里有不能用的路径：${hits.slice(0, 5).join('、')}`
    + `${hits.length > 5 ? ` 等 ${hits.length} 个` : ''}；`
    + '模块自己的文件和仓库外的位置既不能当线索，也不能当范例。')
}

/**
 * Why a path written in a new field may not be used at all.
 *
 * The rules here are the ones this feature promised: the spelling may not reach a module directory of the
 * product repository, and the real place it resolves to (a link or a junction included) has to stay inside
 * the work tree and outside every module directory. Nothing is read to answer this.
 * @param path - the spelling a design or a delivery wrote
 * @param rule - the product path rule of this workspace
 * @param root - work tree root
 * @returns a sentence, or null when the place is usable
 */
async function fieldPathProblemOf(path, rule, root) {
  const written = foldWrittenPath(String(path ?? ''))
  if (written === '') return '是空路径'
  const excludes = Array.isArray(rule?.excludes) ? rule.excludes : []
  for (const excluded of excludes) {
    const dir = spaceKeyOf(foldWrittenPath(String(excluded ?? '')))
    if (dir !== '' && pathWithin(spaceKeyOf(written), dir)) return '指到了模块目录'
  }
  const place = await realPlaceOf(root, written)
  if (place === null) return '无法判断真实位置'
  if (!placeIsWithin(place.real, place.rootReal ?? root)) return '指到了工作区外'
  const modules = Array.isArray(rule?.modules) ? rule.modules : []
  if (modules.some((module) => typeof module?.dir === 'string' && module.dir !== ''
    && placeIsWithin(place.real, module.dir))) return '指到了模块目录'
  return null
}

/**
 * The conflict records a delivery attached, kept only in the form a person may see.
 *
 * Every record passes the same path rules the new fields use, and an unusable record becomes a sentence
 * instead of a place. Nothing here reads a file, and nothing here can stop a step: the records are the
 * Lead's material, so the stop the delivery asked for keeps working exactly as before.
 * @param options - `{ value, ids, rule, root }`
 * @returns `{ conflicts, problems }`
 */
async function reviewedConflictsOf({ value, ids, rule, root }) {
  const normalized = normalizeDesignConflicts(value, { ids })
  const conflicts = []
  const problems = [...normalized.problems]
  for (const item of normalized.conflicts) {
    if (typeof item.path !== 'string') {
      conflicts.push(item)
      continue
    }
    const problem = await fieldPathProblemOf(item.path, rule, root)
    if (problem !== null) {
      problems.push(`${item.id} 的冲突记录 ${problem}（${item.path}），已经忽略`)
      continue
    }
    conflicts.push(item)
  }
  return { conflicts, problems }
}

/**
 * The entry types of a set of snapshot paths, asked once per snapshot.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id
 * @param paths - the paths as Git spelled them
 * @returns a Map from each path the snapshot answers to its mode
 */
async function snapshotEntryModesOf(gitDir, commit, paths) {
  const wanted = [...new Set((Array.isArray(paths) ? paths : [])
    .filter((path) => typeof path === 'string' && path !== ''))]
  if (wanted.length === 0) return { modes: new Map(), answered: true }
  let outcome = null
  try {
    outcome = await runGit([
      ...SNAPSHOT_READ_ARGS, '--literal-pathspecs', `--git-dir=${toSlash(gitDir)}`,
      'ls-tree', '-z', commit, '--', ...wanted
    ], { allowExitCodes: [0, 128] })
  } catch {
    return { modes: new Map(), answered: false }
  }
  const modes = new Map()
  // A query that did not answer is not the same as an empty answer: the caller may not read a body on the
  // strength of a question the snapshot never answered.
  if (outcome?.code !== 0) return { modes, answered: false }
  for (const record of String(outcome.stdout ?? '').split('\u0000')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    modes.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[0])
  }
  return { modes, answered: true }
}

/**
 * The digest of a delivery file's value, so the same answer is recognised however its bytes are formatted.
 * @param bytes - the delivery file bytes
 * @returns the sha256 of the canonical JSON text, or '' when the file is not JSON
 */
function deliveryValueDigestOf(bytes) {
  let value = null
  try {
    value = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes ?? ''))
  } catch {
    return ''
  }
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * The identity of one place in the work tree:
 A place that is gone keeps the real path of its nearest existing parent plus the
 * name that is missing, so a deleted file can still be matched against what was frozen.
 * @param root - work tree root
 * @param relativePath - the path, in the spelling Git reported for a change or the design wrote for a watch
 * @returns `{ real, kind, dev, ino }`, or null when even that cannot be judged
 */
async function placeIdentityOf(root, relativePath) {
  const place = await realPlaceOf(root, relativePath)
  if (place === null) return null
  const kind = place.kind === 'directory' ? 'directory' : (place.kind === 'file' ? 'file' : '')
  return { real: place.real, kind, dev: place.dev, ino: place.ino }
}

/**
 * The frozen places one Slice watches from now on.
 *
 * They are recorded once, when the design is confirmed, with the identity they have at that moment: a
 * later check compares against this record, so a second spelling of the same file, a case alias or a
 * deleted and re-added file can all be judged instead of being compared as plain text.
 * @param options - `{ requirements, root }`
 * @returns `[{ id, path, key, real, kind, dev, ino }]`
 */
async function frozenWatchOf({ requirements, root }) {
  const watches = []
  const seen = new Set()
  for (const entry of frozenPathsOf(requirements)) {
    const place = await realPlaceOf(root, entry.path)
    // Two spellings of the same object are one watch; two names the platform can hold apart stay two,
    // whatever their case, so nothing is merged by lowercasing text here.
    const cacheKey = placeCacheKeyOf(place)
    if (cacheKey !== '' && seen.has(cacheKey)) continue
    if (cacheKey !== '') seen.add(cacheKey)
    const identity = place === null ? null : { real: place.real, kind: place.kind, dev: place.dev, ino: place.ino }
    watches.push({
      id: entry.id,
      path: entry.path,
      key: spaceKeyOf(entry.path),
      real: identity?.real ?? '',
      kind: identity !== null && identity.kind === 'file' ? 'file' : (identity !== null && identity.kind === 'directory' ? 'dir' : 'unknown'),
      dev: identity?.dev ?? null,
      ino: identity?.ino ?? null
    })
  }
  return watches
}

/**
 * Every path this check really changed, with the identity of the place.
 *
 * The spelling is the one Git reported: it is never re-spelled, so two POSIX names that differ in case or
 * in a literal backslash stay two different places.
 * @param options - `{ gitDir, base, commit, root }`
 * @returns `[{ path, status, key, real, dev, ino }]`
 */
async function changeIdentitiesOf({ gitDir, base, commit, root }) {
  const changed = await changedFiles(gitDir, base, commit)
  const list = []
  for (const item of Array.isArray(changed) ? changed : []) {
    const path = String(item?.path ?? '')
    if (path === '') continue
    const identity = await placeIdentityOf(root, path)
    list.push({
      path,
      status: String(item?.status ?? ''),
      key: spaceKeyOf(path),
      real: identity?.real ?? '',
      dev: identity?.dev ?? null,
      ino: identity?.ino ?? null
    })
  }
  return list
}

/**
 * The diagram standard the Designer has to read. The setting is a path, not content, so it is
 * resolved exactly like every other document path: the shipped file when the setting is empty, and the
 * resolved file when it is not. The resolved record goes straight into the task book, so a configured
 * file replaces the default and a file that is not there is named instead of quietly dropped.
 * @param context - action context, needs `config` and `pluginRoot`
 * @returns `{ path, exists, source, warning? }` from `resolveDocPath`
 */
async function diagramStandardOf(context) {
  const pluginRoot = String(context?.pluginRoot ?? '')
  return resolveDocPath(context?.config?.modules?.diagrams?.standardPath, {
    defaultPath: 'docs/diagrams/standard.md',
    pluginRoot,
    // The old directory has to be named here as well: without it a relative setting that is not under
    // the plugin root has no fallback to look up, and a missing file must not throw.
    legacyBase: join(pluginRoot, 'skills', 'slice-pipeline')
  })
}

/**
 * End this Slice's design waiver without erasing it. The old record moves into `waiverHistory`, so the
 * earlier round stays auditable, and `waiver` is cleared, so every surface reads the Slice as designed
 * by an agent again. Both the built-in and the external Designer paths call this: a dispatch is a real
 * design step whether the child runs inside this session or on a CLI.
 * @param target - the mutable Slice draft of a module update
 */
function archiveSliceWaiver(target) {
  if (!isPlainObject(target?.waiver)) return
  target.waiverHistory = [
    ...(Array.isArray(target.waiverHistory) ? target.waiverHistory : []),
    target.waiver
  ]
  target.waiver = null
}

/** The heading the alignment table wears inside `text`, one per branch of `slice-start`. */
const ALIGNMENT_HEADING = {
  designer: '本片六个类别的对齐情况（派 Designer 之前先把这张表拿给用户看）：',
  waived: '本片六个类别的对齐情况（没有 Designer 要派，填设计模板之前先把这张表拿给用户看）：',
  preview: '本片六个类别的对齐情况（预览，先把这张表拿给用户看）：'
}

/**
 * The line that names the decisions no alignment row shows. They are kept in the answer so the Lead can
 * tell "nothing was discussed" from "discussed, but not under a kind the table counts".
 * @param unclassified - the `unclassified` field of `decisionAlignmentOf`
 * @returns the sentence, or '' when every decision falls under a row
 */
function unclassifiedTextOf(unclassified) {
  const other = Array.isArray(unclassified?.other) ? unclassified.other : []
  const none = Array.isArray(unclassified?.none) ? unclassified.none : []
  const counts = [
    ...(other.length === 0 ? [] : [`other ${other.length} 条（${other.join('、')}）`]),
    ...(none.length === 0 ? [] : [`没有分类 ${none.length} 条（${none.join('、')}）`])
  ]
  if (counts.length === 0) return ''
  return `另有 ${counts.join('，')}：它们不算覆盖，也不进上面的表。`
}

/**
 * The alignment block that goes into the `text` of a `slice-start` answer.
 *
 * The host projects an answer to the model content of `render`, which only carries `text`, so the table
 * has to be inside `text` as well: a structured `alignmentTable` field never reaches the Lead. The
 * missing-kind sentence names the next step of this branch, because a waived Slice has no Designer.
 * @param report - the `alignmentReportOf` result
 * @param options - `{ scene }`: `designer` (the default), `waived` or `preview`
 * @returns the lines: heading, the six-row table, the records that never count, the gap sentence
 */
function alignmentTextLines(report, { scene = 'designer' } = {}) {
  const alignment = report?.alignment ?? {}
  const note = report?.skipped === true ? '' : missingAlignmentTextOf(alignment.missing, { scene })
  const unclassified = unclassifiedTextOf(alignment.unclassified)
  return [
    ALIGNMENT_HEADING[scene] ?? ALIGNMENT_HEADING.designer,
    ...String(report?.table ?? '').split('\n'),
    ...(unclassified === '' ? [] : [unclassified]),
    ...(report?.skipped === true
      ? ['用户跳过了对齐阶段：上面缺的类别不要求补齐，也不会为它们把这一步停下来。']
      : (note === '' ? [] : [note]))
  ]
}

/**
 * The alignment every successful `slice-start` answer carries: which decision kinds this Slice
 * already covers, which required kinds it still lacks, and the table the Lead shows the user. A gap
 * never blocks the start; it sets `needsUser` and adds one sentence, because the design is only worth
 * dispatching once the user has confirmed the missing kinds.
 * @param module - the module document
 * @param sliceId - the Slice id
 * @returns `{ alignment, table, fields }`: `fields` goes into the action result, the other two render
 *   the `text` block
 */
function alignmentReportOf(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : []).find((item) => item?.id === sliceId) ?? null
  const alignment = decisionAlignmentOf(module, sliceId)
  const table = alignmentTableOf(module, sliceId)
  // The user may skip the alignment stage: the table is still shown (so the Lead knows what was agreed),
  // but a missing kind is then a fact to report, not a question that holds the start back. A module-level
  // alignment rule is spent as soon as it is registered, so the history record is the answer here.
  const skipped = skips(module, slice, 'alignment')
    || skipHistory(module, slice).some((record) => record?.stage === 'alignment' && record?.revokedAt === null)
  return {
    alignment,
    table,
    skipped,
    fields: {
      alignment,
      alignmentTable: table,
      ...(skipped ? { alignmentSkipped: true } : {}),
      ...(alignment.missing.length === 0 || skipped ? {} : { needsUser: true })
    }
  }
}

/**
 * The read-only `slice-start`: the alignment block and nothing else. No task book is written, no Slice
 * changes state, no dispatch is counted and no task board is taken, so the Lead can show the table,
 * collect the missing kinds with `decide` and only then start the Slice for real.
 * @param options - `{ slice, sliceId, report, context }`
 * @returns the preview answer: the same alignment fields a real start carries, every dispatch artifact
 *   null, and `preview: true`
 */
function previewSliceStart({ slice, sliceId, report, context }) {
  const missing = Array.isArray(report?.alignment?.missing) ? report.alignment.missing : []
  const lines = [
    `${sliceId}「${String(slice?.title ?? '')}」的对齐预览：这次只算对齐情况，没有写任务书、没有改 Slice 状态、没有占派发次数。`,
    ...alignmentTextLines(report, { scene: 'preview' }),
    ...(report?.skipped === true
      ? ['下一步：对齐阶段已被跳过，不要求补齐；把这张表给用户看过后，不带 preview 调一次 slice-start 正式开工。']
      : (missing.length === 0
        ? ['下一步：把这张表拿给用户确认，确认后不带 preview 调一次 slice-start 正式开工。']
        : [`kind 依次填：${missing.join('、')}；不要自己补，也不要用 other 凑覆盖。`]))
  ]
  return {
    ok: true,
    preview: true,
    action: 'slice-start',
    sliceId,
    board: null,
    designTaskId: null,
    taskBookPath: null,
    sha12: null,
    dispatchMessage: null,
    dispatchHint: null,
    handoff: null,
    externalDispatch: null,
    warnings: [],
    convergenceReminderMinutes: convergenceReminderMinutes(context.config),
    ...report.fields,
    text: lines.join('\n')
  }
}

/**
 * Start the design step on an external CLI: build the dispatch directory, take the task board, write
 * the whole-file fingerprinted task book, then publish the dispatch record in one state write.
 *
 * The task book is written before the record, and the record is published under the revision check,
 * so two calls that raced for the same step cannot both come back with a usable dispatch.
 * @param options - `{ moduleDir, module, slice, sliceId, agent, context, dispatch, restate, alignment }`
 * @returns the action result handed to the Lead
 */
async function startExternalDesign({
  moduleDir, module, slice, sliceId, agent, context, dispatch, restate, alignment, mode, overrides = {},
  delivery = null, externalPilot = false, consentGate = null
} = {}) {
  const saved = context.config?.externalAgents?.designer ?? {}
  // The managed workflow tells the external Designer what shape to hand back: a compact A2 JSON, the
  // standard B document pair, or the one-shot Auto decision. An older module keeps the legacy schema.
  const designMode = mode === 'C' || mode === undefined ? null : mode
  const effort = designerEffortFor(module, slice, context.config)
  // The protocol is fixed before the task book is written, exactly like the built-in Designer path.
  const firstReviewFlow = firstStartReviewFlowOf(slice)
  const startReviewFlow = effectiveReviewFlowOf(slice, firstReviewFlow)
  // The external CLI has its own accepted effort levels (AntiGravity has no `max`): the value handed to
  // it and the value recorded beside the dispatch are the same one, so a later ingest re-checks them.
  const externalEffort = externalEffortOf({ cli: saved.cli === 'antigravity' ? 'antigravity' : 'claude', effort })
  const root = workspaceOf(module, slice).root
  const at = currentTime(context)
  const dispatchId = newDispatchId(at)
  const dispatchDir = dispatchDirOf(moduleDir, sliceId, dispatchId)
  const taskBookPath = dispatchTaskBookPathOf(dispatchDir, 'designer')
  const taskBookPaths = { design: taskBookPath }
  const externalSlots = ['design']
  const reuse = isPlainObject(slice.board) && slice.board.callerId === String(agent.id)
  // The external dispatch of a Slice on the delivery protocol is still a controlled dispatch: it gets no
  // fixed board chain, even when the protocol record is installed by this very call (the trusted pilot
  // branch below, not a marker written on the Slice yet).
  const noFixedBoard = delivery !== null || externalPilot === true
  const boardResult = noFixedBoard
    ? { board: null, warning: null }
    : await boardResultOf(() => (reuse
      ? ensureBoard({ teams: context.teams, agent, slice, taskBookPaths, slots: ['design', 'impl'], externalSlots })
      : createChain({ teams: context.teams, agent, slice, taskBookPaths, externalSlots })))
  const board = boardResult.board
  const designTaskId = isPlainObject(board?.tasks?.design) ? board.tasks.design.id : null
  const warnings = []
  if (boardResult.warning !== null) warnings.push(boardResult.warning)
  if (restate && designTaskId !== null) {
    const reopened = await reopenTask({ teams: context.teams, agent, taskId: designTaskId })
    if (reopened.warning !== null) warnings.push(reopened.warning)
  }
  // The diagram standard is a setting, so a resolution warning is a message for the Lead instead of
  // something the child can see: it is carried in the returned `warnings` and in the reminder line.
  const diagrams = await diagramStandardOf(context)
  if (diagrams.warning !== undefined) warnings.push(diagrams.warning)
  // A converted effort level (AntiGravity has no `max`) is a fact the Lead has to see, not a silent change.
  if (externalEffort.note !== '') warnings.push(externalEffort.note)
  const prompt = externalDesignerPrompt({
    module,
    slice,
    pluginRoot: context.pluginRoot,
    sliceDir: sliceDirOf(moduleDir, sliceId),
    codeExtensions: codeExtensionsOf(context.config),
    standardPaths: { diagrams },
    // The design picks the files, so the scope a previous round wrote is the only hint there is; the
    // Designer then gets the language standards of the languages that scope already names.
    profiles: effectiveCodeProfiles(context.config),
    files: Array.isArray(slice?.scope) ? slice.scope : [],
    // A managed mode changes what the book asks for; null keeps the legacy per-Slice design book.
    workflowMode: designMode,
    effort,
    reviewFlow: startReviewFlow,
    deliveryV2: delivery !== null || externalPilot === true
  })
  const written = await writeExternalTaskBook(taskBookPath, prompt)
  const record = {
    dispatchId,
    role: 'designer',
    cli: saved.cli === 'antigravity' ? 'antigravity' : 'claude',
    model: typeof saved.model === 'string' ? saved.model : '',
    taskBookPath: written.path,
    sha12: written.sha12,
    cwd: root,
    outDir: dispatchDir,
    sessionId: String(agent.id),
    contractAsOf: module.contract?.asOf ?? null,
    // The mode and the effort are written down so the ingest asks for the very shape this dispatch
    // asked for, and a book written for one mode can never be read as another mode's delivery.
    designMode,
    effortLevel: externalEffort.effortLevel,
    at,
    ingestedAt: null,
    resultPath: null
  }
  // A timer left by an earlier dispatch of this Slice is dropped once this write really replaced its
  // watch; nothing is arranged here, because an external CLI runs outside the host scheduler.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    if (target.status === 'blocked' && target.blockedReason?.kind === 'split') {
      resolveStop(draft, sliceId, '重新开始设计', at)
    }
    ensureMetricsCapture(target, at)
    if (firstReviewFlow === 2) target.reviewFlow = 2
    // The external design step is a real step of the new protocol: the protocol and its policy are
    // written in the same state write that publishes the dispatch, so a successful start can never
    // silently lose the record the user's authorization was given for.
    if (delivery !== null) target.deliveryV2 = delivery
    // An external Designer is a real design step, so this Slice is not waived any more: the record is
    // kept as history instead of staying in force and being counted as "no Designer was dispatched".
    archiveSliceWaiver(target)
    target.status = 'designing'
    target.blockedReason = null
    if (typeof overrides.focus === 'string') target.focus = overrides.focus
    if (typeof overrides.reviewTier === 'string') target.reviewTier = overrides.reviewTier
    // A pilot external dispatch is measured by the frozen V2 dispatch quota at registration; counting
    // the old per-Slice dispatch as well would charge one dispatch twice.
    if (!externalPilot) countDispatch(target)
    if (board !== null) target.board = board
    target.designDispatch = record
    // The dispatch and the watch are one write: from here on every answer can say how long this
    // Designer has been silent, instead of only the dispatch answer carrying a sentence nobody reads.
    recordDispatchWatch(target, {
      role: 'designer', name: childNameOf({ role: 'designer', id: sliceId, slice }), part: null, round: null, at,
      // Only a pilot external dispatch is owned by the delivery ledger; on the old external path the
      // plain Tasker watch keeps working exactly as it did.
      controlled: externalPilot
    })
    return null
  }, consentGate === null ? undefined : consentGate.optionsOf())
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    const rel = sliceRelPath(sliceDirOf(moduleDir, sliceId), written.path)
    if (rel !== null) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: [{ category: 'externalDispatch', relPath: rel, bytes: writtenTaskBookBytes(prompt, written.sha12, true) }]
      })
    }
  })
  await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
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
    label: `designer-${sliceId.toLowerCase()}`,
    // The external tool's schema asks for the same shape the book does: the compact A2 JSON, the
    // standard B pair, or the one-shot Auto decision. `null` keeps the legacy schema.
    designMode,
    effortLevel: externalEffort.effortLevel
  })
  const parts = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    `已把 ${sliceId}「${slice.title}」${restate ? '重新交给' : '交给'}外部 Designer`
      + `${designTaskId === null ? '' : `（任务 ${designTaskId}）`}。`,
    // The gap and the whole table are named right after the line that says what happened: the Lead has
    // to show this table to the user and confirm the gaps before treating the design that comes back as
    // aligned with what the user wants.
    ...alignmentTextLines(alignment),
    `任务书：${written.path}`,
    `任务书指纹：${written.sha12}`
  ]
  if (warnings.length > 0) parts.push(`提醒：${warnings.join('；')}。`)
  parts.push('', externalArgsText({ cli: record.cli, args }), '', '下一步：设计交回后用 design-ingest 收件，把返回的 resultPath 传进去。')
  if (externalPilot) {
    // The V2 channel needs the attempt registration before the CLI runs: the dispatch id and the
    // per-attempt destination are the server's, and the external tool refuses an unregistered dispatch.
    parts.splice(parts.length - 1, 0,
      `这一步走新交付协议：先调 delivery-attempt（op=register、channel=external）登记这次派发`
      + `（服务端会取当前这一步的外部派发并把派发编号写进尝试记录），再把上面的 externalDispatch.args 原样交给 `
      + 'external_agent_run；结果回来后先 delivery-attempt receive 收原件，再 design-ingest 解释内容。')
  }
  return {
    ok: true,
    action: 'slice-start',
    sliceId,
    board,
    designTaskId,
    taskBookPath: written.path,
    sha12: written.sha12,
    handoff: { role: 'designer', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 },
    externalDispatch: { cli: record.cli, args },
    ...(externalPilot ? { external: true, dispatchId, deliveryPilot: true } : {}),
    ...(startReviewFlow === null ? {} : { reviewFlow: startReviewFlow }),
    warnings,
    ...alignment.fields,
    text: withDocWarning(parts.join('\n'), updated.docWarning)
  }
}

/**
 * Start a Slice without a Designer dispatch. The module still moves to `designing`; the Lead fills in
 * the smallest valid design template and hands it in through the normal `design-ingest` path.
 * @param options - `{ moduleDir, module, slice, sliceId, moduleWaiver, inheritWaiver, quote, context,
 *   alignment }`
 * @returns the minimal template, the two design paths and a null handoff
 */
async function startWaivedSlice({
  moduleDir, module, slice, sliceId, moduleWaiver, inheritWaiver, quote, context, alignment,
  delivery = null, consentGate = null
}) {
  const at = currentTime(context)
  // The protocol and the minimal template are both decided before the state write: the template is
  // rendered first, so a start that cannot render one never leaves a Slice marked as started.
  const firstReviewFlow = firstStartReviewFlowOf(slice)
  const startReviewFlow = effectiveReviewFlowOf(slice, firstReviewFlow)
  const template = designTemplateOf({
    slice, workspace: workspaceOf(module, slice), pluginRoot: context.pluginRoot
  })
  const designPaths = { md: designMdPathOf(moduleDir, sliceId), json: designJsonPathOf(moduleDir, sliceId) }
  const standard = waivedCodingStandardLine(context.pluginRoot)
  const waiver = {
    byUser: true,
    scope: 'slice',
    source: inheritWaiver ? 'module' : 'slice',
    moduleWaiverId: inheritWaiver ? String(moduleWaiver?.id ?? '') : null,
    decisionId: inheritWaiver ? (moduleWaiver?.decisionId ?? null) : null,
    quote: quote !== '' ? quote : String(moduleWaiver?.quote ?? ''),
    at
  }
  // Waiving the design clears the Designer watch, so the timer of that dispatch has to go with it.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    if (target.status === 'blocked' && target.blockedReason?.kind === 'split') {
      resolveStop(draft, sliceId, '重新开始设计', at)
    }
    ensureMetricsCapture(target, at)
    if (firstReviewFlow === 2) target.reviewFlow = 2
    if (delivery !== null) target.deliveryV2 = delivery
    // A Slice that was waived before keeps that record: it is the audit trail of the earlier round.
    archiveSliceWaiver(target)
    target.status = 'designing'
    target.blockedReason = null
    target.designDispatch = null
    target.waiver = waiver
    // No Designer is dispatched here, so no Designer can ever deliver: a watch left by the previous
    // round would keep the Slice looking like it is still waiting for a subagent that was never sent.
    clearDispatchWatch(target, { role: 'designer' })
    return null
  }, consentGate === null ? undefined : consentGate.optionsOf())
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
  })
  await cancelClearedReminder({
    context, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  const lines = [
    `已按用户豁免跳过 ${sliceId}「${String(slice.title ?? '')}」的 Designer 派发：没有派子智能体、没有写 Designer 任务书，也没有占派发次数。`,
    ...alignmentTextLines(alignment, { scene: 'waived' }),
    inheritWaiver
      ? `这次引用模块级豁免 ${waiver.moduleWaiverId}（决定 ${String(waiver.decisionId ?? '')}）。`
      : '这次是逐片豁免，用户原话已经记下。',
    `最小设计模板已经准备好；请把它填成真实范围后写到 ${designPaths.md} 和 ${designPaths.json}。`,
    ...(standard === null ? [] : [standard]),
    '下一步：调用 design-ingest 收设计稿（校验、基线快照、检查和审查都照常走），再调用 design-confirm。'
  ]
  return {
    ok: true,
    action: 'slice-start',
    sliceId,
    board: null,
    designTaskId: null,
    taskBookPath: null,
    sha12: null,
    dispatchMessage: null,
    dispatchHint: null,
    waived: true,
    dispatched: false,
    waiver,
    handoff: null,
    ...(startReviewFlow === null ? {} : { reviewFlow: startReviewFlow }),
    convergenceReminderMinutes: convergenceReminderMinutes(context.config),
    // No Designer book is written here, so there is never a standard warning, but the key stays in the
    // shape every `slice-start` answer has.
    warnings: [],
    ...alignment.fields,
    designPaths,
    designTemplate: template.design,
    designMdTemplate: template.markdown,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Resolve and judge the range an implementation-only start gets (`A1`, or a Slice whose design stage
 * is skipped): the Lead names the files, there is no design document to read them from. The same
 * product-module rules protect the range as a design scope, and a repository that no longer isolates
 * the modules stops the start before anything is written.
 * @param options - `{ params, moduleDir, module, slice, sliceId, context, installing }`; `installing`
 *   says whether this very call installs the delivery protocol on the Slice
 * @returns `{ scope, workspace, rule }`
 */
async function directScopeOf({ params, moduleDir, module, slice, sliceId, context, installing = true }) {
  // The caller may name the range explicitly; otherwise the mode's own start record and the Slice scope
  // that init already wrote are the range the user chose. A Slice with none of them has no one who could
  // decide it, so it stops instead of letting the Tasker guess.
  const fromParams = Array.isArray(params?.paths) ? params.paths.filter((item) => typeof item === 'string' && item !== '') : []
  const fromStart = Array.isArray(module?.directStart?.paths)
    ? module.directStart.paths.filter((item) => typeof item === 'string' && item !== '')
    : []
  const fromSlice = Array.isArray(slice?.scope) ? slice.scope.filter((item) => typeof item === 'string' && item !== '') : []
  const value = fromParams.length > 0 ? fromParams : (fromStart.length > 0 ? fromStart : fromSlice)
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${sliceId} 的流程跳过了设计（A1 或用户跳过设计），这里必须用 paths 给出实现范围（工作区相对路径），`
      + '或者让 init 的 directStart.paths 带上范围；没有设计稿时没人能替它定范围，也不能让 Tasker 自己猜')
  }
  const scope = requireScopeArray(value, '参数 paths')
  const workspace = workspaceOf(module, slice)
  const rule = await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
  await assertNoProtectedInput(scope, rule, workspace.root, `${sliceId} 的范围 paths`)
  const isolation = await productIsolationOf({ workspace, excludes: rule.excludes, context, slice, installing })
  if (isolation.problem !== null) {
    fail(`${sliceId} 现在不能开工：${isolation.problem}。修好之后重新调用 slice-start`)
  }
  return { scope, workspace, rule }
}

/**
 * The per-Slice overrides a `slice-start` call may name. `undefined` means "keep what init wrote"; a
 * value that is not one of the known keys is refused instead of silently falling back, because these
 * two fields steer the review (focus) and its tier.
 * @param params - the action parameters
 * @returns `{ focus?, reviewTier? }`
 */
function sliceOverridesOf(params) {
  const overrides = {}
  if (params?.focus !== undefined && params.focus !== null) {
    if (typeof params.focus !== 'string' || !FOCUS_KEYS.includes(params.focus.trim())) {
      fail(`参数 focus 只能是 ${FOCUS_KEYS.join(' / ')} 之一`)
    }
    overrides.focus = params.focus.trim()
  }
  if (params?.reviewTier !== undefined && params.reviewTier !== null) {
    if (!REVIEW_TIERS.includes(params.reviewTier)) {
      fail(`参数 reviewTier 只能是 ${REVIEW_TIERS.join(' / ')} 之一`)
    }
    overrides.reviewTier = params.reviewTier
  }
  return overrides
}

/**
 * Mark one action as really having skipped the stages it passes over. The records are the audit trail
 * of the mode's implied skips and of the user's own skip rules; a stage nobody skipped records nothing,
 * so the function can be handed the whole list without inventing history.
 * @param draft - the module draft
 * @param target - the Slice draft of the same document
 * @param stages - stage names this action passes over
 * @param evidence - `{ at, fromStatus, toStatus, action }` recorded on every applied skip
 */
function consumeStages(draft, target, stages, evidence) {
  for (const stage of Array.isArray(stages) ? stages : []) consumeSkip(draft, target, stage, evidence)
}

/**
 * Keep the baseline reference one controlled signing is about to replace as private recovery material of
 * that signing.
 *
 * The value read before the publication lives only in this process, and the bare snapshot store keeps no
 * reflog, so a process that leaves between the publication and the state write can never run the
 * rejection hook and the pointer it replaced would be gone for good. The recovery ref is named beside
 * the ref it protects, is never read as that ref, and is dropped again as soon as this signing has really
 * landed or has really been undone. Nothing is kept when there was no previous reference at all.
 * @param options - `{ pendingRef, publication }`; `publication.previousRef` is the value read before
 *   the publication, `publication.recoveryRef` the private name this call may create
 */
async function keepReplacedRef({ pendingRef, publication }) {
  if (publication.recoveryRef !== null || pendingRef === null) return
  const previous = publication.previousRef
  if (previous?.ok !== true || typeof previous.commit !== 'string' || previous.commit === '') return
  const name = `${pendingRef.ref}.recovered-${process.pid}-${randomUUID()}`
  await setRef(pendingRef.gitDir, name, previous.commit)
  publication.recoveryRef = name
  // From here on the replaced pointer exists nowhere else until a rollback really puts it back.
  publication.recoveryOnlyCopy = true
}

/**
 * Drop the private recovery reference of one signing, if it made one and nothing still needs it. Never
 * throws: it is material of a signing that is already over, and leaving it would only keep an old commit
 * alive. It stays while the pointer this signing replaced exists nowhere else, so a write whose result is
 * unknown - or whose rollback could not put the old pointer back - never takes the only copy with it.
 * @param options - `{ pendingRef, publication, landed }`; `landed` says the state write this signing
 *   belonged to really replaced the state file, so nothing has to stay behind
 */
async function dropReplacedRef({ pendingRef, publication, landed = false }) {
  const name = publication.recoveryRef
  if (name === null || pendingRef === null) return
  if (landed !== true && publication.recoveryOnlyCopy === true) return
  publication.recoveryRef = null
  publication.recoveryOnlyCopy = false
  await deleteRefs(pendingRef.gitDir, [name]).catch(() => {})
}

/**
 * Start implementation without a Designer: mode `A1`, or a Slice whose design stage is skipped. No
 * design document exists; the baseline is a separate decision, so one is taken unless the user's own skip
 * record asks for none. The implementation book says the range comes from the caller and the verification
 * only uses configured commands. The normal implementation dispatch is reused (task book, board, watch,
 * reminder); only the design part is absent.
 *
 * When the user skipped the implementation stage too, nothing is dispatched: the Slice is marked as a
 * manual implementation and the answer says to implement it and call check.
 * @param options - `{ moduleDir, module, slice, sliceId, agent, context, scope, mode, userQuote,
 *   manualImplementation, consentGate, policyUpdate, installing }`; `consentGate` is set by an explicit
 *   protocol choice and by the continuation of a Slice that already runs the protocol it chose, and
 *   makes this start publish its baseline records, its reference and its book as part of the state
 *   write instead of before it; `policyUpdate` is the policy this start re-freezes for its final
 *   range, written by the same state write; `installing` says whether this very call installs the
 *   delivery protocol on the Slice
 * @returns the action result handed to the Lead
 */
async function startDirectImplementation({
  moduleDir, module, slice, sliceId, agent, context, scope, mode, userQuote = '', manualImplementation = false,
  overrides = {}, pilot = false, delivery = null, pendingSkip = null, consentGate = null, policyUpdate = null,
  installing = true, taskGuidance = undefined
}) {
  const at = currentTime(context)
  const manual = manualImplementation === true || skips(module, slice, 'implementation')
  // A Slice that already selected the formal built-in channel cannot be handed an old book by an
  // instance without the delivery adapter.
  if (!manual) {
    const controlProblem = builtinDispatchProblemOf(slice, context)
    if (controlProblem !== '') fail(controlProblem)
  }
  // A Slice whose protocol was chosen through the project trial consent is a persisted fact, not a
  // property of this instance: continuing such a Slice is judged by the real project authorization and
  // by the capability of the instance that continues it, whatever volatile switch that instance carries
  // and whether or not a Tasker is dispatched. A call that reached this start without that gate writes
  // nothing.
  if (consentGate === null && consentChosenProtocolOf(slice)) {
    fail(`${sliceId} 是显式选择新交付协议后已经在途的片，续办前必须核对当前调用者和项目授权；`
      + '这次直启没有拿到可用于写回的业务授权门（实例没有装好交付协议、受控派发适配或项目授权判据，'
      + '或者调用绕过了续办入口）：没有拍基线、没有改状态、没有扣派发')
  }
  // The one selection of this implementation dispatch: the delivery protocol hands it to the frozen V2
  // ledger whether this call installs that record or it already exists. Admission, old counter, the task
  // book shape and the returned guidance all read this same value.
  const v2Controlled = !manual && formalDeliveryOn(context)
    && (pilot === true || delivery !== null || isFormalBuiltinSlice(slice))
  const v2Ledger = !manual && (v2Controlled || pilot)
  // The delivery protocol needs a pre-change baseline: without one there is nothing the candidate can be
  // a difference from, so entering the implementation is refused before the first write.
  if (delivery !== null && skips(module, slice, 'baseline')) {
    fail(`${sliceId} 的基线阶段被跳过了：新交付协议没有改前基准就不进实现，先生成基准再开工`)
  }
  // The baseline is fixed once: a start that finds one already recorded never replaces it, because every
  // later candidate and every revert is measured from that very snapshot.
  if (pilot && typeof slice?.snapshots?.base === 'string' && slice.snapshots.base !== '') {
    fail(`${sliceId} 已经有改前基准：新交付协议不在重新开工时重拍，接着原来的基准继续`)
  }
  // Implementing straight away is a first real start too: the protocol is fixed before the book is
  // rendered and written in the same committed state write as the status.
  const firstReviewFlow = firstStartReviewFlowOf(slice)
  const startReviewFlow = effectiveReviewFlowOf(slice, firstReviewFlow)
  const newFlowStart = startReviewFlow !== null
  // Only the stages the flow really passes over are spent later; the baseline is a separate decision and
  // an explicit skip of it is the only reason this start has no baseline.
  const baselineSkipped = skips(module, slice, 'baseline')
  // The same dispatch checks a Designer dispatch passes: a missing board or a used-up budget stops the
  // start before any snapshot is taken, so a refused dispatch leaves the module exactly as it was.
  let dispatch = { ok: true, notes: [], problems: [] }
  if (!manual) {
    dispatch = await checkDispatch({
      teams: context.teams, tools: context.tools, agent, config: context.config, role: 'task',
      nativeExecutor: nativeExecutorActive(context)
    })
    if (!dispatch.ok) {
      return {
        ok: false,
        needsUser: true,
        reason: dispatch.problems.join('；'),
        handoff: null,
        text: dispatchText('slice-start', dispatch)
      }
    }
    // A start that installs or continues the delivery protocol hands its dispatch to the frozen V2
    // ledger; the old per-Slice counter must not gate or charge it a second time.
    if (!v2DispatchAccounted(slice, { pilot: v2Ledger }) && !canDispatch(slice, context.config)) {
      return budgetStop('slice-start', { moduleDir, module, sliceId, slice, config: context.config, context })
    }
  }
  // A delivery-protocol implementation dispatch is handed only what the task and design records
  // support, plus the trusted construction seam; a missing minimum stops before the baseline, the
  // task book or any state write, so a short note cannot stand in for the real guidance.
  let minimumGuidance = ''
  const taskGuidanceGiven = taskGuidance !== undefined && taskGuidance !== null
  if (taskGuidanceGiven && (manual || !v2Controlled || formalDeliveryOn(context) !== true
    || consentGate === null || delivery === null)) {
    fail(`${sliceId} 这次不是受控普通入口 V2 的 A1/无设计直接实现开工：taskGuidance 只允许用于该入口；`
      + '没有发起审批、没有记录、没有拍基线、没有写书、没有改模块')
  }
  if (!manual && delivery !== null) {
    // A continuation that re-freezes the policy for its final range is judged against that policy: the
    // guidance handed to the Tasker may not describe an older, narrower policy than the write publishes.
    const effectivePolicy = isPlainObject(policyUpdate?.policy) ? policyUpdate.policy : delivery?.policy
    const effectivePolicyId = isPlainObject(effectivePolicy) ? String(effectivePolicy.policyId ?? '') : ''
    const effectivePolicyRisk = isPlainObject(effectivePolicy) ? String(effectivePolicy.risk ?? '') : ''
    const guidanceAuthorizationDigest = isPlainObject(effectivePolicy)
      ? guidanceAuthorizationDigestOf(effectivePolicy.authorization)
      : ''
    if (taskGuidanceGiven) {
      // The candidate is never guidance fact by itself: preflight its shape and the live start facts,
      // then let the trusted port ask the person through the host question and owner witness.
      const seam = context?.deliveryGuidance
      if (isPlainObject(slice?.design)) {
        fail(`${sliceId} 已有设计记录：taskGuidance 不能覆盖设计或已有验收；没有发起审批、没有记录、没有写书`)
      }
      if (typeof seam !== 'function' || typeof seam.approve !== 'function') {
        fail(`${sliceId} 当前工具实例没有装好受信指导审批端口（deliveryGuidance.approve）：`
          + '不能把 taskGuidance 直接当事实；没有发起审批、没有记录、没有拍基线、没有写书')
      }
      const guidanceCaller = await leadCallerOf(context)
      if (guidanceCaller.problem !== null) {
        fail(`${sliceId} 不能确认这次指导审批的实际执行根（${guidanceCaller.problem}）；`
          + '没有发起审批、没有记录、没有写书')
      }
      const guidancePlanGeneration = planGenerationOf(module)
      const guidancePolicySlice = {
        ...slice,
        scope,
        deliveryV2: { ...(isPlainObject(delivery) ? delivery : {}), policy: effectivePolicy }
      }
      const guidanceAuthState = authorizeWith(context, authorizationFactsOf({
        call: { moduleDir },
        module,
        slice: guidancePolicySlice,
        scope: { sliceId, planGeneration: guidancePlanGeneration },
        grant: { caller: guidanceCaller.caller, root: guidanceCaller.root }
      }))
      if (guidanceAuthState !== 'authorized') {
        fail(`${sliceId} 这次指导审批没有当前有效授权（${authorizationProblemOf(guidanceAuthState)}）；`
          + '没有发起审批、没有记录、没有写书')
      }
      let approval = null
      try {
        approval = await seam.approve({
          agent,
          signal: context?.exec?.signal,
          callId: context?.exec?.callId,
          moduleDir,
          module,
          slice,
          scope,
          policy: effectivePolicy,
          policyId: effectivePolicyId,
          policyRisk: effectivePolicyRisk,
          authorizationDigest: guidanceAuthorizationDigest,
          authorizationState: guidanceAuthState,
          rootId: String(guidanceCaller.root?.id ?? ''),
          moduleRevision: Number.isInteger(module?.revision) ? module.revision : 0,
          planGeneration: guidancePlanGeneration,
          sliceId,
          stage: 'implementation',
          partId: sliceId,
          taskGuidance
        })
      } catch (error) {
        fail(`${sliceId} 受信指导审批端口没有完成这次本人确认（${reasonOf(error)}）；`
          + '没有记录、没有拍基线、没有写书、没有改模块')
      }
      if (approval?.ok !== true) {
        fail(`${sliceId} 这份 taskGuidance 没有获得本人对准确指导、风险、范围和版本的批准：`
          + `${String(approval?.problem ?? '指导审批没有通过')}`)
      }
    }
    const assessed = assessDeliveryGuidanceFor({
      context,
      module,
      slice: { ...slice, scope },
      moduleDir,
      stage: 'implementation',
      part: { id: sliceId, text: '', doneCommit: null },
      policyId: effectivePolicyId,
      policyRisk: isPlainObject(effectivePolicy) ? effectivePolicy.risk : undefined,
      impactRisk: '',
      scope,
      overBudget: deliveryOverBudgetFactOf(slice),
      authorizationDigest: guidanceAuthorizationDigest
    })
    if (!assessed.ok) fail(deliveryGuidanceProblemOf(assessed, { action: 'slice-start', sliceId }))
    minimumGuidance = assessed.text
  }
  // A gated start (an explicit protocol choice, or the continuation of a Slice that already runs the
  // protocol it chose) signs its book only as part of the state write, so the path is judged before the
  // baseline: a link, a non-regular entry or an unreadable file is never signed over, and nothing at
  // all is created for a start that cannot land.
  if (consentGate !== null && !manual) {
    const bookState = await taskBookPathStateOf(implTaskBookPathOf(moduleDir, sliceId))
    if (bookState.state !== 'missing' && bookState.state !== 'file') {
      fail(`${sliceId} 这次受控开工（显式选择新交付协议，或在途协议续办），但实现任务书 ${implTaskBookPathOf(moduleDir, sliceId)} `
        + '现在不是「不存在」也不是普通旧文件；只有确实不存在才按新建处理，这次没有拍基线、没有改状态、没有扣派发')
    }
  }
  const { gitDir, root, workspace, productRule } = await snapshotContext(moduleDir, module, slice, sliceId)
  await assertNoProtectedInput(scope, productRule, root, `${sliceId} 的范围`)
  const baselineTimer = baselineSkipped ? null : startWorkTimer(context)
  const baseline = baselineSkipped
    ? null
    : await createSliceBaseline({
      moduleDir, module, slice, sliceId, scope, workspace, gitDir, root, productRule, context, installing,
      // An explicit protocol choice publishes its baseline records, its reference and its book only
      // through its own gated state write, so a grant taken back before that write changes nothing.
      deferWrites: consentGate !== null
    })
  const baselineWork = finishWorkTimer(baselineTimer)
  const pendingRef = baseline?.pendingRef ?? null
  const partList = [{ id: sliceId, text: '', doneCommit: null }]
  const taskBookPaths = { impl: implTaskBookPathOf(moduleDir, sliceId) }
  let board = null
  let boardWarning = null
  let implTaskId = null
  let written = null
  let writtenBytes = 0
  let hint = null
  // A Slice on the delivery protocol hands its child a controlled dispatch: the book has to name the
  // destination registration generates instead of the old fixed result path, because the two disagree
  // and the child would write where the controlled channel never looks.
  if (!manual) {
    const bookOptions = implementationBookOptionsOf({
      module,
      slice: {
        ...slice,
        scope,
        ...(baseline === null ? {} : { snapshots: { base: baseline.base.commit } })
      },
      mode,
      paths: scope,
      manualImplementation: false,
      design: null,
      noBaseline: baseline === null,
      reviewTier: typeof overrides.reviewTier === 'string' ? overrides.reviewTier : null
    })
    // A Slice on the delivery protocol gets no fixed task chain; its book is still the only thing the
    // Lead hands to the child it picks.
    const boardResult = pilot
      ? { board: null, warning: null }
      : await boardResultOf(() => ensureBoard({
        teams: context.teams, agent, slice, taskBookPaths, slots: ['impl']
      }))
    board = boardResult.board
    boardWarning = boardResult.warning
    implTaskId = isPlainObject(board?.tasks?.impl) ? board.tasks.impl.id : null
    hint = dispatchHint({
      config: context.config, role: 'task', name: childNameOf({ role: 'tasker', id: sliceId, slice }),
      tools: context.tools, agent
    })
    const prompt = taskerPrompt({
      module,
      slice: { ...slice, scope },
      moduleDir,
      sliceDir: sliceDirOf(moduleDir, sliceId),
      implTaskId,
      addedDecisions: [],
      userQuote,
      asOf: module?.contract?.asOf ?? null,
      resultPath: defaultResultPathOf(moduleDir, sliceId),
      part: undefined,
      moduleCl: baseline?.moduleCl?.number ?? null,
      codeExtensions: codeExtensionsOf(context.config),
      pluginRoot: context.pluginRoot,
      profiles: effectiveCodeProfiles(context.config),
      files: scope,
      reviewFlow: startReviewFlow,
      controlled: v2Ledger,
      minimumGuidance,
      ...bookOptions
    })
    written = consentGate === null
      ? await writeTaskBook(taskBookPaths.impl, prompt, { controlled: v2Ledger })
      : await stageTaskBook(taskBookPaths.impl, prompt, { controlled: v2Ledger })
    writtenBytes = writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, false)
  }
  const implWatchAt = currentTime(context)
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const pilotHead = delivery === null ? null : await worktreeHeadOf(root)
  const staged = consentGate !== null && written !== null && typeof written.publish === 'function' ? written : null
  const writeDraft = (draft) => {
    // A V2 waiver is written in this same transaction as the start it authorizes: guidance is judged
    // before this point, so a refusal never leaves a skip rule or a revision behind, and a success never
    // writes the skip and the start as two separate states.
    if (isPlainObject(pendingSkip)) recordSkip(draft, pendingSkip)
    // The baseline records this start prepared in memory are published by this very write, so a refusal
    // at its last authorization check leaves neither them nor the start behind.
    applyPendingP4Baseline(draft, baseline?.moduleCl?.pending ?? null)
    const target = findSlice(draft, sliceId)
    ensureMetricsCapture(target, at)
    if (firstReviewFlow === 2) target.reviewFlow = 2
    if (delivery !== null) {
      // The policy a continuation re-freezes for its final range is written by this very write, so the
      // record never names a range its frozen policy does not cover; the retired policy stays in history.
      const record = policyUpdate === null
        ? delivery
        : deliveryWithPolicyOf(delivery, policyUpdate.policy, {
          at, action: String(policyUpdate.action ?? 'slice-start')
        })
      target.deliveryV2 = withDeliveryBaseline(record, { base: baseline.base.commit, head: pilotHead, at })
    }
    // The same write that opens this implementation fixes the selection of the built-in channel.
    if (v2Controlled) markFormalBuiltin(target, { at, source: 'slice-start' })
    archiveSliceWaiver(target)
    target.scope = [...scope]
    target.status = 'implementing'
    target.blockedReason = null
    target.designDispatch = null
    target.design = null
    target.manualImplementation = manual
    if (baseline === null) delete target.snapshots
    else {
      target.snapshots = {
        base: baseline.base.commit,
        baseStatus: [...baseline.baseStatus],
        baseFingerprints: baseline.baseFingerprints
      }
    }
    if (!manual && !v2DispatchAccounted(target, { pilot: v2Ledger })) countDispatch(target)
    target.parts = partList
    target.currentPart = 0
    // A per-call focus / tier wins over what init wrote; nothing passed keeps the init values.
    if (typeof overrides.focus === 'string') target.focus = overrides.focus
    else if (typeof slice.focus === 'string' && slice.focus !== '') target.focus = slice.focus
    if (typeof overrides.reviewTier === 'string') target.reviewTier = overrides.reviewTier
    consumeStages(draft, target, ['design', 'design-confirm'], {
      at, fromStatus: slice.status, toStatus: 'implementing', action: 'slice-start'
    })
    if (baselineSkipped) {
      consumeStages(draft, target, ['baseline'], {
        at, fromStatus: slice.status, toStatus: 'implementing', action: 'slice-start'
      })
    }
    if (manual) {
      clearDispatchWatch(target, { role: 'designer' })
      clearDispatchWatch(target, { role: 'tasker' })
      consumeStages(draft, target, ['implementation'], {
        at, fromStatus: slice.status, toStatus: 'implementing', action: 'slice-start'
      })
    } else {
      if (board !== null) target.board = board
      // The initial executor stays on the Slice so a later check can bind the delivery of this dispatch
      // to the person and part it was handed to. Fixer and cross-part writes belong to the review flow.
      if (newFlowStart) target.activeExecutor = { name: hint.name, part: partList[0].id, round: null }
      recordDispatchWatch(target, {
        role: 'tasker', name: hint.name, part: sliceId, round: null, at: implWatchAt,
        // The same choice that decides the book shape and the ledger also decides the old watch: a
        // dispatch the V2 ledger owns only exists once its attempt really started.
        controlled: v2Ledger
      })
    }
    return null
  }
  // An explicit protocol choice publishes nothing outside its own state write: the baseline reference
  // and the implementation book are published inside the lock, after the gate's own check and before the
  // state replacement, and a write that is then refused puts both back. A publication that fails
  // therefore never leaves an implementing Slice behind, and a signing another session made at that path
  // in the meantime is never overwritten.
  const deferPublication = consentGate !== null
  const publication = { refDone: false, previousRef: null, recoveryRef: null, recoveryOnlyCopy: false }
  const publishInsideWrite = deferPublication
    ? async () => {
      if (pendingRef !== null) {
        publication.previousRef = await publishedRefCommit(pendingRef.gitDir, pendingRef.ref)
        await keepReplacedRef({ pendingRef, publication })
        await setRef(pendingRef.gitDir, pendingRef.ref, pendingRef.commit)
        publication.refDone = true
      }
      if (staged !== null) await staged.publish()
    }
    : null
  const restoreAfterRejectedWrite = deferPublication
    ? async ({ outcome } = {}) => {
      if (outcome === 'unknown') {
        return {
          note: '基线引用和实现任务书已经换成这次开工的新发布，但状态写入结果说不准；没有回滚，'
            + '先人工核对 module.json、引用和任务书再继续'
        }
      }
      const notes = []
      if (staged !== null) {
        const restored = await staged.restore().catch((error) => ({ restored: false, reason: reasonOf(error) }))
        if (restored?.restored === true) notes.push('实现任务书已经恢复成这次开工之前的那一份')
        else if (restored?.reason === 'replaced') {
          notes.push('实现任务书没有恢复：路径上现在是别的会话签发的文件，原样保留；先人工核对再继续')
        } else notes.push('这次签发没有发布到实现任务书路径，原有文件原样保留')
      }
      if (publication.refDone && pendingRef !== null) {
        const now = await publishedRefCommit(pendingRef.gitDir, pendingRef.ref)
          .catch((error) => ({ ok: false, commit: null, reason: reasonOf(error) }))
        if (now.ok !== true) {
          notes.push('基线引用现在读不出来，没有回滚它；先人工核对')
        } else if (now.commit !== pendingRef.commit) {
          notes.push('基线引用已经不是这次开工发布的那一份，别的会话改过它；原样保留，先人工核对')
        } else if (publication.previousRef?.ok === true
          && typeof publication.previousRef.commit === 'string' && publication.previousRef.commit !== '') {
          try {
            await setRef(pendingRef.gitDir, pendingRef.ref, publication.previousRef.commit)
            publication.recoveryOnlyCopy = false
            notes.push('基线引用已经恢复成这次开工之前的那一份')
          } catch (error) {
            notes.push(`基线引用没能恢复（${reasonOf(error)}）；先人工核对`)
          }
        } else if (publication.previousRef?.ok === true) {
          const deleted = await deleteRefs(pendingRef.gitDir, [pendingRef.ref])
            .catch((error) => ({ deleted: [], failed: [{ ref: pendingRef.ref, reason: reasonOf(error) }] }))
          if (deleted.failed.length === 0) publication.recoveryOnlyCopy = false
          notes.push(deleted.failed.length === 0
            ? '基线引用已经撤掉（这次开工之前它不存在）'
            : '基线引用没能撤掉；先人工核对')
        } else {
          notes.push('基线引用没法恢复：开工前就读不出它指向哪里；原样保留，先人工核对')
        }
        publication.refDone = false
      }
      await dropReplacedRef({ pendingRef, publication })
      return { note: notes.join('；') }
    }
    : null
  // A policy update that needed the trusted seam is asked again at the write boundary, exactly like a
  // confirmation does, and the module version it was authorized at has to be the one this write replaces.
  const writeRevision = baseline?.moduleCl?.revision ?? module.revision
  if (policyUpdate?.needsSeam === true && policyUpdate.expectedRevision !== writeRevision) {
    fail(`${sliceId} 在这次开工期间模块版本变了（${String(policyUpdate.expectedRevision)} → ${String(writeRevision)}）：`
      + '这次政策更新授权绑定的是旧版本，没有写新政策、没有进入实现；先核对记录再重新开工')
  }
  const policySelect = policyUpdate?.needsSeam === true
    ? (selection = {}) => {
      assertPolicyUpdateAtWrite(policyUpdate, selection.original ?? null)
      return 0
    }
    : null
  const gateOptions = consentGate === null
    ? undefined
    : consentGate.optionsOf({
      ...(publishInsideWrite === null ? {} : { beforeCommit: publishInsideWrite }),
      ...(restoreAfterRejectedWrite === null ? {} : { onRejected: restoreAfterRejectedWrite }),
      ...(policySelect === null ? {} : { select: policySelect })
    })
  // A gate that does not carry the caller's own cleanup hook keeps it here, so a rejected write still
  // puts the published baseline reference and the implementation book back.
  let writeOptions = gateOptions === undefined || restoreAfterRejectedWrite === null
    ? gateOptions
    : {
      ...gateOptions,
      ...(typeof gateOptions.onRejected === 'function' ? {} : { onRejected: restoreAfterRejectedWrite })
    }
  // The host may cancel this call at any moment before the state replacement really starts. The last
  // synchronous `select` is the only place that is still in time, and it is asked again before every
  // rename attempt, so a cancellation that arrives while the state file was busy is honoured by the
  // retry as well. The gate's own authorization check and the policy check stay in that same `select`,
  // and a rejected write still runs the caller's restore hook.
  if (writeOptions !== undefined) {
    const gated = writeOptions
    const refuseCancelled = () => {
      const cancelled = cancelledCallProblemOf(context)
      if (cancelled !== '') {
        fail(`${sliceId} ${cancelled}；没有改状态、没有扣派发，已发布的产物按被拒恢复`)
      }
    }
    const ownBeforeCommit = typeof gated.beforeCommit === 'function' ? gated.beforeCommit : null
    const ownSelect = typeof gated.select === 'function' ? gated.select : null
    writeOptions = {
      ...gated,
      beforeCommit: async (draft, info) => {
        refuseCancelled()
        if (ownBeforeCommit !== null) await ownBeforeCommit(draft, info)
      },
      select: (selection = {}) => {
        refuseCancelled()
        return ownSelect === null ? 0 : ownSelect(selection)
      }
    }
  }
  let updated
  let landed = false
  try {
    updated = await updateModule(moduleDir, writeRevision, writeDraft,
      withRevertJournalRecheck(writeOptions ?? {}, { moduleDir, sliceId, dependencies: true }))
    landed = true
  } finally {
    // A signing that never reached its write (or already published and was restored) leaves nothing
    // behind next to the book path. What the replaced signing and the replaced pointer still need as
    // their only copy stays, because this write did not land.
    if (staged !== null) await staged.discard({ landed }).catch(() => {})
    await dropReplacedRef({ pendingRef, publication, landed })
  }
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at: implWatchAt })
    if (baselineWork !== null) {
      metrics.recordLeadWork?.({
        moduleDir,
        module: updated.module,
        sliceId,
        work: 'baseline',
        stage: 'implementation',
        ...baselineWork,
        part: sliceId,
        keySuffix: 'direct-baseline'
      })
    }
    if (!manual && written !== null) {
      const rel = sliceRelPath(sliceDirOf(moduleDir, sliceId), written.path)
      if (rel !== null) {
        metrics.recordArtifacts?.({
          moduleDir,
          module: updated.module,
          sliceId,
          at: implWatchAt,
          items: [{ relPath: rel, bytes: writtenBytes }]
        })
      }
      registerRoleDispatch(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'tasker',
        stage: 'implementation',
        part: sliceId,
        round: null,
        taskBookPath: written.path,
        sha12: written.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at: implWatchAt,
        deliveryControlled: v2Ledger
      })
    }
  })
  const reminder = manual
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
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    manual
      ? `已按 ${mode} 模式跳过 ${sliceId}「${String(slice.title ?? '')}」的设计和实现：没有派 Designer，也没有 Tasker 任务书。`
      : `已按 ${mode} 模式跳过 ${sliceId}「${String(slice.title ?? '')}」的设计，直接进入实现${implTaskId === null ? '' : `（任务 ${implTaskId}）`}。`
  ]
  // A Slice on the delivery protocol hands the child a controlled dispatch: the Lead registers it first
  // and forwards the message that registration answers with, because the plain book message carries no
  // attempt number and no original destination and would pass the adapter as an ordinary instruction.
  if (baseline === null) {
    lines.push('用户显式跳过了基线阶段：这一片没有私有基线快照，后面的 check 只做只读收集，不会声称通过。')
  } else {
    lines.push(`基线已经拍好（范围：${scope.join('、')}）。`)
  }
  lines.push(`范围：${scope.join('、')}。`)
  if (written !== null) {
    lines.push(`任务书：${written.path}`, `任务书指纹：${written.sha12}`)
  }
  if (boardWarning !== null) lines.push(`提醒：${boardWarning}。`)
  const reminderNote = dispatchReminderNote(reminder)
  if (reminderNote !== null) lines.push(reminderNote)
  if (manual) {
    lines.push('', '下一步：自己（或用户）实现完以后调用 check；check 会把真实改动和真实命令结果写进检查记录，不要求交付文件。')
  } else if (v2Ledger) {
    lines.push(
      '',
      '下一步：这次走新交付协议的受控派发，先调 delivery-attempt（op=register，role=tasker，stage=implementation）登记这次派发：',
      `taskBookPath 用 ${written.path}，taskBookSha12 用 ${written.sha12}；`,
      ...V2_REGISTER_IDENTITY_LINES,
      `登记返回的 dispatchMessage 才是要原样发给子智能体 ${hint.name} 的消息，结果文件必须交回登记返回的 artifactPath，不要用旧默认结果路径。`,
      `派发参数：${hint.example}`
    )
  } else {
    lines.push('', `下一步：把下面这段消息原样发给子智能体 ${hint.name}。`, '', dispatchMessage(written.path, written.sha12), '', `派发参数：${hint.example}`)
  }
  return {
    ok: true,
    action: 'slice-start',
    sliceId,
    directImplementation: true,
    manualImplementation: manual,
    noBaseline: baseline === null,
    skippedStages: skippedStagesOf(module, slice),
    board,
    implTaskId,
    taskBookPath: written?.path ?? null,
    sha12: written?.sha12 ?? null,
    implPath: manual || v2Ledger ? null : defaultResultPathOf(moduleDir, sliceId),
    handoff: written === null
      ? null
      : { role: 'tasker', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 },
    dispatchMessage: written === null || v2Ledger ? null : dispatchMessage(written.path, written.sha12),
    ...(v2Ledger
      ? {
        delivery: {
          next: 'register',
          action: 'delivery-attempt',
          op: 'register',
          sliceId,
          role: 'tasker',
          stage: 'implementation',
          part: sliceId,
          taskBookPath: written.path,
          taskBookSha12: written.sha12,
          note: V2_REGISTER_NOTE
        }
      }
      : {}),
    dispatchHint: hint,
    ...(startReviewFlow === null ? {} : { reviewFlow: startReviewFlow }),
    ...(newFlowStart && !manual ? { activeExecutor: { name: hint.name, part: partList[0].id, round: null } } : {}),
    warnings: boardWarning === null ? [] : [boardWarning],
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Technical continuation of a Slice whose design stage is skipped: there is no design to confirm, but
 * the Lead may still need to (re)start the implementation dispatch from the range the Slice already
 * has. The normal direct implementation path is reused; nothing here pretends a design exists.
 * @param options - `{ params, moduleDir, module, slice, sliceId, agent, context }`
 * @returns the implementation dispatch result
 */
async function continueDirectImplementation({ params, moduleDir, module, slice, sliceId, agent, context }) {
  const startable = slice.status === 'planned' || slice.status === 'designing'
  if (!startable) {
    fail(`${sliceId} 的流程跳过了设计，现在状态是${statusText(slice.status)}：design-confirm 不能确认一份不存在的设计；`
      + (slice.status === 'implementing' || slice.status === 'checked'
        ? '实现已经开工，直接交给 check 或 review 继续就好'
        : '先和用户确认接下来走哪一步'))
  }
  const existing = Array.isArray(slice.scope) ? slice.scope.filter((item) => typeof item === 'string' && item !== '') : []
  const scope = existing.length > 0
    ? existing
    : (await directScopeOf({ params, moduleDir, module, slice, sliceId, context })).scope
  // The same continuation rules as a direct `slice-start`: a Slice whose protocol was chosen through
  // the project trial consent is judged against the real project authorization again, and its final
  // range is re-frozen by the same write. An isolated pilot keeps its own path.
  let consentGate = null
  let policyUpdate = null
  if (consentChosenProtocolOf(slice)) {
    // The persisted choice decides that this continuation is judged, never the volatile switch of this
    // instance; and a call the host already cancelled may not start it.
    const cancelled = cancelledCallProblemOf(context)
    if (cancelled !== '') {
      fail(`${sliceId} ${cancelled}；这次续办没有拍基线、没有改状态、没有扣派发`)
    }
    const capability = startCapabilityProblemOf(context)
    if (capability !== '') {
      fail(`${sliceId} 是显式选择新交付协议后已经在途的片，续办前必须由受信组合装好交付能力；${capability}：`
        + '这次没有拍基线、没有改状态、没有扣派发')
    }
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    if (businessGrant.gate === null) {
      fail(`${sliceId} 是显式选择新交付协议后已经在途的片，续办前必须核对当前调用者和项目授权；`
        + '当前工具实例没有拿到可用于写回的业务授权，这次没有拍基线、没有改状态、没有扣派发')
    }
    consentGate = businessGrant.gate
    const planned = await deliveryPolicyUpdatePlanOf({
      moduleDir,
      module,
      slice,
      context,
      scope,
      design: null,
      patchFiles: [],
      action: 'design-confirm',
      expectedRevision: module.revision
    })
    if (!planned.ok) fail(planned.problem)
    policyUpdate = planned.update === null ? null : { ...planned.update, action: 'design-confirm' }
  }
  return startDirectImplementation({
    moduleDir, module, slice, sliceId, agent, context, scope, mode: modeOf(module, slice),
    userQuote: typeof params.userQuote === 'string' ? params.userQuote.trim() : '',
    overrides: sliceOverridesOf(params),
    // A Slice that already runs the protocol keeps the record it has: this entry only publishes the
    // baseline the start still lacks, in the same write, and never installs a second protocol.
    pilot: deliveryPilotOn(context) && isTeamDelivery(slice),
    delivery: deliveryPilotOn(context) && isTeamDelivery(slice) ? slice.deliveryV2 : null,
    consentGate,
    policyUpdate
  })
}

/**
 * The pending risk-reissue step of a Slice whose failed check could not yet issue a new book (or whose
 * book must be re-signed under the current policy). The live obligation is decided by the same step
 * and whether that step really passed after the marker, never by a later check number: a same-step
 * failure, stop or range extension keeps the obligation, while another part/round or a passing check
 * makes older history inactive. Policy equality is handled by the re-sign itself, so a marker issued
 * under an older policy still forces a fresh re-sign instead of disappearing.
 * @param module - the module document
 * @param slice - the Slice record
 * @returns `{ marker, stage, part, round }` or null
 */
function pendingReissueForResignOf(module, slice) {
  const obligation = reissueObligationOf(slice)
  if (obligation === null) return null
  return {
    marker: obligation.marker,
    stage: obligation.stage,
    part: obligation.part,
    round: obligation.round
  }
}

/**
 * Why a reissue marker that names the current policy and the current part/round cannot be handled as
 * a normal start either: the Slice state itself no longer matches the step (for example it was moved
 * back to designing). A marker from another part/round or one whose step already passed is history and
 * must not block an unrelated start.
 * @param sliceId - the Slice id
 * @param slice - the Slice record
 * @returns the refusal sentence, or an empty string when no matching marker blocks the start
 */
function reissueStateProblemOf(sliceId, slice) {
  const marker = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  if (marker === null || marker.required !== true) return ''
  if (reissueObligationOf(slice) !== null) return ''
  if (reissueStepEndedOf(slice, marker)) return ''
  const policy = deliveryPolicyOf(slice)
  if (textOf(marker.policyId) !== textOf(policy?.policyId)) return ''
  const stage = marker.stage === 'fix' ? 'fix' : (marker.stage === 'implementation' ? 'implementation' : '')
  if (stage === '') return ''
  const part = usageKey(slice)
  if (textOf(marker.part) !== part) return ''
  const round = stage === 'fix' ? latestReviewRound(slice) : null
  if ((marker.round ?? null) !== round) return ''
  const baseStatus = slice?.status === 'blocked'
    ? restoreStatusOf(slice?.blockedReason?.fromStatus)
    : slice?.status
  const expectedStatus = stage === 'fix' ? 'fixing' : 'implementing'
  if (baseStatus !== expectedStatus) {
    return `${sliceId} 有待重签的${stage === 'fix' ? '修复' : '实现'}任务书，但 Slice 当前状态是${statusText(slice.status)}：`
      + '状态不符，不能重签；这次没有写新任务书、没有改重签记录，也没有更换当前任务书'
  }
  return ''
}

/**
 * The reissue obligation a range extension must leave behind or carry forward.
 *
 * A range extension changes the approved write area and the baseline. Any controlled task book of the
 * current step was issued for the old range/policy/baseline, so it must not stay registrable: an
 * existing live obligation is carried forward, and a normal unescalated step gets one created. In both
 * cases the marker moves to the new policy/risk, its old book/name are cleared (only a fresh re-sign
 * under the current policy and range may produce the next dispatch), and the old bytes stay on disk
 * for traceability. A marker from another step or a passed step is history and is replaced by the
 * current step's fresh obligation rather than revived.
 * @param options - `{ slice, nextPolicy, at }`; `slice` is the draft before its policy is replaced
 * @returns the carried marker, or null when there is no live obligation to carry
 */
function carriedReissueOnScopeAddOf({ slice, nextPolicy, at = '' }) {
  if (slice?.manualImplementation === true) return null
  const step = reissueStepOf(slice)
  if (step === null) return null
  const nextPolicyId = textOf(nextPolicy?.policyId)
  const nextRisk = textOf(nextPolicy?.risk)
  if (nextPolicyId === '' || nextRisk === '') return null
  const active = reissueObligationOf(slice)
  const base = active !== null ? active.marker : null
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const latestCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const latestN = Number.isInteger(latestCheck?.n)
    ? latestCheck.n
    : (checks.length > 0 ? checks.length : 0)
  const carried = {
    ...(base ?? {}),
    policyId: nextPolicyId,
    risk: nextRisk,
    stage: step.stage,
    part: step.part,
    round: step.round,
    taskBookPath: '',
    taskBookSha12: '',
    missing: Array.isArray(base?.missing) ? [...base.missing] : [],
    required: true,
    checkN: base !== null && Number.isInteger(base.checkN) ? base.checkN : latestN,
    at: textOf(base?.at) || textOf(at)
  }
  // The old book and the name issued for it are not valid under the new policy and range. A later
  // re-sign mints a fresh book and, on the formal built-in channel, a fresh trusted name.
  delete carried.executorName
  delete carried.executorAttemptId
  delete carried.executorAfterAttemptId
  delete carried.executorGeneration
  return carried
}

/**
 * The existing usable new task book a reissue marker already points at, or null when it points at
 * nothing, the old ordinary book, or bytes whose issued fingerprint no longer matches the marker.
 * A valid new book is kept as-is so a repeated preview/re-sign request or an in-flight attempt never
 * loses the book it was registered with.
 * @param options - `{ moduleDir, sliceId, marker }`
 * @returns `{ path, sha12 }` or null
 */
async function existingReissueBookOf({ moduleDir, sliceId, marker }) {
  const path = textOf(marker?.taskBookPath)
  const sha = textOf(marker?.taskBookSha12).toLowerCase()
  if (path === '' || sha === '') return null
  const oldPath = marker?.stage === 'fix'
    ? fixTaskBookPathOf(moduleDir, sliceId, textOf(marker?.part) || sliceId,
      Number.isInteger(marker?.round) ? marker.round : 1)
    : implTaskBookPathOf(moduleDir, sliceId)
  // The ordinary pre-reissue book is not a new book: signing one is the point of the marker.
  if (pathKey(path) === pathKey(oldPath)) return null
  const actual = await taskBookSha12Of(path)
  if (actual === '' || actual !== sha) return null
  return { path, sha12: actual }
}

/** Lower-case alphanumeric tail of a task book file name, used only as a host-safe child-name marker. */
function reissueBookNameMarkerOf(path) {
  const file = String(path ?? '').split(/[\\/]/u).pop() ?? ''
  return file.replace(/\.md$/iu, '').replace(/[^a-zA-Z0-9]/gu, '')
}

/**
 * Append a short stable marker to a child name while keeping the host naming rules: 1-32 chars,
 * lower-case letters/digits/hyphens, beginning with a letter and never the reserved Lead name.
 * @param base - existing child name (already starts with the role)
 * @param marker - unique material for this new formal dispatch
 * @returns the unique host-safe child name
 */
function childNameWithMarker(base, marker) {
  const cleanBase = String(base ?? '')
  const suffix = String(marker ?? '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(-8)
  if (cleanBase === '' || suffix === '') return cleanBase
  const joined = `${cleanBase}-${suffix}`
  if (joined.length <= 32) return joined
  const keep = Math.max(1, 32 - suffix.length - 1)
  return `${cleanBase.slice(0, keep).replace(/-+$/u, '')}-${suffix}`.slice(0, 32)
}

/**
 * The fresh trusted executor name for one controlled same-part reissue.
 *
 * A controlled reissue hands the original part to a new controlled dispatch; the name issued for the
 * previous book (or the old `activeExecutor`) must never stand in for it. The name keeps the host naming
 * rules and carries the unique token of this recovery, so it cannot collide with the name of the
 * re-signed book it supersedes. Non-formal paths keep their existing derived name.
 * @param options - `{ slice, sliceId, context, token }`; `token` is the unique recovery material
 * @returns the host-safe child name
 */
export function formalRecoveryExecutorNameOf({ slice, sliceId, context, token = '' } = {}) {
  const base = childNameOf({ role: 'tasker', id: sliceId, slice })
  const formal = formalDeliveryOn(context) || isFormalBuiltinSlice(slice)
  if (!formal) return base
  const clean = String(token ?? '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
  return childNameWithMarker(base, clean === '' ? 'recheck' : clean)
}

/**
 * Keep the active controlled same-part recheck and the one live reissue book in step.
 *
 * A controlled recheck is also the current step's reissue obligation. When a later re-sign replaces the
 * book (a range extension or risk raise during the recheck), the recovery record must point at the very
 * same latest book and trusted executor name (or carry none of them while a fresh re-sign is pending).
 * Otherwise two gates would demand two different books/tasks and one of them could be skipped. The
 * recovery task number stays; only the book/name pair moves.
 * @param target - the Slice draft inside the write
 * @param options - `{ stage, part, bookPath, bookSha12, executorName }`
 * @returns true when an active controlled recheck was found and updated
 */
function syncRecheckRecoveryOf(target, {
  stage = '', part = '', bookPath = '', bookSha12 = '', executorName = ''
} = {}) {
  const recovery = isPlainObject(target?.reviewRecovery) && target.reviewRecovery.mode === SAME_PART_RECHECK_MODE
    ? target.reviewRecovery
    : null
  if (recovery === null) return false
  if (String(stage ?? '') !== 'implementation') return false
  if (String(part ?? '') !== '' && String(recovery.part ?? '') !== String(part)) return false
  const updated = {
    ...recovery,
    recoveryTaskBookPath: typeof bookPath === 'string' ? bookPath : '',
    recoveryTaskBookSha12: typeof bookSha12 === 'string' ? bookSha12 : '',
    executorName: typeof executorName === 'string' ? executorName : ''
  }
  target.reviewRecovery = updated
  target.reviewRecoveries = (Array.isArray(target.reviewRecoveries) ? target.reviewRecoveries : [])
    .map((entry) => entry?.recoveryId === recovery.recoveryId ? { ...entry, ...updated } : entry)
  return true
}

/**
 * Whether one attempt already carries a start fact that forbids treating it as an unsent dispatch.
 *
 * A start permit, a verified run, a host run or a spent allowance all mean the one controlled start was
 * already taken or proven; a later revisit must not send the canonical message again or take a second
 * permitting entry. Only a reserved record without any of these facts can still be sent.
 * @param attempt - the live attempt record
 * @returns true when a start was already permitted or proven
 */
function reissueStartTakenOf(attempt) {
  return isPlainObject(attempt?.startPermit) || isPlainObject(attempt?.verifiedRun)
    || isPlainObject(attempt?.hostStart) || textOf(attempt?.startState) === 'started'
    || attempt?.budget?.spent === true
}

/** Chinese description of one in-flight reissue attempt status. */
function reissueActiveStatusTextOf(attempt) {
  const status = textOf(attempt?.status)
  if (status === 'reserved') {
    return reissueStartTakenOf(attempt)
      ? '已有启动资格或启动证据、还没有可核实的启动记录'
      : '已登记、还没有可核实的启动记录'
  }
  if (status === 'running') return '已证实启动、仍在途'
  if (status === 'unknown') return '启动情况待核实'
  return `状态是 ${status || '未知'}`
}

/** One attempt name with its delivery task, when the record carries a task. */
function reissueAttemptNameOf(attempt) {
  const attemptId = textOf(attempt?.attemptId)
  const taskId = textOf(attempt?.taskId)
  return `尝试 ${attemptId}${taskId === '' ? '' : `（任务 ${taskId}）`}`
}

/** One cancelled attempt name with its delivery task, for the cancellation guidance. */
function reissueCancelledAttemptTextOf(attempt) {
  const attemptId = textOf(attempt?.attemptId)
  const taskId = textOf(attempt?.taskId)
  return `尝试 ${attemptId} 已经证实取消${taskId === '' ? '' : `（任务 ${taskId}）`}`
}

/**
 * One old task branch for the no-guess guidance, carrying the status a reader really sees.
 * @param attempt - one attempt record
 * @returns a short name, or an empty string for a missing record
 */
function reissueBranchTextOf(attempt) {
  if (!isPlainObject(attempt)) return ''
  const status = textOf(attempt.status)
  const label = status === 'cancelled'
    ? '已取消'
    : (status === 'received' ? '已收件' : reissueActiveStatusTextOf(attempt))
  return `${reissueAttemptNameOf(attempt)}（${label}）`
}

/**
 * Tasker attempts of one reissue step in the current plan generation, whatever their status or book.
 *
 * Only the exact stage/part/round and generation count: another step, another round or another plan's
 * record is not this step's delivery. The task book is deliberately not part of the filter: an old
 * attempt that was replaced by a fresh re-sign may have been registered against the ordinary book.
 * @param options - `{ slice, module, step }`; `step` is `{ stage, part, round }`
 * @returns the matching attempts, in record order
 */
function reissueStepAttemptsOf({ slice, module, step } = {}) {
  const generation = planGenerationOf(module)
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  return attempts.filter((attempt) => isPlainObject(attempt)
    && textOf(attempt.role) === 'tasker'
    && textOf(attempt.channel) !== 'external'
    && textOf(attempt.stage) === textOf(step?.stage)
    && textOf(attempt.part) === textOf(step?.part)
    && (attempt.round ?? null) === (step?.round ?? null)
    && (!Number.isInteger(attempt.planGeneration) || attempt.planGeneration === generation))
}

/**
 * Received tasker attempts of one reissue step in the current plan generation. Only the exact
 * stage/part/round and generation count: another step, another round or another plan's receipt is not
 * this step's original delivery.
 * @param options - `{ slice, module, step }`; `step` is `{ stage, part, round }`
 * @returns the matching received attempts, in record order
 */
function reissueStepReceivedAttemptsOf({ slice, module, step } = {}) {
  return reissueStepAttemptsOf({ slice, module, step })
    .filter((attempt) => textOf(attempt.status) === 'received')
}

/**
 * The old, not-yet-received task branches of one reissue step that a new registration has to continue.
 *
 * The latest attempt of each task decides the branch: a cancelled latest attempt is the one the next
 * registration would really replace when it uses the same taskId, while an open, unsettled or unreadable
 * latest attempt still blocks a new registration. A branch is only a replaceable cancellation when no
 * open attempt of the same task exists and no later attempt of that task was received; a task with a
 * received attempt is handled as the original delivery before this classification.
 * @param options - `{ slice, module, step }`
 * @returns `{ attempts, cancelled, blocking }`, each entry `{ taskId, attempt }`
 */
function reissueStepClosedBranchesOf({ slice, module, step } = {}) {
  const attempts = reissueStepAttemptsOf({ slice, module, step })
  const byTask = new Map()
  const unidentified = []
  for (const attempt of attempts) {
    const taskId = textOf(attempt.taskId)
    if (taskId === '') {
      unidentified.push(attempt)
      continue
    }
    const own = byTask.get(taskId) ?? []
    own.push(attempt)
    byTask.set(taskId, own)
  }
  const cancelled = []
  const blocking = []
  for (const [taskId, own] of byTask) {
    const latest = own[own.length - 1]
    const status = textOf(latest.status)
    if (status === 'cancelled') cancelled.push({ taskId, attempt: latest })
    else if (status !== 'received') blocking.push({ taskId, attempt: latest })
  }
  for (const attempt of unidentified) blocking.push({ taskId: '', attempt })
  return { attempts, cancelled, blocking }
}

/**
 * The one original receipt a new dispatch of this reissue step continues. A single taskId is
 * unambiguous; several received branches keep the accurate retrieval method instead of guessing one.
 * @param options - `{ slice, module, step }`
 * @returns `{ kind: 'original' | 'none' | 'ambiguous', attempt, taskId }`
 */
function reissueOriginalReceiptOf({ slice, module, step } = {}) {
  const received = reissueStepReceivedAttemptsOf({ slice, module, step })
  if (received.length === 0) return { kind: 'none', attempt: null, taskId: '' }
  const taskIds = [...new Set(received
    .map((attempt) => textOf(attempt.taskId))
    .filter((taskId) => taskId !== ''))]
  if (taskIds.length !== 1) return { kind: 'ambiguous', attempt: null, taskId: '' }
  return { kind: 'original', attempt: received[received.length - 1], taskId: taskIds[0] }
}

/**
 * The recovery-specific task id of a live same-part controlled recheck, or '' when none is active.
 *
 * While a controlled recheck is in force its issued book, trusted executor name and recovery task id
 * are the one registration identity the server accepts. A later range extension re-signs the book but
 * keeps that recovery task id; the original implementation attempt's task id is never a substitute for
 * it. Only the implementation step of an active recheck returns it, so ordinary re-sign flows keep
 * their existing number-taking.
 * @param slice - the Slice record read before the re-sign
 * @returns the recovery task id, or ''
 */
function activeRecheckTaskIdOf(slice) {
  const recovery = isPlainObject(slice?.reviewRecovery)
    && slice.reviewRecovery.mode === SAME_PART_RECHECK_MODE
    ? slice.reviewRecovery
    : null
  if (recovery === null) return ''
  const rawStatus = textOf(slice?.status)
  const baseStatus = rawStatus === 'blocked'
    ? textOf(slice?.blockedReason?.fromStatus)
    : rawStatus
  if (baseStatus !== 'implementing') return ''
  return textOf(recovery.taskId)
}

/**
 * The task identity and continuation lines of a new dispatch after a re-sign.
 *
 * With a received original the same taskId is continued with a new requestId; after a proven
 * cancellation of the current book the cancelled attempt's own taskId is continued. When no receipt
 * exists, the old attempts of the step decide the rest: a single cancelled task branch (whether it was
 * registered against the ordinary old book or the fresh re-sign book) is the one the next registration
 * will really replace, so its taskId is continued with a new requestId; several branches or an open
 * branch are never guessed. Only a step with no registration at all asks for a new taskId, without
 * looking up an original that does not exist.
 * @param options - `{ slice, module, step, latest, cancelled }`
 * @returns `{ kind, taskId, lines, nextPhrase }`
 */
function reissueRegisterIdentityOf({ slice, module, step, latest = null, cancelled = false } = {}) {
  // A controlled same-part recheck issued its own recovery task id; a range extension or risk-raise
  // re-sign during it must keep that very task id and only change the request key. Borrowing the original
  // implementation attempt's task id would be refused by the recovery's registration gate.
  const recoveryTaskId = activeRecheckTaskIdOf(slice)
  if (recoveryTaskId !== '') {
    return {
      kind: 'recovery',
      taskId: recoveryTaskId,
      lines: [
        `这次重签发生在原段受控补办中：登记继续沿用本次补办签发的专用任务号「${recoveryTaskId}」和新的 requestId，`
          + '旧 requestId 是旧尝试的重试键，不能拿来登记新派发；不要借用原实施尝试或别的支线的任务号。',
        `补办任务号取自本次补办记录的 taskId（review-recover 返回的 taskId / reviewRecovery.taskId，仍是「${recoveryTaskId}」）；`
          + '登记时任务号、最新有效任务书和最新受信执行者名字必须成对使用。'
      ],
      nextPhrase: `沿用补办专用任务号「${recoveryTaskId}」和新的 requestId 实名登记、派发、收件`
    }
  }
  const original = reissueOriginalReceiptOf({ slice, module, step })
  if (original.kind === 'original') {
    const attemptId = textOf(original.attempt?.attemptId)
    const taskId = original.taskId
    return {
      kind: 'original',
      taskId,
      lines: [
        `续办沿用原收件尝试 ${attemptId}（任务 ${taskId}）的同一个 taskId「${taskId}」和新的 requestId 登记这次新派发：`
          + '旧 requestId 是旧尝试的重试键，不能拿来登记新派发；换新 taskId 照样要占用派发额度，旧支线还可能被当成待整合支线挡住。',
        `原任务号从原 receive 返回的 view.attempt.taskId 取；不确定时用原尝试编号${attemptId === '' ? '' : ` ${attemptId}`}`
          + ' 调 delivery-attempt（op: \'reconcile\'）按原尝试对账，不要任取首条或最新别的支线，'
          + '仍查不到就停下核对原收件记录和 module.json 里的尝试记录。'
      ],
      nextPhrase: `按原收件尝试的同一个 taskId「${taskId}」和新的 requestId 实名登记、派发、收件`
    }
  }
  if (original.kind === 'ambiguous') {
    return {
      kind: 'ambiguous',
      taskId: '',
      lines: [
        '这一段轮有多条已收件支线：不能任取首条或最新别的支线当原任务号，续办沿用原收件尝试的同一个 taskId 和新的 requestId 登记'
          + '（旧 requestId 是旧尝试的重试键，不能拿来登记新派发；换新 taskId 照样要占用派发额度，旧支线还可能被当成待整合支线挡住）。',
        '原任务号从原 receive 返回的 view.attempt.taskId 取；不确定时用原尝试编号调 delivery-attempt'
          + '（op: \'reconcile\'）按原尝试对账，仍查不到就停下核对原收件记录和 module.json 里的尝试记录。'
      ],
      nextPhrase: '按原收件尝试的同一个 taskId（按上面的取法核对）和新的 requestId 实名登记、派发、收件'
    }
  }
  const cancelledTaskId = cancelled && isPlainObject(latest) ? textOf(latest.taskId) : ''
  if (cancelledTaskId !== '') {
    return {
      kind: 'cancelled',
      taskId: cancelledTaskId,
      lines: [
        `刚才取消的${reissueAttemptNameOf(latest)}：`
          + `这次重派沿用同一个 taskId「${cancelledTaskId}」和新的 requestId 登记（登记会把已取消的旧尝试标成被替换）；`
          + '不要借用别的支线任务号，也不要用旧 requestId。'
      ],
      nextPhrase: `沿用刚取消尝试的同一个 taskId「${cancelledTaskId}」和新的 requestId 实名登记、派发、收件`
    }
  }
  const branches = reissueStepClosedBranchesOf({ slice, module, step })
  if (branches.blocking.length > 0) {
    const list = [...branches.blocking, ...branches.cancelled]
      .map((item) => reissueBranchTextOf(item.attempt))
      .join('、')
    return {
      kind: 'pending',
      taskId: '',
      lines: [
        `这一段轮还有未收件的旧尝试（${list}）：不要换新 taskId，也不要直接登记新的派发；`
          + '先按尝试编号调 delivery-attempt（op: \'reconcile\'）对账、核实启动：已启动的等原件收件，'
          + '启动不明的先按记录核实，确认未启动或已停写后再按既有取消规则关闭并补齐停写证明。',
        '关闭后重签时，沿用被替换旧尝试的同一个 taskId 和新的 requestId 登记；不要用旧 requestId，'
          + '也不要换新 taskId，换了会留下未收件的旧支线，check 时会被当成未整合支线挡住。'
      ],
      nextPhrase: '先收件或按既有取消规则关闭这些旧尝试，再按同一个 taskId（按上面的取法核对）和新的 requestId 实名登记、派发、收件'
    }
  }
  if (branches.cancelled.length > 1) {
    const list = branches.cancelled.map((item) => reissueBranchTextOf(item.attempt)).join('、')
    return {
      kind: 'ambiguous',
      taskId: '',
      lines: [
        `这一段轮有多条已取消、未收件的旧任务支线（${list}）：不能任取首条或最新别的支线当被替换的任务号，`
          + '也不能换新 taskId 再添一条支线；先按尝试编号 reconcile 核对，再用这次重派真正接替的那条旧尝试的同一个 taskId 和新的 requestId 登记。',
        '同一任务再次登记才会把对应的已取消旧尝试标成被替换；不要用旧 requestId，也不要把别的支线的任务号借过来。'
      ],
      nextPhrase: '按这次重派真正接替的那条旧尝试的同一个 taskId（按上面的取法核对）和新的 requestId 实名登记、派发、收件'
    }
  }
  if (branches.cancelled.length === 1) {
    const { attempt, taskId } = branches.cancelled[0]
    const attemptId = textOf(attempt?.attemptId)
    return {
      kind: 'replaced',
      taskId,
      lines: [
        `旧任务书上的${reissueAttemptNameOf(attempt)}已经证实取消、不会再有它的回执或原件可收：`
          + `这次重派沿用同一个 taskId「${taskId}」和新的 requestId 登记（同一任务再次登记会把这次已取消的旧尝试标成被替换，`
          + '旧支线才算由同一任务的新交付接替；换新 taskId 会留下另一条未收件支线，check 时会被当成未整合支线挡住）；'
          + '不要用旧 requestId，也不要借用别的支线任务号。',
        `任务号取自已取消尝试 ${attemptId}（任务 ${taskId}）的记录；不确定时用这个尝试编号调 delivery-attempt（op: 'reconcile'）按原尝试对账，`
          + '不要任取首条或最新别的支线，仍查不到就停下核对原收件记录和 module.json 里的尝试记录。'
      ],
      nextPhrase: `沿用已证取消旧尝试的同一个 taskId「${taskId}」和新的 requestId 实名登记、派发、收件`
    }
  }
  if (branches.attempts.length > 0) {
    const list = branches.attempts.map((attempt) => reissueBranchTextOf(attempt)).join('、')
    return {
      kind: 'pending',
      taskId: '',
      lines: [
        `这一段轮已有旧尝试（${list}），但读不出哪一条是被取消、可被替换的旧支线：不能换新 taskId，也不要直接登记新的派发；`
          + '先按尝试编号 reconcile 核对记录，确认不是可替换的取消状态就先把它们收件或按既有取消规则关闭并补齐停写证明，再重签登记。',
        '不要借用别的支线任务号，也不要用旧 requestId；核对不清就停下，不要另开一条支线。'
      ],
      nextPhrase: '先按上面的取法核对旧尝试，再按同一个 taskId 和新的 requestId 实名登记、派发、收件'
    }
  }
  return {
    kind: 'new',
    taskId: '',
    lines: [
      '这次补范围或重签前还没有任何已收件尝试，没有原任务号可沿用：登记新派发时用新的 taskId 和新的 requestId，'
        + '不要借用已取消或别的支线的任务号。'
    ],
    nextPhrase: '按新的 taskId 和新的 requestId 实名登记、派发、收件'
  }
}

/**
 * Guidance lines when the re-sign book's latest attempt is already registered and not finished.
 *
 * A purely reserved record with no start fact may still be sent the original canonical message when the
 * original session confirms it was never delivered; a lost message can be fetched back by replaying the
 * same register key and parameters in that session without taking a new reservation. Once a start permit
 * is held or the start is unknown, the message must not be resent and reconciliation alone cannot prove
 * that nothing started.
 * @param attempt - the live attempt record of the fresh re-sign book
 * @returns the Chinese guidance lines
 */
function reissueActiveGuidanceLinesOf(attempt) {
  const attemptId = textOf(attempt?.attemptId)
  const status = textOf(attempt?.status)
  if (status === 'reserved' && !reissueStartTakenOf(attempt)) {
    const session = textOf(attempt?.session)
    const requestId = textOf(attempt?.requestId)
    const sessionText = session === '' ? '原会话' : `原会话 ${session}`
    const requestText = requestId === '' ? '原 requestId' : `原 requestId「${requestId}」`
    return [
      `这份重签任务书上的${reissueAttemptNameOf(attempt)}还是预占状态（已登记、还没有可核实的启动记录，也没有取过启动资格）：`
        + '如果原会话确认这次登记返回的规范消息还没有下发给执行者（例如在交给宿主前就中断了），可以由原会话把那条规范消息原样交给同一个受信执行者；'
        + '不要再登记新派发，也不要换新的 taskId、requestId 或再占一次额度。',
      `规范消息丢了的话，用${sessionText}、${requestText}和完全相同的登记参数重放一次 delivery-attempt（op: 'register'），`
        + '取回原来的 attemptId 和 dispatchMessage；同一重试键只复用原尝试，不会再占额度，不要换 requestId 或换会话。',
      '只在仍为预占、没有 startPermit 且原会话确认未下发时才能这样续发；已经取了启动资格（记录里有 startPermit）或启动情况不明时，'
        + '不能直接重发同一条规范消息，也不要绕开启动资格重新登记。',
      `下一步：先按这个尝试号调用 delivery-attempt（op: 'reconcile'，attemptId: '${attemptId}'）核对记录；`
        + 'reconcile 只读记录，证明不了它没有启动。确认它确实没有启动后，也要按既有取消流程补齐可信证据并关闭，再重新调用 slice-start 重签，不能直接另登记。'
    ]
  }
  const permit = isPlainObject(attempt?.startPermit) ? attempt.startPermit : null
  const permitText = permit === null
    ? ''
    : `，启动资格已经用掉（${textOf(permit.at) || '记录里的时间'}）`
  return [
    `这份重签任务书上的${reissueAttemptNameOf(attempt)}已经登记在途（${reissueActiveStatusTextOf(attempt)}${permitText}）：`
      + '不要再调用 delivery-attempt register 重新登记新派发，也不要换新的 taskId、新的 requestId 或再取启动资格；同一个任务同时只能有一个在途尝试。',
    `下一步：先按这个尝试号调用 delivery-attempt（op: 'reconcile'，attemptId: '${attemptId}'）对账、核实启动情况；`
      + '已经启动的等原件回来后用 op: \'receive\' 按同一个 attemptId 收件，启动不明的先按记录核实，不能直接重新派发，也不要重发原来的规范消息或另取启动资格；'
      + 'reconcile 只核对记录，不能证明它没有启动。',
    '确认它没有启动也不能直接另登记：先按既有取消流程关闭这次尝试并补齐停写证明，再重新调用 slice-start 重签。'
  ]
}

/**
 * Guidance lines when the re-sign book's latest attempt already received its original.
 *
 * A module restarted into a later plan only accepts normal deliveries with the original Tasker receipt
 * carrying this generation's task book fingerprint; the received reissue original alone is not enough
 * there, so the guidance names the receipt requirement. The first plan keeps the existing resultPath
 * guidance.
 * @param attempt - the live attempt record of the fresh re-sign book
 * @param options - `{ planGeneration }`; the current module plan generation, 1 for a module never restarted
 * @returns the Chinese guidance lines
 */
function reissueReceivedGuidanceLinesOf(attempt, { planGeneration = 1 } = {}) {
  const attemptId = textOf(attempt?.attemptId)
  const originalPath = textOf(attempt?.result?.path) || textOf(attempt?.artifactPath)
  const bookSha = textOf(attempt?.taskBookSha12).toLowerCase()
  const lines = [
    `这份重签任务书上的${reissueAttemptNameOf(attempt)}已经收下原件${originalPath === '' ? '' : `（${originalPath}）`}，预占已经转为已耗：`
      + '不要再调用 delivery-attempt register 登记新派发，也不要换 taskId 或 requestId，不会也不该再为它重复占用派发额度。'
  ]
  if (Number.isInteger(planGeneration) && planGeneration > 1) {
    const shaText = bookSha === ''
      ? '（当前记录里读不到本代任务书指纹，先核对当前任务书）'
      : `「${bookSha}」`
    lines.push(
      `下一步：用这个已收原件调用 check 时必须带上 Tasker 交回的原回执 receipt（回执里的 taskBookSha12 要是这一代任务书指纹${shaText}，即这次重签书任务书指纹），不能只传 resultPath；`
        + `resultPath 同时用尝试 ${attemptId} 的原件目的地${originalPath === '' ? '' : `：${originalPath}`}。`
        + '这是重新规划过的模块（第 2 代起）对正常检查的要求；check 通过后这次重签义务就结束，不要再走一遍登记或收件。'
    )
    return lines
  }
  lines.push(
    `下一步：直接用这个已收原件调用 check（resultPath 用尝试 ${attemptId} 的 artifactPath${originalPath === '' ? '' : `：${originalPath}`}），按当前候选重新检查；`
      + 'check 通过后这次重签义务就结束，不要再走一遍登记或收件。'
  )
  return lines
}

/**
 * The scope-stop sentences that name this check's received attempt and task, or - when the check has no
 * received attempt record to name - say how to locate the original task number without guessing.
 * @param delivery - the resolved check delivery (`{ v2Attempt }`)
 * @returns the Chinese sentences
 */
function scopeStopContinuationOf(delivery) {
  const attempt = isPlainObject(delivery?.v2Attempt) ? delivery.v2Attempt : null
  const attemptId = textOf(attempt?.attemptId)
  const taskId = textOf(attempt?.taskId)
  if (attemptId !== '' && taskId !== '') {
    return `这次停下没有发检查号：本次旧尝试是 ${attemptId}（任务 ${taskId}）。`
      + `续办沿用同一个 taskId「${taskId}」和新的 requestId 重新登记（旧 requestId 是旧尝试的重试键，不能拿来登记新派发；`
      + '换新 taskId 照样要占用派发额度，旧支线还可能被当成待整合支线挡住）；'
      + '原任务号从原 receive 返回的 view.attempt.taskId 取，不确定时用原尝试编号调 delivery-attempt'
      + '（op: \'reconcile\'）按原尝试对账，不要任取首条或最新别的支线。'
  }
  return '这次停下没有发检查号：续办沿用原收件尝试的同一个 taskId 和新的 requestId 重新登记'
    + '（旧 requestId 是旧尝试的重试键，不能拿来登记新派发；换新 taskId 照样要占用派发额度，旧支线还可能被当成待整合支线挡住）；'
    + '原任务号从原 receive 返回的 view.attempt.taskId 取，不确定时用原尝试编号调 delivery-attempt'
    + '（op: \'reconcile\'）按原尝试对账，不要任取首条或最新别的支线，仍查不到就停下核对原收件记录和 module.json 里的尝试记录。'
}

/**
 * The guide and hint of one reissue signing. A formal new dispatch gets its own host child name,
 * derived from the new book's unique path, so it cannot collide with the old child; a re-dispatch
 * after a proven cancellation passes the new name bound to the current attempt generation. The
 * guidance follows the real latest attempt state: only a genuinely new dispatch gets the registration
 * guide; an in-flight attempt is reconciled/verified/received by its own number and a received original
 * goes straight to check. Continuation hints and ordinary old-path dispatches elsewhere keep their
 * existing names.
 * @param options - `{ slice, module, sliceId, agent, context, resign, book, name, state }`; `state` is
 *   `{ kind: 'register' | 'active' | 'received', latest, cancelled }`
 * @returns `{ hint, guide, name }`; `guide.delivery` is null when no new registration is the next step
 */
function reissueGuideOf({
  slice, module, sliceId, agent, context, resign, book, name: givenName = '', state = null
}) {
  const base = childNameOf({ role: 'tasker', id: sliceId, slice })
  const formal = formalDeliveryOn(context) || isFormalBuiltinSlice(slice)
  const explicitName = textOf(givenName)
  const name = explicitName !== ''
    ? explicitName
    : (formal ? childNameWithMarker(base, reissueBookNameMarkerOf(book.path) || 'retry') : base)
  const hint = dispatchHint({ config: context.config, role: 'task', name, tools: context.tools, agent })
  const kind = textOf(state?.kind) || 'register'
  const recoveryTaskId = activeRecheckTaskIdOf(slice)
  if (kind === 'active' || kind === 'received') {
    const lines = kind === 'active'
      ? reissueActiveGuidanceLinesOf(state?.latest)
      : reissueReceivedGuidanceLinesOf(state?.latest, { planGeneration: planGenerationOf(module) })
    return {
      hint,
      name,
      ...(recoveryTaskId === '' ? {} : { taskId: recoveryTaskId }),
      delivery: null,
      guide: { controlled: isTeamDelivery(slice), delivery: null, lines }
    }
  }
  const baseGuide = dispatchGuideOf({
    slice,
    role: 'tasker',
    stage: resign.stage,
    part: resign.part,
    round: resign.round,
    taskBookPath: book.path,
    taskBookSha12: book.sha12,
    name: hint.name,
    example: hint.example,
    artifactLabel: resign.stage === 'fix' ? '修复交付文件' : '原件'
  })
  const identity = reissueRegisterIdentityOf({
    slice,
    module,
    step: { stage: resign.stage, part: resign.part, round: resign.round },
    latest: isPlainObject(state?.latest) ? state.latest : null,
    cancelled: state?.cancelled === true
  })
  const closeLine = formal
    ? '旧任务书仍然不能登记；用这份新任务书和受信执行者名字按上面的身份登记后再派发。'
    : '旧任务书仍然不能登记；用这份新任务书按上面的身份登记后再派发。'
  const guide = {
    ...baseGuide,
    lines: [...baseGuide.lines, ...identity.lines, closeLine]
  }
  return {
    hint,
    guide,
    name,
    delivery: guide.delivery,
    ...(identity.taskId === '' ? {} : { taskId: identity.taskId })
  }
}

/** Attempts of this reissue marker's exact step that were registered against its fresh book. */
function reissueAttemptsOf(slice, marker) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const stage = textOf(marker?.stage)
  const part = textOf(marker?.part)
  const round = marker?.round ?? null
  const bookPath = textOf(marker?.taskBookPath)
  const bookSha = textOf(marker?.taskBookSha12).toLowerCase()
  if (bookPath === '' || bookSha === '') return []
  return attempts.filter((attempt) => (
    isPlainObject(attempt)
    && textOf(attempt.role) === 'tasker'
    && textOf(attempt.stage) === stage
    && textOf(attempt.part) === part
    && (attempt.round ?? null) === round
    && pathKey(attempt.taskBookPath) === pathKey(bookPath)
    && textOf(attempt.taskBookSha12).toLowerCase() === bookSha
  ))
}

/**
 * The formal host child name for one reissue generation. The first generation keeps the book-path
 * marker from the signing order; a re-dispatch after a proven cancellation derives its name from the
 * plan generation, the next dispatch generation and the cancelled attempt it succeeds, so removing
 * the occupied old name never depends on a random guess or on the attempt id being used as the name.
 * @returns the host-safe child name
 */
function formalReissueNameOf({ slice, sliceId, context, module, marker, generation = 1, afterAttemptId = '' }) {
  const base = childNameOf({ role: 'tasker', id: sliceId, slice })
  const formal = formalDeliveryOn(context) || isFormalBuiltinSlice(slice)
  if (!formal) return base
  const planGeneration = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
  const token = generation <= 1 && afterAttemptId === ''
    ? (reissueBookNameMarkerOf(textOf(marker?.taskBookPath)) || 'retry')
    : `g${planGeneration}n${generation}${afterAttemptId === '' ? '' : `a${afterAttemptId}`}`
  return childNameWithMarker(base, token)
}

/**
 * Why a cancelled reissue attempt cannot yet be followed by a fresh named dispatch: its start/stop
 * proof is unknown, the dispatch allowance is spent, or the trusted host cannot prove the old writer
 * stopped. An empty string means the new name may be issued.
 * @returns a refusal sentence, or ''
 */
async function reissueRedispatchProblemOf({
  moduleDir, module, slice, sliceId, context, attempt, now
}) {
  if (attempt?.budget?.reserved === true || textOf(attempt?.startState) === 'unknown') {
    return `${sliceId} 最近一次重签尝试 ${textOf(attempt?.attemptId)} 取消后启动情况未知、预占仍未释放，`
      + '也没有证实停写：这次不能给新的派发名字，不能绕过未知的写者或额度；先核对并补齐停写证明再重签'
  }
  const budget = attemptBudgetOf(slice)
  if (Number.isSafeInteger(budget?.left) && budget.left <= 0) {
    return `${sliceId} 的派发额度已经用完（上限 ${String(budget.limit)} 次，已预占或已耗 ${String(budget.used)} 次）：`
      + '这次不能给新的派发名字，也没有占额度；要重派先请用户加额度或调整政策'
  }
  const stop = await writerStopCheckOf({
    module, moduleDir, sliceId, hostEvidence: context?.deliveryWriteEvidence, now,
    ...(await writerGateSeamOf(context, { moduleDir, module, slice, sliceId, phase: 'redispatch' }))
  })
  if (stop.ok !== true) {
    const why = Array.isArray(stop.problems) && stop.problems.length > 0
      ? stop.problems.join('；')
      : '可信宿主没有证明工作区里的旧写者都已停写'
    return `${sliceId} 最近一次重签尝试已取消，但停写还没有被证实：${why}${stop.notCovered ? `；${stop.notCovered}` : ''}。`
      + '这次没有给新的派发名字、没有写新任务书、没有改重签记录；先确认停写后再重签'
  }
  return ''
}

/**
 * The executor a formal check bound to the current reissue task book may continue, resolved from the
 * trusted re-sign record and the attempt that really received that book. A missing issued name, a
 * mismatched attempt binding or a name that is actually an attempt/host id stops the check instead of
 * falling back to the old `activeExecutor`; only a received attempt of this exact reissue step can
 * confirm the new executor.
 * @param options - `{ slice, sliceId, delivery, v2Book, checkWasFixing, checkFixRound }`
 * @returns `{ executor: { name, part, round } | null, problem: string }`
 */
function reissueExecutorResolutionOf({
  slice, sliceId, delivery, v2Book, checkWasFixing, checkFixRound
}) {
  if (!isFormalBuiltinSlice(slice)) return { executor: null, problem: '' }
  const marker = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  if (marker === null || marker.required !== true) return { executor: null, problem: '' }
  if (reissueObligationOf(slice) === null) return { executor: null, problem: '' }
  const stage = checkWasFixing ? 'fix' : 'implementation'
  if (marker.stage !== stage) return { executor: null, problem: '' }
  const policy = deliveryPolicyOf(slice)
  if (textOf(marker.policyId) !== textOf(policy?.policyId)) return { executor: null, problem: '' }
  const part = String(usageKey(slice))
  const round = checkWasFixing ? checkFixRound : null
  if (textOf(marker.part) !== part || (marker.round ?? null) !== round) return { executor: null, problem: '' }
  const bookPath = textOf(marker.taskBookPath)
  const bookSha = textOf(marker.taskBookSha12).toLowerCase()
  if (bookPath === '' || bookSha === '') return { executor: null, problem: '' }
  if (pathKey(bookPath) !== pathKey(v2Book?.path) || bookSha !== textOf(v2Book?.sha12).toLowerCase()) {
    return { executor: null, problem: '' }
  }
  const attempt = isPlainObject(delivery?.v2Attempt) ? delivery.v2Attempt : null
  if (attempt === null) {
    return {
      executor: null,
      problem: `${sliceId} 的重签任务书 ${bookPath} 还没有收到对应的原件尝试，不能确认执行者；先收件再 check`
    }
  }
  const sameStep = textOf(attempt.role) === 'tasker'
    && textOf(attempt.stage) === stage
    && textOf(attempt.part) === part
    && (attempt.round ?? null) === round
  const sameBook = pathKey(attempt.taskBookPath) === pathKey(bookPath)
    && textOf(attempt.taskBookSha12).toLowerCase() === bookSha
  if (!sameStep || !sameBook) {
    return {
      executor: null,
      problem: `${sliceId} 这次收到的尝试 ${textOf(attempt.attemptId)} 和当前重签步骤/新任务书对不上，`
        + '不能确认执行者；先核对记录后重新收件或 check'
    }
  }
  const name = textOf(marker.executorName)
  if (name === '') {
    return {
      executor: null,
      problem: `${sliceId} 重签后的任务书还没有受信执行者名字（重签记录没有签发名字）：`
        + `不能把已收尝试 ${textOf(attempt.attemptId)} 当成旧执行者继续，也不能拿尝试编号当执行者名字；`
        + '先重新调用 slice-start 重签取得新的执行者名字，再登记、收件和 check'
    }
  }
  const attemptId = textOf(attempt.attemptId)
  const childId = textOf(attempt.hostStart?.childId)
  const runId = textOf(attempt.hostStart?.runId)
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === 'lead'
    || name === attemptId || name === childId || name === runId) {
    return {
      executor: null,
      problem: `${sliceId} 重签记录里的执行者名字不可信（它等于尝试/宿主编号或不符合宿主命名规则）：`
        + '不能拿它继续，也不能改用尝试编号；先重新调用 slice-start 重签取得新的执行者名字'
    }
  }
  const expectedAttemptId = textOf(marker.executorAttemptId)
  if (expectedAttemptId === '' || expectedAttemptId !== attemptId) {
    return {
      executor: null,
      problem: `${sliceId} 重签记录绑定的是执行尝试 ${expectedAttemptId || '（还没绑定）'}，`
        + `这次已收的是尝试 ${attemptId}：无法确认这份交付来自当前受信重签执行者；`
        + '不能继续旧执行者，也不能把尝试编号当执行者名字；先按当前重签重新登记，或重新调用 slice-start 重签'
    }
  }
  return { executor: { name, part, round }, problem: '' }
}

/**
 * The Designer child name for a built-in design dispatch. Ordinary old-path dispatches keep the
 * existing name; a formal fresh dispatch that is not the Slice's first design attempt gets its own
 * name from this signing's issuance id, so a re-dispatch after a refused design does not collide with
 * the Designer child still held by the Lead session.
 * @returns the host-safe child name for this design dispatch
 */
function formalDesignDispatchNameOf({ slice, sliceId, context, written }) {
  const base = childNameOf({ role: 'designer', id: sliceId, slice })
  const formal = formalDeliveryOn(context) || isFormalBuiltinSlice(slice)
  if (!formal) return base
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const priorDesigner = attempts.some((attempt) => attempt?.role === 'designer' && attempt?.stage === 'design')
  if (slice?.status === 'planned' && !priorDesigner) return base
  const issuance = typeof written?.issuanceId === 'string' ? written.issuanceId.trim() : ''
  return childNameWithMarker(base, issuance === '' ? newDispatchId(currentTime(context)) : issuance)
}

/** The read-only preview of a pending reissue: no state, book, marker, authorization or file changes. */
function previewReissuedBookFromSliceStart({ slice, sliceId, resign, report, context }) {
  const stepText = `${resign.stage === 'fix' ? '修复' : '实现'}（第 ${resign.part} 段${resign.round === null ? '' : `，第 ${resign.round} 轮`}）`
  const lines = [
    `${sliceId}「${String(slice?.title ?? '')}」的重签预览：这次只读核对，没有写新任务书、没有改 Slice 状态或重签记录、没有占派发次数，也没有更换当前任务书。`,
    `待重签步骤：${stepText}；当前重签记录${textOf(resign.marker.taskBookPath) === '' ? '还没有可登记的新任务书' : '已有一份任务书'}。`,
    '下一步：确认后不带 preview 再调用一次 slice-start 正式重签；正式调用仍会核对调用者身份、项目授权和当前状态。'
  ]
  return {
    ok: true,
    preview: true,
    action: 'slice-start',
    sliceId,
    reissued: false,
    board: null,
    designTaskId: null,
    taskBookPath: null,
    sha12: null,
    taskBookSha12: null,
    dispatchMessage: null,
    dispatchHint: null,
    handoff: null,
    externalDispatch: null,
    delivery: null,
    warnings: [],
    convergenceReminderMinutes: convergenceReminderMinutes(context.config),
    ...(isPlainObject(report) ? report.fields : {}),
    text: lines.join('\n')
  }
}

/**
 * Re-sign the task book of a Slice blocked on a risk-raised reissue, using the existing `slice-start`
 * entry and the current trusted records/seam. No new interface is added: the Lead supplies the missing
 * guidance through the existing trusted facts/flow and calls `slice-start`; the server writes a fresh
 * book on a run-unique path and updates only the reissue marker. Status, policy, baseline, attempt
 * accounting and the old original/book bytes stay untouched; registration then uses the new book.
 * Formal identity and the project authorization are checked at the entrance and again in the final
 * write gate; an existing valid new book is reused instead of being replaced, and a refusal that
 * follows a newly written book removes that unneeded file and never points the marker at it.
 * @returns the action result naming the fresh book and the registration guide
 */
async function resignReissuedBookFromSliceStart({
  moduleDir, module, slice, sliceId, agent, context, resign
}) {
  const policy = deliveryPolicyOf(slice)
  const policyRisk = isPlainObject(policy) ? String(policy.risk ?? '') : ''
  const policyId = isPlainObject(policy) ? String(policy.policyId ?? '') : ''
  const grant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
  if (grant.problem !== '') {
    fail(`${sliceId} 这次重签没有进行：${grant.problem}；没有写新任务书、没有改模块，也没有更换当前任务书`)
  }
  // A book issued under another policy is not reusable: the current policy change means only a fresh
  // re-sign under the policy the Slice carries now can produce the next dispatch.
  const existing = textOf(resign.marker.policyId) === textOf(policyId) && policyId !== ''
    ? await existingReissueBookOf({ moduleDir, sliceId, marker: resign.marker })
    : null
  if (existing !== null) {
    const formal = formalDeliveryOn(context) || isFormalBuiltinSlice(slice)
    const marker = resign.marker
    const matched = reissueAttemptsOf(slice, marker)
    const latest = matched.length > 0 ? matched[matched.length - 1] : null
    const previousName = textOf(marker.executorName)
    let executorName = previousName
    let nextMarker = null
    let renamed = false
    if (formal) {
      const generation = Number.isInteger(marker.executorGeneration) && marker.executorGeneration >= 1
        ? marker.executorGeneration
        : 1
      if (latest === null) {
        // The book was signed without a dispatch name (for example by a failed check that reissued it).
        // There is no attempt yet, so naming the next dispatch is safe; persist it so retries are stable.
        if (executorName === '') {
          executorName = formalReissueNameOf({
            slice, sliceId, context, module, marker, generation, afterAttemptId: ''
          })
          if (executorName === '' || executorName === 'lead') {
            fail(`${sliceId} 的重签任务书没有可用的执行者名字：这次没有改重签记录，也没有另写文件`)
          }
          nextMarker = {
            executorName, executorAttemptId: '', executorAfterAttemptId: '', executorGeneration: generation
          }
        }
      } else {
        const status = textOf(latest.status)
        if (status === 'cancelled') {
          const alreadyMinted = textOf(marker.executorAttemptId) === ''
            && textOf(marker.executorAfterAttemptId) === textOf(latest.attemptId)
            && executorName !== ''
          if (!alreadyMinted) {
            const problem = await reissueRedispatchProblemOf({
              moduleDir, module, slice, sliceId, context, attempt: latest, now: currentTime(context)
            })
            if (problem !== '') fail(problem)
            let nextGeneration = generation + 1
            let candidate = formalReissueNameOf({
              slice, sliceId, context, module, marker, generation: nextGeneration,
              afterAttemptId: textOf(latest.attemptId)
            })
            while ((candidate === '' || candidate === 'lead' || candidate === executorName)
              && nextGeneration < 1000) {
              nextGeneration += 1
              candidate = formalReissueNameOf({
                slice, sliceId, context, module, marker, generation: nextGeneration,
                afterAttemptId: textOf(latest.attemptId)
              })
            }
            if (candidate === '' || candidate === 'lead' || candidate === executorName) {
              fail(`${sliceId} 取消后没有生成出可用的新执行者名字：这次没有写新任务书、没有改重签记录`)
            }
            executorName = candidate
            nextMarker = {
              executorName: candidate,
              executorAttemptId: '',
              executorAfterAttemptId: textOf(latest.attemptId),
              executorGeneration: nextGeneration
            }
            renamed = true
          }
        } else if (['reserved', 'running', 'unknown', 'received'].includes(status)) {
          // An in-flight or delivered reissue attempt keeps its issued name; a retry must not mint a
          // new one. Without a trusted issued name there is nothing to continue or fall back to.
          if (executorName === '') {
            fail(`${sliceId} 的重签尝试 ${textOf(latest.attemptId)} 已经在途或已收件，但重签记录里没有受信执行者名字：`
              + '不能新造一个名字、不能沿用旧执行者，也不能拿尝试编号当名字；先核对这次重签记录和实际执行者')
          }
        } else {
          fail(`${sliceId} 最近一次重签尝试 ${textOf(latest.attemptId)} 的状态是 ${status || '未知'}，`
            + '既不是在途也不是已取消：不能确认旧写者已停，也不能给新的派发名字；先核对记录再重签')
        }
      }
    }
    let updatedReuse = null
    const activeRecheck = isPlainObject(slice.reviewRecovery)
      && slice.reviewRecovery.mode === SAME_PART_RECHECK_MODE
    if (nextMarker !== null || activeRecheck) {
      const markerAt = currentTime(context)
      const syncedName = nextMarker !== null
        ? textOf(nextMarker.executorName)
        : textOf(resign.marker.executorName)
      updatedReuse = await updateModule(moduleDir, module.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        const liveMarker = isPlainObject(target.deliveryV2?.taskBookReissue)
          ? target.deliveryV2.taskBookReissue
          : {}
        if (nextMarker !== null) {
          target.deliveryV2 = {
            ...(target.deliveryV2 ?? {}),
            taskBookReissue: { ...liveMarker, ...nextMarker }
          }
        }
        // A range extension or risk raise during a controlled recheck leads here: the latest valid book
        // and the freshly minted executor name move onto the recovery record together, and the old
        // reissued book/name stop being registrable for the recheck. The recovery task number stays.
        const synced = syncRecheckRecoveryOf(target, {
          stage: resign.stage,
          part: resign.part,
          bookPath: existing.path,
          bookSha12: existing.sha12,
          executorName: formal ? syncedName : ''
        })
        if (synced && formal && /^[a-z][a-z0-9-]{0,31}$/.test(syncedName) && syncedName !== 'lead') {
          target.activeExecutor = { name: syncedName, part: resign.part, round: null }
        }
        return null
      }, grant.gate === null ? undefined : grant.gate.optionsOf())
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updatedReuse.module, at: markerAt })
      })
    }
    // The guidance follows the real latest attempt of this exact book and step/round: a cancellation
    // starts a genuinely new dispatch, an in-flight attempt is reconciled/received by its own number,
    // and a received original goes straight to check. A closed `replaced` record outside the formal
    // path is not a live state this guidance can act on.
    const guidanceLatest = formal || latest === null || textOf(latest.status) !== 'replaced' ? latest : null
    const guidanceStatus = textOf(guidanceLatest?.status)
    const state = guidanceLatest === null
      ? { kind: 'register', latest: null, cancelled: false }
      : guidanceStatus === 'cancelled'
        ? { kind: 'register', latest: guidanceLatest, cancelled: true }
        : guidanceStatus === 'received'
          ? { kind: 'received', latest: guidanceLatest }
          : { kind: 'active', latest: guidanceLatest }
    const { hint, guide, taskId: guideTaskId = '' } = reissueGuideOf({
      slice,
      module,
      sliceId,
      agent,
      context,
      resign,
      book: existing,
      name: formal ? executorName : '',
      state
    })
    const attemptLabel = reissueAttemptNameOf(guidanceLatest)
    const cancelledText = reissueCancelledAttemptTextOf(guidanceLatest)
    let reuseLines
    if (renamed) {
      reuseLines = [
        `取消后旧的执行者名字 ${previousName} 仍被占用，当前有效新任务书 ${existing.path}（指纹 ${existing.sha12}）改用新的受信执行者名字 ${executorName}；`
          + '这次只更新了重签记录里的执行者名字，没有另写任务书、没有改状态，也没有占派发额度。',
        `最近一次${cancelledText}，不会再有它的回执或原件可收；旧名字不要再用来同名派发。`
      ]
    } else if (state.kind === 'register' && state.cancelled === true) {
      reuseLines = [
        `当前已有有效的新任务书 ${existing.path}（指纹 ${existing.sha12}），最近一次${cancelledText}，不会再有它的回执或原件可收；`
          + (executorName === ''
            ? '这次没有重签、没有改状态或重签记录，也没有另写文件。'
            : `重签记录已签发新的受信执行者名字 ${executorName}；这次没有重签、没有改状态或重签记录，也没有另写文件。`)
      ]
    } else if (state.kind === 'register') {
      reuseLines = nextMarker !== null
        ? [
          `当前已有有效的新任务书 ${existing.path}（指纹 ${existing.sha12}），这次只给重签记录补上了受信执行者名字 ${executorName}；`
            + '这份重签书上还没有登记尝试，没有另写任务书、没有改状态，也没有占派发额度。'
        ]
        : [
          `当前已有有效的新任务书 ${existing.path}（指纹 ${existing.sha12}），这份重签书上还没有登记尝试；`
            + '这次没有重签、没有改状态或重签记录，也没有另写文件。'
        ]
    } else {
      reuseLines = [
        `当前已有有效的新任务书 ${existing.path}（指纹 ${existing.sha12}），这份重签书上最近一次是${attemptLabel}；`
          + '这次没有重签、没有改状态或重签记录，也没有另写文件。'
      ]
    }
    const dispatchable = guide.delivery !== null && guide.delivery !== undefined
    return {
      ok: true,
      action: 'slice-start',
      sliceId,
      reissued: false,
      existing: true,
      ...(renamed ? { renamed: true } : {}),
      taskBookPath: existing.path,
      sha12: existing.sha12,
      taskBookSha12: existing.sha12,
      ...(textOf(guideTaskId) === '' ? {} : { taskId: textOf(guideTaskId) }),
      delivery: dispatchable ? guide.delivery : null,
      dispatchHint: dispatchable ? hint : null,
      handoff: dispatchable
        ? {
          role: 'tasker',
          artifactPath: existing.path,
          sha12: existing.sha12,
          schemaVersion: 1
        }
        : null,
      text: withDocWarning([
        ...reuseLines,
        ...guide.lines
      ].join('\n'), null)
    }
  }
  const controlProblem = builtinDispatchProblemOf(slice, context)
  if (controlProblem !== '') {
    fail(`${sliceId} 这次重签没有进行：${controlProblem}；没有写新任务书、没有改模块，也没有更换当前任务书`)
  }
  const markerN = Number.isInteger(resign.marker.checkN) ? resign.marker.checkN : null
  // The check number in the marker is the obligation's baseline (how many checks existed when it was
  // written), not the book name suffix: a normal range continuation before the first check has 0, so
  // its first passing check can close the obligation. The book name still uses a positive ordinal.
  const keepCheckN = markerN !== null ? markerN : (Array.isArray(slice.checks) && slice.checks.length > 0 ? slice.checks.length : 1)
  const n = keepCheckN >= 1 ? keepCheckN : (Array.isArray(slice.checks) && slice.checks.length > 0 ? slice.checks.length : 1)
  let newBookPath = ''
  let built = null
  let hint = null
  let guide = null
  let reissueTaskId = ''
  let updated = null
  const at = currentTime(context)
  try {
    built = await riskReissueBookOf({
      moduleDir,
      module,
      slice,
      sliceId,
      context,
      wasFixing: resign.stage === 'fix',
      fixingRound: resign.stage === 'fix' ? resign.round : null,
      deliveryPart: resign.part,
      scope: Array.isArray(slice.scope) ? slice.scope : [],
      n,
      identity: randomUUID(),
      policyId,
      policyRisk
    })
    if (built.book === null) {
      fail(`${sliceId} 这次重签还不达标：${built.problems.join('；')}；`
        + '没有写新任务书、没有改模块；按当前政策补齐后可以再调用 slice-start 重签，旧任务书仍不能登记')
    }
    newBookPath = built.book.path
    const preparedGuide = reissueGuideOf({
      slice,
      module,
      sliceId,
      agent,
      context,
      resign,
      book: built.book,
      state: { kind: 'register', latest: null, cancelled: false }
    })
    hint = preparedGuide.hint
    guide = preparedGuide.guide
    reissueTaskId = textOf(preparedGuide.taskId)
    const formalDispatch = formalDeliveryOn(context) || isFormalBuiltinSlice(slice)
    const executorFields = formalDispatch
      ? {
        executorName: preparedGuide.name,
        executorAttemptId: '',
        executorAfterAttemptId: '',
        executorGeneration: 1
      }
      : {}
    updated = await updateModule(moduleDir, module.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      const liveMarker = isPlainObject(target.deliveryV2?.taskBookReissue)
        ? target.deliveryV2.taskBookReissue
        : {}
      const nextMarker = {
        ...liveMarker,
        ...executorFields,
        policyId: String(policy?.policyId ?? ''),
        risk: policyRisk,
        stage: resign.stage,
        part: resign.part,
        round: resign.round,
        taskBookPath: built.book.path,
        taskBookSha12: built.book.sha12,
        missing: [],
        required: true,
        checkN: keepCheckN,
        at
      }
      if (!formalDispatch) {
        // No trusted name is issued on a non-formal path; never keep an older name/binding on the marker.
        delete nextMarker.executorName
        delete nextMarker.executorAttemptId
        delete nextMarker.executorAfterAttemptId
        delete nextMarker.executorGeneration
      }
      target.deliveryV2 = {
        ...(target.deliveryV2 ?? {}),
        taskBookReissue: nextMarker
      }
      // A re-sign during an active controlled recheck supersedes the recovery book and its executor
      // name: the recovery record moves to this latest valid book/name so the same registration and
      // check gates accept exactly one book and task, and the previous books stay only as history.
      const syncName = formalDispatch ? textOf(preparedGuide.name) : ''
      const synced = syncRecheckRecoveryOf(target, {
        stage: resign.stage,
        part: resign.part,
        bookPath: built.book.path,
        bookSha12: built.book.sha12,
        executorName: syncName
      })
      if (synced && formalDispatch && /^[a-z][a-z0-9-]{0,31}$/.test(syncName) && syncName !== 'lead') {
        target.activeExecutor = { name: syncName, part: resign.part, round: null }
      }
      return null
    }, grant.gate === null ? undefined : grant.gate.optionsOf())
  } catch (error) {
    if (newBookPath !== '') await rm(newBookPath, { force: true }).catch(() => {})
    throw error
  }
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
  })
  return {
    ok: true,
    action: 'slice-start',
    sliceId,
    reissued: true,
    taskBookPath: built.book.path,
    sha12: built.book.sha12,
    taskBookSha12: built.book.sha12,
    ...(reissueTaskId === '' ? {} : { taskId: reissueTaskId }),
    delivery: guide.delivery,
    dispatchHint: hint,
    handoff: {
      role: 'tasker',
      artifactPath: built.book.path,
      sha12: built.book.sha12,
      schemaVersion: 1
    },
    text: withDocWarning([
      `已按当前政策重签 ${sliceId} 的${resign.stage === 'fix' ? '修复' : '实现'}任务书：${built.book.path}（指纹 ${built.book.sha12}）。`,
      '这次只重签任务书并更新重签记录：没有重拍基线、没有改政策、没有加派发额度，也没有改动旧原件。',
      ...guide.lines
    ].join('\n'), updated.docWarning)
  }
}

/**
 * Action `slice-start`: create the task chain, write the Designer task book, mark the slice as
 * being designed. With `preview: true` it only reports the alignment: no task book, no state change,
 * no dispatch counted, no task board taken.
 * @param params - `{ moduleDir, sliceId }`, plus optional `waiveDesign` / `userQuote` / `preview`
 * @param context - action context (`exec.agent`, teams, tools, config, pluginRoot)
 * @returns the task book path, fingerprint, dispatch message and model hint; a preview answer carries
 *   the alignment fields only
 */
/**
 * Whether this Slice's protocol record was installed through the project trial consent ledger.
 *
 * A Slice that already runs the protocol it chose keeps that record, but its continuation still has to
 * be judged by the real project authorization and by the policy its final range really hits. The
 * isolated pilot that installed the protocol by omission carries its own authorization reference and
 * keeps the path it always had.
 * @param slice - one Slice record
 * @returns true when the frozen policy names the project trial consent as its authorization source
 */
function consentChosenProtocolOf(slice) {
  if (!isTeamDelivery(slice)) return false
  const authorization = deliveryPolicyOf(slice)?.authorization
  return isPlainObject(authorization) && String(authorization.source ?? '') === 'project-consent'
}

/**
 * Why this call may not go on because the host already cancelled it, or '' when it may.
 * @param context - action context (`exec.signal`)
 * @returns a Chinese sentence, or ''
 */
function cancelledCallProblemOf(context) {
  return context?.exec?.signal?.aborted === true ? '这次调用在发布前被中断（signal 已中止）' : ''
}

/**
 * The last gate one explicit protocol choice passes before the start write replaces the state file.
 *
 * The entrance checks run outside the module lock and long before the write: the range, the guidance,
 * the baseline and the task book all happen in between. This gate is asked again inside the lock, once
 * per attempt to replace the state file. `beforeSelect` may still await the host's session service and
 * the real git probes; the store's own synchronous `select` re-reads the cancellation, the consent
 * state and the host's project authorization in the same tick as the rename. A grant taken back, a
 * caller that is no longer the live root session, a project that moved, a cancelled call or a version
 * that moved all stop the write before anything is published.
 * @param options - `{ context, exec, moduleDir, sliceId, state, binding, planGeneration }`
 * @returns `{ optionsOf(hooks) }`; `hooks` are the caller's own `beforeCommit` / `onRejected`
 */
function consentStartGateOf({ context, exec, moduleDir, sliceId, state, binding, planGeneration }) {
  const expectedState = `${state.state}|${state.decisionId}`
  const signatureOf = (module) => {
    const live = consentStateOf(module)
    return `${live.state}|${live.decisionId}`
  }
  const refuse = (why) => fail(`${sliceId} ${why}；没有写状态、没有扣派发，也没有覆盖旧任务书、基线引用或改前记录`)
  let root = null
  const assertSync = (selection = {}) => {
    if (exec.signal?.aborted === true) refuse('这次开工在发布前被中断（signal 已中止）')
    const locked = selection?.original ?? null
    if (signatureOf(locked) !== expectedState) refuse('这次开工在发布前项目试用授权状态变了')
    const candidate = Array.isArray(selection?.candidates) ? selection.candidates[0] : null
    const target = findSlice(candidate, sliceId)
    const judged = authorizeWith(context, authorizationFactsOf({
      call: { moduleDir },
      module: candidate,
      slice: target,
      scope: { sliceId, planGeneration },
      grant: { caller: exec.agent ?? null, root }
    }))
    if (judged !== 'authorized') refuse(`这次开工在发布前项目授权末核没通过（${authorizationProblemOf(judged)}）`)
  }
  const beforeSelect = async (selection = {}) => {
    if (exec.signal?.aborted === true) refuse('这次开工在发布前被中断（signal 已中止）')
    const capability = startCapabilityProblemOf(context)
    if (capability !== '') refuse(`这次开工在发布前能力变了（${capability}）`)
    const caller = await consentCallerOf({ context, exec })
    if (caller.problem !== '') refuse(`${caller.problem}（开工发布前复核）`)
    root = caller.root
    const locked = selection?.original ?? null
    if (signatureOf(locked) !== expectedState) refuse('这次开工在发布前项目试用授权状态变了')
    const ownership = await assessProjectOwnership({ module: locked, moduleDir, context })
    if (!ownership.ok) refuse(`${ownership.problem}（开工发布前复核）`)
    const problem = bindingProblemOf(binding, ownership.binding)
    if (problem !== '') refuse(`已有的项目试用授权和现在的项目现场对不上（${problem}）（开工发布前复核）`)
  }
  return {
    beforeSelect,
    assertSync,
    optionsOf({ beforeCommit = null, onRejected = null } = {}) {
      return {
        ...(typeof beforeCommit === 'function' ? { beforeCommit } : {}),
        ...(typeof onRejected === 'function' ? { onRejected } : {}),
        beforeSelect,
        select: (selection = {}) => {
          assertSync(selection)
          return 0
        }
      }
    }
  }
}

export async function sliceStart(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'slice-start', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  // The protocol choice is read before anything else, so a wrong spelling is refused even on a
  // preview: a preview stays read-only, but it must not look like it accepted a mode change.
  const startMode = deliveryModeParamOf(params, 'slice-start')
  if (startMode.problem !== '') fail(startMode.problem)
  const current = await readModule(moduleDir)
  assertModuleOpen(current)
  // The outline is only one way into a Slice: a direct mode synthesizes an approved one, and C may have
  // its outline or its approval stage skipped by the user. module-doc owns the one predicate for every
  // shape, so this action cannot grow a second idea of "ready".
  if (!outlineReadyForSlices(current)) {
    fail(`大纲还不能开工（现在：${outlineStateTextOf(current)}）；先和用户把大纲/批准处理好，再调用 slice-start`)
  }
  const slice = findSlice(current, sliceId)
  const taskGuidanceGiven = params.taskGuidance !== undefined && params.taskGuidance !== null
  if (taskGuidanceGiven && params.preview === true) {
    fail('参数 taskGuidance 只用于实际开工，不用于 preview；没有发起审批、没有写书、没有改模块')
  }
  // A direct dependency whose own delivery record exists but cannot be read is not delivered, not waived
  // and not startable: its status and its waiver are not facts about a record nobody could read, so no
  // path of this start (a re-sign, a preview, a direct start, a Designer dispatch) goes on as if it were.
  const damagedDependency = damagedDependencyProblemOf(current, slice, sliceId)
  if (damagedDependency !== null) fail(damagedDependency)
  // A failed check that raised the policy risk may have stopped because the new tier's minimum
  // guidance was not yet recorded. `slice-start` is the existing dispatch entry: after the trusted
  // facts/seam are supplemented, calling it here re-signs a fresh book for the current step. This is
  // not a new start: no baseline, policy, status or dispatch count is touched. A preview remains
  // read-only, and a marker whose state no longer matches refuses instead of becoming a normal start.
  const resign = pendingReissueForResignOf(current, slice)
  if (resign !== null) {
    if (taskGuidanceGiven) {
      fail(`${sliceId} 这次是重签任务书，不是直接实现开工：taskGuidance 只用于受控普通入口 V2 的 A1/无设计直接实现；`
        + '重签只复用已批准的持久指导，不接收新候选；没有发起审批、没有写书、没有改模块')
    }
    if (params.preview !== undefined && typeof params.preview !== 'boolean') {
      fail('参数 preview 必须是 true 或 false')
    }
    if (params.preview === true) {
      return previewReissuedBookFromSliceStart({
        slice, sliceId, resign, report: alignmentReportOf(current, sliceId), context
      })
    }
    return resignReissuedBookFromSliceStart({
      moduleDir, module: current, slice, sliceId, agent, context, resign
    })
  }
  const reissueStateProblem = reissueStateProblemOf(sliceId, slice)
  if (reissueStateProblem !== '') fail(reissueStateProblem)
  const restate = (slice.status === 'designed' && slice.designStale === true)
    || (slice.status === 'blocked' && slice.blockedReason?.kind === 'split')
  const startable = slice.status === 'planned' || slice.status === 'designing' || restate
  if (!startable) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，开始设计只用于还没开工、设计中、设计稿过期或要求拆分的 Slice`)
  }
  const byId = new Map((current.slices ?? []).map((item) => [item?.id, item]))
  // A dependency the user agreed to stop waiting for is not missing any more: the waiver was recorded when
  // the stop it caused was resolved, so starting this Slice again keeps the user's decision.
  const waivers = isPlainObject(slice.dependencyWaivers) ? slice.dependencyWaivers : {}
  const missing = (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])
    .filter((id) => !DELIVERED_STATUSES.includes(byId.get(id)?.status) && !Object.hasOwn(waivers, id))
  if (missing.length > 0) {
    const gone = missing.filter((id) => {
      const status = byId.get(id)?.status
      return status === 'reverted' || status === 'abandoned'
    })
    if (gone.length > 0) {
      // A dependency that was taken back or given up on is not "not delivered yet": waiting would never
      // end, so the caller is told what the way out is instead of a wait that cannot finish.
      fail(`${sliceId} 依赖的 ${gone.join('、')} 已经结束但没有交付（退回或放弃），等不到它了；`
        + '和用户商量后：要这一片继续就 resolve 记录豁免（同意不等它们），否则 abandon 这一片、'
        + '或者 replan 重新安排')
    }
    fail(`${sliceId} 依赖的 ${missing.join('、')} 还没有交付，等它们交付后再开始`)
  }
  // A dependency whose revert did not finish is not an intact delivery, whatever its status still says:
  // its content already went back locally while the server side is unknown. A recorded waiver is a
  // decision about waiting, not about this incident, so it does not open this gate.
  const partial = (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])
    .filter((id) => unresolvedRevertPartialOf(byId.get(id)))
  if (partial.length > 0) {
    fail(`${sliceId} 依赖的 ${partial.join('、')} 的退回没有做完（本地已退、服务端未退或未知）：`
      + '它现在不能当已交付的依赖；先 status 核对现场，和用户商量后再决定这一片要不要继续')
  }
  // A dependency whose P4 delivery no longer matches its last check is not an intact delivery either,
  // whatever its status still says: a per-item revert interrupted before it could write anything leaves
  // no record at all. The user's own submit of the same known changelist is proved as submitted instead
  // of being judged by the pending-only reading, so a delivered dependency stays usable afterwards. A
  // recorded waiver is a decision about waiting, not about this incident, so it does not open this gate.
  // A caller that may not take the strict P4 path at all cannot re-prove such a dependency, so it is
  // refused here instead of consuming the dependency silently; the two older generations keep their own
  // path and are not touched by this. Nothing is written when this stops the start.
  for (const id of (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])) {
    const dependency = byId.get(id)
    if (!isPlainObject(dependency) || !DELIVERED_STATUSES.includes(dependency.status)) continue
    try {
      await assertP4DeliveryStillIntact(moduleDir, current, dependency, context, { requireStrict: true })
    } catch (error) {
      fail(`${sliceId} 依赖的 ${id} 现在不能当已交付的依赖（${String(error?.message ?? error)}）：`
        + '先 status 核对现场，和用户商量后再决定这一片要不要继续')
    }
  }
  // Which kinds of decision this Slice already has behind it is worked out before any dispatch: every
  // successful answer carries it, and a gap only asks the Lead to confirm with the user first.
  const alignment = alignmentReportOf(current, sliceId)
  const preview = params.preview
  if (preview !== undefined && typeof preview !== 'boolean') {
    fail('参数 preview 必须是 true 或 false')
  }
  // An empty code-extension list for a P4 workspace means no code file may change at all, so no
  // design can be written for this Slice. Stopping here is the one place that keeps the task book
  // from ever asking for a scope it would have to reject; nothing is dispatched and nothing counts.
  const startWorkspace = workspaceOf(current, slice)
  if (startWorkspace.vcs === 'p4' && codeExtensionsOf(context.config).length === 0) {
    const reason = `${sliceId} 在 P4 工作区 ${String(slice.workspace ?? '')}，但配置里的代码扩展名是空列表：`
      + '这个 Slice 一个代码文件都不能改，没法定设计范围。先和用户确认要放开哪些代码扩展名'
      + '（改插件的 p4CodeExtensions 设置），再重新调用 slice-start。'
    return {
      ok: false,
      ...(preview === true ? { preview: true } : {}),
      needsUser: true,
      reason,
      text: reason,
      handoff: null
    }
  }
  // A preview stops here: the alignment is the whole answer, and the waiver, the team mode and the
  // dispatch route are only judged by the real call the Lead makes once the discussion is complete.
  if (preview === true) {
    return previewSliceStart({ slice, sliceId, report: alignment, context })
  }
  // A real start (not the read-only preview above) is an advancing step: a blocking revert journal of
  // this Slice or of one of its dependencies stops it before any design task book, baseline or state
  // write. The same rule is asked again inside the state write lock below.
  const startJournalProblem = await revertJournalGateProblemOf({
    moduleDir, module: current, slice, sliceId, dependencies: true
  })
  if (startJournalProblem !== null) fail(startJournalProblem)
  const mode = modeOf(current, slice)
  // The protocol this start runs under is fixed before the task book is rendered: the first real start of
  // a never-started Slice becomes a new-protocol Slice in the same write, a re-dispatch (and a Slice that
  // already started and went back to `planned`) keeps whatever protocol it began with.
  const firstReviewFlow = firstStartReviewFlowOf(slice)
  const startReviewFlow = effectiveReviewFlowOf(slice, firstReviewFlow)
  const quoteParam = typeof params.userQuote === 'string' ? params.userQuote.trim() : ''
  // The delivery protocol is fixed exactly once: in the same write that first moves a Slice that never
  // started out of `planned`. A Slice that already ran, or one that was returned to `planned`, keeps the
  // record it has, and a record this version cannot read stops the start instead of falling back.
  refuseBrokenDelivery(slice, sliceId)
  const pilot = deliveryPilotOn(context)
  // Once the trusted project-trial choice capability is installed, leaving the parameter out is the
  // ordinary protocol: the isolated install may no longer be reached by omission, before an enable,
  // after it and after a stop alike. A pure isolated pilot without that capability keeps its original
  // behaviour, and a Slice that already started keeps whatever protocol it began with.
  const choiceInstalled = consentChoiceInstalledOf(context)
  // An explicit protocol choice is the caller's own decision, not the isolated exercise: it is judged
  // by the consent ledger, and it takes the place of the isolated install for this one call.
  const selection = startSelectionOf({
    slice, requested: startMode.present, started: sliceHasStarted(slice)
  })
  if (selection.kind === 'refuse') fail(`${sliceId}：${selection.problem}`)
  if (selection.kind === 'install' && firstReviewFlow !== 2) {
    fail(`${sliceId} 这次显式选择新交付协议开工，但这一片不是首次真实开工的 planned 片；`
      + '没有改状态、没有扣派发，也没有退回旧链')
  }
  const consentInstall = selection.kind === 'install' && firstReviewFlow === 2
  const pilotInstall = pilot && !choiceInstalled && !startMode.present && !isTeamDelivery(slice)
    && firstReviewFlow === 2
  // A per-call review tier is written in the same start write, so the frozen risk floor has to see
  // it too; a low tier only lowers an unset default and can never override a design or hard floor.
  const startReviewTier = typeof params.reviewTier === 'string' && REVIEW_TIERS.includes(params.reviewTier)
    ? params.reviewTier
    : undefined
  let pilotDelivery = null
  let pilotAuthorization = null
  let consentReference = null
  let consentGate = null
  if (pilotInstall) {
    const waiverQuote = String(activeModuleWaiverOf(current)?.quote ?? '')
    pilotAuthorization = {
      quote: quoteParam !== '' ? quoteParam : waiverQuote,
      source: quoteParam !== '' ? 'slice-start' : 'module-waiver'
    }
    if (pilotAuthorization.quote === '') {
      fail(`${sliceId} 要按新交付协议开工，必须带上用户授权的原话 userQuote（或已登记的模块级豁免原话）；`
        + '没有授权引用就不能固定协议、政策与改前基准')
    }
  } else if (consentInstall) {
    const exec = isPlainObject(context?.exec) ? context.exec : {}
    const caller = await consentCallerOf({ context, exec })
    if (caller.problem !== '') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但${caller.problem}；`
        + '没有改状态、没有扣派发，也没有退回旧链')
    }
    const capability = startCapabilityProblemOf(context)
    if (capability !== '') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但${capability}；`
        + '没有改状态、没有扣派发，也没有退回旧链')
    }
    const state = consentStateOf(current)
    if (state.state === 'broken') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但这个模块的项目试用授权记录读不出来（${state.problem}）；`
        + '先核对 module.json，这次没有改状态、没有扣派发')
    }
    if (state.state !== 'enabled') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但这个模块没有生效中的项目试用授权`
        + `（现在：${state.state === 'disabled' ? `已由决定 ${state.decisionId} 停用` : '还没有授权决定'}）；`
        + '先由 decide 带上 deliveryMode 请宿主审批，这次没有改状态、没有扣派发')
    }
    const ownership = await assessProjectOwnership({ module: current, moduleDir, context })
    if (!ownership.ok) fail(`${sliceId} 这次显式选择新交付协议开工，但${ownership.problem}`)
    const bindingProblem = bindingProblemOf(state.record.project, ownership.binding)
    if (bindingProblem !== '') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但已有的项目试用授权不是给这个项目现场写的（${bindingProblem}）；`
        + '这次没有改状态、没有扣派发')
    }
    const consentDecision = (Array.isArray(current.contract?.decisions) ? current.contract.decisions : [])
      .find((decision) => isPlainObject(decision) && String(decision?.id ?? '') === state.decisionId) ?? null
    const consentQuote = typeof consentDecision?.userQuote === 'string' ? consentDecision.userQuote.trim() : ''
    if (consentQuote === '') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但授权决定 ${state.decisionId} 里没有用户原话，没法留授权引用；`
        + '这次没有改状态、没有扣派发')
    }
    pilotAuthorization = { quote: consentQuote, source: 'project-consent' }
    consentReference = {
      quote: consentQuote,
      source: 'project-consent',
      at: String(state.record.at ?? ''),
      asOf: state.decisionId,
      decisionId: state.decisionId,
      hostCallId: String(state.record.hostCall?.callId ?? ''),
      approvedRevision: state.record.approvedRevision
    }
    consentGate = consentStartGateOf({
      context, exec, moduleDir, sliceId, state, binding: ownership.binding,
      planGeneration: planGenerationOf(current)
    })
  }
  const deliveryInstall = pilotInstall || consentInstall
  // The per-area gate belongs to the protocol this start really runs. It is asked only after the actual
  // choice is fixed - a persisted V2 record being continued, an explicit consent install, or the
  // isolated pilot install - so an ordinary legacy start that omits deliveryMode under an installed
  // trusted composition keeps the old path and never probes P4 here. A controlled start that lacks the
  // binding is still refused here instead of falling back to pure Git or the old path.
  if (isTeamDelivery(slice) || deliveryInstall) {
    const startWorkspaceRefusal = await mixedWorkspaceRefusalOf({
      module: current, slice, sliceId, context, moduleDir, phase: 'slice-start'
    })
    if (startWorkspaceRefusal !== null) fail(startWorkspaceRefusal)
  }
  // `waiveDesign` keeps working on an older module through the old per-Slice waiver record below. On a
  // module with a managed workflow it means the user skips the design stage now, so the skip is recorded
  // as a real rule (with their own words) instead of only living as a parameter, and the Slice starts
  // implementing: with the design gone there is no design to confirm and no baseline to take either.
  let workModule = current
  let workSlice = slice
  let pendingSkip = null
  const v2Waive = params.waiveDesign === true && mode !== 'C' && (deliveryInstall || isTeamDelivery(slice))
  if (params.waiveDesign === true && mode !== 'C') {
    const moduleWaiver = activeModuleWaiverOf(current)
    const quote = quoteParam !== '' ? quoteParam : String(moduleWaiver?.quote ?? '')
    if (quote === '') {
      fail(`跳过 ${sliceId} 的设计必须带用户原话 userQuote，不能只凭参数就跳过；`
        + '旧的模块级 waiveDesign 豁免也可以，但新模块要留用户自己的话')
    }
    const waiveAt = currentTime(context)
    const skipRecord = {
      stages: ['design', 'design-confirm'], scope: 'once', sliceId, userQuote: quote,
      at: waiveAt, source: 'slice-start'
    }
    if (v2Waive) {
      // On the delivery protocol the skip is part of the start transaction: compute the effective
      // policy/book/guidance against an in-memory copy, and carry the skip record into the one state
      // write that really starts the Slice. A guidance refusal therefore changes no revision, file or
      // dispatch count; a success writes the skip and the start together.
      pendingSkip = skipRecord
      workModule = structuredClone(current)
      recordSkip(workModule, skipRecord)
      workSlice = findSlice(workModule, sliceId)
    } else {
      const recorded = await updateModule(moduleDir, current.revision, (draft) => {
        findSlice(draft, sliceId)
        // Skipping the design only saves the design and its confirmation: the baseline still runs, and a
        // no-baseline Slice has to be asked for by the user in its own skip record.
        recordSkip(draft, skipRecord)
        return null
      })
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: recorded.module, at: waiveAt })
      })
      workModule = recorded.module
      workSlice = findSlice(recorded.module, sliceId)
    }
  }
  // Mode A1 and any Slice whose design stage is skipped start implementation straight away: there is no
  // Designer to dispatch and no design to confirm, so the range comes from the caller and the normal
  // implementation dispatch is reused with only the design step absent.
  if (directImplementationOf(workModule, workSlice)) {
    const { scope } = await directScopeOf({
      params, moduleDir, module: workModule, slice: workSlice, sliceId, context,
      installing: deliveryInstall
    })
    // A Slice that already runs the protocol it chose through the project trial consent is continued
    // under the real project authorization, never under the enable/disable switch: the trial may be
    // stopped and this Slice still has to be able to go on, while a grant that was taken back stops the
    // continuation before anything is written. Its final range is re-resolved against the frozen policy
    // and written by the same state write, so the policy this start hands to the Tasker really covers
    // the files it names. An isolated pilot that installed the protocol by omission keeps its own path.
    let directGate = consentGate
    let directPolicyUpdate = null
    if (consentGate === null && selection.kind === 'continue' && consentChosenProtocolOf(workSlice)) {
      // The persisted choice decides that this continuation is judged, never the volatile switch of this
      // instance; and a call the host already cancelled may not start it.
      const cancelled = cancelledCallProblemOf(context)
      if (cancelled !== '') {
        fail(`${sliceId} ${cancelled}；这次续办没有拍基线、没有改状态、没有扣派发`)
      }
      const capability = startCapabilityProblemOf(context)
      if (capability !== '') {
        fail(`${sliceId} 是显式选择新交付协议后已经在途的片，续办前必须由受信组合装好交付能力；${capability}：`
          + '这次没有拍基线、没有改状态、没有扣派发')
      }
      const businessGrant = await deliveryBusinessGrantOf({
        moduleDir, module: current, slice: workSlice, context
      })
      if (businessGrant.problem !== '') fail(businessGrant.problem)
      if (businessGrant.gate === null) {
        fail(`${sliceId} 是显式选择新交付协议后已经在途的片，续办前必须核对当前调用者和项目授权；`
          + '当前工具实例没有拿到可用于写回的业务授权，这次没有拍基线、没有改状态、没有扣派发')
      }
      directGate = businessGrant.gate
      const planned = await deliveryPolicyUpdatePlanOf({
        moduleDir,
        module: current,
        slice: workSlice,
        context,
        scope,
        design: null,
        patchFiles: [],
        action: 'slice-start',
        expectedRevision: current.revision
      })
      if (!planned.ok) fail(planned.problem)
      directPolicyUpdate = planned.update === null ? null : { ...planned.update, action: 'slice-start' }
    }
    // A direct start takes its real range first: the policy frozen in the same write as the baseline
    // names the approved scope and the rules its concrete files actually hit.
    if (deliveryInstall && pilotAuthorization !== null) {
      pilotDelivery = await initialDeliveryOf({
        module: workModule,
        slice: workSlice,
        context,
        scope,
        design: null,
        quote: pilotAuthorization.quote,
        source: pilotAuthorization.source,
        reviewTier: startReviewTier,
        ...(consentReference === null ? {} : { authorization: consentReference })
      })
    }
    // A Slice that already started under the protocol keeps the record it has: this start only publishes
    // the baseline it never took, together with the repository commit of that moment. Installing a new
    // record here would throw away the policy and the evidence of the start that really happened, and
    // passing nothing would leave a direct re-start with no boundary to compare a later revert against.
    const directDelivery = pilotDelivery !== null
      ? pilotDelivery
      : ((pilot || v2Waive) && isTeamDelivery(workSlice) ? workSlice.deliveryV2 : null)
    return startDirectImplementation({
      moduleDir, module: workModule, slice: workSlice, sliceId, agent, context, scope, mode,
      userQuote: quoteParam, overrides: sliceOverridesOf(params),
      pilot: directDelivery !== null, delivery: directDelivery,
      ...(pendingSkip === null ? {} : { pendingSkip }),
      consentGate: directGate,
      policyUpdate: directPolicyUpdate,
      installing: deliveryInstall,
      ...(taskGuidanceGiven ? { taskGuidance: params.taskGuidance } : {})
    })
  }
  if (taskGuidanceGiven) {
    fail(`${sliceId} 这次不是 A1/无设计的直接实现开工：taskGuidance 只用于受控普通入口 V2 的直接实现；`
      + '没有发起审批、没有写书、没有改模块')
  }
  // The waiver is judged last: the outline, the dependencies and the P4 code list still decide whether
  // the Slice may start at all, and only then may the Designer dispatch itself be skipped.
  const waiveDesign = params.waiveDesign
  if (waiveDesign !== undefined && typeof waiveDesign !== 'boolean') {
    fail('参数 waiveDesign 必须是 true 或 false')
  }
  const moduleWaiver = activeModuleWaiverOf(current)
  const waiverQuote = typeof params.userQuote === 'string' ? params.userQuote.trim() : ''
  const inheritWaiver = moduleWaiver !== null && waiveDesign !== false
  const sliceWaiver = waiveDesign === true && waiverQuote !== ''
  if (waiveDesign === true && moduleWaiver === null && waiverQuote === '') {
    fail(`豁免 ${sliceId} 的 Designer 必须带用户原话 userQuote，或者先用 decide（waiveDesign: true）登记模块级豁免；两者都没有时不能跳过 Designer。`)
  }
  // A design-first start pauses before any baseline: its initial policy is fixed with the protocol in
  // the same write that enters `designing`, while the final policy is re-evaluated at confirmation.
  if (deliveryInstall && pilotAuthorization !== null) {
    pilotDelivery = await initialDeliveryOf({
      module: current,
      slice,
      context,
      scope: Array.isArray(slice.scope) ? slice.scope : [],
      design: null,
      quote: pilotAuthorization.quote,
      source: pilotAuthorization.source,
      reviewTier: startReviewTier,
      ...(consentReference === null ? {} : { authorization: consentReference })
    })
  }
  if (inheritWaiver || sliceWaiver) {
    return startWaivedSlice({
      moduleDir, module: current, slice, sliceId, moduleWaiver, inheritWaiver, quote: waiverQuote, context,
      alignment, delivery: pilotDelivery, consentGate
    })
  }
  const dispatch = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'designer',
    nativeExecutor: nativeExecutorActive(context),
    // The hint the Lead copies names this same effort; checking and hinting one dispatch together keeps
    // the printed call from promising a level the check never validated.
    effort: designerEffortFor(current, slice, context.config)
  })
  if (!dispatch.ok) {
    return {
      ok: false,
      needsUser: true,
      reason: dispatch.problems.join('；'),
      handoff: null,
      text: dispatchText('slice-start', dispatch)
    }
  }
  // An external Designer never gets a host subagent, so its book asks for one JSON answer instead of
  // two files, and the reply carries the argument object the Lead passes to the external tool.
  if (dispatch.external === true) {
    // The explicit project-trial choice is a built-in choice only: an external Designer route would hand
    // the Slice to a channel this tool instance does not control, so it is refused before any task book,
    // dispatch directory, state write or external call exists.
    if (consentGate !== null) {
      fail(`${sliceId} 这次显式选择新交付协议开工，但这个实例把 Designer 派到了外部 CLI：`
        + '显式选择只走受信内置通道；这次没有写任务书、没有改状态、没有扣派发，也没有调用外部通道')
    }
    // An external Designer on a Slice that runs (or is about to run) the new delivery protocol is a V2
    // dispatch: it needs the external-channel adapter explicitly installed by the trusted composition,
    // writes the protocol record and the dispatch in the same state write, and is measured by the V2
    // dispatch quota only. Without the adapter the combination is still refused before anything is
    // dispatched, so a pilot can never be silently started under the old flow.
    const pilotExternal = pilotDelivery !== null || isTeamDelivery(slice)
    if (pilotExternal) {
      const adapter = context?.deliveryExternal
      if (!isPlainObject(adapter) || typeof adapter.provenance !== 'function') {
        const reason = `${sliceId} 这次开工走新交付协议，但外部 Designer 通道没有安装显式的外部适配（deliveryExternal）：`
          + '这次没有派发、也没有写任何状态。可以改用宿主子智能体派 Designer（这次的交付记录会保留），'
          + '或者由受信组合装上外部通道后再走外部设计'
        return { ok: false, needsUser: true, reason, handoff: null, text: reason }
      }
    }
    // A pilot external dispatch is admitted and accounted by the frozen V2 dispatch quota at
    // registration; the old per-Slice dispatch counter is not spent a second time for it. Every other
    // path keeps the old budget exactly as before.
    if (!pilotExternal && !canDispatch(slice, context.config)) {
      return budgetStop('slice-start', { moduleDir, module: current, sliceId, slice, config: context.config, context })
    }
    return startExternalDesign({
      moduleDir, module: current, slice, sliceId, agent, context, dispatch, restate, alignment, mode,
      overrides: sliceOverridesOf(params),
      delivery: pilotDelivery,
      externalPilot: pilotExternal,
      consentGate
    })
  }
  // A Slice on the delivery protocol hands this dispatch to the frozen V2 ledger: whether this start
  // installs it, or the host adapter and the existing record already run it, the same choice decides
  // the admission and the accounting, so the dispatch is never free on one side and counted on the other.
  const designControlled = formalDeliveryOn(context) && (pilotDelivery !== null || isTeamDelivery(slice))
  const v2Design = pilotDelivery !== null || designControlled
  if (!v2DispatchAccounted(slice, { pilot: v2Design }) && !canDispatch(slice, context.config)) {
    return budgetStop('slice-start', { moduleDir, module: current, sliceId, slice, config: context.config, context })
  }
  // A Slice that already selected the formal built-in channel cannot be re-started on an instance
  // without the delivery adapter: no old book, no old guidance, no board or record change.
  const designControlProblem = builtinDispatchProblemOf(slice, context)
  if (designControlProblem !== '') fail(designControlProblem)
  const taskBookPaths = { design: designTaskBookPathOf(moduleDir, sliceId) }
  if (consentGate !== null) {
    // The Designer book of an explicit choice is signed after the state write, so an old signing is
    // never lost to a refused start; a path that is not a plain missing place or an ordinary file is
    // still refused here, before anything is written.
    const bookState = await taskBookPathStateOf(taskBookPaths.design)
    if (bookState.state !== 'missing' && bookState.state !== 'file') {
      fail(`${sliceId} 这次显式选择新交付协议开工，但设计任务书 ${taskBookPaths.design} 现在不是「不存在」也不是普通旧文件；`
        + '只有确实不存在才按新建处理，这次没有改状态、没有扣派发')
    }
  }
  const reuse = isPlainObject(slice.board) && slice.board.callerId === String(agent.id)
  // A Slice on the delivery protocol dispatches no fixed role chain: the Lead hands the book to a child
  // it chose, so no board task is created here. Everything that needs the book still gets it.
  const boardResult = pilotDelivery !== null
    ? { board: null, warning: null }
    : await boardResultOf(() => (reuse
      ? ensureBoard({ teams: context.teams, agent, slice, taskBookPaths, slots: ['design', 'impl'] })
      : createChain({ teams: context.teams, agent, slice, taskBookPaths })))
  const board = boardResult.board
  const designTaskId = isPlainObject(board?.tasks?.design) ? board.tasks.design.id : null
  const warnings = []
  if (boardResult.warning !== null) warnings.push(boardResult.warning)
  if (restate && designTaskId !== null) {
    const reopened = await reopenTask({ teams: context.teams, agent, taskId: designTaskId })
    if (reopened.warning !== null) warnings.push(reopened.warning)
  }
  // Same as the external path: a warning about the diagram standard setting belongs to the Lead, so it
  // goes into the reminder line and into the returned `warnings` instead of being dropped.
  const diagrams = await diagramStandardOf(context)
  if (diagrams.warning !== undefined) warnings.push(diagrams.warning)
  const prompt = designerPrompt({
    module: current,
    slice,
    pluginRoot: context.pluginRoot,
    sliceDir: sliceDirOf(moduleDir, sliceId),
    designTaskId,
    codeExtensions: codeExtensionsOf(context.config),
    standardPaths: { diagrams },
    profiles: effectiveCodeProfiles(context.config),
    files: Array.isArray(slice?.scope) ? slice.scope : [],
    // A managed mode changes what the book asks for; null keeps the legacy per-Slice design book.
    workflowMode: mode === 'C' ? null : mode,
    effort: designerEffortFor(current, slice, context.config),
    reviewFlow: startReviewFlow,
    // A delivery-protocol Slice needs the controlled dispatch: the book names the destination the
    // registration generates instead of the old fixed result path.
    controlled: v2Design,
    // The real V2 test, including the first start whose protocol record is published by this same
    // action: an old reviewFlow 2 Slice without a delivery record keeps the legacy designer book.
    deliveryV2: isTeamDelivery(slice) || pilotDelivery !== null
  })
  // An explicit protocol choice signs its Designer book as part of the state write it belongs to: the
  // bytes are staged first, published inside the lock after the gate's own checks, and put back when
  // that write is refused. A book that could not be signed therefore never leaves a `designing` Slice
  // behind, an old signing at that path survives a refused start, and a signing another session made
  // in the meantime is never overwritten. Every other path keeps writing the state first, exactly as
  // before, so the old two generations and an ordinary re-dispatch do not change at all.
  const stagedDesignBook = consentGate === null
    ? null
    : await stageTaskBook(taskBookPaths.design, prompt, { controlled: v2Design })
  const designWatchAt = currentTime(context)
  // Save the board and the state before writing the task book: if that write fails, a retry finds the
  // same tasks instead of building a second set.
  const writeDesignDraft = (draft) => {
    const target = findSlice(draft, sliceId)
    if (target.status === 'blocked' && target.blockedReason?.kind === 'split') {
      resolveStop(draft, sliceId, '重新开始设计', designWatchAt)
    }
    ensureMetricsCapture(target, designWatchAt)
    if (firstReviewFlow === 2) target.reviewFlow = 2
    if (pilotDelivery !== null) target.deliveryV2 = pilotDelivery
    // The same write that opens this formal design fixes the selection of the built-in channel.
    if (designControlled) markFormalBuiltin(target, { at: designWatchAt, source: 'slice-start' })
    // Going back to the normal Designer path ends this Slice's waiver but never erases it: the record
    // is kept as history so the earlier round can still be audited.
    archiveSliceWaiver(target)
    target.status = 'designing'
    target.blockedReason = null
    const overrides = sliceOverridesOf(params)
    if (typeof overrides.focus === 'string') target.focus = overrides.focus
    if (typeof overrides.reviewTier === 'string') target.reviewTier = overrides.reviewTier
    if (!v2DispatchAccounted(target, { pilot: v2Design })) countDispatch(target)
    if (board !== null) target.board = board
    // Dispatching back to the built-in Designer drops the external record: only the task book the
    // newest dispatch wrote may be delivered.
    target.designDispatch = null
    return null
  }
  // The book of an explicit choice is published inside the lock, after the gate's own checks and before
  // the state replacement, and a write that is then refused puts it back. A publication that fails
  // therefore never leaves a `designing` Slice behind, and a signing another session made at that path
  // in the meantime is never overwritten.
  const designWriteOptions = consentGate === null
    ? undefined
    : consentGate.optionsOf({
      beforeCommit: async () => {
        await stagedDesignBook.publish()
      },
      onRejected: async ({ outcome } = {}) => {
        if (outcome === 'unknown') {
          return {
            note: '设计任务书已经换成这次开工的新签发，但状态写入结果说不准；没有回滚，'
              + '先人工核对 module.json 和任务书再继续'
          }
        }
        const restored = await stagedDesignBook.restore()
          .catch((error) => ({ restored: false, reason: reasonOf(error) }))
        if (restored?.restored === true) return { note: '设计任务书已经恢复成这次开工之前的那一份' }
        if (restored?.reason === 'replaced') {
          return { note: '设计任务书没有恢复：路径上现在是别的会话签发的文件，原样保留；先人工核对再继续' }
        }
        return { note: '这次签发没有发布到设计任务书路径，原有文件原样保留' }
      }
    })
  let updated
  let designLanded = false
  try {
    updated = await updateModule(moduleDir, current.revision, writeDesignDraft,
      withRevertJournalRecheck(designWriteOptions ?? {}, { moduleDir, sliceId, dependencies: true }))
    designLanded = true
  } finally {
    // A signing that never reached its write (or already published and was restored) leaves nothing
    // behind next to the book path. What the replaced signing still needs as its only copy stays,
    // because this write did not land.
    if (stagedDesignBook !== null) await stagedDesignBook.discard({ landed: designLanded }).catch(() => {})
  }
  const written = stagedDesignBook === null
    ? await writeTaskBook(taskBookPaths.design, prompt, { controlled: v2Design })
    : stagedDesignBook
  // A formal re-dispatch (for example after a design was refused before it was accepted) needs its own
  // host child name; the first formal design and the ordinary old path keep the existing name.
  const designName = formalDesignDispatchNameOf({ slice, sliceId, context, written })
  // The watch goes out only now, after the task book really exists: a book that could not be written
  // hands the Lead no dispatch parameters at all, so nothing may be left waiting for a Designer that was
  // never sent anywhere. A dispatch without a watch loses only the reminder; a watch without a dispatch
  // turns every later answer into a false alarm, so failing on this side is the safe one.
  const watched = await updateModule(moduleDir, updated.module.revision, (draft) => {
    recordDispatchWatch(findSlice(draft, sliceId), {
      role: 'designer', name: designName, part: null, round: null, at: designWatchAt,
      controlled: v2Design
    })
    return null
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at: designWatchAt })
    metrics.onModuleCommitted?.({
      moduleDir,
      preModule: updated.module,
      postModule: watched.module,
      at: designWatchAt
    })
    const rel = sliceRelPath(sliceDirOf(moduleDir, sliceId), written.path)
    if (rel !== null) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: watched.module,
        sliceId,
        at: designWatchAt,
        items: [{ relPath: rel, bytes: writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, false) }]
      })
    }
    registerRoleDispatch(context, {
      moduleDir,
      module: watched.module,
      sliceId,
      role: 'designer',
      stage: 'design',
      part: null,
      round: null,
      taskBookPath: written.path,
      sha12: written.sha12,
      parentSessionId: String(agent?.id ?? ''),
      at: designWatchAt,
      deliveryControlled: v2Design
    })
  })
  // The book really exists and the watch is on record, so the host is asked for the one-shot reminder of
  // this very dispatch. A scheduler that refuses only degrades the answer: the dispatch is already
  // committed, and the passive banner of every later answer still applies.
  const reminder = await armDispatchReminder({
    moduleDir,
    module: watched.module,
    sliceId,
    committedRevision: watched.module.revision,
    previousScheduleId: dispatchWatchScheduleIdOf(slice),
    context,
    agent
  })
  const hint = dispatchHint({
    config: context.config, role: 'designer', name: designName,
    // The model effort is part of the dispatch parameters, not only of the book: the Lead copies this
    // example, so it has to name the effort this mode really runs with (A1 dispatches no Designer).
    effort: designerEffortFor(current, slice, context.config),
    tools: context.tools, agent
  })
  const parts = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    v2Design
      ? `已为 ${sliceId}「${slice.title}」${restate ? '重新签发' : '签发'}设计任务书`
        + `${designTaskId === null ? '' : `（任务板卡片 ${designTaskId}）`}；尚未交给 Designer，先按下面的登记指引登记后再发送。`
      : `已把 ${sliceId}「${slice.title}」${restate ? '重新交给' : '交给'} Designer${designTaskId === null ? '' : `（任务 ${designTaskId}）`}。`,
    // The gap and the whole table are named right after the line that says what happened, before the
    // book and the dispatch message: the Lead reads that far even when it stops reading here.
    ...alignmentTextLines(alignment),
    `任务书：${written.path}`,
    `任务书指纹：${written.sha12}`
  ]
  // A delivery-protocol Slice needs the controlled dispatch: the Lead registers it and forwards the
  // message registration answers with, never the plain book message (it names no attempt and no
  // original destination, so the adapter would pass it through as an ordinary instruction).
  if (warnings.length > 0) parts.push(`提醒：${warnings.join('；')}。`)
  const reminderNote = dispatchReminderNote(reminder)
  if (reminderNote !== null) parts.push(reminderNote)
  if (v2Design) {
    parts.push(
      '',
      '下一步：这次走新交付协议的受控派发，先调 delivery-attempt（op=register，role=designer，stage=design）登记这次派发：',
      `taskBookPath 用 ${written.path}，taskBookSha12 用 ${written.sha12}；`,
      ...V2_REGISTER_IDENTITY_LINES,
      `登记返回的 dispatchMessage 才是要原样发给子智能体 ${hint.name} 的消息；设计稿仍按任务书写在 ${sliceId} 目录里，交付原件交回登记返回的 artifactPath。`,
      `派发参数：${hint.example}`
    )
  } else {
    parts.push(
      '',
      `下一步：把下面这段消息原样发给子智能体 ${hint.name}。`,
      '',
      dispatchMessage(written.path, written.sha12),
      '',
      `派发参数：${hint.example}`
    )
  }
  return {
    ok: true,
    action: 'slice-start',
    sliceId,
    board,
    designTaskId,
    taskBookPath: written.path,
    sha12: written.sha12,
    handoff: { role: 'designer', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 },
    dispatchMessage: v2Design ? null : dispatchMessage(written.path, written.sha12),
    ...(v2Design
      ? {
        delivery: {
          next: 'register',
          action: 'delivery-attempt',
          op: 'register',
          sliceId,
          role: 'designer',
          stage: 'design',
          taskBookPath: written.path,
          taskBookSha12: written.sha12,
          note: V2_REGISTER_NOTE
        }
      }
      : {}),
    dispatchHint: hint,
    ...(startReviewFlow === null ? {} : { reviewFlow: startReviewFlow }),
    convergenceReminderMinutes: convergenceReminderMinutes(context.config),
    warnings,
    ...alignment.fields,
    text: withDocWarning(parts.join('\n'), watched.docWarning)
  }
}

/**
 * Keep a board task that could not be completed on the Slice, so the same session can finish only that
 * task later instead of taking the result back a second time.
 * @param options - `{ moduleDir, sliceId, pending }`
 */
async function keepPendingBoardTask({ moduleDir, sliceId, pending }) {
  try {
    const fresh = await readModule(moduleDir)
    await updateModule(moduleDir, fresh.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      if (isPlainObject(target)) target.pendingBoardTask = pending
      return null
    })
  } catch {
    /* the failure is already reported as a warning; nothing here may undo the accepted result */
  }
}

/**
 * The one outline file a built-in Auto->C delivery may hand in: the pending outline inside this Slice's
 * directory. An explicit `outlinePath` is accepted only there, so a receipt can never name - and this
 * action never reads - a file outside the Slice the task book belongs to.
 * @param options - `{ params, moduleDir, sliceId }`
 * @returns the absolute path of the expected outline file
 */
function outlineSourcePathOf({ params, moduleDir, sliceId }) {
  const sliceDir = sliceDirOf(moduleDir, sliceId)
  const raw = params?.outlinePath
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return join(sliceDir, 'outline.json')
  }
  if (typeof raw !== 'string') fail('参数 outlinePath 必须是绝对路径')
  if (!isAbsolutePath(raw)) fail('参数 outlinePath 必须是绝对路径')
  const given = resolveAbsolute(raw)
  if (!isInside(given, sliceDir)) {
    fail(`参数 outlinePath 必须放在 ${sliceDir} 里面；Auto 的大纲只收这一片目录里的文件`)
  }
  return given
}

/**
 * The one file a built-in design delivery hands in, worked out once so the receipt is checked against
 * exactly the file this action then reads: the design JSON (with its design.md) for a normal design, or
 * the pending outline for an Auto dispatch that picked C. A missing design JSON is a real shape of the
 * Auto mode, not a missing answer.
 * @param options - `{ params, moduleDir, sliceId, mode }`
 * @returns `{ kind: 'design' | 'outline', path, designPath, mdPath, label }`
 */
async function builtinDesignSourceOf({ params, moduleDir, sliceId, mode }) {
  const designJsonPath = designJsonPathOf(moduleDir, sliceId)
  const designMdPath = designMdPathOf(moduleDir, sliceId)
  if (mode !== 'auto') {
    return { kind: 'design', path: designJsonPath, designPath: designMdPath, mdPath: designMdPath, label: '设计稿 JSON' }
  }
  const designJsonExists = await stat(designJsonPath)
    .then((info) => info.isFile())
    .catch(() => false)
  if (designJsonExists) {
    return { kind: 'design', path: designJsonPath, designPath: designMdPath, mdPath: designMdPath, label: '设计稿 JSON' }
  }
  return {
    kind: 'outline', path: outlineSourcePathOf({ params, moduleDir, sliceId }), designPath: '', mdPath: '', label: '待批准大纲'
  }
}

/**
 * Store the pending outline an Auto design dispatch generated when it decided the module needs the full
 * C flow. Nothing here approves anything: the outline becomes a draft the user still has to confirm,
 * and no Slice starts before that. The writing itself belongs to `module-actions` (the same code
 * `outline-ingest` uses), so the generated outline and an imported one end up in one shape.
 * @param options - `{ moduleDir, module, slice, sliceId, agent, context, outline }`
 * @returns the `needsUser` answer that hands the draft outline back to the Lead
 */
async function ingestGeneratedOutline({
  moduleDir, module, slice, sliceId, agent, context, outline, deliveryGate = null
}) {
  const rawSlices = Array.isArray(outline?.slices) ? outline.slices : (Array.isArray(outline) ? outline : null)
  if (!Array.isArray(rawSlices) || rawSlices.length === 0) {
    fail('Auto 判定走 C 模式时必须交出待批准大纲的 slices 数组；没有大纲就分不清整个模块要分几片')
  }
  // The design task of this dispatch is answered by the outline; it is completed after the outline is
  // really stored, so a failed write leaves the task open instead of losing it.
  const designTaskId = isPlainObject(slice?.board?.tasks?.design) ? slice.board.tasks.design.id : null
  // The revision this ingest read at its start is the one the outline may be written over: a skip or an
  // upgrade that landed while the Designer was out makes this a late delivery the writer must refuse.
  const applied = await applyGeneratedOutline(moduleDir, rawSlices, {
    workflow: 'C', context, expectedRevision: module.revision, deliveryGate
  })
  const warnings = []
  if (designTaskId !== null) {
    const done = await completeOrKeepPending({
      teams: context.teams, agent, taskId: designTaskId, slot: 'design', at: currentTime(context)
    })
    if (done.warning !== null) warnings.push(done.warning)
  }
  const ids = Array.isArray(applied?.ids) ? applied.ids : []
  const lines = [
    `Auto 的设计派发判定这个模块走 C（完整流程）：已写入 ${ids.length > 0 ? ids.length : rawSlices.length} 个 Slice 的待批准大纲。`,
    ...(applied?.approvalSkipped === true
      ? [
        '用户之前登记过跳过大纲批准：这份大纲已经可以直接开工，不再需要 outline-approve。',
        '下一步：直接从 S01 开始 slice-start。'
      ]
      : [
        '大纲还是草稿，任何 Slice 都还没有开工；现在不能直接 slice-start。',
        '下一步：把大纲和用户逐条确认，然后调用 outline-approve；批准后再从第一个 Slice 开始。'
      ])
  ]
  for (const note of Array.isArray(applied?.notes) ? applied.notes : []) lines.push(note)
  if (Array.isArray(applied?.warnings)) warnings.push(...applied.warnings)
  if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
  // A skip the user registered ahead of time may already make this outline ready: then nothing waits for
  // the user any more and the answer says to start the first Slice. Otherwise the draft needs approval.
  const outlineReady = applied?.outlineReady === true
  return {
    ok: true,
    action: 'design-ingest',
    sliceId,
    autoWorkflow: 'C',
    needsUser: !outlineReady,
    approvalSkipped: applied?.approvalSkipped === true,
    outlineReady,
    outlineIds: ids,
    warnings,
    text: lines.join('\n')
  }
}

/**
 * The prose design document that was part of one formal design hand-over, or a refusal.
 *
 * A controlled design's JSON lives at the destination the registration generated, while design.md stays
 * the companion the book asked for. Only the receipt the host verified at receive time can say which
 * bytes that companion was: the record keeps its path and its verified digest, and the business step
 * reads exactly those bytes. A later edit - with no receipt, or with a freshly computed digest - is not
 * that delivery.
 * @param options - `{ attempt, mdPath, sliceId }`; `attempt` is the received attempt record
 * @returns the prose text of that very hand-over
 */
async function verifiedCompanionDesignMdOf({ attempt = null, mdPath = '', sliceId = '' } = {}) {
  const recorded = isPlainObject(attempt?.result?.companion) ? attempt.result.companion : null
  if (recorded === null) {
    fail(`${sliceId} 这次正式设计的回执没有把 design.md 的路径和摘要一起交回来：`
      + '磁盘上现在的 design.md 不能算那次交接的一部分；请让 Designer 按任务书带回 designPath 和 designMdSha12，'
      + '重新收件后再解释设计')
  }
  if (pathKey(String(recorded.path ?? '')) !== pathKey(String(mdPath ?? ''))) {
    fail(`${sliceId} 交接记录里的设计稿是 ${String(recorded.path ?? '')}，不是任务书要求的 ${String(mdPath ?? '')}：`
      + '先核对这次派发的配套文件，不要拿别的文件当设计正文')
  }
  let bytes
  try {
    bytes = await readFile(mdPath)
  } catch (error) {
    fail(`读不到设计稿 ${String(mdPath ?? '')}（${error?.code ?? '未知错误'}）`)
  }
  // The very bytes read once are both interpreted and judged: the full digest when the record has one
  // (this version), the short fingerprint otherwise (records written before it), so no second read can
  // slip different bytes past the comparison.
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const expectedFull = String(recorded.sha256 ?? '').toLowerCase()
  const expectedShort = String(recorded.sha12 ?? '').toLowerCase()
  const matches = expectedFull !== '' ? sha256 === expectedFull : (expectedShort !== '' && sha256.slice(0, 12) === expectedShort)
  if (!matches) {
    fail(`${sliceId} 的 design.md 字节和尝试 ${String(attempt?.attemptId ?? '')} 收下时核对过的那份不一致：`
      + '收件之后换过内容，不能把新写的正文当那次交付；请让 Designer 重新收件或按同号原件重交')
  }
  return bytes.toString('utf8')
}

/**
 * Verify the adopted formal built-in design body (`design.md`) used by one recovery.
 *
 * A formal B design is stored as two originals: the received design JSON and its companion prose body.
 * Recovery already proves every received JSON original still matches its accepted fingerprint, but the
 * prose body lives beside them and is what the Tasker reads as the design. The companion record the
 * host verified at receive time fixes its path and full digest; this re-reads exactly that file and
 * compares the same full digest, at the recovery entrance and again under the lock. The original body
 * passes; a replaced, emptied or missing body refuses. Lean A2 designs carry no prose body and are left
 * as they are, and no external or older history is reached from here.
 * @param options - `{ slice, moduleDir, sliceId }`
 * @returns `{ checked, designPath }`; `checked` is false when this Slice has no formal prose body
 */
export async function verifiedRecoveredDesignBodyOf({ slice, moduleDir, sliceId } = {}) {
  if (!isFormalBuiltinSlice(slice)) return { checked: false, designPath: '' }
  const design = isPlainObject(slice?.design) ? slice.design : null
  if (design === null) return { checked: false, designPath: '' }
  const storedMd = typeof design.md === 'string' ? design.md.trim() : ''
  const jsonPath = typeof design.json === 'string' ? design.json.trim() : ''
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const designAttempts = attempts.filter((attempt) => isPlainObject(attempt)
    && String(attempt.role ?? '') === 'designer' && String(attempt.stage ?? '') === 'design'
    && String(attempt.channel ?? '') !== 'external' && String(attempt.status ?? '') === 'received')
  const attempt = jsonPath !== ''
    ? [...designAttempts].reverse().find((item) => pathKey(String(item?.result?.path ?? '')) === pathKey(jsonPath))
      ?? null
    : (designAttempts.length > 0 ? designAttempts[designAttempts.length - 1] : null)
  const companionRecorded = isPlainObject(attempt?.result?.companion)
  // Lean A2 / compact designs never asked for a prose body: skipping is the old signed rule.
  if (storedMd === '' && !companionRecorded) return { checked: false, designPath: '' }
  if (attempt === null) {
    fail(`${String(sliceId)} 找不到这次正式内置设计已收件的那次派发，不能确认设计正文还是被采信的那一份`)
  }
  const mdPath = designMdPathOf(moduleDir, sliceId)
  if (storedMd !== '' && pathKey(storedMd) !== pathKey(mdPath)) {
    fail(`${String(sliceId)} 记录里的设计正文路径 ${storedMd} 不是任务书要求的那份 ${mdPath}：`
      + '不能拿别的文件当已采信的设计正文')
  }
  const body = await verifiedCompanionDesignMdOf({ attempt, mdPath, sliceId })
  if (body.trim() === '') {
    fail(`${String(sliceId)} 的正式设计正文是空的，不能把空正文当已采信的设计`)
  }
  return { checked: true, designPath: mdPath }
}

/**
 * Judge an A2 design's minimum implementation guidance before the design is accepted and written to
 * the Slice. A design that lands first and only then fails in `design-confirm` would leave a received
 * immutable original and a `designed` Slice that cannot be re-dispatched; stopping before the write
 * keeps the Slice re-dispatchable and never changes the original bytes. The estimate resolves the
 * policy under the same existing policy, design risk and review tier that `design-confirm` will use.
 * @param options - `{ moduleDir, module, slice, sliceId, design, context }`
 */
async function assertA2DesignGuidanceBeforeAccept({ moduleDir, module, slice, sliceId, design, context }) {
  const existing = deliveryPolicyOf(slice)
  const resolution = await deliveryPolicyResolutionOf({
    module,
    slice,
    context,
    scope: design.scope,
    design,
    existing,
    patchFiles: [],
    impactRisk: ''
  })
  if (!resolution.ok) {
    fail(`${sliceId} 这次 A2 设计还不能收下：${String(resolution.problem ?? '无法按当前政策解析设计')}；`
      + '没有写设计稿、没有改模块，也没有派发；Slice 仍停在设计中，修好配置后可以重新 design-ingest 或重新派发 Designer')
  }
  const previousRisk = isPlainObject(existing) && RISK_LEVELS.includes(existing.risk) ? existing.risk : ''
  const resolvedRisk = RISK_LEVELS.includes(resolution.resolved?.risk) ? resolution.resolved.risk : ''
  const risks = [previousRisk, resolvedRisk].filter((value) => RISK_LEVELS.includes(value))
  const policyRisk = risks.length === 0
    ? 'medium'
    : risks.reduce((best, value) => (RISK_RANK[value] > RISK_RANK[best] ? value : best))
  const resolvedPolicy = frozenPolicyOf(resolution.resolved, resolution.basis)
  const firstPart = implementationPartsOf(sliceId, design)[0]
  const assessment = assessDeliveryGuidanceFor({
    context,
    module,
    slice: { ...slice, scope: design.scope, design },
    moduleDir,
    stage: 'implementation',
    part: firstPart,
    policyId: String(resolvedPolicy.policyId ?? ''),
    policyRisk,
    scope: design.scope,
    overBudget: deliveryOverBudgetFactOf(slice)
  })
  if (!assessment.ok) {
    fail(`${sliceId} 这次 A2 设计的最低指导还不达标：${assessment.problems.join('；')}。`
      + '没有收下这份设计、没有改模块，也没有派发；Slice 仍停在设计中，已收到的原件不会被修改，'
      + '按当前政策补齐指导后重新派发 Designer，或在新原件里补上后再 design-ingest')
  }
}

/**
 * Action `design-ingest`: read the Designer's two files, store the design and move the slice on.
 * @param params - `{ moduleDir, sliceId }`
 * @param context - action context
 * @returns a Chinese summary of the design, or `needsUser` when the design asks for a split
 */
export async function designIngest(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'design-ingest', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  const ingestMode = modeOf(current, slice)
  // A Slice that skipped the design has no Designer task book and no design to deliver; telling the Lead
  // to ingest one would send it looking for a file nothing ever wrote.
  if (directImplementationOf(current, slice) && !isPlainObject(slice.design)) {
    fail(`${sliceId} 的流程跳过了设计（A1 或用户跳过设计）：没有 Designer 要派，也没有设计稿要收；直接走实现和 check`)
  }
  // Any `receipt` that is not absent triggers the strict JSON contract: an empty string or a paragraph
  // of prose is a broken delivery, not "no receipt".
  const receipt = receiptValueOf(params.receipt)
  // A design that was already taken back but whose team task could not be marked completed is finished
  // here: only that completion is retried, the result is never read a second time.
  const pending = isPlainObject(slice.pendingBoardTask) ? slice.pendingBoardTask : null
  // A Slice on the delivery protocol keeps that recorded task as history: its work is accounted by
  // delivery attempts, so the old completion is not retried and the record is not rewritten.
  if (pending !== null && !isTeamDelivery(slice) && !nativeExecutorActive(context)) {
    const retried = await retryPendingBoardTask({ teams: context.teams, agent, pending })
    if (retried.handled) {
      if (!retried.ok) {
        const reason = `${sliceId} 的设计结果之前已经收过件，只是任务 ${String(pending.taskId ?? '')} 还没能标记完成（${String(retried.warning ?? '')}）。再调用一次 design-ingest 只会补办这个任务，不会重新收件。`
        return {
          ok: false,
          needsUser: true,
          reason,
          handoff: await storedDesignHandoffOf(moduleDir, sliceId, slice),
          text: reason
        }
      }
      await updateModule(moduleDir, current.revision, (draft) => {
        delete findSlice(draft, sliceId).pendingBoardTask
        return null
      })
      return {
        ok: true,
        action: 'design-ingest',
        sliceId,
        retriedBoardTask: true,
        handoff: await storedDesignHandoffOf(moduleDir, sliceId, slice),
        text: `${sliceId} 的设计结果之前已经收过件；这次只补办了任务 ${String(pending.taskId ?? '')} 的完成，没有重新收件，也没有改设计稿。`
      }
    }
  }
  const allowed = slice.status === 'designing' || slice.status === 'designed'
    || (slice.status === 'blocked' && slice.blockedReason?.kind === 'split')
  if (!allowed) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，收设计稿只用于设计中的 Slice`)
  }
  // A restarted module only takes fingerprinted deliveries. The built-in files live at the same paths in
  // every plan, so without the task-book fingerprint a Designer of the old plan could still hand its design
  // into this one; a waived design has no Designer and is written by the Lead, so it is exempt.
  if (planGenerationOf(current) > 1 && !isWaivedSlice(slice)
    && !(isPlainObject(slice.designDispatch) && slice.designDispatch.ingestedAt == null)
    && (receipt === null || typeof receipt.taskBookSha12 !== 'string' || receipt.taskBookSha12.trim() === '')) {
    fail(`${sliceId} 所在的模块重新规划过：这里只收带回执的设计稿，回执里必须带这一代任务书的 taskBookSha12；`
      + '免得旧计划留下的 Designer 把稿子交进新计划。请让 Designer 按回执格式重交')
  }
  // A design dispatch that is still on record decides where the design has to come from: the two
  // fixed files of the built-in Designer are not a delivery of an external dispatch, and the reverse.
  const external = isPlainObject(slice.designDispatch) ? slice.designDispatch : null
  if (external !== null && external.ingestedAt != null) {
    fail(`${sliceId} 这次外部设计派发已经收过件了；要再收一份就重新调用 slice-start`)
  }
  if (external !== null && (typeof params.resultPath !== 'string' || params.resultPath.trim() === '')) {
    fail(`${sliceId} 走的是外部 Designer：必须把 external_agent_run 返回的 resultPath 传给 design-ingest，不能读旧的 design.md`)
  }
  // A dispatch book belongs to one mode. A record written after modes existed must match the Slice's
  // current mode, and a legacy record (no mode stored) is only readable by the C flow it was written
  // from. This is what stops an old auto dispatch from settling a Slice the user has since made explicit.
  if (external !== null) {
    const recordMode = typeof external.designMode === 'string' ? external.designMode : null
    if (recordMode === null && ingestMode !== 'C') {
      fail(`${sliceId} 这次外部派发是旧式（C / 逐片设计）任务书，但这一片现在是 ${ingestMode} 模式：旧派发不能接管；请重新 slice-start 派这一片`)
    }
    if (recordMode !== null && recordMode !== ingestMode) {
      fail(`${sliceId} 这次外部派发是按 ${recordMode} 模式派的，但这一片现在是 ${ingestMode} 模式：旧派发不能接管当前模式；请重新 slice-start 派这一片`)
    }
  }
  const externalResultPath = external === null ? null : resolve(params.resultPath)
  // A formal built-in design is the original its attempt received: the two fixed design files are not a
  // delivery of the controlled channel, and a waiver (the Lead writes the design itself) keeps its old
  // meaning. The selection is persistent, so a later tool instance still takes this path; the
  // registration, the received bytes and the input version are judged before any file read.
  const v2DesignDelivery = external === null && isFormalBuiltinSlice(slice) && !isWaivedSlice(slice)
  const v2DesignPaths = isPlainObject(receipt) && typeof receipt.artifactPath === 'string'
    ? [receipt.artifactPath]
    : []
  const v2DesignBookPath = v2DesignDelivery ? designTaskBookPathOf(moduleDir, sliceId) : ''
  const v2DesignBookSha12 = v2DesignDelivery
    ? await taskBookSha12Of(v2DesignBookPath)
    : ''
  const v2DesignBlocked = blockedReceiptOf(receipt) !== null
  let v2DesignOriginal = null
  if (v2DesignDelivery) {
    // A blocked receipt is a report, not a design: when the child could not even write the original there
    // is nothing to receive, so the block goes back to the Lead instead of a "receive first" loop.
    if (blockedReceiptOf(receipt) !== null
      && receivedOriginalOf({
        module: current, slice, role: 'designer', stage: 'design', part: null, round: null,
        attemptId: receipt?.attemptId, resultPaths: v2DesignPaths,
        taskBookSha12: v2DesignBookSha12, taskBookPath: v2DesignBookPath
      }).problem !== '') {
      return blockedReceiptResult({ action: 'design-ingest', sliceId, receipt })
    }
    // Interpreting the received original writes the business state: that needs this instance to check
    // the real caller and the current project authorization, even though the bytes are already recorded.
    const businessProblem = await controlledBusinessProblemOf({
      moduleDir, module: current, slice, context
    })
    if (businessProblem !== '') fail(businessProblem)
    v2DesignOriginal = receivedOriginalOf({
      module: current, slice, role: 'designer', stage: 'design', part: null, round: null,
      attemptId: receipt?.attemptId, resultPaths: v2DesignPaths,
      taskBookSha12: v2DesignBookSha12, taskBookPath: v2DesignBookPath,
      requireTaskBookSha12: !v2DesignBlocked
    })
    if (v2DesignOriginal.problem !== '') fail(v2DesignOriginal.problem)
  }
  // The receipt is judged before any design file is read, so a broken or blocked receipt comes back
  // with its own sentence instead of "design.md is missing" from the reads below. The expected artifact
  // is worked out once and is exactly the file this action then reads: for an external dispatch the
  // result file the host paired with it, for a built-in Auto the pending outline when that is the one
  // file the mode asked for.
  const builtinSource = external === null
    ? await builtinDesignSourceOf({ params, moduleDir, sliceId, mode: ingestMode })
    : null
  if (v2DesignOriginal !== null) {
    // The principal JSON lives at the destination the registration generated; design.md stays the
    // companion document the book asked for, and the two are judged separately.
    builtinSource.path = v2DesignOriginal.path
    builtinSource.label = '设计原件'
    builtinSource.mdPath = designMdPathOf(moduleDir, sliceId)
    builtinSource.designPath = builtinSource.mdPath
  }
  const verifiedReceipt = await verifyArtifactReceipt(receipt, {
    role: external === null && isWaivedSlice(slice) && receipt?.role === 'lead' ? 'lead' : 'designer',
    allowedDirs: [external === null ? sliceDirOf(moduleDir, sliceId) : dirname(externalResultPath)],
    expectedTaskBookSha12: external === null
      ? (v2DesignOriginal === null
        ? await taskBookSha12Of(designTaskBookPathOf(moduleDir, sliceId))
        : String(v2DesignOriginal.attempt.taskBookSha12 ?? ''))
      : String(external.sha12 ?? ''),
    expectedDesignPath: external === null ? builtinSource.designPath : '',
    expectedPath: external === null ? builtinSource.path : externalResultPath
  })
  // The receipt proves which file came back: for a formal controlled design that has to be the very
  // original the attempt received, not a copy beside it.
  if (v2DesignOriginal !== null && verifiedReceipt !== null
    && pathKey(verifiedReceipt.path) !== pathKey(v2DesignOriginal.path)) {
    fail(`回执的 artifactPath 必须是尝试 ${String(v2DesignOriginal.attempt.attemptId ?? '')} 已收下的设计原件 `
      + `${v2DesignOriginal.path}；另存的副本不是这次交付`)
  }
  // A Designer that reported a block has not handed in a design: the step keeps its status and the
  // block goes back to the Lead as a question for the user.
  const blocked = blockedReceiptResult({
    action: 'design-ingest',
    sliceId,
    receipt,
    artifactPath: verifiedReceipt?.path ?? null,
    detail: designBlockedDetailOf(params, external)
  })
  if (blocked !== null) return blocked
  let mdText = ''
  let jsonText
  let parsedDesign
  let designPaths = null
  let publishDesign = null
  let deliveryGate = null
  const autoDecision = ingestMode === 'auto'
  let designWorkflow = null
  let outlineSource = null
  if (external === null) {
    designPaths = { md: builtinSource.mdPath, json: builtinSource.path }
    if (v2DesignOriginal !== null) {
      // The bytes read here are the bytes the attempt received: the full digest is compared before the
      // content is parsed, so a file swapped after the receive is not interpreted as that delivery.
      let bytes
      try {
        bytes = await readFile(builtinSource.path)
      } catch (error) {
        fail(`读不到设计原件 ${builtinSource.path}（${error?.code ?? '未知错误'}）`)
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      const recorded = String(v2DesignOriginal.attempt.result?.sha256 ?? '').toLowerCase()
      if (recorded === '' || recorded !== digest) {
        fail(`${sliceId} 的设计原件字节和尝试 ${String(v2DesignOriginal.attempt.attemptId ?? '')} 已收下的不一致：`
          + '收件之后又换过内容，不能当那一份设计；请让 Designer 按同号原件重交')
      }
      jsonText = bytes.toString('utf8')
      if (jsonText.trim() === '') fail(`设计原件是空的：${builtinSource.path}`)
    } else {
      jsonText = await readTextFile(builtinSource.path, builtinSource.label)
    }
    try {
      parsedDesign = JSON.parse(jsonText)
    } catch {
      fail(`${builtinSource.label}不是合法 JSON：${builtinSource.path}`)
    }
    // Only the legacy / B / C books ask for a prose design document; A2 and Auto hand back one JSON (the
    // Auto->B md is read after the workflow decision below).
    if (!['A2', 'auto'].includes(ingestMode)) {
      mdText = v2DesignOriginal === null
        ? await readTextFile(builtinSource.mdPath, '设计稿')
        : await verifiedCompanionDesignMdOf({
          attempt: v2DesignOriginal.attempt, mdPath: builtinSource.mdPath, sliceId
        })
    }
  } else {
    // A received external original is a record, not a permission: interpreting it writes the business
    // state, so the real caller and the current project authorization are asked again here, exactly
    // like the built-in branch. Showing the received facts stays possible without them.
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
    assertRecordCurrent({
      module: current, slice, role: 'designer', record: external, config: context.config,
      sessionId: String(agent.id)
    })
    const delivered = await designResultOf({
      module: { ...current, moduleDir },
      slice,
      dispatchId: external.dispatchId,
      resultPath: externalResultPath,
      // The dispatch record names the mode it asked for. A record written before modes existed, or an
      // explicit-C / legacy per-Slice dispatch, stored null there: that is the standard design pair and
      // must never be read back as if the Designer had been asked for a C outline.
      mode: typeof external.designMode === 'string' ? external.designMode : ''
    })
    // The receipt proves which file came back; only the delivery attempt proves the V2 delivery is
    // settled. An ingest that skipped the V2 receive must not interpret the file as this step's
    // design, or the accounting and the business state would disagree about what was delivered.
    if (isTeamDelivery(slice)) {
      const problem = externalDeliveryProblemOf({
        slice,
        module: current,
        dispatchId: external.dispatchId,
        resultPath: delivered.resultPath,
        sha256: createHash('sha256').update(delivered.bytes).digest('hex')
      })
      if (problem !== '') fail(problem)
    }
    mdText = typeof delivered.designMd === 'string' ? delivered.designMd : ''
    parsedDesign = delivered.design
    // Only the Auto dispatch may decide the workflow from its answer. An explicit A2/B/C dispatch keeps
    // the mode it was sent with, whatever summary field the result file happens to carry.
    designWorkflow = autoDecision && typeof delivered.workflow === 'string' && delivered.workflow !== ''
      ? delivered.workflow
      : null
    outlineSource = delivered.outline ?? null
    publishDesign = async (draft) => {
      // The pair is written inside the state update, after the revision check: a failed second write
      // leaves unreferenced files behind and the state still points at nothing new.
      const written = await publishDesignFiles({
        dispatchDir: dispatchDirOf(moduleDir, sliceId, external.dispatchId),
        dispatchId: external.dispatchId,
        designMd: mdText === '' ? null : mdText,
        design
      })
      const target = findSlice(draft, sliceId)
      target.design.md = written.md
      target.design.json = written.json
      target.design.mdSha256 = written.mdSha256
      target.design.jsonSha256 = written.jsonSha256
      target.designDispatch = { ...external, ingestedAt: currentTime(context), resultPath: delivered.resultPath }
    }
  }
  // An Auto dispatch decides once which flow the module needs. C is an outline decision, not a
  // per-Slice design: it becomes the pending outline, and the user still approves it before any Slice
  // starts. A2 and B go on as the design they are.
  if (autoDecision) {
    // An external Auto->C result carries the outline beside an absent per-Slice design; the outline being
    // there is the decision itself, so it is read before any JSON field is.
    if (outlineSource !== null) designWorkflow = 'C'
    // A controlled built-in Auto dispatch writes one original: when it holds the outline shape instead of
    // a per-Slice design, that one file is the C decision, exactly like the external result.
    else if (v2DesignOriginal !== null && Array.isArray(parsedDesign?.slices)) {
      outlineSource = parsedDesign
      designWorkflow = 'C'
    }
    if (designWorkflow === null) {
      const decision = autoWorkflowOf(parsedDesign)
      if (decision.problems.length > 0) fail(decision.problems.join('；'))
      designWorkflow = decision.workflow
    } else if (!['A2', 'B', 'C'].includes(designWorkflow)) {
      fail('Auto 设计结果必须用 workflow 字段给出 A2、B 或 C')
    }
    // A built-in outline was parsed from the one file the book asked for; an external result may also
    // hand the slices inline. Either way the outline object is what the C branch stores.
    if (designWorkflow === 'C' && outlineSource === null && Array.isArray(parsedDesign?.slices)) {
      outlineSource = parsedDesign
    }
  }
  if (designWorkflow === 'C') {
    // A built-in Auto book that wrote the outline itself has already handed in the whole decision: use
    // that object instead of reading the file a second time. An external result carries it separately.
    let outline = outlineSource
    if (outline === null && external === null && Array.isArray(parsedDesign?.slices)) outline = parsedDesign
    if (outline === null) {
      // A controlled Auto->C original has to carry the outline it decided: another outline file that
      // happens to sit in the Slice directory is not this delivery, so the missing item is reported
      // instead of being filled from an older file. Old protocols keep reading that file as before.
      if (v2DesignOriginal !== null) {
        fail(`${sliceId} 这次受控 Auto 的原件选了 C（改建成大纲），但原件里没有有效的 slices：`
          + '不能读片目录里另一份旧大纲来补这次决定；请让 Designer 按同一次派发的原件重交，或重新派发')
      }
      const outlinePath = outlineSourcePathOf({ params, moduleDir, sliceId })
      let outlineText
      try {
        outlineText = await readFile(outlinePath, 'utf8')
      } catch (error) {
        fail(`读不到 Auto 生成的待批准大纲 ${outlinePath}（${reasonOf(error)}）`)
      }
      try {
        outline = JSON.parse(outlineText)
      } catch {
        fail(`待批准大纲不是合法 JSON：${outlinePath}`)
      }
    }
    return ingestGeneratedOutline({
      moduleDir, module: current, slice, sliceId, agent, context, outline, deliveryGate
    })
  }
  // The design of this delivery is judged by the workflow it declares (Auto) or by the mode that
  // dispatched it; A1 never reaches this action.
  const designMode = designWorkflow === 'A2' || designWorkflow === 'B'
    ? designWorkflow
    : (ingestMode === 'A2' ? 'A2' : ingestMode)
  // Auto's answer decides whether a prose design is part of the delivery: a B design needs the design.md
  // the book asked for, while A2 and C hand back JSON only. Reading it after the decision keeps the
  // required bytes and the chosen workflow in one place; reading it before would have to guess.
  if (external === null && ingestMode === 'auto' && designMode === 'B' && mdText === '') {
    mdText = v2DesignOriginal === null
      ? await readTextFile(designPaths.md, '设计稿')
      : await verifiedCompanionDesignMdOf({ attempt: v2DesignOriginal.attempt, mdPath: designPaths.md, sliceId })
  }
  // A B design is the standard document pair: the JSON alone is not a B delivery, because the review and
  // the Tasker read the prose. This holds for an external result too, where the md travels beside the JSON.
  if (designMode === 'B' && String(mdText ?? '').trim() === '') {
    fail(`${sliceId} 的 B 设计必须同时交 design.md（外部回执里要带 designPath 和 designMdSha12），这次没有可用的设计正文`)
  }
  // Only a real delivery-protocol Slice gets the strict structured-guidance contract. A legacy
  // `reviewFlow: 2` Slice without a delivery record keeps the old design validation byte-for-byte.
  const v2Delivery = isTeamDelivery(slice)
  if (designMode === 'A2') {
    // A2 compact validation drops extra keys, so the structured supplement is validated and put back
    // explicitly after the compact shape has been accepted; it is never read from the prose `guidance`.
    const compactSupplement = v2Delivery && isPlainObject(parsedDesign) ? parsedDesign.deliveryGuidance : undefined
    const compact = compactDesignOf(parsedDesign, {
      slice, jsonPath: designPaths?.json ?? external?.taskBookPath ?? null
    })
    if (compact.problems.length > 0) fail(`A2 精简设计不合格：${compact.problems.join('；')}`)
    parsedDesign = compact.design
    if (v2Delivery) {
      const deliveryGuidance = normalizeDesignDeliveryGuidance(compactSupplement, 'A2 精简设计的 deliveryGuidance')
      if (deliveryGuidance !== null) parsedDesign.deliveryGuidance = deliveryGuidance
    }
    mdText = ''
  }
  const design = designMode === 'A2'
    ? parsedDesign
    : validateDesign(parsedDesign, external === null ? '设计稿 JSON' : '外部设计结果', { deliveryV2: v2Delivery })
  // A range that names a module directory of this repository would be cut down by the snapshot instead of
  // being checked, so it is refused here, before anything about the design is stored.
  const ingestWorkspace = workspaceOf(current, slice)
  const ingestRule = await productModuleDirsOfWorkspace(
    ingestWorkspace, { currentModuleDir: moduleDir }
  )
  await assertNoProtectedInput(design.scope, ingestRule, ingestWorkspace.root, `${sliceId} 设计稿的 scope`)
  // The new fields may name places outside the range: those are references, not a wider range, but a path
  // that reaches a module directory of this repository can be neither shown nor read, so it is refused
  // with the same rule the scope goes through.
  await assertFieldPathsAllowed(
    requirementPathsOf(design.requirements), ingestRule, ingestWorkspace.root,
    `${sliceId} 设计稿 requirements 里的路径`
  )
  const mdSha256 = textSha256(mdText)
  // The design text is read by a person, so the same jargon list the report uses applies here. This is
  // a warning with line numbers for the Lead to hand back to the Designer; it never blocks the step and
  // never changes the design that is stored.
  const jargon = findPlainWordHits(mdText, context.config?.plainWords)
  const jsonSha256 = textSha256(external === null ? jsonText : `${JSON.stringify(design, null, 2)}
`)
  const previous = isPlainObject(slice.design) ? slice.design : null
  if (slice.designStale === true && previous !== null
    && previous.mdSha256 === mdSha256 && previous.jsonSha256 === jsonSha256) {
    fail(`${sliceId} 的设计稿没有更新：内容和上一版一模一样，请 Designer 改完再 design-ingest`)
  }
  const splitNeeded = design.split.needed === true
  // Only a Slice that really runs the delivery protocol and will dispatch an implementation needs
  // this minimum-guidance preflight; an old-protocol or manual-implementation design is not judged on it.
  if (designMode === 'A2' && !splitNeeded && isTeamDelivery(slice)
    && !skips(current, slice, 'implementation')) {
    await assertA2DesignGuidanceBeforeAccept({ moduleDir, module: current, slice, sliceId, design, context })
  }
  const parts = design.split.parts.length > 0 ? design.split.parts.join('、') : '见设计稿'
  const splitDetail = `设计稿说这个 Slice 需要拆成几部分：${parts}`
  const designTaskBookPath = external === null
    ? designTaskBookPathOf(moduleDir, sliceId)
    : external.taskBookPath
  // A waived Slice never had a Designer task and no Designer task book was ever written for it, so
  // building that slot here would hand out a task pointing at a file that does not exist. A slot that
  // some earlier round already created is still completed below.
  const waivedWithoutDesignTask = isWaivedSlice(slice) && !isPlainObject(slice?.board?.tasks?.design)
  // A Slice on the delivery protocol has no fixed chain at all: no slot is built, completed or rebuilt
  // here, and a recorded board stays as history instead of being read as this delivery's task.
  // A designated executor Lead coordinates its own native team: the legacy fixed-slot chain is neither
  // built, completed nor rebuilt from the child session, and the root's recorded board stays as history.
  const noFixedBoard = waivedWithoutDesignTask || isTeamDelivery(slice) || nativeExecutorActive(context)
  const boardResult = noFixedBoard
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams,
      agent,
      slice,
      taskBookPaths: { design: designTaskBookPath },
      externalSlots: external === null ? [] : ['design']
    }))
  // The design came back, so the timer of the Designer that was out is settled together with its watch.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const designIngestAt = currentTime(context)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.design = {
      ...design,
      md: mdText === '' ? null : (designPaths?.md ?? null),
      json: designPaths?.json ?? null,
      mdSha256,
      jsonSha256
    }
    // Auto's one dispatch decides the mode for the rest of the module; A2/B keep the mode that
    // dispatched this Designer. The mode is written with the design so a retry reads the same one.
    if (designWorkflow === 'A2' || designWorkflow === 'B') draft.workflow = designWorkflow
    target.designStale = false
    target.contractAsOf = draft.contract?.asOf ?? null
    if (splitNeeded) {
      stopSlice(draft, sliceId, 'split', splitDetail, designIngestAt)
    } else {
      target.status = 'designed'
      target.blockedReason = null
    }
    if (boardResult.board !== null) target.board = boardResult.board
    // The design came back, so this Designer is no longer silent. A split request is still a delivery:
    // the child answered, and waiting for it any longer would only be a false alarm.
    clearDispatchWatch(target, { role: 'designer' })
    return null
  }, deliveryGate === null
    ? (publishDesign === null ? {} : { beforeCommit: publishDesign })
    : deliveryGate.optionsOf(publishDesign === null ? {} : { beforeCommit: publishDesign }))
  notifyMetrics(context, (metrics) => {
    const ingestedSlice = findSlice(updated.module, sliceId)
    const sliceDir = sliceDirOf(moduleDir, sliceId)
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at: designIngestAt })
    const items = []
    const mdRel = sliceRelPath(sliceDir, ingestedSlice?.design?.md ?? '')
    if (mdRel !== null && mdText !== '') {
      items.push({ relPath: mdRel, bytes: Buffer.byteLength(mdText, 'utf8') })
    }
    const jsonRel = sliceRelPath(sliceDir, ingestedSlice?.design?.json ?? '')
    if (jsonRel !== null) {
      const jsonEncoded = external === null ? jsonText : `${JSON.stringify(design, null, 2)}\n`
      items.push({ relPath: jsonRel, bytes: Buffer.byteLength(String(jsonEncoded ?? ''), 'utf8') })
    }
    if (items.length > 0) {
      metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, items, at: designIngestAt })
    }
  })
  await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  const storedBoard = isTeamDelivery(slice)
    ? null
    : (boardResult.board ?? (findSlice(updated.module, sliceId).board ?? null))
  const designTaskId = isPlainObject(storedBoard?.tasks?.design) ? storedBoard.tasks.design.id : null
  const done = noFixedBoard
    ? { pending: null, warning: null }
    : await completeOrKeepPending({
      teams: context.teams, agent, taskId: designTaskId, slot: 'design', at: currentTime(context)
    })
  if (done.pending !== null) await keepPendingBoardTask({ moduleDir, sliceId, pending: done.pending })
  const lines = designSummary(current, slice, design, current?.contract?.asOf)
  // An external dispatch hands in one result and then cannot be reused, so a corrected design needs a
  // new dispatch; the built-in Designer keeps its fixed files and can simply deliver again.
  const resendHint = external === null
    ? '让 Designer 按分段写、`split.needed` 改成 false 后重新 design-ingest。'
    : '这次外部派发已经交过结果了，改完要重新调用 slice-start 派一次，再用新返回的 resultPath 收件。'
  if (splitNeeded) {
    lines.push(`这次设计稿要求拆分，所以停下来了。${resendHint}`)
  } else if (designMode !== 'A2') {
    lines.push('下一步：和用户逐条确认上面的问题后调用 design-confirm。')
  }
  const warnings = []
  if (boardResult.warning !== null) warnings.push(boardResult.warning)
  if (done.warning !== null) {
    warnings.push(`${done.warning}；再调用一次 design-ingest 只会补办这个任务的完成，不会重新收件`)
  }
  if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
  if (jargon.length > 0) {
    const words = [...new Set(jargon.map((hit) => hit.word))]
    const where = jargon.slice(0, 5).map((hit) => `第 ${hit.line} 行「${hit.word}」`)
    lines.push(`提醒：设计稿正文里有 ${jargon.length} 处用词不够日常（${words.join('、')}，位置：${where.join('、')}`
      + `${jargon.length > where.length ? ' 等' : ''}），可以让 Designer 改一下再确认。`)
  }
  const text = withDocWarning(lines.join('\n'), updated.docWarning)
  const handoff = await storedDesignHandoffOf(moduleDir, sliceId, findSlice(updated.module, sliceId))
  if (splitNeeded) {
    const reason = `${sliceId} 的设计稿要求拆分：${splitDetail}。${resendHint}`
    return { ok: false, needsUser: true, reason, text, warnings: jargon, handoff }
  }
  // A2 is the one compact design: the user chose at the mode level that it is not confirmed one by
  // one, so the ingest goes straight on to the baseline and the implementation dispatch by reusing the
  // very confirmation code (it was written to be reusable). A high risk still needs a person.
  if (designMode === 'A2' && designWorkflow !== 'C') {
    if (design.risk === 'high') {
      lines.push('提醒：这份 A2 设计的风险等级是高，需要用户确认风险后再调用 design-confirm（带 highRiskConfirmed: true）。')
      return { ok: true, action: 'design-ingest', sliceId, design, needsUser: true, warnings: jargon, handoff, text }
    }
    // The internal A2 continuation: only this trusted caller passes the internal symbol, and the
    // design-confirm handler re-proves the live A2 non-high-risk state before taking the baseline.
    const confirmed = await designConfirm({
      moduleDir, sliceId, userQuote: String(current?.originalRequest ?? '').trim()
    }, context, { deliveryGate, internal: NATIVE_INTERNAL_A2_CONFIRM })
    const merged = [
      ...lines,
      'A2 精简设计不需要单独确认，已自动推进到基线快照和实现派发：',
      String(confirmed?.text ?? '')
    ]
    return {
      ...confirmed,
      ok: confirmed?.ok === true,
      action: 'design-ingest',
      sliceId,
      autoConfirmed: true,
      design,
      warnings: jargon,
      text: withDocWarning(merged.join('\n'), updated.docWarning)
    }
  }
  return { ok: true, action: 'design-ingest', sliceId, design, warnings: jargon, handoff, text }
}

/**
 * Take the baseline of one Slice: read-only range checks first, then the P4 changelist, then the private
 * baseline commit and its ref. Both `design-confirm` and the direct implementation start use this, so a
 * Slice whose range the user confirmed and one that skipped the design are measured the same way, and a
 * caller that must not take a baseline simply does not call it.
 * @param options - `{ moduleDir, module, slice, sliceId, scope, workspace, gitDir, root, productRule,
 *   context, deferWrites, installing }`; `deferWrites` prepares the per-slice P4 record, its binding and
 *   the baseline reference in memory instead of writing them, for a caller that may only publish them
 *   through its own gated state write; `installing` says whether this very call installs the delivery
 *   protocol on the Slice
 * @returns `{ base, baseStatus, baseFingerprints, moduleCl, pendingRef }`; `pendingRef` names the
 *   reference that still has to be published and is null unless `deferWrites` is true
 */
/**
 * Bind the pre-change P4 record of one Slice to the baseline snapshot it was taken for.
 *
 * The record is written before the snapshot exists, so it is read again here - after the base commit -
 * and the two have to agree: an opened state that moved between the record and the snapshot would
 * describe a moment this Slice never started from. The base commit is then written into the record, and
 * a revert only trusts a record that names the very baseline its patch is reversed against.
 * @param options - `{ moduleDir, module, workspace, workspaceName, sliceId, baseCommit, settings,
 *   context, defer, pendingRecord }`; `defer` validates the binding in memory instead of writing it, and
 *   `pendingRecord` is the record the caller's own write will publish
 * @returns `{ revision, module, pending? }` of the written document; `pending` is only there when
 *   `defer` is true
 */
async function bindP4Baseline({
  moduleDir, module, workspace, workspaceName, sliceId, baseCommit, settings, context,
  defer = false, pendingRecord = null
}) {
  const snapshot = await readP4OpenedSnapshot({
    workspace, settings, trusted: context?.p4Trusted ?? {},
    module, workspaceName, moduleDir,
    agent: context?.exec?.agent ?? null,
    rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
  })
  if (!snapshot.ok) fail(`${sliceId} 取完基线后读不出 P4 的打开状态：${snapshot.problems.join('；')}`)
  const factsOf = (value) => ({
    anchors: value?.anchors ?? null,
    identity: value?.identity ?? null,
    emptyProof: value?.emptyProof ?? null,
    opened: value?.opened ?? null
  })
  const fresh = factsOf(snapshot)
  if (defer) {
    const previous = pendingRecord ?? p4BaselineRecordOf(module, workspaceName, sliceId)
    if (previous === null) {
      fail(`${sliceId} 的改前 P4 打开状态不见了：没有可以绑到这份基线上的记录`)
    }
    if (!sameJsonOf(p4BaselineFactsOf(previous), fresh)) {
      fail(`${sliceId} 记下的改前 P4 打开状态和基线快照时的状态不一样：`
        + '这份基准不能当成改前状态，请先人工核对')
    }
    return { revision: module.revision, module, pending: { workspaceName, sliceId, baseCommit } }
  }
  const written = await updateModule(moduleDir, module.revision, (draft) => {
    if (!isPlainObject(draft.cls)) draft.cls = {}
    const target = isPlainObject(draft.cls[workspaceName]) ? draft.cls[workspaceName] : {}
    const store = isPlainObject(target.p4Baseline) ? { ...target.p4Baseline } : {}
    const slices = isPlainObject(store.slices) ? { ...store.slices } : {}
    const previous = isPlainObject(slices[sliceId]) ? slices[sliceId] : null
    if (previous === null) {
      fail(`${sliceId} 的改前 P4 打开状态不见了：没有可以绑到这份基线上的记录`)
    }
    if (!sameJsonOf(factsOf(previous), fresh)) {
      fail(`${sliceId} 记下的改前 P4 打开状态和基线快照时的状态不一样：`
        + '这份基准不能当成改前状态，请先人工核对')
    }
    slices[sliceId] = { ...previous, baseCommit }
    store.slices = slices
    draft.cls[workspaceName] = { ...target, p4Baseline: store }
    return null
  })
  return { revision: written.module.revision, module: written.module }
}

/**
 * Publish the baseline records a controlled start prepared in memory, inside the draft of the very state
 * write that publishes the start.
 *
 * The two separate writes the other paths use (the pre-change record, then its binding to the baseline
 * commit) become one atomic part of that write here, so a refusal at its last authorization check
 * leaves neither the record nor the start behind and the call can simply be retried.
 * @param draft - the module draft of the start's own write
 * @param pending - `{ workspaceName, sliceId, entry, baseCommit }` prepared by `createSliceBaseline`,
 *   or null when this start has nothing to publish
 */
function applyPendingP4Baseline(draft, pending) {
  if (!isPlainObject(pending)) return
  const { workspaceName, sliceId, entry, baseCommit } = pending
  if (!isPlainObject(draft.cls)) draft.cls = {}
  const target = isPlainObject(draft.cls[workspaceName]) ? draft.cls[workspaceName] : {}
  const store = isPlainObject(target.p4Baseline) ? { ...target.p4Baseline } : {}
  const slices = isPlainObject(store.slices) ? { ...store.slices } : {}
  const previous = isPlainObject(slices[sliceId]) ? slices[sliceId] : null
  if (previous !== null && !sameJsonOf(p4BaselineFactsOf(previous), p4BaselineFactsOf(entry))) {
    fail(`${sliceId} 已经记着一份改前的 P4 打开状态，和这次读到的不一样：不能覆盖改前状态，请先人工核对`)
  }
  const record = previous ?? entry
  slices[sliceId] = typeof baseCommit === 'string' && baseCommit !== '' ? { ...record, baseCommit } : { ...record }
  store.slices = slices
  draft.cls[workspaceName] = { ...target, p4Baseline: store }
}

async function createSliceBaseline({
  moduleDir, module, slice, sliceId, scope, workspace, gitDir, root, productRule, context,
  deferWrites = false, installing = true
}) {
  // Nothing on the P4 side runs before the strict preconditions are answered: an old-path read here
  // would already be a command.
  const refusal = p4StrictRefusal(context, slice, workspace, installing)
  if (refusal !== null) fail(refusal)
  const strictP4 = workspace?.vcs === 'p4' && strictP4On(context, slice, installing)
  // The registration is a precondition of the isolated exercise, so it is answered before the first
  // command: an unregistered workspace may not read the server, and nothing is created for it.
  if (strictP4 && !Number.isInteger(moduleClOf(module, slice.workspace)?.number)) {
    fail(`不给工作区 ${slice.workspace} 自动建模块 CL：${slice.workspace} 没有可信的模块 CL 预登记。`
      + '请核对宿主是否已配置 p4ClientPath 并接入受信 P4 能力，或由用户用 p4PreRegister 预登记该工作区的待办 CL；'
      + '这次没有发任何 P4 命令，也没有改 module.json')
  }
  // Module paths never enter the baseline status: they are not product content, and a fingerprint taken
  // from one would keep reporting it as an out-of-scope product change long after the directory was
  // properly ignored again.
  const baseStatus = withoutProtected(
    await vcsStatus(workspace, context, { strict: strictP4 }), productRule.excludes
  )
  const baseFingerprints = await baseFingerprintsOf({ root, baseStatus, scope })
  // Recognising the directories is not the same as the arrangement still holding, and a baseline is a
  // fact every later comparison is measured against. So the product repository is asked before it is
  // taken, and this path is not allowed to lean on what the range happens to name.
  const isolation = await productIsolationOf({
    workspace, excludes: productRule.excludes, context, slice, installing
  })
  if (isolation.problem !== null) {
    fail(`${sliceId} 现在不能取基线：${isolation.problem}。修好之后重新取基线`)
  }
  const baseOptions = snapshotOptions(workspace, scope, { excludes: productRule.excludes })
  // Everything above is a read. The range is judged before the first thing that is not: a range the
  // empty-tree gate refuses leaves no changelist on the P4 server, no creating claim in module.json and
  // no new revision behind.
  await preflightSnapshot({
    gitDir,
    workTree: root,
    sliceId,
    paths: baseOptions.paths,
    ignoreRules: baseOptions.ignoreRules,
    excludes: baseOptions.excludes,
    message: `${sliceId} 的基线`,
    vcs: workspace.vcs
  })
  // The module keeps one changelist per P4 workspace, built after the read-only checks and before the
  // baseline ref is written: a refusal above leaves no changelist behind, and a failure after this point
  // must not leave a second changelist behind on the next attempt.
  const moduleCl = await ensureModuleCl({
    moduleDir,
    module,
    workspace,
    workspaceName: slice.workspace,
    slice,
    context,
    defer: deferWrites,
    installing
  })
  const base = await snapshotCommit({
    gitDir, workTree: root, sliceId, paths: baseOptions.paths, ignoreRules: baseOptions.ignoreRules,
    excludes: baseOptions.excludes, message: `${sliceId} 的基线`, vcs: workspace.vcs
  })
  const baseRef = `refs/slices/${sliceId}/base`
  // A controlled start publishes its reference only after its own gated state write: the commit object
  // above is not a reference, so before that write nothing a later reader could resolve exists.
  if (!deferWrites) await setRef(gitDir, baseRef, base.commit)
  // The pre-change opened state was recorded under this Slice's own key by the write that registered the
  // module changelist above; it is bound to this very baseline snapshot here, and the revision the
  // caller writes its own state against is the one this binding left behind.
  if (strictP4 && moduleCl !== null) {
    const bound = await bindP4Baseline({
      moduleDir,
      module: moduleCl.module,
      workspace,
      workspaceName: slice.workspace,
      sliceId,
      baseCommit: base.commit,
      settings: p4Settings(workspace, context?.p4),
      context,
      defer: deferWrites,
      pendingRecord: moduleCl.pending?.record ?? null
    })
    moduleCl.revision = bound.revision
    moduleCl.module = bound.module
    if (isPlainObject(moduleCl.pending) && isPlainObject(bound.pending)) {
      moduleCl.pending = { ...moduleCl.pending, baseCommit: bound.pending.baseCommit }
    }
  }
  return {
    base,
    baseStatus,
    baseFingerprints,
    moduleCl,
    pendingRef: deferWrites ? { gitDir, ref: baseRef, commit: base.commit } : null
  }
}

/**
 * Whether the only difference between the module this action read and the one its own P4 baseline left
 * behind is the revision, the write timestamp and this workspace's per-slice baseline record.
 *
 * The strict P4 baseline writes exactly those records itself, under the revision it read, so a document
 * that differs anywhere else was changed by somebody else and may never be treated as this action's own
 * doing.
 * @param options - `{ before, after, workspaceName }`
 * @returns true when nothing but this action's own baseline writes changed
 */
function ownBaselineWritesOnlyOf({ before, after, workspaceName }) {
  if (!isPlainObject(before) || !isPlainObject(after)) return false
  const strip = (module) => {
    const copy = { ...module }
    delete copy.revision
    delete copy.updatedAt
    if (isPlainObject(copy.cls)) {
      const cls = { ...copy.cls }
      const target = cls[workspaceName]
      if (isPlainObject(target)) {
        const rest = { ...target }
        delete rest.p4Baseline
        cls[workspaceName] = rest
      }
      copy.cls = cls
    }
    return copy
  }
  return sameJsonOf(strip(before), strip(after))
}

/**
 * Action `design-confirm`: record the decisions the user confirmed, take the baseline snapshot and
 * write the Tasker task book.
 * @param params - `{ moduleDir, sliceId, userQuote, decisions, highRiskConfirmed }`
 * @param context - action context
 * @param options - internal only: `{ deliveryGate }` when `design-ingest` auto-confirms an `A2` design
 *   received from an external dispatch, so the follow-up write is judged again against the live grant
 * @returns the task book path, fingerprint, dispatch message and hint
 */
export async function designConfirm(params = {}, context = {}, { deliveryGate = null, internal = null } = {}) {
  const nativeProblem = nativeExecutorActionProblemOf(context, 'design-confirm', params, internal)
  if (nativeProblem !== null) fail(nativeProblem)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const addedDecisions = validateDecisionInput(params.decisions, 'decisions')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  refuseBrokenDelivery(slice, sliceId)
  // The internal A2 auto-confirm is trusted only for a live, approved A2 design that needs no person:
  // non-high risk, no split. A direct model call has no symbol and was already refused above.
  if (internal === NATIVE_INTERNAL_A2_CONFIRM && nativeExecutorActive(context)) {
    const internalDesign = isPlainObject(slice?.design) ? slice.design : null
    if (modeOf(current, slice) !== 'A2' || internalDesign === null
      || (internalDesign.risk !== 'low' && internalDesign.risk !== 'medium')
      || (isPlainObject(internalDesign.split) && internalDesign.split.needed === true)) {
      fail(`${sliceId} 的 A2 自动确认只用于已批准 A2 模式、非高风险且不需要拆分的设计；这次没有自动确认，请回技术根处理`)
    }
  }
  // The confirmation takes the baseline of its area: in a module that is not pure Git every registered
  // area has to qualify first, so the baseline and the policy frozen beside it describe a qualified
  // project instead of a single root that happens to be Git.
  const confirmWorkspaceRefusal = await mixedWorkspaceRefusalOf({
    module: current, slice, sliceId, context, moduleDir, phase: 'design-confirm'
  })
  if (confirmWorkspaceRefusal !== null) fail(confirmWorkspaceRefusal)
  // A Slice on the delivery protocol confirms its design once: this action publishes the baseline of the
  // confirmed range and the implementation status, and never writes the protocol or its policy again.
  const pilotSlice = isTeamDelivery(slice)
  if (pilotSlice && skips(current, slice, 'baseline')) {
    fail(`${sliceId} 的基线阶段被跳过了：新交付协议没有改前基准就不进实现，先生成基准再确认设计`)
  }
  // Only the flow policy may skip the user's confirmation words: the A2 compact design confirms itself by
  // design. A caller's extra parameter is not a permission, so no request can confirm a B design silently.
  const confirmationSkipped = skips(current, slice, 'design-confirm')
  const userQuote = confirmationSkipped
    ? (typeof params.userQuote === 'string' ? params.userQuote.trim() : '')
    : requireText(params, 'userQuote')
  // The design stage itself is skipped here too (A1, or a Slice whose design was skipped): this action
  // is then only a technical continuation of the implementation dispatch, never a design confirmation.
  if (directImplementationOf(current, slice) && !isPlainObject(slice.design)) {
    return continueDirectImplementation({ params, moduleDir, module: current, slice, sliceId, agent, context })
  }
  if (slice.status !== 'designed') {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，确认设计只用于设计稿待确认的 Slice`)
  }
  if (slice.designStale === true) {
    fail(`${sliceId} 的设计稿在契约更新之后过期了，请 Designer 更新后重新 design-ingest`)
  }
  if (!isPlainObject(slice.design)) fail(`${sliceId} 还没有收设计稿，先 design-ingest`)
  if (slice.design.risk === 'high' && params.highRiskConfirmed !== true) {
    fail('这份设计稿的风险等级是高，用户确认后把 highRiskConfirmed 传 true 再调用')
  }
  // The implementation stage may be skipped after the design is confirmed: the user then implements it
  // themselves and the check collects the real difference from the work tree instead of demanding a
  // Tasker delivery file.
  const manualImplementation = skips(current, slice, 'implementation')
  // A Slice that already selected the formal built-in channel cannot be handed an old implementation
  // book by an instance without the delivery adapter.
  if (!manualImplementation) {
    const controlProblem = builtinDispatchProblemOf(slice, context)
    if (controlProblem !== '') fail(controlProblem)
  }
  // The one selection this dispatch really takes: a Slice on the delivery protocol hands its
  // implementation to the frozen V2 ledger (registered before the child is sent), while a manual
  // implementation dispatches nobody and keeps the old rule. The same choice decides the admission, the
  // old counter and the guidance, so the answer cannot ask for a registration of a dispatch the old
  // counter also charged - or hand out a plain message the ledger never sees.
  const v2Ledger = pilotSlice && !manualImplementation
  const v2Implementation = v2Ledger && formalDeliveryOn(context)
  // A design path Slice started under the new protocol is already marked when its design began; this
  // action is the first implementation dispatch, so it records the initial executor. Old-protocol
  // Slices keep the evidence they had and get no new-protocol record.
  const newFlowDesign = isConvergent(slice)
  const dispatch = manualImplementation
    ? { ok: true, notes: [], problems: [] }
    : await checkDispatch({
      teams: context.teams, tools: context.tools, agent, config: context.config, role: 'task',
      nativeExecutor: nativeExecutorActive(context)
    })
  if (!dispatch.ok) {
    return {
      ok: false,
      needsUser: true,
      reason: dispatch.problems.join('；'),
      handoff: null,
      text: dispatchText('design-confirm', dispatch)
    }
  }
  // A controlled V2 confirmation writes baseline and implementing state, whether it is a manual
  // confirmation or a built-in A2 auto-confirm. It asks the real caller and the current project grant
  // before any baseline or book; an external auto-confirm already passes the gate captured by its
  // receipt, so that gate is reused instead of asking twice. A grant taken back after this check stops
  // the final write in the last synchronous interval.
  let activeGate = deliveryGate
  const controlledConfirm = pilotSlice
    && (formalDeliveryOn(context) || isFormalBuiltinSlice(slice) || deliveryChannelFixedOf(slice))
  if (activeGate === null && controlledConfirm) {
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    if (businessGrant.gate === null) {
      fail(`这一片是受控 V2 交付，确认设计前必须核对当前调用者和项目授权；`
        + '当前工具实例没有拿到可用于写回的业务授权，这次没有产生基线或状态变更')
    }
    activeGate = businessGrant.gate
  }
  if (activeGate !== null) activeGate.assertOf(current)
  // A design round of a delivery-protocol Slice hands its implementation dispatch to the frozen V2
  // ledger, so the old per-Slice counter is not a second gate for it (a manual implementation is no
  // dispatch at all and keeps the old rule).
  if (!(v2DispatchAccounted(slice, { pilot: v2Ledger }) && !manualImplementation)
    && !canDispatch(slice, context.config)) {
    return budgetStop('design-confirm', {
      moduleDir, module: current, sliceId, slice, config: context.config, context, deliveryGate: activeGate
    })
  }
  // A controlled confirmation signs its implementation book only as part of its own state write, so the
  // path is judged before the baseline: a link, a non-regular entry or an unreadable file is never signed
  // over, and nothing at all is created for a confirmation that cannot land.
  if (activeGate !== null && !manualImplementation) {
    const bookPath = implTaskBookPathOf(moduleDir, sliceId)
    const bookState = await taskBookPathStateOf(bookPath)
    if (bookState.state !== 'missing' && bookState.state !== 'file') {
      fail(`${sliceId} 的实现任务书 ${bookPath} 现在不是「不存在」也不是普通旧文件`
        + `${bookState.problem === undefined ? '' : `（${bookState.problem}）`}；`
        + '只有确实不存在才按新建处理，这次没有拍基线、没有改状态、没有扣派发')
    }
  }
  const { gitDir, root, workspace, productRule } = await snapshotContext(moduleDir, current, slice, sliceId)
  const scope = requireScopeArray(slice.design.scope, `${sliceId} 设计稿的 scope`)
  await assertNoProtectedInput(scope, productRule, root, `${sliceId} 设计稿的 scope`)
  await assertFieldPathsAllowed(
    requirementPathsOf(slice.design.requirements), productRule, root,
    `${sliceId} 设计稿 requirements 里的路径`
  )
  // The ready-made examples are picked once, here, from the confirmed design: every later task book shows
  // exactly this record instead of reading the draft again, and a corrected design is a new design.
  const requirementExamples = hasRequirements(slice.design)
    ? await collectRequirementExamples({ requirements: slice.design.requirements, root })
    : []
  // The frozen places are recorded once, with the identity they have right now: a later check compares
  // the changes against this record, so a second spelling, a case alias and a deleted file can be judged
  // instead of being compared as plain text.
  const frozenWatches = hasRequirements(slice.design)
    ? await frozenWatchOf({ requirements: slice.design.requirements, root })
    : []
  // Advisory only: another module working in the same work tree may already have changed these files.
  const cross = await crossModuleHint({ moduleDir, workspaceRoot: root, workspace, paths: scope, context })
  const created = []
  const pool = [...(Array.isArray(current.contract?.decisions) ? current.contract.decisions : [])]
  for (const item of addedDecisions) {
    const id = nextDecisionId(pool)
    // A decision recorded while confirming the design carries the same kind field as `decide`, with an
    // empty value: this path has no classification yet, and the alignment check simply counts it as none.
    const decision = {
      id, text: item.text, reason: item.reason, userQuote, kind: '', at: currentTime(context),
      affects: [sliceId], replaces: null
    }
    created.push(decision)
    pool.push(decision)
  }
  const recorded = pool
    .filter((decision) => isPlainObject(decision)
      && Array.isArray(decision.affects) && decision.affects.includes(sliceId))
    .map((decision) => decision.id)
  const asOf = created.length > 0 ? created[created.length - 1].id : (current.contract?.asOf ?? null)
  const designWithQuote = { ...slice.design, userQuote }
  // The task book is the Tasker's only source of truth, so it gets the new scope and a module view
  // that already carries the decisions recorded just now.
  const moduleWithNewDecisions = {
    ...current,
    contract: { ...(current.contract ?? {}), decisions: pool, asOf }
  }
  // The design lists the parts this implementation is done in, and the concrete first part is known
  // before the guidance is judged. Reuse that same part list later for the book and the executor, so
  // a split design's fresh first part is assessed as that part and never as the bare Slice id.
  const partTexts = designPartTextsOf(slice.design)
  if (partTexts.length > 26) fail(`${sliceId} 的设计稿分了 ${partTexts.length} 段，最多 26 段`)
  const partList = implementationPartsOf(sliceId, slice.design)
  const firstPart = partList.length > 1 ? partList[0] : undefined
  // The confirmed design is the final range and risk of this step: re-evaluate the policy with the
  // current project rules, commands and effective decisions before any baseline is taken. A change
  // covered by the design confirmation is written with the baseline; a drift in frozen rules or
  // commands needs the trusted policy-update seam and otherwise stops here without writing state.
  let policyUpdate = null
  if (pilotSlice) {
    const planned = await deliveryPolicyUpdatePlanOf({
      moduleDir,
      module: moduleWithNewDecisions,
      slice,
      context,
      scope,
      design: slice.design,
      patchFiles: [],
      action: 'design-confirm',
      expectedRevision: current.revision
    })
    if (!planned.ok) fail(planned.problem)
    policyUpdate = planned.update
  }
  // The confirmed design is the final task description of this step: its recorded facts and the
  // trusted seam must support the minimum guidance of the risk now frozen, before the baseline or
  // the implementation task book exists. A manual implementation dispatches nobody and stays out.
  let minimumGuidance = ''
  if (pilotSlice && !manualImplementation) {
    const effectivePolicy = isPlainObject(policyUpdate?.policy) ? policyUpdate.policy : deliveryPolicyOf(slice)
    const assessed = assessDeliveryGuidanceFor({
      context,
      module: moduleWithNewDecisions,
      slice: { ...slice, scope },
      moduleDir,
      stage: 'implementation',
      part: partList[0],
      policyId: String(effectivePolicy?.policyId ?? ''),
      policyRisk: effectivePolicy?.risk,
      impactRisk: '',
      scope,
      authorizationDigest: guidanceAuthorizationDigestOf(effectivePolicy?.authorization),
      overBudget: deliveryOverBudgetFactOf(slice)
    })
    if (!assessed.ok) fail(deliveryGuidanceProblemOf(assessed, { action: 'design-confirm', sliceId }))
    minimumGuidance = assessed.text
  }
  // A baseline is only taken when the user did not skip that stage: taking it anyway while writing the
  // skip record would be a false record of both. The explicit skip is the only way a confirmed design
  // ends up without a baseline; check then collects read-only material and never claims a pass.
  const baselineSkipped = skips(current, slice, 'baseline')
  const baselineTimer = baselineSkipped ? null : startWorkTimer(context)
  const baseline = baselineSkipped
    ? null
    : await createSliceBaseline({
      moduleDir,
      module: moduleWithNewDecisions,
      slice,
      sliceId,
      scope,
      workspace,
      gitDir,
      root,
      productRule,
      context,
      // A controlled confirmation publishes its baseline records, its reference and its book only
      // through its own gated state write, so a grant taken back before that write changes nothing.
      deferWrites: activeGate !== null
    })
  const baselineWork = finishWorkTimer(baselineTimer)
  const base = baseline?.base ?? null
  const baseStatus = baseline?.baseStatus ?? []
  const baseFingerprints = baseline?.baseFingerprints ?? {}
  const moduleCl = baseline?.moduleCl ?? null
  const pendingRef = baseline?.pendingRef ?? null
  // A policy update bound to the revision it was authorized at must not be written onto a different
  // module version. Taking a P4 baseline can add or reopen the module changelist record and move the
  // revision; when that happened the authorization is stale and the confirmation stops before any
  // implementation book or state write.
  const writeRevision = moduleCl?.revision ?? current.revision
  if (policyUpdate?.needsSeam === true && policyUpdate.expectedRevision !== writeRevision) {
    // The strict P4 baseline of this very action writes its own records (the per-slice opened state and
    // its binding to the baseline snapshot), each compared against the revision this action read, so a
    // document that differs anywhere else was changed by somebody else. For this action's own baseline
    // writes the trusted seam is asked again at the exact revision the confirmation replaces, instead of
    // refusing a change the user already authorized; anything else still stops with the original reason.
    const ownBaseline = isPlainObject(moduleCl?.module)
      && ownBaselineWritesOnlyOf({ before: current, after: moduleCl.module, workspaceName: slice.workspace })
    if (!ownBaseline) {
      fail(`${sliceId} 在确认期间模块版本变了（${String(policyUpdate.expectedRevision)} → `
        + `${String(writeRevision)}）：这次政策更新授权绑定的是旧版本，`
        + '没有写新政策、没有进入实现；先核对记录再重新 design-confirm')
    }
    const reauthorized = await deliveryPolicyUpdateAuthorizedOf({
      moduleDir,
      module: moduleCl.module,
      slice,
      context,
      previousPolicy: deliveryPolicyOf(slice),
      nextPolicy: policyUpdate.policy,
      action: 'design-confirm',
      moduleRevision: writeRevision
    })
    if (!reauthorized.ok) fail(reauthorized.problem)
    policyUpdate = {
      ...policyUpdate,
      facts: reauthorized.facts,
      seam: reauthorized.seam,
      expectedRevision: writeRevision
    }
  }
  // A design that lists parts is done one part at a time; each part gets its own budget and review.
  const implBookOptions = implementationBookOptionsOf({
    module: moduleWithNewDecisions,
    slice: { ...slice, scope },
    mode: modeOf(current, slice),
    paths: scope,
    manualImplementation,
    design: slice.design,
    noBaseline: baseline === null
  })
  // A Designer may suggest commands nobody configured. They are never executed and never handed to the
  // Tasker as commands; the Lead is told they exist so the user can decide whether to add a real one.
  const unauthorizedCommands = Array.isArray(implBookOptions.unmatched) ? implBookOptions.unmatched : []
  const taskBookPaths = { impl: implTaskBookPathOf(moduleDir, sliceId) }
  // A Slice on the delivery protocol gets no fixed role chain for the Tasker either: the Lead hands
  // the controlled dispatch to the child it picked.
  const boardResult = manualImplementation || isTeamDelivery(slice) || nativeExecutorActive(context)
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams, agent, slice, taskBookPaths
    }))
  const board = boardResult.board
  const implTaskId = isPlainObject(board?.tasks?.impl) ? board.tasks.impl.id : null
  // A Slice on the formal controlled channel hands the child a controlled dispatch: the book and the
  // answer name the destination registration generates instead of the old fixed result path.
  const prompt = manualImplementation ? '' : taskerPrompt({
    module: moduleWithNewDecisions,
    slice: { ...slice, scope, requirementExamples },
    moduleDir,
    sliceDir: sliceDirOf(moduleDir, sliceId),
    implTaskId,
    addedDecisions: created,
    userQuote,
    asOf,
    resultPath: defaultResultPathOf(moduleDir, sliceId),
    part: firstPart,
    moduleCl: moduleCl?.number ?? null,
    codeExtensions: codeExtensionsOf(context.config),
    pluginRoot: context.pluginRoot,
    // The patch does not exist yet, so the confirmed scope is what says which languages this Slice is
    // written in; a scope of directories leaves the language to the files the Tasker creates.
    profiles: effectiveCodeProfiles(context.config),
    files: scope,
    reviewFlow: newFlowDesign ? 2 : null,
    controlled: v2Ledger,
    minimumGuidance,
    ...implBookOptions
  })
  // The baseline may take a while; ask once more right before the implementation book is published so
  // a grant taken back during it does not leave a fresh downstream dispatch book behind.
  if (activeGate !== null && !manualImplementation) {
    activeGate.assertOf(moduleCl?.module ?? current)
  }
  // A controlled start publishes nothing outside its own state write: the baseline reference and the
  // implementation book are published inside the lock, after the gate's own check and before the state
  // replacement, and a write that is then refused puts both back. A publication that fails therefore
  // never leaves an implementing Slice behind, and a signing another session made at that path in the
  // meantime is never overwritten.
  const deferPublication = activeGate !== null
  const staged = deferPublication && !manualImplementation
    ? await stageTaskBook(taskBookPaths.impl, prompt, { controlled: v2Ledger })
    : null
  const written = manualImplementation
    ? null
    : staged ?? await writeTaskBook(taskBookPaths.impl, prompt, { controlled: v2Ledger })
  const policySelect = policyUpdate?.needsSeam === true
    ? (selection = {}) => {
      assertPolicyUpdateAtWrite(policyUpdate, selection.original ?? null)
      return 0
    }
    : null
  // What this confirmation published inside its own write, and what a rejected write has to put back.
  const publication = { refDone: false, previousRef: null, recoveryRef: null, recoveryOnlyCopy: false }
  const publishInsideWrite = deferPublication
    ? async () => {
      if (pendingRef !== null) {
        publication.previousRef = await publishedRefCommit(pendingRef.gitDir, pendingRef.ref)
        await keepReplacedRef({ pendingRef, publication })
        await setRef(pendingRef.gitDir, pendingRef.ref, pendingRef.commit)
        publication.refDone = true
      }
      if (staged !== null) await staged.publish()
    }
    : null
  const restoreAfterRejectedWrite = async ({ outcome } = {}) => {
    if (outcome === 'unknown') {
      return {
        note: '基线引用和实现任务书已经换成这次确认的新发布，但状态写入结果说不准；没有回滚，'
          + '先人工核对 module.json、引用和任务书再继续'
      }
    }
    const notes = []
    if (staged !== null) {
      const restored = await staged.restore().catch((error) => ({ restored: false, reason: reasonOf(error) }))
      if (restored?.restored === true) notes.push('实现任务书已经恢复成这次确认之前的那一份')
      else if (restored?.reason === 'replaced') {
        notes.push('实现任务书没有恢复：路径上现在是别的会话签发的文件，原样保留；先人工核对再继续')
      } else notes.push('这次签发没有发布到实现任务书路径，原有文件原样保留')
    }
    if (publication.refDone && pendingRef !== null) {
      const now = await publishedRefCommit(pendingRef.gitDir, pendingRef.ref)
        .catch((error) => ({ ok: false, commit: null, reason: reasonOf(error) }))
      if (now.ok !== true) {
        notes.push('基线引用现在读不出来，没有回滚它；先人工核对')
      } else if (now.commit !== pendingRef.commit) {
        notes.push('基线引用已经不是这次确认发布的那一份，别的会话改过它；原样保留，先人工核对')
      } else if (publication.previousRef?.ok === true
        && typeof publication.previousRef.commit === 'string' && publication.previousRef.commit !== '') {
        try {
          await setRef(pendingRef.gitDir, pendingRef.ref, publication.previousRef.commit)
          publication.recoveryOnlyCopy = false
          notes.push('基线引用已经恢复成这次确认之前的那一份')
        } catch (error) {
          notes.push(`基线引用没能恢复（${reasonOf(error)}）；先人工核对`)
        }
      } else if (publication.previousRef?.ok === true) {
        const deleted = await deleteRefs(pendingRef.gitDir, [pendingRef.ref])
          .catch((error) => ({ deleted: [], failed: [{ ref: pendingRef.ref, reason: reasonOf(error) }] }))
        if (deleted.failed.length === 0) publication.recoveryOnlyCopy = false
        notes.push(deleted.failed.length === 0
          ? '基线引用已经撤掉（这次确认之前它不存在）'
          : '基线引用没能撤掉；先人工核对')
      } else {
        notes.push('基线引用没法恢复：确认前就读不出它指向哪里；原样保留，先人工核对')
      }
      publication.refDone = false
    }
    await dropReplacedRef({ pendingRef, publication })
    return { note: notes.join('；') }
  }
  const gateOptions = activeGate === null
    ? (policySelect === null ? undefined : { select: policySelect })
    : activeGate.optionsOf({
      ...(policySelect === null ? {} : { select: policySelect }),
      ...(publishInsideWrite === null ? {} : { beforeCommit: publishInsideWrite })
    })
  // A host cancellation that arrives while this confirmation is still reading, or while the state file
  // is busy and the write is retried, must not turn into an implementation nobody asked for. The signal
  // is read again in the very same synchronous interval as the state replacement - the last moment a
  // cancellation can still be honoured - and it is asked before every attempt, so a retry that starts
  // after the cancellation is refused as well. The refused write then puts the reference and the book
  // back through the hook below, so neither the state nor the budget moves.
  const cancelSignal = context?.exec?.signal ?? null
  const gatedOptions = deferPublication && typeof gateOptions?.select === 'function'
    ? {
      ...gateOptions,
      select: (selection = {}) => {
        if (cancelSignal?.aborted === true) {
          fail(`${sliceId} 这次确认在发布前被中断（signal 已中止）；没有写状态、没有扣派发`)
        }
        return gateOptions.select(selection)
      }
    }
    : gateOptions
  const finalOptions = publishInsideWrite === null
    ? gatedOptions
    : { ...(gatedOptions ?? {}), onRejected: restoreAfterRejectedWrite }
  const hint = manualImplementation ? null : dispatchHint({
    config: context.config, role: 'task', name: childNameOf({ role: 'tasker', id: sliceId, slice }),
    tools: context.tools, agent
  })
  const implWatchAt = currentTime(context)
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const pilotHead = pilotSlice ? await worktreeHeadOf(root) : null
  let landed = false
  const updated = await updateModule(moduleDir, moduleCl?.revision ?? current.revision, (draft) => {
    if (!Array.isArray(draft.contract?.decisions)) {
      draft.contract = { ...(draft.contract ?? {}), decisions: [] }
    }
    draft.contract.decisions.push(...created)
    if (created.length > 0) draft.contract.asOf = asOf
    // The baseline records this start prepared in memory are published by this very write, so a refusal
    // at its last authorization check leaves neither them nor the start behind.
    applyPendingP4Baseline(draft, moduleCl?.pending ?? null)
    const target = findSlice(draft, sliceId)
    target.decisions = recorded
    target.scope = [...scope]
    if (baseline === null) delete target.snapshots
    else target.snapshots = { base: baseline.base.commit, baseStatus: [...baseStatus], baseFingerprints }
    if (policyUpdate !== null) {
      target.deliveryV2 = deliveryWithPolicyOf(target.deliveryV2, policyUpdate.policy, {
        at: implWatchAt, action: 'design-confirm'
      })
    }
    // A delivery Slice gets no new protocol here, only the baseline record the first start did not have
    // yet: the confirmed range is what the candidate will be a difference from.
    if (pilotSlice && baseline !== null) {
      target.deliveryV2 = withDeliveryBaseline(target.deliveryV2, {
        base: baseline.base.commit, head: pilotHead, at: currentTime(context)
      })
    }
    // The same write that opens this implementation fixes the formal built-in selection.
    if (v2Implementation) markFormalBuiltin(target, { at: implWatchAt, source: 'design-confirm' })
    target.design = designWithQuote
    // The examples belong to the confirmed design from now on: a later part or a fix round shows this
    // record instead of picking from a draft that may already have been edited.
    if (requirementExamples.length > 0) target.requirementExamples = requirementExamples
    if (frozenWatches.length > 0) target.frozenWatches = frozenWatches
    target.contractAsOf = asOf
    target.status = 'implementing'
    target.blockedReason = null
    target.manualImplementation = manualImplementation
    // The design step counts on the Slice itself, before the part list exists.
    if (!(v2DispatchAccounted(target, { pilot: v2Ledger }) && !manualImplementation)) countDispatch(target)
    target.parts = partList
    target.currentPart = 0
    // The confirmation is spent by this very write; the baseline stage is spent only when it really was
    // skipped, never when the snapshot above actually exists.
    consumeStages(draft, target, ['design-confirm'], {
      at: implWatchAt, fromStatus: slice.status, toStatus: 'implementing', action: 'design-confirm'
    })
    if (baselineSkipped) {
      consumeStages(draft, target, ['baseline'], {
        at: implWatchAt, fromStatus: slice.status, toStatus: 'implementing', action: 'design-confirm'
      })
    }
    if (manualImplementation) {
      // The implementation stage is skipped: no Tasker is dispatched, so no board slot and no watch
      // is left behind for a child that was never sent anywhere.
      consumeStages(draft, target, ['implementation'], {
        at: implWatchAt, fromStatus: slice.status, toStatus: 'implementing', action: 'design-confirm'
      })
    } else {
      if (board !== null) target.board = board
      if (newFlowDesign) target.activeExecutor = { name: hint.name, part: partList[0].id, round: null }
      // The Tasker is dispatched with this very write, so the watch names the part it has to deliver.
      recordDispatchWatch(target, {
        role: 'tasker', name: hint.name, part: partList[0].id, round: null, at: implWatchAt,
        controlled: v2Ledger
      })
    }
    return null
  }, finalOptions).then((value) => {
    landed = true
    return value
  }).finally(async () => {
    // A signing that never reached its write (or already published and was restored) leaves nothing
    // behind next to the book path. What the replaced signing and the replaced pointer still need as
    // their only copy stays, because this write did not land.
    if (staged !== null) await staged.discard({ landed }).catch(() => {})
    await dropReplacedRef({ pendingRef, publication, landed })
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at: implWatchAt })
    if (baselineWork !== null) {
      metrics.recordLeadWork?.({
        moduleDir,
        module: updated.module,
        sliceId,
        work: 'baseline',
        stage: 'design',
        ...baselineWork,
        part: partList[0]?.id ?? sliceId,
        keySuffix: 'design-confirm-baseline'
      })
    }
    if (!manualImplementation && written !== null) {
      const rel = sliceRelPath(sliceDirOf(moduleDir, sliceId), written.path)
      if (rel !== null) {
        metrics.recordArtifacts?.({
          moduleDir,
          module: updated.module,
          sliceId,
          at: implWatchAt,
          items: [{ relPath: rel, bytes: writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, false) }]
        })
      }
      registerRoleDispatch(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'tasker',
        stage: 'implementation',
        part: partList[0]?.id ?? sliceId,
        round: null,
        taskBookPath: written.path,
        sha12: written.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at: implWatchAt,
        deliveryControlled: v2Ledger
      })
    }
  })
  const reminder = manualImplementation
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
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    manualImplementation
      ? `已确认 ${sliceId} 的设计；实现阶段被用户跳过了，这次没有 Tasker 任务书、没有派发，也不占派发次数。`
      : `已确认 ${sliceId} 的设计，实现阶段可以开始${implTaskId === null ? '' : `（任务 ${implTaskId}）`}。`
  ]
  if (created.length > 0) {
    lines.push(`新记下 ${created.length} 条决定：${created.map((decision) => decision.id).join('、')}；契约版本现在是截至 ${asOf}。`)
  }
  if (baseline === null) {
    lines.push('用户跳过了基线阶段：这一片没有私有基线快照，后面的 check 只会只读收集材料，不会假装通过。')
  } else {
    if (base.ignored.length > 0) {
      lines.push(`这些文件被 .gitignore 忽略，没有进基线：${base.ignored.join('、')}。`)
    }
    if (typeof base.emptyNote === 'string' && base.emptyNote !== '') lines.push(base.emptyNote)
    lines.push(`基线已经拍好（范围：${scope.join('、')}）。`)
  }
  if (hasRequirements(slice.design)) {
    lines.push(`这次确认了 ${slice.design.requirements.length} 条编号要求：${requirementIdsOf(slice.design.requirements).join('、')}；`
      + 'Tasker 的每次交付都要为到期的那几条各交一条证据，审查也会逐条核实。')
  }
  if (moduleCl !== null) {
    lines.push(`模块 CL：${moduleCl.number}${moduleCl.created ? '（新建的）' : '（沿用的）'}；Tasker 的改动要先 check out 到这个 CL。`)
    if (moduleCl.removedLines > 0) {
      lines.push(`CL 说明里有 ${moduleCl.removedLines} 行带内部编号，已经删掉。`)
    }
  }
  if (unauthorizedCommands.length > 0) {
    lines.push(`提醒：设计建议的这些命令不在工作区配置里，仅供参考、不会执行，也不会发给 Tasker：${unauthorizedCommands.join('、')}。`)
  }
  if (manualImplementation) {
    lines.push('这一片没有私有快照之外的交付要求：你实现完以后直接调用 check，check 不要求交付文件。')
  } else {
    lines.push(`任务书：${written.path}`, `任务书指纹：${written.sha12}`)
  }
  if (boardResult.warning !== null) lines.push(`提醒：${boardResult.warning}。`)
  const longHint = longCommandHint(workspaceOf(current, slice))
  if (longHint !== null) lines.push(longHint)
  if (typeof cross.note === 'string') lines.push(cross.note)
  const skippedNote = skippedModulesLine(cross.skipped)
  if (skippedNote !== null) lines.push(skippedNote)
  const reminderNote = dispatchReminderNote(reminder)
  if (reminderNote !== null) lines.push(reminderNote)
  if (manualImplementation) {
    lines.push('', '下一步：实现完成后调用 check；check 会把真实改动、真实命令结果写进检查记录。')
  } else if (pilotSlice) {
    lines.push(
      '',
      '下一步：这次走新交付协议的受控派发，先调 delivery-attempt（op=register，role=tasker，stage=implementation）登记这次派发：',
      `taskBookPath 用 ${written.path}，taskBookSha12 用 ${written.sha12}；`,
      ...V2_REGISTER_IDENTITY_LINES,
      `登记返回的 dispatchMessage 才是要原样发给子智能体 ${hint.name} 的消息，结果文件必须交回登记返回的 artifactPath，不要用旧默认结果路径。`,
      `派发参数：${hint.example}`
    )
  } else {
    lines.push('', `下一步：把下面这段消息原样发给子智能体 ${hint.name}。`, '', dispatchMessage(written.path, written.sha12), '', `派发参数：${hint.example}`)
  }
  return {
    ok: true,
    action: 'design-confirm',
    sliceId,
    decisions: created.map((decision) => decision.id),
    implTaskId,
    taskBookPath: written?.path ?? null,
    sha12: written?.sha12 ?? null,
    implPath: v2Ledger ? null : defaultResultPathOf(moduleDir, sliceId),
    handoff: written === null
      ? null
      : { role: 'tasker', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 },
    dispatchMessage: written === null || v2Ledger
      ? null
      : dispatchMessage(written.path, written.sha12),
    ...(v2Ledger
      ? {
        delivery: {
          next: 'register',
          action: 'delivery-attempt',
          op: 'register',
          sliceId,
          role: 'tasker',
          stage: 'implementation',
          part: partList[0].id,
          taskBookPath: written.path,
          taskBookSha12: written.sha12,
          note: V2_REGISTER_NOTE
        }
      }
      : {}),
    dispatchHint: hint,
    ...(newFlowDesign ? { reviewFlow: 2 } : {}),
    ...(newFlowDesign && !manualImplementation
      ? { activeExecutor: { name: hint.name, part: partList[0].id, round: null } }
      : {}),
    moduleCl: moduleCl?.number ?? null,
    otherModules: cross.otherModules,
    otherModulesSkipped: cross.skipped,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Refresh the description of the module changelist, unless the user edited it by hand. The known
 * description is the text this plugin wrote last time, so comparing the server's copy with it tells
 * an edited changelist apart from an untouched one. A hand-edited description is never overwritten:
 * the new draft goes to a file next to the module instead.
 * @param options - `{ moduleDir, module, workspace, workspaceName, slice, context }`
 * @returns `{ number, revision, warning, draftPath? }`, or null for a git workspace / no changelist
 */
async function syncModuleClDescription({ moduleDir, module, workspace, workspaceName, slice, context }) {
  if (workspace?.vcs !== 'p4') return null
  // The isolated exercise never rewrites a changelist description: the server is only read, so a
  // changelist nobody registered here stays exactly as its owner left it.
  if (strictP4On(context, slice)) return null
  const record = isPlainObject(module?.cls?.[workspaceName]) ? module.cls[workspaceName] : null
  if (!Number.isInteger(record?.number)) return null
  const settings = p4Settings(workspace, context?.p4)
  let current
  try {
    current = await readChange(settings, record.number)
  } catch (error) {
    return { number: record.number, revision: module.revision, warning: `读模块 CL ${record.number} 的说明失败（${reasonOf(error)}）` }
  }
  // A changelist that can no longer be read was submitted (P4 may hand out a new number on submit) or
  // removed; either way there is nothing left to describe.
  if (current.ok !== true) return { number: record.number, revision: module.revision, warning: null }
  const description = clDescription(module, workspaceName, slice)
  // The changelist keeps the last description this plugin wrote as one text; P4 hands it back as lines.
  const normalized = (value) => {
    const list = (Array.isArray(value) ? value : String(value ?? '').split('\n'))
      .map((line) => String(line ?? '').trim())
    while (list.length > 0 && list[0] === '') list.shift()
    while (list.length > 0 && list[list.length - 1] === '') list.pop()
    return list.join('\n')
  }
  if (normalized(current.description) !== normalized(record.description)) {
    const draftPath = join(moduleDir, `${workspaceName}-cl-description.md`)
    await writeTextAtomic(draftPath, `${description.text}\n`, 'utf8')
    return {
      number: record.number,
      revision: module.revision,
      draftPath,
      warning: `模块 CL ${record.number} 的说明被改过，没有覆盖；新草稿在 ${draftPath}`
    }
  }
  try {
    await setChangeDescription(settings, record.number, description.text.split('\n'))
  } catch (error) {
    return { number: record.number, revision: module.revision, warning: `模块 CL ${record.number} 的说明没更新成功（${reasonOf(error)}）` }
  }
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    if (!isPlainObject(draft.cls)) draft.cls = {}
    const target = isPlainObject(draft.cls[workspaceName]) ? draft.cls[workspaceName] : {}
    draft.cls[workspaceName] = { ...target, description: description.text }
    return null
  })
  return { number: record.number, revision: updated.module.revision, warning: null }
}

/**
 * Reject scope additions that overlap the existing scope in either direction. Extending the
 * baseline over a path that already holds changed files would silently swallow those changes.
 */
function assertNoScopeOverlap(paths, scope, sliceId) {
  const existing = Array.isArray(scope) ? scope : []
  for (const path of paths) {
    if (inScope(path, existing)) {
      fail(`补范围失败：${path} 已经在 ${sliceId} 的范围里了，让 Tasker 只列还不在范围里的具体文件`)
    }
    for (const entry of existing) {
      if (inScope(entry, [path])) {
        fail(`补范围失败：${path} 会包住已经在范围里的 ${entry}，补进来会把 Tasker 已经改好的内容卷进基线；让 Tasker 只列还不在范围里的具体文件`)
      }
    }
  }
}

/**
 * Action `scope-add`: extend the baseline with more files and lift a scope block.
 * @param params - `{ moduleDir, sliceId, paths, reason }`
 * @param context - action context
 * @returns a summary that warns about the snapshot semantics
 */
export async function scopeAdd(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'scope-add', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const reason = requireText(params, 'reason')
  const paths = requireScopeArray(params?.paths, '参数 paths')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  refuseBrokenDelivery(slice, sliceId)
  // A blocking revert journal of this Slice or of one of its dependencies stops the range change
  // before the baseline is extended or the state is written; the same rule is asked again in the lock.
  const scopeJournalProblem = await revertJournalGateProblemOf({
    moduleDir, module: current, slice, sliceId, dependencies: true
  })
  if (scopeJournalProblem !== null) fail(scopeJournalProblem)
  // Widening the range moves bytes into the baseline of an area: in a module that is not pure Git every
  // area has to be qualified again before that write, exactly as at the baseline and the check.
  const scopeWorkspaceRefusal = await mixedWorkspaceRefusalOf({
    module: current, slice, sliceId, context, moduleDir, phase: 'scope-add'
  })
  if (scopeWorkspaceRefusal !== null) fail(scopeWorkspaceRefusal)
  // Widening the range moves bytes into the baseline, so the delivery protocol needs the user's own words
  // and a provable pre-change state for every path it adds. An older Slice keeps the old behaviour. The
  // switch of this tool instance only decides whether a Slice that never started the protocol may begin
  // it; a Slice that already carries the record keeps its rules when a later call runs the default tool,
  // because the persisted record - not the current switch - is what protects the baseline it holds.
  const pilotScope = isTeamDelivery(slice)
  const scopeQuote = typeof params.userQuote === 'string' ? params.userQuote.trim() : ''
  if (pilotScope && scopeQuote === '') {
    fail(`${sliceId} 补范围要带上用户授权的原话 userQuote：范围变化必须能追溯到用户，不能只凭 Lead 的判断`)
  }
  const blockedByScope = slice.status === 'blocked' && slice.blockedReason?.kind === 'scope'
  if (slice.status !== 'implementing' && !blockedByScope) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，补范围只用于实现中或因范围停下的 Slice`)
  }
  assertNoScopeOverlap(paths, slice.scope, sliceId)
  const base = slice.snapshots?.base
  const baselineMissing = typeof base !== 'string' || base === ''
  const workspace = workspaceOf(current, slice)
  const root = workspace.root
  const productRule = await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
  await assertNoProtectedInput(paths, productRule, root, '参数 paths')
  // The product repository is asked here too: the new range is registered in the module and may become
  // part of a later baseline, so it has to be a place a Slice may change at all.
  const isolation = await productIsolationOf({
    workspace, excludes: productRule.excludes, context, slice
  })
  if (isolation.problem !== null) {
    fail(`补范围之前这个仓库还不能用：${isolation.problem}。修好之后重新 scope-add`)
  }
  // A range change is a business write on the delivery protocol: the project's current trusted
  // authorization has to allow it, not only a quote parameter. The same plan also checks the rules
  // the wider scope now hits, so widening the range cannot dodge a standard or change frozen facts.
  let rangeGate = null
  let policyUpdate = null
  if (pilotScope) {
    const grant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (grant.problem !== '' || grant.gate === null) {
      fail(`${sliceId} 补范围需要当前项目授权的可信依据：${grant.problem || '当前工具实例没有给出可核对的授权'}；`
        + '这次没有移动基线，也没有改范围')
    }
    rangeGate = grant.gate
    const nextScope = [...new Set([
      ...(Array.isArray(slice.scope) ? slice.scope : []), ...paths
    ])]
    const planned = await deliveryPolicyUpdatePlanOf({
      moduleDir,
      module: current,
      slice,
      context,
      scope: nextScope,
      design: isPlainObject(slice.design) ? slice.design : null,
      patchFiles: [],
      action: 'scope-add',
      expectedRevision: current.revision
    })
    if (!planned.ok) fail(planned.problem)
    policyUpdate = planned.update
  }
  if (pilotScope) {
    const recorded = isPlainObject(slice.snapshots?.baseFingerprints) ? slice.snapshots.baseFingerprints : {}
    for (const path of paths) {
      const problem = await trustedPreChangeProblemOf({ root, path, recorded })
      if (problem !== null) {
        fail(`${sliceId} 不能把这些文件补进基线：${path} ${problem}。`
          + `先把写者停下，再二选一：把这个文件恢复成改前内容；或者用 git add 把改前版本暂存成可信的 blob`
          + `（暂存区内容要和该文件现在的字节一致）。之后重新 scope-add；这次没有移动基线，也没有改范围`)
      }
    }
  }
  // Only a Slice with a baseline has a base commit to extend. A Slice whose baseline stage the user
  // skipped gets no snapshot here: the wider range and its history are registered, nothing is invented.
  let extended = null
  if (!baselineMissing) {
    const { gitDir } = await snapshotContext(moduleDir, current, slice, sliceId, productRule)
    const extendedOptions = snapshotOptions(workspace, paths, { excludes: productRule.excludes })
    extended = await extendBase({
      gitDir, workTree: root, sliceId, base, paths: extendedOptions.paths, ignoreRules: extendedOptions.ignoreRules,
      excludes: extendedOptions.excludes, message: `${sliceId} 补范围`, vcs: workspace.vcs
    })
    await setRef(gitDir, `refs/slices/${sliceId}/base`, extended.commit)
  }
  const at = currentTime(context)
  const seamSelect = policyUpdate?.needsSeam === true
    ? (selection = {}) => {
      assertPolicyUpdateAtWrite(policyUpdate, selection.original ?? null)
      return 0
    }
    : null
  let scopeReissueCreated = false
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.scope = [...new Set([...(Array.isArray(target.scope) ? target.scope : []), ...paths])]
    // A controlled range extension invalidates the book issued for the old range/policy/baseline. An
    // existing live reissue obligation is carried; a normal implementation/fix step gets the same
    // obligation created, so only a fresh re-sign under the new range/policy can produce the next book.
    const nextPolicy = policyUpdate !== null
      ? policyUpdate.policy
      : (isPlainObject(target.deliveryV2?.policy) ? target.deliveryV2.policy : null)
    const scopeReissue = pilotScope
      ? carriedReissueOnScopeAddOf({ slice: target, nextPolicy, at })
      : null
    if (policyUpdate !== null) {
      target.deliveryV2 = deliveryWithPolicyOf(target.deliveryV2, policyUpdate.policy, {
        at, action: 'scope-add'
      })
    }
    if (scopeReissue !== null) {
      target.deliveryV2 = { ...(target.deliveryV2 ?? {}), taskBookReissue: scopeReissue }
      // A range extension during an active controlled recheck clears the old recovery book/name with
      // the live reissue book: the same fresh re-sign must issue the next valid book, and until then
      // neither the old recovery book nor the old re-sign book is registrable for this recheck.
      syncRecheckRecoveryOf(target, {
        stage: scopeReissue.stage,
        part: scopeReissue.part,
        bookPath: '',
        bookSha12: '',
        executorName: ''
      })
      // The old executor and its reminder must not stay active under the new policy. Formal re-signs
      // issue and bind a new trusted name on receipt; non-formal pilot slices keep their historical
      // activeExecutor record (they mint no trusted name) but the stale reminder is still cleared.
      if (isFormalBuiltinSlice(target) || formalDeliveryOn(context)) delete target.activeExecutor
      clearDispatchWatch(target, { role: 'tasker' })
      scopeReissueCreated = true
    }
    if (extended !== null) target.snapshots = { ...(target.snapshots ?? {}), base: extended.commit }
    // The range change is kept as history with the reason it was made; for a Slice without a baseline it
    // also records that this was a registration only, so a later reader does not look for a commit.
    target.scopeAdds = [
      ...(Array.isArray(target.scopeAdds) ? target.scopeAdds : []),
      {
        paths: [...paths], reason, at, base: extended?.commit ?? null, unbased: extended === null,
        ...(pilotScope ? { userQuote: scopeQuote } : {})
      }
    ]
    // Going back to the status the Slice had before the scope block keeps a fix round a fix round.
    const resolved = blockedByScope
      ? resolveStop(draft, sliceId, `补进范围：${paths.join('、')}（${reason}）`, at)
      : null
    target.status = resolved?.fromStatus ?? slice.blockedReason?.fromStatus ?? 'implementing'
    target.blockedReason = null
    return null
  }, withRevertJournalRecheck(
    rangeGate !== null
      ? rangeGate.optionsOf(seamSelect === null ? {} : { select: seamSelect })
      : (seamSelect === null ? {} : { select: seamSelect }),
    { moduleDir, sliceId, dependencies: true }))
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  const lines = baselineMissing
    ? [
      `已把这些文件补进 ${sliceId} 的范围：${paths.join('、')}（原因：${reason}）。`,
      '这一片的基线阶段被用户跳过了：这次只登记范围和这条改动履历，不生成基线，也不会把现有工作区当成基线；check 仍只读收集材料。'
    ]
    : [
      `已把这些文件补进 ${sliceId} 的基线：${paths.join('、')}（原因：${reason}）。`,
      '补进基线的是这些文件现在的内容；Tasker 如果已经改过这些文件，那些改动不会出现在后面的 patch 里，需要它重新改一遍。'
    ]
  if (extended !== null && extended.ignored.length > 0) {
    lines.push(`这些文件被 .gitignore 忽略，没有进基线：${extended.ignored.join('、')}。`)
  }
  if (extended !== null && typeof extended.emptyNote === 'string' && extended.emptyNote !== '') lines.push(extended.emptyNote)
  const ruleNote = productRuleNote(productRule)
  if (ruleNote !== null) lines.push(`提醒：${ruleNote}。`)
  // A range extension during an active controlled same-part recheck keeps the recovery's own task id;
  // the guidance and the returned field must name that same id so the next registration matches the
  // recovery gate instead of borrowing the original implementation attempt's task id.
  const scopeRecheckTaskId = activeRecheckTaskIdOf(slice)
  let scopeReissueTaskId = ''
  if (scopeReissueCreated) {
    const reissueStep = reissueStepOf(slice)
    const identity = reissueStep === null
      ? (scopeRecheckTaskId === ''
        ? {
          lines: [
            '这次补范围或重签前还没有任何已收件尝试，没有原任务号可沿用：登记新派发时用新的 taskId 和新的 requestId，'
              + '不要借用已取消或别的支线的任务号。'
          ],
          nextPhrase: '按新的 taskId 和新的 requestId 实名登记、派发、收件'
        }
        : reissueRegisterIdentityOf({
          slice, module: current,
          step: { stage: 'implementation', part: usageKey(slice), round: null },
          latest: null, cancelled: false
        }))
      : reissueRegisterIdentityOf({ slice, module: current, step: reissueStep, latest: null, cancelled: false })
    scopeReissueTaskId = textOf(identity.taskId) || scopeRecheckTaskId
    lines.push(
      '旧任务书、重签记录里的书和旧受信执行者名字已经失效：旧书不能再登记，旧执行者也不能继续这次派发；'
      + '补进基线后的旧交付不能直接重交，也不能按新政策或新基准重新登记。',
      ...identity.lines,
      '下一步：先按最新范围和当前政策风险补齐最低指导（指导不齐时不会签发或派发），再调用 slice-start 重签任务书并取得受信执行者名字；'
      + `之后用新书和受信执行者名字${identity.nextPhrase}，再重新 check。`
    )
  } else {
    lines.push('下一步：让 Tasker 继续，改完重新交一次。')
  }
  return {
    ok: true,
    action: 'scope-add',
    sliceId,
    base: extended?.commit ?? null,
    unbased: baselineMissing,
    ...(scopeReissueTaskId === '' ? {} : { taskId: scopeReissueTaskId }),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/** Whether this workspace has at least one command the plugin runs itself. */
function hasRunnableCommands(workspace) {
  const items = [
    ...(Array.isArray(workspace?.build) ? workspace.build : []),
    ...(Array.isArray(workspace?.tests) ? workspace.tests : [])
  ]
  return items.some((entry) => entry?.external !== true
    && typeof entry?.command === 'string' && entry.command.trim() !== '')
}

/** Reminder for workspaces with commands that may run longer than half an hour. */
function longCommandHint(workspace) {
  const items = [
    ...(Array.isArray(workspace?.build) ? workspace.build : []),
    ...(Array.isArray(workspace?.tests) ? workspace.tests : [])
  ]
  return items.some((entry) => entry?.external !== true && Number.isInteger(entry?.timeoutMinutes) && entry.timeoutMinutes > 30)
    ? '这个工作区有超过 30 分钟的命令，check 时建议带 run_in_background: true。'
    : null
}

/**
 * Identity of the module directories one product path rule recognised: their real paths and names. Two
 * reads of the same repository that produce different identities describe different repositories as far
 * as a snapshot is concerned, whatever the ignore rules say at that moment.
 * @param rule - value returned by `productModuleDirsOfWorkspace`
 * @returns a comparable string
 */
function moduleIdentityOf(rule) {
  const modules = Array.isArray(rule?.modules) ? rule.modules : []
  return JSON.stringify(modules
    .map((item) => `${toSlash(item?.dir ?? '')}\u0000${String(item?.name ?? '')}`)
    .sort())
}

/** Stable identity of the active recovery a check started from, or an empty string. */
function recoveryIdentityOf(slice) {
  return isPlainObject(slice?.reviewRecovery) ? JSON.stringify(slice.reviewRecovery) : ''
}

/** Internal guard: the Slice did not change while the slow work ran. */
export function assertSliceUnchanged(latestSlice, slice, checksLength) {
  // The run mark of the persisted occupation is part of "unchanged": two runs of the same check number
  // share a status, a check count, a baseline and a scope, so without this mark a call would happily
  // release an occupation another session had just registered.
  const unchanged = latestSlice.status === slice.status
    && latestSlice.currentPart === slice.currentPart
    && recoveryIdentityOf(latestSlice) === recoveryIdentityOf(slice)
    && (Array.isArray(latestSlice.checks) ? latestSlice.checks.length : 0) === checksLength
    && latestSlice.snapshots?.base === slice.snapshots?.base
    && JSON.stringify(latestSlice.scope ?? []) === JSON.stringify(slice.scope ?? [])
    && JSON.stringify(latestSlice.deliveryV2?.attempts ?? []) === JSON.stringify(slice.deliveryV2?.attempts ?? [])
    && JSON.stringify(latestSlice.deliveryV2?.tasks ?? []) === JSON.stringify(slice.deliveryV2?.tasks ?? [])
    && JSON.stringify(latestSlice.deliveryV2?.policy ?? null) === JSON.stringify(slice.deliveryV2?.policy ?? null)
    && JSON.stringify(latestSlice.deliveryV2?.candidate ?? null) === JSON.stringify(slice.deliveryV2?.candidate ?? null)
    && (isPlainObject(latestSlice.pendingCheck) ? latestSlice.pendingCheck.runId ?? null : null)
      === (isPlainObject(slice.pendingCheck) ? slice.pendingCheck.runId ?? null : null)
  if (!unchanged) {
    fail(`${String(slice?.id)} 的模块在检查期间被别的动作改过，这次检查结果已作废，请重新 check`)
  }
}

/**
 * Read one attempt's registered original and prove its identity and raw bytes.
 *
 * Only the destination the attempt registered is read, and its bytes have to be the exact ones the
 * host-verified receipt recorded. Anything unreadable, replaced or on another path is reported instead
 * of being treated as "no files changed"; business content is checked separately by the branch reader.
 * @param attempt - one received attempt record
 * @returns `{ attemptId, bytes, problem }`
 */
async function originalIntegrityFactOf(attempt) {
  const attemptId = String(attempt?.attemptId ?? '')
  const recorded = isPlainObject(attempt?.result) ? attempt.result : null
  if (recorded === null) return { attemptId, bytes: null, problem: '收件记录里没有原件信息' }
  const registered = typeof attempt?.artifactPath === 'string' ? attempt.artifactPath.trim() : ''
  const recordedPath = typeof recorded.path === 'string' ? recorded.path.trim() : ''
  if (registered === '' || recordedPath === '') {
    return { attemptId, bytes: null, problem: '登记或收件记录里没有原件路径' }
  }
  if (!isAbsolutePath(registered) || !isAbsolutePath(recordedPath)) {
    return { attemptId, bytes: null, problem: '登记的原件目的地不是绝对路径' }
  }
  if (pathKey(registered) !== pathKey(recordedPath)) {
    return {
      attemptId,
      bytes: null,
      problem: `收件记录的原件路径和登记的原件目的地不一致（登记 ${registered}，收件 ${recordedPath}）`
    }
  }
  let bytes
  try {
    bytes = await readFile(registered)
  } catch (error) {
    return { attemptId, bytes: null, problem: `原件读不到（${error?.code ?? '未知错误'}）` }
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  const recordedDigest = typeof recorded.sha256 === 'string' ? recorded.sha256.trim().toLowerCase() : ''
  if (recordedDigest === '' || digest !== recordedDigest) {
    return {
      attemptId,
      bytes: null,
      problem: `原件字节和收件记录对不上（记录 ${recordedDigest === '' ? '没写' : recordedDigest.slice(0, 12)}，`
        + `现在 ${digest.slice(0, 12)}）`
    }
  }
  return { attemptId, bytes, problem: '' }
}

/**
 * Read and verify one unchecked branch's registered original for integration attribution.
 *
 * In addition to the raw identity proof, a branch is still a delivery that has to be integrated, so its
 * bytes must parse as an object with a safe `filesTouched` list. Anything malformed is reported instead
 * of being treated as "no files changed".
 * @param attempt - one received attempt record that is not explained by an existing check
 * @returns `{ attemptId, files, problem }`
 */
async function branchOriginalFactOf(attempt) {
  const base = await originalIntegrityFactOf(attempt)
  if (base.problem !== '') return { attemptId: base.attemptId, files: [], problem: base.problem }
  let value
  try {
    value = JSON.parse(base.bytes.toString('utf8'))
  } catch {
    return { attemptId: base.attemptId, files: [], problem: '原件不是合法 JSON' }
  }
  if (!isPlainObject(value) || !Array.isArray(value.filesTouched)) {
    return { attemptId: base.attemptId, files: [], problem: '原件里没有 filesTouched 列表' }
  }
  const files = []
  for (const item of value.filesTouched) {
    if (typeof item !== 'string' || !isSafeRelative(item)) {
      return {
        attemptId: base.attemptId,
        files: [],
        problem: `原件 filesTouched 里有不安全或非文本的路径：${String(item)}`
      }
    }
    files.push(toSlash(item))
  }
  return { attemptId: base.attemptId, files, problem: '' }
}

/**
 * Covered history is not reused as the delivery content, so only its identity, registration path, raw
 * bytes and receipt digest are checked; a delivery the business step already rejected for its missing
 * `filesTouched` or BOM must not be re-required to be a valid Tasker delivery just to count as history.
 * @param attempt - one covered history attempt
 * @returns `{ attemptId, problem }`
 */
async function historyOriginalFactOf(attempt) {
  const base = await originalIntegrityFactOf(attempt)
  return { attemptId: base.attemptId, problem: base.problem }
}

/**
 * Read every unchecked branch original the current delivery has to cover, plus the covered history
 * originals whose bytes still have to match the receipts they claim.
 * @param slice - one Slice record
 * @param options - `{ attemptId, generation }`
 * @returns `{ scope, facts }` for `deliveryIntegrationProblemsOf`
 */
async function deliveryBranchFactsOf(slice, { attemptId = '', generation = 1 } = {}) {
  const scope = deliveryIntegrationScopeOf(slice, { attemptId, generation })
  if (!scope.known) return { scope, facts: [] }
  const facts = []
  for (const branch of scope.branches) facts.push(await branchOriginalFactOf(branch))
  for (const history of Array.isArray(scope.history) ? scope.history : []) {
    facts.push(await historyOriginalFactOf(history))
  }
  return { scope, facts }
}

/** Trimmed text of one record field. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Build the trusted integration request for the live records and one actual snapshot.
 *
 * A formal V2 delivery adds the verified bindings the trusted port has to answer: the common-baseline
 * commit and tree digest, the per-attempt input-version digest, the Slice's own registered non-primary
 * integration workspace, and the integrator's attempt/task/executor identity. Old pilot requests keep
 * their previous shape so existing evidence ports remain compatible.
 */
function integrationProofRequestOf({
  moduleDir, module, slice, scope, branchFacts, declaredFiles, snapshotId, requestedAt, formal = false,
  baselineDigest = ''
}) {
  const current = scope.current
  const result = isPlainObject(current?.result) ? current.result : {}
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const wsName = textOf(slice?.workspace)
  const wsRoot = wsName !== '' && isPlainObject(workspaces[wsName]) ? textOf(workspaces[wsName].root) : ''
  const baseline = isPlainObject(slice?.deliveryV2?.baseline) ? slice.deliveryV2.baseline : null
  return {
    requestId: randomUUID(),
    purpose: 'integration',
    moduleDir,
    sliceId: String(slice?.id ?? '').trim(),
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    requestedAt: requestedAt,
    base: typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base.trim() : '',
    policyId: String(slice?.deliveryV2?.policy?.policyId ?? '').trim(),
    snapshotId,
    delivery: {
      attemptId: textOf(current?.attemptId),
      taskId: textOf(current?.taskId),
      resultPath: textOf(result.path),
      resultSha256: textOf(result.sha256).toLowerCase(),
      filesTouched: Array.isArray(declaredFiles) ? [...declaredFiles] : []
    },
    branches: scope.branches.map((branch) => {
      const fact = branchFacts.find((item) => textOf(item?.attemptId) === textOf(branch?.attemptId)) ?? null
      const branchResult = isPlainObject(branch?.result) ? branch.result : {}
      return {
        attemptId: textOf(branch?.attemptId),
        taskId: textOf(branch?.taskId),
        resultPath: textOf(branchResult.path),
        resultSha256: textOf(branchResult.sha256).toLowerCase(),
        filesTouched: Array.isArray(fact?.files) ? [...fact.files] : [],
        ...(formal ? {
          role: textOf(branch?.role),
          executorRef: textOf(branch?.executorRef)
        } : {})
      }
    }),
    ...(formal ? {
      formal: {
        baseCommit: textOf(baseline?.head).toLowerCase(),
        // The baseline tree digest is computed from the real registered workspace's baseline commit at
        // check time (`baselineTreeDigestOf`); real baseline records only carry head/headState/base/at.
        baselineDigest: textOf(baselineDigest).toLowerCase(),
        inputVersionDigest: inputVersionDigestOf(current?.inputVersion),
        primaryWorkspace: textOf(module?.primaryWorkspace) || Object.keys(workspaces)[0] || '',
        workspace: { name: wsName, root: wsRoot },
        integrator: {
          attemptId: textOf(current?.attemptId),
          taskId: textOf(current?.taskId),
          role: textOf(current?.role),
          executorRef: textOf(current?.executorRef)
        }
      }
    } : {})
  }
}

/**
 * The shared write-area occupation one freeze or revert holds from its entry to its terminal state.
 *
 * Without a shared authority it stays empty and every path keeps its old behaviour. With one the
 * occupation is opened atomically by the authority at the register phase, re-checked with its token
 * before each side effect, and released only once the terminal state is on disk. An answer that is not
 * a proven grant or release never publishes and never releases.
 * @returns the mutable hold state of one action call
 */
function writerHoldStateOf() {
  return {
    context: null, moduleDir: '', sliceId: '', session: '', requestId: randomUUID(),
    occupation: null, deferred: false, released: false, lost: false, problems: []
  }
}

/**
 * Open the shared write-area occupation of this call, or re-check the one it already holds.
 *
 * The re-check carries the occupation token of the first grant: the authority compares it with its own
 * record inside its critical section, so a bare id, a superseded record, a sealed record or a changed
 * authorization is a refusal and never a new identity.
 * @param options - `{ hold, context, module, slice, moduleDir, sliceId, intent }`; `intent` is `candidate`
 *   or `revert`; a Slice that was opened on the formal built-in channel makes the shared authority
 *   mandatory, so an installation without it is refused instead of falling back to the old default
 * @returns a Chinese problem sentence, or '' when this step may go on
 */
async function writerHoldProblemOf({ hold, context, module, slice = null, moduleDir, sliceId, intent }) {
  // Without a shared authority every path keeps its old behaviour, so nothing here may add a requirement
  // the old path never had: the caller is not even resolved. A formal Slice needs the authority and is
  // refused in the authority's own words.
  const gate = context?.deliveryWriterGate
  const installed = isPlainObject(gate) && typeof gate.claim === 'function' && typeof gate.release === 'function'
  if (!installed) {
    return isFormalBuiltinSlice(slice) === true
      ? '没有安装写区权威（deliveryWriterGate）：整段占用不能只凭模块记录放行；已有占用原样保留，不发布、不释放'
      : ''
  }
  const caller = await leadCallerOf(context)
  if (caller.problem !== null) return `核不了实际调用者（${caller.problem}）：不能取得共享写区的排他占用`
  const session = textOf(caller.root?.id) || textOf(caller.caller?.id)
  let held = null
  try {
    held = await writerHoldOf({
      context, module, moduleDir, sliceId, session, requestId: hold.requestId, intent,
      taskId: '', attemptId: '', occupation: hold.occupation, phase: intent,
      // The host answers its authorization facts per protocol: a Slice on the old path is judged
      // against the legacy record, never against a start confirmation it does not have.
      protocol: isTeamDelivery(slice) ? 'team-v2' : 'legacy',
      gateRequired: isFormalBuiltinSlice(slice) === true
    })
  } catch (error) {
    return `宿主写区权威调用失败（${String(error?.message ?? error)}）：状态未知，不发布、不释放`
  }
  if (held?.needed !== true) return ''
  if (held.ok !== true || !isPlainObject(held.occupation)) {
    // A re-check that did not grant says nothing about whose record this is any more: nothing is
    // released on it, and the answer names the occupation that stays exactly as the authority left it.
    if (hold.occupation !== null) hold.lost = true
    const why = Array.isArray(held.problems) && held.problems.length > 0 ? held.problems.join('；') : '状态未知'
    return `宿主写区权威没有给这次${intent === 'revert' ? '退回' : '冻结'}发放排他占用：${why}；`
      + '已有占用原样保留，不发布、不释放'
  }
  hold.context = context
  hold.moduleDir = moduleDir
  hold.sliceId = sliceId
  hold.session = session
  hold.occupation = { occupationId: String(held.occupation.occupationId), version: held.occupation.version }
  return ''
}

/**
 * Release the occupation once the terminal state of this call is on disk.
 *
 * A release the authority does not confirm keeps the record exactly as it is: the answer then names
 * the occupation that is still held instead of presenting the action as finished.
 * @param hold - the hold state of this call
 * @returns a Chinese problem sentence, or '' when nothing is left held
 */
async function writerHoldReleaseProblemOf(hold) {
  if (hold === null || hold.occupation === null || hold.released === true) return ''
  if (hold.lost === true) {
    const problem = `共享写区占用 ${hold.occupation.occupationId} 的状态未知（最近一次重核没有通过）：没有释放，记录原样保留，先核对再继续`
    hold.problems.push(problem)
    return problem
  }
  let released = null
  try {
    released = await writerHoldReleaseOf({
      context: hold.context, moduleDir: hold.moduleDir, sliceId: hold.sliceId, session: hold.session,
      requestId: hold.requestId, occupation: hold.occupation
    })
  } catch (error) {
    released = { needed: true, ok: false, state: 'unknown', problems: [`宿主写区权威调用失败（${String(error?.message ?? error)}）`] }
  }
  if (released?.needed !== true) return ''
  if (released.ok === true) {
    hold.released = true
    return ''
  }
  const why = Array.isArray(released.problems) && released.problems.length > 0 ? released.problems.join('；') : '状态未知'
  const problem = `共享写区占用 ${hold.occupation.occupationId} 没有释放（${why}）：记录仍保留在现场，先核对再继续`
  hold.problems.push(problem)
  return problem
}

/** The answer of an action whose occupation could not be released: the record stays and is named. */
function withWriterHoldNote(result, hold) {
  if (hold === null || hold.problems.length === 0) return result
  const state = { state: 'held', requestId: hold.requestId, occupation: hold.occupation, problems: [...hold.problems] }
  if (!isPlainObject(result)) return result
  if (typeof result.text !== 'string') return { ...result, writerHold: state }
  return { ...result, text: `${result.text}\n${hold.problems.join('；')}`, writerHold: state }
}

/**
 * Judge the delivery protocol's preconditions at one checkpoint: every possible writer of the module's
 * write area has stopped (proven by trusted host evidence), and the current delivery really is the whole
 * integrated result of its unchecked same-step branches. Request parameters never supply facts; the
 * only exclusion handed to the stop check is the exact check run the finish step proved it owns.
 *
 * The shared write-area authority decides admission with an atomic occupation, not with a read-only
 * look at its registry: a look cannot keep another module's writer out between this checkpoint and the
 * candidate publish, so the occupation is opened here (or re-checked with its token) and held by the
 * caller until the candidate record or the failure result can be checked.
 * @param options - `{ moduleDir, module, slice, attemptId, declaredFiles, hostEvidence, exemption,
 *   integrationEvidence, snapshotId, context, hold }`; `exemption` is `{ runId, number }` only at the finish step after
 *   `stillOurs` was proved; `snapshotId: null` is the entry preflight before any snapshot exists; `hold`
 *   is the hold state of this call, or null when the caller has none
 * @returns `{ problems, stop, integration }`
 */
async function deliveryCandidateGuardOf({
  moduleDir, module, slice, attemptId = '', declaredFiles = [], hostEvidence = null, exemption = null,
  integrationEvidence = null, snapshotId = null, now = '', context = null, hold = null
}) {
  const problems = []
  const wantedSlice = String(slice?.id ?? '').trim()
  const stop = await writerStopCheckOf({
    module,
    moduleDir,
    sliceId: wantedSlice,
    hostEvidence,
    now: textOf(now),
    currentCheckRunId: isPlainObject(exemption) ? String(exemption.runId ?? '') : '',
    currentCheckNumber: isPlainObject(exemption) ? exemption.number : null
  })
  if (stop.ok !== true) {
    const why = Array.isArray(stop.problems) && stop.problems.length > 0
      ? stop.problems.join('；')
      : '可信宿主没有证明工作区里的旧写者及后续进程都已经停了'
    problems.push(`${why}${stop.notCovered ? `；${stop.notCovered}` : ''}`)
  } else if (hold !== null) {
    const holdProblem = await writerHoldProblemOf({
      hold, context, module, slice, moduleDir, sliceId: wantedSlice, intent: 'candidate'
    })
    if (holdProblem !== '') problems.push(holdProblem)
  }
  let integration = { problems: [], scope: null }
  const wantedAttempt = typeof attemptId === 'string' ? attemptId.trim() : ''
  if (wantedAttempt !== '') {
    const generation = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
    const { scope, facts } = await deliveryBranchFactsOf(slice, { attemptId: wantedAttempt, generation })
    integration = deliveryIntegrationProblemsOf({
      slice, attemptId: wantedAttempt, generation, branchFacts: facts, declaredFiles, writerStop: stop
    })
    problems.push(...integration.problems)
    if (scope.known && scope.branches.length > 0) {
      const formal = isFormalBuiltinSlice(slice) || formalDeliveryOn(context)
      if (formal) {
        // Formal V2: the integrated result has to be produced and frozen in the Slice's own registered
        // non-primary integration workspace, by an integrator that is not one of the branch writers.
        const formalProblems = deliveryFormalIntegrationProblemsOf({ module, slice, scope })
        integration.formal = formalProblems
        problems.push(...formalProblems)
      }
      if (typeof integrationEvidence !== 'function') {
        problems.push('同一段轮还有未纳入的支线收件：没有受信宿主的集成核对（deliveryIntegrationEvidence），'
          + '不能凭文件名、时间或自报标记把它当成已整合的整包交付；保留现场和原件，先由受信组合给出核对')
      } else if (snapshotId !== null) {
        if (typeof snapshotId !== 'string' || snapshotId.trim() === '') {
          problems.push('这次没有生成实际集成快照，不能把支线的整合证明绑定到当前交付')
        } else {
          // Formal V2 binds the proof to the verifiable tree of the real common-baseline commit from the
          // Slice's own registered workspace (not a field the fixture would have to fill in).
          let baselineDigest = ''
          if (formal) {
            const ws = isPlainObject(module?.workspaces) ? module.workspaces[textOf(slice?.workspace)] : null
            const head = textOf(slice?.deliveryV2?.baseline?.head).toLowerCase()
            if (isPlainObject(ws) && textOf(ws.root) !== '' && head !== '') {
              const computed = await baselineTreeDigestOf({ root: ws.root, commit: head })
              if (computed.ok) baselineDigest = computed.digest
              else problems.push(`正式 V2 的共同基准树摘要算不出来：${computed.problem}`)
            } else {
              problems.push('正式 V2 的共同基准提交或整合工作区读不出来：不能把整合证明绑定到共同基准树')
            }
          }
          const request = integrationProofRequestOf({
            moduleDir, module, slice, scope, branchFacts: facts, declaredFiles,
            snapshotId: snapshotId.trim(), requestedAt: textOf(now), formal, baselineDigest
          })
          const expectedRequest = structuredClone(request)
          let observation = null
          let failed = false
          try {
            observation = await integrationEvidence(structuredClone(request))
          } catch (error) {
            failed = true
            problems.push(`受信宿主的集成核对失败：${String(error?.message ?? error)}`)
          }
          if (failed !== true) {
            const judged = deliveryIntegrationProofProblemsOf({ request: expectedRequest, observation })
            integration.proof = judged
            problems.push(...judged.problems)
          }
        }
      }
    }
  }
  return { problems, stop, integration }
}

/**
 * First phase of `check`: every mechanical check on the work tree, plus the patch and the review of
 * the range. Nothing here runs a build command.
 * @param options - `{ params, context, moduleDir, sliceId, current, slice, entryStatus, fromStatus,
 *   reviewInvalidated, interrupted, runId, background, resultPath, results, resultSha256 }`
 * @returns the prepared check record and the failures / stops / hints found so far
 */
async function prepareCheck({
  params, context, moduleDir, sliceId, current, slice, entryStatus, fromStatus, reviewInvalidated,
  interrupted, runId, background, resultPath, resultBytes = null, rawResults, results, resultSha256,
  deliveryValueDigest, deliveryPart, attachedConflicts, knownRule, manualImplementation = false
}) {
  const agent = requireAgent(context)
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  const owned = userOwnedInput(params)
  // The product paths of this delivery are checked before anything the delivery asks for is considered:
  // a scope or contract stop must never be recorded for a path the snapshot keeps out of the product, and
  // no private snapshot store is written before that answer is known.
  const workspace = workspaceOf(current, slice)
  const p4Refusal = p4StrictRefusal(context, slice, workspace)
  if (p4Refusal !== null) fail(p4Refusal)
  const productRule = knownRule ?? await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
  await assertNoProtectedInput(scope, productRule, workspace.root, `${sliceId} 的范围`)
  await assertNoProtectedInput(results.filesTouched, productRule, workspace.root, '交付文件里的 filesTouched')
  await assertNoProtectedInput(owned.paths, productRule, workspace.root, '参数 userOwned')
  for (const request of results.scopeRequests) {
    await assertNoProtectedInput(request.paths, productRule, workspace.root, '交付文件里的 scopeRequests.paths')
  }
  // Recognising the directories is not the same as the arrangement still holding. The product repository
  // is asked right here, before anything is written, whether those directories are still ignored as a
  // whole and whether the product index or the current commit already records them.
  const openingIsolation = await productIsolationOf({
    workspace, excludes: productRule.excludes, context, slice
  })
  if (openingIsolation.problem !== null) {
    fail(`${sliceId} 现在不能检查：${openingIsolation.problem}。修好之后直接重新 check`)
  }
  // A path the Tasker itself touched cannot be accepted as the user's own change: the two claims
  // contradict each other and the module would lose track of who changed what.
  for (const path of owned.paths) {
    if (results.filesTouched.includes(path)) fail(`${path} 是 Tasker 自己改的，不能算用户的改动`)
  }
  const userOwnedNote = owned.paths.length > 0
    ? '这次没有处理 userOwned，问题解决后重新 check 时再带上。'
    : ''
  if (results.scopeRequests.length > 0) {
    const detail = results.scopeRequests
      .map((item) => `${item.paths.length > 0 ? item.paths.join('、') : '（没说路径）'}：${item.reason}`)
      .join('；')
    return {
      n: (Array.isArray(slice.checks) ? slice.checks.length : 0) + 1,
      stops: [],
      failures: [],
      hints: [],
      scopeStopDetail: detail,
      userOwnedNote,
      resultPath,
      results,
      resultSha256,
      deliveryPart,
      entryStatus,
      fromStatus,
      reviewInvalidated,
      interrupted,
      runId,
      background
    }
  }
  if (results.contractQuestions.length > 0) {
    return {
      n: (Array.isArray(slice.checks) ? slice.checks.length : 0) + 1,
      stops: [],
      failures: [],
      hints: [],
      contractStopDetail: results.contractQuestions.join('；'),
      userOwnedNote,
      resultPath,
      results,
      resultSha256,
      deliveryPart,
      entryStatus,
      fromStatus,
      reviewInvalidated,
      interrupted,
      runId,
      background
    }
  }
  // A fix round stays a fix round however the check got here: `fromStatus` is the status the check
  // really started from, including a Slice that resumes out of a scope or contract stop it took in a
  // fix round. Reading the raw entry status would turn those into a plain implementation round and
  // drop the Tasker's replies.
  const wasFixing = fromStatus === 'fixing'
  const fixingRound = wasFixing ? latestReviewRound(slice) : null
  const replyFailures = []
  // A manual implementation has no Tasker delivery, so it cannot answer the fix list: the round is
  // still checked for the real difference and the missing replies are stated in the answer instead of
  // failing the check for a delivery that was never asked for.
  if (wasFixing && !manualImplementation) {
    const expected = await fixIssueIds(moduleDir, sliceId, usageKey(slice), fixingRound)
    const answered = new Set(results.replies.map((reply) => reply.id))
    for (const id of expected) {
      if (!answered.has(id)) replyFailures.push(`缺少对 ${id} 的答复`)
    }
    for (const reply of results.replies) {
      if (!expected.includes(reply.id)) replyFailures.push(`答复里的 ${reply.id} 不在这一轮的修复清单里`)
    }
  }
  const base = slice.snapshots?.base
  if (typeof base !== 'string' || base === '') fail(`${sliceId} 还没有基线，先 design-confirm`)
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const parent = typeof lastCheck?.commit === 'string' && lastCheck.commit !== '' ? lastCheck.commit : base
  const n = checks.length + 1
  const { gitDir, root } = await snapshotContext(moduleDir, current, slice, sliceId, productRule)
  const sliceDir = sliceDirOf(moduleDir, sliceId)
  const status = withoutProtected(
    await vcsStatus(workspace, context, { strict: strictP4On(context, slice) }), productRule.excludes
  )
  // Paths the user confirmed as their own changes outside the scope: refresh their baseline
  // fingerprints so they stop counting as out-of-scope work, and remember the confirmation.
  // A fingerprint stored for a module path while the directory was still product content says nothing
  // about the product now, so it is dropped rather than reported as an out-of-scope change.
  const storedFingerprints = isPlainObject(slice.snapshots?.baseFingerprints)
    ? slice.snapshots.baseFingerprints
    : {}
  const baseFingerprints = Object.fromEntries(
    Object.entries(storedFingerprints)
      // The keys were recorded from git's own output, so they are matched exactly as they are: rewriting
      // separators here would drop a real product file whose name happens to contain one.
      .filter(([path]) => coversProtected(path, productRule.excludes) === null)
  )
  const baseStatusList = [...new Set(withoutProtected(
    Array.isArray(slice.snapshots?.baseStatus) ? slice.snapshots.baseStatus : [],
    productRule.excludes
  ))]
  const userOwnedEntry = owned.paths.length === 0
    ? null
    : { paths: [...owned.paths], quote: owned.quote, at: currentTime(context) }
  for (const path of owned.paths) {
    if (inScope(path, scope)) fail(`参数 userOwned 里的 ${path} 在范围里，不能算用户的范围外改动`)
    if (!Object.hasOwn(baseFingerprints, path) && !status.includes(path)) {
      fail(`参数 userOwned 里的 ${path} 不在这次的范围外改动里`)
    }
    if (!baseStatusList.includes(path)) baseStatusList.push(path)
    baseFingerprints[path] = await fileSha256(join(root, path))
  }
  const paths = [...new Set([...scope, ...results.filesTouched])]
  const snapshotPaths = snapshotOptions(workspace, paths, { excludes: productRule.excludes })
  // Declared before the first writer that can add to it: the ref of this run may come back with a
  // recovery warning, and the check has to finish with that warning in its text instead of dying on an
  // undefined list after it already wrote the ref.
  const hints = []
  if (manualImplementation) {
    // Said once, where every reader of this check sees it: no Tasker delivery was asked for, so no
    // requirement evidence and no fix replies can exist for this round.
    hints.push('这一片是实现阶段被跳过、人工实现的：这次检查不要求 Tasker 交付文件，也没有逐条要求证据和修复答复。')
  }
  const ruleNote = productRuleNote(productRule)
  if (ruleNote !== null) hints.push(ruleNote)
  // The new snapshot is built on the baseline and then hangs off the previous check, so both have to be
  // free of module content: a polluted tree would otherwise be carried into this check's history and
  // could be reviewed as if it were product.
  const prepTimer = startWorkTimer(context)
  await assertTreeWithoutProtected({
    gitDir, commit: base, excludes: productRule.excludes, where: `${sliceId} 的基线`
  })
  if (parent !== base) {
    await assertTreeWithoutProtected({
      gitDir, commit: parent, excludes: productRule.excludes, where: `${sliceId} 上一次检查的快照`
    })
  }
  // A snapshot that lost the content of the range fails here, before the ref of this check is written
  // and before anything is recorded: the alternative is a diff of two empty trees that reads as
  // "nothing changed".
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId, paths: snapshotPaths.paths, ignoreRules: snapshotPaths.ignoreRules,
    excludes: snapshotPaths.excludes, base, parent, message: `${sliceId} 第 ${n} 次检查`,
    vcs: workspace.vcs,
    // A private store lock that could not be cleaned up is a fact this check has to report, exactly like
    // the module lock: without a receiver here the warning would simply be dropped.
    onLockWarning: (warning) => hints.push(warning)
  })
  // The list of hints exists before anything that can add to it: a recovery path that returns a warning
  // must be able to finish the check, not die on an undefined list after it already wrote its ref.
  const refResult = await setRef(gitDir, `refs/slices/${sliceId}/check-${n}.${runId}`, snapshot.commit)
  if (typeof refResult?.warning === 'string') hints.push(refResult.warning)
  const baseStatus = new Set(baseStatusList)
  const outsideCandidates = new Set([
    ...status.filter((item) => !baseStatus.has(item)),
    ...results.filesTouched
  ])
  const outsideByFingerprint = await changedBaselineFiles({
    root,
    scope,
    filesTouched: results.filesTouched,
    baseFingerprints
  })
  // A P4 workspace also has to accept the `.meta` companion of an in-scope file or folder as part of
  // the range; the user's own changes still count as out-of-scope work.
  const coveredByScope = workspace.vcs === 'p4' ? inScopeWithMeta : inScope
  const outsideScope = [...new Set([
    ...[...outsideCandidates].filter((item) => !coveredByScope(item, scope)),
    ...outsideByFingerprint
  ])]
  const failures = [...replyFailures]
  const stops = []
  // Changed paths of this check, read once and shared by the requirement check and the P4 check.
  let changes = null
  if (outsideScope.length > 0) failures.push(`有范围外的改动：${outsideScope.join('、')}`)
  let patchPath = null
  let patchSha256 = null
  let patchBytes = null
  let leaks = []
  let applyCheck = null
  let whitespace = null
  let patchStats = null
  let patchDecoded = ''
  let patchDecodedFiles = []
  let patchRenameOldPaths = []
  let include = { issues: [], hints: [], excepted: [] }
  const patchText = await diffCommits(gitDir, base, snapshot.commit)
  if (patchText === '') {
    failures.push('这次检查没有改动：范围里和工作区里都没有新内容，先让 Tasker 改文件再交')
  } else {
    const ordered = orderPatch(patchText)
    // The patch is evidence of this run only: its name carries the run mark, so a run that loses the
    // check afterwards can never replace the bytes the winner's record points at.
    patchPath = join(sliceDir, `patch-${n}.${runId}.patch`)
    await writeTextAtomic(patchPath, ordered.text, 'latin1')
    patchBytes = Buffer.byteLength(ordered.text, 'latin1')
    patchSha256 = createHash('sha256').update(Buffer.from(ordered.text, 'latin1')).digest('hex')
    const decoded = Buffer.from(ordered.text, 'latin1').toString('utf8')
    patchDecoded = decoded
    patchStats = parsePatchStats(decoded)
    // The controlled grading chain reads the decoded paths of the same verified bytes: a quoted file
    // name with an escaped quote keeps its real `"` instead of turning the escape into a separator.
    const decodedPaths = decodedPatchPathsOf(ordered.text)
    patchDecodedFiles = decodedPaths.files
    patchRenameOldPaths = decodedPaths.renames.map(
      (pair) => String(pair?.from ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
    ).filter((path) => path !== '')
    leaks = findIdLeaks(decoded, [...usedIds(current), slice.title], leakExceptionsOf(current))
    applyCheck = await applyCheckReverse(root, patchPath)
    whitespace = await diffCheck(gitDir, base, snapshot.commit)
    if (leaks.length > 0) {
      const hits = leaks.slice(0, 5).map((hit) => `${hit.file} 第 ${hit.line} 行的 ${hit.needle}`).join('；')
      failures.push(`patch 里出现了不该出现的编号：${hits}`)
    }
    if (!applyCheck.ok) failures.push(`patch 没法在工作区上反向应用：${applyCheck.output}`)
    if (!whitespace.ok) failures.push(`patch 有空白问题：${whitespace.output}`)
    // Only the new include lines are judged; existing order is left to the review.
    try {
      include = await findIncludeIssues({
        patchText: decoded,
        readFile: (path) => readSnapshotFile(gitDir, snapshot.commit, path),
        pch: Array.isArray(workspace.pchHeaders) && workspace.pchHeaders.length > 0
          ? workspace.pchHeaders
          : DEFAULT_PCH,
        exceptions: results.includeExceptions
      })
    } catch (error) {
      include = { issues: [], hints: [`include 顺序没查成（${reasonOf(error)}），请审查时人工确认`], excepted: [] }
    }
    if (include.issues.length > 0) {
      const listed = include.issues.slice(0, 10)
        .map((issue) => `${issue.file} 第 ${issue.line} 行：${issue.message}`)
      failures.push(`include 顺序不对：${listed.join('；')}`)
    }
    hints.push(...include.hints)
  }
  // A P4 workspace check: every changed file has to be opened in the module changelist, and only
  // code files (and their `.meta`) may change at all. The snapshot cannot tell who opened a file, so
  // the opened list is read straight from the server.
  let p4 = null
  // A changelist that belongs to somebody else is a decision for the user, and so is an ownership answer
  // the plugin could not get at all: both stop this check before it reads any evidence file, so the stop
  // keeps its priority and an unreadable subprocess cannot swallow it.
  let ownershipBlocked = false
  if (workspace.vcs === 'p4') {
    const moduleCl = isPlainObject(current?.cls?.[slice.workspace]) ? current.cls[slice.workspace] : null
    changes = changes ?? await changedFiles(gitDir, base, snapshot.commit)
    if (strictP4On(context, slice)) {
      // The isolated exercise proves the whole attribution of every real difference - one depot file,
      // one original client path, one real path, one action and one verified pending changelist - and
      // records it with the check, so a later session can prove the same facts still hold.
      const attribution = await readP4Attribution({
        workspace,
        settings: p4Settings(workspace, context.p4),
        changes,
        moduleCl: moduleCl?.number ?? null,
        trusted: context?.p4Trusted ?? {},
        module: current, workspaceName: slice.workspace, moduleDir,
        agent: context?.exec?.agent ?? null,
        rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
      })
      if (!attribution.ok) {
        const details = attribution.problems.map((problem) => `P4 归属核对失败：${problem}`)
        failures.push(...details)
        p4 = {
          moduleCl: moduleCl?.number ?? null,
          changes,
          failures: details,
          stops: [],
          hints: [],
          metaHints: [],
          attribution: null
        }
        ownershipBlocked = true
      } else {
        const opened = attribution.items.map((item) => ({ rel: item.rel, change: item.change, action: item.action }))
        const outcome = await checkP4Changes({
          changes,
          opened,
          moduleCl: moduleCl?.number ?? null,
          root,
          scope: snapshotPaths.paths,
          codeExtensions: codeExtensionsOf(context.config)
        })
        failures.push(...outcome.failures)
        stops.push(...outcome.stops.map((detail) => ({ detail })))
        hints.push(...outcome.hints)
        hints.push('P4 工作区里，范围外又没有 check out 的改动查不出来；如果怀疑有，请在 P4V 里看一眼。')
        p4 = {
          moduleCl: moduleCl?.number ?? null,
          changes,
          failures: outcome.failures,
          stops: outcome.stops,
          hints: outcome.hints,
          metaHints: outcome.hints.filter((hint) => hint.includes('还没有 .meta')),
          attribution: {
            anchors: attribution.anchors,
            identity: attribution.identity,
            items: attribution.items,
            cls: attribution.cls,
            emptyProof: attribution.emptyProof
          }
        }
        ownershipBlocked = outcome.stops.length > 0
      }
    } else {
      let opened = []
      try {
        opened = await p4Opened(p4Settings(workspace, context.p4), workspace)
      } catch (error) {
        failures.push(`读 P4 的 check out 状态失败：${reasonOf(error)}`)
      }
      const outcome = await checkP4Changes({
        changes,
        opened,
        moduleCl: moduleCl?.number ?? null,
        root,
        scope: snapshotPaths.paths,
        codeExtensions: codeExtensionsOf(context.config)
      })
      failures.push(...outcome.failures)
      stops.push(...outcome.stops.map((detail) => ({ detail })))
      hints.push(...outcome.hints)
      // The plugin cannot see changes outside the range that were never opened, and saying so every time
      // keeps the report honest about what the check did and did not cover.
      hints.push('P4 工作区里，范围外又没有 check out 的改动查不出来；如果怀疑有，请在 P4V 里看一眼。')
      p4 = {
        moduleCl: moduleCl?.number ?? null,
        changes,
        failures: outcome.failures,
        stops: outcome.stops,
        hints: outcome.hints,
        metaHints: outcome.hints.filter((hint) => hint.includes('还没有 .meta'))
      }
      ownershipBlocked = outcome.stops.length > 0
        || failures.some((failure) => failure.includes('读 P4 的 check out 状态失败'))
    }
  }

  // The numbered requirements are judged against what really changed between the baseline and this
  // check's snapshot: the delivery's own claims are never the fact. This runs after the ownership rules
  // of a P4 workspace, so a changelist that needs a person's decision stops the check before any of these
  // reads happens. A check with no numbered requirement makes no extra read at all.
  let requirementsFingerprint = ''
  let requirementIds = []
  if (hasRequirements(slice.design) && !ownershipBlocked && !manualImplementation) {
    const requirements = slice.design.requirements
    // The part the delivery answers, not the part the Slice may have moved on to: an older delivery must
    // not be read as evidence for a later part, and it must not settle the part that is out now either.
    const partIndex = partIndexOfDeliveryPart(slice, deliveryPart)
    const dueIds = dueRequirementIdsOf(requirements, partIndex)
    const runningPart = usageKey(slice)
    if (runningPart !== '' && String(deliveryPart ?? '') !== '' && String(deliveryPart) !== runningPart) {
      failures.push(`这份交付答的是 \`${String(deliveryPart)}\`，现在这一片要交的是 \`${runningPart}\`；`
        + '旧交付不能把当前这一段推进到审查，按当前这一段重新交')
    } else {
      // The bytes of a delivery that no check has taken back are only a delivery of this dispatch when they
      // sit in the file this dispatch named. Copying the bytes of an earlier part under another allowed name
      // does not make them this part's answer.
      const pastChecks = Array.isArray(slice.checks) ? slice.checks : []
      const passingChecks = pastChecks.filter((entry) => entry?.passed === true)
      const takenBack = passingChecks
        .some((entry) => entry?.resultPath === resultPath && entry?.resultSha256 === resultSha256)
      // The same delivery value already answered an earlier part. Reformatting the file changes its bytes but
      // not its value, so the value digest is compared as well: only a delivery of this part can settle it.
      const answeredEarlierPart = passingChecks.some((entry) => {
        if (String(entry?.part ?? '') === '' || String(entry.part) === runningPart) return false
        if (entry?.resultSha256 === resultSha256) return true
        return deliveryValueDigest !== '' && entry?.resultValueSha256 === deliveryValueDigest
      })
      // The files this part's dispatch really used: the implementation delivery, and any delivery file an
      // earlier check of this same part already took. A re-check after the review edits one of those files in
      // place, so the names come from the records instead of being guessed from the review round number.
      const expectedDeliveries = [
        defaultResultPathOf(moduleDir, sliceId),
        // The file this fix round's own task book names: it is the current dispatch's place before any check
        // has ever taken that name, so it cannot come from the history.
        ...(wasFixing ? [fixResultPathOf(moduleDir, sliceId, runningPart, fixingRound)] : []),
        // Files an earlier passing check of this same part already took, so a re-check keeps their names.
        ...passingChecks
          .filter((entry) => String(entry?.part ?? '') === runningPart && typeof entry?.resultPath === 'string')
          .map((entry) => entry.resultPath)
      ]
      const namedByThisDispatch = expectedDeliveries
        .some((candidate) => pathKey(candidate) === pathKey(resultPath))
      if (answeredEarlierPart) {
        failures.push('这份交付已经是上段收过的交付（内容相同或只改了格式），换个文件名或放到本段指定位置'
          + '也不能回答当前这一段；请按本段的要求重新交一份交付')
      } else if (!takenBack && !namedByThisDispatch) {
        failures.push(`这份交付不在当前这一段派发的交付文件位置（${expectedDeliveries.join('、')}），`
          + '换个文件名重交旧内容不能回答当前这一段；请按任务书写的路径交本段的交付')
      }
    }
    changes = changes ?? await changedFiles(gitDir, base, snapshot.commit)
    const identities = await changeIdentitiesOf({ gitDir, base, commit: snapshot.commit, root })
    // A frozen place is checked against what really moved, not against a string comparison of spellings.
    failures.push(...frozenProblemsOf({
      watches: Array.isArray(slice.frozenWatches) ? slice.frozenWatches : [],
      changes: identities
    }))
    const evidence = normalizeRequirementEvidence(rawResults?.requirementEvidence, {
      dueIds, allIds: requirementIdsOf(requirements)
    })
    failures.push(...evidence.problems)
    if (evidence.records !== null) {
      const table = new Map(identities.map((item) => [foldWrittenPath(item.path), item]))
      const declaredPlaces = new Map()
      for (const record of evidence.records) {
        for (const location of record.locations) {
          const key = foldWrittenPath(location.path)
          if (declaredPlaces.has(key)) continue
          declaredPlaces.set(key, await realPlaceOf(root, location.path))
        }
      }
      const planned = requirementReadPlan({
        records: evidence.records, changes: table, places: declaredPlaces, scope
      })
      // Nothing is read before the places passed the change, scope and identity judgement above.
      failures.push(...planned.problems)
      const texts = new Map()
      const bySnapshot = new Map()
      for (const entry of planned.plan) {
        const list = bySnapshot.get(entry.snapshot) ?? []
        list.push(entry)
        bySnapshot.set(entry.snapshot, list)
      }
      // One entry-type query per snapshot: the same snapshot is never asked about the same names twice.
      for (const [snapshotName, entries] of bySnapshot) {
        const commit = snapshotName === 'base' ? base : snapshot.commit
        const { modes, answered } = await snapshotEntryModesOf(gitDir, commit, entries.map((entry) => entry.path))
        for (const entry of entries) {
          // Every name the delivery wrote is checked on its own, and so is the path the snapshot is asked
          // for: sharing one body read never lets a second name skip its own boundary.
          const declaredNames = Array.isArray(entry.declared) ? entry.declared : [entry.declared]
          let problem = null
          let blamed = ''
          for (const name of [...declaredNames, entry.path]) {
            const found = await fieldPathProblemOf(name, productRule, root)
            if (found === null) continue
            problem = found
            blamed = name
            break
          }
          if (problem !== null) {
            failures.push(`${entry.id} 的位置 \`${blamed}\` ${problem}，没有读取`)
            continue
          }
          if (!answered) {
            failures.push(`${entry.id} 的位置 \`${entry.path}\` 没能确认它是不是普通文件（查类型失败），没有读取`)
            continue
          }
          // The entry the delivery named has to be a regular file itself: a link in the tree never answers for
          // the file it points at, however that place resolves on disk.
          // The tree's own name for this entry is queried too, so a name this platform cannot tell apart
          // from it can be read through the entry that really exists.
          const declaredModes = await snapshotEntryModesOf(gitDir, commit, [...declaredNames, entry.path])
          let declaredProblem = ''
          for (const name of declaredNames) {
            let declaredMode = declaredModes.modes.get(name)
            // A name that this platform cannot tell apart from the tree's own name is read through that name:
            // the plan already proved it is the same ordinary file, so its type is the tree entry's type.
            if (declaredMode === undefined && declaredModes.answered && name !== entry.path
              && spaceKeyOf(name) === spaceKeyOf(entry.path)) {
              declaredMode = declaredModes.modes.get(entry.path)
            }
            if (!declaredModes.answered) declaredProblem = `${name}（查类型失败）`
            else if (declaredMode === undefined) declaredProblem = `${name}（这个快照里没有可确认的条目）`
            else if (declaredMode === '120000') declaredProblem = `${name}（是一个链接）`
            else if (declaredMode !== '100644' && declaredMode !== '100755') declaredProblem = `${name}（类型是 ${declaredMode}）`
            if (declaredProblem !== '') break
          }
          if (declaredProblem !== '') {
            failures.push(`${entry.id} 的位置 \`${declaredProblem}\` 不能当成证据`)
            continue
          }
          const mode = modes.get(entry.path)
          if (mode !== '100644' && mode !== '100755') {
            const what = mode === undefined
              ? '在这个快照里没有可确认的条目'
              : (mode === '120000' ? '是一个链接' : `的类型是 ${mode}，不是普通文件`)
            failures.push(`${entry.id} 的位置 \`${entry.path}\` ${what}，不能当成证据`)
            continue
          }
          texts.set(entry.key, await readSnapshotEntry(gitDir, commit, entry.path))
        }
      }
      failures.push(...requirementReadProblems({ plan: planned.plan.filter((entry) => texts.has(entry.key)), texts }))
    }
    requirementIds = dueIds
    requirementsFingerprint = typeof slice.design.jsonSha256 === 'string' ? slice.design.jsonSha256 : ''
  }
  // Which configured commands this check may run: a skipped build/test stage is left out, a command
  // whose paths this change does not touch is left out, and `full` overrides only the path filter.
  // The left-out commands are recorded by the runner, so "no test ran" stays visible instead of silent.
  const selection = await selectWorkspace(workspace, {
    module: current,
    slice,
    patchStats,
    patchText: patchDecoded === '' ? null : patchDecoded,
    full: params.full === true
  })
  hints.push(...selection.notes)
  const prepWork = finishWorkTimer(prepTimer)
  // The board is fixed up for the status the check started from: a Slice whose check broke off must
  // not get a task for the status the unfinished run left behind.
  const boardSlice = entryStatus === slice.status ? slice : { ...slice, status: entryStatus }
  // A designated executor Lead uses the native team board for its file-scoped workers; it never makes
  // the child session rebuild or take over the legacy fixed slots of the root's board.
  const boardResult = nativeExecutorActive(context)
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams,
      agent,
      slice: boardSlice,
      taskBookPaths: {
        impl: implTaskBookPathOf(moduleDir, sliceId),
        ...(wasFixing ? { fix: fixTaskBookPathOf(moduleDir, sliceId, usageKey(slice), fixingRound) } : {})
      },
      slots: wasFixing ? ['fix'] : undefined
    }))
  // The verification inputs are read here, before the commands start: a command may rewrite a file
  // another command declares as its input, and the run's own results then belong to bytes the later
  // commands never tested. Taking the digest at both edges of the run is what makes that visible when
  // the candidate is frozen; a Slice without a delivery protocol records no such candidate.
  const verificationInputsBefore = isTeamDelivery(slice)
    ? await verificationInputDigestOf(workspace)
    : null
  return {
    n,
    resultPath,
    results,
    resultSha256,
    deliveryValueDigest,
    deliveryPart,
    attachedConflicts,
    requirementsFingerprint,
    requirementIds,
    entryStatus,
    fromStatus,
    reviewInvalidated,
    interrupted,
    runId,
    background,
    slice,
    module: current,
    sliceId,
    moduleDir,
    gitDir,
    root,
    sliceDir,
    snapshot,
    base,
    scope,
    paths,
    productRule,
    checksLength: checks.length,
    wasFixing,
    fixingRound,
    userOwnedEntry,
    baseFingerprints,
    baseStatusList,
    outsideScope,
    failures,
    stops,
    hints,
    patchPath,
    patchDecoded,
    patchSha256,
    patchBytes,
    resultBytes,
    prepWork,
    patchStats,
    patchDecodedFiles,
    patchRenameOldPaths,
    leaks,
    applyCheck,
    whitespace,
    include,
    p4,
    board: boardResult.board,
    boardWarning: boardResult.warning,
    workspace: selection.workspace,
    selectedWorkspace: selection.workspace,
    verificationSkips: selection.skipped,
    skippedStages: selection.skippedStages,
    verificationInputsBefore,
    // The delivery protocol also records, per command, the digest of the declared inputs the command
    // really ran against; a later reader compares that with the input the candidate is frozen on.
    recordCommandInputs: isTeamDelivery(slice),
    manualImplementation,
    hasCommands: hasRunnableCommands(selection.workspace)
  }
}

/** Thrown inside a module update when this run no longer owns the check it is writing back. */
class ModuleCheckRace extends Error {}

/**
 * Re-check inside the module update that nothing took this check over since it was prepared. Two
 * sessions resuming the same interrupted check share the check number, so the number alone cannot
 * tell whose report came back; only the `runId` written into `pendingCheck` can.
 * @param target - the Slice record of the draft being written
 * @param options - `{ ran, runId, n, slice, checksLength }`; the same marks `finishCheck` verified
 *   before the slow work started
 * @throws ModuleCheckRace when the state no longer belongs to this run
 */
function assertCheckOwnership(target, { ran, runId, n, slice, checksLength }) {
  if (ran) {
    const pending = isPlainObject(target.pendingCheck) ? target.pendingCheck : null
    const owned = target.status === 'checking' && pending !== null
      && target.currentPart === slice.currentPart
      && recoveryIdentityOf(target) === recoveryIdentityOf(slice)
      && pending.n === n && pending.runId === runId
    if (!owned) throw new ModuleCheckRace()
    return
  }
  const unchanged = target.status === slice.status
    && target.currentPart === slice.currentPart
    && recoveryIdentityOf(target) === recoveryIdentityOf(slice)
    && (Array.isArray(target.checks) ? target.checks.length : 0) === checksLength
    && target.snapshots?.base === slice.snapshots?.base
    && JSON.stringify(target.scope ?? []) === JSON.stringify(slice.scope ?? [])
    && (isPlainObject(target.pendingCheck) ? target.pendingCheck.runId ?? null : null)
      === (isPlainObject(slice.pendingCheck) ? slice.pendingCheck.runId ?? null : null)
  if (!unchanged) throw new ModuleCheckRace()
}

/**
 * Judge the new risk tier and, when the recorded guidance is complete, render the fresh task book for
 * the next dispatch of a failed check whose risk was raised.
 *
 * The old task book was written for the old policy. Writing the new policy without a new book would let
 * an old book plus the new policy be registered, so this runs before the state write: a missing minimum
 * guidance stops for the user (no book, no send-back), and a complete one produces a fresh book on a new
 * path. The old book is never overwritten, so a stopped or aborted write leaves it untouched.
 * @returns `{ book, problems, stage, part, round }`; `book` is null when guidance is incomplete
 */
async function riskReissueBookOf({
  moduleDir, module, slice, sliceId, context, wasFixing, fixingRound, deliveryPart, scope, n, policyRisk,
  policyId = '', identity = ''
}) {
  const stage = wasFixing ? 'fix' : 'implementation'
  const partId = String(deliveryPart ?? usageKey(slice))
  const round = wasFixing ? fixingRound : null
  let fixList = []
  let readProblem = ''
  if (wasFixing) {
    const issuesPath = fixIssuesPathOf(moduleDir, sliceId, partId, fixingRound)
    try {
      const payload = await readJsonFile(issuesPath, '修复清单')
      fixList = Array.isArray(payload?.issues) ? payload.issues : []
      if (fixList.length === 0) readProblem = '本轮修复清单是空的，重发修复任务书没有可用的本轮问题'
    } catch (error) {
      readProblem = `读不到本轮修复清单，无法按新档位重发修复任务书：${String(error?.message ?? error)}`
    }
  }
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const partObj = parts.find((item) => String(item?.id ?? '') === partId) ?? null
  const partParam = partObj !== null && typeof partObj.text === 'string' && partObj.text.trim() !== ''
    ? partObj
    : undefined
  const guidancePart = partParam ?? { id: partId, text: '', doneCommit: null }
  const reissuePolicy = deliveryPolicyOf(slice)
  const assessment = assessDeliveryGuidanceFor({
    context,
    module,
    slice,
    moduleDir,
    stage,
    part: guidancePart,
    round,
    policyId,
    policyRisk,
    impactRisk: '',
    scope: Array.isArray(scope) ? scope : [],
    fixList,
    overBudget: deliveryOverBudgetFactOf(slice),
    authorizationDigest: isPlainObject(reissuePolicy)
      ? guidanceAuthorizationDigestOf(reissuePolicy.authorization)
      : ''
  })
  if (readProblem !== '') {
    return {
      book: null,
      problems: [readProblem, ...(Array.isArray(assessment.problems) ? assessment.problems : [])],
      stage,
      part: partId,
      round
    }
  }
  if (assessment.ok !== true) {
    return {
      book: null,
      problems: Array.isArray(assessment.problems) && assessment.problems.length > 0
        ? assessment.problems
        : ['新档位的最低指导还不齐'],
      stage,
      part: partId,
      round
    }
  }
  const bookPath = reissueTaskBookPathOf({
    moduleDir, sliceId, stage, partId, round, n, identity
  })
  const controlledBook = wasFixing
    ? (isTeamDelivery(slice) && formalDeliveryOn(context))
    : isTeamDelivery(slice)
  let prompt
  if (wasFixing) {
    const fixFiles = [...new Set([
      ...(Array.isArray(slice.scope) ? slice.scope : []),
      ...fixList.map((item) => item?.file).filter((file) => typeof file === 'string' && file.trim() !== '')
    ])]
    const issuesPath = fixIssuesPathOf(moduleDir, sliceId, partId, fixingRound)
    prompt = fixPrompt({
      module,
      slice,
      moduleDir,
      sliceDir: sliceDirOf(moduleDir, sliceId),
      fixTaskId: null,
      round: fixingRound,
      issuesPath,
      issues: fixList,
      implTaskBookPath: implTaskBookPathOf(moduleDir, sliceId),
      resultPath: fixResultPathOf(moduleDir, sliceId, partId, fixingRound),
      scope: slice.scope,
      pluginRoot: context.pluginRoot,
      profiles: effectiveCodeProfiles(context.config),
      files: fixFiles,
      reviewFlow: isConvergent(slice) ? 2 : null,
      controlled: controlledBook,
      minimumGuidance: assessment.text
    })
  } else {
    const implBookOptions = implementationBookOptionsOf({
      module,
      slice: { ...slice, scope: Array.isArray(scope) && scope.length > 0 ? scope : slice.scope },
      mode: modeOf(module, slice),
      paths: Array.isArray(scope) && scope.length > 0 ? scope : slice.scope,
      manualImplementation: false,
      design: isPlainObject(slice.design) ? slice.design : null,
      noBaseline: false,
      reviewTier: typeof slice.reviewTier === 'string' ? slice.reviewTier : null
    })
    prompt = taskerPrompt({
      module,
      slice: { ...slice, scope: Array.isArray(scope) && scope.length > 0 ? scope : slice.scope },
      moduleDir,
      sliceDir: sliceDirOf(moduleDir, sliceId),
      implTaskId: null,
      addedDecisions: [],
      userQuote: typeof slice?.design?.userQuote === 'string' ? slice.design.userQuote : '',
      asOf: module?.contract?.asOf ?? null,
      resultPath: defaultResultPathOf(moduleDir, sliceId),
      part: partParam,
      moduleCl: null,
      codeExtensions: codeExtensionsOf(context.config),
      pluginRoot: context.pluginRoot,
      profiles: effectiveCodeProfiles(context.config),
      files: Array.isArray(scope) && scope.length > 0 ? scope : (slice.scope ?? []),
      reviewFlow: isConvergent(slice) ? 2 : null,
      controlled: controlledBook,
      minimumGuidance: assessment.text,
      ...implBookOptions
    })
  }
  const written = await writeTaskBook(bookPath, prompt, { controlled: controlledBook, exclusive: true })
  return {
    book: { path: written.path, sha12: written.sha12 },
    problems: [],
    stage,
    part: partId,
    round
  }
}

/** Why a check that was stopped by hand writes a failed record instead of a passing one. */
const STOPPED_FAILURE = '检查被手动停止'

/**
 * Write the state back once the commands are done (or were skipped) and return the action result.
 *
 * The run may be stopped at any point of this write-back: the abort signal is read again after the
 * commands return, after the evidence tree is compared, before and after the record is staged, and
 * once more inside the update that writes the status. A stop that arrives before that update lands
 * turns the check into a failed, non-passing record and the Slice goes back to where it started; a
 * stop that arrives after the update has replaced `module.json` no longer changes the state, because
 * the record, the status and the job verdict then already agree on what was written.
 * @param prepared - what `prepareCheck` collected
 * @param run - `{ context, agent, verifications, runFailures, ran, cancelled, signal }`; `cancelled`
 *   says the run was stopped before this call and `signal` carries a later stop
 */
/**
 * Re-prove, inside the publish lock, that the P4 attribution of this check still holds.
 *
 * This runs before the records are staged and again before every rename attempt: a changelist, a
 * mapping, an actual owner or an identity that moved while the check ran may not become a published
 * check, and a registration that changed hands stops the publish as well.
 * @param options - `{ p4, workspace, slice, context, original }`; `original` is the locked document
 * @returns {Promise<void>}
 * @throws when the attribution or the registered changelist moved
 */
async function assertP4PublishHolds({ p4, workspace, slice, context, original, moduleDir = '' }) {
  if (!isPlainObject(p4?.attribution)) return
  const workspaceName = String(slice?.workspace ?? '')
  const registered = isPlainObject(original?.cls?.[workspaceName]) ? original.cls[workspaceName] : null
  if (p4.moduleCl !== null && p4.moduleCl !== undefined && registered?.number !== p4.moduleCl) {
    throw new Error(`这次检查写回之前模块登记的 CL 变了（${String(registered?.number ?? '没登记')} → ${String(p4.moduleCl)}）：`
      + '没有发布这次检查，请重新 check')
  }
  let problem = null
  try {
    const again = await readP4Attribution({
      workspace,
      settings: p4Settings(workspace, context?.p4),
      changes: Array.isArray(p4.changes) ? p4.changes : [],
      moduleCl: p4.moduleCl ?? null,
      trusted: context?.p4Trusted ?? {},
      module: original, workspaceName, moduleDir,
      agent: context?.exec?.agent ?? null,
      rootId: String(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId ?? '').trim()
    })
    if (!again.ok) {
      problem = again.problems.join('；')
    } else {
      const moved = compareP4Attribution(p4.attribution, again)
      if (moved.length > 0) problem = moved.join('；')
    }
  } catch (error) {
    problem = reasonOf(error)
  }
  if (problem !== null) {
    throw new Error(`这次检查写回之前 P4 归属变了（${problem}）：没有发布这次检查，请重新 check`)
  }
}

async function finishCheck(prepared, {
  context, agent, verifications, runFailures, ran, cancelled, signal, metricsExecutions = [], logArtifacts = []
}) {
  const {
    moduleDir, sliceId, slice, module, n, entryStatus, fromStatus, reviewInvalidated, interrupted, results,
    resultPath, resultSha256, deliveryValueDigest, deliveryPart, snapshot, gitDir, root, scope, paths,
    checksLength, wasFixing, fixingRound,
    userOwnedEntry, baseFingerprints, baseStatusList, outsideScope, patchPath, patchSha256, patchBytes,
    resultBytes = null, prepWork, patchStats, impactRisk = '', impactReasons = [],
    leaks, applyCheck, whitespace, include, p4, board, boardWarning, workspace, productRule, runId, background,
    attachedConflicts, requirementsFingerprint, requirementIds, reissuedExecutor = null
  } = prepared
  const policyUpdate = isPlainObject(prepared.policyUpdate) ? prepared.policyUpdate : null
  const hold = isPlainObject(prepared.writerHold) ? prepared.writerHold : null
  const failures = [...prepared.failures, ...(Array.isArray(runFailures) ? runFailures : [])]
  const at = currentTime(context)
  // The real-diff impact raise this check already applied keeps its own derivation; it only leaves the
  // same trace a raise of a qualified whole review leaves, so every raise of one delivery is one ledger.
  const appendImpactRaiseOnDraft = (delivery, {
    previousRisk = '', previousCandidateId = '', toCandidateId = ''
  } = {}) => {
    if (impactRisk === '' || !isPlainObject(policyUpdate?.policy)) return delivery
    const reasons = (Array.isArray(impactReasons) ? impactReasons : []).map((item) => String(item ?? '')).filter((item) => item !== '')
    return appendRiskRaiseLedgerOf(delivery, {
      at,
      action: 'check',
      from: previousRisk,
      to: String(policyUpdate.policy.risk ?? ''),
      reason: `第 ${n} 次检查的已核接口/共享布局影响${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}：`
        + `风险上调到 ${String(policyUpdate.policy.risk ?? '')}`,
      source: { kind: 'trusted-check', check: n, commit: String(snapshot?.commit ?? '') },
      fromPolicyId: String(policyUpdate.previousPolicyId ?? ''),
      toPolicyId: String(policyUpdate.policy.policyId ?? ''),
      snapshotId: String(snapshot?.commit ?? ''),
      check: n,
      fromCandidateId: previousCandidateId,
      toCandidateId
    })
  }
  const allVerifications = Array.isArray(verifications) ? verifications : []
  // New-protocol retry limit: one part may receive at most two real send-backs. Only a real send-back is
  // counted, so a stopped, manual, owner-held, budget-blocked or recovery re-check never uses up an
  // attempt; the record of earlier send-backs is the published check entries themselves. The budget is
  // keyed by part (and fix round), not by child name: a re-dispatch in another session under a new name
  // must not reset attempts already spent on the same work, while the same Tasker working another part
  // gets that part's own allowance.
  const newFlowCheck = isConvergent(slice)
  const executorName = newFlowCheck && isPlainObject(slice?.activeExecutor)
    ? String(slice.activeExecutor.name ?? '')
    : ''
  // DSH addresses a nested child by its full path when continuing it: an executor Lead continues its
  // own Tasker as `<executorName>/<child name>`; root callers keep the plain child name.
  const executorPath = nativeAgentPathOf(context, executorName)
  const retryPart = usageKey(slice)
  const retryRound = wasFixing ? fixingRound : null
  const priorSendBacks = newFlowCheck
    ? (Array.isArray(slice.checks) ? slice.checks : []).filter((entry) => (
      (entry?.sentBack === true || entry?.evidenceSendBack === true)
      && String(entry?.part ?? '') === retryPart && (entry?.round ?? null) === retryRound
    )).length
    : 0
  const retryLimitReached = newFlowCheck && priorSendBacks >= 2
  // The attached conflict records ride along in every answer this check gives: they are material for the
  // Lead, never a verdict, and a stop does not make them disappear.
  const conflictText = designConflictText(attachedConflicts)
  // A stop is not a verdict: it is remembered here and re-read at every point of the write-back.
  let stoppedByHand = cancelled === true
  let stopNoted = stoppedByHand
  let passed = false
  let stopped = stoppedByHand
  let noSendBackBudget = false
  let lockSuspected = false
  /**
   * Read the abort state again and note the stop in the evidence.
   * @returns the verdict as it stands now
   */
  const absorbStop = () => {
    if (signal?.aborted === true) stoppedByHand = true
    if (stoppedByHand && !stopNoted) {
      stopNoted = true
      failures.push(STOPPED_FAILURE)
    }
    return refreshVerdict()
  }
  // A send-back of a delivery-protocol Slice is a formal dispatch the frozen V2 ledger admits and
  // charges; the old per-Slice counter must not turn it into a budget stop before the ledger is asked.
  const budgetStopNow = () => !passed && !stopped && prepared.stops.length === 0
    && !v2DispatchAccounted(slice) && !canDispatch(slice, context.config)
  /** Recompute the two verdicts from the failures collected so far. */
  const refreshVerdict = () => {
    stopped = stoppedByHand || allVerifications.some((record) => record?.cancelled === true)
    // A stop is not a pass: the check cannot judge work that belongs to somebody else's changelist, so
    // the Slice must not move on to the review while the user has not decided that ownership.
    passed = failures.length === 0 && !lockSuspected && prepared.stops.length === 0 && !stopped
    // A stop hands the decision to the user and counts no dispatch, so the budget has nothing to
    // decide there: only a plain failure that would really go back to the Tasker may become a budget
    // stop. Otherwise the Slice would be written back as implementing/fixing while a reason from an
    // earlier stop stays behind and a later scope-add restores the wrong status from it.
    // The per-part send-back cap is a hard limit, not a budget question: when it is reached the third
    // failure must not turn into a budget stop with a pending dispatch, because `resolve` would then be
    // able to pay for a send-back the cap already refused.
    noSendBackBudget = budgetStopNow() && !retryLimitReached
    return { passed, stopped }
  }
  absorbStop()
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const sliceDir = sliceDirOf(moduleDir, sliceId)
  // The record of this run lives under a name only this run knows, and the module points at exactly
  // this file. Nothing is moved onto a shared name afterwards, so a crash can only leave an orphan
  // file that no `checks[n]` entry names, never a module entry whose evidence belongs to another run.
  const checkFile = join(sliceDir, `check-${n}.${runId}.json`)
  const latest = await readModule(moduleDir)
  const latestSlice = findSlice(latest, sliceId)
  if (prepared.deliveryGuardEnabled === true && ran !== true
    && Number.isInteger(prepared.observedRevision) && latest.revision !== prepared.observedRevision) {
    const reason = `${sliceId} 在准备检查后的宿主观察之后、写回之前模块又变了`
      + `（版本 ${prepared.observedRevision} → ${latest.revision}）：这次没有写回检查结果，也没有冻结候选；`
      + '重新核对记录后再 check'
    return { ok: false, needsUser: true, reason, handoff: null, text: reason }
  }
  // Another action may have changed this Slice while the commands ran (even inside the commands
  // themselves); the check then describes state that no longer exists and must not be written back.
  const sameShape = latestSlice.currentPart === slice.currentPart
    && recoveryIdentityOf(latestSlice) === recoveryIdentityOf(slice)
    && (Array.isArray(latestSlice.checks) ? latestSlice.checks.length : 0) === checksLength
    && latestSlice.snapshots?.base === slice.snapshots?.base
    && JSON.stringify(latestSlice.scope ?? []) === JSON.stringify(slice.scope ?? [])
  // `runId` is this run's own mark: two sessions resuming the same interrupted check use the same
  // check number, so the number alone cannot tell whose report came back.
  const pending = isPlainObject(latestSlice.pendingCheck) ? latestSlice.pendingCheck : null
  const stillOurs = latestSlice.status === 'checking' && pending !== null && pending.n === n
    && pending.runId === runId
  /**
   * Give up this run because the product repository no longer keeps the module directories out.
   *
   * Nothing is recorded and nothing is sent back: no check entry, no pointer to this run's tree and no
   * dispatch. The Slice goes back to where it came from so the person can fix the repository and simply
   * run check again.
   *
   * Whether this call may replace the document at all is decided **before** the store is asked to write:
   * replacing a document this call no longer owns would still give the module a new revision, and that
   * alone makes the session that does own the check lose its own write-back. So a run that lost the check
   * to another session, and a run with nothing of its own to release, write nothing at all; the write
   * itself then re-checks the same thing under the write lock, so a takeover in between leaves the other
   * session's document exactly as it is rather than only leaving its fields alone.
   * @param problem - what the product repository said
   * @returns the refusal this check returns
   */
  const refuseForIsolation = async (problem, hint = null) => {
    // A run that started commands may release only the occupation it registered itself; a run that never
    // started one may release only the interrupted record it really started from - and nothing at all when
    // there is none, because an unchanged document is still written back as a new revision.
    const startedFrom = isPlainObject(slice.pendingCheck) ? slice.pendingCheck.runId ?? null : null
    const latestRun = pending === null ? null : pending.runId ?? null
    const mayRelease = ran === true ? stillOurs : latestRun !== null && latestRun === startedFrom
    let releaseFailure = null
    if (mayRelease) {
      try {
        const released = await updateModule(moduleDir, latest.revision, (draft) => {
          // The same compare-and-swap the publish below uses: a session that took this check over in
          // between must not have its occupation cleared, and must not get its document replaced.
          const target = findSlice(draft, sliceId)
          assertCheckOwnership(target, { ran, runId, n, slice, checksLength })
          target.status = fromStatus
          target.pendingCheck = null
          return null
        })
        notifyMetrics(context, (metrics) => {
          metrics.onModuleCommitted?.({ moduleDir, preModule: latest, postModule: released.module, at })
        })
      } catch (error) {
        // A takeover or a conflicting revision says the other session's document stays exactly as it is.
        // Any other failure says this call could not clear its own occupation, which the person has to
        // know: assuming another session took over would hide a check that is still marked as running.
        if (!(error instanceof ModuleCheckRace || isModuleRevisionConflict(error))) {
          releaseFailure = reasonOf(error)
        }
      }
    }
    const reason = `${sliceId} 这次检查的结果没有发布：${problem}。`
      + (releaseFailure === null
        ? (typeof hint === 'string' && hint !== ''
          ? hint
          : '请先修好（恢复模块目录的忽略规则、取消只针对这些模块路径的暂存并保留磁盘文件，'
            + '或把它们从产品跟踪里移出去），修好后直接重新 check；这次不算一次检查。')
        : `这次检查占用的状态没能清掉（${releaseFailure}），module.json 里可能还留着这一次检查的记录；`
          + '先用 status 看一眼它现在指向哪一次检查，再决定下一步。')
    return { ok: false, needsUser: true, reason, handoff: null, text: reason }
  }
  // The product repository is read again here instead of reusing the list this check started with: a build
  // or a test command runs for minutes, and a module directory that lost its ignore rule, got staged, or
  // reached the current commit in the meantime must not end up in a record a review can point at. A
  // changed set of module directories is the same kind of failure: content is then neither covered nor
  // uncovered by the list the snapshot was built with. A read that fails at all ends in the same refusal,
  // with its real reason, instead of escaping as a bare error and leaving the Slice in `checking`.
  let freshRule = null
  let isolation = null
  try {
    freshRule = await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
    isolation = moduleIdentityOf(freshRule) !== moduleIdentityOf(productRule)
      ? { problem: '这次检查期间，仓库里的模块目录发生了变化（新出现、消失或换了位置）' }
      : await productIsolationOf({ workspace, excludes: freshRule.excludes, context, slice })
  } catch (error) {
    // A work tree that stopped being a repository is reported as the repository top level being
    // unreadable, so the sentence names the real cause instead of the question that noticed it first.
    return refuseForIsolation(await productReadProblem(workspace, reasonOf(error)))
  }
  if (isolation.problem !== null) return refuseForIsolation(isolation.problem)
  // The work tree may have changed while the commands ran: the evidence then describes code that is
  // already gone, so it cannot support this check. Rebuilding the tree asks the product repository the
  // same questions again, so a repository that changed under this run is reported the same way instead
  // of escaping as a raw error with the Slice left in `checking`.
  let stale = false
  if (ran && allVerifications.length > 0) {
    let tree
    try {
      const options = snapshotOptions(workspace, paths, { excludes: freshRule.excludes })
      tree = await currentTree({
        gitDir, workTree: root, sliceId, paths: options.paths, ignoreRules: options.ignoreRules,
        excludes: options.excludes, base: prepared.base,
        vcs: workspace.vcs, message: `${sliceId} 当前工作区快照（编译之后复核用）`,
        onEmptyNote: (note) => { prepared.hints.push(note) }
      })
    } catch (error) {
      return refuseForIsolation(await productReadProblem(workspace, reasonOf(error)))
    }
    const checkedTree = await treeOf(gitDir, snapshot.commit)
    if (tree !== checkedTree) {
      stale = true
      for (const record of allVerifications) record.stale = true
      failures.push('编译期间工作区又变了，这次编译测试结果作废')
    }
  }
  const lockHints = [...new Set(allVerifications
    .filter((record) => record?.kind === 'build' && record?.passed !== true)
    .flatMap((record) => (Array.isArray(record?.lockHints) ? record.lockHints : [])))]
  lockSuspected = lockHints.length > 0
  absorbStop()
  if (ran) {
    if (!stillOurs) {
      const reason = `${sliceId} 这次检查期间被别的动作改过（可能是另一次检查），这次结果作废。`
      return { ok: false, needsUser: true, reason, text: reason }
    }
    if (!sameShape) {
      // A foreground run keeps the original behaviour: nothing is written, the Lead is told to check
      // again. A background run cannot just drop its work: the commands already ran and nobody would
      // free the Slice, so the evidence is marked stale and the failed check is written back.
      if (background !== true) {
        fail(`${sliceId} 的模块在检查期间被别的动作改过，这次检查结果已作废，请重新 check`)
      }
      stale = true
      for (const record of allVerifications) record.stale = true
      failures.push('检查期间模块被别的动作改过，这次编译测试的证据作废')
    }
  } else {
    // Nothing ran, so the state cannot have been taken over by a check of its own: it must simply be
    // the same one this check started from.
    assertSliceUnchanged(latestSlice, slice, checksLength)
  }
  // The verdict of the record is taken again right before anything is written: the commands are done
  // and the write-back has not started, so this is the last moment a stop still changes the outcome.
  absorbStop()
  /** Re-read the delivery original the check started from; never reuse bytes from entry only. */
  const checkOriginalUnchanged = async () => {
    if (prepared.manualImplementation === true || typeof resultPath !== 'string' || resultPath === '') return ''
    let bytes
    try {
      bytes = await readFile(resultPath)
    } catch (error) {
      return `这次的交付原件读不到（${error?.code ?? '未知错误'}）：${resultPath}`
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== resultSha256) {
      return `这次的交付原件在检查发布前变了（记录 ${String(resultSha256 ?? '').slice(0, 12)}，`
        + `现在 ${digest.slice(0, 12)}）`
    }
    return ''
  }
  /** Compare the real work tree with the frozen snapshot; used after the last host observation too. */
  const currentSnapshotTreeProblemOf = async () => {
    if (freshRule === null || typeof freshRule?.excludes === 'undefined') {
      return { readProblem: null, treeMoved: false }
    }
    let tree
    try {
      const options = snapshotOptions(workspace, paths, { excludes: freshRule.excludes })
      tree = await currentTree({
        gitDir, workTree: root, sliceId, paths: options.paths, ignoreRules: options.ignoreRules,
        excludes: options.excludes, base: prepared.base, vcs: workspace.vcs,
        message: `${sliceId} 当前工作区快照（检查发布前复核用）`,
        onEmptyNote: (note) => { prepared.hints.push(note) }
      })
    } catch (error) {
      return { readProblem: await productReadProblem(workspace, reasonOf(error)), treeMoved: false }
    }
    const checkedTree = await treeOf(gitDir, snapshot.commit)
    return { readProblem: null, treeMoved: tree !== checkedTree }
  }
  /** Re-read branch originals and integration facts after the guard's last asynchronous observations. */
  const lateIntegrationProblemsOf = async (sliceForCheck, writerStop) => {
    const attemptId = prepared.deliveryAttemptId ?? ''
    if (attemptId === '') return []
    const generation = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
    const { facts } = await deliveryBranchFactsOf(sliceForCheck, { attemptId, generation })
    return deliveryIntegrationProblemsOf({
      slice: sliceForCheck, attemptId, generation, branchFacts: facts,
      declaredFiles: Array.isArray(results.filesTouched) ? results.filesTouched : [], writerStop
    }).problems
  }
  let finalGuard = null
  // A candidate may only be frozen after the same preconditions are confirmed once more on the records
  // the write will land on. The check's own occupation is exempt from the target-Slice blocker only when
  // `stillOurs` proves this exact run holds it; a stopped run stays stopped and never becomes a pass.
  if (prepared.deliveryGuardEnabled === true && !stoppedByHand) {
    const changes = deliveryCheckStateChangesOf(prepared.deliveryState, deliveryCheckStateOf(latest, latestSlice))
    const exemption = stillOurs === true ? { runId, number: n } : null
    const guard = await deliveryCandidateGuardOf({
      moduleDir, module: latest, slice: latestSlice, attemptId: prepared.deliveryAttemptId ?? '',
      declaredFiles: Array.isArray(results.filesTouched) ? results.filesTouched : [],
      hostEvidence: context?.deliveryWriteEvidence, exemption,
      snapshotId: snapshot.commit, integrationEvidence: context?.deliveryIntegrationEvidence,
      now: currentTime(context), context, hold
    })
    finalGuard = guard
    absorbStop()
    const problems = [
      ...(changes.length > 0 ? [`这一片的${changes.join('、')}在检查期间变了`] : []),
      ...guard.problems
    ]
    if (problems.length > 0 && !stoppedByHand) {
      failures.push(`检查发布前守卫未通过：${problems.join('；')}`)
      prepared.stops.push({
        detail: '检查发布前写者/集成/现场守卫未通过，这次不冻结候选（具体原因见同次检查的 failures）'
      })
      for (const record of allVerifications) record.stale = true
      absorbStop()
    }
  }
  // The guard itself awaited the host. Re-read the delivery original, the branch originals and the real
  // work tree after that last observation: anything changed in the window must not be published as a
  // pass, and anything already failed stays failed with its real reasons.
  if (prepared.deliveryGuardEnabled === true && !stoppedByHand && finalGuard !== null
    && finalGuard.problems.length === 0) {
    const lateProblems = []
    const originalProblem = await checkOriginalUnchanged()
    if (originalProblem !== '') lateProblems.push(originalProblem)
    const branchProblems = await lateIntegrationProblemsOf(latestSlice, finalGuard.stop)
    for (const item of branchProblems) {
      if (!finalGuard.problems.includes(item)) lateProblems.push(item)
    }
    const treeCheck = await currentSnapshotTreeProblemOf()
    if (treeCheck.readProblem !== null) return refuseForIsolation(treeCheck.readProblem)
    if (treeCheck.treeMoved && !stale) {
      lateProblems.push('实际工作区和这次冻结的快照对不上（发布前复核）')
    }
    absorbStop()
    if (lateProblems.length > 0 && !stoppedByHand) {
      failures.push(`检查发布前复核失败：${lateProblems.join('；')}`)
      prepared.stops.push({
        detail: '检查发布前现场、原件或支线证据又变了，这次不冻结候选（具体原因见同次检查的 failures）'
      })
      stale = true
      for (const record of allVerifications) record.stale = true
      absorbStop()
    }
  }
  // Machine acceptance: when the review froze structured assertions for this fix round, a trustworthy
  // observation that still does not match is a real failure of this check and goes back with the work. A
  // case without trustworthy evidence stays pending - it is never a pass, and the review still has to look
  // at it. The frozen record is written by the review flow; without it this check judges commands only.
  const eligibleCaseIds = eligibleMachineCasesOf({
    slice,
    module,
    frozen: isPlainObject(slice.frozenCases) ? slice.frozenCases : null,
    wasFixing,
    fixingRound,
    requirementsFingerprint
  })
  let observations
  if (eligibleCaseIds !== null) {
    const frozenCases = slice.frozenCases
    const allCaseIds = [...new Set((Array.isArray(frozenCases.cases) ? frozenCases.cases : [])
      .map((item) => String(item?.id ?? '')).filter((id) => id !== ''))]
    const checkView = { n, part: usageKey(slice), commit: snapshot.commit, patchSha256, passed: false }
    if (eligibleCaseIds.length > 0) {
      const firstAssessment = assessCases({
        frozen: frozenCases, check: checkView, verifications: allVerifications, eligible: eligibleCaseIds
      })
      const eligibleFailed = firstAssessment.failed.filter((id) => eligibleCaseIds.includes(id))
      if (eligibleFailed.length > 0) {
        failures.push(`机器验收的合格断言仍然不通过：${eligibleFailed.join('、')}`)
        absorbStop()
      }
      checkView.passed = passed
      const finalAssessment = assessCases({
        frozen: frozenCases, check: checkView, verifications: allVerifications, eligible: eligibleCaseIds
      })
      const failedIds = finalAssessment.failed.filter((id) => eligibleCaseIds.includes(id))
      const passedIds = finalAssessment.passed.filter((id) => eligibleCaseIds.includes(id))
      observations = {
        passed: passedIds,
        failed: failedIds,
        pending: allCaseIds.filter((id) => !passedIds.includes(id) && !failedIds.includes(id))
      }
    } else {
      // No item qualifies for machine closure: everything stays for a targeted review instead of failing
      // the check on an observation that was never allowed to close it.
      observations = { passed: [], failed: [], pending: allCaseIds }
    }
  }
  const budgetDetail = `${sliceId} 这一段的派发次数用完了（${budgetText(slice, context.config)}），检查又不通过；停下等用户决定。`
  // A delivered Slice that got a downstream Slice started while the commands ran must not be
  // written back: the rework would land in the downstream baseline without anyone noticing.
  if (entryStatus === 'delivered') {
    const startedWhileChecking = startedDownstreamSlices(latest, sliceId)
    if (startedWhileChecking.length > 0) {
      const reason = downstreamBlockMessage(startedWhileChecking.map((item) => item.id), sliceId)
      const restored = await updateModule(moduleDir, latest.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        // Nothing is written back, so the Slice keeps the status the report belongs to.
        target.status = entryStatus === 'checking' ? 'implementing' : entryStatus
        target.pendingCheck = null
        return null
      })
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: latest, postModule: restored.module, at })
      })
      return { ok: false, needsUser: true, reason, text: reason }
    }
  }
  /**
   * Two candidates of the same decision. `checkFile` and `stoppedCheckFile` are two run-private records
   * that both get written and read back inside the lock before anything is published; the final choice
   * below only picks which of them the module will point at. Each candidate carries its own run mark so
   * that the record name, the module entry and the file always name the same run.
   */
  // The delivery protocol freezes its candidate here: the snapshot this run published becomes the
  // candidate only when the check really passed, and it is bound to the policy, the command
  // configuration and the environment it was checked in. A claimed file with no real difference is a
  // failure of this check, because a candidate is only ever built from the actual change.
  const pilotDelivery = isTeamDelivery(slice) ? slice.deliveryV2 : null
  let pilotCandidate = null
  let candidateVerificationDigest = ''
  let candidateEnvironmentDigest = ''
  let workspaceEvidence = null
  if (pilotDelivery !== null) {
    const inputWorkspace = workspaceOf(module, slice)
    // The digest describes the whole command configuration of the workspace, not the subset this change
    // made due: the candidate has to stay provably the same when a later gate compares the settings.
    const verification = await verificationInputDigestOf(inputWorkspace)
    if (verification.reliable !== true) {
      failures.push('这一片的验证输入读不出来（命令声明的输入文件没法核对），这次不能冻结候选')
      absorbStop()
    }
    // The commands read the verification inputs while they ran. Comparing the digest of that moment with
    // the one taken just before the run proves the results belong to the inputs a later gate will read; a
    // command that rewrote a file another command declared as its input makes the earlier result belong
    // to bytes nobody tests any more.
    const inputsBefore = prepared.verificationInputsBefore ?? null
    if (ran === true && inputsBefore !== null) {
      if (inputsBefore.reliable !== true) {
        failures.push('开跑前读不出命令声明的验证输入：说不清这些结果是在哪一份输入上得到的，这次不能冻结候选')
        for (const record of allVerifications) record.stale = true
        absorbStop()
      } else if (verification.reliable === true && verification.digest !== inputsBefore.digest) {
        failures.push('命令运行期间，命令声明的验证输入文件变了：先前跑出的结果不对应当前的输入，这次不能冻结候选；'
          + '把输入固定下来后重新 check')
        for (const record of allVerifications) record.stale = true
        absorbStop()
      }
    }
    // Even with no command to run, the declared verification inputs must still be the ones read when the
    // check prepared: an input changed during the async host observations cannot be frozen as that input.
    if (ran !== true && inputsBefore !== null) {
      if (inputsBefore.reliable !== true) {
        failures.push('检查开始前读不出命令声明的验证输入：说不清候选是在哪一份输入上冻结的，这次不能冻结候选')
        absorbStop()
      } else if (verification.reliable === true && verification.digest !== inputsBefore.digest) {
        failures.push('检查准备后、冻结候选前，命令声明的验证输入文件变了：候选不能按旧输入冻结；'
          + '把输入固定下来后重新 check')
        absorbStop()
      }
    }
    // Equal digests at the two edges of the run only say the run started and ended on the same bytes. A
    // prepare step may switch a declared input to B and a cleanup step switch it back: the command that
    // really produced the passing evidence then read B, and its result must not be frozen as a pass for A.
    // Every required command is therefore compared through the input it was run against.
    // Policy checks use the trimmed command ID, while a real run record may have been written from
    // the trimmed label and a skipped record keeps the configured name. Match by the trimmed key and
    // use the frozen raw name only to locate the real workspace entry for the input digest: neither a
    // different spelling nor surrounding whitespace may let a required command skip this proof.
    const requiredByName = new Map(deliveryRequiredCommandRecordsOf(slice)
      .map((item) => [`${String(item.kind ?? '').trim()}\u0000${String(item.name ?? '').trim()}`, item]))
    for (const record of allVerifications) {
      if (!isPlainObject(record) || record.skipped === true) continue
      const key = `${String(record.kind ?? '').trim()}\u0000${String(record.name ?? '').trim()}`
      const required = requiredByName.get(key)
      if (required === undefined) continue
      const inputNow = await commandInputDigestOf(inputWorkspace, { kind: record.kind, name: required.name })
      if (inputNow === null) continue
      const proven = record.inputDigestReliable === true && inputNow.reliable === true
        && String(record.inputDigest ?? '') === inputNow.digest
      if (proven) continue
      failures.push(`必需命令「${String(record.name ?? '')}」的结果不是在当前这份输入上跑出来的：`
        + '它运行时读的输入和这次要冻结的输入对不上，不能把它的通过算到这份输入上；'
        + '把输入固定住（不要让准备或清理命令改动它）后重新 check')
      record.stale = true
      absorbStop()
    }
    if (prepared.manualImplementation === true) {
      // A manual implementation has no Tasker delivery that claims which files it wrote. A directory in
      // scope is permission to change files there, not a claim on every change found in it, so nothing
      // proves that the difference really belongs to this Slice - and a revert reverses the whole
      // candidate. Publishing one anyway would let an unrelated local edit disappear with the work.
      const changed = await changedFiles(gitDir, prepared.base, snapshot.commit)
      const real = [...new Set(changed.map((item) => String(item?.path ?? '')))]
      if (real.length > 0) {
        failures.push(`这一片是实现阶段被跳过、人工实现的：没有交付文件说明 ${real.join('、')} 里哪些改动属于这一片，`
          + '目录里的其他改动可能一起被退回；这次不冻结可回退的候选。'
          + '要按交付协议交付，请派 Tasker 交一份写明 filesTouched 的交付文件后再 check')
        absorbStop()
      }
    } else {
      const declared = Array.isArray(results.filesTouched) ? results.filesTouched : []
      const changed = await changedFiles(gitDir, prepared.base, snapshot.commit)
      const real = new Set(changed.map((item) => String(item?.path ?? '')))
      const declaredSet = new Set(declared.map((path) => toSlash(String(path))))
      const phantom = [...declaredSet].filter((path) => !real.has(path))
      if (phantom.length > 0) {
        failures.push(`交付文件里报的 ${phantom.join('、')} 在这次改动里没有真实差异：候选只从实际改动生成`)
        absorbStop()
      }
      // The other direction matters just as much: a directory in scope is permission to change files there,
      // not a claim that every change found there belongs to this delivery. A file the user edited after
      // the start would otherwise be frozen into the candidate and later reversed with the work.
      const unclaimed = [...real].filter((path) => !declaredSet.has(path))
      if (unclaimed.length > 0) {
        failures.push(`这次改动里的 ${unclaimed.join('、')} 没有出现在交付文件的 filesTouched 里：`
          + '候选只收下能核对归属的改动，先把这些文件列进交付文件（或确认它们是这次工作的一部分）再重新 check')
        absorbStop()
      }
    }
    if (refreshVerdict().passed) {
      pilotCandidate = createCandidate({
        snapshotId: snapshot.commit,
        policyId: policyUpdate?.policy?.policyId ?? pilotDelivery.policy.policyId,
        verificationDigest: verification.digest,
        environmentDigest: deliveryEnvironmentDigestOf(root)
      })
      candidateVerificationDigest = verification.digest
      candidateEnvironmentDigest = pilotCandidate.environmentDigest
      // The per-area evidence is frozen in the same state write as the candidate it belongs to. A module
      // with a P4 area (mixed or P4-only) cannot pass a check without a same-version record for every
      // area, and a live qualification that no longer holds here stops the candidate instead of being
      // left out of the record. Pure-Git modules never enter this branch.
      if (isTeamDelivery(slice) && workspaceAreasOf(module).kind !== 'git-only') {
        try {
          const evidence = await workspaceEvidenceOf({
            module, slice, context, moduleDir, at,
            check: { n, files: results.filesTouched, commit: snapshot.commit, candidate: pilotCandidate }
          })
          if (evidence.ok !== true || evidence.problems.length > 0) {
            failures.push(`含 P4 的项目要逐区冻结证据，但这次核验没通过：`
              + `${evidence.problems.length > 0 ? evidence.problems.join('；') : '逐区资格不足'}；候选不冻结，修好后重新 check`)
            absorbStop()
            pilotCandidate = null
            candidateVerificationDigest = ''
            candidateEnvironmentDigest = ''
          } else {
            workspaceEvidence = evidence
          }
        } catch (error) {
          failures.push(`含 P4 的项目要逐区冻结证据，但逐区核验失败：${reasonOf(error).replace(PREFIX, '')}；`
            + '候选不冻结，修好后重新 check')
          absorbStop()
          pilotCandidate = null
          candidateVerificationDigest = ''
          candidateEnvironmentDigest = ''
        }
      }
    }
  } else if (nativeExecutorActive(context) && prepared.manualImplementation !== true) {
    // The designated executor Lead's native-team path is where several file-scoped workers deliver
    // through one aggregate Tasker, so its filesTouched is a claim about what really changed since the
    // baseline, not a list to trust. Both directions are judged from the real diff of this check's
    // snapshot: a declared file with no difference is a phantom claim, and a real change nobody
    // declared cannot be attributed to the delivery. Paths the user confirmed as their own (userOwned +
    // userQuote, root only) stay outside the delivery claim in both directions. A manual implementation
    // has no Tasker delivery and keeps its own semantics (nothing is claimed here). Ordinary root-only
    // multi-part and fix rounds keep their existing semantics: their later deliveries may list only the
    // files changed in that round, without being falsely refused for the earlier parts' files.
    const ownedPaths = new Set(
      (Array.isArray(prepared.userOwnedEntry?.paths) ? prepared.userOwnedEntry.paths : [])
        .map((item) => toSlash(String(item)))
    )
    const declaredSet = new Set(
      (Array.isArray(results.filesTouched) ? results.filesTouched : [])
        .map((item) => toSlash(String(item)))
        .filter((item) => item !== '' && !ownedPaths.has(item))
    )
    const changed = await changedFiles(gitDir, prepared.base, snapshot.commit)
    const realSet = new Set(
      changed.map((item) => toSlash(String(item?.path ?? '')))
        .filter((item) => item !== '' && !ownedPaths.has(item))
    )
    const phantom = [...declaredSet].filter((item) => !realSet.has(item))
    if (phantom.length > 0) {
      failures.push(`交付文件里报的 ${phantom.join('、')} 在这次改动里没有真实差异：交付只从实际改动生成，`
        + '不能把基线之前就有的用户改动或没改的文件写进 filesTouched；改交付清单或重新交回后再 check')
      absorbStop()
    }
    const unclaimed = [...realSet].filter((item) => !declaredSet.has(item))
    if (unclaimed.length > 0) {
      failures.push(`这次改动里的 ${unclaimed.join('、')} 没有出现在交付文件的 filesTouched 里：`
        + '任务交付只收下能核对归属的改动；如果是用户自己的改动，须回技术根用 userOwned（带用户原话 userQuote）确认，'
        + '或由技术根用 scope-add 补进范围（执行 Lead 不能代带 userOwned）；先把归属核对清楚再重新 check')
      absorbStop()
    }
  }
  const stoppedRunId = randomUUID()
  const stoppedCheckFile = join(sliceDir, `check-${n}.${stoppedRunId}.json`)
  const stoppedFailures = failures.includes(STOPPED_FAILURE) ? [...failures] : [...failures, STOPPED_FAILURE]
  // A failure that raised the frozen policy risk cannot send the old book back: before the state write
  // judge the new risk tier and, when the records/seam carry enough, render a fresh book on a fresh path.
  // Guidance that is still incomplete stops for the user; the old book is never used under the new policy.
  refreshVerdict()
  let riskReissue = null
  if (impactRisk !== '' && failures.length > 0 && !stopped
    && prepared.manualImplementation !== true
    && policyUpdate?.policy !== undefined) {
    riskReissue = await riskReissueBookOf({
      moduleDir,
      module,
      slice,
      sliceId,
      context,
      wasFixing,
      fixingRound,
      deliveryPart,
      scope,
      n,
      identity: runId,
      policyId: String(policyUpdate.policy.policyId ?? ''),
      policyRisk: String(policyUpdate.policy.risk ?? '')
    })
  }
  const reissueFieldsOf = () => riskReissue === null ? {} : {
    reissued: riskReissue.book !== null,
    ...(riskReissue.book === null
      ? { problems: [...riskReissue.problems] }
      : { taskBookPath: riskReissue.book.path, taskBookSha12: riskReissue.book.sha12 })
  }
  const reissueNotesOf = () => {
    if (riskReissue === null) return []
    if (riskReissue.book !== null) {
      return [`政策风险上调后已按新档位重发任务书：\`${riskReissue.book.path}\`（指纹 ${riskReissue.book.sha12}）；`
        + '旧任务书不能再登记，处理完本次停项后按新任务书重派。']
    }
    return ['政策风险上调后，新档位的最低指导还不齐：先补这些要求，旧任务书不能再登记。',
      ...riskReissue.problems.map((problem) => `- ${problem}`)]
  }
  const passedCandidate = {
    passed, stopped, noSendBackBudget, runId, checkFile, failures: [...failures],
    ...(observations === undefined ? {} : { observations })
  }
  const stoppedCandidate = {
    passed: false, stopped: true, noSendBackBudget: false, runId: stoppedRunId, checkFile: stoppedCheckFile,
    failures: stoppedFailures,
    ...(observations === undefined ? {} : { observations })
  }
  /**
   * The last evidence check before a passing candidate is published: the locked module state, the
   * delivery original, the branch originals, the real work tree and the verification inputs all have to
   * be the ones this candidate was built from. Failing it refuses publication instead of letting an old
   * candidate or a revoked authorization ride on an earlier observation.
   */
  const assertPublishable = async (originalModule) => {
    if (prepared.deliveryGuardEnabled !== true || passedCandidate.passed !== true) return
    const problems = []
    const originalSlice = findSlice(originalModule, sliceId)
    const changes = deliveryCheckStateChangesOf(
      prepared.deliveryState, deliveryCheckStateOf(originalModule, originalSlice)
    )
    if (changes.length > 0) problems.push(`交付状态在发布前变了（${changes.join('、')}）`)
    const originalProblem = await checkOriginalUnchanged()
    if (originalProblem !== '') problems.push(originalProblem)
    const branchProblems = await lateIntegrationProblemsOf(originalSlice, finalGuard?.stop ?? null)
    for (const item of branchProblems) {
      if (!(finalGuard?.problems ?? []).includes(item)) problems.push(item)
    }
    const treeCheck = await currentSnapshotTreeProblemOf()
    if (treeCheck.readProblem !== null) problems.push(treeCheck.readProblem)
    else if (treeCheck.treeMoved) problems.push('实际工作区和这次冻结的快照对不上')
    if (pilotCandidate !== null) {
      const inputWorkspace = workspaceOf(originalModule, originalSlice)
      const verification = await verificationInputDigestOf(inputWorkspace)
      if (verification.reliable !== true || verification.digest !== candidateVerificationDigest) {
        problems.push('命令声明的验证输入在发布前变了，候选不能按之前的结果冻结')
      }
      if (deliveryEnvironmentDigestOf(root) !== candidateEnvironmentDigest) {
        problems.push('运行环境在发布前变了，候选不能按之前的环境冻结')
      }
    }
    if (problems.length > 0) {
      const blocked = new Error(`检查发布前复核没通过：${problems.join('；')}`)
      blocked.code = PUBLICATION_GUARD_CODE
      throw blocked
    }
  }
  const recordOf = (variant) => ({
    n,
    runId: variant.runId,
    at,
    resultPath,
    resultSha256,
    resultValueSha256: deliveryValueDigest,
    part: deliveryPart,
    snapshot: snapshot.commit,
    patchPath,
    patchSha256,
    outsideScope,
    ignored: snapshot.ignored,
    leaks,
    applyCheck,
    whitespace,
    include,
    p4,
    hints: prepared.hints,
    verifications: allVerifications,
    passed: variant.passed,
    stopped: variant.stopped,
    lockSuspected,
    fromStatus,
    ...(prepared.skippedStages?.length > 0 ? { skippedStages: [...prepared.skippedStages] } : {}),
    ...(prepared.manualImplementation === true ? { manualImplementation: true } : {}),
    ...(variant.observations === undefined ? {} : { observations: variant.observations }),
    failures: [...variant.failures]
  })
  // A review record is void in two cases. It never took a result back, so there is no conclusion to
  // keep, whatever status the Slice is in; or the Slice came back from the review step, so the
  // conclusion it does have is about code that no longer exists. The record stays in the module
  // document instead of being deleted: its round number may never be handed out again, and its
  // conclusion must not be taken as the current one. The problems of a void round close too.
  const previousCommit = checks.length > 0 ? checks[checks.length - 1].commit : null
  const invalidatedRounds = []
  for (const review of Array.isArray(slice.reviews) ? slice.reviews : []) {
    if (!isLiveReview(review)) continue
    const waitingForResult = review?.ingestedAt == null
    const reviewOfOldCode = reviewInvalidated
      && (previousCommit === null || review?.commit === previousCommit)
    if (waitingForResult || reviewOfOldCode) invalidatedRounds.push({ part: review?.part, round: review?.round })
  }
  const roundWasInvalidated = (part, round) => invalidatedRounds
    .some((item) => item.part === part && item.round === round)
  let updated
  let staged = false
  let publishedIndex = 0
  let draftPassed = null
  let draftStopped = null
  /**
   * Build one document from the Slice as it is now, for one of the two verdicts. The mutator is called
   * with the document the store read under the lock; this runs it twice so that both the "the run
   * passed" and the "the run was stopped" documents exist before anything is decided, and the choice
   * later only switches a pointer between two already-prepared outcomes.
   * @param draft - the document the store handed over
   * @param variant - `{ passed, stopped, noSendBackBudget, runId, checkFile }`
   */
  const applyVerdict = (draft, variant) => {
    const target = findSlice(draft, sliceId)
    // A verified re-signed attempt is the current executor from this check on. The check ran against
    // the name resolved from the received attempt, so publish the same binding with its verdict instead
    // of leaving the previous executor behind for a later send-back or review.
    if (isPlainObject(reissuedExecutor)) target.activeExecutor = { ...reissuedExecutor }
    // The Tasker handed its work in: whether this check passes or sends it back, the task book of this
    // dispatch has been answered, so it must not be reported as a silent child any more. Only the watch of
    // the part this delivery belongs to is settled: the bytes of an earlier part name that earlier part,
    // so replaying its file cannot drop the watch of the part that is running now.
    clearDispatchWatch(target, { role: 'tasker', part: deliveryPart })
    if (invalidatedRounds.length > 0) {
      target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((review) => (
        isLiveReview(review) && roundWasInvalidated(review?.part, review?.round)
          ? { ...review, invalidated: true, invalidatedAt: at, invalidatedReason: INVALIDATED_REASON }
          : review
      ))
      // A mixed round may already have closed items by machine in the voided round; that closure belongs
      // to the round and has to be taken back before the original map closes the remaining records.
      const issueBase = newFlowCheck
        ? rollbackVoidedRounds(Array.isArray(target.issues) ? target.issues : [], invalidatedRounds)
        : (Array.isArray(target.issues) ? target.issues : [])
      target.issues = issueBase.map((issue) => (
        issue?.status !== 'closed' && roundWasInvalidated(issue?.part, issue?.round)
          ? { ...issue, status: 'closed', outcome: 'invalidated' }
          : issue
      ))
      // A void round never delivers any more, so the Reviewer watch it left is dropped with it: leaving
      // it behind would keep a reminder for a round nobody is waiting for, and the receipt-side
      // cancellation only ever drops the timer of the watch that was really cleared.
      for (const item of invalidatedRounds) {
        clearDispatchWatch(target, { role: 'reviewer', part: item.part, round: item.round })
      }
      // The open verification block of a voided round describes the old evidence; it goes with the round
      // so no later step can read its pending choices or evidence version as current. The round record,
      // its issues (closed as invalidated above), the decisions ledger and the usage counters stay.
      if (isPlainObject(target.verify) && roundWasInvalidated(target.verify.part, target.verify.round)) {
        delete target.verify
      }
    }
    target.pendingCheck = null
    target.checks = [...(Array.isArray(target.checks) ? target.checks : []), {
      n,
      runId: variant.runId,
      at,
      commit: snapshot.commit,
      resultPath,
      resultSha256,
      resultValueSha256: deliveryValueDigest,
      part: deliveryPart,
      filesTouched: [...results.filesTouched],
      passed: variant.passed,
      ...(variant.failures?.length > 0 ? { failures: [...variant.failures] } : {}),
      patchSha256,
      checkFile: variant.checkFile,
      fromStatus,
      lockSuspected,
      // The executor this delivery was bound to, recorded here so the per-executor retry limit is judged
      // from published evidence. Old-protocol checks never wrote it and are never limited.
      ...(newFlowCheck && executorName !== '' ? { executor: executorName } : {}),
      ...(newFlowCheck && wasFixing ? { round: fixingRound } : {}),
      ...(variant.observations === undefined ? {} : { observations: variant.observations }),
      // A failed check only counts as another Tasker dispatch when the flow really sent it back: the
      // read side uses this mark to expect one bound trip per dispatch instead of guessing from status.
      ...(variant.passed !== true && variant.stopped !== true && variant.noSendBackBudget !== true
        && lockSuspected !== true && prepared.stops.length === 0 && prepared.manualImplementation !== true
        && !retryLimitReached && riskReissue === null
        ? { sentBack: true }
        : {}),
      // The hard cap is a fact of this failed check, so `status` can read it back and say the Slice waits
      // for the user instead of waiting for a Tasker that was never dispatched.
      ...(variant.passed !== true && variant.stopped !== true && variant.noSendBackBudget !== true
        && lockSuspected !== true && prepared.stops.length === 0 && prepared.manualImplementation !== true
        && retryLimitReached
        ? { retryLimit: true }
        : {}),
      // A stopped or budget-blocked check hands nothing back to the Tasker; a later re-check of the same
      // work must not be read as a new dispatch.
      ...(variant.stopped === true ? { stopped: true } : {}),
      ...(variant.noSendBackBudget === true ? { noSendBackBudget: true } : {}),
      ...(prepared.skippedStages?.length > 0 ? { skippedStages: [...prepared.skippedStages] } : {}),
      ...(prepared.manualImplementation === true ? { manualImplementation: true } : {}),
      // The requirement evidence of this round belongs to this exact design, so the check entry names the
      // design JSON it was judged against instead of copying the evidence a second time.
      ...(requirementsFingerprint === ''
        ? {}
        : {
          designJsonSha256: requirementsFingerprint,
          // Only a check that passed registers the ids it really verified; a failed one has nothing the
          // report may present as checked.
          ...(variant.passed ? { requirementIds: [...requirementIds] } : {})
        })
    }]
    // Old evidence keeps its history but is marked stale: the code it describes is gone.
    target.verifications = [
      ...(Array.isArray(target.verifications)
        ? target.verifications.map((item) => ({ ...item, stale: true }))
        : []),
      ...allVerifications
    ]
    if (userOwnedEntry !== null) {
      target.snapshots = {
        ...(target.snapshots ?? {}),
        baseFingerprints,
        baseStatus: [...baseStatusList]
      }
      target.userOwnedChanges = [
        ...(Array.isArray(target.userOwnedChanges) ? target.userOwnedChanges : []),
        userOwnedEntry
      ]
    }
    if (wasFixing && variant.passed) {
      const byId = new Map(results.replies.map((reply) => [reply.id, reply]))
      target.issues = (Array.isArray(target.issues) ? target.issues : []).map((issue) => {
        const reply = byId.get(issue?.id)
        if (reply === undefined) return issue
        return {
          ...issue,
          status: reply.result === 'fixed' ? 'claimed-fixed' : 'refuted',
          replies: [...(Array.isArray(issue.replies) ? issue.replies : []), { ...reply, at }]
        }
      })
    }
    if (!variant.passed && variant === passedCandidate
      && (policyUpdate?.needsSeam === true || impactRisk !== '')) {
      // An authorized policy change takes effect with this check result even when the run failed:
      // the old policy no longer describes the requirements in force, old evidence remains as history
      // and the old candidate and policy move out of the current slot into history. A stopped run keeps
      // the old policy and candidate untouched.
      const previousRiskBeforeUpdate = String(target.deliveryV2?.policy?.risk ?? '')
      const previousCandidateBeforeUpdate = String(target.deliveryV2?.candidate?.candidateId ?? '')
      target.deliveryV2 = deliveryWithPolicyOf(target.deliveryV2, policyUpdate.policy, {
        at, action: 'check'
      })
      target.deliveryV2 = appendImpactRaiseOnDraft(target.deliveryV2, {
        previousRisk: previousRiskBeforeUpdate,
        previousCandidateId: previousCandidateBeforeUpdate
      })
    }
    if (!variant.passed && variant === passedCandidate && riskReissue !== null) {
      // The old task book was issued for the old policy. Record, in the same write that raises the
      // policy, exactly which fresh book (or which missing guidance) governs the next dispatch of this
      // step, so registration can refuse the old book even when a copy of it still exists on disk.
      target.deliveryV2 = {
        ...(target.deliveryV2 ?? {}),
        taskBookReissue: {
          policyId: String(policyUpdate?.policy?.policyId ?? ''),
          risk: String(policyUpdate?.policy?.risk ?? ''),
          stage: riskReissue.stage,
          part: riskReissue.part,
          round: riskReissue.round,
          taskBookPath: riskReissue.book?.path ?? '',
          taskBookSha12: riskReissue.book?.sha12 ?? '',
          missing: [...(riskReissue.problems ?? [])],
          required: true,
          checkN: n,
          at
        }
      }
      // A risk raise during an active controlled recheck replaces the recovery book/name with this
      // fresh reissue obligation too: the next registration needs the re-signed book and a newly issued
      // trusted name, and the previous recovery name cannot stand in for it while the re-sign is pending.
      const syncedRecheck = syncRecheckRecoveryOf(target, {
        stage: riskReissue.stage,
        part: riskReissue.part,
        bookPath: riskReissue.book?.path ?? '',
        bookSha12: riskReissue.book?.sha12 ?? '',
        executorName: ''
      })
      if (syncedRecheck) delete target.activeExecutor
    }
    if (variant.passed) {
      target.status = 'checked'
      // A passed re-check of the same part supersedes a verification skip that was parked for the old
      // check: the next step is a fresh review round of this part, not a part switch. The old verify
      // list, its unresolved groups, the old review and its issues stay on the record so nothing is
      // erased; only the pending next-part marker is dropped.
      if (isTeamDelivery(target) && isPlainObject(target.pendingNextPart)
        && target.pendingNextPart.stage === 'verify'
        && String(target.pendingNextPart.part ?? '') === String(deliveryPart ?? '')) {
        delete target.pendingNextPart
      }
      // The candidate is published in the same write as the check it was frozen from, so no answer can
      // see one without the other.
      const previousRiskBeforeUpdate = String(target.deliveryV2?.policy?.risk ?? '')
      const previousCandidateBeforeUpdate = String(target.deliveryV2?.candidate?.candidateId ?? '')
      if (policyUpdate?.policy !== undefined) {
        target.deliveryV2 = deliveryWithPolicyOf(target.deliveryV2, policyUpdate.policy, {
          at, action: 'check'
        })
      }
      if (pilotCandidate !== null) {
        target.deliveryV2 = {
          ...(target.deliveryV2 ?? {}),
          candidate: pilotCandidate
        }
      }
      // The per-area evidence is published in the same write as the candidate it was frozen with: no
      // answer can see the candidate without its evidence, and the next report or acceptance re-proves
      // the same digest before it advances.
      if (workspaceEvidence !== null && variant === passedCandidate) {
        target.deliveryV2 = {
          ...(target.deliveryV2 ?? {}),
          workspaces: workspaceEvidence
        }
      }
      target.deliveryV2 = appendImpactRaiseOnDraft(target.deliveryV2, {
        previousRisk: previousRiskBeforeUpdate,
        previousCandidateId: previousCandidateBeforeUpdate,
        toCandidateId: String(pilotCandidate?.candidateId ?? '')
      })
      // Remember which files this Slice opened in the module changelist: a later rollback has to
      // revert exactly these, and one module changelist serves every Slice of the workspace.
      if (p4 !== null) {
        const workspaceName = String(slice.workspace ?? '')
        const record = isPlainObject(draft.cls?.[workspaceName]) ? draft.cls[workspaceName] : null
        if (record !== null) {
          const files = isPlainObject(record.files) ? { ...record.files } : {}
          for (const change of p4.changes) {
            const path = String(change?.path ?? '')
            if (path === '') continue
            const ids = Array.isArray(files[path]) ? [...files[path]] : []
            if (!ids.includes(sliceId)) ids.push(sliceId)
            files[path] = ids
          }
          record.files = files
        }
      }
    } else if (lockSuspected) {
      // The editor may hold the files: ask the user instead of sending work back to the Tasker.
      target.status = fromStatus
    } else if (prepared.stops.length > 0) {
      // A stop hands the decision to the user: the Slice keeps the status it entered the check with,
      // no dispatch is counted, and the files of the foreign changelist are never registered here.
      target.status = fromStatus
    } else if (variant.stopped) {
      // The Lead or the user stopped the run: the Tasker was never sent back, so no dispatch is
      // counted and the board is left as it is.
      target.status = fromStatus
    } else if (retryLimitReached) {
      // The same part already received two real send-backs: the third failure stops instead of
      // dispatching again. This is a hard cap, so it wins over the budget branch as well: nothing is
      // counted, no watch is left waiting and no `pendingDispatch` is recorded that `resolve` could turn
      // into an over-limit send-back. The original status is kept so the user can deal with the work and
      // re-check the same delivery themselves.
      target.status = fromStatus
    } else if (variant.noSendBackBudget) {
      // The status is put back first so the stop records where the check really came from.
      target.status = fromStatus
      stopSlice(draft, sliceId, 'budget', budgetDetail, at)
    } else if (prepared.manualImplementation === true) {
      // No Tasker was dispatched for a manual implementation, so there is no child to send the work back
      // to and no dispatch to count: the Slice returns to where it was and the answer asks the Lead.
      target.status = fromStatus
    } else if (riskReissue !== null) {
      // The old child is not sent back with a book written for the old policy. The state keeps the
      // working status so the Lead can register the fresh book; the check itself stays failed.
      target.status = fromStatus
    } else {
      // Sending the work back to the Tasker is one more dispatch of this part, so it is watched like the
      // first one: the same write that counts it records the child the answer is about to be handed to.
      // One judgment answers both the accounting and the watch: a dispatch the delivery ledger owns is
      // not charged to the old counter and does not get the old reminder either.
      const v2SendBack = v2DispatchAccounted(target)
      if (!v2SendBack) countDispatch(target)
      target.status = fromStatus
      recordDispatchWatch(target, {
        // The part that is really out, not the part the refused delivery came from: a mistaken old delivery
        // must not turn the current part's dispatch record into the old one. A new-protocol send-back goes
        // to the executor bound to this part/round, so the watch names the Fixer that is really being asked.
        role: 'tasker',
        name: newFlowCheck && executorName !== ''
          ? executorName
          : childNameOf({ role: 'tasker', id: sliceId, slice }),
        part: usageKey(target),
        round: newFlowCheck && wasFixing ? fixingRound : null,
        at,
        controlled: v2SendBack
      })
    }
    target.blockedReason = variant.noSendBackBudget ? target.blockedReason : null
    target.report = null
    // A build/test stage the user preset skipped is spent by the very write that stores this check and
    // its evidence: no earlier action is allowed to consume it, and the background run comes through this
    // same write-back, so the skip and the record it applies to always land together.
    for (const stage of ['build', 'test']) {
      if (!(Array.isArray(prepared.skippedStages) && prepared.skippedStages.includes(stage))) continue
      consumeSkip(draft, target, stage, {
        at, fromStatus, toStatus: target.status, action: 'check'
      })
    }
    if (board !== null) target.board = board
  }
  const publicationGate = isPlainObject(prepared.deliveryGate) ? prepared.deliveryGate : null
  // Set from inside the synchronous publication select when the executor's original binding was not
  // proven active right before the pass would be published. It makes the stopped record say why.
  let nativeBindingLost = false
  const publicationOptions = {
    // Both candidate records are written and read back here, inside the same write permission that
    // publishes the reference to one of them. Writing a record is preparation, not the publish: what
    // makes it the evidence of this check is the state write below, which picks exactly one of them.
    beforeCommit: async (draft, { original } = {}) => {
      // With the module write lock held and the two candidate records about to be written, the product
      // repository is checked once more: a module directory that lost its ignore rule, got staged, or
      // reached the current commit must not become a published check. Nothing is staged when it answers
      // badly, and the error carries its own mark so the caller refuses instead of reporting a broken
      // write. The async evidence check is not repeated here: it runs per attempt in `beforeSelect`,
      // after every candidate's temporary file is prepared and before the synchronous select.
      let finalProblem = null
      try {
        const finalRule = await productModuleDirsOfWorkspace(workspace, { currentModuleDir: moduleDir })
        finalProblem = moduleIdentityOf(finalRule) !== moduleIdentityOf(productRule)
          ? '这次检查期间，仓库里的模块目录发生了变化（新出现、消失或换了位置）'
          : (await productIsolationOf({ workspace, excludes: finalRule.excludes, context, slice })).problem
      } catch (error) {
        finalProblem = await productReadProblem(workspace, reasonOf(error))
      }
      if (finalProblem !== null) {
        const blocked = new Error(finalProblem)
        blocked.code = PRODUCT_ISOLATION_CODE
        throw blocked
      }
      // The P4 attribution is re-proved on the server under the same write lock, right before the
      // records are staged: a changelist, a mapping or an identity that moved while the check ran may
      // not become a published check.
      await assertP4PublishHolds({ p4, workspace, slice, context, original, moduleDir })
      await stageCheckRecord(passedCandidate.checkFile, recordOf(passedCandidate))
      await stageCheckRecord(stoppedCandidate.checkFile, recordOf(stoppedCandidate))
      staged = true
    },
    // The evidence must be judged for the state the publish is about to select. This runs after each
    // attempt's temporary module files are prepared (and again after a transient rename retry has
    // re-prepared them), but before that attempt's synchronous select and rename. A stop or a revoked
    // authorization still wins: a stop is checked before and after the async evidence reads, and the
    // authorization is asserted synchronously here as well as inside the select gate. Old protocol
    // Slices do not get this hook at all, and callers of updateModule that do not pass `beforeSelect`
    // keep their existing cost.
    beforeSelect: async ({ original } = {}) => {
      // Every rename attempt re-proves the P4 attribution and the registered changelist first: a
      // changelist, a mapping, an actual owner or an identity that moved since the last proof may not
      // become a published check, whatever the temporary files already on disk say.
      await assertP4PublishHolds({ p4, workspace, slice, context, original: original ?? latest, moduleDir })
      if (prepared.deliveryGuardEnabled !== true) return
      if (absorbStop().stopped) return
      if (publicationGate !== null) publicationGate.assertOf(original ?? latest)
      try {
        await assertPublishable(original ?? latest)
      } catch (error) {
        if (error?.code === PUBLICATION_GUARD_CODE) {
          // A stop and a revoked authorization both outrank a stale-evidence refusal; the stop keeps
          // its stopped record, and the authorization is re-read before the evidence refusal wins.
          if (absorbStop().stopped) return
          if (publicationGate !== null) publicationGate.assertOf(original ?? latest)
        }
        throw error
      }
      absorbStop()
    },
    candidates: () => [draftPassed, draftStopped],
    // Everything slow is already done by the time this is asked: both records are on disk and both
    // module documents are prepared as temporary files. So this only has to read the last cancellation
    // and name the prepared file to replace the state with - synchronously, with the replacement
    // starting on the same tick. A stop seen here picks the stopped candidate; a stop that arrives
    // afterwards arrives after the replacement has really begun. It is asked again before every retry,
    // and a retry only happens when the state is provably still the one this check started from.
    select: (selection = {}) => {
      const verdict = absorbStop()
      // A designated executor Lead's check re-proves the very binding it started under at every
      // synchronous select: a revoke, a re-authorization (new operation) or an unprovable answer
      // between the start and the publish must never publish the passed candidate. This runs inside
      // the same synchronous select as the stop verdict, not through any request parameter.
      const bindingLost = nativeExecutorActive(context) && !nativeExecutorBindingActiveOf(context)
      if (bindingLost) nativeBindingLost = true
      publishedIndex = verdict.stopped || bindingLost ? 1 : 0
      if (publishedIndex === 0 && policyUpdate !== null) assertPolicyUpdateWriteOf(policyUpdate, selection)
      return publishedIndex
    }
  }
  const publicationGateOptions = publicationGate === null
    ? publicationOptions
    : {
      ...publicationGate.optionsOf({
        beforeCommit: publicationOptions.beforeCommit,
        select: publicationOptions.select
      }),
      candidates: publicationOptions.candidates,
      ...(typeof publicationOptions.beforeSelect === 'function'
        ? { beforeSelect: publicationOptions.beforeSelect }
        : {})
    }
  try {
    updated = await updateModule(moduleDir, latest.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      // The ownership check and the state write are one compare-and-swap: a run that lost the check
      // to another session gives up here, before its evidence can reach the file the module reads.
      assertCheckOwnership(target, { ran, runId, n, slice, checksLength })
      // A stop that arrived while this update waited for the lock still counts: the verdict is read
      // once more here, and it only decides which prepared candidate the publish step may pick.
      absorbStop()
      const stamp = { revision: latest.revision + 1, updatedAt: new Date().toISOString() }
      draftPassed = structuredClone(draft)
      applyVerdict(draftPassed, passedCandidate)
      Object.assign(draftPassed, stamp)
      draftStopped = structuredClone(draft)
      applyVerdict(draftStopped, stoppedCandidate)
      Object.assign(draftStopped, stamp)
      return null
    }, withRevertJournalRecheck(publicationGateOptions, { moduleDir, sliceId, dependencies: true }))
  } catch (error) {
    // The publication gate refused for a reason about the product repository, not about the write: nothing
    // was staged and nothing was published, so this is the same refusal as the earlier ones.
    if (error?.code === PRODUCT_ISOLATION_CODE) {
      return refuseForIsolation(String(error.message ?? error))
    }
    // An unconfirmed result is handled first and on its own: nothing is deleted, because a module that
    // cannot be read - or that reads as an object which is neither the state we started from nor a
    // candidate - says nothing about which record it points at. Deleting here is what turned a lost record
    // into "the published check has no evidence".
    if (error?.commitState === 'unknown') {
      const kept = [passedCandidate.checkFile, stoppedCandidate.checkFile]
        .map((item) => `- ${item}`).join(String.fromCharCode(10))
      const recordNote = staged
        ? `这次检查的两份候选记录都原样留着，没有删：${String.fromCharCode(10)}${kept}`
        : '这次检查的记录没有留在磁盘上'
      const reason = `${sliceId} 第 ${n} 次检查的结果没能确认写没写进模块${failureText('', error)}。`
        + `${recordNote}。先看一眼 ${join(moduleDir, MODULE_FILE)} 里到底指向哪一份，再决定下一步；`
        + '这次没有补写、也没有删掉任何证据。'
      return {
        ok: false,
        needsUser: true,
        verdict: 'publish-unknown',
        checkFile: passedCandidate.checkFile,
        handoff: null,
        reason,
        text: reason
      }
    }
    // Only the record this run wrote and the module demonstrably does not name may be removed. That is
    // checked against the file on disk, not inferred from the error: a rejected write has already been
    // proven to leave the state as it was, so the reference really is knowable here.
    await discardUnreferencedCandidates(moduleDir, sliceId, [passedCandidate, stoppedCandidate])
    if (error?.code === PUBLICATION_GUARD_CODE) {
      return refuseForIsolation(
        String(error.message ?? error),
        '发布前复核发现现场、原件或验证输入已经变了：这次没有发布结果、没有冻结候选，也没有发出通过结论；'
          + '先确认工作区、原件和写者都没再变，再重新 check。'
          + (failures.length > 0 ? `这次原本的失败保留如下：${failures.join('；')}。` : '')
      )
    }
    if (error?.code === BUSINESS_GATE_CODE) {
      return refuseForIsolation(
        String(error.message ?? error),
        '这次写回没有通过授权复核（授权被撤回或无法核对）：没有发布结果、没有冻结候选，也没有换别的身份写入；'
          + '先恢复当前授权，再重新 check。'
          + (failures.length > 0 ? `这次原本的失败保留如下：${failures.join('；')}。` : '')
      )
    }
    if (error?.code === POLICY_UPDATE_GATE_CODE) {
      return refuseForIsolation(
        String(error.message ?? error),
        '这次检查需要的新政策或授权在写回前变了、无法核对：没有发布结果、没有冻结候选，也没有改写旧政策；'
          + '旧政策和旧证据原样保留，先恢复可核对的政策更新授权，再重新 check。'
          + (failures.length > 0 ? `这次原本的失败保留如下：${failures.join('；')}。` : '')
      )
    }
    if (error instanceof ModuleCheckRace || isModuleRevisionConflict(error)) {
      const reason = `${sliceId} 第 ${n} 次检查的结果没写回：收尾前这次检查已经被别的会话接手，`
        + '这次结果作废，也不会留下自己的检查文件。先用 status 看一眼现在的状态，再按它的提示继续。'
      return { ok: false, needsUser: true, reason, handoff: null, text: reason }
    }
    throw error
  }
  // Everything below reports the verdict that was actually published, which is what the store read back
  // from disk - not the candidate this call meant to publish and not a later reading of the abort signal.
  const publishedVerdict = updated.module === draftStopped ? stoppedCandidate : passedCandidate
  const publishedCheckFile = publishedVerdict.checkFile
  // The check record is the artifact this step hands on: its own bytes decide the fingerprint.
  const checkHandoff = {
    role: 'tasker',
    artifactPath: publishedCheckFile,
    sha12: await fileSha12Of(publishedCheckFile),
    schemaVersion: 1
  }
  const outcome = publishOutcomeOf(publishedVerdict)
  // The candidate the module does not point at is an orphan of this run, so it is removed; the published
  // one is never touched again. The reference is read from the module, so this is safe even when the two
  // candidates happen to share a path.
  await discardUnreferencedCandidates(moduleDir, sliceId, [passedCandidate, stoppedCandidate])
  const updatedSlice = findSlice(updated.module, sliceId)
  const checkArtItems = []
  const checkRel = sliceRelPath(sliceDir, publishedCheckFile)
  if (checkRel !== null) {
    checkArtItems.push({
      category: 'checks',
      relPath: checkRel,
      bytes: Buffer.byteLength(`${JSON.stringify(recordOf(publishedVerdict), null, 2)}\n`, 'utf8')
    })
  }
  const patchRel = sliceRelPath(sliceDir, patchPath)
  if (patchRel !== null && Number.isSafeInteger(patchBytes)) {
    checkArtItems.push({ category: 'checks', relPath: patchRel, bytes: patchBytes })
  }
  const deliveryRel = sliceRelPath(sliceDir, resultPath)
  if (deliveryRel !== null && Number.isSafeInteger(resultBytes)) {
    checkArtItems.push({ relPath: deliveryRel, bytes: resultBytes })
  }
  for (const logItem of Array.isArray(logArtifacts) ? logArtifacts : []) checkArtItems.push(logItem)
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: latest, postModule: updated.module, at })
    if (prepWork) {
      metrics.recordLeadWork?.({
        moduleDir,
        module: updated.module,
        sliceId,
        work: 'check-prep',
        stage: 'check',
        ...prepWork,
        part: deliveryPart,
        check: n,
        keySuffix: `chk:${n}:${runId}`
      })
    }
    if (Array.isArray(metricsExecutions) && metricsExecutions.length > 0) {
      metrics.recordExecutions?.({
        moduleDir,
        module: updated.module,
        sliceId,
        events: metricsExecutions.map((item) => ({ ...item, part: deliveryPart }))
      })
    }
    if (checkArtItems.length > 0) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: checkArtItems
      })
    }
    // Only a check that accepted this round's delivery completes the fix round: a stopped or failed
    // publication names the delivery too, but its reply was never applied, so it is not completion. A
    // manual implementation takes no Tasker delivery at all, so it can never prove a Tasker fix either.
    if (wasFixing && deliveryPart !== null && publishedVerdict.passed === true
      && prepared.manualImplementation !== true) {
      const published = findSlice(updated.module, sliceId)
      const fixedRound = latestReviewRound(published)
      recordCompletedRounds(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        rounds: [{
          role: 'tasker',
          stage: 'fix',
          part: deliveryPart,
          round: fixedRound,
          result: 'completed',
          at
        }]
      })
    }
  })
  // A dependency of this Slice was abandoned while the check was running. The verdict is real evidence and
  // stays published, but the user's decision comes first: the Slice stops for that decision instead of
  // either walking on to review (pass) or being sent back to the Tasker (fail).
  if (isPlainObject(updatedSlice?.dependencyChange)) {
    const change = updatedSlice.dependencyChange
    const by = String(change.by ?? '')
    const latestNow = await readModule(moduleDir)
    const stoppedUpdate = await updateModule(moduleDir, latestNow.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      const fromStatus = String(target.status ?? 'implementing')
      delete target.dependencyChange
      delete target.dispatchWatch
      target.pendingCheck = null
      stopSlice(draft, sliceId, 'dependency-abandoned', `${by} 已放弃`, at)
      const stoppedTarget = findSlice(draft, sliceId)
      stoppedTarget.blockedReason = {
        ...(isPlainObject(stoppedTarget.blockedReason) ? stoppedTarget.blockedReason : {}),
        fromStatus,
        previousStatus: fromStatus,
        by
      }
      stoppedTarget.status = 'blocked'
      return { fromStatus }
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId: dispatchWatchScheduleIdOf(latestSlice),
      sliceAfter: findSlice(stoppedUpdate.module, sliceId)
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({
        moduleDir,
        preModule: latestNow,
        postModule: stoppedUpdate.module,
        at
      })
    })
    const wasPassed = publishedVerdict.passed === true && publishedVerdict.stopped !== true
    const reason = `${sliceId} 第 ${n} 次检查${wasPassed ? '通过' : '结束'}了，但依赖的 ${by === '' ? '上游 Slice' : by} 在检查期间被用户放弃：这次检查结果保留着，状态停在等你决定。\n下一步：和用户商量后，用 resolve 同意这一片不等它继续，或者 abandon 这一片、replan 重新安排。`
    return {
      ok: false,
      needsUser: true,
      verdict: 'stopped',
      checkFile: publishedCheckFile,
      handoff: checkHandoff,
      reason,
      text: withDocWarning([reason, `检查结果：${publishedCheckFile}`, ...debugLines].join('\n'), stoppedUpdate.docWarning)
    }
  }
  // The Tasker answered this delivery, so the timer of the dispatch it answers is settled. A check that
  // really sends the work back is one more dispatch of the part, so that same write arms a new timer; a
  // stop, an owner-held build or a delivery of an older part leaves the running watch (and its timer) as
  // it is. Only the timer that was really cleared from the document is cancelled.
  const previousScheduleId = dispatchWatchScheduleIdOf(latestSlice)
  const sentBack = publishedVerdict.passed !== true && publishedVerdict.stopped !== true
    && publishedVerdict.noSendBackBudget !== true && lockSuspected !== true && prepared.stops.length === 0
    && prepared.manualImplementation !== true && !retryLimitReached && riskReissue === null
  // A failed check whose executor already used both real send-backs: it stops for the user instead of
  // handing the work back a third time. Stopped, manual, owner-held and budget-blocked runs are not this.
  const retryLimited = publishedVerdict.passed !== true && publishedVerdict.stopped !== true
    && publishedVerdict.noSendBackBudget !== true && lockSuspected !== true
    && prepared.stops.length === 0 && prepared.manualImplementation !== true && retryLimitReached
  // A send-back hands the work back to the same Tasker without writing a task book: the short
  // instruction the Lead forwards carries the published check file and its fingerprint, so the child's
  // claimed message can prove this continuation belongs to the same stage, part and round.
  if (sentBack && checkHandoff.sha12 !== '') {
    notifyMetrics(context, (metrics) => {
      metrics.registerRoleDispatch?.({
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'tasker',
        stage: wasFixing ? 'fix' : 'implementation',
        part: deliveryPart,
        round: wasFixing ? fixingRound : null,
        taskBookPath: publishedCheckFile,
        sha12: checkHandoff.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at
      })
    })
  }
  const reminder = sentBack
    ? await armDispatchReminder({
      moduleDir,
      module: updated.module,
      sliceId,
      committedRevision: updated.module.revision,
      previousScheduleId,
      context,
      agent,
      signal
    })
    : await cancelClearedReminder({ context, agent, previousScheduleId, sliceAfter: updatedSlice })
  const reminderNote = sentBack ? dispatchReminderNote(reminder) : null
  // The message the Lead forwards to the child that already holds this work. It is written even when the
  // hint cannot be rendered (an answer may arrive through a background job, which forwards `text` only),
  // so the send-back always carries the name, the check fingerprint and the instruction.
  const continuationMessage = sentBack && riskReissue === null && newFlowCheck
    ? [
      `${sliceId} 第 ${n} 次检查没通过（${wasFixing ? `第 ${fixingRound} 轮修复` : '实现'}），继续修这一轮。`,
      `检查结果：${publishedCheckFile}`,
      `检查结果指纹 sha12: ${checkHandoff.sha12}`,
      '按检查结果里列出的失败项改；改完重新交回，这一轮不用换任务书。'
    ].join('\n')
    : null
  const continuationHint = continuationMessage !== null && executorName !== ''
    ? dispatchHint({
      config: context.config, role: 'task', name: executorPath, tools: context.tools, agent, transport: 'continue'
    })
    : null
  // The machine-acceptance groups ride on every answer that has a published verdict: a check that cannot
  // prove the frozen assertions never becomes a pass, and the review still has to look at the rest.
  const observedGroups = publishedVerdict.observations ?? null
  // A Slice on the delivery protocol has no fixed slot to complete or reopen, and a recorded old board
  // is history: it must not become the task this verdict writes to.
  const v2NativeTeam = isTeamDelivery(updatedSlice) || nativeExecutorActive(context)
  const storedBoard = v2NativeTeam
    ? null
    : (board ?? (isPlainObject(updatedSlice.board) ? updatedSlice.board : null))
  const slot = wasFixing ? 'fix' : 'impl'
  const boardTaskId = isPlainObject(storedBoard?.tasks?.[slot]) ? storedBoard.tasks[slot].id : null
  const boardAction = v2NativeTeam
    ? { warning: null }
    : publishedVerdict.passed
      ? await markCompleted({ teams: context.teams, agent, taskId: boardTaskId })
      : lockSuspected || publishedVerdict.stopped || prepared.stops.length > 0 || retryLimited
        ? { warning: null }
        : await reopenTask({ teams: context.teams, agent, taskId: boardTaskId })
  const warnings = []
  if (boardWarning !== null && boardWarning !== undefined) warnings.push(boardWarning)
  if (boardAction.warning !== null && boardAction.warning !== undefined) warnings.push(boardAction.warning)
  const debugLines = []
  if (interrupted) debugLines.push('上一次检查没有结果，已作废。')
  if (stale) debugLines.push('编译期间工作区又变了，这次编译测试结果作废。')
  // What this check did not run and why. A skipped stage or a path-filtered command is a real gap; the
  // Lead sees it in the answer instead of having to open the check record.
  const skippedVerifications = Array.isArray(prepared.verificationSkips) ? prepared.verificationSkips : []
  if (prepared.skippedStages?.length > 0) {
    debugLines.push(`跳过的阶段：${prepared.skippedStages.join('、')}；对应命令记为跳过（未验证），不算通过。`)
  }
  if (skippedVerifications.length > 0) {
    const shown = skippedVerifications.map((item) => (item.name === '' || item.name === undefined ? item.kind : item.name))
    debugLines.push(`这次没跑的命令：${shown.join('、')}（未验证）。`)
  }
  if (prepared.manualImplementation === true) {
    debugLines.push('这一片是实现阶段被跳过、人工实现的：没有 Tasker 交付文件，也没有逐条修复答复。')
  }
  if (lockSuspected) {
    const shown = lockHints.slice(0, 3).map((line) => line.trim()).join(String.fromCharCode(10))
    // A confirmed send-back from this branch is a real continuation of the same Tasker: register the
    // published check file and its fingerprint, exactly like the ordinary failed check does, so the
    // child's claimed instruction can prove the stage, part and round of the execution it produces.
    const sendBackOnConfirm = outcome.cancelled !== true && publishedVerdict.noSendBackBudget !== true
      && prepared.stops.length === 0 && prepared.manualImplementation !== true && riskReissue === null
    if (sendBackOnConfirm && checkHandoff.sha12 !== '') {
      notifyMetrics(context, (metrics) => {
        metrics.registerRoleDispatch?.({
          moduleDir,
          module: updated.module,
          sliceId,
          role: 'tasker',
          stage: wasFixing ? 'fix' : 'implementation',
          part: deliveryPart,
          round: wasFixing ? fixingRound : null,
          taskBookPath: publishedCheckFile,
          sha12: checkHandoff.sha12,
          parentSessionId: String(agent?.id ?? ''),
          at
        })
      })
    }
    // The advice has to match the decision the flow made: only a check that may really be sent back
    // names the check file and fingerprint, otherwise forwarding them would promise a binding that does
    // not exist.
    const resend = sendBackOnConfirm
      ? (checkHandoff.sha12 === ''
        ? `关掉后直接重新 check，不用发回 Tasker；编辑器没开的话，再把检查结果 ${publishedCheckFile} 发给 Tasker。`
        : `关掉后直接重新 check，不用发回 Tasker；编辑器没开的话，把检查结果 ${publishedCheckFile} 和 sha12 ${checkHandoff.sha12} 一起发给 Tasker。`)
      : '关掉后直接重新 check；这次不允许发回 Tasker，也不要把检查结果转发给 Tasker。'
    // The occupancy hint is advice on top of the published verdict, never a replacement for it: a run the
    // user stopped is still stopped, and the text says so before the advice.
    const reason = `编译没通过，日志里有文件被占用的迹象：`
      + String.fromCharCode(10) + shown + String.fromCharCode(10)
      + `先问用户 Unity 编辑器是不是开着。${resend}`
    const stopLine = outcome.verdict === 'stopped'
      ? ['这次检查是被手动停止的：没有发回给 Tasker，不算派发，任务板也没有重开；要重跑就再调用 check。']
      : []
    return {
      ok: false,
      needsUser: true,
      verdict: outcome.verdict,
      cancelled: outcome.cancelled,
      checkFile: publishedCheckFile,
      handoff: checkHandoff,
      ...reissueFieldsOf(),
      text: withDocWarning(
        [
          ...stopLine, reason, ...reissueNotesOf(), ...debugLines,
          ...(conflictText === '' ? [] : [conflictText])
        ].join(String.fromCharCode(10)),
        updated.docWarning
      )
    }
  }
  if (prepared.stops.length > 0 && outcome.verdict !== 'stopped') {
    // The stop is what the user has to decide first; the failures of the same run come along so the
    // evidence from one run is not split across two messages.
    const lines = [`${sliceId} 第 ${n} 次检查没通过，要你先处理：`]
    lines.push(...prepared.stops.map((item) => `- ${item.detail}`))
    if (failures.length > 0) {
      lines.push('同一次检查里还有这些失败，等上面的事定下来再一起处理：')
      lines.push(...failures.map((item) => `- ${item}`))
    }
    lines.push(`检查结果：${publishedCheckFile}`)
    lines.push(...debugLines)
    lines.push('这次没有发回 Tasker，也没算派发；把上面的事和用户说清楚，用户定了再继续。')
    lines.push(...reissueNotesOf())
    if (conflictText !== '') lines.push(conflictText)
    return {
      ok: false,
      needsUser: true,
      verdict: outcome.verdict,
      cancelled: outcome.cancelled,
      reason: prepared.stops.map((item) => item.detail).join('；'),
      checkFile: publishedCheckFile,
      handoff: checkHandoff,
      ...reissueFieldsOf(),
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  const previousPolicyRisk = isPlainObject(slice?.deliveryV2?.policy) ? slice.deliveryV2.policy.risk : ''
  const updatedPolicyRisk = isPlainObject(policyUpdate?.policy) ? policyUpdate.policy.risk : ''
  const reasons = (Array.isArray(impactReasons) ? impactReasons : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
  const impactNote = impactRisk !== '' && outcome?.verdict !== 'stopped'
    && previousPolicyRisk !== '' && updatedPolicyRisk !== '' && previousPolicyRisk !== updatedPolicyRisk
    ? `真实差异${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}触发政策风险上调：`
      + `政策风险已从 ${previousPolicyRisk} 上调到 ${updatedPolicyRisk}，`
      + '旧政策和旧候选保留在历史里；后续派发按新档位核对最低指导。'
    : ''
  const lines = []
  if (conflictText !== '') lines.push(conflictText)
  if (impactNote !== '') lines.push(impactNote)
  if (publishedVerdict.passed) {
    const stats = patchStats ?? { files: [], added: 0, removed: 0 }
    lines.push(`${sliceId} 第 ${n} 次检查通过：patch 改了 ${stats.files.length} 个文件，增加 ${stats.added} 行，删除 ${stats.removed} 行。`)
    lines.push(`检查结果：${publishedCheckFile}`)
    lines.push(...debugLines)
    if (observedGroups !== null) {
      lines.push(`机器验收：通过 ${observedGroups.passed.length} 项、仍失败 ${observedGroups.failed.length} 项、`
        + `缺证据 ${observedGroups.pending.length} 项；缺证据的项不能当通过，留给审查。`)
    }
    if (prepared.hints.length > 0) lines.push(`提示：${prepared.hints.join('；')}`)
    const longHint = longCommandHint(workspace)
    if (longHint !== null) lines.push(longHint)
    // Items the plugin does not run itself need their evidence before a review can be arranged.
    const { missingExternalEvidence } = await import('./evidence-actions.js')
    const missingEvidence = missingExternalEvidence(updatedSlice, workspace)
    if (missingEvidence.length > 0) {
      lines.push(`下一步：先用 evidence-add 登记这些外部项的证据：${missingEvidence.join('、')}（by: lead 写 Lead 转交的输出，by: user 带你手动跑的原话），再调用 review-render。`)
    } else {
      lines.push('下一步：调用 review-render 生成这一轮的审查任务书。')
    }
  } else {
    lines.push(`${sliceId} 第 ${n} 次检查没通过：`)
    lines.push(...publishedVerdict.failures.map((item) => `- ${item}`))
    lines.push(`检查结果：${publishedCheckFile}`)
    lines.push(...debugLines)
    if (reminderNote !== null) lines.push(reminderNote)
    if (publishedVerdict.stopped) {
      if (nativeBindingLost) {
        lines.push('这次检查在发布前复核原执行授权时发现绑定已经失效（被撤回，或已经不是同一次开工绑定）：'
          + '没有发布通过结果，检查停在停止状态，不能进入审查；检查记录和可恢复现场都保留，'
          + '重新取得技术根授权后再 check。')
      } else {
        lines.push('这次检查是被手动停止的：没有发回给 Tasker，不算派发，任务板也没有重开；要重跑就再调用 check。')
      }
    } else if (publishedVerdict.noSendBackBudget) {
      lines.push(budgetDetail)
      lines.push('先和用户商量加派发次数（resolve）或者把这次改动并到别处，不要直接把检查结果发回 Tasker。')
    } else if (prepared.manualImplementation === true) {
      lines.push('这一片是实现阶段被跳过、人工实现的：没有 Tasker 交付可发回，检查结果只作为验证结论；把上面的问题处理好后重新 check。')
    } else if (retryLimited) {
      lines.push(`同一个执行者 ${executorPath} 已经连续两次收到退回：这是硬上限，这次不再派发，也没有算派发。`)
      lines.push('检查记录和状态都停在这里等你处理；你处理完（自己改，或换一种做法）后，对原交付重新 check 就行。')
    } else if (riskReissue !== null) {
      if (riskReissue.book !== null) {
        lines.push(`政策风险上调后已按新档位重发任务书：\`${riskReissue.book.path}\`（指纹 ${riskReissue.book.sha12}）。`)
        if (isFormalBuiltinSlice(updatedSlice)) {
          lines.push('旧任务书不能再用了，也不能再登记；这份新任务书还没有受信执行者名字，直接登记会被拒绝。'
            + '下一步：先调用 slice-start 为这份新任务书领取受信执行者名字，并核对它实际返回的文字'
            + '（dispatchHint 和正文里的名字），再用这份新任务书调用 delivery-attempt register 登记这次派发'
            + '（沿用现有派发额度，不额外加额度），最后按那个受信名字派发并把返回的派发消息交给它；'
            + '新任务书的原件里带着新的最低指导。')
        } else {
          lines.push('旧任务书不能再用了，也不能再登记。下一步：用这份新任务书调用 delivery-attempt register 重新登记一次派发'
            + '（沿用现有派发额度，不额外加额度），再把返回的派发消息发给执行者；新任务书的原件里带着新的最低指导。')
        }
      } else {
        lines.push('政策风险上调后，新档位的最低指导还不齐：先补下面这些要求，再重发任务书。')
        for (const problem of riskReissue.problems) lines.push(`- ${problem}`)
        lines.push('这次没有把旧任务书发回，旧任务书也不能再登记；补齐后重新 check，或按补齐后的新任务书重派。')
      }
    } else if (outsideScope.length > 0) {
      const resend = checkHandoff.sha12 === ''
        ? `把检查结果 ${publishedCheckFile} 发给它`
        : `把检查结果 ${publishedCheckFile} 和 sha12 ${checkHandoff.sha12} 一起发回给它`
      lines.push(`范围外有改动：${outsideScope.join('、')}。如果是用户自己的改动，带上 userOwned（这些路径）和 userQuote（用户原话）重新 check；是 Tasker 改的，就${resend}。`)
    } else if (newFlowCheck) {
      const reclaim = boardAction.reopened === true && boardTaskId !== null
        ? `先在任务板上重新认领 ${boardTaskId}，再`
        : ''
      lines.push(`继续让当前执行者 ${executorPath} 修：用 send_message 把下面这段消息发给它（可直接转发）。`)
      lines.push('', continuationMessage ?? '', '')
      if (reclaim !== '') lines.push(`改完${reclaim}重新交回并 check。`)
      else lines.push('改完重新交回并 check。')
    } else {
      const reclaim = boardAction.reopened === true && boardTaskId !== null
        ? `先在任务板上重新认领 ${boardTaskId}，再`
        : ''
      const resend = checkHandoff.sha12 === ''
        ? `把检查结果 ${publishedCheckFile} 的路径用 send_message 发给 Tasker`
        : `把检查结果 ${publishedCheckFile} 和 sha12 ${checkHandoff.sha12} 一起用 send_message 发给 Tasker`
      lines.push(`${resend}，改完${reclaim}交。`)
    }
  }
  if (snapshot.ignored.length > 0) lines.push(`这些文件被 .gitignore 忽略，没有进快照：${snapshot.ignored.join('、')}。`)
  // An empty snapshot is never silent here: the Lead has to see that the range had nothing in the
  // work tree, so "this check found no changes" cannot be read as a lost snapshot.
  if (typeof snapshot.emptyNote === 'string' && snapshot.emptyNote !== '') lines.push(snapshot.emptyNote)
  if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
  if (publishedVerdict.noSendBackBudget) {
    return {
      ok: false,
      needsUser: true,
      verdict: outcome.verdict,
      reason: budgetDetail,
      checkFile: publishedCheckFile,
      handoff: checkHandoff,
      ...(newFlowCheck ? { sentBack: false } : {}),
      ...(riskReissue === null ? {} : {
        reissued: riskReissue.book !== null,
        ...(riskReissue.book === null
          ? { problems: [...riskReissue.problems] }
          : { taskBookPath: riskReissue.book.path, taskBookSha12: riskReissue.book.sha12 })
      }),
      ...(observedGroups === null ? {} : { observations: observedGroups }),
      text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
    }
  }
  if (outcome.verdict === 'stopped') {
    return {
      ok: false,
      cancelled: true,
      verdict: outcome.verdict,
      checkFile: publishedCheckFile,
      handoff: checkHandoff,
      ...(nativeBindingLost ? { nativeBindingLost: true } : {}),
      ...(newFlowCheck ? { sentBack: false } : {}),
      ...(observedGroups === null ? {} : { observations: observedGroups }),
      text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
    }
  }
  if (retryLimited) {
    return {
      ok: false,
      needsUser: true,
      sentBack: false,
      sendBack: false,
      retryLimit: true,
      verdict: outcome.verdict,
      checkFile: publishedCheckFile,
      implPath: resultPath,
      handoff: checkHandoff,
      ...(riskReissue === null ? {} : {
        reissued: riskReissue.book !== null,
        ...(riskReissue.book === null
          ? { problems: [...riskReissue.problems] }
          : { taskBookPath: riskReissue.book.path, taskBookSha12: riskReissue.book.sha12 })
      }),
      ...(observedGroups === null ? {} : { observations: observedGroups }),
      text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
    }
  }
  if (outcome.verdict === 'failed' && riskReissue !== null) {
    if (riskReissue.book !== null) {
      return {
        ok: false,
        verdict: outcome.verdict,
        checkFile: publishedCheckFile,
        implPath: resultPath,
        handoff: checkHandoff,
        sendBack: false,
        ...(newFlowCheck ? { sentBack: false } : {}),
        reissued: true,
        taskBookPath: riskReissue.book.path,
        taskBookSha12: riskReissue.book.sha12,
        ...(observedGroups === null ? {} : { observations: observedGroups }),
        text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
      }
    }
    return {
      ok: false,
      needsUser: true,
      verdict: outcome.verdict,
      checkFile: publishedCheckFile,
      implPath: resultPath,
      handoff: checkHandoff,
      sendBack: false,
      ...(newFlowCheck ? { sentBack: false } : {}),
      reissued: false,
      reason: riskReissue.problems.join('；'),
      problems: [...riskReissue.problems],
      ...(observedGroups === null ? {} : { observations: observedGroups }),
      text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
    }
  }
  if (outcome.verdict === 'failed') {
    lines.push(`这次退回算一次派发（${budgetText(slice, context.config)}）。`)
    return {
      ok: false,
      sendBack: true,
      verdict: outcome.verdict,
      checkFile: publishedCheckFile,
      implPath: resultPath,
      handoff: checkHandoff,
      ...(newFlowCheck ? { sentBack: true } : {}),
      ...(continuationHint === null ? {} : { dispatchHint: continuationHint }),
      ...(continuationMessage === null ? {} : { dispatchMessage: continuationMessage }),
      ...(observedGroups === null ? {} : { observations: observedGroups }),
      text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
    }
  }
  return {
    ok: true,
    action: 'check',
    verdict: outcome.verdict,
    checkFile: publishedCheckFile,
    implPath: resultPath,
    passed: publishedVerdict.passed,
    handoff: checkHandoff,
    patchSha256,
    ...(observedGroups === null ? {} : { observations: observedGroups }),
    text: withDocWarning(lines.join(String.fromCharCode(10)), updated.docWarning)
  }
}

/**
 * The outcome of one check, named by the verdict that was really published.
 *
 * A background job, a board action and a human all decide from this one value. In particular a run that
 * the user stopped must be reported as stopped even when another reason (a build log that mentions a
 * locked file, for instance) also produced advice: the advice is shown alongside, never instead of it. A
 * publication whose outcome could not be confirmed is its own case and is never presented as an ordinary
 * "the check did not pass".
 * @param verdict - the candidate that was published, or null when the publication is unconfirmed
 * @returns `{ verdict, cancelled }` with verdict `passed` / `failed` / `stopped` / `publish-unknown`
 */
/**
 * The message of a failure plus the cleanup fact that the store attached to it. The classification and the
 * original message are kept exactly as they were; the extra sentence is only appended so a stuck lock is
 * not silently dropped at the exit a person actually reads.
 * @param label - what was being done
 * @param error - the thrown error
 * @returns a Chinese sentence
 */
function failureText(label, error) {
  const base = `${label}（${reasonOf(error)}）`
  const cleanup = typeof error?.lockWarning === 'string' && error.lockWarning !== ''
    ? `；另外，${error.lockWarning}`
    : ''
  return `${base}${cleanup}`
}

function publishOutcomeOf(verdict) {
  if (verdict === null || verdict === undefined) return { verdict: 'publish-unknown', cancelled: false }
  if (verdict.passed) return { verdict: 'passed', cancelled: false }
  if (verdict.stopped) return { verdict: 'stopped', cancelled: true }
  return { verdict: 'failed', cancelled: false }
}

/**
 * Remove the candidate records of this run that the module does not point at. The reference is read from
 * the module itself, so an error that arrived after the replacement really happened can never lead to
 * deleting the evidence of a published check; a candidate the module does point at is left exactly as it
 * is, whatever the caller's error said.
 * @param moduleDir - absolute module directory
 * @param sliceId - the Slice the candidates belong to
 * @param candidates - `[{ checkFile }]` written by this run
 * @returns the paths that were kept
 */
async function discardUnreferencedCandidates(moduleDir, sliceId, candidates) {
  let stored = null
  try {
    stored = await readModule(moduleDir)
  } catch {
    // The state cannot be read, so nothing can be shown to be unreferenced: keep every candidate.
    return candidates.map((item) => item.checkFile)
  }
  const slice = Array.isArray(stored?.slices) ? stored.slices.find((item) => item?.id === sliceId) : null
  const referenced = new Set((Array.isArray(slice?.checks) ? slice.checks : [])
    .map((item) => (typeof item?.checkFile === 'string' ? item.checkFile : ''))
    .filter((item) => item !== ''))
  const kept = []
  for (const candidate of candidates) {
    if (referenced.has(candidate.checkFile)) {
      kept.push(candidate.checkFile)
      continue
    }
    await rm(candidate.checkFile, { force: true }).catch(() => {})
  }
  return kept
}

/**
 * A manual implementation must not pass a Tasker delivery: no Tasker was dispatched, so accepting one
 * would let the work of another dispatch settle this round. The parameter is refused, not ignored.
 * @param params - the action parameters
 * @param options - `{ moduleDir, sliceId, slice }` for the message
 */
async function assertManualImplementationDelivery(params, { moduleDir, sliceId, slice }) {
  const receipt = receiptValueOf(params.receipt)
  if (receipt !== null) {
    fail(`${sliceId} 是实现阶段被跳过、人工实现的：不接收 Tasker 回执；直接把真实改动留给 check 收集`)
  }
  for (const name of ['resultPath', 'implPath']) {
    const value = params[name]
    if (typeof value === 'string' && value.trim() !== '') {
      fail(`${sliceId} 是实现阶段被跳过、人工实现的：不需要也不接收交付文件（${name}）；直接 check 会从工作区收集真实改动`)
    }
  }
  void moduleDir
  void slice
}

/** Read one safe work-tree text file for the interface scan's trusted context. */
async function worktreeInterfaceTextOf(root, path) {
  if (typeof root !== 'string' || root === '' || !isSafeRelative(path)) return null
  try {
    return await readFile(join(root, path), 'utf8')
  } catch {
    return null
  }
}

/**
 * Read the trusted old/new file text for the interface scan of one real patch. The snapshot side is
 * only read when the revision is known; a no-baseline read-only check can still offer the current
 * work tree as the new side. Failure to read one side simply leaves it unknown.
 */
async function trustedInterfaceFilesOf({
  patchText, gitDir = '', oldCommit = '', newCommit = '', root = '', newFromWorktree = false,
  includeRenames = false
} = {}) {
  const oldReader = typeof oldCommit === 'string' && oldCommit !== '' && typeof gitDir === 'string' && gitDir !== ''
    ? (path) => readSnapshotFile(gitDir, oldCommit, path)
    : null
  const newReader = typeof newCommit === 'string' && newCommit !== '' && typeof gitDir === 'string' && gitDir !== ''
    ? (path) => readSnapshotFile(gitDir, newCommit, path)
    : (newFromWorktree === true ? (path) => worktreeInterfaceTextOf(root, path) : null)
  return interfaceTrustedFilesOf({ patchText, readOld: oldReader, readNew: newReader, includeRenames })
}

/**
 * Collect the material of a check that does not run the machine check: the user skipped the check
 * stage (real current difference only, `passed: null`) or the Slice has no baseline (`A1` / skipped
 * baseline: read-only difference and source fingerprints, `passed` is only what the material shows).
 *
 * Neither shape runs a command, asserts a pass or creates a snapshot chain: the record says what was
 * collected and what was not, and the Slice moves to `review-ready` so the review can judge the real
 * material instead of a fabricated verdict.
 * @param options - `{ moduleDir, current, slice, sliceId, agent, context, entryStatus, fromStatus, runId }`
 * @returns the action result handed to the Lead
 */
async function readOnlyCheckAction({
  moduleDir, current, slice, sliceId, agent, context, entryStatus, fromStatus, runId, deliveryGate = null
}) {
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const n = checks.length + 1
  const previousCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const { gitDir, root, workspace, productRule } = await snapshotContext(moduleDir, current, slice, sliceId)
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  await assertNoProtectedInput(scope, productRule, root, `${sliceId} 的范围`)
  const isolation = await productIsolationOf({
    workspace, excludes: productRule.excludes, context, slice
  })
  if (isolation.problem !== null) {
    fail(`${sliceId} 现在不能收集检查材料：${isolation.problem}。修好之后重新调用 check`)
  }
  const roTimer = startWorkTimer(context)
  const collected = await collectReadOnlyCheckMaterial({
    moduleDir, slice, sliceId, gitDir, root, workspace, productRule, context, n, runId, previousCheck
  })
  const roWork = finishWorkTimer(roTimer)
  const at = currentTime(context)
  const sliceDir = sliceDirOf(moduleDir, sliceId)
  const skippedCheck = skips(current, slice, 'check')
  const manual = slice.manualImplementation === true
  // A build/test stage skipped for this occurrence is spent by the round that reaches it, even when the
  // round collects material instead of running commands: otherwise the same rule would keep silencing the
  // next, real check. Only stages the user really asked to skip are named here; a plain skipped check
  // never invents a build/test skip the user did not write.
  const skippedStageNames = ['build', 'test'].filter((stage) => skips(current, slice, stage))
  // A skipped check (or a no-baseline collection) still carries the real patch. Judge that patch with
  // the same verified-interface rule the machine check uses, so skipping the commands never skips the
  // impact assessment: a real public/shared-layout change still raises the frozen policy. Nothing is
  // re-run and no verdict is invented - the collection stays `passed: null` and the review judges it.
  let impactRisk = ''
  let impactReasons = []
  let policyUpdate = null
  let patchText = ''
  if (isTeamDelivery(slice) && typeof collected.patchPath === 'string' && collected.patchPath !== '') {
    try {
      patchText = (await readFile(collected.patchPath)).toString('utf8')
    } catch {
      patchText = ''
    }
    if (patchText !== '') {
      const currentPolicy = deliveryPolicyOf(slice)
      const currentRisk = isPlainObject(currentPolicy) && RISK_LEVELS.includes(currentPolicy.risk)
        ? currentPolicy.risk
        : ''
      const recordedImpact = Array.isArray(currentPolicy?.sources)
        && currentPolicy.sources.some((source) => source?.level === 'hard'
          && String(source?.id ?? '') === 'verified-impact' && String(source?.source ?? '') === 'real-diff')
      const trustedFiles = await trustedInterfaceFilesOf({
        patchText,
        gitDir,
        oldCommit: typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base : '',
        newCommit: collected.snapshot ?? '',
        root,
        newFromWorktree: collected.snapshot === null,
        includeRenames: true
      })
      const interfaceChange = detectInterfaceChange(patchText, {
        trustedFiles, requirePublicRenameFacts: true
      })
      if (interfaceChange.changed === true && currentRisk !== '') {
        const sharedLayout = interfaceChange.untrackedLayoutChange === true
          || interfaceChange.interfaceSymbolsTruncated === true
        const targetRisk = sharedLayout
          ? 'high'
          : (recordedImpact
            ? currentRisk
            : RISK_LEVELS[Math.min(RISK_LEVELS.indexOf(currentRisk) + 1, RISK_LEVELS.length - 1)])
        if (RISK_RANK[targetRisk] > RISK_RANK[currentRisk]) {
          impactRisk = targetRisk
          impactReasons = Array.isArray(interfaceChange.reasons) ? [...interfaceChange.reasons] : []
        }
      }
    }
  }
  // The material-only check re-verifies the frozen policy with the same rule the machine check uses:
  // the approved mapping, real standard content and command facts are judged even when this diff
  // raises no new risk level. A read-only collection still has no verdict (`passed: null`), but a
  // mapping change that removes an approved hit must be refused instead of silently consuming the
  // skip; a standard/command update that only authorization can carry is planned here and rechecked
  // again at the write gate below before any check record or skip consumption is written.
  if (isTeamDelivery(slice)) {
    const planned = await deliveryPolicyUpdatePlanOf({
      moduleDir,
      module: current,
      slice,
      context,
      scope: Array.isArray(scope) ? scope : [],
      design: isPlainObject(slice.design) ? slice.design : null,
      patchFiles: collected.files,
      action: 'check',
      expectedRevision: current.revision,
      impactRisk
    })
    if (!planned.ok) fail(planned.problem)
    policyUpdate = planned.update
    impactRisk = policyUpdate?.impactRisk ?? ''
    impactReasons = impactRisk === '' ? [] : impactReasons
  }
  // Neither read-only shape has a verdict: the check was skipped, or there is no baseline to run a
  // machine check against. The material is real, the pass is not, so the record says null and the state
  // walks on to review-ready exactly so the review can judge the material.
  const passed = null
  const checkFile = join(sliceDir, `check-${n}.${runId}.json`)
  const record = {
    n,
    runId,
    at,
    skipped: skippedCheck,
    ...(skippedStageNames.length > 0 ? { skippedStages: [...skippedStageNames] } : {}),
    ...(collected.kind === 'unbased' ? { unbased: true } : {}),
    ...(collected.snapshot === null ? {} : { snapshot: collected.snapshot }),
    resultPath: null,
    resultSha256: null,
    part: usageKey(slice),
    patchPath: collected.patchPath,
    patchSha256: collected.patchSha256,
    files: collected.files,
    ...(collected.fingerprints === null ? {} : { fileSha256: collected.fingerprints }),
    ignored: collected.ignored,
    leaks: [],
    applyCheck: null,
    whitespace: null,
    include: { issues: [], hints: [], excepted: [] },
    p4: null,
    hints: collected.hints,
    verifications: [],
    passed,
    stopped: false,
    failures: collected.failures,
    fromStatus,
    manualImplementation: manual
  }
  await stageCheckRecord(checkFile, record)
  const entry = {
    n,
    runId,
    at,
    ...(collected.snapshot === null ? {} : { commit: collected.snapshot }),
    skipped: skippedCheck,
    ...(collected.kind === 'unbased' ? { unbased: true } : {}),
    resultPath: null,
    part: usageKey(slice),
    filesTouched: collected.files,
    files: collected.files,
    passed,
    patchPath: collected.patchPath,
    patchSha256: collected.patchSha256,
    ...(collected.fingerprints === null ? {} : { fileSha256: collected.fingerprints }),
    checkFile,
    fromStatus,
    ...(skippedStageNames.length > 0 ? { skippedStages: [...skippedStageNames] } : {}),
    // The collection warnings (untracked-file limits, skipped links, unborn HEAD...) ride on the module
    // entry too: review-render reads the material view from the Slice, never from the record file alone.
    hints: [...collected.hints],
    manualImplementation: manual
  }
  const nextStatus = 'review-ready'
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  // A read-only check that re-freezes the policy still has to pass the same last-moment policy gate as
  // a machine check: the locked source revision must match the authorization and, when the update
  // needed the trusted seam, that seam is asked again right before the write.
  const policySelect = policyUpdate === null
    ? null
    : (selection = {}) => {
      assertPolicyUpdateWriteOf(policyUpdate, selection)
      return 0
    }
  const updateOptions = deliveryGate === null
    ? (policySelect === null ? undefined : { select: policySelect })
    : deliveryGate.optionsOf(policySelect === null ? {} : { select: policySelect })
  let updated
  try {
    updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.checks = [...(Array.isArray(target.checks) ? target.checks : []), entry]
      target.pendingCheck = null
      target.status = nextStatus
      target.report = null
      const previousRiskBeforeUpdate = String(target.deliveryV2?.policy?.risk ?? '')
      const previousCandidateBeforeUpdate = String(target.deliveryV2?.candidate?.candidateId ?? '')
      if (policyUpdate?.policy !== undefined) {
        target.deliveryV2 = deliveryWithPolicyOf(target.deliveryV2, policyUpdate.policy, {
          at, action: 'check'
        })
      }
      if (impactRisk !== '' && isPlainObject(policyUpdate?.policy)) {
        const reasons = (Array.isArray(impactReasons) ? impactReasons : [])
          .map((item) => String(item ?? '')).filter((item) => item !== '')
        target.deliveryV2 = appendRiskRaiseLedgerOf(target.deliveryV2, {
          at,
          action: 'check',
          from: previousRiskBeforeUpdate,
          to: String(policyUpdate.policy.risk ?? ''),
          reason: `第 ${n} 次检查材料的已核接口/共享布局影响${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}：`
            + `风险上调到 ${String(policyUpdate.policy.risk ?? '')}`,
          source: { kind: 'trusted-check', check: n, commit: String(entry?.commit ?? '') },
          fromPolicyId: String(policyUpdate.previousPolicyId ?? ''),
          toPolicyId: String(policyUpdate.policy.policyId ?? ''),
          snapshotId: String(entry?.commit ?? ''),
          check: n,
          fromCandidateId: previousCandidateBeforeUpdate,
          toCandidateId: ''
        })
      }
      if (passed === true) target.blockedReason = null
      // The implementation delivery this collection stands for is answered; no watch is left waiting.
      clearDispatchWatch(target, { role: 'tasker', part: entry.part })
      if (skippedCheck) {
        consumeStages(draft, target, ['check'], {
          at, fromStatus, toStatus: nextStatus, action: 'check'
        })
      }
      if (collected.kind === 'unbased') {
        consumeStages(draft, target, ['baseline'], {
          at, fromStatus, toStatus: nextStatus, action: 'check'
        })
      }
      // Same transaction as the record: the skipped build/test stages of this round are spent now and
      // named on the Slice, never early and never after the evidence was already written.
      consumeStages(draft, target, skippedStageNames, {
        at, fromStatus, toStatus: nextStatus, action: 'check'
      })
      return null
    }, updateOptions)
  } catch (error) {
    await rm(checkFile, { force: true }).catch(() => {})
    if (error?.code === POLICY_UPDATE_GATE_CODE) {
      const reason = `${sliceId} 这次只读检查的材料没有发布：${String(error?.message ?? error)}。`
        + '这次检查需要的新政策或授权在写回前变了、无法核对：没有写新政策、没有记检查结果，也没有消费跳过；'
        + '旧政策和旧证据原样保留，先恢复可核对的政策更新授权，再重新 check'
      return { ok: false, needsUser: true, reason, handoff: null, text: reason }
    }
    throw error
  }
  await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    if (roWork) {
      metrics.recordLeadWork?.({
        moduleDir,
        module: updated.module,
        sliceId,
        work: 'check-prep',
        stage: 'check',
        ...roWork,
        part: usageKey(slice),
        check: n,
        keySuffix: `ro-chk:${n}:${runId}`
      })
    }
    const items = []
    const chkRel = sliceRelPath(sliceDir, checkFile)
    if (chkRel !== null) {
      items.push({
        category: 'checks',
        relPath: chkRel,
        bytes: Buffer.byteLength(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
      })
    }
    if (items.length > 0) {
      metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at, items })
    }
  })
  // A Slice on the delivery protocol has no fixed slot here, and a recorded old board is history.
  // A designated executor Lead also leaves the root's fixed-slot board alone.
  const v2NativeTeam = isTeamDelivery(slice) || nativeExecutorActive(context)
  const board = v2NativeTeam ? null : (isPlainObject(slice.board) ? slice.board : null)
  const slot = fromStatus === 'fixing' ? 'fix' : 'impl'
  const boardTaskId = isPlainObject(board?.tasks?.[slot]) ? board.tasks[slot].id : null
  const boardAction = v2NativeTeam
    ? { warning: null }
    : await markCompleted({ teams: context.teams, agent, taskId: boardTaskId })
  const warnings = []
  if (boardAction.warning !== null && boardAction.warning !== undefined) warnings.push(boardAction.warning)
  const lines = []
  const previousPolicyRisk = isPlainObject(slice?.deliveryV2?.policy) ? slice.deliveryV2.policy.risk : ''
  const updatedPolicyRisk = isPlainObject(policyUpdate?.policy) ? policyUpdate.policy.risk : ''
  if (impactRisk !== '' && previousPolicyRisk !== '' && updatedPolicyRisk !== ''
    && previousPolicyRisk !== updatedPolicyRisk) {
    const shown = impactReasons.length > 0 ? `（${impactReasons.join('；')}）` : ''
    lines.push(`真实差异${shown}触发政策风险上调：政策风险已从 ${previousPolicyRisk} 上调到 ${updatedPolicyRisk}，`
      + '旧政策和旧候选保留在历史里；这次只读收集没有补跑命令，也没有判定通过，后续派发按新档位核对最低指导。')
  }
  if (skippedCheck) {
    lines.push(`${sliceId} 第 ${n} 次检查按用户要求跳过了：没有运行任何命令，没有判定是否通过（passed 未知，不是通过）。`)
  } else {
    lines.push(`${sliceId} 的用户跳过了基线：第 ${n} 次检查只读收集了真实差异和源码指纹，没有基线用来跑编译测试，没有判定是否通过（passed 未知，不是通过）。`)
  }
  if (collected.patchPath === null) lines.push('这次没有可收集的差异 patch。')
  else lines.push(`差异 patch：${collected.patchPath}（${collected.files.length} 个文件）。`)
  if (collected.fingerprints !== null) lines.push(`源码指纹：${Object.keys(collected.fingerprints).length} 个文件已登记。`)
  for (const hint of collected.hints) lines.push(`提示：${hint}`)
  if (collected.failures.length > 0) {
    lines.push('收集材料时发现的问题（不代表检查通过）：')
    lines.push(...collected.failures.map((item) => `- ${item}`))
  }
  if (warnings.length > 0) lines.push(`提醒：${warnings.join('；')}。`)
  lines.push('下一步：调用 review-render，让审查按真实材料进行；审查不会把这次当成通过。')
  const checkHandoff = {
    role: 'tasker',
    artifactPath: checkFile,
    sha12: await fileSha12Of(checkFile),
    schemaVersion: 1
  }
  return {
    ok: true,
    action: 'check',
    skipped: skippedCheck,
    unbased: collected.kind === 'unbased',
    // A material-only record never names a verdict; the review decides from the material it can read.
    verdict: skippedCheck ? 'skipped' : 'collected',
    checkFile,
    handoff: checkHandoff,
    patchSha256: collected.patchSha256,
    warnings,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Action `check`: take a snapshot of the Tasker's work, run the mechanical checks, then the build
 * and test commands, and record one check file. The build commands may run in the background: the
 * result then arrives through the host's job notification.
 *
 * The shared write-area occupation of the delivery protocol is held from the freeze entry to the
 * terminal state of this run: a foreground run releases it once the candidate record or the failure
 * result is on disk, a background run releases it inside the job's own terminal state and never when
 * the job was only queued.
 * @param params - `{ moduleDir, sliceId, resultPath, run_in_background }`
 * @param context - action context
 * @returns `sendBack` when the check did not pass, or the background job id
 */
export async function check(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'check', params)
  const hold = writerHoldStateOf()
  try {
    const result = await checkAction(params, context, hold)
    if (hold.deferred !== true) await writerHoldReleaseProblemOf(hold)
    return withWriterHoldNote(result, hold)
  } catch (error) {
    if (hold.deferred !== true) await writerHoldReleaseProblemOf(hold)
    throw error
  }
}

/**
 * One check run with the hold state of its call.
 * @param params - `{ moduleDir, sliceId, resultPath, run_in_background }`
 * @param context - action context
 * @param hold - the hold state of this call, or null when the caller has none
 * @returns `sendBack` when the check did not pass, or the background job id
 */
async function checkAction(params = {}, context = {}, hold = null) {
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const runInBackground = params.run_in_background === true
  const current = await readModule(moduleDir)
  assertModuleOpen(current)
  const slice = findSlice(current, sliceId)
  refuseBrokenDelivery(slice, sliceId)
  // A blocking revert journal of this Slice or of one of its dependencies stops the check before any
  // snapshot, command or state write; the same rule is asked again inside every state write lock below.
  const checkJournalProblem = await revertJournalGateProblemOf({
    moduleDir, module: current, slice, sliceId, dependencies: true
  })
  if (checkJournalProblem !== null) fail(checkJournalProblem)
  // A check in a module that is not pure Git qualifies every area before it reads or writes anything:
  // the candidate it is about to freeze must belong to a project whose areas all passed their own
  // qualification, and the per-area evidence is frozen with that candidate below.
  const checkWorkspaceRefusal = await mixedWorkspaceRefusalOf({
    module: current, slice, sliceId, context, moduleDir, phase: 'check'
  })
  if (checkWorkspaceRefusal !== null) fail(checkWorkspaceRefusal)
  // Two shapes never receive a Tasker delivery: a read-only check (skipped check / skipped baseline) and
  // a manual implementation. The fingerprint-receipt contract is about a plan generation's Tasker, so it
  // only applies to a check that really takes a delivery; a late old delivery is still refused below.
  const readOnlyCheck = skips(current, slice, 'check') || noBaselineOf(slice)
  // A recovery always needs a new delivery, even when the ordinary implementation of this Slice is manual.
  const manualImplementation = slice.manualImplementation === true && !isPlainObject(slice.reviewRecovery)
  // The protocol boundary of this check: a new-protocol Slice binds the delivery to the executor that was
  // dispatched for the running part/round, while old Slices keep exactly the old semantics (no binding,
  // no per-executor retry limit).
  const newFlowCheck = isConvergent(slice)
  const boundExecutor = isPlainObject(slice.activeExecutor) ? slice.activeExecutor : null
  // A restarted module only takes fingerprinted deliveries (see design-ingest): the built-in delivery paths
  // are the same in every plan, so the task-book fingerprint is what tells this plan's Tasker apart.
  const deliveryReceipt = receiptValueOf(params.receipt)
  const manualRecovery = manualRecoveryOf(slice, params, deliveryReceipt)
  if (planGenerationOf(current) > 1 && !readOnlyCheck && !manualImplementation && manualRecovery === null
    && (deliveryReceipt === null || typeof deliveryReceipt.taskBookSha12 !== 'string'
      || deliveryReceipt.taskBookSha12.trim() === '')) {
    fail(`${sliceId} 所在的模块重新规划过：检查只收带回执的交付，回执里必须带这一代任务书的 taskBookSha12；`
      + '免得旧计划留下的 Tasker 把交付塞进新计划。请让 Tasker 按回执格式重交')
  }
  const key = runKey(moduleDir, sliceId)
  const pending = slice.pendingCheck
  const checking = slice.status === 'checking'
  if (checking) {
    if (isRunning(key)) {
      const job = isPlainObject(pending) && typeof pending.jobId === 'string' ? `，后台任务 ${pending.jobId}` : ''
      fail(`${sliceId} 第 ${isPlainObject(pending) ? pending.n : '?'} 次检查还在跑${job}，等它完成；要停就用 job_kill`)
    }
    // The process restarted or the write-back failed: the old pending check has no result.
  }
  const blockedByScope = slice.status === 'blocked' && slice.blockedReason?.kind === 'scope'
  // A contract decision that landed while the Slice is verifying leaves the old candidate, check, review
  // and pending ordinary choices under the previous decisions. The narrow contract re-check is the one
  // legal way to run a real check again on the already-received Tasker original under the new decisions:
  // formal built-in Slice only, a sound round whose only open items are legal ordinary choices, a real
  // drift, and a trusted policy-update authorization boundary installed. Every other verifying state (and
  // a host without that boundary) keeps the old evidence and the state gate below.
  let verifyingRecheck = false
  if (slice.status === 'verifying') {
    const { verifyingRecheckEligibleOf } = await import('./review-actions.js')
    verifyingRecheck = verifyingRecheckEligibleOf({ module: current, slice, context })
  }
  // The skip states are checkable too: a user who skipped a check (or a review/report) and then wants a
  // real check must not be stuck. A review conclusion recorded before this re-check describes code that
  // no longer exists once this run publishes its own snapshot.
  const checkable = slice.status === 'implementing' || slice.status === 'checked'
    || slice.status === 'delivered' || slice.status === 'fixing'
    || slice.status === 'reviewed' || slice.status === 'reviewing' || checking || blockedByScope
    || slice.status === 'review-ready' || slice.status === 'report-ready'
    || slice.status === 'accept-ready' || verifyingRecheck
  if (!checkable) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，检查只用于实现中、修复中、检查过、已交报告、审查通过、审查中、`
      + '跳过检查/审查/报告后仍可重新检查、后台检查中或因范围停下的 Slice；核实中只有在正式内置片的生效决定确实变更、'
      + '当前只有合法普通待选、没有其它挡路者或契约问题，并且宿主提供可核对的换版授权时，才可用已收原件重新检查')
  }
  // The status this check really starts from: a Slice left in `checking` by a run that broke off is
  // handled as if it still were where that run started, not as if it were `checking`.
  const entryStatus = entryStatusOf(slice, pending)
  // A re-check after the review ran means that review judged code that no longer exists: its
  // conclusion is dropped and the Slice has to be reviewed again. That is also true when the Slice moved
  // on through a skipped review or report: those states are being re-checked, so their old conclusion is
  // no longer the conclusion of this code.
  const reviewInvalidated = verifyingRecheck
    || ['reviewed', 'reviewing', 'review-ready', 'report-ready', 'accept-ready'].includes(entryStatus)
  if (entryStatus === 'delivered') {
    const started = startedDownstreamSlices(current, sliceId)
    if (started.length > 0) {
      const reason = downstreamBlockMessage(started.map((item) => item.id), sliceId)
      return { ok: false, needsUser: true, reason, handoff: null, text: reason }
    }
  }
  if (runInBackground && (context.jobs === undefined || context.jobs === null)) {
    fail('后台任务服务不可用（需要 dsh-jobs 和 dsh-tool-jobs）；不带 run_in_background 再调用会在前台运行')
  }
  // Whatever the check started from, a failed one only ever sends the work back to implementing or
  // fixing; keeping a status like `delivered` or `blocked` would leave the Slice in a state no action
  // can continue from.
  const fromStatus = checkFromStatusOf(entryStatus, slice)
  const runId = randomUUID()
  // Two shapes never run the machine check and therefore never claim a verdict: a check the user
  // skipped (collect the real difference only) and a Slice without a baseline (A1 / skipped baseline:
  // read-only material and source fingerprints). A manual implementation without a baseline falls into
  // the second one as well; with a baseline it runs the machine check without a delivery file.
  if (readOnlyCheck && isPlainObject(slice.reviewRecovery)) {
    fail(`${sliceId} 还在恢复段：不能用跳过检查或无基线采集代替这次必须重新做的交付、检查和必要复核`)
  }
  // A skipped check or an unbased collection is still a state write. On the delivery protocol it must
  // not become a way around an old occupied check, a live writer or a revoked project authorization:
  // without a trusted clear and a usable authorization the skip is not consumed and the old occupation
  // stays exactly as it was. Old exercises without attempts and old Slices keep the plain collection.
  let readOnlyGate = null
  if (readOnlyCheck && isTeamDelivery(slice)) {
    const roStop = await writerStopCheckOf({
      module: current, moduleDir, sliceId, hostEvidence: context?.deliveryWriteEvidence,
      now: currentTime(context),
      ...(await writerGateSeamOf(context, { moduleDir, module: current, slice, sliceId, phase: 'candidate' }))
    })
    if (roStop.ok !== true) {
      const why = Array.isArray(roStop.problems) && roStop.problems.length > 0
        ? roStop.problems.join('；')
        : '可信宿主没有证明旧检查与写者都已停写'
      fail(`${sliceId} 现在不能借跳过检查采集材料：${why}`
        + `${roStop.notCovered ? `；${roStop.notCovered}` : ''}。`
        + '先确认旧检查、构建进程和可能写入的执行都已停、授权可核对后再重新 check；这次没有消费跳过，也没有清掉旧的检查记录')
    }
    if (isFormalBuiltinSlice(slice)) {
      const grant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
      if (grant.problem !== '') {
        fail(`${sliceId} 现在不能借跳过检查采集材料：${grant.problem}；`
          + '这次没有消费跳过，也没有清掉旧的检查记录')
      }
      readOnlyGate = grant.gate
    }
  }
  if (readOnlyCheck) {
    return readOnlyCheckAction({
      moduleDir, current, slice, sliceId, agent, context, entryStatus, fromStatus, runId,
      deliveryGate: readOnlyGate
    })
  }
  // The delivery file may be named three ways; all of them end in the same real file under results/.
  // A manual implementation never asked the Tasker for one, so no delivery contract applies there.
  const checkWasFixing = fromStatus === 'fixing'
  const checkFixRound = checkWasFixing ? latestReviewRound(slice) : null
  // A Slice on the formal controlled channel only interprets the original its attempt received. The step
  // it answers is exactly the dispatch it was handed: the tasker of this part (or of this part's fix
  // round) at the implementation (or fix) stage.
  // A manual recovery delivery is written by a person through its own record, not by a controlled
  // dispatch, so it keeps the recovery rules and is never read as the controlled channel's original.
  const v2Check = isFormalBuiltinSlice(slice) && !manualImplementation && manualRecovery === null
  // A contract decision recorded after the last check leaves the frozen policy's decision sources behind
  // the effective decisions. The old candidate and old check then no longer apply: this real check has to
  // re-resolve the policy and re-freeze a new candidate under the new decisions, measuring the code that
  // was already received. The latest received Tasker original is that code; its step (implementation or
  // fix round) and its own task book are used so the original is matched by identity, never by a guess.
  const contractRecheck = v2Check && contractDecisionDriftOf({ module: current, slice })
  const recheckAttempt = contractRecheck && !checkWasFixing
    ? latestReceivedTaskerAttemptOf(slice, usageKey(slice))
    : null
  const recheckStage = recheckAttempt === null ? '' : String(recheckAttempt.stage ?? '')
  const v2Step = v2Check
    ? {
      module: current,
      slice,
      role: 'tasker',
      stage: checkWasFixing ? 'fix' : (recheckStage === 'fix' ? 'fix' : 'implementation'),
      part: usageKey(slice),
      round: checkWasFixing
        ? checkFixRound
        : (Number.isInteger(recheckAttempt?.round) ? recheckAttempt.round : null),
      ...(recheckAttempt === null ? {} : {
        contractRecheckAttemptId: String(recheckAttempt.attemptId ?? '')
      })
    }
    : null
  let v2Book = null
  if (v2Step !== null) {
    const bookPath = recheckAttempt !== null
      && typeof recheckAttempt.taskBookPath === 'string' && recheckAttempt.taskBookPath !== ''
      ? recheckAttempt.taskBookPath
      : currentTaskBookPathOf(moduleDir, slice)
    v2Book = { path: bookPath, sha12: await taskBookSha12Of(bookPath) }
  }
  const v2ReceiptPaths = []
  for (const name of ['resultPath', 'implPath']) {
    const value = params[name]
    if (typeof value === 'string' && value.trim() !== '') v2ReceiptPaths.push(value)
  }
  if (isPlainObject(deliveryReceipt) && typeof deliveryReceipt.artifactPath === 'string') {
    v2ReceiptPaths.push(deliveryReceipt.artifactPath)
  }
  // A blocked receipt is a report, not a delivery: when the child could not even write the original there
  // is nothing to receive, so the block goes back to the Lead instead of a "receive first" loop.
  if (v2Step !== null && blockedReceiptOf(deliveryReceipt) !== null
    && receivedOriginalOf({
      ...v2Step,
      attemptId: isPlainObject(deliveryReceipt) ? deliveryReceipt.attemptId : '',
      resultPaths: v2ReceiptPaths,
      taskBookSha12: v2Book.sha12,
      taskBookPath: v2Book.path
    }).problem !== '') {
    return blockedReceiptResult({ action: 'check', sliceId, receipt: deliveryReceipt })
  }
  // A received original is a persistent record; writing the business state from it still needs this
  // instance to check the real caller and the current project authorization.
  let deliveryGate = null
  let reissuedExecutor = null
  if (v2Step !== null) {
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') {
      fail(`这一片已经按正式内置受控方式开工过，但${businessGrant.problem}；`
        + '不能把已收原件写成业务状态，只读状态和已收事实可以，先停下说明，不要按旧任务书或旧默认结果路径继续')
    }
    deliveryGate = businessGrant.gate
  }
  // A new-protocol formal fix has one delivery file for this exact part and round. Requiring it is what
  // keeps the late delivery of an earlier fixer (same issue numbers, another round or part) out; the
  // requirement is only strict once the executor record really names this round, so recovery and the
  // older integration paths keep working until their own write lands.
  const requiredDelivery = newFlowCheck && checkWasFixing && boundExecutor !== null
    && Number.isInteger(boundExecutor.round) && boundExecutor.round === checkFixRound
    && String(boundExecutor.part ?? '') === usageKey(slice)
    ? {
      path: fixResultPathOf(moduleDir, sliceId, usageKey(slice), checkFixRound),
      detail: `${sliceId} 的 ${usageKey(slice)} 第 ${checkFixRound} 轮正式修复`
    }
    : null
  const delivery = manualImplementation
    ? { resultPath: null, receipt: null, verified: null, blocked: null }
    : await resolveCheckDelivery(params, {
      moduleDir, sliceId, slice, requiredDelivery, v2: v2Step, v2Book
    })
  if (manualImplementation) await assertManualImplementationDelivery(params, { moduleDir, sliceId, slice })
  await resolveFixFindingsPath(params, { moduleDir, sliceId, slice })
  // A formal re-sign issues a new executor name and binds it to the attempt that actually receives the
  // fresh book. Resolve and verify that binding before reading the delivery or running anything: the
  // old activeExecutor is never a valid continuation target for a reissued dispatch, and a missing or
  // mismatched binding stops here without writing a verdict, sending back or charging a dispatch.
  if (!manualImplementation && manualRecovery === null) {
    const resolution = reissueExecutorResolutionOf({
      slice, sliceId, delivery, v2Book, checkWasFixing, checkFixRound
    })
    if (resolution.problem !== '') fail(resolution.problem)
    if (resolution.executor !== null) {
      reissuedExecutor = resolution.executor
      slice.activeExecutor = { ...resolution.executor }
    }
  }
  const resultPath = delivery.resultPath
  // The delivery is read once: the fingerprint the check publishes, the bytes the evidence is judged from
  // and the object the task document is built from all come from this one read. A receipt that was
  // already checked against the bytes it read has to name these very bytes. A manual implementation has
  // no delivery bytes at all: the check judges the real work tree and records no delivery fingerprint.
  let deliveryBytes = null
  let resultSha256 = null
  let deliveryValueDigest = ''
  let rawResults
  let results
  if (manualImplementation) {
    rawResults = { filesTouched: [], report: { done: '人工实现：没有 Tasker 交付文件', issues: '', next: '' } }
    results = validateResult(rawResults, '交付文件')
  } else {
    try {
      deliveryBytes = await readFile(resultPath)
    } catch (error) {
      fail(`读不到交付文件 ${resultPath}（${error?.code ?? '未知错误'}）`)
    }
    resultSha256 = createHash('sha256').update(deliveryBytes).digest('hex')
    if (delivery.v2Attempt !== null) {
      const recordedSha = String(delivery.v2Attempt.result?.sha256 ?? '').toLowerCase()
      if (recordedSha === '' || recordedSha !== resultSha256) {
        fail(`${sliceId} 的交付文件字节和尝试 ${String(delivery.v2Attempt.attemptId ?? '')} 已收下的原件不一致：`
          + '收件之后又换过内容，不能当那一份结果；请让执行者按同号原件重交')
      }
    }
    deliveryValueDigest = deliveryValueDigestOf(deliveryBytes)
    if (delivery.verified !== null && delivery.verified.sha12 !== resultSha256.slice(0, 12)) {
      fail(`${sliceId} 的交付文件在回执核对之后又被改过，请让 Tasker 重新交一份同样的字节`)
    }
    try {
      rawResults = JSON.parse(deliveryBytes.toString('utf8'))
    } catch {
      fail(`交付文件不是合法 JSON：${resultPath}`)
    }
    results = validateResult(rawResults, '交付文件')
  }
  if (!manualImplementation) {
    assertRecoveryDelivery(slice, {
      resultSha256, deliveryValue: rawResults, deliveryValueDigest,
      receipt: deliveryReceipt, manualRecovery, expectedTaskBookSha12: delivery.expectedTaskBookSha12
    })
  }
  // Attached conflict records are advice for the Lead: they never stop the step by themselves, never
  // change a verdict and are never passed to the Reviewer. One filter answers every branch below, the
  // receipts that end the check early included: a record whose path reaches a module directory or leaves
  // the work tree is dropped with a sentence instead of being handed on as a place somebody looked at.
  // A blocked receipt of a Slice without numbered requirements never needed a snapshot, so it must not pay
  // for a repository scan either: the rule is only read when there is something to filter.
  // Every record the delivery wrote is validated as data first. The repository is only read when at least one
  // record names a path that has to be checked against the module directories, so a receipt with nothing to
  // verify never pays for a scan and never lets a scan error replace the reason it came with.
  const filterConflicts = hasRequirements(slice.design) && rawResults.designConflicts !== undefined
  // The records are read as data first: only a record that survived that reading and names a path needs the
  // repository, so a closed feature never scans and never has a scan error replace its own reason.
  const normalizedConflicts = filterConflicts
    ? normalizeDesignConflicts(rawResults.designConflicts, { ids: requirementIdsOf(slice.design.requirements) })
    : null
  const needsPathScan = normalizedConflicts !== null
    && normalizedConflicts.conflicts.some((item) => typeof item?.path === 'string' && item.path.trim() !== '')
  const conflictRule = needsPathScan
    ? await productModuleDirsOfWorkspace(workspaceOf(current, slice), { currentModuleDir: moduleDir })
    : null
  const attachedConflicts = filterConflicts
    ? await reviewedConflictsOf({
      value: rawResults.designConflicts,
      ids: requirementIdsOf(slice.design.requirements),
      rule: conflictRule,
      root: workspaceOf(current, slice).root
    })
    : { conflicts: [], problems: [] }
  const conflictText = designConflictText(attachedConflicts)
  const withConflicts = (result) => (conflictText === ''
    ? result
    : { ...result, text: `${String(result.text ?? '')}\n${conflictText}` })
  // A `blocked` Tasker receipt is a report, not a delivery. Only the two shapes a check knows how to
  // stop for - out-of-scope files and contract questions - go on into the stop branches below; any
  // other block is handed back here, before a snapshot, a patch file or a state write is made.
  if (delivery.blocked !== null && results.scopeRequests.length === 0 && results.contractQuestions.length === 0) {
    return withCrossModule(withConflicts(blockedReceiptResult({
      action: 'check',
      sliceId,
      receipt: delivery.receipt,
      artifactPath: resultPath,
      detail: blockedDeliveryDetailOf(results)
    })), null)
  }
  // Which part this delivery answers, read before anything is written: the watch and the check record
  // both have to name the same part, or a delivery of one part settles the dispatch of another.
  const deliveryPart = deliveryPartOf(slice, { resultPath, resultSha256 })
  // The delivery must come from the executor bound to this part/round. An explicit recovery delivery has
  // its own contract and a manual implementation has no Tasker at all, so neither is judged here.
  // An explicit manual/adjacent recovery has its own contract, and a manual implementation has no Tasker
  // at all. A controlled same-part reissue is a real Tasker delivery again, so its executor binding is
  // still checked here instead of being skipped with the other recovery shapes.
  const activeRecovery = isPlainObject(slice.reviewRecovery) ? slice.reviewRecovery : null
  const recheckRecoveryCheck = activeRecovery !== null && activeRecovery.mode === SAME_PART_RECHECK_MODE
  if (!manualImplementation && manualRecovery === null
    && (!isPlainObject(slice.reviewRecovery) || recheckRecoveryCheck)) {
    assertExecutorDeliveryBinding(
      executorBindingOf(slice, { wasFixing: checkWasFixing, fixingRound: checkFixRound, deliveryPart }),
      { sliceId }
    )
  }
  // The delivery protocol's preconditions are judged only after the delivery identity was resolved and
  // before any snapshot is taken or command started: every possible writer of the module's write area
  // must be proven stopped by trusted host evidence, and a delivery standing for several executors has
  // to be their whole integrated result. Neither check trusts request parameters or attempt statuses.
  const deliveryGuardEnabled = isTeamDelivery(slice)
  const deliveryAttemptId = isPlainObject(delivery.v2Attempt)
    ? String(delivery.v2Attempt.attemptId ?? '')
    : ''
  const deliveryDeclaredFiles = [...results.filesTouched]
  let deliveryState = null
  if (deliveryGuardEnabled) {
    const guard = await deliveryCandidateGuardOf({
      moduleDir, module: current, slice, attemptId: deliveryAttemptId,
      declaredFiles: deliveryDeclaredFiles, hostEvidence: context?.deliveryWriteEvidence,
      integrationEvidence: context?.deliveryIntegrationEvidence, now: currentTime(context), context, hold
    })
    if (guard.problems.length > 0) {
      fail(`${sliceId} 现在不能检查：${guard.problems.join('；')}。`
        + '先确认旧写者及构建进程已停、支线和现场没有被改动，再重新 check')
    }
    deliveryState = deliveryCheckStateOf(current, slice)
  }
  // A Slice on the old path writes the same work area (snapshot, build and test commands, check record,
  // module state). With a shared authority it takes the same occupation for its whole run, so a
  // new-protocol module sees it as a writer; an installation without that authority changes nothing.
  // A designated executor Lead runs the ordinary single-root slice path: the old V2 writer gate is not
  // loaded for it (the product host no longer installs it there). The ordinary baseline, stop-write,
  // check, strong-review and authorization checks still run.
  if (!deliveryGuardEnabled && hold !== null && !nativeExecutorActive(context)) {
    const holdProblem = await writerHoldProblemOf({
      hold, context, module: current, slice, moduleDir, sliceId, intent: 'candidate'
    })
    if (holdProblem !== '') {
      fail(`${sliceId} 现在不能检查：${holdProblem}。先确认写区里没有别的写者，再重新 check`)
    }
  }
  const prepared = await prepareCheck({
    params, context, moduleDir, sliceId, current, slice, entryStatus, fromStatus, reviewInvalidated,
    interrupted: checking, runId, background: runInBackground, resultPath,
    resultBytes: deliveryBytes !== null ? deliveryBytes.byteLength : null,
    rawResults, results, resultSha256,
    deliveryValueDigest, deliveryPart, attachedConflicts, knownRule: conflictRule, manualImplementation
  })
  prepared.reissuedExecutor = reissuedExecutor
  // Preparation is asynchronous (snapshots, reads). Judge the same preconditions and the same delivery
  // state once more before any command is started or any stop is written: a writer or a branch that
  // arrived meanwhile must not be run over, and nothing here is written to the module on refusal.
  prepared.deliveryGuardEnabled = deliveryGuardEnabled
  prepared.deliveryAttemptId = deliveryAttemptId
  prepared.deliveryState = deliveryState
  prepared.deliveryGate = deliveryGate
  prepared.writerHold = hold
  // A contract-change re-verification must really run its commands under the new effective decisions:
  // the earlier verification records belong to the old contract/policy and may not become the new
  // candidate's evidence through `reuse`. Hiding them from the runner's reuse lookup keeps the ordinary
  // reuse proof intact for every other check and leaves the historical records themselves untouched;
  // the fresh records still carry a reuse key so a later ordinary check may reuse them. Foreground and
  // background runs share this one view.
  const verificationSlice = contractRecheck && isPlainObject(prepared.slice)
    ? { ...prepared.slice, verifications: [] }
    : prepared.slice
  if (deliveryGuardEnabled) {
    const afterPrepare = await readModule(moduleDir)
    const sliceAfterPrepare = (Array.isArray(afterPrepare.slices) ? afterPrepare.slices : [])
      .find((item) => item?.id === sliceId) ?? null
    if (sliceAfterPrepare === null) {
      fail(`${sliceId} 在准备检查期间不见了，这次没有运行命令、也没有生成候选；先核对模块记录再重新 check`)
    }
    const changes = deliveryCheckStateChangesOf(deliveryState, deliveryCheckStateOf(afterPrepare, sliceAfterPrepare))
    const guard = await deliveryCandidateGuardOf({
      moduleDir, module: afterPrepare, slice: sliceAfterPrepare, attemptId: deliveryAttemptId,
      declaredFiles: deliveryDeclaredFiles, hostEvidence: context?.deliveryWriteEvidence,
      snapshotId: typeof prepared.snapshot?.commit === 'string' ? prepared.snapshot.commit : '',
      integrationEvidence: context?.deliveryIntegrationEvidence, now: currentTime(context), context, hold
    })
    const problems = [
      ...(changes.length > 0 ? [`这一片的${changes.join('、')}在准备检查期间变了`] : []),
      ...guard.problems
    ]
    if (problems.length > 0) {
      fail(`${sliceId} 准备检查期间写者或集成状态变了，这次没有运行命令、也没有生成候选：`
        + `${problems.join('；')}。先确认旧写者及构建进程已停、支线和现场没有被改动，再重新 check`)
    }
    // The observation above awaited the host. Bind the start of commands and the occupation write to
    // the exact module revision that observation saw; a concurrent registration or a cross-Slice write
    // in that window is a refusal, never silently absorbed by reading a newer revision afterwards.
    const afterObserve = await readModule(moduleDir)
    const afterObserveSlice = (Array.isArray(afterObserve.slices) ? afterObserve.slices : [])
      .find((item) => item?.id === sliceId) ?? null
    if (afterObserveSlice === null) {
      fail(`${sliceId} 在准备检查期间不见了，这次没有运行命令、也没有生成候选；先核对模块记录再重新 check`)
    }
    const afterObserveChanges = deliveryCheckStateChangesOf(
      deliveryState, deliveryCheckStateOf(afterObserve, afterObserveSlice)
    )
    if (afterObserve.revision !== current.revision || afterObserveChanges.length > 0) {
      fail(`${sliceId} 在准备检查后的宿主观察期间又出现了并发写入`
        + `（模块版本 ${current.revision} → ${afterObserve.revision}`
        + `${afterObserveChanges.length > 0 ? `，${afterObserveChanges.join('、')}变了` : ''}）：`
        + '这次没有运行命令、没有占用检查资格，也没有生成候选；重新核对记录后再 check')
    }
    prepared.observedRevision = afterObserve.revision
    if (Array.isArray(prepared.hints) && guard.stop.needed === true && guard.stop.notCovered !== ''
      && !prepared.hints.includes(guard.stop.notCovered)) {
      prepared.hints.push(guard.stop.notCovered)
    }
  }
  // Advisory only: another module working in the same work tree may already have changed the files
  // this patch touches. It never fails the check and never changes its verdict.
  const cross = await crossModuleHint({
    moduleDir, workspaceRoot: prepared.root, workspace: prepared.workspace,
    // Advisory overlap/write-area consumers keep the real changed files only: a rename's old path is
    // not a new write target and must not widen what these non-grading consumers see as touched.
    paths: patchFilePaths(prepared.patchStats), context
  })
  // The records a stop shows are the ones the one filter above already accepted.
  const withShownConflicts = withConflicts
  // The status a stop records has to be the one the check really started from. A Slice found in
  // `checking` only looks like that because the run that broke off left it there; recording
  // `checking` would make the stop look like it began in a status no action can continue from.
  const stopEntryStatus = entryStatus === 'checking' ? INTERRUPTED_FALLBACK_STATUS : entryStatus
  const stopRevision = Number.isInteger(prepared.observedRevision) ? prepared.observedRevision : current.revision
  if (prepared.scopeStopDetail !== undefined) {
    const detail = prepared.scopeStopDetail
    const stopAt = currentTime(context)
    const updated = await updateModule(moduleDir, stopRevision, (draft) => {
      const target = findSlice(draft, sliceId)
      // The interrupted run's pending record is replaced by this stop: leaving it behind would let a
      // later resume read a `fromStatus` from a check that is already over.
      target.status = stopEntryStatus
      target.pendingCheck = null
      // On the controlled protocol the old executor's reminder must not keep pointing at a delivery
      // that can no longer answer this range; the old protocol keeps its existing watch behavior.
      if (isTeamDelivery(target) && target.manualImplementation !== true) {
        clearDispatchWatch(target, { role: 'tasker' })
      }
      stopSlice(draft, sliceId, 'scope', detail, stopAt)
      return null
    }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at: stopAt })
    })
    const reason = isTeamDelivery(slice) && slice.manualImplementation !== true
      ? `${sliceId} 需要改范围外的文件：${detail}。和用户商量后调用 scope-add 把这些路径补进范围；`
        + `${scopeStopContinuationOf(delivery)}`
        + '补范围后旧任务书、旧重签书和旧执行者名字失效，先按最新范围与当前政策风险补齐最低指导，'
        + '再用 slice-start 重签新任务书并取得受信执行者名字，之后用新任务书和受信执行者名字'
        + '按同一个 taskId、新的 requestId 实名登记、派发、收件并重新 check。'
        + `旧交付不能再当本次结果重交。${prepared.userOwnedNote}`
      : `${sliceId} 需要改范围外的文件：${detail}。和用户商量后调用 scope-add 把这些路径补进范围，再让 Tasker 继续。${prepared.userOwnedNote}`
    return withCrossModule(withShownConflicts(
      { ok: false, needsUser: true, reason, handoff: null, text: withDocWarning(reason, updated.docWarning) }
    ), cross)
  }
  if (prepared.contractStopDetail !== undefined) {
    const detail = prepared.contractStopDetail
    const stopAt = currentTime(context)
    const updated = await updateModule(moduleDir, stopRevision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.status = stopEntryStatus
      target.pendingCheck = null
      stopSlice(draft, sliceId, 'contract', detail, stopAt)
      return null
    }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at: stopAt })
    })
    const reason = `${sliceId} 提了契约问题：${detail}。和用户确认后用 decide 记下决定，affects 里带上 ${sliceId}。${prepared.userOwnedNote}`
    return withCrossModule(withShownConflicts(
      { ok: false, needsUser: true, reason, handoff: null, text: withDocWarning(reason, updated.docWarning) }
    ), cross)
  }
  const runNow = prepared.failures.length === 0 && prepared.stops.length === 0 && prepared.hasCommands
  // The real diff is known now. Reuse the same interface-change fact that steps the review tier up,
  // judged on the whole machine diff rather than a derived human view, so an omitted file cannot hide
  // a public interface or shared-layout change. A verified raise becomes a frozen policy source; an
  // unknown or filename-only change does not count as an impact fact.
  let impactRisk = ''
  let impactReasons = []
  if (isTeamDelivery(slice) && typeof prepared.patchDecoded === 'string' && prepared.patchDecoded !== '') {
    const currentPolicy = deliveryPolicyOf(slice)
    const currentRisk = isPlainObject(currentPolicy) && RISK_LEVELS.includes(currentPolicy.risk)
      ? currentPolicy.risk
      : ''
    const recordedImpact = Array.isArray(currentPolicy?.sources)
      && currentPolicy.sources.some((source) => source?.level === 'hard'
        && String(source?.id ?? '') === 'verified-impact' && String(source?.source ?? '') === 'real-diff')
    const trustedFiles = await trustedInterfaceFilesOf({
      patchText: prepared.patchDecoded,
      gitDir: prepared.gitDir,
      oldCommit: prepared.base,
      newCommit: prepared.snapshot?.commit,
      includeRenames: true
    })
    const interfaceChange = detectInterfaceChange(prepared.patchDecoded, {
      trustedFiles, requirePublicRenameFacts: true
    })
    if (interfaceChange.changed === true && currentRisk !== '') {
      const sharedLayout = interfaceChange.untrackedLayoutChange === true
        || interfaceChange.interfaceSymbolsTruncated === true
      const targetRisk = sharedLayout
        ? 'high'
        : (recordedImpact
          ? currentRisk
          : RISK_LEVELS[Math.min(RISK_LEVELS.indexOf(currentRisk) + 1, RISK_LEVELS.length - 1)])
      if (RISK_RANK[targetRisk] > RISK_RANK[currentRisk]) {
        impactRisk = targetRisk
        impactReasons = Array.isArray(interfaceChange.reasons) ? [...interfaceChange.reasons] : []
      }
    }
  }
  // The real diff is known now: match its standards against the originally approved basis and decide
  // whether the frozen policy still fits. A first rule match inside the approved configuration and
  // content version is bound to the new candidate; any other change needs the trusted update seam and
  // is refused before a command runs or any state is written.
  if (isTeamDelivery(slice)) {
    const planned = await deliveryPolicyUpdatePlanOf({
      moduleDir,
      module: current,
      slice,
      context,
      scope: Array.isArray(prepared.scope) ? prepared.scope : [],
      design: isPlainObject(slice.design) ? slice.design : null,
      patchFiles: patchFilePaths(prepared.patchStats, prepared.patchRenameOldPaths, prepared.patchDecodedFiles),
      action: 'check',
      expectedRevision: stopRevision + (runNow ? 1 : 0),
      impactRisk
    })
    if (!planned.ok) fail(planned.problem)
    prepared.policyUpdate = planned.update
    prepared.impactRisk = planned.update?.impactRisk ?? ''
    prepared.impactReasons = prepared.impactRisk === '' ? [] : impactReasons
  }
  if (!runNow) {
    // A check with nothing to run still has to record the commands the policy left out (a skipped
    // build/test stage or a path filter), or the report and the evidence readers would never see that
    // they were skipped instead of run.
    const nothingToRun = skipRecordsOf({
      skipped: prepared.verificationSkips ?? [],
      n: prepared.n,
      snapshot: prepared.snapshot?.commit ?? '',
      patchSha256: prepared.patchSha256
    })
    const result = await finishCheck(prepared, {
      context, agent, verifications: nothingToRun, runFailures: [], ran: false
    })
    if (runInBackground && result.ok !== false) {
      const extra = '没有需要后台跑的命令，已在前台完成。'
      return withCrossModule({ ...result, text: `${String(result.text ?? '')}\n${extra}` }, cross)
    }
    return withCrossModule(result, cross)
  }
  // Mark the check as running only after the prepared check is on disk: another action may write the
  // module in the meantime, and that must not be mistaken for a broken check.
  const latest = await readModule(moduleDir)
  if (Number.isInteger(prepared.observedRevision) && latest.revision !== prepared.observedRevision) {
    fail(`${sliceId} 在准备检查后的宿主观察之后、开跑之前模块又变了`
      + `（版本 ${prepared.observedRevision} → ${latest.revision}）：这次没有运行命令、没有占用检查资格，`
      + '也没有生成候选；重新核对记录后再 check')
  }
  const latestSliceForRun = findSlice(latest, sliceId)
  assertSliceUnchanged(latestSliceForRun, slice, prepared.checksLength)
  if (deliveryGuardEnabled) {
    const runChanges = deliveryCheckStateChangesOf(
      deliveryState, deliveryCheckStateOf(latest, latestSliceForRun)
    )
    if (runChanges.length > 0) {
      fail(`${sliceId} 在开跑之前交付状态又变了（${runChanges.join('、')}）：这次没有运行命令、也没有占用检查资格，`
        + '重新核对记录后再 check')
    }
  }
  if (deliveryGate !== null) deliveryGate.assertOf(latest)
  try {
    claimRun(key)
  } catch (error) {
    fail(reasonOf(error))
  }
  // The P4 attribution is re-proved on the server around every command that really runs, not only at
  // the two ends of the check: a changelist, a mapping, an actual owner or an identity that moved
  // between two commands has to stop the remaining commands instead of being restored by a later one
  // and compared equal at the end. A workspace without a strict attribution record is never asked, so
  // the old paths and the two older generations keep exactly the reads they had.
  const aroundCommand = async ({ phase, kind, entry, index }) => {
    try {
      await assertP4PublishHolds({
        p4: prepared.p4,
        workspace: prepared.workspace,
        slice: prepared.slice,
        context,
        original: prepared.module,
        moduleDir
      })
    } catch (error) {
      throw new Error(
        `${sliceId} 第 ${index + 1} 条${kind === 'build' ? '编译' : '测试'}命令「${String(entry?.name ?? '')}」`
        + `${phase === 'before' ? '开跑前' : '跑完后'} P4 归属核对没通过：${reasonOf(error)}`,
        { cause: error }
      )
    }
  }
  const startedAt = currentTime(context)
  if (!runInBackground) {
    try {
      const checkingUpdate = await updateModule(moduleDir, latest.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        target.status = 'checking'
        target.pendingCheck = {
          n: prepared.n, jobId: null, runId, startedAt, fromStatus: prepared.fromStatus, background: false
        }
        return null
      }, withRevertJournalRecheck(
        deliveryGate === null ? {} : deliveryGate.optionsOf(),
        { moduleDir, sliceId, dependencies: true }))
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({
          moduleDir, preModule: latest, postModule: checkingUpdate.module, at: startedAt
        })
      })
      const ran = await runVerifications({
        workspace: prepared.workspace,
        sliceDir: prepared.sliceDir,
        n: prepared.n,
        runId,
        snapshot: prepared.snapshot.commit,
        patchSha256: prepared.patchSha256,
        slice: verificationSlice,
        skipped: prepared.verificationSkips ?? [],
        recordCommandInputs: prepared.recordCommandInputs === true,
        aroundCommand,
        clock: workClockOf(context)
      })
      return withCrossModule(await finishCheck(prepared, {
        context, agent, verifications: ran.verifications, runFailures: ran.failures, ran: true,
        cancelled: ran.cancelled, metricsExecutions: ran.metricsExecutions, logArtifacts: ran.logArtifacts
      }), cross)
    } finally {
      releaseRun(key)
    }
  }
  // Background: the work waits on a gate that opens only after the pending check is written, so the
  // commands can never outrun the state they belong to.
  let open
  const gate = new Promise((resolveGate) => { open = resolveGate })
  const work = async ({ signal, progress }) => {
    if (!(await gate)) return { status: 'failed', detail: '后台检查没能登记' }
    let outcome = null
    try {
      outcome = await (async () => {
        const ran = await runVerifications({
          workspace: prepared.workspace,
          sliceDir: prepared.sliceDir,
          n: prepared.n,
          runId,
          snapshot: prepared.snapshot.commit,
          patchSha256: prepared.patchSha256,
          slice: verificationSlice,
          skipped: prepared.verificationSkips ?? [],
          recordCommandInputs: prepared.recordCommandInputs === true,
          aroundCommand,
          signal,
          progress,
          clock: workClockOf(context)
        })
        // The signal goes on being read inside the write-back: the commands may be done while the
        // evidence is still being written, and a stop in that window has to end as a stop, not as a
        // passing check.
        const result = await finishCheck(prepared, {
          context, agent, verifications: ran.verifications, runFailures: ran.failures, ran: true,
          cancelled: ran.cancelled, signal, metricsExecutions: ran.metricsExecutions, logArtifacts: ran.logArtifacts
        })
        // The job reports the verdict that was really published, not the command history: a run the user
        // stopped is stopped even when the commands themselves finished normally, and a publication whose
        // outcome could not be confirmed is never presented as an ordinary "the check did not pass".
        if (result?.verdict === 'publish-unknown') {
          return { status: 'failed', detail: '检查结果没能确认写回，需要人工看一眼', result: result?.text }
        }
        // The published verdict decides. `ran.cancelled` is only consulted when this run never reached a
        // publish at all - a stop that arrived after the state was written did not change the result.
        if (result?.verdict === 'stopped' || (result?.verdict === undefined && ran.cancelled === true)) {
          return {
            status: 'killed',
            detail: result?.nativeBindingLost === true
              ? '原执行授权在发布前失效，检查未发布通过'
              : '检查被手动停止',
            result: result?.text
          }
        }
        if (result?.verdict === 'passed') return { status: 'completed', detail: '检查通过', result: result?.text }
        if (result?.verdict === 'failed') return { status: 'completed', detail: '检查没通过', result: result?.text }
        // A run that stopped to ask the user is a finished run: the job must not look like a crash, and the
        // text is where the decision the user has to make is written down.
        if (result?.needsUser === true) return { status: 'completed', detail: '检查结束，等你处理', result: result?.text }
        // No result at all means this run did not get far enough to say anything: that is a failure, and it
        // must not be dressed up as a completed check.
        return { status: 'failed', detail: '检查没有得出结论', result: result?.text }
      })()
    } finally {
      releaseRun(key)
      // The occupation belongs to the job's own terminal state: it stays held while the job is only
      // queued or still running, and is released here, after the candidate record or the failure
      // result of this run was written.
      const holdProblem = await writerHoldReleaseProblemOf(hold)
      // A release the authority did not confirm keeps the occupation held. The check verdict already
      // published stays exactly as it is; the job message must say clearly that the write area is still
      // occupied and has to be verified before anyone relies on the release. An exception thrown inside
      // the run is left to propagate (never swallowed, never turned into a check failure).
      if (holdProblem !== '' && outcome !== null) {
        const note = `注意：后台检查的结论已按原结果给出，但共享写区占用未能确认释放（${holdProblem}）；`
          + '这次没有把占用当成已释放，请先核对共享写区占用和现场，再继续下一步。'
        outcome = {
          ...outcome,
          detail: `${String(outcome.detail ?? '')}（共享写区占用仍可能未释放，先核实）`,
          result: `${String(outcome.result ?? '')}${String(outcome.result ?? '') === '' ? '' : '\n'}${note}`,
          writerHold: {
            state: 'held',
            problems: Array.isArray(hold?.problems) ? [...hold.problems] : [holdProblem],
            occupation: hold?.occupation ?? null
          }
        }
      }
    }
    return outcome
  }
  let jobId
  try {
    jobId = startCheckJob({
      jobs: context.jobs,
      owner: String(context.exec?.agent?.id ?? agent?.id ?? ''),
      label: `${sliceId} 第 ${prepared.n} 次检查`,
      work
    })
  } catch (error) {
    releaseRun(key)
    fail(`后台任务没起来（${reasonOf(error)}）；不带 run_in_background 再调用会在前台运行`)
  }
  try {
    const checkingUpdate = await updateModule(moduleDir, latest.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.status = 'checking'
      target.pendingCheck = {
        n: prepared.n, jobId, runId, startedAt, fromStatus: prepared.fromStatus, background: true
      }
      return null
    }, withRevertJournalRecheck(
      deliveryGate === null ? {} : deliveryGate.optionsOf(),
      { moduleDir, sliceId, dependencies: true }))
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({
        moduleDir, preModule: latest, postModule: checkingUpdate.module, at: startedAt
      })
    })
    // From here on the run's terminal state is the job's: the wrapper must not release the occupation
    // when it returns the job id.
    if (hold !== null) hold.deferred = true
    open(true)
  } catch (error) {
    open(false)
    releaseRun(key)
    throw error
  }
  return withCrossModule({
    ok: true,
    action: 'check',
    background: true,
    jobId,
    handoff: null,
    text: `第 ${prepared.n} 次检查的机器检查已通过，编译和测试在后台跑（任务 ${jobId}）。跑完会自动通知你结果；期间不要让 Tasker 再改文件。`
  }, cross)
}

/**
 * Patch statistics of one check, read through the shared anchored reader: the digest that decides
 * whether the bytes belong to this check is the one the module published, so a missing or replaced
 * patch stops the report instead of being shown as "nothing changed".
 * @param view - the `checkViewOf` result of the check
 * @param options - `{ sliceId, status }` for the message
 * @returns the parsed statistics, or null for old data that really has no patch
 * @throws when the patch is expected and cannot be used
 */
async function readPatchFor(view, { sliceId, status, checkFilePath } = {}) {
  return readVerifiedPatch({ sliceId, status, view, checkFilePath })
}

/**
 * The real file paths of the latest check, read through the same anchored patch record report uses.
 * @param options - `{ moduleDir, slice, sliceId }`
 * @returns `{ ok: true, files }` or `{ ok: false, problem }`
 */
export async function lastCheckPatchFilesOf({ moduleDir, slice, sliceId }) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(last)) return { ok: false, problem: '没有最后一次检查记录' }
  try {
    const readRecord = await readCheckRecord({
      sliceDir: sliceDirOf(moduleDir, sliceId), check: last, index: checks.length - 1,
      sliceId, status: slice.status
    })
    const view = checkViewOf(slice, last, readRecord.record)
    const patch = await readPatchFor(view, { sliceId, status: slice.status, checkFilePath: readRecord.path })
    const decodedPaths = decodedPatchPathsOf(patch?.latin1 ?? '')
    const files = patchFilePaths(
      patch?.patchStats,
      decodedPaths.renames.map((pair) => String(pair?.from ?? '').replace(/\\/g, '/').replace(/^\.\//, '')).filter((path) => path !== ''),
      decodedPaths.files
    )
    return { ok: true, files }
  } catch (error) {
    return { ok: false, problem: reasonOf(error).replace(PREFIX, '') }
  }
}

/**
 * The complete machine diff files of the archived check that froze the current candidate.
 *
 * The frozen mapping was resolved against the complete machine diff of the check that froze the
 * candidate, not against whichever entry happens to be last in `checks`: a read-only check (a skipped
 * check or a check without baseline) can be appended while the old candidate stays frozen, and its
 * snapshot/diff or absent patch says nothing about the candidate. The source is therefore the last
 * passed machine check, whose snapshot has to equal the candidate's own `snapshotId`, and its record,
 * patch and anchors are verified through the same server-side identities every other check reader uses.
 * A missing or replaced record/patch, a candidate snapshot that does not match that archived check, or
 * an empty complete diff is refused with the recovery direction instead of falling back to `checks` last
 * entry.
 * @param options - `{ moduleDir, slice, sliceId }`
 * @returns `{ ok: true, files: string[] | null }` (null when the Slice has no frozen candidate) or
 *   `{ ok: false, problem }`
 */
export async function frozenCandidatePatchFilesOf({ moduleDir, slice, sliceId }) {
  const candidate = deliveryCandidateOf(slice)
  if (!isTeamDelivery(slice) || candidate === null) return { ok: true, files: null }
  const snapshotId = textOf(candidate?.snapshotId)
  if (snapshotId === '') {
    return {
      ok: false,
      problem: '冻结候选没有记下快照编号（snapshotId），不能确认它对应哪一次已归档的机器检查；'
        + '原候选不能继续沿用，先重新 check 重新冻结候选'
    }
  }
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const passed = []
  for (let index = 0; index < checks.length; index += 1) {
    const check = checks[index]
    if (!isPlainObject(check) || check.passed !== true || check.skipped === true || check.unbased === true) continue
    passed.push({ check, index })
  }
  if (passed.length === 0) {
    return {
      ok: false,
      problem: `冻结候选的快照 ${snapshotId.slice(0, 12)} 在 checks 里找不到对应的已归档机器检查（通过并记下真实差异的那一次）：`
        + '不能拿最后一次检查、跳检或只读收集的记录冒充冻结候选的完整机器差异；原候选不能继续沿用，先重新 check 重新冻结候选'
        + '（原检查记录或 patch 缺失、被换过的话，先按原记录恢复后再试）'
    }
  }
  const chosen = passed[passed.length - 1]
  const n = Number.isInteger(chosen.check?.n) ? chosen.check.n : '?'
  const chosenCommit = textOf(chosen.check?.commit)
  if (chosenCommit !== snapshotId) {
    return {
      ok: false,
      problem: `冻结候选的快照 ${snapshotId.slice(0, 12)} 和最近一次通过的机器检查（第 ${n} 次，快照 ${chosenCommit === '' ? '没记下' : chosenCommit.slice(0, 12)}）对不上：`
        + '分不清哪一次机器检查真正冻结了这个候选，不能拿别的检查或跳检记录顶替；原候选不能继续沿用，先重新 check 重新冻结候选'
        + '（原检查记录或 patch 缺失、被换过的话，先按原记录恢复后再试）'
    }
  }
  try {
    const readRecord = await readCheckRecord({
      sliceDir: sliceDirOf(moduleDir, sliceId), check: chosen.check, index: chosen.index,
      sliceId, status: slice.status
    })
    const view = checkViewOf(slice, chosen.check, readRecord.record)
    const patch = await readPatchFor(view, { sliceId, status: slice.status, checkFilePath: readRecord.path })
    const files = (Array.isArray(patch?.patchStats?.files) ? patch.patchStats.files : [])
      .map((file) => String(file?.path ?? ''))
      .filter((file) => file !== '')
    if (files.length === 0) {
      return {
        ok: false,
        problem: `冻结候选对应的第 ${n} 次机器检查没有可核对的真实改动文件（完整机器差异缺失或为空）：`
          + '不能核对原批准映射；原候选不能继续沿用，先重新 check 重新冻结候选'
          + '（原检查记录或 patch 缺失、被换过的话，先按原记录恢复后再试）'
      }
    }
    return { ok: true, files }
  } catch (error) {
    return {
      ok: false,
      problem: `冻结候选对应的第 ${n} 次机器检查（快照 ${snapshotId.slice(0, 12)}）读不出来或对不上：${reasonOf(error).replace(PREFIX, '')}`
    }
  }
}

/**
 * The gaps between what a delivery promised at its start and what its records really carry now.
 *
 * The module is the source of the facts, and the comparison is done again instead of being remembered:
 * the command configuration and the environment a candidate was frozen in are recomputed here, so a
 * candidate checked under commands that have since changed is not presented as this check's work. The
 * work tree itself is only compared when the caller asks for it, because reporting reads the records and
 * accepting has to prove the tree as well.
 * @param options - `{ moduleDir, module, slice, sliceId, context, checkTree }`
 * @returns `{ gaps, notes, items }`: the sentences that stop a report or an acceptance, the sentences the
 *   report has to show without presenting them as a failure, and the same gaps sorted into the bucket a
 *   reader has to see each one under (`items` is `[{ kind, text }]`, never a pass)
 */
async function deliveryGapsOf({ moduleDir, module, slice, sliceId, context, checkTree = false }) {
  const gaps = []
  const items = []
  const add = (kind, text) => {
    gaps.push(text)
    items.push({ kind, text })
  }
  for (const blocker of deliveryBlockers(slice)) add(finalGapKindOf(blocker), blocker)
  const notes = deliveryNotes(slice)
  const policy = deliveryPolicyOf(slice)
  const candidate = deliveryCandidateOf(slice)
  // Per-area evidence for a module that is not pure Git. The check froze the evidence beside the
  // candidate; every later final re-verification (report, acceptance, review render, ending a Slice)
  // recomputes it live and compares the same-version digest. A P4 area whose identity, mapping, CL,
  // opened ownership or attribution changed - or a P4 area that is no longer qualified at all - is a gap:
  // the report or the acceptance is never written as a pure-Git pass on the old record.
  let workspaces = null
  if (isTeamDelivery(slice) && workspaceAreasOf(module).kind !== 'git-only') {
    try {
      const live = await workspaceEvidenceOf({
        module, slice, context, moduleDir, at: currentTime(context)
      })
      workspaces = live
      const recordedWorkspaces = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2.workspaces ?? null : null
      if (candidate === null && !isPlainObject(recordedWorkspaces)) {
        // A report written from material only (a skipped check or a Slice without a baseline) has no
        // frozen candidate to bind a same-version record to. The live per-area qualification is still
        // enforced - an unqualified P4 area refuses the report - but the absence of a candidate-bound
        // record is stated as a note instead of being invented or treated as a pass.
        for (const problem of live.problems) add(finalGapKindOf(problem), problem)
        if (live.ok === true && live.problems.length === 0) {
          notes.push('这一片没有冻结候选（检查被跳过或无基线）：逐区证据只现场核对了各区的资格与归属，'
            + '没有与候选同版的证据摘要。')
        }
      } else {
        const workspaceProblems = workspaceEvidenceProblemsOf({ recorded: recordedWorkspaces, live, sliceId })
        for (const problem of workspaceProblems) add(finalGapKindOf(problem), problem)
      }
    } catch (error) {
      add('missing', `含 P4 的项目逐区证据现场复核失败（${reasonOf(error).replace(PREFIX, '')}）：`
        + '不能按纯 Git 放行，先重新 check')
    }
  }
  // A candidate is never handed on for report or acceptance while a writer could still change the work
  // area: the same trusted stop evidence the check uses has to prove every possible writer stopped.
  if (isTeamDelivery(slice)) {
    const stop = await writerStopCheckOf({
      module, moduleDir, sliceId, hostEvidence: context?.deliveryWriteEvidence,
      now: currentTime(context),
      ...(await writerGateSeamOf(context, { moduleDir, module, slice, sliceId, phase: 'candidate' }))
    })
    if (stop.ok !== true) {
      const why = Array.isArray(stop.problems) && stop.problems.length > 0
        ? stop.problems.join('；')
        : '可信宿主没有证明工作区里的写者都已经停写'
      // "Not proven stopped" is an unanswered question, never a proven failure and never a pass.
      add('missing', `候选要用于报告或验收前，工作区里的写者必须先停：${why}${stop.notCovered ? `；${stop.notCovered}` : ''}`)
    } else if (stop.needed === true && stop.notCovered !== '') {
      notes.push(stop.notCovered)
    }
  }
  if (policy !== null && candidate !== null) {
    const workspace = workspaceOf(module, slice)
    try {
      const verification = await verificationInputDigestOf(workspace)
      if (verification.reliable !== true || verification.digest !== candidate.verificationDigest) {
        add('stale', '命令配置或它们声明的输入在检查之后变了：候选作废，重新 check')
      }
    } catch (error) {
      add('missing', `验证输入复核不了（${reasonOf(error)}）`)
    }
    if (candidate.environmentDigest !== deliveryEnvironmentDigestOf(workspace.root)) {
      add('stale', '检查时的运行环境变了：候选作废，重新 check')
    }
    if (deliveryPolicyShapeOf(policy) === 'new' && candidate.policyId === policy.policyId) {
      const patch = await lastCheckPatchFilesOf({ moduleDir, slice, sliceId })
      if (!patch.ok) {
        add('missing', `冻结规则的命中复核不了最后一次检查的真实差异（${patch.problem}）：原候选不能继续沿用，先重新 check`)
      } else {
        const verification = await policyRuleVerificationOf({
          policy,
          profiles: effectiveCodeProfiles(context?.config),
          pluginRoot: typeof context?.pluginRoot === 'string' ? context.pluginRoot : '',
          scope: Array.isArray(slice.scope) ? slice.scope : [],
          patchFiles: patch.files,
          focus: typeof slice?.focus === 'string' ? slice.focus : ''
        })
        if (!verification.ok) {
          for (const gap of verification.gaps) add(finalGapKindOf(gap), gap)
        }
      }
    }
  }
  if (checkTree) {
    try {
      await assertTreeMatchesLastCheck(moduleDir, module, slice, context)
    } catch (error) {
      if (error?.code === TREE_MOVED_CODE) {
        add('stale', `${sliceId} 在检查之后工作区又变了：现场和候选对不上，不能验收`)
      } else {
        const text = reasonOf(error).replace(PREFIX, '')
        add(finalGapKindOf(text), text)
      }
    }
  }
  return { gaps, notes, items, workspaces }
}

/**
 * Anchor table that sorts one gap sentence into the bucket a reader has to see it under.
 *
 * A proven failure must never be printed as "missing evidence", so the buckets are tried in order and
 * the first match wins. An unknown sentence falls into the unverified bucket, which is the direction
 * that never turns a fact into a pass. The table only decides where a sentence is printed: every
 * sentence still stops the report or the acceptance.
 */
const FINAL_GAP_ANCHORS = Object.freeze([
  ['hard', ['没有通过', '超阈', '硬失败', '失败实跑', '被替换', '已删除', '被删掉', '没有生效的项目授权']],
  ['skipped', ['被跳过', '跳过的', '没有判定通过']],
  ['stale', ['检查之后', '不是最后一次检查', '不是按现在的开工政策', '候选作废', '现场和候选对不上', '过期']],
  ['unresolved', ['未收口', '没有解决', '没有取舍', '还没有闭环', '未决', '需要用户决定', '不能当成已取舍']],
  ['missing', ['没有跑', '没有独立审查证据', '还缺', '还没有检查记录', '候选还没有冻结', '读不出来', '复核不了', '找不到', '没有可用的']]
])

/**
 * The bucket one gap sentence is printed under.
 * @param text - one gap sentence
 * @returns `'hard' | 'skipped' | 'stale' | 'unresolved' | 'missing'`
 */
function finalGapKindOf(text) {
  const value = typeof text === 'string' ? text : ''
  for (const [kind, anchors] of FINAL_GAP_ANCHORS) {
    if (anchors.some((anchor) => value.includes(anchor))) return kind
  }
  return 'missing'
}

/**
 * Re-read the originals this candidate really needs, at the scene, right now.
 *
 * The record-level rules (`deliveryBlockers`) only say that a required evidence entry exists; they never
 * touch a byte. This is the second, independent consumption point, and it is asked per original type:
 * an independent-review original is re-read through the same received-original path the review entries
 * always used (`reviewPath` + the review record's own fingerprint), while a controlled measurement
 * original - the only kind that carries a `registration` - is re-verified through the receiver's
 * `reverifyOriginalEvidence`, and the bytes it hands back are compared with the archived ones. A deleted
 * or replaced original therefore stops the write instead of being quoted from an old record. The archive
 * itself, the measurement and the strong-review qualification are not re-implemented here. A missing or
 * replaced original is something to supply again, never a proven performance failure and never a pass.
 * @param options - `{ moduleDir, slice, sliceId }`
 * @returns `{ problems }`; `problems` is `[{ kind, text }]`, empty when every needed original is proved
 */
async function deliveryOriginalsReverifyOf({ moduleDir, slice, sliceId }) {
  const problems = []
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null) return { problems }
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return { problems }
  const required = (Array.isArray(policy.requirements?.evidence) ? policy.requirements.evidence : [])
    .map((kind) => textOf(kind))
    .filter((kind) => kind !== '')
  // A frozen requirement is spelled either as a plain kind (`independent-review`) or as one external
  // run (`external:<kind>:<name>`). An entry's own `kind` alone can never answer the external spelling,
  // so a required external run whose entry carries no registered original used to slip past this
  // scene re-read. Both spellings are matched here, and the entry has to name the very requirement it
  // claims - an original of another run or another candidate is never bound in its place.
  const requiredExternals = new Set(required.filter((kind) => kind.startsWith('external:')))
  const requiredKinds = new Set(required.filter((kind) => !kind.startsWith('external:')))
  const entryRequirementOf = (entry) => {
    const spelled = textOf(entry.requirement)
    if (spelled !== '') return spelled
    const kind = textOf(entry.kind)
    const name = textOf(entry.name)
    return name === '' ? kind : `external:${kind}:${name}`
  }
  const isRequiredEntry = (entry) => {
    const kind = textOf(entry.kind)
    if (requiredKinds.has(kind)) return true
    return requiredExternals.has(entryRequirementOf(entry))
  }
  const entries = (Array.isArray(slice.deliveryV2?.evidence) ? slice.deliveryV2.evidence : [])
    .filter((entry) => isPlainObject(entry) && textOf(entry.candidateId) === textOf(candidate.candidateId))
  // A required kind without any entry is already a record blocker; what is looked at here is the
  // original behind the entries that do exist.
  const measured = entries.filter((entry) => isPlainObject(entry.registration))
  let reverify = null
  if (measured.length > 0) {
    try {
      const receiver = await import('./delivery-evidence-v2.js')
      reverify = typeof receiver?.reverifyOriginalEvidence === 'function' ? receiver.reverifyOriginalEvidence : null
    } catch {
      reverify = null
    }
  }
  for (const entry of entries) {
    const label = textOf(entry.kind) || '证据'
    // The review original keeps the received-original path it always had; a controlled measurement
    // original is the only one that goes through the receiver.
    if (textOf(entry.kind) === 'independent-review') {
      problems.push(...await reviewOriginalProblemsOf({ slice, entry, sliceId }))
      continue
    }
    if (!isPlainObject(entry.registration)) {
      if (!isRequiredEntry(entry)) continue
      problems.push({
        kind: 'missing',
        text: `${sliceId} 的必需证据「${entryRequirementOf(entry) || label}」没有登记可复核的受信原件（registration）：现场重读不了它，待补证后再报告或验收`
      })
      continue
    }
    if (reverify === null) {
      problems.push({
        kind: 'missing',
        text: `${sliceId} 的受控编测原件「${label}」没法现场复核：当前没有接入原件复核接口（delivery-evidence-v2.js 的 reverifyOriginalEvidence）；`
          + '缺口只出说明，不能把这一片写成已交付'
      })
      continue
    }
    let answer = null
    try {
      answer = await reverify({ moduleDir, sliceId, entry, registration: entry.registration })
    } catch (error) {
      problems.push({
        kind: 'missing',
        text: `${sliceId} 的必需原件「${label}」现场复核没跑成（${reasonOf(error).replace(PREFIX, '')}）`
      })
      continue
    }
    if (!isPlainObject(answer) || answer.ok !== true) {
      const why = Array.isArray(answer?.problems) && answer.problems.length > 0
        ? answer.problems.join('；')
        : '复核没有给出通过结论'
      problems.push({
        kind: 'missing',
        text: `${sliceId} 的受控编测原件「${label}」现场复核没有通过：${why}；原件读不出来或被换过都要补证，不能放行`
      })
      continue
    }
    const files = Array.isArray(answer.files) ? answer.files : []
    if (files.length === 0) {
      problems.push({
        kind: 'missing',
        text: `${sliceId} 的受控编测原件「${label}」复核没有交回任何现核字节：不能证明现场读到的就是登记的那一份，待补证`
      })
      continue
    }
    for (const file of files) {
      const current = file?.buffer
      const archived = file?.archiveBuffer
      if (!Buffer.isBuffer(current) || !Buffer.isBuffer(archived)) {
        problems.push({
          kind: 'missing',
          text: `${sliceId} 的受控编测原件「${label}」复核交回的记录缺现核字节或归档字节：不能证明原件现在仍有效，待补证`
        })
        continue
      }
      if (Buffer.compare(current, archived) !== 0) {
        problems.push({
          kind: 'missing',
          text: `${sliceId} 的受控编测原件「${label}」现场重读的字节和归档字节不一致：原件被换过，待补证后再报告或验收`
        })
        continue
      }
      const recorded = textOf(entry.registration?.sha256)
      if (/^[0-9a-fA-F]{64}$/.test(recorded)) {
        const digest = createHash('sha256').update(current).digest('hex')
        if (digest !== recorded.toLowerCase()) {
          problems.push({
            kind: 'missing',
            text: `${sliceId} 的受控编测原件「${label}」现场重读的指纹和登记的指纹不一致：原件被换过，待补证后再报告或验收`
          })
        }
      }
    }
  }
  return { problems }
}

/**
 * The bytes of one registered original, read without ever passing through a link.
 *
 * The final check re-reads an original that a record names by path, so the path itself has to be the
 * real node chain: every node from the file up to the root is looked at with `lstat`, and a link
 * anywhere on the chain - an intermediate directory or the final segment - refuses the read instead of
 * quietly following it to whatever it points at. A final node that is not a regular file refuses too.
 * @param filePath - the recorded path of the original
 * @returns `{ ok: true, bytes }`, or `{ ok: false, reason: 'missing' | 'link' | 'not-file', node }`
 */
async function linkFreeFileBytesOf(filePath) {
  const absolute = resolve(String(filePath ?? ''))
  const chain = []
  let current = absolute
  for (;;) {
    chain.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const node of chain) {
    const info = await lstat(node).catch(() => null)
    if (info === null) return { ok: false, reason: 'missing', node }
    if (info.isSymbolicLink()) return { ok: false, reason: 'link', node }
  }
  const info = await lstat(absolute).catch(() => null)
  if (info === null) return { ok: false, reason: 'missing', node: absolute }
  if (!info.isFile()) return { ok: false, reason: 'not-file', node: absolute }
  return { ok: true, bytes: await readFile(absolute) }
}

/**
 * Re-read the received review original one independent-review evidence entry stands for.
 *
 * The review record is the one the entry names by path, and the file behind it has to still carry the
 * fingerprint the module recorded when it was received: a deleted review file or one that was swapped
 * afterwards must not be quoted from the record alone. The path is walked without following a link, and
 * a record that carries no fingerprint at all proves nothing, so both are gaps instead of passes.
 * Nothing about the receipt itself is re-implemented here; this only reads the bytes that record points at.
 * @param options - `{ slice, entry, sliceId }`
 * @returns `[{ kind, text }]`, empty when the original is still the one that was received
 */
async function reviewOriginalProblemsOf({ slice, entry, sliceId }) {
  const problems = []
  const path = textOf(entry.reviewPath)
  if (path === '') {
    problems.push({
      kind: 'missing',
      text: `${sliceId} 的独立审查证据没有记下审查原件的位置（reviewPath）：现场重读不了它，待补证后再报告或验收`
    })
    return problems
  }
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  const review = reviews.find((item) => isPlainObject(item)
    && textOf(item.resultPath) === path
    && item.ingestedAt !== null && item.ingestedAt !== undefined
    && item.invalidated !== true && item.skipped !== true) ?? null
  if (review === null) {
    problems.push({
      kind: 'missing',
      text: `${sliceId} 的独立审查原件 ${path} 在模块记录里找不到对应的已收审查：不能证明这份原件还在，待补证`
    })
    return problems
  }
  const recordedFull = textOf(review.resultSha256).toLowerCase()
  const recorded12 = textOf(review.resultSha12) || textOf(entry.reviewSha12)
  if (recordedFull === '' && recorded12 === '') {
    problems.push({
      kind: 'missing',
      text: `${sliceId} 的独立审查原件 ${path} 在模块记录里没有登记任何可核指纹（resultSha256 和 resultSha12 都没有）：`
        + '不能证明现场读到的就是收下的那一份，待补证后再报告或验收'
    })
    return problems
  }
  const read = await linkFreeFileBytesOf(path)
  if (read.ok !== true) {
    const why = read.reason === 'link'
      ? `路径上有链接（${read.node}）：不能顺着链接去读别处的字节`
      : (read.reason === 'not-file' ? `${read.node} 不是普通文件` : `${read.node} 读不到了`)
    problems.push({
      kind: 'missing',
      text: `${sliceId} 的独立审查原件现场重读没通过（${why}）：${path}；缺件只出说明，不能当成已核对`
    })
    return problems
  }
  const digest = createHash('sha256').update(read.bytes).digest('hex')
  if (recordedFull !== '' && digest !== recordedFull) {
    problems.push({
      kind: 'missing',
      text: `${sliceId} 的独立审查原件和登记的指纹不一致（${path}）：原件被换过，待补证后再报告或验收`
    })
    return problems
  }
  if (recordedFull === '' && recorded12 !== '' && digest.slice(0, 12) !== recorded12) {
    problems.push({
      kind: 'missing',
      text: `${sliceId} 的独立审查原件和登记的指纹不一致（${path}）：原件被换过，待补证后再报告或验收`
    })
  }
  return problems
}

/**
 * The last re-verification before a report, an acceptance, or a skip that would end the Slice.
 *
 * It reuses the existing gap computation (stopped writers, command/environment version, frozen policy
 * rules, work tree) instead of building a second state machine, and adds the two things only this
 * moment can prove: the project authorization of this very call, and the registered originals as they
 * are on disk right now. The answer is judged from the records, never from a status string, and it never
 * upgrades anything: a gap only produces an explanation. An old-protocol Slice is left exactly as it was.
 * @param options - `{ moduleDir, module, slice, sliceId, context, checkTree }`
 * @returns `{ applies, gaps, notes, items, gate }`; `gate` is the local synchronous write gate of this
 *   call's project authorization, or null when this Slice never selected a controlled channel
 */
export async function deliveryFinalCheckOf({ moduleDir, module, slice, sliceId, context, checkTree = true }) {
  if (!isTeamDelivery(slice) && deliveryProblemOf(slice) === null) {
    return { applies: false, gaps: [], notes: [], items: [], gate: null }
  }
  const base = await deliveryGapsOf({ moduleDir, module, slice, sliceId, context, checkTree })
  const gaps = [...base.gaps]
  const notes = [...base.notes]
  const items = [...base.items]
  const add = (kind, text) => {
    gaps.push(text)
    items.push({ kind, text })
  }
  // A delivery is only as intact as the dependencies it was built on. The advancing actions have always
  // asked this at the tool entrance; a report, an acceptance and a skip that would end the Slice are the
  // last writes of that chain, so the same shared rule is asked again here, on the record this call is
  // about to publish. A dependency whose revert did not finish is not an intact delivery whatever its
  // status still says, and a recorded waiver is a decision about waiting, not about that incident. A
  // delivered dependency that can no longer be re-proved on the server is not one either; the work tree
  // of the dependency is deliberately not compared, because this Slice may already carry its own
  // legitimate changes. Nothing is written here: a gap is an explanation, never an acceptance.
  const dependencyProblem = dispatchDependencyProblemOf(module, sliceId)
  if (dependencyProblem !== null) add(finalGapKindOf(dependencyProblem), dependencyProblem)
  try {
    await assertDispatchDependenciesIntact(moduleDir, module, sliceId, context)
  } catch (error) {
    const text = String(error?.message ?? error).replace(PREFIX, '')
    add(finalGapKindOf(text), text)
  }
  // The project authorization is only a question for a Slice that really selected a controlled channel:
  // the isolated exercise and every old-protocol Slice keep the behaviour they always had, and saying so
  // out loud is not the same as saying the authorization was checked.
  let gate = null
  const controlled = formalDeliveryOn(context) || isFormalBuiltinSlice(slice) || deliveryChannelFixedOf(slice)
  if (controlled) {
    const grant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
    if (grant.problem !== '') {
      // An authorization that was taken back is a proven refusal; one the host cannot answer is missing.
      const unknown = grant.problem.includes('宿主没有提供按项目核对生效授权的判据')
      add(unknown ? 'missing' : 'hard', `${sliceId} 报告或验收前必须再核一次项目授权：${grant.problem}`)
    } else if (grant.gate === null) {
      add('missing', `${sliceId} 报告或验收前必须再核一次项目授权，但当前工具实例没有拿到可用于写回的授权闸`)
    } else {
      gate = grant.gate
    }
  } else {
    notes.push(`${sliceId} 没有选过受控通道：这次不核对项目授权（沿用原有行为，不等于已核对）`)
  }
  // The frozen policy, candidate and check only describe the effective decisions they were frozen under.
  // A business decision that lands after the real review changes what this Slice has to satisfy, so the
  // old candidate may not be reported, accepted or ended on; a fresh `check` re-resolves the policy and
  // re-freezes the candidate, and the review has to be taken again on that candidate. The consent ledger
  // and another Slice's decisions never enter this projection, and an old-protocol Slice never gets here.
  const decisionDrift = policyEffectiveDecisionProblemOf({ module, slice })
  if (decisionDrift !== '') {
    add('stale', `${sliceId} 报告、验收或结束前，生效业务决定已经变了，旧候选不能继续沿用：${decisionDrift}`)
  }
  const originals = await deliveryOriginalsReverifyOf({ moduleDir, slice, sliceId })
  for (const problem of originals.problems) add(problem.kind, problem.text)
  return { applies: true, gaps, notes, items, gate, workspaces: base.workspaces ?? null }
}

/**
 * The `updateModule` options of a final write: every project-authorization gate is asked inside the lock
 * before anything is staged and again in the last synchronous interval before the replacement, and the
 * caller's own last evidence check runs per publish attempt.
 *
 * `gate.optionsOf` only forwards `beforeCommit` and `select`, so the caller's `beforeSelect` is composed
 * here instead of being handed to the gate. The gate assertions always run first: a refusal must never
 * leave an artifact behind.
 * @param options - `{ gates, beforeCommit, beforeSelect }`
 * @returns options for `updateModule`
 */
export function finalWriteOptionsOf({ gates = [], beforeCommit = null, beforeSelect = null } = {}) {
  const asserts = gates
    .filter((gate) => gate !== null && typeof gate?.assertOf === 'function')
    .map((gate) => gate.assertOf)
  const options = {}
  if (asserts.length > 0 || typeof beforeCommit === 'function') {
    options.beforeCommit = async (draft, info = {}) => {
      for (const assert of asserts) assert(info?.original ?? null)
      if (typeof beforeCommit === 'function') await beforeCommit(draft, info)
    }
  }
  if (asserts.length > 0) {
    options.select = (selection = {}) => {
      for (const assert of asserts) assert(selection?.original ?? null)
      return 0
    }
  }
  if (typeof beforeSelect === 'function') options.beforeSelect = beforeSelect
  return options
}

/** The exact bytes `writeHumanReviewPatch` writes for one prepared human patch. */
function humanPatchBytesOf(prepared) {
  const bytes = prepared?.bytes
  return Buffer.isBuffer(bytes) || bytes instanceof Uint8Array
    ? Buffer.from(bytes)
    : Buffer.from(String(prepared?.text ?? ''), 'utf8')
}

/** Whether two artifact byte strings are the very same bytes. */
function sameArtifactBytes(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right)
}

/**
 * The state one artifact path is in before this call writes anything.
 *
 * Only "nothing is there" and "an ordinary readable file" are states a report may publish over: a link
 * (dangling or not), anything that is not a regular file and a file that cannot be read are refused
 * before a single byte is written, because neither the old content nor what would replace it can be
 * accounted for.
 * @param path - absolute path of the artifact
 * @returns `{ state, bytes }` with `state` `'missing'` or `'file'`
 * @throws when the path holds something this call may neither replace nor remove
 */
async function reportArtifactStateOf(path) {
  const state = await taskBookPathStateOf(path)
  if (state.state === 'missing' || state.state === 'file') return state
  const what = {
    'dangling-link': '一个指向不存在目标的符号链接',
    link: '一个指向别处的符号链接',
    other: '一个不是普通文件的条目（目录、设备或管道）',
    unreadable: `一个读不出来的条目（${state.problem ?? '未知错误'}）`
  }[state.state] ?? '一个认不出来的条目'
  fail(`${path} 现在是${what}，既不是「不存在」也不是普通旧文件：这次没有写报告，也没有动人审补丁；`
    + '请先人工核对这个路径现在由谁在用、把它换成一个普通文件之后，再重新出报告')
}

/**
 * One artifact a report publishes, staged so that it only ever replaces the file this call read and
 * can put that file back when the state write it belongs to is refused.
 *
 * `capture()` reads what the path holds right now and refuses every other state before anything is
 * written. `publish()` replaces the path with this call's own bytes, and only over exactly what
 * `capture()` read: a file another session put there in the meantime is never overwritten, and a second
 * `publish()` (a retried write) only re-proves that the path still holds this call's bytes.
 * `restore()` undoes this call's own publication and nothing else: an unknown write result, a lost
 * lock, a module version that moved on and a file another writer replaced are all left untouched,
 * with a note asking a person to look. The old bytes are staged before the slow verification, so the
 * restore itself is one synchronous rename or removal right after the last synchronous checks.
 * @param options - `{ label, path, next, write }`; `next` is the exact bytes `write()` publishes
 * @returns `{ capture, publish, restore }`
 */
function stagedReportArtifactOf({ label, path, next, write }) {
  const state = { previous: null, published: false }
  const note = (why) => ({ restored: false, note: `${label} ${path} 没有自动恢复（${why}）；请人工核对` })
  return {
    async capture() {
      state.previous = await reportArtifactStateOf(path)
    },
    async publish() {
      if (state.previous === null) throw new Error(`${PREFIX}${label} ${path} 没有先读就写：插件内部顺序错了`)
      const now = await reportArtifactStateOf(path)
      const mine = state.published
        ? now.state === 'file' && sameArtifactBytes(now.bytes, next)
        : (now.state === 'missing'
          ? state.previous.state === 'missing'
          : now.state === 'file' && state.previous.state === 'file'
            && sameArtifactBytes(now.bytes, state.previous.bytes))
      if (!mine) {
        fail(`${label} ${path} 在这次读完之后被别的会话换过：这次没有覆盖别人的文件，也没有改状态；先人工核对再继续`)
      }
      if (state.published) return
      // The publication is this call's own from here on: a restore only ever undoes what really holds
      // these bytes, so a write that failed half way is never mistaken for a file somebody else owns.
      state.published = true
      await write()
    },
    async restore({ moduleDir, original, outcome, lockHeld, lockHeldNow }) {
      if (state.published !== true) return null
      if (outcome !== 'not-committed') return note('状态写入结果说不准，不能确认没有提交')
      if (lockHeld !== true) return note('已经失去模块锁，不能安全恢复')
      if (!isPlainObject(original) || !Number.isInteger(original.revision)) return note('无法确认这次写入的是哪一版')
      let staged = null
      if (state.previous.state === 'file') {
        try {
          staged = await prepareTextFile(path, state.previous.bytes.toString('latin1'), 'latin1')
        } catch (error) {
          return note(`没法准备要恢复的旧内容（${error?.code ?? error?.message ?? '未知错误'}）`)
        }
      }
      const abandon = () => {
        if (staged !== null) {
          discardPreparedFile(staged)
          staged = null
        }
      }
      let live = null
      try {
        live = await readModule(moduleDir)
      } catch {
        live = null
      }
      if (live === null || live.revision !== original.revision) {
        abandon()
        return note('锁内当前模块已不是这次写入的那一版')
      }
      const now = await taskBookPathStateOf(path)
      if (now.state !== 'file' || !sameArtifactBytes(now.bytes, next)) {
        abandon()
        return note('路径上已经不是本次写入的那一份，保留当前内容')
      }
      if (typeof lockHeldNow !== 'function' || lockHeldNow() !== true) {
        abandon()
        return note('收尾前模块锁已经不是本次持有的那一代，保留当前内容')
      }
      // Everything that awaited is done: the last look at the path and at the module version is
      // synchronous, and the rename or the removal follows in the same tick.
      let info = null
      let currentBytes = null
      try {
        info = lstatSync(path)
        currentBytes = readFileSync(path)
      } catch (error) {
        abandon()
        return note(`收尾前读不到路径（${error?.code ?? error?.message ?? '未知错误'}），保留当前内容`)
      }
      if (info.isSymbolicLink() || !info.isFile() || !sameArtifactBytes(currentBytes, next)) {
        abandon()
        return note('收尾前路径上已经不是本次写入的那一份，保留当前内容')
      }
      let moduleNow = null
      try {
        moduleNow = JSON.parse(readFileSync(join(moduleDir, MODULE_FILE), 'utf8'))
      } catch {
        moduleNow = null
      }
      if (moduleNow === null || moduleNow.revision !== original.revision) {
        abandon()
        return note('收尾前锁内模块已不是这次写入的那一版，保留当前内容')
      }
      try {
        if (staged !== null) {
          renameSync(staged, path)
          staged = null
          state.published = false
          return { restored: true, note: `${label} ${path} 已经逐字恢复成这次出报告之前的内容` }
        }
        unlinkSync(path)
        state.published = false
        return { restored: true, note: `${label} ${path} 是这次出报告新建的，拒绝后已移除` }
      } catch (error) {
        abandon()
        return note(`恢复失败（${error?.code ?? error?.message ?? '未知错误'}）`)
      }
    }
  }
}

/**
 * Action `report`: make sure the work tree still matches the last check, then write the report.
 * @param params - `{ moduleDir, sliceId }`
 * @param context - action context
 * @returns the report path and any jargon warnings
 */
export async function report(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'report', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  const mode = modeOf(current, slice)
  const skips = skipHistory(current, slice)
  // A Slice whose review was skipped is reported from `report-ready`; a missing review is then a
  // recorded fact the report states, not a reason to refuse. Nothing here is ever presented as a pass.
  const reportReady = slice.status === 'report-ready'
  if (slice.status !== 'reviewed' && !reportReady) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，写报告只用于这一轮审查通过的 Slice`)
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null) fail(`${sliceId} 还没有检查记录，先 check`)
  // Three ways a report has no Tasker delivery behind it: the check was skipped, the Slice has no
  // baseline because its baseline stage was skipped, or the implementation itself was skipped and done by hand.
  // Each is stated in the report; none of them is a pass.
  const checkSkipped = lastCheck.skipped === true
  const checkUnbased = lastCheck.unbased === true
  const manualImplementation = slice.manualImplementation === true
  const noDelivery = checkSkipped || checkUnbased || manualImplementation
  if (!noDelivery && lastCheck.passed !== true) fail(`${sliceId} 最后一次检查没有通过，先把问题改掉再 check`)
  // Only the rounds that still describe the checked code count: an invalidated round is no conclusion.
  const reviews = (Array.isArray(slice.reviews) ? slice.reviews : []).filter(isLiveReview)
  const lastReview = reviews.length > 0 ? reviews[reviews.length - 1] : null
  // Only this round's own record or the report-ready state say the review was skipped. A registered rule
  // speaks about the next occurrence: it must never make an existing review of this very code disappear.
  const reviewSkipped = reportReady || lastReview?.skipped === true
  if (!reviewSkipped) {
    if (lastReview === null || lastReview.ingestedAt == null) fail(`${sliceId} 还没有审查结果，先 review-render 和 review-ingest`)
    // A manual implementation or a skipped check has no delivery, but it may still have a reviewed
    // snapshot (a skipped check with a baseline). Whatever the round recorded has to name this check.
    if (Number.isInteger(lastReview.check) && lastReview.check !== lastCheck.n) {
      fail(`${sliceId} 最后一次审查对应的是第 ${lastReview.check} 次检查，不是最后一次检查（第 ${lastCheck.n} 次）；`
        + '请重新 review-render 和 review-ingest')
    }
    if (typeof lastCheck.commit === 'string' && lastCheck.commit !== ''
      && typeof lastReview.commit === 'string' && lastReview.commit !== ''
      && lastReview.commit !== lastCheck.commit) {
      fail(`${sliceId} 最后一次审查看的不是最后一次检查的内容，请重新 review-render 和 review-ingest`)
    }
  }
  const warnings = []
  // The delivery file is read once: the fingerprint and the requirement evidence the report shows have to
  // come from the same bytes, or a file swapped in between would be quoted under the fingerprint of the
  // old one. A check without a delivery has no such bytes, so the report is written from the material.
  let rawDelivery = { filesTouched: [], report: { done: '', issues: '', next: '' } }
  let actualResult = null
  let results
  if (noDelivery) {
    results = validateResult(rawDelivery, '交付文件')
  } else {
    let deliveryBytes
    try {
      deliveryBytes = await readFile(lastCheck.resultPath)
    } catch (error) {
      fail(`读不到交付文件 ${lastCheck.resultPath}（${error?.code ?? '未知错误'}）`)
    }
    actualResult = createHash('sha256').update(deliveryBytes).digest('hex')
    const expectedResult = lastCheck.resultSha256
    if (typeof expectedResult === 'string' && expectedResult !== '' && actualResult !== expectedResult) {
      fail(`${sliceId} 的交付文件在检查之后改过，请重新 check`)
    }
    try {
      rawDelivery = JSON.parse(deliveryBytes.toString('utf8'))
    } catch {
      fail(`交付文件不是合法 JSON：${lastCheck.resultPath}`)
    }
    results = validateResult(rawDelivery, '交付文件')
  }
  // A check that judged numbered requirements names the design JSON it was judged against. A different
  // confirmed design here means the evidence belongs to other rules, so the report stops instead of
  // pairing them up.
  const numberedRequirements = hasRequirements(slice.design)
  const recordedDesign = lastCheck.designJsonSha256
  const confirmedDesign = slice.design?.jsonSha256
  // Only the ids that check really registered are shown, and only from the bytes of this very delivery.
  // A recorded list of checked ids is what makes "nothing was due" a fact: a record that never wrote the
  // list, or that cannot be tied to this very design and part, is not zero but an unanswered question.
  const recordedIds = Array.isArray(lastCheck.requirementIds) ? lastCheck.requirementIds : null
  const verifiedIds = recordedIds ?? []
  const answeredPart = deliveryPartOf(slice, { resultPath: lastCheck.resultPath, resultSha256: actualResult })
  if (numberedRequirements && !noDelivery) {
    // Every binding has to be there and has to match: the design this check judged, the bytes it read, the
    // part it answered and the ids it verified. A record missing any of them is not a zero, it is an
    // unanswered question, so the report asks for a new check instead of presenting it as evidence.
    if (typeof recordedDesign !== 'string' || recordedDesign === ''
      || typeof confirmedDesign !== 'string' || confirmedDesign === '' || recordedDesign !== confirmedDesign) {
      fail(`${sliceId} 最后一次检查没有登记它核对的是哪一份设计，报告不能把要求证据说成已核对，请重新 check`)
    }
    const recordedDelivery = lastCheck.resultSha256
    if (typeof recordedDelivery !== 'string' || recordedDelivery === '' || recordedDelivery !== actualResult) {
      fail(`${sliceId} 最后一次检查没有登记它读的是哪一份交付字节，报告不能把现任文件里的位置说成已核对，请重新 check`)
    }
    if (recordedIds === null) {
      fail(`${sliceId} 最后一次检查没有登记核对过的编号，报告不能把缺项当成这一段没有到期要求，请重新 check`)
    }
    if (typeof lastCheck.part !== 'string' || lastCheck.part === '') {
      fail(`${sliceId} 最后一次检查没有登记它核对的是哪一段，报告不能把没有对应上的记录当成已核对，请重新 check`)
    }
    if (answeredPart !== lastCheck.part) {
      fail(`${sliceId} 的交付文件答的不是最后一次检查核对的段（那次是 ${String(lastCheck.part)}，这份是 ${String(answeredPart)}），请重新 check`)
    }
    const dueNow = dueRequirementIdsOf(
      slice.design.requirements, partIndexOfDeliveryPart(slice, lastCheck.part)
    )
    const recordedSet = [...verifiedIds].sort().join(',')
    const dueSet = [...dueNow].sort().join(',')
    if (recordedSet !== dueSet) {
      fail(`${sliceId} 最后一次检查登记的编号（${recordedSet === '' ? '空' : recordedSet}）`
        + `和这一段到期的编号（${dueSet === '' ? '空' : dueSet}）对不上，请重新 check`)
    }
  }
  let requirementEvidence = null
  if (numberedRequirements && noDelivery) {
    // Without a delivery there is nothing to carry the numbered evidence: the report says so instead of
    // presenting the design's own requirements as if they had been verified. Nothing is invented.
    warnings.push('这一片有编号要求，但没有 Tasker 交付文件（检查被跳过、无基线或人工实现）：报告不把要求证据说成已核对；需要逐条证据时补一次正常实现和 check。')
  } else if (numberedRequirements) {
    if (verifiedIds.length === 0) {
      requirementEvidence = []
    } else {
      const normalized = normalizeRequirementEvidence(rawDelivery.requirementEvidence, {
        dueIds: verifiedIds,
        allIds: requirementIdsOf(slice.design.requirements),
        label: '交付文件里的 requirementEvidence'
      })
      if (normalized.records === null) {
        fail(`${sliceId} 的交付文件没有可用的要求证据（${normalized.problems.join('；')}），和这一轮的核对记录对不上，请重新 check`)
      }
      requirementEvidence = normalized.records
    }
  }
  await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  const workspace = workspaceOf(current, slice)
  // A delivery is only reported when its records really carry what it promised. The gaps are returned
  // instead of a report: a report is what a person reads as a pass, and a pass is not what this action
  // may lend to a delivery that failed, was skipped or was never independently reviewed.
  let finalCheck = null
  if (isTeamDelivery(slice) || deliveryProblemOf(slice) !== null) {
    finalCheck = await deliveryFinalCheckOf({ moduleDir, module: current, slice, sliceId, context, checkTree: false })
    if (finalCheck.gaps.length > 0) {
      // A gap is an explanation, never a delivery: nothing is written and the status does not move.
      const style = params.style === 'brief' || params.style === 'full' ? params.style : 'full'
      const gapReport = renderDeliveryGapReport({ module: current, slice, finalCheck, style, action: 'report' })
      return {
        ok: false,
        needsUser: true,
        action: 'report',
        sliceId,
        gaps: finalCheck.gaps,
        notes: finalCheck.notes,
        items: finalCheck.items,
        gapReport: { style, text: gapReport },
        handoff: null,
        reason: finalCheck.gaps.join('；'),
        text: [
          `${sliceId} 现在还不能出报告，缺这些（缺口只出说明，不写已交付）：`,
          ...finalCheck.gaps.map((gap) => `- ${gap}`),
          ...(finalCheck.notes.length === 0 ? [] : ['另外要知道的：', ...finalCheck.notes.map((note) => `- ${note}`)])
        ].join('\n')
      }
    }
    // What the delivery says about itself is part of the report: a required check the change never
    // touched is stated, not hidden behind a pass.
    warnings.push(...finalCheck.notes)
  }
  const { missingExternalEvidence } = await import('./evidence-actions.js')
  const missingEvidence = missingExternalEvidence(slice, workspace)
  if (missingEvidence.length > 0) {
    if (noDelivery || reportReady) {
      // A report written from material only cannot wait for evidence a check never asked for; it says
      // plainly that these external items are unverified.
      warnings.push(`这些外部项还没有证据：${missingEvidence.join('、')}；这次没有可收集的命令证据，报告不把它们当成已验证。`)
    } else {
      fail(`缺少「${missingEvidence.join('」「')}」的证据：请 Lead 用 Unity MCP 编译后用 evidence-add 登记（by: lead），或请用户手动编译后登记（by: user，带原话）`)
    }
  }
  // The module names one run per check; a record that came from another run describes other bytes,
  // and the shared read refuses it here as it does at every other entry.
  const readRecord = await readCheckRecord({
    sliceDir: sliceDirOf(moduleDir, sliceId), check: lastCheck, index: checks.length - 1,
    sliceId, status: slice.status
  })
  const checkRecord = checkViewOf(slice, lastCheck, readRecord.record)
  // Reading an older shared-name record is allowed, but the person has to be told that it is history and
  // what to do about it; a migration note that is generated and dropped is no notice at all.
  const migrationNotice = migrationNoticeOf(readRecord)
  // A skipped / no-baseline check registered no snapshot anchor: its patch is the real file the check
  // itself wrote, verified against the digest the module published. A normal check keeps the anchored
  // reader, which refuses a patch that does not belong to that very check.
  let patch
  if (noDelivery) {
    const rawPatchPath = typeof lastCheck.patchPath === 'string' && lastCheck.patchPath !== ''
      ? lastCheck.patchPath
      : null
    if (rawPatchPath === null) {
      patch = {
        path: null, latin1: '', decoded: '', patchStats: null, anchored: false, kind: 'material', migration: null
      }
    } else {
      let latin1
      try {
        latin1 = await readFile(rawPatchPath, 'latin1')
      } catch (error) {
        fail(`读不到最后一次检查的 patch ${rawPatchPath}（${error?.code ?? '未知错误'}）；没有 patch 就不能把真实差异写进报告`)
      }
      const digest = createHash('sha256').update(Buffer.from(latin1, 'latin1')).digest('hex')
      const recorded = typeof lastCheck.patchSha256 === 'string' ? lastCheck.patchSha256 : ''
      if (recorded !== '' && digest !== recorded) {
        fail(`${sliceId} 最后一次检查的 patch 和登记时不一样（${rawPatchPath}）：报告不展示被换过的差异`)
      }
      const decoded = Buffer.from(latin1, 'latin1').toString('utf8')
      patch = {
        path: rawPatchPath,
        latin1,
        decoded,
        patchStats: parsePatchStats(decoded),
        anchored: recorded !== '',
        kind: 'material',
        migration: null
      }
    }
  } else {
    patch = await readPatchFor(checkRecord, {
      sliceId, status: slice.status, checkFilePath: readRecord.path
    })
  }
  // The final human view always comes from the complete verified machine patch, never from the last
  // increment a Reviewer happened to receive. The oldest records without a patch keep their old shape.
  const reportTimer = startWorkTimer(context)
  const preparedHumanPatch = patch.path === null ? null : await prepareHumanReviewPatch({
    patchBytes: Buffer.from(patch.latin1, 'latin1'),
    patchPath: join(sliceDirOf(moduleDir, sliceId), 'report-human.patch'),
    sourcePath: patch.path,
    sourceSha256: checkRecord.patchSha256,
    workspace,
    root: workspace.root,
    scope: Array.isArray(slice.scope) ? slice.scope : [],
    codeExtensions: codeExtensionsOf(context.config),
    preservedPaths: requirementPathsOf(slice.design?.requirements)
  })
  const patchStats = preparedHumanPatch?.patchStats ?? patch.patchStats
  // A record in an older shared-name shape is read, but never silently: the notice only exists once the
  // commit, the digest and the real bytes behind it were verified.
  const historyNotice = historyNoticeOf(patch) ?? migrationNotice
  // The changelist description is the human-facing summary of the module's work; it is refreshed here,
  // but never over a description the user edited by hand in P4V.
  const clSync = await syncModuleClDescription({
    moduleDir, module: current, workspace, workspaceName: String(slice.workspace ?? ''), slice, context
  })
  const moduleClNumber = Number.isInteger(checkRecord?.p4?.moduleCl) ? checkRecord.p4.moduleCl : (clSync?.number ?? null)
  // Problems that were not fixed before the report close as "only written into the report"; the
  // user decides later whether they go to the backlog. Problems of an invalidated round are void, so
  // the report does not show them, but they stay in the module document as history.
  const reportIssues = (Array.isArray(slice.issues) ? slice.issues : []).map((issue) => {
    if (issue?.status !== 'open' || issue?.question === true) return issue
    if (issue?.severity !== 'yellow' && issue?.severity !== 'green') return issue
    return { ...issue, outcome: 'report-only' }
  })
  const shownIssues = reportIssues.filter((issue) => issue?.outcome !== 'invalidated')
  let text = renderReport({
    module: current,
    slice,
    results,
    check: checkRecord,
    verifications: checkRecord.verifications,
    patchStats,
    humanPatch: preparedHumanPatch,
    reviews,
    issues: shownIssues,
    moduleCl: moduleClNumber,
    metaHints: Array.isArray(checkRecord?.p4?.metaHints) ? checkRecord.p4.metaHints : [],
    // Only a design that opened the feature is read this way, and only the records this round verified:
    // a closed design adds no field, no section and no failure to the report.
    requirementEvidence: numberedRequirements ? requirementEvidence : undefined,
    requirementPart: lastCheck.part ?? null,
    // The adaptive pipeline facts: which stages were skipped, which mode the Slice ran in and the whole
    // check history (so a real failure is never hidden by a later skipped check), plus the user's own
    // words behind every skip. The report renders them; it never infers a pass from a missing stage.
    style: params.style === 'brief' || params.style === 'full' ? params.style : undefined,
    mode,
    skips,
    checks,
    // The last re-verification this very report was written after; an old-protocol Slice has none and
    // keeps exactly the document it always had.
    finalCheck
  })
  // The per-area evidence of a mixed / P4 module belongs to the formal report text itself: the section is
  // appended before the report is written, so the same publish that records `delivered` carries it. A
  // missing, stale or unqualified evidence already stopped this call in the final check above; nothing
  // here turns a gap into a pass, and a pure-Git Slice has no such record and keeps the old bytes.
  const reportWorkspaces = finalCheck?.workspaces ?? null
  if (reportWorkspaces !== null) {
    const workspaceSection = workspaceEvidenceSectionOf(reportWorkspaces, { slice })
    if (workspaceSection !== '') text = `${text}\n${workspaceSection}`
  }
  const marker = '\n## 附：'
  const cut = text.indexOf(marker)
  // The word list is the user's setting; a missing one falls back to the shipped list inside the scanner.
  const hits = findPlainWordHits(cut === -1 ? text : text.slice(0, cut), context.config?.plainWords)
  const reportWork = finishWorkTimer(reportTimer)
  const reportPath = join(sliceDirOf(moduleDir, sliceId), 'report.md')
  let humanPatch = null
  // The two files this report publishes, staged so that a last re-verification which does not pass
  // publishes nothing at all: an old-protocol Slice keeps the old order (staged before the write, no
  // last check), and a Slice on the delivery protocol only ever replaces the very files it read.
  const reportArtifacts = finalCheck === null
    ? []
    : [
      ...(preparedHumanPatch === null ? [] : [stagedReportArtifactOf({
        label: '人审 patch',
        path: preparedHumanPatch.path,
        next: humanPatchBytesOf(preparedHumanPatch),
        write: async () => { humanPatch = await writeHumanReviewPatch(preparedHumanPatch) }
      })]),
      stagedReportArtifactOf({
        label: '报告',
        path: reportPath,
        next: Buffer.from(text, 'utf8'),
        write: async () => { await writeTextAtomic(reportPath, text, 'utf8') }
      })
    ]
  // The state write is the last thing that happens, and the whole final re-verification is asked again
  // inside the lock, per publish attempt, on the locked source record: a candidate that changed, an
  // original that was replaced or an authorization that was taken back between the entrance and the
  // write stops it there. The project-authorization gate is asked synchronously right before the
  // replacement itself.
  const reportWriteOptions = finalCheck === null
    ? {
      beforeCommit: async () => {
        humanPatch = preparedHumanPatch === null ? null : await writeHumanReviewPatch(preparedHumanPatch)
        await writeTextAtomic(reportPath, text, 'utf8')
      }
    }
    : finalWriteOptionsOf({
      gates: [finalCheck.gate],
      beforeCommit: async () => {
        // Nothing is written before the last re-verification: only what each path holds right now is
        // read, so a refusal later leaves the old report and the old human patch exactly as they were.
        for (const artifact of reportArtifacts) await artifact.capture()
      },
      beforeSelect: async (selection = {}) => {
        const locked = selection?.original ?? current
        const again = await deliveryFinalCheckOf({
          moduleDir, module: locked, slice: findSlice(locked, sliceId), sliceId, context, checkTree: true
        })
        if (again.gaps.length > 0) {
          throw new Error(`${PREFIX}${sliceId} 写报告前的末次复核没有通过，这次没有写状态：${again.gaps.join('；')}`)
        }
        // Only a last re-verification that really passed publishes this call's own artifacts, and only
        // over the very files this call read; every other path keeps the bytes it had.
        for (const artifact of reportArtifacts) await artifact.publish()
        // Publishing took real time, so the same last re-verification is asked once more on the locked
        // record, before the replacement: whatever changed while those files were written - the real
        // candidate, a replaced original, a new decision - must not be carried into the state by a
        // check that was already over. A refusal here puts this call's own artifacts back.
        const afterPublish = await deliveryFinalCheckOf({
          moduleDir, module: locked, slice: findSlice(locked, sliceId), sliceId, context, checkTree: true
        })
        if (afterPublish.gaps.length > 0) {
          throw new Error(`${PREFIX}${sliceId} 写报告前的末次复核没有通过，这次没有写状态：${afterPublish.gaps.join('；')}`)
        }
      }
    })
  // A write that is refused after this call's own artifacts were published puts them back; a refusal
  // before that has nothing to undo.
  const reportWrite = finalCheck === null
    ? reportWriteOptions
    : {
      ...reportWriteOptions,
      onRejected: async ({ original, outcome, lockHeld, lockHeldNow }) => {
        const notes = []
        for (const artifact of [...reportArtifacts].reverse()) {
          const undone = await artifact.restore({ moduleDir, original, outcome, lockHeld, lockHeldNow })
          if (typeof undone?.note === 'string' && undone.note !== '') notes.push(undone.note)
        }
        return notes.length === 0 ? null : { note: notes.join('；') }
      }
    }
  const updated = await updateModule(moduleDir, clSync?.revision ?? current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.status = 'delivered'
    target.report = reportPath
    target.issues = reportIssues
    return null
  }, reportWrite)
  notifyMetrics(context, (metrics) => {
    const atIso = currentTime(context)
    const sDir = sliceDirOf(moduleDir, sliceId)
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at: atIso })
    if (reportWork) {
      metrics.recordLeadWork?.({
        moduleDir,
        module: updated.module,
        sliceId,
        work: 'report-render',
        stage: 'report',
        ...reportWork,
        part: usageKey(slice),
        keySuffix: `report:r${updated.module.revision}`
      })
    }
    const items = [{
      category: 'report',
      relPath: 'report.md',
      bytes: Buffer.byteLength(text, 'utf8')
    }]
    if (humanPatch !== null) {
      const hpRel = sliceRelPath(sDir, humanPatch.path)
      if (hpRel !== null && typeof preparedHumanPatch?.text === 'string') {
        items.push({
          category: 'report',
          relPath: hpRel,
          bytes: Buffer.byteLength(preparedHumanPatch.text, 'utf8')
        })
      }
    }
    metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at: atIso, items })
  })
  const lines = [
    `${sliceId} 的阶段报告已经写好：${reportPath}`,
    ...(humanPatch === null ? [] : [`人审 patch：${humanPatch.path}`, `人审 patch 指纹：${humanPatch.sha256}`])
  ]
  // What this report does not claim, stated in the answer the Lead reads even when it skips the file.
  if (checkSkipped) {
    lines.push('这份报告来自被跳过的机器检查：只有真实差异材料，没有运行任何命令，是否通过未知（不是通过）。')
  }
  if (checkUnbased && !checkSkipped) {
    lines.push('这一片没有基线：报告里的差异是只读收集的，源码只有指纹，没有编译测试结论，不能声称通过。')
  }
  if (manualImplementation) {
    lines.push('这一片的实现阶段被跳过、是人工实现的：没有 Tasker 交付文件，报告只按真实材料写。')
  }
  if (reviewSkipped) {
    lines.push('这一轮审查被用户跳过了：报告不把未审查说成通过，报告里已注明。')
  }
  lines.push(checkSkipped || checkUnbased
    ? '下一步：让用户看一遍报告；要补机器检查就重新 check，不补就直接 accept 或和用户商量下一步。'
    : '下一步：让用户看一遍报告，确认后调用 accept。')
  if (historyNotice !== null) lines.push(`提醒：${historyNotice}。`)
  // Revising a delivered slice only works while no downstream slice already built on it.
  const startedDownstream = startedDownstreamSlices(current, sliceId)
  if (startedDownstream.length === 0) {
    lines.push('要改的话，先让 Tasker 改完重新 check 上游，再开工下游。')
  } else {
    lines.push(`${startedDownstream.map((item) => item.id).join('、')} 已经开工，再改 ${sliceId} 会混进它们的 patch；要改请作为新的 Slice 和用户商量。`)
  }
  if (hits.length > 0) {
    const words = [...new Set(hits.map((hit) => hit.word))]
    lines.push(`提醒：报告正文里有 ${hits.length} 处用词不够日常（${words.join('、')}），给用户看之前可以让 Tasker 改一下。`)
  }
  if (clSync !== null) {
    if (clSync.warning !== null) lines.push(`提醒：${clSync.warning}。`)
    else if (Number.isInteger(clSync.number)) lines.push(`模块 CL ${clSync.number} 的说明已经更新。`)
  }
  return {
    ok: true,
    action: 'report',
    reportPath,
    humanPatch,
    handoff: {
      role: 'lead',
      artifactPath: reportPath,
      sha12: await fileSha12Of(reportPath),
      schemaVersion: 1
    },
    warnings: [...warnings, ...hits],
    moduleCl: moduleClNumber,
    // The per-area evidence has the same bytes as the appendix just written into report.md: a mixed or
    // P4 Slice carries it in the answer too; a pure-Git Slice has no such field.
    ...(reportWorkspaces === null ? {} : { workspaces: reportWorkspaces }),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Action `accept`: record the user's acceptance and quote.
 * @param params - `{ moduleDir, sliceId, userQuote, confirmedItems }`
 * @param context - action context
 * @returns a summary with the next suggested step
 */
export async function accept(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'accept', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote')
  const confirmedItems = params.confirmedItems === undefined ? [] : params.confirmedItems
  if (!Array.isArray(confirmedItems)) fail('参数 confirmedItems 必须是数组')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // A Slice whose report stage was skipped is already at `accept-ready`: the user can accept the work
  // without a report, and the record says so. A normal Slice is accepted after its report.
  const reportSkipped = slice.status === 'accept-ready'
  if (slice.status !== 'delivered' && !reportSkipped) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，验收只用于已经交报告的 Slice`)
  }
  refuseBrokenDelivery(slice, sliceId)
  // Accepting writes the user's confirmation, so the delivery is asked for its proof one last time and
  // the work tree is compared with the frozen candidate: a tree that moved after the report means the
  // thing the user was about to accept is not on disk any more. Nothing is written on a gap.
  let finalCheck = null
  if (isTeamDelivery(slice) || deliveryProblemOf(slice) !== null) {
    finalCheck = await deliveryFinalCheckOf({ moduleDir, module: current, slice, sliceId, context, checkTree: true })
    if (finalCheck.gaps.length > 0) {
      // A gap is an explanation, never an acceptance: nothing is written and the status does not move.
      const style = params.style === 'brief' || params.style === 'full' ? params.style : 'full'
      const gapReport = renderDeliveryGapReport({ module: current, slice, finalCheck, style, action: 'accept' })
      return {
        ok: false,
        needsUser: true,
        action: 'accept',
        sliceId,
        gaps: finalCheck.gaps,
        notes: finalCheck.notes,
        items: finalCheck.items,
        gapReport: { style, text: gapReport },
        reason: finalCheck.gaps.join('；'),
        text: [
          `${sliceId} 现在还不能验收，缺这些（缺口只出说明，不写已验收）：`,
          ...finalCheck.gaps.map((gap) => `- ${gap}`),
          ...(finalCheck.notes.length === 0 ? [] : ['另外要知道的：', ...finalCheck.notes.map((note) => `- ${note}`)])
        ].join('\n')
      }
    }
  }
  const at = currentTime(context)
  // The acceptance is the last write of a Slice, so the whole final re-verification is asked again inside
  // the lock, per publish attempt, on the locked source record; the project-authorization gate is asked
  // synchronously right before the replacement itself.
  const acceptWriteOptions = finalCheck === null
    ? undefined
    : finalWriteOptionsOf({
      gates: [finalCheck.gate],
      beforeSelect: async (selection = {}) => {
        const locked = selection?.original ?? current
        const again = await deliveryFinalCheckOf({
          moduleDir, module: locked, slice: findSlice(locked, sliceId), sliceId, context, checkTree: true
        })
        if (again.gaps.length > 0) {
          throw new Error(`${PREFIX}${sliceId} 写验收前的末次复核没有通过，这次没有写状态：${again.gaps.join('；')}`)
        }
      }
    })
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.status = 'accepted'
    target.acceptedAt = at
    target.acceptQuote = userQuote
    target.userConfirmed = confirmedItems
    return null
  }, acceptWriteOptions)
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  // A Slice recorded by the old `submitted` action was accepted back then too: counting it as unfinished
  // would tell the user there is work left that no action can ever finish.
  const all = Array.isArray(updated.module?.slices) ? updated.module.slices : []
  const remaining = all.filter((item) => item.status !== 'accepted' && item.status !== 'submitted'
    && item.status !== 'finished')
  // A Slice the user ended without accepting is over: it is not work waiting to start, so it must never
  // be presented as a next Slice. It only keeps the module from saying "everything was accepted".
  const endedUnaccepted = all.filter((item) => item.status === 'finished')
  const lines = [`${sliceId}「${slice.title}」已经验收。`]
  if (remaining.length === 0) {
    if (endedUnaccepted.length === 0) {
      lines.push('所有 Slice 都验收了，这个模块可以结束了。')
    } else {
      lines.push(`没有待验收的 Slice 了；${endedUnaccepted.map((item) => item.id).join('、')} 是结束但没有验收的，`
        + '不能当成已验收，但模块可以 close 结束。')
    }
  } else {
    lines.push(`还有 ${remaining.length} 个 Slice 没验收：${remaining.map((item) => item.id).join('、')}。`)
    if (endedUnaccepted.length > 0) {
      lines.push(`另有 ${endedUnaccepted.map((item) => item.id).join('、')} 已结束但没有验收：不算已验收，模块可以 close 结束。`)
    }
    lines.push('下一步：status 看看下一个能开工的 Slice。')
  }
  return { ok: true, action: 'accept', sliceId, text: withDocWarning(lines.join('\n'), updated.docWarning) }
}
