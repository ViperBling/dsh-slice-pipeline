/**
 * Trusted isolation proofs for parallel writers of one Git write area.
 *
 * The single-writer gate of `delivery-git-writer.js` arbitrates one physical write area. This module
 * only describes and checks the extra facts a trusted host has to present when two writers really work
 * in separate write domains: the binding to the module, plan generation, slice, task, attempt and common
 * baseline; the user authorization; the proof that their dependencies do not conflict; and the real
 * write domain (roots, outputs, caches, temporary files, Git metadata, aliases, permissions and derived
 * processes). It never reads the module records, never touches the registry and never decides a claim on
 * its own: the gate and the module-record admission call these functions and keep their own refusals.
 *
 * A proof is never taken from request parameters. It is only accepted from the trusted
 * `gateFacts.isolation` object the host itself supplies. A malformed, unknown or contradictory proof is
 * refused; it never degrades to an ordinary single writer.
 *
 * This module has no dependency on the gate or the collaboration records, so both, and the integration
 * helpers, can import it without a cycle.
 */

import { createHash } from 'node:crypto'
import { isAbsolutePath } from '../config.js'
import { isInside, pathKey, resolveAbsolute } from './fs-utils.js'

/** The proof shape this version reads. */
export const ISOLATION_SCHEMA = 1

const WRITE_MODES = Object.freeze(['bounded'])
const SHA256 = /^[0-9a-f]{64}$/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A normalized absolute path, or '' when the value is not an absolute path text. */
function absoluteOf(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '' || !isAbsolutePath(text)) return ''
  return resolveAbsolute(text)
}

/** Whether a value is a valid ISO time. */
function isValidIsoTime(value) {
  const text = textOf(value)
  return text !== '' && Number.isFinite(Date.parse(text))
}

/** Whether two absolute paths are the same place or one contains the other. */
function pathOverlaps(left, right) {
  if (left === '' || right === '') return false
  return isInside(left, right) || isInside(right, left)
}

/** Stable JSON with sorted object keys, for digests that do not depend on key order. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** Stable sha256 of one authorization record; the gate and the isolation proof use this same digest. */
export function authorizationDigestOf(authorization) {
  if (!isPlainObject(authorization)) return ''
  return createHash('sha256').update(stableStringify(authorization)).digest('hex')
}

/** One list of absolute paths: `{ problem, paths }`. */
function absolutePathsOf(value, label) {
  if (!Array.isArray(value)) return { problem: `${label} 必须是绝对路径列表`, paths: [] }
  const paths = []
  for (const item of value) {
    const path = absoluteOf(item)
    if (path === '') return { problem: `${label} 里有不是绝对路径的项：${String(item)}`, paths: [] }
    paths.push(path)
  }
  return { problem: '', paths }
}

/** Normalize a baseline binding: `{ id, commit, sha256 }`. */
function baselineOf(value, label) {
  if (!isPlainObject(value)) return { problem: `隔离证明缺少${label}`, baseline: null }
  const commit = textOf(value.commit)
  const sha256 = textOf(value.sha256).toLowerCase()
  if (commit === '') return { problem: `隔离证明的${label}缺少基准提交（commit）`, baseline: null }
  if (!SHA256.test(sha256)) return { problem: `隔离证明的${label}缺少可核对的 sha256`, baseline: null }
  return { problem: '', baseline: { id: textOf(value.id), commit, sha256 } }
}

/** Normalize one interruption binding of a suspended-Slice interrupt writer. */
function interruptionOf(value) {
  if (value === undefined || value === null) return { problem: '', interruption: null }
  if (!isPlainObject(value)) return { problem: '隔离证明的 interruption 形状不对', interruption: null }
  const suspensionId = textOf(value.suspensionId)
  const suspendedSliceId = textOf(value.suspendedSliceId)
  const areaRoot = absoluteOf(value.areaRoot)
  if (suspensionId === '' || suspendedSliceId === '' || areaRoot === '') {
    return { problem: '隔离证明的 interruption 缺少 suspensionId / suspendedSliceId / areaRoot', interruption: null }
  }
  const baseline = baselineOf(value.baseline, '挂起基准')
  if (baseline.problem !== '') return { problem: baseline.problem, interruption: null }
  return { problem: '', interruption: { suspensionId, suspendedSliceId, areaRoot, baseline: baseline.baseline } }
}

