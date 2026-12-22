/**
 * The live trusted guidance port of one installation.
 *
 * It carries one explicitly supplied, structured candidate for the minimum guidance of a direct A1
 * implementation start. Nothing here reads a design or free text, fills a template, lowers a risk,
 * or writes module state: the candidate is only shown to the person through the host's own approval
 * question and owner witness. After that witnessed answer it is stored beside the installation's
 * authority records and read back synchronously by the existing guidance seam.
 *
 * @module dsh-slice-pipeline/slice-module/live-guidance
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, join } from 'node:path'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { consentAnswerOf } from './delivery-consent.js'
import { isTeamDelivery } from './delivery-contract.js'
import { readModule } from './store.js'

const SCHEMA = 1
const KIND = 'task-guidance'
const APPROVAL_KIND = 'task-guidance'

/** The nine structured keys a task guidance candidate may carry, in display order. */
export const TASK_GUIDANCE_LABELS = Object.freeze({
  interfaces: '接口',
  algorithm: '算法约束',
  edgeInputs: '边界输入',
  failureBranches: '失败分支',
  order: '执行顺序',
  ownership: '资源所有权',
  invariants: '不变量',
  counterexamples: '反例',
  measurement: '测量条件'
})

const COMPLEX_KEYS = Object.freeze(['interfaces', 'algorithm', 'edgeInputs', 'failureBranches'])
const CRITICAL_KEYS = Object.freeze(['order', 'ownership', 'invariants', 'counterexamples', 'measurement'])
const ALLOWED_KEYS = Object.freeze([...COMPLEX_KEYS, ...CRITICAL_KEYS])
const RISKS = Object.freeze(['low', 'medium', 'high'])
const REUSE_STAGES = Object.freeze(['fix', 'next-part', 'recovery'])
const APPROVE_STAGES = Object.freeze(['implementation', 'fix', 'recovery'])
const APPROVAL_RECORD_STAGES = Object.freeze(['implementation', 'fix', 'recovery'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function sameInstallation(left, right) {
  return isPlainObject(left) && isPlainObject(right)
    && textOf(left.installId) !== '' && textOf(left.hostId) !== ''
    && textOf(left.installId) === textOf(right.installId) && textOf(left.hostId) === textOf(right.hostId)
}

function dirKeyOf(moduleDir) {
  const text = textOf(moduleDir)
  if (text === '') return ''
  try {
    return pathKey(resolveAbsolute(text))
  } catch {
    return ''
  }
}

function normalizedScopeOf(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const item of value) {
    const text = textOf(item)
    if (text !== '') seen.add(text)
  }
  return [...seen].sort()
}

function sameScope(left, right) {
  const a = normalizedScopeOf(left)
  const b = normalizedScopeOf(right)
  return a.length === b.length && a.every((item, index) => item === b[index])
}

function stableValueOf(value) {
  if (Array.isArray(value)) return value.map(stableValueOf)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableValueOf(value[key])
    }
    return out
  }
  return value
}

/**
 * A stable digest of one policy authorization record, so a guidance approval is bound to the exact
 * effective start authorization it was shown with.
 * @param authorization - the policy's authorization record
 * @returns the sha256 hex digest, or '' when there is no authorization record
 */
export function guidanceAuthorizationDigestOf(authorization) {
  if (!isPlainObject(authorization)) return ''
  return createHash('sha256').update(JSON.stringify(stableValueOf(authorization))).digest('hex')
}

function planGenerationOf(module) {
  return Number.isSafeInteger(module?.planGeneration) && module.planGeneration >= 1 ? module.planGeneration : 1
}

function moduleNameOf(module, moduleDir) {
  return textOf(module?.module) || basename(textOf(moduleDir))
}

function problemOf(problem) {
  return { ok: false, problem }
}

function candidateFieldsOf(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, problem: `taskGuidance 必须是结构化对象，只收这九个 key：${ALLOWED_KEYS.join('、')}；没有发起审批、没有记录、没有写书` }
  }
  const unknown = Object.keys(raw).filter((key) => !Object.hasOwn(TASK_GUIDANCE_LABELS, key)).sort()
  if (unknown.length > 0) {
    return {
      ok: false,
      problem: `taskGuidance 不接受这些 key：${unknown.join('、')}；只收 ${ALLOWED_KEYS.join('、')}，不收 goal、scope、facts、risk 等；没有发起审批、没有记录、没有写书`
    }
  }
  const guidance = {}
  const empty = []
  for (const key of ALLOWED_KEYS) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue
    if (typeof raw[key] !== 'string' || raw[key].trim() === '') {
      empty.push(key)
      continue
    }
    guidance[key] = raw[key].trim()
  }
  if (empty.length > 0) {
    return {
      ok: false,
      problem: `taskGuidance 的这些 key 为空或不是文字：${empty.join('、')}；每一项都要有真实的结构化内容；没有发起审批、没有记录、没有写书`
    }
  }
  return { ok: true, guidance }
}

function candidateOf(raw, risk) {
  const parsed = candidateFieldsOf(raw)
  if (!parsed.ok) return parsed
  const guidance = parsed.guidance
  if (risk === 'low') {
    return {
      ok: false,
      problem: '当前冻结政策风险为 low，最低指导不需要复杂档或关键档候选；不要传 taskGuidance，不会发起审批、没有记录、没有写书'
    }
  }
  const required = risk === 'high' ? ALLOWED_KEYS : COMPLEX_KEYS
  const missing = [...required].filter((key) => !Object.hasOwn(guidance, key))
  if (missing.length > 0) {
    const label = risk === 'high' ? '关键档' : '复杂档'
    const detail = missing.map((key) => `${key}（${TASK_GUIDANCE_LABELS[key]}）`).join('、')
    return {
      ok: false,
      problem: `taskGuidance 缺少${label}字段：${detail}；请补齐这些 key 后再调用；没有发起审批、没有记录、没有写书`
    }
  }
  return { ok: true, guidance }
}

