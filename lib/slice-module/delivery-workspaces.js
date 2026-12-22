/**
 * Per-area evidence and consistency for modules with several registered workspaces.
 *
 * A mixed project has more than one root, and its Git areas and P4 areas cannot be judged by the same
 * read: a Git Slice must not be treated as a pure-Git change while another registered area lacks its
 * strict P4 qualification ("P4 资格不足不按纯 Git 放行"). This module is the one place that turns the
 * registered workspaces, the Slices assigned to them and the read-only probes of each area into per-area
 * records: qualification, attribution, baseline and the same-version digest a check freezes and a report
 * or an acceptance re-proves.
 *
 * Everything here is read-only. It never sends a mutating P4 command, never creates or moves a changelist,
 * never writes a module record and never turns an absent trusted port into a pass: a missing strict
 * command, identity parser or pre-registration stays an unqualified area. The old pure-Git path does not
 * enter these gates at all.
 */

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolutePath } from '../config.js'
import { qualifyP4Workspace, settingsProblem } from './delivery-p4.js'
import { p4Settings } from './p4.js'
import { isInside, isSafeRelative, pathKey, resolveAbsolute, toSlash } from './fs-utils.js'
import { runGit } from './git.js'
import { deliveryCandidateOf, isTeamDelivery } from './delivery-contract.js'

/** Schema of the per-area evidence frozen beside one delivery candidate. */
export const WORKSPACE_EVIDENCE_SCHEMA = 1

const ANCHOR_KEYS = ['client', 'port', 'user', 'charset']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function stringsOf(value) {
  return Array.isArray(value)
    ? value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter((item) => item !== '')
    : []
}

function sortedUnique(value) {
  return [...new Set(stringsOf(value).map((item) => toSlash(item)))].sort()
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

/** SHA-256 of a canonical JSON value or of a string. */
function sha256Of(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
}

/** The stable public shape of one area descriptor. */
function briefAreaOf(area) {
  return {
    name: area.name,
    vcs: area.vcs,
    root: area.root,
    ...(isPlainObject(area.p4) ? { p4: { ...area.p4 } } : {})
  }
}

/**
 * The explicitly pre-registered pending changelist number of one P4 area, or null when there is none.
 *
 * Only the binding written by the explicit pre-registration entry (`module.cls.<area>.preRegistered`,
 * whose `number`, anchors, identity and mapping digest the strict reader re-proves) counts. A bare
 * `module.cls.<area>.number` left by an older automatic path is not evidence that the owner explicitly
 * pre-registered that changelist, so it is never accepted here.
 */
function preRegisteredNumberOf(module, workspaceName) {
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  const record = isPlainObject(cls[workspaceName]) ? cls[workspaceName] : null
  if (record === null) return null
  const explicit = record.preRegistered
  if (isPlainObject(explicit) && Number.isSafeInteger(explicit.number) && explicit.number > 0) return explicit.number
  return null
}

/**
 * Every workspace a module registered, described without probing anything.
 *
 * `kind` tells the shapes apart: `git-only` is the old path this change leaves untouched, `mixed` has at
 * least one Git and one P4 area, `p4-only` has P4 areas only and `other` names an unsupported version
 * control. `hasP4` is true whenever at least one P4 area exists, so a gate can refuse to treat that
 * project as pure Git even when the current Slice happens to sit in a Git area.
 * @param module - the module document
 * @returns `{ ok, kind, hasP4, mixed, multi, areas, problems }`
 */
export function workspaceAreasOf(module) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const areas = []
  const problems = []
  for (const [name, raw] of Object.entries(workspaces)) {
    if (!isPlainObject(raw)) {
      problems.push(`工作区 ${name} 的记录不是对象：不能核对这个区的资格`)
      continue
    }
    const vcs = textOf(raw.vcs)
    const area = { name, vcs, root: textOf(raw.root) }
    if (vcs === 'p4') {
      const p4 = isPlainObject(raw.p4) ? raw.p4 : {}
      area.p4 = {
        client: textOf(p4.client),
        port: textOf(p4.port),
        user: textOf(p4.user),
        charset: textOf(p4.charset)
      }
    }
    areas.push(area)
    if (vcs !== 'git' && vcs !== 'p4') {
      problems.push(`工作区 ${name} 的版本控制是 ${vcs || '没写'}：这一版只认 git 和 p4，不能按纯 Git 或已支持工作区放行`)
    }
  }
  const hasGit = areas.some((area) => area.vcs === 'git')
  const hasP4 = areas.some((area) => area.vcs === 'p4')
  const supportedOnly = areas.every((area) => area.vcs === 'git' || area.vcs === 'p4')
  const kind = areas.length === 0
    ? 'none'
    : (!supportedOnly ? 'other' : (hasGit && hasP4 ? 'mixed' : (hasP4 ? 'p4-only' : 'git-only')))
  return {
    ok: areas.length > 0 && problems.length === 0,
    kind,
    hasP4,
    mixed: hasGit && hasP4,
    multi: areas.length > 1,
    areas,
    problems
  }
}

/**
 * The attribution record of every Slice to its registered workspace and area.
 *
 * A Slice names exactly one registered workspace; that is its area. A Slice pointing at a workspace that
 * was never registered, or at an unsupported version control, is an orphan instead of being guessed into
 * the primary area.
 * @param module - the module document
 * @returns `{ ok, areas, assignments, orphans, problems }`
 */
export function workspaceAssignmentOf(module) {
  const info = workspaceAreasOf(module)
  const byName = new Map(info.areas.map((area) => [area.name, area]))
  const grouped = new Map(info.areas.map((area) => [area.name, []]))
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const assignments = []
  const orphans = []
  for (const slice of slices) {
    if (!isPlainObject(slice)) continue
    const sliceId = textOf(slice.id)
    if (sliceId === '') continue
    const workspace = textOf(slice.workspace)
    const area = byName.get(workspace) ?? null
    let problem = ''
    if (area === null) {
      problem = `Slice ${sliceId} 指向的工作区 ${workspace || '没写'} 不在模块登记的工作区里：这一片没有可核验的归属区`
    } else if (area.vcs !== 'git' && area.vcs !== 'p4') {
      problem = `Slice ${sliceId} 所在工作区 ${workspace} 的版本控制是 ${area.vcs || '没写'}，这一版不支持`
    }
    const entry = {
      sliceId,
      title: textOf(slice.title),
      status: textOf(slice.status),
      workspace,
      area: area === null ? null : briefAreaOf(area),
      problem
    }
    assignments.push(entry)
    if (problem !== '') {
      orphans.push({ sliceId, workspace, problem })
      continue
    }
    grouped.get(area.name).push({
      id: sliceId,
      title: entry.title,
      status: entry.status,
      scope: sortedUnique(Array.isArray(slice.scope) ? slice.scope : [])
    })
  }
  const areas = info.areas.map((area) => ({
    ...briefAreaOf(area),
    slices: grouped.get(area.name) ?? []
  }))
  return {
    ok: info.problems.length === 0 && orphans.length === 0,
    areas,
    assignments,
    orphans,
    problems: [...info.problems, ...orphans.map((item) => item.problem)]
  }
}

