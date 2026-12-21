/**
 * Integration and same-version checks for a Slice on the team delivery protocol.
 *
 * The functions here only read the records they are handed: they never touch disk, the clock or the
 * host. A caller reads the registered originals and asks the trusted host for writer evidence; this
 * module judges whether one delivery really is the whole integrated result of several executors, which
 * same-step attempts still await settlement or integration, and whether the delivery state a check
 * started from is still the same one when it wants to freeze a candidate. Nothing here merges, commits,
 * rewrites or deletes anything.
 *
 * Causal order comes from facts recorded at registration time (which published checks and received
 * attempts already existed, and which earlier attempts of the same task the new one continues), never
 * from date strings, equal clocks or file-name guesses. A same-task re-dispatch continues the earlier
 * attempts it replaces, and a different-task handover continues the one frontier it explicitly recorded
 * as received and checked; a later attempt inherits that covered history only when every received
 * attempt it listed at registration was already covered by that one frontier and no other fork exists.
 * Everything else remains an integration branch that has to be covered with a trusted snapshot binding.
 * A closed, unreceived attempt is not automatically discarded: only one whose server-recorded
 * replacement chain ends in a received same-task successor that is already the current delivery, covered
 * history or an integration branch is accounted for through that successor's proof.
 */

import { inputVersionDigestOf, inputVersionTextOf } from './delivery-contract.js'
import { isInside, pathKey, toSlash } from './fs-utils.js'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The comparable step of one built-in attempt: role, stage, part and round all have to agree. */
function attemptStepOf(attempt) {
  return {
    role: textOf(attempt?.role),
    stage: textOf(attempt?.stage),
    part: textOf(attempt?.part),
    round: Number.isInteger(attempt?.round) ? attempt.round : null
  }
}

/** Whether one attempt answers the same step as another. */
function sameStepOf(left, right) {
  return left.role === right.role
    && left.stage === right.stage
    && left.part === right.part
    && left.round === right.round
}

/** Whether one attempt belongs to the built-in channel, Slice and plan generation in scope. */
function attemptInScopeOf(attempt, sliceId, generation) {
  if (!isPlainObject(attempt)) return false
  if (textOf(attempt.channel) === 'external') return false
  if (sliceId !== '' && textOf(attempt.sliceId) !== '' && textOf(attempt.sliceId) !== sliceId) return false
  if (!Number.isInteger(generation)) return true
  if (!Number.isInteger(attempt.planGeneration)) return true
  return attempt.planGeneration === generation
}

/** Whether one attempt record carries any start/run trace; such an attempt is not "never started". */
function attemptStartedOf(attempt) {
  const status = textOf(attempt?.status)
  const spent = isPlainObject(attempt?.budget) && attempt.budget.spent === true
  return isPlainObject(attempt?.verifiedRun)
    || isPlainObject(attempt?.hostStart)
    || isPlainObject(attempt?.verifiedPublish)
    || isPlainObject(attempt?.result)
    || spent
    || textOf(attempt?.startState) === 'started'
    || textOf(attempt?.startedAt) !== ''
    || status === 'running'
    || status === 'received'
}

/** The recorded original of one attempt, or null when none was received. */
function attemptResultOf(attempt) {
  const result = isPlainObject(attempt?.result) ? attempt.result : null
  if (result === null) return null
  const path = textOf(result.path)
  const sha256 = textOf(result.sha256).toLowerCase()
  if (path === '' || sha256 === '') return null
  return { path, sha256 }
}

/** Whether one result is exactly the path and bytes a registration relation recorded. */
function relationMatchesResult(relation, result) {
  if (result === null) {
    return textOf(relation?.resultPath) === '' && textOf(relation?.resultSha256) === ''
  }
  const relationPath = textOf(relation?.resultPath)
  const relationSha = textOf(relation?.resultSha256).toLowerCase()
  return relationPath !== '' && relationSha !== ''
    && pathKey(relationPath) === pathKey(result.path)
    && relationSha === result.sha256
}

/** Whether the current attempt's registration relation names this earlier attempt of the same task. */
function supersededByCurrentOf(current, attempt) {
  if (!isPlainObject(current)) return false
  const result = attemptResultOf(attempt)
  // A record that claims it was received but carries no usable original is not proven to be the old
  // attempt this delivery continues; leave it as a branch so its broken evidence is reported.
  if (textOf(attempt?.status) === 'received' && result === null) return false
  const relations = Array.isArray(current.replaces) ? current.replaces : []
  return relations.some((relation) => (
    textOf(relation?.attemptId) === textOf(attempt?.attemptId)
    && relationMatchesResult(relation, result)
  ))
}

/** Whether a published check entry and its registration anchor describe the same published check. */
function anchorMatchesCheckEntry(anchor, entry) {
  if (!isPlainObject(anchor) || !isPlainObject(entry)) return false
  const anchorRound = Number.isInteger(anchor.round) ? anchor.round : null
  const entryRound = Number.isInteger(entry.round) ? entry.round : null
  const anchorPassed = anchor.passed === true ? true : (anchor.passed === false ? false : null)
  const entryPassed = entry.passed === true ? true : (entry.passed === false ? false : null)
  return Number.isInteger(anchor.n) && anchor.n === entry.n
    && textOf(anchor.runId) !== '' && textOf(anchor.runId) === textOf(entry.runId)
    && textOf(anchor.commit) !== '' && textOf(anchor.commit) === textOf(entry.commit)
    && textOf(anchor.resultPath) !== ''
    && pathKey(anchor.resultPath) === pathKey(textOf(entry.resultPath))
    && textOf(anchor.resultSha256).toLowerCase() === textOf(entry.resultSha256).toLowerCase()
    && textOf(anchor.part) === textOf(entry.part)
    && anchorRound === entryRound
    && anchorPassed === entryPassed
}