function riskRankOf(risk) {
  return RISKS.indexOf(textOf(risk))
}

function requiredKeysOf(risk) {
  if (risk === 'high') return ALLOWED_KEYS
  if (risk === 'medium') return COMPLEX_KEYS
  return []
}

function reuseLocatorOf(request, binding) {
  return {
    moduleDir: request.moduleDir,
    moduleId: binding.moduleName,
    planGeneration: binding.planGeneration,
    stage: 'implementation',
    sliceId: binding.sliceId,
    partId: binding.partId,
    policyId: binding.policyId,
    policyRisk: binding.policyRisk,
    scope: binding.scope,
    authorizationDigest: binding.authorizationDigest
  }
}

function detailLinesOf({ moduleName, moduleDir, planGeneration, moduleRevision, sliceId, policyId, policyRisk, authorizationDigest, scope, guidance, startOperationId, executionRootId, startVersion, supplement = null }) {
  const inherited = Array.isArray(supplement?.inheritedKeys) ? supplement.inheritedKeys : []
  const added = Array.isArray(supplement?.addedKeys) ? supplement.addedKeys : []
  const inheritedSet = new Set(inherited)
  const addedSet = new Set(added)
  const stageLabel = supplement === null
    ? ''
    : `${textOf(supplement.stage) || '下游'}${Number.isSafeInteger(supplement.round) ? ` 第 ${supplement.round} 轮` : ''}`
  const lines = [
    `模块：${moduleName}（${moduleDir}）`,
    supplement === null
      ? `计划代次：${planGeneration}；模块版本：${moduleRevision}；Slice：${sliceId}；阶段：直接实现（A1/无设计）`
      : `计划代次：${planGeneration}；模块版本：${moduleRevision}；Slice：${sliceId}；阶段：下游受控补批（${stageLabel}；保留已批字段，只补新增字段）`,
    `冻结政策：${policyId}；风险档：${policyRisk}（不降档）`,
    `开工授权摘要：${authorizationDigest.slice(0, 16)}…（绑定本次有效开工授权）`,
    `开工确认操作：${startOperationId}；执行根：${executionRootId}${Number.isSafeInteger(startVersion) ? `；确认版本：${startVersion}` : ''}`,
    `范围：${scope.join('、')}`
  ]
  if (supplement === null) {
    lines.push('结构化最低指导（只补充以下结构化字段；不改写目标、范围、事实或验收，也不覆盖已有设计或修复证据）：')
    for (const key of ALLOWED_KEYS) {
      if (guidance[key] !== undefined) lines.push(`- ${TASK_GUIDANCE_LABELS[key]}（${key}）：${guidance[key]}`)
    }
    return lines
  }
  lines.push(`补批基线：沿用既有已批字段（baseApprovalId：${textOf(supplement.baseApprovalId) || '无'}；basePolicyId：${textOf(supplement.basePolicyId) || '无'}）`)
  if (inherited.length === 0) {
    lines.push('沿用既有已批字段：无（没有沿用旧基线，以下全部按当前政策新批）')
  } else {
    lines.push(`沿用既有已批字段（${inherited.length} 项，逐字继承，不改写）：`)
    for (const key of inherited) {
      if (guidance[key] !== undefined) lines.push(`- ${TASK_GUIDANCE_LABELS[key]}（${key}）：${guidance[key]}`)
    }
  }
  lines.push(`本次新增待批字段（${added.length} 项）：`)
  for (const key of added) {
    if (guidance[key] !== undefined) lines.push(`- ${TASK_GUIDANCE_LABELS[key]}（${key}）：${guidance[key]}`)
  }
  // Show every merged field even if a damaged record put a key outside the two declared sets.
  for (const key of ALLOWED_KEYS) {
    if (guidance[key] !== undefined && !inheritedSet.has(key) && !addedSet.has(key)) {
      lines.push(`- ${TASK_GUIDANCE_LABELS[key]}（${key}）：${guidance[key]}`)
    }
  }
  return lines
}

function questionOf({ moduleName, moduleDir, planGeneration, moduleRevision, sliceId, policyId, policyRisk, authorizationDigest, scope, guidance, startOperationId, executionRootId, startVersion, supplement = null }) {
  const isSupplement = supplement !== null
  const approve = isSupplement ? '同意把以上补批指导用于这次下游交付' : '同意把以上结构化指导用于这次开工'
  const reject = isSupplement ? '不同意使用这份补批指导' : '不同意使用这份结构化指导'
  const added = Array.isArray(supplement?.addedKeys) ? supplement.addedKeys : []
  const inherited = Array.isArray(supplement?.inheritedKeys) ? supplement.inheritedKeys : []
  const stageLabel = isSupplement
    ? `${textOf(supplement.stage) || '下游'}${Number.isSafeInteger(supplement.round) ? ` 第 ${supplement.round} 轮` : ''}`
    : ''
  const baseText = isSupplement
    ? `baseApprovalId：${textOf(supplement.baseApprovalId) || '无'}；basePolicyId：${textOf(supplement.basePolicyId) || '无'}`
    : ''
  return {
    id: `task-guidance-${randomUUID()}`,
    header: isSupplement ? '下游最低指导补批确认' : '开工最低指导确认',
    question: isSupplement
      ? `是否同意把下面这份结构化指导补批用于这次下游交付（${stageLabel}）？沿用既有已批 ${inherited.length} 项（${baseText}）不变，本次新增待批 ${added.length} 项；请核对模块、版本、风险、范围、授权、原开工确认与每一项字段。`
      : '是否同意把下面这份结构化指导作为这次 A1 直接实现开工任务书的最低指导？请核对模块、版本、风险、范围、授权与每一项字段。',
    detail: detailLinesOf({ moduleName, moduleDir, planGeneration, moduleRevision, sliceId, policyId, policyRisk, authorizationDigest, scope, guidance, startOperationId, executionRootId, startVersion, supplement }).join('\n'),
    options: [
      {
        label: approve,
        description: isSupplement
          ? '同意并追加记下这次补批指导；只用于当前政策、范围与原开工确认下的下游交付'
          : '同意并记下这次结构化指导批准；只用于这次同版开工'
      },
      {
        label: reject,
        description: isSupplement
          ? '不同意使用这份补批指导；不记录、不写书'
          : '不同意使用这份结构化指导；不记录、不写书'
      }
    ],
    intent: { kind: 'approval', approve, reject }
  }
}

