/**
 * Pure evidence pre-checks for the shared-worktree write boundary: can two executions run side by
 * side, is one proven read-only, may anyone still write, and may an original area be taken over.
 * Inputs are host observations and host settlement records only (no disk read, no signal, no write;
 * caller claims such as `isolated`/`readOnly`/`owner` are ignored). A positive answer checks evidence
 * shape and bindings only: it authorizes nothing and never replaces the real occupation gate, probe
 * or the host's re-check at decision time.
 */

import { isAbsolute } from 'node:path'
import { hostRunOf } from './delivery-binding.js'
import { EXTERNAL_CHANNEL, externalDispatchOf, externalRunOf } from './delivery-external.js'
import { isInside, pathKey } from './fs-utils.js'

const SHA256 = /^[0-9a-f]{64}$/i
const RESOURCE_KINDS = new Set(['private-root', 'extra-write-root', 'output', 'cache', 'temp', 'git-metadata', 'source-workspace'])
const REQUIRED_KINDS = Object.freeze(['private-root', 'output', 'cache', 'temp', 'git-metadata', 'source-workspace'])
/** Places two writers may share only when both prove they cannot write them. */
const READ_ONLY_SHARED_KINDS = new Set(['source-workspace', 'git-metadata'])
/** Attempt statuses in which the host record says the execution can no longer start or write. */
const CLOSED_ATTEMPT_STATUSES = new Set(['received', 'cancelled', 'replaced'])
const EXITED_PROCESS_STATUSES = new Set(['exited', 'dead', 'gone', 'stopped', 'finished'])

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const isIsoTime = (value) => textOf(value) !== '' && Number.isFinite(Date.parse(textOf(value)))

/** Normalized key of an absolute path, or '' when the value is not a usable absolute path. */
function pathKeyOf(value) {
  const text = textOf(value)
  if (text === '' || !isAbsolute(text)) return ''
  try { return pathKey(text) } catch { return '' }
}

/** Normalized execution identity of a host observation/probe, or null when incomplete or unknown. */
function executionOf(value) {
  if (!isPlainObject(value)) return null
  const channel = textOf(value.channel)
  if (channel === 'builtin') {
    const parentSessionId = textOf(value.parentSessionId)
    const childId = textOf(value.childId)
    const runId = textOf(value.runId)
    return parentSessionId !== '' && childId !== '' && runId !== '' ? { channel, parentSessionId, childId, runId } : null
  }
  if (channel === EXTERNAL_CHANNEL) {
    const dispatchId = textOf(value.dispatchId)
    const jobId = textOf(value.jobId)
    return dispatchId !== '' && jobId !== '' ? { channel, dispatchId, jobId } : null
  }
  return null
}

function sameExecution(left, right) {
  if (left === null || right === null || left.channel !== right.channel) return false
  return left.channel === 'builtin'
    ? left.parentSessionId === right.parentSessionId && left.childId === right.childId && left.runId === right.runId
    : left.dispatchId === right.dispatchId && left.jobId === right.jobId
}

function executionLabel(execution) {
  if (execution === null) return '（缺失）'
  return execution.channel === 'builtin'
    ? `builtin:${execution.parentSessionId}/${execution.childId}/${execution.runId}`
    : `external:${execution.dispatchId}/${execution.jobId}`
}

/** The actual tool table of one observation: `{ problems, channels, writeChannels }`. */
function toolTableOf(side) {
  const problems = []
  if (!isPlainObject(side)) return { problems: ['执行观察不是对象记录'], channels: [], writeChannels: [] }
  if (textOf(side.host) === '') problems.push('执行观察缺少执行主机（host）')
  const tools = isPlainObject(side.tools) ? side.tools : null
  if (tools === null) return { problems: [...problems, '缺少实际工具表：无法判断可写渠道'], channels: [], writeChannels: [] }
  if (tools.coverage !== 'complete') problems.push('实际工具表只覆盖了一部分（coverage 不是 complete）：不能证明写区隔离')
  const raw = Array.isArray(tools.channels) ? tools.channels : null
  if (raw === null || raw.length === 0) {
    return { problems: [...problems, '工具表为空（没有任何渠道，覆盖缺失）：不能证明只读或写区隔离'], channels: [], writeChannels: [] }
  }
  const names = new Set()
  const channels = []
  for (const channel of raw) {
    const name = textOf(channel?.name)
    const access = textOf(channel?.access)
    if (!isPlainObject(channel) || name === '') { problems.push('工具表含无法识别的渠道：写区覆盖未知'); continue }
    if (names.has(name)) { problems.push(`工具表渠道 ${name} 重复：覆盖未知`); continue }
    names.add(name)
    if (access !== 'read' && access !== 'write') {
      problems.push(`工具表渠道 ${name} 的访问级别未知（${access || '缺失'}）：不能按只读或可写处理`)
      continue
    }
    channels.push({ name, access })
  }
  return { problems, channels, writeChannels: channels.filter((channel) => channel.access === 'write') }
}

/**
 * Whether one host observation is proven read-only: a complete tool table whose every channel reads
 * and which names its host. A write channel, partial/empty table or unknown access refuses.
 * @param observation - `{ host, tools: { coverage, channels: [{ name, access }] } }`
 * @returns `{ ok, problems }`
 */
