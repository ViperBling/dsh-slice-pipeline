/**
 * Review and hand-over actions of one Slice: hand a checked Slice to a Reviewer (full package on the
 * first round, increment only afterwards), take the result back, open fix rounds, lift stops, and
 * record the submission and the closing of a module.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  DEFAULT_REVIEW_STANDARD_PATH, DEFAULT_REVIEW_TIERS, LEGACY_REVIEW_STANDARD_ALIASES, effectiveCodeProfiles,
  isAbsolutePath
} from '../config.js'
import { resolveDocPath } from '../paths.js'
import { parsePatchStats } from '../review-package.js'
import {
  completeOrKeepPending, ensureBoard, markCompleted, reopenTask, retryPendingBoardTask, restoreStepTask
} from './board.js'
import {
  budgetOf, budgetText, canDispatch, convergenceLimitsOf, countDispatch, countFixRound, countUsageField,
  resolveStop, restoreStatusOf, stopSlice, usageKey, usageOf
} from './budget.js'
import { collectCallers, symbolsFromPatch } from './codegraph.js'
import { checkViewOf, readCheckRecord } from './check-record.js'
import {
  deliveryCandidateOf, deliveryNeedsIndependentReview, deliveryProblemOf, independentReviewEvidenceOf,
  isFormalBuiltinSlice, isTeamDelivery, markFormalBuiltin, v2DispatchAccounted
} from './delivery-contract.js'
import { arbitrationOf, dispatchArbitration, readArbitration } from './arbitration.js'
import { checkDispatch, isExternalDispatch } from './dispatch-check.js'
import { armDispatchReminder, cancelClearedReminder, dispatchReminderNote } from './dispatch-reminder.js'
import { isConvergent, latestRepairOf, planConvergence, planExpertFix, repairOf } from './convergence.js'
import {
  assertRecordCurrent, dispatchDirOf, dispatchTaskBookPathOf, externalArgsOf, externalArgsText, externalEffortOf,
  newDispatchId, reviewResultOf
} from './external-dispatch.js'
import { externalDeliveryProblemOf } from './delivery-external.js'
import {
  builtinDispatchProblemOf, controlledBusinessProblemOf, deliveryBusinessGrantOf, dispatchGuideOf,
  formalDeliveryOn, receivedOriginalOf
} from './delivery-attempt.js'
import { isInside, pathKey, resolveAbsolute, writeJsonAtomic, writeTextAtomic } from './fs-utils.js'
import { resolveDomainRules } from './code-profiles.js'
import {
  DEFAULT_FOCUS_RULES, effectiveTierOf, focusPointLimitOf, loadFocus, parseCommonRules, parseFocusRule
} from './focus.js'
import { runGit } from './git.js'
import {
  applyPrevious, backlogListOf, classifyFindings, clueNotesOf, countIssues, decideNext, ENTRY_KINDS, fixListOf,
  isBlockerIssue, isUnverifiedIssue, REACHABILITY_KINDS, reviewUncertaintiesOf, rollbackVoidedRounds, validateReview
} from './issues.js'
import { withDocWarning } from './module-actions.js'
import { SLICE_STATUS_TEXT, waiverCountTextOf, waiverSummaryOf } from './module-doc.js'
import { productModuleDirsOfWorkspace } from './module-layout.js'
import { assessCases, freezeCases } from './observations.js'
import { orderPatch } from './patch-order.js'
import { p4Settings, readChange } from './p4.js'
import { codeExtensionsOf } from './p4-rules.js'
import { requirementPathsOf } from './requirements.js'
import { reviewMaterial } from './review-material.js'
import {
  buildQuestions, detectInterfaceChange, prepareHumanReviewPatch, readCheckPatch, renderIncrementPackage,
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
  listSliceRefs, publishedRefCommit, snapshotDir, verifySnapshotCommit
} from './snapshot-git.js'
import {
  assertSha12Matches, assertTreeMatchesLastCheck, blockedReceiptOf, blockedReceiptResult, defaultResultPathOf,
  fileSha12Of, fixIssuesPathOf, fixResultPathOf, fixTaskBookPathOf, implTaskBookPathOf, isLiveReview,
  latestReviewRound, oneArtifactPath, receiptValueOf, requireArtifactParam, reviewPackagePathOf,
  reviewResultPathOf, reviewTaskBookPathOf, TREE_MOVED_CODE, taskBookSha12Of, verifyArtifactReceipt
} from './slice-actions.js'
import { readModule, updateModule } from './store.js'
import {
  childNameOf, clearDispatchWatch, convergenceReminderMinutes, dispatchHint, dispatchMessage, dispatchWatchOf,
  dispatchWatchScheduleIdOf, externalReviewerPrompt, fixerNameOf, fixPrompt, recordDispatchWatch,
  resolvedPluginRootOf, resolveRoleTool, reviewerPrompt, reviewTargetOf, taskerPrompt, writeExternalTaskBook, writeTaskBook
} from './taskbook.js'
import { consumeSkip, modeOf, skipRulesOf, stageTextOf } from './workflow.js'

const PREFIX = 'slice_module：'
const TIERS = ['high', 'standard', 'light']
const STOP_KINDS = ['fix-limit', 'dispute', 'budget', 'review-contract']
/** Dependency states that no later delivery can come from: reverted or given up by the user. */
const ENDED_DEPENDENCY_STATUSES = ['abandoned', 'reverted']
const OUTCOMES = ['fix', 'user-rejected', 'backlog']
/** Statuses a review entrance accepts: a real check, or a skipped check whose material is still real. */
const REVIEW_ENTRANCE_STATUSES = ['checked', 'review-ready']
/** The answers the Lead may give one blocker after actually running it; `unverified` = could not run it. */
const VERDICTS = ['confirmed', 'refuted', 'downgrade', 'unverified']
/** How many names `symbolsFromPatch` keeps; reaching it means the list may be cut off. */
const SYMBOL_INPUT_LIMIT = 20
/** Product lines below this are small enough that proportion alone never forces a full review. */
const SMALL_PRODUCT_LINES = 20

/**
 * Throw a user-facing error; every message starts with the tool name exactly once. A message that a
 * lower layer already prefixed (`readCheckPatch` hands back the reader's own error text) keeps the one
 * prefix it has instead of showing the tool name twice.
 */
function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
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
 * The Reviewer's own words about what it could not verify, as hint lines for the Lead. Neither list
 * blocks anything: they travel to the review record and the report so a gap in the material is never
 * silently counted as a pass.
 * @param uncertain - `{ unknown, unverifiable }`
 * @returns Markdown lines, empty when the Reviewer wrote none
 */