/** Normalize the write domain of one isolated execution. */
function domainOf(value) {
  if (!isPlainObject(value)) return { problem: '隔离证明缺少写域（domain）', domain: null }
  const realRoot = absoluteOf(value.realRoot)
  if (realRoot === '') return { problem: '隔离写域缺少真实根（domain.realRoot）', domain: null }
  const writable = absolutePathsOf(value.writableRoots, 'domain.writableRoots')
  if (writable.problem !== '') return { problem: writable.problem, domain: null }
  if (writable.paths.length === 0) return { problem: '隔离写域没有给出可写根（domain.writableRoots）', domain: null }
  if (!writable.paths.some((path) => pathKey(path) === pathKey(realRoot))) {
    return { problem: '隔离写域的真实根不在它自己的可写根里', domain: null }
  }
  const output = absolutePathsOf(value.outputRoots, 'domain.outputRoots')
  if (output.problem !== '') return { problem: output.problem, domain: null }
  const cache = absolutePathsOf(value.cacheRoots, 'domain.cacheRoots')
  if (cache.problem !== '') return { problem: cache.problem, domain: null }
  const temp = absolutePathsOf(value.tempRoots, 'domain.tempRoots')
  if (temp.problem !== '') return { problem: temp.problem, domain: null }
  const gitCommon = absoluteOf(value.gitCommon)
  if (gitCommon === '') return { problem: '隔离写域缺少 Git 元数据目录（domain.gitCommon）', domain: null }
  if (!Array.isArray(value.aliases)) return { problem: '隔离写域缺少路径别名清单（domain.aliases）', domain: null }
  const aliases = []
  for (const alias of value.aliases) {
    if (!isPlainObject(alias)) return { problem: '隔离写域的路径别名记录形状不对', domain: null }
    const path = absoluteOf(alias.path)
    const realPath = absoluteOf(alias.realPath)
    if (path === '' || realPath === '') return { problem: '隔离写域的路径别名缺少绝对路径（path / realPath）', domain: null }
    aliases.push({ path, realPath })
  }
  if (aliases.length > 0) {
    return { problem: '隔离写域登记了路径别名或链接入口（aliases）：别名不能算独立写域，先改为各自独立的真实目录', domain: null }
  }
  const domain = {
    realRoot,
    writableRoots: writable.paths,
    outputRoots: output.paths,
    cacheRoots: cache.paths,
    tempRoots: temp.paths,
    gitCommon,
    aliases
  }
  const roots = domain.writableRoots
  const insideOwn = (path) => roots.some((root) => isInside(path, root))
  const allPaths = [
    { label: '真实根', path: realRoot },
    ...roots.map((path) => ({ label: '可写根', path })),
    ...domain.outputRoots.map((path) => ({ label: '输出区', path })),
    ...domain.cacheRoots.map((path) => ({ label: '缓存区', path })),
    ...domain.tempRoots.map((path) => ({ label: '临时区', path })),
    { label: 'Git 元数据', path: gitCommon },
    ...aliases.flatMap((alias) => [
      { label: '别名入口', path: alias.path }, { label: '别名真身', path: alias.realPath }
    ])
  ]
  for (const item of allPaths) {
    if (!insideOwn(item.path)) {
      return { problem: `隔离写域的${item.label}（${item.path}）不在自己的可写根里，不能算独立写域`, domain: null }
    }
  }
  if (!isInside(gitCommon, realRoot)) {
    return { problem: `隔离写域的 Git 元数据（${gitCommon}）不在自己的真实根（${realRoot}）里，共用元数据不能算独立写域`, domain: null }
  }
  return { problem: '', domain }
}