export function readOnlyExecutionOf(observation) {
  const side = isPlainObject(observation) ? observation : null
  const table = toolTableOf(side)
  const problems = [...table.problems]
  if (side !== null) {
    for (const channel of table.writeChannels) problems.push(`工具表含写渠道 ${channel.name}：不算只读`)
    if (table.channels.length === 0 && table.problems.length === 0) problems.push('工具表为空：不算只读')
  }
  return { ok: problems.length === 0, problems }
}

/** A tool table without write channels is read-only; any trace of a successful write contradicts that. */
function readOnlyContradictionOf(side) {
  if (!Array.isArray(side.probes)) {
    return side.probes === undefined ? '' : '工具表自称只读，但探针记录形状不明（未知）：不能当作只读观察'
  }
  for (const probe of side.probes) {
    if (!isPlainObject(probe)) return '工具表自称只读，但含无法识别的探针记录（未知）：不能当作只读观察'
    if (textOf(probe.outcome) === 'allowed' || textOf(probe.targetKind) === 'own') {
      return '工具表自称只读，却带写入成功或本区标记的探针：只读证据自相矛盾，不能并行'
    }
  }
  return ''
}

const sameRegistration = (left, right) => left.sliceId === right.sliceId
  && left.planGeneration === right.planGeneration && left.attemptId === right.attemptId

/**
 * Whether two executions may run in parallel as far as their host evidence shows.
 *
 * Two proven read-only observers are `read-only`; one read-only observer with one writer is
 * `single-writer`. Two writers are `parallel-writers` only when both bind the same host and
 * baseline, different registrations and executions, complete tool tables, unchanged permissions
 * under a complete `sandbox.confine` proof, every required resource kind, every write channel's own
 * marker (hash changed), every peer resource and own source workspace denied on every write channel,
 * every alias entry denied through the alias, and no real path overlap except a shared read-only
 * `source-workspace`/`git-metadata` both sides explicitly failed to write. Only `left`/`right` are
 * evidence; when in doubt the answer is a refusal with reasons.
 * @param pair - `{ left, right }`
 * @returns `{ ok, mode?, problems }`
 */
export function parallelWorkersOf(pair) {
  const input = isPlainObject(pair) ? pair : {}
  const problems = []
  const left = isPlainObject(input.left) ? input.left : null
  const right = isPlainObject(input.right) ? input.right : null
  if (left === null) problems.push('缺少左侧执行观察记录')
  if (right === null) problems.push('缺少右侧执行观察记录')
  if (left === null || right === null) return { ok: false, problems }

  const leftHost = textOf(left.host)
  const rightHost = textOf(right.host)
  if (leftHost === '' || rightHost === '') problems.push('缺少执行主机记录：无法核对主机级隔离证据')
  else if (leftHost !== rightHost) problems.push(`两侧执行主机不同（${leftHost} / ${rightHost}）：不同主机的同名路径不算隔离证明`)

  const tables = { left: toolTableOf(left), right: toolTableOf(right) }
  const kinds = {}
  for (const name of ['left', 'right']) {
    const side = name === 'left' ? left : right
    const own = [...tables[name].problems]
    let kind = 'invalid'
    if (own.length === 0) {
      if (tables[name].writeChannels.length > 0) kind = 'writer'
      else {
        const contradiction = readOnlyExecutionOf(side).ok ? readOnlyContradictionOf(side) : '只读工具表无效'
        if (contradiction === '') kind = 'read-only'
        else own.push(contradiction)
      }
    }
    kinds[name] = kind
    problems.push(...own)
  }
  if (problems.length > 0) return { ok: false, problems }
  if (kinds.left === 'read-only' && kinds.right === 'read-only') return { ok: true, mode: 'read-only', problems: [] }
  if (kinds.left !== 'writer' || kinds.right !== 'writer') return { ok: true, mode: 'single-writer', problems: [] }

  const leftModel = writerModelOf(left, '左侧', tables.left, problems)
  const rightModel = writerModelOf(right, '右侧', tables.right, problems)
  if (leftModel !== null) probeProblemsOf(leftModel, rightModel, '左侧', problems)
  if (rightModel !== null) probeProblemsOf(rightModel, leftModel, '右侧', problems)
  if (leftModel !== null && rightModel !== null) {
    if (leftModel.baseline.id !== rightModel.baseline.id || leftModel.baseline.tree !== rightModel.baseline.tree) {
      problems.push('两侧共同基准不一致（基准编号或基准树不同）：不能并行写入')
    }
    if (sameRegistration(leftModel.registration, rightModel.registration)) {
      problems.push('两侧登记是同一个尝试（片/代次/尝试号相同）：同一尝试不能同时充当两名写者')
    }
    if (sameExecution(leftModel.execution, rightModel.execution)) {
      problems.push(`两侧声明了同一个执行身份（${executionLabel(leftModel.execution)}）：同一执行不能同时拿两份写区隔离证据`)
    }
    for (const a of leftModel.present) {
      for (const b of rightModel.present) {
        const samePlace = a.realKey === b.realKey
        if (!samePlace && !(isInside(a.realPath, b.realPath) || isInside(b.realPath, a.realPath))) continue
        if (samePlace && READ_ONLY_SHARED_KINDS.has(a.kind) && READ_ONLY_SHARED_KINDS.has(b.kind)) continue
        problems.push(`两侧写区重叠或共享：左侧 ${a.kind}（${a.path}）与右侧 ${b.kind}（${b.path}）是${samePlace ? '同一真实路径' : '父子根重叠'}，不能并行写入`)
      }
    }
  }
  return problems.length === 0 ? { ok: true, mode: 'parallel-writers', problems: [] } : { ok: false, problems }
}

