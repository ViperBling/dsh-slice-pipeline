/**
 * Team task board glue for one Slice. The module document stays the source of state: every board
 * operation is best effort, and a board failure becomes a warning sentence instead of an action
 * failure. The only hard requirement is the team-mode check the dispatch does first.
 */

import { legacyBoardAllowedOf } from './delivery-collaboration.js'

const MISSING_TEAMS = '拿不到团队任务板服务（agentTeams）'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read the fields this module needs from a task board return value. The service returns a task
 * view directly, but older or wrapped shapes may nest it under `task`, so both are accepted.
 * @param value - return value of `createTask` / `getTask` / `updateTask`
 * @returns `{ id, revision, status, ready, ownerId, subject, description }`, with undefined fields
 *   when unreadable
 */
function taskFields(value) {
  const source = isPlainObject(value) ? value : {}
  const nested = isPlainObject(source.task) ? source.task : {}
  return {
    id: source.id ?? nested.id,
    revision: source.revision ?? nested.revision,
    status: source.status ?? nested.status,
    ready: source.ready ?? nested.ready,
    ownerId: source.ownerId ?? nested.ownerId,
    subject: source.subject ?? nested.subject,
    description: source.description ?? nested.description
  }
}

/** A task id usable in stored JSON, or a throw when the board returned none. */
function requireTaskId(fields, what) {
  if (fields.id === undefined || fields.id === null || String(fields.id) === '') {
    throw new Error(`${what}，任务板没有返回任务编号`)
  }
  return String(fields.id)
}

/** Throw unless the value can create tasks. */
function requireTeams(teams) {
  if (!isPlainObject(teams) || typeof teams.createTask !== 'function') {
    throw new Error(MISSING_TEAMS)
  }
}

/** A short message for a caught board error. */
function reasonOf(error) {
  return String(error && error.message || error)
}

/** What a child agent has to do differently when its step runs on an external CLI. */
const EXTERNAL_NOTE = '这一步走外部 CLI：用这次动作返回的参数调用 external_agent_run，不要写文件、不要认领任务；'
  + '结果由插件收件，按本次返回的任务书和指纹执行，不要复用上一回的路径。'

/** Task text for the design step. */
function designTaskText(slice, taskBookPaths, external) {
  const path = taskBookPaths?.design
  const where = typeof path === 'string' && path !== '' ? `任务书：${path}。` : '任务书由插件生成。'
  return {
    subject: `${slice.id} 设计稿：${slice.title}`,
    description: external === true
      ? `Designer 的任务。${where}${EXTERNAL_NOTE}`
      : `Designer 的任务。${where}开工时认领，交付后标记完成。`
  }
}

/** The shared note of an implementation or fix task: the board is a hint, not a lock. */
const PARALLEL_DELIVERY_NOTE = '任务板只是分工提示、不是硬锁：同一片可按文件写范围并行派发，'
  + '重叠文件串行、有依赖的等前置完成、写范围变化时重新核对；'
  + '整片最终由一名汇总 Tasker 交回一份 resultPath + receipt，单个 Task 完成不等于整片验收。'

/** Task text for the implementation step. */
function implTaskText(slice, taskBookPaths) {
  const path = taskBookPaths?.impl
  const where = typeof path === 'string' && path !== '' ? `任务书：${path}。` : '等设计稿确认后由插件生成任务书。'
  return {
    subject: `${slice.id} 实现：${slice.title}`,
    description: `Tasker 的任务。${where}${PARALLEL_DELIVERY_NOTE}`
  }
}

/** Task text for one review round. */
function reviewTaskText(slice, taskBookPaths, external) {
  const path = taskBookPaths?.review
  const where = typeof path === 'string' && path !== '' ? `任务书：${path}。` : '任务书由插件生成。'
  return {
    subject: `${slice.id} 审查：${slice.title}`,
    description: external === true
      ? `Reviewer 的任务。${where}${EXTERNAL_NOTE}整片统一检查并集中独立审查；单个 Task 完成不等于整片验收。`
      : `Reviewer 的任务。${where}开工时认领，交付后标记完成。整片统一检查并集中独立审查；单个 Task 完成不等于整片验收。`
  }
}