function uncertaintyLinesOf(uncertain) {
  const unknown = Array.isArray(uncertain?.unknown) ? uncertain.unknown : []
  const unverifiable = Array.isArray(uncertain?.unverifiable) ? uncertain.unverifiable : []
  if (unknown.length === 0 && unverifiable.length === 0) return []
  const lines = [`审查者标了 ${unknown.length + unverifiable.length} 条没能核实的内容（不阻塞，报告里会明示）：`]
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
  moduleDir, sliceId, reviewRecord, partId, round, external, receipt, v2 = null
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
  const recordedBookSha12 = isPlainObject(builtinDispatch) && typeof builtinDispatch.sha12 === 'string'
    ? builtinDispatch.sha12.trim()
    : ''
  const currentBookSha12 = recordedBookSha12 !== ''
    ? recordedBookSha12
    : await taskBookSha12Of(reviewTaskBookPathOf(moduleDir, sliceId, partId, round))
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
      taskBookSha12: currentBookSha12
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
async function budgetStop(action, { moduleDir, module, sliceId, slice, config, context, extra, budgetKey, unreceived }) {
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
  })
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
async function previousIssuesForTable({ moduleDir, sliceId, partId, previousRound, slice }) {
  const ids = isConvergent(slice)
    ? await previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice })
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
  const interfaceChange = detectInterfaceChange(incrementView.material.primary)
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
  if (!v2DispatchAccounted(slice, { pilot: pilotExternal }) && !canDispatch(slice, context.config)) {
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
  // The files of this round, not the whole scope of the design: an increment round judges only its own
  // files, so the re-dispatched book has to name the standards of those and not the languages of a
  // scope that was never re-read. A record written before this field existed falls back to the scope.
  const roundFiles = Array.isArray(record.files) && record.files.length > 0 ? record.files : scope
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
  // A built-in successor cannot claim a task the previous child still owns: free it before the board is
  // refreshed, so the task book it receives names a task it can really claim.
  const reclaimNotes = external ? [] : await freeReviewTaskForSuccessor({ teams: context.teams, agent, slice })
  // Every read that can fail is done before the task board is edited, so a re-dispatch that cannot build
  // its book leaves the board describing the previous dispatch instead of one that was never written.
  const boardResult = await boardResultOf(() => ensureBoard({
    teams: context.teams,
    agent,
    slice,
    taskBookPaths: { review: taskBookPath },
    slots: ['review'],
    externalSlots: external ? ['review'] : []
  }))
  const board = boardResult.board
  const reviewTaskId = isPlainObject(board?.tasks?.review) ? board.tasks.review.id : null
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
    : reviewerPrompt({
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
      transport: isConvergent(slice) ? 'new' : null,
      controlled: v2Reviewer
    })
  const written = external
    ? await writeExternalTaskBook(taskBookPath, prompt)
    : await writeTaskBook(taskBookPath, prompt)
  const nextDispatch = external
    ? {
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
    : null
  // The built-in twin of the external dispatch record: the identity and the result file the successor gets.
  const nextBuiltin = external ? null : {
    dispatchId,
    name: successorName,
    tool: resolveRoleTool({ config: context.config, role: 'reviewer', tools: context.tools, agent }).tool,
    transport: isConvergent(slice) ? 'new' : null,
    taskBookPath: written.path,
    sha12: written.sha12,
    resultPath: v2Reviewer ? null : resultPath,
    route,
    effort,
    at,
    sessionId: String(agent.id)
  }
  // A re-dispatch replaces the watch of the round, so the timer of the dispatch it replaces goes away
  // with it; an external CLI re-dispatch has no timer of its own.
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const updated = await updateModule(moduleDir, module.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((item, position) => {
      if (position !== index) return item
      const next = { ...item, taskBookPath: written.path }
      if (nextDispatch !== null) next.dispatch = nextDispatch
      if (nextBuiltin !== null) next.builtinDispatch = nextBuiltin
      // The note explains why the CLI runs below the configured effort; it travels with the round so the
      // report can repeat it, and a round that no longer needs one drops the stale sentence. The original
      // raw effort (`tierEffort`) is deliberately left as the first dispatch wrote it.
      if (externalEffort.note === '') delete next.effortNote
      else next.effortNote = externalEffort.note
      return next
    })
    target.status = 'reviewing'
    // The same write that opens this Reviewer dispatch fixes the formal built-in selection.
    if (v2Reviewer) markFormalBuiltin(target, { at, source: 'review-render' })
    if (!v2DispatchAccounted(target, { pilot: pilotExternal })) countDispatch(target)
    if (board !== null) target.board = board
    // A re-dispatch is a live dispatch again: the watch names the child that was really sent.
    recordDispatchWatch(target, {
      role: 'reviewer', name: successorName, part: partId, round, at,
      // The old watch belongs to a built-in child only: a controlled built-in dispatch, or a pilot
      // external round owned by the delivery ledger, has no such child to remind about.
      controlled: v2Reviewer || pilotExternal
    })
    return null
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: module, postModule: updated.module, at })
    const rel = sliceRelPath(join(moduleDir, sliceId), written.path)
    if (rel !== null) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: [{ relPath: rel, bytes: writtenTaskBookBytes(prompt, written.sha12, external) }]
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
    `${sliceId} 第 ${round} 轮审查重新派发了一次（还是这一轮，材料不变，`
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
  if (!v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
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

/** The ids of the previous fix list that this new-protocol round still has to answer. */
async function previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice }) {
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
  return [...new Set([...ids, ...fromExecuted])].filter((id) => {
    const issue = partIssues.find((item) => item?.id === id)
    return issue !== undefined
  })
}

/**
 * The strict previous coverage of one new-protocol round: exactly the ids that still need an answer,
 * once each, nothing extra. `validateReview` only checked that the listed ids cover the required ones,
 * so a mixed round could still ask the Reviewer about a machine-closed problem or carry another part's
 * issue; the new protocol does not accept that, while old Slices keep the old contract.
 * @param review - the Reviewer's result
 * @param expected - the issue ids this round has to answer
 * @returns a list of problems; empty when the coverage is exact
 */
function previousCoverageProblemsOf(review, expected) {
  const list = Array.isArray(review?.previous) ? review.previous : []
  const seen = new Set()
  const problems = []
  for (const entry of list) {
    if (!isPlainObject(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id === '') continue
    if (seen.has(id)) problems.push(`previous 里 ${id} 出现了不止一次`)
    seen.add(id)
  }
  const extra = [...seen].filter((id) => !expected.includes(id))
  if (extra.length > 0) problems.push(`previous 带了这一轮不该复核的问题：${extra.join('、')}`)
  const missing = expected.filter((id) => !seen.has(id))
  if (missing.length > 0) problems.push(`previous 没有覆盖这些问题：${missing.join('、')}`)
  return problems
}

/**
 * The machine verdict of one new-protocol recheck, computed from the frozen cases and the last real
 * check. Only blockers of the current part that the review plan really has to settle are in the
 * denominator; the frozen cases have to belong to exactly those blockers.
 * @returns `{ frozen, check, assessment, plan, blockers, uncovered, machine }`, or null when this
 *   entrance is not a new-protocol recheck with frozen cases
 */
async function newFlowRecheckOf({ moduleDir, module, slice, sliceId, partId, config }) {
  if (!isConvergent(slice) || !isPlainObject(slice.frozenCases)) return null
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  const frozen = slice.frozenCases
  if (!isPlainObject(check) || !Number.isInteger(check.n)) return null
  if (!Number.isInteger(frozen.check) || check.n <= frozen.check) return null
  if (check.passed !== true || check.skipped === true || check.unbased === true || check.stopped === true) return null
  if (String(check.part ?? '') !== String(partId)) return null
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
  const issuedIds = previousRound === null
    ? []
    : await previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice })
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
 * The second machine gate, read from the real diff of the fix: the frozen cases prove values, but only a
 * local fix that touched no verification basis, stayed inside the agreed scope and did not move a public
 * interface or the user contract may be closed without a Reviewer. Anything unreadable is a "no", so an
 * unprovable round becomes a directed review instead of a pass.
 * @returns `{ ok, reason }`; reason names the first gate that refused the machine pass
 */
async function machineFixEligibleOf({ moduleDir, module, slice, frozen: frozenInput, check, blockerIssues }) {
  let stats = null
  let patchText = ''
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
  if (detectInterfaceChange(patchText)?.changed === true) {
    return { ok: false, reason: '修复动了公开接口' }
  }
  return { ok: true, reason: null }
}