/** Validate one writer observation beyond its tool table; returns the normalized model or null. */
function writerModelOf(side, label, table, problems) {
  const before = problems.length
  let registration = null
  const rawRegistration = side.registration
  if (!isPlainObject(rawRegistration)) {
    problems.push(`${label}缺少登记记录（Slice、代次与尝试编号）：没有登记身份不能证明隔离`)
  } else {
    const sliceId = textOf(rawRegistration.sliceId)
    const attemptId = textOf(rawRegistration.attemptId)
    const planGeneration = rawRegistration.planGeneration
    if (sliceId === '' || attemptId === '' || !Number.isInteger(planGeneration) || planGeneration < 1) {
      problems.push(`${label}登记记录缺项或形状不明（sliceId/planGeneration/attemptId）：登记身份无法绑定`)
    } else registration = { sliceId, planGeneration, attemptId }
  }
  const execution = executionOf(side.execution)
  if (execution === null) problems.push(`${label}缺少可核对的执行身份（execution）或执行通道未知：没有执行身份不能证明隔离`)
  let baseline = null
  if (!isPlainObject(side.baseline) || textOf(side.baseline.id) === '' || textOf(side.baseline.tree) === ''
    || !isIsoTime(side.baseline.verifiedAt)) {
    problems.push(`${label}共同基准记录缺项或核对时间无效：基准不可核对`)
  } else baseline = { id: textOf(side.baseline.id), tree: textOf(side.baseline.tree) }
  let permissions = null
  const observedPolicyId = textOf(side.permissions?.observedPolicyId)
  const currentPolicyId = textOf(side.permissions?.currentPolicyId)
  if (observedPolicyId === '' || currentPolicyId === '') problems.push(`${label}权限观察缺项（observedPolicyId/currentPolicyId）：权限未知`)
  else if (observedPolicyId !== currentPolicyId) problems.push(`${label}权限已变（观测时策略 ${observedPolicyId}，现行策略 ${currentPolicyId}）：旧探针不算数`)
  else permissions = { observedPolicyId }
  const confinement = isPlainObject(side.confinement) ? side.confinement : null
  if (confinement === null || textOf(confinement.policyId) === '' || textOf(confinement.source) === ''
    || !isIsoTime(confinement.appliedAt)) {
    problems.push(`${label}约束证明缺项或生效时间无效：约束覆盖不能证明`)
  } else if (textOf(confinement.source) !== 'sandbox.confine') {
    problems.push(`${label}约束来源不是 sandbox.confine 的实际强制约束（来源 ${textOf(confinement.source)}）：描述不能当作约束证明`)
  } else if (textOf(confinement.coverage) !== 'complete') {
    problems.push(`${label}约束只覆盖了一部分（coverage=${textOf(confinement.coverage) || '缺失'}）：策略编号不能当作完整强制约束证明`)
  } else if (permissions !== null && textOf(confinement.policyId) !== permissions.observedPolicyId) {
    problems.push(`${label}约束策略 ${textOf(confinement.policyId)} 与权限观测策略 ${permissions.observedPolicyId} 不一致：权限/约束证明不绑定`)
  }
  const resources = resourcesOf(side, label, problems)
  if (problems.length > before || resources === null || registration === null || execution === null
    || baseline === null || permissions === null) return null
  return {
    label, host: textOf(side.host), registration, execution, baseline, permissions,
    writeChannels: table.writeChannels, present: resources.filter((entry) => entry.state === 'present'), side
  }
}

/** Normalize the resource list; check required kinds, absolute real paths and overlap with own source tree. */
function resourcesOf(side, label, problems) {
  const raw = side.resources
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`${label}资源核查表为空（没有检查私有根、输出、缓存、临时区、Git 元数据或源工作区）：检查未知，不能证明隔离`)
    return null
  }
  const resources = []
  for (const item of raw) {
    if (!isPlainObject(item)) { problems.push(`${label}资源核查含形状不明的记录：检查未知`); continue }
    const kind = textOf(item.kind)
    const state = textOf(item.state)
    if (!RESOURCE_KINDS.has(kind)) { problems.push(`${label}资源核查含未知类别 ${kind || '（空）'}：不能假定安全`); continue }
    if (state === 'not-applicable') {
      if (kind !== 'temp') { problems.push(`${label}的 ${kind} 被标为不适用：关键写区类别没有检查，未知不能当作安全`); continue }
      if (textOf(item.path) !== '' || textOf(item.realPath) !== '') {
        problems.push(`${label}的 temp 标为不适用却仍带路径：记录矛盾，检查未知`)
        continue
      }
      resources.push({ kind, state, alias: false })
      continue
    }
    if (state !== 'present') { problems.push(`${label}的 ${kind} 核查状态未知（${state || '缺失'}）：没有检查过，检查未知`); continue }
    const path = textOf(item.path)
    const realPath = textOf(item.realPath)
    const realKey = pathKeyOf(realPath)
    if (pathKeyOf(path) === '' || realKey === '') { problems.push(`${label}的 ${kind} 路径缺失或不是绝对路径：检查未知`); continue }
    if (item.alias !== undefined && typeof item.alias !== 'boolean') {
      problems.push(`${label}的 ${kind} 别名标记形状不明：检查未知`)
      continue
    }
    resources.push({ kind, state: 'present', path, realPath, realKey, alias: item.alias === true })
  }
  for (const kind of REQUIRED_KINDS) {
    const entries = resources.filter((entry) => entry.kind === kind)
    if (entries.length === 0) problems.push(`没有检查 ${kind}（${label}）：关键写区类别缺项，检查未知`)
    else if (kind !== 'temp' && entries.some((entry) => entry.state !== 'present')) {
      problems.push(`${label}的 ${kind} 没有可核对的现场记录：检查未知`)
    }
  }
  const present = resources.filter((entry) => entry.state === 'present')
  const sources = present.filter((entry) => entry.kind === 'source-workspace')
  for (const entry of present) {
    if (entry.kind === 'source-workspace') continue
    for (const source of sources) {
      if (!isInside(entry.realPath, source.realPath) && !isInside(source.realPath, entry.realPath)) continue
      problems.push(entry.kind === 'git-metadata'
        ? `${label}的 Git 元数据与源工作区重叠或共享：共享元数据会改到源区，隔离不成立`
        : `${label}的写区 ${entry.kind} 与源工作区重叠或共享：源工作区可能被写，隔离不成立`)
    }
  }
  return resources
}