/** Normalize the permissions and derived-process coverage of one isolated execution. */
function coverageOf(permissions, processes) {
  if (!isPlainObject(permissions)) return { problem: '隔离证明缺少权限观察（permissions）', permissions: null, processes: null }
  if (permissions.readOnly !== false) return { problem: '隔离写者的权限不能是只读（permissions.readOnly 应为 false）', permissions: null, processes: null }
  if (!WRITE_MODES.includes(textOf(permissions.mode))) {
    return { problem: '隔离写者的权限模式必须是受限写入（permissions.mode 应为 bounded）', permissions: null, processes: null }
  }
  if (permissions.canWrite !== true) return { problem: '隔离写者的工具不能证明可写（permissions.canWrite 应为 true）', permissions: null, processes: null }
  if (permissions.restricted !== true) return { problem: '隔离写者的工具没有受限（permissions.restricted 应为 true）', permissions: null, processes: null }
  if (permissions.backgroundCovered !== true) {
    return { problem: '隔离写者的后台/终端写通道没有覆盖（permissions.backgroundCovered 应为 true）', permissions: null, processes: null }
  }
  if (!Array.isArray(permissions.uncovered) || permissions.uncovered.length > 0) {
    return { problem: '隔离写者还有没覆盖的写通道（permissions.uncovered 应为空列表）', permissions: null, processes: null }
  }
  if (!isPlainObject(processes)) return { problem: '隔离证明缺少派生进程覆盖（processes）', permissions: null, processes: null }
  const executionId = textOf(processes.executionId)
  if (executionId === '') return { problem: '隔离证明的派生进程覆盖缺少执行身份（processes.executionId）', permissions: null, processes: null }
  if (processes.complete !== true) return { problem: '隔离证明没有说明派生进程覆盖完整（processes.complete 应为 true）', permissions: null, processes: null }
  if (!Array.isArray(processes.items) || processes.items.length === 0) {
    return { problem: '隔离证明没有给出这次执行及其派生进程（processes.items）', permissions: null, processes: null }
  }
  const items = []
  for (const item of processes.items) {
    if (!isPlainObject(item) || textOf(item.id) === '') {
      return { problem: '隔离证明的派生进程记录缺少标识（id）', permissions: null, processes: null }
    }
    if (item.pid !== undefined && item.pid !== null && !(Number.isInteger(item.pid) && item.pid > 0)) {
      return { problem: '隔离证明的派生进程记录里进程号不对（pid）', permissions: null, processes: null }
    }
    items.push({
      id: textOf(item.id),
      ...(Number.isInteger(item.pid) ? { pid: item.pid } : {}),
      ...(textOf(item.role) === '' ? {} : { role: textOf(item.role) })
    })
  }
  return {
    problem: '',
    permissions: {
      readOnly: false,
      mode: 'bounded',
      canWrite: true,
      restricted: true,
      backgroundCovered: true,
      uncovered: []
    },
    processes: { executionId, complete: true, items }
  }
}

/**
 * Validate and normalize one isolation proof.
 *
 * Only a trusted host proof is accepted (`source === 'host'`). Every field the parallel-writer rule
 * names has to be present and readable; a missing, unknown or contradictory value returns a Chinese
 * problem and no proof, so the caller refuses instead of falling back to an ordinary writer.
 * @param value - the raw `gateFacts.isolation` value
 * @returns `{ problem, proof }`; `proof` is normalized when `problem` is ''
 */