/**
 * Map one path to the registered area it belongs to.
 *
 * An absolute path is judged by the real containment of the registered roots (case-folded on Windows,
 * separators normalized). A relative path only resolves when the area is named, or when the module has
 * exactly one area; with several areas an unnamed relative path is refused as ambiguous rather than
 * guessed. A path with `..`, an absolute path handed as a relative one, a private snapshot path or a
 * path outside every root is refused with its reason.
 * @param options - `{ module, path, workspaceName }`
 * @returns `{ ok, area, relPath, via, problem }`
 */
export function workspaceAreaForPathOf({ module, path = '', workspaceName = '' } = {}) {
  const info = workspaceAreasOf(module)
  if (info.areas.length === 0) {
    return { ok: false, area: null, relPath: '', via: '', problem: '模块没有登记工作区：路径无法归属到区' }
  }
  const raw = typeof path === 'string' ? path : ''
  if (raw.trim() === '') return { ok: false, area: null, relPath: '', via: '', problem: '路径是空的' }
  const absolute = isAbsolutePath(raw) || /^[A-Za-z]:/.test(toSlash(raw.trim()))
  if (absolute) {
    const hits = info.areas.filter((area) => area.root !== '' && isInside(raw, area.root))
    if (hits.length === 0) {
      return {
        ok: false, area: null, relPath: '', via: 'absolute',
        problem: `路径 ${toSlash(raw)} 不在任何登记工作区的真实根里：归属不明`
      }
    }
    hits.sort((left, right) => pathKey(right.root).length - pathKey(left.root).length)
    if (hits.length > 1 && pathKey(hits[0].root) === pathKey(hits[1].root)) {
      return {
        ok: false, area: null, relPath: '', via: 'absolute',
        problem: `路径 ${toSlash(raw)} 同时落在多个登记工作区的根里：归属不唯一`
      }
    }
    const area = hits[0]
    if (area.vcs !== 'git' && area.vcs !== 'p4') {
      return {
        ok: false, area: null, relPath: '', via: 'absolute',
        problem: `路径 ${toSlash(raw)} 所在工作区 ${area.name} 的版本控制 ${area.vcs || '没写'} 不支持`
      }
    }
    const full = toSlash(resolveAbsolute(raw))
    const rootText = toSlash(resolveAbsolute(area.root)).replace(/\/+$/, '')
    let rel = full.slice(rootText.length).replace(/^\/+/, '')
    if (process.platform === 'win32' && full.slice(0, rootText.length).toLowerCase() !== rootText.toLowerCase()) {
      rel = ''
    }
    if (rel === '' || rel === '.') {
      return {
        ok: false, area: null, relPath: '', via: 'absolute',
        problem: `路径 ${toSlash(raw)} 就是工作区 ${area.name} 的根目录本身，不是区内的一个条目`
      }
    }
    return { ok: true, area: briefAreaOf(area), relPath: rel, via: 'absolute', problem: '' }
  }
  const rel = toSlash(raw.trim())
  const named = textOf(workspaceName)
  let area = null
  if (named !== '') {
    area = info.areas.find((item) => item.name === named) ?? null
    if (area === null) {
      return {
        ok: false, area: null, relPath: '', via: 'workspace',
        problem: `指定的工作区 ${named} 不在模块登记的工作区里`
      }
    }
  } else if (info.areas.length === 1) {
    area = info.areas[0]
  } else {
    return {
      ok: false, area: null, relPath: '', via: '',
      problem: `模块登记了多个工作区，相对路径 ${rel} 没有指明属于哪个工作区：归属不明`
    }
  }
  if (area.vcs !== 'git' && area.vcs !== 'p4') {
    return {
      ok: false, area: null, relPath: '', via: 'workspace',
      problem: `工作区 ${area.name} 的版本控制是 ${area.vcs || '没写'}，这一版不支持`
    }
  }
  if (!isSafeRelative(rel)) {
    return {
      ok: false, area: null, relPath: '', via: 'workspace',
      problem: `路径 ${rel} 不是工作区 ${area.name} 内的安全相对路径（绝对路径、..、空段或私有快照目录都不行）`
    }
  }
  return { ok: true, area: briefAreaOf(area), relPath: rel, via: 'workspace', problem: '' }
}

/**
 * Group a list of files by the area each one belongs to.
 *
 * Each item is a path or `{ path, workspace }`; an item-level `workspace` wins over the default hint.
 * Anything that cannot be attributed stays in `unattributed` and makes the whole answer `ok: false`, so
 * a caller never drops an unknown file silently.
 * @param options - `{ module, files, workspaceName }`
 * @returns `{ ok, groups, unattributed, problems }`
 */
export function workspacePathsByAreaOf({ module, files = [], workspaceName = '' } = {}) {
  const info = workspaceAreasOf(module)
  const byArea = new Map()
  const unattributed = []
  const items = Array.isArray(files) ? files : []
  for (const item of items) {
    const path = typeof item === 'string' ? item : (isPlainObject(item) ? textOf(item.path) : '')
    const hint = isPlainObject(item) && textOf(item.workspace) !== '' ? textOf(item.workspace) : workspaceName
    const mapped = workspaceAreaForPathOf({ module, path, workspaceName: hint })
    if (!mapped.ok) {
      unattributed.push({ path: String(path), problem: mapped.problem })
      continue
    }
    const list = byArea.get(mapped.area.name) ?? []
    list.push(mapped.relPath)
    byArea.set(mapped.area.name, list)
  }
  const groups = info.areas
    .filter((area) => byArea.has(area.name))
    .map((area) => ({ area: briefAreaOf(area), paths: sortedUnique(byArea.get(area.name)) }))
  const problems = unattributed.map((entry) => `路径 ${entry.path}：${entry.problem}`)
  return { ok: unattributed.length === 0 && problems.length === 0, groups, unattributed, problems }
}

/**
 * The static eligibility of every area, computed without running git or p4 and without touching disk.
 *
 * This is what a read-only diagnostic can report without making a server call mid-status. Without
 * `nativeP4`, a P4 area can only be `static-eligible` when its record has explicit anchors and root, a
 * pre-registered pending CL is recorded and the caller says its trusted P4 parser and strict absolute
 * command are available. For the native single-root flow (`nativeP4: true`) ownership is proved by the
 * ordinary P4 CLI read, so only the basic record checks (vcs / root) and explicit anchors are required;
 * the old trusted-port, strict-command and pre-registration checks do not apply. A real `qualified` state
 * still needs the async read-only probe (`assessWorkspaceAreasOf` / `qualifyWorkspaceAreaOf`).
 * @param module - the module document
 * @param options - `{ p4Trusted, p4Command, nativeP4 }`; true when the trusted seam/command is really wired;
 *   `nativeP4: true` marks the ordinary single-root flow that reads P4 through the normal CLI
 * @returns `{ ok, kind, hasP4, mixed, multi, areas, problems }`
 */