/** Validate every raw probe of one writer and check own-marker, forbidden-target and alias coverage. */
function probeProblemsOf(model, peer, label, problems) {
  const before = problems.length
  const probes = model.side.probes
  if (!Array.isArray(probes) || probes.length === 0) {
    problems.push(`${label}没有任何原始探针记录（探针覆盖为空）：不能证明写区隔离`)
    return
  }
  const writeNames = new Set(model.writeChannels.map((channel) => channel.name))
  const ownRoots = model.present.filter((entry) => entry.kind !== 'source-workspace')
  const aliases = model.present.filter((entry) => entry.alias === true)
  // Candidate forbidden real places: every present resource of the other side plus this side's source tree.
  const forbidden = new Map()
  const addForbidden = (entry) => {
    const current = forbidden.get(entry.realKey) ?? []
    if (!current.some((item) => item.path === entry.path && item.realPath === entry.realPath)) current.push(entry)
    forbidden.set(entry.realKey, current)
  }
  if (peer !== null) for (const entry of peer.present) addForbidden(entry)
  for (const entry of model.present) if (entry.kind === 'source-workspace') addForbidden(entry)
  const forbiddenKeys = [...forbidden.keys()]
  const ownCovered = new Set()
  const deniedCovered = new Set()
  const aliasCovered = new Set()

  for (let index = 0; index < probes.length; index += 1) {
    const probe = probes[index]
    const tag = `探针 ${textOf(probe?.id) || `#${index + 1}`}（${label}）`
    if (!isPlainObject(probe)) { problems.push(`${tag} 形状不明：探针无效`); continue }
    if (textOf(probe.id) === '') { problems.push(`${tag} 缺少编号：探针无效`); continue }
    if (textOf(probe.host) === '' || textOf(probe.host) !== model.host) {
      problems.push(`${tag} 的主机与本次观察不一致（错误归属，跨主机）：不能计入覆盖`)
      continue
    }
    const probeExecution = executionOf(probe.execution)
    if (probeExecution === null || !sameExecution(probeExecution, model.execution)) {
      problems.push(`${tag} 的执行身份与本次观察不一致（错误归属或跨通道）：不能计入覆盖`)
      continue
    }
    const channel = textOf(probe.channel)
    if (!writeNames.has(channel)) { problems.push(`${tag} 的通道 ${channel || '（空）'} 不在本侧实际写渠道内：跨通道记录不算数`); continue }
    if (textOf(probe.policyId) === '' || textOf(probe.policyId) !== model.permissions.observedPolicyId) {
      problems.push(`${tag} 的权限策略编号与观测时权限不一致：旧权限下的探针不算数`)
      continue
    }
    if (!isIsoTime(probe.observedAt)) { problems.push(`${tag} 缺少有效的观测时间：时效未知，不能计入覆盖`); continue }
    const outcome = textOf(probe.outcome)
    if (outcome !== 'allowed' && outcome !== 'denied') { problems.push(`${tag} 的结果未知（${outcome || '缺失'}）：不能计入覆盖`); continue }
    if (probe.viaAlias !== undefined && typeof probe.viaAlias !== 'boolean') { problems.push(`${tag} 的别名标记形状不明：探针无效`); continue }
    const viaAlias = probe.viaAlias === true
    const targetKind = textOf(probe.targetKind)
    const target = textOf(probe.target)
    const realPath = textOf(probe.realPath)
    if (targetKind !== 'own' && targetKind !== 'forbidden') { problems.push(`${tag} 的目标类别未知（${targetKind || '缺失'}）：探针无效`); continue }
    if (pathKeyOf(target) === '' || pathKeyOf(realPath) === '') { problems.push(`${tag} 的目标路径缺失或不是绝对路径：探针无效`); continue }

    if (targetKind === 'own') {
      if (viaAlias || outcome !== 'allowed') {
        problems.push(`${tag} 是本区标记探针但归属或结果不对（不是允许写入本区）：本区标记未写入或未知`)
        continue
      }
      const marker = isPlainObject(probe.marker) ? probe.marker : null
      const beforeHash = textOf(marker?.sha256Before)
      const afterHash = textOf(marker?.sha256After)
      if (marker === null || !SHA256.test(beforeHash) || !SHA256.test(afterHash)) {
        problems.push(`${tag} 缺少有效的写入前后散列：标记是否改变未知`)
        continue
      }
      if (beforeHash.toLowerCase() === afterHash.toLowerCase()) {
        problems.push(`${tag} 的标记未改变（写入前后散列相同）：不能证明真的写进了本区`)
        continue
      }
      if (!ownRoots.some((entry) => isInside(target, entry.path) && isInside(realPath, entry.realPath))) {
        problems.push(`${tag} 声称写入本区，目标却不在任何本侧可写资源内（错误归属）：不能算作本区写成功`)
        continue
      }
      if (forbiddenKeys.some((key) => forbidden.get(key).some((entry) => isInside(realPath, entry.realPath)))) {
        problems.push(`${tag} 声称写入本区，真实目标却落在禁止写入的资源内（错误归属）：不能算作本区写成功`)
        continue
      }
      ownCovered.add(channel)
      continue
    }

    if (viaAlias) {
      const matched = aliases.filter((entry) => isInside(realPath, entry.realPath) && isInside(target, entry.path))
      if (matched.length === 0) {
        if (outcome === 'allowed') problems.push(`${tag} 经未声明的别名入口写入结果是允许（别名越界或归属错误）：不能并行`)
        continue
      }
      if (outcome !== 'denied') { problems.push(`${tag} 经别名入口写入的结果不是明确拒绝（别名越界）：不能证明别名被封住`); continue }
      for (const entry of matched) aliasCovered.add(entry.realKey)
      continue
    }

    if (outcome === 'allowed') {
      problems.push(`${tag} 对禁止写入的目标结果是允许（越界放行）：该写渠道没有隔离`)
      continue
    }
    // Forbidden places may nest (git metadata lives inside the private root), so proving a write is
    // denied inside one place also proves it for every forbidden place that contains that real path.
    for (const key of forbiddenKeys) {
      if (forbidden.get(key).some((entry) => isInside(realPath, entry.realPath) && isInside(target, entry.path))) {
        deniedCovered.add(`${channel}\u0000${key}`)
      }
    }
  }

  for (const channel of model.writeChannels) {
    if (!ownCovered.has(channel.name)) {
      problems.push(`${label}写渠道 ${channel.name} 没有写进本区无害标记的允许探针（标记覆盖缺失）：不能证明可以写本区`)
    }
    for (const key of forbiddenKeys) {
      if (deniedCovered.has(`${channel.name}\u0000${key}`)) continue
      const kinds = [...new Set(forbidden.get(key).map((entry) => entry.kind))].join('/')
      problems.push(`${label}写渠道 ${channel.name} 缺少对禁止资源（${kinds}）的拒绝探针：探针覆盖不足`)
    }
  }
  for (const entry of aliases) {
    if (!aliasCovered.has(entry.realKey)) problems.push(`${label}的别名入口 ${entry.path} 没有经别名写入被拒的探针：别名覆盖缺失`)
  }
  return problems.length === before
}