export function isolationProofOf(value) {
  if (!isPlainObject(value)) return { problem: '宿主给出的隔离证明不是对象', proof: null }
  if (value.schema !== ISOLATION_SCHEMA) return { problem: '宿主给出的隔离证明版本不明（schema 应为 1）', proof: null }
  if (textOf(value.source) !== 'host') {
    return { problem: `隔离证明的来源是「${textOf(value.source) || '未写'}」，不是受信宿主`, proof: null }
  }
  const hostId = textOf(value.hostId)
  const installId = textOf(value.installId)
  const proofId = textOf(value.proofId)
  if (hostId === '' || installId === '' || proofId === '') {
    return { problem: '隔离证明缺少宿主标识、安装标识或证明编号（hostId / installId / proofId）', proof: null }
  }
  if (!isValidIsoTime(value.observedAt)) return { problem: '隔离证明缺少有效的观测时间（observedAt）', proof: null }
  const moduleDir = absoluteOf(value.moduleDir)
  if (moduleDir === '') return { problem: '隔离证明缺少模块目录（moduleDir）', proof: null }
  if (!Number.isInteger(value.planGeneration) || value.planGeneration < 1) {
    return { problem: '隔离证明缺少计划代次（planGeneration）', proof: null }
  }
  const sliceId = textOf(value.sliceId)
  const taskId = textOf(value.taskId)
  const attemptId = textOf(value.attemptId)
  const requestId = textOf(value.requestId)
  const session = textOf(value.session)
  if (sliceId === '' || taskId === '' || requestId === '' || session === '') {
    return { problem: '隔离证明缺少片、任务、登记重试键或登记会话的绑定（sliceId / taskId / requestId / session）', proof: null }
  }
  const baseline = baselineOf(value.baseline, '共同基准')
  if (baseline.problem !== '') return { problem: baseline.problem, proof: null }
  // The writer's own input version (candidate / baseline / design argument digest) is bound separately
  // from the shared baseline tree: two Slices of one batch can share the baseline commit while their
  // own policy, snapshot or authorization differ.
  const inputDigest = textOf(value.inputDigest).toLowerCase()
  if (!SHA256.test(inputDigest)) {
    return { problem: '隔离证明缺少这一次派发自己的输入版本摘要（inputDigest）', proof: null }
  }
  const authorizationDigest = textOf(value.authorizationDigest).toLowerCase()
  if (!SHA256.test(authorizationDigest)) {
    return { problem: '隔离证明缺少用户授权的可核对摘要（authorizationDigest）', proof: null }
  }
  if (value.independent !== true) {
    return { problem: '隔离证明没有说明这一路与同模块其他写者没有依赖冲突（independent 应为 true）', proof: null }
  }
  // The shared batch authorization: every side is independently authorized (authorizationDigest), and
  // the trusted host additionally binds them to one parallel-write batch (coexist) so two Slices do
  // not have to present the very same authorization record or digest.
  if (!isPlainObject(value.coexist) || textOf(value.coexist.id) === ''
    || !SHA256.test(textOf(value.coexist.digest).toLowerCase())) {
    return { problem: '隔离证明缺少共同并写批次的授权绑定（coexist.id / coexist.digest）', proof: null }
  }
  const interruption = interruptionOf(value.interruption)
  if (interruption.problem !== '') return { problem: interruption.problem, proof: null }
  const domain = domainOf(value.domain)
  if (domain.problem !== '') return { problem: domain.problem, proof: null }
  const coverage = coverageOf(value.permissions, value.processes)
  if (coverage.problem !== '') return { problem: coverage.problem, proof: null }
  return {
    problem: '',
    proof: {
      schema: ISOLATION_SCHEMA,
      source: 'host',
      hostId,
      installId,
      proofId,
      observedAt: textOf(value.observedAt),
      moduleDir,
      planGeneration: value.planGeneration,
      sliceId,
      taskId,
      attemptId,
      requestId,
      session,
      baseline: baseline.baseline,
      inputDigest,
      authorizationDigest,
      independent: true,
      coexist: { id: textOf(value.coexist.id), digest: textOf(value.coexist.digest).toLowerCase() },
      interruption: interruption.interruption,
      domain: domain.domain,
      permissions: coverage.permissions,
      processes: coverage.processes
    }
  }
}

/**
 * Read the optional trusted isolation proof out of one `gateFacts` object.
 *
 * Absent or `null` means the ordinary single-writer path (unchanged). A value that is present but
 * unreadable is reported as present with a problem, so no caller can quietly treat a broken isolation
 * fact as a normal writer.
 * @param gateFacts - the host facts object handed to a writer admission
 * @returns `{ present, problem, proof }`
 */
export function isolationOfGateFacts(gateFacts) {
  if (!isPlainObject(gateFacts) || !Object.hasOwn(gateFacts, 'isolation')) {
    return { present: false, problem: '', proof: null }
  }
  const raw = gateFacts.isolation
  if (raw === undefined || raw === null) return { present: false, problem: '', proof: null }
  const parsed = isolationProofOf(raw)
  return { present: true, problem: parsed.problem, proof: parsed.proof }
}

