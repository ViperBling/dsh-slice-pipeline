/**
 * Executable integration of several isolated branch deliveries into one independent Git area.
 *
 * This module is called by the trusted environment only; it is not a tool action and no request
 * parameter reaches it. It reads the branch originals the delivery ledger already received, reads the
 * branch commits from the trusted private roots, checks their common baseline, executor identities and
 * content, and merges the file differences from that baseline into the pre-registered integration
 * workspace of the Slice (`module.workspaces[slice.workspace]`). It refuses to write when a branch is
 * missing, when a baseline moved on, when the integration area is the user's primary workspace, when a
 * path escapes or traverses a link, when two branches collide on the same name, or when an existing
 * file would be overwritten that the baseline does not own.
 *
 * Nothing here writes the user's primary workspace, a branch's private area, the module records or a
 * Git index/stage. A successful call writes the merged files into the Slice's own registered
 * integration workspace and stores an integration record whose digests bind the common baseline, every
 * branch attempt/executor/original/content, the integrator and the merged content. The trusted
 * `deliveryIntegrationEvidence` port built by `createDeliveryIntegrationEvidence` answers the check
 * chain only when the live records, the integration record, the integration workspace and the check
 * snapshot all describe that same integration. The freeze, strong-review and acceptance chain is not
 * touched here; the integrator still hands in a normal delivery original and the check freezes a new
 * candidate under the existing rules.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runGit } from './git.js'
import { readModule } from './store.js'
import {
  inScope, isSafeRelative, pathKey, resolveAbsolute, toSlash, writeJsonAtomic
} from './fs-utils.js'
import {
  deliveryProblemOf, inputVersionDigestOf, isFormalBuiltinSlice, isTeamDelivery, deliveryInputVersionOf
} from './delivery-contract.js'
import {
  authorizationDigestOf, isolationBindingProblemOf, isolationDomainContainsPathOf, isolationDomainOverlapProblemOf,
  isolationPeerProblemOf, isolationProofOf, isolationSourceDisjointProblemOf
} from './delivery-isolation.js'
import { deliveryIntegrationScopeOf } from './delivery-integration.js'
import { snapshotDir } from './snapshot-git.js'
import { writerHoldOf, writerHoldReleaseOf } from './delivery-collaboration.js'
import { suspensionProblemOf } from './delivery-suspension.js'

/** Schema version of the on-disk integration record. */
export const INTEGRATION_RECORD_SCHEMA = 1

/** Directory under the module directory where integration records are kept. */
export const INTEGRATION_RECORD_DIR = 'integration-records'

