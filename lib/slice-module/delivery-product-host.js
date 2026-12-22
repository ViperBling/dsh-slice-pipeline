/**
 * The regular product host of the slice plugin: what a normally loaded installation may really do.
 *
 * The single-root native team has one ordinary technical Lead (the live root session a person talks
 * to) and, per project plan or Slice, at most one executor Lead: a direct, continuable child subagent
 * of that same root, named by the root and confirmed by the person through the host's own question
 * entry. This module is the one place that judges those facts:
 *
 * - `requestLeadOperation` records a person's own confirmed `start-confirmation` (naming the executor
 *   Lead), `revoke`, `rollback`, `design-confirmation` or `acceptance` operation. Only a live ordinary
 *   root can ask; a subagent, grandchild or delegated caller never has a person's confirmation right.
 *   The confirmed binding is written to the trusted durable record: the `start-confirmation` hold plus
 *   a `native-executor` journal entry naming the real executor session id.
 * - `admit` answers what one tool call may do right now. A bound executor Lead is recognized only by
 *   the real `subagents.rootOf` and `subagents.listDescendants` facts (its session id must still be a
 *   direct `kind: 'child'`, `parentId === root`, `depth === 1`, `mode: 'continuable'` member of the
 *   same root, within the confirmed scope, Slice and version) and gets `nativeExecutor: true`. Any
 *   other child or grandchild is refused for advancing actions. The ordinary root keeps the legacy
 *   path; the ordinary flow needs no explicit `team-v2` and installs no old V2 writer gate.
 * - Old formal `deliveryV2` records, damaged delivery/consent markers and already-activated old grants
 *   are read-only: they are reported and preserved, never taken over, migrated or cleared. `revoke`
 *   stays available as the stop-loss way to release them.
 * - `diagnose` and `readSummary` stay pure reads: P4/mixed-workspace diagnostics, consent state,
 *   generations and held records are reported without running P4, writing or subscribing.
 * - The schedule confirmation seam still asks the person through the host's own witnessed question
 *   entry and re-checks the live root instance synchronously inside the module write.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-product-host
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import {
  LEAD_OPERATIONS, bindingProblemOf, consentAnswerOf, consentAskFailureOf, consentStateOf,
  leadOperationQuestionOf, sliceProtocolGenerationOf
} from './delivery-consent.js'
import { moduleSuspendedOf, suspensionProblemOf } from './delivery-suspension.js'
import { workspaceStaticEligibilityOf } from './delivery-workspaces.js'
import { hostSummaryFactsOf, moduleProgressSummaryOf } from './delivery-progress.js'
import { LIVE_P4_MODE, isLiveP4Port } from './live-p4.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { assessProjectOwnership } from './module-actions.js'
import { readModule } from './store.js'
import {
  NATIVE_EXECUTOR_KIND, callerRootOf, nativeBindingsOf, oldGrantsOf, resolveExecutorMember
} from './native-access.js'

/** The seams a composition may wire; every one is optional to build and required to request. */
const SEAM_SPECS = [
  {
    id: 'person-verification',
    name: 'personVerifier',
    label: '独立本人与审批原件复核（verify）',
    shape: (value) => isPlainObject(value) && typeof value.verify === 'function'
  },
  {
    id: 'persistent-record',
    name: 'holdAuthority',
    label: '受信持久记录端口（acquire / revoke / current / currentSync / append / entries）',
    shape: (value) => isPlainObject(value)
      && ['acquire', 'revoke', 'current', 'currentSync', 'append', 'entries'].every((method) => typeof value[method] === 'function')
  },
  {
    id: 'trusted-reads',
    name: 'deliveryStrongReview',
    label: '可信读件与实际档位（deliveryStrongReview）',
    shape: (value) => typeof value === 'function'
  },
  {
    id: 'trusted-originals',
    name: 'deliveryOriginalEvidence',
    label: '受信实跑原件（deliveryOriginalEvidence）',
    shape: (value) => typeof value === 'function'
  }
]

/** Every seam name a provider may carry into this host. */
const PROVIDER_SEAM_NAMES = [
  ...SEAM_SPECS.map((spec) => spec.name),
  'liveP4', 'deliveryWorkspaces', 'deliverySuspension', 'deliveryRevert', 'deliveryMeasurement',
  'deliveryGuidance', 'deliveryWriteEvidence', 'submissionIdentity'
]

/** An installation identity is an opaque token of the trusted authority, never a path or a host name. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/

/** One context's live host, so a reload on the same context keeps exactly one instance. */
const LIVE_HOSTS = new WeakMap()

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether one value is a promise-like answer; a synchronous read may never return one. */
function isThenable(value) {
  return value !== null && typeof value === 'object' && typeof value.then === 'function'
}

/**
 * Whether the caller's own request still stands.
 * @param signal - the abort signal of the tool call, when the host passes one
 * @returns true while the request may still take effect
 */
function requestAlive(signal) {
  if (signal === undefined || signal === null) return true
  try {
    return signal.aborted !== true
  } catch {
    return false
  }
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The plan generation of one module document, as the records count it. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/**
 * The plan generation one record may be judged under, or null when it cannot be read as one.
 * @param module - the module document
 * @returns the generation, or null
 */
function moduleGenerationOf(module) {
  if (!isPlainObject(module)) return null
  if (module.planGeneration === undefined || module.planGeneration === null) return 1
  return Number.isSafeInteger(module.planGeneration) && module.planGeneration >= 1 ? module.planGeneration : null
}

/** One Slice of a module document by id, or null. */
function sliceOf(module, sliceId) {
  const wanted = textOf(sliceId)
  if (wanted === '') return null
  return (Array.isArray(module?.slices) ? module.slices : [])
    .find((slice) => textOf(slice?.id) === wanted) ?? null
}

/** The comparison key of one module directory, or '' when it is not an explicit absolute directory. */
function moduleRefOf(moduleDir) {
  const text = textOf(moduleDir)
  if (text === '' || !isAbsolutePath(text)) return ''
  try {
    return pathKey(resolveAbsolute(text))
  } catch {
    return ''
  }
}

/** One project scope as the records and the ports carry it, or null. */
function scopeOf(input) {
  if (!isPlainObject(input)) return null
  const moduleRef = textOf(input.moduleRef)
  const planGeneration = Number.isSafeInteger(input.planGeneration) ? input.planGeneration : null
  if (moduleRef === '' || planGeneration === null) return null
  return { moduleRef, planGeneration }
}

/** Whether two scopes name the same module and the same plan generation. */
function sameScope(left, right) {
  const a = scopeOf(left)
  const b = scopeOf(right)
  return a !== null && b !== null && a.moduleRef === b.moduleRef && a.planGeneration === b.planGeneration
}

/** The opaque installation identity of the trusted authority, or null when it is not one. */
function installationOf(value) {
  if (!isPlainObject(value)) return null
  const installId = textOf(value.installId)
  const hostId = textOf(value.hostId)
  if (!OPAQUE_ID.test(installId) || !OPAQUE_ID.test(hostId)) return null
  return Object.freeze({ installId, hostId })
}

/** This plugin's own version, read from the package it ships in. */
function pluginVersion() {
  try {
    return textOf(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))?.version)
  } catch {
    return ''
  }
}

/** How many Slices of one module belong to which generation. */
function generationCountsOf(module) {
  const counts = { legacy: 0, convergence: 0, v2: 0, broken: 0 }
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    const generation = sliceProtocolGenerationOf(slice)
    if (generation === 'v2') counts.v2 += 1
    else if (generation === 'broken') counts.broken += 1
    else if (slice?.reviewFlow === 2) counts.convergence += 1
    else counts.legacy += 1
  }
  return counts
}

/** Statuses of a Slice that never really started; a planned or stopped-before-start Slice is not started. */
const UNSTARTED_SLICE_STATUSES = new Set(['planned', 'abandoned', 'reverted', 'finished'])

/**
 * Actions whose real effect is the whole module plan, whatever `sliceId` the request carries.
 *
 * A plain Slice id in the request must never narrow the old-delivery protection or the foreign-root
 * read-only rule for these: closing/purging snapshots, replanning, module decisions, outline approval,
 * module-level skips, workflow upgrade and scheduling all read or rewrite the module document.
 */
const MODULE_SCOPE_ACTIONS = new Set([
  'decide', 'outline-ingest', 'outline-approve', 'skip', 'unskip', 'upgrade', 'schedule', 'close', 'replan'
])

/**
 * Whether one Slice has really started: its status left the unstarted states. A start-confirmation
 * only binds an executor Lead to a Slice that is already running, never to a planned Slice.
 * @param slice - one Slice record of the module document
 * @returns true when the Slice has started
 */
function sliceStartedOf(slice) {
  if (!isPlainObject(slice)) return false
  return !UNSTARTED_SLICE_STATUSES.has(textOf(slice.status) || 'planned')
}

/**
 * The static, read-only eligibility of every workspace one module registered.
 *
 * `workspaceStaticEligibilityOf` is the single source of per-area eligibility; this wrapper adds the
 * P4 port facts the host knows and a digest of the static report. It never runs git or p4 and never
 * touches disk, so `status` cannot implicitly send a P4 command. A product install without a usable
 * live port reports `mode: 'unqualified'`; only a connected live product port reports real P4 enabled.
 * @param module - module document
 * @param options - `{ p4Trusted, p4Command, p4Port, p4RealRequested, p4Product, p4ProductInstall, p4Mode, nativeP4 }`
 * @returns `{ workspaces, summary }`
 */
function workspaceReportOf(module, {
  p4Trusted = false, p4Command = false, p4Port = 'missing', p4RealRequested = false,
  p4Product = false, p4ProductInstall = false, p4Mode = '', nativeP4 = false
} = {}) {
  let info = null
  try {
    info = workspaceStaticEligibilityOf(module, { p4Trusted, p4Command, nativeP4 })
  } catch (error) {
    const problem = `静态逐区资格读不出来（${String(error?.message ?? error)}）`
    return {
      workspaces: [],
      summary: { kind: 'none', hasP4: false, mixed: false, multi: false, ok: false, digest: '', gaps: [problem] }
    }
  }
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  const workspaces = (Array.isArray(info?.areas) ? info.areas : []).map((area) => {
    const out = {
      name: textOf(area.name),
      vcs: textOf(area.vcs),
      root: textOf(area.root),
      mixed: area.mixed === true,
      eligible: area.eligible === true,
      state: textOf(area.state) || (area.eligible === true ? 'static-eligible' : 'unqualified'),
      gaps: Array.isArray(area.gaps) ? [...area.gaps] : [],
      checks: Array.isArray(area.checks) ? area.checks.map((check) => ({ ...check })) : [],
      slices: Array.isArray(area.slices) ? area.slices.map((item) => ({ ...item })) : [],
      sliceIds: Array.isArray(area.sliceIds) ? [...area.sliceIds] : []
    }
    if (out.vcs === 'p4') {
      const registration = isPlainObject(cls[out.name]) ? cls[out.name] : null
      const candidate = registration?.preRegistered?.number ?? registration?.number
      if (p4RealRequested) {
        const reason = '受信端口声明 realP4Enabled=true：真实 P4 仍禁止，本入口只接受隔离模拟'
        if (!out.gaps.includes(reason)) out.gaps.push(reason)
      }
      out.p4 = {
        port: p4Port,
        eligible: out.eligible,
        preRegisteredCl: Number.isInteger(candidate) ? candidate : null,
        checks: out.checks.map((check) => ({ ...check })),
        realP4Enabled: p4Product === true,
        ...(p4ProductInstall === true
          ? { mode: textOf(p4Mode) || (p4Product === true ? LIVE_P4_MODE : 'unqualified') }
          : {})
      }
    }
    return out
  })
  const gaps = [...(Array.isArray(info?.problems) ? info.problems : [])]
  if (p4RealRequested) {
    const reason = '受信端口声明 realP4Enabled=true：真实 P4 仍禁止，本入口只接受隔离模拟'
    if (!gaps.includes(reason)) gaps.unshift(reason)
  }
  const summary = {
    kind: textOf(info?.kind) || 'none',
    hasP4: info?.hasP4 === true,
    mixed: info?.mixed === true,
    multi: info?.multi === true,
    ok: info?.ok === true,
    digest: '',
    gaps
  }
  try {
    summary.digest = createHash('sha256').update(JSON.stringify({
      kind: summary.kind,
      hasP4: summary.hasP4,
      mixed: summary.mixed,
      ok: summary.ok,
      areas: workspaces.map((area) => ({
        name: area.name,
        vcs: area.vcs,
        root: area.root,
        state: area.state,
        eligible: area.eligible,
        checks: area.checks.map((check) => [textOf(check.id), check.ok === true]),
        gaps: area.gaps
      })),
      gaps
    })).digest('hex')
  } catch {
    summary.digest = ''
  }
  return { workspaces, summary }
}

/** An error a caller of a host seam can map to its own refusal sentence. */
function seamError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Normalize what a composition hands to the product host.
 *
 * This reads nothing from the host and proves nothing: it only keeps the seams and the installation
 * identity the trusted authority minted, so the product host can tell a seam that is wired from one
 * that is absent.
 * @param options - `{ installation, personVerifier, holdAuthority, deliveryStrongReview,
 *   deliveryOriginalEvidence, liveP4, deliveryWorkspaces, deliverySuspension, deliveryRevert,
 *   deliveryMeasurement, deliveryGuidance, deliveryWriteEvidence, submissionIdentity, now, logger }`
 * @returns the frozen provider the product host consumes
 */
