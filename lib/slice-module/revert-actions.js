/**
 * Action `revert`: undo the patch of one Slice's last check on the user's work tree.
 *
 * This is the only action that changes the user's files, so nothing in the work tree is written
 * before the evidence is proven: the last check record, the snapshot it names and the published
 * baseline of this Slice all have to agree, and the patch that is reversed is rebuilt from those
 * two verified trees. A `git apply --check --reverse` run next: a failed check means the work tree
 * no longer holds exactly what the check recorded (someone edited the same lines afterwards), and
 * then nothing at all is applied and `module.json` is left untouched.
 *
 * A write can still fail halfway (`git apply` deletes the old files before it writes the new ones),
 * so the paths of the verified tree difference are snapshotted right before the apply and handed to
 * `applyReverse`, together with the baseline: it puts them back when the apply fails and never
 * overwrites a file that meanwhile got content of its own.
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { checkViewOf, readCheckRecord } from './check-record.js'
import { stopSlice } from './budget.js'
import { checkFilesOf } from './conflicts.js'
import {
  deliveryCandidateOf, deliveryChannelFixedOf, deliveryPolicyOf, deliveryProblemOf, deliveryWriterMayWrite,
  isFormalBuiltinSlice, isTeamDelivery, unresolvedRevertPartialOf
} from './delivery-contract.js'
import {
  deliveryBusinessGrantOf, deliveryBusinessWriteProblemOf, formalDeliveryOn, leadCallerOf
} from './delivery-attempt.js'
import { writerHoldOf, writerHoldReleaseOf, writerStopCheckOf } from './delivery-collaboration.js'
import { deliveryCheckStateChangesOf, deliveryCheckStateOf } from './delivery-integration.js'
import { runGit } from './git.js'
import { interruptedWriteOf } from './interrupted-write.js'
import { cancelClearedReminder } from './dispatch-reminder.js'
import {
  compareP4Views, compareRevertPlans, p4BaselineOpenedStateOf, p4BaselineRecordOf, p4RevertApply, p4RevertPlan,
  resolveOpened
} from './delivery-p4.js'
import {
  authorizeRevertEntrance, authorizeRevertPhase, authorizeRevertStateWrite, newRevertJournal,
  revertDeadlineExpired, revertDeadlineOf, revertItemLinesOf, revertItemsForPortOf,
  revertJournalPath, revertJournalProblems, revertPortOf, runStrictRevertItems,
  strictRevertPartialOf, strictRevertRequiredOf, strictRevertStopTextOf, summarizeRevertJournal, writeRevertJournal
} from './delivery-revert.js'
import { assessWorkspaceAreasOf, workspaceAreasOf } from './delivery-workspaces.js'
import { revertJournalStateOf } from './delivery-revert-state.js'
import { isInside, pathKey, toSlash, writeTextAtomic } from './fs-utils.js'
import { withDocWarning } from './module-actions.js'
import { BLOCKED_KIND_TEXT, SLICE_STATUS_TEXT } from './module-doc.js'
import { orderPatch } from './patch-order.js'
import { p4Settings, runP4 } from './p4.js'
import { readCheckPatch } from './review-pack.js'
import { applyReverse, diffNames, readWorkTreeFile, verifyWorkTreeContent } from './revert-git.js'
import { notifyMetrics } from './run-command.js'
import { skips } from './workflow.js'
import {
  applyCheckReverse, blobIdInTree, changedFiles, currentTree, diffCommits, ensureSnapshotRepo, pathKind,
  publishedRefCommit, restoreSnapshotOptions, snapshotDir, snapshotOptions, verifySnapshotCommit
} from './snapshot-git.js'
import { readModule, updateModule, withDirectoryLock } from './store.js'
import { dispatchWatchScheduleIdOf } from './taskbook.js'

const PREFIX = 'slice_module：'

/** States without any recorded change: the Slice never reached a check. */
const NO_CHANGE_STATUSES = ['planned', 'designing', 'designed']

/** Downstream states that are left alone; the user is only reminded about them. */
const DOWNSTREAM_REMINDED = ['accepted', 'submitted', 'reverted', 'abandoned', 'finished']

/** Never print more conflict lines than this: the user only needs to find the spot. */
const MAX_CONFLICT_LINES = 20

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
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
  return value.trim()
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolutePath(moduleDir)) {
    fail('参数 moduleDir 必须是绝对路径，例如 <仓库顶层>/AIOut/<模块名>')
  }
  return moduleDir.trim()
}

/**
 * HEAD of the user's repository, with "there is no commit yet" kept apart from "it could not be read".
 *
 * `rev-parse --verify --quiet HEAD` exits 1 with no output exactly when the branch has no commit; every
 * other failure exits 128. Reading both as `null` used to make "no commit at the start" indistinguishable
 * from "could not read it", and the first commit made afterwards then slipped past this comparison.
 * @param root - work-tree root of the workspace
 * @returns `{ state, commit }` with `state` one of `commit`, `none`, `unreadable`
 */
