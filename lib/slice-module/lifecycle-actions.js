/**
 * Lifecycle actions: `abandon` stops one Slice and `replan` restarts the whole module in place.
 *
 * Both exist because the user decides when a plan is over. Neither may touch the user's work tree,
 * delete evidence, or first demand that the plugin's own flow be finished: the user's decision lands
 * as a terminal state in the same call, and every machine-driven follow-up (the at-a-time reminder,
 * the task-board step, the in-flight check record) is cleared so nothing keeps asking after it.
 *
 * `abandon` keeps the patches and the snapshots of the Slice, so `revert` still works later and the
 * user can still look at what was done. `replan` moves the whole old module — document, generated page,
 * snapshot store, Slice directories and every artifact under them — into `<moduleDir>/.archive/<time>/`
 * and creates a fresh module document in the same directory. The same `.git/info/exclude` rule keeps
 * covering both the archive and the new module, and the user's files are never written.
 */

import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { isRunning, runKey } from './background.js'
import { markCompleted } from './board.js'
import { resolveStop, stopSlice } from './budget.js'
import { isTeamDelivery } from './delivery-contract.js'
import { revertJournalGateProblemOf } from './delivery-attempt.js'
import { cancelClearedReminder } from './dispatch-reminder.js'
import { toSlash } from './fs-utils.js'
import { applyModuleStageSkip, directStartStateOf, withDocWarning } from './module-actions.js'
import { SLICE_STATUS_TEXT, outlineReadyForSlices } from './module-doc.js'
import { downstreamOf } from './revert-actions.js'
import { notifyMetrics } from './run-command.js'
import { publishNewModuleLocked, readModule, updateModule, withDirectoryLock } from './store.js'
import { TERMINAL_STATUSES, normalizeMode } from './workflow.js'
import { dispatchWatchScheduleIdOf } from './taskbook.js'

const PREFIX = 'slice_module：'

/** What a downstream Slice is told when the Slice it depends on was abandoned. */
const DOWNSTREAM_ABANDONED = 'dependency-abandoned'

/** Directory the old module is moved into; it lives inside the module directory on purpose. */
const ARCHIVE_DIR = '.archive'
/** Marker inside an archive directory that says its move has not been finished yet. */
const REPLAN_MARKER = '.replan-in-progress'

/**
 * The review tier a restarted module keeps, when the old plan named one the tiers still know.
 * @param value - stored `reviewTier`
 * @returns the tier, or null
 */
function normalizeReviewTier(value) {
  return ['high', 'standard', 'light'].includes(value) ? value : null
}

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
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
  return String((error && error.message) || error)
}

function statusText(status) {
  return SLICE_STATUS_TEXT[status] ?? String(status ?? '未知状态')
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
  return resolve(moduleDir)
}

/** One slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : []).find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`大纲里没有 ${sliceId}`)
  return slice
}

/** Whether two absolute paths name the same directory, judging the spelling that is used. */
function isInside(child, parent) {
  const a = resolve(child)
  const b = resolve(parent)
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)
}

/** Every task id the board kept for this Slice, without inventing any. */
function boardTaskIdsOf(slice) {
  const tasks = isPlainObject(slice?.board) && isPlainObject(slice.board.tasks) ? slice.board.tasks : {}
  return Object.values(tasks)
    .map((task) => (isPlainObject(task) && typeof task.id === 'string' ? task.id.trim() : ''))
    .filter((id) => id !== '')
}