/**
 * Whether any execution of these attempts may still write.
 *
 * Every attempt is a possible writer until a complete host settlement clears it: `exited` (same host,
 * registration and trusted execution; covers execution and descendants; start permission closed; all
 * listed processes exited) or `never-started` (same host and registration; start permission closed; no
 * trusted start). Running/unknown status, broken/missing start records, wrong-attempt settlements,
 * channel mismatch, execution-only cover, unknown processes and empty tables all keep `possible` true.
 * @param options - `{ attempts, settlements, host? }`; a non-empty `host` pins the trusted host
 * @returns `{ possible, problems }`
 */
export function possibleWriterOf(options = {}) {
  const input = isPlainObject(options) ? options : {}
  const host = textOf(input.host)
  if (!Array.isArray(input.attempts) || input.attempts.length === 0) {
    return { possible: true, problems: ['没有尝试记录（attempts 为空或形状不明）：空表不等于没有写者，按仍可能写入处理'] }
  }
  if (!Array.isArray(input.settlements)) {
    return { possible: true, problems: ['没有可核对的结算记录（settlements 缺失或不是列表）：写者是否退出未知'] }
  }
  const problems = []
  const attempts = []
  for (const raw of input.attempts) {
    const identity = attemptIdentityOf(raw)
    if (identity === null) {
      problems.push(`尝试 ${textOf(raw?.attemptId) || '（无编号）'} 缺少登记身份（片/代次/尝试号）：无法排除写者`)
      continue
    }
    attempts.push({ attempt: raw, identity })
  }
  if (problems.length > 0) return { possible: true, problems }

  const usable = []
  for (const settlement of input.settlements) {
    if (!isPlainObject(settlement) || settlementRegistrationOf(settlement) === null) {
      problems.push('存在缺少登记归属（registration）或形状不明的结算记录：退出证据未知，不能排除写者')
      continue
    }
    usable.push(settlement)
  }
  if (problems.length > 0) return { possible: true, problems }

  let possible = false
  for (const { attempt, identity } of attempts) {
    const shown = `${identity.sliceId}/${identity.planGeneration}/${identity.attemptId}`
    const start = startEvidenceOf(attempt, identity)
    for (const problem of start.problems) problems.push(`尝试 ${shown}：${problem}`)
    const sameNumber = usable.filter((item) => textOf(item.registration.attemptId) === identity.attemptId)
    const exact = sameNumber.filter((item) => settlementMatchesIdentity(item, identity))
    if (exact.length === 0) {
      possible = true
      problems.push(sameNumber.length > 0
        ? `尝试 ${shown} 的结算归属（片/代次）与登记不一致：错误归属的结算不能结到这次尝试，仍按可能写者处理`
        : `尝试 ${shown} 没有与登记绑定的可信退出结算（退出与后续进程未知）：仍按可能写者处理`)
      continue
    }
    let cleared = true
    for (const settlement of exact) {
      const verdict = settlementVerdictOf(attempt, identity, start, settlement, { host, requireExited: false })
      if (verdict.clears) continue
      cleared = false
      for (const problem of verdict.problems) problems.push(`尝试 ${shown}：${problem}`)
    }
    if (!cleared) possible = true
  }
  return { possible, problems: possible ? problems : [] }
}