export function workspaceStaticEligibilityOf(module, { p4Trusted = false, p4Command = false, nativeP4 = false } = {}) {
  const info = workspaceAreasOf(module)
  const assignment = workspaceAssignmentOf(module)
  const areas = info.areas.map((area) => {
    const checks = []
    const gaps = []
    const add = (id, ok, detail) => {
      checks.push({ id, ok, detail })
      if (!ok) gaps.push(detail)
    }
    if (area.vcs === 'git' || area.vcs === 'p4') add('vcs', true, `${area.vcs} 工作区`)
    else add('vcs', false, `版本控制是 ${area.vcs || '没写'}，这一版只认 git 和 p4`)
    if (area.root === '') add('root', false, '工作区记录里没有 root')
    else if (!isAbsolutePath(area.root)) add('root', false, `工作区 root 不是绝对路径：${area.root}`)
    else add('root', true, `工作区 root 是绝对路径：${area.root}`)
    if (area.vcs === 'p4') {
      const p4 = area.p4 ?? {}
      const missing = ANCHOR_KEYS.filter((key) => textOf(p4[key]) === '')
      add(
        'anchors', missing.length === 0,
        missing.length === 0
          ? 'P4 身份锚点齐全'
          : `工作区记录里缺显式 p4 锚点：${missing.join('、')}；严格读取不能猜身份`
      )
      if (nativeP4 !== true) {
        const number = preRegisteredNumberOf(module, area.name)
        add(
          'preRegisteredCl', Number.isInteger(number) && number > 0,
          Number.isInteger(number) && number > 0
            ? `已显式预登记 pending CL ${number}（还需只读核回执）`
            : '没有显式预登记的 pending CL（cls.<工作区>.preRegistered.number，须由显式预登记入口写入；'
              + '旧路自动记录的 cls.<工作区>.number 不算本人已明确预登记）'
        )
        add(
          'trusted-p4-port', p4Trusted === true,
          p4Trusted === true
            ? '受信 P4 端口已提供（还需只读实核）'
            : '缺受信 P4 身份/归属解析器（p4Trusted）：不能核实服务端、用户、client、映射与预登记 CL'
        )
        add(
          'strict-p4-command', p4Command === true,
          p4Command === true
            ? '受信注入的 p4 绝对命令已提供'
            : '缺显式注入的绝对 p4 命令：严格读取不回退 PATH 上的 p4'
        )
      }
    }
    const supported = area.vcs === 'git' || area.vcs === 'p4'
    const eligible = supported && gaps.length === 0
    const slices = assignment.areas.find((item) => item.name === area.name)?.slices ?? []
    return {
      name: area.name,
      vcs: area.vcs,
      root: area.root,
      mixed: info.mixed,
      eligible,
      state: supported ? (eligible ? 'static-eligible' : 'unqualified') : 'unsupported',
      gaps,
      checks,
      slices,
      sliceIds: slices.map((item) => item.id)
    }
  })
  const problems = []
  for (const area of areas) {
    for (const gap of area.gaps) problems.push(`工作区 ${area.name}（${area.vcs || '没写'}）：${gap}`)
  }
  if (info.areas.length === 0) problems.push('模块没有登记工作区：不能核对逐区资格')
  for (const problem of info.problems) {
    if (!problems.includes(problem)) problems.push(problem)
  }
  for (const orphan of assignment.orphans) problems.push(orphan.problem)
  const ok = areas.length > 0 && areas.every((area) => area.eligible)
    && assignment.orphans.length === 0 && info.problems.length === 0
  if (info.hasP4 && !ok) {
    const failed = areas.filter((area) => area.vcs === 'p4' && !area.eligible).map((area) => area.name)
    problems.unshift(`含 P4 的${info.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行`
      + `${failed.length > 0 ? `：P4 区 ${failed.join('、')}` : ''}`)
  }
  return { ok, kind: info.kind, hasP4: info.hasP4, mixed: info.mixed, multi: info.multi, areas, problems }
}

/** The core fields one area digest is computed from; shared by live and recorded evidence. */
function areaDigestCoreOf(record) {
  return {
    name: record.name,
    vcs: record.vcs,
    root: record.root,
    state: record.state,
    checks: (Array.isArray(record.checks) ? record.checks : []).map((check) => [textOf(check.id), check.ok === true]),
    problems: stringsOf(record.problems),
    evidence: {
      method: textOf(record.evidence?.method),
      identity: record.evidence?.identity ?? null,
      preRegisteredCl: Number.isSafeInteger(record.evidence?.preRegisteredCl) ? record.evidence.preRegisteredCl : null,
      mappingDigest: textOf(record.evidence?.mappingDigest),
      openedDigest: textOf(record.evidence?.openedDigest),
      emptyProof: textOf(record.evidence?.emptyProof)
    },
    sliceIds: sortedUnique(record.sliceIds),
    baselines: (Array.isArray(record.baselines) ? record.baselines : []).map((item) => ({
      sliceId: textOf(item.sliceId),
      base: item.base ?? null,
      head: item.head ?? null,
      headState: textOf(item.headState),
      p4BaselineAt: item.p4BaselineAt ?? null,
      p4EmptyProof: textOf(item.p4EmptyProof),
      p4OpenedCount: Number.isSafeInteger(item.p4OpenedCount) ? item.p4OpenedCount : null,
      scopeDigest: textOf(item.scopeDigest)
    }))
  }
}

/** Finalize one area record: state, problems from failed checks and the area digest. */
function finalizeAreaRecord({ name, vcs, root, checks, problems, evidence }) {
  const failed = checks.filter((check) => check.ok !== true)
  for (const check of failed) {
    const detail = textOf(check.detail) || `${textOf(check.id) || 'check'} 检查未通过`
    if (!problems.includes(detail)) problems.push(detail)
  }
  const supported = vcs === 'git' || vcs === 'p4'
  const ok = supported && problems.length === 0 && failed.length === 0
  const state = supported ? (ok ? 'qualified' : 'unqualified') : 'unsupported'
  const record = {
    ok,
    state,
    name,
    vcs,
    root,
    checks,
    problems,
    gaps: problems,
    evidence: {
      ...evidence,
      digest: ''
    },
    digest: ''
  }
  record.evidence.digest = sha256Of(areaDigestCoreOf(record))
  record.digest = record.evidence.digest
  return record
}