/**
 * Create the trusted guidance port of one live context.
 * @param ctx - Cordis context of this plugin
 * @param env - trusted environment `{ installation, storageDir, holdAuthority, personVerifier, now? }`
 * @returns `{ deliveryGuidance }`; `deliveryGuidance(locator)` is the synchronous guidance seam and
 *   `deliveryGuidance.approve(request)` is its asynchronous witnessed approval entry
 */
export function createLiveGuidance(ctx, env = {}) {
  const installation = isPlainObject(env?.installation) ? { ...env.installation } : null
  if (installation === null || textOf(installation.installId) === '' || textOf(installation.hostId) === '') {
    throw new Error('受信指导端口需要安装身份（installation）：不能建立')
  }
  const storageDir = textOf(env?.storageDir)
  if (storageDir === '' || dirKeyOf(storageDir) === '') {
    throw new Error('受信指导端口需要本机受信存储目录（storageDir）：不能建立')
  }
  const verifier = env?.personVerifier
  if (!isPlainObject(verifier) || typeof verifier.ask !== 'function' || typeof verifier.verify !== 'function') {
    throw new Error('受信指导端口需要本人复核端口（personVerifier.ask/verify）：不能建立')
  }
  const holdAuthority = isPlainObject(env?.holdAuthority) ? env.holdAuthority : null
  if (holdAuthority === null || typeof holdAuthority.currentSync !== 'function') {
    throw new Error('受信指导端口需要持久持有记录端口（holdAuthority.currentSync）：不能建立')
  }
  const now = typeof env?.now === 'function' ? env.now : () => new Date().toISOString()
  const guidanceDir = join(storageDir, 'task-guidance')

  /** The native executor binding of one hold: the approving root and the named execution Lead. */
  function nativeBindingOfHold(hold, executors) {
    if (!isPlainObject(hold) || textOf(hold.id) === '') return null
    const executor = isPlainObject(executors) ? executors[textOf(hold.id)] : null
    if (!isPlainObject(executor)) return null
    const rootId = textOf(executor.rootId) || textOf(hold.subject?.rootId)
    const executorId = textOf(executor.executorId)
    if (rootId === '' || executorId === '') return null
    return { rootId, executorId, executorName: textOf(executor.executorName) }
  }

  function activeStartHoldsOf({ moduleDirKey, planGeneration, sliceId, executionRootId = '' }) {
    let loaded = null
    try {
      loaded = holdAuthority.currentSync({ installation, scope: { moduleRef: moduleDirKey, planGeneration } })
    } catch (error) {
      return { ok: false, problem: `读不到当前开工确认（${String(error?.message ?? error)}）` }
    }
    if (!isPlainObject(loaded) || loaded.ok !== true || !Array.isArray(loaded.held)) {
      return { ok: false, problem: `读不到当前开工确认的持有记录（${textOf(loaded?.problem) || '状态未知'}）` }
    }
    const executors = isPlainObject(loaded.executors) ? loaded.executors : {}
    const holds = loaded.held
      .map((hold) => ({ hold, native: nativeBindingOfHold(hold, executors) }))
      .filter(({ hold, native }) => isPlainObject(hold)
        && native !== null
        && textOf(hold.kind) === 'start-confirmation'
        && (textOf(hold.state) === '' || textOf(hold.state) === 'active')
        && dirKeyOf(hold.moduleDir) === moduleDirKey
        && (textOf(hold.sliceId) === '' || textOf(hold.sliceId) === sliceId)
        // The approving technical root is the execution-root identity bound to this guidance record.
        && (executionRootId === '' || native.rootId === executionRootId))
      .map(({ hold, native }, index) => ({
        // Old stored records carry `executionRootId`; the native binding supplies the approving root
        // and the executor Lead without rewriting the stored hold.
        hold: { ...hold, executionRootId: native.rootId, nativeExecutorId: native.executorId },
        index
      }))
      .sort((left, right) => {
        const at = String(left.hold.at ?? '').localeCompare(String(right.hold.at ?? ''))
        return at !== 0 ? at : left.index - right.index
      })
      .map((entry) => entry.hold)
    return { ok: true, holds }
  }

  function latestStartForRootOf(holds, executionRootId) {
    const matching = holds.filter((hold) => textOf(hold.executionRootId) === executionRootId)
    return matching.length > 0 ? matching[matching.length - 1] : null
  }

  function startDescriptionOf(hold) {
    return {
      startOperationId: textOf(hold.id),
      executionRootId: textOf(hold.executionRootId),
      startVersion: Number.isSafeInteger(hold.version) ? hold.version : null,
      startTechnicalRootId: textOf(hold.subject?.rootId)
    }
  }

  function sameStartOf(record, start) {
    return isPlainObject(record) && isPlainObject(start)
      && textOf(record.startOperationId) === textOf(start.startOperationId)
      && textOf(record.executionRootId) === textOf(start.executionRootId)
      && (Number.isSafeInteger(record.startVersion) ? record.startVersion : null) === start.startVersion
  }

  function startStillActiveProblemOf(binding) {
    const loaded = activeStartHoldsOf({
      moduleDirKey: binding.moduleDirKey,
      planGeneration: binding.planGeneration,
      sliceId: binding.sliceId,
      executionRootId: binding.executionRootId
    })
    if (!loaded.ok) return `${loaded.problem}；不能确认原开工授权仍然有效`
    const latest = latestStartForRootOf(loaded.holds, binding.executionRootId)
    if (latest === null) return '原开工确认已经不在生效记录里（已撤销、已结束或执行根变了）'
    const current = startDescriptionOf(latest)
    if (!sameStartOf(current, binding)) {
      return '原开工操作已经换批或不再是最新确认（操作、执行根或确认版本对不上）'
    }
    return ''
  }

  function authorizedRecordOf(record) {
    if (!isPlainObject(record) || textOf(record.startOperationId) === '' || textOf(record.executionRootId) === '') {
      return { ok: false, problem: '指导批准没有绑定开工操作或执行根' }
    }
    const loaded = activeStartHoldsOf({
      moduleDirKey: record.moduleDirKey,
      planGeneration: record.planGeneration,
      sliceId: record.sliceId,
      executionRootId: record.executionRootId
    })
    if (!loaded.ok) return { ok: false, problem: loaded.problem }
    const latest = latestStartForRootOf(loaded.holds, record.executionRootId)
    if (latest === null) return { ok: false, problem: '原开工确认已失效' }
    const desc = startDescriptionOf(latest)
    if (!sameStartOf(desc, record)) return { ok: false, problem: '原开工操作已换批或不再是最新确认' }
    return { ok: true, hold: latest }
  }

  function recordsOf() {
    if (!existsSync(guidanceDir)) return []
    let names = []
    try {
      names = readdirSync(guidanceDir).filter((name) => name.endsWith('.json')).sort()
    } catch {
      return []
    }
    const records = []
    for (const name of names) {
      try {
        const value = JSON.parse(readFileSync(join(guidanceDir, name), 'utf8'))
        if (!isPlainObject(value) || value.schema !== SCHEMA || value.kind !== KIND || value.approved !== true) continue
        if (!sameInstallation(value.installation, installation)) continue
        if (!isPlainObject(value.guidance)) continue
        if (Object.keys(value.guidance).some((key) => !Object.hasOwn(TASK_GUIDANCE_LABELS, key))) continue
        if (typeof value.approvalId !== 'string' || value.approvalId === '' || value.approvalId !== name.slice(0, -5)) continue
        records.push(value)
      } catch {
        /* a damaged record is not an approval; keep reading other records */
      }
    }
    return records
  }

  function locatorMatchOf(locator) {
    if (!isPlainObject(locator)) return null
    const moduleDirKey = dirKeyOf(locator.moduleDir)
    const planGeneration = Number.isSafeInteger(locator.planGeneration) ? locator.planGeneration : null
    const sliceId = textOf(locator.sliceId)
    const partId = textOf(locator.partId)
    const stage = textOf(locator.stage) || 'implementation'
    const policyId = textOf(locator.policyId)
    const policyRisk = textOf(locator.policyRisk)
    const authorizationDigest = textOf(locator.authorizationDigest)
    const moduleId = textOf(locator.moduleId) || textOf(locator.module)
    const scope = normalizedScopeOf(locator.scope)
    if (moduleDirKey === '' || planGeneration === null || sliceId === '' || partId === ''
      || policyId === '' || policyRisk === '' || authorizationDigest === '' || scope.length === 0) {
      return null
    }
    return {
      stage, policyId, policyRisk,
      match: (record) => record.moduleDirKey === moduleDirKey
        && record.planGeneration === planGeneration
        && record.sliceId === sliceId
        && record.partId === partId
        && record.authorizationDigest === authorizationDigest
        && (moduleId === '' || record.moduleName === moduleId)
        && sameScope(record.scope, scope)
    }
  }

  function matchingRecordsOf(locator) {
    const fields = locatorMatchOf(locator)
    if (fields === null) return []
    const records = recordsOf().filter((record) => fields.match(record))
    if (!REUSE_STAGES.includes(fields.stage)) {
      // An implementation locator only reads implementation approvals: downstream records never
      // flow backwards into a direct implementation start.
      return records.filter((record) => record.stage === fields.stage
        && record.policyId === fields.policyId
        && record.policyRisk === fields.policyRisk)
    }
    // Downstream stages may read the latest valid implementation/fix/recovery approval under the
    // very same policy, risk, authorization and scope. A lower-risk or older-policy record is never
    // borrowed: without a same-policy approval the assessment fails closed on the missing fields.
    return records.filter((record) => APPROVAL_RECORD_STAGES.includes(record.stage)
      && record.policyId === fields.policyId
      && record.policyRisk === fields.policyRisk)
  }

  function latestOf(records) {
    return [...records].sort((left, right) => {
      const at = String(left.at ?? '').localeCompare(String(right.at ?? ''))
      return at !== 0 ? at : String(left.approvalId).localeCompare(String(right.approvalId))
    }).pop() ?? null
  }

  function deliveryGuidance(locator) {
    const records = matchingRecordsOf(locator)
    const ordered = [...records].sort((left, right) => {
      const at = String(right.at ?? '').localeCompare(String(left.at ?? ''))
      return at !== 0 ? at : String(right.approvalId).localeCompare(String(left.approvalId))
    })
    const stage = textOf(locator?.stage) || 'implementation'
    if (!REUSE_STAGES.includes(stage)) {
      for (const record of ordered) {
        if (!authorizedRecordOf(record).ok) continue
        return { guidance: clone(record.guidance) }
      }
      return {}
    }
    const fields = locatorMatchOf(locator)
    if (fields !== null) {
      const higher = recordsOf().filter((record) => fields.match(record)
        && APPROVAL_RECORD_STAGES.includes(record.stage)
        && riskRankOf(record.policyRisk) > riskRankOf(fields.policyRisk))
      for (const record of higher) {
        if (authorizedRecordOf(record).ok) return {}
      }
    }
    const round = Number.isSafeInteger(locator?.round) ? locator.round : null
    const active = ordered.filter((record) => authorizedRecordOf(record).ok)
    const sameStage = active.filter((record) => record.stage === stage)
    const sameRound = round === null
      ? sameStage.filter((record) => (Number.isSafeInteger(record.round) ? record.round : null) === null)
      : sameStage.filter((record) => record.round === round)
    const rest = active.filter((record) => !sameStage.includes(record))
    for (const record of [...sameRound, ...sameStage.filter((item) => !sameRound.includes(item)), ...rest]) {
      return { guidance: clone(record.guidance) }
    }
    return {}
  }

  async function readCurrent(moduleDir, expectedRevision) {
    let current = null
    try {
      current = await readModule(moduleDir)
    } catch (error) {
      return { ok: false, problem: `读不到当前模块版本（${String(error?.message ?? error)}）：不能确认版本，不发起审批` }
    }
    if (!isPlainObject(current) || !Number.isSafeInteger(current.revision)) {
      return { ok: false, problem: '当前模块没有可核对的版本号：不能确认版本，不发起审批' }
    }
    if (current.revision !== expectedRevision) {
      return { ok: false, problem: `模块版本在预检时已经变化（当前 revision ${current.revision}，这次是 ${expectedRevision}）：拒绝这次指导审批，请重新读取后再调用` }
    }
    return { ok: true, module: current }
  }

  function sliceVersionProblemOf(current, binding) {
    const currentSlice = (Array.isArray(current?.slices) ? current.slices : [])
      .find((item) => item?.id === binding.sliceId) ?? null
    if (currentSlice === null) return `当前模块里找不到 ${binding.sliceId}：不能审批这份指导`
    if (isPlainObject(currentSlice.design)) return `${binding.sliceId} 已有设计记录：taskGuidance 只用于 A1/无设计的直接实现，不能覆盖设计`
    if (currentSlice.manualImplementation === true) return `${binding.sliceId} 是人工实施片：taskGuidance 只用于受控 A1 直接实现，不能审批这份指导`
    if (!['planned', 'designing'].includes(currentSlice.status)) {
      return `${binding.sliceId} 现在的状态是 ${String(currentSlice.status ?? '未知')}，不是直接实现开工可用的未开工状态：不能审批这份指导`
    }
    if (planGenerationOf(current) !== binding.planGeneration) {
      return `模块计划代次已经变化（当前 ${planGenerationOf(current)}，这次是 ${binding.planGeneration}）：不能审批这份指导`
    }
    return ''
  }

  function supplementVersionProblemOf(current, binding) {
    const currentSlice = (Array.isArray(current?.slices) ? current.slices : [])
      .find((item) => item?.id === binding.sliceId) ?? null
    if (currentSlice === null) return `当前模块里找不到 ${binding.sliceId}：不能补批这份指导`
    if (isPlainObject(currentSlice.design)) {
      return `${binding.sliceId} 已有设计记录：下游补批只用于 A1/无设计的直接实现，不能覆盖设计`
    }
    if (currentSlice.manualImplementation === true) {
      return `${binding.sliceId} 是人工实施片：taskGuidance 只用于受控 A1 交付，不能补批这份指导`
    }
    if (!isTeamDelivery(currentSlice)) {
      return `${binding.sliceId} 不是正式 V2 交付片：下游补批只用于正式 V2 的 A1 受控交付`
    }
    const allowedStatuses = binding.stage === 'fix'
      ? ['verifying', 'blocked']
      : binding.stage === 'recovery'
        ? ['checked', 'review-ready', 'implementing']
        : []
    if (allowedStatuses.length === 0 || !allowedStatuses.includes(textOf(currentSlice.status))) {
      return `${binding.sliceId} 现在的状态是 ${String(currentSlice.status ?? '未知')}，不是 ${binding.stage === 'fix' ? '开修复轮' : '写恢复实现书'} 可补批的状态：不能补批这份指导`
    }
    if (!sameScope(currentSlice.scope, binding.scope)) {
      return `${binding.sliceId} 的写入范围与这次补批绑定的范围不一致：不能补批这份指导`
    }
    const currentPolicy = isPlainObject(currentSlice?.deliveryV2?.policy) ? currentSlice.deliveryV2.policy : null
    if (currentPolicy === null
      || textOf(currentPolicy.policyId) !== binding.policyId
      || textOf(currentPolicy.risk) !== binding.policyRisk) {
      return `${binding.sliceId} 的冻结政策已经变化（policyId 或风险档与这次补批不一致）：不能补批这份指导`
    }
    if (guidanceAuthorizationDigestOf(currentPolicy.authorization) !== binding.authorizationDigest) {
      return `${binding.sliceId} 的冻结政策授权已经变化（authorizationDigest 与这次补批不一致）：不能补批这份指导`
    }
    if (planGenerationOf(current) !== binding.planGeneration) {
      return `模块计划代次已经变化（当前 ${planGenerationOf(current)}，这次是 ${binding.planGeneration}）：不能补批这份指导`
    }
    return ''
  }

  function policyHistoryIdsOf(currentSlice) {
    const history = Array.isArray(currentSlice?.deliveryV2?.policyHistory)
      ? currentSlice.deliveryV2.policyHistory
      : []
    return history
      .map((item) => textOf(typeof item === 'string' ? item : item?.policyId))
      .filter((id) => id !== '')
  }

  function bindingBaseMatchOf(binding) {
    return (record) => record.moduleDirKey === binding.moduleDirKey
      && record.planGeneration === binding.planGeneration
      && record.sliceId === binding.sliceId
      && record.partId === binding.partId
      && record.authorizationDigest === binding.authorizationDigest
      && (binding.moduleName === '' || record.moduleName === binding.moduleName)
      && sameScope(record.scope, binding.scope)
      && sameStartOf(record, binding)
  }

  function eligibleRecordsOf(binding) {
    const match = bindingBaseMatchOf(binding)
    return recordsOf().filter((record) => APPROVAL_RECORD_STAGES.includes(record.stage)
      && match(record)
      && authorizedRecordOf(record).ok)
  }

  async function approve(request = {}) {
    try {
      if (request?.signal?.aborted === true) {
        return problemOf('这次调用在发起指导审批前已经中断；没有发起审批、没有记录、没有写书')
      }
      const agent = isPlainObject(request?.agent) ? request.agent : null
      const agentId = textOf(agent?.id)
      const rootId = textOf(request?.rootId)
      if (agent === null || agentId === '' || rootId === '' || agentId !== rootId) {
        return problemOf('指导审批只能由实际执行根发起（需要活根会话 id 与 rootId 一致）：没有发起审批、没有记录、没有写书')
      }
      const policy = isPlainObject(request?.policy) ? request.policy : null
      const policyRisk = textOf(policy?.risk)
      const policyId = textOf(policy?.policyId)
      if (policy === null || !RISKS.includes(policyRisk)) {
        return problemOf('缺少本次开工的冻结政策或风险档位无效：不能确认风险，不发起审批、没有记录、没有写书')
      }
      if (textOf(request?.policyRisk) !== policyRisk) {
        return problemOf('这次请求的风险档和冻结政策不一致：不能确认风险，不发起审批、没有记录、没有写书')
      }
      if (policyId === '' || textOf(request?.policyId) !== policyId) {
        return problemOf('缺少本次开工的政策编号或与冻结政策不一致：不能确认政策版本，不发起审批、没有记录、没有写书')
      }
      if (request?.authorizationState !== 'authorized') {
        return problemOf('这次开工没有通过当前有效授权核对（执行根、项目授权或调用者不符）：不能发起指导审批、没有记录、没有写书')
      }
      const authorizationDigest = guidanceAuthorizationDigestOf(policy.authorization)
      if (authorizationDigest === '') {
        return problemOf('本次开工的冻结政策没有授权引用（policy.authorization）：不能把指导绑定到有效授权，不发起审批、没有记录、没有写书')
      }
      if (textOf(request?.authorizationDigest) !== '' && textOf(request.authorizationDigest) !== authorizationDigest) {
        return problemOf('这次请求的授权摘要和冻结政策里的授权不一致：不能确认有效授权，不发起审批、没有记录、没有写书')
      }
      const requestedStage = textOf(request?.stage) || 'implementation'
      if (!APPROVE_STAGES.includes(requestedStage)) {
        return problemOf('taskGuidance 只用于直接实现开工（stage=implementation）或下游补批（stage=fix / recovery）：不发起审批、没有记录、没有写书')
      }
      const supplement = requestedStage !== 'implementation'
      let round = null
      if (supplement) {
        if (policyRisk === 'low') {
          return problemOf('当前冻结政策风险为 low：最低指导不需要补批，不能发起补批审批；没有记录、没有写书')
        }
        if (requestedStage === 'fix') {
          if (!Number.isSafeInteger(request?.round) || request.round < 1) {
            return problemOf('下游 fix 补批需要正整数审查轮次 round：不能绑定环节，不发起审批、没有记录、没有写书')
          }
          round = request.round
        } else if (request?.round !== undefined && request?.round !== null) {
          return problemOf('下游 recovery 补批的 round 必须为 null：不能绑定环节，不发起审批、没有记录、没有写书')
        }
      }
      let initialGuidance = null
      if (!supplement) {
        const checked = candidateOf(request?.taskGuidance, policyRisk)
        if (!checked.ok) return checked
        initialGuidance = checked.guidance
      }
      const moduleDir = textOf(request?.moduleDir)
      const moduleDirKey = dirKeyOf(moduleDir)
      if (moduleDir === '' || moduleDirKey === '') {
        return problemOf('缺少真实的绝对模块目录（moduleDir）：不能绑定模块，不发起审批、没有记录、没有写书')
      }
      const moduleRevision = Number.isSafeInteger(request?.moduleRevision) ? request.moduleRevision : null
      if (moduleRevision === null || moduleRevision < 0) {
        return problemOf('缺少当前模块版本号（moduleRevision）：不能绑定版本，不发起审批、没有记录、没有写书')
      }
      const sliceId = textOf(request?.sliceId)
      if (sliceId === '') {
        return problemOf(supplement
          ? '下游补批需要明确的 Slice（sliceId）：不发起审批、没有记录、没有写书'
          : 'taskGuidance 只用于直接实现（stage=implementation）且有明确 Slice：不发起审批、没有记录、没有写书')
      }
      const partId = textOf(request?.partId) || textOf(request?.part?.id) || textOf(request?.part) || sliceId
      if (partId === '') {
        return problemOf('缺少这次指导所属的 partId：不能绑定环节，不发起审批、没有记录、没有写书')
      }
      const scope = normalizedScopeOf(request?.scope)
      if (scope.length === 0) {
        return problemOf('缺少这次开工的写入范围（scope）：不能绑定范围，不发起审批、没有记录、没有写书')
      }
      const planGeneration = Number.isSafeInteger(request?.planGeneration) && request.planGeneration >= 1
        ? request.planGeneration
        : null
      if (planGeneration === null) {
        return problemOf('缺少有效的计划代次（planGeneration）：不能绑定版本，不发起审批、没有记录、没有写书')
      }
      const preflight = await readCurrent(moduleDir, moduleRevision)
      if (!preflight.ok) return problemOf(preflight.problem)
      const current = preflight.module
      const currentSlice = (Array.isArray(current?.slices) ? current.slices : [])
        .find((item) => item?.id === sliceId) ?? null
      const binding = {
        moduleDir, moduleDirKey,
        moduleName: moduleNameOf(current, moduleDir),
        planGeneration, moduleRevision, sliceId, partId, stage: requestedStage, round,
        policyId, policyRisk, authorizationDigest, scope
      }
      const versionProblemOf = supplement ? supplementVersionProblemOf : sliceVersionProblemOf
      const versionProblem = versionProblemOf(current, binding)
      if (versionProblem !== '') return problemOf(`${versionProblem}；没有发起审批、没有记录、没有写书`)
      const startHolds = activeStartHoldsOf({ moduleDirKey, planGeneration, sliceId, executionRootId: agentId })
      if (!startHolds.ok) {
        return problemOf(`${startHolds.problem}；没有发起审批、没有记录、没有写书`)
      }
      const startHold = latestStartForRootOf(startHolds.holds, agentId)
      if (startHold === null) {
        return problemOf('当前没有绑定到这个执行根的生效开工确认（start-confirmation）：不能发起指导审批、没有记录、没有写书')
      }
      Object.assign(binding, startDescriptionOf(startHold))
      let guidance = initialGuidance
      let supplementInfo = null
      if (supplement) {
        const eligible = eligibleRecordsOf(binding)
        if (eligible.some((record) => riskRankOf(record.policyRisk) > riskRankOf(policyRisk))) {
          return problemOf('当前冻结政策的风险档低于已批准的指导记录：不得降风险，不能复用或补批旧指导；没有发起审批、没有记录、没有写书')
        }
        const historyIds = policyHistoryIdsOf(currentSlice)
        let baseRecord = null
        if (policyRisk === 'high') {
          const mediumBases = eligible.filter((record) => record.policyRisk === 'medium'
            && historyIds.includes(record.policyId)
            && requiredKeysOf('medium').every((key) => textOf(record.guidance[key]) !== ''))
          baseRecord = latestOf(mediumBases)
        }
        const parsed = candidateFieldsOf(request?.taskGuidance)
        if (!parsed.ok) return parsed
        const candidate = parsed.guidance
        const required = requiredKeysOf(policyRisk)
        let merged = {}
        let inheritedKeys = []
        let addedKeys = []
        let supplementOf = null
        let basePolicyId = null
        if (policyRisk === 'high' && baseRecord !== null) {
          const baseGuidance = baseRecord.guidance
          for (const key of Object.keys(candidate)) {
            if (textOf(baseGuidance[key]) !== '' && textOf(baseGuidance[key]) !== candidate[key]) {
              return problemOf(`taskGuidance.${key} 与已批准的 medium 基线不一致：medium→high 补批必须逐字沿用已批 4 项，不能覆盖已批字段；没有发起审批、没有记录、没有写书`)
            }
          }
          const missing = required.filter((key) => textOf(baseGuidance[key]) === '')
          const absent = missing.filter((key) => !Object.hasOwn(candidate, key))
          if (absent.length > 0) {
            const detail = absent.map((key) => `${key}（${TASK_GUIDANCE_LABELS[key]}）`).join('、')
            return problemOf(`taskGuidance 缺少这次升档补批需要的字段：${detail}；请补齐后再调用；没有发起审批、没有记录、没有写书`)
          }
          const added = {}
          for (const key of missing) added[key] = candidate[key]
          merged = { ...baseGuidance, ...added }
          inheritedKeys = Object.keys(baseGuidance).filter((key) => textOf(baseGuidance[key]) !== '')
          addedKeys = Object.keys(added)
          supplementOf = baseRecord.approvalId
          basePolicyId = baseRecord.policyId
        } else {
          // No usable baseline (low -> medium/high, or medium -> high without a valid baseline):
          // the candidate must carry the complete required set for the current risk.
          const missing = required.filter((key) => !Object.hasOwn(candidate, key))
          if (missing.length > 0) {
            const detail = missing.map((key) => `${key}（${TASK_GUIDANCE_LABELS[key]}）`).join('、')
            const hint = policyRisk === 'high'
              ? '没有有效且仍授权的 medium 基线时，high 补批必须提交完整 9 项'
              : `必须提交当前 ${policyRisk} 档要求的全部字段`
            return problemOf(`taskGuidance 缺少字段：${detail}；${hint}；没有发起审批、没有记录、没有写书`)
          }
          merged = { ...candidate }
          inheritedKeys = []
          addedKeys = Object.keys(candidate)
          supplementOf = null
          basePolicyId = null
        }
        guidance = merged
        supplementInfo = {
          stage: requestedStage,
          round,
          baseApprovalId: supplementOf,
          basePolicyId,
          inheritedKeys,
          addedKeys
        }
        const sameBinding = eligible.filter((record) => record.stage === requestedStage
          && (Number.isSafeInteger(record.round) ? record.round : null) === round
          && record.policyId === policyId
          && record.policyRisk === policyRisk)
        const exact = sameBinding.find((record) => JSON.stringify(record.guidance) === JSON.stringify(guidance))
        if (exact !== undefined) {
          return { ok: true, reused: true, approvalId: exact.approvalId, record: clone(exact) }
        }
        if (sameBinding.length > 0) {
          return problemOf('同一环节、轮次、政策和绑定下已经有不同的已批指导：不能覆盖或重复登记；没有发起审批、没有记录、没有写书')
        }
      } else {
        const locator = reuseLocatorOf(request, binding)
        const existing = latestOf(matchingRecordsOf(locator).filter((record) => sameStartOf(record, binding)))
        if (existing !== null && JSON.stringify(existing.guidance) === JSON.stringify(guidance)) {
          return { ok: true, reused: true, approvalId: existing.approvalId, record: clone(existing) }
        }
      }
      const question = questionOf({ ...binding, guidance, supplement: supplementInfo })
      const subject = { rootId: agentId, sessionId: agentId }
      const approvalScope = { moduleRef: moduleDirKey, planGeneration }
      const facts = {
        kind: KIND,
        moduleDir,
        moduleName: binding.moduleName,
        planGeneration,
        moduleRevision,
        sliceId,
        stage: requestedStage,
        ...(supplement ? {
          round,
          supplementOf: supplementInfo.baseApprovalId,
          basePolicyId: supplementInfo.basePolicyId,
          inheritedKeys: [...supplementInfo.inheritedKeys],
          addedKeys: [...supplementInfo.addedKeys]
        } : {}),
        policyId,
        policyRisk,
        authorizationDigest,
        scope: [...scope],
        guidance: clone(guidance),
        startOperationId: binding.startOperationId,
        executionRootId: binding.executionRootId,
        startVersion: binding.startVersion
      }
      let answer = null
      try {
        answer = await verifier.ask({
          agent, signal: request?.signal, question, kind: APPROVAL_KIND, subject,
          moduleDir, scope: approvalScope, version: moduleRevision, facts
        })
      } catch (error) {
        return problemOf(`受信宿主没有完成这次指导审批（${String(error?.message ?? error)}）：没有记录、没有写书`)
      }
      if (request?.signal?.aborted === true) {
        return problemOf('指导审批期间这次调用被中断（signal.aborted）：答复作废，没有记录、没有写书')
      }
      const verdict = consentAnswerOf(question, answer)
      if (!verdict.approved) {
        return problemOf(`没有得到本人对这份结构化指导的明确同意（${verdict.problem}）：没有记录、没有写书`)
      }
      // Re-check the module version before spending the one-time owner witness: a changed version
      // must refuse without consuming the witnessed answer or writing a record.
      const afterAnswer = await readCurrent(moduleDir, moduleRevision)
      if (!afterAnswer.ok) return problemOf(`${afterAnswer.problem}；没有记录、没有写书`)
      const changedAfterAnswer = versionProblemOf(afterAnswer.module, binding)
      if (changedAfterAnswer !== '') return problemOf(`${changedAfterAnswer}；没有记录、没有写书`)
      const startChangedAfterAnswer = startStillActiveProblemOf(binding)
      if (startChangedAfterAnswer !== '') return problemOf(`${startChangedAfterAnswer}；没有记录、没有写书`)
      let verified = null
      try {
        verified = await verifier.verify({
          kind: APPROVAL_KIND, subject, question, answer, installation, moduleDir,
          scope: approvalScope, version: moduleRevision, at: String(now())
        })
      } catch (error) {
        return problemOf(`指导审批的独立复核没有完成（${String(error?.message ?? error)}）：没有记录、没有写书`)
      }
      if (!isPlainObject(verified) || verified.ok !== true || verified.verified !== true) {
        return problemOf(`指导审批的独立复核没有通过（${textOf(verified?.reason) || '答复主体、原件或版本对不上'}）：没有记录、没有写书`)
      }
      if (textOf(verified?.subject?.rootId) !== agentId) {
        return problemOf('独立复核的答复主体不是这次执行根：没有记录、没有写书')
      }
      const after = await readCurrent(moduleDir, moduleRevision)
      if (!after.ok) return problemOf(`${after.problem}；没有记录、没有写书`)
      const changed = versionProblemOf(after.module, binding)
      if (changed !== '') return problemOf(`${changed}；没有记录、没有写书`)
      const startChanged = startStillActiveProblemOf(binding)
      if (startChanged !== '') return problemOf(`${startChanged}；没有记录、没有写书`)
      const approvalId = `TG-${randomUUID()}`
      const at = String(now())
      const record = {
        schema: SCHEMA,
        kind: KIND,
        approved: true,
        approvalId,
        installation: { ...installation },
        moduleDir,
        moduleDirKey,
        moduleName: binding.moduleName,
        planGeneration,
        moduleRevisionAtApproval: moduleRevision,
        sliceId,
        partId,
        stage: requestedStage,
        ...(supplement ? {
          round,
          supplementOf: supplementInfo.baseApprovalId,
          basePolicyId: supplementInfo.basePolicyId,
          inheritedKeys: [...supplementInfo.inheritedKeys],
          addedKeys: [...supplementInfo.addedKeys]
        } : {}),
        policyId,
        policyRisk,
        authorizationDigest,
        scope: [...scope],
        guidance: clone(guidance),
        startOperationId: binding.startOperationId,
        executionRootId: binding.executionRootId,
        startVersion: binding.startVersion,
        startTechnicalRootId: binding.startTechnicalRootId,
        questionId: textOf(question.id),
        subject: { ...subject },
        challengeId: textOf(verified?.evidence?.challengeId),
        ownerPeerId: textOf(verified?.evidence?.peerId),
        questionSha256: textOf(verified?.evidence?.questionSha256),
        answerSha256: textOf(verified?.evidence?.answerSha256),
        at
      }
      const target = join(guidanceDir, `${approvalId}.json`)
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
      try {
        mkdirSync(guidanceDir, { recursive: true })
        writeFileSync(temp, JSON.stringify(record))
        renameSync(temp, target)
      } catch (error) {
        try { unlinkSync(temp) } catch { /* the temp file may not exist */ }
        return problemOf(`本人已同意这份指导，但批准记录没有保存成功（${String(error?.message ?? error)}）：没有记录、没有写书`)
      }
      return { ok: true, reused: false, approvalId, record: clone(record) }
    } catch (error) {
      return problemOf(`指导审批没有完成（${String(error?.message ?? error)}）：没有记录、没有写书`)
    }
  }
  deliveryGuidance.approve = approve
  return { deliveryGuidance }
}