/** Whether a live check entry is the exact result of one received sibling. */
function checkEntryMatchesResult(entry, result) {
  if (!isPlainObject(entry) || result === null) return false
  const recordedPath = textOf(entry.resultPath)
  if (recordedPath === '') return false
  return pathKey(recordedPath) === pathKey(result.path)
    && textOf(entry.resultSha256).toLowerCase() === result.sha256
}

/** One registration anchor list, or an empty list when an old record has none. */
function anchorListOf(attempt, key) {
  return Array.isArray(attempt?.[key]) ? attempt[key] : []
}

/** Whether the registration recorded one published check for this prior received attempt. */
function checkPublishedAtRegistrationOf({ checks, attempt, node }) {
  const result = attemptResultOf(node?.attempt)
  if (result === null) return false
  const anchors = anchorListOf(attempt, 'publishedChecksAtRegistration')
  return anchors.some((anchor) => checks.some((entry) => (
    checkEntryMatchesResult(entry, result) && anchorMatchesCheckEntry(anchor, entry)
  )))
}

/**
 * The one earlier received attempt a different-task registration explicitly continues, or null.
 *
 * Every prior received attempt listed at registration has to be covered by the same frontier, that
 * frontier's check had to be published before this registration, and every earlier received attempt the
 * frontier already covers has to be listed in the anchor too. A missing entry, an unknown attempt, a
 * changed original or a second fork leaves the later attempt unproven instead of guessing a chain.
 */
function serialPredecessorOf({ checks, attempt, earlierNodes, priorById, lineage }) {
  const entries = anchorListOf(attempt, 'priorReceivedAtRegistration')
  if (entries.length === 0 || textOf(attempt.taskId) === '') return null
  const mapped = []
  const listedIds = new Set()
  for (const entry of entries) {
    const id = textOf(entry?.attemptId)
    if (id === '' || listedIds.has(id)) return null
    listedIds.add(id)
    const node = priorById.get(id)
    if (node === undefined) return null
    if (textOf(entry.taskId) !== '' && textOf(entry.taskId) !== textOf(node.attempt.taskId)) return null
    if (!relationMatchesResult(entry, attemptResultOf(node.attempt))) return null
    mapped.push(node)
  }
  const directIds = new Set()
  for (const relation of anchorListOf(attempt, 'replaces')) {
    const node = priorById.get(textOf(relation?.attemptId))
    if (node !== undefined && relationMatchesResult(relation, attemptResultOf(node.attempt))) {
      directIds.add(node.id)
    }
  }
  const candidates = []
  for (const candidate of mapped) {
    // Same-task continuation is recorded by `replaces`, never guessed from a check anchor.
    if (textOf(candidate.attempt.taskId) === textOf(attempt.taskId)) continue
    const candidateLineage = lineage.get(candidate.id)
    if (!(candidateLineage instanceof Set) || candidateLineage.size === 0) continue
    if (!checkPublishedAtRegistrationOf({ checks, attempt, node: candidate })) continue
    if (!mapped.every((node) => node.id === candidate.id || candidateLineage.has(node.id))) continue
    if (![...directIds].every((id) => id === candidate.id || candidateLineage.has(id))) continue
    if (!earlierNodes.every((node) => node.id === candidate.id
      || !candidateLineage.has(node.id) || listedIds.has(node.id))) continue
    candidates.push(candidate)
  }
  return candidates.length === 1 ? candidates[0] : null
}

/**
 * Walk the same-step registered attempts in registration order and compute the received history each
 * one carries. The walk is iterative and every edge points to an earlier attempt, so a chain always
 * terminates; an attempt only inherits covered history through exact same-task replacements or through
 * the single serial frontier that all of its registration-time received attempts already covered.
 * @param slice - one Slice record
 * @param options - `{ step, sliceId, generation }`
 * @returns a map from attempt id to the set of received attempt ids covered by that attempt
 */
function historyLineageMapOf(slice, { step, sliceId, generation }) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const earlierNodes = []
  const priorById = new Map()
  const lineage = new Map()
  for (const attempt of attempts) {
    if (!attemptInScopeOf(attempt, sliceId, generation)) continue
    if (!sameStepOf(attemptStepOf(attempt), step)) continue
    const id = textOf(attempt?.attemptId)
    if (id === '' || textOf(attempt.status) !== 'received') continue
    const own = new Set([id])
    if (attemptResultOf(attempt) !== null) {
      for (const relation of anchorListOf(attempt, 'replaces')) {
        const node = priorById.get(textOf(relation?.attemptId))
        if (node === undefined || !relationMatchesResult(relation, attemptResultOf(node.attempt))) continue
        own.add(node.id)
        for (const covered of lineage.get(node.id) ?? []) own.add(covered)
      }
      const predecessor = serialPredecessorOf({
        checks, attempt, earlierNodes, priorById, lineage
      })
      if (predecessor !== null) {
        own.add(predecessor.id)
        for (const covered of lineage.get(predecessor.id) ?? []) own.add(covered)
      }
    }
    lineage.set(id, own)
    const node = { id, attempt }
    earlierNodes.push(node)
    priorById.set(id, node)
  }
  return lineage
}

/** The received attempts covered by the current attempt's proven history, including itself. */
function historyCoverageOf(slice, currentAttempt, generation = null) {
  if (!isPlainObject(currentAttempt)) return new Set()
  const currentId = textOf(currentAttempt.attemptId)
  if (currentId === '') return new Set()
  const wantedGeneration = Number.isInteger(generation)
    ? generation
    : (Number.isInteger(currentAttempt.planGeneration) ? currentAttempt.planGeneration : null)
  const step = attemptStepOf(currentAttempt)
  const sliceId = textOf(slice?.id)
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const present = attempts.some((item) => textOf(item?.attemptId) === currentId)
  const working = present
    ? slice
    : {
      ...slice,
      deliveryV2: { ...(slice?.deliveryV2 ?? {}), attempts: [...attempts, currentAttempt] }
    }
  const lineage = historyLineageMapOf(working, { step, sliceId, generation: wantedGeneration })
  const covered = lineage.get(currentId)
  return covered instanceof Set ? covered : new Set()
}