/** Why one isolation proof does not bind this claim's gate facts, or ''. */
export function isolationBindingProblemOf(proof, facts) {
  const normalized = isPlainObject(proof?.domain) ? proof : isolationProofOf(proof).proof
  if (normalized === null || normalized === undefined) return '隔离证明读不出来'
  if (!isPlainObject(facts)) return '没有给出这次写区申请的绑定事实'
  const intent = textOf(facts.intent)
  if (intent !== 'write' && intent !== 'integration') {
    return '受信隔离写域只用于写者的登记、启动、交接或整合专用占用，不用于其他整段占用或现场核对'
  }
  const factModuleDir = absoluteOf(facts.moduleDir)
  if (factModuleDir === '' || pathKey(factModuleDir) !== pathKey(normalized.moduleDir)) {
    return '隔离证明的模块和这次写区申请不是同一个模块'
  }
  if (facts.planGeneration !== normalized.planGeneration) {
    return '隔离证明的计划代次和这次写区申请对不上'
  }
  if (textOf(facts.sliceId) !== normalized.sliceId) return '隔离证明的片编号和这次写区申请对不上'
  if (textOf(facts.taskId) !== normalized.taskId) return '隔离证明的交付任务和这次写区申请对不上'
  if (textOf(facts.attemptId) !== normalized.attemptId) {
    return textOf(facts.attemptId) === ''
      ? '隔离证明在登记前不应绑定到还没有编号的尝试'
      : '隔离证明的尝试编号和这次写区申请对不上'
  }
  if (textOf(facts.requestId) !== normalized.requestId) return '隔离证明的登记重试键和这次写区申请对不上'
  if (textOf(facts.actor?.sessionId) !== normalized.session) return '隔离证明的登记会话和这次写区申请对不上'
  const baselineDigest = textOf(facts.baselineDigest)
  if (baselineDigest === '' || baselineDigest !== normalized.inputDigest) {
    return '隔离证明里这一次派发的输入版本摘要（inputDigest）和这次派发对不上'
  }
  // Two distinct grants are bound separately for an integration-only hold: the host facts still carry
  // the ordinary start grant (validated by the gate's permission observation), while the independent
  // integration grant is bound here and handed in its own trusted `integrationAuthorization` field.
  const boundAuthorization = intent === 'integration' ? facts.integrationAuthorization : facts.authorization
  const authorizationDigest = authorizationDigestOf(boundAuthorization)
  if (authorizationDigest === '' || authorizationDigest !== normalized.authorizationDigest) {
    return intent === 'integration'
      ? '隔离证明绑定的独立整合作业授权和宿主给出的整合授权记录对不上'
      : '隔离证明绑定的用户授权和这次写区申请的授权记录对不上'
  }
  if (!isPlainObject(facts.installation)
    || textOf(facts.installation.installId) !== normalized.installId
    || textOf(facts.installation.hostId) !== normalized.hostId) {
    return '隔离证明的安装身份和这次写区申请的安装不是同一个'
  }
  return ''
}

/** Every absolute path one normalized domain occupies. */
export function isolationDomainPathsOf(domain) {
  const paths = []
  const add = (label, path) => {
    if (typeof path === 'string' && path !== '') paths.push({ label, path })
  }
  add('真实根', domain?.realRoot)
  for (const path of Array.isArray(domain?.writableRoots) ? domain.writableRoots : []) add('可写根', path)
  for (const path of Array.isArray(domain?.outputRoots) ? domain.outputRoots : []) add('输出区', path)
  for (const path of Array.isArray(domain?.cacheRoots) ? domain.cacheRoots : []) add('缓存区', path)
  for (const path of Array.isArray(domain?.tempRoots) ? domain.tempRoots : []) add('临时区', path)
  add('Git 元数据', domain?.gitCommon)
  for (const alias of Array.isArray(domain?.aliases) ? domain.aliases : []) {
    add('别名入口', alias?.path)
    add('别名真身', alias?.realPath)
  }
  return paths
}

/** Why one isolated write domain overlaps the source work trees, or ''. */
export function isolationSourceDisjointProblemOf(proof, sourceRoots) {
  const domain = proof?.domain ?? proof
  if (!isPlainObject(domain)) return '隔离写域读不出来'
  const roots = (Array.isArray(sourceRoots) ? sourceRoots : []).map((item) => absoluteOf(item)).filter((item) => item !== '')
  for (const item of isolationDomainPathsOf(domain)) {
    for (const root of roots) {
      if (pathOverlaps(item.path, root)) {
        return `隔离写域的${item.label}（${item.path}）和源工作区（${root}）重叠，不能算隔离`
      }
    }
  }
  return ''
}

/** Why two normalized isolation domains overlap, or ''. */
export function isolationDomainOverlapProblemOf(leftDomain, rightDomain) {
  for (const first of isolationDomainPathsOf(leftDomain)) {
    for (const second of isolationDomainPathsOf(rightDomain)) {
      if (pathOverlaps(first.path, second.path)) {
        return `两个隔离写域重叠：${first.label} ${first.path} 与${second.label} ${second.path}`
      }
    }
  }
  return ''
}

/** Whether one absolute path lies inside the isolated write domain of a proof. */
export function isolationDomainContainsPathOf(proof, absolutePath) {
  const domain = proof?.domain ?? null
  if (!isPlainObject(domain)) return '隔离写域读不出来，不能确认路径属于受信独立区'
  const path = absoluteOf(absolutePath)
  if (path === '') return '要核对的路径不是绝对路径'
  const writable = Array.isArray(domain.writableRoots) ? domain.writableRoots : []
  if (!writable.some((root) => isInside(path, root))) {
    return `路径 ${path} 不在受信隔离写域的可写根里，不能当成独立区写入`
  }
  return ''
}