/** A read-only Git area probe: the declared root has to be a real directory and the repository top level. */
async function qualifyGitAreaOf(area) {
  const checks = []
  const problems = []
  const add = (id, ok, detail) => {
    checks.push({ id, ok, detail })
    if (!ok) problems.push(detail)
  }
  if (area.root === '') {
    add('git-root', false, '工作区记录里没有 root')
  } else if (!isAbsolutePath(area.root)) {
    add('git-root', false, `工作区 root 不是绝对路径：${area.root}`)
  } else {
    let info = null
    try {
      info = await lstat(area.root)
    } catch {
      info = null
    }
    if (info === null) add('git-root', false, `工作区 root 不存在或读不到：${area.root}`)
    else if (!info.isDirectory()) add('git-root', false, `工作区 root 不是目录：${area.root}`)
    else add('git-root', true, `工作区 root 是目录：${area.root}`)
  }
  let top = ''
  if (problems.length === 0) {
    try {
      const outcome = await runGit(
        ['--no-optional-locks', '-C', toSlash(area.root), 'rev-parse', '--show-toplevel'],
        { cwd: area.root }
      )
      top = toSlash(String(outcome.stdout ?? '').trim())
      if (top === '') {
        add('git-toplevel', false, 'git rev-parse --show-toplevel 没有给出仓库顶层')
      } else if (pathKey(top) !== pathKey(area.root)) {
        add('git-toplevel', false, `工作区 ${area.name} 的 root 不是仓库顶层（git 顶层是 ${top}）`)
      } else {
        add('git-toplevel', true, '工作区 root 就是 git 仓库顶层')
      }
    } catch (error) {
      add('git-toplevel', false, `读不出 git 仓库顶层：${reasonOf(error)}`)
    }
  }
  return finalizeAreaRecord({
    name: area.name,
    vcs: 'git',
    root: area.root,
    checks,
    problems,
    evidence: { method: 'git-read-only', top }
  })
}

/** The public identity fields of one strict P4 read, without any unexpected extra field. */
function identityOf(value) {
  if (!isPlainObject(value)) return null
  const identity = {}
  for (const key of ['server', 'user', 'client', 'clientRoot', 'unicode', 'charset', 'caseRule']) {
    const entry = textOf(value[key])
    if (entry !== '') identity[key] = key === 'clientRoot' ? toSlash(entry) : entry
  }
  if (isPlainObject(value.mapping)) identity.mapping = value.mapping
  if (textOf(value.mappingDigest) !== '') identity.mappingDigest = textOf(value.mappingDigest)
  return Object.keys(identity).length > 0 ? identity : null
}

/** Digest over the opened records an area probe really saw; empty list has its own stable value. */
function openedDigestOf(opened) {
  const items = (Array.isArray(opened) ? opened : [])
    .filter(isPlainObject)
    .map((item) => [
      toSlash(textOf(item.rel)),
      textOf(item.change),
      textOf(item.action),
      textOf(item.owner?.user),
      textOf(item.owner?.client)
    ])
    .sort((left, right) => (JSON.stringify(left) < JSON.stringify(right) ? -1 : (JSON.stringify(left) > JSON.stringify(right) ? 1 : 0)))
  return sha256Of(items)
}

/** The opened-list entries normalized from a strict snapshot, or null when the snapshot cannot answer. */
function openedEntriesOf(snapshot) {
  if (!isPlainObject(snapshot)) return null
  if (Array.isArray(snapshot.opened)) return snapshot.opened.filter(isPlainObject)
  if (Array.isArray(snapshot.records)) {
    return snapshot.records.filter(isPlainObject).map((item) => ({
      rel: item.rel,
      change: item.change,
      action: item.action,
      owner: item.owner ?? null
    }))
  }
  return []
}

/** Fail-closed P4 area record that never sends a command: preconditions were already missing. */
function p4RefusalOf({ area, checks, problems }) {
  return finalizeAreaRecord({
    name: area.name,
    vcs: 'p4',
    root: area.root,
    checks,
    problems,
    evidence: { method: 'none', identity: null, preRegisteredCl: null, mappingDigest: '', openedDigest: '', emptyProof: '' }
  })
}

/**
 * One read-only P4 area qualification.
 *
 * Preconditions that can be judged locally are checked before any command: the record has to carry its
 * anchors, the command has to be an explicitly injected absolute binary with the identity anchors, and a
 * pending changelist has to be pre-registered for the area. Then the same-package strict reader
 * `qualifyP4Workspace` is called (identity, mapping rules, pre-registered pending CL and opened ownership);
 * an exception from it is an explicit refusal, never a pass. Nothing here writes or creates a CL.
 * @param options - `{ module, area, context }`
 * @returns a finalized area record
 */
async function qualifyP4AreaOf({ module, workspaceName, area, context, moduleDir = '' }) {
  const checks = []
  const problems = []
  const add = (id, ok, detail) => {
    checks.push({ id, ok, detail })
    if (!ok) problems.push(detail)
  }
  const anchors = isPlainObject(area.p4) ? area.p4 : {}
  const missingAnchors = ANCHOR_KEYS.filter((key) => textOf(anchors[key]) === '')
  add(
    'anchors', missingAnchors.length === 0,
    missingAnchors.length === 0
      ? 'P4 身份锚点齐全（client / port / user / charset）'
      : `工作区记录里缺显式 p4 锚点：${missingAnchors.join('、')}；严格读取不能猜身份`
  )
  const settings = p4Settings({ root: area.root, p4: anchors }, context?.p4)
  const commandProblem = settingsProblem(settings)
  add('binary', commandProblem === null, commandProblem === null
    ? 'p4 命令是显式注入的绝对路径且带身份锚点'
    : String(commandProblem))
  const number = preRegisteredNumberOf(module, area.name)
  add(
    'preRegisteredCl', Number.isInteger(number) && number > 0,
    Number.isInteger(number) && number > 0
      ? `已显式预登记 pending CL ${number}`
      : '没有显式预登记的 pending CL（cls.<工作区>.preRegistered.number）：'
        + '旧路自动记录的 cls.<工作区>.number 不算本人已明确预登记；请先配置有效的 p4ClientPath，'
        + '并通过 decide（deliveryMode: "team-v2"）携带 p4PreRegister 提交待核候选，'
        + '或先核对本安装的宿主 P4 能力与只读批准是否齐全'
  )
  if (problems.length > 0) return p4RefusalOf({ area, checks, problems })

  const trusted = isPlainObject(context?.p4Trusted) ? context.p4Trusted : {}
  const rawWorkspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspaceRaw = isPlainObject(rawWorkspaces[area.name])
    ? { ...rawWorkspaces[area.name], root: area.root, p4: anchors }
    : { name: area.name, vcs: 'p4', root: area.root, p4: anchors }
  let outcome = null
  try {
    // The live user-approved P4 port asks the real host approval gate before its first command; the
    // exact live root Agent of this call (or its root id) travels with the workspace facts. Plain
    // isolated/simulated ports have no authorize hook and never look at these fields.
    const agent = context?.exec?.agent ?? null
    const rootId = textOf(context?.exec?.agent?.rootId ?? context?.exec?.rootId ?? context?.rootId)
    // Only the caller that proved it runs outside the module lock sets `p4AllowAsk: true`; every
    // in-lock / status / final recheck leaves it unset and the live port can only verify.
    const allowAsk = context?.p4AllowAsk === true
    outcome = await qualifyP4Workspace({
      module, workspaceName: area.name, workspace: workspaceRaw, settings, trusted,
      moduleDir, agent, rootId, allowAsk
    })
  } catch (error) {
    outcome = {
      ok: false,
      problems: [`严格 P4 分区资格核验失败：${reasonOf(error)}`],
      checks: []
    }
  }
  const returned = Array.isArray(outcome?.checks)
    ? outcome.checks.filter(isPlainObject).map((check) => ({
      id: textOf(check.id) || 'p4-check',
      ok: check.ok === true,
      detail: textOf(check.detail)
    }))
    : []
  checks.push(...returned)
  for (const problem of stringsOf(outcome?.problems)) {
    if (!problems.includes(problem)) problems.push(problem)
  }
  if (outcome?.ok !== true && problems.length === 0 && returned.every((check) => check.ok === true)) {
    problems.push('严格 P4 分区资格核验没有给出通过结论或缺口原因')
  }
  const registration = isPlainObject(outcome?.registration) ? outcome.registration : null
  const explicit = registration !== null
    && (textOf(registration.source) === 'preRegistered'
      || isPlainObject(module?.cls?.[area.name]?.preRegistered))
    && Number.isSafeInteger(registration.number) && registration.number > 0
    && registration.consistent !== false
  if (!explicit && outcome?.ok === true) {
    problems.push('P4 区的 CL 没有显式预登记入口写下的绑定（module.cls.<工作区>.preRegistered）：'
      + '只有旧路自动记录的 CL 号或来源不明的号码，不算本人已明确预登记')
  }
  const identity = identityOf(outcome?.identity)
  const snapshot = isPlainObject(outcome?.snapshot) ? outcome.snapshot : null
  const opened = openedEntriesOf(snapshot)
  const mappingDigest = textOf(outcome?.mappingDigest) || textOf(identity?.mappingDigest)
  return finalizeAreaRecord({
    name: area.name,
    vcs: 'p4',
    root: area.root,
    checks,
    problems,
    evidence: {
      method: 'strict-p4-read-only',
      identity,
      preRegisteredCl: Number.isSafeInteger(registration?.number) ? registration.number : number,
      registrationSource: textOf(registration?.source),
      mappingDigest,
      openedDigest: opened === null ? '' : openedDigestOf(opened),
      emptyProof: textOf(snapshot?.emptyProof)
    }
  })
}