/** Whether `replacedBy` leads from one closed attempt through closed attempts to a received successor. */
function replacementChainReaches({ attemptsById, from, targetId, inScope }) {
  let cursor = textOf(from?.replacedBy)
  if (cursor === '') return false
  const visited = new Set()
  const limit = Math.max(1, attemptsById.size + 1)
  for (let step = 0; step < limit && cursor !== ''; step += 1) {
    if (visited.has(cursor)) return false
    visited.add(cursor)
    if (cursor === targetId) return true
    const node = attemptsById.get(cursor)
    if (node === undefined || !inScope(node)) return false
    if (textOf(node.taskId) !== textOf(from.taskId)) return false
    if (!['cancelled', 'replaced'].includes(textOf(node.status))) return false
    cursor = textOf(node.replacedBy)
  }
  return false
}

/**
 * The received same-task successor that took over one closed, unreceived attempt and is accounted for by
 * the current delivery, or an empty string.
 *
 * The chain has to be recorded by the server (`replacedBy` through closed attempts, plus the successor's
 * exact `replaces` entry for the old attempt); the successor has to be received, in the same step/Slice/
 * generation and either the current attempt, covered history or an integration branch. Callers still
 * verify the successor's original when it is history or a branch; a broken chain, an in-flight attempt,
 * a cross-step successor or an unaccounted one leaves the old attempt in place.
 */
function replacementSuccessorIdOf({
  attempts, attemptsById, attempt, step, sliceId, generation, accountedIds
}) {
  if (!['cancelled', 'replaced'].includes(textOf(attempt?.status))) return ''
  if (attemptResultOf(attempt) !== null) return ''
  const taskId = textOf(attempt.taskId)
  if (taskId === '' || textOf(attempt.replacedBy) === '') return ''
  const inScope = (node) => isPlainObject(node)
    && attemptInScopeOf(node, sliceId, generation)
    && sameStepOf(attemptStepOf(node), step)
  for (const candidate of attempts) {
    if (!inScope(candidate)) continue
    const candidateId = textOf(candidate.attemptId)
    if (candidateId === '' || candidateId === textOf(attempt.attemptId)) continue
    if (textOf(candidate.taskId) !== taskId) continue
    if (textOf(candidate.status) !== 'received' || attemptResultOf(candidate) === null) continue
    if (!accountedIds.has(candidateId)) continue
    if (!replacementChainReaches({ attemptsById, from: attempt, targetId: candidateId, inScope })) continue
    const exact = anchorListOf(candidate, 'replaces').some((relation) => (
      textOf(relation?.attemptId) === textOf(attempt.attemptId)
      && relationMatchesResult(relation, null)
    ))
    if (exact) return candidateId
  }
  return ''
}

/**
 * Whether one received attempt may be treated as already-checked history of the current delivery.
 *
 * The causal facts are the registration anchors written by the server: a same-task replacement carries
 * the earlier attempts it replaces, and a different-task handover carries the one received frontier that
 * covered every prior received attempt at registration and whose check was already published. Covered
 * history can therefore cross several serial handovers without counting the covered attempts again as
 * independent branches; parallel forks, missing anchors and changed originals remain uncovered.
 * @param slice - one Slice record
 * @param attempt - one received sibling attempt
 * @param currentAttempt - the attempt being checked
 * @returns true when the anchors prove this result is covered history of the current attempt
 */
export function deliveryAttemptCheckedOf(slice, attempt, currentAttempt = null) {
  if (!isPlainObject(attempt) || !isPlainObject(currentAttempt)) return false
  const siblingId = textOf(attempt.attemptId)
  if (siblingId === '' || siblingId === textOf(currentAttempt.attemptId)) return false
  return historyCoverageOf(slice, currentAttempt).has(siblingId)
}

/**
 * Why a formal V2 multi-branch delivery may not be frozen as the whole integrated result, or [].
 *
 * A formal integration happens in the Slice's own pre-registered, non-primary Git workspace: the user's
 * primary workspace is never the integration target by default, and no arbitrary registered root is
 * accepted. The integrator has to be a separate task/executor that did not write any branch, and the
 * Slice needs a real Git common-baseline commit. Old pilots and old paths are not judged here.
 * @param options - `{ module, slice, scope }`; `scope` is `deliveryIntegrationScopeOf` of the current attempt
 * @returns Chinese problem sentences
 */
