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

import { join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { checkViewOf, readCheckRecord } from './check-record.js'
import { stopSlice } from './budget.js'
import { checkFilesOf } from './conflicts.js'
import {
  deliveryCandidateOf, deliveryChannelFixedOf, deliveryPolicyOf, deliveryProblemOf, deliveryWriterMayWrite,
  isTeamDelivery
} from './delivery-contract.js'
import {
  deliveryBusinessGrantOf, deliveryBusinessWriteProblemOf, formalDeliveryOn
} from './delivery-attempt.js'
import { writerStopCheckOf } from './delivery-collaboration.js'
import { deliveryCheckStateChangesOf, deliveryCheckStateOf } from './delivery-integration.js'
import { runGit } from './git.js'
import { cancelClearedReminder } from './dispatch-reminder.js'
import {
  compareRevertPlans, p4BaselineOpenedStateOf, p4BaselineRecordOf, p4RevertApply, p4RevertPlan
} from './delivery-p4.js'
import { toSlash, writeTextAtomic } from './fs-utils.js'
import { withDocWarning } from './module-actions.js'
import { BLOCKED_KIND_TEXT, SLICE_STATUS_TEXT } from './module-doc.js'
import { orderPatch } from './patch-order.js'
import { p4Settings, runP4 } from './p4.js'
import { readCheckPatch } from './review-pack.js'
import { applyReverse, diffNames, readWorkTreeFile } from './revert-git.js'
import { notifyMetrics } from './run-command.js'
import { skips } from './workflow.js'
import {
  applyCheckReverse, blobIdInTree, changedFiles, currentTree, diffCommits, ensureSnapshotRepo, pathKind,
  publishedRefCommit, restoreSnapshotOptions, snapshotDir, snapshotOptions, verifySnapshotCommit
} from './snapshot-git.js'
import { readModule, updateModule } from './store.js'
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
    trusted: context?.p4Trusted ?? {}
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
 * Refuse a revert before it writes the work tree when the delivery state moved or a possible writer
 * cannot be proven stopped. Only the trusted host observation is used; the target Slice's own pending
 * check is judged as a blocker here too, and no current-run exemption is ever passed.
 * @param options - `{ moduleDir, sliceId, expectedState, context }`
 */
async function assertRevertDeliveryWritersStopped({ moduleDir, sliceId, expectedState, context }) {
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
  if (stop.ok === true) return
  const why = Array.isArray(stop.problems) && stop.problems.length > 0
    ? stop.problems.join('；')
    : '可信宿主没有证明工作区里的写者已经停写'
  fail(`${sliceId} 现在不能退回：候选要用于回退前，必须先确认写者已停（${why}）`
    + `${stop.notCovered ? `；${stop.notCovered}` : ''}。工作区没有动`)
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
 * Action `revert`: reverse-apply the patch of the last check, stop the Slices that depend on it and
 * record the result.
 * @param params - `{ moduleDir, sliceId, userQuote }`
 * @param context - action context (`now`; `p4`, `updateModule` and `readWorkTreeFile` are test seams)
 * @returns `{ ok, action, text, ... }`; when the patch conflicts, `{ ok: false, needsUser: true }`
 *   and neither the work tree nor `module.json` is touched
 */
export async function revert(params = {}, context = {}) {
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
  const added = new Set(source.changed.filter((item) => item.status === 'A').map((item) => item.path))

  // The isolated exercise proves every P4 target before the first write: identity, the opened table,
  // the changelist and the recorded ownership of each file. One unknown answer stops the whole
  // revert, so nothing at all is written when a later file turns out to be unprovable.
  // One proof of every P4 target, asked from the server and from the module at this very moment:
  // the entrance reads it before anything is written, and the same proof is asked again right before
  // the first byte of the work tree, so a mapping, an owner, an action or a changelist that moved in
  // between stops the revert with nothing written.
  const p4PlanOf = () => p4RevertPlan({
    workspace,
    settings: p4Settings(workspace, context?.p4),
    items: source.changed.map((item) => ({ rel: String(item?.path ?? ''), status: String(item?.status ?? '') })),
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
    trusted: context?.p4Trusted ?? {}
  })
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
  // written; the same proof is asked again immediately before the reverse apply.
  const revertDeliveryState = isTeamDelivery(slice) ? revertStateOf(current, slice) : null
  if (revertDeliveryState !== null) {
    await assertRevertDeliveryWritersStopped({
      moduleDir, sliceId, expectedState: revertDeliveryState, context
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
        moduleDir, sliceId, expectedState: revertDeliveryState, context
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
        moduleDir, sliceId, expectedState: revertDeliveryState, context
      })
    }
    if (revertGrant !== null) {
      const problem = await revertGrantProblemOf({ moduleDir, sliceId, context, grant: revertGrant.grant })
      if (problem !== '') fail(`${sliceId} 这次退回在写入工作区前复核没过：${problem}；工作区没有动`)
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
        : await p4AfterRevert({ moduleDir, workspace, sliceId, files, added, context })
    }
  }
  const changedSummary = changedSummaryOf(files, p4)

  // An empty revert still writes the Slice to `reverted`; guard that state write with the same last
  // observation proof so a submission, close or concurrent registration during the slow steps stops it.
  if (revertDeliveryState !== null && files.length === 0) {
    await assertRevertDeliveryWritersStopped({
      moduleDir, sliceId, expectedState: revertDeliveryState, context
    })
  }

  // The slow steps above are done; write the state back only while this Slice did not change.
  const latest = await readModule(moduleDir)
  const latestSlice = findSlice(latest, sliceId)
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
      releaseClOwnership(draft, workspace, sliceId, files)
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
    }, revertGrant === null ? undefined : revertGrant.gate.optionsOf())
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