/** Whether one problem needs an independent final review: a core/major risk or a full suggested patch. */
function independentReviewRequiredFor(issues) {
  return (Array.isArray(issues) ? issues : []).some((issue) => {
    const repair = latestRepairOf(issue)
    if (repair === null) return false
    if (repair.patch !== null) return true
    return repair.risk === 'core' || repair.risk === 'critical'
  })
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
  const available = usageOf(slice, partId).independentReviews < 1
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
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  let current = await readModule(moduleDir)
  let slice = findSlice(current, sliceId)
  const reviewing = slice.status === 'reviewing'
  if (!reviewing && !REVIEW_ENTRANCE_STATUSES.includes(slice.status)) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，安排审查只用于检查通过（或跳过了检查、材料已采集）的 Slice`)
  }
  // The channel this dispatch really takes is fixed by the saved Reviewer setting, the same value
  // `checkDispatch` answers below. Only a built-in dispatch of a Slice that already fixed the new channel
  // needs the delivery adapter: an external round is admitted by the external branch (its own adapter,
  // session and tier checks), so a missing built-in adapter must not stop it before that branch runs.
  const reviewerExternal = isExternalDispatch(context.config, 'reviewer')
  if (!reviewerExternal) {
    const renderControlProblem = builtinDispatchProblemOf(slice, context)
    if (renderControlProblem !== '') fail(renderControlProblem)
  }
  let partId = usageKey(slice)
  // A skipped verify / fix on a non-last part leaves `pendingNextPart`: this entrance continues the next
  // part and must not render another review of the skipped part. A marker that no longer fits the Slice
  // (last part, another part, unknown stage) is stale and is dropped before the normal review flow.
  if (!reviewing && isPlainObject(slice.pendingNextPart)) {
    const pending = slice.pendingNextPart
    const parts = Array.isArray(slice.parts) ? slice.parts : []
    const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
    const fits = (pending.stage === 'verify' || pending.stage === 'fix')
      && String(pending.part ?? '') === partId && hasNextPart
    if (fits) {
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
  if (!reviewing && !checkSkipped && !checkUnbased) {
    // Neither a skipped check nor a no-baseline check runs an external build, so no external evidence
    // is owed by them: the report has to say what the check really did instead of stopping on a proof
    // nobody could have produced.
    const { missingExternalEvidence } = await import('./evidence-actions.js')
    const missingEvidence = missingExternalEvidence(slice, workspaceOf(current, slice))
    if (missingEvidence.length > 0) {
      fail(`缺少「${missingEvidence.join('」「')}」的证据：请 Lead 用 Unity MCP 编译后用 evidence-add 登记（by: lead），或请用户手动编译后登记（by: user，带原话）`)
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
  await assertTreeMatchesLastCheck(moduleDir, current, slice, context)
  const reviews = Array.isArray(slice.reviews) ? slice.reviews : []
  const partReviews = reviews.filter((review) => review?.part === partId)
  // Only a record whose result came back can serve as the previous round; the round number still
  // counts every record the part used, so a void round never hands its number out twice.
  const priorReviews = partReviews.filter((review) => isLiveReview(review) && review.ingestedAt != null)
  const previousRound = previousRoundOf(reviews, partId)
  const partIssues = (Array.isArray(slice.issues) ? slice.issues : []).filter((issue) => issue?.part === partId)
  // A closed problem of this part is history, not a question: it is printed in its own section so the
  // Reviewer does not report the same hole as new just because the last fix list does not name it.
  const closedIssues = partIssues.filter((issue) => issue?.status === 'closed')
  const round = nextRoundOf(partReviews, partIssues)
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
  const newFlowRecheck = await newFlowRecheckOf({
    moduleDir, module: current, slice, sliceId, partId, config: context.config
  })
  // A machine-closed round keeps its conclusions but is not a review of this candidate: when the round
  // would close the Slice on a candidate that has no independent review, it goes out as an ordinary one
  // so that review can happen. The machine-proven problems stay closed in the same write and are not asked
  // about again. A round of a middle part closes nothing, so it keeps the machine path.
  const sliceParts = Array.isArray(slice.parts) ? slice.parts : []
  const closesSlice = !Number.isInteger(slice.currentPart) || slice.currentPart + 1 >= sliceParts.length
  const machineLeavesCandidateUnreviewed = closesSlice && deliveryNeedsIndependentReview(slice)
  if (newFlowRecheck !== null && newFlowRecheck.machine && !machineLeavesCandidateUnreviewed) {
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
  const warnings = []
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
  const previousIssuesTable = await previousIssuesForTable({ moduleDir, sliceId, partId, previousRound, slice })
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
  if (snapshotCommit) {
    // This part starts where the previous part was reviewed; the first part starts at the baseline.
    const previousPart = Number.isInteger(slice.currentPart) && slice.currentPart > 0
      ? slice.parts?.[slice.currentPart - 1]
      : null
    const partBase = typeof previousPart?.doneCommit === 'string' && previousPart.doneCommit !== ''
      ? previousPart.doneCommit
      : snapshotBase
    const gitDir = snapshotDir(moduleDir, slice.workspace)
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
    decided = priorReviews.length > 0
      ? await decideReviewScope({
        params, gitDir, partBase, commit: lastCheck.commit, priorReviews, root, collectCallersFn, focus,
        humanMaterialOf
      })
      : {
        scope: 'full',
        reason: previousRound === null && round === 1
          ? '这一段的首轮'
          : '之前几轮的审查记录都作废了，这一轮重新全量审'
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
  const reviewFiles = (Array.isArray(preparedHumanPatch.patchStats?.files) ? preparedHumanPatch.patchStats.files : [])
    .map((file) => String(file?.path ?? ''))
  // The Reviewer reads the human view, so the tier and the caller lookup read it too: the machine
  // archive carries ordinary test edits that would spend the bounded lookup or step the tier up for no
  // product reason. The interface scan reads `primary` (every section the package shows, including a
  // rename that crosses the test/product boundary), the symbol lookup reads `productText` only.
  const humanFullText = preparedHumanPatch.previewReliable === false ? null : preparedHumanPatch.text
  const humanMaterial = humanFullText === null ? null : reviewMaterial(humanFullText, { focus })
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
      : detectInterfaceChange(humanMaterial.primary))
  const tierInfo = effectiveTierOf({
    baseTier: designTier,
    round,
    scope: reviewScope,
    interfaceChanged: interfaceChange?.changed === true
  })
  // The dispatch check and the budget are read against the tier that really runs this round, never the
  // base tier the design named: a round that stepped up must be dispatched with that tier's model.
  const { route, effort } = reviewDispatchOf(context.config, tierInfo.tier)
  const dispatch = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'reviewer',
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
  if (!v2DispatchAccounted(slice, { pilot: pilotExternal }) && !canDispatch(slice, context.config)) {
    return budgetStop('review-render', { moduleDir, module: current, sliceId, slice, config: context.config, context })
  }
  const saved = context.config?.externalAgents?.reviewer ?? {}
  // New protocol: who this round reaches and with which transport. The first review is a fresh child, a
  // recheck continues the Reviewer child of this part when the recorded dispatch identity still matches,
  // and a required independent final review always gets a fresh child.
  const newFlowReview = newFlowReviewTargetOf({
    slice, partId, round, context, agent, route, effort, tier: tierInfo.tier, recheck: newFlowRecheck
  })
  if (isConvergent(slice) && newFlowReview.required && !newFlowReview.available) {
    return stopMissingIndependentReview({
      action: 'review-render', moduleDir, module: current, slice, sliceId, context, agent,
      reason: `${sliceId} 这一段的问题需要独立终审，但每段独立终审只能有一次、已经用过，不能再用普通复审冒充；请换方案或把问题交给用户决定。`
    })
  }
  const reviewerChildName = external ? reviewerNameOf(partId, round, slice) : newFlowReview.target.name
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
      frozenCases: newFlowRecheck?.frozen?.cases ?? null,
      machine: newFlowRecheck?.assessment ?? null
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
      partText: '',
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
      frozenCases: newFlowRecheck?.frozen?.cases ?? null,
      machine: newFlowRecheck?.assessment ?? null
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
  const boardResult = await boardResultOf(() => ensureBoard({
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
    : reviewerPrompt({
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
      transport: isConvergent(slice) ? newFlowReview.target.transport : null,
      controlled: v2Reviewer
    })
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
          : await writeTaskBook(taskBookPath, prompt)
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
        bytes: writtenTaskBookBytes(prompt, written.sha12, external)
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
    `已把 ${sliceId} 第 ${round} 轮审查交给 ${external ? '外部 Reviewer' : 'Reviewer'}（${reviewScope === 'increment' ? '只审增量' : '全量'}，档位 ${tierInfo.tier}，基准档位 ${tierInfo.baseTier}）${reviewTaskId === null ? '' : `（任务 ${reviewTaskId}）`}。`,
    `为什么是这一轮：${decided.reason}`,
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
    checklistSize: rendered.questions.length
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

/** The issue fields a fix task book has to hand over. */
function fixIssueFields(issue, { includeRepair = false } = {}) {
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
  if (includeRepair) fields.repair = latestRepairOf(issue)
  return fields
}

/**
 * Prepare one fix round: write the issue list, create the fix task and render its task book.
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, fixList, context, agent }`
 * @returns the artifacts the caller records in the module document in one write
 */
async function prepareFixRound({
  moduleDir, module, slice, sliceId, partId, round, fixList, context, agent,
  reviewFlow = null, fixerName = null, transport = null
}) {
  // A Slice that already selected the formal built-in channel cannot be handed an old fix book by an
  // instance without the delivery adapter: stop before the issue list or the book is produced.
  const controlProblem = builtinDispatchProblemOf(slice, context)
  if (controlProblem !== '') fail(controlProblem)
  const issuesPath = fixIssuesPathOf(moduleDir, sliceId, partId, round)
  const fields = fixList.map((issue) => fixIssueFields(issue, { includeRepair: reviewFlow === 2 }))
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
  const boardResult = await boardResultOf(() => ensureBoard({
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
    controlled: v2Fixer
  })
  const written = await writeTaskBook(fixTaskBookPath, prompt)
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
    taskBookBytes: writtenTaskBookBytes(prompt, written.sha12, false),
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
 * @returns the issue list with the executed method appended
 */
function issuesWithExecutedRepairs(issues, fixList, round, reviewRound = null) {
  const ids = new Set((Array.isArray(fixList) ? fixList : []).map((issue) => issue?.id).filter(Boolean))
  if (ids.size === 0) return Array.isArray(issues) ? issues : []
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    if (!ids.has(issue?.id)) return issue
    const repair = latestRepairOf(issue)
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
 * The problems of one new-protocol fix round that may be frozen for a machine check: low risk, no
 * suggested patch, at least one acceptance case, and never a contract change. The freeze reads the
 * package `latestRepairOf` really picks (the newest verdict/arbitration package), not the stale package
 * of the original finding.
 * @returns issues whose `repair` is the package really handed to the Fixer
 */
function machineFreezeIssuesOf(slice, fixList) {
  return (Array.isArray(fixList) ? fixList : []).map((issue) => {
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
  afterMutate = null
}) {
  let prepared = null
  const at = currentTime(context)
  const newFlow = reviewFlow === 2 || isConvergent(slice)
  const partUsage = newFlow
    ? usageOf(slice, partId)
    : { fixRounds: 0, expertFixes: 0 }
  const fixRoundNumber = partUsage.fixRounds + partUsage.expertFixes + 1
  const fixer = newFlow
    ? (fixerName ?? fixerNameOf({ slice, part: partId, round: fixRoundNumber }))
    : childNameOf({ role: 'tasker', id: sliceId, slice })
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
      target.issues = issuesWithExecutedRepairs(target.issues, fixList, fixRoundNumber, round)
      target.activeExecutor = { name: fixer, part: partId, round }
      if (frozen !== null && Array.isArray(frozen.cases) && frozen.cases.length > 0) {
        target.frozenCases = frozen
      } else {
        delete target.frozenCases
      }
      if (typeof afterMutate === 'function') afterMutate(target, draft)
    }
    // The fix book goes to the same Tasker, in this part, with this problem list: the watch names the
    // very round `prepareFixRound` is writing, so a late delivery can be told apart from this one.
    recordDispatchWatch(target, {
      role: 'tasker', name: fixer, part: partId, round, at, controlled: v2Fixer
    })
    return null
  }, {
    beforeCommit: async (draft) => {
      prepared = await prepareFixRound({
        moduleDir, module, slice, sliceId, partId, round, fixList, context, agent,
        reviewFlow: newFlow ? 2 : null, fixerName: newFlow ? fixer : null,
        transport: newFlow ? 'new' : null
      })
      const target = findSlice(draft, sliceId)
      if (prepared.board !== null) target.board = prepared.board
    }
  })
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
      '登记后把返回的 dispatchMessage 派给这一轮的 Fixer；改完重新 check。')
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
 * @param options - `{ moduleDir, module, slice, context, agent, partId, round }`
 * @returns the artifacts the caller records in the module document in one write
 */
async function prepareNextPart({ moduleDir, module, slice, context, agent }) {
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
  if (!v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
    return { budgetStopped: true, prospective }
  }
  const boardResult = await boardResultOf(() => ensureBoard({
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
    controlled: v2NextPart
  })
  const written = await writeTaskBook(implTaskBookPathOf(moduleDir, slice.id), prompt)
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
    taskBookBytes: writtenTaskBookBytes(prompt, written.sha12, false),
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
    lines.push('', ...(Array.isArray(prepared.guideLines) ? prepared.guideLines : []))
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
  if (existing.some((item) => isPlainObject(item)
    && item.kind === entry.kind && item.candidateId === entry.candidateId)) return
  target.deliveryV2 = { ...target.deliveryV2, evidence: [...existing, entry] }
}

async function closeReviewRound({ action, moduleDir, current, slice, sliceId, context, agent, at, mutate }) {
  const write = typeof mutate === 'function' ? mutate : () => {}
  const parts = Array.isArray(slice.parts) ? slice.parts : []
  const hasNextPart = Number.isInteger(slice.currentPart) && slice.currentPart + 1 < parts.length
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  if (hasNextPart && isPlainObject(slice.reviewRecovery)) {
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      write(target, draft)
      parkRecoveredPart(target, at)
      return null
    })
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
      target.status = 'reviewed'
      if (isConvergent(slice)) {
        delete target.frozenCases
        delete target.verify
        // The round closes on this exact candidate: that is the only moment the review can be bound to
        // the check, the snapshot and the reviewer that really read it.
        recordIndependentReviewEvidence(target)
      }
      return null
    })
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
  const manualPart = slice.manualImplementation === true
  if (!manualPart && !v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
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
      budgetKey: usageKey(prospective)
    })
    const finished = await completeReviewTask({ teams: context.teams, agent, slice, moduleDir, sliceId, at })
    return { outcome: 'budget', updated: null, prepared: null, finished, stopped }
  }
  let prepared = null
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    // `write` records this round's receipt, so the commit of the passing round is read from the draft
    // that already carries it: the Slice read on entry still has this round marked as not taken back.
    write(target, draft)
    const doneCommit = latestReviewCommitOf(target)
    const targetParts = Array.isArray(target.parts) ? target.parts : []
    target.parts = targetParts.map((part, index) => (index === slice.currentPart
      ? { ...part, doneCommit }
      : part))
    target.currentPart = nextIndex
    target.status = 'implementing'
    delete target.pendingNextPart
    pointActiveExecutorAt(target, slice, { sliceId, partIndex: nextIndex, manual: manualPart })
    // A manual next part writes no dispatch, no watch and no task: the caller only switches the part.
    if (manualPart) return null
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
  }, {
    beforeCommit: async (draft) => {
      prepared = await prepareNextPart({ moduleDir, module: current, slice, context, agent })
      if (prepared.budgetStopped === true) {
        fail(`${sliceId} 下一段的派发次数刚好用完了：请重新调用 ${action} 再按预算停下处理`)
      }
      const target = findSlice(draft, sliceId)
      if (prepared.board !== null) target.board = prepared.board
    }
  })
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
 * Record and classify one new-protocol review result: the ordinary path stays `verifying` so
 * `review-verify` can consume the already-received Reviewer evidence (and dispatch the one Designer
 * arbitration when the policy asks for it); a clean result closes the round right there.
 * @returns the action result for the Lead
 */