export function deliveryFormalIntegrationProblemsOf({ module, slice, scope } = {}) {
  const problems = []
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const names = Object.keys(workspaces)
  const primary = textOf(module?.primaryWorkspace) || names[0] || ''
  const wsName = textOf(slice?.workspace)
  const ws = wsName !== '' && Object.hasOwn(workspaces, wsName) ? workspaces[wsName] : null
  if (wsName === '' || ws === null) {
    problems.push(`这一片登记的 workspace（${wsName || '未写'}）不在模块工作区表里：不能确认独立整合区`)
  } else {
    if (wsName === primary) {
      problems.push(`这一片登记在模块主工作区（${wsName}，用户主区）：不能把用户主区当正式分路整合目标；`
        + '请预先为这一片登记独立的 Git integration 工作区，旧试验路径不变')
    }
    if (textOf(ws?.vcs) !== 'git') problems.push(`工作区 ${wsName} 不是 Git 工作区：正式分路整合只支持 Git`)
    const root = textOf(ws?.root)
    if (root === '') {
      problems.push(`工作区 ${wsName} 没有登记根目录`)
    } else {
      for (const [otherName, other] of Object.entries(workspaces)) {
        if (otherName === wsName) continue
        const otherRoot = textOf(other?.root)
        if (otherRoot === '') continue
        if (isInside(root, otherRoot) || isInside(otherRoot, root)) {
          problems.push(`整合工作区 ${wsName} 和 ${otherName} 的根目录重叠：不能算独立区`)
        }
      }
    }
  }
  const baseline = isPlainObject(slice?.deliveryV2?.baseline) ? slice.deliveryV2.baseline : null
  if (baseline === null || textOf(baseline.head) === '' || textOf(baseline.headState) !== 'commit') {
    problems.push('这一片没有登记真实 Git 共同基准提交（deliveryV2.baseline.head/headState）：'
      + '正式分路整合要在独立工作区的共同基准上完成，不能凭移交证明拍用户原主区')
  }
  const current = scope?.current
  const branches = Array.isArray(scope?.branches) ? scope.branches : []
  const curRef = textOf(current?.executorRef)
  const curTask = textOf(current?.taskId)
  if (curRef === '') problems.push('当前整合交付没有登记实际执行者（executorRef）：无法证明整合者不是分路写入者')
  if (curTask === '') problems.push('当前整合交付没有登记任务编号：无法证明整合者是单独的任务')
  for (const branch of branches) {
    const branchId = textOf(branch?.attemptId)
    const branchRef = textOf(branch?.executorRef)
    if (branchRef === '') {
      problems.push(`分路尝试 ${branchId || '（没写编号）'} 没有登记实际执行者（executorRef）：无法与整合者区分`)
    }
    if (curRef !== '' && branchRef !== '' && branchRef === curRef) {
      problems.push(`换人：当前整合交付和分路尝试 ${branchId} 登记的是同一个执行者（${curRef}）；整合者必须未参与分路写入`)
    }
    if (curTask !== '' && textOf(branch?.taskId) === curTask) {
      problems.push(`当前整合交付和分路尝试 ${branchId} 是同一个任务（${curTask}）；整合必须由未参与分路写入的独立任务/执行者完成`)
    }
    if (isPlainObject(current?.executorIdentity) && isPlainObject(branch?.executorIdentity)
      && JSON.stringify(current.executorIdentity) === JSON.stringify(branch.executorIdentity)) {
      problems.push(`换人：当前整合交付和分路尝试 ${branchId} 的执行身份相同；整合者不能是分路写入者`)
    }
  }
  return [...new Set(problems)]
}

/**
 * Classify the built-in attempts of one step against the delivery being checked.
 *
 * Attempts of other steps and generations are history. A received sibling covered by the current
 * attempt's proven serial/replacement history is returned as `history`; every other received sibling is
 * an integration branch. Closed, unreceived attempts are split: one whose server-recorded replacement
 * chain ends in a received same-task successor that is the current attempt, covered history or an
 * integration branch is returned as `replacedClosed`; every other closed attempt stays in `closed` and
 * still needs its own evidence. Open, unsettled and unidentified same-step attempts are returned
 * separately so the caller can require an exact trusted release/not-started/read-only fact for each; an
 * empty attempt number cannot hide one.
 * @param slice - one Slice record
 * @param options - `{ attemptId, generation }`; the attempt the current delivery belongs to
 * @returns the classified scope
 */
export function deliveryIntegrationScopeOf(slice, { attemptId = '', generation = null } = {}) {
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const wanted = textOf(attemptId)
  const currentIndex = wanted === '' ? -1 : attempts.findIndex((item) => textOf(item?.attemptId) === wanted)
  const empty = {
    known: false,
    current: null,
    history: [],
    branches: [],
    replacedClosed: [],
    open: [],
    closed: [],
    unsettled: [],
    unidentified: [],
    laterReceived: []
  }
  if (currentIndex < 0) return empty
  const current = attempts[currentIndex]
  const sliceId = textOf(slice?.id)
  if (!attemptInScopeOf(current, sliceId, generation)) return empty
  const step = attemptStepOf(current)
  const branches = []
  const history = []
  const closedRaw = []
  const open = []
  const unsettled = []
  const unidentified = []
  const laterReceived = []
  const openStatuses = ['reserved', 'running', 'unknown']
  const closedStatuses = ['cancelled', 'replaced']
  const covered = historyCoverageOf(slice, current, generation)
  const allAttempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const attemptsById = new Map(allAttempts
    .filter((item) => isPlainObject(item) && textOf(item.attemptId) !== '')
    .map((item) => [textOf(item.attemptId), item]))
  attempts.forEach((attempt, index) => {
    if (index === currentIndex) return
    if (!attemptInScopeOf(attempt, sliceId, generation)) return
    const attemptIdOf = textOf(attempt?.attemptId)
    if (attemptIdOf === '') {
      // Without an attempt number the record cannot be matched to a step or cleared by a specific
      // observation; it stays visible instead of silently counting as nothing.
      unidentified.push(attempt)
      return
    }
    if (!sameStepOf(attemptStepOf(attempt), step)) return
    const status = textOf(attempt.status)
    if (status === 'received') {
      if (index > currentIndex) laterReceived.push(attempt)
      if (covered.has(attemptIdOf)) {
        history.push(attempt)
        return
      }
      branches.push(attempt)
      return
    }
    if (openStatuses.includes(status)) open.push(attempt)
    else if (closedStatuses.includes(status)) closedRaw.push(attempt)
    else unsettled.push(attempt)
  })
  const accountedIds = new Set([
    textOf(current.attemptId),
    ...history.map((item) => textOf(item.attemptId)),
    ...branches.map((item) => textOf(item.attemptId))
  ])
  const replacedClosed = []
  const closed = []
  for (const attempt of closedRaw) {
    const successorId = replacementSuccessorIdOf({
      attempts: allAttempts, attemptsById, attempt, step, sliceId, generation, accountedIds
    })
    if (successorId === '') closed.push(attempt)
    else replacedClosed.push(attempt)
  }
  return {
    known: true, current, history, branches, replacedClosed, open, closed, unsettled, unidentified, laterReceived
  }
}