/** Mark the board tasks of one Slice completed, but only on the board that created them. */
async function completeBoardTasks({ context, slice, warnings }) {
  const agent = context?.exec?.agent
  const teams = context?.teams
  if (agent === undefined || agent === null || teams === null || typeof teams !== 'object') return
  // A Slice on the delivery protocol has no fixed task of ours to close, and a recorded old board stays
  // as history instead of being completed by this session.
  if (isTeamDelivery(slice)) return
  const taskIds = boardTaskIdsOf(slice)
  if (taskIds.length === 0) return
  const board = isPlainObject(slice?.board) ? slice.board : null
  // Task numbers mean something only on the board that issued them; the same number on another session's
  // board is an unrelated task, so a task from another caller is left to that caller.
  if (String(board?.callerId ?? '') !== String(agent.id ?? '')) {
    warnings.push('这一片的任务是别的会话建的，这个会话没有动它们；那些任务如果还在，请回到原会话收尾或手工标记完成')
    return
  }
  for (const taskId of taskIds) {
    const done = await markCompleted({ teams, agent, taskId })
    if (done.ok !== true && done.warning !== null && done.warning !== undefined) warnings.push(done.warning)
  }
}

/** Cancel the at-a-time reminder of one dispatch watch; a failed cancel is a warning. */
async function cancelReminder({ context, previousScheduleId, warnings }) {
  if (previousScheduleId === null) return
  const agent = context?.exec?.agent
  const outcome = await cancelClearedReminder({ context, agent, previousScheduleId, sliceAfter: null })
  if (outcome?.state === 'cancel-failed') {
    warnings.push(`到点提醒 ${previousScheduleId} 没取消掉（${reasonOf(outcome?.result?.reason ?? outcome?.result ?? '未知错误')}）；`
      + '它到点还会叫你一次，可以在 schedule 里手动删掉')
  }
}

/**
 * Action `abandon`: the user says this Slice stops here. The Slice becomes `abandoned`, its reminder
 * and board step are cleared and its running check record is dropped, but its patches, snapshots and
 * report stay on disk and the work tree is not touched.
 * @param params - `{ moduleDir, sliceId, userQuote, reason }`
 * @param context - action context
 * @returns the action result with a Chinese summary
 */
