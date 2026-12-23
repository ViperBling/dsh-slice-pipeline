/**
 * Review and hand-over actions of one Slice: hand a checked Slice to a Reviewer (full package on the
 * first round, increment only afterwards), take the result back, open fix rounds, lift stops, and
 * record the submission and the closing of a module.
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstatSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { lstat, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import {
  DEFAULT_REVIEW_STANDARD_PATH, DEFAULT_REVIEW_TIERS, LEGACY_REVIEW_STANDARD_ALIASES, effectiveCodeProfiles,
  isAbsolutePath, splitRoute
} from '../config.js'
import { resolveDocPath } from '../paths.js'
import { decodedPatchPathsOf, decodedPatchSectionsOf, parsePatchStats } from '../review-package.js'
import {
  completeOrKeepPending, ensureBoard, markCompleted, reopenTask, retryPendingBoardTask, restoreStepTask
} from './board.js'
import {
  DEFAULT_BUDGET, budgetOf, budgetText, canDispatch, convergenceLimitsOf, countDispatch, countFixRound,
  countUsageField, resolveStop, restoreStatusOf, stopSlice, usageKey, usageOf
} from './budget.js'
import { collectCallers, symbolsFromPatch } from './codegraph.js'
import { checkViewOf, readCheckRecord } from './check-record.js'
import {
  conflictBackedDisputeGroupOf, deliveryBlockers, deliveryCandidateOf, deliveryChannelFixedOf,
  deliveryGradingEvidenceBasisOf, deliveryStrongReviewGapOf, deliveryStrongReviewRequiredOf,
  deliveryGradingVerificationsOf, deliveryGradingVersionViewOf, deliveryNeedsIndependentReview, deliveryPolicyOf,
  deliveryPolicyShapeOf, deliveryProblemOf, deliveryRequiredCommandGapsOf, deliveryRequiredEvidenceBasisOf,
  deliveryVerifySkipBlockersOf, gradingBlockersOf, independentReviewEvidenceOf, inputVersionProblemOf,
  isFormalBuiltinSlice, isTeamDelivery, markFormalBuiltin, policyEffectiveDecisionProblemOf,
  policyRuleBasisValidOf, SAME_PART_RECHECK_MODE,
  unresolvedRevertPartialOf, userContractDecidedOf, v2DispatchAccounted,
} from './delivery-contract.js'
import { writerGateSeamOf, writerStopCheckOf } from './delivery-collaboration.js'
import { policyRuleVerificationOf, ruleKeyOf } from './delivery-policy-io.js'
import {
  normalizeStrongReviewFacts, strongIndependentReviewOf, strongReviewFactsOf, strongReviewParticipantsOf,
  strongReviewRequiredOriginalsOf, strongReviewRequiredReadsOf
} from './strong-review.js'
import { raiseDeliveryRiskOf } from './delivery-risk.js'
import { buildReviewMaterials, withReviewMaterialLines } from './live-review-materials.js'
import { originalArchivePathOf, reverifyOriginalEvidence } from './delivery-evidence-v2.js'
import {
  CHOICE_OUTCOMES, MAJOR_RISK_BASIS, applyChoices, conflictPairsOf, evidenceVersionOf, findingVerdictOf,
  groupFindings, trustedPriorChainOf
} from './delivery-review.js'
import {
  MEASUREMENT_CATEGORY, frozenMeasurementOf, measurementGradingFactsOf
} from './delivery-measurement-bridge.js'
import {
  arbitrationOf, conflictEvidenceWriteGuardOf, dispatchArbitration, readArbitration
} from './arbitration.js'
import { checkDispatch, isExternalDispatch } from './dispatch-check.js'
import { nativeAgentPathOf, nativeExecutorActionProblemOf, nativeExecutorActive } from './native-exec.js'
import { armDispatchReminder, cancelClearedReminder, dispatchReminderNote } from './dispatch-reminder.js'
import {
  ADVICE_VERSION_PATCHLESS, adviceFormatOf, adviceIssuanceOf, adviceResultProblemOf, isConvergent, latestRepairOf,
  planConvergence, planExpertFix, repairOf
} from './convergence.js'
import {
  ARBITRATION_KIND, assertRecordCurrent, dispatchDirOf, dispatchTaskBookPathOf, externalArgsOf, externalArgsText,
  externalEffortOf, newDispatchId, reviewResultOf
} from './external-dispatch.js'
import { EXTERNAL_CHANNEL, externalDeliveryProblemOf } from './delivery-external.js'
import {
  attemptBudgetOf, authorizationFactsOf, authorizationProblemOf, authorizeWith, builtinDispatchProblemOf,
  controlledBusinessProblemOf, deliveryBusinessGrantOf, dispatchGuideOf, formalDeliveryOn, leadCallerOf,
  receivedOriginalOf, revertJournalGateProblemOf
} from './delivery-attempt.js'
import { hasTrustedStart } from './delivery-binding.js'
import { guidanceAuthorizationDigestOf } from './live-guidance.js'
import {
  discardPreparedFile, isInside, pathKey, prepareTextFile, resolveAbsolute, toSlash, writeJsonAtomic,
  writeTextAtomic
} from './fs-utils.js'
import { resolveDomainRules, resolveProfiles } from './code-profiles.js'
import {
  DEFAULT_FOCUS_RULES, effectiveTierOf, focusPointLimitOf, loadFocus, parseCommonRules, parseFocusRule
} from './focus.js'
import { runGit } from './git.js'
import {
  applyPrevious, backlogListOf, classifyFindings, clueNotesOf, countIssues, decideNext, ENTRY_KINDS, fixListOf,
  isBlockerIssue, isMustFix, isQuestion, isUnverifiedIssue, REACHABILITY_KINDS, reviewUncertaintiesOf,
  rollbackVoidedRounds, validateReview
} from './issues.js'
import { withDocWarning } from './module-actions.js'
import { SLICE_STATUS_TEXT, waiverCountTextOf, waiverSummaryOf } from './module-doc.js'
import { productModuleDirsOfWorkspace } from './module-layout.js'
import { assessCases, freezeCases } from './observations.js'
import { orderPatch } from './patch-order.js'
import { codeExtensionsOf } from './p4-rules.js'
import { requirementPathsOf } from './requirements.js'
import { reviewMaterial } from './review-material.js'
import {
  buildQuestions, detectInterfaceChange, interfaceTrustedFilesOf, prepareHumanReviewPatch, readCheckPatch,
  renderIncrementPackage,
  renderReviewPackage, writeHumanReviewPatch
} from './review-pack.js'
import {
  finishWorkTimer, notifyMetrics, recordCompletedRounds, registerRoleDispatch, sliceRelPath, startWorkTimer,
  writtenTaskBookBytes
} from './run-command.js'
import {
  recoveryReadyBindingOf, reviewCheckBinding, reviewSkipAfter, reviewSkipMutation, reviewSkipRule, reviewStageOf,
  skippedReviewRecordOf, stageSkipRule
} from './review-workflow.js'
import {
  assertTreeWithoutProtected, blobIdInTree, changedFiles, deleteRefs, diffCommits, ensureSnapshotRepo, gcSnapshots,
  listSliceRefs, publishedRefCommit, readSnapshotFile, snapshotDir, verifySnapshotCommit
} from './snapshot-git.js'
import {
  assertP4DeliveryStillIntact, assertSha12Matches, assertTreeMatchesLastCheck, blockedReceiptOf,
  blockedReceiptResult, defaultResultPathOf, deliveryFinalCheckOf,
  fileSha12Of, fixIssuesPathOf, fixResultPathOf, fixTaskBookPathOf, formalRecoveryExecutorNameOf,
  frozenCandidatePatchFilesOf, implTaskBookPathOf, isLiveReview, latestReviewRound, oneArtifactPath,
  receiptValueOf, requireArtifactParam, reviewPackagePathOf, reviewResultPathOf, reviewTaskBookPathOf,
  startedDownstreamSlices, TREE_MOVED_CODE, taskBookSha12Of, verifiedRecoveredDesignBodyOf, verifyArtifactReceipt
} from './slice-actions.js'
import { MODULE_FILE, readModule, updateModule, withDirectoryLock } from './store.js'
import {
  askEndedDependencyApprovals, assertDependencyApprovalCurrent, assertDependencyWaivable, perItemApprovalRequiredOf,
  unwaivedEndedDependenciesOf
} from './dependency-approval.js'
import { assertWriteNotInterrupted, interruptedWriteOf } from './interrupted-write.js'
import {
  childNameOf, clearDispatchWatch, convergenceReminderMinutes, dispatchHint, dispatchMessage, dispatchWatchOf,
  dispatchWatchScheduleIdOf, externalReviewerPrompt, fixerNameOf, fixPrompt, recordDispatchWatch,
  assessDeliveryGuidanceFor, deliveryGuidanceProblemOf, resolvedPluginRootOf, resolveRoleTool, reviewerPrompt,
  reviewTargetOf, taskBookIssueOf, taskerPrompt, writeExternalTaskBook, writeTaskBook, writtenTaskBookFileOf,
} from './taskbook.js'
import { consumeSkip, modeOf, skipRulesOf, skips, stageTextOf } from './workflow.js'
import { advanceDueSkips } from './workflow-actions.js'

const PREFIX = 'slice_module：'
const TIERS = ['high', 'standard', 'light']
const STOP_KINDS = ['fix-limit', 'dispute', 'budget', 'review-contract']
const OUTCOMES = ['fix', 'user-rejected', 'backlog']
/** Verdict statuses a `previous` entry may carry, matching `issues.js`'s review contract. */
const PREVIOUS_STATUSES = ['resolved', 'unresolved', 'refute-accepted', 'refute-rejected']
/** Statuses a review entrance accepts: a real check, or a skipped check whose material is still real. */
const REVIEW_ENTRANCE_STATUSES = ['checked', 'review-ready']
/** The answers the Lead may give one blocker after actually running it; `unverified` = could not run it. */
const VERDICTS = ['confirmed', 'refuted', 'downgrade', 'unverified']
/** Parameters that belong to another `review-verify` branch and may never travel with a choice batch. */
const CHOICES_BYPASS_PARAMS = Object.freeze([
  'verdicts', 'receipt', 'resultPath', 'implPath', 'codeReview', 'findingsPath', 'redispatch',
  'issueOutcomes', 'addFixRounds', 'addDispatches', 'userQuote', 'recoveryId'
])
/** How many times a choice batch re-reads and re-checks the module after a version conflict. */
const CHOICE_WRITE_TRIES = 4
/** A module revision conflict reported by `updateModule`; the batch is recomputed from the new state. */
const CHOICE_VERSION_CONFLICT = /别的会话刚改过这个模块/
/** How many names `symbolsFromPatch` keeps; reaching it means the list may be cut off. */
const SYMBOL_INPUT_LIMIT = 20
/** Product lines below this are small enough that proportion alone never forces a full review. */
const SMALL_PRODUCT_LINES = 20
/**
 * Marker of a same-root re-report package folded onto an open old issue in the current round.
 *
 * The package is stored in the issue's newest-package slot (`arbitratedRepair`) so the shared ordering
 * prefers this round's guidance over a same-round `previous.unresolved` package, while both original
 * packages stay in place. A real Designer arbitration receipt keeps its own unmarked package and wins
 * on the same round; this marker only tells the issuance lookup that the newest package came from the
 * review record, not from the Designer.
 */
const FOLDED_REVIEW_REPAIR_KIND = 'review-fold'

/**
 * Throw a user-facing error; every message starts with the tool name exactly once. A message that a
 * lower layer already prefixed (`readCheckPatch` hands back the reader's own error text) keeps the one
 * prefix it has instead of showing the tool name twice.
 */
function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

/**
 * Refuse one root/user-reserved action (or a user-confirmation input) for a designated executor Lead.
 * The tool entry and the trusted host admission already refuse these; this is the action-side fallback.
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

function reasonOf(error) {
  return String(error && error.message || error)
}

/** Clock value from the action context; tests pass a fixed one. */
function currentTime(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/**
 * Whether the frozen V2 dispatch ledger has no allowance left for another attempt of this Slice.
 * Only a complete record with a positive limit proves exhaustion; anything else stays unknown.
 * @param slice - one Slice record
 * @returns true when the frozen allowance is used up
 */
function deliveryOverBudgetFactOf(slice) {
  if (!isTeamDelivery(slice)) return false
  const budget = attemptBudgetOf(slice)
  return Number.isSafeInteger(budget?.limit) && budget.limit > 0 && budget.left <= 0
}

function requireText(params, key, label = key) {
  const value = params?.[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`参数 ${label} 不能为空`)
  return value
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolutePath(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 <仓库顶层>/AIOut/<模块名>')
  return moduleDir
}

/** The calling agent; every action here touches the task board. */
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

function sliceDirOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId)
}

function resultsDirOf(moduleDir, sliceId) {
  return join(sliceDirOf(moduleDir, sliceId), 'results')
}

function tasksDirOf(moduleDir, sliceId) {
  return join(sliceDirOf(moduleDir, sliceId), 'tasks')
}

function statusText(status) {
  return SLICE_STATUS_TEXT[status] ?? String(status ?? '未知状态')
}

/** Which plan of this module a delivery belongs to; modules never restarted are generation 1. */
function planGenerationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/** SHA-256 of some bytes, lower-case hex, for the patch fingerprints the check records. */
function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * The real patch material of the last check when it cannot be rebuilt from snapshot commits (a check
 * the user skipped, or a round without a baseline). The archived patch file is read as the check wrote
 * it and is only accepted when its bytes still match the fingerprint the module recorded: a patch that
 * changed since the check proves nothing about the code that was checked. Returns `{ patchText,
 * patchStats, files, patchPath, patchSha256, note }`; `note` explains a material that could not include
 * a patch at all (a P4 check with no archived diff), which the package and the record have to say.
 * @param options - `{ sliceId, slice, check }`
 * @returns the material; `patchText` is empty when the check archived no patch
 */
async function checkPatchMaterialOf({ sliceId, slice, check } = {}) {
  const storedPath = typeof check?.patchPath === 'string' ? check.patchPath.trim() : ''
  const checkFiles = Array.isArray(check?.files) ? check.files.filter((file) => typeof file === 'string' && file !== '') : []
  if (storedPath === '') {
    return {
      bytes: Buffer.alloc(0),
      patchText: '',
      patchStats: null,
      files: checkFiles,
      patchPath: null,
      patchSha256: typeof check?.patchSha256 === 'string' && check.patchSha256 !== '' ? check.patchSha256 : null,
      note: `${String(sliceId)} 这次检查没有归档补丁文件：审查只能按文件清单看，差异请直接读工作区；报告会写明这一轮没有补丁材料`
    }
  }
  let bytes
  try {
    bytes = await readFile(storedPath)
  } catch (error) {
    fail(`${String(sliceId)} 读不到这次检查归档的补丁 ${storedPath}（${error?.code ?? '未知错误'}）：`
      + '审查材料离不开这次检查的真实差异，先弄清补丁文件去哪了再安排审查')
  }
  const digest = sha256Of(bytes)
  const recorded = typeof check?.patchSha256 === 'string' ? check.patchSha256.trim() : ''
  if (recorded === '') {
    fail(`${String(sliceId)} 这次检查没有记下补丁指纹，没法确认 ${storedPath} 就是那次检查留下的字节；`
      + '先人工核对着这次检查的记录，再安排审查')
  }
  if (digest !== recorded) {
    fail(`${String(sliceId)} 归档的补丁 ${storedPath} 和这次检查记的指纹对不上（现在 ${digest}，记录 ${recorded}）：`
      + '补丁在这次检查之后被改过，不能拿来当审查材料。请让 Tasker 重新交一次并重新 check')
  }
  const patchText = bytes.toString('utf8')
  const patchStats = parsePatchStats(patchText)
  const files = (Array.isArray(patchStats?.files) ? patchStats.files : [])
    .map((file) => String(file?.path ?? '')).filter((file) => file !== '')
  return {
    bytes,
    patchText,
    patchStats,
    files: files.length > 0 ? files : checkFiles,
    patchPath: storedPath,
    patchSha256: digest,
    note: null
  }
}

/**
 * The issues one decision takes off the fix path: closed as a backlog item with the evidence of why
 * they were not fixed (`autoBacklog` separates this default from a user ruling), plus the entries the
 * module's `backlog` list gets in the same write.
 * @param issues - the issue list after the decision
 * @param backlogList - the issues `decideNext` put into the backlog
 * @param at - timestamp of the decision
 * @returns `{ issues, entries }`; `issues` is a new list, `entries` goes into `module.backlog`
 */
function backlogDecisionOf(issues, backlogList, at) {
  const list = Array.isArray(backlogList) ? backlogList : []
  const ids = new Set(list.map((issue) => issue?.id).filter((id) => typeof id === 'string'))
  const entries = list.map((issue) => ({
    text: String(issue?.issue ?? ''),
    from: String(issue?.id ?? ''),
    at,
    auto: true,
    part: issue?.part ?? null,
    round: Number.isInteger(issue?.round) ? issue.round : null,
    // An unverified item was never proved in either direction: the report has to say that instead of
    // presenting it as a small problem somebody decided to postpone.
    ...(issue?.verifyResult === 'unverified' ? { unverified: true } : {})
  }))
  const mapped = (Array.isArray(issues) ? issues : []).map((issue) => (ids.has(issue?.id)
    ? { ...issue, status: 'closed', outcome: 'backlog', autoBacklog: true, backlogAt: at }
    : issue))
  return { issues: mapped, entries }
}

/** Reconcile automatic backlog entries once per issue, part and round, preserving resolution history. */
function appendBacklog(draft, entries, legacy = null) {
  const list = Array.isArray(entries) ? entries : []
  const reopenedIds = new Set(Array.isArray(legacy?.reopenedIds) ? legacy.reopenedIds : [])
  if (list.length === 0 && reopenedIds.size === 0) return
  const backlog = [...(Array.isArray(draft.backlog) ? draft.backlog : [])]
  const keyOf = (entry) => {
    if (entry?.auto !== true || typeof entry?.from !== 'string' || entry.from === '') return null
    if (typeof entry?.part !== 'string' || entry.part === '' || !Number.isInteger(entry?.round)) return null
    return `${entry.from}\u0000${entry.part}\u0000${entry.round}`
  }
  const indices = new Map()
  for (let index = 0; index < backlog.length; index += 1) {
    const key = keyOf(backlog[index])
    if (key !== null && !indices.has(key)) indices.set(key, index)
  }
  for (const entry of list) {
    const key = keyOf(entry)
    const index = key === null ? undefined : indices.get(key)
    if (index === undefined) {
      if (key !== null) indices.set(key, backlog.length)
      backlog.push(entry)
      continue
    }
    backlog[index] = { ...backlog[index], ...entry, at: backlog[index].at ?? entry.at }
  }
  if (reopenedIds.size === 0) {
    draft.backlog = backlog
    return
  }
  const keep = new Set(list.map((entry) => entry?.from))
  const legacyKeys = new Set((Array.isArray(legacy?.records) ? legacy.records : [])
    .map((record) => `${record.id}\u0000${record.partId}\u0000${record.round}\u0000${record.at}`))
  const resolved = []
  draft.backlog = backlog.filter((entry) => {
    const key = `${entry?.from}\u0000${entry?.part}\u0000${entry?.round}\u0000${entry?.at}`
    const matches = entry?.auto === true && reopenedIds.has(entry?.from) && legacyKeys.has(key)
    if (!matches || keep.has(entry.from)) return true
    resolved.push({ ...entry, resolvedAt: legacy.at, resolution: '原核实已经给出结论，不再属于现役待办' })
    return false
  })
  if (resolved.length > 0) {
    draft.backlogHistory = [...(Array.isArray(draft.backlogHistory) ? draft.backlogHistory : []), ...resolved]
  }
}

/**
 * Lines telling the Lead which problems this decision took off the fix path and put into the module
 * backlog, with the unverified ones kept apart: those were never proved in either direction and must not
 * read like small problems somebody postponed.
 * @param entries - the backlog entries written in this decision
 * @returns Markdown lines, empty when nothing was backlogged
 */
function backlogLinesOf(entries) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) return []
  const lines = []
  const yellow = list.filter((entry) => entry?.unverified !== true)
  const unverified = list.filter((entry) => entry?.unverified === true)
  if (yellow.length > 0) {
    lines.push(`另有 ${yellow.length} 个黄色问题默认转模块待办，不进修复轮：${yellow.map((entry) => String(entry?.from ?? '')).join('、')}。`)
  }
  if (unverified.length > 0) {
    lines.push(`${unverified.length} 个问题标为未核实（测不了，不等于驳回），一并转待办：${unverified.map((entry) => String(entry?.from ?? '')).join('、')}。`)
  }
  return lines
}

/**
 * The Reviewer's own words about what it could not verify, as hint lines for the Lead.
 *
 * The legal-submission rules make `unknown` / `unverifiable` bounded, non-blocking notes: they travel
 * to the review record and the report and are never counted as a pass. Required missing evidence,
 * required checks/rules and major risks are enforced by their own server facts and finding grading, so
 * they stay blocking even when this list is present.
 * @param uncertain - `{ unknown, unverifiable }`
 * @param options - `{ graded }`; on a V2 graded round the wording names the independent gates that
 *   still block required gaps and major risks
 * @returns Markdown lines, empty when the Reviewer wrote none
 */
function uncertaintyLinesOf(uncertain, { graded = false } = {}) {
  const unknown = Array.isArray(uncertain?.unknown) ? uncertain.unknown : []
  const unverifiable = Array.isArray(uncertain?.unverifiable) ? uncertain.unverifiable : []
  if (unknown.length === 0 && unverifiable.length === 0) return []
  const header = graded
    ? `审查者标了 ${unknown.length + unverifiable.length} 条没能核实的内容（有界未查只记录并写进报告，不自动阻塞本轮，也不会被当成通过；必需缺证和重大风险仍由各自门禁/分级判断）：`
    : `审查者标了 ${unknown.length + unverifiable.length} 条没能核实的内容（不阻塞，报告里会明示）：`
  const lines = [header]
  for (const item of unverifiable) lines.push(`- 无法核实：${item}`)
  for (const item of unknown) lines.push(`- 判不了：${item}`)
  return lines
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

/** A lexical path check for a delivery the external dispatch check judges itself. */
function lexicalJsonAlias(raw, name) {
  if (typeof raw !== 'string' || raw.trim() === '') fail(`参数 ${name} 不能为空`)
  const text = raw.trim()
  if (!isAbsolutePath(text)) fail(`参数 ${name} 必须是绝对路径；请传子智能体实际写入文件的完整路径。`)
  if (!/\.json$/i.test(text)) fail(`参数 ${name} 必须是 .json 文件；请让子智能体按任务书约定写入 JSON 产物文件。`)
  return resolveAbsolute(text)
}

/** The optional `codeReview` parameter: a `reviewPath` alias and an optional fingerprint. */
function codeReviewAliasOf(params) {
  if (params.codeReview === undefined || params.codeReview === null) {
    return { reviewPath: null, sha12: null }
  }
  if (!isPlainObject(params.codeReview)) {
    fail('参数 codeReview 必须是对象，例如 { reviewPath, sha12 }')
  }
  const sha12 = params.codeReview.sha12
  if (sha12 !== undefined && sha12 !== null && sha12 !== '') {
    if (typeof sha12 !== 'string' || !/^[0-9a-f]{12}$/.test(sha12)) {
      fail('codeReview.sha12 必须是 12 位小写十六进制指纹；请重新按文件实际内容计算后再传。')
    }
  }
  const reviewPath = typeof params.codeReview.reviewPath === 'string'
    && params.codeReview.reviewPath.trim() !== ''
    ? params.codeReview.reviewPath
    : null
  return { reviewPath, sha12: typeof sha12 === 'string' && sha12 !== '' ? sha12 : null }
}

/**
 * The comparison key of one path, taken from its real path so a module directory reached through a
 * link still names the same file as its lexical spelling. A path that is not there yet keeps its
 * lexical key instead of throwing.
 * @param filePath - absolute path to compare
 * @returns the key two spellings of one file share
 */
async function deliveryKeyOf(filePath) {
  try {
    return pathKey(await realpath(filePath))
  } catch {
    return pathKey(filePath)
  }
}

/**
 * The task book path and fingerprint of the review round the server currently has open.
 *
 * The dispatch record is authoritative: a re-dispatch stored its own per-attempt path, and a record
 * written before that field existed falls back to the round's fixed path. The caller's artifact paths are
 * never used here, so an old result cannot name itself as the current issuance.
 * @param options - `{ moduleDir, sliceId, reviewRecord, partId, round }`
 * @returns `{ path, sha12 }`; `sha12` is read from the book only when the record did not store it
 */
async function reviewBookOf({ moduleDir, sliceId, reviewRecord, partId, round } = {}) {
  const dispatch = isPlainObject(reviewRecord?.builtinDispatch) ? reviewRecord.builtinDispatch : null
  const recordedPath = dispatch === null ? '' : String(dispatch.taskBookPath ?? '').trim()
  const topLevelPath = String(reviewRecord?.taskBookPath ?? '').trim()
  const path = recordedPath !== ''
    ? recordedPath
    : (topLevelPath !== ''
      ? topLevelPath
      : reviewTaskBookPathOf(moduleDir, sliceId, partId, round))
  const recordedSha12 = dispatch === null ? '' : String(dispatch.sha12 ?? '').trim().toLowerCase()
  return {
    path,
    sha12: recordedSha12 !== '' ? recordedSha12 : await taskBookSha12Of(path)
  }
}

/**
 * Resolve the Reviewer delivery of one round. `resultPath`, `codeReview.reviewPath` and the receipt
 * are three names for the same file; when several are passed they have to name the same file, and for
 * the built-in Reviewer that file is the one this round hands out.
 *
 * The receipt is judged before the aliases are resolved, so a broken or blocked receipt comes back
 * with its own sentence instead of "a path parameter is empty" from a raw alias below.
 * @param params - action parameters
 * @param options - `{ moduleDir, sliceId, reviewRecord, partId, round, external, receipt }`
 * @returns `{ path, receipt, verified, blocked }`; `path` is the real absolute path of the result
 */
async function resolveReviewDeliveryPath(params, {
  moduleDir, sliceId, reviewRecord, partId, round, external, receipt, v2 = null, reviewBook = null
} = {}) {
  const alias = codeReviewAliasOf(params)
  let allowedDirs
  if (external === null) {
    allowedDirs = [resultsDirOf(moduleDir, sliceId)]
  } else {
    const outDir = typeof external.outDir === 'string' && external.outDir !== '' ? external.outDir : null
    if (outDir === null) fail(`${sliceId} 这次外部派发没有记下输出目录，没法核对审查结果；请重新 review-render 派一次`)
    allowedDirs = [outDir]
  }
  // The built-in Reviewer is told to write one file per dispatch, and only that file is the delivery of
  // this round: a byte-different copy next to it must not pass as the result. The stored dispatch record
  // names the file and the task book fingerprint of the dispatch that is actually waiting, so a result
  // written by the child of an older dispatch of the same round is refused instead of mixed in. A record
  // written before that field existed keeps the fixed path of the round. An external round is already
  // pinned by the host receipt in its dispatch folder.
  const builtinDispatch = external === null && isPlainObject(reviewRecord.builtinDispatch)
    ? reviewRecord.builtinDispatch
    : null
  // A formal controlled round only interprets the original its attempt received: the fixed result file of
  // the round is not a delivery of the controlled channel.
  const currentBook = external === null
    ? (reviewBook ?? await reviewBookOf({ moduleDir, sliceId, reviewRecord, partId, round }))
    : { path: '', sha12: '' }
  const currentBookPath = currentBook.path
  const currentBookSha12 = currentBook.sha12
  // The entry already carries the explicit identity of the result it is about: the path under its several
  // names, the receipt and the current task book. That identity locates the attempt; "the newest record"
  // would let a parallel task of the same round hide the one this call names.
  const explicitPaths = []
  if (typeof params.resultPath === 'string' && params.resultPath.trim() !== '') explicitPaths.push(params.resultPath)
  if (alias.reviewPath !== null) explicitPaths.push(alias.reviewPath)
  if (isPlainObject(receipt) && typeof receipt.artifactPath === 'string') explicitPaths.push(receipt.artifactPath)
  const v2Original = v2 === null
    ? null
    : receivedOriginalOf({
      ...v2,
      attemptId: isPlainObject(receipt) ? receipt.attemptId : '',
      resultPaths: explicitPaths,
      taskBookSha12: currentBookSha12,
      taskBookPath: currentBookPath,
      requireTaskBookSha12: blockedReceiptOf(receipt) === null
    })
  if (v2Original !== null && v2Original.problem !== '') fail(v2Original.problem)
  const expectedPath = external !== null
    ? null
    : (v2Original !== null
      ? v2Original.path
      : (typeof builtinDispatch?.resultPath === 'string' && builtinDispatch.resultPath !== ''
        ? builtinDispatch.resultPath
        : reviewResultPathOf(moduleDir, sliceId, partId, round)))
  const verified = await verifyArtifactReceipt(receipt, {
    role: 'reviewer',
    allowedDirs,
    expectedTaskBookSha12: external === null
      ? (v2Original !== null
        ? String(v2Original.attempt.taskBookSha12 ?? '')
        : currentBookSha12)
      : String(external.sha12 ?? ''),
    expectedPath
  })
  const candidates = []
  if (typeof params.resultPath === 'string' && params.resultPath.trim() !== '') {
    candidates.push({ name: 'resultPath', raw: params.resultPath })
  }
  if (alias.reviewPath !== null) candidates.push({ name: 'codeReview.reviewPath', raw: alias.reviewPath })
  if (verified !== null) candidates.push({ name: 'receipt.artifactPath', path: verified.path })
  if (external === null) {
    if (candidates.length === 0 && v2Original === null) requireText(params, 'resultPath')
    if (candidates.length === 0) candidates.push({ name: '已收原件', path: v2Original.path })
    const resultsDir = resultsDirOf(moduleDir, sliceId)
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
    if (v2Original !== null) {
      if (pathKey(chosen.path) !== pathKey(v2Original.path)) {
        fail(`这次审查只认尝试 ${String(v2Original.attempt.attemptId ?? '')} 已收下的原件 ${v2Original.path}：`
          + `传入的 ${chosen.path} 不是那一份；另存的副本或其他轮次的文件不会被当成本期结果。`)
      }
    } else if (await deliveryKeyOf(chosen.path) !== await deliveryKeyOf(expectedPath)) {
      fail(`参数 ${chosen.name} 必须指向本轮审查结果 ${expectedPath}（位于 ${resultsDir} 内的 .json 文件）；`
        + '请不要传其他轮次、或同目录里另存的副本。')
    }
    await assertSha12Matches(chosen.path, alias.sha12, 'codeReview.sha12')
    return {
      path: chosen.path,
      receipt,
      verified,
      blocked: blockedReceiptOf(receipt),
      v2Attempt: v2Original === null ? null : v2Original.attempt
    }
  }
  if (candidates.length === 0) {
    fail(`${sliceId} 这一轮走外部 Reviewer：必须把 external_agent_run 返回的 resultPath 传给 review-ingest`)
  }
  // The external result file lives in the dispatch folder, and only the host receipt in that folder may
  // decide whether it can be taken back. So the aliases are compared here without repeating that check.
  const resolved = candidates.map((candidate) => ({
    name: candidate.name,
    path: typeof candidate.path === 'string' ? candidate.path : lexicalJsonAlias(candidate.raw, candidate.name)
  }))
  const chosen = oneArtifactPath(resolved)
  await assertSha12Matches(chosen.path, alias.sha12, 'codeReview.sha12')
  return { path: chosen.path, receipt, verified, blocked: blockedReceiptOf(receipt), v2Attempt: null }
}

/** The handoff of the newest review result already taken back, for a retried board task. */
async function storedReviewHandoffOf(slice) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const resultPath = reviews[index]?.resultPath
    if (typeof resultPath !== 'string' || resultPath === '') continue
    const sha12 = await fileSha12Of(resultPath)
    if (sha12 === '') return null
    return { role: 'reviewer', artifactPath: resultPath, sha12, schemaVersion: 1 }
  }
  return null
}

/** The workspace entry of one Slice. */
function workspaceOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = workspaces[slice?.workspace]
  if (!isPlainObject(workspace) || typeof workspace.root !== 'string' || workspace.root === '') {
    fail(`${String(slice?.id)} 的工作区 ${String(slice?.workspace)} 不存在`)
  }
  return workspace
}

/** Parsed focus rules from the config, defaulting to the shipped rules. */
function focusRulesOf(config) {
  const raw = Array.isArray(config?.focusRules) ? config.focusRules : DEFAULT_FOCUS_RULES
  return raw.map(parseFocusRule).filter((rule) => rule !== null)
}

/** The focus file of the Slice and the review tier of this Slice. */
async function focusOf(moduleDir, slice, config, pluginRoot) {
  // A Slice with no design (A1 / a design the user skipped) still has the real inputs the user chose at
  // `slice-start`: `slice.focus` and `slice.reviewTier`. They are the fallback, never an invention - an
  // older Slice without them reads exactly as before.
  const designFocus = slice?.design ? slice.design.focus : undefined
  const chosenFocus = designFocus === undefined || designFocus === null ? slice?.focus : designFocus
  const focus = await loadFocus(chosenFocus, { pluginRoot, moduleDir, config })
  const tierCandidates = [slice?.design?.reviewTier, slice?.reviewTier]
  const chosen = tierCandidates.find((tier) => TIERS.includes(tier))
  const tier = chosen ?? focus.tier
  return { focus, tier }
}

/**
 * The review standard the user configured, resolved exactly like every other document path: a
 * relative path is looked up under the plugin root first, the old directory still answers, and the
 * shipped file is used when the setting is empty. The resolved file goes into the Reviewer task book
 * and the review package, so a Reviewer reads the standard the setting names, not a hard-coded one.
 * @param context - action context, needs `pluginRoot` and `config`
 * @returns `{ path, exists, source, warning? }` from `resolveDocPath`
 */
async function reviewStandardOf(context) {
  const pluginRoot = String(context?.pluginRoot ?? '')
  return resolveDocPath(context?.config?.reviewStandard, {
    defaultPath: DEFAULT_REVIEW_STANDARD_PATH,
    aliases: LEGACY_REVIEW_STANDARD_ALIASES,
    pluginRoot,
    legacyBase: join(pluginRoot, 'skills', 'slice-pipeline')
  })
}

/**
 * The route and reasoning effort a built-in re-dispatch has to keep. A record written by the first
 * dispatch carries the pair it really handed to the child, so a later settings edit cannot silently swap
 * the model of a round that is already out; a record written before that field existed falls back to the
 * settings in force now, which is all the old record knows.
 * @param config - plugin config
 * @param tier - the effective tier
 * @param builtinDispatch - the recorded `builtinDispatch` of the round, or null
 * @returns `{ route, effort }`
 */
function recordedBuiltinDispatchOf(config, tier, builtinDispatch) {
  const live = reviewDispatchOf(config, tier)
  if (!isPlainObject(builtinDispatch)) return live
  return {
    route: typeof builtinDispatch.route === 'string' ? builtinDispatch.route : live.route,
    effort: typeof builtinDispatch.effort === 'string' ? builtinDispatch.effort : live.effort
  }
}

/**
 * The result file one built-in dispatch expects. The first dispatch keeps the fixed path of the round;
 * a re-dispatch gets its own file, so a result written by the child of an older dispatch can never be
 * taken back as the answer of the new one.
 * @param moduleDir - absolute module directory
 * @param sliceId - Slice id
 * @param partId - part id
 * @param round - review round
 * @param dispatchId - the dispatch this file belongs to, or null for the first one
 * @returns the absolute result path
 */
function builtinResultPathOf(moduleDir, sliceId, partId, round, dispatchId) {
  if (dispatchId === null || dispatchId === '') return reviewResultPathOf(moduleDir, sliceId, partId, round)
  return join(resultsDirOf(moduleDir, sliceId), `${partId}-R${round}-review-${dispatchId}.json`)
}

/**
 * The reasoning effort the external channel may hand to its CLI: only the effective tier's own
 * `reviewTiers.<档位>.effort`. The built-in fallback to `reasoningEfforts.reviewer` stays out of it,
 * because handing that value to an external runner would override the runner's own default with a
 * setting the user never meant for the external channel. An empty value means "no explicit effort".
 * @param config - plugin config
 * @param tier - the effective tier
 * @returns the configured effort, or `''`
 */
function externalTierEffortOf(config, tier) {
  const tiers = isPlainObject(config?.reviewTiers) ? config.reviewTiers : DEFAULT_REVIEW_TIERS
  const configured = isPlainObject(tiers[tier]) ? tiers[tier] : {}
  return typeof configured.effort === 'string' ? configured.effort : ''
}

/** Route and effort of one review tier, falling back to the reviewer role. */
function reviewDispatchOf(config, tier) {
  const tiers = isPlainObject(config?.reviewTiers) ? config.reviewTiers : DEFAULT_REVIEW_TIERS
  const configured = isPlainObject(tiers[tier]) ? tiers[tier] : {}
  const route = typeof configured.route === 'string' && configured.route !== ''
    ? configured.route
    : (config?.roles?.reviewer ?? '')
  const effort = typeof configured.effort === 'string' && configured.effort !== ''
    ? configured.effort
    : (config?.reasoningEfforts?.reviewer ?? '')
  return { route, effort }
}

/**
 * The exact route/effort tuple a tier really names, normalized the way the live strong-review
 * classifier compares it. A tuple without a provider/model route and an explicit effort is not a
 * compliant strong tuple: it is returned as null instead of being filled from a default.
 * @param config - plugin config
 * @param tier - `high`, `standard` or `light`
 * @returns `{ provider, model, effort }` or null
 */
function reviewTierTupleOf(config, tier) {
  const { route, effort } = reviewDispatchOf(config, tier)
  const parsed = splitRoute(typeof route === 'string' ? route : '')
  const provider = String(parsed.provider ?? '').trim()
  const model = String(parsed.model ?? '').trim()
  const effortText = typeof effort === 'string' ? effort.trim() : ''
  if (provider === '' || model === '' || effortText === '') return null
  return { provider, model, effort: effortText }
}

function sameReviewTuple(left, right) {
  return left !== null && right !== null
    && left.provider === right.provider && left.model === right.model && left.effort === right.effort
}

/**
 * The effective tier of one new, built-in, whole-slice formal V2 round that carries the frozen
 * whole-slice strong-review requirement.
 *
 * A formal V2 delivery may freeze `strongReview.required` while the design's base tier is light or
 * standard. The host classifies only the exact configured high-tier route/effort tuple as strong
 * (`live-route.js`), so dispatching the lighter tier can never satisfy that requirement and forces a
 * second whole-slice review. The first full round therefore takes the real configured high tier
 * itself, keeping the original base tier and stating why; an already-high round or a tier whose real
 * tuple is identical to the high tuple is left untouched. Increment rounds, re-dispatches of an
 * already-issued route, external rounds and non-formal slices never enter this decision.
 * @param options - `{ tierInfo, config, slice, formalDelivery, reviewScope, reviewerExternal }`
 * @returns `{ tierInfo, problem }`; `problem` is non-empty when the formal requirement exists but no
 *   compliant high tuple is configured (no dispatch may be issued with a made-up qualification)
 */
export function strongReviewTierInfoOf({
  tierInfo, config, slice, formalDelivery = false, reviewScope = 'full', reviewerExternal = false
} = {}) {
  if (reviewerExternal === true || reviewScope !== 'full' || formalDelivery !== true) {
    return { tierInfo, problem: '' }
  }
  if (!deliveryStrongReviewRequiredOf(slice)) return { tierInfo, problem: '' }
  if (!isPlainObject(tierInfo) || tierInfo.tier === 'high') return { tierInfo, problem: '' }
  const highTuple = reviewTierTupleOf(config, 'high')
  if (highTuple === null) {
    return {
      tierInfo,
      problem: '这一片的正式 V2 交付已冻结整片强审硬要求，这一轮是内置整片全量审查，但配置里解析不出合规的 high 档'
        + '（reviewTiers.high 或 roles.reviewer / reasoningEfforts.reviewer 需要可用的路由和非空推理档）：'
        + '不能补造强审资格；这次没有派发、没有写任务书'
    }
  }
  if (sameReviewTuple(reviewTierTupleOf(config, tierInfo.tier), highTuple)) {
    return { tierInfo, problem: '' }
  }
  return {
    tierInfo: {
      tier: 'high',
      baseTier: tierInfo.baseTier,
      reason: `${String(tierInfo.reason ?? '')}；这一片的正式 V2 交付已冻结整片强审硬要求，`
        + `这一轮是内置整片全量审查，按配置的 high 档派发（保留基准档位 ${String(tierInfo.baseTier ?? '')}）`
    },
    problem: ''
  }
}

/**
 * Read the shared review rules and split them into the sections a review package inlines. The file is the
 * only source of those rules, so a missing file or a section that was deleted stops the round with the
 * path in the message; inlining a shorter rule set without saying so would change the judgement silently.
 * @param commonPath - absolute path of the shared rules file (`focus/common.md`)
 * @returns the `parseCommonRules` result
 */
async function commonRulesOf(commonPath) {
  let text
  try {
    text = await readFile(commonPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`共用审查规则文件读不到：${commonPath}。请先确认插件安装完整，再重新检查后安排审查。`)
    throw error
  }
  return parseCommonRules(text, commonPath)
}

/**
 * The self-contained rule set of one review round: which focuses the files of the round really belong
 * to, the points and split checks of each, and the core rules of the languages they hit. The two
 * renderers stay pure, so every focus file is read here, before anything is written.
 * @param options - `{ slice, files, focus, moduleDir, context, maxItemsPerSection }`; the last one is the
 *   rule-supply cap of the effective tier, `0` meaning every item
 * @returns the `resolveDomainRules` result, awaited by the caller
 */
async function domainRulesOf({ slice, files, focus, moduleDir, context, maxItemsPerSection = 0, scope } = {}) {
  return resolveDomainRules({
    scope: Array.isArray(scope) ? scope : (Array.isArray(slice?.scope) ? slice.scope : []),
    patchFiles: Array.isArray(files) ? files : [],
    profiles: effectiveCodeProfiles(context?.config),
    defaultFocus: String(focus?.key ?? ''),
    pluginRoot: context?.pluginRoot,
    moduleDir,
    config: context?.config,
    mode: 'review',
    maxItemsPerSection
  })
}

/**
 * Re-check the frozen V2 policy before a review uses live standards.
 *
 * Review-render must not read a newer version of a standard than the one the candidate was checked
 * against. A changed standard, an effective matching change or a policy that does not bind the hit is
 * reported here without rewriting anything; the formal check path has to freeze a new candidate.
 * @param options - `{ slice, scope, patchFiles, focus, context }`
 * @returns `{ ok, gaps }`
 */
async function verifyFrozenPolicyRulesOf({ slice, scope, patchFiles, focus, context } = {}) {
  if (!isTeamDelivery(slice)) return { ok: true, gaps: [] }
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null) return { ok: true, gaps: [] }
  const policy = deliveryPolicyOf(slice)
  if (policy === null) {
    return { ok: false, gaps: ['这一片的交付记录里没有可用的冻结政策'] }
  }
  if (String(candidate.policyId ?? '') !== String(policy.policyId ?? '')) {
    return { ok: false, gaps: ['当前候选不是按现在冻结的政策生成的'] }
  }
  return policyRuleVerificationOf({
    policy,
    profiles: effectiveCodeProfiles(context?.config),
    pluginRoot: typeof context?.pluginRoot === 'string' ? context.pluginRoot : '',
    scope: Array.isArray(scope) ? scope : (Array.isArray(slice?.scope) ? slice.scope : []),
    patchFiles: Array.isArray(patchFiles) ? patchFiles : [],
    focus: typeof focus?.key === 'string' ? focus.key : (typeof focus === 'string' ? focus : '')
  })
}

/**
 * The complete machine diff files of the archived check that froze the current candidate.
 *
 * The approved mapping was resolved against every real file of that check's diff. An increment round
 * or a clipped human-review view carries only part of those files, and a later read-only check may even
 * have no patch while the candidate stays frozen, so the mapping has to be verified on the candidate's
 * own archived machine diff while the Reviewer still reads only the human view and the round's own
 * files. A missing, unreadable or replaced candidate check, or a snapshot that cannot be matched to the
 * archived machine check, is refused instead of falling back to the last entry of `checks`.
 * @param options - `{ moduleDir, slice, sliceId }`
 * @returns `{ ok: true, files: string[] | null }` (null when there is no frozen candidate) or
 *   `{ ok: false, problem }`
 */
async function frozenCheckRuleFilesOf({ moduleDir, slice, sliceId } = {}) {
  if (!isTeamDelivery(slice) || deliveryCandidateOf(slice) === null) return { ok: true, files: null }
  // Old V2 experiments predate the source-bound policy. Their rule verification is the legacy no-op in
  // verifyFrozenPolicyRulesOf and never reads the complete machine diff, so they stay on the old path.
  if (deliveryPolicyShapeOf(deliveryPolicyOf(slice)) !== 'new') return { ok: true, files: null }
  const patch = await frozenCandidatePatchFilesOf({ moduleDir, slice, sliceId })
  if (patch.ok !== true) {
    return { ok: false, problem: `冻结候选对应的完整机器差异读不出来或对不上：${patch.problem}` }
  }
  if (!Array.isArray(patch.files) || patch.files.length === 0) {
    return { ok: false, problem: '冻结候选对应的完整机器差异里没有可核对的真实文件' }
  }
  return { ok: true, files: patch.files }
}

/** Keep a board failure as a warning. */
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

/** Settle a task created by a dispatch whose material never published, and name the outcome. */
async function cleanupUndispatchedReviewTask({ context, agent, taskId }) {
  if (taskId === null) return '这次没有建成审查任务，没有任务需要清理'
  const done = await markCompleted({ teams: context.teams, agent, taskId })
  return done.ok
    ? `审查任务 ${taskId} 已按未派发收尾，不能再领取`
    : `审查任务 ${taskId} 仍需清理（${String(done.warning ?? '任务板没有收下收尾')}）`
}

/** Summary of every problem a stopped dispatch found. */
function dispatchText(action, dispatch) {
  const notes = Array.isArray(dispatch?.notes) ? dispatch.notes : []
  const problems = Array.isArray(dispatch?.problems) ? dispatch.problems : []
  return [...notes, `${action} 停下来了，需要你先处理：`, ...problems.map((item) => `- ${item}`)].join('\n')
}

/**
 * Add the one thing a finished ingest may still owe — completing its team task — to a visible answer.
 * @param text - the answer built so far
 * @param warning - the board warning, or null when the task was completed
 * @returns the text, with the retry line appended when the board refused
 */
function withBoardNote(text, warning) {
  if (warning === null || warning === undefined) return text
  return `${String(text ?? '')}\n提醒：${warning}；再调用一次 review-ingest 只会补办这个任务的完成，不会重新收件。`
}

/** Reviewer child agent name of one round. */
function reviewerNameOf(partId, round, slice) {
  return childNameOf({ role: 'reviewer', id: partId, slice, detail: `-r${String(round)}` })
}

/**
 * The child name a dispatch asks the Lead to use. The first dispatch of a round keeps the plain round
 * name; a re-dispatch adds a short marker of its own dispatch id, because the host keeps the children of a
 * session and refuses to start a second one under a name that is already taken. The marker is lower-case
 * letters and digits only, so the name stays within the host's naming rules.
 * @param options - `{ partId, round, dispatchId, redispatch }`
 * @returns the name, at most 32 characters
 */
function reviewerNameForDispatch({ partId, round, dispatchId, redispatch = false, slice } = {}) {
  const base = reviewerNameOf(partId, round, slice)
  if (redispatch !== true) return base
  const marker = String(dispatchId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(-6).toLowerCase()
  return marker === '' ? `${base}-retry` : `${base}-${marker}`.slice(0, 32)
}

/** A copy of the Slice whose board forgets the listed task slots, so ensureBoard rebuilds them. */
function sliceForBoard(slice, dropSlots = []) {
  const board = isPlainObject(slice?.board) ? slice.board : null
  if (board === null) return slice
  const tasks = { ...(isPlainObject(board.tasks) ? board.tasks : {}) }
  for (const slot of dropSlots) delete tasks[slot]
  return { ...slice, board: { ...board, tasks } }
}

/**
 * Stop the Slice because the dispatch budget of its current part is used up.
 * @param action - action name shown in the text
 * @param options - `{ moduleDir, module, sliceId, slice, config, context, extra, budgetKey }`; `extra`
 *   is an optional draft mutator applied before the stop is recorded, `budgetKey` names the part
 *   whose budget is short when that is not the part the Slice is working on, and `unreceived` marks
 *   a stop that happened before this round delivered any result
 * @returns the `needsUser` action result
 */
async function budgetStop(action, {
  moduleDir, module, sliceId, slice, config, context, extra, budgetKey, unreceived, deliveryGate = null,
  writeGuard = null, beforeCommit = null, beforeSelect = null
}) {
  const detail = `${sliceId} 这一段的派发次数用完了（${budgetText(slice, config)}）；要和用户商量后再加次数。`
  // The stop itself does not drop a watch; a caller whose `extra` does (a round that will never be
  // answered) settles the timer that goes with it through the same comparison every other receipt uses.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    if (typeof extra === 'function') extra(draft)
    stopSlice(draft, sliceId, 'budget', detail, at)
    // The part whose budget is short is remembered, so adding dispatches later goes to that part
    // instead of the one the Slice happens to be on. `unreceived` separates "the budget ran out
    // before this round delivered anything" from "the round was received and the next step is short".
    const target = findSlice(draft, sliceId)
    const marks = {}
    if (typeof budgetKey === 'string' && budgetKey !== '') marks.budgetKey = budgetKey
    if (unreceived === true) marks.unreceived = true
    if (Object.keys(marks).length > 0) target.blockedReason = { ...target.blockedReason, ...marks }
    return null
  }, composeWriteOptionsOf(deliveryGate, { writeGuard, beforeCommit, beforeSelect }))
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
  })
  await cancelClearedReminder({
    context, agent: context?.exec?.agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  return {
    ok: false,
    needsUser: true,
    reason: detail,
    handoff: null,
    text: withDocWarning(`${action} 停下来了：${detail}`, updated.docWarning)
  }
}

/**
 * Mark the newest review task as completed. When the board refuses, the task id is kept on the Slice
 * so the same session can finish only that task later instead of taking the result back again.
 * @param options - `{ teams, agent, slice, moduleDir, sliceId, at }`
 * @returns `{ ok, warning }`; a board problem is a warning, never a thrown error
 */
async function completeReviewTask({ teams, agent, slice, moduleDir, sliceId, at }) {
  // A Slice on the delivery protocol has no fixed review task: a recorded old board is history and is
  // neither completed nor rewritten here.
  if (isTeamDelivery(slice)) return { ok: true, warning: null }
  const board = isPlainObject(slice?.board) ? slice.board : null
  const taskId = isPlainObject(board?.tasks?.review) ? board.tasks.review.id : null
  if (taskId === null) return { ok: true, warning: null }
  const done = await completeOrKeepPending({ teams, agent, taskId, slot: 'review', at })
  if (done.pending !== null) await keepPendingBoardTask({ moduleDir, sliceId, pending: done.pending })
  return { ok: done.ok, warning: done.warning }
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

/** Issues of one review round, as stored in the module document. */
function roundIssuesOf(slice, partId, round) {
  return (Array.isArray(slice?.issues) ? slice.issues : [])
    .filter((issue) => issue?.part === partId && issue?.round === round)
}

/**
 * Round of the newest review of one part whose result came back and still counts. It is the only round
 * a later review may compare against: a record that never took a result back has no conclusion, and a
 * void record describes code that is gone. Round numbers are never reused, so the newest round and the
 * previous round are not always one apart.
 * @param reviews - every review record of the Slice
 * @param partId - part id
 * @returns the round number, or null when no round of this part ever finished
 */
function previousRoundOf(reviews, partId) {
  let found = null
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (review?.part !== partId) continue
    if (!isLiveReview(review) || review?.ingestedAt == null) continue
    if (!Number.isInteger(review?.round)) continue
    if (found === null || review.round > found) found = review.round
  }
  return found
}

/**
 * The registered review record of one part and round, or null. The round numbers of one part are never
 * reused, so this is the record a verification round reads its advice issuance from.
 * @param slice - one Slice record
 * @param partId - part id
 * @param round - review round number
 * @returns the review record, or null
 */
function reviewRecordOfRound(slice, partId, round) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  return reviews.find((item) => isPlainObject(item) && item.part === partId && item.round === round) ?? null
}

/**
 * Issue ids the previous round handed to the fix step; the Reviewer has to answer each one. Both the
 * package table and the ingest check use this list, so they can never disagree.
 * @returns the issue ids, in fix-list order
 */
async function previousFixIds(moduleDir, sliceId, partId, previousRound, previousIssues) {
  if (!Number.isInteger(previousRound) || previousRound < 1) return []
  const issuesPath = fixIssuesPathOf(moduleDir, sliceId, partId, previousRound)
  try {
    const value = await readJsonFile(issuesPath, '上一轮修复清单')
    return (Array.isArray(value?.issues) ? value.issues : [])
      .map((issue) => issue?.id)
      .filter((id) => typeof id === 'string' && id !== '')
  } catch {
    return (Array.isArray(previousIssues) ? previousIssues : [])
      .filter((issue) => issue?.status !== 'closed' && issue?.question !== true
        && (issue?.severity === 'red' || (issue?.mustFix !== null && issue?.mustFix !== undefined) || issue?.severity === 'yellow'))
      .map((issue) => issue.id)
  }
}

/**
 * The rows of the previous-round table: the issues of the previous fix list, in list order, with the
 * last reply of the Tasker attached by the package renderer.
 * @returns the issues to render, in fix-list order
 */
async function previousIssuesForTable({ moduleDir, sliceId, partId, previousRound, slice, round }) {
  const ids = isConvergent(slice)
    ? (await previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice, round })).allowed
    : await previousFixIds(
      moduleDir, sliceId, partId, previousRound, roundIssuesOf(slice, partId, previousRound)
    )
  const byId = new Map((Array.isArray(slice?.issues) ? slice.issues : []).map((issue) => [issue?.id, issue]))
  return ids.map((id) => byId.get(id)).filter((issue) => issue !== undefined)
}

/**
 * Whether the caller count of this increment cannot be trusted. Any of these means the number is
 * unknown, and the round has to become a full review instead of trusting "no callers".
 *
 * Only the key interface symbols decide this: an ordinary internal function that is missing from the
 * index or that ran out of time is reported in the package but no longer forces a full review.
 * @param options - `{ symbols, interfaceSymbols, truncated, untrackedLayoutChange, callers }`; the
 *   `symbols` fallback keeps every older caller working
 * @returns true when the caller count cannot be used
 */
export function callersAreUnknown({ symbols, interfaceSymbols, truncated, untrackedLayoutChange, callers } = {}) {
  if (untrackedLayoutChange === true) return true
  const target = Array.isArray(interfaceSymbols) ? interfaceSymbols : symbols
  if (!Array.isArray(target) || target.length === 0) return true
  if (truncated === true) return true
  const skipped = Array.isArray(callers?.skipped) ? callers.skipped : []
  if (skipped.some((symbol) => target.includes(symbol))) return true
  const results = Array.isArray(callers?.results) ? callers.results : []
  return target.some((symbol) => {
    const result = results.find((entry) => entry?.symbol === symbol)
    return result === undefined || result.ok !== true
  })
}

/** The decoded files and line counts of one diff between two snapshots. */
async function patchSummaryOf(gitDir, from, to) {
  const raw = await diffCommits(gitDir, from, to)
  const decoded = Buffer.from(raw, 'latin1').toString('utf8')
  const stats = parsePatchStats(decoded)
  return {
    raw,
    decoded,
    stats,
    files: stats.files.map((file) => String(file?.path ?? '')),
    lines: stats.added + stats.removed
  }
}

/** The original bytes of one range with whole-function context, ordered in latin1 form. */
async function contextPatchOf(gitDir, from, to) {
  const raw = await diffCommits(gitDir, from, to, { functionContext: true })
  return orderPatch(raw).text
}

/** What makes a changed interface a full review on its own, without spending a lookup first. */
function strictFullReasonOf(interfaceChange) {
  if (interfaceChange?.untrackedLayoutChange === true) {
    return '接口变了，改动里有无法只靠调用方确认影响面的共享布局或类型定义'
  }
  if (interfaceChange?.interfaceSymbolsTruncated === true) {
    return `接口变了，关键接口函数超过 ${SYMBOL_INPUT_LIMIT} 个，没有全部查调用方`
  }
  return '接口变了，但没有提取到可以查调用方的关键接口函数'
}

/**
 * The product-first view of one patch for the scope decision. The review package shows the same split,
 * so the round is planned from the product change the Reviewer will really read and the symbol lookup
 * only spends its budget on product names.
 * @param text - decoded patch text
 * @param focus - the round focus, as the material reader takes it
 * @returns `{ material, productFiles, productLines, productText }`
 */
function productViewOf(text, focus) {
  const material = reviewMaterial(String(text ?? ''), { focus })
  return {
    material,
    productFiles: Array.isArray(material.productFiles) ? material.productFiles : [],
    productLines: Number.isInteger(material.productLines) ? material.productLines : 0,
    productText: String(material.productText ?? '')
  }
}

/**
 * Decide whether this round reviews everything or only the increment, and why. The first matching
 * rule wins, in the order fixed by the design: an explicit request, product files never touched
 * before, a large product increment, an interface change with many or unknown callers.
 *
 * The scope is judged on the product change only: ordinary test edits are shown as a bounded summary
 * and never inflate a round into a full review. A small product change (at most `SMALL_PRODUCT_LINES`
 * lines) is not turned into a full review merely because it is large next to the first round; only
 * files, interface and caller evidence can do that. Verification material that could hide a weaker
 * proof is still kept in full depth by the package itself.
 *
 * Only the key interface symbols decide the caller rule. An ordinary internal function that is not in
 * the index, times out or runs out of the round budget is written into the package but does not turn
 * a small increment into a full review.
 * @param options - `{ params, gitDir, partBase, commit, priorReviews, root, collectCallersFn, focus,
 *   humanMaterialOf }`; `collectCallersFn` replaces `collectCallers` in tests and must return
 *   `{ results, skipped }`; `humanMaterialOf(from, to)` returns the human-review text of one range when
 *   the workspace derives one (a P4 workspace drops automatic `.meta` sections), so the product
 *   statistics are measured on the material the Reviewer really gets, and `null` keeps the machine view
 * @returns `{ scope, reason, interfaceChange, callers, incrementText, incrementStats, productStats }`
 */
export async function decideReviewScope({
  params, gitDir, partBase, commit, priorReviews, root, collectCallersFn, focus, humanMaterialOf
} = {}) {
  const lookup = typeof collectCallersFn === 'function' ? collectCallersFn : collectCallers
  if (params?.full === true) return { scope: 'full', reason: '你要求全量' }
  // The scope is planned on the same text the Reviewer will read. `humanMaterialOf` answers with the
  // human-review text of one range: `''` is a legitimate empty view (a P4 round whose whole change was
  // automatic `.meta` files), while `null` means the view cannot be read reliably (a preview that is
  // not UTF-8). The order is fixed: explicit full first, then this round's own view - an unreadable
  // increment makes any plan impossible, so it goes full, while a truly empty increment is already a
  // complete answer and is judged before any earlier round is read. The earlier rounds are only
  // comparison baselines, so their unreliable previews fall back to the conservative full review.
  const views = new Map()
  const viewOf = async (from, to, summary) => {
    if (typeof humanMaterialOf !== 'function') return { view: productViewOf(summary.decoded, focus) }
    const key = `${from}\u0000${to}`
    if (views.has(key)) return views.get(key)
    // The raw bytes already read for this range go with the request, so the deriver never runs a second
    // `git diff` for a range the scope decision already measured.
    const text = await humanMaterialOf(from, to, summary.raw)
    const value = text === null || text === undefined
      ? { unreliable: true }
      : { view: productViewOf(text, focus), humanText: text }
    views.set(key, value)
    return value
  }
  const previousCommit = priorReviews[priorReviews.length - 1].commit
  const incrementRaw = await patchSummaryOf(gitDir, previousCommit, commit)
  const increment = await viewOf(previousCommit, commit, incrementRaw)
  if (increment.unreliable) {
    return {
      scope: 'full',
      reason: '这一轮的人审 patch 不能用 UTF-8 可靠显示，没法只按增量制定计划，保守全量审'
    }
  }
  // A truly empty human increment (not "primary became empty after material reduction": the derived
  // text itself is empty) is complete on its own: there is no product change to compare with the first
  // round, so the earlier unreliable views must not turn it into a full review.
  if (increment.humanText === '') {
    const interfaceChange = detectInterfaceChange('')
    // There is no product change to look symbols up in: the empty answer is known without starting the
    // caller reader, so a round with no human code never spends (or waits for) one lookup.
    const callers = { results: [], skipped: [], timedOut: false, budgetMs: 0 }
    return {
      scope: 'increment',
      reason: '这一轮人审增量是空的（只有自动配套文件之类），只审增量',
      interfaceChange,
      callers,
      incrementText: await contextPatchOf(gitDir, previousCommit, commit),
      incrementStats: incrementRaw.stats,
      productStats: increment.view.material.productStats
    }
  }
  const previousRaw = await patchSummaryOf(gitDir, partBase, previousCommit)
  const previous = await viewOf(partBase, previousCommit, previousRaw)
  if (previous.unreliable) {
    return {
      scope: 'full',
      reason: '之前那一轮的人审 patch 不能用 UTF-8 可靠显示，没法比较增量，保守全量审'
    }
  }
  const incrementView = increment.view
  const previousView = previous.view
  const newFiles = incrementView.productFiles.filter((file) => file !== '' && !previousView.productFiles.includes(file))
  if (newFiles.length > 0) {
    return { scope: 'full', reason: `增量改到了之前没碰过的文件：${newFiles.join('、')}` }
  }
  // The first round of the part and the previous round are the same range when the part only has one
  // prior review: reusing its diff keeps the scope decision from reading the same range twice.
  const firstRaw = priorReviews[0].commit === previousCommit
    ? previousRaw
    : await patchSummaryOf(gitDir, partBase, priorReviews[0].commit)
  const first = await viewOf(partBase, priorReviews[0].commit, firstRaw)
  if (first.unreliable) {
    return {
      scope: 'full',
      reason: '首轮的人审 patch 不能用 UTF-8 可靠显示，没法比较增量，保守全量审'
    }
  }
  const firstView = first.view
  if (incrementView.productLines > SMALL_PRODUCT_LINES
    && incrementView.productLines > firstView.productLines * 0.4) {
    return {
      scope: 'full',
      reason: `产品增量 ${incrementView.productLines} 行，超过首轮产品 ${firstView.productLines} 行的四成`
    }
  }
  const trustedFiles = await trustedInterfaceFilesForPatch({
    patchText: incrementView.material.primary, gitDir, oldCommit: previousCommit, newCommit: commit
  })
  const interfaceChange = detectInterfaceChange(incrementView.material.primary, { trustedFiles })
  const interfaceSymbols = Array.isArray(interfaceChange.interfaceSymbols) ? interfaceChange.interfaceSymbols : []
  const truncated = interfaceChange.interfaceSymbolsTruncated === true
  // A layout change or a cut-off key symbol list can be judged without a lookup at all: the round
  // will be a full review, so spending one increment lookup would only waste the budget.
  if (interfaceChange.changed && (interfaceChange.untrackedLayoutChange === true
    || interfaceSymbols.length === 0 || truncated)) {
    return { scope: 'full', reason: strictFullReasonOf(interfaceChange), interfaceChange }
  }
  // Symbols come from the product change only: a test helper name would spend one of the bounded lookup
  // slots without saying anything about the product's callers.
  const fromPatch = Array.isArray(interfaceChange.nonInterfaceSymbols)
    ? interfaceChange.nonInterfaceSymbols
    : symbolsFromPatch(incrementView.productText)
  // The key interface symbols take the first slots, then the ordinary internal ones; every name is
  // looked up at most once and no more than the shared input limit.
  const symbols = [...new Set([...interfaceSymbols, ...fromPatch])].slice(0, SYMBOL_INPUT_LIMIT)
  const callers = await lookup(symbols, { root })
  if (interfaceChange.changed) {
    if (callersAreUnknown({
      interfaceSymbols,
      truncated,
      untrackedLayoutChange: interfaceChange.untrackedLayoutChange === true,
      callers
    })) {
      return { scope: 'full', reason: '接口变了，关键接口函数的调用方数量拿不到', interfaceChange, callers }
    }
    const wanted = new Set(interfaceSymbols)
    const results = Array.isArray(callers?.results) ? callers.results : []
    const total = results
      .filter((result) => wanted.has(result?.symbol))
      .reduce((sum, result) => sum + (Array.isArray(result.callers) ? result.callers.length : 0), 0)
    if (total > 10) {
      return { scope: 'full', reason: `接口变了，关键接口函数的调用方共 ${total} 处`, interfaceChange, callers }
    }
  }
  return {
    scope: 'increment',
    reason: '只审这一轮新改的产品内容；普通验证改动只给摘要',
    interfaceChange,
    callers,
    incrementText: await contextPatchOf(gitDir, previousCommit, commit),
    incrementStats: incrementRaw.stats,
    productStats: incrementView.material.productStats
  }
}

/**
 * Next round number of one part: one more than any round this part already used. Invalidated review
 * records count as well, so a round is never numbered twice and never overwrites an older result
 * file, package or task book.
 * @param reviews - every review record of this part, invalidated ones included
 * @param issues - every stored issue of this part
 * @returns the round number to hand out
 */
function nextRoundOf(reviews, issues) {
  let max = 0
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (Number.isInteger(review?.round) && review.round > max) max = review.round
  }
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (Number.isInteger(issue?.round) && issue.round > max) max = issue.round
  }
  return max + 1
}

/** The newest live review round of a Slice that has not delivered a result yet. */
function openReviewOf(slice) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index]
    if (!isLiveReview(review)) continue
    return review.ingestedAt == null ? { review, index } : null
  }
  return null
}

/**
 * Whether one in-flight re-dispatch still stands on the same original round and has a free ledger slot.
 *
 * The original round identity is the open record's index, part, round, task book and dispatch identity:
 * another writer that re-dispatched the same round or delivered a result makes this call stale instead of
 * letting it overwrite a live round. The room is read from the given module snapshot's ledger, including
 * every reservation an original-round registration may have added after an earlier check.
 * @param options - `{ module, sliceId, open, context, partId, pilot }`
 * @returns `{ room, problem }`; `problem` names a changed original round, empty when it still matches
 */
function redispatchVerdictOf({ module, sliceId, open, context, partId, pilot = false }) {
  const slice = findSlice(module, sliceId)
  const latestOpen = openReviewOf(slice)
  const sameRound = slice?.status === 'reviewing'
    && latestOpen !== null
    && open !== null && open !== undefined
    && latestOpen.index === open.index
    && latestOpen.review?.part === open.review?.part
    && latestOpen.review?.round === open.review?.round
    && latestOpen.review?.ingestedAt == null
    && latestOpen.review?.invalidated !== true
    && (latestOpen.review?.taskBookPath ?? null) === (open.review?.taskBookPath ?? null)
    && (latestOpen.review?.builtinDispatch?.dispatchId ?? null) === (open.review?.builtinDispatch?.dispatchId ?? null)
    && (latestOpen.review?.dispatch?.dispatchId ?? null) === (open.review?.dispatch?.dispatchId ?? null)
  if (!sameRound) {
    return {
      room: false,
      problem: `${sliceId} 第 ${String(open?.review?.round ?? '')} 轮审查已经变了（不再是同一轮、同一任务书或同一派发身份）：`
        + '这次没有派发、没有写任务书，也没有动原有效轮；请重新读取 status 后再调用 review-render'
    }
  }
  // Only a V2 Slice can be admitted as a ledger pilot; an old-generation Slice that still uses the
  // external Reviewer keeps its per-Slice dispatch counter and must not be read as an exhausted ledger.
  const pilotOn = pilot === true && isTeamDelivery(slice)
  const accounted = v2DispatchAccounted(slice, { pilot: pilotOn })
  const room = accounted
    ? v2DispatchRoomOf({ slice, config: context.config, partId, pilot: pilotOn }) > 0
    : canDispatch(slice, context.config)
  return { room, problem: '' }
}

/**
 * Re-read the live module before one re-dispatch step and judge the original round identity and the
 * latest ledger, read-only. A last free slot that an original-round registration took after an earlier
 * read returns the same zero-write budget refusal; any other state move refuses without writing a book.
 * @param options - `{ moduleDir, current, slice, sliceId, open, context, partId, pilot }`
 * @returns `{ fresh, room, problem, revisionChanged, refusal }`
 */
async function redispatchStateOf({ moduleDir, current, slice, sliceId, open, context, partId, pilot = false }) {
  let fresh
  try {
    fresh = await readModule(moduleDir)
  } catch (error) {
    fail(`重新派发前读不到模块状态（${String(error?.message ?? error)}）；这次没有派发，也没有动原有效轮`)
  }
  const latestOpen = openReviewOf(findSlice(fresh, sliceId))
  const verdict = redispatchVerdictOf({
    module: fresh, sliceId, open: open ?? latestOpen, context, partId, pilot
  })
  const revisionChanged = fresh.revision !== current.revision
  if (verdict.problem !== '') {
    return { fresh, room: false, problem: verdict.problem, revisionChanged, refusal: null }
  }
  if (!verdict.room) {
    return {
      fresh,
      room: false,
      problem: '',
      revisionChanged,
      refusal: v2RedispatchBudgetRefusalOf({
        sliceId, record: latestOpen?.review ?? open?.review ?? null, docWarning: fresh.docWarning
      })
    }
  }
  return { fresh, room: true, problem: '', revisionChanged, refusal: null }
}

/**
 * Free the review task of a round for the successor of a built-in re-dispatch. The host rejects a claim of
 * a task another child already claimed or completed and offers no plain release, so the Lead completes it
 * (the same thing ingest does with a child-claimed task) and reopens it: that puts it back to unowned and
 * pending, the only state a new Reviewer can claim. A task that cannot be freed is a stop, never a
 * half-dispatch that spends budget and leaves the successor rejected at its first step.
 * @param options - `{ teams, agent, slice }`
 * @returns the lines to show the Lead, empty when the task was already claimable
 * @throws when the task cannot be put back to unowned
 */
async function freeReviewTaskForSuccessor({ teams, agent, slice } = {}) {
  // A re-dispatch of a Slice on the delivery protocol gets no fixed review task to free; a recorded old
  // board stays as history instead of being completed and reopened.
  if (isTeamDelivery(slice)) return []
  const taskId = String(slice?.board?.tasks?.review?.id ?? '')
  if (taskId === '') return []
  // The task id belongs to the board of the session that created it. A new Lead session has its own board,
  // where this id means nothing (or, worse, another task): there is nothing to hand over, and ensureBoard
  // rebuilds the round's task for the new session instead.
  if (String(slice?.board?.callerId ?? '') !== String(agent?.id ?? '')) return []
  if (!isPlainObject(teams) || typeof teams.getTask !== 'function') {
    fail(`这一轮的内置审查任务 ${taskId} 读不到，没法确认新的 Reviewer 能不能认领：请重新 check 开新的一轮`)
  }
  const current = await teams.getTask(agent, taskId)
  const status = String(current?.status ?? '')
  if (status === 'pending') return []
  if (status === 'in_progress') {
    const done = await markCompleted({ teams, agent, taskId })
    if (done.ok !== true) {
      fail(`这一轮的内置审查任务 ${taskId} 还挂在上一轮 Reviewer 名下，没法交给新的 Reviewer`
        + `（${String(done.warning ?? '任务板没有收下收尾')}）：请 Lead 在任务板上把这个任务收尾，或重新 check 开新的一轮`)
    }
  }
  const reopened = await reopenTask({ teams, agent, taskId })
  if (reopened.ok !== true || reopened.reopened !== true) {
    fail(`这一轮的内置审查任务 ${taskId} 现在的状态是「${status}」，新的 Reviewer 认领不了`
      + `（${String(reopened.warning ?? '任务板没有把它重新打开')}）：请重新 check 开新的一轮`)
  }
  return [`上一轮认领的内置审查任务 ${taskId} 已经收尾并重新打开，交给这一轮新的 Reviewer 认领。`]
}

/**
 * Re-dispatch one review round instead of opening a new one. Only the delivery side is rebuilt: the
 * part, the round number, the review package, the effective review tier and the team task stay, while a
 * new task book fingerprint (and, for an external CLI, a new dispatch directory) mean the previous
 * delivery can no longer hand anything in. Both channels support it: a built-in round that has not handed
 * its result back is re-sent to a fresh Reviewer with the same material and tier.
 *
 * This is the explicit retry an execution failure, an invalid result or a changed CLI setting needs.
 * It is never automatic, it spends one dispatch of the same budget, and it never writes a review
 * conclusion: the round still has no result until a real one is taken back.
 * @param options - `{ moduleDir, module, slice, sliceId, agent, context, dispatch, record, index, route,
 *   effort }`; `route` and `effort` are the ones this round's review tier names, so a re-dispatch keeps
 *   the model and reasoning the round was opened with instead of falling back to the role defaults
 * @returns the action result; it throws before any write when the saved external model differs from the
 *   model this round was dispatched with
 */
async function resendReview({
  moduleDir, module, slice, sliceId, agent, context, dispatch, record, index, route, effort
} = {}) {
  const external = dispatch.external === true
  // The issuance marker of the round being re-sent is read from the registered round record itself: an
  // old in-flight round stays old, a patchless round keeps its version, and a damaged marker stops the
  // re-dispatch before any material, book or record is produced. The frozen external channel keeps its
  // old format and is not re-versioned.
  const issuance = external ? { version: 0, patchless: false, problem: '' } : adviceIssuanceOf(record)
  if (issuance.problem !== '') fail(issuance.problem)
  // A built-in re-dispatch of a Slice that already fixed the new channel cannot run on an instance
  // without the delivery adapter: stop before any material, book or record is produced. The external
  // channel is admitted by its own branch above (the external adapter and the original session), so the
  // missing built-in adapter is not its problem and must not block this round.
  if (!external) {
    const controlProblem = builtinDispatchProblemOf(slice, context)
    if (controlProblem !== '') fail(controlProblem)
  }
  // A round cannot change its delivery channel halfway: the record, the result file and the receipt rules
  // of the first dispatch belong to that channel, and a switch would leave this round pointing at a
  // result nobody can take back. Refuse before the board, any file or the budget is touched.
  const recordedExternal = isPlainObject(record.dispatch)
  if (recordedExternal !== external) {
    fail(`${sliceId} 第 ${String(record.round ?? '')} 轮已经用${recordedExternal ? '外部 CLI' : '内置 Reviewer'}派发过，`
      + '同一轮不能换成另一条通道；要换通道请重新 check 开新的一轮')
  }
  // The latest ledger and the original round identity are re-read before this entrance rebuilds any
  // index or edits the board: the early pre-check is only an early refusal, and the round being
  // re-dispatched must still be the same live round in the latest record.
  if (isTeamDelivery(slice)) {
    const stateAtEntry = await redispatchStateOf({
      moduleDir, current: module, slice, sliceId, open: { index, review: record },
      context, partId: record.part ?? usageKey(slice), pilot: external
    })
    if (stateAtEntry.refusal !== null) return stateAtEntry.refusal
    if (stateAtEntry.problem !== '') fail(stateAtEntry.problem)
    if (stateAtEntry.revisionChanged) {
      fail(`${sliceId} 第 ${String(record.round ?? '')} 轮重新派发前模块状态变了（版本 ${module.revision} → ${stateAtEntry.fresh.revision}）：`
        + '这次没有派发、没有写任务书，也没有动原有效轮；请重新读取 status 后再调用 review-render')
    }
  }
  await assertTreeMatchesLastCheck(moduleDir, module, slice, context)
  const saved = context.config?.externalAgents?.reviewer ?? {}
  const recordedModel = isPlainObject(record.dispatch) && typeof record.dispatch.model === 'string'
    ? record.dispatch.model
    : ''
  if (external) {
    const savedModel = typeof saved.model === 'string' ? saved.model : ''
    // The same round must not be handed to another model: the package was written for the model that got
    // it first, and the run check compares against the record anyway. Stop before the board, the task
    // book or the budget is touched, so the round keeps its original dispatch until the setting is back.
    if (savedModel !== recordedModel) {
      fail(`外部 Reviewer 的模型在派发之后改过了（这一轮登记的是 ${recordedModel === '' ? 'CLI 默认' : recordedModel}，`
        + `现在设置是 ${savedModel === '' ? 'CLI 默认' : savedModel}）：同一个模型才能重派，`
        + '请恢复原模型后重试，或者重新 check 开新的一轮')
    }
  }
  // A pilot external review round is admitted and accounted by the frozen V2 dispatch quota at
  // registration; the old per-Slice dispatch counter is not spent a second time for it.
  const pilotExternal = external && isTeamDelivery(slice)
  if (pilotExternal) {
    const adapter = context?.deliveryExternal
    if (!isPlainObject(adapter) || typeof adapter.provenance !== 'function') {
      fail(`${sliceId} 这一片走新交付协议，但外部 Reviewer 通道没有安装显式的外部适配（deliveryExternal）：`
        + '这次没有重新派发、也没有写任何状态')
    }
  }
  const resendAccounted = v2DispatchAccounted(slice, { pilot: pilotExternal })
  // A re-dispatch always takes a fresh dispatch slot. For a formal V2 Slice that slot has to come from
  // the frozen delivery ledger (reserved/unknown attempts count against it); for the old generations the
  // per-Slice counter answers.
  const resendRoom = resendAccounted
    ? v2DispatchRoomOf({ slice, config: context.config, partId: usageKey(slice), pilot: pilotExternal }) > 0
    : canDispatch(slice, context.config)
  if (!resendRoom) {
    // A V2 round with no room is refused with **zero writes**: the current reviewing round, its
    // dispatch book, watch and result path stay usable and the original dispatch can still be received.
    // Once the host proves a reservation was not started and a cancel releases it, the same round can
    // be re-dispatched. The old generations keep the historical budget-stop shape.
    if (isTeamDelivery(slice)) {
      return v2RedispatchBudgetRefusalOf({ sliceId, record, docWarning: module.docWarning })
    }
    // Nothing has been received for this round, so it must not be treated as a review with a
    // conclusion: the stop says the re-dispatch budget is gone and leaves the round untouched.
    return budgetStop('review-render', {
      moduleDir,
      module,
      sliceId,
      slice,
      config: context.config,
      context,
      budgetKey: usageKey(slice),
      unreceived: true
    })
  }
  const partId = record.part
  const round = record.round
  const { focus, tier: designTier } = await focusOf(moduleDir, slice, context.config, context.pluginRoot)
  // The recorded tier is the one this round ran with; a record written before the tier fields existed keeps
  // its `tier` as both the effective and the base tier and has no reason to show.
  const tier = TIERS.includes(record.tier) ? record.tier : designTier
  const baseTier = TIERS.includes(record.baseTier) ? record.baseTier : tier
  const tierReason = typeof record.tierReason === 'string' ? record.tierReason : ''
  const tierInfo = { tier, baseTier, reason: tierReason }
  const commonPath = join(resolvedPluginRootOf(context.pluginRoot), 'lib', 'slice-module', 'focus', 'common.md')
  const at = currentTime(context)
  const dispatchId = newDispatchId(at)
  // The successor of a built-in round gets a name of its own: the Lead session already holds the child of
  // the previous dispatch under the round name, and the host refuses a second child with that name. The
  // watch records this same name, so the reminder talks about the child that was really sent.
  const successorName = external
    ? reviewerNameOf(partId, round, slice)
    : reviewerNameForDispatch({ partId, round, dispatchId, redispatch: true, slice })
  const dispatchDir = external ? dispatchDirOf(moduleDir, sliceId, dispatchId) : null
  // A built-in re-dispatch also gets its own task book file: the child of the previous dispatch may open
  // the book it was handed later, and it must still read the material it was dispatched with.
  const taskBookPath = external
    ? dispatchTaskBookPathOf(dispatchDir, 'reviewer')
    : join(tasksDirOf(moduleDir, sliceId), `${partId}-R${round}-review-${dispatchId}.md`)
  // A built-in re-dispatch gets its own result file: the child of the previous dispatch may still be out
  // and must not be able to write into the file the successor was told to use.
  const resultPath = external ? null : builtinResultPathOf(moduleDir, sliceId, partId, round, dispatchId)
  // A Slice on the delivery protocol hands the Reviewer a controlled dispatch: the book and the answer
  // name the destination registration generates for this attempt instead of the fixed result file.
  const v2Reviewer = external !== true && isTeamDelivery(slice) && formalDeliveryOn(context)
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  const incremental = record.scope === 'increment'
  let reviewMaterials = null
  // The files of this round, not the whole scope of the design: an increment round judges only its own
  // files, so the re-dispatched book has to name the standards of those and not the languages of a
  // scope that was never re-read. A record written before this field existed falls back to the scope.
  const roundFiles = Array.isArray(record.files) && record.files.length > 0 ? record.files : scope
  // The frozen mapping is verified on the complete machine diff of the trusted last check, not on the
  // round's human view or increment files; `roundFiles` below still drives the standard display.
  const ruleFiles = await frozenCheckRuleFilesOf({ moduleDir, slice, sliceId })
  if (ruleFiles.ok !== true) {
    fail(`第 ${round} 轮审查不能继续读现在这套规则：${ruleFiles.problem}；`
      + '这次没有写新任务书、没有改动原在途轮，原候选不能继续沿用，先重新 check 开新的一轮')
  }
  const policyRules = await verifyFrozenPolicyRulesOf({
    slice,
    scope,
    patchFiles: ruleFiles.files ?? (Array.isArray(record.files) ? record.files : []),
    focus,
    context
  })
  if (!policyRules.ok) {
    fail(`第 ${round} 轮审查不能继续读现在这套规则：${policyRules.gaps.join('；')}；`
      + '原候选不能继续沿用，先重新 check 开新的一轮')
  }
  // The package handed out with the first dispatch cannot change, so the rebuilt book must name what that
  // package inlined. The snapshot taken at the first render is reused as-is instead of re-deriving the
  // rules from the settings in force now: a later edit to `codeProfiles` or `reviewStandard` would
  // otherwise hand the Reviewer a book that disagrees with the material it points at. An old record
  // without the snapshot is re-derived from the files it recorded, which is all it has.
  const storedRules = isPlainObject(record.rules) ? record.rules : null
  const inlineRules = storedRules !== null
    ? {
      domainFocuses: Array.isArray(storedRules.focusDocs) ? storedRules.focusDocs : [],
      profileResult: isPlainObject(storedRules.languageProfiles) ? storedRules.languageProfiles : undefined
    }
    : await domainRulesOf({ slice, files: roundFiles, focus, moduleDir, context })
  const standard = storedRules !== null && isPlainObject(storedRules.standard)
    ? storedRules.standard
    : await reviewStandardOf(context)
  // The external reasoning effort is re-mapped for the CLI that runs the round now, from the raw effort the
  // first dispatch registered: the tier is fixed, but the compatibility of its effort is a property of the
  // target CLI (AntiGravity refuses `max`). A record written before that field existed falls back to the
  // setting in force now, which is all it knows; the built-in reviewer fallback stays out of it.
  const recordedTierEffort = typeof record.tierEffort === 'string'
    ? record.tierEffort
    : externalTierEffortOf(context.config, tier)
  const externalEffort = external
    ? externalEffortOf({ cli: saved.cli, effort: recordedTierEffort })
    : { effortLevel: '', note: '' }
  // The final read before the board is edited and the new book is staged: the ledger and the original
  // round identity come from the latest record, not from the snapshot this call started with.
  if (isTeamDelivery(slice)) {
    const stateBeforeBoard = await redispatchStateOf({
      moduleDir, current: module, slice, sliceId, open: { index, review: record },
      context, partId: record.part ?? usageKey(slice), pilot: external
    })
    if (stateBeforeBoard.refusal !== null) return stateBeforeBoard.refusal
    if (stateBeforeBoard.problem !== '') fail(stateBeforeBoard.problem)
    if (stateBeforeBoard.revisionChanged) {
      fail(`${sliceId} 第 ${String(record.round ?? '')} 轮重新派发前模块状态变了（版本 ${module.revision} → ${stateBeforeBoard.fresh.revision}）：`
        + '这次没有派发、没有写任务书，也没有动原有效轮；请重新读取 status 后再调用 review-render')
    }
  }
  // A formal controlled whole-slice review is the potential strong review: before the re-dispatched book
  // is published, derive the readable frozen base/candidate source bytes and the required originals from
  // the current frozen candidate so the real Reviewer can actually read them. Failure here publishes no
  // new book and leaves the round as it was.
  if (v2Reviewer && incremental !== true && deliveryCandidateOf(slice) !== null) {
    reviewMaterials = await buildReviewMaterials({
      moduleDir, module, slice, partId, round, check: record.check, publish: true
    })
    if (reviewMaterials.ok !== true) {
      fail(`第 ${round} 轮受控整片强审所需的冻结原文/必需原件没有备齐：${reviewMaterials.problems.join('；')}；`
        + '这次没有写新任务书、没有改动原在途轮')
    }
  }
  // A built-in successor cannot claim a task the previous child still owns: free it before the board is
  // refreshed, so the task book it receives names a task it can really claim.
  const reclaimNotes = external || nativeExecutorActive(context)
    ? []
    : await freeReviewTaskForSuccessor({ teams: context.teams, agent, slice })
  // Every read that can fail is done before the task board is edited, so a re-dispatch that cannot build
  // its book leaves the board describing the previous dispatch instead of one that was never written.
  // A designated executor Lead does not rebuild or take over the root's legacy fixed-slot board.
  const boardResult = nativeExecutorActive(context)
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams,
      agent,
      slice,
      taskBookPaths: { review: taskBookPath },
      slots: ['review'],
      externalSlots: external ? ['review'] : []
    }))
  const board = boardResult.board
  const reviewTaskId = isPlainObject(board?.tasks?.review) ? board.tasks.review.id : null
  // The re-dispatched book names the same frozen requirements and source records as the first package.
  const deliveryRequirement = reviewDeliveryRequirementOf({
    module,
    slice,
    check: (Array.isArray(slice.checks) ? slice.checks : []).find((entry) => entry?.n === record.check)
      ?? (Array.isArray(slice.checks) ? slice.checks.at(-1) : null),
    partId,
    round
  })
  const prompt = external
    ? externalReviewerPrompt({
      module,
      slice,
      partId,
      round,
      commonPath,
      standardPath: standard.path,
      standardExists: standard.exists,
      focusPath: focus.path,
      packagePath: record.packagePath,
      scope,
      reason: record.reason,
      pluginRoot: context.pluginRoot,
      incremental,
      // The re-dispatch keeps the package of the first dispatch, so its patch files are not read again:
      // the files the round recorded say which languages it is about.
      profiles: effectiveCodeProfiles(context.config),
      files: roundFiles,
      inlineRules,
      tierInfo,
      reviewFlow: isConvergent(slice) ? 2 : null
    })
    : withReviewMaterialLines(reviewerPrompt({
      module,
      slice,
      partId,
      round,
      reviewTaskId,
      commonPath,
      standardPath: standard.path,
      standardExists: standard.exists,
      focusPath: focus.path,
      packagePath: record.packagePath,
      resultPath,
      scope,
      reason: record.reason,
      pluginRoot: context.pluginRoot,
      incremental,
      profiles: effectiveCodeProfiles(context.config),
      files: roundFiles,
      inlineRules,
      tierInfo,
      reviewFlow: isConvergent(slice) ? 2 : null,
      adviceVersion: issuance.version,
      transport: isConvergent(slice) ? 'new' : null,
      controlled: v2Reviewer,
      delivery: deliveryRequirement
    }), reviewMaterials)
  // A re-dispatch replaces the watch of the round, so the timer of the dispatch it replaces goes away
  // with it; an external CLI re-dispatch has no timer of its own.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  let written = null
  let nextDispatch = null
  let updated = null
  if (external) {
    // The frozen external channel keeps its original re-dispatch mechanics: its task book is written
    // before the module write and its external dispatch record carries the registered fields.
    written = await writeExternalTaskBook(taskBookPath, prompt)
    nextDispatch = {
      dispatchId,
      role: 'reviewer',
      cli: saved.cli === 'antigravity' ? 'antigravity' : 'claude',
      // The registered model, not the current setting: the two were required to be equal above, and the
      // record is what the run check compares against.
      model: recordedModel,
      effortLevel: externalEffort.effortLevel,
      taskBookPath: written.path,
      sha12: written.sha12,
      cwd: workspaceOf(module, slice).root,
      outDir: dispatchDir,
      sessionId: String(agent.id),
      contractAsOf: module.contract?.asOf ?? null,
      part: partId,
      round,
      check: record.check,
      commit: record.commit,
      at,
      ingestedAt: null,
      resultPath: null,
      ...(isConvergent(slice) ? { reviewFlow: 2 } : {})
    }
    updated = await updateModule(moduleDir, module.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((item, position) => {
        if (position !== index) return item
        const next = { ...item, taskBookPath: written.path, dispatch: nextDispatch }
        if (externalEffort.note === '') delete next.effortNote
        else next.effortNote = externalEffort.note
        return next
      })
      target.status = 'reviewing'
      if (v2Reviewer) markFormalBuiltin(target, { at, source: 'review-render' })
      if (!v2DispatchAccounted(target, { pilot: pilotExternal })) countDispatch(target)
      if (board !== null) target.board = board
      recordDispatchWatch(target, {
        role: 'reviewer', name: successorName, part: partId, round, at,
        controlled: v2Reviewer || pilotExternal
      })
      return null
    })
  } else {
    // The built-in book is staged inside the same store write that publishes the new dispatch record,
    // after the optimistic revision check has passed: a stale call never reaches these writes, so it
    // cannot leave a new task book behind, and the book and the record always name the same bytes.
    try {
      updated = await updateModule(moduleDir, module.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        target.status = 'reviewing'
        // The same write that opens this Reviewer dispatch fixes the formal built-in selection.
        if (v2Reviewer) markFormalBuiltin(target, { at, source: 'review-render' })
        if (!v2DispatchAccounted(target, { pilot: pilotExternal })) countDispatch(target)
        if (board !== null) target.board = board
        // A re-dispatch is a live dispatch again: the watch names the child that was really sent.
        recordDispatchWatch(target, {
          role: 'reviewer', name: successorName, part: partId, round, at,
          controlled: v2Reviewer || pilotExternal
        })
        return null
      }, {
        beforeCommit: async (draft, { original } = {}) => {
          // The locked source is judged again right before the book is written: the original round identity
          // and the latest ledger must still allow one more dispatch, and a slot taken meanwhile is refused
          // before any new book exists.
          if (isTeamDelivery(slice)) {
            const locked = redispatchVerdictOf({
              module: original, sliceId, open: { index, review: record }, context,
              partId: record.part ?? usageKey(slice), pilot: false
            })
            if (locked.problem !== '') {
              const error = new Error(locked.problem)
              error.code = 'ERR_REDISPATCH_ROUND_CHANGED'
              throw error
            }
            if (!locked.room) {
              const error = new Error('这一轮重新派发前最后一个派发额度已经被占满')
              error.code = 'ERR_REDISPATCH_NO_ROOM'
              throw error
            }
          }
          const book = await writeTaskBook(taskBookPath, prompt, { controlled: v2Reviewer, issuanceId: dispatchId })
          written = book
          // The built-in dispatch identity and the result file the successor gets.
          const nextBuiltin = {
            dispatchId,
            name: successorName,
            tool: resolveRoleTool({ config: context.config, role: 'reviewer', tools: context.tools, agent }).tool,
            transport: isConvergent(slice) ? 'new' : null,
            taskBookPath: book.path,
            sha12: book.sha12,
            resultPath: v2Reviewer ? null : resultPath,
            route,
            effort,
            at,
            sessionId: String(agent.id)
          }
          const target = findSlice(draft, sliceId)
          target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((item, position) => {
            if (position !== index) return item
            const next = { ...item, taskBookPath: book.path, builtinDispatch: nextBuiltin }
            // The note explains why the CLI runs below the configured effort; a built-in round that no
            // longer needs one drops the stale sentence. The original raw effort stays as first written.
            if (externalEffort.note === '') delete next.effortNote
            else next.effortNote = externalEffort.note
            return next
          })
        }
      })
    } catch (error) {
      if (reviewMaterials?.ok === true && reviewMaterials.createdRoot === true) {
        try { await rm(reviewMaterials.root, { recursive: true, force: true }) } catch { /* best effort cleanup */ }
      }
      if (error?.code === 'ERR_REDISPATCH_NO_ROOM') {
        return v2RedispatchBudgetRefusalOf({ sliceId, record, docWarning: module.docWarning })
      }
      if (error?.code === 'ERR_REDISPATCH_ROUND_CHANGED') fail(String(error?.message ?? error))
      throw error
    }
  }
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    const rel = sliceRelPath(join(moduleDir, sliceId), written.path)
    if (rel !== null) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: [{ relPath: rel, bytes: writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, external) }]
      })
    }
    registerRoleDispatch(context, {
      moduleDir,
      module: updated.module,
      sliceId,
      role: 'reviewer',
      // Bind the stage this dispatch really is: the review after a fix round of the part is a recheck.
      stage: reviewStageOf(updated.module, findSlice(updated.module, sliceId)) === 'recheck' ? 'recheck' : 'review',
      part: partId,
      round,
      taskBookPath: written.path,
      sha12: written.sha12,
      parentSessionId: String(agent?.id ?? ''),
      at,
      deliveryControlled: v2Reviewer || pilotExternal
    })
  })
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
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    v2Reviewer
      ? `${sliceId} 第 ${round} 轮审查已重新签发任务书（还是这一轮，材料不变，内置 Reviewer，档位 ${tier}，基准档位 ${baseTier}）`
        + `${reviewTaskId === null ? '' : `（任务板卡片 ${reviewTaskId}）`}；尚未交给 Reviewer，先按下面的登记指引登记并发送后再交给 Reviewer。`
      : `${sliceId} 第 ${round} 轮审查重新派发了一次（还是这一轮，材料不变，`
        + `${external ? `外部 CLI ${String(saved.cli ?? '')}，模型 ${recordedModel === '' ? 'CLI 默认' : recordedModel}，` : '内置 Reviewer，'}`
        + `档位 ${tier}，基准档位 ${baseTier}）${reviewTaskId === null ? '' : `（任务 ${reviewTaskId}）`}。`,
    `档位怎么定的：${tierReason}`,
    ...reclaimNotes,
    `审查材料包：${record.packagePath}`,
    `任务书：${written.path}`,
    `任务书指纹：${written.sha12}`
  ]
  if (externalEffort.note !== '') lines.push(`提醒：${externalEffort.note}。`)
  // A built-in round is re-sent to a fresh Reviewer with the same material: the new fingerprint is what
  // makes the old message stale, so the Lead hands the child this new one instead of the old one.
  if (boardResult.warning !== null) lines.push(`提醒：${boardResult.warning}。`)
  // A standard that fell back or was read as content instead of a path has to reach the Lead: the
  // Reviewer task book already names the resolved file, but only here can the setting be fixed.
  if (standard.warning !== undefined) lines.push(`提醒：${standard.warning}`)
  const base = {
    ok: true,
    action: 'review-render',
    sliceId,
    round,
    tier,
    baseTier,
    tierReason,
    scope: record.scope,
    reason: record.reason,
    packagePath: record.packagePath,
    ...(isPlainObject(record.humanPatch) ? { humanPatch: record.humanPatch } : {}),
    taskBookPath: written.path,
    sha12: written.sha12,
    reviewTaskId,
    checklistSize: record.checklistSize,
    convergenceReminderMinutes: convergenceReminderMinutes(context.config),
    codeReview: external ? null : { reviewPath: resultPath },
    handoff: { role: 'reviewer', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 },
    redispatch: true
  }
  if (external) {
    const args = externalArgsOf({
      role: 'reviewer',
      taskBookPath: written.path,
      sha12: written.sha12,
      cwd: nextDispatch.cwd,
      outDir: nextDispatch.outDir,
      dispatchId,
      moduleDir,
      sliceId,
      model: nextDispatch.model,
      label: successorName,
      effortLevel: nextDispatch.effortLevel,
      reviewFlow: isConvergent(slice) ? 2 : null
    })
    lines.push('', externalArgsText({ cli: nextDispatch.cli, args }), '',
      '下一步：审查交回后用 review-ingest 收件，把返回的 resultPath 传进去。')
    if (pilotExternal) {
      lines.splice(lines.length - 1, 0,
        '这一步走新交付协议：先调 delivery-attempt（op=register、channel=external）登记这次派发，'
        + '再把上面的 externalDispatch.args 原样交给 external_agent_run；结果回来后先 delivery-attempt receive 收原件，'
        + '再 review-ingest 解释内容。')
    }
    return {
      ...base,
      resultPath: null,
      externalDispatch: { cli: nextDispatch.cli, args },
      ...(pilotExternal ? { external: true, dispatchId, deliveryPilot: true } : {}),
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  const hint = dispatchHint({
    config: context.config, role: 'reviewer', name: successorName, route, effort,
    tools: context.tools, agent,
    ...(isConvergent(slice) ? { transport: 'new' } : {})
  })
  const reminderNote = dispatchReminderNote(reminder)
  if (reminderNote !== null) lines.push(reminderNote)
  if (v2Reviewer) {
    const guide = dispatchGuideOf({
      slice,
      role: 'reviewer',
      stage: reviewStageOf(updated.module, findSlice(updated.module, sliceId)) === 'recheck' ? 'recheck' : 'review',
      part: partId,
      round,
      taskBookPath: written.path,
      taskBookSha12: written.sha12,
      name: hint.name,
      example: hint.example,
      artifactLabel: '审查结果文件'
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
    resultPath,
    dispatchMessage: dispatchMessage(written.path, written.sha12),
    dispatchHint: hint,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * The check view of a round whose check was skipped or had no baseline. There is no command verdict to
 * read, so the module entry itself is the evidence, and the markers are said in words the package shows:
 * nothing was passed, nothing was measured by a command. The failures and hints the material collection
 * recorded stay visible; a non-empty failure list never reads as a pass.
 * @param slice - the Slice record
 * @param check - the last `slice.checks` entry
 * @returns the check view the review package shows
 */
function materialCheckViewOf(slice, check) {
  const n = Number.isInteger(check?.n) ? check.n : null
  const failures = []
  if (check?.skipped === true) {
    failures.push('这次检查是用户跳过的：没有跑编译或测试命令，也没有判定通过；材料只是当时工作区的真实差异。')
  }
  if (check?.unbased === true) {
    failures.push('这次检查没有基线快照：改动范围按工作区与既有内容的真实差异采集，没有用快照判定。')
  }
  for (const failure of Array.isArray(check?.failures) ? check.failures : []) failures.push(String(failure))
  for (const hint of Array.isArray(check?.hints) ? check.hints : []) failures.push(`提示：${String(hint)}`)
  const verifications = (Array.isArray(slice?.verifications) ? slice.verifications : [])
    .filter((record) => record?.check === n)
  return {
    n,
    passed: check?.passed === true,
    skipped: check?.skipped === true,
    unbased: check?.unbased === true,
    files: Array.isArray(check?.files) ? check.files : (Array.isArray(check?.filesTouched) ? check.filesTouched : []),
    failures,
    verifications,
    patchPath: typeof check?.patchPath === 'string' ? check.patchPath : undefined,
    patchSha256: typeof check?.patchSha256 === 'string' ? check.patchSha256 : undefined
  }
}

/**
 * Move a Slice from the part it is on to its next part after a stage was skipped: the same progression a
 * passed review performs, without any claim that the skipped stage passed. The caller supplies `mutate`
 * for whatever else this write has to record (a skipped review round, a consumed rule); the pending-part
 * marker is deleted here whichever path runs, so a switch can never leave it behind.
 *
 * A manual Slice keeps every part manual: no Tasker task, no task book, no dispatch and no watch. The
 * normal path prepares the next part exactly like a passed review, including the budget stop when the
 * next part cannot be dispatched.
 * @param options - `{ action, moduleDir, module, slice, sliceId, context, agent, at, doneCommit, mutate,
 *   introLines }`
 * @returns `{ kind, ... }`; `kind` is `manual`, `dispatched` or `budget`
 */
async function switchToNextPart({
  action, moduleDir, module, slice, sliceId, context, agent, at, doneCommit, mutate, introLines = []
} = {}) {
  const write = typeof mutate === 'function' ? mutate : () => {}
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const nextIndex = slice.currentPart + 1
  const nextPart = parts[nextIndex]
  // Skipping verify/fix/review does not waive a required command that this check did not really run.
  // The same-round rule (proven paths-not-due exempt) gates every skipped-stage hand-over before any
  // book, dispatch, watch or budget side effect; old generations keep their existing behaviour.
  if (isTeamDelivery(slice)) {
    const lastCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
    const commandGaps = deliveryRequiredCommandGapsOf(slice, lastCheck)
    if (commandGaps.length > 0) {
      return {
        kind: 'command-gap',
        detail: `${sliceId} 的必需命令这一轮没有完成（${commandGaps.slice(0, 3).join('；')}）：`
          + '不能跳过核实、修复或审查直接换到下一段；先补跑必需命令并按同轮规则重新 check，或由用户明确决定是否跳过。'
      }
    }
  }
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const applySwitch = (target, draft) => {
    write(target, draft)
    delete target.pendingNextPart
    target.parts = (Array.isArray(target.parts) ? target.parts : []).map((part, index) => (index === slice.currentPart
      ? { ...part, doneCommit }
      : part))
    target.currentPart = nextIndex
    target.status = 'implementing'
    pointActiveExecutorAt(target, slice, { sliceId, partIndex: nextIndex, manual: slice.manualImplementation === true })
  }
  if (slice.manualImplementation === true) {
    const updated = await updateModule(moduleDir, module.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      applySwitch(target, draft)
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    return {
      kind: 'manual',
      nextPart,
      updated,
      lines: [
        ...introLines,
        `${sliceId} 还有下一段 ${String(nextPart?.id ?? '')}（${String(nextPart?.text ?? '')}）：这一片的实施是手动模式，不派 Tasker、不建任务、不扣派发；改完后直接调用 check。`
      ]
    }
  }
  const prospective = { ...slice, currentPart: nextIndex }
  // One judgment answers the book, the ledger and the old watch of this next-part dispatch: it is the
  // delivery's own only when the controlled adapter is installed, and the old path keeps its old watch.
  const v2NextPart = isTeamDelivery(prospective) && formalDeliveryOn(context)
  // Handing the next part to the same Tasker is a formal dispatch of this Slice: on the delivery
  // protocol the frozen V2 ledger admits and charges it, so the old counter is not asked for it.
  const controlProblem = builtinDispatchProblemOf(slice, context)
  if (controlProblem !== '') fail(controlProblem)
  // The V2 ledger owns this dispatch when the channel is formal: it must still have a free slot (a
  // reserved unknown start counts), otherwise the next part is not switched and nothing is consumed.
  const nextPartRoom = isTeamDelivery(prospective) && v2DispatchAccounted(prospective)
    ? v2DispatchRoomOf({ slice: prospective, config: context.config, partId: usageKey(prospective) }) > 0
    : canDispatch(prospective, context.config)
  if (!nextPartRoom) {
    // The part is not switched and nothing is consumed: after the user adds dispatches the same call can
    // hand the next part over instead of losing it.
    const stopped = await budgetStop(action, {
      moduleDir,
      module,
      sliceId,
      slice: prospective,
      config: context.config,
      context,
      budgetKey: usageKey(prospective)
    })
    return { kind: 'budget', stopped }
  }
  let prepared = null
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    applySwitch(target, draft)
    // The same write that opens this next-part dispatch fixes the formal built-in selection.
    if (isTeamDelivery(target) && formalDeliveryOn(context)) {
      markFormalBuiltin(target, { at, source: 'next-part' })
    }
    if (!v2DispatchAccounted(target)) countDispatch(target)
    // The next part is handed to the same Tasker in this write, so the watch names the part it delivers.
    recordDispatchWatch(target, {
      role: 'tasker',
      name: childNameOf({ role: 'tasker', id: sliceId, slice }),
      part: nextPart?.id ?? null,
      round: null,
      at,
      controlled: v2NextPart
    })
    return null
  }, {
    beforeCommit: async (draft) => {
      prepared = await prepareNextPart({ moduleDir, module, slice, context, agent })
      if (prepared.budgetStopped === true) {
        fail(`${sliceId} 下一段的派发次数刚好用完了：请重新调用 ${action} 再按预算停下处理`)
      }
      const target = findSlice(draft, sliceId)
      if (prepared.board !== null) target.board = prepared.board
    }
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    const rel = sliceRelPath(join(moduleDir, sliceId), prepared?.taskBookPath ?? '')
    if (rel !== null && Number.isSafeInteger(prepared?.taskBookBytes)) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: [{ category: 'tasks', relPath: rel, bytes: prepared.taskBookBytes }]
      })
    }
    if (typeof prepared?.taskBookPath === 'string' && typeof prepared?.sha12 === 'string') {
      registerRoleDispatch(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'tasker',
        stage: 'implementation',
        part: prepared.nextPart?.id ?? null,
        round: null,
        taskBookPath: prepared.taskBookPath,
        sha12: prepared.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at,
        deliveryControlled: v2NextPart
      })
    }
  })
  const reminder = await armDispatchReminder({
    moduleDir,
    module: updated.module,
    sliceId,
    committedRevision: updated.module.revision,
    previousScheduleId,
    context,
    agent
  })
  return {
    kind: 'dispatched',
    nextPart,
    prepared,
    updated,
    reminderNote: dispatchReminderNote(reminder),
    lines: introLines
  }
}

/**
 * Continue a split Slice at review-render after the verification or the fix of its current part was
 * skipped. The progress supervisor (or the ingest / verify short-circuit) already recorded the skip and
 * left `pendingNextPart`; this entrance only performs the part switch the passed stage would have done.
 * It writes no review round and consumes no review rule: the skipped stage is evidence enough, and a
 * second fake review round would misreport the part. The confirmed-but-unfixed problems stay on record.
 * @param options - `{ moduleDir, module, slice, sliceId, context, agent, at, pending }`
 * @returns the action result
 */
async function advanceAfterSkippedStage({ moduleDir, module, slice, sliceId, context, agent, at, pending }) {
  // A skipped verification of a non-final part is parked here. Crossing into the next part hands its
  // implementation out; once a check measures that part, the existing `review-recover` outlet can no
  // longer return to the skipped verification, so the unresolved items would be locked forever. Stop
  // explicitly before the switch and leave the parked state for `review-recover` to resume.
  if (pending.stage === 'verify') {
    const blockers = deliveryVerifySkipBlockersOf(slice)
    if (blockers.length > 0) {
      const shown = blockers.slice(0, 3).join('；')
      fail(`${sliceId} 上一段（${usageKey(slice)}）的核实还有 ${blockers.length} 个未收口项（${shown}）：`
        + '现在进入下一段实施后，下一段的检查会让这次跳过无法补办、把前段未决项永久锁住；已停在换段前，没有进入下一段。'
        + '下一步：带 userQuote 调用 review-recover 返回本段核实并收口，或放弃这一片；未决核实不会被当成通过。')
    }
  }
  // The part is marked done on the tree the last check really measured; a tree that moved since then
  // must be checked again instead of handing the next part a base nobody verified.
  await assertTreeMatchesLastCheck(moduleDir, module, slice, context)
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const doneCommit = typeof lastCheck?.commit === 'string' && lastCheck.commit !== '' ? lastCheck.commit : null
  const recoveryCompleted = pending.recovered === true
  const recovered = recoveryCompleted || isPlainObject(slice.reviewRecovery)
  if (recoveryCompleted && !isPlainObject(slice.reviewRecovery)) fail(`${sliceId} 的恢复记录不完整，不能继续下一段`)
  const stageText = pending.stage === 'verify' ? '问题核实' : '修复'
  const introLines = recovered
    ? [
      !recoveryCompleted
        ? `${sliceId} ${usageKey(slice)} 段还在恢复中，${stageText}按用户要求跳过（原话「${String(pending.userQuote ?? '')}」）；未处理问题保留，不写“通过”。`
        : (pending.stage === 'fix'
          ? `${sliceId} ${usageKey(slice)} 段的恢复补办结束，修复按用户要求跳过（原话「${String(pending.userQuote ?? '')}」）；未修问题保留，不写“通过”。`
          : `${sliceId} ${usageKey(slice)} 段的恢复核实和必要复核已经完成；原审查、检查和恢复记录都保留。`),
      '这次 review-render 是单独显式继续：现在才切换并派发下一段，没有重开上一段审查。'
    ]
    : [
      `${sliceId} ${usageKey(slice)} 段的${stageText}已按用户要求跳过（原话「${String(pending.userQuote ?? '')}」）：这一段不再${pending.stage === 'verify' ? '核实' : '修复'}，也没有任何“通过”。`,
      '已确认但没处理的问题原样留在记录里，报告会明示；这一片还有没做的段，不能就此收尾，现在继续下一段实施。'
    ]
  const switched = await switchToNextPart({
    action: 'review-render',
    moduleDir,
    module,
    slice,
    sliceId,
    context,
    agent,
    at,
    doneCommit,
    introLines,
    mutate: recovered ? (target) => { delete target.reviewRecovery } : undefined
  })
  if (switched.kind === 'budget') return switched.stopped
  if (switched.kind === 'command-gap') {
    return {
      ok: false, needsUser: true, action: 'review-render', sliceId, kind: 'review-contract',
      reason: switched.detail, handoff: null,
      text: `${switched.detail}\n没有签下一段任务书，也没有派发或扣次数。`
    }
  }
  const base = {
    ok: true,
    action: 'review-render',
    sliceId,
    skippedStage: recoveryCompleted ? null : pending.stage,
    recovered,
    pendingNextPart: null,
    status: 'implementing',
    next: 'implement',
    partId: switched.nextPart?.id ?? null
  }
  if (switched.kind === 'manual') {
    return {
      ...base,
      manual: true,
      handoff: null,
      text: withDocWarning(switched.lines.join('\n'), switched.updated.docWarning)
    }
  }
  const lines = [
    ...switched.lines,
    `任务书：${switched.prepared?.taskBookPath}`,
    `任务书指纹：${switched.prepared?.sha12}`,
    '',
    `下一步：把下面这段消息原样发给同一个 Tasker ${switched.prepared?.hint?.name ?? ''}。`,
    '',
    switched.prepared?.message,
    '',
    `派发参数：${switched.prepared?.hint?.example ?? ''}`
  ]
  if (switched.prepared?.warning !== null && switched.prepared?.warning !== undefined) {
    lines.push(`提醒：${switched.prepared.warning}。`)
  }
  if (switched.reminderNote !== null) lines.push(switched.reminderNote)
  return {
    ...base,
    implTaskId: switched.prepared?.implTaskId ?? null,
    taskBookPath: switched.prepared?.taskBookPath ?? null,
    sha12: switched.prepared?.sha12 ?? null,
    implPath: switched.prepared?.resultPath ?? null,
    handoff: {
      role: 'tasker',
      artifactPath: switched.prepared?.taskBookPath,
      sha12: switched.prepared?.sha12,
      schemaVersion: 1
    },
    dispatchMessage: switched.prepared?.message ?? null,
    dispatchHint: switched.prepared?.hint ?? null,
    text: withDocWarning(lines.join('\n'), switched.updated.docWarning)
  }
}

/**
 * Write the review round a user skip at the entrance produces. The record carries the real material the
 * last check measured (files, archived patch, fingerprint, check number) and the user's own words; there
 * is no dispatch, no task book, no budget spend, and no pass. The Slice goes to `report-ready`, where the
 * report can be written from what was really checked; a split Slice with parts left moves on to its next
 * part instead of reporting only the first one.
 * @param options - `{ moduleDir, module, slice, sliceId, context, agent, rule }`
 * @returns the action result
 */
async function recordSkippedReview({ moduleDir, module, slice, sliceId, context, agent, rule }) {
  const at = currentTime(context)
  const partId = usageKey(slice)
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const partIssues = (Array.isArray(slice.issues) ? slice.issues : []).filter((issue) => issue?.part === partId)
  const round = nextRoundOf(reviews.filter((review) => review?.part === partId), partIssues)
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  const record = skippedReviewRecordOf({ slice, partId, round, stage: rule.stage, rule, check, at })
  const binding = reviewCheckBinding(check)
  const scopeText = rule.scope === 'module' ? '整个模块' : rule.scope === 'slice' ? '这一片' : '这一次'
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
  // A skipped review is not a passed review, but for the part it plays the same role in the flow: the
  // work of this part was checked and the user decided not to review it, so a split Slice still has to
  // move on to its remaining parts. Otherwise the report would only ever describe the first part and
  // the remaining implementation would be lost.
  const doneCommit = typeof check?.commit === 'string' && check.commit !== '' ? check.commit : null
  const skippedLines = [
    `${sliceId} 第 ${round} 轮审查按用户的要求跳过了（${stageTextOf(rule.stage)}，${scopeText}）`
      + `${rule.userQuote === '' ? '' : `，用户原话：「${rule.userQuote}」`}。`,
    '没有派 Reviewer、没有扣审查派发次数、没有写审查任务书，也没有任何“通过”的结论。',
    `这一轮记录的是真实材料：第 ${String(binding.n ?? '?')} 次检查`
      + `${binding.skipped ? '（用户跳过，未跑命令）' : binding.unbased ? '（无基线）' : ''}，`
      + `${binding.files.length > 0 ? `涉及 ${binding.files.length} 个文件` : '没有文件清单'}`
      + `${binding.patchPath === null ? '，没有归档补丁' : `，补丁：${binding.patchPath}`}。`
  ]
  if (!hasNextPart) {
    const updated = await updateModule(moduleDir, module.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      // The stage is really skipped: a `once` rule is spent here and the applied stage is recorded on
      // the Slice in the same write that stores the review record, so policy and state cannot disagree.
      consumeSkip(draft, target, rule.stage, {
        at, fromStatus: slice.status, toStatus: 'report-ready', action: 'review-render'
      })
      target.reviews = [...(Array.isArray(target.reviews) ? target.reviews : []), record]
      delete target.pendingNextPart
      target.status = 'report-ready'
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    return {
      ok: true,
      action: 'review-render',
      sliceId,
      round,
      skipped: true,
      stage: rule.stage,
      skipScope: rule.scope,
      userQuote: rule.userQuote ?? '',
      status: 'report-ready',
      next: 'report',
      check: binding,
      files: binding.files,
      patchPath: binding.patchPath,
      patchSha256: binding.patchSha256,
      handoff: null,
      text: withDocWarning([
        ...skippedLines,
        '下一步：调用 report 生成阶段报告；报告会写明这一轮审查被跳过和当时真正的检查状态。'
      ].join('\n'), updated.docWarning)
    }
  }
  // Parts remain: the skip must not swallow the rest of the implementation. The same part switch a
  // passed review performs runs here, with the skipped review round kept as real evidence and no claim
  // that anything was reviewed.
  const switched = await switchToNextPart({
    action: 'review-render',
    moduleDir,
    module,
    slice,
    sliceId,
    context,
    agent,
    at,
    doneCommit,
    introLines: skippedLines,
    mutate: (target, draft) => {
      consumeSkip(draft, target, rule.stage, {
        at, fromStatus: slice.status, toStatus: 'implementing', action: 'review-render'
      })
      target.reviews = [...(Array.isArray(target.reviews) ? target.reviews : []), record]
    }
  })
  if (switched.kind === 'budget') return switched.stopped
  if (switched.kind === 'command-gap') {
    return {
      ok: false, needsUser: true, action: 'review-render', sliceId, kind: 'review-contract',
      reason: switched.detail, handoff: null,
      text: `${switched.detail}\n这一轮审查跳过没有生效，也没有签下一段任务书、派发或扣次数。`
    }
  }
  const base = {
    ok: true,
    action: 'review-render',
    sliceId,
    round,
    skipped: true,
    stage: rule.stage,
    skipScope: rule.scope,
    userQuote: rule.userQuote ?? '',
    status: 'implementing',
    next: 'implement',
    partId: switched.nextPart?.id ?? null,
    check: binding,
    files: binding.files,
    patchPath: binding.patchPath,
    patchSha256: binding.patchSha256
  }
  if (switched.kind === 'manual') {
    return {
      ...base,
      manual: true,
      handoff: null,
      text: withDocWarning(switched.lines.join('\n'), switched.updated.docWarning)
    }
  }
  const lines = [
    ...switched.lines,
    `${sliceId} 还有下一段 ${String(switched.prepared?.nextPart?.id ?? '')}（${String(switched.prepared?.nextPart?.text ?? '')}）：跳过审查不会吞掉它，现在继续实施。`,
    `任务书：${switched.prepared?.taskBookPath}`,
    `任务书指纹：${switched.prepared?.sha12}`,
    '',
    `下一步：把下面这段消息原样发给同一个 Tasker ${switched.prepared?.hint?.name ?? ''}。`,
    '',
    switched.prepared?.message,
    '',
    `派发参数：${switched.prepared?.hint?.example ?? ''}`
  ]
  if (switched.prepared?.warning !== null && switched.prepared?.warning !== undefined) {
    lines.push(`提醒：${switched.prepared.warning}。`)
  }
  if (switched.reminderNote !== null) lines.push(switched.reminderNote)
  return {
    ...base,
    implTaskId: switched.prepared?.implTaskId ?? null,
    taskBookPath: switched.prepared?.taskBookPath ?? null,
    sha12: switched.prepared?.sha12 ?? null,
    implPath: switched.prepared?.resultPath ?? null,
    handoff: {
      role: 'tasker',
      artifactPath: switched.prepared?.taskBookPath,
      sha12: switched.prepared?.sha12,
      schemaVersion: 1
    },
    dispatchMessage: switched.prepared?.message ?? null,
    dispatchHint: switched.prepared?.hint ?? null,
    text: withDocWarning(lines.join('\n'), switched.updated.docWarning)
  }
}

/**
 * The issue ids one new-protocol round may and must answer in `previous`.
 *
 * `required` is the previous round's fix list (and the executed-method records); these must be covered.
 * `allowed` also carries the still-open old blocker ids of the same part that were carried across
 * rounds without a fix list of their own: an old hard/missing/dispute item, including its open
 * descendants, can be confirmed or kept unresolved by its original number. Closed ids, ids of another
 * part and arbitrary/synthetic numbers are never allowed.
 * @returns `{ required, allowed }`; both lists are ordered and de-duplicated
 */
async function previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice, round }) {
  const ids = await previousFixIds(
    moduleDir, sliceId, partId, previousRound, roundIssuesOf(slice, partId, previousRound)
  )
  const partIssues = (Array.isArray(slice?.issues) ? slice.issues : [])
    .filter((issue) => issue?.part === partId && issue?.status !== 'closed')
  // The issues file can be edited after the round; the executed method record is written by this plugin
  // when the fix list is handed out, so it is the second source of the truth. The union means a problem
  // omitted from a later file edit is still asked about, never assumed solved.
  const fromExecuted = partIssues
    .filter((issue) => (Array.isArray(issue.executedRepairs) ? issue.executedRepairs : [])
      .some((entry) => Number.isInteger(previousRound) && entry?.reviewRound === previousRound))
    .map((issue) => issue.id)
  const required = [...new Set([...ids, ...fromExecuted])].filter((id) => {
    const issue = partIssues.find((item) => item?.id === id)
    return issue !== undefined
  })
  return {
    required,
    allowed: [...new Set([...required, ...carriedOpenBlockerIdsOf({ slice, partId, round, partIssues })])]
  }
}

/**
 * The open old issue ids of this part that may still be answered as carried unresolved blockers.
 *
 * Earlier hard/missing/dispute groups of the same part keep their unresolved items across rounds even
 * when no later round re-reported them or wrote a fix list. The open issue itself and any open
 * descendant sharing that lineage are answerable by their old number; closed ids and anything outside
 * the part's unresolved blocker lineage are not. A later round's own new findings are not opened up
 * here: only previously recorded unresolved blocker roots and their descendants count.
 * @param options - `{ slice, partId, round, partIssues }`; `partIssues` are the stored issues of this part
 * @returns the still-open old ids, in stored issue order
 */
function carriedOpenBlockerIdsOf({ slice, partId, round, partIssues }) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  const byId = new Map()
  for (const issue of Array.isArray(slice?.issues) ? slice.issues : []) {
    if (!isPlainObject(issue) || typeof issue.id !== 'string' || issue.id === '') continue
    byId.set(issue.id, issue)
  }
  const roots = new Set()
  const oldIssueIds = new Set()
  for (const review of reviews) {
    if (!isPlainObject(review) || review.part !== partId || review.invalidated === true
      || review.skipped === true || review.ingestedAt == null || review.ingestedAt === undefined) continue
    if (!Number.isInteger(review.round) || !Number.isInteger(round) || review.round >= round) continue
    for (const group of Array.isArray(review.grading?.groups) ? review.grading.groups : []) {
      if (!['hard', 'missing', 'dispute'].includes(gradingTextOf(group?.classification))) continue
      const root = gradingTextOf(group?.rootId) || gradingTextOf(group?.groupId)
      if (root !== '') roots.add(root)
      for (const id of Array.isArray(group?.issueIds) ? group.issueIds : []) {
        const text = gradingTextOf(id)
        if (text !== '') oldIssueIds.add(text)
      }
    }
  }
  if (roots.size === 0 && oldIssueIds.size === 0) return []
  const lineageOf = (issue) => {
    const lineage = new Set()
    const visited = new Set()
    let current = issue
    for (let step = 0; step < 64 && isPlainObject(current); step += 1) {
      const id = gradingTextOf(current.id)
      if (id !== '') {
        if (visited.has(id)) break
        visited.add(id)
        lineage.add(id)
      }
      const root = gradingTextOf(current.rootId)
      if (root !== '') lineage.add(root)
      const next = gradingTextOf(current.continues)
      if (next === '' || !byId.has(next)) break
      current = byId.get(next)
    }
    return lineage
  }
  const ids = []
  for (const issue of Array.isArray(partIssues) ? partIssues : []) {
    if (!isPlainObject(issue) || issue.status === 'closed') continue
    const lineage = lineageOf(issue)
    const matched = [...lineage].some((token) => oldIssueIds.has(token) || roots.has(token))
    if (!matched) continue
    const id = gradingTextOf(issue.id)
    if (id !== '') ids.push(id)
  }
  return ids
}

/**
 * The strict previous coverage of one new-protocol round: exactly the ids that still need an answer,
 * once each, nothing extra. `validateReview` only checked that the listed ids cover the required ones,
 * so a mixed round could still ask the Reviewer about a machine-closed problem or carry another part's
 * issue; the new protocol does not accept that, while old Slices keep the old contract.
 * @param review - the Reviewer's result
 * @param expectation - `{ required, allowed }`; `required` must be covered, `allowed` also lists the
 *   still-open old blocker ids this round may answer
 * @returns a list of problems; empty when the coverage is exact
 */
function previousCoverageProblemsOf(review, expectation) {
  const required = Array.isArray(expectation?.required) ? expectation.required : []
  const allowed = Array.isArray(expectation?.allowed) ? expectation.allowed : required
  const list = Array.isArray(review?.previous) ? review.previous : []
  const seen = new Set()
  const problems = []
  // When no previous fix-list id is required, `validateReview` skips its entry checks; the optional old
  // blocker entries still have to be well-formed so an empty or malformed answer cannot close a hard item.
  if (required.length === 0) {
    for (const entry of list) {
      if (!isPlainObject(entry)) continue
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (!PREVIOUS_STATUSES.includes(entry.status)) {
        problems.push(`previous 里 ${id || '有一条'} 的 status 必须是 ${PREVIOUS_STATUSES.join('、')} 之一`)
      }
      if (gradingTextOf(entry.evidence) === '') {
        problems.push(`previous 里 ${id || '有一条'} 缺少 evidence`)
      }
    }
  }
  for (const entry of list) {
    if (!isPlainObject(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id === '') continue
    if (seen.has(id)) problems.push(`previous 里 ${id} 出现了不止一次`)
    seen.add(id)
  }
  const extra = [...seen].filter((id) => !allowed.includes(id))
  if (extra.length > 0) problems.push(`previous 带了这一轮不该复核的问题：${extra.join('、')}`)
  const missing = required.filter((id) => !seen.has(id))
  if (missing.length > 0) problems.push(`previous 没有覆盖这些问题：${missing.join('、')}`)
  return problems
}

/** How opening the merged `previous` verdict ranks the four Reviewer statuses. */
const PREVIOUS_STATUS_RANK = Object.freeze({
  unresolved: 4,
  'refute-rejected': 3,
  resolved: 2,
  'refute-accepted': 1
})

/** Readable wording of one Reviewer status, used when two same-round verdicts are merged. */
const PREVIOUS_STATUS_TEXT = Object.freeze({
  resolved: '已修复',
  unresolved: '仍未修复',
  'refute-accepted': '反驳成立',
  'refute-rejected': '反驳未接受'
})

/**
 * Merge the `previous` verdicts of every same-book Reviewer original in one round by issue id.
 *
 * A single review keeps its exact old list. When two reviews of the same signed book answer the same
 * already-signed problem, the more open verdict wins (`unresolved` over `refute-rejected` over
 * `resolved` over `refute-accepted`), so a secondary `unresolved` is never swallowed by a primary
 * `resolved`. The merged evidence keeps both sides' bases in a canonical order, and a repair package is
 * carried only when the verdicts that won agree on one; conflicting packages are left to the original
 * issue record instead of picking one. New findings of the other review are never imported here, and a
 * previous entry whose id is neither expected nor named by the primary keeps its old position unchanged.
 * @param options - `{ primary, expected, sideReviews }`; `sideReviews` are the verified same-book peers
 * @returns the merged previous list, in the primary order
 */
function mergedPreviousOf({ primary, expected = [], sideReviews = [] } = {}) {
  const primaryList = (Array.isArray(primary) ? primary : []).filter(isPlainObject)
  const expectedIds = new Set((Array.isArray(expected) ? expected : [])
    .map((id) => gradingTextOf(id)).filter((id) => id !== ''))
  const primaryIds = new Set(primaryList.map((entry) => gradingTextOf(entry.id)).filter((id) => id !== ''))
  const mergeIds = new Set([...primaryIds, ...expectedIds])
  if (mergeIds.size === 0) return Array.isArray(primary) ? primary : []
  const byId = new Map()
  const add = (id, entry) => {
    if (!mergeIds.has(id)) return
    const list = byId.get(id) ?? []
    list.push(entry)
    byId.set(id, list)
  }
  for (const entry of primaryList) add(gradingTextOf(entry.id), entry)
  for (const side of Array.isArray(sideReviews) ? sideReviews : []) {
    if (!isPlainObject(side)) continue
    const list = Array.isArray(side.value?.previous) ? side.value.previous : []
    for (const entry of list) {
      if (!isPlainObject(entry)) continue
      const id = gradingTextOf(entry.id)
      // Only ids the primary or the signed previous list already names are merged: an unrelated new
      // item of the other review is never imported into the old signed set here.
      if (!mergeIds.has(id)) continue
      add(id, entry)
    }
  }
  const mergedById = new Map()
  for (const [id, entries] of byId) {
    if (entries.length === 1) {
      mergedById.set(id, entries[0])
      continue
    }
    const ranked = entries
      .map((entry, index) => ({
        entry,
        index,
        rank: PREVIOUS_STATUS_RANK[gradingTextOf(entry.status)] ?? 0,
        status: gradingTextOf(entry.status)
      }))
    const status = ranked.reduce((best, item) => (item.rank > best.rank ? item : best), ranked[0]).status
    const winning = ranked.filter((item) => item.status === status)
    const evidenceParts = [...new Set(entries.map((entry) => {
      const text = gradingTextOf(entry.evidence)
      if (text === '') return ''
      const label = PREVIOUS_STATUS_TEXT[gradingTextOf(entry.status)]
      return label === undefined ? text : `${label}：${text}`
    }).filter((text) => text !== ''))].sort()
    const evidences = evidenceParts.length === 0
      ? ''
      : evidenceParts.join('；')
    const repairKeys = new Map()
    for (const item of winning) {
      const repair = repairOf(item.entry.repair)
      if (repair === null) continue
      const key = stableMaterialTextOf(repair)
      if (!repairKeys.has(key)) repairKeys.set(key, item.entry.repair)
    }
    const merged = {
      id,
      status,
      evidence: evidences
    }
    if (repairKeys.size === 1) merged.repair = [...repairKeys.values()][0]
    mergedById.set(id, merged)
  }
  const result = []
  const emitted = new Set()
  for (const entry of primaryList) {
    const id = gradingTextOf(entry.id)
    const merged = mergedById.get(id)
    if (merged === undefined) {
      result.push(entry)
      continue
    }
    if (emitted.has(id)) continue
    emitted.add(id)
    result.push(merged)
  }
  // Expected ids the primary did not name cannot happen after coverage validation, but when an old
  // non-convergent review passes them, the merged entry is still appended rather than dropped.
  for (const id of expectedIds) {
    if (emitted.has(id)) continue
    const merged = mergedById.get(id)
    if (merged === undefined) continue
    emitted.add(id)
    result.push(merged)
  }
  return result
}

/**
 * The `previous` entries that may actually be applied to the stored issues.
 *
 * For a V2 pending hard item, only a `resolved` / `refute-accepted` answer that this round's verified
 * facts back (the same closure result grouping used) is allowed to close it. A bare "已修好" without
 * that binding is dropped here so it neither closes the issue nor erases the downstream recheck basis;
 * the old issue stays open and the grouping keeps its hard risk. An issue closed as `invalidated` by a
 * voided round is history only: no later answer may reopen it or rewrite its ending. Ordinary and
 * old-protocol entries keep their existing handling.
 * @param options - `{ slice, partId, previous, verifiedClosures }`
 * @returns the filtered previous list
 */
function previousForApplyOf({ slice, partId, previous, verifiedClosures }) {
  const list = Array.isArray(previous) ? previous : []
  const closures = verifiedClosures instanceof Set ? verifiedClosures : new Set()
  const byId = new Map((Array.isArray(slice?.issues) ? slice.issues : [])
    .filter(isPlainObject)
    .map((issue) => [gradingTextOf(issue.id), issue]))
  return list.filter((entry) => {
    if (!isPlainObject(entry)) return true
    const id = gradingTextOf(entry.id)
    const issue = byId.get(id)
    // A voided round's invalidated record is history only: a later answer about that old number must
    // not reopen it, rewrite its ending or let it settle a fresh report of the same root.
    if (issue !== undefined && gradingTextOf(issue.outcome) === 'invalidated') return false
    if (entry.status !== 'resolved' && entry.status !== 'refute-accepted') return true
    if (issue === undefined || gradingTextOf(issue.part) !== partId) return true
    const classification = gradingTextOf(issue.classification)
    const hard = ['hard', 'missing', 'dispute'].includes(classification)
      || (classification === '' && (issue.severity === 'red' || issue.mustFix === true))
    if (!hard) return true
    return closures.has(id)
  })
}

/**
 * The machine verdict of one new-protocol recheck, computed from the frozen cases and the last real
 * check. Only blockers of the current part that the review plan really has to settle are in the
 * denominator; the frozen cases have to belong to exactly those blockers.
 * @returns `{ frozen, check, assessment, plan, blockers, uncovered, machine }`, or null when this
 *   entrance is not a new-protocol recheck with frozen cases
 */
async function newFlowRecheckOf({ moduleDir, module, slice, sliceId, partId, config, round = null }) {
  if (!isConvergent(slice) || !isPlainObject(slice.frozenCases)) return null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  const frozen = slice.frozenCases
  if (!isPlainObject(check) || !Number.isInteger(check.n)) return null
  if (!Number.isInteger(frozen.check) || check.n <= frozen.check) return null
  if (check.passed !== true || check.skipped === true || check.unbased === true || check.stopped === true) return null
  if (String(check.part ?? '') !== String(partId)) return null
  // A green check with a skipped/missing required command is not a machine-provable round: a user skip
  // or a failed build must never become the basis for machine closure. The proven paths-not-due skip is
  // exempt through the shared same-round rule.
  if (deliveryRequiredCommandGapsOf(slice, check).length > 0) return null
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  // The stored record of this check must be the one this run wrote; a changed or foreign record is no
  // machine evidence at all.
  await readCheckRecord({
    sliceDir: sliceDirOf(moduleDir, sliceId), check, index: checks.length - 1, sliceId, status: slice.status
  })
  // The round answers the problems of the fix list that was really handed out, never a plan recomputed
  // here: once the fix-round ceiling was spent, a plan could already move an ordinary problem to backlog
  // while that problem still waits for its first real review after the fix.
  const partIssues = (Array.isArray(slice.issues) ? slice.issues : [])
    .filter((issue) => issue?.part === partId && issue?.status !== 'closed')
  const previousRound = previousRoundOf(reviews, partId)
  const nextRound = Number.isInteger(round) ? round : (previousRound === null ? 1 : previousRound + 1)
  const issuedIds = previousRound === null
    ? []
    : (await previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice, round: nextRound })).required
  const openIds = new Set(partIssues.map((issue) => issue.id))
  const settleIds = issuedIds.filter((id) => openIds.has(id))
  if (settleIds.length === 0) return null
  const settleIssues = partIssues.filter((issue) => settleIds.includes(issue.id))
  // The secondary acceptance gate comes first: a changed verification basis, contract, authorization or a
  // diff that is not the local fix of exactly these problems refuses every machine pass. Only then are the
  // check's own passed observations handed to `assessCases`, so a refused gate cannot leak passed ids into
  // the previous-round filter or the mixed-round closure.
  const eligible = await machineFixEligibleOf({
    moduleDir, module, slice, frozen, check, blockerIssues: settleIssues
  })
  const observedPassed = Array.isArray(check.observations?.passed) ? check.observations.passed : []
  const assessment = assessCases({
    frozen, check,
    verifications: Array.isArray(slice.verifications) ? slice.verifications : [],
    eligible: eligible.ok ? observedPassed.filter((id) => settleIds.includes(id)) : []
  })
  // Fail closed: an open blocker the issued list does not name (a later edit, a lost file) may not be
  // assumed solved. It stays in the settle set, so the round cannot be closed by machine and the next
  // Reviewer still has to answer it.
  const blockerish = partIssues.filter((issue) => {
    const repair = latestRepairOf(issue)
    return issue?.severity === 'red'
      || (issue?.mustFix !== null && issue?.mustFix !== undefined && issue?.mustFix !== false)
      || issue?.category === 'contract'
      || ['same', 'regression'].includes(repair?.origin)
      || repair?.risk === 'core' || repair?.risk === 'critical'
  })
  const missingBlockers = blockerish.filter((issue) => !settleIds.includes(issue.id)).map((issue) => issue.id)
  const allSettle = [...new Set([...settleIds, ...missingBlockers])]
  const allFrozenIds = new Set(frozen.cases.map((item) => item?.id).filter(Boolean))
  const settleSet = new Set(allSettle)
  const unknownCase = [...allFrozenIds].some((id) => !settleSet.has(id))
  const uncovered = allSettle.filter((id) => !assessment.passed.includes(id))
  const machine = eligible.ok && uncovered.length === 0 && assessment.failed.length === 0
    && !unknownCase && frozen.cases.length > 0
  return { frozen, check, assessment, blockers: allSettle, uncovered, machine, ineligibleReason: eligible.reason }
}

/**
 * Read the trusted old/new file text of a patch from snapshots for the comment-aware interface scan.
 * @param options - `{ patchText, gitDir, oldCommit, newCommit }`
 * @returns a Map for `detectInterfaceChange`, or null when neither side can be read
 */
async function trustedInterfaceFilesForPatch({ patchText, gitDir = '', oldCommit = '', newCommit = '' } = {}) {
  if (typeof patchText !== 'string' || patchText === '') return null
  const oldReader = typeof oldCommit === 'string' && oldCommit !== '' && gitDir !== ''
    ? (path) => readSnapshotFile(gitDir, oldCommit, path)
    : null
  const newReader = typeof newCommit === 'string' && newCommit !== '' && gitDir !== ''
    ? (path) => readSnapshotFile(gitDir, newCommit, path)
    : null
  if (oldReader === null && newReader === null) return null
  return interfaceTrustedFilesOf({ patchText, readOld: oldReader, readNew: newReader })
}

/**
 * The second machine gate, read from the real diff of the fix: the frozen cases prove values, but only a
 * local fix that touched no verification basis, stayed inside the agreed scope and did not move a public
 * interface or the user contract may be closed without a Reviewer. Anything unreadable is a "no", so an
 * unprovable round becomes a directed review instead of a pass.
 * @returns `{ ok, reason }`; reason names the first gate that refused the machine pass
 */
async function machineFixEligibleOf({ moduleDir, module, slice, frozen: frozenInput, check, blockerIssues }) {
  let stats = null
  let patchText = ''
  let trustedFiles = null
  try {
    const gitDir = snapshotDir(moduleDir, slice.workspace)
    await ensureSnapshotRepo(gitDir)
    const frozen = isPlainObject(slice.frozenCases) ? slice.frozenCases : null
    if (frozen === null || typeof frozen.commit !== 'string' || frozen.commit === '') {
      return { ok: false, reason: '冻结用例没有可对比的修前快照' }
    }
    if (typeof check.commit !== 'string' || check.commit === '') {
      return { ok: false, reason: '这次检查没有可对比的快照' }
    }
    const raw = await diffCommits(gitDir, frozen.commit, check.commit)
    patchText = Buffer.from(raw, 'latin1').toString('utf8')
    stats = parsePatchStats(patchText)
    trustedFiles = await trustedInterfaceFilesForPatch({
      patchText, gitDir, oldCommit: frozen.commit, newCommit: check.commit
    })
  } catch {
    return { ok: false, reason: '修复前后的快照对不上，没法确认这次改动' }
  }
  const files = (Array.isArray(stats?.files) ? stats.files : []).map((file) => String(file?.path ?? ''))
    .filter((file) => file !== '')
  if (files.length === 0) return { ok: false, reason: '修复前后的快照没有真实差异' }
  const frozenCase = isPlainObject(frozenInput) ? frozenInput : (isPlainObject(slice.frozenCases) ? slice.frozenCases : null)
  if (frozenCase !== null && Number.isInteger(frozenCase.check) && frozenCase.check >= check.n) {
    return { ok: false, reason: '这次检查不是修复后的新检查' }
  }
  // The acceptance basis frozen with the cases must still be the one in force: the user contract, the
  // agreed scope and the review tier are authorization, not convenience.
  if (frozenCase !== null && Object.hasOwn(frozenCase, 'contractAsOf')
    && (frozenCase.contractAsOf ?? null) !== (module?.contract?.asOf ?? null)) {
    return { ok: false, reason: '用户契约在冻结之后改过，旧的机器验收依据不再作数' }
  }
  if (frozenCase !== null && isPlainObject(frozenCase.authorization)) {
    const thenScope = (Array.isArray(frozenCase.authorization.scope) ? frozenCase.authorization.scope : []).map(String).sort()
    const nowScope = (Array.isArray(slice.scope) ? slice.scope : []).map(String).sort()
    if (JSON.stringify(thenScope) !== JSON.stringify(nowScope)) {
      return { ok: false, reason: '授权范围在冻结之后变过，机器验收不能直接沿用' }
    }
    const thenTier = frozenCase.authorization.reviewTier ?? null
    const nowTier = slice.reviewTier ?? null
    if (thenTier !== nowTier) return { ok: false, reason: '审查档位在冻结之后变过，机器验收不能直接沿用' }
  }
  // Scope and locality: every changed file must be inside the agreed scope, and every file has to be the
  // very file one of the problems this round wants to close names. A sibling with a shared prefix does
  // not count, and a problem without a file can never be closed by machine.
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  const inScope = (file) => scope.some((entry) => {
    const item = String(entry ?? '').trim().replace(/\\/g, '/')
    if (item === '') return false
    if (item.endsWith('/')) return file.startsWith(item)
    return file === item || file.startsWith(`${item}/`)
  })
  const outside = files.filter((file) => !inScope(file))
  if (outside.length > 0) return { ok: false, reason: `修复改到了范围外的文件：${outside.join('、')}` }
  const issueFiles = new Set((Array.isArray(blockerIssues) ? blockerIssues : [])
    .map((issue) => issue?.file).filter((file) => typeof file === 'string' && file !== ''))
  if (issueFiles.size === 0) return { ok: false, reason: '要关的问题没有文件路径，没法确认修复落在同一处' }
  for (const file of files) {
    if (!issueFiles.has(file)) return { ok: false, reason: `修复改了问题文件以外的路径：${file}` }
  }
  for (const file of issueFiles) {
    if (!files.includes(file)) return { ok: false, reason: `问题文件 ${file} 没有出现在这次修复里，不能机器关项` }
  }
  // A changed validation script is a changed acceptance basis: the fixed value cannot prove the claim.
  const basisPath = /(^|\/)(test|tests|spec|specs|scripts?|tools?|ci|\.github)(\/|$)|(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Makefile|CMakeLists\.txt|meson\.build|build\.gradle|build\.ps1|build\.sh)$|(^|\/)[^/]*\.(test|spec|sh|ps1|bat|cmd|cmake)$/i
  const basisFiles = files.filter((file) => basisPath.test(file))
  if (basisFiles.length > 0) return { ok: false, reason: `修复改了验证文件：${basisFiles.join('、')}` }
  // A configured command may run a product script directly (`node src/validator.js`): a change to a file
  // the command names moves the acceptance basis even though the path is not under a test directory.
  const workspace = workspaceOf(module, slice)
  const commands = [
    ...(Array.isArray(workspace?.build) ? workspace.build : []),
    ...(Array.isArray(workspace?.tests) ? workspace.tests : [])
  ]
    .filter((entry) => entry?.external !== true && typeof entry.command === 'string')
    .map((entry) => String(entry.command).replace(/\\/g, '/'))
  // Only a file the command actually executes counts: a command that merely reads a data file (a fixture
  // or a product read-out the test feeds in) is not a changed acceptance script.
  const interpreter = /^(?:node|nodejs|npx|ts-node|tsx|deno|bun|python[0-9.]*|bash|sh|pwsh|powershell|ruby|perl|\.\/?|\.\/|\.\.\/)$/
  const executesFile = (command, file) => {
    const target = file.replace(/^\.\//, '')
    return String(command).split(/[;&|(){}\n]+/).some((segment) => {
      const tokens = segment.trim().split(/\s+/).filter(Boolean)
      const first = tokens.findIndex((token) => interpreter.test(token))
      if (first < 0) return false
      return tokens.slice(first + 1)
        .map((token) => token.replace(/^['"]|['"]$/g, '').replace(/^\.\//, ''))
        .some((token) => token === target)
    })
  }
  const implicit = files.filter((file) => commands.some((command) => executesFile(command, file)))
  if (implicit.length > 0) {
    return { ok: false, reason: `修复改了验证命令直接运行的文件：${implicit.join('、')}` }
  }
  // A moved public interface or a changed user contract is not a local fix.
  if (detectInterfaceChange(patchText, { trustedFiles })?.changed === true) {
    return { ok: false, reason: '修复动了公开接口' }
  }
  return { ok: true, reason: null }
}

/**
 * Whether one problem needs an independent final review: a confirmed hard item, a must-fix problem, a
 * core/major risk or a full suggested patch. Any of these may not be closed by the ordinary re-review
 * or by a machine pass.
 */
function independentReviewRequiredFor(issues) {
  return (Array.isArray(issues) ? issues : []).some((issue) => {
    if (gradingTextOf(issue?.classification) === 'hard') return true
    if (issue?.mustFix !== null && issue?.mustFix !== undefined && issue?.mustFix !== false) return true
    const repair = latestRepairOf(issue)
    if (repair === null) return false
    if (repair.patch !== null) return true
    return repair.risk === 'core' || repair.risk === 'critical'
  })
}

/**
 * Whether this Slice is the formal controlled built-in V2 channel.
 *
 * Only that channel bounds independent re-reviews by the frozen dispatch allowance instead of the old
 * once-per-part count: the isolated pilot, the frozen external channel and the two older generations keep
 * their original once-only allowance and are never widened here.
 * @param slice - one Slice record
 * @returns true only for a formal built-in V2 Slice
 */
function formalBuiltinV2Of(slice) {
  return isTeamDelivery(slice) && isConvergent(slice) && isFormalBuiltinSlice(slice)
}

/**
 * The identity of the review round a new-protocol Slice is about to dispatch: a fresh child for the
 * first review, an independent one when the still-open problems of this part need it, and the same child
 * of this part when the recorded dispatch identity (session, tool, tier, route, effort) still matches.
 * @param options - `{ slice, partId, round, context, agent, route, effort, tier, recheck }`
 * @returns `{ target, independent, required, tool }`
 */
function newFlowReviewTargetOf({ slice, partId, round, context, agent, route, effort, tier, recheck }) {
  const fallbackName = reviewerNameForDispatch({ partId, round, dispatchId: randomUUID(), slice })
  const tool = resolveRoleTool({ config: context.config, role: 'reviewer', tools: context.tools, agent }).tool
  if (slice?.reviewFlow !== 2) return { target: { name: fallbackName, transport: 'new' }, independent: false, required: false, tool }
  const openIssues = (Array.isArray(slice.issues) ? slice.issues : [])
    .filter((issue) => issue?.part === partId && issue?.status !== 'closed')
  // What this round really has to review: the problems of the last handed-out fix list minus the ones
  // the machine proved, or - on a first/second review without such a list - the still-open problems.
  const shouldReview = recheck === null || recheck === undefined
    ? openIssues
    : openIssues.filter((issue) => recheck.uncovered.includes(issue.id))
  const required = independentReviewRequiredFor(shouldReview)
  // The formal controlled built-in V2 channel has no once-per-part independent-review cap: every round
  // that really needs an independent review gets a fresh independent Reviewer, accounted per dispatch
  // against the frozen dispatch allowance (the review entrance still refuses when that allowance is
  // exhausted). The isolated pilot, the frozen external channel and the older generations keep the old
  // once-per-part allowance.
  const available = formalBuiltinV2Of(slice) || usageOf(slice, partId).independentReviews < 1
  const independent = required && available
  const target = reviewTargetOf({
    slice, part: partId, sessionId: String(agent?.id ?? ''), route, effort, tool, tier,
    independent,
    fallbackName
  })
  return { target, independent, required, available, tool }
}

/**
 * Stop the review entrance when a required independent final review has no allowance left: the Slice
 * must not fall back to another ordinary review or to itself, and nothing is dispatched.
 * @returns `{ ok:false, needsUser:true, ... }` the same stop shape the other entrances hand back
 */
async function stopMissingIndependentReview({ action, moduleDir, module, slice, sliceId, context, agent, reason }) {
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    stopSlice(draft, sliceId, 'fix-limit', reason, at)
    return null
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
  })
  return {
    ok: false,
    needsUser: true,
    kind: 'fix-limit',
    reason,
    handoff: null,
    text: withDocWarning(`${sliceId} ${reason}\n下一步：和用户商量换方案或把问题留待后续处理；每段独立终审最多一次，不提供加额度。`, updated.docWarning)
  }
}

/**
 * The lines one machine-closed new-protocol round hands back, and the result itself. The round reuses
 * `closeReviewRound`, so the reviewed state, the next part and the budget stop stay the same as a
 * Reviewer-passed round; the difference is the evidence: the plugin's own observations closed the
 * problems, no Reviewer was dispatched and nothing was counted.
 */
async function closeNewFlowRoundByMachine({
  action, moduleDir, current, slice, sliceId, partId, recheck, round: renderRound, context, agent
}) {
  const at = currentTime(context)
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const issues = Array.isArray(slice.issues) ? slice.issues : []
  const round = Number.isInteger(renderRound) ? renderRound : nextRoundOf(reviews, issues)
  const passed = [...recheck.assessment.passed]
  const closed = await closeReviewRound({
    action, moduleDir, current, slice, sliceId, context, agent, at,
    mutate: (target, draft) => {
      target.issues = closeMachineProvenIssues(target.issues, passed, { check: recheck.check, at, round })
      target.reviews = [...(Array.isArray(target.reviews) ? target.reviews : []), {
        part: partId,
        round,
        scope: 'increment',
        mode: 'machine',
        reviewFlow: 2,
        check: recheck.check.n,
        commit: recheck.check.commit,
        files: Array.isArray(recheck.check.filesTouched) ? recheck.check.filesTouched : [],
        checklistSize: 0,
        counts: { red: 0, mustFix: 0, yellow: 0, green: 0, question: 0 },
        at,
        ingestedAt: at,
        resultPath: null,
        machine: {
          passed,
          failed: [...recheck.assessment.failed],
          pending: [...recheck.assessment.pending],
          check: recheck.check.n,
          commit: recheck.check.commit,
          patchSha256: recheck.check.patchSha256
        }
      }]
      delete target.frozenCases
      delete target.verify
    }
  })
  if (closed.outcome === 'budget') return withBoardNote(closed.stopped, closed.finished.warning)
  if (closed.outcome === 'command-gap') {
    return withBoardNote({
      ok: false, needsUser: true, action, sliceId, round, kind: 'review-contract',
      reason: closed.detail, handoff: null,
      text: `${sliceId} 的必需命令这一轮没有完成，不能按机器验收跨段：${String(closed.detail ?? '')}`
    }, closed.finished?.warning ?? null)
  }
  const summary = `机器验收通过：冻结用例全部命中，${passed.length} 个问题由插件证据关闭，没有派 Reviewer，也没有再走核实。`
  const lines = [summary]
  if (closed.outcome === 'recovery-ready') {
    const recovered = findSlice(closed.updated.module, sliceId)
    return {
      ok: true, action, sliceId, round, status: recovered.status, next: 'review-render',
      recoveryPending: true, passed: true, mode: 'machine',
      text: withDocWarning(withBoardNote([
        `${sliceId} 机器验收通过的这一轮已经收口；恢复段还没有继续，原审查记录保持。`,
        '下一步：用户明确要求继续后，再调用 review-render。'
      ].join('\n'), closed.finished.warning), closed.updated.docWarning)
    }
  }
  if (closed.outcome === 'next-part') {
    return nextPartResult({
      sliceId,
      part: closed.prepared.nextPart,
      prepared: closed.prepared,
      at,
      dispatch: { notes: [], external: false },
      docWarning: closed.updated.docWarning,
      boardWarning: closed.finished.warning,
      reminderNote: closed.reminderNote
    })
  }
  lines.push('下一步：调用 report 生成阶段报告。')
  return {
    ok: true,
    action,
    sliceId,
    round,
    status: 'reviewed',
    next: 'report',
    passed: true,
    mode: 'machine',
    machine: {
      passed, failed: [], pending: [], check: recheck.check.n, commit: recheck.check.commit
    },
    text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished.warning), closed.updated.docWarning)
  }
}

/**
 * Action `review-render`: prepare the review package, write the Reviewer task book and move the
 * Slice to `reviewing`.
 * @param params - `{ moduleDir, sliceId, full }`
 * @param context - action context
 * @returns the task book path, fingerprint, dispatch message and hint
 */
export async function reviewRender(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'review-render', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  let current = await readModule(moduleDir)
  let slice = findSlice(current, sliceId)
  const brokenDelivery = deliveryProblemOf(slice)
  if (brokenDelivery !== null) fail(brokenDelivery)
  const reviewing = slice.status === 'reviewing'
  // A Slice in the whole-slice mode implements all designed parts together and reviews them once:
  // the review patch starts at the Slice's initial baseline and always covers the whole change.
  const wholeSliceReview = slice?.reviewMode === 'whole-slice'
  // The channel this dispatch really takes is fixed by the saved Reviewer setting, the same value
  // `checkDispatch` answers below. Only a built-in dispatch of a Slice that already fixed the new channel
  // needs the delivery adapter: an external round is admitted by the external branch (its own adapter,
  // session and tier checks), so a missing built-in adapter must not stop it before that branch runs.
  const reviewerExternal = isExternalDispatch(context.config, 'reviewer')
  // A closed high-risk candidate that still misses its qualified whole-slice strong review may arrange
  // one more formal round of that very candidate through this same entrance: the closed state, an
  // earlier name-level record and the round numbering never stand in the way, while an open problem, an
  // unfinished marker, the external channel, a host without the trusted seam or an exhausted ledger
  // refuse with zero writes instead of being swallowed.
  const supplement = reviewing
    ? { ok: false, applicable: false, refuse: '', candidateId: '' }
    : strongSupplementEntranceOf({ slice, context, reviewerExternal })
  // A late paired-measurement supplement that added originals the received round never read may only be
  // consumed by a new controlled review of the very same candidate. The open verification round of that
  // candidate, check and frozen policy may arrange that round here; the old round's record, its hard
  // facts, the decisions already made and the budget already used all stay exactly as they are.
  // The late entrance is only for an instance that really carries the trusted measurement channel and
  // the delivery adapter this Slice already fixed: without them a locked Slice is never advanced by a
  // supplement nobody may register.
  const lateSupplement = !reviewing && slice.status === 'verifying'
    && typeof context?.deliveryMeasurement === 'function'
    && builtinDispatchProblemOf(slice, context) === ''
    ? lateMeasurementSupplementRoundOf({ module: current, slice })
    : null
  if (!reviewing && !REVIEW_ENTRANCE_STATUSES.includes(slice.status) && !supplement.ok && lateSupplement === null) {
    fail(supplement.refuse !== ''
      ? supplement.refuse
      : `${sliceId} 现在的状态是${statusText(slice.status)}，安排审查只用于检查通过（或跳过了检查、材料已采集）的 Slice`)
  }
  if (!reviewerExternal) {
    const renderControlProblem = builtinDispatchProblemOf(slice, context)
    if (renderControlProblem !== '') fail(renderControlProblem)
  }
  let partId = usageKey(slice)
  // A skipped verify / fix on a non-last part leaves `pendingNextPart`: this entrance continues the next
  // part and must not render another review of the skipped part. A marker that no longer fits the Slice
  // (last part, another part, unknown stage) is stale and is dropped before the normal review flow.
  let staleParkedVerify = false
  if (!reviewing && isPlainObject(slice.pendingNextPart)) {
    const pending = slice.pendingNextPart
    const parts = Array.isArray(slice.parts) ? slice.parts : []
    const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
    const fits = (pending.stage === 'verify' || pending.stage === 'fix')
      && String(pending.part ?? '') === partId && hasNextPart
    if (fits && isTeamDelivery(slice) && pending.stage === 'verify') {
      // A later passed re-check of this same part supersedes the check the skip was parked for. That is a
      // same-part re-review, not a part switch: keep the old verify list, review and unresolved issues,
      // and clear only the stale marker once the normal entrance checks (including the tree) passed.
      const checks = Array.isArray(slice.checks) ? slice.checks : []
      const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
      const partReviews = (Array.isArray(slice.reviews) ? slice.reviews : []).filter((review) => (
        review?.part === partId && isLiveReview(review) && review?.ingestedAt != null
      ))
      const lastReview = partReviews.reduce((best, review) => (
        best === null || (Number.isInteger(review?.round) ? review.round : -1)
          > (Number.isInteger(best?.round) ? best.round : -1) ? review : best
      ), null)
      if (lastCheck?.passed === true && lastReview !== null && Number.isInteger(lastCheck.n)
        && (lastCheck.n !== lastReview.check || String(lastCheck.commit ?? '') !== String(lastReview.commit ?? ''))) {
        staleParkedVerify = true
      }
    }
    if (fits && !staleParkedVerify) {
      let currentBinding = true
      if (pending.recovered === true || isPlainObject(slice.reviewRecovery)) {
        const recovery = isPlainObject(slice.reviewRecovery) ? slice.reviewRecovery : null
        const authorized = recoveryReadyBindingOf(slice)
        currentBinding = recovery?.readyToContinue === true && authorized.round !== null
          && pending.check === authorized.check && pending.commit === authorized.commit
          && pending.round === authorized.round
          && recovery.readyCheck === pending.check && recovery.readyCommit === pending.commit
          && recovery.readyRound === pending.round
      }
      if (currentBinding) {
        return advanceAfterSkippedStage({
          moduleDir, module: current, slice, sliceId, context, agent, at: currentTime(context), pending
        })
      }
    }
    if (!staleParkedVerify) {
      const beforeClear = current
      const cleared = await updateModule(moduleDir, current.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        delete target.pendingNextPart
        if (target.reviewRecovery?.readyToContinue === true) target.reviewRecovery.readyToContinue = false
        return null
      })
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({
          moduleDir, preModule: beforeClear, postModule: cleared.module, at: currentTime(context)
        })
      })
      current = cleared.module
      slice = findSlice(current, sliceId)
      partId = usageKey(slice)
    }
  }
  // A formal V2 re-dispatch of an in-flight round checks the frozen delivery ledger **read-only** before
  // any side effect of this entrance: the snapshot/index rebuild (`assertTreeMatchesLastCheck`), the
  // dispatch preconditions (`checkDispatch`, which may switch the team mode on) and the drift stop all
  // run later. An exhausted ledger must cause none of them; the final check inside `resendReview` still
  // runs right before the new book is signed, so the pre-check only moves the refusal earlier.
  if (reviewing && isTeamDelivery(slice)) {
    const open = openReviewOf(slice)
    const accounted = v2DispatchAccounted(slice, { pilot: reviewerExternal })
    const room = accounted
      ? v2DispatchRoomOf({ slice, config: context.config, partId, pilot: reviewerExternal }) > 0
      : canDispatch(slice, context.config)
    if (open !== null && !room) {
      return v2RedispatchBudgetRefusalOf({ sliceId, record: open.review, docWarning: current.docWarning })
    }
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null) fail(`${sliceId} 还没有检查记录，先 check`)
  // A skipped check is not a pass, but it is a real measured difference; a check without a baseline
  // collected real material and has no verdict either. Both are reviewable from what they archived,
  // never from an invented "passed". A real failure still blocks here.
  const checkSkipped = lastCheck.skipped === true
  const checkUnbased = lastCheck.unbased === true
  if (lastCheck.passed !== true && !checkSkipped && !checkUnbased) {
    fail(`${sliceId} 最后一次检查没有通过，先让 Tasker 改完再 check`)
  }
  // A contract, scope or review-tier change after the fix was frozen makes the frozen acceptance basis
  // stale: the round stops for the user instead of re-dispatching a review on an old basis.
  const acceptanceDrift = frozenAcceptanceDriftOf({ module: current, slice })
  // A V2 round binds its receipt, evidence version and grading to one frozen candidate and the snapshot
  // of the last check. A skipped/unbased check froze none, so the round stops here instead of dispatching
  // a Reviewer whose result review-ingest could only refuse - except a built-in read-only material
  // review of a user-skipped check that recorded a real baseline snapshot. When an acceptance-drift
  // contract stop is about to be written, the decision drift is left to that stop; otherwise the old
  // candidate/check that no longer match the effective decisions is refused here, before any snapshot,
  // team or book side effect.
  const deliveryProblem = reviewRenderDeliveryProblemOf({
    module: current, slice, check: lastCheck, allowMaterial: !reviewerExternal,
    allowDecisionDrift: acceptanceDrift !== null
  })
  if (deliveryProblem !== '') fail(deliveryProblem)
  if (acceptanceDrift !== null) {
    const driftAt = currentTime(context)
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const stopped = await updateModule(moduleDir, current.revision, (draft) => {
      stopSlice(draft, sliceId, acceptanceDrift.kind, acceptanceDrift.reason, driftAt)
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: stopped.module, at: driftAt })
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(stopped.module, sliceId)
    })
    return {
      ok: false,
      needsUser: true,
      action: 'review-render',
      kind: acceptanceDrift.kind,
      reason: acceptanceDrift.reason,
      handoff: null,
      text: withDocWarning(
        `${sliceId} ${acceptanceDrift.reason}\n没有派发审查，也没有写任务书；等用户决定下一步。`,
        stopped.docWarning
      )
    }
  }
  const preReviewWarnings = []
  let missingExternalEvidenceNames = []
  if (!reviewing && !checkSkipped && !checkUnbased) {
    // Neither a skipped check nor a no-baseline check runs an external build, so no external evidence
    // is owed by them. Missing external evidence no longer blocks arranging a review: it is a visible
    // warning here, while the report keeps the hard gate before delivery.
    const { missingExternalEvidence } = await import('./evidence-actions.js')
    missingExternalEvidenceNames = missingExternalEvidence(slice, workspaceOf(current, slice))
    if (missingExternalEvidenceNames.length > 0) {
      preReviewWarnings.push(`这些外部项还没有证据：${missingExternalEvidenceNames.join('、')}；`
        + '可以先照常调用 review-render 派 Reviewer，外部证据可在合适时机用 evidence-add 登记'
        + '（by: lead 写 Lead 转交的输出，by: user 带你手动跑的原话），最终 report 前必须登记')
    }
  }
  // A skip the user registered before this stage is spent at its entrance: the round is recorded with the
  // real material, no Reviewer is dispatched, no budget is spent and nothing claims a pass. In-flight
  // skips are handled by the progress supervisor through `reviewSkipMutation`.
  if (!reviewing) {
    const entranceSkip = reviewSkipRule(current, slice)
    if (entranceSkip !== null) {
      if (isPlainObject(slice.reviewRecovery) && slice.reviewRecovery.readyToContinue !== true) {
        fail(`${sliceId} 还在恢复段，这一轮审查和必要复核不能再用跳过规则省掉；先补完，或由用户决定放弃恢复`)
      }
      return recordSkippedReview({ moduleDir, module: current, slice, sliceId, context, agent, rule: entranceSkip })
    }
  }
  // A formal V2 re-dispatch re-reads the latest ledger and the original round identity before the
  // private index is prepared: a last free slot taken by an original-round registration that landed
  // after the early read is refused read-only, before any index, team or book side effect.
  if (reviewing && isTeamDelivery(slice)) {
    const pendingOpen = openReviewOf(slice)
    if (pendingOpen !== null) {
      const state = await redispatchStateOf({
        moduleDir, current, slice, sliceId, open: pendingOpen, context, partId, pilot: reviewerExternal
      })
      if (state.refusal !== null) return state.refusal
      if (state.problem !== '') fail(state.problem)
      if (state.revisionChanged) {
        fail(`${sliceId} 在重新派发前模块状态变了（版本 ${current.revision} → ${state.fresh.revision}）：`
          + '这次没有派发、没有写任务书，也没有动原有效轮；请重新读取 status 后再调用 review-render')
      }
    }
  }
  await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  if (staleParkedVerify) {
    // The tree still matches the new check; only now drop the superseded skip marker. Old verify groups,
    // the old review and its unresolved issues stay in place for the same-part review round below.
    const beforeClear = current
    const cleared = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      delete target.pendingNextPart
      if (target.reviewRecovery?.readyToContinue === true) target.reviewRecovery.readyToContinue = false
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({
        moduleDir, preModule: beforeClear, postModule: cleared.module, at: currentTime(context)
      })
    })
    current = cleared.module
    slice = findSlice(current, sliceId)
    partId = usageKey(slice)
  }
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const partReviews = reviews.filter((review) => review?.part === partId)
  // A contract decision approved after this part's earlier rounds leaves a one-round re-verification
  // marker: those old review conclusions were voided by the decision, so the round that re-verifies the
  // part has to be a full review under the new contract - no earlier round as its increment baseline, no
  // earlier round's problems as its "previous round" and no machine pass from the stale acceptance cases.
  // The marker is consumed in the same write that opens that round, so only this affected round is full.
  const contractReverify = !reviewing && isTeamDelivery(slice) && isPlainObject(slice.contractReverify)
    && gradingTextOf(slice.contractReverify.part) === partId ? slice.contractReverify : null
  const reverifyForcesFull = contractReverify !== null && gradingTextOf(contractReverify.mode) === 'review'
  const reverifyDecisionId = contractReverify === null ? '' : gradingTextOf(contractReverify.decisionId)
  // Only a record whose result came back can serve as the previous round; the round number still
  // counts every record the part used, so a void round never hands its number out twice.
  const priorReviews = reverifyForcesFull
    ? []
    : partReviews.filter((review) => isLiveReview(review) && review.ingestedAt != null)
  const previousRound = reverifyForcesFull ? null : previousRoundOf(reviews, partId)
  const partIssues = (Array.isArray(slice.issues) ? slice.issues : []).filter((issue) => issue?.part === partId)
  // A closed problem of this part is history, not a question: it is printed in its own section so the
  // Reviewer does not report the same hole as new just because the last fix list does not name it.
  const closedIssues = partIssues.filter((issue) => issue?.status === 'closed')
  const round = nextRoundOf(partReviews, partIssues)
  // The frozen requirements, source records and the neighbouring Slices this round must cover: the
  // package and the book show them to the Reviewer, who answers each requirement with a basis or a gap.
  const deliveryRequirement = reviewDeliveryRequirementOf({
    module: current, slice, check: lastCheck, partId, round
  })
  const { focus, tier: designTier } = await focusOf(moduleDir, slice, context.config, context.pluginRoot)
  const needsUser = (checked) => ({
    ok: false,
    needsUser: true,
    reason: checked.problems.join('；'),
    handoff: null,
    text: dispatchText('review-render', checked)
  })
  // A round that never delivered anything can be dispatched again instead of opening a new round.
  // This is also how a session gets fresh delivery parameters after a CLI setting change: the round,
  // its material and its team task stay, only the task book and the dispatch id change.
  if (reviewing) {
    const open = openReviewOf(slice)
    if (open === null) {
      fail(`${sliceId} 这一轮审查已经收过结果，不能在审查中重新派发；要重审先重新 check`)
    }
    // The dispatch precondition below may switch the team on, so the latest ledger and the original
    // round identity are read once more immediately before it: an exhausted ledger must not open the team.
    const beforeDispatch = await redispatchStateOf({
      moduleDir, current, slice, sliceId, open, context, partId, pilot: reviewerExternal
    })
    if (beforeDispatch.refusal !== null) return beforeDispatch.refusal
    if (beforeDispatch.problem !== '') fail(beforeDispatch.problem)
    if (beforeDispatch.revisionChanged) {
      fail(`${sliceId} 在重新派发前模块状态变了（版本 ${current.revision} → ${beforeDispatch.fresh.revision}）：`
        + '这次没有派发、没有写任务书，也没有打开团队；请重新读取 status 后再调用 review-render')
    }
    // A re-dispatch keeps the tier the round was opened with: the material and the dispatch record cannot
    // change, so recomputing the tier here would let a settings edit swap the model of a round already
    // half-delivered. A record written before the tier fields existed keeps its `tier` as both tiers.
    const recordedTier = TIERS.includes(open.review.tier) ? open.review.tier : designTier
    // A built-in round reuses the route and effort the first dispatch registered, so a settings edit between
    // the dispatch and the retry cannot change the model of a round that is already out.
    const recorded = recordedBuiltinDispatchOf(context.config, recordedTier, open.review.builtinDispatch)
    const checked = await checkDispatch({
      teams: context.teams,
      tools: context.tools,
      agent,
      config: context.config,
      role: 'reviewer',
      nativeExecutor: nativeExecutorActive(context),
      route: recorded.route,
      effort: recorded.effort,
      signal: context.exec?.signal
    })
    if (!checked.ok) return needsUser(checked)
    return resendReview({
      moduleDir,
      module: current,
      slice,
      sliceId,
      agent,
      context,
      dispatch: checked,
      record: open.review,
      index: open.index,
      route: recorded.route,
      effort: recorded.effort
    })
  }
  // New protocol: only a brand-new round (never a re-dispatch of a round already in flight) may be closed
  // by the machine before any Reviewer is dispatched. The gate reads the real diff of the fix, not only
  // the frozen cases: a changed verification basis, an expanded scope, a contract/interface change or an
  // unreadable snapshot turns the round into a directed/independent review instead of a machine pass.
  // A re-verification round after an approved contract decision never goes through the machine path:
  // the frozen cases belong to the old contract basis, and going full under the new decision cannot be
  // closed by them. Every other round keeps the gate exactly as it was.
  const newFlowRecheck = contractReverify !== null
    ? null
    : await newFlowRecheckOf({
      moduleDir, module: current, slice, sliceId, partId, config: context.config, round
    })
  // A machine-closed round keeps its conclusions but is not a review of this candidate: when the round
  // would close the Slice on a candidate that has no independent review, it goes out as an ordinary one
  // so that review can happen. The machine-proven problems stay closed in the same write and are not asked
  // about again. A round of a middle part closes nothing, so it keeps the machine path.
  const sliceParts = Array.isArray(slice.parts) ? slice.parts : []
  const closesSlice = !Number.isInteger(slice.currentPart) || slice.currentPart + 1 >= sliceParts.length
  const machineLeavesCandidateUnreviewed = closesSlice && deliveryNeedsIndependentReview(slice)
  // A same-version strong supplement is never closed by the machine: the whole point of the round is
  // that a real Reviewer reads the frozen candidate.
  if (!supplement.ok && newFlowRecheck !== null && newFlowRecheck.machine && !machineLeavesCandidateUnreviewed) {
    return closeNewFlowRoundByMachine({
      action: 'review-render', moduleDir, current, slice, sliceId, partId,
      recheck: newFlowRecheck, round, context, agent
    })
  }
  const workspace = workspaceOf(current, slice)
  const root = workspace.root
  // The lookup is a test seam only: production keeps the bounded codegraph reader from codegraph.js.
  const collectCallersFn = typeof context?.collectCallers === 'function' ? context.collectCallers : collectCallers
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  const warnings = [...preReviewWarnings]
  const snapshotBase = typeof slice.snapshots?.base === 'string' ? slice.snapshots.base : ''
  // A skipped check still has a real snapshot when there was a baseline; a check without a baseline can
  // only hand over the material it archived. The round decides from that, never from a made-up commit.
  const snapshotCommit = snapshotBase !== '' && typeof lastCheck.commit === 'string' && lastCheck.commit !== ''
  // The check view the package shows. A skipped check and a no-baseline check ran no command, so their
  // view is built from the module entry itself, and it says out loud that nothing was passed.
  let checkRecord = null
  if (checkSkipped || checkUnbased) {
    checkRecord = materialCheckViewOf(slice, lastCheck)
    warnings.push(checkSkipped
      ? '这一轮检查是用户跳过的：没有跑编译或测试命令，也没有判定通过；审查材料只是当时工作区的真实差异。'
      : '这一轮没有基线快照，检查只读收集了真实差异和源码指纹，没有跑编译或测试，不能声称通过；审查按真实材料进行。')
  } else {
    // Every entry reads the evidence through the shared reader, so a record of another run is refused
    // here exactly as it is in report, ingest and the submission check. The verdict and the evidence
    // shown to the Reviewer come from the module, which is the one place they are kept.
    const readRecord = await readCheckRecord({
      sliceDir: sliceDirOf(moduleDir, sliceId), check: lastCheck, index: checks.length - 1,
      sliceId, status: slice.status
    })
    checkRecord = checkViewOf(slice, lastCheck, readRecord.record)
  }
  const commonPath = join(resolvedPluginRootOf(context.pluginRoot), 'lib', 'slice-module', 'focus', 'common.md')
  const standard = await reviewStandardOf(context)
  const packagePath = reviewPackagePathOf(moduleDir, sliceId, partId, round)
  // The previous-round table does not depend on how the material is rebuilt, so it is read before the
  // branch: a skipped check changes the diff base, never the problems a fixed round has to answer.
  const previousIssuesTable = await previousIssuesForTable({ moduleDir, sliceId, partId, previousRound, slice, round })
  // The new protocol asks only for the problems that still need an answer: a machine-closed one is
  // history, so it does not ride on the previous-round table of this round any more.
  const previousIssues = isConvergent(slice)
    ? previousIssuesTable.filter((issue) => issue?.status !== 'closed'
      && !(newFlowRecheck?.assessment.passed.includes(issue?.id)))
    : previousIssuesTable
  // The machine material of this round: rebuilt from the snapshot pair when the check took one, read from
  // the archived check patch when it could not (a skipped check / no baseline). Only the human view of it
  // is handed to the Reviewer; the machine patch stays whole and keeps its own bytes.
  let reviewScope = 'full'
  let decided = null
  let fullPatchText = ''
  let sourcePatchText = ''
  let sourcePatchPath = null
  let incrementPath = null
  let interfaceTrustedGitDir = ''
  let interfaceTrustedOldCommit = ''
  if (snapshotCommit) {
    // This part starts where the previous part was reviewed; the first part starts at the baseline.
    const previousPart = Number.isInteger(slice.currentPart) && slice.currentPart > 0
      ? slice.parts?.[slice.currentPart - 1]
      : null
    // A whole-slice strong review starts where the Slice really started, not where the previous part
    // ended: a part base would leave the earlier parts' changes outside the material the Reviewer reads.
    const partBase = supplement.ok || wholeSliceReview
      ? snapshotBase
      : (typeof previousPart?.doneCommit === 'string' && previousPart.doneCommit !== ''
        ? previousPart.doneCommit
        : snapshotBase)
    const gitDir = snapshotDir(moduleDir, slice.workspace)
    interfaceTrustedGitDir = gitDir
    interfaceTrustedOldCommit = partBase
    await ensureSnapshotRepo(gitDir)
    // Everything below is built from these three commits. A tree that already holds module content would
    // hand the Reviewer bytes that never belonged to the product, so each one is refused before any review
    // material is written; a clean latest tree is not a reason to trust an older one.
    const productRule = await productModuleDirsOfWorkspace(
      workspaceOf(current, slice), { currentModuleDir: moduleDir }
    )
    // Every commit this render actually reads has to be free of module content, not only the newest one:
    // an increment is the difference to the previous rounds, so a polluted older round would hand the
    // Reviewer that round's module files as removed product lines. The rounds are therefore checked the
    // same way as the baseline and the current check, before any material is written.
    const reviewed = [
      [snapshotBase, `${sliceId} 的基线`],
      [partBase, `${sliceId} 前一段的快照`],
      [lastCheck.commit, `${sliceId} 最后一次检查的快照`],
      ...priorReviews.map((review) => [review?.commit, `${sliceId} 第 ${review?.round} 轮审查的快照`])
    ]
    const seen = new Set()
    for (const [commit, where] of reviewed) {
      if (typeof commit !== 'string' || commit === '' || seen.has(commit)) continue
      seen.add(commit)
      await assertTreeWithoutProtected({ gitDir, commit, excludes: productRule.excludes, where })
    }
    // A P4 workspace derives a human-review view that drops automatic `.meta` sections; the scope
    // decision measures the product change on that same view, so it plans the round the Reviewer reads.
    // The scope is planned on the same derived view the Reviewer reads, on every workspace: the deriver
    // accepts the raw bytes the scope decision already read for the same range, so one round never runs
    // the same git diff twice. `null` means the view cannot be previewed reliably and the caller goes
    // conservative instead of planning from bytes the Reviewer cannot read.
    const humanViews = new Map()
    const deriveHuman = async (from, to, rawDiff) => {
      const key = `${from}\u0000${to}`
      if (humanViews.has(key)) return humanViews.get(key)
      const raw = typeof rawDiff === 'string' && rawDiff !== '' ? rawDiff : await diffCommits(gitDir, from, to)
      const derived = await prepareHumanReviewPatch({
        patchBytes: Buffer.from(raw, 'latin1'),
        workspace,
        root,
        scope,
        codeExtensions: codeExtensionsOf(context.config),
        preservedPaths: requirementPathsOf(slice.design?.requirements)
      })
      const value = derived.previewReliable === false ? null : derived.text
      humanViews.set(key, value)
      return value
    }
    // An empty derived text is a legitimate human view (a P4 round of automatic `.meta` only): it is not
    // replaced with the machine diff, which would turn a round with no human code into a full review.
    const humanMaterialOf = (from, to, rawDiff) => deriveHuman(from, to, rawDiff)
    decided = supplement.ok
      ? {
        scope: 'full',
        reason: `${sliceId} 同版强审补答：这一版候选缺一次合格的整片强审，`
          + '按同一冻结候选、整片范围全量重审（不取增量，不换候选，也不重新检查）'
      }
      : wholeSliceReview
      ? {
        scope: 'full',
        reason: `${sliceId} 整片审查模式：从本片初始基线到最终检查快照全量审查，`
          + '覆盖各段一起实施的全部改动（不按段拆、不取增量）'
      }
      : priorReviews.length > 0
      ? await decideReviewScope({
        params, gitDir, partBase, commit: lastCheck.commit, priorReviews, root, collectCallersFn, focus,
        humanMaterialOf
      })
      : {
        scope: 'full',
        reason: reverifyDecisionId !== ''
          ? `用户批准契约决定 ${reverifyDecisionId} 后，这一段之前的审查记录都作废了，这一轮按新契约依据对受影响范围重新全量审`
          : (previousRound === null && round === 1
            ? '这一段的首轮'
            : '之前几轮的审查记录都作废了，这一轮重新全量审')
      }
    if (contractReverify !== null && priorReviews.length > 0) {
      // A drift stop approved while a fix was frozen keeps the previous review as the fix baseline, so
      // the round stays an incremental recheck of that fix; the new decision still travels with it.
      decided = {
        ...decided,
        reason: `用户批准契约决定 ${reverifyDecisionId} 后按新契约依据重验本次修复：${decided.reason}`
      }
      // A contract re-verification of a frozen fix must still cover the code that was fixed. A round
      // whose increment holds no product change at all would review an empty increment and narrow the
      // old fix out; it goes full instead.
      if (decided.scope === 'increment'
        && productViewOf(String(decided.incrementText ?? ''), focus).productLines === 0) {
        decided = {
          ...decided,
          scope: 'full',
          reason: `用户批准契约决定 ${reverifyDecisionId} 后按新契约依据重验本次修复：`
            + '这次增量里没有产品代码可审，不能只审空增量，改为全量重验本次修复'
        }
      }
    }
    reviewScope = decided.scope === 'increment' ? 'increment' : 'full'
    if (reviewScope === 'increment') {
      sourcePatchText = String(decided.incrementText ?? '')
      incrementPath = join(sliceDirOf(moduleDir, sliceId), `${partId}-R${round - 1}.patch`)
      sourcePatchPath = incrementPath
    } else {
      fullPatchText = await contextPatchOf(gitDir, partBase, lastCheck.commit)
      sourcePatchText = fullPatchText
    }
  } else {
    // No snapshot pair can rebuild this round's difference: the check was skipped or had no baseline, so
    // the only real material is what that check archived. It is read and fingerprint-checked, never
    // re-derived; the round is a full one because an increment needs a previous commit to compare to.
    const material = await checkPatchMaterialOf({ sliceId, slice, check: lastCheck })
    if (material.note !== null) warnings.push(material.note)
    fullPatchText = material.bytes.toString('latin1')
    sourcePatchText = fullPatchText
    sourcePatchPath = material.patchPath
    decided = {
      scope: 'full',
      reason: checkSkipped
        ? '这一轮检查是用户跳过的，没有可比对的基线快照，按这次检查记下的真实差异全量审'
        : '这一轮没有基线快照，按这次检查记下的真实差异全量审'
    }
  }
  const patchPath = join(sliceDirOf(moduleDir, sliceId), `${partId}-R${round}-${reviewScope}.patch`)
  const humanPatchPath = join(sliceDirOf(moduleDir, sliceId), `${partId}-R${round}-${reviewScope}-human.patch`)
  if (sourcePatchPath === null) sourcePatchPath = patchPath
  // `sourcePatchText` is the raw-byte latin1 form kept for the machine archive; path matching has to
  // decode the real bytes through the original-byte parser, exactly as the human patch and the
  // re-dispatch read them. A quoted file name with an escaped quote keeps its decoded `"`.
  const sourceDecodedPaths = decodedPatchPathsOf(sourcePatchText)
  const sourceRenameOldPaths = sourceDecodedPaths.renames
    .map((pair) => gradingPathOf(pair.from))
    .filter((file) => file !== '')
  // The approved mapping was resolved on the complete machine diff of the trusted last check. An
  // increment round only carries part of it and a human view may be clipped, so the mapping is verified
  // on the complete trusted check diff here; the human review scope and standard display stay on the
  // derived view and the round's own files.
  const ruleFiles = await frozenCheckRuleFilesOf({ moduleDir, slice, sliceId })
  if (ruleFiles.ok !== true) {
    fail(`审查规则和冻结候选核不了：${ruleFiles.problem}；`
      + '这次没有写审查任务书、没有改动审查记录，原候选不能继续沿用，先重新 check')
  }
  // The frozen policy is verified against both sides of a trusted rename: the old path is a real path
  // of this change and its approved rule stays required in the review's own display, just as the
  // receipt basis already grades both sides.
  const sourcePatchFiles = [...new Set([
    ...sourceDecodedPaths.files.map(gradingPathOf).filter((file) => file !== ''),
    ...sourceRenameOldPaths
  ])]
  const policyRules = await verifyFrozenPolicyRulesOf({
    slice, scope, patchFiles: ruleFiles.files ?? sourcePatchFiles, focus, context
  })
  if (!policyRules.ok) {
    fail(`审查规则和冻结候选对不上：${policyRules.gaps.join('；')}；`
      + '原候选不能继续沿用，先重新 check')
  }
  const renderTimer = startWorkTimer(context)
  // The machine patch remains whole. Only the derived view decides which files and rules the Reviewer sees.
  const preparedHumanPatch = await prepareHumanReviewPatch({
    patchBytes: Buffer.from(sourcePatchText, 'latin1'),
    patchPath: humanPatchPath,
    sourcePath: sourcePatchPath,
    workspace,
    root,
    scope,
    codeExtensions: codeExtensionsOf(context.config),
    preservedPaths: requirementPathsOf(slice.design?.requirements)
  })
  // The round judges both sides of a trusted rename: the old path carries its approved language
  // standards and focus checks into the package and the task book, and the stored round files let a
  // re-dispatch verify the same frozen policy the first render verified. Non-rename rounds are unchanged.
  const reviewFiles = [...new Set([
    ...(Array.isArray(preparedHumanPatch.patchStats?.files) ? preparedHumanPatch.patchStats.files : [])
      .map((file) => gradingPathOf(file?.path))
      .filter((file) => file !== ''),
    ...sourceRenameOldPaths
  ])]
  // The Reviewer reads the human view, so the tier and the caller lookup read it too: the machine
  // archive carries ordinary test edits that would spend the bounded lookup or step the tier up for no
  // product reason. The interface scan reads `primary` (every section the package shows, including a
  // rename that crosses the test/product boundary), the symbol lookup reads `productText` only.
  const humanFullText = preparedHumanPatch.previewReliable === false ? null : preparedHumanPatch.text
  const humanMaterial = humanFullText === null ? null : reviewMaterial(humanFullText, { focus })
  const fullTrustedFiles = reviewScope === 'increment' || humanMaterial === null || interfaceTrustedGitDir === ''
    || typeof lastCheck.commit !== 'string' || lastCheck.commit === ''
    ? null
    : await trustedInterfaceFilesForPatch({
      patchText: humanMaterial.primary,
      gitDir: interfaceTrustedGitDir,
      oldCommit: interfaceTrustedOldCommit,
      newCommit: lastCheck.commit
    })
  // The interface result of this round drives the tier: an increment round already carries it from the
  // scope decision, a full round is scanned here (a linear scan over the patch), so the first round can
  // step up too when the change it carries really moves a public interface. A patch that cannot be
  // previewed reliably is treated as an interface change, the conservative direction.
  const interfaceChange = reviewScope === 'increment'
    ? decided.interfaceChange
    : (humanMaterial === null
      ? {
        changed: true,
        reasons: ['人审 patch 不能用 UTF-8 可靠显示，没法判断接口是否变化，保守按接口变了处理'],
        interfaceSymbols: [],
        untrackedLayoutChange: true
      }
      : detectInterfaceChange(humanMaterial.primary, { trustedFiles: fullTrustedFiles }))
  const baseTierInfo = effectiveTierOf({
    baseTier: designTier,
    round,
    scope: reviewScope,
    interfaceChanged: interfaceChange?.changed === true
  })
  const strongTier = strongReviewTierInfoOf({
    tierInfo: baseTierInfo,
    config: context.config,
    slice,
    formalDelivery: formalDeliveryOn(context),
    reviewScope,
    reviewerExternal
  })
  if (strongTier.problem !== '') fail(strongTier.problem)
  const tierInfo = strongTier.tierInfo
  // The dispatch check and the budget are read against the tier that really runs this round, never the
  // base tier the design named: a round that stepped up must be dispatched with that tier's model.
  const { route, effort } = reviewDispatchOf(context.config, tierInfo.tier)
  const dispatch = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'reviewer',
    nativeExecutor: nativeExecutorActive(context),
    route,
    effort,
    signal: context.exec?.signal
  })
  if (!dispatch.ok) return needsUser(dispatch)
  const external = dispatch.external === true
  // A pilot external review round is admitted and accounted by the frozen V2 dispatch quota at
  // registration; the old per-Slice dispatch counter is not spent a second time for it.
  const pilotExternal = external && isTeamDelivery(slice)
  if (pilotExternal) {
    const adapter = context?.deliveryExternal
    if (!isPlainObject(adapter) || typeof adapter.provenance !== 'function') {
      fail(`${sliceId} 这一片走新交付协议，但外部 Reviewer 通道没有安装显式的外部适配（deliveryExternal）：`
        + '这次没有派发、也没有写任何状态')
    }
  }
  const reviewAccounted = isTeamDelivery(slice) && v2DispatchAccounted(slice, { pilot: pilotExternal })
  const reviewRoom = reviewAccounted
    ? v2DispatchRoomOf({ slice, config: context.config, partId, pilot: pilotExternal }) > 0
    : canDispatch(slice, context.config)
  if (!reviewRoom) {
    if (supplement.ok) {
      // A real dispatch is still a dispatch: the ledger is never reset for a supplement, and a closed
      // Slice is not turned into a budget stop behind the Lead's back.
      fail(`${sliceId} 这一段的派发额度已经用完，不能为同版强审补答再派一次：`
        + '没有重置预算、没有写任务书，也没有动任何记录')
    }
    return budgetStop('review-render', { moduleDir, module: current, sliceId, slice, config: context.config, context })
  }
  const saved = context.config?.externalAgents?.reviewer ?? {}
  // New protocol: who this round reaches and with which transport. The first review is a fresh child, a
  // recheck continues the Reviewer child of this part when the recorded dispatch identity still matches,
  // and a required independent final review always gets a fresh child.
  const newFlowReview = newFlowReviewTargetOf({
    slice, partId, round, context, agent, route, effort, tier: tierInfo.tier, recheck: newFlowRecheck
  })
  // The supplement answers the strong gap of this candidate; it is not the post-fix final review of a
  // fix round, so it neither consumes nor is blocked by the once-per-part independent-review count.
  if (supplement.ok) {
    newFlowReview.independent = false
    newFlowReview.required = false
  }
  if (isConvergent(slice) && newFlowReview.required && !newFlowReview.available) {
    return stopMissingIndependentReview({
      action: 'review-render', moduleDir, module: current, slice, sliceId, context, agent,
      reason: `${sliceId} 这一段的问题需要独立终审，但每段独立终审只能有一次、已经用过，不能再用普通复审冒充；请换方案或把问题交给用户决定。`
    })
  }
  // DSH addresses a nested child by its full path when continuing it: an executor Lead continues its
  // Reviewer as `<executorName>/<child name>`; root callers keep the plain child name.
  const reviewerChildName = external
    ? reviewerNameOf(partId, round, slice)
    : (newFlowReview.target.transport === 'continue'
      ? nativeAgentPathOf(context, newFlowReview.target.name)
      : newFlowReview.target.name)
  // The external channel carries only the reasoning effort the effective tier itself names. The built-in
  // fallback to the reviewer role stays out of it: an empty tier effort means the runner keeps its own
  // default and the arguments stay exactly the shape they had before this feature.
  const externalEffort = external
    ? externalEffortOf({ cli: saved.cli, effort: externalTierEffortOf(context.config, tierInfo.tier) })
    : { effortLevel: '', note: '' }
  // Every read the package needs happens before anything is written: a shared-rule section that is gone or
  // a focus file that does not follow the format stops the round with no package, no task book and no
  // module write, so the dispatch budget is not spent on material that lost its rules.
  const inlineRules = await domainRulesOf({
    slice,
    files: reviewFiles,
    focus,
    moduleDir,
    context,
    maxItemsPerSection: focusPointLimitOf(tierInfo.tier),
    scope: reviewFiles.length === 0 ? [] : scope
  })
  const commonRules = await commonRulesOf(commonPath)
  // A brand-new built-in review round on a Slice that runs the delivery protocol is issued as the
  // patchless advice format; both older generations keep the unmarked format. A re-dispatch never passes
  // here: the branch above re-sent its existing round from that round's own registered marker. The
  // frozen external channel keeps its old format, package and schema. The same server-issued version
  // selects the review package's root-cause wording and the task book.
  const adviceVersion = isTeamDelivery(slice) && !external ? ADVICE_VERSION_PATCHLESS : undefined
  let rendered
  if (reviewScope === 'increment') {
    const target = {
      module: current,
      slice,
      partId,
      round,
      focus,
      incrementText: preparedHumanPatch.text,
      patchStats: preparedHumanPatch.patchStats,
      patchPath: humanPatchPath,
      humanPatch: preparedHumanPatch,
      profileScope: reviewFiles.length === 0 ? [] : scope,
      checkRecord,
      callers: decided.callers,
      previousIssues,
      closedIssues,
      interfaceChange,
      reason: decided.reason,
      commonPath,
      commonRules,
      inlineRules,
      tierInfo,
      standardPath: standard.path,
      standardExists: standard.exists,
      pluginRoot: context.pluginRoot,
      // Only this round's files count, so an earlier round's languages do not come back.
      profiles: effectiveCodeProfiles(context.config),
      files: reviewFiles,
      reviewFlow: isConvergent(slice) ? 2 : null,
      adviceVersion,
      frozenCases: newFlowRecheck?.frozen?.cases ?? null,
      machine: newFlowRecheck?.assessment ?? null,
      delivery: deliveryRequirement
    }
    rendered = renderIncrementPackage(target)
  } else {
    // Key public interface symbols take the first lookup slots, then the product symbols; nothing from
    // the ordinary test sections of the machine archive can take a slot. An unreadable human view has no
    // symbol list at all, and the package already says the patch could not be previewed.
    const interfaceSymbols = Array.isArray(interfaceChange.interfaceSymbols) ? interfaceChange.interfaceSymbols : []
    const productSymbols = humanMaterial === null ? [] : symbolsFromPatch(String(humanMaterial.productText ?? ''))
    const roundSymbols = [...new Set([...interfaceSymbols, ...productSymbols])].slice(0, SYMBOL_INPUT_LIMIT)
    const callers = roundSymbols.length === 0
      ? { results: [], skipped: [] }
      : await collectCallersFn(roundSymbols, { root })
    rendered = renderReviewPackage({
      module: current,
      slice,
      partId,
      round,
      partText: wholeSliceReview ? String(slice.parts?.[0]?.text ?? '') : '',
      focus,
      rules: focusRulesOf(context.config),
      commonPath,
      commonRules,
      inlineRules,
      tierInfo,
      standardPath: standard.path,
      standardExists: standard.exists,
      pluginRoot: context.pluginRoot,
      checkRecord,
      patchText: preparedHumanPatch.text,
      patchPath: humanPatchPath,
      patchStats: preparedHumanPatch.patchStats,
      humanPatch: preparedHumanPatch,
      profileScope: reviewFiles.length === 0 ? [] : scope,
      callers,
      previousIssues,
      closedIssues,
      reason: decided.reason,
      // The criteria table is judged per file, so the package resolves the standards from the files
      // the patch actually changed instead of the scope the design guessed.
      profiles: effectiveCodeProfiles(context.config),
      files: reviewFiles,
      reviewFlow: isConvergent(slice) ? 2 : null,
      adviceVersion,
      frozenCases: newFlowRecheck?.frozen?.cases ?? null,
      machine: newFlowRecheck?.assessment ?? null,
      delivery: deliveryRequirement
    })
  }
  const renderWork = finishWorkTimer(renderTimer)
  let humanPatch = null
  const at = currentTime(context)
  // Every formal dispatch gets an id, built-in included: it is the identity a re-dispatch must not reuse,
  // and the built-in result file is named after it.
  const dispatchId = newDispatchId(at)
  const dispatchDir = external ? dispatchDirOf(moduleDir, sliceId, dispatchId) : null
  const taskBookPath = external
    ? dispatchTaskBookPathOf(dispatchDir, 'reviewer')
    : reviewTaskBookPathOf(moduleDir, sliceId, partId, round)
  const resultPath = external ? null : reviewResultPathOf(moduleDir, sliceId, partId, round)
  // A Slice on the delivery protocol hands the Reviewer a controlled dispatch: the book and the answer
  // name the destination registration generates for this attempt instead of the fixed result file.
  const v2Reviewer = external !== true && isTeamDelivery(slice) && formalDeliveryOn(context)
  // A formal controlled whole-slice review is the potential strong review. Before the task book is
  // published, derive the readable frozen base/candidate source bytes and required originals from the
  // current frozen candidate; failure publishes no book and leaves the round untouched.
  let reviewMaterials = null
  if (v2Reviewer && reviewScope === 'full' && deliveryRequirement !== null) {
    reviewMaterials = await buildReviewMaterials({
      moduleDir, module: current, slice, partId, round, check: lastCheck.n, publish: true
    })
    if (reviewMaterials.ok !== true) {
      fail(`本轮受控整片强审所需的冻结原文/必需原件没有备齐：${reviewMaterials.problems.join('；')}；`
        + '这次没有发布任务书，也没有改动原轮')
    }
  }
  // A designated executor Lead coordinates its workers on the native team board; it never builds or
  // rewrites the root's legacy fixed slots from the child session.
  const boardResult = nativeExecutorActive(context)
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams,
      agent,
      slice: sliceForBoard(slice, ['review', 'fix']),
      taskBookPaths: { review: taskBookPath },
      slots: ['review'],
      externalSlots: external ? ['review'] : []
    }))
  const board = boardResult.board
  const reviewTaskId = isPlainObject(board?.tasks?.review) ? board.tasks.review.id : null
  const prompt = external
    ? externalReviewerPrompt({
      module: current,
      slice,
      partId,
      round,
      commonPath,
      standardPath: standard.path,
      standardExists: standard.exists,
      focusPath: focus.path,
      packagePath,
      scope,
      reason: decided.reason,
      pluginRoot: context.pluginRoot,
      incremental: reviewScope === 'increment',
      // The book names the same language standards the package judges by, and the same focus files.
      profiles: effectiveCodeProfiles(context.config),
      files: reviewFiles,
      inlineRules,
      tierInfo,
      reviewFlow: isConvergent(slice) ? 2 : null
    })
    : withReviewMaterialLines(reviewerPrompt({
      module: current,
      slice,
      partId,
      round,
      reviewTaskId,
      commonPath,
      standardPath: standard.path,
      standardExists: standard.exists,
      focusPath: focus.path,
      packagePath,
      resultPath,
      scope,
      reason: decided.reason,
      pluginRoot: context.pluginRoot,
      incremental: reviewScope === 'increment',
      profiles: effectiveCodeProfiles(context.config),
      files: reviewFiles,
      inlineRules,
      tierInfo,
      reviewFlow: isConvergent(slice) ? 2 : null,
      adviceVersion,
      transport: isConvergent(slice) ? newFlowReview.target.transport : null,
      controlled: v2Reviewer,
      reverify: reverifyDecisionId,
      delivery: deliveryRequirement
    }), reviewMaterials)
  let written = null
  const record = {
    part: partId,
    round,
    scope: reviewScope,
    reason: decided.reason,
    // `tier` is the tier this round really ran with; the base tier the design named and the one-sentence
    // reason stay beside it, so the report and a re-dispatch read the real tier instead of guessing it.
    tier: tierInfo.tier,
    baseTier: tierInfo.baseTier,
    tierReason: tierInfo.reason,
    commit: lastCheck.commit,
    check: lastCheck.n,
    // A round opened on a skipped or unbased check says so on the record: the report must not read the
    // round as if a passing command check stood behind it.
    ...(checkSkipped ? { checkSkipped: true } : {}),
    ...(lastCheck.unbased === true ? { checkUnbased: true } : {}),
    // What this round actually judges, kept because a re-dispatch has to name the same language standards
    // without re-reading the patch. The scope of the design is a different list: it may name directories,
    // and an increment round never covers all of it.
    files: reviewFiles,
    humanPatch: null,
    // What the package of this round inlined: a re-dispatch cannot change the package, so its book is
    // rebuilt from exactly these inputs instead of from the settings in force at re-dispatch time.
    rules: {
      focusDocs: (Array.isArray(inlineRules.domainFocuses) ? inlineRules.domainFocuses : [])
        .map((focus) => ({
          key: String(focus?.key ?? ''),
          title: String(focus?.title ?? ''),
          path: String(focus?.path ?? ''),
          files: Array.isArray(focus?.files) ? focus.files : []
        })),
      languageProfiles: isPlainObject(inlineRules.profileResult)
        ? {
          standards: Array.isArray(inlineRules.profileResult.standards) ? inlineRules.profileResult.standards : [],
          hasCpp: inlineRules.profileResult.hasCpp === true,
          hasCsharp: inlineRules.profileResult.hasCsharp === true,
          hasShader: inlineRules.profileResult.hasShader === true
        }
        : undefined,
      standard: { path: standard.path, exists: standard.exists }
    },
    packagePath,
    taskBookPath,
    resultPath: null,
    at,
    ingestedAt: null,
    checklistSize: rendered.questions.length,
    counts: { red: 0, mustFix: 0, yellow: 0, green: 0, question: 0 },
    // New protocol: the round says which mode it ran in and which machine assessment opened it. A first
    // review has neither (it is the ordinary full round); a recheck is `directed` or `independent`, and
    // `machine` rounds are recorded by `closeNewFlowRoundByMachine` instead.
    ...(isConvergent(slice) ? { reviewFlow: 2 } : {}),
    // A whole-slice round names its review mode and the designed parts whose separate review was
    // deferred into this one whole round (not skipped, not individually passed).
    ...(wholeSliceReview
      ? {
        reviewMode: 'whole-slice',
        ...(isPlainObject(slice.reviewDeferred) ? { reviewDeferred: slice.reviewDeferred } : {})
      }
      : {}),
    // The same-version strong supplement of a closed candidate: the round answers the strong gap of
    // this very candidate and check, so the receipt may be taken only for that candidate and round.
    ...(supplement.ok
      ? { strongSupplement: { candidateId: supplement.candidateId, check: lastCheck.n, round, at } }
      : {}),
    // The approved contract decision this round re-verifies under, kept with the round so the report and
    // the next round can tell why this round was a full re-verification instead of an increment.
    ...(external || reverifyDecisionId === '' ? {} : { contractReverify: { decisionId: reverifyDecisionId, mode: gradingTextOf(contractReverify.mode) } }),
    // The server-issued advice format of this round: only a patchless issuance carries the marker, and
    // an old unmarked round keeps its old acceptance rules and downstream guidance.
    ...(adviceVersion === ADVICE_VERSION_PATCHLESS ? { adviceVersion: ADVICE_VERSION_PATCHLESS } : {}),
    ...(isConvergent(slice) && newFlowReview.independent
      ? { mode: 'independent' }
      : isConvergent(slice) && priorReviews.length > 0 ? { mode: 'directed' } : {}),
    ...(newFlowRecheck === null ? {} : {
      machine: {
        passed: [...newFlowRecheck.assessment.passed],
        failed: [...newFlowRecheck.assessment.failed],
        pending: [...newFlowRecheck.assessment.pending],
        check: newFlowRecheck.check.n,
        commit: newFlowRecheck.check.commit,
        frozenCheck: newFlowRecheck.frozen.check
      }
    }),
    // Why the CLI did not run at the configured effort (AntiGravity does not accept `max`). Kept with the
    // round so the stage report can explain the gap instead of only showing the tier.
    ...(externalEffort.note === '' ? {} : { effortNote: externalEffort.note }),
    // The raw reasoning effort the effective tier named for the external channel, before the CLI-specific
    // mapping: a re-dispatch that switches CLI maps this original value again instead of reading a changed
    // setting. `''` is a real value here, so it is stored even when empty; an old record simply lacks it.
    ...(external ? { tierEffort: externalTierEffortOf(context.config, tierInfo.tier) } : {
      // The built-in channel keeps what this dispatch handed to the child: its task identity, task book
      // fingerprint, result file, and the tier route/effort. A re-dispatch reuses this instead of reading
      // the settings again, so the same round cannot be re-sent to a different model or into the result
      // file of the child that is still out.
      builtinDispatch: {
        dispatchId,
        // The child identity and the tool that reached it: a later round may continue this child only
        // when all three (name, tool, session) still match.
        name: reviewerChildName,
        tool: newFlowReview.tool ?? null,
        taskBookPath,
        sha12: null,
        resultPath: v2Reviewer ? null : resultPath,
        route,
        effort,
        at,
        sessionId: String(agent.id)
      }
    }),
    dispatch: external
      ? {
        dispatchId,
        role: 'reviewer',
        cli: saved.cli === 'antigravity' ? 'antigravity' : 'claude',
        model: typeof saved.model === 'string' ? saved.model : '',
        // The reasoning effort of the effective tier, as the string the record always keeps (empty when the
        // tier names none); the run check compares the caller's argument against exactly this value.
        effortLevel: externalEffort.effortLevel,
        taskBookPath,
        sha12: null,
        cwd: root,
        outDir: dispatchDir,
        sessionId: String(agent.id),
        contractAsOf: current.contract?.asOf ?? null,
        part: partId,
        round,
        check: lastCheck.n,
        commit: lastCheck.commit,
        ...(isConvergent(slice) ? { reviewFlow: 2 } : {}),
        at,
        ingestedAt: null,
        resultPath: null
      }
      : null
  }
  // A previous round's timer is replaced by this one: one Slice keeps the timer of the child that is out
  // now, never one for a round nobody is waiting for any more.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  let updated
  try {
    updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.reviews = [...(Array.isArray(target.reviews) ? target.reviews : []), record]
      target.status = 'reviewing'
      // The re-verification marker is consumed by the round it opened: later rounds of this part are
      // ordinary rechecks again as soon as this one is received, so only the affected round went full.
      if (contractReverify !== null) delete target.contractReverify
      // The same write that opens this Reviewer dispatch fixes the formal built-in selection.
      if (v2Reviewer) markFormalBuiltin(target, { at, source: 'review-render' })
      if (!v2DispatchAccounted(target, { pilot: pilotExternal })) countDispatch(target)
      if (board !== null) target.board = board
      if (isConvergent(slice)) {
        if (newFlowRecheck !== null) {
          // The cases the machine proved are closed by this same write, so the Reviewer this round is
          // directed at only sees the problems that still need an answer; the ordinary backlog goes with
          // them instead of waiting for another round.
          target.issues = closeMachineProvenIssues(target.issues, newFlowRecheck.assessment.passed, {
            check: newFlowRecheck.check, at, round
          })
          // Frozen cases belong to the fix round that was just checked; this new review round supersedes it.
          delete target.frozenCases
        }
        if (newFlowReview.independent) countUsageField(target, partId, 'independentReviews')
      }
      // The Reviewer of this round is dispatched with this write, so the watch names it exactly.
      recordDispatchWatch(target, {
        role: 'reviewer', name: reviewerChildName, part: partId, round, at,
        // The old watch belongs to a built-in child only: a controlled built-in dispatch, or a pilot
        // external round owned by the delivery ledger, has no such child to remind about.
        controlled: v2Reviewer || pilotExternal
      })
      return null
    }, {
      // Shared material is published only after the optimistic revision check has passed. A stale caller
      // never reaches these writes, so it cannot replace the package or patches of the winning call.
      beforeCommit: async () => {
        if (reviewScope === 'increment') await writeTextAtomic(incrementPath, sourcePatchText, 'latin1')
        else await writeTextAtomic(patchPath, fullPatchText, 'latin1')
        humanPatch = await writeHumanReviewPatch(preparedHumanPatch)
        record.humanPatch = humanPatch
        await writeTextAtomic(packagePath, rendered.text, 'utf8')
        written = external
          ? await writeExternalTaskBook(taskBookPath, prompt)
          : await writeTaskBook(taskBookPath, prompt, { controlled: v2Reviewer, issuanceId: dispatchId })
        record.taskBookPath = written.path
        if (isPlainObject(record.builtinDispatch)) {
          record.builtinDispatch.taskBookPath = written.path
          record.builtinDispatch.sha12 = written.sha12
        }
        if (isPlainObject(record.dispatch)) {
          record.dispatch.taskBookPath = written.path
          record.dispatch.sha12 = written.sha12
        }
      }
    })
  } catch (error) {
    if (reviewMaterials?.ok === true && reviewMaterials.createdRoot === true) {
      try { await rm(reviewMaterials.root, { recursive: true, force: true }) } catch { /* best effort cleanup */ }
    }
    const cleanup = await cleanupUndispatchedReviewTask({ context, agent, taskId: reviewTaskId })
    fail(`${reasonOf(error)}；${cleanup}`)
  }
  notifyMetrics(context, (metrics) => {
    const sDir = join(moduleDir, sliceId)
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    if (renderWork) {
      metrics.recordLeadWork?.({
        moduleDir,
        module: updated.module,
        sliceId,
        work: 'review-render',
        stage: 'review',
        ...renderWork,
        part: partId,
        round,
        keySuffix: `rev:${partId}:${round}`
      })
    }
    const items = []
    const pkgRel = sliceRelPath(sDir, packagePath)
    if (pkgRel !== null) {
      items.push({ category: 'reviewPackage', relPath: pkgRel, bytes: Buffer.byteLength(rendered.text, 'utf8') })
    }
    const hpRel = sliceRelPath(sDir, humanPatch?.path ?? '')
    if (hpRel !== null && typeof preparedHumanPatch?.text === 'string') {
      items.push({ category: 'reviews', relPath: hpRel, bytes: Buffer.byteLength(preparedHumanPatch.text, 'utf8') })
    }
    const srcRel = sliceRelPath(sDir, reviewScope === 'increment' ? incrementPath : patchPath)
    if (srcRel !== null) {
      items.push({ category: 'reviews', relPath: srcRel, bytes: Buffer.byteLength(sourcePatchText, 'latin1') })
    }
    const tbRel = sliceRelPath(sDir, written?.path ?? '')
    if (tbRel !== null) {
      items.push({
        relPath: tbRel,
        bytes: writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, external)
      })
    }
    if (items.length > 0) {
      metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at, items })
    }
    if (!external && written !== null) {
      registerRoleDispatch(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'reviewer',
        // Bind the stage this dispatch really is: the review after a fix round of the part is a recheck.
        stage: reviewStageOf(updated.module, findSlice(updated.module, sliceId)) === 'recheck' ? 'recheck' : 'review',
        part: partId,
        round,
        taskBookPath: written.path,
        sha12: written.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at,
        deliveryControlled: v2Reviewer
      })
    }
  })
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
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    v2Reviewer
      ? `已为 ${sliceId} 第 ${round} 轮审查签发任务书（${reviewScope === 'increment' ? '只审增量' : '全量'}，档位 ${tierInfo.tier}，基准档位 ${tierInfo.baseTier}）`
        + `${reviewTaskId === null ? '' : `（任务板卡片 ${reviewTaskId}）`}；尚未交给 Reviewer，先按下面的登记指引登记并发送后再交给 Reviewer。`
      : `已把 ${sliceId} 第 ${round} 轮审查交给 ${external ? '外部 Reviewer' : 'Reviewer'}（${reviewScope === 'increment' ? '只审增量' : '全量'}，档位 ${tierInfo.tier}，基准档位 ${tierInfo.baseTier}）${reviewTaskId === null ? '' : `（任务 ${reviewTaskId}）`}。`,
    `为什么是这一轮：${decided.reason}`,
    ...(wholeSliceReview
      ? [`本片为整片审查模式（whole-slice）：各段并行实施、整片一次审查，不再逐段审查；`
        + `${Array.isArray(slice.reviewDeferred?.parts) && slice.reviewDeferred.parts.length > 0
          ? `延后审查的原设计段：${slice.reviewDeferred.parts.join('、')}（不是跳过，也不是各段已通过）；`
          : ''}本轮审查补丁从本片初始基线到最终检查快照全量覆盖。`]
      : []),
    `档位怎么定的：${tierInfo.reason}`,
    `审查材料包：${packagePath}`,
    `任务书：${written.path}`,
    `任务书指纹：${written.sha12}`,
    `要回答的问题：${rendered.questions.length} 条`
  ]
  if (boardResult.warning !== null) lines.push(`提醒：${boardResult.warning}。`)
  if (standard.warning !== undefined) lines.push(`提醒：${standard.warning}`)
  for (const warning of warnings) lines.push(`提醒：${warning}`)
  const renderResult = {
    ok: true,
    action: 'review-render',
    sliceId,
    round,
    tier: tierInfo.tier,
    baseTier: tierInfo.baseTier,
    tierReason: tierInfo.reason,
    convergenceReminderMinutes: convergenceReminderMinutes(context.config),
    scope: reviewScope,
    reason: decided.reason,
    packagePath,
    humanPatch,
    taskBookPath: written.path,
    sha12: written.sha12,
    resultPath: v2Reviewer ? null : resultPath,
    codeReview: external || v2Reviewer ? null : { reviewPath: resultPath },
    handoff: { role: 'reviewer', artifactPath: written.path, sha12: written.sha12, schemaVersion: 1 },
    reviewTaskId,
    checklistSize: rendered.questions.length,
    warnings: [...warnings],
    ...(missingExternalEvidenceNames.length > 0
      ? { missingExternalEvidence: [...missingExternalEvidenceNames] }
      : {}),
    ...(wholeSliceReview
      ? {
        reviewMode: 'whole-slice',
        ...(isPlainObject(slice.reviewDeferred) ? { reviewDeferred: slice.reviewDeferred } : {})
      }
      : {})
  }
  if (external) {
    const args = externalArgsOf({
      role: 'reviewer',
      taskBookPath: written.path,
      sha12: written.sha12,
      cwd: record.dispatch.cwd,
      outDir: record.dispatch.outDir,
      dispatchId,
      moduleDir,
      sliceId,
      model: record.dispatch.model,
      label: reviewerChildName,
      effortLevel: record.dispatch.effortLevel,
      reviewFlow: isConvergent(slice) ? 2 : null
    })
    if (externalEffort.note !== '') lines.push(`提醒：${externalEffort.note}。`)
    lines.push('', externalArgsText({ cli: record.dispatch.cli, args }), '',
      '下一步：审查交回后用 review-ingest 收件，把返回的 resultPath 传进去。')
    if (pilotExternal) {
      lines.splice(lines.length - 1, 0,
        '这一步走新交付协议：先调 delivery-attempt（op=register、channel=external）登记这次派发，'
        + '再把上面的 externalDispatch.args 原样交给 external_agent_run；结果回来后先 delivery-attempt receive 收原件，'
        + '再 review-ingest 解释内容。')
    }
    return {
      ...renderResult,
      externalDispatch: { cli: record.dispatch.cli, args },
      ...(pilotExternal ? { external: true, dispatchId, deliveryPilot: true } : {}),
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  const hint = dispatchHint({
    config: context.config, role: 'reviewer', name: reviewerChildName, route, effort,
    tools: context.tools, agent,
    ...(isConvergent(slice) ? { transport: newFlowReview.target.transport } : {})
  })
  const reminderNote = dispatchReminderNote(reminder)
  if (reminderNote !== null) lines.push(reminderNote)
  if (v2Reviewer) {
    const continuing = isConvergent(slice) && newFlowReview.target.transport === 'continue'
    const guide = dispatchGuideOf({
      slice,
      role: 'reviewer',
      stage: reviewStageOf(updated.module, findSlice(updated.module, sliceId)) === 'recheck' ? 'recheck' : 'review',
      part: partId,
      round,
      taskBookPath: written.path,
      taskBookSha12: written.sha12,
      name: hint.name,
      example: hint.example,
      artifactLabel: '审查结果文件',
      ...(continuing
        ? {
          tell: `这次走新交付协议的受控派发，先调 delivery-attempt（op=register，role=reviewer，`
            + `stage=review，part=${partId}，round=${round}）登记这次派发；`
            + `登记返回的 dispatchMessage 要用 send_message 发回同一个 Reviewer 子智能体 ${hint.name}：`
        }
        : {})
    })
    lines.push('', ...guide.lines)
    return {
      ...renderResult,
      dispatchMessage: null,
      delivery: guide.delivery,
      dispatchHint: hint,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  const tell = isConvergent(slice) && newFlowReview.target.transport === 'continue'
    ? `下一步：用 send_message 把下面这段消息发回同一个 Reviewer 子智能体 ${hint.name}。`
    : `下一步：把下面这段消息原样发给子智能体 ${hint.name}。`
  lines.push('', tell, '', dispatchMessage(written.path, written.sha12), '', `派发参数：${hint.example}`)
  return {
    ...renderResult,
    dispatchMessage: dispatchMessage(written.path, written.sha12),
    dispatchHint: hint,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/** The verdict the Reviewer gave last time, or null when the issue was never reviewed again. */
function lastVerdictOf(issue) {
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  const last = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null
  if (!isPlainObject(last)) return null
  return {
    round: Number.isInteger(last.round) ? last.round : null,
    status: typeof last.status === 'string' ? last.status : null,
    evidence: typeof last.evidence === 'string' ? last.evidence : null
  }
}

/**
 * The registered advice issuance of the record that produced one fix round's repair packages: the
 * Designer arbitration record when the fix round comes from its receipt, the received review round of
 * this verification otherwise. An unmarked record keeps the old format; a damaged marker stops here
 * instead of being guessed.
 * @param options - `{ arbitration, review }`; the record this fix round really consumes
 * @returns `{ version, patchless, problem }` from `adviceIssuanceOf`
 */
function fixAdviceIssuanceOf({ arbitration = null, review = null } = {}) {
  const record = isPlainObject(arbitration) ? arbitration : review
  const issuance = adviceIssuanceOf(record)
  if (issuance.problem !== '') fail(issuance.problem)
  return issuance
}

/**
 * Which stored record a fix round's repair package really came from: the winner of the same
 * newest-package ordering `latestRepairOf` uses (newest round first, then arbitration over a verdict
 * and a verdict over the finding's first package). A same-root re-report package folded in this round
 * occupies the newest-package slot with `FOLDED_REVIEW_REPAIR_KIND`; it came from the current review
 * record, so its issuance source is that review round rather than a Designer arbitration receipt.
 * Only the winning source and its round are reported; an issue with no usable package reports null.
 * @param issue - one stored issue
 * @returns `{ kind: 'review' | 'arbitration', round }`, or null
 */
function latestRepairSourceOf(issue) {
  const candidates = []
  const ownRound = Number.isInteger(issue?.round) ? issue.round : null
  if (repairOf(issue?.repair) !== null) {
    candidates.push({ kind: 'review', round: ownRound, priority: 0, order: 0 })
  }
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  verdicts.forEach((verdict, index) => {
    if (repairOf(verdict?.repair) === null) return
    candidates.push({
      kind: 'review',
      round: Number.isInteger(verdict?.round) ? verdict.round : null,
      priority: 1,
      order: index
    })
  })
  const arbitrated = isPlainObject(issue?.arbitratedRepair) ? issue.arbitratedRepair : null
  if (arbitrated !== null) {
    const raw = isPlainObject(arbitrated.repair) ? arbitrated.repair : arbitrated
    if (repairOf(raw) !== null) {
      candidates.push({
        kind: gradingTextOf(arbitrated.kind) === FOLDED_REVIEW_REPAIR_KIND ? 'review' : 'arbitration',
        round: Number.isInteger(arbitrated.round) ? arbitrated.round : null,
        priority: 2,
        order: verdicts.length
      })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((left, right) => {
    const leftRound = left.round === null ? -Infinity : left.round
    const rightRound = right.round === null ? -Infinity : right.round
    if (leftRound !== rightRound) return rightRound - leftRound
    if (left.priority !== right.priority) return right.priority - left.priority
    return right.order - left.order
  })
  const winner = candidates[0]
  return { kind: winner.kind, round: winner.round }
}

/**
 * The archived Designer arbitration receipt that answered one review round of one part, or null.
 * Only an ingested arbitration receipt of the same part and the exact same round counts: a void audit
 * entry, an in-flight dispatch, another part or round, or another record kind never produced a repair
 * package of this round, so a caller can never borrow one to stand in for it.
 * @param slice - one Slice record
 * @param partId - part id
 * @param round - review round number
 * @returns the archived receipt, or null
 */
function arbitrationReceiptOfRound(slice, partId, round) {
  if (!Number.isInteger(round)) return null
  const history = Array.isArray(slice?.arbitrationHistory) ? slice.arbitrationHistory : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]
    if (!isPlainObject(entry)) continue
    if (entry.kind !== ARBITRATION_KIND) continue
    if (entry.part !== partId) continue
    if (entry.round !== round) continue
    if (entry.ingestedAt === null || entry.ingestedAt === undefined || entry.ingestedAt === '') continue
    if (!Array.isArray(entry.decisions)) continue
    return entry
  }
  return null
}

/**
 * Whether one review record is a received round record rather than a dispatch placeholder: a repair
 * package can only come from a round whose result was really taken in (`ingestedAt` recorded).
 * @param review - one entry of `slice.reviews`
 * @returns true for a registered review record
 */
function isRegisteredReviewRecord(review) {
  return isPlainObject(review)
    && review.ingestedAt !== null && review.ingestedAt !== undefined && review.ingestedAt !== ''
}

/**
 * The advice issuance of every record that really produced one resolve-opened fix round's repair
 * packages, issue by issue.
 *
 * Each fix-list issue's winning package names its own source: the review record of its round, or the
 * archived Designer arbitration receipt of the same round. Only a record of the same part, the exact
 * source round and that source kind may supply the issuance - there is no fallback to the current
 * round or to the other kind, so an old package is never re-signed with a newer version and an
 * arbitration package never borrows a review record. A registered old record without the marker keeps
 * the old format; a missing, unregistered or damaged source stops the whole round before any write and
 * names the issue and the record it lacks. The Slice's protocol marker is never consulted.
 * @param options - `{ slice, partId, round, fixList }`
 * @returns `{ versions }`; the registered version (`0` or `2`) of the actual source per fix-list
 *   issue, in fix-list order
 */
function resolveFixIssueIssuancesOf({ slice, partId, round, fixList } = {}) {
  const versions = []
  for (const issue of Array.isArray(fixList) ? fixList : []) {
    const issueId = typeof issue?.id === 'string' && issue.id !== '' ? issue.id : '（没有编号）'
    const source = latestRepairSourceOf(issue)
    if (source === null) {
      fail(`问题 ${issueId} 的根因包没有可追溯的来源记录：不能确定它按哪一轮、哪类记录签发，不能开修复轮`)
    }
    if (!Number.isInteger(source.round) || source.round < 1) {
      fail(`问题 ${issueId} 的根因包没有登记来源轮次（读到 ${String(source.round)}）：`
        + '不能借用当前轮或其他轮次的签发版，不能开修复轮')
    }
    const sourceRound = source.round
    // The source round's records are looked up strictly by part and exact round. Only the record of
    // the winning package's kind is required; a present same-round record of the other kind is still
    // checked for a damaged marker so it cannot be silently hidden behind the source.
    const review = reviewRecordOfRound(slice, partId, sourceRound)
    const arbitration = arbitrationReceiptOfRound(slice, partId, sourceRound)
    let chosen
    if (source.kind === 'arbitration') {
      if (arbitration === null) {
        const history = Array.isArray(slice?.arbitrationHistory) ? slice.arbitrationHistory : []
        const sameRound = history.some((entry) => isPlainObject(entry)
          && entry.part === partId && entry.round === sourceRound)
        fail(`问题 ${issueId} 的根因包来自第 ${sourceRound} 轮 Designer 技术裁决（段 ${partId}），`
          + `但这一轮的裁决回执${sameRound ? '还没有收件登记（缺收件时间、decisions 或来源类型不符）' : '整条缺失'}：`
          + '不能借用同轮审查记录、当前轮或其他轮次的签发版，不能开修复轮')
      }
      chosen = arbitration
    } else if (source.kind === 'review') {
      if (review === null) {
        const elsewhere = sourceRound === round ? '其他轮次' : `当前第 ${round} 轮或其他轮次`
        fail(`问题 ${issueId} 的根因包来自第 ${sourceRound} 轮审查（段 ${partId}），`
          + `但这一轮的审查记录整条缺失：不能借用${elsewhere}、其他来源的签发版，不能开修复轮`)
      }
      if (!isRegisteredReviewRecord(review)) {
        fail(`问题 ${issueId} 的根因包来自第 ${sourceRound} 轮审查（段 ${partId}），`
          + '但这一轮的审查记录还没有收件登记：不能当旧格式借用，不能开修复轮')
      }
      chosen = review
    } else {
      fail(`问题 ${issueId} 的根因包来源类型不认识（${String(source.kind)}）：不能开修复轮`)
    }
    for (const [label, record] of [
      ['审查记录', review],
      ['Designer 技术裁决回执', arbitration]
    ]) {
      if (!isPlainObject(record)) continue
      const checked = adviceIssuanceOf(record)
      if (checked.problem !== '') {
        fail(`问题 ${issueId} 的根因包来源（第 ${sourceRound} 轮${label}，段 ${partId}）：${checked.problem}`)
      }
    }
    const issuance = fixAdviceIssuanceOf({
      arbitration: source.kind === 'arbitration' ? arbitration : null,
      review
    })
    versions.push(issuance.version)
  }
  // The current review round (and a same-round arbitration receipt) decides the stop being lifted:
  // a damaged marker there also stops, even when every repair package came from an older round.
  for (const [label, record] of [
    ['审查记录', reviewRecordOfRound(slice, partId, round)],
    ['Designer 技术裁决回执', arbitrationReceiptOfRound(slice, partId, round)]
  ]) {
    if (!isPlainObject(record)) continue
    const checked = adviceIssuanceOf(record)
    if (checked.problem !== '') fail(`当前第 ${round} 轮${label}（段 ${partId}）：${checked.problem}`)
  }
  return { versions }
}

/**
 * Validate the per-issue issuance versions of one fix round's fix list. Absent means the single
 * `patchless` option of the older callers applies to every issue. When present, every entry must name
 * a known issuance version and a patchless entry is only legal on the convergence protocol.
 * @param options - `{ versions, count, reviewFlow }`
 * @returns the normalized versions (`0` or `2`), or null when no per-issue list was given
 */
function fixRoundIssueVersionsOf({ versions, count, reviewFlow } = {}) {
  if (!Array.isArray(versions)) return null
  if (versions.length !== count) {
    fail(`修复清单有 ${count} 项，但登记了 ${versions.length} 个签发版本：两者对不上，不能出修复书`)
  }
  return versions.map((value) => {
    const format = adviceFormatOf(value)
    if (format.problem !== '') fail(format.problem)
    if (format.patchless && reviewFlow !== 2) {
      fail('无建议补丁的修复格式只用于新片协议（reviewFlow 2）；登记记录与任务书不一致，不能出书')
    }
    return format.version
  })
}

/** The issue fields a fix task book has to hand over. */
function fixIssueFields(issue, { includeRepair = false, patchless = false } = {}) {
  const fields = {
    id: issue.id,
    severity: issue.severity,
    mustFix: issue.mustFix,
    file: issue.file,
    line: issue.line,
    issue: issue.issue,
    impact: issue.impact,
    fix: issue.fix,
    evidence: issue.evidence,
    triggerPath: issue.triggerPath,
    // The three fields that say what would make this problem visible and whether it is the same hole as
    // before travel with the issue, so the next round hands them back instead of only the original text.
    failureCondition: isPlainObject(issue.failureCondition)
      ? issue.failureCondition
      : { when: '', actual: '', expected: '' },
    continues: typeof issue.continues === 'string' && issue.continues !== '' ? issue.continues : null,
    whyNotClosed: typeof issue.whyNotClosed === 'string' ? issue.whyNotClosed : '',
    // The entrance the problem came in through travels with the issue too: it is what lets the next
    // round - and the Lead - tell a problem found in real data from one written out of thin air.
    entry: typeof issue.entry === 'string' && issue.entry !== '' ? issue.entry : null,
    // How far the plugin gets with the problem travels with it as well: the next round re-reviews it
    // under the same level instead of guessing again.
    reachability: typeof issue.reachability === 'string' && issue.reachability !== '' ? issue.reachability : null,
    verdict: lastVerdictOf(issue)
  }
  // Only the new protocol hands the root-cause package over; an old Slice keeps its fix list byte for byte.
  if (includeRepair) fields.repair = latestRepairOf(issue, { patchless })
  return fields
}

/**
 * Prepare one fix round: write the issue list, create the fix task and render its task book.
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, fixList, context, agent }`
 * @returns the artifacts the caller records in the module document in one write
 */
async function prepareFixRound({
  moduleDir, module, slice, sliceId, partId, round, fixList, context, agent,
  reviewFlow = null, fixerName = null, transport = null, minimumGuidance = '', patchless = false, issueAdviceVersions = null
}) {
  // A Slice that already selected the formal built-in channel cannot be handed an old fix book by an
  // instance without the delivery adapter: stop before the issue list or the book is produced.
  const controlProblem = builtinDispatchProblemOf(slice, context)
  if (controlProblem !== '') fail(controlProblem)
  const issuesPath = fixIssuesPathOf(moduleDir, sliceId, partId, round)
  // A mixed fix list carries each issue's own issuance version (validated by `openFixRound`); a
  // single-version round keeps the round-level `patchless` option exactly as before.
  const issueVersions = Array.isArray(issueAdviceVersions) ? issueAdviceVersions : null
  const patchlessAt = (index) => (issueVersions === null
    ? patchless
    : issueVersions[index] === ADVICE_VERSION_PATCHLESS)
  const fields = fixList.map((issue, index) => fixIssueFields(issue, {
    includeRepair: reviewFlow === 2,
    patchless: patchlessAt(index)
  }))
  const fixFiles = [
    ...new Set([
      ...(Array.isArray(slice.scope) ? slice.scope : []),
      ...fields.map((field) => field.file).filter((file) => typeof file === 'string' && file.trim() !== '')
    ])
  ]
  const issuesPayload = `${JSON.stringify({ round, part: partId, issues: fields }, null, 2)}\n`
  await writeJsonAtomic(issuesPath, { round, part: partId, issues: fields })
  const issuesBytes = Buffer.byteLength(issuesPayload, 'utf8')
  const fixTaskBookPath = fixTaskBookPathOf(moduleDir, sliceId, partId, round)
  const fixResultPath = fixResultPathOf(moduleDir, sliceId, partId, round)
  // A Slice on the delivery protocol hands the Fixer a controlled dispatch: the book and the answer name
  // the destination registration generates for this attempt instead of the fixed fix-result file.
  const v2Fixer = isTeamDelivery(slice) && formalDeliveryOn(context)
  // A designated executor Lead uses the native team board for its file-scoped Fixer; the root's old
  // fixed-slot board stays as history.
  const boardResult = nativeExecutorActive(context)
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams,
      agent,
      slice: sliceForBoard(slice, ['fix']),
      taskBookPaths: { fix: fixTaskBookPath },
      slots: ['fix']
    }))
  const board = boardResult.board
  const fixTaskId = isPlainObject(board?.tasks?.fix) ? board.tasks.fix.id : null
  const prompt = fixPrompt({
    module,
    slice,
    moduleDir,
    sliceDir: sliceDirOf(moduleDir, sliceId),
    fixTaskId,
    round,
    issuesPath,
    issues: fields,
    implTaskBookPath: join(tasksDirOf(moduleDir, sliceId), `${sliceId}-impl.md`),
    resultPath: fixResultPath,
    scope: slice.scope,
    // The fix book names the standard paths of this installation, so the plugin root the action already
    // holds is passed on instead of letting the task book fall back to its own location.
    pluginRoot: context.pluginRoot,
    // A fix round loses the language of the change first, so the standards are resolved again from the
    // files it may touch: the scope of the design plus the file of every issue, because a design scope
    // that names a directory says nothing about the language of the file the problem sits in.
    profiles: effectiveCodeProfiles(context.config),
    files: fixFiles,
    reviewFlow,
    controlled: v2Fixer,
    minimumGuidance,
    ...(issueVersions !== null
      ? { issueAdviceVersions: issueVersions }
      : (patchless ? { adviceVersion: ADVICE_VERSION_PATCHLESS } : {}))
  })
  const written = await writeTaskBook(fixTaskBookPath, prompt, { controlled: v2Fixer })
  const hint = dispatchHint({
    config: context.config, role: 'task',
    name: fixerName ?? childNameOf({ role: 'tasker', id: sliceId, slice }),
    tools: context.tools, agent,
    ...(transport === null ? {} : { transport })
  })
  const guide = dispatchGuideOf({
    slice,
    role: 'tasker',
    stage: 'fix',
    part: partId,
    round,
    taskBookPath: written.path,
    taskBookSha12: written.sha12,
    name: hint.name,
    example: hint.example,
    artifactLabel: '修复交付文件'
  })
  return {
    issuesPath,
    issuesBytes,
    taskBookPath: written.path,
    taskBookBytes: writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, false),
    sha12: written.sha12,
    resultPath: v2Fixer ? null : fixResultPath,
    fixTaskId,
    board,
    warning: boardResult.warning,
    hint,
    message: v2Fixer ? null : dispatchMessage(written.path, written.sha12),
    // The register guidance travels only with the book it belongs to: a book this instance wrote on the
    // old path must not come back with "register first" lines, and a controlled book always does.
    delivery: v2Fixer ? guide.delivery : null,
    guideLines: v2Fixer ? guide.lines : [],
    controlled: v2Fixer
  }
}

/**
 * Record the method one formal fix round really hands to the Fixer on each issue. The Reviewer's own
 * `repair` stays untouched: this list says what was executed, so a later arbitration can tell a new
 * method from one that already failed without reading a later claim as history.
 * @param issues - the stored issues of the Slice
 * @param fixList - the issues this round hands over
 * @param round - the formal fix round number
 * @param options - `{ patchless }`; true when the issued format forbids suggested patches
 * @returns the issue list with the executed method appended
 */
function issuesWithExecutedRepairs(issues, fixList, round, reviewRound = null, { patchless = false, patchlessFor = null } = {}) {
  const ids = new Set((Array.isArray(fixList) ? fixList : []).map((issue) => issue?.id).filter(Boolean))
  if (ids.size === 0) return Array.isArray(issues) ? issues : []
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    if (!ids.has(issue?.id)) return issue
    const usePatchless = typeof patchlessFor === 'function' ? patchlessFor(issue) === true : patchless === true
    const repair = latestRepairOf(issue, { patchless: usePatchless })
    if (repair === null) return issue
    const history = Array.isArray(issue.executedRepairs) ? issue.executedRepairs : []
    return {
      ...issue,
      executedRepairs: [...history, {
        round,
        reviewRound,
        solution: repair.solution,
        principle: repair.principle,
        patch: repair.patch
      }]
    }
  })
}

/**
 * Close the problems the machine proved and keep the check it proved them with on the record.
 * @param issues - the stored issues of the Slice
 * @param ids - the issue ids the machine proved fixed
 * @param options - `{ check, at }`
 * @returns the issue list with those problems closed
 */
function closeMachineProvenIssues(issues, ids, { check, at, round = null } = {}) {
  const wanted = new Set(Array.isArray(ids) ? ids : [])
  if (wanted.size === 0) return Array.isArray(issues) ? issues : []
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    if (!wanted.has(issue?.id)) return issue
    return {
      ...issue,
      status: 'closed',
      outcome: 'fixed',
      closedBy: 'machine',
      closedAt: at,
      closedRound: round,
      machineCheck: {
        n: check?.n ?? null, commit: check?.commit ?? null, patchSha256: check?.patchSha256 ?? null
      }
    }
  })
}

/**
 * The problems of one new-protocol fix round that may be frozen for a machine check: a low-risk local
 * ordinary item with no suggested patch and at least one acceptance case, never a confirmed hard/missing/
 * dispute item, a must-fix problem or a contract change. The freeze reads the package `latestRepairOf`
 * really picks (the newest verdict/arbitration package), not the stale package of the original finding.
 * @returns issues whose `repair` is the package really handed to the Fixer
 */
function machineFreezeIssuesOf(slice, fixList) {
  return (Array.isArray(fixList) ? fixList : []).map((issue) => {
    // Machine closure is only for a low-risk local ordinary fix. A confirmed hard/missing/dispute item
    // or a must-fix problem must be independently reviewed even when its package claims low risk.
    if (gradingTextOf(issue?.classification) !== '' && gradingTextOf(issue.classification) !== 'ordinary') return null
    if (issue?.mustFix !== null && issue?.mustFix !== undefined && issue?.mustFix !== false) return null
    const repair = latestRepairOf(issue)
    if (repair === null) return null
    if (repair.risk !== 'low') return null
    if (repair.patch !== null) return null
    if (!Array.isArray(repair.cases) || repair.cases.length === 0) return null
    if (issue?.category === 'contract') return null
    return { ...issue, repair }
  }).filter((issue) => issue !== null)
}

/**
 * Whether a downstream `taskGuidance` candidate may be accepted by this action at all. It is only a
 * candidate for a formal V2, no-design, non-manual A1 Slice whose frozen risk is not `low`; the action's
 * own branch checks below still decide whether this very call opens a fix round or writes a recovery book.
 * @param options - `{ taskGuidance, context, slice }`
 * @returns a Chinese refusal, or '' when the candidate may proceed to the branch checks
 */
function taskGuidanceEntryProblemOf({ taskGuidance, context, slice }) {
  if (taskGuidance === undefined) return ''
  if (!isTeamDelivery(slice) || !formalDeliveryOn(context) || !isConvergent(slice)) {
    return 'taskGuidance 下游补批只用于正式 V2、新流程的 A1 受控交付；这次不是该入口，不能接收 taskGuidance；没有发起审批、没有记录、没有写书'
  }
  if (isPlainObject(slice?.design)) {
    return '这一片已有设计记录：taskGuidance 只用于 A1/无设计片，不能接收下游补批候选；没有发起审批、没有记录、没有写书'
  }
  if (slice?.manualImplementation === true) {
    return '这一片是人工实施：taskGuidance 只用于受控 A1 交付，不能接收下游补批候选；没有发起审批、没有记录、没有写书'
  }
  const policy = deliveryPolicyOf(slice)
  if (!isPlainObject(policy) || gradingTextOf(policy?.risk) === 'low') {
    return '当前冻结政策风险为 low（或政策缺失）：最低指导不需要下游补批，不能接收 taskGuidance；没有发起审批、没有记录、没有写书'
  }
  return ''
}

/**
 * Ask the trusted guidance port to approve one downstream `taskGuidance` supplement before any module
 * write. It is called only after the caller proved this very call opens a fix round or writes a recovery
 * book, and always outside the `updateModule` lock.
 * @param options - `{ taskGuidance, context, agent, current, slice, moduleDir, sliceId, partId, stage, round, actionName }`
 * @returns the approval result, or null when no candidate was supplied
 */
async function approveTaskGuidanceOf({
  taskGuidance, context, agent, current, slice, moduleDir, sliceId, partId, stage, round, actionName
}) {
  if (taskGuidance === undefined) return null
  const problem = taskGuidanceEntryProblemOf({ taskGuidance, context, slice })
  if (problem !== '') fail(problem)
  const seam = context?.deliveryGuidance
  if (typeof seam !== 'function' || typeof seam.approve !== 'function') {
    fail(`${sliceId} 当前工具实例没有装好受信指导审批端口（deliveryGuidance.approve）：不能接收下游 taskGuidance 补批；没有发起审批、没有记录、没有写书`)
  }
  const caller = await leadCallerOf(context)
  if (caller.problem !== null) {
    fail(`${sliceId} 不能确认这次下游补批的实际执行根（${caller.problem}）：没有发起审批、没有记录、没有写书`)
  }
  const policy = deliveryPolicyOf(slice)
  const scope = Array.isArray(slice?.scope) ? [...slice.scope] : []
  const planGeneration = planGenerationOf(current)
  const authState = authorizeWith(context, authorizationFactsOf({
    call: { moduleDir },
    module: current,
    slice,
    scope: { sliceId, planGeneration },
    grant: { caller: caller.caller, root: caller.root }
  }))
  if (authState !== 'authorized') {
    fail(`${sliceId} 这次下游补批没有当前有效授权（${authorizationProblemOf(authState)}）：没有发起审批、没有记录、没有写书`)
  }
  let approval = null
  try {
    approval = await seam.approve({
      agent,
      signal: context?.exec?.signal,
      callId: context?.exec?.callId,
      moduleDir,
      module: current,
      slice,
      scope,
      policy,
      policyId: String(policy?.policyId ?? ''),
      policyRisk: policy?.risk,
      authorizationDigest: guidanceAuthorizationDigestOf(policy?.authorization),
      authorizationState: authState,
      rootId: String(caller.root?.id ?? ''),
      moduleRevision: Number.isInteger(current?.revision) ? current.revision : 0,
      planGeneration,
      sliceId,
      partId,
      stage,
      round,
      taskGuidance
    })
  } catch (error) {
    fail(`${sliceId} 下游 taskGuidance 补批没有完成（${String(error?.message ?? error)}）：没有写任务书，也没有改模块`)
  }
  if (!isPlainObject(approval) || approval.ok !== true) {
    fail(`${sliceId} 下游 taskGuidance 补批没有通过：${String(approval?.problem ?? '受信指导审批端口没有给出批准')}；没有写任务书，也没有改模块`)
  }
  return approval
}

/**
 * Open one fix round: write the issue list, take one dispatch and one round out of the budget, create
 * the fix task, render its task book and leave the Slice in `fixing`. `review-verify` and `resolve`
 * both start a fix round through this, so the two can never count, write or hand out different things.
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, fixList, context, agent, mutate }`;
 *   `mutate` records whatever else the same write has to change (the review round, the user's answer)
 * @returns `{ updated, prepared }`; `prepared` carries the issue list, the task book and the message
 */
async function openFixRound({
  moduleDir, module, slice, sliceId, partId, round, fixList, context, agent, mutate,
  reviewFlow = null, fixerName = null, transport = null, frozenCases = null, countRegularFixRound = true,
  afterMutate = null, deliveryGate = null, beforeCommit = null, beforeSelect = null,
  patchless = false, issueAdviceVersions = null, taskGuidance = undefined
}) {
  let prepared = null
  const at = currentTime(context)
  const newFlow = reviewFlow === 2 || isConvergent(slice)
  // A mixed fix list names one issuance version per issue; a single-version round keeps the old
  // `patchless` option. A damaged or mismatched per-issue list stops before any book or state write.
  const issueVersions = fixRoundIssueVersionsOf({
    versions: issueAdviceVersions,
    count: Array.isArray(fixList) ? fixList.length : 0,
    reviewFlow: newFlow ? 2 : null
  })
  const patchlessAt = (index) => (issueVersions === null
    ? patchless === true
    : issueVersions[index] === ADVICE_VERSION_PATCHLESS)
  const patchlessById = issueVersions === null
    ? null
    : new Map((Array.isArray(fixList) ? fixList : []).map((issue, index) => [issue?.id, patchlessAt(index)]))
  const partUsage = newFlow
    ? usageOf(slice, partId)
    : { fixRounds: 0, expertFixes: 0 }
  const fixRoundNumber = partUsage.fixRounds + partUsage.expertFixes + 1
  const fixer = newFlow
    ? (fixerName ?? fixerNameOf({ slice, part: partId, round: fixRoundNumber }))
    : childNameOf({ role: 'tasker', id: sliceId, slice })
  if (taskGuidance !== undefined) {
    await approveTaskGuidanceOf({
      taskGuidance, context, agent, current: module, slice, moduleDir, sliceId, partId,
      stage: 'fix', round, actionName: 'fix-round'
    })
  }
  // A formal fix round of the delivery protocol only opens when the records and the trusted guidance
  // seam support the minimum guidance of the frozen risk; otherwise nothing is written and no Fixer
  // is dispatched. The two older protocols keep their existing fix books untouched.
  let minimumGuidance = ''
  if (isTeamDelivery(slice)) {
    const deliveryPolicy = deliveryPolicyOf(slice)
    const assessed = assessDeliveryGuidanceFor({
      context,
      module,
      slice,
      moduleDir,
      stage: 'fix',
      part: { id: partId, text: '' },
      round,
      policyId: String(deliveryPolicy?.policyId ?? ''),
      policyRisk: deliveryPolicy?.risk,
      impactRisk: '',
      scope: Array.isArray(slice.scope) ? slice.scope : [],
      authorizationDigest: guidanceAuthorizationDigestOf(deliveryPolicy?.authorization),
      fixList,
      overBudget: deliveryOverBudgetFactOf(slice)
    })
    if (!assessed.ok) fail(deliveryGuidanceProblemOf(assessed, { action: 'fix-round', sliceId }))
    minimumGuidance = assessed.text
  }
  // Freezing is decided here, from the Slice and the package really handed over, so every caller of a
  // new-protocol fix round freezes the same thing: the source check's snapshot, the latest package and
  // only the low-risk local cases. Contract changes and patched (L3) packages are never frozen.
  const frozenBase = newFlow
    ? freezeCases({
      issues: machineFreezeIssuesOf(slice, fixList),
      check: (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null,
      verifications: Array.isArray(slice.verifications) ? slice.verifications : []
    })
    : frozenCases
  // The freeze also records the acceptance basis it was taken under: the check verifies these optional
  // fields against the current contract/scope/tier and turns a mismatch into a targeted review instead of
  // a machine pass. Missing fields keep the check's older compatibility path.
  const frozen = newFlow && frozenBase !== null
    ? {
      ...frozenBase,
      contractAsOf: module?.contract?.asOf ?? null,
      authorization: {
        scope: Array.isArray(slice.scope) ? [...slice.scope] : [],
        reviewTier: slice.reviewTier ?? null
      }
    }
    : frozenBase
  // The fix round hands the same part to the same Tasker again, so any timer of the dispatch it replaces
  // is dropped before this one is arranged.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  // The fix book, the ledger and the old watch of this round read one judgment: only a dispatch the
  // controlled adapter really runs is the delivery's own, and the old path keeps its old watch.
  const v2Fixer = isTeamDelivery(slice) && formalDeliveryOn(context)
  const writeFixBook = async (draft) => {
    prepared = await prepareFixRound({
      moduleDir, module, slice, sliceId, partId, round, fixList, context, agent,
      reviewFlow: newFlow ? 2 : null, fixerName: newFlow ? fixer : null,
      transport: newFlow ? 'new' : null, minimumGuidance, patchless, issueAdviceVersions: issueVersions
    })
    const target = findSlice(draft, sliceId)
    if (prepared.board !== null) target.board = prepared.board
  }
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    if (typeof mutate === 'function') mutate(target, draft)
    // A formal fix round of a delivery-protocol Slice is a dispatch the frozen V2 ledger accounts for,
    // so the old per-Slice counter is not spent a second time. The fix-round counter keeps its rule.
    if (!v2DispatchAccounted(target)) countDispatch(target)
    if (countRegularFixRound) countFixRound(target)
    target.status = 'fixing'
    // The same write that opens this fix round fixes the formal built-in selection.
    if (isTeamDelivery(target) && formalDeliveryOn(context)) {
      markFormalBuiltin(target, { at, source: 'fix-round' })
    }
    delete target.verify
    if (newFlow) {
      // The method really handed over is kept beside the Reviewer's package, and the fresh fixer is the
      // owner of this part from now on. Frozen machine cases belong to this very fix round only.
      target.issues = issuesWithExecutedRepairs(target.issues, fixList, fixRoundNumber, round, {
        patchless,
        ...(patchlessById === null ? {} : { patchlessFor: (issue) => patchlessById.get(issue?.id) === true })
      })
      target.activeExecutor = { name: fixer, part: partId, round }
      if (frozen !== null && Array.isArray(frozen.cases) && frozen.cases.length > 0) {
        target.frozenCases = frozen
      } else {
        delete target.frozenCases
      }
      // Independent acceptance-basis trace for every true V2 fix round (hard-only rounds included): the
      // old basis is kept in history and the current contract/scope/tier are recorded beside the frozen
      // machine cases. The older reviewFlow:2 generation keeps its old frozenCases-only behaviour and is
      // never stopped by a new basis recorded for V2.
      if (isTeamDelivery(target)) {
        if (isPlainObject(target.fixBasis)) {
          target.fixBasisHistory = [
            ...(Array.isArray(target.fixBasisHistory) ? target.fixBasisHistory : []), target.fixBasis
          ]
        }
        target.fixBasis = {
          part: partId,
          round,
          check: (Array.isArray(target.checks) ? target.checks : []).at(-1)?.n ?? null,
          commit: (Array.isArray(target.checks) ? target.checks : []).at(-1)?.commit ?? null,
          contractAsOf: module?.contract?.asOf ?? null,
          authorization: {
            scope: Array.isArray(slice.scope) ? [...slice.scope] : [],
            reviewTier: slice.reviewTier ?? null
          },
          at
        }
      }
      if (typeof afterMutate === 'function') afterMutate(target, draft)
    }
    // The fix book goes to the same Tasker, in this part, with this problem list: the watch names the
    // very round `prepareFixRound` is writing, so a late delivery can be told apart from this one.
    recordDispatchWatch(target, {
      role: 'tasker', name: fixer, part: partId, round, at, controlled: v2Fixer
    })
    return null
  }, writeOptionsWithHook(deliveryGate, typeof beforeCommit === 'function'
    ? async (draft, info) => {
      // The caller's evidence guard runs before the fix book is prepared, inside the same lock as the
      // module write: a swapped arbitration original cannot publish a fix round or a fix book.
      await beforeCommit(draft, info)
      await writeFixBook(draft, info)
    }
    : writeFixBook, typeof beforeSelect === 'function' ? beforeSelect : null))
  notifyMetrics(context, (metrics) => {
    const sDir = join(moduleDir, sliceId)
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    const items = []
    const issRel = sliceRelPath(sDir, prepared?.issuesPath ?? '')
    if (issRel !== null && Number.isSafeInteger(prepared?.issuesBytes)) {
      items.push({ category: 'reviews', relPath: issRel, bytes: prepared.issuesBytes })
    }
    const tbRel = sliceRelPath(sDir, prepared?.taskBookPath ?? '')
    if (tbRel !== null && Number.isSafeInteger(prepared?.taskBookBytes)) {
      items.push({ category: 'tasks', relPath: tbRel, bytes: prepared.taskBookBytes })
    }
    if (items.length > 0) {
      metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at, items })
    }
    if (prepared !== null && typeof prepared.taskBookPath === 'string' && typeof prepared.sha12 === 'string') {
      registerRoleDispatch(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'tasker',
        stage: 'fix',
        part: partId,
        round,
        taskBookPath: prepared.taskBookPath,
        sha12: prepared.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at,
        deliveryControlled: v2Fixer
      })
    }
  })
  const reminder = await armDispatchReminder({
    moduleDir,
    module: updated.module,
    sliceId,
    committedRevision: updated.module.revision,
    previousScheduleId,
    context,
    agent
  })
  return { updated, prepared, reminderNote: dispatchReminderNote(reminder) }
}

/**
 * The lines a fix round hands back to the Lead: what was written, the fingerprint and the message that
 * goes to the same Tasker. Shared by every action that opens one, so a fix round always reads the same
 * no matter which action started it.
 * @param prepared - the artifacts `openFixRound` returned
 * @returns Markdown lines
 */
function fixRoundLinesOf(prepared) {
  const lines = [
    `问题清单：${prepared.issuesPath}`,
    `任务书：${prepared.taskBookPath}`,
    `任务书指纹：${prepared.sha12}`,
    ''
  ]
  if (isPlainObject(prepared.delivery)) {
    lines.push(...(Array.isArray(prepared.guideLines) ? prepared.guideLines : []),
      '登记后把返回的 dispatchMessage 派给这一轮的 Fixer；改完重新 check。未登记前还没有交给 Fixer。')
  } else {
    lines.push(
      prepared.hint?.transport === 'new'
        ? '下一步：把下面这段消息原样发给新的 Fixer，改完重新 check。'
        : '下一步：把下面这段消息原样发给同一个 Tasker，改完重新 check。',
      '',
      prepared.message,
      '',
      `派发参数：${prepared.hint.example}`
    )
  }
  if (prepared.warning !== null && prepared.warning !== undefined) lines.push(`提醒：${prepared.warning}。`)
  return lines
}

/**
 * The delivery fields of one built-in dispatch answer: a controlled attempt names the registration
 * instead of the fixed result file, and the old protocol keeps exactly what it always returned.
 * @param prepared - the artifacts `prepareFixRound` / `prepareNextPart` returned
 * @returns `{ implPath, dispatchMessage }` or `{ implPath: null, dispatchMessage: null, delivery }`
 */
function dispatchFieldsOf(prepared) {
  if (isPlainObject(prepared?.delivery)) {
    return { implPath: null, dispatchMessage: null, delivery: prepared.delivery }
  }
  return { implPath: prepared?.resultPath ?? null, dispatchMessage: prepared?.message ?? null }
}

/**
 * Prepare the next part of a split Slice: a fresh implementation task and task book.
 * @param options - `{ moduleDir, module, slice, context, agent, bookIdentity }`; `bookIdentity` adds the
 *   complete-file digest of the task book the writer actually stored, only for callers that must prove
 *   that artifact later
 * @returns the artifacts the caller records in the module document in one write
 */
async function prepareNextPart({ moduleDir, module, slice, context, agent, bookIdentity = false }) {
  // A Slice that already selected the formal built-in channel cannot be handed an old next-part book by
  // an instance without the delivery adapter: stop before the book or the task is produced.
  const controlProblem = builtinDispatchProblemOf(slice, context)
  if (controlProblem !== '') fail(controlProblem)
  const nextIndex = slice.currentPart + 1
  const nextPart = Array.isArray(slice.parts) ? slice.parts[nextIndex] : null
  if (!isPlainObject(nextPart)) fail(`${String(slice?.id)} 没有下一段`)
  const prospective = { ...slice, currentPart: nextIndex }
  // A Slice whose implementation is manual keeps every part manual: no Tasker task, no task book and no
  // dispatch is created for the next part, and the caller only switches the part.
  if (slice.manualImplementation === true) {
    return {
      manual: true,
      budgetStopped: false,
      nextIndex,
      nextPart,
      implTaskId: null,
      board: null,
      warning: null,
      taskBookPath: null,
      sha12: null,
      resultPath: null,
      hint: null,
      message: null,
      prospective
    }
  }
  const nextPartRoom = isTeamDelivery(prospective) && v2DispatchAccounted(prospective)
    ? v2DispatchRoomOf({ slice: prospective, config: context.config, partId: usageKey(prospective) }) > 0
    : canDispatch(prospective, context.config)
  if (!nextPartRoom) {
    return { budgetStopped: true, prospective }
  }
  // The next part is a fresh implementation dispatch of the same Slice: its minimum guidance follows
  // the frozen policy risk and the recorded task/design facts, and a missing field stops the book and
  // the dispatch before either exists. The two older protocols keep their next-part books unchanged.
  let minimumGuidance = ''
  if (isTeamDelivery(prospective)) {
    const deliveryPolicy = deliveryPolicyOf(prospective)
    const assessed = assessDeliveryGuidanceFor({
      context,
      module,
      slice: prospective,
      moduleDir,
      stage: 'next-part',
      part: nextPart,
      round: null,
      policyId: String(deliveryPolicy?.policyId ?? ''),
      policyRisk: deliveryPolicy?.risk,
      impactRisk: '',
      scope: Array.isArray(prospective.scope) ? prospective.scope : [],
      authorizationDigest: guidanceAuthorizationDigestOf(deliveryPolicy?.authorization),
      overBudget: deliveryOverBudgetFactOf(prospective)
    })
    if (!assessed.ok) fail(deliveryGuidanceProblemOf(assessed, { action: 'next-part', sliceId: slice.id }))
    minimumGuidance = assessed.text
  }
  // A designated executor Lead uses the native team board for its file-scoped Tasker; the root's old
  // fixed-slot board stays as history.
  const boardResult = nativeExecutorActive(context)
    ? { board: null, warning: null }
    : await boardResultOf(() => ensureBoard({
      teams: context.teams,
      agent,
      slice: sliceForBoard(slice, ['impl']),
      taskBookPaths: { impl: implTaskBookPathOf(moduleDir, slice.id) },
      slots: ['impl']
    }))
  const board = boardResult.board
  const implTaskId = isPlainObject(board?.tasks?.impl) ? board.tasks.impl.id : null
  // A Slice on the delivery protocol hands the next part to a controlled dispatch as well: the book and
  // the answer name the destination registration generates for this attempt.
  const v2NextPart = isTeamDelivery(prospective) && formalDeliveryOn(context)
  const prompt = taskerPrompt({
    module,
    slice: prospective,
    moduleDir,
    sliceDir: sliceDirOf(moduleDir, slice.id),
    implTaskId,
    addedDecisions: [],
    userQuote: slice?.design?.userQuote ?? null,
    asOf: module?.contract?.asOf ?? null,
    resultPath: defaultResultPathOf(moduleDir, slice.id),
    part: nextPart,
    // The part task book states the same P4 code-file rules the check will judge the part by.
    codeExtensions: codeExtensionsOf(context.config),
    pluginRoot: context.pluginRoot,
    profiles: effectiveCodeProfiles(context.config),
    files: Array.isArray(prospective.scope) ? prospective.scope : [],
    controlled: v2NextPart,
    minimumGuidance
  })
  const written = await writeTaskBook(implTaskBookPathOf(moduleDir, slice.id), prompt, { controlled: v2NextPart })
  const bookFile = bookIdentity === true ? writtenTaskBookFileOf(written) : null
  const hint = dispatchHint({
    config: context.config, role: 'task', name: childNameOf({ role: 'tasker', id: slice.id, slice }),
    tools: context.tools, agent
  })
  const guide = dispatchGuideOf({
    slice: prospective,
    role: 'tasker',
    stage: 'implementation',
    part: nextPart.id,
    round: null,
    taskBookPath: written.path,
    taskBookSha12: written.sha12,
    name: hint.name,
    example: hint.example,
    artifactLabel: '交付文件'
  })
  return {
    budgetStopped: false,
    nextIndex,
    nextPart,
    implTaskId,
    board,
    warning: boardResult.warning,
    taskBookPath: written.path,
    taskBookBytes: writtenTaskBookBytes(written.prompt ?? prompt, written.sha12, false),
    ...(bookFile === null ? {} : {
      taskBookFileSha256: bookFile.fileSha256,
      taskBookFileBytes: bookFile.fileBytes
    }),
    sha12: written.sha12,
    resultPath: v2NextPart ? null : defaultResultPathOf(moduleDir, slice.id),
    hint,
    message: v2NextPart ? null : dispatchMessage(written.path, written.sha12),
    // The register guidance travels only with the book it belongs to: a book this instance wrote on the
    // old path must not come back with "register first" lines, and a controlled book always does.
    delivery: v2NextPart ? guide.delivery : null,
    guideLines: v2NextPart ? guide.lines : [],
    controlled: v2NextPart,
    prospective
  }
}

/** The action result that hands the next part to the same Tasker. */
function nextPartResult({ sliceId, part, prepared, at, dispatch, docWarning, boardWarning, reminderNote }) {
  if (prepared.manual === true) {
    const manualLines = [
      ...(Array.isArray(dispatch?.notes) ? dispatch.notes : []),
      `${sliceId} 这一段过了，进入下一段：${part.id}（${String(part.text ?? '')}）。`,
      '这一片的实施是手动模式：不派 Tasker、不建任务、不扣派发次数；改完后直接调用 check。'
    ]
    if (typeof reminderNote === 'string' && reminderNote !== '') manualLines.push(reminderNote)
    return {
      ok: true,
      action: 'review-ingest',
      sliceId,
      passed: true,
      status: 'implementing',
      next: 'implement',
      partId: part.id,
      implTaskId: null,
      manual: true,
      implPath: null,
      handoff: null,
      at,
      text: withDocWarning(withBoardNote(manualLines.join('\n'), boardWarning), docWarning)
    }
  }
  const lines = [
    ...(Array.isArray(dispatch?.notes) ? dispatch.notes : []),
    `${sliceId} 这一段审查通过，进入下一段：${part.id}（${String(part.text ?? '')}）。`,
    '任务书：' + prepared.taskBookPath,
    '任务书指纹：' + prepared.sha12
  ]
  if (isPlainObject(prepared.delivery)) {
    lines.push('', ...(Array.isArray(prepared.guideLines) ? prepared.guideLines : []),
      '未登记前还没有交给 Tasker；登记后把返回的 dispatchMessage 派给这一轮的 Tasker。')
  } else {
    lines.push(
      '',
      `下一步：把下面这段消息原样发给同一个 Tasker ${prepared.hint.name}。`,
      '',
      prepared.message,
      '',
      `派发参数：${prepared.hint.example}`
    )
  }
  if (prepared.warning !== null && prepared.warning !== undefined) lines.push(`提醒：${prepared.warning}。`)
  if (typeof reminderNote === 'string' && reminderNote !== '') lines.push(reminderNote)
  return {
    ok: true,
    action: 'review-ingest',
    sliceId,
    passed: true,
    partId: part.id,
    implTaskId: prepared.implTaskId,
    taskBookPath: prepared.taskBookPath,
    sha12: prepared.sha12,
    handoff: { role: 'tasker', artifactPath: prepared.taskBookPath, sha12: prepared.sha12, schemaVersion: 1 },
    ...dispatchFieldsOf(prepared),
    dispatchHint: prepared.hint,
    at,
    text: withDocWarning(withBoardNote(lines.join('\n'), boardWarning), docWarning)
  }
}

/**
 * The blockers this round filed as questions, each with the reason it was not taken as a fix. Without
 * this the Lead only sees a question count and has to open `module.json` to learn what was missing.
 * @param issues - the numbered issues of this round
 * @returns Markdown lines, empty when nothing was downgraded
 */
function questionLinesOf(issues) {
  const questions = (Array.isArray(issues) ? issues : []).filter((issue) => (
    issue?.question === true && typeof issue?.questionReason === 'string' && issue.questionReason !== ''
  ))
  if (questions.length === 0) return []
  return [
    `其中 ${questions.length} 个按疑问处理，不开修复轮：`,
    ...questions.map((issue) => (
      `- ${issue.id}（${String(issue.severity)}）：${issue.questionReason}；原话：${String(issue.issue ?? '')}`
    ))
  ]
}

/**
 * The clue fields the Reviewer did not write usefully, as hint lines. They never send the round back and
 * never change a verdict: the entrance and the reachability are clues for the Lead's own verification,
 * so the most they cost is a line in the answer.
 * @param review - the review result that was just taken back
 * @returns Markdown lines, empty when every clue could be read
 */
function clueNoteLinesOf(review) {
  const notes = clueNotesOf(review)
  if (notes.length === 0) return []
  return [
    `线索字段有 ${notes.length} 处没写好（只是提示，不影响收件，核实清单里会标出来）：`,
    ...notes.map((note) => `- ${note}`)
  ]
}

/**
 * The failure condition of a stored issue as three strings. A missing or malformed value reads as
 * three empty strings, so a checklist always prints the same shape.
 * @param issue - one stored issue
 * @returns `{ when, actual, expected }`
 */
function conditionOf(issue) {
  const value = issue?.failureCondition
  if (!isPlainObject(value)) return { when: '', actual: '', expected: '' }
  return {
    when: typeof value.when === 'string' ? value.when.trim() : '',
    actual: typeof value.actual === 'string' ? value.actual.trim() : '',
    expected: typeof value.expected === 'string' ? value.expected.trim() : ''
  }
}

/** The level of one blocker in the words the checklist uses. */
function levelTextOf(issue) {
  if (issue?.severity === 'red') return '🔴'
  const tag = typeof issue?.mustFix === 'string' && issue.mustFix !== '' ? issue.mustFix : String(issue?.category ?? '')
  return `必须修（${tag}）`
}

/**
 * The line that says where the problem came from. The Reviewer wrote the entrance, or did not, and the
 * Lead has to know which: it is the first place to look when running the problem for real.
 * @param issue - one stored issue
 * @returns the line
 */
function entryLineOf(issue) {
  const entry = typeof issue?.entry === 'string' ? issue.entry.trim() : ''
  const known = ENTRY_KINDS.join('、')
  if (entry === '') return `入口：审查者没写入口（五个入口是 ${known}），先按 triggerPath 自己找入口`
  if (!ENTRY_KINDS.includes(entry)) return `入口：审查者写的是 ${entry}，不在五个入口里（${known}）；这条线索不可靠，自己找入口`
  return `入口：${entry}`
}

/** What each reachability level means, in the words the checklist and the task book use. */
const REACHABILITY_TEXT = {
  certain: '按文档正常调用就会触发',
  conditional: '特定合法的数据 / 状态组合下触发，能指出是哪一组',
  contrived: '需要先违反已写明的前提、或极端组合才触发',
  unreachable: '插件自己走不到这个分支'
}

/**
 * The line that says how far the plugin actually gets with the problem. It is only a clue: it tells the
 * Lead which problem is worth running first and which one is worth refuting, and no level closes or
 * downgrades anything by itself.
 * @param issue - one stored issue
 * @returns the line
 */
function reachabilityLineOf(issue) {
  const reachability = typeof issue?.reachability === 'string' ? issue.reachability.trim() : ''
  if (reachability === '') return '可达性：审查者没写可达性，按 triggerPath 自己判断走到这一步有多难'
  if (!REACHABILITY_KINDS.includes(reachability)) {
    return `可达性：审查者写的是 ${reachability}，不在四档里（${REACHABILITY_KINDS.join('、')}）；这条线索不可靠，自己判断`
  }
  return `可达性：${reachability}（${REACHABILITY_TEXT[reachability]}）`
}

/**
 * The line that says whether the problem continues an earlier one. A problem that points at an issue
 * already closed is the shape a review loop takes, so it is marked out and the Lead is told to try the
 * refutation first instead of spending a fix round on the same hole again.
 * @param issue - one stored issue
 * @param allIssues - every stored issue of the Slice, the `continues` id looked up among them
 * @returns the line, marked out when it points at a problem somebody already closed
 */
function continuesLineOf(issue, allIssues) {
  const id = typeof issue?.continues === 'string' ? issue.continues.trim() : ''
  if (id === '') return '接续：不是前面某条问题的延续'
  const earlier = (Array.isArray(allIssues) ? allIssues : []).find((item) => item?.id === id)
  if (earlier === undefined) return `接续：说接的是 ${id}，但这条 Slice 里没有这个编号`
  if (earlier?.status !== 'closed') return `接续：接的是 ${id}（还没关闭）`
  return `⚠️ 接续：这条接的是已关闭的 ${id}，多半是老洞换个说法——先实测它；有反证（代码路径或数据证明它根本不会发生）才判 refuted，只是没复现就记 unverified`
}

/**
 * The checklist the Lead works through after a review round that still has blockers: one paragraph per
 * blocker with the number, the level, the Reviewer's own words, the failure condition in three parts,
 * the entrance it came through, how far the plugin actually gets with it, whether it continues a closed
 * problem, and what to actually do. Nothing here asks the user to grade anything - the Lead runs the
 * problem and judges it, and the entrance and reachability are only clues.
 * @param options - `{ sliceId, round, issues, allIssues }`; `allIssues` is the merged issue list, so a
 *   `continues` id can be looked up
 * @returns Markdown lines
 */
export function verifyChecklistOf({ sliceId, round, issues, allIssues }) {
  const list = Array.isArray(issues) ? issues : []
  const library = Array.isArray(allIssues) ? allIssues : list
  const lines = [
    `${sliceId} 第 ${round} 轮审查还有 ${list.length} 个阻塞项要先核实：这一轮没扣派发次数、没写修复任务书、没开派发。`,
    '核实是你自己实测，不是让用户拍板：按下面每条写的触发条件真跑一遍——跑命令、构造输入、读代码——再调用 review-verify 交结论。',
    '每条的入口和可达性只是审查者给的线索，不做任何自动判定：先验哪条、要不要 refuted，都由你实测后自己定。',
    ''
  ]
  list.forEach((issue, index) => {
    const condition = conditionOf(issue)
    const whyNotClosed = typeof issue?.whyNotClosed === 'string' ? issue.whyNotClosed.trim() : ''
    lines.push(
      `${index + 1}. ${String(issue?.id ?? '')}（${levelTextOf(issue)}）：${String(issue?.issue ?? '')}`,
      `   影响：${String(issue?.impact ?? '')}`,
      `   失效条件：当${condition.when}时，实际${condition.actual}，期望${condition.expected}`,
      `   触发路径：${String(issue?.triggerPath ?? '') || '审查者没写触发路径'}`,
      `   ${entryLineOf(issue)}`,
      `   ${reachabilityLineOf(issue)}`,
      `   ${continuesLineOf(issue, library)}`,
      // Why the earlier fix did not close the hole is what tells the Lead whether this round has a new
      // trigger or is the same one again; the field travels with the issue, so it is printed here too.
      ...(whyNotClosed === '' ? [] : [`   上次没堵住的原因：${whyNotClosed}`]),
      '   怎么核实：照上面的失效条件真跑一遍；复现出来写 confirmed 并记下命令与输出；'
        + '能复现但后果不严重写 downgrade；只有拿到反证（代码路径、数据或运行结果证明它不可能发生）才写 refuted，并写清反证是什么；'
        + '没复现、条件不足、缺环境或测不了都写 unverified，并写清试了什么、缺什么。四种都要带 evidence。'
    )
  })
  lines.push(
    '',
    `交结论的办法：调用 review-verify，参数 verdicts 是 [{ id, result, evidence }]，result 四选一（confirmed 复现了确实要修、refuted 有反证证明问题不成立、downgrade 能复现但后果不严重降级成 🟡、unverified 没复现/条件不足/测不了），`
      + `evidence 必填，写你实际跑的命令、输出、反证或确切的代码位置。要正好覆盖这 ${list.length} 条：${list.map((issue) => String(issue?.id ?? '')).join('、')}。`,
    '结论一条不少地交上来之后才处理：只要还剩一条站得住的阻塞项（confirmed，或者降级后仍要修的），就开一轮修复并扣一次派发；'
      + '一条都不剩这一轮就算过，直接进 reviewed。没复现不等于已证伪：不确定的写 unverified——不是通过也不是驳回，问题保留、记进模块待办，报告里会明示未核实。'
  )
  return lines
}

/** Park a recovered part after its checks are complete; continuing still needs an explicit entrance. */
function parkRecoveredPart(target, at) {
  const recovery = isPlainObject(target?.reviewRecovery) ? target.reviewRecovery : null
  if (recovery === null) return String(target?.status ?? '')
  const checks = Array.isArray(target?.checks) ? target.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const status = lastCheck?.passed === true ? 'checked' : 'review-ready'
  target.pendingNextPart = {
    stage: 'verify', part: usageKey(target), at,
    userQuote: String(recovery.userQuote ?? ''), recovered: true, reviewed: true,
    ...recoveryReadyBindingOf(target)
  }
  target.reviewRecovery = { ...recovery, readyToContinue: true, ...recoveryReadyBindingOf(target) }
  target.status = status
  target.blockedReason = null
  delete target.verify
  return status
}

/**
 * Finish a review round that has no blocker left: hand the next part of a split Slice to the same
 * Tasker, or mark the Slice as reviewed. `review-ingest` and `review-verify` both close a passed round
 * through this, so a refuted round reaches the next part exactly like a clean one.
 * @param options - `{ action, moduleDir, current, slice, sliceId, context, agent, at, mutate }`; `mutate`
 *   records whatever else the same write has to change, and `action` is the action name in the text
 * @returns `{ outcome, updated, prepared, finished }`; `outcome` is `next-part`, `reviewed` or `budget`
 */
/**
 * Point the new-protocol executor record at the part that is now being implemented. Every part switch
 * (a passed review, a skipped stage, a user stop lifted into the next part) goes through this, so the
 * executor name, the part and the frozen-case ownership cannot drift apart between the switch paths.
 * @param target - the Slice draft inside an `updateModule` mutation
 * @param slice - the Slice read before the write (for the protocol and the part list)
 * @param options - `{ sliceId, partIndex, manual }`
 */
/**
 * Whether the part switch about to happen is the continuation of a skipped verification. Only then does
 * the previous part's `verify` record stay alive: it is the only evidence `review-recover` has to prove
 * that this very verification was skipped, and dropping it makes the real flow unrecoverable. Every
 * normal close (review passed, fix verified) and a skipped fix must drop it as before.
 * The check is read-only and binding-based: the pending marker has to name the part the Slice is leaving,
 * the stored verify has to belong to that same part, and the marker must have been written after the
 * verification record it proves.
 * @param slice - the Slice record read before the switch (contains `pendingNextPart` and `verify`)
 * @returns true when the skipped verification record may survive the switch
 */
function preservesSkippedVerifyOf(slice) {
  const pending = isPlainObject(slice?.pendingNextPart) ? slice.pendingNextPart : null
  if (pending === null || pending.stage !== 'verify' || pending.recovered === true) return false
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  if (verify === null || !Number.isInteger(verify.round)) return false
  if (typeof pending.part !== 'string' || pending.part === '') return false
  if (pending.part !== String(usageKey(slice))) return false
  if (String(verify.part ?? '') !== pending.part) return false
  if (typeof pending.at === 'string' && typeof verify.at === 'string' && verify.at > pending.at) return false
  return true
}

function pointActiveExecutorAt(target, slice, { sliceId, partIndex, manual = false } = {}) {
  if (!isConvergent(slice)) return
  delete target.frozenCases
  // A skipped verification keeps its record for the recovery proof; a normal close still drops it.
  if (!preservesSkippedVerifyOf(slice)) delete target.verify
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const nextPart = parts[partIndex]
  if (manual || !isPlainObject(nextPart)) {
    delete target.activeExecutor
    return
  }
  target.activeExecutor = {
    name: childNameOf({ role: 'tasker', id: sliceId, slice }), part: nextPart.id, round: null
  }
}

/**
 * Register that a Reviewer read the candidate that is frozen now.
 *
 * Only a delivery Slice gets the record, and only when the round, the check and the reviewer identity can
 * all be proved: a review of an older check, a round with no receipt, a machine round or a review by the
 * implementer registers nothing. The delivery then still has a gap it has to answer for.
 * @param target - the Slice draft inside the write
 */
function recordIndependentReviewEvidence(target) {
  if (!isTeamDelivery(target)) return
  const problem = deliveryProblemOf(target)
  if (problem !== null) return
  const candidate = deliveryCandidateOf(target)
  const checks = Array.isArray(target.checks) ? target.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  const reviews = (Array.isArray(target.reviews) ? target.reviews : []).filter(isLiveReview)
  const review = reviews.length > 0 ? reviews[reviews.length - 1] : null
  const entry = independentReviewEvidenceOf({ slice: target, review, candidate, check })
  if (entry === null) return
  const existing = Array.isArray(target.deliveryV2.evidence) ? target.deliveryV2.evidence : []
  const sameCandidate = existing.filter((item) => isPlainObject(item)
    && item.kind === entry.kind && item.candidateId === entry.candidateId)
  if (sameCandidate.length > 0) {
    // The first record of a candidate is kept as it is. A qualified strong supplement of the same
    // candidate and version has to be able to register beside an earlier ordinary record, so a
    // missing piece can be answered without a second dispatch of the whole review; an ordinary
    // repeat never duplicates or replaces anything, and a second strong record is refused too.
    const alreadyStrong = sameCandidate.some((item) => gradingTextOf(item.qualification) === 'strong')
    if (gradingTextOf(entry.qualification) !== 'strong' || alreadyStrong) return
  }
  target.deliveryV2 = { ...target.deliveryV2, evidence: [...existing, entry] }
}

/**
 * Raise the delivery risk when this round's qualified whole-slice strong review confirmed a real new
 * risk of the candidate frozen now.
 *
 * The raise rests on two things and nothing else: the trusted conclusion of **this very round** (its
 * own trusted strong facts and the strong evidence entry that names the same round, check and named
 * run), and a server-verified fact of an actual risk increase - a hard group of this round's own
 * grading whose hard finding member carries verified current originals and the structured
 * `major-risk` basis the server computed from the finding's own entry, reachability, expected-versus-
 * actual difference, consequence and current original. An ordinary name-level review, an earlier
 * round's strong entry of the same candidate, a check that merely failed, a rule failure, an ordinary
 * or missing or disputed item and a Reviewer's self-report never raise.
 * @param target - the Slice draft inside the write
 * @param options - `{ at, action }` for the ledger and the history entries
 * @returns the applied raise, or null when nothing was raised
 */
function applyQualifiedReviewRiskRaise(target, { at = '', action = '' } = {}) {
  if (!isTeamDelivery(target)) return null
  if (deliveryProblemOf(target) !== null) return null
  const candidate = deliveryCandidateOf(target)
  const policy = deliveryPolicyOf(target)
  if (candidate === null || policy === null) return null
  const checks = Array.isArray(target.checks) ? target.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  const reviews = (Array.isArray(target.reviews) ? target.reviews : []).filter(isLiveReview)
  const review = reviews.length > 0 ? reviews[reviews.length - 1] : null
  if (review === null || !isPlainObject(check)) return null
  // The trusted conclusion of this very round: the facts the trusted seam answered for this hand-over.
  const facts = strongReviewFactsOf(review)
  if (facts === null) return null
  const attemptId = gradingTextOf(facts.run?.attempt?.attemptId)
  const runId = gradingTextOf(facts.run?.execution?.runId)
  const identityRef = gradingTextOf(facts.identityRef)
  if (attemptId === '' || runId === '' || identityRef === '') return null
  const candidateId = gradingTextOf(candidate.candidateId)
  const existing = Array.isArray(target.deliveryV2?.evidence) ? target.deliveryV2.evidence : []
  // This round and the same named run only: an earlier round's strong entry of the same candidate, or
  // an entry of another run, may never stand in for the conclusion of this round. The latest entry that
  // really belongs to this round is the one; the first entry of the candidate is never read as this
  // round's conclusion.
  const belongsToThisRound = (item) => isPlainObject(item)
    && gradingTextOf(item.kind) === 'independent-review'
    && gradingTextOf(item.candidateId) === candidateId
    && strongIndependentReviewOf(item, candidateId)
    && gradingTextOf(item.attemptId) === attemptId
    && gradingTextOf(item.runId) === runId
    && gradingTextOf(item.identityRef) === identityRef
    && (!Number.isInteger(review.round) || item.round === review.round)
    && gradingTextOf(item.part) === gradingTextOf(review.part)
    && (!Number.isInteger(check.n) || item.check === check.n)
  const entriesOfThisRound = existing.filter(belongsToThisRound)
  let entry = entriesOfThisRound.length > 0 ? entriesOfThisRound[entriesOfThisRound.length - 1] : undefined
  if (entry === undefined) {
    // A round that is still open has no recorded entry yet; its prospective entry is judged the same
    // way and recorded with the raise, so the raise always rests on a record.
    const prospective = independentReviewEvidenceOf({ slice: target, review, candidate, check })
    if (prospective === null || !belongsToThisRound(prospective)) return null
    entry = prospective
  }
  // The verifiable fact: this round's own grading, bound to this candidate and this check, carries a
  // hard group whose hard **finding** member was verified against the frozen original as a complete
  // major risk. A check/rule/evidence/conflict fact member (`index: null`) and a member whose verdict
  // came from a failed command or rule are verification failures, never a confirmed new risk.
  const grading = isPlainObject(review.grading) ? review.grading : null
  if (grading === null) return null
  if (gradingTextOf(grading.candidateId) !== candidateId) return null
  if (Number.isInteger(grading.check) && grading.check !== check.n) return null
  if (gradingTextOf(grading.commit) !== '' && gradingTextOf(grading.commit) !== gradingTextOf(check.commit)) return null
  const groups = (Array.isArray(grading.groups) ? grading.groups : []).filter((group) => (
    isPlainObject(group)
    && gradingTextOf(group.classification) === 'hard'
    && (Array.isArray(group.members) ? group.members : []).some((member) => isPlainObject(member)
      && Number.isInteger(member.index)
      && gradingTextOf(member.classification) === 'hard'
      && gradingTextOf(member.basis) === MAJOR_RISK_BASIS
      && Array.isArray(member.evidenceRefs) && member.evidenceRefs.length > 0)
  ))
  if (groups.length === 0) return null
  const groupIds = groups
    .map((group) => gradingTextOf(group.groupId) || gradingTextOf(group.rootId))
    .filter((id) => id !== '')
  const issueIds = [...new Set(groups
    .flatMap((group) => (Array.isArray(group.issueIds) ? group.issueIds : []).map(gradingTextOf))
    .filter((id) => id !== ''))]
  const source = {
    kind: 'qualified-review',
    candidateId,
    snapshotId: gradingTextOf(candidate.snapshotId),
    check: Number.isInteger(check.n) ? check.n : null,
    round: Number.isInteger(review.round) ? review.round : null,
    part: gradingTextOf(review.part),
    reviewSha12: gradingTextOf(entry.reviewSha12),
    identityRef,
    attemptId,
    runId
  }
  // One raise per round and per named run: the same conclusion may never be appended to the ledger
  // twice, whichever write reaches it first.
  const ledger = Array.isArray(target.deliveryV2?.riskRaises) ? target.deliveryV2.riskRaises : []
  const alreadyRaised = ledger.some((item) => isPlainObject(item) && isPlainObject(item.source)
    && gradingTextOf(item.source.kind) === 'qualified-review'
    && gradingTextOf(item.source.candidateId) === source.candidateId
    && item.source.round === source.round
    && item.source.check === source.check
    && gradingTextOf(item.source.attemptId) === source.attemptId
    && gradingTextOf(item.source.runId) === source.runId)
  if (alreadyRaised) return null
  const reason = `合规整片强审（身份 ${identityRef}、尝试 ${attemptId}、运行 ${runId}）`
    + `确认候选 ${candidateId}`
    + `（快照 ${gradingTextOf(candidate.snapshotId)}、第 ${check.n} 次检查）有已核实的重大风险硬项`
    + `${groupIds.length > 0 ? ` ${groupIds.join('、')}` : ''}`
    + `${issueIds.length > 0 ? `（问题 ${issueIds.join('、')}）` : ''}：风险上调到 high，同一快照按新政策重冻`
  const raised = raiseDeliveryRiskOf({
    slice: { ...target, deliveryV2: { ...target.deliveryV2, evidence: [...existing, entry] } },
    risk: 'high',
    reason,
    source,
    at,
    action
  })
  if (!raised.ok) return null
  target.deliveryV2 = raised.delivery
  return raised
}

/** Trimmed text of one server-side grading field. */
function gradingTextOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Whether a `verifying` Slice may take the narrow contract re-check.
 *
 * A contract decision that landed while the round is verifying leaves the old candidate, check, review and
 * pending ordinary choices frozen under the previous decisions. The only legal way out that keeps the
 * evidence real is a fresh `check` under the new decisions on the already-received Tasker original, with a
 * trusted policy-update authorization boundary installed and the policy update approved by it; a host
 * without that boundary, or one that refuses the update, keeps the old evidence and stops as before. This
 * stays narrow: the Slice has to be on the formal built-in channel, the effective decisions of this Slice
 * must really differ from the frozen policy, the current round must be a sound stored grading round whose
 * only open items are legal selectable ordinary choices (no hard/missing/dispute/contract blocker, no fix
 * promise, no in-flight arbitration, no pending check or recovery), and the review original must belong to
 * this part and round. Anything else cannot use `check` to clear verification, budget or unresolved risk.
 * @param options - `{ module, slice, context }`
 * @returns true only when the narrow contract re-check may be entered
 */
export function verifyingRecheckEligibleOf({ module, slice, context } = {}) {
  if (!isPlainObject(module) || !isPlainObject(slice)) return false
  if (!isTeamDelivery(slice) || !isConvergent(slice)) return false
  if (slice.status !== 'verifying') return false
  if (!isFormalBuiltinSlice(slice) || !formalDeliveryOn(context)) return false
  if (typeof context?.deliveryPolicyAuthorization !== 'function') return false
  if (policyEffectiveDecisionProblemOf({ module, slice }) === '') return false
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  if (verify === null || !Array.isArray(verify.groups) || verify.groups.length === 0) return false
  const partId = usageKey(slice)
  const round = Number.isInteger(verify.round) ? verify.round : null
  if (partId === '' || round === null) return false
  if (gradingTextOf(verify.part) !== '' && gradingTextOf(verify.part) !== partId) return false
  if (verifyGradingProblemOf({ module, slice, verify, partId, round }) !== '') return false
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  if (candidate === null || policy === null) return false
  if (gradingTextOf(candidate.policyId) !== gradingTextOf(policy.policyId)) return false
  const lastCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
  if (!isPlainObject(lastCheck) || !Number.isInteger(lastCheck.n) || lastCheck.passed !== true) return false
  if (gradingTextOf(candidate.snapshotId) !== gradingTextOf(lastCheck.commit)) return false
  if (isPlainObject(slice.reviewRecovery) || isPlainObject(slice.pendingCheck)
    || isPlainObject(slice.pendingNextPart) || isPlainObject(arbitrationOf(slice))) return false
  const review = (Array.isArray(slice.reviews) ? slice.reviews : []).find((record) => isPlainObject(record)
    && gradingTextOf(record.part) === partId && record.round === round
    && record.ingestedAt !== null && record.ingestedAt !== undefined
    && record.invalidated !== true && record.skipped !== true)
  if (review === undefined) return false
  const issues = Array.isArray(slice.issues) ? slice.issues : []
  const assessment = v2VerifyAssessmentOf({ slice, verify, partId, issues })
  if (assessment.contractIssues.length > 0) return false
  if (assessment.hardGroups.length > 0 || assessment.missingGroups.length > 0
    || assessment.disputeGroups.length > 0 || assessment.hardWithoutIssues.length > 0
    || assessment.fixPromiseGroups.length > 0) return false
  if (assessment.pendingOrdinary.length === 0) return false
  if (assessment.pendingOrdinary.length !== assessment.activeGroups.length) return false
  if (assessment.pendingOrdinary.some((group) => group.selectable !== true
    || !Array.isArray(group.allowedOutcomes) || group.allowedOutcomes.length === 0)) return false
  const openBlocking = issues.filter((issue) => isPlainObject(issue) && issue.status !== 'closed'
    && (gradingTextOf(issue.part) === '' || gradingTextOf(issue.part) === partId)
    && ['hard', 'missing', 'dispute'].includes(gradingTextOf(issue.classification)))
  return openBlocking.length === 0
}

/** The stable reference of the current round's received review original. */
function gradingReviewRefOf(partId, round) {
  return `review:${String(partId ?? '')}-R${String(round ?? '')}`
}

/**
 * Whether one check is a user-skipped read-only material collection with a real baseline snapshot.
 *
 * Such a round proves no pass and froze no candidate, but it is a legal read-only human review of the
 * real material: its review may be rendered, registered, received and ingested so the round's opinions
 * are recorded. A normal passed/failed check and an unbased collection (no baseline snapshot) are not
 * this path and keep their existing candidate/check binding.
 * @param check - the last check entry
 * @returns true for a skipped check that recorded a real snapshot commit
 */
function materialReviewOf(check) {
  return isPlainObject(check) && check.skipped === true && check.stopped !== true
    && typeof check.commit === 'string' && check.commit.trim() !== ''
}

/**
 * Why the current check and the received review of a V2 Slice cannot be graded together, or ''.
 *
 * The candidate has to be frozen for this policy and this exact check, the review record has to be the
 * open record of the active part and round, and its check and commit have to name the last published
 * check. A damaged delivery record, a review of an older check or a candidate of another policy stops
 * the receipt instead of being read as the current round.
 * @param options - `{ module, slice, reviewRecord, check, partId, round }`
 * @returns a Chinese sentence, or ''
 */
function reviewGradingProblemOf({ module = null, slice, reviewRecord, check, partId, round, allowMaterial = false }) {
  if (!isTeamDelivery(slice)) return ''
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  // Only the built-in review channel takes the read-only material-review path; the frozen external
  // channel keeps its original candidate/check binding and refusal behavior.
  const material = allowMaterial === true && materialReviewOf(check)
  if (candidate === null && !material) {
    return '这一片还没有冻结候选，不能把这一轮审查的分级绑定到确定的候选和检查上；先完成 check 再收审查'
  }
  if (policy === null) return '这一片的交付政策读不出来，不能确定这一轮审查的分级依据'
  const decisionDrift = policyEffectiveDecisionProblemOf({ module, slice })
  if (decisionDrift !== '') return decisionDrift
  if (candidate !== null && gradingTextOf(candidate.policyId) !== gradingTextOf(policy.policyId)) {
    return '当前候选不是按现在政策冻结的：先重新核对政策或重新 check 生成这一版政策的候选'
  }
  if (!isPlainObject(check) || !Number.isInteger(check.n)) {
    return '还没有最后一次检查记录，不能确定这一轮审查的依据'
  }
  if (Number.isInteger(reviewRecord?.check) && reviewRecord.check !== check.n) {
    return `这一轮审查依据的是第 ${reviewRecord.check} 次检查，不是最后一次检查（第 ${check.n} 次）；`
      + '先重新 check 再重新 review-render 和 review-ingest'
  }
  if (gradingTextOf(reviewRecord?.commit) !== ''
    && gradingTextOf(reviewRecord?.commit) !== gradingTextOf(check.commit)) {
    return '这一轮审查记录的提交和最后一次检查对不上：这份结论判的不是当前候选，先重新 review-render'
  }
  if (candidate !== null && gradingTextOf(candidate.snapshotId) !== gradingTextOf(check.commit) && !material) {
    return '当前候选不是最后一次检查冻结的那一份：检查之后现场或候选又变了，先重新 check 生成新候选'
  }
  if (gradingTextOf(partId) !== usageKey(slice)) {
    return `这一轮审查的段（${String(partId ?? '')}）不是当前活动段（${usageKey(slice)}）：旧段的结论不能写进当前轮`
  }
  if (Number.isInteger(round) && Number.isInteger(reviewRecord?.round) && reviewRecord.round !== round) {
    return `这一轮审查的轮次（${reviewRecord.round}）和当前轮（${round}）对不上`
  }
  return ''
}

/**
 * Why a V2 Slice may not open a review round on its last check, or ''.
 *
 * The round has to judge the frozen candidate of the current policy and the exact snapshot the last
 * check measured. A skipped or unbased check freezes no candidate here, so it cannot open a review
 * round that the receipt would later refuse - except a user-skipped check with a real baseline
 * snapshot, whose real material is reviewable as a read-only human review that records opinions but
 * proves no pass. A normal check keeps the strict candidate/check binding. `allowDecisionDrift` lets
 * the caller surface an acceptance-drift contract stop instead of the decision-drift refusal.
 * @param options - `{ module, slice, check, allowMaterial, allowDecisionDrift }`
 * @returns a Chinese sentence, or ''
 */
function reviewRenderDeliveryProblemOf({ module = null, slice, check, allowMaterial = false, allowDecisionDrift = false }) {
  if (!isTeamDelivery(slice)) return ''
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  // Only the built-in review channel takes the read-only material-review path; the frozen external
  // channel keeps its original candidate/check binding and refusal behavior.
  const material = allowMaterial === true && materialReviewOf(check)
  if (candidate === null && !material) {
    return '这一片还没有冻结候选，不能把审查绑定到确定的候选和检查上；先完成 check 再 review-render'
  }
  if (policy === null) return '这一片的交付政策读不出来，不能确定这一轮审查的分级依据'
  if (allowDecisionDrift !== true) {
    const decisionDrift = policyEffectiveDecisionProblemOf({ module, slice })
    if (decisionDrift !== '') return decisionDrift
  }
  if (candidate !== null && gradingTextOf(candidate.policyId) !== gradingTextOf(policy.policyId)) {
    return '当前候选不是按现在政策冻结的：先重新核对政策或重新 check'
  }
  if (!isPlainObject(check) || !Number.isInteger(check.n)) return '还没有最后一次检查记录，先 check'
  if (candidate !== null && gradingTextOf(candidate.snapshotId) !== gradingTextOf(check.commit) && !material) {
    return '当前候选不是最后一次检查冻结的那一份：检查之后现场或候选又变了，先重新 check'
  }
  return ''
}

/**
 * Prior same-part records of this plan from the Slice's stored issues, as the trusted grouping needs.
 *
 * The generation comes from the live module document, never from the issue text: a Slice that was
 * replanned had its old issues archived with the old plan, so every issue still stored on this Slice
 * belongs to the current generation. Status, outcome and the server-recorded classification/root are
 * carried along so an earlier accepted root can keep its outcome while a new trusted finding reopens it.
 * @param options - `{ module, slice, partId, round }`
 * @returns prior records ordered as stored
 */
function gradingPriorOf({ module, slice, partId, round }) {
  const generation = planGenerationOf(module)
  const priorDecisions = Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []
  const prior = []
  for (const issue of Array.isArray(slice?.issues) ? slice.issues : []) {
    if (!isPlainObject(issue) || gradingTextOf(issue.part) !== partId) continue
    if (!Number.isInteger(issue.round) || issue.round >= round) continue
    const id = gradingTextOf(issue.id)
    if (id === '') continue
    // The ordinary-choice reason the Lead gave (or the user's ruling) is the reason the history has to
    // keep when a later re-report is judged against this root; the old `reason` field alone is empty for
    // choices written by the batch entrance.
    const choice = priorDecisions.find((decision) => isPlainObject(decision)
      && gradingTextOf(decision.kind) === 'ordinary-choice'
      && gradingTextOf(decision.part) === partId
      && decision.round === issue.round
      && gradingTextOf(decision.groupId) === gradingTextOf(issue.choiceGroupId))
    const reason = gradingTextOf(issue.choiceReason) || gradingTextOf(issue.userDecision?.basis)
      || gradingTextOf(issue.reason)
    prior.push({
      id,
      part: partId,
      round: issue.round,
      generation,
      ...(gradingTextOf(issue.rootId) === '' ? {} : { rootId: gradingTextOf(issue.rootId) }),
      ...(gradingTextOf(issue.continues) === '' ? {} : { continues: gradingTextOf(issue.continues) }),
      status: gradingTextOf(issue.status),
      ...(gradingTextOf(issue.classification) === '' ? {} : { classification: gradingTextOf(issue.classification) }),
      ...(gradingTextOf(issue.outcome) === '' ? {} : { outcome: gradingTextOf(issue.outcome) }),
      ...(choice !== undefined && gradingTextOf(choice.decisionId) !== ''
        ? { decisionId: gradingTextOf(choice.decisionId) }
        : (gradingTextOf(issue.decisionId) === '' ? {} : { decisionId: gradingTextOf(issue.decisionId) })),
      ...(reason === '' ? {} : { reason })
    })
  }
  return prior
}

/** Proven-risk order for carried prior facts; it matches the grading classes' risk order. */
function gradingRiskOf(classification) {
  const order = { hard: 4, missing: 3, dispute: 2, ordinary: 1, lead: 0 }
  return Object.hasOwn(order, classification) ? order[classification] : -1
}

/** Whether one stored member is only our own carried-prior wrapper, never an original server fact. */
function isPriorWrapperMemberOf(member) {
  return gradingTextOf(member?.findingId).startsWith('fact:prior-unresolved:')
}

/**
 * Whether one old open hard finding is closed by this round's real same-command re-verification.
 *
 * Only a finding-root hard item of an earlier round whose location was verified against that round's
 * current original can close through this path, and only with the stored acceptance cases and two real
 * checks: the check the old item was filed against recorded the failing observation, and this round's
 * passed check recorded the same input on the same command and settings matching the frozen expectation.
 * The existing observation helpers freeze and assess the cases; a bare declaration, another root's facts,
 * a missing/foreign observation or a value that still reproduces never closes the item.
 * @param options - `{ slice, oldReview, group, issue, check, partId }`
 * @returns true only when the frozen cases of this very issue passed on the current check
 */
function empiricallyClosedOldIssueOf({ slice, oldReview, group, issue, check, partId }) {
  if (!isPlainObject(issue) || !isPlainObject(oldReview) || !isPlainObject(group) || !isPlainObject(check)) return false
  if (!Number.isInteger(check.n) || check.passed !== true || check.skipped === true || check.stopped === true
    || check.unbased === true) return false
  if (gradingTextOf(check.part) !== partId) return false
  // The old failure point had to be verified against the current original of its own round: only a
  // finding-root item carries such a member; a carried prior wrapper or a fact-only group has none.
  const verifiedFindingMember = (Array.isArray(group.members) ? group.members : []).some((member) => (
    isPlainObject(member) && !isPriorWrapperMemberOf(member)
    && !gradingTextOf(member.findingId).startsWith('fact:')
    && Array.isArray(member.evidenceRefs) && member.evidenceRefs.length > 0
  ))
  if (!verifiedFindingMember) return false
  const cases = Array.isArray(issue.repair?.cases) ? issue.repair.cases : []
  if (cases.length === 0) return false
  const oldCheckN = oldReview.check
  if (!Number.isInteger(oldCheckN)) return false
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const sourceCheck = checks.find((entry) => isPlainObject(entry) && entry.n === oldCheckN) ?? null
  if (sourceCheck === null || sourceCheck.passed !== true || sourceCheck.skipped === true
    || sourceCheck.stopped === true || sourceCheck.unbased === true) return false
  if (gradingTextOf(sourceCheck.part) !== partId) return false
  const oldCommit = gradingTextOf(oldReview.commit)
  if (oldCommit !== '' && gradingTextOf(sourceCheck.commit) !== oldCommit) return false
  const issueId = gradingTextOf(issue.id)
  if (issueId === '') return false
  const verifications = Array.isArray(slice.verifications) ? slice.verifications : []
  // The old check's real plugin runs are marked stale once the later check ran; they still observed
  // that check's snapshot and patch when their check number, snapshot and patch digest all bind to it,
  // so the freeze gets a copy without the superseded flag. Every other record stays untouched.
  const sourceVerifications = verifications.map((record) => (
    isPlainObject(record) && record.check === sourceCheck.n
      && gradingTextOf(record.snapshot) === gradingTextOf(sourceCheck.commit)
      && gradingTextOf(record.patchSha256) === gradingTextOf(sourceCheck.patchSha256)
      ? { ...record, stale: false }
      : record
  ))
  let frozen
  try {
    frozen = freezeCases({ issues: [issue], check: sourceCheck, verifications: sourceVerifications })
  } catch {
    return false
  }
  if (!isPlainObject(frozen) || !Array.isArray(frozen.cases) || frozen.cases.length === 0) return false
  let assessment
  try {
    assessment = assessCases({ frozen, check, verifications, eligible: [issueId] })
  } catch {
    return false
  }
  return assessment.passed.includes(issueId)
    && !assessment.failed.includes(issueId) && !assessment.pending.includes(issueId)
}

/**
 * Verify one line of a checked snapshot at its verified commit, or report that it cannot be proven.
 *
 * The snapshot is read through the shared anchored snapshot reader from the exact commit the check
 * recorded; an unreadable snapshot or a missing commit proves nothing. A line past the end of the file
 * is reported as `text: null` (the old line was removed), never as an unchanged line.
 * @param options - `{ moduleDir, slice, commit, file, line }`
 * @returns `{ text }` (text may be null when the line no longer exists), or null when unprovable
 */
async function snapshotLineOfCheck({ moduleDir, slice, commit, file, line }) {
  if (typeof moduleDir !== 'string' || moduleDir === '' || typeof commit !== 'string' || commit === '') return null
  if (typeof file !== 'string' || file === '' || !Number.isInteger(line) || line < 1) return null
  const body = await snapshotContentOfCheck({ moduleDir, slice, commit, file })
  if (body === null) return null
  const lines = body.split('\n')
  return { text: line <= lines.length ? lines[line - 1] : null }
}

/**
 * Read one file of a checked snapshot at its verified commit, or report that it cannot be read.
 * @param options - `{ moduleDir, slice, commit, file }`
 * @returns the file text without one trailing newline, or null when the snapshot cannot prove content
 */
async function snapshotContentOfCheck({ moduleDir, slice, commit, file }) {
  if (typeof moduleDir !== 'string' || moduleDir === '' || typeof commit !== 'string' || commit === '') return null
  if (typeof file !== 'string' || file === '') return null
  let content
  try {
    content = await readSnapshotFile(snapshotDir(moduleDir, slice?.workspace), commit, file)
  } catch {
    return null
  }
  if (typeof content !== 'string') return null
  return content.endsWith('\n') ? content.slice(0, -1) : content
}

/**
 * Normalized text of one recorded evidence/failure fact for fact-containment checks.
 *
 * The comparison only removes whitespace and punctuation so the same declared fact is recognized when the
 * Reviewer cites it in a sentence; it never inspects meaning, colours, severity or any keyword list.
 * @param value - one recorded prose fact (issue text, failure condition field, evidence sentence)
 * @returns the normalized text, or '' when nothing is left
 */
function evidenceFactKeyOf(value) {
  return gradingTextOf(value)
    .toLowerCase()
    .replace(/[\s，。；：、,.;:!?！？"'“”‘’（）()「」『』《》【】\-—…]+/g, '')
}

/** Code on one line without comments or layout: a whitespace or comment-only edit is not a real change. */
function lineCodeSkeletonOf(value) {
  return String(value ?? '')
    .replace(/\/\*.*?\*\//g, '')
    .replace(/\/\/.*$/, '')
    .replace(/\s+/g, '')
}

/** Whether an evidence sentence names exactly `file:line`, never a longer line number like `:40` for `:4`. */
function evidenceCitesExactLocationOf(value, file, line) {
  const text = typeof value === 'string' ? value : ''
  const path = String(file ?? '').replace(/\\/g, '/')
  if (text === '' || path === '' || !Number.isInteger(line) || line < 1) return false
  const escapedPath = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`${escapedPath}:${line}(?!\\d)`).test(text)) return true
  if (!path.includes('/')) return false
  const escapedWindows = path.split('/').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\\\')
  return new RegExp(`${escapedWindows}:${line}(?!\\d)`).test(text)
}

/** Whether a scalar value appears in prose as a real token, not as a digit inside a longer number. */
function proseMentionsScalarOf(value, scalar) {
  const text = typeof value === 'string' ? value : ''
  if (text === '') return false
  if (typeof scalar === 'number') {
    if (!Number.isFinite(scalar)) return false
    const escaped = String(scalar).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`).test(text)
  }
  if (typeof scalar === 'string') {
    if (scalar === '') return false
    return text.includes(JSON.stringify(scalar)) || text.includes(scalar)
  }
  if (typeof scalar === 'boolean') {
    return new RegExp(`(?<![A-Za-z0-9_])${scalar ? 'true' : 'false'}(?![A-Za-z0-9_])`).test(text)
  }
  if (scalar === null) return /(?<![A-Za-z0-9_])null(?![A-Za-z0-9_])/.test(text)
  return false
}

/** Whether prose names a real JSON value, including a structured guard result printed as JSON. */
function proseMentionsValueOf(value, target) {
  const text = typeof value === 'string' ? value : ''
  if (text === '') return false
  if (target === null || typeof target !== 'object') return proseMentionsScalarOf(text, target)
  const compact = text.replace(/\s+/g, '')
  for (const rendered of [stableMaterialTextOf(target), JSON.stringify(target)]) {
    if (typeof rendered === 'string' && compact.includes(rendered.replace(/\s+/g, ''))) return true
  }
  return false
}

/** Clauses of one prose expected statement, split on sentence and list punctuation. */
function expectedClausesOf(value) {
  return String(value ?? '')
    .split(/[，,；;。\n]+/)
    .map((clause) => clause.trim())
    .filter((clause) => clause !== '')
}

/**
 * Concrete tokens of one expected clause, typed so a string can never pass as a number or a substring.
 *
 * Numbers, quoted strings, null/booleans and symbol-like identifiers (exception or type names such as
 * `RangeError`, which carry an inner capital or are all caps) are the only values compared with an
 * observation. Ordinary prose words are never guessed into expected values.
 * @param value - one clause of a prose expected statement
 * @returns `{ key, kind, value }` tokens, deduplicated by kind and value
 */
function expectedTokensOf(value) {
  const text = typeof value === 'string' ? value : ''
  const tokens = []
  const push = (token) => {
    if (!tokens.some((item) => item.key === token.key)) tokens.push(token)
  }
  for (const match of text.matchAll(/-?\d+(?:\.\d+)?/g)) {
    const number = Number(match[0])
    if (Number.isFinite(number)) push({ key: `n:${String(number)}`, kind: 'number', value: number })
  }
  for (const match of text.matchAll(/'([^']*)'|"([^"]*)"/g)) {
    const string = match[1] ?? match[2] ?? ''
    if (string !== '') push({ key: `s:${string}`, kind: 'string', value: string })
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])(null|true|false)(?![A-Za-z0-9_$])/g)) {
    const word = match[1]
    if (word === 'null') push({ key: 'null', kind: 'null', value: null })
    else push({ key: word, kind: 'boolean', value: word === 'true' })
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)(?![A-Za-z0-9_$])/g)) {
    const word = match[1]
    if (word === 'null' || word === 'true' || word === 'false') continue
    if (!/[A-Z]/.test(word.slice(1)) && !/^[A-Z][A-Z0-9_]+$/.test(word)) continue
    push({ key: `y:${word}`, kind: 'symbol', value: word })
  }
  return tokens
}

/** ASCII words and quoted strings of one clause, used to match whole string results and leaves. */
function expectedWordTokensOf(value) {
  const text = typeof value === 'string' ? value : ''
  const words = new Set()
  for (const match of text.matchAll(/'([^']*)'|"([^"]*)"/g)) {
    const string = match[1] ?? match[2] ?? ''
    if (string !== '') words.add(string)
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])[A-Za-z_$][A-Za-z0-9_$]*(?![A-Za-z0-9_$])/g)) {
    words.add(match[0])
  }
  return words
}

/**
 * The final outcome clause of one declared failure condition and its concrete value tokens.
 *
 * A prose expected statement may name intermediate values before the final result ("先夹到 10 再相加，
 * 返回 12"); only the last clause carrying concrete tokens describes the expected result. The trigger's
 * declared inputs and the old declared result are condition/old-failure values, not the expectation, and
 * are dropped only when at least one concrete result token remains. A statement without a concrete
 * outcome token and without a single whole word gives nothing verifiable and never closes an issue.
 * @param failure - the stored failure condition (`when` / `actual` / `expected`)
 * @returns `{ clause, tokens, words }` or null when no explicit outcome can be read
 */
function expectedOutcomeOf(failure) {
  const text = gradingTextOf(failure?.expected)
  if (text === '') return null
  const clauses = expectedClausesOf(text)
  let clause = ''
  for (let index = clauses.length - 1; index >= 0; index -= 1) {
    if (expectedTokensOf(clauses[index]).length > 0) {
      clause = clauses[index]
      break
    }
  }
  if (clause === '') {
    for (let index = clauses.length - 1; index >= 0; index -= 1) {
      if (expectedWordTokensOf(clauses[index]).size > 0) {
        clause = clauses[index]
        break
      }
    }
  }
  if (clause === '') return null
  const nonOutcome = new Set([
    ...proseLiteralTokensOf(failure?.when),
    ...proseLiteralTokensOf(failure?.actual)
  ].map((token) => token.key))
  const declaredTokens = expectedTokensOf(clause)
  const resultTokens = declaredTokens.filter((token) => !nonOutcome.has(token.key))
  return {
    clause,
    tokens: resultTokens.length > 0 ? resultTokens : declaredTokens,
    words: expectedWordTokensOf(clause)
  }
}

/** Whether one observation leaf equals one typed expected token; strings never match numbers or substrings. */
function expectedTokenMatchesLeafOf(token, leaf) {
  if (token.kind === 'number') return typeof leaf === 'number' && Object.is(leaf, token.value)
  if (token.kind === 'null') return leaf === null
  if (token.kind === 'boolean') return typeof leaf === 'boolean' && leaf === token.value
  if (token.kind === 'string' || token.kind === 'symbol') return typeof leaf === 'string' && leaf === token.value
  return false
}

/** Every scalar leaf of a structured observation; boolean flags are structural, other values are results. */
function observationScalarLeavesOf(actual) {
  const leaves = []
  const collect = (node) => {
    if (node === null || typeof node !== 'object') {
      leaves.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) collect(item)
      return
    }
    for (const key of Object.keys(node)) collect(node[key])
  }
  collect(actual)
  return leaves
}

/**
 * Whether one real observation value matches the declared final expected outcome.
 *
 * The value has to match the concrete tokens of the final expected clause, type for type: an
 * intermediate number ("夹到 10" when the final result is 12), an unrelated object leaf, a substring of
 * a longer string or a different error symbol never satisfies it. A scalar result must equal every
 * concrete token of the clause and no extra token may go unmatched. For a structured result every
 * concrete token must appear as an exact leaf, and every non-boolean leaf must be accounted for by the
 * clause so an unrelated value cannot ride along inside the object.
 * @param outcome - `{ tokens, words }` from `expectedOutcomeOf`
 * @param actual - one observed actual value
 * @returns true only when the observation realizes the declared final outcome
 */
function expectedSatisfiedByValueOf(outcome, actual) {
  if (!isPlainObject(outcome) || !Array.isArray(outcome.tokens)) return false
  const tokens = outcome.tokens
  const words = outcome.words instanceof Set ? outcome.words : new Set()
  if (actual === undefined) return false
  if (actual === null || typeof actual !== 'object') {
    if (tokens.length === 0) {
      // A clause that names only one whole word (for example `返回 ok`) can verify that string result;
      // longer prose would leave the final word ambiguous.
      return typeof actual === 'string' && words.size === 1 && words.has(actual)
    }
    return tokens.every((token) => expectedTokenMatchesLeafOf(token, actual))
  }
  const leaves = observationScalarLeavesOf(actual)
  const resultLeaves = leaves.filter((leaf) => typeof leaf !== 'boolean')
  if (tokens.length === 0 && resultLeaves.length === 0) return false
  if (!tokens.every((token) => leaves.some((leaf) => expectedTokenMatchesLeafOf(token, leaf)))) return false
  return resultLeaves.every((leaf) => (
    tokens.some((token) => expectedTokenMatchesLeafOf(token, leaf))
    || (typeof leaf === 'string' && words.has(leaf))
  ))
}

/** Literal input values named by a declared trigger sentence (numbers, quoted strings, null/booleans). */
function proseLiteralTokensOf(value) {
  const text = typeof value === 'string' ? value : ''
  const tokens = []
  const push = (token) => {
    if (!tokens.some((item) => item.key === token.key)) tokens.push(token)
  }
  for (const match of text.matchAll(/-?\d+(?:\.\d+)?/g)) {
    const number = Number(match[0])
    if (Number.isFinite(number)) push({ key: `n:${String(number)}`, kind: 'number', value: number })
  }
  for (const match of text.matchAll(/'([^']*)'|"([^"]*)"/g)) {
    const string = match[1] ?? match[2] ?? ''
    if (string !== '') push({ key: `s:${string}`, kind: 'string', value: string })
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])(null|true|false)(?![A-Za-z0-9_])/g)) {
    const word = match[1]
    if (word === 'null') push({ key: 'null', kind: 'null', value: null })
    else push({ key: word, kind: 'boolean', value: word === 'true' })
  }
  return tokens
}

/** Whether a structured observation input matches one literal value named by the declared trigger. */
function observationInputMatchesProseTokensOf(input, tokens) {
  return (Array.isArray(tokens) ? tokens : []).some((token) => {
    if (token.kind === 'number') return typeof input === 'number' && input === token.value
    if (token.kind === 'string') return typeof input === 'string' && input === token.value
    if (token.kind === 'null') return input === null
    if (token.kind === 'boolean') return typeof input === 'boolean' && input === token.value
    return false
  })
}

/** The end index of the complete JSON object/array literal that starts at `start`, or -1. */
function jsonLiteralEndOf(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') {
      depth -= 1
      if (depth === 0) return index
      if (depth < 0) return -1
    }
  }
  return -1
}

/**
 * The complete JSON object/array literals one sentence writes, in text order.
 *
 * A candidate span only counts when `JSON.parse` really reads it as an object or an array; a brace in
 * prose or a half-written value is left to the scalar tokenizer. Nothing is executed and no number is
 * searched for its first or last occurrence: only a balanced, parsable literal is taken.
 * @param text - the declared trigger sentence
 * @returns `[{ start, end, value }]` for every complete literal, `value` being the parsed JSON value
 */
function jsonLiteralSpansOf(text) {
  const spans = []
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char !== '{' && char !== '[') continue
    const end = jsonLiteralEndOf(text, index)
    if (end < 0) continue
    let value = null
    try {
      value = JSON.parse(text.slice(index, end + 1))
    } catch {
      continue
    }
    if (value === null || typeof value !== 'object') continue
    spans.push({ start: index, end, value })
    index = end
  }
  return spans
}

/**
 * The literal input values a declared trigger sentence names for the built-in acceptance matrix.
 *
 * A complete JSON object or array written in the sentence is one named input compared as a whole value:
 * its key names and its inner numbers never become separate scalar inputs that would each demand their
 * own observation. Scalars written outside such a literal keep the original named-input coverage, so a
 * sentence that names both still requires both.
 * @param value - the declared trigger sentence
 * @returns the named input tokens; a whole JSON literal is one `json` token, everything else keeps the
 *   scalar token kinds of `proseLiteralTokensOf`
 */
function namedInputTokensOf(value) {
  const text = typeof value === 'string' ? value : ''
  const spans = jsonLiteralSpansOf(text)
  const tokens = []
  const push = (token) => {
    if (!tokens.some((item) => item.key === token.key)) tokens.push(token)
  }
  let rest = ''
  let cursor = 0
  for (const span of spans) {
    rest += text.slice(cursor, span.start)
    cursor = span.end + 1
    push({ key: `j:${stableMaterialTextOf(span.value)}`, kind: 'json', value: span.value })
  }
  rest += text.slice(cursor)
  for (const token of proseLiteralTokensOf(rest)) push(token)
  return tokens
}

/** Whether one declared matrix input is exactly the named input of one trigger token. */
function declaredInputMatchesNamedTokenOf(input, token) {
  if (token.kind === 'json') return stableMaterialTextOf(input) === stableMaterialTextOf(token.value)
  return observationInputMatchesProseTokensOf(input, [token])
}

/**
 * Pair the same command and input observations of the old check and the current check.
 *
 * The provider key already binds command name, command line, cwd, timeout, declared inputs, content
 * digest and environment digest; an input printed twice or missing on either side is ambiguous and
 * never pairs.
 */
function observationPairsOf(oldProviders, currentProviders) {
  const groupBy = (entries) => {
    const map = new Map()
    for (const entry of entries) {
      const key = `${entry.key}\u0000${stableMaterialTextOf(entry.input)}`
      const list = map.get(key) ?? []
      list.push(entry)
      map.set(key, list)
    }
    return map
  }
  const oldMap = groupBy(Array.isArray(oldProviders) ? oldProviders : [])
  const currentMap = groupBy(Array.isArray(currentProviders) ? currentProviders : [])
  const pairs = []
  for (const [key, currentList] of currentMap) {
    if (currentList.length !== 1) continue
    const oldList = oldMap.get(key) ?? []
    if (oldList.length !== 1) continue
    pairs.push({ input: currentList[0].input, old: oldList[0], current: currentList[0] })
  }
  return pairs
}

/** Whether the independent review evidence names one observation's real input and its before/after results. */
function evidenceCitesObservationPairOf(evidence, pair) {
  return proseMentionsValueOf(evidence, pair.input)
    && proseMentionsValueOf(evidence, pair.old.actual)
    && proseMentionsValueOf(evidence, pair.current.actual)
}

/** The `{ test, input, expected }` matrix one `previous` entry declares for an old item, or null. */
function declaredSupplementCasesOf(entry) {
  const cases = Array.isArray(entry?.repair?.cases) ? entry.repair.cases : []
  if (cases.length === 0) return null
  for (const item of cases) {
    if (!isPlainObject(item)) return null
    if (!Object.hasOwn(item, 'input') || !Object.hasOwn(item, 'expected')) return null
    if (typeof item.test !== 'string' || gradingTextOf(item.test) === '') return null
  }
  return cases
}

/**
 * Whether the acceptance matrix this round's real-named original declared for one old hard item really
 * re-verifies the original failure on the plugin's own observations.
 *
 * The matrix is `previous[].repair.cases` of that one original: one `{ test, input, expected }` per
 * assertion, whole JSON values. It is this round's supplement only - the old issue's own `repair.cases`
 * stays what it was, nothing is frozen here and nothing is stored as a frozen case.
 *
 * Every literal input the original trigger sentence names has to be declared by at least one case, so a
 * named input can be neither replaced nor dropped; a complete JSON object or array the sentence writes
 * is one named input compared as a whole value, so its key names and inner numbers never become
 * separate inputs that each demand an extra observation. Whether the declared set covers what the
 * original wording means is the independent Reviewer's responsibility and is never claimed as
 * machine-proved.
 * Each case is then judged by the same machinery stored acceptance cases go through (`freezeCases` /
 * `assessCases`): the old check's plugin-run observations have to show that very assertion failing
 * before the fix, the current check's observations of the same command, input and settings have to equal
 * the declared expected value as a whole JSON value, and the check has to be green. A missing, repeated,
 * ambiguous, invalid, oversized or unbound case ends as `pending`, and a pending or failed matrix never
 * closes. Finally the Reviewer's evidence has to cite every pair's real input and both real results.
 * @param options - `{ slice, sourceCheck, check, issue, cases, evidence }`; `cases` is the validated
 *   declared matrix and `evidence` the same original's evidence sentence
 * @returns true only when every declared case is proven on both checks and cited by the evidence
 */
function declaredCasesReverifiedOf({ slice, sourceCheck, check, issue, cases, evidence }) {
  const failure = isPlainObject(issue?.failureCondition) ? issue.failureCondition : null
  if (failure === null) return false
  const issueId = gradingTextOf(issue.id)
  if (issueId === '') return false
  for (const token of namedInputTokensOf(failure.when)) {
    if (!cases.some((item) => declaredInputMatchesNamedTokenOf(item.input, token))) return false
  }
  const verifications = Array.isArray(slice?.verifications) ? slice.verifications : []
  // The old check's real plugin runs are marked stale once the later check ran; they still observed that
  // check's snapshot and patch when their check number, snapshot and patch digest all bind to it, so the
  // declared matrix is read against a copy without the superseded flag. Every other record stays as it is.
  const sourceVerifications = verifications.map((record) => (
    isPlainObject(record) && record.check === sourceCheck.n
      && gradingTextOf(record.snapshot) === gradingTextOf(sourceCheck.commit)
      && gradingTextOf(record.patchSha256) === gradingTextOf(sourceCheck.patchSha256)
      ? { ...record, stale: false }
      : record
  ))
  let frozen
  try {
    frozen = freezeCases({
      issues: [{ id: issueId, part: gradingTextOf(sourceCheck.part), repair: { cases } }],
      check: sourceCheck,
      verifications: sourceVerifications
    })
  } catch {
    return false
  }
  if (!isPlainObject(frozen) || !Array.isArray(frozen.cases) || frozen.cases.length !== cases.length) return false
  let assessment
  try {
    assessment = assessCases({ frozen, check, verifications, eligible: [issueId] })
  } catch {
    return false
  }
  if (!assessment.passed.includes(issueId)) return false
  const pairs = observationPairsOf(
    observationProvidersOf({ slice, check: sourceCheck, staleAllowed: true }),
    observationProvidersOf({ slice, check, staleAllowed: false })
  )
  for (const item of frozen.cases) {
    const run = item.run
    if (!isPlainObject(run)) return false
    const key = stableMaterialTextOf([
      run.name, run.command, run.cwd, run.timeoutMinutes, run.inputs ?? null, run.inputsDigest,
      run.environmentDigest
    ])
    const input = stableMaterialTextOf(item.input)
    const cited = pairs.filter((pair) => pair.current.key === key && stableMaterialTextOf(pair.input) === input)
    if (cited.length !== 1) return false
    if (!evidenceCitesObservationPairOf(evidence, cited[0])) return false
  }
  return true
}

/**
 * Whether the same failure was really observed before and the declared final expected result after on
 * this round's trusted checks.
 *
 * The old check's plugin-run observations and the current check's observations pair on exactly the same
 * command and input. The trigger sentence's literal inputs are the required observations: every one has
 * to appear once on both checks, and a missing or ambiguous declared input keeps the item pending
 * instead of letting an unrelated changed probe stand in. Each required pair must have changed, the old
 * value must not satisfy the declared final outcome and the current value must realize it (see
 * `expectedSatisfiedByValueOf`), and the independent review evidence has to cite that pair's real input
 * and both real results. Unrelated outputs (for example a normal-input probe whose healthy value changed
 * with the fix) never block a real fix.
 * This is the route of the frozen external channel; the built-in channel closes on the declared
 * acceptance matrix (`declaredCasesReverifiedOf`) instead.
 */
function observedFailureReverifiedOf({ slice, sourceCheck, check, issue, evidence }) {
  const failure = isPlainObject(issue?.failureCondition) ? issue.failureCondition : null
  if (failure === null) return false
  const outcome = expectedOutcomeOf(failure)
  if (outcome === null) return false
  const triggerTokens = proseLiteralTokensOf(failure.when)
  if (triggerTokens.length === 0) return false
  const oldProviders = observationProvidersOf({ slice, check: sourceCheck, staleAllowed: true })
  const currentProviders = observationProvidersOf({ slice, check, staleAllowed: false })
  if (oldProviders.length === 0 || currentProviders.length === 0) return false
  const pairs = observationPairsOf(oldProviders, currentProviders)
  if (pairs.length === 0) return false
  const required = []
  for (const token of triggerTokens) {
    const matched = pairs.filter((pair) => observationInputMatchesProseTokensOf(pair.input, [token]))
    if (matched.length !== 1) return false
    if (!required.includes(matched[0])) required.push(matched[0])
  }
  if (required.length === 0) return false
  for (const pair of required) {
    const changed = stableMaterialTextOf(pair.old.actual) !== stableMaterialTextOf(pair.current.actual)
    const oldFailed = !expectedSatisfiedByValueOf(outcome, pair.old.actual)
    const currentPassed = expectedSatisfiedByValueOf(outcome, pair.current.actual)
    if (!(changed && oldFailed && currentPassed)) return false
    if (!evidenceCitesObservationPairOf(evidence, pair)) return false
  }
  return true
}

/**
 * The basis a fixed old hard finding's closure rests on, before any measurement is judged.
 *
 * The old item must be a real verified finding of its own round, the current check must be a newer passed
 * check of the same part, and the current round's independent review must answer that exact old id with a
 * resolved verdict carrying evidence. A bare "fixed" claim with no real location change proves nothing:
 * the verified snapshots of the old and the current check must show different code at the old reported
 * location (a trailing comment, inline spacing or a comment line that only pushes the old text down is
 * not a fix). The closure also needs the current round's trusted independent Reviewer hand-over
 * (`submission`) and an evidence sentence that names the exact `file:line` position, the current code
 * there and all three declared facts of the original failure condition. The measurement on the two
 * checks is judged by `oldIssueClosureVerdictOf`; a generic "fixed" claim, a Reviewer self-report or a
 * restatement of the facts never closes it.
 * A true fix stays closable when the old code text remains in another legal branch, because the measured
 * failure — not a whole-file text search — proves it disappeared.
 * When the old package carries acceptance cases, `empiricallyClosedOldIssueOf` judges them instead (a
 * counterexample that still fails or stays pending never closes here). Missing snapshots or identity,
 * unreadable files, missing observations, a same-root hard report in the current round or an unchanged
 * original location all keep the old issue blocking.
 * The merged same-round answer still decides whether the item may close at all, so an objection of a
 * second original keeps it blocking. On the built-in channel the position, the current code and the
 * three facts have to come from the real-named original's own resolved entry: a second original of the
 * same round never completes a half-written primary. The external channel keeps its merged reading.
 * @param options - `{ moduleDir, slice, oldReview, group, issue, check, partId, currentGroups, review,
 *   submission, primaryPrevious, channel }`; `submission` is the host-verified hand-over of the current
 *   round, `primaryPrevious` the `previous` list of that very original (not the merged same-round list)
 *   and `channel` the delivery channel of the round (`builtin` or `external`)
 * @returns `{ sourceCheck, evidence, primaryEntry }` when every basis condition holds, otherwise null;
 *   `evidence` is the sentence the measurement has to be cited by and `primaryEntry` the real-named
 *   original's own entry on the built-in channel (null on the frozen external channel)
 */
async function oldIssueClosureBasisOf({
  moduleDir = '', slice, oldReview, group, issue, check, partId, currentGroups = [], review = null,
  submission = null, primaryPrevious = null, channel = 'builtin'
}) {
  if (!isPlainObject(issue) || !isPlainObject(oldReview) || !isPlainObject(group) || !isPlainObject(check)) return null
  if (!Number.isInteger(check.n) || check.passed !== true || check.skipped === true || check.stopped === true
    || check.unbased === true) return null
  if (gradingTextOf(check.part) !== partId) return null
  // The old failure point had to be verified against the current original of its own round: a fact-only
  // group, a carried wrapper or a synthetic finding cannot close an old finding this way.
  const verifiedFindingMember = (Array.isArray(group.members) ? group.members : []).some((member) => (
    isPlainObject(member) && !isPriorWrapperMemberOf(member)
    && !gradingTextOf(member.findingId).startsWith('fact:')
    && Array.isArray(member.evidenceRefs) && member.evidenceRefs.length > 0
  ))
  if (!verifiedFindingMember) return null
  const issueId = gradingTextOf(issue.id)
  if (issueId === '') return null
  // A stored counterexample is judged by the real case assessment; if it still fails or is pending it is
  // not closed by this location route.
  const cases = Array.isArray(issue.repair?.cases) ? issue.repair.cases : []
  if (cases.length > 0) return null
  const oldCheckN = oldReview.check
  if (!Number.isInteger(oldCheckN) || check.n <= oldCheckN) return null
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const sourceCheck = checks.find((entry) => isPlainObject(entry) && entry.n === oldCheckN) ?? null
  if (sourceCheck === null || sourceCheck.passed !== true || sourceCheck.skipped === true
    || sourceCheck.stopped === true || sourceCheck.unbased === true) return null
  if (gradingTextOf(sourceCheck.part) !== partId) return null
  const oldCommit = gradingTextOf(oldReview.commit)
  const oldSourceCommit = gradingTextOf(sourceCheck.commit)
  const currentCommit = gradingTextOf(check.commit)
  if (oldCommit === '' || oldSourceCommit === '' || currentCommit === '') return null
  if (oldCommit !== oldSourceCommit || currentCommit === oldCommit) return null
  // The current round's independent review must answer this exact old id resolved and carry evidence; the
  // old issue is bound to the received review original that backs it, not to a general statement.
  const entry = (Array.isArray(review?.previous) ? review.previous : [])
    .find((item) => isPlainObject(item) && gradingTextOf(item.id) === issueId)
  if (!isPlainObject(entry) || gradingTextOf(entry.status) !== 'resolved') return null
  if (gradingTextOf(entry.evidence) === '') return null
  // The closure has to come from the current round's trusted independent hand-over. A result file, a
  // planned reviewer name or the implementer's own word cannot stand in for who reviewed the fix: missing
  // or unproven identity, or an answer by the implementer/designer, keeps the old hard item blocking.
  const reviewer = gradingTextOf(submission?.reviewer)
  if (!isPlainObject(submission) || submission.verified !== true || reviewer === '') return null
  const implementer = gradingTextOf(slice?.activeExecutor?.name)
  const designer = gradingTextOf(slice?.designDispatch?.name) || gradingTextOf(slice?.design?.by)
  if (reviewer === implementer || (designer !== '' && reviewer === designer)) return null
  // A same-root hard/missing/dispute report of this round keeps the old issue blocking, even when the
  // review also answered resolved for the old id.
  const rootIds = new Set([
    issueId,
    gradingTextOf(issue.rootId),
    gradingTextOf(group.rootId),
    gradingTextOf(group.groupId)
  ].filter((root) => root !== ''))
  for (const current of Array.isArray(currentGroups) ? currentGroups : []) {
    const root = gradingTextOf(current?.rootId) || gradingTextOf(current?.groupId)
    if (!rootIds.has(root)) continue
    if (['hard', 'missing', 'dispute'].includes(gradingTextOf(current?.classification))) return null
  }
  const file = gradingPathOf(issue.file)
  const line = Number.isInteger(issue.line) ? issue.line : null
  if (file === '' || line === null || line < 1) return null
  const oldLine = await snapshotLineOfCheck({
    moduleDir, slice, commit: oldSourceCommit, file, line
  })
  const currentLine = await snapshotLineOfCheck({
    moduleDir, slice, commit: currentCommit, file, line
  })
  if (oldLine === null || currentLine === null || oldLine.text === null || currentLine.text === null) return null
  const oldContent = gradingTextOf(oldLine.text)
  const currentContent = gradingTextOf(currentLine.text)
  if (oldContent === '' || currentContent === '') return null
  // The exact old reported location has to show different code now; comments, layout or a comment line
  // that merely displaced the old code do not count as a real change.
  const oldSkeleton = lineCodeSkeletonOf(oldLine.text)
  const currentSkeleton = lineCodeSkeletonOf(currentLine.text)
  if (oldSkeleton === '' || currentSkeleton === '' || oldSkeleton === currentSkeleton) return null
  // The independent Reviewer's evidence must point at the exact old report position and the current
  // code there, and restate all three declared failure-condition facts; a generic "已修好" sentence
  // carries none of these, and a longer line number may not pose as the exact position.
  let evidence = gradingTextOf(entry.evidence)
  let primaryEntry = null
  if (channel === 'builtin') {
    // The built-in channel reads the real-named original alone: its own resolved entry has to carry the
    // position, the current code, the three facts and later the complete assertions and observation
    // citations. A second original of the same round may add an objection, but never completes a
    // half-written primary.
    primaryEntry = (Array.isArray(primaryPrevious) ? primaryPrevious : [])
      .find((item) => isPlainObject(item) && gradingTextOf(item.id) === issueId) ?? null
    if (!isPlainObject(primaryEntry) || gradingTextOf(primaryEntry.status) !== 'resolved') return null
    evidence = gradingTextOf(primaryEntry.evidence)
    if (evidence === '') return null
  }
  const evidenceKey = evidenceFactKeyOf(evidence)
  const currentKey = evidenceFactKeyOf(currentContent)
  if (evidenceKey === '' || currentKey === '') return null
  if (!evidenceCitesExactLocationOf(evidence, file, line)) return null
  if (!evidenceKey.includes(currentKey)) return null
  const failure = isPlainObject(issue.failureCondition) ? issue.failureCondition : {}
  const factKeys = ['when', 'actual', 'expected'].map((name) => evidenceFactKeyOf(failure[name]))
  if (factKeys.some((fact) => fact === '' || !evidenceKey.includes(fact))) return null
  return { sourceCheck, evidence, primaryEntry }
}

/**
 * Whether a fixed old hard finding closes without stored acceptance cases, and whether the only thing
 * standing between it and closure is the named supplement of the built-in channel.
 *
 * On the built-in channel the measurement is the named acceptance matrix in the real-named original's own
 * `previous[].repair.cases` (`{ test, input, expected }` per assertion), and every declared case has to
 * be proven by `declaredCasesReverifiedOf`: a prose-only answer, an incomplete matrix or a matrix
 * another original of the same round wrote never closes it. The external channel is frozen and keeps
 * the prose route this round's supplement does not replace.
 * `supplementPending` is true only when every basis condition of the real-named original holds and that
 * original declared no usable matrix at all: the missing piece is then material a Reviewer can still
 * hand in, not a measured mismatch and not an identity problem.
 * @param options - the options of `oldIssueClosureBasisOf`
 * @returns `{ closed, supplementPending }`
 */
async function oldIssueClosureVerdictOf(options) {
  const basis = await oldIssueClosureBasisOf(options)
  if (basis === null) return { closed: false, supplementPending: false }
  const { slice, check, issue, channel = 'builtin' } = options
  // Restating the old facts or copying the current line proves nothing by itself: the same failure must
  // be measured before and the declared expected result after by the trusted observations of the two
  // real checks, with the independent evidence citing those real observation values.
  if (channel !== 'builtin') {
    return {
      closed: observedFailureReverifiedOf({ slice, sourceCheck: basis.sourceCheck, check, issue, evidence: basis.evidence }),
      supplementPending: false
    }
  }
  // The built-in channel closes on the acceptance matrix the real-named original of this round declared
  // for this old id, never on prose alone and never on a matrix another original of the same round wrote.
  const declared = declaredSupplementCasesOf(basis.primaryEntry)
  if (declared === null) return { closed: false, supplementPending: true }
  return {
    closed: declaredCasesReverifiedOf({
      slice, sourceCheck: basis.sourceCheck, check, issue, cases: declared, evidence: basis.evidence
    }),
    supplementPending: false
  }
}

/**
 * Whether one old server-fact member is resolved by this round's trusted re-verification.
 *
 * A rule fact is resolved only by a passed result for the same rule/version that re-covers the exact
 * files the old failure or gap was about; passing the same rule on another file is not enough. Check
 * facts clear only on a newer passed check; evidence facts clear when the required evidence is present
 * again; conflicts and unknown facts stay unless the current round already carries the same root at
 * equal or higher risk. A current same-root fact is never duplicated: it already names the same item.
 */
function oldFactResolutionOf({
  member, oldReview, group, oldClass, currentByRoot, ruleOutcomes, check, requireCurrent,
  baselineRestored = new Map(), frozenRuleVersions = new Map(), measurementAnswered = false
}) {
  const root = gradingTextOf(group?.rootId) || gradingTextOf(group?.groupId)
  const currentGroup = root === '' ? null : (currentByRoot.get(root) ?? null)
  const coveredByCurrentSameRoot = currentGroup !== null
    && gradingRiskOf(gradingTextOf(currentGroup.classification)) >= gradingRiskOf(oldClass)
  const findingId = gradingTextOf(member?.findingId)
  if (findingId.startsWith('fact:rule:')) {
    const ruleId = gradingTextOf(member?.ruleId) || findingId.slice('fact:rule:'.length)
    const outcome = ruleOutcomes.get(ruleId)
    const recordedFiles = (Array.isArray(member?.files) ? member.files : [])
      .map(gradingTextOf).filter((file) => file !== '')
    const oldFiles = recordedFiles.length > 0
      ? recordedFiles
      : (Array.isArray(member?.applicableFiles) ? member.applicableFiles : [])
        .map(gradingTextOf).filter((file) => file !== '')
    const oldVersion = gradingTextOf(member?.ruleVersion)
    const versionOk = oldVersion === '' || (outcome !== undefined && outcome.version === oldVersion)
    const filesCovered = oldFiles.length > 0 && outcome !== undefined
      && oldFiles.every((file) => outcome.files.includes(file))
    if (outcome !== undefined && outcome.result === 'passed' && versionOk && filesCovered) {
      return { resolved: true, coveredByCurrentSameRoot: false }
    }
    // Targeted confirmation that the old failure condition disappeared: the same frozen rule version is
    // still required and every old failed file either passed re-verification in this round or is back at
    // the trusted current baseline bytes and absent from the checked diff. Absence from the diff alone,
    // another file's pass, a different version or an unreadable original never resolves it.
    const sameVersion = oldVersion !== '' && frozenRuleVersions.get(ruleId) === oldVersion
    const passedOldFile = (file) => outcome !== undefined && outcome.result === 'passed'
      && outcome.version === oldVersion && outcome.files.includes(file)
    if (sameVersion && oldFiles.length > 0
      && oldFiles.every((file) => baselineRestored.get(file) === true || passedOldFile(file))) {
      return { resolved: true, coveredByCurrentSameRoot: false }
    }
    return {
      resolved: false,
      coveredByCurrentSameRoot,
      detail: `硬规则「${ruleId}」的旧失败或缺口没有在原文件上重新验证`
    }
  }
  if (findingId.startsWith('fact:check:')) {
    const currentPassed = isPlainObject(check) && check.passed === true
      && check.skipped !== true && check.stopped !== true
    const oldCheck = Number.isInteger(oldReview?.check) ? oldReview.check : null
    const newer = currentPassed && (oldCheck === null || (Number.isInteger(check.n) && check.n !== oldCheck))
    if (newer) return { resolved: true, coveredByCurrentSameRoot: false }
    return { resolved: false, coveredByCurrentSameRoot, detail: '旧检查缺口没有新的通过检查来复核' }
  }
  if (findingId.startsWith('fact:evidence:')) {
    if (currentGroup === null) return { resolved: true, coveredByCurrentSameRoot: false }
    return { resolved: false, coveredByCurrentSameRoot, detail: '必需证据仍然缺失' }
  }
  if (findingId.startsWith('fact:measurement:')) {
    // The paired measurement of an earlier round is a server fact of its own binding. Only the paired
    // root clears, and only when the current binding really answered it with a bound, passed,
    // target-machine-verified measurement: a verdict that never qualified, a policy that no longer
    // requires one and a synthetic replay all leave the old fact exactly as it was. A hard measurement
    // fact is never swallowed: it stays until a newer binding really re-measured it and answered.
    if (findingId !== MEASUREMENT_FACT_ROOT) {
      return { resolved: false, coveredByCurrentSameRoot, detail: '旧测量事实没有可核对的重验记录' }
    }
    if (currentGroup !== null) {
      return { resolved: false, coveredByCurrentSameRoot, detail: '配对性能测量仍然没有结论' }
    }
    if (measurementAnswered !== true) {
      return {
        resolved: false,
        coveredByCurrentSameRoot: false,
        detail: '旧的配对测量缺口没有在当前绑定上实证解决'
      }
    }
    const oldCheckN = Number.isInteger(oldReview?.check) ? oldReview.check : null
    const currentCheckN = Number.isInteger(check?.n) ? check.n : null
    if (oldClass === 'hard' && (oldCheckN === null || currentCheckN === null || currentCheckN === oldCheckN)) {
      return {
        resolved: false,
        coveredByCurrentSameRoot: false,
        detail: '旧的超阈测量结论没有在新的绑定上重新测量'
      }
    }
    return { resolved: true, coveredByCurrentSameRoot: false }
  }
  if (findingId.startsWith('fact:conflict:')) {
    return { resolved: false, coveredByCurrentSameRoot, detail: '旧争议没有可核对的原失效条件重验记录' }
  }
  return {
    resolved: false,
    coveredByCurrentSameRoot,
    detail: requireCurrent ? '旧服务端事实没有可信的重验记录' : '旧服务端事实没有可核对的重验记录'
  }
}

/**
 * Server facts for unresolved hard/missing/dispute groups of earlier rounds of this part.
 *
 * A same-part re-review after a re-check may not erase an older unresolved item just because the new
 * round did not file a new finding for it. A prior open issue is released only by a `previous` verdict
 * or a trusted continuation chain that really reaches that issue and preserves its proven risk; a
 * `continues` naming a closed ancestor, a synthetic root or an otherwise untrusted id covers nothing.
 * Server facts without issue ids - frozen rule gaps/failures and other machine facts - stay too: a
 * rule is re-verified only on the files its old failure covered, check/evidence facts on the current
 * check/evidence, and another file's passing rule result never clears the old failure. Every released
 * or carried item keeps the highest proven class and the same root is emitted once.
 * @param options - `{ module, slice, partId, round, findings, review, prior, currentGroups, ruleOutcomes,
 *   check, submission, primaryPrevious, channel }`; `submission` is the current round's host-verified
 *   Reviewer hand-over, `primaryPrevious` the `previous` list of that very original and `channel` the
 *   delivery channel of the round (`builtin` or `external`)
 * @returns `{ facts, verifiedPreviousClosures, supplementPendingIds }`: explicit facts for
 *   `groupFindings`, the old issue ids whose `previous: resolved` answer is backed by this round's
 *   server-verifiable evidence, and the old issue ids that stay open only because the real-named
 *   original handed in no usable supplement matrix
 */
async function priorUnresolvedFactsOf({
  module, slice, partId, round, findings, review, prior, currentGroups, ruleOutcomes, check,
  baselineRestored = new Map(), frozenRuleVersions = new Map(), moduleDir = '', submission = null,
  primaryPrevious = null, channel = 'builtin'
}) {
  const openIssues = new Set()
  const allIssues = new Map()
  for (const issue of Array.isArray(slice?.issues) ? slice.issues : []) {
    if (!isPlainObject(issue) || gradingTextOf(issue.part) !== partId) continue
    const id = gradingTextOf(issue.id)
    if (id === '') continue
    allIssues.set(id, issue)
    if (gradingTextOf(issue.status) !== 'closed') openIssues.add(id)
  }
  const previousVerdicts = new Map()
  for (const entry of Array.isArray(review?.previous) ? review.previous : []) {
    if (!isPlainObject(entry)) continue
    const id = gradingTextOf(entry.id)
    if (id !== '') previousVerdicts.set(id, gradingTextOf(entry.status))
  }
  // Only a complete trusted continuation chain from the current findings covers prior issues. A chain
  // to a closed ancestor does not include the still-open descendant; a synthetic root id resolves to no
  // prior record and therefore covers nothing.
  const generation = planGenerationOf(module)
  const coveredIds = new Set()
  for (const finding of Array.isArray(findings) ? findings : []) {
    const chain = trustedPriorChainOf(finding?.continues, { prior, part: partId, round, generation })
    if (chain === null) continue
    for (const record of chain.history) {
      const id = gradingTextOf(record?.id)
      if (id !== '') coveredIds.add(id)
    }
  }
  const currentByRoot = new Map()
  for (const group of Array.isArray(currentGroups) ? currentGroups : []) {
    const root = gradingTextOf(group?.rootId) || gradingTextOf(group?.groupId)
    if (root !== '') currentByRoot.set(root, group)
  }
  const verifiedPreviousClosures = new Set()
  const supplementPendingIds = new Set()
  // A V2 pending hard item is closed by its `previous: resolved` / `refute-accepted` answer only when
  // this same round's server-verifiable result backs it: the old server facts of the group are
  // re-verified by current original facts, a current verified finding with a trusted continuation chain
  // covers the item's root at equal or higher risk, or the item's own stored acceptance cases really
  // failed on the old check and pass on this round's same-command real check (frozen/assessed by the
  // observation helpers). A bare "已修好" without that binding never closes it. This one predicate drives
  // both the previous answer applied below and the unresolved facts kept by grouping, so the two can
  // never disagree.
  const previousClosureVerifiedOf = async ({ issue, oldReview, oldClass, group, groupResolvedFacts }) => {
    const issueClass = gradingTextOf(issue?.classification) || oldClass
    const unclassified = gradingTextOf(issue?.classification) === ''
    const hard = ['hard', 'missing', 'dispute'].includes(issueClass)
      || (unclassified && (issue?.severity === 'red' || issue?.mustFix === true))
    if (!hard) return true
    if (groupResolvedFacts) return true
    const id = gradingTextOf(issue?.id)
    // A same-root re-report (a current finding whose trusted chain reaches this issue) is still an open
    // report of the same root: it never closes the old issue as fixed, and a history-elevated group risk
    // is not evidence that the old failure was fixed. Only the real re-verification routes below may
    // close an old V2 hard item.
    if (coveredIds.has(id)) return false
    const roots = new Set([
      id,
      gradingTextOf(issue?.rootId),
      gradingTextOf(group?.rootId),
      gradingTextOf(group?.groupId)
    ].filter((root) => root !== ''))
    for (const [root, current] of currentByRoot) {
      if (roots.has(root) && ['hard', 'missing', 'dispute'].includes(gradingTextOf(current?.classification))) {
        return false
      }
    }
    if (empiricallyClosedOldIssueOf({ slice, oldReview, group, issue, check, partId })) return true
    const verdict = await oldIssueClosureVerdictOf({
      moduleDir, slice, oldReview, group, issue, check, partId, currentGroups, review, submission,
      primaryPrevious, channel
    })
    if (verdict.closed) return true
    // The item stays open, and the only missing piece is the named supplement of this very original: the
    // receipt can say so instead of letting the round treat the material as a new fix.
    if (verdict.supplementPending) supplementPendingIds.add(id)
    return false
  }
  const candidates = new Map()
  const remember = ({ root, classification, round: oldRound, detail }) => {
    if (root === '') return
    const existing = candidates.get(root)
    if (existing === undefined) {
      candidates.set(root, { root, classification, round: oldRound, detail })
      return
    }
    const highest = gradingRiskOf(classification) > gradingRiskOf(existing.classification)
      ? classification
      : existing.classification
    const newer = oldRound >= existing.round
    candidates.set(root, {
      root,
      classification: highest,
      round: newer ? oldRound : existing.round,
      detail: newer ? detail : existing.detail
    })
  }
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (const oldReview of reviews) {
    if (!isPlainObject(oldReview) || oldReview.part !== partId || oldReview.invalidated === true
      || oldReview.skipped === true || oldReview.ingestedAt == null || oldReview.ingestedAt === undefined) continue
    if (!Number.isInteger(oldReview.round) || !Number.isInteger(round) || oldReview.round >= round) continue
    const groups = Array.isArray(oldReview.grading?.groups) ? oldReview.grading.groups : []
    for (const group of groups) {
      const classification = gradingTextOf(group?.classification)
      if (!['hard', 'missing', 'dispute'].includes(classification)) continue
      const members = (Array.isArray(group?.members) ? group.members : []).filter(isPlainObject)
      const nonWrapper = members.filter((member) => !isPriorWrapperMemberOf(member))
      if (members.length > 0 && nonWrapper.length === 0) continue
      const issueIds = (Array.isArray(group?.issueIds) ? group.issueIds : [])
        .map((id) => gradingTextOf(id))
        .filter((id) => id !== '')
      const factMembers = nonWrapper.filter((member) => gradingTextOf(member?.findingId).startsWith('fact:'))
      const factResults = []
      for (const member of factMembers) {
        factResults.push(oldFactResolutionOf({
          member, oldReview, group, oldClass: classification, currentByRoot, ruleOutcomes, check,
          requireCurrent: true, baselineRestored, frozenRuleVersions,
          measurementAnswered: answeredRealMeasurementOf(slice)
        }))
      }
      // A legacy group without issue ids or fact members is still an unresolved item; it stays unless
      // the current round already carries the same root at an equal or higher class.
      if (issueIds.length === 0 && factMembers.length === 0) {
        factResults.push(oldFactResolutionOf({
          member: null, oldReview, group, oldClass: classification, currentByRoot, ruleOutcomes, check,
          requireCurrent: false, baselineRestored, frozenRuleVersions,
          measurementAnswered: answeredRealMeasurementOf(slice)
        }))
      }
      const groupResolvedFacts = factResults.length > 0
        && factResults.every((item) => item.resolved || item.coveredByCurrentSameRoot)
      const findingUnresolved = []
      for (const id of issueIds) {
        if (!openIssues.has(id)) continue
        const issue = allIssues.get(id)
        const verdict = previousVerdicts.get(id)
        if ((verdict === 'resolved' || verdict === 'refute-accepted')
          && await previousClosureVerifiedOf({ issue, oldReview, oldClass: classification, group, groupResolvedFacts })) {
          verifiedPreviousClosures.add(id)
          continue
        }
        if (coveredIds.has(id)) {
          const issueClass = gradingTextOf(issue?.classification)
          if (gradingRiskOf(issueClass) >= gradingRiskOf(classification)) continue
        }
        findingUnresolved.push(id)
      }
      const unresolvedFacts = factResults.filter((item) => !item.resolved && !item.coveredByCurrentSameRoot)
      if (findingUnresolved.length === 0 && unresolvedFacts.length === 0) continue
      // A group whose open problems are real stored issues is carried by those issue ids in the review
      // ingest (carried groups keep the original class and executable group). Emitting a second
      // root-keyed fact here would duplicate the blocker and its synthetic root (`finding:fN`) could
      // collide with an unrelated new finding of the same round. Only issue-less fact groups need a fact.
      if (findingUnresolved.length > 0) continue
      const root = gradingTextOf(group?.rootId) || gradingTextOf(group?.groupId)
        || `group:${String(oldReview.round)}:${gradingTextOf(group?.groupId)}`
      const reason = gradingTextOf(group?.reason) || '原核实未收口'
      const parts = []
      if (unresolvedFacts.length > 0) {
        parts.push(`第 ${String(oldReview.round)} 轮（${partId}）遗留的服务端事实仍保留：`
          + `${unresolvedFacts.map((item) => item.detail).join('；')}`)
      }
      remember({ root, classification, round: oldReview.round, detail: parts.join('；') })
    }
  }
  const facts = []
  for (const candidate of candidates.values()) {
    facts.push({
      id: `prior-unresolved:${candidate.root}`,
      rootId: candidate.root,
      classification: candidate.classification,
      detail: candidate.detail,
      evidenceRefs: []
    })
  }
  return { facts, verifiedPreviousClosures, supplementPendingIds: [...supplementPendingIds] }
}

/** One workspace-relative path normalised the same way for patch files and finding references. */
function gradingPathOf(value) {
  const text = gradingTextOf(value).replace(/\\/g, '/')
  return text.replace(/^\.\//, '').replace(/^\/+/, '')
}

/**
 * Every line the reviewed check patch really shows, on both sides, plus the file-level references.
 *
 * The patch bytes were already verified against the published digest, so a citation is bound to the
 * checked original. New-side lines (added and context) and old-side lines (removed and context) are
 * kept separately; a pure deletion has only old-side lines, and a pure rename/mode-only change has no
 * hunk lines at all, so its path is a verified metadata reference. Nothing here interprets evidence prose.
 * @param patchInput - original bytes (or the raw-byte latin1 form) of the verified check patch
 * @returns `{ reviewedLines, deletedLines, fileRefs, renameOldPaths }`; for a rename, old-side lines and
 *   the real old path are kept apart from the new path's side
 */
function patchBasisOf(patchInput) {
  const reviewedLines = new Map()
  const deletedLines = new Map()
  const fileRefs = new Set()
  const renameOldPaths = new Set()
  const { sections } = decodedPatchSectionsOf(patchInput)
  for (const section of sections) {
    const newPath = gradingPathOf(section?.to || section?.path)
    if (newPath === '') continue
    const renameFrom = gradingPathOf(section?.from)
    const renamed = renameFrom !== '' && renameFrom !== newPath
    const oldPath = renamed ? renameFrom : newPath
    const newSet = reviewedLines.get(newPath) ?? new Set()
    const oldSet = deletedLines.get(oldPath) ?? new Set()
    const raw = String(section?.text ?? '')
    const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw
    let oldLine = 0
    let newLine = 0
    let inHunk = false
    for (const rawLine of body.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (hunk !== null) {
        oldLine = Number(hunk[1])
        newLine = Number(hunk[2])
        inHunk = true
        continue
      }
      if (!inHunk) continue
      if (line.startsWith('+')) {
        newSet.add(newLine)
        newLine += 1
      } else if (line.startsWith('-')) {
        oldSet.add(oldLine)
        oldLine += 1
      } else if (line.startsWith('\\')) {
        // A "\ No newline" marker is metadata, not a line.
      } else {
        newSet.add(newLine)
        newLine += 1
        oldSet.add(oldLine)
        oldLine += 1
      }
    }
    reviewedLines.set(newPath, newSet)
    deletedLines.set(oldPath, oldSet)
    if (newSet.size === 0) fileRefs.add(newPath)
    if (renamed) renameOldPaths.add(oldPath)
  }
  return { reviewedLines, deletedLines, fileRefs, renameOldPaths }
}

/**
 * The approved files each frozen rule applies to in this round, replayed from the frozen policy mapping.
 *
 * The policy's approved `ruleBasis` profiles are replayed on the round's real patch paths by the same
 * resolver the review package uses; for a rename those include the old path recorded by the patch, so a
 * rule the approved mapping assigned to that old path stays applicable even when the new path does not
 * match it. The resulting standard keys map to the rule ids and the concrete files each standard hit.
 * Extension heuristics are not used, and a Slice without a valid approved basis gets an empty map so its
 * required rules stay fail-closed gaps.
 * @param options - `{ policy, patchFiles, pluginRoot }`
 * @returns `{ map, known }`; `map` goes from rule id (`code-standard:<key>`) to the Set of changed files
 *   it applies to, and `known` is true only when the approved mapping replayed successfully (an empty
 *   map from a parse failure is never evidence that nothing applies)
 */
function ruleApplicableFilesOf({ policy, patchFiles, pluginRoot = '' }) {
  if (!policyRuleBasisValidOf(policy?.ruleBasis) || !(patchFiles instanceof Set)) {
    return { map: new Map(), known: false }
  }
  const basis = policy.ruleBasis
  const profiles = [
    ...basis.profiles.path.map((rule) => ({ glob: rule.glob, focus: '', standard: rule.standard })),
    ...basis.profiles.ext.map((rule) => ({ glob: rule.glob, focus: '', standard: rule.standard }))
  ]
  try {
    const resolved = resolveProfiles({
      mode: 'review', patchFiles: [...patchFiles], profiles, pluginRoot
    })
    const map = new Map()
    for (const standard of Array.isArray(resolved?.standards) ? resolved.standards : []) {
      const key = typeof standard?.key === 'string' ? standard.key.trim() : ''
      if (key === '') continue
      const files = new Set((Array.isArray(standard.files) ? standard.files : [])
        .map(gradingPathOf)
        .filter((file) => file !== ''))
      map.set(`code-standard:${key}`, files)
    }
    return { map, known: true }
  } catch {
    return { map: new Map(), known: false }
  }
}

/**
 * New-side reviewed code of every changed file, indexed by line and hunk.
 *
 * Conflict matching uses stable, server-verified code facts: each reviewed line carries its hunk
 * number and text, and each hunk keeps the new-side text so a finding's evidence can be checked
 * against the actual candidate code rather than against another Reviewer's prose.
 * @param patchText - decoded patch or patch text of the current check
 * @returns `Map<file, { lines: Map<line, { text, hunk }>, hunks: Map<hunk, string> }>`
 */
function reviewedCodeIndexByFileOf(patchText) {
  const map = new Map()
  const { sections } = decodedPatchSectionsOf(patchText)
  for (const section of sections) {
    const path = gradingPathOf(section?.path)
    if (path === '') continue
    const code = map.get(path) ?? { lines: new Map(), hunks: new Map() }
    const raw = String(section?.text ?? '')
    const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw
    let newLine = 0
    let inHunk = false
    let hunk = 0
    let hunkTexts = []
    const flushHunk = () => {
      if (hunk > 0) code.hunks.set(hunk, hunkTexts.join('\n'))
    }
    for (const rawLine of body.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (header !== null) {
        flushHunk()
        hunk += 1
        hunkTexts = []
        newLine = Number(header[1])
        inHunk = true
        continue
      }
      if (!inHunk) continue
      if (line.startsWith('+')) {
        const text = line.slice(1)
        code.lines.set(newLine, { text, hunk })
        hunkTexts.push(text)
        newLine += 1
      } else if (line.startsWith('-') || line.startsWith('\\')) {
        // Removed lines and the "\ No newline" marker have no new-side text.
      } else {
        const text = line.startsWith(' ') ? line.slice(1) : line
        code.lines.set(newLine, { text, hunk })
        hunkTexts.push(text)
        newLine += 1
      }
    }
    flushHunk()
    map.set(path, code)
  }
  return map
}

/** File-name pattern a shipped language-standard rule applies to; custom standards stay unfiltered. */
const RULE_LANGUAGE_FILES = Object.freeze({
  cpp: /\.(?:c|cc|cpp|cxx|mm|h|hh|hpp|hxx|inl)$/i,
  csharp: /\.cs$/i,
  shader: /\.(?:shader|hlsl|cginc|compute)$/i
})

/**
 * Whether one rule-result evidence item cites a verified line or metadata reference the rule applies to.
 *
 * A line may point at the new side (added/context), the deleted/old side, or a metadata-only file's
 * checked content (read from the snapshot); a file-level item without a line counts only for a pure
 * deletion/rename/metadata change. For a rename the patch records the real old path: the old path has
 * its old-side lines (and, when no hunk was changed, the check snapshot's metadata reference and the
 * parent snapshot's old content), while the new path has only new-side lines (or, for a pure rename,
 * the metadata reference). The two paths never stand in for each other: the file must be one the
 * approved mapping assigned to this rule, and its side must exist for that same path.
 * @param entry - one ruleResults entry
 * @param options - `{ ruleId, ruleFiles, patchPaths, reviewedLines, deletedLines, fileRefs, metadataLines,
 *   renameOldPaths }`
 * @returns the verified files cited by at least one evidence item (empty when none is verifiable)
 */
function ruleEvidenceVerifiedFilesOf(entry, {
  ruleId, ruleFiles, patchPaths, reviewedLines, deletedLines, fileRefs, metadataLines, renameOldPaths
}) {
  const applicable = ruleFiles instanceof Map ? ruleFiles.get(ruleId) : null
  if (!(applicable instanceof Set) || applicable.size === 0) return []
  const known = patchPaths instanceof Set ? patchPaths : new Set()
  const renameOld = renameOldPaths instanceof Set ? renameOldPaths : new Set()
  const evidence = Array.isArray(entry?.evidence) ? entry.evidence : []
  const verified = new Set()
  for (const item of evidence) {
    if (!isPlainObject(item)) continue
    const file = gradingPathOf(item.file)
    if (file === '' || !applicable.has(file) || !known.has(file)) continue
    const side = gradingTextOf(item.side)
    const hasLine = item.line !== undefined && item.line !== null
    if (!hasLine) {
      // A file-level reference is a verified metadata/deletion reference only for a section with no
      // new-side lines (pure deletion, rename or mode-only change). A rename's old path is its own
      // verified rename original, so it also accepts the old/deleted side without naming a line.
      if ((side === '' || side === 'meta' || side === 'metadata') && fileRefs.has(file)) verified.add(file)
      else if ((side === '' || side === 'old' || side === 'deleted' || side === 'meta' || side === 'metadata')
        && renameOld.has(file)) verified.add(file)
      continue
    }
    if (!Number.isInteger(item.line) || item.line < 1) continue
    const line = item.line
    const newSet = reviewedLines.get(file)
    const oldSet = deletedLines.get(file)
    const metaSet = metadataLines.get(file)
    const hasNewLines = newSet instanceof Set && newSet.size > 0
    const metadataOnly = fileRefs.has(file) && !hasNewLines
    const oldOriginal = renameOld.has(file)
    let ok = false
    if (side === 'old' || side === 'deleted') {
      ok = oldSet?.has(line) === true || (oldOriginal && metaSet?.has(line) === true)
    } else if (side === 'new' || side === 'added') {
      ok = newSet?.has(line) === true || (metadataOnly && metaSet?.has(line) === true)
    }
    else if (side === 'meta' || side === 'metadata') ok = metaSet?.has(line) === true
    else if (side === '') {
      // The default points at the new side. Old/metadata lines only count by default when the file has
      // no new-side lines at all (pure deletion or metadata-only change); otherwise a wrong line number
      // could coincide with a deleted line, so an old-side citation needs the explicit side.
      ok = newSet?.has(line) === true
        || (!hasNewLines && (oldSet?.has(line) === true || metaSet?.has(line) === true))
    }
    if (ok) verified.add(file)
  }
  return [...verified]
}

/**
 * The server-verified outcome of one frozen required rule from the Reviewer's structured `ruleResults`.
 *
 * Only an entry naming this exact rule id and frozen version counts; both passed and failed need at
 * least one evidence item the approved mapping assigns to this rule and that the verified check patch
 * really shows (new-side line, old/deleted line, or metadata-only file reference). A bare passed, a prose
 * note, a wrong version, an unmapped file, or a wrong line is not a basis. A passed result alongside a
 * missing or invalid entry for the same rule stays a gap, and a failed result wins only with the same
 * verifiable basis. Entries for other rules or versions are ignored.
 * @param options - `{ rule, entries, basis }`; `basis` carries `ruleFiles`, `changedFiles` and patch lines
 * @returns `{ result, files }`; `result` is `'passed' | 'failed' | ''` (empty means a gap) and `files`
 *   are the concrete files this entry really cited for that result
 */
function ruleVerdictOf({ rule, entries, basis }) {
  if (!Array.isArray(entries) || !isPlainObject(basis)) return { result: '', files: [] }
  const id = gradingTextOf(rule?.id)
  const version = gradingTextOf(rule?.version)
  if (id === '' || version === '') return { result: '', files: [] }
  const matching = entries.filter((entry) => isPlainObject(entry)
    && gradingTextOf(entry.id) === id && gradingTextOf(entry.version) === version)
  if (matching.length === 0) return { result: '', files: [] }
  let passed = false
  let failed = false
  let gap = false
  const passedFiles = new Set()
  const failedFiles = new Set()
  for (const entry of matching) {
    const result = gradingTextOf(entry.result)
    if (result !== 'passed' && result !== 'failed') {
      gap = true
      continue
    }
    const files = ruleEvidenceVerifiedFilesOf(entry, { ...basis, ruleId: id })
    if (files.length === 0) {
      gap = true
      continue
    }
    if (result === 'failed') {
      failed = true
      for (const file of files) failedFiles.add(file)
    } else {
      passed = true
      for (const file of files) passedFiles.add(file)
    }
  }
  if (failed) return { result: 'failed', files: [...failedFiles] }
  if (gap || !passed) return { result: '', files: [...passedFiles] }
  return { result: 'passed', files: [...passedFiles] }
}

/**
 * The coarse language family of one code path; empty for non-code paths.
 * Only used to reject an evidence sentence that cites another changed code file of a different
 * language, which is the mixed-citation case a plain `evidence` string used to smuggle in.
 * @param path - normalised workspace-relative path
 * @returns `'cpp' | 'csharp' | 'shader' | 'js' | 'other-code' | ''`
 */
function languageFamilyOfPath(path) {
  const lower = String(path ?? '').toLowerCase()
  if (/\.(?:c|cc|cpp|cxx|mm|h|hh|hpp|hxx|inl)$/.test(lower)) return 'cpp'
  if (/\.cs$/.test(lower)) return 'csharp'
  if (/\.(?:shader|hlsl|cginc|compute)$/.test(lower)) return 'shader'
  if (/\.(?:js|mjs|cjs|jsx|ts|tsx)$/.test(lower)) return 'js'
  if (/\.(?:py|rb|go|rs|java|kt|swift|lua|sh)$/.test(lower)) return 'other-code'
  return ''
}

/**
 * Characters that keep a path citation inside a longer path token rather than at a real boundary.
 *
 * ASCII path characters are joined by Unicode letters, digits and combining marks as well, so a
 * non-ASCII suffix or prefix (`src/桥接.cs备份.cs`, `的src/桥接.cs`) is part of a longer token rather
 * than a separate citation of the shorter real path.
 */
const EVIDENCE_PATH_JOINER = /[A-Za-z0-9_./\\\-\p{L}\p{N}\p{M}]/u

/**
 * The complete Unicode code point that ends exactly before one UTF-16 index.
 *
 * A path boundary has to be judged against a full character, not a single UTF-16 unit: the two halves
 * of an astral character (for example U+20000) read separately are not letters any more, which would
 * make a path embedded in an extended-Chinese token look like a real citation.
 * @param evidence - evidence text
 * @param index - UTF-16 index just after the character to read
 * @returns the full code point, or '' at the start
 */
function evidenceCodePointBefore(evidence, index) {
  if (index <= 0) return ''
  if (index >= 2) {
    const low = evidence.charCodeAt(index - 1)
    const high = evidence.charCodeAt(index - 2)
    if (low >= 0xDC00 && low <= 0xDFFF && high >= 0xD800 && high <= 0xDBFF) {
      return evidence.slice(index - 2, index)
    }
  }
  return evidence.slice(index - 1, index)
}

/**
 * The complete Unicode code point that starts exactly at one UTF-16 index.
 * @param evidence - evidence text
 * @param index - UTF-16 index of the character start
 * @returns the full code point, or '' at the end
 */
function evidenceCodePointAt(evidence, index) {
  if (index < 0 || index >= evidence.length) return ''
  const code = evidence.codePointAt(index)
  return code === undefined ? '' : String.fromCodePoint(code)
}

/**
 * The earliest legal relative-path prefix start directly before one occurrence of a real path.
 *
 * A leading `./` (or a chain of them) is the same relative path, but the prefix itself must sit at a
 * real boundary: `./src/a.cs` counts, while `foo/./src/a.cs` and `x./src/a.cs` do not. The returned
 * position is the path occurrence itself when no such legal prefix exists.
 * @param evidence - finding evidence text
 * @param index - index of the real path occurrence
 * @returns start index including any legal leading `./` chain
 */
function relativePrefixStartOf(evidence, index) {
  let start = index
  let best = index
  while (start >= 2 && evidence.slice(start - 2, start) === './') {
    start -= 2
    if (start === 0 || !EVIDENCE_PATH_JOINER.test(evidenceCodePointBefore(evidence, start))) best = start
  }
  return best
}

/**
 * Whether an evidence text names one real path with a boundary on both sides.
 *
 * The check is literal against the concrete path the server knows (never a generic token scanner), so
 * a non-ASCII file name such as `src/桥接.cs` is found exactly like an ASCII one. A path embedded in a
 * longer path (`foo/src/a.cs`, `src/a.cs.bak`) is not a citation of the shorter real path.
 * @param evidence - finding evidence text
 * @param path - one real changed file path (normalised)
 * @returns true when the text contains that exact path at boundaries
 */
function evidenceCitesPathOf(evidence, path) {
  if (typeof evidence !== 'string' || evidence === '' || path === '') return false
  let from = 0
  for (;;) {
    const index = evidence.indexOf(path, from)
    if (index < 0) return false
    const start = relativePrefixStartOf(evidence, index)
    const end = index + path.length
    const beforeOk = start === 0 || !EVIDENCE_PATH_JOINER.test(evidenceCodePointBefore(evidence, start))
    const afterOk = end >= evidence.length || !EVIDENCE_PATH_JOINER.test(evidenceCodePointAt(evidence, end))
    if (beforeOk && afterOk) return true
    from = index + 1
  }
}

/**
 * Whether a finding's free-text evidence substitutes a changed file of another language for its own.
 *
 * This is a deterministic path/language check, not a semantic reading of the evidence. A finding whose
 * own verified location is the main citation may also name another changed file as corroboration; that
 * does not remove its current original. Only when the evidence names changed files but never the
 * finding's own file, and at least one of those is a changed code file of another language, has it
 * stepped outside its own location ("wrong citation in place of the main one").
 * @param evidence - the finding's evidence text
 * @param file - the finding's normalised file path
 * @param changedFiles - the round's changed files
 * @returns true when the evidence only cites other changed cross-language files as its basis
 */
function evidenceSubstitutesOtherLanguageChangedFileOf(evidence, file, changedFiles) {
  if (!(changedFiles instanceof Set) || typeof evidence !== 'string' || evidence === '') return false
  const own = languageFamilyOfPath(file)
  if (own === '') return false
  // The finding's own real path is the main citation: naming another changed file beside it is only
  // corroboration. Non-ASCII paths are matched literally, not through an ASCII-only token expression.
  if (evidenceCitesPathOf(evidence, file)) return false
  for (const path of changedFiles) {
    if (path === file || !evidenceCitesPathOf(evidence, path)) continue
    const other = languageFamilyOfPath(path)
    if (other !== '' && other !== own) return true
  }
  return false
}

/**
 * Whether one finding names a verifiable location in this round's reviewed patch.
 *
 * The finding's `file` has to be a changed file and its `line` has to be a line the patch really shows
 * for that file (new side, deleted/old side, or the checked content of a metadata-only file); a finding
 * without a line counts only as a file-level metadata/deletion reference. Free-text evidence is checked
 * for presence only - the server does not try to prove its meaning, so a wrong line or a finding with
 * only prose gets no current original instead of becoming a hard item.
 * @param finding - one finding object from the review result
 * @param basis - `{ changedFiles, reviewedLines, deletedLines, metadataLines, fileRefs }`
 * @returns true when the finding points at a reviewed location
 */
function findingLocationVerifiedOf(finding, basis) {
  if (!isPlainObject(finding) || !isPlainObject(basis)) return false
  const file = gradingPathOf(finding.file)
  if (file === '' || !(basis.changedFiles instanceof Set) || !basis.changedFiles.has(file)) return false
  if (gradingTextOf(finding.evidence) === '') return false
  if (evidenceSubstitutesOtherLanguageChangedFileOf(finding.evidence, file, basis.changedFiles)) return false
  const line = finding.line
  if (line === undefined || line === null) {
    return basis.fileRefs instanceof Set && basis.fileRefs.has(file)
  }
  if (!Number.isInteger(line) || line < 1) return false
  const newSet = basis.reviewedLines?.get(file)
  if (newSet?.has(line) === true) return true
  // Old/deleted or metadata lines are the default only for a file with no new-side lines (pure deletion
  // or metadata-only change); for a modified file the finding has to point at the reviewed new side.
  if (newSet instanceof Set && newSet.size > 0) return false
  return basis.deletedLines?.get(file)?.has(line) === true
    || basis.metadataLines?.get(file)?.has(line) === true
}

/**
 * The verified check patch of this round, as the verifiable original a finding or rule result binds to.
 *
 * The receipt fingerprint of the review result only proves which file came back; it is not evidence for
 * any single finding. The archived check patch of this very check is read through the shared anchored
 * reader (commit and digest verified), yielding the changed files, the new-side and old-side lines, the
 * metadata-only files and (for those files) their checked line numbers. Rule applicability comes from
 * the approved policy mapping. A finding or rule with no verified location gets no current original.
 * @param options - `{ moduleDir, slice, sliceId, check, candidate, partId, round, pluginRoot }`
 * @returns `{ checkOriginal, changedFiles, patchPaths, reviewedLines, deletedLines, fileRefs, renameOldPaths,
 *   metadataLines, ruleFiles }` or null for an old-protocol Slice
 */
async function deliveryGradingBasisOf({
  moduleDir, slice, sliceId, check, candidate, partId, round, pluginRoot = ''
}) {
  if (!isTeamDelivery(slice) || !isPlainObject(check) || !Number.isInteger(check.n)) return null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const index = checks.findIndex((item) => item?.n === check.n)
  let readRecord
  try {
    readRecord = await readCheckRecord({
      sliceDir: sliceDirOf(moduleDir, sliceId), check, index: index < 0 ? checks.length - 1 : index,
      sliceId, status: slice.status
    })
  } catch (error) {
    fail(`这一轮审查依据的第 ${check.n} 次检查记录读不出来（${reasonOf(error)}）：先核对检查记录，不能拿收件指纹充当 finding 的依据`)
  }
  const view = checkViewOf(slice, check, readRecord.record)
  const patch = await readCheckPatch(view, {
    sliceId, status: slice.status, checkFilePath: readRecord.path
  })
  if (patch.reason !== null || !isPlainObject(patch.patchStats)) {
    fail(`这一轮审查依据的第 ${check.n} 次检查补丁读不出来（${patch.reason ?? '没有可用的 patch'}）：`
      + '先核对检查记录，不能拿收件指纹充当 finding 的依据')
  }
  const sha12 = gradingTextOf(check.patchSha256).slice(0, 12)
  if (sha12 === '') {
    fail(`第 ${check.n} 次检查没有记下 patch 指纹，不能把 finding 绑定到可核原件`)
  }
  // The decoded paths of the same verified patch feed the finding basis, the approved mapping replay
  // and the receipt grading, so a quoted escaped name is one identity on both sides.
  const patchRaw = patch.patchText !== ''
    ? patch.patchText
    : Buffer.from(patch.decoded ?? '', 'utf8').toString('latin1')
  const patchBody = patchRaw
  const decodedPaths = decodedPatchPathsOf(patchRaw)
  const changedFiles = new Set(decodedPaths.files.map(gradingPathOf).filter((path) => path !== ''))
  const { reviewedLines, deletedLines, fileRefs, renameOldPaths } = patchBasisOf(patchRaw)
  // The same trusted `rename from` metadata also names every renamed old path for the approved mapping
  // replay; the receipt sides and the freeze/display sides must not disagree about which paths changed.
  for (const pair of decodedPaths.renames) {
    const normalized = gradingPathOf(pair.from)
    if (normalized !== '') renameOldPaths.add(normalized)
  }
  // A metadata-only file (pure rename/mode change) has no hunk lines; its checked content gives the
  // verified line numbers a line citation may use. A pure deletion has no checked file; its removed
  // lines stay in `deletedLines` and a file-level reference is allowed through `fileRefs`.
  const metadataLines = new Map()
  if (fileRefs.size > 0 || renameOldPaths.size > 0) {
    const gitDir = snapshotDir(moduleDir, slice.workspace)
    for (const file of fileRefs) {
      let content = null
      try {
        content = await readSnapshotFile(gitDir, check.commit, file)
      } catch {
        content = null
      }
      if (typeof content !== 'string') continue
      const body = content.endsWith('\n') ? content.slice(0, -1) : content
      const count = body === '' ? 0 : body.split('\n').length
      const lines = new Set()
      for (let line = 1; line <= count; line += 1) lines.add(line)
      metadataLines.set(file, lines)
    }
    // A rename's old path is its own verified rename original: its content comes from the baseline the
    // cumulative check patch started from, never from the new file at the same path. This gives old-side
    // line citations their checked old content without letting old and new paths borrow each other's lines.
    if (renameOldPaths.size > 0) {
      // The archived check patch is the cumulative slice diff from the baseline to this check, so a
      // rename's old side is the baseline content (not the previous check's content). Fall back to the
      // previous check only for an old record that never wrote a baseline.
      const baseline = typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base.trim() : ''
      const previous = index > 0 ? checks[index - 1] : null
      const parentCommit = baseline !== ''
        ? baseline
        : (typeof previous?.commit === 'string' ? previous.commit : '')
      if (parentCommit !== '') {
        for (const file of renameOldPaths) {
          if (metadataLines.has(file)) continue
          let content = null
          try {
            content = await readSnapshotFile(gitDir, parentCommit, file)
          } catch {
            content = null
          }
          if (typeof content !== 'string') continue
          const body = content.endsWith('\n') ? content.slice(0, -1) : content
          const count = body === '' ? 0 : body.split('\n').length
          const lines = new Set()
          for (let line = 1; line <= count; line += 1) lines.add(line)
          metadataLines.set(file, lines)
        }
      }
    }
  }
  const policy = deliveryPolicyOf(slice)
  const patchPaths = new Set([...changedFiles, ...renameOldPaths])
  const applicability = ruleApplicableFilesOf({ policy, patchFiles: patchPaths, pluginRoot })
  const ruleFiles = applicability.map
  // Targeted confirmation of an old rule failure whose file is back at the baseline: only the trusted
  // current frozen snapshot (the passed candidate's checked commit) and a verified baseline commit may
  // prove the old failure condition is gone. Both commits are verified and their tree objects are
  // compared blob-by-blob through `blobIdInTree`; the three cases (`ok`, absent, unreadable) are kept
  // apart so two unreadable objects or two different missing objects can never look "equal". The work
  // tree is never read; a file still in the checked diff, with unreadable or mismatching originals,
  // stays unresolved.
  const baselineCommit = typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base.trim() : ''
  const candidateSnapshot = gradingTextOf(candidate?.snapshotId)
  const baselineRestored = new Map()
  const ruleFilesToCheck = new Set()
  for (const oldReview of Array.isArray(slice?.reviews) ? slice.reviews : []) {
    for (const group of Array.isArray(oldReview?.grading?.groups) ? oldReview.grading.groups : []) {
      for (const member of Array.isArray(group?.members) ? group.members : []) {
        if (!gradingTextOf(member?.findingId).startsWith('fact:rule:')) continue
        for (const file of [
          ...(Array.isArray(member?.files) ? member.files : []),
          ...(Array.isArray(member?.applicableFiles) ? member.applicableFiles : [])
        ]) {
          const normalized = gradingPathOf(file)
          if (normalized !== '') ruleFilesToCheck.add(normalized)
        }
      }
    }
  }
  if (ruleFilesToCheck.size > 0) {
    const gitDir = snapshotDir(moduleDir, slice.workspace)
    const candidateVerified = candidateSnapshot !== '' && candidateSnapshot === gradingTextOf(check.commit)
      ? await verifySnapshotCommit(gitDir, candidateSnapshot).catch(() => ({ ok: false }))
      : { ok: false }
    const baselineVerified = baselineCommit !== ''
      ? await verifySnapshotCommit(gitDir, baselineCommit).catch(() => ({ ok: false }))
      : { ok: false }
    const candidateTree = candidateVerified.ok === true ? candidateVerified.tree : ''
    const baselineTree = baselineVerified.ok === true ? baselineVerified.tree : ''
    for (const file of ruleFilesToCheck) {
      let restored = false
      if (candidateTree !== '' && baselineTree !== '' && !patchPaths.has(file)) {
        const [snapshotBlob, baselineBlob] = await Promise.all([
          blobIdInTree(gitDir, candidateTree, file).catch(() => ({ ok: false })),
          blobIdInTree(gitDir, baselineTree, file).catch(() => ({ ok: false }))
        ])
        if (snapshotBlob.ok === true && baselineBlob.ok === true) {
          const snapshotAbsent = snapshotBlob.missing === true
          const baselineAbsent = baselineBlob.missing === true
          restored = (snapshotAbsent && baselineAbsent)
            || (!snapshotAbsent && !baselineAbsent
              && typeof snapshotBlob.blob === 'string' && snapshotBlob.blob !== ''
              && snapshotBlob.blob === baselineBlob.blob)
        }
      }
      baselineRestored.set(file, restored)
    }
  }
  return {
    checkOriginal: {
      ref: `check:${check.n}`,
      kind: 'check',
      sha12,
      candidateId: gradingTextOf(candidate?.candidateId),
      snapshotId: gradingTextOf(candidate?.snapshotId),
      check: check.n,
      commit: gradingTextOf(check.commit),
      part: partId,
      round
    },
    changedFiles,
    patchPaths,
    reviewedLines,
    deletedLines,
    fileRefs,
    renameOldPaths,
    metadataLines,
    ruleFiles,
    ruleApplicableKnown: applicability.known === true,
    baselineRestored,
    codeIndex: reviewedCodeIndexByFileOf(patchBody)
  }
}

/**
 * The failure lines of the current check as the module published them: the check's own failures plus
 * the failures later registered for it by `evidence-add`. Both are real failures of this check and are
 * kept; a stop placeholder is still filtered by the grading rules when the check was really stopped.
 * @param check - the last published check entry of the module
 * @returns the failure lines
 */
function gradingFailureLinesOf(check) {
  const lines = []
  for (const raw of [check?.failures, check?.evidenceFailures]) {
    for (const line of Array.isArray(raw) ? raw : []) {
      const text = gradingTextOf(line)
      if (text !== '') lines.push(text)
    }
  }
  return lines
}

/**
 * The frozen required rules that are not applicable in this round because the replayed approved mapping
 * hits nothing in the checked diff.
 *
 * This is the "zero applicable" case of a frozen rule requirement: reporting it as a missing rule would
 * lock the delivery forever, and reporting it as passed would invent a verification. It is only
 * recognised with positive proof: the rule is bound at its exact frozen version by the approved
 * ruleBasis, the mapping replay succeeded, and the current checked diff hits zero files for it. When
 * the old rounds recorded a failure or gap for the rule, every one of those old files additionally has
 * to be proven back at the baseline. When the mapping could not be replayed, the rule is not bound by
 * the approved basis, or any current changed file (including either side of a rename) still matches the
 * rule, it stays a current-round requirement. The requirement itself is never removed or counted as
 * passed.
 * @param options - `{ slice, partId, round, policy, ruleFiles, applicabilityKnown, baselineRestored }`
 * @returns the rule ids that are not applicable in this round (not persisted, not a pass)
 */
function notApplicableRulesOf({
  slice, partId, round, policy, ruleFiles, applicabilityKnown, baselineRestored
}) {
  const notApplicable = new Set()
  if (applicabilityKnown !== true || !(ruleFiles instanceof Map)) return notApplicable
  const basis = isPlainObject(policy?.ruleBasis) ? policy.ruleBasis : null
  const basisVersions = new Map()
  for (const item of Array.isArray(basis?.standards) ? basis.standards : []) {
    if (!isPlainObject(item)) continue
    const key = gradingTextOf(item.key)
    const version = gradingTextOf(item.version)
    if (key !== '' && version !== '') basisVersions.set(key, version)
  }
  // Every old hard/missing rule failure or gap of an earlier round, grouped by the rule it names: each
  // recorded failure file has to be proven restored before a zero-hit replay may clear it.
  const oldFailures = new Map()
  const rememberOld = (ruleId, member) => {
    const oldFiles = [...(Array.isArray(member.files) ? member.files : []),
      ...(Array.isArray(member.applicableFiles) ? member.applicableFiles : [])]
      .map(gradingPathOf).filter((file) => file !== '')
    const list = oldFailures.get(ruleId) ?? []
    list.push({ oldVersion: gradingTextOf(member.ruleVersion), oldFiles })
    oldFailures.set(ruleId, list)
  }
  for (const oldReview of Array.isArray(slice?.reviews) ? slice.reviews : []) {
    if (!isPlainObject(oldReview) || oldReview.part !== partId || oldReview.invalidated === true
      || oldReview.skipped === true || oldReview.ingestedAt == null || oldReview.ingestedAt === undefined) continue
    if (!Number.isInteger(oldReview.round) || !Number.isInteger(round) || oldReview.round >= round) continue
    for (const group of Array.isArray(oldReview.grading?.groups) ? oldReview.grading.groups : []) {
      if (!['hard', 'missing'].includes(gradingTextOf(group?.classification))) continue
      for (const member of Array.isArray(group?.members) ? group.members : []) {
        if (!isPlainObject(member)) continue
        const findingId = gradingTextOf(member.findingId)
        if (!findingId.startsWith('fact:rule:')) continue
        const ruleId = gradingTextOf(member.ruleId) || findingId.slice('fact:rule:'.length)
        if (ruleId !== '') rememberOld(ruleId, member)
      }
    }
  }
  for (const rule of Array.isArray(policy?.requirements?.rules) ? policy.requirements.rules : []) {
    if (!isPlainObject(rule)) continue
    const ruleId = gradingTextOf(rule.id)
    const version = gradingTextOf(rule.version)
    if (ruleId === '' || version === '') continue
    // Unknown mapping: only the exact key/version the frozen approved basis recorded can be judged
    // against the replayed mapping. A rule the basis never bound stays a fail-closed current requirement.
    const key = ruleKeyOf(ruleId)
    if (key === '' || basisVersions.get(key) !== version) continue
    // Any current changed file the replayed mapping assigns to this rule (either side of a rename is in
    // the patch paths) keeps it a current requirement.
    const currentApplicable = ruleFiles.get(ruleId)
    if (currentApplicable instanceof Set && currentApplicable.size > 0) continue
    const failures = oldFailures.get(ruleId) ?? []
    if (failures.length === 0) {
      // No old failure facts: the replayed approved mapping successfully hit zero current files.
      notApplicable.add(ruleId)
      continue
    }
    if (!failures.every((item) => item.oldVersion === version && item.oldFiles.length > 0
      && item.oldFiles.every((file) => baselineRestored.get(file) === true))) continue
    notApplicable.add(ruleId)
  }
  return notApplicable
}


/** The frozen budget object of one delivery slice, or an empty object. */
function v2PolicyBudgetOf(slice) {
  const policy = deliveryPolicyOf(slice)
  return isPlainObject(policy?.budget) ? policy.budget : {}
}

/**
 * How many V2 repair rounds the frozen policy still leaves for this part.
 *
 * The frozen policy's `fixRounds` is the allowance; the configuration value is only a fallback for an
 * old policy record that predates it. Rounds the user explicitly added to this part through `resolve`
 * count on top, exactly as `gradingAllowedOutcomesOf` judges the ordinary groups. The old per-mode A/B/C
 * allowance and the expert fallback are never consulted here.
 * @param options - `{ slice, partId, config }`
 * @returns remaining rounds; zero or less means no regular fix round may open
 */
function v2FixRoundRoomOf({ slice, partId, config = null }) {
  if (!isTeamDelivery(slice)) return 0
  const budget = v2PolicyBudgetOf(slice)
  const configBudget = isPlainObject(config?.budget) ? config.budget : {}
  const base = Number.isInteger(budget.fixRounds) ? budget.fixRounds
    : (Number.isInteger(configBudget.fixRounds) ? configBudget.fixRounds : DEFAULT_BUDGET.fixRounds)
  const extra = isPlainObject(slice?.budgetExtra) && isPlainObject(slice.budgetExtra[partId])
    && Number.isInteger(slice.budgetExtra[partId].fixRounds) ? slice.budgetExtra[partId].fixRounds : 0
  const usage = usageOf(slice, partId)
  const used = (Number.isInteger(usage.fixRounds) ? usage.fixRounds : 0)
    + (Number.isInteger(usage.expertFixes) ? usage.expertFixes : 0)
  return base + extra - used
}

/**
 * How many formal dispatches the V2 slice still has room for.
 *
 * A slice whose dispatches are accounted by the delivery ledger counts reserved and spent attempts
 * together, so an unknown start keeps its reservation and the last slot is never treated as free. The
 * isolated older pilot (no formal channel selection, no external registration) keeps its old per-Slice
 * dispatch counter. No mode allowance is involved.
 * @param options - `{ slice, config, partId, pilot }`; `pilot` names an external dispatch the caller is
 *   about to register through the V2 ledger even before its first attempt exists
 * @returns remaining dispatches; zero or less means no new formal dispatch may open
 */
function v2DispatchRoomOf({ slice, config = null, partId, pilot = false }) {
  if (!isTeamDelivery(slice)) return 0
  if (v2DispatchAccounted(slice, { pilot })) {
    try {
      return attemptBudgetOf(slice).left
    } catch {
      return 0
    }
  }
  const budget = v2PolicyBudgetOf(slice)
  const configBudget = isPlainObject(config?.budget) ? config.budget : {}
  const base = Number.isInteger(budget.dispatches) ? budget.dispatches
    : (Number.isInteger(configBudget.dispatches) ? configBudget.dispatches : DEFAULT_BUDGET.dispatches)
  const extra = isPlainObject(slice?.budgetExtra) && isPlainObject(slice.budgetExtra[partId])
    && Number.isInteger(slice.budgetExtra[partId].dispatches) ? slice.budgetExtra[partId].dispatches : 0
  return base + extra - usageOf(slice, partId).dispatches
}

/**
 * The zero-write refusal of a formal V2 re-dispatch whose frozen delivery ledger has no room left.
 *
 * The current in-flight round stays `reviewing`, and its original task book, dispatch identity, watch
 * and result path stay usable so the original dispatch can still be received. Only a host-proven
 * `not-started` cancel can release the reservation and let the same round be re-dispatched. The same
 * answer is returned by the early read-only pre-check and by the final check before signing a new book,
 * so both places promise exactly what they refuse.
 * @param options - `{ sliceId, record, docWarning }`; `record` is the in-flight review record
 * @returns the refusal result handed back to the Lead
 */
function v2RedispatchBudgetRefusalOf({ sliceId, record, docWarning = null }) {
  const reason = `${sliceId} 这一段的派发额度已经用完，不能重新派发第 ${String(record?.round ?? '')} 轮审查；`
    + '当前这一轮仍是审查中，原派发和任务书保持有效，可以继续收件；'
    + '如果宿主证实某个未启动的尝试没有启动，用 delivery-attempt cancel 释放预占后再重派。'
  return {
    ok: false,
    needsUser: true,
    action: 'review-render',
    sliceId,
    kind: 'budget',
    reason,
    handoff: null,
    text: withDocWarning(`${reason}\n没有重新派发、没有写停因，也没有改旧任务书、旧记录或旧 watch。`, docWarning)
  }
}

/**
 * How many independent arbitrations the frozen policy allows for one part.
 *
 * The frozen policy's `arbitrations` is authoritative when it carries one; a V2 policy record without
 * the optional cap has no independent-arbitration allowance at all (zero), never the old per-mode or
 * one-per-part fallback. A cap of zero means no arbitration at all.
 * @param slice - one Slice record of the module document
 * @returns the non-negative cap
 */
function v2ArbitrationCapOf(slice) {
  if (!isTeamDelivery(slice)) return 1
  const budget = v2PolicyBudgetOf(slice)
  return Number.isInteger(budget.arbitrations) && budget.arbitrations >= 0 ? budget.arbitrations : 0
}

/**
 * The ordinary-group outcomes the server still allows for this round, or null for the default three.
 *
 * The frozen policy's repair rounds (plus any rounds the user explicitly added for this part) and the
 * remaining V2 dispatch allowance together bound how many fix promises can still be honoured. Once no
 * repair round or formal dispatch is left, `fix` leaves the allowed set; the allowed options of a group
 * are part of the evidence version, so the stored version moves with them and a batch built while `fix`
 * was still allowed is refused as stale. Nothing here chooses for a group: the round stays open until
 * the Lead submits one complete batch.
 * @param options - `{ slice, partId, config }`; `partId` is the active part key
 * @returns `['accept', 'backlog']` when no repair round/dispatch is left, otherwise null
 */
function gradingAllowedOutcomesOf({ slice, partId, config = null }) {
  if (!isTeamDelivery(slice)) return null
  if (v2FixRoundRoomOf({ slice, partId, config }) > 0 && v2DispatchRoomOf({ slice, config, partId }) > 0) {
    return null
  }
  return ['accept', 'backlog']
}

/** Whether one built-in Reviewer attempt belongs to the same signed task book and round. */
function reviewAttemptBelongsToBookOf(attempt, {
  selectedAttempt = null, sliceId, stage, partId, round, generation, bookSha12, bookPathKey, policyId
} = {}) {
  if (!isPlainObject(attempt)) return false
  if (selectedAttempt !== null && gradingTextOf(attempt.attemptId) === gradingTextOf(selectedAttempt.attemptId)) {
    return false
  }
  if (gradingTextOf(attempt.channel) === EXTERNAL_CHANNEL) return false
  if (gradingTextOf(attempt.role) !== 'reviewer') return false
  if (gradingTextOf(attempt.stage) !== gradingTextOf(stage)) return false
  if (gradingTextOf(attempt.part) !== gradingTextOf(partId)) return false
  if ((Number.isInteger(attempt.round) ? attempt.round : null) !== (Number.isInteger(round) ? round : null)) return false
  if (gradingTextOf(attempt.sliceId) !== '' && gradingTextOf(attempt.sliceId) !== sliceId) return false
  if (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== generation) return false
  if (bookSha12 === '' || gradingTextOf(attempt.taskBookSha12).toLowerCase() !== bookSha12) return false
  const attemptPathKey = pathKey(gradingTextOf(attempt.taskBookPath))
  if (bookPathKey !== '' && attemptPathKey !== '' && attemptPathKey !== bookPathKey) return false
  if (policyId !== '' && gradingTextOf(attempt.policyId) !== ''
    && gradingTextOf(attempt.policyId) !== policyId) {
    return false
  }
  return true
}

/** An explicit cancellation/replacement ends an attempt; an unfinished reservation keeps it open. */
function reviewAttemptStillOpenOf(attempt) {
  if (!isPlainObject(attempt)) return false
  const status = gradingTextOf(attempt.status)
  if (status === 'cancelled' || status === 'replaced') return false
  if (status === 'received') return !isPlainObject(attempt.result)
  return true
}

/**
 * Same-round Reviewer attempts under the current signed task book, split into unfinished work and
 * completed originals of a different read-only task.
 * @param options - `{ slice, selectedAttempt, sliceId, stage, partId, round, generation, bookSha12,
 *   bookPath, policyId }`
 * @returns `{ open, completed }`
 */
function reviewPeerStateOf({
  slice, selectedAttempt = null, sliceId, stage, partId, round, generation, bookSha12, bookPath, policyId
}) {
  const base = {
    selectedAttempt,
    sliceId,
    stage,
    partId,
    round,
    generation,
    bookSha12: gradingTextOf(bookSha12).toLowerCase(),
    bookPathKey: pathKey(gradingTextOf(bookPath)),
    policyId: gradingTextOf(policyId)
  }
  const open = []
  const completed = []
  for (const attempt of Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []) {
    if (!reviewAttemptBelongsToBookOf(attempt, base)) continue
    if (reviewAttemptStillOpenOf(attempt)) {
      open.push(attempt)
      continue
    }
    if (gradingTextOf(attempt.status) !== 'received' || !isPlainObject(attempt.result)) continue
    if (selectedAttempt !== null && gradingTextOf(attempt.taskId) === gradingTextOf(selectedAttempt.taskId)) continue
    completed.push(attempt)
  }
  return { open, completed }
}

/** Short label of one peer attempt for user-visible messages and fact details. */
function reviewAttemptLabelOf(attempt) {
  return `任务 ${gradingTextOf(attempt?.taskId) || '没写'} / 尝试 ${gradingTextOf(attempt?.attemptId) || '没写'}`
}

/** The binding the write guard needs to recheck open same-round work and the selected attempt. */
function reviewPeerBindingOf({
  selectedAttempt, selectedPath, selectedSha256, sliceId, stage, partId, round, generation,
  bookSha12, bookPath, policyId
}) {
  if (!isPlainObject(selectedAttempt)) return null
  const book = gradingTextOf(bookSha12).toLowerCase()
  if (book === '') return null
  return {
    selectedAttempt,
    selectedAttemptId: gradingTextOf(selectedAttempt.attemptId),
    selectedPath: gradingTextOf(selectedPath) || gradingTextOf(selectedAttempt.result?.path),
    selectedSha256: gradingTextOf(selectedSha256 || selectedAttempt.result?.sha256).toLowerCase(),
    sliceId,
    stage,
    partId,
    round,
    generation,
    bookSha12: book,
    bookPath,
    policyId: gradingTextOf(policyId)
  }
}

/** A structured side of one conflict, kept with full original location, fingerprint and claim. */
function conflictSideOf({ role, attemptId, taskId, ref, path, sha256, sha12, conclusion, finding }) {
  const failure = isPlainObject(finding?.failureCondition) ? finding.failureCondition : {}
  return {
    role,
    attemptId: gradingTextOf(attemptId),
    taskId: gradingTextOf(taskId),
    ref: gradingTextOf(ref),
    path: gradingTextOf(path),
    sha256: gradingTextOf(sha256).toLowerCase(),
    sha12: gradingTextOf(sha12).toLowerCase(),
    conclusion: gradingTextOf(conclusion),
    evidence: gradingTextOf(finding?.evidence),
    issue: gradingTextOf(finding?.issue),
    impact: gradingTextOf(finding?.impact),
    triggerPath: gradingTextOf(finding?.triggerPath),
    failureCondition: {
      when: gradingTextOf(failure.when),
      actual: gradingTextOf(failure.actual),
      expected: gradingTextOf(failure.expected)
    },
    entry: gradingTextOf(finding?.entry),
    reachability: gradingTextOf(finding?.reachability),
    file: gradingPathOf(finding?.file),
    line: Number.isInteger(finding?.line) ? finding.line : null
  }
}

/**
 * Build the server-verified grading context one V2 review receipt earns from the other received
 * Reviewer originals of the same part, round, issued task book, candidate and check.
 *
 * Every peer original is fully validated and graded by the same server classifier as the primary
 * finding. A conflict is accepted only when two complete claims meet on a stable reviewed hunk and
 * real entrance, cite two different actual pieces of reviewed code, state opposite reachability, and
 * the server classification changes delivery (reachable side hard, unreachable side only lead). The
 * highest hard facts and missing proofs of either side, rule results and unverified items are kept as
 * server facts, so selecting either original as primary cannot swallow the other side. Ambiguous
 * originals stop the receipt explicitly; tampered or stale ones fail closed. The returned guards are
 * re-read inside the write lock before any receipt is published; for a same-book formal V2 double the
 * common signed task book's whole-file digest and issued identity are part of that last recheck.
 * @param options - `{ module, slice, sliceId, partId, round, stage, selectedAttempt, primaryPath,
 *   primarySha256, findings, primarySha12, reviewBook, basis, candidate, policy, check, peerAttempts,
 *   expectedPrevious, checklistSize }`
 * @returns side/conflict context, or null when there is no other same-book received original
 */
async function reviewConflictContextOf({
  module, slice, sliceId, partId, round, stage, selectedAttempt, primaryPath, primarySha256, findings,
  primarySha12, reviewBook, basis, candidate, policy, check, peerAttempts = null,
  expectedPrevious = [], checklistSize = null, adviceRecord = null, previousExpectation = null
}) {
  if (!isTeamDelivery(slice) || !isPlainObject(selectedAttempt) || !isPlainObject(reviewBook)) return null
  const selectedBook = gradingTextOf(selectedAttempt.taskBookSha12).toLowerCase()
  const currentBook = gradingTextOf(reviewBook.sha12).toLowerCase()
  if (selectedBook === '' || currentBook === '' || selectedBook !== currentBook) return null
  if (!isPlainObject(candidate) || !isPlainObject(policy) || !isPlainObject(check) || !Number.isInteger(check.n)) return null
  if (!isPlainObject(basis) || !isPlainObject(basis.checkOriginal) || !(basis.changedFiles instanceof Set)) return null
  if (!isPlainObject(adviceRecord)) {
    fail(`这一轮缺少登记在案的审查签发记录，不能核对另一份原件 ${String(gradingTextOf(selectedAttempt.attemptId))} 的签发版`)
  }
  const selectedPathKey = pathKey(gradingTextOf(selectedAttempt.taskBookPath))
  const selectedResultSha256 = gradingTextOf(selectedAttempt.result?.sha256).toLowerCase()
  if (selectedResultSha256 === '' || selectedResultSha256 !== primarySha256) return null
  const generation = planGenerationOf(module)
  const scope = { sliceId, planGeneration: generation }
  const attempts = Array.isArray(peerAttempts)
    ? peerAttempts
    : reviewPeerStateOf({
      slice,
      selectedAttempt,
      sliceId,
      stage,
      partId,
      round,
      generation,
      bookSha12: selectedBook,
      bookPath: reviewBook.path,
      policyId: policy.policyId
    }).completed
  if (attempts.length === 0) return null
  if (!hasTrustedStart(selectedAttempt, scope)) {
    fail(`主审查尝试 ${gradingTextOf(selectedAttempt.attemptId)} 没有宿主可信启动记录：`
      + '这一轮不能把同轮的另一份原件当成受控的相反结论来源；先核对启动记录')
  }
  const reviewRef = gradingReviewRefOf(partId, round)
  const originalBase = {
    kind: 'review',
    candidateId: gradingTextOf(candidate.candidateId),
    snapshotId: gradingTextOf(candidate.snapshotId),
    check: check.n,
    commit: gradingTextOf(check.commit),
    part: partId,
    round
  }
  const secondaries = []
  const secondaryAttempts = []
  for (const attempt of attempts) {
    if (!isPlainObject(attempt) || gradingTextOf(attempt.channel) === EXTERNAL_CHANNEL
      || gradingTextOf(attempt.role) !== 'reviewer'
      || gradingTextOf(attempt.status) !== 'received' || !isPlainObject(attempt.result)) {
      continue
    }
    if (gradingTextOf(attempt.stage) !== gradingTextOf(stage)
      || gradingTextOf(attempt.part) !== gradingTextOf(partId)
      || (Number.isInteger(attempt.round) ? attempt.round : null) !== (Number.isInteger(round) ? round : null)
      || gradingTextOf(attempt.taskBookSha12).toLowerCase() !== selectedBook
      || (gradingTextOf(attempt.sliceId) !== '' && gradingTextOf(attempt.sliceId) !== sliceId)
      || (Number.isInteger(attempt.planGeneration) && attempt.planGeneration !== generation)
      || gradingTextOf(attempt.policyId) !== gradingTextOf(policy.policyId)
      || gradingTextOf(attempt.taskId) === gradingTextOf(selectedAttempt.taskId)
      || gradingTextOf(attempt.channel) === EXTERNAL_CHANNEL) {
      continue
    }
    const attemptPathKey = pathKey(gradingTextOf(attempt.taskBookPath))
    if (selectedPathKey !== '' && attemptPathKey !== '' && attemptPathKey !== selectedPathKey) continue
    const attemptId = gradingTextOf(attempt.attemptId)
    if (!hasTrustedStart(attempt, scope)) {
      fail(`审查尝试 ${attemptId} 登记为已收件，但宿主没有给出这次启动的可信运行记录：`
        + '这一轮不能把没有控制证据的原件当成相反结论的来源；先核对记录与宿主记录')
    }
    const versionProblem = inputVersionProblemOf(module, slice, attempt)
    if (versionProblem !== '') fail(versionProblem)
    const recordedSha256 = gradingTextOf(attempt.result?.sha256).toLowerCase()
    const recordedSha12 = gradingTextOf(attempt.result?.sha12).toLowerCase()
    const originalPath = gradingTextOf(attempt.result?.path)
    if (recordedSha256 === '' || recordedSha12 === '' || originalPath === '') {
      fail(`审查尝试 ${attemptId} 的收件记录缺少原件路径或指纹，不能核对另一份原件；先核对收件记录`)
    }
    let bytes
    try {
      bytes = await readFile(originalPath)
    } catch (error) {
      fail(`读不到另一份审查原件 ${originalPath}（${error?.code ?? '未知错误'}）：`
        + `尝试 ${attemptId} 已收件的原件不能丢弃；先恢复原件再收这一轮`)
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== recordedSha256 || digest.slice(0, 12) !== recordedSha12) {
      fail(`另一份审查原件 ${originalPath} 的字节和尝试 ${attemptId} 收件时记录的指纹不一致：`
        + '原件被换过，不能当成同一版的相反证据；先核对原件与收件记录')
    }
    let value
    try {
      value = JSON.parse(bytes.toString('utf8'))
    } catch {
      fail(`另一份审查原件 ${originalPath} 不是合法 JSON：不能核对它的结构化可达性结论`)
    }
    // The same registered issuance format is applied to every peer raw payload before any field is
    // normalized or merged: a patchless signed round refuses `repair.patch` in the peer's findings or
    // previous too (even null or empty), while an unmarked old round keeps the old contract.
    const peerAdviceProblem = adviceResultProblemOf(adviceRecord, value, { kind: 'review' })
    if (peerAdviceProblem !== '') {
      const peerLabel = reviewAttemptLabelOf(attempt)
      fail(`另一份审查原件（${peerLabel}）没有通过这一轮的签发版校验：${peerAdviceProblem}。`
        + '两份原件都必须按同一签发版完整可核；这份没有写入状态')
    }
    const coverageProblems = isConvergent(slice)
      ? previousCoverageProblemsOf(value, previousExpectation ?? { required: expectedPrevious, allowed: expectedPrevious })
      : []
    const problems = [
      ...validateReview(value, { expectedPrevious, checklistSize }),
      ...coverageProblems
    ]
    const label = reviewAttemptLabelOf(attempt)
    if (problems.length > 0) {
      fail(`另一份审查原件（${label}）没有通过这一轮的完整校验：${problems.join('；')}。`
        + '两份原件都必须完整可核，不能只收主件；这份没有写入状态')
    }
    const refBase = `${reviewRef}#${attemptId}`
    secondaries.push({
      attemptId,
      taskId: gradingTextOf(attempt.taskId),
      label,
      findings: Array.isArray(value.findings) ? value.findings : [],
      value,
      refBase,
      sha12: recordedSha12,
      sha256: recordedSha256,
      path: originalPath
    })
    secondaryAttempts.push(attempt)
  }
  if (secondaries.length === 0) return null
  const primaryBaseOriginal = { ...originalBase, ref: reviewRef, sha12: primarySha12 }
  const baseOriginals = secondaries.map((item) => ({ ...originalBase, ref: item.refBase, sha12: item.sha12 }))
  const checkRef = gradingTextOf(basis.checkOriginal.ref)
  const classifierOriginals = [basis.checkOriginal, primaryBaseOriginal, ...baseOriginals]
  const classifierCheck = {
    n: check.n,
    runId: gradingTextOf(check.runId),
    commit: gradingTextOf(check.commit),
    patchSha256: gradingTextOf(check.patchSha256),
    passed: check.passed === true,
    stopped: check.stopped === true,
    skipped: check.skipped === true,
    failures: gradingFailureLinesOf(check),
    ...(checkRef === '' ? {} : { originalRef: checkRef })
  }
  const sideVerdictFor = (finding) => {
    const linkable = isPlainObject(finding) && checkRef !== ''
      && gradingPathOf(finding.file) !== '' && gradingTextOf(finding.evidence) !== ''
      && basis.changedFiles.has(gradingPathOf(finding.file))
    return findingVerdictOf(finding, {
      candidateId: gradingTextOf(candidate.candidateId),
      snapshotId: gradingTextOf(candidate.snapshotId),
      part: partId,
      round,
      originals: classifierOriginals,
      check: classifierCheck,
      requirements: {},
      rules: [],
      links: linkable ? { evidence: [checkRef] } : {}
    })
  }
  const pairResult = conflictPairsOf({
    findings,
    secondaries,
    basis: { changedFiles: basis.changedFiles, codeIndex: basis.codeIndex }
  })
  if (pairResult.ambiguous) {
    fail(`这一轮的两份审查原件对同一事由给出了无法唯一绑定的相反可达性结论（${pairResult.reason}）：`
      + '不能猜测哪一对才是实质冲突，先核对两份原件后再收件')
  }
  const secondaryById = new Map(secondaries.map((item) => [item.attemptId, item]))
  const validPairs = []
  for (const pair of pairResult.pairs) {
    const secondary = secondaryById.get(pair.secondaryAttemptId)
    if (secondary === undefined) continue
    const primaryFinding = (Array.isArray(findings) ? findings : [])[pair.primaryIndex]
    const secondaryFinding = secondary.findings[pair.secondaryIndex]
    const primaryVerdict = sideVerdictFor(primaryFinding)
    const secondaryVerdict = sideVerdictFor(secondaryFinding)
    const reachableVerdict = pair.primaryConclusion === 'reachable' ? primaryVerdict : secondaryVerdict
    const unreachableVerdict = pair.primaryConclusion === 'unreachable' ? primaryVerdict : secondaryVerdict
    // Server-computed delivery change: the reachable claim would be hard on its own, the unreachable
    // one only a lead. No Reviewer field such as changesDecision is trusted for this.
    if (reachableVerdict.classification !== 'hard' || unreachableVerdict.classification !== 'lead') continue
    validPairs.push({ pair, secondary, primaryFinding, secondaryFinding })
  }
  const originals = [...baseOriginals]
  const conflicts = []
  const linksByFinding = {}
  for (const { pair, secondary } of validPairs) {
    const primaryRef = `${reviewRef}#f${pair.primaryIndex + 1}`
    const secondaryRef = `${secondary.refBase}#f${pair.secondaryIndex + 1}`
    originals.push(
      { ...originalBase, ref: primaryRef, sha12: primarySha12, conclusion: pair.primaryConclusion },
      { ...originalBase, ref: secondaryRef, sha12: secondary.sha12, conclusion: pair.secondaryConclusion }
    )
    const basisRecord = {
      anchor: pair.anchor,
      sides: [
        conflictSideOf({
          role: 'primary',
          attemptId: selectedAttempt.attemptId,
          taskId: selectedAttempt.taskId,
          ref: primaryRef,
          path: primaryPath,
          sha256: primarySha256,
          sha12: primarySha12,
          conclusion: pair.primaryConclusion,
          finding: (Array.isArray(findings) ? findings : [])[pair.primaryIndex]
        }),
        conflictSideOf({
          role: 'secondary',
          attemptId: secondary.attemptId,
          taskId: secondary.taskId,
          ref: secondaryRef,
          path: secondary.path,
          sha256: secondary.sha256,
          sha12: secondary.sha12,
          conclusion: pair.secondaryConclusion,
          finding: secondary.findings[pair.secondaryIndex]
        })
      ]
    }
    conflicts.push({
      refs: [primaryRef, secondaryRef],
      changesDecision: true,
      findingIndex: pair.primaryIndex,
      basis: [basisRecord]
    })
    if (linksByFinding[pair.primaryIndex] === undefined) {
      linksByFinding[pair.primaryIndex] = { refs: [primaryRef, secondaryRef], changesDecision: true }
    }
  }
  const pairedSecondaryFindings = new Set(validPairs.map(({ pair }) => `${pair.secondaryAttemptId}:${pair.secondaryIndex}`))
  const sideFacts = []
  for (const secondary of secondaries) {
    for (let index = 0; index < secondary.findings.length; index += 1) {
      if (pairedSecondaryFindings.has(`${secondary.attemptId}:${index}`)) continue
      const verdict = sideVerdictFor(secondary.findings[index])
      if (verdict.classification !== 'hard' && verdict.classification !== 'missing') continue
      sideFacts.push({
        id: `review-side:${secondary.attemptId}:f${index + 1}`,
        rootId: `fact:review-side:${secondary.attemptId}:f${index + 1}`,
        classification: verdict.classification,
        detail: `另一份审查原件（${secondary.label}）的 finding ${index + 1}：${verdict.detail}`,
        evidenceRefs: [secondary.refBase, ...(checkRef === '' ? [] : [checkRef])]
      })
    }
    const uncertain = reviewUncertaintiesOf(secondary.value)
    for (let index = 0; index < uncertain.unverifiable.length; index += 1) {
      sideFacts.push({
        id: `review-side:unverifiable:${secondary.attemptId}:${index + 1}`,
        rootId: `fact:review-side:unverifiable:${secondary.attemptId}:${index + 1}`,
        classification: 'missing',
        detail: `另一份审查原件（${secondary.label}）标了没能核实的内容：${uncertain.unverifiable[index]}`,
        evidenceRefs: [secondary.refBase]
      })
    }
  }
  const taskBookBinding = conflictTaskBookBindingOf([selectedAttempt, ...secondaryAttempts])
  return {
    binding: {
      sliceId,
      candidateId: gradingTextOf(candidate.candidateId),
      snapshotId: gradingTextOf(candidate.snapshotId),
      check: check.n,
      commit: gradingTextOf(check.commit),
      part: partId,
      round,
      stage: gradingTextOf(stage),
      taskBookSha12: selectedBook,
      planGeneration: generation,
      ...(taskBookBinding === null ? {} : { taskBook: taskBookBinding })
    },
    originals,
    baseOriginals,
    sideReviews: secondaries,
    conflicts,
    linksByFinding,
    sideFacts,
    guards: [
      {
        role: 'primary', attemptId: gradingTextOf(selectedAttempt.attemptId),
        path: primaryPath, sha256: selectedResultSha256
      },
      ...secondaries.map((item) => ({
        role: 'secondary', attemptId: item.attemptId, path: item.path, sha256: item.sha256
      }))
    ]
  }
}

/**
 * The task-book identity one registered attempt froze: the registered path, the issued semantic
 * fingerprint, the whole-file SHA-256 and the issuing channel. Null when the record predates those
 * fields (an old in-flight attempt) or is incomplete.
 * @param attempt - one attempt record
 * @returns `{ path, sha12, fileSha256, kind }` or null
 */
function attemptTaskBookIdentityOf(attempt) {
  if (!isPlainObject(attempt)) return null
  const path = gradingTextOf(attempt.taskBookPath)
  const sha12 = gradingTextOf(attempt.taskBookSha12).toLowerCase()
  const fileSha256 = gradingTextOf(attempt.taskBookFileSha256).toLowerCase()
  const kind = gradingTextOf(attempt.taskBookKind)
  if (path === '' || sha12 === '' || fileSha256 === '' || kind === '') return null
  return { path, sha12, fileSha256, kind }
}

/**
 * The one common signed task book the primary and every peer attempt of this round registered.
 *
 * Only the formal V2 double pieces reach here, and only when every participating attempt recorded the
 * full registration identity; old in-flight records without the whole-file digest and issuance kind
 * keep their previous path (null). When complete records disagree on the path, digest or signed
 * identity, the receipt is refused instead of being treated as one book.
 * @param attempts - the primary attempt followed by the peer attempts of the same round
 * @returns `{ path, sha12, fileSha256, kind, attemptIds }` or null for old in-flight records
 */
function conflictTaskBookBindingOf(attempts) {
  const list = Array.isArray(attempts) ? attempts : []
  if (list.length < 2) return null
  const identities = []
  for (const attempt of list) {
    const identity = attemptTaskBookIdentityOf(attempt)
    if (identity === null) return null
    identities.push({ ...identity, attemptId: gradingTextOf(attempt?.attemptId) })
  }
  const first = identities[0]
  const samePath = identities.every((item) => pathKey(item.path) === pathKey(first.path))
  const sameSha12 = identities.every((item) => item.sha12 === first.sha12)
  const sameBytes = identities.every((item) => item.fileSha256 === first.fileSha256)
  const sameKind = identities.every((item) => item.kind === first.kind)
  if (!(samePath && sameSha12 && sameBytes && sameKind)) {
    fail('这一轮两份审查尝试登记的共同任务书不是同一份签发（路径、整文件摘要或签发指纹互相矛盾）：'
      + '不能按同书双件落账，记录没有改动')
  }
  return {
    path: first.path,
    sha12: first.sha12,
    fileSha256: first.fileSha256,
    kind: first.kind,
    attemptIds: identities.map((item) => item.attemptId).filter((id) => id !== '')
  }
}

/**
 * Read one registered task book for the final check without following a link, so a link swapped in
 * for the signed book can never stand in for it.
 * @param taskBook - `{ path, attemptIds }` registered identity of the common signed book
 * @returns the file bytes
 */
async function readRegisteredTaskBookOf(taskBook) {
  const taskBookPath = gradingTextOf(taskBook?.path)
  const who = Array.isArray(taskBook?.attemptIds) && taskBook.attemptIds.length > 0
    ? `审查尝试 ${taskBook.attemptIds.join('、')} 登记的`
    : '两份审查原件登记的'
  if (taskBookPath === '') fail(`${who}共同任务书没有记下路径：不能按原任务书落账，记录没有改动`)
  let details = null
  try {
    details = await lstat(taskBookPath)
  } catch (error) {
    fail(`写入前读不到${who}共同审查任务书 ${taskBookPath}（${error?.code ?? '未知错误'}）：`
      + '不能把这一轮的两份原件按原任务书落账，记录没有改动')
  }
  if (details.isSymbolicLink()) {
    fail(`${who}共同审查任务书 ${taskBookPath} 在收件后、写入前被换成了链接：不能沿链接读另一份书，记录没有改动`)
  }
  if (!details.isFile()) {
    fail(`${who}共同审查任务书 ${taskBookPath} 不是普通文件：不能把这一轮按原任务书落账，记录没有改动`)
  }
  let handle = null
  try {
    handle = await open(taskBookPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    fail(`写入前打不开${who}共同审查任务书 ${taskBookPath}（${error?.code ?? '未知错误'}）：`
      + '不能把这一轮的两份原件按原任务书落账，记录没有改动')
  }
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) {
      fail(`${who}共同审查任务书 ${taskBookPath} 在写入前不是普通文件：不能把这一轮按原任务书落账，记录没有改动`)
    }
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/**
 * Re-read the common signed task book and verify it still carries the whole-file digest and issued
 * identity the registered attempts froze. Runs inside the write lock before publish and again at
 * every publish attempt's last check; a book swapped after receipt aborts the whole write.
 * @param taskBook - `{ path, sha12, fileSha256, kind, attemptIds }` registered identity
 */
async function verifyConflictTaskBookOf(taskBook) {
  if (!isPlainObject(taskBook)) return
  const taskBookPath = gradingTextOf(taskBook.path)
  const bytes = await readRegisteredTaskBookOf(taskBook)
  const issue = taskBookIssueOf(bytes, { channel: gradingTextOf(taskBook.kind) === 'raw' ? 'raw' : 'builtin' })
  if (issue.problem !== undefined) {
    fail(`共同审查任务书 ${taskBookPath} 在收件后、写入前不再是可核的签发版本：${issue.problem}；`
      + '不能把这一轮的两份原件按原任务书落账，记录没有改动')
  }
  const kind = gradingTextOf(issue.kind)
  const sha12 = gradingTextOf(issue.sha12).toLowerCase()
  const fileSha256 = gradingTextOf(issue.fileSha256).toLowerCase()
  if (kind !== gradingTextOf(taskBook.kind) || sha12 !== gradingTextOf(taskBook.sha12).toLowerCase()
    || fileSha256 !== gradingTextOf(taskBook.fileSha256).toLowerCase()) {
    fail(`共同审查任务书 ${taskBookPath} 在收件后、写入前被换过：当前整文件摘要 ${fileSha256}、签发指纹 ${sha12}`
      + `（${kind}）和两份审查尝试登记时的 ${gradingTextOf(taskBook.fileSha256)}、${gradingTextOf(taskBook.sha12)}`
      + `（${gradingTextOf(taskBook.kind)}）不一致；不能把这一轮的两份原件按原任务书落账，记录没有改动`)
  }
}

/**
 * The in-lock recheck of every conflict original and its common signed task book.
 *
 * Inside the module write, after the draft is prepared but before it is published, the attempts and
 * files are read again: the same received attempts, task book, candidate/check binding and full digest
 * have to still hold. For a same-book formal V2 double whose attempts registered the full task-book
 * identity, the common signed book is also re-read without following links and its whole-file digest
 * and issued identity are checked against the registration. A file, link or book swapped after the
 * entrance read aborts the whole write.
 * @param options - `{ conflictContext, sliceId }`
 * @returns an async `updateModule` beforeCommit hook, or null
 */
function conflictWriteGuardOf({ conflictContext, sliceId }) {
  if (conflictContext === null || !Array.isArray(conflictContext.guards)) return null
  const { binding, guards } = conflictContext
  return async (draft) => {
    const draftSlice = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
    if (!isPlainObject(draftSlice)) {
      fail(`写入前在锁定模块里找不到这一片 ${sliceId}，不能核对这一轮的两份审查原件`)
    }
    const candidate = deliveryCandidateOf(draftSlice)
    const checks = Array.isArray(draftSlice.checks) ? draftSlice.checks : []
    const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
    if (!isPlainObject(candidate) || gradingTextOf(candidate.candidateId) !== binding.candidateId
      || gradingTextOf(candidate.snapshotId) !== binding.snapshotId
      || !isPlainObject(lastCheck) || lastCheck.n !== binding.check
      || gradingTextOf(lastCheck.commit) !== binding.commit) {
      fail('写入前这一轮的候选或检查变了：两份审查原件不能继续按原来的同版冲突写入，记录没有改动')
    }
    const generation = Number.isInteger(draft.planGeneration) ? draft.planGeneration : binding.planGeneration
    const scope = { sliceId, planGeneration: generation }
    for (const guard of guards) {
      const attempt = (Array.isArray(draftSlice.deliveryV2?.attempts) ? draftSlice.deliveryV2.attempts : [])
        .find((item) => gradingTextOf(item?.attemptId) === guard.attemptId)
      if (!isPlainObject(attempt) || gradingTextOf(attempt.status) !== 'received'
        || !isPlainObject(attempt.result)
        // The same file reached through a different spelling of its path is still the same file; the
        // bytes, the role, the stage and the versions below stay compared exactly as before.
        || (gradingTextOf(attempt.result.path) === ''
          || pathKey(gradingTextOf(attempt.result.path)) !== pathKey(guard.path))
        || gradingTextOf(attempt.result.sha256).toLowerCase() !== guard.sha256
        || gradingTextOf(attempt.taskBookSha12).toLowerCase() !== binding.taskBookSha12
        || gradingTextOf(attempt.role) !== 'reviewer'
        || gradingTextOf(attempt.stage) !== binding.stage
        || gradingTextOf(attempt.part) !== binding.part
        || (Number.isInteger(attempt.round) ? attempt.round : null) !== binding.round
        || !hasTrustedStart(attempt, scope)) {
        fail(`审查尝试 ${guard.attemptId} 在写入前的记录不再能证明这份原件（状态、任务书、范围或宿主启动变了）：`
          + '不能把这一轮写成同版冲突，记录没有改动')
      }
    }
    for (const guard of guards) {
      let bytes
      try {
        bytes = await readFile(guard.path)
      } catch (error) {
        fail(`写入前读不到审查原件 ${guard.path}（${error?.code ?? '未知错误'}）：`
          + '不能把这一轮写成同版冲突，记录没有改动')
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== guard.sha256) {
        fail(`审查原件 ${guard.path} 在收件后、写入前被换过：字节和已收指纹不一致，`
          + '不能把这一轮写成同版冲突，记录没有改动')
      }
    }
    if (isPlainObject(binding.taskBook)) await verifyConflictTaskBookOf(binding.taskBook)
  }
}

/**
 * In-lock guard for one V2 receipt: no other same-round read-only task may still be open, the
 * selected attempt must still be the received one, and every conflict original and, for a same-book
 * double with full registration identity, the common signed task book must still match.
 * @param options - `{ conflictContext, peerBinding, sliceId }`
 * @returns an async `updateModule` beforeCommit hook, or null
 */
function reviewWriteGuardOf({ conflictContext = null, peerBinding = null, sliceId }) {
  const conflictGuard = conflictWriteGuardOf({ conflictContext, sliceId })
  if (conflictGuard === null && peerBinding === null) return null
  return async (draft) => {
    if (peerBinding !== null) {
      const draftSlice = (Array.isArray(draft?.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
      if (!isPlainObject(draftSlice)) fail(`写入前在锁定模块里找不到这一片 ${sliceId}，不能核对同轮审查`)
      const generation = Number.isInteger(draft.planGeneration) ? draft.planGeneration : peerBinding.generation
      const binding = { ...peerBinding, generation }
      const peers = reviewPeerStateOf({
        slice: draftSlice,
        selectedAttempt: binding.selectedAttempt,
        sliceId,
        stage: binding.stage,
        partId: binding.partId,
        round: binding.round,
        generation,
        bookSha12: binding.bookSha12,
        bookPath: binding.bookPath,
        policyId: binding.policyId
      })
      if (peers.open.length > 0) {
        fail(`写入前同轮又出现了未结的只读审查任务（${peers.open.map(reviewAttemptLabelOf).join('、')}）：`
          + '不能先收这一件并关轮，记录没有改动')
      }
      const selected = (Array.isArray(draftSlice.deliveryV2?.attempts) ? draftSlice.deliveryV2.attempts : [])
        .find((item) => gradingTextOf(item?.attemptId) === binding.selectedAttemptId)
      if (!isPlainObject(selected) || gradingTextOf(selected.status) !== 'received'
        || !isPlainObject(selected.result)
        || gradingTextOf(selected.taskBookSha12).toLowerCase() !== binding.bookSha12
        // The same file reached through a different spelling of its path is still the same file; the
        // bytes, the role and the versions below stay compared exactly as before.
        || (binding.selectedPath !== ''
          && (gradingTextOf(selected.result.path) === ''
            || pathKey(gradingTextOf(selected.result.path)) !== pathKey(binding.selectedPath)))
        || (binding.selectedSha256 !== ''
          && gradingTextOf(selected.result.sha256).toLowerCase() !== binding.selectedSha256)) {
        fail(`写入前主审查尝试 ${binding.selectedAttemptId} 的记录或原件指纹变了：`
          + '不能按原来的收件写入，记录没有改动')
      }
    }
    if (conflictGuard !== null) await conflictGuard(draft)
  }
}

/**
 * The `updateModule` select hook that repeats a guard after each candidate preparation and before the
 * synchronous select/rename, with the authorization gate asked first. The gate's own select check stays
 * where it is; the guard here only re-reads, so a side-effecting signer is never repeated.
 * @param options - `{ guard, deliveryGate }`
 * @returns an async `beforeSelect` hook, or null when there is no guard
 */
function selectGuardHookOf({ guard = null, deliveryGate = null }) {
  if (typeof guard !== 'function') return null
  return async ({ original, candidates } = {}) => {
    if (deliveryGate !== null) deliveryGate.assertOf(original ?? null)
    const target = Array.isArray(candidates) && candidates.length > 0 ? candidates[0] : original
    await guard(isPlainObject(target) ? target : {})
  }
}

/**
 * The publish-time recheck hooks for one V2 conflict receipt: `beforeCommit` keeps the in-lock evidence
 * check and `beforeSelect` repeats the same check once per publish attempt, after the candidate temporary
 * files are prepared and before the synchronous select/rename. Old records without conflict evidence get
 * neither hook and keep their exact previous write.
 * @param options - `{ record, sliceId, deliveryGate }`
 * @returns `{ beforeCommit, beforeSelect }`; both null for an old record
 */
function conflictEvidenceHooksOf({ record, sliceId, deliveryGate = null }) {
  const guard = conflictEvidenceWriteGuardOf({ record, sliceId })
  if (guard === null) return { beforeCommit: null, beforeSelect: null }
  return {
    beforeCommit: guard,
    beforeSelect: selectGuardHookOf({ guard, deliveryGate })
  }
}

/** `updateModule` options with the delivery gate and optional beforeCommit/beforeSelect hooks composed together. */
function writeOptionsWithHook(deliveryGate, beforeCommit = null, beforeSelect = null) {
  if (deliveryGate === null && beforeCommit === null && beforeSelect === null) return undefined
  const options = deliveryGate === null
    ? (beforeCommit === null ? {} : { beforeCommit })
    : deliveryGate.optionsOf(beforeCommit === null ? {} : { beforeCommit })
  return beforeSelect === null ? options : { ...options, beforeSelect }
}

/**
 * Compose every lock-time hook one write can carry: the choices lock guard (`writeGuard`), a
 * conflict-evidence `beforeCommit`/`beforeSelect`, and the choices compensation `onRejected`.
 *
 * The choices guard and the conflict-evidence hooks come from different entrances and rarely meet in
 * one call; when they do, the guard's own `beforeCommit` and `beforeSelect` run first (with the gate's
 * authorization asked before the select check), then the supplied hooks, and the rejection hook is
 * kept for the store's in-lock rollback.
 * @param gate - the delivery business gate, or null on the isolated old path
 * @param hooks - `{ writeGuard, beforeCommit, beforeSelect, onRejected }`
 * @returns options for `updateModule`
 */
function composeWriteOptionsOf(gate, {
  writeGuard = null, beforeCommit = null, beforeSelect = null, onRejected = null
} = {}) {
  const ownCommit = typeof beforeCommit === 'function' ? beforeCommit : null
  const ownSelect = typeof beforeSelect === 'function' ? beforeSelect : null
  const ownReject = typeof onRejected === 'function' ? onRejected : null
  if (writeGuard !== null) {
    const base = choiceWriteOptionsOf(gate, writeGuard, { beforeCommit: ownCommit, onRejected: ownReject })
    if (ownSelect === null) return base
    const priorSelect = typeof base.beforeSelect === 'function' ? base.beforeSelect : null
    return {
      ...base,
      beforeSelect: async (selection = {}) => {
        if (gate !== null && typeof gate.assertOf === 'function') gate.assertOf(selection?.original ?? null)
        if (priorSelect !== null) await priorSelect(selection)
        await ownSelect(selection)
      }
    }
  }
  const base = writeOptionsWithHook(gate, ownCommit, ownSelect)
  return ownReject === null ? base : { ...(base ?? {}), onRejected: ownReject }
}

/**
 * The server-verified grading context of one received review round.
 *
 * Every field is read from the module, the current policy and the received original; the Reviewer's
 * colour, role or self-reported flags are not copied. Both current originals are server-verified: the
 * received review and the archived check patch of this round. A finding gets a current-original link
 * only when it has evidence text and names a changed file; failed checks and missing requirements become
 * independent server facts in `groupFindings`. A required rule is satisfied only by a structured rule
 * result naming its frozen id/version and citing a reviewed line of the check patch; bare flags and
 * prose never count, and a rule without such a basis stays a gap.
 * @param options - `{ module, slice, partId, round, check, resultSha12, findings, review, basis, config,
 *   conflictContext, submission, primaryPrevious, channel }`; `review` is the received review value (for
 *   `unverifiable` and `ruleResults`), `submission` the current round's host-verified Reviewer hand-over,
 *   `primaryPrevious` the `previous` list of that very original (before the same-round merge) and
 *   `channel` the delivery channel of the round (`builtin` or `external`),
 *   `basis` the verified check patch with its reviewed lines, `config` only the fallback budget of a
 *   legacy policy record, `conflictContext` the verified same-round conflict originals/links
 * @returns the grading context
 */
async function deliveryGradingContextOf({
  module, slice, partId, round, check, resultSha12, findings, review = null, basis = null, config = null,
  conflictContext = null, moduleDir = '', submission = null, primaryPrevious = null, channel = 'builtin'
}) {
  const generation = planGenerationOf(module)
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  // A skipped-check material round that did not freeze the current candidate (no candidate yet, or the
  // frozen candidate belongs to another snapshot) is a read-only human review: its findings must not
  // borrow the old candidate or its snapshot as a current original, so they stay clues and cannot open
  // ordinary choices or a pass. A real check on the same snapshot keeps the normal binding.
  const materialNonCurrent = materialReviewOf(check)
    && (candidate === null || gradingTextOf(candidate.snapshotId) !== gradingTextOf(check.commit))
  const boundCandidate = materialNonCurrent ? null : candidate
  const policyRequirements = isPlainObject(policy?.requirements) ? policy.requirements : {}
  // Only the required evidence categories that are really due are grading requirements: an external item
  // exempted by a real same-round path miss was not due, so it is neither a pass nor a gap.
  const requiredEvidence = deliveryRequiredEvidenceBasisOf(slice, check)
  const requirements = { ...policyRequirements, evidence: requiredEvidence }
  const evidence = Array.isArray(slice?.deliveryV2?.evidence) ? slice.deliveryV2.evidence : []
  const pendingEvidence = !materialNonCurrent && requiredEvidence.includes('independent-review')
    && deliveryNeedsIndependentReview(slice) ? ['independent-review'] : []
  // The published paired-measurement verdict is a server fact of this round: an over-threshold failure is
  // a hard fact no choice can settle, and every pending-evidence state (absent, wrong version, unbound,
  // incomparable, synthetic replay) is a gap. A Slice whose policy requires no measurement contributes
  // nothing, so the old generations keep their grading exactly as it was.
  const measurementFacts = measurementGradingFactsOf(slice, { policy, candidate: boundCandidate, check })
  const reviewRef = gradingReviewRefOf(partId, round)
  const originals = [{
    ref: reviewRef,
    kind: 'review',
    sha12: resultSha12,
    candidateId: gradingTextOf(boundCandidate?.candidateId),
    snapshotId: gradingTextOf(boundCandidate?.snapshotId),
    check: check.n,
    commit: gradingTextOf(check.commit),
    part: partId,
    round
  }]
  const checkOriginal = isPlainObject(basis?.checkOriginal) ? basis.checkOriginal : null
  if (checkOriginal !== null) originals.push(checkOriginal)
  if (Array.isArray(conflictContext?.originals)) originals.push(...conflictContext.originals)
  const changedFiles = basis?.changedFiles instanceof Set ? basis.changedFiles : new Set()
  const checkRef = checkOriginal === null ? '' : gradingTextOf(checkOriginal.ref)
  const patchBasis = {
    changedFiles,
    patchPaths: basis?.patchPaths instanceof Set ? basis.patchPaths : new Set(),
    reviewedLines: basis?.reviewedLines instanceof Map ? basis.reviewedLines : new Map(),
    deletedLines: basis?.deletedLines instanceof Map ? basis.deletedLines : new Map(),
    metadataLines: basis?.metadataLines instanceof Map ? basis.metadataLines : new Map(),
    fileRefs: basis?.fileRefs instanceof Set ? basis.fileRefs : new Set(),
    renameOldPaths: basis?.renameOldPaths instanceof Set ? basis.renameOldPaths : new Set(),
    ruleFiles: basis?.ruleFiles instanceof Map ? basis.ruleFiles : new Map()
  }
  // A finding is backed by a current original only when it names a verified location in this round's
  // reviewed patch: a changed file plus a reviewed new/deleted/metadata line (or a metadata-only file
  // reference). Non-empty evidence text or a changed file alone is not enough, so a wrong line or a
  // mixed/foreign citation gets no current original and stays a gap/lead rather than becoming hard.
  // A finding is backed by a current original only when it names a verified location in this round's
  // reviewed patch; a verified same-cause conflict adds its own link to the finding it judges.
  const linksByFinding = (Array.isArray(findings) ? findings : []).map((finding, index) => {
    const base = (isPlainObject(finding) && checkRef !== '' && findingLocationVerifiedOf(finding, patchBasis))
      ? { evidence: [checkRef] }
      : {}
    const conflictLink = isPlainObject(conflictContext?.linksByFinding)
      ? conflictContext.linksByFinding[index] ?? conflictContext.linksByFinding[String(index)]
      : null
    if (!isPlainObject(conflictLink)) return base
    return { ...base, conflict: conflictLink }
  })
  // `unverifiable` stays a bounded note per the legal-submission rules: it is recorded on the review
  // and shown in the report, never a pass and never an automatic blocker. Required missing evidence,
  // required checks/rules and major risks are blocking through their own facts and finding grading, so
  // a clean conclusion still cannot hide those gates. Old unresolved hard/missing/dispute items of this
  // part stay visible when a later round of the same part is reviewed without re-reporting them.
  const prior = gradingPriorOf({ module, slice, partId, round })
  const baselineRestored = basis?.baselineRestored instanceof Map ? basis.baselineRestored : new Map()
  const frozenRuleVersions = new Map()
  for (const rule of Array.isArray(requirements.rules) ? requirements.rules : []) {
    if (!isPlainObject(rule)) continue
    const id = gradingTextOf(rule.id)
    if (id !== '') frozenRuleVersions.set(id, gradingTextOf(rule.version))
  }
  // A rule whose every old failure file went back to the baseline and that hits no current changed file
  // is not applicable in this round: it is neither passed nor a missing gap. Only positive proof of the
  // same version, restored files and a successful zero-hit replay reaches this; any parse failure or a
  // current applicable file keeps it a normal current-round requirement.
  const notApplicableRules = notApplicableRulesOf({
    slice, partId, round, policy, ruleFiles: patchBasis.ruleFiles,
    applicabilityKnown: basis?.ruleApplicableKnown === true, baselineRestored
  })
  // A frozen rule requirement is only satisfied by a real verifiable result. The Reviewer delivers the
  // outcome in its result's structured `ruleResults`, bound to this round's review original and the
  // checked patch; the server accepts it only when the rule id and frozen version match, at least one
  // concrete reviewed `{ file, line }` exists in the verified check patch, and no entry for the rule
  // reports a gap. A bare passed or prose note is not a basis, and a rule with no valid result stays a
  // fail-closed missing gap. Hard-rule findings remain classified independently by their own evidence.
  const ruleFacts = []
  const ruleOutcomes = new Map()
  if (checkOriginal !== null && checkRef !== '') {
    const requiredRules = Array.isArray(requirements.rules) ? requirements.rules : []
    const sideReviews = Array.isArray(conflictContext?.sideReviews) ? conflictContext.sideReviews : []
    if (sideReviews.length === 0) {
      for (const rule of requiredRules) {
        if (!isPlainObject(rule)) continue
        if (notApplicableRules.has(gradingTextOf(rule.id))) continue
        const outcome = ruleVerdictOf({ rule, entries: review?.ruleResults, basis: patchBasis })
        if (outcome.result === '') continue
        const applicableFiles = [...(patchBasis.ruleFiles.get(gradingTextOf(rule.id)) ?? [])]
        ruleOutcomes.set(gradingTextOf(rule.id), {
          version: gradingTextOf(rule.version),
          result: outcome.result,
          files: [...outcome.files],
          applicableFiles
        })
        ruleFacts.push({
          id: gradingTextOf(rule.id),
          version: gradingTextOf(rule.version),
          result: outcome.result,
          evidenceRefs: [reviewRef, checkRef],
          files: [...outcome.files],
          applicableFiles
        })
      }
    } else {
      // Every side is graded by the same formal rule check. A failed or missing verdict on either
      // original is retained even when the primary passed; the highest outcome wins and its evidence
      // bindings name every side that contributed, so both originals go through the same facts.
      const sides = [
        { ref: reviewRef, label: '主件', value: review },
        ...sideReviews.map((side) => ({ ref: side.refBase, label: side.label, value: side.value }))
      ]
      for (const rule of requiredRules) {
        if (!isPlainObject(rule)) continue
        if (notApplicableRules.has(gradingTextOf(rule.id))) continue
        const verdicts = sides.map((side) => ({
          side,
          outcome: ruleVerdictOf({ rule, entries: side.value?.ruleResults, basis: patchBasis })
        }))
        const failed = verdicts.filter((item) => item.outcome.result === 'failed')
        const missing = verdicts.filter((item) => item.outcome.result === '')
        const id = gradingTextOf(rule.id)
        const version = gradingTextOf(rule.version)
        const applicableFiles = [...(patchBasis.ruleFiles.get(id) ?? [])]
        if (failed.length > 0) {
          const files = [...new Set(failed.flatMap((item) => item.outcome.files ?? []))]
          ruleOutcomes.set(id, { version, result: 'failed', files, applicableFiles })
          ruleFacts.push({
            id,
            version,
            result: 'failed',
            evidenceRefs: [...new Set([...failed.map((item) => item.side.ref), checkRef])],
            files,
            applicableFiles,
            detail: `硬规则「${id}」由${failed.map((item) => item.side.label).join('、')}的审查原件实证失败`
          })
        } else if (missing.length > 0) {
          const files = [...new Set(verdicts.flatMap((item) => item.outcome.files ?? []))]
          ruleOutcomes.set(id, { version, result: 'missing', files, applicableFiles })
          ruleFacts.push({
            id,
            version,
            result: 'missing',
            evidenceRefs: [...new Set([...missing.map((item) => item.side.ref), checkRef])],
            files,
            applicableFiles,
            detail: `硬规则「${id}」缺少必需结论：${missing.map((item) => item.side.label).join('、')}没有给出有效依据`
          })
        } else {
          const files = [...new Set(verdicts.flatMap((item) => item.outcome.files ?? []))]
          ruleOutcomes.set(id, { version, result: 'passed', files, applicableFiles })
          ruleFacts.push({
            id,
            version,
            result: 'passed',
            evidenceRefs: [...new Set([...sides.map((item) => item.ref), checkRef])],
            files,
            applicableFiles
          })
        }
      }
    }
  }
  // Zero repair budget leaves no way to honour a `fix` promise this round: the server marks the
  // remaining selectable outcomes (the evidence version covers them) but never picks one for the Lead.
  const allowedOutcomes = gradingAllowedOutcomesOf({ slice, partId, config })
  const baseContext = {
    generation,
    candidateId: gradingTextOf(boundCandidate?.candidateId),
    snapshotId: gradingTextOf(boundCandidate?.snapshotId),
    policyId: gradingTextOf(policy?.policyId),
    part: partId,
    round,
    requirements,
    check: {
      n: check.n,
      runId: gradingTextOf(check.runId),
      commit: gradingTextOf(check.commit),
      patchSha256: gradingTextOf(check.patchSha256),
      passed: check.passed === true,
      stopped: check.stopped === true,
      skipped: check.skipped === true,
      failures: gradingFailureLinesOf(check),
      verifications: deliveryGradingVerificationsOf(slice, check),
      ...(checkRef === '' ? {} : { originalRef: checkRef })
    },
    evidence,
    pendingEvidence,
    ...(allowedOutcomes === null ? {} : { allowedOutcomes }),
    originals,
    prior,
    rules: ruleFacts,
    ruleFiles: patchBasis.ruleFiles,
    notApplicableRules,
    conflicts: Array.isArray(conflictContext?.conflicts) ? conflictContext.conflicts : [],
    factEvidenceKinds: [MEASUREMENT_CATEGORY],
    facts: [
      ...measurementFacts,
      ...(Array.isArray(conflictContext?.sideFacts) ? conflictContext.sideFacts : [])
    ],
    linksByFinding
  }
  // Current-round groups without the carried prior facts: the prior resolver compares each old
  // unresolved group against the facts this round really re-verifies or still reports, so it can keep
  // the highest risk once instead of duplicating the same item.
  const currentGroups = groupFindings(findings, baseContext).groups
  const { facts, verifiedPreviousClosures, supplementPendingIds } = await priorUnresolvedFactsOf({
    module, slice, partId, round, findings, review, prior, currentGroups, ruleOutcomes, check,
    baselineRestored, frozenRuleVersions, moduleDir, submission, primaryPrevious, channel
  })
  // The prior-fact resolver's carried facts and the same-book peers' verified facts are one set for
  // grouping and closure: neither list may drop the other.
  const mergedFacts = [
    ...(Array.isArray(baseContext.facts) ? baseContext.facts : []),
    ...(Array.isArray(facts) ? facts : [])
  ]
  return {
    ...baseContext,
    facts: mergedFacts,
    verifiedPreviousClosures,
    supplementPendingIds: Array.isArray(supplementPendingIds) ? supplementPendingIds : []
  }
}

/**
 * The frozen requirements, provenance and upstream/downstream scope a V2 review round has to show.
 *
 * Read only from the module document: the frozen policy, the candidate frozen for it, the last
 * published check and the neighbouring Slices that this one builds on or that depend on it. The
 * Reviewer gets these so the first review covers the frozen contract and the related entries, and asks
 * for a basis or a gap per requirement instead of judging by colour.
 * @param options - `{ module, slice, check, partId, round }`
 * @returns the delivery context, or null for an old-protocol Slice
 */
function reviewDeliveryRequirementOf({ module, slice, check, partId, round }) {
  if (!isTeamDelivery(slice)) return null
  const policy = deliveryPolicyOf(slice)
  if (policy === null) return null
  const candidate = deliveryCandidateOf(slice)
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const briefOf = (item) => ({
    id: gradingTextOf(item?.id), title: gradingTextOf(item?.title), status: gradingTextOf(item?.status)
  })
  const upstream = (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])
    .map((id) => slices.find((item) => item?.id === id))
    .filter((item) => item !== undefined)
    .map(briefOf)
  const downstream = slices
    .filter((item) => item?.id !== slice.id && Array.isArray(item?.dependsOn) && item.dependsOn.includes(slice.id))
    .map(briefOf)
  const authorization = isPlainObject(policy.authorization) ? policy.authorization : null
  return {
    policyId: gradingTextOf(policy.policyId),
    risk: gradingTextOf(policy.risk),
    requirements: {
      checks: Array.isArray(policy.requirements?.checks) ? policy.requirements.checks : [],
      rules: Array.isArray(policy.requirements?.rules) ? policy.requirements.rules : [],
      evidence: Array.isArray(policy.requirements?.evidence) ? policy.requirements.evidence : []
    },
    budget: isPlainObject(policy.budget) ? policy.budget : {},
    authorization: authorization === null
      ? null
      : {
        quote: gradingTextOf(authorization.quote), source: gradingTextOf(authorization.source),
        at: gradingTextOf(authorization.at), asOf: gradingTextOf(authorization.asOf)
      },
    candidate: candidate === null
      ? null
      : {
        candidateId: gradingTextOf(candidate.candidateId),
        snapshotId: gradingTextOf(candidate.snapshotId),
        policyId: gradingTextOf(candidate.policyId)
      },
    check: isPlainObject(check)
      ? {
        n: Number.isInteger(check.n) ? check.n : null,
        runId: gradingTextOf(check.runId),
        commit: gradingTextOf(check.commit),
        patchSha256: gradingTextOf(check.patchSha256),
        passed: check.passed === true,
        skipped: check.skipped === true,
        stopped: check.stopped === true
      }
      : null,
    partId: gradingTextOf(partId),
    round: Number.isInteger(round) ? round : null,
    upstream,
    downstream
  }
}

/**
 * The index order `classifyFindings` uses (red, must-fix, yellow, green, questions last, ties by order).
 * Only used to hang the stored issue ids on the graded groups; the classification itself never reads
 * the colour or the must-fix flag.
 * @param findings - the Reviewer's findings array
 * @returns the indices of the object findings in issue order
 */
function findingIssueOrderOf(findings) {
  const bucketOf = (finding) => {
    if (isQuestion(finding)) return 4
    if (finding?.severity === 'red') return 0
    if (isMustFix(finding)) return 1
    if (finding?.severity === 'yellow') return 2
    return 3
  }
  return (Array.isArray(findings) ? findings : [])
    .map((finding, index) => ({ finding, index }))
    .filter((item) => isPlainObject(item.finding))
    .map((item) => ({ index: item.index, bucket: bucketOf(item.finding) }))
    .sort((left, right) => (left.bucket - right.bucket) || (left.index - right.index))
    .map((item) => item.index)
}

/**
 * Group the findings and server facts, attach each group's stored issue ids and mark the issues with
 * their graded class and root.
 *
 * The group keeps the highest proven class and the issue ids that came from the same finding index, so a
 * later ordinary-choice batch can write `fix`/`accept`/`backlog` back to the exact issues and close them.
 * Issue classification and root are server facts recorded beside (never inside) the old `mustFix` flag.
 * @param options - `{ findings, context, newIssues, issues }`
 * @returns `{ groups, issues }`
 */
function gradedGroupsOf({ findings, context, newIssues, issues }) {
  const groups = groupFindings(findings, context).groups
  const order = findingIssueOrderOf(findings)
  const issueIdByIndex = new Map()
  if (order.length === (Array.isArray(newIssues) ? newIssues.length : -1)) {
    order.forEach((findingIndex, position) => issueIdByIndex.set(findingIndex, newIssues[position].id))
  }
  for (const group of groups) {
    const ids = []
    for (const member of Array.isArray(group.members) ? group.members : []) {
      if (!Number.isInteger(member?.index)) continue
      const id = issueIdByIndex.get(member.index)
      if (id !== undefined) ids.push(id)
    }
    group.issueIds = [...new Set(ids)]
  }
  const groupByIssue = new Map()
  for (const group of groups) {
    for (const id of group.issueIds) groupByIssue.set(id, group)
  }
  const marked = (Array.isArray(issues) ? issues : []).map((issue) => {
    if (!isPlainObject(issue)) return issue
    const group = groupByIssue.get(issue.id)
    if (group === undefined) return issue
    return { ...issue, classification: group.classification, rootId: group.rootId }
  })
  return { groups, issues: marked }
}

/** The server-fact root the published paired-measurement verdict is grouped under. */
const MEASUREMENT_FACT_ROOT = 'fact:measurement:paired'

/**
 * Whether this frozen policy really requires a paired measurement with a readable frozen rule identity.
 *
 * A Slice whose policy never froze a measurement has nothing a late supplement could continue on, so it
 * may never open the entrance that arranges a new controlled review for one.
 * @param policy - the frozen policy of one Slice
 * @returns true only when the category is required and the frozen rule identity is readable
 */
function frozenMeasurementRequirementOf(policy) {
  if (!isPlainObject(policy)) return false
  const required = (Array.isArray(policy.requirements?.evidence) ? policy.requirements.evidence : [])
    .map(gradingTextOf)
    .includes(MEASUREMENT_CATEGORY)
  return required && frozenMeasurementOf(policy) !== null
}

/**
 * The identity of every paired-measurement original the grading basis really carries.
 *
 * One key is one real registered run of one registration batch: its registration id, its registration
 * root and its run id. The list is what proves that late evidence was only appended: an original that
 * disappeared or was swapped changes it, and a really new original shows up as a key the receipt never
 * saw.
 * @param target - one Slice record
 * @param options - `{ evidence }`; the receipt's frozen required-evidence basis, or null for the live one
 * @returns the keys in stable order
 */
function measurementOriginalKeysOf(target, { evidence = null } = {}) {
  const basis = Array.isArray(evidence) ? evidence : deliveryGradingEvidenceBasisOf(target)
  const keys = new Set()
  for (const entry of Array.isArray(basis) ? basis : []) {
    if (!isPlainObject(entry) || !isPlainObject(entry.measurement)) continue
    const registrationId = gradingTextOf(entry.registration?.registrationId)
    const root = gradingTextOf(entry.registration?.root)
    const runId = gradingTextOf(entry.run?.runId)
    if (registrationId === '' || root === '' || runId === '') continue
    keys.add(`${registrationId}\u0001${root}\u0001${runId}`)
  }
  return [...keys].sort()
}

/**
 * The measurement-original keys one received round really wrote, or null when the receipt has none.
 * @param verify - the stored verification record of one round
 * @returns the stored keys, or null for a receipt written before this list existed
 */
function storedMeasurementKeysOf(verify) {
  if (!Array.isArray(verify?.measurementOriginalKeys)) return null
  return verify.measurementOriginalKeys.map(gradingTextOf).filter((key) => key !== '')
}

/**
 * The evidence version of one round without the paired-measurement contribution.
 *
 * The published measurement verdict is the one server fact that may still arrive after a round was
 * received, so a receipt stores this digest beside its evidence version. With `dropEntries` the ledger
 * entries that carry a measurement are left out as well: that digest proves that nothing but the
 * measurement itself moved, which is what a new controlled review of the same candidate may be arranged
 * for; without it the digest proves that not even a new measurement original arrived, which is the only
 * case in which the round that already read everything may continue.
 * @param target - one Slice record
 * @param options - `{ generation, partId, round, groups, evidence, dropEntries }`; `evidence` is the
 *   receipt's frozen required-evidence basis, or null for the live one
 * @returns the lowercase hex digest, or '' when it cannot be computed
 */
function nonMeasurementVersionOf(target, {
  generation, partId, round, groups, evidence = null, dropEntries = false
}) {
  try {
    const view = deliveryGradingVersionViewOf(target, { evidence })
    const deliveryV2 = { ...view.deliveryV2 }
    delete deliveryV2.measurement
    if (dropEntries === true) {
      deliveryV2.evidence = (Array.isArray(deliveryV2.evidence) ? deliveryV2.evidence : [])
        .filter((entry) => !isPlainObject(entry?.measurement))
    }
    return evidenceVersionOf({ ...view, deliveryV2 }, { generation, part: partId, round, groups })
  } catch {
    return ''
  }
}

/**
 * Whether the published paired-measurement verdict really answers this binding as a measurement.
 *
 * A synthetic replay, an unbound registration, a wrong version or an over-threshold verdict never
 * answers anything: the empty-group allowance below is limited to a verdict that is bound to this very
 * candidate, policy and check, passed its frozen rule and was verified on a real target machine.
 * @param slice - one Slice record
 * @returns true only for a bound, passed, target-machine-verified verdict of this binding
 */
function answeredRealMeasurementOf(slice) {
  const verdict = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2.measurement : null
  if (!isPlainObject(verdict)) return false
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (candidate === null || policy === null || !isPlainObject(lastCheck)) return false
  return gradingTextOf(verdict.candidateId) === gradingTextOf(candidate.candidateId)
    && gradingTextOf(verdict.policyId) === gradingTextOf(policy.policyId)
    && verdict.check === lastCheck.n
    && gradingTextOf(verdict.status) === 'pass'
    && verdict.bound === true
    && verdict.usableAsDeliveryEvidence === true
    && verdict.targetMachineVerified === true
    && verdict.synthetic !== true
    && verdict.notRealMeasurement !== true
}

/**
 * The re-bound round of a late paired-measurement supplement, or null when there is none.
 *
 * A round continues from a late supplement only when every other part of its basis is provably the
 * same one the receipt judged: the same plan generation, part and round, the same candidate frozen by
 * the same last check under the same policy, and a non-measurement digest that still equals the one
 * stored with the receipt. Only the measurement fact is re-derived, from the published verdict of this
 * very binding: an answered measurement removes the fact, an over-threshold one turns it into a hard
 * fact, and every pending state keeps it. Nothing else in the stored groups, decisions or history moves.
 * @param options - `{ module, slice, verify, partId, round }`
 * @returns `{ generation, groups, evidenceVersion, nonMeasurementVersion, answered }`, or null
 */
function measurementSupplementRebindOf({ module, slice, verify, partId, round }) {
  if (!isTeamDelivery(slice) || !isPlainObject(verify)) return null
  if (!Array.isArray(verify.groups) || verify.groups.length === 0) return null
  const generation = planGenerationOf(module)
  if (!Number.isInteger(verify.generation) || verify.generation !== generation) return null
  if (gradingTextOf(verify.part) !== partId || verify.round !== round) return null
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  if (candidate === null || policy === null) return null
  if (gradingTextOf(candidate.policyId) !== gradingTextOf(policy.policyId)) return null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(lastCheck) || !Number.isInteger(lastCheck.n)) return null
  if (gradingTextOf(candidate.snapshotId) !== gradingTextOf(lastCheck.commit)) return null
  const storedVersion = gradingTextOf(verify.evidenceVersion)
  const storedNonMeasurement = gradingTextOf(verify.nonMeasurementVersion)
  // A receipt written before this digest existed can never be continued on a late supplement.
  if (storedVersion === '' || storedNonMeasurement === '') return null
  const storedKeys = storedMeasurementKeysOf(verify)
  // A receipt written before this list existed can never be continued on a late supplement either.
  if (storedKeys === null) return null
  const currentKeys = measurementOriginalKeysOf(slice)
  // The originals this round read are the only ones it may consume: a really new original needs a new
  // controlled review, and an original that disappeared or was swapped never continues the round.
  if (currentKeys.length !== storedKeys.length
    || currentKeys.some((key, index) => key !== storedKeys[index])) return null
  let currentVersion = ''
  try {
    currentVersion = evidenceVersionOf(deliveryGradingVersionViewOf(slice), {
      generation, part: partId, round, groups: verify.groups
    })
  } catch {
    return null
  }
  if (currentVersion === storedVersion) return null
  const currentNonMeasurement = nonMeasurementVersionOf(slice, {
    generation, partId, round, groups: verify.groups
  })
  if (currentNonMeasurement === '' || currentNonMeasurement !== storedNonMeasurement) return null
  const facts = measurementGradingFactsOf(slice, { policy, candidate, check: lastCheck })
  const storedGroup = verify.groups.find((group) => gradingTextOf(group?.rootId) === MEASUREMENT_FACT_ROOT) ?? null
  const rebuilt = groupFindings([], { facts }).groups
    .find((group) => gradingTextOf(group.rootId) === MEASUREMENT_FACT_ROOT) ?? null
  const nextGroups = verify.groups.filter((group) => gradingTextOf(group?.rootId) !== MEASUREMENT_FACT_ROOT)
  if (rebuilt !== null) {
    nextGroups.push({
      ...rebuilt,
      issueIds: Array.isArray(storedGroup?.issueIds) ? storedGroup.issueIds : [],
      history: Array.isArray(storedGroup?.history) ? storedGroup.history : []
    })
  }
  let nextVersion = ''
  try {
    nextVersion = evidenceVersionOf(deliveryGradingVersionViewOf(slice), {
      generation, part: partId, round, groups: nextGroups
    })
  } catch {
    return null
  }
  // The stored digest always belongs to the groups that are stored with it, so a second supplement is
  // judged against the re-bound round and never against the receipt's first grouping.
  const nextNonMeasurement = nonMeasurementVersionOf(slice, {
    generation, partId, round, groups: nextGroups
  })
  if (nextNonMeasurement === '') return null
  return {
    generation,
    groups: nextGroups,
    evidenceVersion: nextVersion,
    nonMeasurementVersion: nextNonMeasurement,
    answered: rebuilt === null
  }
}

/**
 * Whether an open verification round may arrange a new controlled review of the very same candidate
 * because a late paired-measurement supplement added originals the received round never read.
 *
 * The old read never stands in for a new original: a round whose basis moved may only be continued by a
 * review that really read what was added. This answers true only when the candidate, the last check, the
 * frozen policy, the plan generation, the part and the round are still the ones the open round judged,
 * and when nothing but the measurement moved since the receipt. A changed candidate, a new check, a
 * different policy or any other new original stays refused exactly as before.
 * @param options - `{ module, slice }`
 * @returns `{ candidateId, check, round }`, or null
 */
function lateMeasurementSupplementRoundOf({ module, slice, verify: explicitVerify = null }) {
  if (!isTeamDelivery(slice)) return null
  const verify = explicitVerify !== null ? explicitVerify : (isPlainObject(slice.verify) ? slice.verify : null)
  if (verify === null || !Array.isArray(verify.groups) || verify.groups.length === 0) return null
  const partId = usageKey(slice)
  const round = Number.isInteger(verify.round) ? verify.round : null
  if (round === null || gradingTextOf(verify.part) !== partId) return null
  const generation = planGenerationOf(module)
  if (!Number.isInteger(verify.generation) || verify.generation !== generation) return null
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  if (candidate === null || policy === null) return null
  if (gradingTextOf(candidate.policyId) !== gradingTextOf(policy.policyId)) return null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(lastCheck) || !Number.isInteger(lastCheck.n)) return null
  if (gradingTextOf(candidate.snapshotId) !== gradingTextOf(lastCheck.commit)) return null
  // The frozen policy must really require this measurement: a Slice that never froze a
  // paired-measurement rule has nothing a late supplement could continue on.
  if (!frozenMeasurementRequirementOf(policy)) return null
  // An unfinished adjudication or a parked stage marker is never pushed aside by a late supplement.
  const pendingArbitration = arbitrationOf(slice)
  if (isPlainObject(pendingArbitration) && pendingArbitration.ingestedAt === null) return null
  if (isPlainObject(slice?.pendingNextPart) || isPlainObject(slice?.reviewRecovery)
    || isPlainObject(slice?.contractReverify)) return null
  const storedKeys = storedMeasurementKeysOf(verify)
  if (storedKeys === null) return null
  const currentKeys = measurementOriginalKeysOf(slice)
  // Old originals may only be appended to: one that disappeared or was swapped closes this entrance,
  // and without a really new original there is nothing a new controlled review would have to read.
  if (!storedKeys.every((key) => currentKeys.includes(key))) return null
  if (!currentKeys.some((key) => !storedKeys.includes(key))) return null
  const storedFree = gradingTextOf(verify.measurementFreeVersion)
  if (storedFree === '') return null
  const currentFree = nonMeasurementVersionOf(slice, {
    generation, partId, round, groups: verify.groups, dropEntries: true
  })
  if (currentFree === '' || currentFree !== storedFree) return null
  return { candidateId: gradingTextOf(candidate.candidateId), check: lastCheck.n, round }
}

/**
 * Validate the stored grading of an open verification round before reviewing its groups.
 * @param options - `{ module, slice, verify, partId, round }`
 * @returns a Chinese sentence when the stored groups cannot be tied to this round, or ''
 */
function verifyGradingProblemOf({ module, slice, verify, partId, round }) {
  if (!isPlainObject(verify)) return ''
  // A V2 verification round is defined by its stored grading groups and their generation/evidence
  // version. A missing block is not an older-protocol round and must never fall back to the old two
  // generations' plan; it stops until the receipt or the recovery flow supplies the real groups.
  if (!Array.isArray(verify.groups) || verify.groups.length === 0) {
    if (!isTeamDelivery(slice)) return ''
    // Legacy arbitration-only rounds keep their existing behavior: an in-flight arbitration receipt may
    // still be taken back, and an isolated V2 pilot that never fixed a formal channel keeps its old path.
    // Any other V2 verify record without grading groups is a damaged/old round and must not fall back.
    const pendingArbitration = arbitrationOf(slice)
    if (isPlainObject(pendingArbitration) && pendingArbitration.ingestedAt === null) return ''
    if (!deliveryChannelFixedOf(slice)) return ''
    // A round whose every stored fact was the paired measurement carries no group once a late supplement
    // of the same candidate, check and frozen policy really answered it. That is not a damaged record,
    // and it is proven, not assumed: the digest the receipt stored for everything but the measurement
    // still has to reproduce on the current record, which re-proves candidate, policy, check and the
    // received review original of this very part and round, and the published verdict has to be a bound,
    // passed, target-machine-verified measurement of that binding. A synthetic replay never qualifies.
    const storedNonMeasurement = gradingTextOf(verify.nonMeasurementVersion)
    if (storedNonMeasurement !== '' && answeredRealMeasurementOf(slice)
      && nonMeasurementVersionOf(slice, {
        generation: planGenerationOf(module), partId, round, groups: []
      }) === storedNonMeasurement) return ''
    return '这一片走 V2 交付协议，但核实记录缺少证据分组：不能退回旧两代核实流程；先重新收审查，或等恢复流程补齐分组、代次和证据版'
  }
  const generation = planGenerationOf(module)
  if (!Number.isInteger(verify.generation) || verify.generation !== generation) {
    return `这一轮核实的计划代次（${String(verify.generation ?? '空')}）和当前计划代次（${generation}）对不上：先重新收审查`
  }
  if (gradingTextOf(verify.part) !== partId || verify.round !== round) {
    return '这一轮核实记录里的段或轮次和当前轮对不上：旧轮的分组不能当这一轮的结论'
  }
  let computed = ''
  try {
    computed = evidenceVersionOf(
      deliveryGradingVersionViewOf(slice),
      { generation, part: partId, round, groups: verify.groups }
    )
  } catch (error) {
    return `这一轮核实的证据版核对不了（${reasonOf(error)}）：先重新收审查`
  }
  if (computed !== gradingTextOf(verify.evidenceVersion)) {
    // New measurement originals arrived after this round was received: the old read may not stand in for
    // them, so the answer names the one way forward instead of the generic re-check sentence.
    if (lateMeasurementSupplementRoundOf({ module, slice, verify }) !== null) {
      return '这一轮核实的依据在收审之后多了配对性能测量的原件：旧审查没有读过它们，不能拿来顶替；'
        + '用 review-render 安排同一候选、同一检查、同一冻结政策的新受控审查，实际读过新增原件后再核实'
    }
    return '这一轮核实的证据版和当前候选、检查或收件对不上：先重新查或重新收审查'
  }
  return ''
}

/**
 * Why a V2 verification round may not continue from the stored candidate, check and grading, or ''.
 *
 * The candidate has to belong to the current policy and to the exact check the round judged, and the
 * stored grading (when present) has to recompute to the current evidence version. An old-protocol
 * Slice keeps its old path; this only guards records the delivery protocol owns.
 * @param options - `{ module, slice, verify, partId, round }`
 * @returns a Chinese sentence, or ''
 */
function verifyRoundProblemOf({ module, slice, verify, partId, round }) {
  if (!isTeamDelivery(slice)) return ''
  const candidate = deliveryCandidateOf(slice)
  const policy = deliveryPolicyOf(slice)
  if (candidate === null) return '这一片还没有冻结候选，不能核实当前轮的结论；先重新 check'
  if (policy === null) return '这一片的交付政策读不出来，不能核实当前轮'
  // A verification round received before a contract decision is old evidence under the new effective
  // policy: it cannot be continued. A frozen-acceptance contract drift keeps its own stop so the user
  // still gets the contract question there.
  if (frozenAcceptanceDriftOf({ module, slice }) === null) {
    const decisionDrift = policyEffectiveDecisionProblemOf({ module, slice })
    if (decisionDrift !== '') return decisionDrift
  }
  if (gradingTextOf(candidate.policyId) !== gradingTextOf(policy.policyId)) {
    return '当前候选不是按现在政策冻结的：先重新核对政策或重新 check'
  }
  const lastCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
  if (!isPlainObject(lastCheck) || !Number.isInteger(lastCheck.n)) {
    return '还没有最后一次检查记录，不能核实当前轮'
  }
  if (gradingTextOf(candidate.snapshotId) !== gradingTextOf(lastCheck.commit)) {
    return '当前候选不是最后一次检查冻结的那一份：检查之后现场或候选又变了，先重新 check'
  }
  if (gradingTextOf(verify?.part) !== '' && gradingTextOf(verify.part) !== partId) {
    return `等待核实的段（${gradingTextOf(verify.part)}）不是当前活动段（${partId}）：旧段的结论不能写进当前轮`
  }
  if (Number.isInteger(verify?.round) && verify.round !== round) {
    return `等待核实的轮次（${verify.round}）和当前轮（${round}）对不上`
  }
  return verifyGradingProblemOf({ module, slice, verify, partId, round })
}

/**
 * Re-read every paired-measurement original a round is about to consume: the real registration and the
 * archived copies, through the same trusted reader the measurement itself uses.
 *
 * The choice originals are proved by `assertChoiceCurrentOriginals`; the measurement originals are not
 * review items, so they are proved here - before the write and again inside the lock before every
 * rename - and a replaced or missing original stops the write instead of being consumed as current.
 * @param options - `{ moduleDir, slice, sliceId }`
 */
async function assertMeasurementOriginalsCurrent({ moduleDir, slice, sliceId }) {
  for (const entry of deliveryGradingEvidenceBasisOf(slice)) {
    if (!isPlainObject(entry) || !isPlainObject(entry.measurement)) continue
    const again = await reverifyOriginalEvidence({ moduleDir, sliceId, entry })
    if (!again.ok) {
      fail(`${sliceId} 迟到的配对测量原件复核没有通过（${again.problems.join('；')}）：这次没有写任何状态`)
    }
  }
}

/**
 * Re-bind an open verification round to a late paired-measurement supplement of the very same
 * candidate, check and frozen policy, or answer null when there is nothing to re-bind.
 *
 * The supplement itself stays a pure publication of evidence and verdict; this is the one write that
 * lets the open round consume it, and it is asked for the same things a receipt is: the current project
 * authorization, the site the last check froze and the received originals on disk. A moved tree, a taken
 * back grant or a replaced original leaves the round exactly as it was, so the normal refusal below
 * still stops it. The re-binding is recomputed inside the lock from the record the write really reads.
 * @param options - `{ moduleDir, current, slice, sliceId, partId, round, context }`
 * @returns `{ module, slice, plan }` after the write, or null when nothing was written
 */
async function rebindMeasurementSupplement({ moduleDir, current, slice, sliceId, partId, round, context }) {
  const plan = measurementSupplementRebindOf({
    module: current, slice, verify: isPlainObject(slice?.verify) ? slice.verify : null, partId, round
  })
  if (plan === null) return null
  // A Slice that already fixed its channel may only be moved by an instance that really carries the
  // delivery adapter: losing it must never become a way to advance a locked Slice.
  const adapterProblem = builtinDispatchProblemOf(slice, context)
  if (adapterProblem !== '') fail(adapterProblem)
  // An unfinished adjudication or a parked stage marker is never pushed aside by a late supplement.
  const pendingArbitration = arbitrationOf(slice)
  if (isPlainObject(pendingArbitration) && pendingArbitration.ingestedAt === null) return null
  if (isPlainObject(slice?.pendingNextPart) || isPlainObject(slice?.reviewRecovery)
    || isPlainObject(slice?.contractReverify)) return null
  let deliveryGate = null
  if (formalDeliveryOn(context)) {
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
  }
  // The site must still be the one this round judged; a moved tree is not re-bound here, the normal
  // tree-move refusal of `review-verify` voids the round instead.
  try {
    await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  } catch {
    return null
  }
  // The received originals are files on disk: a replaced original must never be consumed as current.
  await assertChoiceCurrentOriginals({ moduleDir, module: current, slice, sliceId, partId, round, context })
  // The measurement originals this round will consume are files too: their real registration and their
  // archived copies are re-read before the write, and again inside the lock.
  await assertMeasurementOriginalsCurrent({ moduleDir, slice, sliceId })
  // The same look is repeated inside the lock, on the record this write really reads and again before
  // every attempt is renamed: the site, the authorization and the received originals are re-proved
  // there, so a re-bound round is never written on a view that moved while the call waited.
  const assertLockedSource = async (source, when) => {
    if (!isPlainObject(source) || !Array.isArray(source.slices)) {
      fail(`${sliceId} 锁内源记录不可用（${when}），不能按迟到的测量补证重绑这一轮；这次没有写任何状态`)
    }
    const sourceSlice = findSlice(source, sliceId)
    if (!isPlainObject(sourceSlice) || String(sourceSlice.status ?? '') !== 'verifying') {
      fail(`${sliceId} 锁内源记录的状态已经变了（${when}），不能用旧依据重绑这一轮；这次没有写任何状态`)
    }
    await assertTreeMatchesLastCheck(moduleDir, source, sourceSlice, context)
    await assertChoiceCurrentOriginals({
      moduleDir, module: source, slice: sourceSlice, sliceId, partId, round, context
    })
    await assertMeasurementOriginalsCurrent({ moduleDir, slice: sourceSlice, sliceId })
  }
  const options = deliveryGate === null
    ? {
      beforeCommit: async (draft) => { await assertLockedSource(draft, '提交前') },
      beforeSelect: async (selection = {}) => { await assertLockedSource(selection?.original ?? null, '改名忙重试前') }
    }
    : {
      ...deliveryGate.optionsOf({
        beforeCommit: async (draft) => { await assertLockedSource(draft, '提交前') }
      }),
      beforeSelect: async (selection = {}) => {
        if (typeof deliveryGate.assertOf === 'function') deliveryGate.assertOf(selection?.original ?? null)
        await assertLockedSource(selection?.original ?? null, '改名忙重试前')
      }
    }
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    const locked = measurementSupplementRebindOf({
      module: draft, slice: target, verify: isPlainObject(target?.verify) ? target.verify : null, partId, round
    })
    if (locked === null) {
      fail(`${sliceId} 锁内记录已经变了：这次没有按迟到的测量补证重绑这一轮，请重新读取当前状态`)
    }
    target.verify = {
      ...target.verify,
      groups: locked.groups,
      evidenceVersion: locked.evidenceVersion,
      nonMeasurementVersion: locked.nonMeasurementVersion
    }
    const reviews = Array.isArray(target.reviews) ? target.reviews : []
    const chosen = reviews.filter((record) => isPlainObject(record)
      && gradingTextOf(record.part) === partId && record.round === round
      && record.invalidated !== true && record.skipped !== true
      && record.ingestedAt !== null && record.ingestedAt !== undefined
      && isPlainObject(record.grading) && Array.isArray(record.grading.groups)).at(-1) ?? null
    if (chosen !== null) {
      target.reviews = reviews.map((record) => (record !== chosen ? record : {
        ...record,
        grading: {
          ...record.grading,
          groups: locked.groups,
          evidenceVersion: locked.evidenceVersion,
          nonMeasurementVersion: locked.nonMeasurementVersion
        }
      }))
    }
    return null
  }, options)
  const nextModule = updated.module
  return { module: nextModule, slice: findSlice(nextModule, sliceId), plan }
}

/**
 * Write the round's grading onto the draft inside the same `updateModule` write that takes the receipt.
 *
 * The review record gets the grading receipt (`generation`, candidate, part/round/check, the evidence
 * version and the groups), so a closed round keeps its classification facts; the open verification gets
 * the same version and groups for the choice batch that follows. Both are computed on the draft after
 * the receipt (`ingestedAt`, `resultSha12`, host-verified submission) is already written.
 * @param target - the Slice draft inside the write
 * @param options - `{ reviewIndex, groups, issues, generation, partId, round, check, at, verifyIssueIds }`
 * @returns `{ evidenceVersion, grading }`
 */
function writeGradingOnDraft(target, {
  reviewIndex, groups, issues, generation, partId, round, check, at, verifyIssueIds = null
}) {
  target.issues = issues
  // Both the stored version and its recomputation use only the records that are a real judgement basis:
  // the projected synchronous verifications and the required evidence categories. The required evidence
  // list is frozen with the receipt, because closing the round may add the independent-review entry
  // right after this write; that later entry must not make the stored receipt version look stale.
  const targetCandidate = deliveryCandidateOf(target)
  // A skipped-check material round that did not freeze the current candidate (no candidate yet, or a
  // candidate of another snapshot) has no candidate/check binding to compute an evidence version on.
  // Its grading is recorded as this round's opinions with an empty version, so every later gate treats
  // it as unusable for a pass or an ordinary choice instead of borrowing the old candidate.
  const materialNonCurrent = materialReviewOf(check)
    && (targetCandidate === null
      || gradingTextOf(targetCandidate.snapshotId) !== gradingTextOf(check.commit))
  const evidenceBasis = deliveryGradingEvidenceBasisOf(target)
  const evidenceVersion = materialNonCurrent
    ? ''
    : evidenceVersionOf(
      deliveryGradingVersionViewOf(target, { evidence: evidenceBasis }),
      { generation, part: partId, round, groups }
    )
  // The digest of everything the receipt judged except the paired measurement: a later supplement that
  // leaves this unchanged is the only kind of late evidence this round may consume itself.
  const nonMeasurementVersion = materialNonCurrent
    ? ''
    : nonMeasurementVersionOf(target, { generation, partId, round, groups, evidence: evidenceBasis })
  // The same digest without the measurement originals as well: it proves that nothing but the measurement
  // moved, which is what lets a new controlled review of this very candidate be arranged.
  const measurementFreeVersion = materialNonCurrent
    ? ''
    : nonMeasurementVersionOf(target, {
      generation, partId, round, groups, evidence: evidenceBasis, dropEntries: true
    })
  // The identity of the measurement originals this receipt really read: a later supplement may only
  // add to that list, and a really new original is the one thing that needs a new controlled review.
  const measurementOriginalKeys = materialNonCurrent
    ? []
    : measurementOriginalKeysOf(target, { evidence: evidenceBasis })
  const grading = {
    generation,
    candidateId: gradingTextOf(targetCandidate?.candidateId),
    part: partId,
    round,
    check: check.n,
    commit: gradingTextOf(check.commit),
    evidenceVersion,
    nonMeasurementVersion,
    measurementFreeVersion,
    measurementOriginalKeys,
    evidence: evidenceBasis,
    groups,
    at
  }
  target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((record, index) => (
    index === reviewIndex ? { ...record, grading } : record
  ))
  if (Array.isArray(verifyIssueIds)) {
    target.verify = {
      part: partId,
      round,
      issueIds: verifyIssueIds,
      at,
      generation,
      evidenceVersion,
      nonMeasurementVersion,
      measurementFreeVersion,
      measurementOriginalKeys,
      groups
    }
  }
  return { evidenceVersion, nonMeasurementVersion, measurementFreeVersion, measurementOriginalKeys, grading }
}

/** How many groups of the current round landed in each of the five classes. */
function gradingSummaryOf(groups) {
  const counts = { hard: 0, missing: 0, dispute: 0, ordinary: 0, lead: 0 }
  for (const group of Array.isArray(groups) ? groups : []) {
    const classification = gradingTextOf(group?.classification)
    if (Object.hasOwn(counts, classification)) counts[classification] += 1
  }
  return counts
}

/** One Chinese sentence naming the five class counts of a graded round. */
function gradingSummaryTextOf(groups) {
  const counts = gradingSummaryOf(groups)
  return `证据分级：hard ${counts.hard} 个、missing ${counts.missing} 个、dispute ${counts.dispute} 个、`
    + `ordinary ${counts.ordinary} 个、lead ${counts.lead} 个`
}

// ---------------------------------------------------------------------------
// V2 fix / reopen / arbitration / budget consumer (task-8 item 1)
// ---------------------------------------------------------------------------

/** Risk order of the five evidence classes, for judging whether a re-report really reopened a root. */

/** The recorded ordinary-choice decision of one group: stored on the group first, then in the ledger. */
function v2GroupDecisionOf(slice, verify, group) {
  if (isPlainObject(group?.decision) && gradingTextOf(group.decision.outcome) !== '') return group.decision
  const decisions = Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []
  const candidateId = gradingTextOf(deliveryCandidateOf(slice)?.candidateId)
  const evidenceVersion = gradingTextOf(verify?.evidenceVersion)
  const part = gradingTextOf(verify?.part)
  const round = Number.isInteger(verify?.round) ? verify.round : null
  return decisions.find((decision) => isPlainObject(decision)
    && gradingTextOf(decision.kind) === 'ordinary-choice'
    && gradingTextOf(decision.groupId) === gradingTextOf(group?.groupId)
    && gradingTextOf(decision.part) === part
    && decision.round === round
    && (candidateId === '' || gradingTextOf(decision.candidateId) === candidateId)
    && (evidenceVersion === '' || gradingTextOf(decision.evidenceVersion) === evidenceVersion)) ?? null
}

/** Issue ids named by one graded group, in stored order. */
function v2GroupIssueIdsOf(group) {
  return [...new Set((Array.isArray(group?.issueIds) ? group.issueIds : [])
    .map(gradingTextOf).filter((id) => id !== ''))]
}

/**
 * Read the current V2 verification round into the facts the decision needs.
 *
 * Only server-written records are read: the stored groups, their ordinary-choice decisions, the stored
 * issue records. A group that the server settled by a prior same-root decision or moved to the rule
 * backlog is not an open blocker. A hard/missing/dispute group stays a blocker even when a user closed
 * its issue by `resolve`; only an arbitration conclusion (`refuted`/`downgrade`) resolves such a group.
 * @param options - `{ slice, verify, partId, issues }`
 * @returns the grouped facts: blocking groups, fixable issues, pending ordinary groups and contract issues
 */
function v2VerifyAssessmentOf({ slice, verify, partId, issues }) {
  const list = Array.isArray(issues) ? issues : (Array.isArray(slice?.issues) ? slice.issues : [])
  const allById = new Map(list.filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]).filter(([id]) => id !== ''))
  const openPartIssues = list.filter((issue) => isPlainObject(issue) && issue.status !== 'closed'
    && (gradingTextOf(issue.part) === '' || gradingTextOf(issue.part) === partId))
  const openById = new Map(openPartIssues.map((issue) => [gradingTextOf(issue.id), issue]).filter(([id]) => id !== ''))
  const groups = Array.isArray(verify?.groups) ? verify.groups.filter(isPlainObject) : []
  const groupUserContractSettledOf = (group) => {
    const ids = v2GroupIssueIdsOf(group)
    return ids.length > 0 && ids.every((id) => userContractDecidedOf(allById.get(id)))
  }
  const active = groups.filter((group) => !group.priorSettled && !group.ruleBacklog
    && !groupUserContractSettledOf(group))
  const arbitrationResolvedOf = (group) => {
    const ids = v2GroupIssueIdsOf(group)
    if (ids.length === 0) return false
    return ids.every((id) => {
      const issue = allById.get(id)
      return issue !== undefined && issue.status === 'closed'
        && ['refuted', 'downgrade'].includes(gradingTextOf(issue.verifyResult))
    })
  }
  const live = active.filter((group) => !arbitrationResolvedOf(group))
  const classified = (name) => live.filter((group) => gradingTextOf(group.classification) === name)
  const openIssuesOf = (group) => v2GroupIssueIdsOf(group).map((id) => openById.get(id)).filter(Boolean)
  const hardGroups = classified('hard')
  const missingGroups = classified('missing')
  const disputeGroups = classified('dispute')
  const ordinaryGroups = classified('ordinary')
  const pendingOrdinary = []
  const fixPromiseGroups = []
  const fixPromiseIssues = []
  for (const group of ordinaryGroups) {
    const decision = v2GroupDecisionOf(slice, verify, group)
    const outcome = gradingTextOf(decision?.outcome)
    if (outcome === '') {
      // A contract-category group is handled by the contract stop, never as an ordinary choice.
      if (v2GroupIssueIdsOf(group).some((id) => gradingTextOf(allById.get(id)?.category) === 'contract')) continue
      pendingOrdinary.push(group)
      continue
    }
    if (outcome !== 'fix') continue
    const ids = v2GroupIssueIdsOf(group)
    const closed = ids.length > 0 && ids.every((id) => gradingTextOf(allById.get(id)?.status) === 'closed')
    if (closed) continue
    fixPromiseGroups.push(group)
    fixPromiseIssues.push(...openIssuesOf(group))
  }
  const hardIssues = hardGroups.flatMap(openIssuesOf)
  const hardWithoutIssues = hardGroups.filter((group) => openIssuesOf(group).length === 0)
  const disputeIssues = disputeGroups.flatMap(openIssuesOf)
  const confirmedDisputeIssues = disputeIssues.filter((issue) => gradingTextOf(issue.verifyResult) === 'confirmed')
  const openDisputeIssues = disputeIssues.filter((issue) => gradingTextOf(issue.verifyResult) !== 'confirmed')
  const fixMap = new Map()
  for (const issue of [...hardIssues, ...fixPromiseIssues, ...confirmedDisputeIssues]) {
    const id = gradingTextOf(issue.id)
    if (id !== '') fixMap.set(id, issue)
  }
  // Contract blocks are not removed by a Lead choice, an automatic backlog move or a Reviewer verdict;
  // only an explicit user contract decision covers the issue (the old evidence remains on record).
  const contractIssues = list.filter((issue) => isPlainObject(issue)
    && gradingTextOf(issue.category) === 'contract'
    && !userContractDecidedOf(issue)
    && (gradingTextOf(issue.part) === '' || gradingTextOf(issue.part) === partId))
  return {
    groups,
    activeGroups: live,
    hardGroups,
    hardIssues,
    hardWithoutIssues,
    missingGroups,
    disputeGroups,
    disputeIssues,
    openDisputeIssues,
    ordinaryGroups,
    pendingOrdinary,
    fixPromiseGroups,
    fixPromiseIssues,
    fixIssues: [...fixMap.values()],
    contractIssues,
    priorSettled: groups.filter((group) => Boolean(group.priorSettled)),
    ruleBacklog: groups.filter((group) => group.ruleBacklog === true)
  }
}

/** Stable text of one verifiable fact value: key order never decides whether a root reopened. */
function stableMaterialTextOf(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableMaterialTextOf(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${stableMaterialTextOf(value[key])}`).join(',')}}`
  }
  if (value === undefined) return 'null'
  return JSON.stringify(value)
}

/**
 * The structural facts a same-root re-report has to change before the root is reopened without a new
 * measured observation.
 *
 * Only server-verifiable structure takes part: the real entrance (entry), reachability, category and
 * location (file, line). The finding's prose (issue, impact, evidence, fix, trigger path,
 * why-not-closed), the Reviewer's own claims about severity, mustFix, the three failureCondition
 * segments, the suggested acceptance cases and the self-reported repair origin/risk/failure are
 * deliberately left out: changing that self-report is not evidence, so it must neither reopen a root
 * nor force a new choice by itself. A real consequence change has to show up in the trusted observation
 * comparison below, and a new entrance, reachability or location reopens through this material.
 */
function gradingMaterialOfIssue(issue) {
  return stableMaterialTextOf({
    entry: gradingTextOf(issue?.entry) || null,
    reachability: gradingTextOf(issue?.reachability) || null,
    category: gradingTextOf(issue?.category),
    file: gradingTextOf(issue?.file),
    line: Number.isInteger(issue?.line) ? issue.line : null
  })
}

/**
 * The trustworthy structured observation lines of one check, bound to that check's snapshot and patch.
 *
 * Only plugin-run passed test commands that printed well-formed observation lines with no collection
 * problem count. The current check requires its records to be still non-stale; an older check (the one a
 * prior round judged) keeps its records even after a later check marked them stale. Each entry carries
 * the complete same-condition identity (command name, command line, cwd and the frozen settings: timeout,
 * declared inputs and their digest and the environment digest) so only the very same command and input
 * can be compared.
 * @param options - `{ slice, check, staleAllowed }`
 * @returns observation entries `{ key, name, input, actual }`
 */
function observationProvidersOf({ slice, check, staleAllowed = false }) {
  const entries = []
  const n = Number.isInteger(check?.n) ? check.n : null
  if (n === null) return entries
  const commit = gradingTextOf(check?.commit)
  const patchSha256 = gradingTextOf(check?.patchSha256)
  for (const record of Array.isArray(slice?.verifications) ? slice.verifications : []) {
    if (!isPlainObject(record)) continue
    if (gradingTextOf(record.by) !== 'plugin' || gradingTextOf(record.kind) !== 'test') continue
    if (record.check !== n) continue
    if (gradingTextOf(record.snapshot) !== commit) continue
    if (patchSha256 !== '' && gradingTextOf(record.patchSha256) !== patchSha256) continue
    if (record.passed !== true || record.exitCode !== 0) continue
    if (record.skipped === true || record.reused === true || record.cancelled === true || record.timedOut === true) continue
    if (staleAllowed !== true && record.stale === true) continue
    const block = record.observations
    if (!isPlainObject(block) || gradingTextOf(block.provider) !== 'test') continue
    if (!Array.isArray(block.lines) || !Array.isArray(block.problems) || block.problems.length > 0) continue
    const settings = isPlainObject(block.settings) ? block.settings : null
    if (settings === null || !Number.isInteger(settings.timeoutMinutes) || settings.timeoutMinutes < 1) continue
    if (typeof settings.inputsDigest !== 'string' || typeof settings.environmentDigest !== 'string'
      || settings.environmentDigest === '') continue
    const name = gradingTextOf(record.name)
    const command = typeof record.command === 'string' ? record.command : ''
    const cwd = typeof record.cwd === 'string' ? record.cwd : ''
    if (name === '' || command === '' || cwd === '') continue
    const key = stableMaterialTextOf([
      name, command, cwd, settings.timeoutMinutes, settings.inputs ?? null, settings.inputsDigest,
      settings.environmentDigest
    ])
    for (const line of block.lines) {
      if (!isPlainObject(line) || !Object.hasOwn(line, 'input') || !Object.hasOwn(line, 'actual')) continue
      entries.push({ key, name, input: line.input, actual: line.actual })
    }
  }
  return entries
}

/** The one provider for a claimed case (`{ test?, input }`), or null when none/ambiguous. */
function observationForClaim(providers, claim, requiredKey = null) {
  const pool = claim.test === '' ? providers : providers.filter((entry) => entry.name === claim.test)
  const inputKey = stableMaterialTextOf(claim.input)
  const matches = pool.filter((entry) => stableMaterialTextOf(entry.input) === inputKey
    && (requiredKey === null || entry.key === requiredKey))
  return matches.length === 1 ? matches[0] : null
}

/**
 * The round whose review produced the decision a same-root re-report is being judged against.
 *
 * The carried-over decision is the one the original closed issue actually carries (a recorded choice
 * outcome or a user ruling). A superseded repeat carries none and points back to the issue that named
 * the decision; the newest issue with a real decision wins when a root was re-decided later. Binding
 * the prior observation to this round - not to the newest finished review of the part - keeps a round
 * that never re-reported this root from replacing the evidence the decision was really based on.
 *
 * A `fixed` ending is judged by the check that really proved it, not by the round that first found the
 * problem or by an earlier fix choice: a review verdict points at the round of the effective closing
 * verdict, and a machine closure points at its recorded check triple (`machineCheck`) instead of any
 * round, so this function returns null for a machine-proven fix. Only a genuine accept/backlog ruling
 * keeps the round that decided it.
 * @param options - `{ slice, originals, priorOriginal, priorOutcome }`
 * @returns the round number, or null when no decision round can be identified
 */
function priorDecisionSourceRoundOf({ slice, originals, priorOriginal, priorOutcome = '' }) {
  const list = Array.isArray(originals) ? originals.filter(isPlainObject) : []
  if (priorOutcome === 'fixed') {
    const issues = [...list, ...(isPlainObject(priorOriginal) ? [priorOriginal] : [])]
    // A machine-proven fix carries its own check triple; there is no review round to bind the proof to.
    if (issues.some((issue) => issue.closedBy === 'machine')) return null
    // The effective closing verdict is the last verdict of a closed root: a resolved verdict from the
    // re-verification round, never the round that first reported the problem or the earlier fix choice.
    let closingRound = null
    for (const issue of issues) {
      const verdicts = Array.isArray(issue.verdicts) ? issue.verdicts : []
      const last = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null
      if (!isPlainObject(last) || gradingTextOf(last.status) !== 'resolved') continue
      if (Number.isInteger(last.round) && (closingRound === null || last.round > closingRound)) {
        closingRound = last.round
      }
    }
    if (closingRound !== null) return closingRound
  }
  let chosen = null
  for (const issue of list) {
    if (!Number.isInteger(issue.round) || issue.round < 1) continue
    const decided = gradingTextOf(issue.choiceOutcome) !== '' || isPlainObject(issue.userDecision)
    if (decided && (chosen === null || issue.round > chosen)) chosen = issue.round
  }
  if (chosen !== null) return chosen
  const decisionId = gradingTextOf(priorOriginal?.priorDecisionId)
  if (decisionId !== '') {
    const decisions = Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []
    const decision = decisions.find((entry) => isPlainObject(entry)
      && gradingTextOf(entry.kind) === 'ordinary-choice'
      && gradingTextOf(entry.decisionId) === decisionId)
    if (decision !== undefined && Number.isInteger(decision.round)) return decision.round
  }
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const issue = list[index]
    if (issue.supersededByPrior === true && Number.isInteger(issue.priorRound)) return issue.priorRound
  }
  return Number.isInteger(priorOriginal?.round) ? priorOriginal.round : null
}

/**
 * The recorded check triple of a machine-proven fix among the carried-over issues, or null.
 * @param options - `{ originals, priorOriginal }`
 * @returns `{ n, commit, patchSha256 }` of the machine check, or null when the root was not machine-closed
 */
function priorMachineCheckOf({ originals, priorOriginal }) {
  const list = Array.isArray(originals) ? originals.filter(isPlainObject) : []
  const ordered = [...(isPlainObject(priorOriginal) ? [priorOriginal] : []), ...list]
  for (const issue of ordered) {
    if (issue.closedBy !== 'machine' || !isPlainObject(issue.machineCheck)) continue
    return {
      n: issue.machineCheck.n ?? null,
      commit: gradingTextOf(issue.machineCheck.commit),
      patchSha256: gradingTextOf(issue.machineCheck.patchSha256)
    }
  }
  return null
}

/**
 * Whether a same-root re-report brings a verifiable measurement change from the real checks.
 *
 * A new finding may express a consequence through `repair.cases` (`{ test?, input, expected }`); that text
 * alone proves nothing. The comparison looks up the actual value the current trusted check really
 * observed for that very input and the actual value the trusted check of the carried-over decision's
 * source round observed for the same command and input. Only when both exist under the same command and
 * settings and their observed actual values differ substantively does the root reopen; a changed case,
 * changed expected value or changed wording with the same observations never does.
 * A machine-proven fix has no review round: its prior check is located by the recorded
 * `machineCheck` triple (`n`, `commit`, `patchSha256`) and only an exact single match is trusted; a
 * missing or ambiguous bind keeps the old ending instead of comparing against some other check.
 * @param options - `{ slice, partId, priorOriginal, priorDecisionRound, priorMachineCheck, newIssues }`
 * @returns true when the trusted observation of a claimed case really changed
 */
function observationChangeOf({
  slice, partId, priorOriginal, priorDecisionRound = null, priorMachineCheck = null, newIssues
}) {
  if (!isTeamDelivery(slice)) return false
  const claims = []
  for (const issue of Array.isArray(newIssues) ? newIssues : []) {
    const cases = Array.isArray(issue?.repair?.cases) ? issue.repair.cases : []
    for (const item of cases) {
      if (!isPlainObject(item) || !Object.hasOwn(item, 'input')) continue
      claims.push({
        test: typeof item.test === 'string' ? item.test.trim() : '',
        input: item.input
      })
    }
  }
  if (claims.length === 0) return false
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const currentCheck = checks.at(-1) ?? null
  if (!isPlainObject(currentCheck) || currentCheck.passed !== true) return false
  if (currentCheck.skipped === true || currentCheck.unbased === true || currentCheck.stopped === true) return false
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  let priorCheck = null
  if (isPlainObject(priorMachineCheck)) {
    const matches = checks.filter((entry) => isPlainObject(entry)
      && entry.n === priorMachineCheck.n
      && gradingTextOf(entry.commit) === priorMachineCheck.commit
      && gradingTextOf(entry.patchSha256) === priorMachineCheck.patchSha256)
    if (matches.length !== 1) return false
    priorCheck = matches[0]
  } else {
    const sourceRound = Number.isInteger(priorDecisionRound)
      ? priorDecisionRound
      : (Number.isInteger(priorOriginal?.round) ? priorOriginal.round : previousRoundOf(reviews, partId))
    const priorReview = reviews.find((review) => isPlainObject(review)
      && review.part === partId && review.round === sourceRound && review.ingestedAt != null)
    if (priorReview === undefined) return false
    priorCheck = checks.find((entry) => isPlainObject(entry) && entry.n === priorReview.check) ?? null
    if (!isPlainObject(priorCheck)) return false
  }
  const currentProviders = observationProvidersOf({ slice, check: currentCheck, staleAllowed: false })
  const priorProviders = observationProvidersOf({ slice, check: priorCheck, staleAllowed: true })
  for (const claim of claims) {
    const current = observationForClaim(currentProviders, claim)
    if (current === null) continue
    const prior = observationForClaim(priorProviders, claim, current.key)
    if (prior === null) continue
    if (stableMaterialTextOf(current.actual) !== stableMaterialTextOf(prior.actual)) return true
  }
  return false
}

/**
 * Carry earlier unresolved items of this part into the current grading.
 *
 * A re-review may answer only `previous` with `unresolved` / `refute-rejected` and file no new finding.
 * The old open items must not vanish from the round: each earlier open issue not named by a new finding
 * group is carried with its original issue ID and its original group's class/decision/executability, so
 * a hard blocker or an ordinary `fix` promise remains actionable and cannot leak into the report. A bare
 * `continues` in a new finding never removes the old high-risk issue from its own carried group.
 * @param options - `{ slice, partId, round, previousIssues, newGroups, decisions }`
 * @returns `{ groups, notes }`
 */
function carriedUnresolvedGroupsOf({ slice, partId, round, previousIssues, newGroups = [], decisions = [] }) {
  const claimed = new Set()
  for (const group of Array.isArray(newGroups) ? newGroups : []) {
    for (const id of Array.isArray(group?.issueIds) ? group.issueIds : []) {
      const text = gradingTextOf(id)
      if (text !== '') claimed.add(text)
    }
  }
  const openIssues = (Array.isArray(previousIssues) ? previousIssues : []).filter((issue) => isPlainObject(issue)
    && gradingTextOf(issue.part) === partId
    && issue.status !== 'closed'
    && !claimed.has(gradingTextOf(issue.id)))
  if (openIssues.length === 0) return { groups: [], notes: [] }
  const priorReviews = (Array.isArray(slice?.reviews) ? slice.reviews : [])
    .filter((record) => isPlainObject(record)
      && gradingTextOf(record.part) === partId
      && record.invalidated !== true && record.skipped !== true
      && record.ingestedAt !== null && record.ingestedAt !== undefined
      && Number.isInteger(record.round) && record.round < round)
    .sort((left, right) => right.round - left.round)
  const groupByIssue = new Map()
  for (const record of priorReviews) {
    for (const group of Array.isArray(record.grading?.groups) ? record.grading.groups : []) {
      if (!isPlainObject(group)) continue
      for (const id of Array.isArray(group.issueIds) ? group.issueIds : []) {
        const text = gradingTextOf(id)
        if (text !== '' && !groupByIssue.has(text)) groupByIssue.set(text, { group, round: record.round })
      }
    }
  }
  const buckets = new Map()
  for (const issue of openIssues) {
    const found = groupByIssue.get(gradingTextOf(issue.id)) ?? null
    const key = found === null
      ? `i:${gradingTextOf(issue.id)}`
      : `g:${found.round}:${gradingTextOf(found.group.groupId)}`
    if (!buckets.has(key)) buckets.set(key, { found, issues: [] })
    buckets.get(key).issues.push(issue)
  }
  const validClass = (value) => (['hard', 'missing', 'dispute', 'ordinary', 'lead'].includes(gradingTextOf(value))
    ? gradingTextOf(value) : '')
  const validOutcomes = (value) => {
    const list = (Array.isArray(value) ? value : []).map(gradingTextOf).filter((item) => CHOICE_OUTCOMES.includes(item))
    return [...new Set(list)]
  }
  const usedIds = new Set((Array.isArray(newGroups) ? newGroups : []).map((group) => gradingTextOf(group?.groupId)))
  const groups = []
  const notes = []
  for (const [key, bucket] of buckets) {
    const original = isPlainObject(bucket.found?.group) ? bucket.found.group : null
    const priorRound = Number.isInteger(bucket.found?.round) ? bucket.found.round : null
    const ids = [...new Set(bucket.issues.map((issue) => gradingTextOf(issue.id)).filter((id) => id !== ''))]
    const contractItem = bucket.issues.some((issue) => gradingTextOf(issue.category) === 'contract')
    const classification = validClass(original?.classification) || validClass(bucket.issues[0]?.classification) || 'missing'
    let groupId = original !== null && priorRound !== null
      ? `carried:r${priorRound}:${gradingTextOf(original.groupId)}`
      : `carried:${ids.join('+')}`
    while (usedIds.has(groupId)) groupId = `${groupId}+`
    usedIds.add(groupId)
    let decision = null
    if (classification === 'ordinary') {
      const ledger = decisions.find((entry) => isPlainObject(entry)
        && gradingTextOf(entry.kind) === 'ordinary-choice'
        && gradingTextOf(entry.part) === partId
        && (priorRound === null || entry.round === priorRound)
        && gradingTextOf(entry.groupId) === gradingTextOf(original?.groupId))
      if (ledger !== undefined) {
        decision = { ...ledger }
      } else {
        const fixedIssue = bucket.issues.find((issue) => gradingTextOf(issue.choiceOutcome) === 'fix')
        if (fixedIssue !== undefined) {
          decision = {
            kind: 'ordinary-choice',
            groupId: gradingTextOf(original?.groupId) || groupId,
            outcome: 'fix',
            reason: gradingTextOf(fixedIssue.choiceReason),
            part: partId,
            round: priorRound
          }
        }
      }
    }
    // Preserve the original group's executable outcomes; only a synthesized group (no prior group on
    // record) falls back to the standard ordinary outcome set instead of inventing a larger allowance.
    const allowed = classification === 'ordinary' && !contractItem
      ? (original !== null ? validOutcomes(original.allowedOutcomes) : [...CHOICE_OUTCOMES])
      : []
    const carriedGroup = {
      groupId: groupId,
      rootId: gradingTextOf(original?.rootId) || gradingTextOf(bucket.issues[0]?.rootId) || groupId,
      classification,
      selectable: classification === 'ordinary' && !contractItem && allowed.length > 0
        && (original === null || original.selectable === true),
      allowedOutcomes: allowed,
      source: gradingTextOf(original?.source) || 'carried',
      memberIds: [...new Set([
        ...(Array.isArray(original?.memberIds) ? original.memberIds.map(gradingTextOf) : []),
        ...ids
      ].filter((id) => id !== ''))],
      members: Array.isArray(original?.members) ? original.members : [],
      evidenceRefs: Array.isArray(original?.evidenceRefs) ? original.evidenceRefs : [],
      history: Array.isArray(original?.history) ? original.history : [],
      reason: gradingTextOf(original?.reason) || `第 ${priorRound ?? '?'} 轮遗留的未决项仍保留`,
      issueIds: ids,
      carried: true,
      carriedFrom: { round: priorRound, groupId: gradingTextOf(original?.groupId) || null },
      ...(decision === null ? {} : { decision: { ...decision, groupId } })
    }
    groups.push(carriedGroup)
    notes.push(`复审没有新 finding 也保留旧未决项 ${ids.join('、')}（第 ${priorRound ?? '?'} 轮 ${gradingTextOf(original?.groupId) || '原组'}）：`
      + '沿用原编号与原组可执行性，不因复审未重报而消失。')
  }
  return { groups, notes }
}

/** Mark one new issue as settled by the prior same-root decision, keeping the old reason beside it. */
function closeByPriorDecisionOf(issue, settle) {
  return {
    ...issue,
    status: 'closed',
    outcome: settle.outcome,
    priorDecisionId: settle.decisionId === '' ? null : settle.decisionId,
    priorIssueId: settle.priorIssueId,
    priorRound: settle.priorRound,
    priorReason: settle.reason,
    supersededByPrior: true
  }
}

/**
 * Settle same-root re-reports and unrelated re-review omissions before the grading is stored.
 *
 * A new finding that explicitly continues a closed root is compared on the structural facts that can
 * change the delivery judgement (entry, reachability, category, location) and on the real observed
 * values the trusted checks captured for the claimed case inputs, compared with the check of the
 * carried-over decision's own source round. Rewording the finding's prose or its
 * failureCondition/severity, changing only the Reviewer's suggested cases, or changing only the
 * self-reported repair origin/risk/failure, is not evidence and never reopens a root by itself. If
 * neither a structural fact nor a same-condition observed actual value changed, the prior closed
 * outcome stays effective: the new issue is closed with the prior outcome and reason, no new choice is
 * required and no fix/arbitration is dispatched. On a re-review, an ordinary finding that does not
 * continue any prior root is an unrelated omission: it goes to the module backlog as an automatic rule
 * entry. Everything else (a real structural fact, a changed observed actual value for a claimed case,
 * an open prior root) reopens normally and keeps old history. A prior record closed as `invalidated`
 * by a voided round is only history: it never settles or absorbs this round's report, so the current
 * ordinary group stays selectable and a current hard item keeps blocking.
 * @param options - `{ module, slice, groups, issues, priorOriginalIssues, priorNowIssues, decisions, partId,
 *   round, isRecheck, at }`
 * @returns `{ groups, issues, autoBacklogEntries, notes }`
 */
function settleGradedGroupsOf({
  module: _module, slice, groups, issues, priorOriginalIssues, priorNowIssues, decisions,
  partId, round, isRecheck, at
}) {
  const issuesById = new Map((Array.isArray(issues) ? issues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]))
  const priorOriginalById = new Map((Array.isArray(priorOriginalIssues) ? priorOriginalIssues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]))
  const priorNowById = new Map((Array.isArray(priorNowIssues) ? priorNowIssues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]))
  const decisionList = Array.isArray(decisions) ? decisions : []
  const autoBacklogEntries = []
  const notes = []
  const closedIssueIds = new Map()
  const mergedIssueOverrides = new Map()
  const carriedClassUpgrades = new Map()
  const classRisk = (value) => ({ hard: 4, missing: 3, dispute: 2, ordinary: 1, lead: 0 }[gradingTextOf(value)] ?? -1)
  const repairRisk = (value) => ({ low: 0, normal: 1, core: 2, critical: 3 }[gradingTextOf(value)] ?? -1)
  const autoBacklogOf = (newIssues, priorReason) => {
    for (const issue of newIssues) {
      closedIssueIds.set(gradingTextOf(issue.id), {
        ...issue,
        status: 'closed',
        outcome: 'backlog',
        autoBacklog: true,
        backlogAt: at,
        ruleBacklog: true,
        ...(priorReason === '' ? {} : { priorReason })
      })
      autoBacklogEntries.push({
        text: String(issue.issue ?? ''),
        from: gradingTextOf(issue.id),
        at,
        auto: true,
        source: 'review-rule',
        part: gradingTextOf(issue.part),
        round: Number.isInteger(issue.round) ? issue.round : null,
        reason: priorReason === ''
          ? '复审中新发现、与上一轮修复无关的普通遗漏；按规则记待办，不冒充 Lead 决定'
          : `同根记录此前已由插件默认转待办：${priorReason}`
      })
    }
  }
  // A re-report of a root that is still open never duplicates the executable blocker, even when the fresh
  // group and its carried old group are processed in either order: record the highest risk of the fresh
  // report first so the carried old root's group is raised to it when it is built below.
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!isPlainObject(group) || group.carried === true || group.source !== 'finding') continue
    const history = Array.isArray(group.history) ? group.history.filter(isPlainObject) : []
    if (history.length === 0) continue
    const priorIds = history.map((record) => gradingTextOf(record.id)).filter((id) => id !== '')
    const openIds = priorIds
      .map((id) => priorOriginalById.get(id))
      .filter((issue) => isPlainObject(issue) && issue.status !== 'closed')
      .map((issue) => gradingTextOf(issue.rootId) || gradingTextOf(group.rootId) || gradingTextOf(group.groupId))
      .filter((root) => root !== '')
    if (openIds.length === 0) continue
    const freshClass = gradingTextOf(group.classification)
    if (classRisk(freshClass) <= -1) continue
    for (const root of openIds) {
      const known = carriedClassUpgrades.get(root)
      if (known === undefined || classRisk(freshClass) > classRisk(known)) carriedClassUpgrades.set(root, freshClass)
    }
  }
  const settledGroups = (Array.isArray(groups) ? groups : []).map((group) => {
    if (!isPlainObject(group)) return group
    // A carried earlier unresolved group is already an open blocker with its original executability;
    // never let the re-review's automatic rule move settle or backlog it.
    if (group.carried === true) {
      const root = gradingTextOf(group.rootId) || gradingTextOf(group.groupId)
      const upgraded = carriedClassUpgrades.get(root)
      if (upgraded !== undefined && classRisk(upgraded) > classRisk(group.classification)) {
        return { ...group, classification: upgraded, selectable: false, allowedOutcomes: [] }
      }
      return group
    }
    const newIssues = v2GroupIssueIdsOf(group).map((id) => issuesById.get(id)).filter(Boolean)
    if (newIssues.length === 0) return group
    // Contract changes belong to the user first: a contract-category finding is never auto-backlogged
    // or settled by the prior decision path; it stays a stop until an explicit user decision covers it.
    if (newIssues.some((issue) => gradingTextOf(issue.category) === 'contract')) return group
    const isFindingGroup = group.source === 'finding'
      && !(Array.isArray(group.members) && group.members.some((member) => !String(member?.findingId ?? '').startsWith('f')))
    if (!isFindingGroup) return group
    const history = Array.isArray(group.history) ? group.history.filter(isPlainObject) : []
    if (history.length > 0) {
      const priorIds = history.map((record) => gradingTextOf(record.id)).filter((id) => id !== '')
      const originals = priorIds.map((id) => priorOriginalById.get(id)).filter(Boolean)
      const nowRecords = priorIds.map((id) => priorNowById.get(id)).filter(Boolean)
      if (originals.length !== priorIds.length || nowRecords.length !== priorIds.length) return group
      // The prior root is still unresolved: keep its open old issue as the single executable item for this
      // root. The new finding is this round's report of the same root; its current guidance (why the last
      // fix missed, the failure condition and the method) is folded onto the open old issue, while the new
      // record stays as a closed continuation trace. It therefore neither duplicates the fix list nor
      // remains pending forever, and the old id, its status and its history are left in place.
      const openOriginals = originals.filter((issue) => issue.status !== 'closed')
      if (openOriginals.length > 0) {
        const orderedOpen = [...openOriginals].sort((left, right) => (
          (Number.isInteger(left.round) ? left.round : 0) - (Number.isInteger(right.round) ? right.round : 0)
        ))
        const targetOriginal = orderedOpen[orderedOpen.length - 1]
        const targetId = gradingTextOf(targetOriginal.id)
        const targetIssue = targetId === '' ? undefined : issuesById.get(targetId)
        if (targetIssue !== undefined) {
          const next = { ...targetIssue }
          if (classRisk(group.classification) > classRisk(next.classification)) {
            next.classification = gradingTextOf(group.classification)
          }
          const why = newIssues.map((issue) => gradingTextOf(issue.whyNotClosed))
            .filter((text) => text !== '').at(-1)
          if (why !== undefined) next.whyNotClosed = why
          // The original failure condition and location stay the historical facts of the old issue; only
          // this round's guidance (why the last fix missed, the current method and fix hint) is folded on.
          // The re-report's own failure condition lives on its trace record.
          const repair = [...newIssues].reverse()
            .map((issue) => latestRepairOf(issue))
            .find((item) => item !== null)
          if (repair !== null && repair !== undefined) {
            const priorRisk = latestRepairOf(next)?.risk ?? null
            next.repair = repair
            // The shared newest-package ordering ranks a same-round `previous.unresolved` verdict above a
            // finding's own package. Fold this round's re-report method into the newest-package slot so
            // the signed list and fix book execute the current round's guidance, while both original
            // packages stay in place (old verdict package and new finding package). A real Designer
            // arbitration package of this round keeps its own slot and still wins; an older one is kept
            // in history before the folded review package takes the slot.
            if (Number.isInteger(round) && round >= 1) {
              const currentArbitrated = isPlainObject(next.arbitratedRepair) ? next.arbitratedRepair : null
              const currentKind = gradingTextOf(currentArbitrated?.kind)
              const currentRound = Number.isInteger(currentArbitrated?.round) ? currentArbitrated.round : null
              const realSameRound = currentArbitrated !== null && currentKind !== FOLDED_REVIEW_REPAIR_KIND
                && currentRound !== null && currentRound >= round
              if (!realSameRound) {
                const foldedRepair = priorRisk !== null && repairRisk(priorRisk) > repairRisk(repair.risk)
                  ? { ...repair, risk: priorRisk }
                  : repair
                if (currentArbitrated !== null && currentKind !== FOLDED_REVIEW_REPAIR_KIND) {
                  next.priorArbitratedRepairs = [
                    ...(Array.isArray(next.priorArbitratedRepairs) ? next.priorArbitratedRepairs : []),
                    currentArbitrated
                  ]
                }
                next.arbitratedRepair = { round, repair: foldedRepair, kind: FOLDED_REVIEW_REPAIR_KIND }
              }
            }
          }
          const fixText = newIssues.map((issue) => gradingTextOf(issue.fix)).filter((text) => text !== '').at(-1)
          if (fixText !== undefined) next.fix = fixText
          mergedIssueOverrides.set(targetId, next)
        }
        for (const issue of newIssues) {
          const id = gradingTextOf(issue.id)
          if (id === '') continue
          closedIssueIds.set(id, {
            ...issue,
            status: 'closed',
            outcome: null,
            supersededByPrior: true,
            priorIssueId: targetId,
            priorRound: Number.isInteger(targetOriginal.round) ? targetOriginal.round : null,
            priorReason: gradingTextOf(issue.whyNotClosed)
          })
        }
        notes.push(`同根重报 ${newIssues.map((issue) => gradingTextOf(issue.id)).join('、') || '（无编号）'} `
          + `继续未关闭的旧号 ${targetId || '（无编号）'}：只保留旧号一份可执行，重报记录留痕，当轮指导与最高风险并入旧号，不另开修复项。`)
        return null
      }
      const priorOriginal = originals[originals.length - 1]
      const priorAfter = nowRecords[nowRecords.length - 1]
      const priorOutcome = gradingTextOf(priorAfter?.outcome) || gradingTextOf(priorOriginal?.outcome)
      // A voided earlier round is history, not a disposition: its invalidated records never settle or
      // absorb this round's report. Keep the fresh group as it is, so an ordinary group stays selectable
      // and a hard item keeps blocking; the old record keeps its invalidation untouched.
      if (priorOutcome === 'invalidated') return group
      if (priorOutcome === '') return group
      const priorDecisionRound = priorDecisionSourceRoundOf({ slice, originals, priorOriginal, priorOutcome })
      // A machine-proven fixed root binds its prior check by the recorded triple; verdict and ruling
      // sources keep using the round above.
      const priorMachineCheck = priorOutcome === 'fixed'
        ? priorMachineCheckOf({ originals, priorOriginal })
        : null
      // The outcome/decision being carried over belongs to the issue that actually carries it; a
      // superseded repeat only points back to it, so its decision round, group and reason come from there.
      const decisionSource = originals.find((issue) => isPlainObject(issue)
        && Number.isInteger(issue.round) && issue.round === priorDecisionRound
        && gradingTextOf(issue.choiceGroupId) !== '') ?? priorOriginal
      const priorMaterial = gradingMaterialOfIssue(priorOriginal)
      const materialChanged = newIssues.some((issue) => gradingMaterialOfIssue(issue) !== priorMaterial)
      // A claimed case whose real observation changed under the same command and input is a new measured
      // consequence; a claimed case alone, a changed expected value or a different sentence is not.
      const observedChanged = materialChanged
        ? false
        : observationChangeOf({
          slice, partId, priorOriginal, priorDecisionRound, priorMachineCheck, newIssues
        })
      if (materialChanged || observedChanged) return group
      // A prior ordinary `accept` (or `backlog`) decision did not fix the code. When this round's server
      // verified member is hard/missing/dispute, that is a real new consequence the old ordinary decision
      // never covered, so the old ending may not settle it. The member classes come from this round's own
      // members, never from closed-history elevation; the old issue, its decision and its reason stay
      // untouched and only the current new issue opens.
      const currentBlockers = (Array.isArray(group.members) ? group.members : [])
        .filter((member) => isPlainObject(member) && !isPriorWrapperMemberOf(member))
        .map((member) => gradingTextOf(member.classification))
        .filter((name) => ['hard', 'missing', 'dispute'].includes(name))
      const priorNonFix = ['accepted', 'backlog'].includes(priorOutcome) || priorOriginal.autoBacklog === true
      if (currentBlockers.length > 0 && priorNonFix) {
        notes.push(`同根重报 ${newIssues.map((issue) => gradingTextOf(issue.id)).join('、')} 带本轮已核实的 ${currentBlockers[0]} 新后果，`
          + `旧普通决定（${priorOutcome}）没有覆盖它：不沿用旧结论，保留旧号与旧理由，只开当前新号。`)
        return group
      }
      const choice = decisionList.find((decision) => isPlainObject(decision)
        && gradingTextOf(decision.kind) === 'ordinary-choice'
        && gradingTextOf(decision.part) === gradingTextOf(decisionSource.part)
        && Number.isInteger(decisionSource.round) && decision.round === decisionSource.round
        && gradingTextOf(decision.groupId) === gradingTextOf(decisionSource.choiceGroupId))
      const reason = gradingTextOf(decisionSource.choiceReason)
        || gradingTextOf(decisionSource.userDecision?.basis)
        || gradingTextOf(decisionSource.reason)
        || gradingTextOf(priorOriginal.choiceReason)
        || gradingTextOf(priorOriginal.userDecision?.basis)
        || gradingTextOf(priorOriginal.reason)
        || gradingTextOf(priorOriginal.priorReason)
        || gradingTextOf(priorAfter?.reason)
        || gradingTextOf(history[history.length - 1]?.reason)
      if (priorOriginal.autoBacklog === true) {
        autoBacklogOf(newIssues, reason)
        notes.push(`同根重复 ${newIssues.map((issue) => gradingTextOf(issue.id)).join('、')} 此前已按规则转待办，沿用原记录，不重开。`)
        return { ...group, selectable: false, allowedOutcomes: [], ruleBacklog: true }
      }
      const settle = {
        outcome: priorOutcome,
        decisionId: gradingTextOf(choice?.decisionId),
        reason,
        priorIssueId: priorIds[priorIds.length - 1],
        priorRound: Number.isInteger(priorOriginal.round) ? priorOriginal.round : null
      }
      for (const issue of newIssues) closedIssueIds.set(gradingTextOf(issue.id), closeByPriorDecisionOf(issue, settle))
      notes.push(`同根重复 ${newIssues.map((issue) => gradingTextOf(issue.id)).join('、')} 与上一轮已闭环的 ${settle.priorIssueId}`
        + ` 没有实质新证据，沿用原决定（${settle.outcome}${settle.reason === '' ? '' : `：${settle.reason}`}），不重开、不重派。`)
      return { ...group, selectable: false, allowedOutcomes: [], priorSettled: settle }
    }
    // A re-review's new ordinary omission unrelated to any previous root is a rule backlog, not a Lead
    // decision and not a reopen. First-round ordinary groups keep their normal choice path.
    if (isRecheck && gradingTextOf(group.classification) === 'ordinary') {
      autoBacklogOf(newIssues, '')
      notes.push(`复审中新发现的普通遗漏 ${newIssues.map((issue) => gradingTextOf(issue.id)).join('、')} 已记规则待办，不冒充 Lead 决定。`)
      return { ...group, selectable: false, allowedOutcomes: [], ruleBacklog: true }
    }
    return group
  }).filter((group) => group !== null)
  const settledIssues = (Array.isArray(issues) ? issues : []).map((issue) => {
    if (!isPlainObject(issue)) return issue
    const closed = closedIssueIds.get(gradingTextOf(issue.id))
    if (closed !== undefined) return closed
    const overridden = mergedIssueOverrides.get(gradingTextOf(issue.id))
    return overridden === undefined ? issue : overridden
  })
  // A continuation trace folded into an open old root follows that root's eventual ending: once the root
  // closes in this round, the trace records the same outcome instead of staying closed with no ending.
  const nowOutcomeById = new Map((Array.isArray(priorNowIssues) ? priorNowIssues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), gradingTextOf(issue.outcome)]))
  const finalizedIssues = settledIssues.map((issue) => {
    if (!isPlainObject(issue) || issue.status !== 'closed' || gradingTextOf(issue.outcome) !== '') return issue
    if (issue.supersededByPrior !== true) return issue
    const priorId = gradingTextOf(issue.priorIssueId)
    const outcome = priorId === '' ? '' : (nowOutcomeById.get(priorId) ?? '')
    return outcome === '' ? issue : { ...issue, outcome }
  })
  return { groups: settledGroups, issues: finalizedIssues, autoBacklogEntries, notes }
}

/**
 * The current V2 grading projection recomputed from the live budget/usage and the stored groups.
 *
 * The receipt's frozen evidence basis is kept, and only the ordinary groups' allowed outcomes, the
 * stored evidence version and the matching receipt's grading copy move. The original receipt fields
 * (`resultPath`, `resultSha12`, submission identity) and every stored decision stay untouched.
 * @param options - `{ target, module, config, partId, round }`
 * @returns `{ part, round, generation, groups, evidenceVersion, review }`, or null when it cannot be computed
 */
function refreshedGradingProjectionOf({ target, module, config = null, partId, round }) {
  if (!isTeamDelivery(target)) return null
  const verify = isPlainObject(target.verify) ? target.verify : null
  if (verify === null || !Array.isArray(verify.groups) || verify.groups.length === 0) return null
  const activePart = gradingTextOf(verify.part) || gradingTextOf(partId)
  const activeRound = Number.isInteger(verify.round) ? verify.round : round
  if (activePart === '' || !Number.isInteger(activeRound)) return null
  const generation = Number.isInteger(verify.generation) ? verify.generation : planGenerationOf(module ?? {})
  const allowed = gradingAllowedOutcomesOf({ slice: target, partId: activePart, config })
  const base = allowed === null ? [...CHOICE_OUTCOMES] : allowed
  const issueCategoryById = new Map((Array.isArray(target.issues) ? target.issues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), gradingTextOf(issue.category)]))
  const groups = verify.groups.map((group) => {
    if (!isPlainObject(group)) return group
    if (v2GroupIssueIdsOf(group).some((id) => issueCategoryById.get(id) === 'contract')) {
      return { ...group, selectable: false, allowedOutcomes: [] }
    }
    if (group.priorSettled || group.ruleBacklog) {
      return { ...group, selectable: false, allowedOutcomes: [] }
    }
    if (gradingTextOf(group.classification) !== 'ordinary') return group
    return { ...group, selectable: base.length > 0, allowedOutcomes: [...base] }
  })
  const reviews = Array.isArray(target.reviews) ? target.reviews : []
  const review = reviews.filter((record) => isPlainObject(record)
    && gradingTextOf(record.part) === activePart
    && record.round === activeRound
    && record.invalidated !== true && record.skipped !== true
    && record.ingestedAt !== null && record.ingestedAt !== undefined
    && isPlainObject(record.grading) && Array.isArray(record.grading.groups)).at(-1) ?? null
  const evidence = review !== null && Array.isArray(review.grading.evidence) ? review.grading.evidence : null
  let evidenceVersion = ''
  try {
    evidenceVersion = evidenceVersionOf(
      deliveryGradingVersionViewOf(target, { evidence }),
      { generation, part: activePart, round: activeRound, groups }
    )
  } catch {
    return null
  }
  return { part: activePart, round: activeRound, generation, groups, evidenceVersion, review }
}

/**
 * Recompute and write back the current V2 grading projection inside one module write.
 *
 * Used when a budget or usage change can alter the allowed ordinary outcomes while the round is still
 * open (`resolve` adding repair rounds). The receipt original and stored decisions are preserved; only
 * the current projection (open verify block and receipt grading copy) moves to the new evidence version.
 * @param target - the Slice draft inside the write (budget/usage already updated)
 * @param options - `{ module, config }`
 * @returns the projection, or null when there is nothing to refresh
 */
function refreshGradingProjectionOnDraft(target, { module, config = null } = {}) {
  if (!isTeamDelivery(target)) return null
  const round = Number.isInteger(target.verify?.round) ? target.verify.round : null
  const projection = refreshedGradingProjectionOf({
    target, module, config, partId: usageKey(target), round
  })
  if (projection === null) return null
  target.verify = {
    ...(isPlainObject(target.verify) ? target.verify : {}),
    part: projection.part,
    round: projection.round,
    generation: projection.generation,
    groups: projection.groups,
    evidenceVersion: projection.evidenceVersion
  }
  if (projection.review !== null) {
    const chosen = projection.review
    target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((record) => {
      if (record !== chosen) return record
      return {
        ...record,
        grading: {
          ...record.grading,
          generation: projection.generation,
          groups: projection.groups,
          evidenceVersion: projection.evidenceVersion
        }
      }
    })
  }
  return projection
}

/**
 * Why a round with a frozen fix acceptance basis may no longer proceed, or null when it still holds.
 *
 * The basis is read from the low-risk `frozenCases` when present and from the independent `fixBasis`
 * recorded for every V2 fix round, so a hard-only round with no machine cases also catches a contract,
 * scope or review-tier change after the fix. A contract change is authorized only by an explicit user
 * decision that names this Slice after the fix (`contractDecisionBasis` matching the current contract
 * version); the old basis and evidence stay on record and re-verification continues under the new one.
 * Scope/tier changes are never authorized by a contract decision.
 * @param options - `{ module, slice }`
 * @returns `{ kind, reason }`, or null
 */
function frozenAcceptanceDriftOf({ module, slice }) {
  const frozen = isPlainObject(slice?.frozenCases) ? slice.frozenCases : null
  // Only true V2 rounds own the independent fixBasis. An old reviewFlow:2 Slice that somehow carries
  // one (for example a record written by an earlier release) keeps the historical frozenCases-only
  // drift reading, so an unrelated decision never stops it during its fix.
  const fixBasis = isTeamDelivery(slice) && isPlainObject(slice?.fixBasis) ? slice.fixBasis : null
  if (frozen === null && fixBasis === null) return null
  const nowContract = module?.contract?.asOf ?? null
  const contractBases = []
  if (frozen !== null && Object.hasOwn(frozen, 'contractAsOf')) contractBases.push(frozen.contractAsOf ?? null)
  if (fixBasis !== null && Object.hasOwn(fixBasis, 'contractAsOf')) contractBases.push(fixBasis.contractAsOf ?? null)
  if (contractBases.some((value) => value !== nowContract)) {
    const decisionBasis = isPlainObject(slice?.contractDecisionBasis) ? slice.contractDecisionBasis : null
    const authorized = isTeamDelivery(slice) && decisionBasis !== null
      && gradingTextOf(decisionBasis.asOf) === gradingTextOf(nowContract)
      && gradingTextOf(decisionBasis.decisionId) !== ''
    if (!authorized) {
      return {
        kind: 'contract',
        reason: '用户契约在修复冻结之后改过：旧的修复和验收依据不再作数，停下请用户决定（用户 decide 确认新契约后才按新依据重验）'
      }
    }
  }
  const nowScope = (Array.isArray(slice?.scope) ? slice.scope : []).map(String).sort()
  const nowTier = slice?.reviewTier ?? null
  for (const authorization of [frozen?.authorization, fixBasis?.authorization]) {
    if (!isPlainObject(authorization)) continue
    const thenScope = (Array.isArray(authorization.scope) ? authorization.scope : []).map(String).sort()
    if (JSON.stringify(thenScope) !== JSON.stringify(nowScope)) {
      return { kind: 'scope', reason: '授权范围在修复冻结之后变过：旧修复不能直接沿用，先由用户决定范围' }
    }
    if ((authorization.reviewTier ?? null) !== nowTier) {
      return { kind: 'review-contract', reason: '审查档位在修复冻结之后变过：旧的修复验收依据不再作数，停下请用户决定' }
    }
  }
  return null
}

/** One readable sentence about the active blockers of a graded round, for stop/needsUser answers. */
function v2BlockerTextOf(assessment) {
  const parts = []
  if (assessment.hardGroups.length > 0) parts.push(`确认硬项 ${assessment.hardGroups.length} 个`)
  if (assessment.missingGroups.length > 0) parts.push(`缺证项 ${assessment.missingGroups.length} 个`)
  if (assessment.disputeGroups.length > 0) parts.push(`证据争议 ${assessment.disputeGroups.length} 个`)
  if (assessment.pendingOrdinary.length > 0) parts.push(`未取舍普通项 ${assessment.pendingOrdinary.length} 个`)
  if (assessment.fixPromiseGroups.length > 0) parts.push(`承诺修复未闭环 ${assessment.fixPromiseGroups.length} 个`)
  return parts.join('、') || '未收口项'
}

/**
 * Consume one V2 `review-verify` when the round carries evidence grading.
 *
 * The frozen policy governs the repair rounds and the formal dispatch total; independent arbitration is
 * used only for a delivery-changing evidence conflict and only while its frozen cap and a dispatch slot
 * remain. Confirmed hard items and ordinary `fix` promises alone generate a fix list; missing evidence,
 * contract changes and unresolved disputes keep blocking. Budget exhaustion never opens a round on its
 * own: hard/confirmed items stop for the user, while ordinary groups are handled by the choice batch
 * with the server-recomputed allowed outcomes.
 * @param options - `{ moduleDir, current, slice, sliceId, partId, round, verify, issues, context, agent,
 *   deliveryGate, at }`
 * @returns the tool result for the Lead
 */
async function reviewVerifyGradedV2({
  moduleDir, current, slice, sliceId, partId, round, verify, issues, context, agent, deliveryGate, at,
  taskGuidance = undefined
}) {
  const config = context.config ?? null
  const drift = frozenAcceptanceDriftOf({ module: current, slice })
  if (drift !== null) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 走工作区漂移停下分支，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, reason: drift.reason, kind: drift.kind,
      context, agent, deliveryGate
    })
  }
  const assessment = v2VerifyAssessmentOf({ slice, verify, partId, issues })
  if (assessment.contractIssues.length > 0) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 还有需要用户决定的契约问题，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    const ids = assessment.contractIssues.map((issue) => gradingTextOf(issue.id)).filter((id) => id !== '')
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, kind: 'contract',
      reason: `${sliceId} 还有需要用户决定的契约问题（${ids.join('、')}）：契约变化不能由插件取舍、自动待办或修复吞掉，`
        + '停下请用户用 decide 确认新契约（affects 带上本片）后再按新依据继续。',
      context, agent, deliveryGate
    })
  }
  const fixIds = assessment.fixIssues.map((issue) => gradingTextOf(issue.id)).filter((id) => id !== '')
  if (fixIds.length > 0) {
    const fixRoom = v2FixRoundRoomOf({ slice, partId, config })
    const dispatchRoom = v2DispatchRoomOf({ slice, config, partId })
    if (fixRoom <= 0 || dispatchRoom <= 0) {
      if (taskGuidance !== undefined) {
        fail(`${sliceId} 这次 review-verify 的修复轮或派发额度不足，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
      }
      const kind = fixRoom <= 0 ? 'fix-limit' : 'budget'
      const why = fixRoom <= 0
        ? '冻结政策给的修复轮已经用完'
        : '冻结政策的正式派发额度已经用完'
      return stopNewFlowVerify({
        moduleDir, current, slice, sliceId, partId, round, kind,
        reason: `${sliceId} 还有已确认硬项或承诺修复要开修，但${why}；不自动加额，${v2BlockerTextOf(assessment)}保持阻塞，停下等用户决定。`,
        context, agent, deliveryGate
      })
    }
    return openNewFlowFixRound({
      moduleDir, current, slice, sliceId, partId, round, plan: null, issues, verify, context, agent,
      deliveryGate, fixIds, taskGuidance
    })
  }
  if (taskGuidance !== undefined) {
    fail(`${sliceId} 这次 review-verify 没有已确认的需修项，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  if (assessment.pendingOrdinary.length > 0) {
    // Ordinary groups are settled only by the Lead's one atomic batch, never by this read-only call. The
    // answer carries the complete pending list (never truncated, never pre-selected) so the Lead can
    // build the batch; blocking items and an in-flight arbitration stay separate and are never mixed
    // into the selectable ordinary list.
    const pendingChoices = pendingChoicesOfSlice(slice)
    const pendingHint = pendingChoicesHintOf(pendingChoices)
    const blockers = gradingBlockersOf({ ...slice, issues: Array.isArray(issues) ? issues : slice.issues ?? [] }, {
      part: partId, round, generation: verify?.generation ?? null,
      evidenceVersion: gradingTextOf(verify?.evidenceVersion),
      candidateId: gradingTextOf(deliveryCandidateOf(slice)?.candidateId),
      groups: Array.isArray(verify?.groups) ? verify.groups : []
    })
    return {
      ok: false,
      needsUser: true,
      action: 'review-verify',
      sliceId,
      kind: 'review-grading',
      reason: blockers.join('；') || `本轮普通项还没有取舍（${pendingChoices?.groups?.map((group) => gradingTextOf(group.groupId)).join('、') ?? ''}）`,
      handoff: null,
      ...(pendingChoices === null ? {} : { pendingChoices }),
      text: [
        `${sliceId} 第 ${round} 轮审查已经按证据分级记下，但现在还不能收口：`,
        ...(blockers.length === 0 ? [] : blockers.map((line) => `- ${line}`)),
        '普通项要逐项整批取舍；硬项、缺证和重大争议不会因普通取舍而消失。这次没有写任何状态。',
        ...(pendingHint === '' ? [] : [pendingHint])
      ].join('\n')
    }
  }
  const onlyDispute = assessment.disputeGroups.length > 0 && assessment.missingGroups.length === 0
    && assessment.hardGroups.length === 0 && assessment.hardWithoutIssues.length === 0
  if (onlyDispute && assessment.openDisputeIssues.length > 0) {
    const unbacked = assessment.disputeGroups.filter((group) => !conflictBackedDisputeGroupOf(group))
    if (unbacked.length > 0) {
      return stopNewFlowVerify({
        moduleDir, current, slice, sliceId, partId, round, kind: 'dispute',
        reason: `${sliceId} 的证据争议没有同版两份相反可信原件的核实记录（当前收件没有提供可信 conflicts 来源）：`
          + '不能造授权或新接口去派独立裁决，默认保持禁派，等受信冲突来源或用户决定。',
        context, agent, deliveryGate
      })
    }
    const cap = v2ArbitrationCapOf(slice)
    const used = usageOf(slice, partId).arbitrations
    if (used >= cap) {
      return stopNewFlowVerify({
        moduleDir, current, slice, sliceId, partId, round, kind: 'dispute',
        reason: `${sliceId} 的证据冲突需要独立裁决，但冻结政策${cap === 0 ? '没有给独立裁决额度（0 次，缺省即 0）' : `的裁决额度已经用完（${used}/${cap}）`}；`
          + '不能拿裁决绕过缺证或确定失败，也不自动加额，停下等用户决定。',
        context, agent, deliveryGate
      })
    }
    const pilotArbitration = isTeamDelivery(slice) && isExternalDispatch(context.config, 'designer')
    const dispatchRoom = v2DispatchRoomOf({ slice, config, partId, pilot: pilotArbitration })
    if (dispatchRoom <= 0) {
      return stopNewFlowVerify({
        moduleDir, current, slice, sliceId, partId, round, kind: 'budget',
        reason: `${sliceId} 的证据冲突需要独立裁决，但正式派发额度已经用完；`
          + '独立裁决也要占一次正式派发，未知启动的预占不会释放，停下等用户决定。',
        context, agent, deliveryGate
      })
    }
    if (deliveryGate !== null) deliveryGate.assertOf(current)
    const dispatched = await dispatchArbitration({
      moduleDir, module: current, slice, part: partId, round,
      issues: assessment.openDisputeIssues, context, deliveryGate
    })
    return arbitrationDispatchResultOf({
      sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent
    })
  }
  if (assessment.missingGroups.length > 0 || assessment.hardGroups.length > 0
    || assessment.hardWithoutIssues.length > 0 || assessment.disputeGroups.length > 0
    || assessment.fixPromiseGroups.length > 0) {
    return {
      ok: false,
      needsUser: true,
      action: 'review-verify',
      sliceId,
      kind: 'review-grading',
      reason: `本轮还有未收口的 ${v2BlockerTextOf(assessment)}；`
        + '缺证要补证，硬项要修或等用户决定，证据冲突要独立裁决，都不能当成通过',
      handoff: null,
      text: [
        `${sliceId} 第 ${round} 轮审查还不能收口：${v2BlockerTextOf(assessment)}。`,
        '缺证、契约变化、未裁决的争议和没有修复额度的硬项都保持阻塞；这次没有写任何状态。'
      ].join('\n')
    }
  }
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '收口本轮审查', deliveryGate
  })
  const closed = await closeReviewRound({
    action: 'review-verify', moduleDir, current, slice, sliceId, context, agent, at, deliveryGate,
    mutate: (target) => {
      delete target.verify
      delete target.frozenCases
    }
  })
  return settledRoundResultOf({ sliceId, round, closed, at })
}

/**
 * The next step of one V2 `resolve`, driven by the stored grading instead of the old A/B/C plan.
 *
 * The user's explicit `fix` rulings may open a round directly when the frozen policy still has a repair
 * round and a formal dispatch slot. Without such a ruling the action never opens a round on its own:
 * it returns to verifying after checking the budget, so `review-verify` can consume the evidence and
 * the same write can recompute the allowed ordinary outcomes. Missing evidence, disputes, pending
 * ordinary choices and a used-up independent review allowance keep blocking.
 * @param options - `{ module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget, config }`
 * @returns the same shape as `resolveNewFlowNext`, or null when this round has no V2 grading record
 */
function resolveV2Next({
  module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget: _budget, config = null
}) {
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  if (!isTeamDelivery(slice)) return null
  // A V2 Slice never takes the older two generations' plan. A verify block without groups (for example
  // a same-tree recovery record before the recovery task supplies them) stops instead of being read as
  // an old round whose A/B/C budget could open a fix round the frozen policy does not allow.
  if (verify === null || !Array.isArray(verify.groups) || verify.groups.length === 0) {
    return {
      next: 'stop',
      kind: 'review-contract',
      detail: `${sliceId} 的 V2 核实记录缺少证据分组/代次：不能退回旧两代流程；先重新收审查，或等恢复流程补齐分组、代次和证据版`,
      fixList: [],
      verifyList: [],
      backlogList: []
    }
  }
  const problem = verifyRoundProblemOf({ module, slice, verify, partId, round })
  if (problem !== '') {
    return {
      next: 'stop', kind: 'review-contract', detail: problem, fixList: [], verifyList: [], backlogList: []
    }
  }
  const lastCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
  const commandGaps = deliveryRequiredCommandGapsOf(slice, lastCheck)
  if (commandGaps.length > 0) {
    return {
      next: 'stop',
      kind: 'review-contract',
      detail: `${sliceId} 的必需命令这一轮没有完成（${commandGaps.slice(0, 3).join('；')}）：`
        + '不能借 resolve 收口或跨段；先补跑必需命令并按同轮规则重新 check，或由用户明确决定。',
      fixList: [],
      verifyList: [],
      backlogList: []
    }
  }
  const assessment = v2VerifyAssessmentOf({ slice: { ...slice, issues }, verify, partId, issues })
  const decided = decidedIds instanceof Set ? decidedIds : new Set(Array.isArray(decidedIds) ? decidedIds : [])
  const sourceById = new Map((Array.isArray(sourceIssues) ? sourceIssues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]).filter(([id]) => id !== ''))
  const unsettledOf = (issue) => {
    const source = sourceById.get(gradingTextOf(issue?.id)) ?? issue
    if (source?.question === true || gradingTextOf(source?.status) === 'question') return true
    return gradingTextOf(source?.verifyResult) === 'unverified'
  }
  const stopOf = (detail, kind = null) => ({
    next: 'stop', kind: kind ?? newFlowStopKindOf(detail), detail, fixList: [], verifyList: [], backlogList: []
  })
  const openPart = (Array.isArray(issues) ? issues : []).filter((issue) => isPlainObject(issue)
    && issue.status !== 'closed' && (gradingTextOf(issue.part) === '' || gradingTextOf(issue.part) === partId))
  const usage = usageOf(slice, partId)
  if (independentReviewRequiredFor(openPart)) {
    if (formalBuiltinV2Of(slice)) {
      // The formal built-in V2 channel re-issues an independent review per round while dispatches remain;
      // once the frozen dispatch allowance is gone, no review can be issued and the round cannot close.
      if (v2DispatchRoomOf({ slice, config, partId }) <= 0) {
        return stopOf(`${sliceId} 还有需要独立复核的问题，但正式派发额度已经用完：`
          + '不能签发新的独立复核，也不能绕过它放行，停下等用户决定。', 'budget')
      }
    } else if (usage.independentReviews >= 1) {
      return stopOf(`${sliceId} 还有需要独立复核的问题，而这一段独立复核额度已经用过一次：不能绕过独立复核放行，等用户决定。`)
    }
  }
  if (assessment.contractIssues.length > 0) {
    const ids = assessment.contractIssues.map((issue) => gradingTextOf(issue.id)).filter((id) => id !== '')
    return stopOf(`${sliceId} 还有需要用户决定的契约问题（${ids.join('、')}）：契约变化交用户，不能由 resolve 代决定。`, 'contract')
  }
  const userFix = openPart.filter((issue) => decided.has(gradingTextOf(issue.id))
    || (isPlainObject(issue.userDecision) && issue.userDecision.outcome === 'fix'
      && issue.userDecision.part === partId && issue.userDecision.round === round))
  const fixMap = new Map()
  for (const issue of [...assessment.hardIssues, ...assessment.fixPromiseIssues, ...userFix]) {
    const id = gradingTextOf(issue.id)
    if (id !== '') fixMap.set(id, issue)
  }
  const fixTargets = [...fixMap.values()]
  const invalid = fixTargets.filter((issue) => {
    if (gradingTextOf(issue.verifyResult) === 'unverified') return true
    if (gradingTextOf(issue.verifyResult) !== 'confirmed'
      && (issue.question === true || gradingTextOf(issue.status) === 'question')) return true
    return unsettledOf(issue) || !fixableRepairIssueOf(issue)
  })
  if (invalid.length > 0) {
    return stopOf(`要修的问题 ${invalid.map((issue) => gradingTextOf(issue.id)).join('、')} 缺少可执行的修复包或证据：`
      + '不能自动修复，也不能当通过。', 'review-contract')
  }
  const fixRoom = v2FixRoundRoomOf({ slice, partId, config })
  const dispatchRoom = v2DispatchRoomOf({ slice, config, partId })
  if (userFix.length > 0) {
    // A fix round the user explicitly asked for is checked against its real source records before the
    // ruling or a budget/fix-limit stop is written: bad or missing issuance sources stop here with zero
    // writes. The candidate list is the real one this decision would hand over once the budget allows it.
    const checkSources = () => resolveFixIssueIssuancesOf({ slice, partId, round, fixList: fixTargets })
    if (fixRoom <= 0) {
      checkSources()
      return stopOf(`${sliceId} 这一段冻结政策给的修复轮次已经用完（已修 ${usage.fixRounds} 轮）：`
        + '用户明确要修的问题也不能再自动开一轮修复，等用户决定。', 'fix-limit')
    }
    if (dispatchRoom <= 0) {
      checkSources()
      return stopOf(`${sliceId} 的正式派发额度已经用完，用户明确要修的问题也不能再自动开修复轮，等用户决定。`, 'budget')
    }
    return { next: 'fix', kind: null, detail: null, fixList: fixTargets, verifyList: [], backlogList: [] }
  }
  if (fixTargets.length > 0) {
    if (fixRoom <= 0) {
      return stopOf(`${sliceId} 这一段冻结政策给的修复轮次已经用完（已修 ${usage.fixRounds} 轮），还有问题要修：`
        + '不能自动加额，硬项与未决项保持阻塞，等用户决定。', 'fix-limit')
    }
    if (dispatchRoom <= 0) {
      return stopOf(`${sliceId} 的正式派发额度已经用完，还有问题要修：不能再派，未决项保持阻塞，等用户决定。`, 'budget')
    }
  }
  const residual = assessment.pendingOrdinary.length > 0 || assessment.hardGroups.length > 0
    || assessment.missingGroups.length > 0 || assessment.disputeGroups.length > 0
    || assessment.hardWithoutIssues.length > 0 || assessment.fixPromiseGroups.length > 0
  if (residual || fixTargets.length > 0) {
    const verifyList = [...new Set([
      ...assessment.hardIssues.map((issue) => gradingTextOf(issue.id)),
      ...assessment.fixPromiseIssues.map((issue) => gradingTextOf(issue.id)),
      ...assessment.openDisputeIssues.map((issue) => gradingTextOf(issue.id)),
      ...assessment.pendingOrdinary.flatMap((group) => v2GroupIssueIdsOf(group))
    ].filter((id) => id !== ''))]
    return { next: 'verify', kind: null, detail: null, fixList: [], verifyList, backlogList: [] }
  }
  return { next: 'reviewed', kind: null, detail: null, fixList: [], verifyList: [], backlogList: [] }
}

/**
 * Consume one Designer arbitration receipt of a V2 slice.
 *
 * Confirmed decisions, confirmed hard items and ordinary `fix` promises generate a regular fix round
 * within the frozen repair/dispatch allowance; the old mode expert fallback is never used. Refuted or
 * downgraded conclusions close their issues and allow the round to close when nothing else blocks;
 * unverified conclusions, missing evidence and pending choices keep the round blocked. A receipt that
 * cannot open a round is archived while the current verify projection stays in place, so a later
 * `resolve` can add repair rounds and recompute its allowed outcomes without losing the receipt.
 * @param options - `{ moduleDir, current, slice, sliceId, partId, round, issues, read, record, context,
 *   agent, deliveryGate, at }`
 * @returns the tool result for the Lead
 */
async function consumeArbitrationV2({
  moduleDir, current, slice, sliceId, partId, round, issues, read, record, context, agent, deliveryGate, at,
  taskGuidance = undefined
}) {
  const config = context.config ?? null
  const arbitration = isPlainObject(read.arbitration) ? read.arbitration : record
  // A new V2 arbitration record binds both review originals and the signed task book; the guard
  // rechecks those bytes inside the close write and again at every publish attempt, so a swap or a
  // rename retry during consumption cannot release a blocker.
  const conflictEvidenceHooks = conflictEvidenceHooksOf({ record: arbitration, sliceId, deliveryGate })
  const conflictEvidenceGuard = conflictEvidenceHooks.beforeCommit
  const conflictEvidenceSelectGuard = conflictEvidenceHooks.beforeSelect
  const decisions = Array.isArray(read.decisions) ? read.decisions : []
  const applied = issuesAfterArbitration(issues, decisions, { round, at })
  const arbitrationWithReceipt = {
    ...arbitration,
    decisions: decisions.map((decision) => ({
      id: decision.id,
      result: decision.result,
      evidence: String(decision.evidence ?? ''),
      ...(repairOf(decision.repair) === null ? {} : { repair: repairOf(decision.repair) })
    })),
    ingestedAt: at
  }
  const archiveArbitration = (target) => {
    const history = Array.isArray(target.arbitrationHistory) ? target.arbitrationHistory : []
    target.arbitrationHistory = [...history, arbitrationWithReceipt]
  }
  const clearDesignerWatch = (target) => {
    if (arbitration?.channel === 'external') return
    clearDispatchWatch(target, {
      role: 'designer', name: arbitration?.name, part: arbitration?.part, round: arbitration?.round
    })
  }
  const keepVerifyWithoutArbitration = (target) => {
    archiveArbitration(target)
    clearDesignerWatch(target)
    if (!isPlainObject(target.verify)) return
    const nextVerify = { ...target.verify }
    delete nextVerify.arbitration
    nextVerify.issueIds = applied.filter((issue) => issue?.status !== 'closed')
      .map((issue) => gradingTextOf(issue.id)).filter((id) => id !== '')
    target.verify = nextVerify
  }
  const settled = (target) => {
    archiveArbitration(target)
    clearDesignerWatch(target)
    delete target.verify
  }
  const stopWithReceipt = (reason, kind, { issues: stoppedIssues = applied, mutate = keepVerifyWithoutArbitration } = {}) => {
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, reason, kind, issues: stoppedIssues, context, agent,
      mutate, deliveryGate, beforeCommit: conflictEvidenceGuard, beforeSelect: conflictEvidenceSelectGuard
    })
  }
  const assessment = v2VerifyAssessmentOf({ slice: { ...slice, issues: applied }, verify: slice.verify, partId, issues: applied })
  if (assessment.contractIssues.length > 0) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 的裁决收件后还有需要用户决定的契约问题，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    const ids = assessment.contractIssues.map((issue) => gradingTextOf(issue.id)).filter((id) => id !== '')
    return stopWithReceipt(`${sliceId} 的裁决收件后还有需要用户决定的契约问题（${ids.join('、')}）：契约变化交用户。`, 'contract')
  }
  const fixTargets = assessment.fixIssues
  const invalidFix = fixTargets.filter((issue) => {
    if (gradingTextOf(issue.verifyResult) === 'unverified') return true
    if (gradingTextOf(issue.verifyResult) !== 'confirmed'
      && (issue.question === true || gradingTextOf(issue.status) === 'question')) return true
    return gradingTextOf(issue.verifyResult) === 'confirmed' ? false : !fixableRepairIssueOf(issue)
  })
  if (invalidFix.length > 0) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 的裁决确认问题缺少可执行修复包，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    return stopWithReceipt(`裁决确认/待修的问题 ${invalidFix.map((issue) => gradingTextOf(issue.id)).join('、')}`
      + ' 缺少可执行的修复包或证据：不能自动修复，也不能当通过。', 'review-contract')
  }
  const openPart = applied.filter((issue) => isPlainObject(issue) && issue.status !== 'closed'
    && (gradingTextOf(issue.part) === '' || gradingTextOf(issue.part) === partId))
  if (independentReviewRequiredFor(openPart)) {
    if (formalBuiltinV2Of(slice)) {
      if (v2DispatchRoomOf({ slice, config, partId }) <= 0) {
        if (taskGuidance !== undefined) {
          fail(`${sliceId} 这次 review-verify 的裁决收件后派发额度不足，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
        }
        return stopWithReceipt(`${sliceId} 的裁决收件后还需要独立复核，但正式派发额度已经用完：`
          + '不能签发新的独立复核，也不能绕过它放行，停下等用户决定。', 'budget')
      }
    } else if (usageOf(slice, partId).independentReviews >= 1) {
      if (taskGuidance !== undefined) {
        fail(`${sliceId} 这次 review-verify 的裁决收件后独立复核额度不足，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
      }
      return stopWithReceipt(`${sliceId} 的裁决收件后还需要独立复核，但这一段独立复核额度已经用过一次：`
        + '不能绕过独立复核放行，停下等用户决定。', 'fix-limit')
    }
  }
  if (fixTargets.length > 0) {
    const fixRoom = v2FixRoundRoomOf({ slice, partId, config })
    const dispatchRoom = v2DispatchRoomOf({ slice, config, partId })
    if (fixRoom <= 0 || dispatchRoom <= 0) {
      if (taskGuidance !== undefined) {
        fail(`${sliceId} 这次 review-verify 的修复轮或派发额度不足，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
      }
      const kind = fixRoom <= 0 ? 'fix-limit' : 'budget'
      return stopWithReceipt(`${sliceId} 的裁决收件后还需要开修复轮，但`
        + `${fixRoom <= 0 ? '冻结政策给的修复轮已经用完' : '正式派发额度已经用完'}；`
        + '不自动加额，未决项保持阻塞，停下等用户决定。', kind)
    }
    const dispatch = await checkDispatch({
      teams: context.teams, tools: context.tools, agent, config: context.config, role: 'task',
      nativeExecutor: nativeExecutorActive(context),
      signal: context.exec?.signal
    })
    if (!dispatch.ok) {
      if (taskGuidance !== undefined) {
        fail(`${sliceId} 这次 review-verify 的派发能力检查未通过，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
      }
      return {
        ok: false, needsUser: true, action: 'review-verify', reason: dispatch.problems.join('；'), handoff: null,
        text: dispatchText('review-verify', dispatch)
      }
    }
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮', deliveryGate
    })
    const usageNow = usageOf(slice, partId)
    const fixerRound = usageNow.fixRounds + usageNow.expertFixes + 1
    const opened = await openFixRound({
      moduleDir, module: current, slice, sliceId, partId, round, fixList: fixTargets, context, agent,
      reviewFlow: 2, transport: 'new', countRegularFixRound: true, deliveryGate,
      beforeCommit: conflictEvidenceGuard, beforeSelect: conflictEvidenceSelectGuard,
      taskGuidance,
      mutate: (target) => {
        target.issues = applied
        settled(target)
      }
    })
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 的 Designer 裁决已经收件：按冻结政策开了这一段的修复轮（第 ${fixerRound} 轮），问题 ${fixTargets.map((issue) => gradingTextOf(issue.id)).join('、')}。`,
      ...fixRoundLinesOf(opened.prepared)
    ]
    if (opened.reminderNote !== null) lines.push(opened.reminderNote)
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: 'fixing',
      next: 'fix',
      fixTaskId: opened.prepared.fixTaskId,
      fixListIds: fixTargets.map((issue) => gradingTextOf(issue.id)),
      issuesPath: opened.prepared.issuesPath,
      findingsPath: opened.prepared.issuesPath,
      findingsSha12: await fileSha12Of(opened.prepared.issuesPath),
      implPath: opened.prepared.resultPath,
      taskBookPath: opened.prepared.taskBookPath,
      sha12: opened.prepared.sha12,
      handoff: { role: 'tasker', artifactPath: opened.prepared.taskBookPath, sha12: opened.prepared.sha12, schemaVersion: 1 },
      dispatchMessage: opened.prepared.message,
      dispatchHint: opened.prepared.hint,
      ...(isPlainObject(opened.prepared.delivery) ? { delivery: opened.prepared.delivery } : {}),
      text: withDocWarning(lines.join('\n'), opened.updated.docWarning)
    }
  }
  if (taskGuidance !== undefined) {
    fail(`${sliceId} 这次 review-verify 的裁决收件后没有需开的修复轮，不进入开修复轮分支：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  const residual = assessment.hardGroups.length > 0 || assessment.missingGroups.length > 0
    || assessment.hardWithoutIssues.length > 0 || assessment.disputeGroups.length > 0
    || assessment.pendingOrdinary.length > 0 || assessment.fixPromiseGroups.length > 0
  if (residual) {
    const kind = assessment.openDisputeIssues.length > 0 || assessment.disputeGroups.length > 0 ? 'dispute' : 'review-contract'
    return stopWithReceipt(`${sliceId} 的 Designer 裁决收件后仍有未收口的问题（${v2BlockerTextOf(assessment)}）：`
      + '不能当通过，停下等用户决定。', kind)
  }
  const closed = await closeReviewRound({
    action: 'review-verify', moduleDir, current, slice, sliceId, context, agent, at, deliveryGate,
    beforeCommit: conflictEvidenceGuard, beforeSelect: conflictEvidenceSelectGuard,
    mutate: (target) => {
      target.issues = applied
      archiveArbitration(target)
      clearDesignerWatch(target)
      delete target.verify
      delete target.frozenCases
    }
  })
  return settledRoundResultOf({
    sliceId,
    round,
    closed,
    at,
    handoff: read.handoff ?? { role: 'designer', artifactPath: read.resultPath ?? null, sha12: read.resultSha12 ?? '', schemaVersion: 1 },
    reviewedText: `${sliceId} 的 Designer 裁决收件后没有留下阻塞项：这一轮收口，下一步调用 report。`
  })
}

/**
 * Snapshot the next-part task book before a controlled replacement may touch it.
 *
 * Only a truly absent path (`lstat` ENOENT) counts as "no old book". A symlink (including a dangling
 * one), any non-regular object, or an unreadable regular file is refused before any write, so the old
 * original is never followed, replaced or deleted by a later compensation.
 * @param {string} path - absolute next-part task book path
 * @returns `{ path, existed, bytes }`; `bytes` is the exact original Buffer when the path is a regular file
 */
async function nextPartBookSnapshotOf(path) {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, existed: false, bytes: null }
    fail(`${path} 的旧任务书查不了（${error?.code ?? '未知错误'}）：不能确认旧内容，这次没有写任何状态`)
  }
  if (info.isSymbolicLink()) {
    fail(`${path} 的旧任务书是符号链接（含悬空链接）：受控换段不会跟随、替换或删除它，这次没有写任何状态`)
  }
  if (!info.isFile()) {
    fail(`${path} 的旧任务书不是普通文件：不能覆盖它，也不能在拒绝时猜着恢复，这次没有写任何状态`)
  }
  let bytes
  try {
    bytes = await readFile(path)
  } catch (error) {
    fail(`${path} 的旧任务书读不出来（${error?.code ?? '未知错误'}）：不能确认旧内容，这次没有写任何状态`)
  }
  return { path, existed: true, bytes }
}

/**
 * Confirm the next-part task book on disk is exactly the artifact the real writer produced.
 *
 * The first readback after the write is only a look at the disk, never the identity of the prepared
 * version: the identity is the complete-file digest the writer itself can account for, including the
 * issuance line and the fingerprint trailer. A file replaced between the writer's rename and this look
 * therefore cannot be adopted as "the prepared version"; it is left untouched and the Lead is asked to
 * check it instead of a later compensation restoring or deleting someone else's file.
 * @param {object} prepared - `prepareNextPart` result carrying the writer's full-file identity
 * @param {string} fallbackPath - path the snapshot was taken from
 * @returns `{ path, fileSha256, fileBytes }` for the confirmed book
 */
async function confirmedPreparedNextPartBookOf(prepared, fallbackPath) {
  const path = typeof prepared?.taskBookPath === 'string' && prepared.taskBookPath !== ''
    ? prepared.taskBookPath : fallbackPath
  const expectedSha256 = typeof prepared?.taskBookFileSha256 === 'string' ? prepared.taskBookFileSha256 : ''
  const expectedBytes = prepared?.taskBookFileBytes
  if (!/^[0-9a-f]{64}$/.test(expectedSha256) || !Number.isSafeInteger(expectedBytes) || expectedBytes < 0) {
    fail(`${path} 无法确认本次准备的任务书版本：写者没有给出完整字节摘要，这次没有改任何状态，`
      + '也没有动当前文件；请核对这个文件')
  }
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    fail(`${path} 刚写完就查不到（${error?.code ?? '未知错误'}）：本次准备的任务书不在原处，`
      + '这次没有改任何状态，也没有动当前文件；请核对这个文件')
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    fail(`${path} 刚写完就不再是普通文件：本次准备的任务书已被替换，这次没有改任何状态，`
      + '也没有动当前文件；请核对这个文件')
  }
  let bytes
  try {
    bytes = await readFile(path)
  } catch (error) {
    fail(`${path} 刚写完就读不出来（${error?.code ?? '未知错误'}）：这次没有改任何状态，`
      + '也没有动当前文件；请核对这个文件')
  }
  if (bytes.length !== expectedBytes || sha256Of(bytes) !== expectedSha256) {
    fail(`${path} 刚写完后、首次回读时已经不是写者产出的那一份（被替换或改过）：本次没有改任何状态，`
      + '保留当前内容，请核对这个文件')
  }
  return { path, fileSha256: expectedSha256, fileBytes: expectedBytes }
}

/**
 * Synchronous last look at the locked module document before a rejection compensation touches the book.
 * The same revision is not enough at this moment: a writer that ignores the lock could have replaced the
 * state without bumping the revision, so the whole document is compared with the locked pre-write state.
 * @param moduleDir - absolute module directory
 * @param original - the locked pre-write module document
 * @returns true when the document on disk is still exactly that state
 */
function lockedModuleStateUnchangedOf(moduleDir, original) {
  let live
  try {
    live = JSON.parse(readFileSync(join(moduleDir, MODULE_FILE), 'utf8'))
  } catch {
    return false
  }
  if (!isPlainObject(live)) return false
  try {
    return JSON.stringify(live) === JSON.stringify(original)
  } catch {
    return false
  }
}

/**
 * Synchronous last look at the target book before the final rename or removal: it must still be a regular
 * file holding exactly the complete bytes the real writer produced.
 * @param preparedBook - `{ path, fileSha256, fileBytes }` of the writer's book
 * @returns a Chinese reason when the target may not be touched, or '' when it is still ours
 */
function targetBookOwnershipProblemOf(preparedBook) {
  let info
  try {
    info = lstatSync(preparedBook.path)
  } catch (error) {
    return `收尾前当前任务书读不到（${error?.code ?? '未知错误'}）`
  }
  if (info.isSymbolicLink() || !info.isFile()) return '收尾前当前任务书已不是普通文件'
  let bytes
  try {
    bytes = readFileSync(preparedBook.path)
  } catch (error) {
    return `收尾前当前任务书读不出来（${error?.code ?? '未知错误'}）`
  }
  if (bytes.length !== preparedBook.fileBytes || sha256Of(bytes) !== preparedBook.fileSha256) {
    return '收尾前当前任务书已不是本次准备的那一版'
  }
  return ''
}

/**
 * The store's in-lock rejection hook for the controlled next-part task book replacement.
 *
 * Only a write the store reports as definitely uncommitted, still holding the module lock, whose locked
 * module record is still the original revision, and whose current target still matches the complete-file
 * digest of the artifact the real writer produced may be restored (or removed when the old path was truly
 * absent). The first readback is never the identity, so a file replaced after the write is kept as it is.
 * Unknown commit results, a lost lock, a winning write, or a target someone else changed are left
 * untouched, with a note telling the Lead to check the book. The old bytes are restored through a latin1
 * round-trip so any bytes, not only valid UTF-8, come back exactly.
 *
 * All slow work is done before the last synchronous gate: the old bytes are staged in a flushed temporary
 * file first, then every asynchronous check runs, and only after they all finish are the lock generation,
 * the locked module state and the target's own bytes and type checked again synchronously before one
 * synchronous rename or removal. That keeps the last read from being followed by an awaited write helper
 * that could overwrite or delete a file another writer put there. It is not a cross-process
 * compare-and-swap against a writer that ignores the lock; when the final gate cannot be confirmed, the
 * current content is kept and the note asks the Lead to check the book.
 * @param options - `{ moduleDir, snapshot, preparedBook, original, outcome, lockHeld, lockHeldNow }`
 * @returns `{ note }`; the store appends it to the rejection
 */
async function restoreNextPartBookOnRejection({
  moduleDir, snapshot, preparedBook, original, outcome, lockHeld, lockHeldNow
}) {
  if (snapshot === null) return null
  const askCheck = (why) => ({ note: `下一段任务书没有自动恢复（${why}）；请核对 ${snapshot.path}` })
  if (outcome !== 'not-committed') return askCheck('写入结果未知，不能确认未提交')
  if (lockHeld !== true) return askCheck('已失去模块锁，不能安全恢复')
  if (!isPlainObject(original) || !Number.isInteger(original.revision) || preparedBook === null) {
    return askCheck('无法确认这次写入的那一版')
  }
  if (pathKey(preparedBook.path) !== pathKey(snapshot.path)) {
    return askCheck('本次准备的任务书路径和原记录不同')
  }
  if (!/^[0-9a-f]{64}$/.test(String(preparedBook.fileSha256 ?? ''))
    || !Number.isSafeInteger(preparedBook.fileBytes)) {
    return askCheck('无法确认这次写入的那一版')
  }
  // Stage the old bytes before the slow verification starts: the restore is then one synchronous rename,
  // with no awaited file preparation between the last checks and the swap.
  let stagedRestore = null
  if (snapshot.existed === true) {
    if (!Buffer.isBuffer(snapshot.bytes)) return askCheck('旧任务书内容不可用，无法准备恢复')
    try {
      stagedRestore = await prepareTextFile(snapshot.path, snapshot.bytes.toString('latin1'), 'latin1')
    } catch (error) {
      return askCheck(`没法准备要恢复的旧任务书（${error?.code ?? '未知错误'}）`)
    }
  }
  const abandonStaged = () => {
    if (stagedRestore !== null) {
      discardPreparedFile(stagedRestore)
      stagedRestore = null
    }
  }
  let live = null
  try {
    live = await readModule(moduleDir)
  } catch {
    live = null
  }
  if (live === null || live.revision !== original.revision) {
    abandonStaged()
    return askCheck('锁内当前模块已不是原版本，可能是另一份写入生效或提交结果不确定')
  }
  let info
  try {
    info = await lstat(preparedBook.path)
  } catch (error) {
    abandonStaged()
    return askCheck(`当前任务书读不到（${error?.code ?? '未知错误'}）`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    abandonStaged()
    return askCheck('当前任务书已不是普通文件')
  }
  let currentBytes
  try {
    currentBytes = await readFile(preparedBook.path)
  } catch (error) {
    abandonStaged()
    return askCheck(`当前任务书读不出来（${error?.code ?? '未知错误'}）`)
  }
  if (currentBytes.length !== preparedBook.fileBytes || sha256Of(currentBytes) !== preparedBook.fileSha256) {
    abandonStaged()
    return askCheck('当前任务书已不是本次准备的那一版，保留当前内容')
  }
  // Everything that awaited is done. The lock generation, the locked module state and the target's own
  // bytes and type are checked once more without awaiting, and the final rename or removal follows in the
  // same tick. Any doubt keeps the current file and asks the Lead to check it.
  if (typeof lockHeldNow !== 'function' || lockHeldNow() !== true) {
    abandonStaged()
    return askCheck('收尾前模块锁已经不是本次持有的那一代，保留当前内容')
  }
  if (!lockedModuleStateUnchangedOf(moduleDir, original)) {
    abandonStaged()
    return askCheck('收尾前锁内当前模块已不是原来的状态，保留当前内容')
  }
  const targetProblem = targetBookOwnershipProblemOf(preparedBook)
  if (targetProblem !== '') {
    abandonStaged()
    return askCheck(`${targetProblem}，保留当前内容`)
  }
  try {
    if (snapshot.existed === true) {
      renameSync(stagedRestore, snapshot.path)
      stagedRestore = null
      return { note: '拒绝后已把下一段任务书逐字恢复为原内容；请核对' }
    }
    unlinkSync(preparedBook.path)
    return { note: '拒绝后已移除本次准备的下一段任务书；请核对' }
  } catch (error) {
    abandonStaged()
    return { note: `下一段任务书恢复失败（${error?.code ?? error?.message ?? '未知错误'}）；请核对 ${snapshot.path}` }
  }
}

async function closeReviewRound({
  action, moduleDir, current, slice, sliceId, context, agent, at, mutate, afterMutate = null, deliveryGate = null,
  writeGuard = null, honorImplementationSkip = false, beforeCommit = null, beforeSelect = null
}) {
  const write = typeof mutate === 'function' ? mutate : () => {}
  const afterWrite = typeof afterMutate === 'function' ? afterMutate : null
  // The choice entrance passes a lock-time guard and the conflict entrance passes evidence hooks;
  // other callers keep the gate options exactly as before. Both are composed in one helper.
  const writeOptionsOf = (hooks = {}) => composeWriteOptionsOf(deliveryGate, {
    writeGuard,
    beforeCommit: hooks.beforeCommit ?? beforeCommit,
    beforeSelect: hooks.beforeSelect ?? beforeSelect,
    onRejected: hooks.onRejected ?? null
  })
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  // A same-part controlled reissue was the way back to the review that is closing now: it ends with
  // this clean round like every normal review and does not park the next part behind a second
  // recovery entrance. The adjacent-part and manual recoveries keep their own explicit hand-over.
  const recheckRecovery = isPlainObject(slice.reviewRecovery)
    && slice.reviewRecovery.mode === SAME_PART_RECHECK_MODE
  if (hasNextPart && isTeamDelivery(slice)) {
    // A user-skipped or otherwise unfinished required command cannot be a green basis for crossing into
    // the next part, even when the check itself passed. Reuse the same-round rule (with the proven
    // paths-not-due exemption); the next part is left untouched and the stop asks for a real check or a
    // user decision.
    const lastCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
    const gaps = deliveryRequiredCommandGapsOf(slice, lastCheck)
    if (gaps.length > 0) {
      const detail = `${sliceId} 的必需命令这一轮没有完成（${gaps.slice(0, 3).join('；')}）：`
        + '不能跨到下一段；先补跑必需命令并按同轮规则重新 check，或由用户决定是否跳过。'
      const stopped = await updateModule(moduleDir, current.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        write(target, draft)
        stopSlice(draft, sliceId, 'review-contract', detail, at)
        return null
      }, writeOptionsOf())
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: stopped.module, at })
      })
      await cancelClearedReminder({
        context, agent, previousScheduleId, sliceAfter: findSlice(stopped.module, sliceId)
      })
      const finished = await completeReviewTask({
        teams: context.teams, agent, slice: findSlice(stopped.module, sliceId), moduleDir, sliceId, at
      })
      return { outcome: 'command-gap', updated: stopped, prepared: null, finished, reminderNote: null, detail }
    }
  }
  if (hasNextPart && isPlainObject(slice.reviewRecovery) && !recheckRecovery) {
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      write(target, draft)
      parkRecoveredPart(target, at)
      if (afterWrite !== null) afterWrite(target, draft)
      return null
    }, writeOptionsOf())
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    const finished = await completeReviewTask({
      teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
    })
    return { outcome: 'recovery-ready', updated, prepared: null, finished, reminderNote: null }
  }
  if (!hasNextPart) {
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      write(target, draft)
      delete target.pendingNextPart
      if (recheckRecovery) delete target.reviewRecovery
      target.status = 'reviewed'
      if (isConvergent(slice)) {
        delete target.frozenCases
        delete target.verify
        // The round closes on this exact candidate: that is the only moment the review can be bound to
        // the check, the snapshot and the reviewer that really read it.
        recordIndependentReviewEvidence(target)
        // The same trusted conclusion may confirm a new risk of this very candidate: then the policy is
        // raised and the same snapshot is re-frozen under the new policy id in this same write.
        applyQualifiedReviewRiskRaise(target, { at, action })
      }
      if (afterWrite !== null) afterWrite(target, draft)
      return null
    }, writeOptionsOf())
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    // The round was taken back and there is no next dispatch here, so the Reviewer's timer is settled.
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    const finished = await completeReviewTask({
      teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
    })
    return { outcome: 'reviewed', updated, prepared: null, finished }
  }
  const nextIndex = slice.currentPart + 1
  const prospective = { ...slice, currentPart: nextIndex }
  // The next-part dispatch is the delivery's own only when the controlled adapter is installed; the old
  // path keeps its old watch, so the book, the ledger and the reminder read one judgment.
  const v2NextPart = isTeamDelivery(prospective) && formalDeliveryOn(context)
  // A manual Slice dispatches nothing, so the next-part budget is not a condition for switching parts.
  // A pending implementation skip is part of this same write: the closing batch must hand the next part
  // over as manual from the start, not discover the skip after a book and a dispatch were prepared.
  const implementationSkipPending = honorImplementationSkip === true
    && afterWrite !== null
    && isTeamDelivery(slice) && slice.manualImplementation !== true
    && skips(current, slice, 'implementation')
  const manualPart = slice.manualImplementation === true || implementationSkipPending
  // On the delivery protocol the next-part dispatch takes a slot from the frozen V2 ledger; a reserved
  // unknown start counts, so the last slot is never treated as free. The old path keeps its counter.
  const nextPartRoom = isTeamDelivery(prospective) && v2DispatchAccounted(prospective)
    ? v2DispatchRoomOf({ slice: prospective, config: context.config, partId: usageKey(prospective) }) > 0
    : canDispatch(prospective, context.config)
  let manualNext = manualPart
  if (!manualPart && !nextPartRoom) {
    // The next part is not switched here: switching would mark a part reviewed before it was
    // implemented, so only the conclusion and the stop are written.
    const stopped = await budgetStop(action, {
      moduleDir,
      module: current,
      sliceId,
      slice: prospective,
      config: context.config,
      context,
      extra: (draft) => {
        write(findSlice(draft, sliceId), draft)
      },
      budgetKey: usageKey(prospective),
      deliveryGate,
      writeGuard,
      beforeCommit,
      beforeSelect
    })
    const finished = await completeReviewTask({ teams: context.teams, agent, slice, moduleDir, sliceId, at })
    return { outcome: 'budget', updated: null, prepared: null, finished, stopped }
  }
  let prepared = null
  // Compensation for a rejected controlled next-part write is limited to the choices path; other
  // callers, including the old protocol, keep their existing behavior and board side effects.
  const compensateNextBook = writeGuard !== null
  let nextBookSnapshot = null
  let preparedBook = null
  const writeNextBook = async (draft) => {
    const target = findSlice(draft, sliceId)
    const manualForBook = manualNext === true || target?.manualImplementation === true
    const compensateBook = compensateNextBook && !manualForBook
    if (compensateBook) {
      nextBookSnapshot = await nextPartBookSnapshotOf(implTaskBookPathOf(moduleDir, sliceId))
    }
    prepared = await prepareNextPart({
      moduleDir, module: current,
      slice: manualForBook ? { ...slice, manualImplementation: true } : slice,
      context, agent,
      ...(compensateBook ? { bookIdentity: true } : {})
    })
    if (prepared.budgetStopped === true) {
      fail(`${sliceId} 下一段的派发次数刚好用完了：请重新调用 ${action} 再按预算停下处理`)
    }
    if (prepared.board !== null) target.board = prepared.board
    if (compensateBook && prepared?.manual !== true && prepared?.budgetStopped !== true) {
      preparedBook = await confirmedPreparedNextPartBookOf(prepared, implTaskBookPathOf(moduleDir, sliceId))
    }
  }
  const mutateNextPart = (draft) => {
    const target = findSlice(draft, sliceId)
    // `write` records this round's receipt, so the commit of the passing round is read from the draft
    // that already carries it: the Slice read on entry still has this round marked as not taken back.
    write(target, draft)
    if (recheckRecovery) delete target.reviewRecovery
    const doneCommit = latestReviewCommitOf(target)
    const targetParts = Array.isArray(target.parts) ? target.parts : []
    target.parts = targetParts.map((part, index) => (index === slice.currentPart
      ? { ...part, doneCommit }
      : part))
    target.currentPart = nextIndex
    target.status = 'implementing'
    delete target.pendingNextPart
    // Run the same-write skip progression first: a pending implementation skip marks the draft manual
    // before this branch decides whether to build a book, count a dispatch or leave a watch.
    if (afterWrite !== null) afterWrite(target, draft)
    manualNext = target.manualImplementation === true || manualPart
    pointActiveExecutorAt(target, slice, { sliceId, partIndex: nextIndex, manual: manualNext })
    // A manual next part writes no dispatch, no watch and no task: the caller only switches the part.
    if (manualNext) return null
    if (!v2DispatchAccounted(target)) countDispatch(target)
    // The next part is handed to the same Tasker in this write, so the watch names the part it delivers.
    recordDispatchWatch(target, {
      role: 'tasker',
      name: childNameOf({ role: 'tasker', id: sliceId, slice }),
      part: parts[nextIndex]?.id ?? null,
      round: null,
      at,
      controlled: v2NextPart
    })
    return null
  }
  const restoreBookOnRejection = async ({ original, outcome, lockHeld, lockHeldNow }) => restoreNextPartBookOnRejection({
    moduleDir, snapshot: nextBookSnapshot, preparedBook, original, outcome, lockHeld, lockHeldNow
  })
  const updated = await updateModule(moduleDir, current.revision, mutateNextPart, writeOptionsOf({
    beforeCommit: beforeCommit === null
      ? writeNextBook
      : async (draft, info) => {
        await writeNextBook(draft, info)
        await beforeCommit(draft, info)
      },
    onRejected: compensateNextBook ? restoreBookOnRejection : null
  }))
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    const rel = sliceRelPath(join(moduleDir, sliceId), prepared?.taskBookPath ?? '')
    if (rel !== null && Number.isSafeInteger(prepared?.taskBookBytes)) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: [{ category: 'tasks', relPath: rel, bytes: prepared.taskBookBytes }]
      })
    }
    if (typeof prepared?.taskBookPath === 'string' && typeof prepared?.sha12 === 'string') {
      registerRoleDispatch(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        role: 'tasker',
        stage: 'implementation',
        part: prepared.nextPart?.id ?? null,
        round: null,
        taskBookPath: prepared.taskBookPath,
        sha12: prepared.sha12,
        parentSessionId: String(agent?.id ?? ''),
        at,
        deliveryControlled: v2NextPart
      })
    }
  })
  // A manual next part is no dispatch at all: the timer of the round just taken back is simply settled.
  if (prepared.manual === true) {
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    const finished = await completeReviewTask({
      teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
    })
    return { outcome: 'next-part', updated, prepared, finished, reminderNote: null, manual: true }
  }
  // The next part is handed to the same Tasker in that write, so a timer of the round just taken back is
  // replaced by the timer of this new dispatch.
  const reminder = await armDispatchReminder({
    moduleDir,
    module: updated.module,
    sliceId,
    committedRevision: updated.module.revision,
    previousScheduleId,
    context,
    agent
  })
  const finished = await completeReviewTask({
    teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
  })
  return { outcome: 'next-part', updated, prepared, finished, reminderNote: dispatchReminderNote(reminder) }
}

/**
 * The answer of a receipt whose only open point is the named supplement the real-named original did not
 * hand in.
 *
 * The round is not concluded and nothing is written: the old ids stay open, the Slice stays in review and
 * the received original stays on record as history. Asking for another original is only safe when
 * nothing else this receipt carried would be lost by it, so the answer is given only when this round has
 * exactly one received original, no new finding, nothing the Reviewer could not verify, and every open
 * group of the round is one of those old items. A measured mismatch, an unproven identity, an objection
 * of a second original, a failed rule or a missing required proof are never treated as a mere missing
 * piece.
 * @param options - `{ slice, sliceId, partId, round, external, grading, peerState, newIssues, uncertain,
 *   resultPath, resultSha12 }`
 * @returns the action result, or null when this receipt has to be concluded the normal way
 */
function supplementPendingReceiptOf({
  slice, sliceId, partId, round, external, grading, peerState, newIssues, uncertain, resultPath, resultSha12
}) {
  if (external !== null || grading === null || !isTeamDelivery(slice)) return null
  const pending = (Array.isArray(grading.context?.supplementPendingIds) ? grading.context.supplementPendingIds : [])
    .map((id) => gradingTextOf(id)).filter((id) => id !== '')
  if (pending.length === 0) return null
  // A re-dispatch signs a fresh task book, so another original of this round would no longer be part of
  // the next receipt: an objection, a new finding or a verified failure of a peer must not be dropped.
  if (peerState !== null && (peerState.open.length > 0 || peerState.completed.length > 0)) return null
  if (newIssues.length > 0) return null
  if ((Array.isArray(uncertain?.unknown) ? uncertain.unknown : []).length > 0) return null
  if ((Array.isArray(uncertain?.unverifiable) ? uncertain.unverifiable : []).length > 0) return null
  const groups = (Array.isArray(grading.groups) ? grading.groups : [])
    .filter((group) => !group?.priorSettled && !group?.ruleBacklog)
  if (groups.length === 0) return null
  const issueById = new Map((Array.isArray(grading.issues) ? grading.issues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]).filter(([id]) => id !== ''))
  const blocking = new Set()
  for (const group of groups) {
    if (!['hard', 'missing', 'dispute'].includes(gradingTextOf(group?.classification))) return null
    const ids = (Array.isArray(group?.issueIds) ? group.issueIds : []).map(gradingTextOf).filter((id) => id !== '')
    // A blocker without problem ids is a server fact (a failed rule, a missing required proof) that a
    // re-dispatch would not carry over; the receipt is concluded the normal way instead.
    if (ids.length === 0) return null
    for (const id of ids) {
      if (!pending.includes(id)) return null
      if (gradingTextOf(issueById.get(id)?.status) === 'closed') return null
      blocking.add(id)
    }
  }
  if (blocking.size !== new Set(pending).size) return null
  const ids = [...pending]
  const reason = `${sliceId} 第 ${round} 轮审查的原件只差补证：${ids.join('、')} 答了 resolved，`
    + '但同一份原件的 previous 条目里没有可用的 repair.cases 补证矩阵'
  return {
    ok: false,
    needsUser: true,
    action: 'review-ingest',
    sliceId,
    round,
    part: partId,
    kind: 'review-supplement',
    status: slice.status,
    next: 'review-render',
    supplementPendingIds: ids,
    reason,
    handoff: { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 },
    text: [
      `${sliceId} 第 ${round} 轮审查的原件已经收到，但只有补证没交齐：${ids.join('、')} 答了 resolved，`
        + '同一份原件的 previous 条目里却没有可用的 repair.cases 补证矩阵（每条 { test, input, expected }）。',
      '这一轮没有其余阻塞、没有新问题、也没有未核实的项，所以这次不写任何状态：旧号保持未关，Slice 仍停在审查中，'
        + '已收到的原件作为历史保留，不能改写，也不能拿来顶替新原件。',
      '缺的只是这份补证，不是要再改代码，所以不开修复轮，也不占修复轮次数。',
      '下一步：调用 review-render 同轮重派（照常授权、占一次派发额度，任务书和派发编号换新）'
        + '→ 用新任务书登记一次新的审查尝试（delivery-attempt，op: register，role: reviewer，stage / part / round 用返回的 delivery）'
        + '→ 让 Reviewer 在同一份新原件里对旧号给出带证据的 resolved（原报告位置与当前代码、原失效条件三事实、每一对真实观测的引用）'
        + '和完整的 repair.cases → 用新尝试的回执调用 review-ingest，收下完整原件后再调 review-verify。',
      '现在不要调用 review-verify（没有核实清单），也不要拿这份旧原件重收。'
    ].join('\n')
  }
}

/**
 * Record and classify one new-protocol review result: the ordinary path stays `verifying` so
 * `review-verify` can consume the already-received Reviewer evidence (and dispatch the one Designer
 * arbitration when the policy asks for it); a clean result closes the round right there.
 * @returns the action result for the Lead
 */
async function ingestNewFlow({
  moduleDir, current, slice, sliceId, partId, round, ingestedStage, reviewIndex, reviews, recordPatch,
  newIssues, mergedIssues, counts, uncertain, at, reviewArtifact, reviewValue, external, resultPath,
  resultSha12, dispatch, context, agent, deliveryGate = null, grading = null, check = null,
  autoBacklog = [], gradingNotes = [], conflictGuard = null, conflictSelectGuard = null
}) {
  const mode = modeOf(current, slice)
  const budget = budgetOf(slice, context.config, partId)
  const plan = planConvergence({ slice, part: partId, mode, issues: mergedIssues, round, budget })
  // Evidence grading is the truth of a V2 round: hard/missing/dispute groups and unselected ordinary
  // groups keep the round open, while the old red/must-fix plan may no longer close it or write ordinary
  // findings into the backlog on its own. The legacy convergence flow still runs for slices without the
  // delivery record and for the fix/arbitration steps that the following tasks rewire.
  const graded = isTeamDelivery(slice) && grading !== null && check !== null
  const gradedGroups = graded ? grading.groups : []
  // Same-root repeats settled by a prior decision and unrelated re-review omissions moved to the rule
  // backlog are not open choices or blockers of this round.
  const activeGradedGroups = gradedGroups.filter((group) => !group?.priorSettled && !group?.ruleBacklog)
  const gradedBlocking = graded
    ? activeGradedGroups.filter((group) => ['hard', 'missing', 'dispute'].includes(group.classification))
    : []
  const gradedOrdinary = graded ? activeGradedGroups.filter((group) => group.classification === 'ordinary') : []
  const gradedPending = gradedBlocking.length > 0 || gradedOrdinary.length > 0
  const gradingIssueById = new Map((Array.isArray(grading?.issues) ? grading.issues : [])
    .filter(isPlainObject).map((issue) => [gradingTextOf(issue.id), issue]).filter(([id]) => id !== ''))
  const gradedVerifyIds = [...new Set(activeGradedGroups
    .filter((group) => ['hard', 'missing', 'dispute'].includes(gradingTextOf(group.classification)))
    .flatMap((group) => (Array.isArray(group.issueIds) ? group.issueIds : []).map(gradingTextOf))
    .filter((id) => id !== ''))]
    .filter((id) => gradingTextOf(gradingIssueById.get(id)?.status) !== 'closed')
  const verifyIds = graded ? gradedVerifyIds : [...new Set(plan.blockers)]
  const autoBacklogEntries = Array.isArray(autoBacklog) ? autoBacklog.filter(isPlainObject) : []
  const gradingNoteLines = (Array.isArray(gradingNotes) ? gradingNotes : [])
    .map((line) => String(line ?? '').trim()).filter((line) => line !== '')
  const backlogRecords = mergedIssues.filter((issue) => plan.backlog.includes(issue.id))
  const backlog = graded
    ? { issues: grading.issues, entries: [] }
    : backlogDecisionOf(mergedIssues, backlogRecords, at)
  const baseIssues = backlog.issues
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const handoff = { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 }
  const gradeOnDraft = (target, verifyIssueIds = null) => writeGradingOnDraft(target, {
    reviewIndex, groups: grading.groups, issues: grading.issues, generation: grading.generation,
    partId, round, check, at, verifyIssueIds
  })
  const committed = (updatedModule) => {
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updatedModule, at })
      if (reviewArtifact !== null) {
        metrics.recordArtifacts?.({ moduleDir, module: updatedModule, sliceId, at, items: [reviewArtifact] })
      }
      recordCompletedRounds(context, {
        moduleDir,
        module: updatedModule,
        sliceId,
        rounds: [{ role: 'reviewer', stage: ingestedStage, part: partId, round, result: 'completed', at }]
      })
    })
  }
  const finishRoundTask = async (updatedModule) => {
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updatedModule, sliceId)
    })
    return completeReviewTask({
      teams: context.teams, agent, slice: findSlice(updatedModule, sliceId), moduleDir, sliceId, at
    })
  }
  const closeNow = graded ? !gradedPending : plan.action === 'done'
  if (closeNow) {
    const closed = await closeReviewRound({
      action: 'review-ingest', moduleDir, current, slice, sliceId, context, agent, at,
      deliveryGate, beforeCommit: conflictGuard, beforeSelect: conflictSelectGuard,
      mutate: (target, draft) => {
        recordPatch(target)
        if (graded) {
          gradeOnDraft(target)
          appendBacklog(draft, autoBacklogEntries)
        } else {
          target.issues = baseIssues
          appendBacklog(draft, backlog.entries)
        }
        delete target.frozenCases
        delete target.verify
      }
    })
    if (closed.outcome === 'budget') return withBoardNote(closed.stopped, closed.finished.warning)
    committed(closed.updated.module)
    if (closed.outcome === 'command-gap') {
      return {
        ok: false,
        needsUser: true,
        action: 'review-ingest',
        sliceId,
        round,
        kind: 'review-contract',
        reason: closed.detail,
        issueIds: newIssues.map((issue) => issue.id),
        handoff,
        text: withDocWarning(withBoardNote([
          `${sliceId} 第 ${round} 轮审查结论已经记下，但这一轮不能跨到下一段：必需命令没有完成。`,
          String(closed.detail ?? ''),
          '下一步：补跑必需命令并重新 check，或由用户明确决定是否跳过。'
        ].join('\n'), closed.finished?.warning ?? null), closed.updated.docWarning)
      }
    }
    if (closed.outcome === 'recovery-ready') {
      const recovered = findSlice(closed.updated.module, sliceId)
      return {
        ok: true, action: 'review-ingest', sliceId, round, status: recovered.status, next: 'review-render',
        recoveryPending: true, passed: true, counts,
        issueIds: newIssues.map((issue) => issue.id),
        backlogIds: backlog.entries.map((entry) => entry.from),
        handoff,
        text: withDocWarning(withBoardNote([
          `${sliceId} 第 ${round} 轮恢复后的新审查没有留下阻塞项；原审查和这次新审查都保留。`,
          ...backlogLinesOf(backlog.entries),
          '没有自动推进或派发下一段。用户明确要求继续后，再调用 review-render。'
        ].join('\n'), closed.finished.warning), closed.updated.docWarning)
      }
    }
    if (closed.outcome === 'next-part') {
      return nextPartResult({
        sliceId, part: closed.prepared.nextPart, prepared: closed.prepared, at, dispatch,
        docWarning: closed.updated.docWarning, boardWarning: closed.finished.warning,
        reminderNote: closed.reminderNote
      })
    }
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 第 ${round} 轮审查没有留下阻塞项${graded ? `（${gradingSummaryTextOf(gradedGroups)}）` : ''}。这一轮：🔴 ${counts.red} 个、必须修 ${counts.mustFix} 个、🟡 ${counts.yellow} 个、🟢 ${counts.green} 个、疑问 ${counts.question} 个。`,
      ...(graded ? [] : backlogLinesOf(backlog.entries)),
      ...gradingNoteLines,
      ...(graded ? backlogLinesOf(autoBacklogEntries) : []),
      ...questionLinesOf(newIssues),
      ...clueNoteLinesOf(reviewValue),
      ...uncertaintyLinesOf(uncertain, { graded }),
      '下一步：调用 report 生成阶段报告。'
    ]
    return {
      ok: true,
      action: 'review-ingest',
      sliceId,
      round,
      status: 'reviewed',
      next: 'report',
      passed: true,
      counts,
      issueIds: newIssues.map((issue) => issue.id),
      backlogIds: [...backlog.entries, ...autoBacklogEntries].map((entry) => entry.from).filter((id) => id !== ''),
      ...(graded ? { grading: gradingSummaryOf(gradedGroups) } : {}),
      handoff,
      text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished.warning), closed.updated.docWarning)
    }
  }
  if (!graded && plan.action === 'stop') {
    const kind = plan.reason?.includes('契约') ? 'review-contract'
      : plan.reason?.includes('预算') ? 'budget' : 'fix-limit'
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      recordPatch(target)
      target.issues = baseIssues
      appendBacklog(draft, backlog.entries)
      stopSlice(draft, sliceId, kind, plan.reason, at)
      return null
    }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
    committed(updated.module)
    const finished = await finishRoundTask(updated.module)
    return {
      ok: false,
      needsUser: true,
      action: 'review-ingest',
      sliceId,
      round,
      kind,
      reason: plan.reason,
      issueIds: newIssues.map((issue) => issue.id),
      backlogIds: backlog.entries.map((entry) => entry.from),
      handoff,
      text: withDocWarning(withBoardNote(
        `${sliceId} 停下来等用户决定：${plan.reason}\n没有开修复轮，也没有派发；普通问题已经写进待办。`,
        finished.warning
      ), updated.docWarning)
    }
  }
  // verify / arbitrate: the plugin, not the Lead, settles the received evidence in `review-verify`.
  let riskRaised = null
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    recordPatch(target, verifyIds)
    if (graded) {
      gradeOnDraft(target, verifyIds)
      appendBacklog(draft, autoBacklogEntries)
    } else {
      target.issues = baseIssues
      appendBacklog(draft, backlog.entries)
      target.verify = { part: partId, round, issueIds: verifyIds, at }
    }
    // A confirmed new risk of this very candidate is raised while the round is still open: a high-risk
    // fact may keep the round from closing, so the raise must not wait for a close that may never come.
    riskRaised = applyQualifiedReviewRiskRaise(target, { at, action: 'review-ingest' })
    if (riskRaised !== null) {
      // The pending verification was bound to the candidate this raise retired, so it can no longer
      // settle. It is retired from the active slot - never silently dropped: the record, its issue
      // ids, this round's counts and the raise that retired it stay on the round's review, the open
      // hard items stay open on the Slice, and nothing here closes or accepts anything. The Slice
      // stands on the candidate re-frozen from the same snapshot under the new policy, so the next
      // round can go on and supplement evidence.
      const retired = isPlainObject(target.verify) ? { ...target.verify } : null
      const ledgerNow = Array.isArray(target.deliveryV2?.riskRaises) ? target.deliveryV2.riskRaises : []
      const lastRaise = ledgerNow.length > 0 ? ledgerNow[ledgerNow.length - 1] : null
      const roundReview = (Array.isArray(target.reviews) ? target.reviews : []).filter(isLiveReview).at(-1)
      if (retired !== null && isPlainObject(roundReview)) {
        roundReview.retiredVerify = {
          ...retired,
          retiredAt: at,
          retiredBy: 'risk-raise',
          reason: '这次核实绑定的是被风险上调替换掉的旧候选，不能再收口；记录退役保留，原问题仍开着',
          counts: structuredClone(counts),
          fromPolicyId: gradingTextOf(lastRaise?.fromPolicyId),
          toPolicyId: gradingTextOf(lastRaise?.toPolicyId),
          fromCandidateId: gradingTextOf(lastRaise?.fromCandidateId),
          toCandidateId: gradingTextOf(lastRaise?.toCandidateId)
        }
      }
      delete target.verify
      target.status = 'checked'
      return null
    }
    target.status = 'verifying'
    return null
  }, writeOptionsWithHook(deliveryGate, conflictGuard, conflictSelectGuard))
  committed(updated.module)
  const finished = await finishRoundTask(updated.module)
  if (riskRaised !== null) {
    const raisedSlice = findSlice(updated.module, sliceId)
    const ledger = Array.isArray(raisedSlice.deliveryV2?.riskRaises) ? raisedSlice.deliveryV2.riskRaises : []
    const last = ledger.length > 0 ? ledger[ledger.length - 1] : null
    return {
      ok: true,
      action: 'review-ingest',
      sliceId,
      round,
      status: 'checked',
      next: 'review-render',
      passed: false,
      counts,
      issueIds: newIssues.map((issue) => issue.id),
      verifyIds,
      ...(graded ? { grading: gradingSummaryOf(gradedGroups) } : {}),
      riskRaised: last === null ? null : {
        from: last.from,
        to: last.to,
        fromPolicyId: last.fromPolicyId,
        toPolicyId: last.toPolicyId,
        fromCandidateId: last.fromCandidateId,
        toCandidateId: last.toCandidateId
      },
      handoff,
      text: withDocWarning(withBoardNote([
        ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
        `${sliceId} 第 ${round} 轮合规整片强审确认了新的重大风险：冻结政策从 ${String(last?.from ?? '')} 上调到 `
          + `${String(last?.to ?? '')}，同一快照已按新政策重冻。`,
        '这一轮的核实记录绑定的是被替换掉的旧候选，不能再收口；本轮的分组、问题与分级都留在记录里。',
        '下一步：对重冻后的候选重新 review-render，安排一次新的整片强审。'
      ].join('\n'), finished.warning), updated.docWarning)
    }
  }
  const pendingChoices = pendingChoicesOfSlice(findSlice(updated.module, sliceId))
  const pendingHint = pendingChoicesHintOf(pendingChoices)
  const gradingPendingLines = graded
    ? gradingBlockersOf({ ...slice, issues: grading.issues }, {
      part: partId, round, generation: grading.generation,
      evidenceVersion: gradingTextOf(slice.verify?.evidenceVersion), candidateId: grading.context.candidateId, groups: gradedGroups
    })
    : []
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    `${sliceId} 第 ${round} 轮审查收下了，有 ${verifyIds.length} 个阻塞问题要收口。这一轮：🔴 ${counts.red} 个、必须修 ${counts.mustFix} 个、🟡 ${counts.yellow} 个、🟢 ${counts.green} 个、疑问 ${counts.question} 个。`,
    ...(graded ? [gradingSummaryTextOf(gradedGroups), ...gradingPendingLines] : []),
    ...(pendingHint === '' ? [] : [pendingHint]),
    ...(graded ? [] : backlogLinesOf(backlog.entries)),
    ...gradingNoteLines,
    ...(graded ? backlogLinesOf(autoBacklogEntries) : []),
    ...questionLinesOf(newIssues),
    ...clueNoteLinesOf(reviewValue),
    ...uncertaintyLinesOf(uncertain, { graded }),
    plan.action === 'arbitrate'
      ? '插件判定这些同根问题该由 Designer 技术裁决收口。'
      : '插件将按已收件的 Reviewer 证据和冻结的机器验收项收口，不需要 Lead 写技术结论。',
    '下一步：调用 review-verify（不要传 verdicts）。'
  ]
  return {
    ok: true,
    action: 'review-ingest',
    sliceId,
    round,
    status: 'verifying',
    next: 'review-verify',
    passed: false,
    counts,
    issueIds: newIssues.map((issue) => issue.id),
    verifyIds,
    backlogIds: [...backlog.entries, ...autoBacklogEntries].map((entry) => entry.from).filter((id) => id !== ''),
    ...(graded ? { grading: gradingSummaryOf(gradedGroups), gradingLines: gradingPendingLines } : {}),
    ...(pendingChoices === null ? {} : { pendingChoices }),
    handoff,
    text: withDocWarning(withBoardNote(lines.join('\n'), finished.warning), updated.docWarning)
  }
}

/** The four conclusions an arbitration decision may carry. */
const ARBITRATION_DECISION_RESULTS = ['confirmed', 'refuted', 'downgrade', 'unverified']

/** Apply one Designer decision list to the stored issues without touching the module document. */
function issuesAfterArbitration(issues, decisions, { round, at } = {}) {
  const byId = new Map((Array.isArray(decisions) ? decisions : [])
    .filter((decision) => isPlainObject(decision) && typeof decision.id === 'string')
    .map((decision) => [decision.id, decision]))
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    const decision = byId.get(issue?.id)
    if (decision === undefined) return issue
    const result = ARBITRATION_DECISION_RESULTS.includes(decision.result) ? decision.result : null
    if (result === null) return issue
    const repair = repairOf(decision.repair)
    const next = {
      ...issue,
      verifyResult: result,
      verifyEvidence: String(decision.evidence ?? ''),
      verifyRound: Number.isInteger(round) ? round : issue?.verifyRound ?? null,
      verifiedAt: at,
      // The Designer's package is kept beside the Reviewer's history instead of overwriting it:
      // `latestRepairOf` prefers the same-round arbitration package without erasing earlier findings.
      ...(repair === null ? {} : { arbitratedRepair: { round: Number.isInteger(round) ? round : null, repair } })
    }
    if (result === 'refuted') return { ...next, status: 'closed', outcome: 'refuted' }
    if (result === 'downgrade') return { ...next, status: 'closed', outcome: 'downgrade' }
    return { ...next, status: 'open' }
  })
}

/**
 * The fix list one arbitration really hands to the next Fixer. The stored issues already carry the
 * Designer's newest package as `arbitratedRepair`, and `latestRepairOf` prefers it when the fix list is
 * rendered; the original `finding.repair` stays untouched, so the Reviewer's own risk and history are
 * never replaced by the arbitration package.
 */
function fixListAfterArbitration(fixes, issues) {
  const byId = new Map((Array.isArray(issues) ? issues : []).map((issue) => [issue?.id, issue]))
  return (Array.isArray(fixes) ? fixes : [])
    .map((fix) => byId.get(fix?.id))
    .filter((issue) => issue !== undefined)
}

/**
 * The result of a `review-verify` that dispatched (or is still waiting for) the Designer arbitration.
 * No Lead verdict is asked for: the Lead only forwards the dispatch and later hands the receipt back.
 */
async function arbitrationDispatchResultOf({
  sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent, redispatchRequested = false
}) {
  if (dispatched.waiting === true) {
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      status: 'verifying',
      next: 'review-verify',
      waiting: true,
      kind: dispatched.kind,
      dispatchId: dispatched.dispatchId,
      handoff: dispatched.handoff ?? null,
      text: `${sliceId} 的技术裁决已经派出、还没收件：不要再派一次，也不要用普通复审绕过。`
        + '下一步：收到 Designer 回执后，带 receipt（外部是 resultPath）再调用 review-verify。'
    }
  }
  if (dispatched.ok !== true) {
    // Every `arbitration-limit` refusal is permanent (no Designer source, A1, or the one arbitration
    // already used): it must leave `verifying` and become a user decision stop instead of waiting forever.
    if (dispatched.kind === 'arbitration-limit' && typeof moduleDir === 'string' && isPlainObject(slice)) {
      return stopNewFlowVerify({
        moduleDir, current, slice, sliceId, partId, round,
        reason: String(dispatched.reason ?? '技术裁决不能再派'),
        kind: 'review-contract', context, agent
      })
    }
    // A re-dispatch that only lacks total budget is recoverable, but the user has to be able to lift a
    // stop: record the ordinary budget stop while keeping the in-flight arbitration and verify record, so
    // `resolve` with added dispatches returns to `verifying` and an explicit re-dispatch can continue.
    if (dispatched.kind === 'budget' && typeof moduleDir === 'string' && isPlainObject(slice)) {
      // On the formal V2 channel an in-flight Designer already holds the last slot: refusing a
      // re-dispatch for budget must not write a stop. Writing one would make the original attempt
      // unreceivable and turn a recoverable "no room right now" into a blocked round. The refusal is
      // zero-write, the original dispatch record and counts stay untouched, and its receipt is still
      // accepted under the original number.
      const formalV2 = isTeamDelivery(slice)
        && v2DispatchAccounted(slice, { pilot: isExternalDispatch(context.config, 'designer') })
      if (redispatchRequested && formalV2) {
        const inFlight = isPlainObject(slice.verify?.arbitration) ? slice.verify.arbitration : null
        const original = inFlight !== null && inFlight.ingestedAt == null
          ? `（在途裁决 ${gradingTextOf(inFlight.dispatchId)}）`
          : ''
        const reason = `${sliceId} 这次重派没有写入任何状态：${String(dispatched.reason ?? '正式派发额度不足')}`
          + `${original}仍保留原任务书和原号，收件时继续用原号；本次没有新增派发、没有改变计数，也没有把这一片停掉。`
        return {
          ok: false,
          action: 'review-verify',
          sliceId,
          kind: 'budget',
          needsUser: true,
          status: gradingTextOf(slice.status),
          next: 'review-verify',
          dispatchId: inFlight === null ? null : gradingTextOf(inFlight.dispatchId),
          handoff: null,
          reason,
          text: reason
        }
      }
      return budgetStop('review-verify', {
        moduleDir, module: current, sliceId, slice, config: context.config, context
      })
    }
    return dispatched
  }
  const lines = [
    `${sliceId} 已派 Designer 技术裁决（${dispatched.channel === 'external' ? '外部 CLI' : '内置'}）。`,
    `任务书：${dispatched.taskBookPath}`,
    `任务书指纹：${dispatched.sha12}`
  ]
  // A built-in arbitration of a Slice on the delivery protocol is a controlled dispatch: the answer
  // carries the registration guide instead of the plain three-line message.
  if (isPlainObject(dispatched.delivery)) {
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      status: 'verifying',
      next: 'arbitrate',
      channel: dispatched.channel,
      dispatchId: dispatched.dispatchId,
      taskBookPath: dispatched.taskBookPath,
      sha12: dispatched.sha12,
      resultPath: null,
      delivery: dispatched.delivery,
      dispatchMessage: null,
      dispatchHint: dispatched.dispatchHint ?? null,
      handoff: dispatched.handoff ?? null,
      text: String(dispatched.text ?? lines.join('\n'))
    }
  }
  if (dispatched.channel === 'external') {
    lines.push('', '下一步：把 externalDispatch.args 原样交给 external_agent_run；结果回来后带 resultPath 调用 review-verify。')
  } else {
    lines.push('', `下一步：把下面这段消息原样发给子智能体 ${dispatched.dispatchHint?.name ?? ''}。`, '',
      String(dispatched.dispatchMessage ?? ''), '', `派发参数：${dispatched.dispatchHint?.example ?? ''}`,
      '结果回来后带 receipt 再调用 review-verify。')
  }
  return {
    ok: true,
    action: 'review-verify',
    sliceId,
    status: 'verifying',
    next: 'arbitrate',
    channel: dispatched.channel,
    dispatchId: dispatched.dispatchId,
    taskBookPath: dispatched.taskBookPath,
    sha12: dispatched.sha12,
    resultPath: dispatched.resultPath ?? null,
    externalDispatch: dispatched.externalDispatch ?? null,
    dispatchMessage: dispatched.dispatchMessage ?? null,
    dispatchHint: dispatched.dispatchHint ?? null,
    handoff: dispatched.handoff ?? null,
    text: lines.join('\n')
  }
}

/** Mark the problems a verification could not settle and stop for the user instead of guessing. */
async function stopNewFlowVerify({
  moduleDir, current, slice, sliceId, partId, round, reason, kind = 'fix-limit', issues = null, context, agent,
  mutate = null, deliveryGate = null, beforeCommit = null, beforeSelect = null
}) {
  const at = currentTime(context)
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    if (Array.isArray(issues)) target.issues = issues
    if (typeof mutate === 'function') mutate(target, draft)
    stopSlice(draft, sliceId, kind, reason, at)
    return null
  }, writeOptionsWithHook(deliveryGate, beforeCommit, beforeSelect))
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  // One place settles the reminder of whatever watch this stop's own write dropped: a stop that keeps the
  // watch (an in-flight result may still arrive) keeps its timer, a cleared one loses both.
  await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  return {
    ok: false,
    needsUser: true,
    action: 'review-verify',
    sliceId,
    kind,
    reason,
    text: withDocWarning(`${sliceId} ${reason}\n没有开修复轮，也没有派发；等用户决定下一步。`, updated.docWarning)
  }
}

/** Stop a verification that left problems nobody can fix from the received evidence. */
async function stopUnverifiedNewFlow({
  moduleDir, current, slice, sliceId, partId, round, issues, unfixable, context, agent, deliveryGate = null
}) {
  const reason = `${sliceId} 收件里没有能直接交给 Fixer 的证据或方案（${unfixable.map((issue) => issue.id).join('、')}）：`
    + '缺关键证据不能自动修复，也不能当通过。'
  return stopNewFlowVerify({
    moduleDir, current, slice, sliceId, partId, round, reason, kind: 'review-contract', issues, context, agent,
    deliveryGate
  })
}

/**
 * The stop kind a convergence plan's own reason belongs to. The Lead reads it in `status`, so a budget
 * stop is not recorded as "修复轮次用完" and a dispute is not recorded as a generic fix limit.
 * @param reason - the plan's stop sentence
 * @returns one of the stop kinds `stopSlice` accepts
 */
function planStopKindOf(reason) {
  const text = String(reason ?? '')
  if (/预算|派发次数|加次数/.test(text)) return 'budget'
  if (/争议|反驳|反证|矛盾/.test(text)) return 'dispute'
  return 'fix-limit'
}

/**
 * Consume one Designer arbitration receipt inside the same write that opens the expert fallback fix
 * round (or closes the round when nothing needs another fix): the decisions become the issues' latest
 * conclusions, the record keeps its `ingestedAt` against replay, and the Designer watch is cleared.
 */
async function consumeArbitrationNewFlow({
  moduleDir, current, slice, sliceId, partId, round, issues, read, record, context, agent, deliveryGate = null,
  taskGuidance = undefined
}) {
  const at = currentTime(context)
  // The receipt concluded about the snapshot the last check measured. Every write below continues from
  // those conclusions, so a tree that moved since then voids the round first instead of being consumed.
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '收取 Designer 裁决',
    deliveryGate
  })
  // V2 receipts are consumed against the frozen policy and formal dispatch ledger, not the old mode
  // expert fallback; the legacy reviewFlow 2 branch below keeps its original behaviour byte for byte.
  if (isTeamDelivery(slice)) {
    return consumeArbitrationV2({
      moduleDir, current, slice, sliceId, partId, round, issues, read, record, context, agent, deliveryGate, at,
      taskGuidance
    })
  }
  if (taskGuidance !== undefined) {
    fail(`${sliceId} 这次 review-verify 的裁决收件不是正式 V2 分支，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  const arbitration = isPlainObject(read.arbitration) ? read.arbitration : record
  // The fix round renders the guidance in the format this arbitration was issued under; an unmarked
  // old record keeps the old book, and a damaged marker has already stopped the receipt.
  const fixAdvice = fixAdviceIssuanceOf({ arbitration })
  const decisions = Array.isArray(read.decisions) ? read.decisions : []
  const mode = modeOf(current, slice)
  const budget = budgetOf(slice, context.config, partId)
  const expert = planExpertFix({ slice, part: partId, mode, issues, decisions, budget, round, arbitration })
  const applied = issuesAfterArbitration(issues, decisions, { round, at })
  const verify = isPlainObject(slice.verify) ? slice.verify : { part: partId, round }
  const arbitrationWithReceipt = {
    ...arbitration,
    decisions: decisions.map((decision) => ({
      id: decision.id,
      result: decision.result,
      evidence: String(decision.evidence ?? ''),
      ...(repairOf(decision.repair) === null ? {} : { repair: repairOf(decision.repair) })
    })),
    ingestedAt: at
  }
  // The report reads the arbitration decisions from `reviews[].arbitration`; the separate history keeps
  // the whole receipt even after the round record is compacted.
  const archiveArbitration = (target) => {
    const history = Array.isArray(target.arbitrationHistory) ? target.arbitrationHistory : []
    target.arbitrationHistory = [...history, arbitrationWithReceipt]
  }
  const clearDesignerWatch = (target) => {
    if (arbitration?.channel === 'external') return
    clearDispatchWatch(target, {
      role: 'designer', name: arbitration?.name, part: arbitration?.part, round: arbitration?.round
    })
  }
  // One settled receipt: archive it, drop the Designer watch and its reminder, and end the verify block.
  const settled = (target) => {
    archiveArbitration(target)
    clearDesignerWatch(target)
    delete target.verify
  }
  // The shared stop owns the reminder cancellation and the state write; a receipt-backed stop only adds
  // the settlement of this receipt to that same write.
  const stopWithReceipt = (reason, kind, { issues: stoppedIssues = applied, mutate = settled } = {}) => {
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, reason, kind, issues: stoppedIssues, context, agent,
      mutate, deliveryGate
    })
  }
  if (expert.stopReason !== null && expert.stopReason !== undefined) {
    return stopWithReceipt(
      `${sliceId} 的 Designer 裁决收到了，但还不能开专家修复轮：${expert.stopReason}`,
      'fix-limit'
    )
  }
  // One formal fix round pays for the receipt: the conditional expert fallback when the Designer package
  // qualifies, otherwise the ordinary round. Both take the same dispatch check, tree check and return
  // shape, and neither passes its own fixer name - the fix round names the Fixer itself.
  const fixPlan = expert.available === true && Array.isArray(expert.fixes) && expert.fixes.length > 0
    ? { fixes: expert.fixes, expert: true, label: '专家兜底' }
    : Array.isArray(expert.normalFixes) && expert.normalFixes.length > 0
      ? { fixes: expert.normalFixes, expert: false, label: '常规' }
      : null
  if (fixPlan !== null) {
    const fixList = fixListAfterArbitration(fixPlan.fixes, applied)
    if (fixList.length === 0) {
      return stopWithReceipt(
        `${sliceId} 的裁决确认了问题，但对应的记录找不到，不能假装已经收口。`, 'review-contract'
      )
    }
    const dispatch = await checkDispatch({
      teams: context.teams, tools: context.tools, agent, config: context.config, role: 'task',
      nativeExecutor: nativeExecutorActive(context),
      signal: context.exec?.signal
    })
    if (!dispatch.ok) {
      return {
        ok: false, needsUser: true, action: 'review-verify', reason: dispatch.problems.join('；'), handoff: null,
        text: dispatchText('review-verify', dispatch)
      }
    }
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮', deliveryGate
    })
    // The displayed round follows the same rule as the Fixer name: regular rounds first, then the one
    // conditional expert fallback.
    const usageNow = usageOf(slice, partId)
    const fixerRound = usageNow.fixRounds + usageNow.expertFixes + 1
    const opened = await openFixRound({
      moduleDir, module: current, slice, sliceId, partId, round, fixList, context, agent,
      reviewFlow: 2, transport: 'new', countRegularFixRound: !fixPlan.expert,
      deliveryGate, patchless: fixAdvice.patchless,
      mutate: (target) => {
        target.issues = applied
        settled(target)
        if (fixPlan.expert) countUsageField(target, partId, 'expertFixes')
      }
    })
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 的 Designer 裁决已经收件：开了这一段的${fixPlan.label}修复轮（第 ${fixerRound} 轮），问题 ${fixList.map((issue) => issue.id).join('、')}。`,
      ...fixRoundLinesOf(opened.prepared)
    ]
    if (opened.reminderNote !== null) lines.push(opened.reminderNote)
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: 'fixing',
      next: 'fix',
      fixTaskId: opened.prepared.fixTaskId,
      fixListIds: fixList.map((issue) => issue.id),
      issuesPath: opened.prepared.issuesPath,
      findingsPath: opened.prepared.issuesPath,
      findingsSha12: await fileSha12Of(opened.prepared.issuesPath),
      implPath: opened.prepared.resultPath,
      taskBookPath: opened.prepared.taskBookPath,
      sha12: opened.prepared.sha12,
      handoff: { role: 'tasker', artifactPath: opened.prepared.taskBookPath, sha12: opened.prepared.sha12, schemaVersion: 1 },
      dispatchMessage: opened.prepared.message,
      dispatchHint: opened.prepared.hint,
      ...(isPlainObject(opened.prepared.delivery) ? { delivery: opened.prepared.delivery } : {}),
      text: withDocWarning(lines.join('\n'), opened.updated.docWarning)
    }
  }
  // Confirmed problems that fit neither the one expert round nor a regular fix round go to the backlog;
  // they are written as backlog entries before the round may close, never left open under a pass.
  const arbitrationBacklogIds = Array.isArray(expert.backlog) ? expert.backlog : []
  const arbitrationBacklogRecords = applied.filter((issue) => arbitrationBacklogIds.includes(issue?.id))
  const arbitrationBacklog = arbitrationBacklogRecords.length === 0
    ? { issues: applied, entries: [] }
    : backlogDecisionOf(applied, arbitrationBacklogRecords, at)
  // A confirmed blocker may never be closed as passed. The check runs on the post-backlog list: a problem
  // this receipt moved to the backlog is already closed there, so reading it as still open would stop a
  // round that really did settle everything it was asked about.
  const blockedIds = new Set([...(Array.isArray(expert.blocked) ? expert.blocked : []), ...(verify.issueIds ?? [])])
  const stillOpen = arbitrationBacklog.issues.filter((issue) => issue?.part === partId && issue?.status !== 'closed'
    && blockedIds.has(issue?.id))
  if (stillOpen.length > 0) {
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, issues: arbitrationBacklog.issues, context, agent,
      reason: `${sliceId} 的裁决收件后仍有未收口的问题 ${stillOpen.map((issue) => issue.id).join('、')}：不能当通过，停下等用户决定。`,
      kind: 'review-contract',
      deliveryGate,
      mutate: (target, draft) => {
        settled(target)
        appendBacklog(draft, arbitrationBacklog.entries)
      }
    })
  }
  // Nothing needs another fix round: the decisions close the current round.
  const closed = await closeReviewRound({
    action: 'review-verify', moduleDir, current, slice, sliceId, context, agent, at,
    deliveryGate,
    mutate: (target, draft) => {
      target.issues = arbitrationBacklog.issues
      appendBacklog(draft, arbitrationBacklog.entries)
      archiveArbitration(target)
      clearDesignerWatch(target)
      delete target.verify
      delete target.frozenCases
    }
  })
  return settledRoundResultOf({
    sliceId,
    round,
    closed,
    at,
    handoff: read.handoff ?? { role: 'designer', artifactPath: read.resultPath ?? null, sha12: read.resultSha12 ?? '', schemaVersion: 1 },
    reviewedText: `${sliceId} 的 Designer 裁决收件后没有留下阻塞项：这一轮收口，下一步调用 report。`
  })
}

/**
 * Open the ordinary next formal fix round from the Reviewer evidence already received, and freeze the
 * low-risk machine cases of the problems it hands over. Problems without usable evidence are kept
 * unverified and stop the step instead of being silently fixed or passed.
 */
async function openNewFlowFixRound({
  moduleDir, current, slice, sliceId, partId, round, plan, issues, verify, context, agent,
  deliveryGate = null, fixIds = null, taskGuidance = undefined
}) {
  // The V2 consumer names the fix list from the confirmed hard items and ordinary `fix` promises; the
  // legacy convergence path still hands the old plan's blockers instead.
  const fixCandidates = Array.isArray(fixIds)
    ? issues.filter((issue) => fixIds.includes(issue.id) && issue.status !== 'closed')
    : issues.filter((issue) => (plan?.blockers ?? []).includes(issue.id) && issue.status !== 'closed')
  const fixable = []
  const unfixable = []
  for (const issue of fixCandidates) {
    const repair = latestRepairOf(issue)
    const evidence = [issue?.evidence, issue?.verifyEvidence]
      .some((text) => typeof text === 'string' && text.trim() !== '')
    // A fix round only takes blockers it can really hand to a Fixer: a question or an unverified problem
    // has no conclusion yet, and a package with cases but no method gives the Fixer nothing to execute.
    const hasMethod = repair !== null
      && (repair.solution !== null || repair.principle !== null || repair.patch !== null)
    if (issue?.question !== true && issue?.status !== 'question' && issue?.verifyResult !== 'unverified'
      && hasMethod && evidence) {
      fixable.push(issue)
    } else {
      unfixable.push(issue)
    }
  }
  const applied = issues.map((issue) => (unfixable.includes(issue)
    ? { ...issue, verifyResult: 'unverified', verifyRound: round, verifyEvidence: issue.verifyEvidence ?? '' }
    : issue))
  // A directly unverified / evidence-less / question blocker is never covered by fixing the rest: even in
  // a mixed round the step stops, so no partial fix round may turn the untouched blockers invisible.
  if (unfixable.length > 0) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 没有进入开修复轮分支（有证据不足/未核实的问题）：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    return stopUnverifiedNewFlow({
      moduleDir, current, slice, sliceId, partId, round, issues: applied, unfixable, context, agent, deliveryGate
    })
  }
  if (taskGuidance !== undefined && fixable.length === 0) {
    fail(`${sliceId} 这次 review-verify 没有可交给 Fixer 的已确认修复项，不进入开修复轮分支：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  const dispatch = await checkDispatch({
    teams: context.teams, tools: context.tools, agent, config: context.config, role: 'task',
    nativeExecutor: nativeExecutorActive(context),
    signal: context.exec?.signal
  })
  if (!dispatch.ok) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 没有进入开修复轮分支（派发能力检查未通过）：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    return {
      ok: false, needsUser: true, reason: dispatch.problems.join('；'), handoff: null,
      text: dispatchText('review-verify', dispatch)
    }
  }
  const at = currentTime(context)
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮', deliveryGate
  })
  const usageNow = usageOf(slice, partId)
  const fixerRound = usageNow.fixRounds + usageNow.expertFixes + 1
  // This fix round renders the guidance in the format the received review round was issued under: a
  // patchless round prints no suggested patch and no level; an unmarked old round keeps the old book.
  const fixAdvice = fixAdviceIssuanceOf({ review: reviewRecordOfRound(slice, partId, round) })
  const opened = await openFixRound({
    moduleDir, module: current, slice, sliceId, partId, round, fixList: fixable, context, agent,
    reviewFlow: 2, transport: 'new', deliveryGate, patchless: fixAdvice.patchless,
    taskGuidance,
    mutate: (target) => {
      target.issues = applied
    }
  })
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    `${sliceId} 收件里的阻塞问题按已收件的 Reviewer 证据开修复轮（第 ${fixerRound} 轮）：${fixable.map((issue) => issue.id).join('、')}。`,
    ...(unfixable.length === 0 ? [] : [`这些问题的证据不足，保持未核实、没有自动修复：${unfixable.map((issue) => issue.id).join('、')}。`]),
    ...fixRoundLinesOf(opened.prepared)
  ]
  if (opened.reminderNote !== null) lines.push(opened.reminderNote)
  return {
    ok: true,
    action: 'review-verify',
    sliceId,
    round,
    status: 'fixing',
    next: 'fix',
    fixTaskId: opened.prepared.fixTaskId,
    fixListIds: fixable.map((issue) => issue.id),
    unverifiedIds: unfixable.map((issue) => issue.id),
    issuesPath: opened.prepared.issuesPath,
    findingsPath: opened.prepared.issuesPath,
    findingsSha12: await fileSha12Of(opened.prepared.issuesPath),
    implPath: opened.prepared.resultPath,
    taskBookPath: opened.prepared.taskBookPath,
    sha12: opened.prepared.sha12,
    handoff: { role: 'tasker', artifactPath: opened.prepared.taskBookPath, sha12: opened.prepared.sha12, schemaVersion: 1 },
    dispatchMessage: opened.prepared.message,
    dispatchHint: opened.prepared.hint,
    ...(isPlainObject(opened.prepared.delivery) ? { delivery: opened.prepared.delivery } : {}),
    text: withDocWarning(lines.join('\n'), opened.updated.docWarning)
  }
}

/**
 * The result of a review round that closed with no blocker left. One place owns the four endings so the
 * recovery branch cannot be reported as a clean pass: a `recovery-ready` round is parked for the user's
 * explicit continue (`review-render`), while `next-part`, `budget` and the ordinary reviewed outcome keep
 * their existing shapes.
 * @param options - `{ sliceId, round, closed, at, handoff, reviewedText }`; `handoff`/`reviewedText` are
 *   supplied by the arbitration receipt path, which has its own artifact to name
 * @returns the tool result for the Lead
 */
function settledRoundResultOf({ sliceId, round, closed, at, handoff = null, reviewedText = null } = {}) {
  if (closed.outcome === 'budget') return withBoardNote(closed.stopped, closed.finished.warning)
  if (closed.outcome === 'command-gap') {
    return {
      ok: false,
      needsUser: true,
      action: 'review-verify',
      sliceId,
      round,
      kind: 'review-contract',
      reason: closed.detail,
      handoff: null,
      text: withDocWarning(withBoardNote([
        `${sliceId} 第 ${round} 轮还不能跨段：必需命令没有完成。`,
        String(closed.detail ?? ''),
        '下一步：补跑必需命令并重新 check，或由用户明确决定是否跳过。'
      ].join('\n'), closed.finished?.warning ?? null), closed.updated.docWarning)
    }
  }
  if (closed.outcome === 'recovery-ready') {
    const recovered = findSlice(closed.updated.module, sliceId)
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: String(recovered.status ?? ''),
      next: 'review-render',
      recoveryPending: true,
      handoff: null,
      text: withDocWarning(
        `${sliceId} 第 ${round} 轮恢复核实已经处理完，没有待修的已确认阻塞项。没有自动推进或派发下一段；用户明确要求继续后再调用 review-render。`,
        closed.updated.docWarning
      )
    }
  }
  if (closed.outcome === 'next-part') {
    return nextPartResult({
      sliceId, part: closed.prepared.nextPart, prepared: closed.prepared, at,
      dispatch: { notes: [], external: false }, docWarning: closed.updated.docWarning,
      boardWarning: closed.finished.warning, reminderNote: closed.reminderNote
    })
  }
  return {
    ok: true,
    action: 'review-verify',
    sliceId,
    round,
    status: 'reviewed',
    next: 'report',
    passed: true,
    ...(handoff === null ? {} : { handoff }),
    text: withDocWarning(withBoardNote(
      reviewedText ?? `${sliceId} 收件后没有剩下阻塞问题：这一轮收口，下一步调用 report。`,
      closed.finished.warning
    ), closed.updated.docWarning)
  }
}

/**
 * New-protocol `review-verify`: the Lead supplies no verdicts. When an arbitration record exists the
 * Designer's receipt is consumed; otherwise the already-received Reviewer evidence decides between a
 * formal fix round, the one Designer arbitration, a stop, or closing the round.
 */
async function reviewVerifyNewFlow({ params, context, moduleDir, sliceId, current, slice, agent }) {
  const taskGuidance = params.taskGuidance
  if (params.verdicts !== undefined) {
    fail(`${sliceId} 是新流程的 Slice：review-verify 不接受 Lead 手写的 verdicts，技术结论来自 Reviewer 已收件的证据（必要时由插件派 Designer 裁决）。`)
  }
  if (slice.status !== 'verifying') {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，插件核实只用于核实中的 Slice`)
  }
  const partId = usageKey(slice)
  // A late paired-measurement supplement of this very candidate, check and frozen policy is the one kind
  // of late evidence an open round may consume: it re-binds the round to the published verdict before
  // the round's own gates run. Every other late original, a moved site, a taken back grant and a changed
  // candidate leave the round untouched and keep their existing refusals. A call that carries a receipt,
  // a result path or a redispatch is answered first: a stale credential never moves the round.
  if (params.receipt === undefined && params.resultPath === undefined && params.redispatch !== true) {
    const rebound = await rebindMeasurementSupplement({
      moduleDir,
      current,
      slice,
      sliceId,
      partId,
      round: Number.isInteger(slice.verify?.round) ? slice.verify.round : latestReviewRound(slice),
      context
    })
    if (rebound !== null) {
      current = rebound.module
      slice = rebound.slice
    }
  }
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  if (verify === null || !Array.isArray(verify.issueIds)) fail(`${sliceId} 没有等待核实的清单，先 review-ingest 收审查结果`)
  const round = Number.isInteger(verify.round) ? verify.round : latestReviewRound(slice)
  const issues = Array.isArray(slice.issues) ? slice.issues : []
  // A V2 verification may only continue from the candidate, check and grading the received round was
  // bound to; a broken record, another candidate or a swapped grading stops before any write. The real
  // caller and the current project authorization are checked here as well, not only where a receipt is
  // taken: opening a fix round or closing the round writes business state too.
  const verifyProblem = verifyRoundProblemOf({ module: current, slice, verify, partId, round })
  if (verifyProblem !== '') fail(verifyProblem)
  // On an installed controlled built-in host adapter a verification write needs the same real caller and
  // current grant as the receipt; the older isolated pilot seam keeps its own non-controlled semantics.
  // The external channel keeps its existing receipt-time gate below (the external review path is frozen,
  // so no external-only widening is added here). The gate is kept for every write below (tree-move void,
  // close, fix, stop, arbitration dispatch and receipt), not only asked once at the entrance: a grant
  // taken back during the check cannot change board or module.
  let deliveryGate = null
  if (isTeamDelivery(slice) && formalDeliveryOn(context)) {
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
  }
  const gradedVerify = isTeamDelivery(slice) && Array.isArray(verify.groups)
  // A receipt, a resultPath or a redispatch only mean something for an arbitration that is really out.
  // Without one they are stale credentials trying to trigger a new dispatch or fix round, so they are
  // refused before any state write (including the tree check below): the current state stays unchanged.
  const record = arbitrationOf(slice)
  const inFlight = isPlainObject(record) && record.ingestedAt === null
  if (!inFlight) {
    const supplied = params.receipt !== undefined || params.resultPath !== undefined
    if (supplied || params.redispatch === true) {
      fail(`${sliceId} 现在没有在途的技术裁决：${supplied ? 'receipt/resultPath 是旧凭据，' : ''}`
        + `${params.redispatch === true ? 'redispatch 也没有可重派的派发；' : ''}`
        + '旧凭据不会重放，也不会因此开新的裁决或修复轮。下一步按现有返回继续核实。')
    }
  }
  const at = currentTime(context)
  // Taking a receipt from an external Designer writes business state; the same grant is passed into any
  // tree-move void write below, so a grant taken back during the check cannot void the round behind it.
  const receiptProvided = params.receipt !== undefined || params.resultPath !== undefined
  if (deliveryGate === null && isPlainObject(record) && record.ingestedAt === null && record.channel === 'external'
    && isTeamDelivery(slice) && receiptProvided) {
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
  }
  // Every branch below - dispatching the arbitration, taking its receipt, and closing the round - only
  // continues from conclusions about the snapshot the last check measured. A tree that moved since then
  // voids this review round once, here, for all of them; no branch may consume a conclusion about gone code.
  if (taskGuidance !== undefined) {
    const guidanceTreeProblem = await judgedTreeProblem({ moduleDir, module: current, slice, context })
    if (guidanceTreeProblem.kind !== null) {
      fail(`${sliceId} 这次 review-verify 工作区已变或无法核对，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
  }
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '核实', deliveryGate
  })
  if (isPlainObject(record) && record.ingestedAt === null) {
    if (params.receipt !== undefined || params.resultPath !== undefined) {
      let read
      try {
        read = await readArbitration({
          moduleDir, module: current, slice,
          params: {
            ...(params.receipt !== undefined ? { receipt: params.receipt } : {}),
            ...(params.resultPath !== undefined ? { resultPath: params.resultPath } : {})
          },
          context
        })
      } catch (error) {
        // A stale dispatch (check/contract/part/round moved) or a route change is a user decision, not
        // an error to swallow: pass it through exactly as the arbitration reader reported it.
        if (error?.needsUser === true) {
          return {
            ok: false,
            needsUser: true,
            kind: error.kind ?? 'arbitration-stale',
            reason: error.reason ?? reasonOf(error),
            dispatchId: error.dispatchId ?? record.dispatchId ?? null,
            handoff: null,
            text: reasonOf(error)
          }
        }
        throw error
      }
      // An external arbitration on a Slice of the new protocol is a V2 delivery too: the receipt only
      // proves which file came back, so the attempt has to have taken that very file first. The gate
      // uses the bytes, path and full digest `readArbitration` already verified for this dispatch - it
      // never reads a caller-supplied path of its own - and it runs before any business state changes.
      if (record.channel === 'external' && isTeamDelivery(slice)) {
        const problem = externalDeliveryProblemOf({
          slice,
          module: current,
          dispatchId: record.dispatchId,
          resultPath: read.resultPath,
          sha256: read.resultSha256
        })
        if (problem !== '') fail(problem)
      }
      return consumeArbitrationNewFlow({
        moduleDir, current, slice, sliceId, partId, round, issues, read, record, context, agent, deliveryGate,
        taskGuidance
      })
    }
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-verify 是在途裁决派发分支，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    if (deliveryGate !== null) deliveryGate.assertOf(current)
    const dispatched = await dispatchArbitration({
      moduleDir, module: current, slice, part: partId, round,
      issues: issues.filter((issue) => verify.issueIds.includes(issue.id) && issue.status !== 'closed'),
      context, deliveryGate,
      ...(params.redispatch === true ? { redispatch: true } : {})
    })
    return arbitrationDispatchResultOf({
      sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent,
      redispatchRequested: params.redispatch === true
    })
  }
  // V2 evidence-graded round: the frozen policy, the recorded grading and the real delivery ledger
  // decide between a fix round, the one bounded arbitration, a user stop and closing. The old A/B/C plan
  // below stays for the older reviewFlow 2 generation and for a V2 record without stored grading.
  if (isTeamDelivery(slice) && gradedVerify) {
    return reviewVerifyGradedV2({
      moduleDir, current, slice, sliceId, partId, round, verify, issues, context, agent, deliveryGate, at,
      taskGuidance
    })
  }
  if (taskGuidance !== undefined) {
    fail(`${sliceId} 这次 review-verify 不是 V2 证据分级的开修复轮分支：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  const mode = modeOf(current, slice)
  const budget = budgetOf(slice, context.config, partId)
  const plan = planConvergence({ slice, part: partId, mode, issues, round, budget })
  // The graded groups decide whether the round may close. Lead-only groups close the round without an
  // extra choice and without the old red-flag path; a round with a hard/missing/dispute group or an
  // unselected ordinary group may not be closed by the legacy plan, and no write happens while its
  // choice/fix flows are still pending. The old fix/stop/arbitration branches stay for now and are
  // rewired by the following task; none of them can record a pass.
  const gradedPendingLines = gradedVerify
    ? gradingBlockersOf(slice, {
      part: partId, round, generation: verify.generation,
      evidenceVersion: gradingTextOf(verify.evidenceVersion),
      candidateId: gradingTextOf(deliveryCandidateOf(slice)?.candidateId),
      groups: verify.groups
    })
    : []
  const gradedClear = gradedVerify && gradedPendingLines.length === 0
  if (gradedVerify && !gradedClear && plan.action === 'done') {
    const pendingChoices = pendingChoicesOfSlice(slice)
    const pendingHint = pendingChoicesHintOf(pendingChoices)
    return {
      ok: false,
      needsUser: true,
      action: 'review-verify',
      sliceId,
      kind: 'review-grading',
      reason: gradedPendingLines.join('；'),
      handoff: null,
      ...(pendingChoices === null ? {} : { pendingChoices }),
      text: [
        `${sliceId} 第 ${round} 轮审查已经按证据分级记下，但现在还不能收口：`,
        ...gradedPendingLines.map((line) => `- ${line}`),
        '硬项、缺证和重大争议要先收口，普通项要逐项取舍；未处理的项不会被当成通过，这次没有写任何状态。',
        ...(pendingHint === '' ? [] : [pendingHint])
      ].join('\n')
    }
  }
  if (plan.action === 'arbitrate' && !gradedClear) {
    if (deliveryGate !== null) deliveryGate.assertOf(current)
    const dispatched = await dispatchArbitration({
      moduleDir, module: current, slice, part: partId, round,
      issues: issues.filter((issue) => plan.blockers.includes(issue.id)), context, deliveryGate
    })
    return arbitrationDispatchResultOf({
      sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent
    })
  }
  if (plan.action === 'stop' && !gradedClear) {
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, reason: plan.reason, context, agent,
      kind: planStopKindOf(plan.reason), deliveryGate
    })
  }
  if (plan.action === 'done' || gradedClear) {
    // Closing is a write that rests on this round's conclusions: the tree is checked once more right
    // before the write, the same way every dispatch and receipt above is.
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '收口本轮审查', deliveryGate
    })
    // `plan.backlog` names ordinary problems that will not get another fix round; closing the round must
    // write them as backlog entries in the same write instead of only dropping the verify block.
    const planBacklogRecords = issues.filter((issue) => (Array.isArray(plan.backlog) ? plan.backlog : []).includes(issue?.id))
    // A graded round does not auto-backlog its ordinary findings: only the Lead's choice may accept or
    // backlog them, so closing a graded round writes no backlog entries.
    const planBacklog = gradedVerify || planBacklogRecords.length === 0
      ? { issues, entries: [] }
      : backlogDecisionOf(issues, planBacklogRecords, at)
    const closed = await closeReviewRound({
      action: 'review-verify', moduleDir, current, slice, sliceId, context, agent, at, deliveryGate,
      mutate: (target, draft) => {
        target.issues = planBacklog.issues
        if (!gradedVerify) appendBacklog(draft, planBacklog.entries)
        delete target.verify
        delete target.frozenCases
      }
    })
    return settledRoundResultOf({ sliceId, round, closed, at })
  }
  return openNewFlowFixRound({
    moduleDir, current, slice, sliceId, partId, round, plan, issues, verify, context, agent, deliveryGate
  })
}

/**
 * The person this plugin can prove handed the review result in.
 *
 * A result at the expected path, and even a receipt whose fingerprint matches its bytes, only prove which
 * file came back: neither says who wrote it. So the identity is asked of the host that saw the hand-over
 * itself, and a hand-over the host cannot attest is stored as a received file without a verified
 * reviewer. The delivery protocol then keeps its independent-review gap instead of filling it in from the
 * name the round was planned under.
 * @param options - `{ context, channel, moduleDir, sliceId, review, resultPath, resultSha12,
 *   receiptVerified }`; `receiptVerified` says the delivered bytes were checked against the receipt of
 *   this round (built-in) or against the host receipt of this dispatch (external)
 * @returns `{ verified, source, reviewer, sha12 }`; `verified:false` and an empty reviewer mean the
 *   identity could not be proved
 */
async function verifiedSubmissionOf({
  context, channel, moduleDir, sliceId, review, resultPath, resultSha12, receiptVerified
}) {
  const sha12 = String(resultSha12 ?? '')
  const source = channel === 'external' ? 'host-receipt' : 'builtin-receipt'
  const unidentified = { verified: false, source, reviewer: '', sha12 }
  if (receiptVerified !== true) return unidentified
  const hostSource = context?.submissionIdentity
  if (typeof hostSource !== 'function') return unidentified
  let name = null
  try {
    name = await hostSource({
      channel,
      moduleDir,
      sliceId,
      part: typeof review?.part === 'string' ? review.part : '',
      round: Number.isInteger(review?.round) ? review.round : null,
      check: Number.isInteger(review?.check) ? review.check : null,
      resultPath
    })
  } catch (error) {
    fail(`${sliceId}：核对这次交件人的身份时出错（${reasonOf(error)}）；这一轮还没有收件`)
  }
  const reviewer = typeof name === 'string' ? name.trim() : ''
  if (reviewer === '') return unidentified
  return { verified: true, source: 'host-identity', reviewer, sha12 }
}

/** The snapshot switches that keep a read byte-for-byte equal to the frozen tree. */
const SNAPSHOT_READ_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.whitespace=cr-at-eol',
  '-c', 'core.fsmonitor=false'
]

/**
 * The exact bytes of one file of a frozen snapshot commit, or null when that commit has no such file.
 *
 * The frozen source is the only place a strong review's reads can be checked against: the plugin reads
 * the blob itself instead of trusting the digest a seam reports.
 * @param gitDir - bare snapshot repository
 * @param commit - commit id
 * @param path - work-tree relative path
 * @returns the blob bytes, or null
 */
async function readSnapshotBytes(gitDir, commit, path) {
  const toSlash = (value) => String(value).replace(/\\/g, '/')
  const outcome = await runGit(
    [...SNAPSHOT_READ_CONFIG, `--git-dir=${toSlash(gitDir)}`, 'cat-file', 'blob', `${commit}:${toSlash(path)}`],
    { encoding: 'buffer', allowExitCodes: [0, 1, 128] }
  )
  if (outcome.code !== 0) return null
  return Buffer.isBuffer(outcome.stdout) ? outcome.stdout : Buffer.from(String(outcome.stdout ?? ''), 'utf8')
}

/**
 * What the plugin itself verified for one received round, so that the strong qualification never has
 * to believe a seam's own list of reads.
 *
 * Every entry here is read from the frozen source or from the existing ledger of this round: the
 * attempt that really received the original, the signed task book of this round, the bytes of the
 * received original, the reads the frozen whole-slice candidate patch requires (both sides, deletions
 * without a text block, type changes) and the originals the frozen policy requires. A file the plugin
 * cannot read, or whose bytes differ from the frozen digest, becomes a problem instead of a satisfied
 * requirement.
 * @param options - `{ moduleDir, slice, sliceId, reviewRecord, partId, round, check, resultPath,
 *   resultBytes, attempt, book, policy, submission, candidate }`
 * @returns the binding the qualification judges with
 */
async function strongReviewBindingOf({
  moduleDir, slice, sliceId, reviewRecord, partId, round, check, resultPath, resultBytes = null,
  attempt = null, book = null, policy = null, submission = null, candidate = null
}) {
  const binding = {
    attemptId: '',
    book: null,
    attempt: null,
    submission: null,
    received: null,
    requiredReads: [],
    requiredOriginals: [],
    originalProblems: [],
    problems: []
  }
  const problem = (detail) => binding.originalProblems.push({ detail })
  const bindingProblem = (code, detail) => binding.problems.push({ code, detail })
  // The attempt that really received this round's original, and the book it was signed with.
  const attemptId = typeof attempt?.attemptId === 'string' ? attempt.attemptId.trim() : ''
  binding.attemptId = attemptId
  if (attemptId === '') {
    bindingProblem('attempt-missing', '这一轮没有本轮收下原件的尝试记录：不能确认强审事实属于这一次收件')
  } else {
    const runs = [attempt?.verifiedRun, attempt?.hostStart]
      .filter(isPlainObject)
      .map((run) => ({
        runId: gradingTextOf(run.runId),
        childId: gradingTextOf(run.childId),
        parentSessionId: gradingTextOf(run.parentSessionId),
        messageId: gradingTextOf(run.messageId)
      }))
      .filter((run) => run.runId !== '' || run.childId !== '')
    binding.attempt = {
      attemptId,
      taskId: gradingTextOf(attempt?.taskId),
      role: gradingTextOf(attempt?.role),
      stage: gradingTextOf(attempt?.stage),
      channel: gradingTextOf(attempt?.channel) || 'builtin',
      session: gradingTextOf(attempt?.session),
      sliceId: gradingTextOf(attempt?.sliceId),
      planGeneration: Number.isInteger(attempt?.planGeneration) ? attempt.planGeneration : null,
      part: gradingTextOf(attempt?.part),
      round: Number.isInteger(attempt?.round) ? attempt.round : null,
      taskBookSha12: gradingTextOf(attempt?.taskBookSha12).toLowerCase(),
      taskBookFileSha256: gradingTextOf(attempt?.taskBookFileSha256).toLowerCase(),
      executionTool: gradingTextOf(attempt?.executionTool),
      runs
    }
  }
  // The submission identity the host verified for this very hand-over: a strong review is only a
  // hand-over the host can attest, never a file that merely sits at the destination.
  binding.submission = isPlainObject(submission)
    ? {
      verified: submission.verified === true,
      source: gradingTextOf(submission.source),
      reviewer: gradingTextOf(submission.reviewer)
    }
    : null
  if (isPlainObject(book) && typeof book.path === 'string' && book.path !== '') {
    let bytes = null
    try {
      bytes = await readFile(book.path)
    } catch {
      bytes = null
    }
    if (bytes === null) {
      bindingProblem('book-unreadable', `本轮签发的任务书 ${book.path} 读不到字节：没法确认强审事实属于这一轮的任务书`)
    } else {
      // An issued book carries its own fingerprint block: the semantic fingerprint of the prompt and
      // the whole-file digest are two different values, and the attempt registered both of them.
      const issue = taskBookIssueOf(bytes, { channel: 'builtin' })
      if (issue.problem !== undefined) {
        bindingProblem('book-unreadable', `本轮签发的任务书 ${book.path} 不能收：${issue.problem}`)
      } else {
        binding.book = { path: book.path, sha256: issue.fileSha256, sha12: issue.sha12, kind: issue.kind }
        const attemptBook = gradingTextOf(attempt?.taskBookSha12).toLowerCase()
        if (attemptId !== '' && attemptBook !== '' && attemptBook !== issue.sha12) {
          bindingProblem('book-attempt-mismatch', `本轮签发的任务书正文指纹（${issue.sha12}）和收下原件的尝试 ${attemptId} 登记的（${attemptBook}）对不上：`
            + '不能确认强审事实属于这一轮的任务书')
        }
        const attemptFile = gradingTextOf(attempt?.taskBookFileSha256).toLowerCase()
        if (attemptId !== '' && attemptFile !== '' && attemptFile !== issue.fileSha256) {
          bindingProblem('book-file-mismatch', `本轮签发的任务书整文件摘要（${issue.fileSha256.slice(0, 12)}）和收下原件的尝试 ${attemptId} 登记的（${attemptFile.slice(0, 12)}）对不上：`
            + '任务书在登记之后被换过，不能确认强审事实属于这一轮的任务书')
        }
      }
    }
  }
  // The received original is the submission identity, verified here from the bytes the plugin took
  // back; it is never an input the reviewer has to declare having read before it handed it in.
  let resultDigest = ''
  try {
    resultDigest = sha256Of(resultBytes ?? await readFile(resultPath))
  } catch {
    resultDigest = ''
  }
  if (resultDigest === '') {
    bindingProblem('received-unreadable', `本轮收到的审查原件 ${resultPath} 读不到字节：没法核对这次交件的字节`)
  } else {
    binding.received = { path: resultPath, sha256: resultDigest }
  }
  // The reads the frozen whole-slice material of this candidate requires, computed from the frozen
  // source itself and answered with the digests of the frozen blobs. The material starts where the
  // Slice really started (its baseline), never where the previous part ended, so no earlier part's
  // change can hide outside the required reads.
  const gitDir = snapshotDir(moduleDir, slice?.workspace)
  const baseCommit = typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base : ''
  const candidateCommit = typeof check?.commit === 'string' ? check.commit : ''
  if (baseCommit === '' || candidateCommit === '') {
    problem('这一轮没有可核的冻结基线或候选快照：没法从冻结源码算出必需读取')
  } else {
    let patchText = ''
    try {
      patchText = await contextPatchOf(gitDir, baseCommit, candidateCommit)
    } catch {
      patchText = ''
    }
    if (patchText === '') {
      problem('冻结候选的整片补丁读不出来：没法从冻结源码算出必需读取')
    } else {
      const { sections } = decodedPatchSectionsOf(patchText)
      for (const required of strongReviewRequiredReadsOf(sections)) {
        // One side, one commit: a required read is never answered with the bytes of the other side,
        // and a side the frozen tree does not have is a gap instead of a silent path-only match.
        const commit = required.side === 'base' || required.kind === 'deletion-without-text'
          ? baseCommit
          : (required.side === 'candidate' || required.kind === 'type-change' ? candidateCommit : '')
        let digest = ''
        if (commit !== '') {
          try {
            const bytes = await readSnapshotBytes(gitDir, commit, required.path)
            if (bytes !== null) digest = sha256Of(bytes)
          } catch {
            digest = ''
          }
        }
        if (digest === '') {
          problem(`冻结候选的必需读取 ${required.kind}${required.side === '' ? '' : `（${required.side} 侧）`}`
            + `「${required.path}」在冻结快照里读不到字节：不能拿另一侧的字节顶替，这一项按缺口处理`)
          continue
        }
        binding.requiredReads.push({ ...required, sha256: digest })
      }
    }
  }
  // The controlled originals this round's policy requires and the ledger already verified: the entries
  // bound to this candidate, this policy and this check are re-verified on site (the registered
  // original and the archived copy have to be the same bytes), and every file of them becomes an
  // original the strong review has to have really read. No path ever comes from the seam.
  const requiredCategories = (Array.isArray(policy?.requirements?.evidence) ? policy.requirements.evidence : [])
    .map((value) => gradingTextOf(value))
    .filter((value) => value.startsWith('external:'))
  const candidateId = gradingTextOf(candidate?.candidateId)
  const policyId = gradingTextOf(policy?.policyId)
  const checkN = Number.isInteger(check?.n) ? check.n : null
  const ledgerEntries = (Array.isArray(slice?.deliveryV2?.evidence) ? slice.deliveryV2.evidence : [])
    .filter((entry) => isPlainObject(entry)
      && Array.isArray(entry.originals) && entry.originals.length > 0
      && candidateId !== '' && gradingTextOf(entry.candidateId) === candidateId
      && policyId !== '' && gradingTextOf(entry.policyId) === policyId
      && (checkN === null || entry.check === checkN)
      && (requiredCategories.includes(gradingTextOf(entry.requirement))
        || requiredCategories.includes(`external:${gradingTextOf(entry.kind)}:${gradingTextOf(entry.name)}`)))
  for (const entry of ledgerEntries) {
    let reverified = null
    try {
      reverified = await reverifyOriginalEvidence({ moduleDir, sliceId, entry })
    } catch {
      reverified = null
    }
    if (reverified === null || reverified.ok !== true) {
      const detail = reverified === null ? '复核没有给出结果' : reverified.problems.join('；')
      problem(`本轮政策要求的受控原件复核没有通过（${gradingTextOf(entry.requirement)}）：${detail}`)
      continue
    }
    for (const file of reverified.files) {
      if (file.buffer === null || file.archiveBuffer === null) {
        problem(`本轮政策要求的受控原件「${gradingTextOf(file.relative)}」没有可用的已核字节（登记原件或归档副本缺失）`)
        continue
      }
      const archiveAbs = originalArchivePathOf({ moduleDir, sliceId, file })
      const archiveRel = gradingTextOf(file.archive) || toSlash(relative(moduleDir, archiveAbs))
      binding.requiredOriginals.push({
        role: `${gradingTextOf(entry.requirement)}:${gradingTextOf(file.role)}`,
        path: archiveRel,
        altPaths: [archiveAbs, gradingTextOf(file.relative)].filter((value) => value !== '' && value !== archiveRel),
        sha256: gradingTextOf(file.sha256).toLowerCase()
      })
    }
  }
  // The originals the frozen policy requires: replayable evidence, verified byte for byte here.
  for (const original of strongReviewRequiredOriginalsOf(policy)) {
    const target = isAbsolutePath(original.path) ? original.path : join(moduleDir, original.path)
    let bytes = null
    try {
      const info = await lstat(target)
      if (info.isFile() && !info.isSymbolicLink()) {
        bytes = await readFile(target)
      } else {
        problem(`必需原件「${original.path}」不是普通文件（链接或目录不算）：不能当作可复放的证据原件`)
      }
    } catch {
      problem(`必需原件「${original.path}」读不到：不能当作可复放的证据原件`)
    }
    if (bytes === null) continue
    const digest = sha256Of(bytes)
    if (original.sha256 !== '' && original.sha256 !== digest) {
      problem(`必需原件「${original.path}」现在的字节（${digest.slice(0, 12)}）和冻结的指纹（${original.sha256.slice(0, 12)}）对不上：`
        + '不能当作可复放的证据原件')
      continue
    }
    binding.requiredOriginals.push({
      role: original.role,
      path: original.path,
      altPaths: target === original.path ? [] : [target],
      sha256: digest
    })
  }
  return binding
}

/**
 * Whether a closed high-risk Slice may arrange one more formal round of the very candidate that is
 * frozen now, because that candidate still misses its qualified whole-slice strong review.
 *
 * This is the same-version supplement: an ordinary name-level record never closes the strong gap, so
 * the closed state, an earlier name-level entry and the round numbering may not stand in its way. What
 * does stand in its way is everything that would make the round dishonest: an open problem it could
 * swallow, an unfinished verify/recovery/part marker, the external channel, a host without the trusted
 * strong-review seam, or a frozen ledger with no dispatch room (a real dispatch is still a dispatch;
 * the budget is never reset for it).
 * @param options - `{ slice, context, reviewerExternal }`
 * @returns `{ ok, applicable, refuse, candidateId }`; `refuse` is the zero-write sentence to show
 */
function strongSupplementEntranceOf({ slice, context, reviewerExternal }) {
  const gap = deliveryStrongReviewGapOf(slice)
  if (gap.required !== true || gap.satisfied === true) return { ok: false, applicable: false, refuse: '' }
  if (slice?.status !== 'reviewed') return { ok: false, applicable: false, refuse: '' }
  const sliceId = String(slice?.id ?? '')
  const partId = usageKey(slice)
  const openIssues = (Array.isArray(slice?.issues) ? slice.issues : [])
    .filter((issue) => isPlainObject(issue) && gradingTextOf(issue.part) === partId
      && gradingTextOf(issue.status) !== 'closed')
  if (openIssues.length > 0) {
    return {
      ok: false,
      applicable: true,
      refuse: `${sliceId} 这一版候选缺一次合格的整片强审，但当前段还有 ${openIssues.length} 个没关的问题：`
        + '同版强审补答不能吞掉任何一项；这次没有派发、没有写任务书，也没有动任何记录'
    }
  }
  if (isPlainObject(slice?.pendingNextPart) || isPlainObject(slice?.reviewRecovery) || isPlainObject(slice?.verify)
    || isPlainObject(slice?.contractReverify) || isPlainObject(slice?.pendingBoardTask)
    || isPlainObject(slice?.frozenCases)) {
    return {
      ok: false,
      applicable: true,
      refuse: `${sliceId} 还有没走完的核实、恢复或跨段标记：这一轮不能当作同版强审补答；`
        + '这次没有派发、没有写任务书，也没有动任何记录'
    }
  }
  if (reviewerExternal === true) {
    return {
      ok: false,
      applicable: true,
      refuse: `${sliceId} 的 Reviewer 设置是外部通道：同版强审补答只走内置正式通道，外部审查仍要宿主凭据；`
        + '这次没有派发、没有写任务书，也没有动任何记录'
    }
  }
  if (typeof context?.strongReviewFacts !== 'function') {
    return {
      ok: false,
      applicable: true,
      refuse: `${sliceId} 这一版候选缺一次合格的整片强审，但当前宿主没有安装受信的强审事实入口（deliveryStrongReview）：`
        + '这次没有派发、没有写任务书，也没有动任何记录；请由集成者在受信组合里装上该入口后再调用 review-render'
    }
  }
  return { ok: true, applicable: true, refuse: '', candidateId: gap.candidateId }
}

/**
 * The trusted strong-review facts of one built-in hand-over, or null.
 *
 * Only the trusted composition that builds the tool installs this seam, and only the plugin writes
 * what it answers into the review record: the host answers with facts, the record is stamped by the
 * plugin, and no request field, result file or review body can supply any of it. A seam that is not
 * installed, answers nothing or fails leaves the round without strong facts, which keeps the strong
 * gap visible instead of stopping an ordinary round that is otherwise fine.
 * @param options - `{ context, moduleDir, sliceId, slice, review, resultPath, resultSha12 }`
 * @returns the facts object to store on the review record, or null
 */
async function strongReviewFactsFromHost({
  context, moduleDir, sliceId, slice, review, resultPath, resultSha12
}) {
  const hostSource = context?.strongReviewFacts
  if (typeof hostSource !== 'function') return null
  let answer = null
  try {
    answer = await hostSource({
      channel: 'builtin',
      moduleDir,
      sliceId,
      part: typeof review?.part === 'string' ? review.part : '',
      round: Number.isInteger(review?.round) ? review.round : null,
      check: Number.isInteger(review?.check) ? review.check : null,
      resultPath,
      resultSha12,
      participantNames: strongReviewParticipantsOf(slice).map((item) => item.name)
    })
  } catch {
    return null
  }
  return normalizeStrongReviewFacts(answer, { at: context?.now ? context.now() : '' })
}

/**
 * Action `review-ingest`: take the Reviewer's result back, record the issues and decide what is next.
 * @param params - `{ moduleDir, sliceId, resultPath }`
 * @param context - action context
 * @returns the next step: the verification checklist, the next part, the reviewed state, or a stop
 */
export async function reviewIngest(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'review-ingest', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // A delivery record that exists but cannot be read stops here instead of quietly falling back to the
  // older protocol: the record is the only pointer to the candidate, the checks and the evidence.
  const brokenDelivery = deliveryProblemOf(slice)
  if (brokenDelivery !== null) fail(brokenDelivery)
  if (params.taskGuidance !== undefined) {
    fail(`${sliceId} review-ingest 不接收 taskGuidance：下游补批只在 review-verify / resolve / review-recover 的开修复/恢复书分支受理；没有发起审批、没有记录、没有写书`)
  }
  // Old evidence under a policy whose effective decisions have moved on is not applicable: a result
  // obtained for the old candidate/check cannot be received, even while the round is still in flight.
  const decisionDrift = policyEffectiveDecisionProblemOf({ module: current, slice })
  if (decisionDrift !== '') fail(decisionDrift)
  // Any `receipt` that is not absent triggers the strict JSON contract, even when it is an empty string.
  const receipt = receiptValueOf(params.receipt)
  // A round that was already taken back but whose team task could not be marked completed is finished
  // here: only that completion is retried, the result is never read a second time.
  const pending = isPlainObject(slice.pendingBoardTask) ? slice.pendingBoardTask : null
  // A Slice on the delivery protocol keeps that recorded task as history: its rounds are accounted by
  // delivery attempts, so the old completion is not retried and the record is not rewritten.
  if (pending !== null && !isTeamDelivery(slice) && !nativeExecutorActive(context)) {
    const retried = await retryPendingBoardTask({ teams: context.teams, agent, pending })
    if (retried.handled) {
      if (!retried.ok) {
        const reason = `${sliceId} 这一轮审查之前已经收过件，只是任务 ${String(pending.taskId ?? '')} 还没能标记完成（${String(retried.warning ?? '')}）。再调用一次 review-ingest 只会补办这个任务，不会重新收件。`
        return { ok: false, needsUser: true, reason, handoff: await storedReviewHandoffOf(slice), text: reason }
      }
      await updateModule(moduleDir, current.revision, (draft) => {
        delete findSlice(draft, sliceId).pendingBoardTask
        return null
      })
      return {
        ok: true,
        action: 'review-ingest',
        sliceId,
        retriedBoardTask: true,
        handoff: await storedReviewHandoffOf(slice),
        text: `${sliceId} 的审查结果之前已经收过件；这次只补办了任务 ${String(pending.taskId ?? '')} 的完成，没有重新收件，也没有改这轮的结论。`
      }
    }
  }
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  // Only a live record can be waiting for its result; a later check may have invalidated the newest
  // one, and its result file must not be taken as the conclusion of the current round.
  let reviewIndex = reviews.length - 1
  while (reviewIndex >= 0 && !isLiveReview(reviews[reviewIndex])) reviewIndex -= 1
  const reviewRecord = reviewIndex >= 0 ? reviews[reviewIndex] : null
  if (reviewRecord === null || reviewRecord.ingestedAt != null) {
    fail(`${sliceId} 没有等待结果的审查，先 review-render`)
  }
  // The stage of this round is frozen here: the review after a fix round of this part is a recheck.
  const ingestedStage = reviewStageOf(current, slice) === 'recheck' ? 'recheck' : 'review'
  const partId = reviewRecord.part
  const round = reviewRecord.round
  // A round the user skipped has no result to take back: the skip record is the conclusion, and the
  // report is the next step. Its own result file, if a child still writes one, is not this round's.
  if (reviewRecord.skipped === true) {
    fail(`${sliceId} 第 ${round} 轮审查已经被用户跳过了（${stageTextOf(reviewRecord.stage ?? 'review')}，原话「${String(reviewRecord.skip?.userQuote ?? '')}」）：`
      + '这一轮没有、也不接受审查结果；下一步是用 report 生成阶段报告')
  }
  // A skip recorded after this round was dispatched wins over the child that is still out: the round is
  // void, so its result must not become a conclusion for code the user already decided not to review.
  const lateSkip = reviewSkipAfter(current, slice, reviewRecord)
  if (lateSkip !== null) {
    fail(`${sliceId} 第 ${round} 轮审查在派发之后被用户跳过了（原话「${String(lateSkip.userQuote ?? '')}」，时间 ${String(lateSkip.at ?? '')}）：`
      + '这一轮作废，结果不能再收；下一步用 report 生成阶段报告')
  }
  if (slice.status !== 'reviewing') {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，收审查结果只用于审查中的 Slice`)
  }
  // The candidate, the last check, the active part/round and the open review record have to name the
  // same round before any result bytes are interpreted. A review of an older check, a candidate of
  // another policy or a record of another part stops the receipt instead of being graded as current.
  const lastCheckForGrading = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
  // An external round is only ever taken back from the result file the host paired with this very
  // dispatch; the fixed `results/` folder of the built-in Reviewer is not a delivery of it.
  const external = isPlainObject(reviewRecord.dispatch) ? reviewRecord.dispatch : null
  const gradingProblem = reviewGradingProblemOf({
    module: current, slice, reviewRecord, check: lastCheckForGrading, partId, round,
    allowMaterial: external === null
  })
  if (gradingProblem !== '') fail(gradingProblem)
  // A same-version strong supplement is received only for the round and check it was arranged for, and
  // only while this part has nothing open that the round could swallow.
  const supplementRound = isPlainObject(reviewRecord.strongSupplement) ? reviewRecord.strongSupplement : null
  if (supplementRound !== null) {
    if (Number.isInteger(supplementRound.round) && supplementRound.round !== round) {
      fail(`${sliceId} 第 ${round} 轮的同版强审补答标记记的是第 ${supplementRound.round} 轮：`
        + '不能把别的轮次当成本轮补答；本次没有收件')
    }
    if (Number.isInteger(supplementRound.check) && supplementRound.check !== lastCheckForGrading?.n) {
      fail(`${sliceId} 第 ${round} 轮的同版强审补答标记记的是第 ${supplementRound.check} 次检查，`
        + `不是最后一次检查（第 ${String(lastCheckForGrading?.n ?? '')} 次）：不能把别的候选当成本轮补答；本次没有收件`)
    }
    const openNow = (Array.isArray(slice.issues) ? slice.issues : [])
      .filter((issue) => isPlainObject(issue) && gradingTextOf(issue.part) === partId
        && gradingTextOf(issue.status) !== 'closed')
    if (openNow.length > 0) {
      fail(`${sliceId} 第 ${round} 轮是同版强审补答，但当前段还有 ${openNow.length} 个没关的问题：`
        + '补答轮不能吞掉任何一项；本次没有收件')
    }
  }
  let deliveryGate = null
  // A restarted module only takes fingerprinted results from the built-in Reviewer: its result path is the
  // same name in every plan, so without a receipt bound to this generation's task book an old Reviewer's
  // answer could be taken as this round's conclusion. The external channel is bound by the host receipt of
  // its own dispatch instead and is not asked for the built-in JSON receipt.
  if (planGenerationOf(current) > 1 && external === null
    && (receipt === null || typeof receipt.taskBookSha12 !== 'string' || receipt.taskBookSha12.trim() === '')) {
    fail(`${sliceId} 所在的模块重新规划过：内置审查结果只收带回执（回执里的 taskBookSha12 必须是这一轮任务书的指纹），`
      + '免得旧计划留下的 Reviewer 把结论塞进新计划；请让 Reviewer 按回执格式重交')
  }
  // A Slice on the formal controlled channel only interprets the result its Reviewer attempt received:
  // the fixed result file of the round is not a delivery of the controlled channel.
  const v2Review = external === null && isFormalBuiltinSlice(slice)
  const v2ReviewStep = v2Review
    ? { module: current, slice, role: 'reviewer', stage: ingestedStage, part: partId, round }
    : null
  const v2ReviewPaths = []
  if (typeof params.resultPath === 'string' && params.resultPath.trim() !== '') v2ReviewPaths.push(params.resultPath)
  if (isPlainObject(receipt) && typeof receipt.artifactPath === 'string') v2ReviewPaths.push(receipt.artifactPath)
  const v2ReviewBook = v2Review
    ? await reviewBookOf({ moduleDir, sliceId, reviewRecord, partId, round })
    : null
  // A blocked receipt is a report, not a conclusion: when the child could not even write the original
  // there is nothing to receive, so the block goes back to the Lead instead of a "receive first" loop.
  if (v2ReviewStep !== null && blockedReceiptOf(receipt) !== null
    && receivedOriginalOf({
      ...v2ReviewStep,
      attemptId: isPlainObject(receipt) ? receipt.attemptId : '',
      resultPaths: v2ReviewPaths,
      taskBookSha12: v2ReviewBook.sha12,
      taskBookPath: v2ReviewBook.path
    }).problem !== '') {
    return blockedReceiptResult({ action: 'review-ingest', sliceId, receipt })
  }
  // A received original is a persistent record; writing the business state from it still needs this
  // instance to check the real caller and the current project authorization.
  if (v2ReviewStep !== null) {
    const businessGrant = await deliveryBusinessGrantOf({
      moduleDir, module: current, slice, context
    })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
  }
  const delivery = await resolveReviewDeliveryPath(params, {
    moduleDir, sliceId, reviewRecord, partId, round, external, receipt, v2: v2ReviewStep,
    reviewBook: v2ReviewBook
  })
  // A Reviewer that reported a block has not delivered a conclusion: the round stays open and the
  // block goes back to the Lead as a question for the user.
  if (delivery.blocked !== null) {
    return blockedReceiptResult({
      action: 'review-ingest',
      sliceId,
      receipt,
      artifactPath: delivery.path
    })
  }
  let resultPath
  let reviewValue
  let v2ReviewBytes = null
  if (external === null) {
    resultPath = delivery.path
    if (delivery.v2Attempt !== null) {
      // The bytes read here are the bytes the attempt received: the full digest is compared before the
      // content is parsed, so a file swapped after the receive is not interpreted as that delivery.
      try {
        v2ReviewBytes = await readFile(resultPath)
      } catch (error) {
        fail(`读不到审查结果 ${resultPath}（${error?.code ?? '未知错误'}）`)
      }
      const digest = createHash('sha256').update(v2ReviewBytes).digest('hex')
      const recorded = String(delivery.v2Attempt.result?.sha256 ?? '').toLowerCase()
      if (recorded === '' || recorded !== digest) {
        fail(`${sliceId} 的审查结果字节和尝试 ${String(delivery.v2Attempt.attemptId ?? '')} 已收下的原件不一致：`
          + '收件之后又换过内容，不能当那一份结论；请让 Reviewer 按同号原件重交')
      }
      try {
        reviewValue = JSON.parse(v2ReviewBytes.toString('utf8'))
      } catch {
        fail(`审查结果不是合法 JSON：${resultPath}`)
      }
    } else {
      reviewValue = await readJsonFile(resultPath, '审查结果')
    }
  } else {
    // A received external original is a record, not a permission: writing the round's conclusion is a
    // business write, so the real caller and the current project authorization are asked again here,
    // exactly like the built-in branch. Reading the received facts stays possible without them.
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
    assertRecordCurrent({
      module: current, slice, role: 'reviewer', record: external, review: reviewRecord, config: context.config,
      sessionId: String(agent.id)
    })
    // The conclusion was written against the tree of the last check. An external round may wait for a
    // while, so the work tree is compared again here before anything is recorded or dispatched from it.
    await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
    const delivered = await reviewResultOf({
      module: { ...current, moduleDir }, slice, dispatchId: external.dispatchId, resultPath: delivery.path
    })
    // The dispatch receipt only proves which file came back: the V2 delivery attempt has to have taken
    // that very file first, or interpreting it here would advance the business state on a delivery the
    // accounting never settled.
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
    resultPath = delivered.resultPath
    reviewValue = delivered.value
  }
  // The conclusion must sit on the code the last check measured. New-protocol Slices check it here for
  // the built-in channel too, not only for an external round that waited longer.
  if (isConvergent(slice) && external === null) await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  const resultSha12 = v2ReviewBytes === null
    ? await fileSha12Of(resultPath)
    : createHash('sha256').update(v2ReviewBytes).digest('hex').slice(0, 12)
  // Receiving a result file and verifying who handed it in are two different records. The external channel
  // is paired with the receipt the host wrote for that dispatch, and `reviewResultOf` above refuses a
  // result without one. The built-in channel only has the answer the Lead forwards from the child, and only
  // that answer is checked mechanically against the delivered bytes and the dispatch of this round. Either
  // receipt proves which file came back, never who wrote it, so the reviewer identity is asked of the host
  // that saw the hand-over: a round it cannot attest registers no verified submission, and the delivery
  // protocol then registers no independent review of the candidate.
  const submission = isTeamDelivery(slice)
    ? await verifiedSubmissionOf({
      context,
      channel: external !== null ? 'external' : 'builtin',
      moduleDir,
      sliceId,
      review: reviewRecord,
      resultPath,
      resultSha12,
      receiptVerified: external !== null || delivery.verified !== null
    })
    : null
  // The strong-review facts are asked only for the formal built-in channel and only when the host
  // really installed the seam; an external round keeps its own host credentials untouched.
  const strongFacts = isTeamDelivery(slice) && external === null
    ? await strongReviewFactsFromHost({
      context, moduleDir, sliceId, slice, review: reviewRecord, resultPath, resultSha12
    })
    : null
  const reviewArtifact = await stat(resultPath)
    .then((info) => {
      const rel = sliceRelPath(sliceDirOf(moduleDir, sliceId), resultPath)
      return rel !== null && info.isFile() ? { relPath: rel, bytes: info.size } : null
    })
    .catch(() => null)
  const allChecks = Array.isArray(slice.checks) ? slice.checks : []
  const checkIndex = allChecks.findIndex((item) => item?.n === reviewRecord.check)
  if (checkIndex < 0) fail(`${sliceId} 找不到第 ${String(reviewRecord.check)} 次检查的记录，先重新 review-render`)
  const checkEntry = allChecks[checkIndex]
  const checkSkipped = checkEntry?.skipped === true
  // What the plugin itself verified for this round: the attempt that received the original, this
  // round's signed task book, the bytes of the received original, the reads the frozen whole-slice
  // candidate patch requires and the originals the frozen policy requires. The seam never supplies
  // any of it, and a round without trusted facts needs none of it.
  const strongVerified = strongFacts === null
    ? null
    : await strongReviewBindingOf({
      moduleDir,
      slice,
      sliceId,
      reviewRecord,
      partId,
      round,
      check: checkEntry,
      resultPath,
      resultBytes: v2ReviewBytes,
      attempt: delivery.v2Attempt,
      book: v2ReviewBook,
      policy: deliveryPolicyOf(slice),
      submission,
      candidate: deliveryCandidateOf(slice)
    })
  const previousRound = previousRoundOf(reviews, partId)
  // New protocol: the expected coverage is the true issued list of the previous review round (issues file
  // union the executed-method records), so a file edited after the round can neither hide a problem nor
  // ask about one that was machine-closed. Old Slices keep the old file-driven list.
  const previousExpectation = isConvergent(slice)
    ? await previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice, round })
    : {
      required: await previousFixIds(
        moduleDir, sliceId, partId, previousRound, roundIssuesOf(slice, partId, previousRound)
      ),
      allowed: []
    }
  const expectedPrevious = previousExpectation.required
  const previousCoverageProblems = isConvergent(slice)
    ? previousCoverageProblemsOf(reviewValue, previousExpectation)
    : []
  // The count is taken from the review record, so the Reviewer is judged against the package that was
  // actually handed out, not against a package recomputed later from other inputs. An old record without
  // the count is rebuilt from the check's patch, which a skipped check never wrote - that combination
  // cannot be judged, so it stops instead of guessing a length.
  let checklistSize = null
  if (reviewRecord.scope !== 'increment') {
    if (Number.isInteger(reviewRecord.checklistSize)) {
      checklistSize = reviewRecord.checklistSize
    } else {
      if (checkSkipped) {
        fail(`${sliceId} 第 ${round} 轮审查记录没有记下问题条数，而它依据的第 ${String(reviewRecord.check)} 次检查是跳过的（没有补丁记录），`
          + '没法重建这一轮的问题清单；请重新 review-render 开新的一轮')
      }
      const readRecord = await readCheckRecord({
        sliceDir: sliceDirOf(moduleDir, sliceId), check: checkEntry, index: checkIndex,
        sliceId, status: slice.status
      })
      const checkRecord = checkViewOf(slice, checkEntry, readRecord.record)
      const patch = await readCheckPatch(checkRecord, {
        sliceId, status: slice.status, checkFilePath: readRecord.path
      })
      if (patch.reason !== null) fail(patch.reason)
      const decodedPaths = decodedPatchPathsOf(patch.patchText !== ''
        ? patch.patchText
        : Buffer.from(patch.decoded ?? '', 'utf8').toString('latin1'))
      // First-round / downgraded material still judges both sides of a trusted rename, so the rebuilt
      // question count names the old path's approved rules exactly like the first render did.
      const patchFiles = [...new Set([
        ...decodedPaths.files.map(gradingPathOf).filter((file) => file !== ''),
        ...decodedPaths.renames.map((pair) => gradingPathOf(pair.from)).filter((file) => file !== '')
      ])]
      const { focus } = await focusOf(moduleDir, slice, context.config, context.pluginRoot)
      // The reviewed patch is the only record of what this old round asked: resolving the rule set from
      // its files rebuilds the same concrete checks the package of that round carried, so the count is
      // not just the design risks and the numbered requirements.
      const inlineRules = await domainRulesOf({ slice, files: patchFiles, focus, moduleDir, context })
      checklistSize = buildQuestions({ slice, specificChecks: inlineRules.specificChecks }).length
    }
  }
  // The registered issuance format is applied to the raw payload before any field is normalized: a
  // patchless round refuses `repair.patch` in findings or previous entries (even null or empty), while
  // an unmarked round keeps the old contract. The actual diff patch of the reviewed material is a
  // different field and is never inspected here.
  const adviceProblem = adviceResultProblemOf(reviewRecord, reviewValue, { kind: 'review' })
  if (adviceProblem !== '') fail(adviceProblem)
  const problems = [...validateReview(reviewValue, { expectedPrevious, checklistSize }), ...previousCoverageProblems]
  if (problems.length > 0) {
    // An external round cannot be re-delivered: its dispatch has already run, so a broken result means a
    // new dispatch. The built-in Reviewer keeps its fixed file and may simply deliver again.
    const retryHint = external === null
      ? '让同一个 Reviewer 补全后再交'
      : '这次外部派发已经执行过，改完要重新调用 review-render 派一次，再用新返回的 resultPath 收件'
    fail(`审查结果不完整，${retryHint}：${problems.map((item) => `- ${item}`).join('\n')}`)
  }
  // The first receipt of a round must not close the round while another read-only task of the same
  // signed book is still out: its late hard finding, failed rule or missing proof would miss the
  // grading. Open attempts are checked before any write and again inside the write lock below; only
  // an explicit cancel/replace, or an attempt under a replaced task book, ends a peer's claim.
  const primaryDigest = v2ReviewBytes === null
    ? ''
    : createHash('sha256').update(v2ReviewBytes).digest('hex')
  const peerPolicyId = gradingTextOf(deliveryPolicyOf(slice)?.policyId)
  const peerState = isTeamDelivery(slice) && external === null && isPlainObject(delivery.v2Attempt)
    && isPlainObject(v2ReviewBook)
    ? reviewPeerStateOf({
      slice,
      selectedAttempt: delivery.v2Attempt,
      sliceId,
      stage: ingestedStage,
      partId,
      round,
      generation: planGenerationOf(current),
      bookSha12: v2ReviewBook.sha12,
      bookPath: v2ReviewBook.path,
      policyId: peerPolicyId
    })
    : null
  if (peerState !== null && peerState.open.length > 0) {
    const openLabels = peerState.open.map(reviewAttemptLabelOf).join('、')
    return {
      ok: false,
      needsUser: true,
      action: 'review-ingest',
      sliceId,
      kind: 'review-pending',
      reason: `${sliceId} 第 ${round} 轮还有未结束的只读审查任务（${openLabels}）：`
        + '先等它完成，或显式取消/替换后再收这一件；本次没有写入任何状态。',
      handoff: null,
      text: `${sliceId} 第 ${round} 轮还有未结束的只读审查任务（${openLabels}）：`
        + '先等它完成，或显式取消/替换后再收这一件；本次没有写入任何状态。'
    }
  }
  const dispatch = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'task',
    nativeExecutor: nativeExecutorActive(context),
    signal: context.exec?.signal
  })
  if (!dispatch.ok) {
    return {
      ok: false,
      needsUser: true,
      reason: dispatch.problems.join('；'),
      handoff: null,
      text: dispatchText('review-ingest', dispatch)
    }
  }
  const newIssues = classifyFindings(reviewValue.findings, { partId, round })
  // Server-verified grading facts of this receipt: the current check, the received review original, the
  // candidate/policy binding and the existing evidence; no Reviewer colour or self-report enters. The
  // groups are computed before the write and saved with the receipt in the same update.
  // The verified check patch of this round is the current original a backed finding may bind to; it is
  // read and verified before any write, so a missing or tampered patch stops the receipt instead of
  // making the review file's own fingerprint the evidence of every finding.
  const gradingBasis = isTeamDelivery(slice)
    ? await deliveryGradingBasisOf({
      moduleDir, slice, sliceId, check: checkEntry, candidate: deliveryCandidateOf(slice), partId, round,
      pluginRoot: context.pluginRoot
    })
    : null
  // The same-round conflict facts a receipt earns from the other controlled Reviewer originals of the
  // same signed task book, candidate and check. Each peer's raw payload is validated against the same
  // registered issuance before any normalization or previous merge; the read files are re-checked again
  // inside the write lock through `conflictGuard`.
  const conflictContext = isTeamDelivery(slice) && external === null && delivery.v2Attempt !== null
    && v2ReviewBytes !== null && gradingBasis !== null
    && peerState !== null && peerState.completed.length > 0
    ? await reviewConflictContextOf({
      module: current, slice, sliceId, partId, round, stage: ingestedStage,
      selectedAttempt: delivery.v2Attempt, primaryPath: resultPath,
      primarySha256: primaryDigest,
      findings: Array.isArray(reviewValue.findings) ? reviewValue.findings : [],
      primarySha12: resultSha12, reviewBook: v2ReviewBook, basis: gradingBasis,
      candidate: deliveryCandidateOf(slice), policy: deliveryPolicyOf(slice), check: checkEntry,
      peerAttempts: peerState.completed, expectedPrevious, checklistSize, previousExpectation,
      adviceRecord: reviewRecord
    })
    : null
  // Same-book re-reviews of one signed round answer the same `previous` ids. Their verdicts are merged
  // by id here, after every peer original was verified above and before any grading: a secondary
  // `unresolved` must not be swallowed by a primary `resolved`, and the merged answers drive both the
  // six grouping/closure facts and the applied `previous` answers below.
  const previousInput = conflictContext !== null
    && Array.isArray(conflictContext.sideReviews) && conflictContext.sideReviews.length > 0
    ? mergedPreviousOf({
      primary: reviewValue.previous,
      expected: expectedPrevious,
      sideReviews: conflictContext.sideReviews
    })
    : reviewValue.previous
  // The server-verified grading context is judged once, before applying `previous`, on the merged
  // same-book answers and the verified conflict facts. The same closure result decides which old V2 hard
  // items may close and which ones the grouping keeps as unresolved, so a bare resolved answer neither
  // closes an item nor disappears from the next round's blockers.
  const gradingContext = isTeamDelivery(slice)
    ? await deliveryGradingContextOf({
      module: current, slice, partId, round, check: checkEntry, resultSha12,
      findings: Array.isArray(reviewValue.findings) ? reviewValue.findings : [],
      review: { ...reviewValue, previous: previousInput },
      // The declared acceptance matrix of an old hard item is read from the original whose hand-over
      // `submission` attests, never from the merged same-round answers.
      primaryPrevious: Array.isArray(reviewValue.previous) ? reviewValue.previous : [],
      channel: external !== null ? 'external' : 'builtin',
      basis: gradingBasis, config: context.config, conflictContext, moduleDir, submission
    })
    : null
  const previousEntries = isTeamDelivery(slice)
    ? previousForApplyOf({
      slice, partId, previous: previousInput,
      verifiedClosures: gradingContext?.verifiedPreviousClosures
    })
    : previousInput
  const previous = applyPrevious(Array.isArray(slice.issues) ? slice.issues : [], previousEntries, { round })
  const mergedIssues = [...previous, ...newIssues]
  const peerBinding = peerState === null ? null : reviewPeerBindingOf({
    selectedAttempt: delivery.v2Attempt,
    selectedPath: resultPath,
    selectedSha256: primaryDigest,
    sliceId,
    stage: ingestedStage,
    partId,
    round,
    generation: planGenerationOf(current),
    bookSha12: v2ReviewBook.sha12,
    bookPath: v2ReviewBook.path,
    policyId: peerPolicyId
  })
  const conflictGuard = reviewWriteGuardOf({ conflictContext, peerBinding, sliceId })
  // The same two-original/peer recheck runs once more at every publish attempt, after the candidate
  // temporary files are prepared and before the synchronous select/rename.
  const conflictSelectGuard = selectGuardHookOf({ guard: conflictGuard, deliveryGate })
  const at = currentTime(context)
  const isRecheck = reviews.some((record) => isPlainObject(record)
    && record.part === partId
    && record.invalidated !== true && record.skipped !== true
    && record.ingestedAt !== null && record.ingestedAt !== undefined
    && Number.isInteger(record.round) && record.round < round)
  const grading = isTeamDelivery(slice)
    ? (() => {
      const grouped = gradedGroupsOf({
        findings: Array.isArray(reviewValue.findings) ? reviewValue.findings : [],
        context: gradingContext,
        newIssues,
        issues: mergedIssues
      })
      // Prior same-root decisions and earlier unresolved groups still apply on top of this round's fresh
      // grading: a carried group keeps the old executable group (with its problem ids), and a same-root
      // re-report without new evidence keeps the prior ending. Both read the same merged previous answers
      // and verified facts. A prior-unresolved fact group whose root and problems are carried with their
      // issue ids is replaced by that carried group so the same blocker is never listed twice.
      const carried = carriedUnresolvedGroupsOf({
        slice,
        partId,
        round,
        previousIssues: previous,
        newGroups: grouped.groups,
        decisions: Array.isArray(slice.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []
      })
      const carriedRoots = new Set(carried.groups
        .flatMap((group) => [
          gradingTextOf(group?.rootId),
          gradingTextOf(group?.groupId),
          ...(Array.isArray(group?.issueIds) ? group.issueIds.map(gradingTextOf) : [])
        ])
        .filter((root) => root !== ''))
      const freshGroups = grouped.groups.filter((group) => {
        const isPriorFact = (Array.isArray(group?.members) ? group.members : [])
          .some((member) => String(member?.findingId ?? '').startsWith('fact:prior-unresolved:'))
        if (!isPriorFact) return true
        const root = gradingTextOf(group?.rootId) || gradingTextOf(group?.groupId)
        return !carriedRoots.has(root)
      })
      const carriedIssueGroup = new Map()
      for (const group of carried.groups) {
        for (const id of group.issueIds ?? []) carriedIssueGroup.set(id, group)
      }
      const carriedMarkedIssues = grouped.issues.map((issue) => {
        if (!isPlainObject(issue)) return issue
        const group = carriedIssueGroup.get(gradingTextOf(issue.id))
        if (group === undefined) return issue
        return { ...issue, classification: group.classification, rootId: group.rootId }
      })
      const settled = settleGradedGroupsOf({
        module: current,
        slice,
        groups: [...freshGroups, ...carried.groups],
        issues: carriedMarkedIssues,
        priorOriginalIssues: Array.isArray(slice.issues) ? slice.issues : [],
        priorNowIssues: previous,
        decisions: Array.isArray(slice.deliveryV2?.decisions) ? slice.deliveryV2.decisions : [],
        partId,
        round,
        isRecheck,
        at
      })
      return {
        context: gradingContext,
        groups: settled.groups,
        issues: settled.issues,
        generation: planGenerationOf(current),
        autoBacklogEntries: settled.autoBacklogEntries,
        notes: [...carried.notes, ...settled.notes]
      }
    })()
    : null
  const counts = countIssues(newIssues)
  // The Reviewer's own record of what it could not verify is kept on the round, not folded into the
  // issues: it is not a finding, not a pass and not a blocker, but the report has to be able to say it.
  const uncertain = reviewUncertaintiesOf(reviewValue)
  const recordPatch = (target, verifyIssueIds = null) => {
    target.reviews = reviews.map((record, index) => (index === reviewIndex
      ? {
        ...record,
        resultPath,
        resultSha12,
        ingestedAt: at,
        counts,
        unknown: uncertain.unknown,
        unverifiable: uncertain.unverifiable,
        ...(submission === null || !isTeamDelivery(slice) ? {} : { submittedBy: submission }),
        ...(strongFacts === null ? {} : { strong: strongFacts }),
        ...(strongVerified === null ? {} : { strongVerified }),
        ...(Array.isArray(verifyIssueIds) ? { verifyIssueIds: [...verifyIssueIds] } : {}),
        ...(external === null ? {} : { dispatch: { ...external, resultPath, ingestedAt: at } })
      }
      : record))
    target.issues = mergedIssues
    // This round's Reviewer came back, so only the watch of exactly this part and round is dropped: a
    // watch left by another round or another role is a different child still worth watching.
    clearDispatchWatch(target, { role: 'reviewer', part: partId, round })
  }
  // New protocol: the plugin - not the Lead - decides what the received evidence settles. The ordinary
  // path is still `verifying` → `review-verify` (which consumes this evidence and may dispatch the one
  // Designer arbitration); no fix round is opened straight from the review result.
  if (isConvergent(slice)) {
    // A receipt whose only open point is the named supplement the real-named original did not hand in
    // is answered before anything is written: the round stays in review, the old ids stay open and the
    // original stays on record, so the missing piece is never turned into a fix round.
    const supplementPending = supplementPendingReceiptOf({
      slice, sliceId, partId, round, external, grading, peerState, newIssues, uncertain, resultPath, resultSha12
    })
    if (supplementPending !== null) return supplementPending
    return ingestNewFlow({
      moduleDir, current, slice, sliceId, partId, round, ingestedStage, reviewIndex, reviews, recordPatch,
      newIssues, mergedIssues, counts, uncertain, at, reviewArtifact, reviewValue, external, resultPath,
      resultSha12, dispatch, context, agent, deliveryGate, grading, check: checkEntry,
      autoBacklog: grading?.autoBacklogEntries ?? [], gradingNotes: grading?.notes ?? [],
      conflictGuard, conflictSelectGuard
    })
  }
  const withIssues = { ...slice, issues: mergedIssues }
  const next = decideNext(withIssues, { budget: budgetOf(slice, context.config, partId), round })
  if (next.next === 'stop') {
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      recordPatch(findSlice(draft, sliceId))
      stopSlice(draft, sliceId, next.kind, next.detail, at)
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
      recordCompletedRounds(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        rounds: [{
          role: 'reviewer', stage: ingestedStage, part: partId, round, result: 'completed', at
        }]
      })
      if (reviewArtifact !== null) {
        metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at, items: [reviewArtifact] })
      }
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    const finished = await completeReviewTask({
      teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
    })
    return {
      ok: false,
      needsUser: true,
      reason: next.detail,
      kind: next.kind,
      issueIds: newIssues.map((issue) => issue.id),
      handoff: null,
      text: withDocWarning(
        withBoardNote(`${sliceId} 停下来等你决定：${next.detail}\n处理完之后再继续下一步。`, finished.warning),
        updated.docWarning
      )
    }
  }
  if (next.next === 'verify') {
    // A blocker is not a fix round any more: the Lead proves or refutes every one of them first, so a
    // problem the Reviewer only described cannot cost a dispatch, a fix round or a task book.
    const verifyList = Array.isArray(next.verifyList) ? next.verifyList : []
    const verifyIds = [...new Set(verifyList.map((issue) => issue.id))]
    // Yellow problems that are not the same root as a blocker do not wait for a fix round: they become
    // the module backlog now, in the same write that records the round.
    const backlog = backlogDecisionOf(mergedIssues, next.backlogList, at)
    // A skip the user registered for the verification stage is honoured at this entrance, before any
    // verification checklist is written: the confirmed problems stay unresolved on the record and go to
    // the report, so no later step is asked to run them and nothing claims they were checked.
    const verifySkip = stageSkipRule(current, slice, 'verify')
    if (verifySkip !== null) {
      // A split Slice with parts left must not stop here: the user skipped the verification of this part,
      // not the rest of the implementation. The skip is recorded on the part it belongs to and the next
      // review-render continues with the next part through `pendingNextPart`; the unresolved problems
      // stay on the record and no pass is written. The last part keeps the old report path.
      const parts = Array.isArray(slice.parts) ? slice.parts : []
      const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
      const checks = Array.isArray(slice.checks) ? slice.checks : []
      const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
      const resumeStatus = lastCheck?.passed === true ? 'checked' : 'review-ready'
      const previousScheduleId = dispatchWatchScheduleIdOf(slice)
      const updated = await updateModule(moduleDir, current.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        recordPatch(target, verifyIds)
        target.issues = backlog.issues
        appendBacklog(draft, backlog.entries)
        // Leaving no checklist is what keeps a later review-verify from asking for conclusions nobody
        // was authorized to run.
        delete target.verify
        consumeSkip(draft, target, 'verify', {
          at, fromStatus: slice.status, toStatus: hasNextPart ? resumeStatus : 'report-ready', action: 'review-ingest'
        })
        if (hasNextPart) {
          const recovering = isPlainObject(target.reviewRecovery)
          target.pendingNextPart = {
            stage: 'verify', part: partId, at, userQuote: String(verifySkip.userQuote ?? ''),
            ...(recovering ? { recovered: true, ...recoveryReadyBindingOf(target) } : {})
          }
          if (recovering) {
            target.reviewRecovery = { ...target.reviewRecovery, readyToContinue: true, ...recoveryReadyBindingOf(target) }
          }
          target.status = resumeStatus
        } else {
          delete target.pendingNextPart
          target.status = 'report-ready'
        }
        return null
      })
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
      recordCompletedRounds(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        rounds: [{
          role: 'reviewer', stage: ingestedStage, part: partId, round, result: 'completed', at
        }]
      })
        if (reviewArtifact !== null) {
          metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at, items: [reviewArtifact] })
        }
      })
      await cancelClearedReminder({
        context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
      })
      const finished = await completeReviewTask({
        teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
      })
      const lines = [
        ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
        `${sliceId} 第 ${round} 轮审查有 ${verifyIds.length} 个问题要核实，但用户跳过了核实阶段（原话「${String(verifySkip.userQuote ?? '')}」）：不写到核实清单，也不问结论。`,
        '没有扣派发次数、没有写任务书、没有写任何“通过”；这些问题原样留在记录里。',
        ...backlogLinesOf(backlog.entries),
        ...questionLinesOf(newIssues),
        ...clueNoteLinesOf(reviewValue),
        ...uncertaintyLinesOf(uncertain)
      ]
      if (hasNextPart) {
        lines.push('下一步：调用 review-render 继续下一段实施（这一片还有没做的段，不能就此收尾）；未核实的问题会写进报告。')
      } else {
        lines.push('下一步：调用 report 生成阶段报告（未核实的问题会写进去）。')
      }
      return {
        ok: true,
        action: 'review-ingest',
        sliceId,
        round,
        status: hasNextPart ? resumeStatus : 'report-ready',
        next: hasNextPart ? 'review-render' : 'report',
        passed: false,
        skippedStage: 'verify',
        pendingNextPart: hasNextPart
          ? {
            stage: 'verify', part: partId, at, userQuote: String(verifySkip.userQuote ?? ''),
            ...(isPlainObject(slice.reviewRecovery) ? { recovered: true } : {})
          }
          : null,
        counts,
        issueIds: newIssues.map((issue) => issue.id),
        unresolvedIds: verifyIds,
        backlogIds: backlog.entries.map((entry) => entry.from),
        handoff: { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 },
        text: withDocWarning(withBoardNote(lines.join('\n'), finished.warning), updated.docWarning)
      }
    }
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      recordPatch(target, verifyIds)
      target.issues = backlog.issues
      appendBacklog(draft, backlog.entries)
      target.status = 'verifying'
      // What the next step has to answer, kept on the Slice so `review-verify` can hold a later call to
      // exactly this round's items instead of guessing from whatever the issue list looks like then.
      target.verify = { part: partId, round, issueIds: verifyIds, at }
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
      recordCompletedRounds(context, {
        moduleDir,
        module: updated.module,
        sliceId,
        rounds: [{
          role: 'reviewer', stage: ingestedStage, part: partId, round, result: 'completed', at
        }]
      })
      if (reviewArtifact !== null) {
        metrics.recordArtifacts?.({ moduleDir, module: updated.module, sliceId, at, items: [reviewArtifact] })
      }
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    const finished = await completeReviewTask({
      teams: context.teams, agent, slice: findSlice(updated.module, sliceId), moduleDir, sliceId, at
    })
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 第 ${round} 轮审查有要核实的问题：🔴 ${counts.red} 个、必须修 ${counts.mustFix} 个、🟡 ${counts.yellow} 个、🟢 ${counts.green} 个、疑问 ${counts.question} 个。`,
      ...verifyChecklistOf({ sliceId, round, issues: verifyList, allIssues: mergedIssues }),
      ...backlogLinesOf(backlog.entries),
      ...questionLinesOf(newIssues),
      ...clueNoteLinesOf(reviewValue),
      ...uncertaintyLinesOf(uncertain)
    ]
    return {
      ok: true,
      action: 'review-ingest',
      sliceId,
      round,
      status: 'verifying',
      passed: false,
      counts,
      issueIds: newIssues.map((issue) => issue.id),
      verifyIds,
      backlogIds: backlog.entries.map((entry) => entry.from),
      handoff: { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 },
      text: withDocWarning(withBoardNote(lines.join('\n'), finished.warning), updated.docWarning)
    }
  }
  if (next.next === 'reviewed') {
    const backlog = backlogDecisionOf(mergedIssues, next.backlogList, at)
    const closed = await closeReviewRound({
      action: 'review-ingest',
      moduleDir,
      current,
      slice,
      sliceId,
      context,
      agent,
      at,
      mutate: (target, draft) => {
        recordPatch(target)
        target.issues = backlog.issues
        appendBacklog(draft, backlog.entries)
      }
    })
    if (closed.outcome === 'budget') return withBoardNote(closed.stopped, closed.finished.warning)
    notifyMetrics(context, (metrics) => {
      if (reviewArtifact !== null) {
        metrics.recordArtifacts?.({ moduleDir, module: closed.updated.module, sliceId, at, items: [reviewArtifact] })
      }
      recordCompletedRounds(context, {
        moduleDir,
        module: closed.updated.module,
        sliceId,
        rounds: [{
          role: 'reviewer', stage: ingestedStage, part: partId, round, result: 'completed', at
        }]
      })
    })
    if (closed.outcome === 'recovery-ready') {
      const recovered = findSlice(closed.updated.module, sliceId)
      return {
        ok: true,
        action: 'review-ingest',
        sliceId,
        round,
        status: recovered.status,
        next: 'review-render',
        recoveryPending: true,
        passed: true,
        counts,
        issueIds: newIssues.map((issue) => issue.id),
        backlogIds: backlog.entries.map((entry) => entry.from),
        handoff: { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 },
        text: withDocWarning(withBoardNote([
          `${sliceId} 第 ${round} 轮恢复后的新审查没有留下阻塞项；原审查和这次新审查都保留。`,
          ...backlogLinesOf(backlog.entries),
          '没有自动推进或派发下一段。用户明确要求继续后，再调用 review-render。'
        ].join('\n'), closed.finished.warning), closed.updated.docWarning)
      }
    }
    if (closed.outcome === 'next-part') {
      return nextPartResult({
        sliceId,
        part: closed.prepared.nextPart,
        prepared: closed.prepared,
        at,
        dispatch,
        docWarning: closed.updated.docWarning,
        boardWarning: closed.finished.warning,
        reminderNote: closed.reminderNote
      })
    }
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 第 ${round} 轮审查通过。这一轮：🔴 ${counts.red} 个、必须修 ${counts.mustFix} 个、🟡 ${counts.yellow} 个、🟢 ${counts.green} 个、疑问 ${counts.question} 个。`,
      ...backlogLinesOf(backlog.entries),
      ...questionLinesOf(newIssues),
      ...clueNoteLinesOf(reviewValue),
      ...uncertaintyLinesOf(uncertain),
      '下一步：调用 report 生成阶段报告。'
    ]
    return {
      ok: true,
      action: 'review-ingest',
      sliceId,
      round,
      passed: true,
      counts,
      issueIds: newIssues.map((issue) => issue.id),
      backlogIds: backlog.entries.map((entry) => entry.from),
      handoff: { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 },
      text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished.warning), closed.updated.docWarning)
    }
  }
  // `decideNext` never asks for a fix round straight from a review result; reaching this point means the
  // decision grew a shape this action does not know yet.
  fail(`${sliceId} 第 ${round} 轮审查的下一步是 ${String(next.next)}，这个动作不认识，先查 issues.js 的 decideNext`)
}

/**
 * Read the `verdicts` of `review-verify`: exactly one answer per blocker, each with the evidence of the
 * check that was actually run. An answer without evidence is refused, because "I looked at it" is what
 * the verification step replaces.
 * @param value - the raw parameter
 * @param options - `{ allowEmpty }`; true when nothing is left to answer, so an empty list is no mistake
 * @returns `[{ id, result, evidence }]`, in the order the Lead wrote them
 */
function validateVerdicts(value, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) fail('参数 verdicts 必须是数组，每个待核实的阻塞项一条')
  if (value.length === 0 && allowEmpty) return []
  if (value.length === 0) fail('参数 verdicts 不能是空的：待核实清单里有几条就要给几条结论')
  const seen = new Set()
  return value.map((item, index) => {
    const where = `参数 verdicts[${index}]`
    if (!isPlainObject(item)) fail(`${where} 必须是对象，形如 { id, result, evidence }`)
    const id = requireText(item, 'id', `${where}.id`).trim()
    if (seen.has(id)) fail(`${where}.id 重复了：${id}`)
    seen.add(id)
    if (!VERDICTS.includes(item.result)) fail(`${where}.result 必须是 confirmed、refuted、downgrade 或 unverified`)
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
    if (evidence === '') {
      fail(`${where}.evidence 不能为空：写你实际跑的命令、输出或确切的代码位置；没实测就不能交结论`)
    }
    return { id, result: item.result, evidence }
  })
}

/** One line per verdict for the summary the Lead reads back. */
function verdictLinesOf(verdicts, issues) {
  const byId = new Map((Array.isArray(issues) ? issues : []).map((issue) => [issue?.id, issue]))
  const result = (verdict) => {
    if (verdict.result === 'refuted') return '【驳回】有反证证明不成立，已经关掉'
    if (verdict.result === 'downgrade') return '【降级】能复现但后果不严重，改成 🟡，不再算阻塞项'
    if (verdict.result === 'unverified') return '【未核实】没复现或测不了，既不通过也不驳回，转模块待办'
    return '【确认】复现了，留着修'
  }
  return verdicts.map((verdict) => {
    const issue = byId.get(verdict.id)
    return `- ${verdict.id}：${result(verdict)}；原话：${String(issue?.issue ?? '')}；证据：${verdict.evidence}`
  })
}

/**
 * The verdicts already on record for one review round of one part. A conclusion the Lead really ran is
 * kept as it is, so a call that could not dispatch anything never has to be handed in a second time and
 * a saved outcome is never rewritten from a different answer.
 * @param issues - every stored issue of the Slice
 * @param partId - the part the round belongs to
 * @param round - the review round
 * @returns `[{ id, result, evidence }]`, in issue order
 */
function recordedVerdictsOf(issues, partId, round) {
  return (Array.isArray(issues) ? issues : [])
    .filter((issue) => issue?.part === partId && Number.isInteger(issue?.verifyRound) && issue.verifyRound === round)
    .filter((issue) => typeof issue?.verifyResult === 'string' && VERDICTS.includes(issue.verifyResult))
    .map((issue) => ({
      id: issue.id,
      result: issue.verifyResult,
      evidence: typeof issue.verifyEvidence === 'string' ? issue.verifyEvidence : ''
    }))
}

/**
 * Reopen only a provable legacy automatic closure in the pending verification list. The matching module
 * backlog record ties the issue id to its part, discovery round and closing time. A verdict from another
 * round is not a verdict for this checklist; user decisions always win.
 */
function repairLegacyAutoClosures(module, slice, partId, round, issueIds) {
  const wanted = new Set(Array.isArray(issueIds) ? issueIds : [])
  const backlog = Array.isArray(module?.backlog) ? module.backlog : []
  const keyOf = (id, part, discoveryRound, at) => {
    if (typeof id !== 'string' || id === '' || typeof part !== 'string' || part === '') return null
    if (!Number.isInteger(discoveryRound) || typeof at !== 'string' || at === '') return null
    return `${id}\u0000${part}\u0000${discoveryRound}\u0000${at}`
  }
  const automatic = new Map()
  for (const entry of backlog) {
    if (entry?.auto !== true || !wanted.has(entry?.from)) continue
    const key = keyOf(entry?.from, entry?.part, entry?.round, entry?.at)
    if (key !== null) automatic.set(key, entry)
  }
  const reopenedIds = []
  const backlogRecords = []
  const issues = (Array.isArray(slice?.issues) ? slice.issues : []).map((issue) => {
    if (!wanted.has(issue?.id) || issue?.part !== partId || issue?.status !== 'closed') return issue
    if (issue?.outcome !== 'backlog' || issue?.autoBacklog !== true || issue?.question === true) return issue
    if (issue?.severity !== 'red' && (issue?.mustFix === null || issue?.mustFix === undefined)) return issue
    if (issue?.userDecision?.outcome === 'backlog' || issue?.userDecision?.outcome === 'user-rejected') return issue
    const hasVerdictFields = issue?.verifyResult !== null && issue?.verifyResult !== undefined
      || issue?.verifyEvidence !== null && issue?.verifyEvidence !== undefined
      || issue?.verifiedAt !== null && issue?.verifiedAt !== undefined
    const hasVerdictRecord = hasVerdictFields || issue?.verifyRound !== null && issue?.verifyRound !== undefined
    const completeVerdict = VERDICTS.includes(issue?.verifyResult) && Number.isInteger(issue?.verifyRound)
      && typeof issue?.verifyEvidence === 'string' && issue.verifyEvidence.trim() !== ''
    if (hasVerdictRecord && (!completeVerdict || issue.verifyRound > round)) {
      fail(`问题 ${String(issue?.id)} 的核实记录有歧义，不能自动迁移或省略；请核对轮次、结论和证据`)
    }
    if (completeVerdict && issue.verifyRound === round) return issue
    const key = keyOf(issue?.id, issue?.part, issue?.round, issue?.backlogAt)
    if (key === null || !automatic.has(key)) return issue
    reopenedIds.push(issue.id)
    backlogRecords.push({ id: issue.id, partId, round: issue.round, at: issue.backlogAt })
    const reopened = { ...issue, status: 'open', outcome: null }
    delete reopened.autoBacklog
    delete reopened.backlogAt
    return reopened
  })
  return { issues, reopenedIds, backlogRecords }
}

/** Why a review round is dropped in the same write that refused a verification. */
const VERIFY_INVALIDATED_REASON = '核实之前工作区又变了，这一轮审查没有得出结论'

/** The two ways a snapshot check can end badly; they are never the same thing. */
const TREE_MOVED = 'moved'
const TREE_UNCOMPARABLE = 'uncomparable'

/**
 * Ask whether the work tree is still the one the last check took. A comparison that ran and found
 * another tree is a fact about the product code; a comparison that could not run at all - no baseline,
 * a module directory outside the product ignore rules, a failed git call - is a fact about the setup.
 * Voiding a review round is only ever right for the first one.
 * @param options - `{ moduleDir, module, slice, context }`
 * @returns `{ kind, detail }`; `kind` is null when the tree still matches, else one of the two above
 */
async function judgedTreeProblem({ moduleDir, module, slice, context }) {
  try {
    await assertTreeMatchesLastCheck(moduleDir, module, slice, context)
    return { kind: null, detail: null }
  } catch (error) {
    const reason = reasonOf(error)
    return {
      kind: error?.code === TREE_MOVED_CODE ? TREE_MOVED : TREE_UNCOMPARABLE,
      detail: reason.startsWith(PREFIX) ? reason.slice(PREFIX.length) : reason
    }
  }
}

/**
 * Void one review round and everything that rested on it, in one write: the round record, the
 * checklist, and the problems it found. The Slice goes back to where the check it judged started, and
 * the task of that step is restored or rebuilt - a review render takes the `fix` slot off the board, so
 * the slot cannot be assumed to survive. No dispatch is counted here: the step this refusal blocks
 * never ran, so nobody owes a dispatch for it.
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, context, at, reason, deliveryGate }`;
 *   `deliveryGate` is the external arbitration write gate when the void was caused by the same receipt call
 * @returns `{ status, notes }`; `notes` is the board problem and the doc warning the caller still has
 *   to say out loud, or null
 */
async function voidJudgedRound({
  moduleDir, module, slice, sliceId, partId, round, context, at, reason, deliveryGate = null
}) {
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const status = slice.reviewRecovery?.mode === 'verify' ? 'implementing' : restoreStatusOf(lastCheck?.fromStatus)
  // The entry check is not the write: ask again before the async restore below, and the update hooks
  // below ask once more before the recovery book and in the final synchronous publish interval.
  if (deliveryGate !== null) deliveryGate.assertOf(module)
  // A designated executor Lead leaves the root's legacy fixed slots alone; only its own native team
  // tasks are coordinated from the child session.
  const step = nativeExecutorActive(context)
    ? { board: null, slot: null, taskId: null, reopened: false, warning: null }
    : await restoreStepTask({
      teams: context?.teams,
      agent: context?.exec?.agent,
      slice,
      status,
      taskBookPaths: {}
    })
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  let recoveryNote = null
  const writeRecoveryBook = async (draft) => {
    const recovery = isPlainObject(slice.reviewRecovery) ? slice.reviewRecovery : null
    if (recovery?.mode !== 'verify') return
    const target = findSlice(draft, sliceId)
    const part = (Array.isArray(slice.parts) ? slice.parts : []).find((entry) => entry?.id === partId) ?? null
    const resultPath = defaultResultPathOf(moduleDir, sliceId)
    const recoveryBook = await writeRecoveryImplementationBook({
      moduleDir, module, slice, sliceId, partId, part, recovery, resultPath, context
    })
    const binding = {
      mode: 'manual-check',
      readyToContinue: false,
      recoveryTaskBookPath: recoveryBook.path,
      recoveryTaskBookSha12: recoveryBook.sha12
    }
    target.reviewRecovery = { ...target.reviewRecovery, ...binding }
    target.reviewRecoveries = (Array.isArray(target.reviewRecoveries) ? target.reviewRecoveries : [])
      .map((entry) => entry?.recoveryId === recovery.recoveryId ? { ...entry, ...binding } : entry)
    recoveryNote = `恢复已转为重检：新交付顶层 recoveryId 填 ${recovery.recoveryId}，带 resultPath 和恢复时的 userQuote 调 check；独立恢复任务书 ${recoveryBook.path}`
  }
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((review) => (
      isLiveReview(review) && review?.part === partId && review?.round === round
        ? { ...review, invalidated: true, invalidatedAt: at, invalidatedReason: reason }
        : review
    ))
    // The problems of a void round close with it, or the next round would ask the Lead to run findings
    // about code that no longer exists. Whatever that round decided about the problems of earlier rounds
    // is taken back as well, so no dispute or attempt it left behind counts again.
    const rolled = rollbackVoidedRounds(
      Array.isArray(target.issues) ? target.issues : [], [{ part: partId, round }]
    )
    // `rollbackVoidedRounds` already reopens the machine closures proven against the snapshot this check
    // replaced; only the plain "found in this void round" closure is left to do here.
    target.issues = rolled.map((issue) => (
      issue?.status !== 'closed' && issue?.part === partId && issue?.round === round
        ? { ...issue, status: 'closed', outcome: 'invalidated' }
        : issue
    ))
    // A void round also voids the Designer arbitration it asked for: its watch and its reminder must not
    // outlive the conclusions that produced it, or the next round keeps waiting for a child that is gone.
    const arbitration = arbitrationOf(target)
    if (isPlainObject(arbitration) && arbitration.channel !== 'external'
      && arbitration.part === partId && arbitration.round === round) {
      clearDispatchWatch(target, {
        role: 'designer', name: arbitration.name, part: arbitration.part, round: arbitration.round
      })
    }
    delete target.verify
    // A stop that waited for the user was waiting on exactly the conclusions this write voids, so the stop
    // goes with them: the Slice is no longer "waiting for a decision", it has to be checked again first.
    resolveStop(draft, sliceId, `工作区又变了，等待的结论作废：${reason}`, at)
    target.status = status
    if (step.board !== null) target.board = step.board
    return null
  }, deliveryGate === null
    ? { beforeCommit: writeRecoveryBook }
    : deliveryGate.optionsOf({ beforeCommit: writeRecoveryBook }))
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
  })
  await cancelClearedReminder({
    context, agent: context?.exec?.agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  const notes = [step.warning, recoveryNote, updated?.docWarning].filter((item) => typeof item === 'string' && item !== '')
  return { status, notes: notes.length === 0 ? null : notes.join('；') }
}

/** One suffix for the board problem and doc warning a refusal still has to say out loud. */
function notesSuffix(notes) {
  return typeof notes === 'string' && notes !== '' ? `；${notes}` : ''
}

/**
 * Refuse a verification that runs against a work tree which moved after the check, and leave one path
 * back. The round and its checklist are void in the same write, so the Lead checks the delivered work
 * again and renders a new round instead of answering a checklist about code that is gone.
 *
 * A comparison that could not be made is refused the other way round: nothing is voided and the Lead is
 * told what to fix first, because "I could not look" is not "the code changed".
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, context, at }`
 * @throws always, with the work-tree problem and the way out
 */
async function refuseMovedTree({ moduleDir, module, slice, sliceId, partId, round, context, at }) {
  const problem = await judgedTreeProblem({ moduleDir, module, slice, context })
  if (problem.kind === null) return
  if (problem.kind === TREE_UNCOMPARABLE) {
    fail(`${sliceId} 这次没法比较工作区快照（${problem.detail}）：这一轮的核实清单在第 ${round} 轮审查里原样留着，没有作废，` +
      '也没有扣任何次数。请先把上面这个问题处理好，再重新调用 review-verify 交同样的结论。')
  }
  const voided = await voidJudgedRound({
    moduleDir, module, slice, sliceId, partId, round, context, at, reason: VERIFY_INVALIDATED_REASON
  })
  fail(`${sliceId} 在核实之前工作区又变了（${problem.detail}）：这一轮的核实清单和第 ${round} 轮审查都作废了。` +
    `重检的办法：让 Tasker 把改动重新交回来，调用 check，然后 review-render 开新的一轮审查，不要再用旧清单交结论${notesSuffix(voided.notes)}`)
}

/**
 * Refuse a step that only continues from the conclusions of a review round when the tree that round
 * judged has provably moved. The handling is the same one `review-verify` uses, so both refusals leave
 * the same state behind and name the same way back.
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, context, at, step, deliveryGate }`;
 *   `step` is the name of the step that was about to run, in the words the Lead reads back
 * @throws when the tree moved, or when the comparison could not be made at all
 */
async function refuseMovedRound({
  moduleDir, module, slice, sliceId, partId, round, context, at, step, deliveryGate = null
}) {
  const problem = await judgedTreeProblem({ moduleDir, module, slice, context })
  if (problem.kind === null) return
  if (problem.kind === TREE_UNCOMPARABLE) {
    fail(`${sliceId} 这次没法比较工作区快照（${problem.detail}）：${step}还没有开始，什么都没改、也没扣次数。` +
      '请先把上面这个问题处理好，再重新调用。')
  }
  const voided = await voidJudgedRound({
    moduleDir, module, slice, sliceId, partId, round, context, at, reason: VERIFY_INVALIDATED_REASON,
    deliveryGate
  })
  fail(`${sliceId} 在${step}之前发现工作区又变了（${problem.detail}）：第 ${round} 轮审查的结论建立在改动前的代码上，` +
    `所以这一轮审查作废了，${step}没有开始，也没有扣任何次数。` +
    `重检的办法：让 Tasker 把改动重新交回来，调用 check，然后 review-render 开新的一轮审查，再从 review-verify 走${notesSuffix(voided.notes)}`)
}

/** The part id at one outline position, including the single-part legacy shape. */
function partIdAt(slice, index) {
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  if (parts.length === 0 && index === 0) return String(slice?.id ?? '')
  const id = parts[index]?.id
  return typeof id === 'string' && id !== '' ? id : ''
}

/**
 * Prove every result file still matches its accepted bytes, including nested historical paths.
 *
 * A result file belongs to this Slice only when it is a real accepted original: a published check, a
 * received review, or a built-in attempt that was really received at its registered destination with a
 * recorded fingerprint. Formal built-in B/C design originals live in the same results directory and are
 * owned by their received designer attempt, so they do not look like an unknown hand-written file. An
 * unknown file or a rewritten original still refuses the recovery.
 */
async function recoveryDeliveryEvidenceOf(slice, moduleDir, sliceId, resultPath) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const resultsDir = resultsDirOf(moduleDir, sliceId)
  const known = new Map()
  const remember = (filePath, fingerprint) => {
    if (typeof filePath !== 'string' || filePath === '' || typeof fingerprint !== 'string') return
    if (fingerprint === '') return
    const key = pathKey(filePath)
    const values = known.get(key) ?? new Set()
    values.add(fingerprint.slice(0, 12))
    known.set(key, values)
  }
  for (const entry of checks) remember(entry?.resultPath, entry?.resultSha256)
  for (const entry of reviews) remember(entry?.resultPath, entry?.resultSha12)
  for (const attempt of attempts) {
    if (!isPlainObject(attempt) || String(attempt.sliceId ?? '') !== String(sliceId ?? '')) continue
    if (String(attempt.channel ?? 'builtin') === 'external') continue
    if (String(attempt.status ?? '') !== 'received') continue
    const result = isPlainObject(attempt.result) ? attempt.result : null
    if (result === null) continue
    const artifactPath = typeof attempt.artifactPath === 'string' ? attempt.artifactPath : ''
    const resultFile = typeof result.path === 'string' ? result.path : ''
    if (artifactPath === '' || resultFile === '') continue
    // Ownership and destination: the accepted bytes must be the file the server registered for this
    // attempt, inside this Slice's own results directory, never an outside or renamed copy.
    if (pathKey(artifactPath) !== pathKey(resultFile)) continue
    if (!isInside(resultFile, resultsDir)) continue
    const full = typeof result.sha256 === 'string' ? result.sha256.toLowerCase() : ''
    const short = typeof result.sha12 === 'string' ? result.sha12.toLowerCase() : ''
    remember(resultFile, full !== '' ? full : short)
  }
  const fingerprints = new Map()
  const inspect = async (filePath) => {
    const bytes = await readFile(filePath)
    const fingerprint = sha256Of(bytes).slice(0, 12)
    const expected = known.get(pathKey(filePath))
    if (expected === undefined || !expected.has(fingerprint)) {
      fail(`${String(slice?.id)} 当前段可能有未收或已改写的交付 ${filePath}；先核对它属于哪次派发，不能恢复`)
    }
    fingerprints.set(pathKey(filePath), fingerprint)
  }
  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const candidate = join(directory, entry.name)
      if (entry.isSymbolicLink()) fail(`${String(slice?.id)} 的交付目录里有链接 ${candidate}，无法确认内容归属，不能恢复`)
      if (entry.isDirectory()) {
        await walk(candidate)
      } else if (entry.name.toLowerCase().endsWith('.json')) {
        if (!entry.isFile()) fail(`${String(slice?.id)} 的交付位置 ${candidate} 不是普通文件，不能恢复`)
        await inspect(candidate)
      }
    }
  }
  await walk(resultsDirOf(moduleDir, sliceId)).catch((error) => {
    if (error?.code === 'ENOENT') return
    throw error
  })
  const resultSha12 = fingerprints.get(pathKey(resultPath)) ?? ''
  if (resultSha12 === '') return { resultSha12: '', resultValueSha256: '' }
  const previous = checks.find((entry) => typeof entry?.resultPath === 'string'
    && pathKey(entry.resultPath) === pathKey(resultPath)
    && typeof entry?.resultSha256 === 'string' && entry.resultSha256.startsWith(resultSha12))
  if (previous === undefined) {
    fail(`${String(slice?.id)} 当前段可能已经有未收交付 ${resultPath}；先核对它属于哪次派发，不能恢复`)
  }
  return {
    resultSha12,
    resultValueSha256: typeof previous?.resultValueSha256 === 'string' ? previous.resultValueSha256 : ''
  }
}

/** Rebuild the exact pending checklist of a recovered review, including provable legacy closures. */
function recoveryVerifyIds(module, slice, review, previousIndex) {
  const partId = partIdAt(slice, previousIndex)
  const round = review.round
  const prospective = { ...slice, currentPart: previousIndex }
  let candidates
  const storedVerify = isPlainObject(slice?.verify) && slice.verify.part === partId && slice.verify.round === round
    && Array.isArray(slice.verify.issueIds) ? slice.verify.issueIds : null
  const recordedIds = Array.isArray(review?.verifyIssueIds) ? review.verifyIssueIds : storedVerify
  if (recordedIds !== null) {
    if (recordedIds.some((id) => typeof id !== 'string' || id.trim() === '')
      || new Set(recordedIds).size !== recordedIds.length) {
      fail('上一段审查记下的待核实清单有空白或重复编号，不能恢复')
    }
    candidates = [...recordedIds]
  } else {
    const next = decideNext(prospective, {
      budget: budgetOf(prospective, {}, partId), round, ignoreContract: true
    })
    candidates = next.next === 'verify' ? next.verifyList.map((issue) => issue.id) : []
    for (const issue of Array.isArray(slice?.issues) ? slice.issues : []) {
      if (issue?.part === partId && issue?.round === round) candidates.push(issue.id)
    }
  }
  candidates = [...new Set(candidates)]
  const repaired = repairLegacyAutoClosures(module, prospective, partId, round, candidates)
  const repairedIds = new Set(repaired.reopenedIds)
  const byId = new Map(repaired.issues.map((issue) => [issue?.id, issue]))
  const recorded = new Set(recordedVerdictsOf(repaired.issues, partId, round).map((item) => item.id))
  const newFlow = isConvergent(slice)
  return candidates.filter((id) => {
    if (recorded.has(id)) return false
    const issue = byId.get(id)
    // A new-protocol review already recorded the exact verify list of the round; keeping it is what
    // lets the recovery reopen that list, even when an item is ordinary (yellow) but severe by risk.
    // The legacy severity rules only decide the fallback path of a record that never named its list.
    if (newFlow) {
      return issue !== undefined && issue?.status !== 'closed'
        && (issue?.part === partId || issue?.part === null || issue?.part === undefined)
    }
    return repairedIds.has(id) || (isBlockerIssue(issue)
      && (issue?.part === partId || issue?.part === null || issue?.part === undefined))
  })
}

/**
 * Write one fresh implementation book for a recovery. A same-part controlled reissue passes
 * `controlled: true` and the server-issued recovery task id, so the book is a new controlled issuance
 * (its own path, issuance stamp and fingerprint) and never overwrites the old implementation book.
 */
async function writeRecoveryImplementationBook({
  moduleDir, module, slice, sliceId, partId, part, recovery, resultPath, context,
  controlled = false, implTaskId = null
}) {
  const taskBookPath = join(tasksDirOf(moduleDir, sliceId), `${partId}-recovery-${recovery.recoveryId}-impl.md`)
  let minimumGuidance = ''
  if (isTeamDelivery(slice)) {
    const deliveryPolicy = deliveryPolicyOf(slice)
    const assessed = assessDeliveryGuidanceFor({
      context,
      module,
      slice,
      moduleDir,
      stage: 'recovery',
      part,
      round: null,
      policyId: String(deliveryPolicy?.policyId ?? ''),
      policyRisk: deliveryPolicy?.risk,
      impactRisk: '',
      scope: Array.isArray(slice?.scope) ? slice.scope : [],
      authorizationDigest: guidanceAuthorizationDigestOf(deliveryPolicy?.authorization),
      overBudget: deliveryOverBudgetFactOf(slice)
    })
    if (!assessed.ok) fail(deliveryGuidanceProblemOf(assessed, { action: 'review-recover', sliceId }))
    minimumGuidance = assessed.text
  }
  const prompt = taskerPrompt({
    module,
    slice,
    moduleDir,
    sliceDir: sliceDirOf(moduleDir, sliceId),
    implTaskId,
    addedDecisions: [],
    userQuote: recovery.userQuote,
    asOf: module?.contract?.asOf ?? null,
    resultPath,
    part,
    codeExtensions: codeExtensionsOf(context.config),
    pluginRoot: context.pluginRoot,
    profiles: effectiveCodeProfiles(context.config),
    files: Array.isArray(slice?.scope) ? slice.scope : [],
    minimumGuidance,
    controlled
  })
  return writeTaskBook(taskBookPath, prompt, { controlled })
}

/** The last review that really delivered a result, or null when the old record cannot prove one. */
function ingestedRecoveryReviewOf(slice, partId) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index]
    if (review?.part !== partId || !isLiveReview(review) || review?.skipped === true) continue
    if (typeof review?.ingestedAt !== 'string' || review.ingestedAt === '') continue
    if (typeof review?.resultPath !== 'string' || review.resultPath === '') continue
    if (!Number.isInteger(review?.round) || !Number.isInteger(review?.check)) continue
    return { review, index }
  }
  return null
}

/**
 * Recognise a same-part re-check that superseded the skipped verification and point to a same-part
 * re-review without advancing to the next part or erasing the old unresolved list.
 *
 * A parked skip can no longer resume its old verification once the part was checked again: the old
 * verify groups, old review and open issues are kept as unresolved history, `pendingNextPart` is cleared
 * (if it is still there), and the caller is told to open the next review round on the new check. The
 * same tree check as recovery guards the redirect. Returns null when this is not that state, so the
 * caller keeps its existing refusal.
 * @param options - `{ moduleDir, current, slice, sliceId, context, at, pending }`
 * @returns the redirect result, or null
 */
async function samePartRecheckRedirectOf({
  moduleDir, current, slice, sliceId, context, at, pending = null
}) {
  if (!isTeamDelivery(slice)) return null
  // An active same-part controlled reissue is the recovery this redirect belongs to; the adjacent-part
  // and manual recoveries keep their old refusal so an in-progress recovery is never redirected away.
  if (isPlainObject(slice.reviewRecovery) && slice.reviewRecovery.mode !== SAME_PART_RECHECK_MODE) return null
  if (slice.status !== 'checked' && slice.status !== 'review-ready') return null
  if (pending === null && isPlainObject(slice.pendingNextPart)) return null
  if (pending !== null && (pending.stage !== 'verify' || pending.recovered === true)) return null
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const index = Number.isInteger(slice.currentPart) ? slice.currentPart : -1
  const partId = partIdAt(slice, index)
  if (index < 0 || index >= parts.length || partId === '') return null
  if (pending !== null && String(pending.part ?? '') !== partId) return null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null || lastCheck.passed !== true) return null
  if (lastCheck.part !== undefined && lastCheck.part !== null && String(lastCheck.part) !== partId) return null
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const partReviews = reviews.filter((review) => (
    review?.part === partId && isLiveReview(review) && review?.ingestedAt != null
  ))
  const review = partReviews.reduce((best, item) => (
    best === null || (Number.isInteger(item?.round) ? item.round : -1)
      > (Number.isInteger(best?.round) ? best.round : -1) ? item : best
  ), null)
  if (review === null || !Number.isInteger(review.round)) return null
  if (lastCheck.n === review.check && String(lastCheck.commit ?? '') === String(review.commit ?? '')) return null
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  if (verify === null || verify.part !== partId || verify.round !== review.round
    || !Array.isArray(verify.issueIds)) return null
  const nextIndex = index + 1
  if (nextIndex >= parts.length) return null
  const nextPartId = partIdAt(slice, nextIndex)
  if (checks.some((entry) => entry?.part === nextPartId)
    || reviews.some((entry) => entry?.part === nextPartId)) return null
  // The new check really has to be the current frozen candidate for this policy; a stale candidate must
  // not be used to open a review round.
  const deliveryProblem = reviewRenderDeliveryProblemOf({ module: current, slice, check: lastCheck })
  if (deliveryProblem !== '') fail(deliveryProblem)
  try {
    await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  } catch (error) {
    if (error?.code === TREE_MOVED_CODE) {
      fail(`${sliceId} 本段检查之后工作区又变了，原待核实清单不能直接恢复；先重新 check（或放弃这一片）`)
    }
    fail(`${sliceId} 现在确认不了工作区是否仍是本段检查时的版本（${reasonOf(error)}）；状态没有改`)
  }
  let updated = null
  if (pending !== null) {
    // Dropping a stale skip marker is a business write on a controlled delivery; ask the same grant the
    // recovery below asks, and pass it to the write's last synchronous interval.
    let deliveryGate = null
    if (formalDeliveryOn(context)) {
      const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
      if (businessGrant.problem !== '') fail(businessGrant.problem)
      deliveryGate = businessGrant.gate
    }
    updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      delete target.pendingNextPart
      if (target.reviewRecovery?.readyToContinue === true) target.reviewRecovery.readyToContinue = false
      return null
    }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
  }
  const nextRound = (Number.isInteger(review.round) ? review.round : 0) + 1
  const kept = verify.issueIds.length > 0 ? verify.issueIds.join('、') : '（原清单为空）'
  const lines = [
    `${sliceId} 已在同一段 ${partId} 重新检查（第 ${String(lastCheck.n)} 次检查取代了原审查依据的第 ${String(review.check)} 次）。`,
    '没有进入下一段，原审查、旧核实清单和其中未收口的问题都保留在记录里，不会被抹掉或当成通过。',
    `下一步调用 review-render 在本段重审（第 ${nextRound} 轮）；审查要逐条回答上一轮问题（${kept}），重审结果仍按分级与既有门禁判断。`
  ]
  return {
    ok: true,
    action: 'review-recover',
    sliceId,
    recoveredPart: partId,
    round: nextRound,
    status: 'checked',
    next: 'review-render',
    recheck: true,
    handoff: null,
    text: withDocWarning(lines.join('\n'), updated?.docWarning ?? current?.docWarning ?? '')
  }
}

/**
 * Discard a recovery task book that was written for a state write which then failed, unless the
 * published module already names it. Only the fresh path of this call is ever touched.
 */
async function discardUnpublishedRecoveryBookOf(moduleDir, bookPath) {
  try {
    const module = await readModule(moduleDir)
    const referenced = (Array.isArray(module?.slices) ? module.slices : []).some((item) => {
      const records = [
        item?.reviewRecovery,
        ...(Array.isArray(item?.reviewRecoveries) ? item.reviewRecoveries : [])
      ]
      return records.some((entry) => isPlainObject(entry)
        && gradingTextOf(entry.recoveryTaskBookPath) === gradingTextOf(bookPath))
    })
    if (!referenced) await rm(bookPath, { force: true })
  } catch {
    // A cleanup failure must not replace the refusal the write really produced; the orphan book is unreferenced.
  }
}

/**
 * Open the controlled same-part reissue for a parked verification whose work tree moved.
 *
 * The original part keeps its review, unresolved list, issues, attempts and budget. What changes is only
 * the way to deliver the changed original part again: one fresh controlled task book is issued for a new
 * recovery task id, the Slice goes back to `implementing` on the same part, and one new controlled
 * attempt must be registered against exactly that stage/book/task/role before the normal check and
 * review entries continue. Nothing here spends a dispatch or writes the old book.
 * @param options - `{ moduleDir, current, slice, sliceId, userQuote, context, agent, at, parked, review,
 *   partId, verify }`
 * @returns the review-recover result that hands the new controlled book to the Lead
 */
async function reissueParkedSamePartOf({
  moduleDir, current, slice, sliceId, userQuote, context, agent, at, parked, review, partId, verify,
  taskGuidance = undefined
}) {
  if (!isFormalBuiltinSlice(slice)) {
    fail(`${sliceId} 本段检查之后工作区又变了，原待核实清单不能直接恢复；先重新 check（或放弃这一片）`)
  }
  const controlProblem = builtinDispatchProblemOf(slice, context)
  if (controlProblem !== '') fail(controlProblem)
  // The controlled reissue is a business write: the same real caller and current grant as every other
  // formal delivery write are asked before anything is written, and the gate is handed to the write.
  const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
  if (businessGrant.problem !== '') fail(businessGrant.problem)
  // The adopted formal design body is part of the signed hand-over: a replaced or missing design.md
  // would let the re-delivery be steered by another document. Check it here and again under the lock.
  await verifiedRecoveredDesignBodyOf({ slice, moduleDir, sliceId })
  const activeSkip = skipRulesOf(current).find((rule) => rule?.active !== false
    && (rule?.scope !== 'once' || rule?.consumedAt === null || rule?.consumedAt === undefined)
    && (typeof rule?.sliceId !== 'string' || rule.sliceId === '' || rule.sliceId === sliceId))
  if (activeSkip !== undefined) {
    fail(`${sliceId} 还有生效的跳过规则 ${String(activeSkip.id ?? activeSkip.stage)}；先按用户授权 unskip，再补办原段`)
  }
  // Downstream protection: a Slice another Slice already builds on must not be handed back for
  // re-delivery. The rework would land in the downstream baseline without anyone noticing, so the
  // reissue stops here instead of signing a second book for the same part.
  const startedDownstream = startedDownstreamSlices(current, sliceId)
  if (startedDownstream.length > 0) {
    fail(`${sliceId} 的下游 ${startedDownstream.map((item) => String(item?.id ?? '')).filter((id) => id !== '').join('、')} 已经开工：`
      + '补办原段会把这片的改动混进它们的基线，不能补办；请把这次返工作为新的 Slice，或先和用户商量')
  }
  // A watched dispatch of another step cannot be silently replaced by this reissue.
  const watch = dispatchWatchOf(slice)
  if (slice.dispatchWatch !== null && slice.dispatchWatch !== undefined && watch === null) {
    fail(`${sliceId} 的在途派发记录无法读取，证据不清，不能补办原段`)
  }
  if (watch !== null && (watch.role !== 'tasker' || watch.part !== partId || watch.round !== null)) {
    fail(`${sliceId} 的在途派发与当前段对不上，证据不清，不能补办原段`)
  }
  // Exit proof: every possible writer of the write area has to have stopped before the old part is
  // handed to another controlled child. A merely closed/finished attempt is not an exit proof.
  const stop = await writerStopCheckOf({
    module: current,
    moduleDir,
    sliceId,
    hostEvidence: context?.deliveryWriteEvidence,
    now: at,
    ...(await writerGateSeamOf(context, { moduleDir, module: current, slice, sliceId, phase: 'redispatch' }))
  })
  if (stop.ok !== true) {
    const why = Array.isArray(stop.problems) && stop.problems.length > 0
      ? stop.problems.join('；')
      : '可信宿主没有证明旧写者都已经停写'
    fail(`${sliceId} 现在不能补办原段：${why}${stop.notCovered ? `；${stop.notCovered}` : ''}；`
      + '先确认旧写者及后续进程都已退出，再调用 review-recover')
  }
  // Budget protection: no unresolved attempt may be stacked behind the reissue, and the frozen policy
  // must still have an unspent dispatch slot for the one new controlled attempt.
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const openAttempts = attempts.filter((item) => ['reserved', 'running', 'unknown']
    .includes(String(item?.status ?? '')))
  if (openAttempts.length > 0) {
    const ids = openAttempts.map((item) => gradingTextOf(item?.attemptId)).filter((id) => id !== '')
    fail(`${sliceId} 还有未收口或未证实未启动的交付尝试${ids.length > 0 ? ` ${ids.join('、')}` : ''}：`
      + '先收件、取消或核对停写，不能直接补办新派发')
  }
  const budget = attemptBudgetOf(slice)
  if (budget.left < 1) {
    fail(`${sliceId} 的派发额度已经用完（上限 ${budget.limit} 次，已预占或已耗 ${budget.used} 次）：`
      + '不能绕过额度补办原段，先请用户加额度或调整政策')
  }
  // Originals: every accepted result file still matches its fingerprint, and the old implementation
  // original is the one the first check really took; a missing or rewritten old original stops here.
  const oldAttempt = [...attempts].reverse().find((item) => item?.role === 'tasker'
    && item?.stage === 'implementation' && String(item?.part ?? '') === partId
    && item?.status === 'received' && typeof item?.result?.path === 'string' && item.result.path !== '')
    ?? null
  const resultPath = oldAttempt === null ? defaultResultPathOf(moduleDir, sliceId) : oldAttempt.result.path
  let evidence
  try {
    evidence = await recoveryDeliveryEvidenceOf(slice, moduleDir, sliceId, resultPath)
  } catch (error) {
    if (String(error?.message ?? '').startsWith(PREFIX)) throw error
    fail(`${sliceId} 的原段交付原件读不出来，不能证明旧交付未被改写（${reasonOf(error)}）`)
  }
  if (oldAttempt !== null) {
    const recordedSha = String(oldAttempt.result?.sha256 ?? '').toLowerCase()
    if (evidence.resultSha12 === '' || (recordedSha !== '' && !recordedSha.startsWith(evidence.resultSha12))) {
      fail(`${sliceId} 原段交付原件 ${resultPath} 读不到或指纹对不上，不能按旧记录补办`)
    }
  }
  // The executor record is part of the original delivery identity; an absent or unnamed one cannot say
  // whom the changed part is being handed back to.
  const executor = isPlainObject(slice?.activeExecutor) ? slice.activeExecutor : null
  if (executor === null || gradingTextOf(executor.name) === '') {
    fail(`${sliceId} 没有记录原段执行者（activeExecutor），不能确认这次受控补办交给谁；先核对记录`)
  }
  const oldImplBookSha12 = await taskBookSha12Of(implTaskBookPathOf(moduleDir, sliceId))
  // The book the next delivery replaces is the one the last received implementation attempt actually
  // answered (an earlier reissue's book on a second pass), falling back to the original impl book. A
  // book that is still the valid one of this very step - the live reissue marker of an earlier
  // controlled reissue - is named first: that is what stops the earlier book from answering this one,
  // so exactly one book of this step stays registrable.
  const liveMarker = isPlainObject(slice?.deliveryV2?.taskBookReissue) ? slice.deliveryV2.taskBookReissue : null
  const liveMarkerSha12 = liveMarker !== null && gradingTextOf(liveMarker.stage) === 'implementation'
    && gradingTextOf(liveMarker.part) === partId && (liveMarker.round ?? null) === null
    ? gradingTextOf(liveMarker.taskBookSha12)
    : ''
  const revokedTaskBookSha12 = liveMarkerSha12 || gradingTextOf(oldAttempt?.taskBookSha12) || oldImplBookSha12
  if (revokedTaskBookSha12 === '') {
    fail(`${sliceId} 读不到旧实现任务书的指纹，不能确认旧派发已经撤回`)
  }
  const recoveryId = randomUUID()
  const recoveryTaskId = `${partId}-recheck-${recoveryId.slice(0, 8)}`
  // The controlled reissue hands the original part to a new controlled child under a fresh trusted
  // executor name. The previous executor name (still on the Slice for the old delivery) never stands in
  // for it; the name is issued with this book and bound to the attempt that really takes it.
  const previousExecutorName = gradingTextOf(slice?.activeExecutor?.name)
  let executorName = formalRecoveryExecutorNameOf({ slice, sliceId, context, token: `recheck${recoveryId.slice(0, 8)}` })
  if (executorName === previousExecutorName || executorName === 'lead' || !/^[a-z][a-z0-9-]{0,31}$/.test(executorName)) {
    executorName = formalRecoveryExecutorNameOf({ slice, sliceId, context, token: `rc2${recoveryId.slice(0, 9)}` })
  }
  if (executorName === '' || executorName === 'lead' || !/^[a-z][a-z0-9-]{0,31}$/.test(executorName)
    || executorName === previousExecutorName) {
    fail(`${sliceId} 这次补办没有生成出新的受信执行者名字：没有写新任务书、没有改重签记录`)
  }
  const executorHint = dispatchHint({
    config: context.config, role: 'task', name: executorName, tools: context.tools, agent
  })
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const partIndex = Number.isInteger(slice.currentPart) ? slice.currentPart : -1
  const part = parts[partIndex] ?? { id: partId, text: '', doneCommit: null }
  const recovery = {
    recoveryId,
    fromPart: partId,
    part: partId,
    round: review.round,
    check: review.check,
    mode: SAME_PART_RECHECK_MODE,
    readyToContinue: false,
    userQuote,
    at,
    taskId: recoveryTaskId,
    executorName,
    revokedDispatch: isPlainObject(slice.dispatchWatch) ? { ...slice.dispatchWatch } : null,
    revokedTaskBookSha12,
    resultPath,
    resultSha12: evidence.resultSha12,
    resultValueSha256: evidence.resultValueSha256
  }
  const prospective = { ...slice, currentPart: partIndex }
  if (taskGuidance !== undefined) {
    await approveTaskGuidanceOf({
      taskGuidance, context, agent, current, slice, moduleDir, sliceId,
      partId, stage: 'recovery', round: null, actionName: 'review-recover'
    })
  }
  const book = await writeRecoveryImplementationBook({
    moduleDir,
    module: current,
    slice: prospective,
    sliceId,
    partId,
    part,
    recovery,
    resultPath,
    context,
    controlled: true,
    implTaskId: recoveryTaskId
  })
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  let updated
  const beforeCommit = async (draft) => {
    const target = findSlice(draft, sliceId)
    await recoveryDeliveryEvidenceOf(target, moduleDir, sliceId, resultPath)
    await verifiedRecoveredDesignBodyOf({ slice: target, moduleDir, sliceId })
  }
  /**
   * The last look before the new book is published, asked on the locked source record and again before
   * every retry: the originals, the adopted design body, the downstream, the attempts, the allowance
   * and the executor this reissue was judged on must still be what they were when the book was signed.
   * @param source - the locked pre-write document
   * @param when - what the call was doing
   */
  const assertReissueStillCurrent = async (source, when) => {
    if (!isPlainObject(source) || !Array.isArray(source.slices)) {
      fail(`${sliceId} 锁内源记录不可用（${when}），不能补办原段；这次没有改任何状态`)
    }
    const sourceSlice = source.slices.find((item) => item?.id === sliceId)
    if (!isPlainObject(sourceSlice)) {
      fail(`${sliceId} 锁内源记录里找不到要补办的片（${when}）；这次没有改任何状态`)
    }
    const started = startedDownstreamSlices(source, sliceId)
    if (started.length > 0) {
      fail(`${sliceId} 的下游 ${started.map((item) => String(item?.id ?? '')).filter((id) => id !== '').join('、')}`
        + ` 在补办期间已经开工（${when}）：这次没有登记恢复，也没有签发第二次任务书`)
    }
    const sourceAttempts = Array.isArray(sourceSlice?.deliveryV2?.attempts) ? sourceSlice.deliveryV2.attempts : []
    const sourceOpen = sourceAttempts.filter((item) => ['reserved', 'running', 'unknown']
      .includes(String(item?.status ?? '')))
    if (sourceOpen.length > 0) {
      fail(`${sliceId} 在补办期间出现了未收口或未证实未启动的交付尝试（${when}）：`
        + '这次没有登记恢复，也没有签发第二次任务书')
    }
    if (attemptBudgetOf(sourceSlice).left < 1) {
      fail(`${sliceId} 的派发额度在补办期间用完了（${when}）：这次没有登记恢复，也没有签发第二次任务书`)
    }
    if (gradingTextOf(sourceSlice?.activeExecutor?.name) !== previousExecutorName) {
      fail(`${sliceId} 的原段执行者在补办期间变了（${when}）：这次没有登记恢复，也没有签发第二次任务书`)
    }
    await recoveryDeliveryEvidenceOf(sourceSlice, moduleDir, sliceId, resultPath)
    await verifiedRecoveredDesignBodyOf({ slice: sourceSlice, moduleDir, sliceId })
  }
  const mutateReissue = (draft) => {
    const target = findSlice(draft, sliceId)
    if (target.currentPart !== slice.currentPart || usageKey(target) !== partId) {
      fail(`${sliceId} 的段在补办期间变了，这次没有登记恢复，也没有签发第二次任务书`)
    }
    if (isPlainObject(target.reviewRecovery)) {
      if (target.reviewRecovery.mode !== SAME_PART_RECHECK_MODE) {
        fail(`${sliceId} 已经有一次恢复在补办，先把这次交付或检查做完`)
      }
    }
    if (!isPlainObject(target.pendingNextPart) || target.pendingNextPart.stage !== 'verify'
      || String(target.pendingNextPart.part ?? '') !== partId) {
      fail(`${sliceId} 的待换段标记在补办期间变了，这次不能签发新任务书`)
    }
    const record = {
      ...recovery,
      recoveryTaskBookPath: book.path,
      recoveryTaskBookSha12: book.sha12
    }
    target.reviewRecovery = record
    target.reviewRecoveries = [
      ...(Array.isArray(target.reviewRecoveries) ? target.reviewRecoveries : []),
      record
    ]
    // One latest valid book, one task number and one trusted executor name: the controlled reissue is
    // also the live reissue obligation of this step, so the normal reissue registration/executor gates
    // and this recovery's own gate read the very same issued book, task and name. A later re-sign (from
    // a range extension or risk raise during the recheck) supersedes this marker and the recovery record
    // together; the older books stay on disk as history and are no longer registrable.
    const livePolicy = deliveryPolicyOf(target)
    const liveChecks = Array.isArray(target.checks) ? target.checks : []
    const latestCheckN = liveChecks.length > 0
      ? (Number.isInteger(liveChecks[liveChecks.length - 1]?.n) ? liveChecks[liveChecks.length - 1].n : liveChecks.length)
      : 0
    target.deliveryV2 = {
      ...(target.deliveryV2 ?? {}),
      taskBookReissue: {
        policyId: gradingTextOf(livePolicy?.policyId),
        risk: gradingTextOf(livePolicy?.risk),
        stage: 'implementation',
        part: partId,
        round: null,
        taskBookPath: book.path,
        taskBookSha12: book.sha12,
        missing: [],
        required: true,
        checkN: latestCheckN,
        at,
        executorName,
        executorAttemptId: '',
        executorAfterAttemptId: '',
        executorGeneration: 1
      }
    }
    target.activeExecutor = { name: executorName, part: partId, round: null }
    delete target.pendingNextPart
    if (isPlainObject(target.dispatchWatch) && target.dispatchWatch.role === 'tasker') {
      clearDispatchWatch(target, { role: 'tasker' })
    }
    // Same part, same verification record, same review and issues: only the way to re-deliver changes.
    target.status = 'implementing'
    target.blockedReason = null
    return null
  }
  try {
    const write = interruptedWriteOf({
      signal: context.exec?.signal ?? null,
      gate: businessGrant.gate,
      mutate: mutateReissue,
      options: {
        beforeCommit,
        beforeSelect: async (selection = {}) => {
          await assertReissueStillCurrent(selection?.original ?? null, '发布择稿前')
        }
      }
    })
    updated = await updateModule(moduleDir, current.revision, write.mutate, write.options)
  } catch (error) {
    await discardUnpublishedRecoveryBookOf(moduleDir, book.path)
    throw error
  }
  await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  const verifyIds = Array.isArray(verify?.issueIds) ? verify.issueIds : []
  const lines = [
    `${sliceId} 在 ${partId} 的核实按用户要求跳过并挂起后，工作区又变了：原待核实清单不能直接恢复，`
      + '但原段未决、原审查、旧交付和已用额度都保留。',
    `已为原段 ${partId} 受控补办一份新任务书：${book.path}（指纹 ${book.sha12}）；没有进入下一段，也没有改动旧任务书或旧原件。`,
    `这次补办签发的受信执行者名字是 ${executorName}；旧的执行者名字不能用来登记或派发这一次。`,
    `下一步：调用 delivery-attempt（op=register）登记这次受控派发，taskId 用 ${recoveryTaskId}，`
      + `stage=implementation，part=${partId}，role=tasker，taskBookPath/taskBookSha12 用上面这一份；`
      + '之后按登记返回的 dispatchMessage 派发、收件，再调用 check。只收这一份新书，旧书、旧交付和手写恢复文件都不收。',
    `原待核实清单：${verifyIds.length > 0 ? verifyIds.join('、') : '（空）'}；重审未解决前不会当成通过。`
  ]
  return {
    ok: true,
    action: 'review-recover',
    sliceId,
    fromPart: partId,
    recoveredPart: partId,
    round: review.round,
    status: 'implementing',
    next: 'check',
    recheck: true,
    reissued: true,
    recoveryId,
    taskId: recoveryTaskId,
    executorName,
    dispatchHint: executorHint,
    taskBookPath: book.path,
    sha12: book.sha12,
    verifyIds,
    handoff: null,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/**
 * Resume the parked verification of a part whose skip was stopped before the next part switch.
 *
 * The part's review, check and verification record are all still the last ones on the Slice; the skip
 * only parked `pendingNextPart`. Recovery clears that marker and puts the Slice back into `verifying`
 * with the preserved groups/evidence version, so the user can close the unresolved items with the
 * normal `review-verify`; no work-tree change, dispatch or part switch happens here.
 * @param options - `{ moduleDir, current, slice, sliceId, userQuote, context, agent, at, parked }`
 * @returns the action result
 */
async function recoverParkedVerify({ moduleDir, current, slice, sliceId, userQuote, context, agent, at, parked, taskGuidance = undefined }) {
  const activeRecovery = isPlainObject(slice.reviewRecovery) ? slice.reviewRecovery : null
  if (activeRecovery !== null && activeRecovery.mode !== SAME_PART_RECHECK_MODE) {
    fail(`${sliceId} 已经有一次恢复在补办，先把这次核实或检查做完`)
  }
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const index = Number.isInteger(slice.currentPart) ? slice.currentPart : -1
  const partId = partIdAt(slice, index)
  if (index < 0 || index >= parts.length || partId === '' || partId !== String(parked.part ?? '')) {
    fail(`${sliceId} 的待换段标记和当前段对不上，不能把这次跳过恢复成核实`)
  }
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const found = ingestedRecoveryReviewOf(slice, partId)
  if (found === null || found.index !== reviews.length - 1) {
    fail(`${sliceId} 找不到本段最后一份已收的有效审查，或之后已有别的审查；不能恢复`)
  }
  const review = found.review
  const reviewSha12 = await fileSha12Of(review.resultPath)
  if (reviewSha12 === '' || (typeof review.resultSha12 === 'string' && review.resultSha12 !== ''
    && review.resultSha12 !== reviewSha12)) {
    fail(`${sliceId} 的本段原审查结果读不到或指纹对不上，不能凭状态记录恢复`)
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null || lastCheck.n !== review.check || review.commit !== lastCheck.commit) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 review-recover 走同段重检分支，不写恢复实现任务书：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    const recheck = await samePartRecheckRedirectOf({
      moduleDir, current, slice, sliceId, context, at, pending: parked
    })
    if (recheck !== null) return recheck
    fail(`${sliceId} 的本段审查和最后检查对不上，或之后已有检查；不能恢复`)
  }
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  if (verify === null || verify.part !== partId || verify.round !== review.round
    || !Array.isArray(verify.issueIds)) {
    fail(`${sliceId} 没有保留本段待核实的清单，不能恢复`)
  }
  const nextIndex = index + 1
  if (nextIndex >= parts.length) fail(`${sliceId} 后面没有下一段，不需要返回本段核实`)
  const nextPartId = partIdAt(slice, nextIndex)
  if (checks.some((entry) => entry?.part === nextPartId)
    || reviews.some((entry) => entry?.part === nextPartId)) {
    fail(`${sliceId} 下一段已经有检查或审查记录，不能返回本段核实`)
  }
  const skipped = (Array.isArray(slice.skippedStages) ? slice.skippedStages : []).filter((entry) => {
    if (entry?.stage !== 'verify') return false
    if (entry?.toStatus !== 'checked' && entry?.toStatus !== 'review-ready') return false
    return (entry?.action === 'skip' || entry?.action === 'advance') && entry?.fromStatus === 'verifying'
      && String(entry?.at ?? '') >= String(review.ingestedAt ?? '')
  })
  if (skipped.length === 0) fail(`${sliceId} 找不到这次核实被跳过的记录，不能恢复`)
  try {
    await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  } catch (error) {
    if (error?.code === TREE_MOVED_CODE) {
      return reissueParkedSamePartOf({
        moduleDir, current, slice, sliceId, userQuote, context, agent, at, parked, review, partId, verify,
        taskGuidance
      })
    }
    fail(`${sliceId} 现在确认不了工作区是否仍是本段检查时的版本（${reasonOf(error)}）；状态没有改`)
  }
  if (taskGuidance !== undefined) {
    fail(`${sliceId} 这次 review-recover 工作区未变，只恢复原核实清单，不写恢复实现任务书：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  // Resuming a skipped verification is a business write on a controlled delivery: the same real caller
  // and current grant the verification actions ask for are required here, and the gate is also passed
  // into the state write's final synchronous interval.
  let deliveryGate = null
  if (isTeamDelivery(slice) && formalDeliveryOn(context)) {
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    deliveryGate = businessGrant.gate
  }
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    delete target.pendingNextPart
    target.status = 'verifying'
    target.blockedReason = null
    return null
  }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  return {
    ok: true,
    action: 'review-recover',
    sliceId,
    recoveredPart: partId,
    round: Number.isInteger(verify.round) ? verify.round : review.round,
    status: 'verifying',
    next: 'review-verify',
    handoff: null,
    text: withDocWarning([
      `${sliceId} 已取消待换段，回到 ${partId} 第 ${String(verify.round ?? review.round)} 轮的核实；没有改工作区，也没有进入下一段。`,
      `原待核实清单保留：${verify.issueIds.join('、') || '（空）'}。下一步调用 review-verify 按原清单收口（未决项不会因此变成通过）。`,
      '只有本段核实收口，或再次明确跳过且不再留下未决项，才会进入下一段。'
    ].join('\n'), updated.docWarning)
  }
}

/**
 * The grouping and evidence identity a same-tree recovery must restore from the round's original records.
 *
 * The preserved verification keeps the groups the choices wrote (including their decisions); the
 * receipt's frozen grading is the fallback when the verification record was cleared. Decisions already
 * in the formal ledger are re-attached when the grouping came from the fallback, so a recovered round
 * can replay its recorded batch and accept the remaining groups. A round whose generation or evidence
 * version is missing, or whose stored verification disagrees with the receipt's grading, is refused
 * instead of being restored as current: an expired grouping must not be relabelled as valid.
 * @param options - `{ slice, review, partId, round }`; `slice` has the previous part active
 * @returns `{ generation, evidenceVersion, groups }`, or null when the round recorded no grouping
 */
function recoveryGradedBindingOf({ slice, review, partId, round }) {
  if (!isTeamDelivery(slice)) return null
  const sliceId = gradingTextOf(slice?.id)
  const storedVerify = isPlainObject(slice?.verify) && gradingTextOf(slice.verify.part) === partId
    && slice.verify.round === round && Array.isArray(slice.verify.groups) ? slice.verify : null
  const grading = isPlainObject(review?.grading) && gradingTextOf(review.grading.part) === partId
    && review.grading.round === round && Array.isArray(review.grading.groups) ? review.grading : null
  const source = storedVerify !== null ? storedVerify : grading
  if (source === null) return null
  const generation = Number.isInteger(storedVerify?.generation)
    ? storedVerify.generation
    : (Number.isInteger(grading?.generation) ? grading.generation : null)
  const evidenceVersion = gradingTextOf(storedVerify?.evidenceVersion) || gradingTextOf(grading?.evidenceVersion)
  if (generation === null || evidenceVersion === '') {
    fail(`${sliceId} 原轮的分组缺少计划代次或证据版：不能把旧分组伪装成当前有效，先重新核对这一轮`)
  }
  if (grading !== null) {
    if (Number.isInteger(grading.generation) && grading.generation !== generation) {
      fail(`${sliceId} 原轮核实记录和收件分级的计划代次对不上：不能恢复旧分组`)
    }
    if (gradingTextOf(grading.evidenceVersion) !== '' && gradingTextOf(grading.evidenceVersion) !== evidenceVersion) {
      fail(`${sliceId} 原轮核实记录和收件分级的证据版对不上：不能恢复旧分组`)
    }
    const candidateId = gradingTextOf(deliveryCandidateOf(slice)?.candidateId)
    if (gradingTextOf(grading.candidateId) !== '' && gradingTextOf(grading.candidateId) !== candidateId) {
      fail(`${sliceId} 原轮收件分级的候选和当前候选对不上：不能恢复旧分组`)
    }
  }
  const decisions = new Map()
  for (const record of Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []) {
    if (!isPlainObject(record) || gradingTextOf(record.kind) !== 'ordinary-choice') continue
    if (gradingTextOf(record.part) !== partId || record.round !== round) continue
    if (Number.isInteger(record.generation) && record.generation !== generation) continue
    if (gradingTextOf(record.evidenceVersion) !== evidenceVersion) continue
    const groupId = gradingTextOf(record.groupId)
    if (groupId === '' || gradingTextOf(record.decisionId) === '') continue
    decisions.set(groupId, {
      decisionId: gradingTextOf(record.decisionId),
      batchId: gradingTextOf(record.batchId),
      outcome: gradingTextOf(record.outcome),
      reason: gradingTextOf(record.reason),
      evidenceVersion: gradingTextOf(record.evidenceVersion)
    })
  }
  const groups = source.groups.map((group) => {
    if (!isPlainObject(group)) return group
    const copied = structuredClone(group)
    if (isPlainObject(copied.decision)) return copied
    const decision = decisions.get(gradingTextOf(copied.groupId))
    return decision === undefined ? copied : { ...copied, decision: { ...decision } }
  })
  return { generation, evidenceVersion, groups }
}

/**
 * Return to the part whose verification was skipped, without touching the work tree or dispatching the
 * next part. A moved tree needs a fresh checked delivery and review; an unchanged tree resumes the old
 * checklist. Every guard runs before the single compare-and-swap write.
 */
export async function reviewRecover(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'review-recover', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote', 'userQuote（返回上一段必须带用户原话）')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // A delivery record that exists but cannot be read stops here like every other entrance: an unsupported
  // or damaged marker is not "no protocol" and must not be rebuilt as the old checklist.
  const brokenDelivery = deliveryProblemOf(slice)
  if (brokenDelivery !== null) fail(brokenDelivery)
  const taskGuidance = params.taskGuidance
  if (taskGuidance !== undefined) {
    const guidanceProblem = taskGuidanceEntryProblemOf({ taskGuidance, context, slice })
    if (guidanceProblem !== '') fail(guidanceProblem)
    if (!['checked', 'review-ready', 'implementing'].includes(String(slice.status ?? ''))) {
      fail(`${sliceId} 现在的状态是${statusText(slice.status)}，不是写恢复实现任务书可补批的状态：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
  }
  // A verification skip of a non-final part is parked before the part switch; the switch is stopped while
  // unresolved items remain. This outlet returns to the preserved verification without touching the tree.
  const activeRecovery = isPlainObject(slice.reviewRecovery) ? slice.reviewRecovery : null
  const pendingVerifyMarker = isPlainObject(slice.pendingNextPart) && slice.pendingNextPart.stage === 'verify'
    && (slice.status === 'checked' || slice.status === 'review-ready')
  // A same-part controlled reissue that was seen through its own review and then skipped again keeps its
  // skip marker `recovered: true` for an explicit continuation; a moved tree on that same original part
  // can be reissued again through the same controlled entry, while the older adjacent/manual recovery
  // keeps its own explicit hand-over rule.
  const parked = pendingVerifyMarker
    && (slice.pendingNextPart.recovered !== true || activeRecovery?.mode === SAME_PART_RECHECK_MODE)
    ? slice.pendingNextPart
    : null
  if (parked !== null && isTeamDelivery(slice)) {
    return recoverParkedVerify({
      moduleDir, current, slice, sliceId, userQuote, context, agent, at: currentTime(context), parked, taskGuidance
    })
  }
  if (parked === null) {
    const recheck = await samePartRecheckRedirectOf({
      moduleDir, current, slice, sliceId, context, at: currentTime(context), pending: null
    })
    if (recheck !== null) {
      if (taskGuidance !== undefined) {
        fail(`${sliceId} 这次 review-recover 走同段重检分支，不写恢复实现任务书：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
      }
      return recheck
    }
  }
  if (slice.status !== 'implementing') {
    fail(`${sliceId} 现在是${statusText(slice.status)}，只有上一段跳过核实、下一段刚进实现且尚未开工时才能返回`)
  }
  if (isPlainObject(slice.reviewRecovery)) fail(`${sliceId} 已经有一次恢复在补办，先把这次核实或检查做完`)
  // Downstream protection: returning to the previous part hands it back for another delivery, and a
  // Slice another Slice already builds on must not be re-delivered under it.
  const startedDownstream = startedDownstreamSlices(current, sliceId)
  if (startedDownstream.length > 0) {
    fail(`${sliceId} 的下游 ${startedDownstream.map((item) => String(item?.id ?? '')).filter((id) => id !== '').join('、')} 已经开工：`
      + '返回上一段补办会把这片的改动混进它们的基线，不能补办；请把这次返工作为新的 Slice，或先和用户商量')
  }
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const nextIndex = slice.currentPart
  const previousIndex = Number.isInteger(nextIndex) ? nextIndex - 1 : -1
  if (previousIndex < 0 || nextIndex >= parts.length) fail(`${sliceId} 没有可返回的相邻上一段`)
  const nextPartId = partIdAt(slice, nextIndex)
  const previousPartId = partIdAt(slice, previousIndex)
  if (nextPartId === '' || previousPartId === '') fail(`${sliceId} 的段记录不完整，不能猜测恢复关系`)
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const found = ingestedRecoveryReviewOf(slice, previousPartId)
  if (found === null || found.index !== reviews.length - 1) {
    fail(`${sliceId} 找不到上一段最后一份已收的有效审查，或之后已有别的审查；不能恢复`)
  }
  const review = found.review
  const reviewSha12 = await fileSha12Of(review.resultPath)
  if (reviewSha12 === '' || (typeof review.resultSha12 === 'string' && review.resultSha12 !== ''
    && review.resultSha12 !== reviewSha12)) {
    fail(`${sliceId} 的上一段原审查结果读不到或指纹对不上，不能凭状态记录恢复`)
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null || lastCheck.n !== review.check || review.commit !== lastCheck.commit) {
    fail(`${sliceId} 的上一段审查和最后检查对不上，或之后已有检查；不能恢复`)
  }
  const pendingVerify = isPlainObject(slice.verify) ? slice.verify : null
  const immediateSkipMatches = pendingVerify !== null && pendingVerify.part === previousPartId
    && pendingVerify.round === review.round && typeof pendingVerify.at === 'string'
    && pendingVerify.at >= review.ingestedAt && Array.isArray(pendingVerify.issueIds)
  const skipped = (Array.isArray(slice.skippedStages) ? slice.skippedStages : []).filter((entry) => {
    if (entry?.stage !== 'verify' || (entry?.toStatus !== 'checked' && entry?.toStatus !== 'review-ready')) return false
    if (entry?.action === 'review-ingest') {
      return entry?.fromStatus === 'reviewing' && entry?.at === review.ingestedAt
    }
    return (entry?.action === 'skip' || entry?.action === 'advance') && entry?.fromStatus === 'verifying'
      && immediateSkipMatches && String(entry?.at ?? '') >= review.ingestedAt
  })
  if (skipped.length !== 1 || parts[previousIndex]?.doneCommit !== lastCheck.commit) {
    fail(`${sliceId} 不能唯一证明当前段是由上一段跳过核实后进入的；不能恢复`)
  }
  if (isPlainObject(slice.pendingCheck) || reviews.some((entry) => entry?.part === nextPartId)
    || checks.some((entry) => entry?.part === nextPartId)
    || (Array.isArray(slice.issues) && slice.issues.some((entry) => entry?.part === nextPartId))
    || parts[nextIndex]?.doneCommit !== null && parts[nextIndex]?.doneCommit !== undefined) {
    fail(`${sliceId} 当前段已有交付、检查、审查或其他进展，不能返回；先停止写入者并核对记录`)
  }
  const watch = dispatchWatchOf(slice)
  if (slice.dispatchWatch !== null && slice.dispatchWatch !== undefined && watch === null) {
    fail(`${sliceId} 的在途派发记录无法读取，证据不清，不能恢复`)
  }
  if (watch !== null && (watch.role !== 'tasker' || watch.part !== nextPartId || watch.round !== null)) {
    fail(`${sliceId} 的在途派发与当前段对不上，证据不清，不能恢复`)
  }
  const activeSkip = skipRulesOf(current).find((rule) => rule?.active !== false
    && (rule?.scope !== 'once' || rule?.consumedAt === null || rule?.consumedAt === undefined)
    && (typeof rule?.sliceId !== 'string' || rule.sliceId === '' || rule.sliceId === sliceId))
  if (activeSkip !== undefined) {
    fail(`${sliceId} 还有生效的跳过规则 ${String(activeSkip.id ?? activeSkip.stage)}；先按用户授权 unskip，再恢复`)
  }
  const resultPath = defaultResultPathOf(moduleDir, sliceId)
  let deliveryEvidence
  try {
    deliveryEvidence = await recoveryDeliveryEvidenceOf(slice, moduleDir, sliceId, resultPath)
  } catch (error) {
    if (String(error?.message ?? '').startsWith(PREFIX)) throw error
    fail(`${sliceId} 的交付文件 ${resultPath} 读不出来，不能证明当前段尚未开工（${reasonOf(error)}）`)
  }
  const { resultSha12, resultValueSha256 } = deliveryEvidence
  let sameTree = true
  try {
    await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  } catch (error) {
    if (error?.code !== TREE_MOVED_CODE) {
      fail(`${sliceId} 无法确认工作区是否还是上一段审查时的版本（${reasonOf(error)}）；状态没有改`)
    }
    sameTree = false
  }
  const verifyIds = sameTree ? recoveryVerifyIds(current, slice, review, previousIndex) : []
  const at = currentTime(context)
  const recoveryProspective = { ...slice, currentPart: previousIndex }
  // Restore the round's own grouping, generation and evidence version only after re-proving its
  // originals and evidence binding on the same-tree view. A missing receipt grouping or a changed
  // evidence version is refused; the old checklist-only verify must not be rebuilt as if it were current.
  let recoveryBinding = null
  let recoveryPendingGroups = []
  if (sameTree) {
    recoveryBinding = recoveryGradedBindingOf({
      slice: recoveryProspective, review, partId: previousPartId, round: review.round
    })
    if (isTeamDelivery(slice) && (recoveryBinding === null || recoveryBinding.groups.length === 0)) {
      fail(`${sliceId} 有交付标记的原轮恢复缺少分组、计划代次或证据版，不能退回旧核实清单；这次没有改任何状态`)
    }
    if (recoveryBinding !== null) {
      recoveryPendingGroups = recoveryBinding.groups.filter((group) => isPlainObject(group)
        && gradingTextOf(group.classification) === 'ordinary'
        && group.selectable === true
        && !isPlainObject(group.decision))
      // A pure ordinary round has no blocker ids at all. It is still recoverable when the restored
      // grouping has real pending ordinary groups and the originals are re-proven; no id is invented.
      if (verifyIds.length === 0 && recoveryPendingGroups.length === 0) {
        fail(`${sliceId} 原审查没有可恢复的待核实项或待选普通组，不能凭跳过记录重新开清单`)
      }
      const restoredVerify = {
        part: previousPartId,
        round: review.round,
        issueIds: verifyIds,
        at,
        generation: recoveryBinding.generation,
        evidenceVersion: recoveryBinding.evidenceVersion,
        groups: recoveryBinding.groups,
        recovered: true
      }
      const bindingProblem = verifyRoundProblemOf({
        module: current, slice: recoveryProspective, verify: restoredVerify, partId: previousPartId, round: review.round
      })
      if (bindingProblem !== '') {
        fail(`${sliceId} 的上一段原分组不能恢复：${bindingProblem}；`
          + '不能把过期的分组和证据版当成有效，先重新核对这一轮')
      }
      await assertChoiceCurrentOriginals({
        moduleDir, module: current, slice: recoveryProspective, sliceId, partId: previousPartId, round: review.round,
        context
      })
    } else if (verifyIds.length === 0) {
      fail(`${sliceId} 原审查没有可恢复的待核实项，不能凭跳过记录重新开清单`)
    }
  }
  const recoveryId = randomUUID()
  const revokedTaskBookSha12 = await taskBookSha12Of(implTaskBookPathOf(moduleDir, sliceId))
  const recovery = {
    recoveryId,
    fromPart: nextPartId,
    part: previousPartId,
    round: review.round,
    check: review.check,
    mode: sameTree ? 'verify' : 'manual-check',
    readyToContinue: false,
    userQuote,
    at,
    revokedDispatch: isPlainObject(slice.dispatchWatch) ? { ...slice.dispatchWatch } : null,
    revokedTaskBookSha12,
    resultPath,
    resultSha12,
    resultValueSha256
  }
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  let recoveryBook = null
  const assertRecoveryStillCurrent = async (source, when) => {
    if (!isPlainObject(source) || !Array.isArray(source.slices)) {
      fail(`${sliceId} 锁内源记录不可用（${when}），不能继续恢复；这次没有改任何状态`)
    }
    const sourceSlice = findSlice(source, sliceId)
    if (!isPlainObject(sourceSlice)) fail(`${sliceId} 锁内找不到要恢复的片（${when}）；这次没有改任何状态`)
    if (String(sourceSlice.status ?? '') !== 'implementing') {
      fail(`${sliceId} 锁内源记录的状态已经变了（${when}），不能继续恢复；这次没有改任何状态`)
    }
    const sourceDeliveryProblem = deliveryProblemOf(sourceSlice)
    if (sourceDeliveryProblem !== null) {
      fail(`${sliceId} 锁内源记录的交付记录损坏（${when}）：${sourceDeliveryProblem}；这次没有改任何状态`)
    }
    if (sourceSlice.currentPart !== nextIndex) {
      fail(`${sliceId} 锁内源记录的活动段已经变了（${when}），不能继续恢复；这次没有改任何状态`)
    }
    if (isPlainObject(sourceSlice.reviewRecovery)) {
      fail(`${sliceId} 锁内源记录已经有恢复记录（${when}），不能重复恢复；这次没有改任何状态`)
    }
    if (partIdAt(sourceSlice, nextIndex) !== nextPartId || partIdAt(sourceSlice, previousIndex) !== previousPartId) {
      fail(`${sliceId} 锁内源记录的段关系和这次恢复对不上（${when}）；这次没有改任何状态`)
    }
    const sourceReviews = Array.isArray(sourceSlice.reviews) ? sourceSlice.reviews : []
    const sourceFound = ingestedRecoveryReviewOf(sourceSlice, previousPartId)
    if (sourceFound === null || sourceFound.index !== sourceReviews.length - 1) {
      fail(`${sliceId} 锁内找不到上一段最后一份已收审查（${when}）；这次没有改任何状态`)
    }
    const sourceReview = sourceFound.review
    if (sourceReview.round !== review.round || sourceReview.check !== review.check
      || sourceReview.commit !== review.commit) {
      fail(`${sliceId} 锁内上一段审查和这次恢复对不上（${when}）；这次没有改任何状态`)
    }
    const sourceChecks = Array.isArray(sourceSlice.checks) ? sourceSlice.checks : []
    const sourceLastCheck = sourceChecks.length > 0 ? sourceChecks[sourceChecks.length - 1] : null
    if (sourceLastCheck === null || sourceLastCheck.n !== sourceReview.check
      || sourceLastCheck.commit !== sourceReview.commit) {
      fail(`${sliceId} 锁内最后检查记录和上一段审查对不上（${when}）；这次没有改任何状态`)
    }
    const sourceVerifyIds = recoveryVerifyIds(source, sourceSlice, sourceReview, previousIndex)
    if (JSON.stringify(sourceVerifyIds) !== JSON.stringify(verifyIds)) {
      fail(`${sliceId} 锁内待核实编号已经变了（${when}），这次没有改任何状态`)
    }
    const sourceProspective = { ...sourceSlice, currentPart: previousIndex }
    const sourceBinding = recoveryGradedBindingOf({
      slice: sourceProspective, review: sourceReview, partId: previousPartId, round: review.round
    })
    if (sourceBinding === null
      || sourceBinding.generation !== recoveryBinding.generation
      || sourceBinding.evidenceVersion !== recoveryBinding.evidenceVersion
      || JSON.stringify(sourceBinding.groups) !== JSON.stringify(recoveryBinding.groups)) {
      fail(`${sliceId} 锁内原分组、计划代次或证据版和写入前不一致（${when}）；这次没有改任何状态`)
    }
    const restoredVerify = {
      part: previousPartId,
      round: review.round,
      issueIds: verifyIds,
      at,
      generation: recoveryBinding.generation,
      evidenceVersion: recoveryBinding.evidenceVersion,
      groups: recoveryBinding.groups,
      recovered: true
    }
    const problem = verifyRoundProblemOf({
      module: source, slice: sourceProspective, verify: restoredVerify, partId: previousPartId, round: review.round
    })
    if (problem !== '') fail(`${sliceId} 锁内恢复复核失败（${when}）：${problem}；这次没有改任何状态`)
    await assertChoiceCurrentOriginals({
      moduleDir, module: source, slice: sourceProspective, sliceId, partId: previousPartId, round: review.round, context
    })
  }
  // The locked source record's delivery protocol is checked before any side effect in every branch: a
  // same-revision swap that damages the marker (or switches the protocol generation) must stop the
  // tree-moved and old-protocol paths as well, not just the graded same-tree one.
  const assertSourceProtocolOf = (source, when) => {
    if (!isPlainObject(source) || !Array.isArray(source.slices)) {
      fail(`${sliceId} 锁内源记录不可用（${when}），不能继续恢复；这次没有改任何状态`)
    }
    const sourceSlice = findSlice(source, sliceId)
    if (!isPlainObject(sourceSlice)) fail(`${sliceId} 锁内找不到要恢复的片（${when}）；这次没有改任何状态`)
    const started = startedDownstreamSlices(source, sliceId)
    if (started.length > 0) {
      fail(`${sliceId} 的下游 ${started.map((item) => String(item?.id ?? '')).filter((id) => id !== '').join('、')}`
        + ` 在恢复期间已经开工（${when}）；这次没有改任何状态`)
    }
    const sourceProblem = deliveryProblemOf(sourceSlice)
    if (sourceProblem !== null) {
      fail(`${sliceId} 锁内源记录的交付记录损坏（${when}）：${sourceProblem}；这次没有改任何状态`)
    }
    if (isTeamDelivery(sourceSlice) !== isTeamDelivery(slice)) {
      fail(`${sliceId} 锁内源记录的交付协议和这次恢复依据的不一致（${when}）；这次没有改任何状态`)
    }
  }
  if (sameTree && taskGuidance !== undefined) {
    fail(`${sliceId} 这次 review-recover 工作区未变，只恢复原核实清单，不写恢复实现任务书：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  if (!sameTree && taskGuidance !== undefined) {
    await approveTaskGuidanceOf({
      taskGuidance, context, agent, current, slice, moduleDir, sliceId,
      partId: previousPartId, stage: 'recovery', round: null, actionName: 'review-recover'
    })
  }
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.currentPart = previousIndex
    target.reviewRecovery = { ...recovery }
    target.reviewRecoveries = [...(Array.isArray(target.reviewRecoveries) ? target.reviewRecoveries : []), recovery]
    delete target.pendingNextPart
    clearDispatchWatch(target, { role: 'tasker', part: nextPartId })
    // The next part is not started any more, so its executor identity must not stay behind and be
    // treated as the person to send the previous part's work or fix round to.
    if (isConvergent(slice)) delete target.activeExecutor
    if (sameTree) {
      target.status = 'verifying'
      target.verify = {
        part: previousPartId,
        round: review.round,
        issueIds: verifyIds,
        at,
        recovered: true,
        ...(recoveryBinding === null ? {} : {
          generation: recoveryBinding.generation,
          evidenceVersion: recoveryBinding.evidenceVersion,
          groups: structuredClone(recoveryBinding.groups)
        })
      }
    } else {
      target.status = 'implementing'
      delete target.verify
    }
    return null
  }, {
    beforeCommit: async (draft, selection = {}) => {
      assertSourceProtocolOf(selection.original, '准备写入前')
      if (sameTree && recoveryBinding !== null) await assertRecoveryStillCurrent(selection.original, '准备写入前')
      const target = findSlice(draft, sliceId)
      await recoveryDeliveryEvidenceOf(target, moduleDir, sliceId, resultPath)
      if (sameTree) return
      const prospective = { ...slice, currentPart: previousIndex }
      recoveryBook = await writeRecoveryImplementationBook({
        moduleDir,
        module: current,
        slice: prospective,
        sliceId,
        partId: previousPartId,
        part: parts[previousIndex],
        recovery,
        resultPath,
        context
      })
      const binding = { recoveryTaskBookPath: recoveryBook.path, recoveryTaskBookSha12: recoveryBook.sha12 }
      target.reviewRecovery = { ...target.reviewRecovery, ...binding }
      target.reviewRecoveries = (Array.isArray(target.reviewRecoveries) ? target.reviewRecoveries : [])
        .map((entry) => entry?.recoveryId === recoveryId ? { ...entry, ...binding } : entry)
    },
    ...(sameTree && recoveryBinding !== null
      ? {
        beforeSelect: async (selection = {}) => {
          await assertRecoveryStillCurrent(selection.original, '发布择稿前')
        }
      }
      : {})
  })
  const cancelled = await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  const recoveredSlice = findSlice(updated.module, sliceId)
  const pendingChoices = sameTree ? pendingChoicesOfSlice(recoveredSlice) : null
  const pendingHint = pendingChoicesHintOf(pendingChoices)
  const restoredIds = verifyIds.length > 0
    ? verifyIds
    : recoveryPendingGroups.map((group) => gradingTextOf(group.groupId))
  const restoredLabel = verifyIds.length > 0 ? '待核实清单' : '待选普通组'
  const lines = [
    `${sliceId} 已从 ${nextPartId} 返回相邻上一段 ${previousPartId}，关联第 ${review.round} 轮审查；没有改工作区、重新规划或派发下一段。`,
    sameTree
      ? `工作区仍与上一段检查一致，恢复原${restoredLabel}：${restoredIds.join('、')}。下一步：调用 review-verify。`
      : `工作区在上一段审查后已改变。下一步：写一份本段的新交付文件，顶层 recoveryId 填 ${recoveryId}，带 resultPath 和这次 userQuote 调用 check，再正常审查；旧交付和旧回执不收。`,
    ...(pendingHint === '' ? [] : [pendingHint]),
    '基线、检查、审查历史、后续段和已用额度都保留；补办完成后，只有再次显式调用 review-render 才会继续下一段。'
  ]
  if (cancelled.state === 'cancel-failed') {
    const why = String(cancelled.result?.reason ?? cancelled.result?.code ?? '未知原因')
    lines.push(`被撤回派发的到点提醒没能取消（${why}）；状态已恢复，请人工删掉这条提醒。`)
  }
  return {
    ok: true,
    action: 'review-recover',
    sliceId,
    fromPart: nextPartId,
    recoveredPart: previousPartId,
    round: review.round,
    status: sameTree ? 'verifying' : 'implementing',
    next: sameTree ? 'review-verify' : 'check',
    verifyIds,
    ...(pendingChoices === null ? {} : { pendingChoices }),
    recoveryId,
    taskBookPath: recoveryBook?.path ?? null,
    sha12: recoveryBook?.sha12 ?? null,
    handoff: null,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

// ---------------------------------------------------------------------------
// Ordinary-group choices (`review-verify.choices`, old task-7)
// ---------------------------------------------------------------------------

/** The identity fields of one incoming batch, normalised the way the pure module reads them. */
function choiceBatchIdentityOf(raw) {
  const batch = isPlainObject(raw) ? raw : {}
  return {
    generation: Number.isInteger(batch.generation) ? batch.generation : null,
    candidateId: gradingTextOf(batch.candidateId),
    part: gradingTextOf(batch.part),
    round: Number.isInteger(batch.round) ? batch.round : null,
    evidenceVersion: gradingTextOf(batch.evidenceVersion)
  }
}

/**
 * The pending ordinary groups of the open verification round as an actionable, read-only list.
 *
 * Nothing is selected for the Lead and no group is dropped: every selectable ordinary group that still
 * has no decision is listed with its full batch identity (`generation`, `candidateId`, `part`, `round`,
 * `evidenceVersion`) and `allowedOutcomes`. A batch built from this list can cover the whole round
 * without reading module.json; a non-selectable or already decided group never appears here.
 * @param slice - the Slice record (or draft) after the round's verification state is written
 * @returns `{ generation, candidateId, part, round, evidenceVersion, groups }` or null when nothing is pending
 */
function pendingChoicesOfSlice(slice) {
  if (!isTeamDelivery(slice)) return null
  const verify = isPlainObject(slice?.verify) ? slice.verify : null
  if (verify === null || !Array.isArray(verify.groups)) return null
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null) return null
  const generation = Number.isInteger(verify.generation)
    ? verify.generation
    : (Number.isInteger(slice.generation) ? slice.generation : null)
  const part = gradingTextOf(verify.part)
  const round = Number.isInteger(verify.round) ? verify.round : null
  const evidenceVersion = gradingTextOf(verify.evidenceVersion)
  if (generation === null || part === '' || round === null || evidenceVersion === '') return null
  const groups = verify.groups
    .filter((group) => isPlainObject(group)
      && gradingTextOf(group.classification) === 'ordinary'
      && group.selectable === true
      && !isPlainObject(group.decision))
    .map((group) => ({
      groupId: gradingTextOf(group.groupId),
      rootId: gradingTextOf(group.rootId) || gradingTextOf(group.groupId),
      classification: 'ordinary',
      selectable: true,
      allowedOutcomes: [...(Array.isArray(group.allowedOutcomes) ? group.allowedOutcomes : [])],
      issueIds: [...(Array.isArray(group.issueIds) ? group.issueIds : [])],
      memberIds: [...(Array.isArray(group.memberIds) ? group.memberIds : [])],
      evidenceRefs: [...(Array.isArray(group.evidenceRefs) ? group.evidenceRefs : [])],
      reason: gradingTextOf(group.reason)
    }))
    .filter((group) => group.groupId !== '')
  if (groups.length === 0) return null
  return {
    generation,
    candidateId: gradingTextOf(candidate.candidateId),
    part,
    round,
    evidenceVersion,
    groups
  }
}

/** One Chinese sentence telling the Lead how to build the batch from a `pendingChoices` list. */
function pendingChoicesHintOf(pending) {
  if (pending === null) return ''
  return `普通组取舍清单见本次输出末尾（完整列出全部 ${pending.groups.length} 个待选组，不截断、不自动选择）：`
    + '组批时外层 generation/candidateId/part/round/evidenceVersion 照抄清单，'
    + 'items 覆盖每个 groupId 并按 allowedOutcomes 选 outcome、写非空 reason。'
}

/** The live received review record of one round, or null. */
function choiceReviewRecordOf(slice, partId, round) {
  const reviews = (Array.isArray(slice?.reviews) ? slice.reviews : []).filter((review) => (
    isPlainObject(review)
    && gradingTextOf(review.part) === partId
    && review.round === round
    && review.invalidated !== true
    && review.skipped !== true
    && review.ingestedAt !== null && review.ingestedAt !== undefined
  ))
  return reviews.length > 0 ? reviews[reviews.length - 1] : null
}

/** The received reviewer attempt whose original is the stored review result, or null. */
function choiceReceivedAttemptOf(slice, reviewRecord, partId, round, digest) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const resultPath = pathKey(gradingTextOf(reviewRecord?.resultPath))
  const candidates = attempts.filter((attempt) => isPlainObject(attempt)
    && gradingTextOf(attempt.role) === 'reviewer'
    && gradingTextOf(attempt.part) === partId
    && attempt.round === round
    && isPlainObject(attempt.result)
    && pathKey(gradingTextOf(attempt.result.path)) === resultPath)
  if (candidates.length === 0) return null
  const score = (attempt) => (gradingTextOf(attempt.status) === 'received' ? 2 : 0)
    + (gradingTextOf(attempt.result?.sha256).toLowerCase() === digest ? 1 : 0)
  return [...candidates].sort((left, right) => score(right) - score(left))[0]
}

/**
 * Re-prove the current originals of a round before a choice batch may change or close it.
 *
 * The product tree and the recorded fingerprints are not enough: the archived check patch and the
 * received review result are files on disk, and a file deleted or swapped after the receipt must stop the
 * round from closing. The check original goes through the same shared record/patch reader the receipt
 * used (`deliveryGradingBasisOf`); the review original is read once and judged by the current trusted
 * delivery check: `receivedOriginalOf` against the received reviewer attempt (same step, path and full
 * sha256) for the built-in one. A review that cannot be proven from a received built-in attempt is
 * refused instead of being downgraded; the new ordinary batch runs on the built-in channel only. The
 * stored short fingerprint and the host-verified hand-over fingerprint must also match. Read-only:
 * nothing is written here.
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, context }`
 */
async function assertChoiceCurrentOriginals({ moduleDir, module, slice, sliceId, partId, round, context }) {
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(check) || !Number.isInteger(check.n)) {
    fail(`${sliceId} 没有可核对的最后一次检查记录，不能确认本轮的检查原件；这次没有写任何状态`)
  }
  // The archived check record and patch: the same shared reader (digest/anchors) the receipt used.
  await deliveryGradingBasisOf({
    moduleDir, slice, sliceId, check, candidate: deliveryCandidateOf(slice), partId, round
  })
  const review = choiceReviewRecordOf(slice, partId, round)
  if (review === null) {
    fail(`${sliceId} 找不到第 ${round} 轮已收的审查原件记录，不能用旧记录收口；先重新收这一轮审查`)
  }
  const resultPath = gradingTextOf(review.resultPath)
  const recordedSha12 = gradingTextOf(review.resultSha12)
  if (resultPath === '' || recordedSha12 === '') {
    fail(`${sliceId} 第 ${round} 轮已收审查原件缺少路径或指纹，不能核对原件；这次没有写任何状态`)
  }
  let bytes
  try {
    bytes = await readFile(resultPath)
  } catch (error) {
    fail(`${sliceId} 读不到第 ${round} 轮已收的审查原件 ${resultPath}（${error?.code ?? '未知错误'}）：`
      + '收件之后文件被删了或路径变了，不能用旧记录收口；先核对原件再重试')
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  const sha12 = digest.slice(0, 12)
  const attempt = choiceReceivedAttemptOf(slice, review, partId, round, digest)
  if (attempt !== null) {
    const original = receivedOriginalOf({
      module,
      slice,
      role: 'reviewer',
      stage: gradingTextOf(attempt.stage) || 'review',
      part: partId,
      round,
      attemptId: gradingTextOf(attempt.attemptId),
      resultPath,
      sha256: digest
    })
    if (original.problem !== '') fail(original.problem)
  } else if (isFormalBuiltinSlice(slice) || formalDeliveryOn(context)) {
    fail(`${sliceId} 找不到第 ${round} 轮已收审查原件对应的受控审查尝试：`
      + '不能确认这份文件就是那次派发收下的原件；这次没有写任何状态')
  }
  if (recordedSha12 !== sha12) {
    fail(`${sliceId} 第 ${round} 轮已收审查原件 ${resultPath} 的字节和收件指纹 ${recordedSha12} 对不上：`
      + '收件之后文件被改过或换过，不能用旧记录收口；先核对原件再重试')
  }
  const submission = isPlainObject(review.submittedBy) ? review.submittedBy : null
  if (submission?.verified === true && gradingTextOf(submission.sha12) !== ''
    && gradingTextOf(submission.sha12) !== sha12) {
    fail(`${sliceId} 第 ${round} 轮已收审查原件的字节和宿主核实的交件指纹对不上：`
      + '收件之后文件被改过或换过，不能用旧记录收口')
  }
}

/**
 * The one projection both the stored evidence version and a choice batch are computed on: only the
 * synchronous plugin verifications of the current check and the required evidence categories. The
 * non-judgement records stay on the Slice and are never copied out of this view.
 * @param slice - the Slice record the batch is evaluated against
 * @returns the Slice view for `applyChoices`
 */
function choiceGradingViewOf(slice) {
  return deliveryGradingVersionViewOf(slice)
}

/**
 * Compose one write's own lock-time hooks with the delivery business gate.
 *
 * `businessGate.optionsOf` only forwards `beforeCommit` and `select`; it never forwards a
 * `beforeSelect`. The gate's synchronous authorization stays on `select` (and is re-asked inside
 * `beforeSelect` right before this action's own check), while the caller's async check runs after each
 * attempt's temporary files are prepared and before that attempt's synchronous select.
 * @param gate - the delivery business gate, or null on the isolated old path
 * @param guard - `{ beforeCommit, beforeSelect }`; both usually re-prove the received originals
 * @param hooks - `{ beforeCommit, onRejected }` owned by the action itself; `beforeCommit` runs after
 *   the guard's check and `onRejected` is the store's in-lock rejection hook
 * @returns options for `updateModule`
 */
function choiceWriteOptionsOf(gate, guard, { beforeCommit = null, onRejected = null } = {}) {
  const guardCommit = guard !== null && typeof guard.beforeCommit === 'function' ? guard.beforeCommit : null
  const guardSelect = guard !== null && typeof guard.beforeSelect === 'function' ? guard.beforeSelect : null
  const ownCommit = typeof beforeCommit === 'function' ? beforeCommit : null
  const combinedCommit = guardCommit === null && ownCommit === null
    ? null
    : async (draft, selection = {}) => {
      if (guardCommit !== null) await guardCommit(draft, selection)
      if (ownCommit !== null) await ownCommit(draft, selection)
    }
  const base = gate === null
    ? (combinedCommit === null ? {} : { beforeCommit: combinedCommit })
    : gate.optionsOf({ beforeCommit: combinedCommit })
  const composed = guardSelect === null ? base : {
    ...base,
    beforeSelect: async (selection = {}) => {
      // The gate's synchronous grant check is kept before the async original look; `select` still asks
      // it again in the last synchronous tick before the rename.
      if (gate !== null && typeof gate.assertOf === 'function') gate.assertOf(selection?.original ?? null)
      await guardSelect(selection)
    }
  }
  return typeof onRejected === 'function' ? { ...composed, onRejected } : composed
}

/**
 * Re-check the choice round from the record the module write is really based on.
 *
 * The first look at the originals happens before the lock; files can disappear while the call waits for
 * it. These hooks run inside the lock: `beforeCommit` before any side effect is prepared, and
 * `beforeSelect` on every commit attempt before a candidate is chosen and renamed. Both use the locked
 * source record (`original`), re-prove the same choice round and then read the check patch and received
 * review result again through the trusted delivery readers.
 * @param options - `{ moduleDir, context, sliceId, partId, round, batchIdentity, generation, nextVerify }`
 * @returns `{ beforeCommit, beforeSelect }`
 */
function choiceLockGuardOf({ moduleDir, context, sliceId, partId, round, batchIdentity, generation, nextVerify }) {
  const assertSource = async (source, when) => {
    if (!isPlainObject(source) || !Array.isArray(source.slices)) {
      fail(`${sliceId} 锁内源记录不可用（${when}），不能核对已收原件；这次没有写任何状态`)
    }
    const sourceSlice = findSlice(source, sliceId)
    if (!isPlainObject(sourceSlice) || !isTeamDelivery(sourceSlice)) {
      fail(`${sliceId} 锁内源记录里没有受控交付，不能核对这轮原件；这次没有写任何状态`)
    }
    if (String(sourceSlice.status ?? '') !== 'verifying') {
      fail(`${sliceId} 锁内源记录的状态已经变了（${when}），不能用旧批写状态；这次没有写任何状态`)
    }
    const sourceVerify = isPlainObject(sourceSlice.verify) ? sourceSlice.verify : null
    if (sourceVerify === null || gradingTextOf(sourceVerify.part) !== partId || sourceVerify.round !== round) {
      fail(`${sliceId} 锁内源记录的核实轮和这次取舍对不上（${when}），不能用旧批写状态；这次没有写任何状态`)
    }
    if (Number.isInteger(generation) && planGenerationOf(source) !== generation) {
      fail(`${sliceId} 锁内源记录的计划代次和这次取舍对不上（${when}），不能用旧批写状态；这次没有写任何状态`)
    }
    if (gradingTextOf(deliveryCandidateOf(sourceSlice)?.candidateId) !== batchIdentity.candidateId) {
      fail(`${sliceId} 锁内源记录的候选和这次取舍对不上（${when}），不能用旧批写状态；这次没有写任何状态`)
    }
    // The locked source record is the one the write really reads: an effective decision that moved since
    // the batch was frozen makes the old evidence batch inapplicable even when its evidence version and
    // candidate still match. Re-check the drift inside the lock on every attempt, before side effects are
    // prepared and before each candidate selection.
    const decisionDrift = policyEffectiveDecisionProblemOf({ module: source, slice: sourceSlice })
    if (decisionDrift !== '') fail(decisionDrift)
    const expectedVersion = gradingTextOf(nextVerify?.evidenceVersion) || gradingTextOf(sourceVerify.evidenceVersion)
    if (gradingTextOf(sourceVerify.evidenceVersion) !== '' && expectedVersion !== ''
      && gradingTextOf(sourceVerify.evidenceVersion) !== expectedVersion) {
      fail(`${sliceId} 锁内源记录的证据版和这次取舍对不上（${when}），不能用旧批写状态；这次没有写任何状态`)
    }
    await assertChoiceCurrentOriginals({ moduleDir, module: source, slice: sourceSlice, sliceId, partId, round, context })
  }
  return {
    beforeCommit: async (_draft, selection = {}) => assertSource(selection.original, '准备写入前'),
    beforeSelect: async (selection = {}) => assertSource(selection.original, '发布择稿前')
  }
}

/** The stored ordinary-choice decisions of exactly this batch identity, in ledger order. */
function storedChoiceDecisionsOf(slice, raw) {
  const identity = choiceBatchIdentityOf(raw)
  return (Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : [])
    .filter((decision) => isPlainObject(decision)
      && gradingTextOf(decision.kind) === 'ordinary-choice'
      && decision.generation === identity.generation
      && gradingTextOf(decision.candidateId) === identity.candidateId
      && gradingTextOf(decision.part) === identity.part
      && decision.round === identity.round
      && gradingTextOf(decision.evidenceVersion) === identity.evidenceVersion)
}

/** Counts and ids of one batch of ordinary-choice decisions. */
function choiceSummaryOf(decisions) {
  const outcomes = { fix: 0, accept: 0, backlog: 0 }
  for (const decision of decisions) {
    const outcome = gradingTextOf(decision?.outcome)
    if (Object.hasOwn(outcomes, outcome)) outcomes[outcome] += 1
  }
  return {
    batchId: decisions.length > 0 ? gradingTextOf(decisions[0].batchId) : '',
    count: decisions.length,
    outcomes,
    groupIds: decisions.map((decision) => gradingTextOf(decision.groupId)),
    decisionIds: decisions.map((decision) => gradingTextOf(decision.decisionId))
  }
}

/** The issues a decision moved, matched by the group and the exact round the decision names. */
function choiceIssuesOf(decision, issues) {
  return (Array.isArray(issues) ? issues : []).filter((issue) => isPlainObject(issue)
    && gradingTextOf(issue.choiceGroupId) === gradingTextOf(decision.groupId)
    && gradingTextOf(issue.part) === gradingTextOf(decision.part)
    && issue.round === decision.round)
}

/** One sentence per choice for the tool answer, keeping the three outcomes apart. */
function choiceDecisionLinesOf(decisions, { issues = [] } = {}) {
  const labels = {
    fix: '承诺修复（还没闭环）',
    accept: '接受现状（不是已修，也不是误报）',
    backlog: '转可追踪待办（已写进模块待办）'
  }
  return (Array.isArray(decisions) ? decisions : []).map((decision) => {
    const groupId = gradingTextOf(decision.groupId)
    const ids = choiceIssuesOf(decision, issues).map((issue) => gradingTextOf(issue.id)).filter((id) => id !== '')
    const where = ids.length === 0 ? '' : `（问题 ${ids.join('、')}）`
    return `- ${labels[gradingTextOf(decision.outcome)] ?? String(decision.outcome)}：${groupId}${where}`
      + `——理由：${gradingTextOf(decision.reason)}`
  })
}

/**
 * The module backlog entries one batch adds for its `backlog` outcomes.
 *
 * They are Lead decisions, not the plugin's automatic move: `auto: false` keeps them out of the default
 * backlog section, while `decisionId`/`groupId`/`reason`/`decidedBy` make each one traceable back to the
 * exact choice record. No entry is written for `fix` or `accept`.
 */
function choiceBacklogEntriesOf({ decisions, issues, at }) {
  const entries = []
  for (const decision of decisions) {
    if (gradingTextOf(decision.outcome) !== 'backlog') continue
    for (const issue of choiceIssuesOf(decision, issues)) {
      entries.push({
        text: String(issue.issue ?? ''),
        from: gradingTextOf(issue.id),
        at,
        auto: false,
        source: 'review-verify.choices',
        part: gradingTextOf(decision.part),
        round: decision.round,
        groupId: gradingTextOf(decision.groupId),
        decisionId: gradingTextOf(decision.decisionId),
        batchId: gradingTextOf(decision.batchId),
        reason: gradingTextOf(decision.reason),
        decidedBy: gradingTextOf(decision.decidedBy)
      })
    }
  }
  return entries
}

/** Append Lead-choice backlog entries, deduplicated by their decision and issue id. */
function appendChoiceBacklog(draft, entries) {
  const list = (Array.isArray(entries) ? entries : []).filter(isPlainObject)
  if (list.length === 0) return
  const keyOf = (entry) => `${gradingTextOf(entry?.decisionId)}\u0000${gradingTextOf(entry?.from)}`
  const backlog = [...(Array.isArray(draft.backlog) ? draft.backlog : [])]
  const seen = new Set(backlog.filter(isPlainObject).map(keyOf))
  for (const entry of list) {
    const key = keyOf(entry)
    if (gradingTextOf(entry.decisionId) !== '' && seen.has(key)) continue
    seen.add(key)
    backlog.push(entry)
  }
  draft.backlog = backlog
}

/**
 * Put the server-side identity and time on the records this write adds, leaving the stored history as
 * it is. `applyChoices` never invents who decided or when; both come from the verified Lead grant and
 * the server clock here.
 */
function stampChoiceDecisions(nextSlice, existingDecisions, { decidedBy, at }) {
  const known = new Set((Array.isArray(existingDecisions) ? existingDecisions : [])
    .filter(isPlainObject)
    .map((decision) => gradingTextOf(decision.decisionId))
    .filter((id) => id !== ''))
  const stamped = []
  const records = (Array.isArray(nextSlice?.deliveryV2?.decisions) ? nextSlice.deliveryV2.decisions : []).map((decision) => {
    if (!isPlainObject(decision)) return decision
    const id = gradingTextOf(decision.decisionId)
    if (id !== '' && known.has(id)) return decision
    const record = { ...decision, decidedBy, at }
    stamped.push(record)
    return record
  })
  nextSlice.deliveryV2 = { ...nextSlice.deliveryV2, decisions: records }
  return stamped
}

/**
 * Apply the already-validated choice result inside one module write: the decisions ledger, the round's
 * groups and issues, and the module backlog entries. The caller's mutate runs in the same write that
 * closes the round when nothing is left open, so the batch advances the module exactly once.
 */
function applyChoiceResultToDraft(target, draft, nextSlice, backlogEntries) {
  target.deliveryV2 = {
    ...(isPlainObject(target.deliveryV2) ? target.deliveryV2 : {}),
    decisions: nextSlice.deliveryV2.decisions
  }
  target.issues = nextSlice.issues
  target.verify = nextSlice.verify
  appendChoiceBacklog(draft, backlogEntries)
}

/** The action a Slice status points at, for replies whose same write may have advanced past a skip. */
function nextActionForStatusOf(status) {
  switch (String(status ?? '')) {
    case 'reviewed':
    case 'report-ready':
      return 'report'
    case 'accept-ready':
    case 'delivered':
      return 'accept'
    case 'finished':
      return 'close'
    case 'implementing':
      return 'implement'
    case 'checked':
    case 'review-ready':
      return 'review-render'
    case 'reviewing':
      return 'review-ingest'
    case 'verifying':
      return 'review-verify'
    case 'fixing':
      return 'fix'
    default:
      return null
  }
}

/** One sentence for the action named by a status, or '' when there is no known next action. */
function nextStepTextOf(next) {
  if (next === 'report') return '下一步：调用 report 生成阶段报告。'
  if (next === 'accept') return '下一步：调用 accept 验收（报告阶段是否跳过见上面的进度衔接，跳过不是通过）。'
  if (next === 'close') return '下一步：可以调用 close 结束模块（没有验收，不能当成已验收）。'
  if (next === 'review-render') return '下一步：调用 review-render 继续下一段实施。'
  if (next === 'review-ingest') return '下一步：等 Reviewer 交结果后调用 review-ingest。'
  if (next === 'review-verify') return '下一步：调用 review-verify 继续核实或取舍。'
  if (next === 'fix') return '下一步：按已记录的修复承诺继续修复。'
  return ''
}

/**
 * Advance the due skip rules of one Slice inside the same module draft write. The choice batch is a
 * complete stage action, so a rule like `skip(report)` must take effect in this write instead of being
 * left pending while the reply recommends a stage the user already skipped.
 * @param draft - the module draft inside the write
 * @param sliceId - the Slice the batch belongs to
 * @param options - `{ at, notes, warnings }` collected for the reply
 * @returns true when a skip was applied
 */
function advanceChoiceSkipsOnDraft(draft, sliceId, { at, notes, warnings }) {
  return advanceDueSkips(draft, {
    at,
    action: 'review-verify',
    onlySliceId: sliceId,
    notes,
    warnings,
    hook: reviewSkipMutation,
    reviewStage: reviewStageOf
  })
}

/**
 * Ask a copy of the draft whether the due skip rules of this Slice would end it without an acceptance.
 *
 * The choice batch is one complete stage action, so a rule the user registered ahead of time becomes due
 * in this very write. A pass that would push a Slice to `finished` is not a stage hand-off any more: it
 * ends the Slice without an acceptance, so it has to pass the same final re-verification the `skip`
 * action and the progress supervisor ask for, and it is never applied on the strength of the batch alone.
 * @param draft - the module draft inside the write, after the choice result was applied
 * @param sliceId - the Slice the batch belongs to
 * @param options - `{ at }`
 * @returns `{ changed, ending }`; `changed` is false when no rule is due
 */
function choiceSkipEndingOf(draft, sliceId, { at }) {
  const probe = structuredClone(draft)
  const before = new Map((Array.isArray(draft?.slices) ? draft.slices : [])
    .map((slice) => [String(slice?.id ?? ''), String(slice?.status ?? '')]))
  const changed = advanceDueSkips(probe, {
    at,
    action: 'review-verify',
    onlySliceId: sliceId,
    notes: [],
    warnings: [],
    hook: reviewSkipMutation,
    reviewStage: reviewStageOf
  })
  if (!changed) return { changed: false, ending: false }
  const ending = (Array.isArray(probe.slices) ? probe.slices : [])
    .some((slice) => String(slice?.status ?? '') === 'finished'
      && before.get(String(slice?.id ?? '')) !== 'finished')
  return { changed: true, ending }
}

/**
 * Apply the due skip rules of one Slice inside the choice write, except a pass that would end it.
 *
 * A pass that does not end the Slice is applied exactly as before. A pass that would is held here and
 * decided inside the lock by `choiceEndingGuardOf`, so the decisions of this batch are still recorded
 * once while the ending waits for the final re-verification.
 * @param draft - the module draft inside the write
 * @param sliceId - the Slice the batch belongs to
 * @param options - `{ at, notes, warnings, progress }`
 * @returns true when a skip was applied
 */
function advanceChoiceSkipsGuardedOnDraft(draft, sliceId, { at, notes, warnings, progress }) {
  const probe = choiceSkipEndingOf(draft, sliceId, { at })
  if (!probe.changed) return false
  if (!probe.ending) return advanceChoiceSkipsOnDraft(draft, sliceId, { at, notes, warnings })
  progress.ending = true
  return false
}

/**
 * The lock-time guard of a choice write whose due skips would end the Slice.
 *
 * `beforeCommit` asks the final re-verification about the draft this write really publishes. When it is
 * clear, the ending pass is applied in this same write; when it is not, nothing of the pass is applied:
 * the decisions stay recorded, the Slice stays where the round left it and the registered rules keep
 * waiting for the missing proof instead of ending a Slice nobody may end yet.
 * `beforeSelect` asks the same question again before every rename attempt, on the draft about to be
 * published and the locked source record; a gap there refuses the whole write, because what would be
 * published would already be the ending.
 * @param options - `{ moduleDir, context, sliceId, at, progress }`
 * @returns `{ beforeCommit, beforeSelect }`
 */
function choiceEndingGuardOf({ moduleDir, context, sliceId, at, progress }) {
  const state = { applied: false, draft: null }
  const askFinalCheck = async (draft) => {
    const finalCheck = await deliveryFinalCheckOf({
      moduleDir, module: draft, slice: findSlice(draft, sliceId), sliceId, context, checkTree: true
    })
    if (!finalCheck.applies) return { gaps: [], gate: null }
    return { gaps: finalCheck.gaps, gate: finalCheck.gate }
  }
  return {
    beforeCommit: async (draft, selection = {}) => {
      if (progress.ending !== true) return
      state.draft = draft
      const answer = await askFinalCheck(draft)
      if (answer.gaps.length > 0) {
        progress.endingBlocked = { sliceId, gaps: answer.gaps }
        progress.notes.push(
          `# ${sliceId}：已登记的跳过这次没有生效：它会把这一片直接结束，而结束前必须再核一次现场、候选、政策、必需原件、停写和授权`,
          ...answer.gaps.map((gap) => `- ${gap}`),
          `# ${sliceId}：普通组取舍已经记下，这一轮照常收口；缺口补齐前跳过仍然在册，不会结束这一片`
        )
        return
      }
      if (answer.gate !== null && typeof answer.gate.assertOf === 'function') {
        answer.gate.assertOf(selection?.original ?? null)
      }
      if (advanceChoiceSkipsOnDraft(draft, sliceId, {
        at, notes: progress.notes, warnings: progress.warnings
      })) progress.changed = true
      state.applied = true
    },
    beforeSelect: async (selection = {}) => {
      if (!state.applied) return
      const locked = selection?.original ?? null
      if (locked === null) {
        fail(`${sliceId} 写之前读不到锁内的源记录，不能确认这一片现在还能结束；这次没有写任何状态`)
      }
      const again = await askFinalCheck(state.draft)
      if (again.gaps.length > 0) {
        throw new Error(`${PREFIX}结束前的末次复核没有通过，这次没有写状态：${again.gaps.join('；')}`)
      }
      if (again.gate !== null && typeof again.gate.assertOf === 'function') again.gate.assertOf(locked)
    }
  }
}

/** The progress lines that accompany a reply whose same write also applied a pending skip. */
function choiceProgressLinesOf(notes, warnings) {
  const lines = [...(Array.isArray(notes) ? notes : []), ...(Array.isArray(warnings) ? warnings : [])]
    .filter((line) => typeof line === 'string' && line.trim() !== '')
  if (lines.length === 0) return []
  return ['进度衔接：', ...lines]
}

/** The tool answer for a replayed or empty batch: no write, no dispatch, no reminder dropped. */
function choiceNoWriteResultOf({ sliceId, slice, round, decisions, replayed, blockers }) {
  const status = String(slice?.status ?? '')
  const next = nextActionForStatusOf(status)
  const lines = []
  if (replayed) {
    lines.push(`${sliceId} 第 ${round ?? '?'} 轮这批普通组取舍之前已经按同一证据版记过（${decisions.length} 项）：`)
    lines.push(...choiceDecisionLinesOf(decisions, { issues: Array.isArray(slice.issues) ? slice.issues : [] }))
    lines.push('相同批次重送不写模块、不重复派发、不改预算；这次没有改动任何记录。')
  } else {
    lines.push(`${sliceId} 这一轮没有待取舍的普通组，空批次没有写任何记录。`)
  }
  if (blockers.length > 0) {
    lines.push('当前还不能收口：', ...blockers.map((line) => `- ${line}`))
  } else if (replayed && next !== null) {
    lines.push(`这一轮已经收口；${nextStepTextOf(next)}`)
  } else {
    lines.push('当前没有阻断收口的缺口。')
  }
  return {
    ok: true,
    action: 'review-verify',
    sliceId,
    ...(Number.isInteger(round) ? { round } : {}),
    status,
    ...(next === null ? {} : { next }),
    changed: false,
    replayed: replayed === true,
    choices: { ...choiceSummaryOf(decisions), replayed: replayed === true },
    blockers: [...blockers],
    text: lines.join('\n')
  }
}

/** The tool answer for a batch that was recorded but left the round open (hard items or fix promises). */
function choiceRecordedResultOf({ sliceId, round, decisions, blockers, slice, progress = null }) {
  const finalStatus = String(slice?.status ?? 'verifying')
  const next = nextActionForStatusOf(finalStatus) ?? 'review-verify'
  const progressLines = progress !== null
    ? choiceProgressLinesOf(progress.notes, progress.warnings)
    : []
  const lines = [
    `${sliceId} 第 ${round} 轮普通组取舍已记下（同一批只写一次；accept 是接受现状，不是已修或误报）：`,
    ...choiceDecisionLinesOf(decisions, { issues: slice?.issues ?? [] }),
    ...(progressLines.length === 0 ? [] : ['', ...progressLines]),
    '',
    '这一轮现在还不能收口：',
    ...blockers.map((line) => `- ${line}`),
    next === 'review-verify'
      ? '下一步：按上面的未收口项继续（硬项、缺证和争议仍按原分级收口；承诺修复的项需要修完并重新收审后才能闭环）。'
      : nextStepTextOf(next)
  ]
  return {
    ok: true,
    action: 'review-verify',
    sliceId,
    round,
    status: finalStatus,
    next,
    blockers: [...blockers],
    text: withDocWarning(lines.join('\n'), slice?.docWarning)
  }
}

/** The tool answer for a batch whose choices let the round close, built from the real close result. */
function choiceClosedResultOf({ sliceId, round, closed, at, decisions, issues, progress = null }) {
  const choiceLines = [
    `${sliceId} 第 ${round} 轮普通组取舍已记下（同一批只写一次；accept 是接受现状，不是已修或误报）：`,
    ...choiceDecisionLinesOf(decisions, { issues })
  ]
  const progressLines = progress !== null
    ? choiceProgressLinesOf(progress.notes, progress.warnings)
    : []
  const finalSlice = closed.updated === null || closed.updated === undefined
    ? null
    : findSlice(closed.updated.module, sliceId)
  const finalStatus = finalSlice === null ? '' : String(finalSlice.status ?? '')
  const next = finalStatus === '' ? null : nextActionForStatusOf(finalStatus)
  if (closed.outcome === 'next-part') {
    const notes = [...choiceLines, ...(progressLines.length === 0 ? [] : ['', ...progressLines])]
    const base = nextPartResult({
      sliceId,
      part: closed.prepared.nextPart,
      prepared: closed.prepared,
      at,
      dispatch: { notes, external: false },
      docWarning: closed.updated.docWarning,
      boardWarning: closed.finished?.warning ?? null,
      reminderNote: closed.reminderNote
    })
    return {
      ...base,
      // The answer belongs to the `review-verify` call that made this batch, never to the receipt that
      // closed the previous round; `nextPartResult` is shared with `review-ingest` and keeps its own action.
      action: 'review-verify',
      ...(finalStatus === '' ? {} : { status: finalStatus }),
      ...(next === null ? {} : { next }),
      ...(progressLines.length === 0 ? {} : { handoff: null, dispatchMessage: null, dispatchHint: null }),
      blockers: []
    }
  }
  if (closed.outcome === 'reviewed') {
    const base = settledRoundResultOf({ sliceId, round, closed, at, reviewedText: null })
    const lines = [...choiceLines, ...(progressLines.length === 0 ? [] : ['', ...progressLines])]
    if (finalStatus === 'reviewed') {
      lines.push(`${sliceId} 这一轮收口，下一步：调用 report 生成阶段报告。`)
    } else {
      lines.push(`${sliceId} 这一轮收口后已按已登记的跳过推进，现在状态：${statusText(finalStatus)}。${nextStepTextOf(next)}`)
    }
    return {
      ...base,
      ...(finalStatus === '' ? {} : { status: finalStatus }),
      ...(next === null ? {} : { next }),
      blockers: [],
      text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished?.warning ?? null), closed.updated.docWarning)
    }
  }
  const base = settledRoundResultOf({ sliceId, round, closed, at })
  const prefix = [...choiceLines, ...(progressLines.length === 0 ? [] : ['', ...progressLines])].join('\n')
  return {
    ...base,
    ...(finalStatus === '' ? {} : { status: finalStatus }),
    ...(next === null ? {} : { next }),
    blockers: closed.outcome === 'command-gap' ? [String(closed.detail ?? '')] : [],
    text: `${prefix}\n\n${String(base?.text ?? '')}`
  }
}

/**
 * The `review-verify.choices` entrance: one complete, strictly validated batch over every current
 * selectable ordinary group.
 *
 * The pure `applyChoices` owns the batch/item field set, the current candidate/round/evidence-version
 * bindings and the replay comparison. This entrance owns what the pure module cannot: the old-protocol
 * boundary, the real Lead identity and current project grant (`requireAgent` only reads `exec.agent`),
 * the module plan generation, the synchronous write gate, one atomic persist of the decisions, issues,
 * groups and backlog entries, the service-side `decidedBy`/`at`, the close that follows when nothing is
 * left open, and a full re-read/re-check on a module revision conflict. A stored canonical batch is a
 * pure replay (`changed: false`, no write); any other status or older identity is refused whole.
 * @param options - `{ params, context, moduleDir, sliceId, current, slice, agent }`
 * @returns the tool answer
 */
async function reviewVerifyChoices({ params, context, moduleDir, sliceId, current, slice, agent }) {
  const rawChoices = params.choices
  const mixed = CHOICES_BYPASS_PARAMS.filter((key) => params[key] !== undefined)
  if (mixed.length > 0) {
    fail(`${sliceId}：review-verify 带 choices 时不能同时传 ${mixed.join('、')}；普通组取舍只能是一整批，`
      + '不能拿 verdicts、回执、resultPath、重派或 resolve 参数当旁路，这次没有写任何状态')
  }
  let latest = current
  let latestSlice = slice
  for (let attempt = 0; attempt < CHOICE_WRITE_TRIES; attempt += 1) {
    if (attempt > 0) {
      latest = await readModule(moduleDir)
      latestSlice = findSlice(latest, sliceId)
    }
    // The delivery boundary and the protocol are re-checked on every read: a damaged record never falls
    // back to an old path, and a re-read after a conflict may be a different snapshot.
    const protocolProblem = deliveryProblemOf(latestSlice)
    if (protocolProblem !== null) fail(protocolProblem)
    if (!isTeamDelivery(latestSlice) || !isConvergent(latestSlice)) {
      fail(`${sliceId} 没有走团队交付协议（deliveryV2 + 新流程）：review-verify.choices 只用于新片，`
        + '旧协议继续走原有动作，不接受普通组取舍；这次没有写任何状态')
    }
    const generation = planGenerationOf(latest)
    const rawGeneration = isPlainObject(rawChoices) ? rawChoices.generation : undefined
    if (Number.isInteger(rawGeneration) && rawGeneration !== generation) {
      fail(`计划代次对不上：当前模块计划是第 ${generation} 代，批次写的是第 ${rawGeneration} 代；重新读取当前状态再提交`)
    }
    // An old evidence batch submitted under an effective decision that moved on is not applicable: its
    // policy, candidate and check were frozen under the old decisions, even when the stored evidence
    // version still matches. A canonical batch that was already recorded for this exact identity stays a
    // pure replay (idempotent, writes nothing), so only a batch that would write is refused here.
    if (storedChoiceDecisionsOf(latestSlice, rawChoices).length === 0) {
      const decisionDrift = policyEffectiveDecisionProblemOf({ module: latest, slice: latestSlice })
      if (decisionDrift !== '') fail(decisionDrift)
    }
    // The real Lead and the current project grant: `requireAgent` only proves a caller session exists, so
    // both the honest root and the live authorization are asked here and again inside the write gate.
    const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: latest, slice: latestSlice, context })
    if (businessGrant.problem !== '') fail(businessGrant.problem)
    const decidedBy = gradingTextOf(businessGrant.grant?.root?.id) || gradingTextOf(businessGrant.grant?.caller?.id)
    if (decidedBy === '') fail(`${sliceId}：核不出这次取舍的 Lead 身份，不能把决定记成任何人；这次没有写任何状态`)
    const at = currentTime(context)
    let applied
    try {
      // The pure choice check and the stored evidence version must read the same projection: only the
      // plugin verifications of the current check and the required evidence categories count, so an
      // unrelated manual screenshot or ledger entry of this round never makes the batch look stale.
      applied = applyChoices(choiceGradingViewOf(latestSlice), rawChoices)
    } catch (error) {
      fail(reasonOf(error))
    }
    const batchIdentity = choiceBatchIdentityOf(rawChoices)
    if (!applied.changed) {
      // A stored batch for the same round and evidence version is a pure replay; an empty batch with no
      // pending ordinary group is a no-op. Neither writes, charges, dispatches or drops a reminder.
      const stored = storedChoiceDecisionsOf(latestSlice, rawChoices)
      if (stored.length > 0 && batchIdentity.part !== '' && Number.isInteger(batchIdentity.round)) {
        // A replay does not write or dispatch, but it still may not present itself as current while a
        // received original is gone or swapped: refuse before claiming the batch is still recorded.
        await assertChoiceCurrentOriginals({
          moduleDir,
          module: latest,
          slice: latestSlice,
          sliceId,
          partId: batchIdentity.part,
          round: batchIdentity.round,
          context
        })
      }
      const blockers = deliveryBlockers(latestSlice)
      return choiceNoWriteResultOf({
        sliceId,
        slice: latestSlice,
        round: batchIdentity.round,
        decisions: stored,
        replayed: stored.length > 0,
        blockers
      })
    }
    // Only an open verification round may take a new batch; a stored replay above is the one exception.
    if (latestSlice.status !== 'verifying') {
      fail(`${sliceId} 现在的状态是${statusText(latestSlice.status)}，新的普通组取舍只能在核实中（verifying）提交；`
        + '这次没有写任何状态')
    }
    const nextSlice = applied.nextSlice
    const nextVerify = isPlainObject(nextSlice.verify) ? nextSlice.verify : null
    const partId = gradingTextOf(nextVerify?.part) || usageKey(latestSlice)
    const round = Number.isInteger(nextVerify?.round)
      ? nextVerify.round
      : (Number.isInteger(batchIdentity.round) ? batchIdentity.round : null)
    if (round === null) fail(`${sliceId}：当前轮没有可用的轮次，不能写普通组取舍；这次没有写任何状态`)
    // The received originals are files on disk: re-prove the archived check patch and the received review
    // result before anything is written, on every attempt so a conflict re-read re-checks them as well.
    await assertChoiceCurrentOriginals({ moduleDir, module: latest, slice: latestSlice, sliceId, partId, round, context })
    // The check above runs before the lock. Everything this batch writes is based on the record the
    // module write really reads inside the lock, so the same originals are re-proved there before side
    // effects are prepared and again before each attempt's candidate is selected.
    const choiceGuard = choiceLockGuardOf({
      moduleDir, context, sliceId, partId, round, batchIdentity, generation, nextVerify
    })
    const existingDecisions = Array.isArray(latestSlice.deliveryV2?.decisions) ? latestSlice.deliveryV2.decisions : []
    const newDecisions = stampChoiceDecisions(nextSlice, existingDecisions, { decidedBy, at })
    if (newDecisions.length === 0) {
      fail(`${sliceId}：没有生成新的普通组取舍记录，不能假装已经记下；这次没有写任何状态`)
    }
    const backlogEntries = choiceBacklogEntriesOf({ decisions: newDecisions, issues: nextSlice.issues, at })
    const blockers = nextVerify === null
      ? []
      : gradingBlockersOf(nextSlice, {
        part: partId,
        round,
        generation: Number.isInteger(nextVerify.generation) ? nextVerify.generation : generation,
        evidenceVersion: gradingTextOf(nextVerify.evidenceVersion),
        candidateId: gradingTextOf(deliveryCandidateOf(nextSlice)?.candidateId),
        groups: nextVerify.groups
      })
    // An in-flight Designer arbitration is its own open path; recording options for ordinary groups is
    // fine, but closing the round automatically while a receipt is still out is not.
    const arbitration = arbitrationOf(nextSlice)
    if (isPlainObject(arbitration) && arbitration.ingestedAt === null && blockers.length === 0) {
      blockers.push('技术裁决还在进行中：收到回执后再核对当前轮的结论，现在不自动收口')
    }
    // A choice only settles the round that judged the tree the last check froze. If the work tree moved
    // since then the round is void in the same way the normal review-verify entrance voids it, and no
    // decision is written for a candidate that is gone.
    await refuseMovedRound({
      moduleDir,
      module: latest,
      slice: latestSlice,
      sliceId,
      partId,
      round,
      context,
      at,
      step: '普通组取舍',
      deliveryGate: businessGrant.gate
    })
    const closeable = blockers.length === 0
    // Pending skip rules that become due because this batch closes/advances the round are applied inside
    // this same write, with the existing skip engine; no second version is added and the reply's next
    // step names what really comes next.
    const progress = { changed: false, notes: [], warnings: [], ending: false, endingBlocked: null }
    const endingGuard = choiceEndingGuardOf({ moduleDir, context, sliceId, at, progress })
    try {
      let result
      if (closeable) {
        const closed = await closeReviewRound({
          action: 'review-verify',
          moduleDir,
          current: latest,
          slice: latestSlice,
          sliceId,
          context,
          agent,
          at,
          deliveryGate: businessGrant.gate,
          writeGuard: choiceGuard,
          honorImplementationSkip: true,
          mutate: (target, draft) => {
            applyChoiceResultToDraft(target, draft, nextSlice, backlogEntries)
          },
          afterMutate: (target, draft) => {
            if (advanceChoiceSkipsGuardedOnDraft(draft, sliceId, {
              at, notes: progress.notes, warnings: progress.warnings, progress
            })) progress.changed = true
          },
          beforeCommit: endingGuard.beforeCommit,
          beforeSelect: endingGuard.beforeSelect
        })
        result = choiceClosedResultOf({
          sliceId, round, closed, at, decisions: newDecisions, issues: nextSlice.issues, progress
        })
      } else {
        const updated = await updateModule(moduleDir, latest.revision, (draft) => {
          const target = findSlice(draft, sliceId)
          applyChoiceResultToDraft(target, draft, nextSlice, backlogEntries)
          if (advanceChoiceSkipsGuardedOnDraft(draft, sliceId, {
            at, notes: progress.notes, warnings: progress.warnings, progress
          })) progress.changed = true
          return null
        }, composeWriteOptionsOf(businessGrant.gate, {
          writeGuard: choiceGuard,
          beforeCommit: endingGuard.beforeCommit,
          beforeSelect: endingGuard.beforeSelect
        }))
        result = choiceRecordedResultOf({
          sliceId,
          round,
          decisions: newDecisions,
          blockers,
          slice: { ...findSlice(updated.module, sliceId), docWarning: updated.docWarning },
          progress
        })
      }
      return {
        ...result,
        changed: true,
        replayed: false,
        choices: { ...choiceSummaryOf(newDecisions), replayed: false },
        ...(progress.endingBlocked === null ? {} : { endingBlocked: progress.endingBlocked })
      }
    } catch (error) {
      if (CHOICE_VERSION_CONFLICT.test(String(error?.message ?? ''))) continue
      throw error
    }
  }
  fail('这个模块一直被别的会话改，试了几次还是没能把普通组取舍写进去；重新读取当前状态后再提交')
}

/**
 * Action `review-verify`: the Lead ran every blocker of the last review round and says which ones are
 * real. A refuted or downgraded blocker stops being a blocker; only the confirmed ones open the fix
 * round, and a round where nothing holds up passes like a clean one.
 * @param params - `{ moduleDir, sliceId, verdicts }`; `verdicts` is `[{ id, result, evidence }]`, and it
 *   may hold only the items this round has no conclusion for yet
 * @param context - action context
 * @returns `{ next: 'fix' | 'reviewed' | 'implement', … }` with the task book of the fix round, or the
 *   reasons why nothing is left to fix
 */
export async function reviewVerify(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'review-verify', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // A delivery record that exists but cannot be read never falls through to the older protocol.
  const brokenDelivery = deliveryProblemOf(slice)
  if (brokenDelivery !== null) fail(brokenDelivery)
  const taskGuidance = params.taskGuidance
  if (taskGuidance !== undefined) {
    if (params.choices !== undefined) {
      fail(`${sliceId} 这次 review-verify 走 choices 普通项收口分支，不进入开修复轮：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    const guidanceProblem = taskGuidanceEntryProblemOf({ taskGuidance, context, slice })
    if (guidanceProblem !== '') fail(guidanceProblem)
  }
  // The ordinary-group choice batch is its own strict entrance: only a V2 Slice, a verified Lead and a
  // live project grant, one atomic write. It never falls through to the old verdicts or to the legacy
  // `planConvergence` branches.
  if (params.choices !== undefined) {
    return reviewVerifyChoices({ params, context, moduleDir, sliceId, current, slice, agent })
  }
  // New protocol: the plugin consumes the received Reviewer/Designer evidence itself. The old path below
  // - where the Lead answers a checklist with `verdicts` - is kept byte for byte for old Slices.
  if (isConvergent(slice)) {
    return reviewVerifyNewFlow({ params, context, moduleDir, sliceId, current, slice, agent })
  }
  if (slice.status !== 'verifying') {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，核实结论只用于核实中（verifying）的 Slice`)
  }
  const pending = isPlainObject(slice.verify) ? slice.verify : null
  if (pending === null || !Array.isArray(pending.issueIds)) {
    fail(`${sliceId} 没有记下这一轮的待核实清单，先重新 review-ingest 收这一轮`)
  }
  const partId = typeof pending.part === 'string' && pending.part !== '' ? pending.part : usageKey(slice)
  const round = Number.isInteger(pending.round) ? pending.round : latestReviewRound(slice)
  // A skip the user registered after this round was dispatched wins before any conclusion is written:
  // the round is void, so its checklist must not be answered or turned into a fix round.
  const roundReview = (Array.isArray(slice.reviews) ? slice.reviews : [])
    .find((review) => isLiveReview(review) && review?.part === partId && review?.round === round)
  const lateSkip = roundReview === undefined ? null : reviewSkipAfter(current, slice, roundReview)
  if (lateSkip !== null) {
    fail(`${sliceId} 第 ${round} 轮审查在派发之后被用户跳过了（原话「${String(lateSkip.userQuote ?? '')}」）：`
      + '这一轮作废，核实结论不能再交；下一步用 report 生成阶段报告')
  }
  const at = currentTime(context)
  // This action continues the review flow of exactly this part and round, so every write below drops the
  // watch of that Reviewer: whoever answered this round is not silent any more, and a watch of another
  // round or role is left alone.
  const settleReviewWatch = (target) => clearDispatchWatch(target, { role: 'reviewer', part: partId, round })
  if (pending.issueIds.some((id) => typeof id !== 'string' || id.trim() === '')
    || new Set(pending.issueIds).size !== pending.issueIds.length) {
    fail(`${sliceId} 这一轮待核实清单里有空白或重复编号，先核对记录，不写任何结论`)
  }
  // A stop that could not dispatch anything keeps the conclusions it already has; this call only has to
  // answer what is still open. Legacy automatic closures are repaired in memory first, so invalid input
  // cannot migrate anything on disk.
  const repaired = repairLegacyAutoClosures(current, slice, partId, round, pending.issueIds)
  const effectiveIssues = repaired.issues
  const recorded = recordedVerdictsOf(effectiveIssues, partId, round)
  const recordedIds = new Set(recorded.map((verdict) => verdict.id))
  const byId = new Map(effectiveIssues.map((issue) => [issue?.id, issue]))
  const awaited = pending.issueIds.filter((id) => {
    const issue = byId.get(id)
    return !recordedIds.has(id) && isBlockerIssue(issue)
      && (issue?.part === partId || issue?.part === null || issue?.part === undefined)
  })
  // An empty list is only a mistake while something is still waiting for a conclusion.
  const fresh = params.verdicts === undefined || params.verdicts === null
    ? []
    : validateVerdicts(params.verdicts, { allowEmpty: awaited.length === 0 })
  if (awaited.length > 0 && fresh.length === 0) {
    fail(`参数 verdicts 不能是空的：这一轮还有 ${awaited.length} 条没交结论（${awaited.join('、')}）`)
  }
  const answered = new Set(fresh.map((verdict) => verdict.id))
  const missing = awaited.filter((id) => !answered.has(id))
  if (missing.length > 0) fail(`参数 verdicts 漏了这些待核实项：${missing.join('、')}；一条都不能少`)
  const wanted = new Set(awaited)
  const extra = fresh.filter((verdict) => !wanted.has(verdict.id))
  if (extra.length > 0) {
    fail(`参数 verdicts 里的 ${extra.map((verdict) => verdict.id).join('、')} 不在这一轮的待核实清单里`)
  }
  // The conclusions land on the record only when the tree is still the one the review judged.
  await refuseMovedTree({ moduleDir, module: current, slice, sliceId, partId, round, context, at })
  const verdicts = [...recorded, ...fresh]
  const freshById = new Map(fresh.map((verdict) => [verdict.id, verdict]))
  const issues = effectiveIssues.map((issue) => {
    // A closed issue keeps the ending it already has: a late verdict may not turn the user's `backlog`
    // into a `refuted-by-verify`.
    if (issue?.status === 'closed') return issue
    const verdict = freshById.get(issue?.id)
    if (verdict === undefined) return issue
    // The evidence stays on the issue either way: a later round has to be able to read what the Lead
    // actually ran instead of only the Reviewer's description.
    const mark = {
      verifyResult: verdict.result,
      verifyEvidence: verdict.evidence,
      verifyRound: round,
      verifiedAt: at
    }
    if (verdict.result === 'refuted') return { ...issue, ...mark, status: 'closed', outcome: 'refuted-by-verify' }
    if (verdict.result === 'downgrade') return { ...issue, ...mark, severity: 'yellow', mustFix: null, question: false }
    // `unverified` is neither a pass nor a refutation: the problem stays open with the reason the Lead
    // could not run it, and the decision below sends it to the module backlog instead of a fix round.
    if (verdict.result === 'unverified') return { ...issue, ...mark, status: 'open' }
    return { ...issue, ...mark }
  })
  const prospective = { ...slice, issues }
  const remaining = issues.filter((issue) => isBlockerIssue(issue) && !isUnverifiedIssue(issue, round)
    && (issue?.part === partId || issue?.part === null || issue?.part === undefined))
  // Everything this round did not send to a fix round becomes the module backlog in the same write: the
  // yellow problems that are not the root of a blocker, and the problems nobody could run.
  const backlog = backlogDecisionOf(issues, backlogListOf(issues, partId), at)
  const legacyBacklog = { reopenedIds: repaired.reopenedIds, records: repaired.backlogRecords, partId, round, at }
  // A skip the user registered for the fix stage is honoured here, before the budget is read or a Tasker
  // dispatch is generated: the confirmed problems stay unresolved on the record and go to the report.
  // Nothing is counted or handed out, so a skipped fix can never leave a fake dispatch or an empty part
  // behind, and a split Slice keeps the part it is on instead of moving on as if the problems were fixed.
  const fixSkip = remaining.length > 0 ? stageSkipRule(current, slice, 'fix') : null
  if (fixSkip !== null) {
    // A split Slice with parts left must not stop here: the user skipped the fix of this part, not the
    // rest of the implementation. The skip is recorded on the part it belongs to and the next
    // review-render continues with the next part through `pendingNextPart`; the confirmed but unfixed
    // problems stay on the record and no pass is written. The last part keeps the old report path.
    const parts = Array.isArray(slice.parts) ? slice.parts : []
    const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
    const checks = Array.isArray(slice.checks) ? slice.checks : []
    const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
    const resumeStatus = lastCheck?.passed === true ? 'checked' : 'review-ready'
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.issues = backlog.issues
      appendBacklog(draft, backlog.entries, legacyBacklog)
      delete target.verify
      settleReviewWatch(target)
      consumeSkip(draft, target, 'fix', {
        at, fromStatus: slice.status, toStatus: hasNextPart ? resumeStatus : 'report-ready', action: 'review-verify'
      })
      if (hasNextPart) {
        const recovering = isPlainObject(target.reviewRecovery)
        target.pendingNextPart = {
          stage: 'fix', part: partId, at, userQuote: String(fixSkip.userQuote ?? ''),
          ...(recovering ? { recovered: true, ...recoveryReadyBindingOf(target) } : {})
        }
        if (recovering) {
          target.reviewRecovery = { ...target.reviewRecovery, readyToContinue: true, ...recoveryReadyBindingOf(target) }
        }
        target.status = resumeStatus
      } else {
        delete target.pendingNextPart
        target.status = 'report-ready'
      }
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    await cancelClearedReminder({
      context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
    })
    const lines = [
      `${sliceId} 第 ${round} 轮的核实做完了：${remaining.length} 个问题确认存在，但用户跳过了修复阶段（原话「${String(fixSkip.userQuote ?? '')}」）。`,
      '没有派 Tasker、没有扣派发次数或修复轮次、没有写修复任务书、没有写任何“通过”；工作区也没有动。',
      ...verdictLinesOf(verdicts, issues),
      ...backlogLinesOf(backlog.entries),
      ...(hasNextPart
        ? ['下一步：调用 review-render 继续下一段实施（这一片还有没做的段，不能就此收尾）；未修的问题会写进报告。']
        : ['下一步：调用 report 生成阶段报告；这些已确认但没修的问题会写进去。'])
    ]
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: hasNextPart ? resumeStatus : 'report-ready',
      next: hasNextPart ? 'review-render' : 'report',
      skippedStage: 'fix',
      pendingNextPart: hasNextPart
        ? {
          stage: 'fix', part: partId, at, userQuote: String(fixSkip.userQuote ?? ''),
          ...(isPlainObject(slice.reviewRecovery) ? { recovered: true } : {})
        }
        : null,
      verdictCounts: verdictCountsOf(verdicts),
      unresolvedIds: remaining.map((issue) => issue.id),
      backlogIds: backlog.entries.map((entry) => entry.from),
      handoff: await storedReviewHandoffOf(findSlice(updated.module, sliceId)),
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  if (remaining.length > 0) {
    if (usageOf(slice, partId).fixRounds >= budgetOf(slice, context.config, partId).fixRounds) {
      const detail = `这一段已经修了 ${usageOf(slice, partId).fixRounds} 轮，还剩 ${remaining.length} 个阻塞项要处理：${remaining.map((issue) => issue.id).join('、')}；要和用户商量后再加修复轮次。`
      const previousScheduleId = dispatchWatchScheduleIdOf(slice)
      const updated = await updateModule(moduleDir, current.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        target.issues = backlog.issues
        appendBacklog(draft, backlog.entries, legacyBacklog)
        const remainingIssueIds = remaining.map((issue) => issue.id)
        target.verify = { ...pending, issueIds: [], pendingFix: true, remainingIssueIds, at }
        settleReviewWatch(target)
        stopSlice(draft, sliceId, 'fix-limit', detail, at)
        target.blockedReason = { ...target.blockedReason, remainingIssueIds }
        return null
      })
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
      })
      await cancelClearedReminder({
        context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
      })
      return {
        ok: false,
        needsUser: true,
        reason: detail,
        kind: 'fix-limit',
        handoff: null,
        text: withDocWarning(
          `${sliceId} 停下来等你决定：${detail}\n这一轮的结论已经记在问题上，不用重新核实；加完修复轮次后 resolve 会直接用这些结论开修复轮。`,
          updated.docWarning
        )
      }
    }
    if (!v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
      // The verdicts already ran, so they are kept: only the dispatch that would open the fix round is
      // missing. The checklist shrinks to the items that still have no conclusion - here none - which is
      // how the next call knows it may go straight on to the fix round instead of asking a second time.
      return budgetStop('review-verify', {
        moduleDir,
        module: current,
        sliceId,
        slice: prospective,
        config: context.config,
        context,
        extra: (draft) => {
          const target = findSlice(draft, sliceId)
          target.issues = backlog.issues
          appendBacklog(draft, backlog.entries, legacyBacklog)
          settleReviewWatch(target)
          // `pendingDispatch` is what distinguishes "every conclusion is on record, only the dispatch is
          // missing" from "these items still have to be verified": the second one still lists its ids.
          target.verify = { ...pending, issueIds: [], pendingDispatch: true, at }
        }
      })
    }
    const dispatch = await checkDispatch({
      teams: context.teams,
      tools: context.tools,
      agent,
      config: context.config,
      role: 'task',
      nativeExecutor: nativeExecutorActive(context),
      signal: context.exec?.signal
    })
    if (!dispatch.ok) {
      return {
        ok: false,
        needsUser: true,
        reason: dispatch.problems.join('；'),
        handoff: null,
        text: dispatchText('review-verify', dispatch)
      }
    }
    const fixList = fixListOf(issues, partId)
    const opened = await openFixRound({
      moduleDir,
      module: current,
      slice,
      sliceId,
      partId,
      round,
      fixList,
      context,
      agent,
      mutate: (target, draft) => {
        target.issues = backlog.issues
        appendBacklog(draft, backlog.entries, legacyBacklog)
        delete target.verify
        settleReviewWatch(target)
      }
    })
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 第 ${round} 轮的核实做完了：${remaining.length} 个问题复现了，开一轮修复（要修 ${fixList.length} 个）。`,
      ...(pending.pendingDispatch === true
        ? ['这些结论是上一次核实记下的，这次只补了缺的派发，没有再问一遍。']
        : []),
      ...verdictLinesOf(verdicts, issues),
      ...backlogLinesOf(backlog.entries),
      ...fixRoundLinesOf(opened.prepared)
    ]
    if (opened.reminderNote !== null) lines.push(opened.reminderNote)
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: 'fixing',
      next: 'fix',
      verdictCounts: verdictCountsOf(verdicts),
      fixListIds: fixList.map((issue) => issue.id),
      backlogIds: backlog.entries.map((entry) => entry.from),
      fixTaskId: opened.prepared.fixTaskId,
      issuesPath: opened.prepared.issuesPath,
      findingsPath: opened.prepared.issuesPath,
      findingsSha12: await fileSha12Of(opened.prepared.issuesPath),
      implPath: opened.prepared.resultPath,
      taskBookPath: opened.prepared.taskBookPath,
      sha12: opened.prepared.sha12,
      handoff: {
        role: 'tasker',
        artifactPath: opened.prepared.taskBookPath,
        sha12: opened.prepared.sha12,
        schemaVersion: 1
      },
      dispatchMessage: opened.prepared.message,
      dispatchHint: opened.prepared.hint,
      ...(isPlainObject(opened.prepared.delivery) ? { delivery: opened.prepared.delivery } : {}),
      text: withDocWarning(lines.join('\n'), opened.updated.docWarning)
    }
  }
  const closed = await closeReviewRound({
    action: 'review-verify',
    moduleDir,
    current,
    slice,
    sliceId,
    context,
    agent,
    at,
    mutate: (target, draft) => {
      target.issues = backlog.issues
      appendBacklog(draft, backlog.entries, legacyBacklog)
      delete target.verify
      settleReviewWatch(target)
    }
  })
  if (closed.outcome === 'budget') return withBoardNote(closed.stopped, closed.finished.warning)
  if (closed.outcome === 'recovery-ready') {
    const recovered = findSlice(closed.updated.module, sliceId)
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: recovered.status,
      next: 'review-render',
      recoveryPending: true,
      verdictCounts: verdictCountsOf(verdicts),
      backlogIds: backlog.entries.map((entry) => entry.from),
      handoff: await storedReviewHandoffOf(recovered),
      text: withDocWarning(withBoardNote([
        `${sliceId} 第 ${round} 轮恢复核实已经处理完，没有待修的已确认阻塞项。`,
        ...verdictLinesOf(verdicts, issues),
        ...backlogLinesOf(backlog.entries),
        '没有自动推进或派发下一段。用户明确要求继续后，再调用 review-render 衔接下一段。'
      ].join('\n'), closed.finished.warning), closed.updated.docWarning)
    }
  }
  const why = [
    ...verdictLinesOf(verdicts, issues),
    '为什么不算：见上面每条的结论和证据；驳回的已经关掉，降级的改成 🟡、不再是阻塞项。',
    ...backlogLinesOf(backlog.entries),
    ...(pending.pendingDispatch === true
      ? ['这些结论是上一次核实记下的，这次只补了缺的派发，没有再问一遍。']
      : [])
  ]
  if (closed.outcome === 'next-part') {
    const headline = `${sliceId} 第 ${round} 轮的核实做完了：没有待修的已确认阻塞项，这一段算过，进入下一段 ${closed.prepared.nextPart.id}（${String(closed.prepared.nextPart.text ?? '')}）。`
    if (closed.prepared.manual === true) {
      return {
        ok: true,
        action: 'review-verify',
        sliceId,
        round,
        status: 'implementing',
        next: 'implement',
        partId: closed.prepared.nextPart.id,
        manual: true,
        verdictCounts: verdictCountsOf(verdicts),
        handoff: null,
        text: withDocWarning(withBoardNote(
          [headline, ...why, '这一片的实施是手动模式：不派 Tasker、不建任务、不扣派发次数；改完后直接调用 check。']
            .join('\n'), closed.finished.warning
        ), closed.updated.docWarning)
      }
    }
    const lines = [
      headline,
      ...why,
      `任务书：${closed.prepared.taskBookPath}`,
      `任务书指纹：${closed.prepared.sha12}`,
      '',
      `下一步：把下面这段消息原样发给同一个 Tasker ${closed.prepared.hint.name}。`,
      '',
      closed.prepared.message,
      '',
      `派发参数：${closed.prepared.hint.example}`
    ]
    if (closed.reminderNote !== null) lines.push(closed.reminderNote)
    return {
      ok: true,
      action: 'review-verify',
      sliceId,
      round,
      status: 'implementing',
      // The next part starts from `implementing`: it has to be written and checked, so the next step is
      // the Tasker's round, never the report of a reviewed Slice.
      next: 'implement',
      partId: closed.prepared.nextPart.id,
      implTaskId: closed.prepared.implTaskId,
      taskBookPath: closed.prepared.taskBookPath,
      sha12: closed.prepared.sha12,
      implPath: closed.prepared.resultPath,
      verdictCounts: verdictCountsOf(verdicts),
      handoff: {
        role: 'tasker',
        artifactPath: closed.prepared.taskBookPath,
        sha12: closed.prepared.sha12,
        schemaVersion: 1
      },
      dispatchMessage: closed.prepared.message,
      dispatchHint: closed.prepared.hint,
      ...(isPlainObject(closed.prepared.delivery) ? { delivery: closed.prepared.delivery } : {}),
      text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished.warning), closed.updated.docWarning)
    }
  }
  const lines = [
    `${sliceId} 第 ${round} 轮的核实做完了：没有待修的已确认阻塞项，这一轮算过（没扣派发次数、没开修复轮）。`,
    ...why,
    '下一步：调用 report 生成阶段报告。'
  ]
  return {
    ok: true,
    action: 'review-verify',
    sliceId,
    round,
    status: 'reviewed',
    next: 'reviewed',
    verdictCounts: verdictCountsOf(verdicts),
    backlogIds: backlog.entries.map((entry) => entry.from),
    handoff: await storedReviewHandoffOf(findSlice(closed.updated.module, sliceId)),
    text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished.warning), closed.updated.docWarning)
  }
}

/** How many verdicts of each kind one call gave. */
function verdictCountsOf(verdicts) {
  const counts = { confirmed: 0, refuted: 0, downgrade: 0, unverified: 0 }
  for (const verdict of Array.isArray(verdicts) ? verdicts : []) {
    if (Object.prototype.hasOwnProperty.call(counts, verdict?.result)) counts[verdict.result] += 1
  }
  return counts
}

/** Status to restore when a budget stop did not come from the review step. */
function restoreStatusForResolve(fromStatus) {
  // `verifying` is on the list because a fix round that ran out of dispatches stops while the Lead is
  // still holding the verdicts: lifting that stop has to go back to the verification, not to a check.
  const allowed = ['planned', 'designing', 'designed', 'implementing', 'fixing', 'checked', 'verifying']
  return allowed.includes(fromStatus) ? fromStatus : 'implementing'
}

/**
 * Which action the Lead calls next after a budget stop was lifted. A Slice that stopped while it was
 * still being designed has no design to confirm yet, and an outdated design has to be redone first.
 * @param status - the status the stop was lifted back to
 * @param slice - the Slice record, for the outdated-design flag
 * @returns the action name
 */
function actionForRestoredStatus(status, slice) {
  if (status === 'planned' || status === 'designing') return 'slice-start'
  if (status === 'designed') return slice?.designStale === true ? 'slice-start' : 'design-confirm'
  if (status === 'checked') return 'review-render'
  if (status === 'verifying') return 'review-verify'
  return 'check'
}

/** Statuses a Slice can be put back to when the dependency it was waiting on got reverted. */
const REVERT_RESTORE_STATUSES = [
  'planned', 'designing', 'designed', 'implementing', 'fixing', 'checked', 'reviewing', 'verifying',
  'reviewed', 'delivered'
]

/**
 * Where a Slice goes back to when its dependency's revert stop is lifted. Nothing about the work
 * itself changed, so the status it stopped from is the status it continues in; a record that names
 * no usable status falls back to `implementing`, which every later action can continue from.
 * @param slice - the stopped Slice record
 * @returns a Slice status
 */
function restoreAfterDependencyRevert(slice) {
  const recorded = slice?.blockedReason?.previousStatus ?? slice?.blockedReason?.fromStatus
  return REVERT_RESTORE_STATUSES.includes(recorded) ? recorded : 'implementing'
}

/** The action that continues a Slice restored to one status. */
function nextActionForRestoredStatus(status, slice) {
  if (status === 'reviewing') return 'review-ingest'
  if (status === 'reviewed') return 'report'
  if (status === 'delivered') return 'accept'
  return actionForRestoredStatus(status, slice)
}

/** Read the optional `issueOutcomes` of `resolve`. */
function validateOutcomes(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail('参数 issueOutcomes 必须是数组')
  return value.map((item, index) => {
    const where = `参数 issueOutcomes[${index}]`
    if (!isPlainObject(item)) fail(`${where} 必须是对象`)
    const id = requireText(item, 'id', `${where}.id`)
    if (!OUTCOMES.includes(item.outcome)) fail(`${where}.outcome 必须是 fix、user-rejected 或 backlog`)
    return { id, outcome: item.outcome }
  })
}

/** A non-negative integer parameter, or its default. */
function nonNegativeInteger(params, key) {
  const value = params?.[key]
  if (value === undefined || value === null) return 0
  if (!Number.isInteger(value) || value < 0) fail(`参数 ${key} 必须是非负整数`)
  return value
}

/**
 * Action `resolve`: the user decided how to handle a stopped Slice. Record the outcomes, maybe add
 * budget, lift the stop and continue with a fix round or with the reviewed state.
 * @param params - `{ moduleDir, sliceId, userQuote, issueOutcomes, addFixRounds, addDispatches }`
 * @param context - action context
 * @returns the next step, or a new stop with its reason
 */
/** Whether one open problem carries a repair package a Fixer can execute and the evidence to hand it. */
function fixableRepairIssueOf(issue) {
  const repair = latestRepairOf(issue)
  if (repair === null) return false
  // Acceptance cases alone are not a method: a package that only carries cases has nothing the Fixer
  // could execute (the arbitration route is the only one that may demand a cases-only package).
  const usable = repair.solution !== null || repair.principle !== null || repair.patch !== null
  const evidence = [issue?.evidence, issue?.verifyEvidence]
    .some((text) => typeof text === 'string' && text.trim() !== '')
  return usable && evidence
}

/** The stop kind of a new-protocol resolve that has to hand the decision back to the user. */
function newFlowStopKindOf(reason) {
  const text = String(reason ?? '')
  if (text.includes('契约')) return 'review-contract'
  if (text.includes('预算')) return 'budget'
  return 'fix-limit'
}

/**
 * The plan the same decision would get when the exhausted dispatch or fix-round budget no longer
 * blocks it, or null when the stop remains for another reason. Read-only: it lets a user-fix decision
 * tell a stop that only the used-up budget causes from an undecided contract, an arbitration already
 * spent or an A1 policy stop, so only the former checks its actual fix sources before the ruling and
 * the stop are written. The budget counters are lifted in a copy (and the matching limit kept at least
 * one), so a mode cap or a zeroed user budget cannot keep the counter exhausted inside the probe.
 * @param options - `{ plan, slice, partId, mode, issues, round, budget }`
 * @returns the first plan that no longer stops, or null when another stop survives every probe
 */
function budgetRelievedPlanOf({ plan, slice, partId, mode, issues, round, budget }) {
  if (plan?.action !== 'stop') return null
  const usage = isPlainObject(slice?.usage) ? slice.usage : {}
  const current = isPlainObject(usage[partId])
    ? usage[partId]
    : {
      dispatches: partId === slice?.id && Number.isInteger(slice?.dispatches) ? slice.dispatches : 0,
      fixRounds: 0
    }
  const base = isPlainObject(budget) ? budget : {}
  const withRoom = (dispatchRoom, fixRoundRoom) => {
    const probeUsage = { ...current }
    if (dispatchRoom) probeUsage.dispatches = 0
    if (fixRoundRoom) probeUsage.fixRounds = 0
    return planConvergence({
      slice: { ...slice, usage: { ...usage, [partId]: probeUsage } },
      part: partId,
      mode,
      issues,
      round,
      budget: {
        ...base,
        ...(dispatchRoom
          ? { dispatches: Math.max(1, Number.isInteger(base.dispatches) ? base.dispatches : 1) }
          : {}),
        ...(fixRoundRoom
          ? { fixRounds: Math.max(1, Number.isInteger(base.fixRounds) ? base.fixRounds : 1) }
          : {})
      }
    })
  }
  // Dispatch room alone, fix-round room alone, then both: the first plan that no longer stops names
  // the candidates the budget really keeps waiting. A stop that survives every probe is another stop.
  for (const [dispatchRoom, fixRoundRoom] of [[true, false], [false, true], [true, true]]) {
    const relieved = withRoom(dispatchRoom, fixRoundRoom)
    if (relieved.action !== 'stop') return relieved
  }
  return null
}

/**
 * The decision of one new-protocol `resolve`, in the same shape `decideNext` returns so the existing
 * branches keep their behaviour. The policy answers come from `planConvergence`; the user's rulings are
 * applied on top of it: a problem the user said to fix never turns into a backlog entry, a required
 * independent final review with no allowance left is never bypassed, and the mode's fixed round
 * allowance caps every regular fix round this action could open (the plan skips that cap for an
 * unverified blocker, which must not become a way around it).
 * @param options - `{ module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget, config }`;
 *   `issues` are the stored records after the user's rulings were applied, `sourceIssues` the records
 *   before that (they still say whether a problem is a question or was left unverified)
 * @returns `{ next, kind, detail, fixList, verifyList, backlogList }`
 */
function resolveNewFlowNext({ module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget, config = null }) {
  // A V2 round with stored grading is decided from the frozen policy and the recorded groups; the old
  // plan below only serves the older reviewFlow 2 generation and V2 records without stored grading.
  const v2 = resolveV2Next({
    module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget, config
  })
  if (v2 !== null) return v2
  const mode = modeOf(module, slice)
  const limits = convergenceLimitsOf({ mode, budget })
  const usage = usageOf(slice, partId)
  const plan = planConvergence({ slice, part: partId, mode, issues, round, budget })
  const decided = decidedIds instanceof Set ? decidedIds : new Set(Array.isArray(decidedIds) ? decidedIds : [])
  const sourceById = new Map((Array.isArray(sourceIssues) ? sourceIssues : [])
    .filter((issue) => typeof issue?.id === 'string')
    .map((issue) => [issue.id, issue]))
  /** Whether the stored record cannot be repaired from old evidence: a question or an unverified item. */
  const unsettledOf = (issue) => {
    const source = sourceById.get(issue?.id) ?? issue
    if (source?.question === true || source?.status === 'question') return true
    return source?.verifyResult === 'unverified'
  }
  const openPart = issues.filter((issue) => issue?.part === partId && issue?.status !== 'closed')
  const blockerList = openPart.filter((issue) => plan.blockers.includes(issue?.id))
  const backlogList = issues.filter((issue) => plan.backlog.includes(issue?.id) && !decided.has(issue?.id))
  const userFix = openPart.filter((issue) => decided.has(issue?.id))
  const fixRoundLeft = usage.fixRounds < limits.fixRounds
  const stopOf = (detail, kind = null) => ({
    next: 'stop', kind: kind ?? newFlowStopKindOf(detail), detail, fixList: [], verifyList: [], backlogList
  })
  // review-render stops when a required independent final review has no allowance left; resolve must
  // not accept the same round without it either.
  if (independentReviewRequiredFor(openPart) && usage.independentReviews >= 1) {
    return stopOf(`${sliceId} 还有需要独立终审的问题，而这一段的独立终审额度已经用过一次：不能绕过独立终审放行，等用户决定。`)
  }
  if (userFix.length > 0) {
    const fixable = userFix.filter(fixableRepairIssueOf)
    /**
     * The fix list the same decision would hand out once the budget no longer blocks it: the actual
     * blockers of that plan plus the user-fixed items that carry an executable package. Null when
     * something else would still stop the fix round (an unfixable item, a question or an unverified
     * blocker): the budget is then not the only reason the fix stays closed, so no source is checked.
     */
    const candidateFixListOf = (blockerIds) => {
      const ids = Array.isArray(blockerIds) ? blockerIds : []
      if (fixable.length !== userFix.length) return null
      if (userFix.some(unsettledOf)) return null
      const blockers = openPart.filter((issue) => ids.includes(issue?.id))
      if (blockers.some((issue) => unsettledOf(issue) || !fixableRepairIssueOf(issue))) return null
      const fixList = [...blockers]
      for (const issue of fixable) {
        if (!fixList.some((item) => item.id === issue.id)) fixList.push(issue)
      }
      return fixList
    }
    // A single user-fixed item never carries the round past another stop of the same plan: an undecided
    // contract or another root the policy still refuses keeps the whole decision stopped.
    if (plan.action === 'stop') {
      // When only the exhausted dispatch / fix-round budget stops the plan, the ruling and the new stop
      // must not be written before the real fix sources of the candidate list are checked: run the same
      // read-only check the `next: 'fix'` branch runs. Another stop keeps its own path untouched.
      const relieved = budgetRelievedPlanOf({ plan, slice, partId, mode, issues, round, budget })
      if (relieved !== null) {
        const fixList = candidateFixListOf(relieved.blockers)
        if (fixList !== null) resolveFixIssueIssuancesOf({ slice, partId, round, fixList })
      }
      return stopOf(plan.reason)
    }
    // A user-fixed problem without an executable package is not silently dropped from the round: the
    // whole decision stops so nothing the user asked for is left behind.
    if (fixable.length !== userFix.length) {
      return stopOf(`用户要求修的问题 ${userFix.map((issue) => issue.id).join('、')} 缺少可执行的修复包或证据：`
        + '不能自动修复，也不能转成待办。', 'review-contract')
    }
    const unsettled = userFix.filter(unsettledOf)
    if (unsettled.length > 0) {
      return stopOf(`用户要求修的问题 ${unsettled.map((issue) => issue.id).join('、')} 还是疑问或未核实：`
        + '不能拿旧证据直接自动修复，先把核实做完或等用户决定。', 'review-contract')
    }
    if (!fixRoundLeft) {
      // A fix round the user asked for but the round budget refuses to open has the same problem: check
      // the actual sources of the candidate list before `resolve` records the ruling and the stop.
      const fixList = candidateFixListOf(plan.blockers)
      if (fixList !== null) resolveFixIssueIssuancesOf({ slice, partId, round, fixList })
      return stopOf(`${sliceId} 这一段可用的常规修复轮次已经用完（${usage.fixRounds}/${limits.fixRounds}，${mode} 模式）：`
        + '用户明确要修的问题也不能再自动开一轮修复，等用户决定。')
    }
    const unsettledBlockers = blockerList.filter((issue) => unsettledOf(issue) || !fixableRepairIssueOf(issue))
    if (unsettledBlockers.length > 0) {
      return stopOf(`还有阻塞项 ${unsettledBlockers.map((issue) => issue.id).join('、')} 缺少可执行的修复包或证据：`
        + '不能自动修复，也不能当通过。', 'review-contract')
    }
    const fixList = [...blockerList]
    for (const issue of fixable) {
      if (!fixList.some((item) => item.id === issue.id)) fixList.push(issue)
    }
    return { next: 'fix', kind: null, detail: null, fixList, verifyList: [], backlogList }
  }
  if (plan.action === 'done') {
    return { next: 'reviewed', kind: null, detail: null, fixList: [], verifyList: [], backlogList }
  }
  if (plan.action === 'stop') return stopOf(plan.reason)
  if (plan.action === 'verify' && !fixRoundLeft) {
    // The plan keeps answering `verify` for an unverified blocker without reading the fix allowance, so
    // the mode cap is enforced here before the round is handed back to the automatic path.
    return stopOf(`${sliceId} 这一段可用的常规修复轮次已经用完（${usage.fixRounds}/${limits.fixRounds}，${mode} 模式），`
      + '还有问题没有收口：不能继续自动核实/修复，等用户决定。')
  }
  return { next: 'verify', kind: null, detail: null, fixList: [], verifyList: blockerList, backlogList }
}

export async function resolve(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'resolve', params)
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote')
  const agent = requireAgent(context)
  const outcomes = validateOutcomes(params.issueOutcomes)
  const addFixRounds = nonNegativeInteger(params, 'addFixRounds')
  const addDispatches = nonNegativeInteger(params, 'addDispatches')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // A damaged delivery record stops the user's ruling instead of being carried on as an old Slice.
  const brokenDelivery = deliveryProblemOf(slice)
  if (brokenDelivery !== null) fail(brokenDelivery)
  // A formal V2 Slice's dispatch total is owned by the frozen policy and the delivery ledger. Adding a
  // number here would only write a pseudo-allowance the ledger never sees, so the parameter is refused
  // before any state is read or written; the old generations and isolated exercises keep their meaning.
  if (addDispatches > 0 && isTeamDelivery(slice) && v2DispatchAccounted(slice)) {
    fail(`${sliceId} 是正式 V2 交付：正式派发额度由冻结政策和交付账本决定，不能用 resolve.addDispatches `
      + '增加或声称增加额度；这次没有写任何状态。需要加额时只能按正式交付政策的更新流程处理。')
  }
  const taskGuidance = params.taskGuidance
  if (taskGuidance !== undefined) {
    const guidanceProblem = taskGuidanceEntryProblemOf({ taskGuidance, context, slice })
    if (guidanceProblem !== '') fail(guidanceProblem)
    if (slice.status !== 'blocked') {
      fail(`${sliceId} 这次 resolve 不是解除评审停下并进入开修复轮的分支：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    const stopKindForGuidance = slice.blockedReason?.kind
    if (!STOP_KINDS.includes(stopKindForGuidance) || stopKindForGuidance === 'budget') {
      fail(`${sliceId} 这次 resolve 不会进入开修复轮分支（${String(stopKindForGuidance ?? '未知')}）：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
  }
  const partId = usageKey(slice)
  const round = latestReviewRound(slice)
  const signal = isPlainObject(context?.exec) ? context.exec.signal ?? null : null
  /**
   * Every state write of this action goes through here. A host that cancelled the call while it waited
   * for the directory lock, while the candidates were prepared, or before the retry that follows a busy
   * rename publishes nothing; a call that was not cancelled is unchanged, and a retry still publishes
   * exactly once.
   * @param mutate - the synchronous mutation of the draft
   * @param options - the caller's own `updateModule` options
   * @param gate - the trusted project-authorization gate of a V2 Slice, or null
   * @returns the `updateModule` result
   */
  const writeModule = (mutate, options = {}, gate = null) => {
    const write = interruptedWriteOf({ signal, mutate, options, gate })
    return updateModule(moduleDir, current.revision, write.mutate, write.options)
  }
  /**
   * The item-by-item approval of a batch of ended dependencies, or null when this batch keeps the
   * existing single-answer path (one item, or a batch without any real V2 record).
   *
   * A direct dependency whose own delivery record cannot be read is refused before either path is taken:
   * one quote or one question per item would both turn that record into a waiver.
   * @param ended - `unwaivedEndedDependenciesOf` result
   * @returns the approval result, or null
   */
  const askDependencies = async (ended) => {
    assertDependencyWaivable({ module: current, slice, sliceId })
    return perItemApprovalRequiredOf({ module: current, slice, entries: ended })
      ? askEndedDependencyApprovals({
        moduleDir, module: current, slice, sliceId, entries: ended, userQuote, context, revision: current.revision
      })
      : null
  }
  /**
   * The waiver record of one dependency. An item approved through the trusted question seam keeps the
   * call and the exact question that approved it, so the record says which answer it came from.
   * @param id - the dependency id
   * @param at - when the answer was given
   * @param approval - the approval result, or null for the existing path
   * @returns the stored waiver record
   */
  const waiverRecordOf = (id, at, approval) => {
    if (approval === null) return { at, quote: userQuote }
    const asked = approval.asked.find((item) => item.id === id)
    return {
      at,
      quote: userQuote,
      approval: {
        callId: approval.callId,
        questionId: asked?.questionId ?? '',
        revision: current.revision
      }
    }
  }
  /**
   * The last check before the document is published: the locked source record still has to carry exactly
   * the batch the user answered about.
   * @param ended - the batch that was asked
   * @returns `updateModule` options, or `{}` for the existing path
   */
  const approvalWriteOptionsOf = (ended, approval) => (approval === null ? {} : {
    select: (selection = {}) => {
      assertDependencyApprovalCurrent({ original: selection?.original ?? null, sliceId, entries: ended })
      return 0
    }
  })
  if (slice.status !== 'blocked') {
    // A Slice that is not stopped can still need the user's answer about a dependency that ended without
    // delivering. The user's "continue without waiting for it" is recorded here, so the next advancing
    // action passes instead of refusing; this is the only way out of that state for a Slice that already
    // left `blocked` through another stop.
    const ended = unwaivedEndedDependenciesOf(current, slice)
    if (ended.length === 0) {
      fail(`${sliceId} 现在的状态是${statusText(slice.status)}，处理停下只用于等你决定的 Slice`)
    }
    // A batch that contains a real V2 record is asked item by item; the answers are collected before
    // anything is written, and one write records only the items the user approved.
    const approval = await askDependencies(ended)
    const approvedIds = approval === null ? ended.map((entry) => entry.id) : approval.approved
    const pendingIds = approval === null ? [] : approval.rejected
    const at = currentTime(context)
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      const waivers = isPlainObject(target.dependencyWaivers) ? { ...target.dependencyWaivers } : {}
      for (const id of approvedIds) waivers[id] = waiverRecordOf(id, at, approval)
      target.dependencyWaivers = waivers
      return null
    }, approvalWriteOptionsOf(ended, approval), approval?.gate ?? null)
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      waived: approvedIds,
      ...(pendingIds.length > 0 ? { pending: pendingIds } : {}),
      handoff: null,
      text: withDocWarning([
        `${sliceId} 不会等这些已经结束的依赖了：${ended.filter((entry) => approvedIds.includes(entry.id)).map((entry) => `${entry.id}（${statusText(entry.status)}）`).join('、')}；用户原话已记下。`,
        ...(pendingIds.length === 0
          ? []
          : [`还有 ${pendingIds.join('、')} 没有获批：它们仍然挡住 ${sliceId}，可以再次调用 resolve 逐项处理。`]),
        `下一步：按 ${sliceId} 现在的状态继续（status 看下一步）。`
      ].join('\n'), updated.docWarning)
    }
  }
  const stopKind = slice.blockedReason?.kind
  if (stopKind === 'scope') {
    fail(`${sliceId} 是范围停下，请用 scope-add 把路径补进范围后继续；resolve 只处理评审相关的停下`)
  }
  if (stopKind === 'contract') {
    fail(`${sliceId} 是契约停下，请用 decide 记下用户的决定后继续；resolve 只处理评审相关的停下`)
  }
  if (stopKind === 'budget' && isTeamDelivery(slice) && v2DispatchAccounted(slice)) {
    // Lifting an unreceived or received budget stop here would unlock a formal ledger whose dispatch
    // total did not increase. The frozen policy and delivery ledger own that total; resolve cannot add
    // to it or act as if it had, so the stop stays and no state is written.
    fail(`${sliceId} 是正式 V2 的预算停下：正式派发额度由冻结政策和交付账本决定，resolve 不能加额、`
      + '也不能绕过实际没增加的账本解锁；这次没有写任何状态。')
  }
  if (stopKind === 'dependency-reverted' || stopKind === 'dependency-abandoned') {
    // Nothing was reviewed and no code of this Slice changed: the dependency it built on is gone. Lifting
    // the stop only puts the Slice back where it stopped, so no dispatch is counted and no budget is
    // spent - the user still has to say what should happen to this Slice's work, and is told whether that
    // dependency was taken back or abandoned.
    const restoreTo = restoreAfterDependencyRevert(slice)
    const stoppedFrom = slice.blockedReason?.fromStatus ?? null
    const ended = unwaivedEndedDependenciesOf(current, slice)
    const approval = await askDependencies(ended)
    const approvedIds = approval === null ? ended.map((entry) => entry.id) : approval.approved
    const pendingIds = approval === null ? [] : approval.rejected
    // One quote used to lift the stop and waive every ended dependency at once. A batch that was asked
    // item by item and only partly approved keeps the stop: the items the user refused still block, and a
    // Slice that still waits for an ended dependency must not become acceptable or dependable again.
    const lift = pendingIds.length === 0
    const at = currentTime(context)
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      if (lift) {
        resolveStop(draft, sliceId, `用户：${userQuote}`, at)
        target.status = restoreTo
      }
      if (approvedIds.length > 0) {
        // The user decided this Slice continues without waiting for the dependencies that ended without
        // delivering. The approved ones are recorded together, so a second one cannot block the next start
        // again.
        const waivers = isPlainObject(target.dependencyWaivers) ? { ...target.dependencyWaivers } : {}
        for (const id of approvedIds) waivers[id] = waiverRecordOf(id, at, approval)
        target.dependencyWaivers = waivers
      }
      return null
    }, approvalWriteOptionsOf(ended, approval), approval?.gate ?? null)
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    const restored = findSlice(updated.module, sliceId)
    const nextAction = nextActionForRestoredStatus(restoreTo, restored)
    const why = stopKind === 'dependency-abandoned' ? '依赖放弃' : '依赖退回'
    if (!lift) {
      return {
        ok: true,
        action: 'resolve',
        sliceId,
        status: restored.status,
        waived: approvedIds,
        pending: pendingIds,
        handoff: null,
        text: withDocWarning([
          `${sliceId} 只记下用户同意不等的 ${approvedIds.join('、')}；${pendingIds.join('、')} 没有获批，${why}的停下保持原样。`,
          `未获批的依赖仍然挡住 ${sliceId}：它没有回到可以直接验收、也不能被再下游依赖的状态。`,
          `下一步：就 ${pendingIds.join('、')} 再问一次用户，然后重新调用 resolve；也可以放弃这一片或 replan。`
        ].join('\n'), updated.docWarning)
      }
    }
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: restoreTo,
      restoredFrom: stoppedFrom,
      waived: approvedIds,
      handoff: null,
      text: withDocWarning([
        `${sliceId} ${why}的停下已经解除，状态回到${statusText(restoreTo)}。`,
        ...(approvedIds.length === 0
          ? []
          : [`已经记下用户同意这一片不等 ${approvedIds.join('、')}：以后开工或继续都不会再因为等它们而被拒。`]),
        `下一步：重新调用 ${nextAction}；这一段的改动不属于被${stopKind === 'dependency-abandoned' ? '放弃' : '退回'}的那一段，`
          + '要不要留在工作区由用户决定。'
      ].join('\n'), updated.docWarning)
    }
  }
  if (!STOP_KINDS.includes(stopKind)) {
    fail(`${sliceId} 停下的原因不支持 resolve：${String(stopKind ?? '未知')}`)
  }
  const dispatch = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'task',
    nativeExecutor: nativeExecutorActive(context),
    signal: context.exec?.signal
  })
  if (!dispatch.ok) {
    if (taskGuidance !== undefined) {
      fail(`${sliceId} 这次 resolve 没有进入开修复轮分支（派发能力检查未通过）：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
    }
    return { ok: false, needsUser: true, reason: dispatch.problems.join('；'), text: dispatchText('resolve', dispatch) }
  }
  // The budget that ran out may belong to another part than the one the Slice is on: a stop taken
  // while moving on names the next part, and the dispatches the user adds have to land there. Both
  // kinds of budget stop read this, so it is computed before the stop is lifted.
  const budgetKey = typeof slice.blockedReason?.budgetKey === 'string' && slice.blockedReason.budgetKey !== ''
    ? slice.blockedReason.budgetKey
    : partId
  const baseBudgetExtra = isPlainObject(slice.budgetExtra) ? { ...slice.budgetExtra } : {}
  const extra = isPlainObject(baseBudgetExtra[budgetKey])
    ? { ...baseBudgetExtra[budgetKey] }
    : { dispatches: 0, fixRounds: 0 }
  baseBudgetExtra[budgetKey] = {
    dispatches: (Number.isInteger(extra.dispatches) ? extra.dispatches : 0) + addDispatches,
    fixRounds: (Number.isInteger(extra.fixRounds) ? extra.fixRounds : 0) + addFixRounds
  }
  if (stopKind === 'budget' && slice.blockedReason?.unreceived === true) {
    // This round never delivered anything, so there is no conclusion to work from. Lifting the stop
    // only puts the Slice back in `reviewing` and points at review-render; no issue, count or
    // conclusion is touched, and the extra dispatches land on the same part.
    const at = currentTime(context)
    const stopFrom = slice.blockedReason?.fromStatus ?? null
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      target.budgetExtra = baseBudgetExtra
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      target.status = 'reviewing'
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    const usage = usageOf(findSlice(updated.module, sliceId), budgetKey)
    const limit = budgetOf(findSlice(updated.module, sliceId), context.config, budgetKey)
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 的预算停下已经解除：加了 ${addDispatches} 次（现在已派发 ${usage.dispatches}/${limit.dispatches} 次），状态回到审查中。`,
      '这一轮审查没有收到结果，所以没有结论可以沿用它还是重审；原来的问题和计数都没有动。',
      '下一步：重新调用 review-render，沿用原来的段、轮次和材料。'
    ]
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: 'reviewing',
      restoredFrom: stopFrom,
      handoff: null,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  const byId = new Map((Array.isArray(slice.issues) ? slice.issues : []).map((issue) => [issue?.id, issue]))
  const pendingStatuses = ['open', 'question', 'claimed-fixed']
  for (const outcome of outcomes) {
    const issue = byId.get(outcome.id)
    if (issue === undefined) fail(`参数 issueOutcomes 里的 ${outcome.id} 不是这个 Slice 的问题`)
    if (issue?.part !== partId) fail(`参数 issueOutcomes 里的 ${outcome.id} 不是当前这一段的问题`)
    if (!pendingStatuses.includes(issue?.status)) {
      fail(`参数 issueOutcomes 里的 ${outcome.id} 已经处理过了（状态：${String(issue?.status)}）`)
    }
  }
  const at = currentTime(context)
  const outcomeOf = new Map(outcomes.map((item) => [item.id, item.outcome]))
  /**
   * The user's ruling on one problem, kept as a ruling and never written into `verifyResult` /
   * `verifyEvidence`: those two say what the Lead really ran, this says what the user decided. The part
   * and the round travel with it, so a ruling made for one round cannot decide a later one, and a later
   * `resolve` can pick the same ruling up again after a stop that only asked for more budget.
   * @param outcome - one of `fix`, `user-rejected`, `backlog`
   * @returns the record stored as `issue.userDecision`
   */
  const decisionOf = (outcome) => ({ outcome, part: partId, round, basis: `用户：${userQuote}`, at })
  const backlogEntries = []
  const issues = (Array.isArray(slice.issues) ? slice.issues : []).map((issue) => {
    const outcome = outcomeOf.get(issue?.id)
    if (outcome === undefined) return issue
    if (outcome === 'fix') {
      // The user says a question has to be fixed too, so it stops being a question and the next round
      // hands it to a fix like any other problem.
      return {
        ...issue,
        status: 'open',
        question: false,
        disputes: 0,
        outcome: null,
        userDecision: decisionOf('fix')
      }
    }
    if (outcome === 'user-rejected') {
      return { ...issue, status: 'closed', outcome: 'user-rejected', userDecision: decisionOf('user-rejected') }
    }
    backlogEntries.push({ text: issue.issue, from: issue.id, at })
    return { ...issue, status: 'closed', outcome: 'backlog', userDecision: decisionOf('backlog') }
  })
  const prospective = { ...slice, issues, budgetExtra: baseBudgetExtra }
  const stopFrom = slice.blockedReason?.fromStatus ?? null
  const ingestStop = stopFrom === 'reviewing'
  // The rulings the user already gave in an earlier resolve are read back from the issues themselves:
  // a stop that only asked for more budget throws the parameters away, and the problem the user already
  // said has to be fixed must not come back as one that was never settled. `decidedIds` is the explicit
  // fix request of this call, whichever resolve path consumes it.
  const ruledFix = (issue) => issue?.userDecision?.outcome === 'fix'
    && issue?.userDecision?.part === partId
    && issue?.userDecision?.round === round
    && issue?.status !== 'closed'
  const decidedIds = [...new Set([
    ...outcomes.filter((outcome) => outcome.outcome === 'fix').map((outcome) => outcome.id),
    ...issues.filter(ruledFix).map((issue) => issue.id)
  ])]
  /**
   * The problems this decision took off the fix path (plain yellow problems and problems nobody could
   * run). The user answered this stop, so they become the module backlog in the same write that records
   * the user's rulings; a later `resolve` cannot lose them by reading a stale issue list.
   */
  let backlogPatch = null
  /** Record the user's decisions in the draft; the caller says which status comes out of it. */
  const applyDecisions = (target, draft) => {
    target.issues = issues
    target.budgetExtra = baseBudgetExtra
    if (backlogEntries.length > 0) {
      draft.backlog = [...(Array.isArray(draft.backlog) ? draft.backlog : []), ...backlogEntries]
    }
    if (backlogPatch !== null) {
      target.issues = backlogPatch.issues
      appendBacklog(draft, backlogPatch.entries)
    }
    // A budget change (a user who explicitly added repair rounds) can move the ordinary groups' allowed
    // outcomes while this round stays open: recompute and sync the current grading projection in this
    // very write, keeping the receipt original and every stored decision untouched.
    refreshGradingProjectionOnDraft(target, { module: current, config: context.config })
  }
  /**
   * Lift the old stop and stop again. The status is put back to the one the Slice stopped from, so
   * the new stop records the real origin (a budget stop caused by a review round has to keep
   * `reviewing`) instead of whatever the lifted stop mapped to. `stopSlice` then supersedes the old
   * record and reads the status from `blockedReason`.
   */
  const applyAndRestop = (target, draft) => {
    applyDecisions(target, draft)
    resolveStop(draft, sliceId, `用户：${userQuote}`, at)
    if (stopFrom !== null) target.status = stopFrom
  }
  if (stopKind === 'budget' && !ingestStop) {
    const restoreTo = restoreStatusForResolve(stopFrom)
    // A send-back the evidence step could not pay for is the one dispatch this stop remembers. The
    // dispatches the user just added are what pays for it, so this same call hands it out - counted
    // once, with the task of that step reopened - instead of leaving the Tasker nothing to pick up.
    const sendBack = slice.blockedReason?.pendingDispatch === true
    // A budget stop taken while the round was verifying (not an unreceived review round) can hide a
    // pending 合修 whose real fix list would be handed over once the added budget lifts the stop. When
    // this resolve explicitly asks to fix and the round already has received review results, the real
    // candidate fix list's issuance sources are checked read-only before any user ruling, budget or stop
    // is written: damaged or missing sources refuse with zero writes. Pure verification, no-fix calls and
    // the send-back dispatch path are not expanded.
    if (!sendBack && isConvergent(slice) && decidedIds.length > 0
      && Array.isArray(slice.reviews)
      && slice.reviews.some((review) => isPlainObject(review) && review.ingestedAt != null)) {
      const preview = resolveNewFlowNext({
        module: current, slice: prospective, sliceId, partId, round, issues,
        sourceIssues: Array.isArray(slice.issues) ? slice.issues : [], decidedIds,
        budget: budgetOf(prospective, context.config, partId), config: context.config
      })
      if (preview.next === 'fix') {
        resolveFixIssueIssuancesOf({ slice: prospective, partId, round, fixList: preview.fixList })
      }
    }
    if (sendBack && !v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
      const detail = `${sliceId} 还差一次派发才能把没交出去的退回补上（${budgetText(prospective, context.config)}）；要和用户商量后再加次数。`
      const updated = await writeModule((draft) => {
        const target = findSlice(draft, sliceId)
        applyAndRestop(target, draft)
        stopSlice(draft, sliceId, 'budget', detail, at)
        target.blockedReason = { ...target.blockedReason, pendingDispatch: true }
        return null
      })
      notifyMetrics(context, (metrics) => {
        metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
      })
      return {
        ok: false,
        needsUser: true,
        reason: detail,
        kind: 'budget',
        handoff: null,
        text: withDocWarning(`${sliceId} 还是停下来等你决定：${detail}`, updated.docWarning)
      }
    }
    const step = sendBack && !nativeExecutorActive(context)
      ? await restoreStepTask({ teams: context.teams, agent, slice, status: restoreTo, taskBookPaths: {} })
      : null
    // A paid send-back of a new-protocol Slice belongs to the executor bound to the part and to the round
    // of the check it overturns, exactly like a send-back the check or the evidence step could pay for
    // itself; the old protocol keeps its plain Tasker watch.
    const newFlowSendBack = isConvergent(slice)
    const boundExecutorName = newFlowSendBack && isPlainObject(slice.activeExecutor)
      ? String(slice.activeExecutor.name ?? '')
      : ''
    const sendBackCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
    const sendBackCheckRound = Number.isInteger(sendBackCheck?.round) ? sendBackCheck.round : null
    const sendBackRound = newFlowSendBack && stopFrom === 'fixing'
      ? (sendBackCheckRound ?? latestReviewRound(slice))
      : sendBackCheckRound
    const sendBackPart = newFlowSendBack && typeof sendBackCheck?.part === 'string' && sendBackCheck.part !== ''
      ? sendBackCheck.part
      : partId
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      applyDecisions(target, draft)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      target.status = restoreTo
      if (step !== null) {
        if (!v2DispatchAccounted(target)) countDispatch(target)
        // The send-back the user just paid for is a dispatch like any other: the same write hands the
        // task back to the Tasker and records the child the answer tells the Lead to message. It also
        // marks the overturned check entry, so the per-executor retry cap counts this real send-back.
        recordDispatchWatch(target, {
          role: 'tasker',
          name: newFlowSendBack && boundExecutorName !== ''
            ? boundExecutorName
            : childNameOf({ role: 'tasker', id: sliceId, slice }),
          part: newFlowSendBack ? sendBackPart : partId,
          round: newFlowSendBack ? sendBackRound : null,
          at,
          // The same judgment that answered the accounting of this send-back above decides its watch:
          // a dispatch the delivery ledger owns only exists once its attempt really started.
          controlled: v2DispatchAccounted(target)
        })
        if (newFlowSendBack) {
          const checks = Array.isArray(target.checks) ? target.checks : []
          if (checks.length > 0) {
            target.checks = checks.map((entry, index) => (index === checks.length - 1
              ? { ...entry, evidenceSendBack: true }
              : entry))
          }
        }
      }
      if (step !== null && step.board !== null) target.board = step.board
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    // The send-back the user just paid for is one dispatch, so its timer is arranged by the same call;
    // the timer of the dispatch it replaces is dropped first.
    let reminderNote = null
    if (step !== null) {
      const reminder = await armDispatchReminder({
        moduleDir,
        module: updated.module,
        sliceId,
        committedRevision: updated.module.revision,
        previousScheduleId,
        context,
        agent
      })
      reminderNote = dispatchReminderNote(reminder)
    }
    const restored = findSlice(updated.module, sliceId)
    const nextAction = actionForRestoredStatus(restoreTo, restored)
    const usage = usageOf(restored, budgetKey)
    const limit = budgetOf(restored, context.config, budgetKey)
    const warnings = step !== null && step.warning !== null ? [step.warning] : []
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 的预算停下已经解除：加了 ${addDispatches} 次（现在已派发 ${usage.dispatches}/${limit.dispatches} 次），状态回到${statusText(restoreTo)}。`,
      addFixRounds > 0 ? `另外加了 ${addFixRounds} 轮修复次数。` : null,
      sendBack
        ? `没交出去的那次退回已经补上了（算一次派发），Tasker 的任务：${String(step?.taskId ?? '没有任务编号')}。`
        : null,
      reminderNote,
      `下一步：重新调用 ${nextAction}。`,
      ...(warnings.length > 0 ? [`提醒：${warnings.join('；')}。`] : [])
    ].filter((line) => line !== null)
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: restoreTo,
      restoredFrom: stopFrom,
      handoff: null,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  // The user answered this stop, so the fix round may open straight from here for the blockers that are
  // already settled: the ones this round's verification answered, plus the ones the user ruled on item
  // by item (`outcome: fix`). Everything else still has to be run first, which `decideNext` decides.
  const nextBudget = budgetOf(prospective, context.config, partId)
  const next = isConvergent(slice)
    ? resolveNewFlowNext({
      module: current, slice: prospective, sliceId, partId, round, issues,
      sourceIssues: Array.isArray(slice.issues) ? slice.issues : [], decidedIds, budget: nextBudget,
      config: context.config
    })
    : decideNext(prospective, {
      budget: nextBudget,
      round,
      ignoreContract: true,
      skipVerify: true,
      decidedIds
    })
  if (taskGuidance !== undefined && next.next !== 'fix') {
    fail(`${sliceId} 这次 resolve 不会进入开修复轮分支（${String(next.next)}）：不能接收 taskGuidance；没有发起审批、没有记录、没有写书`)
  }
  if (next.next === 'stop') {
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      applyAndRestop(target, draft)
      stopSlice(draft, sliceId, next.kind, next.detail, at)
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    return {
      ok: false,
      needsUser: true,
      reason: next.detail,
      kind: next.kind,
      handoff: null,
      text: withDocWarning(`${sliceId} 还是停下来等你决定：${next.detail}`, updated.docWarning)
    }
  }
  // A graded V2 verification keeps its groups until the hard/missing/dispute items and the ordinary
  // choices are settled. Lifting a stop must not turn an ungraded plan's "nothing left" into a pass:
  // the Slice goes back to verification with the very same grading record and group blockers.
  const resolveVerify = isPlainObject(slice.verify) ? slice.verify : null
  const resolveGraded = isTeamDelivery(slice) && Array.isArray(resolveVerify?.groups)
  const resolveGradedLines = resolveGraded
    ? gradingBlockersOf(slice, {
      part: partId, round, generation: resolveVerify.generation,
      evidenceVersion: gradingTextOf(resolveVerify.evidenceVersion),
      candidateId: gradingTextOf(deliveryCandidateOf(slice)?.candidateId),
      groups: resolveVerify.groups
    })
    : []
  if (resolveGraded && resolveGradedLines.length > 0 && next.next !== 'verify' && next.next !== 'fix') {
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      applyDecisions(target, draft)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      target.status = 'verifying'
      const refreshed = isPlainObject(target.verify) ? target.verify : resolveVerify
      target.verify = {
        part: partId, round, issueIds: Array.isArray(refreshed.issueIds) ? refreshed.issueIds : [], at,
        generation: refreshed.generation, evidenceVersion: refreshed.evidenceVersion,
        groups: refreshed.groups
      }
      refreshGradingProjectionOnDraft(target, { module: current, config: context.config })
      if (isConvergent(slice)) delete target.frozenCases
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    const pendingChoices = pendingChoicesOfSlice(findSlice(updated.module, sliceId))
    const pendingHint = pendingChoicesHintOf(pendingChoices)
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: 'verifying',
      next: 'verify',
      round,
      verifyIds: Array.isArray(resolveVerify.issueIds) ? resolveVerify.issueIds : [],
      ...(pendingChoices === null ? {} : { pendingChoices }),
      handoff: null,
      text: withDocWarning([
        `${sliceId} 的停下已经解除，但这一轮按证据分级还有没处理的项，不能直接收口，状态回到核实：`,
        ...resolveGradedLines.map((line) => `- ${line}`),
        ...(pendingHint === '' ? [] : [pendingHint]),
        '原来的分组和证据版保持不变；下一步按未收口项继续处理，不会当成通过。'
      ].join('\n'), updated.docWarning)
    }
  }
  backlogPatch = backlogDecisionOf(issues, next.backlogList ?? [], at)
  if (next.next === 'verify') {
    // Lifting the stop is not a verdict on the blockers nobody ran: adding rounds or dispatches only
    // buys budget, so the Slice goes back to the verification with exactly the items that still have no
    // conclusion. The ones the user did rule on are already off the list, and their outcomes stay.
    const newFlowVerify = isConvergent(slice)
    const verifyList = Array.isArray(next.verifyList) ? next.verifyList : []
    const verifyIds = [...new Set(verifyList.map((issue) => issue.id))]
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      applyDecisions(target, draft)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      target.status = 'verifying'
      const refreshed = isPlainObject(target.verify) ? target.verify : null
      const gradedProjection = resolveGraded
        ? (refreshed !== null && Array.isArray(refreshed.groups) ? refreshed : resolveVerify)
        : null
      target.verify = {
        part: partId, round, issueIds: verifyIds, at,
        ...(gradedProjection !== null
          ? {
            generation: gradedProjection.generation, evidenceVersion: gradedProjection.evidenceVersion,
            groups: gradedProjection.groups
          }
          : {})
      }
      if (resolveGraded) refreshGradingProjectionOnDraft(target, { module: current, config: context.config })
      // Frozen machine evidence belongs to the fix round that was just checked; a new verification
      // round supersedes it instead of reopening the old machine pass.
      if (newFlowVerify) delete target.frozenCases
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    const lines = newFlowVerify
      ? [
        ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
        `${sliceId} 的停下已经解除：按新片策略还有 ${verifyIds.length} 个阻塞项要收口，回到核实，不直接开修复轮。`,
        '加预算、加修复轮次都不算对这些问题的裁决；技术结论由插件消费已收件的 Reviewer/Designer 证据，Lead 不用手写 verdicts。',
        ...backlogLinesOf(backlogPatch.entries),
        `下一步：调用 review-verify（不要传 verdicts）。`
      ]
      : [
        ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
        `${sliceId} 的停下已经解除，但还有 ${verifyIds.length} 个阻塞项没有实测结论，所以要回到核实，不是直接开修复轮。`,
        '加预算、加修复轮次都不算对这些问题的裁决；要先把它们跑一遍再说。',
        ...verifyChecklistOf({ sliceId, round, issues: verifyList, allIssues: issues }),
        ...backlogLinesOf(backlogPatch.entries),
        `下一步：调用 review-verify 交这 ${verifyIds.length} 条的结论。`
      ]
    const resolvedSlice = findSlice(updated.module, sliceId)
    const pendingChoices = pendingChoicesOfSlice(resolvedSlice)
    const pendingHint = pendingChoicesHintOf(pendingChoices)
    if (pendingHint !== '') lines.push(pendingHint)
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: 'verifying',
      next: 'verify',
      round,
      verifyIds,
      backlogIds: backlogPatch.entries.map((entry) => entry.from),
      ...(pendingChoices === null ? {} : { pendingChoices }),
      handoff: null,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  if (next.next === 'fix') {
    // Every new-protocol formal fix goes to a new Fixer; the old protocol keeps its own Tasker name.
    const newFlowFix = isConvergent(slice)
    // Each fix-list issue prints the guidance in the format its own actual source record was issued
    // under: its winning package's review round, or the archived arbitration receipt of that round when
    // the arbitration package won. An upgrade can leave an old-issued A beside a new-issued B; the same
    // version list keeps the single-version path byte for byte, and only a mixed list carries per-issue
    // versions. Any damaged source marker stops before the fix round opens.
    //
    // This validation has to run before the two gates below that write the Slice: a budget stop records
    // the user's ruling and a stop, and a moved-round refusal voids the round and clears its verify. A
    // source that cannot supply its issuance must leave those records and the user's ruling untouched
    // instead of consuming them first; valid sources keep both normal paths.
    const fixAdvice = newFlowFix
      ? resolveFixIssueIssuancesOf({ slice, partId, round, fixList: next.fixList })
      : null
    if (!v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
      return budgetStop('resolve', {
        moduleDir,
        module: current,
        sliceId,
        slice: prospective,
        config: context.config,
        context,
        extra: (draft) => {
          applyAndRestop(findSlice(draft, sliceId), draft)
        }
      })
    }
    // The fix round is paid for with the conclusions this round was taken back with, so the work tree has
    // to be the one the review judged. Waiting for the user is exactly where the tree gets edited, so this
    // is the last moment the check can catch it without spending a dispatch on code nobody reviewed.
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮'
    })
    const fixAdviceMixed = fixAdvice !== null
      && fixAdvice.versions.some((version) => version === ADVICE_VERSION_PATCHLESS)
      && fixAdvice.versions.some((version) => version !== ADVICE_VERSION_PATCHLESS)
    const fixAdvicePatchless = fixAdvice !== null
      && fixAdvice.versions.length > 0
      && fixAdvice.versions.every((version) => version === ADVICE_VERSION_PATCHLESS)
    const opened = await openFixRound({
      moduleDir,
      module: current,
      slice,
      sliceId,
      partId,
      round,
      fixList: next.fixList,
      context,
      agent,
      taskGuidance,
      ...(newFlowFix ? {
        reviewFlow: 2,
        transport: 'new',
        patchless: fixAdvicePatchless,
        ...(fixAdviceMixed ? { issueAdviceVersions: fixAdvice.versions } : {})
      } : {}),
      mutate: (target, draft) => {
        applyDecisions(target, draft)
        resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      }
    })
    const lines = [
      ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
      `${sliceId} 的停下已经解除，开一轮修复：要修 ${next.fixList.length} 个问题。`,
      ...backlogLinesOf(backlogPatch.entries),
      ...fixRoundLinesOf(opened.prepared)
    ]
    if (opened.reminderNote !== null) lines.push(opened.reminderNote)
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: 'fixing',
      fixListIds: next.fixList.map((issue) => issue.id),
      backlogIds: backlogPatch.entries.map((entry) => entry.from),
      issuesPath: opened.prepared.issuesPath,
      findingsPath: opened.prepared.issuesPath,
      findingsSha12: await fileSha12Of(opened.prepared.issuesPath),
      implPath: opened.prepared.resultPath,
      taskBookPath: opened.prepared.taskBookPath,
      sha12: opened.prepared.sha12,
      handoff: {
        role: 'tasker',
        artifactPath: opened.prepared.taskBookPath,
        sha12: opened.prepared.sha12,
        schemaVersion: 1
      },
      dispatchMessage: opened.prepared.message,
      dispatchHint: opened.prepared.hint,
      ...(isPlainObject(opened.prepared.delivery) ? { delivery: opened.prepared.delivery } : {}),
      text: withDocWarning(lines.join('\n'), opened.updated.docWarning)
    }
  }
  // No blocker left: the part passes, so the Slice either moves to the next part or is reviewed.
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
  if (hasNextPart && isPlainObject(slice.reviewRecovery)) {
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      applyDecisions(target, draft)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      parkRecoveredPart(target, at)
      // Frozen machine evidence belongs to the fix round that was just checked, never to the recovered
      // continuation.
      if (isConvergent(slice)) delete target.frozenCases
      return null
    })
    const recovered = findSlice(updated.module, sliceId)
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: recovered.status,
      next: 'review-render',
      recoveryPending: true,
      backlogIds: backlogPatch.entries.map((entry) => entry.from),
      handoff: await storedReviewHandoffOf(recovered),
      text: withDocWarning([
        `${sliceId} 的停下已经解除，恢复段没有必须处理的问题了。`,
        ...backlogLinesOf(backlogPatch.entries),
        '没有自动推进或派发下一段。用户明确要求继续后，再调用 review-render。'
      ].join('\n'), updated.docWarning)
    }
  }
  if (hasNextPart) {
    // Moving to the next part closes this one with the commit of the round that was taken back, so the
    // same snapshot check the fix round does belongs here: a commit taken from a moved tree would be the
    // diff base of everything the next part builds on.
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '换到下一段'
    })
    // The prospective carries the dispatches this call added, so the next part is judged with the
    // budget the user just agreed to. A manual Slice never dispatches the next part.
    const prepared = await prepareNextPart({ moduleDir, module: current, slice: prospective, context, agent })
    if (prepared.budgetStopped === true) {
      // The part is not switched and the board is left alone: only the user's decisions and the new
      // stop are written, so the next resolve can try the same step again after more dispatches.
      return budgetStop('resolve', {
        moduleDir,
        module: current,
        sliceId,
        slice: prepared.prospective,
        config: context.config,
        context,
        extra: (draft) => {
          applyAndRestop(findSlice(draft, sliceId), draft)
        },
        budgetKey: usageKey(prepared.prospective)
      })
    }
    const previousScheduleId = dispatchWatchScheduleIdOf(slice)
    const updated = await writeModule((draft) => {
      const target = findSlice(draft, sliceId)
      applyDecisions(target, draft)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      // Same source as every other pass: the commit of the round that was actually taken back, read from
      // the draft so a receipt recorded by this very write is never skipped.
      const doneCommit = latestReviewCommitOf(target)
      const targetParts = Array.isArray(target.parts) ? target.parts : []
      target.parts = targetParts.map((part, index) => (index === slice.currentPart
        ? { ...part, doneCommit }
        : part))
      target.currentPart = slice.currentPart + 1
      target.status = 'implementing'
      delete target.pendingNextPart
      pointActiveExecutorAt(target, slice, {
        sliceId, partIndex: slice.currentPart + 1, manual: prepared.manual === true
      })
      if (prepared.manual === true) return null
      if (!v2DispatchAccounted(target)) countDispatch(target)
      // The next part is handed to the Tasker in this write, so it is watched like the first one.
      recordDispatchWatch(target, {
        role: 'tasker',
        name: childNameOf({ role: 'tasker', id: sliceId, slice }),
        part: prepared.nextPart?.id ?? null,
        round: null,
        at,
        controlled: prepared.controlled === true
      })
      if (prepared.board !== null) target.board = prepared.board
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
      if (prepared.manual !== true) {
        const rel = sliceRelPath(join(moduleDir, sliceId), prepared?.taskBookPath ?? '')
        if (rel !== null && Number.isSafeInteger(prepared?.taskBookBytes)) {
          metrics.recordArtifacts?.({
            moduleDir,
            module: updated.module,
            sliceId,
            at,
            items: [{ category: 'tasks', relPath: rel, bytes: prepared.taskBookBytes }]
          })
        }
        if (typeof prepared?.taskBookPath === 'string' && typeof prepared?.sha12 === 'string') {
          registerRoleDispatch(context, {
            moduleDir,
            module: updated.module,
            sliceId,
            role: 'tasker',
            stage: 'implementation',
            part: prepared.nextPart?.id ?? null,
            round: null,
            taskBookPath: prepared.taskBookPath,
            sha12: prepared.sha12,
            parentSessionId: String(agent?.id ?? ''),
            at,
            deliveryControlled: prepared.controlled === true
          })
        }
      }
    })
    if (prepared.manual === true) {
      await cancelClearedReminder({
        context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
      })
      return nextPartResult({
        sliceId,
        part: prepared.nextPart,
        prepared,
        at,
        dispatch,
        docWarning: updated.docWarning,
        boardWarning: null,
        reminderNote: null
      })
    }
    const reminder = await armDispatchReminder({
      moduleDir,
      module: updated.module,
      sliceId,
      committedRevision: updated.module.revision,
      previousScheduleId,
      context,
      agent
    })
    return nextPartResult({
      sliceId,
      part: prepared.nextPart,
      prepared,
      at,
      dispatch,
      docWarning: updated.docWarning,
      reminderNote: dispatchReminderNote(reminder)
    })
  }
  const updated = await writeModule((draft) => {
    const target = findSlice(draft, sliceId)
    applyDecisions(target, draft)
    resolveStop(draft, sliceId, `用户：${userQuote}`, at)
    target.status = 'reviewed'
    delete target.verify
    // Frozen machine evidence belongs to the fix round that was just checked; a closed round drops it.
    if (isConvergent(slice)) delete target.frozenCases
    return null
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    `${sliceId} 的停下已经解除，这一轮没有必须处理的问题了。`,
    ...backlogLinesOf(backlogPatch.entries),
    '下一步：调用 report 生成阶段报告。'
  ]
  return {
    ok: true,
    action: 'resolve',
    sliceId,
    status: 'reviewed',
    backlogIds: backlogPatch.entries.map((entry) => entry.from),
    handoff: await storedReviewHandoffOf(findSlice(updated.module, sliceId)),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/** Commit of the newest ingested review that still counts, used when a part passes after a stop. */
function latestReviewCommitOf(slice) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    if (!isLiveReview(reviews[index])) continue
    if (reviews[index]?.ingestedAt != null && typeof reviews[index]?.commit === 'string') {
      return reviews[index].commit
    }
  }
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  return typeof last?.commit === 'string' ? last.commit : null
}

/** Git blob id of some bytes, without writing anything to any repository. */
function gitBlobHash(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\u0000`).update(bytes).digest('hex')
}

/** Bytes of one work-tree file, or null when it does not exist. */
async function worktreeBytes(root, path) {
  try {
    return await readFile(join(root, path))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return error
  }
}

/** Blob id of one path in HEAD of the user's repository, or null when it is not committed. */
async function headBlobOf(root, path) {
  const outcome = await runGit(
    ['--no-optional-locks', '-C', root, 'rev-parse', `HEAD:${path}`],
    { allowExitCodes: [0, 128] }
  )
  if (outcome.code !== 0) return null
  const blob = String(outcome.stdout ?? '').trim()
  return blob === '' ? null : blob
}

/**
 * The blob id the user's repository would store for the current work-tree file, filters applied the
 * way a commit applies them (e.g. the line-ending conversion from `.gitattributes`). `hash-object`
 * runs without `-w`, so nothing is written. A missing file yields null, which covers deletions.
 * @param root - work-tree root of the user repository
 * @param path - work-tree relative path
 * @returns the blob id, or null when the file does not exist
 */
async function worktreeBlobOf(root, path) {
  const bytes = await worktreeBytes(root, path)
  if (bytes === null) return null
  if (bytes instanceof Error) throw bytes
  const outcome = await runGit(
    ['--no-optional-locks', '-C', root, 'hash-object', `--path=${path}`, '--', path],
    { cwd: root }
  )
  const blob = String(outcome.stdout ?? '').trim()
  return blob === '' ? null : blob
}

/**
 * What the checks of one Slice say about which contract it is under.
 *
 * `submitted` may only waive the content comparison for a Slice that was finished **outside** this
 * module, and that is a shape written by the loader: no checks at all, no snapshots, no report, no
 * design, and an acceptance quote with its time. Everything else is a Slice that went through the
 * normal flow, so an empty or damaged checks list there is broken evidence - not a licence to record a
 * submission nobody checked.
 * @param slice - one Slice of the module document
 * @returns `{ ok, lastCheck, doneOutside, reason }`; `ok:false` means the entry cannot be used at all
 */
function checkSlotOf(slice) {
  const checks = slice?.checks
  if (!Array.isArray(checks)) {
    return { ok: false, lastCheck: null, doneOutside: false, reason: '这条 Slice 的 checks 不是一个数组' }
  }
  if (checks.length > 0) {
    const last = checks[checks.length - 1]
    if (!isPlainObject(last)) {
      return {
        ok: false,
        lastCheck: null,
        doneOutside: false,
        reason: `这条 Slice 的最后一条检查记录是空值或不是对象（${JSON.stringify(last)}）`
      }
    }
    return { ok: true, lastCheck: last, doneOutside: false, reason: null }
  }
  // No checks: only the persisted shape the loader writes for a Slice finished outside this module keeps
  // the old no-check contract. Anything that still carries the marks of the normal flow (a design, a
  // baseline, a report) is broken evidence, not an outside completion.
  const quoted = typeof slice?.acceptQuote === 'string' && slice.acceptQuote.trim() !== ''
  const timed = typeof slice?.acceptedAt === 'string' && slice.acceptedAt.trim() !== ''
  const untouched = (slice?.snapshots === null || slice?.snapshots === undefined)
    && (slice?.report === null || slice?.report === undefined)
    && (slice?.design === null || slice?.design === undefined)
  if (quoted && timed && untouched) {
    return { ok: true, lastCheck: null, doneOutside: true, reason: null }
  }
  const marks = [
    slice?.design === null || slice?.design === undefined ? null : '设计记录',
    slice?.snapshots === null || slice?.snapshots === undefined ? null : '基线快照',
    slice?.report === null || slice?.report === undefined ? null : '报告'
  ].filter((item) => item !== null)
  return {
    ok: false,
    lastCheck: null,
    doneOutside: false,
    reason: '这条 Slice 没有任何检查记录' +
      (marks.length === 0 ? '，也不像在模块之外做完的形状（缺少验收时间或验收原话）' : `，却还留着${marks.join('、')}`)
  }
}

/**
 * The current project authorization one formal-V2 Slice may be registered under, or the reason it
 * may not.
 *
 * Every Slice that really runs the delivery protocol is asked, whatever its workspace: a formal Git
 * Slice must not borrow another Slice's start confirmation through an `all` batch. The two older
 * generations keep exactly the path they had. The question is the existing synchronous seam
 * (`deliveryBusinessGrantOf`): an instance that cannot answer who really calls, a host without an
 * authorization boundary and a grant that was taken back are all refusals of this one Slice - never
 * a fallback to the old path, never a second attempt and never a replay.
 * @param moduleDir - absolute module directory
 * @param module - the module document this call read
 * @param slice - one Slice record of that document
 * @param context - action context
 * @returns `{ problem, gate }`; `problem` is '' when this Slice may go on and `gate` is null for a
 *   Slice that is not asked
 */
async function controlledSubmissionGateOf(moduleDir, module, slice, context) {
  if (!isTeamDelivery(slice)) {
    return { problem: '', gate: null }
  }
  let grant = null
  try {
    grant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
  } catch (error) {
    return {
      problem: `${slice.id} 这次不能登记提交：核对这一片当前的项目授权时出错（${reasonOf(error)}）；`
        + '状态和快照引用都原样留着，已经登记过的 Slice 不受影响；先查清这次调用，再重新调用 submitted',
      gate: null
    }
  }
  if (grant.problem !== '') {
    return {
      problem: `${slice.id} 这次不能登记提交：${grant.problem}；`
        + '状态和快照引用都原样留着，已经登记过的 Slice 不受影响；先恢复这一片当前可核对的项目授权，再重新调用 submitted',
      gate: null
    }
  }
  return { problem: '', gate: grant.gate }
}

/**
 * The `updateModule` options that ask every controlled Slice's project authorization again inside the
 * lock: once before the write prepares anything and once more in the last synchronous interval before
 * the state replacement, on every retry.
 * @param gates - the gates of the controlled Slices one registration writes; null entries are allowed
 * @returns options for `updateModule`, or undefined when no controlled Slice is written
 */
function businessGateOptionsOf(gates) {
  const list = (Array.isArray(gates) ? gates : []).filter((gate) => isPlainObject(gate))
  if (list.length === 0) return undefined
  return list.reduce((options, gate) => gate.optionsOf(options), {
    beforeCommit: async () => {},
    select: () => 0
  })
}

/**
 * The immutable evidence fingerprint of one verified submission target, read from the given module
 * record and the frozen files on disk.
 *
 * It is captured once after the entry verification and computed again from the locked source record
 * in `updateModule.beforeSelect`: the Slice's check pointer / snapshot base, the check record and
 * patch bytes, and - for a controlled P4 Slice - the frozen attribution and the pre-registered CL
 * binding must be the very same evidence the submission was proved on before anything is published.
 * @param options - `{ moduleDir, module, slice }`
 * @returns a JSON-serializable fingerprint object
 */
async function submissionEvidenceOf({ moduleDir, module, slice }) {
  const workspace = workspaceOf(module, slice)
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const digest = (value) => sha256Of(Buffer.from(JSON.stringify(value ?? null), 'utf8'))
  const checkFile = typeof lastCheck?.checkFile === 'string' && lastCheck.checkFile !== '' ? lastCheck.checkFile : null
  const evidence = {
    sliceId: String(slice?.id ?? ''),
    status: String(slice?.status ?? ''),
    workspace: String(slice?.workspace ?? ''),
    checksDigest: digest(checks),
    snapshotsBase: typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base : '',
    checkFile,
    checkFileSha256: null,
    patchFileSha256: null,
    attributionDigest: null,
    clsNumber: null,
    preRegisteredNumber: null
  }
  if (checkFile !== null) {
    let raw = null
    try {
      const bytes = await readFile(checkFile)
      evidence.checkFileSha256 = sha256Of(bytes)
      raw = JSON.parse(bytes.toString('utf8'))
    } catch {
      evidence.checkFileSha256 = null
    }
    const patchPath = typeof raw?.patchPath === 'string' && raw.patchPath.trim() !== '' ? raw.patchPath : null
    if (patchPath !== null) {
      try { evidence.patchFileSha256 = sha256Of(await readFile(patchPath)) } catch { evidence.patchFileSha256 = null }
    }
  }
  if (workspace?.vcs === 'p4' && isTeamDelivery(slice) && lastCheck !== null) {
    try {
      const read = await readCheckRecord({
        sliceDir: sliceDirOf(moduleDir, slice.id), check: lastCheck, index: checks.length - 1,
        sliceId: slice.id, status: slice.status
      })
      const recorded = isPlainObject(read.record?.p4?.attribution) ? read.record.p4.attribution : null
      evidence.attributionDigest = digest(recorded)
    } catch {
      evidence.attributionDigest = null
    }
    const record = isPlainObject(module?.cls?.[slice.workspace]) ? module.cls[slice.workspace] : null
    evidence.clsNumber = record?.number ?? null
    evidence.preRegisteredNumber = record?.preRegistered?.number ?? null
  }
  return evidence
}

/**
 * The `updateModule.beforeSelect` hook of one `submitted` write.
 *
 * Runs inside the module-directory lock after the candidate files are prepared and before the
 * synchronous rename: the locked source record is re-checked per target for a damaged delivery
 * marker, an unsettled revert journal / partial revert, a usable check slot and the same per-slice
 * synchronous authorization combination (`gate.assertOf(original)`), and the frozen submission
 * evidence (check record / patch bytes / attribution / pre-registered CL) has to be unchanged from
 * the entry verification. Any refusal throws, so the whole batch is not written and no snapshot ref
 * is cleaned; it only reads files and never waits for P4 or nests `updateModule`.
 * @param options - `{ moduleDir, verified }`
 * @returns an async `beforeSelect(selection)` hook for `updateModule`
 */
function submittedBeforeSelectOf({ moduleDir, verified }) {
  return async (selection = {}) => {
    const original = isPlainObject(selection?.original) ? selection.original : null
    if (original === null) {
      fail('写回前读不到锁内的源记录：不能复核这次提交登记，这次整批不写，快照引用也原样留着')
    }
    const slices = Array.isArray(original.slices) ? original.slices : []
    for (const item of verified) {
      const sliceId = String(item.slice?.id ?? '')
      const slice = slices.find((entry) => isPlainObject(entry) && String(entry.id ?? '') === sliceId) ?? null
      if (slice === null) {
        fail(`${sliceId} 在锁内的源记录里不见了：这次整批不写，快照引用也原样留着`)
      }
      const broken = deliveryProblemOf(slice)
      if (broken !== null) {
        fail(`${sliceId} 的交付标记在写回前读不出来（${broken}）：这次整批不写，快照引用也原样留着`)
      }
      if (unresolvedRevertPartialOf(slice)) {
        fail(`${sliceId} 的退回没有做完：这次整批不写，快照引用也原样留着`)
      }
      const journalProblem = await revertJournalGateProblemOf({
        moduleDir, module: original, slice, sliceId, dependencies: false
      })
      if (journalProblem !== null) {
        fail(`${journalProblem}：这次整批不写，快照引用也原样留着`)
      }
      const slot = checkSlotOf(slice)
      if (!slot.ok) {
        fail(`${sliceId} 的检查槽在写回前不能用了（${slot.reason}）：这次整批不写，快照引用也原样留着`)
      }
      if (isPlainObject(item.gate)) item.gate.assertOf(original)
      const now = await submissionEvidenceOf({ moduleDir, module: original, slice })
      if (JSON.stringify(now) !== JSON.stringify(item.submissionEvidence ?? null)) {
        fail(`${sliceId} 的提交证据在写回前变了：这次整批不写，快照引用也原样留着；重新 status 核对后再调用 submitted`)
      }
    }
  }
}

/**
 * Action `submitted`: the user committed the work. Compare the work against the checked snapshot,
 * drop the snapshot refs of these Slices and record the submission.
 * @param params - `{ moduleDir, userQuote, sliceId, all }`
 * @param context - action context
 * @returns a summary with the leftover comparison warnings; `{ ok: false, needsUser: true }` when a
 *   changelist could not be asked about, in which case that Slice keeps its state and its refs
 */
export async function submitted(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'submitted', params)
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote')
  const all = params.all === true
  const sliceIdParam = params.sliceId === undefined || params.sliceId === null ? '' : String(params.sliceId).trim()
  if (all && sliceIdParam !== '') {
    fail('参数 all 和 sliceId 不能同时给：all 是按整个模块登记已验收的 Slice，只给 all；只登记一片就给 sliceId，这次没有写任何记录')
  }
  const current = await readModule(moduleDir)
  const slices = Array.isArray(current.slices) ? current.slices : []
  const targets = all
    // A batch only takes the Slices that still need the record; an explicit id that is already registered
    // is still refused below, because that caller named the very Slice.
    ? slices.filter((slice) => slice?.status === 'accepted' && !isPlainObject(slice?.commit))
    : [findSlice(current, requireText(params, 'sliceId'))]
  if (targets.length === 0) {
    fail(all ? '没有还没登记提交的已验收 Slice（都已登记，或者还没有已验收的）' : '没有已验收的 Slice 要记提交')
  }
  for (const slice of targets) {
    if (slice.status !== 'accepted') {
      fail(`${slice.id} 现在的状态是${statusText(slice.status)}，记提交只用于已验收的 Slice`)
    }
    if (isPlainObject(slice.commit)) {
      fail(`${slice.id} 已经登记过提交（${String(slice.commit.at ?? '时间没记')}），不用重复登记`)
    }
  }
  const warnings = []
  // Verification runs for every target before the first side effect. A changelist that cannot be read
  // may be unreachable because the server, the login or the client is wrong — that says nothing about
  // whether the work was submitted, so that Slice keeps its state and its snapshot refs.
  const verified = []
  const unverified = []
  for (const slice of targets) {
    // A damaged delivery marker cannot be treated as an old Slice: it is this Slice's own refusal,
    // never a reason to drop the rest of a batch.
    const deliveryProblem = deliveryProblemOf(slice)
    if (deliveryProblem !== null) {
      unverified.push({
        slice,
        reason: `${slice.id} 的交付标记读不出来（${deliveryProblem}）：这次不算提交，状态和快照引用都原样留着；`
          + '先核对 module.json，不要按旧流程继续'
      })
      continue
    }
    // A strict revert journal that is unsettled or in conflict blocks this Slice through the shared
    // task-49 judgment before anything of it is read or written; the existing revertPartial record
    // below stays as the second half of the same rule.
    const journalProblem = await revertJournalGateProblemOf({
      moduleDir, module: current, slice, sliceId: slice.id, dependencies: false
    })
    if (journalProblem !== null) {
      unverified.push({
        slice,
        reason: `${journalProblem}；这次不算提交，状态和快照引用都原样留着`
      })
      continue
    }
    // A revert that did not finish leaves the Slice looking accepted while its content already went back
    // locally and the server side is unknown: registering a submission would publish that state as done.
    if (unresolvedRevertPartialOf(slice)) {
      unverified.push({
        slice,
        reason: `${slice.id} 的退回没有做完（本地已退、服务端未退或未知）：这次不算提交，状态和快照引用都原样留着；`
          + '先 status 核对现场，和用户商量后再决定'
      })
      continue
    }
    // A per-item revert that was interrupted before it could write anything leaves no record at all: the
    // Slice still reads accepted while its content already went back. The delivery is re-proved against
    // its last check before this irreversible registration, so a broken delivery is never published and
    // this Slice keeps its state and its snapshot references. A changelist the user really submitted is
    // proved as submitted instead of being judged by the pending-only reading, and a call that may not
    // take the strict P4 path at all is refused here instead of silently registering.
    // A controlled Slice on a P4 workspace may only be registered while this call's project
    // authorization really holds. It is asked here, before anything of that Slice is read or written,
    // so a grant that was taken back leaves no command behind; the gate it returns is handed to the
    // state write below, which asks again inside the lock. A refusal is this Slice's alone: the other
    // Slices of the batch keep the rule they always had.
    const gate = await controlledSubmissionGateOf(moduleDir, current, slice, context)
    if (gate.problem !== '') {
      unverified.push({ slice, reason: gate.problem })
      continue
    }
    try {
      await assertP4DeliveryStillIntact(moduleDir, current, slice, context, {
        requireStrict: true, registrationOnly: true
      })
    } catch (error) {
      unverified.push({
        slice,
        reason: `${slice.id} 的交付现场和它上次检查时不一样了（${String(error?.message ?? error)}）：这次不算提交，`
          + '状态和快照引用都原样留着；先 status 核对现场，和用户商量后再决定'
      })
      continue
    }
    // The first thing every entry has to answer is which contract it is under: a real check, no check at
    // all because it was finished outside this module, or a slot that cannot be used. Nothing below - not
    // the record reader and not the changelist branch - may run before that answer is known, because a
    // broken slot must not reach either of them.
    const slot = checkSlotOf(slice)
    if (!slot.ok) {
      unverified.push({
        slice,
        reason: `${slice.id} 的模块里 ${slot.reason}；这条记录不能当作没有检查，`
          + '所以这次不算提交，快照引用也原样留着'
      })
      continue
    }
    const checks = Array.isArray(slice.checks) ? slice.checks : []
    const lastCheck = slot.lastCheck
    const workspace = workspaceOf(current, slice)
    if (!isPlainObject(workspace) || (workspace.vcs !== 'git' && workspace.vcs !== 'p4')) {
      unverified.push({
        slice,
        reason: `${slice.id} 指向的工作区 ${String(slice.workspace ?? '') || '（没写）'} 不在模块登记的工作区里，`
          + '或者版本控制不是这一版支持的 git / p4：这次不算提交，状态和快照引用都原样留着'
      })
      continue
    }
    const root = workspace.root
    const gitDir = snapshotDir(moduleDir, slice.workspace)
    // A Slice that already has a check is judged by that check's own record before anything is
    // recorded as submitted, whatever the workspace type is: a P4 submission compares a changelist
    // instead of files, but the evidence it is being submitted on is the same evidence every other
    // entry reads. A real outside completion keeps the no-check contract it already had.
    let lastRead = null
    if (lastCheck !== null) {
      lastRead = await readCheckRecord({
        sliceDir: sliceDirOf(moduleDir, slice.id), check: lastCheck, index: checks.length - 1,
        sliceId: slice.id, status: slice.status
      })
    }
    if (workspace.vcs === 'p4') {
      if (isTeamDelivery(slice)) {
        // Registration mode above already proved the same pre-registered CL is submitted (with the
        // frozen check record and binding) and that the tree / isolation still match; the old
        // readChange warning branch is not used for a formal V2 Slice.
        verified.push({ slice, gitDir, gate: gate.gate })
        continue
      }
      // The ordinary native P4 path no longer manages or reads a module changelist: submitting is the
      // user's own P4 action, so there is no module CL to prove or warn about here.
      verified.push({ slice, gitDir, gate: gate.gate })
      continue
    }
    if (slot.doneOutside && isTeamDelivery(slice)) {
      // The doneOutside shape belongs to the older generations only: a Slice carrying a formal V2
      // delivery marker without a check of its own is a broken/mixed record, never an old completion.
      unverified.push({
        slice,
        reason: `${slice.id} 带着正式 V2 交付标记，却没有自己的检查记录（doneOutside 是旧代形状）：`
          + '这次不算提交，状态和快照引用都原样留着；先核对 module.json'
      })
      continue
    }
    if (slot.doneOutside) {
      // No check of its own and no trace of the normal flow: nothing about its content is claimed here.
      verified.push({ slice, gitDir, doneOutside: true })
      continue
    }
    // A check entry whose commit is missing or unreadable is a per-item failure, not a crash and not the
    // same thing as "finished outside": the batch continues and this Slice keeps its refs.
    const anchorCommit = typeof lastCheck.commit === 'string' ? lastCheck.commit.trim() : ''
    if (anchorCommit === '') {
      unverified.push({
        slice,
        reason: `${slice.id} 的检查记录里没有记快照 commit（第 ${String(lastCheck.n ?? '?')} 次检查）；`
          + '没法确认要提交的是哪一版内容，所以这次不算提交，快照引用也原样留着'
      })
      continue
    }
    // The module anchor and the record have to name the same snapshot before any git work is asked about
    // it: a commit that is real but belongs to another check would otherwise pass the readability gate and
    // then be re-thrown from the patch reader, which ends the whole batch instead of this one entry.
    const recordSnapshot = typeof lastRead?.record?.snapshot === 'string' ? lastRead.record.snapshot.trim() : ''
    if (recordSnapshot === '' || recordSnapshot !== anchorCommit) {
      unverified.push({
        slice,
        reason: `${slice.id} 的模块记的检查快照 commit（${anchorCommit}）和第 ${String(lastCheck.n ?? '?')} 次检查的记录里的 `
          + `snapshot（${recordSnapshot === '' ? '没记' : recordSnapshot}）对不上，两份不是同一次检查；`
          + '没法确认要提交的是哪一版内容，所以这次不算提交，快照引用也原样留着'
      })
      continue
    }
    // The snapshot has to be really there before anything is compared against it. A commit id that merely
    // looks right - forty hex characters, or the same string copied into two files - is not evidence that
    // the private store can still read it, and a store that cannot answer must stop this Slice instead of
    // reporting that nothing changed.
    const snapshot = await verifySnapshotCommit(gitDir, anchorCommit)
    if (!snapshot.ok) {
      unverified.push({
        slice,
        reason: `${slice.id} 的检查快照 ${anchorCommit} 在私有快照库里读不出来（${snapshot.reason}）；`
          + '没法确认要提交的是哪一版内容，所以这次不算提交，快照引用也原样留着'
      })
      continue
    }
    // The set of files to check comes from the two trees themselves, not from the patch statistics: a
    // rename is one delete plus one add there, and the source path - which is gone from the work tree - only
    // shows up if the trees are compared. `changedFiles` is NUL separated and turns rename detection off, so
    // one rename can never hide half of itself.
    const baseline = typeof slice.snapshots?.base === 'string' ? slice.snapshots.base.trim() : ''
    if (baseline === '') {
      unverified.push({
        slice,
        reason: `${slice.id} 的模块里没有记这个 Slice 的基线快照，没法知道这次改了哪些文件；`
          + '这次不算提交，快照引用也原样留着'
      })
      continue
    }
    // The baseline is half of the comparison, so it is held to the same rule as the checked commit: it
    // has to be the full id of a commit this store can still read, with a readable tree. A plain forty
    // hex characters test is not that: `git diff` accepts a tree object just as happily, and a wrong
    // baseline turns the comparison into a different question.
    const baselineSnapshot = await verifySnapshotCommit(gitDir, baseline)
    if (!baselineSnapshot.ok) {
      unverified.push({
        slice,
        reason: `${slice.id} 的基线快照 ${baseline} 在私有快照库里不是一个可读的 commit（${baselineSnapshot.reason}）；`
          + '没法确认这次改了哪些文件，这次不算提交，快照引用也原样留着'
      })
      continue
    }
    // Knowing that the baseline is *a* readable commit is not knowing that it is **this check's** baseline.
    // The store publishes the baseline of a Slice as its own ref, so the module value is only adopted when
    // that ref still points at the same commit; otherwise the id in the module was replaced by hand.
    const baselineRef = await publishedRefCommit(gitDir, `refs/slices/${slice.id}/base`)
    if (!baselineRef.ok) {
      unverified.push({
        slice,
        reason: `${slice.id} 的基线发布引用读不出来（${baselineRef.reason}）；没法确认这次检查用的是哪个基线，`
          + '这次不算提交，快照引用也原样留着'
      })
      continue
    }
    // The patch bytes are the authoritative evidence of this check and are verified against the module
    // digest here, before they are used for anything.
    const view = checkViewOf(slice, lastCheck, lastRead.record)
    const patch = await readCheckPatch(view, {
      sliceId: slice.id, status: slice.status, checkFilePath: lastRead.path
    })
    if (patch.reason !== null) fail(patch.reason)
    if (baselineRef.commit === null) {
      // Older modules have no base ref at all. Rather than guessing that the stored id is the baseline, the
      // patch is rebuilt from it with the same generation parameters the check used: only a byte-identical
      // result proves that this really was the pair of trees the check was taken on.
      let rebuilt = null
      try {
        rebuilt = orderPatch(await diffCommits(gitDir, baselineSnapshot.commit, snapshot.commit)).text
      } catch (error) {
        unverified.push({
          slice,
          reason: `${slice.id} 的模块没有基线发布引用，按 ${baselineSnapshot.commit} 重建 patch 也失败了（${reasonOf(error)}）；`
            + '没法确认这次检查用的是哪个基线，这次不算提交，快照引用也原样留着'
        })
        continue
      }
      if (rebuilt !== patch.patchText) {
        unverified.push({
          slice,
          reason: `${slice.id} 的模块没有基线发布引用，而从 ${baselineSnapshot.commit} 到检查快照重建出来的 patch`
            + '和这次检查留下的 patch 字节不一致；没法确认这个基线就是那次检查的基线，'
            + '这次不算提交，快照引用也原样留着'
        })
        continue
      }
    } else if (baselineRef.commit !== baselineSnapshot.commit) {
      unverified.push({
        slice,
        reason: `${slice.id} 的模块记的基线是 ${baselineSnapshot.commit}，发布引用 refs/slices/${slice.id}/base 却指向 `
          + `${baselineRef.commit}；这次检查的基线不是模块里记的那一个，这次不算提交，快照引用也原样留着`
      })
      continue
    }
    let changed = []
    try {
      changed = await changedFiles(gitDir, baselineSnapshot.commit, snapshot.commit)
    } catch (error) {
      unverified.push({
        slice,
        reason: `${slice.id} 的基线快照 ${baselineSnapshot.commit} 和检查快照 ${snapshot.commit} 比不出来（${reasonOf(error)}）；`
          + '没法确认改了哪些文件，这次不算提交，快照引用也原样留着'
      })
      continue
    }
    const files = changed.map((item) => String(item?.path ?? '')).filter((item) => item !== '')
    // What the comparison found is what gets compared file by file. The patch is not asked which files it
    // touched: its own file labels are what a person reads, and a display label cannot decide identity -
    // a real name may contain a space and a `b/` of its own, or a rename may only be listed by its target.
    if (files.length === 0 && String(patch.patchText ?? '').trim() !== '') {
      unverified.push({
        slice,
        reason: `${slice.id} 的检查 patch 不是空的，但基线和检查快照之间比不出任何改动；`
          + '基线和这次检查对不上，所以这次不算提交，快照引用也原样留着'
      })
      continue
    }
    if (lastCheck !== null && typeof lastRead?.migration === 'string' && lastRead.migration !== '') {
      // A delivered or accepted Slice never goes through `report` again, so this is the only place a person
      // can still be told the record is history; it is said after the patch above was verified.
      warnings.push(`${slice.id} 的检查记录是旧写法，内容已经核验：${lastRead.migration}`)
    }
    let blocked = null
    for (const path of files) {
      const expected = await blobIdInTree(gitDir, snapshot.tree, path)
      if (expected.ok !== true) {
        // The tree is readable (checked above) but this one lookup failed: nothing can be concluded about
        // the file, so this Slice is not submitted either.
        blocked = `${slice.id} 的 ${path} 在检查快照里查不出来（${expected.reason ?? '未知错误'}）；这次不算提交`
        break
      }
      const local = await worktreeBytes(root, path)
      if (local instanceof Error) {
        blocked = `${slice.id} 的 ${path} 读不出来（${local.code ?? '未知错误'}）；没法确认它就是检查过的那一版，这次不算提交`
        break
      }
      const localHash = local === null ? null : gitBlobHash(local)
      if (localHash !== expected.blob) {
        // This covers a checked-in file that has since been changed, and one the check added that is now
        // gone from the work tree: either way the work tree is no longer what was checked, so submitting
        // would record a version nobody verified.
        blocked = local === null
          ? `${slice.id} 的 ${path} 在检查时是有的，现在工作区里不见了；提交会记下一个没人核对过的版本，这次不算提交`
          : `${slice.id} 的 ${path} 和检查时的内容不一样，没法确认提交的是哪一版；这次不算提交`
        break
      }
      // The work tree still equals the checked snapshot; compare the committed content with it.
      // `hash-object` applies the same filters a commit would, so CRLF or .gitattributes do not
      // produce a false warning, and a deleted file is compared as "no blob on either side".
      const committed = await headBlobOf(root, path)
      const localBlob = await worktreeBlobOf(root, path)
      if (committed !== localBlob) {
        warnings.push(`${slice.id} 的 ${path} 和你的最后一次提交不一样（没提交，或提交后又改过）`)
      }
    }
    if (blocked !== null) {
      unverified.push({ slice, reason: blocked })
      continue
    }
    // The per-Slice authorization gate captured above rides along to the state write: a formal Git
    // Slice is re-asked inside the lock exactly like a controlled P4 Slice.
    verified.push({ slice, gitDir, gate: gate.gate })
  }
  // Freeze the evidence fingerprint of every verified target now, so the in-lock beforeSelect hook
  // can prove the very same record / patch / attribution / binding is what gets published.
  for (const item of verified) {
    try {
      item.submissionEvidence = await submissionEvidenceOf({ moduleDir, module: current, slice: item.slice })
    } catch {
      item.submissionEvidence = null
    }
  }
  // The refs to clean are decided now, but nothing is deleted yet: a cleanup that ran before the state
  // CAS would take the snapshot anchor away from a Slice that a concurrent update keeps un-submitted.
  for (const item of verified) {
    try {
      item.refs = await listSliceRefs(item.gitDir, item.slice.id)
    } catch (error) {
      item.refs = []
      warnings.push(`${item.slice.id} 的快照引用没列出来（${reasonOf(error)}）；这次不删它的引用`)
    }
  }
  const at = currentTime(context)
  let docWarning = null
  // Three outcomes, not two: the state write may also be unconfirmed, and "did it happen" being unknown is
  // neither "submitted" nor "not submitted". Nothing is cleaned up in that case either.
  let commitState = 'committed'
  if (verified.length > 0) {
    try {
      const gateOptions = businessGateOptionsOf(verified.map((item) => item.gate ?? null)) ?? {}
      const updated = await updateModule(moduleDir, current.revision, (draft) => {
        for (const item of verified) {
          const target = findSlice(draft, item.slice.id)
          // Accepting the Slice already ended it. Recording the commit changes no status: the module's
          // completion is the user's acceptance, never the commit, so a module whose work the user keeps
          // uncommitted for now has exactly the same state as a committed one.
          target.commit = {
            at,
            quote: userQuote,
            check: Number.isInteger(item.slice?.checks?.at(-1)?.n) ? item.slice.checks.at(-1).n : null
          }
        }
        return null
      }, {
        ...gateOptions,
        beforeSelect: submittedBeforeSelectOf({ moduleDir, verified })
      })
      docWarning = updated.docWarning
    } catch (error) {
      if (error?.commitState === 'unknown') {
        commitState = 'unknown'
        warnings.push(`这次提交登没登记成功说不准（${reasonOf(error)}）；所有快照引用都原样留着，先看一眼 module.json 再决定`)
      } else if (/别的会话刚改过这个模块/.test(String(error?.message ?? ''))) {
        commitState = 'conflict'
        warnings.push(`这次没有记成已提交：模块在这次调用期间被别的动作改过；所有快照引用都原样留着，重新读一次状态再提交`)
      } else if (error?.code === 'ERR_DELIVERY_BUSINESS_GATE') {
        commitState = 'rejected'
        warnings.push(`这次没有记成已提交：受控片的当前项目授权在写回前没能再核过（${reasonOf(error)}）；`
          + '一次登记写的是这一批的全部 Slice，所以这一批一个都没登记，状态和所有快照引用都原样留着；'
          + '已经登记过的 Slice 不受影响。先恢复可核对的授权，再重新调用 submitted')
      } else {
        commitState = 'rejected'
        warnings.push(`这次没有记成已提交（${reasonOf(error)}）；所有快照引用都原样留着，重新读一次状态再提交`)
      }
    }
  }
  const committed = commitState === 'committed'
  // One place decides which Slice ids may be called submitted: only the ones whose state write really
  // happened. A mixed run never reports a Slice that was not written.
  const confirmedIds = committed ? verified.map((item) => item.slice.id) : []
  if (committed) {
    const gitDirs = new Set()
    for (const item of verified) {
      gitDirs.add(item.gitDir)
      if (item.refs.length === 0) continue
      try {
        // Executed only now, under the snapshot lock and only for the exact refs listed above: an
        // idempotent delete, so a retry after a partial failure finishes the job and never guesses a
        // prefix. Failing here leaves the refs in place, which is the harmless direction.
        const outcome = await deleteRefs(item.gitDir, item.refs, {
          // A snapshot store lock that could not be cleaned up is a fact to show, not to swallow.
          onLockWarning: (warning) => warnings.push(warning)
        })
        for (const failure of outcome.failed) {
          warnings.push(`${item.slice.id} 的快照引用 ${failure.ref} 没删掉（${failure.reason}）；它还在，不影响这次提交登记`)
        }
      } catch (error) {
        warnings.push(`${item.slice.id} 的快照引用没删掉（${reasonOf(error)}）；它们还在，不影响这次提交登记`)
      }
    }
    for (const gitDir of gitDirs) {
      try {
        await gcSnapshots(gitDir, { onLockWarning: (warning) => warnings.push(warning) })
      } catch (error) {
        warnings.push(`快照库没清理成功（${reasonOf(error)}）`)
      }
    }
  }
  const lines = []
  if (verified.length > 0 && committed) {
    lines.push(`已记下 ${verified.length} 个 Slice 的提交：${verified.map((item) => item.slice.id).join('、')}。`)
    lines.push('这些 Slice 的状态仍然是已验收：完成标志是验收，不是提交；patch、报告和审查记录都保留着，只删了快照引用。')
    const outside = verified.filter((item) => item.doneOutside === true).map((item) => item.slice.id)
    if (outside.length > 0) {
      // Finished outside this module: the commit is recorded, but there was never a check to compare it
      // with, so nothing about the content is claimed here. Said out loud, because the line above would
      // otherwise read as if those Slices had been verified too.
      lines.push(`${outside.join('、')} 是在这个模块之外做完的，没有检查记录可以对照；这次只登记了提交，没有核对它们的内容。`)
    }
  }
  if (unverified.length > 0) {
    lines.push('这些 Slice 没算提交，状态还是已验收，快照引用也留着：')
    lines.push(...unverified.map((item) => `- ${item.reason}`))
    lines.push('P4 连不上、登录过期或 client 配错时查不到 CL 的状态，不能凭猜记成已提交；这些处理好再调用 submitted。')
  }
  if (warnings.length > 0) {
    lines.push('提醒（只提示，不阻止）：')
    lines.push(...warnings.map((item) => `- ${item}`))
  }
  // Only a run in which every Slice was confirmed gets the "what next" navigation.
  if (unverified.length === 0 && committed) {
    lines.push('下一步：status 看剩下没验收的 Slice；全部验收后就可以 close，不要求提交。')
  }
  if (unverified.length > 0) {
    // A mixed outcome: some Slice could not be verified and the state write of the rest did not happen (or
    // is unknown). Both reasons are reported together and the commit state is kept, so the caller can tell
    // "nothing was written" from "we cannot tell whether it was written".
    const reason = [unverified.map((item) => item.reason).join('；'), submittedFailureReason(commitState)]
      .filter((item) => item !== '').join('；')
    return {
      ok: false,
      needsUser: true,
      commitState,
      reason,
      action: 'submitted',
      ids: confirmedIds,
      warnings,
      text: withDocWarning(lines.join(String.fromCharCode(10)), docWarning)
    }
  }
  if (!committed) {
    // Only the ids that were really confirmed are named, and here that is none of them. The text carries
    // no "next: status" navigation, because the state of the submission is not known yet.
    const reason = submittedFailureReason(commitState)
    return {
      ok: false,
      needsUser: true,
      commitState,
      reason,
      action: 'submitted',
      ids: confirmedIds,
      warnings,
      text: withDocWarning([reason, ...(warnings.length > 0 ? ['提醒：', ...warnings.map((item) => `- ${item}`)] : [])]
        .join(String.fromCharCode(10)), docWarning)
    }
  }
  return {
    ok: true,
    action: 'submitted',
    commitState,
    ids: confirmedIds,
    warnings,
    text: withDocWarning(lines.join(String.fromCharCode(10)), docWarning)
  }
}

/**
 * What to tell a person when the state write of a submission did not happen. The three cases are kept apart
 * because they need different actions: an unknown result has to be looked at, a conflict has to be retried
 * after re-reading, and a plain rejection can simply be retried.
 * @param commitState - `'unknown'`, `'conflict'`, `'rejected'` or `'committed'`
 * @returns a Chinese sentence
 */
function submittedFailureReason(commitState) {
  if (commitState === 'unknown') {
    return '这次提交登没登记成功说不准：先人工看一眼 module.json 和快照引用，再决定要不要重新提交'
  }
  if (commitState === 'conflict') {
    return '这次没有记成已提交：模块在这次调用期间被别的动作改过，所有快照引用都原样留着'
  }
  if (commitState === 'rejected') return '这次没有记成已提交，所有快照引用都原样留着'
  return ''
}

/** Statuses that mean a Slice is over; `close` never waits for anything else on these. */
const CLOSED_TERMINAL_STATUSES = ['accepted', 'submitted', 'abandoned', 'reverted', 'finished']

/**
 * Whether any Slice of this module currently has a blocking (unsettled or conflicting) revert journal.
 * The shared judgment only reads the fixed active slots; it never writes and never runs a command.
 * @param moduleDir - absolute module directory
 * @param module - module document already read under its lock
 * @returns a safe Chinese refusal sentence, or null when nothing blocks
 */
async function blockingRevertJournalProblemOf(moduleDir, module) {
  for (const slice of (Array.isArray(module?.slices) ? module.slices : [])) {
    const id = typeof slice?.id === 'string' ? slice.id.trim() : ''
    if (id === '') continue
    const problem = await revertJournalGateProblemOf({
      moduleDir, module, sliceId: id, dependencies: false
    })
    if (problem !== null) return problem
  }
  return null
}

/** Plan generation of a module record, with the same initial-generation rule as the shared classifier. */
function moduleGenerationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/**
 * Quarantine one module's private snapshot directory while the caller already holds the module directory
 * lock. The rename is the only step under the lock; recursive deletion of the returned quarantine path
 * happens outside. A module reopened meanwhile can create a fresh `.snapshots` and is never touched.
 * @param moduleDir - absolute module directory
 * @param at - timestamp used in the quarantine name
 * @returns `{ removed: true, quarantine }` or `{ removed: false }` when there was nothing to rename
 */
async function quarantineSnapshotDirLocked(moduleDir, at) {
  const snapshotsDir = join(moduleDir, '.snapshots')
  if (basename(snapshotsDir) !== '.snapshots' || !isInside(snapshotsDir, moduleDir)) {
    fail(`快照目录路径不对，没有删：${snapshotsDir}`)
  }
  const stamp = String(at).replace(/[:.]/g, '-')
  let quarantine = join(moduleDir, `.snapshots.purged-${stamp}`)
  try {
    await stat(quarantine)
    quarantine = join(moduleDir, `.snapshots.purged-${stamp}-${String(Date.now())}`)
  } catch (error) {
    if (error?.code !== 'ENOENT') fail(`快照目录的隔离位置判断不出来（${error?.code ?? '未知错误'}），没有删`)
  }
  try {
    await rename(snapshotsDir, quarantine)
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false }
    fail(`快照目录没能先移开（${error?.code ?? reasonOf(error)}），没有删`)
  }
  return { removed: true, quarantine }
}

/**
 * Read the actual module again under its directory lock, prove it is still the same closed
 * module/generation with no blocking revert journal, and only then rename the snapshot store to its
 * quarantine name. The lock stays held until that rename completed; the caller removes the isolated
 * quarantine path after this returns.
 * @param options - `{ moduleDir, at, expected }` where expected is `{ revision, closedAt, planGeneration }`
 * @returns `{ state: 'quarantined', quarantine } | { state: 'absent' } | { state: 'changed' } |
 *   { state: 'revert-blocked', journalProblem } | { state: 'unreadable', reason }`
 */
async function purgeSnapshotDirUnderLock({ moduleDir, at, expected = null }) {
  return withDirectoryLock(moduleDir, async () => {
    let latest
    try {
      latest = await readModule(moduleDir)
    } catch (error) {
      return { state: 'unreadable', reason: reasonOf(error) }
    }
    const closedAt = typeof expected?.closedAt === 'string' ? expected.closedAt : ''
    if (closedAt === '' || !isPlainObject(latest)
      || latest.revision !== expected.revision
      || latest.closedAt !== closedAt
      || moduleGenerationOf(latest) !== expected.planGeneration) {
      return { state: 'changed' }
    }
    const journalProblem = await blockingRevertJournalProblemOf(moduleDir, latest)
    if (journalProblem !== null) return { state: 'revert-blocked', journalProblem }
    const renamed = await quarantineSnapshotDirLocked(moduleDir, at)
    return renamed.removed ? { state: 'quarantined', quarantine: renamed.quarantine } : { state: 'absent' }
  })
}

/** Cancel the at-a-time reminder of every dispatch watch the given Slices still hold. */
async function cancelRemindersOf({ context, slices, warnings }) {
  const agent = context?.exec?.agent
  for (const slice of Array.isArray(slices) ? slices : []) {
    const scheduleId = dispatchWatchScheduleIdOf(slice)
    if (scheduleId === null) continue
    const outcome = await cancelClearedReminder({ context, agent, previousScheduleId: scheduleId, sliceAfter: null })
    if (outcome?.state === 'cancel-failed') {
      warnings.push(`到点提醒 ${scheduleId} 没取消掉（${reasonOf(outcome?.result?.reason ?? outcome?.result ?? '未知错误')}）；`
        + '它到点还会叫你一次，可以在 schedule 里手动删掉')
    }
  }
}

/** Mark the board tasks of one Slice completed, but only on the board of the session that created them. */
async function completeBoardTasksOf({ context, slices, warnings }) {
  const agent = context?.exec?.agent
  const teams = context?.teams
  if (agent === undefined || agent === null || teams === null || typeof teams !== 'object') return
  const callerId = String(agent.id ?? '')
  for (const slice of Array.isArray(slices) ? slices : []) {
    // A Slice on the delivery protocol keeps a recorded old board as history: no fixed task of it is
    // completed when the module or the Slice is closed.
    if (isTeamDelivery(slice)) continue
    const board = isPlainObject(slice?.board) ? slice.board : null
    if (board === null || !isPlainObject(board.tasks)) continue
    if (String(board.callerId ?? '') !== callerId) {
      // Task numbers only mean something on the board that issued them; completing the same number of
      // another session would close an unrelated task. The old tasks are left to their own session.
      warnings.push(`${String(slice.id)} 的任务是别的会话建的（任务板 ${String(board.callerId ?? '未知')}），`
        + '这个会话没有动它们；那些任务如果还在，请回到原会话收尾或手工标记完成')
      continue
    }
    for (const task of Object.values(board.tasks)) {
      const taskId = isPlainObject(task) && typeof task.id === 'string' ? task.id.trim() : ''
      if (taskId === '') continue
      const done = await markCompleted({ teams, agent, taskId })
      if (done.ok !== true && typeof done.warning === 'string' && done.warning !== '') warnings.push(done.warning)
    }
  }
}

/**
 * Action `close`: the module is done, on the user's word. A Slice is over when the user accepted it —
 * a commit is optional bookkeeping and is never a condition for finishing. Slices that are still being
 * worked on can be closed too, with `force: true`: they are recorded as abandoned (the work tree is not
 * touched), so the user's decision ends the module instead of the plugin's flow blocking it. The
 * snapshot store is kept unless the caller explicitly asks for `purgeSnapshots`.
 * @param params - `{ moduleDir, userQuote, force, purgeSnapshots }`
 * @param context - action context
 * @returns a summary
 */
export async function close(params = {}, context = {}) {
  assertNativeExecutorAllowed(context, 'close', params)
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote')
  const force = params.force === true
  const purgeSnapshots = params.purgeSnapshots === true
  const current = await readModule(moduleDir)
  const slices = Array.isArray(current.slices) ? current.slices : []
  const alreadyClosed = typeof current.closedAt === 'string' && current.closedAt !== ''
  if (alreadyClosed) {
    if (!purgeSnapshots) {
      fail(`这个模块已经结束了（${current.closedAt}）；要重新开始用 replan，只想删快照库就再调一次 close 并带 purgeSnapshots: true`)
    }
    const purge = await purgeSnapshotDirUnderLock({
      moduleDir,
      at: currentTime(context),
      expected: {
        revision: current.revision,
        closedAt: current.closedAt,
        planGeneration: moduleGenerationOf(current)
      }
    })
    if (purge.state === 'quarantined') {
      await rm(purge.quarantine, { recursive: true, force: true })
      return {
        ok: true,
        action: 'close',
        purged: true,
        text: '模块早就结束了；这次只把快照库删掉了。patch、报告和审查记录还在模块目录里。'
      }
    }
    if (purge.state === 'revert-blocked') {
      return {
        ok: true,
        action: 'close',
        purged: false,
        text: `模块早就结束了，但关闭后发现了未结或冲突的退回逐件档案（${purge.journalProblem}）：`
          + '快照库和退回恢复材料保留着，没有删任何东西；先处理退回（status 核对/按恢复门续办），再决定是否清理。'
      }
    }
    if (purge.state === 'changed') {
      return {
        ok: true,
        action: 'close',
        purged: false,
        text: '模块在这次清快照之前又被改过（多半是重新规划了），快照库没有删，免得删掉新模块的基线。'
      }
    }
    if (purge.state === 'unreadable') {
      return {
        ok: true,
        action: 'close',
        purged: false,
        text: `模块在清快照之前读不出来（${purge.reason}），快照库没有删；先核对 module.json 再决定。`
      }
    }
    return {
      ok: true,
      action: 'close',
      purged: false,
      text: '模块早就结束了，本来就没有快照库；没有删任何东西。'
    }
  }
  const unfinished = slices.filter((slice) => (
    !CLOSED_TERMINAL_STATUSES.includes(slice?.status) && slice?.status !== 'planned'
  ))
  const planned = slices.filter((slice) => slice?.status === 'planned')
  if (unfinished.length > 0 && !force) {
    fail(`这些 Slice 还没结束：${unfinished.map((slice) => `${slice.id}（${statusText(slice.status)}）`).join('、')}。`
      + '用户说结束就可以直接结束：带 force: true 再调一次 close，插件会把它们记为放弃、不动工作区；'
      + '或者先 abandon 想停的那些，也可以先 replan 重新规划')
  }
  const at = currentTime(context)
  const warnings = []
  const abandonedNow = force ? unfinished : []
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    draft.closedAt = at
    draft.closeQuote = userQuote
    draft.closedWith = {
      force: abandonedNow.length > 0,
      slices: abandonedNow.map((slice) => ({ id: String(slice.id), fromStatus: String(slice.status ?? '') }))
    }
    // Nothing stays in flight after the module ends: the reminder timers, the check records and the
    // "waiting for user" markers all belong to a plan that is over now.
    for (const slice of Array.isArray(draft.slices) ? draft.slices : []) {
      if (!CLOSED_TERMINAL_STATUSES.includes(slice?.status) && slice?.status !== 'planned') {
        const fromStatus = String(slice?.status ?? '')
        if (fromStatus === 'blocked') resolveStop(draft, slice.id, `用户结束模块：${userQuote}`, at)
        slice.status = 'abandoned'
        slice.abandonedAt = at
        slice.abandonQuote = userQuote
        slice.abandonReason = 'close-force'
        slice.abandonFromStatus = fromStatus
      }
      slice.blockedReason = null
      slice.pendingCheck = null
      delete slice.dispatchWatch
      delete slice.dependencyChange
    }
    return null
  }, {
    // Inside the module-directory lock, on the locked source record, after the candidate files are
    // prepared and before the synchronous select/rename. A revert journal that appeared after the tool's
    // entry gate must not be overwritten by closedAt (or later have its snapshot store purged).
    beforeSelect: async (selection = {}) => {
      const original = isPlainObject(selection?.original) ? selection.original : null
      if (original === null) fail('关闭模块前读不到锁内的源记录，不能确认退回归档没有挡路，这次没有关闭')
      const problem = await blockingRevertJournalProblemOf(moduleDir, original)
      if (problem !== null) {
        fail(`结束模块会清掉快照等恢复材料，但现在还有未结或冲突的退回逐件档案，先处理再继续：${problem}`)
      }
    }
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    metrics.clearModule?.(moduleDir, { dropQueued: false })
  })
  // The purge runs right after the state write and only against the exact closed module/generation this
  // call published. Under the module lock it re-reads the module, proves no blocking revert journal
  // appeared, and holds the lock until the snapshot store was renamed to its quarantine path; only that
  // isolated path is deleted outside the lock. A module reopened by `replan` is left alone.
  let purged = false
  let purgeOutcome = null
  if (purgeSnapshots) {
    purgeOutcome = await purgeSnapshotDirUnderLock({
      moduleDir,
      at,
      expected: {
        revision: updated.module.revision,
        closedAt: at,
        planGeneration: moduleGenerationOf(updated.module)
      }
    })
    if (purgeOutcome.state === 'quarantined') {
      await rm(purgeOutcome.quarantine, { recursive: true, force: true })
      purged = true
    } else if (purgeOutcome.state === 'revert-blocked') {
      warnings.push(`快照库没有删：模块关闭后发现了未结或冲突的退回逐件档案（${purgeOutcome.journalProblem}）；恢复材料先保留，先处理退回`)
    } else if (purgeOutcome.state === 'changed') {
      warnings.push('模块在这次关闭之后又被改过（多半是重新规划了），快照库没有删，免得删掉新模块的基线')
    } else if (purgeOutcome.state === 'unreadable') {
      warnings.push(`快照库没有删：关闭后读不出模块状态（${purgeOutcome.reason}），先核对 module.json`)
    }
  }
  await cancelRemindersOf({ context, slices, warnings })
  if (abandonedNow.length > 0) await completeBoardTasksOf({ context, slices: abandonedNow, warnings })
  // The waiver records are part of the audit trail: closing the module never clears them.
  const waiver = waiverSummaryOf(updated.module)
  const lines = [`模块已经结束（${at}）。完成标志是你的验收，不是提交：验收过的 Slice 不需要提交就算完成。`]
  if (abandonedNow.length > 0) {
    lines.push(`用户决定直接结束，下面这些没完成的 Slice 记为放弃（工作区没有动，它们的 patch 和报告都还在）：`
      + `${abandonedNow.map((slice) => `${slice.id}（${statusText(slice.status)}）`).join('、')}。`)
  }
  if (planned.length > 0) {
    lines.push(`还有 ${planned.length} 片从来没开工：${planned.map((slice) => slice.id).join('、')}；它们保持"已排期"，记为没做。`)
  }
  if (purged) {
    lines.push('快照库已经按你的要求删掉。patch、报告和审查记录还在模块目录里。')
  } else if (purgeSnapshots && purgeOutcome?.state === 'revert-blocked') {
    lines.push('快照库保留着：关闭后发现了未结或冲突的退回逐件档案，不能删恢复材料；先处理退回（status 核对/按恢复门续办），再决定是否清理。')
  } else if (purgeSnapshots && purgeOutcome?.state === 'changed') {
    lines.push('快照库没有删：模块在这次关闭之后又被改过（多半是重新规划了），免得删掉新模块的基线。')
  } else if (purgeSnapshots && purgeOutcome?.state === 'unreadable') {
    lines.push('快照库没有删：关闭后读不出模块状态，先核对 module.json。')
  } else if (purgeSnapshots) {
    lines.push('本来就没有快照库，没有删任何东西。')
  } else {
    lines.push('快照库保留着（之后仍可 revert 取证，验收过的片也能补登记提交）；确认不要再调一次 close 并带 purgeSnapshots: true。')
  }
  if (waiver.waivedCount > 0 || waiver.moduleWaiver !== null) {
    lines.push(`豁免记录已随 module.json 保留（${waiverCountTextOf(waiver)}）。`)
  }
  lines.push('要重新开始就调用 replan：它会先把当前模块整体归档，再在原目录建一个干净的模块。')
  for (const warning of warnings) lines.push(`提醒：${warning}`)
  return {
    ok: true,
    action: 'close',
    purged,
    closedWithSlices: abandonedNow.map((slice) => ({ id: String(slice.id), fromStatus: String(slice.status ?? '') })),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}