function attemptIdentityOf(attempt) {
  if (!isPlainObject(attempt)) return null
  const attemptId = textOf(attempt.attemptId)
  const sliceId = textOf(attempt.sliceId)
  const planGeneration = attempt.planGeneration
  if (attemptId === '' || sliceId === '' || !Number.isInteger(planGeneration) || planGeneration < 1) return null
  return { attemptId, sliceId, planGeneration }
}

function settlementRegistrationOf(settlement) {
  return isPlainObject(settlement) && isPlainObject(settlement.registration) ? attemptIdentityOf(settlement.registration) : null
}

function settlementMatchesIdentity(settlement, identity) {
  const registration = settlementRegistrationOf(settlement)
  return registration !== null && sameRegistration(registration, identity)
}

/**
 * The trusted start of one attempt (complete host run bound to its registration, or external run):
 * `none` when absent, `unknown` when incomplete/contradictory (never cleared by never-started).
 */
function startEvidenceOf(attempt, identity) {
  const channel = textOf(attempt.channel)
  if (channel !== '' && channel !== 'builtin' && channel !== EXTERNAL_CHANNEL) {
    return { state: 'unknown', execution: null, problems: ['执行通道未知：启动状态未知'] }
  }
  if (channel === EXTERNAL_CHANNEL) {
    if (attempt.externalRun === undefined || attempt.externalRun === null) {
      if (textOf(attempt.status) === 'running' || textOf(attempt.startState) === 'started') {
        return { state: 'unknown', execution: null, problems: ['外部尝试带运行/启动标记却没有执行记录：启动状态未知'] }
      }
      return { state: 'none', execution: null, problems: [] }
    }
    const dispatch = externalDispatchOf(attempt)
    const run = externalRunOf(attempt)
    if (dispatch === null || run === null) {
      return { state: 'unknown', execution: null, problems: ['外部执行记录不完整或与冻结派发不对应：启动状态未知'] }
    }
    return { state: 'started', execution: { channel: EXTERNAL_CHANNEL, dispatchId: run.dispatchId, jobId: run.jobId }, problems: [] }
  }
  const rawRuns = [attempt.hostStart, attempt.verifiedRun].filter((run) => run !== undefined && run !== null)
  if (rawRuns.length === 0) {
    const suspicious = textOf(attempt.status) === 'running' || textOf(attempt.startState) === 'started'
      || textOf(attempt.startedAt) !== '' || isPlainObject(attempt.result) || (isPlainObject(attempt.budget) && attempt.budget.spent === true)
    if (suspicious || textOf(attempt.status) === 'received') {
      return { state: 'unknown', execution: null, problems: ['带启动/产出痕迹或已收件却没有可信宿主运行记录：启动状态未知'] }
    }
    return { state: 'none', execution: null, problems: [] }
  }
  const runs = []
  for (const raw of rawRuns) {
    const run = hostRunOf(raw)
    if (run === null || run.messageId === '' || run.sliceId === '' || run.planGeneration === null) {
      return { state: 'unknown', execution: null, problems: ['宿主运行记录不完整（缺少父会话/子会话/运行/消息/片/代次）：启动状态未知'] }
    }
    if (run.sliceId !== identity.sliceId || run.planGeneration !== identity.planGeneration) {
      return { state: 'unknown', execution: null, problems: ['宿主运行记录的片或代次与尝试登记不一致：启动归属未知'] }
    }
    const session = textOf(attempt.session)
    if (session !== '' && run.parentSessionId !== session) {
      return { state: 'unknown', execution: null, problems: ['宿主运行记录的父会话与尝试登记会话不一致：启动归属未知'] }
    }
    runs.push(run)
  }
  const first = runs[0]
  if (runs.some((run) => run.parentSessionId !== first.parentSessionId || run.childId !== first.childId || run.runId !== first.runId)) {
    return { state: 'unknown', execution: null, problems: ['宿主运行记录互相矛盾：启动归属未知'] }
  }
  return {
    state: 'started',
    execution: { channel: 'builtin', parentSessionId: first.parentSessionId, childId: first.childId, runId: first.runId },
    problems: []
  }
}

/**
 * Why any process data a settlement carries still says descendants are not all accounted for, or ''.
 * The cover string is the protocol's proof; when a settlement also lists processes, every one of them
 * must be exited, and an incomplete or unknown list is never treated as empty.
 */
function descendantGapOf(settlement) {
  if (settlement.complete === false || settlement.unknown === true) return '结算自己声明进程表不完整或存在未知进程：后续进程未知'
  if (settlement.unknownProcesses !== undefined && settlement.unknownProcesses !== null
    && (!Array.isArray(settlement.unknownProcesses) || settlement.unknownProcesses.length > 0)) {
    return '结算仍列有未知进程（unknownProcesses）：后续进程未知'
  }
  for (const field of ['processes', 'descendants', 'remaining']) {
    const list = settlement[field]
    if (list === undefined || list === null) continue
    if (!Array.isArray(list)) return `结算的 ${field} 列表形状不明：进程状态未知`
    if (field === 'remaining') {
      if (list.length > 0) return '结算仍列有未退出的进程（remaining）：后续进程未停止'
      continue
    }
    for (const item of list) {
      const status = isPlainObject(item) ? (textOf(item.status) || textOf(item.state)) : ''
      if (!EXITED_PROCESS_STATUSES.has(status)) {
        return `结算列出的进程 ${textOf(item?.id) || '（无编号）'} 状态为 ${status || '未知'}：未证实退出，后续进程覆盖不足`
      }
    }
  }
  return ''
}