/** Task text for one fix round; it waits for the review task of the same round. */
function fixTaskText(slice, taskBookPaths) {
  const path = taskBookPaths?.fix
  const where = typeof path === 'string' && path !== '' ? `任务书：${path}。` : '任务书由插件生成。'
  return {
    subject: `${slice.id} 修复：${slice.title}`,
    description: `Tasker 的修复任务。${where}开工时认领，交付后标记完成。${PARALLEL_DELIVERY_NOTE}`
  }
}

/**
 * Which task slots a slice needs when the board is rebuilt from its status. A Slice whose check is
 * running is handled as if it still were where that check started, so an unfinished check never
 * creates a task for a step that is already done.
 */
export function neededSlots(slice) {
  if (slice?.status === 'checking') {
    const remembered = isPlainObject(slice?.pendingCheck) ? slice.pendingCheck.fromStatus : null
    const fromStatus = typeof remembered === 'string' && remembered !== '' && remembered !== 'checking'
      ? remembered
      : 'implementing'
    return neededSlots({ ...slice, status: fromStatus })
  }
  const status = slice?.status
  if (status === 'planned' || status === 'designing') return ['design', 'impl']
  if (status === 'blocked' && slice?.blockedReason?.kind === 'split') return ['design', 'impl']
  if (status === 'reviewing') return ['review']
  if (status === 'fixing') return ['fix']
  if (status === 'checked' || status === 'reviewed' || status === 'verifying') return []
  return ['impl']
}

/** Accumulate a warning line; null when nothing went wrong. */
function joinWarnings(warnings) {
  return warnings.length === 0 ? null : warnings.join('；')
}

/** Create the design task and the implementation task that depends on it. */
async function createDesignTask({ teams, agent, slice, taskBookPaths, externalSlots, board, warnings }) {
  try {
    const design = taskFields(await teams.createTask(agent,
      designTaskText(slice, taskBookPaths, externalSlots.includes('design'))))
    board.tasks.design = { id: requireTaskId(design, '创建设计稿任务时') }
  } catch (error) {
    warnings.push(`设计稿任务没建起来（${reasonOf(error)}）`)
  }
}

/** Create the implementation task, blocked by the design task when that one exists. */
async function createImplTask({ teams, agent, slice, taskBookPaths, board, warnings }) {
  try {
    const request = implTaskText(slice, taskBookPaths)
    if (isPlainObject(board.tasks.design)) request.blockedBy = [board.tasks.design.id]
    const impl = taskFields(await teams.createTask(agent, request))
    board.tasks.impl = { id: requireTaskId(impl, '创建实现任务时') }
  } catch (error) {
    warnings.push(`实现任务没建起来（${reasonOf(error)}）`)
  }
}

/** Create the review task of one round. */
async function createReviewTask({ teams, agent, slice, taskBookPaths, externalSlots, board, warnings }) {
  try {
    const review = taskFields(await teams.createTask(agent,
      reviewTaskText(slice, taskBookPaths, externalSlots.includes('review'))))
    board.tasks.review = { id: requireTaskId(review, '创建审查任务时') }
  } catch (error) {
    warnings.push(`审查任务没建起来（${reasonOf(error)}）`)
  }
}

/** Create the fix task, blocked by the review task when that one exists. */
async function createFixTask({ teams, agent, slice, taskBookPaths, board, warnings }) {
  try {
    const request = fixTaskText(slice, taskBookPaths)
    if (isPlainObject(board.tasks.review)) request.blockedBy = [board.tasks.review.id]
    const fix = taskFields(await teams.createTask(agent, request))
    board.tasks.fix = { id: requireTaskId(fix, '创建修复任务时') }
  } catch (error) {
    warnings.push(`修复任务没建起来（${reasonOf(error)}）`)
  }
}