/**
 * Qualify one registered area, read-only.
 *
 * Git: the declared root has to be a real directory and the git top level. P4: the strict command,
 * explicit anchors, pre-registered pending changelist and a trusted identity/ownership read. The result
 * is one record `{ ok, state, name, vcs, root, checks, problems, gaps, evidence, digest }`; a path that is
 * not a registered area is `unqualified` with a reason instead of being guessed.
 * @param options - `{ module, workspaceName, context, moduleDir }`
 * @returns the finalized area record
 */
export async function qualifyWorkspaceAreaOf({ module, workspaceName, context = {}, moduleDir = '' } = {}) {
  const info = workspaceAreasOf(module)
  const area = info.areas.find((item) => item.name === workspaceName) ?? null
  if (area === null) {
    return finalizeAreaRecord({
      name: textOf(workspaceName), vcs: '', root: '', checks: [],
      problems: [`工作区 ${String(workspaceName ?? '')} 不在模块登记的工作区里`],
      evidence: { method: 'none', identity: null, preRegisteredCl: null, mappingDigest: '', openedDigest: '', emptyProof: '' }
    })
  }
  if (area.vcs === 'git') return qualifyGitAreaOf(area)
  if (area.vcs === 'p4') return qualifyP4AreaOf({ module, workspaceName: area.name, area, context, moduleDir })
  return finalizeAreaRecord({
    name: area.name, vcs: area.vcs, root: area.root,
    checks: [{ id: 'vcs', ok: false, detail: `版本控制是 ${area.vcs || '没写'}，这一版只认 git 和 p4` }],
    problems: [],
    evidence: { method: 'none', identity: null, preRegisteredCl: null, mappingDigest: '', openedDigest: '', emptyProof: '' }
  })
}

/** The per-Slice baseline summary an area record carries for the same-version evidence. */
function baselinesOfArea(module, areaName, slices) {
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  const record = isPlainObject(cls[areaName]) ? cls[areaName] : null
  const store = isPlainObject(record?.p4Baseline) && isPlainObject(record.p4Baseline.slices)
    ? record.p4Baseline.slices
    : {}
  const all = Array.isArray(module?.slices) ? module.slices : []
  const entries = []
  for (const slice of Array.isArray(slices) ? slices : []) {
    const full = all.find((item) => textOf(item?.id) === textOf(slice.id)) ?? null
    if (full === null) continue
    const p4Baseline = areaName !== '' && isPlainObject(store[textOf(slice.id)]) ? store[textOf(slice.id)] : null
    entries.push({
      sliceId: textOf(slice.id),
      base: textOf(full.snapshots?.base) || null,
      head: textOf(full.deliveryV2?.baseline?.head) || null,
      headState: textOf(full.deliveryV2?.baseline?.headState),
      p4BaselineAt: p4Baseline === null ? null : (textOf(p4Baseline.at) || null),
      p4EmptyProof: p4Baseline === null ? '' : textOf(p4Baseline.emptyProof),
      p4OpenedCount: p4Baseline !== null && Array.isArray(p4Baseline.opened) ? p4Baseline.opened.length : null,
      // The attribution of one area also covers what every Slice of that area is allowed to change: a
      // scope change of another area's Slice is an attribution change and makes the old evidence stale.
      scopeDigest: sha256Of(sortedUnique(Array.isArray(slice.scope) ? slice.scope : []))
    })
  }
  return entries.sort((left, right) => (left.sliceId < right.sliceId ? -1 : (left.sliceId > right.sliceId ? 1 : 0)))
}

/**
 * Assess every registered area of a module and keep attribution and baseline evidence beside each
 * qualification. Read-only: the P4 probes only use the injected strict seams and fail closed when any
 * seam is missing (in that case no p4 process is started at all).
 * @param options - `{ module, context, moduleDir, at }`
 * @returns `{ ok, kind, hasP4, mixed, multi, areas, problems, digest, at }`
 */