async function ingestNewFlow({
  moduleDir, current, slice, sliceId, partId, round, ingestedStage, reviewIndex, reviews, recordPatch,
  newIssues, mergedIssues, counts, uncertain, at, reviewArtifact, reviewValue, external, resultPath,
  resultSha12, dispatch, context, agent
}) {
  const mode = modeOf(current, slice)
  const budget = budgetOf(slice, context.config, partId)
  const plan = planConvergence({ slice, part: partId, mode, issues: mergedIssues, round, budget })
  const backlogRecords = mergedIssues.filter((issue) => plan.backlog.includes(issue.id))
  const backlog = backlogDecisionOf(mergedIssues, backlogRecords, at)
  const baseIssues = backlog.issues
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const handoff = { role: 'reviewer', artifactPath: resultPath, sha12: resultSha12, schemaVersion: 1 }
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
  if (plan.action === 'done') {
    const closed = await closeReviewRound({
      action: 'review-ingest', moduleDir, current, slice, sliceId, context, agent, at,
      mutate: (target, draft) => {
        recordPatch(target)
        target.issues = baseIssues
        appendBacklog(draft, backlog.entries)
        delete target.frozenCases
        delete target.verify
      }
    })
    if (closed.outcome === 'budget') return withBoardNote(closed.stopped, closed.finished.warning)
    committed(closed.updated.module)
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
      `${sliceId} 第 ${round} 轮审查没有留下阻塞项。这一轮：🔴 ${counts.red} 个、必须修 ${counts.mustFix} 个、🟡 ${counts.yellow} 个、🟢 ${counts.green} 个、疑问 ${counts.question} 个。`,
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
      status: 'reviewed',
      next: 'report',
      passed: true,
      counts,
      issueIds: newIssues.map((issue) => issue.id),
      backlogIds: backlog.entries.map((entry) => entry.from),
      handoff,
      text: withDocWarning(withBoardNote(lines.join('\n'), closed.finished.warning), closed.updated.docWarning)
    }
  }
  if (plan.action === 'stop') {
    const kind = plan.reason?.includes('契约') ? 'review-contract'
      : plan.reason?.includes('预算') ? 'budget' : 'fix-limit'
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      recordPatch(target)
      target.issues = baseIssues
      appendBacklog(draft, backlog.entries)
      stopSlice(draft, sliceId, kind, plan.reason, at)
      return null
    })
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
  const verifyIds = [...new Set(plan.blockers)]
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    recordPatch(target, verifyIds)
    target.issues = baseIssues
    appendBacklog(draft, backlog.entries)
    target.status = 'verifying'
    target.verify = { part: partId, round, issueIds: verifyIds, at }
    return null
  })
  committed(updated.module)
  const finished = await finishRoundTask(updated.module)
  const lines = [
    ...(Array.isArray(dispatch.notes) ? dispatch.notes : []),
    `${sliceId} 第 ${round} 轮审查收下了，有 ${verifyIds.length} 个阻塞问题要收口。这一轮：🔴 ${counts.red} 个、必须修 ${counts.mustFix} 个、🟡 ${counts.yellow} 个、🟢 ${counts.green} 个、疑问 ${counts.question} 个。`,
    ...backlogLinesOf(backlog.entries),
    ...questionLinesOf(newIssues),
    ...clueNoteLinesOf(reviewValue),
    ...uncertaintyLinesOf(uncertain),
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
    backlogIds: backlog.entries.map((entry) => entry.from),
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
  sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent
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
  mutate = null
}) {
  const at = currentTime(context)
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    if (Array.isArray(issues)) target.issues = issues
    if (typeof mutate === 'function') mutate(target, draft)
    stopSlice(draft, sliceId, kind, reason, at)
    return null
  })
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
  moduleDir, current, slice, sliceId, partId, round, issues, unfixable, context, agent
}) {
  const reason = `${sliceId} 收件里没有能直接交给 Fixer 的证据或方案（${unfixable.map((issue) => issue.id).join('、')}）：`
    + '缺关键证据不能自动修复，也不能当通过。'
  return stopNewFlowVerify({
    moduleDir, current, slice, sliceId, partId, round, reason, kind: 'review-contract', issues, context, agent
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
  moduleDir, current, slice, sliceId, partId, round, issues, read, record, context, agent
}) {
  const at = currentTime(context)
  // The receipt concluded about the snapshot the last check measured. Every write below continues from
  // those conclusions, so a tree that moved since then voids the round first instead of being consumed.
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '收取 Designer 裁决'
  })
  const arbitration = isPlainObject(read.arbitration) ? read.arbitration : record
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
      moduleDir, current, slice, sliceId, partId, round, reason, kind, issues: stoppedIssues, context, agent, mutate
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
      signal: context.exec?.signal
    })
    if (!dispatch.ok) {
      return {
        ok: false, needsUser: true, action: 'review-verify', reason: dispatch.problems.join('；'), handoff: null,
        text: dispatchText('review-verify', dispatch)
      }
    }
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮'
    })
    // The displayed round follows the same rule as the Fixer name: regular rounds first, then the one
    // conditional expert fallback.
    const usageNow = usageOf(slice, partId)
    const fixerRound = usageNow.fixRounds + usageNow.expertFixes + 1
    const opened = await openFixRound({
      moduleDir, module: current, slice, sliceId, partId, round, fixList, context, agent,
      reviewFlow: 2, transport: 'new', countRegularFixRound: !fixPlan.expert,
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
      mutate: (target, draft) => {
        settled(target)
        appendBacklog(draft, arbitrationBacklog.entries)
      }
    })
  }
  // Nothing needs another fix round: the decisions close the current round.
  const closed = await closeReviewRound({
    action: 'review-verify', moduleDir, current, slice, sliceId, context, agent, at,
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
  moduleDir, current, slice, sliceId, partId, round, plan, issues, verify, context, agent
}) {
  const fixCandidates = issues.filter((issue) => plan.blockers.includes(issue.id) && issue.status !== 'closed')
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
    return stopUnverifiedNewFlow({
      moduleDir, current, slice, sliceId, partId, round, issues: applied, unfixable, context
    })
  }
  const dispatch = await checkDispatch({
    teams: context.teams, tools: context.tools, agent, config: context.config, role: 'task',
    signal: context.exec?.signal
  })
  if (!dispatch.ok) {
    return {
      ok: false, needsUser: true, reason: dispatch.problems.join('；'), handoff: null,
      text: dispatchText('review-verify', dispatch)
    }
  }
  const at = currentTime(context)
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮'
  })
  const usageNow = usageOf(slice, partId)
  const fixerRound = usageNow.fixRounds + usageNow.expertFixes + 1
  const opened = await openFixRound({
    moduleDir, module: current, slice, sliceId, partId, round, fixList: fixable, context, agent,
    reviewFlow: 2, transport: 'new',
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
  if (params.verdicts !== undefined) {
    fail(`${sliceId} 是新流程的 Slice：review-verify 不接受 Lead 手写的 verdicts，技术结论来自 Reviewer 已收件的证据（必要时由插件派 Designer 裁决）。`)
  }
  if (slice.status !== 'verifying') {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，插件核实只用于核实中的 Slice`)
  }
  const partId = usageKey(slice)
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  if (verify === null || !Array.isArray(verify.issueIds)) fail(`${sliceId} 没有等待核实的清单，先 review-ingest 收审查结果`)
  const round = Number.isInteger(verify.round) ? verify.round : latestReviewRound(slice)
  const issues = Array.isArray(slice.issues) ? slice.issues : []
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
  // Every branch below - dispatching the arbitration, taking its receipt, and closing the round - only
  // continues from conclusions about the snapshot the last check measured. A tree that moved since then
  // voids this review round once, here, for all of them; no branch may consume a conclusion about gone code.
  await refuseMovedRound({
    moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '核实'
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
        // Interpreting the received arbitration writes business state: the received file is not a
        // permission, so the real caller and the current project authorization are asked again.
        const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice, context })
        if (businessGrant.problem !== '') fail(businessGrant.problem)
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
        moduleDir, current, slice, sliceId, partId, round, issues, read, record, context, agent
      })
    }
    const dispatched = await dispatchArbitration({
      moduleDir, module: current, slice, part: partId, round,
      issues: issues.filter((issue) => verify.issueIds.includes(issue.id) && issue.status !== 'closed'),
      context,
      ...(params.redispatch === true ? { redispatch: true } : {})
    })
    return arbitrationDispatchResultOf({
      sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent
    })
  }
  const mode = modeOf(current, slice)
  const budget = budgetOf(slice, context.config, partId)
  const plan = planConvergence({ slice, part: partId, mode, issues, round, budget })
  if (plan.action === 'arbitrate') {
    const dispatched = await dispatchArbitration({
      moduleDir, module: current, slice, part: partId, round,
      issues: issues.filter((issue) => plan.blockers.includes(issue.id)), context
    })
    return arbitrationDispatchResultOf({
      sliceId, dispatched, context, moduleDir, current, slice, partId, round, agent
    })
  }
  if (plan.action === 'stop') {
    return stopNewFlowVerify({
      moduleDir, current, slice, sliceId, partId, round, reason: plan.reason, context, agent,
      kind: planStopKindOf(plan.reason)
    })
  }
  if (plan.action === 'done') {
    // Closing is a write that rests on this round's conclusions: the tree is checked once more right
    // before the write, the same way every dispatch and receipt above is.
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '收口本轮审查'
    })
    // `plan.backlog` names ordinary problems that will not get another fix round; closing the round must
    // write them as backlog entries in the same write instead of only dropping the verify block.
    const planBacklogRecords = issues.filter((issue) => (Array.isArray(plan.backlog) ? plan.backlog : []).includes(issue?.id))
    const planBacklog = planBacklogRecords.length === 0
      ? { issues, entries: [] }
      : backlogDecisionOf(issues, planBacklogRecords, at)
    const closed = await closeReviewRound({
      action: 'review-verify', moduleDir, current, slice, sliceId, context, agent, at,
      mutate: (target, draft) => {
        target.issues = planBacklog.issues
        appendBacklog(draft, planBacklog.entries)
        delete target.verify
        delete target.frozenCases
      }
    })
    return settledRoundResultOf({ sliceId, round, closed, at })
  }
  return openNewFlowFixRound({
    moduleDir, current, slice, sliceId, partId, round, plan, issues, verify, context, agent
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

/**
 * Action `review-ingest`: take the Reviewer's result back, record the issues and decide what is next.
 * @param params - `{ moduleDir, sliceId, resultPath }`
 * @param context - action context
 * @returns the next step: the verification checklist, the next part, the reviewed state, or a stop
 */
export async function reviewIngest(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // Any `receipt` that is not absent triggers the strict JSON contract, even when it is an empty string.
  const receipt = receiptValueOf(params.receipt)
  // A round that was already taken back but whose team task could not be marked completed is finished
  // here: only that completion is retried, the result is never read a second time.
  const pending = isPlainObject(slice.pendingBoardTask) ? slice.pendingBoardTask : null
  // A Slice on the delivery protocol keeps that recorded task as history: its rounds are accounted by
  // delivery attempts, so the old completion is not retried and the record is not rewritten.
  if (pending !== null && !isTeamDelivery(slice)) {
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
  // An external round is only ever taken back from the result file the host paired with this very
  // dispatch; the fixed `results/` folder of the built-in Reviewer is not a delivery of it.
  const external = isPlainObject(reviewRecord.dispatch) ? reviewRecord.dispatch : null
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
  const v2ReviewBookSha12 = v2Review
    ? (isPlainObject(reviewRecord.builtinDispatch) && typeof reviewRecord.builtinDispatch.sha12 === 'string'
      && reviewRecord.builtinDispatch.sha12.trim() !== ''
      ? reviewRecord.builtinDispatch.sha12.trim()
      : await taskBookSha12Of(reviewTaskBookPathOf(moduleDir, sliceId, partId, round)))
    : ''
  // A blocked receipt is a report, not a conclusion: when the child could not even write the original
  // there is nothing to receive, so the block goes back to the Lead instead of a "receive first" loop.
  if (v2ReviewStep !== null && blockedReceiptOf(receipt) !== null
    && receivedOriginalOf({
      ...v2ReviewStep,
      attemptId: isPlainObject(receipt) ? receipt.attemptId : '',
      resultPaths: v2ReviewPaths,
      taskBookSha12: v2ReviewBookSha12
    }).problem !== '') {
    return blockedReceiptResult({ action: 'review-ingest', sliceId, receipt })
  }
  // A received original is a persistent record; writing the business state from it still needs this
  // instance to check the real caller and the current project authorization.
  if (v2ReviewStep !== null) {
    const businessProblem = await controlledBusinessProblemOf({
      moduleDir, module: current, slice, context
    })
    if (businessProblem !== '') fail(businessProblem)
  }
  const delivery = await resolveReviewDeliveryPath(params, {
    moduleDir, sliceId, reviewRecord, partId, round, external, receipt, v2: v2ReviewStep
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
  const previousRound = previousRoundOf(reviews, partId)
  // New protocol: the expected coverage is the true issued list of the previous review round (issues file
  // union the executed-method records), so a file edited after the round can neither hide a problem nor
  // ask about one that was machine-closed. Old Slices keep the old file-driven list.
  const expectedPrevious = isConvergent(slice)
    ? await previousIdsForNewFlow({ moduleDir, sliceId, partId, previousRound, slice })
    : await previousFixIds(
      moduleDir, sliceId, partId, previousRound, roundIssuesOf(slice, partId, previousRound)
    )
  const previousCoverageProblems = isConvergent(slice)
    ? previousCoverageProblemsOf(reviewValue, expectedPrevious)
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
      const { patchStats } = patch
      const patchFiles = (Array.isArray(patchStats?.files) ? patchStats.files : []).map((file) => String(file?.path ?? ''))
      const { focus } = await focusOf(moduleDir, slice, context.config, context.pluginRoot)
      // The reviewed patch is the only record of what this old round asked: resolving the rule set from
      // its files rebuilds the same concrete checks the package of that round carried, so the count is
      // not just the design risks and the numbered requirements.
      const inlineRules = await domainRulesOf({ slice, files: patchFiles, focus, moduleDir, context })
      checklistSize = buildQuestions({ slice, specificChecks: inlineRules.specificChecks }).length
    }
  }
  const problems = [...validateReview(reviewValue, { expectedPrevious, checklistSize }), ...previousCoverageProblems]
  if (problems.length > 0) {
    // An external round cannot be re-delivered: its dispatch has already run, so a broken result means a
    // new dispatch. The built-in Reviewer keeps its fixed file and may simply deliver again.
    const retryHint = external === null
      ? '让同一个 Reviewer 补全后再交'
      : '这次外部派发已经执行过，改完要重新调用 review-render 派一次，再用新返回的 resultPath 收件'
    fail(`审查结果不完整，${retryHint}：${problems.map((item) => `- ${item}`).join('\n')}`)
  }
  const dispatch = await checkDispatch({
    teams: context.teams,
    tools: context.tools,
    agent,
    config: context.config,
    role: 'task',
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
  const previous = applyPrevious(Array.isArray(slice.issues) ? slice.issues : [], reviewValue.previous, { round })
  const mergedIssues = [...previous, ...newIssues]
  const counts = countIssues(newIssues)
  // The Reviewer's own record of what it could not verify is kept on the round, not folded into the
  // issues: it is not a finding, not a pass and not a blocker, but the report has to be able to say it.
  const uncertain = reviewUncertaintiesOf(reviewValue)
  const at = currentTime(context)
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
    return ingestNewFlow({
      moduleDir, current, slice, sliceId, partId, round, ingestedStage, reviewIndex, reviews, recordPatch,
      newIssues, mergedIssues, counts, uncertain, at, reviewArtifact, reviewValue, external, resultPath,
      resultSha12, dispatch, context, agent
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
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, context, at, reason }`
 * @returns `{ status, notes }`; `notes` is the board problem and the doc warning the caller still has
 *   to say out loud, or null
 */
async function voidJudgedRound({ moduleDir, module, slice, sliceId, partId, round, context, at, reason }) {
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const status = slice.reviewRecovery?.mode === 'verify' ? 'implementing' : restoreStatusOf(lastCheck?.fromStatus)
  const step = await restoreStepTask({
    teams: context?.teams,
    agent: context?.exec?.agent,
    slice,
    status,
    taskBookPaths: {}
  })
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  let recoveryNote = null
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
  }, {
    beforeCommit: async (draft) => {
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
  })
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
 * @param options - `{ moduleDir, module, slice, sliceId, partId, round, context, at, step }`; `step` is
 *   the name of the step that was about to run, in the words the Lead reads back
 * @throws when the tree moved, or when the comparison could not be made at all
 */
async function refuseMovedRound({ moduleDir, module, slice, sliceId, partId, round, context, at, step }) {
  const problem = await judgedTreeProblem({ moduleDir, module, slice, context })
  if (problem.kind === null) return
  if (problem.kind === TREE_UNCOMPARABLE) {
    fail(`${sliceId} 这次没法比较工作区快照（${problem.detail}）：${step}还没有开始，什么都没改、也没扣次数。` +
      '请先把上面这个问题处理好，再重新调用。')
  }
  const voided = await voidJudgedRound({
    moduleDir, module, slice, sliceId, partId, round, context, at, reason: VERIFY_INVALIDATED_REASON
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

/** Prove every result file still matches its accepted bytes, including nested historical paths. */
async function recoveryDeliveryEvidenceOf(slice, moduleDir, sliceId, resultPath) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  const known = new Map()
  const remember = (entry, fingerprint) => {
    if (typeof entry?.resultPath !== 'string' || entry.resultPath === '' || typeof fingerprint !== 'string') return
    if (fingerprint === '') return
    const key = pathKey(entry.resultPath)
    const values = known.get(key) ?? new Set()
    values.add(fingerprint.slice(0, 12))
    known.set(key, values)
  }
  for (const entry of checks) remember(entry, entry?.resultSha256)
  for (const entry of reviews) remember(entry, entry?.resultSha12)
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

/** Write the independent implementation book used by one recovery, without dispatching it. */
async function writeRecoveryImplementationBook({
  moduleDir, module, slice, sliceId, partId, part, recovery, resultPath, context
}) {
  const taskBookPath = join(tasksDirOf(moduleDir, sliceId), `${partId}-recovery-${recovery.recoveryId}-impl.md`)
  return writeTaskBook(taskBookPath, taskerPrompt({
    module,
    slice,
    moduleDir,
    sliceDir: sliceDirOf(moduleDir, sliceId),
    implTaskId: null,
    addedDecisions: [],
    userQuote: recovery.userQuote,
    asOf: module?.contract?.asOf ?? null,
    resultPath,
    part,
    codeExtensions: codeExtensionsOf(context.config),
    pluginRoot: context.pluginRoot,
    profiles: effectiveCodeProfiles(context.config),
    files: Array.isArray(slice?.scope) ? slice.scope : []
  }))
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
 * Return to the part whose verification was skipped, without touching the work tree or dispatching the
 * next part. A moved tree needs a fresh checked delivery and review; an unchanged tree resumes the old
 * checklist. Every guard runs before the single compare-and-swap write.
 */
export async function reviewRecover(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote', 'userQuote（返回上一段必须带用户原话）')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  if (slice.status !== 'implementing') {
    fail(`${sliceId} 现在是${statusText(slice.status)}，只有上一段跳过核实、下一段刚进实现且尚未开工时才能返回`)
  }
  if (isPlainObject(slice.reviewRecovery)) fail(`${sliceId} 已经有一次恢复在补办，先把这次核实或检查做完`)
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
  if (sameTree && verifyIds.length === 0) fail(`${sliceId} 原审查没有可恢复的待核实项，不能凭跳过记录重新开清单`)
  const at = currentTime(context)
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
      target.verify = { part: previousPartId, round: review.round, issueIds: verifyIds, at, recovered: true }
    } else {
      target.status = 'implementing'
      delete target.verify
    }
    return null
  }, {
    beforeCommit: async (draft) => {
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
    }
  })
  const cancelled = await cancelClearedReminder({
    context, agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  const lines = [
    `${sliceId} 已从 ${nextPartId} 返回相邻上一段 ${previousPartId}，关联第 ${review.round} 轮审查；没有改工作区、重新规划或派发下一段。`,
    sameTree
      ? `工作区仍与上一段检查一致，恢复原待核实清单：${verifyIds.join('、')}。下一步：调用 review-verify。`
      : `工作区在上一段审查后已改变。下一步：写一份本段的新交付文件，顶层 recoveryId 填 ${recoveryId}，带 resultPath 和这次 userQuote 调用 check，再正常审查；旧交付和旧回执不收。`,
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
    recoveryId,
    taskBookPath: recoveryBook?.path ?? null,
    sha12: recoveryBook?.sha12 ?? null,
    handoff: null,
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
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
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const agent = requireAgent(context)
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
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
/**
 * Dependencies of one Slice that ended without delivering (taken back or given up) and were not waived yet.
 * A dependency still in progress is not in this list: it has not ended, so it cannot be waived as gone.
 * @param module - the module document
 * @param slice - the Slice record
 * @returns `[{ id, status }]`
 */
function unwaivedEndedDependenciesOf(module, slice) {
  const byId = new Map((Array.isArray(module?.slices) ? module.slices : []).map((item) => [item?.id, item]))
  const waivers = isPlainObject(slice?.dependencyWaivers) ? slice.dependencyWaivers : {}
  return (Array.isArray(slice?.dependsOn) ? slice.dependsOn : [])
    .filter((id) => !Object.hasOwn(waivers, id))
    .map((id) => ({ id, status: String(byId.get(id)?.status ?? '') }))
    .filter((entry) => ENDED_DEPENDENCY_STATUSES.includes(entry.status))
}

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
 * The decision of one new-protocol `resolve`, in the same shape `decideNext` returns so the existing
 * branches keep their behaviour. The policy answers come from `planConvergence`; the user's rulings are
 * applied on top of it: a problem the user said to fix never turns into a backlog entry, a required
 * independent final review with no allowance left is never bypassed, and the mode's fixed round
 * allowance caps every regular fix round this action could open (the plan skips that cap for an
 * unverified blocker, which must not become a way around it).
 * @param options - `{ module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget }`;
 *   `issues` are the stored records after the user's rulings were applied, `sourceIssues` the records
 *   before that (they still say whether a problem is a question or was left unverified)
 * @returns `{ next, kind, detail, fixList, verifyList, backlogList }`
 */
function resolveNewFlowNext({ module, slice, sliceId, partId, round, issues, sourceIssues, decidedIds, budget }) {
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
    // A single user-fixed item never carries the round past another stop of the same plan: an undecided
    // contract or another root the policy still refuses keeps the whole decision stopped.
    if (plan.action === 'stop') return stopOf(plan.reason)
    const fixable = userFix.filter(fixableRepairIssueOf)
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
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote')
  const agent = requireAgent(context)
  const outcomes = validateOutcomes(params.issueOutcomes)
  const addFixRounds = nonNegativeInteger(params, 'addFixRounds')
  const addDispatches = nonNegativeInteger(params, 'addDispatches')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  const partId = usageKey(slice)
  const round = latestReviewRound(slice)
  if (slice.status !== 'blocked') {
    // A Slice that is not stopped can still need the user's answer about a dependency that ended without
    // delivering. The user's "continue without waiting for it" is recorded here, so the next advancing
    // action passes instead of refusing; this is the only way out of that state for a Slice that already
    // left `blocked` through another stop.
    const ended = unwaivedEndedDependenciesOf(current, slice)
    if (ended.length === 0) {
      fail(`${sliceId} 现在的状态是${statusText(slice.status)}，处理停下只用于等你决定的 Slice`)
    }
    const at = currentTime(context)
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      const waivers = isPlainObject(target.dependencyWaivers) ? { ...target.dependencyWaivers } : {}
      for (const entry of ended) waivers[entry.id] = { at, quote: userQuote }
      target.dependencyWaivers = waivers
      return null
    })
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      waived: ended.map((entry) => entry.id),
      handoff: null,
      text: withDocWarning([
        `${sliceId} 不会等这些已经结束的依赖了：${ended.map((entry) => `${entry.id}（${statusText(entry.status)}）`).join('、')}；用户原话已记下。`,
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
  if (stopKind === 'dependency-reverted' || stopKind === 'dependency-abandoned') {
    // Nothing was reviewed and no code of this Slice changed: the dependency it built on is gone. Lifting
    // the stop only puts the Slice back where it stopped, so no dispatch is counted and no budget is
    // spent - the user still has to say what should happen to this Slice's work, and is told whether that
    // dependency was taken back or abandoned.
    const restoreTo = restoreAfterDependencyRevert(slice)
    const at = currentTime(context)
    const stoppedFrom = slice.blockedReason?.fromStatus ?? null
    const ended = unwaivedEndedDependenciesOf(current, slice)
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      target.status = restoreTo
      if (ended.length > 0) {
        // The user decided this Slice continues without waiting for the dependencies that ended without
        // delivering. All of them are recorded at once, so a second one cannot block the next start again.
        const waivers = isPlainObject(target.dependencyWaivers) ? { ...target.dependencyWaivers } : {}
        for (const entry of ended) waivers[entry.id] = { at, quote: userQuote }
        target.dependencyWaivers = waivers
      }
      return null
    })
    notifyMetrics(context, (metrics) => {
      metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    })
    const restored = findSlice(updated.module, sliceId)
    const nextAction = nextActionForRestoredStatus(restoreTo, restored)
    const why = stopKind === 'dependency-abandoned' ? '依赖放弃' : '依赖退回'
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: restoreTo,
      restoredFrom: stoppedFrom,
      handoff: null,
      text: withDocWarning([
        `${sliceId} ${why}的停下已经解除，状态回到${statusText(restoreTo)}。`,
        ...(ended.length === 0
          ? []
          : [`已经记下用户同意这一片不等 ${ended.map((entry) => entry.id).join('、')}：以后开工或继续都不会再因为等它们而被拒。`]),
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
    signal: context.exec?.signal
  })
  if (!dispatch.ok) {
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
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
    if (sendBack && !v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config)) {
      const detail = `${sliceId} 还差一次派发才能把没交出去的退回补上（${budgetText(prospective, context.config)}）；要和用户商量后再加次数。`
      const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
    const step = sendBack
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
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
  //
  // A ruling the user gave in an earlier `resolve` is read back from the issue itself: a stop that only
  // asked for more budget throws the parameters away, and the problem the user already said has to be
  // fixed must not come back as one that was never settled.
  const ruledFix = (issue) => issue?.userDecision?.outcome === 'fix'
    && issue?.userDecision?.part === partId
    && issue?.userDecision?.round === round
    && issue?.status !== 'closed'
  const decidedIds = [...new Set([
    ...outcomes.filter((outcome) => outcome.outcome === 'fix').map((outcome) => outcome.id),
    ...issues.filter(ruledFix).map((issue) => issue.id)
  ])]
  const nextBudget = budgetOf(prospective, context.config, partId)
  const next = isConvergent(slice)
    ? resolveNewFlowNext({
      module: current, slice: prospective, sliceId, partId, round, issues,
      sourceIssues: Array.isArray(slice.issues) ? slice.issues : [], decidedIds, budget: nextBudget
    })
    : decideNext(prospective, {
      budget: nextBudget,
      round,
      ignoreContract: true,
      skipVerify: true,
      decidedIds
    })
  if (next.next === 'stop') {
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
  backlogPatch = backlogDecisionOf(issues, next.backlogList ?? [], at)
  if (next.next === 'verify') {
    // Lifting the stop is not a verdict on the blockers nobody ran: adding rounds or dispatches only
    // buys budget, so the Slice goes back to the verification with exactly the items that still have no
    // conclusion. The ones the user did rule on are already off the list, and their outcomes stay.
    const newFlowVerify = isConvergent(slice)
    const verifyList = Array.isArray(next.verifyList) ? next.verifyList : []
    const verifyIds = [...new Set(verifyList.map((issue) => issue.id))]
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      applyDecisions(target, draft)
      resolveStop(draft, sliceId, `用户：${userQuote}`, at)
      target.status = 'verifying'
      target.verify = { part: partId, round, issueIds: verifyIds, at }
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
    return {
      ok: true,
      action: 'resolve',
      sliceId,
      status: 'verifying',
      next: 'verify',
      round,
      verifyIds,
      backlogIds: backlogPatch.entries.map((entry) => entry.from),
      handoff: null,
      text: withDocWarning(lines.join('\n'), updated.docWarning)
    }
  }
  if (!v2DispatchAccounted(prospective) && !canDispatch(prospective, context.config) && next.next === 'fix') {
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
  if (next.next === 'fix') {
    // The fix round is paid for with the conclusions this round was taken back with, so the work tree has
    // to be the one the review judged. Waiting for the user is exactly where the tree gets edited, so this
    // is the last moment the check can catch it without spending a dispatch on code nobody reviewed.
    await refuseMovedRound({
      moduleDir, module: current, slice, sliceId, partId, round, context, at, step: '开修复轮'
    })
    // Every new-protocol formal fix goes to a new Fixer; the old protocol keeps its own Tasker name.
    const newFlowFix = isConvergent(slice)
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
      ...(newFlowFix ? {
        reviewFlow: 2,
        transport: 'new'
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
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
    const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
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
 * Action `submitted`: the user committed the work. Compare the work against the checked snapshot,
 * drop the snapshot refs of these Slices and record the submission.
 * @param params - `{ moduleDir, userQuote, sliceId, all }`
 * @param context - action context
 * @returns a summary with the leftover comparison warnings; `{ ok: false, needsUser: true }` when a
 *   changelist could not be asked about, in which case that Slice keeps its state and its refs
 */
export async function submitted(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote')
  const all = params.all === true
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
      // A P4 workspace has no local history to compare with: the changelist is the unit of submission.
      // A pending changelist only earns a reminder; a submitted or unknown one counts as submitted,
      // because P4 may hand out a new number on submit.
      const record = isPlainObject(current?.cls?.[slice.workspace]) ? current.cls[slice.workspace] : null
      if (Number.isInteger(record?.number)) {
        let change
        try {
          change = await readChange(p4Settings(workspace, context?.p4), record.number)
        } catch (error) {
          unverified.push({
            slice,
            reason: `${slice.id} 的模块 CL ${record.number} 没查成（${reasonOf(error)}）`
          })
          continue
        }
        if (change?.ok === true && change.status === 'pending') {
          warnings.push(`模块 CL ${record.number} 还没提交；提交后下一个 P4 工作区的 Slice 会自动建新 CL`)
        }
      }
      verified.push({ slice, gitDir })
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
    verified.push({ slice, gitDir })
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
      })
      docWarning = updated.docWarning
    } catch (error) {
      if (error?.commitState === 'unknown') {
        commitState = 'unknown'
        warnings.push(`这次提交登没登记成功说不准（${reasonOf(error)}）；所有快照引用都原样留着，先看一眼 module.json 再决定`)
      } else if (/别的会话刚改过这个模块/.test(String(error?.message ?? ''))) {
        commitState = 'conflict'
        warnings.push(`这次没有记成已提交：模块在这次调用期间被别的动作改过；所有快照引用都原样留着，重新读一次状态再提交`)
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
 * Delete one module's private snapshot directory in two steps so a concurrent restart cannot lose new
 * evidence: the directory is moved to a unique quarantine name first (an atomic rename inside the module
 * directory), then only that quarantined path is removed. A module reopened meanwhile can create a fresh
 * `.snapshots` and this call never touches it.
 * @param moduleDir - absolute module directory
 * @param at - timestamp used in the quarantine name
 * @returns `{ removed }`; false when there was nothing to remove
 */
async function purgeSnapshotDir(moduleDir, at) {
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
  await rm(quarantine, { recursive: true, force: true })
  return { removed: true }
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
    const purged = await purgeSnapshotDir(moduleDir, currentTime(context))
    return {
      ok: true,
      action: 'close',
      purged: purged.removed,
      text: purged.removed
        ? '模块早就结束了；这次只把快照库删掉了。patch、报告和审查记录还在模块目录里。'
        : '模块早就结束了，本来就没有快照库；没有删任何东西。'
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
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
    metrics.clearModule?.(moduleDir, { dropQueued: false })
  })
  // The purge runs right after the state write and only against the revision this call closed. A module
  // reopened by `replan` in between is generation 1 again and is left alone; the quarantine rename keeps
  // even a fresh snapshot store out of reach.
  let purged = false
  if (purgeSnapshots) {
    const latest = await readModule(moduleDir).catch(() => null)
    if (latest !== null && latest.revision === updated.module.revision) {
      purged = (await purgeSnapshotDir(moduleDir, at)).removed
    } else {
      warnings.push('模块在这次关闭之后又被改过（多半是重新规划了），快照库没有删，免得删掉新模块的基线')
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
    closedWithSlices: abandonedNow.map((slice) => ({ id: String(slice.id), fromStatus: String(slice.status ?? '') })),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}