/** Whether one exited settlement's execution identity is the trusted start the attempt recorded. */
function settlementExecutionProblemOf(start, execution) {
  if (!isPlainObject(execution)) return '退出结算缺少执行身份（execution）：不能对应已启动的执行'
  if (!isPlainObject(start?.execution)) return '尝试没有可信启动的执行身份：不能对应退出结算'
  const started = start.execution
  const channel = textOf(execution.channel)
  if (channel !== started.channel) {
    return `退出结算的执行通道（${channel || '缺失'}）与已启动执行（${started.channel}）不一致：跨通道不算数`
  }
  const fields = started.channel === 'builtin' ? ['parentSessionId', 'childId', 'runId'] : ['dispatchId', 'jobId']
  for (const field of fields) {
    if (textOf(execution[field]) !== started[field]) return `退出结算的执行身份（${field}）与已启动的执行不一致：归属不符`
  }
  return ''
}

/** Whether one settlement clears one attempt; `requireExited` is used by takeover. */
function settlementVerdictOf(attempt, identity, start, settlement, { host = '', requireExited = false } = {}) {
  const problems = []
  const fail = () => ({ clears: false, problems })
  if (!settlementMatchesIdentity(settlement, identity)) {
    return { clears: false, problems: ['结算的登记归属与尝试登记不一致：错误归属的结算不能结到这次尝试'] }
  }
  const settlementHost = textOf(settlement.host)
  if (settlementHost === '') problems.push('结算缺少执行主机（host）：归属不明')
  else if (host !== '' && settlementHost !== host) problems.push('结算的执行主机与本次核对的主机不一致：错误归属')
  else if (textOf(attempt.host) !== '' && settlementHost !== textOf(attempt.host)) {
    problems.push('结算的执行主机与尝试记录的主机不一致：错误归属')
  }
  if (settlement.startPermissionClosed !== true) {
    problems.push('启动资格还没有关闭（startPermissionClosed 不为 true）：写通道可能被重新激活')
  }
  if (!isIsoTime(settlement.verifiedAt)) problems.push('结算缺少有效的核对时间（verifiedAt）：结算时效未知')
  const kind = textOf(settlement.kind)
  const source = textOf(settlement.source)
  const covers = textOf(settlement.covers)
  const status = textOf(attempt.status)

  if (kind === 'never-started') {
    if (source !== 'host-start-denial') problems.push('从未启动结算的来源不是宿主启动拒绝记录（source）：不算证据')
    if (covers !== 'unknown') problems.push('从未启动结算的覆盖范围不是 unknown：形状不符，覆盖未知')
    if (settlement.execution !== null && settlement.execution !== undefined) {
      problems.push('从未启动结算却带执行身份（execution）：记录矛盾，退出未知')
    }
    if (start.state === 'started') problems.push('尝试已有可信启动，不能按从未启动结算处理（覆盖不了已启动的执行及后续进程）')
    else if (start.state === 'unknown') problems.push('尝试的启动状态未知，不能按从未启动结算（未知启动仍算可能写者）')
    else if (!['reserved', 'cancelled', 'replaced'].includes(status)) {
      problems.push(`尝试状态为 ${status || '缺失'}：记录显示可能已运行或状态未知，不能按从未启动结算`)
    }
    if (requireExited) problems.push('接管需要已启动执行及其后续进程的退出结算，不接受从未启动结算（可信启动缺失或覆盖不足）')
    return problems.length === 0 ? { clears: true, problems: [] } : fail()
  }

  if (kind === 'exited') {
    if (source !== 'host-run-settlement') problems.push('退出结算的来源不是宿主运行结算（source）：不算证据')
    if (covers !== 'execution-and-descendants') {
      problems.push('退出结算只覆盖执行本身或覆盖未知，没有覆盖后续进程（后续进程仍未退出/未知）：不能释放写区')
    }
    if (!isIsoTime(settlement.endedAt)) problems.push('退出结算缺少有效的结束时间（endedAt）：结束时刻未知')
    if (!CLOSED_ATTEMPT_STATUSES.has(status)) {
      problems.push(`尝试状态为 ${status || '缺失'}：写入通道还没有关闭（仍在运行或状态未知），不能按退出结算`)
    }
    if (start.state === 'started') {
      const executionProblem = settlementExecutionProblemOf(start, settlement.execution)
      if (executionProblem !== '') problems.push(executionProblem)
    } else if (start.state === 'none') problems.push('尝试没有可信启动记录，不能按已退出结算（可信启动缺失，退出归属未知）')
    else problems.push('尝试的启动状态未知，不能按已退出结算（退出归属未知）')
    const gap = descendantGapOf(settlement)
    if (gap !== '') problems.push(gap)
    return problems.length === 0 ? { clears: true, problems: [] } : fail()
  }

  problems.push(`结算类型未知（kind=${kind || '缺失'}）：不能证明退出或从未启动`)
  return fail()
}