const SHA256 = /^[0-9a-f]{64}$/
const SHA1 = /^[0-9a-f]{40}$/
const CLOSED_STATUSES = ['cancelled', 'replaced']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** SHA-256 hex digest of text or bytes. */
function sha256Of(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** Stable JSON with sorted object keys, so record digests do not depend on key order. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** The stable digest of one integration record, excluding its own digest field. */
function integrationRecordDigestOf(record) {
  if (!isPlainObject(record)) return ''
  const { recordSha256: _ignored, ...rest } = record
  return sha256Of(stableStringify(rest))
}

/** Whether a path is safe for a merge: relative, no traversal, not private module state or Git metadata. */
function safeMergePathOf(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return { path: '', problem: '路径为空' }
  const slash = toSlash(raw)
  if (!isSafeRelative(slash)) return { path: '', problem: `不是安全的相对路径：${raw}` }
  const segments = slash.split('/')
  if (segments.some((part) => part === '.git' || part.toLowerCase() === '.git')) {
    return { path: '', problem: `路径落在 Git 元数据目录里：${raw}` }
  }
  return { path: slash, problem: '' }
}

/** Read one path's stat without throwing for a missing entry. */
async function lstatOrNull(target) {
  try {
    return await lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

/** Resolve a real directory: absolute, existing, not a link, and stable under realpath. */
async function realDirectoryOf(value) {
  const raw = textOf(value)
  if (raw === '') return { root: '', problem: '没有给出目录路径' }
  if (!resolveAbsolute(raw)) return { root: '', problem: '目录路径不是绝对路径' }
  const resolved = resolveAbsolute(raw)
  let info = null
  try {
    info = await lstat(resolved)
  } catch (error) {
    return { root: '', problem: `目录读不到（${error?.code ?? error?.message ?? '未知错误'}）：${raw}` }
  }
  if (info.isSymbolicLink()) return { root: '', problem: `路径是符号链接或目录联接，不能当成独立目录：${raw}` }
  if (!info.isDirectory()) return { root: '', problem: `路径不是目录：${raw}` }
  let real = ''
  try {
    real = await realpath(resolved)
  } catch (error) {
    return { root: '', problem: `目录真实路径读不出来（${error?.code ?? error?.message ?? '未知错误'}）：${raw}` }
  }
  if (pathKey(real) !== pathKey(resolved)) {
    return { root: '', problem: `目录实际指向另一处（${real}），不能当成独立目录：${raw}` }
  }
  return { root: resolved, problem: '' }
}

/** Run one read-only Git command in a work tree. */
async function gitOutcome(cwd, args, { encoding = 'utf8', allowExitCodes = [0] } = {}) {
  return runGit(['-C', toSlash(cwd), ...args], { cwd, encoding, allowExitCodes })
}

/** Resolved commit id of one revision, or '' when Git cannot resolve it. */
async function gitCommitOf(cwd, revision) {
  const rev = textOf(revision)
  if (rev === '') return ''
  try {
    const outcome = await gitOutcome(cwd, ['rev-parse', '--verify', `${rev}^{commit}`], { allowExitCodes: [0, 128] })
    return outcome.code === 0 ? String(outcome.stdout ?? '').trim().toLowerCase() : ''
  } catch {
    return ''
  }
}

/** The HEAD commit of one work tree, or ''. */
async function gitHeadOf(cwd) {
  return gitCommitOf(cwd, 'HEAD')
}

/** Whether one commit is an ancestor of another (or equal). */
async function gitIsAncestorOf(cwd, ancestor, descendant) {
  if (ancestor === '' || descendant === '') return false
  try {
    const outcome = await gitOutcome(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], { allowExitCodes: [0, 1, 128] })
    return outcome.code === 0
  } catch {
    return false
  }
}

/** Raw bytes of one blob at one commit, or null when absent/unreadable. */
async function gitBlobOf(cwd, commit, path) {
  try {
    const outcome = await gitOutcome(cwd, ['cat-file', 'blob', `${commit}:${toSlash(path)}`], {
      encoding: 'buffer', allowExitCodes: [0, 1, 128]
    })
    if (outcome.code !== 0) return null
    return Buffer.isBuffer(outcome.stdout) ? outcome.stdout : Buffer.from(outcome.stdout ?? '')
  } catch {
    return null
  }
}

/** Non-empty untracked/modified entries of one work tree; a clean tree yields an empty list. */
async function gitDirtyEntriesOf(cwd) {
  try {
    const outcome = await gitOutcome(cwd, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'])
    return String(outcome.stdout ?? '').split('\0').filter((item) => item !== '')
  } catch {
    return null
  }
}

/** Changed paths between two commits, with the coarse status letter. */
async function gitChangesOf(cwd, base, commit) {
  const outcome = await gitOutcome(cwd, ['diff', '--name-status', '-z', '--no-renames', '--no-color', '--no-ext-diff', base, commit])
  const tokens = String(outcome.stdout ?? '').split('\0')
  const changes = []
  let status = null
  for (const token of tokens) {
    if (status === null) {
      const letter = String(token).trim()
      if (/^[A-Z][0-9]*$/.test(letter)) status = letter.charAt(0)
      continue
    }
    changes.push({ status, path: String(token) })
    status = null
  }
  return changes
}

/** Every entry of one commit tree, by path: `{ mode, type, oid }`. */
async function gitTreeEntriesOf(cwd, commit) {
  const outcome = await gitOutcome(cwd, ['ls-tree', '-r', '-z', commit])
  const map = new Map()
  for (const record of String(outcome.stdout ?? '').split('\0')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    map.set(record.slice(tab + 1), { mode: String(mode ?? ''), type: String(type ?? ''), oid: String(oid ?? '') })
  }
  return map
}

/**
 * The verifiable content digest of one Git baseline tree.
 *
 * It is computed from the complete, sorted `(path, mode, object)` listing of the tree, so it changes
 * when any baseline file, its mode or its bytes change and is independent of policy, revision or a
 * caller-claimed input-version digest. The trusted environment can compute it with this same helper
 * before it makes an integration plan; `integrateBranchDeliveries` recomputes it from the target root's
 * baseline commit and refuses when the plan does not match.
 * @param options - `{ root, commit }`: a Git work tree that can reach the baseline commit
 * @returns the lowercase sha256 hex digest, or `{ problem }` shape; see `baselineTreeDigestOf`
 */
export async function baselineTreeDigestOf({ root = '', commit = '' } = {}) {
  const dir = textOf(root)
  const rev = textOf(commit).toLowerCase()
  if (dir === '' || resolveAbsolute(dir) === '') return { ok: false, digest: '', problem: '没有给出可读的 Git 工作树（root）' }
  if (!SHA1.test(rev)) return { ok: false, digest: '', problem: '共同基准提交不是完整的 40 位提交号' }
  const resolved = await gitCommitOf(dir, rev)
  if (resolved === '' || resolved !== rev) return { ok: false, digest: '', problem: `共同基准提交 ${rev.slice(0, 12)} 在这个 Git 工作树里读不出来` }
  let entries
  try {
    entries = await gitTreeEntriesOf(dir, rev)
  } catch (error) {
    return { ok: false, digest: '', problem: `共同基准树读不出来：${String(error?.message ?? error)}` }
  }
  const rows = [...entries.entries()]
    .map(([path, entry]) => ({ path, mode: entry.mode, oid: entry.oid }))
    .sort((left, right) => (left.path < right.path ? -1 : (left.path > right.path ? 1 : 0)))
  return { ok: true, digest: sha256Of(stableStringify(rows)), problem: '' }
}

/** Whether one tree entry is a regular file Git can safely merge. */
function regularFileEntryOf(entry) {
  return isPlainObject(entry) && entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')
}

/** Whether one tree entry is a link or a submodule, both of which this merge refuses to carry. */
function linkOrSubmoduleEntryOf(entry) {
  return isPlainObject(entry) && (entry.mode === '120000' || entry.mode === '160000' || entry.type === 'commit')
}

/** Why one path cannot be merged because a parent/itself is a link in a Git tree; '' when safe. */
function treeLinkProblemOf(entries, path) {
  const segments = path.split('/')
  for (let index = 0; index < segments.length; index += 1) {
    const prefix = segments.slice(0, index + 1).join('/')
    const entry = entries.get(prefix)
    if (entry === undefined) continue
    if (linkOrSubmoduleEntryOf(entry)) {
      return `路径 ${path} 经过或本身是链接/子模块（${prefix}）：不能按普通文件整合`
    }
    if (index < segments.length - 1 && entry.type !== 'tree') {
      return `路径 ${path} 的上级 ${prefix} 不是目录：不能安全整合`
    }
  }
  return ''
}

/**
 * Read one changed file from a branch's private working area without following links.
 *
 * Every parent segment is checked with lstat first: a link or a non-directory there is refused instead
 * of being traversed. A missing file is returned as `missing` (a candidate deletion); a regular file
 * comes back as its raw bytes.
 * @param root - branch private area root
 * @param path - safe workspace-relative path
 * @returns `{ state: 'file'|'missing'|'unsafe', bytes, problem }`
 */
async function readWorktreeFileOf(root, path) {
  const segments = path.split('/')
  for (let index = 1; index < segments.length; index += 1) {
    const prefix = segments.slice(0, index).join('/')
    const info = await lstatOrNull(join(root, ...segments.slice(0, index)))
    if (info === null) return { state: 'missing', bytes: null, problem: '' }
    if (info.isSymbolicLink()) return { state: 'unsafe', bytes: null, problem: `路径 ${path} 的上级 ${prefix} 是符号链接/目录联接` }
    if (!info.isDirectory()) return { state: 'unsafe', bytes: null, problem: `路径 ${path} 的上级 ${prefix} 不是目录` }
  }
  const target = join(root, ...segments)
  const info = await lstatOrNull(target)
  if (info === null) return { state: 'missing', bytes: null, problem: '' }
  if (info.isSymbolicLink()) return { state: 'unsafe', bytes: null, problem: `路径 ${path} 是符号链接/目录联接` }
  if (!info.isFile()) return { state: 'unsafe', bytes: null, problem: `路径 ${path} 不是普通文件` }
  try {
    return { state: 'file', bytes: await readFile(target), executable: (info.mode & 0o111) !== 0, problem: '' }
  } catch (error) {
    return { state: 'unsafe', bytes: null, problem: `路径 ${path} 读不出来（${error?.code ?? '未知错误'}）` }
  }
}

/**
 * A verifiable digest of one branch's actual changes (path, status and resulting content sha256).
 * A host that snapshots a branch tree beforehand can compute the same value and pass it as
 * `plan.branches[].treeDigest` (or describe the same rows in `plan.branches[].changes`).
 * @param changes - `[{ path, status, branchSha256 }]`
 * @returns lowercase sha256 hex digest
 */
export function branchChangesDigestOf(changes) {
  const rows = (Array.isArray(changes) ? changes : [])
    .map((item) => ({
      path: textOf(item?.path),
      status: textOf(item?.status).toUpperCase(),
      sha256: textOf(item?.status).toUpperCase() === 'D' ? '' : textOf(item?.branchSha256 ?? item?.sha256).toLowerCase()
    }))
    .sort((left, right) => (left.path < right.path ? -1 : (left.path > right.path ? 1 : 0)))
  return sha256Of(stableStringify(rows))
}

/** One sorted, normalized path set as an array. */
function sortedPathsOf(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((item) => toSlash(String(item ?? '')).trim()).filter((item) => item !== ''))].sort()
}

/** Set equality of two normalized path lists. */
function samePathSetOf(left, right) {
  const a = sortedPathsOf(left)
  const b = sortedPathsOf(right)
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** A structured refusal of the merge API. */
function refused(problems, extra = {}) {
  return { ok: false, kind: 'refused', problems: [...new Set((Array.isArray(problems) ? problems : [problems]).map((item) => String(item)).filter((item) => item !== ''))], ...extra }
}

/** A conflict refusal that keeps the owner attribution of every colliding path. */
function conflicted(problems, conflicts) {
  return { ok: false, kind: 'conflict', problems: [...new Set(problems)], conflicts }
}

/**
 * Read and prove one branch attempt's registered original and its filesTouched list.
 * @param attempt - one received branch attempt record
 * @returns `{ bytes, filesTouched, resultPath, resultSha256, problem }`
 */
async function branchOriginalOf(attempt) {
  const attemptId = textOf(attempt?.attemptId)
  const recorded = isPlainObject(attempt?.result) ? attempt.result : null
  if (recorded === null) return { bytes: null, filesTouched: [], resultPath: '', resultSha256: '', problem: `支线 ${attemptId} 没有已收原件` }
  const registered = textOf(attempt.artifactPath)
  const resultPath = textOf(recorded.path)
  const resultSha256 = textOf(recorded.sha256).toLowerCase()
  if (registered === '' || resultPath === '' || !resolveAbsolute(registered) || !resolveAbsolute(resultPath)) {
    return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的登记目的地或原件路径缺失/不是绝对路径` }
  }
  if (pathKey(registered) !== pathKey(resultPath)) {
    return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的原件路径和登记目的地不一致（登记 ${registered}，收件 ${resultPath}）` }
  }
  if (!SHA256.test(resultSha256)) return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的收件记录没有可核的原件摘要` }
  let bytes
  try {
    bytes = await readFile(resultPath)
  } catch (error) {
    return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的原件读不到（${error?.code ?? '未知错误'}）` }
  }
  const digest = sha256Of(bytes)
  if (digest !== resultSha256) {
    return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的原件字节和收件记录对不上（记录 ${resultSha256.slice(0, 12)}，现在 ${digest.slice(0, 12)}）：内容被换过` }
  }
  let value
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的原件不是合法 JSON` }
  }
  if (!isPlainObject(value) || !Array.isArray(value.filesTouched)) {
    return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的原件里没有 filesTouched 列表` }
  }
  const filesTouched = []
  for (const item of value.filesTouched) {
    const checked = safeMergePathOf(item)
    if (checked.problem !== '') {
      return { bytes: null, filesTouched: [], resultPath, resultSha256, problem: `支线 ${attemptId} 的 filesTouched 里有不安全路径（${checked.problem}）` }
    }
    filesTouched.push(checked.path)
  }
  return { bytes, filesTouched: sortedPathsOf(filesTouched), resultPath, resultSha256, problem: '' }
}

/** The registered workspace name and root of one Slice, plus the module's primary workspace name. */
function sliceWorkspaceOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const names = Object.keys(workspaces)
  const primary = textOf(module?.primaryWorkspace) || names[0] || ''
  const name = textOf(slice?.workspace)
  const workspace = name !== '' && Object.hasOwn(workspaces, name) ? workspaces[name] : null
  return { name, workspace, primary, workspaces }
}

/**
 * Solve a list of path conflicts before anything is written.
 *
 * Every branch contributes `{ index, attemptId, taskId, executorRef, changes }`, where each change is
 * `{ path, status, baseSha256, branchSha256, bytes }`; `bytes` is null for a deletion. The answer names
 * every final path and every conflict with the owners of both sides, so a refused merge keeps complete
 * attribution instead of picking a winner.
 * @param branchEntries - per-branch changes
 * @param basePaths - every path of the common baseline tree
 * @returns `{ conflicts, finalFiles }`
 */
function mergePlanOf(branchEntries, basePaths) {
  const conflicts = []
  const byPath = new Map()
  for (const branch of branchEntries) {
    for (const change of branch.changes) {
      const owners = byPath.get(change.path) ?? []
      owners.push({ branch, change })
      byPath.set(change.path, owners)
    }
  }
  const finalFiles = new Map()
  for (const [path, owners] of byPath) {
    const signatures = new Set(owners.map(({ change }) => (
      change.status === 'D' ? 'deleted' : `present:${change.branchSha256}:${change.executable === true ? 'x' : '-'}`
    )))
    if (signatures.size > 1) {
      conflicts.push({
        kind: 'overlap',
        path,
        owners: owners.map(({ branch, change }) => ({
          attemptId: branch.attemptId, taskId: branch.taskId, executorRef: branch.executorRef,
          status: change.status, baseSha256: change.baseSha256, branchSha256: change.branchSha256
        }))
      })
      continue
    }
    const first = owners[0].change
    const present = first.status !== 'D'
    finalFiles.set(path, {
      path,
      state: present ? 'present' : 'deleted',
      status: first.status,
      sha256: present ? first.branchSha256 : '',
      baseSha256: first.baseSha256,
      bytes: present ? first.bytes : null,
      baseExecutable: first.baseExecutable === true,
      executable: present && first.executable === true,
      owners: owners.map(({ branch }) => ({
        attemptId: branch.attemptId, taskId: branch.taskId, executorRef: branch.executorRef
      }))
    })
  }
  // Case-insensitive name collisions between different spellings: on a case-insensitive file system one
  // would overwrite the other, and a merge must not decide which spelling survives.
  const byLower = new Map()
  for (const [path, info] of finalFiles) {
    if (info.state !== 'present') continue
    const lower = path.toLowerCase()
    const list = byLower.get(lower) ?? []
    list.push(path)
    byLower.set(lower, list)
  }
  for (const [, paths] of byLower) {
    if (paths.length < 2) continue
    const owners = paths.flatMap((path) => (finalFiles.get(path)?.owners ?? []).map((owner) => ({ ...owner, path })))
    conflicts.push({ kind: 'name-collision', paths: [...paths].sort(), owners })
  }
  // A present path whose lower-cased name matches a baseline path spelled differently is a silent
  // overwrite on a case-insensitive file system unless the baseline entry is the same path.
  const baseLower = new Map()
  for (const path of basePaths) {
    const list = baseLower.get(path.toLowerCase()) ?? []
    list.push(path)
    baseLower.set(path.toLowerCase(), list)
  }
  for (const [path, info] of finalFiles) {
    if (info.state !== 'present') continue
    const variants = (baseLower.get(path.toLowerCase()) ?? []).filter((item) => item !== path)
    if (variants.length === 0) continue
    const allDeleted = variants.every((variant) => finalFiles.get(variant)?.state === 'deleted')
    if (allDeleted) continue
    conflicts.push({
      kind: 'name-collision', paths: [path, ...variants].sort(),
      owners: [
        ...(info.owners ?? []).map((owner) => ({ ...owner, path })),
        ...variants.map((variant) => ({ path: variant, attemptId: 'baseline', taskId: '', executorRef: '' }))
      ]
    })
  }
  // File/directory collisions: one branch adding `a` while another adds `a/b` cannot both be materialised.
  const presentPaths = [...finalFiles.values()].filter((info) => info.state === 'present').map((info) => info.path)
  for (const path of presentPaths) {
    const prefix = `${path}/`
    const below = presentPaths.filter((other) => other.startsWith(prefix))
    if (below.length > 0) {
      conflicts.push({
        kind: 'path-collision', path, paths: [path, ...below].sort(),
        owners: [
          ...(finalFiles.get(path)?.owners ?? []).map((owner) => ({ ...owner, path })),
          ...below.flatMap((other) => (finalFiles.get(other)?.owners ?? []).map((owner) => ({ ...owner, path: other })))
        ]
      })
    }
  }
  // Existing baseline paths that would collide with an added path: the baseline file/dir stays.
  for (const path of presentPaths) {
    const info = finalFiles.get(path)
    if (info.status !== 'A') continue
    const baseVariants = basePaths.filter((item) => item === path || item.startsWith(`${path}/`)
      || item.toLowerCase() === path.toLowerCase())
    for (const variant of baseVariants) {
      if (finalFiles.get(variant)?.state === 'deleted') continue
      conflicts.push({
        kind: 'baseline-collision', path, paths: [path, variant].sort(),
        owners: [
          ...(info.owners ?? []).map((owner) => ({ ...owner, path })),
          { path: variant, attemptId: 'baseline', taskId: '', executorRef: '' }
        ]
      })
    }
    const segments = path.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      const parent = segments.slice(0, index).join('/')
      if (!basePaths.includes(parent)) continue
      if (finalFiles.get(parent)?.state === 'deleted') continue
      conflicts.push({
        kind: 'baseline-collision', path, paths: [path, parent].sort(),
        owners: [
          ...(info.owners ?? []).map((owner) => ({ ...owner, path })),
          { path: parent, attemptId: 'baseline', taskId: '', executorRef: '' }
        ]
      })
    }
  }
  return { conflicts, finalFiles }
}

/**
 * Why the target work tree is not exactly the clean common baseline, or a Chinese problem / ''.
 * @param targetRoot - independent integration workspace root
 * @param baseCommit - common baseline commit
 * @returns `{ problem }`
 */
async function targetBaselineStateOf(targetRoot, baseCommit) {
  const head = await gitHeadOf(targetRoot)
  if (head === '') return { problem: `整合工作区 ${targetRoot} 读不出当前 Git 提交（HEAD）` }
  if (head !== baseCommit) {
    return { problem: `整合工作区 ${targetRoot} 不在共同基准上（HEAD ${head.slice(0, 12)}，共同基准 ${baseCommit.slice(0, 12)}）：先核对现场，不在移动过的区域上整合` }
  }
  const dirty = await gitDirtyEntriesOf(targetRoot)
  if (dirty === null) return { problem: `整合工作区 ${targetRoot} 的 Git 状态读不出来` }
  if (dirty.length > 0) {
    return { problem: `整合工作区 ${targetRoot} 不是干净的共同基准（有 ${dirty.length} 项未提交或未忽略的改动）：先保留现场，不能在它上面覆盖整合` }
  }
  return { problem: '' }
}

/**
 * Why the module or the target Slice may not be written by an integration right now, or [].
 *
 * It applies the shared suspension gate, the closed-module rule, the implementation/fix phase rule and
 * the Slice's registered write scope (`fs-utils.inScope`, missing scope is never open). The interrupting
 * Slice of a suspended module passes the suspension gate only once its trusted interruption record is
 * active, exactly as `suspensionProblemOf` allows; a stopping module or a paused original Slice does not.
 * @param options - `{ module, slice, paths }`: `paths` are the workspace-relative files about to be written
 * @returns Chinese problem sentences
 */
function integrationLiveGuardsOf({ module, slice, paths = [] } = {}) {
  const problems = []
  const sliceId = textOf(slice?.id)
  const closedAt = textOf(module?.closedAt)
  if (closedAt !== '') problems.push(`模块已经结束（${closedAt}）：不能再整合分路或写入独立整合区`)
  const status = textOf(slice?.status)
  if (status !== 'implementing' && status !== 'fixing') {
    problems.push(`${sliceId || '这一片'} 当前状态是「${status || '未写'}」：分路整合只允许在实施（implementing）或修复（fixing）阶段写入`)
  }
  const suspended = suspensionProblemOf(module, { action: 'integration', sliceId, params: {} })
  if (suspended !== null) problems.push(suspended)
  const scope = Array.isArray(slice?.scope)
    ? slice.scope.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []
  if (scope.length === 0) {
    problems.push(`${sliceId || '这一片'} 没有登记写入范围（scope 为空）：缺范围不放行分路整合写入`)
  } else {
    const outside = [...new Set((Array.isArray(paths) ? paths : []).map((item) => toSlash(String(item ?? ''))).filter((item) => item !== ''))]
      .filter((path) => !inScope(path, scope))
    if (outside.length > 0) {
      problems.push(`${sliceId || '这一片'} 的整合改到了批准范围之外：${outside.join('、')} 不在 scope（${scope.join('、')}）里；范围之外的写入一律拒绝`)
    }
  }
  return [...new Set(problems)]
}

/**
 * The comparable state of one Slice that must not move while an integration is being written.
 * It covers the common baseline, workspace, policy, candidate and every attempt record (executors,
 * originals, statuses), so a registration, receipt or policy write landing during the merge is seen as
 * a concurrent change instead of being silently absorbed.
 * @param slice - one Slice record
 * @returns lowercase sha256 hex digest
 */
function sliceIntegrationStateDigestOf(slice) {
  return sha256Of(stableStringify({
    workspace: textOf(slice?.workspace),
    status: textOf(slice?.status),
    scope: Array.isArray(slice?.scope) ? slice.scope : [],
    suspension: slice?.suspension ?? null,
    interruption: slice?.interruption ?? null,
    snapshotsBase: textOf(slice?.snapshots?.base),
    policy: slice?.deliveryV2?.policy ?? null,
    baseline: slice?.deliveryV2?.baseline ?? null,
    candidate: slice?.deliveryV2?.candidate ?? null,
    attempts: Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  }))
}

/**
 * Execute the merge of all received same-step branches into the Slice's registered integration area.
 *
 * The trusted environment calls this before the integrator hands in its delivery original. `plan` is
 * trusted host input, never a tool request: it names the common baseline, the integration authorization,
 * the isolation proof of the integration workspace, every branch's private root and commit, and the
 * integrator attempt/executor. The call refuses (and writes nothing) when any binding does not match the
 * live records and Git reality, when a path would escape/overwrite, or when branches conflict. On success
 * the merged bytes are written only into that registered non-primary integration workspace, and a record
 * is stored under the module directory for the trusted evidence port.
 * @param options - `{ moduleDir, module = null, sliceId = '', attemptId = '', plan = null, context = null }`
 * @returns `{ ok, kind, problems, conflicts?, record?, recordPath?, recordSha256?, filesTouched?, integrated? }`
 */
export async function integrateBranchDeliveries({
  moduleDir = '', module = null, sliceId = '', attemptId = '', plan = null, context = null
} = {}) {
  if (!isPlainObject(plan)) return refused('没有给出受信整合计划（plan）；整合只能由受信环境按共同基准发起')
  const moduleDirText = textOf(moduleDir) || textOf(plan.moduleDir)
  if (moduleDirText === '' || !resolveAbsolute(moduleDirText)) return refused('没有给出模块目录（moduleDir）')
  const resolvedModuleDir = resolveAbsolute(moduleDirText)
  let liveModule = module
  if (!isPlainObject(liveModule)) {
    try {
      liveModule = await readModule(resolvedModuleDir)
    } catch (error) {
      return refused(`读不到模块记录：${String(error?.message ?? error)}`)
    }
  }
  const wantedSlice = textOf(sliceId) || textOf(plan.sliceId)
  if (wantedSlice === '') return refused('没有给出片编号（sliceId）')
  if (textOf(plan.sliceId) !== '' && textOf(plan.sliceId) !== wantedSlice) return refused('受信整合计划的片编号和这次调用对不上')
  const slice = (Array.isArray(liveModule.slices) ? liveModule.slices : []).find((item) => textOf(item?.id) === wantedSlice)
  if (!slice) return refused(`模块里没有 ${wantedSlice}`)
  const entryRevision = Number.isInteger(liveModule.revision) ? liveModule.revision : null
  if (entryRevision === null) return refused('模块记录没有版本号（revision）：不能确认整合期间的并发写入，先核对 module.json')
  const entrySliceState = sliceIntegrationStateDigestOf(slice)
  const entryGuards = integrationLiveGuardsOf({ module: liveModule, slice })
  if (entryGuards.length > 0) return refused(entryGuards)
  const deliveryProblem = deliveryProblemOf(slice)
  if (deliveryProblem !== null) return refused(deliveryProblem)
  if (!isTeamDelivery(slice)) return refused(`${wantedSlice} 不在 V2 交付协议上：不能走分路整合`)
  if (!isFormalBuiltinSlice(slice)) {
    return refused(`${wantedSlice} 还没有按正式内置受控方式开工（缺少 formalBuiltin 选择或受控执行痕迹）：分路整合只用于正式 V2，旧试验保持原路径`)
  }
  const generation = Number.isInteger(liveModule.planGeneration) ? liveModule.planGeneration : 1
  if (plan.planGeneration !== undefined && plan.planGeneration !== generation) {
    return refused(`受信整合计划的计划代次（${String(plan.planGeneration)}）和模块当前代次（${generation}）对不上`)
  }
  const integratorId = textOf(plan?.integrator?.attemptId) || textOf(attemptId)
  const wantedAttempt = textOf(attemptId) || textOf(plan?.integrator?.attemptId)
  if (integratorId === '' || wantedAttempt === '' || integratorId !== wantedAttempt) {
    return refused('没有给出明确的整合尝试编号（attemptId），或受信计划里的整合尝试和调用对不上')
  }
  const attempts = Array.isArray(slice.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const currentAttempt = attempts.find((item) => textOf(item?.attemptId) === integratorId) ?? null
  if (currentAttempt === null) return refused(`这一片没有整合尝试 ${integratorId}`)
  if (textOf(currentAttempt.channel) === 'external') return refused(`整合尝试 ${integratorId} 是外部通道，不能写入独立整合区`)
  if (CLOSED_STATUSES.includes(textOf(currentAttempt.status))) {
    return refused(`整合尝试 ${integratorId} 已经关闭（${textOf(currentAttempt.status)}），不能在关闭的尝试上整合`)
  }
  if (textOf(currentAttempt.status) !== 'received') {
    return refused(`整合尝试 ${integratorId} 还没有正式收件（现在的状态是「${textOf(currentAttempt.status) || '未写'}」）：`
      + '整合者必须先交出整合清单原件并走正式 delivery-attempt receive，受信宿主随后在 check 前代这名独立执行者执行合并')
  }
  if (textOf(currentAttempt.role) !== 'tasker') return refused(`整合尝试 ${integratorId} 不是 Tasker 执行：整合必须由一名受信的执行者完成`)
  if (Number.isInteger(currentAttempt.planGeneration) && currentAttempt.planGeneration !== generation) {
    return refused(`整合尝试 ${integratorId} 属于别的计划代次`)
  }
  if (textOf(plan?.integrator?.taskId) !== '' && textOf(plan.integrator.taskId) !== textOf(currentAttempt.taskId)) {
    return refused('受信整合计划里的整合任务编号和尝试记录对不上')
  }

  // ---- same-step scope: every received branch has to be covered, and nothing unresolved may hide ----
  const scope = deliveryIntegrationScopeOf(slice, { attemptId: integratorId, generation })
  if (!scope.known) return refused(`读不出整合尝试 ${integratorId} 对应的段轮范围`)
  if (scope.laterReceived.length > 0) {
    return refused(`整合尝试 ${integratorId} 不是同一段轮里最新的已收件尝试：后面还有 ${scope.laterReceived.map((item) => textOf(item.attemptId)).join('、')}，补全指示后重新交付`)
  }
  if (scope.open.length > 0 || scope.closed.length > 0 || scope.unsettled.length > 0 || scope.unidentified.length > 0) {
    return refused('同一段轮还有未收件/未核清的尝试：先由可信停写核对处理，不能把它们当成没有支线')
  }
  const planBranches = Array.isArray(plan.branches) ? plan.branches : null
  if (planBranches === null || planBranches.length === 0) return refused('受信整合计划没有列出分路（branches）')
  const planBranchIds = planBranches.map((item) => textOf(item?.attemptId))
  if (planBranchIds.some((id) => id === '') || new Set(planBranchIds).size !== planBranchIds.length) {
    return refused('受信整合计划的分路列表里有空编号或重复编号')
  }
  const scopeBranchIds = scope.branches.map((item) => textOf(item.attemptId))
  if (scope.branches.length === 0) return refused('这一轮没有待整合的已收分路：不需要按分路整合执行')
  const missingBranches = scopeBranchIds.filter((id) => !planBranchIds.includes(id))
  if (missingBranches.length > 0) {
    return refused(`漏了分支：${missingBranches.join('、')} 已经收件但不在这次整合计划里；所有分路都必须逐一纳入`)
  }
  const extraBranches = planBranchIds.filter((id) => !scopeBranchIds.includes(id))
  if (extraBranches.length > 0) return refused(`整合计划里的 ${extraBranches.join('、')} 不是当前待整合的分路（可能已被覆盖、属于别的段轮或不存在）`)
  const branchAttemptById = new Map(scope.branches.map((item) => [textOf(item.attemptId), item]))
  const currentTask = textOf(currentAttempt.taskId)
  const currentExecutor = textOf(currentAttempt.executorRef)
  const currentRunAttempt = textOf(currentAttempt.executorRun?.attemptId)
  if (currentExecutor === '') return refused('整合尝试没有登记实际执行者（executorRef）：不能证明整合者身份')
  if (currentRunAttempt !== '' && currentRunAttempt !== integratorId) {
    return refused(`整合尝试 ${integratorId} 的执行运行记录属于另一次尝试（${currentRunAttempt}）：身份对不上`)
  }
  if (currentTask === '') return refused('整合尝试没有登记任务编号')

  // ---- common baseline: the Git commit plus a verifiable content digest of its complete tree ----
  // `baseline.sha256` is NOT the policy-specific input-version digest: it is the tree digest the host
  // computes with `baselineTreeDigestOf`, recomputed from the target root below. The per-attempt input
  // version digest is checked separately, so a moved policy/candidate can never pass as the same base.
  const baseline = isPlainObject(plan.baseline) ? plan.baseline : {}
  const baseCommit = textOf(baseline.commit).toLowerCase()
  const baselineDigest = textOf(baseline.sha256).toLowerCase()
  if (!SHA1.test(baseCommit)) return refused('受信整合计划没有给出有效的共同基准提交（baseline.commit）')
  if (!SHA256.test(baselineDigest)) return refused('受信整合计划没有给出有效的共同基准树摘要（baseline.sha256）')
  const deliveryBaseline = isPlainObject(slice.deliveryV2.baseline) ? slice.deliveryV2.baseline : null
  const baselineHead = textOf(deliveryBaseline?.head).toLowerCase()
  const baselineState = textOf(deliveryBaseline?.headState)
  if (baselineHead === '' || baselineState !== 'commit') {
    return refused(`${wantedSlice} 开工时没有登记真实 Git 共同基准提交（deliveryV2.baseline.head/headState）：不能在不可核的基准上整合`)
  }
  if (baselineHead !== baseCommit) {
    return refused(`基准漂移：受信计划给的共同基准 ${baseCommit.slice(0, 12)} 和这一片登记的开工基准 ${baselineHead.slice(0, 12)} 不一致`)
  }
  const snapshotBase = textOf(slice.snapshots?.base)
  if (snapshotBase === '') return refused(`${wantedSlice} 没有改前基准快照（snapshots.base），不能确认整合对应哪一版`)
  const liveInput = deliveryInputVersionOf(liveModule, slice)
  if (!liveInput.ok) return refused(`读不出当前输入版本：${liveInput.problem}`)
  const liveDigest = inputVersionDigestOf(liveInput.version)
  const inputDigest = inputVersionDigestOf(currentAttempt.inputVersion)
  if (inputDigest === '' || liveDigest !== inputDigest) {
    return refused(`基准漂移：这一片当前的输入版本（${liveDigest.slice(0, 12) || '读不出'}）已经不是整合尝试登记的输入版本（${inputDigest.slice(0, 12) || '读不出'}）；分路结果不能按旧输入拼进当前候选`)
  }
  for (const attempt of [currentAttempt, ...scope.branches]) {
    const kind = textOf(attempt.inputVersion?.kind)
    const digest = inputVersionDigestOf(attempt.inputVersion)
    if (kind !== 'baseline' || digest === '') {
      return refused(`尝试 ${textOf(attempt.attemptId)} 登记的不是实施基准输入版本（kind=${kind || '未写'}）：分路整合只按共同实施基准执行`)
    }
    if (digest !== inputDigest) {
      return refused(`基准漂移：尝试 ${textOf(attempt.attemptId)} 登记的输入版本 ${digest.slice(0, 12)} 和共同基准的输入版本 ${inputDigest.slice(0, 12)} 不一致`)
    }
  }

  // ---- integrator authorization & identity ----
  const source = textOf(plan.source)
  if (source !== 'host' && source !== 'isolated-fixture') return refused('受信整合计划的来源不明（source 应为 host 或 isolated-fixture）')
  const hostId = textOf(plan.hostId)
  if (hostId === '') return refused('受信整合计划没有给出执行主机（hostId）')
  const fixtureId = textOf(plan.fixtureId)
  if (source === 'isolated-fixture' && fixtureId === '') return refused('隔离夹具的整合计划缺少夹具标识（fixtureId）')
  if (source === 'host' && typeof context?.deliveryIntegrationAuthorization !== 'function') {
    return refused('受信宿主的整合必须提供当前授权复核（deliveryIntegrationAuthorization）：'
      + '只凭整合计划里的 authorization 字段或磁盘上的 JSON 不能证明授权仍然有效')
  }
  const authorization = isPlainObject(plan.authorization) ? plan.authorization : null
  if (authorization === null || textOf(authorization.id) === '' || textOf(authorization.quote) === '') {
    return refused('整合缺少另获授权的独立授权记录（authorization.id / authorization.quote）')
  }
  const workspace = sliceWorkspaceOf(liveModule, slice)
  if (textOf(authorization.workspace) !== workspace.name || workspace.name === '') {
    return refused(`整合授权记录没有明确绑定到这一片登记的独立工作区（authorization.workspace 应为 ${workspace.name || '未写'}）`)
  }
  if (!Number.isInteger(authorization.moduleRevision) || authorization.moduleRevision !== entryRevision) {
    return refused(`整合授权记录绑定的模块版本（${String(authorization.moduleRevision ?? '未写')}）和当前模块版本（${entryRevision}）对不上：授权已过期或模块记录变过，重新取得授权后再整合`)
  }
  if (textOf(authorization.sliceId) !== wantedSlice) {
    return refused(`整合授权记录没有绑定到这一片（authorization.sliceId 应为 ${wantedSlice}）：授权范围对不上`)
  }
  if (textOf(authorization.moduleDir) !== '' && pathKey(authorization.moduleDir) !== pathKey(resolvedModuleDir)) {
    return refused('整合授权记录绑定的模块目录和这次整合不是同一个模块')
  }
  if (plan.integrator && textOf(plan.integrator.executorRef) !== '' && textOf(plan.integrator.executorRef) !== currentExecutor) {
    return refused(`换人：受信计划里的整合者执行身份（${textOf(plan.integrator.executorRef)}）和整合尝试记录的（${currentExecutor}）对不上`)
  }
  for (const branchAttempt of scope.branches) {
    const branchId = textOf(branchAttempt.attemptId)
    const entry = planBranches.find((item) => textOf(item?.attemptId) === branchId)
    const branchExecutor = textOf(branchAttempt.executorRef)
    if (branchExecutor === '') return refused(`分路尝试 ${branchId} 没有登记实际执行者（executorRef）：整合者无法与分路写入者区分`)
    const branchRunAttempt = textOf(branchAttempt.executorRun?.attemptId)
    if (branchRunAttempt !== '' && branchRunAttempt !== branchId) {
      return refused(`分路尝试 ${branchId} 的执行运行记录属于另一次尝试（${branchRunAttempt}）：身份对不上`)
    }
    if (textOf(entry.executorRef) !== '' && textOf(entry.executorRef) !== branchExecutor) {
      return refused(`换人：受信计划里分路 ${branchId} 的执行身份和尝试记录对不上`)
    }
    if (branchExecutor === currentExecutor) {
      return refused(`换人：当前整合尝试 ${integratorId} 和分路 ${branchId} 登记的是同一个执行者（${branchExecutor}）；整合者必须是未参与分路写入的另一名执行者`)
    }
    if (textOf(branchAttempt.taskId) === currentTask) {
      return refused(`整合任务 ${currentTask} 和分路 ${branchId} 是同一个任务；整合必须由未参与分路写入的另一名执行者单独完成`)
    }
    if (isPlainObject(currentAttempt.executorIdentity) && isPlainObject(branchAttempt.executorIdentity)
      && JSON.stringify(currentAttempt.executorIdentity) === JSON.stringify(branchAttempt.executorIdentity)) {
      return refused(`换人：当前整合尝试和分路 ${branchId} 的执行身份完全相同；整合者不能是分路写入者`)
    }
    if (textOf(entry.taskId) !== '' && textOf(entry.taskId) !== textOf(branchAttempt.taskId)) {
      return refused(`分路 ${branchId} 的任务编号和受信计划对不上`)
    }
  }

  // ---- integration workspace: registered, non-primary, disjoint from every other workspace root ----
  if (workspace.name === '' || workspace.workspace === null) {
    return refused(`${wantedSlice} 登记的 workspace 读不出来，不能确认独立整合区`)
  }
  if (workspace.workspaces[workspace.name]?.vcs !== 'git') {
    return refused(`工作区 ${workspace.name} 不是 Git 工作区：正式分路整合只支持 Git`)
  }
  if (workspace.name === workspace.primary) {
    return refused(`这一片登记在模块主工作区（${workspace.name}，用户主区）：不能把用户主区当分路整合目标；请预先为这一片登记独立的 Git integration 工作区，旧试验路径不变`)
  }
  const targetReal = await realDirectoryOf(workspace.workspace.root)
  if (targetReal.problem !== '') return refused(`整合工作区 ${workspace.name} 不可用：${targetReal.problem}`)
  const targetRoot = targetReal.root
  if (textOf(plan.target?.workspaceName) !== '' && textOf(plan.target.workspaceName) !== workspace.name) {
    return refused('受信整合计划指向的工作区和这一片登记的 workspace 不一致')
  }
  if (textOf(plan.target?.root) !== '' && pathKey(plan.target.root) !== pathKey(targetRoot)) {
    return refused('受信整合计划里的整合区根目录和这一片登记工作区的真实根目录不一致')
  }
  const allWorkspaceRoots = []
  for (const [name, item] of Object.entries(workspace.workspaces)) {
    const resolvedRoot = await realDirectoryOf(item?.root)
    if (resolvedRoot.problem !== '') return refused(`模块工作区 ${name} 不可用：${resolvedRoot.problem}`)
    allWorkspaceRoots.push({ name, root: resolvedRoot.root })
  }
  const otherWorkspaceRoots = allWorkspaceRoots.filter((item) => item.name !== workspace.name).map((item) => item.root)
  for (const other of allWorkspaceRoots) {
    if (other.name === workspace.name) continue
    if (pathKey(other.root) === pathKey(targetRoot)) {
      return refused(`整合工作区 ${workspace.name} 和 ${other.name} 指向同一个真实目录，不能算独立区`)
    }
  }

  // ---- trusted isolation proof of the integration workspace ----
  const isolationParsed = isolationProofOf(plan.isolation)
  if (isolationParsed.problem !== '') return refused(`整合区缺少受信的隔离证明：${isolationParsed.problem}`)
  const isolation = isolationParsed.proof
  const bindingFacts = {
    moduleDir: resolvedModuleDir,
    planGeneration: generation,
    sliceId: wantedSlice,
    taskId: currentTask,
    attemptId: integratorId,
    requestId: textOf(currentAttempt.requestId),
    phase: 'integration',
    intent: 'write',
    protocol: 'team-v2',
    actor: { sessionId: textOf(currentAttempt.session) },
    // isolationBindingProblemOf compares the proof's `inputDigest` with the writer's own input-version
    // digest; the shared baseline tree digest is bound separately (`baseline.sha256`) and recomputed.
    baselineDigest: inputDigest,
    authorization,
    installation: { installId: isolation.installId, hostId: isolation.hostId }
  }
  const bindingProblem = isolationBindingProblemOf(isolation, bindingFacts)
  if (bindingProblem !== '') return refused(`整合区的隔离证明和这次整合对不上：${bindingProblem}`)
  if (pathKey(isolation.moduleDir) !== pathKey(resolvedModuleDir) || isolation.sliceId !== wantedSlice
    || isolation.planGeneration !== generation || isolation.taskId !== currentTask
    || isolation.attemptId !== integratorId || isolation.baseline.commit !== baseCommit
    || isolation.baseline.sha256 !== baselineDigest || isolation.inputDigest !== inputDigest
    || isolation.authorizationDigest !== authorizationDigestOf(authorization)) {
    return refused('整合区的隔离证明绑定的模块、片、任务、尝试、基准或授权和这次整合不一致')
  }
  const recomputedBaseline = await baselineTreeDigestOf({ root: targetRoot, commit: baseCommit })
  if (!recomputedBaseline.ok) return refused(`共同基准树摘要复核失败：${recomputedBaseline.problem}`)
  if (recomputedBaseline.digest !== baselineDigest) {
    return refused(`基准漂移：受信计划给的共同基准树摘要（${baselineDigest.slice(0, 12)}）和整合工作区 ${baseCommit.slice(0, 12)} 的实际树摘要（${recomputedBaseline.digest.slice(0, 12)}）不一致`)
  }
  if (pathKey(isolation.domain.realRoot) !== pathKey(targetRoot)) {
    return refused(`整合区的隔离证明指向的独立根（${isolation.domain.realRoot}）和这一片登记工作区的真实根（${targetRoot}）不一致`)
  }
  const containsProblem = isolationDomainContainsPathOf(isolation, targetRoot)
  if (containsProblem !== '') return refused(containsProblem)
  const disjointProblem = isolationSourceDisjointProblemOf(isolation, otherWorkspaceRoots)
  if (disjointProblem !== '') return refused(`整合区的隔离写域不能和用户主区或其他已登记工作区重叠：${disjointProblem}`)

  // ---- branch private roots: real, independent directories outside every registered workspace ----
  const branchRoots = []
  for (const entry of planBranches) {
    const branchId = textOf(entry.attemptId)
    const resolved = await realDirectoryOf(entry.root)
    if (resolved.problem !== '') return refused(`分路 ${branchId} 的私有区不可用：${resolved.problem}`)
    const root = resolved.root
    for (const registered of allWorkspaceRoots) {
      if (pathKey(registered.root) === pathKey(root) || pathKey(root).startsWith(`${pathKey(registered.root)}/`)) {
        return refused(`分路 ${branchId} 的私有区落在已登记工作区 ${registered.name} 里（${root}）：分路必须写在独立的私区，不能拿已登记工作区当分路`)
      }
    }
    for (const other of branchRoots) {
      if (pathKey(other.root) === pathKey(root)) return refused(`分路 ${branchId} 和 ${other.attemptId} 用了同一个私有区：不能并写后冒充两路`)
    }
    if (pathKey(root) === pathKey(targetRoot)) return refused(`分路 ${branchId} 的私有区和整合区是同一个目录`)
    if (entry.isolation !== undefined && entry.isolation !== null) {
      const branchProof = isolationProofOf(entry.isolation)
      if (branchProof.problem !== '') return refused(`分路 ${branchId} 的隔离证明不可信：${branchProof.problem}`)
      if (pathKey(branchProof.proof.domain.realRoot) !== pathKey(root)) {
        return refused(`分路 ${branchId} 的隔离证明指向的根和私有区不一致`)
      }
      const branchDisjoint = isolationSourceDisjointProblemOf(branchProof.proof, allWorkspaceRoots.map((item) => item.root))
      if (branchDisjoint !== '') return refused(`分路 ${branchId} 的隔离证明不合格：${branchDisjoint}`)
      const overlap = isolationDomainOverlapProblemOf(branchProof.proof.domain, isolation.domain)
      if (overlap !== '') return refused(`分路 ${branchId} 和整合区的写域重叠：${overlap}`)
      const peer = isolationPeerProblemOf(branchProof.proof, isolation, { sourceRoots: otherWorkspaceRoots })
      if (peer !== '') return refused(`分路 ${branchId} 不能和整合区同时成立：${peer}`)
    }
    branchRoots.push({ attemptId: branchId, root, entry })
  }

  // ---- verify the integration target is exactly the clean common baseline ----
  const targetState = await targetBaselineStateOf(targetRoot, baseCommit)
  if (targetState.problem !== '') return refused(targetState.problem)
  const targetBaseEntries = await gitTreeEntriesOf(targetRoot, baseCommit)
  for (const entry of targetBaseEntries.values()) {
    if (linkOrSubmoduleEntryOf(entry)) {
      return refused(`共同基准里含有链接/子模块条目：不能按普通文件做分路整合`)
    }
  }

  // ---- read each branch's original and actual content ----
  // A branch does not have to be committed by the user: when no commit is supplied, the changed paths the
  // received original declares are read from the branch's own independent area and compared with the
  // common baseline tree; the delivered files are hashed into the record. A host that already produced a
  // verifiable commit or change manifest may pass `entry.commit` or `entry.changes`/`entry.treeDigest`.
  const branchData = []
  for (const { attemptId: branchId, root, entry } of branchRoots) {
    const attempt = branchAttemptById.get(branchId)
    const original = await branchOriginalOf(attempt)
    if (original.problem !== '') return refused(original.problem)
    if (original.filesTouched.length === 0) return refused(`分路 ${branchId} 的原件没有列出任何改动：不能当成分路成果`)
    const commit = textOf(entry.commit) !== '' ? await gitCommitOf(root, entry.commit) : ''
    if (textOf(entry.commit) !== '' && commit === '') {
      return refused(`分路 ${branchId} 的受信记录没有给出可读的分支提交（${String(entry.commit ?? '')}）`)
    }
    let changes = []
    let branchEntries = null
    if (commit !== '') {
      if (!(await gitIsAncestorOf(root, baseCommit, commit))) {
        return refused(`基准漂移：分路 ${branchId} 的分支提交 ${commit.slice(0, 12)} 不是从共同基准 ${baseCommit.slice(0, 12)} 长出来的`)
      }
      const diff = await gitChangesOf(root, baseCommit, commit)
      const diffPaths = sortedPathsOf(diff.map((item) => item.path))
      if (!samePathSetOf(diffPaths, original.filesTouched)) {
        const onlyDiff = diffPaths.filter((item) => !original.filesTouched.includes(item))
        const onlyOriginal = original.filesTouched.filter((item) => !diffPaths.includes(item))
        return refused(`内容对不上：分路 ${branchId} 的原件 filesTouched 和它的分支提交差异不一致`
          + `${onlyDiff.length > 0 ? `（提交改了但原件没写：${onlyDiff.join('、')}）` : ''}`
          + `${onlyOriginal.length > 0 ? `（原件写了但提交没改：${onlyOriginal.join('、')}）` : ''}`)
      }
      if (diff.length === 0) return refused(`分路 ${branchId} 的分支提交相对共同基准没有任何差异：不能当成分路成果`)
      branchEntries = await gitTreeEntriesOf(root, commit)
      const baseEntries = await gitTreeEntriesOf(root, baseCommit)
      for (const item of diff) {
        const checked = safeMergePathOf(item.path)
        if (checked.problem !== '') return refused(`分路 ${branchId} 的提交里有不安全路径：${checked.problem}`)
        const path = checked.path
        const linkProblem = treeLinkProblemOf(branchEntries, path) || treeLinkProblemOf(baseEntries, path)
        if (linkProblem !== '') return refused(`分路 ${branchId}：${linkProblem}`)
        const branchEntry = branchEntries.get(path) ?? null
        const baseEntry = baseEntries.get(path) ?? null
        if (branchEntry !== null && !regularFileEntryOf(branchEntry)) {
          return refused(`分路 ${branchId} 改了 ${path}，但它在分支提交里不是普通文件（mode ${branchEntry.mode}）：链接/子模块不能整合`)
        }
        if (baseEntry !== null && !regularFileEntryOf(baseEntry)) {
          return refused(`分路 ${branchId} 改了 ${path}，但它在共同基准里不是普通文件（mode ${baseEntry.mode}）：不能按普通文件覆盖`)
        }
        const baseBytes = baseEntry === null ? null : await gitBlobOf(targetRoot, baseCommit, path)
        const branchBytes = branchEntry === null ? null : await gitBlobOf(root, commit, path)
        if ((baseEntry !== null && baseBytes === null) || (branchEntry !== null && branchBytes === null)) {
          return refused(`分路 ${branchId} 的 ${path} 的 Git 对象读不出来：内容无法核对，不能整合`)
        }
        const baseSha256 = baseBytes === null ? '' : sha256Of(baseBytes)
        const branchSha256 = branchBytes === null ? '' : sha256Of(branchBytes)
        if (item.status === 'A' && (baseEntry !== null || branchEntry === null)) {
          return refused(`分路 ${branchId} 的 ${path} 标为新增，但提交里的新旧状态对不上`)
        }
        if (item.status === 'M' && (baseEntry === null || branchEntry === null)) {
          return refused(`分路 ${branchId} 的 ${path} 标为修改，但提交里的新旧状态对不上`)
        }
        if (item.status === 'D' && (baseEntry === null || branchEntry !== null)) {
          return refused(`分路 ${branchId} 的 ${path} 标为删除，但提交里的新旧状态对不上`)
        }
        if (!['A', 'M', 'D'].includes(item.status)) {
          return refused(`分路 ${branchId} 的 ${path} 变更类型为 ${item.status}（类型变化等），不能按普通文件整合`)
        }
        changes.push({
          path, status: item.status, baseSha256, branchSha256, bytes: branchBytes,
          baseExecutable: baseEntry !== null && baseEntry.mode === '100755',
          executable: branchEntry !== null && branchEntry.mode === '100755'
        })
      }
    } else {
      // Worktree mode: no commit required. Read the declared paths from the branch's independent area,
      // compare against the common baseline blobs and refuse any unsafe link, missing claim or unchanged
      // "change". Nothing is written to the branch area.
      for (const path of original.filesTouched) {
        const baseEntry = targetBaseEntries.get(path) ?? null
        if (baseEntry !== null && !regularFileEntryOf(baseEntry)) {
          return refused(`分路 ${branchId} 改了 ${path}，但它在共同基准里不是普通文件（mode ${baseEntry.mode}）：不能按普通文件覆盖`)
        }
        const linkProblem = treeLinkProblemOf(targetBaseEntries, path)
        if (linkProblem !== '') return refused(`分路 ${branchId}：${linkProblem}`)
        const read = await readWorktreeFileOf(root, path)
        if (read.problem !== '') return refused(`分路 ${branchId}：${read.problem}`)
        const baseBytes = baseEntry === null ? null : await gitBlobOf(targetRoot, baseCommit, path)
        if (baseEntry !== null && baseBytes === null) {
          return refused(`分路 ${branchId} 的 ${path} 的共同基准对象读不出来：内容无法核对，不能整合`)
        }
        const baseSha256 = baseBytes === null ? '' : sha256Of(baseBytes)
        if (read.state === 'missing') {
          if (baseEntry === null) {
            return refused(`分路 ${branchId} 的原件写了 ${path}，但分支区里没有这个文件、共同基准里也没有：说不清是新增还是缺文件`)
          }
          changes.push({
            path, status: 'D', baseSha256, branchSha256: '', bytes: null,
            baseExecutable: baseEntry.mode === '100755', executable: false
          })
          continue
        }
        const branchSha256 = sha256Of(read.bytes)
        const baseExecutable = baseEntry !== null && baseEntry.mode === '100755'
        const executable = read.executable === true
        if (baseEntry === null) {
          changes.push({ path, status: 'A', baseSha256: '', branchSha256, bytes: read.bytes, baseExecutable, executable })
        } else if (baseSha256 === branchSha256) {
          if (baseExecutable !== executable) {
            changes.push({ path, status: 'M', baseSha256, branchSha256, bytes: read.bytes, baseExecutable, executable })
          } else {
            return refused(`内容对不上：分路 ${branchId} 的原件声称改了 ${path}，但分支区内容和共同基准完全相同（没有实际差异）`)
          }
        } else {
          changes.push({ path, status: 'M', baseSha256, branchSha256, bytes: read.bytes, baseExecutable, executable })
        }
      }
    }
    const branchChangesDigest = branchChangesDigestOf(changes)
    // A host-provided verifiable manifest/tree digest is mandatory for an uncommitted worktree branch and
    // optional when a commit already proves the content; either way it has to match the actual content
    // read from the branch area, so a plan cannot describe content that is not really there.
    if (commit === '' && textOf(entry.treeDigest) === '' && !Array.isArray(entry.changes)) {
      return refused(`分路 ${branchId} 是未提交的工作树：没有受信树摘要（treeDigest）或逐件变更清单（changes），不能只凭可变目录和 filesTouched 整合`)
    }
    if (Array.isArray(entry.changes)) {
      const declaredRows = entry.changes.map((item) => ({
        path: textOf(item?.path),
        status: textOf(item?.status).toUpperCase(),
        sha256: textOf(item?.sha256).toLowerCase()
      })).sort((left, right) => (left.path < right.path ? -1 : 1))
      const actualRows = changes.map((item) => ({ path: item.path, status: item.status, sha256: item.status === 'D' ? '' : item.branchSha256 }))
        .sort((left, right) => (left.path < right.path ? -1 : 1))
      if (JSON.stringify(declaredRows) !== JSON.stringify(actualRows)) {
        return refused(`内容对不上：分路 ${branchId} 的受信变更清单和分支区实际内容/基准比对结果不一致`)
      }
    }
    const expectedTreeDigest = textOf(entry.treeDigest).toLowerCase()
    if (expectedTreeDigest !== '' && expectedTreeDigest !== branchChangesDigest) {
      return refused(`内容对不上：分路 ${branchId} 的分支区实际变更摘要（${branchChangesDigest.slice(0, 12)}）和受信托管的树摘要（${expectedTreeDigest.slice(0, 12)}）不一致`)
    }
    branchData.push({
      attemptId: branchId,
      taskId: textOf(attempt.taskId),
      role: textOf(attempt.role),
      stage: textOf(attempt.stage),
      part: textOf(attempt.part),
      round: Number.isInteger(attempt.round) ? attempt.round : null,
      executorRef: textOf(attempt.executorRef),
      ...(isPlainObject(attempt.executorIdentity) ? { executorIdentity: { ...attempt.executorIdentity } } : {}),
      source: commit !== '' ? 'commit' : 'worktree',
      commit: commit === '' ? null : commit,
      treeDigest: branchChangesDigest,
      root,
      resultPath: original.resultPath,
      resultSha256: original.resultSha256,
      filesTouched: original.filesTouched,
      inputVersionDigest: inputVersionDigestOf(attempt.inputVersion),
      changes
    })
  }

  // ---- merge resolution: overlaps, same-name collisions, file/dir collisions ----
  const basePaths = [...targetBaseEntries.keys()]
  const { conflicts, finalFiles } = mergePlanOf(branchData, basePaths)
  if (conflicts.length > 0) {
    const lines = conflicts.slice(0, 12).map((item) => {
      const who = (item.owners ?? []).map((owner) => `${owner.attemptId || '基准'}${owner.status ? `[${owner.status}]` : ''}`).join('、')
      return `${item.kind === 'overlap' ? '重叠冲突' : (item.kind === 'name-collision' ? '同名/大小写冲突' : (item.kind === 'path-collision' ? '文件与目录同名' : '与基准同名'))}：${(item.paths ?? [item.path]).join('、')}（归属：${who}）`
    })
    return conflicted(
      [`分路之间存在 ${conflicts.length} 处冲突，整合区没有写入任何文件；冲突保留双方归属，由获授权的人裁决后再整合：`, ...lines],
      conflicts
    )
  }

  // ---- filesystem safety and no same-name overwrite in the target ----
  const finalList = [...finalFiles.values()].sort((left, right) => (left.path < right.path ? -1 : 1))
  const deletions = finalList.filter((item) => item.state === 'deleted')
  const writes = finalList.filter((item) => item.state === 'present')
  // Executable bits are part of what a delivery means. On a platform/file system that cannot carry and
  // re-verify them (this Windows fixture host makes chmod a no-op), any involved executable bit is refused
  // before writing instead of silently dropping or changing a permission the baseline relied on.
  const execSupported = process.platform !== 'win32'
  for (const item of finalList) {
    if (item.state !== 'present') continue
    if ((item.executable === true || item.baseExecutable === true) && !execSupported) {
      return refused(`可执行位无法保留：${item.path} 在共同基准里是${item.baseExecutable ? '可执行' : '普通'}文件、`
        + `分支里是${item.executable ? '可执行' : '普通'}文件，但当前平台/文件系统不能写入并复核可执行位；`
        + '写前拒绝这次整合，避免内容替换抹掉权限')
    }
  }
  // The integrator already handed in (and received) its checklist original before the trusted host runs
  // this merge on its behalf. That received original has to list exactly the merged result files, so both
  // the record and the evidence are bound to the same received bytes the check will read.
  const integratorOriginal = await branchOriginalOf(currentAttempt)
  if (integratorOriginal.problem !== '') return refused(`整合尝试的已收原件不能核对：${integratorOriginal.problem}`)
  const mergedPaths = finalList.map((item) => item.path).sort()
  const allIntegrationPaths = [...new Set([...mergedPaths, ...branchData.flatMap((branch) => branch.filesTouched)])].sort()
  const scopeGuards = integrationLiveGuardsOf({ module: liveModule, slice, paths: allIntegrationPaths })
  if (scopeGuards.length > 0) return refused(scopeGuards)
  if (!samePathSetOf(integratorOriginal.filesTouched, mergedPaths)) {
    const missing = mergedPaths.filter((path) => !integratorOriginal.filesTouched.includes(path))
    const extra = integratorOriginal.filesTouched.filter((path) => !mergedPaths.includes(path))
    return refused('整合交付原件的 filesTouched 和这次合并的结果清单不一致：'
      + `${missing.length > 0 ? `原件漏了 ${missing.join('、')}；` : ''}`
      + `${extra.length > 0 ? `原件多写了 ${extra.join('、')}；` : ''}`
      + '先按实际整合结果核对清单原件并重新收件，再让受信宿主执行合并')
  }
  for (const item of finalList) {
    const segments = item.path.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      const prefixPath = join(targetRoot, ...segments.slice(0, index))
      const info = await lstatOrNull(prefixPath)
      if (info === null) continue
      if (info.isSymbolicLink()) return refused(`目标整合区里的 ${segments.slice(0, index).join('/')} 是符号链接/目录联接：拒绝穿过链接写入`)
      if (!info.isDirectory()) return refused(`目标整合区里的 ${segments.slice(0, index).join('/')} 不是目录，无法写入 ${item.path}`)
    }
    const targetPath = join(targetRoot, ...segments)
    const info = await lstatOrNull(targetPath)
    if (info !== null && typeof info.nlink === 'number' && info.nlink > 1) {
      return refused(`目标整合区里的 ${item.path} 还有其他硬链接（nlink=${info.nlink}）：可能和主区或其他目录共用同一份内容，拒绝在共用 inode 上覆盖或删除`)
    }
    if (item.state === 'deleted') {
      if (info === null) return refused(`目标整合区里已经没有要删除的 ${item.path}：现场和共同基准对不上`)
      if (info.isSymbolicLink() || !info.isFile()) return refused(`目标整合区里的 ${item.path} 不是普通文件，拒绝删除`)
      const bytes = await readFile(targetPath)
      if (sha256Of(bytes) !== item.baseSha256) {
        return refused(`目标整合区里的 ${item.path} 和共同基准的字节对不上：现场已被改过，拒绝覆盖/删除`)
      }
      continue
    }
    if (item.status === 'A') {
      if (info !== null) return refused(`同名覆盖被拒：目标整合区里已经存在 ${item.path}（不是共同基准的文件）；不覆盖现有条目`)
      continue
    }
    if (info === null || info.isSymbolicLink() || !info.isFile()) {
      return refused(`目标整合区里的 ${item.path} 不存在或不是普通文件（可能被链接/目录顶替）：拒绝覆盖`)
    }
    const bytes = await readFile(targetPath)
    if (sha256Of(bytes) !== item.baseSha256) {
      return refused(`目标整合区里的 ${item.path} 和共同基准的字节对不上：现场已被改过，拒绝覆盖`)
    }
  }

  // ---- re-read the live module and re-ask the current authorization right before any write ----
  // The plan fields and the in-memory module are not trusted for the write: a concurrent registration,
  // receipt, policy/authorization change or module revision bump during the merge refuses the write
  // before anything in the integration area is touched.
  let freshModule
  try {
    freshModule = await readModule(resolvedModuleDir)
  } catch (error) {
    return refused(`写整合区前读不到模块记录：${String(error?.message ?? error)}`)
  }
  if (freshModule.revision !== entryRevision) {
    return refused(`模块记录在整合期间被改过（版本 ${entryRevision} → ${String(freshModule.revision)}）：这次没有写入整合区，重新核对后再整合`)
  }
  const freshSlice = (Array.isArray(freshModule.slices) ? freshModule.slices : [])
    .find((item) => textOf(item?.id) === wantedSlice) ?? null
  if (freshSlice === null || sliceIntegrationStateDigestOf(freshSlice) !== entrySliceState) {
    return refused('这一片的交付记录在整合期间被改过（尝试、基准、政策或候选变了）：这次没有写入整合区，重新核对后再整合')
  }
  const preWriteGuards = integrationLiveGuardsOf({
    module: freshModule, slice: freshSlice, paths: allIntegrationPaths
  })
  if (preWriteGuards.length > 0) return refused(preWriteGuards)
  // The trusted current-authorization re-ask. It is mandatory for a host integration and is asked after
  // the exclusive occupation is taken, again right before writing, and again before publishing the
  // integration record; a bare `authorization` field in the plan or a JSON file is never enough.
  const authorizeIntegrationNow = async (stage) => {
    if (typeof context?.deliveryIntegrationAuthorization !== 'function') {
      return source === 'host' ? '受信宿主的整合没有提供当前授权复核（deliveryIntegrationAuthorization）' : ''
    }
    let state = 'unknown'
    try {
      state = await context.deliveryIntegrationAuthorization({
        stage,
        moduleDir: resolvedModuleDir,
        moduleRevision: freshModule.revision,
        planGeneration: generation,
        sliceId: wantedSlice,
        policyId: textOf(slice.deliveryV2?.policy?.policyId),
        attemptId: integratorId,
        taskId: currentTask,
        workspace: { name: workspace.name, root: targetRoot },
        authorization: { ...authorization },
        branchAttemptIds: [...planBranchIds],
        hostId,
        source
      })
    } catch {
      state = 'unknown'
    }
    return state === 'authorized' ? '' : `当前整合授权没有通过受信复核（${typeof state === 'string' ? state : 'unknown'}）`
  }
  // ---- take the exclusive whole-area occupation of the shared write authority before writing ----
  const gateInstalled = isPlainObject(context?.deliveryWriterGate)
    && typeof context.deliveryWriterGate.claim === 'function'
    && typeof context.deliveryWriterGate.release === 'function'
  if (!gateInstalled) {
    return refused('没有安装写区权威（deliveryWriterGate）：整合不能只凭 plan 字段或磁盘自证的摘要写独立区；请由受信组合提供写区权威')
  }
  // The independent integration grant must be approved by the trusted host BEFORE the occupation is
  // requested. Only then is it added, beside (never replacing) the original start authorization the
  // host's own writer-gate facts carry, into the facts the real gate reads for an integration hold.
  const preHoldAuthProblem = await authorizeIntegrationNow('pre-hold')
  if (preHoldAuthProblem !== '') return refused(`${preHoldAuthProblem}：不申请独占整合区，也不写入`)
  const baseGateFactsOf = context.deliveryWriterGateFactsOf
  const holdContext = {
    ...context,
    deliveryWriterGateFactsOf: async (request) => {
      const base = typeof baseGateFactsOf === 'function' ? await baseGateFactsOf(request) : {}
      const safe = isPlainObject(base) ? base : {}
      return { ...safe, integrationAuthorization: { ...authorization } }
    }
  }
  const holdSession = textOf(currentAttempt.session)
  const holdRequestId = `integration-${randomUUID()}`
  let hold = null
  try {
    hold = await writerHoldOf({
      context: holdContext, module: freshModule, moduleDir: resolvedModuleDir, sliceId: wantedSlice,
      session: holdSession, requestId: holdRequestId, intent: 'integration',
      integrationProof: isolation, gateRequired: true
    })
  } catch (error) {
    return refused(`申请独占预登记整合区失败：${String(error?.message ?? error)}`)
  }
  if (hold?.needed !== true || hold?.ok !== true || !isPlainObject(hold.occupation)) {
    return refused(`没能独占预登记的整合区：${(Array.isArray(hold?.problems) ? hold.problems : []).join('；') || '写区权威未放行'}；这次没有写入整合区`)
  }
  let holdWarning = ''
  let holdReleased = false
  const releaseHoldNow = async () => {
    if (holdReleased) return holdWarning
    holdReleased = true
    try {
      const released = await writerHoldReleaseOf({
        context: holdContext, moduleDir: resolvedModuleDir, sliceId: wantedSlice, session: holdSession,
        requestId: holdRequestId, occupation: hold.occupation
      })
      if (released?.ok !== true) {
        const why = Array.isArray(released?.problems) && released.problems.length > 0 ? released.problems.join('；') : '写区权威没有确认释放'
        holdWarning = `共享写区占用 ${hold.occupation.occupationId} 没有释放（${why}）：记录仍保留在现场，先核对再继续`
      }
    } catch (error) {
      holdWarning = `共享写区占用 ${hold.occupation.occupationId} 的释放调用失败（${String(error?.message ?? error)}）：记录仍保留在现场，先核对再继续`
    }
    return holdWarning
  }
  // While the exclusive occupation is held, re-read the live module and re-apply the closed-module,
  // phase, suspension and scope guards plus the revision/state comparison. This runs again right before
  // the write and again before the record is published.
  const liveRecheckUnderHold = async () => {
    let current
    try {
      current = await readModule(resolvedModuleDir)
    } catch (error) {
      return `读不到模块记录（${String(error?.message ?? error)}）`
    }
    if (current.revision !== entryRevision) {
      return `模块记录被改过（版本 ${entryRevision} → ${String(current.revision)}）`
    }
    const target = (Array.isArray(current.slices) ? current.slices : [])
      .find((item) => textOf(item?.id) === wantedSlice) ?? null
    if (target === null) return `这一片 ${wantedSlice} 在模块记录里不见了`
    const guards = integrationLiveGuardsOf({ module: current, slice: target, paths: allIntegrationPaths })
    if (guards.length > 0) return guards.join('；')
    if (sliceIntegrationStateDigestOf(target) !== entrySliceState) {
      return '这一片的交付记录或挂起/范围状态被改过'
    }
    return ''
  }
  const heldStateProblem = await liveRecheckUnderHold()
  if (heldStateProblem !== '') {
    await releaseHoldNow()
    return refused(`${heldStateProblem}：不写入整合区`)
  }
  // Authorization is confirmed only after the exclusive area occupation is really held, right before
  // anything is written.
  const preWriteAuthProblem = await authorizeIntegrationNow('pre-write')
  if (preWriteAuthProblem !== '') {
    await releaseHoldNow()
    return refused(`${preWriteAuthProblem}：不写入整合区`)
  }
  // A traceable pending checklist is written before the first byte of the target changes. If the write,
  // the post-write checks or publishing the record fail, this journal is what remains: same target,
  // credential/occupation and expected file states, so a conservative resume or manual verification can
  // be made without guessing. It is never used to auto-rollback, and an interrupted merge is never
  // reported as safe to simply re-run (the target is no longer at the clean baseline).
  const recordDir = recordDirOf(resolvedModuleDir, plan.recordDir)
  const pendingDir = join(recordDir, 'pending')
  const recordId = randomUUID()
  const pendingPath = join(pendingDir, `${wantedSlice}-${integratorId}-${recordId}.pending.json`)
  const pendingBase = {
    schema: 1,
    purpose: 'integration-pending',
    status: 'prepared',
    createdAt: currentTimeOf(context),
    updatedAt: currentTimeOf(context),
    moduleDir: resolvedModuleDir,
    sliceId: wantedSlice,
    attemptId: integratorId,
    planGeneration: generation,
    policyId: textOf(slice.deliveryV2?.policy?.policyId),
    recordId,
    authorization: { id: textOf(authorization.id), workspace: textOf(authorization.workspace), moduleRevision: authorization.moduleRevision },
    baseline: { commit: baseCommit, treeDigest: baselineDigest, inputVersionDigest: inputDigest },
    target: { workspaceName: workspace.name, root: targetRoot },
    hold: { occupationId: hold.occupation.occupationId, version: hold.occupation.version, requestId: holdRequestId, session: holdSession },
    files: finalList.map((item) => ({
      path: item.path,
      state: item.state,
      status: item.status,
      ...(item.state === 'present'
        ? { sha256: item.sha256, executable: item.executable === true }
        : { baseSha256: item.baseSha256 })
    })),
    branches: branchData.map((branch) => ({
      attemptId: branch.attemptId, taskId: branch.taskId, executorRef: branch.executorRef,
      resultSha256: branch.resultSha256, treeDigest: branch.treeDigest
    })),
    integrator: {
      attemptId: integratorId, taskId: currentTask, executorRef: currentExecutor,
      resultSha256: integratorOriginal.resultSha256, filesTouched: integratorOriginal.filesTouched
    },
    next: '不要直接重跑，也不要自动回滚。按同一目标目录、同一授权与待核文件状态核对后续办；无法核对时交人工处理。'
  }
  const pendingRefusal = (problems) => refused([
    ...(Array.isArray(problems) ? problems : [problems]),
    `整合区可能已有部分写入：不要直接重跑或自动回滚；待核清单 ${pendingPath} 保留了目标、授权、占用与文件状态，`
      + '请按同一目标/凭证/文件状态核对后续办，或交给人工核对'
  ], {
    pendingPath,
    pending: {
      recordId, status: 'needs-verification',
      target: { workspaceName: workspace.name, root: targetRoot },
      files: pendingBase.files, hold: pendingBase.hold, authorization: pendingBase.authorization
    },
    recovery: {
      pendingPath, sameTarget: targetRoot, authorizationId: textOf(authorization.id),
      rerun: 'not-safe-until-verified', autoRollback: false
    }
  })
  try {
  // ---- last clean-state re-check, then apply deletions and writes ----
  const beforeWrite = await targetBaselineStateOf(targetRoot, baseCommit)
  if (beforeWrite.problem !== '') return refused(beforeWrite.problem)
  try {
    await mkdir(pendingDir, { recursive: true })
    await writeJsonAtomic(pendingPath, pendingBase)
  } catch (error) {
    return refused(`写整合区前没能登记待核清单（${String(error?.message ?? error)}）：这次没有写入整合区`)
  }
  for (const item of deletions) {
    const targetPath = join(targetRoot, ...item.path.split('/'))
    await rm(targetPath, { force: false })
  }
  // Removing a directory that became empty lets a branch replace a directory with a file of that name.
  for (const item of deletions) {
    const segments = item.path.split('/')
    for (let index = segments.length - 1; index > 0; index -= 1) {
      const parent = join(targetRoot, ...segments.slice(0, index))
      try {
        await rmdir(parent)
      } catch {
        break
      }
    }
  }
  for (const item of writes) {
    const targetPath = join(targetRoot, ...item.path.split('/'))
    await mkdir(dirname(targetPath), { recursive: true })
    if (item.status === 'A') {
      try {
        await writeFile(targetPath, item.bytes, { flag: 'wx' })
      } catch (error) {
        if (error?.code === 'EEXIST') return pendingRefusal(`同名覆盖被拒：写入前 ${item.path} 在目标整合区里出现了；不覆盖现有条目`)
        return pendingRefusal(`写入整合区 ${item.path} 失败：${String(error?.message ?? error)}；没有生成整合记录`)
      }
    } else {
      // Replace through a fresh temporary file and rename: this never truncates a shared inode, so even
      // an unexpected hard link cannot leak the merged bytes into the main workspace or another copy.
      const tempPath = `${targetPath}.${randomUUID()}.merge-tmp`
      try {
        await writeFile(tempPath, item.bytes)
        await rename(tempPath, targetPath)
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => {})
        return pendingRefusal(`写入整合区 ${item.path} 失败：${String(error?.message ?? error)}；没有生成整合记录`)
      }
    }
    if (item.executable === true || item.baseExecutable === true) {
      await chmod(targetPath, item.executable === true ? 0o755 : 0o644)
    }
    const writtenInfo = await lstat(targetPath)
    if (((writtenInfo.mode & 0o111) !== 0) !== (item.executable === true)) {
      return pendingRefusal(`写入后可执行位复核失败：${item.path} 应${item.executable === true ? '保留' : '去掉'}可执行位，但没有做到；没有生成整合记录`)
    }
    const written = await readFile(targetPath)
    if (sha256Of(written) !== item.sha256) {
      return pendingRefusal(`写入后复核失败：${item.path} 的字节和分路内容不一致；没有生成整合记录`)
    }
  }

  try {
    await writeJsonAtomic(pendingPath, { ...pendingBase, status: 'written', updatedAt: currentTimeOf(context) })
  } catch (error) {
    return pendingRefusal(`文件已经写入，但待核清单不能更新为已写入（${String(error?.message ?? error)}）`)
  }
  const integratedFiles = finalList.map((item) => ({
    path: item.path,
    state: item.state,
    ...(item.state === 'present' ? { sha256: item.sha256, executable: item.executable === true } : {})
  }))
  const integratedDigest = sha256Of(stableStringify({ baseCommit, files: integratedFiles }))
  const at = currentTimeOf(context)
  const record = {
    schema: INTEGRATION_RECORD_SCHEMA,
    purpose: 'branch-integration',
    status: 'integrated',
    recordId,
    at,
    source,
    ...(source === 'isolated-fixture' ? { fixtureId } : {}),
    hostId,
    moduleDir: resolvedModuleDir,
    sliceId: wantedSlice,
    planGeneration: generation,
    policyId: textOf(slice.deliveryV2?.policy?.policyId),
    authorization: { ...authorization },
    base: {
      commit: baseCommit,
      snapshotBase,
      treeDigest: baselineDigest,
      inputVersionDigest: inputDigest,
      ...(textOf(baseline.id) === '' ? {} : { baselineId: textOf(baseline.id) })
    },
    target: {
      workspaceName: workspace.name,
      primaryWorkspace: workspace.primary,
      root: targetRoot
    },
    integrator: {
      attemptId: integratorId,
      taskId: currentTask,
      role: textOf(currentAttempt.role),
      stage: textOf(currentAttempt.stage),
      part: textOf(currentAttempt.part),
      round: Number.isInteger(currentAttempt.round) ? currentAttempt.round : null,
      executorRef: currentExecutor,
      ...(isPlainObject(currentAttempt.executorIdentity) ? { executorIdentity: { ...currentAttempt.executorIdentity } } : {}),
      requestId: textOf(currentAttempt.requestId),
      session: textOf(currentAttempt.session),
      resultPath: integratorOriginal.resultPath,
      resultSha256: integratorOriginal.resultSha256,
      filesTouched: integratorOriginal.filesTouched
    },
    branches: branchData.map((branch) => ({
      attemptId: branch.attemptId,
      taskId: branch.taskId,
      role: branch.role,
      stage: branch.stage,
      part: branch.part,
      round: branch.round,
      executorRef: branch.executorRef,
      ...(isPlainObject(branch.executorIdentity) ? { executorIdentity: { ...branch.executorIdentity } } : {}),
      source: branch.source,
      commit: branch.commit,
      treeDigest: branch.treeDigest,
      root: branch.root,
      resultPath: branch.resultPath,
      resultSha256: branch.resultSha256,
      filesTouched: [...branch.filesTouched],
      inputVersionDigest: branch.inputVersionDigest,
      changes: branch.changes.map((change) => ({
        path: change.path,
        status: change.status,
        baseSha256: change.baseSha256,
        branchSha256: change.branchSha256,
        baseExecutable: change.baseExecutable === true,
        executable: change.executable === true
      }))
    })),
    integrated: {
      root: targetRoot,
      files: integratedFiles,
      digest: integratedDigest
    },
    isolation: { proofId: isolation.proofId, hostId: isolation.hostId, installId: isolation.installId, observedAt: isolation.observedAt }
  }
  record.recordSha256 = integrationRecordDigestOf(record)
  // Re-read the module and re-confirm the current authorization before publishing the record: a write
  // that landed during the merge must not be sealed as the integration basis, and a revoked grant must
  // not leave a usable record behind.
  const afterWriteProblem = await liveRecheckUnderHold()
  if (afterWriteProblem !== '') {
    return pendingRefusal(`整合区已经写入，但发布记录前受信复核没有通过（${afterWriteProblem}）：没有生成整合记录`)
  }
  const publishAuthProblem = await authorizeIntegrationNow('pre-publish')
  if (publishAuthProblem !== '') {
    return pendingRefusal(`整合文件已写入整合区，但发布整合记录前授权复核没有通过（${publishAuthProblem}）：没有生成整合记录`)
  }
  let recordPath = ''
  try {
    await mkdir(recordDir, { recursive: true })
    recordPath = join(recordDir, `${wantedSlice}-${integratorId}-${recordId}.json`)
    await writeJsonAtomic(recordPath, record)
    try {
      await writeJsonAtomic(pendingPath, {
        ...pendingBase, status: 'completed', updatedAt: currentTimeOf(context),
        recordPath, recordSha256: record.recordSha256
      })
    } catch {
      /* the integration record is authoritative; a journal note failure never invalidates it */
    }
    await releaseHoldNow()
    return {
      ok: true,
      kind: 'integrated',
      recordId,
      recordPath,
      journalPath: pendingPath,
      recordSha256: record.recordSha256,
      record,
      filesTouched: integratedFiles.map((item) => item.path),
      integrated: record.integrated,
      ...(holdWarning === '' ? {} : {
        holdWarning,
        writerHold: { state: 'held', occupation: hold.occupation, problems: [holdWarning] }
      })
    }
  } catch (error) {
    return pendingRefusal(`整合区已经写入，但整合记录没能保存（${String(error?.message ?? error)}）：这次不能作为已整合凭证`)
  }
  } finally {
    if (!holdReleased) await releaseHoldNow()
  }
}

/** Current ISO time, from the optional action context clock or the wall clock. */
function currentTimeOf(context) {
  try {
    if (typeof context?.now === 'function') {
      const value = context.now()
      if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value
    }
  } catch {
    /* fall through to the wall clock */
  }
  return new Date().toISOString()
}

/** The record directory of one module, or an explicitly supplied one. */
function recordDirOf(moduleDir, explicit = '') {
  const text = textOf(explicit)
  return text === '' ? join(moduleDir, INTEGRATION_RECORD_DIR) : resolveAbsolute(text)
}

/** The merged file bytes expected at a path, read from the live integration workspace. */
async function targetFileStateOf(targetRoot, path) {
  const targetPath = join(targetRoot, ...path.split('/'))
  try {
    const info = await lstat(targetPath)
    if (info.isSymbolicLink() || !info.isFile()) return { state: 'unknown', problem: `目标整合区里的 ${path} 不是普通文件` }
    return {
      state: 'present', sha256: sha256Of(await readFile(targetPath)),
      executable: (info.mode & 0o111) !== 0
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { state: 'deleted' }
    return { state: 'unknown', problem: `目标整合区里的 ${path} 读不出来（${error?.code ?? '未知错误'}）` }
  }
}

/** The blob state of one path in a snapshot commit of the module's private snapshot store. */
async function snapshotFileStateOf(gitDir, commit, path) {
  try {
    const outcome = await runGit(
      ['--git-dir=' + toSlash(gitDir), 'cat-file', 'blob', `${commit}:${toSlash(path)}`],
      { encoding: 'buffer', allowExitCodes: [0, 1, 128] }
    )
    if (outcome.code === 0) {
      const bytes = Buffer.isBuffer(outcome.stdout) ? outcome.stdout : Buffer.from(outcome.stdout ?? '')
      let executable = false
      try {
        const listed = await runGit(
          ['--git-dir=' + toSlash(gitDir), 'ls-tree', '-z', commit, '--', toSlash(path)],
          { allowExitCodes: [0, 128] }
        )
        const row = String(listed.stdout ?? '').split('\0').find((item) => item !== '') ?? ''
        executable = row.split(' ')[0] === '100755'
      } catch {
        return { state: 'unknown', problem: `快照里的 ${path} 权限位读不出来` }
      }
      return { state: 'present', sha256: sha256Of(bytes), executable }
    }
    const probe = await runGit(['--git-dir=' + toSlash(gitDir), 'cat-file', '-e', `${commit}:${toSlash(path)}`], { allowExitCodes: [0, 1, 128] })
    if (probe.code !== 0) return { state: 'deleted' }
    return { state: 'unknown', problem: `快照里 ${path} 的存在状态读不清` }
  } catch (error) {
    return { state: 'unknown', problem: `快照里的 ${path} 读不出来（${String(error?.message ?? error)}）` }
  }
}

/** Whether one live attempt is bound to the executor recorded in the integration record. */
function branchAttemptProblemsOf({ attempt, recorded, requestBranch, kind }) {
  const problems = []
  const attemptId = textOf(attempt?.attemptId)
  if (!isPlainObject(attempt)) return [`${kind}尝试 ${attemptId || textOf(recorded?.attemptId)} 在模块记录里找不到`]
  if (textOf(attempt.status) !== 'received') problems.push(`${kind}尝试 ${attemptId} 不是已收件状态（${textOf(attempt.status) || '未写'}）`)
  const liveSha = textOf(attempt.result?.sha256).toLowerCase()
  if (liveSha === '' || liveSha !== textOf(recorded.rS).toLowerCase()) {
    problems.push(`${kind}尝试 ${attemptId} 的已收原件摘要和整合记录对不上（可能收件后被换过）`)
  }
  if (textOf(recorded.executorRef) !== textOf(attempt.executorRef)) {
    problems.push(`${kind}尝试 ${attemptId} 的实际执行者和整合记录对不上（换人/换名）`)
  }
  const runAttempt = textOf(attempt.executorRun?.attemptId)
  if (runAttempt !== '' && runAttempt !== attemptId) {
    problems.push(`${kind}尝试 ${attemptId} 的执行运行记录属于另一次尝试（${runAttempt}）`)
  }
  if (requestBranch !== null && requestBranch !== undefined) {
    if (textOf(requestBranch.resultSha256).toLowerCase() !== liveSha) {
      problems.push(`${kind}尝试 ${attemptId} 的入参原件摘要和模块记录对不上`)
    }
    if (textOf(requestBranch.filesTouched) === '' && Array.isArray(requestBranch.filesTouched)) { /* no-op, set check later */ }
  }
  return problems
}

/**
 * Verify that one stored integration record proves the integration that the check request asks about.
 *
 * The live module/Slice, every attempt original, the integration record, the integration workspace bytes
 * and the check snapshot all have to agree: the same Slice, plan generation, policy, common baseline,
 * integrator attempt/executor (distinct from every branch executor), every branch attempt/original and
 * the exact merged file bytes. A missing, renamed, replaced or partially covered record is refused.
 * @param options - `{ request, record, module, slice, moduleDir, snapshotStateOf? }`
 * @returns `{ problems }` with Chinese sentences
 */
async function integrationRecordForRequestProblemsOf({
  request, record, module, slice, moduleDir, snapshotStateOf = null
} = {}) {
  const problems = []
  const req = isPlainObject(request) ? request : {}
  const rec = isPlainObject(record) ? record : null
  if (rec === null) return { problems: ['整合记录读不出来'] }
  if (rec.schema !== INTEGRATION_RECORD_SCHEMA) problems.push('整合记录版本读不出来')
  if (textOf(rec.purpose) !== 'branch-integration' || textOf(rec.status) !== 'integrated') {
    problems.push('整合记录不是一次成功整合的结果')
  }
  if (textOf(rec.recordId) === '' || textOf(rec.at) === '') problems.push('整合记录缺少编号或时间')
  if (textOf(rec.recordSha256).toLowerCase() !== integrationRecordDigestOf(rec)) {
    problems.push('整合记录的摘要和内容对不上（记录被改过）')
  }
  const source = textOf(rec.source)
  if (source !== 'host' && source !== 'isolated-fixture') problems.push('整合记录的来源不明')
  if (textOf(rec.hostId) === '') problems.push('整合记录缺少执行主机')
  if (source === 'isolated-fixture' && textOf(rec.fixtureId) === '') problems.push('隔离夹具整合记录缺少夹具标识')
  const resolvedModuleDir = textOf(moduleDir) || textOf(req.moduleDir)
  if (textOf(rec.moduleDir) === '' || pathKey(rec.moduleDir) !== pathKey(resolvedModuleDir)) {
    problems.push('整合记录不属于这个模块')
  }
  if (textOf(rec.sliceId) !== textOf(req.sliceId)) problems.push('整合记录不属于这次检查的片')
  const generation = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
  if (rec.planGeneration !== generation || (Number.isInteger(req.planGeneration) && req.planGeneration !== generation)) {
    problems.push('整合记录的计划代次和当前模块对不上')
  }
  if (textOf(rec.policyId) !== textOf(req.policyId)) problems.push('整合记录的政策编号和当前检查对不上')

  // ---- workspace: the Slice's own registered, non-primary Git integration workspace ----
  const workspace = sliceWorkspaceOf(module, slice)
  if (workspace.name === '' || workspace.workspace === null) {
    problems.push('这一片登记的 workspace 读不出来，不能确认独立整合区')
  } else {
    if (workspace.name === workspace.primary) {
      problems.push(`这一片登记在模块主工作区（${workspace.name}，用户主区）：不能把用户主区当分路整合区`)
    }
    if (workspace.workspace.vcs !== 'git') problems.push(`工作区 ${workspace.name} 不是 Git 工作区`)
    if (textOf(rec.target?.workspaceName) !== workspace.name) problems.push('整合记录指向的工作区和这一片登记的 workspace 不一致')
    const wsRoot = await realDirectoryOf(workspace.workspace.root)
    if (wsRoot.problem !== '') problems.push(`整合工作区不可用：${wsRoot.problem}`)
    else if (pathKey(rec.target?.root) !== pathKey(wsRoot.root)) problems.push('整合记录的目标根和这一片登记工作区的真实根目录不一致')
    else {
      for (const [name, item] of Object.entries(workspace.workspaces)) {
        if (name === workspace.name) continue
        const other = await realDirectoryOf(item?.root)
        if (other.problem !== '') continue
        if (pathKey(other.root) === pathKey(wsRoot.root) || isInsidePath(wsRoot.root, other.root) || isInsidePath(other.root, wsRoot.root)) {
          problems.push(`整合工作区 ${workspace.name} 和 ${name} 的根目录重叠，不能算独立区`)
        }
      }
    }
  }

  // ---- common baseline ----
  if (textOf(rec.base?.snapshotBase) === '' || textOf(rec.base?.snapshotBase) !== textOf(req.base)) {
    problems.push('整合记录的共同基准快照和这次检查对不上')
  }
  const baselineHead = textOf(slice?.deliveryV2?.baseline?.head).toLowerCase()
  if (baselineHead === '' || textOf(rec.base?.commit) !== baselineHead) {
    problems.push('整合记录的共同基准提交和这一片登记的开工基准对不上（基准漂移）')
  }
  if (!SHA256.test(textOf(rec.base?.treeDigest).toLowerCase())) {
    problems.push('整合记录缺少可核的共同基准树摘要（base.treeDigest）')
  } else {
    const recomputed = await baselineTreeDigestOf({ root: textOf(rec.integrated?.root), commit: textOf(rec.base?.commit) })
    if (!recomputed.ok) problems.push(`共同基准树摘要复核失败：${recomputed.problem}`)
    else if (recomputed.digest !== textOf(rec.base.treeDigest).toLowerCase()) {
      problems.push('整合记录的共同基准树摘要和实际共同基准树对不上（基准漂移或记录被改过）')
    }
  }
  const currentAttemptId = textOf(req.delivery?.attemptId ?? rec.integrator?.attemptId)
  const attempts = Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : []
  const currentAttempt = attempts.find((item) => textOf(item?.attemptId) === currentAttemptId) ?? null
  if (currentAttempt === null) {
    problems.push(`当前检查的交付尝试 ${currentAttemptId} 在模块记录里找不到`)
  }
  const currentDigest = inputVersionDigestOf(currentAttempt?.inputVersion)
  if (currentDigest === '' || currentDigest !== textOf(rec.base?.inputVersionDigest)) {
    problems.push('整合记录绑定的共同基准摘要和当前尝试登记的输入版本对不上')
  }

  // ---- integrator: attempt, original, executor, separate authorization, independence ----
  const integrator = isPlainObject(rec.integrator) ? rec.integrator : {}
  const integratorAttempt = attempts.find((item) => textOf(item?.attemptId) === textOf(integrator.attemptId)) ?? null
  if (textOf(integrator.attemptId) !== currentAttemptId) problems.push('整合记录里的整合尝试不是当前检查的交付尝试')
  if (currentAttempt !== null && textOf(integrator.taskId) !== textOf(currentAttempt.taskId)) {
    problems.push('整合记录里的整合任务和当前尝试对不上')
  }
  if (integratorAttempt === null) {
    problems.push(`整合记录里的整合尝试 ${textOf(integrator.attemptId)} 在模块记录里找不到`)
  } else {
    if (textOf(integratorAttempt.executorRef) === '' || textOf(integratorAttempt.executorRef) !== textOf(integrator.executorRef)) {
      problems.push('整合记录里的整合者身份和整合尝试的实际执行者对不上（换人/换名）')
    }
    const liveSha = textOf(integratorAttempt.result?.sha256).toLowerCase()
    if (liveSha === '' || liveSha !== textOf(req.delivery?.resultSha256).toLowerCase()) {
      problems.push('整合尝试的已收原件摘要和这次检查的交付原件对不上')
    }
    if (textOf(integrator.resultSha256).toLowerCase() !== liveSha) {
      problems.push('整合尝试的已收原件摘要和整合记录绑定的原件摘要对不上（原件可能被换过）')
    }
    if (textOf(integrator.resultPath) !== '' && textOf(req.delivery?.resultPath) !== ''
      && pathKey(integrator.resultPath) !== pathKey(req.delivery.resultPath)) {
      problems.push('整合尝试的已收原件路径和整合记录绑定的原件路径对不上')
    }
    if (textOf(integratorAttempt.status) !== 'received') problems.push('整合尝试还不是已收件状态')
  }
  const authorization = isPlainObject(rec.authorization) ? rec.authorization : {}
  if (textOf(authorization.id) === '' || textOf(authorization.quote) === '') {
    problems.push('整合记录缺少另获授权的独立授权（authorization.id / authorization.quote）')
  }
  if (textOf(authorization.workspace) !== workspace.name) {
    problems.push('整合授权记录没有绑定到这一片登记的独立工作区')
  }
  if (textOf(req.formal?.integrator?.executorRef) !== '' && textOf(req.formal.integrator.executorRef) !== textOf(integrator.executorRef)) {
    problems.push('这次检查请求里的整合者身份和整合记录对不上（换人/换名）')
  }
  if (req.formal !== undefined && isPlainObject(req.formal)) {
    if (textOf(req.formal.baseCommit) !== textOf(rec.base?.commit)) problems.push('这次检查请求的共同基准提交和整合记录对不上')
    if (textOf(req.formal.baselineDigest) !== textOf(rec.base?.treeDigest)) problems.push('这次检查请求的共同基准树摘要和整合记录对不上')
    if (textOf(req.formal.inputVersionDigest) !== textOf(rec.base?.inputVersionDigest)) problems.push('这次检查请求的输入版本摘要和整合记录对不上')
    if (textOf(req.formal.workspace?.name) !== '' && textOf(req.formal.workspace.name) !== workspace.name) {
      problems.push('这次检查请求的工作区和整合记录对不上')
    }
    if (textOf(req.formal.workspace?.root) !== '' && textOf(rec.target?.root) !== '' && pathKey(req.formal.workspace.root) !== pathKey(rec.target.root)) {
      problems.push('这次检查请求的工作区根目录和整合记录对不上')
    }
    if (req.formal.workspace?.primary === true) problems.push('这次检查请求把用户主区当成了正式整合区')
  }

  // ---- branches: every branch attempt, original, executor and content must line up ----
  const recordedBranches = Array.isArray(rec.branches) ? rec.branches : []
  const requestBranches = Array.isArray(req.branches) ? req.branches : []
  const recordedIds = recordedBranches.map((item) => textOf(item?.attemptId)).sort()
  const requestIds = requestBranches.map((item) => textOf(item?.attemptId)).sort()
  if (recordedIds.length === 0 || new Set(recordedIds).size !== recordedIds.length) {
    problems.push('整合记录没有列出有效的分路列表')
  }
  if (JSON.stringify(recordedIds) !== JSON.stringify(requestIds)) {
    const missing = recordedIds.filter((id) => !requestIds.includes(id))
    const extra = requestIds.filter((id) => !recordedIds.includes(id))
    problems.push(`整合记录的分路和这次检查的分路对不上${missing.length > 0 ? `（记录有而检查没算：${missing.join('、')}）` : ''}${extra.length > 0 ? `（检查要算而记录没有：${extra.join('、')}）` : ''}`)
  }
  const branchExecutorSeen = new Set()
  for (const recorded of recordedBranches) {
    const branchId = textOf(recorded.attemptId)
    const attempt = attempts.find((item) => textOf(item?.attemptId) === branchId) ?? null
    const requestBranch = requestBranches.find((item) => textOf(item?.attemptId) === branchId) ?? null
    if (attempt === null) {
      problems.push(`整合记录里的分路 ${branchId} 在模块记录里找不到`)
      continue
    }
    if (textOf(attempt.status) !== 'received') problems.push(`分路 ${branchId} 不是已收件状态（${textOf(attempt.status) || '未写'}）`)
    const liveSha = textOf(attempt.result?.sha256).toLowerCase()
    if (liveSha === '' || liveSha !== textOf(recorded.resultSha256).toLowerCase()) {
      problems.push(`分路 ${branchId} 的已收原件摘要和整合记录对不上（原件可能被换过）`)
    }
    if (requestBranch !== null && textOf(requestBranch.resultSha256).toLowerCase() !== liveSha) {
      problems.push(`分路 ${branchId} 的入参原件摘要和模块记录对不上`)
    }
    if (textOf(attempt.executorRef) === '' || textOf(attempt.executorRef) !== textOf(recorded.executorRef)) {
      problems.push(`分路 ${branchId} 的实际执行者和整合记录对不上（换人/换名）`)
    }
    if (textOf(attempt.executorRef) !== '' && textOf(attempt.executorRef) === textOf(integrator.executorRef)) {
      problems.push(`换人：整合者和分路 ${branchId} 登记的是同一个执行者`)
    }
    if (textOf(attempt.taskId) === textOf(integrator.taskId)) {
      problems.push(`整合任务和分路 ${branchId} 是同一个任务；整合者不能是分路写入者`)
    }
    if (isPlainObject(attempt.executorIdentity) && isPlainObject(integrator.executorIdentity)
      && JSON.stringify(attempt.executorIdentity) === JSON.stringify(integrator.executorIdentity)) {
      problems.push(`换人：整合者和分路 ${branchId} 的执行身份完全相同`)
    }
    if (textOf(recorded.taskId) !== textOf(attempt.taskId)) problems.push(`分路 ${branchId} 的任务编号和模块记录对不上`)
    if (textOf(recorded.inputVersionDigest) === '' || textOf(recorded.inputVersionDigest) !== currentDigest) {
      problems.push(`分路 ${branchId} 登记的基准摘要和当前共同基准对不上（基准漂移）`)
    }
    if (inputVersionDigestOf(attempt.inputVersion) !== textOf(recorded.inputVersionDigest)) {
      problems.push(`分路 ${branchId} 的输入版本和整合记录对不上（基准漂移）`)
    }
    if (recorded.changes !== undefined && !Array.isArray(recorded.changes)) problems.push(`分路 ${branchId} 的改动清单读不出来`)
    const recordedFiles = sortedPathsOf(recorded.filesTouched)
    if (!samePathSetOf(recordedFiles, (recorded.changes ?? []).map((item) => item.path))) {
      problems.push(`分路 ${branchId} 的 filesTouched 和它记录的改动清单不一致`)
    }
    if (requestBranch !== null) {
      if (!samePathSetOf(requestBranch.filesTouched, recordedFiles)) {
        problems.push(`分路 ${branchId} 的原件 filesTouched 和整合记录对不上`)
      }
      if (textOf(requestBranch.taskId) !== '' && textOf(requestBranch.taskId) !== textOf(attempt.taskId)) {
        problems.push(`分路 ${branchId} 的任务编号和请求对不上`)
      }
      if (textOf(requestBranch.executorRef) !== '' && textOf(requestBranch.executorRef) !== textOf(attempt.executorRef)) {
        problems.push(`分路 ${branchId} 的执行者和请求对不上`)
      }
    }
    if (branchExecutorSeen.has(textOf(attempt.executorRef)) && textOf(attempt.executorRef) !== '') {
      problems.push(`两条分路 ${branchId} 登记了同一个执行者：分不清是两路独立写入还是同一个人`)
    }
    branchExecutorSeen.add(textOf(attempt.executorRef))
    // The branch's current original must still be the bytes recorded; the check itself reads the
    // original again, so this only closes the window between the check read and the integration proof.
    const original = await branchOriginalOf(attempt)
    if (original.problem !== '') problems.push(`分路 ${branchId} 的原件不能核对：${original.problem}`)
    else if (!samePathSetOf(original.filesTouched, recordedFiles)) {
      problems.push(`分路 ${branchId} 的原件 filesTouched 已经和整合时不同（内容被换过）`)
    } else if (original.resultSha256 !== textOf(recorded.resultSha256).toLowerCase()) {
      problems.push(`分路 ${branchId} 的原件摘要和整合记录对不上`)
    }
  }

  // ---- merged files: target area and the check snapshot must both hold exactly the merged content ----
  const integratedFiles = Array.isArray(rec.integrated?.files) ? rec.integrated.files : []
  if (integratedFiles.length === 0) problems.push('整合记录没有给出整合后的文件清单')
  const integratedPaths = sortedPathsOf(integratedFiles.map((item) => item.path))
  if (integratedPaths.length !== integratedFiles.length) problems.push('整合后的文件清单里有重复或空路径')
  if (!samePathSetOf(req.delivery?.filesTouched, integratedPaths)) {
    problems.push('整合交付原件的 filesTouched 和整合后的文件清单不一致：交付原件没有覆盖全部整合结果（或夹带了没整合的文件）')
  }
  if (integrator.filesTouched !== undefined && !samePathSetOf(integrator.filesTouched, integratedPaths)) {
    problems.push('整合记录绑定的已收原件清单和整合后的文件清单不一致')
  }
  const targetRoot = textOf(rec.integrated?.root)
  if (targetRoot === '' || pathKey(targetRoot) !== pathKey(rec.target?.root ?? '')) {
    problems.push('整合记录里的整合区根目录和记录目标不一致')
  }
  if (sha256Of(stableStringify({ baseCommit: textOf(rec.base?.commit), files: integratedFiles.map((item) => ({ path: item.path, state: item.state, ...(item.state === 'present' ? { sha256: item.sha256, executable: item.executable === true } : {}) })) })) !== textOf(rec.integrated?.digest)) {
    problems.push('整合记录的文件清单摘要对不上（可能被改过）')
  }
  let snapshotDirPath = ''
  if (workspace.name !== '') {
    try {
      snapshotDirPath = snapshotDir(resolvedModuleDir, workspace.name)
    } catch {
      snapshotDirPath = ''
    }
  }
  const stateOfSnapshot = typeof snapshotStateOf === 'function'
    ? snapshotStateOf
    : async ({ path }) => (snapshotDirPath === '' ? { state: 'unknown', problem: '快照库路径不可用' } : snapshotFileStateOf(snapshotDirPath, textOf(req.snapshotId), path))
  for (const item of integratedFiles) {
    const checked = safeMergePathOf(item.path)
    if (checked.problem !== '') {
      problems.push(`整合后的文件清单里有不安全路径：${checked.problem}`)
      continue
    }
    if (item.state !== 'present' && item.state !== 'deleted') {
      problems.push(`整合文件 ${item.path} 的状态不明（${String(item.state)}）`)
      continue
    }
    if (item.state === 'present' && !SHA256.test(textOf(item.sha256).toLowerCase())) {
      problems.push(`整合文件 ${item.path} 缺少可核的内容摘要`)
      continue
    }
    if (targetRoot !== '') {
      const live = await targetFileStateOf(targetRoot, item.path)
      if (live.state === 'unknown') problems.push(live.problem)
      else if (item.state === 'deleted' && live.state !== 'deleted') problems.push(`整合区里的 ${item.path} 应该已删除，但现在还在`)
      else if (item.state === 'present' && (live.state !== 'present' || live.sha256 !== textOf(item.sha256).toLowerCase())) {
        problems.push(`整合区里的 ${item.path} 现在的内容和整合记录对不上（可能被换过）`)
      } else if (item.state === 'present' && (live.executable === true) !== (item.executable === true)) {
        problems.push(`整合区里的 ${item.path} 的可执行位和整合记录对不上（内容替换不能抹去或改变权限）`)
      }
    }
    if (textOf(req.snapshotId) === '') {
      problems.push('这次检查没有实际快照，不能绑定整合结果')
    } else {
      let snap
      try {
        snap = await stateOfSnapshot({ request: req, path: item.path, record: rec, snapshotId: req.snapshotId })
      } catch (error) {
        snap = { state: 'unknown', problem: String(error?.message ?? error) }
      }
      if (snap?.state === 'unknown') problems.push(snap.problem || `快照里的 ${item.path} 读不出来`)
      else if (item.state === 'deleted' && snap?.state !== 'deleted') {
        problems.push(`检查快照里的 ${item.path} 应该已删除，但快照里还在：整合结果没有按共同基准完整进入快照`)
      } else if (item.state === 'present' && (snap?.state !== 'present' || snap.sha256 !== textOf(item.sha256).toLowerCase())) {
        problems.push(`检查快照里的 ${item.path} 和整合记录的合并内容不一致：候选快照不是这次整合的结果`)
      } else if (item.state === 'present' && (snap?.executable === true) !== (item.executable === true)) {
        problems.push(`检查快照里的 ${item.path} 的可执行位和整合记录对不上：权限变化没有被如实冻结`)
      }
    }
  }
  return { problems: [...new Set(problems)] }
}

/** Whether `child` is strictly inside `parent` (or equal), using comparison keys. */
function isInsidePath(child, parent) {
  const inner = pathKey(child)
  const outer = pathKey(parent)
  if (inner === '' || outer === '') return false
  const prefix = outer.endsWith('/') ? outer : `${outer}/`
  return inner === outer || inner.startsWith(prefix)
}

/**
 * Build the trusted `deliveryIntegrationEvidence(request)` port over stored integration records.
 *
 * Called by the composition as the seam the check uses; it answers a fresh observation only when one
 * stored record proves the requested integration against the live module/Slice, the originals, the
 * integration workspace bytes and the check snapshot. Anything missing or contradictory answers `null`
 * (the check then refuses); `verify(request)` returns the Chinese reasons for diagnostics.
 * A record JSON sitting in the module directory is not an identity by itself. A production (`host`) port
 * must be given the record id/digest the trusted environment itself holds (`trustedRecords`, from the
 * `recordId`/`recordSha256` returned by `integrateBranchDeliveries`) and/or a trusted `confirmRecord`
 * re-confirmation; a fixture record can never be relabelled `host` because `record.source`, host and
 * fixture ids must match the port's own configuration.
 * @param options - `{ hostId, source = 'host', fixtureId = '', now = () => ISO, recordDir = null,
 *   snapshotStateOf = null, trustedRecords = null, confirmRecord = null }`; `trustedRecords` may be an
 *   array/map/function of `{ recordId, recordSha256, sliceId?, attemptId? }`
 * @returns an async function `(request) => observation | null` with a `.verify(request)` helper
 */
export function createDeliveryIntegrationEvidence({
  hostId = '', source = 'host', fixtureId = '', now = () => new Date().toISOString(),
  recordDir = null, snapshotStateOf = null, trustedRecords = null, confirmRecord = null
} = {}) {
  const trustedSource = source === 'isolated-fixture' ? 'isolated-fixture' : 'host'
  const trustedRecordProblemOf = async (record, attemptId) => {
    const recordId = textOf(record?.recordId)
    const digest = textOf(record?.recordSha256).toLowerCase()
    if (recordId === '' || !SHA256.test(digest)) return '整合记录缺少编号或摘要，不能核对受信登记'
    let confirmed = trustedSource !== 'host'
    if (trustedRecords !== null && trustedRecords !== undefined) {
      let expected = null
      if (typeof trustedRecords === 'function') {
        try {
          expected = await trustedRecords({ moduleDir: textOf(record?.moduleDir), sliceId: textOf(record?.sliceId), attemptId, recordId })
        } catch {
          return '受信环境的记录登记读不出来'
        }
      } else if (trustedRecords instanceof Map) expected = trustedRecords.get(recordId) ?? null
      else if (Array.isArray(trustedRecords)) expected = trustedRecords.find((item) => textOf(item?.recordId) === recordId) ?? null
      else if (isPlainObject(trustedRecords)) expected = trustedRecords[recordId] ?? null
      const expectedSha = typeof expected === 'string' ? expected.toLowerCase() : textOf(expected?.recordSha256).toLowerCase()
      if (expected === null || expected === undefined || expectedSha === '') {
        return `整合记录 ${recordId} 不在受信环境登记的记录里：目录里的 JSON 不能单独构成身份`
      }
      if (expectedSha !== digest) return `整合记录 ${recordId} 的摘要和受信环境登记的不一致`
      if (isPlainObject(expected) && textOf(expected.sliceId) !== '' && textOf(expected.sliceId) !== textOf(record?.sliceId)) {
        return `整合记录 ${recordId} 登记的片和受信登记不一致`
      }
      if (isPlainObject(expected) && textOf(expected.attemptId) !== '' && textOf(expected.attemptId) !== attemptId) {
        return `整合记录 ${recordId} 登记的尝试和受信登记不一致`
      }
      confirmed = true
    }
    if (typeof confirmRecord === 'function') {
      let answer = false
      try {
        answer = await confirmRecord(record)
      } catch {
        return '受信环境重新确认整合记录失败'
      }
      if (answer !== true && answer?.ok !== true) return '受信环境没有重新确认这份整合记录'
      confirmed = true
    }
    if (!confirmed) {
      return '生产端整合证据没有受信环境持有的记录登记（recordId/digest）或可信重新确认：目录里的 JSON 不能单独当身份'
    }
    return ''
  }
  const verify = async (request) => {
    const req = isPlainObject(request) ? request : null
    if (req === null || textOf(req.requestId) === '') return { ok: false, problems: ['集成核对请求读不出来'], observation: null }
    const moduleDir = textOf(req.moduleDir)
    if (moduleDir === '') return { ok: false, problems: ['集成核对请求没有模块目录'], observation: null }
    const resolvedModuleDir = resolveAbsolute(moduleDir)
    let module
    try {
      module = await readModule(resolvedModuleDir)
    } catch (error) {
      return { ok: false, problems: [`读不到模块记录：${String(error?.message ?? error)}`], observation: null }
    }
    const slice = (Array.isArray(module.slices) ? module.slices : []).find((item) => textOf(item?.id) === textOf(req.sliceId)) ?? null
    if (slice === null) return { ok: false, problems: [`模块里没有 ${textOf(req.sliceId)}`], observation: null }
    const attemptId = textOf(req.delivery?.attemptId)
    if (attemptId === '') return { ok: false, problems: ['集成核对请求没有当前交付尝试编号'], observation: null }
    if (trustedSource === 'isolated-fixture' && textOf(fixtureId) === '') {
      return { ok: false, problems: ['隔离夹具的整合证据端口缺少夹具标识（fixtureId）'], observation: null }
    }
    if (trustedSource === 'host' && (trustedRecords === null || trustedRecords === undefined)
      && typeof confirmRecord !== 'function') {
      return { ok: false, problems: ['生产端整合证据没有受信环境持有的记录登记（recordId/digest）或可信重新确认：目录里的 JSON 不能单独当身份'], observation: null }
    }
    const dir = recordDirOf(resolvedModuleDir, recordDir ?? '')
    let names = []
    try {
      names = await readdir(dir)
    } catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false, problems: [`整合记录目录读不出来：${String(error?.message ?? error)}`], observation: null }
      return { ok: false, problems: ['没有这一片这一尝试的整合记录：先由受信环境完成分路整合'], observation: null }
    }
    const prefix = `${textOf(req.sliceId)}-${attemptId}-`
    const candidates = names.filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
    if (candidates.length === 0) {
      return { ok: false, problems: [`没有整合尝试 ${attemptId} 的整合记录：不能把分路结果当整片交付`], observation: null }
    }
    const matches = []
    const failures = []
    for (const name of candidates) {
      let record
      try {
        record = JSON.parse(await readFile(join(dir, name), 'utf8'))
      } catch {
        failures.push(`${name} 读不出来`)
        continue
      }
      if (textOf(record?.source) !== trustedSource) {
        failures.push(`整合记录 ${name}：来源是「${textOf(record?.source) || '未写'}」，和受信证据端口的「${trustedSource}」不一致（不能把夹具记录标成 host）`)
        continue
      }
      if (textOf(hostId) !== '' && textOf(record?.hostId) !== textOf(hostId)) {
        failures.push(`整合记录 ${name}：执行主机和受信证据端口不一致`)
        continue
      }
      if (trustedSource === 'isolated-fixture' && textOf(fixtureId) !== '' && textOf(record?.fixtureId) !== textOf(fixtureId)) {
        failures.push(`整合记录 ${name}：夹具标识和受信证据端口不一致`)
        continue
      }
      const trustProblem = await trustedRecordProblemOf(record, attemptId)
      if (trustProblem !== '') {
        failures.push(`整合记录 ${name}：${trustProblem}`)
        continue
      }
      const judged = await integrationRecordForRequestProblemsOf({
        request: req, record, module, slice, moduleDir: resolvedModuleDir, snapshotStateOf
      })
      if (judged.problems.length === 0) matches.push({ name, record })
      else failures.push(...judged.problems.map((item) => `整合记录 ${name}：${item}`))
    }
    if (matches.length === 0) {
      return { ok: false, problems: [...new Set(failures.length > 0 ? failures : ['没有可用的整合记录'])], observation: null }
    }
    if (matches.length > 1) {
      return { ok: false, problems: [`同一整合尝试有多份都像数的整合记录（${matches.length} 份）：分不清哪一次算数，拒绝放行`], observation: null }
    }
    const { record } = matches[0]
    const workspace = sliceWorkspaceOf(module, slice)
    const observedAt = typeof now === 'function' ? now() : new Date().toISOString()
    const fixture = source === 'isolated-fixture'
    const raw = {
      recordId: record.recordId,
      recordSha256: record.recordSha256,
      base: { ...record.base },
      target: { ...record.target },
      integrator: { ...record.integrator },
      branches: record.branches.map((item) => ({
        attemptId: item.attemptId, taskId: item.taskId, executorRef: item.executorRef,
        resultSha256: item.resultSha256, commit: item.commit, filesTouched: [...item.filesTouched]
      })),
      integrated: { root: record.integrated.root, files: record.integrated.files.map((item) => ({ ...item })), digest: record.integrated.digest }
    }
    const observation = {
      requestId: textOf(req.requestId),
      purpose: 'integration',
      source: fixture ? 'isolated-fixture' : 'host',
      ...(fixture ? { fixtureId: textOf(fixtureId) || textOf(record.fixtureId) } : {}),
      hostId: textOf(hostId) || textOf(record.hostId),
      observedAt,
      snapshotId: textOf(req.snapshotId),
      delivery: {
        attemptId: textOf(record.integrator.attemptId),
        taskId: textOf(record.integrator.taskId),
        resultSha256: textOf(req.delivery?.resultSha256).toLowerCase()
      },
      integrator: {
        attemptId: textOf(record.integrator.attemptId),
        taskId: textOf(record.integrator.taskId),
        executorRef: textOf(record.integrator.executorRef),
        independent: true,
        authorized: true
      },
      workspace: {
        name: workspace.name,
        root: textOf(record.target.root),
        primaryWorkspace: workspace.primary,
        isolatedFromPrimary: true
      },
      baseline: {
        commit: textOf(record.base.commit),
        sha256: textOf(record.base.treeDigest),
        inputDigest: textOf(record.base.inputVersionDigest)
      },
      branches: record.branches.map((item) => ({
        attemptId: textOf(item.attemptId),
        taskId: textOf(item.taskId),
        executorRef: textOf(item.executorRef),
        resultSha256: textOf(item.resultSha256).toLowerCase(),
        integrated: true,
        snapshotId: textOf(req.snapshotId)
      })),
      integration: { recordId: textOf(record.recordId), recordSha256: textOf(record.recordSha256) },
      raw
    }
    return { ok: true, problems: [], observation, record }
  }
  const evidence = async (request) => {
    const result = await verify(request)
    return result.ok ? result.observation : null
  }
  evidence.verify = verify
  return evidence
}