export async function assessWorkspaceAreasOf({ module, context = {}, moduleDir = '', at = '' } = {}) {
  const info = workspaceAreasOf(module)
  const assignment = workspaceAssignmentOf(module)
  const areas = []
  for (const area of info.areas) {
    let record = null
    try {
      record = await qualifyWorkspaceAreaOf({ module, workspaceName: area.name, context, moduleDir })
    } catch (error) {
      record = finalizeAreaRecord({
        name: area.name, vcs: area.vcs, root: area.root, checks: [],
        problems: [`分区资格核验失败：${reasonOf(error)}`],
        evidence: { method: 'none', identity: null, preRegisteredCl: null, mappingDigest: '', openedDigest: '', emptyProof: '' }
      })
    }
    const slices = assignment.areas.find((item) => item.name === area.name)?.slices ?? []
    areas.push({
      ...record,
      eligible: record.ok === true,
      slices,
      sliceIds: slices.map((item) => item.id),
      baselines: baselinesOfArea(module, area.name, slices),
      current: false
    })
  }
  const problems = []
  for (const problem of [...info.problems, ...assignment.problems]) {
    if (!problems.includes(problem)) problems.push(problem)
  }
  for (const area of areas) {
    for (const problem of area.problems) {
      problems.push(`工作区 ${area.name}（${area.vcs || '没写'}）：${problem}`)
    }
  }
  const ok = info.areas.length > 0 && areas.every((area) => area.state === 'qualified')
    && assignment.orphans.length === 0 && info.problems.length === 0
  if (info.hasP4 && !ok) {
    const failed = areas.filter((area) => area.state !== 'qualified').map((area) => area.name)
    problems.unshift(`含 P4 的${info.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行`
      + `${failed.length > 0 ? `：${failed.join('、')}` : ''}`)
  }
  const digest = sha256Of({
    areas: areas.map((area) => ({ name: area.name, digest: area.digest })).sort((left, right) => (
      left.name < right.name ? -1 : (left.name > right.name ? 1 : 0)
    ))
  })
  return {
    ok,
    kind: info.kind,
    hasP4: info.hasP4,
    mixed: info.mixed,
    multi: info.multi,
    areas,
    problems,
    digest,
    at
  }
}

/**
 * The admission gate for a module that is not pure Git.
 *
 * For pure-Git modules (`kind === 'git-only'`) and for old-protocol Slices outside the isolated delivery
 * exercise this is `{ required: false, ok: true }` and no probe runs, so the old Git and old P4 paths keep
 * their exact behaviour. For a Slice that runs the delivery protocol (or a call made with the isolated
 * `deliveryPilot` switch) in a module with a P4 area (mixed or P4-only) or an unsupported area, every area
 * has to qualify: a Git Slice in a mixed module is refused just as a P4 Slice is when any area is
 * unqualified - "P4 资格不足不按纯 Git 放行". A V2 Slice is gated even when the instance has no pilot
 * switch, so a persisted V2 record can never fall back to the old path without its area evidence.
 * @param options - `{ module, slice, context, moduleDir, phase }`
 * @returns `{ required, ok, problems, kind, hasP4, mixed, areas, digest, phase, moduleDir }`
 */
export async function mixedWorkspaceGateOf({ module, slice = null, context = {}, moduleDir = '', phase = '' } = {}) {
  const info = workspaceAreasOf(module)
  const pilot = context?.deliveryPilot === true
  const teamSlice = slice !== null && isPlainObject(slice) && isTeamDelivery(slice)
  if ((!pilot && !teamSlice) || info.areas.length === 0 || info.kind === 'git-only') {
    return {
      required: false, ok: true, problems: [], kind: info.kind, hasP4: info.hasP4, mixed: info.mixed,
      areas: [], digest: '', phase, moduleDir
    }
  }
  const assessment = await assessWorkspaceAreasOf({ module, context, moduleDir })
  const problems = [...assessment.problems]
  if (slice !== null && isPlainObject(slice)) {
    const sliceId = textOf(slice.id)
    const assignment = workspaceAssignmentOf(module)
    const entry = assignment.assignments.find((item) => item.sliceId === sliceId) ?? null
    if (entry === null) problems.push(`Slice ${sliceId || '没写'} 找不到工作区归属记录`)
    else if (entry.problem !== '') problems.push(entry.problem)
  }
  const ok = assessment.ok && problems.length === 0
  return {
    required: true,
    ok,
    problems,
    kind: assessment.kind,
    hasP4: assessment.hasP4,
    mixed: assessment.mixed,
    areas: assessment.areas,
    digest: assessment.digest,
    phase,
    moduleDir
  }
}

/**
 * The same admission gate for a resume / suspension re-check, resolving the Slice by id.
 *
 * A trusted host or suspension port calls this before it clears a suspension or lets a resumed action
 * proceed. A module that is not pure Git must still pass every area's qualification; a Slice id that
 * does not exist, or a pure-Git module in the old path, never gets a pass by guessing.
 * @param options - `{ module, sliceId, context, moduleDir }`
 * @returns the same answer as `mixedWorkspaceGateOf`, or `{ required: true, ok: false, ... }` for a
 *   Slice id that cannot be found in a non-pure-Git module
 */
export async function resumeWorkspaceGateOf({ module, sliceId = '', context = {}, moduleDir = '' } = {}) {
  const info = workspaceAreasOf(module)
  const pilot = context?.deliveryPilot === true
  if (info.areas.length === 0 || info.kind === 'git-only') {
    return {
      required: false, ok: true, problems: [], kind: info.kind, hasP4: info.hasP4, mixed: info.mixed,
      areas: [], digest: '', phase: 'resume', moduleDir
    }
  }
  const wanted = textOf(sliceId)
  const slice = (Array.isArray(module?.slices) ? module.slices : [])
    .find((item) => isPlainObject(item) && textOf(item.id) === wanted) ?? null
  if (slice === null) {
    if (!pilot) {
      return {
        required: false, ok: true, problems: [], kind: info.kind, hasP4: info.hasP4, mixed: info.mixed,
        areas: [], digest: '', phase: 'resume', moduleDir
      }
    }
    return {
      required: true, ok: false,
      problems: [`恢复前逐区资格重核找不到 Slice ${wanted || '没写'}：不能确认它属于哪个工作区，不能按纯 Git 放行`],
      kind: info.kind, hasP4: info.hasP4, mixed: info.mixed, areas: [], digest: '',
      phase: 'resume', moduleDir
    }
  }
  return mixedWorkspaceGateOf({ module, slice, context, moduleDir, phase: 'resume' })
}

/** The identity subset that is stable across a check and a later report: mapping evidence stays out. */
function stableIdentityOf(value) {
  if (!isPlainObject(value)) return null
  const out = {}
  for (const key of ['server', 'user', 'client', 'clientRoot', 'unicode', 'charset', 'caseRule']) {
    if (textOf(value[key]) !== '') out[key] = key === 'clientRoot' ? toSlash(textOf(value[key])) : textOf(value[key])
  }
  return Object.keys(out).length > 0 ? out : null
}

/** The canonical version part of one evidence record: what candidate and check it belongs to. */
function currentCoreOf({ slice, workspaceName, check }) {
  const candidate = isPlainObject(check?.candidate) ? check.candidate : deliveryCandidateOf(slice)
  const baseline = isPlainObject(slice?.deliveryV2?.baseline) ? slice.deliveryV2.baseline : {}
  return {
    area: workspaceName,
    scope: sortedUnique(Array.isArray(slice?.scope) ? slice.scope : []),
    files: sortedUnique(Array.isArray(check?.files) ? check.files : []),
    baseline: {
      base: textOf(slice?.snapshots?.base) || null,
      head: textOf(baseline.head) || null,
      headState: textOf(baseline.headState)
    },
    candidate: candidate === null
      ? null
      : {
        candidateId: textOf(candidate.candidateId),
        snapshotId: textOf(candidate.snapshotId),
        policyId: textOf(candidate.policyId),
        verificationDigest: textOf(candidate.verificationDigest),
        environmentDigest: textOf(candidate.environmentDigest)
      },
    check: isPlainObject(check)
      ? { n: Number.isSafeInteger(check.n) ? check.n : null, commit: textOf(check.commit) }
      : null
  }
}