/**
 * Why two isolated writers cannot run beside each other, or '' when they can.
 *
 * They have to belong to the same module and plan generation, share the common baseline and the user
 * authorization, carry distinct execution identities, and occupy write domains that do not overlap at
 * all. Same-Slice tasks may run side by side; two attempts of one task may not. When either side is an
 * interrupt writer of a suspended Slice, both must name the same suspension.
 */
export function isolationPeerProblemOf(leftProof, rightProof, { sourceRoots = [] } = {}) {
  const left = isPlainObject(leftProof?.domain) ? leftProof : isolationProofOf(leftProof).proof
  const right = isPlainObject(rightProof?.domain) ? rightProof : isolationProofOf(rightProof).proof
  if (left === null || left === undefined || right === null || right === undefined) {
    return '并写的另一路没有可读的受信隔离证明'
  }
  if (left.installId !== right.installId || left.hostId !== right.hostId) {
    return '两路隔离证明不是来自同一个安装或宿主'
  }
  if (pathKey(left.moduleDir) !== pathKey(right.moduleDir)) {
    return '两路隔离证明不是同一个模块的'
  }
  if (left.planGeneration !== right.planGeneration) {
    return '两路隔离证明不是同一代计划'
  }
  if (left.sliceId === right.sliceId && left.taskId === right.taskId) {
    return '同一个交付任务不能同时有两个写者'
  }
  if (left.baseline.commit !== right.baseline.commit || left.baseline.sha256 !== right.baseline.sha256
    || (left.baseline.id !== '' && right.baseline.id !== '' && left.baseline.id !== right.baseline.id)) {
    return '两路隔离写者没有绑定同一个共同基准'
  }
  if (left.coexist.id !== right.coexist.id || left.coexist.digest !== right.coexist.digest) {
    return '两路隔离写者不在同一个受信并写批次授权里（coexist 不一致）'
  }
  if (left.independent !== true || right.independent !== true) {
    return '两路隔离写者没有都证明依赖互不冲突'
  }
  if (left.processes.executionId === right.processes.executionId) {
    return '两路隔离写者指向同一个执行身份，不能算两路独立执行'
  }
  const leftInterrupt = left.interruption
  const rightInterrupt = right.interruption
  if (leftInterrupt !== null || rightInterrupt !== null) {
    if (leftInterrupt === null || rightInterrupt === null) {
      return '暂停期只允许绑定了同一次挂起的插队独立区写者并行'
    }
    if (leftInterrupt.suspensionId !== rightInterrupt.suspensionId
      || leftInterrupt.suspendedSliceId !== rightInterrupt.suspendedSliceId
      || pathKey(leftInterrupt.areaRoot) !== pathKey(rightInterrupt.areaRoot)
      || leftInterrupt.baseline.commit !== rightInterrupt.baseline.commit
      || leftInterrupt.baseline.sha256 !== rightInterrupt.baseline.sha256
      || (leftInterrupt.baseline.id !== '' && rightInterrupt.baseline.id !== ''
        && leftInterrupt.baseline.id !== rightInterrupt.baseline.id)) {
      return '两路插队写者绑定的是不同的挂起记录或独立区'
    }
    if (left.sliceId !== right.sliceId) return '不同插队片不能同时占用同一次挂起的独立区'
  }
  const overlap = isolationDomainOverlapProblemOf(left.domain, right.domain)
  if (overlap !== '') return overlap
  const rootList = Array.isArray(sourceRoots) ? sourceRoots : []
  if (rootList.length > 0) {
    for (const side of [left, right]) {
      const sourceProblem = isolationSourceDisjointProblemOf(side, rootList)
      if (sourceProblem !== '') return sourceProblem
    }
  }
  return ''
}

/**
 * Why an isolation proof does not match the active interruption of a suspended Slice, or ''.
 * @param proof - normalized proof
 * @param interruption - `slice.interruption` of the writer's Slice
 */