/** Create the listed slots that are still missing, keeping whatever was created before a failure. */
async function buildSlots({ teams, agent, slice, taskBookPaths, slots, externalSlots, board, warnings }) {
  const wanted = Array.isArray(slots) ? slots : []
  const onExternal = Array.isArray(externalSlots) ? externalSlots : []
  if (wanted.includes('design') && !isPlainObject(board.tasks.design)) {
    await createDesignTask({ teams, agent, slice, taskBookPaths, externalSlots: onExternal, board, warnings })
  }
  if (wanted.includes('impl') && !isPlainObject(board.tasks.impl)) {
    if (wanted.includes('design') && !isPlainObject(board.tasks.design)) {
      warnings.push('设计稿任务还没建起来，实现任务先不建')
    } else {
      await createImplTask({ teams, agent, slice, taskBookPaths, board, warnings })
    }
  }
  if (wanted.includes('review') && !isPlainObject(board.tasks.review)) {
    await createReviewTask({ teams, agent, slice, taskBookPaths, externalSlots: onExternal, board, warnings })
  }
  if (wanted.includes('fix') && !isPlainObject(board.tasks.fix)) {
    // The review task of the round is the natural blocker; when it is not in this board (another
    // session built it) the fix task is still created so the Tasker is not left without a task.
    await createFixTask({ teams, agent, slice, taskBookPaths, board, warnings })
  }
}

/**
 * Bring one existing task's text in line with the task book this call just rendered. A step that is
 * rendered again can point at a new task book path or switch between the external CLI and the
 * built-in child, and a task that still names the old one sends its assignee to the wrong book.
 * @param options - `{ teams, agent, slot, text, board, warnings }`
 * @returns nothing; a board problem becomes a warning, never a thrown error
 */
async function refreshTaskText({ teams, agent, slot, text, board, warnings }) {
  const id = String(board?.tasks?.[slot]?.id ?? '')
  if (id === '') return
  try {
    if (!isPlainObject(teams) || typeof teams.getTask !== 'function' || typeof teams.updateTask !== 'function') {
      throw new Error(MISSING_TEAMS)
    }
    const current = taskFields(await teams.getTask(agent, id))
    // A finished task no longer sends anyone to a task book, so its text is left alone.
    if (current.status === 'completed') return
    if (current.subject === text.subject && current.description === text.description) return
    if (current.revision === undefined || current.revision === null) throw new Error('任务板没有返回任务版本号')
    await teams.updateTask(agent, {
      taskId: id, expectedRevision: current.revision, action: 'edit',
      subject: text.subject, description: text.description
    })
  } catch (error) {
    warnings.push(`任务 ${id} 的描述没刷新（${reasonOf(error)}）`)
  }
}

/**
 * Refresh the text of the slots this board already had, so a second render of the same step does not
 * leave its task describing the previous task book.
 * @param options - `{ teams, agent, slice, taskBookPaths, slots, externalSlots, board, warnings }`
 */
async function refreshSlotTexts({ teams, agent, slice, taskBookPaths, slots, externalSlots, board, warnings }) {
  const wanted = Array.isArray(slots) ? slots : []
  const onExternal = Array.isArray(externalSlots) ? externalSlots : []
  if (wanted.includes('design')) {
    await refreshTaskText({
      teams, agent, slot: 'design', board, warnings,
      text: designTaskText(slice, taskBookPaths, onExternal.includes('design'))
    })
  }
  if (wanted.includes('review')) {
    await refreshTaskText({
      teams, agent, slot: 'review', board, warnings,
      text: reviewTaskText(slice, taskBookPaths, onExternal.includes('review'))
    })
  }
}

/**
 * Create the design task and the implementation task that depends on it. A failure halfway keeps
 * the tasks that were already created and reports a warning instead of throwing, so the same board
 * is never rebuilt from scratch on the next step.
 * @param options - `{ teams, agent, slice, taskBookPaths, externalSlots }`; `externalSlots` names the
 *   slots whose child runs on an external CLI, so their task text says the plugin takes the result
 * @returns `{ board, warning }`; the board may hold only some of the slots
 * @throws when the board service is missing
 */
export async function createChain({ teams, agent, slice, taskBookPaths, externalSlots } = {}) {
  // A Slice on the delivery protocol is coordinated by the Lead on the native team board: the old fixed
  // chain is not built for it, not even for a first start whose record is written in the same call.
  if (!legacyBoardAllowedOf(slice)) return { board: null, warning: null }
  requireTeams(teams)
  const board = { callerId: String(agent?.id ?? ''), tasks: {} }
  const warnings = []
  await buildSlots({ teams, agent, slice, taskBookPaths, slots: ['design', 'impl'], externalSlots, board, warnings })
  return { board, warning: joinWarnings(warnings) }
}