/** The exact clear entry the trusted stop check produced for one attempt, or null. */
function stopClearOf(writerStop, attempt, sliceId) {
  if (!isPlainObject(writerStop)) return null
  const cleared = Array.isArray(writerStop.cleared) ? writerStop.cleared : []
  const wantedSlice = textOf(attempt?.sliceId) || textOf(sliceId)
  return cleared.find((item) => item?.kind === 'attempt'
    && textOf(item.attemptId) === textOf(attempt?.attemptId)
    && (wantedSlice === '' || textOf(item.sliceId) === wantedSlice)) ?? null
}

/** One Chinese label for an attempt in a problem sentence. */
function attemptLabelOf(attempt) {
  return `${textOf(attempt?.attemptId) || '（没写编号）'}（任务 ${textOf(attempt?.taskId) || '没写'}）`
}

/**
 * Why same-step attempts are not settled or the current delivery may not be frozen as the whole
 * integrated result, or an empty list.
 *
 * Non-received same-step attempts must each have this call's trusted clear entry: a proven read-only
 * execution, a trusted `not-started` with no run traces, or an explicit same-task replacement recorded
 * when the current attempt registered. A plain exit, a cancellation, a replacement of another task or an
 * early check never settles an attempt that may have produced files. Unchecked received branches are
 * judged by their own verified originals, the current delivery's filesTouched, their common input
 * version and a delivered snapshot bound to every branch attempt and original digest.
 * @param options - `{ slice, attemptId, generation, branchFacts, declaredFiles, writerStop }`;
 *   `branchFacts` carries `{ attemptId, files, problem }` from the caller's verified read of each branch
 *   (and, when available, each covered history) original, and `writerStop` is this checkpoint's
 *   `writerStopCheckOf` result
 * @returns `{ problems, scope }` with Chinese sentences
 */