export async function abandon(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote', 'userQuote（放弃必须带上用户的原话）')
  const reason = typeof params.reason === 'string' && params.reason.trim() !== '' ? params.reason.trim() : null
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  if (TERMINAL_STATUSES.includes(slice.status)) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，已经是终态，不能再放弃`)
  }
  const at = currentTime(context)
  const previousScheduleId = dispatchWatchScheduleIdOf(slice)
  const warnings = []
  if (slice.status === 'checking') {
    // The commands of a background check cannot be killed from here; what can be said is that its result no
    // longer writes back, and that replan will keep refusing while it runs.
    warnings.push('这一片的检查还在后台跑：它结束时不会再写回状态（这一片已经放弃），但它退出前不能 replan；'
      + '需要立刻停就去宿主的任务里结束那个后台检查（job_kill）')
  }
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const target = findSlice(draft, sliceId)
    const fromStatus = target.status
    if (fromStatus === 'blocked') {
      // The stop this Slice was waiting on is answered by the decision to abandon it, so the stop record
      // is closed here instead of staying open forever.
      resolveStop(draft, sliceId, `用户放弃：${userQuote}`, at)
    }
    target.status = 'abandoned'
    target.abandonedAt = at
    target.abandonQuote = userQuote
    target.abandonReason = reason
    target.abandonFromStatus = fromStatus
    target.blockedReason = null
    target.pendingCheck = null
    delete target.dispatchWatch
    const stopped = []
    const kept = []
    for (const item of downstreamOf(draft, sliceId)) {
      if (item.status === 'planned') continue
      if (TERMINAL_STATUSES.includes(item.status)) {
        kept.push({ id: String(item.id), status: String(item.status ?? ''), why: null })
        continue
      }
      if (item.status === 'blocked') {
        kept.push({ id: String(item.id), status: 'blocked', why: String(item.blockedReason?.kind ?? '') })
        continue
      }
      if (item.status === 'checking') {
        // The check belongs to another write and cannot be killed from here. Record what changed so the
        // check's own write-back hands the decision back to the user instead of letting the Slice walk on.
        item.dependencyChange = { kind: DOWNSTREAM_ABANDONED, by: sliceId, at }
        kept.push({ id: String(item.id), status: 'checking', why: 'checking' })
        continue
      }
      const stop = stopSlice(draft, item.id, DOWNSTREAM_ABANDONED, `${sliceId} 已放弃`, at)
      const stoppedTarget = findSlice(draft, item.id)
      if (isPlainObject(stoppedTarget.blockedReason)) {
        stoppedTarget.blockedReason.previousStatus = stop.fromStatus
        stoppedTarget.blockedReason.by = sliceId
      }
      stopped.push({ id: String(item.id), fromStatus: String(stop.fromStatus ?? '') })
    }
    return { fromStatus, stopped, kept }
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: current, postModule: updated.module, at })
  })
  await cancelReminder({ context, previousScheduleId, warnings })
  await completeBoardTasks({ context, slice, warnings })
  const result = isPlainObject(updated.result) ? updated.result : {}
  const lines = [
    `${sliceId} 已经记为放弃（原来是${statusText(result.fromStatus ?? slice.status)}，用户原话已记下）。`,
    '插件没有动你的工作区：改动还在原处，不提交也不撤销；这一片的 patch、快照和报告都保留着，'
      + '以后要退回可以单独调 revert。'
  ]
  if (Array.isArray(result.stopped) && result.stopped.length > 0) {
    lines.push(`依赖它的 ${result.stopped.map((item) => `${item.id}（原来是${statusText(item.fromStatus)}）`).join('、')} `
      + '改成等你决定：要么一起放弃，要么用 resolve 解除停下让它们继续。')
  }
  if (Array.isArray(result.kept) && result.kept.length > 0) {
    const described = result.kept.map((item) => {
      if (item.why === 'checking') return `${item.id}（正在检查，等它跑完再和用户商量）`
      if (typeof item.why === 'string' && item.why !== '') return `${item.id}（本来就停着：${item.why}）`
      return `${item.id}（${statusText(item.status)}）`
    })
    lines.push(`下游这些没有动，只提醒一下：${described.join('、')}。`)
  }
  const left = (Array.isArray(updated.module?.slices) ? updated.module.slices : [])
    .filter((item) => !TERMINAL_STATUSES.includes(item.status) && item.status !== 'planned')
  if (left.length === 0) {
    lines.push('现在没有在做的 Slice 了：可以继续安排后面的，也可以直接 close。')
  } else {
    lines.push(`还有 ${left.length} 片没结束：${left.map((item) => `${item.id}（${statusText(item.status)}）`).join('、')}。下一步：status 看剩下的。`)
  }
  for (const warning of warnings) lines.push(`提醒：${warning}`)
  return {
    ok: true,
    action: 'abandon',
    sliceId,
    fromStatus: String(result.fromStatus ?? ''),
    status: 'abandoned',
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/** A timestamp usable as a directory name on every filesystem. */
function archiveStampOf(at) {
  return String(at).replace(/[:.]/g, '-').replace(/[^0-9A-Za-z-]/g, '')
}

/** Whether a path is a real directory inside another real directory, with links resolved. */
async function isRealDirectoryInside(child, parent) {
  try {
    const [realChild, realParent] = await Promise.all([realpath(child), realpath(parent)])
    return isInside(realChild, realParent)
  } catch {
    return false
  }
}

/**
 * The one archive root this module may use, proven before anything is read or moved.
 *
 * The real path decides, not the spelling: an `.archive` that is a link to somewhere else in the
 * repository would move the old module out from under its ignore rule (and could pull files in from
 * outside), so it is refused before any file moves. The same check protects the recovery path, which
 * runs before `replan` reads the module.
 * @param moduleDir - absolute module directory
 * @returns the archive root path
 */
async function validatedArchiveRoot(moduleDir) {
  const root = join(moduleDir, ARCHIVE_DIR)
  if (!isInside(root, moduleDir) || basename(root) !== ARCHIVE_DIR) {
    fail(`归档目录路径不对，没有归档：${root}`)
  }
  let present = true
  try {
    const details = await lstat(root)
    if (details.isSymbolicLink() || !details.isDirectory()) {
      fail(`归档目录 ${root} 不是模块目录里的普通目录（是链接或别的类型），没有归档；`
        + '请先把 .archive 换成普通目录或删掉再重试')
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (error?.message?.startsWith(PREFIX)) throw error
      fail(`归档目录 ${root} 判断不出来（${error?.code ?? '未知错误'}），没有归档`)
    }
    present = false
  }
  if (!present) await mkdir(root)
  if (!(await isRealDirectoryInside(root, moduleDir))) {
    fail(`归档目录 ${root} 的真实位置不在模块目录里，没有归档`)
  }
  return root
}

/**
 * Create the archive directory, adding a suffix when the same instant was used twice.
 * @param moduleDir - absolute module directory
 * @param at - timestamp of this replan
 * @returns the absolute archive directory
 */
async function createArchiveDir(moduleDir, at) {
  const root = await validatedArchiveRoot(moduleDir)
  const stamp = archiveStampOf(at) || 'archived'
  for (let index = 1; index < 1000; index += 1) {
    const candidate = join(root, index === 1 ? stamp : `${stamp}-${index}`)
    try {
      await mkdir(candidate)
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      fail(`归档目录 ${candidate} 建不出来（${error?.code ?? '未知错误'}），没有归档`)
    }
    if (!(await isRealDirectoryInside(candidate, moduleDir))) {
      fail(`归档目录 ${candidate} 的真实位置不在模块目录里，没有归档`)
    }
    return candidate
  }
  fail('归档目录的重名次数用完了，没有归档')
}

/** Move one directory entry into the archive, keeping its name. */
async function moveIntoArchive({ moduleDir, archiveDir, name, moved }) {
  const from = join(moduleDir, name)
  const to = join(archiveDir, name)
  await rename(from, to)
  moved.push({ name, from, to })
}

/**
 * Put every moved entry back where it was. A target that appeared meanwhile belongs to a write that
 * already succeeded, so it is never overwritten: that entry stays in the archive and is reported instead.
 * @param options - `{ moved }` entries of one archive
 * @returns the entries that could not be put back
 */
async function restoreArchive({ moved }) {
  const failed = []
  for (let index = moved.length - 1; index >= 0; index -= 1) {
    const entry = moved[index]
    try {
      await stat(entry.from)
      failed.push(`${entry.name}（原位置已经有新的内容，留在归档里没覆盖）`)
      continue
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        failed.push(`${entry.name}（原位置判断不出来：${error?.code ?? '未知错误'}）`)
        continue
      }
    }
    try {
      await rename(entry.to, entry.from)
    } catch (error) {
      failed.push(`${entry.name}（${reasonOf(error)}）`)
    }
  }
  return failed
}

/** The archive directories of this module, newest first, or an empty list when there is no archive root. */
async function archiveDirsOf(moduleDir) {
  let root
  try {
    root = await validatedArchiveRoot(moduleDir)
  } catch (error) {
    if (error?.message?.startsWith(PREFIX)) throw error
    return []
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .map((name) => join(root, name))
}

/** Put one archive's entries back in the module directory; the marker stays until everything moved. */
async function restoreOneArchive({ moduleDir, archiveDir }) {
  const names = (await readdir(archiveDir)).filter((name) => name !== REPLAN_MARKER)
  const moved = names.map((name) => ({
    name, from: join(moduleDir, name), to: join(archiveDir, name)
  }))
  return restoreArchive({ moved })
}

/**
 * Put back the newest archive that still holds a complete module document. Used only when a module has no
 * `module.json` at all and no in-progress marker explains it — for example a crash from a build that did not
 * write the marker yet.
 * @param moduleDir - absolute module directory
 * @returns the restored archive directory, or null when no archive holds a module document
 */
async function restoreNewestCompleteArchive(moduleDir) {
  for (const archiveDir of await archiveDirsOf(moduleDir)) {
    try {
      const details = await lstat(join(archiveDir, 'module.json'))
      if (!details.isFile()) continue
    } catch {
      continue
    }
    const failed = await restoreOneArchive({ moduleDir, archiveDir })
    if (failed.length === 0) return toSlash(archiveDir)
    fail(`上次重新规划的中断没能完全恢复：${failed.join('、')}；归档在 ${toSlash(archiveDir)}，请手工检查 ${toSlash(moduleDir)}`)
  }
  return null
}

/**
 * Recover a replan that was interrupted while it moved the old module away.
 *
 * A partial move is found by the marker every replan writes into its archive before moving anything: its
 * entries are put back before the caller reads the module. When the crash happened after `module.json`
 * moved too (so there is no marker left to read and no module document), the newest complete archive is
 * put back instead. Both paths run through the same real-path check as a new replan.
 * @param moduleDir - absolute module directory
 * @returns `{ restored: string[] }`; empty when there was nothing to recover
 */
async function recoverInterruptedReplans(moduleDir) {
  const restored = []
  for (const archiveDir of await archiveDirsOf(moduleDir)) {
    const markerPath = join(archiveDir, REPLAN_MARKER)
    try {
      const marker = await lstat(markerPath)
      if (!marker.isFile()) continue
    } catch {
      continue
    }
    const failed = await restoreOneArchive({ moduleDir, archiveDir })
    if (failed.length > 0) {
      fail(`上次重新规划的中断没能完全恢复：${failed.join('、')}；归档在 ${toSlash(archiveDir)}，请手工检查 ${toSlash(moduleDir)}`)
    }
    await rm(markerPath, { force: true })
    restored.push(toSlash(archiveDir))
  }
  return { restored }
}

/** Normalized text list of the replan contract fields, kept from the old module when not given. */
function contractListOf(value, fallback) {
  if (value === undefined || value === null) return Array.isArray(fallback) ? [...fallback] : []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    fail('参数 nonGoals / acceptance 必须是非空字符串数组')
  }
  return [...value]
}

/**
 * Action `replan`: archive the whole module into `<moduleDir>/.archive/<time>/` and create a fresh
 * module document in the same directory, so a changed direction gets a clean plan without the old
 * unfinished Slice holding anything up.
 * @param params - `{ moduleDir, userQuote, title, goal, nonGoals, acceptance }`
 * @param context - action context
 * @returns the action result with a Chinese summary
 */
export async function replan(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote', 'userQuote（重新规划必须带上用户的原话）')
  const warnings = []
  const published = await withDirectoryLock(
    moduleDir,
    async () => replanLocked(moduleDir, params, context, warnings, userQuote),
    { onLockWarning: (warning) => warnings.push(warning) }
  )
  return reportReplanPublished(published, context, warnings)
}

/**
 * The locked half of `replan`: recover a previous interrupted move, prove no blocking revert journal is
 * present, write the marker, move the old module, publish the fresh generation and restore on failure.
 * The caller holds the one module-directory lock for every step; `.module.lock*` is never moved.
 */
async function replanLocked(moduleDir, params, context, warnings, userQuote) {
  // An earlier replan may have been killed while it was moving this module away. Its marker (or, for a
  // crash after `module.json` moved as well, the newest complete archive) is put back first, so the module
  // is whole again before anything reads it. This runs through the same real-path check as a new replan.
  const recovered = await recoverInterruptedReplans(moduleDir)
  let current
  try {
    current = await readModule(moduleDir)
  } catch (error) {
    if (/还没有 module\.json/.test(reasonOf(error))) {
      const fallback = await restoreNewestCompleteArchive(moduleDir)
      if (fallback !== null) {
        current = await readModule(moduleDir)
      } else {
        fail(`${toSlash(moduleDir)} 里还没有模块，没有东西可以重新规划；要新建模块请用 init`
          + (recovered.restored.length === 0 ? '' : `（已经恢复过中断的归档：${recovered.restored.join('、')}，但里面没有完整的模块状态）`))
      }
    } else {
      throw error
    }
  }
  // The module was recovered from an interrupted replan before this read. Re-ask the host whether this
  // very call is still admitted to replan now that the real module is readable again: the recovered
  // plan generation and its bindings may differ from what the entry admission saw, and another root may
  // own the binding. A thrown refusal or a non-`ok` answer stops before any archive or write; only an
  // explicit `ok: true` (or an absent closure in a host without admission) lets the replan continue.
  const recheckReplan = await context.nativeRecheckReplan?.()
  if (recheckReplan !== undefined && recheckReplan !== null && recheckReplan?.ok !== true) {
    fail(`重新规划恢复后的复核没有通过：${typeof recheckReplan?.problem === 'string' && recheckReplan.problem !== ''
      ? recheckReplan.problem
      : '宿主拒绝继续重新规划'}；没有归档也没有写模块`)
  }
  const slices = Array.isArray(current.slices) ? current.slices : []
  // A background check owns its own write-back. Archiving the module under it would leave the run writing
  // into a document that no longer exists, so the person is asked to settle it first — that is a bounded
  // wait for one command, not a dead end: `abandon` removes the record right away.
  const checking = slices
    .filter((slice) => slice?.status === 'checking' || isRunning(runKey(moduleDir, slice?.id)))
  if (checking.length > 0) {
    const ids = checking.map((slice) => String(slice?.id ?? '')).join('、')
    fail(`${ids} 正在跑检查，跑完之前不能重新规划（它会往这个模块里写回结果）；`
      + '等它结束，或者先 abandon 那一片再重新规划')
  }
  // Replanning moves the whole old module into `.archive/`. A blocking revert journal is the only pointer
  // to a half-finished strict revert, so its materials must not be moved out from under the active slot
  // while it is unsettled or in conflict: refuse before any archive directory or marker is created.
  for (const slice of slices) {
    const id = typeof slice?.id === 'string' ? slice.id.trim() : ''
    if (id === '') continue
    const journalProblem = await revertJournalGateProblemOf({
      moduleDir, module: current, sliceId: id, dependencies: false
    })
    if (journalProblem !== null) {
      fail(`重新规划会把旧模块搬进归档，但现在还有未结或冲突的退回逐件档案，先处理再继续：${journalProblem}`)
    }
  }
  const at = currentTime(context)
  const title = typeof params.title === 'string' && params.title.trim() !== '' ? params.title : current.title
  const goal = typeof params.goal === 'string' && params.goal.trim() !== '' ? params.goal : current.contract?.goal
  const nonGoals = contractListOf(params.nonGoals, current.contract?.nonGoals)
  const acceptance = contractListOf(params.acceptance, current.contract?.acceptance)
  const previousSchedules = slices.map((slice) => dispatchWatchScheduleIdOf(slice)).filter((id) => id !== null)
  const boardSlices = slices.filter((slice) => boardTaskIdsOf(slice).length > 0)
  const archiveDir = await createArchiveDir(moduleDir, at)
  // The marker is what tells a later call that this archive is a move in progress, not a finished one. It
  // is written before the first rename and removed only after the new module is published.
  const markerPath = join(archiveDir, REPLAN_MARKER)
  await writeFile(markerPath, `${at}\n`, 'utf8')
  const moved = []
  // `module.json` goes last: if a move fails before it, the module document is still where every action
  // expects it. If building the fresh module fails afterwards, these entries are put back.
  let entries
  try {
    entries = await readdir(moduleDir, { withFileTypes: true })
  } catch (error) {
    fail(`读不出模块目录 ${toSlash(moduleDir)}（${error?.code ?? reasonOf(error)}），没有归档`)
  }
  const names = entries
    .map((entry) => entry.name)
    .filter((name) => name !== ARCHIVE_DIR && !name.startsWith('.module.lock'))
  const ordered = [
    ...names.filter((name) => name !== 'module.json'),
    ...names.filter((name) => name === 'module.json')
  ]
  for (const name of ordered) {
    try {
      await moveIntoArchive({ moduleDir, archiveDir, name, moved })
    } catch (error) {
      const restored = await restoreArchive({ moved })
      fail(`归档 ${name} 时失败了（${reasonOf(error)}）`
        + (restored.length === 0
          ? '，已经全部放回原样，模块没有动'
          : `，下面这些没放回去：${restored.join('、')}；请手工检查 ${toSlash(moduleDir)}`))
    }
  }
  // The module document is the only thing the fresh module needs from the old one: workspaces, the
  // primary workspace, the title and the contract text are carried over unless the caller gave new ones.
  // Decisions, Slices and the module waiver belong to the old plan and are archived with it.
  // The generation is what makes this restart a new plan rather than a rewrite of the old one: child
  // names, delivery acceptance and diagnostic texts can tell the two apart.
  const generation = (Number.isInteger(current.planGeneration) ? current.planGeneration : 1) + 1
  // The flow mode belongs to the user's decision about this work, not to the old plan alone: a restarted
  // module keeps the mode it was running in. The same is true of the module-wide skip decisions: a user
  // who said "this module needs no stage outline" did not say it about one plan only. Per-Slice and
  // once records stay in the archive with the plan they were about.
  const workflow = normalizeMode(current.workflow) ?? 'C'
  const direct = workflow !== 'C'
  const carriedRules = (Array.isArray(current.skipRules) ? current.skipRules : [])
    .filter((rule) => rule?.active !== false && rule?.scope === 'module')
    .map((rule) => ({
      ...rule,
      consumedAt: null,
      consumedBy: null,
      carriedFrom: {
        planGeneration: Number.isInteger(current.planGeneration) ? current.planGeneration : 1,
        at: rule.at ?? null
      }
    }))
  const startState = direct
    ? directStartStateOf({
      title,
      goal,
      acceptance,
      paths: [],
      focus: 'plugin-dev',
      reviewTier: normalizeReviewTier(current.directStart?.reviewTier),
      workspace: current.primaryWorkspace,
      at,
      source: 'workflow',
      generation
    })
    : null
  const fresh = {
    schemaVersion: 1,
    module: basename(moduleDir),
    // The revision continues across the restart (see createModule): a stale writer of the old plan then
    // fails its revision check instead of publishing into the new plan.
    revision: (Number.isInteger(current.revision) ? current.revision : 1) + 1,
    primaryWorkspace: current.primaryWorkspace,
    planGeneration: generation,
    title,
    createdAt: at,
    updatedAt: at,
    contract: { goal, nonGoals, acceptance, asOf: null, decisions: [] },
    workspaces: isPlainObject(current.workspaces) ? current.workspaces : {},
    workflow,
    // The words of the restart are the original request of the new plan.
    originalRequest: userQuote,
    outline: startState === null
      ? { status: 'none', approvedAt: null, approvalQuote: null }
      : startState.outline,
    ...(startState === null ? {} : { directStart: startState.directStart }),
    slices: startState === null ? [] : [startState.slice],
    ...(carriedRules.length === 0 ? {} : { skipRules: carriedRules }),
    backlog: [],
    replannedFrom: {
      at,
      userQuote,
      archiveDir: toSlash(join(ARCHIVE_DIR, basename(archiveDir))),
      moduleRevision: current.revision,
      planGeneration: generation,
      sliceCount: slices.length,
      title: current.title ?? null,
      closedAt: current.closedAt ?? null
    }
  }
  // A carried module-level rule is due right away: a plan the user restarted without a stage outline
  // comes back without one, instead of asking the same question a second time.
  const appliedSkip = applyModuleStageSkip(fresh, { stages: null, at })
  let created
  try {
    created = await publishNewModuleLocked(moduleDir, fresh)
  } catch (error) {
    const restored = await restoreArchive({ moved })
    if (restored.length === 0) await rm(markerPath, { force: true })
    fail(`旧模块已经归档，但新模块没建起来（${reasonOf(error)}）；`
      + (restored.length === 0
        ? '已全部放回原样，模块没有动'
        : `下面这些没放回去：${restored.join('、')}；归档在 ${toSlash(archiveDir)}，请手工检查`))
  }
  await rm(markerPath, { force: true })
  return {
    moduleDir, archiveDir, created, fresh, current, slices, moved, appliedSkip, workflow, title, carriedRules,
    previousSchedules, boardSlices
  }
}

/** Publish the metrics, reminders, board completion and summary after the module lock is released. */
async function reportReplanPublished(published, context, warnings) {
  const {
    moduleDir, archiveDir, created, fresh, current, slices, moved, appliedSkip, workflow, title, carriedRules,
    previousSchedules, boardSlices
  } = published
  notifyMetrics(context, (metrics) => {
    metrics.clearModule?.(moduleDir, { dropQueued: false })
  })
  for (const scheduleId of previousSchedules) {
    await cancelReminder({ context, previousScheduleId: scheduleId, warnings })
  }
  for (const slice of boardSlices) {
    await completeBoardTasks({ context, slice, warnings })
  }
  const outlineReady = outlineReadyForSlices(fresh)
  const lines = [
    `旧模块整体归档到 ${toSlash(archiveDir)}（${moved.length} 项，含 ${slices.length} 个 Slice 目录、快照库和旧 module.json）。`,
    outlineReady
      ? `同一目录里建好了新模块「${title}」，修订 ${created?.module?.revision ?? 1}：流程模式沿用 ${workflow}，`
        + `${fresh.slices.length > 0 ? `已经准备好 ${fresh.slices.map((slice) => slice.id).join('、')}。` : '大纲已跳过。'}`
      : `同一目录里建好了新模块「${title}」，修订 ${created?.module?.revision ?? 1}：大纲未导入、Slice 编号从第一片重新开始。`,
    '你的工作区没有动：改动、未提交的 P4 CL 都原样留着；插件不提交、不撤销、不删任何证据。'
  ]
  if (current.closedAt !== null && current.closedAt !== undefined) {
    lines.push(`这个模块原本已经结束（${String(current.closedAt)}），现在重新开工了。`)
  }
  lines.push('旧的 D 编号决定和 Slice 历史都归档了；新方向要先和用户对齐，需要的话用 decide 重新记下目标、非目标、验收和硬约束。'
    + '设计豁免也随旧模块归档，需要豁免就重新 decide。')
  if (carriedRules.length > 0) {
    lines.push(`旧模块里仍然生效、作用于整个模块的跳过记录带到了新计划：`
      + `${carriedRules.map((rule) => `${String(rule.id ?? '')} ${String(rule.stage ?? '')}`).join('、')}；`
      + '片级的、只一次的跳过记录随旧计划归档。')
  }
  lines.push(outlineReady
    ? `流程模式沿用 ${workflow}：不用写阶段大纲，直接调用 slice-start 开始 ${fresh.slices[0]?.id ?? 'S01'}（范围可以用 paths 补）。`
    : '下一步：让 Designer 按新方向重写阶段大纲，然后 outline-ingest → outline-approve。')
  for (const note of appliedSkip.notes) lines.push(`${note}。`)
  for (const warning of appliedSkip.warnings) lines.push(`提醒：${warning}`)
  for (const warning of warnings) lines.push(`提醒：${warning}`)
  return {
    ok: true,
    action: 'replan',
    archiveDir: toSlash(archiveDir),
    revision: created?.module?.revision ?? 1,
    text: withDocWarning(lines.join('\n'), created?.docWarning ?? null)
  }
}