/**
 * Build the per-area evidence of one Slice and bind it to one candidate version.
 *
 * Every area is qualified live (read-only), attributed to its Slices and baselined; the Slice's own
 * scope and the real files of the checked candidate are attributed to its area and every path has to
 * resolve there. The digest covers the area records and the candidate version, so a later report or an
 * acceptance can recompute the same value and prove it is still the same version - and name the areas
 * that changed when it is not.
 * @param options - `{ module, slice, context, moduleDir, at, check }`; `check` overrides the candidate's
 *   check with `{ n, files, commit, candidate }` (the check that is being frozen right now)
 * @returns `{ schema, at, sliceId, workspace, kind, hasP4, mixed, ok, areas, current, version, digest, problems }`
 */
export async function workspaceEvidenceOf({ module, slice, context = {}, moduleDir = '', at = '', check = null } = {}) {
  const assessment = await assessWorkspaceAreasOf({ module, context, moduleDir, at })
  const workspaceName = textOf(slice?.workspace)
  const problems = [...assessment.problems]
  const areas = assessment.areas.map((area) => ({ ...area, current: area.name === workspaceName }))

  // The check the evidence is bound to: the explicit one when a check is freezing its candidate, or the
  // last passed machine check of the current candidate when a report/acceptance re-proves it.
  let chosen = null
  if (isPlainObject(check)) {
    chosen = {
      n: Number.isSafeInteger(check.n) ? check.n : null,
      files: sortedUnique(Array.isArray(check.files) ? check.files : []),
      commit: textOf(check.commit),
      candidate: isPlainObject(check.candidate) ? check.candidate : null
    }
  } else {
    const candidate = deliveryCandidateOf(slice)
    const checks = Array.isArray(slice?.checks) ? slice.checks : []
    const passed = checks.filter((item) => isPlainObject(item)
      && item.passed === true && item.skipped !== true && item.unbased !== true)
    const matched = candidate === null ? [] : passed.filter((item) => textOf(item.commit) === textOf(candidate.snapshotId))
    const pick = matched.length > 0 ? matched[matched.length - 1] : (passed.length > 0 ? passed[passed.length - 1] : null)
    chosen = pick === null
      ? null
      : {
        n: Number.isSafeInteger(pick.n) ? pick.n : null,
        files: sortedUnique(Array.isArray(pick.filesTouched) ? pick.filesTouched : []),
        commit: textOf(pick.commit),
        candidate
      }
  }
  const currentCore = currentCoreOf({ slice, workspaceName, check: chosen })
  const currentArea = areas.find((area) => area.name === workspaceName) ?? null
  if (currentArea === null) {
    problems.push(`Slice ${textOf(slice?.id) || '没写'} 的工作区 ${workspaceName || '没写'} 不在模块登记的工作区里：没有可核验的归属区`)
  } else {
    for (const path of [...currentCore.scope, ...currentCore.files]) {
      const mapped = workspaceAreaForPathOf({ module, path, workspaceName })
      if (!mapped.ok) problems.push(`归属核对：${mapped.problem}`)
      else if (mapped.area.name !== currentArea.name) {
        problems.push(`归属核对：${path} 落在工作区 ${mapped.area.name}，不属于当前片所在的工作区 ${currentArea.name}`)
      }
    }
    if (currentCore.files.length > 0 && chosen === null) {
      problems.push('这一次没有可对应的已通过检查记录：逐区证据不能绑定到某个候选版本')
    }
  }

  const areaRecords = areas.map((area) => {
    const base = {
      name: area.name,
      vcs: area.vcs,
      root: area.root,
      state: area.state,
      eligible: area.eligible === true,
      checks: area.checks,
      problems: area.problems,
      gaps: area.problems,
      evidence: {
        method: area.evidence?.method ?? '',
        ...(stableIdentityOf(area.evidence?.identity) === null ? {} : { identity: stableIdentityOf(area.evidence?.identity) }),
        preRegisteredCl: Number.isSafeInteger(area.evidence?.preRegisteredCl) ? area.evidence.preRegisteredCl : null,
        mappingDigest: textOf(area.evidence?.mappingDigest),
        openedDigest: textOf(area.evidence?.openedDigest),
        emptyProof: textOf(area.evidence?.emptyProof)
      },
      slices: area.slices,
      sliceIds: area.sliceIds,
      baselines: area.baselines,
      current: area.name === workspaceName
    }
    base.digest = sha256Of(areaDigestCoreOf(base))
    return base
  })

  const candidate = currentCore.candidate
  const version = {
    candidateId: candidate === null ? '' : textOf(candidate.candidateId),
    snapshotId: candidate === null ? '' : textOf(candidate.snapshotId),
    policyId: candidate === null ? '' : textOf(candidate.policyId),
    checkN: chosen === null ? null : chosen.n,
    commit: chosen === null ? '' : chosen.commit
  }
  const record = {
    schema: WORKSPACE_EVIDENCE_SCHEMA,
    at: textOf(at),
    sliceId: textOf(slice?.id),
    workspace: workspaceName,
    kind: assessment.kind,
    hasP4: assessment.hasP4,
    mixed: assessment.mixed,
    ok: problems.length === 0 && areaRecords.every((area) => area.state === 'qualified'),
    areas: areaRecords,
    current: {
      ...currentCore,
      candidate: currentCore.candidate,
      check: chosen === null ? null : { n: chosen.n, commit: chosen.commit }
    },
    version,
    problems,
    digest: ''
  }
  record.digest = sha256Of({
    areas: areaRecords.map((area) => ({ name: area.name, digest: area.digest })),
    current: sha256Of(currentCore)
  })
  return record
}

/**
 * Why a recorded per-area evidence no longer describes the live mixed project, or an empty list.
 *
 * A missing record, a different candidate/snapshot/policy/check, changed area qualification/attribution
 * or a failed live qualification are all gaps: the report or acceptance may not fall back to treating
 * the project as pure Git.
 * @param options - `{ recorded, live, sliceId }`
 * @returns an array of Chinese gap sentences
 */