async function headOf(root) {
  try {
    const outcome = await runGit(
      ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'],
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
 * The commit boundary a delivery recorded at its start.
 *
 * A record of this version says which state it saw. A record that only carries a commit string is read as
 * that commit; anything else is a gap - it proves nothing about the boundary, and a revert must stop
 * instead of skipping the comparison.
 * @param baseline - `slice.deliveryV2.baseline`
 * @returns `{ state, commit }` with `state` one of `commit`, `none`, `unreadable`, `missing`
 */
function recordedBaselineHeadOf(baseline) {
  const state = baseline?.headState
  if (state === 'commit' || state === 'none' || state === 'unreadable') {
    return { state, commit: typeof baseline.head === 'string' && baseline.head !== '' ? baseline.head : null }
  }
  if (typeof baseline?.head === 'string' && baseline.head !== '') return { state: 'commit', commit: baseline.head }
  return { state: 'missing', commit: null }
}

/** How one commit-boundary state reads in a sentence about the refusal. */
function baselineStateTextOf(state) {
  if (state?.state === 'commit') return `提交 ${String(state.commit ?? '').slice(0, 12)}`
  if (state?.state === 'none') return '没有提交'
  if (state?.state === 'missing') return '记录里没有写'
  return '读不出来'
}

/**
 * Prove a delivery may be reverted before anything in the work tree is written.
 *
 * Only a stopped Slice with a frozen candidate may be reverted, and the baseline has to be the one the
 * candidate was checked against: a Slice whose writer may still be running, whose candidate is gone or
 * whose pre-change commit moved is stopped here. The proof of content comes later, from the two verified
 * snapshots; this only answers "is this the delivery the user is looking at".
 * @param options - `{ slice, sliceId, workspace }`
 * @returns `{ candidateId, policyId, snapshotId, check }` of the candidate being reverted
 */
async function deliveryRevertReady({ slice, sliceId, workspace }) {
  const problem = deliveryProblemOf(slice)
  if (problem !== null) fail(`${sliceId}：${problem}`)
  if (deliveryWriterMayWrite(slice)) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}：写者可能还在改，先让它停下、用 check 拍下最后的现场，再退回`)
  }
  const candidate = deliveryCandidateOf(slice)
  if (candidate === null) {
    fail(`${sliceId} 还没有冻结候选：插件没法证明要退回的是哪一版改动，没有动任何文件`)
  }
  const policy = deliveryPolicyOf(slice)
  if (policy === null || candidate.policyId !== String(policy.policyId ?? '')) {
    fail(`${sliceId} 的候选不是按现在的开工政策冻结的：先核对 module.json，没有动任何文件`)
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const last = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(last) || candidate.snapshotId !== String(last.commit ?? '')) {
    fail(`${sliceId} 的候选不是最后一次检查的那一份：检查之后应该重新 check，没有动任何文件`)
  }
  const baseline = isPlainObject(slice.deliveryV2?.baseline) ? slice.deliveryV2.baseline : null
  if (baseline === null) {
    fail(`${sliceId} 的交付记录里没有开工时的基准记录：没法证明提交边界没变，不退回、也没有动任何文件`)
  }
  // A P4 workspace has no Git commit to compare; its own evidence chain still proves the change.
  if (workspace.vcs !== 'p4') {
    const recorded = recordedBaselineHeadOf(baseline)
    const head = await headOf(toSlash(workspace.root))
    if (recorded.state === 'missing' || recorded.state === 'unreadable' || head.state === 'unreadable') {
      fail(`${sliceId} 读不出开工时或现在的提交（开工时：${baselineStateTextOf(recorded)}，现在：`
        + `${baselineStateTextOf(head)}）：没法证明提交边界没变，不退回、也没有动任何文件`)
    }
    if (recorded.state !== head.state || recorded.commit !== head.commit) {
      fail(`${sliceId} 开工时的提交（${baselineStateTextOf(recorded)}）和现在（${baselineStateTextOf(head)}）`
        + '不一样了：改动可能已经被提交，插件不再替你退回，没有动任何文件；请自己用 git 处理')
    }
  }
  return {
    candidateId: candidate.candidateId,
    policyId: candidate.policyId,
    snapshotId: candidate.snapshotId,
    check: last.n
  }
}

/** One Slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slice = (Array.isArray(module?.slices) ? module.slices : []).find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`大纲里没有 ${sliceId}`)
  return slice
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

function sliceDirOf(moduleDir, sliceId) {
  return join(moduleDir, sliceId)
}

/** Lines git printed about a patch that does not apply. */
function conflictLinesOf(output) {
  return String(output ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('error:'))
    .slice(0, MAX_CONFLICT_LINES)
}

/** Whether a record registered a patch at all; only such a record may claim this check changed files. */
function registersPatch(record, check) {
  const path = typeof record?.patchPath === 'string' ? record.patchPath.trim() : ''
  const digest = typeof record?.patchSha256 === 'string' ? record.patchSha256.trim() : ''
  const moduleDigest = typeof check?.patchSha256 === 'string' ? check.patchSha256.trim() : ''
  return path !== '' || digest !== '' || moduleDigest !== ''
}

/**
 * Prove that the last check and the baseline of this Slice are the ones the module published, and
 * rebuild the change from the two verified trees.
 *
 * The chain is the one the submission check uses, and it has to hold before anything in the user's
 * work tree is written: the `checks` entry names the record, the record and the entry have to name
 * the same snapshot, that snapshot has to be a commit this store can still read, the patch bytes
 * have to match the digest the module published, and the baseline has to be a readable commit whose
 * published ref still points at it. The tree difference between those two commits is the change;
 * the file labels inside the patch are never an identity, because a real path may contain spaces and
 * a `b/` of its own.
 *
 * An older module may have no published baseline ref. That is accepted only when the rebuilt patch
 * is byte-identical to the patch the check left behind, which proves the same thing by another route.
 * A check that failed, and a check that found no change at all, are both legitimate sources: the
 * patch being empty only means there is nothing to reverse.
 * @param options - `{ moduleDir, module, slice, gitDir }`
 * @returns {Promise<{ commit: string, tree: string, base: string, patchText: string,
 *   changed: Array<{ status: string, path: string }> }>} the verified evidence; `changed` is the
 *   work-tree file identity with the status the two trees give it (`A` for a file that is new)
 * @throws a Chinese message when any proof fails; nothing has been written at that point
 */
async function verifiedRevertSource({ moduleDir, module, slice, gitDir }) {
  const sliceId = String(slice?.id ?? '')
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const index = checks.length - 1
  const last = checks[index]
  if (!isPlainObject(last) || typeof last.commit !== 'string' || last.commit.trim() === '') {
    // A check the user skipped only collected the current change; it never judged it and it left no
    // snapshot, which is exactly the evidence a revert needs. Nothing is guessed and nothing in the
    // work tree is written: the person is told where that leaves them.
    if (isPlainObject(last) && last.skipped === true) {
      fail(`${sliceId} 最后一次检查是用户要求跳过的：只采集了当前改动、没有判定通过，也没有可以证明「哪些改动属于这一片」的快照，`
        + '所以不能按私有快照退回；工作区没有动。要处理这些改动请自己用 git 或 p4 操作，或者和用户商量重新规划这一片')
    }
    if (isPlainObject(last) && last.unbased === true) {
      fail(`${sliceId} 最后一次检查没有基线快照（这一片跳过或没做设计确认），插件无法证明哪些改动属于它；`
        + '没有动任何文件。要退请自己用 git 或 p4 处理，或者和用户商量重新规划这一片')
    }
    fail(`${sliceId} 最后一次检查没有记下快照，请重新 check`)
  }
  const n = Number.isInteger(last.n) ? last.n : index + 1
  const anchor = last.commit.trim()
  let read
  try {
    read = await readCheckRecord({
      sliceDir: sliceDirOf(moduleDir, sliceId), check: last, index, sliceId, status: slice.status
    })
  } catch (error) {
    fail(`${sliceId} 第 ${n} 次检查的记录不能用来退回：${reasonOf(error)}`)
  }
  // The module entry and the record have to name the same snapshot before either is asked about.
  const recordSnapshot = typeof read.record?.snapshot === 'string' ? read.record.snapshot.trim() : ''
  if (recordSnapshot === '' || recordSnapshot !== anchor) {
    fail(`${sliceId} 模块记的检查快照（${anchor}）和第 ${n} 次检查的记录里的 snapshot（`
      + `${recordSnapshot === '' ? '没记' : recordSnapshot}）对不上，两份不是同一次检查；`
      + '没法确认要退回的是哪一版改动，所以没有动任何文件')
  }
  const snapshot = await verifySnapshotCommit(gitDir, anchor)
  if (!snapshot.ok) {
    fail(`${sliceId} 的检查快照 ${anchor} 在私有快照库里读不出来（${snapshot.reason}）；没有动任何文件`)
  }
  const base = typeof slice?.snapshots?.base === 'string' ? slice.snapshots.base.trim() : ''
  if (base === '') {
    // The mode (or a skip record) can make the baseline stage unnecessary, and then no private
    // snapshot exists to prove what this Slice changed. Reverting on a guess would write into the
    // user's work tree, so it is refused with the reason and the ways out.
    if (skips(module, slice, 'baseline') || skips(module, slice, 'design')) {
      fail(`${sliceId} 没有基线快照（流程模式要求跳过基线：${skips(module, slice, 'design') ? '设计被跳过' : '基线被跳过'}），`
        + '插件没有可用来证明「哪些改动属于这一片」的快照证据，所以不能按私有快照退回；没有动任何文件。'
        + '要处理这些改动请自己用 git 或 p4 操作，或者和用户商量重新规划这一片')
    }
    fail(`${sliceId} 还没有基线，先 design-confirm 再 check`)
  }
  const baseline = await verifySnapshotCommit(gitDir, base)
  if (!baseline.ok) {
    fail(`${sliceId} 的基线快照 ${base} 在私有快照库里不是一个可读的 commit（${baseline.reason}）；没有动任何文件`)
  }
  const baseRef = await publishedRefCommit(gitDir, `refs/slices/${sliceId}/base`)
  if (baseRef.ok !== true) {
    fail(`${sliceId} 的基线发布引用读不出来（${baseRef.reason}）；没法确认这次检查用的是哪个基线，没有动任何文件`)
  }
  if (baseRef.commit !== null && baseRef.commit !== baseline.commit) {
    fail(`${sliceId} 模块记的基线是 ${baseline.commit}，发布引用 refs/slices/${sliceId}/base 却指向 `
      + `${baseRef.commit}；这次检查的基线不是模块里记的那一个，没有动任何文件`)
  }
  let rebuilt
  let changed
  try {
    rebuilt = await diffCommits(gitDir, baseline.commit, snapshot.commit)
    changed = await changedFiles(gitDir, baseline.commit, snapshot.commit)
  } catch (error) {
    fail(`${sliceId} 的基线 ${baseline.commit} 和检查快照 ${snapshot.commit} 比不出来（${reasonOf(error)}）；没有动任何文件`)
  }
  const patchText = rebuilt === '' ? '' : orderPatch(rebuilt).text
  const files = changed
    .map((item) => ({ status: String(item?.status ?? ''), path: toSlash(String(item?.path ?? '')) }))
    .filter((item) => item.path !== '')
  if (patchText === '') {
    if (files.length > 0) {
      fail(`${sliceId} 的两个快照之间比得出改动，却拼不出 patch；没法确认这份退回的内容，没有动任何文件`)
    }
    // A record that registers a patch may not describe the same check as "nothing changed".
    if (registersPatch(read.record, last)) {
      fail(`${sliceId} 的记录说第 ${n} 次检查留下了 patch，可基线和检查快照之间比不出任何改动；`
        + '记录和快照对不上，没有动任何文件')
    }
    return {
      commit: snapshot.commit, tree: snapshot.tree, base: baseline.commit, patchText: '', changed: [],
      record: read.record
    }
  }
  const view = checkViewOf(slice, last, read.record)
  const published = await readCheckPatch(view, { sliceId, status: slice.status, checkFilePath: read.path })
  if (published.reason !== null) fail(published.reason)
  if (published.patchText !== patchText) {
    fail(`${sliceId} 第 ${n} 次检查留下的 patch 和从已验证的两个快照重新算出来的不一样；`
      + '这份 patch 不是那次检查的改动，没有动任何文件')
  }
  if (files.length === 0) {
    fail(`${sliceId} 的 patch 不是空的，两个快照之间却比不出改动；没法定要退回哪些文件，没有动任何文件`)
  }
  return {
    commit: snapshot.commit, tree: snapshot.tree, base: baseline.commit, patchText, changed: files,
    record: read.record
  }
}

/**
 * Other Slices of the same module whose last check also touched the given files. Their changes are
 * still in the work tree (only this Slice's patch is reversed), so the user has to know them.
 * @param moduleDir - module directory
 * @param module - the module document
 * @param sliceId - Slice being reverted
 * @param files - files this Slice's patch changes
 * @returns {Promise<Array<{ id: string, title: string, status: string, files: string[] }>>}
 */
async function otherPatchOwners(moduleDir, module, sliceId, files) {
  const wanted = new Set(files)
  const owners = []
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    const id = String(slice?.id ?? '')
    if (id === '' || id === sliceId) continue
    // Through the published pointer, never through a file name that may no longer exist.
    const shared = (await checkFilesOf(moduleDir, slice)).filter((path) => wanted.has(path))
    if (shared.length === 0) continue
    owners.push({
      id,
      title: typeof slice?.title === 'string' ? slice.title : '',
      status: String(slice?.status ?? ''),
      files: [...new Set(shared)]
    })
  }
  return owners
}

/**
 * Downstream Slices that declare a dependency on the given Slice.
 * @param module - module document, fresh or the one being written back
 * @param sliceId - Slice being reverted or abandoned
 * @returns the downstream Slice records of that document
 */
export function downstreamOf(module, sliceId) {
  return (Array.isArray(module?.slices) ? module.slices : []).filter((item) => (
    item?.id !== sliceId && Array.isArray(item?.dependsOn) && item.dependsOn.includes(sliceId)
  ))
}

/**
 * Read the ownership one file has in the module changelist out of a freshly read module document.
 * @param module - module document read right now
 * @param workspaceName - workspace name the changelist is kept under
 * @param file - workspace-relative path
 * @returns `{ number, owned, remaining }`; `owned` says this Slice is still recorded as an owner,
 *   `remaining` is how many other Slices are; `number` is the changelist number or null
 */
function changelistOwnership(module, workspaceName, file, sliceId) {
  const cl = isPlainObject(module?.cls?.[workspaceName]) ? module.cls[workspaceName] : null
  const number = cl?.number
  const hasCl = (Number.isInteger(number) && number > 0) || (typeof number === 'string' && number.trim() !== '')
  const files = isPlainObject(cl?.files) ? cl.files : {}
  const list = Array.isArray(files[file]) ? files[file] : []
  return {
    number: hasCl ? number : null,
    owned: list.includes(sliceId),
    remaining: [...new Set(list.filter((id) => id !== sliceId))].length
  }
}

/**
 * Take this Slice out of the files it owns in the module changelist.
 *
 * `p4 revert` throws the local content away, so it is only sent when the state was proven safe
 * **again** right before the command: the changelist ownership is read from the module as it is at
 * that moment, and the bytes are read from disk after the slow `p4 print` answered, not before it.
 * Anything that cannot be proven safe - another Slice still owns the file, the server has no `#have`
 * for a file that was not added by this Slice, the file is gone but was not new, the bytes differ
 * from the submitted revision, the module cannot be read - keeps the file in the changelist.
 * @param options - `{ moduleDir, workspace, sliceId, files, added, context }`; `files` and `added`
 *   come from the tree difference, so a real path is used as it is, whatever spaces it holds
 * @returns {Promise<{ p4Reverted: string[], p4Kept: string[],
 *   clNumber: number | string | null, notes: string[] }>}
 */
async function p4AfterRevert({ moduleDir, workspace, sliceId, files, added, context }) {
  const result = { p4Reverted: [], p4Kept: [], clNumber: null, notes: [] }
  const settings = p4Settings(workspace, context?.p4)
  const keep = (file, note) => {
    result.p4Kept.push(file)
    if (typeof note === 'string' && note !== '') result.notes.push(note)
  }

  for (const file of files) {
    // The proof of ownership has to be as fresh as the proof of content: one read of the module right
    // before this file is decided on, so a Slice that took the file over while the print was running
    // is seen.
    let fresh
    try {
      fresh = await readModule(moduleDir)
    } catch (error) {
      keep(file, `读不出模块状态（${reasonOf(error)}），${file} 没有 revert`)
      continue
    }
    const before = changelistOwnership(fresh, workspace.name, file, sliceId)
    result.clNumber = before.number
    if (before.number === null) {
      keep(file, '模块里没有记下 P4 的 CL 号，这些文件没有从 CL 里撤掉')
      continue
    }
    if (before.remaining > 0) {
      // Another Slice still changed this file: it stays in the changelist and its content stays as it is.
      keep(file)
      continue
    }
    if (!before.owned) {
      // Without a recorded claim there is nothing that says this file belongs to this Slice's work.
      keep(file, `模块里没有记 ${file} 属于这个 Slice，没有从 CL 里撤掉`)
      continue
    }
    let have = null
    let haveReason = ''
    try {
      const printed = (await runP4(settings, ['print', '-q', `${file}#have`], { encoding: 'buffer' })).stdout
      if (!Buffer.isBuffer(printed)) throw new Error('p4 print 没有返回原始字节')
      have = printed
    } catch (error) {
      haveReason = reasonOf(error)
    }
    // Everything the decision rests on is read *after* the slow server call: a save that happened while
    // `p4 print` was running is seen here instead of being overwritten by the command below.
    const after = await readWorkTreeFile(join(workspace.root, file))
    if (after.error !== null) {
      keep(file, `读不出 ${file}（${reasonOf(after.error)}），没有 revert`)
      continue
    }
    if (have === null) {
      // Only a file this Slice added may be missing a `#have`: reversing its add removes it from the work
      // tree, so there is no submitted revision to compare with. Everything else stays.
      if (added.has(file) && after.exists === false) {
        await p4RevertGuarded({ moduleDir, workspaceName: workspace.name, sliceId, settings, file, result, keep })
        continue
      }
      keep(file, `无法确认 ${file} 的内容和提交版本一致（${haveReason === '' ? '没有 #have' : haveReason}），没有 revert`)
      continue
    }
    if (after.exists === false && !added.has(file)) {
      // A modified file that no longer exists was deleted by somebody else; reverting that is a guess.
      keep(file, `${file} 已经不存在，但这也不是这个 Slice 新增的文件，没有 revert`)
      continue
    }
    // Everything else must match the submitted revision byte for byte, otherwise a `p4 revert` would
    // throw the user's own edit away. A file this Slice added is allowed to be gone already.
    if (after.exists === true && after.bytes.equals(have) !== true) {
      keep(file)
      continue
    }
    await p4RevertGuarded({ moduleDir, workspaceName: workspace.name, sliceId, settings, file, result, keep })
  }
  return result
}

/**
 * Send the one destructive command, after one last ownership read.
 *
 * The changelist may have changed hands while the slow `p4 print` and the byte comparison ran, and a
 * `p4 revert -c` on a file this Slice no longer owns would take somebody else's change away. The
 * ownership is therefore read from the module one final time, immediately before the command; any
 * answer other than "this Slice still owns it and nobody else does" keeps the file where it is.
 * @param options - `{ moduleDir, workspaceName, sliceId, settings, file, result, keep }`
 */
/**
 * Send the one changelist command, after one last ownership read.
 *
 * The command is `p4 revert -k -c <n> <file>`: `-k` keeps the content in the work tree and only drops
 * the open state, so a save that lands in the last window - while this function is still reading the
 * module, or after it - can never be overwritten by the server. That is the whole reason the flag is
 * there; a plain `p4 revert` would throw the local bytes away, so there is deliberately no fallback to
 * one: if the server does not accept `-k`, or the command fails for any other reason, the file stays
 * open in the changelist and the person is told.
 * @param options - `{ moduleDir, workspaceName, sliceId, settings, file, result, keep }`
 */
async function p4RevertGuarded({ moduleDir, workspaceName, sliceId, settings, file, result, keep }) {
  let fresh
  try {
    fresh = await readModule(moduleDir)
  } catch (error) {
    keep(file, `读不出模块状态（${reasonOf(error)}），${file} 没有 revert`)
    return
  }
  const again = changelistOwnership(fresh, workspaceName, file, sliceId)
  if (again.number === null || again.remaining > 0 || !again.owned) {
    keep(file, `${file} 在退回过程中被别的动作改过（CL 权属），没有 revert`)
    return
  }
  try {
    await runP4(settings, ['revert', '-k', '-c', String(again.number), file])
    result.p4Reverted.push(file)
  } catch (error) {
    // No retry without `-k`: a plain revert would overwrite whatever the work tree holds now.
    keep(file, `p4 revert -k ${file} 失败（${reasonOf(error)}）；工作区内容没有动，文件还开着，请你手动处理`)
  }
}

/**
 * Drop this Slice from the file owners recorded in the module changelist. It works on the draft, so
 * ownership another action added while the revert ran is kept instead of being overwritten.
 * @param draft - mutable module document inside the update
 * @param workspace - workspace record of the Slice
 * @param sliceId - Slice being reverted
 * @param files - files the reverted patch changes
 */
function releaseClOwnership(draft, workspace, sliceId, files) {
  if (!isPlainObject(draft?.cls)) return
  const entry = draft.cls[workspace.name]
  if (!isPlainObject(entry)) return
  const owners = isPlainObject(entry.files) ? entry.files : {}
  for (const file of files) {
    if (!Array.isArray(owners[file])) continue
    const remaining = [...new Set(owners[file].filter((id) => id !== sliceId))]
    if (remaining.length === 0) delete owners[file]
    else owners[file] = remaining
  }
  entry.files = owners
}

/** Whether this call runs the isolated exercise whose P4 path proves every item on the server. */
function strictP4On(context, slice) {
  // The exercise switch alone is not enough: an old-generation Slice in the same tool keeps the old
  // path. Only a Slice that really runs the delivery protocol takes the strict P4 path.
  return context?.deliveryPilot === true && isTeamDelivery(slice)
}

/**
 * Run the strict P4 un-open of one verified plan, after the content was already put back.
 *
 * Every item is re-proved right before its command; the answer of a command is never taken as the
 * result, the opened table is read again instead. The three outcomes stay apart: the file is really
 * no longer open (`full`), this Slice's content went back and the open state is kept on purpose
 * (`kept-open`), and the content went back while the open state is still there or unknown
 * (`local-only`). An item that never got a command is never reported as untouched: the reverse apply
 * of this action already put its content back before this step runs.
 *
 * The proof this action already ran before the first write - the module version, the delivery state
 * and the stopped writers - is asked again immediately before every P4 command, so a module or a host
 * that moved while an earlier step was running stops the remaining commands instead of being found
 * only when the state is written back. The project authorization of this call is asked again in the
 * same place, from a freshly read record and judged synchronously, so a grant taken back while an
 * earlier item was being proved stops this command too.
 * @param options - `{ moduleDir, workspace, sliceId, plan, context, expectedState, grant }`; `grant` is
 *   the authorization this call captured at its entrance, or null for a Slice that needs none
 * @returns the shape the action records, plus `outcomes` and `abnormal`; `abnormal` says at least one
 *   item ended as `local-only`, which this action must not record as a normal completion
 */
async function p4StrictRevertAfter({
  moduleDir, workspace, sliceId, plan, context, expectedState = null, grant = null
}) {
  const outcome = await p4RevertApply({
    workspace,
    settings: p4Settings(workspace, context?.p4),
    plans: plan.plans,
    ownershipOf: async (file) => changelistOwnership(await readModule(moduleDir), workspace.name, file, sliceId),
    readLocal: (file) => readWorkTreeFile(join(workspace.root, file)),
    beforeItem: expectedState === null && grant === null
      ? null
      : async () => {
        if (expectedState !== null) {
          await assertRevertDeliveryWritersStopped({ moduleDir, sliceId, expectedState, context })
        }
        if (grant !== null) {
          const problem = await revertGrantProblemOf({ moduleDir, sliceId, context, grant: grant.grant })
          if (problem !== '') return { ok: false, reason: `${problem}；没有发命令` }
        }
        return { ok: true, reason: null }
      },
    trusted: context?.p4Trusted ?? {},
    // The re-proved plan froze the whole View summary; every immediate re-read inside the apply has to
    // keep agreeing with it, not only with one record's depotFile/clientFile/owner fields.
    view: viewSummaryOfPlan(plan)
  })
  return {
    p4Reverted: outcome.items.filter((item) => item.outcome === 'full').map((item) => item.rel),
    p4Kept: outcome.items.filter((item) => item.outcome !== 'full').map((item) => item.rel),
    clNumber: outcome.clNumber ?? plan.clNumber,
    notes: [
      ...outcome.notes,
      ...outcome.items.filter((item) => item.outcome !== 'full').map((item) => `${item.rel}：${item.reason}`)
    ],
    outcomes: outcome.items,
    stopped: outcome.stopped,
    abnormal: outcome.ok !== true
  }
}

/**
 * Prove that the restore tree really holds the pre-revert bytes of every path the recovery may have to
 * put back.
 *
 * `restorePaths` skips a path whose content it cannot find in the tree, so a restore that carries a
 * name the tree has no blob for would silently lose that file: the reverse apply deletes it and
 * nothing puts it back. The answer is therefore a plain refusal before anything is written - never a
 * list that names a file the trees cannot back up.
 * @param options - `{ gitDir, root, sliceId, tree, paths, read }`; `read` reads one work-tree file and
 *   is overridable so a test can produce the refusal a real file system only shows by accident
 * @throws a Chinese message naming the paths that have no basis in the tree
 */
async function assertRestoreBasis({ gitDir, root, sliceId, tree, paths, read = readWorkTreeFile }) {
  const missing = []
  for (const candidate of Array.isArray(paths) ? paths : []) {
    const absolute = join(root, candidate)
    const current = await read(absolute)
    if (current.exists !== true) continue
    if (current.error !== null) {
      // A read error says nothing about what is on the name: a permission refusal and the several
      // other failures read the same for a file and for a directory. Only the file system type is
      // evidence, and only a directory may go on to the restore loop - it has no file content this
      // action could lose. Everything else, including a type that cannot be read, stops the action
      // before a single byte is written.
      let kind = null
      try {
        kind = await pathKind(absolute)
      } catch (error) {
        fail(`${sliceId} 的 ${candidate} 现在读不出来（${reasonOf(current.error)}），也确认不了它是文件还是目录`
          + `（${reasonOf(error)}）；这次没有动工作区`)
      }
      if (kind === 'directory') continue
      fail(`${sliceId} 的 ${candidate} 现在读不出来（${reasonOf(current.error)}）；没法确认退回前的内容还在，这次没有动工作区`)
    }
    const found = await blobIdInTree(gitDir, tree, candidate)
    if (found?.ok !== true) {
      fail(`${sliceId} 的恢复树读不出来（${String(found?.reason ?? '未知原因')}）；这次没有动工作区`)
    }
    if (found.missing === true || typeof found.blob !== 'string' || found.blob === '') missing.push(candidate)
  }
  if (missing.length === 0) return
  fail(`${sliceId} 的恢复树里没有这些文件的退回前内容：${missing.join('、')}；`
    + '写回失败时就再也找不回来，所以这次没有动工作区')
}

/** One sentence about what is already changed on disk, for the "state not recorded" answers. */
function changedSummaryOf(files, p4) {
  const parts = [`文件：${files.length === 0 ? '没有改动需要退回' : files.join('、')}`]
  if (p4.p4Reverted.length > 0) parts.push(`P4 已撤掉：${p4.p4Reverted.join('、')}`)
  if (p4.p4Kept.length > 0) parts.push(`P4 留在 CL 里：${p4.p4Kept.join('、')}`)
  return parts.join('；')
}

/**
 * The shared write-area occupation one revert holds from its first checkpoint to its terminal state.
 *
 * Without a shared authority it stays empty and the revert keeps its old behaviour. With one the
 * occupation is opened atomically by the authority at the register phase under this revert's own
 * authorization, re-checked with its token before the first byte is written, and released only once
 * the write-back, the recovery and the state write are done. An answer that is not a proven grant or
 * release never writes and never releases.
 * @returns the mutable hold state of one revert call
 */
function writerHoldStateOf() {
  return {
    context: null, moduleDir: '', sliceId: '', session: '', requestId: randomUUID(),
    occupation: null, deferred: false, released: false, lost: false, keep: false, problems: []
  }
}

/**
 * Open the shared write-area occupation of this revert, or re-check the one it already holds.
 *
 * The re-check carries the occupation token of the first grant: the authority compares it with its own
 * record inside its critical section, so a bare id, a superseded record, a sealed record or a changed
 * authorization is a refusal and never a new identity.
 * @param options - `{ hold, context, module, slice, moduleDir, sliceId, intent }`; a Slice that was opened
 *   on the formal built-in channel makes the shared authority mandatory, so an installation without it is
 *   refused instead of falling back to the old default
 * @returns a Chinese problem sentence, or '' when this step may go on
 */
async function writerHoldProblemOf({ hold, context, module, slice = null, moduleDir, sliceId, intent, priorOccupation = null }) {
  // Without a shared authority every path keeps its old behaviour, so nothing here may add a requirement
  // the old path never had: the caller is not even resolved. A formal Slice needs the authority and is
  // refused in the authority's own words. A recovery that must verify a previous occupation can never
  // fall back to an authority-less grant either.
  const gate = context?.deliveryWriterGate
  const installed = isPlainObject(gate) && typeof gate.claim === 'function' && typeof gate.release === 'function'
  if (!installed) {
    if (priorOccupation !== null) {
      return '没有安装写区权威（deliveryWriterGate）：不能核对旧占用与旧执行是否已经结束，严格恢复不降级、不重放；已有占用原样保留，不写工作区、不释放'
    }
    return isFormalBuiltinSlice(slice) === true
      ? '没有安装写区权威（deliveryWriterGate）：整段占用不能只凭模块记录放行；已有占用原样保留，不写工作区、不释放'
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
      // A strict recovery's first claim names the previous occupation from its own journal so the shared
      // authority can prove that old execution/processes ended or take the live record over atomically.
      // Later re-checks carry only the new occupation token; the old token is never released here.
      ...(priorOccupation !== null && hold.occupation === null ? { priorOccupation } : {}),
      // The host answers its authorization facts per protocol: a Slice on the old path is judged
      // against the legacy record, never against a start confirmation it does not have.
      protocol: isTeamDelivery(slice) ? 'team-v2' : 'legacy',
      gateRequired: isFormalBuiltinSlice(slice) === true || priorOccupation !== null
    })
  } catch (error) {
    return `宿主写区权威调用失败（${String(error?.message ?? error)}）：状态未知，不写工作区、不释放`
  }
  if (held?.needed !== true) return ''
  if (held.ok !== true || !isPlainObject(held.occupation)) {
    // A re-check that did not grant says nothing about whose record this is any more: nothing is
    // released on it, and the answer names the occupation that stays exactly as the authority left it.
    if (hold.occupation !== null) hold.lost = true
    const why = Array.isArray(held.problems) && held.problems.length > 0 ? held.problems.join('；') : '状态未知'
    return `宿主写区权威没有给这次退回发放排他占用：${why}；已有占用原样保留，不写工作区、不释放`
  }
  hold.context = context
  hold.moduleDir = moduleDir
  hold.sliceId = sliceId
  hold.session = session
  hold.occupation = { occupationId: String(held.occupation.occupationId), version: held.occupation.version }
  return ''
}

/**
 * Release the occupation once the terminal state of this revert is on disk.
 *
 * A release the authority does not confirm keeps the record exactly as it is: the answer then names
 * the occupation that is still held instead of presenting the revert as finished.
 * @param hold - the hold state of this call
 * @returns a Chinese problem sentence, or '' when nothing is left held
 */
async function writerHoldReleaseProblemOf(hold) {
  if (hold === null || hold.occupation === null || hold.released === true) return ''
  // An incident/stop that could not be recorded in module.json keeps the occupation: releasing it would
  // lose the only pointer to who still owns the interrupted write area.
  if (hold.keep === true) {
    const problem = `共享写区占用 ${hold.occupation.occupationId} 因事故记录没有写成而保留（未释放）：先核对现场与逐件档案`
    hold.problems.push(problem)
    return problem
  }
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

/** The answer of a revert whose occupation could not be released: the record stays and is named. */
function withWriterHoldNote(result, hold) {
  if (hold === null || hold.problems.length === 0) return result
  const state = { state: 'held', requestId: hold.requestId, occupation: hold.occupation, problems: [...hold.problems] }
  if (!isPlainObject(result)) return result
  if (typeof result.text !== 'string') return { ...result, writerHold: state }
  return { ...result, text: `${result.text}\n${hold.problems.join('；')}`, writerHold: state }
}

/**
 * Refuse a revert before it writes the work tree when the delivery state moved or a possible writer
 * cannot be proven stopped. Only the trusted host observation is used; the target Slice's own pending
 * check is judged as a blocker here too, and no current-run exemption is ever passed.
 *
 * The shared write-area authority decides admission with an atomic occupation bound to this revert's
 * own authorization, not with a read-only look at its registry: a look cannot keep another module's
 * writer out between the last checkpoint and the reverse apply, so the occupation is opened here (or
 * re-checked with its token) and held by the caller until the write-back, the recovery and the state
 * write are done.
 * @param options - `{ moduleDir, sliceId, expectedState, context, hold }`
 */
async function assertRevertDeliveryWritersStopped({ moduleDir, sliceId, expectedState, context, hold = null }) {
  const live = await readModule(moduleDir)
  const liveSlice = findSlice(live, sliceId)
  const beforeChanges = revertStateChangesOf(expectedState, revertStateOf(live, liveSlice))
  if (beforeChanges.length > 0) {
    fail(`${sliceId} 在这次退回期间${beforeChanges.join('；')}：没有动工作区，重新 status 后再决定`)
  }
  const stop = await writerStopCheckOf({
    module: live, moduleDir, sliceId, hostEvidence: context?.deliveryWriteEvidence,
    now: currentTime(context)
  })
  // The host observation is asynchronous. Re-read the module after it: a submission, a closed module,
  // a new check or another Slice's registration in that window must stop the revert before any write.
  const after = await readModule(moduleDir)
  const afterSlice = findSlice(after, sliceId)
  const afterChanges = revertStateChangesOf(expectedState, revertStateOf(after, afterSlice))
  if (afterChanges.length > 0) {
    fail(`${sliceId} 在核对写者退出期间${afterChanges.join('；')}：没有动工作区，重新 status 后再决定`)
  }
  if (stop.ok !== true) {
    const why = Array.isArray(stop.problems) && stop.problems.length > 0
      ? stop.problems.join('；')
      : '可信宿主没有证明工作区里的写者已经停写'
    fail(`${sliceId} 现在不能退回：候选要用于回退前，必须先确认写者已停（${why}）`
      + `${stop.notCovered ? `；${stop.notCovered}` : ''}。工作区没有动`)
  }
  if (hold === null) return
  const holdProblem = await writerHoldProblemOf({
    hold, context, module: after, slice: afterSlice, moduleDir, sliceId, intent: 'revert'
  })
  if (holdProblem !== '') {
    fail(`${sliceId} 这次退回没有拿到共享写区的排他占用：${holdProblem}。工作区没有动`)
  }
}

/** The exact revert-relevant state: target Slice, its delivery and the module revision. */
function revertStateOf(module, slice) {
  return {
    revision: Number.isInteger(module?.revision) ? module.revision : null,
    closedAt: module?.closedAt ?? null,
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    status: slice?.status ?? null,
    commit: slice?.commit ?? null,
    pendingCheck: slice?.pendingCheck ?? null,
    checks: Array.isArray(slice?.checks)
      ? slice.checks.map((entry) => ({
        n: entry?.n ?? null,
        runId: textOf(entry?.runId),
        commit: textOf(entry?.commit),
        resultPath: textOf(entry?.resultPath),
        resultSha256: textOf(entry?.resultSha256),
        passed: entry?.passed ?? null,
        checkFile: textOf(entry?.checkFile),
        part: entry?.part ?? null
      }))
      : [],
    delivery: deliveryCheckStateOf(module, slice),
    slices: Array.isArray(module?.slices)
      ? module.slices.map((item) => ({ id: textOf(item?.id), status: textOf(item?.status) }))
      : []
  }
}

/** Chinese labels of the revert-relevant facts that moved. */
function revertStateChangesOf(before, after) {
  const left = isPlainObject(before) ? before : {}
  const right = isPlainObject(after) ? after : {}
  const changes = []
  const direct = [
    ['closedAt', '模块结束状态'], ['planGeneration', '计划代次'], ['status', '状态'],
    ['commit', '提交记录'], ['pendingCheck', '待处理检查'], ['checks', '检查记录'], ['slices', '其它片记录']
  ]
  for (const [field, label] of direct) {
    if (JSON.stringify(left[field]) !== JSON.stringify(right[field])) changes.push(`${label}变了`)
  }
  const deliveryChanges = deliveryCheckStateChangesOf(left.delivery, right.delivery)
  if (deliveryChanges.length > 0) changes.push(`${deliveryChanges.join('、')}变了`)
  if (left.revision !== right.revision) {
    changes.push(`模块版本变了（${String(left.revision)} → ${String(right.revision)}）`)
  }
  return changes
}

/**
 * The plan generation the record this write is about to publish may be judged under, or null.
 *
 * A module created by the tool carries no top-level generation until it is re-planned: that is the first
 * generation, exactly as the delivery records count it. A record that cannot be read, or one whose
 * generation is not a positive integer, stays unknown instead of being guessed.
 * @param module - the module document or draft
 * @returns the generation, or null
 */
function recordGenerationOf(module) {
  if (!isPlainObject(module)) return null
  if (module.planGeneration === undefined || module.planGeneration === null) return 1
  return Number.isSafeInteger(module.planGeneration) && module.planGeneration >= 1 ? module.planGeneration : null
}

/**
 * Why this revert may not go on under the independent rollback authorization, or ''.
 *
 * Only an instance that really has the trusted rollback seam is asked; without it nothing changes. The
 * seam is asked with the record this write is about to publish, so an authorization taken back while the
 * revert ran stops the write, and it answers for rollback operations only.
 * @param options - `{ moduleDir, module, slice, sliceId, context, grant }`
 * @returns a Chinese sentence, or '' when this write may still go on
 */
function rollbackGrantProblemFor({ moduleDir, module, slice, sliceId, context, grant }) {
  const judge = context?.deliveryRollbackAuthorization
  if (typeof judge !== 'function') return ''
  if (!isPlainObject(grant)) {
    return `${sliceId} 这次退回没有记下调用者，没法核对独立退回授权；没有动工作区，也没有改模块`
  }
  let state = 'unknown'
  try {
    state = judge({
      caller: grant.caller,
      root: grant.root,
      moduleDir,
      module,
      planGeneration: recordGenerationOf(module),
      sliceId: String(sliceId ?? '').trim(),
      revision: Number.isSafeInteger(module?.revision) ? module.revision : null
    })
  } catch {
    state = 'unknown'
  }
  if (state === 'authorized') return ''
  return `${sliceId} 这次退回没有通过独立退回授权的核对（${state === 'unauthorized' ? '这份授权已经不在' : '状态未知'}）；`
    + '没有动工作区，也没有改模块'
}

/**
 * The project authorization this call may use to revert one V2 Slice, or null when the Slice needs none.
 *
 * A `userQuote` records what the user said; it is never a permission. A Slice that runs the delivery
 * protocol is only taken back while the host can still prove who really calls and that this Slice's
 * project authorization is in force right now, so a grant taken back after the delivery - or an
 * instance that cannot check it at all - stops the call before anything is written. A Slice without the
 * protocol record keeps the old path exactly as it was. The older isolated exercise seam (no controlled
 * adapter installed) keeps its own non-controlled semantics, but a Slice that already fixed the new
 * channel may not be written by an instance that cannot check it.
 * @param options - `{ moduleDir, module, slice, sliceId, context }`
 * @returns the grant `{ problem, grant, gate }` of this call, or null when this Slice needs no check
 * @throws a Chinese message before anything at all is written when this call may not act
 */
async function revertGrantOf({ moduleDir, module, slice, sliceId, context }) {
  if (!isTeamDelivery(slice)) return null
  // An independent rollback authorization carries this revert on its own: the caller identity, the scope
  // and the object version are judged by that one operation - before anything is written, before every
  // command and again right before the state write. An instance without that credential keeps the
  // project-authorization path exactly as it was.
  if (typeof context?.deliveryRollbackAuthorization === 'function') {
    const caller = await leadCallerOf(context)
    if (caller.problem !== null) {
      fail(`${sliceId} 这次退回核不了实际调用者（${caller.problem}）；没有动工作区，也没有改模块`)
    }
    const grant = { caller: caller.caller, root: caller.root }
    const rollbackProblem = rollbackGrantProblemFor({ moduleDir, module, slice, sliceId, context, grant })
    if (rollbackProblem !== '') fail(rollbackProblem)
    // The same independent authorization is asked again inside the module lock, against the record this
    // write is really about to publish and on every retry, so an authorization taken back while the
    // revert ran stops the state write instead of letting an already-approved entrance finish it.
    const assertRollback = (source) => {
      const controlled = isPlainObject(source) && Array.isArray(source.slices)
        ? (source.slices.find((item) => String(item?.id ?? '').trim() === String(sliceId ?? '').trim()) ?? null)
        : null
      if (controlled === null || !isTeamDelivery(controlled)) {
        const error = new Error(`${PREFIX}当前工具实例在锁内的源记录里找不到 ${sliceId} 的交付记录，没法核对这次退回的独立授权`)
        error.code = 'ERR_REVERT_ROLLBACK_GATE'
        throw error
      }
      const problem = rollbackGrantProblemFor({
        moduleDir, module: source, slice: controlled, sliceId, context, grant
      })
      if (problem !== '') {
        const error = new Error(`${PREFIX}${problem}`)
        error.code = 'ERR_REVERT_ROLLBACK_GATE'
        throw error
      }
    }
    return {
      problem: '',
      grant,
      gate: {
        sliceId,
        assertOf: assertRollback,
        optionsOf({ beforeCommit = null, select = null } = {}) {
          return {
            ...(typeof beforeCommit === 'function' ? {
              beforeCommit: async (draft, { original } = {}) => {
                assertRollback(original)
                await beforeCommit(draft, { original })
              }
            } : {}),
            select: (selection = {}) => {
              assertRollback(selection?.original ?? null)
              return typeof select === 'function' ? select(selection) : 0
            }
          }
        }
      }
    }
  }
  if (!formalDeliveryOn(context)) {
    if (deliveryChannelFixedOf(slice)) {
      fail(`${sliceId} 已经按新交付通道开工，但当前工具实例没有安装交付适配：`
        + '没法核对这次调用的实际调用者和项目授权，不能替它退回；没有动工作区，也没有改模块')
    }
    return null
  }
  const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module, slice, context })
  if (businessGrant.problem !== '') {
    fail(`${sliceId} 这次退回没有通过项目授权核对：${businessGrant.problem}；`
      + '用户的原话不能代替当前授权，没有动工作区，也没有改模块')
  }
  if (businessGrant.gate === null) {
    fail(`${sliceId} 这次退回找不到可核对的受控片授权门；没有动工作区，也没有改模块`)
  }
  return businessGrant
}