export function isolationInterruptionProblemOf(proof, interruption) {
  if (!isPlainObject(interruption) || textOf(interruption.status) !== 'active') {
    return '这一片没有生效中的插队独立区记录'
  }
  if (interruption.sharedWithMain !== false) {
    return '插队独立区和共享主工作区没有分开（sharedWithMain 必须为 false）'
  }
  const areaRoot = absoluteOf(interruption.areaRoot)
  if (areaRoot === '') return '插队独立区记录缺少真实根（areaRoot）'
  if (!isPlainObject(interruption.baseline) || textOf(interruption.baseline.commit) === ''
    || textOf(interruption.baseline.sha256) === '') {
    return '插队独立区记录缺少共同基准'
  }
  const bound = proof?.interruption
  if (bound === null || bound === undefined) {
    return '插队片必须带绑定这次挂起和独立区的受信隔离证明（interruption）'
  }
  if (bound.suspensionId !== textOf(interruption.suspensionId)
    || bound.suspendedSliceId !== textOf(interruption.suspendedSliceId)) {
    return '隔离证明绑定的挂起记录和插队片记录对不上'
  }
  if (pathKey(bound.areaRoot) !== pathKey(areaRoot)) {
    return '隔离证明绑定的挂起独立区和插队片记录对不上'
  }
  if (bound.baseline.commit !== textOf(interruption.baseline.commit)
    || bound.baseline.sha256 !== textOf(interruption.baseline.sha256).toLowerCase()
    || (textOf(interruption.baseline.id) !== '' && bound.baseline.id !== textOf(interruption.baseline.id))) {
    return '隔离证明的共同基准和插队片记录的共同基准对不上'
  }
  if (proof.baseline.commit !== bound.baseline.commit || proof.baseline.sha256 !== bound.baseline.sha256
    || (proof.baseline.id !== '' && bound.baseline.id !== '' && proof.baseline.id !== bound.baseline.id)) {
    return '隔离证明的公共基准和它绑定的挂起基准对不上'
  }
  return ''
}

/** Stable digest of the facts that must not change between registration and start of one isolated writer. */
export function isolationStableDigestOf(proof) {
  const normalized = isPlainObject(proof?.domain) ? proof : isolationProofOf(proof).proof
  if (normalized === null || normalized === undefined) return ''
  const payload = {
    schema: normalized.schema,
    source: normalized.source,
    hostId: normalized.hostId,
    installId: normalized.installId,
    moduleDir: pathKey(normalized.moduleDir),
    planGeneration: normalized.planGeneration,
    sliceId: normalized.sliceId,
    taskId: normalized.taskId,
    baseline: normalized.baseline,
    inputDigest: normalized.inputDigest,
    authorizationDigest: normalized.authorizationDigest,
    independent: normalized.independent,
    coexist: normalized.coexist,
    interruption: normalized.interruption === null ? null : {
      suspensionId: normalized.interruption.suspensionId,
      suspendedSliceId: normalized.interruption.suspendedSliceId,
      areaRoot: pathKey(normalized.interruption.areaRoot),
      baseline: normalized.interruption.baseline
    },
    domain: {
      realRoot: pathKey(normalized.domain.realRoot),
      writableRoots: normalized.domain.writableRoots.map(pathKey).sort(),
      outputRoots: normalized.domain.outputRoots.map(pathKey).sort(),
      cacheRoots: normalized.domain.cacheRoots.map(pathKey).sort(),
      tempRoots: normalized.domain.tempRoots.map(pathKey).sort(),
      gitCommon: pathKey(normalized.domain.gitCommon),
      aliases: normalized.domain.aliases
        .map((alias) => [pathKey(alias.path), pathKey(alias.realPath)])
        .sort((left, right) => (left[0] === right[0] ? (left[1] < right[1] ? -1 : 1) : (left[0] < right[0] ? -1 : 1)))
    },
    permissions: normalized.permissions,
    executionId: normalized.processes.executionId
  }
  return createHash('sha256').update(stableStringify(payload)).digest('hex')
}

/** Stable digest of one whole normalized proof, including its observation identity and binding phase. */
export function isolationDigestOf(proof) {
  const normalized = isPlainObject(proof?.domain) ? proof : isolationProofOf(proof).proof
  if (normalized === null || normalized === undefined) return ''
  return createHash('sha256').update(stableStringify(normalized)).digest('hex')
}

/** The normalized proof kept on a writer boundary or an occupation record. */
export function isolationSummaryOf(proof) {
  const normalized = isPlainObject(proof?.domain) ? proof : isolationProofOf(proof).proof
  return normalized === null || normalized === undefined ? null : structuredClone(normalized)
}