export function createDeliveryHostProvider(options = {}) {
  const seams = {}
  for (const name of PROVIDER_SEAM_NAMES) {
    const value = options?.[name]
    if (value === undefined || value === null) continue
    // The live P4 port keeps a replaceable slot: changing the user's dedicated P4 client preference
    // swaps only that port. Every other seam stays frozen.
    const descriptor = { value, source: textOf(value?.source) }
    seams[name] = name === 'liveP4' ? descriptor : Object.freeze(descriptor)
  }
  return Object.freeze({
    installation: installationOf(options?.installation),
    version: pluginVersion(),
    seams: Object.freeze(seams),
    now: typeof options?.now === 'function' ? options.now : null,
    logger: isPlainObject(options?.logger) ? options.logger : null
  })
}

/**
 * Build the product host of one installation.
 * @param ctx - Cordis context; its services are read for the facts
 * @param options - `{ provider }` from `createDeliveryHostProvider`; `inherit` is accepted for
 *   compatibility (a replacement always releases the previous host on the same context first)
 * @returns `{ diagnose, requestLeadOperation, requestRollbackAuthorization, admit, readSummary,
 *   installation, toolOptions, dispose }`
 */
export function createDeliveryProductHost(ctx, { provider = null, inherit = true, now = null } = {}) {
  const seams = isPlainObject(provider?.seams) ? provider.seams : {}
  const installation = isPlainObject(provider?.installation) ? provider.installation : null
  const version = textOf(provider?.version) === '' ? pluginVersion() : textOf(provider.version)
  const clock = typeof provider?.now === 'function'
    ? provider.now
    : (typeof now === 'function' ? now : () => new Date().toISOString())
  const ctxObject = ctx !== null && typeof ctx === 'object'
  // A host being replaced on this context releases its listeners and local marks first, so nothing it
  // held keeps working under the new one. The new host has no in-memory grants to hand over.
  if (ctxObject) {
    const stale = LIVE_HOSTS.get(ctx)
    if (stale !== undefined) {
      LIVE_HOSTS.delete(ctx)
      try {
        stale.dispose?.()
      } catch {
        /* a host that cannot release must not keep the replacement from being built */
      }
    }
  }
  const facts = { verifiedAsk: null, resolvedSubject: null }
  // One admitted schedule confirmation's module context, keyed by the host call id.
  const scheduleConfirmations = new Map()
  // The caller context of each answered schedule confirmation, keyed by module reference.
  const scheduleAskContexts = new Map()
  // Scopes this process stopped authorizing after a person asked to take the grants back.
  const deniedScopes = new Set()
  // Why the last synchronous read of the durable record could not be judged; it only ever denies.
  let syncReadProblem = ''
  let disposed = false

  /** One host service, or undefined when this installation has none. */
  function serviceOf(name) {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  /** Whether one service really offers one method. */
  function offers(service, method) {
    return isPlainObject(service) && typeof service[method] === 'function'
  }

  /** One call into the trusted persistent record port; a port that cannot answer is a refusal. */
  async function portCall(name, factsIn) {
    const port = seams.holdAuthority?.value
    if (!offers(port, name)) {
      return { ok: false, problem: `没有接入受信持久记录端口的 ${name}；本进程内存不作为权威` }
    }
    try {
      const answer = await port[name]({ installation, ...factsIn })
      return isPlainObject(answer) ? answer : { ok: false, problem: `持久记录端口的 ${name} 没有返回结果` }
    } catch (error) {
      return { ok: false, problem: `持久记录端口的 ${name} 调用失败（${String(error?.message ?? error)}）` }
    }
  }

  /** The synchronous read of the persistent record, or null when this port cannot answer in time. */
  function portCallSync(name, factsIn) {
    const port = seams.holdAuthority?.value
    if (!offers(port, name)) {
      syncReadProblem = `没有接入受信持久记录端口的 ${name}：同步末核无法判定`
      return null
    }
    try {
      const answer = port[name]({ installation, ...factsIn })
      if (isThenable(answer)) {
        syncReadProblem = `持久记录端口的 ${name} 返回的是异步结果：同步末核无法判定`
        return null
      }
      if (!isPlainObject(answer)) {
        syncReadProblem = `持久记录端口的 ${name} 没有返回结构化结果：同步末核无法判定`
        return null
      }
      syncReadProblem = answer.ok === true ? '' : (textOf(answer.problem) || `持久记录端口的 ${name} 没有确认这次读取`)
      return answer
    } catch (error) {
      syncReadProblem = `持久记录端口的 ${name} 调用失败（${String(error?.message ?? error)}）`
      return null
    }
  }

  /** The held operations of one scope, read from the durable record right now. */
  function recordsOf(answer, scope) {
    const list = Array.isArray(answer?.held) ? answer.held : []
    return list.filter((item) => isPlainObject(item) && scopeOf(item.scope) !== null && sameScope(item.scope, scope))
  }

  /** What the durable record says about one scope; unknown is never absence. */
  async function holdState(scope) {
    const answer = await portCall('current', { scope })
    if (answer.ok !== true) {
      return { known: false, records: [], problem: textOf(answer.problem) || '持久记录端口没有回答这个范围的现状' }
    }
    if (!Array.isArray(answer.held)) {
      return { known: false, records: [], problem: '持久记录端口没有给出可核对的持有列表（held）' }
    }
    return { known: true, records: recordsOf(answer, scope), problem: '' }
  }

  /** The same read for the synchronous judgement inside a module write, or null. */
  function holdStateSync(scope) {
    const answer = portCallSync('currentSync', { scope })
    if (answer === null || answer.ok !== true || !Array.isArray(answer.held)) return null
    return { known: true, records: recordsOf(answer, scope) }
  }

  /**
   * The durable holds, journal entries and native bindings of one scope.
   * @param scope - `{ moduleRef, planGeneration }`
   * @returns `{ known, problem, holds, entries, bindings, oldGrants }`
   */
  async function scopeRecordOf(scope) {
    const held = await holdState(scope)
    if (!held.known) {
      return {
        known: false, problem: held.problem, holds: [], entries: [], bindings: [],
        oldGrants: { holds: [], kinds: [], orphans: [] }
      }
    }
    const journal = await portCall('entries', { scope })
    if (journal.ok !== true || !Array.isArray(journal.entries)) {
      return {
        known: false, problem: textOf(journal.problem) || '持久记录端口没有返回条目列表',
        holds: held.records, entries: [], bindings: [], oldGrants: { holds: [], kinds: [], orphans: [] }
      }
    }
    return {
      known: true,
      problem: '',
      holds: held.records,
      entries: journal.entries,
      bindings: nativeBindingsOf({ holds: held.records, entries: journal.entries }),
      oldGrants: oldGrantsOf({ holds: held.records, entries: journal.entries })
    }
  }

  /**
   * The old delivery state of one module/Slice as far as it can be read without touching anything.
   * @returns `{ old, reasons, notice, counts, consent, oldGrants }`
   */
  function oldDeliveryStateOf({ module, slice = null, sliceId = '', holds = [], entries = [] } = {}) {
    const counts = generationCountsOf(module)
    const consent = consentStateOf(module)
    const grants = oldGrantsOf({ holds, entries })
    const sliceGen = slice === null ? 'none' : sliceProtocolGenerationOf(slice)
    const moduleWide = textOf(sliceId) === ''
    const reasons = []
    if (sliceGen === 'v2' || (moduleWide && counts.v2 > 0)) reasons.push('旧正式 deliveryV2 记录')
    if (sliceGen === 'broken' || counts.broken > 0) reasons.push('损坏的交付标记')
    if (consent.state === 'enabled') reasons.push('已激活的旧项目试用授权')
    if (consent.state === 'broken') reasons.push('损坏的项目试用授权记录')
    if (grants.holds.length > 0) reasons.push('已激活的旧双根/开工授予')
    const unique = [...new Set(reasons)]
    return {
      old: unique.length > 0,
      reasons: unique,
      notice: unique.length > 0
        ? `这个模块带有${unique.join('、')}：旧记录只读保留，不接管，不自动迁移或清除`
        : '',
      counts,
      consent,
      oldGrants: grants
    }
  }

  /**
   * What this installation can prove right now, one item per capability.
   * @param scope - optional scope for the synchronous durable read probe
   * @returns the capability items
   */
  function probe(scope = null) {
    const items = []
    const push = (id, state, source, itemFacts = {}, gaps = []) => {
      items.push({ id, required: true, state, source, facts: itemFacts, gaps })
    }
    const userQuestions = serviceOf('userQuestions')
    const agents = serviceOf('agents')
    const subagents = serviceOf('subagents')
    const query = serviceOf('sessionQuery')

    {
      const gaps = []
      if (!offers(userQuestions, 'ask')) gaps.push('宿主没有 userQuestions.ask（问答入口）')
      if (!offers(agents, 'get')) gaps.push('宿主没有 agents.get（活会话登记）')
      if (!offers(subagents, 'rootOf')) gaps.push('宿主没有 subagents.rootOf（会话归属）')
      if (!offers(query, 'readSession')) gaps.push('宿主没有 sessionQuery.readSession（答复会话的记录）')
      const itemFacts = {}
      if (facts.verifiedAsk !== null) {
        itemFacts.verifiedAt = facts.verifiedAsk.at
        itemFacts.subject = facts.verifiedAsk.rootId
      }
      push(
        'human-approval',
        gaps.length > 0 ? 'missing' : (facts.verifiedAsk === null ? 'signature-only' : 'proven'),
        'host',
        itemFacts,
        gaps
      )
    }

    {
      const gaps = []
      for (const [label, ok] of [
        ['agents.get', offers(agents, 'get')],
        ['subagents.rootOf', offers(subagents, 'rootOf')],
        ['subagents.listDescendants', offers(subagents, 'listDescendants')],
        ['sessionQuery.readSession', offers(query, 'readSession')]
      ]) {
        if (!ok) gaps.push(`宿主没有 ${label}`)
      }
      push(
        'session-identity',
        gaps.length > 0 ? 'missing' : (facts.resolvedSubject === null ? 'signature-only' : 'proven'),
        'host',
        facts.resolvedSubject === null ? {} : { subject: facts.resolvedSubject },
        gaps
      )
    }

    {
      const gaps = []
      if (installation === null) gaps.push('组合没有给出受信权威自己的安装身份（installId / hostId）')
      push(
        'installation-identity',
        installation === null ? 'missing' : 'proven',
        'authority',
        installation === null ? {} : { installId: installation.installId, hostId: installation.hostId },
        gaps
      )
    }

    for (const spec of SEAM_SPECS) {
      const seam = seams[spec.name]
      const gaps = []
      let state = 'missing'
      if (seam === undefined) {
        gaps.push(`组合没有接入${spec.label}`)
      } else if (seam.source !== '' && seam.source !== 'host') {
        state = 'experimental'
        gaps.push(`${spec.label}自报来源是「${seam.source}」：试验来源单列，不投影为真实可用`)
      } else if (!spec.shape(seam.value)) {
        state = 'signature-only'
        gaps.push(`${spec.label}的形状不完整`)
      } else {
        state = 'connected'
      }
      push(spec.id, state, 'composition', {}, gaps)
    }

    {
      const seam = seams.holdAuthority
      const gaps = []
      let state = 'missing'
      if (seam === undefined) {
        gaps.push('组合没有接入受信持久记录端口（holdAuthority）：开工确认与撤权无法落账')
      } else if (seam.source !== '' && seam.source !== 'host') {
        state = 'experimental'
        gaps.push(`受信持久记录端口自报来源是「${seam.source}」：试验来源单列，不投影为真实可用`)
      } else if (!offers(seam.value, 'currentSync')) {
        gaps.push('受信持久记录端口没有同步读取（holdAuthority.currentSync）：回退授权无法同步末核')
      } else {
        const port = seam.value
        try {
          const answer = port.currentSync({ installation, ...(scope === null ? {} : { scope }) })
          if (isThenable(answer)) gaps.push('受信持久记录端口的 holdAuthority.currentSync 返回的是异步结果')
          else if (!isPlainObject(answer)) gaps.push('受信持久记录端口的 holdAuthority.currentSync 没有返回结构化结果')
          else if (scope !== null && (answer.ok !== true || !Array.isArray(answer.held))) {
            gaps.push(`受信持久记录端口的 holdAuthority.currentSync 没有确认这个范围的读取（${textOf(answer.problem) || '状态未知'}）`)
          } else state = 'connected'
        } catch (error) {
          gaps.push(`受信持久记录端口的 holdAuthority.currentSync 调用失败（${String(error?.message ?? error)}）`)
        }
      }
      push('sync-permission-read', state, 'composition', {}, gaps)
    }

    {
      const seam = seams.submissionIdentity
      const gaps = []
      const methodPresent = seam !== undefined && typeof seam.value === 'function'
      const sourceTrusted = seam !== undefined && (seam.source === '' || seam.source === 'host')
      let state = 'missing'
      if (seam === undefined) {
        gaps.push('组合没有接入受信交件身份（submissionIdentity）：正式受控审查没有经核实的提交身份')
      } else if (!sourceTrusted) {
        state = 'experimental'
        gaps.push(`受信交件身份自报来源是「${seam.source}」：试验来源单列，不投影为真实可用`)
      } else if (!methodPresent) {
        gaps.push('受信交件身份（submissionIdentity）的形状不完整：不是可调用的方法')
      } else {
        state = 'connected'
      }
      items.push({
        id: 'submission-identity',
        required: true,
        state,
        source: 'composition',
        facts: { methodPresent, sourceTrusted, currentSubmissionFact: 'unknown' },
        gaps
      })
    }

    {
      const info = p4PortInfoOf()
      const productInstall = seams.liveP4 !== undefined
      const productOn = info.product === true
      let state = 'missing'
      if (info.seam !== undefined && !info.trustedSource) state = 'experimental'
      else if (info.connected) state = 'connected'
      else if (info.seam !== undefined && info.trustedSource) state = 'signature-only'
      items.push({
        id: 'p4-strict',
        required: false,
        state,
        source: 'composition',
        facts: {
          isolatedExercise: productOn ? false : info.connected,
          realP4Enabled: productOn,
          realP4Allowed: productOn,
          mode: p4ModeOf(productOn, productInstall)
        },
        gaps: [...info.reasons]
      })
    }

    const optionalOf = (id, name, label, missingText, shape = (value) => typeof value === 'function') => {
      const seam = seams[name]
      const trustedSource = seam !== undefined && (seam.source === '' || seam.source === 'host')
      const shapeOk = trustedSource && shape(seam.value)
      const gaps = []
      if (seam === undefined) gaps.push(`组合没有接入${label}：${missingText}`)
      else if (trustedSource && !shapeOk) gaps.push(`${label}的形状不完整：${missingText}`)
      else if (seam !== undefined && !trustedSource) {
        gaps.push(`${label}自报来源是「${seam.source}」：试验来源单列，不能当作真实可用`)
      }
      items.push({
        id,
        required: false,
        state: seam === undefined
          ? 'missing'
          : (seam.source !== '' && seam.source !== 'host'
            ? 'experimental'
            : (shapeOk ? 'connected' : 'signature-only')),
        source: 'composition',
        facts: {},
        gaps
      })
    }
    optionalOf('writer-evidence', 'deliveryWriteEvidence', '受信写区观察（deliveryWriteEvidence）',
      '同模块的第二个写者与停写核对会按缺证拒绝')
    optionalOf('delivery-suspension', 'deliverySuspension', '受信挂起恢复端口（deliverySuspension）',
      '挂起与恢复会按缺证拒绝：没有受信宿主证明停止写入、让位和现场复核，默认封闭',
      (value) => isPlainObject(value)
        && ['approve', 'seal', 'quiesce', 'proveInterruptArea', 'verifyResume', 'finalCheck', 'release']
          .every((method) => typeof value[method] === 'function'))
    optionalOf('workspace-areas', 'deliveryWorkspaces', '受信逐区资格核验（deliveryWorkspaces）',
      'P4 与混合工作区不会开放：缺受信逐区核验，含 P4 的模块按未资格拒绝、不按纯 Git 放行',
      (value) => isPlainObject(value))
    optionalOf('measurement', 'deliveryMeasurement', '受信测量登记（deliveryMeasurement）',
      '受控检查不登记测量样本；缺失不影响旧流程，也不拿模拟数据补成生产样本',
      (value) => typeof value === 'function')
    optionalOf('strict-revert', 'deliveryRevert', '受信逐件回退复核（deliveryRevert）',
      '严格逐件回退按缺证拒绝：仅隔离显式受信入口可用，普通 revert 不替代失败项',
      (value) => isPlainObject(value) && typeof value.authorizeItem === 'function')
    optionalOf('guidance', 'deliveryGuidance', '受信最低指导（deliveryGuidance）',
      '默认风险的结构化指导只能来自受信组合；缺它或来源不可信时按原风险拒绝，不自动补模板',
      (value) => typeof value === 'function')
    return items
  }

  /** Which required capabilities block a request. */
  function summary(items) {
    const required = items.filter((item) => item.required)
    const missing = required
      .filter((item) => item.state === 'missing' || item.state === 'experimental')
      .map((item) => item.id)
    const unproven = required.filter((item) => item.state === 'signature-only').map((item) => item.id)
    return {
      missing,
      unproven,
      canRequestAuthorization: missing.length === 0,
      complete: missing.length === 0 && unproven.length === 0
    }
  }

  /**
   * What the explicit isolated trusted entry wired for strict P4, or why it did not.
   * @returns the facts of the port, with `connected` only when every strict precondition is carried
   */
  function p4PortInfoOf() {
    const liveSeam = seams.liveP4
    const liveValue = isPlainObject(liveSeam?.value) ? liveSeam.value : null
    const liveTrusted = liveSeam !== undefined && (liveSeam.source === '' || liveSeam.source === 'host')
    const liveProduct = liveTrusted && liveValue !== null
      && isLiveP4Port(liveValue) === true
      && liveValue.connected === true
      && liveValue.mode === LIVE_P4_MODE
      && liveValue.realP4Enabled !== true
      && isPlainObject(liveValue.p4) && typeof liveValue.p4.bin === 'string'
      && isAbsolutePath(liveValue.p4.bin)
      && isPlainObject(liveValue.p4Trusted)
    if (liveProduct) {
      return {
        seam: liveSeam, value: liveValue, p4: liveValue.p4, p4Trusted: liveValue.p4Trusted,
        trustedSource: true, realAsked: false, connected: true, product: true,
        productInstall: true, pendingChanges: null, reasons: []
      }
    }
    const seam = seams.deliveryWorkspaces
    const value = isPlainObject(seam?.value) ? seam.value : null
    const trustedSource = seam !== undefined && (seam.source === '' || seam.source === 'host')
    const p4Trusted = isPlainObject(value?.p4Trusted) ? value.p4Trusted : null
    const p4 = isPlainObject(value?.p4) ? value.p4 : null
    const realAsked = value?.realP4Enabled === true
      || p4Trusted?.realP4Enabled === true
      || p4?.realP4Enabled === true
    const reasons = []
    if (seam === undefined && liveSeam === undefined) {
      reasons.push('组合没有接入受信逐区核验或严格 P4 端口（deliveryWorkspaces / p4Trusted）')
    } else if (seam !== undefined && !trustedSource) {
      reasons.push(`逐区核验端口自报来源是「${seam.source}」：试验来源单列，不能作为真实可用`)
    }
    if (realAsked) {
      reasons.push('受信端口声明 realP4Enabled=true：真实 P4 仍禁止，本入口只接受隔离模拟（realP4Enabled 必须缺省或 false）')
    }
    if (liveSeam !== undefined && !liveProduct) {
      const liveProblems = Array.isArray(liveValue?.problems) ? liveValue.problems.map((item) => String(item)) : []
      if (liveProblems.length > 0) reasons.push(...liveProblems)
      else reasons.push('liveP4 端口没有通过品牌/模式校验：不能作为真实 P4 能力使用')
    }
    if (seam !== undefined && trustedSource && !realAsked) {
      if (p4Trusted === null) {
        reasons.push('deliveryWorkspaces 没有给出 p4Trusted（受信 P4 身份与归属解析）')
      } else {
        for (const method of ['identity', 'openedOwners', 'emptyOpened']) {
          if (typeof p4Trusted[method] !== 'function') {
            reasons.push(`p4Trusted.${method} 不是可调用的方法：严格 P4 解析能力不完整`)
          }
        }
      }
      if (p4 === null || typeof p4.bin !== 'string' || !isAbsolutePath(p4.bin)) {
        reasons.push('没有给出受信注入的绝对 P4 客户端（deliveryWorkspaces.p4.bin 必须是绝对路径）：严格读取不回退 PATH')
      }
    }
    const connected = seam !== undefined && trustedSource && !realAsked && reasons.length === 0
    return {
      seam, value, p4, p4Trusted, trustedSource, realAsked, connected, reasons,
      product: false, productInstall: liveSeam !== undefined, pendingChanges: null
    }
  }

  /**
   * The single executable P4 context of this host.
   * @returns the raw info plus the executable context (all executable fields null unless connected)
   */
  function p4ExecutionContextOf() {
    const info = p4PortInfoOf()
    const connected = info.connected === true
    const productInstall = seams.liveP4 !== undefined
    if (info.product === true) {
      return {
        info,
        connected: true,
        product: true,
        productInstall: true,
        p4: info.p4,
        p4Trusted: info.p4Trusted,
        pendingChanges: null,
        deliveryWorkspaces: null
      }
    }
    return {
      info,
      connected,
      product: false,
      productInstall,
      p4: connected ? info.p4 : null,
      p4Trusted: connected ? info.p4Trusted : null,
      pendingChanges: connected && isPlainObject(info.value?.pendingChanges) ? info.value.pendingChanges : null,
      deliveryWorkspaces: connected ? info.value : null
    }
  }

  /**
   * The P4 mode label of this installation.
   * @param productOn - whether the connected live product P4 port is active
   * @param productInstall - whether the ordinary live product install wired the liveP4 seam
   * @returns the mode label
   */
  function p4ModeOf(productOn, productInstall) {
    if (productOn === true) return LIVE_P4_MODE
    return productInstall === true ? 'unqualified' : 'isolated-simulation'
  }

  /** The comparison key of one scope, or an empty string when it is not a scope. */
  function scopeKeyOf(scope) {
    const wanted = scopeOf(scope)
    return wanted === null ? '' : `${wanted.moduleRef}#${wanted.planGeneration}`
  }

  /** Whether a person took this scope's grants back in this process. */
  function isDenied(scope) {
    const key = scopeKeyOf(scope)
    return key !== '' && deniedScopes.has(key)
  }

  /**
   * The real root session behind one claimed caller, judged only by the host's own services.
   *
   * Only a live ordinary root may ask a person for a host operation; a subagent, grandchild or
   * delegated session never has a person's confirmation right.
   * @param agent - the claimed live agent object
   * @returns `{ ok: true, agent, rootId, sessionId, origin }` or `{ ok: false, problem }`
   */
  async function resolveSubject(agent) {
    const claimed = isPlainObject(agent) ? agent : null
    const id = textOf(claimed?.id)
    if (id === '') return { ok: false, problem: '拿不到调用者会话身份，宿主没法核实这次人工操作' }
    const agents = serviceOf('agents')
    if (!offers(agents, 'get')) return { ok: false, problem: '宿主没有活会话登记（agents.get），不能核实调用者' }
    let live = null
    try {
      live = agents.get(id)
    } catch {
      live = null
    }
    if (!isPlainObject(live) || live !== claimed) {
      return { ok: false, problem: '调用者不是宿主登记的那个活会话实例（冒名，或会话已经不在），不能替本人发起' }
    }
    const subagents = serviceOf('subagents')
    if (!offers(subagents, 'rootOf')) return { ok: false, problem: '宿主没有会话归属服务（subagents.rootOf）' }
    let root = null
    try {
      root = await subagents.rootOf(live)
    } catch {
      return { ok: false, problem: '宿主没能回答这次调用属于哪个根会话' }
    }
    const rootId = textOf(root?.id) || textOf(root?.session?.id)
    if (rootId === '' || rootId !== id) {
      return { ok: false, problem: '这次调用不是根会话发起的：子智能体或委派调用不能替根会话发起人工操作，子智能体没有本人确认权' }
    }
    const query = serviceOf('sessionQuery')
    if (!offers(query, 'readSession')) {
      return { ok: false, problem: '宿主没有 sessionQuery.readSession，不能确认答复会话是普通会话' }
    }
    let origin = ''
    try {
      const snapshot = await query.readSession(id)
      origin = textOf(snapshot?.session?.origin) || textOf(snapshot?.session?.header?.origin)
    } catch {
      return { ok: false, problem: '读不到这个会话的记录，不能确认它是普通会话' }
    }
    if (origin === 'subagent') return { ok: false, problem: '这个会话是子智能体会话，不能替本人发起人工操作' }
    return { ok: true, agent: live, rootId, sessionId: id, origin }
  }

  /**
   * Ask the host's own question entry, read the answer strictly, and let the independent trusted
   * party re-check the person, the original, its scope, its version and its freshness.
   */
  async function askHuman({
    subject, signal, question, kind, scope = null, version = null, moduleDir = '', facts: askFacts = null
  }) {
    const userQuestions = serviceOf('userQuestions')
    const verifier = seams.personVerifier?.value
    if (!offers(verifier, 'verify')) {
      return {
        ok: false,
        code: 'NO_VERIFIER',
        problem: '没有独立复核本人、审批原件、范围、版本与即时性的可信提供方；普通问答和根登记不构成授权'
      }
    }
    const witnessedAsk = offers(verifier, 'ask')
    if (!witnessedAsk && !offers(userQuestions, 'ask')) {
      return {
        ok: false,
        code: 'NO_ENTRY',
        problem: '宿主没有问答入口（userQuestions.ask）；approval.request 的 allowed-once 没有答复主体，不能单独授权'
      }
    }
    if (signal?.aborted === true) return { ok: false, code: 'ASK_ABORTED', problem: '这次调用在发起人工确认前已经中断' }
    let answer = null
    try {
      answer = witnessedAsk
        ? await verifier.ask({
          agent: subject.agent,
          signal,
          question,
          kind,
          subject: { rootId: subject.rootId, sessionId: subject.sessionId },
          moduleDir: textOf(moduleDir) || textOf(askFacts?.moduleDir),
          scope,
          version,
          facts: askFacts
        })
        : await userQuestions.ask({ agent: subject.agent, signal, questions: [question] })
    } catch (error) {
      return { ok: false, code: textOf(error?.code) || 'ASK_FAILED', problem: consentAskFailureOf(error) }
    }
    if (signal?.aborted === true) {
      return { ok: false, code: 'ASK_ABORTED', problem: '人工确认过程中这次调用被中断；答复作废' }
    }
    const verdict = consentAnswerOf(question, answer)
    if (!verdict.approved) return { ok: false, code: 'NOT_APPROVED', problem: verdict.problem }
    let verified = null
    try {
      verified = await verifier.verify({
        kind,
        subject: { rootId: subject.rootId, sessionId: subject.sessionId },
        question,
        answer,
        installation,
        moduleDir: textOf(moduleDir) || textOf(askFacts?.moduleDir),
        scope,
        version,
        at: clock(),
        signal,
        ...(askFacts === null || askFacts === undefined ? {} : { facts: askFacts })
      })
    } catch (error) {
      return { ok: false, code: 'VERIFY_FAILED', problem: `独立复核没有完成（${String(error?.message ?? error)}）；不写任何授予` }
    }
    if (!requestAlive(signal)) {
      return { ok: false, code: 'ASK_ABORTED', problem: '独立复核返回前这次调用已经被中断；答复作废，不写任何授予' }
    }
    if (!isPlainObject(verified) || verified.ok !== true || verified.verified !== true) {
      return { ok: false, code: 'NOT_VERIFIED', problem: `独立复核没有通过（${textOf(verified?.reason) || '答复主体、原件或范围对不上'}）；不写任何授予` }
    }
    if (textOf(verified.subject?.rootId) !== subject.rootId) {
      return { ok: false, code: 'NOT_VERIFIED', problem: '独立复核认定的答复主体不是这次会话；不写任何授予' }
    }
    if (scope !== null && verified.scope !== undefined && !sameScope(verified.scope, scope)) {
      return { ok: false, code: 'NOT_VERIFIED', problem: '独立复核认定的范围和这次操作不一样；不写任何授予' }
    }
    if (version !== null && verified.version !== undefined && verified.version !== version) {
      return { ok: false, code: 'NOT_VERIFIED', problem: '独立复核认定的版本和这次操作不一样；不写任何授予' }
    }
    return { ok: true, answer, verified }
  }

  /** One association fact of one scope, written only through the trusted persistent record. */
  async function journalAppend(scope, entry) {
    const answer = await portCall('append', { scope, entry: { ...entry, scope } })
    return answer.ok === true
  }

  /**
   * Re-check one enabled old project-trial consent against the trusted record port, when that port
   * offers the independent consent verification. Read-only; used by diagnostics only.
   * @param consent - the parsed consent state of the module
   * @param moduleDir - absolute module directory
   * @param module - current module document
   * @param callerRootId - the live root asking, when the check is for one caller; null for diagnosis
   * @returns `{ required, ok, problem }`
   */
  function verifyConsentOf(consent, moduleDir, module, callerRootId = null) {
    const port = seams.holdAuthority?.value
    if (!isPlainObject(consent) || consent.state !== 'enabled') return { required: false, ok: true, problem: '' }
    if (!isPlainObject(port) || typeof port.verifyConsent !== 'function') {
      return { required: false, ok: true, problem: '' }
    }
    try {
      const facts = {
        installation,
        moduleDir,
        module,
        record: isPlainObject(consent.record) ? consent.record : null,
        ...(callerRootId === null || textOf(callerRootId) === '' ? {} : { callerRootId: textOf(callerRootId) })
      }
      const answer = port.verifyConsent(facts)
      if (isThenable(answer)) {
        return { required: true, ok: false, problem: '项目试用授权复核返回了异步结果：不能当作已核实' }
      }
      if (!isPlainObject(answer) || answer.ok !== true) {
        return { required: true, ok: false, problem: textOf(answer?.problem) || '项目试用授权记录没有通过独立复核' }
      }
      return { required: true, ok: true, problem: '' }
    } catch (error) {
      return { required: true, ok: false, problem: `项目试用授权复核失败（${String(error?.message ?? error)}）` }
    }
  }

  /**
   * The project binding stored on an earlier hold of the same module and plan generation, or null.
   * Used as the stop-loss fallback when the live ownership probe cannot run.
   */
  async function storedBindingOf(scope, module, moduleDir) {
    const held = await holdState(scope)
    if (!held.known) return null
    const dir = resolveAbsolute(moduleDir)
    for (let index = held.records.length - 1; index >= 0; index -= 1) {
      const project = held.records[index]?.project
      if (!isPlainObject(project)) continue
      const recordedDir = textOf(project.moduleDir)
      if (recordedDir === '') continue
      let sameDir = false
      try {
        sameDir = pathKey(resolveAbsolute(recordedDir)) === pathKey(dir)
      } catch {
        sameDir = false
      }
      if (!sameDir) continue
      const recordedName = textOf(project.moduleName)
      const currentName = textOf(module.module)
      if (recordedName !== '' && currentName !== '' && recordedName !== currentName) continue
      const recordedGeneration = Number.isSafeInteger(project.planGeneration)
        ? project.planGeneration
        : (Number.isSafeInteger(held.records[index]?.scope?.planGeneration) ? held.records[index].scope.planGeneration : null)
      if (recordedGeneration !== scope.planGeneration) continue
      return {
        moduleName: recordedName || currentName,
        moduleDir: recordedDir,
        planGeneration: recordedGeneration,
        workspace: isPlainObject(project.workspace)
          ? { ...project.workspace }
          : { name: '', vcs: '', hostRoot: '' },
        roots: Array.isArray(project.roots) ? project.roots.map((root) => ({ ...root })) : []
      }
    }
    return null
  }

  /**
   * The project binding of one human operation: a fresh ownership probe, or for stop-loss kinds the
   * binding the already held grant stored when the live probe cannot run.
   * @returns `{ ok, binding?, stored?, problem? }`
   */
  async function operationBindingOf({ module, moduleDir, scope, stopLoss, kind = '' }) {
    if (stopLoss === true && kind === 'revoke') {
      const stored = await storedBindingOf(scope, module, moduleDir)
      if (stored !== null) return { ok: true, binding: stored, stored: true }
    }
    const p4Exec = p4ExecutionContextOf()
    // Only the ordinary live product installation is the single-root native flow: its P4 ownership is
    // proved by the ordinary read-only P4 CLI. Every non-product host keeps HEAD's strict entry with an
    // empty context, so an isolated composition can never reach a P4 command or a person's question here.
    const nativeP4 = p4Exec.productInstall === true
    const fresh = await assessProjectOwnership({
      module, moduleDir, context: {}, ...(nativeP4 ? { nativeP4: true } : {})
    })
    if (fresh.ok) return { ok: true, binding: fresh.binding }
    if (stopLoss) {
      const stored = await storedBindingOf(scope, module, moduleDir)
      if (stored !== null) return { ok: true, binding: stored, stored: true }
    }
    return { ok: false, problem: fresh.problem }
  }

  /**
   * Ask a person for one operation, then write the durable grant (and for a start confirmation, its
   * `native-executor` binding) under the original reference.
   * @param request - `{ agent, moduleDir, sliceId, expectedRevision, signal, executorName }`
   * @param kind - `start-confirmation`, `rollback`, `design-confirmation` or `acceptance`
   * @returns `{ ok, operation }` or `{ ok: false, problem }`
   */
  async function requestConfirmedOperation(request = {}, kind) {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    if (!['start-confirmation', 'rollback', 'design-confirmation', 'acceptance'].includes(kind)) {
      return { ok: false, problem: `不支持的人工操作类型「${kind}」` }
    }
    const moduleDir = textOf(request?.moduleDir)
    const moduleRef = moduleRefOf(moduleDir)
    if (moduleRef === '') return { ok: false, problem: 'moduleDir 必须是显式的绝对模块目录' }
    const expectedRevision = request?.expectedRevision
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      return { ok: false, problem: 'expectedRevision 必须是正整数（发起前读到的模块版本）' }
    }
    const sliceId = textOf(request?.sliceId)
    const signal = request?.signal
    const subject = await resolveSubject(request?.agent)
    if (!subject.ok) return { ok: false, problem: `${subject.problem}；没有发起人工确认` }
    facts.resolvedSubject = { rootId: subject.rootId, sessionId: subject.sessionId }
    let module = null
    try {
      module = await readModule(moduleDir)
    } catch (error) {
      return { ok: false, problem: `读不到模块记录（${String(error?.message ?? error)}）；没有发起人工确认` }
    }
    if (module.revision !== expectedRevision) {
      return { ok: false, problem: `模块版本已经变了（请求 ${expectedRevision}，现在 ${module.revision}）；先重新读取再发起` }
    }
    const suspensionBlock = suspensionProblemOf(module, {
      action: 'host-operation',
      sliceId,
      params: { leadOperation: kind }
    })
    if (suspensionBlock !== null && suspensionBlock !== undefined && String(suspensionBlock) !== '') {
      return { ok: false, problem: String(suspensionBlock) }
    }
    const scope = { moduleRef, planGeneration: generationOf(module) }
    const slice = sliceOf(module, sliceId)
    if (sliceId !== '' && slice === null) {
      return { ok: false, problem: `模块里没有 ${sliceId} 这一片；没有发起人工确认` }
    }
    if ((kind === 'design-confirmation' || kind === 'acceptance') && sliceId === '') {
      return { ok: false, problem: '设计确认和验收确认必须指明是哪一片；没有发起人工确认' }
    }
    const record = await scopeRecordOf(scope)
    if (!record.known) {
      return { ok: false, problem: `${record.problem}；读不到受信持久记录，没有发起人工确认` }
    }
    const oldState = oldDeliveryStateOf({ module, slice, sliceId, holds: record.holds, entries: record.entries })
    if (oldState.old) {
      return {
        ok: false,
        code: 'LEGACY_V2_NOT_TAKEN_OVER',
        problem: `${oldState.notice}；不能在这里发起新的 ${kind}`
      }
    }
    let executor = null
    let executorName = ''
    if (kind === 'start-confirmation') {
      if (sliceId === '') {
        return {
          ok: false,
          code: 'SLICE_ID_REQUIRED',
          problem: 'start-confirmation 必须指明一个已开工的具体片（sliceId）；不能登记整模块，也没有发起人工确认'
        }
      }
      if (!sliceStartedOf(slice)) {
        return {
          ok: false,
          code: 'SLICE_NOT_STARTED',
          problem: `${sliceId} 还没有开工（状态 ${textOf(slice?.status) || 'planned'}）：先由技术根 slice-start 触发这一片，再指定执行 Lead 并做开工确认；没有发起人工确认`
        }
      }
      executorName = textOf(request?.executorName)
      if (executorName === '') {
        return {
          ok: false,
          code: 'EXECUTOR_NAME_REQUIRED',
          problem: 'start-confirmation 需要 executorName：必须指明当前根的直接一级、可续聊子智能体名；没有发起人工确认'
        }
      }
      const member = await resolveExecutorMember({
        subagents: serviceOf('subagents'), rootId: subject.rootId, executorName, signal
      })
      if (!member.ok) return { ok: false, code: member.code, problem: `${member.problem}；没有发起人工确认` }
      executor = member.executor
      // A module that already has a binding belongs to that binding's technical root: only the same
      // root may add another Slice binding here. Another root never mixes its own binding into it.
      const foreignBinding = record.bindings.find((binding) => binding.rootId !== subject.rootId)
      if (foreignBinding !== undefined) {
        return {
          ok: false,
          code: 'NATIVE_BINDING_OTHER_ROOT',
          problem: `这个模块已经有绑定给另一个技术根的执行 Lead 开工确认（片 ${foreignBinding.sliceId || '整模块'}）：同一个模块只由该技术根追加其它片的绑定，其他普通根不能跨根夺权，也没有发起人工确认`
        }
      }
      // A Slice has at most one active binding across every root; a second root or executor never gets
      // a parallel authorization for the same Slice.
      const covers = (binding) => binding.sliceId === '' || binding.sliceId === sliceId
      const existing = record.bindings.filter(covers)
      if (existing.length > 0) {
        return {
          ok: false,
          code: 'NATIVE_BINDING_DUPLICATE',
          problem: `片 ${sliceId} 已经有生效的执行 Lead 开工确认（另一条绑定仍有效）：同一片只认一次，不能重复批准，也不能让两个根或两条绑定同时授权`
        }
      }
      // An unpaired start-confirmation hold left by an interrupted earlier attempt is never honoured,
      // and this host must not clear it on its own: a durable write before the person answers would
      // still happen when the question is declined. The person releases the residue explicitly through
      // the existing revoke operation, then confirms a fresh start.
      const orphans = Array.isArray(record.oldGrants?.orphans) ? record.oldGrants.orphans : []
      if (orphans.length > 0) {
        return {
          ok: false,
          code: 'NATIVE_ORPHAN_START_HOLD',
          problem: `这个项目范围有未完成的旧开工确认残留（${orphans.join('、')}）：本宿主不会擅自清理，也没有发起人工确认；请本人通过 host-operation 的 revoke 明确解除后再重新发起 start-confirmation`
        }
      }
    }
    const ownership = await operationBindingOf({ module, moduleDir, scope, stopLoss: false, kind })
    if (!ownership.ok) return { ok: false, problem: `${ownership.problem}；没有发起人工确认` }
    const binding = ownership.binding
    const operationId = `op-${randomUUID()}`
    const question = leadOperationQuestionOf({
      kind, operationId, binding, moduleDir, module, sliceId, revision: module.revision, executorName
    })
    if (question === null) return { ok: false, problem: '这个操作没有可用的审批问题' }
    const asked = await askHuman({
      subject,
      signal,
      question,
      kind,
      scope,
      version: module.revision,
      moduleDir,
      facts: executor === null
        ? null
        : { executorName: executor.name, executorId: executor.id, rootId: subject.rootId, sliceId }
    })
    if (!asked.ok) return { ok: false, problem: `${asked.problem}；没有写任何授予` }
    if (!requestAlive(signal)) {
      return { ok: false, problem: '确认期间这次调用已经被中断；这次答复作废，没有写任何授予' }
    }
    const after = await resolveSubject(request?.agent)
    if (!after.ok || after.agent !== subject.agent) {
      return { ok: false, problem: '确认期间答复会话变了（不再是同一个活根会话）；这次答复作废' }
    }
    let live = null
    try {
      live = await readModule(moduleDir)
    } catch (error) {
      return { ok: false, problem: `确认期间读不到模块记录（${String(error?.message ?? error)}）；这次答复作废` }
    }
    if (live.revision !== expectedRevision) {
      return { ok: false, problem: `确认期间模块版本变了（${expectedRevision} → ${live.revision}）；这次答复作废` }
    }
    const liveOwnership = await operationBindingOf({ module: live, moduleDir, scope, stopLoss: false, kind })
    if (!liveOwnership.ok || bindingProblemOf(binding, liveOwnership.binding) !== '') {
      return { ok: false, problem: '确认期间项目归属变了；这次答复作废' }
    }
    const liveRecord = await scopeRecordOf(scope)
    if (!liveRecord.known) {
      return { ok: false, problem: '确认期间读不到受信持久记录；这次答复作废' }
    }
    if (kind === 'start-confirmation') {
      const member = await resolveExecutorMember({
        subagents: serviceOf('subagents'), rootId: subject.rootId, executorId: executor.id, executorName: executor.name, signal
      })
      if (!member.ok) {
        return { ok: false, code: member.code, problem: `${member.problem}；确认期间执行 Lead 现场变了，这次答复作废` }
      }
      const covers = (item) => item.sliceId === '' || item.sliceId === sliceId
      if (liveRecord.bindings.some((item) => item.rootId !== subject.rootId)) {
        return { ok: false, code: 'NATIVE_BINDING_OTHER_ROOT', problem: '确认期间这个模块出现了另一个技术根的绑定：不能跨根夺权，这次答复作废' }
      }
      if (liveRecord.bindings.some(covers)) {
        return { ok: false, problem: '确认期间这个范围已经有生效的执行 Lead 开工确认；这次答复作废' }
      }
    }
    const at = clock()
    const project = {
      moduleName: textOf(binding.moduleName),
      moduleDir: textOf(binding.moduleDir),
      planGeneration: binding.planGeneration,
      workspace: { ...binding.workspace },
      roots: Array.isArray(binding.roots) ? binding.roots.map((root) => ({ ...root })) : []
    }
    const acquired = await portCall('acquire', {
      scope,
      operation: { id: operationId, kind },
      kind,
      version: live.revision,
      subject: { rootId: subject.rootId, sessionId: subject.sessionId },
      moduleDir: resolveAbsolute(moduleDir),
      sliceId,
      project
    })
    if (acquired.ok !== true || acquired.held !== true) {
      return {
        ok: false,
        problem: `持久记录没有给这次操作落账（${textOf(acquired.problem) || (acquired.duplicate === true ? '同一操作已经持有' : '结果不明')}）；没有写任何授予`
      }
    }
    const journalEntry = kind === 'start-confirmation'
      ? {
        kind: NATIVE_EXECUTOR_KIND,
        operation: { id: operationId, kind },
        scope,
        subject: { rootId: subject.rootId, sessionId: subject.sessionId },
        rootId: subject.rootId,
        executorName: executor.name,
        executorId: executor.id,
        executorPath: executor.path,
        sliceId,
        version: live.revision,
        at
      }
      : {
        kind: `grant:${kind}`,
        operation: { id: operationId, kind },
        scope,
        subject: { rootId: subject.rootId, sessionId: subject.sessionId },
        sliceId,
        version: live.revision,
        at
      }
    const recorded = await journalAppend(scope, journalEntry)
    if (!recorded) {
      const revoked = await portCall('revoke', { scope, operations: [operationId], at })
      if (revoked.ok !== true) {
        return {
          ok: false,
          unknown: true,
          operationId,
          problem: `操作已经持有，但授权记录没有写入持久记录；补偿撤销也没有落账（${textOf(revoked.problem) || '结果不明'}），原操作编号保留待查`
        }
      }
      return { ok: false, problem: '授权记录没有写入持久记录；这次操作已经补偿撤销，没有写任何授予' }
    }
    if (kind === 'start-confirmation') deniedScopes.delete(scopeKeyOf(scope))
    return {
      ok: true,
      operation: {
        id: operationId,
        kind,
        scope: { ...scope },
        subject: { rootId: subject.rootId },
        version: live.revision,
        at,
        ...(executor === null ? {} : { executorName: executor.name, executorId: executor.id }),
        ...(sliceId === '' ? {} : { sliceId })
      }
    }
  }

  /**
   * Ask a person to take the grants of one scope back. Revocation is always whole-plan: the question
   * names all grants of this module and plan, never only one Slice. A request that carries `sliceId`
   * stays compatible only when every held grant belongs to that Slice; another Slice, a module-level
   * grant or a mismatched target is refused before asking, telling the caller to omit `sliceId` and
   * request the whole plan explicitly. The in-process denial takes effect first, the durable revocation
   * removes the holds (and with them every native binding), then the journal notes the revocation. A new
   * confirmed start confirmation is the only way to re-open the scope.
   * @param request - `{ agent, moduleDir, sliceId, expectedRevision, signal }`
   * @returns `{ ok, operation }` or `{ ok: false, problem }`
   */
  async function requestRevoke(request = {}) {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    const moduleDir = textOf(request?.moduleDir)
    const moduleRef = moduleRefOf(moduleDir)
    if (moduleRef === '') return { ok: false, problem: 'moduleDir 必须是显式的绝对模块目录' }
    const expectedRevision = request?.expectedRevision
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      return { ok: false, problem: 'expectedRevision 必须是正整数（发起前读到的模块版本）' }
    }
    const sliceId = textOf(request?.sliceId)
    const signal = request?.signal
    const subject = await resolveSubject(request?.agent)
    if (!subject.ok) return { ok: false, problem: `${subject.problem}；没有发起人工确认` }
    let module = null
    try {
      module = await readModule(moduleDir)
    } catch (error) {
      return { ok: false, problem: `读不到模块记录（${String(error?.message ?? error)}）；没有发起人工确认` }
    }
    if (module.revision !== expectedRevision) {
      return { ok: false, problem: `模块版本已经变了（请求 ${expectedRevision}，现在 ${module.revision}）；先重新读取再发起` }
    }
    const suspensionBlock = suspensionProblemOf(module, {
      action: 'host-operation',
      sliceId,
      params: { leadOperation: 'revoke' }
    })
    if (suspensionBlock !== null && suspensionBlock !== undefined && String(suspensionBlock) !== '') {
      return { ok: false, problem: String(suspensionBlock) }
    }
    const scope = { moduleRef, planGeneration: generationOf(module) }
    if (sliceId !== '' && sliceOf(module, sliceId) === null) {
      return {
        ok: false,
        problem: `模块里没有 ${sliceId} 这一片；撤权按整个计划生效，如果本人确实要撤销这个模块、这个计划当前的全部授予，`
          + '请去掉 sliceId，按整计划撤权重新发起并明确批准；没有发起人工确认'
      }
    }
    const held = await holdState(scope)
    if (!held.known) return { ok: false, problem: `${held.problem}；不能假定这个范围没有可撤销的授予` }
    if (held.records.length === 0) return { ok: false, problem: '这个项目范围现在没有生效的授予，没有可撤销的' }
    // Revocation is whole-plan. A Slice-scoped request stays compatible only when every held grant
    // belongs to that very Slice; another Slice, a module-level grant or a mismatched target is refused
    // before any question, so a Slice prompt can never take other grants away.
    if (sliceId !== '' && !held.records.every((item) => textOf(item.sliceId) === sliceId)) {
      const elsewhere = held.records
        .filter((item) => textOf(item.sliceId) !== sliceId)
        .map((item) => `${textOf(item.id)}（${textOf(item.sliceId) || '模块级'}）`)
        .join('、')
      return {
        ok: false,
        code: 'REVOKE_IS_WHOLE_PLAN',
        problem: `撤权按整个计划生效，不能只撤 ${sliceId}：这个范围还有其它片或模块级的授予（${elsewhere}）。`
          + '如果本人确实要撤销这个模块、这个计划当前的全部授予，请去掉 sliceId，按整计划撤权重新发起并明确批准；这次没有发起人工确认'
      }
    }
    const ownership = await operationBindingOf({ module, moduleDir, scope, stopLoss: true, kind: 'revoke' })
    if (!ownership.ok) return { ok: false, problem: `${ownership.problem}；没有发起人工确认` }
    const binding = ownership.binding
    const operationId = `op-${randomUUID()}`
    const question = leadOperationQuestionOf({
      kind: 'revoke', operationId, binding, moduleDir, module, sliceId, revision: module.revision
    })
    if (question === null) return { ok: false, problem: '这个操作没有可用的审批问题' }
    const asked = await askHuman({ subject, signal, question, kind: 'revoke', scope, version: module.revision, moduleDir })
    if (!asked.ok) return { ok: false, problem: `${asked.problem}；没有写任何授予` }
    if (!requestAlive(signal)) {
      return { ok: false, problem: '确认期间这次调用已经被中断；这次答复作废，没有写任何授予' }
    }
    const after = await resolveSubject(request?.agent)
    if (!after.ok || after.agent !== subject.agent) {
      return { ok: false, problem: '确认期间答复会话变了（不再是同一个活根会话）；这次答复作废' }
    }
    let live = null
    try {
      live = await readModule(moduleDir)
    } catch (error) {
      return { ok: false, problem: `确认期间读不到模块记录（${String(error?.message ?? error)}）；这次答复作废` }
    }
    if (live.revision !== expectedRevision) {
      return { ok: false, problem: `确认期间模块版本变了（${expectedRevision} → ${live.revision}）；这次答复作废` }
    }
    const liveOwnership = await operationBindingOf({ module: live, moduleDir, scope, stopLoss: true, kind: 'revoke' })
    if (!liveOwnership.ok || bindingProblemOf(binding, liveOwnership.binding) !== '') {
      return { ok: false, problem: '确认期间项目归属变了；这次答复作废' }
    }
    const at = clock()
    // This process stops authorizing the scope before the durable record is touched, so nothing that
    // runs while the port answers can still pass. The mark only ever denies; it is never a grant.
    deniedScopes.add(scopeKeyOf(scope))
    const released = await portCall('revoke', {
      scope,
      operations: held.records.map((item) => textOf(item.id)),
      at,
      moduleEvidence: true
    })
    const holdProblem = released.ok === true ? '' : (textOf(released.problem) || '持久记录没有确认这次撤销')
    await journalAppend(scope, {
      kind: holdProblem === '' ? 'revoke' : 'revoke-unpersisted',
      operation: { id: operationId, kind: 'revoke' },
      scope,
      subject: { rootId: subject.rootId },
      at,
      ...(holdProblem === '' ? {} : { problem: holdProblem })
    })
    if (holdProblem !== '') {
      return {
        ok: false,
        unknown: true,
        operationId,
        problem: `持久撤销没有落账（${holdProblem}）；本进程已经停止为这个范围授权，但重启后不能假定撤销仍然有效，状态未知，请重试`
      }
    }
    return {
      ok: true,
      operation: {
        id: operationId,
        kind: 'revoke',
        scope: { ...scope },
        subject: { rootId: subject.rootId },
        version: live.revision,
        at
      },
      stopRequested: false
    }
  }

  /**
   * Ask a person for one human operation on one project.
   * @param request - `{ kind, agent, moduleDir, sliceId, expectedRevision, signal, executorName }`
   * @returns `{ ok, operation }` with the host reference only, or `{ ok: false, problem }`
   */
  async function requestLeadOperation(request = {}) {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    const kind = textOf(request?.kind)
    if (!LEAD_OPERATIONS.includes(kind)) {
      return {
        ok: false,
        problem: `kind 只收 ${LEAD_OPERATIONS.join(' / ')}；收到的是「${kind}」`
      }
    }
    if (kind === 'revoke') return requestRevoke(request)
    return requestConfirmedOperation(request, kind)
  }

  /**
   * Ask a person for the separate authorization one rollback needs; it never rides on an earlier grant.
   * @param request - `{ agent, moduleDir, sliceId, expectedRevision, signal }`
   * @returns `{ ok, operation }` with the host reference only, or `{ ok: false, problem }`
   */
  async function requestRollbackAuthorization(request = {}) {
    return requestConfirmedOperation(request, 'rollback')
  }

  /**
   * The synchronous judgement of the independent rollback authorization.
   *
   * Every revert command and the final state write ask it again with the record they are about to
   * publish, so an authorization taken back while a revert ran stops the write. It answers for rollback
   * operations only and can never be reused by another business.
   */
  function rollbackAuthorization(judged) {
    if (disposed || !isPlainObject(judged)) return 'unknown'
    const callerId = textOf(judged.caller?.id)
    const rootId = textOf(judged.root?.id)
    if (callerId === '' || rootId === '' || callerId !== rootId) return 'unauthorized'
    const moduleRef = moduleRefOf(judged.moduleDir)
    const planGeneration = judged.planGeneration === undefined || judged.planGeneration === null
      ? moduleGenerationOf(judged.module)
      : (Number.isSafeInteger(judged.planGeneration) && judged.planGeneration >= 1 ? judged.planGeneration : null)
    if (moduleRef === '' || planGeneration === null) return 'unknown'
    const held = holdStateSync({ moduleRef, planGeneration })
    if (held === null) return 'unknown'
    const sliceId = textOf(judged.sliceId)
    const revision = Number.isSafeInteger(judged.revision) ? judged.revision : null
    const record = held.records.find((item) => textOf(item.kind) === 'rollback'
      && (textOf(item.sliceId) === '' || sliceId === '' || textOf(item.sliceId) === sliceId)
      && textOf(item.subject?.rootId) === rootId
      && (revision === null || (Number.isSafeInteger(item.version) && item.version === revision)))
    if (record === undefined) return 'unauthorized'
    const agents = serviceOf('agents')
    let live = null
    try {
      live = offers(agents, 'get') ? agents.get(rootId) : null
    } catch {
      live = null
    }
    if (!isPlainObject(live) || textOf(live.id) !== rootId) return 'unknown'
    return 'authorized'
  }

  /** The public shape of one native binding for diagnostics. */
  function publicBindingOf(binding) {
    return {
      id: binding.operation,
      kind: 'start-confirmation',
      scope: binding.scope === null ? null : { ...binding.scope },
      sliceId: binding.sliceId,
      subject: { rootId: binding.rootId },
      executorName: binding.executorName,
      executorId: binding.executorId,
      version: binding.version,
      at: binding.at,
      state: 'active'
    }
  }

  /**
   * Whether one native binding still covers this call, judged from the real session tree.
   * @returns `{ ok: true, executor }` or `{ ok: false, code, problem }`
   */
  async function validateNativeBinding({ binding, caller, module, moduleDir, sliceId, action, signal }) {
    if (textOf(binding.rootId) !== caller.rootId) {
      return {
        ok: false,
        code: 'NATIVE_BINDING_OTHER_ROOT',
        problem: '这个执行 Lead 的开工确认绑定的是另一个技术根，不是当前调用所属的根；原绑定不跨根生效'
      }
    }
    const scope = { moduleRef: moduleRefOf(moduleDir), planGeneration: generationOf(module) }
    if (binding.scope === null || !sameScope(binding.scope, scope)) {
      return {
        ok: false,
        code: 'NATIVE_BINDING_SCOPE',
        problem: '这个执行 Lead 的绑定不在当前项目或计划代次（跨模块或计划代次已变化）：原绑定失效，需由技术根重新确认'
      }
    }
    if (binding.sliceId !== '' && binding.sliceId !== sliceId) {
      return {
        ok: false,
        code: 'NATIVE_BINDING_SLICE',
        problem: `这个执行 Lead 的绑定只授权片 ${binding.sliceId}，不能执行${sliceId === '' ? '模块级' : `片 ${sliceId}`}的动作 ${action}（跨片不生效）`
      }
    }
    if (Number.isSafeInteger(binding.version) && module.revision < binding.version) {
      return {
        ok: false,
        code: 'NATIVE_BINDING_VERSION',
        problem: `模块版本回退（确认时 ${binding.version}，现在 ${module.revision}）：原绑定失效，需由技术根重新确认`
      }
    }
    const member = await resolveExecutorMember({
      subagents: serviceOf('subagents'),
      rootId: caller.rootId,
      executorId: binding.executorId,
      executorName: binding.executorName,
      signal
    })
    if (!member.ok) {
      return {
        ok: false,
        code: 'NATIVE_BINDING_MEMBER',
        problem: member.problem
      }
    }
    return { ok: true, executor: member.executor }
  }

  /** Pick the first binding of the caller that still validates, or the most specific refusal. */
  async function firstValidBinding({ mine, caller, module, moduleDir, sliceId, action, signal }) {
    if (mine.length === 0) {
      return {
        ok: false,
        code: 'NATIVE_EXECUTOR_REQUIRED',
        problem: `这个项目片没有给这个子智能体生效的执行 Lead 开工确认（可能未指定、属于其他根、跨模块/跨片，或计划代次已变化）：只有技术根和被指定的执行 Lead 可以推进，其他子智能体或孙智能体不能执行 ${action}`
      }
    }
    const failures = []
    for (const binding of mine) {
      const verdict = await validateNativeBinding({ binding, caller, module, moduleDir, sliceId, action, signal })
      if (verdict.ok) return { ok: true, binding }
      failures.push(verdict)
    }
    const order = [
      'NATIVE_BINDING_MEMBER', 'NATIVE_BINDING_VERSION', 'NATIVE_BINDING_OTHER_ROOT',
      'NATIVE_BINDING_SLICE', 'NATIVE_BINDING_SCOPE'
    ]
    failures.sort((left, right) => order.indexOf(left.code) - order.indexOf(right.code))
    return { ok: false, code: failures[0].code, problem: failures[0].problem }
  }

  /**
   * The admission answer for one validated native executor binding.
   *
   * `recheckNativeExecutor` is the synchronous credential a later background publication (for example
   * the check's synchronous select) calls to prove that *this very* binding is still the active one.
   * It reads the durable record synchronously through `holdStateSync` only: it never requires the
   * executor session to still be online (a background check can finish after the child's turn ended).
   * A revoked scope, a re-granted (new operation) binding, a changed root/Slice/plan/version, a missing
   * port, a thenable answer, a throw or an unloaded host all answer strictly `false`.
   */
  function nativeAdmissionOf(binding, moduleDir) {
    let dir = moduleDir
    try {
      dir = resolveAbsolute(moduleDir)
    } catch {
      dir = moduleDir
    }
    const admission = {
      ok: true,
      protocol: 'legacy',
      nativeExecutor: true,
      executorName: binding.executorName,
      executorId: binding.executorId,
      operation: binding.operation,
      sliceId: binding.sliceId,
      moduleDir: dir,
      ...(binding.scope === null ? {} : { scope: { ...binding.scope } }),
      version: binding.version,
      recheckNativeExecutor() {
        try {
          if (disposed) return false
          if (binding.scope === null || binding.operation === '' || binding.sliceId === '') return false
          if (!Number.isSafeInteger(binding.version)) return false
          // A scope this process already revoked stays denied even when the durable revocation did not
          // land: a failed persistence never turns the old binding back into a valid one.
          if (isDenied(binding.scope)) return false
          // The module must still be the same project plan and must not have rolled back below the
          // confirmed revision: a replan (new plan generation) or a restored older document invalidates
          // this admission even though the old durable hold still exists under the old scope key.
          let currentModule = null
          try {
            currentModule = JSON.parse(readFileSync(join(resolveAbsolute(binding.moduleDir), 'module.json'), 'utf8'))
          } catch {
            return false
          }
          if (!isPlainObject(currentModule)) return false
          if (moduleRefOf(binding.moduleDir) !== binding.scope.moduleRef) return false
          if (generationOf(currentModule) !== binding.scope.planGeneration) return false
          if (!Number.isSafeInteger(currentModule.revision) || currentModule.revision < binding.version) return false
          const held = holdStateSync(binding.scope)
          if (held === null || held.known !== true) return false
          const starts = held.records.filter((item) => textOf(item.kind) === 'start-confirmation')
          const record = starts.find((item) => textOf(item.id) === binding.operation)
          if (record === undefined) return false
          if (textOf(record.state) !== '' && textOf(record.state) !== 'active') return false
          if (textOf(record.subject?.rootId) !== binding.rootId) return false
          if (textOf(record.sliceId) !== binding.sliceId) return false
          if (!sameScope(record.scope, binding.scope)) return false
          if (!Number.isSafeInteger(record.version) || record.version !== binding.version) return false
          // A re-grant creates a new operation id. If any other active start-confirmation hold covers
          // this Slice, this old admission must not survive even when a stale hold lingers.
          const covering = starts.filter((item) => textOf(item.sliceId) === '' || textOf(item.sliceId) === binding.sliceId)
          if (covering.some((item) => textOf(item.id) !== binding.operation)) return false
          return true
        } catch {
          return false
        }
      }
    }
    return admission
  }

  /**
   * The per-action gate a tool instance asks before it runs one action.
   *
   * It only reads. The ordinary root keeps the legacy path. A bound executor Lead of this project plan
   * or Slice is recognized by the real session tree and gets `nativeExecutor: true` (the tool and
   * action layers refuse the root-reserved actions for it). Any other child or grandchild cannot
   * advance. Old formal delivery records and old grants are read-only. Reading never needs a binding.
   * @param call - `{ action, exec, params, moduleDir, sliceId }`
   * @returns `{ ok: true, protocol, ... }` or `{ ok: false, problem }`
   */
  async function admit(call = {}) {
    const action = textOf(call?.action)
    if (action === '') return { ok: true, protocol: 'none' }
    const moduleDir = textOf(call?.moduleDir)
    const moduleRef = moduleRefOf(moduleDir)
    const sliceId = textOf(call?.sliceId)
    const exec = isPlainObject(call?.exec) ? call.exec : {}
    const signal = exec.signal
    const caller = await callerRootOf({
      agents: serviceOf('agents'), subagents: serviceOf('subagents'), agent: exec.agent
    })
    const callerId = caller.ok ? textOf(exec.agent?.id) : ''
    // A real product host carries the host's own session services; an isolated constructor without
    // them keeps the legacy compatibility path. When they are present, an unverifiable caller is a
    // refusal for every writing action, never an ordinary root.
    const identityServicesPresent = offers(serviceOf('agents'), 'get')
      || offers(serviceOf('subagents'), 'rootOf')
      || offers(serviceOf('subagents'), 'listDescendants')

    if (action === 'init') {
      if (caller.ok && caller.isRoot) return { ok: true, protocol: 'legacy' }
      if (!caller.ok && !identityServicesPresent) return { ok: true, protocol: 'legacy' }
      if (!caller.ok) {
        return {
          ok: false,
          code: 'CALLER_UNVERIFIED',
          problem: `${caller.problem}；不能核实调用者身份，init 不能执行`
        }
      }
      // A child may never create a module. When the module already exists and this child is its bound
      // executor, report it as such so the tool layer can say exactly which rule refused it.
      if (moduleRef !== '') {
        try {
          const existing = await readModule(moduleDir)
          const scope = { moduleRef, planGeneration: generationOf(existing) }
          const record = await scopeRecordOf(scope)
          const mine = record.bindings.filter((binding) => binding.executorId === callerId && binding.rootId === caller.rootId)
          if (mine.length > 0) return nativeAdmissionOf(mine[0], moduleDir)
        } catch {
          /* the module is not there yet: a subagent still cannot create it */
        }
      }
      return {
        ok: false,
        code: 'NATIVE_SUBAGENT_CANNOT_INIT',
        problem: '只有技术根可以建模块（init）；子智能体（含执行 Lead）不能发起 init'
      }
    }

    // Without a readable module (or a usable module reference) no binding can be verified. Only the
    // verified ordinary root keeps the legacy path (it may need to recover/replan); a child, grandchild
    // or an unverifiable live caller never advances on an unknown module. An isolated constructor
    // without any host identity service keeps its legacy compatibility path.
    const moduleUnknown = () => {
      if (caller.ok && caller.isRoot) return { ok: true, protocol: 'legacy' }
      if (!identityServicesPresent && !caller.ok) return { ok: true, protocol: 'legacy' }
      if (action === 'status') return { ok: true, protocol: 'legacy', readOnly: true }
      if (!caller.ok) {
        return {
          ok: false,
          code: 'CALLER_UNVERIFIED',
          problem: `${caller.problem}；读不到模块也核实不了调用者身份时，${action} 不能执行`
        }
      }
      return {
        ok: false,
        code: 'NATIVE_MODULE_UNREADABLE',
        problem: `读不到模块记录或模块目录（${moduleRef === '' ? 'moduleDir 不是可核实的绝对模块目录' : 'module.json 读不出来'}）：不能核实执行 Lead 的绑定范围，${action} 不能执行；只有技术根可以在恢复现场时继续`
      }
    }
    if (moduleRef === '') return moduleUnknown()
    let module = null
    try {
      module = await readModule(moduleDir)
    } catch {
      return moduleUnknown()
    }
    // A stopping or suspended Slice is frozen for every action except the suspend and resume records
    // themselves and what the suspension rules explicitly allow (a read, the stop-loss revoke).
    if (moduleSuspendedOf(module) === true && action !== 'suspend' && action !== 'resume') {
      const suspensionBlock = suspensionProblemOf(module, {
        action,
        sliceId,
        params: isPlainObject(call?.params) ? call.params : {}
      })
      if (suspensionBlock !== null && suspensionBlock !== undefined && String(suspensionBlock) !== '') {
        return { ok: false, problem: String(suspensionBlock) }
      }
    }
    const scope = { moduleRef, planGeneration: generationOf(module) }
    const moduleScoped = MODULE_SCOPE_ACTIONS.has(action)
    // A module-wide action's real scope is the whole plan: a plain Slice id in the request never
    // narrows the old-delivery protection or the foreign-root rule to one legacy Slice.
    const effectiveSliceId = moduleScoped ? '' : sliceId
    const slice = sliceOf(module, effectiveSliceId)
    const record = await scopeRecordOf(scope)
    if (!record.known && seams.holdAuthority !== undefined) {
      // A wired durable record that cannot be read is a refusal, never "no binding, so ordinary root".
      if (action === 'status') return { ok: true, protocol: 'legacy', readOnly: true }
      return {
        ok: false,
        code: 'PERSISTENT_RECORD_UNREADABLE',
        problem: `${record.problem}；读不到受信持久记录，不能把 ${action} 当普通路径放行`
      }
    }
    const oldState = oldDeliveryStateOf({
      module, slice, sliceId: effectiveSliceId, holds: record.holds, entries: record.entries
    })
    if (oldState.old) {
      if (action === 'status') {
        return { ok: true, protocol: 'legacy', readOnly: true, legacyV2: true, notice: oldState.notice }
      }
      if (action === 'host-operation') {
        if (caller.ok && !caller.isRoot) {
          return {
            ok: false,
            code: 'SUBAGENT_NO_HUMAN_AUTHORITY',
            problem: '子智能体没有本人确认权：只有技术根可以发起 host-operation 本人操作（含审批、撤权、回退、设计确认、验收）'
          }
        }
        return { ok: true, protocol: 'legacy', legacyV2: true, notice: oldState.notice }
      }
      return {
        ok: false,
        code: 'LEGACY_V2_NOT_TAKEN_OVER',
        problem: `${oldState.notice}；${action} 不能执行`
      }
    }
    // Remember what module/scope/revision this admitted schedule call is about, keyed by the host call
    // id the approval seam will receive. It is only context for the witnessed question (never a grant).
    if (action === 'schedule') {
      const scheduleCallId = textOf(exec?.callId)
      if (scheduleCallId !== '') {
        const scheduleParams = isPlainObject(call?.params) ? call.params : {}
        scheduleConfirmations.set(scheduleCallId, {
          moduleDir,
          scope: { moduleRef, planGeneration: scope.planGeneration },
          version: Number.isSafeInteger(module.revision) ? module.revision : null,
          previewId: textOf(scheduleParams.previewId),
          agentId: textOf(exec?.agent?.id),
          at: clock()
        })
        while (scheduleConfirmations.size > 16) {
          const oldest = scheduleConfirmations.keys().next().value
          if (oldest === undefined) break
          scheduleConfirmations.delete(oldest)
        }
      }
    }
    // The live ordinary root keeps the legacy path; revoking an executor binding never locks the root
    // out of its own project. Once a module has a native binding, the module belongs to that binding's
    // technical root: any other ordinary root is read-only across the whole module (every Slice and
    // every module-wide write), so it can neither write a bound Slice nor mix its own bindings into the
    // module. A person-confirmed revoke stays available as the stop-loss way out.
    if (caller.ok && caller.isRoot) {
      const bindingRoots = new Set(record.bindings.map((binding) => binding.rootId))
      if (record.bindings.length > 0 && !bindingRoots.has(caller.rootId)) {
        if (action === 'status') return { ok: true, protocol: 'legacy', readOnly: true }
        const params = isPlainObject(call?.params) ? call.params : {}
        if (action === 'host-operation' && textOf(params.leadOperation) === 'revoke') {
          return { ok: true, protocol: 'legacy' }
        }
        const boundSlices = [...new Set(record.bindings.map((binding) => binding.sliceId).filter((id) => id !== ''))]
        return {
          ok: false,
          code: 'NATIVE_BINDING_OTHER_ROOT',
          problem: `这个模块已有绑定给另一个技术根的执行 Lead 开工确认（片 ${boundSlices.join('、') || '整模块'}）：其他普通根在这个模块上只读，不能写入或推进 ${action}（包括其他片与整模块动作）；只有绑定它的技术根、被指定的执行 Lead 或本人确认的 revoke 可以继续`
        }
      }
      return { ok: true, protocol: 'legacy' }
    }
    if (isDenied(scope)) {
      if (action === 'status') return { ok: true, protocol: 'legacy', readOnly: true }
      return {
        ok: false,
        code: 'NATIVE_SCOPE_REVOKED',
        problem: `这个项目范围的人工授予已经被撤销：在重新由技术根确认开工之前，${action} 不能执行`
      }
    }
    if (!caller.ok) {
      if (!identityServicesPresent && record.bindings.length === 0) return { ok: true, protocol: 'legacy' }
      if (action === 'status') return { ok: true, protocol: 'legacy', readOnly: true }
      return {
        ok: false,
        code: 'CALLER_UNVERIFIED',
        problem: `${caller.problem}；不能核实调用者身份时，${action} 不能执行`
      }
    }

    // A child or grandchild caller: only the bound executor Lead may advance, within its scope.
    const mine = record.bindings.filter((binding) => binding.executorId === callerId && binding.rootId === caller.rootId)
    if (action === 'host-operation') {
      const valid = await firstValidBinding({ mine, caller, module, moduleDir, sliceId, action, signal })
      if (valid.ok) return nativeAdmissionOf(valid.binding, moduleDir)
      return {
        ok: false,
        code: 'SUBAGENT_NO_HUMAN_AUTHORITY',
        problem: '子智能体没有本人确认权：只有技术根可以发起 host-operation 本人操作（含审批、撤权、回退、设计确认、验收）'
      }
    }
    const valid = await firstValidBinding({ mine, caller, module, moduleDir, sliceId, action, signal })
    if (valid.ok) return nativeAdmissionOf(valid.binding, moduleDir)
    if (action === 'status') return { ok: true, protocol: 'legacy', readOnly: true }
    return { ok: false, code: valid.code || 'NATIVE_EXECUTOR_INVALID', problem: valid.problem }
  }

  /**
   * What this installation can prove and what it may do for one scope. Pure read: no listener is
   * subscribed, no record is written and no P4 command is run.
   * @param scope - `{ moduleDir }` (optional) and `planGeneration`
   * @returns the capability, gap, authorization and ledger report
   */
  async function diagnose(scope = {}) {
    const moduleDir = textOf(scope?.moduleDir)
    const moduleRef = moduleRefOf(moduleDir)
    let module = null
    let readProblem = ''
    if (moduleRef !== '') {
      try {
        module = await readModule(moduleDir)
      } catch (error) {
        readProblem = `读不到模块记录（${String(error?.message ?? error)}）`
      }
    }
    const planGeneration = module === null
      ? (Number.isSafeInteger(scope?.planGeneration) ? scope.planGeneration : null)
      : generationOf(module)
    const scopeKey = moduleRef === '' || planGeneration === null ? null : { moduleRef, planGeneration }
    const p4Exec = p4ExecutionContextOf()
    const p4Info = p4Exec.info
    const workspaceReport = module === null
      ? { workspaces: [], summary: null }
      : workspaceReportOf(module, {
        p4Trusted: p4Exec.connected,
        p4Command: p4Exec.connected,
        p4Port: p4Exec.connected ? (p4Exec.product === true ? LIVE_P4_MODE : 'connected-simulation') : 'missing',
        p4RealRequested: p4Info.realAsked,
        p4Product: p4Exec.product === true,
        p4ProductInstall: p4Exec.productInstall === true,
        p4Mode: p4ModeOf(p4Exec.product === true, p4Exec.productInstall === true),
        nativeP4: p4Exec.productInstall === true
      })
    const workspaces = workspaceReport.workspaces
    const workspaceSummary = workspaceReport.summary
    const workspacesBlocked = workspaceSummary !== null && workspaceSummary.ok !== true
      && (workspaceSummary.hasP4 || workspaces.some((area) => area.state === 'unsupported'))
    const workspaceMissing = workspacesBlocked
      ? workspaces.filter((area) => area.eligible !== true).map((area) => `workspaces:${area.name}`)
      : []
    const items = probe(scopeKey)
    const state = summary(items)
    const missing = [...state.missing, ...workspaceMissing]
    const canRequestAuthorization = state.canRequestAuthorization && !workspacesBlocked
    const complete = state.complete && !workspacesBlocked
    const held = scopeKey === null ? { known: false, records: [], problem: '' } : await holdState(scopeKey)
    let entries = []
    if (scopeKey !== null && held.known) {
      const journal = await portCall('entries', { scope: scopeKey })
      entries = journal.ok === true && Array.isArray(journal.entries) ? journal.entries : []
    }
    const bindings = nativeBindingsOf({ holds: held.records, entries })
    const consent = module === null ? null : (() => {
      const ledger = consentStateOf(module)
      const verified = ledger.state === 'enabled'
        ? verifyConsentOf(ledger, resolveAbsolute(moduleDir), module, null)
        : { required: false, ok: true, problem: '' }
      return {
        state: ledger.state,
        mode: ledger.mode,
        decisionId: ledger.decisionId,
        approvedRevision: ledger.record?.approvedRevision ?? null,
        verified: verified.ok === true,
        ...(verified.ok === true ? {} : { problem: verified.problem })
      }
    })()
    const legacy = module === null
      ? null
      : oldDeliveryStateOf({ module, slice: null, sliceId: '', holds: held.records, entries })
    const gaps = []
    for (const item of items) {
      for (const gap of item.gaps) gaps.push({ id: item.id, missing: gap })
    }
    if (syncReadProblem !== '') gaps.push({ id: 'sync-permission-read', missing: syncReadProblem })
    if (readProblem !== '') gaps.push({ id: 'module', missing: readProblem })
    if (consent !== null && consent.state === 'enabled' && consent.verified !== true) {
      gaps.push({
        id: 'project-consent',
        missing: `项目试用的启用记录没有通过独立复核（${consent.problem || '未验证'}）：按不可信处理`
      })
    }
    if (scopeKey !== null && !held.known) gaps.push({ id: 'persistent-record', missing: held.problem })
    if (workspacesBlocked) {
      for (const workspace of workspaces.filter((area) => area.eligible !== true)) {
        const label = workspaceSummary.hasP4 ? `含 P4 的${workspaceSummary.mixed ? '混合' : ''}项目` : '这个项目'
        gaps.push({
          id: `workspaces:${workspace.name}`,
          missing: `${label}逐区资格不足，不按纯 Git 放行：工作区 ${workspace.name}（${workspace.vcs || '没写'}）：`
            + `${workspace.gaps.join('；') || '未资格'}`
        })
      }
    }
    if (workspaceSummary !== null) {
      for (const gap of Array.isArray(workspaceSummary.gaps) ? workspaceSummary.gaps : []) {
        if (gaps.some((item) => item.missing === gap)) continue
        if (workspacesBlocked && gaps.some((item) => String(item.id).startsWith('workspaces:'))) continue
        gaps.push({ id: 'workspace-summary', missing: gap })
      }
    }
    const nextSteps = []
    if (state.missing.length > 0) nextSteps.push(`先补齐或接入这些能力，再重新装载：${state.missing.join('、')}`)
    if (state.unproven.length > 0) nextSteps.push(`这些能力只有签名、还没有事实：${state.unproven.join('、')}`)
    if (workspacesBlocked) {
      const workspaceHint = p4Exec.productInstall === true && workspaceSummary.hasP4
        ? '不按纯 Git 放行；按上面的缺口补齐工作区记录（vcs、root 与显式 P4 锚点）后重新核对再继续'
        : '不按纯 Git 放行，补齐受信隔离端口、锚点与预登记 CL 并重新核对后再继续'
      nextSteps.push(`含 P4 的${workspaceSummary.mixed ? '混合' : ''}项目还缺逐区资格（`
        + `${workspaces.filter((area) => area.eligible !== true).map((area) => area.name).join('、')}）：`
        + workspaceHint)
    }
    if (restorable(held, consent, legacy, bindings) && state.canRequestAuthorization) {
      nextSteps.push('由一个活的普通根会话发起 host-operation start-confirmation，并带上要指定的执行 Lead 名（executorName）')
    }
    if (legacy !== null && legacy.old) nextSteps.push(legacy.notice)
    if (restoreProblemOf(held, scopeKey) !== '') nextSteps.push(restoreProblemOf(held, scopeKey))
    return {
      ok: true,
      readOnly: true,
      canRequestAuthorization,
      canStartV2: false,
      formalEntry: {
        connected: canRequestAuthorization,
        complete,
        missing,
        unproven: state.unproven
      },
      installation: {
        ...(installation === null ? {} : { installId: installation.installId, hostId: installation.hostId }),
        version
      },
      scope: scopeKey,
      capabilities: items,
      facts: {
        version,
        eventGroupMounted: false,
        eventGroupEvents: [],
        verifiedApproval: facts.verifiedAsk === null ? null : { at: facts.verifiedAsk.at, subject: facts.verifiedAsk.rootId },
        durableRecordReadable: held.known,
        coldStartRestore: { attempted: false, ok: true, scopes: 0 },
        restoredModuleDirs: [],
        syncPermissionRead: syncReadProblem === '' ? 'answered' : 'problem',
        pendingOperations: []
      },
      gaps,
      experimental: items
        .filter((item) => item.state === 'experimental')
        .map((item) => ({
          id: item.id,
          source: textOf(seams[SEAM_SPECS.find((spec) => spec.id === item.id)?.name]?.source),
          reason: item.gaps[0] ?? ''
        })),
      authorizations: bindings.map(publicBindingOf),
      heldOperations: held.known ? held.records.map((item) => ({
        id: textOf(item.id), kind: textOf(item.kind), version: item.version ?? null, scope: scopeOf(item.scope)
      })) : [],
      nativeExecutors: bindings.map((binding) => ({
        operation: binding.operation,
        executorName: binding.executorName,
        executorId: binding.executorId,
        sliceId: binding.sliceId,
        version: binding.version,
        rootId: binding.rootId,
        at: binding.at
      })),
      legacy: legacy === null ? null : {
        v2: legacy.counts.v2,
        broken: legacy.counts.broken,
        old: legacy.old,
        oldAuthorization: legacy.old,
        orphanStartHolds: [...(legacy.oldGrants?.orphans ?? [])],
        reasons: legacy.reasons,
        notice: legacy.notice
      },
      consent,
      generations: module === null ? null : generationCountsOf(module),
      workspaces,
      workspaceSummary,
      p4: {
        port: p4Exec.connected ? (p4Exec.product === true ? LIVE_P4_MODE : 'connected-simulation') : 'missing',
        realP4Enabled: p4Exec.product === true,
        realP4Allowed: p4Exec.product === true,
        mode: p4ModeOf(p4Exec.product === true, p4Exec.productInstall === true),
        trustedEntry: p4Exec.connected,
        problems: [...p4Info.reasons]
      },
      listeners: { mounted: false, events: [], mountError: '' },
      nextSteps
    }
  }

  /** Whether a fresh start confirmation could still be requested for this scope. */
  function restorable(held, consent, legacy, bindings) {
    if (held.known !== true) return false
    if (legacy !== null && legacy.old) return false
    if (consent !== null && (consent.state === 'enabled' || consent.state === 'broken')) return false
    return bindings.length === 0
  }

  /** Why the durable record could not be read for this scope, or ''. */
  function restoreProblemOf(held, scopeKey) {
    if (scopeKey === null || held.known === true) return ''
    return held.problem || '持久记录端口没有回答这个范围的现状'
  }

  /**
   * The schedule-confirmation seam: one non-timed approval question asked through the host's own
   * question entry from the live ordinary root session that made this call, with the same independent
   * owner-witnessed ask path as every other live approval.
   */
  const scheduleApprovalSeam = {
    async ask({ agent, signal, callId, questions } = {}) {
      const list = Array.isArray(questions) ? questions.filter(isPlainObject) : []
      if (list.length !== 1) throw seamError('这次排期确认必须只有一道问题', 'BAD_QUESTION')
      const question = list[0]
      const questionId = textOf(question.id)
      if (questionId === '' || textOf(callId) === '' || questionId !== textOf(callId)) {
        throw seamError('排期确认问题的编号和这次调用对不上；没有发起确认', 'BAD_QUESTION')
      }
      if (!isPlainObject(question.intent) || textOf(question.intent.kind) !== 'approval'
        || textOf(question.intent.approve) === '' || textOf(question.intent.reject) === '') {
        throw seamError('排期确认只能用非计时的本人明确审批问题（intent.kind 为 approval）；没有发起确认', 'BAD_QUESTION')
      }
      const userQuestions = serviceOf('userQuestions')
      if (!offers(userQuestions, 'ask')) {
        throw seamError('宿主没有问答入口（userQuestions.ask）；不能确认这次排期', 'NO_ENTRY')
      }
      const subject = await resolveSubject(agent)
      if (!subject.ok) {
        throw seamError(subject.problem, subject.problem.includes('子智能体') ? 'DELEGATED_CALLER' : 'CALLER_NOT_LIVE')
      }
      if (signal?.aborted === true) throw seamError('这次调用在发起排期确认前已经中断', 'ASK_ABORTED')
      const verifier = seams.personVerifier?.value
      if (!offers(verifier, 'verify') || !offers(verifier, 'ask')) {
        throw seamError('排期确认需要独立复核与 owner 见证（personVerifier 的 ask / verify）；没有发起确认', 'NO_VERIFIER')
      }
      const webServer = serviceOf('webServer')
      if (webServer === null || typeof webServer !== 'object' || typeof webServer.register !== 'function') {
        throw seamError('排期确认需要可用的 owner 见证通道（webServer）；没有发起确认，只能只读预览', 'NO_OWNER_CHANNEL')
      }
      const confirmation = scheduleConfirmations.get(textOf(callId)) ?? null
      if (confirmation === null || confirmation.moduleDir === '' || confirmation.previewId === ''
        || textOf(confirmation.agentId) !== textOf(subject.agent?.id)) {
        throw seamError('这次排期确认缺少宿主刚刚放行的模块上下文（模块、预览编号与调用者）；没有发起确认', 'NO_CONTEXT')
      }
      const asked = await askHuman({
        subject,
        signal,
        question,
        kind: 'schedule-confirmation',
        moduleDir: confirmation.moduleDir,
        scope: confirmation.scope,
        version: confirmation.version,
        facts: {
          previewId: confirmation.previewId,
          moduleDir: confirmation.moduleDir,
          planGeneration: confirmation.scope.planGeneration,
          revision: confirmation.version
        }
      })
      if (!asked.ok) throw seamError(asked.problem, asked.code)
      const after = await resolveSubject(agent)
      if (!after.ok || after.agent !== subject.agent) {
        throw seamError('确认期间答复会话变了（不再是同一个活根会话）；这次答复作废', 'CALLER_NOT_LIVE')
      }
      facts.resolvedSubject = { rootId: subject.rootId, sessionId: subject.sessionId }
      scheduleAskContexts.set(moduleRefOf(confirmation.moduleDir), {
        agent: subject.agent,
        rootId: subject.rootId,
        moduleDir: confirmation.moduleDir,
        previewId: confirmation.previewId,
        at: clock()
      })
      return asked.answer
    },
    /**
     * The synchronous last check of a schedule confirmation, run inside the module write's select tick.
     * The answering root instance must still be live, a revoked scope stays revoked and an old formal
     * delivery record stays read-only.
     * @param request - `{ agent, signal, moduleDir, sliceId }`
     * @returns `{ ok: true }` or `{ ok: false, problem }`
     */
    finalCheck({ agent, signal, moduleDir, sliceId } = {}) {
      if (signal?.aborted === true) {
        return { ok: false, problem: '排期确认期间这次调用已经中断；这次答复作废' }
      }
      const dir = textOf(moduleDir)
      if (dir === '') return { ok: false, problem: '这次排期确认没有指明确切的模块目录，不能做同步末核' }
      const dirRef = moduleRefOf(dir)
      const confirmation = scheduleAskContexts.get(dirRef) ?? null
      const callAgent = isPlainObject(agent) ? agent : (confirmation?.agent ?? null)
      if (!isPlainObject(callAgent) || textOf(callAgent.id) === '') {
        return { ok: false, problem: '拿不到这次排期确认的调用者身份，不能做同步末核' }
      }
      const agents = serviceOf('agents')
      let live = null
      try {
        live = offers(agents, 'get') ? agents.get(callAgent.id) : null
      } catch {
        live = null
      }
      if (!isPlainObject(live) || live !== callAgent) {
        return { ok: false, problem: '排期确认期间答复会话不再存活或已更换；这次答复作废' }
      }
      let module = null
      try {
        module = JSON.parse(readFileSync(join(resolveAbsolute(dir), 'module.json'), 'utf8'))
      } catch (error) {
        return { ok: false, problem: `同步末核读不到模块记录（${String(error?.message ?? error)}）；这次排期作废` }
      }
      const planGeneration = generationOf(module)
      const scope = dirRef === '' ? null : { moduleRef: dirRef, planGeneration }
      if (scope !== null && isDenied(scope)) {
        return { ok: false, problem: '这个项目范围的人工授予已经被撤销；这次排期作废' }
      }
      const slice = sliceOf(module, textOf(sliceId))
      const old = oldDeliveryStateOf({ module, slice, sliceId: textOf(sliceId), holds: [], entries: [] })
      if (old.old) return { ok: false, problem: `${old.notice}；这次排期作废` }
      return { ok: true }
    }
  }

  /** The tool options of this installation. */
  function toolOptionsOf() {
    const items = probe()
    const state = summary(items)
    // Marks the ordinary live product assembly (the live host wired the P4 seam, even while it is
    // unqualified or the user has not configured a binary).
    const productInstance = seams.liveP4 !== undefined ? { productInstance: true } : {}
    const scheduleVerifier = seams.personVerifier?.value
    const scheduleWebServer = serviceOf('webServer')
    const canAskSchedule = offers(scheduleVerifier, 'verify')
      && offers(scheduleVerifier, 'ask')
      && scheduleWebServer !== null && typeof scheduleWebServer === 'object'
      && typeof scheduleWebServer.register === 'function'
      && offers(serviceOf('userQuestions'), 'ask')
      && offers(serviceOf('agents'), 'get')
      && offers(serviceOf('subagents'), 'rootOf')
      && offers(serviceOf('sessionQuery'), 'readSession')
    const options = {
      ...productInstance,
      ...(canAskSchedule ? { scheduleApproval: scheduleApprovalSeam } : {}),
      deliveryRollbackAuthorization: rollbackAuthorization
    }
    const p4Exec = p4ExecutionContextOf()
    if (p4Exec.connected) {
      options.deliveryWorkspaces = p4Exec.deliveryWorkspaces
      options.p4 = p4Exec.p4
      options.p4Trusted = p4Exec.p4Trusted
    }
    const revertPort = seams.deliveryRevert?.value
    if (isPlainObject(revertPort) && typeof revertPort.authorizeItem === 'function') {
      options.deliveryRevert = revertPort
    }
    const measurementPort = seams.deliveryMeasurement?.value
    if (typeof measurementPort === 'function') options.deliveryMeasurement = measurementPort
    const guidancePort = seams.deliveryGuidance?.value
    if (typeof guidancePort === 'function') options.deliveryGuidance = guidancePort
    if (typeof seams.deliveryWriteEvidence?.value === 'function') {
      options.deliveryWriteEvidence = seams.deliveryWriteEvidence.value
    }
    if (typeof seams.submissionIdentity?.value === 'function') {
      options.submissionIdentity = seams.submissionIdentity.value
    }
    if (typeof seams.deliveryStrongReview?.value === 'function') {
      options.deliveryStrongReview = seams.deliveryStrongReview.value
    }
    if (typeof seams.deliveryOriginalEvidence?.value === 'function') {
      options.deliveryOriginalEvidence = seams.deliveryOriginalEvidence.value
    }
    const suspension = seams.deliverySuspension?.value
    if (isPlainObject(suspension)) {
      // The live suspension port already proves the stop, hand-over and resume scene; the old V2
      // resume guard is gone with the old protocol.
      options.deliverySuspension = suspension
    }
    return Object.freeze(options)
  }

  /**
   * The read-only module summary a trusted host or a progress view may consume.
   *
   * Reads the module record, reuses the same read-only diagnosis and hands both to the pure summary
   * projection. It returns only sanitized data: no raw report, no session or root id, no approval
   * original, no installation identity and no original path. It writes nothing, subscribes nothing and
   * never runs a P4 command.
   * @param scope - `{ moduleDir }`
   * @returns `{ ok, readOnly, module?, planGeneration?, revision?, summary?, hostFacts?, text? }` or a refusal
   */
  async function readSummary(scope = {}) {
    const moduleDir = textOf(scope?.moduleDir)
    if (moduleDir === '' || moduleRefOf(moduleDir) === '') {
      return { ok: false, readOnly: true, problem: '只读摘要需要显式的绝对模块目录；没有读取任何记录或会话' }
    }
    let module = null
    try {
      module = await readModule(moduleDir)
    } catch {
      return { ok: false, readOnly: true, problem: '读不到模块记录：这次不能生成只读摘要；没有回退到原始诊断或会话内容' }
    }
    let report = null
    try {
      report = await diagnose({ moduleDir })
    } catch {
      report = null
    }
    const summary = moduleProgressSummaryOf(module, report === null ? {} : { hostReport: report })
    return {
      ok: true,
      readOnly: true,
      module: textOf(module.module),
      planGeneration: generationOf(module),
      revision: module.revision,
      summary,
      hostFacts: report === null ? null : hostSummaryFactsOf(report),
      text: typeof summary?.text === 'string' ? summary.text : ''
    }
  }

  /** Unload: stop adding, then release everything this host owns. */
  function dispose() {
    if (disposed) return
    disposed = true
    scheduleConfirmations.clear()
    scheduleAskContexts.clear()
    deniedScopes.clear()
    if (ctxObject && LIVE_HOSTS.get(ctx) === host) LIVE_HOSTS.delete(ctx)
  }

  const host = {
    diagnose,
    requestLeadOperation,
    requestRollbackAuthorization,
    admit,
    readSummary,
    // The installation identity this host was built with.
    get installation() {
      return installation === null ? null : { ...installation }
    },
    // Read on every access: a host that was replaced must never keep publishing the old options.
    get toolOptions() {
      return toolOptionsOf()
    },
    dispose
  }
  if (ctxObject) LIVE_HOSTS.set(ctx, host)
  return host
}