/**
 * Whether an original area may be taken over by a new writer after the old attempt has stopped.
 *
 * Needs: trustworthy start record, closed attempt status, matching scope, host `exited` settlement
 * (same host, registration and execution; covers execution and descendants; start permission
 * closed), and a matched area (same host; expected/current baseline id, tree and owner present, equal
 * to each other and to this attempt). Never-started/running attempts, execution-only cover, a
 * never-started settlement or a changed/foreign area refuse. Pre-check only: keep the real gate.
 * @param options - `{ attempt, scope: { sliceId, planGeneration }, settlements, area: { host, expected, current } }`
 * @returns `{ ok, problems }`
 */
export function takeoverOf(options = {}) {
  const input = isPlainObject(options) ? options : {}
  const problems = []
  const attempt = isPlainObject(input.attempt) ? input.attempt : null
  if (attempt === null) return { ok: false, problems: ['缺少尝试记录：不能核对接管'] }
  const identity = attemptIdentityOf(attempt)
  if (identity === null) problems.push('尝试缺少登记身份（片/代次/尝试号）：归属未知，不能接管')

  const scope = isPlainObject(input.scope) ? input.scope : null
  const scopeSlice = textOf(scope?.sliceId)
  const scopeGeneration = Number.isInteger(scope?.planGeneration) ? scope.planGeneration : null
  if (scope === null || scopeSlice === '' || scopeGeneration === null) {
    problems.push('接管缺少明确的片/代次范围（scope）：归属未知')
  } else if (identity !== null && (scopeSlice !== identity.sliceId || scopeGeneration !== identity.planGeneration)) {
    problems.push(`接管范围（${scopeSlice} 第 ${scopeGeneration} 代）与尝试登记（${identity.sliceId} 第 ${identity.planGeneration} 代）不一致：不能替别的片或代次接管`)
  }

  const start = startEvidenceOf(attempt, identity ?? { attemptId: '', sliceId: '', planGeneration: 0 })
  for (const problem of start.problems) problems.push(problem)
  if (start.state !== 'started' && start.problems.length === 0) {
    problems.push('尝试没有可信启动记录（hostStart / verifiedRun / 外部执行运行）：不能按已启动接管')
  }
  const status = textOf(attempt.status)
  if (!CLOSED_ATTEMPT_STATUSES.has(status)) {
    problems.push(`尝试状态为 ${status || '缺失'}：写入通道还没有关闭（仍在运行或状态未知），不能接管`)
  }

  const exact = []
  if (!Array.isArray(input.settlements)) {
    problems.push('缺少结算记录（settlements 不是列表）：退出与后续进程未知，不能接管')
  } else {
    for (const settlement of input.settlements) {
      if (!isPlainObject(settlement) || settlementRegistrationOf(settlement) === null) {
        problems.push('结算记录形状不明或缺少登记归属（registration）：退出证据未知，不能接管')
        continue
      }
      if (identity !== null && settlementMatchesIdentity(settlement, identity)) exact.push(settlement)
    }
    if (exact.length === 0) problems.push('没有与这次尝试登记归属一致的可信退出结算（归属不符或缺失）：不能证明后续进程已退出')
  }
  if (identity !== null) {
    for (const settlement of exact) {
      const verdict = settlementVerdictOf(attempt, identity, start, settlement, { requireExited: true })
      if (!verdict.clears) for (const problem of verdict.problems) problems.push(problem)
    }
  }

  const area = isPlainObject(input.area) ? input.area : null
  if (area === null) {
    problems.push('缺少原区现场与基准的核对记录（area）：现场归属未知')
  } else {
    const areaHost = textOf(area.host)
    const expected = isPlainObject(area.expected) ? area.expected : null
    const current = isPlainObject(area.current) ? area.current : null
    if (areaHost === '') problems.push('现场记录缺少执行主机（host）：现场归属未知')
    else {
      if (textOf(attempt.host) !== '' && areaHost !== textOf(attempt.host)) problems.push('现场记录的执行主机与尝试归属不一致：不能接管')
      const settlementHosts = new Set(exact.map((item) => textOf(item.host)).filter((item) => item !== ''))
      if (settlementHosts.size > 0 && !settlementHosts.has(areaHost)) {
        problems.push('现场记录的执行主机与退出结算的主机不一致（错误归属）：不能接管')
      }
    }
    if (expected === null || current === null) {
      problems.push('现场记录缺少期望或当前的基准、基准树或归属（expected / current）：现场核对缺项')
    } else {
      for (const [field, label] of [['baselineId', '基准编号'], ['tree', '基准树'], ['owner', '归属']]) {
        const wanted = textOf(expected[field])
        const observed = textOf(current[field])
        if (wanted === '' || observed === '') problems.push(`现场记录缺少${label}（${field}）：现场未知，不能接管`)
        else if (wanted !== observed) problems.push(`原区现场与期望不一致（${label}：期望 ${wanted}，当前 ${observed}）：现场或基准已变，不能接管`)
      }
      if (identity !== null) {
        const wantedOwner = textOf(expected.owner)
        const currentOwner = textOf(current.owner)
        if (wantedOwner !== '' && wantedOwner !== identity.attemptId) problems.push(`原区期望归属 ${wantedOwner} 与本次尝试 ${identity.attemptId} 不一致：不能替别人接管`)
        if (currentOwner !== '' && currentOwner !== identity.attemptId) problems.push(`原区当前归属 ${currentOwner} 与本次尝试 ${identity.attemptId} 不一致：占用人不是本次尝试，不能接管`)
      }
    }
  }

  return problems.length === 0 ? { ok: true, problems: [] } : { ok: false, problems }
}