/**
 * Return a usable board for this caller, rebuilding the tasks that are still needed after a
 * session change. A board created by the current caller is reused; missing slots are filled in and
 * the text of the slots it already had is brought in line with the task book of this call.
 * @param options - `{ teams, agent, slice, taskBookPaths }`, plus optional `slots` and
 *   `externalSlots` overrides
 * @returns `{ board, warning }`; the board may hold only some of the slots
 * @throws when the board service is missing
 */
export async function ensureBoard({ teams, agent, slice, taskBookPaths, slots, externalSlots } = {}) {
  // Never look up, rebuild or hand over the old fixed slots of a Slice on the delivery protocol. A
  // recorded board or pending task stays as history: it is neither read as delivery state nor changed.
  if (!legacyBoardAllowedOf(slice)) return { board: null, warning: null }
  const callerId = String(agent?.id ?? '')
  const existing = isPlainObject(slice?.board) ? slice.board : null
  if (existing !== null && existing.callerId === callerId) {
    const board = {
      callerId,
      tasks: isPlainObject(existing.tasks) ? { ...existing.tasks } : {}
    }
    const warnings = []
    const wanted = Array.isArray(slots) ? slots : neededSlots(slice)
    const missing = wanted.filter((slot) => !isPlainObject(board.tasks[slot]))
    // The slots this board already had keep their id but may name another task book now.
    const reused = wanted.filter((slot) => isPlainObject(board.tasks[slot]))
    await buildSlots({ teams, agent, slice, taskBookPaths, slots: missing, externalSlots, board, warnings })
    await refreshSlotTexts({
      teams, agent, slice, taskBookPaths, slots: reused, externalSlots, board, warnings
    })
    return { board, warning: joinWarnings(warnings) }
  }
  // A board built by another session is not reused; only the slots this slice still needs are
  // created, so an already confirmed design does not come back as a second design task.
  requireTeams(teams)
  const board = { callerId, tasks: {} }
  const warnings = []
  const wanted = Array.isArray(slots) ? slots : neededSlots(slice)
  await buildSlots({ teams, agent, slice, taskBookPaths, slots: wanted, externalSlots, board, warnings })
  return { board, warning: joinWarnings(warnings) }
}

/**
 * Mark a task completed. A task nobody claimed yet is claimed first, because the real board only
 * completes an in-progress task.
 * @param options - `{ teams, agent, taskId }`
 * @returns `{ ok, warning }`; a board problem is a warning, never a thrown error
 */
export async function markCompleted({ teams, agent, taskId } = {}) {
  const id = taskId === undefined || taskId === null ? '' : String(taskId)
  if (id === '') return { ok: false, warning: '这个步骤没有任务编号，没法在任务板上标记完成' }
  try {
    if (!isPlainObject(teams) || typeof teams.getTask !== 'function' || typeof teams.updateTask !== 'function') {
      throw new Error(MISSING_TEAMS)
    }
    const current = taskFields(await teams.getTask(agent, id))
    if (current.status === 'completed') return { ok: true, warning: null }
    let revision = current.revision
    const unowned = current.ownerId === undefined || current.ownerId === null
    if (current.status === 'pending' && current.ready !== false && unowned) {
      const claimed = taskFields(await teams.updateTask(agent, {
        taskId: id, expectedRevision: revision, action: 'claim'
      }))
      revision = claimed.revision
    }
    if (revision === undefined || revision === null) {
      throw new Error('任务板没有返回任务版本号')
    }
    await teams.updateTask(agent, { taskId: id, expectedRevision: revision, action: 'complete' })
    return { ok: true, warning: null }
  } catch (error) {
    return { ok: false, warning: `任务 ${id} 没能标记完成（${reasonOf(error)}）` }
  }
}

/**
 * Mark a task completed and, when the board refuses, keep the task id so the same session can finish
 * only that task later. A failed completion never undoes the step the task belongs to.
 * @param options - `{ teams, agent, taskId, slot, at }`
 * @returns `{ ok, warning, pending }`; `pending` is the state marker to store, null when done
 */
export async function completeOrKeepPending({ teams, agent, taskId, slot, at } = {}) {
  const done = await markCompleted({ teams, agent, taskId })
  if (done.ok) return { ok: true, warning: null, pending: null }
  const id = taskId === undefined || taskId === null ? '' : String(taskId)
  return {
    ok: false,
    warning: done.warning,
    pending: {
      slot: String(slot ?? ''),
      taskId: id === '' ? null : id,
      sessionId: String(agent?.id ?? ''),
      warning: done.warning,
      at: typeof at === 'string' ? at : new Date().toISOString()
    }
  }
}