export function deliveryIntegrationProblemsOf({
  slice, attemptId = '', generation = null, branchFacts = [], declaredFiles = [], writerStop = null
} = {}) {
  const scope = deliveryIntegrationScopeOf(slice, { attemptId, generation })
  if (!scope.known) {
    return {
      problems: ['读不出这次交付对应的是哪一次尝试，不能核对该段轮的支线是否都已经纳入'],
      scope
    }
  }
  const problems = []
  if (scope.laterReceived.length > 0) {
    problems.push(`这次交付 ${textOf(scope.current?.attemptId)} 不是同一段轮里最新的已收件尝试：`
      + `后面还有 ${scope.laterReceived.map(attemptLabelOf).join('、')}。较早分支的结果不能当作集成后的整包交付；`
      + '请由集成者按全部支线交一份新交付，或先核对旧记录后再 check')
  }
  // A closed, unreceived attempt that a received same-task successor already took over still has to pass
  // its own stop check first: every `replacedClosed` attempt stays in the nonReceived loop below, and the
  // verified successor only releases the product question after the stop observation and its clear way
  // were accepted. If the successor is missing, unreadable or changed, the old attempt also stays in the
  // blocking set instead of being silently dropped.
  const allAttempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const attemptsById = new Map(allAttempts
    .filter((item) => isPlainObject(item) && textOf(item.attemptId) !== '')
    .map((item) => [textOf(item.attemptId), item]))
  const accountedIds = new Set([
    textOf(scope.current?.attemptId),
    ...scope.history.map((item) => textOf(item.attemptId)),
    ...scope.branches.map((item) => textOf(item.attemptId))
  ])
  const step = attemptStepOf(scope.current)
  const sliceId = textOf(slice?.id)
  const verifiedReplacedClosed = new Set()
  for (const attempt of Array.isArray(scope.replacedClosed) ? scope.replacedClosed : []) {
    const successorId = replacementSuccessorIdOf({
      attempts: allAttempts, attemptsById, attempt, step, sliceId, generation, accountedIds
    })
    if (successorId === '') continue
    if (successorId === textOf(scope.current?.attemptId)) {
      verifiedReplacedClosed.add(textOf(attempt.attemptId))
      continue
    }
    const fact = (Array.isArray(branchFacts) ? branchFacts : [])
      .find((item) => textOf(item?.attemptId) === successorId) ?? null
    if (fact === null || textOf(fact.problem) === '') {
      verifiedReplacedClosed.add(textOf(attempt.attemptId))
    }
  }
  const nonReceived = [
    ...scope.open.map((attempt) => ({ attempt, state: '在途' })),
    ...scope.closed.map((attempt) => ({ attempt, state: '已关闭' })),
    ...(Array.isArray(scope.replacedClosed) ? scope.replacedClosed : [])
      .map((attempt) => ({ attempt, state: '已关闭' })),
    ...scope.unsettled.map((attempt) => ({ attempt, state: '状态未明' }))
  ]
  for (const { attempt, state } of nonReceived) {
    const label = attemptLabelOf(attempt)
    const clear = stopClearOf(writerStop, attempt, slice?.id)
    if (clear === null) {
      problems.push(`同段轮尝试 ${label} 还没有收件，也没有本次可信的停写/未启动核对结论（${state}）；`
        + '不能把它当作没有支线')
      continue
    }
    if (clear.how === 'read-only') continue
    if (clear.how !== 'released') {
      problems.push(`同段轮尝试 ${label} 的清理方式「${textOf(clear.how) || '未写'}」不能证明它没有产物`)
      continue
    }
    const releaseState = textOf(clear.releaseState)
    const started = attemptStartedOf(attempt)
    if (releaseState === 'not-started' && !started) continue
    // The stop observation and its clear way have been accepted above; only then may a verified
    // same-task successor (or the original current-attempt replacement relation) release the product
    // question. A rejected or missing successor therefore still blocks the old closed attempt.
    if (verifiedReplacedClosed.has(textOf(attempt.attemptId))) continue
    if (supersededByCurrentOf(scope.current, attempt)
      && ['cancelled', 'replaced'].includes(textOf(attempt.status))) {
      continue
    }
    if (started) {
      problems.push(`同段轮尝试 ${label} 已经启动但还没有收件（${state}，释放观察 ${releaseState || '未写'}）：`
        + '已退出不等于没有产物，先收件后按支线整合，或由同一任务的新交付明确替代/关闭')
    } else {
      problems.push(`同段轮尝试 ${label} 尚未收件（${state}，释放观察 ${releaseState || '未写'}）：`
        + '退出观察不能当未启动证明，需要可信的未启动+不能再开、可核只读，或同一任务的新交付替代')
    }
  }
  for (const attempt of scope.unidentified) {
    problems.push(`同段轮有一条缺少尝试编号的记录（任务 ${textOf(attempt?.taskId) || '没写'}，`
      + `状态 ${textOf(attempt?.status) || '未写'}）：分不清它是否已收件或已启动，不能当没有支线；先核对记录`)
  }
  const declaredSet = new Set((Array.isArray(declaredFiles) ? declaredFiles : [])
    .map((path) => toSlash(String(path ?? '')).trim())
    .filter((path) => path !== ''))
  const currentVersion = inputVersionDigestOf(scope.current?.inputVersion)
  for (const branch of scope.branches) {
    const label = attemptLabelOf(branch)
    const fact = (Array.isArray(branchFacts) ? branchFacts : [])
      .find((item) => textOf(item?.attemptId) === textOf(branch?.attemptId)) ?? null
    if (fact === null) {
      problems.push(`没有读到支线 ${label} 的原件，不能确认它改了什么；保留现场和原件后再处理`)
    } else if (textOf(fact.problem) !== '') {
      problems.push(`支线 ${label} 的原件不能作为实证来源：${textOf(fact.problem)}；保留现场和原件，先核对这一支线`)
    } else {
      const files = (Array.isArray(fact.files) ? fact.files : [])
        .map((item) => toSlash(String(item ?? '')).trim())
        .filter((item) => item !== '')
      if (files.length === 0) {
        problems.push(`支线 ${label} 的原件没有写明改过哪些文件（filesTouched 为空），归属不清楚，`
          + '不能把它当成已经纳入的整包交付')
      } else {
        const missing = [...new Set(files.filter((path) => !declaredSet.has(path)))]
        if (missing.length > 0) {
          problems.push(`支线 ${label} 改的 ${missing.join('、')} 没进这次交付的 filesTouched：`
            + '集成后的整包交付要写明全部实际改动，遗漏或未解决的支线不能被冻结成候选')
        }
      }
    }
    const branchVersion = inputVersionDigestOf(branch?.inputVersion)
    if (currentVersion === '' || branchVersion === '') {
      problems.push(`支线 ${label} 和这次交付读不出登记的是哪一版可信基准（登记输入版本缺失），不能确认它们同基准`)
    } else if (currentVersion !== branchVersion) {
      problems.push(`支线 ${label} 和这次交付不是同一可信基准：支线登记的是「${inputVersionTextOf(branch?.inputVersion)}」，`
        + `这次交付是「${inputVersionTextOf(scope.current?.inputVersion)}」；不同基准的分支要按同一基准重新集成并重验，不能拼着放行`)
    }
  }
  // Covered history is not a branch, so it needs no coverage or snapshot proof, but a recorded original
  // whose bytes no longer match its receipt (or can no longer be read) is not history that may be
  // inherited. When the caller did not read that original, the pure layer leaves it to the caller rather
  // than inventing a second account; the real check entry always reads both branches and history.
  for (const attempt of scope.history) {
    const label = attemptLabelOf(attempt)
    const fact = (Array.isArray(branchFacts) ? branchFacts : [])
      .find((item) => textOf(item?.attemptId) === textOf(attempt?.attemptId)) ?? null
    if (fact === null || textOf(fact.problem) === '') continue
    problems.push(`已经由串行接续覆盖的历史尝试 ${label} 原件不能核对：${textOf(fact.problem)}；`
      + '不能用一份更换过的历史原件当已查历史放行')
  }
  return { problems, scope }
}

/** Whether one observed time value is a usable ISO timestamp. */
function isIsoTime(value) {
  const text = textOf(value)
  if (text === '') return false
  return Number.isFinite(Date.parse(text))
}