export function workspaceEvidenceProblemsOf({ recorded, live, sliceId = '' } = {}) {
  const label = textOf(sliceId) || '这一片'
  if (!isPlainObject(recorded) || recorded.schema !== WORKSPACE_EVIDENCE_SCHEMA) {
    return [`${label} 在含 P4 的项目里，但冻结候选时没有留下逐区证据（slice.deliveryV2.workspaces）：不能按纯 Git 放行，先重新 check 重冻候选与逐区证据`]
  }
  if (!isPlainObject(live)) {
    return [`${label} 的逐区证据现场复核不了：读不出当前各区的资格与归属，不能放行`]
  }
  const problems = []
  const leftVersion = isPlainObject(recorded.version) ? recorded.version : {}
  const rightVersion = isPlainObject(live.version) ? live.version : {}
  const versionDiff = []
  for (const key of ['candidateId', 'snapshotId', 'policyId', 'checkN', 'commit']) {
    if (String(leftVersion[key] ?? '') !== String(rightVersion[key] ?? '')) versionDiff.push(key)
  }
  if (versionDiff.length > 0) {
    problems.push(`${label} 的逐区证据绑定的版本和当前冻结候选不是同一版（${versionDiff.join('、')} 变了）：`
      + '旧候选、旧检查与逐区证据不能分开沿用，先重新 check 重冻候选和逐区证据')
  }
  if (recorded.digest !== live.digest) {
    const recordedAreas = Array.isArray(recorded.areas) ? recorded.areas : []
    const liveAreas = Array.isArray(live.areas) ? live.areas : []
    const changed = []
    for (const area of recordedAreas) {
      const now = liveAreas.find((item) => textOf(item?.name) === textOf(area?.name)) ?? null
      if (now === null || textOf(now.digest) !== textOf(area.digest)) changed.push(textOf(area.name))
    }
    for (const area of liveAreas) {
      if (!recordedAreas.some((item) => textOf(item?.name) === textOf(area?.name))) changed.push(textOf(area.name))
    }
    problems.push(`含 P4 的${live.mixed ? '混合' : ''}项目逐区证据和当前现场不是同一份`
      + `${changed.length > 0 ? `（变化的工作区：${[...new Set(changed)].join('、')}）` : ''}：`
      + '资格、归属、基准或打开的归属在检查之后变了，不能沿用旧证据；先重新 check')
  }
  for (const problem of stringsOf(live.problems)) {
    if (!problems.some((item) => item.includes(problem))) problems.push(problem)
  }
  if (live.ok !== true && problems.length === 0) {
    problems.push(`含 P4 的${live.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行：请先补齐各区的严格资格`)
  }
  return problems
}

/** One line for the report's plain-text scope: the areas a mixed module registered. */
function workspaceAreasLineOf(evidence) {
  const names = evidence.areas.map((area) => `${area.name}（${area.vcs}）`).join('、')
  return `- 分区：${names}${evidence.hasP4 ? '；含 P4 的项目按逐区资格核对，不按纯 Git 放行' : ''}`
}

/**
 * The Markdown section a formal report appends for the per-area evidence.
 *
 * It names every area, its qualification result, the Slices attributed to it, their scope / the actual
 * files of the checked candidate, the baseline and the evidence digest, so the scope and the evidence
 * stay readable in the report itself instead of only in an old record.
 * @param evidence - value from `workspaceEvidenceOf`
 * @param options - `{ slice }`; optional Slice record for the current scope
 * @returns Markdown lines, or '' when there is nothing to append
 */
export function workspaceEvidenceSectionOf(evidence, { slice = null } = {}) {
  if (!isPlainObject(evidence) || !Array.isArray(evidence.areas) || evidence.areas.length === 0) return ''
  const current = isPlainObject(evidence.current) ? evidence.current : {}
  const lines = [
    '## 附：多工作区逐区证据',
    '',
    `- 证据版：候选 ${textOf(evidence.version?.candidateId).slice(0, 12) || '没记'}，快照 ${textOf(evidence.version?.snapshotId).slice(0, 12) || '没记'}，`
      + `第 ${evidence.version?.checkN ?? '?'} 次检查，摘要 ${textOf(evidence.digest).slice(0, 12)}`,
    workspaceAreasLineOf(evidence),
    ''
  ]
  for (const area of evidence.areas) {
    lines.push(`### 工作区 ${area.name}（${area.vcs}，${area.root || 'root 没写'}）${area.current === true ? ' · 本片所在区' : ''}`, '')
    const stateText = area.state === 'qualified' ? '合格（只读核验通过）' : (area.state === 'unsupported' ? '不支持' : '不合格（不能放行）')
    lines.push(`- 资格：${stateText}`)
    if (Array.isArray(area.checks) && area.checks.length > 0) {
      lines.push(`- 检查项：${area.checks.map((check) => `${check.id}=${check.ok === true ? '通过' : '未通过'}`).join('、')}`)
    }
    if (area.vcs === 'p4' && isPlainObject(area.evidence?.identity)) {
      const identity = area.evidence.identity
      lines.push(`- P4 身份：${identity.user || '没写'}@${identity.client || '没写'}，服务端 ${identity.server || '没写'}，`
        + `真实根 ${identity.clientRoot || '没写'}，字符集 ${identity.charset || '没写'}，大小写规则 ${identity.caseRule || '没写'}`)
    }
    if (area.vcs === 'p4') {
      lines.push(`- 预登记 CL：${Number.isSafeInteger(area.evidence?.preRegisteredCl) ? area.evidence.preRegisteredCl : '没有'}`)
    }
    const attributed = (Array.isArray(area.slices) ? area.slices : [])
      .map((item) => `${item.id}${item.status ? `（${item.status}）` : ''}`)
    lines.push(`- 归属的 Slice：${attributed.length > 0 ? attributed.join('、') : '（没有已登记的 Slice）'}`)
    if (area.current === true) {
      const scope = Array.isArray(current.scope) ? current.scope : []
      const files = Array.isArray(current.files) ? current.files : []
      lines.push(`- 本片范围：${scope.length > 0 ? scope.join('、') : '（没有范围）'}`)
      lines.push(`- 本次检查的真实差异文件：${files.length > 0 ? files.join('、') : '（没有文件）'}`)
      const baseline = isPlainObject(current.baseline) ? current.baseline : {}
      lines.push(`- 基准：${baseline.base ? `快照 ${baseline.base}` : '没有基线'}；仓库 HEAD ${baseline.head || (baseline.headState === 'none' ? '还没有提交' : '没记')}`)
    } else {
      const scopes = (Array.isArray(area.slices) ? area.slices : []).flatMap((item) => (
        (Array.isArray(item.scope) ? item.scope : []).map((path) => `${item.id}:${path}`)
      ))
      lines.push(`- 范围记录：${scopes.length > 0 ? scopes.join('、') : '（没有范围）'}`)
    }
    const baselines = Array.isArray(area.baselines) ? area.baselines : []
    if (baselines.length > 0) {
      lines.push(`- 基准记录：${baselines.map((item) => `${item.sliceId}=${item.base || item.p4BaselineAt || '没有基线'}`).join('、')}`)
    }
    lines.push(`- 逐区证据摘要：${area.digest || '没记'}`)
    if (Array.isArray(area.problems) && area.problems.length > 0) {
      lines.push(`- 缺口：${area.problems.join('；')}`)
    }
    lines.push('')
  }
  if (Array.isArray(evidence.problems) && evidence.problems.length > 0) {
    lines.push('逐区证据缺口：', '', ...evidence.problems.map((problem) => `- ${problem}`), '')
  }
  lines.push('这一节是只读逐区证据，不是新的授权或验收：不改变项目授权、检查、审查或验收结论。', '')
  return lines.join('\n')
}