/**
 * Finish the board task a previous ingest could not complete. Only the session that took the result
 * back may retry it, and only the completion is retried: the result is never taken back again.
 * @param options - `{ teams, agent, pending }`
 * @returns `{ handled, ok, warning }`; `handled` is false when this session may not retry it
 */
export async function retryPendingBoardTask({ teams, agent, pending } = {}) {
  if (!isPlainObject(pending)) return { handled: false, ok: false, warning: null }
  if (String(pending.sessionId ?? '') !== String(agent?.id ?? '')) return { handled: false, ok: false, warning: null }
  const done = await markCompleted({ teams, agent, taskId: pending.taskId })
  return { handled: true, ok: done.ok, warning: done.warning }
}

/**
 * Reopen a completed task so the assignee sees it again. An unfinished task is left alone.
 * @param options - `{ teams, agent, taskId }`
 * @returns `{ ok, reopened, warning }`; `reopened` is true only when the task really moved back
 *   to unowned, so callers can tell the assignee to claim it again. A board problem is a warning,
 *   never a thrown error
 */
export async function reopenTask({ teams, agent, taskId } = {}) {
  const id = taskId === undefined || taskId === null ? '' : String(taskId)
  if (id === '') return { ok: false, reopened: false, warning: '这个步骤没有任务编号，没法在任务板上重新打开' }
  try {
    if (!isPlainObject(teams) || typeof teams.getTask !== 'function' || typeof teams.updateTask !== 'function') {
      throw new Error(MISSING_TEAMS)
    }
    const current = taskFields(await teams.getTask(agent, id))
    if (current.status === undefined || current.status === null || current.status === '') {
      return { ok: false, reopened: false, warning: `任务 ${id} 的状态读不出来，没有重新打开` }
    }
    if (current.status !== 'completed') return { ok: true, reopened: false, warning: null }
    if (current.revision === undefined || current.revision === null) {
      throw new Error('任务板没有返回任务版本号')
    }
    await teams.updateTask(agent, { taskId: id, expectedRevision: current.revision, action: 'reopen' })
    return { ok: true, reopened: true, warning: null }
  } catch (error) {
    return { ok: false, reopened: false, warning: `任务 ${id} 没能重新打开（${reasonOf(error)}）` }
  }
}

/**
 * Give the assignee of one step its task back: rebuild the slot when a later render took it off the
 * board, then reopen it when it was already completed. `review-render` forgets the `fix` slot of the
 * round it renders, so a Slice sent back into the fix step cannot assume that slot is still there.
 * @param options - `{ teams, agent, slice, status, taskBookPaths }`; `status` is the status the Slice
 *   is restored to, which decides the slot
 * @returns `{ board, slot, taskId, reopened, warning }`; a board problem is a warning, never a
 *   thrown error, so the module document stays the state source
 */
export async function restoreStepTask({ teams, agent, slice, status, taskBookPaths } = {}) {
  // Restoring a step is a fixed-chain operation: a Slice on the delivery protocol gets none of it.
  if (!legacyBoardAllowedOf(slice)) {
    return { board: null, slot: null, taskId: null, reopened: false, warning: null }
  }
  const wanted = neededSlots({ ...slice, status })
  const slot = wanted[0] ?? null
  if (slot === null) return { board: null, slot: null, taskId: null, reopened: false, warning: null }
  let ensured
  try {
    ensured = await ensureBoard({ teams, agent, slice: { ...slice, status }, taskBookPaths, slots: [slot] })
  } catch (error) {
    return { board: null, slot, taskId: null, reopened: false, warning: `任务板这次没接上（${reasonOf(error)}）` }
  }
  const taskId = isPlainObject(ensured.board?.tasks?.[slot]) ? ensured.board.tasks[slot].id : null
  const warnings = ensured.warning === null || ensured.warning === undefined ? [] : [ensured.warning]
  let reopened = false
  if (taskId !== null) {
    const done = await reopenTask({ teams, agent, taskId })
    reopened = done.reopened === true
    if (done.warning !== null) warnings.push(done.warning)
  }
  return { board: ensured.board, slot, taskId, reopened, warning: joinWarnings(warnings) }
}