/** Whether a raw host record is present. */
function hasRaw(value) {
  if (isPlainObject(value)) return Object.keys(value).length > 0
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Why one trusted integration observation does not prove that the current delivery is the whole
 * integrated snapshot of its branches, or an empty list.
 *
 * The proof has to answer this very request: a fresh request id and time, the actual integrated snapshot
 * commit, the current attempt and original digest, and for every branch its attempt number and original
 * digest bound to that same snapshot. Missing, stale, partially matching or contradictory answers fail
 * closed. The caller validates against its own frozen copy of the request, not the object handed to the
 * host seam.
 * @param options - `{ request, observation }`; `request` is the frozen expectation built from live records
 * @returns `{ problems }` with Chinese sentences
 */
export function deliveryIntegrationProofProblemsOf({ request, observation } = {}) {
  const problems = []
  const req = isPlainObject(request) ? request : null
  if (req === null) return { problems: ['没有准备好这次的集成核对请求，不能确认支线的整合'] }
  if (!isPlainObject(observation)) return { problems: ['受信宿主没有返回这次集成的核对结果'] }
  if (textOf(observation.requestId) !== textOf(req.requestId)) {
    problems.push('集成核对结果的请求号对不上这次调用，不能当成这次的凭证')
  }
  const source = textOf(observation.source)
  if (source !== 'host' && source !== 'isolated-fixture') {
    problems.push('集成核对结果的来源不明（source 应为 host 或 isolated-fixture）')
  }
  if (source === 'isolated-fixture' && textOf(observation.fixtureId) === '') {
    problems.push('隔离夹具的集成核对缺少夹具标识（fixtureId）')
  }
  if (textOf(observation.hostId) === '') problems.push('集成核对没有给出实际执行主机（hostId）')
  if (!isIsoTime(observation.observedAt)) problems.push('集成核对没有给出有效的观测时间（observedAt）')
  if (!hasRaw(observation.raw)) problems.push('集成核对缺少原始记录（raw）')
  const requestedAt = textOf(req.requestedAt)
  if (requestedAt !== '') {
    if (!isIsoTime(requestedAt)) {
      problems.push('集成核对请求没有给出有效的时间（requestedAt）')
    } else if (isIsoTime(observation.observedAt)
      && Date.parse(observation.observedAt) < Date.parse(requestedAt)) {
      problems.push('集成核对的观测时间早于这次请求，不能当成本次凭证')
    }
  }
  const wantedSnapshot = textOf(req.snapshotId)
  if (wantedSnapshot === '') {
    problems.push('这次没有实际集成快照，不能把支线的整合证明绑定到当前交付')
  } else if (textOf(observation.snapshotId) !== wantedSnapshot) {
    problems.push('集成核对绑定的快照不是这次实际集成的那一份，不能证明当前候选已整合支线')
  }
  const wantedDelivery = isPlainObject(req.delivery) ? req.delivery : {}
  const observedDelivery = isPlainObject(observation.delivery) ? observation.delivery : null
  if (observedDelivery === null) {
    problems.push('集成核对没有给出当前交付的归属（delivery）')
  } else {
    if (textOf(observedDelivery.attemptId) !== textOf(wantedDelivery.attemptId)) {
      problems.push('集成核对的当前交付尝试编号和这次交付对不上')
    }
    if (textOf(observedDelivery.resultSha256).toLowerCase() !== textOf(wantedDelivery.resultSha256).toLowerCase()) {
      problems.push('集成核对的当前交付原件摘要和这次交付对不上')
    }
  }
  const wantedBranches = Array.isArray(req.branches) ? req.branches : []
  const observedBranches = Array.isArray(observation.branches) ? observation.branches : null
  if (observedBranches === null) {
    problems.push('集成核对没有给出各支线的核对列表（branches）')
  } else {
    for (const wanted of wantedBranches) {
      const id = textOf(wanted?.attemptId)
      const sha = textOf(wanted?.resultSha256).toLowerCase()
      const matches = observedBranches.filter((item) => textOf(item?.attemptId) === id)
      if (matches.length === 0) {
        problems.push(`集成核对没有涵盖支线 ${id || '（没写编号）'}，不能证明它已经被纳入当前交付`)
        continue
      }
      if (matches.length > 1) {
        problems.push(`集成核对给支线 ${id} 返回了多条记录，分不清哪一条算数`)
        continue
      }
      const match = matches[0]
      if (textOf(match?.resultSha256).toLowerCase() !== sha) {
        problems.push(`集成核对里支线 ${id} 的原件摘要和已收原件对不上，不能证明整合的是这一份支线`)
      }
      if (match?.integrated !== true) {
        problems.push(`集成核对没有证明支线 ${id} 已纳入当前交付`)
      }
      if (textOf(match?.snapshotId) !== wantedSnapshot || wantedSnapshot === '') {
        problems.push(`集成核对里支线 ${id} 没有绑定到当前实际集成快照，不能证明它属于这次候选`)
      }
    }
    const wantedIds = new Set(wantedBranches.map((item) => textOf(item?.attemptId)))
    for (const observed of observedBranches) {
      const id = textOf(observed?.attemptId)
      if (!wantedIds.has(id)) {
        problems.push(`集成核对里出现了不属于这次支线的记录 ${id || '（没写编号）'}，不能当成本次凭证`)
      }
    }
  }
  // Formal V2 adds: the proof has to name this very independent non-primary workspace, its common
  // baseline tree/input version, and an integrator that is an independent, separately authorized
  // executor. Old pilot requests carry no `formal` block and keep the checks above unchanged.
  if (req.formal !== undefined) {
    const formal = req.formal
    if (!isPlainObject(formal)) {
      problems.push('集成核对请求里的正式 V2 绑定读不出来，不能按受信整合放行')
    } else {
      const fWorkspace = isPlainObject(formal.workspace) ? formal.workspace : {}
      const fIntegrator = isPlainObject(formal.integrator) ? formal.integrator : {}
      const observedList = Array.isArray(observedBranches) ? observedBranches : []
      if (textOf(formal.baseCommit) === '') problems.push('正式 V2 的集成核对请求缺少共同基准提交（formal.baseCommit）')
      if (textOf(formal.baselineDigest) === '') problems.push('正式 V2 的集成核对请求缺少共同基准树摘要（formal.baselineDigest）')
      if (textOf(formal.inputVersionDigest) === '') problems.push('正式 V2 的集成核对请求缺少输入版本摘要（formal.inputVersionDigest）')
      if (textOf(fWorkspace.name) === '' || textOf(fWorkspace.root) === '') {
        problems.push('正式 V2 的集成核对请求缺少登记的整合工作区（formal.workspace）')
      }
      if (fWorkspace.primary === true
        || (textOf(fWorkspace.name) !== '' && textOf(fWorkspace.name) === textOf(formal.primaryWorkspace))) {
        problems.push('正式 V2 的分路整合不能在用户主工作区上做：这次检查指向的是模块主工作区，不是独立整合区')
      }
      if (textOf(fIntegrator.attemptId) === '' || textOf(fIntegrator.taskId) === '' || textOf(fIntegrator.executorRef) === '') {
        problems.push('正式 V2 的集成核对请求缺少整合尝试/任务/执行者绑定（formal.integrator）')
      }
      for (const wanted of wantedBranches) {
        const id = textOf(wanted?.attemptId)
        if (textOf(wanted?.executorRef) === '') {
          problems.push(`正式 V2 的分路 ${id || '（没写编号）'} 没有登记执行者，不能证明整合者未参与分路写入`)
        } else if (textOf(wanted.executorRef) === textOf(fIntegrator.executorRef)) {
          problems.push(`换人：当前整合尝试和分路 ${id} 登记的是同一个执行者（${textOf(wanted.executorRef)}）；不能当独立整合者`)
        }
        if (textOf(wanted?.taskId) === '' || textOf(wanted?.taskId) === textOf(fIntegrator.taskId)) {
          problems.push(`当前整合任务和分路 ${id} 不是分开的任务；整合者必须是未参与分路写入的独立执行者`)
        }
      }
      if (isPlainObject(observation.integrator)) {
        const oi = observation.integrator
        if (textOf(oi.attemptId) !== textOf(fIntegrator.attemptId) || textOf(oi.taskId) !== textOf(fIntegrator.taskId)
          || textOf(oi.executorRef) !== textOf(fIntegrator.executorRef)) {
          problems.push('集成核对里的整合者身份和这次检查的整合尝试对不上（换人/换名）')
        }
        if (oi.independent !== true) problems.push('集成核对没有证明整合者是未参与分路写入的独立执行者（integrator.independent 不为 true）')
        if (oi.authorized !== true) problems.push('集成核对没有证明整合者另获了整合授权（integrator.authorized 不为 true）')
      } else {
        problems.push('集成核对没有给出整合者身份（integrator）')
      }
      if (isPlainObject(observation.workspace)) {
        const ow = observation.workspace
        if (textOf(ow.name) === '' || textOf(ow.name) !== textOf(fWorkspace.name)) {
          problems.push('集成核对的整合工作区和这次检查请求对不上')
        }
        if (textOf(ow.root) === '' || pathKey(ow.root) !== pathKey(textOf(fWorkspace.root))) {
          problems.push('集成核对的整合工作区根目录和这次检查请求对不上')
        }
        if (ow.isolatedFromPrimary !== true) {
          problems.push('集成核对没有证明整合工作区和用户主区分开（workspace.isolatedFromPrimary 不为 true）')
        }
      } else {
        problems.push('集成核对没有给出整合工作区归属（workspace）')
      }
      if (isPlainObject(observation.baseline)) {
        const ob = observation.baseline
        if (textOf(ob.commit) !== textOf(formal.baseCommit)) problems.push('集成核对的共同基准提交和这次检查对不上')
        if (textOf(ob.sha256) === '' || textOf(ob.sha256) !== textOf(formal.baselineDigest)) {
          problems.push('集成核对的共同基准树摘要和这次检查对不上')
        }
        if (textOf(ob.inputDigest) === '' || textOf(ob.inputDigest) !== textOf(formal.inputVersionDigest)) {
          problems.push('集成核对的输入版本摘要和这次检查对不上')
        }
      } else {
        problems.push('集成核对没有给出共同基准绑定（baseline）')
      }
      for (const wanted of wantedBranches) {
        const id = textOf(wanted?.attemptId)
        const match = observedList.find((item) => textOf(item?.attemptId) === id)
        if (match === undefined) continue
        if (textOf(match.taskId) !== textOf(wanted.taskId) || textOf(match.executorRef) !== textOf(wanted.executorRef)) {
          problems.push(`集成核对里分路 ${id} 的任务/执行者和这次检查对不上（换人/换名）`)
        }
      }
    }
  }
  return { problems: [...new Set(problems)] }
}

/** Chinese labels of the delivery-state fields one check compares before and after its slow work. */
const STATE_FIELD_TEXT = Object.freeze({
  planGeneration: '计划代次',
  currentPart: '当前段',
  recovery: '恢复段',
  base: '改前基准',
  scope: '范围',
  design: '设计稿',
  policy: '交付政策',
  candidate: '冻结候选',
  baseline: '开工基准记录',
  formalBuiltin: '内置通道选择',
  workspace: '整合工作区',
  attempts: '交付尝试',
  tasks: '交付任务'
})

/**
 * The delivery state one check must keep between its entry, preparation and publication.
 *
 * Status and pendingCheck are excluded: the check itself changes them while it runs. Everything that
 * defines the input, policy, candidate, attempt and task records is compared as one value.
 * @param module - the module document
 * @param slice - one Slice record
 * @returns the comparable state object
 */
export function deliveryCheckStateOf(module, slice) {
  const delivery = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2 : null
  return {
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    currentPart: slice?.currentPart ?? null,
    recovery: slice?.reviewRecovery ?? null,
    base: textOf(slice?.snapshots?.base),
    scope: Array.isArray(slice?.scope) ? slice.scope : [],
    design: slice?.design ?? null,
    policy: delivery?.policy ?? null,
    candidate: delivery?.candidate ?? null,
    baseline: delivery?.baseline ?? null,
    formalBuiltin: delivery?.formalBuiltin ?? null,
    workspace: textOf(slice?.workspace),
    attempts: Array.isArray(delivery?.attempts) ? delivery.attempts : [],
    tasks: Array.isArray(delivery?.tasks) ? delivery.tasks : []
  }
}

/**
 * The Chinese labels of the fields that changed between two delivery states.
 * @param before - `deliveryCheckStateOf` at entry
 * @param after - `deliveryCheckStateOf` at a later checkpoint
 * @returns field labels in a stable order, empty when nothing changed
 */
export function deliveryCheckStateChangesOf(before, after) {
  const left = isPlainObject(before) ? before : {}
  const right = isPlainObject(after) ? after : {}
  const names = [...new Set([...Object.keys(left), ...Object.keys(right)])]
  return names
    .filter((name) => JSON.stringify(left[name]) !== JSON.stringify(right[name]))
    .map((name) => STATE_FIELD_TEXT[name] ?? name)
}