/**
 * Judge one already-read record against this call's captured grant, synchronously.
 *
 * The judgement itself never awaits: the record is read first and judged immediately, so a grant taken
 * back while an earlier step was running stops the write this call is about to do. A record that no
 * longer carries the controlled Slice is a refusal, never a fallback to the old path.
 * @param options - `{ moduleDir, module, slice, sliceId, context, grant }`; `grant` is the `{ caller, root }`
 *   pair the entrance captured
 * @returns a Chinese sentence, or '' when this write may still go on
 */
function revertGrantProblemFor({ moduleDir, module, slice, sliceId, context, grant }) {
  if (!isPlainObject(slice) || !isTeamDelivery(slice)) {
    return `模块里已经找不到 ${sliceId} 的交付记录，没法确认这次退回的项目授权`
  }
  // The independent rollback credential is this revert's own authorization; without that seam the
  // project authorization is judged exactly as before.
  if (typeof context?.deliveryRollbackAuthorization === 'function') {
    return rollbackGrantProblemFor({ moduleDir, module, slice, sliceId, context, grant })
  }
  return deliveryBusinessWriteProblemOf({ moduleDir, module, slice, context, grant })
}

/**
 * Re-ask this call's project authorization from a freshly read record, right before one write.
 * @param options - `{ moduleDir, sliceId, context, grant }`
 * @returns a Chinese sentence, or '' when this write may still go on
 */
async function revertGrantProblemOf({ moduleDir, sliceId, context, grant }) {
  let fresh
  try {
    fresh = await readModule(moduleDir)
  } catch (error) {
    return `读不出模块状态（${reasonOf(error)}），没法确认这次退回的项目授权`
  }
  const slice = (Array.isArray(fresh?.slices) ? fresh.slices : []).find((item) => item?.id === sliceId) ?? null
  return revertGrantProblemFor({ moduleDir, module: fresh, slice, sliceId, context, grant })
}

/**
 * The per-item P4 results one answer carries, or nothing when this revert never reached the strict path.
 * @param p4 - the result of the P4 step
 * @returns `{ p4Outcomes }` or an empty object
 */
function p4OutcomesOf(p4) {
  if (!Array.isArray(p4?.outcomes)) return {}
  return {
    p4Outcomes: p4.outcomes.map((item) => ({ file: item.rel, outcome: item.outcome, reason: item.reason }))
  }
}

/**
 * The P4 attribution the last check recorded, or null when that record carries none.
 *
 * A revert that drops an open state has to prove that the file is still the one the check attributed:
 * the same depot file, the same original client path, the same action, the same changelist and the
 * same person who really opened it. Without that record there is nothing to compare with, and the
 * strict path refuses instead of un-opening a file it cannot prove.
 * @param source - value from `verifiedRevertSource`
 * @returns the recorded attribution, or null
 */
function recordedP4AttributionOf(source) {
  const record = isPlainObject(source?.record) ? source.record : null
  return isPlainObject(record?.p4?.attribution) ? record.p4.attribution : null
}

/**
 * The frozen View summary of a verified P4 plan result, or null when it carries none.
 *
 * The plan proves the anchors and the whole identity/mappingDigest of the client View; keeping that
 * summary beside the plans lets every later re-read be compared with what the pre-check really proved.
 * @param plan - value returned by `p4RevertPlan` (or stored in the journal)
 * @returns `{ anchors, identity }` or null
 */
function viewSummaryOfPlan(plan) {
  if (!isPlainObject(plan)) return null
  const anchors = isPlainObject(plan.anchors) ? plan.anchors : {}
  const identity = isPlainObject(plan.identity) ? plan.identity : null
  if (identity === null && Object.keys(anchors).length === 0) return null
  return { anchors, identity }
}

/**
 * The strict P4 plan of one revert, asked from the server and from the module at this very moment.
 *
 * The recorded attribution is the complete one the last check wrote down (anchors, identity including its
 * mapping digest, the opened items and the changelist). The baseline opened state only counts when it was
 * bound to the very baseline snapshot this patch is reversed against, under the identity the workspace
 * still declares; anything else stays unknown, and an unknown answer never allows an open state to drop.
 * @param options - `{ moduleDir, workspace, sliceId, source, context, items?, settings?, trusted? }`;
 *   `items` overrides the plan list (used when re-planning the remaining P4 items before one command)
 * @returns the `p4RevertPlan` answer
 */
async function revertP4PlanFor({ moduleDir, workspace, sliceId, source, context = {}, items, settings, trusted }) {
  return p4RevertPlan({
    workspace,
    settings: settings ?? p4Settings(workspace, context?.p4),
    items: items ?? source.changed.map((item) => ({ rel: String(item?.path ?? ''), status: String(item?.status ?? '') })),
    ownershipOf: async (file) => changelistOwnership(await readModule(moduleDir), workspace.name, file, sliceId),
    baselineOf: async (file) => {
      const fresh = await readModule(moduleDir)
      const state = p4BaselineOpenedStateOf(fresh, workspace.name, sliceId, file)
      if (state.known !== true) return state
      // The record only describes this Slice's pre-change state when it was bound to the very baseline
      // snapshot this patch is reversed against, under the identity this workspace still declares.
      // Anything else - a record of another attempt, another snapshot or another identity - stays
      // unknown, and an unknown answer never allows an open state to be dropped.
      const record = p4BaselineRecordOf(fresh, workspace.name, sliceId)
      if (typeof record?.baseCommit !== 'string' || record.baseCommit !== source.base) {
        return { known: false, opened: false }
      }
      const anchors = isPlainObject(record.anchors) ? record.anchors : {}
      const declared = isPlainObject(workspace.p4) ? workspace.p4 : {}
      for (const key of ['client', 'port', 'user', 'charset']) {
        if (textOf(anchors[key]) !== textOf(declared[key])) return { known: false, opened: false }
      }
      return state
    },
    recorded: recordedP4AttributionOf(source),
    trusted: trusted ?? context?.p4Trusted ?? {}
  })
}

/** The module writer of one call: the host/test seam when given, the store otherwise. */
function revertModuleWriterOf(context) {
  return typeof context?.updateModule === 'function' ? context.updateModule : updateModule
}

/**
 * Record the facts of an interrupted strict revert under `slice.revertPartial` and return what happened.
 *
 * This is an incident record, not a completion: the Slice status, candidate, checks and CL ownership of
 * unfinished items stay as they are, and the write is guarded only against a concurrent module change.
 * It is deliberately written without the rollback-completion gate: a revocation or a timeout is exactly
 * when the processed / pending / unknown facts have to survive in `module.json` too.
 * @param options - `{ moduleDir, sliceId, workspace, expectedState, journal, patchPath, changedSinceCheck,
 *   delivery, context, userQuote, journalPath }`
 * @returns `{ updated, problem, partial }`
 */
async function writeStrictRevertPartial({
  moduleDir, sliceId, workspace, expectedState, journal, patchPath, changedSinceCheck, delivery, context, userQuote,
  journalPath
}) {
  const at = currentTime(context)
  const latest = await readModule(moduleDir)
  const latestSlice = findSlice(latest, sliceId)
  const changes = revertStateChangesOf(expectedState, revertStateOf(latest, latestSlice))
  if (changes.length > 0) {
    return { updated: null, problem: `${sliceId} 在这次退回期间${changes.join('；')}`, partial: null }
  }
  const partial = strictRevertPartialOf({
    journal, patchPath, changedSinceCheck, delivery, at, quote: userQuote, journalPath
  })
  const fullItems = journal.items.filter((item) => item.kind === 'p4' && item.outcome === 'full').map((item) => item.rel)
  let updated
  try {
    updated = await revertModuleWriterOf(context)(moduleDir, latest.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      target.revertPartial = partial
      // Only an item that really finished may lose this Slice; every unfinished item keeps its ownership.
      if (fullItems.length > 0) releaseClOwnership(draft, workspace, sliceId, fullItems)
      return null
    })
  } catch (error) {
    return { updated: null, problem: `逐件退回的事实没能写进 module.json：${reasonOf(error)}`, partial }
  }
  return { updated, problem: null, partial }
}

/**
 * Build the `{ ok:false, needsUser:true }` answer of a strict revert that stopped before completion.
 * @param options - `{ sliceId, journal, patchPath, delivery, journalPath, changedSinceCheck, mailProblem?, docWarning? }`
 * @returns the action answer
 */
function strictRevertStopAnswer({
  sliceId, journal, patchPath = null, delivery = null, journalPath = '', changedSinceCheck = [], mailProblem = null,
  docWarning = null
}) {
  const summary = summarizeRevertJournal(journal)
  const partial = strictRevertPartialOf({ journal, patchPath, changedSinceCheck, delivery, at: '', quote: '', journalPath })
  const lines = [strictRevertStopTextOf({ sliceId, journal, patchPath, delivery, journalPath })]
  if (typeof mailProblem === 'string' && mailProblem !== '') {
    lines.push(`补充：${mailProblem}；逐件事实以退回归档为准，先核对现场再继续。`)
  }
  return {
    ok: false,
    needsUser: true,
    action: 'revert',
    sliceId,
    strict: true,
    patchPath: patchPath === null ? null : toSlash(patchPath),
    files: summary.items.map((item) => item.rel),
    changedSinceCheck: [...changedSinceCheck],
    clNumber: partial.clNumber,
    p4Reverted: partial.p4Reverted,
    p4Kept: partial.p4Kept,
    p4Outcomes: partial.p4Outcomes,
    items: summary.items,
    stop: journal.stop ?? null,
    journalPath: toSlash(journalPath),
    text: withDocWarning(lines.join('\n'), docWarning)
  }
}

/**
 * Strict per-item revert of a delivery-protocol Slice: P4 and mixed modules (and any delivery Slice when
 * the trusted per-item port is installed).
 *
 * Reuses the same evidence chain as the ordinary revert (last check record, verified snapshots, rebuilt
 * patch, strict P4 plan/apply) and adds what the ordinary path cannot give: one authorization per item
 * before and after it, a fresh mapping/ownership proof before every P4 command, a deadline checked at
 * every step, and a durable journal that keeps processed / pending / unknown facts across a restart. A
 * missing trusted port, a failed workspace qualification, a revocation, a drift or a timeout stops the
 * remaining work; it never falls back to the ordinary revert and never writes `reverted` with an item
 * still pending or unknown.
 * @param options - `{ context, hold, moduleDir, sliceId, userQuote, current, slice }`; `moduleDir` is
 *   already an absolute path and `current` is the live module document read by the caller
 * @returns the action answer: `{ ok:true }` only when every item is proven done and the module status was
 *   written; otherwise `{ ok:false, needsUser:true, ... }` with the per-item facts
 */
/** Canonical JSON text of a journal value: sorted object keys, undefined omitted (arrays keep order). */
function canonicalJsonOf(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJsonOf(entry === undefined ? null : entry)).join(',')}]`
  }
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonOf(value[key])}`).join(',')}}`
}

/** A lock-time archive baseline mismatch: refuse the write and leave the injected archive untouched. */
function journalRaceError(message) {
  const error = new Error(message)
  error.name = 'RevertJournalRaceError'
  error.code = 'ERR_REVERT_JOURNAL_RACE'
  return error
}

/**
 * Identify the private snapshot store directory the pre-check reads from: an existing ordinary directory
 * inside this module's `.snapshots`, with its resolved real path and file-system dev/inode identity.
 * A missing directory, a link, an escaping real path or an unreadable identity is refused, never guessed.
 * @param options - `{ moduleDir, gitDir }`
 * @returns `{ ok: true, identity }` or `{ ok: false, reason }`
 */
async function snapshotLibraryIdentityOf({ moduleDir, gitDir }) {
  try {
    const info = await lstat(gitDir)
    if (!info.isDirectory()) return { ok: false, reason: '快照库位置不是普通目录' }
    const realModule = await realpath(moduleDir)
    const realSnapshots = await realpath(join(moduleDir, '.snapshots'))
    const realGit = await realpath(gitDir)
    if (!isInside(realSnapshots, realModule) || !isInside(realGit, realSnapshots)) {
      return { ok: false, reason: '快照库的真实目录不在模块私有快照目录内' }
    }
    const stats = await stat(gitDir, { bigint: true })
    if (!stats.isDirectory() || stats.dev === undefined || stats.ino === undefined) {
      return { ok: false, reason: '快照库目录的文件系统身份读不出来' }
    }
    return {
      ok: true,
      identity: { realPath: pathKey(realGit), dev: stats.dev.toString(), ino: stats.ino.toString() }
    }
  } catch (error) {
    return { ok: false, reason: error?.code ?? reasonOf(error) }
  }
}

/** Whether two captured private snapshot-store identities are the very same existing directory. */
function sameSnapshotLibraryIdentityOf(before, after) {
  return before?.realPath === after?.realPath && before?.dev === after?.dev && before?.ino === after?.ino
}

async function strictRevertAction({
  context = {}, hold = null, moduleDir, sliceId, userQuote, current, slice, journalState = null
}) {
  const portState = revertPortOf(context)
  if (portState.problem !== null) fail(`${sliceId}：${portState.problem}`)
  const port = portState.port
  // One shared, read-only judgement decides what an existing archive means: closed is answered as already
  // reverted (never replayed), conflict is refused and left untouched, unsettled is resumed, an effective
  // clean-cancel allows a fresh same-generation pre-check.
  const entryJournal = journalState ?? await revertJournalStateOf({ moduleDir, module: current, slice, sliceId })
  if (entryJournal.state === 'closed') {
    return {
      ok: true, action: 'revert', sliceId, strict: true, alreadyReverted: true, state: 'closed',
      files: Array.isArray(entryJournal.journal?.items) ? entryJournal.journal.items.map((item) => item.rel) : [],
      journalPath: toSlash(entryJournal.journalPath),
      text: `${sliceId} 已经退回并结清（退回归档和已退回终态准确匹配）：不重复写入，也不重放任何命令。`
    }
  }
  if (entryJournal.state === 'conflict') {
    return {
      ok: false, needsUser: true, action: 'revert', sliceId, strict: true, conflict: true, state: 'conflict',
      problems: [...entryJournal.problems],
      text: [
        `${sliceId} 的退回归档和模块状态对不上（冲突）：工作区和 module.json 都没有动，也不会覆盖、删除、迁移或改用普通回退。`,
        ...entryJournal.problems.map((problem) => `  ${problem}`)
      ].join('\n')
    }
  }
  // A journal on disk — including a pure-Git one — may only be continued by the strict path that can prove
  // it. A lost trusted port is a refusal, never a silent fall back to the ordinary revert.
  if (entryJournal.state !== 'absent' && port === null) {
    fail(`${sliceId} 已经有一份逐件退回归档（${entryJournal.state}），但这次调用没有受信逐件授权端口 deliveryRevert：`
      + '不能续办，也不改用普通 P4 或纯 Git 回退；工作区和 module.json 都没有动')
  }
  const areasInfo = workspaceAreasOf(current)
  const hasP4 = areasInfo.hasP4 === true
  const unsupportedArea = areasInfo.kind === 'other'
  const causes = []
  if (hasP4) causes.push('模块里有 P4 工作区')
  if (unsupportedArea) causes.push('模块里有这一版不支持的工作区')
  if (portState.installed) causes.push('已安装受信逐件授权端口')
  if (causes.length > 0 && port === null) {
    fail(`${sliceId} 的退回走严格逐件路径（${causes.join('、')}），但这次调用没有装上受信逐件授权端口 deliveryRevert：`
      + '不能退回，也不改用普通 P4 或纯 Git 回退；工作区和 module.json 都没有动')
  }
  const writeModule = revertModuleWriterOf(context)
  const workspace = workspaceOf(current, slice)
  const sliceArea = areasInfo.areas.find((area) => area.name === slice.workspace) ?? null
  if (sliceArea === null || !['git', 'p4'].includes(sliceArea.vcs)) {
    fail(`${sliceId} 的工作区 ${String(slice.workspace)} 不能归到一个受支持的 Git 或 P4 区：没有动任何文件`)
  }
  const gitDir = snapshotDir(moduleDir, slice.workspace)
  await ensureSnapshotRepo(gitDir)
  const snapshotLibraryBefore = await snapshotLibraryIdentityOf({ moduleDir, gitDir })
  if (!snapshotLibraryBefore.ok) {
    fail(`${sliceId} 的私有快照库目录读不出可信身份（${snapshotLibraryBefore.reason}）：没有动任何文件`)
  }
  const deadline = revertDeadlineOf({
    context,
    timeoutMs: Number.isFinite(context?.revertTimeoutMs) ? context.revertTimeoutMs : null
  })
  // Exact remaining budget (no added 1s/5s). Zero means the whole revert's deadline is reached; the strict
  // write path refuses to spawn on a non-positive remainder. Non-write reads still get a 1ms timeout so
  // they fail fast instead of silently falling back to p4's 120s default.
  const remainingMs = () => {
    const left = deadline.deadlineAt - deadline.nowMs()
    return left > 0 ? Math.floor(left) : 0
  }
  const p4SettingsNow = () => {
    const override = isPlainObject(context?.p4) ? context.p4 : {}
    const own = Number.isFinite(override.timeoutMs) && override.timeoutMs > 0 ? Math.floor(override.timeoutMs) : Infinity
    const left = remainingMs()
    return p4Settings(workspace, { ...override, timeoutMs: Math.max(1, Math.min(own, left > 0 ? left : 1)) })
  }
  const p4TrustedNow = () => ({
    ...(isPlainObject(context?.p4Trusted) ? context.p4Trusted : {}),
    timeoutMs: Math.max(1, remainingMs())
  })
  const rejectAtDeadline = () => {
    if (!revertDeadlineExpired(deadline)) return false
    fail(`${sliceId} 的严格逐件退回在开始前就超过了截止时间：工作区和 module.json 都没有动`)
  }

  // 1. Delivery preconditions, authorization and workspace qualification, all read-only.
  const delivery = await deliveryRevertReady({ slice, sliceId, workspace })
  const revertGrant = await revertGrantOf({ moduleDir, module: current, slice, sliceId, context })
  let areaAssessment = null
  if (hasP4 || unsupportedArea || areasInfo.mixed) {
    areaAssessment = await assessWorkspaceAreasOf({ module: current, context, moduleDir })
    if (areaAssessment.ok !== true) {
      return {
        ok: false,
        needsUser: true,
        action: 'revert',
        sliceId,
        strict: true,
        problems: areaAssessment.problems,
        text: [
          `${sliceId} 的逐区资格核验没有通过：工作区和 module.json 都没有动，也不会按普通回退或纯 Git 放行。`,
          ...areaAssessment.problems.map((problem) => `  ${problem}`)
        ].join('\n')
      }
    }
    const qualified = areaAssessment.areas.find((area) => area.name === slice.workspace)
    if (qualified === undefined || qualified.state !== 'qualified') {
      fail(`${sliceId} 的工作区 ${slice.workspace} 没有通过逐区资格核验：不退回，也不按纯 Git 放行`)
    }
  }
  const source = await verifiedRevertSource({ moduleDir, module: current, slice, gitDir })
  if (source.commit !== delivery.snapshotId) {
    fail(`${sliceId} 要退回的快照（${source.commit}）不是冻结候选的那一份（${delivery.snapshotId}）；没有动任何文件`)
  }
  const base = source.base
  const lastCheck = (Array.isArray(slice.checks) ? slice.checks : []).at(-1) ?? null
  const lastCheckN = Number.isInteger(lastCheck?.n) ? lastCheck.n : (Array.isArray(slice.checks) ? slice.checks.length : null)
  const revertPatchPath = join(sliceDirOf(moduleDir, sliceId), `${sliceId}-revert.patch`)
  const orderedText = source.patchText
  const files = source.changed.map((item) => item.path)
  const itemVcs = sliceArea.vcs
  const itemKind = itemVcs === 'p4' ? 'p4' : 'git'
  const areaDigest = areaAssessment?.digest ?? ''

  const p4PlanOf = (remainingItems = null) => revertP4PlanFor({
    moduleDir, workspace, sliceId, source, context,
    items: remainingItems === null
      ? source.changed.map((item) => ({ rel: String(item?.path ?? ''), status: String(item?.status ?? '') }))
      : remainingItems,
    settings: p4SettingsNow(),
    trusted: p4TrustedNow()
  })
  // The frozen View summary of the P4 pre-check: for a fresh attempt the whole-list plan result, and for a
  // resumed journal the summary stored beside its recorded plans. Every later re-read is compared with it.
  let entranceP4Plan = null
  let journalView = null
  let currentP4View = null
  // Entry baseline: the shared verdict's own parsed archive (not a second bare read) is the comparison
  // basis for every later write. `entryArchive` is a deep copy of the complete archive at entry; the
  // entry state and that complete archive are what the first in-lock write is compared against.
  const entryArchive = entryJournal.state === 'unsettled' || entryJournal.state === 'clean-cancel'
    ? (isPlainObject(entryJournal.journal) ? JSON.parse(JSON.stringify(entryJournal.journal)) : null)
    : null
  if ((entryJournal.state === 'unsettled' || entryJournal.state === 'clean-cancel') && entryArchive === null) {
    fail(`${sliceId} 的退回归档判定为 ${entryJournal.state} 却没有可用的完整档案：没有动工作区和 module.json`)
  }
  const entryState = entryJournal.state
  let lastWrittenJournal = null
  let firstJournalWrite = true
  let journalWriteUnknown = false

  // 2. Resume detection: only an `unsettled` archive is continued; an effective `clean-cancel` archive
  // allows a fresh same-generation pre-check and an `absent` slot starts fresh.
  const journalPath = revertJournalPath(moduleDir, sliceId)
  let journal = null
  let resuming = entryState === 'unsettled'
  if (resuming) {
    const problems = revertJournalProblems({
      journal: entryArchive, sliceId, snapshotId: source.commit, fromCheck: lastCheckN
    })
    const expectedRels = source.changed.map((item) => item.path)
    if (problems.length === 0) {
      const recorded = (Array.isArray(entryArchive.items) ? entryArchive.items : []).map((item) => item.rel)
      if (recorded.length !== expectedRels.length || recorded.some((rel, index) => rel !== expectedRels[index])) {
        problems.push('退回归档里的文件清单和这次检查快照的差异对不上')
      }
      if (entryArchive.base !== base) problems.push('退回归档记的基线快照和这次验证的不一样')
      if (entryArchive.patchSha256 !== createHash('sha256').update(Buffer.from(orderedText, 'latin1')).digest('hex')) {
        problems.push('退回归档记的 patch 摘要和从两个已验证快照重建出来的不一样')
      }
      // The per-area qualification digest is recorded as evidence, but it is not compared for equality on
      // resume: the opened table legitimately changes as items are un-opened, so the live digest moves
      // while the qualification itself stays valid. The fresh `assessWorkspaceAreasOf` above and the
      // per-item `p4RevertPlan` recorded-attribution proofs decide whether this attempt may go on.
    }
    if (problems.length > 0) {
      fail(`${sliceId} 的退回逐件档案不能接着用（${problems.join('；')}）：没有动工作区和 module.json，先核对 ${toSlash(journalPath)}`)
    }
    if (entryArchive.phase === 'completed') {
      fail(`${sliceId} 的退回逐件档案记着已经完成，但模块状态不是已退回：先核对 module.json 和现场，不要重放`)
    }
    journal = JSON.parse(JSON.stringify(entryArchive))
    resuming = true
    journalView = isPlainObject(journal.view) ? viewSummaryOfPlan(journal.view) : null
    currentP4View = journalView
  } else {
    // A fresh attempt: prove the strict P4 plan and what changed after the check before writing anything.
    // A resumed attempt skips the whole-list plan (items already processed are no longer open on the
    // server); each remaining item is re-planned right before its command.
    let p4Plan = null
    if (itemKind === 'p4' && files.length > 0) {
      const plan = await p4PlanOf()
      if (!plan.ok) {
        return {
          ok: false,
          needsUser: true,
          action: 'revert',
          sliceId,
          problems: plan.problems,
          text: [
            `${sliceId} 的 P4 归属预检没过：工作区和 module.json 都没有动，也不改用普通回退。`,
            ...plan.problems.map((problem) => `  ${problem}`)
          ].join('\n')
        }
      }
      p4Plan = plan
      entranceP4Plan = plan
    }
    // What changed in the scope after the check. Those changes are not part of this patch and stay
    // where they are; the user only needs to know about them.
    const scope = Array.isArray(slice.scope) ? slice.scope : []
    const checkPaths = [...new Set([...scope, ...(Array.isArray(lastCheck?.filesTouched) ? lastCheck.filesTouched : [])])]
    const checkOptions = snapshotOptions(workspace, checkPaths)
    const tree = await currentTree({
      gitDir, workTree: workspace.root, sliceId, paths: checkOptions.paths, base,
      ignoreRules: checkOptions.ignoreRules
    })
    const changedSinceCheck = tree === source.tree ? [] : await diffNames(gitDir, source.tree, tree)
    // The journal's creation requestId is this call's internal UUID. A resume keeps it unchanged; every
    // command attempt carries its own occupation requestId inside sendIntent (a different value).
    const createRequestId = randomUUID()
    const planGeneration = recordGenerationOf(current)
    if (!Number.isInteger(planGeneration) || planGeneration < 1) {
      fail(`${sliceId} 的模块没有可读的正整数计划代次（planGeneration）：不能新建可核对的退回归档，没有动工作区和 module.json`)
    }
    journal = newRevertJournal({
      sliceId, fromCheck: lastCheckN, base, snapshotId: source.commit, patchPath: revertPatchPath,
      patchSha256: createHash('sha256').update(Buffer.from(orderedText, 'latin1')).digest('hex'),
      candidateId: delivery.candidateId, policyId: delivery.policyId, clNumber: p4Plan?.clNumber ?? null,
      at: currentTime(context), areaDigest, requestId: createRequestId, planGeneration,
      items: source.changed.map((item) => ({
        rel: item.path, status: item.status, kind: itemKind,
        workspace: slice.workspace, workspaceName: slice.workspace, vcs: itemVcs,
        plan: p4Plan?.plans?.find((entry) => entry.rel === item.path) ?? null
      }))
    })
    journal.changedSinceCheck = changedSinceCheck
    // The View summary the entrance plan was proved under stays with the journal so a crash before the
    // local apply can compare the whole-list re-plan with the very summary the pre-check proved.
    journal.view = p4Plan === null ? null : viewSummaryOfPlan(p4Plan)
    journalView = journal.view
    currentP4View = journalView
  }

  // The state this call must never see moved underneath it: revision, status, checks, candidate, slice list.
  const expectedState = revertStateOf(current, slice)
  const publicItemsOf = () => summarizeRevertJournal(journal).items.map((item) => ({
    rel: item.rel, workspace: item.workspace, workspaceName: item.workspaceName, vcs: item.vcs, kind: item.kind,
    status: item.status, state: item.state, outcome: item.outcome
  }))
  const baseRequestOf = async () => {
    let live = null
    let liveSlice = null
    try {
      live = await readModule(moduleDir)
      liveSlice = findSlice(live, sliceId)
    } catch {
      live = null
    }
    return {
      moduleDir,
      module: live ?? current,
      slice: liveSlice ?? slice,
      sliceId,
      planGeneration: recordGenerationOf(live ?? current),
      revision: Number.isInteger(live?.revision) ? live.revision : current.revision,
      caller: revertGrant?.grant?.caller ?? null,
      root: revertGrant?.grant?.root ?? null,
      deadlineAt: deadline.deadlineAt,
      signal: context?.exec?.signal ?? null
    }
  }
  // Every journal write is serialised by the shared module directory lock. Inside the lock the ACTUAL
  // module and Slice are read again and the fixed active slot is judged by the shared classifier:
  // - first write: only `still absent` (fresh), the very same complete clean-cancel archive the entry saw,
  //   or (resume) the very same complete entry archive may be replaced;
  // - every later write: only the exact complete archive this call last wrote successfully may be updated;
  // - the in-memory baseline is updated only after a successful write; after any failure/unknown result no
  //   further in-memory write is attempted.
  // Nothing inside this critical section waits for a P4 subprocess or nests updateModule.
  const persistJournal = async () => {
    if (journalWriteUnknown === true) {
      throw journalRaceError(`${PREFIX}${sliceId} 上一次退回归档写入结果未知：禁止用旧内存基准继续写，先核对现场`)
    }
    journal.updatedAt = currentTime(context)
    const snapshot = JSON.parse(JSON.stringify(journal))
    try {
      await withDirectoryLock(moduleDir, async () => {
        let liveModule = null
        let liveSlice = null
        try {
          liveModule = await readModule(moduleDir)
          liveSlice = findSlice(liveModule, sliceId)
        } catch (error) {
          throw journalRaceError(`${PREFIX}${sliceId} 在写入档案前读不出实际模块/片（${reasonOf(error)}）：拒绝覆盖，先核对现场`)
        }
        const verdict = await revertJournalStateOf({ moduleDir, module: liveModule, slice: liveSlice, sliceId })
        if (firstJournalWrite === true) {
          if (entryState === 'absent') {
            if (verdict.state !== 'absent') {
              throw journalRaceError(`${PREFIX}${sliceId} 在入口之后、首次写入之前出现了退回归档（${verdict.state}）：不改它，拒绝覆盖，先核对现场`)
            }
          } else if (entryState === 'clean-cancel') {
            if (verdict.state !== 'clean-cancel' || canonicalJsonOf(verdict.journal) !== canonicalJsonOf(entryArchive)) {
              throw journalRaceError(`${PREFIX}${sliceId} 入口看到的干净取消档案已被推进/替换/损坏（现在 ${verdict.state}）：拒绝覆盖，先核对现场`)
            }
          } else {
            // resume: the first write may only update the exact complete archive the entry judged unsettled.
            if (verdict.state !== 'unsettled' || canonicalJsonOf(verdict.journal) !== canonicalJsonOf(entryArchive)) {
              throw journalRaceError(`${PREFIX}${sliceId} 续办入口之后档案已被推进/替换/损坏（现在 ${verdict.state}）：不改它，拒绝覆盖，先核对现场`)
            }
          }
        } else {
          if (!isPlainObject(verdict.journal)
            || canonicalJsonOf(verdict.journal) !== canonicalJsonOf(lastWrittenJournal)) {
            throw journalRaceError(`${PREFIX}${sliceId} 的退回归档在两次写入之间被并发推进/替换/损坏（现在 ${verdict.state}）：不改它，拒绝覆盖，先核对现场`)
          }
          if (verdict.state !== 'unsettled' && verdict.state !== 'closed') {
            throw journalRaceError(`${PREFIX}${sliceId} 的退回归档当前判定为 ${verdict.state}，不能继续写：先核对现场`)
          }
        }
        if (firstJournalWrite === true) {
          // The archive comparison alone is not enough: a close/cleanup or replan can have moved the module
          // (closedAt, revision, generation, Slice state) or swapped/moved the private snapshot store after
          // the pre-check that this call's plan came from. Refuse before any archive/patch write or byte.
          const movedSinceEntry = revertStateChangesOf(expectedState, revertStateOf(liveModule, liveSlice))
          if (movedSinceEntry.length > 0) {
            throw journalRaceError(`${PREFIX}${sliceId} 在入口之后模块状态已经变化（${movedSinceEntry.join('；')}）：`
              + '不用旧预检继续写退回归档，拒绝写入，先核对现场')
          }
          const snapshotLibraryNow = await snapshotLibraryIdentityOf({ moduleDir, gitDir })
          if (!snapshotLibraryNow.ok
            || !sameSnapshotLibraryIdentityOf(snapshotLibraryBefore.identity, snapshotLibraryNow.identity)) {
            throw journalRaceError(`${PREFIX}${sliceId} 的私有快照库目录在预检之后已缺失、被替换或无法确认`
              + `（${snapshotLibraryNow.ok ? '目录身份不符' : snapshotLibraryNow.reason}）：`
              + '不用旧预检继续写退回归档，拒绝写入，先核对现场')
          }
        }
        await writeRevertJournal({ moduleDir, sliceId, journal: snapshot })
        // Only a successful write becomes the in-memory comparison baseline.
        lastWrittenJournal = JSON.parse(JSON.stringify(snapshot))
        firstJournalWrite = false
      })
    } catch (error) {
      journalWriteUnknown = true
      throw error
    }
  }
  // Acquire the shared write-area occupation for the whole transaction BEFORE any side-effectful recovery
  // write and before any P4 View/plan read-back. A strict recovery's first claim uses a fresh
  // hold.requestId, occupation:null and priorOccupation from its own archive: the shared authority proves
  // the old operation and its processes ended (or takes the live record over atomically) and only then
  // may this call continue; the old token is never released or re-used. An unsettled sendIntent whose
  // occupation triple or trusted authority is missing stops here - no plain-claim fallback, no blind retry.
  journal.stop = null
  if (hold !== null && hold.occupation === null) {
    const freshHold = await readModule(moduleDir)
    const gateInstalled = isPlainObject(context?.deliveryWriterGate)
      && typeof context.deliveryWriterGate.claim === 'function'
      && typeof context.deliveryWriterGate.release === 'function'
    const unsettledIntent = isPlainObject(journal.sendIntent)
    const tripleOf = (source) => {
      if (!isPlainObject(source)) return null
      const occupationId = textOf(source.occupationId)
      const oldRequestId = textOf(source.requestId)
      const version = source.version
      return occupationId !== '' && oldRequestId !== '' && Number.isInteger(version) && version > 0
        ? { occupationId, requestId: oldRequestId, version } : null
    }
    let priorOccupation = null
    if (resuming) {
      if (unsettledIntent) {
        priorOccupation = tripleOf(journal.sendIntent)
        if (priorOccupation === null || !gateInstalled) {
          fail(`${sliceId} 的退回归档有未结的发令意图（sendIntent），但${priorOccupation === null ? '旧占用三元组 occupationId/requestId/version 不完整' : '这次调用没有安装受信写区权威 deliveryWriterGate'}：`
            + '不能核对旧操作及子进程是否已经结束，不继续、不重放、也不回落到普通占用；工作区没有动')
        }
      } else {
        priorOccupation = tripleOf(journal.hold)
        const acted = Array.isArray(journal.items) && journal.items.some((item) => (item?.attempts ?? 0) > 0 || item?.commandSent === true
          || item?.state !== 'pending' || item?.local !== 'pending'
          || (item?.outcome !== null && item?.outcome !== undefined))
        if (gateInstalled && priorOccupation === null && acted) {
          fail(`${sliceId} 的退回归档记着已经有尝试或本地写入，但没有可核对的旧占用（occupationId/requestId/version）：`
            + '不能证明旧执行与旧进程已经结束，不继续、不重放、也不降级为普通占用；工作区没有动')
        }
        if (priorOccupation !== null && !gateInstalled) {
          fail(`${sliceId} 的退回归档记着旧占用，但这次调用没有安装写区权威（deliveryWriterGate）：`
            + '不能核对旧占用与旧执行是否已经结束，不继续、不重放；工作区没有动')
        }
      }
    }
    const holdProblem = await writerHoldProblemOf({
      hold, context, module: freshHold, slice: findSlice(freshHold, sliceId), moduleDir, sliceId, intent: 'revert',
      priorOccupation
    })
    if (holdProblem !== '') {
      fail(`${sliceId} 这次退回没有拿到共享写区的排他占用：${holdProblem}。工作区没有动`)
    }
    if (hold.occupation !== null) {
      // Link the new occupation into the journal before the first side-effectful write/resume; a later
      // recovery can then prove/continue this hold chain. No old token is released here.
      journal.hold = {
        occupationId: hold.occupation.occupationId,
        requestId: hold.requestId,
        version: hold.occupation.version
      }
    }
  }
  // Internal clean cancel: ONLY from a fresh restoreNow after the prepared journal was written successfully,
  // after the final module read, and before applyReverse, when the explicit AbortSignal is aborted. It is a
  // closure, not an exported helper: it uses the creating call's requestId, the real still-held occupation,
  // and the fact that this call never entered the reverse write and never established a send intent. A
  // no-gate pilot can never receive a clean-cancel proof. Any failure leaves the original archive and falls
  // through to the incident refusal (partial + revertPartial), never stamps an earlier call clean.
  const attemptCleanCancel = async ({ finalModule, finalSlice, reason }) => {
    if (resuming || entryState === 'unsettled') return { ok: false, reason: '续办不能改成干净取消' }
    if (hold === null || !isPlainObject(hold.occupation) || hold.released === true || hold.lost === true) {
      return { ok: false, reason: '没有仍持有的真实占用，不能颁干净取消证明' }
    }
    const linkedHold = isPlainObject(journal.hold) ? journal.hold : null
    if (linkedHold === null || String(linkedHold.requestId ?? '') !== String(hold.requestId ?? '')
      || String(linkedHold.occupationId ?? '') !== String(hold.occupation.occupationId ?? '')) {
      return { ok: false, reason: '当前占用不是这份档案创建时关联的真实占用，不能颁干净取消证明' }
    }
    if (firstJournalWrite === true || lastWrittenJournal === null || journal.phase !== 'prepared'
      || journal.sendIntent !== null || journal.stop !== null) {
      return { ok: false, reason: '尚未成功写 prepared，或档案已有意图/停止/不是全初态，不能干净取消' }
    }
    if (canonicalJsonOf(journal) !== canonicalJsonOf(lastWrittenJournal)) {
      return { ok: false, reason: '内存档案和上次成功写入不一致，不能干净取消' }
    }
    const preProblem = cleanCancelInputProblemOf(journal, finalSlice)
    if (preProblem !== '') return { ok: false, reason: preProblem }
    // The occupation must still be valid before the cancel is written (authority call outside the lock).
    const holdProblem = await writerHoldProblemOf({
      hold, context, module: finalModule, slice: finalSlice, moduleDir, sliceId, intent: 'revert'
    })
    if (holdProblem !== '') return { ok: false, reason: `占用最后复核没过：${holdProblem}` }
    let outcome = { ok: false, reason: '锁内复核没有通过' }
    try {
      await withDirectoryLock(moduleDir, async () => {
        const liveModule = await readModule(moduleDir)
        const liveSlice = findSlice(liveModule, sliceId)
        if (liveModule.revision !== finalModule.revision
          || revertStateChangesOf(expectedState, revertStateOf(liveModule, liveSlice)).length > 0) {
          outcome = { ok: false, reason: '锁内复核：模块或片已经变了' }
          return
        }
        const verdict = await revertJournalStateOf({ moduleDir, module: liveModule, slice: liveSlice, sliceId })
        if (verdict.state !== 'unsettled' || !isPlainObject(verdict.journal)
          || canonicalJsonOf(verdict.journal) !== canonicalJsonOf(lastWrittenJournal)
          || String(verdict.journal.requestId ?? '') !== String(journal.requestId ?? '')) {
          outcome = { ok: false, reason: `锁内复核：原退回归档已不是本次刚写的 prepared 版本（现在 ${verdict.state}）` }
          return
        }
        if (verdict.journal.phase !== 'prepared' || verdict.journal.stop !== null
          || verdict.journal.sendIntent !== null) {
          outcome = { ok: false, reason: '锁内复核：档案阶段/停止/意图已变化，不能改成取消' }
          return
        }
        const problem = cleanCancelInputProblemOf(verdict.journal, liveSlice)
        if (problem !== '') { outcome = { ok: false, reason: problem }; return }
        const at = currentTime(context)
        verdict.journal.phase = 'clean-cancel'
        verdict.journal.cleanCancel = {
          requestId: String(journal.requestId), verified: true, wrote: false, sent: false, at, reason
        }
        verdict.journal.updatedAt = at
        await writeRevertJournal({ moduleDir, sliceId, journal: verdict.journal })
        journal.phase = 'clean-cancel'
        journal.cleanCancel = { ...verdict.journal.cleanCancel }
        journal.updatedAt = at
        lastWrittenJournal = JSON.parse(JSON.stringify(verdict.journal))
        outcome = { ok: true, at }
      })
    } catch (error) {
      journalWriteUnknown = true
      if (hold !== null) hold.keep = true
      return { ok: false, reason: `干净取消写入失败/结果未知：${reasonOf(error)}` }
    }
    return outcome
  }
  const deadlineProblem = () => (revertDeadlineExpired(deadline) ? '整体截止时间已到' : null)
  // A stop discovered before the first byte of the work tree: keep the per-item facts as an incident
  // (partial), never as a completed revert, and leave every work-tree byte untouched.
  const stopBeforeWrite = async (kind, reason) => {
    journal.phase = 'partial'
    journal.stop = {
      kind: ['revoked', 'changed', 'timeout', 'unknown'].includes(kind) ? kind : 'unknown',
      reason,
      at: currentTime(context)
    }
    await persistJournal()
    // The first archive write passed the race gate; now the fixed recovery patch may be published.
    if (files.length > 0) await writeTextAtomic(revertPatchPath, orderedText, 'latin1')
    return { stopped: true }
  }

  // The caller's own proof that this action may still write at all, asked before every command and write.
  const checkState = async () => {
    if (deadlineProblem() !== null) return { ok: false, kind: 'timeout', reason: '整体截止时间已到' }
    const live = await readModule(moduleDir)
    const liveSlice = findSlice(live, sliceId)
    const changes = revertStateChangesOf(expectedState, revertStateOf(live, liveSlice))
    if (changes.length > 0) {
      return { ok: false, kind: 'changed', reason: `${sliceId} 在这次退回期间${changes.join('；')}` }
    }
    if (revertGrant !== null) {
      const problem = await revertGrantProblemOf({ moduleDir, sliceId, context, grant: revertGrant.grant })
      if (problem !== '') return { ok: false, kind: 'revoked', reason: problem }
    }
    if (hold !== null && hold.occupation !== null) {
      const holdProblem = await writerHoldProblemOf({
        hold, context, module: live, slice: liveSlice, moduleDir, sliceId, intent: 'revert'
      })
      if (holdProblem !== '') {
        return { ok: false, kind: 'changed', reason: `共享写区占用的复核没过：${holdProblem}` }
      }
    }
    const stop = await writerStopCheckOf({
      module: live, moduleDir, sliceId, hostEvidence: context?.deliveryWriteEvidence, now: currentTime(context)
    })
    if (stop.ok !== true) {
      const why = Array.isArray(stop.problems) && stop.problems.length > 0
        ? stop.problems.join('；')
        : '可信宿主没有证明工作区里的写者已经停写'
      return { ok: false, kind: 'changed', reason: `不能证明写者已经停写：${why}` }
    }
    // The host observation is asynchronous; re-read so a module change in that window still stops the write.
    const after = await readModule(moduleDir)
    const afterSlice = findSlice(after, sliceId)
    const afterChanges = revertStateChangesOf(expectedState, revertStateOf(after, afterSlice))
    if (afterChanges.length > 0) {
      return { ok: false, kind: 'changed', reason: `${sliceId} 在核对写者退出期间${afterChanges.join('；')}` }
    }
    return { ok: true }
  }

  if (resuming && journal.phase !== 'prepared') {
    // The local write already happened on the previous attempt. It must be fully at the baseline before
    // any command is continued; an item whose local content is not proven is never treated as finished.
    const localAfter = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: files })
    const byRel = new Map(localAfter.items.map((entry) => [entry.rel, entry]))
    let localProblem = null
    for (const item of journal.items) {
      const evidence = byRel.get(item.rel) ?? null
      if (item.local === 'restored' && evidence?.matches === true) continue
      if (evidence?.matches === true) {
        item.local = 'restored'
        item.after = { ...(isPlainObject(item.after) ? item.after : {}), local: evidence }
        continue
      }
      localProblem = `${item.rel} 的本地内容和退回后的基线对不上`
      if (item.state !== 'processed') {
        item.state = 'unknown'
        item.reason = `重启核对：${localProblem}`
      }
      break
    }
    if (localProblem !== null) {
      journal.phase = 'partial'
      journal.stop = { kind: 'unknown', reason: `重启核对本地内容失败：${localProblem}`, at: currentTime(context) }
      await persistJournal()
      const written = await writeStrictRevertPartial({
        moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], delivery, context, userQuote, journalPath
      })
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], mailProblem: written.problem,
        docWarning: written.updated?.docWarning ?? null
      })
    }
  }

  // 3. Entrance authorization for every item, then the single local reverse apply when it is still owed.
  let needLocalApply = !resuming || journal.phase === 'prepared'
  if (resuming && journal.phase === 'prepared') {
    // A crash can happen before, during or right after the single reverse apply. The files decide which:
    // all still at the check snapshot => apply now; all already at the baseline => treat as applied.
    const atCheck = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: source.commit, paths: files })
    const atBaseline = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: files })
    const checkOk = new Map(atCheck.items.map((entry) => [entry.rel, entry.matches === true]))
    const baseOk = new Map(atBaseline.items.map((entry) => [entry.rel, entry.matches === true]))
    const allCheck = files.every((rel) => checkOk.get(rel) === true)
    const allBase = files.every((rel) => baseOk.get(rel) === true)
    if (allBase) {
      needLocalApply = false
      for (const item of journal.items) {
        item.local = 'restored'
      }
      journal.phase = 'local-applied'
      await persistJournal()
    } else if (!allCheck) {
      // Mixed or foreign content: a single reverse apply could clobber a file of its own. Stop, keep the
      // per-item facts and let the user decide after looking at the scene.
      for (const item of journal.items) {
        if (baseOk.get(item.rel) === true) item.local = 'restored'
        else if (checkOk.get(item.rel) === true) item.local = 'pending'
        else {
          item.local = 'unknown'
          item.state = 'unknown'
          item.reason = '重启核对：这一项既不是检查快照的内容，也不是基线内容'
        }
      }
      journal.phase = 'partial'
      journal.stop = { kind: 'changed', reason: '重启核对：本地内容一半已还原一半未还原，不能安全重放', at: currentTime(context) }
      await persistJournal()
      const written = await writeStrictRevertPartial({
        moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], delivery, context, userQuote, journalPath
      })
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], mailProblem: written.problem,
        docWarning: written.updated?.docWarning ?? null
      })
    }
  }

  // The opaque per-item grants of this call stay in memory only; the journal on disk never carries them.
  let entranceAuthorizations = new Map()
  if (port !== null) {
    rejectAtDeadline()
    const entrance = await authorizeRevertEntrance({
      port, baseRequestOf, items: publicItemsOf(), deadline
    })
    if (!entrance.ok) {
      if (resuming) {
        journal.stop = { kind: entrance.kind, reason: entrance.reason, at: currentTime(context) }
        await persistJournal()
        return strictRevertStopAnswer({
          sliceId, journal, patchPath: revertPatchPath, delivery, journalPath,
          changedSinceCheck: journal.changedSinceCheck ?? []
        })
      }
      return {
        ok: false,
        needsUser: true,
        action: 'revert',
        sliceId,
        strict: true,
        stop: { kind: entrance.kind, reason: entrance.reason },
        text: `${sliceId} 的严格逐件退回在入口就没有拿到受信授权：${entrance.reason}；`
          + '工作区和 module.json 都没有动，没有发任何命令，也没有改用普通回退。'
      }
    }
    entranceAuthorizations = entrance.authorizations
  }

  let changedSinceCheck = Array.isArray(journal.changedSinceCheck) ? journal.changedSinceCheck : []
  let checkPatchDir = null
  const restoreNowBody = async () => {
    // 4. Everything read-only is proven; the reverse apply is the first byte of the user's work tree.
    const beforeState = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: source.commit, paths: files })
    if (beforeState.ok !== true) {
      return {
        conflict: true,
        text: [
          `退回会和之后的改动冲突，工作区没有动，${sliceId} 也还是原来的状态。`,
          ...beforeState.problems.map((problem) => `  ${problem}`),
          '可以自己处理完这些改动后再调用 revert，或者这次不退回；要不要继续由你决定。'
        ].join('\n')
      }
    }
    // Every pre-persist check uses this call's private temporary patch. The fixed recovery patch at
    // revertPatchPath is published only after the first persistJournal race gate has passed.
    checkPatchDir = await mkdtemp(join(tmpdir(), 'v21-revert-check-'))
    const checkPatchPath = join(checkPatchDir, 'revert.patch')
    await writeTextAtomic(checkPatchPath, orderedText, 'latin1')
    const patchCheck = await applyCheckReverse(workspace.root, checkPatchPath)
    if (!patchCheck.ok) {
      const conflicts = conflictLinesOf(patchCheck.output)
      const owners = await otherPatchOwners(moduleDir, current, sliceId, files)
      const lines = [`退回会和之后的改动冲突，工作区没有动，${sliceId} 也还是原来的状态。`]
      if (conflicts.length > 0) lines.push('冲突位置：', ...conflicts.map((line) => `  ${line}`))
      if (owners.length > 0) {
        lines.push(`同一个模块里这些 Slice 的 patch 也改过这些文件：${
          owners.map((owner) => `${owner.id}（${statusText(owner.status)}）${owner.files.join('、')}`).join('；')
        }。`)
      }
      lines.push('可以自己处理完这些冲突后再调用 revert，或者这次不退回；要不要继续由你决定。')
      return { conflict: true, conflicts, otherSlices: owners, text: lines.join('\n') }
    }
    const restoreOptions = restoreSnapshotOptions(workspace, files)
    const restorePathsList = restoreOptions.paths
    const restoreTree = await currentTree({
      gitDir, workTree: workspace.root, sliceId, paths: restorePathsList, base,
      ignoreRules: restoreOptions.ignoreRules, literalPaths: restoreOptions.literalPaths,
      exactFilesOnly: restoreOptions.exactFilesOnly
    })
    await assertRestoreBasis({
      gitDir, root: workspace.root, sliceId, tree: restoreTree, paths: restorePathsList,
      read: typeof context?.readWorkTreeFile === 'function' ? context.readWorkTreeFile : readWorkTreeFile
    })
    if (hold !== null) {
      const fresh = await readModule(moduleDir)
      const holdProblem = await writerHoldProblemOf({
        hold, context, module: fresh, slice: findSlice(fresh, sliceId), moduleDir, sliceId, intent: 'revert'
      })
      if (holdProblem !== '') {
        return stopBeforeWrite('changed', `${sliceId} 这次退回没有拿到共享写区的排他占用：${holdProblem}。工作区没有动`)
      }
    }
    const gate = await checkState()
    if (!gate.ok) {
      return stopBeforeWrite(gate.kind ?? 'changed', `${sliceId} 在写入工作区前复核没过：${gate.reason}；工作区没有动`)
    }
    if (port !== null) {
      const publicItems = publicItemsOf()
      for (const item of journal.items) {
        if (revertDeadlineExpired(deadline)) {
          return stopBeforeWrite('timeout', '写入工作区前到达截止时间；工作区没有动')
        }
        const prior = entranceAuthorizations.get(item.rel) ?? null
        const answer = await authorizeRevertPhase({
          port, phase: 'before-write', item: publicItems.find((entry) => entry.rel === item.rel) ?? null,
          items: publicItems, baseRequestOf, authorization: prior, deadline, signal: context?.exec?.signal ?? null
        })
        if (!answer.ok) {
          return stopBeforeWrite(answer.kind, answer.reason)
        }
        entranceAuthorizations.set(item.rel, answer.authorization ?? prior)
      }
    }
    // The per-item before-write authorization above was a series of asynchronous waits after the
    // pre-check. Nothing has been written yet: prove the whole original list again against the plan and
    // the frozen View summary the pre-check proved, so a P4 fact or a mapping that moved during those
    // waits stops this revert before the first byte of the work tree.
    if (itemKind === 'p4' && files.length > 0) {
      if (context?.exec?.signal?.aborted === true) {
        return stopBeforeWrite('revoked', '写入工作区前这次调用已被取消（signal 已中止）；工作区没有动')
      }
      if (revertDeadlineExpired(deadline)) {
        return stopBeforeWrite('timeout', '写入工作区前到达截止时间；工作区没有动')
      }
      const expectedPlans = resuming
        ? journal.items.map((item) => item.plan)
        : (Array.isArray(entranceP4Plan?.plans) ? entranceP4Plan.plans : [])
      const frozenView = resuming ? journalView : viewSummaryOfPlan(entranceP4Plan)
      if (expectedPlans.length === 0 || expectedPlans.some((entry) => !isPlainObject(entry))
        || frozenView === null || !isPlainObject(frozenView.identity)) {
        return stopBeforeWrite('changed', '写入工作区前没有可比较的整批 P4 预检计划或冻结 View 摘要；工作区没有动')
      }
      const again = await p4PlanOf()
      if (again === null || again?.ok !== true) {
        return stopBeforeWrite('changed',
          `写入工作区前用原清单重做整批 P4 预检没过：${(again?.problems ?? ['原因不明']).join('；')}；工作区没有动`)
      }
      const drift = [
        ...compareRevertPlans(expectedPlans, again.plans),
        ...compareP4Views(frozenView, viewSummaryOfPlan(again) ?? { anchors: {}, identity: null })
      ]
      if (drift.length > 0) {
        return stopBeforeWrite('changed',
          `写入工作区前用原清单重做整批 P4 计划发现变化：${drift.join('；')}；工作区没有动`)
      }
      currentP4View = viewSummaryOfPlan(again)
    }
    // The re-plan above was one more asynchronous read. Right before the first byte of the work tree the
    // module, the stopped writers and the held occupation (with its token) are proved once more, then the
    // journal is made durable. After the last asynchronous read, cancellation, the deadline, the module
    // state and the independent authorization are checked synchronously: no await runs before the apply.
    const gateAgain = await checkState()
    if (!gateAgain.ok) {
      return stopBeforeWrite(gateAgain.kind ?? 'changed',
        `${sliceId} 在写入工作区前复核没过：${gateAgain.reason}；工作区没有动`)
    }
    // The journal is durable before the first byte of the work tree; a crash after this line can resume.
    journal.phase = 'prepared'
    journal.stop = null
    await persistJournal()
    // First archive write passed the in-lock module/snapshot-store gate: now publish the fixed patch.
    if (files.length > 0) await writeTextAtomic(revertPatchPath, orderedText, 'latin1')
    const finalModule = await readModule(moduleDir)
    const finalSlice = findSlice(finalModule, sliceId)
    const finalChanges = revertStateChangesOf(expectedState, revertStateOf(finalModule, finalSlice))
    if (finalChanges.length > 0) {
      return stopBeforeWrite('changed', `${sliceId} 在写入工作区前${finalChanges.join('；')}；工作区没有动`)
    }
    if (context?.exec?.signal?.aborted === true) {
      // Explicit AbortSignal branch: ONLY here (fresh restoreNow, after the prepared journal write and the
      // final module read, before applyReverse) may this same call record a clean cancel. If anything
      // fails, keep the original archive and fall through to the incident refusal (partial + revertPartial).
      if (resuming !== true && entryState !== 'unsettled') {
        const cancelled = await attemptCleanCancel({
          finalModule, finalSlice,
          reason: '写入工作区前这次调用已被取消（signal 已中止）；尚未进入反向写、没有发令意图'
        })
        if (cancelled.ok === true) return { cancelled: true }
      }
      return stopBeforeWrite('revoked', '写入工作区前这次调用已被取消（signal 已中止）；工作区没有动')
    }
    if (revertDeadlineExpired(deadline)) {
      return stopBeforeWrite('timeout', '写入工作区前到达截止时间；工作区没有动')
    }
    if (revertGrant !== null) {
      const problem = revertGrantProblemFor({
        moduleDir, module: finalModule, slice: finalSlice, sliceId, context, grant: revertGrant.grant
      })
      if (problem !== '') {
        return stopBeforeWrite('revoked', `写入工作区前授权复核没过：${problem}；工作区没有动`)
      }
    }
    try {
      await applyReverse(workspace.root, revertPatchPath, {
        gitDir, tree: restoreTree, baseline: base, paths: restorePathsList, p4: workspace.vcs === 'p4'
      })
    } catch (error) {
      // The reverse apply failed; verify what is on disk now and keep the facts instead of guessing.
      const after = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: files })
      const byRel = new Map(after.items.map((entry) => [entry.rel, entry]))
      for (const item of journal.items) {
        const evidence = byRel.get(item.rel)
        if (evidence?.matches === true) {
          item.local = 'restored'
          item.after = { ...(isPlainObject(item.after) ? item.after : {}), local: evidence }
        } else {
          item.local = 'unknown'
          if (item.state !== 'processed') {
            item.state = 'unknown'
            item.reason = `退回写入中断：${reasonOf(error)}`
          }
        }
      }
      journal.phase = 'partial'
      journal.stop = { kind: 'unknown', reason: `退回写入中断：${reasonOf(error)}`, at: currentTime(context) }
      await persistJournal()
      return { failed: reasonOf(error) }
    }
    const afterLocal = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: files })
    const afterByRel = new Map(afterLocal.items.map((entry) => [entry.rel, entry]))
    const beforeByRel = new Map(beforeState.items.map((entry) => [entry.rel, entry]))
    const localProblems = []
    for (const item of journal.items) {
      const evidence = afterByRel.get(item.rel) ?? null
      item.before = {
        local: beforeByRel.get(item.rel) ?? null
      }
      if (evidence?.matches === true) {
        item.local = 'restored'
        item.after = { ...(isPlainObject(item.after) ? item.after : {}), local: evidence }
      } else {
        item.local = 'unknown'
        if (item.state !== 'processed') {
          item.state = 'unknown'
          item.reason = `本地还原后核对失败：${evidence?.error ?? '基线和快照对不上'}`
        }
        localProblems.push(item.rel)
      }
    }
    journal.phase = 'local-applied'
    await persistJournal()
    return { localProblems }
  }
  const restoreNow = async () => {
    try {
      return await restoreNowBody()
    } finally {
      if (checkPatchDir !== null) await rm(checkPatchDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  if (files.length === 0) {
    // The verified tree difference is empty: there is no local byte to restore and no item to run.
    journal.phase = 'local-applied'
    journal.stop = null
    await persistJournal()
  } else if (needLocalApply) {
    const local = await restoreNow()
    if (local.conflict === true) {
      return {
        ok: false,
        needsUser: true,
        action: 'revert',
        sliceId,
        strict: true,
        conflicts: local.conflicts,
        otherSlices: local.otherSlices,
        text: local.text
      }
    }
    if (local.cancelled === true) {
      return {
        ok: false, needsUser: true, action: 'revert', sliceId, strict: true,
        cancelled: true, cleanCancel: true, state: 'clean-cancel', journalPath: toSlash(journalPath),
        text: `${sliceId} 的退回在写入工作区前被取消：还没有进入反向写、没有发令意图；已按干净取消记入逐件档案（phase clean-cancel）。`
          + '工作区和 module.json 都没有动。之后同代重新检查并取得新的独立授权后，可以重新预检并退回。'
      }
    }
    if (local.stopped === true) {
      // A stop after the journal became durable keeps the incident as `revertPartial` too: the work tree
      // has not been touched, every item is still pending, and the Slice keeps its checked state.
      const written = await writeStrictRevertPartial({
        moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], delivery, context, userQuote, journalPath
      })
      if (written.problem !== null && written.problem !== undefined && hold !== null) hold.keep = true
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], mailProblem: written.problem,
        docWarning: written.updated?.docWarning ?? null
      })
    }
    if (local.failed !== undefined) {
      const written = await writeStrictRevertPartial({
        moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], delivery, context, userQuote, journalPath
      })
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath,
        changedSinceCheck: journal.changedSinceCheck ?? [],
        mailProblem: written.problem ?? `写入被中断：${local.failed}`,
        docWarning: written.updated?.docWarning ?? null
      })
    }
    if (Array.isArray(local.localProblems) && local.localProblems.length > 0) {
      journal.phase = 'partial'
      journal.stop = { kind: 'unknown', reason: `本地还原后核对失败：${local.localProblems.join('、')}`, at: currentTime(context) }
      await persistJournal()
      const written = await writeStrictRevertPartial({
        moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], delivery, context, userQuote, journalPath
      })
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath,
        changedSinceCheck: journal.changedSinceCheck ?? [], mailProblem: written.problem,
        docWarning: written.updated?.docWarning ?? null
      })
    }
    journal.stop = null
    journal.phase = 'local-applied'
    await persistJournal()
  }

  // 5. Git items are done by the verified local restore; ask the port after the write for each of them.
  if (port !== null) {
    const publicItems = publicItemsOf()
    for (const item of journal.items) {
      if (item.kind !== 'git') continue
      if (item.state !== 'processed') {
        item.state = 'processed'
        item.outcome = 'git-restored'
        item.local = 'restored'
        item.reason = '本地内容已按基线还原并逐件核对'
        await persistJournal()
      }
      if (revertDeadlineExpired(deadline)) {
        journal.stop = { kind: 'timeout', reason: '本地还原后到达截止时间', at: currentTime(context) }
        await persistJournal()
        break
      }
      const prior = entranceAuthorizations.get(item.rel) ?? null
      const answer = await authorizeRevertPhase({
        port, phase: 'after-command', item: publicItems.find((entry) => entry.rel === item.rel) ?? null,
        items: publicItems, baseRequestOf, authorization: prior, deadline, signal: context?.exec?.signal ?? null
      })
      if (!answer.ok) {
        journal.stop = { kind: answer.kind, reason: answer.reason, at: currentTime(context) }
        await persistJournal()
        break
      }
      entranceAuthorizations.set(item.rel, answer.authorization ?? prior)
    }
  } else {
    for (const item of journal.items) {
      if (item.kind !== 'git' || item.state === 'processed') continue
      item.state = 'processed'
      item.outcome = 'git-restored'
      item.local = 'restored'
      item.reason = '本地内容已按基线还原并逐件核对'
    }
    await persistJournal()
  }

  // 6. Strict per-item loop for the P4 items (also re-proves any processed item on resume).
  // The View summary frozen by the verified pre-check (journal.view). Every recovery read of the server
  // compares the fresh View with it BEFORE consuming any opened answer.
  const frozenViewForVerify = () => (isPlainObject(journalView) ? journalView : null)
  const verifyProcessed = async ({ item }) => {
    if (item.kind === 'git') {
      const check = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: [item.rel] })
      return { ok: check.ok === true, reason: check.problems.join('；'), evidence: check.items[0] ?? null }
    }
    const opened = await resolveOpened({ workspace, settings: p4SettingsNow(), trusted: p4TrustedNow() })
    if (opened.ok !== true) return { ok: false, reason: `重启重读 opened 失败：${opened.problems.join('；')}` }
    const frozenView = frozenViewForVerify()
    if (frozenView === null) {
      return { ok: false, reason: '没有冻结的 View 摘要：不能只凭 opened 认定已处理项，先核对现场' }
    }
    const viewDrift = compareP4Views(frozenView, { anchors: opened.anchors, identity: opened.identity })
    if (viewDrift.length > 0) {
      return { ok: false, reason: `重启核对：重读的 View 和冻结的 View 不一致：${viewDrift.join('；')}` }
    }
    const record = opened.byRel.get(item.rel)
    if (item.outcome === 'full') {
      if (record !== undefined) return { ok: false, reason: `${item.rel} 又重新出现在 opened 表里` }
      if (opened.records.length === 0 && opened.emptyProof !== 'records' && opened.emptyProof !== 'explicit') {
        return { ok: false, reason: 'opened 表是没有受信确认的空表，不能证明这一项已经不在任何 CL 里' }
      }
      const local = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: [item.rel] })
      if (local.ok !== true || local.items[0]?.matches !== true) {
        return { ok: false, reason: `${item.rel} 已不在任何 CL 里，但本地内容不是基线：先核对现场` }
      }
      return { ok: true, evidence: { opened: 'absent', local: local.items[0] ?? null, at: currentTime(context) } }
    }
    if (item.outcome === 'kept-open') {
      if (record === undefined) return { ok: false, reason: `${item.rel} 本来主动保留打开状态，现在 opened 表里却没有它` }
      const plan = isPlainObject(item.plan) ? item.plan : null
      if (plan === null) return { ok: false, reason: `${item.rel} 的打开状态记录丢失` }
      for (const field of ['depotFile', 'clientFile', 'action']) {
        if (textOf(record[field]) !== textOf(plan[field])) return { ok: false, reason: `${item.rel} 的 ${field} 和记录的不一样了` }
      }
      if (String(record.change) !== String(plan.number)) return { ok: false, reason: `${item.rel} 的 CL 和记录的不一样了` }
      const owner = isPlainObject(record.owner) ? record.owner : null
      const planned = isPlainObject(plan.owner) ? plan.owner : null
      if (owner === null || planned === null || owner.user !== planned.user || owner.client !== planned.client) {
        return { ok: false, reason: `${item.rel} 的实际拥有者和记录的不一样了` }
      }
      return { ok: true, evidence: { opened: 'kept', at: currentTime(context) } }
    }
    return { ok: false, reason: '已处理项没有能核对的结果类型' }
  }
  /** Whether one opened record is still exactly the planned depot/client/CL/owner of this item. */
  const p4PlannedRecordMatches = (record, plan) => {
    if (record === undefined || !isPlainObject(plan)) return false
    for (const field of ['depotFile', 'clientFile', 'action']) {
      if (textOf(record[field]) !== textOf(plan[field])) return false
    }
    if (String(record.change) !== String(plan.number)) return false
    const owner = isPlainObject(record.owner) ? record.owner : null
    const planned = isPlainObject(plan.owner) ? plan.owner : null
    return owner !== null && planned !== null && owner.user === planned.user && owner.client === planned.client
  }
  // Used only for an `unknown` item left by a command whose outcome could not be proven: a fresh read
  // decides whether it is now provably done (no longer open anywhere), still open as planned (retry),
  // or changed (stop as unknown). It never guesses from the old failure text.
  const verifyUnknown = async ({ item, intent = null }) => {
    if (item.kind !== 'p4' || (item.commandSent !== true && intent === null)) {
      return { ok: false, stillOpen: false, reason: '这一项既没有发出过命令，也没有未结的发令意图' }
    }
    const opened = await resolveOpened({ workspace, settings: p4SettingsNow(), trusted: p4TrustedNow() })
    if (opened.ok !== true) {
      return { ok: false, stillOpen: false, reason: `重读 opened 失败：${opened.problems.join('；')}` }
    }
    // View first, opened second: a changed client View invalidates any opened conclusion.
    const frozenView = frozenViewForVerify()
    if (frozenView === null) {
      return { ok: false, stillOpen: false, reason: '没有冻结的 View 摘要：不能只凭 opened 判断未结项，先核对现场' }
    }
    const viewDrift = compareP4Views(frozenView, { anchors: opened.anchors, identity: opened.identity })
    if (viewDrift.length > 0) {
      return { ok: false, stillOpen: false, reason: `重读的 View 和冻结的 View 不一致：${viewDrift.join('；')}` }
    }
    const record = opened.byRel.get(item.rel)
    if (record === undefined) {
      if (opened.records.length === 0 && opened.emptyProof !== 'records' && opened.emptyProof !== 'explicit') {
        return { ok: false, stillOpen: false, reason: 'opened 表是没有受信确认的空表，不能证明这一项已经不在任何 CL 里' }
      }
      // The binding is cleared: only a work tree that is provably at the baseline may be recorded as done
      // without resending. Any other bytes keep the item unknown and stop.
      const local = await verifyWorkTreeContent({ gitDir, workTree: workspace.root, commit: base, paths: [item.rel] })
      if (local.ok !== true || local.items[0]?.matches !== true) {
        return {
          ok: false, stillOpen: false,
          reason: '重读 opened 确认已不在任何 CL 里，但本地内容不是基线，不能只记不重发；先核对现场'
        }
      }
      return {
        ok: true, outcome: 'full', reason: '重启后重读服务端确认已不在任何 CL 里，本地也在基线：只记录，不重发',
        evidence: { opened: 'absent', local: local.items[0] ?? null, at: currentTime(context) }
      }
    }
    // Still in the original CL and every planned field matches; bytes/mapping/ownership are re-proven by
    // p4RevertApply immediately before any retry command. Anything else refuses the retry.
    if (p4PlannedRecordMatches(record, item.plan)) return { ok: false, stillOpen: true }
    return { ok: false, stillOpen: false, reason: '重读 opened 后这一项的映射、CL 或实际拥有者已经变了' }
  }
  const planP4 = async ({ items: remaining }) => {
    const planned = await p4PlanOf(remaining.map((item) => ({ rel: item.rel, status: item.status })))
    // The re-plan just proved this item against the recorded check attribution; its View summary has to
    // agree with the View frozen by the verified pre-check before it may become the command's frozen View.
    if (planned?.ok === true) {
      const freshView = viewSummaryOfPlan(planned)
      if (isPlainObject(journalView)) {
        const drift = compareP4Views(journalView, freshView ?? { anchors: {}, identity: null })
        if (drift.length > 0) {
          return { ok: false, problems: [`重核的 View 和冻结的 View 不一致：${drift.join('；')}`] }
        }
      }
      currentP4View = freshView
    }
    return planned
  }
  // Durable send intent of one P4 item: this very journal object is rewritten atomically (under the shared
  // module directory lock) with the slice/generation/check/candidate/files/plan and the current hold's
  // occupation identity. It is written after the plan was verified and before p4RevertApply's final
  // authorization and server recheck. A failed write restores the previous in-memory value and never sends.
  const persistSendIntent = async (plan) => {
    const previousIntent = journal.sendIntent
    journal.sendIntent = {
      sliceId: journal.sliceId,
      planGeneration: journal.planGeneration,
      fromCheck: journal.fromCheck,
      candidateId: journal.candidateId,
      policyId: journal.policyId,
      snapshotId: journal.snapshotId,
      patchSha256: journal.patchSha256,
      files: [...files],
      item: plan.rel,
      plan: { ...plan },
      occupationId: hold?.occupation?.occupationId ?? null,
      requestId: hold?.requestId ?? null,
      version: hold?.occupation?.version ?? null,
      at: currentTime(context)
    }
    try {
      await persistJournal()
    } catch (error) {
      journal.sendIntent = previousIntent
      throw error
    }
  }
  const applyP4 = async ({ plan, beforeItem }) => p4RevertApply({
    workspace,
    settings: p4SettingsNow(),
    plans: [plan],
    ownershipOf: async (file) => changelistOwnership(await readModule(moduleDir), workspace.name, file, sliceId),
    readLocal: (file) => readWorkTreeFile(join(workspace.root, file)),
    beforeItem,
    trusted: p4TrustedNow(),
    view: currentP4View,
    onSendIntent: persistSendIntent,
    deadline
  })
  const loop = await runStrictRevertItems({
    journal, context, port, deadline, authorizations: entranceAuthorizations,
    baseRequestOf, checkState, planP4, applyP4, verifyProcessed, verifyUnknown, onJournalWrite: persistJournal
  })
  journal = loop.journal
  changedSinceCheck = Array.isArray(journal.changedSinceCheck) ? journal.changedSinceCheck : []

  // 7. The state proof before the terminal write. The per-item port's last check is not asked here: it
  // runs inside the module lock (`beforeSelect`), so a withdrawal after this point still stops the
  // publish together with the synchronous authorization judgement composed into `select`.
  if (journal.stop === null) {
    const finalState = await checkState()
    if (!finalState.ok) {
      journal.stop = { kind: finalState.kind, reason: finalState.reason, at: currentTime(context) }
      await persistJournal()
    }
  }

  if (journal.stop !== null) {
    journal.phase = 'partial'
    // A stop with an unsettled send intent / unproven close keeps the shared occupation as well as the
    // intent; the caller must not release it while a command may still be running or may have landed.
    if (journal.stop.keepHold === true && hold !== null) hold.keep = true
    await persistJournal()
    const written = await writeStrictRevertPartial({
      moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
      changedSinceCheck, delivery, context, userQuote, journalPath
    })
    if (written.problem !== null && written.problem !== undefined && hold !== null) hold.keep = true
    return strictRevertStopAnswer({
      sliceId, journal, patchPath: revertPatchPath, delivery, journalPath, changedSinceCheck,
      mailProblem: written.problem, docWarning: written.updated?.docWarning ?? null
    })
  }

  // 8. Every item is processed and re-proven. Write the terminal state only if nothing moved meanwhile.
  const latest = await readModule(moduleDir)
  const latestSlice = findSlice(latest, sliceId)
  const moved = revertStateChangesOf(expectedState, revertStateOf(latest, latestSlice))
  if (moved.length > 0) {
    journal.stop = { kind: 'changed', reason: `工作区已逐件退回，但模块状态在这期间被别的动作改过（${moved.join('；')}）`, at: currentTime(context) }
    journal.phase = 'partial'
    await persistJournal()
    return strictRevertStopAnswer({
      sliceId, journal, patchPath: revertPatchPath, delivery, journalPath, changedSinceCheck,
      mailProblem: '模块状态变了，没能把「已退回」写进 module.json'
    })
  }
  if (revertGrant !== null) {
    const problem = revertGrantProblemFor({
      moduleDir, module: latest, slice: latestSlice, sliceId, context, grant: revertGrant.grant
    })
    if (problem !== '') {
      journal.stop = { kind: 'revoked', reason: `工作区已逐件退回，但这次调用已经没有项目授权：${problem}`, at: currentTime(context) }
      journal.phase = 'partial'
      await persistJournal()
      const written = await writeStrictRevertPartial({
        moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
        changedSinceCheck, delivery, context, userQuote, journalPath
      })
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath, changedSinceCheck,
        mailProblem: written.problem ?? '这次调用已经没有项目授权，模块状态没有记成已退回；不要重放，先 status 核对现场',
        docWarning: written.updated?.docWarning ?? null
      })
    }
  }
  const at = currentTime(context)
  const summary = summarizeRevertJournal(journal)
  const p4Items = summary.items.filter((item) => item.kind === 'p4')
  const p4Outcomes = p4Items.map((item) => ({ file: item.rel, outcome: item.outcome ?? 'local-only', reason: item.reason }))
  const p4Reverted = p4Items.filter((item) => item.outcome === 'full').map((item) => item.rel)
  const p4Kept = p4Items.filter((item) => item.outcome !== 'full').map((item) => item.rel)
  const previousScheduleId = dispatchWatchScheduleIdOf(latestSlice)
  const stopped = []
  const keptDownstream = []
  let updated
  // The per-item port's last check runs inside the module lock, in `beforeSelect`, after every candidate
  // is prepared and before the synchronous `select` that shares its tick with the rename. The independent
  // authorization is judged synchronously in that same `select` (the existing grant gate and
  // interruptedWriteOf compose it), so a withdrawal, a cancellation or a deadline that arrives after the
  // pre-lock checks stops the publish and only an incident is recorded, never `reverted`.
  let terminalVerdict = null
  const terminalGateFailure = (verdict) => {
    const error = new Error(`${PREFIX}${verdict.reason}`)
    error.code = 'ERR_REVERT_TERMINAL_GATE'
    error.revertStop = { kind: verdict.kind, reason: verdict.reason }
    return error
  }
  // Inside the terminal write's lock (beforeSelect), the ACTUAL fixed-slot archive is judged again: it has
  // to be this call's last successfully written complete archive, unsettled (not reverted yet), with every
  // item processed, no unsettled sendIntent and no stop. A concurrent advance/replacement/null/extra intent
  // stops the terminal publish; the existing synchronous authorization + final checks stay in place.
  const terminalArchiveProblemOf = async (originalModule) => {
    if (journalWriteUnknown === true) return '退回归档上一次写入结果未知，不能发布终态'
    if (lastWrittenJournal === null) return '还没有成功落盘的完整退回归档，不能发布终态'
    let liveSlice = null
    try { liveSlice = findSlice(originalModule, sliceId) } catch (error) { return `读不出实际片记录：${reasonOf(error)}` }
    const verdict = await revertJournalStateOf({ moduleDir, module: originalModule, slice: liveSlice, sliceId })
    if (verdict.state !== 'unsettled') return `实际退回归档判定为 ${verdict.state}，不是本次已结清、无意图的未结版本`
    const actual = verdict.journal
    if (!isPlainObject(actual) || canonicalJsonOf(actual) !== canonicalJsonOf(lastWrittenJournal)) {
      return '实际退回归档不是本次上一次成功落盘的完整版本（被并发推进/替换/损坏）'
    }
    if (actual.sendIntent !== null && actual.sendIntent !== undefined) return '实际退回归档里还有未结发令意图（sendIntent）'
    if (actual.stop !== null && actual.stop !== undefined) return '实际退回归档里还有停止记录（未结清）'
    const items = Array.isArray(actual.items) ? actual.items : []
    if (items.some((item) => item?.state !== 'processed')) return '实际退回归档里还有未处理项'
    if (String(actual.requestId ?? '') !== String(journal.requestId ?? '')) return '实际退回归档的请求号不是本次创建号'
    return ''
  }
  const terminalWrite = interruptedWriteOf({
    signal: context?.exec?.signal ?? null,
    gate: revertGrant === null ? null : revertGrant.gate,
    mutate: (draft) => {
      const target = findSlice(draft, sliceId)
      target.status = 'reverted'
      delete target.dispatchWatch
      target.revertedAt = at
      target.revertQuote = userQuote
      target.revert = {
        patchPath: files.length === 0 ? null : revertPatchPath,
        fromCheck: lastCheckN,
        files: [...files],
        changedSinceCheck: [...changedSinceCheck],
        p4Reverted: [...p4Reverted],
        p4Kept: [...p4Kept],
        ...(p4Items.length === 0 ? {} : { p4Outcomes }),
        candidateId: delivery.candidateId,
        policyId: delivery.policyId,
        snapshotId: delivery.snapshotId,
        // The terminal record carries the very identity the journal carries: same generation, same patch
        // digest (also for an empty patch), and the journal-creation requestId (not a command requestId).
        planGeneration: journal.planGeneration,
        patchSha256: journal.patchSha256,
        requestId: journal.requestId
      }
      delete target.revertPartial
      target.blockedReason = null
      releaseClOwnership(draft, workspace, sliceId, files)
      for (const item of downstreamOf(draft, sliceId)) {
        if (item.status === 'planned') continue
        if (DOWNSTREAM_REMINDED.includes(item.status)) {
          keptDownstream.push({ id: String(item.id), status: String(item.status ?? ''), why: null })
          continue
        }
        if (item.status === 'blocked') {
          keptDownstream.push({ id: String(item.id), status: String(item.status ?? ''), why: String(item.blockedReason?.kind ?? '') })
          continue
        }
        if (item.status === 'checking') {
          keptDownstream.push({ id: String(item.id), status: String(item.status ?? ''), why: 'checking' })
          continue
        }
        const stop = stopSlice(draft, item.id, 'dependency-reverted', `${sliceId} 已退回`, at)
        const stoppedTarget = findSlice(draft, item.id)
        if (isPlainObject(stoppedTarget.blockedReason)) stoppedTarget.blockedReason.previousStatus = stop.fromStatus
        stopped.push({ id: String(item.id), fromStatus: String(stop.fromStatus ?? '') })
      }
      return null
    },
    options: {
      beforeSelect: async (selection = {}) => {
        const original = isPlainObject(selection?.original) ? selection.original : null
        const movedNow = revertStateChangesOf(expectedState, revertStateOf(original, findSlice(original, sliceId)))
        if (movedNow.length > 0) {
          terminalVerdict = { ok: false, kind: 'changed', reason: `写回终态前${movedNow.join('；')}` }
          return
        }
        const archiveProblem = await terminalArchiveProblemOf(original)
        if (archiveProblem !== '') {
          terminalVerdict = { ok: false, kind: 'changed', reason: `写回终态前：${archiveProblem}` }
          return
        }
        if (context?.exec?.signal?.aborted === true) {
          terminalVerdict = { ok: false, kind: 'revoked', reason: '写回终态前这次调用已被取消（signal 已中止）' }
          return
        }
        if (revertDeadlineExpired(deadline)) {
          terminalVerdict = { ok: false, kind: 'timeout', reason: '写回终态前已经超过截止时间' }
          return
        }
        if (port === null) {
          terminalVerdict = { ok: true }
          return
        }
        const finalAuth = await authorizeRevertStateWrite({
          port, items: revertItemsForPortOf(journal.items), baseRequestOf, deadline
        })
        terminalVerdict = finalAuth.ok
          ? { ok: true }
          : { ok: false, kind: finalAuth.kind, reason: `写回终态前的逐件授权复核没过：${finalAuth.reason}` }
      },
      select: (selection = {}) => {
        // Called synchronously by the grant gate after its own synchronous authorization judgement.
        const verdict = terminalVerdict
        if (verdict === null || verdict.ok !== true) {
          throw terminalGateFailure(verdict ?? { ok: false, kind: 'unknown', reason: '写回终态前逐件授权没有复核' })
        }
        if (context?.exec?.signal?.aborted === true) {
          throw terminalGateFailure({ kind: 'revoked', reason: '写回终态前这次调用已被取消（signal 已中止）' })
        }
        if (revertDeadlineExpired(deadline)) {
          throw terminalGateFailure({ kind: 'timeout', reason: '写回终态前已经超过截止时间' })
        }
        const original = isPlainObject(selection?.original) ? selection.original : null
        const movedNow = revertStateChangesOf(expectedState, revertStateOf(original, findSlice(original, sliceId)))
        if (movedNow.length > 0) {
          throw terminalGateFailure({ kind: 'changed', reason: `写回终态前${movedNow.join('；')}` })
        }
        return 0
      }
    }
  })
  try {
    updated = await writeModule(moduleDir, latest.revision, terminalWrite.mutate, terminalWrite.options)
  } catch (error) {
    // The terminal write failed or its result is unknown. Read the module back first: store reports
    // `commitState:'unknown'` when a failed rename may still have landed. Only an exact terminal match is
    // treated as completed (no incident, no replay); only a module that is still the original binding may
    // receive a CAS incident record, and a failed incident record keeps the unsettled archive + occupation.
    let afterError = null
    let afterSlice = null
    try {
      afterError = await readModule(moduleDir)
      afterSlice = findSlice(afterError, sliceId)
    } catch {
      afterError = null
      afterSlice = null
    }
    // Decide from the ACTUAL module + ACTUAL fixed-slot archive, never from the in-memory journal: a
    // matching terminal is closed even when `completed` was never written; anything else is an incident
    // only when the module is still the original binding and the actual archive is this call's baseline.
    const afterVerdict = afterError === null
      ? null
      : await revertJournalStateOf({ moduleDir, module: afterError, slice: afterSlice, sliceId }).catch(() => null)
    if (afterVerdict !== null && afterVerdict.state === 'closed') {
      // The terminal state really landed and matches the actual archive exactly: a later call sees
      // terminal-match (closed) even if the journal's completed marker cannot be written here.
      updated = { module: afterError, docWarning: null }
      journal.phase = 'completed'
      journal.completedAt = at
      journal.stop = null
      await persistJournal().catch(() => {})
    } else {
      const stopInfo = isPlainObject(error?.revertStop) ? error.revertStop : null
      const unchanged = afterError !== null
        && revertStateChangesOf(expectedState, revertStateOf(afterError, afterSlice)).length === 0
      const archiveUnchanged = afterVerdict !== null && isPlainObject(afterVerdict.journal)
        && lastWrittenJournal !== null
        && canonicalJsonOf(afterVerdict.journal) === canonicalJsonOf(lastWrittenJournal)
      journal.stop = stopInfo !== null
        ? { kind: stopInfo.kind, reason: stopInfo.reason, at }
        : { kind: normalizeStopReasonOf(error), reason: `模块状态没记下来：${reasonOf(error)}`, at }
      journal.phase = 'partial'
      await persistJournal().catch(() => {})
      let written = { updated: null, problem: null }
      let notWrittenUnknown = false
      if (journalWriteUnknown === true || !archiveUnchanged || (error?.commitState === 'unknown' && !unchanged)) {
        // The archive write or the terminal write is unknown / the actual module or archive is no longer
        // this call's binding: never CAS an incident over an unknown result. Keep archive + occupation.
        notWrittenUnknown = true
      } else {
        written = await writeStrictRevertPartial({
          moduleDir, sliceId, workspace, expectedState, journal, patchPath: revertPatchPath,
          changedSinceCheck, delivery, context, userQuote, journalPath
        }).catch((writeError) => ({ updated: null, problem: reasonOf(writeError) }))
      }
      if ((written.problem !== null && written.problem !== undefined) || notWrittenUnknown) {
        if (hold !== null) hold.keep = true
      }
      return strictRevertStopAnswer({
        sliceId, journal, patchPath: revertPatchPath, delivery, journalPath, changedSinceCheck,
        mailProblem: notWrittenUnknown
          ? `模块终态写入结果未知，或实际 module.json/退回归档已不是原绑定（${reasonOf(error)}）；没有补写事故记录，先核对现场`
          : (written.problem ?? `模块状态没记下来（${reasonOf(error)}）；工作区已经逐件退回，不要重放，先 status 核对现场`),
        docWarning: written.updated?.docWarning ?? null
      })
    }
  }

  journal.phase = 'completed'
  journal.completedAt = at
  journal.stop = null
  await persistJournal().catch(() => {})
  await cancelClearedReminder({
    context, agent: context?.exec?.agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: latest, postModule: updated.module, at })
    if (files.length > 0) {
      metrics.recordArtifacts?.({
        moduleDir, module: updated.module, sliceId, at,
        items: [{ category: 'other', relPath: `${sliceId}-revert.patch`, bytes: Buffer.byteLength(orderedText, 'latin1') }]
      })
    }
  })
  const lines = [`把 ${sliceId} 的改动严格逐件退回去了（按第 ${lastCheckN} 次检查的 patch）。`]
  lines.push(`退回的文件：${files.join('、')}`)
  if (changedSinceCheck.length > 0) {
    lines.push(`检查之后工作区又有改动，这些没有退回、还在工作区里：${changedSinceCheck.join('、')}`)
  }
  lines.push(`逐件结果（共 ${summary.items.length} 项，全部已处理）：`, ...revertItemLinesOf(summary.items))
  if (stopped.length > 0) {
    lines.push(`依赖它的 ${stopped.map((item) => `${item.id}（原来是${statusText(item.fromStatus)}）`).join('、')} 改成等你决定；处理完用 resolve 解除。`)
  }
  if (keptDownstream.length > 0) {
    const described = keptDownstream.map((item) => {
      if (item.why === 'checking') return `${item.id}（正在检查，等它跑完再和用户商量）`
      if (typeof item.why === 'string' && item.why !== '') {
        return `${item.id}（本来就停着：${BLOCKED_KIND_TEXT[item.why] ?? item.why}）`
      }
      return `${item.id}（${statusText(item.status)}）`
    })
    lines.push(`下游这些 Slice 没有改，只提醒一下：${described.join('、')}。`)
  }
  lines.push('这个 Slice 退回后不能重新开工；要重做请和用户商量重新安排')
  return {
    ok: true,
    action: 'revert',
    sliceId,
    strict: true,
    patchPath: files.length === 0 ? null : toSlash(revertPatchPath),
    files: [...files],
    changedSinceCheck: [...changedSinceCheck],
    p4Outcomes: p4Outcomes.length === 0 ? undefined : p4Outcomes,
    items: summary.items,
    journalPath: toSlash(journalPath),
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}

/** Map a thrown module-write failure to the stop kind kept by the journal. */
function normalizeStopReasonOf(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'ERR_MODULE_WRITE_INTERRUPTED') return 'revoked'
  if (code === 'ERR_REVERT_ROLLBACK_GATE' || code === 'ERR_DELIVERY_BUSINESS_GATE') return 'revoked'
  const message = reasonOf(error)
  if (/授权|authorization|unauthorized|rollback/i.test(message)) return 'revoked'
  if (/版本|revision|conflict|刚改过/i.test(message)) return 'changed'
  if (/中断|取消|signal/i.test(message)) return 'revoked'
  return 'unknown'
}

/**
 * Action `revert`: reverse-apply the patch of the last check, stop the Slices that depend on it and
 * record the result.
 * @param params - `{ moduleDir, sliceId, userQuote }`
 * @param context - action context (`now`; `p4`, `updateModule` and `readWorkTreeFile` are test seams)
 * @returns `{ ok, action, text, ... }`; when the patch conflicts, `{ ok: false, needsUser: true }`
 *   and neither the work tree nor `module.json` is touched
 */
/** Preconditions of a clean cancel on one archive; '' when every fact still says "no side effect". */
function cleanCancelInputProblemOf(journal, slice) {
  if (!isPlainObject(journal)) return '退回归档不可读（冲突），不能取消'
  if (isPlainObject(journal.sendIntent)) return '档案里已有发令意图（sendIntent）：与干净取消冲突，拒绝'
  if (String(slice?.status ?? '') === 'reverted') return '模块已发布已退回终态：与干净取消冲突，拒绝'
  if (unresolvedRevertPartialOf(slice) === true) return '模块里已有未结退回事故（revertPartial）：与干净取消冲突，拒绝'
  const items = Array.isArray(journal.items) ? journal.items : []
  for (const item of items) {
    if (isPlainObject(item?.sendIntent)) return `${String(item?.rel ?? '')} 有未结发令意图：与干净取消冲突，拒绝`
    if (item?.state !== 'pending' || item?.local !== 'pending' || (item?.attempts ?? 0) !== 0
      || item?.commandSent === true || (item?.outcome !== null && item?.outcome !== undefined)
      || (item?.before !== null && item?.before !== undefined) || (item?.after !== null && item?.after !== undefined)) {
      return `${String(item?.rel ?? '')} 已不是初始状态（已有尝试/写入/发令/结果）：与干净取消冲突，拒绝`
    }
  }
  return ''
}

export async function revert(params = {}, context = {}) {
  const hold = writerHoldStateOf()
  try {
    const result = await revertAction(params, context, hold)
    await writerHoldReleaseProblemOf(hold)
    return withWriterHoldNote(result, hold)
  } catch (error) {
    if (error?.keepHold === true) hold.keep = true
    await writerHoldReleaseProblemOf(hold)
    throw error
  }
}

/**
 * One revert with the hold state of its call.
 * @param params - `{ moduleDir, sliceId, userQuote }`
 * @param context - action context
 * @param hold - the hold state of this call, or null when the caller has none
 * @returns `{ ok, action, text, ... }`; when the patch conflicts, `{ ok: false, needsUser: true }`
 *   and neither the work tree nor `module.json` is touched
 */
async function revertAction(params = {}, context = {}, hold = null) {
  const moduleDir = requireModuleDir(params)
  const sliceId = requireText(params, 'sliceId')
  const userQuote = requireText(params, 'userQuote', 'userQuote（退回必须带上用户的原话）')
  const current = await readModule(moduleDir)
  const slice = findSlice(current, sliceId)
  // A delivery record this version cannot read stops the call before any legacy branch. Falling back to
  // the old path would write the work tree without the candidate and the baseline record that are the
  // only pointers to what this Slice really delivered.
  const deliveryProblem = deliveryProblemOf(slice)
  if (deliveryProblem !== null) fail(`${sliceId}：${deliveryProblem}`)

  // The shared read-only archive verdict is consulted before any branch. A closed archive is answered as
  // already reverted, a conflicting one is refused and left untouched; an existing archive (including a
  // pure-Git one) forces the strict path so a lost trusted port can never fall back to the ordinary revert.
  const journalState = await revertJournalStateOf({ moduleDir, module: current, slice, sliceId })
  if (journalState.state === 'closed') {
    return {
      ok: true, action: 'revert', sliceId, strict: true, alreadyReverted: true, state: 'closed',
      files: Array.isArray(journalState.journal?.items) ? journalState.journal.items.map((item) => item.rel) : [],
      journalPath: toSlash(journalState.journalPath),
      text: `${sliceId} 已经退回并结清（逐件档案和已退回终态准确匹配）：不重复写入，也不重放任何命令。`
    }
  }
  if (journalState.state === 'conflict') {
    return {
      ok: false, needsUser: true, action: 'revert', sliceId, strict: true, conflict: true, state: 'conflict',
      problems: [...journalState.problems],
      text: [
        `${sliceId} 的退回归档和模块状态对不上（冲突）：工作区和 module.json 都没有动，也不会覆盖、删除、迁移或改用普通回退。`,
        ...journalState.problems.map((problem) => `  ${problem}`)
      ].join('\n')
    }
  }
  const journalPresent = journalState.state !== 'absent'

  if (NO_CHANGE_STATUSES.includes(slice.status)) {
    fail(`${sliceId} 现在的状态是${statusText(slice.status)}，还没有改动可退回`)
  }
  if (slice.status === 'submitted' || isPlainObject(slice.commit)) {
    fail(`${sliceId} 已经记过提交，插件不替你撤销提交，请自己用 git revert 或 p4 处理`)
  }
  if (slice.status === 'reverted') fail(`${sliceId} 已经退回过`)
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  if (checks.length === 0) {
    fail(`${sliceId} 还没有检查过，插件不知道哪些改动属于它，先 check 一次`)
  }
  // Strict P4 / mixed deliveries take the per-item path; the ordinary path and its P4 fallback may never
  // run for them. A delivery Slice on a pure-Git module without the trusted port keeps the old path.
  const strictRoute = strictRevertRequiredOf({ context, module: current, slice })
  if (strictRoute.required || journalPresent) {
    return strictRevertAction({ context, hold, moduleDir, sliceId, userQuote, current, slice, journalState })
  }
  // A quote is not a permission: the real caller and the current project authorization of a V2 Slice are
  // asked here, before anything at all is written - the private snapshot store included.
  const revertGrant = await revertGrantOf({ moduleDir, module: current, slice, sliceId, context })
  const last = checks[checks.length - 1]
  const workspace = workspaceOf(current, slice)
  const gitDir = snapshotDir(moduleDir, slice.workspace)
  await ensureSnapshotRepo(gitDir)
  // The delivery protocol proves the delivery first, on top of the evidence chain every revert proves:
  // a stopped writer, the candidate that is frozen now, the policy it was checked under and a pre-change
  // commit that has not moved. All of it is a refusal before the first write.
  const delivery = isTeamDelivery(slice) ? await deliveryRevertReady({ slice, sliceId, workspace }) : null

  // Nothing in the work tree is written before the evidence is proven: the record, the snapshot it
  // names, the published baseline and the patch bytes all have to belong to this Slice's last check.
  const source = await verifiedRevertSource({ moduleDir, module: current, slice, gitDir })
  if (delivery !== null && source.commit !== delivery.snapshotId) {
    fail(`${sliceId} 要退回的快照（${source.commit}）不是冻结候选的那一份（${delivery.snapshotId}）；没有动任何文件`)
  }
  const base = source.base
  const revertPatchPath = join(sliceDirOf(moduleDir, sliceId), `${sliceId}-revert.patch`)
  const orderedText = source.patchText
  // The file identity comes from the two verified trees, never from the labels a patch prints: a real
  // path may hold spaces and a `b/` of its own, and a rename is one delete plus one add there.
  const files = source.changed.map((item) => item.path)

  // The isolated exercise proves every P4 target before the first write: identity, the opened table,
  // the changelist and the recorded ownership of each file. One unknown answer stops the whole
  // revert, so nothing at all is written when a later file turns out to be unprovable.
  // One proof of every P4 target, asked from the server and from the module at this very moment:
  // the entrance reads it before anything is written, and the same proof is asked again right before
  // the first byte of the work tree, so a mapping, an owner, an action or a changelist that moved in
  // between stops the revert with nothing written.
  const p4PlanOf = () => revertP4PlanFor({ moduleDir, workspace, sliceId, source, context })
  const p4Plan = workspace.vcs === 'p4' && strictP4On(context, slice) && files.length > 0
    ? await p4PlanOf()
    : null
  if (p4Plan !== null && !p4Plan.ok) {
    return {
      ok: false,
      needsUser: true,
      action: 'revert',
      sliceId,
      problems: p4Plan.problems,
      text: [
        `${sliceId} 的 P4 归属预检没过：工作区和 module.json 都没有动。`,
        ...p4Plan.problems.map((problem) => `  ${problem}`)
      ].join('\n')
    }
  }

  // What changed in the scope after the check. Those changes are not part of this patch and stay
  // where they are; the user only needs to know about them.
  const scope = Array.isArray(slice.scope) ? slice.scope : []
  const checkPaths = [...new Set([...scope, ...(Array.isArray(last.filesTouched) ? last.filesTouched : [])])]
  // The same range and ignore rules the check used, so the comparison is between like and like.
  const checkOptions = snapshotOptions(workspace, checkPaths)
  const tree = await currentTree({
    gitDir,
    workTree: workspace.root,
    sliceId,
    paths: checkOptions.paths,
    base,
    ignoreRules: checkOptions.ignoreRules
  })
  const changedSinceCheck = tree === source.tree ? [] : await diffNames(gitDir, source.tree, tree)

  // The delivery protocol's state and writers are judged before anything in the module or work tree is
  // written; the same proof is asked again immediately before the reverse apply. The shared occupation is
  // opened here, at the first checkpoint, so the revert's own artifacts and every later step are already
  // inside it; the later checkpoints re-check the very token.
  const revertDeliveryState = isTeamDelivery(slice) ? revertStateOf(current, slice) : null
  if (revertDeliveryState !== null) {
    await assertRevertDeliveryWritersStopped({
      moduleDir, sliceId, expectedState: revertDeliveryState, context, hold
    })
  }

  let p4 = { p4Reverted: [], p4Kept: [], clNumber: null, notes: [] }
  if (files.length > 0) {
    // The first write of this call: the authorization is asked again from a freshly read record, so a
    // grant taken back while the evidence was being proved stops the call before any file is written.
    if (revertGrant !== null) {
      const problem = await revertGrantProblemOf({ moduleDir, sliceId, context, grant: revertGrant.grant })
      if (problem !== '') fail(`${sliceId} 这次退回在写入前复核没过：${problem}；没有动工作区，也没有改模块`)
    }
    await writeTextAtomic(revertPatchPath, orderedText, 'latin1')
    const checked = await applyCheckReverse(workspace.root, revertPatchPath)
    if (!checked.ok) {
      const conflicts = conflictLinesOf(checked.output)
      const owners = await otherPatchOwners(moduleDir, current, sliceId, files)
      const lines = [
        `退回会和之后的改动冲突，工作区没有动，${sliceId} 也还是原来的状态。`
      ]
      if (conflicts.length > 0) lines.push('冲突位置：', ...conflicts.map((line) => `  ${line}`))
      if (owners.length > 0) {
        lines.push(`同一个模块里这些 Slice 的 patch 也改过这些文件：${
          owners.map((owner) => `${owner.id}（${statusText(owner.status)}）${owner.files.join('、')}`).join('；')
        }。`)
      }
      lines.push('可以自己处理完这些冲突后再调用 revert，或者这次不退回；要不要继续由你决定。')
      return {
        ok: false,
        needsUser: true,
        action: 'revert',
        sliceId,
        conflicts,
        otherSlices: owners,
        text: lines.join('\n')
      }
    }
    // The paths of the verified tree difference as they are right now (plus the baseline content a
    // successful reverse apply produces): if the write fails halfway, the reverse apply puts exactly
    // these files back - and nothing else. The list is the tree difference, so no `.meta` companion
    // that this Slice never changed is added, and every name is passed on literally: a path that ends
    // in a space is a real file, not a padded version of one. `exactFilesOnly` keeps the tree to those
    // exact names: a candidate that now holds a directory must not drag its children in with it.
    const restoreOptions = restoreSnapshotOptions(workspace, files)
    const restorePathsList = restoreOptions.paths
    const restoreTree = await currentTree({
      gitDir,
      workTree: workspace.root,
      sliceId,
      paths: restorePathsList,
      base,
      ignoreRules: restoreOptions.ignoreRules,
      literalPaths: restoreOptions.literalPaths,
      exactFilesOnly: restoreOptions.exactFilesOnly
    })
    // A path whose pre-revert bytes are not in that tree cannot be put back, and applying the patch
    // anyway would delete it for good. This is refused before the work tree is touched.
    await assertRestoreBasis({
      gitDir,
      root: workspace.root,
      sliceId,
      tree: restoreTree,
      paths: restorePathsList,
      read: typeof context?.readWorkTreeFile === 'function' ? context.readWorkTreeFile : readWorkTreeFile
    })
    if (revertDeliveryState !== null) {
      await assertRevertDeliveryWritersStopped({
        moduleDir, sliceId, expectedState: revertDeliveryState, context, hold
      })
    }
    // The first byte of the user's work tree: the same authorization, asked again right here.
    if (revertGrant !== null) {
      const problem = await revertGrantProblemOf({ moduleDir, sliceId, context, grant: revertGrant.grant })
      if (problem !== '') fail(`${sliceId} 这次退回在写入工作区前复核没过：${problem}；工作区没有动`)
    }
    // The first byte of the user's work tree is the next thing that happens: the whole target list is
    // proven once more, so a P4 fact that moved while the evidence was being proved stops the revert
    // with the work tree and module.json untouched.
    let p4PlanForApply = p4Plan
    if (p4Plan !== null) {
      const again = await p4PlanOf()
      if (!again.ok) {
        return {
          ok: false,
          needsUser: true,
          action: 'revert',
          sliceId,
          problems: again.problems,
          patchPath: toSlash(revertPatchPath),
          text: [
            `${sliceId} 的 P4 归属在预检之后变了：工作区和 module.json 都没有动。`,
            ...again.problems.map((problem) => `  ${problem}`)
          ].join('\n')
        }
      }
      const drift = compareRevertPlans(p4Plan.plans, again.plans)
      if (drift.length > 0) {
        return {
          ok: false,
          needsUser: true,
          action: 'revert',
          sliceId,
          problems: drift,
          patchPath: toSlash(revertPatchPath),
          text: [
            `${sliceId} 的 P4 归属在预检之后变了：工作区和 module.json 都没有动。`,
            ...drift.map((problem) => `  ${problem}`)
          ].join('\n')
        }
      }
      p4PlanForApply = again
    }
    // The proof above read the server again, so the stopped writers and the live project
    // authorization are asked once more right here: an authorization taken back while that read was
    // answering stops the first byte of the work tree too, and nothing is written after it.
    if (revertDeliveryState !== null) {
      await assertRevertDeliveryWritersStopped({
        moduleDir, sliceId, expectedState: revertDeliveryState, context, hold
      })
    }
    if (revertGrant !== null) {
      const problem = await revertGrantProblemOf({ moduleDir, sliceId, context, grant: revertGrant.grant })
      if (problem !== '') fail(`${sliceId} 这次退回在写入工作区前复核没过：${problem}；工作区没有动`)
    }
    // A revert of a Slice on the old path changes the same work area. With a shared authority it takes
    // the same occupation right before the first byte, under its own legacy authorization, and holds it
    // through the write-back, the recovery and the state write; an installation without that authority
    // changes nothing.
    if (revertDeliveryState === null && hold !== null) {
      const fresh = await readModule(moduleDir)
      const holdProblem = await writerHoldProblemOf({
        hold, context, module: fresh, slice: findSlice(fresh, sliceId), moduleDir, sliceId, intent: 'revert'
      })
      if (holdProblem !== '') {
        fail(`${sliceId} 这次退回没有拿到共享写区的排他占用：${holdProblem}。工作区没有动`)
      }
    }
    try {
      await applyReverse(workspace.root, revertPatchPath, {
        gitDir,
        tree: restoreTree,
        baseline: base,
        paths: restorePathsList,
        p4: workspace.vcs === 'p4'
      })
    } catch (error) {
      fail(`退回失败：${reasonOf(error)}`)
    }
    if (workspace.vcs === 'p4') {
      p4 = p4PlanForApply !== null
        ? await p4StrictRevertAfter({
          moduleDir, workspace, sliceId, plan: p4PlanForApply, context, expectedState: revertDeliveryState,
          grant: revertGrant
        })
        : {
          p4Reverted: [],
          p4Kept: [],
          clNumber: null,
          notes: ['普通原生 P4 路径只还原工作区文件内容，不自动改 P4 打开状态；已 check out 的文件请按需在 P4 中处理。']
        }
    }
  }
  const changedSummary = changedSummaryOf(files, p4)

  // An empty revert still writes the Slice to `reverted`; guard that state write with the same last
  // observation proof so a submission, close or concurrent registration during the slow steps stops it.
  if (revertDeliveryState !== null && files.length === 0) {
    await assertRevertDeliveryWritersStopped({
      moduleDir, sliceId, expectedState: revertDeliveryState, context, hold
    })
  }

  // The slow steps above are done; write the state back only while this Slice did not change.
  const latest = await readModule(moduleDir)
  const latestSlice = findSlice(latest, sliceId)
  // An empty revert of a Slice on the old path only writes the module state, which lives in the same
  // work area: with a shared authority the same occupation guards that write.
  if (revertDeliveryState === null && files.length === 0 && hold !== null) {
    const holdProblem = await writerHoldProblemOf({
      hold, context, module: latest, slice: latestSlice, moduleDir, sliceId, intent: 'revert'
    })
    if (holdProblem !== '') {
      fail(`${sliceId} 这次退回没有拿到共享写区的排他占用：${holdProblem}。工作区没有动`)
    }
  }
  const unchanged = revertDeliveryState !== null
    ? revertStateChangesOf(revertDeliveryState, revertStateOf(latest, latestSlice)).length === 0
    : (latestSlice.status === slice.status
      && (Array.isArray(latestSlice.checks) ? latestSlice.checks.length : 0) === checks.length
      && latestSlice.snapshots?.base === base)
  if (!unchanged) {
    return {
      ok: false,
      needsUser: true,
      action: 'revert',
      sliceId,
      ...p4OutcomesOf(p4),
      text: `工作区已经退回（${changedSummary}），但模块状态在这期间被别的动作改过，没记下来；请先 status 再和用户商量`
    }
  }

  // The state write is a business write too. The record it will be based on was just read, so the same
  // authorization is judged synchronously right here; the gate repeats it inside the lock, in the last
  // synchronous interval before the file is replaced (every retry included). A grant taken back after
  // the content went back stops the record instead of publishing a normal completion: what really
  // happened per file is returned, nothing is replayed.
  if (revertGrant !== null) {
    const problem = revertGrantProblemFor({
      moduleDir, module: latest, slice: latestSlice, sliceId, context, grant: revertGrant.grant
    })
    if (problem !== '') {
      return {
        ok: false,
        needsUser: true,
        action: 'revert',
        sliceId,
        ...p4OutcomesOf(p4),
        text: `工作区已经退回（${changedSummary}），但这次调用已经没有项目授权，模块状态没有记下来：${problem}；`
          + '不要重放，先 status 核对现场再和用户商量'
      }
    }
  }

  const at = currentTime(context)
  // An unexpected partial result is not a completion: the Slice keeps its status, its candidate and its
  // checks, the facts of what really happened per file are recorded under `revertPartial`, and the
  // ownership of every item that did not finish stays with this Slice. The same authorization gate
  // guards this write, exactly as it guards a normal completion.
  const p4Abnormal = p4.abnormal === true
  // A reverted Slice cannot go on, so a child still recorded as in flight is not in flight any more: its
  // timer goes away with the watch this write drops.
  const previousScheduleId = dispatchWatchScheduleIdOf(latestSlice)
  const writeModule = typeof context?.updateModule === 'function' ? context.updateModule : updateModule
  const stopped = []
  const keptDownstream = []
  let updated
  try {
    updated = await writeModule(moduleDir, latest.revision, (draft) => {
      const target = findSlice(draft, sliceId)
      if (p4Abnormal) {
        target.revertPartial = {
          at,
          quote: userQuote,
          patchPath: files.length === 0 ? null : revertPatchPath,
          fromCheck: last.n,
          files: [...files],
          changedSinceCheck: [...changedSinceCheck],
          clNumber: p4.clNumber ?? null,
          p4Reverted: [...p4.p4Reverted],
          p4Kept: [...p4.p4Kept],
          stopped: p4.stopped === true,
          p4Outcomes: p4.outcomes.map((item) => ({
            file: item.rel, outcome: item.outcome, reason: item.reason
          })),
          ...(delivery === null
            ? {}
            : { candidateId: delivery.candidateId, policyId: delivery.policyId, snapshotId: delivery.snapshotId })
        }
        // Only an item that really finished may lose this Slice; everything else keeps its ownership.
        releaseClOwnership(
          draft, workspace, sliceId,
          p4.outcomes.filter((item) => item.outcome === 'full').map((item) => item.rel)
        )
        return null
      }
      target.status = 'reverted'
      // Returning the Slice means nothing is waiting for any subagent of it any more.
      delete target.dispatchWatch
      target.revertedAt = at
      target.revertQuote = userQuote
      target.revert = {
        patchPath: files.length === 0 ? null : revertPatchPath,
        fromCheck: last.n,
        files: [...files],
        changedSinceCheck: [...changedSinceCheck],
        p4Reverted: [...p4.p4Reverted],
        p4Kept: [...p4.p4Kept],
        ...(p4.outcomes === undefined
          ? {}
          : {
            p4Outcomes: p4.outcomes.map((item) => ({
              file: item.rel, outcome: item.outcome, reason: item.reason
            }))
          }),
        ...(delivery === null
          ? {}
          : { candidateId: delivery.candidateId, policyId: delivery.policyId, snapshotId: delivery.snapshotId })
      }
      target.blockedReason = null
      // Only the strict per-item P4 flow still keeps `cls.files` ownership; the ordinary native path
      // does not manage a module changelist and leaves `cls` untouched.
      if (strictP4On(context, slice)) releaseClOwnership(draft, workspace, sliceId, files)
      // Downstream states come from this draft: another action may have changed them since the
      // module was read at the start of the action.
      for (const item of downstreamOf(draft, sliceId)) {
        // A Slice that never started cannot start anyway; it is left exactly as it is.
        if (item.status === 'planned') continue
        if (DOWNSTREAM_REMINDED.includes(item.status)) {
          keptDownstream.push({ id: String(item.id), status: String(item.status ?? ''), why: null })
          continue
        }
        if (item.status === 'blocked') {
          // A stop that is already waiting for the user carries its own reason and its own next action;
          // replacing it would throw away the question the user still has to answer.
          keptDownstream.push({
            id: String(item.id),
            status: String(item.status ?? ''),
            why: String(item.blockedReason?.kind ?? '')
          })
          continue
        }
        if (item.status === 'checking') {
          // A check is in flight: its own write-back owns the status and the pending record. Taking the
          // state over here would leave a pending check nobody can finish.
          keptDownstream.push({ id: String(item.id), status: String(item.status ?? ''), why: 'checking' })
          continue
        }
        const stop = stopSlice(draft, item.id, 'dependency-reverted', `${sliceId} 已退回`, at)
        const stoppedTarget = findSlice(draft, item.id)
        // The status this stop came from is what `resolve` has to put back; it is recorded under the name
        // the design gave it, and `stopSlice` keeps the same value as `fromStatus`.
        if (isPlainObject(stoppedTarget.blockedReason)) {
          stoppedTarget.blockedReason.previousStatus = stop.fromStatus
        }
        stopped.push({ id: String(item.id), fromStatus: String(stop.fromStatus ?? '') })
      }
      return null
    }, revertGrant === null || revertGrant.gate === null ? undefined : revertGrant.gate.optionsOf())
  } catch (error) {
    return {
      ok: false,
      needsUser: true,
      action: 'revert',
      sliceId,
      ...p4OutcomesOf(p4),
      text: `工作区已经退回（${changedSummary}），但模块状态没记下来：${reasonOf(error)}；请先 status 再和用户商量`
    }
  }

  if (p4Abnormal) {
    const outcomeText = (outcome) => (outcome === 'full'
      ? '完整退回'
      : (outcome === 'kept-open' ? '本地已退、打开状态主动保留' : '本地已退、服务端未退或未知'))
    const partialLines = [
      `${sliceId} 的退回没有做完，这次不记成正常退回：工作区已经退回（${changedSummary}）。`,
      ...p4.outcomes.map((item) => `  ${item.rel}：${outcomeText(item.outcome)}——${item.reason}`),
      `${sliceId} 的状态、候选和检查记录都原样保留；没有完整退回的文件，CL 权属仍记在 ${sliceId} 名下。`,
      `恢复材料：${toSlash(revertPatchPath)}（这次退回的反向补丁）`
        + `${delivery === null ? '' : `，候选 ${delivery.candidateId}、快照 ${delivery.snapshotId}`}。`,
      '不要重放：先 status 核对现场，再和用户商量下一步。'
    ]
    return {
      ok: false,
      needsUser: true,
      action: 'revert',
      sliceId,
      patchPath: files.length === 0 ? null : toSlash(revertPatchPath),
      files: [...files],
      changedSinceCheck: [...changedSinceCheck],
      ...p4OutcomesOf(p4),
      text: withDocWarning(partialLines.join('\n'), updated.docWarning)
    }
  }

  await cancelClearedReminder({
    context, agent: context?.exec?.agent, previousScheduleId, sliceAfter: findSlice(updated.module, sliceId)
  })
  notifyMetrics(context, (metrics) => {
    metrics.onModuleCommitted?.({ moduleDir, preModule: latest, postModule: updated.module, at })
    if (files.length > 0) {
      metrics.recordArtifacts?.({
        moduleDir,
        module: updated.module,
        sliceId,
        at,
        items: [{ category: 'other', relPath: `${sliceId}-revert.patch`, bytes: Buffer.byteLength(orderedText, 'latin1') }]
      })
    }
  })
  const lines = []
  if (files.length === 0) {
    lines.push(`${sliceId} 没有改动需要退回。`)
  } else {
    lines.push(`把 ${sliceId} 的改动退回去了（按第 ${last.n} 次检查的 patch）。`)
    lines.push(`退回的文件：${files.join('、')}`)
  }
  if (changedSinceCheck.length > 0) {
    lines.push(`检查之后工作区又有改动，这些没有退回、还在工作区里：${changedSinceCheck.join('、')}`)
  }
  if (stopped.length > 0) {
    lines.push(`依赖它的 ${stopped.map((item) => `${item.id}（原来是${statusText(item.fromStatus)}）`).join('、')} 改成等你决定；处理完用 resolve 解除。`)
  }
  if (keptDownstream.length > 0) {
    const described = keptDownstream.map((item) => {
      if (item.why === 'checking') return `${item.id}（正在检查，等它跑完再和用户商量）`
      if (typeof item.why === 'string' && item.why !== '') {
        const kind = BLOCKED_KIND_TEXT[item.why] ?? item.why
        return `${item.id}（本来就停着：${kind}）`
      }
      return `${item.id}（${statusText(item.status)}）`
    })
    lines.push(`下游这些 Slice 没有改，只提醒一下：${described.join('、')}。`)
  }
  if (p4.outcomes !== undefined) {
    const full = p4.outcomes.filter((item) => item.outcome === 'full').map((item) => item.rel)
    const localOnly = p4.outcomes.filter((item) => item.outcome === 'local-only').map((item) => item.rel)
    const keptOpen = p4.outcomes.filter((item) => item.outcome === 'kept-open').map((item) => item.rel)
    lines.push(`P4 逐件结果：完整退回 ${full.length} 个（${full.join('、') || '无'}）；`
      + `本地已退、服务端未退或未知 ${localOnly.length} 个（${localOnly.join('、') || '无'}）；`
      + `本地已退、打开状态主动保留 ${keptOpen.length} 个（${keptOpen.join('、') || '无'}）`)
    if (p4.stopped === true) lines.push('P4：有一项没有完整退回，余下的没有再写。')
  }
  if (p4.p4Reverted.length > 0) {
    lines.push(`P4：已经从 CL ${String(p4.clNumber)} 里撤掉：${p4.p4Reverted.join('、')}`)
  }
  if (p4.p4Kept.length > 0) {
    lines.push(`P4：这些文件还有别的改动，留在 CL 里没有 revert：${p4.p4Kept.join('、')}`)
  }
  for (const note of p4.notes) lines.push(`P4：${note}`)
  lines.push('这个 Slice 退回后不能重新开工；要重做请和用户商量重新安排')
  return {
    ok: true,
    action: 'revert',
    sliceId,
    patchPath: files.length === 0 ? null : toSlash(revertPatchPath),
    files: [...files],
    changedSinceCheck: [...changedSinceCheck],
    text: withDocWarning(lines.join('\n'), updated.docWarning)
  }
}
